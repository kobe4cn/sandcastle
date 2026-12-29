// 仓库内的 Podman provider（S02，#205，ADR 0008）：上游 @ai-hero/sandcastle 0.12.0 的 podman() 只有 --cpus，没有内存、PID 限额，
// 也不能加 --init。#1278 起默认沙箱（没配限额）也换成这里的 limitedPodman——只是不带限额参数，上游 podman() 不再被用到。
// 行为照上游 podman()（容器名前缀 sandcastle-、keep-id 用户命名空间、bind mount 带 :z、exec 流式输出），只多三件事：
// 1. --memory 与 --memory-swap 设成同一个值（不许用 swap 绕过内存上限）、--pids-limit；
// 2. --init：容器的 PID 1 换成 catatonit，收养并回收孤儿进程。上游的 PID 1 是 sleep infinity，从不回收，
//    后台进程退出后留下的僵尸会一直占着 PID 额度，额度满了以后整个容器都 exec 不进去（2026-11-29 实测 63 个僵尸填满 64 的额度）；
// 3. exec 非零退出时读容器 cgroup 的 memory.events（oom_kill）和 pids.events（max）计数，比开头多了就判定为资源超限，
//    在 stderr 末尾追加一行说明并打到宿主机日志，免得 137 退出被当成普通的测试失败。
// 上游 0.14.1 已有 memory / pidsLimit（#220 核对过），但仍没有 --init、超限计数和超时收割，换成上游的 podman() 会丢掉 2、3 两条和 S03 的收割，所以继续用这里。
//
// The in-repo Podman provider (S02, #205, ADR 0008): upstream @ai-hero/sandcastle 0.12.0's podman() only has --cpus — no memory or PID
// limits and no way to add --init. Since #1278 the default sandbox (no limits configured) switches here to limitedPodman too — just without
// limit flags — and upstream podman() is no longer used. Behavior mirrors upstream podman() (sandcastle- container name prefix, keep-id user namespace,
// :z bind mounts, streamed exec output) with three additions:
// 1. --memory with --memory-swap set to the same value (swap can't sidestep the memory cap) and --pids-limit;
// 2. --init: PID 1 becomes catatonit, which adopts and reaps orphans. Upstream's PID 1 is sleep infinity, which never reaps, so zombies
//    left by exited background processes keep holding PID quota until the whole container can't be exec'd into (measured 2026-11-29:
//    63 zombies filled a quota of 64);
// 3. when exec exits non-zero, read the container cgroup's memory.events (oom_kill) and pids.events (max) counters; if they grew, it was
//    a resource limit — append a line to stderr and log it on the host, so a 137 exit isn't mistaken for an ordinary test failure.
// Upstream 0.14.1 now has memory / pidsLimit (checked in #220) but still no --init, limit counters or timeout reaping; switching to upstream podman() would lose items 2 and 3 plus S03's reaping, so this stays.
//
// S03（#206）在这里加单条命令时长 runPolicy.timeouts.commandS：每条 exec 本来就是容器里独立的会话和进程组
//（podman exec 起的进程 pid = pgid = sid，2026-11-29 实测），包装命令先把自己的 pid 写进 /tmp/.sandpipe/<id>.pid，
// 再带上环境变量 SANDPIPE_EXEC=<id>（setsid 逃出进程组的子进程也继承它）。超时时以 root 在容器里跑 REAP_SCRIPT：
// TERM 进程组和带标记的进程，等 REAP_GRACE_S 秒，还在的 KILL；这条 exec 是容器里唯一在跑的命令时，连清空了环境变量
// 又 setsid 出去的进程也一并收（除 PID 1 和入口的 sleep infinity 外全杀）。KILL 后仍有残留就升级为 podman kill 停容器。
// 只杀宿主机上的 podman exec 客户端不够：容器里的进程会接着跑，所以客户端最后才关。
// S03 (#206) adds the single-command limit runPolicy.timeouts.commandS here: every exec is already its own session and process group in the container
// (a process started by podman exec has pid = pgid = sid, measured 2026-11-29); the wrapper first writes its pid to /tmp/.sandpipe/<id>.pid and carries
// the env var SANDPIPE_EXEC=<id> (children that setsid out of the group inherit it too). On timeout REAP_SCRIPT runs as root in the container:
// TERM the process group and every marked process, wait REAP_GRACE_S seconds, KILL what's left; when this exec is the only command running in the
// container, even env-cleared setsid escapees are collected (everything except PID 1 and the sleep infinity entrypoint). Anything still left after KILL
// escalates to podman kill, stopping the container. Killing only the host-side podman exec client isn't enough — the processes in the container
// would keep running — so the client is closed last.
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createBindMountSandboxProvider, type BindMountSandboxHandle, type ExecResult, type SandboxProvider } from "@ai-hero/sandcastle";
import { defaultImageName } from "@ai-hero/sandcastle/sandboxes/podman";
import { t } from "../term.ts";
import { describeTimeout } from "./deadline.ts";
import { type MountsMode, type PlannedMount, planMounts } from "./mounts.ts";
import { ensureEgress, type NetworkMode, proxyEnv } from "./network.ts";
import { previewName } from "./preview.ts";

/** limitedPodman 的选项：只有本仓库用到的部分，加上限额。 / limitedPodman options: only what this repo uses, plus limits. */
export interface LimitedPodmanOptions {
  env?: Record<string, string>;
  imageName?: string;
  cpus?: number;
  memoryMb?: number;
  pids?: number;
  /** 单条命令的墙钟时长（秒，runPolicy.timeouts.commandS）。 / Wall-clock limit per command (seconds, runPolicy.timeouts.commandS). */
  commandS?: number;
  /** 挂载模式（runPolicy.mounts.mode，S04a #218）：minimal 时按 mounts.ts 的 planMounts 收窄。 / Mount mode (runPolicy.mounts.mode, S04a #218): minimal narrows per planMounts in mounts.ts. */
  mountsMode?: MountsMode;
  /** 网络模式（runPolicy.network.mode，S04b #219）：internal 时接 internal 网络、经出口代理出网（network.ts）。 / Network mode (runPolicy.network.mode, S04b #219): internal joins the internal network and gets out only via the egress proxy (network.ts). */
  networkMode?: NetworkMode;
  /** 服务网络（S07b，#315，ADR 0011）：声明了服务且不是 internal 时，沙箱改接这张项目自建网络（sandbox/services.ts 的 serviceNetwork）；internal 时服务已在 egress 网上，不给。 / The services network (S07b, #315, ADR 0011): with services declared and not internal, sandboxes switch to this project-owned network (serviceNetwork in sandbox/services.ts); internal services already sit on the egress network, so it stays unset. */
  serviceNetwork?: string;
}

/** cgroup 超限计数：oom 是 memory.events 的 oom_kill，pids 是 pids.events 的 max。 / cgroup limit counters: oom_kill from memory.events, max from pids.events. */
export interface LimitCounters {
  oom: number;
  pids: number;
}

const HOME = "/home/agent";
const UID = 1000;
const GID = 1000;
const TAIL_CHARS = 64 * 1024;
const COUNTERS_CMD = "cat /sys/fs/cgroup/memory.events /sys/fs/cgroup/pids.events 2>/dev/null";
/** TERM 之后等多久再 KILL（秒）。 / How long to wait after TERM before KILL (seconds). */
export const REAP_GRACE_S = 10;

/**
 * 包装一条 exec 的命令：记下自己的 pid（= 进程组号）再 exec 成真正的命令，命令本身作为 $1 传进去，不用再转义。
 * Wrap one exec's command: record its own pid (= the process group id), then exec into the real command, passed as $1 so no further quoting is needed.
 */
export function wrapCommand(id: string, command: string): string[] {
  return ["sh", "-c", `mkdir -p /tmp/.sandpipe 2>/dev/null; echo $$ > /tmp/.sandpipe/${id}.pid 2>/dev/null; exec sh -c "$1"`, "sandpipe", command];
}

/**
 * 在容器里收掉一条命令的进程（$1 = exec id，$2 = 1 时扫全容器，$3 = TERM 后的宽限秒数）。
 * 认三种进程：进程组是那条命令的、环境里有 SANDPIPE_EXEC=<id> 的、扫全容器时除 PID 1 和 sleep infinity 外的全部；跳过自己的进程组。
 * 输出 REAPED <n> 退出 0；KILL 后还有残留输出 LEFT <pids> 退出 3。
 * Collect one command's processes inside the container ($1 = exec id, $2 = 1 to sweep the whole container, $3 = grace seconds after TERM).
 * Three kinds count: those in the command's process group, those with SANDPIPE_EXEC=<id> in their environment, and when sweeping everything except PID 1 and sleep infinity; its own group is skipped.
 * Prints REAPED <n> and exits 0; anything left after KILL prints LEFT <pids> and exits 3.
 */
export const REAP_SCRIPT = `id=$1; sweep=$2; grace=$3; me=$$
pg=$(cat /tmp/.sandpipe/$id.pid 2>/dev/null)
list() {
  for d in /proc/[0-9]*; do
    p=\${d#/proc/}
    [ "$p" = 1 ] && continue
    st=$(sed 's/.*) //' $d/stat 2>/dev/null) || continue
    [ -n "$st" ] || continue
    set -- $st
    [ "$3" = "$me" ] && continue
    if [ -n "$pg" ] && [ "$3" = "$pg" ]; then echo $p; continue; fi
    if tr '\\0' '\\n' < $d/environ 2>/dev/null | grep -qx "SANDPIPE_EXEC=$id"; then echo $p; continue; fi
    if [ "$sweep" = 1 ]; then
      [ "$2" = 1 ] && [ "$(tr '\\0' ' ' < $d/cmdline 2>/dev/null)" = "sleep infinity " ] && continue
      echo $p
    fi
  done
}
pids=$(list); [ -z "$pids" ] && { echo "REAPED 0"; exit 0; }
n=$(echo $pids | wc -w)
kill -TERM $pids 2>/dev/null
i=0; while [ $i -lt $((grace * 10)) ]; do pids=$(list); [ -z "$pids" ] && break; sleep 0.1; i=$((i + 1)); done
[ -n "$pids" ] && kill -KILL $pids 2>/dev/null && sleep 0.5
left=$(list)
[ -n "$left" ] && { echo "LEFT" $left; exit 3; }
echo "REAPED $n"`;

/**
 * 解析 REAP_SCRIPT 的输出：killed 是收掉的进程数，left 为真表示 KILL 后仍有残留（要停容器）。读不懂的输出按有残留算。
 * Parse REAP_SCRIPT's output: killed is how many processes were collected; left means something survived KILL (stop the container). Unreadable output counts as left.
 */
export function parseReap(out: string): { killed: number; left: boolean } {
  const reaped = out.match(/^REAPED (\d+)$/m);
  return reaped ? { killed: Number(reaped[1]), left: false } : { killed: 0, left: true };
}

/**
 * 数一条命令在容器里的存活进程（#340 看门狗用，$1 = exec id）：认法同 REAP_SCRIPT（进程组或 SANDPIPE_EXEC=<id>），跳过 PID 1、自己的进程组和僵尸进程。
 * 输出 ALIVE <n>。
 * Count one command's live processes in the container (for the #340 watchdog, $1 = exec id): matched as in REAP_SCRIPT (process group or
 * SANDPIPE_EXEC=<id>), skipping PID 1, its own group and zombies. Prints ALIVE <n>.
 */
export const ALIVE_SCRIPT = `id=$1; me=$$; n=0
pg=$(cat /tmp/.sandpipe/$id.pid 2>/dev/null)
for d in /proc/[0-9]*; do
  p=\${d#/proc/}
  [ "$p" = 1 ] && continue
  st=$(sed 's/.*) //' $d/stat 2>/dev/null) || continue
  [ -n "$st" ] || continue
  set -- $st
  [ "$3" = "$me" ] && continue
  [ "$1" = Z ] && continue
  if [ -n "$pg" ] && [ "$3" = "$pg" ]; then n=$((n + 1)); continue; fi
  if tr '\\0' '\\n' < $d/environ 2>/dev/null | grep -qx "SANDPIPE_EXEC=$id"; then n=$((n + 1)); fi
done
echo "ALIVE $n"`;

/**
 * 解析 ALIVE_SCRIPT 的输出；读不懂（探测失败、podman 卡死）返回 undefined，表示未知、不判死。
 * Parse ALIVE_SCRIPT's output; unreadable (probe failed, podman hung) returns undefined, meaning unknown, never judged dead.
 */
export function parseAlive(out: string): number | undefined {
  const m = out.match(/^ALIVE (\d+)$/m);
  return m ? Number(m[1]) : undefined;
}

/**
 * podman 的 env 文件每行一条 K=V、不处理引号、# 开头当注释（#1236）：键为空、含 = / 空白 / 换行 / NUL 或以 # 开头，或值含
 * \n / \r / \0 时 fail-closed 抛错，报错只写键名、不写值（值可能是凭据，不能换个形式泄露）。值来自 .sandcastle/.env 与
 * isolation.env(runId)，宁肯不起沙箱也不能把变量悄悄改坏。
 * Podman's env file takes one K=V per line, no quote processing, # starts a comment (#1236): a key that is empty, contains
 * = / whitespace / a newline / NUL or starts with #, or a value containing \n / \r / \0 fails closed. The error names the key
 * only, never the value (values may be credentials and must not leak in another form). Values come from .sandcastle/.env and
 * isolation.env(runId); refusing to start the sandbox beats silently corrupting a variable.
 */
function assertEnvFilePair(k: string, v: string): void {
  if (k === "" || k.includes("=") || /\s/.test(k) || k.includes("\0") || k.startsWith("#")) {
    throw new Error(t(`环境变量键 ${k} 进不了 podman 的 env 文件（键为空、含 = / 空白 / 换行 / NUL 或以 # 开头）`, `env var key ${k} can't go into podman's env file (empty, or containing = / whitespace / a newline / NUL, or starting with #)`));
  }
  if (v.includes("\n") || v.includes("\r") || v.includes("\0")) {
    throw new Error(t(`环境变量 ${k} 的值含换行或 NUL，进不了 podman 的 env 文件`, `the value of env var ${k} contains a newline or NUL and can't go into podman's env file`));
  }
}

/**
 * 把容器环境变量写进 os.tmpdir() 下 mkdtemp 目录（0700、名字不可预测）里的 0600 env 文件，podman run 用 --env-file 传它：
 * 凭据不再出现在 ps 看得到的命令行里（#1236）。绝不放进仓库或 worktree（.sandcastle/ 会整目录挂进容器）。返回目录和文件路径，
 * 调用方用完删整个目录；校验不过时在建目录之前抛错，不留副作用。
 * Writes the container env into a 0600 env file inside an mkdtemp dir (0700, unpredictable name) under os.tmpdir(), handed to
 * podman run via --env-file: credentials no longer show up in the ps-visible command line (#1236). Never inside the repo or the
 * worktree (.sandcastle/ is mounted wholesale). Returns the dir and file paths; the caller removes the dir when done. A failed
 * validation throws before the dir is created, leaving no side effect.
 */
function writeEnvFile(env: Record<string, string>): { dir: string; file: string } {
  const lines = Object.entries(env).map(([k, v]) => {
    assertEnvFilePair(k, v);
    return `${k}=${v}`;
  });
  const dir = mkdtempSync(join(tmpdir(), "sandpipe-env-"));
  const file = join(dir, "env");
  try {
    writeFileSync(file, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600, flag: "wx" });
  } catch (e) {
    // 写失败（盘满等）时目录当场删掉，不给调用方留一个要记着清理的目录。 / On a failed write (disk full etc.) the dir goes right away, leaving the caller nothing to clean up.
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, file };
}

/**
 * podman run 的参数（纯函数，测试直接断言）：限额、--init、用户命名空间、挂载、--env-file，入口 sleep infinity 与上游一致。
 * The podman run arguments (pure, asserted directly in tests): limits, --init, user namespace, mounts, --env-file; the sleep infinity entrypoint matches upstream.
 */
export function runArgs(o: {
  name: string;
  image: string;
  workdir: string;
  /** 0600 的临时 env 文件（writeEnvFile 生成）：环境变量不再以 -e K=V 出现在命令行里，ps 看不到凭据（#1236）。 / The 0600 temp env file (from writeEnvFile): env vars no longer appear as -e K=V on the command line, so ps sees no credentials (#1236). */
  envFile: string;
  mounts: readonly { hostPath: string; sandboxPath: string; readonly?: boolean }[];
  cpus?: number;
  memoryMb?: number;
  pids?: number;
  /** 只接这一张网络（internal 模式）；不给就用 podman 默认网络。 / Join only this network (internal mode); podman's default network when absent. */
  network?: string;
}): string[] {
  const limits = [
    ...(o.cpus !== undefined ? ["--cpus", String(o.cpus)] : []),
    ...(o.memoryMb !== undefined ? ["--memory", `${o.memoryMb}m`, "--memory-swap", `${o.memoryMb}m`] : []),
    ...(o.pids !== undefined ? ["--pids-limit", String(o.pids)] : []),
  ];
  return [
    "run", "-d", "--init", "--name", o.name,
    "--user", `${UID}:${GID}`, `--userns=keep-id:uid=${UID},gid=${GID}`,
    ...limits,
    ...(o.network !== undefined ? ["--network", o.network] : []),
    "-w", o.workdir,
    "--env-file", o.envFile,
    // /dev/null 盖凭据文件（S04a）：不加 :z，免得 SELinux 给设备文件重打标签。 / /dev/null covering a credential file (S04a): no :z, so SELinux never relabels the device.
    ...o.mounts.flatMap((m) => ["-v", `${m.hostPath}:${m.sandboxPath}:${m.hostPath === "/dev/null" ? "ro" : m.readonly ? "ro,z" : "z"}`]),
    "--entrypoint", "sleep", o.image, "infinity",
  ];
}

/**
 * 解析 COUNTERS_CMD 的输出；读不到（cgroup 文件不在、PID 满了 exec 不进去）时返回 undefined。
 * Parse COUNTERS_CMD's output; undefined when unreadable (no cgroup files, or the PID quota is full so exec fails).
 */
export function parseCounters(out: string): LimitCounters | undefined {
  const oom = out.match(/^oom_kill (\d+)$/m);
  const pids = out.match(/^max (\d+)$/m);
  if (!oom && !pids) return undefined;
  return { oom: Number(oom?.[1] ?? 0), pids: Number(pids?.[1] ?? 0) };
}

/**
 * 比较前后计数，返回超限说明（中英按项目语言）；没超限返回 undefined。after 读不到但配了 PID 限额时也报一句
 *（PID 满了 exec 不进去本身就是超限的迹象），不当成没超限。
 * Compare counters and describe the limit hit (in the project language); undefined when none. When after is unreadable and a PID limit is set,
 * that's reported too (being unable to exec in is itself a sign the PID quota is full) rather than treated as no hit.
 * closed 为真（容器已关或正在关）时读不到计数不报（#331）。 / With closed set (the container is closed or closing), unreadable counters aren't reported (#331).
 */
export function describeLimitHit(before: LimitCounters | undefined, after: LimitCounters | undefined, limits: { memoryMb?: number; pids?: number }, closed = false): string | undefined {
  // 容器已经（或正在）关闭时读不到计数是因为容器没了，不是 PID 满了（#331）。 / Unreadable counters on a closed (or closing) container mean it's gone, not a full PID quota (#331).
  if (!after && closed) return undefined;
  if (!after) return limits.pids !== undefined ? t(`读不到容器的 cgroup 计数，可能是进程数到了上限 ${limits.pids}（runPolicy.resources.pids）`, `couldn't read the container's cgroup counters; the process count may have hit its limit of ${limits.pids} (runPolicy.resources.pids)`) : undefined;
  const base = before ?? { oom: 0, pids: 0 };
  const hits: string[] = [];
  if (after.oom > base.oom) hits.push(t(`内存超过上限 ${limits.memoryMb ?? "?"} MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）`, `memory exceeded its ${limits.memoryMb ?? "?"} MiB limit and a process was OOM-killed (runPolicy.resources.memoryMb)`));
  if (after.pids > base.pids) hits.push(t(`进程数到了上限 ${limits.pids ?? "?"}，新进程起不来（runPolicy.resources.pids）`, `the process count hit its limit of ${limits.pids ?? "?"} and new processes couldn't start (runPolicy.resources.pids)`));
  return hits.length ? t("资源超限：", "resource limit hit: ") + hits.join(t("；", "; ")) : undefined;
}

/**
 * 宿主机侧看进程数（podman stats 的 PIDs）：离 PID 上限不超过 pidsMargin 个时算进程数打满（失败的 shell 自己退了，名额会空出几个）。cgroup 的 pids.events 计数在
 * 命令刚失败时可能还没涨（整体验收 B2：门槛 "Cannot fork" 后读到 max 0），容器里的进程又还占着名额，所以失败后再从宿主机看一眼。
 * Process count from the host side (podman stats PIDs): within pidsMargin of the PID limit counts as full (the failed shell has exited, freeing a few slots). The cgroup pids.events counter
 * may not have moved yet when the command fails (acceptance B2: max 0 right after the gate's "Cannot fork") while the container's processes
 * still hold the slots, so after a failure we also look from the host.
 */
/** 上限的 2%，至少 3 个。 / 2% of the limit, at least 3. */
export const pidsMargin = (limit: number): number => Math.max(3, Math.ceil(limit * 0.02));
export function describePidsAtLimit(statsOut: string, limit: number): string | undefined {
  const now = Number(statsOut.trim().split("\n")[0]);
  if (!Number.isFinite(now) || statsOut.trim() === "" || now < limit - pidsMargin(limit)) return undefined;
  return t(`资源超限：进程数到了上限 ${limit}（现有 ${now} 个），新进程起不来（runPolicy.resources.pids）`, `resource limit hit: the process count hit its limit of ${limit} (${now} now) and new processes couldn't start (runPolicy.resources.pids)`);
}

// 进程退出时同步删掉还开着的容器（上游 registerShutdown 的简化版；正常路径由 close 删）。
// Synchronously remove still-open containers on process exit (a simplified upstream registerShutdown; close removes them normally).
const open = new Set<string>();
let hooked = false;
const hookExit = () => {
  if (hooked) return;
  hooked = true;
  process.once("exit", () => {
    for (const name of open) {
      try {
        // 沙箱容器连同它的预览网关（S11d，#285）；出口代理、服务容器没有预览网关。rm 带 -v 连匿名卷一起删（#462、#465）：
        // postgres / redis 镜像带 VOLUME，共享服务容器正常就是在退出钩子里删的，不带 -v 会留无名卷。
        // A sandbox goes with its preview gateway (S11d, #285); the egress proxy and service containers have none. The rm carries
        // -v so anonymous volumes go too (#462, #465): the postgres / redis images declare VOLUME, shared service containers are
        // normally removed right here, and without -v a nameless volume would be left behind.
        execFileSync("podman", ["rm", "-f", "-v", ...(name.startsWith("sandcastle-") ? ["--ignore", previewName(name)] : []), name], { stdio: "ignore", timeout: 5_000 });
      } catch {
        // 退出时删不掉就留给下次启动的孤儿清理（removeOrphanContainers）。 / Left for the next startup's orphan cleanup (removeOrphanContainers).
      }
    }
  });
};

// 宿主机 podman 辅助调用的超时（#340）：`podman rm -f` 等卡住时收尾也能在有限时间内结束，超时按失败处理。
// Timeout for host-side podman helper calls (#340): when `podman rm -f` and the like hang, teardown still ends in bounded time; a timeout counts as a failure.
export const RUN_TIMEOUT_MS = 120_000;
// exec 子进程退出后等 stdio 关闭的宽限期（#340）：过了还不关就按退出码返回。
// Grace after the exec child exits for its stdio to close (#340): past it, return by the exit code.
export const EXIT_GRACE_MS = 5_000;
// 看门狗探测容器里这条 exec 是否还有存活进程的间隔（#340）。 / How often the watchdog probes whether this exec still has live processes in the container (#340).
export const PROBE_MS = 60_000;

const run = (args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile("podman", args, { timeout: RUN_TIMEOUT_MS, killSignal: "SIGKILL" }, (error, stdout) => (error ? reject(new Error(`podman ${args[0]} failed: ${error.message}`)) : resolve(String(stdout))));
  });

/**
 * 把一个容器登记进「退出时删」的集合（沙箱、出口代理、共享服务容器都走它；ensureServices 的 onCreated 传它，
 * 服务容器超时没就绪也会在进程退出时被清掉）。
 * Register a container into the "remove on exit" set (sandboxes, the egress proxy and shared service containers all go through it;
 * ensureServices passes it as onCreated, so a service container that never became ready is still cleaned up on process exit).
 */
export function trackContainer(name: string): void {
  open.add(name);
  hookExit();
}

/**
 * worktree 的 .git 文件指向的 gitdir 和它检出的分支（读不到就是 undefined；minimal 下 actualMounts 直接拒绝起沙箱，#812）。
 * The gitdir a worktree's .git file points to and the branch it has checked out (undefined when unreadable; under minimal actualMounts then refuses to create the sandbox, #812).
 */
export function worktreeGit(worktreePath: string): { gitWorktreeDir?: string; branch?: string } {
  try {
    const gitWorktreeDir = readFileSync(join(worktreePath, ".git"), "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!gitWorktreeDir) return {};
    const branch = readFileSync(join(gitWorktreeDir, "HEAD"), "utf8").match(/^ref: refs\/heads\/(.+)$/m)?.[1]?.trim();
    return { gitWorktreeDir, branch };
  } catch {
    return {};
  }
}

/** 读出错误对象上的 code（不带 code 或不是对象时 undefined）。Reads the code off an error value (undefined when absent or not an object). */
function errnoCode(e: unknown): unknown {
  return typeof e === "object" && e !== null && "code" in e ? e.code : undefined;
}

/**
 * 放 .keep 失败时的警告文案（#924）：EEXIST 且路径已经是目录就算成功（并发下 recursive mkdir 报 EEXIST、
 * 但目录建出来了，静默返回 undefined）；EEXIST 但被别的东西占住时写明是什么类型——git 不会写 `.`
 * 开头的 ref 段，文件只可能是人手建的或外部工具写的，git fsck 会把它报成 badRefName，提示删掉
 * （下次启动会自动建成目录）；其他错误（含不带 code 的）照旧给「建不出来」文案。st 由调用方用
 * lstatSync(keep, { throwIfNoEntry: false }) 现查传入：lstat 不跟随符号链接，指向目录的符号链接不会被误判成目录。
 * Warning text for a failed .keep placement (#924): with EEXIST and the path already a directory, that's a success
 * (recursive mkdir can report EEXIST under concurrency even though the directory came out; return undefined silently);
 * with EEXIST but occupied by something else, name the type — git never writes a ref segment starting with `.`, so a
 * file can only be hand-made or written by an external tool, and git fsck would report it as badRefName; suggest
 * removing it (the next start creates the directory automatically). Other errors (including code-less ones) keep the
 * old "cannot create" text. st is looked up by the caller via lstatSync(keep, { throwIfNoEntry: false }): lstat doesn't
 * follow symlinks, so a symlink pointing at a directory isn't misread as a directory.
 */
export function keepWarning(keep: string, err: unknown, st: Stats | undefined): string | undefined {
  if (errnoCode(err) === "EEXIST") {
    if (st?.isDirectory()) return undefined;
    let kind: string;
    if (st?.isSymbolicLink()) kind = t("符号链接", "a symbolic link");
    else if (st?.isFile()) kind = t("普通文件", "a regular file");
    else kind = t("别的东西", "something else");
    return t(
      `占位目录 ${keep} 建不出来：这个位置被${kind}占用。git fsck 会把它报成 badRefName，建议删掉（rm ${keep}），下次启动会自动建成目录；沙箱照常启动`,
      `cannot create the placeholder directory ${keep}: its spot is taken by ${kind}. git fsck would report it as badRefName; consider removing it (rm ${keep}) — the next start creates the directory automatically; the sandbox still starts`,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  return t(`占位目录 ${keep} 建不出来（${msg}），沙箱照常启动`, `cannot create the placeholder directory ${keep} (${msg}); the sandbox still starts`);
}

/**
 * 实际挂进容器的挂载（S04a）：按模式走 planMounts；minimal 下叠上去的可写目录在宿主机上先建好（分支 ref 打包后 refs/heads/<前缀> 可能不存在），
 * 且本议题分支 ref 所在目录那一层必须真的在计划里、宿主机上真的是个目录（#812，fail fast）——worktree 读不到分支、计划缺该层、路径不是目录
 * 任一发生就抛错、容器不起：不然可写层落空要到交付会话最后的 git commit 才暴露，浪费一整个会话；也不放宽成整个 .git 可写（ADR 0012）。
 * deps 只给测试注入：真实 mkdirSync 碰到同名文件会报 EEXIST，「mkdir 没报错但路径不是目录」只有注入不报错的 mkdir 才走得到，plan 同理。
 * The mounts actually used (S04a): planMounts per the mode; under minimal the layered writable directories are created on the host first (after refs are packed,
 * refs/heads/<prefix> may not exist), and the layer for this ticket's branch ref directory must really be in the plan and really be a directory on the host
 * (#812, fail fast) — an unreadable worktree branch, a plan without the layer, or a path that isn't a directory each throw before the container starts:
 * otherwise the missing layer only surfaces at the delivery session's final git commit, wasting a whole session; .git is never widened to writable either (ADR 0012).
 * deps exists only for test injection: a real mkdirSync reports EEXIST on a same-named file, so "no mkdir error but the path isn't a directory" is only
 * reachable with an injected silent mkdir; the same goes for plan.
 */
export function actualMounts(co: { mounts: readonly { hostPath: string; sandboxPath: string; readonly?: boolean }[]; hostRepoPath: string; worktreePath: string }, mode: MountsMode, deps: { mkdir?: typeof mkdirSync; plan?: typeof planMounts } = {}): PlannedMount[] {
  const git = mode === "minimal" ? worktreeGit(co.worktreePath) : {};
  const planned = (deps.plan ?? planMounts)(co.mounts, { mode, hostRepoPath: co.hostRepoPath, worktreePath: co.worktreePath, ...git, exists: existsSync });
  // 每条可写层先建目录（#416）；建不出来的记下 mkdir 错误，下面的 fail fast 拿它说明原因。
  // Create each writable layer first (#416); mkdir errors are recorded so the fail fast below can name them.
  const mkdirErrors = new Map<string, string>();
  for (const m of planned) {
    if (m.kind !== "git-writable") continue;
    try {
      (deps.mkdir ?? mkdirSync)(m.hostPath, { recursive: true });
    } catch (e) {
      mkdirErrors.set(m.hostPath, e instanceof Error ? e.message : String(e));
    }
  }
  // 检查只作用于「minimal、不是 head 模式、计划里有 git-dir 挂载」的 co：head 模式（prep）不提交，planMounts 本来不叠可写层；
  // 没有 git-dir 挂载的 co 没有 git-writable 层（网络 / close 那几组用例），不会误伤。
  // The check only applies to a co that is "minimal, not head mode, with a git-dir mount in the plan": head mode (prep) doesn't commit and planMounts layers
  // nothing anyway; a co without a git-dir mount has no git-writable layers (the network / close cases), so it can't misfire.
  if (mode !== "minimal" || co.worktreePath === co.hostRepoPath || !planned.some((m) => m.kind === "git-dir")) return planned;
  let why: string | undefined;
  let refDir: string | undefined;
  if (!git.gitWorktreeDir || !git.branch) {
    why = t(`worktree 读不到检出的分支或它的 gitdir（${co.worktreePath} 的 .git 文件、gitdir 下的 HEAD）`, `the worktree's checked-out branch or its gitdir is unreadable (the .git file of ${co.worktreePath} and the HEAD under the gitdir)`);
  } else {
    // 与 writableGitPaths 同一算法：分支 ref 所在目录 = refs/heads/<前缀>，无斜杠分支就是 refs/heads 本身（照样放行）。
    // Same algorithm as writableGitPaths: the branch ref's directory is refs/heads/<prefix>, or refs/heads itself for a slash-free branch (which passes too).
    refDir = dirname(join(co.hostRepoPath, ".git", "refs", "heads", git.branch));
    if (!planned.some((m) => m.kind === "git-writable" && m.hostPath === refDir)) {
      why = t(`挂载计划里没有 ${refDir} 这一层`, `the mount plan has no layer for ${refDir}`);
    } else {
      const mkErr = mkdirErrors.get(refDir);
      // existsSync 对文件也返回 true、判断不出同名文件占位（且死代码：真占位时 mkdirSync 先报 EEXIST），改成 statSync 看是不是目录（#823）。
      // existsSync is true for files too and can't tell a same-named file apart (and was dead code anyway: a real occupation makes mkdirSync report EEXIST first), so stat for a directory instead (#823).
      if (mkErr !== undefined || !statSync(refDir, { throwIfNoEntry: false })?.isDirectory()) {
        const detail = mkErr !== undefined ? t(`mkdir：${mkErr}`, `mkdir: ${mkErr}`) : t(`mkdir 没报错，但 ${refDir} 不是目录（不存在，或被同名文件占用）`, `mkdir reported no error but ${refDir} is not a directory (missing, or occupied by a same-named file)`);
        why = t(`宿主机目录 ${refDir} 建不出来（${detail}）`, `host directory ${refDir} cannot be created (${detail})`);
      }
    }
  }
  if (why !== undefined) {
    throw new Error(t(
      `minimal 挂载缺本议题分支 ref 所在目录的可写层（refs 可写层缺失，refs/heads/<前缀>）：${why}。检查 worktree 的 .git 文件和 gitdir/HEAD、宿主机上该路径是否被同名文件占用；minimal 不会放宽成整个 .git 可写。`,
      `minimal mounts are missing the writable layer for this ticket's branch ref directory (refs writable layer missing, refs/heads/<prefix>): ${why}. Check the worktree's .git file and its gitdir/HEAD, and whether that path on the host is occupied by a same-named file; minimal never widens into a fully writable .git.`,
    ));
  }
  // 分支 ref 层没问题但其余可写层（objects / logs / gitdir）建不出来也拒绝起沙箱：fail-closed，与改前 mkdirSync 直接抛一致，只把文案写清楚。
  // With the branch ref layer fine but another writable layer (objects / logs / gitdir) uncreatable, refuse to start too: fail-closed, matching the old direct
  // mkdirSync throw, only with a clearer message.
  const failed = [...mkdirErrors.entries()].find(([p]) => p !== refDir);
  if (failed) throw new Error(t(`minimal 可写层 ${failed[0]} 建不出来：${failed[1]}`, `minimal writable layer ${failed[0]} cannot be created: ${failed[1]}`));
  // 分支 ref 前缀目录（refs/heads/<前缀>）里放一个空的占位目录 .keep：git 删分支或 pack-refs 会把变空的父目录一起删掉，目录一被重建（新 inode）
  // bind mount 还绑在旧 inode 上，沙箱里 git commit 就报 Read-only file system（#697）。占位目录让前缀目录永远不为空、不会被删；用目录不用文件，
  // 散落的 .keep 文件会被 git fsck 报成 badRefName。放失败只打一行警告、照常起沙箱（目录被删只是少数情况，不因此 fail-closed）；
  // EEXIST 时按 keepWarning 区分：已经是目录就静默当成功（并发建沙箱的竞态），被文件等占住才警告并给处理建议（#924）。
  // 分支名不带斜杠时 refDir 就是 refs/heads 本身，git 从不删它，不用放。
  // Place an empty placeholder directory .keep inside the branch ref prefix directory (refs/heads/<prefix>): git deletes emptied parent directories when
  // deleting a branch or packing refs, and once that directory is recreated (new inode) the bind mount still points at the old one, so git commit inside
  // the sandbox reports Read-only file system (#697). The placeholder keeps the prefix directory non-empty so it survives; a directory, not a file, because
  // a stray .keep file is reported by git fsck as badRefName. Failure to place it only warns and the sandbox still starts (the deleted-directory case is
  // rare, so no fail-closed here); with EEXIST keepWarning tells the cases apart: an existing directory counts as a success (a race of concurrent sandbox
  // starts, silent), only a file etc. in the way warns with handling advice (#924). With a slash-free branch refDir is refs/heads itself, which git never
  // deletes, so nothing is placed.
  if (refDir && refDir !== join(co.hostRepoPath, ".git", "refs", "heads")) {
    const keep = join(refDir, ".keep");
    try {
      (deps.mkdir ?? mkdirSync)(keep, { recursive: true });
    } catch (e) {
      // 只有 EEXIST 才查类型；lstat 自己也可能抛（如前缀目录缺 x 权限时的 EACCES），抛了就当查不到、落到「别的东西」警告，保证这段永不抛。
      // Look up the type only on EEXIST; lstat can throw too (e.g. EACCES when the prefix directory lacks the x bit), which counts as unknown and falls
      // through to the "something else" warning, so this block never throws.
      let st: Stats | undefined;
      if (errnoCode(e) === "EEXIST") {
        try {
          st = lstatSync(keep, { throwIfNoEntry: false });
        } catch {
          st = undefined;
        }
      }
      const line = keepWarning(keep, e, st);
      if (line !== undefined) console.warn(`  ⚠ ${line}`);
    }
  }
  return planned;
}

/**
 * 带内存 / PID 限额和 --init 的 Podman provider。镜像名默认用上游的 defaultImageName（sandcastle:<目录名小写>）。
 * A Podman provider with memory / PID limits and --init. The image defaults to upstream's defaultImageName (sandcastle:<lowercased dir>).
 */
export function limitedPodman(options: LimitedPodmanOptions): SandboxProvider {
  return createBindMountSandboxProvider({
    name: "podman",
    env: options.env,
    sandboxHomedir: HOME,
    create: async (co): Promise<BindMountSandboxHandle> => {
      const name = `sandcastle-${randomUUID()}`;
      const workdir = co.mounts.find((m) => m.hostPath === co.worktreePath)?.sandboxPath ?? `${HOME}/workspace`;
      const image = options.imageName ?? defaultImageName(co.hostRepoPath);
      await run(["image", "inspect", image]).catch(() => {
        throw new Error(`Image '${image}' not found locally. Build it first with 'podman build -t ${image} .'`);
      });
      const mounts = actualMounts(co, options.mountsMode ?? "default");
      // internal 网络（S04b）：先确保出口代理就绪（每个进程一次），容器只接 internal 网络，代理地址经环境变量给进去。代理容器退出时一起删。
      // Internal network (S04b): make sure the egress proxy is up first (once per process); the container joins only the internal network and gets the proxy address via env. The proxy is removed on exit too.
      const egress = options.networkMode === "internal"
        ? await ensureEgress(run, { hostRepoPath: co.hostRepoPath, image, onCreated: trackContainer })
        : undefined;
      const env = { ...co.env, ...(egress ? proxyEnv(egress.proxy) : {}), HOME };
      // 沙箱网络（S07b，#315）：internal 接 egress 的网络；default 下声明了服务时接服务网络，没声明就保持 podman 默认网络。
      // The sandbox network (S07b, #315): internal joins the egress network; under default with services declared it joins the services network, otherwise podman's default network stays.
      const envFile = writeEnvFile(env);
      // 先登记再 run（#1236）：run 超时被 SIGKILL 时容器可能已经建好，登记放在成功之后退出清理就删不到它；下面的补删失败时也靠这份登记兜底。
      // Register before run (#1236): a run killed on timeout may already have created the container, and registering after success would hide it
      // from the exit cleanup; the removal below relies on this registration as its fallback too.
      trackContainer(name);
      try {
        await run(runArgs({ name, image, workdir, envFile: envFile.file, mounts, cpus: options.cpus, memoryMb: options.memoryMb, pids: options.pids, network: egress?.network ?? options.serviceNetwork }));
      } catch (e) {
        // run 失败或超时时容器可能已经建好：补删一次，--ignore 容忍还没建出来的情况；补删吞掉自己的错误、run 的原错误照抛。
        // On a failed or timed-out run the container may already exist: remove it once, --ignore tolerating a container that never got
        // created; the removal swallows its own error and the original run error rethrows.
        await run(["rm", "-f", "--ignore", "-v", name]).catch(() => "");
        throw e;
      } finally {
        try {
          rmSync(envFile.dir, { recursive: true, force: true });
        } catch {
          // 删不掉的临时目录留给系统清理，不吞 run 的错误。 / An undeletable temp dir is left to the OS; the run error isn't swallowed.
        }
      }

      const readCounters = async (): Promise<LimitCounters | undefined> => parseCounters(await run(["exec", name, "sh", "-c", COUNTERS_CMD]).catch(() => ""));

      // 正在跑的 exec 数：只有一条时超时收割才扫全容器（别的命令的进程不能误杀）。 / Execs in flight: only with exactly one does a timeout sweep the whole container (other commands' processes must not be killed).
      let active = 0;
      // 超时收割：容器里以 root 跑 REAP_SCRIPT（sudo 起的进程也收得掉），KILL 后仍有残留就 podman kill 停容器。返回给 stderr 的说明。
      // Timeout reaping: run REAP_SCRIPT as root in the container (so sudo'd processes are collected too); anything left after KILL triggers podman kill. Returns the note for stderr.
      const reap = async (id: string, sweep: boolean, limitS: number): Promise<string> => {
        const out = await run(["exec", "--user", "0", name, "sh", "-c", REAP_SCRIPT, "sandpipe-reap", id, sweep ? "1" : "0", String(REAP_GRACE_S)]).catch((e: Error) => e.message);
        const { killed, left } = parseReap(out);
        const reason = describeTimeout("command", limitS, `${killed} ${t("个进程", killed === 1 ? "process" : "processes")}`);
        console.warn(`  ⚠ ${name.slice(0, 22)}：${reason}`);
        if (!left) return reason;
        await run(["kill", name]).catch(() => "");
        const stopped = t("KILL 之后仍有残留进程，已停掉容器", "processes survived KILL; the container was stopped");
        console.warn(`  ⚠ ${name.slice(0, 22)}：${stopped}`);
        return `${reason}${t("；", "; ")}${stopped}`;
      };

      const execRaw = (command: string, opts?: { onLine?: (line: string) => void; cwd?: string; sudo?: boolean; stdin?: string }): Promise<ExecResult> =>
        new Promise((resolve, reject) => {
          const id = randomUUID().slice(0, 12);
          const args = ["exec", "-e", `SANDPIPE_EXEC=${id}`];
          if (opts?.stdin !== undefined) args.push("-i");
          if (opts?.cwd) args.push("-w", opts.cwd);
          args.push(name, ...wrapCommand(id, opts?.sudo ? `sudo ${command}` : command));
          const proc = spawn("podman", args, { stdio: [opts?.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
          active++;
          if (opts?.stdin !== undefined) {
            proc.stdin?.write(opts.stdin);
            proc.stdin?.end();
          }
          let timedOut: Promise<string> | undefined;
          const limitS = options.commandS;
          const timer = limitS === undefined ? undefined : setTimeout(() => {
            timedOut = reap(id, active === 1, limitS).finally(() => proc.kill());
          }, limitS * 1000);
          // settle 只发生一次（#340）：close、exit 宽限期、看门狗三条路谁先到算谁，active 也只减一次。
          // Settle exactly once (#340): close, the exit grace and the watchdog race and the first wins; active drops exactly once too.
          let settled = false;
          let grace: NodeJS.Timeout | undefined;
          let watchdog: NodeJS.Timeout | undefined;
          const settle = (finish: () => void) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (grace) clearTimeout(grace);
            if (watchdog) clearInterval(watchdog);
            active--;
            finish();
          };
          proc.on("error", (e) => settle(() => reject(new Error(`podman exec failed: ${e.message}`))));
          let out = "";
          let err = "";
          const keep = (s: string) => (s.length > TAIL_CHARS ? s.slice(-TAIL_CHARS) : s);
          if (opts?.onLine) {
            const onLine = opts.onLine;
            createInterface({ input: proc.stdout! }).on("line", (line) => {
              out = keep(out ? `${out}\n${line}` : line);
              onLine(line);
            });
          } else proc.stdout?.on("data", (c: Buffer) => (out += c.toString()));
          proc.stderr?.on("data", (c: Buffer) => (err = opts?.onLine ? keep(err + c.toString()) : err + c.toString()));
          const finish = async (code: number | null) => {
            // 超时：等收割做完再返回，退出码按 timeout(1) 的惯例给 124，stderr 末尾写明原因。
            // Timed out: wait for reaping to finish, return exit code 124 per timeout(1)'s convention, and state the reason at the end of stderr.
            // code 为 null 是 podman exec 客户端被信号杀掉，按上游 podman() 的口径返回 1，不当成命令成功（#1278 打回意见）。
            // A null code means the podman exec client was killed by a signal; return 1 per upstream podman()'s convention instead of success (#1278 review).
            const note = timedOut ? await timedOut : undefined;
            settle(() => resolve(note !== undefined ? { stdout: out, stderr: `${err}\n[sandpipe] ${note}\n`, exitCode: 124 } : { stdout: out, stderr: err, exitCode: code ?? 1 }));
          };
          proc.on("close", (code) => void finish(code));
          // 子进程退出了但 stdio 管道一直不关（容器里有后台进程攥着管道）：宽限期后按退出码返回（#340）。
          // The child exited but its stdio never closes (a background process in the container holds the pipe): return by the exit code after the grace (#340).
          proc.on("exit", (code) => {
            grace = setTimeout(() => {
              proc.stdout?.destroy();
              proc.stderr?.destroy();
              void finish(code);
            }, EXIT_GRACE_MS);
            grace.unref();
          });
          // 看门狗（#340）：容器里这条 exec 已经没有存活进程（连续两次探测为 0）而 podman exec 还不返回，就杀掉它判失败。
          // 探测失败只算未知、不判死。说明里带 timed out（走临时错误重试），不写 SIGTERM / SIGINT 或 runPolicy 键名。
          // Watchdog (#340): when this exec has no live processes left in the container (two probes in a row say 0) yet podman exec hasn't
          // returned, kill it and fail. A failed probe is unknown, never dead. The note says timed out (retried as transient) and never
          // SIGTERM / SIGINT or a runPolicy key.
          let zeros = 0;
          watchdog = setInterval(() => {
            void run(["exec", "--user", "0", name, "sh", "-c", ALIVE_SCRIPT, "sandpipe-alive", id]).then(parseAlive, () => undefined).then((alive) => {
              if (settled) return;
              zeros = alive === 0 ? zeros + 1 : 0;
              if (zeros < 2) return;
              proc.kill("SIGKILL");
              proc.stdout?.destroy();
              proc.stderr?.destroy();
              const note = t("agent 进程已退出但 podman exec 没有返回，会话 timed out，已强制结束", "the agent process exited but podman exec never returned; the session timed out and was force-ended");
              console.warn(`  ⚠ ${name.slice(0, 22)}：${note}`);
              settle(() => resolve({ stdout: out, stderr: `${err}\n[sandpipe] ${note}\n`, exitCode: 137 }));
            });
          }, PROBE_MS);
          watchdog.unref();
        });

      const limited = options.memoryMb !== undefined || options.pids !== undefined;
      // close() 一开始就置位（#331）：之后结束的 exec 读不到计数不报 PID 超限。 / Set at the start of close() (#331): execs ending afterwards don't report a PID limit for unreadable counters.
      let closing = false;
      return {
        worktreePath: workdir,
        exec: async (command, opts) => {
          const before = limited ? await readCounters() : undefined;
          const result = await execRaw(command, opts);
          if (!limited || result.exitCode === 0) return result;
          // 先读完计数再看 closing：被取消的 exec 要等容器删掉才结束，那时 close() 已经同步置位（#331）。
          // Read the counters before checking closing: a cancelled exec only ends once the container is removed, by which time close() has set it synchronously (#331).
          const after = await readCounters();
          // 读不到计数、又不是自己在关：先看容器还在不在跑。被外部删掉或杀掉（podman kill / rm、虚拟机重启）时如实说明，不当成 PID 满了（S14 演练 D2，#217）。
          // Unreadable counters and not closing ourselves: check whether the container is still running first. When it was killed or removed
          // outside (podman kill / rm, a VM restart) say so instead of calling it a full PID quota (S14 drill D2, #217).
          if (!after && !closing && !(await run(["inspect", "--format", "{{.State.Running}}", name]).then((o) => o.trim() === "true", () => false))) {
            const gone = t("沙箱容器已经不在了（被外部停掉或删掉），这次命令随之中断", "the sandbox container is gone (stopped or removed outside this run), so the command was cut off");
            console.warn(`  ⚠ ${name.slice(0, 22)}：${gone}`);
            return { ...result, stderr: `${result.stderr}\n[sandpipe] ${gone}\n` };
          }
          // 计数没涨也再从宿主机看一眼进程数（B2）；容器在关时不看。 / Counters unchanged: also check the process count from the host (B2); not while closing.
          const hit = describeLimitHit(before, after, options, closing)
            ?? (options.pids !== undefined && !closing ? await run(["stats", "--no-stream", "--format", "{{.PIDs}}", name]).then((o) => describePidsAtLimit(o, options.pids!), () => undefined) : undefined);
          if (!hit) return result;
          console.warn(`  ⚠ ${name.slice(0, 22)}：${hit}`);
          return { ...result, stderr: `${result.stderr}\n[sandpipe] ${hit}\n` };
        },
        interactiveExec: (args, opts) =>
          new Promise((resolve, reject) => {
            const tty = "isTTY" in opts.stdin && (opts.stdin as { isTTY?: boolean }).isTTY;
            const pargs = ["exec", tty ? "-it" : "-i", ...(opts.cwd ? ["-w", opts.cwd] : []), name, ...args];
            const proc = spawn("podman", pargs, { stdio: [opts.stdin as never, opts.stdout as never, opts.stderr as never] });
            proc.on("error", (e) => reject(new Error(`podman exec failed: ${e.message}`)));
            // code 为 null 是客户端被信号杀掉，按上游 podman() 的口径返回 1，不当成命令成功（#1278 打回意见）。
            // A null code means the client was killed by a signal; return 1 per upstream podman()'s convention instead of success (#1278 review).
            proc.on("close", (code) => resolve({ exitCode: code ?? 1 }));
          }),
        copyFileIn: async (hostPath, sandboxPath) => void (await run(["cp", hostPath, `${name}:${sandboxPath}`])),
        copyFileOut: async (sandboxPath, hostPath) => void (await run(["cp", `${name}:${sandboxPath}`, hostPath])),
        close: async () => {
          closing = true;
          // 任务结束连同预览网关一起关（S11d，#285）；没开过预览时 --ignore 什么也不做。沙箱容器带 -v 连匿名卷删（#462、#465）；
          // 预览网关 --rm 起、没有卷，不用带。rm 成功后才注销登记（#1236）：失败时登记保留，退出清理还会再删一次。
          // Task end closes the preview gateway too (S11d, #285); --ignore makes it a no-op when no preview was opened. The sandbox's
          // rm carries -v so anonymous volumes go with it (#462, #465); the gateway runs --rm and has no volumes, so no -v there.
          // Registration is dropped only after a successful rm (#1236): on failure it stays and the exit cleanup removes the container instead.
          await run(["rm", "-f", "--ignore", previewName(name)]).catch(() => "");
          await run(["rm", "-f", "-v", name]);
          open.delete(name);
        },
      };
    },
  });
}
