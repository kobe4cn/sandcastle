import { beforeEach, describe, expect, it } from "vitest";
import { BudgetExceeded, daySpend, nextLocalMidnight, recordTokens, spendGate, ticketSpend } from "../src/budget.ts";
import { formatK, type UsageRecord } from "../src/models.ts";
import { setTermLanguage } from "../src/term.ts";

beforeEach(() => setTermLanguage("zh", {}));

/** 造一条用量记录：只填要断言的字段，其余给 0 / 占位值。 / Make a usage record: only the asserted fields matter, the rest get 0 / placeholders. */
const rec = (over: Partial<UsageRecord>): UsageRecord => ({
  at: "2026-11-28T00:00:00.000Z",
  issue: "1",
  phase: "implement",
  run: "implement-1-1",
  profile: "claude",
  model: "opus",
  sessions: 1,
  input: 0,
  cacheCreation: 0,
  cacheRead: 0,
  output: 0,
  peak: 0,
  ...over,
});

describe("recordTokens（#61 决定 2 的口径）", () => {
  it("没有 models 时取主行的输入、缓存写、缓存读、输出四项之和", () => {
    expect(recordTokens(rec({ input: 100, cacheCreation: 20, cacheRead: 300, output: 40 }))).toBe(460);
  });

  it("有 models 时取各模型四项之和，不再加主行（主行是主会话口径，看不出子代理用的模型）", () => {
    const r = rec({
      input: 1000, cacheCreation: 1000, cacheRead: 1000, output: 1000,
      models: [
        { model: "opus→glm-5.3", input: 1, cacheCreation: 2, cacheRead: 3, output: 4 },
        { model: "haiku→glm-4.5-air", input: 10, cacheCreation: 20, cacheRead: 30, output: 40 },
      ],
    });
    expect(recordTokens(r)).toBe(110);
  });

  it("models 是空数组时和没有一样，退回主行四项之和", () => {
    expect(recordTokens(rec({ input: 5, cacheCreation: 6, cacheRead: 7, output: 8, models: [] }))).toBe(26);
  });
});

describe("ticketSpend（#61 决定 3 的口径）", () => {
  it("各条记录相加：不同阶段、不同 run、limited 的记录都算", () => {
    const records = [
      rec({ phase: "prep", input: 100 }),
      rec({ phase: "implement", run: "implement-1-1", input: 200, cacheRead: 50 }),
      rec({ phase: "implement", run: "implement-1-2", limited: true, input: 30 }),
      rec({ phase: "review", input: 0, models: [{ model: "opus", input: 1, cacheCreation: 2, cacheRead: 3, output: 4 }] }),
    ];
    expect(ticketSpend(records)).toBe(390);
  });

  it("没有记录时是 0", () => {
    expect(ticketSpend([])).toBe(0);
  });
});

describe("daySpend（#152 当天口径，按本地日期）", () => {
  it("只把本地日期等于 now 的记录相加：别的议题、别的阶段都算，本地前一天 23:59 / 次日 00:01 的不算", () => {
    // now 和 at 都用本地时间构造再转 ISO，不依赖运行机器的时区（vitest 没固定 TZ）。
    // Both now and at are built from local wall-clock times, so the test doesn't depend on the machine's timezone (vitest doesn't pin TZ).
    const now = new Date(2026, 10, 28, 23, 59);
    const records = [
      rec({ at: new Date(2026, 10, 28, 0, 1).toISOString(), issue: "41", input: 100 }),
      rec({ at: new Date(2026, 10, 28, 23, 58).toISOString(), issue: "42", phase: "review", input: 20 }),
      rec({ at: new Date(2026, 10, 27, 23, 59).toISOString(), input: 999 }),
      rec({ at: new Date(2026, 10, 29, 0, 1).toISOString(), input: 888 }),
    ];
    expect(daySpend(records, now)).toBe(120);
  });

  it("当天没有记录时是 0", () => {
    expect(daySpend([rec({ at: new Date(2026, 10, 27, 23, 59).toISOString(), input: 100 })], new Date(2026, 10, 28))).toBe(0);
  });
});

describe("nextLocalMidnight", () => {
  it("当天任意时刻都指向次日本地 0 点（不用 +24h，夏令时切换日不是 24 小时）", () => {
    expect(nextLocalMidnight(new Date(2026, 10, 28, 23, 59))).toBe(new Date(2026, 10, 29).getTime());
    expect(nextLocalMidnight(new Date(2026, 10, 28, 0, 0))).toBe(new Date(2026, 10, 29).getTime());
    // 夏令时切换的日期也按本地日历 +1 天 / A DST transition day still advances one local calendar day
    expect(nextLocalMidnight(new Date(2026, 2, 8, 1, 0))).toBe(new Date(2026, 2, 9).getTime());
  });
});

describe("BudgetExceeded", () => {
  it("带上已用和上限，name 标成类名", () => {
    const e = new BudgetExceeded(250_000, 200_000);
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("BudgetExceeded");
    expect([e.used, e.limit]).toEqual([250_000, 200_000]);
  });
});

describe("spendGate（#373 单个议题 / 每天上限场景）", () => {
  it("单个议题上限：这个议题已用 ≥ ticketTokens 时抛 BudgetExceeded（带已用和上限），不开会话、不睡也不写日志", async () => {
    const records = [
      rec({ at: new Date(2026, 0, 1, 10, 0).toISOString(), issue: "5", input: 150_000 }),
      rec({ at: new Date(2026, 0, 1, 11, 0).toISOString(), issue: "5", phase: "review", input: 100_000 }),
      // 别的议题的记录不算进这个议题的用量 / Another ticket's records don't count towards this ticket
      rec({ at: new Date(2026, 0, 1, 12, 0).toISOString(), issue: "6", input: 900_000 }),
    ];
    const slept: number[] = [];
    const logs: string[] = [];
    const err = await spendGate("5", {
      records: () => records,
      caps: { ticketTokens: 200_000 },
      now: () => new Date(2026, 0, 1, 13, 0),
      sleepUntil: async (at) => { slept.push(at); },
      log: (s) => logs.push(s),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetExceeded);
    const { used, limit } = err as BudgetExceeded;
    expect([used, limit]).toEqual([250_000, 200_000]);
    expect(slept).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("没配上限或没到：不拦，直接返回", async () => {
    const slept: number[] = [];
    const logs: string[] = [];
    await expect(spendGate("5", {
      records: () => [rec({ at: new Date(2026, 0, 1, 10, 0).toISOString(), issue: "5", input: 100 })],
      caps: { ticketTokens: 200, dayTokens: 1000 },
      now: () => new Date(2026, 0, 1, 11, 0),
      sleepUntil: async (at) => { slept.push(at); },
      log: (s) => logs.push(s),
    })).resolves.toBeUndefined();
    expect(slept).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("每天上限：当天合计 ≥ dayTokens 时用 nextLocalMidnight(now) 睡一次，日志写明已用、上限和恢复时间；醒来当天用量归零后返回、不抛错（先查每天、再查单个议题：单个议题读到的是醒来后的用量）", async () => {
    let now = new Date(2026, 0, 1, 23, 0);
    // 睡前这个议题当天已用 1200 ≥ ticketTokens 500：单个议题检查若在睡前做、或用量取的是睡前快照，这里就会抛（检查顺序错了测得出）。
    // Before sleeping this ticket already spent 1200 today, over its ticketTokens 500: had the ticket check run before the day one, or read a pre-sleep snapshot, this would throw (a wrong order shows up here).
    let records = [
      rec({ at: new Date(2026, 0, 1, 10, 0).toISOString(), issue: "5", input: 700 }),
      rec({ at: new Date(2026, 0, 1, 22, 0).toISOString(), issue: "5", input: 500 }),
    ];
    const slept: number[] = [];
    const logs: string[] = [];
    await spendGate("5", {
      records: () => records,
      caps: { ticketTokens: 500, dayTokens: 1000 },
      now: () => now,
      sleepUntil: async (at) => {
        slept.push(at);
        now = new Date(at);
        // 0 点后别的议题新开的会话已写进 usage.jsonl：records() 只剩 0 点后的记录，当天合计归零。
        // Sessions other tickets opened after midnight are already in usage.jsonl: records() holds only post-midnight records, and the day total resets.
        records = [rec({ at: new Date(2026, 0, 2, 0, 30).toISOString(), issue: "9", input: 100 })];
      },
      log: (s) => logs.push(s),
    });
    // 睡到本地 0 点，而且只睡一次（醒来后当天没超，不再睡） / Slept to local midnight, exactly once (the new day is under the cap, so no more sleeping)
    expect(slept).toEqual([nextLocalMidnight(new Date(2026, 0, 1, 23, 0))]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`已用 ${formatK(1200)}`);
    expect(logs[0]).toContain(`上限 ${formatK(1000)}`);
    expect(logs[0]).toContain(new Date(new Date(2026, 0, 2).getTime()).toLocaleString());
  });

  it("英文文案：每天超限的日志是英文（setTermLanguage(\"en\")）", async () => {
    setTermLanguage("en", {});
    let now = new Date(2026, 0, 1, 23, 0);
    const logs: string[] = [];
    await spendGate("5", {
      records: () => [rec({ at: new Date(2026, 0, 1, 10, 0).toISOString(), issue: "5", input: 1200 })],
      caps: { dayTokens: 1000 },
      now: () => now,
      sleepUntil: async (at) => { now = new Date(at); },
      log: (s) => logs.push(s),
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`used ${formatK(1200)}`);
    expect(logs[0]).toContain(`cap ${formatK(1000)}`);
    expect(logs[0]).toContain("resuming after local midnight");
  });
});
