/**
 * src/console/trends.ts 的单测（#1033 验收标准 1）：纯函数 trendsFor 把五种观测数据现算成五张指标卡、
 * 每日折线与按周的失败原因——空数据补满 0 或「—」、窗口边界算在当前窗口内、环比按好坏定方向、五类失败
 * 的优先级与按周汇总、同一交付重试多次首次过门槛率只算一次；再加 readTrendsInput 的读盘口径（缺文件、
 * 坏行、maxBytes）。评审修复（#1033 复验）也在这里：中位周期从上一次合并之后最早一次开工算起（重开不跨
 * 前次合并）、spark 里周期与首次过门槛率当天没有样本写 null、周汇总行带 partial、周期起点全用本地钟点
 * 夹具锁住。#1156 的新口径也锁在这里：等人类事件（prAwaitingMerge，以及 phase 为 land 或 class 为 policy 的
 * leftForHuman）不进失败原因与异常事件（rebase / merge 阶段的非 policy leftForHuman 照旧计失败）、人工介入按议题去重、land 阶段的 leftForHuman（等人合并）不算介入（#1185）、前窗没有可比数据时五张卡的 prev 全为 null。#1320 起第五张卡是回滚率：窗口内合并的 PR 中后来被 revert 的比例（零合并 null、越低越好、spark 按天给当天比例）。全部用直构的窄输入与 tempDir
 * 夹具，不依赖网络与真实仓库。
 * Unit tests for src/console/trends.ts (#1033 acceptance 1): the pure trendsFor computes the five kinds of
 * observational data into the five metric cards, the daily polyline and the weekly failure causes — empty data
 * padded with 0 or "—", a window edge counting as inside the current window, the period-over-period direction
 * read as good/bad, the five failure causes' priority and weekly aggregation, one delivery retried many times
 * counting once toward the first-pass rate; plus readTrendsInput's disk rules (missing files, broken lines,
 * maxBytes). The rework findings (#1033 re-review) are locked here too: the median cycle starts at the earliest
 * delivery begun after the previous merge (a reopen never reaches past it), the cycle and first-pass sparks read
 * null on days without samples, the weekly rows carry partial, the cycle-start fixtures built fully in local
 * clock time. #1156's new rules lock here as well: awaiting-a-human events (prAwaitingMerge, and leftForHuman
 * with phase land or class policy) stay out of the failure causes and the anomalies (a non-policy rebase / merge
 * leftForHuman still counts as a failure), interventions dedupe by issue, a land leftForHuman (awaiting a merge)
 * is no intervention (#1185), and a previous window with nothing
 * comparable reads null prev on every card. Since #1320 the fifth card is the revert rate: the share of the
 * window's merged PRs later reverted (null with no merges, better lower, the spark giving the day's share).
 * Everything uses directly constructed narrow inputs and tempDir
 * fixtures, no network and no real repo.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyTrends, readTrendsInput, trendsFor, type TrendActionRow, type Trends, type TrendCard, type TrendCardKey, type TrendDay, type TrendsInput } from "../src/console/trends.ts";
import type { FailureEvent } from "../src/events.ts";
import type { MergeRecord } from "../src/metrics.ts";
import { saveDeliveryState, type DeliveryState } from "../src/delivery-state.ts";
import type { RevertRecord } from "../src/reverts.ts";

/** 每个用例独立的临时目录，跑完删。 / A temp dir per case, removed afterwards. */
const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandcastle-trends-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 固定基点：2026-01-15 23:00 UTC 当「现在」，7 天窗口从 01-08 23:00 UTC 起（取 23 点是为了当前窗能放下 T(22) 以内的夹具时刻）。 / A fixed base: 2026-01-15 23:00 UTC as "now"; the 7-day window starts at 01-08 23:00 UTC (23:00 so the current window fits fixture moments up to T(22)). */
const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 0, 15, 23, 0, 0);
/** 当前窗口内的时刻（2026-01-15 的 UTC 钟点）。 / A moment inside the current window (a UTC hour on 2026-01-15). */
const T = (h: number, m = 0): number => Date.UTC(2026, 0, 15, h, m);
/** 绝对时刻（2026 年 1 月的某日某点），用于前一窗口的夹具。 / An absolute moment (some January day and hour), for previous-window fixtures. */
const P = (d: number, h: number, m = 0): number => Date.UTC(2026, 0, d, h, m);
/** 本地时刻（1 月的某日某点）：按日落桶的断言用它构造，日期才不随机器时区漂移。 / A local moment (some January day and hour): day-bucketed assertions build on it so dates never drift with the machine's zone. */
const localMs = (d: number, h = 10): number => new Date(2026, 0, d, h).getTime();
const iso = (ms: number): string => new Date(ms).toISOString();
/** 交付 ID：尾部 14 位 UTC yyyymmddHHMMss（newDeliveryId 同形）。 / A delivery id: trailing 14-digit UTC yyyymmddHHMMss (newDeliveryId's shape). */
const delId = (ms: number, issue = "7"): string => `${issue}-${new Date(ms).toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}`;
const merge = (issue: string, pr: string, at: number): MergeRecord => ({ issue, pr, at: iso(at) });
const fail = (at: number, phase: string, extra: Partial<FailureEvent> = {}): FailureEvent =>
  ({ at: iso(at), issue: "7", phase, class: "code", reason: "测试失败", ...extra });
const act = (at: number, action = "decide", ok = true, target?: string): TrendActionRow =>
  ({ at: iso(at), action, ok, ...(target === undefined ? {} : { target }) });
const state = (issue: string, delivery: string, extra: Partial<DeliveryState> = {}): DeliveryState => ({
  repo: "example/demo", issue, delivery, attempt: 1, attempts: 1, phase: "gate", phaseResult: "running",
  baseSha: "b".repeat(40), headSha: "a".repeat(40), ...extra,
});
/** 取一张指标卡，取不到直接失败。 / Fetch one metric card, failing outright when absent. */
const card = (t: Trends, key: TrendCardKey): TrendCard => {
  const c = t.cards.find((x) => x.key === key);
  if (c === undefined) throw new Error(`card ${key} missing`);
  return c;
};
/** 按本地日期取折线上的点，取不到直接失败。 / Fetch one polyline point by local date, failing outright when absent. */
const dayOf = (t: Trends, date: string): TrendDay => {
  const d = t.daily.find((x) => x.date === date);
  if (d === undefined) throw new Error(`day ${date} missing`);
  return d;
};
const emptyInput = (): TrendsInput => ({ merges: [], events: [], deliveries: [], actions: [], reverts: [] });
/** 一条回滚记录（sha 用假 40 位 hex，读侧与回滚率都不看它）。 / One revert record (the sha a fake 40-hex; neither the reader nor the rate looks at it). */
const rev = (pr: string, at: number): RevertRecord => ({ pr, at: iso(at), sha: "c".repeat(40) });

describe("trendsFor 纯函数（#1033 验收标准 1）", () => {
  it("空数据：合并与人工介入是 0、中位周期与首次过门槛率是「—」，前窗没有可比数据 prev 全为 null，折线按天补满 0、空周补 0", () => {
    const t = trendsFor(emptyInput(), 7, NOW);
    expect(t.days).toBe(7);
    expect(t.cards.map((c) => c.key)).toEqual(["merged", "cycle", "firstPass", "interventions", "revert"]);
    // 前窗没有任何记录（#1156）：prev 全 null，页面写「无前期数据」，0 对 0 不编造变好 / 变差。
    // / The previous window holds nothing (#1156): prev reads null across the cards, the page writes "no prior
    // data", and 0 vs 0 never invents better / worse.
    expect(card(t, "merged")).toMatchObject({ value: 0, prev: null, better: null });
    expect(card(t, "cycle")).toMatchObject({ value: null, prev: null, better: null });
    expect(card(t, "firstPass")).toMatchObject({ value: null, prev: null, better: null });
    expect(card(t, "interventions")).toMatchObject({ value: 0, prev: null, better: null });
    // 回滚率窗内零合并没法算：value null（页面写「—」）。 / The revert rate can't be computed with no in-window
    // merges: value null (the page reads "—").
    expect(card(t, "revert")).toMatchObject({ value: null, prev: null, better: null });
    // 每日折线恰好 7 个点、从今天的本地日期往回数，全 0。 / The daily polyline: exactly 7 points counting back from today's local date, all 0.
    const today = new Date(NOW);
    const p2 = (n: number): string => String(n).padStart(2, "0");
    const expected = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (6 - i));
      return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    });
    expect(t.daily.map((d) => d.date)).toEqual(expected);
    for (const d of t.daily) expect(d).toEqual({ date: d.date, merged: 0, failures: 0 });
    // spark：合并数与介入数是计数、全 0；中位周期与首次过门槛率当天没有样本是 null（不是 0）。 / spark: merged and interventions are counts, all 0; cycle and first-pass read null (not 0) on days without samples.
    expect(card(t, "merged").spark).toEqual(Array(7).fill(0));
    expect(card(t, "interventions").spark).toEqual(Array(7).fill(0));
    expect(card(t, "cycle").spark).toEqual(Array(7).fill(null));
    expect(card(t, "firstPass").spark).toEqual(Array(7).fill(null));
    expect(card(t, "revert").spark).toEqual(Array(7).fill(null));
    // 周从本地周一起：这个窗口覆盖 2026-01-05 与 2026-01-12 两个周一（机时区再偏也不出这两个），首末周都没盖满 7 天。 / Weeks start Monday local: this window covers the Mondays 2026-01-05 and 2026-01-12 (no machine zone falls outside these two), neither fully covered by the window.
    expect(t.failures).toEqual([
      { week: "2026-01-05", gate: 0, review: 0, limit: 0, transient: 0, other: 0, partial: true },
      { week: "2026-01-12", gate: 0, review: 0, limit: 0, transient: 0, other: 0, partial: true },
    ]);
  });

  it("窗口边界：恰在 now - days×24h 与恰在 now 的合并算当前窗口，早一毫秒算前一窗，晚一毫秒两边都不算", () => {
    const start = NOW - 7 * DAY_MS;
    const t = trendsFor({
      ...emptyInput(),
      merges: [
        merge("7", "10", start),
        merge("7", "11", NOW),
        merge("8", "20", start - 1),
        merge("9", "30", NOW + 1),
      ],
    }, 7, NOW);
    expect(card(t, "merged")).toMatchObject({ value: 2, prev: 1, better: true });
  });

  it("环比按好坏定方向：合并越多、周期越短越好；持平与取不到都是 null", () => {
    const h = 3_600_000;
    // 当前窗：议题 7 合并两次（每次的起点取上一次合并之后最早一次开工，两次都是 3h）+ 一次 stuck + 一次
    // decide（target 8）；前一窗：议题 8 合并一次（周期 5h）、交付挂过门槛（首次过门槛率 0）+ 议题 8 / 9 各
    // 一次 leftForHuman（等人事件，同议题去重后各算 1）。合并 / 周期 / 首次过门槛三张卡「当前更好」→
    // better true；介入当前 {7,8} 对前窗 {8,9} 2 对 2 持平 → null（同议题多条去重见下面的验收夹具用例）。
    // Current window: issue 7 merges twice (each start taken at the earliest one after the previous merge, 3h
    // both times) plus one stuck and one decide (target 8); previous window: issue 8 merges once (cycle 5h) with
    // a gate-failed delivery (first-pass rate 0) plus one leftForHuman each on issues 8 / 9 (awaiting-a-human
    // events, deduped to 1 per issue). Merged / cycle / first-pass read "current is better" → better true;
    // interventions tie {7,8} vs {8,9} at 2 to 2 → null (same-issue dedup is the acceptance fixture below).
    const t = trendsFor({
      merges: [merge("7", "12", T(12)), merge("7", "13", T(16)), merge("8", "20", P(5, 12))],
      events: [
        fail(P(5, 8), "gate", { issue: "8", delivery: delId(P(5, 7)) }),
        fail(P(3, 9), "gate", { issue: "8", notify: "leftForHuman" }),
        fail(P(4, 9), "gate", { issue: "9", notify: "leftForHuman" }),
        fail(T(11), "gate", { notify: "stuck" }),
      ],
      deliveries: [state("7", delId(T(9))), state("7", delId(T(13))), state("8", delId(P(5, 7)))],
      actions: [act(T(14), "decide", true, "8")],
      reverts: [],
    }, 7, NOW);
    expect(card(t, "merged")).toMatchObject({ value: 2, prev: 1, better: true });
    expect(card(t, "cycle")).toMatchObject({ value: 3 * h, prev: 5 * h, better: true });
    expect(card(t, "firstPass")).toMatchObject({ value: 1, prev: 0, better: true });
    expect(card(t, "interventions")).toMatchObject({ value: 2, prev: 2, better: null });
    // 反过来当前更差 → false：合并少一半；介入当前两条 stuck 同议题去重成 1、对前窗的 0 也算变差。
    // / The mirror, current worse → false: half the merges; interventions dedupe the two same-issue stuck rows
    // to 1, worse against the previous window's 0.
    const bad = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", P(5, 12)), merge("8", "20", P(4, 12))],
      events: [fail(T(11), "gate", { notify: "stuck" }), fail(T(12), "gate", { notify: "stuck" })],
    }, 7, NOW);
    expect(card(bad, "merged")).toMatchObject({ value: 0, prev: 2, better: false });
    expect(card(bad, "interventions")).toMatchObject({ value: 1, prev: 0, better: false });
    // 持平 → null：两窗各合并一次、介入都为 0；两边都没有交付历史，首次过门槛率按 fail-closed 双双为 0
    // （0 对 0 也是持平）。 / A tie → null: one merge per window, interventions 0 both; neither side has any
    // delivery history, so both first-pass rates land at 0 by fail-closed (0 vs 0 is a tie too).
    const tie = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", T(12)), merge("7", "13", P(5, 12))],
    }, 7, NOW);
    expect(card(tie, "merged")).toMatchObject({ value: 1, prev: 1, better: null });
    expect(card(tie, "interventions")).toMatchObject({ value: 0, prev: 0, better: null });
    expect(card(tie, "cycle")).toMatchObject({ value: null, prev: null, better: null });
    expect(card(tie, "firstPass")).toMatchObject({ value: 0, prev: 0, better: null });
  });

  it("五类失败的优先级（限额 > 断连 > 门槛 > 审查 > 其他）与按周汇总，空周补 0", () => {
    const t = trendsFor({
      ...emptyInput(),
      events: [
        // 本地 01-12（周一那周）：六类各一条 + 一条 profile 与 transient 同时在（限额优先，压过断连）。
        // Local 01-12 (the Monday week): one of each plus one carrying both profile and transient (limit
        // wins, beating transient).
        fail(localMs(12, 9), "gate", { profile: "glm" }),
        fail(localMs(12, 10), "gate", { class: "transient" }),
        fail(localMs(12, 11), "gate", { profile: "glm", class: "transient" }),
        fail(localMs(12, 12), "gate"),
        fail(localMs(12, 13), "review"),
        fail(localMs(12, 14), "re-review"),
        fail(localMs(12, 15), "implement"),
        // 本地 01-10（上一个周一那周）：只一条门槛。 / Local 01-10 (the earlier Monday's week): a single gate failure.
        fail(localMs(10, 9), "gate"),
      ],
    }, 7, NOW);
    expect(t.failures).toEqual([
      { week: "2026-01-05", gate: 1, review: 0, limit: 0, transient: 0, other: 0, partial: true },
      { week: "2026-01-12", gate: 1, review: 2, limit: 2, transient: 1, other: 1, partial: true },
    ]);
    // 每日折线的失败数按本地日期落点。 / The polyline's failure counts land by local date.
    expect(dayOf(t, "2026-01-12").failures).toBe(7);
    expect(dayOf(t, "2026-01-10").failures).toBe(1);
    expect(dayOf(t, "2026-01-12").merged).toBe(0);
  });

  it("同一交付重试多次（同 delivery id 的多行历史）首次过门槛率只算一次；任一尝试挂过门槛就不算首次过", () => {
    const dId = delId(T(9));
    const t = trendsFor({
      merges: [merge("7", "12", T(10)), merge("7", "13", T(11))],
      events: [fail(T(9, 30), "gate", { delivery: dId, attempt: 1 })],
      deliveries: [state("7", dId, { attempt: 1, attempts: 2 }), state("7", dId, { attempt: 2, attempts: 2 })],
      actions: [],
      reverts: [],
    }, 7, NOW);
    // 议题 7 窗口内合并两次，分母按议题去重仍是 1；交付第 1 次尝试挂过门槛 → 分子 0。 / Issue 7 merges twice
    // in the window, the denominator still dedupes to 1; attempt 1 failed the gate → numerator 0.
    expect(card(t, "firstPass")).toMatchObject({ value: 0, prev: null, better: null });
  });

  it("议题有合并但交付历史取不到合并交付：按不通过算（fail-closed），周期取不到跳过", () => {
    const t = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", T(12)), merge("8", "20", T(12))],
    }, 7, NOW);
    expect(card(t, "firstPass")).toMatchObject({ value: 0, prev: null });
    expect(card(t, "cycle")).toMatchObject({ value: null });
    expect(card(t, "merged")).toMatchObject({ value: 2 });
  });

  it("中位周期：奇数个样本取中间、偶数个取中间两个的平均；起点取上一次合并之后最早一次开工、开工必须严格早于合并", () => {
    const h = 3_600_000;
    const mk = (starts: number[], mergesAt: number[]): TrendsInput => ({
      ...emptyInput(),
      merges: mergesAt.map((at, i) => merge("7", String(20 + i), at)),
      deliveries: starts.map((s) => state("7", delId(s))),
    });
    // 每次合并的起点是上一次合并之后（第一次合并不限）最早一次开工、且严格早于合并：开工 T(9)/T(12)/T(17)，
    // 合并 T(10)/T(15)/T(22) → 周期 1h/3h/5h → 中位 3h。 / Each merge starts at the earliest delivery begun
    // after the previous merge (the first merge has no lower bound) and strictly before it: starts
    // T(9)/T(12)/T(17), merges T(10)/T(15)/T(22) → cycles 1h/3h/5h → median 3h.
    const odd = trendsFor(mk([T(9), T(12), T(17)], [T(10), T(15), T(22)]), 7, NOW);
    expect(card(odd, "cycle")).toMatchObject({ value: 3 * h });
    // 四个样本 1h/3h/5h/7h → 中位 4h；窗口换 30 天才放得下 1 月 2 日的夹具。 / Four samples 1h/3h/5h/7h →
    // median 4h; a 30-day window to fit the January 2 fixtures.
    const even = trendsFor(mk([P(1, 9), P(1, 12), P(1, 17), P(2, 1)], [P(1, 10), P(1, 15), P(1, 22), P(2, 8)]), 30, NOW);
    expect(card(even, "cycle")).toMatchObject({ value: 4 * h, prev: null });
    // 交付开工晚于合并的配不上（严格更早才取）。 / A delivery starting after its merge never pairs (strictly earlier only).
    const late = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", T(12))],
      deliveries: [state("7", delId(T(13)))],
    }, 7, NOW);
    expect(card(late, "cycle")).toMatchObject({ value: null });
  });

  it("中位周期从第一次开工算起：同一议题三次交付、一次合并，周期从最早一次开工量而不是最近一次交付", () => {
    const h = 3_600_000;
    // 开工 T(9)/T(11)/T(14)、合并 T(15)：没有上一次合并就不限下界，起点取最早开工 T(9) → 周期 6h
    // （配最近一次交付会是 1h，不对）。 / Starts T(9)/T(11)/T(14), one merge T(15): no previous merge means
    // no lower bound, so the start is the earliest T(9) → cycle 6h (the nearest delivery would give 1h — wrong).
    const t = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", T(15))],
      deliveries: [state("7", delId(T(9))), state("7", delId(T(11))), state("7", delId(T(14)))],
    }, 7, NOW);
    expect(card(t, "cycle")).toMatchObject({ value: 6 * h });
  });

  it("重开再合并：第二次合并的周期只从上一次合并之后算起，不跨重开前、也不取最近一次交付", () => {
    const h = 3_600_000;
    // 开工 T(9)（重开前）/ T(13) / T(14)，第一次合并 T(12)、重开后再合并 T(15)：第二次的起点是上一次合并
    // 之后的最早开工 T(13) → 2h（从重开前的 T(9) 是 6h、取最近的 T(14) 是 1h，都不对）；样本 3h、2h →
    // 中位 2.5h。 / Starts T(9) before the reopen / T(13) / T(14), first merge T(12), re-merge T(15) after it:
    // the second cycle starts at the earliest delivery begun after the previous merge, T(13) → 2h (6h from the
    // pre-reopen T(9), 1h from the nearest T(14) — both wrong); samples 3h and 2h → median 2.5h.
    const t = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", T(12)), merge("7", "13", T(15))],
      deliveries: [state("7", delId(T(9))), state("7", delId(T(13))), state("7", delId(T(14)))],
    }, 7, NOW);
    expect(card(t, "cycle")).toMatchObject({ value: 2.5 * h });
  });

  it("spark：没有合并的日子中位周期与首次过门槛率是 null（不是 0），合并数与介入数仍是 0", () => {
    // 全用本地钟点构造：今天 09:00 开工、11:00 合并，now 是今天 12:00——今天有点、前 6 天没有样本。
    // Built fully in local clock time: started today 09:00, merged 11:00, now today 12:00 — today has a point,
    // the earlier 6 days have none.
    const at = (h: number): number => new Date(2026, 0, 15, h).getTime();
    const now = at(12);
    const t = trendsFor({
      merges: [merge("7", "12", at(11))],
      events: [],
      deliveries: [state("7", delId(at(9)))],
      actions: [],
      reverts: [],
    }, 7, now);
    const today = t.daily.length - 1;
    expect(today).toBe(6);
    const h = 3_600_000;
    expect(card(t, "cycle").spark).toEqual([...Array(today).fill(null), 2 * h]);
    expect(card(t, "firstPass").spark).toEqual([...Array(today).fill(null), 1]);
    expect(card(t, "merged").spark).toEqual([...Array(today).fill(0), 1]);
    expect(card(t, "interventions").spark).toEqual(Array(7).fill(0));
  });

  it("partial：窗口没盖满 7 天的首末周标 true，盖满的中间周标 false（7 天窗口首行 partial 为 true）", () => {
    // 全用本地钟点构造：now 本地 01-15（周四）10:00，30 天窗口从本地 12-16 10:00 起——首周（12-15 那周）与
    // 末周（01-12 那周）只被窗口盖到一部分，中间 12-22 / 12-29 / 01-05 三周完整。 / Built fully in local clock
    // time: now local Jan 15 (a Thursday) 10:00, the 30-day window from local Dec 16 10:00 — the first (the week
    // of Dec 15) and last (the week of Jan 12) weeks are only partly covered, the middle weeks Dec 22 / Dec 29 /
    // Jan 5 are complete.
    const now = new Date(2026, 0, 15, 10).getTime();
    const t = trendsFor({
      ...emptyInput(),
      events: [fail(new Date(2025, 11, 23, 9).getTime(), "gate"), fail(new Date(2026, 0, 5, 9).getTime(), "gate")],
    }, 30, now);
    expect(t.failures.map((w) => [w.week, w.partial])).toEqual([
      ["2025-12-15", true],
      ["2025-12-22", false],
      ["2025-12-29", false],
      ["2026-01-05", false],
      ["2026-01-12", true],
    ]);
    expect(t.failures.find((w) => w.week === "2025-12-22")?.gate).toBe(1);
    expect(t.failures.find((w) => w.week === "2026-01-05")?.gate).toBe(1);
    // 7 天窗口：首周只从窗口起点开始盖、末周只盖到 now，首末行都是 partial。 / A 7-day window: the first week
    // only starts at the window's beginning and the last stops at now, both edge rows read partial.
    const short = trendsFor({ ...emptyInput(), events: [fail(NOW, "gate")] }, 7, NOW);
    expect(short.failures.map((w) => w.partial)).toEqual([true, true]);
  });

  it("人工介入按议题去重：stuck 与 leftForHuman 事件的议题加 decide 成功行的 target，别的 notify、ok=false、别的 action、没有 target 的 decide 不算", () => {
    // 议题 7 / 8 / 9 各只出现一次，逐天 Set 的合计才不随时区漂移（同议题跨天会重复计数，见下一用例的口径）。
    // / Issues 7 / 8 / 9 each appear once, so the per-day sets' sum never drifts with the machine's zone (the
    // same issue across two days would double-count, see the acceptance fixture's rules).
    const t = trendsFor({
      ...emptyInput(),
      events: [
        fail(T(9), "gate", { notify: "stuck" }),
        fail(T(10), "gate", { issue: "8", notify: "leftForHuman" }),
        fail(T(11), "gate", { notify: "limited" }),
        fail(P(4, 9), "gate", { notify: "stuck" }),
      ],
      actions: [act(T(12), "decide", true, "9"), act(T(12, 30), "decide", false), act(T(13), "settings"), act(T(15))],
    }, 7, NOW);
    expect(card(t, "interventions")).toMatchObject({ value: 3, prev: 1, better: false });
    // 当前窗的介入都能落到某一天的点上（机时区再偏也在 7 天折线内）。 / Every current-window intervention
    // lands on some day's point (any machine zone keeps it inside the 7-day polyline).
    expect(card(t, "interventions").spark.reduce<number>((a, b) => a + (b ?? 0), 0)).toBe(3);
    expect(card(t, "interventions").spark.reduce<number>((a, b) => a + (b ?? 0), 0)).toBe(card(t, "interventions").value);
  });

  it("验收 #1185：同一议题 3 条 land 阶段 leftForHuman 加 1 条 gate 失败——失败原因与异常事件只计 1 条 gate，等人合并不算介入；prAwaitingMerge 两者都不算", () => {
    const t = trendsFor({
      ...emptyInput(),
      events: [
        fail(T(9), "land", { notify: "leftForHuman" }),
        fail(T(10), "land", { notify: "leftForHuman" }),
        fail(T(11), "land", { notify: "leftForHuman" }),
        fail(T(12), "gate"),
        fail(T(13), "land", { notify: "prAwaitingMerge" }),
      ],
    }, 7, NOW);
    // 失败原因只计 gate：五类合计里 gate 1、其余全 0（leftForHuman / prAwaitingMerge 是等人，不是失败）。
    // / The failure causes count only the gate: gate 1 across the weeks, every other bucket 0 (leftForHuman /
    // prAwaitingMerge await a human, they don't fail).
    expect(t.failures.reduce((a, w) => a + w.gate, 0)).toBe(1);
    expect(t.failures.reduce((a, w) => a + w.review + w.limit + w.transient + w.other, 0)).toBe(0);
    // 异常事件（每日折线的失败数）同样只 1 条。 / The anomalies (the polyline's daily failures) likewise count 1.
    expect(t.daily.reduce((a, d) => a + d.failures, 0)).toBe(1);
    // 人工介入不计等人合并（#1185）：3 条 land 阶段的 leftForHuman 是 PR 留给人合并，与 prAwaitingMerge
    // 一回事 → 0；前窗没有记录 → prev null。 / Awaiting a merge is no intervention (#1185): the three land-phase
    // leftForHuman rows are the PR left for a human to merge, the same as prAwaitingMerge → 0; the previous
    // window holds nothing → prev null.
    expect(card(t, "interventions")).toMatchObject({ value: 0, prev: null, better: null });
  });

  it("验收 #1185（#1210 收紧口径）：land 与 merge 阶段 policy 的 leftForHuman 都不算介入——4 个议题的等人事件不算，只剩 stuck 算；失败原因里没有这几条 leftForHuman", () => {
    const t = trendsFor({
      ...emptyInput(),
      events: [
        fail(T(8), "land", { issue: "1", notify: "leftForHuman" }),
        fail(T(9), "land", { issue: "2", notify: "leftForHuman" }),
        fail(T(10), "land", { issue: "3", notify: "leftForHuman" }),
        fail(T(11), "merge", { issue: "4", notify: "leftForHuman", class: "policy" }),
        fail(T(12), "gate", { issue: "5", notify: "stuck" }),
      ],
    }, 7, NOW);
    // 人工介入 = 1：议题 5（stuck）；议题 4 的 merge 阶段 policy 是按规等人合并（#1210 起介入与失败同口径，
    // 满足 isAwaitingHuman 的不算）、议题 1 / 2 / 3 是等人合并。 / Interventions = 1: issue 5 (stuck); issue 4's
    // merge-phase policy wait is a routine merge wait (#1210 aligns interventions with failures, anything
    // isAwaitingHuman counts out), issues 1 / 2 / 3 await a merge.
    expect(card(t, "interventions")).toMatchObject({ value: 1, prev: null, better: null });
    // 失败原因按 #1156 的口径不变：三条 land leftForHuman 与 merge 阶段 policy 那条都是等人，不进失败原因；
    // stuck 是失败，归进门槛。 / The failure causes keep #1156's rules: the three land leftForHuman rows and the
    // merge-phase policy one await a human and stay out; stuck is a failure, filed under the gate.
    expect(t.failures.reduce((a, w) => a + w.gate, 0)).toBe(1);
    expect(t.failures.reduce((a, w) => a + w.review + w.limit + w.transient + w.other, 0)).toBe(0);
    expect(t.daily.reduce((a, d) => a + d.failures, 0)).toBe(1);
  });

  it("验收 #1210：介入与失败同口径，满足 isAwaitingHuman 的一律不算——merge 阶段 policy 的按规等人合并与 land（class code）不计，rebase / merge 阶段 class code 的 leftForHuman 与 stuck 计，spark 合计等于值", () => {
    const t = trendsFor({
      ...emptyInput(),
      events: [
        fail(T(8), "merge", { issue: "1", notify: "leftForHuman", class: "policy" }),
        fail(T(9), "land", { issue: "2", notify: "leftForHuman", class: "code" }),
        fail(T(10), "rebase", { issue: "3", notify: "leftForHuman", class: "code" }),
        fail(T(11), "merge", { issue: "4", notify: "leftForHuman", class: "code" }),
        fail(T(12), "gate", { issue: "5", notify: "stuck" }),
      ],
    }, 7, NOW);
    // 人工介入 = 3：议题 3 / 4（rebase / merge 阶段真留给人的 code 失败）与议题 5（stuck）；议题 1（merge
    // 阶段 policy 的按规等人合并，#1185 只排除了 land、#1210 补上）与议题 2（land 留 PR，class 不是 policy
    // 也因 phase 是 land 而算等人）满足 isAwaitingHuman，不算。 / Interventions = 3: issues 3 / 4 (rebase /
    // merge strandings really left to a human, class code) and issue 5 (stuck); issue 1 (a routine merge-phase
    // policy wait — #1185 only excluded land, #1210 closes it) and issue 2 (a PR left at landing; class not
    // policy, yet awaiting because the phase is land) satisfy isAwaitingHuman and don't count.
    expect(card(t, "interventions")).toMatchObject({ value: 3, prev: null, better: null });
    // spark 是逐日议题集合的 size，合计与值一致。 / The spark is each day's issue-set size, totaling the value.
    expect(card(t, "interventions").spark.reduce<number>((a, n) => a + (n ?? 0), 0)).toBe(3);
  });

  it("#1156 评审（#1210 收紧介入）：leftForHuman 只有 phase 为 land 或 class 为 policy 才算等人——rebase 阶段的 code 失败计失败也计介入，merge 阶段的 policy 是等人、不计失败也不计介入", () => {
    // (a) rebase 补救失败（class code）留给人：是真失败，进每日失败数与失败原因（phase rebase 归其他），同时计人工介入。
    // / (a) A failed rebase rescue (class code) left for a human: a real failure, counted in the daily failures and
    // the causes (phase rebase falls under other), and still an intervention.
    const a = trendsFor({ ...emptyInput(), events: [fail(T(10), "rebase", { notify: "leftForHuman", class: "code" })] }, 7, NOW);
    expect(a.daily.reduce((s, d) => s + d.failures, 0)).toBe(1);
    expect(a.failures.reduce((s, w) => s + w.other, 0)).toBe(1);
    expect(a.failures.reduce((s, w) => s + w.gate + w.review + w.limit + w.transient, 0)).toBe(0);
    expect(card(a, "interventions")).toMatchObject({ value: 1 });
    // (b) merge 阶段被 policy 挡下留给人：是等人，不计失败；#1210 起介入与失败同口径，也不计介入。
    // / (b) Held by policy at merge and left for a human: awaiting a human, no failure; since #1210 interventions
    // share the failure rule, not an intervention either.
    const b = trendsFor({ ...emptyInput(), events: [fail(T(10), "merge", { notify: "leftForHuman", class: "policy" })] }, 7, NOW);
    expect(b.daily.reduce((s, d) => s + d.failures, 0)).toBe(0);
    expect(b.failures.reduce((s, w) => s + w.gate + w.review + w.limit + w.transient + w.other, 0)).toBe(0);
    expect(card(b, "interventions")).toMatchObject({ value: 0, prev: null, better: null });
  });

  it("验收 #1156：前一窗口没有可比数据时五张卡的 prev 与 better 都是 null；前窗只有 prAwaitingMerge 也算没有，前窗有活动但介入为 0 仍按数字比较", () => {
    // 当前窗有合并与失败、前窗全空：五张卡 prev / better 全 null（页面写「无前期数据」）。 / The current window
    // merges and fails while the previous one sits empty: every card's prev / better reads null (the page writes
    // "no prior data").
    const active = trendsFor({
      merges: [merge("7", "12", T(12))],
      events: [fail(T(13), "gate")],
      deliveries: [state("7", delId(T(11)))],
      actions: [],
      reverts: [],
    }, 7, NOW);
    for (const key of ["merged", "cycle", "firstPass", "interventions", "revert"] as const) {
      expect(card(active, key)).toMatchObject({ prev: null, better: null });
    }
    expect(card(active, "merged")).toMatchObject({ value: 1 });
    expect(card(active, "interventions")).toMatchObject({ value: 0 });
    // 前窗只有 prAwaitingMerge（既非失败、也非介入来源）→ 仍算没有可比数据。 / A previous window holding only
    // prAwaitingMerge (neither a failure nor an intervention source) still counts as nothing comparable.
    const awaitingOnly = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", T(12))],
      events: [fail(P(3, 9), "land", { notify: "prAwaitingMerge" }), fail(T(13), "gate")],
    }, 7, NOW);
    expect(card(awaitingOnly, "merged")).toMatchObject({ value: 1, prev: null, better: null });
    expect(card(awaitingOnly, "interventions")).toMatchObject({ value: 0, prev: null, better: null });
    // #1185：前窗只有 land 阶段的 leftForHuman（等人合并）不再算介入活动、也不是失败 → 仍算没有可比数据。
    // / #1185: a previous window holding only a land-phase leftForHuman (awaiting a merge) no longer marks
    // intervention activity, nor a failure → still counts as nothing comparable.
    const landOnly = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", T(12))],
      events: [fail(P(3, 9), "land", { notify: "leftForHuman" }), fail(T(13), "gate")],
    }, 7, NOW);
    expect(card(landOnly, "interventions")).toMatchObject({ value: 0, prev: null, better: null });
    expect(card(landOnly, "merged")).toMatchObject({ value: 1, prev: null, better: null });
    // #1210：前窗只有 merge 阶段 policy 的 leftForHuman（按规等人合并）也不再算介入活动、也不是失败 →
    // 仍算没有可比数据。 / #1210: a previous window holding only a merge-phase policy leftForHuman (a routine
    // merge wait) no longer marks intervention activity, nor a failure → still counts as nothing comparable.
    const policyOnly = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", T(12))],
      events: [fail(P(3, 9), "merge", { notify: "leftForHuman", class: "policy" }), fail(T(13), "gate")],
    }, 7, NOW);
    expect(card(policyOnly, "interventions")).toMatchObject({ value: 0, prev: null, better: null });
    expect(card(policyOnly, "merged")).toMatchObject({ value: 1, prev: null, better: null });
    // 对照：前窗有合并（有活动）但介入为 0 → prev 是真实的 0，不写无前期数据。 / The contrast: a previous
    // window with merges (activity) but 0 interventions → prev is a real 0, not "no prior data".
    const quiet = trendsFor({ ...emptyInput(), merges: [merge("7", "12", T(12)), merge("8", "20", P(5, 12))] }, 7, NOW);
    expect(card(quiet, "interventions")).toMatchObject({ value: 0, prev: 0, better: null });
  });

  it("坏时间戳的行按没有处理：不抛错、不计数、不进折线与周汇总", () => {
    const t = trendsFor({
      merges: [{ issue: "7", pr: "12", at: "不是时间" }, merge("7", "13", T(12))],
      events: [{ ...fail(T(10), "gate"), at: "坏" }, fail(T(11), "gate")],
      deliveries: [],
      actions: [{ at: "坏", action: "decide", ok: true }, act(T(12), "decide", true, "7")],
      reverts: [],
    }, 7, NOW);
    expect(card(t, "merged")).toMatchObject({ value: 1, prev: null });
    expect(card(t, "interventions")).toMatchObject({ value: 1 });
    expect(t.failures.reduce((a, w) => a + w.gate, 0)).toBe(1);
    expect(t.daily.reduce((a, d) => a + d.failures, 0)).toBe(1);
  });

  it("days=30：折线 30 个点、窗口放得下更早的合并", () => {
    const t = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "12", NOW - 20 * DAY_MS)],
    }, 30, NOW);
    expect(t.days).toBe(30);
    expect(t.daily).toHaveLength(30);
    expect(card(t, "merged")).toMatchObject({ value: 1 });
  });
});

describe("回滚率卡（#1320）", () => {
  it("窗内 2 合并 1 回滚是 0.5；revert 早于合并不算、PR 号带 # 也对得上、不在 merges 里的回滚号不进分子", () => {
    const t = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "10", T(10)), merge("8", "#11", T(12))],
      reverts: [rev("10", T(11)), rev("#999", T(13))],
    }, 7, NOW);
    // 分母 2（10 与 #11 都算），分子 1（只有 10；999 不在 merges 里、#11 没被回滚）；前窗没有合并 prev null。
    // / Denominator 2 (10 and #11 both), numerator 1 (only 10; 999 isn't among the merges and #11 went
    // un-reverted); the previous window holds no merges so prev reads null.
    expect(card(t, "revert")).toMatchObject({ value: 0.5, prev: null, better: null });
    // revert 早于合并时间不算进分子（回滚不可能发生在合并前，读侧不猜）。 / A revert earlier than its merge
    // never counts into the numerator (a revert can't precede the merge; the reader never guesses).
    const early = trendsFor({ ...emptyInput(), merges: [merge("7", "10", T(10))], reverts: [rev("10", T(9))] }, 7, NOW);
    expect(card(early, "revert")).toMatchObject({ value: 0 });
  });

  it("prev 是前一窗口同口径（恰在 start 的合并只算当前窗），越低越好", () => {
    const start = NOW - 7 * DAY_MS;
    const t = trendsFor({
      ...emptyInput(),
      merges: [
        merge("7", "10", T(10)),
        merge("8", "11", T(12)),
        merge("9", "13", start),
        merge("10", "12", P(6, 10)),
      ],
      reverts: [rev("10", T(13)), rev("12", P(7, 10)), rev("13", P(7, 10))],
    }, 7, NOW);
    // 当前窗 3 合并（恰在 start 的 13 在内）1 回滚 → 1/3；13 的回滚记录（前窗）早于它的合并时间、不进分子。
    // 前窗 1 合并 1 回滚 → 1；1/3 < 1 且回滚率越低越好 → better true。
    // / The current window: 3 merges (13 exactly at start included) with 1 reverted → 1/3; 13's revert record
    // (previous window) sits before its merge time and stays out of the numerator. The previous window: 1 merge
    // 1 revert → 1; 1/3 < 1 and lower is better → better true.
    expect(card(t, "revert")).toMatchObject({ value: 1 / 3, prev: 1, better: true });
  });

  it("spark 按天给当天合并中被回滚的比例，当天没合并是 null；同天回滚（时间不早于合并）算进去", () => {
    // 全用本地钟点构造：13 / 14 / 15 日各有合并，今天 15 日的合并当天就被回滚。 / Built fully in local clock
    // time: merges on the 13th, 14th and 15th, today's (the 15th) reverted the same day.
    const at = (h: number): number => new Date(2026, 0, 15, h).getTime();
    const atd = (d: number, h: number): number => new Date(2026, 0, d, h).getTime();
    const now = at(12);
    const t = trendsFor({
      ...emptyInput(),
      merges: [merge("7", "10", atd(14, 11)), merge("8", "11", atd(13, 10)), merge("9", "12", at(11))],
      reverts: [rev("10", atd(14, 15)), rev("12", at(11))],
    }, 7, now);
    // 13 日 0/1、14 日 1/1、今天 1/1（回滚时间等于合并时间也算），更早没合并是 null。 / The 13th 0/1, the 14th
    // 1/1, today 1/1 (a revert time equal to the merge counts), earlier days without merges read null.
    expect(card(t, "revert").spark).toEqual([null, null, null, null, 0, 1, 1]);
    // 卡的值：当前窗 3 合并 2 回滚 → 2/3；前窗没有合并 prev null。 / The card's value: 3 merges 2 reverted in
    // the current window → 2/3; no previous-window merges so prev reads null.
    expect(card(t, "revert")).toMatchObject({ value: 2 / 3, prev: null, better: null });
  });
});

describe("emptyTrends", () => {
  it("卡片全「—」、spark 空、daily 与 failures 空，days 原样带回", () => {
    const e = emptyTrends(90);
    expect(e.days).toBe(90);
    expect(e.cards.map((c) => c.key)).toEqual(["merged", "cycle", "firstPass", "interventions", "revert"]);
    for (const c of e.cards) {
      expect(c.value).toBeNull();
      expect(c.prev).toBeNull();
      expect(c.better).toBeNull();
      expect(c.spark).toEqual([]);
    }
    expect(e.daily).toEqual([]);
    expect(e.failures).toEqual([]);
  });
});

describe("readTrendsInput", () => {
  it("缺文件回全空，不抛错", () => {
    expect(readTrendsInput(tempDir())).toEqual({ merges: [], events: [], deliveries: [], actions: [], reverts: [] });
  });

  it("好行读出、坏行与不合形状的行跳过；交付历史带进来", () => {
    const root = tempDir();
    const dir = join(root, ".sandcastle/logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "merges.jsonl"), [
      JSON.stringify(merge("7", "12", T(11))),
      "{broken",
      JSON.stringify({ issue: "7", pr: "13" }),
      "",
    ].join("\n"));
    writeFileSync(join(dir, "events.jsonl"), [
      JSON.stringify(fail(T(10), "gate", { delivery: delId(T(9)) })),
      "]]",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "console-actions.jsonl"), [
      JSON.stringify(act(T(12))),
      JSON.stringify(act(T(13), "decide", true, "9")),
      JSON.stringify({ at: iso(T(12, 30)), action: "decide" }),
      JSON.stringify({ at: iso(T(14)), action: "decide", ok: true, target: 9 }),
      "not json",
      "",
    ].join("\n"));
    saveDeliveryState(root, state("7", delId(T(9)), { attempt: 2, attempts: 2 }));
    const input = readTrendsInput(root);
    expect(input.merges).toEqual([merge("7", "12", T(11))]);
    expect(input.events).toHaveLength(1);
    expect(input.events[0]?.delivery).toBe(delId(T(9)));
    // target 可缺、是字符串的照读；缺失 ok 的行与 target 不是字符串的行按坏行跳过（#1156）。
    // / target is optional and a string one reads through; a row missing ok and one whose target isn't a string
    // both skip as broken (#1156).
    expect(input.actions).toEqual([act(T(12)), act(T(13), "decide", true, "9")]);
    expect(input.deliveries).toHaveLength(1);
    expect(input.deliveries[0]?.delivery).toBe(delId(T(9)));
    expect(input.deliveries[0]?.attempt).toBe(2);
  });

  it("maxBytes 注入：merges 超限时只留末尾的整行", () => {
    const root = tempDir();
    const dir = join(root, ".sandcastle/logs");
    mkdirSync(dir, { recursive: true });
    const a = JSON.stringify(merge("7", "12", T(9)));
    const b = JSON.stringify(merge("7", "13", T(11)));
    writeFileSync(join(dir, "merges.jsonl"), `${a}\n${b}\n`);
    // 上限卡在两行之间：首行随截断丢掉，只剩末尾整行。 / The cap lands between the lines: the first drops with the truncation, only the trailing whole line stays.
    const input = readTrendsInput(root, a.length + 2);
    expect(input.merges).toEqual([merge("7", "13", T(11))]);
  });
});
