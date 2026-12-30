// 控制台快照：offline / online / otherHost 三种判定 + 脱敏 helper 把 .sandcastle/.env 里的秘密值换掉。
// Console snapshot: the offline / online / otherHost judgments + the redaction helper swapping out a
// .sandcastle/.env secret.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleRedactor } from "../src/console/redact.ts";
import { consoleSnapshot } from "../src/console/snapshot.ts";
import { saveDeliveryState, type DeliveryState } from "../src/delivery-state.ts";
import { LESSONS_CANDIDATES_FILE, LESSONS_FILE_MAX_BYTES, LESSONS_MD_FILE, lessonId, writeLessonsFile, type LessonCandidate } from "../src/lessons.ts";
import { writeLease } from "../src/lease.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { NOTIFY_STATE_FILE } from "../src/notify-policy.ts";
import { configDir } from "../src/profile.ts";
import { redactKnown, redactSecrets, registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { writeQueueSnapshot } from "../src/queue-snapshot.ts";

// statSync 的部分 mock（#1196 之一）：路径以 statFails 里某个后缀结尾时抛错，模拟「读记录之后、stat 之前文件
// 被挪走」——真文件系统上造不稳；其余路径原样透传。 / A partial statSync mock (#1196's part one): it throws
// for a path ending in one of statFails' suffixes, simulating "the file moved between reading the record and the
// stat" — not reproducible reliably on a real filesystem; every other path passes straight through.
const statFails = new Set<string>();
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const statSync = ((path: Parameters<typeof real.statSync>[0], ...rest: unknown[]) => {
    for (const suffix of statFails) if (String(path).endsWith(suffix)) throw Object.assign(new Error("ENOENT (mocked)"), { code: "ENOENT" });
    return (real.statSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.statSync;
  return { ...real, default: { ...real, statSync }, statSync };
});

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-snap-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  resetSecretsForTest();
  statFails.clear();
});

/** 注入的探测：host 是 here、pid 活着、procStart 对得上。 / Injected probes: host "here", a live pid, a matching procStart. */
const here = (over: { hostname?: () => string; alive?: () => boolean } = {}) => ({
  hostname: over.hostname ?? (() => "here"),
  alive: over.alive ?? (() => true),
  procStart: () => "111",
  machineId: () => undefined,
  now: () => new Date("2026-12-23T08:00:00.000Z"),
});

/** 一条最小交付状态（只写面板要用的字段，其余按空补齐）。 / One minimal delivery state (only the fields the panels read; the rest pad to empty). */
const seeded = (root: string, over: Partial<DeliveryState> & Pick<DeliveryState, "issue" | "delivery" | "phase">): DeliveryState => ({
  repo: root,
  attempt: 1,
  phaseResult: "running",
  attempts: 1,
  baseSha: "b".repeat(40),
  headSha: "a".repeat(40),
  ...over,
});

/** 把交付记录文件的 mtime 摆准（#1196 之一）：不依赖墙上时钟（记录是刚写的，快照 at 是写死的过去时刻）；
 * utimesSync 的数字参数按秒算，用 Date 传。 / Pins the delivery-record file's mtime (#1196's part one): not
 * leaning on the wall clock (the record was just written while the snapshot's at is a fixed past instant);
 * utimesSync reads a number as seconds, so pass a Date. */
const touchDelivery = (root: string, issue: string, at: string): void => {
  utimesSync(join(root, ".sandcastle/logs/deliveries", `${issue}.json`), new Date(at), new Date(at));
};

describe("consoleSnapshot", () => {
  it("没有 run.lock：offline，租约为 null", () => {
    const s = consoleSnapshot(tempDir(), here());
    expect(s.controller).toBe("offline");
    expect(s.lease).toBeNull();
    expect(s.at).toBe("2026-12-23T08:00:00.000Z");
  });

  it("租约解析不出（坏 JSON）：offline", () => {
    const root = tempDir();
    mkdirSync(dirname(runLockPath(root)), { recursive: true });
    writeFileSync(runLockPath(root), "{not json");
    expect(consoleSnapshot(root, here()).controller).toBe("offline");
  });

  it("租约有效且同机：online，带 pid / host", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    const s = consoleSnapshot(root, here());
    expect(s.controller).toBe("online");
    expect(s.lease).toEqual({ pid: 333, host: "here", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
  });

  it("同机但 pid 死了（租约失效）：offline，租约还带回去（页面能看出旧锁是谁的）", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    const s = consoleSnapshot(root, here({ alive: () => false }));
    expect(s.controller).toBe("offline");
    expect(s.lease?.pid).toBe(333);
  });

  it("租约有效但 host 不是本机：otherHost（云上的机器看）", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    const s = consoleSnapshot(root, here({ hostname: () => "elsewhere" }));
    expect(s.controller).toBe("otherHost");
    expect(s.lease?.host).toBe("here");
  });

  it("hostname 不同但本机标识相同：online（macOS 变过名，#483 口径）", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", machineId: "m1", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    const s = consoleSnapshot(root, { ...here({ hostname: () => "elsewhere" }), machineId: () => "m1" });
    expect(s.controller).toBe("online");
  });

  // #1138：遗留的交付记录单独放 stale，不再混进 running。
  // / #1138: leftover delivery records go into stale on their own, no longer mixed into running.
  it("遗留的交付记录（#1138）：控制器不在线时超过 24 小时的记录从 running 挪进 stale（staleReason old），没超的照旧在 running", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    // 12 的记录是注入时刻的 25 小时前（遗留），13 的是同一小时（在跑）；租约失效 → 不是 restarted，走 #1138 的 24 小时规则。 / Record 12 is 25 hours before the injected moment (leftover), 13's is the same hour (running); the lease is invalid → not "restarted", #1138's 24-hour rule decides.
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261221070000", phase: "gate" }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080000", phase: "implement" }));
    const s = consoleSnapshot(root, here({ alive: () => false }));
    expect(s.controller).toBe("offline");
    expect(s.running.map((r) => r.issue)).toEqual(["13"]);
    expect(s.stale.map((r) => [r.issue, r.staleReason])).toEqual([["12", "old"]]);
  });

  it("控制器在线（本机与其他机器的租约都算）且 owner 是当前持有者时同样的老记录照旧在 running、stale 为空（#1138 加 #1161）", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    // owner 得是当前租约持有者 here:333:111：有效租约下 owner 缺失或对不上都判 restarted（#1161）。 / The owner must be the current lease holder here:333:111: under a valid lease a missing or mismatching owner judges restarted (#1161).
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261221070000", phase: "gate", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-21T07:00:00.000Z" } }));
    const other = consoleSnapshot(root, here({ hostname: () => "elsewhere" }));
    expect(other.controller).toBe("otherHost");
    expect(other.running.map((r) => r.issue)).toEqual(["12"]);
    expect(other.stale).toEqual([]);
    const online = consoleSnapshot(root, here());
    expect(online.controller).toBe("online");
    expect(online.running.map((r) => r.issue)).toEqual(["12"]);
    expect(online.stale).toEqual([]);
  });

  // #1161：owner 记着已失效控制器的 running 记录挪进 stale（restarted），owner 是当前持有者的照旧在 running；
  // 以遗留交付为占用方的文件冲突行改口；owner 原串不进快照 JSON。
  // / #1161: a running record whose owner names a defunct controller moves into stale ("restarted"), one whose
  // owner is the current holder stays in running; a file-conflict row held by a leftover delivery rewords itself;
  // the raw owner string never enters the snapshot JSON.
  it("owner 是已失效控制器的交付挪进 stale（restarted）、不算在跑；当前持有者的照旧；冲突行改口、JSON 不带 owner 原串", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    // 12 的 owner 是已失效控制器（here:222:999），13 的是当前持有者（here:333:111）。 / 12's owner is a defunct controller (here:222:999), 13's the current holder (here:333:111).
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223070000", phase: "gate", resource: { providerId: "podman", owner: "here:222:999", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080000", phase: "implement", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:30.000Z" } }));
    // 队列快照里 src/b.ts 的冲突占用方正是遗留的 #12。 / The queue snapshot's src/b.ts conflict holder is exactly the leftover #12.
    writeQueueSnapshot(root, { at: "2026-12-23T08:00:00.000Z", tickets: [{ issue: "14", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/b.ts" } }] });
    const s = consoleSnapshot(root, here());
    expect(s.controller).toBe("online");
    expect(s.running.map((r) => r.issue)).toEqual(["13"]);
    expect(s.stale.map((r) => [r.issue, r.staleReason])).toEqual([["12", "restarted"]]);
    // owner 原串（连同 machineId / procStart 之类）不进页面。 / The raw owner string (like machineId / procStart) never reaches the page.
    const raw = JSON.stringify(s);
    expect(raw).not.toContain("here:222:999");
    expect(raw).not.toContain("here:333:111");
    // 占用方是遗留交付：不再说「正在做的 #12」。 / The holder is a leftover delivery: no more "in progress #12".
    expect(s.queue.rows.map((r) => [r.issue, r.reason])).toEqual([["14", "占用方是遗留交付（控制器已重启），等控制器收尾"]]);
  });

  // #1182：队列快照与交付记录交叉核对（服务端判好带来，ADR 0018）：快照里 running 的议题对应交付已 ended 或
  // PR 已 merged 时行改 ended、队列面板的 running 计数（只数仍是 running 的行）不含它；没有交付记录、记录读不
  // 了（坏 JSON）时照旧显示在跑，绝不判成已结束（fail-closed）。ended / merged 的记录本来就被 runningDeliveries
  // 滤掉，所以这里用 listCurrentDeliveries 再读一遍（不动 run-panel）。
  // / #1182: the queue snapshot cross-checks the delivery records (judged server-side, ADR 0018): a running ticket
  // whose delivery has ended or whose PR has merged turns its row "ended" and drops out of the queue panel's running
  // count (only rows still running); without a delivery record, or with an unreadable one (broken JSON), it still
  // shows as running — never judged ended (fail-closed). ended / merged records are already filtered out by
  // runningDeliveries, so listCurrentDeliveries reads them again here (run-panel untouched).
  it("running 议题的交付已 ended / PR 已合并：队列行改 ended、running 计数不含它；坏记录与没记录的照旧在跑", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    // 12 的交付已收尾（ended / merged），13 还在 gate（owner 是当前持有者，#1161 口径，照旧在跑），15 阶段还在
    // review 但 PR 已合并。 / 12's delivery has wrapped up (ended / merged), 13 still sits in gate (owner the
    // current holder, #1161's rule, still running), 15's phase is still review but the PR has merged.
    saveDeliveryState(root, seeded(root, { issue: "12", delivery: "12-20261223070000", phase: "ended", phaseResult: "merged", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "13", delivery: "13-20261223080000", phase: "gate", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:30.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "15", delivery: "15-20261223080000", phase: "review", pr: { id: "3101", state: "merged" }, resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:40.000Z" } }));
    // mtime 摆准（#1196 之一）：12、15 的记录写在快照 at（08:00）之后 10 / 20 秒，晚于基准才判已结束——不靠
    // 墙上时钟。 / The mtimes are pinned (#1196's part one): 12 and 15's records land 10 / 20 seconds after the
    // snapshot at (08:00) — later than the baseline is what judges ended — never leaning on the wall clock.
    touchDelivery(root, "12", "2026-12-23T08:00:10.000Z");
    touchDelivery(root, "15", "2026-12-23T08:00:20.000Z");
    // 16 的记录写坏（不是合法 JSON）：读不了按没结束。 / 16's record is written broken (not valid JSON): unreadable counts as not ended.
    mkdirSync(join(root, ".sandcastle/logs/deliveries"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/logs/deliveries/16.json"), "{ 坏的");
    writeQueueSnapshot(root, {
      at: "2026-12-23T08:00:00.000Z",
      tickets: [
        { issue: "12", state: "running" },
        { issue: "13", state: "running" },
        { issue: "15", state: "running" },
        { issue: "16", state: "running" },
        { issue: "17", state: "running" },
      ],
    });
    const s = consoleSnapshot(root, here());
    const states = new Map(s.queue.rows.map((r) => [r.issue, r.state]));
    expect(states.get("12")).toBe("ended");
    expect(states.get("13")).toBe("running");
    expect(states.get("15")).toBe("ended");
    expect(states.get("16")).toBe("running");
    // 17 没有交付记录：照旧在跑，不判成已结束。 / 17 has no delivery record: still running, never judged ended.
    expect(states.get("17")).toBe("running");
    expect(s.queue.running).toBe(3);
  });

  // #1196 之一：交叉核对比较时间先后——记录 mtime 早于或等于基准照旧在跑（收尾后又重新排上的议题，旧收尾不
  // 冤枉新的在跑行）；快照 at 晚于 mtime、但 running 行带早于 mtime 的 runningSince（控制器在线、每轮刷新 at
  // 时 carrySince 沿用下来的值）时仍判已结束（#1182 不回退）；merged 同一口径。
  // / #1196's part one: the cross-check compares times — a record mtime earlier than or equal to the baseline
  // keeps the row running (a ticket re-scheduled after its wrap-up is not condemned by the old one); with the
  // snapshot at later than the mtime but the running row carrying a runningSince earlier than it (the value
  // carrySince carried over while the controller is up refreshing at every pass), it still judges ended (#1182
  // doesn't regress); merged takes the same rule.
  it("mtime 早于或等于基准照旧在跑；at 晚于 mtime 而 runningSince 早于 mtime 仍判已结束，merged 同口径", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    // 四条都是 ended / merged，mtime 全钉在 07:50（早于快照 at 08:00）。 / All four are ended / merged with
    // their mtime pinned at 07:50 (before the snapshot at 08:00).
    saveDeliveryState(root, seeded(root, { issue: "21", delivery: "21-20261223070000", phase: "ended", phaseResult: "ok", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "22", delivery: "22-20261223070000", phase: "ended", phaseResult: "ok", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "23", delivery: "23-20261223070000", phase: "ended", phaseResult: "ok", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "24", delivery: "24-20261223070000", phase: "land", pr: { id: "3101", state: "merged" }, resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    for (const i of ["21", "22", "23", "24"]) touchDelivery(root, i, "2026-12-23T07:50:00.000Z");
    writeQueueSnapshot(root, {
      at: "2026-12-23T08:00:00.000Z",
      tickets: [
        // 21 无 runningSince：基准退回 at（08:00）晚于 mtime → 照旧在跑。 / 21 without runningSince: the
        // baseline falls back to at (08:00), later than the mtime → still running.
        { issue: "21", state: "running" },
        // 22 runningSince 07:40（早于 mtime 07:50）→ 判已结束——at 再怎么刷新也不回退（验收标准 2）。
        // / 22 runningSince 07:40 (before the mtime 07:50) → ended — however at refreshes, no regression
        // (acceptance 2).
        { issue: "22", state: "running", runningSince: "2026-12-23T07:40:00.000Z" },
        // 23 runningSince 07:55（晚于 mtime 07:50）：交付在它变 running 之后没再写过 → 照旧在跑。
        // / 23 runningSince 07:55 (after the mtime 07:50): the delivery was never written after it turned
        // running → still running.
        { issue: "23", state: "running", runningSince: "2026-12-23T07:55:00.000Z" },
        // 24 merged，runningSince 07:40 → 与 ended 同一口径判已结束。 / 24 merged, runningSince 07:40 → ended
        // under the same rule.
        { issue: "24", state: "running", runningSince: "2026-12-23T07:40:00.000Z" },
      ],
    });
    const s = consoleSnapshot(root, here());
    const states = new Map(s.queue.rows.map((r) => [r.issue, r.state]));
    expect(states.get("21")).toBe("running");
    expect(states.get("22")).toBe("ended");
    expect(states.get("23")).toBe("running");
    expect(states.get("24")).toBe("ended");
    expect(s.queue.running).toBe(2);
  });

  // #1196 之一：交付记录读得出、stat 却抛错（读记录之后文件被挪走等）时不放进 ended 映射——读不到 mtime 照旧
  // 在跑（fail-closed）；同一快照里 stat 正常的记录照旧判已结束。
  // / #1196's part one: a delivery record that reads fine but whose stat throws (the file moved after the read
  // and the like) stays out of the ended map — an unreadable mtime keeps the row running (fail-closed); a record
  // in the same snapshot whose stat works still judges ended.
  it("stat 抛错读不到 mtime：照旧在跑，stat 正常的照旧判已结束", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    saveDeliveryState(root, seeded(root, { issue: "31", delivery: "31-20261223070000", phase: "ended", phaseResult: "ok", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "32", delivery: "32-20261223070000", phase: "land", pr: { id: "3102", state: "merged" }, resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    saveDeliveryState(root, seeded(root, { issue: "33", delivery: "33-20261223070000", phase: "ended", phaseResult: "ok", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    for (const i of ["31", "32", "33"]) touchDelivery(root, i, "2026-12-23T07:50:00.000Z");
    writeQueueSnapshot(root, {
      at: "2026-12-23T08:00:00.000Z",
      tickets: ["31", "32", "33"].map((issue) => ({ issue, state: "running" as const, runningSince: "2026-12-23T07:40:00.000Z" })),
    });
    statFails.add(join("deliveries", "31.json"));
    statFails.add(join("deliveries", "32.json"));
    const s = consoleSnapshot(root, here());
    const states = new Map(s.queue.rows.map((r) => [r.issue, r.state]));
    expect(states.get("31")).toBe("running");
    expect(states.get("32")).toBe("running");
    expect(states.get("33")).toBe("ended");
    expect(s.queue.running).toBe(2);
  });

  // #1184 之二：consoleSnapshot 的 depsState 透传给 queuePanel（server.ts 一帧调一次 o.deps.state()，既进队列
  // 判定也进 deps 字段，ADR 0020 判定在服务端）。拉取成功且晚于快照时刻时，不在已开列表的 running 行改 gone、
  // 在跑数不含它；出错（error 非空，issues 被清空）时不判，照旧显示在跑；不传 depsState（控制台没接依赖面板）
  // 同样照旧。
  // / #1184's part two: consoleSnapshot passes depsState through to queuePanel (server.ts calls o.deps.state()
  // once per frame — the same object feeds the queue judgment and the deps field, ADR 0020 keeps the judgment
  // server-side). With a successful pull later than the snapshot instant, a running row absent from the open list
  // turns "gone" and drops out of the running count; on error (a non-empty error, issues emptied) nothing judges
  // and the row keeps showing as running; no depsState (the console without a deps panel) stays running alike.
  it("depsState 接线（#1184 之二）：已开列表缺的在跑行判 gone，出错或不接面板照旧在跑", () => {
    const root = tempDir();
    writeQueueSnapshot(root, {
      at: "2026-12-23T08:00:00.000Z",
      tickets: [
        { issue: "12", state: "running" },
        { issue: "13", state: "running" },
      ],
    });
    const open = { fetchedAt: "2026-12-23T08:00:10.000Z", issues: [{ number: 13, title: "", state: "running" as const, blockers: [] }], views: [] };
    const judged = consoleSnapshot(root, here(), undefined, undefined, null, null, open);
    expect(judged.queue.rows.map((r) => [r.issue, r.state])).toEqual([["12", "gone"], ["13", "running"]]);
    expect(judged.queue.running).toBe(1);
    // 出错：issues 已清空，不判（fail-closed）。 / On error: issues already emptied, no judgment (fail-closed).
    const failed = consoleSnapshot(root, here(), undefined, undefined, null, null, { fetchedAt: "2026-12-23T08:00:10.000Z", error: "拉取失败", issues: [], views: [] });
    expect(failed.queue.rows.map((r) => r.state)).toEqual(["running", "running"]);
    // 没接依赖面板：照旧。 / No deps panel: unchanged.
    const plain = consoleSnapshot(root, here());
    expect(plain.queue.rows.map((r) => r.state)).toEqual(["running", "running"]);
  });

  // #1196 之二：有效心跳优先——consoleSnapshot 把运行状态卡判在跑的议题号（runningDeliveries 里
  // isStaleRecord 返回 null 的那份）作为 liveIssues 传给 queuePanel。有效租约下 owner 对得上的在跑交付即使
  // 已开列表里没有、旧交付记录也已收尾，队列行照旧在跑；owner 失效的（stale）不算心跳，照旧判 gone。
  // / #1196's part two: the live heartbeat wins — consoleSnapshot passes the issues its running panel judges in
  // progress (the runningDeliveries isStaleRecord passes with null) to queuePanel as liveIssues. Under a valid
  // lease, a running delivery whose owner matches stays running in the queue even when the open list lacks it and
  // an old delivery record has wrapped up; an owner-stale one (stale) is no heartbeat and still judges gone.
  it("depsState 接线（#1196 之二）：运行状态卡在跑的议题不判 gone，stale 的照旧判 gone", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    // 有效心跳：258 的 owner 是当前租约持有者（here:333:111）。 / A live heartbeat: 258's owner is the current lease holder (here:333:111).
    saveDeliveryState(root, seeded(root, { issue: "258", delivery: "258-20261223070000", phase: "implement", phaseResult: "running", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    // owner 失效（遗留交付，控制器已重启）：779 不在运行状态卡的在跑集合里。 / A stale owner (a leftover delivery, controller restarted): 779 stays out of the running panel's live set.
    saveDeliveryState(root, seeded(root, { issue: "779", delivery: "779-20261223070000", phase: "implement", phaseResult: "running", resource: { providerId: "podman", owner: "elsewhere:999:222", heartbeatAt: "2026-12-23T07:59:00.000Z" } }));
    writeQueueSnapshot(root, {
      at: "2026-12-23T08:00:00.000Z",
      tickets: [
        { issue: "258", state: "running" },
        { issue: "779", state: "running" },
      ],
    });
    // 拉取成功且晚于快照，已开列表是空的（两条都不在列表里）。 / A successful pull after the snapshot with an empty open list (neither on it).
    const open = { fetchedAt: "2026-12-23T08:00:10.000Z", issues: [], views: [] };
    const s = consoleSnapshot(root, here(), undefined, undefined, null, null, open);
    expect(s.running.map((r) => r.issue)).toEqual(["258"]);
    expect(s.stale.map((r) => r.issue)).toEqual(["779"]);
    const states = new Map(s.queue.rows.map((r) => [r.issue, r.state]));
    // 258 有心跳：照旧在跑；779 没有心跳：不在已开列表里判 gone。 / 258 has a heartbeat: running as before; 779 doesn't: missing from the open list, it judges gone.
    expect(states.get("258")).toBe("running");
    expect(states.get("779")).toBe("gone");
    expect(s.queue.running).toBe(1);
  });

  it("快照带 usage 和 limits（#684）：usage.jsonl / limits.json 的内容进快照", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    // 本地 8 点的记录，注入的 now 是本地 16 点：同一天，进「今天」。 / A record from local 8 o'clock with the injected now at local 16: the same day, so it lands in "today".
    writeFileSync(join(root, ".sandcastle", "logs", "usage.jsonl"), `${JSON.stringify({ at: new Date(2026, 11, 23, 8).toISOString(), profile: "glm", phase: "implement", input: 120, cacheCreation: 0, cacheRead: 0, output: 0 })}\n`);
    writeFileSync(join(root, ".sandcastle", "logs", "limits.json"), JSON.stringify({ glm: { until: Date.now() + 60_000 } }));
    const s = consoleSnapshot(root, here());
    expect(s.usage.today).toEqual([{ profile: "glm", phase: "implement", tokens: 120 }]);
    expect(s.usage.week).toHaveLength(1);
    expect(s.limits).toHaveLength(1);
    expect(s.limits[0].profile).toBe("glm");
    expect(s.limits[0].expired).toBe(false);
    expect(s.limits[0].at).toBeNull();
  });

  it("usage.jsonl / limits.json 都缺：usage / limits 空表，不抛错（#684）", () => {
    const s = consoleSnapshot(tempDir(), here());
    expect(s.usage).toEqual({ today: [], week: [] });
    expect(s.limits).toEqual([]);
  });

  it("maxParallel 透传：不传为 null（读不到项目配置时页面显示 —），传了原样带上（状态条「运行中 N/max」用，#1005 验收标准 2）", () => {
    expect(consoleSnapshot(tempDir(), here()).maxParallel).toBeNull();
    expect(consoleSnapshot(tempDir(), here(), undefined, undefined, 4).maxParallel).toBe(4);
  });

  // #1183：pollIntervalMs 决定队列快照的过期阈值（2 个调度周期）。不传按兜底周期 20 分钟算（阈值 40 分钟），
  // 11 分钟前的快照新鲜；传 5 分钟时阈值是 10 分钟，同一份 11 分钟前的快照判过期、note 写「11 分钟前」。
  // / #1183: pollIntervalMs sets the queue snapshot's staleness threshold (two poll intervals). Without it the
  // 20-minute fallback period applies (a 40-minute threshold) and an 11-minute-old snapshot is fresh; with 5
  // minutes the threshold is 10, and the same 11-minute-old snapshot goes stale with the note reading "11 min ago".
  it("pollIntervalMs 透传：缺省按兜底周期 20 分钟（11 分钟前新鲜），传 5 分钟时 11 分钟前的快照判过期", () => {
    const root = tempDir();
    // at 用显式 UTC（here() 的 now 是 08:00Z）：11 分钟前。 / at in explicit UTC (here()'s now is 08:00Z): 11 minutes before.
    writeQueueSnapshot(root, { at: "2026-12-23T07:49:00.000Z", tickets: [{ issue: "12", state: "scheduled" }] });
    const fresh = consoleSnapshot(root, here(), undefined, undefined, null, null);
    expect(fresh.queue.status).toBe("fresh");
    expect(fresh.queue.note).toBeNull();
    expect(fresh.queue.at).toBe("2026-12-23T07:49:00.000Z");
    const stale = consoleSnapshot(root, here(), undefined, undefined, null, 5 * 60_000);
    expect(stale.queue.status).toBe("stale");
    expect(stale.queue.note).toBe("队列快照已过期（11 分钟前）");
  });

  it("infra 执行槽位视图随快照带出（#1113，#1155）：控制器离线 reason 是 offline，在线且传了 maxParallel 时 max 照实显示，busy / ciWaiting / over 一并带出", () => {
    const root = tempDir();
    writeLease(runLockPath(root), { pid: process.pid, host: "here", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    // 队列快照带一条 blockers 跳过行：在线无限额时空槽原因取 waiting、n 是行数。 / The queue snapshot carries a
    // blockers skipped row: online with no limit, the empty-slot reason takes waiting with n the row count.
    writeQueueSnapshot(root, {
      at: "2026-12-23T08:00:00.000Z",
      tickets: [{ issue: "12", state: "skipped", reason: { kind: "blockers", issues: ["#11"] } }],
    });
    const off = consoleSnapshot(tempDir(), here());
    expect(off.infra).toEqual({ max: null, busy: 0, ciWaiting: [], over: false, reason: { kind: "offline" } });
    const on = consoleSnapshot(root, here(), undefined, undefined, 3);
    expect(on.controller).toBe("online");
    expect(on.infra.max).toBe(3);
    expect(on.infra.busy).toBe(0);
    expect(on.infra.ciWaiting).toEqual([]);
    expect(on.infra.over).toBe(false);
    expect(on.infra.reason).toEqual({ kind: "waiting", n: 1 });
  });

  // 写一份最小 notify-state.json：只有 recent 数组，条目形状照 NotifyRecent。 / Writes a minimal notify-state.json:
  // only the recent array, entries shaped like NotifyRecent.
  const writeRecent = (root: string, recent: unknown): void => {
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(join(root, NOTIFY_STATE_FILE), JSON.stringify({ recent }));
  };

  it("快照带最近的需要动作级通知（#1016）：只取 action 级、remind 滤掉，id / event / issue / text 都对，最多 10 条", () => {
    const root = tempDir();
    // recent 新的在前：stuck（action 级）、limited（remind 级，滤掉）、leftForHuman（action 级，没有 issue）。
    // / recent is newest-first: stuck (action), limited (remind, filtered out), leftForHuman (action, no issue).
    writeRecent(root, [
      { event: "stuck", issue: "12", reason: "卡住了", at: 1700 },
      { event: "limited", issue: "13", reason: "限额中", at: 1690 },
      { event: "leftForHuman", reason: "留给人", at: 1680 },
    ]);
    const s = consoleSnapshot(root, here());
    expect(s.alerts).toEqual([
      { id: "1700:stuck:12", at: 1700, event: "stuck", issue: "12", text: "卡住了" },
      { id: "1680:leftForHuman:", at: 1680, event: "leftForHuman", text: "留给人" },
    ]);
    // 超过 10 条时只留最新的 10 条（recent 新的在前，页面只弹最近的需要动作事件）。 / Only the latest 10 survive
    // past ten (recent is newest-first; the page only pops recent action-level events).
    writeRecent(root, Array.from({ length: 14 }, (_, i) => ({ event: "crashed", issue: String(13 - i), reason: `崩了 ${13 - i}`, at: 2013 - i })));
    const many = consoleSnapshot(root, here());
    expect(many.alerts).toHaveLength(10);
    expect(many.alerts[0].id).toBe("2013:crashed:13");
    expect(many.alerts[9].id).toBe("2004:crashed:4");
  });

  it("text 先过 redact 再进快照（#1016）：秘密值在服务端遮掉", () => {
    const root = tempDir();
    writeRecent(root, [{ event: "prAwaitingMerge", issue: "9", reason: "合并前泄漏 sec99ret 值", at: 1700 }]);
    const s = consoleSnapshot(root, here(), consoleRedactor(root, [{ key: "T", value: "sec99ret" }]));
    expect(s.alerts[0].text).not.toContain("sec99ret");
    expect(s.alerts[0].text).toContain("***");
  });

  // #1109：队列快照的 title 同样在服务端组装 payload 时清洗（redact 透传进 queuePanel），快照队列行拿到的
  // 已是剥净遮掉之后的文本——页面不再做第二次净化，整串 JSON 的 redact 只是兜底。
  // / #1109: the queue snapshot's title is cleaned the same way while the payload is assembled server-side (redact
  // rides into queuePanel), so the snapshot's queue rows carry stripped, masked text — the page does no second
  // pass, the whole-JSON redact on top is only a backstop.
  it("队列行 title 先过 redact 再进快照（#1109）：假密钥在服务端遮掉、控制符剥净", () => {
    const root = tempDir();
    // at 用注入时钟的时刻（#1184）：真实墙上时刻对这份固定 now 是「未来 4 天」，会判成时钟不一致。
    // / at rides the injected clock (#1184): a real wall-clock instant sits four days in this fixed now's
    // future and would be judged a clock mismatch.
    writeQueueSnapshot(root, { at: new Date("2026-12-23T08:00:00.000Z").toISOString(), tickets: [{ issue: "12", state: "running", title: "标题\u202e夹\u0007密钥 sec99ret 尾" }] });
    const s = consoleSnapshot(root, here(), consoleRedactor(root, [{ key: "T", value: "sec99ret" }]));
    expect(s.queue.status).toBe("fresh");
    expect(s.queue.rows[0]?.title).toBe("标题夹密钥 *** 尾");
  });

  it("text 按固定顺序清洗（#1088）：U+202E 与 BEL 剥掉、\\n 保留、其余文字顺序不变", () => {
    const root = tempDir();
    writeRecent(root, [{ event: "stuck", issue: "9", reason: "a\u202eb\u0007c\nd", at: 1700 }]);
    const s = consoleSnapshot(root, here());
    expect(s.alerts[0]?.text).toBe("abc\nd");
  });

  it("text 先剥控制字符再脱敏（#1088 顺序）：秘密值中间夹双向控制符也遮得掉", () => {
    const root = tempDir();
    writeRecent(root, [{ event: "stuck", issue: "9", reason: "值 sec‎99ret 尾", at: 1700 }]);
    const s = consoleSnapshot(root, here(), consoleRedactor(root, [{ key: "T", value: "sec99ret" }]));
    expect(s.alerts[0]?.text).not.toContain("sec99ret");
    expect(s.alerts[0]?.text).toContain("***");
  });

  it("text 截断按码点（#1088）：截断点落在 emoji 上不劈开", () => {
    const root = tempDir();
    // 199 个 ASCII + 一个 emoji（2 个码元）恰好 200 个码点：按码点整条留下，按 UTF-16 码元截会劈开 emoji。
    // / 199 ASCII chars plus one emoji (2 code units) is exactly 200 code points: code-point clipping keeps it
    // whole, UTF-16-unit clipping would split the emoji.
    writeRecent(root, [{ event: "stuck", issue: "9", reason: `${"x".repeat(199)}😀\u202e`, at: 1700 }]);
    const s = consoleSnapshot(root, here());
    expect(s.alerts[0]?.text).toBe(`${"x".repeat(199)}😀`);
  });

  it("notify-state.json 缺失：alerts 是空数组，不抛错（#1016）", () => {
    expect(consoleSnapshot(tempDir(), here()).alerts).toEqual([]);
  });

  it("notify-state.json 是坏 JSON：alerts 也是空数组（#1016）", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(join(root, NOTIFY_STATE_FILE), "{not json");
    expect(consoleSnapshot(root, here()).alerts).toEqual([]);
  });
});

describe("快照的教训块（#1330）", () => {
  /** 候选文件与 lessons.md 在临时项目里的路径（与被测代码同一个 configDir 规则）。 / The candidates file's and lessons.md's paths inside a temp project (the same configDir rule as the code under test). */
  const candPath = (root: string): string => join(configDir(root), LESSONS_CANDIDATES_FILE);
  const mdPath = (root: string): string => join(configDir(root), LESSONS_MD_FILE);
  /** 一条候选（最小字段集）。 / One candidate (minimal fields). */
  const cand = (key: string, text: string, status: "pending" | "adopted" | "rejected"): LessonCandidate => ({ id: lessonId(key), key, text, issues: ["12"], count: 2, status });

  it("两份文件都没有：空列表、overLimit false、error null", () => {
    const s = consoleSnapshot(tempDir(), here()).lessons;
    expect(s).toEqual({ candidates: [], rules: [], overLimit: false, error: null });
  });

  it("正常：只列 pending 候选（adopted / rejected 不出），规则含手写行，文本照 sanitizeText → redact → clipText 清洗", () => {
    const root = tempDir();
    registerSecret("sk-snapshot-secret");
    mkdirSync(configDir(root), { recursive: true });
    writeLessonsFile(root, { version: 1, observations: [], candidates: [
      cand("verify:甲", "提交前先跑通测试，密钥是 sk-snapshot-secret", "pending"),
      cand("verify:乙", "已采纳的不再出现", "adopted"),
      cand("verify:丙", "已驳回的也不出现", "rejected"),
    ] });
    writeFileSync(mdPath(root), `- 已采纳的规则带密钥 sk-snapshot-secret <!-- lesson:abc123def456 -->\n手写行不脱敏来源\n`);
    const s = consoleSnapshot(root, here(), consoleRedactor(root)).lessons;
    expect(s.error).toBeNull();
    expect(s.overLimit).toBe(false);
    expect(s.candidates).toHaveLength(1);
    expect(s.candidates[0]).toEqual({ id: lessonId("verify:甲"), text: "提交前先跑通测试，密钥是 ***", issues: ["12"], count: 2 });
    expect(s.rules).toEqual([
      { id: "abc123def456", text: "已采纳的规则带密钥 ***" },
      { id: null, text: "手写行不脱敏来源" },
    ]);
  });

  it("候选文件坏 JSON：error corrupt、两份列表为空、不抛异常", () => {
    const root = tempDir();
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(candPath(root), "{ not json");
    expect(consoleSnapshot(root, here()).lessons).toEqual({ candidates: [], rules: [], overLimit: false, error: "corrupt" });
  });

  it("lessons.md 超过 LESSONS_MAX（按原文码点数）：overLimit true；超过文件读上限按 corrupt", () => {
    const root = tempDir();
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(mdPath(root), `${"长".repeat(4001)}\n`);
    expect(consoleSnapshot(root, here()).lessons.overLimit).toBe(true);
    const big = tempDir();
    mkdirSync(configDir(big), { recursive: true });
    writeFileSync(mdPath(big), "x".repeat(LESSONS_FILE_MAX_BYTES + 1));
    expect(consoleSnapshot(big, here()).lessons).toEqual({ candidates: [], rules: [], overLimit: false, error: "corrupt" });
  });

  it("lessons.md 读不了（路径是个目录）：error unreadable、不抛异常", () => {
    const root = tempDir();
    mkdirSync(mdPath(root), { recursive: true });
    expect(consoleSnapshot(root, here()).lessons).toEqual({ candidates: [], rules: [], overLimit: false, error: "unreadable" });
  });
});

describe("consoleRedactor", () => {
  it(".sandcastle/.env 里的秘密值经它替换成 ***，运行期登记的值也遮（另起的进程登记不到，两层都要）", () => {
    resetSecretsForTest();
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle", ".env"), "MY_TOKEN=supersecret99value\n");
    // 租约的 host 写成「.env 秘密值 - 运行期秘密值」拼起来的串，快照里真的带出两段，两层脱敏各遮掉一半。 / The lease's host is the .env secret and the runtime secret joined by a dash, so the snapshot really carries both and each layer masks its half.
    writeLease(runLockPath(root), { pid: 333, host: "supersecret99value-runtime-only-12345", procStart: "111", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    const start = process.cwd();
    process.chdir(root);
    try {
      // sandcastleEnv() 按进程当前目录读 .sandcastle/.env，进目录再组装。 / sandcastleEnv() reads .sandcastle/.env from the process cwd, so assemble from inside it.
      const redact = consoleRedactor(root);
      registerSecret("runtime-only-12345");
      const raw = JSON.stringify(consoleSnapshot(root));
      const out = redact(raw);
      expect(raw).toContain("supersecret99value-runtime-only-12345");
      expect(out).toBe(redactKnown(redactSecrets(raw, ["supersecret99value"])));
      expect(out).not.toContain("supersecret99value");
      expect(out).not.toContain("runtime-only-12345");
      expect(out).toContain("***-***");
    } finally {
      process.chdir(start);
    }
  });
});
