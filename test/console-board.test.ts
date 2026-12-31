// 看板数据聚合（#1302）：boardFor 纯函数把五个状态源（在跑交付、队列快照、待办、依赖图、合并记录 + 事件）按
// 固定优先级归成五列——卡住（待办 stuck 或依赖图 action）> 待审（待办 prOpen 或依赖图 review）> 在跑（交付记录）
// > 待开工（队列 scheduled / skipped 行）> 已合并（merges.jsonl 且 at 在最近 24 小时内，含恰好 24 小时）——
// 同一议题只进优先级最高的那一列（议题号剥 # 后判重）；顶部四个计数（今日合并 / 在做 / 待审 / 卡住）与列长
// 一致。卡片带议题号、标题（来源优先级：待办 > 队列行 > 依赖图，都没有是空串）、类型标签（来自依赖图同号
// 议题的 labels，原样拷贝）、以及在跑的 phase / startedAt / slotState、待审的 pr / prHref / 留 PR 原因（事件里
// 该议题最后一条 notify 为 leftForHuman / prAwaitingMerge 的 reason 与 phase）、待开工的 blockers（kind blockers
// 的 links 里 #数字 形式的文本）与 queueReason（QueueRow.reason 原样）、卡住的 stuck 标记（原样）、已合并的
// mergedAt。标题与留 PR 原因按 sanitizeText → redact → clipText 清洗（标题 200、原因 300、phase 60）。
// boardForDir 是目录入口（可信作者的确定评论：输入是项目目录、不绑控制台进程内存，给后续跨项目的「工厂总览」
// 复用）：自己读交付记录、队列快照、merges.jsonl、events.jsonl（坏文件按没有处理，不往外抛），待办与依赖图
// 仍由调用方以普通数据传入；两份都没传时卡住列、待审列读工厂快照 board-forge.json（#1379 / #1387：新鲜才用，
// 过期 / 缺失 / 损坏照旧为空；待审票来自快照的 reviewCards，只有标题）。纯函数测试覆盖每条优先级冲突与
// 24 小时边界（#1302 验收标准 1）。
// Board data aggregation (#1302): boardFor, a pure function, folds the five state sources (running deliveries, the
// queue snapshot, to-dos, the deps graph, merge records + events) into five columns by a fixed priority — stuck
// (a stuck to-do or a deps action) > review (a prOpen to-do or a deps review) > running (delivery records) > to-do
// (queue rows scheduled / skipped) > merged (merges.jsonl with at inside the last 24 hours, exactly 24 included) —
// one column per issue, the highest priority winning (deduped on the issue number minus #); the four top counters
// (merged today / running / review / stuck) equal the column lengths. A card carries the issue number, the title
// (source priority: to-do > queue row > deps graph, empty when none), the type labels (copied verbatim from the
// same-numbered deps issue's labels), plus phase / startedAt / slotState on running, pr / prHref / the left-PR
// reason on review (the reason and phase of that issue's last event whose notify is leftForHuman / prAwaitingMerge),
// blockers (the #-number texts among a kind-blockers row's links) and queueReason (QueueRow.reason verbatim) on
// to-do, the stuck mark verbatim on stuck, and mergedAt on merged. Titles and left-PR reasons go through
// sanitizeText → redact → clipText (titles 200, reasons 300, phase 60).
// boardForDir is the directory entry (the trusted author's decision comment: the input is a project directory, not
// bound to the console process's memory, reusable by the future cross-project "factory overview"): it reads the
// delivery records, queue snapshot, merges.jsonl and events.jsonl itself (a broken file counts as none, never
// rethrown), while to-dos and the deps graph still arrive from the caller as plain data; with neither passed the
// stuck and review columns read the factory snapshot board-forge.json (#1379 / #1387: only a fresh one is used, a
// stale / missing / corrupt one leaves them empty as before; the in-review tickets come from the snapshot's
// reviewCards, title only). The pure-function tests
// cover every priority conflict and the 24-hour boundary (#1302's acceptance criterion 1).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BOARD_FORGE_JSON, writeBoardForge, type BoardForge, type BoardForgeCard, type BoardForgeReviewCard } from "../src/board-forge.ts";
import { boardFor, boardForDir } from "../src/console/board.ts";
import type { Board } from "../src/console/board.ts";
import type { DepsIssue } from "../src/console/deps-graph.ts";
import type { DepsState } from "../src/console/deps-panel.ts";
import type { QueuePanel, QueueRow } from "../src/console/queue-panel.ts";
import type { RunningDelivery } from "../src/console/run-panel.ts";
import type { TodoState } from "../src/console/todo-panel.ts";
import { saveDeliveryState } from "../src/delivery-state.ts";
import { EVENTS_FILE, type FailureEvent } from "../src/events.ts";
import { MERGES_FILE, type MergeRecord } from "../src/metrics.ts";
import { writeQueueSnapshot } from "../src/queue-snapshot.ts";
import type { TodoItem } from "../src/todo.ts";

const NOW = Date.parse("2026-12-30T07:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 假秘密：标题 / 原因里的值，断言脱敏后带不出去。 / A fake secret inside titles and reasons, asserted gone after redaction. */
const SECRET = "board-secret-777";

/** 空的队列面板（boardFor 的 queue 缺省形状）。 / An empty queue panel (boardFor's default queue shape). */
const emptyQueue = (): QueuePanel => ({ status: "none", at: null, note: null, rows: [], running: 0 });
/** 造一条在跑交付。 / Make one running delivery. */
const run = (issue: string, o: Partial<RunningDelivery> = {}): RunningDelivery => ({
  issue,
  delivery: `d-${issue}`,
  phase: "gate",
  startedAt: new Date(NOW - 2 * HOUR).toISOString(),
  gateTail: [],
  slotState: null,
  ...o,
});
/** 造一行队列面板。 / Make one queue-panel row. */
const qrow = (issue: string, o: Partial<QueueRow> = {}): QueueRow => ({
  issue,
  href: null,
  state: "scheduled",
  reason: "",
  links: [],
  title: null,
  kind: null,
  ...o,
});
/** 造一条待办。 / Make one to-do item. */
const todoItem = (issue: string, o: Partial<TodoItem> = {}): TodoItem => ({
  kind: "needsTriage",
  issue,
  title: `标题 ${issue}`,
  waitedMs: HOUR,
  overdue: false,
  ...o,
});
/** 造一个依赖图议题。 / Make one deps-graph issue. */
const dep = (number: number, o: Partial<DepsIssue> = {}): DepsIssue => ({
  number,
  title: `依赖标题 ${number}`,
  state: "queued",
  blockers: [],
  ...o,
});
const depsState = (issues: DepsIssue[]): DepsState => ({ fetchedAt: new Date(NOW).toISOString(), issues, views: [] });
const todoState = (items: TodoItem[]): TodoState => ({ items, fetchedAt: new Date(NOW).toISOString() });
/** 造一条合并记录，at 在 hoursAgo 小时前。 / Make one merge record, at hoursAgo hours back. */
const merge = (issue: string, pr: string, hoursAgo: number): MergeRecord => ({ issue, pr, at: new Date(NOW - hoursAgo * HOUR).toISOString() });
/** 造一条事件（notify 缺省不带）。 / Make one event (notify absent by default). */
const ev = (issue: string, hoursAgo: number, phase: string, notify?: FailureEvent["notify"], reason = "原因"): FailureEvent => ({
  at: new Date(NOW - hoursAgo * HOUR).toISOString(),
  issue,
  phase,
  class: "transient",
  reason,
  ...(notify === undefined ? {} : { notify }),
});
/** boardFor 的最小输入，测试按需覆盖。 / boardFor's minimal input, overridden per test. */
const board = (o: Partial<Parameters<typeof boardFor>[0]> = {}): Board =>
  boardFor({ running: [], queue: emptyQueue(), merges: [], events: [], now: NOW, redact: (s) => s.replaceAll(SECRET, "***"), ...o });

describe("boardFor 纯函数", () => {
  it("五个来源全空：五列全空、四个计数都是 0", () => {
    const b = board();
    expect(b.columns).toEqual({ todo: [], running: [], stuck: [], review: [], merged: [] });
    expect(b.counts).toEqual({ mergedToday: 0, running: 0, review: 0, stuck: 0 });
  });

  it("五列各收一张卡、无冲突：在跑卡带 phase / startedAt / slotState，待审卡带 pr / prHref，卡住卡原样带 stuck 标记，已合并卡带 pr / mergedAt", () => {
    const mark = { mode: "decide" as const, category: "沙箱出错", stage: "gate" };
    const b = board({
      running: [run("258", { slotState: "working", phase: "gate" })],
      queue: { ...emptyQueue(), rows: [qrow("1009")] },
      todo: todoState([todoItem("953", { kind: "stuck", stuck: mark }), todoItem("1001", { kind: "prOpen", pr: { id: "1042", url: "https://x/pull/1042" } })]),
      merges: [merge("901", "1101", 2)],
    });
    expect(b.columns.running).toHaveLength(1);
    expect(b.columns.running[0]).toMatchObject({ issue: "258", phase: "gate", startedAt: new Date(NOW - 2 * HOUR).toISOString(), slotState: "working" });
    expect(b.columns.todo.map((c) => c.issue)).toEqual(["1009"]);
    expect(b.columns.stuck).toHaveLength(1);
    expect(b.columns.stuck[0]).toMatchObject({ issue: "953" });
    expect(b.columns.stuck[0].stuck).toEqual(mark);
    expect(b.columns.review).toHaveLength(1);
    expect(b.columns.review[0]).toMatchObject({ issue: "1001", pr: "1042", prHref: "https://x/pull/1042" });
    expect(b.columns.merged).toHaveLength(1);
    expect(b.columns.merged[0]).toMatchObject({ issue: "901", pr: "1101", mergedAt: merge("901", "1101", 2).at });
    expect(b.counts).toEqual({ mergedToday: 1, running: 1, review: 1, stuck: 1 });
  });

  it("依赖图的 action / review 也归卡住 / 待审：卡标题来自依赖图", () => {
    const b = board({ deps: depsState([dep(700, { state: "action" }), dep(800, { state: "review" })]) });
    expect(b.columns.stuck.map((c) => c.issue)).toEqual(["700"]);
    expect(b.columns.stuck[0].title).toBe("依赖标题 700");
    expect(b.columns.review.map((c) => c.issue)).toEqual(["800"]);
  });

  it("优先级：待办卡住压过队列 scheduled（953 场景；队列行带 # 也判得掉），卡里带 stuck 标记", () => {
    const mark = { mode: "error" as const };
    const b = board({
      queue: { ...emptyQueue(), rows: [qrow("#953", { title: "队列标题" })] },
      todo: todoState([todoItem("953", { kind: "stuck", title: "待办标题", stuck: mark })]),
    });
    expect(b.columns.stuck.map((c) => c.issue)).toEqual(["953"]);
    expect(b.columns.stuck[0]).toMatchObject({ title: "待办标题" });
    expect(b.columns.stuck[0].stuck).toEqual(mark);
    expect(b.columns.todo).toEqual([]);
    expect(b.counts.stuck).toBe(1);
  });

  it("优先级：待审压过在跑（1001 场景：prOpen 待办 + ci-waiting 交付），卡里带 pr", () => {
    const b = board({
      running: [run("1001", { phase: "re-review", slotState: "ci-waiting" })],
      todo: todoState([todoItem("1001", { kind: "prOpen", pr: { id: "1042" } })]),
    });
    expect(b.columns.review.map((c) => c.issue)).toEqual(["1001"]);
    expect(b.columns.review[0]).toMatchObject({ pr: "1042" });
    expect(b.columns.running).toEqual([]);
    expect(b.counts.running).toBe(0);
  });

  it("优先级：卡住压过待审（deps action 压过 prOpen 待办），待审键不出现", () => {
    const b = board({
      todo: todoState([todoItem("801", { kind: "prOpen", pr: { id: "9" } })]),
      deps: depsState([dep(801, { state: "action" })]),
    });
    expect(b.columns.stuck.map((c) => c.issue)).toEqual(["801"]);
    expect(b.columns.review).toEqual([]);
    expect(b.columns.stuck[0].pr).toBeUndefined();
  });

  it("优先级：待审压过待开工（deps review 压过 scheduled 行）、在跑压过待开工", () => {
    const b = board({
      running: [run("300")],
      queue: { ...emptyQueue(), rows: [qrow("802"), qrow("300")] },
      deps: depsState([dep(802, { state: "review" })]),
    });
    expect(b.columns.review.map((c) => c.issue)).toEqual(["802"]);
    expect(b.columns.running.map((c) => c.issue)).toEqual(["300"]);
    expect(b.columns.todo).toEqual([]);
  });

  it("队列 running / ended / gone 行不进看板：在跑卡只认交付记录", () => {
    const b = board({
      queue: { ...emptyQueue(), rows: [qrow("1", { state: "running" }), qrow("2", { state: "ended" }), qrow("3", { state: "gone" })] },
    });
    expect(Object.values(b.columns).every((col) => col.length === 0)).toBe(true);
  });

  it("24 小时边界（#1302 验收标准 1）：恰好 24 小时进已合并列，超 1 毫秒丢，解析不了的时刻丢；计数跟着列长", () => {
    const b = board({
      merges: [
        { issue: "901", pr: "1101", at: new Date(NOW - DAY).toISOString() },
        { issue: "902", pr: "1102", at: new Date(NOW - DAY - 1).toISOString() },
        { issue: "903", pr: "1103", at: "not-a-date" },
      ],
    });
    expect(b.columns.merged.map((c) => c.issue)).toEqual(["901"]);
    expect(b.columns.merged[0].mergedAt).toBe(new Date(NOW - DAY).toISOString());
    expect(b.counts.mergedToday).toBe(1);
  });

  it("待开工卡：kind blockers 的行带 links 里的 #数字，missingBlockers / fileConflict 不带 blockers；queueReason 是 reason 原样，scheduled 行（reason 空串）不带 queueReason", () => {
    const b = board({
      queue: {
        ...emptyQueue(),
        rows: [
          qrow("1101", { state: "skipped", reason: "在等议题关闭", kind: "blockers", links: [{ text: "#1100", href: null }, { text: "不是号", href: null }, { text: "#abc", href: null }] }),
          qrow("1102", { state: "skipped", reason: "缺 blocker 信息", kind: "missingBlockers", links: [{ text: "#999", href: null }] }),
          qrow("1103", { state: "skipped", reason: "与在跑的 #258 都改 src/a.ts", kind: "fileConflict", links: [] }),
          qrow("1009"),
        ],
      },
    });
    expect(b.columns.todo.map((c) => c.issue)).toEqual(["1101", "1102", "1103", "1009"]);
    expect(b.columns.todo[0].blockers).toEqual(["#1100"]);
    expect(b.columns.todo[0].queueReason).toBe("在等议题关闭");
    expect(b.columns.todo[1].blockers).toBeUndefined();
    expect(b.columns.todo[1].queueReason).toBe("缺 blocker 信息");
    expect(b.columns.todo[2].blockers).toBeUndefined();
    expect(b.columns.todo[3].queueReason).toBeUndefined();
  });

  it("留 PR 原因：同议题最后一条 notify 为 leftForHuman / prAwaitingMerge 的事件算数（后者压前者），不带 notify 的事件不抵消，别的议题不串", () => {
    const b = board({
      todo: todoState([todoItem("1001", { kind: "prOpen" })]),
      events: [
        ev("1001", 12, "land", "leftForHuman", "PR 已开留给人合"),
        ev("1001", 2, "review", "prAwaitingMerge", "等 CI 过了就合"),
        ev("1001", 1, "gate", undefined, "不带 notify 的事件"),
        ev("959", 1, "merge", "leftForHuman", "别的议题"),
      ],
    });
    expect(b.columns.review[0]).toMatchObject({ leftReason: "等 CI 过了就合", leftPhase: "review" });
  });

  it("原因码（#1349）：最后一条留 PR 事件是 prAwaitingMerge 时卡带 leftCode autoMergeOff（待办与依赖图两个来源都派生），leftForHuman 与没有事件的不带", () => {
    const both = board({
      todo: todoState([todoItem("1001", { kind: "prOpen" })]),
      deps: depsState([dep(803, { state: "review" })]),
      events: [ev("1001", 1, "merge", "prAwaitingMerge", "autoMerge 关着，留给人合并"), ev("803", 2, "review", "prAwaitingMerge", "等 CI 过了就合")],
    });
    expect(both.columns.review.find((c) => c.issue === "1001")).toMatchObject({ leftCode: "autoMergeOff" });
    expect(both.columns.review.find((c) => c.issue === "803")).toMatchObject({ leftCode: "autoMergeOff" });
    const human = board({
      todo: todoState([todoItem("1001", { kind: "prOpen" })]),
      events: [ev("1001", 1, "land", "leftForHuman", "PR 留给人审")],
    });
    expect(human.columns.review[0]).not.toHaveProperty("leftCode");
    const none = board({ todo: todoState([todoItem("1001", { kind: "prOpen" })]) });
    expect(none.columns.review[0]).not.toHaveProperty("leftCode");
  });

  it("评审摘要（#1305）：prOpen 待办的 review.summary 走同一套清洗进卡（上游截过 300，这里再按原因上限截），没有 review 的卡与依赖图 review 卡不带这个字段", () => {
    const b = board({
      todo: todoState([todoItem("1001", { kind: "prOpen", pr: { id: "1042" }, review: { summary: `实现与验收说明一致 ${SECRET}` } }), todoItem("1002", { kind: "prOpen", pr: { id: "1043" } })]),
      deps: depsState([dep(803, { state: "review" })]),
    });
    expect(b.columns.review.map((c) => c.issue)).toEqual(["1001", "1002", "803"]);
    expect(b.columns.review[0].reviewSummary).toBe("实现与验收说明一致 ***");
    expect(b.columns.review[0].reviewSummary).not.toContain(SECRET);
    expect("reviewSummary" in b.columns.review[1]).toBe(false);
    expect("reviewSummary" in b.columns.review[2]).toBe(false);
  });

  it("标题来源优先级：待办 > 队列行 > 依赖图，哪个来源都没有时空串", () => {
    const b = board({
      queue: { ...emptyQueue(), rows: [qrow("401", { title: "队列标题" })] },
      deps: depsState([dep(401), dep(402, { state: "review" })]),
      todo: todoState([todoItem("401", { title: "待办标题" })]),
      merges: [merge("403", "9", 1)],
    });
    const byIssue = (issue: string) => [...b.columns.todo, ...b.columns.review, ...b.columns.merged].find((c) => c.issue === issue);
    expect(byIssue("401")?.title).toBe("待办标题");
    expect(byIssue("402")?.title).toBe("依赖标题 402");
    expect(byIssue("403")?.title).toBe("");
  });

  it("清洗顺序 sanitizeText → redact → clipText：控制字符先剥、秘密遮掉，标题截 200、queueReason 与留 PR 原因截 300、phase 截 60（#1302 验收标准 2）", () => {
    const longTitle = `左\u202e右\u0007 ${SECRET} ${"长".repeat(300)}`;
    const longReason = `${SECRET} ${"由".repeat(400)}`;
    const longPhase = `阶段${"p".repeat(80)}`;
    const b = board({
      todo: todoState([todoItem("500", { kind: "stuck", title: longTitle }), todoItem("600", { kind: "prOpen" })]),
      queue: { ...emptyQueue(), rows: [qrow("501", { state: "skipped", reason: longReason, kind: "untrusted" })] },
      events: [ev("600", 1, longPhase, "leftForHuman", longReason)],
    });
    const stuck = b.columns.stuck[0];
    expect(stuck.title).toHaveLength(200);
    expect(stuck.title).toContain("左右");
    expect(stuck.title).toContain("***");
    expect(stuck.title).not.toContain(SECRET);
    expect(stuck.title).not.toMatch(/[\u0000-\u0008\u202e]/);
    expect(b.columns.todo[0].queueReason).toHaveLength(300);
    expect(b.columns.todo[0].queueReason).toContain("***");
    expect(b.columns.todo[0].queueReason).not.toContain(SECRET);
    expect(b.columns.todo[0].blockers).toBeUndefined();
    const review = b.columns.review[0];
    expect(review.leftReason).toHaveLength(300);
    expect(review.leftReason).not.toContain(SECRET);
    expect(review.leftPhase).toHaveLength(60);
  });

  it("类型标签只从依赖图同号议题来（原样拷贝），没有依赖图或没这条议题时空数组", () => {
    const b = board({
      queue: { ...emptyQueue(), rows: [qrow("500", { title: "队列标题" }), qrow("501")] },
      deps: depsState([dep(500, { labels: ["界面", "性能", "文档"] })]),
    });
    expect(b.columns.todo[0].labels).toEqual(["界面", "性能", "文档"]);
    expect(b.columns.todo[1].labels).toEqual([]);
    expect(board({ queue: { ...emptyQueue(), rows: [qrow("500")] } }).columns.todo[0].labels).toEqual([]);
  });

  it("todo / deps 缺省（undefined）不抛错，其余来源照常归类", () => {
    const b = board({ running: [run("258")], queue: { ...emptyQueue(), rows: [qrow("1009")] } });
    expect(b.columns.running.map((c) => c.issue)).toEqual(["258"]);
    expect(b.columns.todo.map((c) => c.issue)).toEqual(["1009"]);
    expect(b.counts).toEqual({ mergedToday: 0, running: 1, review: 0, stuck: 0 });
  });
});

describe("boardForDir 目录入口", () => {
  /** .sandcastle/logs 目录（saveDeliveryState / writeQueueSnapshot 自己会建，merges / events 要手动）。 / The .sandcastle/logs dir (saveDeliveryState / writeQueueSnapshot make their own; merges / events need it by hand). */
  const mkdirLogs = (root: string): void => {
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  };
  const seed = (root: string): void => {
    saveDeliveryState(root, {
      repo: root,
      issue: "300",
      delivery: "d-300",
      attempt: 1,
      attempts: 1,
      phase: "gate",
      phaseResult: "running",
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      slotState: "working",
      resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date(NOW).toISOString() },
    });
    writeQueueSnapshot(root, {
      at: new Date(NOW).toISOString(),
      tickets: [
        { issue: "301", state: "scheduled" },
        { issue: "302", state: "skipped", reason: { kind: "blockers", issues: ["#1100"] } },
      ],
    });
    mkdirLogs(root);
    writeFileSync(join(root, MERGES_FILE), `${JSON.stringify({ issue: "901", pr: "1101", at: new Date(NOW - 2 * HOUR).toISOString() })}\n`);
    writeFileSync(join(root, EVENTS_FILE), `${JSON.stringify({ at: new Date(NOW - HOUR).toISOString(), issue: "300", phase: "gate", class: "transient", reason: "原因" })}\n`);
  };

  it("种子目录读出五源：交付记录进在跑、队列行进待开工（blockers 带出）、merges 进已合并；待办与依赖图由调用方传入", () => {
    const root = mkdtempSync(join(tmpdir(), "sandcastle-board-"));
    try {
      seed(root);
      const b = boardForDir(root, { now: NOW, todo: todoState([todoItem("953", { kind: "stuck" })]), deps: depsState([dep(700, { state: "review" })]) });
      expect(b.columns.running.map((c) => c.issue)).toEqual(["300"]);
      expect(b.columns.running[0]).toMatchObject({ phase: "gate", slotState: "working" });
      expect(b.columns.todo.map((c) => c.issue)).toEqual(["301", "302"]);
      expect(b.columns.todo[1].blockers).toEqual(["#1100"]);
      expect(b.columns.merged.map((c) => c.issue)).toEqual(["901"]);
      expect(b.columns.stuck.map((c) => c.issue)).toEqual(["953"]);
      expect(b.columns.review.map((c) => c.issue)).toEqual(["700"]);
      expect(b.counts).toEqual({ mergedToday: 1, running: 1, review: 1, stuck: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("坏文件不外抛：坏 merges 行被跳过（同文件的好行照读）、坏 events 整个按没有、队列 corrupt 时待开工列照常为空", () => {
    const root = mkdtempSync(join(tmpdir(), "sandcastle-board-"));
    try {
      seed(root);
      writeFileSync(join(root, MERGES_FILE), `这不是 json\n${readFileSync(join(root, MERGES_FILE), "utf8")}`);
      writeFileSync(join(root, EVENTS_FILE), "也不是 json\n");
      writeFileSync(join(root, ".sandcastle/logs/queue.json"), "队列快照坏了");
      const b = boardForDir(root, { now: NOW });
      expect(b.columns.merged.map((c) => c.issue)).toEqual(["901"]);
      expect(b.columns.todo).toEqual([]);
      expect(b.columns.running.map((c) => c.issue)).toEqual(["300"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("目录全空（文件都不在）：五列全空、不抛错", () => {
    const root = mkdtempSync(join(tmpdir(), "sandcastle-board-"));
    try {
      expect(boardForDir(root, { now: NOW })).toEqual({
        columns: { todo: [], running: [], stuck: [], review: [], merged: [] },
        counts: { mergedToday: 0, running: 0, review: 0, stuck: 0 },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("boardForDir 读工厂快照填卡住列与待审列（#1379 验收标准 3、#1387 验收标准 2）", () => {
  const MINUTE = 60_000;
  /** 往目录里种上交付记录、队列快照、merges、events（同上一个 describe 的种子）。 / Seeds delivery records, the queue snapshot, merges and events (the previous describe's seed). */
  const seed = (root: string): void => {
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    saveDeliveryState(root, {
      repo: root,
      issue: "300",
      delivery: "d-300",
      attempt: 1,
      attempts: 1,
      phase: "gate",
      phaseResult: "running",
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      slotState: "working",
      resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date(NOW).toISOString() },
    });
    writeQueueSnapshot(root, { at: new Date(NOW).toISOString(), tickets: [{ issue: "301", state: "scheduled" }] });
    writeFileSync(join(root, MERGES_FILE), `${JSON.stringify({ issue: "901", pr: "1101", at: new Date(NOW - 2 * HOUR).toISOString() })}\n`);
  };
  /** 写一份工厂快照：缺省 5 分钟前写、轮询间隔 1 分钟（过期阈值落回 10 分钟的下限）。传 `review: N` 就合成 N 张待审票（议题 971 起、标题「等人审的 PR <议题号>」），要指定内容用 `reviewCards`。 / Writes a factory snapshot: by default written 5 minutes ago with a 1-minute poll interval (the staleness threshold falls back to the 10-minute floor). `review: N` synthesizes N in-review cards (from issue 971, titled "等人审的 PR <issue>"); pass `reviewCards` to set them outright. */
  const seedForge = (
    root: string,
    o: { at?: string; pollIntervalMs?: number; review?: number; reviewCards?: BoardForgeReviewCard[]; cards?: BoardForgeCard[] } = {},
  ): BoardForge => {
    const reviewCards = o.reviewCards ?? Array.from({ length: o.review ?? 0 }, (_, i): BoardForgeReviewCard => ({ issue: 971 + i, title: `等人审的 PR ${971 + i}` }));
    const snap: BoardForge = {
      at: o.at ?? new Date(NOW - 5 * MINUTE).toISOString(),
      pollIntervalMs: o.pollIntervalMs ?? MINUTE,
      review: o.review ?? reviewCards.length,
      stuck: o.cards?.length ?? 0,
      stuckCards: o.cards ?? [],
      reviewCards,
    };
    writeBoardForge(root, snap);
    return snap;
  };
  const tempRoot = (): string => mkdtempSync(join(tmpdir(), "sandcastle-board-forge-"));
  const stuckOf = (root: string, o: Parameters<typeof boardForDir>[1] = {}): Board["columns"]["stuck"] => boardForDir(root, { now: NOW, ...o }).columns.stuck;
  const reviewOf = (root: string, o: Parameters<typeof boardForDir>[1] = {}): Board["columns"]["review"] => boardForDir(root, { now: NOW, ...o }).columns.review;

  it("新鲜快照：卡住票逐张成卡（标题、原因在 stuck.excerpt、阶段在 stuck.stage、mode 是 error），待审票也逐张成卡（只有标题，不带 PR 号 / 评审摘要），其他列与计数照旧（验收标准 2）", () => {
    const root = tempRoot();
    try {
      seed(root);
      seedForge(root, { review: 2, cards: [{ issue: 953, title: "卡住的票 953", reason: "测试挂了", phase: "gate" }, { issue: 951, title: "卡住的票 951" }] });
      const b = boardForDir(root, { now: NOW });
      // 照快照里的顺序列出；原因 / 阶段有才带键。 / Listed in snapshot order; reason / phase ride only when present.
      expect(b.columns.stuck).toEqual([
        { issue: "953", title: "卡住的票 953", labels: [], stuck: { mode: "error", excerpt: "测试挂了", stage: "gate" } },
        { issue: "951", title: "卡住的票 951", labels: [], stuck: { mode: "error" } },
      ]);
      // 照快照里的顺序列出；议题号是字符串，卡上只有标题——快照不存 PR 号和评审摘要，卡上就不带。 / Listed in
      // snapshot order; the issue number is a string and the card carries only a title — the snapshot keeps no PR
      // number or review summary, so the card has neither.
      expect(b.columns.review).toEqual([
        { issue: "971", title: "等人审的 PR 971", labels: [] },
        { issue: "972", title: "等人审的 PR 972", labels: [] },
      ]);
      expect(b.columns.todo.map((c) => c.issue)).toEqual(["301"]);
      expect(b.columns.running.map((c) => c.issue)).toEqual(["300"]);
      expect(b.columns.merged.map((c) => c.issue)).toEqual(["901"]);
      expect(b.counts).toEqual({ mergedToday: 1, running: 1, review: 2, stuck: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("不传 now 按当前时刻判新鲜：刚写的快照出卡住卡和待审卡", () => {
    const root = tempRoot();
    try {
      seedForge(root, { at: new Date().toISOString(), review: 1, cards: [{ issue: 953, title: "卡住的票 953" }] });
      const b = boardForDir(root);
      expect(b.columns.stuck.map((c) => c.issue)).toEqual(["953"]);
      expect(b.columns.review.map((c) => c.issue)).toEqual(["971"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("过期（超过阈值；恰好等于阈值算新鲜）、at 在未来超过阈值、缺失、坏 JSON、超字节上限：卡住列、待审列照旧为空、不抛错，其他列照常（验收标准 2）", () => {
    const root = tempRoot();
    try {
      seed(root);
      // 恰好 10 分钟：新鲜。 / Exactly 10 minutes: fresh.
      seedForge(root, { at: new Date(NOW - 10 * MINUTE).toISOString(), review: 1, cards: [{ issue: 953, title: "卡住的票 953" }] });
      expect(stuckOf(root).map((c) => c.issue)).toEqual(["953"]);
      expect(reviewOf(root).map((c) => c.issue)).toEqual(["971"]);
      // 过期 1 毫秒 / 在未来 10 分钟又 1 毫秒：都按过期（isBoardForgeFresh 取绝对差）。 / One millisecond too old / one
      // millisecond over 10 minutes in the future: both stale (isBoardForgeFresh judges by absolute difference).
      seedForge(root, { at: new Date(NOW - 10 * MINUTE - 1).toISOString(), review: 1, cards: [{ issue: 953, title: "卡住的票 953" }] });
      expect(stuckOf(root)).toEqual([]);
      expect(reviewOf(root)).toEqual([]);
      seedForge(root, { at: new Date(NOW + 10 * MINUTE + 1).toISOString(), review: 1, cards: [{ issue: 953, title: "卡住的票 953" }] });
      expect(stuckOf(root)).toEqual([]);
      expect(reviewOf(root)).toEqual([]);
      // 间隔 1 小时：阈值是 2 小时，11 分钟前的快照仍新鲜（阈值跟着文件里的间隔走）。 / A 1-hour interval: the
      // threshold is 2 hours, so a snapshot 11 minutes old is still fresh (the threshold follows the file's interval).
      seedForge(root, { at: new Date(NOW - 11 * MINUTE).toISOString(), pollIntervalMs: 60 * MINUTE, review: 1, cards: [{ issue: 953, title: "卡住的票 953" }] });
      expect(stuckOf(root).map((c) => c.issue)).toEqual(["953"]);
      expect(reviewOf(root).map((c) => c.issue)).toEqual(["971"]);
      // 坏 JSON：整份按没有。 / Broken JSON: the whole file reads as none.
      writeFileSync(join(root, BOARD_FORGE_JSON), "{ 坏的 JSON");
      expect(stuckOf(root)).toEqual([]);
      expect(reviewOf(root)).toEqual([]);
      // 缺失：按没有。 / Missing: none.
      rmSync(join(root, BOARD_FORGE_JSON));
      const b = boardForDir(root, { now: NOW });
      expect(b.columns.stuck).toEqual([]);
      expect(b.columns.review).toEqual([]);
      expect(b.counts).toEqual({ mergedToday: 1, running: 1, review: 0, stuck: 0 });
      // maxBytes 夹的是文件大小：差 1 个字节整份读不出（不给上限读得出，证明变红出自上限）。 / maxBytes caps the file
      // size: one byte short the whole file reads as none (uncapped it reads, so the red comes from the cap).
      seedForge(root, { review: 1, cards: [{ issue: 953, title: "卡住的票 953" }] });
      const size = statSync(join(root, BOARD_FORGE_JSON)).size;
      expect(stuckOf(root, { maxBytes: size }).map((c) => c.issue)).toEqual(["953"]);
      expect(reviewOf(root, { maxBytes: size }).map((c) => c.issue)).toEqual(["971"]);
      expect(stuckOf(root, { maxBytes: size - 1 })).toEqual([]);
      expect(reviewOf(root, { maxBytes: size - 1 })).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("传了待办或依赖图时不读快照：卡住列、待审列只来自传入的数据（空待办也是传了）", () => {
    const root = tempRoot();
    try {
      seedForge(root, { cards: [{ issue: 953, title: "快照里的卡住票 953" }] });
      expect(stuckOf(root, { todo: todoState([]) })).toEqual([]);
      expect(stuckOf(root, { deps: depsState([]) })).toEqual([]);
      expect(stuckOf(root, { todo: todoState([todoItem("960", { kind: "stuck", stuck: { mode: "decide" } })]), deps: depsState([]) }).map((c) => c.issue)).toEqual(["960"]);
      expect(stuckOf(root, { deps: depsState([dep(970, { state: "action" })]) }).map((c) => c.issue)).toEqual(["970"]);
      // 快照里同时有 1 张卡住票、1 张待审票：待审列同样只认传入的数据。 / The snapshot holds one stuck and one
      // in-review ticket at the same time: the review column likewise only trusts what was passed in.
      seedForge(root, { review: 1, cards: [{ issue: 953, title: "快照里的卡住票 953" }] });
      expect(reviewOf(root, { todo: todoState([]) })).toEqual([]);
      expect(reviewOf(root, { deps: depsState([]) })).toEqual([]);
      const passed = reviewOf(root, { todo: todoState([todoItem("980", { kind: "prOpen", pr: { id: "1980" } })]), deps: depsState([]) });
      expect(passed.map((c) => c.issue)).toEqual(["980"]);
      expect(passed[0].pr).toBe("1980");
      expect(reviewOf(root, { deps: depsState([dep(970, { state: "review" })]) }).map((c) => c.issue)).toEqual(["970"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("同一张票既卡住又开着 PR（两份清单里都有）：只进卡住列，待审列里没有它——卡住 > 待审；待审计数是待审列的长度，可以比快照里的 review 小（验收标准 2）", () => {
    const root = tempRoot();
    try {
      const snap = seedForge(root, {
        review: 2,
        cards: [{ issue: 953, title: "卡住的票 953" }],
        reviewCards: [
          { issue: 953, title: "等人审的 PR 953" },
          { issue: 971, title: "等人审的 PR 971" },
        ],
      });
      expect(snap.review).toBe(2);
      const b = boardForDir(root, { now: NOW });
      expect(b.columns.stuck.map((c) => c.issue)).toEqual(["953"]);
      expect(b.columns.review.map((c) => c.issue)).toEqual(["971"]);
      expect(b.counts).toEqual({ mergedToday: 0, running: 0, review: 1, stuck: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("待审卡带 events.jsonl 里留 PR 的原因与阶段（有才带），与待办项来的待审卡同一套；快照不存 PR 号，卡上没有 pr / prHref / 评审摘要", () => {
    const root = tempRoot();
    try {
      seedForge(root, { review: 2, cards: [{ issue: 953, title: "卡住的票 953" }] });
      writeFileSync(join(root, EVENTS_FILE), `${JSON.stringify(ev("971", 1, "land", "leftForHuman", "等自动合并开着"))}\n`);
      // 卡住票 953 即使也有一条留 PR 事件，卡住卡上不带它（留 PR 原因只上待审卡）。 / Stuck ticket 953 gets no
      // left-PR reason on its card even with a left-PR event of its own (the reason rides review cards only).
      writeFileSync(join(root, EVENTS_FILE), `${readFileSync(join(root, EVENTS_FILE), "utf8")}${JSON.stringify(ev("953", 1, "gate", "leftForHuman", "卡住票的原因"))}\n`);
      const b = boardForDir(root, { now: NOW });
      expect(b.columns.review).toEqual([
        { issue: "971", title: "等人审的 PR 971", labels: [], leftReason: "等自动合并开着", leftPhase: "land" },
        { issue: "972", title: "等人审的 PR 972", labels: [] },
      ]);
      expect(Object.keys(b.columns.review[1]).sort()).toEqual(["issue", "labels", "title"]);
      expect(b.columns.stuck).toEqual([{ issue: "953", title: "卡住的票 953", labels: [], stuck: { mode: "error" } }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("旧文件没有 reviewCards（#1387 之前控制器写的）：卡住列照常出卡，待审列为空——不拿文件里的 review 数冒充卡（验收标准 2）", () => {
    const root = tempRoot();
    try {
      mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
      writeFileSync(
        join(root, BOARD_FORGE_JSON),
        JSON.stringify({ at: new Date(NOW - 5 * MINUTE).toISOString(), pollIntervalMs: MINUTE, review: 3, stuck: 1, stuckCards: [{ issue: 953, title: "卡住的票 953" }] }),
      );
      const b = boardForDir(root, { now: NOW });
      expect(b.columns.stuck.map((c) => c.issue)).toEqual(["953"]);
      expect(b.columns.review).toEqual([]);
      expect(b.counts.review).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("清洗顺序 sanitizeText → redact → clipText：控制字符先剥、秘密遮掉，标题截 200、原因截 300、阶段截 60；清洗成空串的原因 / 阶段不带键（卡住票、待审票都过）", () => {
    const root = tempRoot();
    try {
      // 秘密值夹在控制字符之间：先剥控制字符 redact 才认得（#1089 的顺序）。61 的标题 / 原因正好 200 / 300 码点，
      // 62 的超长（读端先截到 200 / 300，这里再过一遍链），阶段读端不截、由这里截到 60。待审票 65 / 66 / 67 的标题
      // 与 61 / 62 / 63 一一对应，走同一条链；69 的标题夹一个双向控制字符，剥掉后前后两半接上。
      // The secret sits between control characters: stripping them first is what lets redact match (the #1089 order).
      // 61's title / reason are exactly 200 / 300 code points, 62's are oversized (the reader clips them to 200 / 300
      // and the chain runs again here), and the phase is unclipped by the reader and clipped to 60 here. The in-review
      // titles 65 / 66 / 67 mirror 61 / 62 / 63 and run the same chain; 69's title hides a bidi control character,
      // stripped so its two halves join up.
      seedForge(root, {
        cards: [
          { issue: 61, title: `标\u0007题 ${SECRET} ${"字".repeat(176)}`, reason: `原\u0007因 ${SECRET} ${"因".repeat(276)}`, phase: `land\u202e${"段".repeat(70)}` },
          { issue: 62, title: "字".repeat(500), reason: "因".repeat(500), phase: "gate" },
          { issue: 63, title: "", reason: "\u0007", phase: "" },
        ],
        reviewCards: [
          { issue: 65, title: `标\u0007题 ${SECRET} ${"字".repeat(176)}` },
          { issue: 66, title: "字".repeat(500) },
          { issue: 67, title: "" },
          { issue: 69, title: "标\u202e题" },
          // 制表符、换行、回车、反斜杠、全角近形字、ANSI 转义序列：与看板其他标题走同一条链、得同一个结果——回车与转义
          // 序列剥掉，制表符 / 换行 / 反斜杠 / 近形字原样留着（页面只用 textContent 画，不做归一化）。
          // Tab, line feed, carriage return, backslash, full-width look-alikes and an ANSI escape sequence: the same
          // chain and the same result as every other board title — the carriage return and the escape sequence go, while
          // the tab / line feed / backslash / look-alikes stay verbatim (the page only draws through textContent and
          // never normalizes).
          { issue: 70, title: "第\t一行\r\n第二行 \\反斜杠 ｉｌ０１" },
          { issue: 71, title: "\u001b[31m红字\u001b[0m" },
        ],
      });
      const b = boardForDir(root, { now: NOW, redact: (s) => s.replaceAll(SECRET, "***") });
      // 控制字符是剥掉、不补空格。 / Control characters are stripped, never replaced by a space.
      expect(b.columns.stuck).toEqual([
        { issue: "61", title: `标题 *** ${"字".repeat(176)}`, labels: [], stuck: { mode: "error", excerpt: `原因 *** ${"因".repeat(276)}`, stage: `land${"段".repeat(56)}` } },
        { issue: "62", title: "字".repeat(200), labels: [], stuck: { mode: "error", excerpt: "因".repeat(300), stage: "gate" } },
        { issue: "63", title: "", labels: [], stuck: { mode: "error" } },
      ]);
      expect(b.columns.review).toEqual([
        { issue: "65", title: `标题 *** ${"字".repeat(176)}`, labels: [] },
        { issue: "66", title: "字".repeat(200), labels: [] },
        { issue: "67", title: "", labels: [] },
        { issue: "69", title: "标题", labels: [] },
        { issue: "70", title: "第\t一行\n第二行 \\反斜杠 ｉｌ０１", labels: [] },
        { issue: "71", title: "红字", labels: [] },
      ]);
      expect(JSON.stringify(b)).not.toContain(SECRET);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("不传 redact 时用这个项目自己的 .sandcastle/.env 脱敏（与工厂总览读同一个文件时同一条链）", () => {
    const root = tempRoot();
    // 不像任何已知令牌格式的值：遮掉它只能出自项目 .env，不是 redactKnown 的通用样式。 / A value shaped like no
    // known token format: only the project .env can mask it, never redactKnown's generic patterns.
    const token = "board-forge-token-7777";
    try {
      mkdirSync(join(root, ".sandcastle"), { recursive: true });
      writeFileSync(join(root, ".sandcastle", ".env"), `GH_TOKEN=${token}\n`);
      seedForge(root, {
        cards: [{ issue: 64, title: `标题 ${token}`, reason: `原因 ${token}`, phase: "land" }],
        reviewCards: [{ issue: 68, title: `等人审的 PR ${token}` }],
      });
      const b = boardForDir(root, { now: NOW });
      expect(b.columns.stuck).toEqual([{ issue: "64", title: "标题 ***", labels: [], stuck: { mode: "error", excerpt: "原因 ***", stage: "land" } }]);
      expect(b.columns.review).toEqual([{ issue: "68", title: "等人审的 PR ***", labels: [] }]);
      expect(JSON.stringify(b)).not.toContain(token);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
