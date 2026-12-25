// prepTried 的记录结构与跳过判定（#934）：prep 循环此前只记 updatedAt，议题在两次调度之间没被改过、
// 而它的 blocker 又全关掉时，会被这条记录静默跳过——blocker 没关时前置检查还会打日志，一关就无声，
// 队列空转。记录改成同时存 prep 后正文里的 open blockers：本轮一个都不开了而记录里有，视为没 prep 过。
// The prepTried entry and its skip decision (#934): the prep loop used to record only updatedAt, so a ticket
// unchanged between passes whose blockers all closed was silently skipped by that entry — with a blocker open
// the check before it still logged, but once it closed the skip went mute and the queue idled. An entry now also
// stores the open blockers found in the body after prep: none open this pass while the entry has some means
// "not prepped yet".

import { t } from "./term.ts";

/** 一条 prep 记录：prep 那次结束时的议题 updatedAt，以及 prep 后正文里还开着的 blocker。 / One prep entry: the ticket's updatedAt as of that prep's end, plus the blockers still open in the body after it. */
export type PrepTriedEntry = { updatedAt: string; openBlockers: readonly number[] };

/**
 * 该跳过这次 prep 吗：没有记录或 updatedAt 变了要 prep；记录里的 open blockers 本轮一个都不开了也要 prep——
 * blocker 关掉后议题才第一次真正可开工。其余情况（updatedAt 相同、没有新关掉的 blocker）跳过。
 * Should this prep be skipped: no entry or a changed updatedAt means prep; so do open blockers none of which is
 * open this pass — the ticket only becomes startable once its blockers close. Any other case (same updatedAt,
 * nothing newly closed) skips.
 */
export function prepAlreadyTried(entry: PrepTriedEntry | undefined, updatedAt: string, openNow: readonly number[]): boolean {
  if (entry === undefined || entry.updatedAt !== updatedAt) return false;
  if (entry.openBlockers.length > 0 && openNow.length === 0) return false;
  return true;
}

/** 命中 prepTried 跳过时打的一行：说明原因和重试的办法（更新议题会改 updatedAt，重新触发 prep）。 / The line printed when a prepTried entry skips prep: why, and how to retry (updating the ticket bumps updatedAt, triggering prep again). */
export const prepTriedSkipLine = (n: number): string =>
  t(
    `  跳过 prep #${n}：本次运行已 prep 过、议题没有更新；更新议题可重新触发`,
    `  Skipping prep #${n}: already prepped in this run and the ticket hasn't changed; update the ticket to retry`,
  );
