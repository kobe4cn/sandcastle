// 阶段与单个议题时长、取消传播（S03，#206）：RunTimeout 文案、timeoutScope、raceSignal、guardSandbox、asStage。
// 真实容器上的验证（持续输出触发超时、取消后 podman top、setsid 逃逸）见 PR 里的运行记录。
// Stage and ticket time limits and cancellation (S03, #206): RunTimeout wording, timeoutScope, raceSignal, guardSandbox, asStage.
// Real-container evidence (continuous output still timing out, podman top after cancel, setsid escapees) is in the PR's run records.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asStage, describeTimeout, guardSandbox, raceSignal, RunTimeout, timeoutScope } from "../src/sandbox/deadline.ts";
import { setTermLanguage } from "../src/term.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  setTermLanguage("zh", {});
});

/** 一个等到 signal 中断才拒绝的假会话。 / A fake session that only rejects once its signal aborts. */
const hangingRun = (seen: AbortSignal[]) => (options: { name?: string; signal?: AbortSignal }) =>
  new Promise<string>((_, reject) => {
    seen.push(options.signal!);
    options.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
  });

describe("RunTimeout", () => {
  it("三级文案写明阶段、限额和配置字段", () => {
    expect(describeTimeout("command", 600, "3 个进程")).toBe("命令超过 600 秒（runPolicy.timeouts.commandS），已终止它的进程组（3 个进程）");
    expect(new RunTimeout("stage", 3600, "implement-206-1").message).toBe("阶段 implement-206-1 超过 3600 秒（runPolicy.timeouts.stageS），已取消并停掉容器");
    const e = new RunTimeout("ticket", 7200, "#206");
    expect(e.message).toBe("议题 #206 总时长超过 7200 秒（runPolicy.timeouts.ticketS），已取消并停掉容器");
    expect(e).toMatchObject({ name: "RunTimeout", scope: "ticket", limitS: 7200, stage: "#206" });
  });

  it("英文文案", () => {
    setTermLanguage("en", {});
    expect(new RunTimeout("stage", 60, "gate-206").message).toBe("stage gate-206 ran past 60s (runPolicy.timeouts.stageS); cancelled and the container stopped");
    expect(new RunTimeout("ticket", 90, "#206").message).toBe("ticket #206 ran past its total of 90s (runPolicy.timeouts.ticketS); cancelled and the container stopped");
  });
});

describe("timeoutScope", () => {
  it("到点以 RunTimeout 中断；dispose 后不再触发", () => {
    const a = timeoutScope("stage", 5, "review-1-0");
    vi.advanceTimersByTime(4_999);
    expect(a.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(a.signal.reason).toBeInstanceOf(RunTimeout);
    expect(a.signal.reason.message).toContain("review-1-0");
    const b = timeoutScope("stage", 5, "x");
    b.dispose();
    vi.advanceTimersByTime(10_000);
    expect(b.signal.aborted).toBe(false);
  });

  it("跟着父 signal 中断，原因沿用父的；不配时长时只跟父走", () => {
    const parent = timeoutScope("ticket", 10, "#1");
    const child = timeoutScope("stage", undefined, "implement-1-1", parent.signal);
    vi.advanceTimersByTime(10_000);
    expect(child.signal.reason).toBe(parent.signal.reason);
    expect(child.signal.reason.scope).toBe("ticket");
    const never = timeoutScope("stage", undefined, "x");
    vi.advanceTimersByTime(1e9);
    expect(never.signal.aborted).toBe(false);
  });

  it("父已经中断时子立即中断", () => {
    const ctl = new AbortController();
    ctl.abort(new RunTimeout("ticket", 1, "#1"));
    expect(timeoutScope("stage", 100, "x", ctl.signal).signal.reason).toBe(ctl.signal.reason);
  });
});

describe("raceSignal", () => {
  it("promise 先完成照常返回，signal 先中断以它的原因拒绝", async () => {
    const ctl = new AbortController();
    await expect(raceSignal(Promise.resolve(1), ctl.signal)).resolves.toBe(1);
    const p = raceSignal(new Promise(() => {}), ctl.signal);
    const reason = new RunTimeout("ticket", 1, "#1");
    ctl.abort(reason);
    await expect(p).rejects.toBe(reason);
    await expect(raceSignal(Promise.resolve(2), ctl.signal)).rejects.toBe(reason);
  });
});

describe("guardSandbox", () => {
  it("不配时长也没有单个议题 signal 时原样返回", () => {
    const sb = { run: async () => "r", exec: async () => "e" };
    expect(guardSandbox(sb, {})).toBe(sb);
  });

  it("每次 run 是一个阶段：stageS 到点以 RunTimeout 拒绝，阶段名取 run 的 name；各次 run 各自计时", async () => {
    const seen: AbortSignal[] = [];
    const sb = guardSandbox({ run: hangingRun(seen), exec: async () => "e", worktreePath: "/w" }, { stageS: 30 });
    const first = sb.run({ name: "implement-206-1" });
    const caught = first.catch((e: unknown) => e);
    vi.advanceTimersByTime(20_000);
    const second = sb.run({ name: "review-206-0" }).catch((e: unknown) => e);
    vi.advanceTimersByTime(10_000);
    const e1 = (await caught) as RunTimeout;
    expect(e1).toBeInstanceOf(RunTimeout);
    expect(e1.stage).toBe("implement-206-1");
    expect(seen[1]!.aborted).toBe(false);
    vi.advanceTimersByTime(20_000);
    expect(((await second) as RunTimeout).stage).toBe("review-206-0");
    expect(sb.worktreePath).toBe("/w");
  });

  it("单个议题超时：正在跑的 run 和 exec 都以单个议题的 RunTimeout 拒绝，之后的 run / exec 直接拒绝、不进沙箱", async () => {
    const ticket = timeoutScope("ticket", 60, "#206");
    const seen: AbortSignal[] = [];
    const exec = vi.fn((_command: string) => new Promise<string>(() => {}));
    const sb = guardSandbox({ run: hangingRun(seen), exec }, { stageS: 3600, ticket: ticket.signal });
    const running = sb.run({ name: "implement-206-1" }).catch((e: unknown) => e);
    const gate = sb.exec("pnpm test").catch((e: unknown) => e);
    vi.advanceTimersByTime(60_000);
    expect(((await running) as RunTimeout).scope).toBe("ticket");
    expect(((await gate) as RunTimeout).scope).toBe("ticket");
    expect(() => sb.exec("git rev-parse HEAD")).toThrow(RunTimeout);
    await expect(sb.run({ name: "fix-206" })).rejects.toBeInstanceOf(RunTimeout);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
  });
});

describe("asStage", () => {
  it("门槛这类阶段：stageS 到点拒绝，按时完成照常返回；都不配时直接跑", async () => {
    const slow = asStage("gate-206", 10, undefined, () => new Promise(() => {})).catch((e: unknown) => e);
    vi.advanceTimersByTime(10_000);
    expect(((await slow) as RunTimeout).message).toContain("阶段 gate-206 超过 10 秒");
    await expect(asStage("gate-206", 10, undefined, async () => "ok")).resolves.toBe("ok");
    await expect(asStage("gate-206", undefined, undefined, async () => "plain")).resolves.toBe("plain");
  });
});
