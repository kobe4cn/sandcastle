// 控制台（sandpipe ui，ADR 0018）的快照：只读 run.lock 租约、判定控制进程在不在线。
// 不走 summarize（src/ops.ts）：它每次都要读 events.jsonl、交付当前状态和尝试历史，SSE 每 2 秒推一次太重。
// The console's (sandpipe ui, ADR 0018) snapshot: reads only the run.lock lease to tell whether the control process
// is up. Never goes through summarize (src/ops.ts): that one reads events.jsonl, the current delivery states and the
// attempt history on every call, too heavy for an SSE push every 2 seconds.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { leaseValid, readLease, sameMachine, type LeaseDeps } from "../lease.ts";
import { runLockPath } from "../lifecycle.ts";
import { runningDeliveries, type RunningDelivery } from "./run-panel.ts";
import { readLimitsPanel, readUsagePanel, type LimitRow, type UsageRow } from "./usage-panel.ts";
import { queuePanel, type QueuePanel } from "./queue-panel.ts";
import type { TodoState } from "./todo-panel.ts";

/** 控制进程状态：online（租约有效且同机）、offline（没有租约、解析不出或租约失效）、otherHost（租约有效但来自其他机器）。 / The controller's state: online (a valid lease on this machine), offline (no lease, unparseable, or an invalid one), otherHost (a valid lease from another machine). */
export type ControllerState = "online" | "offline" | "otherHost";

/** 一次快照：判定时刻、控制进程状态、读到的租约（没有或读不出为 null）、在跑的交付，加用量、限额和队列三张面板，以及待办面板的缓存（没建面板时不带 todo 键）；每个文本字段进页面之前还要过脱敏。 / One snapshot: when it was taken, the controller state, the lease read (null when missing or unreadable), the running deliveries, plus the usage, limits and queue panels and the to-do panel's cache (no todo key without a panel); every text field still goes through redaction before reaching the page. */
export type ConsoleSnapshot = {
  at: string;
  controller: ControllerState;
  lease: { pid: number; host: string; startedAt: string; heartbeatAt: string } | null;
  running: RunningDelivery[];
  /** 用量面板：今天和最近 7 个本地日，按档案 + 阶段汇总的 token（读不到为空）。 / The usage panel: today and the last 7 local days, tokens summed per profile + phase (empty when unreadable). */
  usage: { today: UsageRow[]; week: UsageRow[] };
  /** 限额面板：每个撞了限额的档案与恢复 / 记录时间（没有为空）。 / The limits panel: each profile that hit a limit with its reset / record times (empty when none). */
  limits: LimitRow[];
  /** 队列面板：每个候选议题的状态和没开工的原因（queue.json 读不到按 none / corrupt，不报错）。 / The queue panel: every candidate ticket's state and why it didn't start (a missing / corrupt queue.json comes back as none / corrupt, no error). */
  queue: QueuePanel;
  /** 项目配置的 maxParallel（控制台进程读不到项目配置时为 null，页面状态条显示 —）。 / The project's maxParallel (null when the console process can't read the project config; the page's status strip shows —). */
  maxParallel: number | null;
  todo?: TodoState;
};

/**
 * 读一次 run.lock 租约出快照（deps 注入探测与时刻，测试用）。判定照 ops.ts 的 summarize 口径：
 * 没有文件、解析不出或租约失效（同机 pid 死了 / 被复用）算 offline，有效且同机算 online，有效但不同机算 otherHost。
 * 在跑的交付由 run-panel 填（redact 透传给它，gateTail 每行在序列化前脱敏）。webBase 是队列面板拼 issue 链接用的
 * 平台地址前缀（server 启动时算一次），不传时队列行只有议题号。
 * Reads the run.lock lease once into a snapshot (deps injects the probes and the clock, for tests). The judgment
 * follows summarize's rules in ops.ts: a missing file, an unparseable one or an invalid lease (a dead or reused pid
 * on this machine) is offline, valid on this machine is online, valid from another machine is otherHost. The running
 * deliveries come from run-panel (redact passes through, so gateTail is redacted line by line before serialization).
 * webBase is the platform URL prefix the queue panel builds issue links with (computed once at server startup);
 * without it the queue rows show bare numbers. maxParallel is the project's configured parallelism, passed through
 * for the status strip's "running N / max" (null — the default — when the caller couldn't read the project config).
 */
export function consoleSnapshot(root: string, deps: LeaseDeps = {}, redact?: (s: string) => string, webBase?: string, maxParallel: number | null = null): ConsoleSnapshot {
  const localHost = deps.hostname?.() ?? hostname();
  const now = deps.now?.() ?? new Date();
  let lease: ReturnType<typeof readLease> = null;
  try {
    lease = readLease(readFileSync(runLockPath(root), "utf8"), localHost);
  } catch {
    // 文件不在或读不了：没有租约（离线）。 / Missing or unreadable file: no lease (offline).
  }
  const at = now.toISOString();
  // 用量和限额面板用同一个时刻，读不到按空表处理（usage-panel 内部兜错）。 / Both panels share this same moment; an unreadable one comes back as an empty table (usage-panel catches its own errors).
  const usage = readUsagePanel(root, now);
  const limits = readLimitsPanel(root, now);
  // 队列面板和 at 用同一个时刻；webBase 没解析出来时行里只有议题号（queue-panel 内部兜错）。 / The queue panel shares this same instant; without a resolved webBase the rows show bare numbers (queue-panel catches its own errors).
  const queue = queuePanel(root, now, webBase);
  // 租约读出来了就带回去（失效的也带，页面能看出是谁留下的旧锁）；machineId / procStart 不进页面。 / A parsed lease comes back even when invalid, so the page can tell whose stale lock it is; machineId / procStart never reach the page.
  const view = lease && { pid: lease.pid, host: lease.host, startedAt: lease.startedAt, heartbeatAt: lease.heartbeatAt };
  const running = runningDeliveries(root, redact);
  if (!lease || !leaseValid(lease, deps)) return { at, controller: "offline", lease: view ?? null, running, usage, limits, queue, maxParallel };
  return { at, controller: sameMachine(lease, deps) ? "online" : "otherHost", lease: view ?? null, running, usage, limits, queue, maxParallel };
}
