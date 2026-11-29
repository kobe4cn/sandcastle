// 控制进程租约（S10a，#278）：`.sandcastle/logs/run.lock` 从「只有 pid」升级成一份租约——pid、host、
// 进程启动时间（procStart）、拿锁时间、最近心跳。有效性判断防两类错误接管：PID 重用（pid 活着但已经是
// 别的进程）和另一台机器上的控制进程（多机调度是非目标，一律不接管，fail-closed）。heartbeatAt 只作展示
// 和后续 gc 报告，永不作为接管依据——进程活着但卡住也不接管。旧格式（文件里只有一个 pid 数字）照旧能读，
// 按「同 host、procStart 未知」处理。
// 纯函数和带注入的函数放在这里（同 lifecycle.ts 的约定），main.ts 只接线。
// The control-process lease (S10a, #278): `.sandcastle/logs/run.lock` is upgraded from a bare pid to a lease —
// pid, host, process start time (procStart), acquisition time, latest heartbeat. Validity guards against two
// wrong takeovers: PID reuse (the pid is alive but is another process now) and a control process on another
// machine (multi-host scheduling is a non-goal; never taken over — fail-closed). heartbeatAt is display and
// future-gc-report material only, never a takeover criterion — a live but stuck process isn't taken over either.
// The old format (a bare pid number in the file) still reads, as "same host, unknown procStart".
// Pure and injectable functions live here (as in lifecycle.ts); main.ts only wires them up.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { pidAlive, type Run } from "./lifecycle.ts";
import { trySh } from "./shell.ts";
import { writeJsonAtomic } from "./delivery-state.ts";

/**
 * 一份运行租约：pid、host、进程启动时间（识别 PID 重用）、拿锁时间、最近心跳。时间都是 ISO 串。
 * A run lease: pid, host, process start time (to catch PID reuse), acquisition time, latest heartbeat. Times are ISO strings.
 */
export type Lease = {
  pid: number;
  host: string;
  /** 持有进程的启动时间（Linux 是 /proc stat 第 22 字段的滴答数，macOS 是 ps 的 lstart 串）；取不到不带。 / The holder's start time (Linux: /proc stat field 22 in ticks; macOS: the ps lstart string); absent when unavailable. */
  procStart?: string;
  startedAt: string;
  heartbeatAt: string;
};

/** 判断与写租约要用的探测，测试全可注入。 / The probes used to judge and write leases; all injectable for tests. */
export type LeaseDeps = {
  /** pid 活不活。 / Whether a pid is alive. */
  alive?: (pid: number) => boolean;
  /** pid 的进程启动时间。 / A pid's process start time. */
  procStart?: (pid: number) => string | undefined;
  hostname?: () => string;
  now?: () => Date;
};

/** 心跳间隔（main.ts 的 setInterval 用）：只刷 heartbeatAt，不参与接管判断。 / The heartbeat interval (for main.ts's setInterval): only refreshes heartbeatAt, never part of the takeover decision. */
export const LEASE_HEARTBEAT_MS = 30_000;

/**
 * 进程启动时间：Linux 读 `/proc/<pid>/stat` 第 22 字段（自启动的时钟滴答；comm 里可有空格和括号，所以从最后一个
 * `)` 之后切开，剩余部分的首字段是第 3 字段 state）；读不到（macOS、别的平台或进程已不在）跑 `ps -o lstart=`。
 * 取不到返回 undefined——调用方退回只看 pid 活不活。ps 固定在 `LC_ALL=C`、`TZ=UTC0` 下跑：lstart 的输出跟着调用者的
 * 语言环境和时区变，写租约和判租约的两个进程环境不同（launchd 拉起没设 LANG、终端设了 zh_CN）时同一个活进程会得到
 * 两个字符串，被误判成 PID 复用而接管；固定环境后两边格式一致。
 * A process's start time: on Linux, field 22 of `/proc/<pid>/stat` (clock ticks since boot; comm may contain spaces
 * and parens, so cut after the last `)` — the first remaining field is field 3, state); when that fails (macOS,
 * other platforms, or the process is gone) run `ps -o lstart=`. Returns undefined when unavailable — callers fall
 * back to pid liveness alone. ps runs under fixed `LC_ALL=C` and `TZ=UTC0`: lstart's output follows the caller's
 * locale and time zone, so when the process writing the lease and the one checking it run in different environments
 * (launchd with no LANG vs a terminal with zh_CN) the same live process yields two strings and is wrongly taken over
 * as a reused PID; a fixed environment makes both sides format alike.
 */
export function procStartTime(pid: number, run: Run = trySh): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ticks = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
    return /^\d+$/.test(ticks ?? "") ? ticks : undefined;
  } catch {
    // 没有 /proc（macOS 等）或进程没了：走 ps。 / No /proc (macOS etc.) or the process is gone: try ps.
  }
  const r = run("env", ["LC_ALL=C", "TZ=UTC0", "ps", "-o", "lstart=", "-p", String(pid)], 10_000);
  const out = r.out.trim();
  return r.ok && out !== "" ? out : undefined;
}

/**
 * 读锁文件内容成一份租约：新的 JSON 格式直接读；旧格式（文件里只有一个 pid 数字）按「同 host、procStart 未知」
 * 处理；解析不了（垃圾、pid 不是正整数）返回 null，调用方照旧按垃圾接管。JSON 里缺 host 记成空串——空串永不
 * 等于本机，等于判成「别的机器」而不接管：宁可让人删锁，不错接管一个可能活着的进程。
 * Read lock-file contents as a lease: the new JSON format reads directly; the old format (a bare pid number) counts
 * as "same host, unknown procStart"; anything unparseable (garbage, a pid that isn't a positive integer) returns
 * null and the caller takes it over as with garbage today. A JSON body missing host is recorded as an empty string —
 * which never equals this machine, i.e. it reads as "another machine" and isn't taken over: better a human deleting
 * the lock than wrongly taking over a possibly live process.
 */
export function readLease(content: string, localHost: string): Lease | null {
  const text = content.trim();
  if (/^\d+$/.test(text)) return { pid: Number(text), host: localHost, startedAt: "", heartbeatAt: "" };
  let d: unknown;
  try {
    d = JSON.parse(text);
  } catch {
    return null;
  }
  const s = typeof d === "object" && d !== null ? (d as Record<string, unknown>) : null;
  if (s === null || typeof s.pid !== "number" || !Number.isInteger(s.pid) || s.pid <= 0) return null;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    pid: s.pid,
    host: str(s.host),
    procStart: typeof s.procStart === "string" && s.procStart !== "" ? s.procStart : undefined,
    startedAt: str(s.startedAt),
    heartbeatAt: str(s.heartbeatAt),
  };
}

/** 租约写成 JSON（writeJsonAtomic 原子写）；写不进抛给调用方。 / Writes the lease as JSON (atomically via writeJsonAtomic); errors go to the caller. */
export function writeLease(path: string, lease: Lease): void {
  writeJsonAtomic(path, lease);
}

/**
 * 租约还有没有效（别人能不能接管走）：
 * - host 不是本机：一律有效。锁可能来自另一台机器（共享盘），多机调度是非目标，fail-closed 不接管。
 * - 同 host：pid 死了，或 pid 活着但进程启动时间和租约里记的不同（PID 被复用）→ 无效，可接管。
 * - 取不到 procStart（平台不支持、读失败）或租约里没记：退回只看 pid 活不活（老行为）。
 * heartbeatAt 不参与判断。
 * Whether a lease still holds (whether someone else may take it over):
 * - A different host: always valid. The lock may have come from another machine (a shared disk); multi-host
 *   scheduling is a non-goal — fail-closed, never taken over.
 * - Same host: a dead pid, or a live pid whose process start time differs from the recorded one (PID reuse) →
 *   invalid, may be taken over.
 * - Without a procStart (unsupported platform, read failure, or not recorded): fall back to pid liveness alone
 *   (the old behavior).
 * heartbeatAt never counts.
 */
export function leaseValid(lease: Lease, deps: LeaseDeps = {}): boolean {
  if (lease.host !== (deps.hostname?.() ?? hostname())) return true;
  if (!(deps.alive ?? pidAlive)(lease.pid)) return false;
  const mine = (deps.procStart ?? procStartTime)(lease.pid);
  // 任一边没有 procStart 就比不了：退回 pid 判断（活着即有效）。 / Without a procStart on either side there's nothing to compare: pid liveness decides (alive means valid).
  if (lease.procStart === undefined || mine === undefined) return true;
  return lease.procStart === mine;
}

/**
 * 租约持有者的标识（进交付状态的 resource.owner，重连与回收用）：`host:pid`，带 procStart 时再拼上——
 * 它是唯一能把 PID 重用区分开的字段。
 * The lease holder's identity (for resource.owner in the delivery state, for reconnect and reclaim): `host:pid`,
 * plus procStart when present — the one field that tells PID reuse apart.
 */
export function leaseOwner(lease: Lease): string {
  return lease.procStart === undefined ? `${lease.host}:${lease.pid}` : `${lease.host}:${lease.pid}:${lease.procStart}`;
}

/**
 * 交付状态里的 resource（S10a，#278）：沙箱 provider、租约标识和这份租约的心跳。调用方每次都要传现取的租约
 * （`runLock.lease`），心跳会换掉租约对象，留启动时的快照会让 heartbeatAt 停在启动那一刻。
 * The delivery state's resource (S10a, #278): the sandbox provider, the lease identity and this lease's heartbeat.
 * Callers must pass the lease fetched fresh each time (`runLock.lease`) — heartbeats swap the lease object, so a
 * snapshot taken at startup would freeze heartbeatAt at that moment.
 */
export function leaseResource(lease: Lease, providerId: string): { providerId: string; owner: string; heartbeatAt: string } {
  return { providerId, owner: leaseOwner(lease), heartbeatAt: lease.heartbeatAt };
}

/**
 * 刷一次心跳：文件里还是这份租约（pid、host、startedAt 都对得上）时把 heartbeatAt 更新成 now 并原子写回，
 * 返回更新后的租约；文件没了、读不了或已经是别人的，返回 null、不动文件——读不了就当不是自己的（fail-closed），
 * 绝不覆盖别人的锁。写失败抛给调用方（只警告，不影响运行）。
 * Refresh the heartbeat once: when the file still holds this lease (pid, host and startedAt all match), update
 * heartbeatAt to now and write it back atomically, returning the updated lease; when the file is gone, unreadable
 * or already someone else's, return null without touching it — unreadable counts as not ours (fail-closed), and
 * another holder's lock is never stomped. Write failures go to the caller (warn only, never blocking the run).
 */
export function refreshHeartbeat(path: string, lease: Lease, deps: LeaseDeps = {}): Lease | null {
  let cur: Lease | null;
  try {
    cur = readLease(readFileSync(path, "utf8"), deps.hostname?.() ?? hostname());
  } catch {
    return null;
  }
  if (cur === null || cur.pid !== lease.pid || cur.host !== lease.host || cur.startedAt !== lease.startedAt) return null;
  const next: Lease = { ...lease, heartbeatAt: (deps.now?.() ?? new Date()).toISOString() };
  writeLease(path, next);
  return next;
}
