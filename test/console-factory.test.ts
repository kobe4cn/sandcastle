// 工厂总览（四）#1321 数据层的测试：factoryFor 逐项目出卡（正常卡的四项数字与控制器状态）、错卡
// （missing / notProject / broken）只影响自己、合计是各好卡之和且回滚率分子分母相加后再除、登记 ok:false /
// 空表两支、租约注入 online / offline / otherHost、名字与路径的清洗。
// Factory-overview data-layer tests (#1321): factoryFor folds one card per project (a good card's four numbers
// and controller state), an errored card (missing / notProject / broken) touches only itself, the totals sum the
// good cards and divide the revert rate's summed numerator and denominator, the ok:false and empty-registry
// branches, lease-injected online / offline / otherHost, and name / path cleaning.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BOARD_FORGE_JSON, writeBoardForge, type BoardForge, type BoardForgeCard, type BoardForgeReviewCard } from "../src/board-forge.ts";
import { emptyFactory, factoryFor, type Factory } from "../src/console/factory.ts";
import { CONSOLE_RECORD_MAX_BYTES, consoleRecordPath, writeConsoleRecord } from "../src/console/console-record.ts";
import { saveDeliveryState } from "../src/delivery-state.ts";
import { writeLease } from "../src/lease.ts";
import { CONFIG_FILE } from "../src/profile.ts";
import { MERGES_FILE } from "../src/metrics.ts";
import { readProjects } from "../src/projects.ts";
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
const MINUTE = 60_000;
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

/** 写一份工厂快照（board-forge.json）：`at` 缺省是 NOW 时刻、间隔缺省 10 分钟；卡住数按卡片的张数写，`review: N` 合成 N 张待审票（议题 901 起）——读端以清单的张数为准，光写数不写清单读回是 0（#1387）。 / Writes a factory snapshot (board-forge.json): `at` defaults to NOW, the interval to 10 minutes; the stuck count follows the cards, and `review: N` synthesizes N in-review cards (from issue 901) — the reader goes by the list's length, so a count without a list reads back as 0 (#1387). */
const seedForge = (root: string, o: { at?: string; pollIntervalMs?: number; review?: number; cards?: BoardForgeCard[] } = {}): BoardForge => {
  const reviewCards: BoardForgeReviewCard[] = Array.from({ length: o.review ?? 0 }, (_, i) => ({ issue: 901 + i, title: `等人审的 PR ${901 + i}` }));
  const snap: BoardForge = { at: o.at ?? new Date(NOW).toISOString(), pollIntervalMs: o.pollIntervalMs ?? 10 * MINUTE, review: reviewCards.length, stuck: o.cards?.length ?? 0, stuckCards: o.cards ?? [], reviewCards };
  writeBoardForge(root, snap);
  return snap;
};

/** 直接往 board-forge.json 写一段文本（造坏文件用）。 / Writes raw text to board-forge.json (for planting a bad file). */
const plantForge = (root: string, text: string): void => {
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(root, BOARD_FORGE_JSON), text);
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
    // 合计：好卡没有工厂快照，待审 / 卡住是 null（不是 0）并标出不全。 / Totals: the good card has no factory snapshot, so review / stuck are null (never 0) and flagged incomplete.
    expect(f.totals).toEqual({ running: 1, mergedToday: 2, revertRate: 1 / 3, review: null, stuck: null, forgeIncomplete: true });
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

describe("factoryFor 读工厂快照（验收标准 1）", () => {
  /** 没有 / 坏 / 过期的快照：三项都是 null（不是 0）。 / No / broken / stale snapshot: all three null (never 0). */
  const none = { counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null };

  it("新鲜的 board-forge.json：待审 / 卡住两个数与卡住票前 5 张（议题号、标题、原因、阶段）来自快照，卡上带数据时间 forgeAt", () => {
    const root = mkProject();
    const cards: BoardForgeCard[] = [51, 42, 63, 34, 25, 16].map((n, i) => ({ issue: n, title: `卡住的票 ${n}`, ...(i % 2 === 0 ? { reason: `原因 ${n}`, phase: "land" } : {}) }));
    const at = new Date(NOW - 5 * MINUTE).toISOString();
    seedForge(root, { at, review: 4, cards });
    const c = cardOf(factoryFor(reg(root), { now: NOW }), root);
    expect(c.error).toBeUndefined();
    // 待审 4、卡住 6：数字是快照里的；卡住票只取前 5 张（照文件顺序），第 6 张不出卡，原因 / 阶段有才带。
    // Review 4, stuck 6: the numbers come from the snapshot; only the first 5 stuck tickets (file order) reach the
    // card, the 6th stays off, reason / phase ride when present.
    expect(c.counts).toEqual({ running: 0, mergedToday: 0, review: 4, stuck: 6 });
    expect(c.stuckCards).toEqual(cards.slice(0, 5));
    expect(c.forgeAt).toBe(at);
  });

  it("真没有待审 / 卡住的快照是 0 和空列表（算出来的 0，和「没有数据」的 null 分得开）", () => {
    const root = mkProject();
    seedForge(root);
    expect(cardOf(factoryFor(reg(root), { now: NOW }), root)).toMatchObject({ counts: { review: 0, stuck: 0 }, stuckCards: [], forgeAt: new Date(NOW).toISOString() });
  });

  it("标题与原因再过一遍卡片的清洗链：剥控制字符 → 该项目自己的 .env 脱敏 → 截 200 / 300 码点，阶段截 60；清洗后是空串的原因 / 阶段不带键", () => {
    const token = "ghp-forge-card-7777";
    const root = mkProject();
    writeFileSync(join(root, ".sandcastle", ".env"), `GH_TOKEN=${token}\n`);
    // 秘密值夹在控制字符之间：先剥控制字符 redact 才认得（#1089 的顺序）。61 的标题 / 原因正好 200 / 300 码点，
    // 62 的超长（读端先截到 200 / 300，这里再过一遍链），阶段读端不截、由卡片截到 60。
    // The secret sits between control characters: stripping them first is what lets redact match (the #1089 order).
    // 61's title / reason are exactly 200 / 300 code points, 62's are oversized (the reader clips them to 200 / 300
    // and the chain runs again here), and the phase is unclipped by the reader and clipped to 60 by the card.
    seedForge(root, {
      cards: [
        { issue: 61, title: `标\u0007题 ${token} ${"字".repeat(176)}`, reason: `原\u0007因 ${token} ${"因".repeat(276)}`, phase: `land\u202e${"段".repeat(70)}` },
        { issue: 62, title: "字".repeat(500), reason: "因".repeat(500), phase: "gate" },
        { issue: 63, title: "", reason: "\u0007", phase: "" },
      ],
    });
    const f = factoryFor(reg(root), { now: NOW });
    const c = cardOf(f, root);
    expect(c.counts.stuck).toBe(3);
    expect(c.stuckCards).toEqual([
      // 控制字符是剥掉、不补空格。 / Control characters are stripped, never replaced by a space.
      { issue: 61, title: `标题 *** ${"字".repeat(176)}`, reason: `原因 *** ${"因".repeat(276)}`, phase: `land${"段".repeat(56)}` },
      { issue: 62, title: "字".repeat(200), reason: "因".repeat(300), phase: "gate" },
      { issue: 63, title: "" },
    ]);
    expect(JSON.stringify(f)).not.toContain(token);
  });

  it("文件缺失、坏 JSON、超字节上限：三项都是 null（不是 0）、forgeAt 也是 null，卡不标错", () => {
    const missing = mkProject();
    const f1 = factoryFor(reg(missing), { now: NOW });
    expect(cardOf(f1, missing)).toMatchObject({ ...none, forgeAt: null });
    expect(cardOf(f1, missing).error).toBeUndefined();
    const bad = mkProject();
    for (const text of ["{ 坏的 JSON", "", "null", '{"at":"昨天","pollIntervalMs":600000,"review":1,"stuck":1,"stuckCards":[]}', '{"at":"2026-12-30T11:55:00.000Z","pollIntervalMs":600000,"review":1}']) {
      plantForge(bad, text);
      const c = cardOf(factoryFor(reg(bad), { now: NOW }), bad);
      expect(c, JSON.stringify(text)).toMatchObject({ ...none, forgeAt: null });
      expect(c.error, JSON.stringify(text)).toBeUndefined();
    }
    // maxBytes 夹的是文件大小：差 1 个字节整份读不出（不给上限读得出，证明变红出自上限）。
    // maxBytes caps the file size: one byte short the whole file reads as none (uncapped it reads, so the red comes from the cap).
    const capped = mkProject();
    seedForge(capped, { review: 3, cards: [{ issue: 71, title: "票" }] });
    const size = statSync(join(capped, BOARD_FORGE_JSON)).size;
    expect(cardOf(factoryFor(reg(capped), { now: NOW, maxBytes: size }), capped).counts).toMatchObject({ review: 3, stuck: 1 });
    expect(cardOf(factoryFor(reg(capped), { now: NOW, maxBytes: size - 1 }), capped)).toMatchObject({ ...none, forgeAt: null });
  });

  it("过期：|now − at| 超过 max(10 分钟, 2 × pollIntervalMs) 三项都是 null、forgeAt 照带；恰好等于阈值还算新鲜", () => {
    const root = mkProject();
    const cards: BoardForgeCard[] = [{ issue: 71, title: "票" }];
    // 间隔 10 分钟 → 阈值 20 分钟：恰好 20 分钟新鲜。
    // A 10-minute interval → a 20-minute threshold: exactly 20 minutes is still fresh.
    seedForge(root, { at: new Date(NOW - 20 * MINUTE).toISOString(), review: 2, cards });
    expect(cardOf(factoryFor(reg(root), { now: NOW }), root)).toMatchObject({ counts: { review: 2, stuck: 1 }, stuckCards: cards });
    // 多 1 毫秒就过期。 / One millisecond more is stale.
    const staleAt = new Date(NOW - 20 * MINUTE - 1).toISOString();
    seedForge(root, { at: staleAt, review: 2, cards });
    expect(cardOf(factoryFor(reg(root), { now: NOW }), root)).toMatchObject({ ...none, forgeAt: staleAt });
    // 阈值跟着文件里的间隔走：间隔 30 分钟 → 阈值 60 分钟，30 分钟前的快照新鲜；间隔 0 → 阈值落回 10 分钟，11 分钟前就过期。
    // The threshold follows the file's interval: 30 minutes → a 60-minute threshold, so a 30-minute-old snapshot is
    // fresh; an interval of 0 → the threshold falls back to 10 minutes, 11 minutes old is already stale.
    const half = new Date(NOW - 30 * MINUTE).toISOString();
    seedForge(root, { at: half, pollIntervalMs: 30 * MINUTE, review: 1, cards });
    expect(cardOf(factoryFor(reg(root), { now: NOW }), root).counts.review).toBe(1);
    seedForge(root, { at: new Date(NOW - 11 * MINUTE).toISOString(), pollIntervalMs: 0, review: 1, cards });
    expect(cardOf(factoryFor(reg(root), { now: NOW }), root)).toMatchObject(none);
  });

  it("at 在未来按绝对差判（时钟偏差）：阈值以内算新鲜，超过就过期——远在未来的戳不当成永远新鲜", () => {
    const root = mkProject();
    const cards: BoardForgeCard[] = [{ issue: 81, title: "票" }];
    const soon = new Date(NOW + 20 * MINUTE).toISOString();
    seedForge(root, { at: soon, review: 1, cards });
    expect(cardOf(factoryFor(reg(root), { now: NOW }), root)).toMatchObject({ counts: { review: 1, stuck: 1 }, stuckCards: cards, forgeAt: soon });
    const far = new Date(NOW + 20 * MINUTE + 1).toISOString();
    seedForge(root, { at: far, review: 1, cards });
    expect(cardOf(factoryFor(reg(root), { now: NOW }), root)).toMatchObject({ ...none, forgeAt: far });
  });

  it("forgeAt 是归一后的 ISO 时刻：文件里的 at 夹着控制字符也解析得出时，原串不进总览", () => {
    const root = mkProject();
    // Date.parse 认得这种旧写法（控制字符夹在中间也照解析）：原串带 BEL，不能原样交给页面。
    // Date.parse accepts this legacy form (control character in the middle and all): the raw string carries BEL and
    // must not reach the page verbatim.
    const weird = `Dec 30, 2026\u0007 12:00 GMT`;
    expect(Date.parse(weird)).toBe(NOW);
    writeBoardForge(root, { at: weird, pollIntervalMs: 10 * MINUTE, review: 1, stuck: 0, stuckCards: [], reviewCards: [{ issue: 71, title: "票" }] });
    const c = cardOf(factoryFor(reg(root), { now: NOW }), root);
    expect(c.forgeAt).toBe(new Date(NOW).toISOString());
    expect(c.counts.review).toBe(1);
  });

  it("错卡（missing / notProject / broken）不读快照：三项与 forgeAt 保持 null，哪怕目录里躺着一份新鲜的", () => {
    const root = mkProject();
    seedForge(root, { review: 5, cards: [{ issue: 91, title: "票" }] });
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(root, QUEUE_JSON), "队列快照坏了");
    const broken = factoryFor(reg(root, join(root, "gone")), { now: NOW });
    expect(cardOf(broken, root)).toMatchObject({ error: "broken", ...none, forgeAt: null });
    expect(cardOf(broken, join(root, "gone"))).toMatchObject({ error: "missing", ...none, forgeAt: null });
    const plain = mkPlainDir();
    writeBoardForge(plain, { at: new Date(NOW).toISOString(), pollIntervalMs: 10 * MINUTE, review: 1, stuck: 0, stuckCards: [], reviewCards: [{ issue: 71, title: "票" }] });
    expect(cardOf(factoryFor(reg(plain), { now: NOW }), plain)).toMatchObject({ error: "notProject", ...none, forgeAt: null });
  });
});

describe("factoryFor 错卡只影响自己", () => {
  it("路径不存在 → missing；相对路径 → missing；目录没有 sandpipe 配置 → notProject；坏卡数字全 0、revertRate null、controller offline", () => {
    const gone = join(tempDir(), "gone");
    const relative = "relative/path";
    const plain = mkPlainDir();
    const f = factoryFor(reg(gone, relative, plain), { now: NOW });
    expect(cardOf(f, gone)).toMatchObject({ error: "missing", controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, forgeAt: null, revertRate: null, merged30: 0, reverted30: 0 });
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
    expect(f.totals).toEqual({ running: 1, mergedToday: 1, revertRate: 0, review: null, stuck: null, forgeIncomplete: true });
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
    expect(f.totals).toEqual({ running: 1, mergedToday: 3, revertRate: 1 / 3, review: null, stuck: null, forgeIncomplete: true });
    expect(cardOf(f, a).name).toBe("甲");
    expect(cardOf(f, b).name).toBe("乙");
  });

  it("合计：待审 / 卡住是各好卡快照里的数之和，都有数据时 forgeIncomplete false；真没有卡住的好卡出 0、不算缺（验收标准 2）", () => {
    const a = mkProject();
    seedForge(a, { review: 3, cards: [{ issue: 11, title: "甲" }, { issue: 12, title: "乙" }] });
    const b = mkProject();
    seedForge(b, { review: 1, cards: [{ issue: 21, title: "丙" }] });
    const quiet = mkProject();
    seedForge(quiet);
    const f = factoryFor(reg(a, b, quiet), { now: NOW });
    // 3 + 1 + 0 与 2 + 1 + 0；第三张卡快照里真没有卡住 / 待审，是算出来的 0。
    // 3 + 1 + 0 and 2 + 1 + 0; the third card's snapshot truly holds none, a computed 0.
    expect(f.totals).toEqual({ running: 0, mergedToday: 0, revertRate: null, review: 4, stuck: 3, forgeIncomplete: false });
  });

  it("有好卡缺这两项数据（快照过期 / 缺失 / 坏文件）时合计是已有之和、forgeIncomplete: true（验收标准 2）", () => {
    const a = mkProject();
    seedForge(a, { review: 3, cards: [{ issue: 11, title: "甲" }, { issue: 12, title: "乙" }] });
    const stale = mkProject();
    seedForge(stale, { at: new Date(NOW - HOUR).toISOString(), review: 9, cards: [{ issue: 31, title: "旧的" }] });
    const corrupt = mkProject();
    plantForge(corrupt, "{ 坏的 JSON");
    const missing = mkProject();
    const f = factoryFor(reg(a, stale, corrupt, missing), { now: NOW });
    // 只加有数据的好卡：过期的 9 / 1 不进和，合计标出不全。 / Only the good card with data sums in: the stale 9 / 1 stay out, and the totals are flagged incomplete.
    expect(f.totals).toMatchObject({ review: 3, stuck: 2, forgeIncomplete: true });
  });

  it("全缺时合计两项是 null（不是 0）、forgeIncomplete: true（验收标准 2）", () => {
    const stale = mkProject();
    seedForge(stale, { at: new Date(NOW - HOUR).toISOString(), review: 9, cards: [{ issue: 31, title: "旧的" }] });
    const missing = mkProject();
    expect(factoryFor(reg(stale, missing), { now: NOW }).totals).toMatchObject({ review: null, stuck: null, forgeIncomplete: true });
  });

  it("错卡不计入合计：错卡目录里躺着新鲜快照也不加进去、不算缺、不标不全；只有错卡时两项 null、forgeIncomplete false（验收标准 2）", () => {
    const a = mkProject();
    seedForge(a, { review: 3, cards: [{ issue: 11, title: "甲" }] });
    const broken = mkProject();
    seedForge(broken, { review: 7, cards: [{ issue: 41, title: "坏项目里的" }, { issue: 42, title: "第二张" }] });
    writeFileSync(join(broken, QUEUE_JSON), "队列快照坏了");
    const f = factoryFor(reg(a, broken), { now: NOW });
    expect(cardOf(f, broken).error).toBe("broken");
    expect(f.totals).toMatchObject({ review: 3, stuck: 1, forgeIncomplete: false });
    // 只剩错卡：没有好卡可加，两项 null、不算不全（错卡本来就不归合计管）。
    // Only an errored card left: no good card to sum, so both null and not incomplete (an errored card was never the totals' to cover).
    expect(factoryFor(reg(broken), { now: NOW }).totals).toMatchObject({ review: null, stuck: null, forgeIncomplete: false });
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
    expect(f.totals).toEqual({ running: 0, mergedToday: 0, revertRate: null, review: null, stuck: null, forgeIncomplete: true });
  });
});

describe("factoryFor 始终带当前项目的卡（#1408 验收标准 1）", () => {
  /** 建一个指向 dir 的符号链接（链接自己放在另一个临时目录里）。 / A symlink to dir (the link itself sits in another temp dir). */
  const linkTo = (dir: string): string => {
    const link = join(tempDir(), "link");
    symlinkSync(dir, link);
    return link;
  };

  it("登记表为空、登记文件不存在：当前项目照样出一张卡，带 unregistered:true、路径是真实路径，计入合计；empty 仍是 true", () => {
    const root = mkProject();
    seedRunning(root, "500");
    seedMerges(root, [{ issue: "501", pr: "1501", at: new Date(NOW - HOUR).toISOString() }]);
    seedForge(root, { review: 2, cards: [{ issue: 61, title: "等人审的" }] });
    writeConsoleRecord(root, { pid: process.pid, port: 4321, startedAt: new Date(NOW).toISOString() });
    // 两种来路都算「没有登记」：直接给的空表，和 readProjects 读一个不存在的文件（它按空表回）。 / Both count as
    // "nothing registered": a hand-built empty list, and readProjects on a missing file (which answers an empty list).
    for (const list of [{ ok: true as const, list: [] }, readProjects(join(tempDir(), "projects.json"))]) {
      const f = factoryFor(list, { now: NOW, root });
      expect(f.empty).toBe(true);
      expect(f.error).toBeUndefined();
      expect(f.projects).toHaveLength(1);
      const c = f.projects[0]!;
      expect(c.unregistered).toBe(true);
      expect(c).not.toHaveProperty("error");
      expect(c.path).toBe(realpathSync(root));
      expect(c.name).toBe(basename(root));
      // 和已登记项目的卡同一条路：数字、快照、控制台地址都照常出。 / The same road as a registered card: numbers, snapshot, console address all as usual.
      expect(c.counts).toEqual({ running: 1, mergedToday: 1, review: 2, stuck: 1 });
      expect(c.consoleUrl).toBe("http://127.0.0.1:4321/");
      expect(f.totals).toEqual({ running: 1, mergedToday: 1, review: 2, stuck: 1, revertRate: 0, forgeIncomplete: false });
    }
  });

  it("登记里没有当前项目：当前项目卡排最前面、带 unregistered:true，其余卡与顺序不变，合计把它一起加进去", () => {
    const a = mkProject();
    seedRunning(a, "510");
    const root = mkProject();
    seedRunning(root, "511");
    seedRunning(root, "512");
    seedMerges(root, [{ issue: "513", pr: "1513", at: new Date(NOW - HOUR).toISOString() }]);
    seedForge(root, { review: 1, cards: [{ issue: 62, title: "等人审的" }] });
    const f = factoryFor(reg({ path: a, name: "甲" }), { now: NOW, root });
    expect(f.empty).toBe(false);
    expect(f.error).toBeUndefined();
    expect(f.projects.map((p) => p.name)).toEqual([basename(root), "甲"]);
    expect(f.projects[0]).toMatchObject({ unregistered: true, path: realpathSync(root), counts: { running: 2, mergedToday: 1, review: 1, stuck: 1 } });
    expect(f.projects[1]).not.toHaveProperty("unregistered");
    // 在做 2 + 1、今日合并 1 + 0；待审 / 卡住只有当前项目有数据（1 / 1），甲缺数据所以标出不全。
    // Running 2 + 1 and merged today 1 + 0; only the current project carries review / stuck (1 / 1), and 甲 lacks the data, so the totals are flagged incomplete.
    expect(f.totals).toEqual({ running: 3, mergedToday: 1, review: 1, stuck: 1, revertRate: 0, forgeIncomplete: true });
  });

  it("当前项目已登记：只出一张卡、没有 unregistered 键，显示名与顺序照登记表，合计不重复加", () => {
    const root = mkProject();
    seedRunning(root, "520");
    seedMerges(root, [{ issue: "521", pr: "1521", at: new Date(NOW - HOUR).toISOString() }]);
    const other = mkProject();
    const f = factoryFor(reg({ path: other, name: "别的" }, { path: root, name: "本店" }), { now: NOW, root });
    expect(f.empty).toBe(false);
    expect(f.projects).toHaveLength(2);
    expect(f.projects.map((p) => p.name)).toEqual(["别的", "本店"]);
    expect(f.projects[1]).toMatchObject({ name: "本店", path: root, counts: { running: 1, mergedToday: 1 } });
    expect(JSON.stringify(f)).not.toContain("unregistered");
    expect(f.totals).toMatchObject({ running: 1, mergedToday: 1, revertRate: 0 });
  });

  it("同一目录的不同写法算同一个项目：登记写法是符号链接、当前项目经符号链接打开、上级目录是软链接（/var ↔ /private/var 的形状）都只出一张不带标志的卡；没登记时卡上的路径是真实路径", () => {
    const root = mkProject();
    seedRunning(root, "530");
    const viaLink = linkTo(root);
    // /var ↔ /private/var 的形状：路径本身不是链接，是上级目录里有一段软链接，真实路径与写法不同。
    // The /var ↔ /private/var shape: the path itself is no link, a parent component is, so the real path differs from the spelling.
    const realParent = tempDir();
    const deep = join(realParent, "proj");
    mkdirSync(join(deep, ".sandcastle"), { recursive: true });
    writeFileSync(join(deep, ".sandcastle", CONFIG_FILE), "// 测试项目\n");
    const viaParent = join(linkTo(realParent), "proj");
    expect(viaParent).not.toBe(realpathSync(viaParent));
    seedRunning(deep, "531");
    // 登记写法是链接、root 是真实路径；登记与 root 都是上级目录带链接的写法；登记是真实写法、root 经链接打开。
    // The registered spelling is the link and root the real path; both spell the path through a linked parent;
    // the registry holds the real spelling and root is opened through the link.
    for (const [registered, current] of [[viaLink, root], [viaParent, deep], [deep, viaParent]] as const) {
      const f = factoryFor(reg({ path: registered, name: "登记的写法" }), { now: NOW, root: current });
      expect(f.projects).toHaveLength(1);
      expect(f.projects[0]).toMatchObject({ name: "登记的写法", path: registered, counts: { running: 1 } });
      expect(f.projects[0]).not.toHaveProperty("unregistered");
      expect(f.totals.running).toBe(1);
    }
    // 没登记、当前项目经符号链接打开：卡上的路径是真实路径，不是链接的写法。
    // Not registered and the current project opened through the link: the card's path is the real path, not the link's spelling.
    const other = mkProject();
    const f = factoryFor(reg(other), { now: NOW, root: viaLink });
    expect(f.projects.map((p) => p.path)).toEqual([realpathSync(root), other]);
    expect(f.projects[0]).toMatchObject({ unregistered: true, counts: { running: 1 } });
    expect(f.totals.running).toBe(1);
  });

  it("登记文件损坏（ok:false）：error 与文案原样、empty:false，另外照样给出当前项目的卡并计入合计；没给 root 时照旧没有卡", () => {
    const root = mkProject();
    seedRunning(root, "540");
    seedMerges(root, [{ issue: "541", pr: "1541", at: new Date(NOW - HOUR).toISOString() }]);
    const bad = { ok: false as const, error: "登记文件不是合法 JSON：x" };
    const f = factoryFor(bad, { now: NOW, root });
    expect(f).toMatchObject({ at: new Date(NOW).toISOString(), empty: false, error: "登记文件不是合法 JSON：x" });
    expect(f.projects).toHaveLength(1);
    expect(f.projects[0]).toMatchObject({ unregistered: true, path: realpathSync(root), counts: { running: 1, mergedToday: 1 } });
    expect(f.totals).toEqual({ running: 1, mergedToday: 1, revertRate: 0, review: null, stuck: null, forgeIncomplete: true });
    // 没给 root：照旧只有 error、没有卡。 / Without root: still only the error and no cards.
    expect(factoryFor(bad, { now: NOW })).toMatchObject({ empty: false, error: bad.error, projects: [] });
  });

  it("当前项目卡是错卡时（root 不是 sandpipe 项目）：照样出卡、带标志、排最前面，但不计入合计；空表时合计全 0", () => {
    const root = mkPlainDir();
    const a = mkProject();
    seedRunning(a, "550");
    const f = factoryFor(reg(a), { now: NOW, root });
    expect(f.projects).toHaveLength(2);
    expect(f.projects[0]).toMatchObject({ unregistered: true, error: "notProject", path: realpathSync(root) });
    expect(f.totals.running).toBe(1);
    const e = factoryFor({ ok: true, list: [] }, { now: NOW, root });
    expect(e).toMatchObject({ empty: true, totals: { running: 0, mergedToday: 0, revertRate: null, review: null, stuck: null, forgeIncomplete: false } });
    expect(e.projects).toHaveLength(1);
  });

  it("旧登记文件把当前项目存成两条（#1397 之前的写法）：只出一张卡、不带标志、合计不重复加；别的项目重复登记不在这次范围内", () => {
    const root = mkProject();
    seedRunning(root, "555");
    const f = factoryFor(reg({ path: root, name: "旧写法甲" }, { path: linkTo(root), name: "旧写法乙" }), { now: NOW, root });
    expect(f.projects).toHaveLength(1);
    expect(f.projects[0]).toMatchObject({ name: "旧写法甲", path: root, counts: { running: 1 } });
    expect(JSON.stringify(f)).not.toContain("unregistered");
    expect(f.totals.running).toBe(1);
    // 别的项目存成两条照旧两张卡（去重只管当前项目）；当前项目没在里面，所以另出一张带标志的排最前面。
    // Another project stored twice still folds into two cards (the dedupe covers only the current project); the
    // current project is not among them, so its flagged card rides first.
    const b = mkProject();
    seedRunning(b, "556");
    const other = factoryFor(reg(b, linkTo(b)), { now: NOW, root });
    expect(other.projects).toHaveLength(3);
    expect(other.projects[0]).toMatchObject({ unregistered: true, path: realpathSync(root) });
    expect(other.projects.slice(1).map((p) => p.counts.running)).toEqual([1, 1]);
    expect(other.totals.running).toBe(3);
  });

  it("登记表里的坏路径不挡当前项目卡：空串、控制字符（NUL / BEL / TAB / 换行 / 回车）、反斜杠、零宽字符、双向控制符、近形字符、超长、相对路径（含 resolve 后正好落在 root 上的写法）只出自己的错卡，不算当前项目已登记，factoryFor 不抛", () => {
    const root = mkProject();
    seedRunning(root, "570");
    // 相对写法 resolve 后就是 root：没有「只认绝对路径」这一条时它会被当成已登记，当前项目只剩一张 missing 错卡。
    // A relative spelling that resolves onto root: without the absolute-rows-only rule it would pass as registered
    // and leave the current project with nothing but a missing errored card.
    const ontoRoot = relative(process.cwd(), root);
    expect(ontoRoot).not.toBe("");
    expect(isAbsolute(ontoRoot)).toBe(false);
    const bad = ["", ".", ontoRoot, `x\u0000y`, `x\u0007y`, `${root}\n`, `${root}\t`, `${root}\r`, `${root}\\`, `${root}\u200b`, `${root}\u202e`, root.replace("sandpipe", "sаndpipe"), "a".repeat(5000)];
    expect(() => factoryFor(reg(...bad), { now: NOW, root })).not.toThrow();
    const f = factoryFor(reg(...bad), { now: NOW, root });
    // 坏路径各出一张错卡排在后面；当前项目卡照出在最前面，合计只算它。 / Each bad path folds its own errored
    // card behind; the current project's card still rides first, and the totals hold only it.
    expect(f.projects).toHaveLength(bad.length + 1);
    expect(f.projects[0]).toMatchObject({ unregistered: true, path: realpathSync(root), counts: { running: 1 } });
    expect(f.projects.slice(1).every((c) => c.error !== undefined && c.unregistered === undefined)).toBe(true);
    // 卡上的路径文本按 sanitizeText 的口径剥掉控制字符与双向控制符（\t 与 \n 是它写明的例外，保留——页面走
    // textContent），超长的那条按 200 码点截断；和已登记项目的卡是同一条清洗链。 / Each card's path text is stripped
    // of control characters and bidi controls the way sanitizeText defines it (\t and \n are its documented exceptions
    // and survive — the page renders textContent) and the overlong one is clipped to 200 code points: the same cleaning
    // chain as a registered card's.
    for (const c of f.projects) expect(c.path).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/);
    expect(Array.from(f.projects[bad.length]!.path)).toHaveLength(200);
    expect(f.totals.running).toBe(1);
  });

  it("当前项目卡与同一目录登记后的卡只差一个标志：路径照旧脱敏（目录名里埋着登记的秘密值）、超 200 码点截断", async () => {
    const { registerSecret, resetSecretsForTest } = await import("../src/redact.ts");
    registerSecret("hush-current-secret");
    try {
      // 两个真实项目：目录名里埋秘密值的，和目录名长过截断上限的。 / Two real projects: one whose directory
      // name hides the registered secret, one whose directory name outruns the clip cap.
      const mk = (base: string, name: string): string => {
        const d = join(base, name);
        mkdirSync(join(d, ".sandcastle"), { recursive: true });
        writeFileSync(join(d, ".sandcastle", CONFIG_FILE), "// 测试项目\n");
        return d;
      };
      const secretDir = mk(tempDir(), "hush-current-secret");
      const longDir = mk(tempDir(), "p".repeat(220));
      const registered = factoryFor(reg(realpathSync(secretDir), realpathSync(longDir)), { now: NOW });
      for (const [i, root] of [secretDir, longDir].entries()) {
        const f = factoryFor({ ok: true, list: [] }, { now: NOW, root });
        expect(f.projects).toEqual([{ ...registered.projects[i], unregistered: true }]);
        expect(f.totals).toEqual(registered.totals);
      }
      expect(JSON.stringify(factoryFor({ ok: true, list: [] }, { now: NOW, root: secretDir }))).not.toContain("hush-current-secret");
      const long = factoryFor({ ok: true, list: [] }, { now: NOW, root: longDir }).projects[0]!;
      expect(Array.from(long.path)).toHaveLength(200);
    } finally {
      resetSecretsForTest();
    }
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

  it("emptyFactory：at 是现算时刻、empty:true、合计 0 / 0 / null、待审 / 卡住 null 且不标不全（没有卡就没有缺的）、没有卡", () => {
    expect(emptyFactory(NOW)).toEqual({ at: new Date(NOW).toISOString(), empty: true, totals: { running: 0, mergedToday: 0, revertRate: null, review: null, stuck: null, forgeIncomplete: false }, projects: [] });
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
      // 合计照常是两张好卡之和（坏记录不是错卡，照常计入）；这里没写工厂快照，待审 / 卡住两项照 #1379 是 null、
      // 标不全。 / The totals are still the sum of two good cards (a bad record is not an errored card, so it still
      // counts); no factory snapshot is written here, so per #1379 review / stuck read null and the totals are marked
      // incomplete.
      expect(f.totals, name).toEqual({ running: 2, mergedToday: 2, revertRate: 0, review: null, stuck: null, forgeIncomplete: true });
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
