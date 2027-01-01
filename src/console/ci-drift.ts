/**
 * 门槛与 CI 的近期一致性（#1412，#1406 场景收尾）：把最近 20 个流水线 PR 里「门槛过了、CI 却挂了」的条数现算成
 * { failed, total, warn }。门槛在沙箱里跑的是按依赖挑出来的测试，CI 跑的是全套——两边长期对不上，说明门槛漏了
 * CI 会挂的那部分，总览页据此提示跑 sandpipe doctor 核对。只提醒：不进合并关卡，也不触发修复循环（#1406 上人的决定）。
 * - 分子：merge 阶段或 rebase 阶段、带 checks 的留 PR 事件（events.jsonl；finishMerge 路径 #1411 起带失败的检查名，rebase
 *   补救路径 #1413 起带）。超时、main-broken / human-merge 挡下、冲突这些不是检查失败的留 PR 不带 checks，不计入分子也不计入分母。
 * - 分母：分子加控制器合并的 PR（merges.jsonl，每行一条、不去重，与趋势页「合并的 PR」同口径）。同一个 PR 先因检查
 *   失败留 PR、后来合并了，两份记录各算一条（分子 +1、分母 +2）：它确实「门槛过、CI 挂」过一次。
 * - 窗口：两份记录合起来按 at 倒序取最近 CI_DRIFT_WINDOW 条，不看绝对时间；at 解析不出的行丢掉。
 * - 去重：事件先按 issue + delivery 认同一次留 PR，取 at 最新的一条（同一交付重试多次会记多条；键里没有 phase，
 *   merge、rebase 两个阶段各记一条的也只算一条）；没有 delivery 的旧行（ADR 0013：照常读）按 issue + at 认，不把缺
 *   delivery 的行并成一条。
 * - warn：窗口不空、failed / total ≥ CI_DRIFT_RATIO 且 failed ≥ CI_DRIFT_MIN——样本只有一两条时比例再高也不提示。
 * 纯函数，只用调用方已经读出的数据（控制台每帧给 boardFor 读的那两份），不另读文件、不存状态（ADR 0018、ADR 0020）。
 * Recent gate-vs-CI agreement (#1412, closing #1406's scenario): computes, over the latest 20 pipeline PRs, how
 * many "passed the gate but failed CI" into { failed, total, warn }. The gate runs the tests picked by dependency
 * inside the sandbox while CI runs the whole suite — when the two keep disagreeing the gate is missing the part CI
 * fails on, and the overview says so and points at sandpipe doctor. A reminder only: never a merge gate, never a
 * repair loop (the owner's decision on #1406).
 * - Numerator: merge-phase or rebase-phase PR-left events carrying checks (events.jsonl; the finishMerge path
 *   since #1411, the rebase rescue path since #1413). A PR left by a timeout, a main-broken / human-merge hold or a
 *   conflict isn't a check failure, carries no checks, and counts toward neither the numerator nor the denominator.
 * - Denominator: the numerator plus the controller's merged PRs (merges.jsonl, one per row, never deduplicated —
 *   the same rule as the trends page's "merged PRs"). A PR left by a failed check and merged later counts once in
 *   each file (numerator +1, denominator +2): it really did pass the gate and fail CI once.
 * - Window: both files together, newest CI_DRIFT_WINDOW rows by at, regardless of absolute time; rows whose at
 *   doesn't parse are dropped.
 * - Dedup: events of one issue + delivery are one left PR, the row with the newest at kept (a retried delivery
 *   records several; the key has no phase, so one row in the merge phase and one in the rebase phase still count
 *   once); old rows without a delivery (ADR 0013: still read) go by issue + at, so rows lacking a delivery never
 *   fold into one.
 * - warn: a non-empty window with failed / total ≥ CI_DRIFT_RATIO and failed ≥ CI_DRIFT_MIN — with a sample of
 *   one or two, no ratio is high enough to warn.
 * A pure function over data the caller has already read (the two files the console reads per frame for boardFor);
 * it reads no file and stores nothing (ADR 0018, ADR 0020).
 */

import type { FailureEvent } from "../events.ts";
import type { MergeRecord } from "../metrics.ts";

/** 窗口大小：最近多少个流水线 PR。 / The window: how many of the latest pipeline PRs are looked at. */
export const CI_DRIFT_WINDOW = 20;
/** 提示的比例门槛：窗口里「门槛过、CI 挂」的占比达到它才提示。 / The ratio threshold: the share of "passed the gate but failed CI" in the window at which the page warns. */
export const CI_DRIFT_RATIO = 0.2;
/** 提示的最少条数：样本太少时比例再高也不提示。 / The minimum count: with too few rows no ratio is high enough to warn. */
export const CI_DRIFT_MIN = 2;

/** ciDrift 的结果：窗口里「门槛过、CI 挂」的条数、窗口条数、要不要提示。 / What ciDrift returns: the window's "passed the gate but failed CI" count, its size, and whether to warn. */
export type CiDrift = { failed: number; total: number; warn: boolean };

/** 窗口候选里的一行：解析出来的时刻和它是不是留 PR。 / One candidate row: its parsed instant and whether it is a left PR. */
type Row = { at: number; failed: boolean };

/**
 * at 解析成毫秒：不是字符串、或解析不出都是 NaN（调用方丢掉这一行，不猜）。 / at to milliseconds: a non-string or an
 * unparsable one is NaN (the caller drops the row rather than guessing).
 */
const stamp = (at: unknown): number => (typeof at === "string" ? Date.parse(at) : NaN);

/**
 * 统计最近 CI_DRIFT_WINDOW 个流水线 PR 里「门槛过、CI 挂」的条数与比例（口径见模块头注释）。merges 是控制器合并的 PR，
 * events 是全部失败事件——只有 merge 阶段或 rebase 阶段、带 checks 的那几条算留 PR。不改输入、不读盘、不往外抛。
 * Counts the "passed the gate but failed CI" PRs and their share among the latest CI_DRIFT_WINDOW pipeline PRs (the
 * rules sit in the header comment). merges are the controller's merged PRs, events every failure event — only the
 * merge- or rebase-phase ones carrying checks count as left PRs. Never mutates its inputs, reads the disk or throws.
 */
export function ciDrift(merges: MergeRecord[], events: FailureEvent[]): CiDrift {
  // 留 PR 事件先去重再进窗口：键是 issue + delivery（JSON 编成串，两段里带什么字符都不会撞键），键里没有 phase——merge
  // 阶段和 rebase 阶段（rebase 补救路径，#1413）各有一条时是同一次留 PR；没有 delivery 的按 issue + at 认。读端不校验
  // issue / delivery 的类型，不是字符串的按缺失算。
  // Left-PR events dedupe before entering the window: the key is issue + delivery (JSON-encoded, so no character in
  // either half can collide two keys) and holds no phase — one row in the merge phase and one in the rebase phase
  // (the rebase rescue path, #1413) are the same left PR; without a delivery it is issue + at. The read side never
  // checks issue / delivery types, so anything but a string counts as absent.
  const newest = new Map<string, number>();
  for (const ev of events) {
    if ((ev.phase !== "merge" && ev.phase !== "rebase") || !Array.isArray(ev.checks) || ev.checks.length === 0) continue;
    const ms = stamp(ev.at);
    const issue = typeof ev.issue === "string" ? ev.issue : "";
    const key = typeof ev.delivery === "string" && ev.delivery !== "" ? JSON.stringify([issue, ev.delivery]) : JSON.stringify([issue, "at", ev.at]);
    // 同一次留 PR 只留最新的时刻；at 解析不出的是 NaN，比什么都小，自然进不来。
    // One left PR keeps only its newest instant; an at that doesn't parse is NaN, smaller than everything, so it never gets in.
    if (ms > (newest.get(key) ?? -Infinity)) newest.set(key, ms);
  }
  const rows: Row[] = [];
  for (const m of merges) {
    const ms = stamp(m.at);
    if (Number.isFinite(ms)) rows.push({ at: ms, failed: false });
  }
  for (const ms of newest.values()) rows.push({ at: ms, failed: true });
  // 倒序后截到窗口：同毫秒的行按入列顺序（合并在前、留 PR 在后），截断边沿上取谁也是定的。
  // Newest first, then cut to the window: rows on the same millisecond keep their enqueue order (merges before left
  // PRs), so which side of the cut they land on is fixed too.
  rows.sort((a, b) => b.at - a.at);
  const window = rows.slice(0, CI_DRIFT_WINDOW);
  const failed = window.filter((r) => r.failed).length;
  const total = window.length;
  return { failed, total, warn: total > 0 && failed >= CI_DRIFT_MIN && failed / total >= CI_DRIFT_RATIO };
}
