// 控制台（sandpipe ui，ADR 0018）的快照：只读 run.lock 租约、判定控制进程在不在线。
// 不走 summarize（src/ops.ts）：它每次都要读 events.jsonl、交付当前状态和尝试历史，SSE 每 2 秒推一次太重。
// The console's (sandpipe ui, ADR 0018) snapshot: reads only the run.lock lease to tell whether the control process
// is up. Never goes through summarize (src/ops.ts): that one reads events.jsonl, the current delivery states and the
// attempt history on every call, too heavy for an SSE push every 2 seconds.
import { readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DELIVERIES_DIR, listCurrentDeliveries } from "../delivery-state.ts";
import { LESSON_RULE_MAX, LESSONS_MAX, readLessonsFile, readLessonsMd } from "../lessons.ts";
import { leaseValid, readLease, sameMachine, type Lease, type LeaseDeps } from "../lease.ts";
import { runLockPath } from "../lifecycle.ts";
import { levelOf, readNotifyState } from "../notify-policy.ts";
import { infraView, type InfraView } from "./infra-slots.ts";
import { clipText, sanitizeText } from "./redact.ts";
import { isStaleRecord, runningDeliveries, stripOwner, type RunningDelivery } from "./run-panel.ts";
import { readLimitsPanel, readUsagePanel, type LimitRow, type UsageRow } from "./usage-panel.ts";
import { FALLBACK_POLL_MS, queuePanel, type QueuePanel } from "./queue-panel.ts";
import type { TodoState } from "./todo-panel.ts";
import type { DepsState } from "./deps-panel.ts";

/** 控制进程状态：online（租约有效且同机）、offline（没有租约、解析不出或租约失效）、otherHost（租约有效但来自其他机器）。 / The controller's state: online (a valid lease on this machine), offline (no lease, unparseable, or an invalid one), otherHost (a valid lease from another machine). */
export type ControllerState = "online" | "offline" | "otherHost";

/**
 * 租约折成控制器三态（快照与工厂总览共用）：没有租约或租约失效 offline，有效且同机 online，有效但不同机 otherHost。
 * Folds a lease into the controller's three states (shared by the snapshot and the factory overview): no lease or an
 * invalid one is offline, valid on this machine online, valid from another machine otherHost.
 */
export function controllerState(lease: Lease | null, deps: LeaseDeps = {}): ControllerState {
  if (!lease || !leaseValid(lease, deps)) return "offline";
  if (sameMachine(lease, deps)) return "online";
  return "otherHost";
}

/** 快照里最近的一条需要动作级通知（#1016）：id 由 at、event、issue 拼出（recent 里没有独立 id 字段），text 是剥控制字符后脱敏、再按码点截断的 reason（sanitizeText → redact → clipText，#1088），只当纯文本渲染。 / One recent action-level notification in the snapshot (#1016): the id is assembled from at, event and issue (recent carries no separate id field), and text is the reason with control characters stripped, redacted, then clipped by code point (sanitizeText → redact → clipText, #1088) — rendered as plain text only. */
export type ConsoleAlert = {
  id: string;
  at: number;
  event: string;
  issue?: string;
  text: string;
};

/** 快照里的教训沉淀块（#1330）：pending 候选（页面采纳 / 驳回入口要画的数据）、已生效规则（含手写行，id 为 null）与 lessons.md 是否超过 LESSONS_MAX（只标记不拦采纳）；两份文件任一读不出结构（corrupt）或整个读不了（unreadable，权限等）时列表为空、error 标明原因，绝不抛异常——快照每 2 秒推一次，教训块不能把它拖挂。 / The snapshot's lesson block (#1330): pending candidates (what the page's adopt / reject entries render), the effective rules (hand-written lines included, id null) and whether lessons.md is over LESSONS_MAX (a flag, never an adopt blocker); with either file unreadable as a structure (corrupt) or unreadable outright (unreadable — permissions and the like) the lists come back empty with error naming the cause, and nothing ever throws — the snapshot pushes every 2 seconds and the lesson block must not drag it down. */
export type ConsoleLessons = {
  candidates: { id: string; text: string; issues: string[]; count: number }[];
  rules: { id: string | null; text: string }[];
  overLimit: boolean;
  error: null | "corrupt" | "unreadable";
};

/** 一次快照：判定时刻、控制进程状态、读到的租约（没有或读不出为 null）、在跑的交付、遗留的交付记录（#1138 加 #1161），加用量、限额和队列三张面板、运行环境页的执行槽位视图（#1113）、教训沉淀块（#1330），以及待办、依赖两块面板的缓存（没建面板时不带 todo / deps 键）；每个文本字段进页面之前还要过脱敏。 / One snapshot: when it was taken, the controller state, the lease read (null when missing or unreadable), the running deliveries, the leftover delivery records (#1138 plus #1161), plus the usage, limits and queue panels, the infra page's execution-slots view (#1113), the lesson block (#1330) and the to-do / deps panels' caches (no todo / deps key without a panel); every text field still goes through redaction before reaching the page. */
export type ConsoleSnapshot = {
  at: string;
  controller: ControllerState;
  lease: { pid: number; host: string; startedAt: string; heartbeatAt: string } | null;
  running: RunningDelivery[];
  /** 遗留的交付记录（isStaleRecord 判，#1138 加 #1161）：owner 记着已失效控制器的（restarted，#1161）和控制器不在线且开始时间超过 24 小时的（old，#1138）不再算在跑，单独带出去画「遗留 #n（控制器已重启）」/「上次记录 · 控制器不在线」；owner 都对得上且控制器在线时恒为空。 / Leftover delivery records (judged by isStaleRecord, #1138 plus #1161): an owner recorded under a defunct controller ("restarted", #1161) and the controller-down-past-24-hours ones ("old", #1138) no longer count as running; they ride along separately to draw as "leftover #n (controller restarted)" / "last record · controller offline". Always empty while the controller is up and every owner matches. */
  stale: RunningDelivery[];
  /** 用量面板：今天和最近 7 个本地日，按档案 + 阶段汇总的 token（读不到为空）。 / The usage panel: today and the last 7 local days, tokens summed per profile + phase (empty when unreadable). */
  usage: { today: UsageRow[]; week: UsageRow[] };
  /** 限额面板：每个撞了限额的档案与恢复 / 记录时间（没有为空）。 / The limits panel: each profile that hit a limit with its reset / record times (empty when none). */
  limits: LimitRow[];
  /** 队列面板：每个候选议题的状态和没开工的原因（queue.json 读不到按 none / corrupt，不报错）；行状态经交付记录交叉核对（#1182，running 但交付已收尾 / PR 已合并的改 ended——#1196 之一起比时间，记录 mtime 晚于该行 runningSince / 快照时刻才算）与依赖面板已开列表反推（#1184 之二，拉取成功且晚于快照时不在列表的 running 改 gone，文案「可能已关闭」），#1196 之二起有效心跳优先——运行状态卡判在跑的议题（running 里 isStaleRecord 通过的那份）两种派生态都不判，running 是核对后仍算在跑的行数。 / The queue panel: every candidate ticket's state and why it didn't start (a missing / corrupt queue.json comes back as none / corrupt, no error); row states pass the delivery-record cross-check (#1182, a running ticket whose delivery has wrapped up or whose PR has merged turns "ended" — time-compared since #1196's part one, the record mtime only counting when later than the row's runningSince / the snapshot instant) and the deps-panel open-list back-inference (#1184's part two — with a pull later than the snapshot, a running ticket absent from the list turns "gone", worded "possibly closed"), and since #1196's part two the live heartbeat wins — issues the running panel judges in progress (the set isStaleRecord passes inside running) earn neither derived state; running counts the rows still running after it. */
  queue: QueuePanel;
  /** 项目配置的 maxParallel（控制台进程读不到项目配置时为 null，页面状态条显示 —）。 / The project's maxParallel (null when the console process can't read the project config; the page's status strip shows —). */
  maxParallel: number | null;
  /** 运行环境页的执行槽位视图（#1113，infra-slots.ts 算好）：格子数、占槽位数、等 CI 的 delivery ID（#1155 评审决定，控制器写的 slotState 照读）、超额标记与空槽的共用原因，页面只画不判。 / The infra page's execution-slots view (#1113, computed by infra-slots.ts): the slot count, the slot-holding count, the CI-waiting delivery ids (#1155 review decision, the controller-written slotState read verbatim), the over-max flag and the empty slots' shared reason — the page draws, never judges. */
  infra: InfraView;
  /** 最近的需要动作级通知（#1016）：读不到 notify-state.json 时为空数组，页面据此弹浏览器通知。 / Recent action-level notifications (#1016): an empty array when notify-state.json is unreadable, and what the page pops browser notifications from. */
  alerts: ConsoleAlert[];
  /** 教训沉淀块（#1330）：pending 候选、已生效规则与超长标记，见 ConsoleLessons。 / The lesson block (#1330): pending candidates, effective rules and the over-limit flag, see ConsoleLessons. */
  lessons: ConsoleLessons;
  todo?: TodoState;
  /** 依赖面板的缓存（#1066，没建面板时不带 deps 键）：整图加每个父议题的子图，见 deps-panel.ts。 / The deps panel's cache (#1066, no deps key without a panel): the whole graph plus one subgraph per parent, see deps-panel.ts. */
  deps?: DepsState;
};

/**
 * 读一次 run.lock 租约出快照（deps 注入探测与时刻，测试用）。判定照 ops.ts 的 summarize 口径：
 * 没有文件、解析不出或租约失效（同机 pid 死了 / 被复用）算 offline，有效且同机算 online，有效但不同机算 otherHost。
 * 在跑的交付由 run-panel 填（redact 透传给它，gateTail 每行在序列化前脱敏）；owner 记着已失效控制器的记录
 * （restarted，#1161）与控制器不在线且超过 24 小时的记录（old，#1138）挪进 stale，不算在跑——topbar、议题页、
 * 执行槽位、依赖图读的都是 running，自动就不算。webBase 是队列面板拼 issue 链接用的
 * 平台地址前缀（server 启动时算一次），不传时队列行只有议题号。
 * Reads the run.lock lease once into a snapshot (deps injects the probes and the clock, for tests). The judgment
 * follows summarize's rules in ops.ts: a missing file, an unparseable one or an invalid lease (a dead or reused pid
 * on this machine) is offline, valid on this machine is online, valid from another machine is otherHost. The running
 * deliveries come from run-panel (redact passes through, so gateTail is redacted line by line before serialization);
 * records whose owner names a defunct controller ("restarted", #1161) and those over 24 hours old with the
 * controller down ("old", #1138) move into stale and stop counting as running — the status strip, issue page,
 * execution slots and deps graph all read running, so they drop out on their own. webBase is the platform URL
 * prefix the queue panel builds issue links with (computed once at server startup); without it the queue rows show
 * bare numbers — redact rides along into the queue panel, so row titles (#1109) are cleaned server-side like the
 * to-do titles. maxParallel is the project's configured parallelism, passed through for the status strip's
 * "running N / max" (null — the default — when the caller couldn't read the project config). pollIntervalMs is the
 * project's scheduling period: the queue snapshot counts as stale after two of it without an update (#1183), the
 * 20-minute fallback period (a 40-minute threshold) when null — the default. depsState is the deps panel's cache
 * (#1184's part two): with a successful pull fetched later than the queue snapshot, running tickets absent from its
 * open list turn "possibly closed" (gone) — the judgment lives in queue-panel, this is only the pass-through.
 */
export function consoleSnapshot(root: string, deps: LeaseDeps = {}, redact?: (s: string) => string, webBase?: string, maxParallel: number | null = null, pollIntervalMs: number | null = null, depsState?: DepsState): ConsoleSnapshot {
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
  // 租约读出来了就带回去（失效的也带，页面能看出是谁留下的旧锁）；machineId / procStart 不进页面。 / A parsed lease comes back even when invalid, so the page can tell whose stale lock it is; machineId / procStart never reach the page.
  const view = lease && { pid: lease.pid, host: lease.host, startedAt: lease.startedAt, heartbeatAt: lease.heartbeatAt };
  const alerts = recentAlerts(root, redact);
  // 教训沉淀块（#1330）：候选与规则两份文件在这里现读（lessonsView 内部兜错，读不出也不拖挂整份快照）。
  // / The lesson block (#1330): both files are read here, fresh each pass (lessonsView catches its own errors, so
  // an unreadable file never drags the whole snapshot down).
  const lessons = lessonsView(root, redact);
  const controller = controllerState(lease, deps);
  // 在跑与遗留分开（isStaleRecord，#1138 的 old 加 #1161 的 restarted）：owner 记着已失效控制器的与控制器不在线
  // 且超过 24 小时的记录不再算在跑；控制器在线（含其他机器上的有效租约）且 owner 对得上的记录照旧为准（收尾由
  // 控制器自己负责，#1137）。拆分挪在队列面板之前：以遗留交付为占用方的文件冲突行要按 stale 改文案（#1161）。
  // live 的进 running（顶栏、议题页、执行槽位、依赖图读的都是它），遗留的单独进 stale 给运行环境页画灰格子；
  // 服务端判定用的 owner 经 stripOwner 剥掉，原串不进快照 JSON。
  // / Running and leftover split (isStaleRecord, #1138's "old" plus #1161's "restarted"): a record whose owner
  // names a defunct controller, and one with the controller down past 24 hours, no longer counts as running; with
  // the controller up (a valid lease on another machine included) and the owner matching, the record still rules
  // (wrapping it up is the controller's own job, #1137). The split moves ahead of the queue panel: a file-conflict
  // row held by a leftover delivery needs stale to reword its copy (#1161). Live ones go into running (what the
  // status strip, issue page, execution slots and deps graph all read), leftover ones into stale for the infra
  // page's gray cells; the server-side owner is stripped by stripOwner, the raw string never enters the snapshot
  // JSON.
  const running: RunningDelivery[] = [];
  const stale: RunningDelivery[] = [];
  for (const r of runningDeliveries(root, redact)) {
    const reason = isStaleRecord(r, r.owner, lease, now.getTime(), deps);
    const view0 = stripOwner(r);
    if (reason === null) running.push(view0);
    else stale.push({ ...view0, staleReason: reason });
  }
  // 以遗留交付为占用方的文件冲突行改口（#1161）：不在跑的交付不叫「正在做的」。 / A file-conflict row held by a
  // leftover delivery rewords itself (#1161): a no-longer-running delivery isn't "in progress" any more.
  // 队列快照与交付记录交叉核对（#1182）：快照里 running 的议题对应交付已收尾（phase ended）或 PR 已合并时行改
  // ended、在跑数不含它。ended / merged 的记录本来就被 runningDeliveries 滤掉（running / stale 都没有），只能
  // 按 listCurrentDeliveries 再读一遍（不动 run-panel）；读不了目录返回空、坏文件整条跳过——读不到时自然判成
  // 「没结束」，照旧显示在跑（fail-closed，绝不把读不了当已结束）。fresh 与 stale 都核对：refreshRunning 每轮
  // 只刷 at、原样留上一轮的 running 行，fresh 快照里也有假在跑。
  // #1196 之一起带时间：map 的值是交付记录文件的 mtimeMs（saveDeliveryState 经 writeJsonAtomic 用 rename 写入，
  // mtime 就是写入时刻），queuePanel 拿它和该议题 running 行的 runningSince（缺失退回快照时刻）比、晚于才判已
  // 结束——收尾后又重新排上的议题旧收尾不再冤枉新的在跑行。stat 抛错（文件在读记录之后被挪走等）不放进去：
  // 读不到 mtime 照旧在跑（fail-closed）。
  // / The queue snapshot cross-checks the delivery records (#1182): a running ticket whose delivery has wrapped up
  // (phase ended) or whose PR has merged turns its row "ended" and drops out of the running count. ended / merged
  // records are already filtered out by runningDeliveries (neither running nor stale sees them), so
  // listCurrentDeliveries reads them again (run-panel untouched); an unreadable directory comes back empty and a
  // broken file is skipped whole — unreadable naturally judges "not ended" and the row keeps showing as running
  // (fail-closed, never reading trouble as ended). The cross-check runs for fresh and stale alike:
  // refreshRunning refreshes only at each pass and carries the previous snapshot's running rows over, so even a
  // fresh snapshot holds phantom running rows.
  // Time rides along since #1196's part one: the map's value is the delivery-record file's mtimeMs (written by
  // saveDeliveryState through writeJsonAtomic via rename, so the mtime is the write instant), which queuePanel
  // compares against the issue's running row's runningSince (falling back to the snapshot instant) and judges
  // ended only when later — a ticket re-scheduled after its wrap-up is no longer condemned by the old one. A
  // throwing stat (the file moved after the record was read and the like) stays out of the map: an unreadable
  // mtime keeps the row running (fail-closed).
  const endedIssues = new Map<string, number>();
  for (const d of listCurrentDeliveries(root)) {
    if (d.phase !== "ended" && d.pr?.state !== "merged") continue;
    try {
      endedIssues.set(d.issue, statSync(join(root, DELIVERIES_DIR, `${d.issue}.json`)).mtimeMs);
    } catch {
      // mtime 读不到：不放进去，行照旧显示在跑。 / An unreadable mtime stays out; the row keeps showing as running.
    }
  }
  // 过期阈值 = 2 个调度周期（#1183）：项目配置读不到（pollIntervalMs 为 null）按兜底周期（queue-panel 导出的
  // FALLBACK_POLL_MS，20 分钟，#1184 起不再各写一遍）算（阈值 40 分钟）。额度低时控制器把周期加倍（#870），
  // 阈值仍按配置的周期算，可能提前报过期——#1179 决定的口径。
  // / The staleness threshold = two poll intervals (#1183): with the project config unreadable (a null
  // pollIntervalMs) the fallback period (queue-panel's exported FALLBACK_POLL_MS, 20 minutes — not written
  // twice any more as of #1184) applies (a 40-minute threshold). With quota low the controller
  // doubles its period (#870) while the threshold stays on the configured one, possibly flagging stale early —
  // #1179's decided rule.
  // 有效心跳优先（#1196 之二）：running 是 isStaleRecord 返回 null 的那份（stale 的交付不算心跳），作为
  // liveIssues 传给 queuePanel——交付有有效心跳时（运行状态卡判它在跑），队列卡不标「可能已关闭」或「已结束」，
  // 心跳是更直接的证据、两个卡矛盾时以运行状态卡为准。
  // / The live heartbeat wins (#1196's part two): running is the set isStaleRecord passes with null (stale
  // deliveries are no heartbeat), passed to queuePanel as liveIssues — with a valid heartbeat (the running panel
  // judging it in progress) the queue card flags neither "possibly closed" nor "ended": the heartbeat is the more
  // direct evidence and the running panel rules when the two cards disagree.
  const queue = queuePanel(root, now, webBase, redact, new Set(stale.map((r) => r.issue)), endedIssues, 2 * (pollIntervalMs ?? FALLBACK_POLL_MS), depsState, new Set(running.map((r) => r.issue)));
  // 运行环境页（#1113）的执行槽位视图：格子数、占槽位数、等 CI 的交付（#1155 评审决定，占用照控制器写的
  // slotState 算）与空槽原因在快照里一次算好，页面只画（在跑只数 live，遗留不算占格）。 / The infra page's
  // (#1113) execution-slots view: the slot count, the slot-holding count, the CI-waiting deliveries (#1155's review
  // decision — occupancy follows the controller-written slotState) and the why-empty reason are computed once here,
  // the page only draws (running counts live ones only — leftover records occupy no slot).
  const infra = infraView({ controller, limits, queue, maxParallel, running });
  return { at, controller, lease: view ?? null, running, stale, usage, limits, queue, maxParallel, alerts, lessons, infra };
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

/** 快照里候选与规则各自的条数上限：候选文件与 lessons.md 都可能很长（观测上限 200、文件上限 1 MB），每 2 秒推一份快照不能把它们整份带上。 / Per-list caps in the snapshot: the candidates file and lessons.md can both grow long (200 observations, a 1 MB file), and a snapshot pushed every 2 seconds must not carry them whole. */
const LESSON_CANDIDATES_MAX = 20;
const LESSON_RULES_MAX = 50;

/**
 * 教训沉淀块（#1330）：pending 候选（只取 pending——adopted / rejected 不再出现在待处理列表）与已生效规则
 * （手写行 id 为 null）各截前若干条，每条文本照 recentAlerts 的固定顺序清洗（sanitizeText → redact →
 * clipText 到 LESSON_RULE_MAX——采纳时已洗过一遍，这里防的是手写行与旧候选），候选的议题号也算文本、同样清洗
 * 并截前 10 个；overLimit 拿 lessons.md 原文的码点数和 LESSONS_MAX 比（#1329 的注入就是这个口径，超过只在
 * 页面上提示，不拦采纳）。readLessonsFile / readLessonsMd 会抛（权限等），整个包 try/catch：结构坏回
 * corrupt、读不了回 unreadable，两种都给空列表——快照不因教训块挂掉。
 * The lesson block (#1330): pending candidates only (adopted / rejected never show up in the to-handle list) and
 * the effective rules (hand-written lines carry id null), each list capped; every text goes through recentAlerts'
 * fixed order (sanitizeText → redact → clipText to LESSON_RULE_MAX — adopt time already cleaned it, this guards
 * hand-written lines and older candidates), and a candidate's issue numbers count as text too, cleaned the same way
 * and capped at 10; overLimit compares lessons.md's raw code-point count against LESSONS_MAX (#1329's injection is
 * measured the same way — over it only flags a hint on the page, never blocking adoption). readLessonsFile /
 * readLessonsMd throw on real read trouble (permissions and the like), so the whole thing sits in a try/catch: a
 * broken structure answers corrupt, an unreadable file unreadable, both with empty lists — the snapshot never dies
 * because of the lesson block.
 */
const lessonsView = (root: string, redact?: (s: string) => string): ConsoleLessons => {
  const clean = (s: string): string => clipText(redact ? redact(sanitizeText(s)) : sanitizeText(s), LESSON_RULE_MAX);
  try {
    const file = readLessonsFile(root);
    const md = readLessonsMd(root);
    if (file === "corrupt" || md === "corrupt") {
      return { candidates: [], rules: [], overLimit: false, error: "corrupt" };
    }
    return {
      candidates: (file?.candidates ?? []).filter((c) => c.status === "pending").slice(0, LESSON_CANDIDATES_MAX)
        .map((c) => ({ id: c.id, text: clean(c.text), issues: c.issues.slice(0, 10).map(clean), count: c.count })),
      rules: (md?.rules ?? []).slice(0, LESSON_RULES_MAX).map((r) => ({ id: r.id, text: clean(r.text) })),
      overLimit: (md?.chars ?? 0) > LESSONS_MAX,
      error: null,
    };
  } catch {
    return { candidates: [], rules: [], overLimit: false, error: "unreadable" };
  }
};
