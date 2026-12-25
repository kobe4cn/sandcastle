// PR 验收（#707，ADR 0017）的本地临时合并：把 PR 的 head 合进最新 base，得到一个只在本机的临时分支给
// 验收会话跑测试——不 checkout、不碰工作区（merge-tree / commit-tree 都不需要），所以可以在宿主机仓库里
// 直接跑。head 先核对：fetch 到的远端 head 不等于调用方给的 headSha 就返回 stale（PR 在挑选和验收之间又推
// 了，验的会必须是看到的会）；任何一步 git 跑不下来（fetch 挂、输出解析不出）也按 stale 处理——结论是
// 「无法证明远端 head 还是这个」，宁可不合也不猜（fail-closed，同 browserStale 的口径）。有冲突只报冲突
// 文件、不建任何分支（ADR 0017：冲突不复用 rebase 补救，见 #653）；干净时用 commit-tree 造合并提交（父顺序
// base 在前、head 在后）、branch -f 指过去，不推送——分支只在本机，验收完由 dropTempMerge 删。本议题只做
// 库函数，不接进 main.ts（#657 的验收会话调）。
// The local temp merge for PR acceptance (#707, ADR 0017): merges a PR's head into the up-to-date base as a
// local-only temp branch for the acceptance session to test on — no checkout, no working-tree touch (merge-tree
// / commit-tree need neither), so it runs straight in the host's repository. The head is verified first: a
// fetched remote head differing from the caller's headSha returns stale (the PR was pushed to between picking
// and accepting; the session must test what was seen); any git step that can't run (a failed fetch, an
// unparseable output) is treated as stale too — the conclusion being "can't prove the remote head is still
// this one", better not to merge than to guess (fail-closed, as browserStale). A conflict only reports the
// conflicting files and creates no branch (ADR 0017: a conflict doesn't reuse the rebase rescue, see #653); a
// clean merge builds the merge commit with commit-tree (parents ordered base first, head second) and points
// branch -f at it, without pushing — the branch stays local and dropTempMerge removes it after the acceptance.
// This ticket only provides the library function; main.ts isn't wired (the #657 acceptance session calls it).

import { shellQuote } from "./shell.ts";

/** tempMerge 的输入：remote / base / branch 来自 forge 或配置，id 是 PR 号（进临时分支名）。 / tempMerge's input: remote / base / branch come from the forge or config; id is the PR number (it goes into the temp branch name). */
export type TempMergeInput = { remote: string; base: string; branch: string; headSha: string; id: string };

/**
 * tempMerge 的结果：clean 是建好的临时分支（名字和合并提交）；conflict 列冲突文件（没建任何分支）；stale
 * 是远端 head 对不上给定的 headSha——或 fetch / git 判断不了，同按「验不了这个 head」处理。conflict / stale
 * 带上解析到的 baseSha（没解析到就是空串）：#708 起调用方按 `id@headSha@baseSha` 做本次运行的挡板键——
 * base 或 head 变了才重试、同一组合只记一次结论（排在前面的候选一直冲突也不会饿死后面的）。
 * tempMerge's outcome: clean is the created temp branch (its name and merge commit); conflict lists the
 * conflicting files (no branch created); stale means the remote head doesn't match the given headSha — or the
 * fetch / git couldn't tell, handled the same as "this head can't be accepted". conflict / stale carry the
 * resolved baseSha (empty when none was): since #708 the caller keys this run's blocking set by
 * `id@headSha@baseSha` — retried only when the base or head changed, one recorded verdict per combination (a
 * front candidate stuck in conflicts no longer starves the ones behind it).
 */
export type TempMergeResult =
  | { kind: "clean"; branch: string; sha: string }
  | { kind: "conflict"; files: string[]; baseSha: string }
  | { kind: "stale"; baseSha: string };

/** git 命令的注入（照 ticket-branch.ts 的 Run，测试注入 cwd 固定的 execFileSync）。 / The git-command injection (as ticket-branch.ts's Run; tests inject an execFileSync pinned to a cwd). */
export type TempMergeRun = (cmd: string, args: string[]) => { ok: boolean; stdout: string };

/**
 * 把 PR 的 head（remote 上 branch 的最新）合进 remote 上 base 的最新，在本机建临时分支
 * sandcastle/accept-<id>-<sha8> 指向合并提交，不推送。fetch 后读它更新的远端跟踪 ref
 * refs/remotes/<remote>/<ref>（照 syncTargetBranch 的口径），不读整个仓库共用的 FETCH_HEAD——宿主机上别的
 * 工作流的并发 fetch 会覆盖它，读到别的分支的 sha 就会在错的 base 上合；读不到照旧 stale。
 * base 与 head 都以解析出的 sha 传给 merge-tree / commit-tree（不把 ref 名拼进命令字符串）。
 * Merges the PR's head (the latest of branch on remote) into the latest of base on remote, creating the local
 * temp branch sandcastle/accept-<id>-<sha8> at the merge commit, without pushing. After each fetch it reads the
 * remote-tracking ref the fetch updated, refs/remotes/<remote>/<ref> (as syncTargetBranch does), never the
 * repository-wide FETCH_HEAD — a concurrent fetch from another workflow on the host overwrites it, and reading
 * another branch's sha would merge onto the wrong base; an unreadable ref is still stale. Base and head reach merge-tree / commit-tree as resolved shas (ref names
 * never get spliced into a command string).
 */
export function tempMerge(deps: { run: TempMergeRun }, input: TempMergeInput): TempMergeResult {
  const fetched = deps.run("git", ["fetch", input.remote, input.branch]);
  if (!fetched.ok) return { kind: "stale", baseSha: "" };
  const head = deps.run("git", ["rev-parse", "--verify", "--end-of-options", `refs/remotes/${input.remote}/${input.branch}^{commit}`]);
  // 核对远端 head：对不上说明 PR 又推了（或 fetch 解析不出来），不合。
  // Verify the remote head: a mismatch means the PR was pushed to again (or the fetch didn't resolve); no merge.
  if (!head.ok || head.stdout.trim() !== input.headSha) return { kind: "stale", baseSha: "" };
  const fetchedBase = deps.run("git", ["fetch", input.remote, input.base]);
  if (!fetchedBase.ok) return { kind: "stale", baseSha: "" };
  const base = deps.run("git", ["rev-parse", "--verify", "--end-of-options", `refs/remotes/${input.remote}/${input.base}^{commit}`]);
  if (!base.ok) return { kind: "stale", baseSha: "" };
  const baseSha = base.stdout.trim();
  // merge-tree 有冲突时退出码 1、冲突文件列在 stdout 第一行（树 id）之后；`; true` 让 run 拿到 stdout（照
  // syncTargetBranch 的探测）。ref 经位置参数 "$1" "$2" 传给 sh，不拼进命令字符串。
  // merge-tree exits 1 on conflicts and lists the conflicting files after the first stdout line (the tree id);
  // `; true` lets run capture stdout (as syncTargetBranch's probe). The refs reach sh as positional "$1" "$2"
  // arguments, never spliced into the command string.
  const probe = deps.run("sh", ["-c", 'git merge-tree --write-tree --name-only "$1" "$2"; true', "sh", baseSha, input.headSha]);
  if (!probe.ok) return { kind: "stale", baseSha };
  const lines = probe.stdout.split("\n\n")[0]!.split("\n").filter(Boolean);
  if (lines.length === 0) return { kind: "stale", baseSha };
  const files = lines.slice(1);
  if (files.length > 0) return { kind: "conflict", files, baseSha };
  // commit-tree 不依赖仓库的 user 配置（宿主机仓库可能没配），-c 显式给身份；父顺序 base 在前、head 在后。
  // commit-tree doesn't depend on the repository's user config (a host repo may have none); -c sets the identity
  // explicitly. Parent order: base first, head second.
  const committed = deps.run("git", [
    "-c",
    "user.name=sandpipe",
    "-c",
    "user.email=pr-accept@sandpipe.invalid",
    "commit-tree",
    lines[0]!,
    "-p",
    baseSha,
    "-p",
    input.headSha,
    "-m",
    `Merge ${input.base} into ${input.branch} for PR acceptance (sandpipe)`,
  ]);
  if (!committed.ok) return { kind: "stale", baseSha };
  const sha = committed.stdout.trim();
  const branch = `sandcastle/accept-${input.id}-${input.headSha.slice(0, 8)}`;
  if (!deps.run("git", ["branch", "-f", branch, sha]).ok) return { kind: "stale", baseSha };
  return { kind: "clean", branch, sha };
}

/**
 * 验收完删掉 tempMerge 建的本地临时分支（分支只在本机，失败由调用方看着办——同名分支下次 branch -f 会
 * 覆盖，删不干净不致命）。
 * Removes the local temp branch tempMerge created once the acceptance is done (the branch is local-only;
 * a failure is the caller's call — the next branch -f overwrites the same name, so a leftover isn't fatal).
 */
export function dropTempMerge(deps: { run: TempMergeRun }, branch: string): void {
  deps.run("git", ["branch", "-D", branch]);
}

/**
 * 会话开会前把沙箱工作区的 `.claude/` 覆盖回 base（临时合并提交的第一父，调用方传 `${sha}^1`）的版本
 * （#753）：PR 能改写 hook、子代理和 skills，覆盖只保证开会话那一刻它们是 base 的版本。base 没有
 * `.claude/` 时（PR 新增、base 一直没装）先删再跳过 checkout，不当失败——整个命令在沙箱里以 sh 跑，
 * baseRef 经 shellQuote 进单引号，注入的文本跑不出引号。
 * Overwrites the sandbox worktree's `.claude/` back to the base version (the temp merge commit's first parent;
 * the caller passes `${sha}^1`) before the session opens (#753): a PR can rewrite hooks, subagents and skills,
 * and the overwrite only guarantees they are base's copies at the moment the session starts. Without a base
 * `.claude/` (the PR added it, base never onboarded) the removal still happens and the checkout is skipped,
 * never a failure — the whole command runs as sh inside the sandbox, with baseRef through shellQuote into
 * single quotes so injected text can't break out.
 */
export function restoreClaudeFromBase(baseRef: string): string {
  const ref = shellQuote(baseRef);
  return `rm -rf .claude && if git cat-file -e ${ref}:.claude 2>/dev/null; then git checkout ${ref} -- .claude; fi`;
}
