// git 准备命令读配置竞争（exit 128）的原地重试：只重试四条 git 准备命令撞上的读配置错误，其余原样抛出。
// In-place retry for the git-setup config-read race (exit 128): only the race hitting the four git setup commands retries in place; everything else rethrows as is.
import { describe, expect, it, vi } from "vitest";
import { isGitSetupRace, withGitSetupRetry } from "../src/git-setup-retry.ts";
import { retryTransient } from "../src/lifecycle.ts";

// 报错文本照抄上游 ExecError 的形状（test/lifecycle.test.ts「临时错误重跑（#176）」第一个用例）。
// The error text copies upstream ExecError's shape (the first case of test/lifecycle.test.ts's "临时错误重跑（#176）").
const raceError = () =>
  new Error('Command failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files');
// 反例文本照抄 test/lifecycle.test.ts 的「其他退出码 128 的 git 错误」用例。
// The counter-example text copies test/lifecycle.test.ts's other-exit-128 case.
const notARepoError = () =>
  new Error("Command failed (exit 128): git rev-parse --abbrev-ref HEAD\nfatal: not a git repository (or any of the parent directories): .git");

// 假沙箱：run 按调用次数抛错 / 返回，exec / close 只为透传用例存在。
// A fake sandbox: run throws or returns per call; exec / close exist only for the pass-through case.
function fakeSandbox(run: (...args: any[]) => Promise<unknown>) {
  return { run: vi.fn(run), exec: vi.fn(async (_cmd?: string) => "exec-ok"), close: vi.fn(async () => undefined), tag: "gate" };
}

describe("isGitSetupRace（#852）", () => {
  it("四条 git 准备命令 + 读配置报错：命中（Error、stderr 属性都认）", () => {
    expect(isGitSetupRace(raceError())).toBe(true);
    expect(isGitSetupRace(new Error('Command failed (exit 128): git config --global --add safe.directory "/repo"\nfatal: unknown error occurred while reading the configuration files'))).toBe(true);
    expect(isGitSetupRace(new Error('Command failed (exit 128): git config --global user.email "a@b"\nfatal: unknown error occurred while reading the configuration files'))).toBe(true);
    expect(isGitSetupRace(new Error("Command failed (exit 128): git rev-parse --abbrev-ref HEAD\nfatal: unknown error occurred while reading the configuration files"))).toBe(true);
    // stderr 属性优先（照 retryTransient 取文本的办法）。 / A stderr property wins (the way retryTransient extracts text).
    expect(isGitSetupRace({ stderr: 'Command failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files' })).toBe(true);
  });

  it("缺命令或缺报错文本都不算：not a git repository 的 128、agent 会话输出、非 Error 值", () => {
    expect(isGitSetupRace(notARepoError())).toBe(false);
    expect(isGitSetupRace(new Error("Command failed (exit 128): pnpm test\nfatal: unknown error occurred while reading the configuration files"))).toBe(false);
    expect(isGitSetupRace(new Error("fatal: unknown error occurred while reading the configuration files"))).toBe(false);
    expect(isGitSetupRace(undefined)).toBe(false);
  });
});

describe("withGitSetupRetry（#852）", () => {
  it("验收 1：第一次撞读配置竞争、第二次成功——原地重试成功，外层 retryTransient 不产生 transient 事件", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const sb = fakeSandbox(async () => {
      if (++calls === 1) throw raceError();
      return "ok";
    });
    const onRetry = vi.fn();
    const out = await retryTransient("#852", () => withGitSetupRetry(sb, { sleep: record }).run({ name: "implement" }), { sleep: record, onRetry });
    expect(out).toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(2);
    // 只睡了原地重试的 300ms，没有 60000 这类整段重跑的等待。 / Only the in-place 300ms was slept; no whole-step rerun waits like 60000.
    expect(sleeps).toEqual([300]);
    expect(onRetry).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("其他退出码 128 的 git 错误（not a git repository）原样抛出，不原地重试", async () => {
    const e = notARepoError();
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("报错是这句但命令不是 git 准备命令（agent 会话输出）：原样抛出，不原地重试", async () => {
    const e = new Error("Command failed (exit 128): pnpm test\nfatal: unknown error occurred while reading the configuration files");
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("连续 3 次都撞上：把最后一个错误抛出去，交给 retryTransient 兜底", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const e = raceError();
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([300, 300]);
    warn.mockRestore();
  });

  it("原地 3 次用完交给 retryTransient 后按老路整段重跑：下一次尝试成功，onRetry 只回调一次", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const sb = fakeSandbox(async () => {
      calls++;
      if (calls <= 5) throw raceError();
      return "ok";
    });
    const onRetry = vi.fn();
    const out = await retryTransient("#852", () => withGitSetupRetry(sb, { sleep: record }).run({}), { sleep: record, onRetry });
    expect(out).toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(6);
    expect(sleeps).toEqual([300, 300, 60_000, 300, 300]);
    expect(onRetry).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("已取消（stop 为真）不再原地重试：错误原样抛出", async () => {
    const sb = fakeSandbox(async () => {
      throw raceError();
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms), stop: () => true }).run({})).rejects.toThrow("unknown error occurred");
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("等待间隔里才取消（sleep 之后 stop 才为真）：不再发起下一次 run", async () => {
    const sb = fakeSandbox(async () => {
      throw raceError();
    });
    let cancelled = false;
    await expect(withGitSetupRetry(sb, { sleep: async () => void (cancelled = true), stop: () => cancelled }).run({})).rejects.toThrow("unknown error occurred");
    expect(sb.run).toHaveBeenCalledTimes(1);
  });

  it("错误文本命中 NEVER_RETRY_TEXT（如 operation was aborted）不重试", async () => {
    const e = new Error('Command failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files\nError: the operation was aborted');
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("run 之外的成员原样透传（方法绑定 target，this 不丢）", async () => {
    const sb = fakeSandbox(async () => "run-ok");
    const wrapped = withGitSetupRetry(sb);
    await expect(wrapped.exec("git status")).resolves.toBe("exec-ok");
    expect(wrapped.tag).toBe("gate");
    expect(sb.exec).toHaveBeenCalledTimes(1);
    expect(sb.exec.mock.instances[0]).toBe(sb);
    await expect(wrapped.run({})).resolves.toBe("run-ok");
  });
});
