// 队列快照（#687、#912）的测试：queueRecorder 按 plan() 的跳过分支记每个议题的状态和原因（后记覆盖先记、按首次
// 出现的顺序输出）、judgeQueue 用注入的假回调逐个议题判定 scheduled / skipped + reason（覆盖 9 种 kind 里所有有
// 记录点的、noSlot 满位、判定惰性、quiet 透传）、refreshRunning 给空位占满的轮次沿用上一轮快照并刷新 running、
// markLimit 给当天上限预检失败的轮次沿用上一轮快照并把其余候选标成 limit、ticket 可带议题标题（#1110：三种
// 状态都能带、拿不到或空串不写、refreshRunning / markLimit 沿用保留并用 titleOf 补新在跑议题、readQueueSnapshot
// 只认字符串）、writeQueueSnapshot 原子写 + 失败只警告、readQueueSnapshot 对缺失 / 坏 JSON / 字段不对一律
// undefined（未知 kind 整条丢、不当作放行）、writeSnapshotsSeparately 让指标和快照各自兜各自的错。
// Queue-snapshot tests (#687, #912): queueRecorder records each ticket's state and reason per plan()'s skip branches
// (later writes overwrite earlier ones, output keeps first-occurrence order), judgeQueue judges scheduled / skipped +
// reason per ticket with injected fake callbacks (every kind with a recording point, noSlot when slots fill up, lazy
// deps, quiet passthrough), refreshRunning carries the previous snapshot across a slots-all-taken pass while
// refreshing running, markLimit carries it across the pass whose day-cap precheck failed and marks the other
// candidates limit, writeQueueSnapshot writes atomically and only warns on failure, readQueueSnapshot returns
// undefined for missing files / broken JSON / mistyped fields (an unknown kind drops its ticket, never passing it
// through), and writeSnapshotsSeparately lets metrics and the snapshot fail independently.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { carrySince, judgeQueue, markLimit, QUEUE_JSON, queueRecorder, readQueueSnapshot, refreshRunning, writeQueueSnapshot, writeSnapshotsSeparately, type QueueCtx, type QueueDeps, type QueueReason, type QueueSnapshot } from "../src/queue-snapshot.ts";
import { cancelledLocal } from "../src/delivery-state.ts";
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

  it("同一个议题后记的覆盖先记的，输出按首次出现的顺序排列（验收标准 1）", () => {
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

  it("schedule / running / skip 带 title；不传或空串时不写 title 字段（验收标准 1，#1110）", () => {
    const rec = queueRecorder();
    rec.running("601", "在跑的标题");
    rec.schedule("602", "开工的标题");
    rec.skip("603", { kind: "noSlot" }, "没开工的标题");
    rec.running("604");
    rec.schedule("605", "");
    rec.skip("606", { kind: "limit" }, "");
    const tickets = rec.done(AT).tickets;
    expect(tickets).toEqual([
      { issue: "601", state: "running", title: "在跑的标题" },
      { issue: "602", state: "scheduled", title: "开工的标题" },
      { issue: "603", state: "skipped", reason: { kind: "noSlot" }, title: "没开工的标题" },
      { issue: "604", state: "running" },
      { issue: "605", state: "scheduled" },
      { issue: "606", state: "skipped", reason: { kind: "limit" } },
    ]);
    // 拿不到或空串的三条不带 title 键（toEqual 会忽略 undefined 值，这里显式断言键不存在）。 / The three tickets without a title carry no title key (toEqual ignores undefined values, so assert the key's absence explicitly).
    for (const i of [3, 4, 5]) expect(tickets[i]).not.toHaveProperty("title");
  });

  it("同一个议题后记的覆盖先记的：title 也跟着整体覆盖（验收标准 1，#1110）", () => {
    const rec = queueRecorder();
    rec.schedule("701", "旧标题");
    rec.skip("701", { kind: "closed" });
    rec.running("702");
    rec.skip("702", { kind: "limit" }, "新标题");
    const tickets = rec.done(AT).tickets;
    expect(tickets).toEqual([
      { issue: "701", state: "skipped", reason: { kind: "closed" } },
      { issue: "702", state: "skipped", reason: { kind: "limit" }, title: "新标题" },
    ]);
    // 后记没带 title 就整体覆盖掉先记的标题。 / A later record without a title drops the earlier one wholesale.
    expect(tickets[0]).not.toHaveProperty("title");
  });
});

/** judgeQueue 测试用的假候选议题：只有议题号和正文。 / A fake candidate for judgeQueue tests: only number and body. */
type FakeIssue = { number: number; body: string };
const issue = (n: number): FakeIssue => ({ number: n, body: `#${n} 的正文` });

/** 假依赖：全放行、按编号排序；各用例在其上只覆写要测的那一支。 / Fake deps: everything passes, sorted by number; each case overrides only the branch it exercises. */
const baseDeps = (): QueueDeps<FakeIssue> => ({
  sort: (a, b) => a.number - b.number,
  isCancelled: () => false,
  untrusted: () => false,
  missingBlockers: () => [],
  openBlockers: () => [],
  files: () => [],
  issueState: () => "open",
  resolveTarget: () => "main",
  dependencyCheck: () => undefined,
});
const baseCtx = (over: Partial<QueueCtx> = {}): QueueCtx => ({
  taken: new Map(),
  awaitingReview: new Set(),
  running: new Set(),
  quiet: false,
  ...over,
});

describe("judgeQueue", () => {
  it("逐种判定每种 reason：cancelledLocally 在排序前过滤记在最前，其余按 sort 排序逐支命中（验收标准 1）", () => {
    // 候选故意乱序：212 号排最后却因 cancelledLocally 的过滤先记，其余按 deps.sort 的编号顺序出结果。
    // Candidates deliberately shuffled: #212 sorts last yet records first (the cancelledLocally filter precedes the
    // sort), the rest come out in deps.sort's number order.
    const candidates = [212, 201, 203, 202, 206, 207, 208, 210, 204].map(issue);
    const verdicts = judgeQueue(
      candidates,
      99,
      {
        ...baseDeps(),
        isCancelled: (c) => c.number === 212,
        untrusted: (c) => c.number === 202,
        openBlockers: (c) => (c.number === 201 ? [301, 302] : []),
        missingBlockers: (c) => (c.number === 203 ? [303] : []),
        files: (c) => (c.number === 204 ? ["src/a.ts"] : []),
        issueState: (c) => (c.number === 206 ? "closed" : "open"),
        resolveTarget: (c) => {
          if (c.number === 207) throw new Error("多个 branch: 标签");
          return "feat/x";
        },
        dependencyCheck: (c, target) =>
          c.number === 208
            ? { kind: "dependencyBranch", blocker: "#209", mergedOn: "other", target }
            : c.number === 210
              ? { kind: "dependencyBranch", blocker: "#211", target }
              : undefined,
      },
      baseCtx({ taken: new Map([["src/a.ts", 205]]), awaitingReview: new Set([205]) }),
    );
    expect(verdicts).toEqual([
      { issue: issue(212), state: "skipped", reason: { kind: "cancelledLocally" } },
      { issue: issue(201), state: "skipped", reason: { kind: "blockers", issues: ["#301", "#302"] } },
      { issue: issue(202), state: "skipped", reason: { kind: "untrusted" } },
      { issue: issue(203), state: "skipped", reason: { kind: "missingBlockers", issues: ["#303"] } },
      { issue: issue(204), state: "skipped", reason: { kind: "fileConflict", owner: "205", ownerKind: "review", file: "src/a.ts" } },
      { issue: issue(206), state: "skipped", reason: { kind: "closed" } },
      { issue: issue(207), state: "skipped", reason: { kind: "targetBranch" }, error: expect.stringContaining("多个 branch: 标签") },
      { issue: issue(208), state: "skipped", reason: { kind: "dependencyBranch", blocker: "#209", mergedOn: "other", target: "feat/x" } },
      { issue: issue(210), state: "skipped", reason: { kind: "dependencyBranch", blocker: "#211", target: "feat/x" } },
    ]);
  });

  it("空位满时剩下的议题记 noSlot：slots=2、候选 4 个，前两个 scheduled、后两个 noSlot（验收标准 1）", () => {
    const verdicts = judgeQueue([401, 402, 403, 404].map(issue), 2, baseDeps(), baseCtx());
    expect(verdicts).toEqual([
      { issue: issue(401), state: "scheduled" },
      { issue: issue(402), state: "scheduled" },
      { issue: issue(403), state: "skipped", reason: { kind: "noSlot" } },
      { issue: issue(404), state: "skipped", reason: { kind: "noSlot" } },
    ]);
  });

  it("启动收尾成 interrupted 的遗留交付重新排进 scheduled，不被 cancelledLocally 跳过、也不当成在跑或文件冲突的占用方（#1159）", () => {
    // 收尾后的记录：phase ended、phaseResult interrupted。真正的 cancelledLocal（src/delivery-state.ts，
    // main.ts 的 cancelledLocally 委托它）按 phaseResult 判，interrupted 不命中——这就是收尾不用 cancelled 的原因。
    // A closed-out record: phase ended, phaseResult interrupted. The real cancelledLocal (src/delivery-state.ts,
    // which main.ts's cancelledLocally delegates to) judges by phaseResult, and interrupted doesn't match — which is
    // why the close-out never uses cancelled.
    const records: Record<number, { phase: string; phaseResult: string }> = {
      801: { phase: "ended", phaseResult: "interrupted" },
      // 对照：仍是 cancelled 的记录照旧被跳过。 / Contrast: a record still cancelled is skipped as usual.
      802: { phase: "gate", phaseResult: "cancelled" },
      // 对照（#1159 评审）：收尾成 interrupted 后恢复合并途中被取消，取消路径只改 phaseResult、记录落在
      // {ended, cancelled}，真正的判定照样认出跳过。
      // Contrast (#1159 review): cancelled during a resumed merge after the close-out left interrupted — the cancel
      // path only rewrites phaseResult, the record lands as {ended, cancelled}, and the real judgment still skips it.
      803: { phase: "ended", phaseResult: "cancelled" },
    };
    const verdicts = judgeQueue(
      [801, 802, 803].map(issue),
      2,
      { ...baseDeps(), isCancelled: (c) => cancelledLocal(records[c.number] ?? null) },
      // 新进程内存 running 是空的、没人审 PR 占文件：收尾的议题不是在跑或文件冲突的占用方。
      // A new process's in-memory running is empty and no PR is under review: a closed-out ticket is neither a
      // running nor a file-conflict occupier.
      baseCtx(),
    );
    expect(verdicts).toEqual([
      { issue: issue(802), state: "skipped", reason: { kind: "cancelledLocally" } },
      { issue: issue(803), state: "skipped", reason: { kind: "cancelledLocally" } },
      { issue: issue(801), state: "scheduled" },
    ]);
  });

  it("fileConflict 的 ownerKind 三种：等人审、正在做、本轮刚 picked——同一轮里编号小的先占文件（验收标准 1）", () => {
    const verdicts = judgeQueue(
      [501, 502, 503, 504].map(issue),
      99,
      { ...baseDeps(), files: (c) => (c.number === 503 ? ["src/review.ts"] : c.number === 504 ? ["src/run.ts"] : ["src/dup.ts"]) },
      baseCtx({
        taken: new Map([
          ["src/review.ts", 601],
          ["src/run.ts", 602],
        ]),
        awaitingReview: new Set([601]),
        running: new Set(["602"]),
      }),
    );
    expect(verdicts).toEqual([
      { issue: issue(501), state: "scheduled" },
      { issue: issue(502), state: "skipped", reason: { kind: "fileConflict", owner: "501", ownerKind: "picked", file: "src/dup.ts" } },
      { issue: issue(503), state: "skipped", reason: { kind: "fileConflict", owner: "601", ownerKind: "review", file: "src/review.ts" } },
      { issue: issue(504), state: "skipped", reason: { kind: "fileConflict", owner: "602", ownerKind: "running", file: "src/run.ts" } },
    ]);
  });

  it("判定惰性：noSlot 的议题不再查 issueState 和依赖，forge 调用次数和现状一致（验收标准 1）", () => {
    const calls = { files: 0, issueState: 0, dependencyCheck: 0 };
    const verdicts = judgeQueue(
      [701, 702, 703].map(issue),
      2,
      {
        ...baseDeps(),
        files: () => {
          calls.files++;
          return [];
        },
        issueState: () => {
          calls.issueState++;
          return "open";
        },
        dependencyCheck: (_c, _target) => {
          calls.dependencyCheck++;
          return undefined;
        },
      },
      baseCtx(),
    );
    expect(verdicts).toEqual([
      { issue: issue(701), state: "scheduled" },
      { issue: issue(702), state: "scheduled" },
      { issue: issue(703), state: "skipped", reason: { kind: "noSlot" } },
    ]);
    // 703 被 noSlot 挡住：files 在 noSlot 判定之前（照旧被问），issueState / dependencyCheck 在之后（没被问）。
    // #703 is stopped by noSlot: files sits before the noSlot check (still asked), issueState / dependencyCheck
    // come after it (never asked).
    expect(calls).toEqual({ files: 3, issueState: 2, dependencyCheck: 2 });
  });

  it("判定惰性：blockers 挡住的议题不再问文件、issueState 和依赖（验收标准 1）", () => {
    const calls = { files: 0, issueState: 0, dependencyCheck: 0 };
    const verdicts = judgeQueue(
      [711, 713].map(issue),
      9,
      {
        ...baseDeps(),
        openBlockers: (c) => (c.number === 711 ? [712] : []),
        files: () => {
          calls.files++;
          return [];
        },
        issueState: () => {
          calls.issueState++;
          return "open";
        },
        dependencyCheck: (_c, _target) => {
          calls.dependencyCheck++;
          return undefined;
        },
      },
      baseCtx(),
    );
    expect(verdicts).toEqual([
      { issue: issue(711), state: "skipped", reason: { kind: "blockers", issues: ["#712"] } },
      { issue: issue(713), state: "scheduled" },
    ]);
    expect(calls).toEqual({ files: 1, issueState: 1, dependencyCheck: 1 });
  });

  it("把 quiet 透传给 untrusted 回调（quiet 时打标签 / 评论的副作用在实现里跳过）（验收标准 1）", () => {
    const seen: boolean[] = [];
    const verdicts = judgeQueue(
      [801].map(issue),
      9,
      { ...baseDeps(), untrusted: (_c, quiet) => { seen.push(quiet); return true; } },
      baseCtx({ quiet: true }),
    );
    expect(seen).toEqual([true]);
    expect(verdicts).toEqual([{ issue: issue(801), state: "skipped", reason: { kind: "untrusted" } }]);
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

  it("还没有上一轮快照时只写 running 的议题（验收标准 2）", () => {
    expect(refreshRunning(undefined, ["701", "702"], AT)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "701", state: "running" },
        { issue: "702", state: "running" },
      ],
    });
    expect(refreshRunning(undefined, [], AT)).toEqual({ at: "2026-12-18T08:00:00.000Z", tickets: [] });
  });

  it("上一轮 skipped 带 reason 的议题进了本轮 running 集合：变 running 并去掉 reason（验收标准 2）", () => {
    const prev: QueueSnapshot = {
      at: "2026-12-18T07:00:00.000Z",
      tickets: [
        { issue: "611", state: "skipped", reason: { kind: "blockers", issues: ["#612"] } },
        { issue: "613", state: "skipped", reason: { kind: "noSlot" } },
      ],
    };
    expect(refreshRunning(prev, ["611"], AT)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "611", state: "running" },
        { issue: "613", state: "skipped", reason: { kind: "noSlot" } },
      ],
    });
  });

  it("沿用上一轮 ticket 保留 title，新补的在跑议题用 titleOf 补标题、空串和 undefined 不写（验收标准 2，#1110）", () => {
    const prev: QueueSnapshot = {
      at: "2026-12-18T07:00:00.000Z",
      tickets: [
        { issue: "801", state: "scheduled", title: "上一轮的标题" },
        { issue: "802", state: "scheduled" },
        { issue: "803", state: "scheduled", title: "没进本轮 running，原样保留" },
      ],
    };
    const titleOf = (id: string): string | undefined => (id === "804" ? "新补的标题" : id === "805" ? "" : undefined);
    expect(refreshRunning(prev, ["801", "802", "804", "805"], AT, titleOf)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "801", state: "running", title: "上一轮的标题" },
        { issue: "802", state: "running" },
        { issue: "803", state: "scheduled", title: "没进本轮 running，原样保留" },
        { issue: "804", state: "running", title: "新补的标题" },
        { issue: "805", state: "running" },
      ],
    });
    // 上一轮没有 title 的（802 进 running 集合后是 tickets[1]）沿用后也没有。 / Tickets without a title (802, tickets[1] once running) keep having none after the carry-over.
    expect(refreshRunning(prev, ["802"], AT, titleOf).tickets[1]).not.toHaveProperty("title");
  });
});

describe("markLimit", () => {
  it("预检失败轮：running 保留并去掉 reason，scheduled 和 skipped（blockers、noSlot）都变成 limit，at 更新（验收标准 2）", () => {
    const prev: QueueSnapshot = {
      at: "2026-12-18T07:00:00.000Z",
      tickets: [
        { issue: "801", state: "running" },
        { issue: "802", state: "scheduled" },
        { issue: "803", state: "skipped", reason: { kind: "blockers", issues: ["#804"] } },
        { issue: "805", state: "skipped", reason: { kind: "noSlot" } },
        { issue: "806", state: "skipped", reason: { kind: "limit" } },
      ],
    };
    expect(markLimit(prev, ["801"], AT)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "801", state: "running" },
        { issue: "802", state: "skipped", reason: { kind: "limit" } },
        { issue: "803", state: "skipped", reason: { kind: "limit" } },
        { issue: "805", state: "skipped", reason: { kind: "limit" } },
        { issue: "806", state: "skipped", reason: { kind: "limit" } },
      ],
    });
  });

  it("还没有上一轮快照时只写 running 的议题", () => {
    expect(markLimit(undefined, ["901", "902"], AT)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "901", state: "running" },
        { issue: "902", state: "running" },
      ],
    });
    expect(markLimit(undefined, [], AT)).toEqual({ at: "2026-12-18T08:00:00.000Z", tickets: [] });
  });

  it("不在 prev 里的 running 议题补在末尾（验收标准 2）", () => {
    const prev: QueueSnapshot = {
      at: "2026-12-18T07:00:00.000Z",
      tickets: [
        { issue: "911", state: "scheduled" },
        { issue: "912", state: "running" },
      ],
    };
    expect(markLimit(prev, ["912", "913"], AT)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "911", state: "skipped", reason: { kind: "limit" } },
        { issue: "912", state: "running" },
        { issue: "913", state: "running" },
      ],
    });
  });

  it("limit 快照经 writeQueueSnapshot 写出后 readQueueSnapshot 能读回（验收标准 2）", () => {
    const dir = tempDir();
    writeQueueSnapshot(dir, markLimit({ at: "2026-12-18T07:00:00.000Z", tickets: [{ issue: "921", state: "scheduled" }] }, ["922"], AT));
    expect(readQueueSnapshot(dir)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "921", state: "skipped", reason: { kind: "limit" } },
        { issue: "922", state: "running" },
      ],
    });
  });

  it("limit 轮沿用 ticket 保留 title，新补的在跑议题用 titleOf 补标题、空串不写（验收标准 2，#1110）", () => {
    const prev: QueueSnapshot = {
      at: "2026-12-18T07:00:00.000Z",
      tickets: [
        { issue: "931", state: "scheduled", title: "还在跑" },
        { issue: "932", state: "scheduled", title: "被记成 limit" },
      ],
    };
    // 931（在跑集合里）走的是沿用 old.title，titleOf 不该被问。 / 931 (in the running set) carries old.title over; titleOf must not be consulted for it.
    const titleOf = (id: string): string | undefined => (id === "933" ? "新补的标题" : id === "934" ? "" : undefined);
    expect(markLimit(prev, ["931", "933", "934"], AT, titleOf)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "931", state: "running", title: "还在跑" },
        { issue: "932", state: "skipped", reason: { kind: "limit" }, title: "被记成 limit" },
        { issue: "933", state: "running", title: "新补的标题" },
        { issue: "934", state: "running" },
      ],
    });
  });
});

// carrySince（#1196 之一）：写盘前统一套的一层——next 里每条 running 行补 runningSince，上一份写出去的快照
// （prev）里同一议题也是 running、带可解析的 runningSince 时沿用（首次变成 running 的时刻不随每轮刷新 at
// 前移），否则取 next.at；非 running 行一律去掉 runningSince；prev 为空（控制器重启后第一轮）全部取 next.at。
// / carrySince (#1196's part one): the uniform layer applied before writing — every running row in next gains a
// runningSince, carried from prev (the previously written snapshot) when the same issue is running there with a
// parseable runningSince (the first-turned-running instant must not advance with each pass's refreshed at),
// otherwise next.at; non-running rows always drop runningSince; without a prev (the first pass after a controller
// restart) everything takes next.at.
describe("carrySince", () => {
  it("上一份快照同议题在跑且带可解析的 runningSince 时沿用原串，reason / title 照旧（验收标准 2）", () => {
    const prev: QueueSnapshot = { at: "2026-12-18T07:00:00.000Z", tickets: [{ issue: "811", state: "running", runningSince: "2026-12-18T06:30:00.000Z" }] };
    const next: QueueSnapshot = { at: "2026-12-18T08:00:00.000Z", tickets: [{ issue: "811", state: "running", title: "还在跑" }] };
    expect(carrySince(next, prev)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [{ issue: "811", state: "running", title: "还在跑", runningSince: "2026-12-18T06:30:00.000Z" }],
    });
  });

  it("首次出现的 running 行取本份快照的 at；prev 的坏值（解析不出）与 prev 没有 running 行的都取 at（验收标准 2）", () => {
    const prev: QueueSnapshot = {
      at: "2026-12-18T07:00:00.000Z",
      tickets: [
        { issue: "812", state: "running", runningSince: "垃圾" },
        { issue: "813", state: "scheduled", runningSince: "2026-12-18T06:00:00.000Z" },
        { issue: "815", state: "running", runningSince: "2026-12-18T06:10:00.000Z" },
      ],
    };
    const next: QueueSnapshot = {
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "812", state: "running" },
        { issue: "813", state: "running" },
        { issue: "814", state: "running" },
      ],
    };
    // 812 的 prev runningSince 解析不出（不沿用）、813 在 prev 里不是 running（prev 的 runningSince 不算）、
    // 814 是首次出现——三条都取本份的 at；815 在 next 里没有了，不参与。 / 812's prev runningSince is
    // unparseable (no carry), 813 wasn't running in prev (prev's runningSince doesn't count), 814 is new — all
    // three take this snapshot's at; 815 is gone from next and plays no part.
    expect(carrySince(next, prev)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "812", state: "running", runningSince: "2026-12-18T08:00:00.000Z" },
        { issue: "813", state: "running", runningSince: "2026-12-18T08:00:00.000Z" },
        { issue: "814", state: "running", runningSince: "2026-12-18T08:00:00.000Z" },
      ],
    });
  });

  it("非 running 行去掉 runningSince（next 里带了的也剥掉），prev 为空时 running 行全取 next.at（验收标准 2）", () => {
    const next: QueueSnapshot = {
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "816", state: "running" },
        { issue: "817", state: "scheduled", runningSince: "2026-12-18T06:00:00.000Z" },
        { issue: "818", state: "skipped", reason: { kind: "limit" }, runningSince: "2026-12-18T06:00:00.000Z" },
      ],
    };
    expect(carrySince(next, undefined)).toEqual({
      at: "2026-12-18T08:00:00.000Z",
      tickets: [
        { issue: "816", state: "running", runningSince: "2026-12-18T08:00:00.000Z" },
        { issue: "817", state: "scheduled" },
        { issue: "818", state: "skipped", reason: { kind: "limit" } },
      ],
    });
    // 键确实不存在（toEqual 忽略 undefined 值）。 / The keys are truly absent (toEqual ignores undefined values).
    const out = carrySince(next, undefined).tickets;
    expect(out[1]).not.toHaveProperty("runningSince");
    expect(out[2]).not.toHaveProperty("runningSince");
  });
});

describe("writeSnapshotsSeparately", () => {
  it("metrics 抛错时 queue 照样执行，只 warnMetrics 一次、warnQueue 不调（验收标准 3）", () => {
    let queueRan = false;
    const warnMetrics = vi.fn();
    const warnQueue = vi.fn();
    writeSnapshotsSeparately(
      () => {
        throw new Error("collectMetrics 炸了");
      },
      () => {
        queueRan = true;
      },
      warnMetrics,
      warnQueue,
    );
    expect(queueRan).toBe(true);
    expect(warnMetrics).toHaveBeenCalledTimes(1);
    expect(warnQueue).not.toHaveBeenCalled();
  });

  it("queue 抛错时 metrics 已执行完，只 warnQueue 一次、warnMetrics 不调（验收标准 3）", () => {
    let metricsRan = false;
    const warnMetrics = vi.fn();
    const warnQueue = vi.fn();
    writeSnapshotsSeparately(
      () => {
        metricsRan = true;
      },
      () => {
        throw new Error("快照写崩");
      },
      warnMetrics,
      warnQueue,
    );
    expect(metricsRan).toBe(true);
    expect(warnQueue).toHaveBeenCalledTimes(1);
    expect(warnMetrics).not.toHaveBeenCalled();
  });

  it("两边都不抛时不警告（验收标准 3）", () => {
    const warnMetrics = vi.fn();
    const warnQueue = vi.fn();
    writeSnapshotsSeparately(() => {}, () => {}, warnMetrics, warnQueue);
    expect(warnMetrics).not.toHaveBeenCalled();
    expect(warnQueue).not.toHaveBeenCalled();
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

  it("字段不对的议题整条丢、其余照读：未知 kind、缺 issue、state 不认识、reason 格式坏（验收标准 1）", () => {
    const root = tempDir();
    const good: QueueSnapshot = {
      at: "2026-12-18T08:00:00.000Z",
      tickets: [{ issue: "901", state: "skipped", reason: { kind: "untrusted" } }],
    };
    writeQueueSnapshot(root, good);
    const raw = JSON.parse(readFileSync(join(root, QUEUE_JSON), "utf8")) as { tickets: unknown[] };
    // 每种坏议题都试一遍：删掉 readQueueSnapshot 对应的校验项后，good 之外的坏议题会混进读回结果，用例变红。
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

  it("title 读回：是字符串才带上，缺失或不是字符串都当没有标题、整条 ticket 不丢（验收标准 3，#1110）", () => {
    const root = tempDir();
    // 老快照没有 title、坏快照 title 不是字符串：四条都照读，只是带不带 title 的区别。
    // Old snapshots have no title and mistyped ones carry a non-string: all four tickets read back, differing only in whether they carry a title.
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(
      join(root, QUEUE_JSON),
      JSON.stringify({
        at: "2026-12-18T08:00:00.000Z",
        tickets: [
          { issue: "941", state: "running", title: "真标题" },
          { issue: "942", state: "skipped", reason: { kind: "noSlot" } },
          { issue: "943", state: "scheduled", title: 123 },
          { issue: "944", state: "scheduled", title: null },
        ],
      }),
    );
    const tickets = readQueueSnapshot(root)?.tickets;
    expect(tickets).toEqual([
      { issue: "941", state: "running", title: "真标题" },
      { issue: "942", state: "skipped", reason: { kind: "noSlot" } },
      { issue: "943", state: "scheduled" },
      { issue: "944", state: "scheduled" },
    ]);
    // title 键确实不存在（toEqual 忽略 undefined 值，键存在与否要单独断言）。 / The title key is truly absent (toEqual ignores undefined values, so key presence is asserted separately).
    for (const i of [1, 2, 3]) expect(tickets?.[i]).not.toHaveProperty("title");
  });

  // runningSince 是可选字段（#1196 之一）：是字符串且 Date.parse 解析得出才带上；缺失、非字符串、解析不出的
  // 字符串都当没有、整条 ticket 照读——老快照没有这个键，坏值不能让整条议题消失。
  // / runningSince is optional (#1196's part one): carried only when a string Date.parse resolves; missing,
  // non-string or unparseable strings all count as absent with the ticket still reading whole — old snapshots lack
  // the key, and a bad value must not make the ticket vanish.
  it("runningSince 往返保留，坏值（非字符串、解析不出）丢弃但整条 ticket 照读（验收标准 2，#1196 之一）", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(
      join(root, QUEUE_JSON),
      JSON.stringify({
        at: "2026-12-18T08:00:00.000Z",
        tickets: [
          { issue: "951", state: "running", runningSince: "2026-12-18T07:30:00.000Z" },
          { issue: "952", state: "running", runningSince: 123 },
          { issue: "953", state: "running", runningSince: "not-a-time" },
          { issue: "954", state: "running" },
        ],
      }),
    );
    const tickets = readQueueSnapshot(root)?.tickets;
    expect(tickets).toEqual([
      { issue: "951", state: "running", runningSince: "2026-12-18T07:30:00.000Z" },
      { issue: "952", state: "running" },
      { issue: "953", state: "running" },
      { issue: "954", state: "running" },
    ]);
    // 坏值的键确实不存在（toEqual 忽略 undefined 值，键存在与否要单独断言）。 / Bad values' keys are truly absent (toEqual ignores undefined values, so key presence is asserted separately).
    for (const i of [1, 2, 3]) expect(tickets?.[i]).not.toHaveProperty("runningSince");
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

// 类型层面锁住 `limit` 是 skipped 的合法 reason（#907 起 markLimit 产出它）：构造一个值放进 skipped 的 reason 能过编译。 / Pins `limit` as a legal skipped reason (markLimit produces it since #907): building a value into a skipped reason compiles.
const limitReason: QueueReason = { kind: "limit" };
void limitReason;
