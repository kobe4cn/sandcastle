// 「需要人管」的运行级告警判定（#374 子议题 4，#397）：磁盘不足（diskLow）、当天预算到上限（budget）、
// 连续调度失败（scheduleFailing）要不要发通知，全部抽成纯函数，主循环只负责调用（去重规则是 #374
// 代拍板第 4 条）。去重靠状态变化，不靠带数字的文本——磁盘剩余字节、已用 token 每轮都不同，放进去
// 就没有「文本没变」可言，会每轮重发。议题 stuck、main-broken 已经在发，不在这里。#870 加 forge 额度：
// 低到阈值（quotaLow / quotaAlert）只打终端 ⚠ 并放慢轮询，不发通知。
// Run-level "needs a human" alert decisions (#374 child 4, #397): whether to notify about low disk (diskLow), the
// day budget cap (budget) or repeated scheduling failures (scheduleFailing), all as pure functions with the main
// loop reduced to calling them (the dedup rules are #374's delegated decision 4). Deduplication works on state
// transitions, not on texts carrying numbers — free bytes and spent tokens differ every pass, so a text containing
// them is never "unchanged" and would re-send each pass. Ticket-stuck and main-broken are already sent; not here.
// #870 adds the forge quota: below threshold (quotaLow / quotaAlert) only prints a terminal ⚠ and slows polling,
// no notification.

import type { ForgeQuota } from "./forge.ts";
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
 * 单个议题上限不在这里——超了走 stuck 通知（#374 代拍板第 4 条）。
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

/**
 * 从额度列表里找出剩余低于上限 `ratio`（默认 10%）的资源名：`limit > 0 && remaining < limit * ratio`。
 * limit 为 0 的项不算（比例没法算）；quota 缺省（forge 没实现 rateLimit 或读失败）或空数组返回空——
 * 没有数据不算低，调度不该被它放慢。
 * Picks the resources whose remaining quota sits below `ratio` of the limit (default 10%):
 * `limit > 0 && remaining < limit * ratio`. Entries with a zero limit never count (no ratio to compute);
 * an absent quota (forge without rateLimit or a failed read) or an empty array yields an empty list —
 * no data is not low quota, and scheduling must not slow down for it.
 */
export function quotaLow(quota: readonly ForgeQuota[] | undefined, ratio = 0.1): string[] {
  return (quota ?? [])
    .filter((q) => q.limit > 0 && q.remaining < q.limit * ratio)
    .map((q) => q.resource);
}

/**
 * 低额度告警的去重判定：从不低变成低（`!prevLow && low.length > 0`）时才发；恢复后再进入会再发，
 * 照 `dayCapAlert` 的写法。判断依据是 quotaLow 的返回，不是文本（带数字的文本每轮都变）。
 * The low-quota alert's dedup decision: sent only on the transition into low quota
 * (`!prevLow && low.length > 0`); after recovering, re-entering sends again, in the style of `dayCapAlert`.
 * It judges on quotaLow's return, not on text (a text carrying numbers changes every pass).
 */
export function quotaAlert(prevLow: boolean, low: readonly string[]): boolean {
  return !prevLow && low.length > 0;
}

/**
 * 低额度期间读额度失败时，是否仍算「低额度没恢复」（#891）：低额度项里最早的 reset 已过（`nowMs >= reset * 1000`，
 * reset 是 Unix 秒）就清回 false，让轮询间隔恢复原值——额度读失败往往正是额度耗尽触发的限流，reset 一过就该
 * 重新尝试原间隔；没到 reset、reset 未知（进入低额度前从未读到过值）或本来就不低时保持原状，不当作恢复。
 * Whether a failed quota read during low quota still counts as "low, not recovered" (#891): once the earliest reset
 * among the low-quota entries is past (`nowMs >= reset * 1000`, reset in Unix seconds) this clears back to false so
 * the poll interval returns to its original value — a failing quota read is often the rate limiting triggered by the
 * exhausted quota itself, and past the reset the original interval is worth trying again; before the reset, with an
 * unknown reset (never read a value before entering low) or when not low at all, `prevLow` is returned unchanged, not
 * read as recovery.
 */
export function quotaLowAfterReadFail(prevLow: boolean, lowResetSec: number | undefined, nowMs: number): boolean {
  if (prevLow && lowResetSec !== undefined && nowMs >= lowResetSec * 1000) return false;
  return prevLow;
}

/**
 * 低额度项里最早的 reset（Unix 秒）：只取 `Number.isFinite(reset)` 的项求最小值——直接 `Math.min` 时 NaN
 * 会让结果变 NaN（Infinity 也一样，`Number.isFinite` 认它为非有限数），`quotaLowAfterReadFail` 的
 * `nowMs >= NaN` 恒为 false，读失败后 `lastQuotaLow` 永远清不掉（#902）。一个合法项都没有（含空数组）时
 * 返回 undefined，调用方按「reset 未知」处理。
 * The earliest reset (Unix seconds) among the low-quota entries: only entries with `Number.isFinite(reset)` join the
 * minimum — a bare `Math.min` turns NaN into a NaN result (Infinity the same, which `Number.isFinite` counts as
 * non-finite), and `quotaLowAfterReadFail`'s `nowMs >= NaN` is always false, so `lastQuotaLow` never clears after a
 * failed read (#902). With no valid entry at all (an empty array included) this returns undefined; the caller treats
 * it as an unknown reset.
 */
export function earliestReset(items: readonly ForgeQuota[]): number | undefined {
  const valid = items.filter((x) => Number.isFinite(x.reset)).map((x) => x.reset);
  return valid.length > 0 ? Math.min(...valid) : undefined;
}

/**
 * Unix 秒的重置时刻格式化成本地 HH:MM（两位补零）：status 的额度行和 ⚠ 告警共用。digest.ts 里有一份内联
 * 的同款格式化但没导出，这里另立一份导出的。
 * Formats a Unix-second reset time as local HH:MM (zero-padded): shared by status's quota line and the ⚠ alert.
 * digest.ts carries an identical inline formatter but doesn't export it, so this one exists separately.
 */
export function clockHHMM(resetSec: number): string {
  const d = new Date(resetSec * 1000);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// 控制器空转发通知的轮数（#1015 的 decided 评论）：写成常量、暂不进配置。 / The idle-pass count that fires the
// controllerIdle notification (#1015's decided comment): a constant for now, not yet in the config.
export const IDLE_ALERT_N = 3;
// 同类临时错误发通知的次数（同上）。 / The same-class transient-error count that fires transientRepeated (same place).
export const TRANSIENT_ALERT_N = 3;

/**
 * 控制器空转的计数判定（#1015）：这轮开工（`started > 0`）或范围内没有可开工议题（`ready === 0`——空位全满、
 * 没活可做、这轮拆了子议题）都把计数清零，这两种都不是「卡住」；认领失败（ready > 0、started = 0）正要算进来。
 * 否则计数 +1，恰好等于 n 时 fire 一次——连续第 n+1 轮起不再发，直到下一次清零重新数。
 * The controller-idle count decision (#1015): a pass that started work (`started > 0`) or found nothing startable in
 * scope (`ready === 0` — slots all busy, no work, or children split this pass) clears the count, neither being stuck;
 * failed claims (ready > 0, started = 0) are exactly what counts. Otherwise the count increments and fires once when it
 * reaches exactly n — never again from pass n+1, until the next clearing starts a fresh count.
 */
export function idleAlert(prev: number, ready: number, started: number, n = IDLE_ALERT_N): { count: number; fire: boolean } {
  if (started > 0 || ready === 0) return { count: 0, fire: false };
  const count = prev + 1;
  return { count, fire: count === n };
}

/**
 * 同类临时错误的计数判定（#1015 的 decided 评论，只统计主循环的调度重试）：`kind === null`（调度轮成功）清零；
 * 类别和上一轮不同（按 `classifyFailure().reason` 判断，不按错误原文——原文里带着会变的 id 和时刻）从 1 重新数；
 * 否则 +1，恰好等于 n 时 fire 一次。类别不进状态比较时不算「同类」，所以换类即重数。
 * The same-class transient-error count decision (#1015's decided comment, scheduling retries of the main loop only):
 * `kind === null` (a successful pass) clears; a class different from the last one (judged by `classifyFailure().reason`,
 * never the raw error — it carries varying ids and timestamps) restarts from 1; otherwise increments and fires once at
 * exactly n. A class that differs breaks the streak by definition, so a switch restarts the count.
 */
export function transientAlert(
  prev: { kind?: string; count: number },
  kind: string | null,
  n = TRANSIENT_ALERT_N,
): { state: { kind?: string; count: number }; fire: boolean } {
  if (kind === null) return { state: { count: 0 }, fire: false };
  const count = prev.kind === kind ? prev.count + 1 : 1;
  return { state: { kind, count }, fire: count === n };
}
