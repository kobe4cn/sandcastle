// ECS 令牌文件（E3a-5，#553，方案 A）：执行服务的令牌明文另存一份到仅本用户可读的文件，供同机同用户的
// `sandpipe preview` 起应用用（ADR 0015「令牌」一节）。控制进程建任务后就绪之后写入、close 和孤儿回收时删除；
// 控制进程崩溃后留下的文件靠下次运行的 reapOrphans 回收（只回收本仓库的任务）。
// 文件名是任务 ARN 的最后一段（taskIdOf）：AWS 生成的任务 ID 只含字母数字和连字符，校验不过就抛错，
// 防止来自 DescribeTasks 的字符串拼进路径（路径穿越）。
// 目录在仓库外（`.sandcastle/` 没被 gitignore，放进去有误提交的风险）：`XDG_STATE_HOME`（空串当没设）或
// `~/.local/state` 下的 `sandpipe/ecs-tokens`，目录 0700、文件 0600（先写临时文件再 rename，显式 chmod、不依赖 umask）。
// 只依赖 node:* 和 ../term.ts：preview.ts 不能值导入 ecs.ts（会和 profile.ts 成环），所以 taskIdOf 放在这里。
//
// The ECS token file (E3a-5, #553, option A): a second copy of the exec service's token plaintext lives in a file only
// this user can read, for a same-machine same-user `sandpipe preview` to start the app with (ADR 0015's "token" section).
// The control process writes it after the task is ready, and removes it on close and orphan reclaim; files left behind by a
// crashed control process are reclaimed by the next run's reapOrphans (this repository's tasks only).
// The file name is the task ARN's last segment (taskIdOf): AWS-generated task IDs hold only alphanumerics and hyphens, and
// anything else throws — strings coming from DescribeTasks must never be spliced into a path (path traversal).
// The directory sits outside the repo (`.sandcastle/` isn't gitignored, so a copy there risks an accidental commit):
// `sandpipe/ecs-tokens` under `XDG_STATE_HOME` (an empty string counts as unset) or `~/.local/state`, directory 0700,
// file 0600 (write a temp file first, then rename, with explicit chmod — never trusting the umask).
// Only node:* and ../term.ts: preview.ts must not value-import ecs.ts (it would cycle with profile.ts), hence taskIdOf here.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { t } from "../term.ts";

/**
 * 令牌文件目录：`XDG_STATE_HOME`（空串当没设）或 `~/.local/state` 下的 `sandpipe/ecs-tokens`（写法照 dep-cache.ts
 * 的 cacheRoot）。目录在仓库外，git 和 worktree 都带不走。
 * The token-file directory: `sandpipe/ecs-tokens` under `XDG_STATE_HOME` (an empty string counts as unset) or
 * `~/.local/state` (mirroring dep-cache.ts's cacheRoot). Outside the repo, so neither git nor a worktree can carry it away.
 */
export function tokenDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME || join(homedir(), ".local/state");
  return join(base, "sandpipe", "ecs-tokens");
}

/**
 * 任务 ARN 的最后一段做文件名（如 `arn:…:task/sandpipe/abc` 的 `abc`）。AWS 生成的任务 ID 只含字母数字和连字符；
 * 别的形状（缺段、带 `/`、带 `..`）抛中英错误，不让 DescribeTasks 来的字符串进路径。
 * The task ARN's last segment as the file name (e.g. `abc` of `arn:…:task/sandpipe/abc`). AWS-generated task IDs hold
 * only alphanumerics and hyphens; any other shape (missing segment, a `/`, a `..`) throws the zh/en error rather than
 * letting a DescribeTasks string into a path.
 */
export function taskIdOf(arn: string): string {
  const id = arn.split("/").pop() ?? "";
  if (!/^[A-Za-z0-9-]+$/.test(id)) {
    throw new Error(
      t(
        `任务 ARN 里取不出任务 ID（${arn}）：不是 arn:…:task/<族>/<ID> 的形状`,
        `no task ID can be taken from the task ARN (${arn}): not the arn:...:task/<family>/<ID> shape`,
      ),
    );
  }
  return id;
}

/** 校验后的文件路径；不合法的 taskId 在这里就抛。 / The validated file path; an invalid taskId throws right here. */
function tokenFile(taskId: string, env: NodeJS.ProcessEnv): string {
  if (!/^[A-Za-z0-9-]+$/.test(taskId)) {
    throw new Error(
      t(`任务 ID 只能是字母数字和连字符：${taskId}`, `a task ID may hold only alphanumerics and hyphens: ${taskId}`),
    );
  }
  return join(tokenDir(env), taskId);
}

/**
 * 写令牌文件（create 在任务就绪后调）：建目录并 0700、先写随机名临时文件（0600）再 rename 到任务 ID，
 * chmod 不依赖 umask。调用方决定失败怎么办（create 只打警告，#553 的 decided 评论）。
 * Writes the token file (create calls it once the task is ready): creates the directory at 0700, writes a random-named
 * temp file (0600) first and renames it onto the task ID — chmod without trusting the umask. The caller decides what a
 * failure means (create only warns, #553's decided comment).
 */
export function writeEcsToken(taskId: string, token: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = tokenDir(env);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  const tmp = join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  try {
    writeFileSync(tmp, token, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, tokenFile(taskId, env));
  } finally {
    // rename 成功后 tmp 已不在；失败时别留临时文件。 / After a successful rename tmp is gone; a failure must not leave one behind.
    rmSync(tmp, { force: true });
  }
}

/**
 * 读令牌文件（preview 用）：文件不在（或读不了）返回 undefined——调用方报「令牌文件只在建任务的那台机器、
 * 那个用户下才有」。内容不进日志。
 * Reads the token file (for preview): absent (or unreadable) returns undefined — the caller reports "the token file
 * exists only on the machine and under the user that created the task". The content never enters logs.
 */
export function readEcsToken(taskId: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    return readFileSync(tokenFile(taskId, env), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * 删令牌文件（close 和 reapOrphans 调）：文件缺失或删除失败只打一行中英警告（文件名是任务 ID、路径不是秘密），
 * 不抛错。控制进程崩溃后残留的文件靠下次 reapOrphans 再试。
 * Removes the token file (close and reapOrphans call it): a missing file or a failed removal only logs one zh/en warning
 * (the name is a task ID; the path is no secret) and never throws. Files left by a crashed control process get retried
 * by the next reapOrphans.
 */
export function removeEcsToken(taskId: string, env: NodeJS.ProcessEnv = process.env): void {
  const file = tokenFile(taskId, env);
  try {
    rmSync(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? String(e).split("\n")[0];
    console.warn(
      t(
        `ECS 令牌文件不在或删不掉（${file}，${code}）：残留文件下次 reapOrphans 还会尝试清理`,
        `the ECS token file is missing or couldn't be removed (${file}, ${code}): a leftover file is retried by the next reapOrphans`,
      ),
    );
  }
}
