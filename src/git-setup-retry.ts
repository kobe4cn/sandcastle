// git 准备命令读配置竞争（exit 128）的原地重试（#850 / #852 / #857）：上游 sandbox.run 每次开跑前都会在沙箱里执行四条
// git 准备命令（safe.directory、user.name、user.email、rev-parse --abbrev-ref HEAD），宿主机写共享的 .git/config
//（锁文件、改名）时容器经挂载读到写了一半的文件，报 fatal: unknown error occurred while reading the configuration
// files（退出码 128）。原先这个错误一路上抛，被 lifecycle.ts 的 retryTransient 当临时错误等整分钟再整段重跑；这里
// 把沙箱包一层，只对这类错误原地短暂重试（默认 3 次尝试、间隔 300ms），用完才交给 retryTransient 兜底。判定锚定错误
// 首行（Command failed (exit 128): <命令>，#857）——agent 输出里同时出现命令和那句报错不算。prep 走顶层 sandcastle.run、
// 不经沙箱代理，用 retryGitSetup 薄封装原地重试整段调用。判断逻辑全在本模块：main.ts 顶层有副作用，不能被测试 import。
// 不放进 src/sandbox/（整个目录受保护，ADR 0008）。
// #863 起同一层还认两类沙箱抖动：git 准备命令超时（上游默认 10 秒，5 并发、机器负载高时偶发超过；超时统一改成
// GIT_SETUP_TIMEOUT_MS 的 30 秒，main.ts 五处 createSandbox / prep 传同一值——沙箱的超时在创建时定死，重试沿用同一超时）
// 和 podman exec 会话丢失（isExecSessionLost）。三类判定都锚定错误首行；会话丢失还要求 podman 那句报错紧跟着首行的
// 下一行（验收打回收紧）——TRANSIENT 分类侧仍用 lifecycle.ts 的 EXEC_SESSION_LOST 全文匹配，见 isExecSessionLost 的注释。
// In-place retry for the git-setup config-read race (exit 128) (#850 / #852 / #857): upstream sandbox.run runs four git setup
// commands in the sandbox before every session (safe.directory, user.name, user.email, rev-parse --abbrev-ref HEAD);
// while the host writes the shared .git/config (lock file, rename) the container reads the half-written file through
// the mount, reporting "fatal: unknown error occurred while reading the configuration files" (exit 128). The error used
// to bubble up and retryTransient would wait out a whole minute and rerun the entire step; this wraps the sandbox so
// only this error retries in place briefly (3 attempts, 300ms apart by default) before falling back to retryTransient.
// The judgement anchors on the error's first line (Command failed (exit 128): <command>, #857) — a command and that
// sentence co-occurring inside agent output doesn't count. Prep goes through the top-level sandcastle.run, bypassing the
// sandbox proxy, so retryGitSetup wraps that whole call in the same in-place retry. All the judgement lives here:
// main.ts has top-level side effects and can't be imported by tests. Kept out of
// src/sandbox/ (the whole directory is protected, ADR 0008).
// Since #863 the same layer recognises two more sandbox flakes: a git setup command timeout (upstream's 10s default
// trips now and then under load with 5 parallel tickets; the timeout becomes GIT_SETUP_TIMEOUT_MS's uniform 30s, passed
// by main.ts at all five createSandbox / prep sites — a sandbox's timeouts are fixed at creation, so retries keep the
// same timeout) and a lost podman exec session (isExecSessionLost). All three judgements anchor on the error's first
// line; the lost session additionally requires podman's sentence on the line right after (tightened on the acceptance
// reject) — the TRANSIENT classification side keeps matching lifecycle.ts's EXEC_SESSION_LOST over the whole text; see
// isExecSessionLost's doc.

import { NEVER_RETRY_TEXT } from "./lifecycle.ts";
import { t } from "./term.ts";

/** 四条 git 准备命令加上 #853 探测命令的开头（上游 setUpSandboxGit 与 ensureSafeDirectory，错误首行形如 Command failed (exit 128): <命令>）。 / The four git setup commands plus #853's probe prefix (upstream setUpSandboxGit and ensureSafeDirectory; an error's first line looks like `Command failed (exit 128): <command>`). */
const GIT_SETUP_COMMANDS = /git config --global --add safe\.directory|git config --global user\.(?:name|email)|git rev-parse --abbrev-ref HEAD|git config --global --fixed-value --get safe\.directory/;
/** 读配置竞争的报错文本（宿主机写 .git/config 被容器读到中间状态，#176）。 / The config-read race's error text (the container reads .git/config mid-write by the host, #176). */
const CONFIG_READ_RACE = /unknown error occurred while reading the configuration files/i;
/** 锚定错误首行的判定（#857）：命令要跟在首行 Command failed (exit 128): 之后。 / The first-line-anchored judgement (#857): the command must follow `Command failed (exit 128): ` on the first line. */
const RACE_FIRST_LINE = new RegExp(`^Command failed \\(exit 128\\): (?:${GIT_SETUP_COMMANDS.source})`);
/** git 准备命令超时的报错首行（上游 GitSetupTimeoutError 的 message，#863）：命令要跟在首行 Git command timed out after <毫秒>: 之后。 / The git-setup timeout's error first line (upstream GitSetupTimeoutError's message, #863): the command must follow `Git command timed out after <ms>: ` on the first line. */
const TIMEOUT_FIRST_LINE = new RegExp(`^Git command timed out after \\d+ms: (?:${GIT_SETUP_COMMANDS.source})`);
/** podman exec 会话丢失的报错首行（上游 AgentError 的 message 是 <provider> exited with code <N>:\n<detail>，#863）。 / The lost exec session's first line (upstream AgentError's message is `<provider> exited with code <N>:\n<detail>`, #863). */
const SESSION_LOST_FIRST_LINE = /^\S+ exited with code 125:\s*$/i;
/** podman exec 会话丢失的紧跟行：podman 自己的报错，要紧跟着首行那一行（验收打回收紧）。 / The lost exec session's next line: podman's own error, required right after the first line (tightened on the acceptance reject). */
const SESSION_LOST_NEXT_LINE = /^\s*Error: no exec session with ID \S+ found: no such exec session\s*$/i;

/** git 准备命令的统一超时（#863 决定 A）：上游默认 10 秒，5 并发、机器负载高时偶发超时；统一加长到 30 秒，main.ts 五处 createSandbox / prep 传同一值，不做配置项。原地重试沿用同一超时——沙箱的超时在创建时定死（上游 SandboxRunOptions 不收 timeouts），「重试时加长」对沙箱路径做不到。 / The uniform git-setup timeout (#863, decision A): upstream's 10s default trips now and then under load with 5 parallel tickets; uniformly raised to 30s, passed by main.ts at all five createSandbox / prep sites, no config item. Retries keep the same timeout — a sandbox's timeouts are fixed at creation (upstream SandboxRunOptions takes no timeouts), so "lengthen on retry" isn't reachable for the sandbox paths. */
export const GIT_SETUP_TIMEOUT_MS = 30_000;

/**
 * 照 retryTransient 取文本的办法取要判定的文本：有字符串 .stderr 用它；否则 Error 取 message——上游错误经
 * Effect.runPromise 抛出时包成 FiberFailure，String(e) 是「(FiberFailure) ExecError: …」加堆栈，message 才是原文
 * `Command failed (exit N): <cmd>\n<stderr>`，首行锚定只能靠 message；最后才 String(e)。
 * Extracts the text to judge on, the way retryTransient does: a string stderr property first; otherwise an Error's
 * message — errors from upstream Effect.runPromise arrive as FiberFailure, where String(e) is "(FiberFailure)
 * ExecError: …" plus a stack while message is the original `Command failed (exit N): <cmd>\n<stderr>`, which the
 * first-line anchor needs; String(e) comes last.
 */
const errorText = (e: unknown): string => {
  const stderr = (e as { stderr?: unknown } | undefined)?.stderr;
  if (typeof stderr === "string") return stderr;
  return e instanceof Error ? e.message : String(e);
};

/**
 * 判断一个错误是不是 git 准备命令撞上的读配置竞争：错误首行要匹配 Command failed (exit 128): <四条准备命令或 #853
 * 探测命令之一>，读配置报错只在首行之后找，两者缺一不算——否则 agent 会话里普通的退出码 128（not a git repository
 * 等）、输出里同时出现命令和那句报错的，也会被重试。
 * Whether an error is the config-read race hitting a git setup command: the error's first line must match
 * `Command failed (exit 128): <one of the four setup commands or #853's probe>`, with the config-read sentence searched
 * only past that first line — either missing doesn't count, otherwise an ordinary exit 128 from an agent session (not a
 * git repository etc.) or one where the output happens to carry the command and that sentence would be retried too.
 */
export function isGitSetupRace(e: unknown): boolean {
  const [first, ...rest] = errorText(e).split("\n");
  return RACE_FIRST_LINE.test(first) && CONFIG_READ_RACE.test(rest.join("\n"));
}

/**
 * 判断一个错误是不是 git 准备命令撞上的超时（#863）：错误首行要匹配 Git command timed out after <毫秒>: 加四条准备命令
 * 或 #853 探测命令之一——锚定首行，agent 输出里第二行起出现那句不算；超时的不是 git 准备命令也不算。上游
 * GitSetupTimeoutError 经 Effect 包装后 message 仍是原文，errorText 取得到。
 * Whether an error is a timeout hitting a git setup command (#863): the first line must match `Git command timed out
 * after <ms>: ` plus one of the four setup commands or #853's probe — anchored on the first line, so the sentence past
 * line one inside agent output doesn't count, and neither does a timeout on a command that isn't a git setup one.
 * Upstream GitSetupTimeoutError's message stays the original text through Effect's wrapping, which errorText reaches.
 */
export function isGitSetupTimeout(e: unknown): boolean {
  return TIMEOUT_FIRST_LINE.test(errorText(e).split("\n")[0]);
}

/**
 * 判断一个错误是不是 podman exec 会话丢失（#863，验收打回收紧）：错误首行必须是 <命令> exited with code 125: 的形状，
 * 且 podman 那句 no exec session 报错要紧跟着首行的下一行——锚定首行加紧跟行。退出码不是 125、或这段文本只是被引用
 * （嵌在外层报错的详情或 agent 输出里）的都不算：全文匹配连这类错误也命中，真失败被当成抖动整段重试。TRANSIENT
 * （lifecycle.ts 的 EXEC_SESSION_LOST）仍按全文匹配做分类：retryTransient / classifyFailure 拿到的文本带 stderr 和
 * 包装前缀（FiberFailure 的 String(e) 以 "(FiberFailure) " 开头），锚定首行会漏掉真错，两边口径只能不同。
 * Whether an error is a lost podman exec session (#863, tightened on the acceptance reject): the first line must be the
 * `<command> exited with code 125:` shape, with podman's "no exec session" sentence on the line right after — anchored on
 * the first line plus the next one. A different exit code, or this text merely quoted (embedded in an outer error's detail
 * or agent output), doesn't count: whole-text matching hits those too, and a real failure gets rerun as a flake. TRANSIENT
 * (lifecycle.ts's EXEC_SESSION_LOST) keeps whole-text matching for classification: the text retryTransient /
 * classifyFailure see carries stderr and wrapping prefixes (FiberFailure's String(e) starts with "(FiberFailure) "), so a
 * first-line anchor would miss real errors — the two sides necessarily differ.
 */
export function isExecSessionLost(e: unknown): boolean {
  const [first, second = ""] = errorText(e).split("\n");
  return SESSION_LOST_FIRST_LINE.test(first) && SESSION_LOST_NEXT_LINE.test(second);
}

/**
 * withGitSetupRetry / retryGitSetup 的原地重试判定（#852 / #863）：读配置竞争、git 准备命令超时、podman exec 会话丢失
 * 三类之一才算。会话丢失用本模块的 isExecSessionLost（锚定首行加紧跟行，验收打回收紧）；lifecycle.ts 的
 * EXEC_SESSION_LOST 是全文匹配，只留给 TRANSIENT 分类。
 * withGitSetupRetry / retryGitSetup's in-place retry predicate (#852 / #863): one of three kinds — the config-read race,
 * a git setup command timeout, or a lost podman exec session. The lost session goes through this module's
 * isExecSessionLost (first line plus the next one, tightened on the acceptance reject); lifecycle.ts's EXEC_SESSION_LOST
 * matches the whole text and stays classification-only for TRANSIENT.
 */
const retriableInPlace = (e: unknown): boolean => isGitSetupRace(e) || isGitSetupTimeout(e) || isExecSessionLost(e);

/**
 * 给沙箱包一层 git 准备命令的原地重试（照 guardSandbox 的 Proxy 写法，返回同一形状的代理，方法绑定 target）：
 * run 抛出的错误只有同时满足这四条才原地重试——retriableInPlace 认得（读配置竞争 / 超时 / exec 会话丢失三类，#863）、
 * 未取消（stop）、文本不命中 NEVER_RETRY_TEXT、次数未用完。attempts 是总尝试次数（默认 3，即最多原地重试 2 次、
 * 间隔 delayMs=300ms），等待期间取消也不再发起下一次。用完次数把最后一个错误原样抛出，交给外层的 retryTransient
 * 兜底；guardSandbox 在里层，每次重试都有自己的阶段超时。上游 0.14.1 自己的重试只管退出码 126/137，不管 128，
 * 所以只能在我们这一侧包。settled（#922 之二，#929）按 run 的参数判这次会话算不算已经完成：为真时错误原样抛出、
 * 不原地重试——agent 已输出完成信号，再跑一次只会丢掉它的结论；不传时行为与原来完全一致。
 * Wrap a sandbox with an in-place retry for the git setup commands (the guardSandbox Proxy pattern; returns a proxy of
 * the same shape, methods bound to the target): a run error retries in place only when all four hold — retriableInPlace
 * recognises it (race / timeout / lost exec session, three kinds, #863), not cancelled (stop), the text misses
 * NEVER_RETRY_TEXT, and attempts remain. attempts counts total tries (3 by default, so at most 2 in-place retries
 * delayMs=300ms apart), and a cancel during the wait starts no next try. With the attempts spent the last error rethrows
 * as is for the outer retryTransient; guardSandbox sits inside, so every retry gets its own stage timeout. Upstream
 * 0.14.1's own retry only covers exit codes 126/137, not 128, so wrapping on our side is the only option. settled
 * (#922 part 2, #929) judges from run's arguments whether this session already finished: when it holds, the error
 * rethrows with no in-place retry — the agent already emitted its completion signal and another try would only throw
 * its conclusion away; without the option the behaviour is exactly as before.
 */
export function withGitSetupRetry<S extends { run: (...a: any[]) => Promise<any> }>(
  sb: S,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; stop?: () => boolean; settled?: (e: unknown, args: Parameters<S["run"]>) => boolean } = {},
): S {
  const { attempts = 3, delayMs = 300, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), stop = () => false, settled } = opts;
  return new Proxy(sb, {
    get(target, key, receiver) {
      if (key === "run") {
        return async (...args: Parameters<S["run"]>) => {
          for (let attempt = 1; ; attempt++) {
            try {
              return await target.run(...args);
            } catch (e) {
              // settled 在重试判定最前面（#929）：会话已输出完成信号就不重试，判定顺序不影响不传时的行为。
              // settled comes first in the retry judgement (#929): a session that emitted the signal never retries; the
              // ordering changes nothing when the option is absent.
              // settled 在重试判定最前面（#929）：会话已输出完成信号就不重试，判定顺序不影响不传时的行为。
              // settled comes first in the retry judgement (#929): a session that emitted the signal never retries; the
              // ordering changes nothing when the option is absent.
              if (settled?.(e, args) || !retriableInPlace(e) || stop() || NEVER_RETRY_TEXT.test(errorText(e)) || attempt >= attempts) throw e;
              const first = errorText(e).split("\n")[0].slice(0, 160);
              // 警告文案按错误类别分别写（#863）：读配置竞争、超时、会话丢失各自点名，读配置竞争那条原文保留。
              // The warning names the error's category (#863): race, timeout or lost session; the race wording stays as it was.
              let what: string;
              if (isGitSetupRace(e)) what = t("git 准备命令撞上读配置竞争", "a git setup command hit the config-read race");
              else if (isGitSetupTimeout(e)) what = t("git 准备命令超时", "a git setup command timed out");
              else what = t("podman exec 会话丢失", "the podman exec session was lost");
              console.warn(t(
                `  ⚠ ${what}（${first}），${delayMs} 毫秒后原地重试（第 ${attempt}/${attempts - 1} 次）`,
                `  ⚠ ${what} (${first}); retrying in place in ${delayMs}ms (attempt ${attempt}/${attempts - 1})`,
              ));
              await sleep(delayMs);
              // 等待期间取消也不再重试：取消是人的意图（同 retryTransient）。 / A cancel during the wait stops the retries too: a cancel is the human's intent (same as retryTransient).
              if (stop()) throw e;
            }
          }
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * 拼 prepareSandbox 的 safe.directory 幂等命令（#853）：先用 --fixed-value --get 精确探测这一项在不在（>/dev/null 2>&1
 * 吞掉探测自己的输出与报错，--get 找不到的退出码 1 被 || 吃掉，正常路径），不在才 --add 追加一次——上游每次 run 无条件
 * --add，~/.gitconfig 的重复行越积越多。2>&1 只放在探测那一侧：--add 自己的失败要原样暴露出来，交给重试判断。
 * Builds prepareSandbox's idempotent safe.directory command (#853): first probe with --fixed-value --get for an exact
 * match (>/dev/null 2>&1 swallows the probe's own output and error; --get's exit 1 for "not found" is eaten by ||,
 * which is the normal path), and only --add once when missing — upstream --adds unconditionally on every run, piling
 * up duplicate lines in ~/.gitconfig. 2>&1 stays on the probe side only: --add's own failure must surface untouched
 * for the retry judgement.
 */
export function safeDirectoryCommand(): string {
  return `git config --global --fixed-value --get safe.directory "$PWD" >/dev/null 2>&1 || git config --global --add safe.directory "$PWD"`;
}

/**
 * prepareSandbox 的 safe.directory 接线（#853）：跑 safeDirectoryCommand()，exitCode 0（本来就有或刚追加成功）直接
 * 返回；非 0 时组 `Command failed (exit N): <命令>\n<stderr>` 形状的错误，是读配置竞争（isGitSetupRace，退出码要
 * 是 128）且次数没用完、文本也不命中 NEVER_RETRY_TEXT 才 sleep 后原地重试，否则原样抛出——错误不带 .stderr 属性
 * （errorText 会只看 stderr、里面没有命令），文本被 TRANSIENT 认出，交给外层 retryTransient 兜底。以前这条命令的
 * 失败被悄悄吞掉，现在会抛出；gate 路径没有 retryTransient，次数用完就是「没跑成」警告，等下一次合并再试（预期）。
 * prepareSandbox's safe.directory wiring (#853): runs safeDirectoryCommand(), returning right away on exitCode 0
 * (already present or just added); on non-zero it builds an error shaped `Command failed (exit N): <command>\n<stderr>`
 * and retries in place after a sleep only when it is the config-read race (isGitSetupRace, exit code must be 128) with
 * attempts left and the text missing NEVER_RETRY_TEXT — otherwise it rethrows as is. The error carries no .stderr
 * property (errorText would look only at stderr, which lacks the command), and its text is recognised by TRANSIENT for
 * the outer retryTransient. The command's failure used to be swallowed silently; it now throws. The gate path has no
 * retryTransient, so with attempts spent it is just a "didn't run" warning until the next merge (expected).
 */
export async function ensureSafeDirectory(
  exec: (cmd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const { attempts = 3, delayMs = 300, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = opts;
  const cmd = safeDirectoryCommand();
  for (let attempt = 1; ; attempt++) {
    const { exitCode, stderr } = await exec(cmd);
    if (exitCode === 0) return;
    const err = new Error(`Command failed (exit ${exitCode}): ${cmd}\n${stderr}`);
    if (exitCode !== 128 || !isGitSetupRace(err) || NEVER_RETRY_TEXT.test(errorText(err)) || attempt >= attempts) throw err;
    await sleep(delayMs);
  }
}

/**
 * 给一次不经沙箱代理的调用原地重试（#857，prep 用）：prep 走顶层 sandcastle.run，上游 RunOptions 只接受 provider 工厂、
 * 没有能插进 git 准备阶段的 hook，拿不到内部 sandbox 的 run（createSandbox 要传 branch、会建 worktree，会改变 prep 现在
 * bind-mount 下的 head 模式），所以在外层把整段调用套进 withGitSetupRetry——git 准备在 agent 启动之前，失败时没有副作用，
 * 上游会自己关沙箱。withStage 之类放在调用方的回调里层，每次尝试有自己的阶段超时；attempts / delayMs / sleep / stop 与
 * withGitSetupRetry 相同（prep 没有取消信号，stop 用默认值），用完次数同样把错误原样抛给外层 retryTransient 兜底。
 * 原地重试判定与 withGitSetupRetry 共用（读配置竞争 / 超时 / exec 会话丢失，#863）。
 * Retry one call that bypasses the sandbox proxy in place (#857, for prep): prep goes through the top-level sandcastle.run;
 * upstream RunOptions only takes a provider factory with no hook into the git setup stage, so the inner sandbox's run is
 * out of reach (createSandbox needs a branch and builds a worktree, which would change prep's bind-mounted head mode), so
 * the whole call goes into withGitSetupRetry from the outside — git setup runs before the agent starts, a failure has no
 * side effects, and upstream closes the sandbox itself. withStage and the like sit inside the caller's callback, so every
 * retry gets its own stage timeout; attempts / delayMs / sleep / stop match withGitSetupRetry (prep has no cancel signal,
 * stop stays defaulted), and with the attempts spent the error rethrows as is to the outer retryTransient. The in-place
 * predicate is shared with withGitSetupRetry (race / timeout / lost exec session, #863).
 */
export function retryGitSetup<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; stop?: () => boolean } = {},
): Promise<T> {
  return withGitSetupRetry({ run: fn }, opts).run();
}
