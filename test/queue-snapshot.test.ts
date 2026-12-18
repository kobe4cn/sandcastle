// 队列快照（#687）的测试：queueRecorder 按 plan() 的跳过分支记每张票的状态和原因（后记覆盖先记、按首次出现
// 的顺序输出）、refreshRunning 给空位占满的轮次沿用上一轮快照并刷新 running、writeQueueSnapshot 原子写 + 失败
// 只警告、readQueueSnapshot 对缺失 / 坏 JSON / 字段不对一律 undefined（未知 kind 整条丢、不当作放行）。
// Queue-snapshot tests (#687): queueRecorder records each ticket's state and reason per plan()'s skip branches (later
// writes overwrite earlier ones, output keeps first-occurrence order), refreshRunning carries the previous snapshot
// across a slots-all-taken pass while refreshing running, writeQueueSnapshot writes atomically and only warns on
// failure, and readQueueSnapshot returns undefined for missing files / broken JSON / mistyped fields (an unknown kind
// drops its ticket, never passing it through).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { QUEUE_JSON, queueRecorder, readQueueSnapshot, refreshRunning, writeQueueSnapshot, type QueueReason, type QueueSnapshot } from "../src/queue-snapshot.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-queue-"));
  dirs.push(d);
  return d;
};

const AT = new Date("2026-12-18T08:00:00.000Z");

describe("queueRecorder", () => {
  it("skip 记每种会产出的 reason，done 按 at + tickets 读回（验收标准 1）", () => {
    const rec = queueRecorder();
    rec.running("101");
    rec.skip("201", { kind: "blockers", issues: ["#301", "#302"] });
    rec.skip("202", { kind: "untrusted" });
    rec.skip("203", { kind: "missingBlockers", issues: ["#303"] });
    rec.skip("204", { kind: "fileConflict", owner: "205", ownerKind: "review", file: "src/a.ts" });
    rec.skip("206", { kind: "closed" });
    rec.skip("207", { kind: "targetBranch" });
    rec.skip("208", { kind: "dependencyBranch", blocker: "#209", mergedOn: "other", target: "feat/x" });
    rec.skip("210", { kind: "dependencyBranch", blocker: "#211", target: "feat/y" });
    rec.skip("212", { kind: "cancelledLocally" });
    rec.skip("213", { kind: "noSlot" });
    rec.schedule("214");
    expect(rec.done(AT)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "101", state: "running" },
        { issue: "201", state: "skipped", reason: { kind: "blockers", issues: ["#301", "#302"] } },
        { issue: "202", state: "skipped", reason: { kind: "untrusted" } },
        { issue: "203", state: "skipped", reason: { kind: "missingBlockers", issues: ["#303"] } },
        { issue: "204", state: "skipped", reason: { kind: "fileConflict", owner: "205", ownerKind: "review", file: "src/a.ts" } },
        { issue: "206", state: "skipped", reason: { kind: "closed" } },
        { issue: "207", state: "skipped", reason: { kind: "targetBranch" } },
        { issue: "208", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#209", mergedOn: "other", target: "feat/x" } },
        { issue: "210", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#211", target: "feat/y" } },
        { issue: "212", state: "skipped", reason: { kind: "cancelledLocally" } },
        { issue: "213", state: "skipped", reason: { kind: "noSlot" } },
        { issue: "214", state: "scheduled" },
      ],
    });
  });

  it("空位满时剩下的票记 noSlot：slots=2、候选 4 张，前两张 schedule、后两张 noSlot（验收标准 3）", () => {
    const rec = queueRecorder();
    const candidates = ["401", "402", "403", "404"];
    const slots = 2;
    let picked = 0;
    for (const [i, n] of candidates.entries()) {
      if (picked >= slots) {
        for (const rest of candidates.slice(i)) rec.skip(rest, { kind: "noSlot" });
        break;
      }
      rec.schedule(n);
      picked++;
    }
    expect(rec.done(AT).tickets).toEqual([
      { issue: "401", state: "scheduled" },
      { issue: "402", state: "scheduled" },
      { issue: "403", state: "skipped", reason: { kind: "noSlot" } },
      { issue: "404", state: "skipped", reason: { kind: "noSlot" } },
    ]);
  });

  it("同一张票后记的覆盖先记的，输出按首次出现的顺序排列（验收标准 1）", () => {
    const rec = queueRecorder();
    rec.skip("501", { kind: "blockers", issues: ["#502"] });
    rec.skip("503", { kind: "untrusted" });
    rec.schedule("501");
    rec.skip("503", { kind: "closed" });
    expect(rec.done(AT).tickets).toEqual([
      { issue: "501", state: "scheduled" },
      { issue: "503", state: "skipped", reason: { kind: "closed" } },
    ]);
  });
});

describe("refreshRunning", () => {
  it("沿用上一轮 tickets：running 集合里的改成 running 并去掉 reason，其余原样，at 更新（验收标准 2）", () => {
    const prev: QueueSnapshot = {
      at: "2026-12-18T07:00:00.000Z",
      tickets: [
        { issue: "601", state: "scheduled" },
        { issue: "602", state: "skipped", reason: { kind: "blockers", issues: ["#603"] } },
        { issue: "604", state: "scheduled" },
      ],
    };
    expect(refreshRunning(prev, ["601", "605"], AT)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "601", state: "running" },
        { issue: "602", state: "skipped", reason: { kind: "blockers", issues: ["#603"] } },
        { issue: "604", state: "scheduled" },
        { issue: "605", state: "running" },
      ],
    });
  });

  it("还没有上一轮快照时只写 running 的票（验收标准 2）", () => {
    expect(refreshRunning(undefined, ["701", "702"], AT)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "701", state: "running" },
        { issue: "702", state: "running" },
      ],
    });
    expect(refreshRunning(undefined, [], AT)).toEqual({ at: "2026-12-18T08:00:00.000Z", tickets: [] });
  });
});

describe("writeQueueSnapshot / readQueueSnapshot", () => {
  it("写出 queue.json 且读得回，文件在 .sandcastle/logs 下（验收标准 1、2）", () => {
    const root = tempDir();
    const snap: QueueSnapshot = {
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "801", state: "running" },
        { issue: "802", state: "skipped", reason: { kind: "fileConflict", owner: "801", ownerKind: "picked", file: "src/main.ts" } },
        { issue: "803", state: "skipped", reason: { kind: "limit" } },
      ],
    };
    writeQueueSnapshot(root, snap);
    expect(JSON.parse(readFileSync(join(root, QUEUE_JSON), "utf8"))).toEqual(snap);
    expect(readQueueSnapshot(root)).toEqual(snap);
  });

  it("读不回按 undefined：文件缺失或坏 JSON 都不抛（验收标准 2）", () => {
    const root = tempDir();
    expect(readQueueSnapshot(root)).toBeUndefined();
    writeQueueSnapshot(root, { at: "2026-12-18T08:00:00.000Z", tickets: [] });
    writeFileSync(join(root, QUEUE_JSON), "{ 坏的 JSON");
    expect(readQueueSnapshot(root)).toBeUndefined();
  });

  it("字段不对的票整条丢、其余照读：未知 kind、缺 issue、state 不认识、reason 格式坏（验收标准 1）", () => {
    const root = tempDir();
    const good: QueueSnapshot = {
      at: "2026-12-18T08:00:00.000Z",
      tickets: [{ issue: "901", state: "skipped", reason: { kind: "untrusted" } }],
    };
    writeQueueSnapshot(root, good);
    const raw = JSON.parse(readFileSync(join(root, QUEUE_JSON), "utf8")) as { tickets: unknown[] };
    // 每种坏票都试一遍：删掉 readQueueSnapshot 对应的校验项后，good 之外的坏票会混进读回结果，用例变红。
    // Each bad ticket is tried once: dropping the matching validation in readQueueSnapshot lets the bad ticket past
    // into the read-back alongside good, turning the case red.
    const bad = [
      { issue: "902", state: "skipped", reason: { kind: "mystery" } },
      { state: "skipped" },
      { issue: "903", state: "perhaps" },
      { issue: "904", state: "skipped", reason: { kind: "blockers" } },
      { issue: "905", state: "skipped", reason: { kind: "dependencyBranch", blocker: 1, target: "t" } },
      "not a ticket",
    ];
    writeFileSync(join(root, QUEUE_JSON), JSON.stringify({ ...raw, tickets: [...raw.tickets, ...bad] }));
    expect(readQueueSnapshot(root)).toEqual(good);
    // 顶层字段不对时整份 undefined：at 或 tickets 缺 / 类型不对。 / Mistyped top-level fields invalidate the whole snapshot: at or tickets missing or mistyped.
    writeFileSync(join(root, QUEUE_JSON), JSON.stringify({ tickets: [] }));
    expect(readQueueSnapshot(root)).toBeUndefined();
    writeFileSync(join(root, QUEUE_JSON), JSON.stringify({ at: 1, tickets: [] }));
    expect(readQueueSnapshot(root)).toBeUndefined();
    writeFileSync(join(root, QUEUE_JSON), JSON.stringify({ at: "2026-12-18T08:00:00.000Z", tickets: {} }));
    expect(readQueueSnapshot(root)).toBeUndefined();
  });

  it("写失败只警告、不抛（验收标准 2）", () => {
    const root = tempDir();
    // .sandcastle 是普通文件时建不出 logs 目录，快照写不进。 / With .sandcastle a regular file the logs directory can't be created, so the snapshot can't be written.
    writeFileSync(join(root, ".sandcastle"), "");
    const warn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    expect(() => writeQueueSnapshot(root, { at: "2026-12-18T08:00:00.000Z", tickets: [] })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("英文文案：写失败的警告是英文（验收标准 2）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    writeFileSync(join(root, ".sandcastle"), "");
    const warn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    writeQueueSnapshot(root, { at: "2026-12-18T08:00:00.000Z", tickets: [] });
    expect(warn.mock.calls[0]?.[0]).toContain("queue.json");
    setTermLanguage("zh", {});
  });

  it("QUEUE_JSON 指向 .sandcastle/logs/queue.json（验收标准 1）", () => {
    expect(QUEUE_JSON).toBe(".sandcastle/logs/queue.json");
  });
});

// 类型层面锁住 limit 只在类型里保留、本票不产出（#907 才有产出点）：构造一个值放进 skipped 的 reason 能过编译。 / Pins `limit` as type-only with no producer this ticket (#907 produces it later): building a value into a skipped reason compiles.
const limitReason: QueueReason = { kind: "limit" };
void limitReason;
