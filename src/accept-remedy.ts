// PR 验收（#663 系列，ADR 0017）的冲突补救：验收的临时合并在最新 base 上合不出干净结果（tempMerge 报
// conflict）时，把 base 普通合并进 PR 分支、再普通 push 的流程——不 rebase、不 force（ADR 0017「验收对象」：
// 远端分支的历史只前进、不重写）。merge、解冲突的 agent 会话、复审、受保护路径检查全部在注入的沙箱依赖里跑，
// 本模块只编排。开头照 tempMerge 先 fetch 并核对远端 head 仍是挑选时的 headSha（不是它、或 fetch / 解析不出，
// 都 stale：验的必须是看到的会，fail-closed）；分支名以 - 开头直接拒绝（git 子进程会把它当选项，一条 git 都不
// 调）；再按分支名把本地分支同步到远端（没有就建、落后就快进、领先判失败——有没推上去的提交，复审的
// remerge-diff 看不到普通提交，带着走等于未经复审就推；分叉也判失败，都留给人）。沙箱里 merge --no-edit <baseSha>，
// 退出码非 0 才调注入的 resolveConflicts()（agent 会话解决并完成合并）；随后本地检查（MERGE_HEAD 已清、
// baseSha 是 HEAD 的祖先，查不到都按不过，fail-closed）；受保护路径永远查，只看 c.headSha 到 HEAD 与 baseSha
// 到 HEAD 两个 diff 的交集——PR 本来就改的受保护文件（与 c.headSha 相同）不进交集、不挡，只挡补救新带来的文件
// （解冲突、合并后追加的提交都算，#663 decided 第 5 条）；复审无条件跑（解冲突是新的模型输出），过了才在宿主机普通 push（git 凭据在宿主机，
// #663 decided 第 3 条）。任一步失败返回 failed（reason 走 i18n）、不抛异常；merge 提交已建而后续失败时，
// best-effort 把本地分支退回原 head——远端从没收到它，退回只是别让下一次补救在没过复审的 merge 提交上继续。
// #746 起 main.ts 的 acceptOne 在 conflict 时调它，要不要补救由 shouldRemedy 把关（非自定义沙箱、非
// isolated provider、分支空闲、每个 head 一次；#761 起挂载不挡——默认沙箱项目的补救会话按会话强制 minimal）。
// The conflict remedy for PR acceptance (the #663 series, ADR 0017): when the acceptance's temp merge can't
// produce a clean result on the latest base (tempMerge reports a conflict), this flow merges base into the PR
// branch with a plain merge and pushes plainly — no rebase, no force (ADR 0017 "acceptance target": the remote
// branch's history only moves forward, never rewritten). The merge, the conflict-resolving agent session, the
// re-review and the protected-path check all run inside injected sandbox dependencies; this module only
// orchestrates. It starts as tempMerge does, fetching and verifying the remote head is still the picked headSha
// (anything else, a failed fetch or an unparseable ref, is stale: the session must test what was seen,
// fail-closed); a branch name starting with "-" is refused outright (a git subprocess would parse it as an
// option; not one git call happens); then it syncs the local branch to the remote by name (create when missing,
// fast-forward when behind; ahead fails — unpushed commits exist, and the re-review's remerge-diff can't see
// ordinary commits, so carrying them would push unreviewed; divergence fails too — both go to a human). In the
// sandbox: merge --no-edit <baseSha>, calling the injected
// resolveConflicts() only on a non-zero exit (an agent session resolves and finishes the merge); then the local
// checks (MERGE_HEAD gone, baseSha an ancestor of HEAD — an unreadable answer counts as not passing,
// fail-closed); the protected-path check always runs and looks only at the intersection of the c.headSha→HEAD
// and baseSha→HEAD diffs — protected files the PR itself changed (identical to c.headSha) never enter the
// intersection and don't block; only files the remedy newly brought in do (the resolution and commits added
// after the merge all count, #663 decision 5); the re-review always runs (conflict resolution is new model output), and only after it passes
// does the host push plainly (git credentials live on the host, #663 decision 3). Any failed step returns failed
// (reason via i18n) without throwing; when a merge commit was built but a later step fails, the local branch is
// best-effort reset to the original head — the remote never got it, and the reset only keeps the next remedy
// from building on an unreviewed merge commit. Since #746 main.ts's acceptOne calls it on a conflict, gated by
// shouldRemedy (no custom sandbox, non-isolated provider, a free branch, one attempt per head; since #761 mounts
// don't gate — a default-sandbox project's remedy sessions force minimal mounts per session).

import { ACCEPT_PUBLISH_MAX } from "./accept-session.ts";
import type { TempMergeRun } from "./accept-merge.ts";
import type { Messages } from "./i18n.ts";
import { prAcceptRemedyMarker, type PrAcceptCandidate } from "./pr-accept.ts";
import { redactSecrets } from "./redact.ts";
import { acceptCredentials, phaseCredentials, type CredentialPhase } from "./sandbox/credentials.ts";
import type { ResolvedRunPolicy } from "./sandbox/policy.ts";
import { shellQuote } from "./shell.ts";
import { t } from "./term.ts";

/**
 * runConflictRemedy 的结果：ok 带补救后分支的新 head（远端已收到）；stale 是远端 head 对不上挑选时的
 * headSha（或 fetch / 判断不了，照 tempMerge 的口径「验不了这个 head」）；failed 带给人看的原因（i18n）。
 * runConflictRemedy's outcome: ok carries the branch's new head after the remedy (the remote has it); stale means
 * the remote head doesn't match the picked headSha (or the fetch / git couldn't tell, "this head can't be
 * accepted" as tempMerge puts it); failed carries the human-facing reason (i18n).
 */
export type RemedyResult = { kind: "ok"; headSha: string } | { kind: "stale" } | { kind: "failed"; reason: string };

/**
 * 补救流程的注入：run / push / remote 在宿主机跑 git（fetch、分支同步、读 ref、push——凭据在宿主机，#663
 * decided 第 3 条）；openSandbox 给一个分支已 checkout 的沙箱（exec 跑命令、close 关掉后本地分支才能被
 * branch -f 回退）；resolveConflicts 是解冲突的 agent 会话（在沙箱里解决并完成 merge）；reReview 无条件复审
 * 补救的合并（pass / summary）；protectedCheck 是注入的 protectedBlock（永远调用，文件列表是 c.headSha→HEAD 与
 * baseSha→HEAD 两个 diff 的交集，取不到传 undefined，fail-closed）；log / warn 收终端输出。
 * The remedy flow's injections: run / push / remote drive git on the host (fetch, branch sync, reading refs,
 * push — credentials live on the host, #663 decision 3); openSandbox provides a sandbox with the branch checked
 * out (exec runs commands; only after close can the local branch be reset with branch -f); resolveConflicts is
 * the conflict-resolving agent session (resolves and finishes the merge in the sandbox); reReview unconditionally
 * re-reviews the remedy merge (pass / summary); protectedCheck is an injected protectedBlock (always called; the
 * file list is the intersection of the c.headSha→HEAD and baseSha→HEAD diffs, and an unreadable one passes
 * undefined, fail-closed); log / warn collect terminal output.
 */
export type RemedyDeps = {
  run: TempMergeRun;
  push: (branch: string) => Promise<{ ok: boolean; out: string }>;
  remote: string;
  m: Messages;
  openSandbox: () => Promise<{ exec: (cmd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>; close: () => Promise<void> }>;
  resolveConflicts: () => Promise<void>;
  reReview: () => Promise<{ pass: boolean; summary: string }>;
  protectedCheck: (files: string[] | undefined) => string | undefined;
  log: (s: string) => void;
  warn: (s: string) => void;
};

/**
 * 补救后复审用的 diff 命令（给下一个接线的子议题）：remerge-diff 只看合并提交里冲突是怎么解的，不重放两边的
 * 原有改动。
 * The diff command for the remedy's re-review (for the next wiring sub-ticket): remerge-diff shows only how the
 * conflicts were resolved in the merge commit, not both sides' pre-existing changes.
 */
export const REMEDY_DIFF_CMD = "git show --remerge-diff HEAD";

/**
 * 这个会话要不要签平台 token（纯函数，#746 评审抽出，main.ts 的 runAgent 与 allowedCredentials 共用，判定只有
 * 这一处）：accept（#706、ADR 0017）和验收冲突补救的两个会话——解冲突、复审（opts.noForgeToken）——都不签：
 * 它们在外部 PR 分支上干活，宿主机随后用自己的 git 凭据 push，会话不需要也拿不到任何平台 token；其余阶段
 * 照旧签。main.ts 删掉调用或在这里删掉 noForgeToken 判定，测试都会打红（#913 / #928 的口径：安全接线要有
 * 测试锁住）。
 * Whether this session gets a platform token minted (pure, extracted in the #746 review, shared by main.ts's
 * runAgent and allowedCredentials — the one place the decision lives): accept (#706, ADR 0017) and the acceptance
 * conflict remedy's two sessions — conflict resolution and re-review (opts.noForgeToken) — never do: they work on
 * the external PR branch while the host pushes with its own git credentials afterwards, so the sessions need no
 * platform token and must not hold one; every other phase mints as before. Dropping the call in main.ts or the
 * noForgeToken check here both go red in tests (the #913 / #928 rule: security wiring stays test-locked).
 */
export function sessionMintsToken(phase: string, noForgeToken?: boolean): boolean {
  return !(phase === "accept" || noForgeToken === true);
}

/**
 * tokenless 会话（accept 或 noForgeToken）的凭据清单（纯函数，#746 评审抽出，main.ts 的 allowedCredentials 只
 * 转传项目配置）：键取全集（没配清单；不走这条的话 .env 里的平台 token 会进会话）或本阶段 allow/deny 算出的
 * 键（配了清单；accept 时仍是 byPhase.accept，行为不变），再经 acceptCredentials 无条件去掉 forge 的 tokenEnv
 * 键和所有已知平台 token 键（PLATFORM_TOKEN_KEYS，#713），值按 env 现读——会话不拿任何平台 token。universe
 * 由调用方用 credentialUniverse 算好传进来（它读 .sandcastle/.env，留在外面），这个函数保持纯。
 * The tokenless session's (accept or noForgeToken) credential list (pure, extracted in the #746 review; main.ts's
 * allowedCredentials only forwards project config): the keys are the full set (no list configured; without this
 * path the platform token in .env would reach the session) or the phase's allow/deny result (list configured;
 * accept stays byPhase.accept, behavior unchanged), then acceptCredentials unconditionally drops the forge's
 * tokenEnv key and every known platform token key (PLATFORM_TOKEN_KEYS, #713), with values read from env — the
 * session gets no platform token at all. The universe is computed by the caller with credentialUniverse (it reads
 * .sandcastle/.env, so it stays outside) and passed in, keeping this function pure.
 */
export function tokenlessCredentials(
  phase: CredentialPhase,
  o: { policy: ResolvedRunPolicy; universe: readonly string[]; tokenEnv: string | undefined; env: Readonly<Record<string, string>> },
): Record<string, string> {
  const keys = o.policy.credentials === undefined ? [...o.universe] : phaseCredentials(o.policy, [...o.universe]).byPhase[phase];
  return acceptCredentials(keys, o.env, o.tokenEnv);
}

/**
 * 把 base 普通合并进 PR 的分支并 push（ADR 0017：不 rebase、不 force）。流程与失败处理见模块头；merge 提交
 * 建了而后续失败时，在沙箱关掉之后 best-effort 把本地分支退回 c.headSha（沙箱 worktree 占着分支时 branch -f
 * 会被挡，所以必须在关掉之后；退不动只警告，远端从没收到那个提交）。
 * Merges base into the PR's branch plainly and pushes (ADR 0017: no rebase, no force). See the module header for
 * the flow and failure handling; when a merge commit was built but a later step fails, the local branch is
 * best-effort reset to c.headSha after the sandbox closes (a sandbox worktree holding the branch would block
 * branch -f, hence strictly after; a failed reset only warns — the remote never got that commit).
 */
export async function runConflictRemedy(deps: RemedyDeps, c: PrAcceptCandidate, baseSha: string): Promise<RemedyResult> {
  const b = c.branch;
  // 分支名以 - 开头直接拒绝（#750）：后面的 git 子进程会把它当选项解析，一条 git 都不调。只拒 - 开头，不换成
  // isValidBranchName——它比 git 严，可能误拒合法的 PR 分支。
  // A branch name starting with "-" is refused outright (#750): the git subprocesses below would parse it as an
  // option; not one git call happens. Only a leading "-" is refused, not isValidBranchName — it is stricter than git
  // and could reject legal PR branch names.
  if (b.startsWith("-")) return { kind: "failed", reason: deps.m.remedyBadBranch(b) };
  const remoteRef = `${deps.remote}/${b}`;
  // fetch 并核对远端 head：不是挑选时的 headSha（或 fetch / 解析不出）就 stale，照 tempMerge 的口径不猜。
  // Fetch and verify the remote head: anything but the picked headSha (or a failed fetch / parse) is stale; as tempMerge decides, no guessing.
  if (!deps.run("git", ["fetch", deps.remote, b]).ok) return { kind: "stale" };
  const head = deps.run("git", ["rev-parse", "--verify", "--end-of-options", `refs/remotes/${deps.remote}/${b}^{commit}`]);
  if (!head.ok || head.stdout.trim() !== c.headSha) return { kind: "stale" };

  // 本地分支可能被过期的 worktree 占着（branch -f 会被挡）：先 prune，再照 syncExternalBranch 的口径按分支名同步。
  // A stale worktree may hold the local branch (blocking branch -f): prune first, then sync by branch name as syncExternalBranch does.
  if (!deps.run("git", ["worktree", "prune"]).ok) return { kind: "failed", reason: deps.m.remedySyncFailed("git worktree prune") };
  if (!deps.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]).ok) {
    if (!deps.run("git", ["branch", b, remoteRef]).ok) return { kind: "failed", reason: deps.m.remedySyncFailed(`git branch ${b} ${remoteRef}`) };
  } else if (deps.run("git", ["merge-base", "--is-ancestor", b, remoteRef]).ok) {
    if (!deps.run("git", ["branch", "-f", b, remoteRef]).ok) return { kind: "failed", reason: deps.m.remedySyncFailed(`git branch -f ${b} ${remoteRef}`) };
  } else if (!deps.run("git", ["merge-base", "--is-ancestor", remoteRef, b]).ok) {
    return { kind: "failed", reason: deps.m.remedyDiverged(b, deps.remote) };
  } else {
    // remoteRef 是 b 的祖先、而 b 不是 remoteRef 的祖先：本地领先（有没推上去的提交）。带着走的话失败路径回退
    // 到 c.headSha 会丢掉它们，成功路径又会一起 push 出去——而复审的 remerge-diff 看不到普通提交，等于未经
    // 复审就推（#750）。在 openSandbox 之前返回：mergeStarted 还是 false，不触发回退，本地分支保持不动。
    // remoteRef is an ancestor of b while b isn't an ancestor of remoteRef: the local branch is ahead (unpushed
    // commits). Carrying them means the failure path's rollback to c.headSha would drop them, and the success path
    // would push them along — yet the re-review's remerge-diff can't see ordinary commits, i.e. pushing unreviewed
    // (#750). Returned before openSandbox: mergeStarted is still false, no rollback fires, the local branch stays.
    return { kind: "failed", reason: deps.m.remedyAhead(b, deps.remote) };
  }
  // 走到这说明本地刚对齐远端：领先和分叉都已在上面判失败，本地落后上面已经快进。
  // Reaching here means the local branch has just aligned with the remote: ahead and divergence both failed above,
  // and a behind local branch was fast-forwarded above.

  let opened: Awaited<ReturnType<RemedyDeps["openSandbox"]>> | undefined;
  // 只有 merge 开动之后的失败才考虑回退：之前的失败（stale、同步、分叉、领先）不该动本地分支（分叉 / 领先的
  // 本地提交是留给人的现场）。
  // Only a failure after the merge started warrants the rollback: earlier ones (stale, sync, divergence, ahead)
  // must not touch the local branch (a diverged / ahead branch's local commits are evidence for a human).
  let mergeStarted = false;
  const steps = async (): Promise<RemedyResult> => {
    const sandbox = await deps.openSandbox();
    opened = sandbox;
    deps.log(t(`  ↻ PR #${c.id} 冲突补救：把 ${deps.remote}/${c.base} 合进 ${b}`, `  ↻ PR #${c.id} conflict remedy: merging ${deps.remote}/${c.base} into ${b}`));
    // -c 显式给身份（沙箱仓库可能没配 user，照 tempMerge 的 commit-tree）；baseSha 过 shellQuote，不裸拼进命令字符串。
    // -c sets the identity explicitly (a sandbox repo may have no user, as tempMerge's commit-tree does); baseSha
    // goes through shellQuote, never spliced raw into the command string.
    const merge = await sandbox.exec(`git -c user.name=sandpipe -c user.email=pr-accept@sandpipe.invalid merge --no-edit ${shellQuote(baseSha)}`).catch(() => undefined);
    mergeStarted = true;
    if (merge === undefined) return { kind: "failed", reason: deps.m.remedyUnexpected(t("沙箱里 merge 没跑起来", "the merge didn't run in the sandbox")) };
    if (merge.exitCode !== 0) {
      try {
        await deps.resolveConflicts();
      } catch (err) {
        return { kind: "failed", reason: deps.m.remedyUnresolved(String(err)) };
      }
    }
    // MERGE_HEAD 残留：解冲突没完成合并、或干净 merge 后仍在；查不到「已清掉」也按残留（fail-closed）。
    // A leftover MERGE_HEAD: the resolution never finished the merge, or it's still there after a clean merge; an unconfirmable removal counts as leftover too (fail-closed).
    const mergeHead = await sandbox.exec('test -f "$(git rev-parse --git-path MERGE_HEAD)"').catch(() => undefined);
    if (mergeHead === undefined || mergeHead.exitCode === 0) return { kind: "failed", reason: deps.m.remedyMergeHeadLeft };
    // base 得是 HEAD 的祖先：merge --continue 之后提交形状不对（或查不了）都按不对处理。
    // The base must be an ancestor of HEAD: a wrong commit shape after merge --continue (or an unreadable answer) is treated as wrong.
    const ancestor = await sandbox.exec(`git merge-base --is-ancestor ${shellQuote(baseSha)} HEAD`).catch(() => undefined);
    if (ancestor === undefined || ancestor.exitCode !== 0) return { kind: "failed", reason: deps.m.remedyNotAncestor(baseSha) };
    // 受保护路径永远查，交集取两个显式端点：PR head（c.headSha）到 HEAD、baseSha 到 HEAD 都变了的文件，正是
    // 补救新带来的——不论来自解冲突还是合并后追加的普通提交。不再看 HEAD^2：
    // 解冲突会话完成合并后再追加普通提交时 HEAD 不是合并提交，按 HEAD^2 判断会整段跳过（fail-open）。
    // PR 本来就改的受保护文件与 c.headSha 相同、base 自己带来的与 baseSha 相同，都不进交集；快进 / Already
    // up to date 交集天然为空，不需要跳过分支。
    // The protected-path check always runs, intersecting two explicit endpoints: files changed both from the PR
    // head (c.headSha) to HEAD and from baseSha to HEAD — exactly what the remedy introduced, whether from the
    // resolution or an ordinary commit added after finishing the merge.
    // HEAD^2 is no longer consulted: when the resolving session finishes the merge and then adds an ordinary
    // commit, HEAD isn't a merge commit and a HEAD^2 probe would skip the check entirely (fail-open). Protected
    // files the PR itself changed equal c.headSha and the base's own changes equal baseSha, so neither enters the
    // intersection; a fast-forward / "Already up to date" naturally yields an empty one, so no skip branch is needed.
    const d1 = await sandbox.exec(`git diff --name-only ${shellQuote(c.headSha)} HEAD`).catch(() => undefined);
    const d2 = await sandbox.exec(`git diff --name-only ${shellQuote(baseSha)} HEAD`).catch(() => undefined);
    const files = d1 !== undefined && d1.exitCode === 0 && d2 !== undefined && d2.exitCode === 0
      ? d2.stdout.split("\n").filter(Boolean).filter((f) => d1.stdout.split("\n").includes(f))
      : undefined; // 取不到 → undefined：注入的 protectedBlock 会按命中挡 / unreadable → undefined: the injected protectedBlock treats it as a hit
    const block = deps.protectedCheck(files);
    if (block) return { kind: "failed", reason: block };
    // 复审无条件跑：解冲突是新的模型输出（#663 decided 第 5 条）；会话本身抛错也按不过。
    // The re-review always runs: the resolution is new model output (#663 decision 5); a throwing session counts as not passing.
    let verdict: { pass: boolean; summary: string };
    try {
      verdict = await deps.reReview();
    } catch (err) {
      verdict = { pass: false, summary: String(err) };
    }
    if (!verdict.pass) return { kind: "failed", reason: deps.m.remedyReReview(verdict.summary) };
    // 新 head 从宿主机读：沙箱 worktree 和宿主机共享 ref。
    // The new head is read on the host: the sandbox worktree shares refs with it.
    const newHead = deps.run("git", ["rev-parse", "--verify", "--end-of-options", `refs/heads/${b}^{commit}`]);
    if (!newHead.ok) return { kind: "failed", reason: deps.m.remedySyncFailed(`git rev-parse refs/heads/${b}`) };
    // 普通 push（不 force、不重试：被拒就是 failed，交给调用方发补救评论）。
    // A plain push (no force, no retry: a rejection is a failed, the caller posts the remedy comment).
    let pushed: { ok: boolean; out: string };
    try {
      pushed = await deps.push(b);
    } catch (err) {
      pushed = { ok: false, out: String(err) };
    }
    if (!pushed.ok) return { kind: "failed", reason: deps.m.remedyPushRejected(pushed.out) };
    return { kind: "ok", headSha: newHead.stdout.trim() };
  };

  let outcome: RemedyResult;
  try {
    outcome = await steps();
  } catch (err) {
    // 注入依赖的意外失败也不抛出去（议题的约定：不抛异常），兜底成 failed。
    // An unexpected failure of an injected dependency never escapes either (the ticket's contract: no throwing); it bottoms out as failed.
    outcome = { kind: "failed", reason: deps.m.remedyUnexpected(String(err)) };
  } finally {
    if (opened !== undefined) {
      try {
        await opened.close();
      } catch (err) {
        deps.warn(t(`  ⚠ 冲突补救：关沙箱失败：${String(err)}`, `  ⚠ conflict remedy: closing the sandbox failed: ${String(err)}`));
      }
    }
  }
  // merge 提交已建而后续失败：把本地分支退回原 head（沙箱已关，branch -f 不再被 worktree 挡），best-effort。
  // A merge commit was built and a later step failed: reset the local branch to the original head (the sandbox is
  // closed, so branch -f is no longer blocked by a worktree), best-effort.
  if (outcome.kind === "failed" && mergeStarted) {
    const local = deps.run("git", ["rev-parse", "--verify", "--end-of-options", `refs/heads/${b}^{commit}`]);
    if (!local.ok) {
      deps.warn(t(`  ⚠ 冲突补救：读不回本地分支 ${b}，跳过回退`, `  ⚠ conflict remedy: local branch ${b} unreadable; skipping the rollback`));
    } else if (local.stdout.trim() !== c.headSha && !deps.run("git", ["branch", "-f", b, c.headSha]).ok) {
      deps.warn(t(`  ⚠ 冲突补救：本地分支 ${b} 没能退回 ${c.headSha.slice(0, 8)}`, `  ⚠ conflict remedy: local branch ${b} couldn't be reset to ${c.headSha.slice(0, 8)}`));
    }
  }
  return outcome;
}

/**
 * 补救失败后发到 PR 的评论正文（纯函数）：第一行是 #744 的补救标记（parseRemedyMarkers 只认第一行，倒回来
 * 能把这次失败记成「这个 head 补救过一次」）；接着是请作者自己合并 base、解决冲突的说明和失败原因。原因来自
 * 看过不可信 PR 代码的会话输出（push 输出、异常文本都可能在里面，#746），先过两层脱敏——已知凭据值换成 ***
 * （secrets 传 knownSecrets 的值清单）、URL 的 userinfo 整段遮成 `//***@`（短于脱敏阈值或不在清单里的
 * `user:pass@` 由它兜底）——再 `<!--` 全部转义成 `&lt;!--`（照 acceptPublishBody 的规则——夹一个认领 / 已验
 * 标记就会被当成宿主机写的）；超过 ACCEPT_PUBLISH_MAX 字先脱敏转义再截断，保证总长有上界。补救没有本地报告
 * 文件，不能直接调 acceptPublishBody（它会附「本地报告」尾行）。
 * The comment body posted to the PR after a failed remedy (pure): the first line is #744's remedy marker
 * (parseRemedyMarkers reads only the first line, so the failure can be counted back as "this head had one remedy
 * attempt"); then the explanation asking the author to merge base and resolve the conflicts themselves, plus the
 * failure reason. The reason comes from session output that has seen untrusted PR code (push output and exception
 * text may both be in it, #746), so it goes through two redaction layers first — known credential values become ***
 * (secrets carries knownSecrets' values) and a URL's userinfo is masked wholesale to `//***@` (the backstop for a
 * `user:pass@` under the redaction threshold or missing from the list) — then every `<!--` becomes `&lt;!--`
 * (after acceptPublishBody's rule — a smuggled claim / accepted marker would count as host-written); anything over
 * ACCEPT_PUBLISH_MAX chars is redacted and escaped first, then truncated, keeping the total length bounded. A
 * remedy has no local report file, so acceptPublishBody can't be called directly (it appends a "local report" line).
 */
export function remedyCommentBody(m: Messages, sha: string, reason: string, secrets: readonly string[] = []): string {
  const clean = redactSecrets(reason, secrets).replace(/\/\/[^/@\s]*@/g, "//***@");
  const body = `${prAcceptRemedyMarker(sha)}\n\n${m.remedyComment(clean.replaceAll("<!--", "&lt;!--"))}`;
  return body.length > ACCEPT_PUBLISH_MAX
    ? `${body.slice(0, ACCEPT_PUBLISH_MAX)}\n\n${t("（补救评论超长，已截断）", "(remedy comment over the length limit, truncated)")}`
    : body;
}

/**
 * 补救在宿主机 push 的参数数组（纯函数，#746 评审抽出，main.ts 只拿它调 gitRemote）：普通 push、不 force
 * （ADR 0017「验收对象」：远端分支的历史只前进、不重写），前面带 -c core.hooksPath=/dev/null 的纵深防护——
 * minimal 挂载里 agent 改不了 hooks，就算改了宿主机也不执行。参数数组只有这里有，测试锁住（去掉 hooksPath
 * 或改成 force 都打红）。
 * The argv for the remedy's host-side push (pure, extracted in the #746 review; main.ts only hands it to
 * gitRemote): a plain push, no force (ADR 0017 "acceptance target": the remote branch's history only moves
 * forward, never rewritten), preceded by the -c core.hooksPath=/dev/null defense in depth — in a minimal mount
 * the agent can't touch hooks, and even if it did the host wouldn't run them. The argv lives only here, locked by
 * tests (dropping hooksPath or switching to force both go red).
 */
export function remedyPushArgs(remote: string, branch: string): string[] {
  return ["-c", "core.hooksPath=/dev/null", "push", remote, `${branch}:${branch}`];
}

/**
 * 补救结果 → 要不要在 PR 上评论、评论正文（纯函数，#746 评审抽出，main.ts 只负责把返回的正文发出去）：
 * 只有 failed 评论——正文走 remedyCommentBody（补救标记 + 脱敏，见它的 JSDoc），请作者自己解决；ok 不评论
 * （下一轮按新 head 重新验收）、stale 不评论（验不了这个 head，不是这个 PR 的错），都不该在 PR 上留声。
 * The remedy outcome → whether to comment on the PR and the body (pure, extracted in the #746 review; main.ts
 * only posts the returned body): only failed comments — the body comes from remedyCommentBody (the remedy marker
 * plus redaction, see its JSDoc) asking the author to resolve it themselves; ok stays silent (the next pass
 * re-accepts the new head) and stale stays silent (this head couldn't be verified, not the PR's fault) — neither
 * should leave a trace on the PR.
 */
export function remedyComment(m: Messages, sha: string, r: RemedyResult, secrets: readonly string[] = []): string | undefined {
  return r.kind === "failed" ? remedyCommentBody(m, sha, r.reason, secrets) : undefined;
}

/**
 * 这次 conflict 要不要补救（纯函数，#746，接线在 main.ts 的 acceptOne）：按顺序判四个条件——这个 head 已经
 * 补救过一次（remedyTried，#744 的标记评论记的）、分支正被 running 里的交付议题占用（补救要占一个验收并发位，
 * 和交付议题抢同一个 worktree 分支会打架）、沙箱 provider 是 isolated（format-patch 同步会丢 merge 提交，
 * #761 决定仍跳过，支持 isolated 另开一个议题；isolated provider 只能经 project.sandbox 配、必然同时是自定义沙箱，
 * 所以要放在 customSandbox 之前判，否则它的文案永远打不出来）、项目用自定义 sandbox（挂载由它自己决定，
 * 按会话强制 minimal 也不生效，.git 可能可写——agent 写进 .git/config 的 core.fsmonitor / core.sshCommand /
 * credential.helper 等会在宿主机随后的 git 命令里执行，core.hooksPath=/dev/null 挡不住，见 #761）——
 * 任一条命中就不补救，why 是 t() 的中英成对终端日志文案（调用方原样 console.log）。
 * 挂载不再参与：#761 起默认沙箱项目的补救会话按会话强制 minimal 挂载（profile.ts 的 remedyMountPolicy），
 * 没配 minimal 的项目也能补救。
 * Whether to remedy this conflict (pure, #746, wired in main.ts's acceptOne): four conditions in order — the head
 * has had its one remedy attempt (remedyTried, recorded by #744's marker comment), the branch is held by a delivery
 * ticket in running (the remedy holds an acceptance slot, and contending with a delivery ticket over the same
 * worktree branch would clash), the sandbox provider is isolated (format-patch sync would drop the merge commit;
 * the #761 decision keeps skipping it, supporting isolated is a separate ticket; an isolated provider can only arrive
 * via project.sandbox and is always a custom sandbox too, so it must be checked before customSandbox or its message
 * never prints), the project uses a custom sandbox (it decides its own mounts, so forcing minimal per session has no
 * effect and .git may be writable — core.fsmonitor / core.sshCommand / credential.helper the agent writes into
 * .git/config would run in the host's later git commands, which core.hooksPath=/dev/null doesn't stop; see #761) —
 * any hit skips, with why carrying the paired zh/en terminal log text from t() (the caller logs it verbatim).
 * Mounts no longer participate: since #761 a default-sandbox project's remedy sessions force minimal mounts per
 * session (remedyMountPolicy in profile.ts), so projects without minimal mounts remedy too.
 */
export function shouldRemedy(
  c: PrAcceptCandidate,
  o: { branchBusy: boolean; customSandbox: boolean; isolated: boolean },
): { ok: true } | { ok: false; why: string } {
  if (c.remedyTried)
    return {
      ok: false,
      why: t(
        `  ↻ PR #${c.id} 的 head ${c.headSha.slice(0, 8)} 已补救过一次，不再补救（失败评论在请作者自己解决）`,
        `  ↻ PR #${c.id}'s head ${c.headSha.slice(0, 8)} has had one remedy attempt; not remedying again (the failure comment asks the author to resolve it)`,
      ),
    };
  if (o.branchBusy)
    return {
      ok: false,
      why: t(
        `  ↻ PR #${c.id} 的分支 ${c.branch} 正被别的交付议题占用，本轮不补救`,
        `  ↻ PR #${c.id}'s branch ${c.branch} is held by another delivery ticket; no remedy this pass`,
      ),
    };
  if (o.isolated)
    return {
      ok: false,
      why: t(
        `  ↻ PR #${c.id} 的沙箱 provider 是 isolated（format-patch 同步会丢 merge 提交），不补救（支持 isolated 另开一个议题）`,
        `  ↻ PR #${c.id}'s sandbox provider is isolated (format-patch sync would drop the merge commit); no remedy (supporting isolated is a separate ticket)`,
      ),
    };
  if (o.customSandbox)
    return {
      ok: false,
      why: t(
        `  ↻ PR #${c.id} 用的是自定义沙箱，挂载不由 runPolicy.mounts 决定（.git 可能可写），不补救（见 #761）`,
        `  ↻ PR #${c.id} uses a custom sandbox, whose mounts runPolicy.mounts doesn't decide (.git may be writable); no remedy (see #761)`,
      ),
    };
  return { ok: true };
}
