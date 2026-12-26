// 控制台「运行环境」页（#1121，#1114 第一片）的「沙箱与服务」判断：沙箱后端识别 + 本仓库容器两组解析，
// 服务端纯函数算好，页面只画 DOM（ADR 0018：判断逻辑抽纯函数、编排不进 page.ts）。接口 GET /api/infra
// 只在打开 #/infra 时按需调用（不进每 2 秒的 SSE），服务端缓存 10 秒（server.ts）。沙箱后端五选一：
// Podman（默认沙箱）/ ECS（工厂带 ecs 标记，ecsInfoOf 的鸭子判断）/ Daytona（工厂带 reapOrphans 函数，
// ECS 也有所以先判 ECS）/ 自定义 / 未知——判断只读工厂自带的属性，绝不调 project.sandbox({})（造沙箱
// 是贵操作）。只有 Podman 后端才调 podman（异步 Podman 执行器 + 5 秒超时，绝不碰同步的 Run / trySh——
// 那会在 HTTP 处理里卡住整个服务和 SSE）；「本仓库」按 #1114 decided 评论的选项 A：沙箱看名字前缀
// `sandcastle-` + 挂载来源在本仓库下（照 lifecycle.ts 的孤儿判定），共享服务看 `sandpipe.repo` label
// （照 services.ts 的归属 label）；别的项目的容器绝不出现，preview（`sandpipe-preview-*`，只有
// `sandpipe.preview` label）与 egress 代理（`sandpipe-egress-*`，network.ts 的 egressNames）也不列。
// podman 调用失败整块按 unknown 报（带原因，fail-visible——不显示成空列表或正常样子）。容器名、状态、
// 健康与错误原因这类不可信文本一律 sanitize → redact → clip（ADR 0020）。本模块不产页面文案，文案走
// page.ts 的隐藏 span（INFRA）。
// The infra page's "sandboxes and services" judgment (#1121, the first slice of #1114): the sandbox backend
// detection plus parsing this repo's containers into two groups, computed server-side by pure functions while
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
// normal-looking display). Untrusted text — container names, statuses, health and error reasons — always goes
// sanitize → redact → clip (ADR 0020). This module emits no page copy; copy rides page.ts's hidden spans (INFRA).
import { ecsInfoOf } from "../sandbox/ecs.ts";
import { mountInRepo, repoRoots } from "../lifecycle.ts";
import { repoHash6, type Podman } from "../sandbox/services.ts";
import { clipText, sanitizeText } from "./redact.ts";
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

/** 沙箱容器一行：议题号（从挂载来源的 `sandcastle-issue-<n>` worktree 反推；推不出为 null，页面显示「非议题沙箱」）、容器名、状态（podman 的 State.Status）、启动时刻（ISO；读不到为 null，页面显示 —）。 / One sandbox row: the issue number (derived from a `sandcastle-issue-<n>` worktree among the mount sources; null when none derivable — the page shows "not an issue sandbox"), the container name, the status (podman's State.Status) and the start time (ISO; null when unreadable — the page shows —). */
export type SandboxRow = { issue: number | null; name: string; status: string; startedAt: string | null };

/** 共享服务容器一行：容器名、状态（podman ps 的 State）、健康（healthy / starting / unhealthy 等；没配健康检查为 null，页面显示「未配置健康检查」）。 / One shared-service row: the container name, the status (podman ps's State) and the health (healthy / starting / unhealthy and the like; null with no health check configured — the page shows that wording). */
export type ServiceRow = { name: string; status: string; health: string | null };

/** /api/infra 的返回：Podman 且 podman 可用带两组列表；podman 失败带 unknown.reason（fail-visible）；非 Podman（和读不到项目配置的 unknown）只回后端名与在跑交付个数——两组的显示由 #1114 的后续子议题接上。 / What /api/infra answers: both groups' lists when the backend is Podman and podman works; unknown.reason on a podman failure (fail-visible); a non-Podman backend (and unknown, when the project config is unreadable) answers only the backend name and the running-delivery count — displaying those is a later #1114 sub-issue. */
export type InfraEnv =
  | { backend: "podman"; running: number; sandboxes: SandboxRow[]; services: ServiceRow[] }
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
 * `sandcastle-*`（挂载来源都不在本仓库下）绝不出现。返回文本是原始的，清洗在 collectInfraEnv 做。
 * Pure: parses the output of `podman inspect --format '{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{range
 * .Mounts}}{{.Source}},{{end}}'` (one container per line) into the sandbox group. The rule follows lifecycle.ts's
 * orphan rule (option A): the name's `sandcastle-` prefix plus at least one mount source under this repo (roots
 * being repoRoots(root)'s result, the given path plus the realpath); `ps --filter name=^sandcastle-` can't
 * surface other names anyway, so the preview / egress guard here is defensive (stub tests feed inspect output
 * directly). Another repo's `sandcastle-*` (all mount sources outside this repo) never appears. The text comes
 * back raw; the cleaning happens in collectInfraEnv.
 */
export function parseSandboxRows(out: string, roots: readonly string[]): SandboxRow[] {
  const rows: SandboxRow[] = [];
  for (const line of out.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const parts = line.split("|");
    const name = (parts[0] ?? "").replace(/^\//, "");
    const status = (parts[1] ?? "").toLowerCase();
    const startedAt = startedAtIso(parts[2] ?? "");
    // 来源段从第三个竖线之后整个取回（路径里可以有竖线），照 parseContainers 的逗号切法。
    // The sources segment is everything after the third pipe (paths may carry pipes), split on commas like parseContainers.
    const sources = parts.slice(3).join("|").split(",").filter(Boolean);
    if (!name.startsWith("sandcastle-") || name.startsWith("sandpipe-preview-") || name.startsWith("sandpipe-egress-")) continue;
    if (!sources.some((s) => mountInRepo(s, [...roots]))) continue;
    rows.push({ issue: issueOfSources(sources, roots), name, status, startedAt });
  }
  return rows;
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
 * services.ts 的 listServiceContainers：ps 失败 / 不是数组回 null 区分「查不到」和「没有」，podman 对空结果打
 * `null` 按没有回 `[]`，名字认 `Names` 第一个字符串或 `Name` 字符串，`Labels` 只收 string 值），多取 State /
 * Status、Health。判据（选项 A）：`sandpipe.repo` 正好是本仓库的 hash——过滤参数之外的复核，别的仓库的容器
 * 绝不出现；preview（只有 `sandpipe.preview`）与 egress 代理容器再挡一道。健康认 Health：podman 新版是对象
 * （取 Status），旧版是字符串；空串或没有为 null（没配健康检查）。文本保持原始，清洗在 collectInfraEnv 做。
 * Pure: parses the output of `podman ps -a --filter label=sandpipe.repo=<hash> --format json` into the shared-
 * service group (following services.ts's listServiceContainers: a failed ps or a non-array returns null to tell
 * "couldn't list" from "none", podman's literal `null` for an empty result counts as none (`[]`), the name is the
 * first string of `Names` or the `Name` string, `Labels` keeps only string values), additionally taking State /
 * Status and Health. The rule (option A): `sandpipe.repo` exactly this repo's hash — a re-check beyond the filter
 * argument, so other repos' containers never appear; previews (only `sandpipe.preview`) and the egress proxy are
 * guarded against again. Health reads the Health field: newer podman sends an object (take Status), older a
 * string; empty or absent is null (no health check configured). The text stays raw; the cleaning happens in
 * collectInfraEnv.
 */
export function parseServiceRows(out: string, repoHash: string): ServiceRow[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  if (parsed === null) return [];
  if (!Array.isArray(parsed)) return null;
  const rows: ServiceRow[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const rec: Record<string, unknown> = item;
    const name = Array.isArray(rec.Names) ? rec.Names.find((n): n is string => typeof n === "string") : undefined;
    const final = name ?? (typeof rec.Name === "string" ? rec.Name : undefined);
    if (final === undefined) continue;
    if (final.startsWith("sandpipe-preview-") || final.startsWith("sandpipe-egress-")) continue;
    // 复核归属 label：过滤参数是本仓库的，但返回项自己也得带上（桩测试 / 怪 podman 输出都挡住）。
    // The ownership label is re-checked: the filter argument is this repo's, but the item itself must carry it
    // too (stub tests and odd podman output are both blocked here).
    const labels: Record<string, unknown> = typeof rec.Labels === "object" && rec.Labels !== null ? (rec.Labels as Record<string, unknown>) : {};
    if (labels["sandpipe.repo"] !== repoHash) continue;
    let state = "";
    if (typeof rec.State === "string") state = rec.State;
    else if (typeof rec.Status === "string") state = rec.Status;
    rows.push({ name: final, status: state, health: healthOf(rec.Health) });
  }
  return rows;
}

/**
 * /api/infra 的数据：后端非 podman 只回后端名与在跑交付个数（running 是 runningDeliveries(root, redact) 的
 * 结果，本片不读容器名）；podman 后端两组并行列出（沙箱 ps -aq + inspect、服务 ps label，各 5 秒超时），
 * 任一步失败整块 unknown 带原因（fail-visible，绝不显示成空列表）；真没有容器是合法的两组空数组。所有
 * 不可信文本按 sanitize → redact → clip 清洗（顺序固定，ADR 0020）。
 * The /api/infra data: a non-podman backend answers only the backend name and the running-delivery count
 * (running being runningDeliveries(root, redact)'s result; container names aren't read in this slice); a podman
 * backend lists both groups in parallel (the sandboxes' ps -aq + inspect, the services' label ps, each with the
 * 5-second timeout), and any failing step turns the whole block unknown with a reason (fail-visible, never shown
 * as an empty list); genuinely no containers is the legitimate empty-both-groups shape. Every untrusted text is
 * cleaned by sanitize → redact → clip (fixed order, ADR 0020).
 */
export async function collectInfraEnv(input: { root: string; backend: InfraBackend; podman?: Podman | undefined; running: RunningDelivery[]; redact: (s: string) => string }): Promise<InfraEnv> {
  const running = Array.isArray(input.running) ? input.running.length : 0;
  // 非 Podman：本片到此为止，两组的显示由 #1114 的后续子议题接上。 / Non-Podman: this slice ends here; displaying the groups is a later #1114 sub-issue.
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
      ids === "" ? Promise.resolve("") : podmanWithTimeout(input.podman, ["inspect", "--format", "{{.Name}}|{{.State.Status}}|{{.State.StartedAt}}|{{range .Mounts}}{{.Source}},{{end}}", ...ids.split(/\s+/).filter(Boolean)]),
      podmanWithTimeout(input.podman, ["ps", "-a", "--filter", `label=sandpipe.repo=${repoHash}`, "--format", "json"]),
    ]);
    const serviceRows = parseServiceRows(serviceOut, repoHash);
    if (serviceRows === null) throw new Error(t("podman ps 输出解析不了", "the podman ps output doesn't parse"));
    return {
      backend: "podman",
      running,
      sandboxes: parseSandboxRows(sandboxOut, roots).map((r) => ({ issue: r.issue, name: clean(r.name, CLIP_NAME), status: clean(r.status, CLIP_STATUS), startedAt: r.startedAt })),
      services: serviceRows.map((r) => ({ name: clean(r.name, CLIP_NAME), status: clean(r.status, CLIP_STATUS), health: r.health === null ? null : clean(r.health, CLIP_STATUS) })),
    };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return { backend: "podman", running, unknown: { reason: clean(reason, CLIP_REASON) } };
  }
}
