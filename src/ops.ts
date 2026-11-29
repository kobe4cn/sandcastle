// 运维命令（S10b，#279 的只读 status / runs / inspect、S10c，#280 的 cancel，ADR 0009「本地状态可丢、forge 为准」）。
// 都不连 forge、不加载项目配置，只碰本地文件：run.lock 租约（#278 的 readLease / leaseValid）、
// `.sandcastle/logs/deliveries/` 的当前状态与尝试历史、`.sandcastle/logs/events.jsonl` 的失败事件、产物清单
// （readManifest / verifyManifest，只读不 prune）。读不回的（文件缺失、JSON 损坏、字段不全）一律按「没有」，
// 不抛、不打印堆栈——本地视角，业务进度以票上的标记为准。`summarize` 是给测试用的纯汇总：返回结构化结果，
// 命令只做格式化；产物清单校验（要逐文件算 sha256）单独放在 `artifactChecks`，status / runs 不为它买单。
// cancel 是唯一写的：只有「该发请求」这一种结果写一个取消请求文件（`CANCEL_REQUESTS_DIR`，交给控制进程的
// 扫描定时器消费），其余结果一律不写、只提示——幂等，重复取消无害（#213 的决定）。
// Ops commands (the read-only status / runs / inspect of S10b #279, and cancel from S10c #280, ADR 0009 "local state
// may be lost, the forge wins"). None contacts the forge or loads the project config; local files only: the run.lock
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
import { localArtifactStore, verifyManifest, type ManifestCheck } from "./artifacts.ts";
import { listCurrentDeliveries, listDeliveryHistory, readDeliveryState, writeJsonAtomic, type DeliveryState } from "./delivery-state.ts";
import { EVENTS_FILE, FAILURE_CLASSES, type FailureClass, type FailureEvent } from "./events.ts";
import { leaseValid, readLease, type Lease, type LeaseDeps } from "./lease.ts";
import { runLockPath } from "./lifecycle.ts";
import { t } from "./term.ts";

/** summarize 的注入：hostname 覆盖本机名（readLease 和 leaseValid 都用它），lease 覆盖租约探测（照 LeaseDeps）。 / summarize's injections: hostname overrides this machine's name (both readLease and leaseValid see it), lease the lease probes (as LeaseDeps). */
export type OpsDeps = { lease?: LeaseDeps; hostname?: string };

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
  /** 每张票当前的交付状态（deliveries/*.json，按票号排）。 / Each ticket's current delivery state (deliveries/*.json, sorted by issue). */
  current: DeliveryState[];
  /** 尝试历史（deliveries/<票>/<交付>-<尝试>.json，按时间序：交付 ID 尾部时间戳、交付 ID、attempt，见 listDeliveryHistory）。 / The attempt history (deliveries/<issue>/<delivery>-<attempt>.json, chronological: the delivery id's tail timestamp, the delivery id, then attempt — see listDeliveryHistory). */
  history: AttemptRow[];
  /** events.jsonl 里全部能读的事件（含不属于任何交付的，如 enforce 拒绝启动）。 / Every readable event in events.jsonl (including ones tied to no delivery, e.g. an enforce block). */
  events: FailureEvent[];
};

const isStr = (v: unknown): v is string => typeof v === "string";
const fields = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);

/**
 * 事件行的校验：对象、at / phase / reason 是字符串、class 是 FAILURE_CLASSES 之一；可选的 evidence 是字符串、
 * exitCode 是有限数字、artifacts 是每项 manifestPath / sha 都是字符串的数组（外部输入先校验再用，不合格整行跳过）。
 * An event line's check: an object, string at / phase / reason, and one of FAILURE_CLASSES; the optional evidence a
 * string, exitCode a finite number, artifacts an array whose items all carry string manifestPath / sha (validate
 * external input before use; a failing line is skipped whole).
 */
function isFailureEvent(v: unknown): v is FailureEvent {
  const s = fields(v);
  if (s === null || !isStr(s.at) || !isStr(s.phase) || !isStr(s.reason)) return false;
  if (!(FAILURE_CLASSES as readonly unknown[]).includes(s.class)) return false;
  if (s.evidence !== undefined && !isStr(s.evidence)) return false;
  if (s.exitCode !== undefined && !(typeof s.exitCode === "number" && Number.isFinite(s.exitCode))) return false;
  if (s.artifacts !== undefined && !Array.isArray(s.artifacts)) return false;
  if (Array.isArray(s.artifacts) && !s.artifacts.every((a) => {
    const x = fields(a);
    return x !== null && isStr(x.manifestPath) && isStr(x.sha);
  })) return false;
  return true;
}

/**
 * 读全部失败事件：逐行 JSON.parse，坏行跳过，文件不在（或读不了）返回空数组。行序即写入序（追加写）。
 * Read every failure event: JSON.parse line by line, skipping broken ones; a missing (or unreadable) file gives an
 * empty array. Line order is write order (append-only).
 */
export function readEvents(root: string): FailureEvent[] {
  let text: string;
  try {
    text = readFileSync(join(root, EVENTS_FILE), "utf8");
  } catch {
    return [];
  }
  const out: FailureEvent[] = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (s === "") continue;
    try {
      const v: unknown = JSON.parse(s);
      if (isFailureEvent(v)) out.push(v);
    } catch {
      // 坏行跳过：事件是观测数据，丢一行不影响别的。 / Skip a broken line: events are observational data and one loss doesn't affect the rest.
    }
  }
  return out;
}

/**
 * 汇总（纯读，三个命令的数据源）：租约（readLease 解析、leaseValid 判有效）、当前交付状态、尝试历史（每行带上
 * 属于这次尝试的事件和最后失败类别）、全部事件。deps.hostname 同时作为 readLease 的本机名和 leaseValid 的默认
 * hostname，注入一个就能让两边看到同一台机器；deps.lease 原样传给 leaseValid（不调 acquireRunLock /
 * refreshHeartbeat——它们会建锁、写心跳）。
 * The summary (pure reads, the three commands' data source): the lease (parsed by readLease, judged by leaseValid),
 * the current delivery states, the attempt history (each row carrying its attempt's events and last failure class),
 * and every event. deps.hostname serves as both readLease's local host and leaseValid's default hostname, so one
 * injection makes both sides see the same machine; deps.lease goes to leaseValid as is (acquireRunLock /
 * refreshHeartbeat are never called — they create the lock and write heartbeats).
 */
export function summarize(root: string, deps: OpsDeps = {}): OpsSummary {
  const localHost = deps.hostname ?? hostname();
  let lease: Lease | null = null;
  try {
    lease = readLease(readFileSync(runLockPath(root), "utf8"), localHost);
  } catch {
    // 文件不在或读不了：没有租约（按「没有」显示）。 / Missing or unreadable file: no lease (shown as "none").
  }
  const leaseDeps: LeaseDeps = { ...deps.lease, hostname: deps.lease?.hostname ?? (() => localHost) };
  const events = readEvents(root);
  return {
    lease: { lease, valid: lease !== null && leaseValid(lease, leaseDeps) },
    current: listCurrentDeliveries(root),
    history: listDeliveryHistory(root).map((state) => {
      // 只挂票、交付、尝试号都对得上的；没带尝试号的事件（如有）留给 inspect 按交付整段看。
      // Only events matching the issue, delivery and attempt attach; one without an attempt number (if any) is left for inspect's whole-delivery view.
      const mine = events.filter((e) => e.issue === state.issue && e.delivery === state.delivery && e.attempt === state.attempt);
      return { state, events: mine, lastFailureClass: mine.at(-1)?.class };
    }),
    events,
  };
}

/**
 * 一份交付状态里记的产物清单逐个校验（inspect 用）：目录取 manifestPath 的 dirname，readManifest 读回、
 * verifyManifest 校验；读不了按失败算（不抛）。只读，不调 store.prune / writeManifest。
 * Verify each manifest a delivery state records (for inspect): the directory is manifestPath's dirname, read back by
 * readManifest and checked by verifyManifest; unreadable counts as a failure (never a throw). Read-only — store.prune /
 * writeManifest are never called.
 */
export function artifactChecks(root: string, state: DeliveryState): { manifestPath: string; sha: string; check: ManifestCheck }[] {
  const store = localArtifactStore(root);
  return (state.artifacts ?? []).map((a) => {
    const dir = dirname(a.manifestPath);
    let check: ManifestCheck;
    try {
      check = verifyManifest(dir, store.readManifest(dir));
    } catch {
      check = { ok: false, reason: "manifest unreadable" };
    }
    return { manifestPath: a.manifestPath, sha: a.sha, check };
  });
}

/** 空串（旧格式租约的 startedAt / heartbeatAt）显示成「没有」。 / An empty string (an old-format lease's startedAt / heartbeatAt) shows as "none". */
const orNone = (v: string | undefined): string => (v === undefined || v === "" ? t("没有", "none") : v);

/** 租约两行：有没有有效的控制进程、pid、host、最后心跳。 / The lease's two lines: whether a control process holds, its pid, host and last heartbeat. */
function leaseLines(l: { lease: Lease | null; valid: boolean }): string[] {
  if (l.lease === null)
    return [t("  没有租约（run.lock 缺失或读不了），看不到在跑的控制进程。", "  No lease (run.lock missing or unreadable); no control process to report.")];
  const verdict = l.valid ? t("有效", "valid") : t("无效（pid 已死或被复用，下一次启动可接管）", "invalid (the pid is dead or reused; the next start may take it over)");
  return [
    `  ${l.valid ? "✓" : "✗"} ${t("控制进程", "control process")}: pid ${l.lease.pid} @ ${l.lease.host} (${verdict})`,
    `    ${t("拿锁", "acquired")}: ${orNone(l.lease.startedAt)}, ${t("最近心跳", "last heartbeat")}: ${orNone(l.lease.heartbeatAt)}`,
  ];
}

/**
 * 每张票当前的交付 / 尝试 / 阶段 / 结果（status 的票清单）。 / Each ticket's current delivery / attempt /
 * phase / result (status's ticket list).
 */
function currentLines(current: DeliveryState[]): string[] {
  if (current.length === 0) return [t("  （没有本地状态）", "  (no local state)")];
  return current.map((d) => `  #${d.issue} ${t("交付", "delivery")} ${d.delivery} ${t("尝试", "attempt")} ${d.attempt}/${d.attempts} ${t("阶段", "phase")} ${d.phase} ${d.phaseResult}`);
}

/** 一次尝试一行：票号、交付 ID、尝试号、阶段、结果、最后一条失败事件的类别。 / One attempt per line: issue, delivery id, attempt, phase, result, and the last failure event's class. */
function attemptLine(row: AttemptRow): string {
  const cls = row.lastFailureClass ?? "-";
  return `  #${row.state.issue} ${row.state.delivery} ${t("尝试", "attempt")} ${row.state.attempt} ${row.state.phase} ${row.state.phaseResult} ${t("失败类别", "failure class")} ${cls}`;
}

/**
 * `sandpipe status`：控制进程租约（有没有有效的控制进程、pid、host、最后心跳）+ 每张票当前的交付 / 尝试 / 阶段 / 结果。
 * `sandpipe status`: the control-process lease (whether one holds, its pid, host, last heartbeat) plus each ticket's
 * current delivery / attempt / phase / result.
 */
export function status(_args: readonly string[], root = process.cwd()): void {
  const s = summarize(root);
  const lines = [
    t("本地视角：只读本地文件，业务进度以票上的标记为准（ADR 0009）。", "Local view: local files only; business progress is what the marks on the tickets say (ADR 0009)."),
    t("控制进程租约：", "Control-process lease:"),
    ...leaseLines(s.lease),
    t("票（当前的交付 / 尝试 / 阶段 / 结果）：", "Tickets (current delivery / attempt / phase / result):"),
    ...currentLines(s.current),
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
 * `sandpipe inspect <交付 ID>`：这个交付的各次尝试、events.jsonl 里属于它的失败事件、产物清单路径和校验结果。
 * 找不到交付时提示（中英）并以退出码 1 结束（照 doctor 的写法用 process.exitCode，不 process.exit——留默认
 * 0 的出口给别的路径）。
 * `sandpipe inspect <delivery id>`: this delivery's attempts, its failure events in events.jsonl, and its manifest
 * paths with their verification results. An unknown delivery prints a note (zh / en) and ends with exit code 1
 * (process.exitCode as doctor does, not process.exit — the default-0 exit stays for the other paths).
 */
export function inspect(args: readonly string[], root = process.cwd()): void {
  const id = args[0];
  if (id === undefined || id === "") {
    console.error(t("要给一个交付 ID（sandpipe runs 里能看到），如 sandpipe inspect 258-20261129040735", "A delivery id is required (see sandpipe runs), e.g. sandpipe inspect 258-20261129040735"));
    process.exitCode = 1;
    return;
  }
  const s = summarize(root);
  const rows = s.history.filter((r) => r.state.delivery === id);
  if (rows.length === 0) {
    console.error(t(`找不到交付 ${id} 的本地记录（本地视角，读不回就当没有）。`, `No local record of delivery ${id} (local view: unreadable counts as none).`));
    process.exitCode = 1;
    return;
  }
  const lines = [t(`交付 ${id}（#${rows[0].state.issue}，本地视角）：`, `Delivery ${id} (#${rows[0].state.issue}, local view):`)];
  for (const row of rows) {
    lines.push(`  ${t("尝试", "attempt")} ${row.state.attempt}/${row.state.attempts} ${t("阶段", "phase")} ${row.state.phase} ${row.state.phaseResult}`);
    for (const a of artifactChecks(root, row.state)) {
      const verdict = a.check.ok ? t("校验通过", "verified") : a.check.reason;
      lines.push(`    ${a.check.ok ? "✓" : "✗"} ${t("产物清单", "artifact manifest")} ${a.manifestPath} (${verdict})`);
    }
  }
  // 属于这个交付的事件单独一节、每条只出现一次（挂到哪个尝试行会重复 N 遍）；行里自带尝试号，没带的显示 -。
  // The delivery's events get their own section and each appears exactly once (attaching them to an attempt row would
  // repeat them N times); a line carries its own attempt number, "-" when it has none.
  const mine = s.events.filter((e) => e.issue === rows[0].state.issue && e.delivery === id);
  if (mine.length > 0) lines.push(`  ${t("失败事件（按写入序）：", "Failure events (in write order):")}`);
  for (const ev of mine) {
    const evidence = ev.evidence === undefined ? "" : ` | ${ev.evidence}`;
    lines.push(`    ${t("失败事件", "failure event")} ${ev.at} ${t("尝试", "attempt")} ${ev.attempt ?? "-"} ${ev.phase} ${ev.class}: ${ev.reason}${evidence}`);
  }
  console.log(lines.join("\n"));
}

/** 取消请求目录（S10c，#280，#213 定的请求文件机制、无 IPC）：CLI 的 cancel 写 `cancel-<交付 ID>`，控制进程的扫描定时器消费。 / The cancel-request directory (S10c, #280; the request-file mechanism decided in #213, no IPC): cancel writes `cancel-<delivery id>`, consumed by the control process's scan timer. */
export const CANCEL_REQUESTS_DIR = ".sandcastle/logs/requests";

/**
 * cancel 的判定（纯函数，S10c，#280）：找不到交付 → `absent`（退出码 1）；当前状态已是别的交付（有更新的）、
 * 已结束（phase 为 ended）、已取消（phaseResult 为 cancelled）或请求文件已存在 → `already`（幂等：退出码 0、
 * 不写）；租约无效（没有在跑的控制进程）→ `idle`（退出码 0、不写）；其余 → `request`（写请求文件）。current
 * 读不回（null）不满足任何 already 条件、照常往下判——写出的请求文件对不上在跑的票时会被控制进程的扫描删掉，无害。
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

/**
 * `sandpipe cancel <交付 ID>`（S10c，#280）：停这个交付的当前尝试、保留证据（分支、产物、日志、交付状态都不删；worktree
 * 有未提交改动才留，干净的由库回收）。照 inspect 的读法找票号（history 里同一交付的第一行），当前状态用 readDeliveryState、租约用
 * summarize 的判定，交给 `cancelDecision` 出结果；只有 `request` 写请求文件（原子写、内容含请求时间），由控制
 * 进程的扫描定时器消费——abort 该票的 AbortController，中止后由 start 的取消分支收尾。不连 forge、不加载项目配置。
 * `sandpipe cancel <delivery id>` (S10c, #280): stop this delivery's current attempt, keeping the evidence (branch,
 * artifacts, logs and the delivery state are all kept; the worktree stays only with uncommitted changes, a clean one is reclaimed by the library). The issue is found as inspect does (the first history
 * row of the same delivery), the current state via readDeliveryState and the lease via summarize's verdict, all handed
 * to `cancelDecision`; only `request` writes the request file (atomic, with the request time) for the control process's
 * scan timer to consume — aborting the ticket's AbortController, with start's cancel branch wrapping up afterwards.
 * No forge, no project config.
 */
export function cancel(args: readonly string[], root = process.cwd(), deps: OpsDeps = {}): void {
  const id = args[0];
  if (id === undefined || id === "") {
    console.error(t("要给一个交付 ID（sandpipe runs 里能看到），如 sandpipe cancel 258-20261129040735", "A delivery id is required (see sandpipe runs), e.g. sandpipe cancel 258-20261129040735"));
    process.exitCode = 1;
    return;
  }
  const s = summarize(root, deps);
  // 先按尝试历史找；历史没有（尝试历史出现之前的交付只有当前状态）再看当前状态。
  // Look in the attempt history first; failing that (deliveries from before attempt history only have a current state), the current states.
  const rows = s.history.filter((r) => r.state.delivery === id);
  const issue = rows[0]?.state.issue ?? s.current.find((c) => c.delivery === id)?.issue;
  const current = issue === undefined ? null : readDeliveryState(root, issue);
  const requestFile = join(root, CANCEL_REQUESTS_DIR, `cancel-${id}`);
  switch (cancelDecision(current, id, issue !== undefined, s.lease.valid, existsSync(requestFile))) {
    case "absent":
      console.error(t(`找不到交付 ${id} 的本地记录（本地视角，读不回就当没有）。`, `No local record of delivery ${id} (local view: unreadable counts as none).`));
      process.exitCode = 1;
      return;
    case "already":
      console.log(t(`交付 ${id} 已经取消或已经结束，无需再取消。`, `Delivery ${id} is already cancelled or ended; nothing to cancel.`));
      return;
    case "idle":
      console.log(t("没有在跑的 sandpipe，当前没有尝试在跑。", "No sandpipe is running; no attempt is in progress."));
      return;
    case "request":
      writeJsonAtomic(requestFile, { delivery: id, requestedAt: new Date().toISOString() });
      console.log(t(`已请求取消交付 ${id}：控制进程会在几秒内中止这次尝试（证据保留）。`, `Cancellation of delivery ${id} requested: the control process aborts this attempt within seconds (evidence kept).`));
      return;
  }
}
