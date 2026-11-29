// 控制进程租约（S10a，#278）：进程启动时间的读取、锁文件新旧两种格式的读、有效性判断（PID 重用、另一台机器、取不到 procStart 的退回）、心跳刷新、持有者标识。
// The control-process lease (S10a, #278): reading a process start time, reading both lock-file formats, validity (PID reuse, another machine, the missing-procStart fallback), heartbeat refresh, holder identity.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { leaseOwner, leaseValid, procStartTime, readLease, refreshHeartbeat, writeLease, type Lease } from "../src/lease.ts";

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
});

describe("leaseValid", () => {
  const deps = (over: { alive?: (pid: number) => boolean; procStart?: (pid: number) => string | undefined } = {}) => ({
    hostname: () => "here",
    alive: over.alive ?? (() => true),
    procStart: over.procStart ?? (() => "111"),
  });

  it("host 不是本机：一律有效，pid 在本机死了也不接管", () => {
    expect(leaseValid(lease({ host: "other" }), deps({ alive: () => false }))).toBe(true);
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

describe("leaseOwner", () => {
  it("host:pid，带 procStart 时再拼上", () => {
    expect(leaseOwner(lease())).toBe("here:333:111");
    expect(leaseOwner(lease({ procStart: undefined }))).toBe("here:333");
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
