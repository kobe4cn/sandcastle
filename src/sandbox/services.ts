// 共享服务容器（S07b、#210 之二；ADR 0011、受保护目录 src/sandbox/、ADR 0008）：控制进程启动时为声明了的服务各起一个容器，
// 接到项目网络上（internal 接 egress 的 internal 网络；default 建项目自建的普通 bridge 网络，沙箱也改接这张网），打归属 label，
// 就绪后经 stdin 做管理员初始化。密码只用 newPassword 生成、存内存、登记脱敏；postgres 的口令经 0600 的 --env-file 传入
//（#1247，命令行和 ps 里都看不到，只有宿主机 podman inspect 看得到，沙箱看不到），redis 的 ACL 文本经 stdin 送进容器，都不进命令行参数。
// 每议题租户（S07c）也在这里：createTenants / dropTenants 按议题建删租户（pg 的库加角色、redis 的 ACL 用户），SQL / ACL 文本同样经 stdin。
// Per-ticket tenants (S07c) also live here: createTenants / dropTenants create and drop a ticket's tenants (postgres database plus role,
// redis ACL user), with the SQL / ACL texts fed via stdin the same way.
// 每个议题独立实例（S07e、#318）也在这里：mode 为 perTicket 的服务不起共享容器，而是 createTenants 每次建租户时单独起一个容器
//（名字带租户名、label 加 issue / tenant / expires），就绪和管理员初始化都在这个容器里做，交付结束时整个容器 rm -f -v（连匿名卷，#465）。
// Per-ticket instances (S07e, #318) live here too: a service with mode "perTicket" gets no shared container — createTenants starts
// one container per tenant instead (name carries the tenant name, labels add issue / tenant / expires), readiness and admin init
// happen in that container, and the whole container is rm -f -v'd (anonymous volumes included, #465) when the delivery ends.
//
// Shared service containers (S07b, part of #210; ADR 0011, in the protected src/sandbox/ directory per ADR 0008): at control-process
// startup, one container per declared service, attached to the project network (internal joins the egress internal network; default
// creates a project-owned ordinary bridge network that sandboxes switch to as well), labeled for ownership, and initialized as admin via
// stdin once ready. Passwords come from newPassword, live in memory only and are registered for redaction; postgres receives its admin
// password via a 0600 --env-file (#1247 — hidden from the command line and ps, visible only to the host's podman inspect, not to
// sandboxes) and redis gets its ACL text via stdin — neither ever lands on a command line.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import {
  newPassword, pgDropSql, pgInitSql, pgTenantSql, redisDropAcl, redisInitAcl, redisTenantAcl, tenantEnv, tenantName,
  type ResolvedServices, type ServiceKind,
} from "../services.ts";
import { redactKnown, registerSecret } from "../redact.ts";
import { machineId } from "../lease.ts";
import { t } from "../term.ts";
import { withEnvFile } from "./env-file.ts";
import type { Run } from "../lifecycle.ts";
import { egressNames, type NetworkMode } from "./network.ts";

/**
 * podman 调用（network.ts:184 的 Podman 类型没导出，这里照抄一份，不改 network.ts）：返回 stdout，非零退出按错误拒绝。
 * A podman call (the Podman type at network.ts:184 isn't exported, so this is a copy — network.ts stays untouched): resolves stdout, rejects on a non-zero exit.
 */
export type Podman = (args: string[]) => Promise<string>;

/** 经 stdin 在容器里跑一条命令（默认实现见 execStdin，ensureServices / createTenants / dropTenants 里可注入）：timeoutMs 缺省 EXEC_STDIN_TIMEOUT_MS，实现到点应终止进程并以 ExecStdinTimeout 拒绝。 / Run a command in a container with stdin (default in execStdin; injectable in ensureServices / createTenants / dropTenants): timeoutMs defaults to EXEC_STDIN_TIMEOUT_MS; at the deadline an implementation should kill the process and reject with ExecStdinTimeout. */
export type ExecStdin = (container: string, argv: string[], input: string, timeoutMs?: number) => Promise<string>;

/** execStdin 的默认超时：30 秒（#917 的决定）。 / The default timeout for execStdin: 30 seconds (#917's decision). */
export const EXEC_STDIN_TIMEOUT_MS = 30_000;

/**
 * execStdin 超时（#917）：容器里的命令没在限额内退出——macOS 的 podman exec -i 偶发不把 stdin 的 EOF 传进容器，psql / redis-cli
 * 停在未结束的最后一行上不退出。带容器名和 argv 便于定位；不带 input（里面有租户密码和 AUTH）。措辞避开 lifecycle 的 TRANSIENT
 *（不出现 timed out / 命令超时 / early EOF），免得被当成瞬时错误整个议题重跑。
 * execStdin timeout (#917): the command in the container didn't exit within the limit — macOS's podman exec -i occasionally fails to pass
 * stdin's EOF into the container and psql / redis-cli stall on the unterminated last line forever. Carries the container and argv for
 * locating it, never the input (it holds tenant passwords and AUTH). The wording avoids lifecycle's TRANSIENT keywords ("timed out",
 * 命令超时 and "early EOF" never appear) so the failure isn't mistaken for a transient error and the ticket rerun.
 */
export class ExecStdinTimeout extends Error {
  override name = "ExecStdinTimeout";
  constructor(
    readonly container: string,
    readonly argv: string[],
    readonly ms: number,
  ) {
    super(t(
      `podman exec -i ${container} ${argv.join(" ")} ${ms / 1000} 秒内未退出，已终止`,
      `podman exec -i ${container} ${argv.join(" ")} did not exit within ${ms / 1000}s and was killed`,
    ));
  }
}

/** 服务容器和沙箱同接的网络：internal 复用 egress 的 internal 网络（服务已在那张网上、没有出网路由），default 用项目自建的 `sandpipe-svc-<路径 sha256 前 10 位>` 普通网络（和 egressNames 同一哈希写法）。 / The network service containers and sandboxes share: internal reuses the egress internal network (services sit on it already, no outbound route); default uses the project's own ordinary `sandpipe-svc-<first 10 hex of the path's sha256>` network (the same hash style as egressNames). */
export function serviceNetwork(hostRepoPath: string, mode: NetworkMode): string {
  if (mode === "internal") return egressNames(hostRepoPath).network;
  return `sandpipe-svc-${createHash("sha256").update(hostRepoPath).digest("hex").slice(0, 10)}`;
}

/** 服务容器名：`sandpipe-svc-<仓库哈希6>-<kind>-<pid>`，同仓库同 pid 只有一个。 / A service container's name: `sandpipe-svc-<repo hash 6>-<kind>-<pid>`; one per repo, pid and kind. */
export function serviceContainerName(repoHash6: string, kind: ServiceKind, pid: number): string {
  return `sandpipe-svc-${repoHash6}-${kind}-${pid}`;
}

/**
 * 归属 label（ADR 0011 的回收依据）：仓库、属主进程（`<pid>@<host>`）、服务种类。`sandpipe.expires` 本议题不打——共享容器靠属主回收。
 * machine（#628）是 `machineId()` 的稳定机器标识，macOS 上 hostname 会随网络变，回收判定先比它；取不到（undefined）就不打这个 label，
 * 旧容器没有它时 foreignServiceContainers 退回比 owner 里的 host。调用方显式传（ensureServices / createTenants 传 machineId()），
 * 缺省不打——测试因此不读宿主机的 machine-id。
 * Ownership labels (what recovery goes by, ADR 0011): repo, owning process (`<pid>@<host>`) and service kind. No `sandpipe.expires` here — shared
 * containers are recovered by owner. machine (#628) is `machineId()`'s stable identity — on macOS the hostname drifts with the network, so recovery
 * compares it first; when unavailable (undefined) the label is left off and foreignServiceContainers falls back to the host inside owner. Callers pass
 * it explicitly (ensureServices / createTenants hand in machineId()); the default leaves it off — tests therefore never read the host's machine-id.
 */
export function serviceLabels(repoHash6: string, kind: ServiceKind, pid: number, machine?: string | undefined): Record<string, string> {
  const labels: Record<string, string> = { "sandpipe.repo": repoHash6, "sandpipe.owner": `${pid}@${hostname()}`, "sandpipe.service": kind };
  if (machine !== undefined) labels["sandpipe.machine"] = machine;
  return labels;
}

/** 单个议题时长的默认值（runPolicy.timeouts.ticketS 没配时）：6 小时。 / The default per-ticket duration when runPolicy.timeouts.ticketS is unset: 6 hours. */
const DEFAULT_TICKET_S = 6 * 3600;
/** perTicket 容器 expires 的余量：单个议题时长之上再加 1 小时，免得门槛跑满整个议题时长的议题刚交付完容器就成遗留。 / The grace on a perTicket container's expires: 1 hour on top of the ticket duration, so a ticket that runs its full length doesn't leave a stale container the moment the delivery ends. */
const EXPIRES_GRACE_S = 3600;

/** perTicket 实例的容器名：`sandpipe-svc-<仓库哈希6>-<kind>-<租户名>`，沙箱用容器名当主机名访问（不打 --network-alias，两个议题的别名不会撞）。4 位议题号或 main 正好 63 字节（DNS 单段上限），更长的议题号会超。 / A perTicket instance's container name: `sandpipe-svc-<repo hash 6>-<kind>-<tenant>`; sandboxes reach it by the container name as host (no --network-alias, so two tickets never collide on one). A 4-digit issue or "main" lands exactly on 63 bytes (the DNS label limit); longer issues overflow. */
export function perTicketContainerName(repoHash6: string, kind: ServiceKind, tenant: string): string {
  return `sandpipe-svc-${repoHash6}-${kind}-${tenant}`;
}

/** perTicket 实例的 label：共享那三个（serviceLabels）之外再加 issue、tenant、expires——expires 是 now + 单个议题时长（ticketS，缺省 6 小时）+ 1 小时余量的 ISO 时间，到期后 staleServiceContainers 把它列进回收；machine 透传给 serviceLabels（#628）。 / A perTicket instance's labels: the three shared ones (serviceLabels) plus issue, tenant and expires — expires is the ISO time at now + the ticket duration (ticketS, 6 hours by default) + a 1-hour grace, and staleServiceContainers lists the container for recovery once past it; machine passes through to serviceLabels (#628). */
export function perTicketLabels(repoHash6: string, kind: ServiceKind, pid: number, o: { issue: string; tenant: string; now: Date; ticketS?: number; machine?: string | undefined }): Record<string, string> {
  return {
    ...serviceLabels(repoHash6, kind, pid, o.machine),
    "sandpipe.issue": o.issue,
    "sandpipe.tenant": o.tenant,
    "sandpipe.expires": new Date(o.now.getTime() + ((o.ticketS ?? DEFAULT_TICKET_S) + EXPIRES_GRACE_S) * 1000).toISOString(),
  };
}

/** 仓库路径的 sha256 前 6 位：容器名（serviceContainerName）和 `sandpipe.repo` label 共用，gc 和启动回收都按它认本仓库的容器。 / The first 6 hex of the repo path's sha256: shared by container names (serviceContainerName) and the `sandpipe.repo` label; gc and startup recovery both recognize this repo's containers by it. */
export function repoHash6(hostRepoPath: string): string {
  return createHash("sha256").update(hostRepoPath).digest("hex").slice(0, 6);
}

/** 一个服务容器的最小画像：容器名 + label，回收判定只用这两样。 / A service container's minimal portrait: name plus labels — all recovery judgments need just these two. */
export type ServiceContainer = { name: string; labels: Record<string, string> };

/**
 * 按归属 label 列出本仓库的服务容器（S07d、ADR 0011）：`podman ps -a --filter label=sandpipe.repo=<h> --format json`。
 * Run 是 lifecycle.ts 的同步执行器（gc 复用它跑 podman，别和本文件异步的 Podman 混）。ps 失败、JSON 解析不了或不是
 * 数组返回 null（调用方区别「查不到」和「没有」）；podman 对空结果打 `null`，按没有返回 `[]`。名字认 `Names` 数组里
 * 第一个字符串或 `Name` 字符串（两版输出都见过），取不出名字的项跳过；`Labels` 只收 string 值。
 * List this repo's service containers by their ownership label (S07d, ADR 0011): `podman ps -a --filter
 * label=sandpipe.repo=<h> --format json`. Run is lifecycle.ts's synchronous runner (gc reuses it for podman; don't mix it
 * with this file's async Podman). A failed ps, an unparsable JSON or a non-array returns null (so the caller can tell
 * "couldn't list" from "none"); podman prints `null` for an empty result, which counts as none (`[]`). The name is the
 * first string of `Names` or the `Name` string (both output shapes have been seen), items without one are skipped, and
 * `Labels` keeps only its string values.
 */
export function listServiceContainers(run: Run, hostRepoPath: string): ServiceContainer[] | null {
  const r = run("podman", ["ps", "-a", "--filter", `label=sandpipe.repo=${repoHash6(hostRepoPath)}`, "--format", "json"], 60_000);
  if (!r.ok) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.out);
  } catch {
    return null;
  }
  if (parsed === null) return [];
  if (!Array.isArray(parsed)) return null;
  const out: ServiceContainer[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const rec: Record<string, unknown> = item;
    const name = Array.isArray(rec.Names) ? rec.Names.find((n): n is string => typeof n === "string") : undefined;
    const final = name ?? (typeof rec.Name === "string" ? rec.Name : undefined);
    if (final === undefined) continue;
    const labels: Record<string, string> = {};
    if (typeof rec.Labels === "object" && rec.Labels !== null) {
      for (const [k, v] of Object.entries(rec.Labels as Record<string, unknown>)) {
        if (typeof v === "string") labels[k] = v;
      }
    }
    out.push({ name: final, labels });
  }
  return out;
}

/**
 * 纯函数：这批容器里哪些算本仓库的遗留（S07d、#317、ADR 0011）——`sandpipe.repo` 对得上本仓库，且满足任一条：
 * 带 `sandpipe.expires`（ISO 时间）且已过 `now`；或 owner 不是当前进程、且本仓库没有有效租约（删不得的就不列，
 * 调用方决定怎么报）。expires 解析不出按没过期留着（fail-closed）。别的仓库的一律不碰。
 * Pure: which of these containers count as this repo's leftovers (S07d, #317, ADR 0011) — `sandpipe.repo` matches this
 * repo and either it carries an `sandpipe.expires` (ISO) already past `now`, or its owner isn't the current process while
 * the repo has no valid lease (what mustn't be removed isn't listed; the caller decides how to report that). An unparsable
 * expiry counts as not expired (fail-closed). Another repo's containers are never touched.
 */
export function staleServiceContainers(containers: readonly ServiceContainer[], o: { repoHash: string; self: string; now: number; leaseValid: boolean }): ServiceContainer[] {
  return containers.filter((c) => {
    if (c.labels["sandpipe.repo"] !== o.repoHash) return false;
    const expires = Date.parse(c.labels["sandpipe.expires"] ?? "");
    if (!Number.isNaN(expires) && expires <= o.now) return true;
    return c.labels["sandpipe.owner"] !== o.self && !o.leaseValid;
  });
}

/**
 * 纯函数：这批遗留容器里哪些的属主在别的主机上（#628，#317 的报错判定）——容器和本机都带 machineId 时只比它
 * （相同即同机，hostname 变了也不算 foreign，macOS 的 hostname 会随网络在 `xxx.local` 和本地名之间切换），
 * 任一边没有才退回比 `sandpipe.owner` 里 `@` 后的 host（照 lease.ts 的 sameMachine 的顺序，但输入是容器不是租约）。
 * 判 foreign 的不动、报 foreignServiceError；不算 foreign 的同机遗留照旧由调用方回收。空字符串当没有（label 打出来
 * 一定非空，防御而已）。没有 owner 的容器 host 取不出来，按 foreign 处理。
 * Pure: which of these stale containers have their owner on another host (#628; what #317's error went by) — with a
 * machineId on both the container and this machine, only that decides (equal means the same machine, so a changed
 * hostname isn't foreign — macOS's hostname flips between `xxx.local` and the local name with the network); when either
 * side lacks it, the comparison falls back to the host after `@` in `sandpipe.owner` (sameMachine's order in lease.ts,
 * but the input here is a container, not a lease). Foreign ones are never removed — the caller raises
 * foreignServiceError; the rest are same-machine leftovers it reclaims as usual. An empty string counts as missing
 * (labels are never written empty; defensive only). A container without an owner has no host to read and counts as foreign.
 */
export function foreignServiceContainers(stale: readonly ServiceContainer[], here: { host: string; machine?: string | undefined }): ServiceContainer[] {
  return stale.filter((c) => {
    const machine = c.labels["sandpipe.machine"] ?? "";
    const mine = here.machine ?? "";
    if (machine !== "" && mine !== "") return machine !== mine;
    return (c.labels["sandpipe.owner"] ?? "").split("@")[1] !== here.host;
  });
}

/** 属主在别的主机上的报错（#628）：列出每个容器的名字和旧 owner、当前主机名，并说明本机改了主机名、旧进程不在时可以放心手动删。 / The error for owners on another host (#628): each container's name and old owner, the current host name, and that it's safe to remove them by hand when this machine's hostname changed and the old process is gone. */
export function foreignServiceError(foreign: readonly ServiceContainer[], host: string): string {
  return t(
    `本仓库的服务容器 ${foreign.map((c) => `${c.name}（owner ${c.labels["sandpipe.owner"] ?? "?"}）`).join("、")} 的属主在别的主机上，当前主机是 ${host}：这里删不掉、也不能和它共用项目网络。如果是本机改了主机名、旧进程也不在了，可以放心 podman rm -f <容器名> 后重试；否则确认那台机器没有在跑 sandpipe 再手动删除`,
    `This repo's service containers ${foreign.map((c) => `${c.name} (owner ${c.labels["sandpipe.owner"] ?? "?"})`).join(", ")} belong to another host (this machine is ${host}): they can't be removed here and the project network can't be shared with them. If this machine's hostname changed and the old process is gone, it's safe to podman rm -f <container> and retry; otherwise make sure that machine isn't running sandpipe before removing them by hand`,
  );
}

/**
 * 服务容器的 podman run 参数（纯函数，测试直接断言）：-d、--name、--network、--network-alias（沙箱里用 kind 当主机名访问）、
 * 每个 label 一条 --label、一条 --env-file（postgres 的 POSTGRES_PASSWORD 由调用方经 withEnvFile 写进 0600 文件从这里传，
 * #1247）；redis 不用默认命令，改跑不落盘的 `redis-server --save "" --appendonly no`（测试数据随容器删掉，别写进镜像层的卷）。
 * The podman run arguments for a service container (pure, asserted in tests): -d, --name, --network, --network-alias (sandboxes reach the
 * service by the kind as host name), one --label per label, one --env-file (postgres's POSTGRES_PASSWORD goes through here, written by the
 * caller into a 0600 file via withEnvFile, #1247); redis replaces the default command with the no-persistence `redis-server --save ""
 * --appendonly no` (test data dies with the container instead of landing in an image-layer volume).
 */
export function serviceRunArgs(o: { name: string; kind: ServiceKind; image: string; network: string; labels: Record<string, string>; /** 0600 的临时 env 文件（withEnvFile 生成）：POSTGRES_PASSWORD 不再以 -e K=V 出现在命令行里，ps 看不到凭据（#1247）。 / The 0600 temp env file (from withEnvFile): POSTGRES_PASSWORD no longer appears as -e K=V on the command line, so ps sees no credentials (#1247). */ envFile: string; /** 打 --network-alias <kind>（shared 的默认）：沙箱里用 kind 当 DNS 主机名访问；perTicket 用容器名访问，传 false 不打别名，免得两个议题的别名冲突。 / Emits --network-alias <kind> (the shared default): sandboxes reach a shared container by the kind as DNS host; a perTicket instance is reached by its container name and passes false so two tickets never collide on an alias. */ alias?: boolean }): string[] {
  return [
    "run", "-d", "--name", o.name,
    "--network", o.network, ...(o.alias === false ? [] : ["--network-alias", o.kind]),
    ...Object.entries(o.labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
    "--env-file", o.envFile,
    o.image,
    ...(o.kind === "redis" ? ["redis-server", "--save", "", "--appendonly", "no"] : []),
  ];
}

/**
 * 删一个服务容器的 argv（#462、#465）：`rm -f -v` 连匿名卷一起删——postgres / redis 官方镜像的 Dockerfile 都带 `VOLUME`，
 * `rm` 不带 `-v` 会留下无名卷，控制进程长期跑就在宿主机上泄漏。本文件三处删容器共用（startServices、createTenants 回滚、
 * dropTenants）；podman.ts 的退出钩子 / close 不引它（那边 argv 形状不同，用字面量）。
 * The argv to remove one service container (#462, #465): `rm -f -v` so anonymous volumes go too — the official postgres /
 * redis images' Dockerfiles all declare `VOLUME`, and an `rm` without `-v` leaves a nameless volume behind, leaking on the
 * host as the control process keeps running. Shared by this file's three removal sites (startServices, the createTenants
 * rollback, dropTenants); podman.ts's exit hook and close don't use it (their argv shapes differ, literals there).
 */
export function containerRmArgs(name: string): string[] {
  return ["rm", "-f", "-v", name];
}

/** 一次成功启动后的服务：network 是它们和沙箱同接的网络，containers 按服务种类给容器名、DNS 主机名（= --network-alias）和管理员密码（只列 shared 的；perTicket 的实例由 createTenants 按议题起、不在这里）。 / The services after one successful start: network is the one they share with sandboxes; containers maps each kind to its name, DNS host (= --network-alias) and admin password (shared ones only — a perTicket instance is started per ticket by createTenants and isn't listed here). */
export type RunningServices = { network: string; containers: Partial<Record<ServiceKind, { name: string; host: ServiceKind; adminPassword: string }>> };

/** ensureServices 的选项；exec / sleep / onCreated 注入以便测试。 / ensureServices options; exec / sleep / onCreated are injected for tests. */
export type EnsureServicesOptions = {
  hostRepoPath: string;
  services: ResolvedServices;
  networkMode: NetworkMode;
  exec?: ExecStdin;
  sleep?: (ms: number) => Promise<void>;
  /** 容器刚 run 完就调（就绪检查之前），main 传 trackContainer，让超时退出的容器也在进程退出时被删。 / Called right after a container runs (before readiness checks); main passes trackContainer so a container that times out is still removed on process exit. */
  onCreated?: (name: string) => void;
};

/**
 * 解析后的服务里是否真的声明了至少一个服务（`services: {}` 算没有）。main 决定起不起服务容器、profile 决定沙箱改不改接服务网络都用它，两边不会对不上。
 * Whether the resolved services declare at least one service (`services: {}` counts as none). main uses it to decide whether to start
 * service containers and profile to decide whether sandboxes join the services network, so the two always agree.
 */
export function hasDeclaredServices(s?: ResolvedServices): s is ResolvedServices {
  return s !== undefined && (s.postgres !== undefined || s.redis !== undefined);
}

let started: Promise<RunningServices> | undefined;

/**
 * 确保共享服务容器就绪，每个进程只跑一次（写法照 ensureEgress）：建网络（缺了才建，internal 建 --internal 的——这时
 * ensureEgress 还没跑过），每个声明为 shared 的服务先 `rm -f -v` 同名容器再 run、onCreated、轮询就绪、经 stdin 做管理员初始化；
 * 声明为 perTicket 的服务在这里跳过（每个议题的容器由 createTenants 起），全是 perTicket 时只建网络、containers 为空但返回值有值。
 * 失败时清掉缓存的 Promise，下次调用重试。管理员密码 newPassword 生成、只存内存、registerSecret 登记脱敏。
 * Make sure the shared service containers are up, once per process (mirroring ensureEgress): create the network if missing
 * (--internal in internal mode — ensureEgress hasn't run yet at that point), and for each service declared shared `rm -f -v` the
 * same-named container, run it, call onCreated, poll readiness, then run admin init via stdin; a service declared perTicket is
 * skipped here (its containers are started by createTenants per ticket), and an all-perTicket config only creates the network,
 * returning a value with empty containers. On failure the cached Promise is dropped so the next call retries. Admin passwords
 * come from newPassword, live in memory only and are registered with registerSecret for redaction.
 */
export function ensureServices(podman: Podman, o: EnsureServicesOptions): Promise<RunningServices> {
  started ??= startServices(podman, o).catch((e: unknown) => {
    started = undefined;
    // podman 的报错可能带整条命令行（execFile 的 Command failed: podman run …），顶层原样打 e.message：
    // 这里统一过 redactKnown（密码在 run 之前已登记；#1247 后口令走 --env-file 不在命令行上，这层兜底留给以后可能出现的值），
    // 注入的 podman / exec 怎么报错都不会把密码带出去。
    // podman errors may carry the whole command line (execFile's Command failed: podman run …) and the top level prints e.message
    // verbatim: run it through redactKnown here (the password is registered before run; since #1247 it travels via --env-file and is off
    // the command line — this safety net stays for values that may return to one), whatever the injected podman / exec throws.
    throw new Error(redactKnown(e instanceof Error ? e.message : String(e)));
  });
  return started;
}

/**
 * 默认的 Podman 实现（main 注入 ensureServices）：execFile 跑 podman，非零退出抛双语错误。error.message 带整条命令行
 *（管理员口令 #1247 起走 0600 的 env 文件、不在其中），所以先过 redactKnown 再拼进错误。
 * The default Podman (main injects it into ensureServices): runs podman via execFile and throws a bilingual error on a non-zero exit.
 * error.message carries the whole command line (the admin password rides in a 0600 env file since #1247, not here), so it goes through redactKnown first.
 */
export function podmanRun(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("podman", args, (error, stdout) => {
      if (!error) return resolve(String(stdout));
      const msg = redactKnown(error.message);
      reject(new Error(t(`podman ${args[0]} 失败：${msg}`, `podman ${args[0]} failed: ${msg}`)));
    });
  });
}

/** 测试用：清掉进程级的服务缓存。 / For tests: drop the per-process services cache. */
export function resetServicesForTest(): void {
  started = undefined;
}

const startServices = async (podman: Podman, o: EnsureServicesOptions): Promise<RunningServices> => {
  const network = serviceNetwork(o.hostRepoPath, o.networkMode);
  await podman(["network", "exists", network]).catch(() =>
    podman(["network", "create", ...(o.networkMode === "internal" ? ["--internal"] : []), network]));
  const repoHash = repoHash6(o.hostRepoPath);
  const exec = o.exec ?? execStdin;
  const containers: RunningServices["containers"] = {};
  for (const kind of ["postgres", "redis"] as const satisfies readonly ServiceKind[]) {
    const cfg = o.services[kind];
    // perTicket 的服务不在这里起（这里每进程只跑一次、起容器却是每个议题的事）：createTenants 建租户时单独起，网络照建。
    // A perTicket service doesn't start here (this runs once per process while instances are per ticket): createTenants starts
    // one per tenant, but the network is still created.
    if (cfg === undefined || cfg.mode === "perTicket") continue;
    const adminPassword = newPassword();
    registerSecret(adminPassword);
    const name = serviceContainerName(repoHash, kind, process.pid);
    await podman(containerRmArgs(name)).catch(() => "");
    // 口令经 0600 的 env 文件传（#1247，withEnvFile 用完即删）：--env-file 只在 run 时由客户端读一次，run 返回（成功或失败）后文件就删。
    // The password travels in a 0600 env file (#1247, withEnvFile removes it right after): --env-file is read by the client once at run time, and the file is removed once run returns (success or failure).
    await withEnvFile(kind === "postgres" ? { POSTGRES_PASSWORD: adminPassword } : {}, (envFile) =>
      podman(serviceRunArgs({
        name, kind, image: cfg.image, network,
        labels: serviceLabels(repoHash, kind, process.pid, machineId()),
        envFile,
      })));
    o.onCreated?.(name);
    await waitReady(podman, kind, name, o.sleep);
    // 管理员初始化经 stdin：postgres 带 ON_ERROR_STOP（SQL 失败也返回 0，不带就静默漏过）；redis 就绪 ping 必须在初始化之前——
    // redisInitAcl 最后把 default 用户 off 掉，之后的匿名 ping 就再也不通了。
    // Admin init goes via stdin: postgres with ON_ERROR_STOP (SQL failures still exit 0 without it, silently); redis's readiness
    // ping must precede init — redisInitAcl turns the default user off at the end, after which the anonymous ping never answers again.
    if (kind === "postgres") await exec(name, ["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], pgInitSql());
    else await exec(name, ["redis-cli"], redisInitAcl(adminPassword));
    containers[kind] = { name, host: kind, adminPassword };
  }
  return { network, containers };
};

/** 就绪轮询：每秒一次、最多 60 次。postgres 带 -h 127.0.0.1——镜像初始化会先起一个只听 socket 的临时 server，不带它 pg_isready 一开始就「就绪」；redis 等 ping 回 PONG。超时抛双语错误并附容器日志尾部。 / Readiness polling: once per second, at most 60 tries. postgres passes -h 127.0.0.1 — the image's init first starts a temporary socket-only server, without it pg_isready looks "ready" immediately; redis waits for a PONG. A timeout throws a bilingual error with the container log tail. */
async function waitReady(podman: Podman, kind: ServiceKind, name: string, sleep?: (ms: number) => Promise<void>): Promise<void> {
  const wait = sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < 60; i++) {
    const ok = kind === "postgres"
      ? await podman(["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).then(() => true, () => false)
      : await podman(["exec", name, "redis-cli", "ping"]).then((out) => out.includes("PONG"), () => false);
    if (ok) return;
    await wait(1000);
  }
  const logs = await podman(["logs", "--tail", "20", name]).catch(() => "");
  throw new Error(t(
    `服务容器 ${name} 60 秒内没就绪（isolation.services 声明的镜像要自带 pg_isready / redis-cli）；podman logs ${name} 尾部：\n${logs}`,
    `service container ${name} wasn't ready within 60 seconds (images declared in isolation.services must ship pg_isready / redis-cli); tail of podman logs ${name}:\n${logs}`,
  ));
}

/**
 * 默认的 ExecStdin 实现：spawn `podman exec -i` 把 input 写进 stdin（写法照 podman.ts 的 execRaw），非零退出抛错带 stderr。
 * stdin 的写错（对端提前退出时的 EPIPE）吞掉：退出码那条路已经报了原因。默认 30 秒超时（#917）：macOS 的 podman exec -i 偶发
 * 不把 stdin 的 EOF 传进容器，psql / redis-cli 收不到 EOF 会停在未结束的最后一行上不退出；到点 SIGKILL 并以 ExecStdinTimeout
 * 拒绝，settled 防止其后的 close 再 settle 一次，正常退出经 done 清掉定时器。
 * The default ExecStdin: spawns `podman exec -i`, writes input to stdin (mirroring execRaw in podman.ts) and throws with stderr on a
 * non-zero exit. Write errors on stdin (EPIPE when the far end exited early) are swallowed: the exit-code path already reports why.
 * Defaults to a 30-second timeout (#917): macOS's podman exec -i occasionally fails to pass stdin's EOF into the container, leaving
 * psql / redis-cli stuck on an unterminated last line forever; at the deadline it SIGKILLs and rejects with ExecStdinTimeout, settled
 * keeps the later close from settling again, and a normal exit clears the timer via done.
 */
export function execStdin(container: string, argv: string[], input: string, timeoutMs: number = EXEC_STDIN_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn("podman", ["exec", "-i", container, ...argv]);
    let settled = false;
    // 超时兜底（#917）：到点 SIGKILL 并以 ExecStdinTimeout 拒绝；正常退出走 done 清定时器。 / Timeout backstop (#917): SIGKILL and reject with ExecStdinTimeout at the deadline; a normal exit clears the timer via done.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      reject(new ExecStdinTimeout(container, argv, timeoutMs));
    }, timeoutMs);
    const done = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    proc.stdin?.on("error", () => {});
    proc.stdin?.end(input);
    let out = "";
    let err = "";
    proc.stdout?.on("data", (c: Buffer) => (out += c.toString()));
    proc.stderr?.on("data", (c: Buffer) => (err += c.toString()));
    proc.on("error", (e) => done(() => reject(new Error(`podman exec failed: ${e.message}`))));
    proc.on("close", (code) => done(() => (code === 0
      ? resolve(out)
      : reject(new Error(`podman exec -i ${container} ${argv.join(" ")} ${t("退出", "exited")} ${code}: ${err}`)))));
  });
}

/** 一个建好的每议题租户（S07c、ADR 0011）：name 是租户名（pg 的库和角色、redis 的 ACL 用户同名），password 只在内存里，env 是进沙箱的连接变量；perTicket 的实例（S07e）另有 container——dropTenants 见它直接 rm -f -v 整个容器。 / One created per-ticket tenant (S07c, ADR 0011): name is the tenant name (the postgres database and role, the redis ACL user — all the same), password memory-only, env the connection variables for the sandbox; a perTicket instance (S07e) also carries container — dropTenants sees it and removes the whole container. */
export type Tenant = { kind: ServiceKind; name: string; password: string; env: Record<string, string>; container?: string };

/** createTenants 的选项：repo / issue / now 拼进租户名（同 TenantNameInput），rand 注入以便测试，缺省随机 4 位 hex；podman 起 perTicket 的实例（main 传 podmanRun），sleep / onCreated 注入以便测试（onCreated main 传 trackContainer），ticketS 算 expires 用；execTimeoutMs 是建租户 exec 的超时（#917），缺省 EXEC_STDIN_TIMEOUT_MS。 / createTenants options: repo / issue / now feed the tenant name (as TenantNameInput); rand is injected for tests and defaults to a random 4-hex string; podman starts perTicket instances (main passes podmanRun); sleep / onCreated are injected for tests (main passes trackContainer as onCreated); ticketS feeds the expires computation; execTimeoutMs is the tenant-creation exec timeout (#917), defaulting to EXEC_STDIN_TIMEOUT_MS. */
export type CreateTenantsOptions = { repo: string; issue: string; now: Date; rand?: string; podman: Podman; sleep?: (ms: number) => Promise<void>; onCreated?: (name: string) => void; ticketS?: number; execTimeoutMs?: number };

/**
 * 给注入的 exec 包一层超时（race + 定时器，#917）：到点以 ExecStdinTimeout 拒绝。这条路径必须在这里，注入的 exec 不实现 timeoutMs
 *——只靠默认 execStdin 自己的超时，「永不 resolve 的假 exec」测不到。底层调用把 ms 当 timeoutMs 传下去；晚到的 settle 是空操作
 *（外面的 Promise 已定），底层先 settle 时清掉定时器。
 * Wraps an injected exec with a timeout (race plus timer, #917): rejects with ExecStdinTimeout at the deadline. The race must live here —
 * an injected exec doesn't implement timeoutMs, so the default execStdin's own timeout leaves the path unreachable for a never-resolving
 * fake exec in tests. The underlying call gets ms forwarded as timeoutMs; a late settle underneath is a no-op (the outer promise is already
 * settled), and the timer is cleared when the underlying call settles first.
 */
const withTimeout = (exec: ExecStdin, ms: number): ExecStdin =>
  (container, argv, input) =>
    new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ExecStdinTimeout(container, argv, ms)), ms);
      exec(container, argv, input, ms).then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e: unknown) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error(String(e))); },
      );
    });

/**
 * 给这个议题在每个声明的服务里建一个租户（S07c、ADR 0011、受保护目录）：shared 的服务在共享容器里经 stdin 跑 pgTenantSql / redisTenantAcl
 *（psql 带 ON_ERROR_STOP，SQL 失败不至于静默漏过；redis 先 `AUTH sp_admin`）——argv 里不含任何密码。perTicket 的服务（S07e）改为
 * 每个议题起一个独立容器（serviceRunArgs 不打网络别名，沙箱用容器名访问），先生成管理员密码并登记脱敏，run → onCreated → 就绪轮询 →
 * 管理员初始化 → 在这个容器里建租户，凭据形状和 shared 一样。密码 newPassword 生成、立刻 registerSecret 登记脱敏，env 用 tenantEnv
 *（shared 的 host 是容器别名、perTicket 是容器名）。一次调用里两个服务的租户共用同一个名字（不同服务不冲突）。
 * 给租户建账号的一步带超时（execTimeoutMs，缺省 30 秒，#917）：超时先用同一租户名的删租户文本回滚再重试一次，第二次仍失败才走
 * 下面的逆序回滚；init 步骤超时不重试。中途失败把已起的容器和已建好的租户按逆序删掉（ADR 0011），然后原样抛错。
 * Create one tenant per declared service for this ticket (S07c, ADR 0011, protected directory): a shared service runs pgTenantSql /
 * redisTenantAcl via stdin in the shared container (psql with ON_ERROR_STOP so a failed statement doesn't slip through silently; redis
 * `AUTH sp_admin` first) — no password ever lands in argv. A perTicket service (S07e) starts one container per ticket instead (serviceRunArgs
 * with no network alias; sandboxes reach it by container name): the admin password is generated and registered first, then run → onCreated →
 * readiness polling → admin init → tenant creation, all in that container, with credentials shaped exactly like shared. Passwords come from
 * newPassword and are registered with registerSecret right away; env comes from tenantEnv (the host is the container alias for shared, the
 * container name for perTicket), and the two services' tenants in one call share one name (no clash across services). The account-creation
 * step carries a timeout (execTimeoutMs, 30 seconds by default, #917): on timeout it rolls back with the same tenant name's drop text and
 * retries once, and only a second failure reaches the reverse-order rollback below; init steps don't retry. A mid-way failure removes the
 * started containers and finished tenants in reverse order (ADR 0011) and rethrows the original error.
 */
export async function createTenants(exec: ExecStdin, running: RunningServices, cfg: ResolvedServices, o: CreateTenantsOptions): Promise<Tenant[]> {
  const rand = o.rand ?? randomBytes(2).toString("hex");
  // 两个服务的租户共用同一个名字（不同服务不冲突），密码各自随机生成。
  // The two services' tenants share one name (no clash across services); each password is generated on its own.
  const name = tenantName({ repo: o.repo, issue: o.issue, now: o.now, rand });
  const h6 = repoHash6(o.repo);
  // 建删租户的 exec 都包一层超时（#917）：注入的 exec 不实现 timeoutMs，超时 race 必须在这里，否则「永不 resolve 的假 exec」测不到。
  // Every tenant exec is wrapped with a timeout (#917): an injected exec doesn't implement timeoutMs, so the race must live here — otherwise a never-resolving fake exec can't reach the timeout path.
  const run = withTimeout(exec, o.execTimeoutMs ?? EXEC_STDIN_TIMEOUT_MS);
  const tenants: Tenant[] = [];
  // 正在执行的那一步（S07d）：kind 进报错；pg 的租户还要进回滚列表——它的 SQL 分多条语句，角色建好、后面的语句
  // 失败时这个租户还不在 tenants 里，不带上角色就留下了（pgDropSql 带 IF EXISTS，重复删安全）。redis 的 ACL 是
  // 单条命令，失败时什么都没建，不用带。perTicket 的服务（S07e）改为记 container——回滚直接 rm -f -v 整个容器
  //（连匿名卷，run 失败时容器不存在，rm 的报错吞掉），正在起的这个最先删。
  // The step in flight (S07d): kind feeds the error; a postgres tenant also joins the rollback list — its SQL is several
  // statements, and with the role created but a later statement failed the tenant isn't in tenants yet, so without it the
  // role would survive (pgDropSql is IF EXISTS, re-dropping is safe). Redis's ACL is a single command that creates nothing
  // on failure and needs no such treatment. A perTicket service (S07e) records container instead — the rollback removes
  // the whole container (when the run itself failed it doesn't exist and the rm error is swallowed), the one being started first.
  let doing: { kind: ServiceKind; tenant?: Tenant; container?: string } | undefined;
  // 起 perTicket 实例（S07e）：不打网络别名（沙箱用容器名当主机名，两个议题的别名不会撞），网络用共享服务的那张；
  // 管理员密码由调用方生成并在 run 之前登记脱敏（run 的报错可能带整条命令行）。
  // Start a perTicket instance (S07e): no network alias (sandboxes reach it by container name, so two tickets never collide
  // on one) on the shared services' network; the caller generates the admin password and registers it before run (a run
  // failure may carry the whole command line).
  const startInstance = async (kind: ServiceKind, image: string, env: Record<string, string>, initArgv: string[], initInput: string): Promise<string> => {
    const container = perTicketContainerName(h6, kind, name);
    doing = { kind, container };
    // 同 startServices：口令经 0600 的 env 文件传，用完即删（#1247）。 / Same as startServices: the password travels in a 0600 env file, removed right after (#1247).
    await withEnvFile(env, (envFile) =>
      o.podman(serviceRunArgs({
        name: container, kind, image, network: running.network,
        labels: perTicketLabels(h6, kind, process.pid, { issue: o.issue, tenant: name, now: o.now, ticketS: o.ticketS, machine: machineId() }),
        envFile, alias: false,
      })));
    o.onCreated?.(container);
    await waitReady(o.podman, kind, container, o.sleep);
    await run(container, initArgv, initInput);
    return container;
  };
  // 给租户建账号一步带超时重试（#917 的决定）：超时先用同一租户名的删租户文本回滚（同样包超时，失败只警告），再用同一个密码
  // 重试一次；第二次仍失败就把错抛出去，走外面 catch 的逆序回滚。init 步骤不重试。
  // The tenant-account step retries once on timeout (#917's decision): on timeout it first rolls back with the same tenant name's drop
  // text (also wrapped, warning only on failure), then retries once with the same password; a second failure throws into the catch below
  // for the reverse-order rollback. Init steps don't retry.
  const createWithRetry = async (container: string, argv: string[], input: string, rollbackInput: string): Promise<void> => {
    try {
      await run(container, argv, input);
    } catch (first) {
      if (!(first instanceof ExecStdinTimeout)) throw first;
      await run(container, argv, rollbackInput).catch((e: unknown) => console.warn(redactKnown(t(
        "  ⚠ 建租户超时后回滚失败（继续重试）：",
        "  ⚠ the rollback after the tenant-creation limit failed (continuing to the retry): ",
      ) + String(e instanceof Error ? e.message : e).slice(0, 300))));
      console.warn(t(
        "  ⚠ 建租户超时（podman exec 未退出），已回滚，重试一次",
        "  ⚠ tenant creation hit the exec limit (podman exec didn't exit); rolled back, retrying once",
      ));
      await run(container, argv, input);
    }
  };
  try {
    const pgCfg = cfg.postgres;
    if (pgCfg?.mode === "perTicket") {
      const adminPassword = newPassword();
      registerSecret(adminPassword);
      const container = await startInstance("postgres", pgCfg.image, { POSTGRES_PASSWORD: adminPassword }, ["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], pgInitSql());
      const password = newPassword();
      registerSecret(password);
      const tenant: Tenant = { kind: "postgres", name, password, container, env: tenantEnv("postgres", pgCfg, { host: container, name, password }) };
      await createWithRetry(container, ["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], pgTenantSql(name, password), pgDropSql(name));
      tenants.push(tenant);
      doing = undefined;
    } else if (pgCfg !== undefined && running.containers.postgres !== undefined) {
      const pg = running.containers.postgres;
      const password = newPassword();
      registerSecret(password);
      const tenant: Tenant = { kind: "postgres", name, password, env: tenantEnv("postgres", pgCfg, { host: pg.host, name, password }) };
      doing = { kind: "postgres", tenant };
      await createWithRetry(pg.name, ["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], pgTenantSql(name, password), pgDropSql(name));
      tenants.push(tenant);
      doing = undefined;
    }
    const rdCfg = cfg.redis;
    if (rdCfg?.mode === "perTicket") {
      const adminPassword = newPassword();
      registerSecret(adminPassword);
      const container = await startInstance("redis", rdCfg.image, {}, ["redis-cli"], redisInitAcl(adminPassword));
      const password = newPassword();
      registerSecret(password);
      const tenant: Tenant = { kind: "redis", name, password, container, env: tenantEnv("redis", rdCfg, { host: container, name, password }) };
      await createWithRetry(container, ["redis-cli"], `AUTH sp_admin ${adminPassword}\n${redisTenantAcl(name, password)}`, `AUTH sp_admin ${adminPassword}\n${redisDropAcl(name)}`);
      tenants.push(tenant);
      doing = undefined;
    } else if (rdCfg !== undefined && running.containers.redis !== undefined) {
      const rd = running.containers.redis;
      const password = newPassword();
      registerSecret(password);
      const tenant: Tenant = { kind: "redis", name, password, env: tenantEnv("redis", rdCfg, { host: rd.host, name, password }) };
      doing = { kind: "redis" };
      await createWithRetry(rd.name, ["redis-cli"], `AUTH sp_admin ${rd.adminPassword}\n${redisTenantAcl(name, password)}`, `AUTH sp_admin ${rd.adminPassword}\n${redisDropAcl(name)}`);
      tenants.push(tenant);
      doing = undefined;
    }
    return tenants;
  } catch (e) {
    // 中途失败按已完成的步骤逆序删掉（ADR 0011）：perTicket 正在起的容器最先删（最新），然后失败中的 shared 租户
    // 排最前、已建好的跟在后面逆序——perTicket 的租户同样 rm -f -v 容器，shared 的走 DROP。
    // 报错写明哪个服务、哪一步，原文过 redactKnown 后附上。
    // A mid-way failure drops the steps in reverse order (ADR 0011): the perTicket container being started first (the
    // newest), then the in-flight shared tenant leading the finished ones in reverse — a perTicket tenant is removed the
    // same way, a shared one goes through DROP. The error names the service and step, appending the original text through redactKnown.
    if (doing?.container !== undefined) await o.podman(containerRmArgs(doing.container)).catch(() => "");
    await dropTenants(o.podman, exec, running, doing?.tenant === undefined ? [...tenants].reverse() : [...tenants, doing.tenant].reverse(), o.execTimeoutMs ?? EXEC_STDIN_TIMEOUT_MS);
    const orig = redactKnown(e instanceof Error ? e.message : String(e));
    // 超时（ExecStdinTimeout）单独措辞：写明「建租户超时（podman exec 未退出），已回滚」（#917 的决定）；英文避开 TRANSIENT 的 timed out。
    // A timeout (ExecStdinTimeout) gets its own wording: "建租户超时（podman exec 未退出），已回滚" per #917's decision; the English avoids TRANSIENT's "timed out".
    throw new Error(t(
      e instanceof ExecStdinTimeout
        ? `给 ${doing?.kind} 建租户超时（podman exec 未退出），已回滚：${orig}`
        : `给 ${doing?.kind} 建租户一步失败（已按逆序回滚已建好的租户）：${orig}`,
      e instanceof ExecStdinTimeout
        ? `the tenant-creation step for ${doing?.kind} hit the exec limit (podman exec didn't exit); rolled back: ${orig}`
        : `the tenant-creation step for ${doing?.kind} failed (finished tenants rolled back in reverse order): ${orig}`,
    ));
  }
}

/**
 * 删掉这批租户（S07c、ADR 0011）：perTicket 的租户（S07e）先判——带 container 就直接 `podman rm -f -v` 整个容器（连匿名卷），不走 DROP
 *（库、角色、ACL 随容器一起消失）；shared 的 pg 经 stdin 跑 pgDropSql（先 DROP DATABASE WITH (FORCE) 踢掉残留连接再 DROP ROLE，
 * 幂等），redis 经 stdin 先 `AUTH sp_admin` 再跑 redisDropAcl。exec 包超时（timeoutMs，#917）：超时也落进单个租户的 catch，只警告、
 * 不重试、不挡收尾。单个出错只警告并继续删下一个，不抛错——交付结束的清理不能因为一个服务挂了就中断；shared 删不掉的租户随共享
 * 容器在进程退出时消失，perTicket 没删掉的容器按 expires 由下次启动和 gc 回收。
 * Drop these tenants (S07c, ADR 0011): a perTicket tenant (S07e) is checked first — with container, the whole container is
 * `podman rm -f -v`'d (anonymous volumes included) and DROP is skipped (database, role and ACL all vanish with the container); shared postgres runs pgDropSql via
 * stdin (DROP DATABASE WITH (FORCE) kicks lingering connections before DROP ROLE; idempotent), shared redis `AUTH sp_admin` first
 * and then redisDropAcl, both via stdin. The exec is wrapped with a timeout (timeoutMs, #917): a timeout lands in the per-tenant catch
 * too — warn only, no retry, the cleanup never blocks. One failure only warns and moves on to the next — end-of-delivery cleanup must not stop
 * because one service went down; a shared tenant that can't be dropped dies with the shared containers at process exit, and a
 * perTicket container that survives is recovered by expires at the next startup and by gc.
 */
export async function dropTenants(podman: Podman, exec: ExecStdin, running: RunningServices, tenants: readonly Tenant[], timeoutMs: number = EXEC_STDIN_TIMEOUT_MS): Promise<void> {
  // 注入的 exec 也包超时（#917）：超时落进下面单个租户的 catch，只警告。 / The injected exec is wrapped with a timeout too (#917): a timeout lands in the per-tenant catch below, warning only.
  const run = withTimeout(exec, timeoutMs);
  for (const tn of tenants) {
    try {
      // perTicket 实例（S07e）先判：整个容器随议题建删，直接 rm -f -v（连匿名卷），不走 DROP；共享容器的租户才查 running.containers。
      // A perTicket instance (S07e) is checked first: the whole container lives and dies with the ticket, so rm -f -v it (anonymous volumes too) and skip
      // DROP; only a shared container's tenant looks up running.containers.
      if (tn.container !== undefined) {
        await podman(containerRmArgs(tn.container));
        continue;
      }
      const c = running.containers[tn.kind];
      if (c === undefined) continue;
      if (tn.kind === "postgres") await run(c.name, ["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], pgDropSql(tn.name));
      else await run(c.name, ["redis-cli"], `AUTH sp_admin ${c.adminPassword}\n${redisDropAcl(tn.name)}`);
    } catch (e) {
      // 报错过 redactKnown：错误文本可能带上下游拼进来的内容，密码反正已登记。 / The warning goes through redactKnown: error text may carry whatever upstream strung in, and the passwords are registered anyway.
      console.warn(redactKnown(t(`  ⚠ 删租户 ${tn.name} 出错（继续删下一个）：`, `  ⚠ dropping tenant ${tn.name} failed (continuing with the next): `) + String(e instanceof Error ? e.message : e).slice(0, 300)));
    }
  }
}
