// 依赖缓存（S06d，#243）：键没命中返回 false、保存后恢复内容一致、恢复是复制（两个 worktree 互不影响）、
// 并发保存只留一份完整缓存且无 .tmp- 残留、换架构的键不命中、符号链接不保存、withoutCached 规范化后过滤、cacheRoot 认 XDG_CACHE_HOME。
// Dependency cache (S06d, #243): a miss returns false, a save-then-restore round-trips the content, restores are copies (two worktrees don't affect each other),
// concurrent saves keep exactly one complete cache with no .tmp- residue, a different arch's key misses, symlinks are never saved, withoutCached filters after normalization, cacheRoot honors XDG_CACHE_HOME.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheRoot, restoreCache, saveCache, withoutCached } from "../src/dep-cache.ts";
import { cacheKey } from "../src/env-fingerprint.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
/** 一个装好 node_modules 的 worktree。 / A worktree with node_modules in place. */
const worktreeWithDeps = (): string => {
  const wt = tempDir("sandpipe-dep-wt-");
  mkdirSync(join(wt, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(wt, "node_modules", "left-pad", "index.js"), "module.exports = 1");
  writeFileSync(join(wt, "node_modules", ".modules.yaml"), "v1");
  return wt;
};

beforeEach(() => setTermLanguage("zh", {}));

describe("restoreCache", () => {
  it("键没命中返回 false", () => {
    expect(restoreCache(tempDir("sandpipe-dep-root-"), "linux-arm64-deadbeef", tempDir("sandpipe-dep-wt-"), ["node_modules"])).toBe(false);
  });

  it("保存后恢复，内容一致", () => {
    const root = tempDir("sandpipe-dep-root-");
    const wt = worktreeWithDeps();
    const key = "linux-arm64-0000000000000000";
    saveCache(root, key, wt, ["node_modules"]);
    const fresh = tempDir("sandpipe-dep-wt-");
    expect(restoreCache(root, key, fresh, ["node_modules"])).toBe(true);
    expect(readFileSync(join(fresh, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1");
    expect(readFileSync(join(fresh, "node_modules", ".modules.yaml"), "utf8")).toBe("v1");
  });

  it("恢复是复制不是共享：改一个 worktree，另一个和缓存都不受影响", () => {
    const root = tempDir("sandpipe-dep-root-");
    const key = "linux-arm64-0000000000000000";
    saveCache(root, key, worktreeWithDeps(), ["node_modules"]);
    const one = tempDir("sandpipe-dep-wt-");
    const two = tempDir("sandpipe-dep-wt-");
    restoreCache(root, key, one, ["node_modules"]);
    restoreCache(root, key, two, ["node_modules"]);
    writeFileSync(join(one, "node_modules", "left-pad", "index.js"), "clobbered");
    expect(readFileSync(join(two, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1");
    expect(readFileSync(join(root, key, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1");
  });

  it("缓存里没有的路径跳过，已有的照常恢复", () => {
    const root = tempDir("sandpipe-dep-root-");
    const key = "linux-arm64-0000000000000000";
    saveCache(root, key, worktreeWithDeps(), ["node_modules"]);
    const fresh = tempDir("sandpipe-dep-wt-");
    expect(restoreCache(root, key, fresh, ["node_modules", "venv"])).toBe(true);
    expect(readFileSync(join(fresh, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1");
  });

  it("目录内部的相对符号链接原样保留（pnpm 的 node_modules），不改写成指向源 worktree 的绝对路径", () => {
    const root = tempDir("sandpipe-dep-root-");
    const key = "linux-arm64-0000000000000000";
    const wt = worktreeWithDeps();
    mkdirSync(join(wt, "node_modules", ".pnpm", "x"), { recursive: true });
    symlinkSync(join(".pnpm", "x"), join(wt, "node_modules", "x"));
    saveCache(root, key, wt, ["node_modules"]);
    const cached = readlinkSync(join(root, key, "node_modules", "x"));
    expect(cached).toBe(join(".pnpm", "x"));
    expect(cached).not.toContain(wt);
    const fresh = tempDir("sandpipe-dep-wt-");
    expect(restoreCache(root, key, fresh, ["node_modules"])).toBe(true);
    const restored = readlinkSync(join(fresh, "node_modules", "x"));
    expect(restored).toBe(join(".pnpm", "x"));
    expect(restored).not.toContain(wt);
    expect(restored).not.toContain(root);
  });

  it("换架构的键（cacheKey）不命中", () => {
    const root = tempDir("sandpipe-dep-root-");
    const base = { toolchain: "abc", lockHash: "def", config: "0123456789abcdef" };
    saveCache(root, cacheKey({ ...base, arch: "arm64" }), worktreeWithDeps(), ["node_modules"]);
    const fresh = tempDir("sandpipe-dep-wt-");
    expect(restoreCache(root, cacheKey({ ...base, arch: "amd64" }), fresh, ["node_modules"])).toBe(false);
    expect(restoreCache(root, cacheKey({ ...base, arch: "arm64" }), fresh, ["node_modules"])).toBe(true);
  });
});

describe("saveCache", () => {
  it("第二次保存同一个键：只留一份完整目录，root 下没有 .tmp- 残留，内容还是第一次的", () => {
    const root = tempDir("sandpipe-dep-root-");
    const key = "linux-arm64-0000000000000000";
    saveCache(root, key, worktreeWithDeps(), ["node_modules"]);
    const other = tempDir("sandpipe-dep-wt-");
    mkdirSync(join(other, "node_modules"), { recursive: true });
    writeFileSync(join(other, "node_modules", "index.js"), "different");
    saveCache(root, key, other, ["node_modules"]);
    expect(readdirSync(root)).toEqual([key]);
    const fresh = tempDir("sandpipe-dep-wt-");
    restoreCache(root, key, fresh, ["node_modules"]);
    expect(readFileSync(join(fresh, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1");
  });

  it("worktree 里不存在的路径跳过；paths 里的符号链接不保存", () => {
    const root = tempDir("sandpipe-dep-root-");
    const key = "linux-arm64-0000000000000000";
    const wt = tempDir("sandpipe-dep-wt-");
    mkdirSync(join(wt, "node_modules"), { recursive: true });
    writeFileSync(join(wt, "node_modules", "kept.js"), "x");
    // 链接指向缓存目录外面：若被当成普通目录存进去，会把宿主机目标的内容带进缓存。
    // The link points outside the cache: storing it as a plain directory would pull the host target's content into the cache.
    const outside = tempDir("sandpipe-dep-outside-");
    writeFileSync(join(outside, "secret.txt"), "s");
    symlinkSync(outside, join(wt, "linked"));
    saveCache(root, key, wt, ["node_modules", "linked", "venv"]);
    expect(readdirSync(join(root, key))).toEqual(["node_modules"]);
    expect(readFileSync(join(root, key, "node_modules", "kept.js"), "utf8")).toBe("x");
  });

  it("写不进（root 指向普通文件里面）只打一次警告，不抛", () => {
    const file = join(tempDir("sandpipe-dep-root-"), "not-a-dir");
    writeFileSync(file, "x");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => saveCache(join(file, "sub"), "linux-arm64-x", worktreeWithDeps(), ["node_modules"])).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("英文文案：保存失败的警告是英文", () => {
    setTermLanguage("en", {});
    const file = join(tempDir("sandpipe-dep-root-"), "not-a-dir");
    writeFileSync(file, "x");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      saveCache(join(file, "sub"), "linux-arm64-x", worktreeWithDeps(), ["node_modules"]);
      expect(String(warn.mock.calls[0][0])).toContain("cache");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("withoutCached", () => {
  it("规范化后过滤：./node_modules 和 node_modules/ 都算 node_modules", () => {
    expect(withoutCached(["pnpm-lock.yaml", "node_modules", "node_modules/", "./node_modules", "dist"], ["node_modules"])).toEqual(["pnpm-lock.yaml", "dist"]);
    expect(withoutCached(["node_modules", "venv"], ["./venv/"])).toEqual(["node_modules"]);
  });

  it("没配缓存路径时原样返回", () => {
    expect(withoutCached(["pnpm-lock.yaml", "node_modules"], [])).toEqual(["pnpm-lock.yaml", "node_modules"]);
  });
});

describe("cacheRoot", () => {
  it("认 XDG_CACHE_HOME；没设用 ~/.cache；同一个 repoRoot 两次结果相同；按 repoRoot 哈希分段", () => {
    const withXdg = cacheRoot("/repo", { XDG_CACHE_HOME: "/xdg" });
    expect(withXdg).toMatch(/^\/xdg\/sandpipe\/[0-9a-f]{12}\/deps$/);
    expect(cacheRoot("/repo", { XDG_CACHE_HOME: "/xdg" })).toBe(withXdg);
    const home = cacheRoot("/repo", {});
    expect(home.startsWith(join(homedir(), ".cache", "sandpipe"))).toBe(true);
    expect(home.endsWith("deps")).toBe(true);
    expect(home.split("/sandpipe/")[1]).toBe(withXdg.split("/sandpipe/")[1]);
    expect(cacheRoot("/other", { XDG_CACHE_HOME: "/xdg" })).not.toBe(withXdg);
  });
});
