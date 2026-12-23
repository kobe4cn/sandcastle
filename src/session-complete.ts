// 会话已输出完成信号但 podman exec 掉了（#922 之二，#929）：exec 返回 125（no such exec session）或被看门狗强制结束
// （137）时，本次会话 stream-json 的 result 行里只要已经出现过完成信号，agent 其实已经做完——合成一个带
// completionSignal 的结果按正常结束往下走，不进 #863 的原地重试（withGitSetupRetry 的 settled）、不整段重跑；
// 没有完成信号的照旧抛出。完成信号只认 result 行：提示词本身就含这串文字、工具结果里也可能出现，全文匹配会把
// 没做完的会话当做完。判定逻辑全在本模块：main.ts 顶层有副作用，不能被测试 import。
// The session already emitted its completion signal but podman exec dropped it (#922 part 2, #929): when exec returns
// 125 (no such exec session) or the watchdog force-ends it (137), and the session's stream-json result lines already
// carried the signal, the agent was actually done — synthesize a result carrying completionSignal and continue as a
// normal finish; no #863 in-place retry (withGitSetupRetry's settled), no full rerun. Without the signal the error
// rethrows as before. The signal only counts on a result line: the prompt itself carries the string and tool results
// can too, so whole-text matching would call an unfinished session done. All the judgement lives in this module:
// main.ts has top-level side effects and can't be imported by tests.

import { isExecSessionLost } from "./git-setup-retry.ts";
import { EXEC_SESSION_LOST } from "./lifecycle.ts";
import { WATCHDOG_EXEC_LOST } from "./models.ts";
import { t } from "./term.ts";

/** implementer 的完成信号（#929）：与 main.ts 的 COMPLETE 同串——main.ts 顶层有副作用，这里 import 不了。 / The implementer's completion signal (#929): the same string as main.ts's COMPLETE — main.ts has top-level side effects and can't be imported here. */
const SIGNAL = "<promise>COMPLETE</promise>";

/** 流输出的行解析成对象才算（照 models.ts 的 isRecord）。 / A streamed line only counts once parsed into an object (models.ts's isRecord). */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 会话完成的证据收集器：每行流输出喂进 feed，result 行里见过完成信号之后 seen() 恒真。 / Collects the session-completed evidence: every streamed line goes into feed, and seen() stays true once a result line carried the signal. */
export interface CompletionTracker {
  feed(line: string): void;
  seen(): boolean;
}

/**
 * 每次会话新建一个：只认 JSON.parse 后 `type === "result"` 且 `result` 是含完成信号的字符串的行。坏 JSON、非对象、
 * 信号只出现在其他字段或其他类型的行里都按没看到处理——不做全文匹配（#929 决定，理由见模块头注释）。
 * One per session: only a parsed line with `type === "result"` and a `result` string carrying the signal counts. Bad
 * JSON, non-objects, and the signal in any other field or line type all count as not seen — no whole-text matching
 * (#929's decision, reasons in the module header).
 */
export function completionTracker(): CompletionTracker {
  let seen = false;
  return {
    feed(line: string): void {
      try {
        const obj: unknown = JSON.parse(line);
        if (!isRecord(obj) || obj.type !== "result" || typeof obj.result !== "string") return;
        if (obj.result.includes(SIGNAL)) seen = true;
      } catch {
        // 坏 JSON 按没看到处理，不抛——上游对 parseStreamLine 抛错按坏行处理。 / Bad JSON counts as not seen and doesn't throw — upstream treats a throwing parseStreamLine as a broken line.
      }
    },
    seen: () => seen,
  };
}

/** agent → tracker（#929 决定）：settled 只拿得到 run 的参数，包过的 agent 用它把 tracker 查回来。 / agent → tracker (#929's decision): settled only sees run's arguments, so a wrapped agent looks its tracker back up here. */
const trackers = new WeakMap<object, CompletionTracker>();

/**
 * 给 agent 包一层 parseStreamLine：先喂 tracker 再交给原实现（上游对每行输出都会调 provider.parseStreamLine，且在
 * exec 的退出码判定之前，所以 125 抛出时 result 行已经喂过）；同时把「新 agent → tracker」记进 WeakMap 供
 * settledByAgent 查。原地重试复用同一个包过的 agent，tracker 的 seen 因此在几次重试之间累积——前一次已经输出过
 * 完成信号就不再重试，这是想要的。
 * Wraps the agent's parseStreamLine: feed the tracker first, then the original (upstream calls provider.parseStreamLine
 * for every output line before judging exec's exit code, so result lines are all fed by the time 125 throws); the
 * wrapped agent → tracker pair goes into the WeakMap for settledByAgent. In-place retries reuse the same wrapped agent,
 * so seen accumulates across retries on purpose: once a try has emitted the signal there is no retry.
 */
export function trackAgent<A extends { parseStreamLine: (l: string) => any }>(agent: A, tracker: CompletionTracker): A {
  const wrapped = {
    ...agent,
    parseStreamLine: (l: string) => {
      tracker.feed(l);
      return agent.parseStreamLine(l);
    },
  };
  trackers.set(wrapped, tracker);
  return wrapped;
}

/**
 * withGitSetupRetry 的 settled 侧（#929）：从 WeakMap 查这个 agent 的 tracker；没包过的 agent（review / verify 等）
 * 查不到，按没见过处理。 / withGitSetupRetry's settled side (#929): looks the agent's tracker up in the WeakMap;
 * agents that were never wrapped (review / verify etc.) miss and count as not seen.
 */
export function settledByAgent(e: unknown, agent: unknown): boolean {
  const tracker = typeof agent === "object" && agent !== null ? trackers.get(agent) : undefined;
  return completedDespiteLoss(e, tracker?.seen() ?? false);
}

/**
 * 看门狗强制结束下会话算不算已完成（#922 之二）：seen 为真、并且错误是 #921 认的三种会话丢失之一时才算。判定和
 * models.ts 撞限额前的守卫共用这三种（EXEC_SESSION_LOST 全文匹配兜住 (FiberFailure) 前缀、isExecSessionLost 锚定
 * 首行加紧跟行、WATCHDOG_EXEC_LOST 认看门狗文案）；models.ts 那边 #957 起还多认 exec 断连的退出码 125 / 137，
 * 这条路径看到的是包装前的原始错误、不跟。msg 的取法也照那里用 String(e)。
 * Whether a watchdog-force-ended session counts as completed (#922 part 2): only when seen and the error is one of
 * #921's three lost-session kinds. The predicates are the three this path shares with the guard before the limit
 * judgement in models.ts (EXEC_SESSION_LOST over the whole text covering (FiberFailure) prefixes, isExecSessionLost
 * anchoring on the first line plus the next one, WATCHDOG_EXEC_LOST for the watchdog wording); models.ts additionally
 * recognises plain exec-disconnect exit codes 125 / 137 since #957 — this path sees the unwrapped error and does not
 * follow. msg is String(e) the same way.
 */
export function completedDespiteLoss(e: unknown, seen: boolean): boolean {
  if (!seen) return false;
  const msg = String(e);
  return EXEC_SESSION_LOST.test(msg) || isExecSessionLost(e) || WATCHDOG_EXEC_LOST.test(msg);
}

/** 会话按完成收尾的原因：exec 会话丢失（125）或看门狗强制结束（137）。 / Why the session counts as completed: a lost exec session (125) or the watchdog force-ending it (137). */
export type SessionCompleteReason = "exec-lost" | "watchdog";

/** 终端文案按原因分开写：125 归 exec 会话丢失，看门狗文案命中归强制结束，其余（不会发生）按 125 写。 / The terminal copy differs by reason: 125 is a lost exec session, a watchdog-wording hit is a force-end, anything else (unreachable) follows 125. */
export function completeReason(e: unknown): SessionCompleteReason {
  return WATCHDOG_EXEC_LOST.test(String(e)) ? "watchdog" : "exec-lost";
}

/**
 * 终端日志中英各一句（#929 验收）：说明会话掉过但已输出完成信号、按正常结束处理。
 * The terminal log, one sentence in each language (#929's acceptance): the session dropped but had emitted the
 * completion signal, so it counts as a normal finish.
 */
export function sessionCompleteLine(issueId: string, reason: SessionCompleteReason): string {
  if (reason === "watchdog") {
    return t(`  ⚠ #${issueId} 会话被看门狗强制结束，但已输出完成信号，按正常结束处理`, `  ⚠ #${issueId} the watchdog force-ended the session, but it had already emitted the completion signal; treating it as a normal finish`);
  }
  return t(`  ⚠ #${issueId} podman exec 返回 125，但会话已输出完成信号，按正常结束处理`, `  ⚠ #${issueId} podman exec returned 125, but the session had already emitted the completion signal; treating it as a normal finish`);
}
