import { describe, expect, it, vi } from "vitest";
import { withGitSetupRetry } from "../src/git-setup-retry.ts";
import { resolveGateExit } from "../src/gate-result.ts";
import { completedDespiteLoss, completeReason, completionTracker, sessionCompleteLine, settledByAgent, trackAgent } from "../src/session-complete.ts";
import { setTermLanguage } from "../src/term.ts";

// 错误形状照 test/git-setup-retry.test.ts 的夹具：exec 会话丢失、普通 125、看门狗强制结束（中英两份文案）、
// (FiberFailure) 前缀（Effect 包装后 String(e) 带前缀，isExecSessionLost 认不出、要靠 EXEC_SESSION_LOST 全文兜住）。
// Error shapes follow test/git-setup-retry.test.ts's fixtures: a lost exec session, an ordinary 125, the watchdog
// force-end (both language copies), and the (FiberFailure) prefix (after Effect's wrapping String(e) carries the
// prefix, which isExecSessionLost misses — EXEC_SESSION_LOST's whole-text match is what holds).
const execLostError = (provider = "claude-code") =>
  new Error(`${provider} exited with code 125:\nError: no exec session with ID abc123 found: no such exec session`);
const plain125Error = () => new Error("claude-code exited with code 125:\nError: something else went wrong");
const watchdogError = () => new Error("[sandpipe] agent 进程已退出但 podman exec 没有返回，会话 timed out，已强制结束");
const watchdogErrorEn = () => new Error("[sandpipe] the agent process exited but podman exec never returned; the session timed out and was force-ended");
const fiberLostError = () => {
  const e = execLostError();
  e.name = "(FiberFailure) AgentError";
  return e;
};

// 真正的 stream-json result 行形状。 / The real stream-json result line's shape.
const resultLine = (result: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result });

describe("completionTracker（#929）", () => {
  it("result 行里的完成信号算见过，多喂几行恒真", () => {
    const tracker = completionTracker();
    expect(tracker.seen()).toBe(false);
    tracker.feed(resultLine("正文已经写完。\n<promise>COMPLETE</promise>"));
    expect(tracker.seen()).toBe(true);
    tracker.feed(resultLine("没有信号的一行"));
    expect(tracker.seen()).toBe(true);
  });

  it("信号只出现在非 result 行（assistant / tool_result / 提示词原文）不算：全文匹配会误判", () => {
    const tracker = completionTracker();
    tracker.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "<promise>COMPLETE</promise>" }] } }));
    tracker.feed(JSON.stringify({ type: "tool_result", content: "<promise>COMPLETE</promise>" }));
    // 提示词本身就含这串文字（#929 决定）。 / The prompt itself carries the string (#929's decision).
    tracker.feed(JSON.stringify({ type: "user", content: "做完后输出 <promise>COMPLETE</promise> 结束" }));
    tracker.feed(resultLine("没做完"));
    expect(tracker.seen()).toBe(false);
    // 对照：真 result 行来了才算见过。 / Contrast: only a real result line flips seen.
    tracker.feed(resultLine("<promise>COMPLETE</promise>"));
    expect(tracker.seen()).toBe(true);
  });

  it("坏 JSON、非对象、result 不是字符串都按没看到处理，且不抛", () => {
    const tracker = completionTracker();
    expect(() => tracker.feed("<promise>COMPLETE</promise>")).not.toThrow();
    tracker.feed("<promise>COMPLETE</promise>");
    tracker.feed("{broken");
    tracker.feed("");
    tracker.feed("null");
    tracker.feed("42");
    tracker.feed(JSON.stringify({ type: "result", result: 123 }));
    expect(tracker.seen()).toBe(false);
  });
});

describe("completedDespiteLoss（#922 之二）", () => {
  it("已见完成信号 + 三种会话丢失错误形状（exec 125、看门狗中英、FiberFailure 前缀）都算完成", () => {
    expect(completedDespiteLoss(execLostError(), true)).toBe(true);
    expect(completedDespiteLoss(watchdogError(), true)).toBe(true);
    expect(completedDespiteLoss(watchdogErrorEn(), true)).toBe(true);
    expect(completedDespiteLoss(fiberLostError(), true)).toBe(true);
  });

  it("普通 125、其他错误、没见过信号（或信号只在非 result 行）都不算：行为不变", () => {
    expect(completedDespiteLoss(plain125Error(), true)).toBe(false);
    expect(completedDespiteLoss(new Error("usage limit reached"), true)).toBe(false);
    expect(completedDespiteLoss(execLostError(), false)).toBe(false);
    expect(completedDespiteLoss(watchdogError(), false)).toBe(false);
  });
});

describe("trackAgent + settledByAgent（#929 决定：WeakMap 按 agent 查 tracker）", () => {
  it("包过的 agent 喂过 result 行后 settledByAgent 认完成；原 agent 查不到 tracker", () => {
    const base = { parseStreamLine: vi.fn((l: string) => [JSON.parse(l)]) };
    const tracker = completionTracker();
    const wrapped = trackAgent(base, tracker);
    expect(wrapped).not.toBe(base);
    // 上游对每行流输出都调 provider.parseStreamLine。 / Upstream calls provider.parseStreamLine for every streamed line.
    wrapped.parseStreamLine(resultLine("done <promise>COMPLETE</promise>"));
    expect(base.parseStreamLine).toHaveBeenCalledWith(resultLine("done <promise>COMPLETE</promise>"));
    expect(tracker.seen()).toBe(true);
    expect(settledByAgent(execLostError(), wrapped)).toBe(true);
    expect(settledByAgent(watchdogError(), wrapped)).toBe(true);
    expect(settledByAgent(execLostError(), base)).toBe(false);
    expect(settledByAgent(execLostError(), undefined)).toBe(false);
  });

  it("喂过的行没有信号时 settledByAgent 仍为 false：withGitSetupRetry 照旧重试", () => {
    const wrapped = trackAgent({ parseStreamLine: (_l: string) => [] }, completionTracker());
    wrapped.parseStreamLine(resultLine("没做完"));
    wrapped.parseStreamLine("assistant 的普通输出");
    expect(settledByAgent(execLostError(), wrapped)).toBe(false);
  });
});

describe("sessionCompleteLine / completeReason（#929）", () => {
  it("中文：exec 125 和看门狗各一句，带议题号", () => {
    expect(sessionCompleteLine("929", "exec-lost")).toBe("  ⚠ #929 podman exec 返回 125，但会话已输出完成信号，按正常结束处理");
    expect(sessionCompleteLine("929", "watchdog")).toBe("  ⚠ #929 会话被看门狗强制结束，但已输出完成信号，按正常结束处理");
  });

  it("英文文案", () => {
    try {
      setTermLanguage("en", {});
      expect(sessionCompleteLine("929", "exec-lost")).toBe("  ⚠ #929 podman exec returned 125, but the session had already emitted the completion signal; treating it as a normal finish");
      expect(sessionCompleteLine("929", "watchdog")).toBe("  ⚠ #929 the watchdog force-ended the session, but it had already emitted the completion signal; treating it as a normal finish");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("completeReason 按看门狗文案（中英）归 watchdog，其余归 exec-lost", () => {
    expect(completeReason(watchdogError())).toBe("watchdog");
    expect(completeReason(watchdogErrorEn())).toBe("watchdog");
    expect(completeReason(execLostError())).toBe("exec-lost");
    expect(completeReason(plain125Error())).toBe("exec-lost");
  });
});

describe("#922 场景组合（门槛 125 + 会话 125，假依赖）", () => {
  it("门槛 125 读到结果文件 0：unverifiedPass 的通过（#928 的 resolveGateExit）", async () => {
    await expect(resolveGateExit(125, true, async () => 0)).resolves.toEqual({ exitCode: 0, unverifiedPass: true });
  });

  it("会话 125 已输出完成信号：按完成处理，不整段重跑", () => {
    expect(completedDespiteLoss(execLostError(), true)).toBe(true);
  });

  it("settled 为真时 withGitSetupRetry 不原地重试：错误原样抛出、run 只调一次", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    const e = execLostError();
    const sb = { run: vi.fn(async (..._: unknown[]) => { throw e; }) };
    await expect(withGitSetupRetry(sb, { sleep: async (ms) => void sleeps.push(ms), settled: () => true }).run({})).rejects.toBe(e);
    expect(sb.run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    warn.mockRestore();
  });

  it("settled 为假时照旧原地重试：第二次成功", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const sb = { run: vi.fn(async (..._: unknown[]) => {
      calls++;
      if (calls === 1) throw execLostError();
      return "ok";
    }) };
    await expect(withGitSetupRetry(sb, { sleep: async () => {}, settled: () => false }).run({})).resolves.toBe("ok");
    expect(sb.run).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
