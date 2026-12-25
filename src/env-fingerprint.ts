// 环境指纹与 Linux 缓存键（S06a，#240）：只记录、不拦截（#209「配置兼容」）。
// 镜像 ID / 架构 / Containerfile 哈希（工具链）从 podman 读，拿不到的字段不写；配置指纹对 {install, runPolicy} 的键排序 JSON 求 sha256；
// lockfile 哈希把认得的锁文件按「文件名 + 内容」一起哈希；cacheKey 给依赖缓存（S06d）当键：linux 平台 + 架构 + 四项哈希。
// S06c（逐个沙箱记录）、S06d（依赖缓存）只用这里定下的 EnvRecord 字段，字段名定好后不再改。
// recordEnv 往 .sandcastle/logs/env.jsonl 追加一行：本地状态，丢了不影响流程（ADR 0009），log-rotate 只清 .log、不会删它。
// Environment fingerprint and Linux cache key (S06a, #240): recorded, never enforced (#209 "config compat").
// Image ID / arch / Containerfile hash (the toolchain) are read from podman, with unavailable fields omitted; the config fingerprint is sha256 over the key-sorted JSON of {install, runPolicy};
// the lockfile hash feeds every recognized lock file's name + content into one sha256; cacheKey is the dependency cache's key (S06d): linux platform + arch + a hash of the four.
// S06c (per-sandbox records) and S06d (dependency caching) only use the EnvRecord fields fixed here; the names won't change.
// recordEnv appends one line to .sandcastle/logs/env.jsonl: local state, losing it doesn't affect the pipeline (ADR 0009), and log-rotate only prunes .log files, never this one.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { duration } from "./gate-progress.ts";
import type { Run } from "./lifecycle.ts";
import { trySh } from "./shell.ts";
import { t } from "./term.ts";

/** 环境指纹日志，在 .sandcastle/logs/ 下（已被 .sandcastle/.gitignore 忽略）。 / The environment fingerprint log, under .sandcastle/logs/ (ignored by .sandcastle/.gitignore). */
const ENV_LOG = ".sandcastle/logs/env.jsonl";

/** 认得的锁文件，按这个顺序参与哈希。 / Recognized lock files, hashed in this order. */
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "uv.lock", "poetry.lock", "Cargo.lock", "go.sum"];

/**
 * 一条环境指纹记录。字段在 S06a 一次定全：S06c（逐个沙箱记录）只往里填值；S06d（依赖缓存）补了 `key`（Linux 缓存键）这一个字段。
 * 拿不到的字段不写（JSON 序列化时 undefined 属性自动省略）。
 * One environment fingerprint record. The fields were fixed once in S06a: S06c (per-sandbox records) only fills in values; S06d (dependency caching) added exactly one field, `key` (the Linux cache key).
 * Unavailable fields are omitted (JSON serialization drops undefined properties).
 */
export type EnvRecord = {
  /** run 启动 / 单个沙箱。 / A run's startup / a single sandbox. */
  kind: "run" | "sandbox";
  at: string;
  issue?: string;
  phase?: string;
  imageId?: string;
  arch?: string;
  /** Containerfile 哈希（imageLabel）：S06b 后工具版本都写在 Containerfile 里，它就代表工具链，不进容器探测。 / The Containerfile hash (imageLabel): after S06b every tool version lives in the Containerfile, so it stands for the toolchain without probing the container. */
  toolchain?: string;
  config?: string;
  lockHash?: string;
  cache?: "off" | "cold" | "hot";
  installMs?: number;
  /** Linux 缓存键（S06d，#243）：配了 install.cache 且 arch / toolchain / lockHash 都拿得到才有；键带平台和架构，冷热对比按它分组。 / The Linux cache key (S06d, #243): present only with install.cache configured and arch / toolchain / lockHash all available; it carries the platform and arch, so cold/hot comparisons group by it. */
  key?: string;
};

/**
 * 镜像的 Id（`podman image inspect` 读 `{{.Id}}`）：本地构建的镜像没有 RepoDigest，所以用 Id。
 * 命令失败、trim 后为空或是 `<no value>`（label 场景下 Go 模板对缺 key 的 index 输出这个）返回 undefined。
 * The image's Id (`podman image inspect` for `{{.Id}}`): locally built images have no RepoDigest, so the Id it is.
 * undefined when the command fails, trims to empty, or is `<no value>` (what Go's template prints for index on a missing key, seen with labels).
 */
export function imageId(tag: string, run: Run = trySh): string | undefined {
  const r = run("podman", ["image", "inspect", "--format", "{{.Id}}", tag], 60_000);
  if (!r.ok) return undefined;
  const id = r.out.trim();
  return id === "" || id === "<no value>" ? undefined : id;
}

/**
 * 宿主机架构（`podman info` 读 `Host.Arch`，和 podmanProblem 同一条命令）：命令失败、trim 后为空返回 undefined。
 * The host arch (`podman info` for `Host.Arch`, the same command podmanProblem uses): undefined when the command fails or trims to empty.
 */
export function hostArch(run: Run = trySh): string | undefined {
  const r = run("podman", ["info", "--format", "{{.Host.Arch}}"], 60_000);
  if (!r.ok) return undefined;
  const arch = r.out.trim();
  return arch === "" || arch === "<no value>" ? undefined : arch;
}

/**
 * 递归把对象的键按名排序（数组顺序保留），让键顺序不同的等价对象序列化结果相同。
 * Recursively sorts an object's keys by name (array order kept), so equivalent objects with different key orders serialize identically.
 */
const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) sorted[key] = sortKeys(record[key]);
    return sorted;
  }
  return value;
};

/** 对 value 的键排序 JSON 求 sha256，取前 16 位十六进制。 / sha256 over value's key-sorted JSON, first 16 hex chars. */
const sha16 = (value: unknown): string => createHash("sha256").update(JSON.stringify(sortKeys(value))).digest("hex").slice(0, 16);

/**
 * 配置指纹：对已解析好的 {install, runPolicy} 求 sha256 前 16 位；键顺序不同的等价配置指纹相同。
 * Config fingerprint: sha256's first 16 hex chars over the resolved {install, runPolicy}; equivalent configs with different key orders share a fingerprint.
 */
export function configFingerprint(install: unknown, runPolicy: unknown): string {
  return sha16({ install, runPolicy });
}

/**
 * 目录里锁文件的哈希：把找到的每个锁文件按「文件名 + 内容」喂进同一个 sha256；一个都没有返回 undefined。
 * Hash of a directory's lock files: feeds each found lock file's name + content into one sha256; undefined when none exist.
 */
export function lockfileHash(dir: string): string | undefined {
  const present = LOCKFILES.filter((name) => existsSync(join(dir, name)));
  if (present.length === 0) return undefined;
  const hash = createHash("sha256");
  for (const name of present) {
    hash.update(name);
    hash.update(readFileSync(join(dir, name)));
  }
  return hash.digest("hex");
}

/**
 * Linux 依赖缓存的键（S06d 用）：`linux-<arch>-<四项的 sha256 前 16 位>`。
 * 锁文件内容、架构、工具链（Containerfile 哈希）、配置指纹任意一项变了键就变，四项都不变键也不变。
 * The Linux dependency cache key (for S06d): `linux-<arch>-<first 16 hex chars of the four's sha256>`.
 * Any change to the lock file content, arch, toolchain (Containerfile hash), or config fingerprint changes the key; with all four unchanged it stays.
 */
export function cacheKey(p: { arch: string; toolchain: string; lockHash: string; config: string }): string {
  return `linux-${p.arch}-${sha16([p.arch, p.toolchain, p.lockHash, p.config])}`;
}

/**
 * 往 <root>/.sandcastle/logs/env.jsonl 追加一条记录（一行 JSON）；写不进只打警告，不挡运行。
 * Appends one record (a JSON line) to <root>/.sandcastle/logs/env.jsonl; write failures only warn and never block the run.
 */
export function recordEnv(rec: EnvRecord, root = process.cwd()): void {
  try {
    const file = join(root, ENV_LOG);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(rec)}\n`);
  } catch (e) {
    console.warn(t(`  ⚠ 环境指纹没写进 ${ENV_LOG}：`, `  ⚠ Environment fingerprint wasn't written to ${ENV_LOG}: `) + String(e));
  }
}

/** sandbox.exec 的结果里装依赖要用的那部分（结构兼容 @ai-hero/sandcastle 的 ExecResult）。 / The part of sandbox.exec's result the install needs (structurally compatible with @ai-hero/sandcastle's ExecResult). */
type ExecOutcome = { exitCode: number; stderr: string };

/**
 * 依赖安装失败的报错文案（S06c，#242）：退出码 0 返回 null；否则带退出码和 stderr 末 5 行（trim 后为空就不附）。
 * 只拼文案不抛错；错误怎么走（retryTransient 重跑等）由调用方决定。
 * Error text for a failed dependency install (S06c, #242): null on exit code 0; otherwise the exit code plus stderr's last 5 lines (omitted when they trim to empty).
 * Only builds the text and never throws; how the error travels (retryTransient reruns etc.) is the caller's call.
 */
export function installError(r: ExecOutcome): string | null {
  if (r.exitCode === 0) return null;
  const tail = r.stderr.trim().split("\n").slice(-5).join("\n");
  return t(
    `依赖安装失败（退出码 ${r.exitCode}）${tail ? `：\n${tail}` : ""}`,
    `Dependency install failed (exit code ${r.exitCode})${tail ? `:\n${tail}` : ""}`,
  );
}

/**
 * 装完依赖后在终端打的一行（S06c，#242）：议题号、耗时（duration）、阶段、缓存状态。
 * The terminal line after an install (S06c, #242): ticket, duration (duration), phase, cache state.
 */
export function installLine(rec: EnvRecord): string {
  return t(
    `  📦 #${rec.issue} 依赖安装 ${duration(rec.installMs ?? 0)}（${rec.phase}，缓存：${rec.cache}）`,
    `  📦 #${rec.issue} dependency install ${duration(rec.installMs ?? 0)} (${rec.phase}, cache: ${rec.cache})`,
  );
}
