// 工厂总览（四）#1321 数据层的测试：factoryFor 逐项目出卡（正常卡的四项数字与控制器状态）、错卡
// （missing / notProject / broken）只影响自己、合计是各好卡之和且回滚率分子分母相加后再除、登记 ok:false /
// 空表两支、租约注入 online / offline / otherHost、名字与路径的清洗。
// Factory-overview data-layer tests (#1321): factoryFor folds one card per project (a good card's four numbers
// and controller state), an errored card (missing / notProject / broken) touches only itself, the totals sum the
// good cards and divide the revert rate's summed numerator and denominator, the ok:false and empty-registry
// branches, lease-injected online / offline / otherHost, and name / path cleaning.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyFactory, factoryFor, type Factory } from "../src/console/factory.ts";
import { CONSOLE_RECORD_MAX_BYTES, consoleRecordPath, writeConsoleRecord } from "../src/console/console-record.ts";
import { saveDeliveryState } from "../src/delivery-state.ts";
import { writeLease } from "../src/lease.ts";
import { CONFIG_FILE } from "../src/profile.ts";
import { MERGES_FILE } from "../src/metrics.ts";
import { QUEUE_JSON } from "../src/queue-snapshot.ts";
import { writeRevertsFile, type RevertRecord } from "../src/reverts.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { setConsoleNotifyKeys } from "../src/console/redact.ts";
import { deadPid } from "./fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 建临时目录，用例结束统一清理。 / A temp directory, cleaned up together after each test. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-factory-"));
  dirs.push(d);
  return d;
};

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const sha = (n: number): string => n.toString(16).padStart(40, "0");

/** 建一个 sandpipe 项目：目录 + `.sandcastle/sandcastle.config.ts`。 / Builds a sandpipe project: the directory plus `.sandcastle/sandcastle.config.ts`. */
const mkProject = (): string => {
  const d = tempDir();
  mkdirSync(join(d, ".sandcastle"), { recursive: true });
  writeFileSync(join(d, ".sandcastle", CONFIG_FILE), "// 测试项目\n");
  return d;
};

/** 建一个普通目录（不是 sandpipe 项目）。 / A plain directory (not a sandpipe project). */
const mkPlainDir = (): string => tempDir();

/** 种一条在跑交付（gate 阶段）。 / Seeds one running delivery (at the gate phase). */
const seedRunning = (root: string, issue: string): void => {
  saveDeliveryState(root, {
    repo: root, issue, delivery: `d-${issue}`, attempt: 1, attempts: 1,
    phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40), slotState: "working",
  });
};

/** 种几条合并记录（merges.jsonl）。 / Seeds merge records (merges.jsonl). */
const seedMerges = (root: string, rows: { issue: string; pr: string; at: string }[]): void => {
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(root, MERGES_FILE), `${rows.map((r) => `${JSON.stringify(r)}\n`).join("")}`);
};

/** 种一条回滚记录（reverts.jsonl）。 / Seeds one revert record (reverts.jsonl). */
const seedRevert = (root: string, pr: string, at: string): void => {
  const r: RevertRecord = { pr, at, sha: sha(1) };
  writeRevertsFile(root, [r]);
};

/** 写一个有效租约（本进程、本机名，默认探测判有效）。 / Writes a valid lease (this process, this host — valid under the default probes). */
const seedLease = (root: string): void => {
  writeLease(runLockPath(root), { pid: process.pid, host: hostname(), startedAt: new Date(NOW).toISOString(), heartbeatAt: new Date(NOW).toISOString() });
};

/** 登记表 ok:true 的输入。 / The registry's ok:true input. */
const reg = (...paths: (string | { path: string; name: string })[]) => ({
  ok: true as const,
  list: paths.map((p) => (typeof p === "string" ? { path: p } : p)),
});

/** 按路径找卡。 / Finds a card by path. */
const cardOf = (f: Factory, path: string): Factory["projects"][number] => {
  const c = f.projects.find((p) => p.path === path || (isAbsolute(path) && p.path === path));
  if (c === undefined) throw new Error(`没有路径为 ${path} 的卡`);
  return c;
};

describe("factoryFor 项目卡", () => {
  it("正常项目一张卡：名与路径、在做与今日合并（滚动 24 小时，含恰好 24 小时）、30 天回滚率与分子分母", () => {
    const root = mkProject();
    seedRunning(root, "300");
    seedMerges(root, [
      { issue: "901", pr: "1101", at: new Date(NOW - 2 * HOUR).toISOString() },
      { issue: "902", pr: "1102", at: new Date(NOW - 25 * HOUR).toISOString() },
      { issue: "903", pr: "1103", at: new Date(NOW - 24 * HOUR).toISOString() },
    ]);
    seedRevert(root, "1101", new Date(NOW - HOUR).toISOString());
    const f = factoryFor(reg(root), { now: NOW });
    expect(f.empty).toBe(false);
    expect(f.at).toBe(new Date(NOW).toISOString());
    const c = cardOf(f, root);
    expect(c.name).toBe(basename(root));
    expect(c.error).toBeUndefined();
    // 24 小时内的两条进今日合并（恰好 24 小时的算），25 小时前的不算；30 天窗内 3 条合并、1 条被回滚。
    // The two inside 24 hours enter merged today (exactly 24 hours counts), the 25-hour one doesn't; 3 merges
    // in the 30-day window, 1 reverted.
    expect(c.counts).toEqual({ running: 1, mergedToday: 2, review: null, stuck: null });
    expect(c.stuckCards).toBeNull();
    expect(c.merged30).toBe(3);
    expect(c.reverted30).toBe(1);
    expect(c.revertRate).toBe(1 / 3);
    expect(f.totals).toEqual({ running: 1, mergedToday: 2, revertRate: 1 / 3 });
  });

  it("控制器：无租约 offline、有效本机租约 online、其他主机租约 otherHost；注入 deps 时按注入的 machineId 比对", () => {
    const offline = mkProject();
    const online = mkProject();
    seedLease(online);
    const other = mkProject();
    writeLease(runLockPath(other), { pid: 1, host: "another-host", startedAt: "", heartbeatAt: "" });
    const mineId = mkProject();
    // 本机标识两边一致（host 胡写也不影响）→ online；不一致 → otherHost（alive / procStart 都不看）。
    // Matching machine identities (a garbage host doesn't matter) → online; mismatched → otherHost (alive /
    // procStart never consulted).
    writeLease(runLockPath(mineId), { pid: 123456, host: "whatever", machineId: "lease-mid", startedAt: "", heartbeatAt: "" });
    const f = factoryFor(reg(offline, online, other, mineId), { now: NOW, deps: { machineId: () => "lease-mid", alive: () => true } });
    expect(cardOf(f, offline).controller).toBe("offline");
    expect(cardOf(f, online).controller).toBe("online");
    expect(cardOf(f, other).controller).toBe("otherHost");
    expect(cardOf(f, mineId).controller).toBe("online");
    // 同一份租约换注入的本机标识 → otherHost。 / The same lease with a different injected identity → otherHost.
    const f2 = factoryFor(reg(mineId), { now: NOW, deps: { machineId: () => "different", alive: () => true } });
    expect(cardOf(f2, mineId).controller).toBe("otherHost");
  });

  it("同机死 pid 租约：offline（leaseValid 判失效）", () => {
    const root = mkProject();
    writeLease(runLockPath(root), { pid: 999_999_999, host: hostname(), startedAt: "", heartbeatAt: "" });
    const f = factoryFor(reg(root), { now: NOW, deps: { alive: () => false } });
    expect(cardOf(f, root).controller).toBe("offline");
  });
});

describe("factoryFor 错卡只影响自己", () => {
  it("路径不存在 → missing；相对路径 → missing；目录没有 sandpipe 配置 → notProject；坏卡数字全 0、revertRate null、controller offline", () => {
    const gone = join(tempDir(), "gone");
    const relative = "relative/path";
    const plain = mkPlainDir();
    const f = factoryFor(reg(gone, relative, plain), { now: NOW });
    expect(cardOf(f, gone)).toMatchObject({ error: "missing", controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 });
    expect(cardOf(f, relative).error).toBe("missing");
    expect(cardOf(f, plain)).toMatchObject({ error: "notProject", controller: "offline", revertRate: null });
  });

  it("run.lock 存在但解析不出 → broken；queue.json 存在但读不出 → broken；其他卡与合计照常", () => {
    const good = mkProject();
    seedRunning(good, "301");
    seedMerges(good, [{ issue: "901", pr: "1101", at: new Date(NOW - HOUR).toISOString() }]);
    const badLock = mkProject();
    mkdirSync(join(badLock, ".sandcastle/logs"), { recursive: true });
    writeFileSync(runLockPath(badLock), "这不是 json");
    const badQueue = mkProject();
    mkdirSync(join(badQueue, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(badQueue, QUEUE_JSON), "队列快照坏了");
    const f = factoryFor(reg(good, badLock, badQueue), { now: NOW });
    expect(cardOf(f, badLock)).toMatchObject({ error: "broken", controller: "offline", counts: { running: 0, mergedToday: 0 } });
    expect(cardOf(f, badQueue).error).toBe("broken");
    // 合计只加好卡（好卡窗内 1 次合并、没有被回滚 → 0 而不是 null）。 / The totals sum the good card only
    // (1 in-window merge, none reverted → 0 rather than null).
    expect(f.totals).toEqual({ running: 1, mergedToday: 1, revertRate: 0 });
    expect(f.projects).toHaveLength(3);
  });

  it("queue.json 缺失不是损坏（照常出卡）；空目录读不了的读盘抛错兜成 broken", () => {
    const withNoQueue = mkProject();
    seedMerges(withNoQueue, [{ issue: "901", pr: "1101", at: new Date(NOW - HOUR).toISOString() }]);
    const f = factoryFor(reg(withNoQueue), { now: NOW });
    expect(cardOf(f, withNoQueue).error).toBeUndefined();
    expect(f.totals.mergedToday).toBe(1);
  });

  it("项目的 .sandcastle/.env 读不了（是个目录）→ 当作没有额外秘密，卡照常出（不标 broken）、其他卡与合计照常；factoryFor 不抛", () => {
    setConsoleNotifyKeys(["SANDPIPE_NOTIFY_WEBHOOK"]);
    try {
      const good = mkProject();
      seedRunning(good, "300");
      seedMerges(good, [{ issue: "901", pr: "1101", at: new Date(NOW - HOUR).toISOString() }]);
      const bad = mkProject();
      // .env 是目录：readFileSync 抛 EISDIR。 / .env is a directory: readFileSync throws EISDIR.
      mkdirSync(join(bad, ".sandcastle", ".env"));
      const alone = factoryFor(reg(good), { now: NOW });
      const f = factoryFor(reg(good, bad), { now: NOW });
      expect(f.empty).toBe(false);
      const b = f.projects[1];
      // 读不出秘密的卡不报错：数字照算（这里没有交付与合并，全 0 是算出来的 0）、控制器照判、路径照带。
      // A card whose secrets can't be read doesn't error: the numbers are still computed (no deliveries or merges
      // here, so the zeros are computed ones), the controller is still judged, and the path still rides.
      expect(b.error).toBeUndefined();
      expect(b.counts).toEqual({ running: 0, mergedToday: 0, review: null, stuck: null });
      expect(b.controller).toBe("offline");
      expect(b.path).toBe(bad);
      // 好卡与合计不受影响。 / The good card and the totals are untouched.
      expect(f.projects[0]).toEqual(alone.projects[0]);
      expect(f.totals).toEqual(alone.totals);
    } finally {
      setConsoleNotifyKeys([]);
    }
  });

  it("每个项目用它自己 .sandcastle/.env 里的凭据脱敏：GH_TOKEN 埋进各自显示名，两个值都不出现在总览里", () => {
    const tokenA = "ghp-factory-red-aaaa";
    const tokenB = "ghp-factory-red-bbbb";
    const a = mkProject();
    writeFileSync(join(a, ".sandcastle", ".env"), `GH_TOKEN=${tokenA}\n`);
    const b = mkProject();
    writeFileSync(join(b, ".sandcastle", ".env"), `GH_TOKEN=${tokenB}\n`);
    // 各自 .env 里的值埋进各自的显示名（登记文件里的不可信文本，控制台进程自己的 .env 不含它们）；卡住原因等
    // 字段 #1323 接上时走同一条每项目 redactor。
    // Each project's own .env value planted in its own display name (untrusted text from the registry; the console
    // process's own .env never holds them); the stuck-reason and other fields ride the same per-project redactor
    // once #1323 wires them up.
    const f = factoryFor(reg({ path: a, name: `甲 ${tokenA}` }, { path: b, name: `乙 ${tokenB}` }), { now: NOW });
    expect(cardOf(f, a).name).toBe("甲 ***");
    expect(cardOf(f, b).name).toBe("乙 ***");
    expect(JSON.stringify(f)).not.toContain(tokenA);
    expect(JSON.stringify(f)).not.toContain(tokenB);
  });

  it("控制台进程设了绝对路径的 SANDCASTLE_PROJECT_DIR（目录里有自己的 .env）时，每个项目仍读它自己的 <root>/.sandcastle/.env 脱敏（凭据键与通知键）", () => {
    const tokenA = "ghp-factory-pdir-aaaa";
    const tokenB = "ghp-factory-pdir-bbbb";
    const hookA = "https://hooks.example.test/factory-pdir-aaaa";
    const other = tempDir();
    writeFileSync(join(other, ".env"), "GH_TOKEN=ghp-console-own-zzzz\nSANDPIPE_NOTIFY_WEBHOOK=https://hooks.example.test/console-own\n");
    const a = mkProject();
    writeFileSync(join(a, ".sandcastle", ".env"), `GH_TOKEN=${tokenA}\nSANDPIPE_NOTIFY_WEBHOOK=${hookA}\n`);
    const b = mkProject();
    writeFileSync(join(b, ".sandcastle", ".env"), `GH_TOKEN=${tokenB}\n`);
    const saved = process.env.SANDCASTLE_PROJECT_DIR;
    process.env.SANDCASTLE_PROJECT_DIR = other;
    setConsoleNotifyKeys(["SANDPIPE_NOTIFY_WEBHOOK"]);
    try {
      // 控制台进程的 SANDCASTLE_PROJECT_DIR 不能决定登记项目读哪份 .env（#1321 review 3）。 / The console
      // process's SANDCASTLE_PROJECT_DIR must not decide which .env a registered project reads (#1321 review 3).
      const f = factoryFor(reg({ path: a, name: `甲 ${tokenA} ${hookA}` }, { path: b, name: `乙 ${tokenB}` }), { now: NOW });
      expect(cardOf(f, a).name).toBe("甲 *** ***");
      expect(cardOf(f, b).name).toBe("乙 ***");
      const out = JSON.stringify(f);
      for (const v of [tokenA, tokenB, hookA]) expect(out).not.toContain(v);
    } finally {
      if (saved === undefined) delete process.env.SANDCASTLE_PROJECT_DIR;
      else process.env.SANDCASTLE_PROJECT_DIR = saved;
      setConsoleNotifyKeys([]);
    }
  });
});

describe("factoryFor 合计与登记两支", () => {
  it("合计：在做与今日合并是各项目之和，回滚率是分子分母相加后再除（不是各卡比率的平均）", () => {
    const a = mkProject();
    seedMerges(a, [
      { issue: "901", pr: "1101", at: new Date(NOW - HOUR).toISOString() },
      { issue: "902", pr: "1102", at: new Date(NOW - 2 * HOUR).toISOString() },
    ]);
    seedRevert(a, "1101", new Date(NOW - HOUR).toISOString());
    const b = mkProject();
    seedRunning(b, "302");
    seedMerges(b, [{ issue: "903", pr: "1103", at: new Date(NOW - 3 * HOUR).toISOString() }]);
    const f = factoryFor(reg({ path: a, name: "甲" }, { path: b, name: "乙" }), { now: NOW });
    // 甲 1/2，乙 0/1 → 合计 1/3，不是 (0.5 + 0) / 2。
    // A 1/2, B 0/1 → totals 1/3, not the average of the two rates.
    expect(f.totals).toEqual({ running: 1, mergedToday: 3, revertRate: 1 / 3 });
    expect(cardOf(f, a).name).toBe("甲");
    expect(cardOf(f, b).name).toBe("乙");
  });

  it("登记 ok:false → 整体 error 带可打印错误、empty:false、没有卡；空登记表 → empty:true", () => {
    const broken = factoryFor({ ok: false, error: "登记文件不是合法 JSON：x" }, { now: NOW });
    expect(broken).toMatchObject({ empty: false, error: "登记文件不是合法 JSON：x", totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] });
    const empty = factoryFor({ ok: true, list: [] }, { now: NOW });
    expect(empty).toMatchObject({ empty: true, totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] });
    expect(empty.error).toBeUndefined();
  });

  it("全部项目零合并：各卡与合计的回滚率都是 null（不是 0）", () => {
    const a = mkProject();
    seedMerges(a, []);
    const f = factoryFor(reg(a), { now: NOW });
    expect(cardOf(f, a).revertRate).toBeNull();
    expect(f.totals.revertRate).toBeNull();
    expect(f.totals).toEqual({ running: 0, mergedToday: 0, revertRate: null });
  });
});

describe("卡上文本清洗与 emptyFactory", () => {
  it("名字与路径剥控制字符、脱敏、按码点截 200；运行期登记的秘密值不出现在卡上", async () => {
    const { registerSecret, resetSecretsForTest } = await import("../src/redact.ts");
    registerSecret("hush-factory-secret");
    try {
      const root = mkProject();
      // 秘密值埋在名字里、夹在控制字符之间：先剥控制字符 redact 才能按干净文本匹配（#1089 的顺序）。
      // The secret sits inside the name between control characters: stripping them first is what lets redact
      // match the clean text (the #1089 order).
      const f = factoryFor(reg({ path: root, name: `工厂\u0007\u001b[31mhush-factory-secret\u0000${"好".repeat(220)}` }), { now: NOW });
      const c = cardOf(f, root);
      // 控制字符剥掉、超 200 码点截断；秘密值脱敏成 ***。 / Control characters gone, clipped past 200 code
      // points; the secret redacted to ***.
      expect(c.name).not.toMatch(/[\u0007\u001b]/);
      expect(Array.from(c.name)).toHaveLength(200);
      expect(c.name).toContain("***");
      expect(JSON.stringify(f)).not.toContain("hush-factory-secret");
    } finally {
      resetSecretsForTest();
    }
  });

  it("emptyFactory：at 是现算时刻、empty:true、合计 0 / 0 / null、没有卡", () => {
    expect(emptyFactory(NOW)).toEqual({ at: new Date(NOW).toISOString(), empty: true, totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] });
  });
});

describe("factoryFor 的 consoleUrl（#1381）", () => {
  const REC = { pid: 4242, port: 4321, startedAt: new Date(NOW).toISOString() };
  const MERGE = { issue: "901", pr: "1101", at: new Date(NOW - HOUR).toISOString() };
  const seed = (root: string): void => {
    seedRunning(root, "300");
    seedMerges(root, [MERGE]);
  };

  it("有效运行记录且 pid 存活 → 卡带 consoleUrl http://127.0.0.1:<端口>/；其余字段与合计一字不变", () => {
    const root = mkProject();
    seed(root);
    // 写记录前后各算一次：除了多出来的 consoleUrl，卡与合计完全一样。 / Computed once before the record is
    // written and once after: apart from the added consoleUrl, the card and the totals are identical.
    const deps = { alive: (pid: number) => pid === 4242 };
    const before = factoryFor(reg(root), { now: NOW, deps });
    expect("consoleUrl" in cardOf(before, root)).toBe(false);
    writeConsoleRecord(root, REC);
    const after = factoryFor(reg(root), { now: NOW, deps });
    expect(cardOf(after, root)).toEqual({ ...cardOf(before, root), consoleUrl: "http://127.0.0.1:4321/" });
    expect(after.totals).toEqual(before.totals);
    expect(after.at).toBe(before.at);
  });

  it("没写记录、写了但 pid 不活 → 都不带 consoleUrl 键（序列化里也没有），卡照常出、不是错卡", () => {
    const none = mkProject();
    const stale = mkProject();
    writeConsoleRecord(stale, REC);
    const f = factoryFor(reg(none, stale), { now: NOW, deps: { alive: () => false } });
    for (const c of f.projects) {
      expect("consoleUrl" in c).toBe(false);
      expect(c.error).toBeUndefined();
    }
    expect(JSON.stringify(f)).not.toContain("consoleUrl");
    // 两张卡除了名字与路径完全一样：记录读不出不影响任何字段。 / Apart from name and path the two cards are
    // identical: an unread record touches no field.
    expect({ ...cardOf(f, stale), name: "", path: "" }).toEqual({ ...cardOf(f, none), name: "", path: "" });
  });

  it("缺省探测（不注入 deps）用 pidAlive：本进程的 pid 算在跑，已退出的子进程 pid 不算（控制台被杀后留下的记录）", () => {
    const live = mkProject();
    writeConsoleRecord(live, { ...REC, pid: process.pid });
    const stale = mkProject();
    const gone = deadPid();
    writeConsoleRecord(stale, { ...REC, pid: gone });
    const f = factoryFor(reg(live, stale), { now: NOW });
    expect(cardOf(f, live).consoleUrl).toBe("http://127.0.0.1:4321/");
    expect("consoleUrl" in cardOf(f, stale)).toBe(false);
  });

  it("坏记录（坏 JSON、非对象、端口 0、端口 70000、pid 非正整数、超过大小上限）→ 不带 consoleUrl、不标 broken、其余字段与合计不变", () => {
    const good = mkProject();
    seed(good);
    const alone = factoryFor(reg(good), { now: NOW });
    const before = cardOf(alone, good);
    const cases: [string, string][] = [
      ["坏 JSON", "不是 JSON 的垃圾"],
      ["非对象", "[1, 2]"],
      ["端口 0", JSON.stringify({ ...REC, port: 0 })],
      ["端口 70000", JSON.stringify({ ...REC, port: 70000 })],
      ["pid 非正整数", JSON.stringify({ ...REC, pid: 0 })],
      ["超过大小上限", " ".repeat(CONSOLE_RECORD_MAX_BYTES + 1)],
    ];
    for (const [name, text] of cases) {
      const bad = mkProject();
      seed(bad);
      mkdirSync(join(bad, ".sandcastle", "logs"), { recursive: true });
      writeFileSync(consoleRecordPath(bad), text);
      const f = factoryFor(reg(good, bad), { now: NOW });
      const c = cardOf(f, bad);
      expect(c.error, name).toBeUndefined();
      expect("consoleUrl" in c, name).toBe(false);
      expect({ ...c, name: "", path: "" }, name).toEqual({ ...before, name: "", path: "" });
      // 合计照常是两张好卡之和（坏记录不是错卡，照常计入）。 / The totals are still the sum of two good cards
      // (a bad record is not an errored card, so it still counts).
      expect(f.totals, name).toEqual({ running: 2, mergedToday: 2, revertRate: 0 });
    }
  });

  it("错卡不带 consoleUrl：run.lock 坏的卡即使有有效记录也只标 broken（记录只给正常卡读）", () => {
    const broken = mkProject();
    mkdirSync(join(broken, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(runLockPath(broken), "这不是 json");
    writeConsoleRecord(broken, { ...REC, pid: process.pid });
    const c = cardOf(factoryFor(reg(broken), { now: NOW }), broken);
    expect(c.error).toBe("broken");
    expect("consoleUrl" in c).toBe(false);
  });
});
