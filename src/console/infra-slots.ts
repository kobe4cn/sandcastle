// 控制台「运行环境」页（#1113）的「执行槽位」判断：格子数与空槽原因，服务端纯函数算好放进快照的 infra
// 字段，页面只画 DOM（ADR 0018：判断逻辑抽纯函数、编排不进 page.ts）。空槽原因整页共用一条，按优先级取：
// 控制器不在线 > 限额生效中 > 队列里有在等的票 > 没有可开工的票。只读已有快照（limits、queue、running），
// 不新增存储、不碰控制器；queue.json 的 status 不是 fresh / stale（none / corrupt）时不算有在等的票
// （fail-closed 到「没有可开工的票」）。本模块不产任何文案，页面文案走隐藏 span（page.ts 的 INFRA）。
// The infra page's (#1113) execution-slot judgment: the slot count and the why-empty reason, computed
// server-side by pure functions into the snapshot's infra field while the page only draws the DOM (ADR 0018:
// judgment lives in pure functions, never in page.ts). The empty-slot reason is one line for the whole page,
// taken by priority: the controller being down > a limit in force > tickets waiting in the queue > no ticket
// ready to start. Only existing snapshots are read (limits, queue, running) — no new storage, the controller is
// never touched; a queue status other than fresh / stale (none / corrupt) means no waiting tickets is not
// claimed (fail-closed to "no ticket ready to start"). This module emits no copy; the page's copy rides the
// hidden spans (page.ts's INFRA).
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

/** 「运行环境」页的执行槽位视图：max 是格子数（数字时按 maxParallel 与在跑数取大，读不到为 null，页面只画在跑的格子并注明最大并行数未知）；reason 是空槽的共用原因。 / The infra page's execution-slots view: max is the slot count (the larger of maxParallel and the running count when numeric, null when unreadable — the page then draws only the running cells plus an unknown-max note); reason is the empty slots' shared why. */
export type InfraView = { max: number | null; reason: InfraSlotReason };

/** 快照折成执行槽位视图：maxParallel 只认 ≥ 1 的整数（项目配置错误时按未知处理，格子只画在跑的），数字时与在跑数取大（交付数暂时超过 maxParallel 时不丢格子）。 / Folds a snapshot into the execution-slots view: maxParallel only counts as an integer ≥ 1 (a broken project config reads as unknown, so only running cells draw), and when numeric takes the larger of it and the running count (a delivery temporarily above maxParallel must not lose a cell). */
export function infraView(input: {
  controller: ControllerState;
  limits: LimitRow[];
  queue: QueuePanel;
  maxParallel: number | null;
  running: RunningDelivery[];
}): InfraView {
  const running = Array.isArray(input.running) ? input.running : [];
  const mp = input.maxParallel;
  const max = typeof mp === "number" && Number.isInteger(mp) && mp >= 1 ? Math.max(mp, running.length) : null;
  return { max, reason: slotReason({ controller: input.controller, limits: input.limits, queue: input.queue }) };
}
