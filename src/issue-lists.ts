// issue-lists：列票结果的本地分组与筛选（#524）。
// 按标签的 issue 列表接口有延迟（GitHub 的 label 索引不是严格实时，`gh issue list --label` 也一样）：两次列票
// 会看到同一张票的不同标签状态，plan 先后取 candidates（排除 pr-open）和 waiting（带 pr-open）时，一张刚打上 /
// 去掉 pr-open 的票可能同时出现在两边——「票被自己的 PR 挡住」；带 pr-open 的票也可能从标签列表里整张消失
// （去掉再加回标签也没用，持续一个多小时），PR 上的 /sandcastle 打回就没人接。所以这里只做两件事：
//   · splitPicked：一次列出的 picked 票按标签分成 candidates / waiting，两边出自同一份列表，视图天然一致；
//   · reopenCandidates / freshSendBacks：打回候选取「标签列表 + picked 列表 + 开着的 sandcastle/issue-* PR
//     列表」的并集（PR 列表和 issue 的标签列表不是同一个索引），再筛出晚于分支最新提交的打回信号。
// 本模块只做列表和时间筛选，不判合并、不判可信：可信作者过滤（ADR 0006、#80）留在调用方 main.ts。
// issue-lists: local grouping and filtering of ticket listings (#524).
// The label-based issue listing lags (GitHub's label index isn't strictly real-time; neither is `gh issue list
// --label`): two listings can see the same ticket with different labels, so when plan fetches candidates (pr-open
// excluded) and waiting (pr-open) one after the other, a ticket whose pr-open was just added / removed can appear on
// both sides — the ticket blocks itself with its own PR; a pr-open ticket can also drop out of the label listing
// entirely (removing and re-adding the label doesn't help, for over an hour), leaving the /sandcastle send-back on its
// PR unhandled. Hence exactly two jobs here:
//   · splitPicked: split one picked listing into candidates / waiting by label — both sides come from the same list,
//     so their views agree by construction;
//   · reopenCandidates / freshSendBacks: send-back candidates are the union of the label listing, the picked listing
//     and the open sandcastle/issue-* PR listing (a PR listing and the issue label listing are different indexes),
//     then only send-back signals newer than the branch's latest commit survive.
// This module only filters lists and times; it judges neither merges nor trust: the trusted-author filter
// (ADR 0006, #80) stays with the caller in main.ts.
import type { ForgeIssue, ForgePr } from "./forge.ts";
import type { Author } from "./trust.ts";

/** 分组 / 找打回候选时要看的状态标签名。 / The status label names grouping / send-back candidates look at. */
export type ListLabels = { prepped: string; prOpen: string; stuck: string; needsTriage: string };

/**
 * 一次列出的 picked 票按标签分成 candidates / waiting（#524）：
 *   · candidates：带 prepped，且不带 pr-open / stuck / needs-triage——可以在 main 上开工；
 *   · waiting：带 pr-open——PR 在等人审，改的文件先占上。
 * 两组按构造互不相交（先判 pr-open），同一张票不会同时出现在两边，plan 也就不会因为这张票自己而跳过它。
 * Split one picked listing into candidates / waiting by label (#524):
 *   · candidates: labelled prepped and not pr-open / stuck / needs-triage — ready to start on main;
 *   · waiting: labelled pr-open — the PR awaits human review and its files stay claimed.
 * The two groups are disjoint by construction (pr-open is tested first), so the same ticket never appears on both
 * sides and plan never skips a ticket because of itself.
 */
export function splitPicked(issues: ForgeIssue[], labels: ListLabels): { candidates: ForgeIssue[]; waiting: ForgeIssue[] } {
  const candidates: ForgeIssue[] = [];
  const waiting: ForgeIssue[] = [];
  for (const issue of issues) {
    const has = (label: string) => issue.labels.includes(label);
    if (has(labels.prOpen)) waiting.push(issue);
    else if (has(labels.prepped) && !has(labels.stuck) && !has(labels.needsTriage)) candidates.push(issue);
  }
  return { candidates, waiting };
}

/** 和 main.ts 清理远端分支用的同一个写法。 / The same form main.ts uses to clean up remote branches. */
const BRANCH_OF = /^sandcastle\/issue-(\d+)$/;

/**
 * 打回候选的票号（#524）：原来的 pr-open 标签列表全收，再补一条路径——PR 分支匹配 `sandcastle/issue-<n>` 的
 * 票号，但这张票必须在 picked 列表里（scope 过滤的同一口径，ADR 0014），且标签带 pr-open、不带 stuck：已经
 * 回流、去掉了 pr-open 的票不会每轮重复回流、重复评论，stuck 的留给人。结果去重并升序。
 * Send-back candidate numbers (#524): everything from the original pr-open label listing, plus one more path — numbers
 * whose PR branch matches `sandcastle/issue-<n>`, but only when the ticket is in the picked listing (the same scope
 * filtering, ADR 0014) and labelled pr-open without stuck: a ticket already sent back (pr-open removed) isn't
 * re-sent and re-commented every pass, and stuck ones stay with the human. Deduplicated, ascending.
 */
export function reopenCandidates(
  prOpenListed: ForgeIssue[],
  picked: ForgeIssue[],
  prs: { id: string; branch: string }[],
  labels: { prOpen: string; stuck: string },
): number[] {
  const numbers = new Set(prOpenListed.map((issue) => issue.number));
  const byNumber = new Map(picked.map((issue) => [issue.number, issue] as const));
  for (const pr of prs) {
    const match = BRANCH_OF.exec(pr.branch);
    if (!match) continue;
    const issue = byNumber.get(Number(match[1]));
    if (!issue || !issue.labels.includes(labels.prOpen) || issue.labels.includes(labels.stuck)) continue;
    numbers.add(issue.number);
  }
  return [...numbers].sort((a, b) => a - b);
}

/**
 * PR 上晚于分支最新提交的打回信号（#524）：`changesRequested` 的 review、正文以 command 开头的 review 或评论，
 * 时间上只留 `at > pr.lastCommitAt` 的。比较时间是为了不重复回流：Sandcastle 改完推上新提交后，同一条意见
 * 不再算数。只筛信号，不筛作者——可信与否由调用方判断（#80）。
 * The send-back signals on a PR newer than the branch's latest commit (#524): reviews with `changesRequested` or a
 * body starting with command, and comments starting with it, keeping only `at > pr.lastCommitAt`. Comparing times
 * avoids repeated send-backs: once Sandcastle pushes new commits, the same feedback no longer counts. Signals only —
 * trust is the caller's judgement (#80).
 */
export function freshSendBacks(pr: ForgePr, command: string): { author: Author; at: string }[] {
  return [
    ...pr.reviews.filter((r) => r.changesRequested || r.body.trim().startsWith(command)),
    ...pr.comments.filter((c) => c.body.trim().startsWith(command)),
  ]
    .filter((s) => s.at > pr.lastCommitAt)
    .map((s) => ({ author: s.author, at: s.at }));
}
