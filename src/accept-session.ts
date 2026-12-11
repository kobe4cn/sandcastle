// PR 验收会话（ADR 0017、#705）的注入内容拼装与报告路径：控制进程以宿主机身份读好 PR 正文、关联的票和评论，
// 这里的纯函数把读到的拼成一段 Markdown，经 {{ACCEPT_CONTEXT}} 注入 prompts/accept.md——会话没有平台 token，
// 自己不读。评论到这之前已由调用方按可信作者过滤（ADR 0006）；读不到的小节写「读取失败」而不是省略——省略
// 会让验收以为「没有」并照常给结论。#708 起这里还有一次验收的编排（runAcceptOnce）：临时合并、起会话、写
// 报告、记结论的顺序抽成可注入的流程，main.ts 只做接线（沙箱和 forge 的细节不进这，测试用假依赖盖住各分支）。
// 结论的解析（acceptVerdict）在 src/re-review.ts：判合并的解析要待在受保护文件里。
// 注入的是给 agent 看的提示词内容（不发到平台），小节文案和 prompts/ 一样只用中文；终端日志就地中英成对（t()）。
// The injected content and report path for the PR-acceptance session (ADR 0017, #705): the control process, as the
// host identity, reads the PR body, the related tickets and the comments; these pure functions assemble what was read
// into one Markdown block injected via {{ACCEPT_CONTEXT}} into prompts/accept.md — the session has no platform token
// and reads nothing itself. Comments arrive already filtered to trusted authors by the caller (ADR 0006); unreadable
// sections say "read failed" rather than being omitted — an omission would make the acceptance look like "there is
// none" and hand down a verdict anyway. Since #708 the flow of one acceptance also lives here (runAcceptOnce): the
// order of the temp merge, the session, the report and the verdict is an injectable flow, with main.ts only wiring
// it (sandbox and forge details stay out; tests cover the branches with fake deps). Verdict parsing (acceptVerdict)
// lives in src/re-review.ts: parsing for merge decisions must stay in protected files. What this injects is prompt
// content for the agent (never posted), so the section wording is Chinese-only, like prompts/; terminal logs are
// inline Chinese/English pairs (t()).

import { fenced, quoted } from "./review-context.ts";
import { acceptVerdict } from "./re-review.ts";
import type { PrAcceptCandidate, PrAcceptVerdict } from "./pr-accept.ts";
import type { TempMergeInput, TempMergeResult } from "./accept-merge.ts";
import { t } from "./term.ts";

/** acceptContext 的输入：读到的原文（评论已按可信作者过滤）；读不到的地方由调用方标记。 / acceptContext's input: what was read (comments already filtered to trusted authors); the caller marks what couldn't be read. */
export type AcceptContextInput = {
  /** PR 正文；读失败时 undefined（渲染成「读取失败」）。 / The PR body; undefined when the read failed (rendered as "read failed"). */
  prBody: string | undefined;
  /** 正文里关联的票（标题 + 正文）；failed 为 true 或缺正文表示那张票读不到。 / Tickets related by the body (title + body); failed true or a missing body means that ticket couldn't be read. */
  issues: { id: string; title?: string; body?: string; failed?: boolean }[];
  /** 已按可信作者过滤的评论，原样逐条列出。 / Comments already filtered to trusted authors, listed verbatim. */
  comments: { author: string; body: string }[];
};

/**
 * 把 PR 正文、关联的票和评论拼成注入用的一段 Markdown（给 prompts/accept.md 的 {{ACCEPT_CONTEXT}}）。
 * 某项读不到时写「读取失败」，不省略；没有关联票时明确写「按 PR 正文和从 diff 推出的声称核对，推出部分要
 * 标明」（ADR 0017 的验收依据回退）。正文进围栏代码块、评论进引用块：不可信的文本撞不出提示词的结构。
 * Assembles the PR body, related tickets and comments into one Markdown block (for {{ACCEPT_CONTEXT}} in
 * prompts/accept.md). An unreadable item says "read failed", never omitted; with no related tickets it says
 * explicitly to check the PR body plus claims derived from the diff, marking the derived ones (ADR 0017's fallback
 * acceptance basis). Bodies go into fenced blocks and comments into quote blocks: untrusted text can't break the
 * prompt's structure.
 */
export function acceptContext(input: AcceptContextInput): string {
  const parts: string[] = [];
  parts.push("### PR 正文\n");
  parts.push(input.prBody === undefined ? "读取失败" : fenced(input.prBody), "");

  parts.push("### 关联的票\n");
  if (!input.issues.length) parts.push("无。按 PR 正文和从 diff 推出的声称核对：PR 正文没写、从改动本身推出来的声称，每条都要标明「从 diff 推出」。", "");
  for (const issue of input.issues) {
    if (issue.failed || issue.body === undefined) parts.push(`#### #${issue.id}\n`, "读取失败", "");
    else parts.push(`#### #${issue.id}${issue.title === undefined ? "" : `：${issue.title}`}\n`, fenced(issue.body), "");
  }

  parts.push("### 评论\n");
  const comments = input.comments.map((c) => `- **${c.author}**：\n${quoted(c.body)}`);
  parts.push(comments.length ? comments.join("\n") : "无", "");

  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** 验收报告的目录（root 下的相对路径；pruneLogDir 只清第一层 *.log，子目录不会被误删）。 / The acceptance-report directory (relative to root; pruneLogDir only removes first-level *.log and never touches subdirectories). */
export const ACCEPT_REPORT_DIR = ".sandcastle/logs/pr-accept";

/** 文件名里只留这些字符：PR 号和 sha 来自平台，仍按不可信处理，挡住路径分隔符和控制字符。 / Only these characters survive in file names: the PR id and sha come from the platform and are still treated as untrusted, keeping out path separators and control characters. */
const fileSafe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

/**
 * 验收报告的落盘路径：`.sandcastle/logs/pr-accept/<id>-<sha 前 8 位>.md`。结论绑定 head SHA（ADR 0017），文件名
 * 带 sha 前缀，同一 PR 每次验收各存一份。
 * The on-disk path for an acceptance report: `.sandcastle/logs/pr-accept/<id>-<first 8 of sha>.md`. Verdicts bind to
 * the head SHA (ADR 0017); the file name carries the sha prefix so each acceptance of one PR gets its own file.
 */
export function acceptReportPath(id: string, sha: string): string {
  return `${ACCEPT_REPORT_DIR}/${fileSafe(id)}-${fileSafe(sha.slice(0, 8))}.md`;
}

/**
 * 挑下一个要验收的候选（#708，纯函数）：返回第一个既不被 skip（`id@headSha` 精确键：进行中、已验标记发不
 * 去上、会话失败）也不被 triedCombos（`id@headSha@baseSha` 组合键：本次运行里冲突 / stale 过的组合，按前缀
 * 匹配——组合键以 `${id}@${headSha}@` 开头就挡住，base 或 head 变了组合键不同、自然重试）挡住的候选，全被
 * 挡住或没有候选时 undefined。三层挡板合起来防两件事：排在前面的候选一直冲突 / 失败会饿死后面的，以及同
 * 一组合每轮重跑（冲突结论反复追加、失败会话反复花钱）。已验过的 SHA 在候选筛选（shas）里就挡掉了。
 * Picks the next candidate to accept (#708, pure): the first blocked by neither skip (exact `id@headSha` keys:
 * in-flight, marker-unpostable, session-failed) nor triedCombos (`id@headSha@baseSha` combo keys: combinations
 * that conflicted / went stale this run, matched by prefix — a combo key starting with `${id}@${headSha}@` blocks,
 * and a changed base or head gives a different key and retries naturally), or undefined when all are blocked or
 * none remain. The three layers together prevent two things: a front candidate stuck in conflicts / failures
 * starving the ones behind, and the same combination re-running every pass (conflict verdicts piling up, failed
 * sessions burning money). Already-accepted SHAs are blocked by candidate selection (shas).
 */
export function nextAcceptCandidate(
  candidates: readonly PrAcceptCandidate[],
  skip: ReadonlySet<string>,
  triedCombos: ReadonlySet<string> = new Set(),
): PrAcceptCandidate | undefined {
  const tried = [...triedCombos];
  return candidates.find((c) => {
    if (skip.has(`${c.id}@${c.headSha}`)) return false;
    const prefix = `${c.id}@${c.headSha}@`;
    return !tried.some((k) => k.startsWith(prefix));
  });
}

/**
 * runAcceptOnce 的结果：stale / conflict / done 各走各的分支；stale 和 conflict 带上 tempMerge 解析到的
 * baseSha（没解析到为空串），main 用 `id@headSha@baseSha` 做本次运行的挡板键——同一组合只记一次结论、base
 * 或 head 变了才重试。record-failed 表示已验标记发不出去，main 把这个 SHA 记进失败集合。
 * runAcceptOnce's outcome: stale / conflict / done each its own branch; stale and conflict carry the baseSha
 * tempMerge resolved (empty when none), with which main keys this run's blocking set as `id@headSha@baseSha` —
 * one recorded verdict per combination, retried only when the base or head changed. record-failed means the
 * accepted marker couldn't be posted, and main adds the SHA to the failed set.
 */
export type RunAcceptOutcome = { kind: "done" } | { kind: "stale"; baseSha: string } | { kind: "conflict"; baseSha: string } | { kind: "record-failed" };

/** runAcceptOnce 的注入依赖：main 里的接线把沙箱、forge 读写和落盘都换成闭包，测试换假依赖。 / runAcceptOnce's injected deps: the wiring in main turns sandbox, forge reads and persistence into closures; tests swap in fakes. */
export type RunAcceptDeps = {
  /** 本地临时合并（remote 由接线注入，这里只组 PR 自己的字段）。 / The local temp merge (remote is injected by the wiring; only the PR's own fields are assembled here). */
  tempMerge: (input: Omit<TempMergeInput, "remote">) => TempMergeResult;
  /** 删临时分支。 / Drops the temp branch. */
  dropTempMerge: (branch: string) => void;
  /** 在临时合并结果上起只读验收会话，返回会话 stdout。 / Starts the read-only acceptance session on the temp merge; returns the session's stdout. */
  runSession: (clean: { branch: string; sha: string }, acceptContext: string) => Promise<string>;
  /** 以宿主机身份读注入内容（PR 正文、关联票、可信作者评论）。 / Reads the injected content as the host identity (PR body, related tickets, trusted-author comments). */
  gatherContext: (c: PrAcceptCandidate) => AcceptContextInput;
  /** 把报告写进路径（先建目录是接线的事）。 / Writes the report to a path (mkdir first is the wiring's job). */
  writeReport: (path: string, text: string) => void;
  recordVerdict: (id: string, sha: string, verdict: PrAcceptVerdict, report?: string) => void;
  recordAccepted: (id: string, sha: string) => void;
  log?: (s: string) => void;
  warn?: (s: string) => void;
};

/**
 * 跑一次 PR 验收（#708 的流程，main 只接线）：先 tempMerge——stale 只打一行日志什么都不记（PR 又推了或
 * fetch 失败，新 SHA 下一轮自然成为候选）；conflict 打一行日志（列冲突文件）、记一条 conflict 结论，不起
 * 会话也不发已验标记（ADR 0017：冲突不占 MAX_ACCEPT 额度）；clean 才起会话，用 acceptVerdict 解析 stdout，
 * 先写报告、再记结论、最后发已验标记——recordAccepted 抛错时警告并返回 "record-failed"，让 main 把这个
 * SHA 记进本次运行的失败集合（标记评论是次数的依据，发不出去就不能当验过）。stale / conflict 的结果带
 * baseSha 回去：main 拿它组 `id@headSha@baseSha` 挡板键，同一组合本次运行不再重跑（防饿死和无限重跑）。
 * dropTempMerge 在 finally 里：会话抛错也清掉临时分支，错误照抛给调用方记失败事件。
 * Runs one PR acceptance (#708's flow; main only wires it): tempMerge first — stale only logs one line and records
 * nothing (the PR was pushed to or the fetch failed; the new SHA naturally becomes a candidate next pass); a
 * conflict logs one line (listing the files), records a conflict verdict, starts no session and posts no accepted
 * marker (ADR 0017: a conflict charges none of the MAX_ACCEPT cap); only a clean merge starts the session, whose
 * stdout is parsed by acceptVerdict, then the report is written, the verdict recorded and the accepted marker posted
 * last — a throwing recordAccepted warns and returns "record-failed" for main to add the SHA to this run's failed
 * set (the marker comment is the count's authority; unposted means not accepted). The stale / conflict outcomes
 * carry baseSha back: main composes the `id@headSha@baseSha` blocking key with it, and the same combination never
 * re-runs in this run (preventing starvation and endless re-runs). dropTempMerge sits in the finally:
 * a throwing session still cleans the temp branch, with the error propagating to the caller for the failure event.
 */
export async function runAcceptOnce(deps: RunAcceptDeps, c: PrAcceptCandidate): Promise<RunAcceptOutcome> {
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const merged = deps.tempMerge({ base: c.base, branch: c.branch, headSha: c.headSha, id: c.id });
  if (merged.kind === "stale") {
    log(t(`  PR 验收 #${c.id}：远端 head 不再是 ${c.headSha.slice(0, 7)}（fetch 失败或 PR 又推了），本轮不验`, `  PR acceptance #${c.id}: the remote head is no longer ${c.headSha.slice(0, 7)} (fetch failed or the PR was pushed to); not accepted this pass`));
    return { kind: "stale", baseSha: merged.baseSha };
  }
  if (merged.kind === "conflict") {
    log(t(`  PR 验收 #${c.id}：head ${c.headSha.slice(0, 7)} 合不进最新 ${c.base}（冲突：${merged.files.join("、")}），记为 conflict、不起会话`, `  PR acceptance #${c.id}: head ${c.headSha.slice(0, 7)} doesn't merge into the latest ${c.base} (conflicts: ${merged.files.join(", ")}); recorded as a conflict, no session`));
    deps.recordVerdict(c.id, c.headSha, "conflict");
    return { kind: "conflict", baseSha: merged.baseSha };
  }
  try {
    const stdout = await deps.runSession(merged, acceptContext(deps.gatherContext(c)));
    const { verdict, report } = acceptVerdict(stdout);
    const path = acceptReportPath(c.id, c.headSha);
    deps.writeReport(path, report);
    deps.recordVerdict(c.id, c.headSha, verdict, report);
    try {
      deps.recordAccepted(c.id, c.headSha);
    } catch (e) {
      warn(t(`  ⚠ PR 验收 #${c.id}：结论 ${verdict} 已记，但已验标记发不出去（${e instanceof Error ? e.message : String(e)}），本次运行不再验这个 SHA`, `  ⚠ PR acceptance #${c.id}: the verdict ${verdict} was recorded, but the accepted marker couldn't be posted (${e instanceof Error ? e.message : String(e)}); this SHA isn't accepted again in this run`));
      return { kind: "record-failed" };
    }
    log(t(`  PR 验收 #${c.id}：结论 ${verdict}，报告在 ${path}`, `  PR acceptance #${c.id}: verdict ${verdict}, report at ${path}`));
    return { kind: "done" };
  } finally {
    deps.dropTempMerge(merged.branch);
  }
}
