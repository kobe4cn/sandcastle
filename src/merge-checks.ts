// 合并前等 forge 检查（CI、状态检查）：land 在门槛通过后、合并 PR 前调用 waitForChecks。
// 检查结果归成通过 / 还在跑 / 失败；有失败立刻返回，一直有还在跑的到超时为止。时钟可注入，测试不用真等。
// Wait for forge checks (CI, status checks) before merging: land calls waitForChecks after the gate passes and before merging the PR.
// Results are reduced to pass / pending / fail; any failure returns at once, pending checks are polled until the timeout. The clock is injectable so tests don't really wait.

import { setTimeout as delay } from "node:timers/promises";
import { EXTERNAL_QUOTA } from "./events.ts";
import type { Forge, IssueState, PrCheck } from "./forge.ts";
import type { Messages } from "./i18n.ts";
import type { PrAcceptVerdict } from "./pr-accept.ts";
import type { Project } from "./profile.ts";
import { attempt } from "./shell.ts";
import type { HumanMergeHold } from "./merge-flow.ts";

/** 一组检查的结论。 / The verdict on a set of checks. */
export type ChecksVerdict = { kind: "pass" } | { kind: "pending"; pending: PrCheck[] } | { kind: "fail"; failed: PrCheck[] };

/**
 * 有失败就是 fail（不等其余跑完），否则有还在跑的就是 pending，否则 pass（空数组也算 pass）。
 * Any failure means fail (without waiting for the rest), otherwise any pending means pending, otherwise pass (an empty array passes too).
 */
export function checksVerdict(checks: PrCheck[]): ChecksVerdict {
  const failed = checks.filter((c) => c.state === "fail");
  if (failed.length) return { kind: "fail", failed };
  const pending = checks.filter((c) => c.state === "pending");
  if (pending.length) return { kind: "pending", pending };
  return { kind: "pass" };
}

/**
 * waitForChecks 的结果；超时用 why 区分，不抛错。why 为 "conflict" 表示 PR 上没有检查是因为它和目标分支冲突（平台不跑 CI），该先 rebase。
 * waitForChecks's result; a timeout is told apart by why, never thrown. why "conflict" means the PR has no checks because it conflicts with its base (the host won't run CI), so rebase first.
 */
export type ChecksWait =
  | { ok: true; noChecks?: true }
  | { ok: false; why: "fail"; checks: PrCheck[] }
  | { ok: false; why: "timeout"; checks: PrCheck[]; quota?: string }
  | { ok: false; why: "conflict" };

/** waitForChecks 的可选参数（测试注入时钟）。 / Optional parameters for waitForChecks (tests inject the clock). */
export type ChecksWaitOptions = {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 轮询间隔，默认 30 秒。 / Poll interval, default 30 seconds. */
  pollMs?: number;
  /**
   * 空列表的宽限期，默认 60 秒：刚 push 完平台可能还没登记检查，过了宽限期仍为空才当作没有 CI。
   * Grace period for an empty list, default 60 seconds: right after a push the host may not have registered checks yet; only still empty after it means no CI.
   */
  emptyGraceMs?: number;
  /**
   * required 模式下每轮读一次目标分支的分支保护必需检查名单（#1425；main.ts 里是 forge.requiredCheckNames）：回数组时，
   * 名单里还没在 PR 上出现的检查补成 pending 一起等，PR 上一个检查都没有也不当作「没有 CI」；回 null（读不到保护规则）
   * 或不给这个函数时不补、按原规则等。抛错（网络、返回畸形）当作这一轮还在跑、下一轮重读，不当成「没有必需检查」。
   * 冲突判断照旧按 PR 上实际的检查列表来：PR 上为空的轮次照查 prMergeable，连续两轮冲突仍返回 conflict。
   * checks 为 "all" / "none" 时不调。
   * Reads the target branch's required-check list from branch protection once per round in the required mode (#1425;
   * forge.requiredCheckNames in main.ts): with an array, the names not yet on the PR are added as pending and waited
   * for, and a PR without a single check isn't taken as "no CI" either; with null (the rules can't be read) or without
   * this function nothing is added and the old rules apply. A throw (network, malformed response) counts as still
   * running for that round and is reread next round, never as "no required checks". The conflict check still follows
   * the PR's actual checks: rounds where the PR has none still ask prMergeable, and two conflicting rounds in a row
   * still return conflict. Not called for checks "all" / "none".
   */
  requiredNames?: () => string[] | null;
  /**
   * 截止时间（毫秒时间戳，和 now 同一个时钟；#1426）：给了就用它，不给按「开始等的时间 + timeoutMinutes」算。
   * 合并被分支保护挡回后回去等检查时传第一次等待算下的截止时间，整个等待过程共用同一个期限，不重新计时。
   * The deadline (ms timestamp, on the same clock as now; #1426): used when given, otherwise "when the wait started + timeoutMinutes".
   * Passed when going back to waiting after a merge was blocked by branch protection, so the whole wait shares one deadline and never starts over.
   */
  deadlineAt?: number;
};

/**
 * 轮询 PR 上的检查直到全部通过、有失败或超时。checks 为 "none" 或 forge 没有 prChecks 时直接通过；prChecks 抛错当作这一轮还在跑。
 * 检查列表为空的轮次先问 prMergeable：连续两轮都说 PR 和目标分支冲突就返回 conflict（平台不会跑 CI），不等满宽限期。
 * required 模式按分支保护的必需检查名单等还没出现的检查（#1425，opts.requiredNames）：名单里在 PR 上还没出现的补成 pending，
 * PR 上一个必需检查都还没有时不再当作「没有 CI」，一直等到它出现并结束或超时；读名单抛错和 prChecks 抛错同样处理。
 * 冲突判断照旧看 PR 上实际的检查列表（补名单之前）：它为空的轮次照查 prMergeable，连续两轮冲突照样返回 conflict。
 * 最近一轮报错是外部额度（forge 限流）时超时结果带 quota（报错原文）；轮询一旦成功（含空列表）就清掉记下的报错。
 * Poll the PR's checks until all pass, one fails, or the timeout hits. Passes at once when checks is "none" or the forge has no prChecks; a prChecks error counts as pending for that round.
 * On rounds with an empty list, ask prMergeable first: two rounds in a row reporting a conflict with the base return conflict (the host won't run CI) without waiting out the grace period.
 * In the required mode the checks not yet on the PR are waited for against branch protection's required-check list (#1425, opts.requiredNames):
 * the list's names missing on the PR are added as pending, a PR without a single required check yet is no longer taken
 * as "no CI", and the wait lasts until they show up and finish or the timeout hits; a list read error is handled like a prChecks error.
 * The conflict check still looks at the PR's actual checks (before the list fills anything in): rounds where those are
 * empty still ask prMergeable, and two conflicting rounds in a row still return conflict.
 * When the most recent round's error is an external quota (forge rate limit) the timeout result carries quota (the verbatim error); one successful poll (an empty list included) clears the remembered error.
 */
export async function waitForChecks(
  forge: Pick<Forge, "prChecks" | "prMergeable">,
  pr: string,
  req: Project["mergeRequires"],
  opts: ChecksWaitOptions = {},
): Promise<ChecksWait> {
  if (req.checks === "none" || !forge.prChecks) return { ok: true };
  const sleep = opts.sleep ?? ((ms: number) => delay(ms).then(() => {}));
  const now = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? 30_000;
  const emptyGraceMs = opts.emptyGraceMs ?? 60_000;
  const start = now();
  const deadline = opts.deadlineAt ?? start + req.timeoutMinutes * 60_000;
  let pending: PrCheck[] = [];
  let conflictSeen = false; // 上一轮空列表时看到了冲突 / The previous empty-list round saw a conflict
  // 最近一轮 prChecks / requiredNames 报错的原文（写法照 forges/github.ts 的 prChecks）：超时且命中外部额度特征时随结果带出（#393）。
  // The verbatim error of the most recent prChecks / requiredNames round (read the same way as prChecks in forges/github.ts): carried on the timeout result when it matches the external-quota signature (#393).
  let lastError: string | undefined;
  for (;;) {
    let checks: PrCheck[] | undefined;
    // PR 上实际的检查列表（补名单之前）：冲突判断只看它（#1425）。 / The PR's actual checks (before the list fills anything in): the conflict check looks only at these (#1425).
    let raw: PrCheck[] = [];
    try {
      raw = forge.prChecks(pr, req.checks === "required");
      checks = raw;
      // 读名单也在这个 try 里：它抛错时这一轮同样算还在跑（上面读到的检查一并作废），下一轮重读（#1425）。
      // The list is read inside this try too: when it throws this round likewise counts as still running (the checks read above are dropped with it) and is reread next round (#1425).
      if (opts.requiredNames && req.checks === "required") {
        const names = opts.requiredNames();
        if (names) checks = withMissingRequired(raw, names);
      }
    } catch (e) {
      // 网络抖动：当作这一轮还在跑 / Network hiccup: treat this round as pending
      lastError = String((e as { stderr?: unknown }).stderr || (e as Error).message);
      checks = undefined;
    }
    const expired = now() >= deadline;
    if (checks) {
      lastError = undefined;
      if (raw.length === 0) {
        // 冲突判断按 PR 上实际的检查列表来：名单补出了 pending 也照查（冲突的 PR 平台不跑 CI，名单里的检查永远不会出现，#1425）。
        // 连续两轮都冲突才算：刚 force-push 完平台可能还报着旧提交的冲突。
        // The conflict check follows the PR's actual checks: it runs even when the list added pending ones (the host runs no CI on a conflicting PR, so the listed checks would never show up, #1425).
        // Only two conflicting rounds in a row count: right after a force-push the host may still report the old commit's conflict.
        const conflicting = prConflicts(forge, pr);
        if (conflicting && conflictSeen) return { ok: false, why: "conflict" };
        conflictSeen = conflicting;
      } else {
        conflictSeen = false;
      }
      if (checks.length === 0) {
        // 宽限期过了（或已到超时）仍为空：当作没有 CI；冲突待确认时多等一轮。名单补出了 pending 时不走这里（#1425）。
        // Still empty after the grace period (or at the timeout): treat as no CI; wait one more round while a conflict awaits confirmation. Not reached when the list added pending ones (#1425).
        if ((now() - start >= emptyGraceMs && !conflictSeen) || expired) return { ok: true, noChecks: true };
      } else {
        const v = checksVerdict(checks);
        if (v.kind === "pass") return { ok: true };
        if (v.kind === "fail") return { ok: false, why: "fail", checks: v.failed };
        pending = v.pending;
      }
    }
    if (expired) {
      // 不因限流提前返回：额度可能在超时前恢复，照旧等到超时；命中外部额度才带 quota（完整原文，不在这里截——
      // 调用方的 quotaError 只对 message 截 300 字，这里先截过就修不好限流字样排在 300 字之后的议题，#893），
      // 返回值不多个 quota: undefined 键。
      // Never return early on a rate limit: the quota may recover before the deadline, so wait it out; only an
      // external quota adds quota, carrying the verbatim error untruncated (the caller's quotaError slices only the
      // message to 300 chars — truncating here again would leave rate-limit wording past 300 chars unrecognized, #893),
      // and the return never gains a quota: undefined key.
      if (lastError !== undefined && EXTERNAL_QUOTA.test(lastError)) return { ok: false, why: "timeout", checks: pending, quota: lastError };
      return { ok: false, why: "timeout", checks: pending };
    }
    await sleep(pollMs);
  }
}

/**
 * 把名单里还没在 PR 上出现的必需检查补成 pending（#1425）：名字按原文严格比较，名单去重，PR 上已有的检查原样排在前面。
 * 补出来的 pending 只用于判断和超时评论（没有链接、没有 description）。名单里有不是字符串或空白串的项时抛错（和 GitHub forge
 * 读名单时的校验同口径）——补一个 pending 等于认定「平台还欠一个必需检查」，读了一半的名单不能当成完整的用；名字里其余字符
 * 原样留着（同 PrCheck.name）：匹配要按原文严格相等，清洗过就对不上 PR 上的名字了。
 * Adds the list's required checks not yet on the PR as pending (#1425): names compare verbatim, the list is deduplicated,
 * and the PR's own checks stay as they are in front. An added pending serves the verdict and the timeout comment only
 * (no link, no description). A list with an item that isn't a string or is blank throws (the same check the GitHub forge
 * applies when reading the list) — adding a pending asserts "the host still owes a required check", so a half-read list is never
 * used as the whole; every other character in a name stays as is (as with PrCheck.name): matching is verbatim, and a cleaned
 * name would never equal the one on the PR.
 */
function withMissingRequired(checks: PrCheck[], names: string[]): PrCheck[] {
  if (!Array.isArray(names)) throw new TypeError("requiredCheckNames: not an array");
  const seen = new Set(checks.map((c) => c.name));
  const out = [...checks];
  for (const name of names) {
    if (typeof name !== "string" || name.trim() === "") throw new TypeError("requiredCheckNames: not a non-blank string");
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, state: "pending" });
  }
  return out;
}

/**
 * 合并被分支保护挡回之后的那一次单轮判断（#1426，父议题 #1415）：按 required 模式读 PR 上的必需检查，有名单时把名单里
 * 还没出现的补成 pending（同 waitForChecks），回还在跑的（含补出来的），一个都没有回空数组——必需检查都结束了还被挡，
 * 挡的是审批等别的规则，调用方照旧按分支保护留 PR。有失败的也照回还在跑的：回去等的第一轮就按失败判定，留 PR 的原因
 * 走检查失败那条路，不会写成「被分支保护挡住」。prChecks 抛错、forge 没实现 prChecks、返回不是检查列表、名单畸形都抛错
 * （名单那项是 withMissingRequired 的校验），不当作「没有没结束的检查」。只读一轮、不等待；补出来的 pending 没有 description，
 * quotaChecks 不会命中。
 * The one-round judgment after a merge was blocked by branch protection (#1426, parent #1415): reads the PR's required
 * checks as in the required mode, adds the list's names not yet on the PR as pending when there's a list (as waitForChecks
 * does), and returns the ones still running (added ones included), or an empty array when there are none — all required
 * checks finished and it's still blocked means something else (reviews, ...) blocks, and the caller leaves the PR as a
 * branch-protection case as before. With failures it still returns the running ones: the first round of the resumed wait
 * decides on the failure, so the PR is left with the checks-failed reason, not "blocked by branch protection". A prChecks
 * error, a forge without prChecks, a return that isn't a check list, or a malformed list (withMissingRequired's check)
 * all throw and never count as "nothing unfinished". One round only, no waiting; an added pending has no description,
 * so quotaChecks can't match it.
 */
export function pendingRequired(forge: Pick<Forge, "prChecks">, pr: string, requiredNames: string[] | null): PrCheck[] {
  const read = forge.prChecks;
  if (!read) throw new TypeError("prChecks: not implemented");
  const raw = read.call(forge, pr, true);
  if (!Array.isArray(raw)) throw new TypeError("prChecks: not an array");
  const checks = requiredNames ? withMissingRequired(raw, requiredNames) : raw;
  return checks.filter((c) => c.state === "pending");
}

/**
 * PR 是否和目标分支冲突；forge 没实现 prMergeable、查询抛错或平台还没算出来都算不冲突。
 * Whether the PR conflicts with its base; a forge without prMergeable, a query error, or a not-yet-computed state all count as no conflict.
 */
function prConflicts(forge: Pick<Forge, "prMergeable">, pr: string): boolean {
  try {
    return forge.prMergeable?.(pr) === "conflicting";
  } catch {
    return false;
  }
}

/**
 * gh / glab 合并时被分支保护挡住的报错特征（不区分大小写）。GitLab 被挡时只回状态码、没有原因文字：
 * 401 是受保护分支没人能合，405 是 Draft / pipeline 必须成功 / 需要审批；406 是冲突、不算，照旧走 rebase 补救。
 * / Signatures of gh / glab merge errors caused by branch protection (case-insensitive). When GitLab blocks a merge it
 * only returns a status code, with no reason text: 401 means nobody may merge into the protected branch, 405 means
 * Draft / pipeline must succeed / approvals required; 406 is a conflict and does not count — rebase remediation handles it.
 */
const BRANCH_PROTECTION_RE = /base branch policy prohibits the merge|required status check|review is required|approving review|protected branch|glab: (?:401 Unauthorized|405 Method Not Allowed) \(HTTP 40[15]\)/i;

/**
 * 合并失败的输出是不是分支保护挡住的（要求审批、必需检查、合并队列等）；挡没挡只看报错文本，不靠读保护规则（读保护规则要
 * 管理员权限，经典 token 没有时是 404）。挡回之后 required 模式下再单轮查一次必需检查有没有没结束的（`pendingRequired`，
 * #1426）：有就回去等检查，都结束了才按分支保护留给人。
 * Whether a failed merge's output means branch protection blocked it (required reviews, required checks, merge queue, ...):
 * judged from the error text only, without reading the rules (reading them needs admin rights; a classic token without them gets a 404).
 * After a block the required mode runs one more round to see whether any required check is still unfinished (`pendingRequired`,
 * #1426): if so it goes back to waiting for checks; only when they've all finished is the PR left for a human as a branch-protection case.
 */
export function isBranchProtectionError(out: string): boolean {
  return BRANCH_PROTECTION_RE.test(out);
}

/**
 * PR 验收（#662，ADR 0017）能不能自动合并的判定（纯函数）：返回不能自动合并的原因，undefined = 可以合并。
 * 顺序即判断顺序，第一个命中的原因返回：项目没开 autoMerge（默认关）→ 结论不是 merge（防御：main.ts 只对 merge
 * 结论调用，revise / human 由 #722 的结论发布说明）→ 没有依据（关联议题都没有验收标准、正文又为空——依据只剩 PR 自己推出
 * 的声称，AC1）→ humanMerge 缺失（#660 的约定：字段缺失 = 没检查过，fail-closed）→ humanMerge 非空（#718 的
 * 依赖 / lockfile 路径、#719 的 "audit"，逐条列出）。humanMerge 是空数组（检查过、没有变化）时放行。
 * The auto-merge decision for a passing PR acceptance (#662, ADR 0017, pure): returns the reason it can't
 * auto-merge, undefined = it may. The order is the judgment order, the first hit returns: autoMerge off (the
 * default) → the verdict isn't merge (a defence: main.ts only calls this for merge verdicts, revise / human are
 * explained by #722's verdict publishing) → no basis (no linked ticket has acceptance criteria and the body is empty — the only
 * basis left is the claims the PR itself makes, AC1) → humanMerge missing (#660's agreement: a missing field = an
 * unchecked check, fail-closed) → humanMerge non-empty (#718's dependency / lockfile paths, #719's "audit", listed
 * one by one). An empty humanMerge array (checked, no changes) passes.
 */
export function prAutoMergeBlock(
  input: { autoMerge: boolean; verdict: PrAcceptVerdict; hasTicketCriteria: boolean; body: string; humanMerge: string[] | undefined },
  m: Messages,
): string | undefined {
  if (!input.autoMerge) return m.reasonPrAutoMergeOff;
  if (input.verdict !== "merge") return m.reasonPrNotMerge;
  if (!input.hasTicketCriteria && input.body.trim() === "") return m.reasonPrNoBasis;
  if (input.humanMerge === undefined) return m.reasonPrHumanMergeUnchecked;
  if (input.humanMerge.length > 0) return m.reasonPrHumanMerge(input.humanMerge);
  return undefined;
}

/**
 * PR 验收（#662）的 human-merge 闸门（返回值就是 MergeFlowDeps.humanMergeHold 那个零参函数，main.ts 只把
 * forge 的真的读法接进来）：关联议题任一带 human-merge 标签（实时 listOpenIssues，openWithLabel）或 PR 实时标签
 * 含它 → 带 { label }（议题侧）或 { label, on: "pr" }；读取抛错按带标签处理（fail-closed，议题侧的错误不带 on、
 * PR 侧带 on: "pr"，holdOf 的文案按此区分）。关联议题已关闭时 listOpenIssues 看不到它的标签，无法确认没带 →
 * 逐个查 issueState，不是 open（closed / missing）按读不到处理，错误文案 m.reasonPrLinkedClosed（#662 decided
 * 第 3 条：fail-closed 留给人，不忽略已关闭议题）；forge 没实现 prLabels（没传）也按读失败处理——和
 * humanMergeGate 的「跳过 PR 标签检查」不同，PR 验收只在实现了 listAllOpenPrs 的 forge 上启动，缺这个方法
 * 当异常情况 fail-closed（#662 decided 第 1 条口径的延续）。都过关返回 undefined（放行）。
 * The human-merge gate of PR acceptance (#662; the return value is exactly the zero-arg
 * MergeFlowDeps.humanMergeHold, and main.ts only wires the forge's real reads in): any linked ticket carrying the
 * human-merge label (the live listOpenIssues, openWithLabel) or the PR's live labels containing it → { label }
 * (the ticket side) or { label, on: "pr" }; a throwing read counts as carrying the label (fail-closed, a
 * ticket-side error carries no on and a PR-side one on: "pr", which holdOf's copy tells apart). When a linked
 * ticket is closed, listOpenIssues can't see its label and there's no way to confirm it's absent → issueState is
 * checked one by one, and anything but open (closed / missing) counts as unreadable with m.reasonPrLinkedClosed as
 * the message (#662 decision 3: fail-closed to a human, closed tickets never ignored); a forge without prLabels
 * (not passed) counts as a read failure too — unlike humanMergeGate's "skip the PR-label check", PR acceptance only
 * starts on forges implementing listAllOpenPrs, so a missing method there is exceptional and fails closed (the
 * continuation of #662 decision 1's reading). Passing everything returns undefined (merge may proceed).
 */
export function prHumanMergeHold(input: {
  label: string;
  closingIssues: string[];
  openWithLabel(): { number: number }[];
  issueState(id: string): IssueState;
  m: Pick<Messages, "reasonPrLinkedClosed" | "reasonPrLabelsMissing">;
  prLabels?(): string[];
}): () => HumanMergeHold {
  return () => {
    const open = attempt(input.openWithLabel);
    if (!open.ok) return { error: open.out };
    const listed = new Set(open.value.map((i) => i.number));
    for (const id of input.closingIssues) {
      if (listed.has(Number(id))) return { label: input.label };
    }
    if (input.prLabels) {
      const pl = attempt(input.prLabels);
      if (!pl.ok) return { error: pl.out, on: "pr" as const };
      if (pl.value.includes(input.label)) return { label: input.label, on: "pr" as const };
    } else {
      return { error: input.m.reasonPrLabelsMissing, on: "pr" as const };
    }
    for (const id of input.closingIssues) {
      const state = attempt(() => input.issueState(id));
      if (!state.ok) return { error: state.out };
      if (state.value !== "open") return { error: input.m.reasonPrLinkedClosed(Number(id)) };
    }
    return undefined;
  };
}
