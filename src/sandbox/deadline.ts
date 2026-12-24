// 阶段与单个议题时长限制、统一取消传播（S03，#206，ADR 0008）。和空闲超时（agentIdleTimeoutS，只看有没有输出）不同，
// 这里按墙钟计时，agent 一直有输出也会停：
// - 阶段（runPolicy.timeouts.stageS）：一次 agent 会话（implement / review / revise / fix / re-review / rebase / prep 各算一次）或一整次门槛；
// - 单个议题（runPolicy.timeouts.ticketS）：一个议题的 build，从建沙箱到门槛跑完（落地在宿主机上做，不算）。
// 超时时 AbortSignal 带着 RunTimeout 中断：上游 sandbox.run 收到 signal 后把 RunTimeout 原样抛出来，guardSandbox 包过的 exec 也一样，
// 一路传到 main 的落地，打 stuck 并在评论里写明哪一级、哪个阶段、限多少秒（取消原因可追溯）。
// 上游放弃 exec 时不杀容器里的进程，所以超时之后不再往这个容器里发命令：build 的 finally 关沙箱，podman rm -f 停掉整个容器，
// 里面的进程（含 setsid 逃出进程组的）随容器一起结束——这就是阶段 / 单个议题超时「升级为停容器」。单条命令的超时在 podman.ts，杀进程组、不停容器。
// 人工取消（Ctrl-C / SIGTERM）走进程退出：退出钩子同步 podman rm -f 所有开着的容器（podman.ts 和上游 podman() 都有）。
//
// Stage and per-ticket time limits with one cancellation path (S03, #206, ADR 0008). Unlike the idle timeout (agentIdleTimeoutS, which only
// watches for output), these run on wall-clock time, so an agent that keeps printing still gets stopped:
// - stage (runPolicy.timeouts.stageS): one agent session (each implement / review / revise / fix / re-review / rebase / prep) or one whole gate run;
// - ticket (runPolicy.timeouts.ticketS): one ticket's build, from creating the sandbox to the end of the gate (landing happens on the host and isn't counted).
// On timeout an AbortSignal aborts with a RunTimeout: upstream sandbox.run rethrows the signal's reason unchanged, as does exec wrapped by guardSandbox,
// all the way to landing in main, which marks the ticket stuck and says in the comment which level, which stage and what limit (cancellation is traceable).
// Upstream abandons an exec without killing the processes in the container, so nothing more is sent to that container after a timeout: build's finally
// closes the sandbox and podman rm -f stops the whole container, ending everything in it (setsid escapees included) — that is the "escalate to
// stopping the container" for stage / ticket timeouts. Single-command timeouts live in podman.ts and kill the process group without stopping the container.
// Manual cancellation (Ctrl-C / SIGTERM) goes through process exit: the exit hooks synchronously podman rm -f every open container (both podman.ts and upstream podman() have one).
import { t } from "../term.ts";

/** 哪一级时长限制：command 单条命令，stage 阶段，ticket 单个议题。 / Which time limit: command, stage or ticket. */
export type TimeoutScope = "command" | "stage" | "ticket";

/**
 * 墙钟时长超限。message 写明级别、阶段名和限额（字段路径 runPolicy.timeouts.*），落地的 stuck 评论直接用它。
 * A wall-clock limit was exceeded. The message names the level, the stage and the limit (field path runPolicy.timeouts.*); landing's stuck comment uses it as is.
 */
export class RunTimeout extends Error {
  override name = "RunTimeout";
  constructor(
    readonly scope: TimeoutScope,
    readonly limitS: number,
    readonly stage: string,
  ) {
    super(describeTimeout(scope, limitS, stage));
  }
}

const FIELD: Record<TimeoutScope, string> = { command: "commandS", stage: "stageS", ticket: "ticketS" };

/**
 * 超时说明（中英按终端语言）：哪一级、哪个阶段、限额和对应的配置字段。
 * The timeout description (in the terminal language): which level, which stage, the limit and its config field.
 */
export function describeTimeout(scope: TimeoutScope, limitS: number, stage: string): string {
  const field = `runPolicy.timeouts.${FIELD[scope]}`;
  switch (scope) {
    case "command":
      return t(`命令超过 ${limitS} 秒（${field}），已终止它的进程组（${stage}）`, `command ran past ${limitS}s (${field}); its process group was killed (${stage})`);
    case "stage":
      return t(`阶段 ${stage} 超过 ${limitS} 秒（${field}），已取消并停掉容器`, `stage ${stage} ran past ${limitS}s (${field}); cancelled and the container stopped`);
    default:
      return t(`议题 ${stage} 总时长超过 ${limitS} 秒（${field}），已取消并停掉容器`, `ticket ${stage} ran past its total of ${limitS}s (${field}); cancelled and the container stopped`);
  }
}

/**
 * 一个可取消的范围：limitS 秒后以 RunTimeout 中断，父 signal 中断时跟着中断（原因沿用父的）。
 * limitS 不配时只跟父走；父也没有时 signal 永不中断。定时器 unref，不拖住进程退出；用完调 dispose。
 * A cancellable scope: aborts with a RunTimeout after limitS seconds, and follows the parent signal (keeping the parent's reason).
 * Without limitS it only follows the parent; with no parent either, the signal never aborts. The timer is unref'd so it never holds process exit; call dispose when done.
 */
export function timeoutScope(scope: TimeoutScope, limitS: number | undefined, stage: string, parent?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const ctl = new AbortController();
  const onParent = () => ctl.abort(parent?.reason);
  if (parent?.aborted) onParent();
  else parent?.addEventListener("abort", onParent, { once: true });
  const timer = limitS === undefined ? undefined : setTimeout(() => ctl.abort(new RunTimeout(scope, limitS, stage)), limitS * 1000);
  timer?.unref();
  return {
    signal: ctl.signal,
    dispose: () => {
      if (timer) clearTimeout(timer);
      parent?.removeEventListener("abort", onParent);
    },
  };
}

/**
 * promise 和 signal 赛跑：signal 先中断就以它的原因拒绝（promise 本身不会被取消，调用方负责停掉底下的容器）。
 * Race a promise against a signal: if the signal aborts first, reject with its reason (the promise itself isn't cancelled; the caller stops the container underneath).
 */
export function raceSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** guardSandbox 用到的沙箱形状：上游 createSandbox 返回值的子集。 / The sandbox shape guardSandbox needs: a subset of what upstream createSandbox returns. */
interface GuardableSandbox {
  run(options: { name?: string; signal?: AbortSignal }): Promise<unknown>;
  exec(command: string, options?: never): Promise<unknown>;
}

/**
 * 给一个沙箱套上时长限制：每次 run 是一个阶段（stageS，阶段名取 run 的 name），exec 跟单个议题 signal 赛跑。
 * 单个议题 signal 已中断后的 run / exec 直接拒绝，不再往容器里发命令。返回同一个对象的代理，类型不变。
 * Wrap a sandbox with time limits: each run is a stage (stageS, named after the run's name), and exec races the ticket signal.
 * Once the ticket signal has aborted, run / exec reject immediately and nothing more reaches the container. Returns a proxy of the same object, same type.
 */
export function guardSandbox<S extends GuardableSandbox>(sandbox: S, limits: { stageS?: number; ticket?: AbortSignal }): S {
  if (limits.stageS === undefined && limits.ticket === undefined) return sandbox;
  return new Proxy(sandbox, {
    get(target, key, receiver) {
      if (key === "run") {
        return async (options: { name?: string; signal?: AbortSignal }) => {
          limits.ticket?.throwIfAborted();
          const stage = timeoutScope("stage", limits.stageS, options.name ?? "run", limits.ticket);
          try {
            return await target.run({ ...options, signal: stage.signal });
          } finally {
            stage.dispose();
          }
        };
      }
      if (key === "exec") {
        return (command: string, options?: never) => {
          limits.ticket?.throwIfAborted();
          return raceSignal(target.exec(command, options), limits.ticket);
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * 把一段工作当成一个阶段跑（门槛这类不经 sandbox.run 的阶段用）：stageS 秒后或父 signal 中断时以对应原因拒绝。
 * Run a piece of work as one stage (for stages like the gate that don't go through sandbox.run): rejects with the matching reason after stageS seconds or when the parent aborts.
 */
export async function asStage<T>(stage: string, stageS: number | undefined, parent: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (stageS === undefined && parent === undefined) return work();
  parent?.throwIfAborted();
  const scope = timeoutScope("stage", stageS, stage, parent);
  try {
    return await raceSignal(work(), scope.signal);
  } finally {
    scope.dispose();
  }
}
