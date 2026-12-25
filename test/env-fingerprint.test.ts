// 环境指纹与 Linux 缓存键（S06a，#240）：镜像 ID / 架构从 podman 读（注入假 run，不真调）、配置指纹与 lockfile 哈希、缓存键的四项失效、env.jsonl 逐行追加。
// Environment fingerprint and Linux cache key (S06a, #240): image ID / arch read from podman (fake injected runs, nothing real), config fingerprint and lockfile hash, the cache key's four invalidators, line-by-line appends to env.jsonl.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheKey, configFingerprint, hostArch, imageId, installError, installLine, lockfileHash, recordEnv } from "../src/env-fingerprint.ts";
import type { Run } from "../src/lifecycle.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-env-"));
  dirs.push(d);
  return d;
};

beforeEach(() => setTermLanguage("zh", {}));

describe("imageId", () => {
  it("用 podman image inspect 读 Id；失败、空串、<no value> 返回 undefined", () => {
    const calls: string[][] = [];
    const inspect: Run = (_cmd, args) => (calls.push(args), { ok: true, out: "  sha256:abc\n" });
    expect(imageId("sandcastle:app", inspect)).toBe("sha256:abc");
    expect(calls[0]).toEqual(["image", "inspect", "--format", "{{.Id}}", "sandcastle:app"]);
    expect(imageId("sandcastle:app", () => ({ ok: false, out: "Error" }))).toBeUndefined();
    expect(imageId("sandcastle:app", () => ({ ok: true, out: "   " }))).toBeUndefined();
    expect(imageId("sandcastle:app", () => ({ ok: true, out: "<no value>" }))).toBeUndefined();
  });
});

describe("hostArch", () => {
  it("用 podman info 读 Host.Arch；失败、空串返回 undefined", () => {
    const calls: string[][] = [];
    const info: Run = (_cmd, args) => (calls.push(args), { ok: true, out: "aarch64\n" });
    expect(hostArch(info)).toBe("aarch64");
    expect(calls[0]).toEqual(["info", "--format", "{{.Host.Arch}}"]);
    expect(hostArch(() => ({ ok: false, out: "Error" }))).toBeUndefined();
    expect(hostArch(() => ({ ok: true, out: "  " }))).toBeUndefined();
  });
});

describe("configFingerprint", () => {
  it("键顺序不同的同一对象（含嵌套）指纹相同，内容变了就变，是 sha256 前 16 位", () => {
    const one = configFingerprint(
      { onSandboxReady: "pnpm install", copyToWorktree: ["pnpm-lock.yaml", "node_modules"] },
      { mode: "compat", resources: { cpus: 2, memoryMb: 2048 } },
    );
    const reordered = configFingerprint(
      { copyToWorktree: ["pnpm-lock.yaml", "node_modules"], onSandboxReady: "pnpm install" },
      { resources: { memoryMb: 2048, cpus: 2 }, mode: "compat" },
    );
    expect(reordered).toBe(one);
    expect(one).toMatch(/^[0-9a-f]{16}$/);
    expect(configFingerprint({ onSandboxReady: "npm install" }, { mode: "compat" })).not.toBe(one);
    expect(configFingerprint({ onSandboxReady: "pnpm install" }, { mode: "enforce" })).not.toBe(one);
  });
});

describe("lockfileHash", () => {
  it("没有锁文件返回 undefined；改一个字节、同内容换文件名哈希都变", () => {
    const empty = tempDir();
    expect(lockfileHash(empty)).toBeUndefined();
    const one = tempDir();
    writeFileSync(join(one, "pnpm-lock.yaml"), "lockVersion=9.0");
    const hash = lockfileHash(one);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(one, "pnpm-lock.yaml"), "lockVersion=9.1");
    expect(lockfileHash(one)).not.toBe(hash);
    const renamed = tempDir();
    writeFileSync(join(renamed, "package-lock.json"), "lockVersion=9.0");
    expect(lockfileHash(renamed)).not.toBe(hash);
  });

  it("多个锁文件都在时，动任意一个哈希都变", () => {
    const both = tempDir();
    writeFileSync(join(both, "pnpm-lock.yaml"), "a");
    writeFileSync(join(both, "Cargo.lock"), "b");
    const hash = lockfileHash(both);
    writeFileSync(join(both, "Cargo.lock"), "c");
    expect(lockfileHash(both)).not.toBe(hash);
  });
});

describe("cacheKey", () => {
  it("以 linux-<arch>- 开头；四项逐项改动键就变，都不变（含传参键顺序不同）键相同", () => {
    const base = { arch: "arm64", toolchain: "abc", lockHash: "def", config: "0123456789abcdef" };
    const key = cacheKey(base);
    expect(key.startsWith("linux-arm64-")).toBe(true);
    expect(cacheKey(base)).toBe(key);
    expect(cacheKey({ lockHash: "def", config: "0123456789abcdef", arch: "arm64", toolchain: "abc" })).toBe(key);
    expect(cacheKey({ ...base, arch: "amd64" })).not.toBe(key);
    expect(cacheKey({ ...base, toolchain: "abd" })).not.toBe(key);
    expect(cacheKey({ ...base, lockHash: "deg" })).not.toBe(key);
    expect(cacheKey({ ...base, config: "0123456789abcdeg" })).not.toBe(key);
  });
});

describe("installError", () => {
  it("退出码 0 返回 null", () => {
    expect(installError({ exitCode: 0, stderr: "whatever" })).toBeNull();
  });

  it("非零退出码带退出码；stderr trim 后为空就不附", () => {
    expect(installError({ exitCode: 3, stderr: "  \n" })).toContain("退出码 3");
    expect(installError({ exitCode: 3, stderr: "  \n" })).not.toContain("\n");
    expect(installError({ exitCode: 3, stderr: "ERR_PNPM_NO_MATCH" })).toContain("ERR_PNPM_NO_MATCH");
  });

  it("stderr 超过 5 行时只留最后 5 行", () => {
    const err = installError({ exitCode: 1, stderr: "l1\nl2\nl3\nl4\nl5\nl6\nl7\n" }) ?? "";
    expect(err).toContain("l7");
    expect(err).toContain("l3");
    expect(err).not.toContain("l2");
  });
});

describe("installLine", () => {
  it("中文一行：议题号、耗时（duration 秒）、阶段、缓存", () => {
    expect(installLine({ kind: "sandbox", at: "2026-11-29T00:00:00.000Z", issue: "12", phase: "build", installMs: 12_300, cache: "off" })).toBe(
      "  📦 #12 依赖安装 12 秒（build，缓存：off）",
    );
  });

  it("英文文案：耗时与括号都是英文", () => {
    setTermLanguage("en", {});
    expect(installLine({ kind: "sandbox", at: "2026-11-29T00:00:00.000Z", issue: "12", phase: "gate", installMs: 12_300, cache: "off" })).toBe(
      "  📦 #12 dependency install 12s (gate, cache: off)",
    );
  });
});

describe("recordEnv", () => {
  it("往 env.jsonl 追加一行合法 JSON，两次各占一行；undefined 字段不出现", () => {
    const root = tempDir();
    recordEnv({ kind: "run", at: "2026-11-29T00:00:00.000Z", imageId: undefined, arch: "arm64" }, root);
    recordEnv({ kind: "sandbox", at: "2026-11-29T00:00:01.000Z", issue: "240", phase: "implement", cache: "hot" }, root);
    const lines = readFileSync(join(root, ".sandcastle", "logs", "env.jsonl"), "utf8").split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual({ kind: "run", at: "2026-11-29T00:00:00.000Z", arch: "arm64" });
    expect(JSON.parse(lines[1])).toEqual({
      kind: "sandbox", at: "2026-11-29T00:00:01.000Z", issue: "240", phase: "implement", cache: "hot",
    });
  });

  it("写入失败（root 指向普通文件）只打一次警告，不抛", () => {
    const file = join(tempDir(), "not-a-dir");
    writeFileSync(file, "x");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => recordEnv({ kind: "run", at: "x" }, file)).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("env.jsonl");
    } finally {
      warn.mockRestore();
    }
  });

  it("英文文案：写入失败的警告是英文", () => {
    setTermLanguage("en", {});
    const file = join(tempDir(), "not-a-dir");
    writeFileSync(file, "x");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      recordEnv({ kind: "run", at: "x" }, file);
      expect(String(warn.mock.calls[0][0])).toContain("Environment fingerprint");
    } finally {
      warn.mockRestore();
    }
  });
});
