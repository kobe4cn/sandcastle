// gc 命令（S10e，#282：所有权 + 租约 + 回收策略，支持 --dry-run）：清理本工具拥有、无有效运行租约、满足回收
// 策略的本地资源，不调 forge、不改 GitHub 业务状态。计划（gcPlan）和执行（applyPlan）分开：dry-run 只打印计划，
// 真实运行先打印同一份计划再执行、不重新扫描，两边看到的候选完全一致。七类候选——容器（orphanContainers 的
// 所有权判断：名字前缀 + 挂载来源是本仓库）、服务容器（S07d、ADR 0011：按 sandpipe.repo / owner / expires
// label，staleServiceContainers 判定）、远端沙箱（#1256：只经沙箱工厂的 listOwned / reclaim 方法回收，gc 靠鸭子
// 类型认方法、不认具体是哪家 provider）、产物、日志、交付历史、请求文件；后四类都按 14 天（LOG_MAX_AGE_DAYS）
// 的 mtime 线，且从不清当前交付的东西。worktree 和 sandcastle/issue-N 分支不在范围（run 的 cleanupClosedIssues
// 管）；受保护的 src/sandbox/ 只读它的纯函数（ADR 0008）。读不出的一律按「没有」处理（ADR 0009）。
// The gc command (S10e, #282: ownership + lease + reclaim policy, with --dry-run): reclaims local resources this tool
// owns, that no valid run lease protects, and that are past the reclaim policy — never contacting the forge or touching
// GitHub business state. Planning (gcPlan) and execution (applyPlan) are separate: dry-run only prints the plan, a real
// run prints that same plan before executing it and never rescans, so both see exactly the same candidates. Seven
// candidate kinds — containers (orphanContainers' ownership test: the name prefix plus mount sources inside this repo),
// service containers (S07d, ADR 0011: by the sandpipe.repo / owner / expires labels, judged by staleServiceContainers),
// remote sandboxes (#1256: reclaimed only through the sandbox factory's listOwned / reclaim methods, which gc duck-reads
// without naming any provider), artifacts, logs, delivery history, request files; the last four all use the 14-day
// (LOG_MAX_AGE_DAYS) mtime line and never touch a current delivery's files. Worktrees and sandcastle/issue-N branches
// are out of scope (run's cleanupClosedIssues owns them); the protected src/sandbox/ contributes only pure functions
// here (ADR 0008). Anything unreadable counts as "none" (ADR 0009).
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { ARTIFACTS_DIR } from "./artifacts.ts";
import { DELIVERIES_DIR, listCurrentDeliveries, listDeliveryHistory, readDeliveryState, type DeliveryState } from "./delivery-state.ts";
import { listOrphanContainers, type Run } from "./lifecycle.ts";
import { LOG_MAX_AGE_DAYS } from "./log-rotate.ts";
import { CANCEL_REQUESTS_DIR, summarize } from "./ops.ts";
import { configDir, loadProject } from "./profile.ts";
import { redactKnown } from "./redact.ts";
import { repoLabel } from "./sandbox/daytona.ts";
import { listServiceContainers, repoHash6, staleServiceContainers } from "./sandbox/services.ts";
import { trySh } from "./shell.ts";
import { t } from "./term.ts";
import type { LeaseDeps } from "./lease.ts";

/** 日志目录（与 events / deliveries / requests 同级）。 / The logs directory (holding events / deliveries / requests too). */
const LOGS_DIR = ".sandcastle/logs";
const DAY_MS = 24 * 60 * 60 * 1000;

/** 一条回收候选：类别、目标（容器名、远端任务 id 或相对仓库根的路径）、原因。 / One reclaim candidate: its kind, target (a container name, a remote task id, or a repo-root-relative path), and reason. */
export type GcCandidate = {
  kind: "container" | "service" | "remote" | "artifact" | "log" | "history" | "request";
  target: string;
  reason: string;
};

/** gcPlan 里三类候选共用的一次项目配置读取：customSandbox 之外带上沙箱工厂（远端候选鸭子读它的回收方法）。 / The one project-config read shared by three candidate kinds in gcPlan: beyond customSandbox it carries the sandbox factory (whose reclaim methods the remote candidates duck-read). */
type LoadedProject = { customSandbox: boolean; sandbox?: unknown };

/** gc 的注入：now 固定时间线、lease / hostname 照 LeaseDeps 判租约、run 覆盖 podman、loadProject 覆盖项目配置读取。 / gc's injections: now pins the timeline, lease / hostname judge the lease as LeaseDeps does, run overrides podman, loadProject the project-config read. */
export type GcDeps = {
  now?: number;
  lease?: LeaseDeps;
  hostname?: string;
  run?: Run;
  loadProject?: () => Promise<LoadedProject>;
};

/**
 * 远端沙箱回收口（#1256）：gc 和后续接入方鸭子类型认这两个方法，不认具体是哪家 provider。listOwned 列本仓库的
 * 任务（id 交给 reclaim），reclaim 停掉并清理一个候选、返回值表示删没删掉。
 * The remote-sandbox reclaim port (#1256): gc and later integrators duck-read these two methods without naming any
 * provider. listOwned lists this repo's tasks (ids handed to reclaim); reclaim stops and cleans up one candidate,
 * returning whether it went.
 */
export type RemoteReclaimer = {
  listOwned(): Promise<{ id: string; labels: Record<string, string> }[]>;
  reclaim(id: string): Promise<boolean>;
};

/**
 * 鸭子判断：工厂对象上同时带 listOwned / reclaim 两个方法才算远端可回收（用户自定义沙箱没有，远端类静默不出候选）。
 * The duck test: a factory qualifies as remotely reclaimable only when it carries both listOwned and reclaim (a
 * user-supplied sandbox has neither — the remote kind stays silent with no candidates).
 */
export function remoteReclaimerOf(f: unknown): RemoteReclaimer | undefined {
  // 工厂本身是函数（带挂上去的自有属性），不是 plain object。 / The factory itself is a function (own properties hung on it), not a plain object.
  if (f === null || (typeof f !== "object" && typeof f !== "function")) return undefined;
  const x = f as { listOwned?: unknown; reclaim?: unknown };
  if (typeof x.listOwned !== "function" || typeof x.reclaim !== "function") return undefined;
  const listOwned = x.listOwned as () => Promise<{ id: string; labels: Record<string, string> }[]>;
  const reclaim = x.reclaim as (id: string) => Promise<boolean>;
  return { listOwned: () => listOwned.call(f), reclaim: (id: string) => reclaim.call(f, id) };
}

/** 跳过远端沙箱的一行提示，原因先过 redactKnown 脱敏。 / The one skip line for remote sandboxes, the reason through redactKnown first. */
const skipRemote = (why: string): void =>
  console.log(t(`  ⚠ 跳过远端沙箱：${redactKnown(why)}`, `  ⚠ Skipping remote sandboxes: ${redactKnown(why)}`));

/** 一层目录名，目录不在（或读不了）返回空数组。 / First-level names of a directory; an empty array when it's missing (or unreadable). */
function listNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** stat 取不到（文件没了、没权限）返回 null。 / null when stat fails (the file vanished, no permission). */
function statOrNull(path: string): { isFile(): boolean; isDirectory(): boolean; mtimeMs: number } | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/**
 * 容器候选：项目配置读得到且不是自定义沙箱时，用 `listOrphanContainers` 认本仓库的 sandcastle 容器——
 * 无有效租约全收（都算孤儿），有有效租约只收已退出的（运行中的可能是控制进程正在用的沙箱）。
 * 配置读不到（project 是 undefined）、自定义沙箱或 podman 列不出容器时打印一行「跳过容器」并返回空（gc 不因此失败）。
 * Container candidates: when the project config reads and isn't a custom sandbox, `listOrphanContainers` picks this
 * repo's sandcastle containers — with no valid lease all of them count as orphans, with a valid one only the exited
 * (running ones may be the control process's live sandboxes). An unreadable config (project undefined), a custom
 * sandbox, or podman being unable to list containers prints one "skipping containers" line and yields none (gc never
 * fails for this).
 */
async function containerCandidates(root: string, valid: boolean, project: LoadedProject | undefined, deps: GcDeps): Promise<GcCandidate[]> {
  if (project === undefined) {
    console.log(t("  ⚠ 跳过容器：读不到项目配置。", "  ⚠ Skipping containers: the project config couldn't be read."));
    return [];
  }
  if (project.customSandbox) {
    console.log(t("  ⚠ 跳过容器：项目配置了自定义沙箱，容器不由本工具管。", "  ⚠ Skipping containers: the project configures its own sandbox; its containers aren't this tool's."));
    return [];
  }
  const names = listOrphanContainers(root, valid, deps.run ?? trySh);
  if (names === null) {
    console.log(t("  ⚠ 跳过容器：podman 列不出容器。", "  ⚠ Skipping containers: podman can't list containers."));
    return [];
  }
  const reason = valid ? t("有效租约下已退出", "exited under a valid lease") : t("无有效租约", "no valid lease");
  return names.map((name) => ({ kind: "container" as const, target: name, reason }));
}

/**
 * 服务容器候选（S07d、#317、ADR 0011）：本仓库的共享服务容器里已过 `sandpipe.expires`、或 owner 不是当前进程且
 * 本仓库没有有效租约的（staleServiceContainers 判定；有有效租约时别的 owner 的不列——删不得）。配置读不到、自定义
 * 沙箱或 podman 列不出时和容器一类一样打一行跳过（gc 不因此失败）；别的仓库的 label 对不上，天然不进计划。
 * Service-container candidates (S07d, #317, ADR 0011): among this repo's shared service containers, those past their
 * `sandpipe.expires` or owned by someone else while the repo has no valid lease (judged by staleServiceContainers;
 * under a valid lease another owner's aren't listed — not ours to remove). An unreadable config (project undefined),
 * a custom sandbox or podman failing to list prints one skip line, as with containers (gc never fails for this);
 * another repo's labels never match, so they stay out of the plan on their own.
 */
async function serviceCandidates(root: string, valid: boolean, now: number, project: LoadedProject | undefined, deps: GcDeps): Promise<GcCandidate[]> {
  if (project === undefined) {
    console.log(t("  ⚠ 跳过服务容器：读不到项目配置。", "  ⚠ Skipping service containers: the project config couldn't be read."));
    return [];
  }
  if (project.customSandbox) {
    console.log(t("  ⚠ 跳过服务容器：项目配置了自定义沙箱，容器不由本工具管。", "  ⚠ Skipping service containers: the project configures its own sandbox; its containers aren't this tool's."));
    return [];
  }
  const listed = listServiceContainers(deps.run ?? trySh, root);
  if (listed === null) {
    console.log(t("  ⚠ 跳过服务容器：podman 列不出容器。", "  ⚠ Skipping service containers: podman can't list containers."));
    return [];
  }
  const stale = staleServiceContainers(listed, {
    repoHash: repoHash6(root),
    self: `${process.pid}@${deps.hostname ?? hostname()}`,
    now,
    leaseValid: valid,
  });
  return stale.map((c) => {
    const expires = Date.parse(c.labels["sandpipe.expires"] ?? "");
    return {
      kind: "service" as const,
      target: c.name,
      reason: !Number.isNaN(expires) && expires <= now ? t("已过 sandpipe.expires", "past sandpipe.expires") : t("无有效租约", "no valid lease"),
    };
  });
}

/**
 * 交付是否真的结束、远端沙箱可以回收：phase 是 ended 且 phaseResult 不是 interrupted。interrupted 是 #1159 启动收尾
 * 标的可恢复中断、不是交付结束——带 merging 标签的议题重启后由 resumeMerging / resumeLand 接着做，rebase / gate 还会
 * 在沙箱里跑，直到 endDeliveryMark 经 endedLocal 补写最终结果；这期间按结束回收会停掉在用的任务。读不到（null）按没结束（fail-closed）。
 * Whether a delivery has really finished so its remote sandbox may be reclaimed: phase is ended and phaseResult isn't
 * interrupted. interrupted is #1159's recoverable startup mark, not the end of a delivery — a ticket with the merging
 * label is picked up again by resumeMerging / resumeLand after a restart, and rebase / gate still run in the sandbox
 * until endDeliveryMark patches in the final result through endedLocal; reclaiming in that window would stop a task in
 * use. Unreadable (null) counts as not finished (fail-closed).
 */
function deliveryFinished(state: DeliveryState | null): boolean {
  return state?.phase === "ended" && state.phaseResult !== "interrupted";
}

/**
 * 远端沙箱候选（#1256）：沙箱工厂带 listOwned / reclaim（remoteReclaimerOf 鸭子判断；用户自定义沙箱没有这两个方法，
 * 静默不出候选）时列本仓库的远端任务，只收三条件都满足的——sandpipe.repo 是本仓库（repoLabel，listOwned 也按它
 * 筛，这里再核一遍）、带 sandpipe.issue 标签、本地交付状态已 ended 且 phaseResult 不是 interrupted（deliveryFinished：
 * interrupted 是可恢复的中断，恢复合并还会用沙箱；ADR 0009：读不出按「没有」，不删）。
 * 配置读不到（project 是 undefined）或 listOwned 抛错只打一行跳过（原因经 redactKnown 脱敏），gc 不因此失败。
 * Remote-sandbox candidates (#1256): when the sandbox factory carries listOwned / reclaim (duck-tested by
 * remoteReclaimerOf; a user-supplied sandbox has neither and stays silent with no candidates), this repo's remote tasks
 * are listed and only the ones meeting all three conditions become candidates — sandpipe.repo is this repo (repoLabel,
 * which listOwned also filters by and which is re-checked here), the sandpipe.issue label is present, and the local
 * delivery state has ended with a phaseResult other than interrupted (deliveryFinished: interrupted is a recoverable
 * stop and the resumed merge still uses the sandbox; ADR 0009: unreadable counts as "none", never removed). An unreadable config (project
 * undefined) or a throwing listOwned prints one skip line (the reason through redactKnown); gc never fails for this.
 */
async function remoteCandidates(root: string, project: LoadedProject | undefined): Promise<GcCandidate[]> {
  if (project === undefined) {
    skipRemote(t("读不到项目配置", "the project config couldn't be read"));
    return [];
  }
  const reclaimer = remoteReclaimerOf(project.sandbox);
  if (reclaimer === undefined) return [];
  let owned: { id: string; labels: Record<string, string> }[];
  try {
    owned = await reclaimer.listOwned();
  } catch (e) {
    skipRemote(String(e).split("\n")[0]);
    return [];
  }
  const repo = repoLabel(root);
  const out: GcCandidate[] = [];
  for (const item of owned) {
    // 工厂返回的条目形状不对的不当候选（fail-closed）。 / Ill-shaped entries coming back from the factory are never candidates (fail-closed).
    const labels = item?.labels;
    const issue = labels?.["sandpipe.issue"];
    if (typeof item?.id !== "string" || typeof issue !== "string") continue;
    if (labels["sandpipe.repo"] !== repo) continue;
    if (!deliveryFinished(readDeliveryState(root, issue))) continue;
    out.push({ kind: "remote", target: item.id, reason: t("交付已结束", "delivery ended") });
  }
  return out;
}

/**
 * 产物候选（不走 prune()：它不认当前交付，会删掉过期但仍是当前交付的产物，议题目录里只剩普通文件时还会把整个议题目录
 * 递归删掉）：`artifacts/<议题>/<交付>` 目录 mtime 超过 14 天、且不是该议题当前交付的，一条候选；议题目录本身不删。
 * Artifact candidates (not prune(): it ignores the current delivery, would remove an over-aged current delivery's
 * artifacts, and recursively deletes a whole ticket directory holding only plain files): an `artifacts/<issue>/<delivery>`
 * directory past 14 days by mtime that isn't that ticket's current delivery is one candidate; issue directories stay.
 */
function artifactCandidates(root: string, cutoff: number): GcCandidate[] {
  const base = join(root, ARTIFACTS_DIR);
  const current = new Map(listCurrentDeliveries(root).map((s) => [s.issue, s.delivery]));
  const reason = t(`超过 ${LOG_MAX_AGE_DAYS} 天且不是该议题的当前交付`, `older than ${LOG_MAX_AGE_DAYS} days and not the ticket's current delivery`);
  const out: GcCandidate[] = [];
  for (const issue of listNames(base)) {
    for (const delivery of listNames(join(base, issue))) {
      const st = statOrNull(join(base, issue, delivery));
      if (st === null || !st.isDirectory() || st.mtimeMs >= cutoff) continue;
      if (current.get(issue) === delivery) continue;
      out.push({ kind: "artifact", target: `${ARTIFACTS_DIR}/${issue}/${delivery}`, reason });
    }
  }
  return out;
}

/**
 * 日志候选（不走 pruneLogs：它会轮转改名 errors.log，dry-run 列的和真跑删的对不上；也不轮转）：`.sandcastle/logs/`
 * 第一层的普通文件，名字以 `.log` 结尾或等于 `errors.log.1`、mtime 超过 14 天——与 pruneLogs 第 1 步同一条规则；
 * `usage.jsonl`、`*.json`、`run.lock`、子目录（deliveries / requests / reports）都不碰。
 * Log candidates (not pruneLogs: it rotates errors.log under a new name, so dry-run's list wouldn't match what a real
 * run removes; rotating is out of scope too): first-level regular files under `.sandcastle/logs/` named `*.log` or
 * exactly `errors.log.1` and past 14 days by mtime — the same rule as pruneLogs's step 1; `usage.jsonl`, `*.json`,
 * `run.lock` and the subdirectories (deliveries / requests / reports) are untouched.
 */
function logCandidates(root: string, cutoff: number): GcCandidate[] {
  const reason = t(`超过 ${LOG_MAX_AGE_DAYS} 天`, `older than ${LOG_MAX_AGE_DAYS} days`);
  const out: GcCandidate[] = [];
  for (const name of listNames(join(root, LOGS_DIR))) {
    if (name !== "errors.log.1" && !name.endsWith(".log")) continue;
    const st = statOrNull(join(root, LOGS_DIR, name));
    if (st === null || !st.isFile() || st.mtimeMs >= cutoff) continue;
    out.push({ kind: "log", target: `${LOGS_DIR}/${name}`, reason });
  }
  return out;
}

/**
 * 交付历史候选：`deliveries/<议题>/*.json`（跳过 `.tmp-` 残留）mtime 超过 14 天、且文件里记的交付不是该议题当前
 * 交付的，一条候选；读不出 JSON 的只按 mtime 判断（坏文件是观测数据）。`deliveries/<议题>.json`（当前状态）永远不碰。
 * Delivery-history candidates: a `deliveries/<issue>/*.json` file (`.tmp-` leftovers skipped) past 14 days by mtime
 * whose recorded delivery isn't that ticket's current one; an unreadable JSON is judged by mtime alone (history is
 * observational data). `deliveries/<issue>.json` (the current state) is never touched.
 */
function historyCandidates(root: string, cutoff: number): GcCandidate[] {
  const base = join(root, DELIVERIES_DIR);
  const reason = t(`超过 ${LOG_MAX_AGE_DAYS} 天且不是该议题的当前交付`, `older than ${LOG_MAX_AGE_DAYS} days and not the ticket's current delivery`);
  const out: GcCandidate[] = [];
  for (const issue of listNames(base)) {
    const dir = join(base, issue);
    if (statOrNull(dir)?.isDirectory() !== true) continue;
    const current = readDeliveryState(root, issue)?.delivery;
    for (const f of listNames(dir)) {
      if (!f.endsWith(".json") || f.includes(".tmp-")) continue;
      const file = join(dir, f);
      const st = statOrNull(file);
      if (st === null || !st.isFile() || st.mtimeMs >= cutoff) continue;
      let delivery: string | undefined;
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
        delivery = typeof parsed === "object" && parsed !== null && typeof (parsed as Record<string, unknown>).delivery === "string"
          ? (parsed as Record<string, unknown>).delivery as string
          : undefined;
      } catch {
        // 坏 JSON：读不出交付，只按 mtime 判断。 / Broken JSON: no delivery to compare, mtime decides alone.
      }
      if (delivery !== undefined && delivery === current) continue;
      out.push({ kind: "history", target: `${DELIVERIES_DIR}/${issue}/${f}`, reason });
    }
  }
  return out;
}

/**
 * 请求文件候选（#280 的 `logs/requests/`，文件名 `<种类>-<交付 ID>`）：mtime 超过 14 天；或对应交付在尝试历史里
 * 找得到、而它所属议题的当前状态已 `ended` 或当前交付已不是它（被新交付取代）——取消请求已经消费完了，留着只会让
 * cancel 一直回「已经取消」。找不到交付的只按 mtime。目录不存在就没有候选。
 * Request-file candidates (#280's `logs/requests/`, files named `<kind>-<delivery id>`): past 14 days by mtime; or the
 * delivery turns up in the attempt history while its ticket's current state has `ended` or moved on to another delivery
 * (superseded) — the cancel request is already consumed, and keeping it would keep cancel answering "already
 * cancelled". An unknown delivery is judged by mtime alone. A missing directory simply has no candidates.
 */
function requestCandidates(root: string, cutoff: number): GcCandidate[] {
  const dir = join(root, CANCEL_REQUESTS_DIR);
  const names = listNames(dir);
  if (names.length === 0) return [];
  const history = listDeliveryHistory(root);
  const out: GcCandidate[] = [];
  for (const name of names) {
    const st = statOrNull(join(dir, name));
    if (st === null || !st.isFile()) continue;
    const old = st.mtimeMs < cutoff;
    // 第一个 - 之前是种类（如 cancel），之后整个是交付 ID（交付 ID 自己也带 -）。
    // Before the first - is the kind (e.g. cancel); everything after it is the delivery id (which carries its own -).
    const dash = name.indexOf("-");
    const id = dash === -1 ? "" : name.slice(dash + 1);
    const state = history.find((s) => s.delivery === id);
    const current = state === undefined ? null : readDeliveryState(root, state.issue);
    const done = state !== undefined && current !== null && (current.phase === "ended" || current.delivery !== id);
    if (!old && !done) continue;
    out.push({
      kind: "request",
      target: `${CANCEL_REQUESTS_DIR}/${name}`,
      reason: old ? t(`超过 ${LOG_MAX_AGE_DAYS} 天`, `older than ${LOG_MAX_AGE_DAYS} days`) : t("对应交付已结束或被新交付取代", "its delivery has ended or was superseded by a newer one"),
    });
  }
  return out;
}

/**
 * 出一次回收计划（纯读，容器以外不执行任何命令）：先按 `summarize` 的租约判断有没有有效的控制进程——有，就只回收
 * 和它不冲突的部分（已退出的本仓库容器、已过期的服务容器、过期日志 / 产物 / 历史 / 请求）；没有（读不出 / 无锁 /
 * pid 已死），本仓库容器全算孤儿，别的 owner 的服务容器也进计划。host 不是本机的租约 `leaseValid` 本来就返回有效。
 * 整次只用一个 `now`。
 * Build one reclaim plan (pure reads; no command runs outside the container part): the lease comes first via
 * `summarize` — a valid control process limits reclaiming to what can't conflict with it (this repo's exited
 * containers, expired service containers, over-aged logs / artifacts / history / requests); without one (unreadable /
 * no lock / a dead pid) all of this repo's containers count as orphans and other owners' service containers join the
 * plan. A lease on another host is already valid per `leaseValid`. One `now` for the whole call.
 */
export async function gcPlan(root: string, deps: GcDeps = {}): Promise<GcCandidate[]> {
  const now = deps.now ?? Date.now();
  const cutoff = now - LOG_MAX_AGE_DAYS * DAY_MS;
  const valid = summarize(root, { lease: deps.lease, hostname: deps.hostname }).lease.valid;
  // 项目配置只读一次，容器 / 服务容器 / 远端沙箱三类共用（loadProject 会执行用户配置、拿凭据）；读不到是
  // undefined，各类自己打跳过行。
  // The project config reads once, shared by containers / service containers / remote sandboxes (loadProject runs
  // user config and takes credentials); unreadable it stays undefined and each kind prints its own skip line.
  let project: LoadedProject | undefined;
  try {
    project = await (deps.loadProject ?? (() => loadProject(configDir(root))))();
  } catch {
    project = undefined;
  }
  return [
    ...(await containerCandidates(root, valid, project, deps)),
    ...(await serviceCandidates(root, valid, now, project, deps)),
    ...(await remoteCandidates(root, project)),
    ...artifactCandidates(root, cutoff),
    ...logCandidates(root, cutoff),
    ...historyCandidates(root, cutoff),
    ...requestCandidates(root, cutoff),
  ];
}

/**
 * 按计划删（不重新扫描，保证和 dry-run 看到的一致），返回真删掉的 target：容器和服务容器走 `podman rm -f -v`
 * （连匿名卷一起删，失败不算删掉），远端沙箱（#1256）走工厂的 reclaim——false 或抛错都算没删掉、不中断其余候选；
 * 文件 / 目录用 `rmSync(recursive, force)`——并发的主循环先删掉了也不抛。
 * Remove per the plan (no rescan, matching exactly what dry-run listed), returning the targets actually removed:
 * containers and service containers go through `podman rm -f -v` (anonymous volumes go too; a failure doesn't count as
 * removed), remote sandboxes (#1256) through the factory's reclaim — false or a throw both count as not removed and
 * never interrupt the other candidates; files / directories through `rmSync(recursive, force)` — silently surviving
 * the case where a concurrent main loop removed them first.
 */
export async function applyPlan(root: string, plan: GcCandidate[], deps: GcDeps = {}): Promise<string[]> {
  const removed: string[] = [];
  // 远端候选出现时项目配置才再读一次（gcPlan 出计划时已读过；loadProject 会执行用户配置）；读不到或工厂没有回收
  // 方法时，远端候选全算没删掉。
  // With remote candidates present the project config reads once more (gcPlan already read it for the plan;
  // loadProject runs user config); unreadable, or a factory without the reclaim methods, every remote candidate counts
  // as not removed.
  let reclaimer: RemoteReclaimer | undefined;
  let resolved = false;
  const resolveReclaimer = async (): Promise<RemoteReclaimer | undefined> => {
    if (resolved) return reclaimer;
    resolved = true;
    try {
      const project = await (deps.loadProject ?? (() => loadProject(configDir(root))))();
      reclaimer = remoteReclaimerOf(project.sandbox);
    } catch {
      reclaimer = undefined;
    }
    return reclaimer;
  };
  for (const c of plan) {
    if (c.kind === "container" || c.kind === "service") {
      if ((deps.run ?? trySh)("podman", ["rm", "-f", "-v", c.target], 60_000).ok) removed.push(c.target);
      continue;
    }
    if (c.kind === "remote") {
      let gone = false;
      try {
        // reclaim 异步返回真删掉了才算；false 或抛错都算没删掉，其余候选照常。
        // Only an async true counts as reclaimed; false or a throw both count as not removed, the other candidates go on.
        gone = (await resolveReclaimer().then((r) => r?.reclaim(c.target))) === true;
      } catch {
        gone = false;
      }
      if (gone) removed.push(c.target);
      continue;
    }
    rmSync(join(root, c.target), { recursive: true, force: true });
    removed.push(c.target);
  }
  return removed;
}

/** 候选类别在输出里的说法，中英各一份。 / How each candidate kind is labelled in the output, one set per language. */
const KIND_LABELS: Record<GcCandidate["kind"], [string, string]> = {
  container: ["容器", "container"],
  service: ["服务容器", "service container"],
  remote: ["远端沙箱", "remote sandbox"],
  artifact: ["产物", "artifact"],
  log: ["日志", "log"],
  history: ["交付历史", "delivery history"],
  request: ["请求文件", "request file"],
};

/**
 * `sandpipe gc [--dry-run]`：dry-run 只打印计划（类别 / 目标 / 原因），不删不写任何文件；真实运行先打印同一份
 * 计划、再 `applyPlan` 一次删完。不连 forge、不改 GitHub 业务状态。
 * `sandpipe gc [--dry-run]`: dry-run only prints the plan (kind / target / reason), removing and writing nothing; a
 * real run prints that same plan first, then removes it all with one `applyPlan`. No forge, no GitHub business state.
 */
export async function gc(args: readonly string[], root = process.cwd(), deps: GcDeps = {}): Promise<void> {
  const dry = args.includes("--dry-run");
  const plan = await gcPlan(root, deps);
  if (plan.length === 0) {
    console.log(
      t(
        "没有可回收的资源（gc 只清本工具拥有的过期本地资源；worktree 和分支由 run 在议题关闭后清理）。",
        "Nothing to reclaim (gc only reclaims this tool's stale local resources; worktrees and branches are cleaned by run once tickets close).",
      ),
    );
    return;
  }
  console.log(
    dry
      ? t("gc 候选（--dry-run，不删任何东西；类别 / 目标 / 原因）：", "gc candidates (--dry-run, nothing removed; kind / target / reason):")
      : t("gc 计划（类别 / 目标 / 原因）：", "gc plan (kind / target / reason):"),
  );
  for (const c of plan) console.log(`  ${t(...KIND_LABELS[c.kind])}  ${c.target}  ${c.reason}`);
  if (dry) return;
  const removed = await applyPlan(root, plan, deps);
  for (const missed of plan.filter((c) => !removed.includes(c.target))) console.warn(`  ⚠ ${t("没删掉", "couldn't remove")}: ${missed.target}`);
  console.log(t(`已清理 ${removed.length}/${plan.length} 项。`, `Reclaimed ${removed.length} of ${plan.length}.`));
}
