// 控制台「运行环境」页（#1121、#1122，#1114 第一、二片）的「沙箱与服务」判断：沙箱后端识别 + 本仓库容器两组解析 + 遗留标记，
// 服务端纯函数算好，页面只画 DOM（ADR 0018：判断逻辑抽纯函数、编排不进 page.ts）。接口 GET /api/infra
// 只在打开 #/infra 时按需调用（不进每 2 秒的 SSE），服务端缓存 10 秒（server.ts）。沙箱后端五选一：
// Podman（默认沙箱）/ ECS（工厂带 ecs 标记，ecsInfoOf 的鸭子判断）/ Daytona（工厂带 reapOrphans 函数，
// ECS 也有所以先判 ECS）/ 自定义 / 未知——判断只读工厂自带的属性，绝不调 project.sandbox({})（造沙箱
// 是贵操作）。只有 Podman 后端才调 podman（异步 Podman 执行器 + 5 秒超时，绝不碰同步的 Run / trySh——
// 那会在 HTTP 处理里卡住整个服务和 SSE）；「本仓库」按 #1114 decided 评论的选项 A：沙箱看名字前缀
// `sandcastle-` + 挂载来源在本仓库下（照 lifecycle.ts 的孤儿判定），共享服务看 `sandpipe.repo` label
// （照 services.ts 的归属 label）；别的项目的容器绝不出现，preview（`sandpipe-preview-*`，只有
// `sandpipe.preview` label）与 egress 代理（`sandpipe-egress-*`，network.ts 的 egressNames）也不列。
// podman 调用失败整块按 unknown 报（带原因，fail-visible——不显示成空列表或正常样子）；#1122 起三种失败
// 分开报原因（podman 不可用 / 输出不是 JSON / 字段形状不对），并按在跑议题集合标出遗留：沙箱容器推得出
// 议题号且该议题没在跑交付 → 遗留（推不出的不标），共享服务照 staleServiceContainers（ADR 0011：不能按
// 「没有在跑交付」判），worktrees 下 `sandcastle-issue-<n>` 目录的议题没在跑 → 遗留 worktree——只提醒不删。
// 容器名、状态、健康与错误原因这类不可信文本一律 sanitize → redact → clip（ADR 0020）。本模块不产页面文案，
// 文案走 page.ts 的隐藏 span（INFRA）。
// The infra page's "sandboxes and services" judgment (#1121 and #1122, the first two slices of #1114): the sandbox backend
// detection plus parsing this repo's containers into two groups and marking leftovers, computed server-side by pure functions while
// the page only draws the DOM (ADR 0018: judgment lives in pure functions, never in page.ts). GET /api/infra is
// fetched on demand only while #/infra is open (never inside the 2-second SSE), cached server-side for 10
// seconds (server.ts). The sandbox backend is one of five: Podman (the default sandbox) / ECS (the factory
// carries the ecs marker, ecsInfoOf's duck check) / Daytona (the factory carries a reapOrphans function — ECS
// carries one too, so ECS is checked first) / custom / unknown — the judgment reads only the factory's own
// properties and never calls project.sandbox({}) (creating a sandbox is expensive). Only a Podman backend
// shells out to podman (the async Podman executor with a 5-second timeout; never the synchronous Run / trySh,
// which would stall the whole service and the SSE inside an HTTP handler). "This repo" follows option A of
// #1114's decided comment: sandboxes by the `sandcastle-` name prefix plus mount sources under this repo
// (lifecycle.ts's orphan rule), shared services by the `sandpipe.repo` label (services.ts's ownership label);
// other projects' containers never appear, and neither do previews (`sandpipe-preview-*`, carrying only a
// `sandpipe.preview` label) or the egress proxy (`sandpipe-egress-*`, egressNames in network.ts). A failed
// podman call reports the whole block as unknown (with a reason, fail-visible — never as an empty list or a
// normal-looking display); since #1122 the three failure kinds report separate reasons (podman unavailable /
// output isn't JSON / wrong field shape), and leftovers are marked against the running-issue set: a sandbox with
// a derivable issue whose issue has no running delivery is leftover (underivable ones never are), shared services
// follow staleServiceContainers (ADR 0011: "no running delivery" never judges them), and a `sandcastle-issue-<n>`
// directory under worktrees whose issue isn't running is a leftover worktree — a reminder only, nothing is
// removed. Untrusted text — container names, statuses, health and error reasons — always goes
// sanitize → redact → clip (ADR 0020). This module emits no page copy; copy rides page.ts's hidden spans (INFRA).
import { execFile } from "node:child_process";
import { readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { ecsInfoOf } from "../sandbox/ecs.ts";
import { mountInRepo, repoRoots } from "../lifecycle.ts";
import { repoHash6, staleServiceContainers, type Podman } from "../sandbox/services.ts";
import { clipText, sanitizeText } from "./redact.ts";
import { redactKnown } from "../redact.ts";
import type { RunningDelivery } from "./run-panel.ts";
import { t } from "../term.ts";

/** 沙箱后端五选一：podman 默认沙箱、ecs 带 ecs 标记的工厂、daytona 带 reapOrphans 的工厂、custom 其余自定义、unknown 读不到项目配置。 / The sandbox backend, one of five: podman (the default sandbox), ecs (a factory with the ecs marker), daytona (a factory with reapOrphans), custom (any other custom sandbox), unknown (the project config unreadable). */
export type InfraBackend = "podman" | "ecs" | "daytona" | "custom" | "unknown";

/** podman 命令超时：接口按需调用，等不起 60 秒。 / The podman command timeout: an on-demand endpoint cannot wait 60 seconds. */
const PODMAN_TIMEOUT_MS = 5_000;

/** 名称 / 状态 / 健康列的截短上限；错误原因单独 300。 / Clip caps for the name / status / health columns; the error reason gets its own 300. */
const CLIP_NAME = 80;
const CLIP_STATUS = 40;
const CLIP_REASON = 300;

/** 沙箱容器一行：议题号（从挂载来源的 `sandcastle-issue-<n>` worktree 反推；推不出为 null，页面显示「非议题沙箱」）、容器名、状态（podman 的 State.Status）、启动时刻（ISO；读不到为 null，页面显示 —）和遗留标记（#1122：推得出议题号、且该议题没有在跑交付 → true；推不出的绝不标）。 / One sandbox row: the issue number (derived from a `sandcastle-issue-<n>` worktree among the mount sources; null when none derivable — the page shows "not an issue sandbox"), the container name, the status (podman's State.Status), the start time (ISO; null when unreadable — the page shows —) and the leftover mark (#1122: true when an issue number is derivable and that issue has no running delivery; one that can't be derived is never marked). */
export type SandboxRow = { issue: number | null; name: string; status: string; startedAt: string | null; stale: boolean };

/** 共享服务容器一行：容器名、状态（podman ps 的 State）、健康（healthy / starting / unhealthy 等；没配健康检查为 null，页面显示「未配置健康检查」）和遗留标记（#1122：照 staleServiceContainers——过了 `sandpipe.expires`，或本仓库没有有效租约；ADR 0011：共享服务跨交付存活，绝不按「没有在跑交付」判遗留）。 / One shared-service row: the container name, the status (podman ps's State), the health (healthy / starting / unhealthy and the like; null with no health check configured — the page shows that wording) and the leftover mark (#1122: staleServiceContainers's rule — past `sandpipe.expires`, or this repo without a valid lease; ADR 0011: shared services outlive a delivery, so "no running delivery" never judges them leftover). */
export type ServiceRow = { name: string; status: string; health: string | null; stale: boolean };

/** podman 输出的三态解析结果（#1122，T 是行类型）：ok 带解析好的行；bad "json" 是输出根本不是 JSON；bad "shape" 是 JSON 到了但字段形状不对（field 是第一个坏字段——podman 的字段名，根不是数组时是 array）。 / The tri-state parse result of podman output (#1122, T the row type): ok with the parsed rows; bad "json" when the output isn't JSON at all; bad "shape" when JSON arrives but a field's shape is wrong (field being the first bad one — a podman field name, or array when the root isn't an array). */
export type PodmanParse<T> = { ok: true; rows: T[] } | { ok: false; bad: "json" } | { ok: false; bad: "shape"; field: string };

/** 解析层的沙箱行：API 的 SandboxRow 少 stale（遗留判断在 collectInfraEnv 对照在跑议题集合补上）。 / A parse-layer sandbox row: the API's SandboxRow minus stale (the leftover judgment joins it in collectInfraEnv against the running-issue set). */
export type SandboxRowParsed = Omit<SandboxRow, "stale">;

/** 解析层的共享服务行：比 ServiceRow 少 stale、多 labels（遗留判断 staleServiceContainers 的输入），collectInfraEnv 算完 stale 后剥掉。 / A parse-layer shared-service row: ServiceRow minus stale plus labels (staleServiceContainers's leftover-judgment input), stripped once collectInfraEnv has computed stale. */
export type ServiceRowParsed = { name: string; status: string; health: string | null; labels: Record<string, string> };

/** /api/infra 的返回：Podman 且 podman 可用带两组列表加遗留 worktree（#1122；读 worktree 出错时 staleWorktrees 置空、原因进 staleWorktreesError，页面显示「未知：<原因>」）；podman 失败带 unknown.reason（fail-visible）；非 Podman（和读不到项目配置的 unknown）只回后端名与在跑交付个数，绝不调远端 API——页面注明「远端沙箱详情暂不显示」（#1114 决定）。 / What /api/infra answers: both groups' lists plus the leftover worktrees when the backend is Podman and podman works (#1122; a worktree read error empties staleWorktrees and puts the reason in staleWorktreesError, which the page shows as "unknown: <reason>"); unknown.reason on a podman failure (fail-visible); a non-Podman backend (and unknown, when the project config is unreadable) answers only the backend name and the running-delivery count, never calling a remote API — the page notes that remote sandbox details are not shown yet (#1114's decision). */
export type InfraEnv =
  | { backend: "podman"; running: number; sandboxes: SandboxRow[]; services: ServiceRow[]; staleWorktrees: number[]; staleWorktreesError?: string }
  | { backend: InfraBackend; running: number; unknown: { reason: string } }
  | { backend: Exclude<InfraBackend, "podman">; running: number };

/**
 * 纯函数：项目配置读出的沙箱后端。不是 customSandbox（默认沙箱）→ podman；工厂带 ecs 标记 → ecs；工厂带
 * reapOrphans 函数 → daytona（ECS 工厂两者都带，所以先判 ECS）；其余函数工厂 → custom；连工厂都不是函数
 * （或项目整个读不到，传 null）→ unknown。只读工厂自带的属性，绝不调 project.sandbox({})。
 * Pure: the sandbox backend from the project config. Not customSandbox (the default sandbox) → podman; a factory
 * with the ecs marker → ecs; a factory with a reapOrphans function → daytona (an ECS factory carries both, so ECS
 * is checked first); any other function factory → custom; when even the factory isn't a function (or the whole
 * project is unreadable, passed as null) → unknown. Reads only the factory's own properties — never calls
 * project.sandbox({}).
 */
export function backendOf(project: { customSandbox?: boolean; sandbox?: unknown } | null | undefined): InfraBackend {
  if (project === null || typeof project !== "object") return "unknown";
  if (project.customSandbox !== true) return "podman";
  const factory = project.sandbox;
  if (ecsInfoOf(factory) !== undefined) return "ecs";
  if (typeof factory === "function" && typeof (factory as { reapOrphans?: unknown }).reapOrphans === "function") return "daytona";
  return typeof factory === "function" ? "custom" : "unknown";
}

/**
 * 异步跑一条 podman 命令并加短超时：Podman 执行器抛错或 5 秒不返回都按失败算（Promise.race）。超时的
 * setTimeout 带 unref——collectInfraEnv 已经按失败返回后，挂着的定时器不许拖住测试进程的退出。
 * Runs one podman command asynchronously with a short timeout: the Podman executor throwing or staying silent
 * for 5 seconds both count as failure (Promise.race). The timeout's setTimeout takes unref — once
 * collectInfraEnv has already returned the failure, a pending timer must not hold the test process open.
 */
async function podmanWithTimeout(podman: Podman, args: string[]): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      podman(args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(t(`podman ${args[0]} 超时（${PODMAN_TIMEOUT_MS / 1000} 秒）`, `podman ${args[0]} timed out (${PODMAN_TIMEOUT_MS / 1000}s)`))), PODMAN_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 控制台自己的 podman 执行器（#1130）：execFile 带 timeout（PODMAN_TIMEOUT_MS）与 killSignal SIGKILL，超时
 * 在子进程层把进程杀掉——podmanWithTimeout 的 Promise.race 只是不再等，超时的 podman 会活着占住资源。
 * killed 错误（execFile 到点杀进程时置位）抛与上面兜底同样的「podman X 超时（5 秒）」；其他错误抛
 * 「podman X 失败：<message>」——execFile 的 message 带整条命令行与 stderr（外部输出），先过 redactKnown，
 * collectInfraEnv 的 clean() 还会 sanitize → redact → clip。只加在控制台的调用上：src/sandbox/ 受保护
 * （ADR 0008），main.ts 起服务容器、拉镜像也走 podmanRun，统一加短超时会把这些长操作误杀。
 * The console's own podman executor (#1130): execFile carries timeout (PODMAN_TIMEOUT_MS) and killSignal SIGKILL,
 * so a timeout kills the process at the child-process layer — podmanWithTimeout's Promise.race only stops waiting
 * and a timed-out podman would stay alive holding resources. A killed error (set when execFile kills at the
 * deadline) throws the same "podman X timed out (5s)" as the backstop above; other errors throw "podman X failed:
 * <message>" — execFile's message carries the whole command line plus stderr (external output), so it passes
 * redactKnown first and collectInfraEnv's clean() still does sanitize → redact → clip. Applied only to the
 * console's calls: src/sandbox/ is protected (ADR 0008), and main.ts starts service containers and pulls images
 * through podmanRun too — a short timeout everywhere would kill those long operations.
 */
export function podmanTimed(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("podman", args, { timeout: PODMAN_TIMEOUT_MS, killSignal: "SIGKILL" }, (err, stdout) => {
      if (err === null) {
        resolve(stdout);
        return;
      }
      if (err.killed) {
        reject(new Error(t(`podman ${args[0]} 超时（${PODMAN_TIMEOUT_MS / 1000} 秒）`, `podman ${args[0]} timed out (${PODMAN_TIMEOUT_MS / 1000}s)`)));
        return;
      }
      reject(new Error(t(`podman ${args[0]} 失败：${redactKnown(err.message)}`, `podman ${args[0]} failed: ${redactKnown(err.message)}`)));
    });
  });
}

/** 沙箱组 inspect 的四段 format（parseSandboxRows 的输入）。 / The sandbox group's four-segment inspect format (what parseSandboxRows parses). */
const INSPECT_FORMAT = "{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{range .Mounts}}{{.Source}},{{end}}";

/** inspect 报「no such container」（ps -aq 与 inspect 之间容器被删掉的竞态，#1130）。 / inspect reporting "no such container" (the race of a container removed between ps -aq and inspect, #1130). */
const NO_SUCH_CONTAINER = /no such container/i;

/** 错误是否提到「no such container」：message / stderr / 字符串化里任意一处提到就认；写法照 lifecycle.ts 的 SERVICE_DOWN，不 import lifecycle。 / Whether the error mentions "no such container": a mention in message, stderr or the stringified form counts; the style follows lifecycle.ts's SERVICE_DOWN without importing it. */
function noSuchContainerError(e: unknown): boolean {
  const raw = e as { message?: unknown; stderr?: unknown } | undefined;
  const text = [String(e ?? ""), typeof raw?.message === "string" ? raw.message : "", typeof raw?.stderr === "string" ? raw.stderr : ""].join("\n");
  return NO_SUCH_CONTAINER.test(text);
}

/**
 * 沙箱组 inspect（#1130）：先整批一次调用；批量报「no such container」时退回逐个 id——只跳过报这个错的那一个
 * 容器，其他错误原样抛给外层整块 unknown（拿不准是不是这个错就按其他错误处理，fail-closed 不变）。批量退回
 * 是因为多个 id 一起 inspect、有一个缺了 podman 就非零退出并丢掉 stdout，没法从错误文本猜缺的是哪个 id。
 * The sandbox group's inspect (#1130): one batched call first; when the batch reports "no such container", fall
 * back to one id per call — skipping only the container reporting exactly that, rethrowing any other error to the
 * outer whole-block unknown (an unsure one always counts as another error, fail-closed unchanged). The fallback
 * exists because with several ids in one inspect a single missing one makes podman exit non-zero and drop the
 * stdout, so the missing id can't be guessed from the error text.
 */
async function inspectSandboxes(podman: Podman, ids: string[]): Promise<string> {
  try {
    return await podmanWithTimeout(podman, ["inspect", "--format", INSPECT_FORMAT, ...ids]);
  } catch (e) {
    if (!noSuchContainerError(e)) throw e;
    const parts: string[] = [];
    for (const id of ids) {
      try {
        parts.push(await podmanWithTimeout(podman, ["inspect", "--format", INSPECT_FORMAT, id]));
      } catch (perId) {
        // 拿不准是不是「no such container」就按其他错误处理：原样抛出。 / An unsure one counts as another error: rethrow as-is.
        if (!noSuchContainerError(perId)) throw perId;
      }
    }
    return parts.join("\n");
  }
}

/**
 * podman 输出不合预期的失败（#1122，区别于 podman 本身不可用）：bad "json" 是输出不是 JSON、"shape" 是字段
 * 形状不对（field 是第一个坏字段）。collectInfraEnv 捉住它换成带原因的 unknown，其他错误一律归「podman 不可用」。
 * message 只是内部占位（原因文案在 catch 里用 t() 拼），绝不直接露出。
 * The failure for podman output not matching expectations (#1122, distinct from podman itself being unusable):
 * bad "json" means the output isn't JSON, "shape" a wrong field shape (field the first bad one).
 * collectInfraEnv catches it into an unknown with a reason; every other error falls under "podman unavailable".
 * message is an internal placeholder only (the catch builds the reason copy with t()) and never surfaces as-is.
 */
class PodmanOutputError extends Error {
  constructor(readonly bad: "json" | "shape", readonly field: string | undefined) {
    super(bad === "json" ? "podman output is not JSON" : `podman output has a wrong field shape: ${field ?? ""}`);
  }
}

/** 在跑交付的议题号集合（#1122）：issue 是字符串，转成数字再比；转不出数字的条目丢掉。 / The running deliveries' issue-number set (#1122): issue is a string, converted to a number before comparing; entries that don't convert drop. */
function runningIssueSet(running: RunningDelivery[]): Set<number> {
  const out = new Set<number>();
  for (const d of Array.isArray(running) ? running : []) {
    const n = Number(d?.issue);
    if (Number.isInteger(n)) out.add(n);
  }
  return out;
}

/**
 * 扫描本仓库的遗留 worktree（#1122）：`.sandcastle/worktrees/` 下只认 `sandcastle-issue-<n>` 形式的目录，
 * n 不在在跑集合里的进列表（数字升序）。目录不存在（ENOENT）当没有遗留；别的读取错误不吞成空列表——
 * numbers 置空另带 error 原因，页面显示「未知：<原因>」，绝不让「读不了」装成「没有遗留」。目录名只用来抓
 * 数字，原始名字不进返回值（页面自己拼回 `sandcastle-issue-<n>`）。prep-base、main-check-* 这些控制器还在
 * 用的名字不认、绝不标。
 * Scans this repo's leftover worktrees (#1122): under `.sandcastle/worktrees/` only directories named
 * `sandcastle-issue-<n>` count, and those whose n isn't in the running set join the list (numbers ascending).
 * A missing directory (ENOENT) means no leftovers; other read errors aren't swallowed into an empty list —
 * numbers go empty with the reason in error, which the page shows as "unknown: <reason>" — "unreadable" never
 * poses as "no leftovers". Directory names only feed the digit capture; the raw name never enters the result
 * (the page rebuilds `sandcastle-issue-<n>` itself). Names the controller still uses — prep-base,
 * main-check-* and the like — aren't recognized and are never marked.
 */
export function staleWorktrees(root: string, running: ReadonlySet<number>): { numbers: number[]; error: string | null } {
  let entries: Dirent[];
  try {
    entries = readdirSync(join(root, ".sandcastle", "worktrees"), { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return { numbers: [], error: null };
    return { numbers: [], error: e instanceof Error ? e.message : String(e) };
  }
  const out: number[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const m = /^sandcastle-issue-(\d+)$/.exec(ent.name);
    if (m && !running.has(Number(m[1]))) out.push(Number(m[1]));
  }
  return { numbers: out.sort((a, b) => a - b), error: null };
}

/**
 * podman 的 `{{.State.StartedAt}}` 两种写法都归一成 ISO：Go 模板的人读格式（`2026-12-26 10:00:00 +0000 UTC`，
 * 带纳秒变体也认）和本来就是 ISO 的。读不出（空串、怪格式、不存在的日期）返回 null，页面显示 —。
 * Normalizes both of podman's `{{.State.StartedAt}}` shapes to ISO: the Go template's human format
 * (`2026-12-26 10:00:00 +0000 UTC`, the nanosecond variant included) and something already ISO. Returns null
 * when unreadable (an empty string, a broken shape, a nonexistent date) — the page shows —.
 */
function startedAtIso(raw: string): string | null {
  const s = raw.trim();
  if (s === "") return null;
  const direct = Date.parse(s);
  if (!Number.isNaN(direct)) return new Date(direct).toISOString();
  const m = /^(\d{4}-\d{2}-\d{2})[ ](\d{2}:\d{2}:\d{2})(?:\.\d+)? ([+-])(\d{2})(\d{2}) UTC$/.exec(s);
  if (!m) return null;
  const normalized = Date.parse(`${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}`);
  return Number.isNaN(normalized) ? null : new Date(normalized).toISOString();
}

/** 沙箱的议题号反推（选项 A 的判据）：挂载来源正好是本仓库的 `.sandcastle/worktrees/sandcastle-issue-<n>` worktree 时取 n，多个来源取第一个推得出的；推不出 null。 / A sandbox's derived issue number (option A's rule): n when a mount source is exactly this repo's `.sandcastle/worktrees/sandcastle-issue-<n>` worktree, the first derivable one among several sources wins; null when none does. */
function issueOfSources(sources: readonly string[], roots: readonly string[]): number | null {
  for (const source of sources) {
    for (const r of roots) {
      const m = new RegExp(`^${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.sandcastle/worktrees/sandcastle-issue-(\\d+)$`).exec(source);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

/**
 * 纯函数：解析 `podman inspect --format '{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{range .Mounts}}{{.Source}},{{end}}'`
 * 的输出（每容器一行）成沙箱组。判据照 lifecycle.ts 的孤儿判定（选项 A）：名字前缀 `sandcastle-` 且挂载来源
 * 有一个在本仓库下（roots 是 repoRoots(root) 的结果，原路径 + realpath）；`ps --filter name=^sandcastle-` 本就
 * 认不出别的名字，preview / egress 在这里再挡一道是防御性的（桩测试直接喂 inspect 输出）。别的仓库的
 * `sandcastle-*`（挂载来源都不在本仓库下）绝不出现。#1122 起三态：行缺来源段、名字或状态为空都按「形状不对」
 * 整块报（fail-closed，绝不让坏行把整块装成正常）；StartedAt 空（比如刚创建的容器）是合法的，照旧归 null。
 * 返回文本是原始的，清洗在 collectInfraEnv 做。
 * Pure: parses the output of `podman inspect --format '{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{range
 * .Mounts}}{{.Source}},{{end}}'` (one container per line) into the sandbox group. The rule follows lifecycle.ts's
 * orphan rule (option A): the name's `sandcastle-` prefix plus at least one mount source under this repo (roots
 * being repoRoots(root)'s result, the given path plus the realpath); `ps --filter name=^sandcastle-` can't
 * surface other names anyway, so the preview / egress guard here is defensive (stub tests feed inspect output
 * directly). Another repo's `sandcastle-*` (all mount sources outside this repo) never appears. Tri-state since
 * #1122: a line missing the sources segment, or with an empty name or status, reports the whole block as a shape
 * problem (fail-closed — a bad row never makes the block look normal); an empty StartedAt (say, a freshly created
 * container) is legitimate and still normalizes to null. The text comes back raw; the cleaning happens in
 * collectInfraEnv.
 */
export function parseSandboxRows(out: string, roots: readonly string[]): PodmanParse<SandboxRowParsed> {
  const rows: SandboxRowParsed[] = [];
  for (const line of out.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const parts = line.split("|");
    if (parts.length < 4) return { ok: false, bad: "shape", field: "Mounts" };
    const name = (parts[0] ?? "").replace(/^\//, "");
    const status = (parts[1] ?? "").toLowerCase();
    // inspect 对存在的容器必给 Name 与 State.Status，空了就是形状不对。 / inspect always fills Name and State.Status for an existing container; empty either is a shape problem.
    if (name === "") return { ok: false, bad: "shape", field: "Name" };
    if (status === "") return { ok: false, bad: "shape", field: "State.Status" };
    const startedAt = startedAtIso(parts[2] ?? "");
    // 来源段从第三个竖线之后整个取回（路径里可以有竖线），照 parseContainers 的逗号切法。
    // The sources segment is everything after the third pipe (paths may carry pipes), split on commas like parseContainers.
    const sources = parts.slice(3).join("|").split(",").filter(Boolean);
    if (!name.startsWith("sandcastle-") || name.startsWith("sandpipe-preview-") || name.startsWith("sandpipe-egress-")) continue;
    if (!sources.some((s) => mountInRepo(s, [...roots]))) continue;
    rows.push({ issue: issueOfSources(sources, roots), name, status, startedAt });
  }
  return { ok: true, rows };
}

/** podman ps 的 Health 字段：新版是对象（取 Status），旧版是字符串；空串或没有为 null（没配健康检查）。 / podman ps's Health field: an object in newer podman (take Status), a string in older; empty or absent is null (no health check configured). */
function healthOf(h: unknown): string | null {
  let raw: unknown = h;
  if (typeof h === "object" && h !== null) raw = (h as { Status?: unknown }).Status;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  return raw.trim();
}

/**
 * 纯函数：解析 `podman ps -a --filter label=sandpipe.repo=<hash> --format json` 的输出成共享服务组（照
 * services.ts 的 listServiceContainers，podman 对空结果打 `null` 按没有回 `[]`，名字认 `Names` 第一个字符串
 * 或 `Name` 字符串），多取 State / Status、Health。#1122 起三态：不是 JSON 回 bad "json"；数组到了但根不是
 * 数组、条目不是对象、名字取不出或 `Labels` 不是对象都按「形状不对」整块报（field 是第一个坏字段）——旧版
 * 遇坏行静默跳过，会把整块装成正常（fail-open）。行里保留 labels 给遗留判断（staleServiceContainers）用。
 * 判据（选项 A）：`sandpipe.repo` 正好是本仓库的 hash——过滤参数之外的复核，别的仓库的容器绝不出现；preview
 * （只有 `sandpipe.preview`）与 egress 代理容器再挡一道。健康认 Health：podman 新版是对象（取 Status），旧版
 * 是字符串；空串或没有为 null（没配健康检查）。文本保持原始，清洗在 collectInfraEnv 做。
 * Pure: parses the output of `podman ps -a --filter label=sandpipe.repo=<hash> --format json` into the shared-
 * service group (following services.ts's listServiceContainers; podman's literal `null` for an empty result
 * counts as none (`[]`), the name is the first string of `Names` or the `Name` string), additionally taking
 * State / Status and Health. Tri-state since #1122: output that isn't JSON answers bad "json"; with an array
 * arrived, a non-array root, a non-object item, an unreadable name or a non-object `Labels` all report the whole
 * block as a shape problem (field being the first bad one) — the old code silently skipped bad rows, which made
 * the block look normal (fail-open). Rows keep their labels for the leftover judgment (staleServiceContainers).
 * The rule (option A): `sandpipe.repo` exactly this repo's hash — a re-check beyond the filter argument, so
 * other repos' containers never appear; previews (only `sandpipe.preview`) and the egress proxy are guarded
 * against again. Health reads the Health field: newer podman sends an object (take Status), older a string;
 * empty or absent is null (no health check configured). The text stays raw; the cleaning happens in
 * collectInfraEnv.
 */
export function parseServiceRows(out: string, repoHash: string): PodmanParse<ServiceRowParsed> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return { ok: false, bad: "json" };
  }
  if (parsed === null) return { ok: true, rows: [] };
  if (!Array.isArray(parsed)) return { ok: false, bad: "shape", field: "array" };
  const rows: ServiceRowParsed[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) return { ok: false, bad: "shape", field: "Names" };
    const rec: Record<string, unknown> = item;
    const name = Array.isArray(rec.Names) ? rec.Names.find((n): n is string => typeof n === "string") : undefined;
    const final = name ?? (typeof rec.Name === "string" ? rec.Name : undefined);
    if (final === undefined) return { ok: false, bad: "shape", field: "Names" };
    if (final.startsWith("sandpipe-preview-") || final.startsWith("sandpipe-egress-")) continue;
    // Labels 必须是对象（旧版缺了当 {}——归属复核悄悄通过），取不出按形状不对整块报；名字对得上的容器只收
    // string 值。 / Labels must be an object (the old code treated a missing one as {} — silently passing the
    // ownership re-check); an unreadable one reports the whole block as a shape problem, and a matching
    // container keeps only its string values.
    if (typeof rec.Labels !== "object" || rec.Labels === null || Array.isArray(rec.Labels)) return { ok: false, bad: "shape", field: "Labels" };
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec.Labels as Record<string, unknown>)) {
      if (typeof v === "string") labels[k] = v;
    }
    // 复核归属 label：过滤参数是本仓库的，但返回项自己也得带上（桩测试 / 怪 podman 输出都挡住）。
    // The ownership label is re-checked: the filter argument is this repo's, but the item itself must carry it
    // too (stub tests and odd podman output are both blocked here).
    if (labels["sandpipe.repo"] !== repoHash) continue;
    let state = "";
    if (typeof rec.State === "string") state = rec.State;
    else if (typeof rec.Status === "string") state = rec.Status;
    rows.push({ name: final, status: state, health: healthOf(rec.Health), labels });
  }
  return { ok: true, rows };
}

/**
 * /api/infra 的数据：后端非 podman 只回后端名与在跑交付个数（running 是 runningDeliveries(root, redact) 的
 * 结果，本片不读容器名）；podman 后端两组并行列出（沙箱 ps -aq + inspect、服务 ps label，各 5 秒超时）加
 * 遗留 worktree，再按在跑议题集合给两边的行打遗留标记（#1122）。podman 的三种失败按原因分开（fail-visible，
 * 绝不显示成空列表）：执行器抛错 / 非零退出 / 超时 → 「podman 不可用：<错误>」；输出不是 JSON →
 * 「podman 输出不是 JSON」；字段形状不对 → 「podman 输出字段形状不对：<字段>」。真没有容器是合法的两组空
 * 数组。leaseValid 由调用方从 run.lock 租约算好传入（读不到 / 解析失败都按无效，fail-closed），now 可注入
 * （测试拨钟）。所有不可信文本按 sanitize → redact → clip 清洗（顺序固定，ADR 0020）。
 * The /api/infra data: a non-podman backend answers only the backend name and the running-delivery count
 * (running being runningDeliveries(root, redact)'s result; container names aren't read in this slice); a podman
 * backend lists both groups in parallel (the sandboxes' ps -aq + inspect, the services' label ps, each through
 * the caller's executor — the console wires podmanTimed, whose timeout kills the process) plus the leftover
 * worktrees, and marks rows on both sides leftover against the running-issue set (#1122). A container removed
 * between ps -aq and inspect only drops from the list (#1130); every other podman failure splits by reason
 * (fail-visible, never shown as an empty list): an
 * executor throw / non-zero exit / timeout → "podman unavailable: <error>"; output that isn't JSON → "the podman
 * output isn't JSON"; a wrong field shape → "the podman output's field shape is wrong: <field>". Genuinely no
 * containers is the legitimate empty-both-groups shape. leaseValid arrives computed by the caller from the
 * run.lock lease (unreadable / unparsable both count as invalid, fail-closed), now is injectable (tests dial the
 * clock). Every untrusted text is cleaned by sanitize → redact → clip (fixed order, ADR 0020).
 */
export async function collectInfraEnv(input: { root: string; backend: InfraBackend; podman?: Podman | undefined; running: RunningDelivery[]; redact: (s: string) => string; leaseValid: boolean; now?: number; waiting?: ReadonlySet<string> }): Promise<InfraEnv> {
  // 「在跑交付」个数不数等 CI 的交付（#1155 评审决定，waiting 由调用方用 ciWaitingOf 算好传入——控制器写的
  // slotState 照读，与顶栏 infra.busy 同口径）；遗留判断的在跑议题集合仍用全部 running——等 CI 的交付还活着，
  // 它的沙箱与 worktree 不是遗留。
  // / The running-delivery count leaves out the CI-waiting ones (#1155 review decision; waiting arrives computed by
  // the caller with ciWaitingOf — the controller-written slotState read verbatim, the same rule as the strip's
  // infra.busy); the leftover judgment's running-issue set still uses all of running — a CI-waiting delivery is
  // alive, so its sandbox and worktree aren't leftovers.
  const list = Array.isArray(input.running) ? input.running : [];
  const running = input.waiting === undefined ? list.length : list.filter((r) => !input.waiting?.has(r.delivery)).length;
  const issueSet = runningIssueSet(input.running);
  const now = input.now ?? Date.now();
  // 非 Podman：第一期只回后端名与在跑数，不调远端 API（#1114 决定）。 / Non-Podman: phase one answers only the backend name and the running count, never calling a remote API (#1114's decision).
  if (input.backend !== "podman") return { backend: input.backend, running };
  // 清洗固定顺序（ADR 0020）：先 sanitize 去控制 / 双向字符，再 redact 换秘密，最后按码点截短。
  // The fixed cleaning order (ADR 0020): sanitize strips control / bidi characters first, redact swaps secrets
  // second, the code-point clip comes last.
  const clean = (s: string, max: number): string => clipText(input.redact(sanitizeText(s)), max);
  if (typeof input.podman !== "function") {
    return { backend: input.backend, running, unknown: { reason: clean(t("podman 执行器没接上，读不了容器", "the podman executor isn't wired in; containers can't be read"), CLIP_REASON) } };
  }
  try {
    const roots = repoRoots(input.root);
    const repoHash = repoHash6(input.root);
    const ids = (await podmanWithTimeout(input.podman, ["ps", "-aq", "--filter", "name=^sandcastle-"])).trim();
    // 没有沙箱容器就不跑 inspect（ps 输出为空是「真没有」，不是「查不到」）。 / No inspect without sandbox containers (an empty ps output is "genuinely none", not "couldn't list").
    const [sandboxOut, serviceOut] = await Promise.all([
      ids === "" ? Promise.resolve("") : inspectSandboxes(input.podman, ids.split(/\s+/).filter(Boolean)),
      podmanWithTimeout(input.podman, ["ps", "-a", "--filter", `label=sandpipe.repo=${repoHash}`, "--format", "json"]),
    ]);
    const serviceParsed = parseServiceRows(serviceOut, repoHash);
    // 三态到失败的翻译（#1122）：bad "json" → 输出不是 JSON，bad "shape" → 带第一个坏字段。（bad 联合的
    // 甄别在 bad 上，field 只在 shape 分支存在，先按 bad 收窄再取。）
    // The tri-state-to-failure translation (#1122): bad "json" → the output isn't JSON, bad "shape" → with the
    // first bad field. (The bad union discriminates on bad, and field exists only on the shape branch, so
    // narrow on bad before reading it.)
    if (!serviceParsed.ok) throw serviceParsed.bad === "json" ? new PodmanOutputError("json", undefined) : new PodmanOutputError("shape", serviceParsed.field);
    const sandboxParsed = parseSandboxRows(sandboxOut, roots);
    if (!sandboxParsed.ok) throw sandboxParsed.bad === "json" ? new PodmanOutputError("json", undefined) : new PodmanOutputError("shape", sandboxParsed.field);
    // 遗留服务照 staleServiceContainers 的口径（ADR 0011：不能按「没有在跑交付」判）；self 传空串——控制台
    // 进程不是任何容器的属主，结果只取决于 expires 和租约。 / Leftover services follow staleServiceContainers's
    // rule (ADR 0011: "no running delivery" never judges them); self is "" — the console process owns no
    // container, so the verdict rides on expires and the lease alone.
    const staleNames = new Set(staleServiceContainers(serviceParsed.rows, { repoHash, self: "", now, leaseValid: input.leaseValid }).map((c) => c.name));
    const wt = staleWorktrees(input.root, issueSet);
    return {
      backend: "podman",
      running,
      // 遗留沙箱（选项 A）：推得出议题号、且不在在跑集合里才算；推不出的（prep、main-check 等）控制器还在
      // 用，绝不标。 / Leftover sandboxes (option A): only a derivable issue number missing from the running set
      // counts; the underivable ones (prep, main-check and the like) are still in use and never marked.
      sandboxes: sandboxParsed.rows.map((r) => ({ issue: r.issue, name: clean(r.name, CLIP_NAME), status: clean(r.status, CLIP_STATUS), startedAt: r.startedAt, stale: r.issue !== null && !issueSet.has(r.issue) })),
      services: serviceParsed.rows.map((r) => ({ name: clean(r.name, CLIP_NAME), status: clean(r.status, CLIP_STATUS), health: r.health === null ? null : clean(r.health, CLIP_STATUS), stale: staleNames.has(r.name) })),
      staleWorktrees: wt.numbers,
      ...(wt.error === null ? {} : { staleWorktreesError: clean(wt.error, CLIP_REASON) }),
    };
  } catch (e) {
    // 三种失败三种原因（#1122）：输出不合预期（PodmanOutputError）报 JSON / 形状，其余（执行器抛错、非零
    // 退出、超时）都归「podman 不可用」。原因来自外部命令，照旧过 clean。 / Three failures, three reasons
    // (#1122): unexpected output (PodmanOutputError) reports JSON / shape, everything else (executor throws,
    // non-zero exits, timeouts) falls under "podman unavailable". Reasons come from an external command and go
    // through clean as before.
    if (e instanceof PodmanOutputError) {
      const reason = e.bad === "json" ? t("podman 输出不是 JSON", "the podman output isn't JSON") : t(`podman 输出字段形状不对：${e.field ?? "?"}`, `the podman output's field shape is wrong: ${e.field ?? "?"}`);
      return { backend: "podman", running, unknown: { reason: clean(reason, CLIP_REASON) } };
    }
    const raw = e instanceof Error ? e.message : String(e);
    return { backend: "podman", running, unknown: { reason: clean(t(`podman 不可用：${raw}`, `podman unavailable: ${raw}`), CLIP_REASON) } };
  }
}
