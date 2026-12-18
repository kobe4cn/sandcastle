// src/limit-wait.ts：限额循环里醒来重试前重读 models.json（#43）。
// sleepUntil 按墙上时间分步睡，fake timers 推不动，用例注入假的 sleepUntil，在里面改配置。
// models.ts 的配置是模块级状态，每个用例 resetModules 后重新 import 一份；路径相对当前目录，用例在临时目录里 chdir。
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRun } from "../src/models.ts";

type Models = typeof import("../src/models.ts");
type LimitWait = typeof import("../src/limit-wait.ts");

const PHASES = ["prep", "implement", "review", "revise", "fix", "rebase", "re-review"] as const;
const startCwd = process.cwd();
let m: Models;
let lw: LimitWait;
let log: ReturnType<typeof vi.spyOn>;

const phasesAll = (list: string[]) => Object.fromEntries(PHASES.map((p) => [p, list]));
function project(models: unknown) {
  const root = mkdtempSync(join(tmpdir(), "sc-limit-wait-"));
  mkdirSync(join(root, ".sandcastle"), { recursive: true });
  writeModels(models, root);
  process.chdir(root);
}
function writeModels(models: unknown, root = process.cwd()) {
  writeFileSync(join(root, ".sandcastle/models.json"), JSON.stringify(models));
}
const done = (stdout = "ok"): AgentRun => ({ iterations: [], stdout, completionSignal: "<promise>COMPLETE</promise>" });
const LIMIT = "You've hit your 5-hour limit · resets 6:20am (UTC)";

beforeEach(async () => {
  vi.resetModules();
  m = await import("../src/models.ts");
  lw = await import("../src/limit-wait.ts");
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 10, 26, 0, 0));
});
afterEach(() => {
  process.chdir(startCwd);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("untilAfterLimit 醒来重试前重读配置", () => {
  it("全部档案撞限额、等待期间配置加了新档案：重试时用新档案", async () => {
    project({ profiles: { fake: { model: "fake-model" } }, phases: phasesAll(["fake"]) });
    m.reloadModels();
    const tried: string[] = [];
    const events: string[] = [];
    const reload = vi.fn(() => (events.push("reload"), m.reloadModels()));
    const result = await lw.untilAfterLimit(
      "#104",
      () =>
        m.runWithProfile("implement", "#104", async (p) => {
          tried.push(p.name);
          events.push(`run ${p.name}`);
          if (p.name === "fake") throw new Error(LIMIT);
          return done("sonnet 干完了");
        }),
      undefined,
      {
        sleepUntil: async (at) => {
          events.push("sleep");
          writeModels({ profiles: { fake: { model: "fake-model" }, sonnet: { model: "claude-sonnet-4-5" } }, phases: phasesAll(["fake", "sonnet"]) });
          vi.setSystemTime(at);
        },
        reload,
      },
    );
    expect(result.profile.name).toBe("sonnet");
    expect(result.run.stdout).toBe("sonnet 干完了");
    // 醒来时 fake 的跳过期已过，先再试一次 fake（又撞限额），再换上等待期间加的 sonnet
    expect(events).toEqual(["run fake", "sleep", "reload", "run fake", "run sonnet"]);
    expect(tried).toEqual(["fake", "fake", "sonnet"]);
  });

  it("不是限额的错误照抛，不等也不重读", async () => {
    const sleepUntil = vi.fn(async () => {});
    const reload = vi.fn();
    await expect(lw.untilAfterLimit("#1", async () => { throw new Error("boom"); }, undefined, { sleepUntil, reload })).rejects.toThrow("boom");
    expect(sleepUntil).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("全部档案撞限额：同一次等待只评论一次，带阶段和档案名；成功后不再评论", async () => {
    project({ profiles: { opus: { model: "claude-opus-4-5" }, glm: { model: "glm-5" } }, phases: phasesAll(["opus", "glm"]) });
    m.reloadModels();
    let calls = 0;
    const comment = vi.fn();
    const result = await lw.untilAfterLimit(
      "#48",
      () =>
        m.runWithProfile("implement", "#48", async () => {
          calls++;
          // 前两轮（每轮两个档案）都撞限额，第三轮成功
          if (calls <= 4) throw new Error(LIMIT);
          return done("干完了");
        }),
      undefined,
      { sleepUntil: async (at) => void vi.setSystemTime(at), reload: () => {}, comment },
    );
    expect(result.run.stdout).toBe("干完了");
    expect(comment).toHaveBeenCalledTimes(1);
    const [limited] = comment.mock.calls[0]!;
    expect(limited).toBeInstanceOf(m.AllProfilesLimited);
    expect(limited.phase).toBe("implement");
    expect(limited.profiles).toEqual(["opus", "glm"]);
  });

  it("普通限额报错（不是 AllProfilesLimited）不评论", async () => {
    let calls = 0;
    const comment = vi.fn();
    await lw.untilAfterLimit(
      "#48",
      async () => {
        if (calls++ < 2) throw new Error(LIMIT);
        return "ok";
      },
      undefined,
      { sleepUntil: async () => {}, reload: () => {}, comment },
    );
    expect(calls).toBe(3);
    expect(comment).not.toHaveBeenCalled();
  });

  it("全部档案撞限额：等待带 recheck（重读 limits.json），清掉一个档案后 recheck 返回 ≤ now（#634）", async () => {
    project({ profiles: { opus: { model: "claude-opus-4-5" }, glm: { model: "glm-5" } }, phases: phasesAll(["opus", "glm"]) });
    m.reloadModels();
    const until = Date.UTC(2026, 10, 26, 6, 20) + 2 * 60_000;
    let calls = 0;
    const rechecks: (() => number)[] = [];
    const result = await lw.untilAfterLimit(
      "#634",
      () =>
        m.runWithProfile("implement", "#634", async () => {
          // 第一轮两个档案都撞限额（同一个报错 → 同一个 until），醒来后成功
          if (calls++ < 2) throw new Error(LIMIT);
          return done("干完了");
        }),
      undefined,
      {
        sleepUntil: async (at, recheck) => {
          expect(at).toBe(until);
          // AllProfilesLimited 的等待带 recheck：是 phaseLimitedUntil，重读 limits.json
          expect(typeof recheck).toBe("function");
          rechecks.push(recheck!);
          // 两个档案都在等 → 最早的 until
          expect(recheck!()).toBe(until);
          // CLI 清掉 opus（同一进程里 clearLimits）：有档案可用 → ≤ now
          m.clearLimits("opus");
          expect(recheck!()).toBe(Date.now());
          vi.setSystemTime(at);
        },
        reload: () => {},
      },
    );
    expect(result.run.stdout).toBe("干完了");
    expect(rechecks.length).toBe(1);
  });

  it("普通限额报错（不是 AllProfilesLimited）：等待不带 recheck（#634）", async () => {
    let calls = 0;
    const sleepUntil = vi.fn(async (_at: number, _recheck?: () => number) => {});
    const out = await lw.untilAfterLimit(
      "#634",
      async () => {
        if (calls++ < 1) throw new Error(LIMIT);
        return "ok";
      },
      undefined,
      { sleepUntil, reload: () => {} },
    );
    expect(out).toBe("ok");
    expect(sleepUntil).toHaveBeenCalledTimes(1);
    expect(sleepUntil.mock.calls[0]![1]).toBeUndefined();
  });

  it("按 limits.json 的记录跳过（#634 的记录、#635 的措辞）：console 打新措辞，不用「撞上用量限额」", async () => {
    project({ profiles: { opus: { model: "claude-opus-4-5" }, glm: { model: "glm-5" } }, phases: phasesAll(["opus", "glm"]) });
    m.reloadModels();
    const until = Date.now() + 60 * 60_000;
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({
      opus: { until, at: Date.now() - 60_000 },
      glm: { until, at: Date.now() - 30_000 },
    }));
    const result = await lw.untilAfterLimit(
      "#635",
      () => m.runWithProfile("implement", "#635", async () => done("干完了")),
      undefined,
      { sleepUntil: async (at) => void vi.setSystemTime(at), reload: () => {} },
    );
    expect(result.run.stdout).toBe("干完了");
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain("#635：档案 opus 在 limits.json 里记着");
    expect(out).toContain("sandpipe limits clear opus");
    expect(out).not.toContain("撞上用量限额");
  });

  it("真撞限额（fn 抛限额后同一调用里抛出）：措辞不变，仍是「撞上用量限额」（#635）", async () => {
    project({ profiles: { opus: { model: "claude-opus-4-5" }, glm: { model: "glm-5" } }, phases: phasesAll(["opus", "glm"]) });
    m.reloadModels();
    let calls = 0;
    const result = await lw.untilAfterLimit(
      "#635",
      () =>
        m.runWithProfile("implement", "#635", async () => {
          // 两个档案都真撞限额，第三轮在选档案时抛出（tried 过，fromRecord 是 false）
          if (calls++ < 2) throw new Error(LIMIT);
          return done("干完了");
        }),
      undefined,
      { sleepUntil: async (at) => void vi.setSystemTime(at), reload: () => {} },
    );
    expect(result.run.stdout).toBe("干完了");
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain("#635 撞上用量限额");
    expect(out).not.toContain("limits.json 里记着");
  });
});

describe("sleepUntil 的 recheck（#634）", () => {
  it("recheck 返回过去的时间：立即返回，不等", async () => {
    const now = Date.now();
    await lw.sleepUntil(now + 60_000, () => now - 1);
    expect(Date.now()).toBe(now);
  });

  it("recheck 返回未来时间：每轮醒来先问一次，照常睡到 at", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    const NOW = Date.UTC(2026, 10, 26, 0, 0);
    vi.setSystemTime(NOW);
    const asked: number[] = [];
    const waiting = lw.sleepUntil(NOW + 90_000, () => {
      asked.push(Date.now());
      return NOW + 120_000;
    });
    await vi.advanceTimersByTimeAsync(60_000); // 第一轮睡 60 秒
    await vi.advanceTimersByTimeAsync(30_000); // 第二轮睡剩下的 30 秒
    await waiting;
    expect(asked).toEqual([NOW, NOW + 60_000]);
  });
});

describe("sleepUntil 的 wake（#891：停领叫醒）", () => {
  it("等额度时收到 wake 的 abort 信号：少于 60 秒就返回，不等满一轮", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    const NOW = Date.UTC(2026, 10, 26, 0, 0);
    vi.setSystemTime(NOW);
    const wake = new AbortController();
    const asked: number[] = [];
    // recheck 一直是未来时间，单靠它醒不来：返回只能来自 abort。 / recheck always returns a future time, which
    // alone never wakes: the return can only come from the abort.
    const waiting = lw.sleepUntil(
      NOW + 3_600_000,
      () => {
        asked.push(Date.now());
        return NOW + 7_200_000;
      },
      wake.signal,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    wake.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    await waiting;
    expect(Date.now()).toBe(NOW + 20_000);
    expect(asked).toEqual([NOW]);
  });

  it("已 abort 的 signal：直接返回，一步都不睡", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    const NOW = Date.UTC(2026, 10, 26, 0, 0);
    vi.setSystemTime(NOW);
    const wake = new AbortController();
    wake.abort();
    await lw.sleepUntil(NOW + 3_600_000, () => NOW + 7_200_000, wake.signal);
    expect(Date.now()).toBe(NOW);
  });

  it("走定时器路径（不 abort）等满时：每步摘掉挂上的 abort 监听器，次数等于步数（#902）", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    const NOW = Date.UTC(2026, 10, 26, 0, 0);
    vi.setSystemTime(NOW);
    const wake = new AbortController();
    const add = vi.spyOn(wake.signal, "addEventListener");
    const remove = vi.spyOn(wake.signal, "removeEventListener");
    // 150 秒 = 60 + 60 + 30 三步；监听器摘不掉的话同一个 signal 上会叠一层的监听（长期等待慢慢积）。
    // 150 s = three steps of 60 + 60 + 30; an unremoved listener would stack another layer per step on the same
    // signal (accumulating over a long wait).
    const waiting = lw.sleepUntil(NOW + 150_000, undefined, wake.signal);
    await vi.advanceTimersByTimeAsync(150_000);
    await waiting;
    expect(Date.now()).toBe(NOW + 150_000);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0][1]);
  });
});

describe("recordSkipLine（#635）", () => {
  // beforeEach 的 resetModules 之后，setTermLanguage 要在用例里动态 import 才和被测模块同一份实例
  afterEach(async () => {
    (await import("../src/term.ts")).setTermLanguage("zh", {});
  });

  it("中文：写明 limits.json、恢复时间、「来自 <时间> 的报错」和清除命令，不用「撞上用量限额」的措辞", () => {
    const until = Date.UTC(2026, 10, 26, 6, 20);
    const at = Date.UTC(2026, 10, 25, 23, 0);
    const e = new m.AllProfilesLimited("implement", until, ["opus"], true, [{ name: "opus", until, at }]);
    const line = lw.recordSkipLine("#635", e);
    expect(line).toContain("#635：档案 opus 在 limits.json 里记着");
    expect(line).toContain(new Date(until).toLocaleString());
    expect(line).toContain(`（来自 ${new Date(at).toLocaleString()} 的报错）`);
    expect(line).toContain("sandpipe limits clear opus");
    expect(line).not.toContain("撞上用量限额");
  });

  it("没有 at（旧数字格式，ADR 0013）时省掉「来自」那段；多个档案各一行", () => {
    const until = Date.UTC(2026, 10, 26, 6, 20);
    const e = new m.AllProfilesLimited("implement", until, ["opus", "glm"], true, [
      { name: "opus", until },
      { name: "glm", until: until + 60_000, at: until - 3_600_000 },
    ]);
    const lines = lw.recordSkipLine("#635", e).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toContain("来自");
    expect(lines[0]).toContain("sandpipe limits clear opus");
    expect(lines[1]).toContain("（来自 ");
    expect(lines[1]).toContain("sandpipe limits clear glm");
  });

  it("英文文案（setTermLanguage en）：写明 limits.json、报错时间和清除命令", async () => {
    (await import("../src/term.ts")).setTermLanguage("en", {});
    const until = Date.UTC(2026, 10, 26, 6, 20);
    const at = Date.UTC(2026, 10, 25, 23, 0);
    const e = new m.AllProfilesLimited("implement", until, ["opus"], true, [{ name: "opus", until, at }]);
    const line = lw.recordSkipLine("#635", e);
    expect(line).toContain("#635: profile opus is recorded in limits.json");
    expect(line).toContain(`(error from ${new Date(at).toLocaleString()})`);
    expect(line).toContain("run sandpipe limits clear opus");
    expect(line).not.toContain("撞上用量限额");
  });
});
