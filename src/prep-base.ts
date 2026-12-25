// prep / plan 的专用基线分支（#844，取代 #832 的宿主机基线门）：prep 沙箱此前挂宿主机工作区（本地 HEAD），
// 人在宿主机上切分支、留未推送提交、本地 main 落后都会挡住开新议题。改为和 build 一个口径、固定读 origin/main：
// 库里维护一个 sandcastle/prep-base 分支，每轮调度 fetch 后由 resetPrepBase 硬重置到 BASE_REF，prep 的
// sandcastle.run 用 branchStrategy=branch 让库在它上面建读源 worktree（库自己建、结束自己删；cwd 仍是项目
// 根——.env、logs、镜像名都跟着它走）。分支名带 sandcastle/ 前缀但不匹配任何议题分支名单：清理只认
// sandcastle/issue-*（src/main.ts 的 cleanupClosedIssues、src/promote.ts、src/todo.ts），prep 不提交也不 push，
// 不会被当成议题分支。
// The dedicated baseline branch for prep / plan (#844, replacing #832's host baseline gate): prep sandboxes used to
// mount the host's working tree (local HEAD), so a branch switch, unpushed commits or a behind local main on the
// host all blocked new tickets. Aligned with build, prep now always reads origin/main: sandpipe keeps a
// sandcastle/prep-base branch that resetPrepBase hard-resets to BASE_REF after each pass's fetch, and prep's
// sandcastle.run passes branchStrategy=branch so the library builds the read-source worktree on it (created and
// removed by the library; cwd stays the project root — .env, logs and image names all follow it). The branch name
// carries the sandcastle/ prefix yet matches no ticket-branch list: cleanup only knows sandcastle/issue-*
// (src/main.ts's cleanupClosedIssues, src/promote.ts, src/todo.ts), and prep neither commits nor pushes, so it is
// never mistaken for a ticket branch.

import type { Run } from "./lifecycle.ts";
import { trySh } from "./shell.ts";

/** prep / plan 读源专用分支的名字；每轮被硬重置到 BASE_REF，上面永远没有自己的提交。 / Name of the dedicated branch prep / plan read from; hard-reset to BASE_REF every pass, never carrying commits of its own. */
export const PREP_BRANCH = "sandcastle/prep-base";

/** 重置结果：失败时带原因（git 输出前 300 字，调用方打警告、本轮跳过 prep，不退回挂宿主机）。 / The reset result: on failure a reason (first 300 characters of git's output) — the caller warns and skips prep this pass rather than falling back to the host tree. */
export type PrepBaseReset = { ok: true } | { ok: false; reason: string };

/** 失败结果：out 截到前 300 字。 / A failure: out trimmed to its first 300 characters. */
const failed = (out: string): PrepBaseReset => ({ ok: false, reason: out.slice(0, 300) });

/**
 * 把 prep 的读源分支重置到 baseRef（在宿主机仓库跑 git，调用方先 fetch 好 baseRef）。先找 `worktree list
 * --porcelain` 里检出该分支的 worktree 并 `remove --force`——带 signal 中断的 run 会留下带未提交改动的
 * worktree，分支处于检出状态时 `branch -f` 会失败（库只清干净的和走完的，中断的留给这里）；之后库建
 * worktree 才拿得到最新的 baseRef。列表读不出、移除失败、`branch -f` 失败都返回 ok:false（fail-closed），
 * 不抛错打断调度。
 * Reset prep's read-source branch to baseRef (runs git in the host repository; the caller fetches baseRef first).
 * First find the worktree holding the branch in `worktree list --porcelain` and `remove --force` it — a
 * signal-interrupted run leaves a worktree with uncommitted changes, and `branch -f` fails while the branch is
 * checked out (the library only cleans clean finished runs; interrupted ones are left to this), so the library's
 * own worktree later starts at the latest baseRef. An unreadable list, a failed removal and a failed `branch -f`
 * all return ok:false (fail-closed); nothing throws into the scheduling pass.
 */
export function resetPrepBase(branch: string, baseRef: string, run: Run = trySh): PrepBaseReset {
  const localRef = `refs/heads/${branch}`;
  const list = run("git", ["worktree", "list", "--porcelain"]);
  if (!list.ok) return failed(list.out);
  // porcelain 每块以 `worktree <path>` 开头，块内的 `branch <ref>` 行说明该 worktree 检出了这个分支；-detached
  // 的没有 branch 行，不会误中。
  // Each porcelain block starts with `worktree <path>`; a `branch <ref>` line inside marks that worktree as holding
  // the branch. Detached ones carry no branch line and can't false-match.
  let path: string | undefined;
  for (const line of list.out.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line === `branch ${localRef}` && path !== undefined) {
      const rm = run("git", ["worktree", "remove", "--force", path]);
      if (!rm.ok) return failed(rm.out);
      break;
    }
  }
  const bf = run("git", ["branch", "-f", branch, baseRef]);
  return bf.ok ? { ok: true } : failed(bf.out);
}
