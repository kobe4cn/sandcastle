// 重新开工时旧议题分支的处理（#414）：议题第一次开工失败后，本地 `sandcastle/issue-<n>` 分支留在旧的 main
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

import { spawnSync } from "node:child_process";
import type { Run } from "./lifecycle.ts";
import { SH_TIMEOUT_MS, shellQuote, trySh } from "./shell.ts";

/**
 * 旧议题分支重置的结果：`reset` 已重置 / 重建到 base；`kept` 有自己的提交（或判断不了），不动；`absent`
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

/** ref 的 sha，取不到时 undefined。 / A ref's sha, undefined when it can't be read. */
const shaOf = (run: Run, ref: string): string | undefined => {
  const r = run("git", ["rev-parse", "--verify", "--quiet", ref]);
  return r.ok ? r.out.trim() : undefined;
};

/**
 * 把没有自己提交的议题分支重置到 base（在宿主机当前目录跑 git，调用方先 fetch 好 base）。git 命令失败时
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

/**
 * 目标分支在远端不存在时从 base 建出来推上去（#592、ADR 0016）：议题要合进集成分支时，工作分支从
 * `<remote>/<target>` 切、PR 的 base 和 rebase 都对着它，开工前先在这里保证它在远端存在。
 * `git ls-remote --heads <remote> <target>` 有输出说明已存在，不动（created:false）；没有就先 fetch base、
 * 再 `git push <remote> <remote>/<base>:refs/heads/<target>` 建出来（created:true；fetch 让推上去的是最新
 * base，不是宿主机记的旧跟踪 ref——push 本身也会更新本地的远端跟踪 ref）。任何 git 失败都不抛：返回
 * created:false 和 warn（失败输出）交给调用方打日志，随后的建沙箱会按不存在的 base 失败、走原有失败路径
 * （fail-closed）。
 * Create the target branch from the base and push it when it's missing on the remote (#592, ADR 0016): a ticket
 * merging into an integration branch is cut from `<remote>/<target>` and faces it as the PR base and rebase target,
 * so this makes sure it exists remotely before work starts. Output from `git ls-remote --heads <remote> <target>`
 * means it exists — untouched (created:false); otherwise fetch the base, then `git push <remote> <remote>/<base>:
 * refs/heads/<target>` creates it (created:true; the fetch makes what goes up the latest base rather than the stale
 * tracking ref the host remembers — the push also updates the local remote-tracking ref). Git failures never throw:
 * they return created:false plus warn (the failure output) for the caller to log; the sandbox creation afterwards
 * fails on the missing base and takes the existing failure path (fail-closed).
 */
export function ensureTargetBranch(
  target: string,
  base: string,
  remote: string,
  run: Run = trySh,
): { created: boolean; warn?: string } {
  const listed = run("git", ["ls-remote", "--heads", remote, target]);
  if (!listed.ok) return { created: false, warn: listed.out };
  if (listed.out.trim() !== "") return { created: false };
  const fetched = run("git", ["fetch", remote, base]);
  if (!fetched.ok) return { created: false, warn: fetched.out };
  const pushed = run("git", ["push", remote, `${remote}/${base}:refs/heads/${target}`]);
  return pushed.ok ? { created: true } : { created: false, warn: pushed.out };
}

/**
 * 沙箱里跑的 `git diff --name-only <range>` 命令字符串（#1235）：range 按空格拆词，每个词恰好加一次单引号再拼回。
 * 整段加引号会把 `<sha> HEAD` 并成一个词、git 收到错参数；调用方必须传原始 ref（不要预先 shellQuote），
 * 叠两层引号 git 会认不出 ref（`ambiguous argument`）。ref 里的元字符（目标分支来自 `branch:` 标签）进不了 shell 语法。
 * The `git diff --name-only <range>` command string run in the sandbox (#1235): the range is split on spaces and
 * each word quoted exactly once, then rejoined. Quoting the whole range would fuse `<sha> HEAD` into one word and
 * hand git the wrong argument; callers must pass raw refs (not pre-shellQuote'd) — two layers of quotes leave git
 * unable to resolve the ref (`ambiguous argument`). Metacharacters in a ref (the target branch comes from the
 * `branch:` label) stay out of shell syntax.
 */
export const diffNamesCommand = (range: string): string => `git diff --name-only ${range.split(" ").filter(Boolean).map(shellQuote).join(" ")}`;

/**
 * merge-tree 探测的结果（#1235）：`clean` 无冲突、带合并后的树 id（commit-tree 用）；`conflict` 带冲突文件
 * 列表（树 id 之后、空行之前）；`failed` 探测本身失败（坏 ref、git 太老不认 `--write-tree`、超时、输出认不出）
 * ——out 是给调用方打日志的说明文本。failed / conflict 一律不推送、不继续（fail-closed）。
 * The merge-tree probe's outcome (#1235): `clean` no conflict, with the merged tree id (for commit-tree);
 * `conflict` with the conflicting file list (after the tree id, before the blank line); `failed` the probe itself
 * failed (a bad ref, an old git without `--write-tree`, a timeout, an unrecognizable output) — out is the
 * explanation for the caller's log. failed and conflict never push nor carry on (fail-closed).
 * 按 status 区分的联合类型：只有 clean 带 tree，调用方判过 status 后直接取用，不用非空断言。
 * A union discriminated on status: only clean carries tree, so callers use it after checking status, no non-null assertion.
 */
export type MergeTreeResult =
  | { status: "clean"; tree: string; files: []; out: string }
  | { status: "conflict"; files: string[]; out: string }
  | { status: "failed"; files: []; out: string };

/** spawnSync 返回值的窄化形状（测试注入假 exec 用；spawnSync 的返回结构兼容）。 / The narrowed shape of spawnSync's return (for fake exec injection in tests; spawnSync's return is structurally compatible). */
type ProbeRun = { status: number | null; stdout: string; stderr: string; error?: { message: string } };

/** 默认的探测执行：spawnSync 带宿主机命令的统一超时。 / The default probe exec: spawnSync with the uniform host-command timeout. */
const defaultProbeExec = (cmd: string, args: string[]): ProbeRun => spawnSync(cmd, args, { encoding: "utf8", timeout: SH_TIMEOUT_MS });

/**
 * merge-tree 冲突探测（#1235）：参数数组直接调 git，不再把 ref 拼进 `sh -c` 的命令字符串——ref 名来自
 * 议题的 `branch:` 标签，任何人都能打。退出码 0 且只有一个树 id 才算 clean；退出码 1 且有冲突文件才算
 * conflict；其他一律 failed：status 为 null / 超时、退出码 128（坏 ref）、旧 git 不认 `--write-tree`（用法
 * 错误，退出码 >1）、stdout 为空、退出码 0 却带文件、退出码 1 却没有冲突文件——`; true` 的老写法把这些
 * 全吞成「探测通过」，现在显式区分（fail-closed）。调用方在 failed / conflict 时都不许继续合并或推送。
 * The merge-tree conflict probe (#1235): git is invoked with an argument array, refs are no longer concatenated
 * into a `sh -c` command string — the ref names come from the ticket's `branch:` label, which anyone can set. Exit
 * 0 with exactly one tree id is clean; exit 1 with conflicting files is conflict; everything else is failed: a
 * null status / timeout, exit 128 (a bad ref), an old git without `--write-tree` (a usage error, exit >1), empty
 * stdout, exit 0 carrying files, or exit 1 without conflicting files — the old `; true` swallowed all of these
 * into "probe passed", and they are now told apart (fail-closed). Callers must not merge or push on failed or
 * conflict.
 */
export function mergeTreeProbe(a: string, b: string, exec: (cmd: string, args: string[]) => ProbeRun = defaultProbeExec): MergeTreeResult {
  const r = exec("git", ["merge-tree", "--write-tree", "--name-only", a, b]);
  // failed 的说明文本：stderr 优先（git 的报错），超时等 spawnSync 抛错用 error 的消息，最后才是 stdout。
  // The failure text: stderr first (git's error), a timeout or other spawnSync error uses error's message, stdout last.
  const failureText = r.stderr.trim() || r.error?.message || r.stdout.trim();
  if (r.status !== 0 && r.status !== 1) return { status: "failed", files: [], out: failureText };
  const lines = r.stdout.split("\n\n")[0]!.split("\n").filter(Boolean);
  // 第一行是树 id，其余是冲突文件；空行隔开的说明段（Auto-merging、CONFLICT 等信息）不进文件列表。
  // The first line is the tree id, the rest the conflicting files; the informational section after the blank line (Auto-merging, CONFLICT and the like) stays out of the file list.
  const [tree, ...files] = lines;
  if (r.status === 0 && tree !== undefined && files.length === 0) return { status: "clean", tree, files: [], out: r.stdout };
  if (r.status === 1 && files.length > 0) return { status: "conflict", files, out: r.stdout };
  return { status: "failed", files: [], out: failureText };
}

/**
 * 集成分支自动同步 baseBranch（#604、ADR 0016；开关 project.syncBranches，调度里每轮对有在做议题的集成分支
 * 各调一次）：集成分支落后 baseBranch 时把 baseBranch **合并**进去——不是 rebase，父议题 #585 的要求：集成分支
 * 上已经合入的议题不能被改写。不建 worktree、不动本地分支：fetch base 和 target 之后全程对着
 * `<remote>/<分支>` 的远端跟踪 ref 操作——merge-tree 探冲突（有冲突只返回冲突文件列表、不推送，冲突的新建议题在
 * 后续子议题做），没冲突用 commit-tree 以集成分支为第一父、base 为第二父造出合并提交，普通 push（不 force）
 * 推回 `<remote>/<target>`；被拒（别人刚推过）按 failed 返回、下一轮调度再试。任何 git 失败都不抛：返回
 * failed 和 warn（失败输出）交给调用方打日志（fail-closed，同 ensureTargetBranch）。
 * Auto-sync an integration branch with the baseBranch (#604, ADR 0016; the project.syncBranches switch, called once
 * per pass of scheduling for every integration branch with tickets in flight): when the integration branch is behind
 * the baseBranch, **merge** the baseBranch into it — not a rebase, which the parent ticket #585 requires: tickets
 * already merged into an integration branch must not be rewritten. No worktree, no local branch touched: after
 * fetching the base and the target everything works off the `<remote>/<branch>` remote-tracking refs — merge-tree
 * probes conflicts (a conflict only returns the conflicting file list, nothing pushed; ticketing conflicts is a
 * later child); when clean, commit-tree builds the merge commit with the integration branch as the first parent and
 * the base as the second, and a plain push (no force) sends it back to `<remote>/<target>`; a rejection (someone
 * just pushed) returns failed for the next scheduling pass to retry. Git failures never throw: they return failed
 * plus warn (the failure output) for the caller to log (fail-closed, as in ensureTargetBranch).
 */
export function syncTargetBranch(
  target: string,
  base: string,
  remote: string,
  run: Run = trySh,
): { status: "up-to-date" | "synced" | "conflict" | "failed"; files?: string[]; warn?: string } {
  const fetched = run("git", ["fetch", remote, base, target]);
  if (!fetched.ok) return { status: "failed", warn: fetched.out };
  const behind = run("git", ["rev-list", "--count", `${remote}/${target}..${remote}/${base}`]);
  const count = behind.ok ? Number.parseInt(behind.out, 10) : Number.NaN;
  if (!Number.isFinite(count)) return { status: "failed", warn: behind.out };
  if (count === 0) return { status: "up-to-date" };
  // 探测走 mergeTreeProbe（#1235）：参数数组直接调 git，ref 名（来自 branch: 标签 / branches 配置）不再拼进
  // `sh -c`；failed / conflict 都不推送。fetch / commit-tree / push 仍走注入的 run（测试用临时仓库）。
  // The probe goes through mergeTreeProbe (#1235): git runs from an argument array, the ref names (from the branch:
  // label / branches config) are no longer concatenated into `sh -c`; failed and conflict never push. fetch,
  // commit-tree and push still go through the injected run (tests use a temp repo).
  const probe = mergeTreeProbe(`${remote}/${target}`, `${remote}/${base}`);
  if (probe.status === "failed") return { status: "failed", warn: probe.out };
  if (probe.status === "conflict") return { status: "conflict", files: probe.files };
  const committed = run("git", ["commit-tree", probe.tree, "-p", `${remote}/${target}`, "-p", `${remote}/${base}`, "-m", `Merge ${base} into ${target} (sandpipe sync)`]);
  if (!committed.ok) return { status: "failed", warn: committed.out };
  const pushed = run("git", ["push", remote, `${committed.out.trim()}:refs/heads/${target}`]);
  return pushed.ok ? { status: "synced" } : { status: "failed", warn: pushed.out };
}

/**
 * Spot 回收前 checkpoint 的提升结果（E4b，#516）：`adopted` 旁路 ref 只快进地进了议题分支；`stale` checkpoint
 * 已在议题分支历史里（比如上一次提升过、或 syncOut 重放已带上了这些提交）；`diverged` 两者分叉或快进失败，议题
 * 分支不动；`none` 没有旁路 ref（或本地议题分支不存在、git 判断不了），什么都没动。
 * The outcome of promoting a pre-reclaim checkpoint (E4b, #516): `adopted` the sidecar ref fast-forwarded into the
 * ticket branch; `stale` the checkpoint already sits in the branch's history (a previous promotion, or syncOut's
 * replay already carrying the commits); `diverged` the two diverged or the fast-forward failed — the ticket branch
 * stays untouched; `none` no sidecar ref (or no local ticket branch, or git couldn't tell) — nothing moved.
 */
export type CheckpointResult = "none" | "adopted" | "stale" | "diverged";

/**
 * 把 Spot 回收前拉回的旁路 ref `refs/sandpipe/checkpoint/<branch>`（ecs.ts 的 checkpoint 每隔 checkpointS 秒
 * 经执行通道 fetch 进宿主机，E4b #516）只快进地提升进议题分支，重跑进 build 时在 resetStaleBranch 之前调。会话
 * 中只写旁路 ref、不碰议题分支：议题分支被上游的 worktree 检出着，fetch 进已检出的分支会被 git 拒绝，update-ref
 * 又不更新工作区，还会和上游 syncOut 的 `git am` 互相踩——所以等沙箱已关、重跑开工前才在这里提升。被 worktree
 * 检出时在那个 worktree 里 `merge --ff-only`（工作区跟着走），没检出时 `update-ref` 带旧 sha 防竞争。旁路 ref
 * 处理完就删（stale / diverged 也删，免得每次重跑都警告）。git 失败一律不抛、按不动处理。
 * Fast-forward the pre-reclaim sidecar ref `refs/sandpipe/checkpoint/<branch>` (fetched into the host every
 * checkpointS seconds by ecs.ts's checkpoint over the exec channel, E4b #516) into the ticket branch; build calls
 * this before resetStaleBranch on a rerun. During a session only the sidecar ref is written — the ticket branch
 * sits checked out in the upstream worktree, where a fetch into it is refused by git, update-ref leaves the working
 * tree behind, and both would trample upstream syncOut's `git am` — so the promotion waits until the sandbox is
 * closed and the rerun starts. Checked out in a worktree it's a `merge --ff-only` there (the working tree follows);
 * otherwise an `update-ref` carrying the old sha against races. The sidecar ref is dropped once handled (stale and
 * diverged drop it too, so reruns don't warn every time). Git failures never throw and count as "left alone".
 */
export function adoptCheckpoint(branch: string, run: Run = trySh): CheckpointResult {
  const ckptRef = `refs/sandpipe/checkpoint/${branch}`;
  const localRef = `refs/heads/${branch}`;
  const ckpt = shaOf(run, ckptRef);
  if (ckpt === undefined) return "none";
  const head = shaOf(run, localRef);
  if (head === undefined) return "none";
  const drop = () => run("git", ["update-ref", "-d", ckptRef]);
  // checkpoint 已在议题分支历史里：不用动。 / The checkpoint already sits in the branch's history: nothing to move.
  if (run("git", ["merge-base", "--is-ancestor", ckpt, head]).ok) {
    drop();
    return "stale";
  }
  // 判断不了快不快进（fail-closed）和真的分叉都按 diverged：不动议题分支，只删旁路 ref。
  // Both an undeterminable fast-forward (fail-closed) and a real divergence count as diverged: the ticket branch
  // stays put, only the sidecar ref is dropped.
  if (!run("git", ["merge-base", "--is-ancestor", head, ckpt]).ok) {
    drop();
    return "diverged";
  }
  // 分支被某个 worktree 检出（porcelain 里 branch 行所属块的 worktree 行）：update-ref 不更新那个工作区，在
  // 那个 worktree 里快进；列表读不出来时按 diverged 不动（fail-closed，同 resetStaleBranch 的处理）。
  // The branch is checked out in some worktree (the worktree line of the branch line's block): update-ref wouldn't
  // update that working tree, so fast-forward inside the worktree; an unreadable list counts as diverged — leave it
  // alone (fail-closed, as in resetStaleBranch).
  const list = run("git", ["worktree", "list", "--porcelain"]);
  if (!list.ok) {
    drop();
    return "diverged";
  }
  const lines = list.out.split("\n");
  const at = lines.indexOf(`branch ${localRef}`);
  if (at >= 0) {
    const wt = lines
      .slice(0, at + 1)
      .reverse()
      .find((l) => l.startsWith("worktree "))
      ?.slice("worktree ".length);
    if (wt !== undefined) {
      const merged = run("git", ["-C", wt, "merge", "--ff-only", ckpt]);
      drop();
      return merged.ok ? "adopted" : "diverged";
    }
  }
  // 没检出：update-ref 带旧 sha，撞上并发移动会失败、落到 diverged。 / Not checked out: update-ref with the old
  // sha — a concurrent move makes it fail and land on diverged.
  const moved = run("git", ["update-ref", localRef, ckpt, head]);
  drop();
  return moved.ok ? "adopted" : "diverged";
}
