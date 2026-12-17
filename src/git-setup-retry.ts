// git 准备命令读配置竞争（exit 128）的原地重试（#850 / #852 / #857）：上游 sandbox.run 每次开跑前都会在沙箱里执行四条
// git 准备命令（safe.directory、user.name、user.email、rev-parse --abbrev-ref HEAD），宿主机写共享的 .git/config
//（锁文件、改名）时容器经挂载读到写了一半的文件，报 fatal: unknown error occurred while reading the configuration
// files（退出码 128）。原先这个错误一路上抛，被 lifecycle.ts 的 retryTransient 当临时错误等整分钟再整段重跑；这里
// 把沙箱包一层，只对这类错误原地短暂重试（默认 3 次尝试、间隔 300ms），用完才交给 retryTransient 兜底。判定锚定错误
// 首行（Command failed (exit 128): <命令>，#857）——agent 输出里同时出现命令和那句报错不算。prep 走顶层 sandcastle.run、
// 不经沙箱代理，用 retryGitSetup 薄封装原地重试整段调用。判断逻辑全在本模块：main.ts 顶层有副作用，不能被测试 import。
// 不放进 src/sandbox/（整个目录受保护，ADR 0008）。
//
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

import { NEVER_RETRY_TEXT } from "./lifecycle.ts";
import { t } from "./term.ts";

/** 四条 git 准备命令加上 #853 探测命令的开头（上游 setUpSandboxGit 与 ensureSafeDirectory，错误首行形如 Command failed (exit 128): <命令>）。 / The four git setup commands plus #853's probe prefix (upstream setUpSandboxGit and ensureSafeDirectory; an error's first line looks like `Command failed (exit 128): <command>`). */
const GIT_SETUP_COMMANDS = /git config --global --add safe\.directory|git config --global user\.(?:name|email)|git rev-parse --abbrev-ref HEAD|git config --global --fixed-value --get safe\.directory/;
/** 读配置竞争的报错文本（宿主机写 .git/config 被容器读到中间状态，#176）。 / The config-read race's error text (the container reads .git/config mid-write by the host, #176). */
const CONFIG_READ_RACE = /unknown error occurred while reading the configuration files/i;
/** 锚定错误首行的判定（#857）：命令要跟在首行 Command failed (exit 128): 之后。 / The first-line-anchored judgement (#857): the command must follow `Command failed (exit 128): ` on the first line. */
const RACE_FIRST_LINE = new RegExp(`^Command failed \\(exit 128\\): (?:${GIT_SETUP_COMMANDS.source})`);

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
 * 给沙箱包一层 git 准备命令的原地重试（照 guardSandbox 的 Proxy 写法，返回同一形状的代理，方法绑定 target）：
 * run 抛出的错误只有同时满足这四条才原地重试——isGitSetupRace 认得、未取消（stop）、文本不命中 NEVER_RETRY_TEXT、
 * 次数未用完。attempts 是总尝试次数（默认 3，即最多原地重试 2 次、间隔 delayMs=300ms），等待期间取消也不再发起
 * 下一次。用完次数把最后一个错误原样抛出，交给外层的 retryTransient 兜底；guardSandbox 在里层，每次重试都有
 * 自己的阶段超时。上游 0.14.1 自己的重试只管退出码 126/137，不管 128，所以只能在我们这一侧包。
 * Wrap a sandbox with an in-place retry for the git setup commands (the guardSandbox Proxy pattern; returns a proxy of
 * the same shape, methods bound to the target): a run error retries in place only when all four hold — isGitSetupRace
 * recognises it, not cancelled (stop), the text misses NEVER_RETRY_TEXT, and attempts remain. attempts counts total
 * tries (3 by default, so at most 2 in-place retries delayMs=300ms apart), and a cancel during the wait starts no next
 * try. With the attempts spent the last error rethrows as is for the outer retryTransient; guardSandbox sits inside, so
 * every retry gets its own stage timeout. Upstream 0.14.1's own retry only covers exit codes 126/137, not 128, so
 * wrapping on our side is the only option.
 */
export function withGitSetupRetry<S extends { run: (...a: any[]) => Promise<any> }>(
  sb: S,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; stop?: () => boolean } = {},
): S {
  const { attempts = 3, delayMs = 300, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), stop = () => false } = opts;
  return new Proxy(sb, {
    get(target, key, receiver) {
      if (key === "run") {
        return async (...args: Parameters<S["run"]>) => {
          for (let attempt = 1; ; attempt++) {
            try {
              return await target.run(...args);
            } catch (e) {
              if (!isGitSetupRace(e) || stop() || NEVER_RETRY_TEXT.test(errorText(e)) || attempt >= attempts) throw e;
              const first = errorText(e).split("\n")[0].slice(0, 160);
              console.warn(t(
                `  ⚠ git 准备命令撞上读配置竞争（${first}），${delayMs} 毫秒后原地重试（第 ${attempt}/${attempts - 1} 次）`,
                `  ⚠ a git setup command hit the config-read race (${first}); retrying in place in ${delayMs}ms (attempt ${attempt}/${attempts - 1})`,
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
 * Retry one call that bypasses the sandbox proxy in place (#857, for prep): prep goes through the top-level sandcastle.run;
 * upstream RunOptions only takes a provider factory with no hook into the git setup stage, so the inner sandbox's run is
 * out of reach (createSandbox needs a branch and builds a worktree, which would change prep's bind-mounted head mode), so
 * the whole call goes into withGitSetupRetry from the outside — git setup runs before the agent starts, a failure has no
 * side effects, and upstream closes the sandbox itself. withStage and the like sit inside the caller's callback, so every
 * retry gets its own stage timeout; attempts / delayMs / sleep / stop match withGitSetupRetry (prep has no cancel signal,
 * stop stays defaulted), and with the attempts spent the error rethrows as is to the outer retryTransient.
 */
export function retryGitSetup<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void>; stop?: () => boolean } = {},
): Promise<T> {
  return withGitSetupRetry({ run: fn }, opts).run();
}
