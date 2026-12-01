// 重新开工时旧票分支的处理（#414）：票第一次开工失败后，本地 `sandcastle/issue-<n>` 分支留在旧的 main
// 上且没有任何提交；`@ai-hero/sandcastle` 的 createSandbox 遇到已存在的本地分支原样复用、不看
// baseBranch，重新开工就一直在旧 main 上跑，同样的错误反复出现。resetStaleBranch 在建沙箱前把关：
// 相对 base 没有自己提交的分支重置到最新 base；只剩无提交的远端同名分支时也从 base 重建——库里的
// `git worktree add <path> <b>` 找不到本地分支时会按同名远端跟踪分支自动建（guess-remote），又会落回
// 旧 main。有自己提交的不动（交给 rebase 流程）；被 worktree 检出的不动（`branch -f` 对检出的分支会
// 失败，带改动的 worktree 也不能删）。「有没有提交」必须对 base（origin/main）比，不能对本地 main：
// 宿主机本地 main 可能落后。不改库本身，只在 sandpipe 这边绕开（ADR 0004）。
// Stale ticket branches on a rerun (#414): after a first failed attempt the local `sandcastle/issue-<n>` branch
// sits on the old main with no commits at all; `@ai-hero/sandcastle`'s createSandbox reuses an existing local
// branch as-is and ignores baseBranch, so reruns keep building on the old main and the same failure repeats.
// resetStaleBranch guards before the sandbox opens: a branch with no commits of its own past the base is reset to
// the latest base; a lone commit-less remote branch of the same name is also recreated from the base — the
// library's `git worktree add <path> <b>` would auto-create the local branch from the like-named remote-tracking
// one (guess-remote) and land back on the old main. A branch with its own commits is left alone (the rebase flow
// handles it); one checked out in a worktree too (`branch -f` fails on a checked-out branch, and a worktree with
// changes must not be deleted). "Has commits" must be measured against the base (origin/main), never local main:
// the host's local main can be behind. The library itself is untouched; this works around it in sandpipe (ADR 0004).

import type { Run } from "./lifecycle.ts";
import { trySh } from "./shell.ts";

/**
 * 旧票分支重置的结果：`reset` 已重置 / 重建到 base；`kept` 有自己的提交（或判断不了），不动；`absent`
 * 哪都没有（或只剩有提交的远端分支），库会从 baseBranch 新建；`checked-out` 被某个 worktree 检出，不动。
 * The outcome of resetting a stale ticket branch: `reset` moved / recreated it at the base; `kept` it has commits
 * of its own (or that couldn't be determined), left alone; `absent` nowhere at all (or only a remote branch with
 * commits), the library will create it from baseBranch; `checked-out` checked out in a worktree, left alone.
 */
export type StaleBranchResult = "reset" | "kept" | "absent" | "checked-out";

/** rev-list --count 的结果，取不到或不是数字时 undefined（按判断不了处理）。 / The rev-list --count value, undefined when it fails or isn't a number (treated as undeterminable). */
const aheadOf = (run: Run, range: string): number | undefined => {
  const r = run("git", ["rev-list", "--count", range]);
  const n = r.ok ? Number.parseInt(r.out, 10) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
};

/**
 * 把没有自己提交的票分支重置到 base（在宿主机当前目录跑 git，调用方先 fetch 好 base）。git 命令失败时
 * 按不重置处理，不抛错打断开工。
 * Reset a ticket branch that has no commits of its own to the base (runs git in the host's current directory; the
 * caller fetches the base first). Git failures count as "don't reset" — this must not break the rerun by throwing.
 */
export function resetStaleBranch(branch: string, base: string, remote: string, run: Run = trySh): StaleBranchResult {
  const localRef = `refs/heads/${branch}`;
  if (run("git", ["rev-parse", "--verify", "--quiet", localRef]).ok) {
    const ahead = aheadOf(run, `${base}..${branch}`);
    if (ahead === undefined || ahead > 0) return "kept";
    // worktree list --porcelain 里 `branch refs/heads/<b>` 一行即被检出；取不到列表时按判断不了处理（不动）。
    // A `branch refs/heads/<b>` line in worktree list --porcelain means it's checked out; an unreadable list counts as undeterminable (leave alone).
    const list = run("git", ["worktree", "list", "--porcelain"]);
    if (!list.ok) return "kept";
    if (list.out.split("\n").includes(`branch ${localRef}`)) return "checked-out";
    return run("git", ["branch", "-f", branch, base]).ok ? "reset" : "kept";
  }
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  if (run("git", ["rev-parse", "--verify", "--quiet", remoteRef]).ok && aheadOf(run, `${base}..${remoteRef}`) === 0) {
    return run("git", ["branch", branch, base]).ok ? "reset" : "absent";
  }
  return "absent";
}
