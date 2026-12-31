// 一次运行的生命周期：同一仓库只许一个 sandpipe 在跑（锁文件）、启动前查 podman、清理孤儿容器、中断时的提示、报错只取一行（已知敏感值脱敏，#236）、临时错误等一会儿整步重跑。
// 纯函数和带注入的函数放在这里，main.ts 加载时就跑主循环、不能直接测。
// Lifecycle of one run: only one sandpipe per repository (lock file), a podman check before starting, orphan container cleanup, the interrupt notice, one-line errors (known secrets redacted, #236), transient errors rerun after a wait.
// Pure and injectable functions live here; main.ts runs the main loop on load and can't be tested directly.

import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { leaseValid, machineId, procStartTime, readLease, refreshHeartbeat, type Lease, type LeaseDeps } from "./lease.ts";
import { redactKnown } from "./redact.ts";
import { REMOTE_TRANSIENT, shellQuote, trySh, type TryResult } from "./shell.ts";
import { t } from "./term.ts";

// ---------------------------------------------------------------------------
// 运行锁 / Run lock
// ---------------------------------------------------------------------------

/** 锁文件，在 .sandcastle/logs/ 下（已被 .sandcastle/.gitignore 忽略）。 / The lock file, under .sandcastle/logs/ (ignored by .sandcastle/.gitignore). */
export const RUN_LOCK_FILE = ".sandcastle/logs/run.lock";

/** pid 对应的进程还活着没有：kill(pid, 0) 不发信号只做检查；EPERM 说明进程在、只是不归我们管。 / Whether the pid is alive: kill(pid, 0) only checks; EPERM means it exists but isn't ours. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type RunLock =
  | { ok: true; release: () => void; heartbeat: () => void; lease: Lease; stale?: number }
  | { ok: false; pid: number; holder?: Lease };

/** 空锁（O_EXCL 建好、租约还没写进去）重读几次：等另一进程把租约写进来，共约 100ms（#284）。 / How many times an empty lock (created with O_EXCL, lease not yet written) is reread: waiting for the other process to write its lease in, ~100ms in total (#284). */
export const EMPTY_LOCK_RETRIES = 5;
/** 每次重读前同步等的毫秒数（#284）。 / Milliseconds to wait synchronously before each reread (#284). */
export const EMPTY_LOCK_WAIT_MS = 20;
/** 空锁要老过这个毫秒数才按残留接管（#284）。秒级：有的文件系统 mtime 精度只有 2 秒。 / An empty lock is taken over as leftover only beyond this many ms (#284). Seconds-scale: some filesystems' mtime granularity is 2 seconds. */
export const EMPTY_LOCK_STALE_MS = 5_000;

/** 拿运行锁的探测：租约探测之外加同步等待和 mtime（分辨刚建的空锁与残留的空锁，测试可注入，#284）。 / Probes for taking the run lock: the lease probes plus a synchronous wait and mtime (telling a freshly created empty lock from a leftover one; injectable for tests, #284). */
export type RunLockDeps = LeaseDeps & {
  /** 同步睡 ms 毫秒（默认 Atomics.wait）：空锁重读之间的间隔。 / Sleep for ms milliseconds synchronously (Atomics.wait by default): the gap between empty-lock rereads. */
  sleepSync?: (ms: number) => void;
  /** 锁文件的修改时间（毫秒）。 / The lock file's modification time (milliseconds). */
  mtimeMs?: (path: string) => number;
};

/**
 * 拿运行锁（S10a，#278 起是租约）：锁文件不存在就建（O_EXCL，写入一份租约——pid、host、本机标识（#483，取得到才带）、
 * 进程启动时间、拿锁时间和心跳）；存在时读出租约判有效性（leaseValid）：无效（pid 死了、PID 被复用）就接管，有效（另一控制进程活着，
 * 或租约在另一台机器上）拿不到并带回持有者。旧格式（文件里只有一个 pid）照旧能读。
 * 读到空内容（或只有空白）是另一进程 O_EXCL 刚建好、租约还没写进去（#284）：不当垃圾接管——先短暂重读几次等它写完，
 * 仍为空且按 mtime 超过 EMPTY_LOCK_STALE_MS 才按残留接管，否则拿不到（不带持有者）。非空但损坏的内容仍按垃圾接管。
 * 拿到后可用 heartbeat 刷 heartbeatAt（只作展示，不参与接管判断；写失败只警告）；release 只删内容仍是自己租约的锁文件。
 * Take the run lock (a lease since S10a, #278): create the file (O_EXCL, holding a lease — pid, host, the machine
 * identity when available (#483), process start time, acquisition and heartbeat times) if missing; when it exists,
 * read the lease and judge validity
 * (leaseValid): invalid (dead pid, reused PID) means takeover; valid (another live control process, or a lease on
 * another machine) means we can't take it and the holder comes back. The old format (a bare pid) still reads.
 * Empty (or whitespace-only) contents mean another process just created the lock with O_EXCL and hasn't written its
 * lease in yet (#284): it isn't taken over as garbage — the lock is reread briefly for the write to land, and only an
 * empty lock still older than EMPTY_LOCK_STALE_MS by mtime is taken over as leftover; otherwise the lock can't be
 * taken (no holder comes back). Non-empty but corrupt contents are still taken over as garbage.
 * Once held, heartbeat refreshes heartbeatAt (display only, never part of the takeover decision; write failures only
 * warn); release only deletes the file while it still holds our lease.
 */
export function acquireRunLock(
  path: string,
  pid = process.pid,
  alive: (pid: number) => boolean = pidAlive,
  deps: RunLockDeps = {},
): RunLock {
  mkdirSync(dirname(path), { recursive: true });
  const host = deps.hostname?.() ?? hostname();
  const sleepSync = deps.sleepSync ?? ((ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const mtimeOf = deps.mtimeMs ?? ((p: string) => statSync(p).mtimeMs);
  // 只有 ENOENT（别人刚删掉）当没有、进下一轮；其他读错误（EACCES 等）照旧抛出——不当残留锁删、不接管（ADR 0009：
  // 读不出来只能导向不接管）。release 里调用时外层 catch 兜住，照样不删。
  // Only ENOENT (someone just deleted it) counts as absent and moves to the next round; other read errors (EACCES
  // etc.) throw as before — never deleted as a stale lock, never taken over (ADR 0009: unreadable may only lead to
  // not taking over). Inside release the outer catch absorbs it, so nothing is deleted there either.
  const readHeld = (): Lease | null => {
    try {
      return readLease(readFileSync(path, "utf8"), host);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  };
  // 读原文（不解析）：空内容分支要看 trim 后的原文——readLease 把空串也归成 null，分不出「刚建的空锁」和「垃圾」。
  // Reads the raw contents (no parsing): the empty branch needs the trimmed raw text — readLease folds an empty
  // string into null too, which can't tell a freshly created empty lock from garbage.
  const readRaw = (): string | null => {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  };
  let stale: number | undefined;
  for (let tries = 0; tries < 2; tries++) {
    const stamp = (deps.now?.() ?? new Date()).toISOString();
    // machineId 取不到时是 undefined，JSON.stringify 自然省略（旧读法照旧）。 / machineId is undefined when
    // unavailable, and JSON.stringify omits it (the old readers are unaffected).
    let lease: Lease = { pid, host, machineId: (deps.machineId ?? machineId)(), procStart: (deps.procStart ?? procStartTime)(pid), startedAt: stamp, heartbeatAt: stamp };
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, `${JSON.stringify(lease)}\n`);
      closeSync(fd);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let raw = readRaw();
      if (raw !== null && raw.trim() === "") {
        // 空内容（或只有空白）：多半是另一进程 O_EXCL 刚建好、租约还没写进去（#284）——当垃圾接管会让两边都拿到锁。
        // 先短暂重读等它写完：读到 ENOENT 进下一轮抢锁，读到非空按租约流程判断。
        // Empty (or whitespace-only): most likely another process just created it with O_EXCL and hasn't written its
        // lease in yet (#284) — taking it over as garbage would leave both sides holding the lock. Reread briefly for
        // the write to land: ENOENT moves on to the next round; non-empty goes through the lease flow.
        for (let i = 0; i < EMPTY_LOCK_RETRIES; i++) {
          sleepSync(EMPTY_LOCK_WAIT_MS);
          raw = readRaw();
          if (raw === null || raw.trim() !== "") break;
        }
        if (raw === null) continue;
        if (raw.trim() === "") {
          // 重读完仍为空：按 mtime 分辨刚建和残留；年龄为负（时钟回拨）当刚建，fail-closed 不接管。
          // Still empty after the rereads: mtime tells fresh from leftover; a negative age (clock rolled back) counts
          // as fresh — fail-closed, no takeover.
          let mtime: number;
          try {
            mtime = mtimeOf(path);
          } catch (e2) {
            if ((e2 as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw e2;
          }
          const age = (deps.now?.() ?? new Date()).getTime() - mtime;
          if (!(age > EMPTY_LOCK_STALE_MS)) return { ok: false, pid: 0 };
          try {
            unlinkSync(path);
          } catch {
            // 别的进程刚删掉 / another process just deleted it
          }
          continue;
        }
      }
      const held = raw === null ? null : readLease(raw, host);
      if (held !== null && (held.pid !== pid || held.host !== host) && leaseValid(held, { ...deps, alive })) return { ok: false, pid: held.pid, holder: held };
      stale = held?.pid;
      try {
        unlinkSync(path);
      } catch {
        // 别的进程刚删掉 / another process just deleted it
      }
      continue;
    }
    const heartbeat = () => {
      try {
        const next = refreshHeartbeat(path, lease, deps);
        if (next !== null) lease = next;
      } catch (e) {
        // 只记录不挡运行：心跳丢了不影响接管判断（接管从不看心跳）。 / Recorded only, never blocking: a lost heartbeat can't change takeover, which never looks at heartbeats.
        console.warn(t(`  ⚠ 运行锁心跳没写上（不影响运行）：`, `  ⚠ Couldn't write the run-lock heartbeat (the run is unaffected): `) + errorLine(e));
      }
    };
    const release = () => {
      try {
        const cur = readHeld();
        if (cur !== null && cur.pid === lease.pid && cur.host === lease.host && cur.startedAt === lease.startedAt) unlinkSync(path);
      } catch {
        // 已经没了 / already gone
      }
    };
    // lease 用 getter：心跳会换掉闭包里的租约对象，调用方（startDelivery 记 resource）要拿到最新的那份。 / lease as a getter: heartbeat swaps the closure's lease object, and callers (startDelivery recording resource) need the latest one.
    return stale === undefined
      ? { ok: true, release, heartbeat, get lease() { return lease; } }
      : { ok: true, release, heartbeat, get lease() { return lease; }, stale };
  }
  // 两次都抢输了：当作有别的进程在跑。 / Lost the race twice: treat it as another process running.
  const held = readHeld();
  return { ok: false, pid: held?.pid ?? 0, holder: held ?? undefined };
}

// ---------------------------------------------------------------------------
// podman：可用性与孤儿容器 / podman: availability and orphan containers
// ---------------------------------------------------------------------------

/** 可注入的命令执行器（默认 trySh；第 4 个参数是输出上限 maxBuffer，没传就是 shell.ts 的默认值）。 / An injectable command runner (trySh by default; the 4th parameter is the output cap maxBuffer, shell.ts's default when not passed). */
export type Run = (cmd: string, args: string[], timeout?: number, maxBuffer?: number) => TryResult;

/**
 * podman 能不能用（macOS 上 podman machine 没起时 `podman info` 失败）。能用返回 null，否则返回一行原因。
 * Whether podman is usable (`podman info` fails on macOS when the podman machine isn't running). Returns null when usable, otherwise a one-line reason.
 */
export function podmanProblem(run: Run = trySh): string | null {
  const r = run("podman", ["info", "--format", "{{.Host.Arch}}"], 60_000);
  if (r.ok) return null;
  const line = r.out.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return line.replace(/^Error:\s*/i, "").slice(0, 300);
}

/**
 * podman 自身连不上时的报错（在 exec 结果的 stderr 里；门槛命令的 `2>&1` 在容器内，管不到 podman 自己的错误）。
 * podman's own connection errors (in the exec result's stderr; the gate command's `2>&1` runs inside the container and doesn't catch podman's own errors).
 */
export const PODMAN_CONNECTION = /Cannot connect to Podman|ssh: handshake failed|connection reset by peer|podman rm failed/i;

/** 门槛基础设施故障的报错前缀（main.ts 的 TRANSIENT 认它）。 / Prefix of gate infrastructure errors (matched by TRANSIENT in main.ts). */
export const GATE_INFRA_PREFIX = "gate infra:";

/**
 * 门槛进程被基础设施杀掉（podman 断连等）：不是门槛失败，抛给 retryTransient 整步重跑。
 * The gate process was killed by infrastructure (podman disconnected, etc.): not a gate failure; thrown to retryTransient to rerun the whole step.
 */
export class GateInfraError extends Error {
  constructor(reason: string) {
    super(`${GATE_INFRA_PREFIX} ${reason}`);
    this.name = "GateInfraError";
  }
}

/** 门槛环境类错误的报错前缀（main.ts 的 TRANSIENT 认它）。 / Prefix of gate environment errors (matched by TRANSIENT in main.ts). */
export const GATE_ENV_PREFIX = "gate env:";

/**
 * 门槛依赖的服务连不上（数据库 ECONNREFUSED、DNS 失败、容器运行时断开）：不是代码的错，不进 fix 会话，抛给 retryTransient 定时重跑。
 * A service the gate depends on is unreachable (database ECONNREFUSED, DNS failure, container runtime down): not the code's fault; no fix session, thrown to retryTransient to rerun later.
 */
export class GateEnvError extends Error {
  constructor(line: string) {
    super(`${GATE_ENV_PREFIX} ${line}`);
    this.name = "GateEnvError";
  }
}

/**
 * 资源超限（S09c-1，#289）：门槛命令被内存 / PID / 单条命令时长上限终止，stderr 里带着 podman.ts 追加的 [sandpipe] 行。
 * 不是门槛失败：fix 改代码救不了限额，抛出去停掉当前尝试、打 stuck；retryTransient 也不重跑（重跑只会原样再撞一次）。
 * message 就是那一行（保留 [sandpipe] 前缀）：events.ts 的 RESOURCE 正则靠它把失败事件判成 resource。
 * A resource limit (S09c-1, #289): a gate command was killed by the memory / PID / per-command time cap, with the [sandpipe] line podman.ts appends in stderr.
 * Not a gate failure: a fix can't code its way past a cap; it's thrown out to stop the current attempt and mark the ticket stuck, and never rerun by retryTransient (a rerun would just hit it again).
 * The message is that line (the [sandpipe] prefix kept): events.ts's RESOURCE regex relies on it to classify the failure event as resource.
 */
export class ResourceLimitError extends Error {
  constructor(line: string) {
    super(line);
    this.name = "ResourceLimitError";
  }
}

/** 资源超限行：[sandpipe] 开头且带 runPolicy.resources. / runPolicy.timeouts.（podman.ts 的 describeLimitHit / describeTimeout 写的，中英都算）。 / A resource-limit line: starts with [sandpipe] and carries runPolicy.resources. / runPolicy.timeouts. (written by podman.ts's describeLimitHit / describeTimeout, zh and en both). */
const RESOURCE_LIMIT_LINE = /^\[sandpipe\].*(runPolicy\.resources\.|runPolicy\.timeouts\.)/;

/**
 * 取 stderr 里第一条资源超限行（[sandpipe] 且含 runPolicy.resources. / runPolicy.timeouts.），没有返回 null。
 * 正则和 events.ts 的 RESOURCE 各留一份：那边依赖这边（agentAuthReason），反向 import 会成环。
 * The first resource-limit line in stderr ([sandpipe] plus runPolicy.resources. / runPolicy.timeouts.); null when there's none.
 * The regex is a second copy beside events.ts's RESOURCE: that module depends on this one (agentAuthReason), so importing back would be a cycle.
 */
export function resourceLimitLine(stderr: string): string | null {
  for (const raw of stderr.split("\n")) {
    const line = raw.trim();
    if (RESOURCE_LIMIT_LINE.test(line)) return line;
  }
  return null;
}

/** 沙箱容器被外部停掉的那一行：podman.ts 在 exec 的 stderr 里追加的 [sandpipe] 行（中英两种文案都认）。 / The sandbox-gone line: the [sandpipe] line podman.ts appends to an exec's stderr (both zh and en wording). */
const SANDBOX_GONE_LINE = /^\[sandpipe\].*(沙箱容器已经不在了|sandbox container is gone)/;

/**
 * 报错里第一条「沙箱容器已经不在了」行，没有返回 null。agent 的 AgentError 把 stderr 拼在 message 第二行之后，errorLine 只取首行会丢掉它，所以逐行找。
 * The first "sandbox container is gone" line in an error, or null. The agent's AgentError puts stderr after the message's first line, which errorLine alone would drop, so scan every line.
 */
export function sandboxGoneLine(e: unknown): string | null {
  const raw = e as { message?: unknown; stderr?: unknown } | undefined;
  const text = [String(e ?? ""), typeof raw?.message === "string" ? raw.message : "", typeof raw?.stderr === "string" ? raw.stderr : ""].join("\n");
  for (const l of text.split("\n")) {
    const line = l.trim();
    if (SANDBOX_GONE_LINE.test(line)) return line;
  }
  return null;
}

/** Fargate Spot 回收标记行：src/sandbox/ecs.ts 在 Spot 回收错误里另起一行加的 [sandpipe] 行（中英两种文案都认）。 / The Fargate Spot reclaim line: the [sandpipe] line src/sandbox/ecs.ts appends to a Spot-reclaim error (both zh and en wording). */
const SPOT_RECLAIMED_LINE = /^\[sandpipe\].*(Fargate Spot 回收了沙箱任务|Fargate Spot reclaimed the sandbox task)/;

/**
 * 报错里第一条 Fargate Spot 回收标记行，没有返回 null（E4，#501）。照 sandboxGoneLine 逐行找：原错误首行是 exec 断开的
 * TypeError: fetch failed，标记行在第二行。正则和 ecs.ts 的标记文案各留一份（SANDBOX_GONE_LINE 同款约定：标记文案是
 * 两个模块间的稳定契约，不互相 import）。
 * The first Fargate Spot reclaim marker line in an error, or null (E4, #501). Scans every line like sandboxGoneLine: the
 * original first line is a severed exec's TypeError: fetch failed and the marker rides the second line. The regex is a second
 * copy beside ecs.ts's marker wording (the same convention as SANDBOX_GONE_LINE: the marker wording is a stable contract
 * between the two modules, never imported across).
 */
export function spotReclaimedLine(e: unknown): string | null {
  const raw = e as { message?: unknown; stderr?: unknown } | undefined;
  const text = [String(e ?? ""), typeof raw?.message === "string" ? raw.message : "", typeof raw?.stderr === "string" ? raw.stderr : ""].join("\n");
  for (const l of text.split("\n")) {
    const line = l.trim();
    if (SPOT_RECLAIMED_LINE.test(line)) return line;
  }
  return null;
}

/**
 * Fargate Spot 回收的单独重跑上限（E4，#501）：不占 TRANSIENT_RETRY_WAITS_MS 的三次普通重试——回收是外部容量事件，
 * 重跑同样能落到 Spot；但设上限，Spot 容量持续紧张时也不会无限循环，超了就按原错误走落地 / stuck 路径。
 * The separate rerun cap for Fargate Spot reclaims (E4, #501): it never eats the three ordinary TRANSIENT_RETRY_WAITS_MS
 * retries — a reclaim is an external capacity event and a rerun can land on Spot again; still capped so sustained Spot
 * scarcity can't loop forever, and past the cap the original error takes the ordinary landing / stuck path.
 */
export const SPOT_RERUN_LIMIT = 5;

/** 测试服务容器没在运行：对 sandpipe-svc-* 的 podman exec 报容器不在运行 / 不存在。 / A test service container isn't running: podman exec on a sandpipe-svc-* container reports it not running / missing. */
const SERVICE_DOWN = /(sandpipe-svc-[\w.-]+)[^\n]*(container state improper|can only create exec sessions on running containers|no such container|is not running)/i;

/**
 * 报错里测试服务容器没在运行时返回容器名，否则 null（整体验收 D5：服务容器被停掉后，重试时建租户失败）。retryTransient 会先 podman start 它再重跑（#357）。
 * The service container's name when the error says a test service container isn't running, else null (acceptance D5: once the service container is stopped,
 * creating the tenant on retry fails). retryTransient podman-starts it before rerunning (#357).
 */
export function serviceDownContainer(e: unknown): string | null {
  const raw = e as { message?: unknown; stderr?: unknown } | undefined;
  const text = [String(e ?? ""), typeof raw?.message === "string" ? raw.message : "", typeof raw?.stderr === "string" ? raw.stderr : ""].join("\n");
  return SERVICE_DOWN.exec(text)?.[1] ?? null;
}

/**
 * main 兜底完整测试（fullGateAt）的门槛异常转成结果（S09c-1，#289 打回）：ResourceLimitError 当门槛失败（非 0，stdout / stderr 带超限行），
 * runMainFullCheck 照常开 main-broken、挡住自动合并（ADR 0007），基线照样报失败；不能当「没跑成」吞掉，否则每次撞上限兜底都没结果，关卡被绕过（fail-closed）。
 * 其他错误照旧抛出（没跑成，下一个议题合并后再试）。议题的门槛不走这里：那边照旧抛出、打 stuck、不进 fix。
 * Turn a gate exception from the fallback full run on main (fullGateAt) into a result (S09c-1, #289 review): a ResourceLimitError counts as a gate failure
 * (non-zero, the limit line in stdout / stderr), so runMainFullCheck opens main-broken and blocks auto-merge as usual (ADR 0007) and the baseline reports failure;
 * swallowing it as "didn't run" would leave the fallback without a verdict every time it hits the cap, bypassing the gate (fail-closed).
 * Any other error is rethrown (didn't run; retried after the next merge). Ticket gates don't come through here: they still throw, go stuck, and skip fix.
 */
export function fallbackGateResult(e: unknown): { stdout: string; stderr: string; exitCode: number } {
  if (e instanceof ResourceLimitError) return { stdout: e.message, stderr: e.message, exitCode: 1 };
  throw e;
}

/**
 * 默认的环境类错误规则。除了 Node 的 ECONNREFUSED / getaddrinfo，也认 glibc 解析失败（Python、libpq 等，服务容器停掉后名字就解析不了）、
 * libpq 的 could not translate host name、Go 的 no such host 和各语言的 Connection refused（整体验收 D5：Python 项目的门槛连不上 Postgres 被当成代码失败、开了 fix 会话）。
 * The default environment-error rule. Besides Node's ECONNREFUSED / getaddrinfo it matches glibc resolver failures (Python, libpq, etc.: once a service container
 * stops its name no longer resolves), libpq's could not translate host name, Go's no such host, and every language's Connection refused (acceptance D5: a Python
 * project's gate that couldn't reach Postgres was treated as a code failure and got a fix session).
 */
const GATE_ENV_DEFAULT = /ECONNREFUSED|getaddrinfo (ENOTFOUND|EAI_AGAIN)|Cannot connect to the Docker daemon|Cannot connect to Podman|Name or service not known|Temporary failure in name resolution|could not translate host name|lookup \S+[^\n]*no such host|[Cc]onnection refused/;

/**
 * 测试运行器的「通过」报告行，gateEnvError 匹配环境类错误前先跳过它们（#476：通过用例名里带 ECONNREFUSED 被当成服务连不上，真失败白转 stuck）：
 * vitest / jest 的行首 ✓ / √，pytest 的 PASSED（进度行「… PASSED [ 50%]」和 -rA 汇总的行首「PASSED …」），go test 的 --- PASS 子测试行，
 * go 包行「ok  \t<pkg>\t0.01s」和 TAP / node:test 的「ok 1 - …」——ok 后面必须还有非空字符，单独一个 ok 不算通过行（免得误伤别的输出）。
 * 被测代码在测试运行期间打的日志不是通过行，里面带连接报错时由下面的 FAIL_REPORT 兜住（#514）。
 * Test-runner pass report lines, skipped by gateEnvError before matching environment errors (#476: a passing case whose name mentions ECONNREFUSED was taken
 * for an unreachable service, sending real failures to stuck for nothing): the leading ✓ / √ of vitest / jest, pytest's PASSED (the progress line "… PASSED [ 50%]"
 * and the -rA summary line starting with "PASSED …"), go test's --- PASS subtest line, the go package line "ok  \t<pkg>\t0.01s", and TAP / node:test's "ok 1 - …" —
 * ok must be followed by more non-space characters, a bare ok is not a pass line (keeps other output from being skipped).
 * Logs printed by the code under test are not pass lines; when they carry connection errors FAIL_REPORT below covers them (#514).
 */
const PASS_LINE = /^[✓√]|(^| )PASSED\b|^--- PASS\b|^ok\s+\S/;

/**
 * 测试运行器的失败报告标记行（#514：被测代码在通过用例里打的连接报错日志被当成服务连不上，真失败白跑三次重试、fix 会话开不了）：
 * vitest 的「⎯ Failed Tests N ⎯」「⎯ Failed Suites N ⎯」（⎯ 是 U+23AF；Suites 节排在 Tests 前，beforeAll 连库失败报在那里）、jest 的 Summary of all failing tests、
 * pytest 的「= FAILURES =」「= ERRORS =」（ERRORS 节排在 FAILURES 前）、go test 的 --- FAIL（-v 的子测试行有缩进，trim 后同样命中）。
 * go 没有集中的失败报告，多包时后面包的日志仍会参与匹配，是已知局限。
 * Test-runner failure-report marker lines (#514: connection-error logs printed from a passing test were taken for an unreachable service, wasting three retries
 * on a real failure and never opening the fix session): vitest's "⎯ Failed Tests N ⎯" / "⎯ Failed Suites N ⎯" (⎯ is U+23AF; the Suites section precedes Tests,
 * where a beforeAll connection failure is reported), jest's Summary of all failing tests, pytest's "= FAILURES =" / "= ERRORS =" (the ERRORS section precedes
 * FAILURES), and go test's --- FAIL (-v subtest lines are indented but still match once trimmed).
 * go has no central failure report, so with multiple packages later packages' logs still take part in matching — a known limitation.
 */
const FAIL_REPORT = /^⎯+ Failed (Tests|Suites) \d+ ⎯+$|Summary of all failing tests|^=+ (FAILURES|ERRORS) =+$|^--- FAIL\b/;

/**
 * 门槛输出里第一条环境类错误的那一行（截到 200 个字符），没有返回 null。extra 是项目配置的 gate.envErrorPattern，追加在默认规则之后。
 * 测试运行器的通过报告行（PASS_LINE）先跳过再匹配，自定义规则同样跳过——通过的用例名里带 ECONNREFUSED 不代表服务连不上（#476）。
 * 输出里有失败报告标记（FAIL_REPORT）时只从第一个标记的下一行起找（标记行本身不参与，go 的 --- FAIL: TestECONNREFUSED 自身会命中环境正则）：
 * 真失败时错误自己会出现在报告里；被测代码打的连接报错日志在标记之前，不代表服务连不上（#514）。取最早的标记。
 * stdout 退回 r.stdout 时可能只剩末尾约 64KB，第一个标记被截掉就退化成找后面的标记或旧行为，不会更差。
 * 退出码 0 直接返回 null。测试本身断言 ECONNREFUSED 又真失败时（失败行不是通过行）仍会误判，靠重试用完后转 stuck 兜底。
 * The first environment-error line in the gate output (truncated to 200 characters), or null. extra is the project's gate.envErrorPattern, added on top of the default rule.
 * Test-runner pass report lines (PASS_LINE) are skipped before matching, custom rules included — a passing case whose name mentions ECONNREFUSED doesn't mean the
 * service is unreachable (#476). When the output carries a failure-report marker (FAIL_REPORT) only lines after the first marker are searched (the marker line
 * itself is excluded: go's --- FAIL: TestECONNREFUSED would hit the environment regex) — a real failure's own error shows up inside the report, while
 * connection-error logs printed by the code under test sit before the marker and don't mean the service is unreachable (#514). The earliest marker wins.
 * When stdout falls back to r.stdout only the last ~64KB may remain; a truncated first marker degrades to a later marker or the old behavior, never worse.
 * Exit code 0 returns null. A test that asserts on ECONNREFUSED and really fails (a failing line, not a pass line) is still
 * misjudged; falling back to stuck once retries run out covers that.
 */
export function gateEnvError(exitCode: number, output: string, extra?: RegExp): string | null {
  if (exitCode === 0) return null;
  // 去掉 g / y：带状态的正则逐行 test 会受 lastIndex 影响。 / Drop g / y: a stateful regex tested line by line is thrown off by lastIndex.
  const custom = extra && new RegExp(extra.source, extra.flags.replace(/[gy]/g, ""));
  // 行已 trim 过，PASS_LINE / FAIL_REPORT 可以用 ^ 锚定。 / Lines are already trimmed, so PASS_LINE / FAIL_REPORT can anchor on ^.
  const lines = output.split("\n").map((l) => l.trim());
  // 第一个失败报告标记：找不到是 -1，slice(0) 即从头找，行为同旧版。 / The first failure-report marker: -1 when absent, slice(0) searches from the top as before.
  const report = lines.findIndex((l) => FAIL_REPORT.test(l));
  const line = lines.slice(report + 1).find((l) => !PASS_LINE.test(l) && (GATE_ENV_DEFAULT.test(l) || custom?.test(l) === true));
  return line === undefined ? null : line.slice(0, 200);
}

/**
 * 报错是 GateEnvError 时取出匹配的那一行，否则 null。
 * The matched line when the error is a GateEnvError, otherwise null.
 */
export function gateEnvReason(e: unknown): string | null {
  const text = String((e as { message?: unknown } | undefined)?.message ?? e);
  const i = text.indexOf(GATE_ENV_PREFIX);
  return i === -1 ? null : text.slice(i + GATE_ENV_PREFIX.length).split("\n")[0].trim();
}

/** 会话中途认证失效的报错前缀（main.ts 的 TRANSIENT 不认它，#62 之三）。 / Prefix of mid-session authentication failures (not matched by TRANSIENT in main.ts, #62 part 3). */
export const AGENT_AUTH_PREFIX = "agent auth:";

/**
 * 会话中途认证失效（401、token 过期、要 /login）：凭据的问题，不是代码的错——不换档案、不记限额、不算议题失败，抛给 untilAuthRecovered 等凭据更换后重跑。
 * A mid-session authentication failure (401, expired token, /login required): the credentials' problem, not the code's — no profile switch, no limit record, not a ticket failure; thrown to untilAuthRecovered to wait for new credentials and rerun.
 */
export class AgentAuthError extends Error {
  constructor(line: string) {
    super(`${AGENT_AUTH_PREFIX} ${line}`);
    this.name = "AgentAuthError";
  }
}

/** 会话 exec 断连的报错前缀（本文件的 TRANSIENT 认它，#957）。 / Prefix of a session's exec disconnect (matched by TRANSIENT in this file, #957). */
export const EXEC_DISCONNECT_PREFIX = "exec disconnected:";

/**
 * 会话因 exec 断连失败（退出码 125 / 137、`no exec session`，#957）：基础设施抖动，不是限额也不是代码的错——不换档案、
 * 不写 limits.json、不调 onLimited、不算议题失败；TRANSIENT 只认这个前缀，retryTransient 等一等就用同一个档案重跑。
 * message 只留首行（报错原文可能夹着多行 stderr）并截到 200 个字符，原错误留在 cause 里。
 * A session failing on an exec disconnect (exit codes 125 / 137, "no exec session", #957): an infrastructure flake, neither
 * a limit nor a code problem — no profile switch, no limits.json write, no onLimited, not a ticket failure; TRANSIENT only
 * knows the prefix and retryTransient waits and reruns on the same profile. The message keeps only the first line (the raw
 * error can carry multi-line stderr) sliced to 200 characters; the original error stays in cause.
 */
export class ExecDisconnectError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`${EXEC_DISCONNECT_PREFIX} ${message.split("\n")[0].slice(0, 200)}`, options);
    this.name = "ExecDisconnectError";
  }
}

/**
 * 报错是 AgentAuthError 时取出匹配的那一行（截到 200 个字符），否则 null。
 * 照 gateEnvReason 用 indexOf、不靠 instanceof：错误可能被 Effect 包成 (FiberFailure)。
 * The matched line when the error is an AgentAuthError (truncated to 200 characters), otherwise null.
 * Like gateEnvReason it uses indexOf, not instanceof: the error may be wrapped by Effect as (FiberFailure).
 */
export function agentAuthReason(e: unknown): string | null {
  const text = String((e as { message?: unknown } | undefined)?.message ?? e);
  const i = text.indexOf(AGENT_AUTH_PREFIX);
  return i === -1 ? null : text.slice(i + AGENT_AUTH_PREFIX.length).split("\n")[0].trim().slice(0, 200);
}

/**
 * 认证失效算不算恢复了：凭据指纹变了（.sandcastle/.env 换过），或者等满 maxWaitMs（默认 30 分钟）兜底重跑。
 * Whether an auth failure has recovered: the credentials fingerprint changed (.sandcastle/.env was swapped), or maxWaitMs has elapsed (30 minutes by default) as a fallback rerun.
 */
export function authRecovered(down: { fingerprint: string; since: number }, fingerprint: string, now: number, maxWaitMs = 30 * 60_000): boolean {
  return fingerprint !== down.fingerprint || now - down.since >= maxWaitMs;
}

/** 凭据一直没换时，同一个议题因认证失效最多撞几次（含第一次，#142 打回后定的）。 / How many auth-failure hits one ticket gets with the credentials never replaced (the first included; decided after #142's review). */
export const AUTH_MAX_HITS = 3;
/** 同一个议题连续撞上认证失效的计数。 / Consecutive auth-failure hits for one ticket. */
export type AuthHits = { count: number; fingerprint: string };

/**
 * 又撞上一次认证失效后的计数：撞上时的凭据指纹和上一次相同就加 1，不同（凭据换过了）就从 1 重新数。build 的 untilAuthRecovered 和 prep 的 catch 共用。
 * The count after another auth-failure hit: add 1 when the credentials fingerprint at the hit matches the previous one, restart from 1 when it differs (the credentials were replaced). Shared by build's untilAuthRecovered and prep's catch.
 */
export function nextAuthHits(prev: AuthHits | undefined, fingerprint: string): AuthHits {
  return prev?.fingerprint === fingerprint ? { count: prev.count + 1, fingerprint } : { count: 1, fingerprint };
}

/** 计数到没到上限：到了就不再等，按普通失败处理。 / Whether the count reached the cap: if so, stop waiting and treat it as an ordinary failure. */
export function authHitCapped(hits: AuthHits, max = AUTH_MAX_HITS): boolean {
  return hits.count >= max;
}

/**
 * 跑 fn，撞上会话中途的认证失效就等到凭据换过（或满 30 分钟兜底）再重跑；其他错误照抛。
 * fn 要能从头重跑：build 重跑时在原分支上接着做。onDown 在等之前调用（打印原因、置主循环的暂停标志），fn 成功后调 onUp。
 * 凭据一直没换时最多撞 maxAuthHits 次（默认 3 次，含第一次，#142 打回后定的）：到上限不再等，调 onCap 后把错误抛出去，
 * 由调用方按普通失败处理（打 stuck）——不然误判的认证失效会让同一个议题每 30 分钟无限重跑、整条运行卡死。凭据换过后计数重新数。
 * deps 给测试注入假的 fingerprint / sleep / now。
 * Run fn; on a mid-session auth failure wait until the credentials are replaced (or the 30-minute fallback) and rerun; other errors are rethrown.
 * fn must be rerunnable from the start: a rerun of build continues on the same branch. onDown is called before waiting (print the reason, set the main loop's pause flag); onUp after fn succeeds.
 * With the credentials never replaced, it hits at most maxAuthHits times (3 by default, the first included; decided after #142's review): at the cap it stops waiting,
 * calls onCap and rethrows the error for the caller to treat as an ordinary failure (marked stuck) — otherwise a misdetected auth failure would rerun the same
 * ticket every 30 minutes forever and hang the whole run. The count restarts whenever the credentials change.
 * deps lets tests inject a fake fingerprint / sleep / now.
 */
export async function untilAuthRecovered<T>(
  what: string,
  fn: () => Promise<T>,
  deps: {
    fingerprint: () => string;
    onDown: (reason: string) => void;
    onUp: () => void;
    onCap?: () => void;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    pollMs?: number;
    maxWaitMs?: number;
    maxAuthHits?: number;
  },
): Promise<T> {
  const { fingerprint, onDown, onUp, onCap, sleep: sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, pollMs = 60_000, maxWaitMs, maxAuthHits = AUTH_MAX_HITS } = deps;
  // 同一场失效的连续次数：撞上时的指纹和上一次不同（凭据换过了）就重新数。 / Consecutive hits of one outage: restart the count when the fingerprint at the hit differs from the previous one (the credentials changed).
  let hits: AuthHits | undefined;
  for (;;) {
    try {
      const out = await fn();
      onUp();
      return out;
    } catch (e) {
      const reason = agentAuthReason(e);
      if (reason === null) throw e;
      // down 记在 catch 里面：放外面 TS 对 fingerprint() 的收窄过不了。 / down is recorded inside the catch: outside it, TS can't narrow fingerprint() through.
      const fp = fingerprint();
      hits = nextAuthHits(hits, fp);
      if (authHitCapped(hits, maxAuthHits)) {
        onCap?.();
        throw e;
      }
      onDown(reason);
      const down = { fingerprint: fp, since: now() };
      while (!authRecovered(down, fingerprint(), now(), maxWaitMs)) await sleepFor(pollMs);
      const how = fingerprint() !== down.fingerprint
        ? t("凭据已换过", "the credentials were replaced")
        : t("等满 30 分钟", "the 30-minute fallback elapsed");
      console.log(t(`  ↻ ${what}：${how}，在原分支上重跑`, `  ↻ ${what}: ${how}; rerunning on the same branch`));
    }
  }
}

/**
 * 门槛结束后判断是不是基础设施故障，是就返回一行原因，否则 null。
 * 退出码 125 / 255（podman 自己出错）、stderr 命中连接类错误、或此刻 `podman info` 不通，都算；退出码 137 只有 podman 不通时才算（podman 正常时多半是 OOM，按门槛失败处理）。
 * 退出码 0 直接返回 null，不去查 podman（podmanProblem 是同步调用）。
 * podmanBacked 为 false（自定义 sandbox，门槛不经 podman，#569）时非 0 退出直接返回 null：不匹配 stderr（PODMAN_CONNECTION 含 connection reset by peer 之类，ECS 的门槛输出里出现会误判）、不探测 podman（没装 podman 的机器上 spawnSync 报 ENOENT 会被当成连不上）、不认 125 / 255。
 * After a gate ends, decide whether it was an infrastructure failure: a one-line reason if so, otherwise null.
 * Exit code 125 / 255 (podman's own errors), stderr matching a connection error, or `podman info` failing right now all count; 137 counts only when podman is unreachable (with podman fine it's most likely OOM, a real gate failure).
 * Exit code 0 returns null without probing podman (podmanProblem is synchronous).
 * When podmanBacked is false (custom sandbox; the gate doesn't go through podman, #569), a non-zero exit returns null right away: no stderr matching (PODMAN_CONNECTION includes lines like connection reset by peer that may appear in ECS gate output), no podman probing (on machines without podman, spawnSync's ENOENT reads as unreachable), and 125 / 255 don't count.
 */
export function isGateInfraFailure(exitCode: number, stderr: string, run: Run = trySh, podmanBacked = true): string | null {
  if (exitCode === 0) return null;
  if (!podmanBacked) return null;
  const line = stderr.split("\n").map((l) => l.trim()).find((l) => PODMAN_CONNECTION.test(l));
  if (line) return line.replace(/^Error:\s*/i, "").slice(0, 300);
  const problem = podmanProblem(run);
  if (problem !== null) return problem || t("podman 连不上", "podman unreachable");
  if (exitCode === 125 || exitCode === 255) return t(`podman 退出码 ${exitCode}`, `podman exit code ${exitCode}`);
  return null;
}

/**
 * 等 podman 连上：每次探测之间异步 sleep（podmanProblem 是同步调用，连续探测会卡住事件循环、停掉别的议题心跳）。
 * 连上返回 true；等满 budgetMs 还连不上返回 false。
 * Wait for podman to come back: an async sleep between probes (podmanProblem is synchronous; probing back to back would block the event loop and stall other tickets' heartbeats).
 * Returns true once connected; false if still unreachable after budgetMs.
 */
export async function waitForPodman(
  run: Run = trySh,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  budgetMs = 60_000,
  intervalMs = 15_000,
): Promise<boolean> {
  for (let waited = 0; ; waited += intervalMs) {
    if (podmanProblem(run) === null) return true;
    if (waited >= budgetMs) return false;
    await sleep(intervalMs);
  }
}

/** 库的「镜像不在本地」报错里的镜像名；不是这个报错返回 null。 / The image name in the library's "image not found locally" error; null for other errors. */
export function missingImage(message: string): string | null {
  return /Image '([^']+)' not found locally/.exec(message)?.[1] ?? null;
}

/** 镜像在不在本地（`podman image exists`）。 / Whether the image exists locally (`podman image exists`). */
export function imageExists(tag: string, run: Run = trySh): boolean {
  return run("podman", ["image", "exists", tag], 60_000).ok;
}

// ---------------------------------------------------------------------------
// 临时错误重跑 / Transient-error rerun
// ---------------------------------------------------------------------------

// 沙箱和落地里的临时错误（2026-11-07 机器睡眠醒来后：复制 node_modules 到工作区超过 60 秒、
// GitHub API 读超时）不直接打 stuck：等一会儿整步重跑。build 在原分支上重跑，implementer 会接着已有提交做；
// land 开头会查 issue 是否已关、PR 是否已开，重跑最多多出一条评论。
// Transient errors in sandboxes and landing (on 2026-11-07, after the machine woke from sleep: copying node_modules into the worktree took over 60 seconds,
// GitHub API read timeouts) don't mark the ticket stuck right away: wait, then rerun the whole step. build reruns on the same branch, and the implementer continues from existing commits;
// land first checks whether the issue is closed or a PR already exists, so a rerun adds at most one extra comment.
// podman 连接短暂断开（2026-11-26：ssh: handshake failed … connection reset by peer）也算：门槛没跑成、podman create 报镜像不在（其实只是连不上）、podman rm 失败。
// 会话记录收集失败（#471，S2 压测：ssh: handshake failed: EOF 断连时收会话记录的 podman cp 报错）也是 podman 类，同样等连上再重跑。
// A brief podman disconnect counts too (2026-11-26: ssh: handshake failed … connection reset by peer): the gate didn't run, podman create reporting a missing image (really just unreachable), podman rm failing.
// A failed session-record capture counts as podman too (#471, the S2 load run: during the ssh: handshake failed: EOF disconnect, the collecting podman cp errored): wait for podman and rerun the same way.
export const PODMAN_TRANSIENT = new RegExp(
  [GATE_INFRA_PREFIX, "Cannot connect to Podman", "ssh: handshake failed", "Image '.*' not found locally", "podman rm failed", "podman cp failed"].join("|"),
  "i",
);
// 门槛依赖的服务连不上（GATE_ENV_PREFIX，#54）也定时重跑，但不进 PODMAN_TRANSIENT（不用等 podman）。
// A service the gate depends on being unreachable (GATE_ENV_PREFIX, #54) is rerun later too, but isn't in PODMAN_TRANSIENT (no waiting for podman).
// 沙箱初始化时 git 读配置也偶发失败（2026-11-28，maxParallel: 2 下两次，#117 / #171）：宿主机写 .git/config（锁文件、改名）时
// 容器通过挂载读到中间状态，报 fatal: unknown error occurred while reading the configuration files（退出码 128）。也是临时错误，只进 TRANSIENT：
// 进 PODMAN_TRANSIENT 会走「等 podman 连上」那条分支，把 stuck 文案也误写成 podman 断连。
// git reading its config during sandbox setup also fails occasionally (2026-11-28, twice under maxParallel: 2, #117 / #171): the container reads
// .git/config mid-write by the host (lock file, rename) through the mount, reporting "fatal: unknown error occurred while reading the configuration files" (exit 128).
// Also transient, and only in TRANSIENT: putting it in PODMAN_TRANSIENT would take the "wait for podman" branch and mislabel the stuck message as a podman disconnect.
// podman exec 会话丢失（#863，1.5.3 后的沙箱抖动）也算临时错误：agent 进程以退出码 125 死掉、detail 是 podman 的
// Error: no exec session with ID … found: no such exec session（容器重启后 podman 那边的会话没了）。判定锚定
// exited with code 125: 加那句报错的形状，不能只匹配 no such exec session 子串（provider 名不固定、普通 125 不该被卷进来）；
// 同样只进 TRANSIENT 不进 PODMAN_TRANSIENT（理由同上）。分类侧保持全文匹配（验收打回收紧）：retryTransient / classifyFailure
// 拿到的文本带 stderr 和包装前缀（FiberFailure 的 String(e) 以 "(FiberFailure) " 开头），锚定首行会漏掉真错；原地重试那一侧
// 用 git-setup-retry.ts 的 isExecSessionLost（首行加紧跟行），退出码 1、只在详情里引用这段文本的错误不重试。
// A lost podman exec session (#863, a post-1.5.3 sandbox flake) is transient too: the agent process dies with exit code 125 and the detail
// is podman's "Error: no exec session with ID … found: no such exec session" (podman dropped the session after a container restart). The
// judgement anchors on the `exited with code 125:` shape plus that sentence — the bare "no such exec session" substring isn't enough (the
// provider name varies, and an ordinary 125 must not get swept in); likewise TRANSIENT only, not PODMAN_TRANSIENT (same reason as above).
// The classification side keeps whole-text matching (tightened on the acceptance reject): the text retryTransient /
// classifyFailure see carries stderr and wrapping prefixes (FiberFailure's String(e) starts with "(FiberFailure) "), so a first-line
// anchor would miss real errors; the in-place retry side goes through git-setup-retry.ts's isExecSessionLost (first line plus the next
// one), so an exit-1 error that merely quotes this text in its detail doesn't retry.
export const EXEC_SESSION_LOST = /\S+ exited with code 125:\s*\n?Error: no exec session with ID \S+ found: no such exec session/i;
// 会话 exec 断连（#957，issue 上决定 1 的形状）：退出码 125 / 137 或报错里的 no exec session，都是 podman machine
// 高负载下的基础设施抖动。只给 models.ts 的会话路径用——命中后错误包成 ExecDisconnectError（带 EXEC_DISCONNECT_PREFIX
// 前缀），不进 TRANSIENT：TRANSIENT 只认前缀，不认这个正则本身，免得门槛等会话之外的普通 125 / 137 被卷进临时错误
// 重跑（#863 的约束，EXEC_SESSION_LOST 只认 125 加 podman 那句报错的形状也是同一理由）。
// A session's exec disconnect (#957, the shape from decision 1 on the issue): exit codes 125 / 137 or "no exec session"
// in the error — all infrastructure flakes of a loaded podman machine. Only the session path in models.ts uses it — on a
// hit the error is wrapped in an ExecDisconnectError (carrying the EXEC_DISCONNECT_PREFIX), and the regex itself stays out
// of TRANSIENT: TRANSIENT only matches the prefix, not this regex, so an ordinary 125 / 137 outside sessions (gates etc.)
// can't get swept into the transient rerun (#863's constraint; EXEC_SESSION_LOST only matching 125 plus podman's exact
// sentence is the same reasoning).
export const EXEC_DISCONNECT = /exited with code (?:125|137)\b|no exec session/i;
// 起沙箱时其他 worktree 被删掉（竞态，#1221）的报错形状：上游 @ai-hero/sandcastle 的 protectGitMounts 起沙箱时把
// .git/worktrees/ 下每个兄弟 worktree 的 config.worktree / commondir / gitdir 逐个只读挂进容器，某个 worktree 在
// 「列目录」和 podman run 之间被删掉，podman run 就报 Error: statfs <路径>/.git/worktrees/<…>: no such file or directory。
// 锚定 podman run failed 加 statfs 那一行，不能只匹配 .git/worktrees/ 路径——podman run 的命令行参数本身就带这些
// 挂载路径（路径可能含空格，用 [^\n]* 不用 \S+）；裸的 statfs 行不认。整段文本匹配（FiberFailure 包装后首行多前缀，
// #863 同款），只进 TRANSIENT 不进 PODMAN_TRANSIENT——不是 podman 断连，别把 stuck 文案误写成 podman 断连；
// 重跑时沙箱会重新列 worktree，通常就能过。
// The error shape of another worktree being deleted while the sandbox is created (the race, #1221): the upstream
// @ai-hero/sandcastle's protectGitMounts mounts every sibling worktree's config.worktree / commondir / gitdir under
// .git/worktrees/ read-only into the container, and when a worktree vanishes between listing them and podman run,
// podman run reports "Error: statfs <path>/.git/worktrees/<…>: no such file or directory". Anchor on "podman run failed"
// plus the statfs line — the bare .git/worktrees/ path isn't enough, since podman run's own command line already carries
// those mount paths (paths may contain spaces, so [^\n]* not \S+); a bare statfs line doesn't match. Whole-text matching
// (a FiberFailure wrapper adds a prefix to the first line, the same as #863), and TRANSIENT only, never PODMAN_TRANSIENT —
// this isn't a podman disconnect, so the stuck message mustn't be worded as one; a rerun lists worktrees again and
// usually succeeds.
export const WORKTREE_RACE = /podman run failed[\s\S]*?statfs [^\n]*\/\.git\/worktrees\/[^\n]*: no such file or directory/i;

/**
 * 报错里 statfs 那一行（worktree 竞态，#1221），没有返回 null。照 sandboxGoneLine 同时读 String(e)、message、stderr
 * （errorLine 只取首行，statfs 行在后面会丢）；先用 WORKTREE_RACE 锚定整段，分类和文案用同一个形状。匹配段从
 * podman run failed 吃到 statfs 行末，最后一行就是 statfs 那一行。先脱敏再截到 500 字（#236 的口径）。
 * The statfs line of a worktree-race error (#1221), or null. Reads String(e), message and stderr like sandboxGoneLine
 * (errorLine only takes the first line and would drop the statfs line); anchors the whole text with WORKTREE_RACE so
 * classification and the message share one shape. The match runs from "podman run failed" through the end of the statfs
 * line, so its last line is that line. Redacted before the 500-char cut (the #236 rule).
 */
export function worktreeRaceLine(e: unknown): string | null {
  const raw = e as { message?: unknown; stderr?: unknown } | undefined;
  const text = [String(e ?? ""), typeof raw?.message === "string" ? raw.message : "", typeof raw?.stderr === "string" ? raw.stderr : ""].join("\n");
  const m = WORKTREE_RACE.exec(text);
  if (m === null) return null;
  const line = m[0].split("\n").pop()?.trim() ?? "";
  return redactKnown(line).slice(0, 500);
}

// undici（Node fetch）的网络错误 message 只有 TypeError: fetch failed 一句：真正的码（ECONNRESET 等）在 cause 里，
// retryTransient / classifyFailure 拿文本拿不到它。所以 lifecycle 这一侧把 fetch failed 拼进 TRANSIENT 按临时错误
// 重跑；shell.ts 的 REMOTE_TRANSIENT 不加——那边的正则还认 git 远端输出，git fetch 的失败输出没有这个词，加了
// 只是白放宽。
// undici's (Node fetch's) network error carries nothing but "TypeError: fetch failed" in its message: the real code
// (ECONNRESET etc.) rides the cause, unreachable through the text retryTransient / classifyFailure read. Lifecycle
// therefore adds fetch failed to TRANSIENT and reruns as transient; shell.ts's REMOTE_TRANSIENT stays untouched — its
// regex also matches git remote output, and a failed git fetch never says those words, so adding them there would only
// widen it for nothing.
export const TRANSIENT = new RegExp(`${REMOTE_TRANSIENT.source}|CopyToWorktreeTimeoutError|timed out|fetch failed|${PODMAN_TRANSIENT.source}|${GATE_ENV_PREFIX}|unknown error occurred while reading the configuration files|${EXEC_SESSION_LOST.source}|${EXEC_DISCONNECT_PREFIX}|${WORKTREE_RACE.source}`, "i");
export const TRANSIENT_RETRY_WAITS_MS = [60_000, 300_000, 900_000];

// 不重试的错误文本（S09c-1，#289 的防御）：人工取消传播途中的信号 / abort 痕迹（events.ts 的 INTERRUPT 同款）和
// enforce 阻断的首行文案（POLICY 同款，formatBlocking 写的）。命中就直接抛出，不等待也不回调 onRetry——
// 取消是人的意图，重跑违背它；策略拒绝换次重跑也一样被拒。正则各留一份：events 依赖这边，不能反向 import。
// Error text that is never retried (the S09c-1, #289 defense): signal / abort marks left while a human cancel propagates
// (the same as events.ts's INTERRUPT) and an enforce block's first line (POLICY's copy, written by formatBlocking). A hit
// throws straight out — no waiting, no onRetry: a cancel is the human's intent and a rerun defies it; a policy rejection
// would be rejected again on rerun. The regexes are second copies: events depends on this module, so no importing back.
export const NEVER_RETRY_TEXT = /SIGINT|SIGTERM|AbortError|operation was aborted|runPolicy 为 enforce|runPolicy is enforce/i;

/**
 * 跑 fn，撞上 TRANSIENT 认得的临时错误就按 TRANSIENT_RETRY_WAITS_MS 等一会儿整步重跑，用完重试次数把错误抛出去；
 * podman 类错误（PODMAN_TRANSIENT）改成等 podman 连上再重跑。认证失效不重试（agentAuthReason）。Fargate Spot 回收
 * （spotReclaimedLine，E4 #501）单独计数：最多 SPOT_RERUN_LIMIT 次、每次等 60 秒，不占上面那三次机会。
 * deps 给测试注入假的 sleep 和 run（podman 探测、镜像检查）；onRetry（S09b，#274）只在真正等待并重跑的两个分支回调一次（n 从 1 起），
 * 供调用方记 transient 失败事件——不重跑的认证失效、RunTimeout 不回调。回调里别抛错（要记的东西失败就吞掉）。
 * Run fn; on a transient error TRANSIENT recognises, wait per TRANSIENT_RETRY_WAITS_MS and rerun the whole step, rethrowing once the attempts run out;
 * podman errors (PODMAN_TRANSIENT) instead wait for podman to come back before rerunning. Auth failures aren't retried (agentAuthReason).
 * A Fargate Spot reclaim (spotReclaimedLine, E4 #501) counts on its own: at most SPOT_RERUN_LIMIT reruns, 60s apart, never
 * eating the three attempts above.
 * deps lets tests inject a fake sleep; onRetry (S09b, #274) fires once per branch that actually waits and reruns (n from 1), so the
 * caller can record a transient failure event — auth failures and RunTimeout, which never rerun, don't fire it. Keep the callback from throwing (swallow its own failures).
 */
export async function retryTransient<T>(
  what: string,
  fn: () => Promise<T>,
  deps: { sleep?: (ms: number) => Promise<void>; onRetry?: (n: number, e: unknown) => void; startContainer?: (name: string) => boolean; stop?: () => boolean; run?: Run } = {},
): Promise<T> {
  const { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), onRetry, stop = () => false, startContainer = (name) => trySh("podman", ["start", name]).ok, run = trySh } = deps;
  // Spot 回收单独计数（E4，#501），跨整步重跑累计。 / Spot reclaims count on their own (E4, #501), accumulated across whole-step reruns.
  let spotReruns = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const message = String((e as { stderr?: unknown }).stderr || e);
      // 人工取消（stop 为真，main 传议题的 cancel signal）一律不重跑：取消会停掉沙箱，错误文本里不一定有取消痕迹（#357）。
      // A human cancel (stop true; main passes the ticket's cancel signal) is never rerun: cancelling stops the sandbox and the error text may carry no cancel mark (#357).
      if (stop()) throw e;
      // 认证失效不按临时错误重跑（重试也是同样的 401，白等约 21 分钟）：直接抛给 untilAuthRecovered 等凭据更换（#62 之三）。
      // An auth failure isn't retried as transient (each retry would just 401 again, wasting ~21 minutes): thrown straight out to untilAuthRecovered to wait for new credentials (#62 part 3).
      if (agentAuthReason(e) !== null) throw e;
      // 时长超限（S03，#206）也不重跑：重跑同样会超，还白占空位。 / A time-limit hit (S03, #206) isn't rerun either: it would run out again and hold the slot for nothing.
      if (e instanceof Error && e.name === "RunTimeout") throw e;
      // 资源超限（S09c-1，#289）同样不重跑：内存 / PID 到了上限，重跑只会原样再撞一次。 / A resource limit (S09c-1, #289) isn't rerun either: at a memory / PID cap a rerun would just hit it the same way.
      if (e instanceof ResourceLimitError) throw e;
      // 防御（#289）：错误文本带人工取消或 enforce 阻断的痕迹时不重跑（NEVER_RETRY_TEXT 的注释）。 / Defensive (#289): an error text carrying a human cancel or an enforce block is never rerun (see NEVER_RETRY_TEXT's comment).
      if (NEVER_RETRY_TEXT.test(message)) throw e;
      // Fargate Spot 回收（E4，#501）：环境问题不是 agent 失败，单独计数（SPOT_RERUN_LIMIT 次）、每次等 60 秒后整步重跑；
      // attempt-- 让 for 的 attempt++ 抵消，普通临时错误的重试次数一分不占。重跑照「沙箱容器被外部停掉」路径基于宿主机上的
      // 议题分支——回收前的提交由 ecs.ts 的 checkpoint 拉回，build 开头 adoptCheckpoint 快进进议题分支（E4b，#516）。
      // 超上限就落到下面的原有逻辑（TRANSIENT 不匹配就抛出）。
      // A Fargate Spot reclaim (E4, #501): an environment problem, not an agent failure — counted separately (SPOT_RERUN_LIMIT
      // times), each waiting 60s and rerunning the whole step; attempt-- cancels the for's attempt++ so the ordinary transient
      // retries lose nothing. Like the sandbox-gone path, the rerun builds on the ticket branch on the host — pre-reclaim
      // commits are pulled back by ecs.ts's checkpoint and fast-forwarded into the ticket branch by adoptCheckpoint at the
      // top of build (E4b, #516). Past the cap it falls through to the logic below (thrown unless TRANSIENT matches).
      if (spotReclaimedLine(e) !== null && spotReruns < SPOT_RERUN_LIMIT) {
        spotReruns++;
        console.warn(t(`  ⚠ ${what}：沙箱任务被 Fargate Spot 回收，60 秒后重跑（第 ${spotReruns}/${SPOT_RERUN_LIMIT} 次）`, `  ⚠ ${what}: the sandbox task was reclaimed by Fargate Spot; rerunning in 60s (attempt ${spotReruns}/${SPOT_RERUN_LIMIT})`));
        await sleep(60_000);
        if (stop()) throw e;
        onRetry?.(attempt + 1, e);
        attempt--;
        continue;
      }
      // Spot 回收用完单独计数后照旧原样抛出（#501 的上限就是上限）：回收文本首行正是 TypeError: fetch failed，
      // 不挡住的话 #1232 拼进 TRANSIENT 的 fetch failed 会让它再吃 3 次普通退避（多等 21 分钟）才卡住。
      // Once the Spot budget is spent the reclaim error is still thrown as-is (#501's cap is a cap): the reclaim text's
      // first line is exactly TypeError: fetch failed, and without this guard #1232's fetch failed in TRANSIENT would
      // hand it the three ordinary backoffs (21 extra minutes of waiting) before finally getting stuck.
      if (spotReclaimedLine(e) !== null) throw e;
      const wait = TRANSIENT_RETRY_WAITS_MS[attempt];
      // 基础设施被外部停掉（#357）：沙箱容器不在了（整步重跑会新建沙箱），或测试服务容器停了（先 podman start 拉起来，
      // 容器没 --rm，数据和管理员密码都还在；拉不起来就照旧 stuck）。人工取消、超时、资源超限在上面已先排除。
      // Infrastructure stopped from outside (#357): the sandbox container is gone (rerunning the step creates a new one), or a test
      // service container stopped (podman start it first — it isn't --rm, so its data and admin password survive; if it won't start, stuck as before).
      // Human cancels, time limits and resource limits were already excluded above.
      const service = serviceDownContainer(e);
      if (wait !== undefined && (service !== null || sandboxGoneLine(e) !== null)) {
        if (service !== null && !startContainer(service)) throw e;
        const which = service !== null ? t(`测试服务容器 ${service} 停了，已重新启动`, `test service container ${service} had stopped and was restarted`) : t("沙箱容器被外部停掉了", "the sandbox container was stopped from outside");
        console.warn(t(`  ⚠ ${what}：${which}，${wait / 1000} 秒后重跑（第 ${attempt + 1}/${TRANSIENT_RETRY_WAITS_MS.length} 次）`, `  ⚠ ${what}: ${which}; rerunning in ${wait / 1000}s (attempt ${attempt + 1}/${TRANSIENT_RETRY_WAITS_MS.length})`));
        await sleep(wait);
        if (stop()) throw e;
        onRetry?.(attempt + 1, e);
        continue;
      }
      if (wait === undefined || !TRANSIENT.test(message)) throw e;
      const first = message.split("\n")[0].slice(0, 160);
      const n = `${attempt + 1}/${TRANSIENT_RETRY_WAITS_MS.length}`;
      if (!PODMAN_TRANSIENT.test(message)) {
        console.warn(t(`  ⚠ ${what} 撞上临时错误（${first}），${wait / 1000} 秒后重跑（第 ${n} 次）`, `  ⚠ ${what} hit a transient error (${first}); rerunning in ${wait / 1000}s (attempt ${n})`));
        await sleep(wait);
        onRetry?.(attempt + 1, e);
        continue;
      }
      // podman 类错误：等 podman 连上（最多等这次的间隔）再重跑；「镜像不在本地」在连上后复查，真缺镜像就按原路径报错。
      // podman errors: wait until podman is reachable (at most this attempt's interval), then rerun; "image not found locally" is rechecked once connected, and a truly missing image fails as before.
      console.warn(t(`  ⚠ ${what} 撞上 podman 连接问题（${first}），等 podman 连上（最多 ${wait / 1000} 秒）后重跑（第 ${n} 次）`, `  ⚠ ${what} hit a podman connection problem (${first}); rerunning once podman is reachable (up to ${wait / 1000}s, attempt ${n})`));
      const up = await waitForPodman(run, sleep, wait);
      const image = missingImage(message);
      if (up && image !== null && !imageExists(image, run)) throw e;
      onRetry?.(attempt + 1, e);
    }
  }
}

/**
 * prep 的普通错误出口要不要跳过 prepTried（#471）：错误命中 TRANSIENT 时返回 true——podman 短暂断连这类环境错误
 * 不能按「议题没变化」记住（否则本次运行里再也不 prep 它，结尾还误报「全部完成」），下次调度要再试。
 * 唯一的例外是真缺镜像（decided 评论第 1 点）：报错说镜像不在本地、podman 又连得上、`podman image exists` 也说没有，
 * 这时返回 false，按普通失败写 prepTried——和 build 一致，等 podman 也救不了，别让每轮调度都白等。
 * Whether prep's ordinary error exit skips prepTried (#471): true when the error hits TRANSIENT — an environment error like a
 * brief podman disconnect must not be remembered as "the ticket didn't change" (this run would never prep it again and the
 * ending would still claim "All done"); the next pass retries. The only exception is a truly missing image (decided comment,
 * point 1): the error says the image isn't local, podman is reachable and `podman image exists` says no — then false, an
 * ordinary failure that writes prepTried: like build, waiting for podman can't help, and every pass shouldn't wait for nothing.
 */
export function prepKeepsUntried(e: unknown, run: Run = trySh): boolean {
  const message = String((e as { stderr?: unknown }).stderr || e);
  if (!TRANSIENT.test(message)) return false;
  const image = missingImage(message);
  return !(image !== null && podmanProblem(run) === null && !imageExists(image, run));
}

/**
 * 镜像上记录 Containerfile 内容哈希的 label（doctor --fix 建镜像时打上，供后续议题判断镜像是否过期，见 #89）。
 * The label on the image recording the Containerfile's content hash (set when doctor --fix builds it, so later tickets can tell whether the image is stale, see #89).
 */
export const IMAGE_LABEL = "sandpipe.containerfile";

/** Containerfile 文件字节的 sha256（十六进制）。 / The sha256 (hex) of the Containerfile's bytes. */
export function containerfileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** 按镜像名和 Containerfile 组出 podman build 的参数（打上内容哈希 label）。 / podman build args for the image and Containerfile (labelled with the content hash). */
export function buildImageArgs(image: string, containerfile: string): string[] {
  return ["build", "-t", image, "--label", `${IMAGE_LABEL}=${containerfileHash(containerfile)}`, "-f", containerfile, dirname(containerfile)];
}

/**
 * 找项目的 Containerfile：配置目录（SANDCASTLE_PROJECT_DIR）里的优先，其次目标项目 `.sandcastle/` 里 onboard 装的那份；都没有返回 undefined。
 * Find the project's Containerfile: the config directory's (SANDCASTLE_PROJECT_DIR) first, then the one onboard installed under the target project's `.sandcastle/`; undefined when neither exists.
 */
export function findContainerfile(cwd: string, dir: string): string | undefined {
  return [join(dir, "Containerfile"), join(cwd, ".sandcastle/Containerfile")].find(existsSync);
}

/**
 * 镜像上记录的 Containerfile 哈希 label（`podman image inspect` 读 `IMAGE_LABEL`）：命令失败、trim 后为空或是 `<no value>`（label 没打上时 Go 模板对缺 key 的 index 输出这个）返回 undefined。
 * 老镜像没打过 label，也返回 undefined，调用方按过期处理。
 * The Containerfile hash label recorded on the image (`podman image inspect` for `IMAGE_LABEL`): undefined when the command fails, trims to empty, or is `<no value>` (what Go's template prints for index on a missing key).
 * Images built before the label existed also return undefined; callers treat them as stale.
 */
export function imageLabel(tag: string, run: Run = trySh): string | undefined {
  const r = run("podman", ["image", "inspect", "--format", `{{index .Labels "${IMAGE_LABEL}"}}`, tag], 60_000);
  if (!r.ok) return undefined;
  const label = r.out.trim();
  return label === "" || label === "<no value>" ? undefined : label;
}

/**
 * 镜像不是按当前 Containerfile 建的（label 记的哈希对不上，含没 label）时返回一行警告文案，是的话返回 null。
 * 没有 Containerfile 或镜像不在本地时也返回 null——缺失有别的报法（doctor 的「没有镜像」），这里只在能判断过期时报。
 * A one-line warning when the image wasn't built from the current Containerfile (the label's hash doesn't match, including no label at all), null when it was.
 * No Containerfile or no local image also returns null—an absent image is reported elsewhere (doctor's "No image"); this only reports staleness it can establish.
 */
export function imageStaleWarning(image: string, containerfile: string | undefined, run: Run = trySh): string | null {
  if (containerfile === undefined || !imageExists(image, run)) return null;
  if (imageLabel(image, run) === containerfileHash(containerfile)) return null;
  return t(
    `Containerfile 改过，镜像 ${image} 过期，运行 sandpipe doctor --fix 重建`,
    `The Containerfile changed; the image ${image} is stale. Run sandpipe doctor --fix to rebuild it`,
  );
}

/**
 * 这个仓库的路径前缀：仓库根（prep 挂的是工作区本身）和它下面的一切（`.git`、`.sandcastle/worktrees/…`）。
 * 同时认原路径和 realpath（macOS 上 /tmp → /private/tmp 之类）。
 * Path prefixes of this repository: the repo root (prep mounts the workspace itself) and everything under it (`.git`, `.sandcastle/worktrees/…`).
 * Both the given path and its realpath count (e.g. /tmp → /private/tmp on macOS).
 */
export function repoRoots(root: string): string[] {
  const roots = new Set([root.replace(/\/+$/, "")]);
  try {
    roots.add(realpathSync(root).replace(/\/+$/, ""));
  } catch {
    // 读不到就只用原路径 / unreadable: keep the given path only
  }
  return [...roots];
}

/** 挂载来源是不是这个仓库（仓库根本身或它下面的路径；`/a/b` 不算 `/a/b-other` 的）。 / Whether a mount source belongs to this repo (the root itself or a path under it; `/a/b-other` isn't under `/a/b`). */
export const mountInRepo = (source: string, roots: string[]) => roots.some((r) => source === r || source.startsWith(`${r}/`));

export type ContainerInfo = { name: string; status: string; sources: string[] };

/**
 * 解析 `podman inspect --format '{{.Name}}|{{.State.Status}}|{{range .Mounts}}{{.Source}},{{end}}'` 的输出，每个容器一行。
 * Parse the output of `podman inspect --format '{{.Name}}|{{.State.Status}}|{{range .Mounts}}{{.Source}},{{end}}'`, one container per line.
 */
export function parseContainers(out: string): ContainerInfo[] {
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name = "", status = "", mounts = ""] = l.split("|");
      return { name: name.replace(/^\//, ""), status: status.toLowerCase(), sources: mounts.split(",").filter(Boolean) };
    });
}

/**
 * 属于这个仓库的 sandcastle 容器里该删的：`stoppedOnly` 时只要已退出的（exited / dead，运行中途 podman 挂掉留下的；刚建、还没跑起来的 created 不算），否则全部。
 * 别的仓库的容器（挂载来源不在本仓库下）一个都不碰。
 * Which of this repository's sandcastle containers to remove: with `stoppedOnly`, only exited / dead ones (left when podman died mid-run; just-created ones not yet started don't count); otherwise all of them.
 * Containers of other repositories (mount sources outside this repo) are never touched.
 */
export function orphanContainers(containers: ContainerInfo[], roots: string[], stoppedOnly: boolean): string[] {
  return containers
    .filter((c) => c.name.startsWith("sandcastle-") && c.sources.some((s) => mountInRepo(s, roots)))
    .filter((c) => !stoppedOnly || c.status === "exited" || c.status === "dead")
    .map((c) => c.name);
}

/**
 * 删掉本仓库的孤儿 sandcastle 容器，返回删掉的名字；查不到（podman 不可用等）时返回空数组，不报错。
 * 库没给容器打 label，只能按名字前缀 `sandcastle-` 和挂载来源认。调用方要持有运行锁：锁保证本仓库没有别的 sandpipe 在跑，
 * 启动时（这个进程还没建沙箱）本仓库的容器就全是孤儿；运行中只删没在跑的，在跑的可能是这个进程正在用的沙箱。
 * Remove this repository's orphan sandcastle containers and return their names; returns [] when they can't be listed (podman unavailable, etc.).
 * The library doesn't label its containers, so they're identified by the `sandcastle-` name prefix and their mount sources. The caller must hold the run lock: it guarantees no other
 * sandpipe runs in this repo, so at startup (before this process has created any sandbox) all of this repo's containers are orphans; mid-run only stopped ones are removed, since running ones may be this process's live sandboxes.
 */
export function removeOrphanContainers(root: string, stoppedOnly: boolean, run: Run = trySh): string[] {
  const names = listOrphanContainers(root, stoppedOnly, run) ?? [];
  return names.filter((name) => run("podman", ["rm", "-f", "-v", name], 60_000).ok);
}

/**
 * 列出（不删）本仓库该回收的 sandcastle 容器（gc 的计划阶段用，#282）：ps → inspect → `orphanContainers`。
 * ps 或 inspect 失败（podman 不可用、断连等）返回 `null`，让调用方区别「查不到」和「没有」；ps 输出为空（没有
 * sandcastle 容器）返回 `[]`。
 * List (without removing) this repository's reclaimable sandcastle containers (gc's planning phase, #282): ps →
 * inspect → `orphanContainers`. A failed ps or inspect (podman unavailable, a dropped connection, …) returns `null`
 * so the caller can tell "couldn't list" from "none"; an empty ps output (no sandcastle containers) returns `[]`.
 */
export function listOrphanContainers(root: string, stoppedOnly: boolean, run: Run = trySh): string[] | null {
  const ids = run("podman", ["ps", "-aq", "--filter", "name=^sandcastle-"], 60_000);
  if (!ids.ok) return null;
  if (!ids.out.trim()) return [];
  const inspected = run(
    "podman",
    ["inspect", "--format", "{{.Name}}|{{.State.Status}}|{{range .Mounts}}{{.Source}},{{end}}", ...ids.out.split(/\s+/).filter(Boolean)],
    60_000,
  );
  if (!inspected.ok) return null;
  return orphanContainers(parseContainers(inspected.out), repoRoots(root), stoppedOnly);
}

// ---------------------------------------------------------------------------
// 报错与中断提示 / Errors and the interrupt notice
// ---------------------------------------------------------------------------

/**
 * 报错只取第一行（去掉 Effect 的 `(FiberFailure) ` 前缀）：写进 issue 评论和终端，堆栈另写本地日志。
 * 已登记的敏感值替换成 ***（#236）；先脱敏再截到 500 字，免得截断劈开一个值露出残段。
 * Only the first line of an error (dropping Effect's `(FiberFailure) ` prefix): for issue comments and the terminal; the stack goes to a local log.
 * Registered secrets become *** (#236), redacted before the 500-char cut so truncation can't split one open.
 */
export function errorLine(e: unknown): string {
  const text = String((e as { stderr?: unknown } | undefined)?.stderr || e);
  const line = text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return redactKnown(line.replace(/^\(FiberFailure\)\s*/, "")).slice(0, 500);
}

/** 是不是 agent 空闲超时（库的 AgentIdleTimeoutError）。 / Whether this is the agent idle timeout (the library's AgentIdleTimeoutError). */
export const isAgentIdleTimeout = (e: unknown) => /AgentIdleTimeoutError/.test(String(e)) || (e as { _tag?: unknown })?._tag === "AgentIdleTimeoutError";

/**
 * 完整报错（含堆栈）追加到本地日志；写不进时忽略。what 和 detail（含堆栈）都先过已知敏感值脱敏（#236）。
 * Append the full error (with stack) to a local log; ignore failures to write. Both what and the detail (stack included)
 * pass known-secret redaction first (#236).
 */
export function logErrorDetail(file: string, what: string, e: unknown, appendFile: (path: string, text: string) => void) {
  const detail = e instanceof Error && e.stack ? `${String(e)}\n${e.stack}` : String(e);
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFile(file, `\n--- ${new Date().toISOString()} ${redactKnown(what)} ---\n${redactKnown(detail)}\n`);
  } catch {
    // 日志写不进不影响运行 / a failed log write doesn't affect the run
  }
}

/**
 * Ctrl-C 退出时的一行提示：哪些议题做到一半、worktree 和分支保留、重启会接着做；库打印的「To clean up: git worktree remove」不用照做。
 * The notice printed on Ctrl-C: which tickets were in progress, that worktrees and branches are kept and a restart continues them; the library's "To clean up: git worktree remove" needn't be followed.
 */
export function interruptNotice(inProgress: string[], waitingChecks: string[]): string {
  if (inProgress.length === 0 && waitingChecks.length === 0)
    return t("\n⏹ 已中断，没有做到一半的议题。", "\n⏹ Interrupted; no ticket was in progress.");
  const refs = (ids: string[]) => ids.map((id) => `#${id}`).join(t("、", ", "));
  const parts: string[] = [];
  if (inProgress.length) parts.push(t(`做到一半的议题：${refs(inProgress)}`, `in progress: ${refs(inProgress)}`));
  if (waitingChecks.length) parts.push(t(`在等 PR 检查的议题：${refs(waitingChecks)}`, `waiting for PR checks: ${refs(waitingChecks)}`));
  return t(
    `\n⏹ 已中断。${parts.join("；")}。worktree 和分支都保留，重新运行 sandpipe 会接着做，不用手动清理（上面库打印的「To clean up: git worktree remove …」不用照做）。`,
    `\n⏹ Interrupted. ${parts.join("; ")}. Worktrees and branches are kept and rerunning sandpipe continues them; no manual cleanup needed (ignore the library's "To clean up: git worktree remove …" above).`,
  );
}

/** 本仓库运行锁的绝对路径。 / Absolute path of this repository's run lock. */
export const runLockPath = (root: string) => join(root, RUN_LOCK_FILE);

/**
 * 连续空转多少次后结束运行：`maxIdlePolls` 配 `Infinity`（一直运行模式，守护进程下用）时永不结束，其余（含默认 12）到数就停。
 * After how many idle polls in a row the run ends: with `maxIdlePolls: Infinity` (run-forever mode, for daemons) it never ends; otherwise (default 12 included) it stops at the cap.
 */
export function idleStop(idlePolls: number, max: number): boolean {
  return Number.isFinite(max) && idlePolls >= max;
}

/**
 * 把 SANDCASTLE_ONLY 里的名字解析成议题号（#388）：与 main.ts 的 allowed 一致去掉开头的 #；有任一名字去掉 # 后不是
 * 正整数就返回 undefined，调用方这一轮不做退出判定（宁可按 maxIdlePolls 空转，也不因漏掉一个议题提前结束）。
 * Parses the names in SANDCASTLE_ONLY into ticket numbers (#388): strips a leading # like main.ts's allowed; if any
 * name still isn't a positive integer after that, returns undefined and the caller skips this pass's exit decision
 * (better to idle per maxIdlePolls than end early by silently dropping a ticket).
 */
export function onlyTicketNumbers(names: Iterable<string>): number[] | undefined {
  const out: number[] = [];
  for (const name of names) {
    const raw = name.replace(/^#/, "");
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) return undefined;
    out.push(n);
  }
  return out;
}

/**
 * SANDCASTLE_ONLY 指定议题的退出判定（#388，取代 #380 一轮即停的 idleLimit）：每个指定议题一个状态，
 * 全部进入需要人处理的状态（等人合并、stuck、已关闭）才返回退出文案立即结束；有任一在等（在跑 / 等 CI、
 * 等 blocker、等 main 修好，或 needs-triage 等其他情形）就返回 undefined，由调用方照常按 maxIdlePolls 空转
 * 计数（议题上 sandcastle:decided 评论选了 A）。等人合并的议题在文案里写明 PR 号（#380 的要求）。
 * The exit decision for tickets named in SANDCASTLE_ONLY (#388, replacing #380's one-pass idleLimit): one state per
 * named ticket; the exit message (ending the run at once) comes back only when every one is in a human's hands
 * (awaiting merge, stuck, closed), and with any one still waiting (running / waiting for CI, on a blocker, on main to
 * be fixed, or anything else like needs-triage) it's undefined and the caller keeps counting idle polls per
 * maxIdlePolls (choice A in the ticket's sandcastle:decided comment). An awaiting-merge ticket names its PR (#380).
 */
export type OnlyState = { kind: "closed" } | { kind: "stuck" } | { kind: "awaitingMerge"; pr: string } | { kind: "waiting" };
export function onlyStop(states: ReadonlyMap<number, OnlyState>): string | undefined {
  if (states.size === 0 || [...states.values()].some((s) => s.kind === "waiting")) return undefined;
  const ids = [...states.keys()].sort((a, b) => a - b);
  const line = (n: number, s: OnlyState): string => {
    if (s.kind === "awaitingMerge") return t(`#${n}：PR #${s.pr} 等人合并`, `#${n}: PR #${s.pr} awaiting merge`);
    if (s.kind === "closed") return t(`#${n} 已关闭`, `#${n} closed`);
    return t(`#${n} 已打 stuck 标签，等人处理`, `#${n} is labelled stuck, needs a human`);
  };
  const refs = ids.map((n) => `#${n}`).join(t("、", ", "));
  const detail = ids.map((n) => line(n, states.get(n) as OnlyState)).join(t("；", "; "));
  return t(
    `指定的议题（${refs}）都做完了，或在等人合并 / 处理，结束运行：${detail}。`,
    `The named tickets (${refs}) are done or waiting for a human (merge or action); stopping: ${detail}.`,
  );
}

/** 调度轮连续因临时错误失败的轮数上限（#293 之二，#293 的决定：常量 3、不加配置项）。 / The cap on scheduling passes failing consecutively from transient errors (#293 part 2; #293 decided: the constant 3, no config item). */
export const SCHEDULE_FAIL_MAX = 3;

/**
 * 调度轮临时错误重试用完后的计数步进（#293 之二）：next 是算上这一轮的连续失败轮数，stop 为真表示到了 max、
 * 该把错误抛出去结束运行（退出码 1、crashed 通知照旧）；否则本轮当空转跳过，由调用方等一个调度间隔再试、
 * 不计入 idlePolls。任一轮成功由调用方把计数清零；一直运行模式（maxIdlePolls: Infinity）没有空转上限，
 * 这个阈值照样生效。与 idleStop 一样是纯函数，方便测试注入 max。
 * The counting step once a scheduling pass's transient retries ran out (#293 part 2): next is the number of consecutive
 * failed passes including this one, and a true stop means max is reached and the error should be thrown to end the run
 * (exit code 1, crashed notice as before); otherwise this pass is skipped like an idle one — the caller waits one
 * scheduling interval and retries, without touching idlePolls. Any successful pass has the caller reset the count to
 * zero; run-forever mode (maxIdlePolls: Infinity) has no idle cap, and this threshold still applies. A pure function
 * like idleStop, so tests can inject max.
 */
export function scheduleFailStep(failures: number, max = SCHEDULE_FAIL_MAX): { next: number; stop: boolean } {
  const next = failures + 1;
  return { next, stop: next >= max };
}

/**
 * 空转进度的括号文案：有限上限带分母（「空转 3/12」）；一直运行模式没有分母，只给次数（「空转 3 次」），不打「/Infinity」。
 * The idle-progress parenthesis: a finite cap keeps the denominator ("idle 3/12"); run-forever mode has none and gives just the count ("idle 3"), never printing "/Infinity".
 */
export function idleProgress(idlePolls: number, max: number): string {
  return Number.isFinite(max)
    ? t(`空转 ${idlePolls}/${max}`, `idle ${idlePolls}/${max}`)
    : t(`空转 ${idlePolls} 次`, `idle ${idlePolls}`);
}

/**
 * 异步等待的封顶（#398）：p 先完成就立即返回，挂住时最多等 ms；p 的拒绝（含同步抛错转成的拒绝）被吞掉——
 * 调用方（退出前的通知）发不出去也不能挡住退出。封顶定时器 unref，p 先完成时不拖住进程。
 * The cap on an async wait (#398): returns as soon as p settles, at most ms otherwise; a rejection of p (one thrown
 * synchronously turned into a rejection included) is swallowed — the caller (a notification before exiting) must never
 * block the exit on a failed send. The cap timer is unref'd so it doesn't hold the process once p settles first.
 */
export async function capWait(p: Promise<unknown>, ms: number): Promise<void> {
  await Promise.race([
    p.catch(() => {}),
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms).unref();
    }),
  ]);
}

/** #875 的默认停止上限：600 秒（systemd 的 TimeoutStopSec 要比它长，见 docs/config.md 的例子）。 / The default stop deadline for #875: 600 s (systemd's TimeoutStopSec should be longer, see the example in docs/config.md). */
export const DEFAULT_STOP_TIMEOUT_MS = 600_000;

/**
 * 停止上限的最大值：setTimeout 能接受的最大延时 2^31−1 毫秒（约 24.8 天）。超过它 Node 会报 TimeoutOverflowWarning
 * 并把延时改成 1 毫秒——第一次信号后立即强杀，正好和「想等很久」相反，所以 stopTimeoutMs 截到这里。
 * The ceiling for the stop deadline: setTimeout's maximum delay, 2^31−1 ms (about 24.8 days). Past it Node emits a
 * TimeoutOverflowWarning and fires after 1 ms instead — an immediate force-kill, the opposite of "wait a long time" —
 * so stopTimeoutMs clamps to this.
 */
export const MAX_STOP_TIMEOUT_MS = 2_147_483_647;

/**
 * 解析 SANDPIPE_STOP_TIMEOUT（#875，非负整数秒，毫秒返回）：没设或空白用默认、不警告；不是非负整数秒警告后用默认；
 * 超过 MAX_STOP_TIMEOUT_MS 警告后截到上限。
 * 原值经 JSON.stringify 回显——环境变量是不可信输入，控制字符 / 引号会被转义，不进日志原文。
 * Parses SANDPIPE_STOP_TIMEOUT (#875, a non-negative integer number of seconds, returned in ms): unset or blank
 * takes the default without a warning; anything else warns and falls back to the default; past MAX_STOP_TIMEOUT_MS
 * it warns and clamps to that ceiling. The raw value is echoed
 * through JSON.stringify — the env var is untrusted input, so control characters and quotes come out escaped,
 * never as raw log text.
 */
export function stopTimeoutMs(raw: string | undefined, warn: (line: string) => void = (line) => console.warn(line)): number {
  const text = raw?.trim() ?? "";
  if (!/^\d+$/.test(text)) {
    if (text !== "")
      warn(
        t(
          `  ⚠ SANDPIPE_STOP_TIMEOUT=${JSON.stringify(raw ?? "")} 不是非负整数秒，改用默认 ${DEFAULT_STOP_TIMEOUT_MS / 1000} 秒`,
          `  ⚠ SANDPIPE_STOP_TIMEOUT=${JSON.stringify(raw ?? "")} isn't a non-negative number of seconds; falling back to the default ${DEFAULT_STOP_TIMEOUT_MS / 1000} s`,
        ),
      );
    return DEFAULT_STOP_TIMEOUT_MS;
  }
  const ms = Number(text) * 1000;
  if (ms > MAX_STOP_TIMEOUT_MS) {
    warn(
      t(
        `  ⚠ SANDPIPE_STOP_TIMEOUT=${JSON.stringify(raw ?? "")} 超过上限 ${Math.floor(MAX_STOP_TIMEOUT_MS / 1000)} 秒（约 24.8 天），按上限等待`,
        `  ⚠ SANDPIPE_STOP_TIMEOUT=${JSON.stringify(raw ?? "")} exceeds the maximum of ${Math.floor(MAX_STOP_TIMEOUT_MS / 1000)} s (about 24.8 days); waiting the maximum instead`,
      ),
    );
    return MAX_STOP_TIMEOUT_MS;
  }
  return ms;
}

/**
 * Ctrl-C（退出码 130）或 SIGTERM（143，systemd / launchd 停服务时发）时打 interruptNotice，两个信号走同一路径。
 * 库在有沙箱时也装了 SIGINT 处理（跑完清理后 process.exit(1)），它装得比这里晚、排在后面；
 * 提示放在 exit 事件里用同步写，保证打在库的「Worktree preserved」之后、不被提前退出吞掉，退出码也在这里改回 130 / 143。没有沙箱时库不装处理，就由这里退出。
 * onExit（S09b，#274）在这个 exit 处理里同步调用，拿到进行中的议题号和信号名，供调用方给每个议题记一条 cancelled 失败事件；
 * 它被包住，出错不影响退出码和中断提示。
 * beforeExit（#398）在退出前 await（参数：信号名和进行中的议题），总等待 capWait 封顶 capMs、默认 10 秒；回调抛错或超时都不影响
 * 退出码和中断提示，第二次信号不再等、立即退出。等待前把 process.exit 临时换成只记录不退出的桩：库的处理在同一信号的同一次
 * emit 里接着跑、会同步 process.exit(1)，emit 遍历的是 listener 拷贝、removeListener 拦不住，不换掉 await 根本来不及；
 * 桩只推迟退出，库的照常清理，finally 里恢复真的 process.exit 再按信号退出。库的处理会自己 detach，第二次信号只进到这里。
 * drain（#875）配置时行为变为「优雅退出」：第一次信号不退出，调 onStop()（main 置停领标志、叫醒主循环）并启动
 * timeoutMs 的超时定时器，等在跑的会话自然结束；main 等空后调返回值里的 drained()，按第一次信号的退出码
 * （SIGINT 130 / SIGTERM 143）走同一条 beforeExit + 退出路径；超过 timeoutMs 仍没等空就照旧走这条路径强杀，
 * 在跑的议题照旧由 onExit 记 cancelled / interrupt。第二次信号仍立即退出。不传 drain 时行为完全不变。
 * 关键坑：库 shutdownRegistry 的 handleSignal（首次 registerShutdown 时装）会同步跑 teardown（podman rm -f）再
 * process.exit(1)，emit 遍历 listener 拷贝、第一次信号的同一次 emit 里摘不掉它。所以配了 drain 就在安装时拦：
 * 已在的外来 SIGINT / SIGTERM 处理立刻摘掉，再挂 newListener——它比 listener 真正挂上先发出，同步摘还摘不着，
 * 要在 queueMicrotask 里摘——之后库（或别的什么）新装的外来信号处理都在第一次信号之前就被摘掉了，信号只进到
 * 我们自己的处理。exit 处理不动：退出时库仍会同步清理容器，不留孤儿容器。
 * On Ctrl-C (exit code 130) or SIGTERM (143, sent when systemd / launchd stops the service) print interruptNotice; both signals take the same path.
 * With sandboxes open the library installs its own SIGINT handler too (cleanup then process.exit(1)), registered later so it runs after this one;
 * the notice is written synchronously in the exit event so it lands after the library's "Worktree preserved" and isn't lost to the early exit, and the exit code is set back to 130 / 143 there. Without sandboxes the library installs nothing, so this exits.
 * onExit (S09b, #274) is called synchronously in that exit handler with the in-progress issues and the signal name, so the caller
 * can record a cancelled failure event per ticket; it is wrapped so a failure there never touches the exit code or the notice.
 * beforeExit (#398) is awaited before the exit (arguments: the signal name and the in-progress tickets), capped at capMs (default 10 s)
 * by capWait; a throwing callback or a timeout never touches the exit code or the notice, and a second signal stops waiting and exits at
 * once. Ahead of the wait process.exit is temporarily swapped for a record-only stub: the library's handler runs next in the same signal
 * emit and calls process.exit(1) synchronously — the emit walks a copy of the listener array so removeListener can't stop it, and without
 * the swap the await would never get to run. The stub only defers the exit; the library still cleans up, and finally restores the real
 * process.exit and exits by the signal. The library's handler detaches itself, so a second signal only reaches this one.
 * With drain (#875) configured the behaviour becomes a graceful stop: the first signal doesn't exit — it calls
 * onStop() (main sets its stop-picking flag and wakes the loop) and starts a timeoutMs timer, waiting for running
 * sessions to finish; once main sees everything drained it calls the returned drained(), exiting by the first
 * signal's code (SIGINT 130 / SIGTERM 143) through the same beforeExit + exit path; past timeoutMs still undrained,
 * that same path force-kills, and in-progress tickets still get their cancelled / interrupt events from onExit. A
 * second signal still exits at once. Without drain the behaviour is unchanged.
 * The trap: the library shutdownRegistry's handleSignal (installed on the first registerShutdown) runs the
 * teardowns (podman rm -f) and then process.exit(1) synchronously, and emit walks a copy of the listener array —
 * it can't be removed inside the same emit as the first signal. So with drain configured, intercept at install
 * time: remove foreign SIGINT / SIGTERM handlers already present, then hook newListener — it fires before the
 * listener is actually added, so a synchronous removal has nothing to remove and the removal goes into a
 * queueMicrotask — every foreign signal handler the library (or anything else) installs afterwards is gone before
 * the first signal, and signals reach only our own handler. The "exit" handler stays: on the way out the library
 * still cleans the containers up synchronously, leaving no orphans.
 */
export function onInterrupt(
  state: () => { inProgress: string[]; waitingChecks: string[] },
  onExit?: (inProgress: string[], signal: string) => void,
  beforeExit?: (signal: string, inProgress: string[]) => Promise<void>,
  capMs = 10_000,
  drain?: { timeoutMs: number; onStop(): void },
): { drained(): void } {
  let exitCode: number | undefined;
  // 等待期间换出去的真 process.exit：finally 和第二次信号都靠它恢复。 / The real process.exit swapped out during
  // the wait; both finally and the second signal restore through it.
  let realExit: ((code?: number) => never) | undefined;
  // drain 的超时强杀定时器；drained() 只跑一次的哨兵；强杀已在路上的哨兵（定时器和 drained() 撞车时只走一次）。
  // The drain timeout force-kill timer; a once-only sentinel for drained(); an in-flight sentinel for forceExit
  // (when the timer and drained() race, only the first runs).
  let stopTimer: NodeJS.Timeout | undefined;
  let drainedOnce = false;
  let exiting = false;
  // 我们自己的两个信号处理：配 drain 时靠它把外来处理和自己的区分开。
  // Our own two signal handlers: with drain configured, how foreign handlers are told apart from ours.
  const own = new Set<() => void>();
  // 第一次信号的退出路径（没配 drain 的首信号、drain 超时、drained() 三处共用）：走 beforeExit（#398）+ capWait，没配 beforeExit 直接退。
  // The first signal's exit path, shared by all three entry points (a first signal without drain, the drain timeout, drained()): through beforeExit (#398) + capWait; straight out when beforeExit isn't configured.
  const forceExit = () => {
    if (exitCode === undefined || exiting) return;
    exiting = true;
    const code = exitCode;
    if (beforeExit === undefined) {
      setImmediate(() => process.exit(code));
      return;
    }
    const exit = process.exit;
    realExit = exit;
    // 只记录、不退出的桩：退出码弃用（库固定传 1，真正的退出码是信号的 130 / 143）；断言只为满足
    // process.exit 的 never 返回类型，桩本来就「不会返回」——它不退出。
    // A record-only, non-exiting stub: the code is dropped (the library always passes 1; the real code is the
    // signal's 130 / 143); the cast only satisfies process.exit's never return type — the stub "never returns"
    // because it doesn't exit.
    process.exit = ((stubCode?: number) => {
      void stubCode;
    }) as typeof process.exit;
    // beforeExit 可能同步抛错（不是 async 函数时），先 Promise.resolve().then 包一层再交给 capWait，
    // 否则错误会从信号处理里直接抛出去。
    // beforeExit may throw synchronously (when it isn't an async function); wrap it in Promise.resolve().then
    // before handing it to capWait, or the error would propagate straight out of the signal handler.
    void capWait(Promise.resolve().then(() => beforeExit(code === 130 ? "SIGINT" : "SIGTERM", state().inProgress)), capMs).finally(() => {
      process.exit = exit;
      exit(code);
    });
  };
  const onSignal = (code: number) => () => {
    // 第二次信号不再等通知（#398）：恢复真 exit 后立刻按第一次信号的退出码退出。
    // A second signal stops waiting for the notification (#398): restore the real exit and exit at once with the first signal's code.
    if (exitCode !== undefined) {
      const exit = realExit;
      if (exit !== undefined) process.exit = exit;
      process.exit(exitCode);
      return;
    }
    exitCode = code;
    if (drain === undefined) {
      forceExit();
      return;
    }
    // 配了 drain：第一次信号不退出，通知调用方停领新议题（onStop 失败不挡兜底定时器），起超时定时器，到点还没等空就 forceExit 强杀。
    // With drain: the first signal doesn't exit — tell the caller to stop picking up (a failed onStop never blocks the fallback timer) and start the timeout timer; forceExit kills when the deadline passes undrained.
    try {
      drain.onStop();
    } catch {
      // onStop 抛错也要兜底强杀 / a throwing onStop still gets the fallback kill
    }
    stopTimer = setTimeout(() => void forceExit(), drain.timeoutMs);
  };
  const onInt = onSignal(130);
  const onTerm = onSignal(143);
  // 先 add 进 own 再挂：摘外来处理时靠 own 区分，必须先记下来。
  // Add to own before registering: the foreign strip tells handlers apart through own, so the record must come first.
  own.add(onInt);
  own.add(onTerm);
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  if (drain !== undefined) {
    // 库（沙箱）的外来 SIGINT / SIGTERM 处理会同步 teardown 再 process.exit(1)，而 emit 遍历 listener 拷贝、第一次信号的同一次 emit 里摘不掉它——
    // 配 drain 就在安装时拦：已在的外来处理立刻摘掉（own 里的跳过）。
    // The library's (sandbox) foreign SIGINT / SIGTERM handler tears down synchronously and then process.exit(1)s, and emit walks a copy of the listener
    // array, so it can't be removed inside the same emit as the first signal — with drain, intercept at install time: foreign handlers already present
    // come off at once (the ones in own are skipped).
    for (const event of ["SIGINT", "SIGTERM"] as const) {
      for (const listener of process.listeners(event)) {
        if (!own.has(listener as () => void)) process.removeListener(event, listener);
      }
    }
    // newListener 比 listener 真正挂上先发出，同步摘还摘不着，要在 queueMicrotask 里摘：之后库（或别的什么）新装的外来信号处理
    // 都在第一次信号之前就被摘掉，信号只进到我们自己的处理。
    // newListener fires before the listener is actually added, so a synchronous removal has nothing to remove — the removal goes into a queueMicrotask:
    // every foreign signal handler the library (or anything else) installs afterwards is gone before the first signal, and signals reach only our own handler.
    process.on("newListener", (event, listener) => {
      if ((event !== "SIGINT" && event !== "SIGTERM") || own.has(listener as () => void)) return;
      queueMicrotask(() => process.removeListener(event, listener));
    });
  }
  process.on("exit", () => {
    if (exitCode === undefined) return;
    process.exitCode = exitCode;
    const s = state();
    // onExit（S09b，#274）给每个进行中的议题同步写 cancelled 失败事件（main.ts 的回调）；只能同步、包 try/catch，
    // 回调失败不能影响退出码和中断提示。signal 从退出码反推（130 = SIGINT，143 = SIGTERM）。
    // onExit (S09b, #274) writes a cancelled failure event synchronously for every in-progress ticket (main.ts's callback);
    // sync-only, wrapped in try/catch — a callback failure must not touch the exit code or the notice. The signal is derived from the exit code (130 = SIGINT, 143 = SIGTERM).
    if (onExit !== undefined) {
      try {
        onExit(s.inProgress, exitCode === 130 ? "SIGINT" : "SIGTERM");
      } catch {
        // 回调失败只丢事件 / a failed callback only loses the events
      }
    }
    try {
      writeSync(2, `${interruptNotice(s.inProgress, s.waitingChecks)}\n`);
    } catch {
      // stderr 关了 / stderr is closed
    }
  });
  // drain 等空后由 main 调：摘掉兜底定时器，走同一条 forceExit（退出码是第一次信号的）。
  // Called by main once the drain has drained: the fallback timer comes off and the same forceExit runs (with the first signal's exit code).
  const drained = () => {
    if (exitCode === undefined || drainedOnce) return;
    drainedOnce = true;
    if (stopTimer !== undefined) clearTimeout(stopTimer);
    forceExit();
  };
  return { drained };
}

/**
 * 运行结束后兜底退出：事件循环里没有别的东西时进程照常自己退出（定时器 unref 了，不拖着进程）；还有东西挂着时 graceMs 后按 process.exitCode 退出。
 * 原因是 @ai-hero/sandcastle 0.12 的 invokeAgent：agent 空闲超时（AgentIdleTimeoutError）后，被放弃的 `podman exec` 还会送来输出行，
 * onLine 里的 resetTimer 又起一个没人中断的「Agent idle for N minutes」提醒 fiber（while(true) 每分钟 sleep 一次），事件循环永远不空，
 * 进程打完「全部完成」后一直挂着（e2e L6）。问题在依赖里，这边改不了，只能在收尾时显式退出。
 * Exit fallback after the run: when nothing else is in the event loop the process exits on its own as usual (the timer is unref'd and doesn't hold it); if something is still pending, exit with process.exitCode after graceMs.
 * The cause is invokeAgent in @ai-hero/sandcastle 0.12: after an agent idle timeout (AgentIdleTimeoutError) the abandoned `podman exec` still delivers lines,
 * and resetTimer in onLine starts another "Agent idle for N minutes" warning fiber nobody interrupts (while(true), sleeping a minute each round), so the event loop never empties
 * and the process hangs after printing "All done" (e2e L6). The bug is in the dependency and can't be fixed here, so exit explicitly at the end.
 */
export function exitWhenDone(graceMs = 2000) {
  setTimeout(() => process.exit(), graceMs).unref();
}

/**
 * implement 结束后的结论（#377）：没发 COMPLETE 是没做完；发了 COMPLETE 但相对 main 没有文件改动（没有提交，或只有空提交）是「无需改动」，
 * 不开 PR、交给人确认；有文件改动才进评审。
 * The verdict after implement (#377): no COMPLETE means unfinished; COMPLETE with no file changes against main (no commits, or only empty ones)
 * means "no change needed" — no PR, handed to a human to confirm; only file changes go on to review.
 */
export function implementOutcome(complete: boolean, filesChanged: boolean): "done" | "no-change" | "unfinished" {
  if (!complete) return "unfinished";
  return filesChanged ? "done" : "no-change";
}

/**
 * 沙箱里判断议题的分支相对 baseRef 有没有文件改动：三点 diff（相对合并基点，写法同 main.ts 的 ticketDiffFiles）。
 * 复用的分支可能落后 main：两点 diff 会把 main 上新进的改动算到分支头上，只有空提交也会被判成有改动、再开空 PR（#387）。
 * 退出码非 0 一律算有改动——包括 git 出错（如 baseRef 不在时的 128）：判「有改动」最坏开出空 PR 给人看，判「无改动」会把议题按无需改动交给人，偏保守取前者。
 * Whether the ticket branch has file changes against baseRef in the sandbox: a three-dot diff (against the merge base, as ticketDiffFiles in main.ts does).
 * A reused branch may lag main: a two-dot diff would count main's new changes as the branch's, and even empty-only commits as changes, reopening empty PRs (#387).
 * Any non-zero exit counts as changed — including git errors (e.g. 128 when baseRef is missing): "changed" at worst opens an empty PR for a human, while "no change" hands the ticket over as no-change-needed, so the conservative pick is the former.
 * baseRef 由议题的 `branch:` 标签解析而来（任何人可打），range 整体 shellQuote 防元字符（#1235）。
 * baseRef resolves from the ticket's `branch:` label (anyone can set it), so the range as a whole is shellQuote'd against metacharacters (#1235).
 */
export async function hasTicketChanges(exec: (cmd: string) => Promise<{ exitCode: number }>, baseRef: string): Promise<boolean> {
  const diff = await exec(`git diff --quiet ${shellQuote(`${baseRef}...HEAD`)}`);
  return diff.exitCode !== 0;
}

/**
 * 「无需改动」的落地（#377、#387）：不开 PR，按顺序加 ready-for-human、写明原因的 stuck 评论、打一行日志。
 * 原因不在这里拼：i18n 的消息按项目语言选（M = messages(project.language)），lifecycle.ts 不知道项目语言，由 main.ts 算好传入。
 * Landing the "no change" verdict (#377, #387): no PR; in order, add ready-for-human, post the stuck comment with the reason, and log one line.
 * The reason isn't built here: i18n messages follow the project's language (M = messages(project.language)), which lifecycle.ts doesn't know, so main.ts computes and passes it in.
 */
export function landNoChange(
  deps: { addLabel: (label: string) => void; markStuck: (reason: string) => void; log: (line: string) => void },
  args: { issueId: string; baseBranch: string; reason: string; readyForHumanLabel: string },
): void {
  deps.addLabel(args.readyForHumanLabel);
  deps.markStuck(args.reason);
  deps.log(t(`  ∅ #${args.issueId} 做完了但相对 ${args.baseBranch} 没有改动，不开 PR，交给人确认`, `  ∅ #${args.issueId} finished with no changes against ${args.baseBranch}; no PR, handed to a human`));
}
