// 依赖缓存（S06d，#243）：键没命中返回 false、保存后恢复内容一致、恢复是复制（两个 worktree 互不影响）、
// 并发保存只留一份完整缓存且无 .tmp- 残留、换架构的键不命中、符号链接不保存、父目录是指向 worktree 外的符号链接时不恢复也不保存、withoutCached 规范化后过滤、cacheFields 按配置与命中给出 off / hot / cold 和 key、cacheRoot 认 XDG_CACHE_HOME。
// Dependency cache (S06d, #243): a miss returns false, a save-then-restore round-trips the content, restores are copies (two worktrees don't affect each other),
// concurrent saves keep exactly one complete cache with no .tmp- residue, a different arch's key misses, symlinks are never saved, a parent directory symlinked outside the worktree is neither restored nor saved, withoutCached filters after normalization, cacheFields yields off / hot / cold and the key from configuration and hits, cacheRoot honors XDG_CACHE_HOME.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheFields, cacheRoot, dropStaged, restoreCache, saveCache, stageCache, swapCommand, withoutCached } from "../src/dep-cache.ts";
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

  it("父目录是指向 worktree 外的符号链接（pkgs -> outside）：不删不复制，警告一行并返回 false，outside 原样", () => {
    const root = tempDir("sandpipe-dep-root-");
    const key = "linux-arm64-0000000000000000";
    const src = tempDir("sandpipe-dep-wt-");
    mkdirSync(join(src, "pkgs", "app", "node_modules"), { recursive: true });
    writeFileSync(join(src, "pkgs", "app", "node_modules", "cached.js"), "c");
    saveCache(root, key, src, ["pkgs/app/node_modules"]);
    // agent 分支可以提交一个指向宿主机目录的父目录链接；顺着它 rm / cp 就越出了 worktree。
    // An agent branch can commit a parent-directory link to a host directory; rm / cp through it would escape the worktree.
    const outside = tempDir("sandpipe-dep-outside-");
    mkdirSync(join(outside, "app", "node_modules"), { recursive: true });
    writeFileSync(join(outside, "app", "node_modules", "keep"), "host");
    const wt = tempDir("sandpipe-dep-wt-");
    symlinkSync(outside, join(wt, "pkgs"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(restoreCache(root, key, wt, ["pkgs/app/node_modules"])).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    expect(readdirSync(join(outside, "app", "node_modules"))).toEqual(["keep"]);
    expect(readFileSync(join(outside, "app", "node_modules", "keep"), "utf8")).toBe("host");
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

  it("父目录是指向 worktree 外的符号链接（pkgs -> outside）：这条跳过，缓存里没有 outside 的内容", () => {
    const root = tempDir("sandpipe-dep-root-");
    const key = "linux-arm64-0000000000000000";
    const outside = tempDir("sandpipe-dep-outside-");
    mkdirSync(join(outside, "app", "node_modules"), { recursive: true });
    writeFileSync(join(outside, "app", "node_modules", "secret.txt"), "s");
    const wt = tempDir("sandpipe-dep-wt-");
    symlinkSync(outside, join(wt, "pkgs"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      saveCache(root, key, wt, ["pkgs/app/node_modules"]);
    } finally {
      warn.mockRestore();
    }
    expect(existsSync(join(root, key, "pkgs"))).toBe(false);
    const found = existsSync(root) ? readdirSync(root, { recursive: true }).map(String) : [];
    expect(found.some((f) => f.includes("secret.txt"))).toBe(false);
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

describe("cacheFields", () => {
  it("没配是 off 且不带 key；配了命中 hot、未命中 cold，都带 key；配了但没有 key 是 cold、不带 key", () => {
    const key = "linux-arm64-0000000000000000";
    const off = cacheFields(false, undefined, false);
    expect(off).toEqual({ cache: "off" });
    expect(off.key).toBeUndefined();
    expect(cacheFields(true, key, true)).toEqual({ cache: "hot", key });
    expect(cacheFields(true, key, false)).toEqual({ cache: "cold", key });
    const noKey = cacheFields(true, undefined, false);
    expect(noKey).toEqual({ cache: "cold" });
    expect("key" in noKey).toBe(false);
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

// #361：命中时先复制到新名字，换位交给沙箱；宿主机原地替换沙箱读过的目录会让容器看到不一致的旧目录项。
// #361: on a hit, copy to new names first and let the sandbox do the swap; replacing in place on the host a directory the sandbox has read leaves the container with stale entries.
describe("stageCache / swapCommand（#361）", () => {
  const key = "linux-arm64-0000000000000000";

  it("复制到新名字、不动原来的目录；swapCommand 在 worktree 里换位后内容是缓存的", () => {
    const root = tempDir("sandpipe-dep-root-");
    saveCache(root, key, worktreeWithDeps(), ["node_modules"]);
    const wt = tempDir("sandpipe-dep-wt-");
    mkdirSync(join(wt, "node_modules"));
    writeFileSync(join(wt, "node_modules", "old.js"), "old");
    const staged = stageCache(root, key, wt, ["node_modules", "venv"]);
    expect(staged?.map((s) => s.path)).toEqual(["node_modules"]);
    expect(staged?.[0].staged).toMatch(/^node_modules\.sandpipe-restore-[0-9a-f]{8}$/);
    expect(readFileSync(join(wt, "node_modules", "old.js"), "utf8")).toBe("old");
    execFileSync("sh", ["-c", swapCommand(staged!)], { cwd: wt });
    expect(existsSync(join(wt, "node_modules", "old.js"))).toBe(false);
    expect(readFileSync(join(wt, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1");
    expect(existsSync(join(wt, staged![0].staged))).toBe(false);
  });

  it("没命中返回 null；上次留下的暂存目录会先清掉", () => {
    expect(stageCache(tempDir("sandpipe-dep-root-"), key, tempDir("sandpipe-dep-wt-"), ["node_modules"])).toBeNull();
    const root = tempDir("sandpipe-dep-root-");
    saveCache(root, key, worktreeWithDeps(), ["node_modules"]);
    const wt = tempDir("sandpipe-dep-wt-");
    mkdirSync(join(wt, "node_modules.sandpipe-restore-deadbeef"));
    const staged = stageCache(root, key, wt, ["node_modules"]);
    expect(existsSync(join(wt, "node_modules.sandpipe-restore-deadbeef"))).toBe(false);
    dropStaged(wt, staged!);
    expect(existsSync(join(wt, staged![0].staged))).toBe(false);
  });

  it("swapCommand 给路径加引号；没有暂存项时是 true", () => {
    expect(swapCommand([{ path: "a b", staged: "a b.sandpipe-restore-1" }])).toBe("rm -rf -- 'a b' && mv -- 'a b.sandpipe-restore-1' 'a b'");
    expect(swapCommand([])).toBe("true");
  });
});
