// 运维命令（S10b，#279 的只读 status / runs / inspect、S10c，#280 的 cancel，ADR 0009「本地状态可丢、forge 为准」）。
// status 从 #396 起是全局视图：租约标本机 / 其他机器，collectMetrics 的在跑 / 排队（取自控制进程写的指标快照）/
// 24 小时合并 / stuck / 失败分布 / 平均耗时 / 当天 token；`--json` 把这些收成一个 JSON 对象输出（缺的值写 null）。
// Ops commands (the read-only status / runs / inspect of S10b #279, and cancel from S10c #280, ADR 0009 "local state
// may be lost, the forge wins"). As of #396 status is a global view: the lease marked this or another machine, and
// collectMetrics' running / queued (taken from the control process's metrics snapshot) / 24-hour merges / stuck /
// failure distribution / average duration / today's tokens; `--json` folds it all into one JSON object (missing
// values written as null).
// 都不连 forge；项目配置只有 inspect 碰——尽力读 artifacts.s3，本地目录或清单缺失时先从 S3 镜像补下载（软依赖，
// 读不到配置就跳过，#328），其余只碰本地文件：run.lock 租约（#278 的 readLease / leaseValid）、
// `.sandcastle/logs/deliveries/` 的当前状态与尝试历史、`.sandcastle/logs/events.jsonl` 的失败事件、产物清单
// （readManifest / verifyManifest，只读不 prune）。读不回的（文件缺失、JSON 损坏、字段不全）一律按「没有」，
// 不抛、不打印堆栈——本地视角，业务进度以议题上的标记为准。`summarize` 是给测试用的纯汇总：返回结构化结果，
// 命令只做格式化；产物清单校验（要逐文件算 sha256）单独放在 `artifactChecks`，status / runs 不为它买单。
// cancel 是停在跑的尝试：只有「该发请求」这一种结果写一个取消请求文件（`CANCEL_REQUESTS_DIR`，交给控制进程的
// 扫描定时器消费），其余结果一律不写、只提示——幂等，重复取消无害（#213 的决定）。retry / resume（S10d，#281）同走
// 请求文件：先在本地验证，通过才写 `retry-` / `resume-<交付 ID>`，由控制进程在调度前消费，同样不写 forge、不改标签。
// Ops commands (the read-only status / runs / inspect of S10b #279, and cancel from S10c #280, ADR 0009 "local state
// may be lost, the forge wins"). None contacts the forge; only inspect touches the project config — a best-effort
// artifacts.s3 read that backfills artifacts from the S3 mirror when missing locally (a soft dependency, skipped when
// the config is unreadable, #328); the rest is local files only: the run.lock
// lease (#278's readLease / leaseValid), the current states and attempt history under `.sandcastle/logs/deliveries/`,
// the failure events in `.sandcastle/logs/events.jsonl`, and artifact manifests (readManifest / verifyManifest,
// read-only, never prune). Anything unreadable (a missing file, broken JSON, incomplete fields) counts as "none" — no
// throw, no stack trace: a local view, where business progress is what the marks on the tickets say. `summarize` is the
// pure summary for tests: it returns a structured result the commands only format; manifest verification (a sha256 per
// file) lives separately in `artifactChecks` so status / runs don't pay for it. cancel is the one that writes: only the
// "should request" outcome writes one cancel-request file (`CANCEL_REQUESTS_DIR`, for the control process's scan timer
// to consume); every other outcome writes nothing and only notes — idempotent, repeated cancels are harmless (decided
// in #213).
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { s3Mirror } from "./artifact-mirror.ts";
import { checkReasonText, localArtifactStore, manifestSignature, verifyManifest, type ManifestCheck } from "./artifacts.ts";
import { CRASH_POINTS, listCurrentDeliveries, listDeliveryHistory, readDeliveryState, writeJsonAtomic, type DeliveryState } from "./delivery-state.ts";
import type { Runner } from "./doctor.ts";
import { classText, type FailureClass, type FailureEvent, EXTERNAL_QUOTA_REASON, reasonText, readEvents } from "./events.ts";
import { duration } from "./gate-progress.ts";
import { leaseValid, readLease, sameMachine, type Lease, type LeaseDeps } from "./lease.ts";
import { runLockPath } from "./lifecycle.ts";
import { clockHHMM } from "./alerts.ts";
import { collectMetrics, readMetricsSnapshot, type Metrics } from "./metrics.ts";
import type { S3Config } from "./profile.ts";
import type { NotifyTarget } from "./notify-targets.ts";
import { t } from "./term.ts";

/** summarize 的注入：hostname 覆盖本机名（readLease 和 leaseValid 都用它），machineId 覆盖本机标识（#483 的同机判断用），lease 覆盖租约探测（照 LeaseDeps），now 覆盖当前时刻（指标的 24 小时窗口和当天 token）。 / summarize's injections: hostname overrides this machine's name (both readLease and leaseValid see it), machineId the local machine identity (for #483's same-machine check), lease the lease probes (as LeaseDeps), now the clock (the metrics' 24-hour window and today's tokens). */
export type OpsDeps = { lease?: LeaseDeps; machineId?: () => string | undefined; hostname?: string; now?: () => Date };

/**
 * 尽力读到的项目配置的形状：inspect 只要 artifacts.s3，report（#1043）还要 notify 的目标键（notifyEnvKeys）。
 * 只声明用到的字段——测试注入的桩可以只给其中一部分。
 * The shape of the best-effort project read: inspect only wants artifacts.s3, report (#1043) also wants notify's
 * target keys (notifyEnvKeys). Only the used fields are declared — test-injected stubs may carry just part of it.
 */
export type SoftProject = { artifacts?: { s3?: S3Config }; notify?: { env: string; targets: NotifyTarget[] } };

/**
 * inspect 的注入：loadProject 覆盖项目配置的读取（测试注入抛错版，避免读到本仓库的真实配置），run 覆盖 aws 命令
 * （s3Mirror 的 Runner）。
 * inspect's injections: loadProject overrides the project-config read (tests inject a throwing one so this repo's real
 * config is never read), run the aws command (s3Mirror's Runner).
 */
export type InspectDeps = { loadProject?: () => Promise<SoftProject>; run?: Runner } & OpsDeps;

/** 历史里一次尝试的一行：状态、属于这次尝试的失败事件、最后一条的类别。 / One attempt row of the history: the state, the failure events of this attempt, and the last one's class. */
export type AttemptRow = {
  state: DeliveryState;
  events: FailureEvent[];
  /** 最后一条失败事件的类别（这次尝试没有失败事件就不带）。 / The last failure event's class (absent when this attempt has none). */
  lastFailureClass?: FailureClass;
};

/** 三个命令共用的汇总结果。 / The summary the three commands share. */
export type OpsSummary = {
  /** run.lock 里的租约和它还有没有效（读不到为 null、无效）。 / The run.lock lease and whether it still holds (null when unreadable). */
  lease: { lease: Lease | null; valid: boolean };
  /** 每个议题当前的交付状态（deliveries/*.json，按议题号排）。 / Each ticket's current delivery state (deliveries/*.json, sorted by issue). */
  current: DeliveryState[];
  /** 尝试历史（deliveries/<议题>/<交付>-<尝试>.json，按时间序：交付 ID 尾部时间戳、交付 ID、attempt，见 listDeliveryHistory）。 / The attempt history (deliveries/<issue>/<delivery>-<attempt>.json, chronological: the delivery id's tail timestamp, the delivery id, then attempt — see listDeliveryHistory). */
  history: AttemptRow[];
  /** events.jsonl 里全部能读的事件（含不属于任何交付的，如 enforce 拒绝启动）。 / Every readable event in events.jsonl (including ones tied to no delivery, e.g. an enforce block). */
  events: FailureEvent[];
  /** 全局指标（#396：collectMetrics 只读本地算出；队列只有控制进程知道，来自它写的指标快照）。 / The global metrics (#396: collectMetrics from local reads only; the queue is known only to the control process and comes from its metrics snapshot). */
  metrics: Metrics;
  /** 指标快照的时刻（metrics.json 的 at；没有快照为 null——队列此时「不知道」而不是空）。 / The metrics snapshot's moment (metrics.json's at; null without one — the queue is then "unknown", not empty). */
  snapshotAt: string | null;
  /** 控制进程是否在其他机器（sameMachine 判：先比租约的本机标识、缺了比 hostname，#483；没有租约为 false）。 / Whether the control process sits on another machine (by sameMachine: the lease's machine identity first, hostname when missing, #483; false with no lease). */
  otherHost: boolean;
};

// readEvents（含事件行校验 isFailureEvent）挪在 events.ts（#395）：metrics.ts 也要读事件，而 ops.ts 将来会 import
// metrics.ts（status 用 collectMetrics），留在 ops 会循环 import；这里再导出，delivery-index.ts 和老测试的 import 不变。
// readEvents (with the line check isFailureEvent) moved to events.ts (#395): metrics.ts reads events too while ops.ts
// will import metrics.ts (status using collectMetrics), so keeping it here would cycle; re-exported so delivery-index.ts
// and the existing tests import unchanged.
export { readEvents };

/**
 * 汇总（纯读，三个命令的数据源）：租约（readLease 解析、leaseValid 判有效）、当前交付状态、尝试历史（每行带上
 * 属于这次尝试的事件和最后失败类别）、全部事件、全局指标（#396：collectMetrics 只读本地，队列取自控制进程写的
 * 指标快照，快照时刻和「租约是否在其他机器」一并带出）。deps.hostname 同时作为 readLease 的本机名和 leaseValid
 * 的默认 hostname，注入一个就能让两边看到同一台机器；deps.machineId 覆盖同机判断（#483）取的本机标识（不注入时
 * 读真实机器）；deps.lease 原样传给 leaseValid（不调 acquireRunLock /
 * refreshHeartbeat——它们会建锁、写心跳）；deps.now 覆盖 collectMetrics 的时钟。
 * The summary (pure reads, the three commands' data source): the lease (parsed by readLease, judged by leaseValid),
 * the current delivery states, the attempt history (each row carrying its attempt's events and last failure class),
 * every event, and the global metrics (#396: collectMetrics from local reads only, the queue taken from the control
 * process's metrics snapshot, whose moment and "is the lease on another machine" come along). deps.hostname serves as
 * both readLease's local host and leaseValid's default hostname, so one injection makes both sides see the same
 * machine; deps.machineId overrides the local machine identity the same-machine check fetches (#483; the real machine
 * is read when not injected); deps.lease goes to leaseValid as is (acquireRunLock / refreshHeartbeat are never called —
 * they create the lock and write heartbeats); deps.now overrides collectMetrics' clock.
 */
export function summarize(root: string, deps: OpsDeps = {}): OpsSummary {
  const localHost = deps.hostname ?? hostname();
  let lease: Lease | null = null;
  try {
    lease = readLease(readFileSync(runLockPath(root), "utf8"), localHost);
  } catch {
    // 文件不在或读不了：没有租约（按「没有」显示）。 / Missing or unreadable file: no lease (shown as "none").
  }
  const leaseDeps: LeaseDeps = { ...deps.lease, machineId: deps.lease?.machineId ?? deps.machineId, hostname: deps.lease?.hostname ?? (() => localHost) };
  const events = readEvents(root);
  // 队列只有控制进程知道：读它写的指标快照（#395），读不回时按「不知道」处理（queued 为空、snapshotAt 为 null）。
  // The queue is known only to the control process: read the metrics snapshot it writes (#395); unreadable counts as
  // "unknown" (queued empty, snapshotAt null).
  const snap = readMetricsSnapshot(root);
  return {
    lease: { lease, valid: lease !== null && leaseValid(lease, leaseDeps) },
    current: listCurrentDeliveries(root),
    history: listDeliveryHistory(root).map((state) => {
      // 只挂议题、交付、尝试号都对得上的；没带尝试号的事件（如有）留给 inspect 按交付整段看。
      // Only events matching the issue, delivery and attempt attach; one without an attempt number (if any) is left for inspect's whole-delivery view.
      const mine = events.filter((e) => e.issue === state.issue && e.delivery === state.delivery && e.attempt === state.attempt);
      return { state, events: mine, lastFailureClass: mine.at(-1)?.class };
    }),
    events,
    // 租约一起传给 collectMetrics（#1160）：status 的本地读有可靠的当前持有者，owner 不是它的在跑交付拆进
    // metrics.stale（上一任控制器留下的，ADR 0014），不再冒充在跑。没租约时 lease 为 null，ownerStale 判 false，
    // 拆分自然不发生。
    // The lease goes to collectMetrics too (#1160): the status read has a reliable current holder, so running
    // deliveries owned by someone else split into metrics.stale (left by the previous controller, ADR 0014) instead
    // of passing for running. With no lease, lease is null, ownerStale judges false, and the split never happens.
    metrics: collectMetrics(root, deps.now?.() ?? new Date(), { queued: snap?.queued ?? [], quota: snap?.quota, lease: { lease, deps: leaseDeps } }),
    snapshotAt: snap?.at ?? null,
    // 其他机器不再只比 hostname（#483）：macOS 的 hostname 会变，sameMachine 先比租约的本机标识、缺了才比 hostname。 / "Another machine" no longer compares hostname alone (#483): macOS hostnames change, and sameMachine compares the lease's machine identity first, hostname only when it's missing.
    otherHost: lease !== null && !sameMachine(lease, leaseDeps),
  };
}

/**
 * 一份交付状态里记的产物清单逐个校验（inspect 用）：目录取 manifestPath 的 dirname，readManifest 读回、
 * verifyManifest 校验；读不了按失败算（不抛）。传了 mirror（inspect 配了 artifacts.s3 时）先对每个目录
 * ensureLocal 从 S3 补下载（本地已有清单时是空操作），再照常校验；下载失败镜像只告警，结果照旧按读不到算。
 * 签名（#410）先经 manifestSignature 判：不符（清单被换）时直接报 signature mismatch，不再跑逐文件比对——
 * 清单本身不可信，比它列出的 sha256 没有意义；旧记录没签是 unsigned，照常逐文件校验、不算失败。
 * 只读，不调 store.prune / writeManifest。
 * Verify each manifest a delivery state records (for inspect): the directory is manifestPath's dirname, read back by
 * readManifest and checked by verifyManifest; unreadable counts as a failure (never a throw). With a mirror passed
 * (inspect with artifacts.s3 set) each directory is backfilled by ensureLocal from S3 first (a no-op when the manifest
 * is already local), then verified as usual; a failed download only warns inside the mirror and the result still
 * counts as unreadable. The signature (#410) is judged first by manifestSignature: a mismatch (the manifest was
 * replaced) reports signature mismatch outright and skips the per-file comparison — the manifest itself is untrusted,
 * so the sha256s it lists prove nothing; an unsigned old record stays unsigned, verifies per file as before, and
 * never counts as a failure. Read-only — store.prune / writeManifest are never called.
 */
export function artifactChecks(
  root: string,
  state: DeliveryState,
  mirror?: { ensureLocal(dir: string): void },
): { manifestPath: string; sha: string; check: ManifestCheck; signature: "ok" | "unsigned" | "mismatch" }[] {
  const store = localArtifactStore(root);
  return (state.artifacts ?? []).map((a) => {
    const dir = dirname(a.manifestPath);
    mirror?.ensureLocal(dir);
    const signature = manifestSignature(a.manifestPath, a);
    let check: ManifestCheck;
    if (signature === "mismatch") {
      check = { ok: false, reason: "signature mismatch (manifest replaced)" };
    } else {
      try {
        check = verifyManifest(dir, store.readManifest(dir));
      } catch {
        check = { ok: false, reason: "manifest unreadable" };
      }
    }
    return { manifestPath: a.manifestPath, sha: a.sha, check, signature };
  });
}

/** 空串（旧格式租约的 startedAt / heartbeatAt）显示成「没有」。 / An empty string (an old-format lease's startedAt / heartbeatAt) shows as "none". */
const orNone = (v: string | undefined): string => (v === undefined || v === "" ? t("没有", "none") : v);

/** 租约两行：有没有有效的控制进程、pid、host（#396 标「本机」或「其他机器 <host>」）、最后心跳。 / The lease's two lines: whether a control process holds, its pid, host (#396 marked "this machine" or "other machine <host>"), last heartbeat. */
function leaseLines(l: { lease: Lease | null; valid: boolean }, otherHost: boolean): string[] {
  if (l.lease === null)
    return [t("  没有租约（run.lock 缺失或读不了），看不到在跑的控制进程。", "  No lease (run.lock missing or unreadable); no control process to report.")];
  const verdict = l.valid ? t("有效", "valid") : t("无效（pid 已死或被复用，下一次启动可接管）", "invalid (the pid is dead or reused; the next start may take it over)");
  // 控制进程在本机还是其他机器：summarize 用 sameMachine 判（#483：先比租约的本机标识、缺了才比 hostname）。
  // Whether the control process is on this or another machine: summarize decides via sameMachine (#483: the lease's machine identity first, hostname only when it's missing).
  const where = otherHost ? t(`其他机器 ${l.lease.host}`, `other machine ${l.lease.host}`) : t("本机", "this machine");
  return [
    `  ${l.valid ? "✓" : "✗"} ${t("控制进程", "control process")}: pid ${l.lease.pid} @ ${l.lease.host} (${where}, ${verdict})`,
    `    ${t("拿锁", "acquired")}: ${orNone(l.lease.startedAt)}, ${t("最近心跳", "last heartbeat")}: ${orNone(l.lease.heartbeatAt)}`,
  ];
}

/**
 * 每个议题当前的交付 / 尝试 / 阶段 / 结果（status 的议题清单）。 / Each ticket's current delivery / attempt /
 * phase / result (status's ticket list).
 */
function currentLines(current: DeliveryState[]): string[] {
  if (current.length === 0) return [t("  （没有本地状态）", "  (no local state)")];
  return current.map((d) => `  #${d.issue} ${t("交付", "delivery")} ${d.delivery} ${t("尝试", "attempt")} ${d.attempt}/${d.attempts} ${t("阶段", "phase")} ${d.phase} ${d.phaseResult}`);
}

/** 一次尝试一行：议题号、交付 ID、尝试号、阶段、结果、最后一条失败事件的类别。 / One attempt per line: issue, delivery id, attempt, phase, result, and the last failure event's class. */
function attemptLine(row: AttemptRow): string {
  const cls = row.lastFailureClass ?? "-";
  return `  #${row.state.issue} ${row.state.delivery} ${t("尝试", "attempt")} ${row.state.attempt} ${row.state.phase} ${row.state.phaseResult} ${t("失败类别", "failure class")} ${cls}`;
}

/** 在跑的一行：张数 + 每张「#议题 阶段」。 / The running line: the count plus each "#issue phase". */
function runningLine(running: Metrics["running"]): string {
  if (running.length === 0) return t("  在跑 0 张", "  Running 0");
  const xs = running.map((r) => `#${r.issue} ${r.phase}`);
  return t(`  在跑 ${running.length} 张：${xs.join("、")}`, `  Running ${running.length}: ${xs.join(", ")}`);
}

/**
 * 遗留的一行（#1160，#1154 之二）：owner 记着旧控制器（租约已易主）的在跑交付单独列出，不混进在跑数；没有
 * 遗留时整行不出现。
 * The stale line (#1160, #1154's part 2): running deliveries whose owner records an old controller (the lease has
 * moved on) are listed separately instead of swelling the running count; the whole line is absent when there are none.
 */
function staleLine(stale: Metrics["stale"]): string | undefined {
  if (stale === undefined || stale.length === 0) return undefined;
  const xs = stale.map((r) => `#${r.issue} ${r.phase}`);
  return t(`  遗留（控制器已重启）：${xs.join("、")}`, `  Stale (controller restarted): ${xs.join(", ")}`);
}

/**
 * 排队的一行：有快照时列议题号并注明「截至 <快照时刻>」（快照里没排队的写「没有」）；没有快照写「不知道」——
 * 队列只有控制进程知道，快照读不回时不显示成空队列，那会是谎话。
 * The queue line: with a snapshot, the ticket numbers noted "as of <snapshot moment>" ("none" when the snapshot's queue
 * is empty); without one, "unknown" — the queue is known only to the control process, and showing an empty queue when
 * the snapshot can't be read would be a lie.
 */
function queueLine(queued: string[], snapshotAt: string | null): string {
  if (snapshotAt === null) return t("  排队：不知道（没有指标快照）", "  Queue: unknown (no metrics snapshot)");
  if (queued.length === 0) return t(`  排队（截至 ${snapshotAt}）：没有`, `  Queue (as of ${snapshotAt}): none`);
  const xs = queued.map((q) => `#${q}`);
  return t(`  排队（截至 ${snapshotAt}）：${xs.join("、")}`, `  Queue (as of ${snapshotAt}): ${xs.join(", ")}`);
}

/**
 * 全局视图一段（#396，#374 子议题 3）：在跑 / 遗留（#1160，owner 记着旧控制器的在跑交付单独一行，没有就不出）/
 * 排队 / 最近 24 小时的合并与 stuck / 按类别的失败分布（类别经
 * classText 按界面语言显示）/ 平均耗时（gate-progress 的 duration：不到一分钟秒、否则分钟）/ 当天 token /
 * forge 额度（#870：逐项 remaining/limit，最早重置时刻取全部项里最小的 reset；快照没有 quota 或为空数组时
 * 不出这一行）。数据全来自 summarize 的 metrics（collectMetrics 只读本地），没有的项写「没有」。
 * The global-view section (#396, #374's sub-ticket 3): running / stale (#1160 — running deliveries whose owner
 * records an old controller on their own line, absent when there are none) /
 * queued / the last 24 hours' merges and stuck / the
 * per-class failure distribution (classes shown in the interface language via classText) / the average duration
 * (gate-progress's duration: seconds under a minute, minutes otherwise) / today's tokens / the forge quotas (#870:
 * per-entry remaining/limit, the earliest reset the smallest across all entries; no line when the snapshot carries
 * no quota or an empty one). All of it comes from summarize's metrics (collectMetrics, local reads only); missing
 * items say "none".
 */
function globalLines(m: Metrics, snapshotAt: string | null): string[] {
  const none = t("没有", "none");
  const byClass = Object.entries(m.failuresByClass).map(([c, n]) => `${classText(c as FailureClass)}: ${n ?? 0}`);
  const failures = byClass.length === 0
    ? `  ${t("失败分布：", "Failures: ")}${none}`
    : t(`  失败分布：${byClass.join("、")}`, `  Failures: ${byClass.join(", ")}`);
  const avg = m.avgTicketMs === undefined ? none : duration(m.avgTicketMs);
  const quota = m.quota === undefined || m.quota.length === 0
    ? undefined
    : t(
      `  forge 额度：${m.quota.map((q) => `${q.resource} ${q.remaining}/${q.limit}`).join("、")}（最早 ${clockHHMM(Math.min(...m.quota.map((q) => q.reset)))} 重置）`,
      `  Forge quota: ${m.quota.map((q) => `${q.resource} ${q.remaining}/${q.limit}`).join(", ")} (earliest resets at ${clockHHMM(Math.min(...m.quota.map((q) => q.reset)))})`,
    );
  const stale = staleLine(m.stale);
  return [
    t("全局视图：", "Global view:"),
    runningLine(m.running),
    // 遗留一行紧跟在跑（#1160）：上一任控制器的遗留单独列，不混进在跑数。 / The stale line follows running (#1160):
    // the previous controller's leftovers are listed apart, never swelling the running count.
    ...(stale === undefined ? [] : [stale]),
    queueLine(m.queued, snapshotAt),
    t(`  最近 24 小时：合并 ${m.merged24h} 张、stuck ${m.stuck} 张`, `  Last 24 hours: ${m.merged24h} merged, ${m.stuck} stuck`),
    failures,
    `  ${t("平均耗时：", "Average duration: ")}${avg}`,
    t(`  当天 token：${m.tokensToday}`, `  Tokens today: ${m.tokensToday}`),
    ...(quota === undefined ? [] : [quota]),
  ];
}

/**
 * `sandpipe status`：控制进程租约（有没有有效的控制进程、pid、host、最后心跳，本机还是其他机器）+ 每个议题当前的
 * 交付 / 尝试 / 阶段 / 结果 + 全局视图一段（在跑 / 遗留（#1160）/ 排队 / 24 小时合并 / stuck / 失败分布 / 平均耗时 /
 * 当天 token，#396）。`--json` 把这些收成一个 JSON 对象（collectMetrics 的字段——avgTicketMs 没有时写 null、quota 没有
 * 时写 null、stale 没有时写空数组，键一直在——加 lease / otherHost / snapshotAt）一口气输出，前面不打任何行；两种输出都只调一次
 * console.log，照旧不连 forge、不写文件、退出码 0（ADR 0009）。
 * `sandpipe status`: the control-process lease (whether one holds, its pid, host, last heartbeat, this or another
 * machine) + each ticket's current delivery / attempt / phase / result + one global-view section (running / stale
 * (#1160) / queued /
 * 24-hour merges / stuck / failure distribution / average duration / today's tokens, #396). `--json` folds it all into
 * one JSON object (collectMetrics' fields — avgTicketMs null when absent, quota null when absent, and stale an empty
 * array when empty, the key always
 * there — plus lease / otherHost / snapshotAt) printed in one go with no line before it; either output makes exactly
 * one console.log call
 * and still contacts no forge, writes nothing, exits 0 (ADR 0009).
 */
export function status(args: readonly string[], root = process.cwd(), deps: OpsDeps = {}): void {
  const s = summarize(root, deps);
  if (args.includes("--json")) {
    // stale 键一直在（没有遗留时是空数组）：消费方不用猜（#1160，同 quota 写 null 的道理）。
    // The stale key always exists (an empty array with no stale deliveries): consumers need not guess (#1160, same
    // reasoning as quota's null).
    console.log(JSON.stringify({ ...s.metrics, avgTicketMs: s.metrics.avgTicketMs ?? null, quota: s.metrics.quota ?? null, stale: s.metrics.stale ?? [], lease: s.lease, otherHost: s.otherHost, snapshotAt: s.snapshotAt }, null, 2));
    return;
  }
  const lines = [
    t("本地视角：只读本地文件，业务进度以议题上的标记为准（ADR 0009）。", "Local view: local files only; business progress is what the marks on the tickets say (ADR 0009)."),
    t("控制进程租约：", "Control-process lease:"),
    ...leaseLines(s.lease, s.otherHost),
    t("议题（当前的交付 / 尝试 / 阶段 / 结果）：", "Tickets (current delivery / attempt / phase / result):"),
    ...currentLines(s.current),
    ...globalLines(s.metrics, s.snapshotAt),
  ];
  console.log(lines.join("\n"));
}

/**
 * `sandpipe runs`：按时间列出交付和各次尝试（含已结束的）。
 * `sandpipe runs`: the deliveries and their attempts over time (finished ones included).
 */
export function runs(_args: readonly string[], root = process.cwd()): void {
  const s = summarize(root);
  const lines = [t("交付与各次尝试（本地视角，按时间）：", "Deliveries and their attempts (local view, over time):")];
  if (s.history.length === 0) lines.push(t("  （没有历史）", "  (no history)"));
  lines.push(...s.history.map(attemptLine));
  console.log(lines.join("\n"));
}

/**
 * 尽力读项目配置（#328 的软依赖，inspect / report 共用）：loadProject 可注入；读不到（文件缺失、配置坏了）返回
 * undefined、不抛——调用方各自的软依赖行为（跳过补下载、扫描键退默认）自己接。profile.ts 静态引入会把
 * forges / podman provider 一起拉进来（违反只读命令不连 forge 的约定），只能在这里动态 import。
 * Best-effort project-config read (the soft dependency of #328, shared by inspect / report): loadProject is
 * injectable; an unreadable one (missing file, broken config) returns undefined without throwing — each caller wires
 * its own soft-dependency behavior on top (skipping the backfill, the scan keys falling back to the default). A static
 * import of profile.ts pulls forges / the podman provider in with it (against the read-only commands' no-forge
 * convention), so it can only be imported dynamically here.
 */
export async function loadProjectSoft(root: string, deps: InspectDeps): Promise<SoftProject | undefined> {
  try {
    return await (deps.loadProject ?? (async () => {
      const p = await import("./profile.ts");
      return p.loadProject(p.configDir(root));
    }))();
  } catch {
    return undefined;
  }
}

/**
 * 尽力读项目配置里的 artifacts.s3（inspect / report 共用的软依赖）：读不到当没配、跳过补下载——不抛，调用方的
 * 其余行为不变。
 * Best-effort read of artifacts.s3 from the project config (the soft dependency inspect / report share): an unreadable
 * one counts as unset and skips the backfill — never a throw, the rest of the caller's behavior is unchanged.
 */
export async function s3ConfigOf(root: string, deps: InspectDeps): Promise<S3Config | undefined> {
  return (await loadProjectSoft(root, deps))?.artifacts?.s3;
}

/**
 * `sandpipe inspect <交付 ID>`：这个交付的各次尝试、events.jsonl 里属于它的失败事件、产物清单路径和校验结果。
 * 找不到交付时提示（中英）并以退出码 1 结束（照 doctor 的写法用 process.exitCode，不 process.exit——留默认
 * 0 的出口给别的路径）。配了 artifacts.s3 时本地目录或清单缺失先从 S3 镜像补下载再校验（尽力读配置，读不到就
 * 跳过；下载失败只告警，结果照旧报校验失败）。
 * `sandpipe inspect <delivery id>`: this delivery's attempts, its failure events in events.jsonl, and its manifest
 * paths with their verification results. An unknown delivery prints a note (zh / en) and ends with exit code 1
 * (process.exitCode as doctor does, not process.exit — the default-0 exit stays for the other paths). With
 * artifacts.s3 set, a missing local directory or manifest is backfilled from the S3 mirror before the check (the
 * config is read best-effort and skipped when unreadable; a failed download only warns, still reporting the failure).
 */
export async function inspect(args: readonly string[], root = process.cwd(), deps: InspectDeps = {}): Promise<void> {
  const id = args[0];
  if (id === undefined || id === "") {
    console.error(t("要给一个交付 ID（sandpipe runs 里能看到），如 sandpipe inspect 258-20261129040735", "A delivery id is required (see sandpipe runs), e.g. sandpipe inspect 258-20261129040735"));
    process.exitCode = 1;
    return;
  }
  const s = summarize(root, deps);
  const rows = s.history.filter((r) => r.state.delivery === id);
  if (rows.length === 0) {
    console.error(t(`找不到交付 ${id} 的本地记录（本地视角，读不回就当没有）。`, `No local record of delivery ${id} (local view: unreadable counts as none).`));
    process.exitCode = 1;
    return;
  }
  const s3 = await s3ConfigOf(root, deps);
  const mirror = s3 === undefined ? undefined : s3Mirror(root, s3, deps.run);
  const lines = [t(`交付 ${id}（#${rows[0].state.issue}，本地视角）：`, `Delivery ${id} (#${rows[0].state.issue}, local view):`)];
  for (const row of rows) {
    lines.push(`  ${t("尝试", "attempt")} ${row.state.attempt}/${row.state.attempts} ${t("阶段", "phase")} ${row.state.phase} ${row.state.phaseResult}`);
    const env = envLine(row.state);
    if (env) lines.push(`    ${env}`);
    for (const a of artifactChecks(root, row.state, mirror)) {
      const verdict = a.check.ok ? t("校验通过", "verified") : checkReasonText(a.check.reason);
      // 没签的旧记录在结论后标注，不算失败（#410）。 / An unsigned old record is noted after the verdict and never fails (#410).
      const unsigned = a.signature === "unsigned" ? t("，未签名", ", unsigned") : "";
      lines.push(`    ${a.check.ok ? "✓" : "✗"} ${t("产物清单", "artifact manifest")} ${a.manifestPath} (${verdict}${unsigned})`);
    }
  }
  // 属于这个交付的事件单独一节、每条只出现一次（挂到哪个尝试行会重复 N 遍）；行里自带尝试号，没带的显示 -。
  // The delivery's events get their own section and each appears exactly once (attaching them to an attempt row would
  // repeat them N times); a line carries its own attempt number, "-" when it has none.
  const mine = s.events.filter((e) => e.issue === rows[0].state.issue && e.delivery === id);
  if (mine.length > 0) lines.push(`  ${t("失败事件（按写入序）：", "Failure events (in write order):")}`);
  for (const ev of mine) {
    const evidence = ev.evidence === undefined ? "" : ` | ${ev.evidence}`;
    // 类别和原因按界面语言显示（#394）：存储值是英文码，行里换成翻译；判定（下一行的外部额度）仍用原码比对。
    // The class and reason show in the interface language (#394): the stored values are English codes, translated for
    // the line; the verdict below (external quota) still compares the raw code.
    lines.push(`    ${t("失败事件", "failure event")} ${ev.at} ${t("尝试", "attempt")} ${ev.attempt ?? "-"} ${ev.phase} ${classText(ev.class)}: ${reasonText(ev.reason)}${evidence}`);
    // 外部额度（#391）：不是代码失败，给能照做的下一步；reason 不分 CI 额度还是限流（事件格式固定），一行把两种都写上。
    // External quota (#391): not a code failure — give an actionable next step; the reason doesn't say CI quota or rate
    // limit (the event shape is fixed), so one line covers both.
    if (ev.reason === EXTERNAL_QUOTA_REASON) {
      lines.push(
        `      ${t(
          `外部额度问题（不是代码失败）：CI 额度去仓库或组织的 Settings → Billing 提高 Actions 额度，或等额度重置；限流就等限流恢复。之后用 sandpipe retry ${id} 重跑，或人工合并 PR。`,
          `External quota problem (not a code failure): for CI quota, raise the Actions spending limit under the repository or organization's Settings → Billing, or wait for the quota to reset; for rate limits, wait until they recover. Then rerun with sandpipe retry ${id}, or merge the PR by hand.`,
        )}`,
      );
    }
    // 撞限额的事件（#636）：档案、恢复时间和清除命令单独一行，措辞照 recordSkipLine（limit-wait.ts）；
    // 认不出重置时间的事件不带 until，显示恢复时间未知。
    // A usage-limit event (#636): profile, recovery time and the clear command on their own line, worded after
    // recordSkipLine (limit-wait.ts); an event whose reset time was unreadable carries no until and shows an unknown time.
    if (ev.profile !== undefined) {
      const when = ev.until === undefined ? t("恢复时间未知", "recovery time unknown") : t(`恢复时间 ${new Date(ev.until).toLocaleString()}`, `recovery time ${new Date(ev.until).toLocaleString()}`);
      lines.push(
        `      ${t(
          `档案 ${ev.profile}，${when}；额度已重置可运行 sandpipe limits clear ${ev.profile}`,
          `Profile ${ev.profile}, ${when}; once the quota has reset, run sandpipe limits clear ${ev.profile}`,
        )}`,
      );
    }
  }
  // 证据位置与下一步（M3 出口，#225）：会话 / 门槛日志的路径，和按 cancel / retry / resume 同一套判定算出的可执行操作。
  // Evidence location and next steps (M3 exit, #225): the session / gate log paths, and the actions allowed by the same decisions cancel / retry / resume use.
  const issue = rows[0].state.issue;
  lines.push(`  ${t("日志", "logs")}: .sandcastle/logs/sandcastle-issue-${issue}-*.log, .sandcastle/logs/gate-${issue}-*.log`);
  const current = readDeliveryState(root, issue);
  const has = (kind: string) => existsSync(join(root, CANCEL_REQUESTS_DIR, `${kind}-${id}`));
  // 遗留交付不算「不能动」（#1160）：retry / resume 的判定带 metrics.stale，下一步列得上；cancel 一项走原始租约
  // 有效性（#1165，与 sandpipe cancel 的 requestCancel 同口径）——遗留交付照样能取消。
  // A stale delivery isn't "off limits" (#1160): the retry / resume decisions carry metrics.stale, so the next actions
  // list them; the cancel item goes by the raw lease validity (#1165, the same rule as sandpipe cancel's requestCancel) —
  // a stale delivery can still be cancelled.
  lines.push(`  ${t("下一步可执行", "next actions")}: ${nextActions(current, id, leaseOk(s, current), has, s.lease.valid)}`);
  console.log(lines.join("\n"));
}

/** 尝试行下的环境一行（交付状态里记了才有）：架构、镜像、工具链、配置指纹，记了锁文件哈希时再加 lock（哈希取前 12 位）。 / The environment line under an attempt (only when the delivery state recorded it): arch, image, toolchain, config fingerprint, plus lock when the lockfile hash was recorded (hashes cut to 12). */
export function envLine(state: DeliveryState): string | undefined {
  const e = state.env;
  if (!e) return undefined;
  const short = (v: string | undefined) => (v ? v.replace(/^sha256:/, "").slice(0, 12) : "?");
  return `${t("环境", "environment")}: ${e.arch ?? "?"} image ${short(e.imageId)} toolchain ${short(e.toolchain)} config ${short(e.config)}${e.lockHash ? ` lock ${short(e.lockHash)}` : ""}`;
}

/**
 * 这张议题的交付算不算「不能动」（#1160）：租约有效，且它不在 metrics.stale 里（owner 记着旧控制器、租约已易主
 * 的遗留交付，ADR 0014）。retry / resume 的 requestDecision 与 inspect 的下一步用它当 leaseValid 传入——遗留
 * 交付 phaseResult 停在 running 但已经没人跑，不再把 retry / resume 拒成「正在跑」；cancel 的判定不走这里
 * （#1165：inspect 的 cancel 一项与 `sandpipe cancel` 同走原始租约有效性，见 nextActions 的 cancelLeaseValid），
 * 对遗留交付取消同样只需控制进程在跑。
 * Whether this ticket's delivery counts as "off limits" (#1160): the lease is valid AND the delivery isn't in
 * metrics.stale (a leftover whose owner records an old controller with the lease moved on, ADR 0014). requestDecision
 * for retry / resume and inspect's next actions take it as leaseValid — a stale delivery's phaseResult still reads
 * running but nobody is running it, so retry / resume are no longer refused as "running"; cancel's decision doesn't
 * come through here (#1165: inspect's cancel item shares the raw lease validity with `sandpipe cancel`, see
 * nextActions' cancelLeaseValid) — cancelling a stale delivery likewise only needs a live control process.
 */
const leaseOk = (s: OpsSummary, current: DeliveryState | null): boolean =>
  s.lease.valid && !(s.metrics.stale ?? []).some((x) => x.issue === current?.issue);

/**
 * inspect 的「下一步可执行」（纯函数，M3 出口，#225）：和 cancel / retry / resume 用同一套判定，只列此刻会写请求文件的命令；
 * 已经请求过的标出来；一个都没有时说明原因（已结束、不是当前交付）。retry / resume 的判定用 leaseValid（inspect
 * 传 leaseOk，遗留交付也列得上，#1160）；cancel 一项用 cancelLeaseValid——inspect 传原始租约有效性，与
 * `sandpipe cancel` 的 requestCancel 同口径（#1165：遗留交付 owner 记着旧控制器，但取消只要求控制进程在跑）。
 * 默认值取 leaseValid，老调用点行为不变。
 * inspect's "next actions" (pure, M3 exit, #225): the same decisions cancel / retry / resume use, listing only the
 * commands that would write a request now; already-requested ones are marked; with none, the reason (ended, not current).
 * The retry / resume decisions use leaseValid (inspect passes leaseOk so stale deliveries are listed too, #1160); the
 * cancel item uses cancelLeaseValid — inspect passes the raw lease validity, the same rule as `sandpipe cancel`'s
 * requestCancel (#1165: a stale delivery's owner records an old controller, but cancelling only needs a live control
 * process). The default is leaseValid, so older call sites behave unchanged.
 */
export function nextActions(current: DeliveryState | null, id: string, leaseValid: boolean, requested: (kind: string) => boolean = () => false, cancelLeaseValid: boolean = leaseValid): string {
  const out: string[] = [];
  const c = cancelDecision(current, id, true, cancelLeaseValid, requested("cancel"));
  if (c === "request") out.push(`sandpipe cancel ${id}`);
  else if (c === "already" && requested("cancel")) out.push(t("（已请求取消）", "(cancel requested)"));
  for (const kind of ["retry", "resume"] as const) {
    const d = requestDecision(kind, current, id, true, leaseValid, requested(kind));
    if (d === "request") out.push(`sandpipe ${kind} ${id}`);
    else if (d === "already") out.push(kind === "retry" ? t("（已请求重试）", "(retry requested)") : t("（已请求恢复）", "(resume requested)"));
  }
  if (out.length > 0) return out.join(", ");
  if (current === null || current.delivery !== id) return t("无（不是这个议题的当前交付）", "none (not the ticket's current delivery)");
  if (current.phase === "ended") return t("无（交付已结束）", "none (the delivery has ended)");
  return t("无", "none");
}

/** 取消请求目录（S10c，#280，#213 定的请求文件机制、无 IPC）：CLI 的 cancel 写 `cancel-<交付 ID>`，控制进程的扫描定时器消费。 / The cancel-request directory (S10c, #280; the request-file mechanism decided in #213, no IPC): cancel writes `cancel-<delivery id>`, consumed by the control process's scan timer. */
export const CANCEL_REQUESTS_DIR = ".sandcastle/logs/requests";

/**
 * cancel 的判定（纯函数，S10c，#280）：找不到交付 → `absent`（退出码 1）；当前状态已是别的交付（有更新的）、
 * 已结束（phase 为 ended）、已取消（phaseResult 为 cancelled）或请求文件已存在 → `already`（幂等：退出码 0、
 * 不写）；租约无效（没有在跑的控制进程）→ `idle`（退出码 0、不写）；其余 → `request`（写请求文件）。current
 * 读不回（null）不满足任何 already 条件、照常往下判——写出的请求文件对不上在跑的议题时会被控制进程的扫描删掉，无害。
 * The cancel decision (pure, S10c, #280): no such delivery → `absent` (exit 1); the current state is another delivery
 * (a newer one), ended (phase ended), cancelled (phaseResult cancelled), or the request file already exists → `already`
 * (idempotent: exit 0, no write); an invalid lease (no control process running) → `idle` (exit 0, no write); otherwise
 * `request` (write the request file). An unreadable current state (null) matches no already condition and falls through —
 * a request file matching no running ticket is deleted by the control process's scan, so it's harmless.
 */
export function cancelDecision(current: DeliveryState | null, id: string, found: boolean, leaseValid: boolean, requestExists: boolean): "absent" | "already" | "idle" | "request" {
  if (!found) return "absent";
  if (current !== null && (current.delivery !== id || current.phase === "ended" || current.phaseResult === "cancelled")) return "already";
  if (requestExists) return "already";
  if (!leaseValid) return "idle";
  return "request";
}

/** 结果命令的打印（#685 重构）：ok 走 stdout，否则 stderr 加退出码 1——CLI 的输出与退出码逐字不变。 / Printing for the result-style commands (the #685 refactor): ok goes to stdout, otherwise stderr with exit code 1 — the CLI's output and exit codes stay verbatim unchanged. */
const printOps = (r: { ok: boolean; message: string }): void => {
  if (r.ok) console.log(r.message);
  else {
    console.error(r.message);
    process.exitCode = 1;
  }
};

/** 取第一个参数当交付 ID，缺了打印用法并回 null（退出码 1）。 / Takes the first argument as the delivery id, printing the usage and returning null when missing (exit 1). */
const requestId = (kind: RequestKind | "cancel", args: readonly string[]): string | null => {
  const id = args[0];
  if (id === undefined || id === "") {
    console.error(t(`要给一个交付 ID（sandpipe runs 里能看到），如 sandpipe ${kind} 258-20261129040735`, `A delivery id is required (see sandpipe runs), e.g. sandpipe ${kind} 258-20261129040735`));
    process.exitCode = 1;
    return null;
  }
  return id;
};

/**
 * cancel 的结果函数（#685）：控制台的 POST /api/cancel/:id 和 CLI 的 `sandpipe cancel` 共用判定（cancelDecision）
 * 与请求文件（.sandcastle/logs/requests/cancel-<id>，原子写、内容含请求时间）；传了 o.source 就在文件里多带一个
 * source 键（控制台写 "console"，控制进程只看文件名消费、不受影响）。返回 {ok, message}：absent ok:false（CLI 退出
 * 码 1），already / idle ok:true（退出码 0），request 写文件后 ok:true；文案与 CLI 原来的逐字一致。#1057 评审意见 2
 * 起返回还带 written:true（只在 request 分支）：already / idle 虽然算 ok 但没有写出请求文件，调用方（控制台的
 * 暂停 / 恢复）用它如实计数、不把「没写成」冒充成「已请求取消」。
 * The cancel result function (#685): the console's POST /api/cancel/:id and the CLI's `sandpipe cancel` share the
 * decision (cancelDecision) and the request file (.sandcastle/logs/requests/cancel-<id>, atomic, with the request
 * time); when o.source is given the file carries one extra source key (the console writes "console" — the control
 * process consumes by file name only, unaffected). Returns {ok, message}: absent ok:false (exit 1 in the CLI),
 * already / idle ok:true (exit 0), request writes the file then ok:true; the copy is verbatim what the CLI printed.
 * Since review note 2 on #1057 the return also carries written:true (the request branch only): already / idle count
 * as ok but wrote no request file, and the caller (the console's pause / resume) uses that to count honestly instead
 * of passing "not written" off as "cancellation requested".
 */
export function requestCancel(root: string, id: string, o: { source?: string; deps?: OpsDeps } = {}): { ok: boolean; message: string; written?: boolean } {
  const s = summarize(root, o.deps ?? {});
  // 先按尝试历史找；历史没有（尝试历史出现之前的交付只有当前状态）再看当前状态。
  // Look in the attempt history first; failing that (deliveries from before attempt history only have a current state), the current states.
  const rows = s.history.filter((r) => r.state.delivery === id);
  const issue = rows[0]?.state.issue ?? s.current.find((c) => c.delivery === id)?.issue;
  const current = issue === undefined ? null : readDeliveryState(root, issue);
  const requestFile = join(root, CANCEL_REQUESTS_DIR, `cancel-${id}`);
  switch (cancelDecision(current, id, issue !== undefined, s.lease.valid, existsSync(requestFile))) {
    case "absent":
      return { ok: false, message: t(`找不到交付 ${id} 的本地记录（本地视角，读不回就当没有）。`, `No local record of delivery ${id} (local view: unreadable counts as none).`) };
    case "already":
      return { ok: true, message: t(`交付 ${id} 已经取消或已经结束，无需再取消。`, `Delivery ${id} is already cancelled or ended; nothing to cancel.`) };
    case "idle":
      return { ok: true, message: t("没有在跑的 sandpipe，当前没有尝试在跑。", "No sandpipe is running; no attempt is in progress.") };
    case "request": {
      const body: { delivery: string; requestedAt: string; source?: string } = { delivery: id, requestedAt: new Date().toISOString() };
      if (o.source !== undefined) body.source = o.source;
      writeJsonAtomic(requestFile, body);
      return { ok: true, written: true, message: t(`已请求取消交付 ${id}：控制进程会在几秒内中止这次尝试（证据保留）。`, `Cancellation of delivery ${id} requested: the control process aborts this attempt within seconds (evidence kept).`) };
    }
  }
}

/**
 * `sandpipe cancel <交付 ID>`（S10c，#280）：停这个交付的当前尝试、保留证据（分支、产物、日志、交付状态都不删；worktree
 * 有未提交改动才留，干净的由库回收）。照 inspect 的读法找议题号（history 里同一交付的第一行），当前状态用 readDeliveryState、租约用
 * summarize 的判定，交给 `cancelDecision` 出结果；只有 `request` 写请求文件（原子写、内容含请求时间），由控制
 * 进程的扫描定时器消费——abort 该议题的 AbortController，中止后由 start 的取消分支收尾。不连 forge、不加载项目配置。#685 起主体是 `requestCancel`（与控制台共用），这里只取参数和打印。
 * `sandpipe cancel <delivery id>` (S10c, #280): stop this delivery's current attempt, keeping the evidence (branch,
 * artifacts, logs and the delivery state are all kept; the worktree stays only with uncommitted changes, a clean one is reclaimed by the library). The issue is found as inspect does (the first history
 * row of the same delivery), the current state via readDeliveryState and the lease via summarize's verdict, all handed
 * to `cancelDecision`; only `request` writes the request file (atomic, with the request time) for the control process's
 * scan timer to consume — aborting the ticket's AbortController, with start's cancel branch wrapping up afterwards.
 * No forge, no project config. Since #685 the body is `requestCancel` (shared with the console); this only takes the argument and prints.
 */
export function cancel(args: readonly string[], root = process.cwd(), deps: OpsDeps = {}): void {
  const id = requestId("cancel", args);
  if (id === null) return;
  printOps(requestCancel(root, id, { deps }));
}

/** retry / resume 的请求种类（S10d，#281）。 / The retry / resume request kinds (S10d, #281). */
export type RequestKind = "retry" | "resume";

/**
 * retry / resume 的判定（纯函数，S10d，#281）：找不到交付或当前状态读不回 → `notCurrent` 一类里按 absent / notCurrent
 * 拒绝（退出码 1，消费请求要拿当前状态做变换，读不回时写了也会被控制进程删掉）；已结束（phase ended，retry 同样拒绝，
 * 本议题的 decided 评论 5）→ `ended`；resume 还要求阶段是允许的检查点（CRASH_POINTS：implement / review / gate / pr），
 * 否则 `notCheckpoint`；正在跑（租约有效 + phaseResult running + 没 pending——pending 表示请求已消费、还没开工，
 * 本议题的 decided 评论 3 的近似判断）→ `running`（提示先 cancel）；请求文件已在 → `already`（幂等：退出码 0、不写）；
 * 其余 → `request`（写请求文件）。租约无效不算正在跑也不挡写：请求由正在跑的控制进程或下一次 sandpipe run 消费。
 * The retry / resume decision (pure, S10d, #281): no such delivery, or an unreadable current state → refused as absent /
 * notCurrent (exit 1 — consuming the request transforms that state, and one that can't be read is deleted by the control
 * process anyway); ended (phase ended; retry refuses too, this ticket's decided comment 5) → `ended`; resume also requires
 * the phase to be a resumable checkpoint (CRASH_POINTS: implement / review / gate / pr), else `notCheckpoint`; running
 * (a valid lease + phaseResult running + no pending — pending means the request was consumed but not started yet, the
 * approximation of this ticket's decided comment 3) → `running` (told to cancel first); the request file already exists →
 * `already` (idempotent: exit 0, no write); otherwise `request` (write the request file). An invalid lease neither counts
 * as running nor blocks the write: the request is consumed by the running control process or the next sandpipe run.
 */
export function requestDecision(
  kind: RequestKind,
  current: DeliveryState | null,
  id: string,
  found: boolean,
  leaseValid: boolean,
  requestExists: boolean,
): "absent" | "notCurrent" | "ended" | "notCheckpoint" | "running" | "already" | "request" {
  if (!found) return "absent";
  if (current === null || current.delivery !== id) return "notCurrent";
  if (current.phase === "ended") return "ended";
  if (kind === "resume" && !(CRASH_POINTS as readonly string[]).includes(current.phase)) return "notCheckpoint";
  if (leaseValid && current.phaseResult === "running" && current.pending === undefined) return "running";
  if (requestExists) return "already";
  return "request";
}

/** 两种请求各自的中英动词（文案用）。 / Each kind's zh / en verb (for the messages). */
const KIND_WORDS: Record<RequestKind, { zh: string; en: string }> = { retry: { zh: "重试", en: "retry" }, resume: { zh: "恢复", en: "resume" } };

/**
 * retry / resume 的结果函数（#685）：控制台的 POST /api/retry|resume/:id 和 CLI 共用判定（requestDecision）与
 * 请求文件（retry-<id> / resume-<id>，原子写、内容含请求时间；传了 o.source 多带一个 source 键，控制进程只看
 * 文件名消费）。返回 {ok, message}：absent / notCurrent / ended / notCheckpoint / running ok:false（CLI 退出码 1），
 * already / request ok:true（退出码 0），request 的 message 是两行（结果 + stuck 标签提示）用 \n 连接；文案与
 * CLI 原来的逐字一致。
 * The retry / resume result function (#685): the console's POST /api/retry|resume/:id and the CLI share the decision
 * (requestDecision) and the request files (retry-<id> / resume-<id>, atomic, with the request time; o.source adds one
 * more source key when given — the control process consumes by file name only). Returns {ok, message}: absent /
 * notCurrent / ended / notCheckpoint / running ok:false (exit 1 in the CLI), already / request ok:true (exit 0), and
 * request's message joins its two lines (the result + the stuck label note) with \n; the copy is verbatim what the
 * CLI printed.
 */
export function requestRetryResume(kind: RequestKind, root: string, id: string, o: { source?: string; deps?: OpsDeps } = {}): { ok: boolean; message: string } {
  const w = KIND_WORDS[kind];
  const s = summarize(root, o.deps ?? {});
  // 先按尝试历史找；历史没有（尝试历史出现之前的交付只有当前状态）再看当前状态。
  // Look in the attempt history first; failing that (deliveries from before attempt history only have a current state), the current states.
  const rows = s.history.filter((r) => r.state.delivery === id);
  const issue = rows[0]?.state.issue ?? s.current.find((c) => c.delivery === id)?.issue ?? "";
  const current = issue === "" ? null : readDeliveryState(root, issue);
  const requestFile = join(root, CANCEL_REQUESTS_DIR, `${kind}-${id}`);
  // 遗留交付不算「正在跑」（#1160）：leaseValid 的位置传 leaseOk（租约有效且不在 metrics.stale）。 / A stale
  // delivery doesn't count as "running" (#1160): leaseValid's slot takes leaseOk (a valid lease and not in metrics.stale).
  switch (requestDecision(kind, current, id, issue !== "", leaseOk(s, current), existsSync(requestFile))) {
    case "absent":
      return { ok: false, message: t(`找不到交付 ${id} 的本地记录（本地视角，读不回就当没有）。`, `No local record of delivery ${id} (local view: unreadable counts as none).`) };
    case "notCurrent":
      return { ok: false, message: current === null
        ? t(`读不到 #${issue} 的本地交付状态，无法确认交付 ${id} 还是它的当前交付（本地视角）。`, `No readable local delivery state for #${issue}; can't confirm ${id} is still its current delivery (local view).`)
        : t(`交付 ${id} 不是 #${issue} 的当前交付（现在是 ${current.delivery}），不能${w.zh}。`, `Delivery ${id} isn't #${issue}'s current delivery (that's now ${current.delivery}); no ${w.en} for it.`) };
    case "ended":
      return { ok: false, message: t(`交付 ${id} 已经结束，不能${w.zh}。`, `Delivery ${id} has ended; no ${w.en} for it.`) };
    case "notCheckpoint":
      return { ok: false, message: t(`交付 ${id} 的阶段是 ${current?.phase ?? "?"}，不在允许恢复的检查点（implement / review / gate / pr）。`, `Delivery ${id} is at phase ${current?.phase ?? "?"}, not one of the resumable checkpoints (implement / review / gate / pr).`) };
    case "running":
      return { ok: false, message: t(`交付 ${id} 正在跑，先停掉再${w.zh}：sandpipe cancel ${id}。`, `Delivery ${id} is running; stop it first (sandpipe cancel ${id}) before the ${w.en}.`) };
    case "already":
      return { ok: true, message: t(`已经请求过${w.zh}交付 ${id}，无需重复请求，等控制进程消费即可。`, `A ${w.en} of delivery ${id} is already requested; wait for the control process to consume it.`) };
    case "request": {
      const body: { delivery: string; requestedAt: string; source?: string } = { delivery: id, requestedAt: new Date().toISOString() };
      if (o.source !== undefined) body.source = o.source;
      writeJsonAtomic(requestFile, body);
      return { ok: true, message: `${kind === "retry"
        ? t(`已请求重试交付 ${id}：控制进程（正在跑的，或下一次 sandpipe run）会为它开一次新尝试，旧尝试的记录保留。`, `Retry of delivery ${id} requested: the control process (the running one, or the next sandpipe run) opens a new attempt for it, keeping the previous attempt's records.`)
        : t(`已请求恢复交付 ${id}：控制进程（正在跑的，或下一次 sandpipe run）按现有恢复路径继续，尝试号不变。`, `Resume of delivery ${id} requested: the control process (the running one, or the next sandpipe run) continues on the existing resume path, attempt number unchanged.`)}\n${t(`若议题带 sandcastle:stuck，需先手动去掉标签，否则这个议题不会被调度、请求会一直挂着。`, `If the ticket carries sandcastle:stuck, remove the label by hand first; otherwise it's never scheduled and the request just waits.`)}` };
    }
  }
}

/**
 * `sandpipe retry <交付 ID>`（S10d，#281）：同一交付开一次新尝试——写 `retry-<交付 ID>` 请求文件，控制进程消费时
 * 把本地状态的 attempt、attempts 各加 1、阶段回起点（applyRequest），旧尝试的历史文件不覆盖；不写 forge、不改标签。
 * `sandpipe retry <delivery id>` (S10d, #281): open a new attempt of the same delivery — writes a `retry-<delivery id>`
 * request file; consuming it bumps the local state's attempt and attempts by one and resets the phase to the start
 * (applyRequest), never overwriting the old attempt's history file; no forge writes, no label changes.
 */
export function retry(args: readonly string[], root = process.cwd(), deps: OpsDeps = {}): void {
  const id = requestId("retry", args);
  if (id === null) return;
  printOps(requestRetryResume("retry", root, id, { deps }));
}

/**
 * `sandpipe resume <交付 ID>`（S10d，#281）：先验证本地状态（交付存在、是这个议题的当前交付、没结束、阶段是允许的检查点、
 * 没在跑），通过才写 `resume-<交付 ID>` 请求文件，控制进程消费后按现有恢复路径继续，尝试号不变；不写 forge、不改标签。
 * `sandpipe resume <delivery id>` (S10d, #281): validate the local state first (the delivery exists, is this ticket's
 * current one, hasn't ended, sits at an allowed checkpoint, and isn't running); only then write a `resume-<delivery id>`
 * request file, consumed by the control process into the existing resume path with the attempt number unchanged; no
 * forge writes, no label changes.
 */
export function resume(args: readonly string[], root = process.cwd(), deps: OpsDeps = {}): void {
  const id = requestId("resume", args);
  if (id === null) return;
  printOps(requestRetryResume("resume", root, id, { deps }));
}
