// 控制台用量和限额面板（#684）：readUsagePanel 按 `at` 的本地日期归「今天 / 最近 7 个本地日」、按档案 + 阶段
// 汇总 token，readLimitsPanel 认对象和旧版纯数字限额、标已到期；两个文件缺失 / 坏行 / 超过 8 MB 一律按
// 「没有」处理，不抛错。
// The console's usage and limits panel (#684): readUsagePanel buckets by the local date of `at` into today / the
// last 7 local days and sums tokens per profile + phase, readLimitsPanel accepts both object and old plain-number
// limits and flags expired ones; missing files, bad lines and over-8 MB files all count as absent, never throwing.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLimitsPanel, readUsagePanel } from "../src/console/usage-panel.ts";

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-usage-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const LOGS = join(".sandcastle", "logs");

const writeUsage = (root: string, lines: readonly unknown[]): void => {
  mkdirSync(join(root, LOGS), { recursive: true });
  writeFileSync(join(root, LOGS, "usage.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
};
const writeLimits = (root: string, data: unknown): void => {
  mkdirSync(join(root, LOGS), { recursive: true });
  writeFileSync(join(root, LOGS, "limits.json"), JSON.stringify(data));
};

/** 一条最简 usage 记录：tokens 记在 input 上。 / A minimal usage record: the tokens land on input. */
const rec = (at: string, profile: string, phase: string, tokens: number): unknown => ({
  at,
  profile,
  phase,
  input: tokens,
  cacheCreation: 0,
  cacheRead: 0,
  output: 0,
});

// 本地时间构造 now 和样本的 at（照 budget.test.ts 的跨日用例），不依赖 TZ。 / Both now and the samples' at are built from local times (as in budget.test.ts's cross-day case), TZ-independent.
const NOW = new Date(2026, 11, 23, 12, 0);

describe("readUsagePanel", () => {
  it("跨日归本地日：前一天 23:59 不算今天，当天 00:01 算；两条按档案 + 阶段汇总进 7 天", () => {
    const root = tempDir();
    writeUsage(root, [
      rec(new Date(2026, 11, 22, 23, 59).toISOString(), "glm", "implement", 100),
      rec(new Date(2026, 11, 23, 0, 1).toISOString(), "glm", "implement", 200),
    ]);
    const p = readUsagePanel(root, NOW);
    expect(p.today).toEqual([{ profile: "glm", phase: "implement", tokens: 200 }]);
    expect(p.week).toEqual([{ profile: "glm", phase: "implement", tokens: 300 }]);
  });

  it("最近 7 天是含今天的 7 个本地日：6 天前的本地 0 点算，更早一点不算", () => {
    const root = tempDir();
    writeUsage(root, [
      rec(new Date(2026, 11, 17, 0, 0).toISOString(), "glm", "implement", 10),
      rec(new Date(2026, 11, 16, 23, 59).toISOString(), "glm", "implement", 20),
    ]);
    expect(readUsagePanel(root, NOW).week).toEqual([{ profile: "glm", phase: "implement", tokens: 10 }]);
  });

  it("晚于 now 的记录不计入（未来时间戳）", () => {
    const root = tempDir();
    writeUsage(root, [rec(new Date(NOW.getTime() + 60_000).toISOString(), "glm", "implement", 100)]);
    expect(readUsagePanel(root, NOW)).toEqual({ today: [], week: [] });
  });

  it("models 非空取各模型四项之和、不叠加主行，空数组退回主行", () => {
    const root = tempDir();
    writeUsage(root, [
      {
        at: new Date(2026, 11, 23, 8).toISOString(),
        profile: "glm",
        phase: "implement",
        input: 999,
        cacheCreation: 999,
        cacheRead: 999,
        output: 999,
        models: [
          { model: "m", input: 1, cacheCreation: 2, cacheRead: 3, output: 4 },
          { model: "n", input: 10, cacheCreation: 0, cacheRead: 0, output: 0 },
        ],
      },
      { at: new Date(2026, 11, 23, 8).toISOString(), profile: "glm", phase: "review", input: 7, cacheCreation: 0, cacheRead: 0, output: 0, models: [] },
    ]);
    expect(readUsagePanel(root, NOW).today).toEqual([
      { profile: "glm", phase: "implement", tokens: 20 },
      { profile: "glm", phase: "review", tokens: 7 },
    ]);
  });

  it("按 tokens 降序，并列按档案、阶段字典序", () => {
    const root = tempDir();
    writeUsage(root, [
      rec(new Date(2026, 11, 23, 8).toISOString(), "b", "implement", 5),
      rec(new Date(2026, 11, 23, 8).toISOString(), "a", "review", 5),
      rec(new Date(2026, 11, 23, 8).toISOString(), "a", "implement", 50),
    ]);
    expect(readUsagePanel(root, NOW).today.map((r) => `${r.profile}/${r.phase}`)).toEqual(["a/implement", "a/review", "b/implement"]);
  });

  it("文件缺失返回空；坏行、数组行、缺字符串字段的行跳过，token 数不是有限数字按 0", () => {
    expect(readUsagePanel(tempDir(), NOW)).toEqual({ today: [], week: [] });
    const root = tempDir();
    mkdirSync(join(root, LOGS), { recursive: true });
    writeFileSync(
      join(root, LOGS, "usage.jsonl"),
      [
        "not json",
        "[1,2]",
        JSON.stringify({ profile: "glm", phase: "implement" }),
        JSON.stringify({ at: new Date(2026, 11, 23, 8).toISOString(), phase: "implement" }),
        JSON.stringify({ at: new Date(2026, 11, 23, 8).toISOString(), profile: "glm" }),
        JSON.stringify({ at: new Date(2026, 11, 23, 8).toISOString(), profile: "glm", phase: "implement", input: "abc", cacheCreation: 0, cacheRead: 0, output: 0 }),
      ].join("\n"),
    );
    expect(readUsagePanel(root, NOW)).toEqual({ today: [{ profile: "glm", phase: "implement", tokens: 0 }], week: [{ profile: "glm", phase: "implement", tokens: 0 }] });
  });

  it("超过 8 MB 的两个文件都按「没有」处理", () => {
    const root = tempDir();
    mkdirSync(join(root, LOGS), { recursive: true });
    const big = "x".repeat(8 * 1024 * 1024 + 1);
    writeFileSync(join(root, LOGS, "usage.jsonl"), big);
    writeFileSync(join(root, LOGS, "limits.json"), big);
    expect(readUsagePanel(root, NOW)).toEqual({ today: [], week: [] });
    expect(readLimitsPanel(root, NOW)).toEqual([]);
  });
});

describe("readLimitsPanel", () => {
  it("两条限额：过了恢复时间的标已到期，没过的未到期；until / at 输出 ISO 串", () => {
    const root = tempDir();
    writeLimits(root, {
      gone: { until: NOW.getTime() - 1000, at: NOW.getTime() - 60_000 },
      alive: { until: NOW.getTime() + 3_600_000, at: NOW.getTime() - 60_000 },
    });
    const rows = readLimitsPanel(root, NOW);
    expect(rows).toHaveLength(2);
    const gone = rows.find((r) => r.profile === "gone")!;
    expect(gone.expired).toBe(true);
    expect(gone.until).toBe(new Date(NOW.getTime() - 1000).toISOString());
    expect(gone.at).toBe(new Date(NOW.getTime() - 60_000).toISOString());
    expect(rows.find((r) => r.profile === "alive")!.expired).toBe(false);
  });

  it("旧版纯数字就是恢复时间，记录时间为 null", () => {
    const root = tempDir();
    writeLimits(root, { old: NOW.getTime() + 5000 });
    expect(readLimitsPanel(root, NOW)).toEqual([{ profile: "old", until: new Date(NOW.getTime() + 5000).toISOString(), at: null, expired: false }]);
  });

  it("对象缺 at 照认（at 为 null），认不出的条目跳过；恢复时间升序、并列按档案", () => {
    const root = tempDir();
    writeLimits(root, {
      bad: "nope",
      badUntil: { until: "no" },
      objBadAt: { until: NOW.getTime() + 1000, at: "nope" },
      obj: { until: NOW.getTime() + 1000 },
    });
    expect(readLimitsPanel(root, NOW)).toEqual([
      { profile: "obj", until: new Date(NOW.getTime() + 1000).toISOString(), at: null, expired: false },
      { profile: "objBadAt", until: new Date(NOW.getTime() + 1000).toISOString(), at: null, expired: false },
    ]);
  });

  it("Infinity（JSON 的 1e999）和非法结构的条目跳过，不抛错", () => {
    const root = tempDir();
    mkdirSync(join(root, LOGS), { recursive: true });
    writeFileSync(join(root, LOGS, "limits.json"), `{"inf": 1e999, "arr": [], "nul": null, "ok": ${NOW.getTime() + 1000}}`);
    expect(readLimitsPanel(root, NOW).map((r) => r.profile)).toEqual(["ok"]);
  });

  it("文件缺失、顶层是数组、坏 JSON：返回空，不抛错", () => {
    expect(readLimitsPanel(tempDir(), NOW)).toEqual([]);
    const root = tempDir();
    mkdirSync(join(root, LOGS), { recursive: true });
    writeFileSync(join(root, LOGS, "limits.json"), "[{ \"until\": 1 }]");
    expect(readLimitsPanel(root, NOW)).toEqual([]);
    writeFileSync(join(root, LOGS, "limits.json"), "{not json");
    expect(readLimitsPanel(root, NOW)).toEqual([]);
  });
});
