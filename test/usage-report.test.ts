// 用量命令（#373 子议题 2，#390）：summarizeUsage 把 usage.jsonl 的记录按议题 / 按本地日 / 按阶段折算成 token 汇总
// （口径与花费上限一致：recordTokens，models 明细不重复相加、limited 也计），renderUsage 渲染成终端表格（配了
// 上限的合计行带占比、没配写 —）。summarizeSizing / renderSizing 另出「预估 vs 实际」一段（#783：每个有 estimate
// 的议题对照会话数 / 峰值 / 预算收尾，再按议题类型汇总超预算前 5）。usage 命令只读不写（ADR 0009）：议题号非数字退出码 1、
// 没有记录只提示退出码 0，项目配置的 spendLimit 尽力读（读不到当没配），测试都注入 loadProject，避免动态读到本仓库真实的 .sandcastle 配置。
// The usage command (sub-ticket 2 of #373, #390): summarizeUsage folds usage.jsonl records into token totals by
// ticket / local day / phase (counted as the spend caps count: recordTokens, the models detail never double-added,
// limited ones included) and renderUsage draws the terminal table (total rows carry a cap ratio when the cap is set,
// — otherwise). summarizeSizing / renderSizing add an estimate-vs-actual section (#783: one pair per ticket with an
// estimate — sessions / peak / budget wraps — then the top-5 ticket types by over-budget tickets). The usage command is
// read-only (ADR 0009): a non-numeric issue exits 1, no records only notes with
// exit 0, and the config's spendLimit is read best-effort (unreadable counts as unset); tests inject loadProject so
// this repo's real .sandcastle config is never read dynamically.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Phase, UsageRecord } from "../src/models.ts";
import { renderSizing, renderUsage, summarizeSizing, summarizeUsage, usage } from "../src/usage-report.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

beforeEach(() => {
  setTermLanguage("zh", {});
});
afterEach(() => {
  setTermLanguage("zh", {});
  vi.restoreAllMocks();
  // usage 会设 process.exitCode，测完还原，别影响 vitest 自己的退出码。 / usage sets process.exitCode; restore it so vitest's own exit code is unaffected.
  process.exitCode = 0;
});

/** 相对今天偏移 offsetDays 的本地时刻的 ISO 串（at 是 UTC ISO，本地日由它折算），跨日测试不受时区影响。 / An ISO string at a local instant offset from today (at is UTC ISO; the local day comes back out of it), so cross-day tests ignore the timezone. */
const localIso = (offsetDays: number, hour = 0): string => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, hour, 1).toISOString();
};

/** 相对今天偏移 offsetDays 的本地日期串（YYYY-MM-DD，和 daySpend 的本地日口径一致）。 / The local date string (YYYY-MM-DD) offset from today, on daySpend's local-date basis. */
const dayStr = (offsetDays: number): string => {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 造一条用量记录，只写读取和折算要用的字段。 / Make one usage record with only the fields reading and counting use. */
const rec = (o: { at: string; issue: string; phase: Phase; input?: number; cacheRead?: number; limited?: boolean; models?: UsageRecord["models"]; handoff?: boolean; warmup?: number; stopBlocked?: number; peak?: number; estimate?: UsageRecord["estimate"]; budgetWrap?: boolean; soft?: number }): UsageRecord => ({
  run: "r", profile: "p", model: "m", sessions: 1,
  input: o.input ?? 0, cacheCreation: 0, cacheRead: o.cacheRead ?? 0, output: 0, peak: o.peak ?? 0,
  at: o.at, issue: o.issue, phase: o.phase, ...(o.limited ? { limited: true } : {}), ...(o.models ? { models: o.models } : {}),
  ...(o.handoff !== undefined ? { handoff: o.handoff } : {}), ...(o.warmup !== undefined ? { warmup: o.warmup } : {}),
  ...(o.stopBlocked !== undefined ? { stopBlocked: o.stopBlocked } : {}),
  ...(o.estimate !== undefined ? { estimate: o.estimate } : {}), ...(o.budgetWrap !== undefined ? { budgetWrap: o.budgetWrap } : {}), ...(o.soft !== undefined ? { soft: o.soft } : {}),
});

/** 造一个预估大小（#781 的 TicketEstimate）：lines / kind / checks 不传就是没写（老记录形态，#836 按 code / 0 折算）。 / Make one size estimate (#781's TicketEstimate): lines / kind / checks absent means none recorded (older-record shape, #836 folds it to code / 0). */
const est = (o: { change?: number; criteria?: number; lines?: number; fallback?: boolean; kind?: "code" | "verify"; checks?: number } = {}): UsageRecord["estimate"] =>
  ({ change: o.change ?? 2, criteria: o.criteria ?? 3, ...(o.lines !== undefined ? { lines: o.lines } : {}), ...(o.kind !== undefined ? { kind: o.kind } : {}), ...(o.checks !== undefined ? { checks: o.checks } : {}), fallback: o.fallback ?? false });

/** 造一个议题的 implement 记录：sessions 条（每条 peak 递增），前 wraps 条带 budgetWrap: true，每条都带同一个预估。 / Make one ticket's implement records: `sessions` of them (peaks stepping up), the first `wraps` carrying budgetWrap: true, all with the same estimate. */
const ticketRecs = (issue: string, e: UsageRecord["estimate"], sessions: number, wraps = 0): UsageRecord[] =>
  Array.from({ length: sessions }, (_, i) =>
    rec({ at: localIso(0), issue, phase: "implement", input: 1000, peak: 10_000 * (i + 1), estimate: e, budgetWrap: i < wraps ? true : undefined }));

/** 三议题两天的样例：390 两个阶段两天、含一条只有 models 明细的和一条 limited 的；391 一个阶段。 / A sample over two tickets and two days: 390 in two phases across two days, one models-only record and one limited among them; 391 in one phase. */
const sample = (): UsageRecord[] => [
  rec({ at: localIso(0), issue: "390", phase: "prep", input: 1000 }),
  rec({ at: localIso(0), issue: "390", phase: "implement", input: 2000, cacheRead: 500 }),
  // models 有合计就取它，主行 40000 不再相加（budget.recordTokens 的口径）。 / models carries the totals, so the main line's 40000 is never added (budget.recordTokens's counting).
  rec({ at: localIso(-1), issue: "390", phase: "implement", input: 40000, models: [
    { model: "m1", input: 1000, cacheCreation: 0, cacheRead: 0, output: 0 },
    { model: "m2", input: 500, cacheCreation: 0, cacheRead: 0, output: 0 },
  ] }),
  rec({ at: localIso(0), issue: "391", phase: "review", input: 700, limited: true }),
];

describe("summarizeUsage", () => {
  it("按议题、按阶段、按本地日合计；token 口径与上限一致（models 不重复相加、limited 也计），议题按议题号升序、阶段按 PHASES 顺序（验收标准 1）", () => {
    const s = summarizeUsage(sample(), {});
    expect(s.tickets.map((t) => t.issue)).toEqual(["390", "391"]);
    expect(s.tickets[0]).toMatchObject({ issue: "390", total: 5000 });
    expect(s.tickets[0]!.phases).toEqual([
      { phase: "prep", tokens: 1000 },
      // implement 拆首次 / 续接（#778）：样例全是无 handoff 的老记录，只出「首次」一行；没 warmup 不写中位数
      // implement split into first / resumed (#778): the sample is all older records without handoff, so only the "first" row; no warmup means no median
      { phase: "implement", tokens: 4000, label: "implement 首次" },
    ]);
    expect(s.tickets[1]).toMatchObject({ issue: "391", total: 700 });
    expect(s.tickets[1]!.phases).toEqual([{ phase: "review", tokens: 700 }]);
    expect(s.days).toEqual([
      { day: dayStr(-1), tokens: 1500 },
      { day: dayStr(0), tokens: 4200 },
    ]);
  });

  it("带议题号只汇总这个议题：它的各阶段用量和各天合计（验收标准 1）", () => {
    const s = summarizeUsage(sample(), {}, "390");
    expect(s.tickets.map((t) => t.issue)).toEqual(["390"]);
    expect(s.tickets[0]!.phases).toEqual([
      { phase: "prep", tokens: 1000 },
      { phase: "implement", tokens: 4000, label: "implement 首次" },
    ]);
    expect(s.days).toEqual([
      { day: dayStr(-1), tokens: 1500 },
      { day: dayStr(0), tokens: 3500 },
    ]);
  });

  it("implement 按 handoff 拆首次 / 续接两行（验收标准 3）：handoff === true 算续接，老记录（无字段）和 false 都算首次；各桶带 warmup 中位数（偶数取中间两数平均、奇数取中间那个，没有 warmup 的记录不进中位数）；只有一桶有记录时只输出那一行", () => {
    const rs = [
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, warmup: 3000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 2000, handoff: false, warmup: 5000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 4000, handoff: true, warmup: 1000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 8000, handoff: true }),
    ];
    const s = summarizeUsage(rs, {}, "1");
    // 首次 1000 + 2000，warmup [3000, 5000] 偶数个 → 4000；续接 4000 + 8000，warmup [1000]（没 warmup 的 8000 不进）→ 1000
    expect(s.tickets[0]!.phases).toEqual([
      { phase: "implement", tokens: 3000, label: "implement 首次", warmupMedian: 4000 },
      { phase: "implement", tokens: 12000, label: "implement 续接", warmupMedian: 1000 },
    ]);
    expect(s.tickets[0]!.total).toBe(15000);
    // 奇数个取中间：续接再来一条 warmup 5000 → [1000, 5000, 7000] → 5000；只有续接桶有记录时只出续接一行
    const resumedOnly = summarizeUsage([
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 10, handoff: true, warmup: 1000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 20, handoff: true, warmup: 5000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 30, handoff: true, warmup: 7000 }),
    ], {}, "1");
    expect(resumedOnly.tickets[0]!.phases).toEqual([
      { phase: "implement", tokens: 60, label: "implement 续接", warmupMedian: 5000 },
    ]);
    // 两桶都没 warmup：不写 warmupMedian
    const noWarmup = summarizeUsage([
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 10 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 20, handoff: true }),
    ], {}, "1");
    expect(noWarmup.tickets[0]!.phases).toEqual([
      { phase: "implement", tokens: 10, label: "implement 首次" },
      { phase: "implement", tokens: 20, label: "implement 续接" },
    ]);
  });

  it("stopBlocked 按阶段累加（#847）：同阶段各条相加、implement 首次 / 续接分开；同一桶里老记录（无字段）按 0 与新记录累加不混进 NaN，0 不写字段（验收标准 2）", () => {
    const rs = [
      rec({ at: localIso(0), issue: "1", phase: "prep", input: 1000 }),
      // implement 首次桶里老记录（无 stopBlocked 字段）与新记录混着：老记录按 0，不把 NaN 带进合计。 / The implement-first bucket mixes an older record (no stopBlocked field) with new ones: the older one counts as 0 and keeps NaN out of the sum.
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 2000, stopBlocked: 2 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 4000, stopBlocked: 1 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 8000, handoff: true, stopBlocked: 5 }),
    ];
    const s = summarizeUsage(rs, {}, "1");
    expect(s.tickets[0]!.phases).toEqual([
      // prep 那条没有 stopBlocked 字段（老记录按 0），0 不写进阶段行。 / The prep record has no stopBlocked field (older records count as 0), and 0 stays out of the row.
      { phase: "prep", tokens: 1000 },
      { phase: "implement", tokens: 7000, label: "implement 首次", stopBlocked: 3 },
      { phase: "implement", tokens: 8000, label: "implement 续接", stopBlocked: 5 },
    ]);
  });
});

describe("summarizeSizing", () => {
  it("按议题对照预估与实际：会话数、最大峰值、预算收尾次数；预估取最后一条带 estimate 的 implement 记录，非 implement 记录不算（验收标准 1）", () => {
    const s = summarizeSizing([
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, peak: 50_000, estimate: est({ criteria: 3, change: 2, lines: 150 }) }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 2000, peak: 120_000, budgetWrap: true, soft: 100_000 }),
      // 最后一条带 estimate 的赢：议题 2 的预估取第二条（标准 5），第一条的不算
      rec({ at: localIso(0), issue: "2", phase: "implement", input: 1000, peak: 10_000, estimate: est({ criteria: 1, change: 1, lines: 50 }) }),
      rec({ at: localIso(0), issue: "2", phase: "implement", input: 2000, peak: 20_000, estimate: est({ criteria: 5, change: 3, lines: 700 }) }),
      // 非 implement 记录：即使带了 estimate 也不进对照
      rec({ at: localIso(0), issue: "2", phase: "review", input: 500, estimate: est() }),
      rec({ at: localIso(0), issue: "3", phase: "implement", input: 1000, peak: 30_000, estimate: est({ criteria: 1, change: 1, lines: 50 }) }),
    ]);
    expect(s.tickets.map((tk) => tk.issue)).toEqual(["1", "2", "3"]);
    expect(s.tickets[0]).toEqual({ issue: "1", estimate: { change: 2, criteria: 3, lines: 150, fallback: false }, kind: "code", checks: 0, sessions: 2, peak: 120_000, budgetWraps: 1, over: true });
    expect(s.tickets[1]).toEqual({ issue: "2", estimate: { change: 3, criteria: 5, lines: 700, fallback: false }, kind: "code", checks: 0, sessions: 2, peak: 20_000, budgetWraps: 0, over: true });
    // 一次完成（会话 1、没收尾）不算超预算
    expect(s.tickets[2]).toEqual({ issue: "3", estimate: { change: 1, criteria: 1, lines: 50, fallback: false }, kind: "code", checks: 0, sessions: 1, peak: 30_000, budgetWraps: 0, over: false });
  });

  it("limited 记录不计会话数、峰值和预算收尾，但它的 estimate 可以当预估来源；首次与续接（handoff）合起来算会话数（验收标准 1）", () => {
    // limited 那条 peak 更大：若把它数进峰值 / 会话数，断言就会变红
    const s = summarizeSizing([
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, peak: 200_000, limited: true, estimate: est({ criteria: 2, change: 1, lines: 10 }) }),
      // 续接记录没有 estimate（老会话重跑），照样计入会话数和峰值
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 2000, peak: 120_000, budgetWrap: true }),
    ]);
    expect(s.tickets).toEqual([{ issue: "1", estimate: { change: 1, criteria: 2, lines: 10, fallback: false }, kind: "code", checks: 0, sessions: 1, peak: 120_000, budgetWraps: 1, over: true }]);

    const resumed = summarizeSizing([
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, peak: 60_000, estimate: est({ criteria: 1, change: 1, lines: 20 }) }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 2000, peak: 70_000, handoff: true }),
    ]);
    expect(resumed.tickets[0]).toMatchObject({ sessions: 2, peak: 70_000, budgetWraps: 0, over: true });
  });

  it("没有 estimate 的议题不进这一段（会话数、峰值再多也不出现）；整组没有带 estimate 的记录时 tickets 为空、renderSizing 返回空串（验收标准 1、3）", () => {
    const s = summarizeSizing([rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, peak: 900_000, budgetWrap: true })]);
    expect(s.tickets).toEqual([]);
    expect(s.buckets).toEqual([]);
    expect(renderSizing(s)).toBe("");
  });

  it("老记录的 estimate 没有 kind / checks：按 code、checks 0 计；运行时读回的 kind 是不认识的值也按 code（#836 验收标准 2）", () => {
    // 模拟 usage.jsonl 原样读回的 JSON：kind 是任意串（类型断言只为构造坏数据，运行时才见得到）。
    // Simulates JSON read back verbatim from usage.jsonl: kind is an arbitrary string (the cast only builds hostile data the runtime may see).
    const badKind = JSON.parse(JSON.stringify(est({ criteria: 2, change: 1, lines: 100, kind: "code", checks: 3 })));
    badKind.kind = "client";
    const s = summarizeSizing([
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, estimate: est({ criteria: 2, change: 1, lines: 100 }) }),
      rec({ at: localIso(0), issue: "2", phase: "implement", input: 1000, estimate: badKind }),
    ]);
    expect(s.tickets.map((tk) => tk.kind)).toEqual(["code", "code"]);
    // checks 是独立字段：老记录没有按 0，坏 kind 的那条写了几就还是几
    expect(s.tickets.map((tk) => tk.checks)).toEqual([0, 3]);
    expect(s.verify).toBeUndefined();
  });

  it("议题类型按标准数 / Change 行数 / 行数桶 / 兜底分组：给议题数、超预算数与占比，按超预算议题数降序、同数按占比降序，取前 5（验收标准 2）", () => {
    const s = summarizeSizing([
      ...ticketRecs("11", est({ criteria: 3, change: 2, lines: 150 }), 1),
      ...ticketRecs("12", est({ criteria: 3, change: 2, lines: 150 }), 2),
      ...ticketRecs("13", est({ criteria: 3, change: 2, lines: 150 }), 1, 1),
      ...ticketRecs("21", est({ criteria: 5, change: 4, lines: 900, fallback: true }), 2),
      ...ticketRecs("22", est({ criteria: 5, change: 4, lines: 900, fallback: true }), 2),
      ...ticketRecs("31", est({ criteria: 1, change: 1, lines: 400 }), 2),
      ...ticketRecs("32", est({ criteria: 1, change: 1, lines: 400 }), 2),
      ...ticketRecs("41", est({ criteria: 7, change: 5, lines: 500 }), 2),
      ...ticketRecs("42", est({ criteria: 7, change: 5, lines: 500 }), 2),
      ...ticketRecs("43", est({ criteria: 7, change: 5, lines: 500 }), 1),
      ...ticketRecs("44", est({ criteria: 7, change: 5, lines: 500 }), 1),
      ...ticketRecs("51", est({ criteria: 2, change: 1 }), 1),
      ...ticketRecs("61", est({ criteria: 9, change: 9, lines: 50 }), 1),
    ]);
    // 同为超预算 2：占比高的在前（B/C 100% > A 2/3 > D 2/4）；议题 61 那组（0 超）被前 5 截掉
    expect(s.buckets).toEqual([
      { criteria: 5, change: 4, band: ">800", fallback: true, tickets: 2, over: 2 },
      { criteria: 1, change: 1, band: "≤400", fallback: false, tickets: 2, over: 2 },
      { criteria: 3, change: 2, band: "≤200", fallback: false, tickets: 3, over: 2 },
      { criteria: 7, change: 5, band: "≤800", fallback: false, tickets: 4, over: 2 },
      { criteria: 2, change: 1, band: "unknown", fallback: false, tickets: 1, over: 0 },
    ]);
    expect(s.buckets.some((b) => b.criteria === 9)).toBe(false);
  });

  it("行数分桶边界：200→≤200、201→≤400、800→≤800、801→>800、没写 lines→unknown（验收标准 2）", () => {
    const s = summarizeSizing([200, 201, 800, 801, undefined].map((lines, i) =>
      rec({ at: localIso(0), issue: String(i + 1), phase: "implement", input: 1000, estimate: est({ criteria: 1, change: i + 1, lines }) })));
    expect(s.buckets.map((b) => b.band)).toEqual(["≤200", "≤400", "≤800", ">800", "unknown"]);
  });

  it("议题类型前 5 只用 code 议题算，verify 议题单独一组：议题数 / 超预算数与占比 / checks 范围（#836 验收标准 1）", () => {
    const records = [
      // verify 议题两个（同一个议题型，若不过滤会并成一组挤进前 5）：3 号超预算、4 号一次完成
      ...ticketRecs("3", est({ criteria: 9, change: 9, lines: 900, kind: "verify", checks: 4 }), 2),
      ...ticketRecs("4", est({ criteria: 9, change: 9, lines: 900, kind: "verify", checks: 2 }), 1),
      // code 议题一组，两个都超预算
      ...ticketRecs("1", est({ criteria: 3, change: 2, lines: 150 }), 2),
      ...ticketRecs("2", est({ criteria: 3, change: 2, lines: 150 }), 1, 1),
    ];
    const s = summarizeSizing(records);
    expect(s.buckets).toEqual([{ criteria: 3, change: 2, band: "≤200", fallback: false, tickets: 2, over: 2 }]);
    expect(s.verify).toEqual({ tickets: 2, over: 1, share: 0.5, minChecks: 2, maxChecks: 4 });
    // 带议题号时不出 verify 组
    expect(summarizeSizing(records, "3").verify).toBeUndefined();
  });

  it("没有 verify 议题时没有这一组（undefined，#836 验收标准 1）", () => {
    const s = summarizeSizing([...ticketRecs("1", est({ criteria: 3, change: 2, lines: 150, kind: "code", checks: 0 }), 2)]);
    expect(s.verify).toBeUndefined();
  });

  it("带议题号：只汇总这个议题、议题类型汇总为空（验收标准 3）", () => {
    const s = summarizeSizing([
      ...ticketRecs("1", est({ criteria: 3, change: 2, lines: 150 }), 2),
      ...ticketRecs("2", est({ criteria: 1, change: 1, lines: 50 }), 1),
    ], "1");
    expect(s.issue).toBe("1");
    expect(s.tickets.map((tk) => tk.issue)).toEqual(["1"]);
    expect(s.buckets).toEqual([]);
  });
});

describe("renderSizing", () => {
  it("渲染：每个有预估的议题一行（超预算标 ← 超预算），议题类型桶带兜底标记、未知行数和占比（验收标准 2、3）", () => {
    const s = summarizeSizing([
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, peak: 50_000, estimate: est({ criteria: 3, change: 2, lines: 150 }) }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 2000, peak: 120_000, budgetWrap: true }),
      rec({ at: localIso(0), issue: "2", phase: "implement", input: 1000, peak: 30_000, estimate: est({ criteria: 1, change: 1 }) }),
      rec({ at: localIso(0), issue: "3", phase: "implement", input: 1000, peak: 40_000, estimate: est({ criteria: 5, change: 4, lines: 900, fallback: true }) }),
      rec({ at: localIso(0), issue: "3", phase: "implement", input: 1000, peak: 45_000, estimate: est({ criteria: 5, change: 4, lines: 900, fallback: true }) }),
      rec({ at: localIso(0), issue: "4", phase: "implement", input: 1000, peak: 50_000, estimate: est({ criteria: 5, change: 4, lines: 900, fallback: true }) }),
      rec({ at: localIso(0), issue: "4", phase: "implement", input: 1000, peak: 55_000, estimate: est({ criteria: 5, change: 4, lines: 900, fallback: true }) }),
    ]);
    const out = renderSizing(s);
    expect(out.split("\n")[0]).toContain("预估 vs 实际");
    expect(out).toMatch(/^#1  预估 标准 3 \/ Change 2 \/ 150 行  实际 会话 2 \/ 峰值 120\.0k \/ 预算收尾 1  ← 超预算$/m);
    expect(out).toMatch(/^#2  预估 标准 1 \/ Change 1 \/ 行数未知  实际 会话 1 \/ 峰值 30\.0k \/ 预算收尾 0$/m);
    expect(out).toContain("议题类型（超预算最多的前 5，只算 code 议题）：");
    expect(out).toMatch(/^  标准 5 \/ Change 4 \/ >800 行（兜底）  2 议题 · 超预算 2（100%）$/m);
    expect(out).toMatch(/^  标准 3 \/ Change 2 \/ ≤200 行  1 议题 · 超预算 1（100%）$/m);
    expect(out).toMatch(/^  标准 1 \/ Change 1 \/ 行数未知  1 议题 · 超预算 0（0%）$/m);
  });

  it("verify 议题的行标 verify checks=N、议题类型标题注明只算 code 议题、后面接 verify 组一行（#836 验收标准 1）", () => {
    const s = summarizeSizing([
      ...ticketRecs("5", est({ criteria: 2, change: 1, lines: 100, kind: "verify", checks: 3 }), 2),
      rec({ at: localIso(0), issue: "6", phase: "implement", input: 1000, peak: 40_000, estimate: est({ criteria: 1, change: 1, kind: "verify", checks: 1 }) }),
      rec({ at: localIso(0), issue: "7", phase: "implement", input: 1000, peak: 50_000, budgetWrap: true, estimate: est({ criteria: 3, change: 2, lines: 150 }) }),
    ]);
    const out = renderSizing(s);
    expect(out).toMatch(/^#5  预估 标准 2 \/ Change 1 \/ 100 行  verify checks=3  实际 会话 2 \/ 峰值 20\.0k \/ 预算收尾 0  ← 超预算$/m);
    expect(out).toContain("议题类型（超预算最多的前 5，只算 code 议题）：");
    expect(out).toContain("verify 议题：2 议题 · 超预算 1（50%）· checks 1–3");
    // 没有 verify 议题时这一组不渲染
    const none = renderSizing(summarizeSizing([rec({ at: localIso(0), issue: "8", phase: "implement", input: 1000, estimate: est({}) })]));
    expect(none).not.toContain("verify");
  });

  it("只有 verify 议题（没有 code 议题）时不出议题类型标题、只出 verify 组一行（#836 验收标准 1）", () => {
    const out = renderSizing(summarizeSizing([rec({ at: localIso(0), issue: "9", phase: "implement", input: 1000, estimate: est({ criteria: 1, change: 1, lines: 50, kind: "verify", checks: 2 }) })]));
    expect(out).toMatch(/^#9  预估 标准 1 \/ Change 1 \/ 50 行  verify checks=2  实际 会话 1 \/ 峰值 0\.0k \/ 预算收尾 0$/m);
    expect(out).not.toContain("议题类型（超预算最多的前 5，只算 code 议题）：");
    expect(out).toContain("verify 议题：1 议题 · 超预算 0（0%）· checks 2–2");
  });

  it("英文文案（setTermLanguage(\"en\")）：标题、行标签与议题类型（验收标准 3）", () => {
    setTermLanguage("en", {});
    try {
      const s = summarizeSizing([
        rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, peak: 120_000, budgetWrap: true, estimate: est({ criteria: 3, change: 2, lines: 150 }) }),
        rec({ at: localIso(0), issue: "2", phase: "implement", input: 1000, peak: 30_000, estimate: est({ criteria: 1, change: 1 }) }),
      ]);
      const out = renderSizing(s);
      expect(out.split("\n")[0]).toContain("Estimate vs actual");
      expect(out).toMatch(/^#1  estimate criteria 3 \/ Change 2 \/ 150 lines  actual sessions 1 \/ peak 120\.0k \/ budget wraps 1  ← over budget$/m);
      expect(out).toContain("Ticket types (top 5 by over-budget tickets, code tickets only):");
      expect(out).toMatch(/^  criteria 1 \/ Change 1 \/ lines unknown  1 tickets · over budget 0 \(0%\)$/m);
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("英文文案：verify 行标注、verify 组一行与只算 code 议题的标题（#836 验收标准 2）", () => {
    setTermLanguage("en", {});
    try {
      const s = summarizeSizing([
        ...ticketRecs("5", est({ criteria: 2, change: 1, lines: 100, kind: "verify", checks: 3 }), 2),
        rec({ at: localIso(0), issue: "7", phase: "implement", input: 1000, estimate: est({ criteria: 3, change: 2, lines: 150 }) }),
      ]);
      const out = renderSizing(s);
      expect(out).toMatch(/^#5  estimate criteria 2 \/ Change 1 \/ 100 lines  verify checks=3  actual sessions 2 \/ peak 20\.0k \/ budget wraps 0  ← over budget$/m);
      expect(out).toContain("Ticket types (top 5 by over-budget tickets, code tickets only):");
      expect(out).toContain("verify tickets: 1 tickets · over budget 1 (100%) · checks 3–3");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("renderUsage", () => {
  it("每个议题一行合计加各阶段一行，每天一行合计；配了上限写占比、四舍五入到整数（验收标准 1）", () => {
    const out = renderUsage(summarizeUsage(sample(), { ticketTokens: 10_000, dayTokens: 8400 }));
    const lines = out.split("\n");
    expect(lines.filter((l) => l.startsWith("#390")).join("\n")).toContain("#390  合计 5.0k（50%）");
    // implement 拆成「首次」一行（#778）：label 比 10 字符长，显式空格不靠 padEnd；没 warmup 中位数写 ASCII -
    // implement renders as a "first" row (#778): the label outgrows 10 chars, an explicit space instead of padEnd; no warmup median reads ASCII -
    expect(out).toMatch(/^  implement 首次 4\.0k  warmup 中位 -$/m);
    expect(lines.filter((l) => l.startsWith(dayStr(0))).join("\n")).toContain(`${dayStr(0)}  4.2k（50%）`);
    // -1 天 1500 / 8400 = 17.9% → 18%。 / Day -1: 1500 / 8400 = 17.9% → 18%.
    expect(lines.filter((l) => l.startsWith(dayStr(-1))).join("\n")).toContain(`${dayStr(-1)}  1.5k（18%）`);
  });

  it("没配上限的合计行写 —（验收标准 1）", () => {
    const out = renderUsage(summarizeUsage(sample(), {}));
    expect(out).toContain("#390  合计 5.0k（—）");
    expect(out).toContain(`${dayStr(0)}  4.2k（—）`);
    expect(out).not.toContain("%");
  });

  it("implement 首次 / 续接两行各带 warmup 中位数；其他阶段行保持原样（验收标准 3）", () => {
    const rs = [
      rec({ at: localIso(0), issue: "1", phase: "prep", input: 1000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, warmup: 3054 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 4000, handoff: true, warmup: 120_000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 8000, handoff: true, warmup: 180_000 }),
    ];
    const out = renderUsage(summarizeUsage(rs, {}));
    expect(out).toMatch(/^  prep\s+1\.0k$/m);
    expect(out).toMatch(/^  implement 首次 1\.0k  warmup 中位 3\.1k$/m);
    // 续接 warmup [120000, 180000] 偶数个 → 150.0k
    expect(out).toMatch(/^  implement 续接 12\.0k  warmup 中位 150\.0k$/m);
  });

  it("英文文案：implement first / implement resumed 与 warmup median（验收标准 3）", () => {
    setTermLanguage("en", {});
    try {
      const rs = [
        rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, warmup: 3054 }),
        rec({ at: localIso(0), issue: "1", phase: "implement", input: 4000, handoff: true }),
      ];
      const out = renderUsage(summarizeUsage(rs, {}));
      expect(out).toMatch(/^  implement first 1\.0k  warmup median 3\.1k$/m);
      expect(out).toMatch(/^  implement resumed 4\.0k  warmup median -$/m);
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("阶段行在 stopBlocked > 0 时行尾标 Stop 拦截次数（#847）：=0 不出现、prep 行保持原样（验收标准 2）", () => {
    const rs = [
      rec({ at: localIso(0), issue: "1", phase: "prep", input: 1000 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, stopBlocked: 2 }),
      rec({ at: localIso(0), issue: "1", phase: "implement", input: 4000, handoff: true, stopBlocked: 3 }),
    ];
    const out = renderUsage(summarizeUsage(rs, {}));
    expect(out).toMatch(/^  implement 首次 1\.0k  warmup 中位 -  Stop 拦截 2 次$/m);
    expect(out).toMatch(/^  implement 续接 4\.0k  warmup 中位 -  Stop 拦截 3 次$/m);
    expect(out).toMatch(/^  prep\s+1\.0k$/m);
    expect(out).toContain("Stop 拦截");
  });

  it("英文文案：stop blocked N（验收标准 2）", () => {
    setTermLanguage("en", {});
    try {
      const rs = [
        rec({ at: localIso(0), issue: "1", phase: "prep", input: 1000 }),
        rec({ at: localIso(0), issue: "1", phase: "implement", input: 1000, stopBlocked: 2 }),
      ];
      const out = renderUsage(summarizeUsage(rs, {}));
      expect(out).toMatch(/^  implement first 1\.0k  warmup median -  stop blocked 2$/m);
      expect(out).toMatch(/^  prep\s+1\.0k$/m);
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("usage 命令", () => {
  /** 抛错的 loadProject：注入它，避免 usage 动态读到本仓库真实的 .sandcastle 配置。 / A throwing loadProject: injected so usage never dynamically reads this repo's real .sandcastle config. */
  const noConfig = async (): Promise<never> => {
    throw new Error("no project config in tests");
  };
  /** 配了上限的注入。 / Injection with both caps set. */
  const withCaps = async () => ({ spendLimit: { ticketTokens: 10_000, dayTokens: 8400 } });

  const write = (root: string, records: readonly UsageRecord[]) => {
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(join(root, ".sandcastle", "logs", "usage.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "usage-"));
    dirs.push(d);
    return d;
  };
  const run = async (args: readonly string[], root: string, loadProject = noConfig as () => Promise<unknown>) => {
    // vitest 4 里重复 vi.spyOn 不清调用记录，同一个 it 里跑两次时先 mockClear，行为与 v3 一致。
    // In vitest 4 re-spying keeps old calls; mockClear first so a second run inside one it behaves like v3.
    const log = vi.spyOn(console, "log").mockClear().mockImplementation(() => {});
    await usage(args, root, { loadProject: loadProject as () => Promise<{ spendLimit?: { ticketTokens?: number; dayTokens?: number } }> });
    return log.mock.calls.map((c) => c.join(" ")).join("\n");
  };

  it("不带议题号列出每个议题和各天，带议题号只列这个议题，退出码 0（验收标准 1）", async () => {
    const root = tmp();
    write(root, sample());
    const all = await run([], root);
    expect(all).toContain("#390  合计 5.0k（—）");
    expect(all).toContain("#391  合计 0.7k（—）");
    expect(all).toMatch(/^  review\s+0\.7k$/m);
    expect(all.split("\n").filter((l) => l.startsWith(dayStr(0))).join("\n")).toContain(`${dayStr(0)}  4.2k（—）`);
    expect(process.exitCode ?? 0).toBe(0);

    const one = await run(["391"], root);
    expect(one).toContain("#391");
    expect(one).not.toContain("#390");
    expect(one).toMatch(/^  review\s+0\.7k$/m);
    expect(one.split("\n").filter((l) => l.startsWith(dayStr(0))).join("\n")).toContain(`${dayStr(0)}  0.7k（—）`);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("配了上限：注入的 loadProject 读出 spendLimit，占比跟着上限走（验收标准 1）", async () => {
    const root = tmp();
    write(root, sample());
    const out = await run([], root, withCaps);
    expect(out).toContain("#390  合计 5.0k（50%）");
    expect(out.split("\n").filter((l) => l.startsWith(dayStr(0))).join("\n")).toContain(`${dayStr(0)}  4.2k（50%）`);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("议题号非数字：报错、退出码 1、不打印表格（验收标准 1）", async () => {
    const root = tmp();
    write(root, sample());
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await usage(["abc"], root, { loadProject: noConfig });
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("议题号");
    expect(log).not.toHaveBeenCalled();
  });

  it("没有记录：只提示、退出码 0（usage.jsonl 不存在和议题号没有记录两种）", async () => {
    const empty = await run([], tmp());
    expect(empty).toContain("没有用量记录");
    expect(process.exitCode ?? 0).toBe(0);

    const root = tmp();
    write(root, sample());
    const none = await run(["999"], root);
    expect(none).toContain("没有用量记录");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("英文文案（setTermLanguage(\"en\")）：标题、合计、按天、占比括号和空记录提示（验收标准 1）", async () => {
    setTermLanguage("en", {});
    const out = renderUsage(summarizeUsage(sample(), { ticketTokens: 10_000, dayTokens: 8400 }));
    expect(out).toContain("#390  total 5.0k(50%)");
    expect(out.split("\n").filter((l) => l.startsWith(dayStr(0))).join("\n")).toContain(`${dayStr(0)}  4.2k(50%)`);
    expect(out).toContain("By day");

    const root = tmp();
    write(root, sample());
    const empty = await run([], tmp());
    expect(empty).toContain("No usage records");
    setTermLanguage("zh", {});
    void root;
  });

  it("没有带 estimate 的记录：输出与原来一样（逐字等于 renderUsage 的结果），不出现「预估 vs 实际」一段（验收标准 3）", async () => {
    const root = tmp();
    write(root, sample());
    const all = await run([], root);
    // 逐字对照：不出现新段落、也不多打空行（console.log 只调了一次）
    expect(all).toBe(renderUsage(summarizeUsage(sample(), {})));
    expect(all).not.toContain("预估 vs 实际");
    expect(all).not.toContain("议题类型（超预算最多的前 5，只算 code 议题）：");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("带 estimate 的记录：表格后空一行追加「预估 vs 实际」一段（验收标准 3）", async () => {
    const root = tmp();
    write(root, [
      rec({ at: localIso(0), issue: "390", phase: "implement", input: 2000, peak: 120_000, budgetWrap: true, estimate: est({ criteria: 3, change: 2, lines: 150 }) }),
      rec({ at: localIso(0), issue: "391", phase: "implement", input: 700, peak: 60_000, estimate: est({ criteria: 1, change: 1, lines: 30 }) }),
    ]);
    const all = await run([], root);
    expect(all).toMatch(/\n\n预估 vs 实际/);
    expect(all).toContain("#390  预估 标准 3 / Change 2 / 150 行  实际 会话 1 / 峰值 120.0k / 预算收尾 1  ← 超预算");
    expect(all).toContain("#391  预估 标准 1 / Change 1 / 30 行");
    expect(all).toContain("议题类型（超预算最多的前 5，只算 code 议题）：");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("带议题号：新段落只列这个议题的行、不列议题类型汇总（验收标准 3）", async () => {
    const root = tmp();
    write(root, [
      rec({ at: localIso(0), issue: "390", phase: "implement", input: 2000, peak: 120_000, budgetWrap: true, estimate: est({ criteria: 3, change: 2, lines: 150 }) }),
      rec({ at: localIso(0), issue: "391", phase: "implement", input: 2000, peak: 80_000, estimate: est({ criteria: 1, change: 1, lines: 30 }) }),
    ]);
    const one = await run(["390"], root);
    expect(one).toContain("预估 vs 实际");
    expect(one).toContain("#390  预估 标准 3 / Change 2 / 150 行");
    expect(one).not.toContain("#391  预估");
    expect(one).not.toContain("议题类型（超预算最多的前 5，只算 code 议题）：");
    expect(process.exitCode ?? 0).toBe(0);
  });
});
