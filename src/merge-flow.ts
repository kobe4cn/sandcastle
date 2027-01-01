// 合并收尾的编排：等 PR 上的检查（等的时候不占空位、放开宿主机锁）→ human-merge / main-broken 检查 → 合并 → 分支保护 / rebase 补救 → 留 PR。
// 撞 forge 限流不在这张表里（#871）：抛出 isForgeQuota 认得的错误，交给 main.ts 的 untilForgeQuota 等额度恢复后从落地重跑，不让出已过门槛的成果。
// 依赖全部从参数注入，由 main.ts 组装；本模块不 import main.ts（它加载时就跑主循环），测试注入假依赖。
// Orchestration of the merge finish: wait for the PR's checks (off the slot, with the host lock released) → the human-merge / main-broken checks → merge → branch protection / rebase recovery → leave the PR.
// A forge rate limit isn't in that table (#871): an error isForgeQuota recognizes is thrown for main.ts's untilForgeQuota to wait the quota out and rerun the landing, instead of giving up a gate-passed result.
// All dependencies are injected as parameters and assembled by main.ts; this module never imports main.ts (it runs the main loop on load), and tests inject fakes.

import { setTimeout as delay } from "node:timers/promises";
import { EXTERNAL_QUOTA } from "./events.ts";
import type { Forge, ForgeIssue, ForgePr, MergeMethod, PrCheck } from "./forge.ts";
import type { Messages } from "./i18n.ts";
import { splitChildren } from "./guide.ts";
import { freshSendBacks } from "./issue-lists.ts";
import { type ChecksWait, type ChecksWaitOptions, isBranchProtectionError, pendingRequired, waitForChecks } from "./merge-checks.ts";
import type { Project } from "./profile.ts";
import { attempt } from "./shell.ts";
import { t } from "./term.ts";
import type { Author } from "./trust.ts";

/**
 * humanMergeHold 一次判定的结果：议题或 PR 带 human-merge 标签（on 标出来自哪边，缺省当「议题」）、读标签出错
 * （同样带 on，fail-closed）、PR 上有可信作者的打回、读打回信号出错（fail-closed），或什么都没有（undefined，
 * 放行）。
 * The result of one humanMergeHold pass: the ticket or PR carries the human-merge label (on marks which side,
 * defaulting to the ticket), a label read error (on too, fail-closed), a trusted send-back on the PR, a send-back
 * read error (fail-closed), or nothing (undefined, merge may proceed).
 */
export type HumanMergeHold =
  | { label: string; on?: "issue" | "pr" }
  | { error: string; on?: "issue" | "pr" }
  | { sendBack: string }
  | { sendBackError: string }
  | undefined;

/**
 * 合并收尾要的依赖。waitForChecks / sleep / log / warn 不给就用真的，测试里注入假的。
 * Dependencies of the merge finish. waitForChecks / sleep / log / warn default to the real ones; tests inject fakes.
 */
export type MergeFlowDeps = {
  forge: Pick<Forge, "prChecks" | "prMergeable" | "mergePr" | "commentPr" | "requiredCheckNames">;
  mergeMethod: MergeMethod;
  mergeRequires: Project["mergeRequires"];
  M: Pick<Messages, "reasonChecksFailed" | "reasonChecksQuota" | "reasonChecksTimeout" | "reasonBranchProtection" | "reasonMergeFailed" | "rebaseMergeFailed" | "rebasedMerged" | "reasonMainBroken" | "reasonMainBrokenUnknown" | "reasonHumanMerge" | "reasonHumanMergeUnknown" | "reasonHumanMergePr" | "reasonHumanMergePrUnknown" | "reasonSendBack" | "reasonSendBackUnknown">;
  baseRef: string;
  /**
   * 目标分支的裸分支名（不带 `origin/`），required 模式下读分支保护的必需检查名单时用（#1425；forge.requiredCheckNames 的参数，
   * 分支名不合法时它抛错、这一轮算还在跑）。baseRef 带 remote 前缀，不能直接给它。不给时读不了名单：提示一次，照旧只按
   * PR 上已出现的必需检查判断（旧调用和旧测试不用改）。
   * The target branch's bare name (no `origin/`), used to read branch protection's required-check list in the required mode (#1425; the
   * argument of forge.requiredCheckNames, which throws on an illegal branch name and counts as still running that round). baseRef carries
   * the remote prefix and can't be passed to it. Without it the list can't be read: a hint prints once and the PR's already-present
   * required checks are judged as before (old callers and tests need no change).
   */
  baseBranch?: string;
  host: { release(): void; reacquire(): Promise<void> };
  ciWaiting: Set<string>;
  signalSlotFreed(): void;
  leaveForHuman(reason: string): void;
  /**
   * 给议题打上 / 去掉「在等检查 / 合并」的标记（main.ts 里是 sandcastle:merging 标签）。进程在等的时候被杀掉，标签留着，
   * 重启后按它直接回到等检查 / 合并，不重新实现。出错只警告，由实现方兜住。
   * Put / remove the "waiting for checks / merging" mark on the ticket (the sandcastle:merging label in main.ts). If the process is killed while waiting the label stays,
   * and a restart goes straight back to waiting / merging instead of reimplementing. Errors only warn; the implementation handles them.
   */
  markMerging?(on: boolean): void;
  /**
   * 合并前查一次开着的 main-broken 议题（ADR 0007）：有挡住本议题的议题时返回它的议题号，没有时返回 undefined。
   * 挡住本议题的议题坏的是集成分支时带上 branch（#619、ADR 0016），坏的是 baseBranch 时不带——文案逐字不变。
   * 列议题出错时返回 error，由调用方按有议题处理（fail-closed 留 PR）。main.ts 里是 forge.listOpenIssues。
   * Look up the open main-broken tickets once before merging (ADR 0007): returns the number of the one holding this ticket, or undefined when there's none.
   * When the holding ticket breaks an integration branch, branch comes along (#619, ADR 0016); a broken baseBranch omits it — the wording stays byte-identical.
   * A listing error returns error and the caller treats it as a hold (fail-closed, PR left open). In main.ts this is forge.listOpenIssues.
   */
  mainBrokenHold?(): { blocker: number; branch?: string } | { error: string } | undefined;
  /**
   * 合并前重读一次议题和 PR 的 human-merge 标签、再查 PR 上的打回信号（#641、#913）：议题带 labels.humanMerge 时返回
   * { label }（实际标签名，给文案用），PR 带时返回 { label, on: "pr" }；读标签出错返回 error（PR 的标签出错带
   * on: "pr"）、由调用方按带标签处理（fail-closed 留 PR）；PR 上有可信作者晚于分支最新提交的打回信号时返回
   * { sendBack }（作者 login），读打回信号出错返回 { sendBackError }（同样 fail-closed）；没有标签、没有信号
   * 或不给这个依赖返回 undefined。on 缺省时当「议题」，旧调用和旧测试不用改。和 mainBrokenHold 一样用平台实时
   * 接口（不用排期时缓存的 issue.labels / forge 的 PR 视图缓存），实现进行到一半才补上的标签、等 CI 期间发的
   * 打回也生效；标签谁打的不查——它只会让合并更严，冒用也只会多留一个 PR（ADR 0006 只放宽可信截面的地方才查
   * 人）；打回信号只认可信作者（ADR 0006），由 humanMergeGate 经 sendBackHold 判。main.ts 接进 humanMergeGate
   * 的是 forge.listOpenIssues、forge.prLabels 和 forge.viewPr。
   * Re-read the human-merge label on the ticket and the PR once before merging, then check the PR's send-back
   * signals (#641, #913): { label } (the actual label name, for the copy) when the ticket carries labels.humanMerge,
   * { label, on: "pr" } when the PR does; error when labels can't be read (on: "pr" for the PR's, the caller treats
   * it as carrying the label, fail-closed, PR left open); { sendBack } (the author's login) when a trusted author
   * left a send-back signal newer than the branch's latest commit, { sendBackError } when those can't be read
   * (fail-closed too); undefined when there's no label, no signal or the dep isn't wired. A missing on means "the
   * ticket", so old callers and tests need no change. Like mainBrokenHold it uses the forge's live interfaces (not
   * the labels cached at scheduling or a cached PR view), so a label added mid-implementation or a send-back left
   * while CI runs counts too; whoever added a label isn't checked — it only makes merging stricter, so a forged one
   * just leaves one more PR open (ADR 0006 checks people only where trust widens); a send-back only counts from a
   * trusted author (ADR 0006), judged by humanMergeGate via sendBackHold. In main.ts this is forge.listOpenIssues,
   * forge.prLabels and forge.viewPr, wired into humanMergeGate.
   */
  humanMergeHold?(): HumanMergeHold;
  /**
   * 现在的时间（毫秒时间戳；#1426）：算等检查的截止时间用，测试里注入假时钟。不给就是 Date.now。给了时它和 waitForChecks
   * 轮询用的 now 是同一个函数（waitChecksOffSlot 原样传下去）：合并被分支保护挡回后回去等，用的是第一次等待算下的截止时间，
   * 两边时钟不一样会把剩余时间算错。
   * The current time (ms timestamp; #1426): for the wait's deadline; tests inject a fake clock. Defaults to Date.now. When given it is
   * the same function waitForChecks polls with (passed down as is by waitChecksOffSlot): going back to waiting after a merge was
   * blocked by branch protection uses the deadline fixed at the first wait, and different clocks on the two sides would miscount the time left.
   */
  now?: () => number;
  waitForChecks?: typeof waitForChecks;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
};

/**
 * rebase 补救的结果。held 表示是被 main-broken 议题挡下的（ADR 0007），带合并流程要打的那行终端输出，
 * 调用方照打、不写成合并失败。撞 forge 限流不走这个返回值（#871）：直接抛出限流错误交给外层等待。
 * The result of rebase recovery. held marks being held by a main-broken ticket (ADR 0007) and carries the terminal
 * line to print; the caller logs it instead of reporting a merge failure. A forge rate limit never comes back as
 * this result (#871): the quota error throws to the outer waiter instead.
 */
export type MergeResult = { ok: true } | { ok: false; reason: string; held?: { line: string } };

/**
 * 开着的 main-broken 议题会不会挡住这个议题：挡时返回挡它的议题号，不挡时返回 undefined。
 * main-broken 议题本身、它们 `## Split into` 列出的子议题都不挡（两个 main-broken 议题互不挡，免得修复议题互相死锁）；
 * 其他的议题被第一个开着的 main-broken 议题挡住（ADR 0007）。子议题只认列表项，和 `blockersOf` 同一口径。
 * Whether an open main-broken ticket holds this ticket: the holding ticket's number when it does, undefined when not.
 * The main-broken tickets themselves and the children listed in their `## Split into` are never held (two main-broken
 * tickets never hold each other, so fix tickets can't deadlock); every other ticket is held by the first open one
 * (ADR 0007). Children are list items only, the same rule as `blockersOf`.
 */
export function mainBrokenBlocker(open: Pick<ForgeIssue, "number" | "body">[], issueId: string): number | undefined {
  const exempt = new Set(open.flatMap((i) => [i.number, ...splitChildren(i.body)]));
  return exempt.has(Number(issueId)) ? undefined : open[0]?.number;
}

/**
 * PR 上有没有挡合并的打回信号（#913）：`freshSendBacks` 先按时间筛（只留晚于 `pr.lastCommitAt` 的——Sandcastle
 * 推上新提交后同一条意见不再算数，和调度开头的打回流程同一口径），再从中找第一个过了 `trusted` 判定的；
 * `trusted`（查作者权限）抛错返回 { sendBackError }（fail-closed 留 PR，#80 同款处理），找到返回 { sendBack }，
 * 作者 login。`pr` 为 null（viewPr 没读到 PR，出错被吞）也返回 { sendBackError }：读失败一律按有信号处理，
 * 不当放行。只筛信号和作者，不产出文案；打回信号里 Request changes 的 review 也算，`freshSendBacks` 的口径。
 * Whether the PR carries a send-back signal that holds the merge (#913): `freshSendBacks` filters by time first
 * (only signals newer than `pr.lastCommitAt` survive — once Sandcastle pushes new commits the same feedback no
 * longer counts, the same rule as the send-back flow at the start of scheduling), then finds the first one whose
 * author passes `trusted`; a throw from `trusted` (the permission lookup) returns { sendBackError } (fail-closed,
 * PR left open, the same handling as #80), a hit returns { sendBack } with the author's login. A null `pr`
 * (viewPr couldn't read the PR, its error swallowed) returns { sendBackError } too: every read failure counts as
 * a signal, never as a pass. Signals and authors only, no copy; a Request changes review counts as a signal, per
 * `freshSendBacks`.
 * 传 `hostLogins`（main.ts 里是 [forge.viewerLogin()]）时按 #914 认宿主机发的 rebase-from 标记：rebase 补救
 * force-push 之后 lastCommitAt 在 rebase 提交上，push 前发的打回也要挡住。
 * With `hostLogins` ([forge.viewerLogin()] in main.ts), the host's rebase-from markers count per #914: after a
 * rebase rescue force-pushes, lastCommitAt sits on the rebased commits and send-backs posted before the push must
 * still hold.
 */
export function sendBackHold(pr: ForgePr | null, command: string, trusted: (a: Author) => boolean, hostLogins?: readonly string[]): { sendBack: string } | { sendBackError: string } | undefined {
  if (!pr) return { sendBackError: t("viewPr 没读到 PR", "viewPr returned no PR") };
  const fresh = freshSendBacks(pr, command, hostLogins);
  const hit = attempt(() => fresh.find((s) => trusted(s.author)));
  if (!hit.ok) return { sendBackError: hit.out };
  return hit.value ? { sendBack: hit.value.author.login } : undefined;
}

/**
 * 组装合并闸门的 humanMergeHold（#913）：把原 main.ts 闭包里的三步判定抽成可测的纯函数，返回值就是
 * MergeFlowDeps.humanMergeHold 那个零参函数，main.ts 只把 forge 的真的读法接进来。顺序不变：议题标签
 * （listIssues 抛错按读不到议题的标签处理）→ PR 标签（prLabels 不给 = forge 没实现这个方法，跳过这步、
 * 议题标签和打回信号照查；抛错按读不到 PR 的标签处理）→ 打回信号（用本模块的 sendBackHold 判，viewPr
 * 返回 null 也由它兜成 fail-closed）。读失败一律按有标签 / 有信号处理（fail-closed 留 PR），结果形状
 * 和抽出前逐字一致，文案在 holdOf 里不变。
 * Assemble the merge gate's humanMergeHold (#913): the three-step judgment from the old main.ts closure extracted
 * into a testable pure function whose return value is exactly the zero-arg MergeFlowDeps.humanMergeHold; main.ts
 * only wires the forge's real reads in. Order unchanged: the ticket's labels (a throw from listIssues counts as
 * unreadable) → the PR's (no prLabels = the forge doesn't implement the method, so the step is skipped while the
 * ticket-label and send-back checks still run; a throw counts as unreadable) → the send-backs (judged by this
 * module's sendBackHold, which also turns a null viewPr into fail-closed). Every read failure counts as carrying
 * the label / having a signal (fail-closed, PR left open); the result shapes are byte-identical to before the
 * extraction and the copy in holdOf is untouched.
 */
type HumanMergeGateInput = {
  issueId: string;
  /** human-merge 标签的实际名字（main.ts 里是 LABEL.humanMerge）。 / The actual label name (LABEL.humanMerge in main.ts). */
  label: string;
  /** 实时读带 human-merge 标签的开着的议题，出错抛（main.ts 里是 forge.listOpenIssues）。 / Live-read the open tickets carrying human-merge, throwing on error (forge.listOpenIssues in main.ts). */
  listIssues(): { number: number }[];
  /** 实时读 PR 的标签，出错抛；不给 = forge 没实现（main.ts 里是 forge.prLabels）。 / Live-read the PR's labels, throwing on error; omit = not implemented (forge.prLabels in main.ts). */
  prLabels?(): string[];
  /** 实时读 PR 给 sendBackHold，出错返回 null 也算读失败（main.ts 里是 forge.viewPr）。 / Live-read the PR for sendBackHold; a null return counts as a read failure too (forge.viewPr in main.ts). */
  viewPr(): ForgePr | null;
  /** 打回命令（main.ts 里是 REVISE_COMMAND）。 / The send-back command (REVISE_COMMAND in main.ts). */
  command: string;
  /** 可信作者判定（main.ts 里是 isTrustedAuthor）。 / The trusted-author check (isTrustedAuthor in main.ts). */
  trusted(a: Author): boolean;
  /** 宿主机身份，认 rebase-from 标记用（#914，main.ts 里是 [forge.viewerLogin()]）；读不出来时不传——调用方自己按读失败兜住。 / The host identity, for recognising rebase-from markers (#914; [forge.viewerLogin()] in main.ts); omitted when it can't be read — the caller handles that as a read failure itself. */
  hostLogins?: readonly string[];
};

export function humanMergeGate(input: HumanMergeGateInput): () => HumanMergeHold {
  return () => {
    const r = attempt(input.listIssues);
    if (!r.ok) return { error: r.out };
    if (r.value.some((i) => String(i.number) === input.issueId)) return { label: input.label };
    if (input.prLabels) {
      const pl = attempt(input.prLabels);
      if (!pl.ok) return { error: pl.out, on: "pr" as const };
      if (pl.value.includes(input.label)) return { label: input.label, on: "pr" as const };
    }
    return sendBackHold(input.viewPr(), input.command, input.trusted, input.hostLogins);
  };
}

/**
 * 组合并闸门并读好宿主机身份（#914，评审把 main.ts 的 mergeDeps 接线抽进来，测试锁住 fail-closed）：组装时
 * 读一次宿主机身份（viewerLogin 成功后进程内缓存，成本可忽略），读得出时闸门带 `hostLogins`——
 * `freshSendBacks` 按 #914 认宿主机发的 rebase-from 标记，force-push 前发的打回也算新；读不出时整个闸门按
 * 读失败返回 sendBackError 留 PR（fail-closed，和 trusted 查权限出错同款处理——标签检查一并跳过，宁可多留
 * 一轮），不静默退回看不到标记的旧口径：那会把 force-push 前的打回当旧信号放行。main.ts 只把 forge 的读法
 * 接进来。
 * Assemble the merge gate with the host identity read (#914; the review extracts main.ts's mergeDeps wiring so tests
 * lock the fail-closed): the identity is read once while assembling (viewerLogin caches successes in-process; the
 * cost is negligible); when readable the gate carries `hostLogins` — `freshSendBacks` recognises the host's
 * rebase-from markers per #914, so send-backs posted before the force-push count too; when unreadable the whole gate
 * returns sendBackError as a read failure and the PR is left open (fail-closed, the same handling as a trusted
 * permission lookup throwing — the label checks are skipped with it; leaving the PR one extra pass is the cheaper
 * mistake), never a silent fallback to the old rule that can't see markers: that would wave pre-push send-backs
 * through as stale. main.ts only wires the forge's reads in.
 */
export function humanMergeGateAsHost(input: Omit<HumanMergeGateInput, "hostLogins">, viewerLogin: { viewerLogin(): string }): () => HumanMergeHold {
  const viewer = attempt(() => viewerLogin.viewerLogin());
  if (!viewer.ok) return () => ({ sendBackError: viewer.out });
  return humanMergeGate({ ...input, hostLogins: [viewer.value] });
}

/**
 * 打回流程的打回信号判定（#914，评审把 main.ts 的 reopenRequestedRevisions 接线抽进来，测试锁住 fail-closed）：
 * 组装时读一次宿主机身份，读不出返回 { ok: false }——调用方整轮跳过打回检查（fail-closed，宁可少回流，也不按
 * 「看不到 rebase-from 标记」的残缺口径回流）；读得出返回 fresh(pr, command)，内部按
 * `freshSendBacks(pr, command, [login])` 判，宿主机身份在组装时烧进去，调用方接不漏（rebase 补救 force-push
 * 之后，push 前发的打回靠标记算新，#914）。
 * The send-back flow's signal judgment (#914; the review extracts main.ts's reopenRequestedRevisions wiring so tests
 * lock the fail-closed): the host identity is read once while assembling; when unreadable returns { ok: false } —
 * the caller skips the whole send-back check this pass (fail-closed; fewer requeues beat requeuing under a partial
 * rule that can't see rebase-from markers); when readable returns fresh(pr, command), which judges per
 * `freshSendBacks(pr, command, [login])` with the host identity baked in at assembly so the caller can't drop it
 * (after a rebase rescue force-pushes, send-backs posted before the push count via the marker, #914).
 */
export function sendBacksAsHost(viewerLogin: { viewerLogin(): string }): { ok: true; fresh(pr: ForgePr, command: string): { author: Author; at: string }[] } | { ok: false; error: string } {
  const viewer = attempt(() => viewerLogin.viewerLogin());
  if (!viewer.ok) return { ok: false, error: viewer.out };
  return { ok: true, fresh: (pr, command) => freshSendBacks(pr, command, [viewer.value]) };
}

/**
 * rebase 补救 push 要的依赖。PR 的读写与 push 全部注入，本模块不 import main.ts；main.ts 里 viewPr /
 * commentPr 接 forge（宿主机身份）、push 接 pushWithLeaseOrThrow。
 * Dependencies of the rebase rescue push. PR reads/writes and the push are all injected; this module never imports
 * main.ts. In main.ts viewPr / commentPr wire to forge (the host identity) and push to pushWithLeaseOrThrow.
 */
export type RebasePushDeps = {
  /** 实时读 PR（main.ts 里是 forge.viewPr），出错抛、返回 null 都算读失败。 / Live-read the PR (forge.viewPr in main.ts); a throw or a null return counts as a read failure. */
  viewPr(ref: string): ForgePr | null;
  /** 发 PR 评论（main.ts 里是 forge.commentPr，宿主机身份），出错抛。 / Post a PR comment (forge.commentPr in main.ts, as the host identity), throwing on error. */
  commentPr(id: string, body: string): void;
  /** push 分支（main.ts 里是 pushWithLeaseOrThrow(REMOTE, branch)），出错原样上抛，lease 过期照旧由上层处理。 / Push the branch (pushWithLeaseOrThrow(REMOTE, branch) in main.ts); errors propagate as-is, a stale lease stays the caller's to handle. */
  push(): Promise<void>;
  /** 文案（main.ts 里是 messages()）。 / Copy (messages() in main.ts). */
  M: Pick<Messages, "rebaseFromMarker" | "reasonRebaseMarkFailed">;
};

/**
 * rebase 补救的「发标记 → 失败就不 push → push」一步（#914，评审把原 main.ts 的 markRebaseFrom 加两处调用
 * 点抽进来，测试锁住 fail-closed）：force-push 会把分支最新提交时间推到 rebase 后的提交上，push 前发的
 * `/sandcastle` 打回按旧口径成了旧信号；先以宿主机身份在 PR 上发一条 rebase-from 标记评论记录 push 前的
 * 时间，freshSendBacks（issue-lists.ts）判新旧时取较早的一边，等 CI / rebase 期间发出的打回就仍然挡得住
 * 合并、也照旧进 revise。读不到 PR、分支上取不到提交时间、或评论发不出去时返回失败原因，**不 push**
 * （fail-closed：没有标记就 push，这些打回会被漏掉；措辞见 M.reasonRebaseMarkFailed）。push 出错原样上抛。
 * The rebase rescue's "post the marker → on failure don't push → push" step (#914; the review extracts the old
 * markRebaseFrom and its two call sites from main.ts so tests lock the fail-closed): the force-push moves the
 * branch's latest-commit time onto the rebased commits, so send-backs posted before the push look stale under the
 * plain rule; post a rebase-from marker comment on the PR as the host identity first, recording the pre-push time,
 * and freshSendBacks (issue-lists.ts) takes the earlier of the two as the cutoff, so send-backs left while CI / the
 * rebase ran still hold the merge and still go back to revise as usual. Returns the failure reason when the PR can't
 * be read, the branch has no commit time, or the comment can't be posted, and does **not** push (fail-closed:
 * pushing without the marker misses those send-backs; wording in M.reasonRebaseMarkFailed). Push errors propagate
 * as-is.
 */
export async function pushAfterRebaseMark(deps: RebasePushDeps, pr: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const read = attempt(() => deps.viewPr(pr));
  if (!read.ok) return { ok: false, reason: deps.M.reasonRebaseMarkFailed(read.out.slice(0, 200)) };
  if (!read.value) return { ok: false, reason: deps.M.reasonRebaseMarkFailed(t("viewPr 没读到 PR", "viewPr returned no PR")) };
  const target = read.value;
  // lastCommitAt 为空（分支上没有提交）时标记里的 last 不是 ISO 时间，freshSendBacks 会忽略它，等于没发——不 push。
  // With an empty lastCommitAt (no commits on the branch) the marker's last isn't ISO, freshSendBacks ignores it and
  // it's as if none was posted — so don't push.
  if (!target.lastCommitAt) return { ok: false, reason: deps.M.reasonRebaseMarkFailed(t("PR 分支上取不到最新提交时间", "no latest-commit time on the PR branch")) };
  const post = attempt(() => deps.commentPr(pr, deps.M.rebaseFromMarker(target.lastCommitAt)));
  if (!post.ok) return { ok: false, reason: deps.M.reasonRebaseMarkFailed(post.out.slice(0, 200)) };
  await deps.push();
  return { ok: true };
}

/** main-broken 检查要留给人的原因和要打的终端行。 / The reason to leave for a human and the terminal line, from the main-broken check. */
type Hold = { reason: string; line: string };

/**
 * 合并前查一次 hold：先查 human-merge 标签和 PR 上的打回信号（#641、#913，查到或读出错都返回），再查
 * main-broken（ADR 0007）；查到（有标签 / 有打回 / 有议题挡住或读、列出错）返回原因加终端行，什么都没查到时返回
 * undefined。读标签 / 读打回信号 / 列议题出错也返回 hold：fail-closed，评论写明读不到（和 protectedHits、
 * needsReReview 一致）。
 * Look up the holds once before merging: the human-merge label and the PR's send-back signals first (#641, #913, a
 * hit or a read error returns at once), then main-broken (ADR 0007); a hit (the label / a send-back / a holding
 * ticket / a read or listing error) returns the reason plus the terminal line, undefined when nothing held. A
 * label-read / send-back-read / listing error is also a hold: fail-closed, with the comment saying why it couldn't
 * be read (like protectedHits and needsReReview).
 */
function holdOf(issueId: string, pr: string, d: MergeFlowDeps): Hold | undefined {
  const human = d.humanMergeHold?.();
  if (human) {
    if ("sendBack" in human) {
      return {
        reason: d.M.reasonSendBack(human.sendBack),
        line: t(`  ◐ #${issueId} PR 上有可信作者 ${human.sendBack} 的 /sandcastle 打回，留 PR #${pr}`, `  ◐ #${issueId} a trusted author (${human.sendBack}) sent it back with /sandcastle on the PR; PR #${pr} left open`),
      };
    }
    if ("sendBackError" in human) {
      return {
        reason: d.M.reasonSendBackUnknown(human.sendBackError.slice(0, 200)),
        line: t(`  ◐ #${issueId} 读不到 PR 的打回信号，留 PR #${pr}`, `  ◐ #${issueId} can't read the send-back signals on the PR; PR #${pr} left open`),
      };
    }
    if ("label" in human && human.on === "pr") {
      return {
        reason: d.M.reasonHumanMergePr(human.label),
        line: t(`  ◐ #${issueId} PR 上有 ${human.label} 标签，留 PR #${pr}`, `  ◐ #${issueId} the PR carries the ${human.label} label; PR #${pr} left open`),
      };
    }
    if ("label" in human) {
      return {
        reason: d.M.reasonHumanMerge(human.label),
        line: t(`  ◐ #${issueId} 议题带 ${human.label} 标签，留 PR #${pr}`, `  ◐ #${issueId} the ticket carries the ${human.label} label; PR #${pr} left open`),
      };
    }
    if (human.on === "pr") {
      return {
        reason: d.M.reasonHumanMergePrUnknown(human.error.slice(0, 200)),
        line: t(`  ◐ #${issueId} 读不到 PR 的标签，留 PR #${pr}`, `  ◐ #${issueId} can't read the PR's labels; PR #${pr} left open`),
      };
    }
    return {
      reason: d.M.reasonHumanMergeUnknown(human.error.slice(0, 200)),
      line: t(`  ◐ #${issueId} 读不到议题的标签，留 PR #${pr}`, `  ◐ #${issueId} can't read the ticket's labels; PR #${pr} left open`),
    };
  }
  const hold = d.mainBrokenHold?.();
  if (!hold) return undefined;
  if ("blocker" in hold) {
    // branch 只在挡住本议题的议题坏的是集成分支时给（#619）：终端行把「main 兜底测试失败」换成「`A` 兜底测试失败」，不给时逐字不变。
    // branch comes only when the holding ticket breaks an integration branch (#619): the terminal line swaps "the fallback full test on main failed" for "`A`"; without it the wording is byte-identical.
    return {
      reason: d.M.reasonMainBroken(hold.blocker, hold.branch),
      line: hold.branch
        ? t(
            `  ◐ #${issueId} ${hold.branch} 兜底测试失败，等 #${hold.blocker} 修好，留 PR #${pr}`,
            `  ◐ #${issueId} the fallback full test on ${hold.branch} failed; waiting for #${hold.blocker} to be fixed; PR #${pr} left open`,
          )
        : t(
            `  ◐ #${issueId} main 兜底测试失败，等 #${hold.blocker} 修好，留 PR #${pr}`,
            `  ◐ #${issueId} the fallback full test on main failed; waiting for #${hold.blocker} to be fixed; PR #${pr} left open`,
          ),
    };
  }
  return {
    reason: d.M.reasonMainBrokenUnknown(hold.error.slice(0, 200)),
    line: t(`  ◐ #${issueId} 查不到开着的 main-broken 议题，留 PR #${pr}`, `  ◐ #${issueId} can't list the open main-broken tickets; PR #${pr} left open`),
  };
}

let warnedNoChecks = false; // forge 不支持查检查的警告只打一次 / warn only once that the forge can't list checks
// required 模式读不到分支保护的必需检查名单的提示只打一次（#1425）；和上面那条分开，各打各的。
// Warn only once that the required-check list can't be read in the required mode (#1425); separate from the one above, each prints on its own.
let warnedNoProtection = false;

/** 复位「只警告一次」的状态，供测试用。 / Reset the warn-once state, for tests. */
export function resetMergeFlowWarnings() {
  warnedNoChecks = false;
  warnedNoProtection = false;
}

const logOf = (d: MergeFlowDeps) => d.log ?? ((msg: string) => console.log(msg));
const nowOf = (d: MergeFlowDeps) => d.now ?? Date.now;
const warnOf = (d: MergeFlowDeps) => d.warn ?? ((msg: string) => console.warn(msg));

/**
 * 把检查列成 `- 名字（链接）` 多行，给 PR 评论用；quota 时每行再带 description 的首行——失败事件靠这段原文
 * 命中 EXTERNAL_QUOTA 归 external quota（#392），不能省。
 * List checks as `- name (link)` lines for a PR comment; in the quota case each line also carries the description's
 * first line — the failure event keys on that verbatim text to hit EXTERNAL_QUOTA as external quota (#392), so it stays.
 */
function checksList(checks: PrCheck[], quota = false): string {
  return checks
    .map((c) => {
      const name = c.link ? t(`- ${c.name}（${c.link}）`, `- ${c.name} (${c.link})`) : `- ${c.name}`;
      return quota && c.description ? `${name}${t("：", ": ")}${c.description.split("\n")[0]}` : name;
    })
    .join("\n");
}

/** 检查失败是不是外部额度（CI 额度 / 付款问题，#392），文案和终端行共用这一个判定。 / Whether a check failure is an external quota (CI quota / payment problem, #392); the copy and the terminal line share this one verdict. */
const quotaChecks = (r: Extract<ChecksWait, { why: "fail" }>) => r.checks.some((c) => EXTERNAL_QUOTA.test(c.description ?? ""));

/**
 * 合并路径撞 forge 限流时抛出的错误（#871，等外层 untilForgeQuota 恢复额度后从落地重跑）：message 截 300 字（进
 * 终端 / 评论的那份），stderr 装完整原文——schedule-quota.ts 的 isForgeQuota 有 stderr 只看 stderr，认得的是限流
 * 本身而不是命令行，限流字样排在 300 字之后也得认得（#893）。完整原文只会进 events 的 evidence（已脱敏并截断），
 * 不进 PR 评论或快照。常见的限流原文不带 timed out 之类 TRANSIENT 认得的词，retryTransient 不会先当成临时错误
 * 重跑；万一带了也只是先白等几轮临时错误退避，和 #868 落地路径取 attempt 的 stderr 同一风险，已接受。
 * The error a merge path throws on a forge rate limit (#871, for the outer untilForgeQuota to wait the quota out and
 * rerun the landing): the message is sliced to 300 chars (the copy that reaches the terminal / comments) while stderr
 * carries the verbatim error in full — schedule-quota.ts's isForgeQuota reads stderr only when present, so what it
 * recognizes is the limit itself, not a command line, and rate-limit wording past 300 chars must still be recognized
 * (#893). The full text only reaches events' evidence (already redacted and truncated), never PR comments or
 * snapshots. The usual rate-limit text carries no TRANSIENT wording like timed out, so retryTransient doesn't rerun
 * it as transient first; on the rare text that does it only wastes a few transient backoffs before the quota wait —
 * the same accepted risk as the #868 landing path reading attempt's stderr.
 */
function quotaError(text: string): Error {
  return Object.assign(new Error(text.slice(0, 300)), { stderr: text });
}

/**
 * 检查没通过或超时时留给人的原因；CI 额度 / 付款问题（#392）换外部额度文案，原始报错跟着 list 走（事件分类靠它）。
 * 等检查撞 forge 限流到超时（#393）不进来：调用方先抛出限流错误交给外层等待（#871）。
 * The reason left for a human when checks failed or timed out; a CI quota / payment problem (#392) switches to the
 * external-quota copy, with the raw failure text riding along in the list (the event classification keys on it).
 * A wait that timed out on a forge rate limit (#393) never gets here: the caller throws the quota error to the outer waiter first (#871).
 */
function checksReason(r: Extract<ChecksWait, { why: "fail" | "timeout" }>, d: MergeFlowDeps): string {
  if (r.why === "fail" && quotaChecks(r)) return d.M.reasonChecksQuota(checksList(r.checks, true));
  const list = checksList(r.checks);
  return r.why === "fail" ? d.M.reasonChecksFailed(list) : d.M.reasonChecksTimeout(list, d.mergeRequires.timeoutMinutes);
}

/**
 * PR 和目标分支冲突时的说明，留给人的原因里用。
 * The note for a PR that conflicts with its base, used in the reason left for a human.
 */
function conflictNote(pr: string, d: MergeFlowDeps): string {
  return t(`PR #${pr} 和 ${d.baseRef} 有冲突`, `PR #${pr} conflicts with ${d.baseRef}`);
}

/**
 * required 模式下交给 waitForChecks 的名单读法（#1425）：每轮经 forge.requiredCheckNames 读目标分支的必需检查名单，名单里还没在
 * PR 上出现的检查由 waitForChecks 补成 pending 一起等。读不到保护规则（null）时不补、提示一次；forge 没实现这个方法或没给
 * baseBranch 时返回 undefined——照旧只按 PR 上已出现的必需检查判断，同样提示一次。读名单抛错原样抛给 waitForChecks（当这一轮
 * 还在跑、下一轮重读，不当成放行）。只在 checks 为 "required" 时用；提示不拼分支名（PR 验收那份的分支名来自外部 PR）。
 * The list reader handed to waitForChecks in the required mode (#1425): each round reads the target branch's required-check list through
 * forge.requiredCheckNames, and waitForChecks adds the list's names not yet on the PR as pending to wait for. When the protection rules
 * can't be read (null) nothing is added and a hint prints once; a forge without the method or without baseBranch returns undefined —
 * the PR's already-present required checks are judged as before, with the same one-time hint. A list read error propagates to
 * waitForChecks as is (still running this round, reread next round, never a pass). Only used when checks is "required"; the hint never
 * includes the branch name (on the PR-acceptance path it comes from an external PR).
 */
function requiredNamesOf(d: MergeFlowDeps): ChecksWaitOptions["requiredNames"] {
  if (d.mergeRequires.checks !== "required") return undefined;
  const names = d.forge.requiredCheckNames;
  const base = d.baseBranch;
  if (!names || !base) {
    if (!warnedNoProtection) {
      warnedNoProtection = true;
      warnOf(d)(t(`  ⚠ forge 读不到分支保护的必需检查名单，按 PR 上已出现的必需检查判断（mergeRequires.checks: "required"）`, `  ⚠ The forge can't read the branch protection's required-check list; judging by the required checks already on the PR (mergeRequires.checks: "required")`));
    }
    return undefined;
  }
  return () => {
    const r = names.call(d.forge, base);
    if (r === null && !warnedNoProtection) {
      warnedNoProtection = true;
      warnOf(d)(t(`  ⚠ 读不到目标分支的分支保护规则（没开保护或没有读保护规则的权限），按 PR 上已出现的必需检查判断（mergeRequires.checks: "required"）`, `  ⚠ Can't read the target branch's protection rules (not protected, or no permission to read them); judging by the required checks already on the PR (mergeRequires.checks: "required")`));
    }
    return r;
  };
}

/**
 * 等 PR 上的 forge 检查：等的时候议题留在 running 里但不算空位，并放开宿主机锁；等完先移出 ciWaiting 再重新拿锁。
 * deadlineAt（#1426）是这次等待的截止时间：不给按「开始等的时间 + timeoutMinutes」算（第一次等）；被分支保护挡回后回去等时
 * 传第一次等待算下的那一个，整个等待过程共用一个期限、不重新计时，终端那行写的是还剩的分钟数。
 * Wait for the forge checks on a PR: meanwhile the ticket stays in running but doesn't count as a slot, and the host lock is released; afterwards leave ciWaiting first, then take the lock again.
 * deadlineAt (#1426) is this wait's deadline: without it "when the wait started + timeoutMinutes" applies (the first wait); when going back to
 * waiting after a merge was blocked by branch protection it's the one fixed at the first wait, so the whole wait shares one deadline and never
 * starts over, and the terminal line prints the minutes left.
 */
export async function waitChecksOffSlot(issueId: string, pr: string, d: MergeFlowDeps, deadlineAt?: number): Promise<ChecksWait> {
  if (d.mergeRequires.checks === "none" || !d.forge.prChecks) return { ok: true };
  d.ciWaiting.add(issueId);
  d.signalSlotFreed();
  d.host.release();
  // 第一次等写配置的 timeoutMinutes；回去等（给了 deadlineAt）写离共用的截止时间还剩的分钟数，向上取整、最少 1（#1426）。
  // The first wait prints the configured timeoutMinutes; a resumed wait (deadlineAt given) prints the whole minutes left to the shared deadline, rounded up, at least 1 (#1426).
  const minutes =
    deadlineAt === undefined ? d.mergeRequires.timeoutMinutes : Math.max(1, Math.ceil((deadlineAt - nowOf(d)()) / 60_000));
  logOf(d)(t(`  ⧗ #${issueId} 等 PR #${pr} 上的检查（最多 ${minutes} 分钟，不占空位）`, `  ⧗ #${issueId} waiting for checks on PR #${pr} (up to ${minutes} minute${minutes === 1 ? "" : "s"}, not holding a slot)`));
  // required 模式按分支保护的名单等还没出现的必需检查（#1425）；读不到名单时提示一次、照旧按 PR 上已出现的必需检查判断。
  // In the required mode the required checks not yet on the PR are waited for against branch protection's list (#1425); when the list can't be read, a hint prints once and the PR's already-present required checks are judged as before.
  const requiredNames = requiredNamesOf(d);
  try {
    // 时钟原样传下去（#1426）：截止时间和 waitForChecks 的轮询用同一个 now，假时钟的测试两边才对得上。
    // The clock is passed down as is (#1426): the deadline and waitForChecks's polling share one now, so tests on a fake clock line up on both sides.
    const r = await (d.waitForChecks ?? waitForChecks)(d.forge, pr, d.mergeRequires, { requiredNames, now: d.now, deadlineAt });
    if (r.ok && r.noChecks)
      logOf(d)(t(`  · #${issueId} 的 PR #${pr} 上没有检查（没有 CI），只按门槛合并`, `  · No checks on PR #${pr} for #${issueId} (no CI); merging on the gate alone`));
    return r;
  } finally {
    d.ciWaiting.delete(issueId);
    await d.host.reacquire();
  }
}

/**
 * 等检查没等到通过（失败 / 超时）时的收尾，第一次等和被分支保护挡回后的回去等（#1426）共用：撞 forge 限流的超时（#393）先抛出
 * 限流错误交给外层 untilForgeQuota（门槛已经过了，不让出成果；额度恢复后从落地重跑，重跑照常等检查、跑全部合并检查，ADR 0002，
 * 不走 leaveForHuman 留 PR，#871）；其余留 PR 给人，原因由 checksReason 出。返回 "left"。
 * The wrap-up when the check wait didn't end in a pass (failure / timeout), shared by the first wait and the resumed wait after a merge
 * was blocked by branch protection (#1426): a wait that timed out on a forge rate limit (#393) throws the quota error for the outer
 * untilForgeQuota first (the gate already passed, so the result isn't given up; the rerun after the quota recovers waits for checks and
 * runs every merge check again, ADR 0002, and never leaves the PR open through leaveForHuman, #871); anything else leaves the PR for a
 * human with checksReason's reason. Returns "left".
 */
function leaveChecksFailed(issueId: string, pr: string, checks: Extract<ChecksWait, { why: "fail" | "timeout" }>, d: MergeFlowDeps): "left" {
  const log = logOf(d);
  if (checks.why === "timeout" && checks.quota) throw quotaError(checks.quota);
  d.leaveForHuman(checksReason(checks, d));
  // CI 额度（#392）：检查不是没通过、是没跑成，终端也写明外部额度，不写成普通的「检查没通过」。
  // A CI quota (#392): the checks didn't fail, they couldn't run — the terminal says external quota too instead of a plain "checks failed".
  if (checks.why === "fail" && quotaChecks(checks)) {
    log(t(`  ◐ #${issueId} 检查被 CI 额度挡住（外部额度，不是代码失败），留 PR #${pr}`, `  ◐ #${issueId} checks couldn't run due to a CI quota (external, not a code failure); PR #${pr} left open`));
  } else {
    log(
      checks.why === "fail"
        ? t(`  ◐ #${issueId} PR 上的检查没通过，留 PR #${pr}`, `  ◐ #${issueId} checks on the PR failed; PR #${pr} left open`)
        : t(`  ◐ #${issueId} PR 上的检查超时没跑完，留 PR #${pr}`, `  ◐ #${issueId} checks on the PR still running at the deadline; PR #${pr} left open`),
    );
  }
  return "left";
}

/**
 * 被分支保护挡回后最多回去等几次（#1426）：每次都要在共用的截止时间之内，到了截止时间照旧留给人。有上限是防平台一直报同样的
 * 报错而检查列表里又一直有 pending（比如必需检查卡住不结束、或者挡回的其实是别的规则）时空转；上限之内再被挡就照旧按分支保护留 PR。
 * The most resumed waits after a merge was blocked by branch protection (#1426): each has to fit before the shared deadline, and at the
 * deadline the PR is left for a human as before. The cap keeps the loop from spinning when the host keeps rejecting with the same error while a
 * check stays pending (a required check that never finishes, or a different rule doing the blocking); past the cap a block leaves the PR as branch protection again.
 */
const MAX_REWAITS = 3;

/**
 * 合并被分支保护挡回之后回去等必需检查（#1415 决定 3，#1426）：只有 required 模式、forge 能查检查、还没到共用的截止时间、且单轮判断
 * （pendingRequired：PR 上的必需检查，加上名单里还没在 PR 上出现的）看得到还在跑的必需检查时才回去等——挡回多半是必需检查还没结束。
 * 返回 undefined 表示不回去等，调用方照旧按分支保护留 PR：checks 不是 "required"、forge 没有 prChecks、已经到了截止时间、必需
 * 检查都结束了（挡住的就是审批等别的规则，等也没用），或者查检查 / 读名单本身出错（不猜，沿用旧行为）。回去等仍走
 * waitChecksOffSlot（不占空位、放开宿主机锁），截止时间是 deadlineAt（第一次等待算下的那一个，整个等待过程共用一个期限、不重新
 * 计时）：等到通过返回 ok，超时 / 失败 / 冲突照常带原因回来，调用方按第一次等的同一条路收尾。有检查失败、同时还有必需检查在跑时
 * 也回去等：那一轮当场判失败，PR 按检查失败留（事件里带得上失败的检查名）。
 * After a merge was blocked by branch protection, go back to waiting for the required checks (#1415 decision 3, #1426): only in the required
 * mode, with a forge that can list checks, before the shared deadline, and when the one-round judgment (pendingRequired: the PR's required
 * checks plus the list's names not yet on the PR) sees one still running — the block most likely means a required check hasn't finished.
 * undefined means no resumed wait and the caller leaves the PR as branch protection as before: checks isn't "required", the forge has no
 * prChecks, the deadline has passed, every required check finished (a review or some other rule blocks, and waiting won't help), or reading
 * the checks / the list itself failed (no guessing; the old behavior stands). The resumed wait goes through waitChecksOffSlot too (no slot,
 * host lock released) with deadlineAt (fixed at the first wait; the whole wait shares one deadline and never starts over): a pass returns
 * ok, a timeout / failure / conflict comes back with its reason as usual, and the caller wraps up on the same path as the first wait. With a
 * failed check and a required one still running it waits again too: that round judges the failure at once and the PR is left as a check
 * failure (the event carries the failed check's name).
 */
async function rewaitAfterProtection(issueId: string, pr: string, d: MergeFlowDeps, deadlineAt: number): Promise<ChecksWait | undefined> {
  if (d.mergeRequires.checks !== "required" || !d.forge.prChecks) return undefined;
  if (nowOf(d)() >= deadlineAt) return undefined;
  let pending: PrCheck[];
  try {
    pending = pendingRequired(d.forge, pr, requiredNamesOf(d)?.() ?? null);
  } catch {
    // 查检查 / 读名单出错不等于「还有没结束的」，也不等于「都结束了」：不回去等，照旧按分支保护留 PR。
    // A failed check / list read means neither "some are unfinished" nor "all finished": no resumed wait, the PR is left as branch protection as before.
    return undefined;
  }
  if (pending.length === 0) return undefined;
  logOf(d)(t(`  ↻ #${issueId} 被分支保护挡回，必需检查还没结束，回去等`, `  ↻ #${issueId} blocked by branch protection while required checks are still running; waiting again`));
  return waitChecksOffSlot(issueId, pr, d, deadlineAt);
}

/**
 * land 的自动合并收尾：一致性检查过了先等检查再合并；合并失败时分支保护直接留 PR，其他情况走 rebase 补救。
 * 被分支保护挡回、而必需检查还没结束时（required 模式，#1426）先回去等，共用第一次等待算下的截止时间：等到通过再合并，到了截止
 * 时间按超时留 PR、等的过程里检查失败按检查失败留 PR；必需检查都结束了仍被挡的照旧按分支保护留 PR。
 * 返回 "merged"（直接合并或 rebase 后合并）或 "left"（已留 PR 给人）。
 * The auto-merge finish of land: when the integrity check passed, wait for checks then merge; on merge failure, branch protection leaves the PR at once, anything else goes to rebase recovery.
 * When branch protection blocks the merge while a required check is still running (required mode, #1426) it goes back to waiting first, on the deadline fixed at the first wait: it merges once the wait passes, leaves the PR as a timeout at the deadline and as a check failure when a check fails during that wait; a block after every required check finished still leaves the PR as branch protection.
 * Returns "merged" (merged directly or after a rebase) or "left" (PR left for a human).
 * 整个过程议题上带着 markMerging 的标记，结束（含出错）时去掉。 / The ticket carries the markMerging mark throughout; it's removed at the end (including on errors).
 */
export async function mergeWhenReady(
  args: { issueId: string; pr: string; chainOk: boolean; brokenOut: string; rebase: () => Promise<MergeResult> },
  d: MergeFlowDeps,
): Promise<"merged" | "left"> {
  d.markMerging?.(true);
  try {
    return await mergeWhenReadyMarked(args, d);
  } finally {
    d.markMerging?.(false);
  }
}

/** mergeWhenReady 的主体，调用期间议题上带着 markMerging 的标记。 / The body of mergeWhenReady, run while the ticket carries the markMerging mark. */
async function mergeWhenReadyMarked(
  args: { issueId: string; pr: string; chainOk: boolean; brokenOut: string; rebase: () => Promise<MergeResult> },
  d: MergeFlowDeps,
): Promise<"merged" | "left"> {
  const { issueId, pr, chainOk } = args;
  const log = logOf(d);
  let conflict = false;
  // 等检查的截止时间（#1426）：第一次等待之前算下；被分支保护挡回、必需检查还没结束时回去等（下面的循环）沿用这同一个，
  // 整个等待过程共用一个期限、不重新计时。
  // The deadline of the check wait (#1426): fixed before the first wait; the resumed wait after a merge was blocked by branch protection
  // while a required check is still running (the loop below) reuses it, so the whole wait shares one deadline and never starts over.
  const deadlineAt = nowOf(d)() + d.mergeRequires.timeoutMinutes * 60_000;
  // 合并条件是门槛加 forge 检查：一致性检查过了才等检查，没过的走下面的 rebase 补救（里面会重新等）。
  // Merging requires the gate plus forge checks: only wait for checks when the integrity check passed; otherwise rebase recovery below waits again.
  if (chainOk) {
    if (d.mergeRequires.checks !== "none" && !d.forge.prChecks && !warnedNoChecks) {
      warnedNoChecks = true;
      warnOf(d)(t(`  ⚠ forge 不支持查 PR 上的检查，按没有检查合并（mergeRequires.checks: "${d.mergeRequires.checks}"）`, `  ⚠ The forge can't list PR checks; merging as if there were none (mergeRequires.checks: "${d.mergeRequires.checks}")`));
    }
    const checks = await waitChecksOffSlot(issueId, pr, d, deadlineAt);
    // 有冲突的 PR 平台不跑 CI：不试合并，直接走下面的 rebase 补救。
    // The host runs no CI on a conflicting PR: skip the merge attempt and go straight to rebase recovery below.
    if (!checks.ok && checks.why === "conflict") {
      log(t(`  ↻ #${issueId} 的 ${conflictNote(pr, d)}，先 rebase`, `  ↻ #${issueId}: ${conflictNote(pr, d)}; rebasing first`));
      conflict = true;
    } else if (!checks.ok) return leaveChecksFailed(issueId, pr, checks, d);
  }
  // 等完检查、真正合并前先查一次 human-merge 标签和 PR 上的打回信号（#641、#913）、再查一次 main-broken
  // （ADR 0007）：等检查期间才补上的标签 / 等 CI 期间发的打回 / 开出的议题也能挡住。冲突 / 没过一致性检查的走
  // 下面的 rebase 补救，那里（mergeAfterPush）会在重试合并前再查一次。
  // The human-merge label and the PR's send-back signals (#641, #913), then the main-broken lookup (ADR 0007), run
  // after the wait and right before the merge, so a label added, a send-back left while CI runs or a ticket opened
  // during the wait also holds. Conflicts / failed integrity checks go to rebase recovery below, which checks again
  // (in mergeAfterPush) before retrying the merge.
  // 循环是因为合并可能被分支保护挡回、必需检查还没结束：回去等（rewaitAfterProtection，最多 MAX_REWAITS 次，#1426）之后回到
  // 开头再走一遍——重查 human-merge 标签 / 打回信号 / main-broken（等的过程中也可能补上）后才合并，不会等完直接合。
  // The loop exists because a merge can be blocked by branch protection while a required check is still running: after the resumed wait
  // (rewaitAfterProtection, at most MAX_REWAITS times, #1426) it starts over — the human-merge label / send-back signals / main-broken are
  // looked up again (they can appear during that wait too) before merging; a finished wait never merges directly.
  for (let rewaits = 0; ; rewaits++) {
    if (chainOk && !conflict) {
      const hold = holdOf(issueId, pr, d);
      if (hold) {
        d.leaveForHuman(hold.reason);
        log(hold.line);
        return "left";
      }
    }
    let merged: ReturnType<typeof attempt<void>>;
    if (conflict) merged = { ok: false, out: conflictNote(pr, d) };
    else if (chainOk) merged = attempt(() => d.forge.mergePr(pr, d.mergeMethod));
    else merged = { ok: false, out: args.brokenOut };
    if (merged.ok) return "merged";
    if (isBranchProtectionError(merged.out)) {
      // 分支保护挡回、required 模式下必需检查还没结束：回去等（#1415 决定 3，最多 MAX_REWAITS 次）。只在 chainOk && !conflict
      // 时判：这两种情况下 out 是 brokenOut / 冲突说明，不是 gh 的输出。
      // Blocked by branch protection while a required check is still running (required mode): go back to waiting (#1415 decision 3, at most
      // MAX_REWAITS times). Judged only with chainOk && !conflict: in those two cases out is brokenOut / the conflict note, not gh's output.
      const again = chainOk && !conflict && rewaits < MAX_REWAITS ? await rewaitAfterProtection(issueId, pr, d, deadlineAt) : undefined;
      // 等到了：回到循环开头，重查 human-merge 标签 / 打回信号 / main-broken 后再合并。
      // The wait passed: back to the top of the loop, which looks up the human-merge label / send-back signals / main-broken again before merging.
      if (again?.ok) continue;
      if (again) {
        if (again.why === "conflict") {
          log(t(`  ↻ #${issueId} 的 ${conflictNote(pr, d)}，先 rebase`, `  ↻ #${issueId}: ${conflictNote(pr, d)}; rebasing first`));
          conflict = true;
          continue;
        }
        return leaveChecksFailed(issueId, pr, again, d);
      }
      // 不回去等（见 rewaitAfterProtection），或者回去等的次数用完：分支保护（审批、必需检查、合并队列）挡住时 rebase 也
      // 解决不了，直接留 PR。
      // No resumed wait (see rewaitAfterProtection), or the resumed waits are used up: when branch protection (reviews, required checks,
      // merge queue) blocks the merge a rebase won't help; leave the PR open.
      d.leaveForHuman(d.M.reasonBranchProtection(merged.out.slice(0, 300)));
      log(t(`  ◐ #${issueId} 被分支保护挡住，留 PR #${pr}`, `  ◐ #${issueId} blocked by branch protection; PR #${pr} left open`));
      return "left";
    }
    // forge 限流（#392）：rebase 也解决不了额度问题，不重试——抛出限流错误交给外层 untilForgeQuota 等额度恢复后
    // 从落地重跑（重跑照常跑全部合并检查，ADR 0002），不 rebase、不留 PR（#871）。chainOk && !conflict 必须
    // 带上：这两种情况下 out 是 brokenOut / 冲突说明，不是 gh 的输出，不能拿去匹配限流特征。
    // A forge rate limit (#392): a rebase can't fix a spent quota either, so no retry — throw the quota error for the
    // outer untilForgeQuota to wait the quota out and rerun the landing (which runs every merge check again, ADR 0002),
    // no rebase and no PR left open (#871). chainOk && !conflict is required: in those two cases out is brokenOut / the
    // conflict note, not gh's output, and must not be matched against the rate-limit signature.
    if (chainOk && !conflict && EXTERNAL_QUOTA.test(merged.out)) throw quotaError(merged.out);
    if (!conflict) log(t(`  ↻ #${issueId} 没能直接合并，rebase 到最新的 ${d.baseRef} 后重试`, `  ↻ #${issueId} couldn't merge directly; rebasing onto the latest ${d.baseRef} and retrying`));
    const retry = await args.rebase();
    if (!retry.ok) {
      // rebase 补救里被 main-broken 挡下（ADR 0007）：照打带议题号的那行，不写成「合并失败」。
      // Held by a main-broken ticket inside rebase recovery (ADR 0007): log the line with the ticket number instead of reporting a merge failure.
      if (retry.held) {
        d.leaveForHuman(retry.reason);
        log(retry.held.line);
        return "left";
      }
      d.leaveForHuman(d.M.reasonMergeFailed(merged.out.slice(0, 300), retry.reason));
      log(t(`  ◐ #${issueId} 合并失败，留 PR #${pr}`, `  ◐ #${issueId} merge failed; PR #${pr} left open`));
      return "left";
    }
    break;
  }
  return "merged";
}

/**
 * rebase 补救 force-push 之后的尾段：等检查通过，再最多重试 3 次合并（每次前等 10 秒）。
 * 撞 forge 限流不占这 3 次：抛出限流错误交给外层等待（#871）。合并被分支保护挡回、而必需检查还没结束时（required 模式，#1426）
 * 也回去等（最多 MAX_REWAITS 次，另算、不占这 3 次：被挡的那次不算失败的重试），截止时间和第一次等待共用；回去等超时 / 失败
 * 照第一次等的同一条路返回或抛出，必需检查都结束了仍被挡的照旧返回分支保护原因。
 * The tail of rebase recovery after the force-push: wait for checks to pass, then try merging up to 3 times (waiting 10 seconds before each).
 * A forge rate limit doesn't use those 3 tries: the quota error throws to the outer waiter (#871). A merge blocked by branch protection
 * while a required check is still running (required mode, #1426) goes back to waiting too (at most MAX_REWAITS times, counted apart from
 * the 3 tries: the blocked attempt isn't a failed retry), sharing the deadline with the first wait; a timeout / failure of that wait returns
 * or throws on the same path as the first wait, and a block after every required check finished still returns the branch-protection reason.
 */
export async function mergeAfterPush(issueId: string, pr: string, d: MergeFlowDeps): Promise<MergeResult> {
  const sleep = d.sleep ?? ((ms: number) => delay(ms));
  // 等检查的截止时间（#1426）：第一次等待之前算下，被分支保护挡回后的回去等沿用这同一个（整个等待过程共用一个期限、不重新计时）。
  // The deadline of the check wait (#1426): fixed before the first wait; the resumed wait after a merge was blocked by branch protection reuses it (the whole wait shares one deadline and never starts over).
  const deadlineAt = nowOf(d)() + d.mergeRequires.timeoutMinutes * 60_000;
  // force-push 后 PR 上的检查重新跑：等它们通过再合并（等的时候放开宿主机锁、不占空位）。
  // After the force-push the PR's checks rerun: wait for them to pass before merging (releasing the host lock and the slot meanwhile).
  const checks = await waitChecksOffSlot(issueId, pr, d, deadlineAt);
  // 等检查撞 forge 限流到超时（#393）：先抛出限流错误交给外层等待（#871），再轮不到 checksReason（CI 账单额度的
  // 留 PR 路径不在这里，checks.why 是 fail 时 checksReason 自己处理）。
  // A wait that timed out on a forge rate limit (#393): throw the quota error to the outer waiter first (#871), so
  // checksReason never sees it (the CI-billing leave-PR path isn't here; checksReason handles a fail why on its own).
  if (!checks.ok && checks.why === "timeout" && checks.quota) throw quotaError(checks.quota);
  if (!checks.ok) return { ok: false, reason: checks.why === "conflict" ? d.M.rebaseMergeFailed(conflictNote(pr, d)) : checksReason(checks, d) };
  // force-push 后、重试合并前再查一次 human-merge 标签、PR 上的打回信号（#641、#913）和 main-broken（ADR 0007）：
  // 等检查期间才补上的标签 / 新发的打回 / 开出的议题也挡得住，不调 mergePr。
  // The human-merge label, the PR's send-back signals (#641, #913) and the main-broken lookup (ADR 0007) run again
  // after the force-push and before the merge retries: a label added, a send-back left or a ticket opened during the
  // wait holds too, and mergePr is never called.
  const hold = holdOf(issueId, pr, d);
  if (hold) return { ok: false, reason: hold.reason, held: { line: hold.line } };
  // 平台重新计算可合并状态要一点时间。 / The forge needs a moment to recompute mergeability.
  let last = "";
  let tries = 0;
  // 被分支保护挡回后回去等的次数（#1426）：另算，不占 3 次合并重试——被挡的那次不算失败的重试，回去等到通过后再合并。
  // Resumed waits after a merge was blocked by branch protection (#1426): counted apart from the 3 merge retries — the blocked attempt isn't a failed retry; merging follows a resumed wait that passes.
  let rewaits = 0;
  while (tries < 3) {
    tries++;
    await sleep(10_000);
    const merged = attempt(() => d.forge.mergePr(pr, d.mergeMethod));
    if (merged.ok) {
      d.forge.commentPr(pr, d.M.rebasedMerged(d.baseRef));
      return { ok: true };
    }
    if (isBranchProtectionError(merged.out)) {
      // 分支保护挡回、required 模式下必需检查还没结束：回去等（#1415 决定 3，最多 MAX_REWAITS 次，#1426）。
      // Blocked by branch protection while a required check is still running (required mode): go back to waiting (#1415 decision 3, at most MAX_REWAITS times, #1426).
      const again = rewaits < MAX_REWAITS ? await rewaitAfterProtection(issueId, pr, d, deadlineAt) : undefined;
      if (again?.ok) {
        // 回去等到通过：重查 human-merge 标签、打回信号和 main-broken（等的过程中也可能补上），被挡的那次不算重试，再合并。
        // The resumed wait passed: look up the human-merge label, send-back signals and main-broken again (they can appear during that wait too); the blocked attempt isn't a retry, merge again.
        const held = holdOf(issueId, pr, d);
        if (held) return { ok: false, reason: held.reason, held: { line: held.line } };
        rewaits++;
        tries--;
        continue;
      }
      if (again) {
        if (again.why === "conflict") return { ok: false, reason: d.M.rebaseMergeFailed(conflictNote(pr, d)) };
        if (again.why === "timeout" && again.quota) throw quotaError(again.quota);
        return { ok: false, reason: checksReason(again, d) };
      }
      // 不回去等（见 rewaitAfterProtection），或者回去等的次数用完：再重试也过不了分支保护，直接交给人。
      // No resumed wait (see rewaitAfterProtection), or the resumed waits are used up: retrying won't get past branch protection; hand it to a human.
      return { ok: false, reason: d.M.reasonBranchProtection(merged.out.slice(0, 300)) };
    }
    // forge 限流（#392）：重试也过不了限流，抛出限流错误交给外层 untilForgeQuota 等额度恢复后从落地重跑（#871）。
    // A forge rate limit (#392): retries can't get past it either — throw the quota error for the outer untilForgeQuota to wait the quota out and rerun the landing (#871).
    if (EXTERNAL_QUOTA.test(merged.out)) throw quotaError(merged.out);
    last = merged.out;
  }
  return { ok: false, reason: d.M.rebaseMergeFailed(last.slice(0, 300)) };
}
