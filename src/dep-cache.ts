// 依赖缓存（S06d，#243）：按 Linux 缓存键（env-fingerprint 的 cacheKey）把容器里装出来的依赖存进用户缓存目录，
// 下次命中直接恢复进 worktree，省一次冷安装。只缓存容器里装出来的包——cache.paths 会从 copyToWorktree 剔除，
// 宿主机的原生包不会被复用；恢复是整目录复制（不建符号链接、不共享目录），并行任务的 worktree 互不影响。
// 目录内部的符号链接（pnpm 的 node_modules 里大量相对链接）用 verbatimSymlinks 原样复制：cpSync 默认会把相对链接改写成指向源目录的绝对路径，
// 那样缓存和恢复出来的链接都会指回源 worktree（宿主机路径，容器里也不对）。
// 保存先写 <key>.tmp-<pid>-<随机> 再 renameSync 原子改名，目标已存在或改名失败就丢弃临时目录，并发保存只留一份完整缓存。
// 存不进、恢复不了都只当没缓存（冷安装兜底），不挡门槛；回滚 = 删缓存目录或去掉配置。
// Dependency cache (S06d, #243): stores dependencies installed inside the container into the user cache directory keyed by the Linux cache key
// (env-fingerprint's cacheKey); a hit restores straight into the worktree and skips a cold install. Only packages installed in the container are cached —
// cache.paths are removed from copyToWorktree so host-native packages are never reused; restores are full directory copies (no symlinks, no shared
// directories), so parallel worktrees never affect each other. Symlinks inside the directories (pnpm's node_modules is full of relative ones) are copied
// verbatim via verbatimSymlinks: by default cpSync rewrites relative links into absolute paths into the source directory, which would leave the cache and
// every restore pointing back at the source worktree (a host path, wrong inside the container too). Saving writes <key>.tmp-<pid>-<random> first and renames atomically; an existing target
// or a failed rename discards the temp directory, so concurrent saves keep exactly one complete cache.
// A save or restore that fails simply counts as no cache (a cold install covers it) and never blocks the gate; rollback = delete the cache directory or drop the config.

import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { EnvRecord } from "./env-fingerprint.ts";
import { shellQuote } from "./shell.ts";
import { t } from "./term.ts";

/**
 * 缓存根目录：用户缓存目录（`XDG_CACHE_HOME`，空串视同没设）下的 `sandpipe/<repoRoot 的 sha256 前 12 位>/deps`，
 * 不放 `.sandcastle/`（那里受保护、还要动忽略表），也不会被 git 或 worktree 带走。
 * The cache root: `sandpipe/<first 12 hex chars of repoRoot's sha256>/deps` under the user cache directory (`XDG_CACHE_HOME`,
 * an empty string counts as unset) — not `.sandcastle/` (protected, and the ignore list would need editing), and git or worktrees never carry it away.
 */
export function cacheRoot(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "sandpipe", createHash("sha256").update(repoRoot).digest("hex").slice(0, 12), "deps");
}

/**
 * path 的父目录链是否安全：从 worktree 根开始逐段 `lstatSync` 到 `dirname(p)`，任何一段是符号链接或不是目录就不安全。
 * worktree 的内容来自 agent 分支，它可以提交 `pkgs -> /home/user/x` 这样的父目录链接，顺着它 rm / cp 会删改 worktree 外的宿主机目录，
 * 保存时也会把宿主机内容存进缓存。某一段还不存在算安全（后面的段也不存在，cpSync 会在 worktree 里新建）。
 * Whether a path's parent chain is safe: `lstatSync` each segment from the worktree root down to `dirname(p)`; any segment that is a symlink or not a directory is unsafe.
 * Worktree content comes from the agent branch, which can commit a parent-directory link such as `pkgs -> /home/user/x`; rm / cp through it would delete or
 * overwrite host directories outside the worktree, and a save would store host content in the cache. A segment that doesn't exist yet counts as safe
 * (nothing below it exists either, and cpSync creates it inside the worktree).
 */
function safeParents(worktree: string, p: string): boolean {
  const segs = dirname(p).split(sep).filter((s) => s !== "" && s !== ".");
  let cur = worktree;
  for (const seg of segs) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return true;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
}

/** 暂存的一项：缓存复制到 worktree 里的新名字 staged，换位后成为 path（都相对 worktree）。 / One staged entry: the cache copied into the worktree under the new name staged, which becomes path after the swap (both relative to the worktree). */
export interface StagedPath {
  path: string;
  staged: string;
}

/**
 * 把缓存复制进 worktree 的新名字（`<path>.sandpipe-restore-<随机>`），不动原来的 path；换位交给调用方（main 在沙箱里做，见 swapCommand）。
 * `<root>/<key>` 不存在、父目录链不安全、复制失败都返回 null（复制了一半的暂存目录会删掉），当没命中走冷安装。缓存里没有的 path 跳过。
 * 为什么不在宿主机上原地删了再复制（#361）：沙箱已挂着 worktree，macOS 上 Podman 虚拟机的共享目录有缓存，容器里读过的 `.venv`
 * 被宿主机换掉后，容器看到的是不一致的旧目录项，uv 判定 `.venv` 无效、重建失败（复现 20/20）；新名字容器没见过，在容器里换位就一致（0/20）。
 * Copy the cache into the worktree under new names (`<path>.sandpipe-restore-<random>`) without touching path itself; the swap is the caller's job
 * (main does it inside the sandbox, see swapCommand). A missing `<root>/<key>`, an unsafe parent chain or a failed copy returns null (half-copied
 * staging directories are removed), counting as a miss and a cold install. Paths missing from the cache are skipped.
 * Why not rm and copy in place on the host (#361): the sandbox already has the worktree mounted, and on macOS the Podman VM caches the shared directory;
 * once the host replaces a `.venv` the container has read, the container sees stale, inconsistent entries and uv decides `.venv` is invalid and fails to
 * rebuild it (reproduced 20/20). The new name is one the container has never seen, and swapping inside the container stays consistent (0/20).
 */
export function stageCache(root: string, key: string, worktree: string, paths: string[]): StagedPath[] | null {
  const src = join(root, key);
  if (!existsSync(src)) return null;
  const unsafe = paths.find((p) => !safeParents(worktree, p));
  if (unsafe !== undefined) {
    console.warn(
      t(
        `  ⚠ 依赖缓存路径 ${unsafe} 的父目录是符号链接或不是目录（可能指到 worktree 外），不恢复缓存，按冷安装跑`,
        `  ⚠ A parent of dependency cache path ${unsafe} is a symlink or not a directory (it may point outside the worktree); not restoring the cache, running a cold install`,
      ),
    );
    return null;
  }
  const staged: StagedPath[] = [];
  try {
    // 上次进程在复制和换位之间被杀留下的暂存目录先清掉，免得被当成未跟踪文件提交。 / First clear staging directories left by a process killed between copy and swap, so they never get committed as untracked files.
    for (const p of paths) {
      const dir = dirname(join(worktree, p));
      const prefix = `${basename(p)}.sandpipe-restore-`;
      if (existsSync(dir)) for (const name of readdirSync(dir)) if (name.startsWith(prefix)) rmSync(join(dir, name), { recursive: true, force: true });
    }
    for (const p of paths) {
      const from = join(src, p);
      if (!existsSync(from)) continue;
      const entry = { path: p, staged: `${p}.sandpipe-restore-${randomBytes(4).toString("hex")}` };
      staged.push(entry);
      cpSync(from, join(worktree, entry.staged), { recursive: true, verbatimSymlinks: true });
    }
    return staged;
  } catch (e) {
    dropStaged(worktree, staged);
    console.warn(t(`  ⚠ 依赖缓存没恢复进去（${key}），按冷安装跑：`, `  ⚠ Dependency cache (${key}) wasn't restored; running a cold install: `) + String(e));
    return null;
  }
}

/** 删掉暂存目录（换位失败或复制失败时）。 / Remove staging directories (after a failed swap or copy). */
export function dropStaged(worktree: string, staged: readonly StagedPath[]): void {
  for (const s of staged) rmSync(join(worktree, s.staged), { recursive: true, force: true });
}

/**
 * 在沙箱工作目录里把暂存目录换到位的 shell 命令：每项先删旧的 path 再 mv。路径都加引号；没有暂存项时是 `true`。
 * The shell command that swaps the staged directories into place inside the sandbox's working directory: for each, remove the old path then mv. Paths are quoted; with nothing staged it is `true`.
 */
export function swapCommand(staged: readonly StagedPath[]): string {
  return staged.length === 0 ? "true" : staged.map((s) => `rm -rf -- ${shellQuote(s.path)} && mv -- ${shellQuote(s.staged)} ${shellQuote(s.path)}`).join(" && ");
}

/**
 * 恢复缓存（宿主机上直接换位，没有沙箱挂着 worktree 时用；测试也走这里）：stageCache 后在宿主机上删旧的再改名。命中返回 true。
 * Restore a cache with the swap done on the host (for when no sandbox has the worktree mounted; tests use it too): stageCache, then remove and rename on the host. True on a hit.
 */
export function restoreCache(root: string, key: string, worktree: string, paths: string[]): boolean {
  const staged = stageCache(root, key, worktree, paths);
  if (staged === null) return false;
  for (const s of staged) {
    rmSync(join(worktree, s.path), { recursive: true, force: true });
    renameSync(join(worktree, s.staged), join(worktree, s.path));
  }
  return true;
}

/**
 * 保存缓存：目标 `<root>/<key>` 已存在直接返回（并发下先落地的赢，后来的丢弃临时目录，只留一份完整缓存）。
 * 复制进 `` <key>.tmp-<pid>-<随机> `` 后 `renameSync` 原子改名；worktree 里不存在的 path 跳过，符号链接也跳过
 * （不把链接指向的宿主机文件存进去），父目录链不安全（safeParents）的 path 也跳过。整段包 try/catch，出错只警告不抛。
 * Save a cache: return immediately when the target `<root>/<key>` already exists (under concurrency whoever lands first wins and the rest discard their temp
 * directories, leaving exactly one complete cache). Copy into `` <key>.tmp-<pid>-<random> `` and rename atomically; paths missing from the worktree are skipped,
 * and so are symlinks (the host files they point to must not be stored) and paths whose parent chain is unsafe (safeParents). Everything is wrapped in try/catch — failures warn and never throw.
 */
export function saveCache(root: string, key: string, worktree: string, paths: string[]): void {
  try {
    const target = join(root, key);
    if (existsSync(target)) return;
    mkdirSync(root, { recursive: true });
    const tmp = join(root, `${key}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
    for (const p of paths) {
      if (!safeParents(worktree, p)) continue;
      // lstatSync 看链接本身：符号链接 isSymbolicLink 为真，跳过；不存在的 path 抛 ENOENT，也跳过。
      // lstatSync looks at the link itself: a symlink's isSymbolicLink is true and is skipped; a missing path throws ENOENT and is skipped too.
      let st;
      try {
        st = lstatSync(join(worktree, p));
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      cpSync(join(worktree, p), join(tmp, p), { recursive: true, verbatimSymlinks: true });
    }
    try {
      renameSync(tmp, target);
    } catch {
      // 目标已被并发保存占上（目录非空时 rename 报 ENOTEMPTY）或改名失败：丢弃临时目录，不留半份缓存。
      // The target was taken by a concurrent save (renaming onto a non-empty directory fails with ENOTEMPTY) or the rename failed: discard the temp directory, never half a cache.
      rmSync(tmp, { recursive: true, force: true });
    }
  } catch (e) {
    console.warn(t("  ⚠ 依赖缓存没存进去，下次冷安装：", "  ⚠ Dependency cache wasn't saved; next install runs cold: ") + String(e));
  }
}

/**
 * 从 copyToWorktree 里剔除进了缓存的路径（S06d，#243）：宿主机的原生包不能当 Linux 缓存用。
 * 比较前先规范化——去掉前导 `./` 和末尾 `/`，`node_modules`、`./node_modules`、`node_modules/` 算同一条。
 * Remove the cached paths from copyToWorktree (S06d, #243): host-native packages must not be reused as a Linux cache.
 * Both sides are normalized first — leading `./` and trailing `/` stripped — so `node_modules`, `./node_modules`, and `node_modules/` count as one entry.
 */
export function withoutCached(copy: string[], paths: string[]): string[] {
  const norm = (p: string): string => p.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const cached = new Set(paths.map(norm));
  return copy.filter((p) => !cached.has(norm(p)));
}

/**
 * env.jsonl 逐沙箱记录里的缓存字段（S06d 验收 3）：没配 install.cache 是 `"off"`，命中是 `"hot"`，否则是 `"cold"`；有缓存键时才带 `key`。
 * 拿不到键（arch / toolchain / lockHash 缺一）时按冷安装跑，记成 `"cold"`、不带 key。
 * The cache fields of env.jsonl's per-sandbox record (S06d criterion 3): `"off"` when install.cache isn't configured, `"hot"` on a hit, `"cold"` otherwise;
 * `key` only when there is a cache key. Without a key (arch / toolchain / lockHash missing) the install runs cold and is recorded as `"cold"` with no key.
 */
export function cacheFields(configured: boolean, key: string | undefined, hit: boolean): Pick<EnvRecord, "cache" | "key"> {
  if (!configured) return { cache: "off" };
  const cache = hit ? "hot" : "cold";
  return key === undefined ? { cache } : { cache, key };
}
