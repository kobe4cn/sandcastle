// 容器 env 文件（#1236、#1247）：podman run 用 --env-file 传环境变量，凭据不再出现在 ps 看得到的命令行里。
// 只依赖 node 内置模块和 ../term.ts——podman.ts 引了 network.ts / preview.ts，这里不能反向引 podman.ts（会循环依赖），
// services / network / preview 三个调用方也从这里拿 helper。
// Container env files (#1236, #1247): podman run takes env vars via --env-file so credentials never show up in the
// ps-visible command line. Only node builtins and ../term.ts are imported — podman.ts imports network.ts / preview.ts,
// so importing podman.ts back would be a cycle; services / network / preview get their helpers here too.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t } from "../term.ts";

/**
 * podman 的 env 文件每行一条 K=V、不处理引号、# 开头当注释（#1236）：键为空、含 = / 空白 / 换行 / NUL 或以 # 开头，或值含
 * \n / \r / \0 时 fail-closed 抛错，报错只写键名、不写值（值可能是凭据，不能换个形式泄露）。值来自 .sandcastle/.env、
 * isolation.env(runId) 与服务容器的随机口令，宁肯不起容器也不能把变量悄悄改坏。
 * Podman's env file takes one K=V per line, no quote processing, # starts a comment (#1236): a key that is empty, contains
 * = / whitespace / a newline / NUL or starts with #, or a value containing \n / \r / \0 fails closed. The error names the
 * key only, never the value (values may be credentials and must not leak in another form). Values come from .sandcastle/.env,
 * isolation.env(runId) and service containers' random passwords; refusing to start the container beats silently corrupting a variable.
 */
export function assertEnvFilePair(k: string, v: string): void {
  if (k === "" || k.includes("=") || /\s/.test(k) || k.includes("\0") || k.startsWith("#")) {
    throw new Error(t(`环境变量键 ${k} 进不了 podman 的 env 文件（键为空、含 = / 空白 / 换行 / NUL 或以 # 开头）`, `env var key ${k} can't go into podman's env file (empty, or containing = / whitespace / a newline / NUL, or starting with #)`));
  }
  if (v.includes("\n") || v.includes("\r") || v.includes("\0")) {
    throw new Error(t(`环境变量 ${k} 的值含换行或 NUL，进不了 podman 的 env 文件`, `the value of env var ${k} contains a newline or NUL and can't go into podman's env file`));
  }
}

/**
 * 把容器环境变量写进 os.tmpdir() 下 mkdtemp 目录（0700、名字不可预测）里的 0600 env 文件，podman run 用 --env-file 传它：
 * 凭据不再出现在 ps 看得到的命令行里（#1236）。绝不放进仓库或 worktree（.sandcastle/ 会整目录挂进容器）。返回目录和文件路径，
 * 调用方用完删整个目录；校验不过时在建目录之前抛错，不留副作用。
 * Writes the container env into a 0600 env file inside an mkdtemp dir (0700, unpredictable name) under os.tmpdir(), handed to
 * podman run via --env-file: credentials no longer show up in the ps-visible command line (#1236). Never inside the repo or the
 * worktree (.sandcastle/ is mounted wholesale). Returns the dir and file paths; the caller removes the dir when done. A failed
 * validation throws before the dir is created, leaving no side effect.
 */
export function writeEnvFile(env: Record<string, string>): { dir: string; file: string } {
  const lines = Object.entries(env).map(([k, v]) => {
    assertEnvFilePair(k, v);
    return `${k}=${v}`;
  });
  const dir = mkdtempSync(join(tmpdir(), "sandpipe-env-"));
  const file = join(dir, "env");
  try {
    writeFileSync(file, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600, flag: "wx" });
  } catch (e) {
    // 写失败（盘满等）时目录当场删掉，不给调用方留一个要记着清理的目录。 / On a failed write (disk full etc.) the dir goes right away, leaving the caller nothing to clean up.
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, file };
}

/**
 * 「写 env 文件 → 调用 → 用完删」的完整一轮（#1247）：--env-file 只在 podman run 时由客户端读一次，run 返回（成功或失败）
 * 后文件就没用了，finally 里删掉。删除失败只吞自己的错，不吞 fn 的——容器的失败要原样往上传。
 * One full write → call → remove round (#1247): --env-file is read by the client once at podman run time, so the file is dead
 * once run returns (success or failure) and goes in a finally. A failed removal swallows only its own error, never fn's —
 * the container's failure travels up as-is.
 */
export async function withEnvFile<T>(env: Record<string, string>, fn: (file: string) => Promise<T>): Promise<T> {
  const { dir, file } = writeEnvFile(env);
  try {
    return await fn(file);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 删不掉的临时目录留给系统清理，不吞 fn 的错误。 / An undeletable temp dir is left to the OS; fn's error isn't swallowed.
    }
  }
}
