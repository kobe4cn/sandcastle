// 门槛进度：门槛输出逐行实时写进 .sandcastle/logs/gate-<议题号>-<时间戳>.log，并定时打印心跳（已用时间）。
// 终端不逐行打印门槛输出（run 有多个沙箱并行，会混在一起），只打印日志路径和心跳。
// 完整输出在这里自己累积：沙箱传了 onLine 后返回的 stdout 可能只剩末尾一段，档位、flaky 要看完整输出。
//
// Gate progress: gate output is appended line by line to .sandcastle/logs/gate-<issue>-<timestamp>.log, and a heartbeat (elapsed time) is printed periodically.
// The terminal doesn't echo gate output line by line (run has several sandboxes in parallel; it would interleave), only the log path and the heartbeat.
// The full output is accumulated here: once onLine is passed, the sandbox's returned stdout may be only a tail, and tier / flaky detection needs all of it.

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { redactKnown } from "./redact.ts";
import { blankedTokenEnv } from "./sandbox/credentials.ts";
import { t } from "./term.ts";

/**
 * 门槛的环境变量：默认值 NO_COLOR=1、FORCE_COLOR=0 在最前，项目的 env（isolation.env）和 overrides（gate.env）依次覆盖。
 * Gate environment variables: defaults NO_COLOR=1, FORCE_COLOR=0 come first, then the project's env (isolation.env) and overrides (gate.env) override them in turn.
 */
export function gateEnv(env: Record<string, string>, overrides?: Record<string, string>): Record<string, string> {
  return { NO_COLOR: "1", FORCE_COLOR: "0", ...env, ...overrides };
}

/**
 * 验收门槛的 env（#741，blankToken 时）：把平台 token 键（forge 的 tokenEnv 与 PLATFORM_TOKEN_KEYS 的并集，
 * 键集合共用 blankedTokenEnv，不另写清单）从 gateEnv 拼好的 plain env 里删掉——gate.env 里显式写的 token 键会经
 * envPrefix 进入跑不可信 PR 代码的门槛，容器级清空挡不住这一层。删键不置空：置空会让配了凭据清单时的非受管键
 * 变成 K=''、没配清单时命令行多出空值；删键后容器级 env 已由 acceptSandboxEnv 清空，两层结果都是空。dropped 只列
 * 被删且值非空的键名（值是空串的键删掉但不列），供调用方对 gate.env 里显式写的键打警告——isolation.env 里的
 * 同名键也一并删、但不警告。blankToken 为假时原样返回同一份对象、dropped 为空，非验收门槛的命令逐字不变。
 * The acceptance gate's env (#741, with blankToken): platform token keys (the union of the forge's tokenEnv and
 * PLATFORM_TOKEN_KEYS, the key set shared from blankedTokenEnv instead of a second list) are deleted from the
 * plain env assembled by gateEnv — a token key written explicitly in gate.env would reach the gate that runs
 * untrusted PR code through envPrefix, a path the container-level blanking doesn't cover. Keys are deleted, not
 * blanked: blanking would turn a non-managed key into K='' when a credential list is configured and add empty
 * values to the command line without one; with deletion the container-level env is already blanked by
 * acceptSandboxEnv, so both layers end up empty. dropped lists only the deleted keys whose value was non-empty
 * (an empty-string key is deleted but not listed), letting the caller warn about the keys written explicitly in
 * gate.env — a same-named key in isolation.env is dropped too, without a warning. With blankToken false the very
 * same object is returned and dropped is empty: a non-acceptance gate's command stays byte-for-byte unchanged.
 */
export function acceptGateEnv(plain: Record<string, string>, tokenEnv: string | undefined, blankToken: boolean): { env: Record<string, string>; dropped: string[] } {
  if (!blankToken) return { env: plain, dropped: [] };
  const env = { ...plain };
  const dropped: string[] = [];
  for (const key of Object.keys(blankedTokenEnv(tokenEnv))) {
    if (!(key in env)) continue;
    if (env[key] !== "") dropped.push(key);
    delete env[key];
  }
  return { env, dropped };
}

/**
 * 验收门槛沙箱的容器级 env（#741，从 main.ts 搬来的纯函数，好补测试）：blankToken 时把平台 token 键
 * （blankedTokenEnv，与验收会话同一口径）铺成空串盖掉原有值；为假时原样返回。
 * The acceptance gate sandbox's container-level env (#741, moved out of main.ts as a pure function so it can be
 * tested): with blankToken the platform token keys (blankedTokenEnv, the acceptance session's convention) are
 * spread as empty strings over the existing values; without it the env is returned as is.
 */
export function acceptSandboxEnv(env: Record<string, string>, tokenEnv: string | undefined, blankToken: boolean): Record<string, string> {
  return blankToken ? { ...env, ...blankedTokenEnv(tokenEnv) } : env;
}

/** 心跳间隔：5 分钟。 / Heartbeat interval: 5 minutes. */
export const HEARTBEAT_MS = 5 * 60_000;

/**
 * 用时文案：不到一分钟显示秒（小项目的门槛只跑几秒，显示「0.0 分钟」看不出用时），否则分钟。
 * Duration text: seconds under a minute (small projects' gates take seconds, and "0.0 min" says nothing), minutes otherwise.
 */
export const duration = (ms: number) =>
  ms < 60_000 ? t(`${Math.round(ms / 1000)} 秒`, `${Math.round(ms / 1000)}s`) : t(`${(ms / 60_000).toFixed(1)} 分钟`, `${(ms / 60_000).toFixed(1)} min`);

/**
 * 门槛结束时的 ⏱ 行：通过且输出含 GATE_FLAKY 时带「有偶发失败」标记（和 main 兜底检查的写法一致），失败时不带。
 * who 只改开头怎么称呼这次门槛（#619）：集成分支的兜底传「`A` 兜底」/ "fallback on `A`" 之类的显示名，
 * 不给时仍是 #议题号——兜底的 issueId 是 MAIN_CHECK_ID（"main"，租户后缀 _imain 靠它），不能拿来当分支名显示。
 * The ⏱ line when a gate ends: when it passed and the output has GATE_FLAKY, it carries the "flaky failures" marker (same wording as the main fallback check); not on failure.
 * who only changes what the run is called at the head (#619): an integration branch's fallback passes a display name
 * like "`A` fallback" / "fallback on `A`"; without it the #issue-id stays — a fallback's issueId is MAIN_CHECK_ID
 * ("main", the _imain tenant suffix depends on it) and must not be shown as a branch name.
 */
export function gateDoneLine(issueId: string, line: string, passed: boolean, flaky: boolean, who?: string): string {
  const result = passed ? t("，通过", ", passed") : t("，失败", ", failed");
  const mark = passed && flaky ? t("（有偶发失败，重跑通过）", " (flaky failures passed on rerun)") : "";
  return `  ⏱ ${who ?? `#${issueId}`} ${line}${result}${mark}`;
}

/**
 * 合并前守卫拒绝自动合并时的 ◐ 行（#619）：写明拒绝原因和留下的 PR。守卫拒绝原先只在 PR 评论和
 * events.jsonl 里有记录，宿主机日志在「rebase 后重跑门槛」之后直接是「已释放认领」，看不出为什么没合并。
 * reason 是 mergeBlock 已按当前语言渲染好的文案，这里只包外壳。
 * The ◐ line when the pre-merge guard refuses an auto-merge (#619): states the reason and the PR left open. A guard
 * refusal used to be recorded only in the PR comment and events.jsonl; the host log went from "rerunning the gate
 * after a rebase" straight to "released the claim", with no line saying why it didn't merge.
 * reason is mergeBlock's already-rendered copy in the current language; this only wraps it.
 */
export function guardRefusedLine(issueId: string, reason: string, pr: string): string {
  return t(`  ◐ #${issueId} ${reason}，留 PR #${pr}`, `  ◐ #${issueId} ${reason}; PR #${pr} left open`);
}

/**
 * 门槛被基础设施杀掉（podman 断连等）时的一行：说「没跑成」，不说「失败」，也不计入议题的失败。
 * The line when infrastructure killed the gate (podman disconnected, etc.): says "didn't run", not "failed", and doesn't count against the ticket.
 */
export function gateInfraLine(issueId: string, reason: string): string {
  return t(`  ⚠ #${issueId} 门槛没跑成（${reason}），不算失败，稍后重试`, `  ⚠ #${issueId} gate didn't run (${reason}); not a failure, will retry`);
}

/**
 * 门槛结果文件改判时的一行（#922 之一）：podman exec 返回 125 / 255，但 worktree 下的结果文件记着真实退出码，
 * 按文件判（非 0 真失败；0 按通过但不自动合并，文件可被门槛进程伪造，#928 评审），不再整段重跑。只写数字退出码，不回显文件原文。
 * The line when the result file revises the verdict (part of #922): podman exec returned 125 / 255, but the result
 * file under the worktree carries the real exit code, which decides (non-zero a real failure; 0 passed but no
 * auto-merge, since gate processes can forge the file, #928 review) instead of
 * rerunning the whole step. Only the numeric exit code is printed, never the file's raw content.
 */
export function gateResultLine(issueId: string, podmanCode: number, fileCode: number): string {
  const verdict = fileCode === 0
    ? t("显示通过（结果文件可被门槛进程伪造），按通过处理但不自动合并", "shows passed (the file can be forged by gate processes); treating the gate as passed without auto-merge")
    : t(`显示失败（退出码 ${fileCode}），按失败处理`, `shows failed (exit code ${fileCode}); treating the gate as failed`);
  return t(`  ⚠ #${issueId} podman 退出码 ${podmanCode}，但门槛结果文件${verdict}`, `  ⚠ #${issueId} podman exited with ${podmanCode}, but the gate result file ${verdict}`);
}

/**
 * 验收门槛把 gate.env 里显式写的平台 token 键剔掉时的一行警告（#741）：只写键名、不写值（值是平台 token，
 * 不能进终端日志），说明这些键没有进这次门槛。
 * The warning line when the acceptance gate drops platform token keys written explicitly in gate.env (#741): key
 * names only, never values (the values are platform tokens and must not reach the terminal log), saying the keys
 * didn't get into this gate.
 */
export function gateTokenDroppedLine(issueId: string, keys: string[]): string {
  return t(`  ⚠ #${issueId} 验收门槛不带平台 token：gate.env 里的 ${keys.join("、")} 已剔除`, `  ⚠ #${issueId} the acceptance gate carries no platform token: ${keys.join(", ")} from gate.env dropped`);
}

/**
 * 门槛依赖的服务连不上时的一行：打出匹配到的那一行，不说「失败」，也不计入议题的失败。
 * The line when a service the gate depends on is unreachable: prints the matched line, not "failed", and doesn't count against the ticket.
 */
export function gateEnvLine(issueId: string, line: string): string {
  return t(`  ⚠ #${issueId} 门槛依赖的服务连不上（${line}），不算失败，稍后重试`, `  ⚠ #${issueId} a service the gate depends on is unreachable (${line}); not a failure, will retry`);
}

/**
 * 门槛撞上资源超限时的一行（S09c-1，#289）：不算门槛失败（不进 fix 会话），打 stuck 等人调大限额后重跑。
 * The line when the gate hits a resource limit (S09c-1, #289): not a gate failure (no fix session); the ticket is marked stuck until a human raises the cap and reruns.
 */
export function gateResourceLine(issueId: string, line: string): string {
  return t(`  ⚠ #${issueId} 门槛撞上资源超限（${line}），不算门槛失败，打 stuck、不进 fix`, `  ⚠ #${issueId} the gate hit a resource limit (${line}); not a gate failure — marked stuck, no fix session`);
}

/**
 * 议题落地时门槛偶发失败记入了哪些 flaky 议题（可能是复用的老议题，所以说「记入」）；没有议题时返回 undefined，不打。
 * Which flaky tickets the gate's flaky failures were recorded in when the ticket lands (may be reused existing tickets, hence "recorded in"); undefined when there are none, so nothing is printed.
 */
export function flakyTicketsLine(issueId: string, tickets: string[]): string | undefined {
  if (tickets.length === 0) return undefined;
  return t(`  ⚠ #${issueId} 门槛偶发失败已记入 ${tickets.join("、")}`, `  ⚠ #${issueId} gate flaky failures recorded in ${tickets.join(", ")}`);
}

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};

export interface GateProgress {
  /** 日志文件路径。 / Path of the log file. */
  path: string;
  /** 传给 exec 的 onLine：去掉 ANSI 转义码、过脱敏后追加一行到日志文件并留在内存里。 / onLine for exec: strips ANSI escape codes and redacts, then appends the line to the log file and keeps it in memory. */
  onLine(line: string): void;
  /** 到目前为止的完整输出。 / The full output so far. */
  output(): string;
  /** 停掉心跳；门槛结束或抛错后都要调用。 / Stop the heartbeat; call when the gate ends or throws. */
  stop(): void;
}

/**
 * 开始记录一次门槛：建日志文件（同一秒重名时加 -2、-3 后缀），打印路径，启动心跳（unref，不让进程挂着）。
 * Start recording one gate run: create the log file (suffix -2, -3 on a same-second name clash), print its path, start the heartbeat (unref'd so it never keeps the process alive).
 */
export function startGateProgress(opts: {
  issueId: string;
  logDir: string;
  intervalMs?: number;
  now?: () => number;
  log?: (s: string) => void;
}): GateProgress {
  const { issueId, logDir, intervalMs = HEARTBEAT_MS, now = Date.now, log = console.log } = opts;
  mkdirSync(logDir, { recursive: true });
  const started = now();
  const base = `gate-${issueId}-${stamp(started)}`;
  let path = join(logDir, `${base}.log`);
  for (let i = 2; existsSync(path); i++) path = join(logDir, `${base}-${i}.log`);
  // 先建空文件，占住文件名，也让用户马上能 tail -f。
  // Create the empty file first to claim the name and let the user tail -f right away.
  appendFileSync(path, "");
  log(t(`  📄 #${issueId} 门槛输出实时写进 ${path}`, `  📄 #${issueId} gate output is written live to ${path}`));

  const lines: string[] = [];
  const timer = setInterval(() => {
    const took = duration(now() - started);
    log(t(`  ⏳ #${issueId} 门槛已跑 ${took}，输出见 ${path}`, `  ⏳ #${issueId} gate running for ${took}, output in ${path}`));
  }, intervalMs);
  timer.unref();

  let writeFailed = false;
  return {
    path,
    onLine(raw) {
      // 去掉 ANSI 转义码、过脱敏（#237）：日志文件和 output() 都是纯文本，且不含登记过的敏感值。
      // Strip ANSI escape codes and pass redaction (#237): the log file and output() are plain text and carry no registered secret.
      const line = redactKnown(stripVTControlCharacters(raw));
      lines.push(line);
      if (writeFailed) return;
      // 写日志失败（磁盘满、目录被删）不能打断门槛：警告一次，之后不再写，完整输出仍留在内存里。
      // A failed log write (disk full, directory removed) must not break the gate: warn once, stop writing, keep the full output in memory.
      try {
        appendFileSync(path, `${line}\n`);
      } catch (e) {
        writeFailed = true;
        log(t(`  ⚠ #${issueId} 门槛日志写不进 ${path}（${(e as Error).message}），之后不再写，门槛照跑`, `  ⚠ #${issueId} could not write the gate log ${path} (${(e as Error).message}); no longer writing it, the gate keeps running`));
      }
    },
    output: () => lines.join("\n"),
    stop: () => clearInterval(timer),
  };
}
