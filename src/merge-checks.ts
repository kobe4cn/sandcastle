// 合并前等 forge 检查（CI、状态检查）：land 在门槛通过后、合并 PR 前调用 waitForChecks。
// 检查结果归成通过 / 还在跑 / 失败；有失败立刻返回，一直有还在跑的到超时为止。时钟可注入，测试不用真等。
// Wait for forge checks (CI, status checks) before merging: land calls waitForChecks after the gate passes and before merging the PR.
// Results are reduced to pass / pending / fail; any failure returns at once, pending checks are polled until the timeout. The clock is injectable so tests don't really wait.

import { setTimeout as delay } from "node:timers/promises";
import { EXTERNAL_QUOTA } from "./events.ts";
import type { Forge, PrCheck } from "./forge.ts";
import type { Project } from "./profile.ts";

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
};

/**
 * 轮询 PR 上的检查直到全部通过、有失败或超时。checks 为 "none" 或 forge 没有 prChecks 时直接通过；prChecks 抛错当作这一轮还在跑。
 * 检查列表为空的轮次先问 prMergeable：连续两轮都说 PR 和目标分支冲突就返回 conflict（平台不会跑 CI），不等满宽限期。
 * 最近一轮报错是外部额度（forge 限流）时超时结果带 quota（报错原文）；轮询一旦成功（含空列表）就清掉记下的报错。
 * Poll the PR's checks until all pass, one fails, or the timeout hits. Passes at once when checks is "none" or the forge has no prChecks; a prChecks error counts as pending for that round.
 * On rounds with an empty list, ask prMergeable first: two rounds in a row reporting a conflict with the base return conflict (the host won't run CI) without waiting out the grace period.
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
  const deadline = start + req.timeoutMinutes * 60_000;
  let pending: PrCheck[] = [];
  let conflictSeen = false; // 上一轮空列表时看到了冲突 / The previous empty-list round saw a conflict
  // 最近一轮 prChecks 报错的原文（写法照 forges/github.ts 的 prChecks）：超时且命中外部额度特征时随结果带出（#393）。
  // The verbatim error of the most recent prChecks round (read the same way as prChecks in forges/github.ts): carried on the timeout result when it matches the external-quota signature (#393).
  let lastError: string | undefined;
  for (;;) {
    let checks: PrCheck[] | undefined;
    try {
      checks = forge.prChecks(pr, req.checks === "required");
    } catch (e) {
      // 网络抖动：当作这一轮还在跑 / Network hiccup: treat this round as pending
      lastError = String((e as { stderr?: unknown }).stderr || (e as Error).message);
      checks = undefined;
    }
    const expired = now() >= deadline;
    if (checks) {
      lastError = undefined;
      if (checks.length === 0) {
        // 连续两轮都冲突才算：刚 force-push 完平台可能还报着旧提交的冲突 / Only two conflicting rounds in a row count: right after a force-push the host may still report the old commit's conflict
        const conflicting = prConflicts(forge, pr);
        if (conflicting && conflictSeen) return { ok: false, why: "conflict" };
        conflictSeen = conflicting;
        // 宽限期过了（或已到超时）仍为空：当作没有 CI；冲突待确认时多等一轮 / Still empty after the grace period (or at the timeout): treat as no CI; wait one more round while a conflict awaits confirmation
        if ((now() - start >= emptyGraceMs && !conflictSeen) || expired) return { ok: true, noChecks: true };
      } else {
        conflictSeen = false;
        const v = checksVerdict(checks);
        if (v.kind === "pass") return { ok: true };
        if (v.kind === "fail") return { ok: false, why: "fail", checks: v.failed };
        pending = v.pending;
      }
    }
    if (expired) {
      // 不因限流提前返回：额度可能在超时前恢复，照旧等到超时；命中外部额度才带 quota（完整原文，不在这里截——
      // 调用方的 quotaError 只对 message 截 300 字，这里先截过就修不好限流字样排在 300 字之后的票，#893），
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
 * 合并失败的输出是不是分支保护挡住的（要求审批、必需检查、合并队列等）；只看报错文本，不查保护规则（那要 admin 权限）。
 * Whether a failed merge's output means branch protection blocked it (required reviews, required checks, merge queue, ...); judged from the error text only, without reading the rules (that needs admin rights).
 */
export function isBranchProtectionError(out: string): boolean {
  return BRANCH_PROTECTION_RE.test(out);
}
