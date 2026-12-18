// 队列快照（#687，#681 的子票）：控制进程每轮调度后把每张候选票的状态和没开工的原因写进
// `.sandcastle/logs/queue.json`，给控制台（#688，ADR 0018）和以后的 `sandpipe todo` 读。此前这些原因只在
// plan() 的终端日志里，跑完就没了。每种 reason.kind 和 plan() 的一处跳过日志一一对应；快照里只有票号、
// 分支名和文件名，不放票正文或作者名，不需要脱敏。写法照 metrics.ts 的 writeMetrics：原子写、写失败只
// 警告、不挡调度；读回对缺失 / 坏 JSON / 字段不对一律按「没有」（fail-closed），未知 kind 的票整条丢、
// 不当作放行。`limit` 只在类型里保留，本票没有产出点（#907：预检失败轮）。
// The queue snapshot (#687, #681's sub-ticket): after each scheduling pass the control process writes every
// candidate ticket's state and why it didn't start into `.sandcastle/logs/queue.json`, for the console (#688,
// ADR 0018) and a future `sandpipe todo` to read. Until now those reasons only lived in plan()'s terminal logs,
// gone once the pass ends. Every reason.kind corresponds one-to-one with a skip log in plan(); the snapshot holds
// only issue numbers, branch names and file names — no ticket bodies or author names, so no redaction is needed.
// The writing follows metrics.ts's writeMetrics: atomic, failures only warn, scheduling never blocked; reading
// treats a missing file, broken JSON or mistyped fields all as "none" (fail-closed), dropping a ticket with an
// unknown kind entirely rather than passing it through. `limit` stays type-only with no producer in this ticket
// (#907: the preflight-failure pass).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./delivery-state.ts";
import { t } from "./term.ts";

/** 没开工的原因（按 kind 区分）：每一种 kind 都对应 plan() 里的一处跳过日志（#687 验收标准 1）。 / Why a ticket didn't start, discriminated by kind: every kind maps to one skip log in plan() (#687's acceptance criterion 1). */
export type QueueReason =
  | { kind: "blockers"; issues: string[] }
  | { kind: "untrusted" }
  | { kind: "missingBlockers"; issues: string[] }
  | { kind: "fileConflict"; owner: string; ownerKind: "review" | "running" | "picked"; file: string }
  | { kind: "closed" }
  | { kind: "targetBranch" }
  | { kind: "dependencyBranch"; blocker: string; mergedOn?: string; target: string }
  | { kind: "cancelledLocally" }
  | { kind: "noSlot" }
  | { kind: "limit" };

/** 快照里的一张票：scheduled 是本轮开工的，skipped 带 reason，running 是占着空位的（含 merging）。 / One ticket in the snapshot: scheduled started this pass, skipped carries a reason, running holds a slot (merging included). */
export type QueueTicket = { issue: string; state: "scheduled" | "skipped" | "running"; reason?: QueueReason };

/** 一份队列快照：at 是 ISO 时刻，tickets 按首次出现的顺序排列。 / One queue snapshot: at is an ISO instant, tickets ordered by first appearance. */
export type QueueSnapshot = { at: string; tickets: QueueTicket[] };

/** 快照文件路径（相对项目根）。 / The snapshot file path (relative to the project root). */
export const QUEUE_JSON = ".sandcastle/logs/queue.json";

/**
 * 一轮调度的记录器：plan() 各跳过分支往里记，done 在轮末收出整份快照（不写文件，plan 抛错时主循环会整轮
 * 退避重跑）。同一张票后记的覆盖先记的，输出按首次出现的顺序排列（Map 保序）。
 * One scheduling pass's recorder: plan()'s skip branches record into it and done collects the whole snapshot at the
 * end of the pass (no file writing — a throwing plan makes the main loop back off and rerun the pass). A later
 * record for the same ticket overwrites an earlier one; output keeps first-occurrence order (Maps preserve order).
 */
export type QueueRecorder = {
  schedule(issue: string): void;
  running(issue: string): void;
  skip(issue: string, reason: QueueReason): void;
  done(at: Date): QueueSnapshot;
};

/** 建一份空的记录器。 / Make an empty recorder. */
export const queueRecorder = (): QueueRecorder => {
  const tickets = new Map<string, QueueTicket>();
  const put = (issue: string, state: QueueTicket["state"], reason?: QueueReason): void => {
    tickets.set(issue, reason === undefined ? { issue, state } : { issue, state, reason });
  };
  return {
    schedule: (issue) => put(issue, "scheduled"),
    running: (issue) => put(issue, "running"),
    skip: (issue, reason) => put(issue, "skipped", reason),
    done: (at) => ({ at: at.toISOString(), tickets: [...tickets.values()] }),
  };
};

/**
 * 空位占满、没有调度的那一轮沿用上一轮的快照：running 集合里的票改成 running 并去掉 reason（原因已经不成立），
 * 其余原样，上一轮没有的 running 票补在末尾，at 更新。还没有上一轮时只写 running 的票。
 * For a slots-all-taken pass with no scheduling, carry the previous snapshot: tickets now in the running set turn
 * running with their reason dropped (it no longer holds), the rest stay as they were, running tickets missing from
 * the previous snapshot append at the end, and at updates. Without a previous snapshot only the running tickets go in.
 */
export const refreshRunning = (prev: QueueSnapshot | undefined, running: Iterable<string>, at: Date): QueueSnapshot => {
  const pending = new Set(running);
  const tickets: QueueTicket[] = [];
  if (prev !== undefined) {
    for (const old of prev.tickets) {
      if (pending.delete(old.issue)) tickets.push({ issue: old.issue, state: "running" });
      else tickets.push(old);
    }
  }
  for (const issue of pending) tickets.push({ issue, state: "running" });
  return { at: at.toISOString(), tickets };
};

/**
 * 原子写一份快照（照 writeMetrics 的写法）：写失败只警告、不抛、不挡调度。
 * Write one snapshot atomically (after writeMetrics): a failure only warns, never throws, scheduling never blocked.
 */
export function writeQueueSnapshot(root: string, snap: QueueSnapshot): void {
  try {
    writeJsonAtomic(join(root, QUEUE_JSON), snap);
  } catch (e) {
    console.warn(t(`  ⚠ 队列快照没写进 ${QUEUE_JSON}：`, `  ⚠ The queue snapshot wasn't written to ${QUEUE_JSON}: `) + String(e));
  }
}

const isStr = (v: unknown): v is string => typeof v === "string";
const fields = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);

/**
 * 校验并收一条 reason：字段不对或 kind 不认识都返回 undefined，调用方把整条票丢掉（fail-closed，不当放行）。
 * Validate and collect one reason: mistyped fields or an unknown kind both return undefined and the caller drops the
 * whole ticket (fail-closed, never a pass-through).
 */
function reasonOf(v: unknown): QueueReason | undefined {
  const r = fields(v);
  if (r === null) return undefined;
  switch (r.kind) {
    case "blockers":
    case "missingBlockers":
      return Array.isArray(r.issues) && r.issues.every(isStr) ? { kind: r.kind, issues: r.issues } : undefined;
    case "fileConflict":
      if (!isStr(r.owner) || !isStr(r.file)) return undefined;
      if (r.ownerKind !== "review" && r.ownerKind !== "running" && r.ownerKind !== "picked") return undefined;
      return { kind: "fileConflict", owner: r.owner, ownerKind: r.ownerKind, file: r.file };
    case "dependencyBranch":
      // mergedOn 可选（查询失败的那支不带）：缺省或字符串都收，其余类型整条丢。 / mergedOn is optional (the failed-lookup branch omits it): absent or a string passes, other types drop the ticket.
      if (r.mergedOn !== undefined && !isStr(r.mergedOn)) return undefined;
      if (!isStr(r.blocker) || !isStr(r.target)) return undefined;
      return r.mergedOn === undefined
        ? { kind: "dependencyBranch", blocker: r.blocker, target: r.target }
        : { kind: "dependencyBranch", blocker: r.blocker, mergedOn: r.mergedOn, target: r.target };
    case "untrusted":
    case "closed":
    case "targetBranch":
    case "cancelledLocally":
    case "noSlot":
    case "limit":
      return { kind: r.kind };
    default:
      return undefined;
  }
}

/**
 * 读回最近一份队列快照（控制台 #688、`sandpipe todo` 用）：文件缺失、坏 JSON 或顶层字段不对都返回 undefined，
 * 不抛；字段不对的票整条丢（未知 kind 同），其余照读。
 * Read back the latest queue snapshot (console #688 and `sandpipe todo`): a missing file, broken JSON or mistyped
 * top-level fields all return undefined, never a throw; a mistyped ticket drops entirely (unknown kind alike) while
 * the rest read as they are.
 */
export function readQueueSnapshot(root: string): QueueSnapshot | undefined {
  let text: string;
  try {
    text = readFileSync(join(root, QUEUE_JSON), "utf8");
  } catch {
    return undefined;
  }
  try {
    const s = fields(JSON.parse(text));
    if (s === null || !isStr(s.at) || !Array.isArray(s.tickets)) return undefined;
    const tickets: QueueTicket[] = [];
    for (const raw of s.tickets) {
      const x = fields(raw);
      if (x === null || !isStr(x.issue) || (x.state !== "scheduled" && x.state !== "skipped" && x.state !== "running")) continue;
      let reason: QueueReason | undefined;
      if (x.reason !== undefined) {
        reason = reasonOf(x.reason);
        if (reason === undefined) continue;
      }
      tickets.push(reason === undefined ? { issue: x.issue, state: x.state } : { issue: x.issue, state: x.state, reason });
    }
    return { at: s.at, tickets };
  } catch {
    return undefined;
  }
}
