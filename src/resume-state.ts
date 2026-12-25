// 评审通过的状态落盘（#49）：review 给出 merge 后、跑门槛前在议题上留一条带 sha 的标记评论（另打 sandcastle:reviewed 标签），
// 进程中断重启后分支 HEAD 还是这个 sha，就跳过 implement / review 直接跑门槛。这里只放纯函数和可注入的 helper
// （hostHead 默认跑宿主机 git），读写议题在 main.ts。
// Persisting a passed review (#49): after review says merge and before the gate, leave a marker comment with the sha on the ticket (plus the sandcastle:reviewed label);
// after an interrupt and restart, if the branch HEAD is still that sha, skip implement / review and go straight to the gate. Only pure functions
// and injectable helpers here (hostHead runs host git by default); main.ts reads and writes the ticket.
import type { Run } from "./lifecycle.ts";
import type { Messages } from "./i18n.ts";
import { trySh } from "./shell.ts";

export const REVIEWED_MARK_PREFIX = "<!-- sandcastle:reviewed@";
const DATA_PREFIX = "<!-- sandcastle:reviewed-data ";

/** 恢复时 PR 正文要用的评审结果。 / Review results the PR body needs on resume. */
/**
 * notes 是 implementer 写的验收说明（`.pr-notes/验收说明.md`）：它不提交，重试关掉沙箱后 worktree 被删就没了，所以随标记一起存，恢复时补回 PR 正文。
 * notes are the implementer's acceptance notes (`.pr-notes/验收说明.md`): they're not committed and vanish with the worktree once a retry closes the sandbox, so they're stored with the marker and restored into the PR body on resume.
 * verifyPassed 是 verify（浏览器验收）的最终结论（#775）：只有页面议题有值。随标记存下来，恢复路径才判得出要不要挡自动合并；
 * 老标记没有这个字段时解析成 undefined，页面议题按没通过挡（fail-closed）。
 * verifyPassed is verify's (the browser check's) final verdict (#775): set for page tickets only. It's stored with the
 * marker so the resume path can still tell whether to hold the auto-merge; old markers without the field parse as
 * undefined, and page tickets are held as not passed (fail-closed).
 */
export type ReviewedData = { summary: string; revisions: string[]; browserTag: string | undefined; browserVerdict: string | undefined; notes?: string | undefined; verifyPassed?: boolean | undefined };
export type ReviewedState = ReviewedData & { sha: string };

/**
 * 标记评论：首行 `<!-- sandcastle:reviewed@<sha> -->`，中间给人看的说明，最后一段 HTML 注释里的 JSON 存评审结果。
 * JSON 里的 `<` `>` 转成 `\u003c` / `\u003e`，免得 summary 里的 `-->` 提前结束注释。
 * The marker comment: first line `<!-- sandcastle:reviewed@<sha> -->`, a note for humans in the middle, and the review results as JSON in a trailing HTML comment.
 * `<` and `>` in the JSON become `\u003c` / `\u003e` so a `-->` in the summary can't end the comment early.
 */
export function reviewedComment(sha: string, data: ReviewedData, m: Messages): string {
  const json = JSON.stringify({ summary: data.summary, revisions: data.revisions, browserTag: data.browserTag ?? null, browserVerdict: data.browserVerdict ?? null, notes: data.notes ?? null, verifyPassed: data.verifyPassed ?? null })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  return `${REVIEWED_MARK_PREFIX}${sha} -->\n${m.reviewedNote(sha)}\n\n${DATA_PREFIX}${json} -->`;
}

/**
 * 取最后一条带标记的评论解析出来；没有、或最后一条解析不了时返回 null（宁可重做，不拿坏数据恢复）。
 * Parse the last comment carrying the marker; null when there's none or the last one can't be parsed (better to redo than resume from bad data).
 */
export function parseReviewed(comments: readonly string[]): ReviewedState | null {
  const body = comments.findLast((c) => c.startsWith(REVIEWED_MARK_PREFIX));
  if (body === undefined) return null;
  const sha = /^<!-- sandcastle:reviewed@(\S+) -->/.exec(body)?.[1];
  const at = body.lastIndexOf(DATA_PREFIX);
  const end = body.lastIndexOf(" -->");
  if (!sha || at < 0 || end < at) return null;
  try {
    const d = JSON.parse(body.slice(at + DATA_PREFIX.length, end));
    if (typeof d?.summary !== "string") return null;
    if (!Array.isArray(d.revisions) || !d.revisions.every((r: unknown) => typeof r === "string")) return null;
    if (d.browserTag !== null && typeof d.browserTag !== "string") return null;
    // 旧评论没有 browserVerdict 字段：当成缺失，门槛按 browserNoVerdict 挡（fail-closed，#84）。
    // Old comments have no browserVerdict field: treated as missing, and the gate blocks with browserNoVerdict (fail-closed, #84).
    if (d.browserVerdict != null && typeof d.browserVerdict !== "string") return null;
    // 旧评论没有 notes 字段：当成没存，恢复后照旧按验收说明缺失留给人。
    // Old comments have no notes field: treated as not stored, and the resume leaves the PR for a human as missing notes, as before.
    if (d.notes != null && typeof d.notes !== "string") return null;
    // 旧评论没有 verifyPassed 字段（#775）：当成没存，页面议题按 verify 没通过挡自动合并（fail-closed）。
    // Old comments have no verifyPassed field (#775): treated as not stored, and page tickets are held as verify not passed (fail-closed).
    if (d.verifyPassed != null && typeof d.verifyPassed !== "boolean") return null;
    return { sha, summary: d.summary, revisions: d.revisions, browserTag: d.browserTag ?? undefined, browserVerdict: d.browserVerdict ?? undefined, notes: d.notes ?? undefined, verifyPassed: d.verifyPassed ?? undefined };
  } catch {
    return null;
  }
}

/**
 * resume：HEAD 还是评审过的 sha，直接跑门槛；stale：HEAD 变了，清掉状态、正常重做；none：没有状态。
 * resume: HEAD is still the reviewed sha, go straight to the gate; stale: HEAD moved, clear the state and redo normally; none: no state.
 */
export function resumeDecision(state: ReviewedState | null, headSha: string): "resume" | "stale" | "none" {
  if (!state) return "none";
  return state.sha === headSha ? "resume" : "stale";
}

/**
 * 宿主机 worktree 的 HEAD；读失败返回空串（#536）。评审标记与恢复比较都用它：隔离型沙箱（ECS / Daytona）的提交由上游
 * syncOut 用 format-patch + git am 重放回宿主机，SHA 会变，沙箱里的 HEAD 和随后推到 PR 的 head 对不上；恢复时上游
 * syncIn 从宿主机做 bundle 同步进沙箱、SHA 不变，所以两边统一读宿主机就能命中。podman 挂载 worktree，宿主机 HEAD
 * 等于沙箱 HEAD，行为不变。空串时调用方（resumeReviewed）不清标记、照常重做，语义与以前一致。
 * The host worktree's HEAD; an empty string when it can't be read (#536). Both the review marker and the resume
 * comparison use it: an isolated sandbox's (ECS / Daytona) commits are replayed to the host by the upstream syncOut via
 * format-patch + git am, so SHAs change and the sandbox HEAD never matches the head later pushed to the PR; on resume
 * the upstream syncIn bundles from the host worktree and preserves SHAs, so reading the host on both sides matches.
 * podman bind-mounts the worktree, where host HEAD equals sandbox HEAD and nothing changes. On an empty string the
 * caller (resumeReviewed) keeps the marker and just redoes, same semantics as before.
 */
export function hostHead(worktreePath: string, run: Run = trySh): string {
  const r = run("git", ["-C", worktreePath, "rev-parse", "HEAD"]);
  return r.ok ? r.out.trim() : "";
}
