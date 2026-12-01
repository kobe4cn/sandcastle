// 用量命令（#373 子票 2，#390）：summarizeUsage 把 usage.jsonl 的记录按票 / 按本地日 / 按阶段折算成 token 汇总
// （口径与花费上限一致：recordTokens，models 明细不重复相加、limited 也计），renderUsage 渲染成终端表格（配了
// 上限的合计行带占比、没配写 —）。usage 命令只读不写（ADR 0009）：票号非数字退出码 1、没有记录只提示退出码 0，
// 项目配置的 spendLimit 尽力读（读不到当没配），测试都注入 loadProject，避免动态读到本仓库真实的 .sandcastle 配置。
// The usage command (sub-ticket 2 of #373, #390): summarizeUsage folds usage.jsonl records into token totals by
// ticket / local day / phase (counted as the spend caps count: recordTokens, the models detail never double-added,
// limited ones included) and renderUsage draws the terminal table (total rows carry a cap ratio when the cap is set,
// — otherwise). The usage command is read-only (ADR 0009): a non-numeric issue exits 1, no records only notes with
// exit 0, and the config's spendLimit is read best-effort (unreadable counts as unset); tests inject loadProject so
// this repo's real .sandcastle config is never read dynamically.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Phase, UsageRecord } from "../src/models.ts";
import { renderUsage, summarizeUsage, usage } from "../src/usage-report.ts";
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
const rec = (o: { at: string; issue: string; phase: Phase; input?: number; cacheRead?: number; limited?: boolean; models?: UsageRecord["models"] }): UsageRecord => ({
  run: "r", profile: "p", model: "m", sessions: 1,
  input: o.input ?? 0, cacheCreation: 0, cacheRead: o.cacheRead ?? 0, output: 0, peak: 0,
  at: o.at, issue: o.issue, phase: o.phase, ...(o.limited ? { limited: true } : {}), ...(o.models ? { models: o.models } : {}),
});

/** 三票两天的样例：390 两个阶段两天、含一条只有 models 明细的和一条 limited 的；391 一个阶段。 / A sample over two tickets and two days: 390 in two phases across two days, one models-only record and one limited among them; 391 in one phase. */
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
  it("按票、按阶段、按本地日合计；token 口径与上限一致（models 不重复相加、limited 也计），票按票号升序、阶段按 PHASES 顺序（验收标准 1）", () => {
    const s = summarizeUsage(sample(), {});
    expect(s.tickets.map((t) => t.issue)).toEqual(["390", "391"]);
    expect(s.tickets[0]).toMatchObject({ issue: "390", total: 5000 });
    expect(s.tickets[0]!.phases).toEqual([
      { phase: "prep", tokens: 1000 },
      { phase: "implement", tokens: 4000 },
    ]);
    expect(s.tickets[1]).toMatchObject({ issue: "391", total: 700 });
    expect(s.tickets[1]!.phases).toEqual([{ phase: "review", tokens: 700 }]);
    expect(s.days).toEqual([
      { day: dayStr(-1), tokens: 1500 },
      { day: dayStr(0), tokens: 4200 },
    ]);
  });

  it("带票号只汇总这张票：它的各阶段用量和各天合计（验收标准 1）", () => {
    const s = summarizeUsage(sample(), {}, "390");
    expect(s.tickets.map((t) => t.issue)).toEqual(["390"]);
    expect(s.tickets[0]!.phases).toEqual([
      { phase: "prep", tokens: 1000 },
      { phase: "implement", tokens: 4000 },
    ]);
    expect(s.days).toEqual([
      { day: dayStr(-1), tokens: 1500 },
      { day: dayStr(0), tokens: 3500 },
    ]);
  });
});

describe("renderUsage", () => {
  it("每张票一行合计加各阶段一行，每天一行合计；配了上限写占比、四舍五入到整数（验收标准 1）", () => {
    const out = renderUsage(summarizeUsage(sample(), { ticketTokens: 10_000, dayTokens: 8400 }));
    const lines = out.split("\n");
    expect(lines.filter((l) => l.startsWith("#390")).join("\n")).toContain("#390  合计 5.0k（50%）");
    expect(out).toMatch(/^  implement 4\.0k$/m);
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

  it("不带票号列出每张票和各天，带票号只列这张票，退出码 0（验收标准 1）", async () => {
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

  it("票号非数字：报错、退出码 1、不打印表格（验收标准 1）", async () => {
    const root = tmp();
    write(root, sample());
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await usage(["abc"], root, { loadProject: noConfig });
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("票号");
    expect(log).not.toHaveBeenCalled();
  });

  it("没有记录：只提示、退出码 0（usage.jsonl 不存在和票号没有记录两种）", async () => {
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
});
