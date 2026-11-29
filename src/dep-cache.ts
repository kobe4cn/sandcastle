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
import { cpSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { EnvRecord } from "./env-fingerprint.ts";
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

/**
 * 恢复缓存：`<root>/<key>` 不存在返回 false；存在就把每个 path 先删掉 worktree 里的同名项，再整目录复制进去（不建符号链接）。
 * 缓存里没有的 path 跳过（保存时 worktree 里没有它）；复制失败只警告并返回 false，当没命中走冷安装。
 * Restore a cache: false when `<root>/<key>` doesn't exist; otherwise rm the worktree's entry for each path and copy the whole directory in (no symlinks).
 * A path missing from the cache is skipped (it wasn't in the worktree at save time); a copy failure only warns and returns false — treat it as a miss and install cold.
 * 先查所有 path 的父目录链（safeParents），有一条不安全就什么都不删不复制，警告一行返回 false（fail-closed，走冷安装）。
 * Every path's parent chain is checked first (safeParents); if any is unsafe nothing is removed or copied — warn once and return false (fail-closed, cold install).
 */
export function restoreCache(root: string, key: string, worktree: string, paths: string[]): boolean {
  const src = join(root, key);
  if (!existsSync(src)) return false;
  const unsafe = paths.find((p) => !safeParents(worktree, p));
  if (unsafe !== undefined) {
    console.warn(
      t(
        `  ⚠ 依赖缓存路径 ${unsafe} 的父目录是符号链接或不是目录（可能指到 worktree 外），不恢复缓存，按冷安装跑`,
        `  ⚠ A parent of dependency cache path ${unsafe} is a symlink or not a directory (it may point outside the worktree); not restoring the cache, running a cold install`,
      ),
    );
    return false;
  }
  try {
    for (const p of paths) {
      const from = join(src, p);
      if (!existsSync(from)) continue;
      rmSync(join(worktree, p), { recursive: true, force: true });
      cpSync(from, join(worktree, p), { recursive: true, verbatimSymlinks: true });
    }
    return true;
  } catch (e) {
    console.warn(t(`  ⚠ 依赖缓存没恢复进去（${key}），按冷安装跑：`, `  ⚠ Dependency cache (${key}) wasn't restored; running a cold install: `) + String(e));
    return false;
  }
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
