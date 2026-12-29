// 运行的生命周期：运行锁、podman 检查、孤儿容器只删本仓库的、报错只取一行、Ctrl-C 提示、收尾兜底退出、镜像是否按当前 Containerfile 建（过期判断）。
// Run lifecycle: run lock, podman check, orphan cleanup limited to this repo, one-line errors, the Ctrl-C notice, the exit fallback.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "../src/i18n.ts";
import {
  acquireRunLock, AGENT_AUTH_PREFIX, AgentAuthError, agentAuthReason, AUTH_MAX_HITS, authHitCapped, authRecovered, buildImageArgs, capWait, nextAuthHits, containerfileHash, EMPTY_LOCK_RETRIES, EMPTY_LOCK_STALE_MS, EMPTY_LOCK_WAIT_MS, errorLine, EXEC_DISCONNECT, EXEC_DISCONNECT_PREFIX, ExecDisconnectError, findContainerfile, GATE_ENV_PREFIX, GateEnvError, gateEnvError, gateEnvReason, GateInfraError, idleProgress, idleStop, IMAGE_LABEL, imageExists, interruptNotice, isAgentIdleTimeout, isGateInfraFailure, imageLabel, imageStaleWarning, logErrorDetail, missingImage, orphanContainers,
  fallbackGateResult, listOrphanContainers, parseContainers, podmanProblem, PODMAN_TRANSIENT, prepKeepsUntried, removeOrphanContainers, resourceLimitLine, ResourceLimitError, retryTransient, SCHEDULE_FAIL_MAX, scheduleFailStep, TRANSIENT, untilAuthRecovered, waitForPodman,
  sandboxGoneLine,
  spotReclaimedLine, SPOT_RERUN_LIMIT,
  worktreeRaceLine,
  serviceDownContainer,
  implementOutcome,
  hasTicketChanges,
  landNoChange,
  onlyStop,
  onlyTicketNumbers,
  DEFAULT_STOP_TIMEOUT_MS,
  stopTimeoutMs,
  MAX_STOP_TIMEOUT_MS,
} from "../src/lifecycle.ts";
import { nodeRepo } from "./fixtures.ts";
import { leaseResource, readLease, writeLease } from "../src/lease.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import type { TryResult } from "../src/shell.ts";
import { REMOTE_TRANSIENT } from "../src/shell.ts";
import { setTermLanguage } from "../src/term.ts";

const dir = mkdtempSync(join(tmpdir(), "sandpipe-lifecycle-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => setTermLanguage("zh", {}));

describe("acquireRunLock", () => {
  // 探测全注入：hostname 固定 here、procStart 固定 7、时钟从 tick 取，别碰真机器；machineId 默认取不到（不读宿主机的 machine-id、不在 macOS 真调 ioreg）。 / All probes injected: hostname here, procStart 7, the clock from tick, machineId unavailable by default (no host machine-id read, no real ioreg on macOS) — no real machine touched.
  const deps = (over: { alive?: (pid: number) => boolean; procStart?: (pid: number) => string | undefined; machineId?: () => string | undefined; tick?: number; sleepSync?: (ms: number) => void; mtimeMs?: (path: string) => number } = {}) => ({
    hostname: () => "here",
    procStart: over.procStart ?? (() => "7"),
    machineId: over.machineId ?? (() => undefined),
    now: () => new Date(over.tick ?? 0),
    sleepSync: over.sleepSync,
    mtimeMs: over.mtimeMs,
  });
  const readBack = (path: string) => readLease(readFileSync(path, "utf8"), "here");

  it("没有锁时拿到，写入一份租约；release 删掉", () => {
    const path = join(dir, "a", "run.lock");
    const lock = acquireRunLock(path, 111, () => true, deps());
    expect(lock.ok).toBe(true);
    expect(readBack(path)).toEqual({ pid: 111, host: "here", procStart: "7", startedAt: "1970-01-01T00:00:00.000Z", heartbeatAt: "1970-01-01T00:00:00.000Z" });
    if (lock.ok) expect(lock.lease.pid).toBe(111);
    if (lock.ok) lock.release();
    expect(existsSync(path)).toBe(false);
  });

  it("注入 machineId 时写出的租约带本机标识；取不到时不带该字段（#483）", () => {
    const path = join(dir, "id.lock");
    const lock = acquireRunLock(path, 111, () => true, deps({ machineId: () => "m1" }));
    expect(lock.ok).toBe(true);
    expect(readBack(path)).toMatchObject({ pid: 111, host: "here", machineId: "m1" });
    expect(readFileSync(path, "utf8")).toContain('"machineId":"m1"');
    if (lock.ok) lock.release();
    const bare = join(dir, "bare.lock");
    acquireRunLock(bare, 112, () => true, deps());
    expect(readFileSync(bare, "utf8")).not.toContain("machineId");
  });

  it("锁里的 pid 还活着：拿不到，返回对方 pid 和持有者", () => {
    const path = join(dir, "b.lock");
    writeFileSync(path, "222\n");
    const lock = acquireRunLock(path, 111, (pid) => pid === 222, deps());
    expect(lock).toEqual({ ok: false, pid: 222, holder: { pid: 222, host: "here", startedAt: "", heartbeatAt: "" } });
    expect(readFileSync(path, "utf8").trim()).toBe("222");
  });

  it("锁里的 pid 已经死了（上次被 SIGKILL）：接管", () => {
    const path = join(dir, "c.lock");
    writeFileSync(path, "333\n");
    const lock = acquireRunLock(path, 111, () => false, deps());
    expect(lock.ok).toBe(true);
    if (lock.ok) expect(lock.stale).toBe(333);
    expect(readBack(path)?.pid).toBe(111);
  });

  // 空内容竞态（#284）：O_EXCL 建好锁文件到租约写进去之间，另一进程读到空文件不能当垃圾接管。
  // The empty-content race (#284): between O_EXCL creating the lock file and the lease being written in, another
  // process reading an empty file must not take it over as garbage.
  it("空锁文件且刚建（别人建好还没写进去）：拿不到，文件仍在且仍为空；期间短暂重读几次", () => {
    const path = join(dir, "empty-fresh.lock");
    writeFileSync(path, "");
    const sleeps: number[] = [];
    const lock = acquireRunLock(path, 111, () => true, deps({ sleepSync: (ms) => void sleeps.push(ms), mtimeMs: () => 0 }));
    expect(lock).toEqual({ ok: false, pid: 0 });
    expect(sleeps).toHaveLength(EMPTY_LOCK_RETRIES);
    expect(sleeps.every((ms) => ms === EMPTY_LOCK_WAIT_MS)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("");
  });

  it("空锁文件且很旧（残留）：重读后按 mtime 接管", () => {
    const path = join(dir, "empty-old.lock");
    writeFileSync(path, "");
    const lock = acquireRunLock(path, 111, () => true, deps({ sleepSync: () => {}, mtimeMs: () => -(EMPTY_LOCK_STALE_MS + 1) }));
    expect(lock.ok).toBe(true);
    expect(readBack(path)?.pid).toBe(111);
  });

  it("只有空白的锁且刚建：拿不到", () => {
    const path = join(dir, "empty-blank.lock");
    writeFileSync(path, "  \n");
    const lock = acquireRunLock(path, 111, () => true, deps({ sleepSync: () => {}, mtimeMs: () => 0 }));
    expect(lock).toEqual({ ok: false, pid: 0 });
    expect(readFileSync(path, "utf8")).toBe("  \n");
  });

  it("空锁在重读的等待里被写进合法租约：按租约流程判断（持有者活着 → 拿不到并带回它）", () => {
    const path = join(dir, "empty-filled.lock");
    writeFileSync(path, "");
    const holder = { pid: 555, host: "here", procStart: "7", startedAt: "t", heartbeatAt: "t" };
    const lock = acquireRunLock(path, 111, (pid) => pid === 555, deps({ sleepSync: () => writeLease(path, holder) }));
    expect(lock).toEqual({ ok: false, pid: 555, holder });
  });

  it("空锁在重读期间被删掉（ENOENT）：进下一轮抢锁、拿到", () => {
    const path = join(dir, "empty-gone.lock");
    writeFileSync(path, "");
    const lock = acquireRunLock(path, 111, () => true, deps({ sleepSync: () => rmSync(path, { force: true }) }));
    expect(lock.ok).toBe(true);
    expect(readBack(path)?.pid).toBe(111);
  });

  it("pid 活着但启动时间不同（PID 被别的进程复用）：接管", () => {
    const path = join(dir, "e.lock");
    writeLease(path, { pid: 333, host: "here", procStart: "111", startedAt: "t", heartbeatAt: "t" });
    const lock = acquireRunLock(path, 111, () => true, deps({ procStart: () => "999" }));
    expect(lock.ok).toBe(true);
    if (lock.ok) expect(lock.stale).toBe(333);
    expect(readBack(path)?.pid).toBe(111);
  });

  it("pid 活着且启动时间相同：拿不到", () => {
    const path = join(dir, "f.lock");
    writeLease(path, { pid: 333, host: "here", procStart: "111", startedAt: "t", heartbeatAt: "t" });
    const lock = acquireRunLock(path, 111, () => true, deps({ procStart: () => "111" }));
    expect(lock).toEqual({ ok: false, pid: 333, holder: { pid: 333, host: "here", procStart: "111", startedAt: "t", heartbeatAt: "t" } });
  });

  it("租约 host 不是本机：拿不到（pid 在本机死了也不接管）", () => {
    const path = join(dir, "g.lock");
    writeLease(path, { pid: 333, host: "other", procStart: "111", startedAt: "t", heartbeatAt: "t" });
    const lock = acquireRunLock(path, 111, () => false, deps({ procStart: () => "999" }));
    expect(lock).toEqual({ ok: false, pid: 333, holder: { pid: 333, host: "other", procStart: "111", startedAt: "t", heartbeatAt: "t" } });
  });

  it("租约 host 不是本机、pid 和自己相同：拿不到，锁文件不动", () => {
    const path = join(dir, "g2.lock");
    writeLease(path, { pid: 4242, host: "other", procStart: "1", startedAt: "t", heartbeatAt: "t" });
    const before = readFileSync(path, "utf8");
    const lock = acquireRunLock(path, 4242, () => true, deps({ procStart: () => "9" }));
    expect(lock.ok).toBe(false);
    if (!lock.ok) expect(lock.pid).toBe(4242);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("取不到 procStart：退回只看 pid 活不活", () => {
    const live = join(dir, "h1.lock");
    writeLease(live, { pid: 333, host: "here", procStart: "111", startedAt: "t", heartbeatAt: "t" });
    expect(acquireRunLock(live, 111, () => true, deps({ procStart: () => undefined })).ok).toBe(false);
    const dead = join(dir, "h2.lock");
    writeLease(dead, { pid: 333, host: "here", procStart: "111", startedAt: "t", heartbeatAt: "t" });
    expect(acquireRunLock(dead, 111, () => false, deps({ procStart: () => undefined })).ok).toBe(true);
  });

  it("release 不删别人的锁", () => {
    const path = join(dir, "d.lock");
    const lock = acquireRunLock(path, 111, () => false, deps());
    writeFileSync(path, "444\n");
    if (lock.ok) lock.release();
    expect(readFileSync(path, "utf8").trim()).toBe("444");
  });

  it.skipIf(process.getuid?.() === 0)("锁文件在但读不了（EACCES）：不当残留锁删，不接管，照旧抛错", () => {
    const path = join(dir, "unreadable.lock");
    writeLease(path, { pid: 333, host: "here", procStart: "111", startedAt: "t", heartbeatAt: "t" });
    chmodSync(path, 0o000);
    try {
      let lock: ReturnType<typeof acquireRunLock> | undefined;
      expect(() => { lock = acquireRunLock(path, 111, () => false, deps()); }).toThrow(/EACCES/);
      expect(lock?.ok).not.toBe(true);
      expect(existsSync(path)).toBe(true);
    } finally {
      chmodSync(path, 0o644);
    }
    expect(readBack(path)?.pid).toBe(333);
  });

  it("心跳：heartbeatAt 刷成新的 now，其余字段不动；文件被别人拿走后不再覆盖", () => {
    const path = join(dir, "i.lock");
    let tick = 0;
    const lock = acquireRunLock(path, 111, () => true, deps({ get tick() { return tick; } }));
    tick = 1000;
    if (!lock.ok) throw new Error("expected the lock");
    lock.heartbeat();
    expect(readBack(path)).toEqual({ pid: 111, host: "here", procStart: "7", startedAt: "1970-01-01T00:00:00.000Z", heartbeatAt: "1970-01-01T00:00:01.000Z" });
    expect(lock.lease.heartbeatAt).toBe("1970-01-01T00:00:01.000Z");
    writeLease(path, { pid: 444, host: "here", procStart: "7", startedAt: "t", heartbeatAt: "t" });
    lock.heartbeat();
    expect(readBack(path)?.pid).toBe(444);
  });

  it("交付记的 resource 每次现取：心跳之后再取，heartbeatAt 是新值", () => {
    const path = join(dir, "i2.lock");
    let tick = 0;
    const lock = acquireRunLock(path, 111, () => true, deps({ get tick() { return tick; } }));
    if (!lock.ok) throw new Error("expected the lock");
    const currentLease = () => lock.lease;
    expect(leaseResource(currentLease(), "podman")).toEqual({ providerId: "podman", owner: "here:111:7", heartbeatAt: "1970-01-01T00:00:00.000Z" });
    tick = 1000;
    lock.heartbeat();
    expect(leaseResource(currentLease(), "custom")).toEqual({ providerId: "custom", owner: "here:111:7", heartbeatAt: "1970-01-01T00:00:01.000Z" });
    lock.release();
  });

  it("心跳写失败只警告，中英文案各一份", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const path = join(dir, "j.lock");
    const lock = acquireRunLock(path, 111, () => true, deps());
    if (!lock.ok) throw new Error("expected the lock");
    mkdirSync(`${path}.tmp-${process.pid}`);
    lock.heartbeat();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("运行锁心跳没写上"));
    setTermLanguage("en", {});
    lock.heartbeat();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Couldn't write the run-lock heartbeat"));
    warn.mockRestore();
    expect(readBack(path)?.heartbeatAt).toBe("1970-01-01T00:00:00.000Z");
  });
});

describe("孤儿容器", () => {
  const ROOT = "/Users/me/dev/app";
  const out = [
    `/sandcastle-1|running|${ROOT}/.sandcastle/worktrees/sandcastle-issue-3,${ROOT}/.git,`,
    `sandcastle-2|exited|${ROOT}/.sandcastle/worktrees/sandcastle-issue-4,${ROOT}/.git,`,
    `sandcastle-3|running|${ROOT},`,
    `sandcastle-4|running|/Users/me/dev/app-trial/.sandcastle/worktrees/sandcastle-issue-21,/Users/me/dev/app-trial/.git,`,
    `sandcastle-5|exited|/Users/me/dev/other/.git,`,
    `postgres|exited|${ROOT}/data,`,
    `sandcastle-6|created|${ROOT}/.git,`,
  ].join("\n");

  it("启动时删本仓库全部 sandcastle 容器；别的仓库（含同名前缀的 app-trial）和非 sandcastle 容器不碰", () => {
    expect(orphanContainers(parseContainers(out), [ROOT], false)).toEqual(["sandcastle-1", "sandcastle-2", "sandcastle-3", "sandcastle-6"]);
  });

  it("运行中只删本仓库已退出的（刚建还没跑起来的 created 不算）", () => {
    expect(orphanContainers(parseContainers(out), [ROOT], true)).toEqual(["sandcastle-2"]);
  });

  it("removeOrphanContainers：ps → inspect → 逐个 rm -f -v，返回删掉的", () => {
    const calls: string[] = [];
    const rms: string[] = [];
    const run = (cmd: string, args: string[]): TryResult => {
      calls.push(`${cmd} ${args[0]}`);
      if (args[0] === "ps") return { ok: true, out: "id1\nid2" };
      if (args[0] === "inspect") return { ok: true, out };
      if (args[0] === "rm") rms.push(args.join(" "));
      return { ok: args.at(-1) !== "sandcastle-3", out: "" };
    };
    expect(removeOrphanContainers(ROOT, false, run)).toEqual(["sandcastle-1", "sandcastle-2", "sandcastle-6"]);
    expect(calls.filter((c) => c === "podman rm")).toHaveLength(4);
    expect(rms).toEqual(["rm -f -v sandcastle-1", "rm -f -v sandcastle-2", "rm -f -v sandcastle-3", "rm -f -v sandcastle-6"]);
  });

  it("podman 列不出容器时什么都不做", () => {
    expect(removeOrphanContainers(ROOT, false, () => ({ ok: false, out: "Cannot connect to Podman" }))).toEqual([]);
  });

  it("listOrphanContainers：ps 失败或 inspect 失败返回 null，ps 输出为空返回 []（gc 用，#282）", () => {
    expect(listOrphanContainers(ROOT, false, () => ({ ok: false, out: "Cannot connect to Podman" }))).toBeNull();
    expect(listOrphanContainers(ROOT, false, (_cmd: string, args: string[]): TryResult => (args[0] === "ps" ? { ok: true, out: "  \n" } : { ok: true, out }))).toEqual([]);
    const inspectFails = (_cmd: string, args: string[]): TryResult => (args[0] === "ps" ? { ok: true, out: "id1\nid2" } : { ok: false, out: "" });
    expect(listOrphanContainers(ROOT, false, inspectFails)).toBeNull();
  });

  it("断连时 ps 失败返回 [] 不抛；恢复后下一次调用删掉已退出的", () => {
    let up = false;
    const run = (_cmd: string, args: string[]): TryResult => {
      if (!up) return { ok: false, out: "Error: ssh: handshake failed: read tcp: connection reset by peer" };
      if (args[0] === "ps") return { ok: true, out: "id1\nid2" };
      if (args[0] === "inspect") return { ok: true, out };
      return { ok: true, out: "" };
    };
    expect(removeOrphanContainers(ROOT, true, run)).toEqual([]);
    up = true;
    expect(removeOrphanContainers(ROOT, true, run)).toEqual(["sandcastle-2"]);
  });
});

describe("门槛环境类错误", () => {
  it("取含 ECONNREFUSED 的那一行", () => {
    const out = "RUN  v3\n FAIL  test/db.test.ts\nError: connect ECONNREFUSED 127.0.0.1:5432\n  at TCPConnectWrap\n";
    expect(gateEnvError(1, out)).toBe("Error: connect ECONNREFUSED 127.0.0.1:5432");
  });
  it("DNS 失败：getaddrinfo EAI_AGAIN / ENOTFOUND", () => {
    expect(gateEnvError(1, "x\n  getaddrinfo EAI_AGAIN db\n")).toBe("getaddrinfo EAI_AGAIN db");
    expect(gateEnvError(1, "getaddrinfo ENOTFOUND redis")).toBe("getaddrinfo ENOTFOUND redis");
  });
  it("Python / libpq / Go 的解析失败和 Connection refused（整体验收 D5）", () => {
    expect(gateEnvError(1, "E   socket.gaierror: [Errno -2] Name or service not known\n")).toBe("E   socket.gaierror: [Errno -2] Name or service not known");
    expect(gateEnvError(1, "socket.gaierror: [Errno -3] Temporary failure in name resolution")).toContain("Temporary failure");
    expect(gateEnvError(1, 'psycopg.OperationalError: could not translate host name "postgres" to address')).toContain("could not translate host name");
    expect(gateEnvError(1, "ConnectionRefusedError: [Errno 111] Connection refused")).toContain("Connection refused");
    expect(gateEnvError(1, "dial tcp: lookup postgres on 10.89.0.1:53: no such host")).toContain("no such host");
    expect(gateEnvError(1, "AssertionError: expected the host to exist")).toBeNull();
  });
  it("容器运行时连不上", () => {
    expect(gateEnvError(1, "Cannot connect to the Docker daemon at unix:///var/run/docker.sock")).toContain("Docker daemon");
  });
  it("自定义 extra 正则追加规则", () => {
    const out = "ok\nMongoServerSelectionError: server selection timed out\n";
    expect(gateEnvError(1, out)).toBeNull();
    expect(gateEnvError(1, out, /MongoServerSelectionError/)).toBe("MongoServerSelectionError: server selection timed out");
  });
  it("No test files found 不算", () => {
    expect(gateEnvError(1, "No test files found, exiting with code 1")).toBeNull();
  });
  it("普通断言失败不算", () => {
    expect(gateEnvError(1, " FAIL  test/a.test.ts > adds\nAssertionError: expected 2 to be 3\n")).toBeNull();
  });
  it("退出码 0 不算", () => {
    expect(gateEnvError(0, "connect ECONNREFUSED 127.0.0.1:5432")).toBeNull();
  });
  it("自定义正则带 g 标志也每行都认", () => {
    expect(gateEnvError(1, "a Mongo down\nb Mongo down", /Mongo/g)).toBe("a Mongo down");
  });
  it("太长的行截到 200 个字符", () => {
    expect(gateEnvError(1, `connect ECONNREFUSED ${"x".repeat(500)}`)?.length).toBe(200);
  });
  it("vitest 的 ✓ 通过行不算环境错误", () => {
    const out = "✓ test/x.test.ts > 取含 ECONNREFUSED 的那一行 0ms\n FAIL  test/a.test.ts > adds\nAssertionError: expected 2 to be 3\n";
    expect(gateEnvError(1, out)).toBeNull();
  });
  it("jest 的 √ 通过行不算环境错误", () => {
    const out = "√ survives connection refused\nAssertionError: expected 2 to be 3\n";
    expect(gateEnvError(1, out)).toBeNull();
  });
  it("pytest 的 PASSED 通过行不算环境错误", () => {
    const out = "tests/test_x.py::test_econnrefused PASSED [ 50%]\nE   AssertionError: assert 2 == 3\n";
    expect(gateEnvError(1, out)).toBeNull();
  });
  it("go test 的 --- PASS 通过行不算环境错误", () => {
    const out = "--- PASS: TestECONNREFUSED (0.00s)\n    x_test.go:12: expected 2, got 3\n";
    expect(gateEnvError(1, out)).toBeNull();
  });
  it("go 包行 ok 通过行不算环境错误", () => {
    const out = "ok  \texample.com/econnrefused\t0.01s\n--- FAIL: TestAdds (0.00s)\n    x_test.go:12: expected 2, got 3\n";
    expect(gateEnvError(1, out)).toBeNull();
  });
  it("TAP / node:test 的 ok N 通过行不算环境错误", () => {
    const out = "ok 1 - handles ECONNREFUSED\nnot ok 2 - adds\n    error: expected 2 to be 3\n";
    expect(gateEnvError(1, out)).toBeNull();
  });
  it("通过行混着真实的 ECONNREFUSED 报错行时取真实那一行", () => {
    const out = "✓ test/x.test.ts > 取含 ECONNREFUSED 的那一行 0ms\nError: connect ECONNREFUSED 127.0.0.1:5432\n";
    expect(gateEnvError(1, out)).toBe("Error: connect ECONNREFUSED 127.0.0.1:5432");
  });
  it("vitest 失败报告之前被测代码打的连接报错日志不算（#514）", () => {
    const out = [
      "⚠ prep #471 撞上 podman 连接问题（Error: Cannot connect to Podman: ssh: handshake failed: EOF），跳过",
      "stdout | connect ECONNREFUSED 127.0.0.1:5432（被测代码打的模拟日志）",
      "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯",
      " FAIL  test/sandbox-ecs.test.ts > 缺 AWS SDK 时给出英文安装提示",
      "AssertionError: expected '请先安装' to be 'install @aws-sdk/client-ecs'",
      "",
      " Tests  1 failed | 1901 passed",
    ].join("\n");
    expect(gateEnvError(1, out)).toBeNull();
  });
  it("vitest 失败报告里带 ECONNREFUSED：仍取报告里的那一行（#514）", () => {
    const out = [
      "⚠ prep 撞上 podman 连接问题（Error: Cannot connect to Podman: ssh: handshake failed: EOF）",
      "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯",
      " FAIL  test/db.test.ts > 连库",
      "Error: connect ECONNREFUSED 127.0.0.1:5432",
    ].join("\n");
    expect(gateEnvError(1, out)).toBe("Error: connect ECONNREFUSED 127.0.0.1:5432");
  });
  it("vitest 的 Failed Suites 排在 Failed Tests 前：取最早的标记（#514）", () => {
    const out = [
      "⎯⎯⎯ Failed Suites 1 ⎯⎯⎯",
      " FAIL  test/db.setup.test.ts (1 test)",
      "Error: connect ECONNREFUSED 127.0.0.1:5432",
      "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯",
      "AssertionError: expected 2 to be 3",
    ].join("\n");
    expect(gateEnvError(1, out)).toBe("Error: connect ECONNREFUSED 127.0.0.1:5432");
  });
  it("jest 的 Summary of all failing tests 也是失败报告标记（#514）", () => {
    const out = "console.error: Connection refused（被测代码打的模拟日志）\nSummary of all failing tests\nFAIL src/a.test.js\nAssertionError: expected 2 to be 3\n";
    expect(gateEnvError(1, out)).toBeNull();
  });
  it("pytest 的 = FAILURES = 标记：之前的日志不算，报告里的算（#514）", () => {
    const head = "tests/test_a.py::test_x Connection refused（被测代码打的模拟日志）\n================= FAILURES =================\n";
    expect(gateEnvError(1, `${head}E   AssertionError: assert 2 == 3`)).toBeNull();
    expect(gateEnvError(1, `${head}E   ConnectionRefusedError: [Errno 111] Connection refused`)).toBe("E   ConnectionRefusedError: [Errno 111] Connection refused");
  });
  it("go 的 --- FAIL 标记：之前的日志不算，标记行本身也不参与（#514）", () => {
    expect(gateEnvError(1, "log: dial tcp 127.0.0.1:5432: connect ECONNREFUSED（被测代码打的模拟日志）\n--- FAIL: TestECONNREFUSED (0.00s)\n    x_test.go:12: expected 2, got 3\n")).toBeNull();
    expect(gateEnvError(1, "log: connect ECONNREFUSED（被测代码打的模拟日志）\n    --- FAIL: TestMain/sub\n        x_test.go:12: expected 2, got 3\n")).toBeNull();
  });
  it("自定义 envErrorPattern 也跳过通过行", () => {
    const out = "✓ test/x.test.ts > DB down is retried 0ms\nAssertionError: expected 2 to be 3\n";
    expect(gateEnvError(1, out, /DB down/)).toBeNull();
  });
  it("失败标记的行不跳过：not ok / × 仍取那一行", () => {
    expect(gateEnvError(1, "not ok 1 - handles ECONNREFUSED\n")).toBe("not ok 1 - handles ECONNREFUSED");
    expect(gateEnvError(1, "× test/x.test.ts > ECONNREFUSED is thrown\n")).toBe("× test/x.test.ts > ECONNREFUSED is thrown");
  });
  it("GateEnvError 的消息带固定前缀", () => {
    const e = new GateEnvError("connect ECONNREFUSED 127.0.0.1:5432");
    expect(e.message).toBe(`${GATE_ENV_PREFIX} connect ECONNREFUSED 127.0.0.1:5432`);
    expect(GATE_ENV_PREFIX).toBe("gate env:");
  });
  it("gateEnvReason 从报错里取出匹配的那一行，别的报错返回 null", () => {
    expect(gateEnvReason(new GateEnvError("getaddrinfo EAI_AGAIN db"))).toBe("getaddrinfo EAI_AGAIN db");
    expect(gateEnvReason(new GateInfraError("Cannot connect to Podman"))).toBeNull();
    expect(gateEnvReason(new Error("boom"))).toBeNull();
  });
});

describe("门槛基础设施故障", () => {
  const podmanUp = (): TryResult => ({ ok: true, out: "arm64" });
  const podmanDown = (): TryResult => ({ ok: false, out: "Error: Cannot connect to Podman. Please verify your connection" });

  it("退出码 0 不算，也不去查 podman", () => {
    let called = false;
    expect(isGateInfraFailure(0, "", () => ((called = true), podmanDown()))).toBeNull();
    expect(called).toBe(false);
  });
  it("退出码 125 / 255 算基础设施故障", () => {
    expect(isGateInfraFailure(125, "", podmanUp)).toContain("125");
    expect(isGateInfraFailure(255, "", podmanUp)).toContain("255");
  });
  it("137 且 podman 连不上：基础设施故障，原因是 podman 的报错", () => {
    expect(isGateInfraFailure(137, "", podmanDown)).toBe("Cannot connect to Podman. Please verify your connection");
  });
  it("137 但 podman 正常：当作门槛真失败（多半 OOM）", () => {
    expect(isGateInfraFailure(137, "", podmanUp)).toBeNull();
  });
  it("普通失败（退出码 1、podman 正常）不算", () => {
    expect(isGateInfraFailure(1, "FAIL test/a.test.ts", podmanUp)).toBeNull();
  });
  it("stderr 命中连接类错误：取那一行", () => {
    const stderr = "\nError: ssh: handshake failed: read tcp 127.0.0.1:1->127.0.0.1:2: read: connection reset by peer\n";
    expect(isGateInfraFailure(1, stderr, podmanUp)).toBe("ssh: handshake failed: read tcp 127.0.0.1:1->127.0.0.1:2: read: connection reset by peer");
  });
  it("GateInfraError 的消息带固定前缀", () => {
    const e = new GateInfraError("Cannot connect to Podman");
    expect(e.message).toBe("gate infra: Cannot connect to Podman");
    expect(e).toBeInstanceOf(Error);
  });
  it("podmanBacked=false（自定义 sandbox，门槛不经 podman）：退出码 1 / 125 / 255 / 137、stderr 连接行、podman ENOENT 都不算，且一次不探测 podman（#569）", () => {
    let called = false;
    const run = (): TryResult => ((called = true), { ok: false, out: "spawnSync podman ENOENT" });
    const stderr = "Error: ssh: handshake failed: read tcp 127.0.0.1:1->127.0.0.1:2: read: connection reset by peer\n";
    for (const exitCode of [1, 125, 255, 137]) {
      expect(isGateInfraFailure(exitCode, stderr, run, false)).toBeNull();
    }
    expect(called).toBe(false);
  });
  it("podmanBacked 显式传 true 与不传结果一致", () => {
    expect(isGateInfraFailure(125, "", podmanUp, true)).toContain("125");
    expect(isGateInfraFailure(137, "", podmanDown, true)).toBe("Cannot connect to Podman. Please verify your connection");
    expect(isGateInfraFailure(137, "", podmanUp, true)).toBeNull();
  });
});

describe("waitForPodman", () => {
  it("第 2 次探测连上：返回 true，中间让出一次", async () => {
    let n = 0;
    const sleeps: number[] = [];
    const run = (): TryResult => (++n >= 2 ? { ok: true, out: "arm64" } : { ok: false, out: "Cannot connect to Podman" });
    expect(await waitForPodman(run, async (ms) => void sleeps.push(ms), 60_000, 15_000)).toBe(true);
    expect(n).toBe(2);
    expect(sleeps).toEqual([15_000]);
  });
  it("等满预算还连不上：返回 false", async () => {
    const sleeps: number[] = [];
    expect(await waitForPodman(() => ({ ok: false, out: "down" }), async (ms) => void sleeps.push(ms), 30_000, 15_000)).toBe(false);
    expect(sleeps).toEqual([15_000, 15_000]);
  });
});

describe("临时错误重跑（#176）", () => {
  it("沙箱初始化时 git 读配置失败（fatal: unknown error occurred …，退出码 128）：等 60 秒整步重跑，打 ⚠ 不打 stuck", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const sleeps: number[] = [];
    const out = await retryTransient(
      "#176",
      async () => {
        if (++calls === 1) throw new Error('Command failed (exit 128): git config --global user.name "x"\nfatal: unknown error occurred while reading the configuration files');
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([60_000]);
    // 匹配的是 String(e) 整段文本；⚠ 行只显示第一行。 / What's matched is the whole String(e) text; the ⚠ line only shows the first line.
    expect(warn.mock.calls.flat().join("\n")).toContain("撞上临时错误");
    expect(warn.mock.calls.flat().join("\n")).toContain("Command failed (exit 128): git config --global user.name");
    warn.mockRestore();
  });

  it("其他退出码 128 的 git 错误（not a git repository）不算临时错误：原样抛出，不等待", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const e = new Error("Command failed (exit 128): git rev-parse --abbrev-ref HEAD\nfatal: not a git repository (or any of the parent directories): .git");
    await expect(
      retryTransient(
        "#176",
        async () => {
          calls++;
          throw e;
        },
        { sleep: async (ms) => void sleeps.push(ms) },
      ),
    ).rejects.toBe(e);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("GitHub API 读超时（HTTP 504）：等 60 秒整步重跑，onRetry 回调一次、序号 1（#294 调度轮）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const sleeps: number[] = [];
    const retries: { n: number; message: string }[] = [];
    const out = await retryTransient(
      "#294",
      async () => {
        if (++calls === 1) throw new Error("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)");
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms), onRetry: (n, e) => retries.push({ n, message: String((e as Error).message) }) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([60_000]);
    expect(retries).toEqual([{ n: 1, message: "HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)" }]);
    warn.mockRestore();
  });

  it("prep 撞上 podman 断连报镜像不在（#471）：podman 连着且镜像在本地，等探测后重跑成功，onRetry 回调一次", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const sleeps: number[] = [];
    const retries: number[] = [];
    const out = await retryTransient(
      "prep #471",
      async () => {
        if (++calls === 1) throw new Error("Image 'sandcastle:sandcastle-acceptance' not found locally");
        return "done";
      },
      // 注入的 run 让 `podman info` 和 `podman image exists` 都 ok：连得上、镜像在。 / The injected run answers ok to both `podman info` and `podman image exists`: reachable, image present.
      { sleep: async (ms) => void sleeps.push(ms), run: () => ({ ok: true, out: "arm64" }), onRetry: (n) => void retries.push(n) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    // podman 连着：不等 TRANSIENT_RETRY_WAITS_MS，只做一次同步探测。 / Podman is reachable: no TRANSIENT_RETRY_WAITS_MS wait, just one synchronous probe.
    expect(sleeps).toEqual([]);
    expect(retries).toEqual([1]);
    warn.mockRestore();
  });

  it("会话记录收集失败（podman cp failed，#471）：算 podman 类临时错误，等 podman 连上后重跑成功，不直接抛出", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const out = await retryTransient(
      "gate #471",
      async () => {
        if (++calls === 1) throw new Error("SessionCaptureError: Session capture failed: podman cp failed: lsetxattr …: unsupported file");
        return "done";
      },
      { sleep: async () => {}, run: () => ({ ok: true, out: "arm64" }) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    warn.mockRestore();
  });

  it("PODMAN_TRANSIENT 认会话记录收集失败（podman cp failed，#471）", () => {
    expect(PODMAN_TRANSIENT.test("SessionCaptureError: Session capture failed: podman cp failed: lsetxattr …: unsupported file")).toBe(true);
  });

  it("重试用完仍连不上（#471）：错误原样抛出，main 据此不写 prepTried（prepKeepsUntried 为真）", async () => {
    let calls = 0;
    const e = new Error("Cannot connect to Podman: ssh: handshake failed: EOF");
    const down = (): TryResult => ({ ok: false, out: "Cannot connect to Podman" });
    await expect(
      retryTransient("prep #471", async () => {
        calls++;
        throw e;
      }, { sleep: async () => {}, run: down }),
    ).rejects.toBe(e);
    expect(calls).toBe(4); // 第一次 + 3 次重跑（等 podman 都没等来）。 / The first call plus 3 reruns (podman never came back).
    expect(prepKeepsUntried(e, down)).toBe(true);
  });

  // #1221：起沙箱时其他 worktree 被删掉（竞态），podman run 报 statfs …/.git/worktrees/…: no such file or directory——
  // 上游 protectGitMounts 把兄弟 worktree 逐个挂进容器，挂载源在 podman run 前被删掉就失败；重跑会重新列 worktree，
  // 算临时错误整步重跑，不进 PODMAN_TRANSIENT（不是 podman 断连，#863 的约束同款）。
  // #1221: another worktree was deleted while the sandbox was created (the race) and podman run reports
  // "statfs …/.git/worktrees/…: no such file or directory". The upstream protectGitMounts mounts sibling worktrees one by
  // one and fails when a mount source vanishes before podman run; a rerun lists worktrees again, so this is transient and
  // reruns the whole step, never PODMAN_TRANSIENT (not a podman disconnect, the same constraint as #863).
  it("起沙箱时其他 worktree 被删掉，podman run 报 statfs …/.git/worktrees/…: no such file or directory：等 60 秒整步重跑，不等 podman（#1221）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const sleeps: number[] = [];
    const out = await retryTransient(
      "#1221",
      async () => {
        if (++calls === 1)
          throw new Error("podman run failed: Command failed: podman run --rm --name sandcastle-1221 -v /repo:/repo:z alpine git status\nError: statfs /repo/.git/worktrees/sandcastle-issue-3055/config.worktree: no such file or directory");
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([60_000]);
    expect(warn.mock.calls.flat().join("\n")).toContain("撞上临时错误");
    expect(warn.mock.calls.flat().join("\n")).not.toContain("等 podman 连上");
    warn.mockRestore();
  });

  it("同款报错的 commondir 变体（包了 (FiberFailure) 前缀）也算临时错误（#1221）", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const out = await retryTransient(
      "#1221",
      async () => {
        if (++calls === 1)
          throw new Error("(FiberFailure) podman run failed: Command failed: podman run --rm --name sandcastle-1221 alpine git status\nError: statfs /repo/.git/worktrees/agent-ab12ef34/commondir: no such file or directory");
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([60_000]);
  });

  it("其他 podman run 挂载错误（statfs 权限被拒、statfs 路径不在 .git/worktrees/ 下、只有命令行带 .git/worktrees/ 路径、镜像拉取被拒）不算临时错误：原样抛出（#1221）", async () => {
    const texts = [
      "podman run failed: Command failed: podman run --rm --name sandcastle-1221 alpine git status\nError: statfs /repo/.git/worktrees/sandcastle-issue-3055/config.worktree: permission denied",
      "podman run failed: Command failed: podman run --rm --name sandcastle-1221 alpine git status\nError: statfs /repo/.git/config: no such file or directory",
      "podman run failed: Command failed: podman run --rm -v /repo/.git/worktrees/agent-ab12ef34/commondir:/x:ro alpine git status\nError: container create failed",
      "podman run failed: Command failed: podman run --rm myimage:latest\nError: requested access to the resource is denied",
    ];
    for (const text of texts) {
      let calls = 0;
      const sleeps: number[] = [];
      const e = new Error(text);
      await expect(
        retryTransient(
          "#1221",
          async () => {
            calls++;
            throw e;
          },
          { sleep: async (ms) => void sleeps.push(ms) },
        ),
      ).rejects.toBe(e);
      expect(calls).toBe(1);
      expect(sleeps).toEqual([]);
    }
  });

  it("retryTransient 对 worktree 竞态错误按退避重跑，3 次用完抛出（#1221）", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const e = new Error("podman run failed: Command failed: podman run --rm --name sandcastle-1221 alpine git status\nError: statfs /repo/.git/worktrees/agent-ab12ef34/commondir: no such file or directory");
    const err = await retryTransient("#1221", async () => {
      calls++;
      throw e;
    }, { sleep: async (ms) => void sleeps.push(ms) }).catch((x: unknown) => x);
    expect(calls).toBe(4);
    expect(sleeps).toEqual([60_000, 300_000, 900_000]);
    expect(err).toBe(e);
  });

  // #1232：网络错误也按临时错误整步重跑。ECONNRESET / ETIMEDOUT 本就在 TRANSIENT 拼的 REMOTE_TRANSIENT 里；
  // undici 抛的 TypeError: fetch failed 的 message 只有这一句（真正的码在 cause 里，retryTransient / classifyFailure
  // 拿不到），所以 lifecycle 这一侧把 fetch failed 拼进 TRANSIENT，shell.ts 的 REMOTE_TRANSIENT 不动（那边的正则
  // 还用于 git 远端重试）。
  // #1232: network errors rerun as transient too. ECONNRESET / ETIMEDOUT are already inside REMOTE_TRANSIENT, which
  // TRANSIENT assembles; undici's TypeError: fetch failed carries nothing but that sentence in its message (the real
  // code sits in the cause, out of retryTransient / classifyFailure's reach), so lifecycle adds fetch failed to
  // TRANSIENT while shell.ts's REMOTE_TRANSIENT stays (its regex still serves git remote retries).
  it("网络错误 ECONNRESET（stderr 带码）：等 60 秒整步重跑，onRetry 回调一次、序号 1（#1232）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const sleeps: number[] = [];
    const retries: number[] = [];
    const out = await retryTransient(
      "#1232",
      async () => {
        if (++calls === 1) throw Object.assign(new Error("request to https://api.github.com/graphql failed"), { stderr: "Error: ECONNRESET" });
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms), onRetry: (n) => void retries.push(n) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([60_000]);
    expect(retries).toEqual([1]);
    warn.mockRestore();
  });

  it("网络错误 ETIMEDOUT（message 带码）：等 60 秒整步重跑，原样抛出的重试耗尽路径不变（#1232）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const sleeps: number[] = [];
    const out = await retryTransient(
      "#1232",
      async () => {
        if (++calls === 1) throw new Error("connect ETIMEDOUT 10.0.0.8:443");
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([60_000]);
    warn.mockRestore();
  });

  it("网络错误 undici 的 TypeError: fetch failed（码在 cause 里、外面拿不到）：等 60 秒整步重跑（#1232）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const sleeps: number[] = [];
    const retries: number[] = [];
    const out = await retryTransient(
      "#1232",
      async () => {
        if (++calls === 1) throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms), onRetry: (n) => void retries.push(n) },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([60_000]);
    expect(retries).toEqual([1]);
    warn.mockRestore();
  });

  it("TRANSIENT 认 TypeError: fetch failed；REMOTE_TRANSIENT 仍不认（git 远端那一侧不加，#1232）", () => {
    expect(TRANSIENT.test("TypeError: fetch failed")).toBe(true);
    expect(REMOTE_TRANSIENT.test("TypeError: fetch failed")).toBe(false);
  });
});

describe("prepKeepsUntried（#471）", () => {
  it("podman 连不上时报镜像不在：临时错误，不写 prepTried", () => {
    expect(prepKeepsUntried(new Error("Image 'sandcastle:sandcastle-acceptance' not found locally"), () => ({ ok: false, out: "Cannot connect to Podman" }))).toBe(true);
  });
  it("podman 连得上、镜像也确实不在：真缺镜像，按普通失败写 prepTried", () => {
    const upWithoutImage = (_cmd: string, args: string[]): TryResult => (args[0] === "info" ? { ok: true, out: "arm64" } : { ok: false, out: "" });
    expect(prepKeepsUntried(new Error("Image 'sandcastle:sandcastle-acceptance' not found locally"), upWithoutImage)).toBe(false);
  });
  it("GitHub API 读超时（HTTP 504）：临时错误，不写 prepTried", () => {
    expect(prepKeepsUntried(new Error("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)"), () => ({ ok: true, out: "arm64" }))).toBe(true);
  });
  it("普通错误：按普通失败写 prepTried", () => {
    expect(prepKeepsUntried(new Error("boom"), () => ({ ok: true, out: "arm64" }))).toBe(false);
  });
});

describe("时长超限不重跑（S03，#206）", () => {
  it("RunTimeout 即使消息像临时错误也原样抛出，不等待", async () => {
    const sleeps: number[] = [];
    const e = Object.assign(new Error("stage gate-1 timed out"), { name: "RunTimeout" });
    await expect(retryTransient("#206", async () => { throw e; }, { sleep: async (ms) => void sleeps.push(ms) })).rejects.toBe(e);
    expect(sleeps).toEqual([]);
  });
});

describe("resourceLimitLine（S09c-1，#289）", () => {
  it("内存 / PID 超限行（runPolicy.resources.）：取第一条，保留 [sandpipe] 前缀", () => {
    const stderr = "FAIL test/a.test.ts\n[sandpipe] 资源超限：内存超过上限 512 MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）\n[sandpipe] 资源超限：进程数到了上限 100，新进程起不来（runPolicy.resources.pids）\n";
    expect(resourceLimitLine(stderr)).toBe("[sandpipe] 资源超限：内存超过上限 512 MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）");
  });
  it("单条命令时长行（runPolicy.timeouts.，退出码 124 的 stderr）也认", () => {
    const stderr = "\n[sandpipe] 命令超过 60 秒（runPolicy.timeouts.commandS），已终止它的进程组（3 个进程）\n";
    expect(resourceLimitLine(stderr)).toBe("[sandpipe] 命令超过 60 秒（runPolicy.timeouts.commandS），已终止它的进程组（3 个进程）");
  });
  it("没有 [sandpipe] 前缀的 runPolicy 字样不算；空 stderr 返回 null", () => {
    expect(resourceLimitLine("内存超过上限 512 MiB（runPolicy.resources.memoryMb）")).toBeNull();
    expect(resourceLimitLine("[sandpipe] 别的说明行")).toBeNull();
    expect(resourceLimitLine("")).toBeNull();
  });
  it("英文文案：describeLimitHit / describeTimeout 的英文行也认", () => {
    expect(resourceLimitLine("Error: the gate failed\n[sandpipe] resource limit hit: memory exceeded its 512 MiB limit and a process was OOM-killed (runPolicy.resources.memoryMb)\n"))
      .toBe("[sandpipe] resource limit hit: memory exceeded its 512 MiB limit and a process was OOM-killed (runPolicy.resources.memoryMb)");
    expect(resourceLimitLine("[sandpipe] command ran past 60s (runPolicy.timeouts.commandS); its process group was killed (3 processes)"))
      .toBe("[sandpipe] command ran past 60s (runPolicy.timeouts.commandS); its process group was killed (3 processes)");
  });
});

describe("main 兜底完整测试撞上限按失败处理（S09c-1，#289）", () => {
  const line = "[sandpipe] 资源超限：内存超过上限 512 MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）";
  it("ResourceLimitError 转成非 0 的门槛结果，stdout / stderr 都带超限行", () => {
    const r = fallbackGateResult(new ResourceLimitError(line));
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toContain(line);
    expect(r.stderr).toContain(line);
  });
  it("其他错误照旧抛出（没跑成，下一次再试）", () => {
    const e = new Error("podman 连不上");
    expect(() => fallbackGateResult(e)).toThrow(e);
    expect(() => fallbackGateResult("boom")).toThrow();
  });
});

describe("资源超限和取消 / 阻断不自动重试（S09c-1，#289）", () => {
  it("ResourceLimitError 原样抛出：不等待、不回调 onRetry", async () => {
    const e = new ResourceLimitError("[sandpipe] 资源超限：内存超过上限 512 MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）");
    expect(e.name).toBe("ResourceLimitError");
    const sleeps: number[] = [];
    const retries: number[] = [];
    await expect(retryTransient("#289", async () => { throw e; }, { sleep: async (ms) => void sleeps.push(ms), onRetry: (n) => retries.push(n) })).rejects.toBe(e);
    expect(sleeps).toEqual([]);
    expect(retries).toEqual([]);
  });
  it("错误文本带人工取消痕迹（SIGTERM / operation was aborted）：即使同时像临时错误也直接抛出", async () => {
    const sleeps: number[] = [];
    const retries: number[] = [];
    const deps = { sleep: async (ms: number) => void sleeps.push(ms), onRetry: (n: number) => retries.push(n) };
    // 文本同时带 podman 断连（TRANSIENT 认得）和取消痕迹：防御在前，不进等待也不进 onRetry。
    // The text carries both a podman disconnect (TRANSIENT matches) and a cancel mark: the defense comes first — no waiting, no onRetry.
    const sig = new Error("Cannot connect to Podman. Please verify your connection\npodman exec failed: The operation was aborted");
    const abort = new Error("Cannot connect to Podman\nError: AbortError: The operation was aborted due to timeout");
    const term = new Error("ssh: handshake failed\nError: child process killed by SIGTERM");
    await expect(retryTransient("#289", async () => { throw sig; }, deps)).rejects.toBe(sig);
    await expect(retryTransient("#289", async () => { throw abort; }, deps)).rejects.toBe(abort);
    await expect(retryTransient("#289", async () => { throw term; }, deps)).rejects.toBe(term);
    expect(sleeps).toEqual([]);
    expect(retries).toEqual([]);
  });
  it("错误文本带 enforce 阻断文案（中英）：即使同时像临时错误也直接抛出", async () => {
    const sleeps: number[] = [];
    const retries: number[] = [];
    const deps = { sleep: async (ms: number) => void sleeps.push(ms), onRetry: (n: number) => retries.push(n) };
    const zh = new Error("Cannot connect to Podman\nrunPolicy 为 enforce：未验证的自定义沙箱不允许启动");
    const en = new Error("Cannot connect to Podman\nrunPolicy is enforce: an unverified custom sandbox isn't allowed to start");
    await expect(retryTransient("#289", async () => { throw zh; }, deps)).rejects.toBe(zh);
    await expect(retryTransient("#289", async () => { throw en; }, deps)).rejects.toBe(en);
    expect(sleeps).toEqual([]);
    expect(retries).toEqual([]);
  });
  it("不带这些痕迹的临时错误照旧等待重跑（防御只挡命中的文本）", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const out = await retryTransient(
      "#289",
      async () => {
        if (++calls === 1) throw new Error("fatal: unknown error occurred while reading the configuration files");
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(out).toBe("done");
    expect(sleeps).toEqual([60_000]);
  });
});

describe("重试记录回调（S09b，#274）", () => {
  it("onRetry 每次真正等待并重跑时回调一次，序号从 1 起（S09b 的 transient 事件序号）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const retries: { n: number; message: string }[] = [];
    const out = await retryTransient(
      "#274",
      async () => {
        if (++calls <= 2) throw new Error("fatal: unknown error occurred while reading the configuration files");
        return "done";
      },
      {
        sleep: async () => {},
        onRetry: (n, e) => retries.push({ n, message: String((e as Error).message) }),
      },
    );
    expect(out).toBe("done");
    expect(calls).toBe(3);
    expect(retries.map((r) => r.n)).toEqual([1, 2]);
    // 回调拿到的错误文本带着触发重试的那一行。 / The error the callback sees carries the line that triggered the retry.
    expect(retries.every((r) => r.message.includes("configuration files"))).toBe(true);
    warn.mockRestore();
  });

  it("认证失效和 RunTimeout 直接抛出：不等待、不回调 onRetry", async () => {
    const auth = new AgentAuthError("invalid API key · Please run /login");
    const timeout = Object.assign(new Error("stage gate-1 timed out"), { name: "RunTimeout" });
    const retries: number[] = [];
    const deps = { sleep: async () => {}, onRetry: (n: number) => retries.push(n) };
    await expect(retryTransient("#274", async () => { throw auth; }, deps)).rejects.toBe(auth);
    await expect(retryTransient("#274", async () => { throw timeout; }, deps)).rejects.toBe(timeout);
    expect(retries).toEqual([]);
  });

  // #957：exec 断连错误走普通退避重跑（TRANSIENT 认前缀），3 次用完把原错误抛出去——不会无限重跑。
  // #957: an exec-disconnect error goes through the ordinary backoff rerun (TRANSIENT knows the prefix), and the original
  // error is thrown once the 3 attempts run out — no endless rerun.
  it("retryTransient 对 exec 断连错误按退避重跑，3 次用完抛出（#957）", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const e = new ExecDisconnectError("Error: claude-code exited with code 137:");
    const err = await retryTransient("#957", async () => {
      calls++;
      throw e;
    }, { sleep: async (ms) => void sleeps.push(ms) }).catch((x: unknown) => x);
    expect(calls).toBe(4);
    expect(sleeps).toEqual([60_000, 300_000, 900_000]);
    expect(err).toBe(e);
  });

  it("不传 onRetry 行为不变：照常等待并重跑", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const out = await retryTransient(
      "#274",
      async () => {
        if (++calls === 1) throw new Error("fatal: unknown error occurred while reading the configuration files");
        return "done";
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(out).toBe("done");
    expect(sleeps).toEqual([60_000]);
  });
});

describe("worktreeRaceLine（#1221）", () => {
  const statfs = "Error: statfs /repo/.git/worktrees/sandcastle-issue-3055/config.worktree: no such file or directory";
  const command = "podman run failed: Command failed: podman run --rm -v /repo/.git/worktrees/agent-ab12ef34/commondir:/x:ro alpine git status";

  afterEach(resetSecretsForTest);

  it("取报错里 statfs 那一行：message、stderr、String(e) 三处任一都能取到；stderr 不是字符串时当空串", () => {
    expect(worktreeRaceLine(new Error(`${command}\n${statfs}`))).toBe(statfs);
    expect(worktreeRaceLine(Object.assign(new Error("podman run failed: …"), { stderr: `${command}\n${statfs}` }))).toBe(statfs);
    expect(worktreeRaceLine(`${command}\n${statfs}`)).toBe(statfs);
    expect(worktreeRaceLine({ message: `${command}\n${statfs}`, stderr: 42 })).toBe(statfs);
  });

  it("返回值先过脱敏再截到 500 字", () => {
    registerSecret("sk-test-FAKE-0123456789");
    expect(worktreeRaceLine(new Error(`podman run failed: Command failed: podman run --rm --name sandcastle-1221 alpine git status\nError: statfs /repo/.git/worktrees/sk-test-FAKE-0123456789/config.worktree: no such file or directory`))).toBe("Error: statfs /repo/.git/worktrees/***/config.worktree: no such file or directory");
    const long = worktreeRaceLine(new Error(`podman run failed: Command failed: podman run --rm --name sandcastle-1221 alpine git status\nError: statfs /repo/.git/worktrees/${"x".repeat(600)}/config.worktree: no such file or directory`));
    expect(long?.length).toBe(500);
    expect(long?.startsWith("Error: statfs")).toBe(true);
  });

  it("没有 podman run failed 加 statfs 的形状就返回 null：裸 statfs 行、其他 statfs 错误、只有命令行带路径、畸形输入（undefined、message 里没有形状）", () => {
    expect(worktreeRaceLine(new Error("Error: statfs /repo/.git/worktrees/x/config.worktree: no such file or directory"))).toBe(null);
    expect(worktreeRaceLine(new Error("podman run failed: Command failed: podman run --rm --name sandcastle-1221 alpine git status\nError: statfs /repo/.git/config: no such file or directory"))).toBe(null);
    expect(worktreeRaceLine(new Error("podman run failed: Command failed: podman run --rm -v /repo/.git/worktrees/agent-ab12ef34/commondir:/x:ro alpine git status\nError: container create failed"))).toBe(null);
    expect(worktreeRaceLine(undefined)).toBe(null);
    expect(worktreeRaceLine({ message: "podman run failed: …", stderr: 42 })).toBe(null);
  });
});

describe("会话认证失效（#62 之三）", () => {
  it("AgentAuthError 的消息带固定前缀；agentAuthReason 取出那一行，包了一层 (FiberFailure) 的也认，别的报错返回 null", () => {
    const e = new AgentAuthError("invalid API key · Please run /login");
    expect(e.message).toBe(`${AGENT_AUTH_PREFIX} invalid API key · Please run /login`);
    expect(e.name).toBe("AgentAuthError");
    expect(AGENT_AUTH_PREFIX).toBe("agent auth:");
    expect(agentAuthReason(e)).toBe("invalid API key · Please run /login");
    // Effect 会把错误包成 (FiberFailure)：前缀在整段文本里，indexOf 认得到，不能靠 instanceof。
    // Effect wraps errors as (FiberFailure): the prefix sits inside the whole text, so indexOf finds it; instanceof can't be relied on.
    expect(agentAuthReason(new Error("(FiberFailure) Error: agent auth: OAuth token has expired\n    at x"))).toBe("OAuth token has expired");
    expect(agentAuthReason(new GateEnvError("connect ECONNREFUSED 127.0.0.1:5432"))).toBeNull();
    expect(agentAuthReason(new Error("boom"))).toBeNull();
    expect(agentAuthReason(undefined)).toBeNull();
  });

  it("太长的原因截到 200 个字符", () => {
    expect(agentAuthReason(new AgentAuthError("x".repeat(300)))?.length).toBe(200);
  });

  // #957：exec 断连错误的 message 带固定前缀、只留首行并截到 200 个字符；EXEC_DISCONNECT 认退出码 125 / 137 和
  // no exec session，但不认光秃秃的退出码数字或别的退出码。
  // #957: an exec-disconnect error's message carries the fixed prefix, keeps only the first line sliced to 200
  // characters; EXEC_DISCONNECT matches exit codes 125 / 137 and "no exec session", but neither a bare exit-code number
  // nor a different code.
  it("ExecDisconnectError 的消息带固定前缀、只留首行并截到 200 个字符；EXEC_DISCONNECT 认 125 / 137 / no exec session（#957）", () => {
    const e = new ExecDisconnectError("Error: claude-code exited with code 137:\nmore stderr lines\nand more", { cause: new Error("root") });
    expect(e.message).toBe(`${EXEC_DISCONNECT_PREFIX} Error: claude-code exited with code 137:`);
    expect(e.name).toBe("ExecDisconnectError");
    expect((e as { cause?: unknown }).cause).toEqual(new Error("root"));
    expect(new ExecDisconnectError("x".repeat(300)).message).toBe(`${EXEC_DISCONNECT_PREFIX} ${"x".repeat(200)}`);
    expect(EXEC_DISCONNECT_PREFIX).toBe("exec disconnected:");
    expect(EXEC_DISCONNECT.test("claude-code exited with code 137:")).toBe(true);
    expect(EXEC_DISCONNECT.test("exited with code 125: detail")).toBe(true);
    expect(EXEC_DISCONNECT.test("Error: no exec session with ID abc found: no such exec session")).toBe(true);
    expect(EXEC_DISCONNECT.test("container exited 137")).toBe(false);
    expect(EXEC_DISCONNECT.test("exited with code 1370")).toBe(false);
    expect(EXEC_DISCONNECT.test("exited with code 1")).toBe(false);
  });

  it("authRecovered：指纹变了就算恢复；没变要等满 maxWaitMs（默认 30 分钟）", () => {
    const down = { fingerprint: "aaa", since: 1_000 };
    expect(authRecovered(down, "bbb", 1_000)).toBe(true);
    expect(authRecovered(down, "aaa", 1_000 + 30 * 60_000)).toBe(true);
    expect(authRecovered(down, "aaa", 1_000 + 30 * 60_000 - 1)).toBe(false);
    expect(authRecovered(down, "aaa", 1_000 + 60_000, 60_000)).toBe(true);
    expect(authRecovered(down, "aaa", 1_000 + 60_000 - 1, 60_000)).toBe(false);
  });

  it("untilAuthRecovered：凭据换过就重跑成功，并调 onUp", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let fp = "aaa";
    let calls = 0;
    const downs: string[] = [];
    let ups = 0;
    const sleeps: number[] = [];
    const out = await untilAuthRecovered(
      "#7",
      async () => {
        if (++calls === 1) throw new AgentAuthError("OAuth token has expired");
        return 42;
      },
      {
        fingerprint: () => fp,
        onDown: (reason) => downs.push(reason),
        onUp: () => ups++,
        sleep: async (ms) => {
          sleeps.push(ms);
          fp = "bbb"; // 睡的这一会儿里有人换了凭据 / the credentials get swapped while it sleeps
        },
        now: () => 1_000,
      },
    );
    expect(out).toBe(42);
    expect(calls).toBe(2);
    expect(downs).toEqual(["OAuth token has expired"]);
    expect(ups).toBe(1);
    expect(sleeps).toEqual([60_000]);
    expect(log.mock.calls.flat().join("\n")).toContain("凭据已换过");
    log.mockRestore();
  });

  it("untilAuthRecovered：指纹不变，等满 maxWaitMs 才重跑", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let now = 1_000_000;
    let calls = 0;
    const sleeps: number[] = [];
    const out = await untilAuthRecovered(
      "#7",
      async () => {
        if (++calls === 1) throw new AgentAuthError("invalid API key");
        return "done";
      },
      {
        fingerprint: () => "same",
        onDown: () => {},
        onUp: () => {},
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        now: () => now,
        maxWaitMs: 180_000,
      },
    );
    expect(out).toBe("done");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([60_000, 60_000, 60_000]);
    expect(log.mock.calls.flat().join("\n")).toContain("等满 30 分钟");
    log.mockRestore();
  });

  it("untilAuthRecovered：其他错误照抛，不调 onDown", async () => {
    let downs = 0;
    await expect(
      untilAuthRecovered(
        "#7",
        async () => {
          throw new Error("container exited 137");
        },
        { fingerprint: () => "x", onDown: () => downs++, onUp: () => {} },
      ),
    ).rejects.toThrow("container exited 137");
    expect(downs).toBe(0);
  });

  // 上限（#142 打回后定的）：误判的认证失效每 30 分钟重跑一次会让整条运行卡死，
  // 凭据一直没换时同一个议题最多撞 3 次（含第一次），到上限按普通失败抛出去（打 stuck）。
  // The cap (decided after #142's review): a misdetected auth failure rerunning every 30 minutes would hang the
  // whole run, so with the credentials never replaced a ticket hits at most 3 times (the first included); at the
  // cap the error is rethrown as an ordinary failure (marked stuck).
  it("untilAuthRecovered：指纹一直不变，撞满 3 次（含第一次）后不再等：调 onCap、把错误抛出去", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let now = 1_000_000;
    let calls = 0;
    const downs: string[] = [];
    let caps = 0;
    const sleeps: number[] = [];
    const err = await untilAuthRecovered(
      "#7",
      async () => {
        calls++;
        throw new AgentAuthError("invalid API key");
      },
      {
        fingerprint: () => "same",
        onDown: (reason) => downs.push(reason),
        onUp: () => {
          throw new Error("onUp must not be called");
        },
        onCap: () => caps++,
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        now: () => now,
        maxWaitMs: 60_000,
      },
    ).catch((e: unknown) => e);
    expect(calls).toBe(3);
    expect((err as Error).name).toBe("AgentAuthError");
    expect(downs).toEqual(["invalid API key", "invalid API key"]);
    expect(caps).toBe(1);
    // 头两次各等一个 maxWaitMs，第三次不再等 / the first two hits each wait one maxWaitMs, the third doesn't wait
    expect(sleeps).toEqual([60_000, 60_000]);
    log.mockRestore();
  });

  it("untilAuthRecovered：凭据换过后计数重新数，同样的次数不会到上限", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let fp = "aaa";
    let now = 0;
    let calls = 0;
    const downs: string[] = [];
    let caps = 0;
    const out = await untilAuthRecovered(
      "#7",
      async () => {
        calls++;
        if (calls <= 3) throw new AgentAuthError("OAuth token has expired");
        return "ok";
      },
      {
        fingerprint: () => fp,
        onDown: (reason) => downs.push(reason),
        onUp: () => {},
        onCap: () => caps++,
        sleep: async (ms) => {
          now += ms;
          if (calls === 1) fp = "bbb"; // 每次等待里都有人换凭据 / the credentials get swapped during each wait
          else if (calls === 2) fp = "ccc";
        },
        now: () => now,
        maxWaitMs: 60_000,
      },
    );
    expect(out).toBe("ok");
    expect(calls).toBe(4);
    expect(downs.length).toBe(3);
    expect(caps).toBe(0);
    log.mockRestore();
  });

  it("nextAuthHits：指纹不变连续撞 3 次到上限（build 和 prep 共用）", () => {
    expect(AUTH_MAX_HITS).toBe(3);
    const h1 = nextAuthHits(undefined, "fp-a");
    expect(h1).toEqual({ count: 1, fingerprint: "fp-a" });
    expect(authHitCapped(h1)).toBe(false);
    const h2 = nextAuthHits(h1, "fp-a");
    expect(h2.count).toBe(2);
    expect(authHitCapped(h2)).toBe(false);
    const h3 = nextAuthHits(h2, "fp-a");
    expect(h3.count).toBe(3);
    expect(authHitCapped(h3)).toBe(true);
  });

  it("nextAuthHits：指纹变了计数从 1 重新数", () => {
    const h2 = nextAuthHits(nextAuthHits(undefined, "fp-a"), "fp-a");
    const h = nextAuthHits(h2, "fp-b");
    expect(h).toEqual({ count: 1, fingerprint: "fp-b" });
    expect(authHitCapped(nextAuthHits(h, "fp-b"))).toBe(false);
    expect(authHitCapped(h2, 2)).toBe(true);
  });
});

describe("镜像不存在的报错", () => {
  it("取出镜像名；别的报错返回 null", () => {
    expect(missingImage("Error: Image 'sandcastle:app' not found locally. Build it first with 'podman build -t sandcastle:app .'")).toBe("sandcastle:app");
    expect(missingImage("podman rm failed: x")).toBeNull();
  });
  it("imageExists 用 podman image exists 复查", () => {
    const calls: string[][] = [];
    expect(imageExists("sandcastle:app", (_c, args) => (calls.push(args), { ok: true, out: "" }))).toBe(true);
    expect(calls[0]).toEqual(["image", "exists", "sandcastle:app"]);
    expect(imageExists("sandcastle:app", () => ({ ok: false, out: "" }))).toBe(false);
  });
});

describe("镜像构建参数", () => {
  it("containerfileHash 是文件字节的 sha256 十六进制；内容变了哈希也变", () => {
    const file = join(dir, "Containerfile");
    writeFileSync(file, "abc");
    // sha256("abc")
    expect(containerfileHash(file)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    writeFileSync(file, "abd");
    expect(containerfileHash(file)).not.toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("buildImageArgs：-t 镜像、--label 带内容哈希、-f Containerfile、上下文目录是它所在目录", () => {
    const file = join(dir, "app", ".sandcastle", "Containerfile");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "FROM node:22\n");
    expect(buildImageArgs("sandcastle:app", file)).toEqual([
      "build",
      "-t",
      "sandcastle:app",
      "--label",
      `${IMAGE_LABEL}=${containerfileHash(file)}`,
      "-f",
      file,
      dirname(file),
    ]);
    expect(IMAGE_LABEL).toBe("sandpipe.containerfile");
  });
});

describe("镜像过期判断", () => {
  /** 建一个 Containerfile 并返回它和内容哈希。 */
  const containerfile = (name: string, content = "FROM node:22\n") => {
    const file = join(dir, "stale", name, ".sandcastle", "Containerfile");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return { file, hash: containerfileHash(file) };
  };
  /** image exists 成功、image inspect 返回 label 的假 run。 */
  const withLabel = (label: string) => (_cmd: string, args: string[]) => ({
    ok: true,
    out: args[1] === "inspect" ? label : "",
  });

  it("imageLabel 用 podman image inspect 读 label；失败、空串、<no value> 返回 undefined", () => {
    const calls: string[][] = [];
    const inspect = (_cmd: string, args: string[]) => (calls.push(args), { ok: true, out: "  abc\n" });
    expect(imageLabel("sandcastle:app", inspect)).toBe("abc");
    expect(calls[0]).toEqual(["image", "inspect", "--format", `{{index .Labels "${IMAGE_LABEL}"}}`, "sandcastle:app"]);
    expect(imageLabel("sandcastle:app", () => ({ ok: false, out: "Error" }))).toBeUndefined();
    expect(imageLabel("sandcastle:app", () => ({ ok: true, out: "   " }))).toBeUndefined();
    // label 没打上时 Go 模板对缺 key 的 index 输出 <no value>
    expect(imageLabel("sandcastle:app", withLabel("<no value>"))).toBeUndefined();
  });

  it("imageStaleWarning：label 与当前 Containerfile 的哈希一致时 null", () => {
    const { file, hash } = containerfile("match");
    expect(imageStaleWarning("sandcastle:app", file, withLabel(hash))).toBeNull();
  });

  it("imageStaleWarning：label 对不上或缺失时报过期并提示 doctor --fix", () => {
    const { file } = containerfile("changed", "FROM node:22\nRUN x\n");
    const stale = imageStaleWarning("sandcastle:app", file, withLabel("0".repeat(64)));
    expect(stale).toContain("Containerfile 改过");
    expect(stale).toContain("sandcastle:app");
    expect(stale).toContain("sandpipe doctor --fix");
    expect(imageStaleWarning("sandcastle:app", file, withLabel(""))).toContain("镜像 sandcastle:app 过期");
  });

  it("imageStaleWarning：镜像不存在或没有 Containerfile 时 null", () => {
    const { file } = containerfile("absent");
    expect(imageStaleWarning("sandcastle:app", file, () => ({ ok: false, out: "" }))).toBeNull();
    expect(imageStaleWarning("sandcastle:app", undefined, withLabel("whatever"))).toBeNull();
  });

  it("imageStaleWarning（英文）：报过期并提示 doctor --fix", () => {
    setTermLanguage("en", {});
    const { file } = containerfile("en");
    const stale = imageStaleWarning("sandcastle:app", file, withLabel(""));
    expect(stale).toContain("The Containerfile changed");
    expect(stale).toContain("sandpipe doctor --fix");
  });

  it("findContainerfile：配置目录下的优先，其次项目的 .sandcastle/；都没有时 undefined", () => {
    const cwd = join(dir, "stale", "find");
    mkdirSync(join(cwd, ".sandcastle"), { recursive: true });
    expect(findContainerfile(cwd, join(cwd, ".sandcastle"))).toBeUndefined();
    writeFileSync(join(cwd, ".sandcastle/Containerfile"), "FROM node:22\n");
    expect(findContainerfile(cwd, join(cwd, ".sandcastle"))).toBe(join(cwd, ".sandcastle/Containerfile"));
    // 两个都有时配置目录（SANDCASTLE_PROJECT_DIR）里的赢
    const external = join(dir, "stale", "find-config");
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "Containerfile"), "FROM node:22\n");
    expect(findContainerfile(cwd, external)).toBe(join(external, "Containerfile"));
  });
});

describe("podmanProblem", () => {
  it("podman info 通过时返回 null", () => {
    expect(podmanProblem(() => ({ ok: true, out: "arm64" }))).toBeNull();
  });
  it("不通过时返回第一行原因", () => {
    const r = podmanProblem(() => ({ ok: false, out: "\nError: Cannot connect to Podman. Please verify your connection\nmore" }));
    expect(r).toBe("Cannot connect to Podman. Please verify your connection");
  });
});

describe("报错只取一行", () => {
  const fiber = {
    toString: () =>
      "(FiberFailure) AgentIdleTimeoutError: Agent idle for 20 seconds — no output received. Consider increasing the idle timeout with --idle-timeout.\n    at <anonymous> (/x/node_modules/@ai-hero/sandcastle/src/Orchestrator.ts:111:15)",
  };

  it("去掉 FiberFailure 前缀和堆栈", () => {
    expect(errorLine(fiber)).toBe("AgentIdleTimeoutError: Agent idle for 20 seconds — no output received. Consider increasing the idle timeout with --idle-timeout.");
    expect(errorLine(new Error("boom"))).toBe("Error: boom");
    expect(errorLine(Object.assign(new Error("x"), { stderr: "gh: not found\nusage" }))).toBe("gh: not found");
  });

  it("认出 agent 空闲超时；评论建议调 agentIdleTimeoutS，不提 --idle-timeout", () => {
    expect(isAgentIdleTimeout(fiber)).toBe(true);
    expect(isAgentIdleTimeout(new Error("boom"))).toBe(false);
    for (const lang of ["zh", "en"] as const) {
      const text = messages(lang).agentIdleTimeout(1200, "sandcastle:stuck");
      expect(text).toContain("agentIdleTimeoutS");
      expect(text).toContain("1200");
      expect(text).not.toContain("--idle-timeout");
    }
  });
});

describe("报错输出脱敏（#236）", () => {
  beforeEach(() => {
    resetSecretsForTest();
    registerSecret("sk-test-FAKE-0123456789");
  });
  afterEach(resetSecretsForTest);

  it("errorLine 的一行不含已登记的敏感值", () => {
    expect(errorLine(new Error("gh 失败 sk-test-FAKE-0123456789"))).toBe("Error: gh 失败 ***");
    expect(errorLine(Object.assign(new Error("x"), { stderr: "gh: sk-test-FAKE-0123456789 denied" }))).toBe("gh: *** denied");
  });

  it("logErrorDetail 的 what 和 detail（含堆栈）都不含原值", () => {
    const written: string[] = [];
    logErrorDetail(join(dir, "e.log"), "gate 失败 sk-test-FAKE-0123456789", new Error("boom sk-test-FAKE-0123456789"), (p, text) => written.push(text));
    expect(written).toHaveLength(1);
    expect(written[0]).not.toContain("sk-test-FAKE-0123456789");
    expect(written[0]).toContain("***");
  });
});

describe("interruptNotice", () => {
  it("列出做到一半和在等检查的议题，说明不用手动清理", () => {
    const zh = interruptNotice(["47"], ["43"]);
    expect(zh).toContain("#47");
    expect(zh).toContain("#43");
    expect(zh).toContain("不用手动清理");
    setTermLanguage("en", {});
    expect(interruptNotice([], [])).toContain("no ticket was in progress");
  });
});

describe("调度轮临时失败的跳过与退出（#293 之二）", () => {
  it("scheduleFailStep：0→{1,false}、1→{2,false}、2→{3,true}；SCHEDULE_FAIL_MAX 是 3；上限 1 时第一次即停", () => {
    expect(SCHEDULE_FAIL_MAX).toBe(3);
    expect(scheduleFailStep(0)).toEqual({ next: 1, stop: false });
    expect(scheduleFailStep(1)).toEqual({ next: 2, stop: false });
    expect(scheduleFailStep(2)).toEqual({ next: 3, stop: true });
    expect(scheduleFailStep(0, 1)).toEqual({ next: 1, stop: true });
  });

  it("持续 504：前两轮返回跳过、第 3 轮返回停止（连续调用模拟）", () => {
    let failures = 0;
    const stops: boolean[] = [];
    for (let pass = 0; pass < 3; pass++) {
      const step = scheduleFailStep(failures);
      stops.push(step.stop);
      failures = step.next;
    }
    expect(stops).toEqual([false, false, true]);
    expect(failures).toBe(3);
  });

  it("中间一轮成功：计数清零，之后仍要连续 3 轮失败才停止", () => {
    let failures = 0;
    failures = scheduleFailStep(failures).next;
    failures = scheduleFailStep(failures).next;
    expect(failures).toBe(2);
    failures = 0; // 成功的那一轮把计数清零（main.ts 在 try 成功后置 0）
    const stops: boolean[] = [];
    for (let pass = 0; pass < 3; pass++) {
      const step = scheduleFailStep(failures);
      stops.push(step.stop);
      failures = step.next;
    }
    expect(stops).toEqual([false, false, true]);
  });

  it("非临时错误直接抛出：TRANSIENT 认 HTTP 504、不认普通 git 报错", () => {
    expect(TRANSIENT.test("HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)")).toBe(true);
    expect(TRANSIENT.test("fatal: not a git repository")).toBe(false);
  });

  // #957：TRANSIENT 只认 exec 断连错误的前缀（会话路径包出来的），不认正则本身——门槛等会话之外的普通 125 / 137
  // 不进临时错误重跑（#863 的约束）。
  // #957: TRANSIENT only matches the exec-disconnect error's prefix (wrapped on the session path), not the regex itself —
  // an ordinary 125 / 137 outside sessions (gates etc.) doesn't enter the transient rerun (#863's constraint).
  it("TRANSIENT 认 exec 断连错误的前缀（#957）：包了 (FiberFailure) 的也认，裸的退出码文本不认", () => {
    expect(TRANSIENT.test("exec disconnected: Error: claude-code exited with code 137:")).toBe(true);
    expect(TRANSIENT.test("(FiberFailure) Error: exec disconnected: dispatch failed: no exec session with ID xyz found")).toBe(true);
    expect(TRANSIENT.test("claude-code exited with code 137: just a number")).toBe(false);
    expect(TRANSIENT.test("podman reported: no exec session with ID xyz found")).toBe(false);
  });

  // #1221：TRANSIENT 认 worktree 竞态的 statfs 报错（podman run failed 加 statfs 行）；裸的 statfs 行、命令行里的
  // .git/worktrees/ 路径不认。PODMAN_TRANSIENT 也不认——不是 podman 断连，别把 stuck 文案写成 podman 断连。
  // #1221: TRANSIENT matches the worktree race's statfs error ("podman run failed" plus the statfs line); a bare statfs
  // line or a .git/worktrees/ path in the command line doesn't match. Nor does PODMAN_TRANSIENT — not a podman
  // disconnect, so the stuck message mustn't be worded as one.
  it("TRANSIENT 认 worktree 竞态的 statfs 报错（#1221）：锚 podman run failed 加 statfs 行，不认裸行或命令行路径", () => {
    const text = "podman run failed: Command failed: podman run --rm -v /repo/.git/worktrees/agent-ab12ef34/commondir:/x:ro alpine git status\nError: statfs /repo/.git/worktrees/sandcastle-issue-3055/config.worktree: no such file or directory";
    expect(TRANSIENT.test(text)).toBe(true);
    expect(TRANSIENT.test("Error: statfs /repo/.git/worktrees/x/config.worktree: no such file or directory")).toBe(false);
    expect(TRANSIENT.test("podman run failed: Command failed: podman run --rm -v /repo/.git/worktrees/x/commondir:/x:ro alpine git status\nError: container create failed")).toBe(false);
    expect(PODMAN_TRANSIENT.test(text)).toBe(false);
  });
});

describe("空转停止与进度（一直运行模式，#154）", () => {
  it("idleStop：有限上限到数就停，Infinity 永不停", () => {
    expect(idleStop(12, 12)).toBe(true);
    expect(idleStop(11, 12)).toBe(false);
    expect(idleStop(1000, Infinity)).toBe(false);
  });

  it("idleProgress：有限上限带分母，Infinity 只给次数", () => {
    expect(idleProgress(3, 12)).toBe("空转 3/12");
    expect(idleProgress(3, Infinity)).toBe("空转 3 次");
  });

  it("英文文案：finite keeps the denominator, Infinity only the count", () => {
    setTermLanguage("en", {});
    expect(idleProgress(3, 12)).toBe("idle 3/12");
    expect(idleProgress(3, Infinity)).toBe("idle 3");
  });
});

describe("capWait（#398：异步等待封顶）", () => {
  it("p 先完成时立即返回、不被封顶时间拖住；p 拒绝或同步抛错被吞掉", async () => {
    const start = Date.now();
    await capWait(Promise.resolve("x"), 60_000);
    await capWait(Promise.reject(new Error("boom")), 60_000);
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it("p 永不完成时到 ms 返回", async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      void capWait(new Promise<void>(() => {}), 50).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(49);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("stopTimeoutMs（#875）", () => {
  const warn: string[] = [];
  const take = () => {
    const lines = [...warn];
    warn.length = 0;
    return lines;
  };

  it("没设或空白：默认 600 秒，不警告", () => {
    expect(stopTimeoutMs(undefined, (l) => warn.push(l))).toBe(DEFAULT_STOP_TIMEOUT_MS);
    expect(stopTimeoutMs("   ", (l) => warn.push(l))).toBe(DEFAULT_STOP_TIMEOUT_MS);
    expect(take()).toEqual([]);
    expect(DEFAULT_STOP_TIMEOUT_MS).toBe(600_000);
  });

  it("非负整数秒（含首尾空白、0）：按毫秒返回", () => {
    expect(stopTimeoutMs("90", (l) => warn.push(l))).toBe(90_000);
    expect(stopTimeoutMs(" 600 ", (l) => warn.push(l))).toBe(600_000);
    expect(stopTimeoutMs("0", (l) => warn.push(l))).toBe(0);
    expect(take()).toEqual([]);
  });

  it("不是非负整数秒：警告一次（原值 JSON 转义回显）后用默认", () => {
    for (const raw of ["abc", "-1", "1.5", "10s", "12\t3"]) {
      const lines: string[] = [];
      expect(stopTimeoutMs(raw, (l) => lines.push(l))).toBe(DEFAULT_STOP_TIMEOUT_MS);
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("SANDPIPE_STOP_TIMEOUT");
      expect(lines[0]).toContain(JSON.stringify(raw));
    }
    // 控制字符不进日志原文：TAB 被转成 \t / control characters never reach the log verbatim: TAB comes out as \t
    const lines: string[] = [];
    stopTimeoutMs("12\t3", (l) => lines.push(l));
    expect(lines[0]).not.toContain("\t");
    expect(lines[0]).toContain("\\t");
    expect(take()).toEqual([]);
  });

  it("超出 setTimeout 上限（2^31−1 毫秒）：警告一次后截到上限，不让 Node 改成 1ms 立即强杀", () => {
    expect(MAX_STOP_TIMEOUT_MS).toBe(2_147_483_647);
    for (const raw of ["2147484", "99999999", "99999999999999999999"]) {
      const lines: string[] = [];
      expect(stopTimeoutMs(raw, (l) => lines.push(l))).toBe(MAX_STOP_TIMEOUT_MS);
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("SANDPIPE_STOP_TIMEOUT");
      expect(lines[0]).toContain(JSON.stringify(raw));
    }
    expect(stopTimeoutMs("2147483", (l) => warn.push(l))).toBe(2_147_483_000);
    expect(take()).toEqual([]);
  });
});

// 起子进程：真的发 SIGINT、真的留一个漏掉的定时器。 / Child processes: a real SIGINT, a real leaked timer.
const LIFECYCLE = pathToFileURL(fileURLToPath(new URL("../src/lifecycle.ts", import.meta.url))).href;
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const runScript = (name: string, body: string) => {
  const file = join(dir, name);
  writeFileSync(file, `import { exitWhenDone, onInterrupt } from ${JSON.stringify(LIFECYCLE)};\n${body}\n`);
  return spawnSync(process.execPath, ["--import", TSX, file], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SANDPIPE_LANG: "en" },
  });
};

describe("子进程", () => {
  it("Ctrl-C：打一行提示，退出码 130", () => {
    const r = runScript(
      "int.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }));\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGINT"), 50);`,
    );
    expect(r.status).toBe(130);
    expect(r.stderr).toContain("Interrupted. in progress: #47");
    expect(r.stderr).toContain("no manual cleanup needed");
  }, 30_000);

  it("Ctrl-C 时库也装了 SIGINT 处理（清理后 process.exit(1)）：提示打在库的输出之后，退出码仍是 130", () => {
    const r = runScript(
      "int-lib.ts",
      `onInterrupt(() => ({ inProgress: [], waitingChecks: ["43"] }));\nprocess.on("SIGINT", () => { console.error("Worktree preserved at /x"); process.exit(1); });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGINT"), 50);`,
    );
    expect(r.status).toBe(130);
    expect(r.stderr.indexOf("Worktree preserved")).toBeLessThan(r.stderr.indexOf("waiting for PR checks: #43"));
  }, 30_000);

  it("SIGTERM：走 Ctrl-C 同一路径打提示，退出码 143", () => {
    const r = runScript(
      "term.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }));\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 50);`,
    );
    expect(r.status).toBe(143);
    expect(r.stderr).toContain("Interrupted. in progress: #47");
    expect(r.stderr).toContain("no manual cleanup needed");
  }, 30_000);

  it("onExit 同步拿到进行中的议题和信号名（S09b，#274 的 cancelled 事件）：退出码仍是 130", () => {
    const r = runScript(
      "int-event.ts",
      `onInterrupt(() => ({ inProgress: ["47", "48"], waitingChecks: [] }), (inProgress, signal) => console.error("EVENT " + signal + " " + inProgress.join(",")));\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGINT"), 50);`,
    );
    expect(r.status).toBe(130);
    expect(r.stderr).toContain("EVENT SIGINT 47,48");
  }, 30_000);

  it("onExit 抛错被吞掉：不影响退出码和中断提示", () => {
    const r = runScript(
      "int-event-throw.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), () => { throw new Error("boom"); });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 50);`,
    );
    expect(r.status).toBe(143);
    expect(r.stderr).toContain("Interrupted. in progress: #47");
  }, 30_000);

  it("beforeExit（#398）：await 完通知再退出，通知打在中断提示之前，退出码仍是 130", () => {
    const r = runScript(
      "int-before.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), undefined, async (signal, inProgress) => { await new Promise((r) => setTimeout(r, 100)); console.error("NOTIFIED " + signal + " " + inProgress.join(",")); });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGINT"), 50);`,
    );
    expect(r.status).toBe(130);
    expect(r.stderr).toContain("NOTIFIED SIGINT 47");
    expect(r.stderr).toContain("Interrupted. in progress: #47");
    expect(r.stderr.indexOf("NOTIFIED")).toBeLessThan(r.stderr.indexOf("Interrupted."));
  }, 30_000);

  it("beforeExit 永不 resolve：capMs 封顶后照常退出（不等默认 10 秒），退出码 143、提示照打", () => {
    const started = Date.now();
    const r = runScript(
      "int-hang.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), undefined, () => new Promise<void>(() => {}), 300);\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 50);`,
    );
    expect(r.status).toBe(143);
    expect(r.stderr).toContain("Interrupted. in progress: #47");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 30_000);

  it("beforeExit 同步抛错：被吞掉，不影响退出码和中断提示", () => {
    const r = runScript(
      "int-before-throw.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), undefined, (signal) => { throw new Error("boom " + signal); });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGINT"), 50);`,
    );
    expect(r.status).toBe(130);
    expect(r.stderr).toContain("Interrupted. in progress: #47");
  }, 30_000);

  it("beforeExit reject：同样被吞掉，退出码和提示照旧", () => {
    const r = runScript(
      "int-before-reject.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), undefined, () => Promise.reject(new Error("boom")), 300);\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 50);`,
    );
    expect(r.status).toBe(143);
    expect(r.stderr).toContain("Interrupted. in progress: #47");
  }, 30_000);

  it("库的 SIGINT 处理同步 process.exit(1)（装得比这里晚）：exit 被推迟到通知之后，库输出仍在提示之前，退出码 130", () => {
    const r = runScript(
      "int-lib-exit.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), undefined, async () => { await new Promise((r) => setTimeout(r, 100)); console.error("NOTIFIED"); });\nprocess.on("SIGINT", () => { console.error("Worktree preserved at /x"); process.exit(1); });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGINT"), 50);`,
    );
    expect(r.status).toBe(130);
    expect(r.stderr).toContain("NOTIFIED");
    expect(r.stderr.indexOf("Worktree preserved")).toBeLessThan(r.stderr.indexOf("Interrupted. in progress: #47"));
  }, 30_000);

  it("第二次信号不再等 beforeExit：立刻按第一次的退出码退出", () => {
    const started = Date.now();
    const r = runScript(
      "int-double.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), undefined, () => new Promise<void>(() => {}));\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGINT"), 50);\nsetTimeout(() => process.kill(process.pid, "SIGINT"), 200);`,
    );
    expect(r.status).toBe(130);
    expect(r.stderr).toContain("Interrupted. in progress: #47");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 30_000);

  // #875 优雅退出的四条子进程测试。 / The four subprocess tests for the #875 graceful stop.
  // 配 drain + 库的外来 SIGTERM 处理（在 onInterrupt 之前装）：第一次信号不触发库的 teardown+exit(1)，
  // 等空后 drained() 按第一次信号的退出码（SIGTERM → 143）退出，进行中的议题清空后提示「没有做到一半」。
  // Drain configured + the library's foreign SIGTERM handler (installed before onInterrupt): the first signal
  // doesn't fire the library's teardown+exit(1); drained() exits with the first signal's code (SIGTERM → 143)
  // once the in-progress ticket is gone, and the notice says nothing was in progress.
  it("drain：库的外来信号处理被摘掉，drained() 后按 SIGTERM 143 退出", () => {
    const r = runScript(
      "drain-lib.ts",
      `let done = false;\nprocess.on("SIGTERM", () => { console.error("LIB teardown+exit"); process.exit(1); });\nconst { drained } = onInterrupt(() => ({ inProgress: done ? [] : ["47"], waitingChecks: [] }), undefined, undefined, 10_000, { timeoutMs: 60_000, onStop: () => console.error("STOP") });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 50);\nsetTimeout(() => { done = true; drained(); }, 300);`,
    );
    expect(r.status).toBe(143);
    expect(r.stderr).toContain("STOP");
    expect(r.stderr).toContain("no ticket was in progress");
    expect(r.stderr).not.toContain("LIB teardown+exit");
  }, 30_000);

  // drain 等待期间库新装的外来处理（照 shutdownRegistry 的 attachListeners）也在第一次信号之前被摘掉。
  // A foreign handler the library installs during the drain (like shutdownRegistry's attachListeners) is stripped
  // before the first signal too.
  it("drain：等待期间新装的外来 SIGTERM 处理被摘掉（只剩自己的一个）", () => {
    const r = runScript(
      "drain-late.ts",
      `const { drained } = onInterrupt(() => ({ inProgress: [], waitingChecks: [] }), undefined, undefined, 10_000, { timeoutMs: 60_000, onStop: () => console.error("STOP") });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 50);\nsetTimeout(() => { process.on("SIGTERM", () => process.exit(1)); setTimeout(() => console.log("COUNT " + process.listeners("SIGTERM").length), 10); }, 150);\nsetTimeout(() => drained(), 500);`,
    );
    expect(r.status).toBe(143);
    expect(r.stdout).toContain("COUNT 1");
  }, 30_000);

  // 超时强杀：等完 timeoutMs 还没等空，走既有 beforeExit + exit 路径（in-progress 照旧记 cancelled / interrupt）。
  // Timeout force-kill: past timeoutMs still undrained, the existing beforeExit + exit path runs (in-progress
  // tickets still get cancelled / interrupt as usual).
  it("drain：超过 timeoutMs 没等空就强杀，走 beforeExit 和 exit 事件，退出码 143", () => {
    const r = runScript(
      "drain-timeout.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), (inProgress, signal) => console.error("EXIT-EVENT " + signal + " " + inProgress.join(",")), async (signal) => { console.error("BEFORE-EXIT " + signal); }, 10_000, { timeoutMs: 400, onStop: () => console.error("STOP") });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 50);\nsetTimeout(() => console.error("STILL-ALIVE"), 350);`,
    );
    expect(r.status).toBe(143);
    expect(r.stderr).toContain("STOP");
    expect(r.stderr).toContain("STILL-ALIVE");
    expect(r.stderr).toContain("BEFORE-EXIT SIGTERM");
    expect(r.stderr).toContain("EXIT-EVENT SIGTERM 47");
    expect(r.stderr).toContain("Interrupted. in progress: #47");
  }, 30_000);

  // drain 等待期间的第二次信号：不等 beforeExit（挂着不放）也不等超时，立刻退出。
  // A second signal during the drain: no waiting on beforeExit (left hanging) or the timeout — exit at once.
  it("drain：第二次信号立即退出，不等超时", () => {
    const started = Date.now();
    const r = runScript(
      "drain-double.ts",
      `onInterrupt(() => ({ inProgress: ["47"], waitingChecks: [] }), undefined, () => new Promise<void>(() => {}), 10_000, { timeoutMs: 60_000, onStop: () => console.error("STOP") });\nsetInterval(() => {}, 1000);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 50);\nsetTimeout(() => process.kill(process.pid, "SIGTERM"), 250);`,
    );
    expect(r.status).toBe(143);
    expect(r.stderr).toContain("STOP");
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 30_000);

  it("收尾兜底：有漏掉的定时器时按 exitCode 退出（库的空闲提醒 fiber 漏掉后进程不退，e2e L6）", () => {
    const started = Date.now();
    const r = runScript("leak.ts", `setInterval(() => {}, 60_000);\nprocess.exitCode = 3;\nexitWhenDone(200);`);
    expect(r.status).toBe(3);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it("收尾兜底：没有挂着的东西时照常自己退出", () => {
    const started = Date.now();
    const r = runScript("clean.ts", `console.log("done");\nexitWhenDone(10_000);`);
    expect(r.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(9_000);
    expect(r.stdout).toContain("done");
  }, 30_000);

  // 另一控制进程持有租约时不被接管（原议题 #213 第 5 条）：子进程真拿锁（真实 hostname、真实 /proc 的启动时间），
  // 父进程再 acquire 拿不到，返回对方 pid。
  // Another control process holding the lease is never taken over (parent #213, item 5): a real child takes the
  // lock (real hostname, real /proc start time), then the parent's acquire fails and returns the child's pid.
  it("真实子进程持有租约：另一进程拿不到，返回对方 pid", async () => {
    const path = join(dir, "real.lock");
    const file = join(dir, "hold.ts");
    writeFileSync(
      file,
      `import { acquireRunLock } from ${JSON.stringify(LIFECYCLE)};\nconst lock = acquireRunLock(process.argv[2]);\nconsole.log("HELD " + (lock.ok ? process.pid : "no"));\nsetInterval(() => {}, 500);\nsetTimeout(() => process.exit(0), 8000);\n`,
    );
    const child = spawn(process.execPath, ["--import", TSX, file, path], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, SANDPIPE_LANG: "en" },
    });
    const held = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("child never reported holding the lock")), 15_000);
      child.stdout?.on("data", (d: Buffer) => {
        const m = /HELD (\d+)/.exec(String(d));
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on("exit", () => reject(new Error("child exited before holding the lock")));
    });
    const lock = acquireRunLock(path);
    expect(lock.ok).toBe(false);
    if (!lock.ok) expect(lock.pid).toBe(held);
    child.kill("SIGKILL");
    await new Promise<void>((r) => child.on("exit", () => r()));
  }, 30_000);
});

// 整体验收 D4：停止评论要从 AgentError 第二行之后找出「容器不在了」那一行。 / Acceptance D4: the stop comment must find the container-gone line past the AgentError's first line.
describe("sandboxGoneLine", () => {
  const en = "[sandpipe] the sandbox container is gone (stopped or removed outside this run), so the command was cut off";
  const zh = "[sandpipe] 沙箱容器已经不在了（被外部停掉或删掉），这次命令随之中断";
  it("finds the line after the first line of the message", () => {
    expect(sandboxGoneLine(new Error(`claude-code exited with code 137:\n${en}`))).toBe(en);
    expect(sandboxGoneLine(new Error(`claude-code exited with code 137:\n  ${zh}  `))).toBe(zh);
  });
  it("reads an exec-style stderr", () => {
    expect(sandboxGoneLine({ stderr: `boom\n${en}\n` })).toBe(en);
  });
  it("returns null without the [sandpipe] prefix or the phrase", () => {
    expect(sandboxGoneLine(new Error("the sandbox container is gone"))).toBeNull();
    expect(sandboxGoneLine(new Error("claude-code exited with code 137:"))).toBeNull();
    expect(sandboxGoneLine(undefined)).toBeNull();
  });
});

// E4（#501）：Spot 回收标记行从错误的任意一行里认——ecs.ts 把它拼在原错误首行之后（exec 断开时首行是 TypeError: fetch failed）。
// E4 (#501): the Spot reclaim marker line is found on any line of the error — ecs.ts appends it after the original first line (for a severed exec, TypeError: fetch failed).
describe("spotReclaimedLine", () => {
  const zh = "[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）";
  const en = "[sandpipe] Fargate Spot reclaimed the sandbox task (SpotInterruption)";
  it("finds the marker line under the original first line, zh and en", () => {
    expect(spotReclaimedLine(new Error(`TypeError: fetch failed\n${zh}`))).toBe(zh);
    expect(spotReclaimedLine(new Error(`TypeError: fetch failed\n  ${en}  `))).toBe(en);
    expect(spotReclaimedLine({ stderr: `boom\n${zh}\n` })).toBe(zh);
  });
  it("returns null without the [sandpipe] prefix or the phrase", () => {
    expect(spotReclaimedLine(new Error("Spot Task was interrupted"))).toBeNull();
    expect(spotReclaimedLine(new Error("TypeError: fetch failed"))).toBeNull();
    expect(spotReclaimedLine(undefined)).toBeNull();
  });
});

// 整体验收 D5：服务容器停掉后，重试时建租户报容器不在运行。 / Acceptance D5: after the service container stops, creating the tenant on retry says it isn't running.
describe("serviceDownContainer", () => {
  const msg = "the tenant-creation step for postgres failed (finished tenants rolled back in reverse order): podman exec -i sandpipe-svc-092e02-postgres-59211 psql -v ON_ERROR_STOP=1 -U postgres exited 125: Error: can only create exec sessions on running containers: container state improper";
  it("names the stopped service container", () => {
    expect(serviceDownContainer(new Error(msg))).toBe("sandpipe-svc-092e02-postgres-59211");
    expect(serviceDownContainer({ stderr: "Error: no such container sandpipe-svc-ab-redis-1" })).toBeNull();
    expect(serviceDownContainer({ stderr: "podman exec sandpipe-svc-ab-redis-1 x: Error: no such container" })).toBe("sandpipe-svc-ab-redis-1");
  });
  it("ignores sandbox containers and unrelated errors", () => {
    expect(serviceDownContainer(new Error("podman exec sandcastle-1 x: container state improper"))).toBeNull();
    expect(serviceDownContainer(new Error("psql exited 1 on sandpipe-svc-ab-postgres-1: syntax error"))).toBeNull();
  });
});

// #357：基础设施被外部停掉后自动重跑——沙箱不在了就新建沙箱重跑，测试服务容器停了先 podman start 再重跑；人工取消一律不重跑。
// #357: automatic reruns after infrastructure is stopped from outside — a gone sandbox reruns in a new one, a stopped service container is
// podman-started first; a human cancel is never rerun.
describe("基础设施被外部停掉后自动重跑（#357）", () => {
  const gone = new Error("claude-code exited with code 137:\n[sandpipe] 沙箱容器已经不在了（被外部停掉或删掉），这次命令随之中断");
  const svc = new Error("podman exec -i sandpipe-svc-092e02-postgres-59211 psql exited 125: Error: can only create exec sessions on running containers: container state improper");
  // E4（#501）：Fargate Spot 回收——ecs.ts 把原错误首行（exec 断开常是 TypeError: fetch failed）和回收标记行拼在一起。
  // E4 (#501): a Fargate Spot reclaim — ecs.ts joins the original error's first line (for a severed exec, usually TypeError: fetch failed) with the reclaim marker line.
  const spot = new Error("TypeError: fetch failed\n[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）");
  const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => {});

  it("沙箱容器不在了：等 60 秒整步重跑，onRetry 记一次", async () => {
    const warn = quiet();
    let calls = 0;
    const sleeps: number[] = [];
    const retries: number[] = [];
    const out = await retryTransient("#75", async () => {
      if (++calls === 1) throw gone;
      return "done";
    }, { sleep: async (ms) => void sleeps.push(ms), onRetry: (n) => retries.push(n) });
    expect([out, calls, sleeps, retries]).toEqual(["done", 2, [60_000], [1]]);
    expect(warn.mock.calls.flat().join("\n")).toContain("沙箱容器被外部停掉了");
    warn.mockRestore();
  });

  it("一直被停：重跑 3 次后原样抛出（之后照旧 stuck）", async () => {
    const warn = quiet();
    const sleeps: number[] = [];
    await expect(retryTransient("#75", async () => { throw gone; }, { sleep: async (ms) => void sleeps.push(ms) })).rejects.toBe(gone);
    expect(sleeps).toEqual([60_000, 300_000, 900_000]);
    warn.mockRestore();
  });

  it("Spot 回收（#501）：等 60 秒整步重跑，不占普通临时错误的重试次数（后面 3 次普通错误仍全部能重跑）", async () => {
    const warn = quiet();
    let calls = 0;
    const sleeps: number[] = [];
    const retries: number[] = [];
    const out = await retryTransient("#501", async () => {
      calls++;
      if (calls === 1) throw spot;
      // 普通临时错误选非 podman 类（GATE_ENV_PREFIX）：podman 类走「等 podman 连上」分支，等的是 15 秒一轮的探测。
      // The ordinary transient is a non-podman one (GATE_ENV_PREFIX): podman errors take the wait-for-podman branch with its 15s polling.
      if (calls <= 4) throw new Error("gate env: redis:6379 unreachable");
      return "done";
    }, { sleep: async (ms) => void sleeps.push(ms), onRetry: (n) => retries.push(n) });
    expect([out, calls]).toEqual(["done", 5]);
    // 首个 60 秒是 Spot 那一次，后面是普通临时错误的完整序列：Spot 没吃掉三次机会里的任何一次。
    // The first 60s is the Spot rerun; the rest is the ordinary transient sequence in full: Spot never took one of the three.
    expect(sleeps).toEqual([60_000, 60_000, 300_000, 900_000]);
    expect(retries).toEqual([1, 1, 2, 3]);
    expect(warn.mock.calls.flat().join("\n")).toContain("Fargate Spot");
    warn.mockRestore();
  });

  it("连续 Spot 回收超过 SPOT_RERUN_LIMIT（5 次）：不再重跑，原样抛出", async () => {
    const warn = quiet();
    const sleeps: number[] = [];
    await expect(retryTransient("#501", async () => { throw spot; }, { sleep: async (ms) => void sleeps.push(ms) })).rejects.toBe(spot);
    expect(sleeps).toEqual(Array.from({ length: SPOT_RERUN_LIMIT }, () => 60_000));
    warn.mockRestore();
  });

  it("英文文案：Spot 回收的警告按终端语言出英文 / English copy: the Spot-reclaim warning follows the terminal language", async () => {
    setTermLanguage("en", {});
    const warn = quiet();
    try {
      let calls = 0;
      const out = await retryTransient("#501", async () => {
        calls++;
        if (calls === 1) throw spot;
        return "done";
      }, { sleep: async () => {} });
      expect(out).toBe("done");
      expect(warn.mock.calls.flat().join("\n")).toContain("the sandbox task was reclaimed by Fargate Spot");
    } finally {
      warn.mockRestore();
      setTermLanguage("zh", {});
    }
  });

  it("测试服务容器停了：先 podman start 那个容器再重跑", async () => {
    const warn = quiet();
    const started: string[] = [];
    let calls = 0;
    const out = await retryTransient("#77", async () => {
      if (++calls === 1) throw svc;
      return "done";
    }, { sleep: async () => {}, startContainer: (n) => (started.push(n), true) });
    expect([out, started]).toEqual(["done", ["sandpipe-svc-092e02-postgres-59211"]]);
    warn.mockRestore();
  });

  it("服务容器拉不起来（已被删）：不等待，原样抛出", async () => {
    const sleeps: number[] = [];
    await expect(retryTransient("#77", async () => { throw svc; }, { sleep: async (ms) => void sleeps.push(ms), startContainer: () => false })).rejects.toBe(svc);
    expect(sleeps).toEqual([]);
  });

  it("人工取消（stop 为真）：沙箱不在了也不重跑、不等待", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    await expect(retryTransient("#75", async () => { calls++; throw gone; }, { sleep: async (ms) => void sleeps.push(ms), stop: () => true })).rejects.toBe(gone);
    expect([calls, sleeps]).toEqual([1, []]);
  });

  it("等待期间被取消：醒来后不重跑", async () => {
    const warn = quiet();
    let cancelled = false;
    let calls = 0;
    await expect(retryTransient("#75", async () => { calls++; throw gone; }, { sleep: async () => { cancelled = true; }, stop: () => cancelled })).rejects.toBe(gone);
    expect(calls).toBe(1);
    warn.mockRestore();
  });
});

describe("implementOutcome (#377)", () => {
  it("没发 COMPLETE 就是没做完 / no COMPLETE is unfinished", () => {
    expect(implementOutcome(false, true)).toBe("unfinished");
  });
  it("发了 COMPLETE 且有文件改动才算做完 / done needs COMPLETE with file changes", () => {
    expect(implementOutcome(true, true)).toBe("done");
  });
  it("发了 COMPLETE 但没有文件改动是无需改动 / COMPLETE without file changes is no-change", () => {
    expect(implementOutcome(true, false)).toBe("no-change");
  });
});

describe("onlyTicketNumbers（#388：SANDCASTLE_ONLY 的议题号解析）", () => {
  it("去掉开头的 # 再转数字 / strips a leading # before parsing", () => {
    expect(onlyTicketNumbers(["#5", "6"])).toEqual([5, 6]);
  });
  it("有认不出的名字就整轮不判定，不会提前退出 / an unparsable name skips the decision rather than ending the run", () => {
    expect(onlyTicketNumbers(["5", "abc"])).toBeUndefined();
    expect(onlyTicketNumbers(["#", "1.5"])).toBeUndefined();
    const states = new Map((onlyTicketNumbers(["6", "x"]) ?? []).map((n) => [n, { kind: "closed" } as const]));
    expect(onlyStop(states)).toBeUndefined();
  });
});

describe("onlyStop（#388：SANDCASTLE_ONLY 的退出判定）", () => {
  it("有议题还在等（等 CI / blocker / main 修好）就不退出 / any waiting ticket keeps the run going", () => {
    expect(onlyStop(new Map())).toBeUndefined();
    expect(onlyStop(new Map([[1, { kind: "waiting" }]]))).toBeUndefined();
    expect(onlyStop(new Map([[1, { kind: "awaitingMerge", pr: "9" }], [2, { kind: "waiting" }]]))).toBeUndefined();
  });
  it("全是等人合并 / stuck / 已关闭才退出，等人合并的写明 PR 号 / all human-held tickets end the run, awaiting merge names the PR", () => {
    const stop = onlyStop(new Map([[3, { kind: "closed" }], [1, { kind: "awaitingMerge", pr: "12" }], [2, { kind: "stuck" }]]));
    expect(stop).toBeDefined();
    expect(stop).toContain("PR #12 等人合并");
    expect(stop).toContain("#3");
    expect(stop).toContain("#2");
  });
  it("英文文案：awaiting merge names the PR", () => {
    setTermLanguage("en", {});
    const stop = onlyStop(new Map([[1, { kind: "awaitingMerge", pr: "12" }]]));
    expect(stop).toContain("PR #12");
    expect(stop).toContain("awaiting merge");
  });
});

describe("hasTicketChanges (#387)", () => {
  // 真实 git 仓库里跑命令（nodeRepo 的 origin 是假 URL，拿 main 当 baseRef）；exec 注入成在该目录跑 sh，只回退出码。
  // Run the commands in a real git repo (nodeRepo's origin is a fake URL, so main is the baseRef); exec runs sh in that dir and returns only the exit code.
  const repoExec = (root: string) => (cmd: string) => {
    const r = spawnSync("sh", ["-c", cmd], { cwd: root });
    return Promise.resolve({ exitCode: r.status ?? -1 });
  };
  const git = (root: string, ...a: string[]) => spawnSync("git", ["-C", root, ...a], { stdio: "ignore" });

  it("分支只有空提交且落后 main：三点比较判无改动（两点的 bug 在这里复现） / empty-only commits on a branch behind main: three-dot says no change (two-dot bug reproduced)", async () => {
    const root = nodeRepo();
    try {
      git(root, "checkout", "-q", "-b", "ticket");
      git(root, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "空提交");
      git(root, "checkout", "-q", "main");
      writeFileSync(join(root, "app", "real.ts"), "export const x = 1;\n");
      git(root, "add", "app/real.ts");
      git(root, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "main 上新进的改动");
      git(root, "checkout", "-q", "ticket");
      // 两点比较会把 main 新进的改动算成分支的（退出码 1），正是 #387 要修的误判。
      // The two-dot diff counts main's new change as the branch's (exit code 1) — exactly the misjudge #387 fixes.
      await expect(repoExec(root)("git diff --quiet main HEAD")).resolves.toEqual({ exitCode: 1 });
      await expect(hasTicketChanges(repoExec(root), "main")).resolves.toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("分支上有真实改动判有改动；git 出错（如 baseRef 不存在）也偏保守判有改动 / real changes count; a git error (e.g. missing baseRef) conservatively counts too", async () => {
    const root = nodeRepo();
    try {
      git(root, "checkout", "-q", "-b", "ticket");
      writeFileSync(join(root, "app", "new.ts"), "export const y = 2;\n");
      git(root, "add", "app/new.ts");
      git(root, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "真实改动");
      await expect(hasTicketChanges(repoExec(root), "main")).resolves.toBe(true);
      await expect(hasTicketChanges(repoExec(root), "no-such-ref")).resolves.toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("landNoChange (#387)", () => {
  it("按顺序加 ready-for-human、写明原因的 stuck 评论、打日志；原因含 stuck 标签名和 base 分支名 / adds ready-for-human, then the stuck comment with the reason, then logs; the reason names the stuck label and the base branch", () => {
    const calls: string[] = [];
    // 原因按 main.ts 的拼法传入（M.noChange），这里顺带断言真实文案里带 base 分支名和 stuck 标签名。
    // The reason is passed as main.ts builds it (M.noChange); assert the real text names the base branch and the stuck label too.
    const reason = messages("zh").noChange("main", "预算：一半。", "sandcastle:stuck");
    landNoChange(
      { addLabel: (l) => void calls.push(`label:${l}`), markStuck: (r) => void calls.push(`stuck:${r}`), log: (l) => void calls.push(`log:${l}`) },
      { issueId: "387", baseBranch: "main", reason, readyForHumanLabel: "ready-for-human" },
    );
    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe("label:ready-for-human");
    expect(calls[1]).toBe(`stuck:${reason}`);
    expect(calls[1]).toContain("`main`");
    expect(calls[1]).toContain("sandcastle:stuck");
    expect(calls[2]).toContain("#387");
    expect(calls[2]).toContain("main");
  });

  it("英文文案：日志按终端语言出英文 / English text: the log line follows the terminal language", () => {
    setTermLanguage("en", {});
    const lines: string[] = [];
    landNoChange(
      { addLabel: () => {}, markStuck: () => {}, log: (l) => void lines.push(l) },
      { issueId: "7", baseBranch: "main", reason: "reason", readyForHumanLabel: "ready-for-human" },
    );
    expect(lines).toEqual(["  ∅ #7 finished with no changes against main; no PR, handed to a human"]);
  });
});
