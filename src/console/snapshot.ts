// 控制台（sandpipe ui，ADR 0018）的快照：只读 run.lock 租约、判定控制进程在不在线。
// 不走 summarize（src/ops.ts）：它每次都要读 events.jsonl、交付当前状态和尝试历史，SSE 每 2 秒推一次太重。
// The console's (sandpipe ui, ADR 0018) snapshot: reads only the run.lock lease to tell whether the control process
// is up. Never goes through summarize (src/ops.ts): that one reads events.jsonl, the current delivery states and the
// attempt history on every call, too heavy for an SSE push every 2 seconds.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { leaseValid, readLease, sameMachine, type LeaseDeps } from "../lease.ts";
import { runLockPath } from "../lifecycle.ts";
import { levelOf, readNotifyState } from "../notify-policy.ts";
import { infraView, type InfraView } from "./infra-slots.ts";
import { clipText, sanitizeText } from "./redact.ts";
import { isStaleRecord, runningDeliveries, type RunningDelivery } from "./run-panel.ts";
import { readLimitsPanel, readUsagePanel, type LimitRow, type UsageRow } from "./usage-panel.ts";
import { queuePanel, type QueuePanel } from "./queue-panel.ts";
import type { TodoState } from "./todo-panel.ts";
import type { DepsState } from "./deps-panel.ts";

/** 控制进程状态：online（租约有效且同机）、offline（没有租约、解析不出或租约失效）、otherHost（租约有效但来自其他机器）。 / The controller's state: online (a valid lease on this machine), offline (no lease, unparseable, or an invalid one), otherHost (a valid lease from another machine). */
export type ControllerState = "online" | "offline" | "otherHost";

/** 快照里最近的一条需要动作级通知（#1016）：id 由 at、event、issue 拼出（recent 里没有独立 id 字段），text 是剥控制字符后脱敏、再按码点截断的 reason（sanitizeText → redact → clipText，#1088），只当纯文本渲染。 / One recent action-level notification in the snapshot (#1016): the id is assembled from at, event and issue (recent carries no separate id field), and text is the reason with control characters stripped, redacted, then clipped by code point (sanitizeText → redact → clipText, #1088) — rendered as plain text only. */
export type ConsoleAlert = {
  id: string;
  at: number;
  event: string;
  issue?: string;
  text: string;
};

/** 一次快照：判定时刻、控制进程状态、读到的租约（没有或读不出为 null）、在跑的交付、遗留的交付记录（#1138），加用量、限额和队列三张面板、运行环境页的执行槽位视图（#1113），以及待办、依赖两块面板的缓存（没建面板时不带 todo / deps 键）；每个文本字段进页面之前还要过脱敏。 / One snapshot: when it was taken, the controller state, the lease read (null when missing or unreadable), the running deliveries, the leftover delivery records (#1138), plus the usage, limits and queue panels, the infra page's execution-slots view (#1113) and the to-do / deps panels' caches (no todo / deps key without a panel); every text field still goes through redaction before reaching the page. */
export type ConsoleSnapshot = {
  at: string;
  controller: ControllerState;
  lease: { pid: number; host: string; startedAt: string; heartbeatAt: string } | null;
  running: RunningDelivery[];
  /** 遗留的交付记录（#1138，isStaleRecord 判）：控制器不在线且开始时间超过 24 小时的不再算在跑，单独带出去画「上次记录 · 控制器不在线」；控制器在线时恒为空。 / Leftover delivery records (#1138, judged by isStaleRecord): the controller down and the start time past 24 hours no longer count as running; they ride along separately to draw as "last record · controller offline". Always empty while the controller is up. */
  stale: RunningDelivery[];
  /** 用量面板：今天和最近 7 个本地日，按档案 + 阶段汇总的 token（读不到为空）。 / The usage panel: today and the last 7 local days, tokens summed per profile + phase (empty when unreadable). */
  usage: { today: UsageRow[]; week: UsageRow[] };
  /** 限额面板：每个撞了限额的档案与恢复 / 记录时间（没有为空）。 / The limits panel: each profile that hit a limit with its reset / record times (empty when none). */
  limits: LimitRow[];
  /** 队列面板：每个候选议题的状态和没开工的原因（queue.json 读不到按 none / corrupt，不报错）。 / The queue panel: every candidate ticket's state and why it didn't start (a missing / corrupt queue.json comes back as none / corrupt, no error). */
  queue: QueuePanel;
  /** 项目配置的 maxParallel（控制台进程读不到项目配置时为 null，页面状态条显示 —）。 / The project's maxParallel (null when the console process can't read the project config; the page's status strip shows —). */
  maxParallel: number | null;
  /** 运行环境页的执行槽位视图（#1113，infra-slots.ts 算好）：格子数、占槽位数、等 CI 的 delivery ID（#1155 评审决定，控制器写的 slotState 照读）、超额标记与空槽的共用原因，页面只画不判。 / The infra page's execution-slots view (#1113, computed by infra-slots.ts): the slot count, the slot-holding count, the CI-waiting delivery ids (#1155 review decision, the controller-written slotState read verbatim), the over-max flag and the empty slots' shared reason — the page draws, never judges. */
  infra: InfraView;
  /** 最近的需要动作级通知（#1016）：读不到 notify-state.json 时为空数组，页面据此弹浏览器通知。 / Recent action-level notifications (#1016): an empty array when notify-state.json is unreadable, and what the page pops browser notifications from. */
  alerts: ConsoleAlert[];
  todo?: TodoState;
  /** 依赖面板的缓存（#1066，没建面板时不带 deps 键）：整图加每个父议题的子图，见 deps-panel.ts。 / The deps panel's cache (#1066, no deps key without a panel): the whole graph plus one subgraph per parent, see deps-panel.ts. */
  deps?: DepsState;
};

/**
 * 读一次 run.lock 租约出快照（deps 注入探测与时刻，测试用）。判定照 ops.ts 的 summarize 口径：
 * 没有文件、解析不出或租约失效（同机 pid 死了 / 被复用）算 offline，有效且同机算 online，有效但不同机算 otherHost。
 * 在跑的交付由 run-panel 填（redact 透传给它，gateTail 每行在序列化前脱敏）；控制器不在线且超过 24 小时的
 * 记录挪进 stale（#1138），不算在跑。webBase 是队列面板拼 issue 链接用的
 * 平台地址前缀（server 启动时算一次），不传时队列行只有议题号。
 * Reads the run.lock lease once into a snapshot (deps injects the probes and the clock, for tests). The judgment
 * follows summarize's rules in ops.ts: a missing file, an unparseable one or an invalid lease (a dead or reused pid
 * on this machine) is offline, valid on this machine is online, valid from another machine is otherHost. The running
 * deliveries come from run-panel (redact passes through, so gateTail is redacted line by line before serialization);
 * records over 24 hours old with the controller down move into stale (#1138) and stop counting as running.
 * webBase is the platform URL prefix the queue panel builds issue links with (computed once at server startup);
 * without it the queue rows show bare numbers — redact rides along into the queue panel, so row titles (#1109) are
 * cleaned server-side like the to-do titles. maxParallel is the project's configured parallelism, passed through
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
  // 队列面板和 at 用同一个时刻；webBase 没解析出来时行里只有议题号（queue-panel 内部兜错）。redact 透传给
  // 它：行标题（#1109）在服务端组装 payload 时就按 sanitizeText → redact → clipText 清洗，和待办标题一路。
  // / The queue panel shares this same instant; without a resolved webBase the rows show bare numbers (queue-panel
  // catches its own errors). redact passes through: row titles (#1109) are cleaned through sanitizeText → redact →
  // clipText while the payload is assembled server-side, one path with the to-do titles.
  const queue = queuePanel(root, now, webBase, redact);
  // 租约读出来了就带回去（失效的也带，页面能看出是谁留下的旧锁）；machineId / procStart 不进页面。 / A parsed lease comes back even when invalid, so the page can tell whose stale lock it is; machineId / procStart never reach the page.
  const view = lease && { pid: lease.pid, host: lease.host, startedAt: lease.startedAt, heartbeatAt: lease.heartbeatAt };
  const alerts = recentAlerts(root, redact);
  const controller: ControllerState = !lease || !leaseValid(lease, deps) ? "offline" : sameMachine(lease, deps) ? "online" : "otherHost";
  // 在跑与遗留分开（#1138，isStaleRecord）：控制器不在线且开始时间超过 24 小时的记录不再算在跑；其他机器上的
  // 有效租约（otherHost）算在线、记录照旧为准（收尾由控制器自己负责，#1137）。live 的进 running（状态条、议题页、
  // 执行槽位、依赖图读的都是它），遗留的单独进 stale 给运行环境页画灰格子。
  // / Running and leftover split (#1138, isStaleRecord): a record with the controller down and a start time past 24
  // hours no longer counts as running; a valid lease on another machine (otherHost) counts as up and the record
  // still rules (wrapping it up is the controller's own job, #1137). Live ones go into running (what the status
  // strip, issue page, execution slots and deps graph all read), leftover ones into stale for the infra page's gray
  // cells.
  const running: RunningDelivery[] = [];
  const stale: RunningDelivery[] = [];
  const leaseOk = controller !== "offline";
  for (const r of runningDeliveries(root, redact)) {
    if (isStaleRecord(r, now.getTime(), leaseOk)) stale.push(r);
    else running.push(r);
  }
  // 运行环境页（#1113）的执行槽位视图：格子数、占槽位数、等 CI 的交付（#1155 评审决定，占用照控制器写的
  // slotState 算）与空槽原因在快照里一次算好，页面只画（在跑只数 live，遗留不算占格）。 / The infra page's
  // (#1113) execution-slots view: the slot count, the slot-holding count, the CI-waiting deliveries (#1155's review
  // decision — occupancy follows the controller-written slotState) and the why-empty reason are computed once here,
  // the page only draws (running counts live ones only — leftover records occupy no slot).
  const infra = infraView({ controller, limits, queue, maxParallel, running });
  return { at, controller, lease: view ?? null, running, stale, usage, limits, queue, maxParallel, alerts, infra };
}

/**
 * 最近的需要动作级通知（#1016，ADR 0020）：从 notify-state.json 的 recent（新的在前，已脱敏）里滤出 action 级、
 * 取前 10 条；文件缺失或坏 JSON 时 recent 为空（readNotifyState 兜错）。text 按 sanitizeText → redact → clipText
 * 清洗（#1088，照 todo-panel 的固定顺序）：reason 写盘时已脱敏，但落盘前没剥控制字符——先剥（`\n` 保留）再脱敏
 * 才幂等（秘密中间夹控制字符或双向控制符时按原值匹配认不出来），最后按码点截 200。
 * Recent action-level notifications (#1016, ADR 0020): filter notify-state.json's recent (newest first, already
 * redacted) down to the action level and take the first 10; a missing or broken file leaves recent empty
 * (readNotifyState catches its own errors). text goes through sanitizeText → redact → clipText (#1088, the
 * todo-panel fixed order): the reason was redacted when written but never stripped of control characters —
 * stripping first (\n kept) keeps the second redact idempotent (a secret with control or bidi characters inside
 * never matches on the raw value), and the clip by code point at 200 comes last.
 */
const recentAlerts = (root: string, redact?: (s: string) => string): ConsoleAlert[] =>
  readNotifyState(root)
    .recent.filter((r) => levelOf(r.event) === "action")
    .slice(0, 10)
    .map((r) => ({
      id: `${r.at}:${r.event}:${r.issue ?? ""}`,
      at: r.at,
      event: r.event,
      ...(r.issue === undefined ? {} : { issue: r.issue }),
      text: clipText(redact ? redact(sanitizeText(r.reason)) : sanitizeText(r.reason), 200),
    }));
