// 控制进程租约（S10a，#278）：进程启动时间的读取、锁文件新旧两种格式的读、有效性判断（PID 重用、另一台机器、取不到 procStart 的退回）、心跳刷新、持有者标识。
// The control-process lease (S10a, #278): reading a process start time, reading both lock-file formats, validity (PID reuse, another machine, the missing-procStart fallback), heartbeat refresh, holder identity.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { leaseOwner, leaseValid, lockHeldMessage, machineId, ownerStale, procStartTime, readLease, refreshHeartbeat, writeLease, type Lease } from "../src/lease.ts";
import { setTermLanguage } from "../src/term.ts";

const dir = mkdtempSync(join(tmpdir(), "sandpipe-lease-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const lease = (over: Partial<Lease> = {}): Lease => ({ pid: 333, host: "here", procStart: "111", startedAt: "2026-11-29T08:00:00.000Z", heartbeatAt: "2026-11-29T08:00:00.000Z", ...over });

describe("procStartTime", () => {
  it("本机进程：取得非空串，同一 pid 两次一致", () => {
    const a = procStartTime(process.pid);
    expect(a).toBeTruthy();
    expect(procStartTime(process.pid)).toBe(a);
  });

  it("不存在的 pid：undefined", () => {
    expect(procStartTime(-1)).toBeUndefined();
  });

  it("ps 路径（/proc 读不到时）：成功取输出首尾空白去掉，失败 undefined", () => {
    expect(procStartTime(-1, () => ({ ok: true, out: "  Mon Nov 28 09:00:00 2026\n" }))).toBe("Mon Nov 28 09:00:00 2026");
    expect(procStartTime(-1, () => ({ ok: false, out: "ps: no such process" }))).toBeUndefined();
    expect(procStartTime(-1, () => ({ ok: true, out: "  \n" }))).toBeUndefined();
  });

  it("ps 固定在 LC_ALL=C、TZ=UTC0 下跑，输出不随调用者环境变", () => {
    const calls: Array<[string, string[]]> = [];
    procStartTime(-1, (cmd, args) => {
      calls.push([cmd, args]);
      return { ok: true, out: "x" };
    });
    expect(calls).toEqual([["env", ["LC_ALL=C", "TZ=UTC0", "ps", "-o", "lstart=", "-p", "-1"]]]);
  });
});

describe("readLease", () => {
  it("JSON 租约往返", () => {
    const path = join(dir, "round.json");
    writeLease(path, lease());
    expect(readLease(readFileSync(path, "utf8"), "here")).toEqual(lease());
  });

  it("旧格式只有一个 pid：按同 host、procStart 未知读", () => {
    expect(readLease("222\n", "here")).toEqual({ pid: 222, host: "here", startedAt: "", heartbeatAt: "" });
  });

  it("垃圾和坏 pid：null（照旧按垃圾接管）", () => {
    expect(readLease("abc", "here")).toBeNull();
    expect(readLease('{"pid":"x"}', "here")).toBeNull();
    expect(readLease('{"pid":-3,"host":"here"}', "here")).toBeNull();
    expect(readLease('{"pid":12.5,"host":"here"}', "here")).toBeNull();
    expect(readLease("", "here")).toBeNull();
  });

  it("JSON 缺 host：空串，永不等于本机（fail-closed 不接管）", () => {
    const l = readLease('{"pid":5,"startedAt":"t"}', "here");
    expect(l?.host).toBe("");
  });

  it("machineId：非空串读回；空串、缺席（旧锁）、别的类型都按没有（#483）", () => {
    expect(readLease('{"pid":5,"host":"here","machineId":"m1","startedAt":"t","heartbeatAt":"t"}', "here")?.machineId).toBe("m1");
    expect(readLease('{"pid":5,"host":"here","machineId":"","startedAt":"t","heartbeatAt":"t"}', "here")?.machineId).toBeUndefined();
    expect(readLease('{"pid":5,"host":"here","startedAt":"t","heartbeatAt":"t"}', "here")?.machineId).toBeUndefined();
    expect(readLease('{"pid":5,"host":"here","machineId":7,"startedAt":"t","heartbeatAt":"t"}', "here")?.machineId).toBeUndefined();
  });
});

describe("machineId (#483)", () => {
  // 读文件注入：按路径查表，查不到抛错（当文件不存在），不碰宿主机。 / The read injection: a path table, a miss throws (counts as no file) — the host machine is never touched.
  const readFrom = (files: Record<string, string>) => (p: string): string => {
    const v = files[p];
    if (v === undefined) throw new Error("ENOENT");
    return v;
  };

  it("/etc/machine-id 有值：trim 后直接用，不再碰 dbus 路径和 ioreg", () => {
    const runs: Array<[string, string[]]> = [];
    const id = machineId((cmd, args) => {
      runs.push([cmd, args]);
      return { ok: true, out: "" };
    }, readFrom({ "/etc/machine-id": " abc123 \n" }));
    expect(id).toBe("abc123");
    expect(runs).toEqual([]);
  });

  it("/etc/machine-id 缺或空：/var/lib/dbus/machine-id 补位，空文件当缺失", () => {
    expect(machineId(() => ({ ok: false, out: "" }), readFrom({ "/var/lib/dbus/machine-id": "dbus-id" }))).toBe("dbus-id");
    expect(machineId(() => ({ ok: true, out: '  "IOPlatformUUID" = "UUID-1"\n' }), readFrom({ "/etc/machine-id": "  \n", "/var/lib/dbus/machine-id": " \n" }))).toBe("UUID-1");
  });

  it("machine-id 文件都没有（macOS）：ioreg 取 IOPlatformUUID", () => {
    const runs: Array<[string, string[]]> = [];
    const id = machineId((cmd, args) => {
      runs.push([cmd, args]);
      return { ok: true, out: '+-o IOPlatformExpertDevice\n    "IOPlatformUUID" = "DE30AF98-1234"\n' };
    }, readFrom({}));
    expect(id).toBe("DE30AF98-1234");
    expect(runs).toEqual([["ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]]]);
  });

  it("全失败（ioreg 报错、输出没有 UUID、只有空白）：undefined", () => {
    expect(machineId(() => ({ ok: false, out: "ioreg: not available" }), readFrom({}))).toBeUndefined();
    expect(machineId(() => ({ ok: true, out: "+-o IOPlatformExpertDevice\n" }), readFrom({}))).toBeUndefined();
    expect(machineId(() => ({ ok: true, out: "  \n" }), readFrom({}))).toBeUndefined();
  });
});

describe("leaseValid", () => {
  const deps = (over: { alive?: (pid: number) => boolean; procStart?: (pid: number) => string | undefined; machineId?: () => string | undefined } = {}) => ({
    hostname: () => "here",
    alive: over.alive ?? (() => true),
    procStart: over.procStart ?? (() => "111"),
    machineId: over.machineId ?? (() => undefined),
  });

  it("host 不是本机：一律有效，pid 在本机死了也不接管", () => {
    expect(leaseValid(lease({ host: "other" }), deps({ alive: () => false }))).toBe(true);
  });

  it("hostname 变了（macOS）但本机标识相同、pid 已死：无效，可接管（#483）", () => {
    expect(leaseValid(lease({ host: "KevindeMacBook-Pro.local", machineId: "m1" }), deps({ machineId: () => "m1", alive: () => false }))).toBe(false);
  });

  it("hostname 变了但本机标识相同、pid 活着且 procStart 相同：有效（仍是同一进程）（#483）", () => {
    expect(leaseValid(lease({ host: "Mac", machineId: "m1" }), deps({ machineId: () => "m1" }))).toBe(true);
  });

  it("本机标识不同：别的机器，一律有效——hostname 相同也一样、pid 死了也不接管（#483）", () => {
    expect(leaseValid(lease({ machineId: "m2" }), deps({ machineId: () => "m1", alive: () => false }))).toBe(true);
    expect(leaseValid(lease({ host: "other", machineId: "m2" }), deps({ machineId: () => "m1", alive: () => false }))).toBe(true);
  });

  it("旧锁没有 machineId、hostname 不同：一律有效，且不去取本机标识（#483）", () => {
    let called = false;
    const probe = (): string | undefined => {
      called = true;
      return "m1";
    };
    expect(leaseValid(lease({ host: "other", machineId: undefined }), deps({ machineId: probe, alive: () => false }))).toBe(true);
    expect(called).toBe(false);
  });

  it("租约有 machineId 但本机取不到：退回比 hostname（#483）", () => {
    expect(leaseValid(lease({ host: "here", machineId: "m1" }), deps({ machineId: () => undefined, alive: () => false }))).toBe(false);
    expect(leaseValid(lease({ host: "other", machineId: "m1" }), deps({ machineId: () => undefined, alive: () => false }))).toBe(true);
  });

  it("同 host、pid 死了：无效，可接管", () => {
    expect(leaseValid(lease(), deps({ alive: () => false }))).toBe(false);
  });

  it("同 host、pid 活着且启动时间相同：有效", () => {
    expect(leaseValid(lease(), deps())).toBe(true);
  });

  it("同 host、pid 活着但启动时间不同（PID 重用）：无效，可接管", () => {
    expect(leaseValid(lease(), deps({ procStart: () => "999" }))).toBe(false);
  });

  it("租约没记 procStart：退回只看 pid 活不活", () => {
    expect(leaseValid(lease({ procStart: undefined }), deps({ procStart: () => "999" }))).toBe(true);
    expect(leaseValid(lease({ procStart: undefined }), deps({ alive: () => false }))).toBe(false);
  });

  it("取不到 procStart（平台不支持）：同样退回只看 pid 活不活", () => {
    expect(leaseValid(lease(), deps({ procStart: () => undefined }))).toBe(true);
    expect(leaseValid(lease(), deps({ procStart: () => undefined, alive: () => false }))).toBe(false);
  });
});

describe("lockHeldMessage (#483)", () => {
  it("host 和本机不同、租约没有本机标识：末尾补一句「若确认是本机的旧锁，删掉 run.lock」", () => {
    const msg = lockHeldMessage(lease({ host: "KevindeMacBook-Pro.local", startedAt: "2026-12-01T18:49:48.248Z" }), 94896, { hostname: () => "Mac" });
    expect(msg).toContain("pid 94896");
    expect(msg).toContain("host KevindeMacBook-Pro.local");
    expect(msg).toContain("那次运行启动于 2026-12-01T18:49:48.248Z");
    expect(msg).toContain("若确认是本机的旧锁（hostname 可能变过），删掉 .sandcastle/logs/run.lock");
  });

  it("租约带本机标识、或 host 就是本机：不补那句", () => {
    expect(lockHeldMessage(lease({ host: "other", machineId: "m1" }), 1, { hostname: () => "here" })).not.toContain("旧锁");
    expect(lockHeldMessage(lease({ host: "here" }), 1, { hostname: () => "here" })).not.toContain("旧锁");
  });

  it("没有持有者：只有 pid，不带 host 也不补那句", () => {
    const msg = lockHeldMessage(undefined, 0);
    expect(msg).toContain("pid 0");
    expect(msg).not.toContain("host ");
    expect(msg).not.toContain("旧锁");
  });

  it("英文文案：补的那句是英文", () => {
    setTermLanguage("en", {});
    try {
      const msg = lockHeldMessage(lease({ host: "other" }), 9, { hostname: () => "here" });
      expect(msg).toContain("Another sandpipe is already running");
      expect(msg).toContain("If you're sure this is a stale lock from this machine (its hostname may have changed), delete .sandcastle/logs/run.lock");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("leaseOwner", () => {
  it("host:pid，带 procStart 时再拼上", () => {
    expect(leaseOwner(lease())).toBe("here:333:111");
    expect(leaseOwner(lease({ procStart: undefined }))).toBe("here:333");
  });
});

describe("ownerStale (#1159)", () => {
  const deps = (over: { alive?: (pid: number) => boolean; procStart?: (pid: number) => string | undefined; machineId?: () => string | undefined } = {}) => ({
    hostname: () => "here",
    alive: over.alive ?? (() => true),
    procStart: over.procStart ?? (() => "111"),
    machineId: over.machineId ?? (() => undefined),
  });

  it("有效租约、owner 是当前控制器：不失效", () => {
    expect(ownerStale(leaseOwner(lease()), lease(), deps())).toBe(false);
    // 没有 procStart 的 owner（host:pid）同样整串比。 / An owner without procStart (host:pid) also compares whole-string.
    expect(ownerStale(leaseOwner(lease({ procStart: undefined })), lease({ procStart: undefined }), deps())).toBe(false);
  });

  it("有效租约、owner 是别的控制器：失效（pid 或 procStart 不同都算）", () => {
    expect(ownerStale("here:333:999", lease(), deps())).toBe(true);
    expect(ownerStale("here:444:111", lease(), deps())).toBe(true);
  });

  it("owner 带空格和冒号（macOS 的 lstart 串）：整串比较，不按冒号拆", () => {
    const lstart = "Mon Nov 28 09:00:00 2026";
    const mac = lease({ procStart: lstart });
    const sameDeps = deps({ procStart: () => lstart });
    expect(ownerStale(leaseOwner(mac), mac, sameDeps)).toBe(false);
    expect(ownerStale("here:333:111", mac, sameDeps)).toBe(true);
    // host:pid 相同、procStart 多了尾段：整串不等即失效，按前两段拆会错判成同一个控制器。
    // Same host:pid with an extra procStart tail: whole-string inequality means stale — splitting on the first
    // two segments would wrongly call it the same controller.
    expect(ownerStale("here:333:111:extra", lease(), deps())).toBe(true);
  });

  it("owner 是 undefined（没有 resource 字段的老记录）：有有效租约即失效", () => {
    expect(ownerStale(undefined, lease(), deps())).toBe(true);
  });

  it("没有有效租约（current 为 null 或租约已失效）：不失效——交给只读视图的 24 小时规则", () => {
    expect(ownerStale("here:1:1", null, deps())).toBe(false);
    expect(ownerStale(undefined, null, deps())).toBe(false);
    expect(ownerStale("here:1:1", lease(), deps({ alive: () => false }))).toBe(false);
    // PID 重用（活着但启动时间不同）：租约失效，不收尾。 / PID reuse (alive but a different start time): the lease is invalid, no close-out.
    expect(ownerStale("here:1:1", lease(), deps({ procStart: () => "999" }))).toBe(false);
  });
});

describe("refreshHeartbeat", () => {
  it("文件还是这份租约：heartbeatAt 刷成 now，其余字段不动", () => {
    const path = join(dir, "hb.json");
    writeLease(path, lease({ heartbeatAt: "2026-11-29T08:00:00.000Z" }));
    const next = refreshHeartbeat(path, lease(), { hostname: () => "here", now: () => new Date("2026-11-29T09:30:00.000Z") });
    expect(next).toEqual(lease({ heartbeatAt: "2026-11-29T09:30:00.000Z" }));
    expect(readLease(readFileSync(path, "utf8"), "here")).toEqual(lease({ heartbeatAt: "2026-11-29T09:30:00.000Z" }));
  });

  it("文件已经是别人的、或没了：返回 null，不动文件", () => {
    const path = join(dir, "hb-other.json");
    writeLease(path, lease({ pid: 444 }));
    expect(refreshHeartbeat(path, lease(), { hostname: () => "here" })).toBeNull();
    expect(readLease(readFileSync(path, "utf8"), "here")?.pid).toBe(444);
    expect(refreshHeartbeat(join(dir, "hb-missing.json"), lease(), { hostname: () => "here" })).toBeNull();
  });

  it("写失败抛给调用方（由调用方只警告）", () => {
    const path = join(dir, "hb-fail.json");
    writeLease(path, lease());
    // 占住 writeJsonAtomic 的临时文件名，让它写不进去。 / Occupy writeJsonAtomic's temp name so the write fails.
    mkdirSync(`${path}.tmp-${process.pid}`);
    expect(() => refreshHeartbeat(path, lease(), { hostname: () => "here" })).toThrow();
    expect(readLease(readFileSync(path, "utf8"), "here")).toEqual(lease());
  });
});
