// 控制台「运行环境」页（#1113）的「执行槽位」判断：格子数、在跑数、排队等门槛与等 CI 的交付、空槽原因，
// 服务端纯函数算好放进快照的 infra 字段，页面只画 DOM（ADR 0018：判断逻辑抽纯函数、编排不进 page.ts）。
// #1155 评审决定：占用口径由控制器写、控制台照读，不再推断——控制器把每个在跑交付的真实槽位状态写进它已有的
// 交付状态快照（working 会话或门槛在跑 / gate-queued 排门槛队 / ci-waiting 等 CI），排队等门槛占槽位、等 CI 不占；
// 没有 slotState 字段的旧记录照旧全部算在跑（fail-closed 到「占着」，不推断、不减）。空槽原因整页共用一条，
// 按优先级取：控制器不在线 > 限额生效中 > 队列里有在等的票 > 没有可开工的票。只读已有快照（limits、queue、
// running 的 slotState），不新增存储、不碰控制器；queue.json 的 status 不是 fresh / stale（none / corrupt）时
// 不算有在等的票（fail-closed 到「没有可开工的票」）。本模块不产任何文案，页面文案走隐藏 span（page.ts 的 INFRA）。
// The infra page's (#1113) execution-slot judgment: the slot count, the busy count, the deliveries queued for the
// gate and the ones waiting for CI, and the why-empty reason, computed server-side by pure functions into the
// snapshot's infra field while the page only draws the DOM (ADR 0018: judgment lives in pure functions, never in
// page.ts). #1155's review decision: the occupancy rule is written by the controller and read verbatim by the
// console, no more inference — the controller writes each running delivery's real slot state into the
// delivery-state snapshot it already keeps (working = session or gate running / gate-queued = queued in the gate
// queue / ci-waiting = waiting for CI), gate-queued holds a slot and ci-waiting doesn't; old records without the
// slotState field all count as running as before (fail-closed toward "occupied", no inference, no subtraction). The
// empty-slot reason is one line for the whole page, taken by priority: the controller being down > a limit in force
// > tickets waiting in the queue > no ticket ready to start. Only existing snapshots (limits, queue, running's
// slotState) are read — no new storage, the controller is never touched; a queue status other than fresh / stale
// (none / corrupt) means no waiting tickets is not claimed (fail-closed to "no ticket ready to start"). This module
// emits no copy; the page's copy rides the hidden spans (page.ts's INFRA).
import type { SlotState } from "../delivery-state.ts";
import type { QueuePanel } from "./queue-panel.ts";
import type { RunningDelivery } from "./run-panel.ts";
import type { ControllerState } from "./snapshot.ts";
import type { LimitRow } from "./usage-panel.ts";

/** 空槽原因：offline 控制器不在线（离线或在别的主机）、limit 限额生效中（until 是恢复时刻的 ISO 串）、waiting 有 N 张票在等（冲突 / blocker）、idle 没有可开工的票。 / Why a slot is empty: offline (the controller is down, or on another host), limit (one is in force; until is the reset time as ISO), waiting (n tickets are waiting on conflicts / blockers), idle (no ticket ready to start). */
export type InfraSlotReason =
  | { kind: "offline" }
  | { kind: "limit"; until: string }
  | { kind: "waiting"; n: number }
  | { kind: "idle" };

/** 「在等」的跳过原因算这四种：blockers / missingBlockers / fileConflict / dependencyBranch。noSlot 说明槽位已满不会出现空格子，limit 已由更高优先级的限额分支覆盖，untrusted / closed / targetBranch / cancelledLocally 不是「在等」（prep 的 sandcastle:decided 评论）。 / A skip counts as "waiting" only for these four kinds: blockers / missingBlockers / fileConflict / dependencyBranch. noSlot means the slots were full so no empty cell can exist, limit is covered by the higher-priority limit branch, and untrusted / closed / targetBranch / cancelledLocally are not "waiting" (prep's sandcastle:decided comment). */
const WAITING_KINDS = ["blockers", "missingBlockers", "fileConflict", "dependencyBranch"] as const;

/** 空槽原因（#1113 的优先级）：①控制器不是 online（offline / otherHost）→ offline；②限额面板里第一条未到期的（已按恢复时间升序，同状态条 renderStrip 的判定）→ limit；③队列快照可用且里面有「在等」类跳过行 → waiting，n 是行数；④其余 → idle。 / The empty-slot reason (#1113's priority): (1) the controller anything but online (offline / otherHost) → offline; (2) the limits panel's first unexpired row (sorted by reset time already, the same rule as the strip's renderStrip) → limit; (3) a usable queue snapshot carrying waiting-kind skipped rows → waiting, n the row count; (4) anything else → idle. */
export function slotReason(input: { controller: ControllerState; limits: LimitRow[]; queue: QueuePanel }): InfraSlotReason {
  if (input.controller !== "online") return { kind: "offline" };
  const limits = Array.isArray(input.limits) ? input.limits : [];
  const limit = limits.find((r) => r !== null && typeof r === "object" && r.expired === false && typeof r.until === "string");
  if (limit) return { kind: "limit", until: limit.until };
  const q = input.queue;
  if (q !== null && typeof q === "object" && (q.status === "fresh" || q.status === "stale") && Array.isArray(q.rows)) {
    const n = q.rows.filter(
      (r) =>
        r !== null &&
        typeof r === "object" &&
        r.state === "skipped" &&
        r.kind !== null &&
        (WAITING_KINDS as readonly string[]).includes(r.kind),
    ).length;
    if (n > 0) return { kind: "waiting", n };
  }
  return { kind: "idle" };
}

/**
 * 等 CI 的交付 ID（#1155 评审决定）：slotState 恰为 ci-waiting 的才算（PR 已开、等 forge 检查，不占槽位）。
 * 字段缺失（旧快照）或对不上三个合法值（坏记录）都算占着，不进集合——推断与扣除都不要了，控制器写什么算什么
 * （fail-closed 到「占着」）。快照数组不是数组时返回空集合。
 * The delivery ids waiting for CI (#1155 review decision): only slotState exactly ci-waiting counts (the PR is open,
 * forge checks pending — no slot held). A missing field (old snapshots) or anything outside the three legal values
 * (a broken record) counts as occupying and stays out of the set — inference and subtraction are gone; whatever the
 * controller wrote is what shows (fail-closed toward "occupied"). A non-array running list yields an empty set.
 */
export function ciWaitingOf(running: RunningDelivery[]): Set<string> {
  const list = Array.isArray(running) ? running : [];
  const waiting = new Set<string>();
  for (const r of list) {
    if (r === null || typeof r !== "object" || r.slotState !== "ci-waiting") continue;
    waiting.add(r.delivery);
  }
  return waiting;
}

/** 「运行环境」页的执行槽位视图（#1155 评审决定起口径照实、来源是控制器写的槽位状态）：max 是格子数（照 maxParallel，读不到为 null，页面只画在跑的格子并注明最大并行数未知）；busy 是占槽位数（working + gate-queued；只有 ci-waiting 不算，缺字段与非法值的坏记录照算——fail-closed 到「占着」）；ciWaiting 是等 CI 的 delivery ID（格子单独画、不占槽位）；over 是占槽位数超过 max（顶栏和槽位卡显式提示，不再取较大值掩盖）；reason 是空槽的共用原因。 / The infra page's execution-slots view (verbatim since #1155's review decision, sourced from the controller-written slot states): max is the slot count (maxParallel verbatim, null when unreadable — the page then draws only the running cells plus an unknown-max note); busy counts slot-holders (working + gate-queued; only ci-waiting is left out — a bad record with a missing or illegal field still counts, fail-closed toward "occupied"); ciWaiting lists the CI-waiting delivery ids (drawn as their own cells, holding no slot); over flags busy above max (an explicit note on the strip and the slots card — no more hiding it under a larger max); reason is the empty slots' shared why. */
export type InfraView = { max: number | null; busy: number; ciWaiting: string[]; over: boolean; reason: InfraSlotReason };

/** 快照折成执行槽位视图：maxParallel 只认 ≥ 1 的整数（项目配置错误时按未知处理，格子只画在跑的），照实给、不再与在跑数取大——占槽位数超过上限时 over 为真、由页面显式提示，掩盖比超额本身更难查（#1155）。占用按控制器写的 slotState 算：只有 ci-waiting 不占槽位，gate-queued 与 working 都占，缺字段（旧快照）与非法值一律算占（不推断、不减）；ciWaiting 按 running 的顺序带出去（页面按同一顺序画格子）。 / Folds a snapshot into the execution-slots view: maxParallel only counts as an integer ≥ 1 (a broken project config reads as unknown, so only running cells draw) and shows verbatim — never the larger of it and the running count anymore; when the slot-holders exceed it over turns true and the page says so explicitly, since masking an overshoot is harder to hunt down than the overshoot itself (#1155). Occupancy follows the controller-written slotState: only ci-waiting holds no slot, gate-queued and working both do, and a missing field (old snapshots) or a bad value always counts as holding one (no inference, no subtraction); ciWaiting rides running's order (the page draws its cells in the same order). */
export function infraView(input: {
  controller: ControllerState;
  limits: LimitRow[];
  queue: QueuePanel;
  maxParallel: number | null;
  running: RunningDelivery[];
}): InfraView {
  const running = Array.isArray(input.running) ? input.running : [];
  const mp = input.maxParallel;
  const max = typeof mp === "number" && Number.isInteger(mp) && mp >= 1 ? mp : null;
  // ciWaiting 按 running 的顺序带出去（页面按同一顺序画格子），busy 只扣 ci-waiting——gate-queued 占槽位，
  // 缺字段 / 非法值的旧记录也占（不推断、不减）。 / ciWaiting rides running's order (the page draws its cells in
  // the same order), busy subtracts only ci-waiting — gate-queued holds a slot, and old records missing the field or
  // carrying a bad value hold one too (no inference, no subtraction).
  const ci = ciWaitingOf(running);
  const ciWaiting = running.filter((r) => r !== null && typeof r === "object" && ci.has(r.delivery)).map((r) => r.delivery);
  const busy = running.length - ciWaiting.length;
  return {
    max,
    busy,
    ciWaiting,
    over: max !== null && busy > max,
    reason: slotReason({ controller: input.controller, limits: input.limits, queue: input.queue }),
  };
}
