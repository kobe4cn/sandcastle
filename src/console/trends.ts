/**
 * 趋势聚合（#1033，#973 拆出）：请求到来时把本地运行记录（merges.jsonl、events.jsonl、交付历史、
 * console-actions.jsonl、reverts.jsonl）现算成 5 张指标卡、每日折线和按周的失败原因。纯函数 `trendsFor` 可测，
 * `readTrendsInput` 只读盘不改任何状态；不新增存储、不进每 2 秒的 SSE line()（ADR 0020「可视化不保存
 * 状态」），页面入口由 #1034 接上。口径沿用 #973 的代拍板评论：
 * - 合并的 PR：窗口内 merges.jsonl 的条数（同一议题重开后再合并，每条都按一次合并算）。
 * - 中位周期：合并的 at 减去该议题在这次合并之前、上一次合并之后（没有上一次合并就不限）最早一次交付
 *   的开工时刻（交付 ID 尾部 UTC 时间戳，开工须严格早于合并），取不到的跳过；没有可算的就是 null
 *   （页面显示「—」）。
 * - 首次过门槛率：分母是窗口内合并的议题（按议题去重），分子是其中合并那次交付（该议题窗口内最后一次
 *   合并之前最近的交付）没有携带 gate 失败事件的议题；交付按 delivery id 去重——同一交付重试多次
 *   （历史里每次尝试一行）只算一次；议题的合并交付取不到时按不通过算（fail-closed，取不到不算它过）。
 * - 人工介入（按议题去重，#1156）：窗口内 notify 为 stuck 或 leftForHuman、且不满足 isAwaitingHuman 的失败
 *   事件的议题（prAwaitingMerge、land 留 PR、merge 阶段 policy 的按规等人合并都不算——#1210 起介入与失败
 *   同口径，#1185 只排除了 land；rebase / 合并阶段真留给人救的才计），加上 console-actions 里
 *   action === "decide" && ok === true 行的 target，按议题去重取个数（同一议题只算一次；没有 issue / target
 *   的行不计）。
 * - 回滚率（#1320）：分母是窗口内控制器合并的 PR（merges.jsonl 条数，同「合并的 PR」口径），分子是其中
 *   后来在默认分支被 revert 的——PR 号在 reverts.jsonl 里（比较前都去 #）且 revert 时间不早于合并时间；
 *   窗内零合并是 null（页面显示「—」），越低越好。spark 按天给当天合并中被回滚的比例，当天没合并是 null。
 *   已知缺口：reverts.jsonl 只扫最近 100 天（reverts.ts 的扫描窗口），90 天档的前窗（90–180 天前）里的
 *   revert 可能没记录，prev 会偏低——注明即可，不为此扩扫描窗口。
 * - 环比方向看好坏不看涨跌：合并的 PR 和首次过门槛率越高越好，中位周期、人工介入和回滚率越低越好；
 *   better 为 null 是 value 或 prev 取不到，或者两窗相等。前一窗口里没有任何合并、非等人类失败事件、
 *   介入事件或 decide 行（没有可比数据）时，五张卡的 prev 都置 null（页面写「无前期数据」、不比方向，
 *   #1156）；前窗有活动但某指标为 0 仍按数字比较。页面上箭头跟涨跌、颜色跟 better（#1112）。
 * - 窗口是 [now - days×24h, now]，两端都算在内；前一窗口紧接在它前面、长度相同（右端不与当前窗口重叠）。
 * - 每日折线：按本地日期从 now 往回数恰好 days 个点（窗口起点可能比最早的点早半天，指标卡与折线
 *   因此不必逐点相等）；合并的 PR 一条，失败事件数一条（虚线由 #1034 画；等人类事件不计，#1156）。
 * - 失败分类按优先级：带 profile 的算限额；class 是 transient 的算断连；phase 是 gate 的算门槛；
 *   phase 是 review / re-review 的算审查；其余算其他。等人类事件（notify 是 prAwaitingMerge，或 notify 是
 *   leftForHuman 且 phase 是 land 或 class 是 policy；判定是与时间线共用的 timeline.ts isAwaitingHuman，
 *   #1187）不是失败，不进每日失败数与失败原因（#1156）；同一 leaveForHuman 出口里 rebase / merge 阶段的非 policy 失败（rebase 补救失败、CI 失败、合并失败）照旧计入、
 *   归进现有分类（#1156 评审）。
 *   按周汇总，周从本地时间的周一开始，窗口覆盖到的每周都占一行（空周补 0，图上才对得齐）；窗口没盖满
 *   7 天的首周与末周标 partial（#1034 在页面注明）。
 * The trends aggregation (#1033, split out of #973): when a request arrives, local run records (merges.jsonl,
 * events.jsonl, the delivery history, console-actions.jsonl, reverts.jsonl) are computed fresh into five metric
 * cards, the daily polyline and the weekly failure causes. The pure `trendsFor` is testable; `readTrendsInput` only
 * reads the disk and never mutates state; no new storage, never inside the SSE line() every 2 seconds (ADR 0020
 * "visualization stores no state"); the page wires in via #1034. The rules follow #973's decided comment:
 * - Merged PRs: the merges.jsonl rows inside the window (a reopened issue re-merging counts again, each row once).
 * - Median cycle: the merge's at minus that issue's earliest delivery start (the delivery id's trailing UTC stamp)
 *   after the previous merge and before this one (no previous merge, no lower bound; the start must still sit
 *   strictly before the merge); uncomputable ones are skipped; with none computable it is null (the page shows "—").
 * - First-pass rate: the denominator is the issues merged in the window (deduplicated by issue), the numerator the
 *   ones whose merging delivery (the nearest delivery before that issue's last merge in the window) carries no
 *   gate-phase failure event; deliveries dedupe by delivery id — one delivery retried many times (one history row
 *   per attempt) counts once; an issue whose merging delivery is unknown counts as failing (fail-closed, unknown
 *   never counts as passed).
 * - Human interventions (deduplicated by issue, #1156): the issues of failure events in the window with notify
 *   stuck or leftForHuman that do not satisfy isAwaitingHuman (prAwaitingMerge, a PR left at landing and a routine
 *   merge-phase policy wait never count — since #1210 the rule matches failures, and #1185 only excluded land;
 *   only rebase / merge rows really stranded on a human count), plus the target of console-actions rows with
 *   action === "decide" && ok === true, deduplicated by issue into a count (each issue once; rows without an
 *   issue / target don't count).
 * - The revert rate (#1320): the denominator is the controller's PRs merged in the window (merges.jsonl rows, the
 *   same rule as "merged PRs"), the numerator those later reverted on the default branch — the PR appears in
 *   reverts.jsonl (both sides stripped of # before comparing) with a revert time no earlier than the merge; zero
 *   in-window merges reads null (the page shows "—"), lower is better. The spark gives each day's share of that
 *   day's merges later reverted, null on a day without merges. Known gap: reverts.jsonl only covers the last 100
 *   days (reverts.ts's scan window), so a revert in the 90-day card's previous window (90–180 days back) may be
 *   unrecorded and prev reads low — noted here rather than widening the scan.
 * - The period-over-period direction reads good/bad, not up/down: merged PRs and the first-pass rate are better
 *   higher, the median cycle, interventions and the revert rate better lower; better is null when value or prev is
 *   unavailable, or the two windows are equal. When the previous window holds no merge, no non-awaiting failure
 *   event, no intervention event and no decide row (nothing comparable), all five cards' prev reads null (the page
 *   writes "no prior data" and skips the direction, #1156); with prior activity but a 0 metric the numbers still
 *   compare. On the page the arrow follows up/down and the color follows better (#1112).
 * - The window is [now - days×24h, now] with both ends included; the previous window sits right before it, the
 *   same length (its right edge doesn't overlap the current one).
 * - The daily polyline: exactly days points as local dates counting back from now (the window's start may sit
 *   half a day before the earliest point, so the cards and the polyline need not agree point for point); one line
 *   for merged PRs, one for failure events (the dashed one is #1034's to draw; awaiting-a-human events don't
 *   count, #1156).
 * - Failure classification by priority: one carrying a profile counts as a limit; class transient counts as
 *   transient; phase gate counts as the gate; phase review / re-review counts as review; everything else counts
 *   as other. Awaiting-a-human events (notify prAwaitingMerge, or notify leftForHuman with phase land or class
 *   policy; judged by timeline.ts's isAwaitingHuman, shared with the timeline, #1187) are not failures and stay
 *   out of the daily failure counts and the failure causes (#1156); a non-policy rebase / merge failure through
 *   the same leaveForHuman exit (a failed rebase rescue, CI failure, merge failure) still counts, under the
 *   existing causes (#1156 review).
 *   Aggregated by week, weeks starting Monday local time, every week the window covers takes a row
 *   (empty weeks pad 0 so the chart lines up); the edge weeks the window doesn't cover fully are marked partial
 *   (noted on the page by #1034).
 */

import { join } from "node:path";
import { listDeliveryHistory, type DeliveryState } from "../delivery-state.ts";
import { MAX_BYTES, readEvents, type FailureEvent } from "../events.ts";
import { MERGES_FILE, readMerges, type MergeRecord } from "../metrics.ts";
import { readReverts, revertRate, type RevertRecord } from "../reverts.ts";
import { ACTION_LOG_FILE } from "./actions.ts";
import { deliveryStartMs, isAwaitingHuman, parseIso, readJsonl } from "./timeline.ts";

/** 一天（毫秒）。 / One day in milliseconds. */
const DAY_MS = 86_400_000;

/** 指标卡的键，cards 数组按这个顺序排（页面照它画）。 / A metric card's key; the cards array follows this order (the page draws in it). */
export type TrendCardKey = "merged" | "cycle" | "firstPass" | "interventions" | "revert";
const CARD_KEYS: TrendCardKey[] = ["merged", "cycle", "firstPass", "interventions", "revert"];

/** 一张指标卡：value 为 null 页面显示「—」（没有合并时的中位周期、首次过门槛率、回滚率）；prev 是前一窗口同口径的值；better 是环比方向看好坏的结果；spark 是按天迷你走势，与本组 daily 的日期一一对应——合并数与介入数是计数恒有值（没有就是 0），中位周期、首次过门槛率与回滚率当天没有样本时是 null（#1034 画线遇 null 断开不画）。value 的单位：merged 是个数、cycle 是毫秒、firstPass / revert 是 0–1 的比率、interventions 是个数（页面 #1034 负责格式化）。 / One metric card: value null renders "—" on the page (median cycle, first-pass rate and revert rate with no merges); prev is the previous window's value by the same rule; better is the period-over-period direction read as good/bad; spark is the per-day mini trend matching this group's daily dates one to one — merged and interventions are counts and always carry a number (0 when none), while the median cycle, first-pass rate and revert rate read null on a day without samples (#1034 breaks the line at null). value's unit: merged a count, cycle in ms, firstPass / revert a 0–1 ratio, interventions a count (the page, #1034, formats them). */
export type TrendCard = {
  key: TrendCardKey;
  value: number | null;
  prev: number | null;
  better: boolean | null;
  spark: (number | null)[];
};

/** 每日折线的一个点（date 是本地日期 YYYY-MM-DD，从 now 往回补满 days 个）。 / One daily point (date is a local YYYY-MM-DD; always days of them counting back from now). */
export type TrendDay = { date: string; merged: number; failures: number };

/** 失败原因的五类（固定顺序 门槛 / 审查 / 限额 / 断连 / 其他）。 / The five failure causes (fixed order: gate / review / limit / transient / other). */
type FailureKey = "gate" | "review" | "limit" | "transient" | "other";

/** 一周的失败原因（week 是那周周一的本地日期 YYYY-MM-DD；窗口没盖满整周——首周或末周只被窗口盖到一部分——时 partial 为 true，#1034 在页面注明）。 / One week's failure causes (week is that week's Monday, a local YYYY-MM-DD; partial reads true when the window doesn't cover the whole week — an edge week only partly inside it — noted on the page by #1034). */
export type TrendWeek = { week: string; gate: number; review: number; limit: number; transient: number; other: number; partial: boolean };

/** 一份趋势快照。 / One trends snapshot. */
export type Trends = {
  days: 7 | 30 | 90;
  cards: TrendCard[];
  daily: TrendDay[];
  failures: TrendWeek[];
};

/** console-actions.jsonl 的窄形状（trendsFor 只需要 at / action / ok，decide 介入按 target 议题去重，#1156）。 / The narrow shape of a console-actions.jsonl row (trendsFor needs only at / action / ok; decide interventions dedupe by the target issue, #1156). */
export type TrendActionRow = { at: string; action: string; ok: boolean; target?: string };

/** trendsFor 的输入：五种观测数据原样带进来，窗口内外的筛选在 trendsFor 里做。 / trendsFor's input: the five kinds of observational data as they are; window filtering happens inside trendsFor. */
export type TrendsInput = {
  merges: MergeRecord[];
  events: FailureEvent[];
  deliveries: DeliveryState[];
  actions: TrendActionRow[];
  reverts: RevertRecord[];
};

/** 中位数：偶数个取中间两个的平均。 / The median: an even count averages the middle two. */
const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** 比率的分子：Map 里值为 true 的个数。 / A ratio's numerator: how many Map values are true. */
const passedCount = (m: Map<string, boolean>): number => {
  let ok = 0;
  for (const p of m.values()) if (p) ok++;
  return ok;
};

/** 环比方向：取不到或相等都是 null，否则按「越低越好 / 越高越好」比。 / The period-over-period direction: null when either side is missing or they tie, otherwise compared by "lower is better / higher is better". */
const betterOf = (value: number | null, prev: number | null, lowerIsBetter: boolean): boolean | null => {
  if (value === null || prev === null || value === prev) return null;
  return lowerIsBetter ? value < prev : value > prev;
};

/** 本地日期 → YYYY-MM-DD（Date 的本地字段，不做 24 小时回退，夏令时不会把日期漂移一天）。 / A local date → YYYY-MM-DD (the Date's local fields, no 24-hour steps, so a DST shift can't drift a day). */
const dayKey = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** 一天所在周的周一（本地时间；getDay 周日是 0）。 / The Monday of the week holding a day (local time; getDay puts Sunday at 0). */
const mondayOf = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));

/** 失败事件的归类（优先级见模块头）：带 profile 限额 > transient 断连 > gate 门槛 > review / re-review 审查 > 其他。 / Which bucket a failure event falls into (priority in the module header): profile limit > transient > gate > review / re-review > other. */
const classify = (e: FailureEvent): FailureKey => {
  if (e.profile !== undefined) return "limit";
  if (e.class === "transient") return "transient";
  if (e.phase === "gate") return "gate";
  if (e.phase === "review" || e.phase === "re-review") return "review";
  return "other";
};

/** console-actions.jsonl 本行校验：at / action 是字符串、ok 是布尔才算，target 可缺、带了就得是字符串（观测数据，坏行按没有）。 / Per-line validation for console-actions.jsonl: at / action strings and ok boolean, target optional but a string when present (observational data, a broken line counts as absent). */
const isActionRow = (v: unknown): v is TrendActionRow => {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return typeof r.at === "string" && typeof r.action === "string" && typeof r.ok === "boolean" && (r.target === undefined || typeof r.target === "string");
};

// 等人类事件的口径（prAwaitingMerge，或 land / policy 类 leftForHuman，#1156）与时间线共用 timeline.ts 导出的
// isAwaitingHuman（#1187）：不是失败，不进每日失败数与失败原因；也不计人工介入——#1210 起介入与失败同口径，
// 满足 isAwaitingHuman 的一律不算（merge 阶段 policy 的按规等人合并在内，#1185 只排除了 land，见 isIntervention）。
// / The awaiting-a-human rule (prAwaitingMerge, or a land / policy leftForHuman, #1156) is isAwaitingHuman,
// exported from timeline.ts and shared with the timeline (#1187): not a failure, kept out of the daily failure
// counts and the failure causes, and since #1210 out of interventions too — the rule matches failures, anything
// isAwaitingHuman never counts (a routine merge-phase policy wait included; #1185 only excluded land,
// see isIntervention).

/**
 * 纯函数：把观测数据现算成五张指标卡、每日折线和按周的失败原因（口径见模块头）。单遍扫描——merges、
 * events、actions、reverts 各只走一遍，交付历史先按议题、按 delivery id 建 Map（同一交付每次尝试一行，去重后
 * 才不会重复计数），不嵌套 O(n²)。
 * Pure function: computes the observational data into the five metric cards, the daily polyline and the weekly
 * failure causes (rules in the module header). Single-pass — merges, events, actions and reverts each get one
 * walk; the delivery history first builds a Map by issue and delivery id (one history row per attempt of the same
 * delivery, deduped before counting), never a nested O(n²).
 */
export function trendsFor(input: TrendsInput, days: 7 | 30 | 90, now: number): Trends {
  const windowMs = days * DAY_MS;
  const start = now - windowMs;
  // 前一窗口是 [prevStart, start)：右端不含 start，恰在 start 的点只算当前窗口。
  // The previous window is [prevStart, start): start is excluded, so a point exactly at start counts only in the current one.
  const prevStart = start - windowMs;

  // 每议题的交付清单：delivery id 去重（查 `${issue} ${delivery}` 的 Set，不线性扫清单），只留能解析出开工时刻的，按时间升序。
  // Per-issue delivery list: deduped by delivery id (a Set keyed `${issue} ${delivery}`, no linear scan of the list),
  // only entries with a parseable start, ascending by time.
  const deliveriesByIssue = new Map<string, { id: string; start: number }[]>();
  const seenDeliveries = new Set<string>();
  for (const d of input.deliveries) {
    const startMs = deliveryStartMs(d.delivery);
    if (startMs === null) continue;
    const key = `${d.issue} ${d.delivery}`;
    if (seenDeliveries.has(key)) continue;
    seenDeliveries.add(key);
    const list = deliveriesByIssue.get(d.issue) ?? [];
    list.push({ id: d.delivery, start: startMs });
    deliveriesByIssue.set(d.issue, list);
  }
  for (const list of deliveriesByIssue.values()) list.sort((a, b) => a.start - b.start);

  // 带 gate 失败的交付（issue + delivery id；attempt 不看——同一交付任何一次尝试挂在门槛都算没首次过）。
  // Deliveries (issue + delivery id) carrying a gate failure (attempt ignored — any attempt of the delivery
  // failing the gate means it didn't pass first try).
  const gateFailed = new Set<string>();
  for (const e of input.events) {
    if (e.phase === "gate" && e.issue !== undefined && e.delivery !== undefined) gateFailed.add(`${e.issue} ${e.delivery}`);
  }

  // 合并前最近一次交付：该议题清单里开工严格早于合并时刻的最后一条；没有返回 undefined。
  // The nearest delivery before a merge: the issue list's last entry starting strictly before the merge;
  // undefined when there is none.
  const mergingDelivery = (issue: string, mergeAt: number): { id: string; start: number } | undefined => {
    let hit: { id: string; start: number } | undefined;
    for (const x of deliveriesByIssue.get(issue) ?? []) {
      if (x.start >= mergeAt) break;
      hit = x;
    }
    return hit;
  };

  // 议题的合并交付是否首次过门槛：合并交付取不到按不通过（fail-closed）。 / Whether an issue's merging
  // delivery passed the gate first try: an unknown merging delivery counts as failing (fail-closed).
  const firstPassOf = (issue: string, mergeAt: number): boolean => {
    const d = mergingDelivery(issue, mergeAt);
    return d !== undefined && !gateFailed.has(`${issue} ${d.id}`);
  };

  // 各议题的合并时刻（升序）：中位周期的起点要找「这次合并之前、上一次合并之后」里的交付，上一次合并
  // 可能落在窗口之外，所以先把全部合并按议题收好。
  // Merge times per issue (ascending): the cycle's start looks for a delivery "before this merge, after the
  // previous one", and the previous merge may sit outside the window — so all merges are collected per issue first.
  const mergesByIssue = new Map<string, number[]>();
  for (const m of input.merges) {
    const at = parseIso(m.at);
    if (at === null) continue;
    const list = mergesByIssue.get(m.issue) ?? [];
    list.push(at);
    mergesByIssue.set(m.issue, list);
  }
  for (const list of mergesByIssue.values()) list.sort((a, b) => a - b);

  // 中位周期的起点：该议题在这次合并之前、上一次合并之后（没有上一次合并就不限）最早一次交付的开工时刻；
  // 开工仍须严格早于合并，没有这样的交付返回 undefined（这个合并不进周期样本）。
  // The median cycle's start: the issue's earliest delivery start after the previous merge and before this one
  // (no previous merge, no lower bound), still strictly before the merge; undefined when there is none (the
  // merge stays out of the cycle samples).
  const cycleStartOf = (issue: string, mergeAt: number): number | undefined => {
    const ms = mergesByIssue.get(issue) ?? [];
    let prev: number | undefined;
    for (let k = ms.length - 1; k >= 0; k--) {
      const at = ms[k]!;
      if (at < mergeAt) {
        prev = at;
        break;
      }
    }
    for (const x of deliveriesByIssue.get(issue) ?? []) {
      if (x.start >= mergeAt) break;
      if (prev !== undefined && x.start <= prev) continue;
      return x.start;
    }
    return undefined;
  };

  // 每日折线：从 now 的本地日期往回恰好 days 个本地日。 / The daily polyline: exactly days local dates
  // counting back from now's local date.
  const nowDate = new Date(now);
  const daily: TrendDay[] = [];
  const cyclesPerDay: number[][] = [];
  const firstPerDay: Map<string, boolean>[] = [];
  const interventionsPerDay: Set<string>[] = [];
  // 回滚率 spark 的按天分母 / 分子（分母 0 的天 spark 是 null）。 / The revert-rate spark's per-day denominator
  // / numerator (a day with denominator 0 reads null in the spark).
  const revertDenPerDay: number[] = [];
  const revertNumPerDay: number[] = [];
  const dayIndex = new Map<string, number>();
  for (let k = days - 1; k >= 0; k--) {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - k);
    dayIndex.set(dayKey(d), daily.length);
    daily.push({ date: dayKey(d), merged: 0, failures: 0 });
    cyclesPerDay.push([]);
    firstPerDay.push(new Map());
    interventionsPerDay.push(new Set());
    revertDenPerDay.push(0);
    revertNumPerDay.push(0);
  }

  // 失败原因按周：窗口覆盖到的每个周一各一行，空周补 0；窗口没盖满整周（首周或末周只被窗口盖到一部分，
  // 即周一早于窗口起点、或周末晚于窗口终点）标 partial，#1034 在页面注明。
  // Weekly failure causes: one row per Monday the window covers, empty weeks pad 0; a week the window doesn't
  // cover fully (an edge week only partly inside it — its Monday before the window's start or its Sunday past
  // the window's end) is marked partial, noted on the page by #1034.
  const failures: TrendWeek[] = [];
  const weekIndex = new Map<string, TrendWeek>();
  const firstMonday = mondayOf(new Date(start));
  const lastMonday = mondayOf(nowDate);
  for (let m = firstMonday; m.getTime() <= lastMonday.getTime(); m = new Date(m.getFullYear(), m.getMonth(), m.getDate() + 7)) {
    // 整周是 [周一, 周一 + 7 天 − 1 毫秒]，两端都落进 [start, now] 才算盖满。 / A whole week spans
    // [Monday, Monday + 7 days − 1 ms]; only both ends landing in [start, now] counts as fully covered.
    const monday = m.getTime();
    const partial = !(monday >= start && monday + 7 * DAY_MS - 1 <= now);
    const row: TrendWeek = { week: dayKey(m), gate: 0, review: 0, limit: 0, transient: 0, other: 0, partial };
    failures.push(row);
    weekIndex.set(row.week, row);
  }

  // merges 一遍：数两窗的合并数、收中位周期样本（起点走 cycleStartOf）、记议题最后一次合并、补每日折线
  // 与首次过门槛、回滚率的按天分母分子。
  // One walk over merges: counts both windows, collects median-cycle samples (the start via cycleStartOf),
  // remembers each issue's last merge, feeds the daily polyline and the per-day first-pass Maps and the
  // revert rate's per-day denominator / numerator.
  // 回滚时间按 PR（去 #，与 revertRate 的口径一致）建索引，spark 的分子只认 revert 时间不早于合并时间的。
  // / Revert times indexed by PR (# stripped, matching revertRate's rule); the spark's numerator only counts a
  // revert time no earlier than the merge.
  const normPr = (pr: string): string => (pr.startsWith("#") ? pr.slice(1) : pr);
  const revertTimesByPr = new Map<string, number[]>();
  for (const r of input.reverts) {
    const t = Date.parse(r.at);
    if (!Number.isFinite(t)) continue;
    const key = normPr(r.pr);
    const list = revertTimesByPr.get(key);
    if (list) list.push(t);
    else revertTimesByPr.set(key, [t]);
  }
  let mergedCur = 0;
  let mergedPrev = 0;
  const cyclesCur: number[] = [];
  const cyclesPrev: number[] = [];
  const lastMergeCur = new Map<string, number>();
  const lastMergePrev = new Map<string, number>();
  for (const m of input.merges) {
    const at = parseIso(m.at);
    if (at === null) continue;
    if (at >= start && at <= now) {
      mergedCur++;
      const s = cycleStartOf(m.issue, at);
      if (s !== undefined) cyclesCur.push(at - s);
      const seen = lastMergeCur.get(m.issue);
      if (seen === undefined || at >= seen) lastMergeCur.set(m.issue, at);
      const i = dayIndex.get(dayKey(new Date(at)));
      if (i !== undefined) {
        daily[i].merged++;
        if (s !== undefined) cyclesPerDay[i].push(at - s);
        firstPerDay[i].set(m.issue, firstPassOf(m.issue, at));
        revertDenPerDay[i]++;
        if (revertTimesByPr.get(normPr(m.pr))?.some((t) => t >= at)) revertNumPerDay[i]++;
      }
    } else if (at >= prevStart && at < start) {
      mergedPrev++;
      const s = cycleStartOf(m.issue, at);
      if (s !== undefined) cyclesPrev.push(at - s);
      const seen = lastMergePrev.get(m.issue);
      if (seen === undefined || at >= seen) lastMergePrev.set(m.issue, at);
    }
  }

  // 一个窗口的首次过门槛率：分母是窗口内合并的议题数，分子是合并交付没挂过门槛的；没有合并就是 null。
  // One window's first-pass rate: the denominator is the issues merged in the window, the numerator the ones
  // whose merging delivery never failed the gate; null with no merges.
  const rateOf = (lastMerge: Map<string, number>): number | null => {
    if (lastMerge.size === 0) return null;
    let ok = 0;
    for (const [issue, at] of lastMerge) if (firstPassOf(issue, at)) ok++;
    return ok / lastMerge.size;
  };

  // events 一遍：人工介入两窗的议题集合（按议题去重，#1156）、前窗活动标记、当前窗的每日失败数（等人类
  // 事件不算失败）与按周分类。 / One walk over events: both windows' intervention issue sets (deduplicated by
  // issue, #1156), the previous window's activity flag, the current window's daily failure counts (awaiting-a-human
  // events aren't failures) and weekly buckets.
  const interventionsCur = new Set<string>();
  const interventionsPrev = new Set<string>();
  let failurePrev = false;
  let interventionPrev = false;
  for (const e of input.events) {
    const at = parseIso(e.at);
    if (at === null) continue;
    const awaiting = isAwaitingHuman(e);
    // 介入与失败同口径（#1210，#1185 只排除了 land）：满足 isAwaitingHuman 的一律不算介入——prAwaitingMerge、
    // land 留 PR、merge 阶段 policy 的按规等人合并都是中性的「等人」，剩下的 stuck 与 leftForHuman（rebase /
    // 合并阶段真留给人救的）才算。 / Interventions share the failure rule (#1210; #1185 only excluded land):
    // anything isAwaitingHuman never counts — prAwaitingMerge, a PR left at landing and a routine merge-phase
    // policy wait are all neutral "awaiting"; only the remaining stuck and leftForHuman rows (really stranded on
    // a human at rebase / merge) count.
    const isIntervention = !awaiting && (e.notify === "stuck" || e.notify === "leftForHuman");
    const inCur = at >= start && at <= now;
    const inPrev = at >= prevStart && at < start;
    if (isIntervention && inPrev) interventionPrev = true;
    if (!awaiting && inPrev) failurePrev = true;
    if (!inCur && !inPrev) continue;
    const issue = typeof e.issue === "string" && e.issue !== "" ? e.issue : null;
    if (isIntervention && issue !== null) {
      if (inCur) interventionsCur.add(issue);
      else interventionsPrev.add(issue);
    }
    if (!inCur) continue;
    const i = dayIndex.get(dayKey(new Date(at)));
    if (i !== undefined) {
      if (!awaiting) daily[i].failures++;
      if (isIntervention && issue !== null) interventionsPerDay[i].add(issue);
    }
    if (awaiting) continue;
    const wk = weekIndex.get(dayKey(mondayOf(new Date(at))));
    if (wk !== undefined) wk[classify(e)]++;
  }

  // actions 一遍：decide 且成功的行按 target 议题并进两窗的介入集合（没有 target 的行不算介入，
  // 但有 decide 行就算前窗活动）与按天分布。 / One walk over actions: decide rows that succeeded merge their
  // target issue into both windows' intervention sets (a row without a target counts as no intervention, yet any
  // decide row still marks previous-window activity) and the per-day spread.
  let decidePrevRows = 0;
  for (const a of input.actions) {
    if (a.action !== "decide" || !a.ok) continue;
    const at = parseIso(a.at);
    if (at === null) continue;
    const inCur = at >= start && at <= now;
    const inPrev = at >= prevStart && at < start;
    if (inPrev) decidePrevRows++;
    else if (!inCur) continue;
    if (typeof a.target === "string" && a.target !== "") {
      if (inCur) interventionsCur.add(a.target);
      else interventionsPrev.add(a.target);
      const i = inCur ? dayIndex.get(dayKey(new Date(at))) : undefined;
      if (i !== undefined) interventionsPerDay[i].add(a.target);
    }
  }

  const cycleCur = median(cyclesCur);
  const cyclePrev = median(cyclesPrev);
  const rateCur = rateOf(lastMergeCur);
  const ratePrev = rateOf(lastMergePrev);
  // 回滚率卡直接走 reverts.ts 的 revertRate（分母当前窗控制器合并、分子其中后来被 revert 的）；前窗右端
  // 用 start − 1：revertRate 两端都含，恰在 start 的合并只算当前窗口。
  // / The revert card goes straight through reverts.ts's revertRate (the denominator the current window's
  // controller merges, the numerator those later reverted); the previous window's right edge uses start − 1:
  // revertRate includes both ends, so a merge exactly at start counts only in the current one.
  const revertCur = revertRate(input.merges, input.reverts, start, now);
  const revertPrev = revertRate(input.merges, input.reverts, prevStart, start - 1);
  // 前窗没有可比数据（#1156，口径见模块头）时五张卡的 prev 全置 null——0 对 0 只会编造「变好 / 变差」。
  // / With nothing comparable in the previous window (#1156, rules in the module header) all five cards' prev
  // reads null — 0 vs 0 would only invent "better / worse".
  const prevActive = mergedPrev > 0 || failurePrev || interventionPrev || decidePrevRows > 0;
  const prevOf = (v: number | null): number | null => (prevActive ? v : null);
  const interventionsValue = interventionsCur.size;
  const interventionsPrevValue = prevOf(interventionsPrev.size);
  const cards: TrendCard[] = [
    { key: "merged", value: mergedCur, prev: prevOf(mergedPrev), better: betterOf(mergedCur, prevOf(mergedPrev), false), spark: daily.map((d) => d.merged) },
    { key: "cycle", value: cycleCur, prev: prevOf(cyclePrev), better: betterOf(cycleCur, prevOf(cyclePrev), true), spark: cyclesPerDay.map((xs) => median(xs)) },
    { key: "firstPass", value: rateCur, prev: prevOf(ratePrev), better: betterOf(rateCur, prevOf(ratePrev), false), spark: firstPerDay.map((m) => (m.size === 0 ? null : passedCount(m) / m.size)) },
    { key: "interventions", value: interventionsValue, prev: interventionsPrevValue, better: betterOf(interventionsValue, interventionsPrevValue, true), spark: interventionsPerDay.map((s) => s.size) },
    { key: "revert", value: revertCur, prev: prevOf(revertPrev), better: betterOf(revertCur, prevOf(revertPrev), true), spark: revertDenPerDay.map((den, i) => (den === 0 ? null : revertNumPerDay[i]! / den)) },
  ];
  return { days, cards, daily, failures };
}

/** 空快照：读盘或计算抛错时的兜底响应（接口侧没有 now 就给不出日期，daily / failures 留空，卡片全「—」）。 / The empty snapshot: the route's fallback response when reading the disk or computing throws (with no now at hand there are no dates to give, so daily / failures stay empty and every card reads "—"). */
export function emptyTrends(days: 7 | 30 | 90): Trends {
  return {
    days,
    cards: CARD_KEYS.map((key) => ({ key, value: null, prev: null, better: null, spark: [] })),
    daily: [],
    failures: [],
  };
}

/** 读盘：五种观测数据各读一遍（字节上限由调用方给，merges / events / actions / reverts 都走 capped 读，交付历史走它现有的整读法）。文件缺失或坏行各自按空处理，不抛错。 / Reads the disk: each of the five kinds of observational data once (the caller supplies the byte cap; merges / events / actions / reverts all go through capped reads, the delivery history through its existing full reader). Missing files and broken lines each count as empty instead of throwing. */
export function readTrendsInput(root: string, maxBytes: number = MAX_BYTES): TrendsInput {
  return {
    merges: readMerges(root, maxBytes),
    events: readEvents(root, maxBytes),
    deliveries: listDeliveryHistory(root),
    actions: readJsonl(join(root, ACTION_LOG_FILE), isActionRow, maxBytes),
    reverts: readReverts(root, maxBytes),
  };
}
