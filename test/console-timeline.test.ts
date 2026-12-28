/**
 * src/console/timeline.ts 的单测（#1030 验收标准 1）：纯函数 timelineFor 把运行记录 / 失败事件划分成
 * 七条泳道的段——空数据、同一段的重试叠放、失败段、进行中段、近似段带 approx；再加 readTimelineInput
 * 的读盘口径（缺文件、坏行、别的议题号不混入）。全部用直构的窄输入，不依赖网络与真实仓库。
 * Unit tests for src/console/timeline.ts (#1030 acceptance 1): the pure timelineFor partitions run records /
 * failure events into the seven lanes' segments — empty data, retries of one lane stacked (newest first, with
 * the attempt number), failed segments, running segments, approx marks; plus readTimelineInput's disk rules
 * (missing files, broken lines, other issues' rows never mixing in). Everything uses directly constructed
 * narrow inputs, no network and no real repo.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyTimeline, LANES, readTimelineInput, timelineFor, type Lane, type Timeline, type TimelineInput, type TimelineLane } from "../src/console/timeline.ts";
import type { FailureEvent } from "../src/events.ts";
import type { MergeRecord } from "../src/metrics.ts";
import { saveDeliveryState } from "../src/delivery-state.ts";

/** 每个用例独立的临时目录，跑完删。 / A temp dir per case, removed afterwards. */
const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandcastle-timeline-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 固定基点：2026-01-15 12:00 UTC 当「现在」。 / A fixed base: 2026-01-15 12:00 UTC as "now". */
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const T = (h: number, m = 0, s = 0): number => Date.UTC(2026, 0, 15, h, m, s);
const iso = (ms: number): string => new Date(ms).toISOString();
/** 交付 ID：尾部 14 位 UTC yyyymmddHHMMss（newDeliveryId 同形）。 / A delivery id: trailing 14-digit UTC yyyymmddHHMMss (newDeliveryId's shape). */
const delId = (ms: number, issue = "7"): string => `${issue}-${new Date(ms).toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}`;
/** 本地时间文件名戳：yyyymmdd-HHMMSS（gate 日志名同形）：按机时区写进文件名，实现侧 localStampMs 再按机时区解析回同一时刻，往返精确。要断言段的时刻就用 UTC 时刻构造 Date（如 new Date(T(11, 5))），别用本地构造器——那会让段时刻随机器时区漂移（#1046 评审 1）。 / A local-time file-name stamp: yyyymmdd-HHMMSS (the gate log name's shape): written in the machine's zone, and localStampMs on the implementation side parses it back in the same zone — an exact round trip. To assert a segment's moment build the Date from a UTC epoch (e.g. new Date(T(11, 5))), never the local constructor — that drifts with the machine's zone (#1046 review 1). */
const localStamp = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
/** 取一条泳道，取不到直接失败。 / Fetch one lane, failing outright when absent. */
const laneOf = (tl: Timeline, lane: Lane): TimelineLane => {
  const l = tl.lanes.find((x) => x.lane === lane);
  if (l === undefined) throw new Error(`lane ${lane} missing`);
  return l;
};
const base = (): TimelineInput => ({ deliveries: [], events: [], usage: [], merges: [], logs: [] });
const fail = (at: number, phase: string, extra: Partial<FailureEvent> = {}): FailureEvent =>
  ({ at: iso(at), issue: "7", phase, class: "code", reason: "测试失败", ...extra });

describe("timelineFor 纯函数（#1030 验收标准 1）", () => {
  it("空数据：七条泳道都是「无记录」", () => {
    const tl = timelineFor(base(), NOW);
    expect(tl.lanes.map((l) => l.lane)).toEqual([...LANES]);
    for (const l of tl.lanes) {
      expect(l.segments).toEqual([]);
      expect(l.count).toBe(0);
      expect(l.totalMs).toBe(0);
    }
    expect(emptyTimeline()).toEqual(tl);
  });

  it("同一段的重试叠放：最新在前、带第几次，终点取 usage 的 at、起点链到前一段，一律 approx", () => {
    const t0 = T(8), t1 = T(8, 30), t2 = T(9, 10);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "implement", pr: false }],
      usage: [
        { at: iso(t1), phase: "implement", run: "implement-7-1" },
        { at: iso(t2), phase: "implement", run: "implement-7-2" },
      ],
      logs: [
        { name: "sandcastle-issue-7-implement-7-1.log", mtimeMs: t1 + 2000 },
        { name: "sandcastle-issue-7-implement-7-2.log", mtimeMs: t2 + 2000 },
      ],
    }, NOW);
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    // 最新在前：attempt 从旧到新 1 起数，第 2 次排在最前。 / Newest first: attempts count from 1, oldest to newest, round 2 leads.
    expect(impl.segments.map((s) => s.attempt)).toEqual([2, 1]);
    const [second, first] = impl.segments;
    // 终点取 usage 的 at，不用日志 mtime；log 名带上（#1031 用）。 / The end is usage's at, not the log's mtime; the log name travels along (for #1031).
    expect(second.end).toBe(t2);
    expect(second.start).toBe(t1);
    expect(second.log).toBe("sandcastle-issue-7-implement-7-2.log");
    expect(first.end).toBe(t1);
    // 第一段的起点退到交付开工时间。 / The first segment's start falls back to the delivery's start.
    expect(first.start).toBe(t0);
    for (const s of impl.segments) {
      expect(s.status).toBe("done");
      expect(s.approx).toBe(true);
    }
    expect(impl.totalMs).toBe(t2 - t0);
    expect(laneOf(tl, "prep").count).toBe(0);
  });

  it("失败段：gate 失败带长度（at - durationMs）、其余 phase 失败是点段、不落泳道的 phase 不画", () => {
    const gateAt = T(10), implAt = T(9, 40);
    const tl = timelineFor({
      ...base(),
      events: [
        fail(gateAt, "gate", { durationMs: 300_000 }),
        fail(implAt, "implement", { class: "transient" }),
        fail(T(9, 50), "schedule", { class: "transient" }),
      ],
    }, NOW);
    const gate = laneOf(tl, "gate");
    expect(gate.count).toBe(1);
    expect(gate.segments[0]).toMatchObject({ start: gateAt - 300_000, end: gateAt, status: "failed" });
    // gate 失败的起止是精确的，不标 approx。 / A gate failure's span is exact, no approx.
    expect(gate.segments[0].approx).toBeUndefined();
    const impl = laneOf(tl, "implement");
    // 非 gate 失败画成 at 处的点段（start 缺），标 approx。 / A non-gate failure draws as a point at at (no start), approx marked.
    expect(impl.segments[0]).toMatchObject({ end: implAt, status: "failed", approx: true });
    expect(impl.segments[0].start).toBeUndefined();
    // schedule 不落任何泳道。 / schedule lands in no lane.
    expect(tl.lanes.every((l) => l.lane === "implement" || l.lane === "gate" ? l.count === 1 : l.count === 0)).toBe(true);
  });

  it("失败落在某次运行的时间窗内：归到那次运行、该段标 failed，不另立段、次数仍是会话数（#1046 验收标准 1）", () => {
    const t0 = T(8), t1 = T(9);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "implement", pr: false }],
      usage: [{ at: iso(t1), phase: "implement", run: "implement-7-1" }],
    }, NOW);
    const before = laneOf(tl, "implement");
    // 没有失败事件时这段是 done 的会话段（起点链退到交付开工时间）。 / Without a failure the segment is a done
    // session (its start chains back to the delivery's start).
    expect(before.count).toBe(1);
    expect(before.segments[0]).toMatchObject({ start: t0, end: t1, status: "done" });
    const claimed = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "implement", pr: false }],
      usage: [{ at: iso(t1), phase: "implement", run: "implement-7-1" }],
      events: [fail(T(8, 50), "implement", { class: "transient" })],
    }, NOW);
    const impl = laneOf(claimed, "implement");
    // 归到包含它的那次运行：还是一段（次数 = 会话数 1），起点链的起点保留，整段转 failed。 / It belongs to the
    // run containing it: still one segment (count = the session count, 1), the chained start stays, the whole
    // segment turns failed.
    expect(impl.count).toBe(1);
    expect(impl.segments).toHaveLength(1);
    expect(impl.segments[0]).toMatchObject({ start: t0, end: t1, status: "failed", approx: true });
    expect(impl.totalMs).toBe(t1 - t0);
    // 交付已不在实现泳道也不会把失败段再标回 running。 / With the delivery no longer in implement the failed
    // segment is never re-marked running either.
    expect(impl.segments[0].status).toBe("failed");
  });

  it("会话结束几秒后写入的失败归到刚结束的那次会话，不归到起点相接的下一次（#1046 review）", () => {
    // 起点链让 #2 的 start 等于 #1 的 end，两段窗口在 [#1.end, #1.end + slack] 重叠；失败一般在会话结束几秒
    // 后写入，正好落在这截里，应归 #1。 / The start chain makes #2's start equal #1's end, so the windows overlap
    // on [#1.end, #1.end + slack]; a failure written seconds after the session ends lands there and belongs to #1.
    const t0 = T(8), t1 = T(8, 30), t2 = T(9);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "implement", pr: false }],
      usage: [
        { at: iso(t1), phase: "implement", run: "implement-7-1" },
        { at: iso(t2), phase: "implement", run: "implement-7-2" },
      ],
      events: [fail(T(8, 30, 5), "implement")],
    }, NOW);
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    const first = impl.segments.find((s) => s.attempt === 1);
    const second = impl.segments.find((s) => s.attempt === 2);
    expect(first).toMatchObject({ start: t0, end: t1, status: "failed" });
    expect(second).toMatchObject({ start: t1, end: t2, status: "done" });
  });

  it("失败在所有运行之外：才单独画 at 处的点段（#1046 验收标准 1）", () => {
    const t0 = T(8), t1 = T(9), farAt = T(10, 30);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "implement", pr: false }],
      usage: [{ at: iso(t1), phase: "implement", run: "implement-7-1" }],
      events: [fail(farAt, "implement", { class: "transient" })],
    }, NOW);
    const impl = laneOf(tl, "implement");
    // 会话段（done）+ 认领不上的失败点段，两条。 / The session (done) plus the unclaimed failure point, two.
    expect(impl.count).toBe(2);
    expect(impl.segments.map((s) => s.status)).toEqual(["failed", "done"]);
    expect(impl.segments[0]).toMatchObject({ end: farAt, status: "failed", approx: true });
    expect(impl.segments[0].start).toBeUndefined();
    // 失败点不当起点链的 anchor：失败点更晚，这里看会话段起点仍链到交付开工时间。 / Failure points never
    // anchor the start chain: the point is later, so the session's start still chains to the delivery's start.
    expect(impl.segments[1].start).toBe(t0);
  });

  it("同一次运行有多条失败事件（含门槛段）：只标一次、不新增段、次数不重复计（#1046 验收标准 1）", () => {
    const t0 = T(8), t1 = T(9);
    // 门槛时刻放 [t1 + 90s, NOW] 里（11:05 UTC）：任何时区下 gateEnd 都晚于实现窗，gate 失败认领不上实现段。
    // / The gate moment sits inside [t1 + 90s, NOW] (11:05 UTC): on every zone gateEnd stays after the
    // implement window, so the gate failures can never claim the implement segment.
    const gateAt = new Date(T(11, 5));
    const gateName = `gate-7-${localStamp(gateAt)}.log`;
    const gateEnd = gateAt.getTime() + 240_000;
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "gate", pr: false }],
      usage: [{ at: iso(t1), phase: "implement", run: "implement-7-1" }],
      logs: [
        { name: "sandcastle-issue-7-implement-7-1.log", mtimeMs: t1 + 2000 },
        { name: gateName, mtimeMs: gateEnd },
      ],
      events: [
        fail(T(8, 20), "implement", { class: "transient" }),
        fail(T(8, 40), "implement", { class: "transient" }),
        fail(gateEnd + 5_000, "gate"),
        fail(gateEnd + 6_000, "gate", { class: "transient" }),
      ],
    }, NOW);
    // 实现跑了一次会话、两次失败都落在窗口内：仍是一段、次数 1。 / Implement ran one session with both
    // failures inside its window: still one segment, count 1.
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(1);
    expect(impl.segments).toHaveLength(1);
    expect(impl.segments[0]).toMatchObject({ start: t0, end: t1, status: "failed" });
    // 门槛段同理：两条 gate 失败认领同一段只标一次、不 push 两段。 / The gate segment likewise: two gate
    // failures claiming it mark it once and never push two segments.
    const gate = laneOf(tl, "gate");
    expect(gate.count).toBe(1);
    expect(gate.segments).toHaveLength(1);
    expect(gate.segments[0]).toMatchObject({ start: gateAt.getTime(), end: gateEnd, status: "failed", log: gateName });
  });

  it("gate 失败 durationMs 缺失或非法时退成点段", () => {
    const at = T(10);
    const tl = timelineFor({ ...base(), events: [fail(at, "gate", { durationMs: 0 })] }, NOW);
    const gate = laneOf(tl, "gate");
    expect(gate.segments[0]).toMatchObject({ end: at, status: "failed" });
    expect(gate.segments[0].start).toBeUndefined();
  });

  it("进行中段：log-only 的会话（终点 mtime）+ 交付停在该泳道 → running；有 usage 收尾 → done", () => {
    const t0 = T(8), t1 = T(9);
    const running = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "implement", pr: false }],
      logs: [{ name: "sandcastle-issue-7-implement-7-1.log", mtimeMs: t1 }],
    }, NOW);
    const seg = laneOf(running, "implement").segments[0];
    expect(seg).toMatchObject({ start: t0, end: t1, status: "running", approx: true });
    expect(seg.log).toBe("sandcastle-issue-7-implement-7-1.log");

    // 同一会话有 usage 记录：终点取 at、状态 done，不再标进行中。 / The same session with a usage row: the end is the at, status done, no running mark.
    const done = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "implement", pr: false }],
      usage: [{ at: iso(t1 + 1000), phase: "implement", run: "implement-7-1" }],
      logs: [{ name: "sandcastle-issue-7-implement-7-1.log", mtimeMs: t1 }],
    }, NOW);
    expect(laneOf(done, "implement").segments[0]).toMatchObject({ start: t0, end: t1 + 1000, status: "done" });
  });

  it("门槛在跑段终点取当前时刻：日志 mtime 停着（tsc、vitest 长时间无输出）耗时不再停在 0 秒（#1216）", () => {
    // 交付停在 gate 泳道、门槛日志 mtime 早于 NOW（真实环境 mtime 只在门槛命令输出时更新）→ 段 running
    // 且终点取 NOW。 / The delivery sits in the gate lane and the gate log's mtime predates NOW (in the real
    // world the mtime only moves when the gate command prints) → the segment reads running with its end at NOW.
    const gateAt = T(11, 0, 0), mtime = T(11, 0, 30);
    const seg = laneOf(timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(gateAt), phase: "gate", pr: false }],
      logs: [{ name: `gate-7-${localStamp(new Date(gateAt))}.log`, mtimeMs: mtime }],
    }, NOW), "gate").segments[0];
    expect(seg).toMatchObject({ start: gateAt, status: "running" });
    expect(seg.end).toBe(NOW);

    // 失败段不延长：终点仍是 mtime（事件时刻，真实）。 / A failed segment doesn't extend: its end stays the
    // mtime (the event's moment, real).
    const failed = laneOf(timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(gateAt), phase: "gate", pr: false }],
      logs: [{ name: `gate-7-${localStamp(new Date(gateAt))}.log`, mtimeMs: mtime }],
      events: [fail(T(11, 0, 15), "gate")],
    }, NOW), "gate").segments[0];
    expect(failed).toMatchObject({ start: gateAt, end: mtime, status: "failed" });

    // 已开 PR 后门槛又回到在跑（重试）：开 PR 点取最后一次门槛的 mtime 终点，不被拖到 NOW——终点只在
    // running 循环里改，不能挪到门槛聚合处。 / A gate running again after a PR opened (a retry): the PR-open
    // point takes the last gate's mtime end, never dragged to NOW — the end changes only inside the running
    // loop, never back at the gate aggregation.
    const withPr = timelineFor({
      ...base(),
      deliveries: [
        { delivery: delId(T(10)), phase: "accept", pr: true },
        { delivery: delId(gateAt), phase: "gate", pr: false },
      ],
      logs: [{ name: `gate-7-${localStamp(new Date(gateAt))}.log`, mtimeMs: mtime }],
    }, NOW);
    expect(laneOf(withPr, "gate").segments[0]).toMatchObject({ status: "running", end: NOW });
    expect(laneOf(withPr, "pr").segments[0].end).toBe(mtime);
    expect(laneOf(withPr, "accept").segments[0].start).toBe(mtime);
  });

  it("多次 Run started 的 log-only 会话拆成多次尝试：起点各取开工时刻、中断的标 interrupted、排队留白（#1149）", () => {
    // #3032 的真实形状：prep 10:12 收尾后交付排队 4 小时，14:27 第一次实现开工、14:32 被 SIGTERM 中断，
    // 14:47 第二次开工、14:57 还在跑——实现泳道两段约 5 分 + 约 10 分，不再把排队时间算进实现。
    // / #3032's real shape: prep closed at 10:12 and the delivery queued for 4 hours; implement started at
    // 14:27, was SIGTERM-interrupted at 14:32, restarted at 14:47 and still runs at 14:57 — two implement
    // segments of about 5 and 10 minutes, queueing time no longer billed to implement.
    const prepEnd = T(10, 12, 51), att1 = T(14, 27, 23), intAt = T(14, 32, 21), att2 = T(14, 47, 37), mtime = T(14, 57);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(T(14, 27, 21), "3032"), phase: "implement", pr: false }],
      usage: [{ at: iso(prepEnd), phase: "prep", run: "prep-3032" }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime, runStarts: [att1, att2] }],
      events: [fail(intAt, "interrupt", { class: "cancelled", durationMs: 300449 })],
    }, T(15));
    const impl = laneOf(tl, "implement");
    // 实现泳道两段；interrupt 不落泳道，不另立失败点。 / Two implement segments; interrupt lands in no lane
    // and draws no extra failure point.
    expect(impl.count).toBe(2);
    const [second, first] = impl.segments;
    // 第 1 次：起点取第一个 Run started（不是 prep 终点——排队不算），终点取 interrupt 事件的 at（不是
    // durationMs、也不是下一次开工），标 failed + interrupted。 / Attempt 1: the start is the first Run
    // started (not prep's end — queueing doesn't count), the end is the interrupt event's at (not durationMs,
    // not the next start), failed + interrupted.
    expect(first.attempt).toBe(1);
    expect(first).toMatchObject({ start: att1, end: intAt, status: "failed", interrupted: true, approx: true, log: "sandcastle-issue-3032-implement-3032-1.log" });
    // 第 2 次：最后一个 Run started 起到 mtime，交付停在实现泳道 → running。 / Attempt 2: from the last Run
    // started to the mtime; the delivery still sits in implement, so running.
    expect(second.attempt).toBe(2);
    expect(second).toMatchObject({ start: att2, end: mtime, status: "running", approx: true });
    expect(second.interrupted).toBeUndefined();
    // 同一 run 拆出的两段 seq 同号（#1178：恢复不 +1）；恢复段标 resumed。 / Both segments split from one
    // run share seq (#1178: resuming never increments); the resumed one carries resumed.
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(1);
    expect(second.resumed).toBe(true);
    expect(first.resumed).toBeUndefined();
    // 两段各约 5 分（4 分 58 秒）与 10 分（9 分 23 秒）；合计是两段之和（约 15 分），没有任何段的起点是
    // prep 终点。 / Roughly 5 min (4m58s) and 10 min (9m23s) per segment; the total is their sum (about
    // 15 min) and no segment's start is prep's end.
    expect(intAt - att1).toBe(298_000);
    expect(mtime - att2).toBe(563_000);
    expect(impl.totalMs).toBe((intAt - att1) + (mtime - att2));
    for (const s of impl.segments) expect(s.start).not.toBe(prepEnd);
    // prep 泳道照旧一段（usage 收尾），10:12 到 14:27 的排队留白不进任何泳道。 / Prep keeps its one
    // usage-closed segment; the 10:12–14:27 queueing gap enters no lane.
    expect(laneOf(tl, "prep").segments[0]).toMatchObject({ end: prepEnd, status: "done" });
  });

  it("多次开工认领不上中断事件的前几次不标完成：以下一次开工收尾、标 unknown（已结束结果未知，评审 1）", () => {
    // 同一日志多个 Run started 不只是控制器重启：撞限额换模型档案（runWithProfile）、#863 的原地重试也往
    // 同名日志追加头，这类前一次并没有正常完成——认领不上 interrupt / cancelled 事件时不标 done，标
    // unknown（已结束、结果未知，页面文案「已结束（结果未知）」、样式与完成区分）。
    // / Several Run started headers in one log aren't only controller restarts: quota profile switches
    // (runWithProfile) and #863's in-place retries append headers to the same file too, and those earlier
    // attempts never finished normally — without a claimable interrupt / cancelled event the segment is not
    // done but unknown ("ended, result unknown"; page copy "已结束（结果未知）", styled apart from done).
    const att1 = T(14, 27, 23), att2 = T(14, 47, 37), mtime = T(14, 57);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(att1, "3032"), phase: "implement", pr: false }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime, runStarts: [att1, att2] }],
    }, T(15));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    const [second, first] = impl.segments;
    expect(first.attempt).toBe(1);
    // 前一次以下一次开工收尾，但绝不标完成。 / The earlier attempt ends at the next start, but never reads done.
    expect(first).toMatchObject({ start: att1, end: att2, status: "unknown", approx: true, log: "sandcastle-issue-3032-implement-3032-1.log" });
    expect(first.interrupted).toBeUndefined();
    expect(second).toMatchObject({ start: att2, end: mtime, status: "running", approx: true });
    // seq 同号与 resumed 在认领不上中断事件时同样成立（#1178）。 / The shared seq and resumed hold without a
    // claimable interrupt event too (#1178).
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(1);
    expect(second.resumed).toBe(true);
    // 耗时合计仍是两段之和（结果未知不丢时长）。 / The total still sums both spans (unknown keeps its duration).
    expect(impl.totalMs).toBe((att2 - att1) + (mtime - att2));
  });

  it("控制器被接管补写的 interrupt / cancelled 事件照认领窗切段：前一段标已中断、中断到恢复之间留白（#1200）", () => {
    // 验收 1 的形状：旧控制器 kill -9 没写 SIGTERM 事件就消失，新控制器启动收尾旧交付记录时按会话日志
    // mtime 补了一条 interrupt / cancelled（reason "controller exited"，与 SIGTERM 同形状），之后恢复同一次
    // 实现（日志追加第二个开工头）。时间线不用改：认领窗直接认出，前一段在事件时刻收尾、标 failed +
    // interrupted，恢复段照 #1178 标 resumed、同 seq，中断到恢复之间的空档不进任何泳道。
    // / Acceptance 1's shape: the old controller was kill -9'd without writing its SIGTERM event; the new
    // controller, closing out the old delivery record at startup, backfills an interrupt / cancelled with the
    // session log's mtime (reason "controller exited", the SIGTERM event's shape), then resumes the same
    // implement (a second start header appended to the log). The timeline needs no change: the claim window
    // recognizes it, the earlier segment ends at the event marked failed + interrupted, the resumed one carries
    // resumed with the shared seq per #1178, and the interrupt-to-resume gap enters no lane.
    const att1 = T(14, 27, 23), exitAt = T(14, 32, 21), att2 = T(14, 47, 37), mtime = T(14, 57);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(att1, "3032"), phase: "implement", pr: false }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime, runStarts: [att1, att2] }],
      events: [fail(exitAt, "interrupt", { class: "cancelled", reason: "controller exited", durationMs: exitAt - att1 })],
    }, T(15));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    const [second, first] = impl.segments;
    // 前一段：认领窗 [att1, att2] 里的事件认领，终点取事件时刻、标 failed + interrupted（页面「已中断」）。
    // / The earlier attempt: the event inside [att1, att2] claims it, ending at the event's moment, failed +
    // interrupted (the page's "interrupted").
    expect(first.attempt).toBe(1);
    expect(first).toMatchObject({ start: att1, end: exitAt, status: "failed", interrupted: true, approx: true });
    // 恢复段照旧：从第二个开工头到 mtime、在跑，标 resumed、两段 seq 同号。 / The resumed one as usual: from
    // the second start to the mtime, running, resumed, both sharing seq.
    expect(second.attempt).toBe(2);
    expect(second).toMatchObject({ start: att2, end: mtime, status: "running", approx: true, resumed: true });
    expect(second.seq).toBe(first.seq);
    // 中间留空：前一段终点（exitAt，上面已钉）早于恢复段起点，空档不进任何泳道耗时。 / The gap stays blank:
    // the earlier segment's end (exitAt, pinned above) predates the resumed start, billed to no lane.
    expect(exitAt).toBeLessThan(att2);
    expect(impl.totalMs).toBe((exitAt - att1) + (mtime - att2));
  });

  it("拿不到可靠时刻没补事件：前一段照旧标已结束（结果未知），不猜成已中断（#1200 验收 2，fail-closed）", () => {
    // 验收 2：日志被清理（或 mtime 落在开工前 / 未来、90 秒内已有 SIGTERM 事件）时接管方不写事件——时间线
    // 看到的就是两次开工、没有 interrupt / cancelled 可认领，前一段照旧以下一次开工收尾、标 unknown
    // （页面「已结束（结果未知）」），绝不硬标「已中断」。 / Acceptance 2: when the logs were pruned (or the
    // mtime predates the start / sits in the future, or a SIGTERM event already sits within 90s) the taker-over
    // writes no event — the timeline just sees two starts with no claimable interrupt / cancelled, the earlier
    // attempt ends at the next start marked unknown (the page's "ended, result unknown"), never forced into
    // "interrupted".
    const att1 = T(14, 27, 23), att2 = T(14, 47, 37), mtime = T(14, 57);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(att1, "3032"), phase: "implement", pr: false }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime, runStarts: [att1, att2] }],
    }, T(15));
    const first = laneOf(tl, "implement").segments[1];
    expect(first).toMatchObject({ start: att1, end: att2, status: "unknown", approx: true });
    expect(first.interrupted).toBeUndefined();
  });

  it("#3044 形状：实现与验收会话各两次开工、一条中断——子步骤不再都拉到中断时刻，中断只封住最晚开工的那段（#1211）", () => {
    // #3044 的形状：实现会话（两个开工头）与验收会话（两个开工头）时间上交错，一条 interrupt / cancelled
    // 落在两场会话认领窗的交叠里——旧口径两段的终点都被拉到中断时刻、子条互相重叠。封顶后：早开工的段以
    // 别的会话段里最早落进自己区间的开工时刻收尾，中断时刻只留给真正被打断的那段（这里是最晚开工的验收
    // 第一次尝试）。 / #3044's shape: an implement session (two start headers) and a verify session (two
    // start headers) interleave in time, and one interrupt / cancelled lands inside both claim windows — the
    // old rule pulled both ends to the interrupt moment and the sub-steps overlapped. Once capped: the
    // earlier-starting segment ends at the earliest other session start inside its own span, and the interrupt
    // moment stays with the one attempt it truly broke (here verify's first, the latest-starting one).
    const h1 = T(12), v1 = T(12, 30), intAt = T(13), h2 = T(13, 10), mtimeI = T(13, 20), v2 = T(13, 40), mtimeV = T(14, 30);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(h1), phase: "implement", pr: false }],
      logs: [
        { name: "sandcastle-issue-7-implement-7-1.log", mtimeMs: mtimeI, runStarts: [h1, h2] },
        { name: "sandcastle-issue-7-verify-7-1.log", mtimeMs: mtimeV, runStarts: [v1, v2] },
      ],
      events: [fail(intAt, "interrupt", { class: "cancelled", durationMs: 3_600_000 })],
    }, T(15));
    const impl = laneOf(tl, "implement");
    // verify 前缀也归实现泳道（#1150），四段同泳道、最新在前。 / The verify prefix lands in the implement
    // lane too (#1150): all four segments in one lane, newest first.
    expect(impl.count).toBe(4);
    const [ver2, impl2, ver1, impl1] = impl.segments;
    // 实现第 1 次尝试：终点封到验收第一次开工（12:30），不再拉到中断时刻 13:00；中断事件已落在新区间之外，
    // 去掉 interrupted、改标 unknown（结果未知，与没认领到中断的非末段同口径）。 / Implement attempt 1: the
    // end caps to verify's first start (12:30), no longer pulled to the 13:00 interrupt; the interrupt now lies
    // outside its new span, so interrupted is dropped and it reads unknown (like an unclaimed non-final attempt).
    expect(impl1).toMatchObject({ kind: "implement", seq: 1, start: h1, end: v1, status: "unknown" });
    expect(impl1.interrupted).toBeUndefined();
    // 验收第 1 次尝试：自己是被中断打断的那段，终点照旧取事件时刻。 / Verify attempt 1: the segment the
    // interrupt actually broke keeps its end at the event's moment.
    expect(ver1).toMatchObject({ kind: "verify", seq: 1, start: v1, end: intAt, status: "failed", interrupted: true });
    // 其余两段没有别的开工落进自己的区间，终点不变。 / The other two spans have no other start inside them,
    // ends untouched.
    expect(impl2).toMatchObject({ kind: "implement", seq: 1, start: h2, end: mtimeI, resumed: true });
    expect(ver2).toMatchObject({ kind: "verify", seq: 1, start: v2, end: mtimeV, resumed: true });
    // 泳道内两两不重叠（端点相触不算重叠）。 / No two segments in the lane overlap (touching endpoints don't).
    const byStart = [...impl.segments].sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
    for (let i = 1; i < byStart.length; i++) {
      expect(byStart[i]!.start!).toBeGreaterThanOrEqual(byStart[i - 1]!.end ?? byStart[i - 1]!.start ?? 0);
    }
    // 合计按并集：[12:00,13:00] 并 [13:10,13:20] 并 [13:40,14:30] 共 2 小时，不是各段相加的 2 小时 30 分
    // （重叠的 30 分只计一次）。 / The total is the union: [12:00,13:00] ∪ [13:10,13:20] ∪ [13:40,14:30] adds
    // up to 2 hours, not the 2h30m of plain addition (the 30m overlap bills once).
    expect(impl.totalMs).toBe(2 * 3_600_000);
    // 合计不超过整条时间线的跨度（12:00 → 14:30）。 / The total never exceeds the whole timeline's span
    // (12:00 → 14:30).
    expect(impl.totalMs).toBeLessThanOrEqual(2.5 * 3_600_000);
  });

  it("同一泳道两段被同一中断拉到同一终点：封顶后两两不重叠，合计按并集不超过总跨度（#1211 验收标准 1/2）", () => {
    // labors #3044 的「实现合计 4 小时 44 分 > 总跨度 3 小时 21 分」：两次实现会话（implement-7-1 与
    // -2，新控制器接管后重开一场）的认领窗都罩住了同一条 interrupt / cancelled——旧口径两段终点都取事件
    // 时刻、互相重叠，相加出比总跨度还长的合计。封顶后早一段以下一场的开工收尾，合计按并集等于总跨度。
    // / labors #3044's "implement total 4h44m > the 3h21m span": two implement sessions (implement-7-1 and
    // -2, the latter reopened under a new controller) both claim the same interrupt / cancelled — the old rule
    // ends both at the event, they overlap, and plain addition outgrows the whole span. Capped, the earlier
    // one ends at the next session's start, and the total is the union, equal to the span.
    const a1 = T(12), b1 = T(13), intAt = T(14), m1 = T(14, 1), m2 = T(15);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(a1), phase: "implement", pr: false }],
      logs: [
        { name: "sandcastle-issue-7-implement-7-1.log", mtimeMs: m1, runStarts: [a1] },
        { name: "sandcastle-issue-7-implement-7-2.log", mtimeMs: m2, runStarts: [b1] },
      ],
      events: [fail(intAt, "interrupt", { class: "cancelled", durationMs: 7_200_000 })],
    }, T(15, 30));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    const [second, first] = impl.segments;
    // 第 1 次：终点封到第 2 次实现开工（13:00）。 / The first one: its end caps to the second implement's
    // start (13:00).
    expect(first).toMatchObject({ start: a1, end: b1, status: "unknown" });
    expect(first.interrupted).toBeUndefined();
    // 第 2 次：自己是最后一个子步骤，终点止于中断时刻（14:00）。 / The second one is the last sub-step and
    // ends at the interrupt moment (14:00).
    expect(second).toMatchObject({ start: b1, end: intAt, status: "failed", interrupted: true });
    // 合计按并集（[12:00,14:00] 共 2 小时），不是各段相加的 3 小时。 / The total is the union
    // ([12:00,14:00], 2 hours), not the 3 hours of plain addition.
    expect(impl.totalMs).toBe(intAt - a1);
    // 合计不超过总跨度：全泳道的最早起点到最晚终点。 / The total never exceeds the span: the earliest start
    // to the latest end across the lane.
    const span = Math.max(...impl.segments.map((s) => s.end ?? 0)) - Math.min(...impl.segments.map((s) => s.start ?? 0));
    expect(impl.totalMs).toBeLessThanOrEqual(span);
    expect(impl.totalMs).toBe(span);
  });

  it("修复段按真实命名 fix-<id> 单日志多开工头各自编号「修复 #k」（#1211 验收标准 3）", () => {
    // 修复会话的 run 名恒为 fix-<id>（src/main.ts），同一议题每次修复都写进同一个日志
    // sandcastle-issue-<n>-fix-<n>.log，第二次及以后的修复都是同一 run 里多出来的开工头、被拆段标成 resumed
    // ——用 resumed 判「是不是恢复」不成立。口径：只有前一个修复段被中断（interrupted）才算恢复、沿用它的号，
    // 前一段是 done / unknown 的开工头都是新的一次修复、号加 1。 / A fix session's run name is always
    // fix-<id> (src/main.ts), so every fix of one issue writes the same log sandcastle-issue-<n>-fix-<n>.log and
    // each later fix is just one more start header in that run, split off as resumed — resumed cannot tell a
    // resume apart. Rule: only when the previous fix segment was interrupted does a segment count as a resume and
    // inherit its number; a header after a done / unknown fix segment is a new fix, number + 1.
    const f1 = T(13), f2 = T(14), f3 = T(15);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(f1), phase: "implement", pr: false }],
      logs: [{ name: "sandcastle-issue-7-fix-7.log", mtimeMs: T(15, 20), runStarts: [f1, f2, f3] }],
    }, T(16));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(3);
    const [third, second, first] = impl.segments;
    for (const s of [third, second, first]) expect(s.kind).toBe("fix");
    expect(first).toMatchObject({ start: f1, end: f2, seq: 1 });
    expect(second).toMatchObject({ start: f2, end: f3, seq: 2 });
    expect(third).toMatchObject({ start: f3, seq: 3 });
    // 新的一次修复不是恢复：去掉拆段时标上的 resumed，页面不再拼「（恢复）」。 / A new fix is not a resume:
    // the resumed mark from splitting is dropped, so the page no longer appends " (resumed)".
    for (const s of [third, second, first]) expect(s.resumed).toBeUndefined();
  });

  it("同一 fix-<id> 日志里前一段被中断：恢复段沿用前一个修复段的号（#1211 验收标准 3）", () => {
    // 第一次修复在 13:30 被 interrupt / cancelled 打断、14:00 接着做——这段是恢复、沿用「修复 #1」；
    // 15:00 的开工头前一段正常收尾（unknown），是新的一次修复「修复 #2」。 / The first fix is broken by an
    // interrupt / cancelled at 13:30 and picked up at 14:00 — a resume, keeping "fix #1"; the 15:00 header
    // follows an unbroken (unknown) segment, so it is a new fix, "fix #2".
    const f1 = T(13), intAt = T(13, 30), f2 = T(14), f3 = T(15);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(f1), phase: "implement", pr: false }],
      logs: [{ name: "sandcastle-issue-7-fix-7.log", mtimeMs: T(15, 20), runStarts: [f1, f2, f3] }],
      events: [fail(intAt, "interrupt", { class: "cancelled", durationMs: 1_800_000 })],
    }, T(16));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(3);
    const [third, second, first] = impl.segments;
    expect(first).toMatchObject({ kind: "fix", start: f1, end: intAt, status: "failed", interrupted: true, seq: 1 });
    expect(second).toMatchObject({ kind: "fix", start: f2, end: f3, status: "unknown", resumed: true, seq: 1 });
    expect(third).toMatchObject({ kind: "fix", start: f3, seq: 2 });
    expect(third.resumed).toBeUndefined();
  });

  it("末段之后有中断事件、后面没恢复：末段标「已中断」、终点取事件时刻、不算在跑（#1199）", () => {
    // A（#1189 评审遗留）：会话日志的最后一段之后来了 interrupt / cancelled 事件、之后再没开工——以前
    // 末段照旧标 running（或 done），中断被吞掉。现在末段也认领中断事件（认领窗 [最后一个开工头, 段终点
    // + 90 秒]），以事件时刻收尾、标 failed + interrupted，且不进「进行中」候选——交付还停在该泳道也
    // 不再画成在跑。
    // / A (left over from #1189's review): an interrupt / cancelled event lands after the log's final
    // segment with no restart afterwards — the tail used to read running (or done) all the same. The tail
    // now claims the interrupt event too (window [last start, segment end + 90s]), ends at the event's
    // moment, marked failed + interrupted, and never joins the running candidates — the delivery sitting in
    // the lane no longer draws it as running.
    const att1 = T(14, 27, 23), att2 = T(14, 47, 37), intAt = T(14, 52), mtime = T(14, 57);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(att1, "3032"), phase: "implement", pr: false }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime, runStarts: [att1, att2] }],
      events: [fail(intAt, "interrupt", { class: "cancelled" })],
    }, T(15));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    const [tail, first] = impl.segments;
    // 末段：起点最后一个开工头、终点取 interrupt 事件的 at（不是 mtime），标 failed + interrupted +
    // resumed。 / The tail: starts at the last header, ends at the interrupt event's at (not the mtime),
    // failed + interrupted + resumed.
    expect(tail).toMatchObject({ start: att2, end: intAt, status: "failed", interrupted: true, resumed: true, approx: true });
    // 前一段照旧：认领窗 [att1, att2] 里没有事件，以下一次开工收尾、标 unknown。 / The earlier attempt
    // keeps its rules: no event inside [att1, att2], it ends at the next start, unknown.
    expect(first).toMatchObject({ start: att1, end: att2, status: "unknown", approx: true });
    expect(first.interrupted).toBeUndefined();
    // 耗时合计是两段之和，末段按事件时刻截短。 / The total sums both spans, the tail cut short at the
    // event.
    expect(impl.totalMs).toBe((att2 - att1) + (intAt - att2));
  });

  it("末段的中断认领窗：段终点 + 90 秒内认领（含端点）、窗口外不认领（#1199）", () => {
    // 上界必须有：events 只按议题筛过、没按会话筛，晚于段终点 + 容差的中断事件可能是之后别的会话的，
    // 认领过来就是 fail-open 成「已中断」——不认领，末段照旧在跑。 / The upper bound is a must: events
    // are filtered by issue only, not by session, and an interrupt later than the segment end + slack may
    // belong to a later session — claiming it would fail open into "interrupted". Leave it unclaimed, the
    // tail keeps running.
    const att1 = T(14, 27, 23), att2 = T(14, 47, 37), mtime = T(14, 57);
    const input = (intAt: number): TimelineInput => ({
      ...base(),
      deliveries: [{ delivery: delId(att1, "3032"), phase: "implement", pr: false }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime, runStarts: [att1, att2] }],
      events: [fail(intAt, "interrupt", { class: "cancelled" })],
    });
    // 恰好 + 90 秒（窗口含端点）：认领、已中断。 / Exactly +90s (the window includes its end): claimed,
    // interrupted.
    const edge = laneOf(timelineFor(input(mtime + 90_000), T(15)), "implement");
    expect(edge.segments[0]).toMatchObject({ start: att2, end: mtime + 90_000, status: "failed", interrupted: true });
    // 晚于 mtime + 容差：不认领，末段照旧在跑。 / Later than mtime + slack: unclaimed, the tail keeps
    // running.
    const out = laneOf(timelineFor(input(mtime + 120_000), T(15)), "implement");
    expect(out.count).toBe(2);
    expect(out.segments[0]).toMatchObject({ start: att2, end: mtime, status: "running", approx: true });
    expect(out.segments[0].interrupted).toBeUndefined();
  });

  it("usage 收尾的会话也按开工头拆段：中断切开两段、中间留空、恢复段标 resumed、同 run 同 seq（#1178）", () => {
    // #3032 的真实形状（#1178）：一次实现中途收到 SIGTERM（有 interrupt / cancelled 事件），几小时后才
    // 恢复（换了新控制器、日志追加第二个 Run started 头），恢复后跑完写了 usage。以前 runs.has(run) 的
    // continue 让 usage 收尾的会话完全不走 #1149 拆段，整段起点链到交付开工，中断到恢复的空档全被算进
    // 实现（labors #3032 画成 9 小时 54 分）。现在同样拆成两段：中断段在事件时刻收尾、标 interrupted，
    // 恢复段标 resumed，两段 seq 同号（同一 run），totalMs 不含空档。
    // / #3032's real shape (#1178): one implement run hit SIGTERM mid-way (an interrupt / cancelled event)
    // and only resumed hours later (a new controller, a second Run started header appended to the log), then
    // finished with a usage row. The runs.has(run) continue used to skip #1149's split entirely for
    // usage-closed sessions, chaining the whole span to the delivery's start and billing the interrupt-to-resume
    // gap to the lane (labors #3032 drew 9h54m). Now it splits into two: the interrupted one ends at the
    // event, marked interrupted; the resumed one carries resumed; both share seq (one run); totalMs excludes
    // the gap.
    const att1 = T(6), intAt = T(6, 30), att2 = T(23), used = Date.UTC(2026, 0, 16, 0, 22);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(T(6), "3032"), phase: "implement", pr: false }],
      usage: [{ at: iso(used), phase: "implement", run: "implement-3032-1" }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: used, runStarts: [att1, att2] }],
      events: [fail(intAt, "interrupt", { class: "cancelled" })],
    }, Date.UTC(2026, 0, 16, 1));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    const [second, first] = impl.segments;
    // 第 1 段：起点取第一个开工头（不链到更早的东西）、终点取 interrupt 事件的 at，标 failed + interrupted。
    // / Segment 1: starts at the first header (nothing earlier is chained), ends at the interrupt event's at,
    // failed + interrupted.
    expect(first).toMatchObject({ start: att1, end: intAt, status: "failed", interrupted: true, approx: true, seq: 1, log: "sandcastle-issue-3032-implement-3032-1.log" });
    expect(first.resumed).toBeUndefined();
    // 内部锚点 run 不进响应（服务端直接 JSON.stringify 输出）。 / The internal run anchor never enters the
    // response (the server JSON.stringifies it straight out).
    expect("run" in first).toBe(false);
    expect("run" in second).toBe(false);
    // 第 2 段（恢复）：起点取第二个开工头、终点取 usage 的 at（不是 mtime），标 done + resumed，seq 同号。
    // / Segment 2 (resumed): starts at the second header, ends at usage's at (not the mtime), done + resumed,
    // the same seq.
    expect(second).toMatchObject({ start: att2, end: used, status: "done", resumed: true, approx: true, seq: 1 });
    expect(second.interrupted).toBeUndefined();
    // 中断到恢复之间不画段：两段之间留空。 / Nothing draws between the interrupt and the resume: a gap.
    expect(first.end!).toBeLessThan(second.start!);
    // totalMs 只含两段之和，中断到恢复的空档不进任何泳道。 / totalMs sums the two spans only; the gap enters
    // no lane.
    expect(impl.totalMs).toBe((intAt - att1) + (used - att2));
    // usage 收尾的末段不算进行中，哪怕交付还停在该泳道。 / A usage-closed tail never reads running, even with
    // the delivery still sitting in the lane.
    expect(second.status).toBe("done");
  });

  it("usage 收尾的会话在 usage 之后又开工：之前照旧切段、之后另起恢复段在跑、各段标 resumed、同 run 同 seq（#1199）", () => {
    // B（#1189 评审遗留）：同一 run 写过 usage 之后又开工、现在正在跑——最后一个开工头晚于 usage 终点，
    // 以前照「整组作废」口径把正在跑的这段也吞掉。现在 usage 终点之前的开工头照旧按 usage 切段；之后的
    // 另起恢复段按 log-only 的规则处理（在跑，或按 #1149 判「已结束（结果未知）」），每一段都标 resumed
    // （splitAttempts 只给非首段标，恢复组的每段都是恢复），seq 与前面相同（同一 run）。
    // / B (left over from #1189's review): one run wrote usage, then started again and is running now — its
    // last start lands after the usage end, and the old whole-group voiding swallowed the running span too.
    // Starts before the usage end keep splitting per usage; starts after it form a separate resumed group
    // under the log-only rules (running, or #1149's "ended, result unknown"), every segment marked resumed
    // (splitAttempts only marks non-first ones, but here every one is a resume), sharing the earlier seq
    // (one run).
    const att1 = T(6), intAt = T(6, 30), att2 = T(23), used = Date.UTC(2026, 0, 16, 0, 22);
    const att3 = Date.UTC(2026, 0, 16, 2), intAt2 = Date.UTC(2026, 0, 16, 2, 40), att4 = Date.UTC(2026, 0, 16, 3);
    const mtime = Date.UTC(2026, 0, 16, 4);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(T(6), "3032"), phase: "implement", pr: false }],
      usage: [{ at: iso(used), phase: "implement", run: "implement-3032-1" }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime, runStarts: [att1, att2, att3, att4] }],
      events: [fail(intAt, "interrupt", { class: "cancelled" }), fail(intAt2, "interrupt", { class: "cancelled" })],
    }, Date.UTC(2026, 0, 16, 5));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(4);
    const [fourth, third, second, first] = impl.segments;
    // usage 前：中断切开两段，照旧。 / Before usage: the interrupt splits two segments, as before.
    expect(first).toMatchObject({ start: att1, end: intAt, status: "failed", interrupted: true, seq: 1 });
    expect(first.resumed).toBeUndefined();
    expect(second).toMatchObject({ start: att2, end: used, status: "done", resumed: true, seq: 1 });
    // usage 后：恢复组里中断照旧认领（非首段也标 resumed——它是 usage 之后的恢复），末段终点取 mtime，
    // 交付停在实现泳道 → 在跑。 / After usage: the group's own interrupt is claimed as before (and that
    // non-first segment still carries resumed — it resumes past usage), the tail ends at the mtime; the
    // delivery sits in implement, so running.
    expect(third).toMatchObject({ start: att3, end: intAt2, status: "failed", interrupted: true, resumed: true, seq: 1 });
    expect(fourth).toMatchObject({ start: att4, end: mtime, status: "running", resumed: true, approx: true, seq: 1, log: "sandcastle-issue-3032-implement-3032-1.log" });
    expect(fourth.interrupted).toBeUndefined();
    // 四段同 run 同 seq；totalMs 不含中断与 usage 之后的空档。 / Four segments of one run share the seq;
    // totalMs excludes the interrupt gaps and the post-usage gap.
    expect(impl.totalMs).toBe((intAt - att1) + (used - att2) + (intAt2 - att3) + (mtime - att4));
  });

  it("usage 之后才有开工头（之前没有）：usage 段照旧退回起点链，恢复段按 log-only 规则判「结果未知」（#1199）", () => {
    // 原「最后一个开工头晚于 usage 终点整组作废」（#1178）的新口径（#1199）：usage 终点之前没有开工头时
    // usage 段照旧走单段起点链；之后的开工头不再吞掉——另起恢复段。这里交付已结束（不在实现泳道），恢复
    // 段判「已结束（结果未知）」而不是「完成」：usage 已证明会话收过尾，恢复段的结局没有 usage 背书，
    // 也绝不硬标在跑。
    // / The old "a last start past the usage end voids the whole group" (#1178) under the new rules (#1199):
    // with no start before the usage end the usage span keeps its one chain segment; starts after it are no
    // longer swallowed — they form a resumed segment. The delivery has ended (not sitting in implement), so
    // the resumed segment reads "ended, result unknown" instead of done: usage already proved the session
    // closed once, the resumed attempt's outcome has no usage behind it, and it is never forced to running.
    const used = T(10), att = T(11), mtime = T(12);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(T(9), "7"), phase: "ended", pr: false }],
      usage: [{ at: iso(used), phase: "implement", run: "implement-7-1" }],
      logs: [{ name: "sandcastle-issue-7-implement-7-1.log", mtimeMs: mtime, runStarts: [att] }],
    }, NOW);
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    const [resumedSeg, usageSeg] = impl.segments;
    // usage 段：单段起点链（钳到所属交付开工）、终点 usage 的 at、不进「进行中」候选。 / The usage span:
    // one chain segment (clamped to the owning delivery's start) ending at usage's at, never a running
    // candidate.
    expect(usageSeg).toMatchObject({ start: T(9), end: used, status: "done", approx: true, seq: 1 });
    expect(usageSeg.resumed).toBeUndefined();
    // 恢复段：另起一段、标 resumed、终点取 mtime；交付已结束 → 「已结束（结果未知）」。 / The resumed one:
    // its own segment, marked resumed, ending at the mtime; the delivery ended, so "ended, result unknown".
    expect(resumedSeg).toMatchObject({ start: att, end: mtime, status: "unknown", resumed: true, approx: true, seq: 1 });
    expect(resumedSeg.interrupted).toBeUndefined();
  });

  it("usage 收尾的会话开工头不递增或晚于 mtime：整组作废退回单段起点链，不画恢复段（fail-closed，#1199）", () => {
    // 开工头整组校验不过（不严格递增 / 最后一个晚于日志 mtime + 90 秒）时照旧整组作废：usage 段退回单段
    // 起点链，usage 之后也不画恢复段——校验是整组的，不合法的组一段都不画，绝不 fail-open。
    // / Start headers failing the whole-group validation (not strictly increasing / the last one later than
    // the log's mtime + 90s) still void the whole group: the usage span falls back to one chain segment and
    // no resumed segment draws after usage either — the validation is whole-group, an invalid group draws
    // nothing, never a fail-open.
    const used = T(10), mtime = T(14), dStart = T(9);
    const input = (runStarts: number[]): TimelineInput => ({
      ...base(),
      deliveries: [{ delivery: delId(dStart, "7"), phase: "ended", pr: false }],
      usage: [{ at: iso(used), phase: "implement", run: "implement-7-1" }],
      logs: [{ name: "sandcastle-issue-7-implement-7-1.log", mtimeMs: mtime, runStarts }],
    });
    const chained = (tl: Timeline): void => {
      const impl = laneOf(tl, "implement");
      expect(impl.count).toBe(1);
      expect(impl.segments[0]).toMatchObject({ start: dStart, end: used, status: "done", approx: true });
      expect(impl.segments[0].resumed).toBeUndefined();
    };
    // 不递增。 / Not increasing.
    chained(timelineFor(input([T(11), T(10, 30)]), NOW));
    // 最后一个晚于 mtime + 90 秒。 / The last one later than mtime + 90s.
    chained(timelineFor(input([T(11), T(15)]), NOW));
  });

  it("#3073 形状：实现第 1 段起点钳到交付开工、verify / revise 归实现泳道带 kind / seq、在跑的验收标 running（#1150）", () => {
    // 票面 #3073 的真实形状（本地 UTC+13）：prep 12:03 收尾、交付 14:47（01:47:22Z）才开工——实现第 1 段
    // 曾把 2 小时 44 分排队算进实现；verify / revise 被标成「第 3 / 4 次实现」；在跑的 verify-3073-2 没画。
    // / #3073's real shape from the ticket (local UTC+13): prep closed 12:03 but the delivery started 14:47
    // (01:47:22Z) — the first implement segment swallowed 2h44m of queueing; verify / revise read as
    // "implement attempts 3 / 4"; the running verify-3073-2 drew nothing.
    const prepEnd = Date.UTC(2026, 0, 14, 23, 3); // 本地 12:03（UTC+13）。 / Local 12:03 (UTC+13).
    const dStart = T(1, 47, 22), u1 = T(2, 16, 22), u2 = T(2, 22), v1 = T(2, 27), r1 = T(2, 28), v2Mtime = T(2, 33);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(dStart, "3073"), phase: "verify", pr: false }],
      usage: [
        { at: iso(prepEnd), phase: "prep", run: "prep-3073" },
        { at: iso(u1), phase: "implement", run: "implement-3073-1" },
        { at: iso(u2), phase: "implement", run: "implement-3073-2" },
        { at: iso(v1), phase: "verify", run: "verify-3073-1" },
        { at: iso(r1), phase: "revise", run: "revise-3073-v1" },
      ],
      logs: [{ name: "sandcastle-issue-3073-verify-3073-2.log", mtimeMs: v2Mtime }],
    }, T(3));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(5);
    const [s5, s4, s3, s2, s1] = impl.segments;
    // 验收 1：第 1 段起点是交付开工 01:47:22Z（不是 prep 终点 23:03Z——排队的 2 小时 44 分不算），耗时 29 分整。
    // / Acceptance 1: the first segment starts at the delivery's start 01:47:22Z (not prep's end 23:03Z — the
    // 2h44m of queueing doesn't count), exactly 29 minutes.
    expect(s1.start).toBe(dStart);
    expect(s1.end).toBe(u1);
    expect(s1.end! - s1.start!).toBe(29 * 60_000);
    expect(s1).toMatchObject({ status: "done", approx: true });
    // 验收 3：从旧到新 kind / seq 依次是 implement1、implement2、verify1、revise1、verify2（不是 run 名里的
    // 数字——revise-3073-v1 与 revise-<id>-1 会撞号）。 / Acceptance 3: oldest to newest, kind / seq read
    // implement1, implement2, verify1, revise1, verify2 (never the digits inside the run name —
    // revise-3073-v1 and revise-<id>-1 would collide).
    expect(impl.segments.map((s) => `${s.kind}#${s.seq}`)).toEqual(["verify#2", "revise#1", "verify#1", "implement#2", "implement#1"]);
    // 验收 2：最新一段是 log-only 的 verify-3073-2（verify 前缀进实现泳道），交付停在 verify → running。
    // / Acceptance 2: the newest segment is log-only verify-3073-2 (the verify prefix lands in implement);
    // the delivery sits in verify, so running.
    expect(s5).toMatchObject({ kind: "verify", seq: 2, status: "running", start: r1, end: v2Mtime, log: "sandcastle-issue-3073-verify-3073-2.log" });
    expect(s5.interrupted).toBeUndefined();
    // 起点链照旧衔接：后一段起于前一段的终点，都不早于交付开工。 / The chain still links: each later segment
    // starts at the previous one's end, none earlier than the delivery's start.
    expect(s2.start).toBe(u1);
    expect(s3.start).toBe(u2);
    expect(s4.start).toBe(v1);
    // prep 段终点早于交付开工：没有所属交付，照旧画成点（起点不落到交付开工）。 / Prep ends before the
    // delivery started: no owning delivery, still a point (its start never lands on the delivery's start).
    expect(laneOf(tl, "prep").segments[0]).toMatchObject({ end: prepEnd, status: "done" });
    expect(laneOf(tl, "prep").segments[0].start).toBeUndefined();
    // 右列照旧按泳道汇总：合计是五段之和。 / The right column still sums by lane: the total is all five spans.
    expect(impl.totalMs).toBe((u1 - dStart) + (u2 - u1) + (v1 - u2) + (r1 - v1) + (v2Mtime - r1));
  });

  it("段终点早于所有交付开工：起点不被钳到交付开工，照旧链到前一段终点（#1150）", () => {
    // 交付次日凌晨才开工，前夜的 prep 会话不属于它：第 2 段 prep 起点仍是第 1 段的终点，不被钳成交付开工
    // （否则起点晚于终点、段倒挂）。 / The delivery starts early next morning; the previous night's prep
    // sessions don't belong to it: the second prep segment starts at the first one's end, never clamped up to
    // the delivery's start (that would start after end and hang the segment backwards).
    const p1 = Date.UTC(2026, 0, 14, 22), p2 = Date.UTC(2026, 0, 14, 23, 3), dStart = T(1, 47, 22);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(dStart, "3073"), phase: "implement", pr: false }],
      usage: [
        { at: iso(p1), phase: "prep", run: "prep-3073-1" },
        { at: iso(p2), phase: "prep", run: "prep-3073-2" },
      ],
    }, NOW);
    const prep = laneOf(tl, "prep");
    expect(prep.count).toBe(2);
    expect(prep.segments[0]).toMatchObject({ start: p1, end: p2, status: "done", approx: true });
    expect(prep.segments[1].start).toBeUndefined();
  });

  it("多次交付：各段起点分别钳到所属交付（开工不晚于段终点的最晚一次）的开工时间（#1168）", () => {
    // 第一次交付 9:00 开工、第二次 12:00 开工：8:00 的 prep 早于所有交付是点段；10:00 收尾的实现属第一次
    // 交付、钳到 9:00；12:30 收尾的 prep 与同刻 mtime 的 log-only 实现都链到 10:00（严格早于 12:30 的最近
    // 锚），同属第二次交付、都钳到 12:00（不是第一次的 9:00）。 / Two deliveries, starting 9:00 and 12:00:
    // the 8:00 prep precedes both and stays a point; the implement closing at 10:00 belongs to the first
    // delivery and clamps to 9:00; the prep closing at 12:30 and the log-only implement with the same mtime
    // both chain to 10:00 (the nearest anchor strictly before 12:30), belong to the second delivery and both
    // clamp to 12:00 (never the first delivery's 9:00).
    const d1 = T(9), d2 = T(12), u1 = T(10), u2 = T(12, 30);
    const tl = timelineFor({
      ...base(),
      deliveries: [
        { delivery: delId(d1, "7"), phase: "ended", pr: false },
        { delivery: delId(d2, "7"), phase: "implement", pr: false },
      ],
      usage: [
        { at: iso(T(8)), phase: "prep", run: "prep-7-1" },
        { at: iso(u1), phase: "implement", run: "implement-7-1" },
        { at: iso(u2), phase: "prep", run: "prep-7-2" },
      ],
      logs: [{ name: "sandcastle-issue-7-implement-7-2.log", mtimeMs: u2 }],
    }, T(13));
    // 早于所有交付：没有所属交付，照旧是点段（8:00）。泳道内最新在前。 / Before every delivery: no owning
    // delivery, still a point (8:00). Newest first within a lane.
    const prep = laneOf(tl, "prep");
    expect(prep.count).toBe(2);
    expect(prep.segments[1]).toMatchObject({ end: T(8), status: "done" });
    expect(prep.segments[1].start).toBeUndefined();
    // 10:00 收尾的实现属第一次交付：起点从 8:00 钳到 9:00。 / The implement closing at 10:00 belongs to the
    // first delivery: its start clamps from 8:00 to 9:00.
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    expect(impl.segments[1]).toMatchObject({ start: d1, end: u1, status: "done" });
    // 同刻（12:30）结束的 log-only 实现链到 10:00、钳到第二次交付的 12:00。 / The log-only implement ending
    // at the same 12:30 chains to 10:00 and clamps to the second delivery's 12:00.
    expect(impl.segments[0]).toMatchObject({ start: d2, end: u2, log: "sandcastle-issue-7-implement-7-2.log" });
    // 12:30 收尾的 prep 同样链到 10:00、钳到第二次交付的 12:00，不是第一次的 9:00。 / The prep closing at
    // 12:30 likewise chains to 10:00 and clamps to the second delivery's 12:00, never the first's 9:00.
    expect(prep.segments[0]).toMatchObject({ start: d2, end: u2, status: "done" });
  });

  it("段终点等于所属交付开工时间：不钳、保留链出的起点，不压成 0 时长的点（#1168）", () => {
    // 实现 10:00 整收尾、交付恰好 10:00 开工：钳制只在交付开工早于段终点时发生，起点保留链出的 9:00，
    // 区间照常一小时；不设 `own < end` 会把起点钳成终点本身、段退化成点。 / The implement session ends at
    // 10:00 sharp, the delivery starts at 10:00: clamping only fires when the delivery started strictly
    // before the segment's end, so the start keeps the chained 9:00 and the span stays one hour; without
    // `own < end` the start clamps onto the end itself and the segment collapses to a point.
    const p = T(9), dStart = T(10);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(dStart, "7"), phase: "implement", pr: false }],
      usage: [
        { at: iso(p), phase: "prep", run: "prep-7" },
        { at: iso(dStart), phase: "implement", run: "implement-7-1" },
      ],
    }, T(11));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(1);
    expect(impl.segments[0]).toMatchObject({ start: p, end: dStart, status: "done" });
    expect(impl.totalMs).toBe(dStart - p);
  });

  it("log-only 的 re-review 日志认出审查泳道（前缀整词匹配，不再截成 re，#1150）", () => {
    const mtime = T(11);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(T(9), "7"), phase: "re-review", pr: false }],
      logs: [{ name: "sandcastle-issue-7-re-review-7-1.log", mtimeMs: mtime }],
    }, NOW);
    const rev = laneOf(tl, "review");
    expect(rev.count).toBe(1);
    expect(rev.segments[0]).toMatchObject({ start: T(9), end: mtime, status: "running", approx: true, kind: "re-review" });
    // re-review 不带按前缀的序号，页面照旧「第 N 次」。 / re-review carries no per-prefix ordinal, the page
    // keeps "attempt N".
    expect(rev.segments[0].seq).toBeUndefined();
  });

  it("没有 runStarts 的老日志照旧走起点链，且起点钳到交付开工：prep 终点到交付开工之间的排队不进实现（#1149 验收标准 2，#1150）", () => {
    const prepEnd = T(10, 12, 51), dStart = T(14, 27, 21), mtime = T(14, 57);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(dStart, "3032"), phase: "implement", pr: false }],
      usage: [{ at: iso(prepEnd), phase: "prep", run: "prep-3032" }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime }],
    }, T(15));
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(1);
    // 没有 Run started 头就不拆段：起点链照旧链到 prep 终点，但不早于所属交付开工——10:12 到 14:27 的
    // 排队不算进实现（#1150 把 #3073 问题 1 的修法也用到没有头的日志上）。 / Without a Run started header
    // there is no splitting: the start chain still reaches for prep's end, clamped to no earlier than the
    // owning delivery's start — the 10:12–14:27 queueing is not billed to implement (#1150 applies #3073's
    // problem-1 fix to header-less logs too).
    expect(impl.segments[0]).toMatchObject({ start: dStart, end: mtime, status: "running", approx: true });
    expect(impl.totalMs).toBe(mtime - dStart);
  });

  it("runStarts 不递增、晚于 mtime 或空：整组作废退回起点链（钳到交付开工），不 fail-open（#1149，#1150）", () => {
    const prepEnd = T(10, 12, 51), dStart = T(14, 27, 21), mtime = T(14, 57);
    const input = (runStarts: number[]): TimelineInput => ({
      ...base(),
      deliveries: [{ delivery: delId(dStart, "3032"), phase: "implement", pr: false }],
      usage: [{ at: iso(prepEnd), phase: "prep", run: "prep-3032" }],
      logs: [{ name: "sandcastle-issue-3032-implement-3032-1.log", mtimeMs: mtime, runStarts }],
    });
    const chained = (tl: Timeline): TimelineLane => {
      const impl = laneOf(tl, "implement");
      expect(impl.count).toBe(1);
      expect(impl.segments[0]).toMatchObject({ start: dStart, end: mtime, status: "running" });
      return impl;
    };
    // 伪造的乱序组（日志可被 agent 写，乱序即不可信）。 / A forged out-of-order group (agents write the log;
    // disorder means untrustworthy).
    chained(timelineFor(input([T(14, 47, 37), T(14, 27, 23)]), T(15)));
    // 全部晚于 mtime + 90 秒的组。 / A group entirely after mtime + 90s.
    chained(timelineFor(input([T(15, 1), T(15, 2)]), T(15)));
    // 空组。 / An empty group.
    chained(timelineFor(input([]), T(15)));
  });

  it("进行中段：PR 验收没合并、交付还在 → 从开 PR 到 now；合并后 → 到 merges.jsonl 的 at；结束没合并不画", () => {
    const t0 = T(8);
    // 门槛时刻 11:00 UTC（早于 NOW 12:00）：accept 段 [gateEnd, NOW] 在任何时区都正序。 / The gate moment at
    // 11:00 UTC (before NOW 12:00): the accept segment [gateEnd, NOW] stays in order on every zone.
    const gateAt = new Date(T(11));
    const gateName = `gate-7-${localStamp(gateAt)}.log`;
    const gateEnd = gateAt.getTime() + 240_000;
    const mergeAt = T(11, 40);
    const openOnly = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "accept", pr: true }],
      logs: [{ name: gateName, mtimeMs: gateEnd }],
    }, NOW);
    // 开 PR = 最后一次门槛结束的点段，近似。 / Open PR = the last gate's end, a point, approximate.
    expect(laneOf(openOnly, "pr").segments[0]).toMatchObject({ end: gateEnd, status: "done", approx: true });
    expect(laneOf(openOnly, "pr").segments[0].start).toBeUndefined();
    const acc = laneOf(openOnly, "accept").segments[0];
    expect(acc).toMatchObject({ start: gateEnd, end: NOW, status: "running", approx: true });
    // 交付没停在门槛，门槛段保持 done。 / The delivery isn't sitting in gate, the gate segment stays done.
    expect(laneOf(openOnly, "gate").segments[0].status).toBe("done");

    const merged = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "accept", pr: true }],
      logs: [{ name: gateName, mtimeMs: gateEnd }],
      merges: [{ issue: "7", pr: "12", at: iso(mergeAt) } as MergeRecord],
    }, NOW);
    expect(laneOf(merged, "accept").segments[0]).toMatchObject({ start: gateEnd, end: mergeAt, status: "done" });
    // 合并点取 merges.jsonl 的 at，精确不 approx。 / The merge point takes merges.jsonl's at, exact, no approx.
    expect(laneOf(merged, "merge").segments[0]).toMatchObject({ end: mergeAt, status: "done" });
    expect(laneOf(merged, "merge").segments[0].approx).toBeUndefined();

    // 交付 ended 且没合并：不画 PR 验收（不猜）。 / Delivery ended without a merge: no PR acceptance (no guessing).
    const ended = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "ended", pr: true }],
      logs: [{ name: gateName, mtimeMs: gateEnd }],
    }, NOW);
    expect(laneOf(ended, "accept").count).toBe(0);
    // 但开 PR 的点还在（PR 确实开过）。 / The open-PR point remains (a PR did open).
    expect(laneOf(ended, "pr").count).toBe(1);
  });

  it("门槛段：起点取文件名本地时间、终点 mtime，精确不 approx；失败事件认领门槛段不另立段", () => {
    const gateAt = new Date(T(11, 5));
    const name = `gate-7-${localStamp(gateAt)}.log`;
    const end = gateAt.getTime() + 240_000;
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(T(8)), phase: "implement", pr: false }],
      logs: [{ name, mtimeMs: end }],
      events: [fail(end + 5_000, "gate")],
    }, NOW);
    const gate = laneOf(tl, "gate");
    expect(gate.count).toBe(1);
    expect(gate.segments[0]).toMatchObject({ start: gateAt.getTime(), end, status: "failed", log: name });
    expect(gate.segments[0].approx).toBeUndefined();

    // 失败事件离得太远（10 分钟）：认领不上，门槛泳道两条段——日志段 done + 独立失败段。 / A failure ten minutes away claims nothing: the gate lane holds two segments — the log's done plus a standalone failure.
    const far = timelineFor({
      ...base(),
      logs: [{ name, mtimeMs: end }],
      events: [fail(end + 600_000, "gate", { durationMs: 120_000 })],
    }, NOW);
    const fg = laneOf(far, "gate");
    expect(fg.count).toBe(2);
    expect(fg.segments.map((s) => s.status)).toEqual(["failed", "done"]);
    expect(fg.segments[0]).toMatchObject({ start: end + 600_000 - 120_000, end: end + 600_000, status: "failed" });
  });

  it("近似标记：会话段一律 approx、门槛与合并精确；实现失败点也标 approx", () => {
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(T(8)), phase: "review", pr: false }],
      usage: [{ at: iso(T(8, 30)), phase: "implement", run: "implement-7-1" }, { at: iso(T(9)), phase: "review", run: "review-7-1" }],
      events: [fail(T(8, 45), "implement", { class: "transient" }), fail(T(8, 50), "gate")],
    }, NOW);
    for (const s of laneOf(tl, "implement").segments) expect(s.approx).toBe(true);
    for (const s of laneOf(tl, "review").segments) expect(s.approx).toBe(true);
    // 审查段起点链到「这段终点之前最近一段的终点」——失败点不当 anchor（#1046）：gate 失败没 durationMs
    // 独立成点段、起点链前已在段表里，实现失败的 at（T(8, 45)）认领不上 T(8)–T(8,30) 的窗口也独立成点段；
    // 两个失败点都不进 anchors，审查段起点取实现会话的终点而不是任何失败时刻。 / The review segment's start
    // chains to "the nearest segment end before its own" — failure points don't anchor (#1046): the gate
    // failure without a durationMs stands alone as a point and is already in the segment table before the
    // chain, and the implement failure's at (T(8, 45)) claims nothing in T(8)–T(8,30) and stands alone too;
    // neither enters the anchors, so the review start is the implement session's end, not any failure moment.
    expect(laneOf(tl, "review").segments[0].start).toBe(T(8, 30));
  });
});

describe("leftForHuman 的等人段（#1187 验收标准 1）", () => {
  /** 留给人的事件：notify = leftForHuman，phase / class 按用例给。 / A left-to-a-human event: notify = leftForHuman, phase / class per case. */
  const lfH = (at: number, phase: string, extra: Partial<FailureEvent> = {}): FailureEvent =>
    ({ at: iso(at), issue: "7", phase, class: "code", reason: "留给人 / left to a human", notify: "leftForHuman", ...extra });

  it("land 的 leftForHuman：merge 泳道单独画 awaiting 点段，不是 failed", () => {
    // merge 泳道的段只有合并点段（无 start），窗口认领不上，所以一定落成单独的点段（#1187 指引）。
    // / The merge lane only has merge points (no start), so the window never claims it — always a standalone
    // point (#1187 guide).
    const at = T(10);
    const tl = timelineFor({ ...base(), events: [lfH(at, "land")] }, NOW);
    const merge = laneOf(tl, "merge");
    expect(merge.count).toBe(1);
    expect(merge.segments[0]).toMatchObject({ end: at, status: "awaiting", approx: true });
    expect(merge.segments[0].start).toBeUndefined();
  });

  it("land 的 prAwaitingMerge（autoMerge 关闭时等人合并）：merge 泳道单独画 awaiting 点段，不是 ✕", () => {
    // 与趋势页共用 isAwaitingHuman：prAwaitingMerge 是等人合并、不是失败（src/main.ts autoMerge 关闭时写）。
    // / Shares isAwaitingHuman with the trends page: prAwaitingMerge is awaiting a merge, not a failure
    // (src/main.ts writes it when autoMerge is off).
    const at = T(10);
    const tl = timelineFor({ ...base(), events: [lfH(at, "land", { notify: "prAwaitingMerge" })] }, NOW);
    const merge = laneOf(tl, "merge");
    expect(merge.count).toBe(1);
    expect(merge.segments[0]).toMatchObject({ end: at, status: "awaiting", approx: true });
    expect(merge.segments[0].start).toBeUndefined();
  });

  it("gate 阶段 policy 的 leftForHuman：认领时间窗内的门槛段标 awaiting（不是 failed）", () => {
    // 门槛段 [T(10), T(10, 40)]（文件名本地时间，用 UTC 时刻构造 Date）；policy 的 leftForHuman 落在窗内
    // （±90s 认领窗同门槛失败）。policy 的 leftForHuman 可能出现在 gate 阶段，所以 gate 循环也要认 awaiting。
    // / A gate segment [T(10), T(10, 40)] (local-time file name, built from the UTC moment); the policy
    // leftForHuman lands inside the window (±90s claim slack, same as gate failures). A policy leftForHuman can
    // appear in the gate phase, so the gate loop must mark awaiting too.
    const start = new Date(T(10)), end = T(10, 40);
    const tl = timelineFor({
      ...base(),
      logs: [{ name: `gate-7-${localStamp(start)}.log`, mtimeMs: end }],
      events: [lfH(T(10, 30), "gate", { class: "policy" })],
    }, NOW);
    const gate = laneOf(tl, "gate");
    expect(gate.count).toBe(1);
    expect(gate.segments[0]).toMatchObject({ start: T(10), end, status: "awaiting" });
    expect(gate.segments[0].approx).toBeUndefined();
  });

  it("rebase 阶段 code 的 leftForHuman：照旧是 failed 点段（真实失败不中性化）", () => {
    const at = T(10);
    const tl = timelineFor({ ...base(), events: [lfH(at, "rebase")] }, NOW);
    const gate = laneOf(tl, "gate");
    expect(gate.count).toBe(1);
    expect(gate.segments[0]).toMatchObject({ end: at, status: "failed", approx: true });
  });

  it("同一段先 failed 后 awaiting：仍是 failed（awaiting 不降级失败）", () => {
    const start = new Date(T(10));
    const end = T(10, 40);
    const logs = [{ name: `gate-7-${localStamp(start)}.log`, mtimeMs: end }];
    // 门槛失败先认领（T(10, 20) 在窗内），policy leftForHuman 后认领（T(10, 30) 也在窗内）。
    // / The gate failure claims first (T(10, 20) inside the window), the policy leftForHuman claims after
    // (T(10, 30) also inside).
    const after = timelineFor({
      ...base(),
      logs,
      events: [fail(T(10, 20), "gate", { durationMs: 600_000 }), lfH(T(10, 30), "gate", { class: "policy" })],
    }, NOW);
    expect(laneOf(after, "gate").segments[0]).toMatchObject({ status: "failed" });
    // 反过来：awaiting 先标，后面来的真实失败照旧覆盖成 failed。 / Reversed: awaiting marks first, a later
    // real failure still overrides it to failed.
    const before = timelineFor({
      ...base(),
      logs,
      events: [lfH(T(10, 20), "gate", { class: "policy" }), fail(T(10, 30), "gate", { durationMs: 600_000 })],
    }, NOW);
    expect(laneOf(before, "gate").segments[0]).toMatchObject({ status: "failed" });
  });

  it("land 的 awaiting 点段不当起点链 anchor：后面会话段的起点链到上一段会话终点", () => {
    const t0 = T(8), t1 = T(9), awaitingAt = T(9, 30), t3 = T(10);
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(t0), phase: "implement", pr: false }],
      usage: [
        { at: iso(t1), phase: "implement", run: "implement-7-1" },
        { at: iso(t3), phase: "implement", run: "implement-7-2" },
      ],
      events: [lfH(awaitingAt, "land")],
    }, NOW);
    const impl = laneOf(tl, "implement");
    expect(impl.count).toBe(2);
    // 第 2 段起点链到第 1 段终点 t1，而不是 awaiting 点段的 at（失败点不当 anchor，awaiting 点段同规矩）。
    // / The second segment chains to the first's end t1, never the awaiting point's at (failure points don't
    // anchor; an awaiting point follows the same rule).
    expect(impl.segments.find((s) => s.attempt === 2)).toMatchObject({ start: t1, end: t3, status: "done" });
  });
});

describe("readTimelineInput", () => {
  /** 造 .sandcastle/logs 夹具：usage / events / merges 各两议题，日志四类。 / Builds a .sandcastle/logs fixture: usage / events / merges for two issues, four log kinds. */
  const writeFixture = (root: string): void => {
    const dir = join(root, ".sandcastle/logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "usage.jsonl"), [
      JSON.stringify({ at: iso(T(8, 30)), issue: "42", phase: "implement", run: "implement-42-1" }),
      "{broken",
      JSON.stringify({ at: iso(T(9)), issue: "43", phase: "implement", run: "implement-43-1" }),
      JSON.stringify({ at: iso(T(8, 30)), issue: "42", phase: "implement" }),
      JSON.stringify({ at: iso(T(9, 10)), issue: "42", phase: "implement", run: "implement-42-2" }),
      "",
    ].join("\n"));
    writeFileSync(join(dir, "events.jsonl"), [
      JSON.stringify(fail(T(9, 40), "implement", { issue: "42" })),
      JSON.stringify({ at: iso(T(9, 50)), issue: "43", phase: "gate", class: "code", reason: "别的议题" }),
      "{broken",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "merges.jsonl"), [
      JSON.stringify({ issue: "42", pr: "12", at: iso(T(11)) }),
      JSON.stringify({ issue: "43", pr: "13", at: iso(T(11, 5)) }),
      "",
    ].join("\n"));
    writeFileSync(join(dir, "gate-42-20260115-120000.log"), "gate\n");
    writeFileSync(join(dir, "gate-42-20260115-120000-2.log"), "gate\n");
    writeFileSync(join(dir, "sandcastle-issue-42-implement-42-1.log"), "run\n");
    writeFileSync(join(dir, "sandcastle-prep-base-prep-42.log"), "prep\n");
    writeFileSync(join(dir, "sandcastle-issue-43-implement-43-1.log"), "run\n");
    writeFileSync(join(dir, "gate-420-20260115-130000.log"), "别的议题\n");
    writeFileSync(join(dir, "limits.json"), "{}");
  };

  it("只收本议题的行和日志，坏行、缺字段行、别的议题号不混入（#1030 验收标准 2 的数据面）", () => {
    const root = tempDir();
    writeFixture(root);
    saveDeliveryState(root, {
      repo: root, issue: "42", delivery: delId(T(8), "42"), attempt: 1, attempts: 1,
      phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
      pr: { id: "12", state: "OPEN" },
    });
    const input = readTimelineInput(root, "42");
    expect(input.usage).toEqual([
      { at: iso(T(8, 30)), phase: "implement", run: "implement-42-1" },
      { at: iso(T(9, 10)), phase: "implement", run: "implement-42-2" },
    ]);
    expect(input.events.map((e) => e.phase)).toEqual(["implement"]);
    expect(input.merges).toEqual([{ issue: "42", pr: "12", at: iso(T(11)) }]);
    expect(input.deliveries).toEqual([{ delivery: delId(T(8), "42"), phase: "gate", pr: true }]);
    // 420 的门槛日志不能被 42 误中。 / 420's gate log must never match 42.
    expect(input.logs.map((l) => l.name).sort()).toEqual([
      "gate-42-20260115-120000-2.log",
      "gate-42-20260115-120000.log",
      "sandcastle-issue-42-implement-42-1.log",
      "sandcastle-prep-base-prep-42.log",
    ]);
    for (const l of input.logs) expect(typeof l.mtimeMs).toBe("number");
  });

  it("日志名剥控制字符与双向控制符：会话日志名里的 U+202E 被剥掉（sanitizeText → redact → clipText）", () => {
    const root = tempDir();
    const dir = join(root, ".sandcastle/logs");
    mkdirSync(dir, { recursive: true });
    // 只有会话日志名（sandcastle-issue-<n>-.+\.log）能带任意字符，gate / prep 名的正则不允许。
    // Only session log names (sandcastle-issue-<n>-.+\.log) can carry arbitrary characters; the gate / prep
    // regexes don't allow them.
    writeFileSync(join(dir, "sandcastle-issue-42-a‮b.log"), "run\n");
    const input = readTimelineInput(root, "42");
    expect(input.logs.map((l) => l.name)).toEqual(["sandcastle-issue-42-ab.log"]);
  });

  it("run 日志内容抽 Run started：只认整行锚定的头，行内伪造与坏 ISO 丢掉、乱序整组不给（#1149）", () => {
    const root = tempDir();
    const dir = join(root, ".sandcastle/logs");
    mkdirSync(dir, { recursive: true });
    // 会话日志是 agent 输出、可伪造行：只认整行 `--- Run started: <ISO> ---`（行内伪造的不认），坏 ISO 的
    // 丢掉；剩下的两行严格递增且早于 mtime，整组保留。 / Session logs are agent output and forgeable: only a
    // whole-line `--- Run started: <ISO> ---` counts (an inline fake never matches), a bad ISO drops; the two
    // survivors are strictly increasing and older than the mtime, so the group survives.
    writeFileSync(join(dir, "sandcastle-issue-42-implement-42-1.log"), [
      "--- Run started: 2026-01-15T14:27:23Z ---",
      "（agent 输出……）",
      "xx --- Run started: 2026-01-15T14:30:00Z ---",
      "--- Run started: not-an-iso ---",
      "--- Run started: 2026-01-15T14:47:37Z ---",
      "",
    ].join("\n"));
    // 乱序组：整组不给，退回起点链。 / An out-of-order group: withheld whole, falling back to the start chain.
    writeFileSync(join(dir, "sandcastle-issue-42-implement-42-2.log"), [
      "--- Run started: 2026-01-15T15:00:00Z ---",
      "--- Run started: 2026-01-15T14:50:00Z ---",
      "",
    ].join("\n"));
    // 门槛日志不读内容。 / Gate logs never get their content read.
    writeFileSync(join(dir, "gate-42-20260115-120000.log"), "--- Run started: 2026-01-15T14:27:23Z ---\n");
    const input = readTimelineInput(root, "42");
    const byName = new Map(input.logs.map((l) => [l.name, l]));
    expect(byName.get("sandcastle-issue-42-implement-42-1.log")?.runStarts).toEqual([T(14, 27, 23), T(14, 47, 37)]);
    expect(byName.get("sandcastle-issue-42-implement-42-2.log")?.runStarts).toBeUndefined();
    expect(byName.get("gate-42-20260115-120000.log")?.runStarts).toBeUndefined();
  });

  it("Run started 头不带 Z 一律不认（Date.parse 会按宿主时区解析），组里只剩带 Z 的，全不带退回起点链（评审 2）", () => {
    const root = tempDir();
    const dir = join(root, ".sandcastle/logs");
    mkdirSync(dir, { recursive: true });
    // 头必须是 UTC ISO（…Z 结尾，toISOString 的形状）：不带 Z 或带时区偏移的整行不认——没有时区的串
    // Date.parse 会按宿主时区解析，开工时刻就漂了。 / A header must be a UTC ISO (ending in Z, toISOString's
    // shape): a line without Z, or with a zone offset, never counts — Date.parse would read a zone-less string
    // in the host's zone and drift the start moment.
    writeFileSync(join(dir, "sandcastle-issue-42-implement-42-1.log"), [
      "--- Run started: 2026-01-15T14:27:23 ---",
      "--- Run started: 2026-01-15T14:47:37 +00:00 ---",
      "",
    ].join("\n"));
    // 夹着不带 Z 的头时只留带 Z 的那行，其余照旧整组校验。 / A mixed log keeps only the Z line; the rest of
    // the group validation carries on as usual.
    writeFileSync(join(dir, "sandcastle-issue-42-implement-42-2.log"), [
      "--- Run started: 2026-01-15T14:27:23 ---",
      "--- Run started: 2026-01-15T14:47:37Z ---",
      "",
    ].join("\n"));
    const input = readTimelineInput(root, "42");
    const byName = new Map(input.logs.map((l) => [l.name, l]));
    expect(byName.get("sandcastle-issue-42-implement-42-1.log")?.runStarts).toBeUndefined();
    expect(byName.get("sandcastle-issue-42-implement-42-2.log")?.runStarts).toEqual([T(14, 47, 37)]);
  });

  it("缺盘、议题号不合规都回全空，不抛错", () => {
    const empty = { deliveries: [], events: [], usage: [], merges: [], logs: [] };
    expect(readTimelineInput(tempDir(), "42")).toEqual(empty);
    const root = tempDir();
    writeFixture(root);
    expect(readTimelineInput(root, "../etc")).toEqual(empty);
    expect(readTimelineInput(root, "abc")).toEqual(empty);
  });

  it("maxBytes 注入：events 与 usage 超限时读末尾的整行、早行随截断丢掉，不当作没有（#1046）", () => {
    const root = tempDir();
    const dir = join(root, ".sandcastle/logs");
    mkdirSync(dir, { recursive: true });
    // 垫行把文件顶过注入的上限；上限从「倒数第二行」中间开始读：那行只剩半行、丢掉，只留末行——
    // 旧实现超限直接回空，整读则会把早行也带回来，两种错法这条都红。
    // / A filler pushes each file past the injected cap; the cap starts mid-way through the second-to-last
    // line: its half drops and only the last line stays — the old code gave nothing once over the cap, and a
    // whole read would bring the early rows back, so this goes red on either mistake.
    const filler = `{"filler":"${"x".repeat(200)}"}`;
    const row1 = JSON.stringify({ at: iso(T(8, 30)), issue: "42", phase: "implement", run: "implement-42-1" });
    const row2 = JSON.stringify({ at: iso(T(9, 10)), issue: "42", phase: "implement", run: "implement-42-2" });
    writeFileSync(join(dir, "usage.jsonl"), [filler, row1, row2, ""].join("\n"));
    const evOld = fail(T(8, 50), "review", { issue: "42" });
    const evKeep = fail(T(9, 40), "implement", { issue: "42" });
    writeFileSync(join(dir, "events.jsonl"), [filler, JSON.stringify(evOld), JSON.stringify(evKeep), ""].join("\n"));
    // usage 的上限：从 row1 中间读起。 / The usage cap: start reading from inside row1.
    const usageCap = Math.floor(row1.length / 2) + row2.length + 2;
    expect(readTimelineInput(root, "42", (s) => s, usageCap).usage).toEqual([
      { at: iso(T(9, 10)), phase: "implement", run: "implement-42-2" },
    ]);
    // events 的上限：从 evOld 中间读起。 / The events cap: start reading from inside evOld.
    const evCap = Math.floor(JSON.stringify(evOld).length / 2) + JSON.stringify(evKeep).length + 2;
    expect(readTimelineInput(root, "42", (s) => s, evCap).events).toEqual([evKeep]);
    // 缺省上限（8MB）不注入时行为不变。 / The default cap (8MB) keeps today's behavior when not injected.
    const full = readTimelineInput(root, "42");
    expect(full.usage).toHaveLength(2);
    expect(full.events).toHaveLength(2);
  });
});
