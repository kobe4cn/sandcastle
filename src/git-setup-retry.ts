// git 准备命令读配置竞争（exit 128）的原地重试（#850 / #852）：上游 sandbox.run 每次开跑前都会在沙箱里执行四条
// git 准备命令（safe.directory、user.name、user.email、rev-parse --abbrev-ref HEAD），宿主机写共享的 .git/config
//（锁文件、改名）时容器经挂载读到写了一半的文件，报 fatal: unknown error occurred while reading the configuration
// files（退出码 128）。原先这个错误一路上抛，被 lifecycle.ts 的 retryTransient 当临时错误等整分钟再整段重跑；这里
// 把沙箱包一层，只对这类错误原地短暂重试（默认 3 次尝试、间隔 300ms），用完才交给 retryTransient 兜底。
// 判断逻辑全在本模块：main.ts 顶层有副作用，不能被测试 import。不放进 src/sandbox/（整个目录受保护，ADR 0008）。
//
// In-place retry for the git-setup config-read race (exit 128) (#850 / #852): upstream sandbox.run runs four git setup
// commands in the sandbox before every session (safe.directory, user.name, user.email, rev-parse --abbrev-ref HEAD);
// while the host writes the shared .git/config (lock file, rename) the container reads the half-written file through
// the mount, reporting "fatal: unknown error occurred while reading the configuration files" (exit 128). The error used
// to bubble up and retryTransient would wait out a whole minute and rerun the entire step; this wraps the sandbox so
// only this error retries in place briefly (3 attempts, 300ms apart by default) before falling back to retryTransient.
// All the judgement lives here: main.ts has top-level side effects and can't be imported by tests. Kept out of
// src/sandbox/ (the whole directory is protected, ADR 0008).

import { NEVER_RETRY_TEXT } from "./lifecycle.ts";
import { t } from "./term.ts";

/** 四条 git 准备命令（上游 setUpSandboxGit，错误首行形如 Command failed (exit 128): <命令>）。 / The four git setup commands (upstream setUpSandboxGit; an error's first line looks like `Command failed (exit 128): <command>`). */
const GIT_SETUP_COMMANDS = /git config --global --add safe\.directory|git config --global user\.(?:name|email)|git rev-parse --abbrev-ref HEAD/;
/** 读配置竞争的报错文本（宿主机写 .git/config 被容器读到中间状态，#176）。 / The config-read race's error text (the container reads .git/config mid-write by the host, #176). */
const CONFIG_READ_RACE = /unknown error occurred while reading the configuration files/i;

/** 照 retryTransient 取文本的办法：stderr 属性优先，兼容 Error 的 message 与 FiberFailure 包装。 / Extracts the text the way retryTransient does: a stderr property first; works for an Error's message and FiberFailure wrappers. */
const errorText = (e: unknown): string => String((e as { stderr?: unknown } | undefined)?.stderr || e);

/**
 * 判断一个错误是不是 git 准备命令撞上的读配置竞争：命令和报错文本要同时命中，缺一不算——否则 agent 会话里
 * 普通的退出码 128（not a git repository 等）也会被重试。
 * Whether an error is the config-read race hitting a git setup command: both the command and the error text must
 * match — otherwise an ordinary exit 128 from an agent session (not a git repository etc.) would be retried too.
 */
export function isGitSetupRace(e: unknown): boolean {
  const message = errorText(e);
  return GIT_SETUP_COMMANDS.test(message) && CONFIG_READ_RACE.test(message);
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
