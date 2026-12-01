// 「需要人管」的运行级告警判定（#374 子票 4，#397）：磁盘不足（diskLow）、当天预算到上限（budget）、
// 连续调度失败（scheduleFailing）要不要发通知，全部抽成纯函数，主循环只负责调用（去重规则是 #374
// 代拍板第 4 条）。去重靠状态变化，不靠带数字的文本——磁盘剩余字节、已用 token 每轮都不同，放进去
// 就没有「文本没变」可言，会每轮重发。票 stuck、main-broken 已经在发，不在这里。
// Run-level "needs a human" alert decisions (#374 child 4, #397): whether to notify about low disk (diskLow), the
// day budget cap (budget) or repeated scheduling failures (scheduleFailing), all as pure functions with the main
// loop reduced to calling them (the dedup rules are #374's delegated decision 4). Deduplication works on state
// transitions, not on texts carrying numbers — free bytes and spent tokens differ every pass, so a text containing
// them is never "unchanged" and would re-send each pass. Ticket-stuck and main-broken are already sent; not here.

import type { DiskResult } from "./preflight.ts";

/**
 * 磁盘预检结果拼成去重用的告警文本：只放 `low` / `unknown` 的项（路径、状态；`unknown` 带错误），不放
 * `freeBytes`（每轮都变）；全是 `enough` 时返回 undefined（没问题）。`unknown` 不挡运行（预检只认 low），
 * 但量不到也可能是磁盘坏了，一并进告警。这份文本同时是 diskLow 通知的原因。
 * Joins the disk preflight results into the dedup text: only the `low` / `unknown` entries (path, status; `unknown`
 * carries the error), never `freeBytes` (it changes every pass); undefined when everything is `enough` (no problem).
 * An `unknown` doesn't block the run (the preflight counts only low), but an unmeasurable disk may be broken too,
 * so it joins the alert. This text doubles as the diskLow notification's reason.
 */
export function diskAlertText(results: readonly DiskResult[]): string | undefined {
  const parts = results
    .filter((r) => r.status !== "enough")
    .map((r) => (r.status === "unknown" ? `${r.path}: unknown (${r.error})` : `${r.path}: low`));
  return parts.length > 0 ? parts.join("; ") : undefined;
}

/**
 * 磁盘告警的去重判定：`cur` 有值且和 `prev` 不同时返回 `cur` 作为要发的原因（包括从没问题变成有问题），
 * 否则 undefined；`cur` 为 undefined（问题消失）不发——调用方把上一轮的文本也置回 undefined，下次再出现会再发。
 * The disk alert's dedup decision: returns `cur` as the reason to send when it is set and differs from `prev`
 * (including the transition from no problem to one), undefined otherwise; an undefined `cur` (problem gone) sends
 * nothing — the caller resets its previous text to undefined too, so the next appearance sends again.
 */
export function diskAlert(prev: string | undefined, cur: string | undefined): string | undefined {
  return cur !== undefined && cur !== prev ? cur : undefined;
}

/**
 * 当天上限告警的去重判定：从没到上限变成到上限（`!prevHit && hit`）时才发；回到上限以下后再到上限会再发。
 * 单票上限不在这里——超了走 stuck 通知（#374 代拍板第 4 条）。
 * The day-cap alert's dedup decision: sent only on the transition into the cap (`!prevHit && hit`); after dropping
 * below it, reaching it again sends again. The per-ticket cap isn't here — going over it goes through the stuck
 * notification (#374's delegated decision 4).
 */
export function dayCapAlert(prevHit: boolean, hit: boolean): boolean {
  return !prevHit && hit;
}

/**
 * 连续调度失败告警的判定：连续第 `max - 1` 轮失败时发一次——下一轮再失败就到 `max` 结束运行（crashed 通知
 * 照旧），提前一轮叫人来看。第 1 轮不发（单轮失败常见、往往自愈），到 `max` 也不发（由 crashed 覆盖）。
 * The repeated-schedule-failure alert's decision: sent once at `max - 1` consecutive failures — one more failed pass
 * reaches `max` and ends the run (crashed notification as before), so the human gets a heads-up one pass early.
 * Not on the first failure (a single one is common and often self-heals), not at `max` (crashed already covers it).
 */
export function scheduleFailAlert(next: number, max: number): boolean {
  return next === max - 1;
}
