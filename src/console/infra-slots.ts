// 控制台「运行环境」页（#1113）的「执行槽位」判断：格子数、在跑数、等门槛的交付（#1155：交付状态是 gate
// 但门槛没在跑的，凭 gate 日志 mtime 推断——门槛队列只在控制器内存里）与空槽原因，服务端纯函数算好放进
// 快照的 infra 字段，页面只画 DOM（ADR 0018：判断逻辑抽纯函数、编排不进 page.ts）。空槽原因整页共用一条，
// 按优先级取：控制器不在线 > 限额生效中 > 队列里有在等的票 > 没有可开工的票。只读已有快照（limits、queue、
// running）与 gate 日志的 mtime，不新增存储、不碰控制器；queue.json 的 status 不是 fresh / stale
// （none / corrupt）时不算有在等的票（fail-closed 到「没有可开工的票」）。本模块不产任何文案，页面文案走
// 隐藏 span（page.ts 的 INFRA）。
// The infra page's (#1113) execution-slot judgment: the slot count, the busy count, the deliveries waiting for the
// gate (#1155: phase gate but no gate actually running, inferred from the gate log's mtime — the gate queue lives
// only in the controller's memory) and the why-empty reason, computed server-side by pure functions into the
// snapshot's infra field while the page only draws the DOM (ADR 0018: judgment lives in pure functions, never in
// page.ts). The empty-slot reason is one line for the whole page, taken by priority: the controller being down > a
// limit in force > tickets waiting in the queue > no ticket ready to start. Only existing snapshots (limits, queue,
// running) and gate logs' mtimes are read — no new storage, the controller is never touched; a queue status other
// than fresh / stale (none / corrupt) means no waiting tickets is not claimed (fail-closed to "no ticket ready to
// start"). This module emits no copy; the page's copy rides the hidden spans (page.ts's INFRA).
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

/** 「在写」的门槛日志新鲜度阈值（#1155，prep 的 sandcastle:decided 评论：门槛输出间隔通常远小于 10 分钟，心跳只打终端不写文件）：gate 日志的 mtime 距今超过这么久就算「等门槛」。 / How fresh a gate log must be to count as "being written" (#1155, prep's sandcastle:decided comment: gate output usually lands well inside 10 minutes and heartbeats hit the terminal only, never the file): a gate log's mtime older than this makes the delivery "waiting for the gate". */
export const GATE_FRESH_MS = 10 * 60_000;

/**
 * 等门槛的交付 ID（#1155）：交付状态是 gate、但门槛没在跑的。门槛队列只在控制器内存里（src/gate-queue.ts，
 * 不落盘），控制台只能凭 gate 日志 mtime 推断：phase 是 gate 且满足任一条即等门槛——没有可用日志（gateLogMs
 * 为 null / 非有限数）、开始时间缺失或解析不出、日志早于交付开始（上一次交付的旧日志）、日志超过
 * GATE_FRESH_MS 没写；新鲜日志多于一份时只算 mtime 最新的那个在跑（门槛一次只跑一个，docs/internal/
 * sandcastle.md）。全部读不到时按等门槛处理、不算进在跑（fail-closed）。非 gate 阶段不进集合。
 * The delivery ids waiting for the gate (#1155): phase gate but no gate actually running. The gate queue lives only
 * in the controller's memory (src/gate-queue.ts, never on disk), so the console infers it from the gate log's mtime:
 * a gate-phase delivery waits when any of these holds — no usable log (gateLogMs null / not finite), a missing or
 * unparseable start time, a log older than the delivery's start (the previous delivery's leftover), or a log silent
 * past GATE_FRESH_MS; with several fresh logs only the newest mtime counts as running (the gate runs one at a time,
 * docs/internal/sandcastle.md). Everything unreadable judges waiting and never counts as running (fail-closed).
 * Non-gate phases never join the set.
 */
export function gateWaiting(running: RunningDelivery[], nowMs: number): Set<string> {
  const list = Array.isArray(running) ? running : [];
  const waiting = new Set<string>();
  // 先按四条逐个判，新鲜候选收起来再选唯一在跑的那份（比较用 mtime，非有限数已被上面的判据筛掉）。
  // Judge each by the four rules first, collecting the fresh candidates, then pick the only running one (the
  // comparison rides mtime; non-finite ones were already screened out above).
  const fresh: { delivery: string; gateLogMs: number }[] = [];
  for (const r of list) {
    if (r === null || typeof r !== "object" || r.phase !== "gate") continue;
    const startedMs = r.startedAt === null ? NaN : Date.parse(r.startedAt);
    if (r.gateLogMs === null || !Number.isFinite(r.gateLogMs) || Number.isNaN(startedMs) || r.gateLogMs < startedMs || nowMs - r.gateLogMs > GATE_FRESH_MS) {
      waiting.add(r.delivery);
    } else {
      fresh.push({ delivery: r.delivery, gateLogMs: r.gateLogMs });
    }
  }
  if (fresh.length > 1) {
    // 门槛一次只跑一个：新鲜日志里只认 mtime 最新的那份，其余的也归进等门槛。 / The gate runs one at a time:
    // among the fresh logs only the newest mtime rules; the others join the waiting set too.
    let top = fresh[0];
    if (top === undefined) return waiting;
    for (const f of fresh) if (f.gateLogMs > top.gateLogMs) top = f;
    for (const f of fresh) if (f !== top) waiting.add(f.delivery);
  }
  return waiting;
}

/** 「运行环境」页的执行槽位视图（#1155 起口径照实）：max 是格子数（照 maxParallel，读不到为 null，页面只画在跑的格子并注明最大并行数未知）；busy 是在跑数（running 去掉等门槛的）；waiting 是等门槛的 delivery ID（格子单独画、不占实现槽位）；over 是在跑数超过 max（顶栏和槽位卡显式提示，不再取较大值掩盖）；reason 是空槽的共用原因。 / The infra page's execution-slots view (as-is since #1155): max is the slot count (maxParallel verbatim, null when unreadable — the page then draws only the running cells plus an unknown-max note); busy counts what actually runs (running minus the gate-waiting); waiting lists the gate-waiting delivery ids (drawn as their own cells, occupying no implementation slot); over flags busy above max (an explicit note on the strip and the slots card — no more hiding it under a larger max); reason is the empty slots' shared why. */
export type InfraView = { max: number | null; busy: number; waiting: string[]; over: boolean; reason: InfraSlotReason };

/** 快照折成执行槽位视图：maxParallel 只认 ≥ 1 的整数（项目配置错误时按未知处理，格子只画在跑的），照实给、不再与在跑数取大——在跑数超过上限时 over 为真、由页面显式提示，掩盖比超额本身更难查（#1155）。等门槛的交付不算进在跑（busy），也不占格子。 / Folds a snapshot into the execution-slots view: maxParallel only counts as an integer ≥ 1 (a broken project config reads as unknown, so only running cells draw) and shows verbatim — never the larger of it and the running count anymore; when busy exceeds it over turns true and the page says so explicitly, since masking an overshoot is harder to hunt down than the overshoot itself (#1155). Gate-waiting deliveries count into neither busy nor the cells. */
export function infraView(input: {
  controller: ControllerState;
  limits: LimitRow[];
  queue: QueuePanel;
  maxParallel: number | null;
  running: RunningDelivery[];
  nowMs: number;
}): InfraView {
  const running = Array.isArray(input.running) ? input.running : [];
  const mp = input.maxParallel;
  const max = typeof mp === "number" && Number.isInteger(mp) && mp >= 1 ? mp : null;
  // waiting 按running 的顺序带出去（页面按同一顺序画格子），busy 只数没在等门槛的。 / waiting rides running's
  // order (the page draws its cells in the same order), busy counts only those not waiting for the gate.
  const gate = gateWaiting(running, input.nowMs);
  const waiting = running.filter((r) => r !== null && typeof r === "object" && gate.has(r.delivery)).map((r) => r.delivery);
  const busy = running.length - waiting.length;
  return {
    max,
    busy,
    waiting,
    over: max !== null && busy > max,
    reason: slotReason({ controller: input.controller, limits: input.limits, queue: input.queue }),
  };
}
