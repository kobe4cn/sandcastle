// 控制进程租约（S10a，#278）：`.sandcastle/logs/run.lock` 从「只有 pid」升级成一份租约——pid、host、
// 进程启动时间（procStart）、拿锁时间、最近心跳。有效性判断防两类错误接管：PID 重用（pid 活着但已经是
// 别的进程）和另一台机器上的控制进程（多机调度是非目标，一律不接管，fail-closed）。同一台机器的判定
// （#483）先比稳定的本机标识（machineId：Linux 的 /etc/machine-id、macOS 的 IOPlatformUUID），任一边
// 没有才退回比 hostname——macOS 的 hostname 会随网络 / 共享名变，只比它会把本机的死锁当成别的机器的。
// heartbeatAt 只作展示和后续 gc 报告，永不作为接管依据——进程活着但卡住也不接管。旧格式（文件里只有
// 一个 pid 数字）照旧能读，按「同 host、procStart 未知」处理。
// 纯函数和带注入的函数放在这里（同 lifecycle.ts 的约定），main.ts 只接线。
// The control-process lease (S10a, #278): `.sandcastle/logs/run.lock` is upgraded from a bare pid to a lease —
// pid, host, process start time (procStart), acquisition time, latest heartbeat. Validity guards against two
// wrong takeovers: PID reuse (the pid is alive but is another process now) and a control process on another
// machine (multi-host scheduling is a non-goal; never taken over — fail-closed). Whether two leases sit on the
// same machine (#483) compares a stable machine identity first (machineId: Linux's /etc/machine-id, macOS's
// IOPlatformUUID), falling back to hostname only when either side lacks it — macOS's hostname changes with the
// network and sharing name, so hostname alone would read this machine's dead lock as another machine's.
// heartbeatAt is display and future-gc-report material only, never a takeover criterion — a live but stuck process
// isn't taken over either. The old format (a bare pid number in the file) still reads, as "same host, unknown procStart".
// Pure and injectable functions live here (as in lifecycle.ts); main.ts only wires them up.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { pidAlive, RUN_LOCK_FILE, type Run } from "./lifecycle.ts";
import { t } from "./term.ts";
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
  /** 写锁机器的稳定标识（Linux 的 machine-id、macOS 的 IOPlatformUUID；取不到不带，旧锁也没有）——同机判断优先比它，缺了才比 hostname。 / The writing machine's stable identity (Linux's machine-id, macOS's IOPlatformUUID; absent when unavailable and on old leases) — the same-machine check compares it first, hostname only when it's missing. */
  machineId?: string;
  startedAt: string;
  heartbeatAt: string;
};

/** 判断与写租约要用的探测，测试全可注入。 / The probes used to judge and write leases; all injectable for tests. */
export type LeaseDeps = {
  /** pid 活不活。 / Whether a pid is alive. */
  alive?: (pid: number) => boolean;
  /** pid 的进程启动时间。 / A pid's process start time. */
  procStart?: (pid: number) => string | undefined;
  /** 本机的稳定标识（machineId）。 / This machine's stable identity (machineId). */
  machineId?: () => string | undefined;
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

/** 默认的文件读取（真实机器）。 / The default file read (a real machine). */
const readText = (p: string): string => readFileSync(p, "utf8");

/** 默认注入的结果缓存：{ value } 只在第一次真正取过才有（undefined 的结果也缓存）。 / The default injections' cache: { value } exists only after the first real fetch (an undefined result is cached too). */
let machineIdCache: { value: string | undefined } | undefined;

const computeMachineId = (run: Run, read: (path: string) => string): string | undefined => {
  for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const v = read(p).trim();
      if (v !== "") return v;
    } catch {
      // 没有这个文件（macOS 等）：看下一个来源。 / No such file (macOS etc.): try the next source.
    }
  }
  const r = run("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], 10_000);
  const uuid = /"IOPlatformUUID"\s*=\s*"([^"]*)"/.exec(r.out)?.[1]?.trim();
  return r.ok && uuid !== undefined && uuid !== "" ? uuid : undefined;
};

/**
 * 稳定的本机标识（#483）：依次读 `/etc/machine-id`、`/var/lib/dbus/machine-id`（Linux；macOS 没有），都没有
 * 再跑 `ioreg -rd1 -c IOPlatformExpertDevice` 取 `"IOPlatformUUID" = "..."`（macOS）。trim 后非空才算，都取不到
 * 返回 undefined（调用方退回比 hostname）。模块级缓存只用于默认注入的调用——ioreg 要几十毫秒，
 * `acquireRunLock` 和 `leaseValid` 都会取；测试注入自己的 run / read 时不走缓存，也不会读到宿主机。
 * 容器 / 克隆镜像的 machine-id 可能为空或多台共用：空值当缺失；共用时理论上会把别的机器的锁当成同机，但
 * 接管还要求 pid 已死（或被复用）才发生，且运行锁只在各自机器的仓库目录里，影响有限。
 * A stable machine identity (#483): read `/etc/machine-id`, then `/var/lib/dbus/machine-id` (Linux; absent on
 * macOS); when both fail run `ioreg -rd1 -c IOPlatformExpertDevice` for `"IOPlatformUUID" = "..."` (macOS). Only
 * non-empty-after-trim counts; when nothing works return undefined (callers fall back to hostname). The module-level
 * cache applies only to calls with the default injections — ioreg takes tens of milliseconds and both
 * `acquireRunLock` and `leaseValid` ask for it; tests injecting their own run / read bypass the cache and never
 * touch the host machine. A container / cloned image's machine-id may be empty or shared by several machines: empty
 * counts as missing; when shared, another machine's lock could in theory read as this machine's, but takeover still
 * requires a dead (or reused) pid, and run locks live in each machine's own repo directory — the exposure is limited.
 */
export function machineId(run: Run = trySh, read: (path: string) => string = readText): string | undefined {
  // 缓存只认默认注入（真实机器）；注入版每次现算，测试因此不受缓存影响。 / The cache covers only the default
  // injections (a real machine); injected ones recompute, so tests are never affected by the cache.
  if (run === trySh && read === readText) {
    if (machineIdCache === undefined) machineIdCache = { value: computeMachineId(run, read) };
    return machineIdCache.value;
  }
  return computeMachineId(run, read);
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
    machineId: typeof s.machineId === "string" && s.machineId !== "" ? s.machineId : undefined,
    startedAt: str(s.startedAt),
    heartbeatAt: str(s.heartbeatAt),
  };
}

/** 租约写成 JSON（writeJsonAtomic 原子写）；写不进抛给调用方。 / Writes the lease as JSON (atomically via writeJsonAtomic); errors go to the caller. */
export function writeLease(path: string, lease: Lease): void {
  writeJsonAtomic(path, lease);
}

/**
 * 是不是同一台机器（#483）：租约带了本机标识（machineId）就先比它——两边都有时以它为准（相同即同机，
 * hostname 变了也算；不同即别的机器，hostname 相同也算），任一边没有才退回比 hostname。macOS 的 hostname
 * 会随网络 / 共享名变，只比 hostname 会把本机的死锁当成别的机器的而不接管。本机标识只在租约带 machineId
 * 时才去取（ioreg 要几十毫秒），旧锁不多花这笔。
 * Same machine or not (#483): when the lease carries a machine identity (machineId) compare that first — with it
 * on both sides it decides (equal means the same machine even with a changed hostname; unequal means another
 * machine even with an equal hostname); only when either side lacks it does the comparison fall back to hostname.
 * macOS's hostname changes with the network and sharing name, so hostname alone would read this machine's dead lock
 * as another machine's and never take it over. The local identity is fetched only when the lease has a machineId
 * (ioreg takes tens of milliseconds); old leases never pay for it.
 */
export function sameMachine(lease: Lease, deps: LeaseDeps = {}): boolean {
  if (lease.machineId !== undefined) {
    const mine = (deps.machineId ?? machineId)();
    // 两边都有 machineId 才比得出：以它为准，hostname 不再参与。 / Comparable only with a machineId on both
    // sides: it decides and hostname drops out.
    if (mine !== undefined) return lease.machineId === mine;
  }
  return lease.host === (deps.hostname?.() ?? hostname());
}

/**
 * 租约还有没有效（别人能不能接管走）：
 * - 不是本机（sameMachine：先比本机标识，缺了比 hostname）：一律有效。锁可能来自另一台机器（共享盘），
 *   多机调度是非目标，fail-closed 不接管。
 * - 同机：pid 死了，或 pid 活着但进程启动时间和租约里记的不同（PID 被复用）→ 无效，可接管。
 * - 取不到 procStart（平台不支持、读失败）或租约里没记：退回只看 pid 活不活（老行为）。
 * heartbeatAt 不参与判断。
 * Whether a lease still holds (whether someone else may take it over):
 * - Not this machine (sameMachine: the machine identity first, hostname when it's missing): always valid. The lock
 *   may have come from another machine (a shared disk); multi-host scheduling is a non-goal — fail-closed, never
 *   taken over.
 * - Same machine: a dead pid, or a live pid whose process start time differs from the recorded one (PID reuse) →
 *   invalid, may be taken over.
 * - Without a procStart (unsupported platform, read failure, or not recorded): fall back to pid liveness alone
 *   (the old behavior).
 * heartbeatAt never counts.
 */
export function leaseValid(lease: Lease, deps: LeaseDeps = {}): boolean {
  if (!sameMachine(lease, deps)) return true;
  if (!(deps.alive ?? pidAlive)(lease.pid)) return false;
  const mine = (deps.procStart ?? procStartTime)(lease.pid);
  // 任一边没有 procStart 就比不了：退回 pid 判断（活着即有效）。 / Without a procStart on either side there's nothing to compare: pid liveness decides (alive means valid).
  if (lease.procStart === undefined || mine === undefined) return true;
  return lease.procStart === mine;
}

/**
 * 拿不到运行锁时的报错文案（#483 起从 main.ts 抽成纯函数，中英文案都在这里测）：带持有者的 pid、host 和那次
 * 运行的启动时间；持有者没有本机标识（旧锁）且 host 和本机 hostname 不同时，末尾补一句「若确认是本机的旧锁
 * （hostname 可能变过），删掉 run.lock」——macOS 的 hostname 会变，这种情况没法自动判定同机，只能让人删。
 * RUN_LOCK_FILE 从 lifecycle.ts 导入：lease.ts 和 lifecycle.ts 本就互相引用（pidAlive / leaseValid），这里只在
 * 调用时取值，不引入新的求值顺序问题。
 * The startup error when the run lock can't be taken (a pure function since #483, so both languages are tested
 * here): the holder's pid, host and the run's start time; when the holder carries no machine identity (an old
 * lease) and its host differs from this machine's hostname, a closing hint is appended — "if you're sure this is a
 * stale lock from this machine (its hostname may have changed), delete run.lock": macOS hostnames change, and
 * without a machine identity sameness can't be decided automatically, so a human deletes it. RUN_LOCK_FILE comes
 * from lifecycle.ts: lease.ts and lifecycle.ts already import each other (pidAlive / leaseValid), and it's only
 * read at call time, adding no evaluation-order trouble.
 */
export function lockHeldMessage(holder: Lease | undefined, pid: number, deps: LeaseDeps = {}): string {
  let zhDesc = "";
  let enDesc = "";
  if (holder !== undefined) {
    zhDesc = `，host ${holder.host}`;
    enDesc = `, host ${holder.host}`;
    if (holder.startedAt !== "") {
      zhDesc += `，那次运行启动于 ${holder.startedAt}`;
      enDesc += `, that run started at ${holder.startedAt}`;
    }
  }
  // 只有「没有本机标识 + hostname 不同」才补删锁提示：带标识的锁能自动判定，同 hostname 的锁本来就能接管。 / The
  // delete-lock hint only for "no machine identity + a different hostname": leases with an identity are decided
  // automatically, same-hostname ones are already takeable.
  const hint = holder !== undefined && holder.machineId === undefined && holder.host !== (deps.hostname?.() ?? hostname());
  return t(
    `这个仓库里已经有一个 sandpipe 在跑（pid ${pid}${zhDesc}）。等它结束或停掉它再运行；确认没有在跑的话删掉 ${RUN_LOCK_FILE}` +
      (hint ? `。若确认是本机的旧锁（hostname 可能变过），删掉 ${RUN_LOCK_FILE}` : ""),
    `Another sandpipe is already running in this repository (pid ${pid}${enDesc}). Wait for it to finish or stop it; if you're sure none is running, delete ${RUN_LOCK_FILE}` +
      (hint ? `. If you're sure this is a stale lock from this machine (its hostname may have changed), delete ${RUN_LOCK_FILE}` : ""),
  );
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
 * 交付记录的 owner 是不是已失效（#1159）：有有效租约时，owner 不是当前租约持有者即失效——拿到 run.lock 后一个
 * 目录只有一个控制器（ADR 0014），owner 记着别的控制器（它的进程已退出）或没有 resource 字段的老记录（undefined）
 * 都该收尾。整串比较，不按冒号拆：macOS 的 procStart 是带空格和冒号的 lstart 串，拆开就比不出整串相等。没有有效
 * 租约（current 为 null，或 leaseValid 判失效）时返回 false——这一种交给只读视图沿用 #1138 的 24 小时规则，控制器
 * 侧不凭「没有租约」收尾。
 * Whether a delivery record's owner is stale (#1159): with a valid lease, any owner other than the current lease
 * holder is stale — holding run.lock means one controller per directory (ADR 0014), so an owner recorded under another
 * controller (its process exited) or an old record without a resource field (undefined) should be closed out.
 * Whole-string comparison, never split on colons: macOS's procStart is an lstart string with spaces and colons, and
 * splitting would lose the whole-string equality. Without a valid lease (current null, or leaseValid says invalid) it
 * returns false — that case belongs to the read-only views' #1138 24-hour rule; the controller never closes out on a
 * missing lease alone.
 */
export function ownerStale(owner: string | undefined, current: Lease | null, deps: LeaseDeps = {}): boolean {
  if (current === null || !leaseValid(current, deps)) return false;
  return owner !== leaseOwner(current);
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
