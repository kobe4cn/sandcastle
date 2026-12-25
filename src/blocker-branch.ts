// 依赖只认同一目标分支或 baseBranch 上的合并（#601、ADR 0016、epic #584）：目标不是 base 的议题开工前，被
// 依赖议题的改动必须已经在当前议题看得到的地方——它的合并提交是 <remote>/<目标分支> 或 <remote>/<baseBranch>
// 的祖先。判断不用议题分支上的提交：默认 mergeMethod 是 "rebase"，议题分支上原来的提交在合并时被改写，不会成为
// 目标分支的祖先，只有平台给的合并提交（#600 的 ForgePr.mergeCommit）才在 base 上，所以拿它比对。纯函数拿
// 注入的 isAncestor，git 版本在 gitIsAncestor，编排在 main.ts 的 plan。
// A dependency counts only when merged onto the same target branch or the baseBranch (#601, ADR 0016, epic #584):
// before a ticket targeting something other than base starts, the dependency's changes must already be visible on
// this ticket's branch — its merge commit must be an ancestor of <remote>/<target> or <remote>/<baseBranch>. The
// check never uses the commits on the ticket branch: with the default mergeMethod "rebase" those commits are
// rewritten at merge time and never become ancestors of the target branch; only the merge commit the forge reports
// (#600's ForgePr.mergeCommit) lands on base, so that's what gets compared. The pure function takes an injected
// isAncestor, the git version is gitIsAncestor, and the orchestration lives in main.ts's plan.

import type { Run } from "./lifecycle.ts";
import { trySh } from "./shell.ts";

/**
 * 被依赖议题的改动在当前议题的目标分支上看不看得得到。依次为：目标就是 baseBranch → ok（老行为不变，调用方
 * 保证此时根本不进来）；查不到已合并的 PR（手动关闭、没有代码）→ ok，与老行为一致；有合并提交且它是
 * `<remote>/<target>` 或 `<remote>/<baseBranch>` 的祖先 → ok（也覆盖「合在另一个集成分支、后来 promote 进
 * main」的情况）；没有合并提交时退回比较 PR 的 base，等于 target 或 baseBranch → ok；其余不满足，mergedOn
 * 是它合进去的分支（读不到时 "?"），给「依赖 #n 合在 `X`，本议题目标是 `Y`」的说明用。
 * Whether the dependency's changes are visible on this ticket's target branch. In order: the target is the
 * baseBranch → ok (the old behaviour; callers guarantee this isn't even reached then); no merged PR found (closed
 * by hand, no code) → ok, matching the old behaviour; a merge commit that is an ancestor of `<remote>/<target>` or
 * `<remote>/<baseBranch>` → ok (this also covers "merged into another integration branch that was later promoted
 * into main"); without a merge commit, fall back to comparing the PR's base — equal to the target or the baseBranch
 * → ok; otherwise unsatisfied, with mergedOn naming the branch it merged into ("?" when unreadable) for the
 * "dependency #n merged into `X` while this ticket targets `Y`" explanation.
 */
export function blockerLanded(
  pr: { mergeCommit?: string; base?: string } | null,
  target: string,
  baseBranch: string,
  isAncestor: (sha: string, ref: string) => boolean,
  remote: string,
): { ok: true } | { ok: false; mergedOn: string } {
  if (target === baseBranch) return { ok: true };
  if (pr === null) return { ok: true };
  // 有合并提交就只看祖先：它在 base 上的位置说了算，PR 的 base 字段这时只是佐料。
  // With a merge commit only ancestry counts: where it sits on base is the truth; the PR's base field is secondary.
  if (pr.mergeCommit !== undefined) {
    if (isAncestor(pr.mergeCommit, `${remote}/${target}`) || isAncestor(pr.mergeCommit, `${remote}/${baseBranch}`)) return { ok: true };
  } else if (pr.base === target || pr.base === baseBranch) return { ok: true };
  return { ok: false, mergedOn: pr.base ?? "?" };
}

/**
 * git 版的祖先判断（`git merge-base --is-ancestor`，对远端跟踪 ref）：退出码 0 是祖先，其余（包括 128——
 * 对象没 fetch 到、ref 不存在）都按「不是祖先」处理，正好是依赖判断要的 fail-closed。
 * The git ancestry check (`git merge-base --is-ancestor`, against remote-tracking refs): exit 0 means an ancestor,
 * anything else (including 128 — the object was never fetched, or the ref doesn't exist) counts as "not an
 * ancestor", which is exactly the fail-closed read the dependency check wants.
 */
export const gitIsAncestor = (run: Run = trySh) => (sha: string, ref: string): boolean =>
  run("git", ["merge-base", "--is-ancestor", sha, ref]).ok;

/**
 * 把被依赖议题 PR 的 forge 查询结果收成 blockerPr 要的结论（编排在 main.ts，这里只管判断）。ownId 是
 * findPr(自己分支, "merged") 给的号，ownPr 是对它 viewPr 的结果（没有号时传 null）；linked 是没有号时对
 * 关联 PR 逐个 viewPr 的结果（有号时不看）。viewPr 出错按约定返回 null 不抛，所以 null 一律当 forge 出错：
 * 有号却读成 null、关联里有任何 null → { ok: false }（fail-closed，调用方跳过本议题、不缓存）；有号读成功 →
 * 用它；关联都读成功时取第一个已合并、非 fork、带合并提交的，没有就 { ok: true, pr: null }（按老行为算落地）。
 * Folds the forge lookups for a dependency's PR into the verdict blockerPr needs (orchestration lives in main.ts;
 * this only decides). ownId is the number findPr(own branch, "merged") returned, ownPr is viewPr on it (null when
 * there's no number); linked is viewPr on each linked PR when there's no number (ignored otherwise). viewPr returns
 * null on error by contract instead of throwing, so null always means a forge error: a number that reads as null,
 * or any null among the linked → { ok: false } (fail-closed; the caller skips the ticket and caches nothing); a
 * number that reads fine → that PR; with every linked PR read, the first merged, non-fork one with a merge commit,
 * or { ok: true, pr: null } when there's none (counts as landed, the old behaviour).
 */
export function pickBlockerPr<P extends { open: boolean; fromFork: boolean; mergeCommit?: string }>(
  ownId: string | undefined,
  ownPr: P | null,
  linked: (P | null)[],
): { ok: true; pr: P | null } | { ok: false } {
  if (ownId !== undefined) return ownPr === null ? { ok: false } : { ok: true, pr: ownPr };
  if (linked.some((p) => p === null)) return { ok: false };
  const pr = (linked as P[]).find((p) => !p.open && !p.fromFork && p.mergeCommit !== undefined) ?? null;
  return { ok: true, pr };
}
