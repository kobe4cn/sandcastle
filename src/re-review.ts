// 合并前的复审（#70）：门槛失败后 fix 会话改了代码（有新提交）且门槛重跑通过时，起一次 re-review 会话只看 fix 新加的提交，
// 结论不是 merge 就留 PR；rebase 补救里 agent 解冲突后同样复审（#71）。这里只放纯函数，起会话和留 PR 在 main.ts（它加载时就跑主循环，没法单测）。
// Re-review before merging (#70): when the fix session after a failed gate changed code (new commits) and the gate rerun passed, a re-review session looks only at the fix's new commits,
// and anything other than merge leaves the PR open. The rebase fallback does the same after an agent resolved conflicts (#71). Only pure functions here; starting the session and leaving the PR live in main.ts (it runs the main loop on load, so it can't be unit-tested).

import type { Messages } from "./i18n.ts";

/** agent 输出里 `<tag>…</tag>` 的内容（去掉首尾空白），没有时 undefined。 / The trimmed content of `<tag>…</tag>` in agent output, or undefined. */
export const tagged = (stdout: string, tag: string) =>
  new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(stdout)?.[1]?.trim();

/**
 * fix 前后的 HEAD 不同（fix 有新提交）时 review，相同时 skip。任一取不到（空串）时 unknown：没法确定 fix 改了什么，
 * 不再静默跳过复审，由调用方留 PR（#73）。
 * "review" when the HEADs before / after the fix differ (the fix committed), "skip" when equal. "unknown" when either is unreadable (empty):
 * what the fix changed can't be determined, so the re-review is no longer silently skipped; the caller leaves the PR open (#73).
 */
export function needsReReview(before: string, after: string): "skip" | "review" | "unknown" {
  if (before === "" || after === "") return "unknown";
  return before === after ? "skip" : "review";
}

/** 复审看的 diff：fix 前 HEAD 之后的提交和改动。 / The diff the re-review looks at: commits and changes after the pre-fix HEAD. */
export function fixDiffCmd(before: string): string {
  return `git log --oneline ${before}..HEAD && git diff ${before}..HEAD`;
}

/**
 * rebase 补救里要不要复审（#71）：要自动合并（merge）且起了解冲突 agent（文本冲突或完整性链断）才复审。
 * rebase 改写 sha，没法用「旧 HEAD..新 HEAD」判断有没有新改动，所以按是否起了 agent 判断；干净 rebase 和只 typecheck 留给人审的不复审。
 * Whether the rebase fallback needs a re-review (#71): only when auto-merging (merge) and a conflict-resolving agent ran (text conflict or broken integrity chain).
 * A rebase rewrites shas, so "old HEAD..new HEAD" can't tell whether anything changed; whether the agent ran decides instead. Clean rebases and typecheck-only PRs left for review get none.
 */
export function rebaseNeedsReReview({ conflicted, chainBroken, merge }: { conflicted: boolean; chainBroken: boolean; merge: boolean }): boolean {
  return merge && (conflicted || chainBroken);
}

/** rebase 复审看的 diff：rebase 前后分支提交的 range-diff（只看 rebase 带来的变化）。 / The rebase re-review's diff: a range-diff of the branch's commits before / after the rebase (only what the rebase changed). */
export function rebaseDiffCmd(oldBase: string, oldHead: string, newBase: string): string {
  return `git range-diff ${oldBase}..${oldHead} ${newBase}..HEAD`;
}

export type ReReview = { pass: boolean; summary: string };

/**
 * 只有 `<verdict>merge</verdict>` 算通过；没输出结论按不通过（fail-closed），摘要换成「复审没有输出结论」。
 * Only `<verdict>merge</verdict>` passes; no verdict counts as a fail (fail-closed) and the summary becomes "the re-review gave no verdict".
 */
export function reReviewVerdict(stdout: string, m: Messages): ReReview {
  const verdict = tagged(stdout, "verdict");
  if (verdict === undefined) return { pass: false, summary: m.reReviewNoVerdict };
  return { pass: verdict === "merge", summary: tagged(stdout, "review-summary") || m.noReviewSummary };
}

/**
 * 复审只评不改：复审前后 HEAD 不同（复审会话提交了改动）就按不通过处理，不看它给的结论，否则这些没经过门槛和评审的提交会跟着自动合并。
 * 复审前或复审后取不到 HEAD（空串）时同样不通过（fail-closed）。HEAD 相同时原样返回结论（#72）。
 * The re-review only reviews, never edits: if HEAD differs before / after it (the session committed), it fails regardless of its verdict,
 * otherwise those commits, which passed neither gate nor review, would be auto-merged. An unreadable HEAD (empty) before or after fails too (fail-closed).
 * When the HEADs match, the verdict is returned unchanged (#72).
 */
export function reReviewWithHeads(verdict: ReReview, before: string, after: string, m: Messages): ReReview {
  if (before === "" || after === "" || before !== after) return { pass: false, summary: m.reReviewCommitted(before, after) };
  return verdict;
}

export type AcceptVerdict = { verdict: "merge" | "revise" | "human"; report: string };

/**
 * PR 验收会话（ADR 0017、#705）的结论：`<accept-verdict>merge</accept-verdict>` 是合并、`revise` 是打回；其余——
 * 标签缺失、值认不出——一律当 `human` 留给人（fail-closed，绝不当 merge）。出现多个结论标签且值不一致时当
 * `human`（防 PR 正文伪造的标签被当成结论，#712）。结论以后会被自动合并判定读
 * （#661 一带），判合并的解析不能落在不受保护的文件里，所以放在这里而不是验收会话的新模块。
 * 报告取 `<accept-report>`，没有时空串（由控制进程落盘 / 发 review，缺报告怎么补是它的事）。
 * The PR-acceptance session's verdict (ADR 0017, #705): `<accept-verdict>merge</accept-verdict>` merges and
 * `revise` sends it back; everything else — a missing tag or an unrecognized value — becomes `human` (fail-closed,
 * never merge). Multiple verdict tags with inconsistent values also become `human` (so a forged tag quoted from the
 * PR body can't pose as the verdict, #712). The verdict will feed the auto-merge decision (around #661), and parsing
 * for merge decisions may not live in an unprotected file, hence here rather than the acceptance session's new module.
 * The report comes from `<accept-report>`, empty when absent (the control process writes it out / posts the review;
 * making up for a missing report is its business).
 */
export function acceptVerdict(stdout: string): AcceptVerdict {
  // 取全部结论标签单独去重（tagged 只取第一个）：值不一致说明输出里有伪造或重复的标签，判 human（#712）。
  // 只 trim 不转小写：按原样比较，merge 和 Merge 算不一致（只会更严），单个 Merge 仍走下面认不出的分支。
  // Collect all verdict tags separately (tagged takes only the first): inconsistent values mean a forged or
  // duplicated tag in the output, so human (#712). Trim only, no lowercasing: compared as-is, merge and Merge count
  // as inconsistent (only stricter), and a lone Merge still falls into the unrecognized branch below.
  const values = new Set([...stdout.matchAll(/<accept-verdict>([\s\S]*?)<\/accept-verdict>/g)].map((m) => m[1].trim()));
  const raw = values.size === 1 ? [...values][0] : undefined;
  const verdict = raw === "merge" || raw === "revise" ? raw : "human";
  return { verdict, report: tagged(stdout, "accept-report") ?? "" };
}
