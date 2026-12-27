// 指标文件导出（#395，#374 子议题 2）：控制进程每轮调度后往 `.sandcastle/logs/metrics.json` 写一份结构化指标，
// 同时写一份内容相同、Prometheus 文本格式的 `metrics.prom`（给 node_exporter 的 textfile collector 读，
// #374 代拍板评论第 1 条的选项 C：不开 HTTP 端点、不加配置项）。汇总逻辑是纯函数 `collectMetrics`，只读本地文件，
// 下一个子议题的 `sandpipe status` 直接用它。指标是派生视图、不是真相源（ADR 0009）：缺文件、坏行一律按「没有」、
// 不抛错；写失败只警告、不挡调度。本地此前没有「合并了」的记录，所以合并成功时往 `merges.jsonl` 追加一行，
// `merged24h` 从这里数（队列只有控制进程知道，由它经 extra.queued 写进指标）。
// Metrics-file export (#395, #374's sub-ticket 2): after each scheduling pass the control process writes one structured
// metrics document to `.sandcastle/logs/metrics.json` plus a same-content Prometheus-text-format `metrics.prom` (for
// node_exporter's textfile collector — option C of #374's decided comment 1: no HTTP endpoint, no new config). The
// aggregation is the pure function `collectMetrics`, reading local files only, which the next sub-ticket's
// `sandpipe status` reuses directly. Metrics are a derived view, never the source of truth (ADR 0009): missing files and
// broken lines all count as "none" with no throw, and write failures only warn, never blocking scheduling. There was no
// local record of "it merged", so a successful merge appends one line to `merges.jsonl` that `merged24h` counts (the
// queue is known only to the control process, which passes it in through extra.queued).
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { daySpend } from "./budget.ts";
import { DELIVERIES_DIR, listCurrentDeliveries, writeJsonAtomic, type DeliveryState } from "./delivery-state.ts";
import { deliveryAgeMs, EVENTS_FILE, FAILURE_CLASSES, readEvents, readLinesCapped, type FailureClass } from "./events.ts";
import type { ForgeQuota } from "./forge.ts";
import { ownerStale, type Lease, type LeaseDeps } from "./lease.ts";
import type { UsageRecord } from "./models.ts";
import { t } from "./term.ts";

/** 合并记录日志，在 .sandcastle/logs/ 下（追加写、不轮转，同 events.jsonl）。 / The merge-record log, under .sandcastle/logs/ (append-only, never rotated, like events.jsonl). */
export const MERGES_FILE = ".sandcastle/logs/merges.jsonl";
/** 指标文件（JSON 那份）。 / The metrics file (the JSON one). */
export const METRICS_JSON = ".sandcastle/logs/metrics.json";
/** 指标文件（Prometheus 文本格式那份，给 node_exporter 的 textfile collector）。 / The metrics file (the Prometheus text one, for node_exporter's textfile collector). */
export const METRICS_PROM = ".sandcastle/logs/metrics.prom";
/** usage.jsonl：只在这里逐行读，不走 models.ts 的 readAllUsage（它会把 @ai-hero/sandcastle 拉进只读的指标模块）。 / usage.jsonl: read line by line here, not via models.ts's readAllUsage (which would pull @ai-hero/sandcastle into the read-only metrics module). */
const USAGE_LOG = ".sandcastle/logs/usage.jsonl";
/** 24 小时窗口（毫秒）：merged24h / stuck / failuresByClass / avgTicketMs 都看它。 / The 24-hour window (ms): merged24h / stuck / failuresByClass / avgTicketMs all look through it. */
const DAY_MS = 86_400_000;

/** 合并成功的一行：议题号、PR、时间。 / One successful merge: the issue, the PR, the time. */
export type MergeRecord = { issue: string; pr: string; at: string };

/** 一份指标快照（#395）。 / One metrics snapshot (#395). */
export type Metrics = {
  /** 这份快照的时刻（ISO）。 / The snapshot's moment (ISO). */
  at: string;
  /** 在跑的交付：议题号和当前阶段（deliveries/ 里 phase 不是 ended、也没落在已落地兜底里的，见 collectMetrics）。 / Deliveries running: issue and current phase (those under deliveries/ whose phase isn't ended and isn't caught by the landed fallback — see collectMetrics). */
  running: { issue: string; phase: string }[];
  /** 遗留交付（#1160，#1154 之二）：调用方传了租约时，owner 不是当前租约持有者的在跑交付单独列在这里、不进 running（ADR 0014：拿到 run.lock 后一个目录只有一个控制器）；一张都没有、或调用方没传租约时整个键不写，老快照也没有。 / Stale deliveries (#1160, #1154's part 2): when the caller passes a lease, running deliveries whose owner isn't the current lease holder are listed here and left out of running (ADR 0014: one controller per directory while run.lock is held); the whole key is omitted when there is none — and when the caller passed no lease — absent in older snapshots too. */
  stale?: { issue: string; phase: string }[];
  /** 队列：带 picked / prepped 标签、本轮没在跑也没开工的候选议题，由控制进程经 extra 传入。 / The queue: picked / prepped-labelled candidates neither running nor started this pass, passed in by the control process through extra. */
  queued: string[];
  /** 最近 24 小时合并的议题数（merges.jsonl）。 / Tickets merged in the last 24 hours (merges.jsonl). */
  merged24h: number;
  /** 最近 24 小时 events 里 notify 为 stuck 的条数。 / Events of the last 24 hours whose notify is stuck. */
  stuck: number;
  /** 最近 24 小时的失败按类别计数（只列出现过的类别）。 / The last 24 hours' failures counted by class (only classes that occurred). */
  failuresByClass: Partial<Record<FailureClass, number>>;
  /** 最近 24 小时结束的交付的平均耗时（状态文件 mtime 减交付 ID 里的时间）；一张都没有时不带。 / The average duration of deliveries ended in the last 24 hours (state-file mtime minus the delivery id's encoded start); absent when there is none. */
  avgTicketMs?: number;
  /** 当天已用的 token（daySpend 的口径）。 / Tokens already spent today (daySpend's counting). */
  tokensToday: number;
  /** 快照时刻 forge 的 API 额度（Forge.rateLimit 的返回；取不到时缺省，老快照也没有，#869）。 / The forge's API quotas at snapshot time (Forge.rateLimit's return; absent when unreadable, and in older snapshots, #869). */
  quota?: ForgeQuota[];
};

const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const fields = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);

/** 时刻在窗口内（>= 24 小时前；解析不了的时刻按不在）。 / Whether a moment sits in the window (>= 24 hours ago; an unparseable moment counts as out). */
function inWindow(at: string, cutoffMs: number): boolean {
  const ms = Date.parse(at);
  return Number.isFinite(ms) && ms >= cutoffMs;
}

/**
 * merges.jsonl 的一行：对象、issue / pr / at 都是字符串才算（外部输入先校验再用）。 / One merges.jsonl line: an
 * object with string issue / pr / at (validate external input before use).
 */
function isMergeRecord(v: unknown): v is MergeRecord {
  const s = fields(v);
  return s !== null && isStr(s.issue) && isStr(s.pr) && isStr(s.at);
}

/**
 * 读全部合并记录：逐行 JSON.parse，坏行、缺字段的行跳过，文件不在（或读不了）返回空数组（按「没有」）。
 * 不传 `maxBytes` 时整读、行为不变（collectMetrics 等老调用方）；控制台趋势（#1033）传 `MAX_BYTES`，
 * 超过时只读末尾整行、丢首行半行（readLinesCapped）——merges.jsonl 只追加，最新的在尾部，超限不能把
 * 它们当「没有」丢掉。
 * Read every merge record: JSON.parse line by line, skipping broken and field-less lines; a missing (or unreadable)
 * file gives an empty array (counts as "none"). Without `maxBytes` it reads the whole file as before (collectMetrics
 * and the other older callers); the console trends (#1033) pass `MAX_BYTES` — over the cap only the tail's whole
 * lines are read with the first half line dropped (readLinesCapped): merges.jsonl is append-only with the newest
 * at the tail, and hitting the cap must not throw those away as "none".
 */
export function readMerges(root: string, maxBytes?: number): MergeRecord[] {
  let lines: string[];
  try {
    lines = maxBytes === undefined ? readFileSync(join(root, MERGES_FILE), "utf8").split("\n") : readLinesCapped(join(root, MERGES_FILE), maxBytes);
  } catch {
    return [];
  }
  const out: MergeRecord[] = [];
  for (const line of lines) {
    const s = line.trim();
    if (s === "") continue;
    try {
      const v: unknown = JSON.parse(s);
      if (isMergeRecord(v)) out.push(v);
    } catch {
      // 坏行跳过：合并记录是观测数据，丢一行不影响别的。 / Skip a broken line: merge records are observational data and one loss doesn't affect the rest.
    }
  }
  return out;
}

/**
 * 一行 usage 折成 recordTokens 认的记录：at 必须是字符串（否则整行跳过，见 readUsage），四个 token 数和 models
 * 各项不是有限数字按 0，issue / phase 等与折算无关的字段补空值——daySpend 只看 at 和 token 字段。
 * Fold one usage line into what recordTokens accepts: at must be a string (otherwise the whole line is skipped, see
 * readUsage), the four token numbers and each models entry default to 0 when not finite, and fields irrelevant to the
 * counting (issue / phase etc.) pad to empty — daySpend looks only at at and the token fields.
 */
function usageOf(at: string, f: Record<string, unknown>): UsageRecord {
  const num = (v: unknown): number => (isNum(v) ? v : 0);
  const models = Array.isArray(f.models)
    ? f.models
        .map((m) => fields(m))
        .filter((m): m is Record<string, unknown> => m !== null)
        .map((m) => ({ model: isStr(m.model) ? m.model : "", input: num(m.input), cacheCreation: num(m.cacheCreation), cacheRead: num(m.cacheRead), output: num(m.output) }))
    : undefined;
  return {
    at,
    issue: "",
    phase: "prep",
    run: "",
    profile: "",
    model: "",
    sessions: 0,
    input: num(f.input),
    cacheCreation: num(f.cacheCreation),
    cacheRead: num(f.cacheRead),
    output: num(f.output),
    peak: 0,
    models,
  };
}

/**
 * 逐行读 usage.jsonl（#395 的 watch out）：不用 models.ts 的 readAllUsage——它会把 `@ai-hero/sandcastle` 拉进
 * metrics.ts（ops.ts 的只读约定也过不了）。坏行、at 不是字符串的行跳过；文件不在返回空数组。
 * Read usage.jsonl line by line (#395's watch out): not models.ts's readAllUsage — that would pull
 * `@ai-hero/sandcastle` into metrics.ts (and break ops.ts's read-only convention). Broken lines and ones whose at
 * isn't a string are skipped; a missing file gives an empty array.
 */
function readUsage(root: string): UsageRecord[] {
  let text: string;
  try {
    text = readFileSync(join(root, USAGE_LOG), "utf8");
  } catch {
    return [];
  }
  const out: UsageRecord[] = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try {
      const f = fields(JSON.parse(s));
      if (f !== null && isStr(f.at)) out.push(usageOf(f.at, f));
    } catch {
      // 坏行跳过：指标是派生视图，丢一行不影响别的。 / Skip a broken line: metrics are a derived view and one loss doesn't affect the rest.
    }
  }
  return out;
}

/**
 * 汇总指标（纯函数，只读本地文件，#395）：交付状态（running、avgTicketMs）、events.jsonl（stuck、
 * failuresByClass，最近 24 小时）、merges.jsonl（merged24h）、usage.jsonl（tokensToday，daySpend 的当天口径）。
 * 队列只有控制进程知道，由 extra.queued 传入；forge 的 API 额度同样由调用方读过传入（extra.quota，#869）。
 * 缺文件、坏行都按「没有」处理，不抛错（ADR 0009：指标是派生视图）。
 * ended 的交付不进 running；它的结束时刻取状态文件的 mtime（最后一次写盘就是写 ended 的那次），耗时用
 * deliveryAgeMs 从交付 ID 尾部的时间戳推，解析不了的交付不进平均值。
 * Aggregate the metrics (a pure function reading local files only, #395): delivery states (running, avgTicketMs),
 * events.jsonl (stuck, failuresByClass, the last 24 hours), merges.jsonl (merged24h) and usage.jsonl (tokensToday,
 * daySpend's same-day counting). The queue is known only to the control process and arrives as extra.queued; the
 * forge's API quotas likewise arrive pre-read by the caller (extra.quota, #869). Missing
 * files and broken lines all count as "none", never a throw (ADR 0009: metrics are a derived view). An ended delivery
 * leaves running; its end time is the state file's mtime (the last write is the one that recorded ended), and its
 * duration comes from deliveryAgeMs reading the delivery id's tail timestamp — deliveries that don't parse stay out
 * of the average. Fallback (#854): a delivery whose phase isn't ended but whose PR has merged (the state's pr.state,
 * or a merges.jsonl record for this ticket no earlier than this delivery's start) leaves running too — after #851
 * fixed the normal path, this only guards other paths that miss the write.
 * Stale split (#1160, #1154's part 2): with extra.lease, a running delivery whose resource.owner isn't the current
 * lease holder is a leftover from the previous controller — it leaves running and is listed in stale instead (ADR
 * 0014: one controller per directory while run.lock is held), and the same ticket leaves queued (one place per
 * ticket; stale wins per #1160's decided comment). Without extra.lease the split never runs: the controller's own
 * snapshot pass has no lease and no reliable current holder, so everything stays exactly as before.
 */
export function collectMetrics(
  root: string,
  now: Date,
  extra?: { queued?: string[]; quota?: ForgeQuota[]; lease?: { lease: Lease | null; deps?: LeaseDeps } },
): Metrics {
  const cutoff = now.getTime() - DAY_MS;
  const current = listCurrentDeliveries(root);
  const merges = readMerges(root);
  // 兜底（#854）：phase 停在非 ended 但交付其实已落地的，不算在跑——状态里 PR 已写 merged，或 merges.jsonl 里有
  // 这个议题、不早于本次开工的合并记录。merges.jsonl 只追加不轮转，议题重开后旧记录还在，只比议题号会把重开的交付
  // 误藏掉，所以比时刻；老格式交付 ID 推不出开工时刻时退化为「有任意一条就排除」（宁可少报 running）。
  // 正常路径不靠这里：#851 起落地后本地状态会补写成 ended。
  // Fallback (#854): a delivery stuck at a non-ended phase that has actually landed doesn't count as running — the
  // state's PR reads merged, or merges.jsonl holds a merge record for this ticket no earlier than this delivery's
  // start. merges.jsonl is append-only and never rotated, so old records survive a ticket's reopen and comparing
  // issue numbers alone would hide the reopened delivery — compare times instead; when the delivery id is an old
  // format with no derivable start, degrade to "any record excludes" (under-report running rather than over-report).
  // The normal path never leans on this: since #851 landing patches the local state to ended.
  const landed = (d: DeliveryState): boolean => {
    if (d.pr?.state === "merged") return true;
    // deliveryAgeMs = now - 开工（≥0），倒推开工时刻；解析不出（老格式）按 undefined。 / deliveryAgeMs = now - start (>= 0), so start is derived backwards; undefined when it doesn't parse (an old format).
    const age = deliveryAgeMs(d.delivery, now.getTime());
    const startedAt = age === undefined ? undefined : now.getTime() - age;
    return merges.some((r) => r.issue === d.issue && (startedAt === undefined || Date.parse(r.at) >= startedAt));
  };
  // 遗留拆分（#1160，#1154 之二）：调用方带租约进来时，在跑交付里 owner 不是当前租约持有者的（含没有 resource
  // 字段、认不出持有者的老记录，#1159 同一口径）是上一任控制器留下的，不进 running、单独列进 stale；owner 就是
  // 当前持有者的照旧算在跑。没带租约的调用方（控制器写快照那条路，拿不到可靠的当前持有者）不做拆分、不猜。
  // queued 同一议题只出现一处：进了 stale 的从 queued 去掉（遗留优先，#1160 拍板评论第 1 条）。
  // Stale split (#1160, #1154's part 2): when the caller passes a lease, running deliveries whose resource.owner
  // isn't the current lease holder (including old records without a resource field, same rule as #1159) were left by
  // the previous controller — out of running, listed separately in stale; an owner that IS the current holder still
  // counts as running. Callers without a lease (the controller's snapshot pass, which has no reliable current holder)
  // never split and never guess. queued keeps one place per ticket: tickets in stale leave queued (stale wins,
  // #1160's decided comment 1).
  const extraLease = extra?.lease;
  const isStale = (d: DeliveryState): boolean =>
    extraLease !== undefined && ownerStale(d.resource?.owner, extraLease.lease, extraLease.deps);
  const running: { issue: string; phase: string }[] = [];
  const stale: { issue: string; phase: string }[] = [];
  for (const d of current) {
    if (d.phase === "ended" || landed(d)) continue;
    (isStale(d) ? stale : running).push({ issue: d.issue, phase: d.phase });
  }
  const staleIds = new Set(stale.map((x) => x.issue));
  const ages: number[] = [];
  for (const d of current) {
    if (d.phase !== "ended") continue;
    let endedAt: number;
    try {
      endedAt = statSync(join(root, DELIVERIES_DIR, `${d.issue}.json`)).mtimeMs;
    } catch {
      continue;
    }
    if (endedAt < cutoff) continue;
    const age = deliveryAgeMs(d.delivery, endedAt);
    if (age !== undefined) ages.push(age);
  }
  const failuresByClass: Partial<Record<FailureClass, number>> = {};
  let stuck = 0;
  for (const e of readEvents(root)) {
    if (!inWindow(e.at, cutoff)) continue;
    failuresByClass[e.class] = (failuresByClass[e.class] ?? 0) + 1;
    if (e.notify === "stuck") stuck++;
  }
  return {
    at: now.toISOString(),
    running,
    // 空时整个键不写（undefined），JSON.stringify 落盘的快照回到老格式。 / The key is omitted when empty (undefined), so the written snapshot falls back to the old shape.
    stale: stale.length > 0 ? stale : undefined,
    queued: (extra?.queued ?? []).filter((q) => !staleIds.has(q)),
    merged24h: merges.filter((r) => inWindow(r.at, cutoff)).length,
    stuck,
    failuresByClass,
    avgTicketMs: ages.length > 0 ? Math.round(ages.reduce((a, b) => a + b, 0) / ages.length) : undefined,
    tokensToday: daySpend(readUsage(root), now),
    // undefined 时 JSON.stringify 不写这个键，快照回到老格式。 / JSON.stringify omits the key when undefined, so the snapshot falls back to the old shape.
    quota: extra?.quota,
  };
}

/** 标签值转义（Prometheus 文本格式：反斜杠、引号、换行）。 / Escape a label value (Prometheus text format: backslash, quote, newline). */
const label = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/**
 * 指标的 Prometheus 文本格式（纯函数，#374 代拍板评论第 1 条）：`sandpipe_` 前缀、计数 gauge；在跑和队列逐个议题一行
 * （带 issue / phase 标签），按类别的失败带 class 标签、按 FAILURE_CLASSES 的固定顺序排；avgTicketMs 没有时整行不
 * 出（textfile collector 里缺一条序列不是错误）；quota 非空时末尾追加 remaining / limit / reset_seconds 三组、
 * 带 resource 标签（#869），空数组同缺省。末行带换行。
 * The metrics as Prometheus text format (a pure function, #374's decided comment 1): a `sandpipe_` prefix, counting
 * gauges; one line per running or queued ticket (with issue / phase labels); per-class failures carry a class label
 * ordered by FAILURE_CLASSES' fixed order; with no avgTicketMs that line is absent entirely (a missing series is no
 * error to the textfile collector); with a non-empty quota three more groups — remaining / limit / reset_seconds
 * with a resource label — are appended (#869), and an empty array counts as absent. The last line ends with a newline.
 */
export function promText(m: Metrics): string {
  const lines: string[] = [];
  lines.push("# TYPE sandpipe_running gauge");
  for (const r of m.running) lines.push(`sandpipe_running{issue="${label(r.issue)}",phase="${label(r.phase)}"} 1`);
  lines.push("# TYPE sandpipe_queued gauge");
  for (const q of m.queued) lines.push(`sandpipe_queued{issue="${label(q)}"} 1`);
  lines.push("# TYPE sandpipe_merged_24h gauge", `sandpipe_merged_24h ${m.merged24h}`);
  lines.push("# TYPE sandpipe_stuck_24h gauge", `sandpipe_stuck_24h ${m.stuck}`);
  lines.push("# TYPE sandpipe_failures_24h gauge");
  for (const c of FAILURE_CLASSES) {
    const n = m.failuresByClass[c];
    if (n !== undefined) lines.push(`sandpipe_failures_24h{class="${c}"} ${n}`);
  }
  if (m.avgTicketMs !== undefined) lines.push("# TYPE sandpipe_avg_ticket_ms gauge", `sandpipe_avg_ticket_ms ${m.avgTicketMs}`);
  lines.push("# TYPE sandpipe_tokens_today gauge", `sandpipe_tokens_today ${m.tokensToday}`);
  // quota 非空时追加三组（remaining / limit / reset_seconds），每组先 HELP + TYPE 再逐资源一行；reset 原样 Unix 秒（#869）。
  // With a non-empty quota append three groups (remaining / limit / reset_seconds), each HELP + TYPE then one line per resource; reset stays Unix seconds (#869).
  if (m.quota !== undefined && m.quota.length > 0) {
    lines.push("# HELP sandpipe_forge_quota_remaining forge API 剩余额度（Unix 秒的重置时刻见 reset_seconds） / Remaining forge API quota (reset time in Unix seconds under reset_seconds)");
    lines.push("# TYPE sandpipe_forge_quota_remaining gauge");
    for (const q of m.quota) lines.push(`sandpipe_forge_quota_remaining{resource="${label(q.resource)}"} ${q.remaining}`);
    lines.push("# HELP sandpipe_forge_quota_limit forge API 额度上限 / The forge API's quota limit");
    lines.push("# TYPE sandpipe_forge_quota_limit gauge");
    for (const q of m.quota) lines.push(`sandpipe_forge_quota_limit{resource="${label(q.resource)}"} ${q.limit}`);
    lines.push("# HELP sandpipe_forge_quota_reset_seconds forge API 额度重置时刻（Unix 秒） / When each forge API quota resets (Unix seconds)");
    lines.push("# TYPE sandpipe_forge_quota_reset_seconds gauge");
    for (const q of m.quota) lines.push(`sandpipe_forge_quota_reset_seconds{resource="${label(q.resource)}"} ${q.reset}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 写指标文件（#395）：metrics.json 走 writeJsonAtomic（原子），metrics.prom 写同样内容；写不进只警告、不挡运行。
 * Write the metrics files (#395): metrics.json through writeJsonAtomic (atomic) and metrics.prom with the same
 * content; a write failure only warns and never blocks the run.
 */
export function writeMetrics(root: string, m: Metrics): void {
  try {
    writeJsonAtomic(join(root, METRICS_JSON), m);
    writeFileSync(join(root, METRICS_PROM), promText(m));
  } catch (e) {
    console.warn(t(`  ⚠ 指标没写进 ${METRICS_JSON} / ${METRICS_PROM}：`, `  ⚠ The metrics weren't written to ${METRICS_JSON} / ${METRICS_PROM}: `) + String(e));
  }
}

/**
 * 合并成功时往 merges.jsonl 追加一行（议题号、PR、时间；写法照 events.ts 的 appendEvent）：只追加、不轮转，
 * 写不进只警告、不挡合并。
 * On a successful merge append one line to merges.jsonl (issue, PR, time; written after events.ts's appendEvent):
 * append-only, never rotated; a write failure only warns and never blocks the merge.
 */
export function appendMerge(root: string, rec: { issue: string; pr: string; at: string }): void {
  try {
    const file = join(root, MERGES_FILE);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(rec)}\n`);
  } catch (e) {
    console.warn(t(`  ⚠ 合并记录没写进 ${MERGES_FILE}：`, `  ⚠ The merge record wasn't written to ${MERGES_FILE}: `) + String(e));
  }
}

/**
 * 读回最近一份指标快照（给下一个子议题的 status 读队列）：文件缺失、JSON 损坏、字段不对都返回 undefined，不抛。
 * Read back the latest metrics snapshot (for the next sub-ticket's status to read the queue): a missing file, broken
 * JSON or mistyped fields all return undefined, never a throw.
 */
export function readMetricsSnapshot(root: string): Metrics | undefined {
  let text: string;
  try {
    text = readFileSync(join(root, METRICS_JSON), "utf8");
  } catch {
    return undefined;
  }
  try {
    const s = fields(JSON.parse(text));
    if (s === null || !isStr(s.at)) return undefined;
    if (!Array.isArray(s.running) || !s.running.every((r) => {
      const x = fields(r);
      return x !== null && isStr(x.issue) && isStr(x.phase);
    })) return undefined;
    if (!Array.isArray(s.queued) || !s.queued.every((q) => isStr(q))) return undefined;
    if (!isNum(s.merged24h) || !isNum(s.stuck) || !isNum(s.tokensToday)) return undefined;
    const byClass = fields(s.failuresByClass);
    if (byClass === null || !Object.values(byClass).every((n) => isNum(n))) return undefined;
    if (s.avgTicketMs !== undefined && !isNum(s.avgTicketMs)) return undefined;
    // quota 单独校验（#869，ADR 0013：新字段可选、读不回按「没有」）：缺省或格式不对时当作没有（undefined），
    // 不让整份快照作废。 / quota is validated on its own (#869, ADR 0013: new fields are optional and unreadable means
    // "none"): absent or mistyped it counts as none (undefined), never invalidating the whole snapshot.
    let quota: ForgeQuota[] | undefined;
    if (s.quota !== undefined && Array.isArray(s.quota) && s.quota.every((q) => {
      const x = fields(q);
      return x !== null && isStr(x.resource) && isNum(x.remaining) && isNum(x.limit) && isNum(x.reset);
    })) quota = s.quota as ForgeQuota[];
    return { at: s.at, running: s.running, queued: s.queued, merged24h: s.merged24h, stuck: s.stuck, failuresByClass: byClass as Partial<Record<FailureClass, number>>, avgTicketMs: s.avgTicketMs as number | undefined, tokensToday: s.tokensToday, quota };
  } catch {
    return undefined;
  }
}
