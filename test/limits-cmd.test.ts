// src/limits-cmd.ts（#634）：sandpipe limits 的查看 / 清除。临时目录里写 limits.json 直接调 limits()，不起子进程。
// 时间用真实 Date.now() 往后推（readLimits 会丢过期条目）；终端语言 vitest 固定 zh，英文文案单独一条。
// src/limits-cmd.ts (#634): viewing / clearing for sandpipe limits. Tests call limits() directly with a limits.json
// written into a temp directory, no subprocess. Times are offsets past the real Date.now() (readLimits drops expired
// entries); the terminal language is pinned to zh by vitest, with one separate test for the English copy.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearLimitsResult, limits } from "../src/limits-cmd.ts";
import { setTermLanguage } from "../src/term.ts";

/** 新临时目录，带 .sandcastle/logs。 / A fresh temp directory with .sandcastle/logs. */
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "sc-limits-cmd-"));
  mkdirSync(join(dir, ".sandcastle/logs"), { recursive: true });
  return dir;
};
const writeLimits = (dir: string, value: unknown) => writeFileSync(join(dir, ".sandcastle/logs/limits.json"), JSON.stringify(value));
const readLimits = (dir: string) => JSON.parse(readFileSync(join(dir, ".sandcastle/logs/limits.json"), "utf8"));

let log: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
const printed = () => log.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
const printedError = () => error.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");

beforeEach(() => {
  setTermLanguage("zh", {});
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
});

describe("limits 命令", () => {
  it("无参列出每个档案的恢复时间和记录时间，并给出清除命令", () => {
    const dir = root();
    const until = Date.now() + 3_600_000;
    const at = Date.now() - 60_000;
    writeLimits(dir, { opus: { until, at }, glm: { until: until + 1_000, at } });
    limits([], dir);
    expect(printed()).toContain(`opus  恢复于 ${new Date(until).toLocaleString()}，记录于 ${new Date(at).toLocaleString()}`);
    expect(printed()).toContain(`glm  恢复于 ${new Date(until + 1_000).toLocaleString()}`);
    expect(printed()).toContain("sandpipe limits clear opus");
    expect(printed()).toContain("sandpipe limits clear glm");
    expect(printed()).toContain("sandpipe limits clear");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("旧数字格式的条目：列表里没有记录时间也照列（ADR 0013）", () => {
    const dir = root();
    writeLimits(dir, { opus: Date.now() + 3_600_000 });
    limits([], dir);
    expect(printed()).toContain("opus");
    expect(printed()).not.toContain("记录于");
  });

  it("没有记录（文件缺 / 空）：提示没有限额记录，退出码 0", () => {
    const dir = root();
    limits([], dir);
    expect(printed()).toContain("没有限额记录");
    expect(process.exitCode ?? 0).toBe(0);
    writeLimits(dir, {});
    limits([], dir);
    expect(printed()).toContain("没有限额记录");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("clear <档案> 清一条：文件里少一条，提示控制进程会续跑", () => {
    const dir = root();
    const glm = Date.now() + 3_600_000;
    writeLimits(dir, { opus: { until: Date.now() + 60_000, at: Date.now() }, glm: { until: glm } });
    limits(["clear", "opus"], dir);
    expect(readLimits(dir)).toEqual({ glm: { until: glm } });
    expect(printed()).toContain("已清掉档案 opus 的限额记录");
    expect(printed()).toContain("一分钟内");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("clear 清全部：文件变空表，列出清掉的档案", () => {
    const dir = root();
    writeLimits(dir, { opus: { until: Date.now() + 60_000 }, glm: { until: Date.now() + 60_000 } });
    limits(["clear"], dir);
    expect(readLimits(dir)).toEqual({});
    expect(printed()).toContain("2 条");
    expect(printed()).toContain("opus");
    expect(printed()).toContain("glm");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("clear 没有记录可清：提示，退出码 0", () => {
    const dir = root();
    limits(["clear"], dir);
    expect(printed()).toContain("没有限额记录");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("clear 不存在的档案：提示并退出码 1，文件不动", () => {
    const dir = root();
    const glm = Date.now() + 3_600_000;
    writeLimits(dir, { glm: { until: glm } });
    limits(["clear", "opus"], dir);
    expect(printedError()).toContain("档案 opus 没有限额记录");
    expect(readLimits(dir)).toEqual({ glm: { until: glm } });
    expect(process.exitCode).toBe(1);
  });

  it("不认识的参数：提示用法并退出码 1", () => {
    const dir = root();
    limits(["frobnicate"], dir);
    expect(printedError()).toContain("不认识的参数");
    expect(printedError()).toContain("sandpipe limits [clear [<档案>]]");
    expect(process.exitCode).toBe(1);
    error.mockClear();
    limits(["clear", "opus", "glm"], dir);
    expect(printedError()).toContain("不认识的参数");
    expect(process.exitCode).toBe(1);
  });
});

describe("clearLimitsResult（#685：控制台与 CLI 共用的结果函数）", () => {
  it("清全部：有记录 ok:true、message 两行；没记录 ok:true、只提示没有限额记录", () => {
    const dir = root();
    writeLimits(dir, { opus: { until: Date.now() + 3_600_000 }, glm: { until: Date.now() + 3_600_000 } });
    const r = clearLimitsResult(dir);
    expect(r.ok).toBe(true);
    expect(r.message).toContain("已清掉 2 条限额记录");
    expect(r.message).toContain("\n");
    expect(r.message).toContain("一分钟内");
    const empty = clearLimitsResult(root());
    expect(empty.ok).toBe(true);
    expect(empty.message).toContain("没有限额记录");
    expect(empty.message).not.toContain("\n");
  });

  it("清单个：有记录 ok:true（两行）；没记录（含条目已过期被 readLimits 丢掉）ok:false、文案与 CLI 一致", () => {
    const dir = root();
    writeLimits(dir, { opus: { until: Date.now() + 3_600_000, at: Date.now() } });
    const r = clearLimitsResult(dir, "opus");
    expect(r.ok).toBe(true);
    expect(r.message).toContain("已清掉档案 opus 的限额记录");
    expect(r.message).toContain("一分钟内");
    // until 已过：readLimits 丢掉过期条目，clearLimits 清不到，和「本来就没有」同判（CLI 退出码 1 的那种）。 /
    // An expired until: readLimits drops the entry and clearLimits clears nothing — judged the same as "was never
    // there" (the CLI's exit-1 case).
    writeLimits(dir, { glm: { until: Date.now() - 1_000 } });
    const miss = clearLimitsResult(dir, "glm");
    expect(miss.ok).toBe(false);
    expect(miss.message).toContain("档案 glm 没有限额记录");
  });
});

describe("英文文案", () => {
  afterEach(() => setTermLanguage("zh", {}));
  it("列表和清除的输出都是英文（setTermLanguage en）", () => {
    setTermLanguage("en", {});
    const dir = root();
    const until = Date.now() + 3_600_000;
    const at = Date.now() - 60_000;
    writeLimits(dir, { opus: { until, at } });
    limits([], dir);
    expect(printed()).toContain(`opus  resets ${new Date(until).toLocaleString()}`);
    expect(printed()).toContain(`recorded ${new Date(at).toLocaleString()}`);
    expect(printed()).not.toContain("没有限额记录");
    expect(printed()).toContain("Clear them all: sandpipe limits clear");
    limits(["clear", "opus"], dir);
    expect(printed()).toContain("Cleared the limit record of profile opus");
    expect(printed()).toContain("resumes within a minute");
    limits(["clear", "opus"], dir);
    expect(printedError()).toContain("Profile opus has no limit record");
  });
});
