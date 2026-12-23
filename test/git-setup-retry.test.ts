// git 准备命令读配置竞争（exit 128）的原地重试：只重试四条 git 准备命令撞上的读配置错误，其余原样抛出。
// In-place retry for the git-setup config-read race (exit 128): only the race hitting the four git setup commands retries in place; everything else rethrows as is.
import { describe, expect, it, vi } from "vitest";
import { ensureSafeDirectory, GIT_SETUP_TIMEOUT_MS, isExecSessionLost, isGitSetupRace, isGitSetupTimeout, retryGitSetup, safeDirectoryCommand, withGitSetupRetry } from "../src/git-setup-retry.ts";
import { EXEC_SESSION_LOST, retryTransient, TRANSIENT } from "../src/lifecycle.ts";
import { RunTimeout } from "../src/sandbox/deadline.ts";

// 报错文本照抄上游 ExecError 的形状（test/lifecycle.test.ts「临时错误重跑（#176）」第一个用例）。
// The error text copies upstream ExecError's shape (the first case of test/lifecycle.test.ts's "临时错误重跑（#176）").
const raceError = () =>
  new Error('Command failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files');
// 反例文本照抄 test/lifecycle.test.ts 的「其他退出码 128 的 git 错误」用例。
// The counter-example text copies test/lifecycle.test.ts's other-exit-128 case.
const notARepoError = () =>
  new Error("Command failed (exit 128): git rev-parse --abbrev-ref HEAD\nfatal: not a git repository (or any of the parent directories): .git");

// #863 的另两类错误文本：git 准备命令超时（上游 GitSetupTimeoutError 经 Effect 包装成 FiberFailure，message 才是原文）
// 与 podman exec 会话丢失（AgentError：provider 名 + exited with code 125: 冒号后换行 + podman 自己的报错）。
// The two other error texts from #863: a git setup command timeout (upstream GitSetupTimeoutError wrapped into
// FiberFailure by Effect; message is the original text) and a lost podman exec session (AgentError: provider name +
// "exited with code 125:" + a newline + podman's own error).
const timeoutError = () => {
  const e = new Error('Git command timed out after 10000ms: git config --global user.email "a@b"');
  e.name = "(FiberFailure) GitSetupTimeoutError";
  return e;
};
const execLostError = (provider = "claude-code") =>
  new Error(`${provider} exited with code 125:\nError: no exec session with ID abc123 found: no such exec session`);
const plain125Error = () => new Error("claude-code exited with code 125:\nError: something else went wrong");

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

  it("判定锚定错误首行（#857）：报错文本在第 2 行起（agent 输出里带上了命令和那句报错）不算", () => {
    expect(isGitSetupRace(new Error('Agent output mentioned\nCommand failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files'))).toBe(false);
    expect(isGitSetupRace({ stderr: 'prep-1 的会话输出里有\nCommand failed (exit 128): git rev-parse --abbrev-ref HEAD\nfatal: unknown error occurred while reading the configuration files' })).toBe(false);
  });

  it("判定锚定错误首行（#857）：FiberFailure 包装照样命中——errorText 取 message 才拿得到原文首行", () => {
    // 上游 Effect.runPromise 抛出时包成 FiberFailure：String(e) 是「(FiberFailure) ExecError: Command failed…」加堆栈，message 才是原文。 / Errors from upstream Effect.runPromise arrive as FiberFailure: String(e) is "(FiberFailure) ExecError: Command failed…" plus a stack; message is the original text.
    const e = new Error('Command failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files');
    e.name = "(FiberFailure) ExecError";
    expect(isGitSetupRace(e)).toBe(true);
    expect(isGitSetupRace({ stderr: 'Command failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files' })).toBe(true);
  });

  it("判定锚定错误首行（#857）：退出码不是 128 不算", () => {
    expect(isGitSetupRace(new Error('Command failed (exit 137): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files'))).toBe(false);
  });

  it("判定锚定错误首行（#857）：ensureSafeDirectory 自己拼的错误首行（探测命令开头）仍然命中", () => {
    expect(isGitSetupRace(new Error(`Command failed (exit 128): ${safeDirectoryCommand()}\nfatal: unknown error occurred while reading the configuration files`))).toBe(true);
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

// #863：git 准备命令超时与 podman exec 会话丢失也由同一层原地重试，次数用完同样交给 retryTransient（超时本就被
// TRANSIENT 的 timed out 认出；会话丢失靠新增的 EXEC_SESSION_LOST 进 TRANSIENT，不再归 unknown）。
// #863: a git setup command timeout and a lost podman exec session retry in place through the same layer too, falling
// to retryTransient with attempts spent (the timeout was already matched by TRANSIENT's "timed out"; the lost session
// rides the new EXEC_SESSION_LOST into TRANSIENT instead of landing in unknown).
describe("isGitSetupTimeout 与另两类原地重试（#863）", () => {
  it("超时锚定错误首行：Git command timed out after Nms + git 准备命令才认，FiberFailure 包装照样命中", () => {
    expect(isGitSetupTimeout(timeoutError())).toBe(true);
    expect(isGitSetupTimeout(new Error("Git command timed out after 30000ms: git rev-parse --abbrev-ref HEAD"))).toBe(true);
    expect(isGitSetupTimeout(new Error(`Git command timed out after 30000ms: ${safeDirectoryCommand()}`))).toBe(true);
  });

  it("反例：timed out 不在首行（agent 输出里带上）、超时的不是 git 准备命令、非 Error 值都不算", () => {
    expect(isGitSetupTimeout(new Error('Agent output mentioned\nGit command timed out after 10000ms: git config --global user.email "a@b"'))).toBe(false);
    expect(isGitSetupTimeout(new Error("Git command timed out after 10000ms: pnpm test"))).toBe(false);
    expect(isGitSetupTimeout(undefined)).toBe(false);
  });

  it("GIT_SETUP_TIMEOUT_MS 是 30 秒常量（决定 A：统一加长、不做配置，五处 createSandbox / prep 传同一值）", () => {
    expect(GIT_SETUP_TIMEOUT_MS).toBe(30_000);
  });

  it("验收 1（超时）：第一次撞 git 准备命令超时、第二次成功——原地重试成功，外层 retryTransient 不产生 transient 事件", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const sb = fakeSandbox(async () => {
      if (++calls === 1) throw timeoutError();
      return "ok";
    });
    const onRetry = vi.fn();
    const out = await retryTransient("#863", () => withGitSetupRetry(sb, { sleep: record }).run({}), { sleep: record, onRetry });
    expect(out).toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([300]);
    expect(onRetry).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("验收 2（exec 会话丢失）：第一次丢会话、第二次成功——原地重试成功，不整段重跑", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const sb = fakeSandbox(async () => {
      if (++calls === 1) throw execLostError();
      return "ok";
    });
    const onRetry = vi.fn();
    const out = await retryTransient("#863", () => withGitSetupRetry(sb, { sleep: record }).run({}), { sleep: record, onRetry });
    expect(out).toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([300]);
    expect(onRetry).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("验收 3（超时次数用完交给 retryTransient）：原地 3 次用完按老路整段重跑，下一次尝试成功", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const sb = fakeSandbox(async () => {
      calls++;
      if (calls <= 3) throw timeoutError();
      return "ok";
    });
    const onRetry = vi.fn();
    const out = await retryTransient("#863", () => withGitSetupRetry(sb, { sleep: record }).run({}), { sleep: record, onRetry });
    expect(out).toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([300, 300, 60_000]);
    expect(onRetry).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("exec 会话丢失次数用完同样交给 retryTransient 整段重跑（TRANSIENT 认得，不再归 unknown）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const sb = fakeSandbox(async () => {
      calls++;
      if (calls <= 3) throw execLostError();
      return "ok";
    });
    const onRetry = vi.fn();
    const out = await retryTransient("#863", () => withGitSetupRetry(sb, { sleep: record }).run({}), { sleep: record, onRetry });
    expect(out).toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([300, 300, 60_000]);
    expect(onRetry).toHaveBeenCalledTimes(1);
    // TRANSIENT 认出会话丢失的文本：分类不再落 unknown。 / TRANSIENT recognises the lost-session text: classification no longer lands in unknown.
    expect(TRANSIENT.test(execLostError().message)).toBe(true);
    warn.mockRestore();
  });

  it("普通 125（非 exec 会话丢失的形状）原样抛出：不原地重试，TRANSIENT 也不认", async () => {
    const e = plain125Error();
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    expect(TRANSIENT.test(e.message)).toBe(false);
  });

  it("EXEC_SESSION_LOST 锚定 exited with code 125 的形状：provider 名任意，缺退出码形状或退出码不同都不算", () => {
    expect(EXEC_SESSION_LOST.test(execLostError().message)).toBe(true);
    expect(EXEC_SESSION_LOST.test(execLostError("codex").message)).toBe(true);
    expect(EXEC_SESSION_LOST.test("Error: no exec session with ID abc123 found: no such exec session")).toBe(false);
    expect(EXEC_SESSION_LOST.test(execLostError().message.replace("code 125", "code 1"))).toBe(false);
  });

  it("settled 为 true（#929，会话已输出完成信号）：不进原地重试，错误原样抛出、run 只调一次", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const e = execLostError();
    const sb = fakeSandbox(async () => {
      throw e;
    });
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms), settled: () => true }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    warn.mockRestore();
  });

  it("settled 为 false：照旧原地重试，第二次成功", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const sb = fakeSandbox(async () => {
      if (++calls === 1) throw execLostError();
      return "ok";
    });
    const out = await withGitSetupRetry(sb, { sleep: record, settled: () => false }).run({});
    expect(out).toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([300]);
    warn.mockRestore();
  });

  it("不传 settled：行为与原来完全一致（exec 会话丢失照旧原地重试）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const sb = fakeSandbox(async () => {
      if (++calls === 1) throw execLostError();
      return "ok";
    });
    const out = await withGitSetupRetry(sb, { sleep: record }).run({});
    expect(out).toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([300]);
    warn.mockRestore();
  });
});

// 验收打回（2026-12-17，PR #878）：会话丢失的原地重试判定要锚定首行加紧跟行——全文匹配的 EXEC_SESSION_LOST
// 连退出码 1、只在详情里引用这段文本的错误也命中，真失败被当成抖动原地重试 3 次。TRANSIENT 分类侧不动（retryTransient /
// classifyFailure 拿到的文本带 stderr 和包装前缀，锚定首行会漏掉真错，见 lifecycle.ts 的注释）；超时一类同时补判定
// 接线的反例——isGitSetupTimeout 换成不锚定的 /timed out/ 时，这些用例必须打红。
// Acceptance reject (2026-12-17, PR #878): the lost session's in-place retry predicate must anchor the first line plus
// the line right after — the whole-text EXEC_SESSION_LOST also matched an exit-1 error that merely quoted the text in its
// detail, and a real failure got retried in place three times as a flake. The TRANSIENT classification side stays
// untouched (the text retryTransient / classifyFailure see carries stderr and wrapping prefixes, so a first-line anchor
// would miss real errors; see lifecycle.ts's comment); the timeout kind gains wiring negatives too — these cases must go
// red if isGitSetupTimeout were swapped for an unanchored /timed out/.
describe("isExecSessionLost 与判定接线的反例（#863 验收打回）", () => {
  it("正例：首行是 <provider> exited with code 125:、紧跟行是 podman 的报错——provider 名任意", () => {
    expect(isExecSessionLost(execLostError())).toBe(true);
    expect(isExecSessionLost(execLostError("codex"))).toBe(true);
  });

  it("反例 1：退出码为 1、只在详情里引用这段文本的不算", () => {
    expect(isExecSessionLost(new Error(`claude-code exited with code 1:\nagent output mentioned\n${execLostError().message}`))).toBe(false);
  });

  // 紧跟行正好是 podman 原句、只有退出码不同：反例 1 锁不住首行的 125（那里紧跟行本来就不匹配），这里锁住——
  // 正则里的 125 一放宽（如改成 \d+）这条就变红。
  // The next line is exactly podman's sentence and only the exit code differs: 反例 1 can't pin the first line's 125
  // (its next line doesn't match anyway), this one pins it — relaxing 125 in the regex (say to \d+) turns it red.
  it("反例 1b：退出码是 1 但紧跟行正好是 podman 原句也不算——首行必须是 125", () => {
    expect(isExecSessionLost(new Error(execLostError().message.replace("code 125", "code 1")))).toBe(false);
  });

  it("反例 2：125 文本嵌在更深的行（外层报错引用）不算", () => {
    expect(isExecSessionLost(new Error(`session wrapper failed\n${execLostError().message}`))).toBe(false);
  });

  it("反例 3：首行像会话丢失，但 podman 那句不在紧跟行（中间隔了别的输出）不算", () => {
    expect(isExecSessionLost(new Error("claude-code exited with code 125:\nretry log follows\nError: no exec session with ID abc123 found: no such exec session"))).toBe(false);
  });

  it("反例 1 接线：退出码为 1、详情引用文本的错误不原地重试——run 只调一次、原样抛出", async () => {
    const e = new Error(`claude-code exited with code 1:\nagent output mentioned\n${execLostError().message}`);
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("反例 2 接线：125 文本嵌在更深行不原地重试——run 只调一次、原样抛出", async () => {
    const e = new Error(`session wrapper failed\n${execLostError().message}`);
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("超时接线反例：timed out 只在第 2 行（agent 输出引用）不原地重试——run 只调一次", async () => {
    const e = new Error('Agent output mentioned\nGit command timed out after 10000ms: git config --global user.email "a@b"');
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("超时接线反例：阶段超时（RunTimeout）不是 git 准备超时——run 只调一次、原样抛出", async () => {
    const e = new RunTimeout("stage", 900, "implement");
    const sb = fakeSandbox(async () => {
      throw e;
    });
    const sleeps: number[] = [];
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms) }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});

// prep 路径（#857）：prep 走顶层 sandcastle.run、不经沙箱代理，编排接线在 main.ts（顶层有副作用测不了），
// 通过 retryGitSetup 这层薄封装测，照「验收 1」的写法套上 retryTransient。
// The prep path (#857): prep goes through the top-level sandcastle.run and bypasses the sandbox proxy; the orchestration
// wiring lives in main.ts (top-level side effects, untestable), so tests go through the retryGitSetup wrapper, wrapped in
// retryTransient like acceptance 1.
describe("retryGitSetup（#857 prep 路径）", () => {
  it("验收 1：第一次撞读配置竞争、第二次成功——原地重试成功，外层 retryTransient 不产生 transient 事件", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const fakeRun = vi.fn(async () => {
      if (++calls === 1) throw raceError();
      return "ok";
    });
    const onRetry = vi.fn();
    const out = await retryTransient("prep #1", () => retryGitSetup(fakeRun, { sleep: record }), { sleep: record, onRetry });
    expect(out).toBe("ok");
    expect(fakeRun).toHaveBeenCalledTimes(2);
    // 只睡了原地重试的 300ms，没有 60000 这类整段重跑的等待。 / Only the in-place 300ms was slept; no whole-step rerun waits like 60000.
    expect(sleeps).toEqual([300]);
    expect(onRetry).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("报错文本在非首行（agent 输出里）不算竞争：不原地重试，错误原样交给外层 retryTransient 兜底", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const e = new Error('Agent output mentioned\nCommand failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files');
    const sleeps: number[] = [];
    const record = async (ms: number) => void sleeps.push(ms);
    // 内层：retryGitSetup 只调一次就把错误原样抛出，不 sleep。 / Inner: retryGitSetup calls once and rethrows as is, with no sleep.
    const inner = vi.fn(async () => {
      throw e;
    });
    await expect(retryGitSetup(inner, { sleep: record })).rejects.toBe(e);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    // 外层：错误仍被 TRANSIENT 认出，照老路整段重跑 3 次后抛出——每次尝试 fakeRun 只跑一次，没有 300ms 的原地重试。
    // Outer: TRANSIENT still recognises the error and reruns the whole step 3 times as before — fakeRun runs once per attempt, with no 300ms in-place retry.
    const fakeRun = vi.fn(async () => {
      throw e;
    });
    const onRetry = vi.fn();
    await expect(retryTransient("prep #1", () => retryGitSetup(fakeRun, { sleep: record }), { sleep: record, onRetry })).rejects.toBe(e);
    expect(fakeRun).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([60_000, 300_000, 900_000]);
    expect(onRetry).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});


// 假 exec：按队列依次返回结果，队列用完重复最后一个（Sandbox.exec 返回结果对象、不抛错）。
// A fake exec: returns queue entries in order, repeating the last one (Sandbox.exec resolves with a result object; it doesn't throw).
function queuedExec(results: Array<{ exitCode: number; stderr?: string }>) {
  let i = 0;
  return vi.fn(async (_cmd: string) => {
    const r = results[Math.min(i, results.length - 1)];
    i++;
    return { exitCode: r.exitCode, stdout: "", stderr: r.stderr ?? "" };
  });
}

describe("safeDirectoryCommand / ensureSafeDirectory（#853）", () => {
  const raceStderr = "fatal: unknown error occurred while reading the configuration files";

  it("拼命令：已有这一项先 --fixed-value --get 探测，没有才 || 追加一次；2>&1 只在探测那一侧", () => {
    const cmd = safeDirectoryCommand();
    expect(cmd).toContain(`--fixed-value --get safe.directory "$PWD"`);
    expect(cmd).toContain(`|| git config --global --add safe.directory "$PWD"`);
    // 2>&1 只出现在 || 左侧（探测步吞掉自己的报错）；--add 那一侧不加，失败要原样暴露给重试判断。
    // 2>&1 only appears left of || (the probe swallows its own error); the --add side must not have it so its failure stays visible to the retry judgement.
    expect(cmd.indexOf("2>&1")).toBeLessThan(cmd.indexOf("||"));
    expect(cmd.slice(cmd.indexOf("||"))).not.toContain("2>&1");
    // 追加那一侧不吞错（#857 验收评论）：不以 || true 结尾、|| 只出现一次、以 --add safe.directory "$PWD" 结尾。
    // The append side swallows nothing (#857's review comment): no trailing || true, exactly one ||, ending with --add safe.directory "$PWD".
    expect(cmd).not.toMatch(/\|\|\s*true\s*$/);
    expect(cmd.split("||").length - 1).toBe(1);
    expect(cmd.endsWith(`--add safe.directory "$PWD"`)).toBe(true);
  });

  it("exitCode 0（已有这一项，|| 短路）：exec 只调一次，成功返回不 sleep", async () => {
    const exec = queuedExec([{ exitCode: 0 }]);
    const sleeps: number[] = [];
    await expect(ensureSafeDirectory(exec, { sleep: async (ms) => void sleeps.push(ms) })).resolves.toBeUndefined();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][0]).toBe(safeDirectoryCommand());
    expect(sleeps).toEqual([]);
  });

  it("第一次 128 读配置竞争、第二次成功：原地重试不抛，sleep 300ms 一次", async () => {
    const exec = queuedExec([{ exitCode: 128, stderr: raceStderr }, { exitCode: 0 }]);
    const sleeps: number[] = [];
    await expect(ensureSafeDirectory(exec, { sleep: async (ms) => void sleeps.push(ms) })).resolves.toBeUndefined();
    expect(exec).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([300]);
  });

  it("128 但不是读配置竞争（not a git repository）：直接抛、只调一次，错误文本带命令", async () => {
    const exec = queuedExec([{ exitCode: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git" }]);
    const sleeps: number[] = [];
    const err = await ensureSafeDirectory(exec, { sleep: async (ms) => void sleeps.push(ms) }).catch((e) => e);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain(safeDirectoryCommand());
    expect(err.message).toContain("not a git repository");
    // 不设 .stderr 属性：errorText 会只看 stderr、里面没有命令，isGitSetupRace 与 retryTransient 就认不出。 / No .stderr property: errorText would look only at stderr, which lacks the command, and isGitSetupRace and retryTransient would miss it.
    expect(err).not.toHaveProperty("stderr");
  });

  it("其他非 0 退出码（exitCode 1，哪怕报错文本像读配置竞争）：直接抛、不重试", async () => {
    const exec = queuedExec([{ exitCode: 1, stderr: raceStderr }]);
    const sleeps: number[] = [];
    await expect(ensureSafeDirectory(exec, { sleep: async (ms) => void sleeps.push(ms) })).rejects.toThrow("Command failed (exit 1)");
    expect(exec).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("连续 3 次读配置竞争：重试到次数用完抛出，文本被 TRANSIENT 认出且含命令，交给 retryTransient 兜底", async () => {
    const exec = queuedExec([{ exitCode: 128, stderr: raceStderr }]);
    const sleeps: number[] = [];
    const err = await ensureSafeDirectory(exec, { sleep: async (ms) => void sleeps.push(ms) }).catch((e) => e);
    expect(exec).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([300, 300]);
    expect(TRANSIENT.test(err.message)).toBe(true);
    expect(err.message).toContain(safeDirectoryCommand());
  });

  it("错误文本命中 NEVER_RETRY_TEXT（如 operation was aborted）不重试，直接抛", async () => {
    const exec = queuedExec([{ exitCode: 128, stderr: `${raceStderr}\nError: the operation was aborted` }]);
    const sleeps: number[] = [];
    await expect(ensureSafeDirectory(exec, { sleep: async (ms) => void sleeps.push(ms) })).rejects.toThrow("operation was aborted");
    expect(exec).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});
