// 时间线、依赖图、趋势三块可视化的场景走通 e2e（#1035，#973 的 Scenario）：进程内起控制台，夹具用
// test/console-demo.ts 共用的 writeTimelineFiles（#953 两次交付、两个门槛日志、一条 gate 失败事件、会话日志）
// 与 demoDepsPanel（父子 + 跨层 + 环，verify 截图同款数据），把「议题详情时间线 → 点色块看日志尾部 →
// 依赖图按父议题筛选 → 趋势 90 天」串成四个用例，锁「页面结构 + 接口串联」：时间线七条泳道、门槛重试两段
// （新的在前、第 1 次标 failed）、实现 / 审查重试叠放；日志尾部假秘密显示 ***、越界名 404；SSE 首帧 deps 有
// 跨层 badge、按父议题的子图节点更少；趋势 days=90 全量点、四卡、失败原因 gate 有数。每条读接口都先 token 换
// cookie；SSE 只读首帧读完 cancel（间隔 2 秒，不在同一连接上等第二帧）。深色对比度不在进程内测：截图按议题
// Browser check 由人 / verify 会话实测（DevTools 取色 + WCAG 公式）。
// The scenario e2e for the timeline, deps graph and trends views (#1035, #973's Scenario): the console starts
// in-process with the fixtures shared with test/console-demo.ts — writeTimelineFiles (two deliveries of #953, two
// gate logs, one gate failure event, the session logs) and demoDepsPanel (parent-child + cross-layer + cycle, the
// same data the verify screenshots see) — chaining "issue timeline → click a segment for the log tail → filter the
// deps graph by parent → trends at 90 days" into four cases that lock the page structure and the API chaining: the
// timeline's seven lanes, the gate's two stacked retries (newest first, the first one failed), the implement /
// review retries stacked; the log tail shows *** for the fake secret and 404 for a traversal name; the SSE first
// frame's deps carries a cross-layer badge and the parent view has fewer nodes; trends at days=90 answers the full
// points, five cards and a non-zero gate cause. Every read route first trades the token for a cookie; SSE reads the
// first frame only and cancels (the interval is 2 seconds — never wait for a second frame on the same connection).
// Dark contrast is not measured in-process: the screenshots are checked by hand / the verify session per the issue's
// Browser check (DevTools color pick + the WCAG formula).
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DepsState } from "../src/console/deps-panel.ts";
import { startConsole } from "../src/console/server.ts";
import { LANES } from "../src/console/timeline.ts";
import type { ConsoleSnapshot } from "../src/console/snapshot.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";
import { DEMO_WEBHOOK_URL, ISSUE, demoDepsPanel, writeTimelineFiles, writeTrendFiles } from "./console-demo.ts";

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-viz-e2e-"));
  dirs.push(d);
  return d;
};
beforeEach(() => {
  setTermLanguage("zh", {});
});
afterEach(async () => {
  setTermLanguage("zh", {});
  resetSecretsForTest();
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 起一个随机端口的服务（deps 面板手动传，ui() 不参与），自动登记收尾。 / Starts a server on a random port (the deps panel passed by hand — ui() stays out of it), registered for teardown. */
const started = async (o: { root: string; deps?: { state(): DepsState; close(): void } }) => {
  const c = await startConsole({ ...o, port: 0 });
  servers.push(c);
  return c;
};

/** 带 token 访问一次，拿 Set-Cookie 的名值对（后续请求凭它放行）。 / One visit with the token, taking the Set-Cookie pair (later requests ride on it). */
const cookieFor = async (c: { port: number; url: string }): Promise<string> => {
  const token = new URL(c.url).searchParams.get("token")!;
  const auth = await fetch(`http://127.0.0.1:${c.port}/?token=${token}`, { redirect: "manual" });
  return (auth.headers.get("set-cookie") ?? "").split(";")[0];
};

/** node:http 的请求（Host 头必须是本机端口，DNS rebinding 防线在门内）。 / A request through node:http (the Host header must name this local port — the DNS-rebinding guard inside). */
const rawApi = (port: number, path: string, o: { cookie?: string } = {}): Promise<{ status: number | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}` };
    if (o.cookie !== undefined) headers.cookie = o.cookie;
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end();
  });

type Snap = ConsoleSnapshot & { deps?: DepsState };

/** 新开一条 /events 读首帧快照（SSE 间隔是常量，不能在同一连接上等第二帧），读完 cancel。 / Opens a NEW /events connection and reads the first frame's snapshot (the SSE interval is a constant — never wait for a second frame on the same connection), then cancels. */
const firstFrame = async (c: { port: number }, cookie: string): Promise<Snap> => {
  const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie } });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const { value } = await reader.read();
  void reader.cancel();
  const chunk = new TextDecoder().decode(value);
  expect(chunk).toMatch(/^data: /);
  return JSON.parse(chunk.slice("data: ".length)) as Snap;
};

describe("控制台可视化场景 e2e（#1035）", () => {
  it("时间线（验收标准 2）：GET /api/timeline/953 七条泳道按 LANES 顺序，gate 泳道两段、最新段 attempt 2、第 1 次标 failed，实现 / 审查泳道重试叠放；页面带时间线卡与日志区锚点", async () => {
    const root = tempDir();
    writeTimelineFiles(root);
    const c = await started({ root, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, `/api/timeline/${ISSUE}`, { cookie });
    expect(r.status).toBe(200);
    type Lane = { lane: string; segments: { attempt: number; status: string; log?: string; start?: number; end?: number }[]; totalMs: number; count: number };
    const tl = JSON.parse(r.body) as { lanes: Lane[] };
    expect(tl.lanes.map((l) => l.lane)).toEqual([...LANES]);
    // 门槛两段是重试叠放的主场景：最新在前（attempt 2 先），第 1 次的段被 gate 失败事件认领标 failed。
    // / The gate's two segments are the retry-stacking showcase: newest first (attempt 2 leads), the first one
    // claimed by the gate failure event and marked failed.
    const gate = tl.lanes.find((l) => l.lane === "gate");
    expect(gate?.count).toBe(2);
    expect(gate?.segments[0]?.attempt).toBe(2);
    expect(gate?.segments[0]?.log).toMatch(/^gate-953-[0-9]{8}-[0-9]{6}\.log$/);
    expect(gate?.segments[1]?.attempt).toBe(1);
    expect(gate?.segments[1]?.status).toBe("failed");
    // 时长要真：门槛段终点取日志 mtime，夹具摆的是开工后 3h40m / 6h30m（各 40 / 30 分钟）；mtime 摆错（如毫秒当秒
    // 传给 utimesSync，落到几百年后）时时长会是百万小时。 / Durations must be real: a gate segment ends at the log's
    // mtime, staged 40 / 30 minutes after each start; a mis-staged mtime (ms passed to utimesSync as seconds, landing
    // centuries ahead) shows up as millions of hours.
    const dur = (s?: { start?: number; end?: number }): number => (s?.end ?? NaN) - (s?.start ?? NaN);
    // 起点读自文件名（秒精度），容差 2 秒。 / The start comes from the file name (second precision) — 2s tolerance.
    expect(Math.abs(dur(gate?.segments[0]) - 30 * 60_000)).toBeLessThan(2_000);
    expect(Math.abs(dur(gate?.segments[1]) - 40 * 60_000)).toBeLessThan(2_000);
    expect(Math.abs((gate?.totalMs ?? NaN) - 70 * 60_000)).toBeLessThan(4_000);
    for (const l of tl.lanes) for (const s of l.segments) if (s.end !== undefined) expect(s.end, l.lane).toBeLessThanOrEqual(Date.now() + 7 * 3_600_000);
    // 会话泳道的重试叠放：两次尝试各一段，最新在前。 / Session lanes stack retries too: one segment per attempt, newest first.
    for (const lane of ["implement", "review"]) {
      const l = tl.lanes.find((x) => x.lane === lane);
      expect(l?.count, lane).toBe(2);
      expect(l?.segments.map((s) => s.attempt), lane).toEqual([2, 1]);
    }
    // 页面结构：议题时间线卡、图容器、数据表、日志区（点色块展开）。 / The page structure: the timeline card,
    // the figure host, the data table and the log area (expanded by clicking a segment).
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    for (const id of ["issue-tl-card", "tl-svg", "tl-table", "log-area", "log-pre"]) expect(page.body, id).toContain(`id="${id}"`);
  });

  it("日志（验收标准 2）：拿时间线 gate 段的 log 请求 /api/log/953 回尾部行，演示假秘密行显示 *** 不见原文；../x.log 回 404", async () => {
    const root = tempDir();
    writeTimelineFiles(root);
    // 假秘密就是演示 .env 里的 webhook URL：e2e 用 registerSecret 登记同一值，演示进程走 knownNotifySecrets 认得它。
    // / The fake secret is the demo .env's webhook URL: the e2e registers the same value via registerSecret, while
    // the demo process recognizes it through knownNotifySecrets.
    registerSecret(DEMO_WEBHOOK_URL);
    const c = await started({ root, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    // 接口串联：log 名不手填，从时间线 gate 最新段的 log 字段拿（页面点色块走的同一个字段）。
    // / The chaining: the log name is never hand-written — it comes from the gate's newest segment's log field (the
    // same field the page's click uses).
    const r0 = await rawApi(c.port, `/api/timeline/${ISSUE}`, { cookie });
    expect(r0.status).toBe(200);
    const gate = (JSON.parse(r0.body) as { lanes: { lane: string; segments: { log?: string }[] }[] }).lanes.find((l) => l.lane === "gate");
    const file = gate?.segments[0]?.log;
    expect(file).toBeDefined();
    const r = await rawApi(c.port, `/api/log/${ISSUE}?file=${encodeURIComponent(file!)}`, { cookie });
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { lines: string[]; pruned: boolean };
    expect(out.pruned).toBe(false);
    const text = out.lines.join("\n");
    expect(text).toContain("***");
    expect(text).not.toContain(DEMO_WEBHOOK_URL);
    expect(r.body).not.toContain(DEMO_WEBHOOK_URL);
    // 越界名与「不在列表」同一个 404。 / A traversal name shares the same 404 as "absent from the listing".
    expect((await rawApi(c.port, `/api/log/${ISSUE}?file=${encodeURIComponent("../x.log")}`, { cookie })).status).toBe(404);
  });

  it("依赖图（验收标准 2）：SSE 首帧 deps.views[0] 有跨层 badge 节点、按父议题 1100 的 view 节点更少；页面带下拉与表格骨架", async () => {
    const c = await started({ root: tempDir(), deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const whole = snap.deps?.views[0]?.layout;
    // 1103 的父议题 1100 隔两层 → badge；整图 8 个节点（#1184 之二起含在跑的 258，#1302 起含等审的 959）。 / 1103's parent 1100 sits two layers up → badge; 8 nodes on the whole graph (the running 258 included since #1184's part two, the awaiting-review 959 since #1302).
    expect(whole?.nodes.some((n) => n.badge !== undefined)).toBe(true);
    expect(whole?.parents).toEqual([1100]);
    const sub = snap.deps?.views.find((v) => v.parent !== null);
    expect(sub?.parent).toBe(1100);
    expect(sub!.layout.nodes.length).toBeLessThan(whole!.nodes.length);
    // 页面结构：依赖图路由、按父议题下拉、表格 details。 / The page structure: the deps route, the parent dropdown, the table details.
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    for (const id of ["route-deps", "deps-filter", "deps-table"]) expect(page.body, id).toContain(`id="${id}"`);
  });

  it("趋势（验收标准 2）：GET /api/trends?days=90 回 days=90、五张卡按序、daily 90 个点、failures 的 gate 合计 ≥ 1；页面带五个 tr-card 与两图两表", async () => {
    const root = tempDir();
    writeTrendFiles(root);
    const c = await started({ root, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/trends?days=90", { cookie });
    expect(r.status).toBe(200);
    const t = JSON.parse(r.body) as { days: number; cards: { key: string }[]; daily: unknown[]; failures: Record<string, number>[] };
    expect(t.days).toBe(90);
    expect(t.cards.map((x) => x.key)).toEqual(["merged", "cycle", "firstPass", "interventions", "revert"]);
    expect(t.daily).toHaveLength(90);
    expect(t.failures.reduce((n, w) => n + (w.gate ?? 0), 0)).toBeGreaterThanOrEqual(1);
    // 页面结构：趋势路由、五张指标卡、90 天分段钮、两张图与两张展开表。 / The page structure: the trends route,
    // the five metric cards, the 90-day segment button, the two figures and the two expandable tables.
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    for (const id of ["route-trends", "tr-card-merged", "tr-card-cycle", "tr-card-firstPass", "tr-card-interventions", "tr-card-revert", "tr-d90", "tr-daily-chart", "tr-fail-chart", "tr-daily-table", "tr-fail-table"]) expect(page.body, id).toContain(`id="${id}"`);
  });
});
