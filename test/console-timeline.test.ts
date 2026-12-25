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
/** 本地时间文件名戳：yyyymmdd-HHMMSS（gate 日志名同形），不依赖机时区。 / A local-time file-name stamp: yyyymmdd-HHMMSS (the gate log name's shape), independent of the machine's zone. */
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

  it("进行中段：PR 验收没合并、交付还在 → 从开 PR 到 now；合并后 → 到 merges.jsonl 的 at；结束没合并不画", () => {
    const t0 = T(8);
    // 文件名本地时间 + 4 分钟当 mtime：起点永远早于终点，不依赖机时区。 / The file name's local time plus four minutes as mtime: the start always precedes the end, regardless of the machine's zone.
    const local = new Date(2026, 0, 15, 11, 0, 0);
    const gateName = `gate-7-${localStamp(local)}.log`;
    const gateEnd = local.getTime() + 240_000;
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
    const local = new Date(2026, 0, 15, 16, 5, 0);
    const name = `gate-7-${localStamp(local)}.log`;
    const end = local.getTime() + 240_000;
    const tl = timelineFor({
      ...base(),
      deliveries: [{ delivery: delId(T(8)), phase: "implement", pr: false }],
      logs: [{ name, mtimeMs: end }],
      events: [fail(end + 5_000, "gate")],
    }, NOW);
    const gate = laneOf(tl, "gate");
    expect(gate.count).toBe(1);
    expect(gate.segments[0]).toMatchObject({ start: local.getTime(), end, status: "failed", log: name });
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
      events: [fail(T(8, 45), "implement", { class: "transient" })],
    }, NOW);
    for (const s of laneOf(tl, "implement").segments) expect(s.approx).toBe(true);
    for (const s of laneOf(tl, "review").segments) expect(s.approx).toBe(true);
    // 审查段起点链到「这段终点之前最近一段的终点」——失败点段也是段，所以取失败事件的 at 而不是
    // 实现会话的终点。 / The review segment's start chains to "the nearest segment end before its own" — a
    // failure point is a segment too, so the failure event's at wins over the implement session's end.
    expect(laneOf(tl, "review").segments[0].start).toBe(T(8, 45));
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

  it("缺盘、议题号不合规都回全空，不抛错", () => {
    const empty = { deliveries: [], events: [], usage: [], merges: [], logs: [] };
    expect(readTimelineInput(tempDir(), "42")).toEqual(empty);
    const root = tempDir();
    writeFixture(root);
    expect(readTimelineInput(root, "../etc")).toEqual(empty);
    expect(readTimelineInput(root, "abc")).toEqual(empty);
  });
});
