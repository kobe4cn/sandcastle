/**
 * 趋势页出图测量（#1034 验收标准 2，服务端侧）：进程内起控制台服务，夹具造 90 天数据——约 5000 行
 * events、1000 行 merges、1000 份交付历史（100 个议题 × 各 10 次），GET /api/trends?days=90 的响应
 * 时间断言 < 1000ms、daily 恰 90 个点、四张卡齐全。这是「90 天 1 秒内出图」的服务端半边测量；页面
 * 侧的同一测量在 src/console/page.ts（fetch 前后 performance.now()，耗时写 data-render-ms），两种
 * 测量方式与实测值写进 .pr-notes/验收说明.md。
 * The trends page's draw-time measurement (#1034 acceptance 2, the server side): an in-process console
 * server over fixtures holding 90 days of data — about 5000 event rows, 1000 merge rows and 1000 delivery
 * histories (100 issues × 10 each) — and GET /api/trends?days=90 must answer within 1000ms with exactly 90
 * daily points and all four cards. This is the server-side half of "90 days drawn within 1s"; the page-side
 * twin lives in src/console/page.ts (performance.now() around the fetch, the elapsed time in
 * data-render-ms), and both measurements plus their measured values go into .pr-notes/验收说明.md.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startConsole } from "../src/console/server.ts";

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-trends-perf-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const DAY_MS = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
/** 交付 ID：尾部 14 位 UTC yyyymmddHHMMss（newDeliveryId 同形）。 / A delivery id: trailing 14-digit UTC yyyymmddHHMMss (newDeliveryId's shape). */
const delId = (issue: string, ms: number): string =>
  `${issue}-${new Date(ms).toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}`;

/** 90 天夹具：100 个议题，每个 10 次合并（merges.jsonl）+ 10 份交付历史（deliveries/<issue>/）+ 50 行
 * 失败事件（events.jsonl，多数挂门槛并带交付号），合计 1000 合并、1000 交付、5000 事件。nowMs 是
 * 基准时刻，默认取当下。 / The 90-day fixtures: 100 issues, each with 10 merges (merges.jsonl) + 10 delivery
 * histories (deliveries/<issue>/) + 50 failure rows (events.jsonl, most gate-phase with a delivery id), 1000
 * merges, 1000 deliveries and 5000 events in total. nowMs is the base moment, defaulting to now. */
const seed90Days = (root: string, nowMs: number = Date.now()): void => {
  const logDir = join(root, ".sandcastle", "logs");
  const delDir = join(logDir, "deliveries");
  mkdirSync(delDir, { recursive: true });
  // 基准钉在本地当天 12:00（#1141）：最早一次合并在 89 天前的 12:00，它的失败事件最多再早 70 分钟，
  // 仍落在同一天；直接用 Date.now() 时本地 0 点到 1 点之间跑，最早一天的事件会跨到 90 天窗口之前的
  // 那一天被截掉（5000 变 4600）。 / Anchor the base at local noon of the current day (#1141): the earliest
  // merge sits at noon 89 days back and its failure events run at most 70 minutes earlier, still the same day;
  // with a raw Date.now() a run between local 00:00 and 01:00 pushes the earliest day's events onto the day
  // before the 90-day window starts and 400 of them get cut (5000 → 4600).
  const base = new Date(nowMs);
  base.setHours(12, 0, 0, 0);
  const now = base.getTime();
  const merges: string[] = [];
  const events: string[] = [];
  for (let i = 0; i < 100; i++) {
    const issue = String(1000 + i);
    const issueDir = join(delDir, issue);
    mkdirSync(issueDir, { recursive: true });
    for (let k = 0; k < 10; k++) {
      // 每次合并从 90 天前起每 8 天一次，摊满整窗；交付在合并前 1 小时开工。 / One merge every 8 days from
      // 90 days back, covering the whole window; its delivery starts an hour before the merge.
      const at = now - (89 - k * 8) * DAY_MS;
      const delivery = delId(issue, at - 3_600_000);
      merges.push(JSON.stringify({ issue, pr: String(2000 + i * 10 + k), at: iso(at) }));
      writeFileSync(
        join(issueDir, `${delivery}-1.json`),
        JSON.stringify({
          repo: "example/demo", issue, delivery, attempt: 1, attempts: 2, phase: "merge", phaseResult: "ok",
          baseSha: "b".repeat(40), headSha: "a".repeat(40),
        }),
      );
      // 5 行事件一次合并：4 行门槛失败（第 5 行带 stuck 通知），1 行审查失败。 / Five event rows per merge:
      // four gate failures (the last carrying a stuck notification), one review failure.
      for (let f = 0; f < 5; f++) {
        const fat = at - (30 + f * 10) * 60_000;
        events.push(JSON.stringify({
          at: iso(fat), issue, phase: f === 4 ? "review" : "gate", class: "code", reason: "测试失败",
          delivery, ...(f === 3 ? { notify: "stuck" } : {}),
        }));
      }
    }
  }
  writeFileSync(join(logDir, "merges.jsonl"), merges.join("\n") + "\n");
  writeFileSync(join(logDir, "events.jsonl"), events.join("\n") + "\n");
};

/** 带 token 访问一次，拿 Set-Cookie 的名值对（后续请求凭它放行）。 / One visit with the token, taking the Set-Cookie pair (later requests ride on it). */
const cookieFor = async (c: { port: number; url: string }): Promise<string> => {
  const token = new URL(c.url).searchParams.get("token")!;
  const auth = await fetch(`http://127.0.0.1:${c.port}/?token=${token}`, { redirect: "manual" });
  return (auth.headers.get("set-cookie") ?? "").split(";")[0];
};

describe("趋势页出图测量（#1034 验收标准 2）", () => {
  it("90 天数据（5000 events、1000 merges、1000 交付历史）GET /api/trends?days=90 一秒内出全量", async () => {
    const root = tempDir();
    seed90Days(root);
    const c = await startConsole({ root, port: 0 });
    servers.push(c);
    const cookie = await cookieFor(c);
    const t0 = performance.now();
    const res = await fetch(`http://127.0.0.1:${c.port}/api/trends?days=90`, { headers: { cookie } });
    const body = await res.text();
    const elapsed = performance.now() - t0;
    expect(res.status).toBe(200);
    const data = JSON.parse(body) as { days: number; cards: unknown[]; daily: { date: string; merged: number; failures: number }[]; failures: unknown[] };
    // 响应得是全量 90 天：恰 90 个每日点、四张卡、至少一做的合并数——不是兜底空串。 / The response must be
    // the full 90 days: exactly 90 daily points, four cards, at least one counted merge — not the fallback
    // empty snapshot.
    expect(data.days).toBe(90);
    expect(data.daily).toHaveLength(90);
    expect(data.cards).toHaveLength(4);
    expect(data.daily.reduce((n, d) => n + d.merged, 0)).toBe(1000);
    expect(data.daily.reduce((n, d) => n + d.failures, 0)).toBe(5000);
    // 验收线：1 秒内。 / The acceptance line: within one second.
    expect(elapsed).toBeLessThan(1000);
  });

  // #1141：本地 0 点到 1 点之间跑时，夹具最早一天的失败事件（比合并早 30～70 分钟）会跨到 90 天窗口
  // 之前的那一天被截掉（5000 变 4600）。只 fake Date 把系统时间钉在本地 00:30 复现这个场景，
  // performance.now() 不受影响。 / #1141: between local 00:00 and 01:00 the fixture's earliest day's failure
  // events (30–70 minutes before their merge) spill onto the day before the 90-day window starts and get cut
  // (5000 → 4600). Only Date is faked to pin the system time at local 00:30 to reproduce that; performance.now()
  // is untouched.
  it("系统时间在本地 00:30 时 failures 合计仍是 5000", async () => {
    const t = new Date();
    t.setHours(0, 30, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t);
    try {
      const root = tempDir();
      seed90Days(root, t.getTime());
      const c = await startConsole({ root, port: 0, now: () => t.getTime() });
      servers.push(c);
      const cookie = await cookieFor(c);
      const res = await fetch(`http://127.0.0.1:${c.port}/api/trends?days=90`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const data = JSON.parse(await res.text()) as { days: number; cards: unknown[]; daily: { merged: number; failures: number }[] };
      // 断言与上一用例同口径：恰 90 个每日点、四张卡、1000 合并、5000 失败——一天都不许被窗口截掉。
      // / Same counts as the case above: exactly 90 daily points, four cards, 1000 merges and 5000 failures —
      // not a single day cut off by the window.
      expect(data.days).toBe(90);
      expect(data.daily).toHaveLength(90);
      expect(data.cards).toHaveLength(4);
      expect(data.daily.reduce((n, d) => n + d.merged, 0)).toBe(1000);
      expect(data.daily.reduce((n, d) => n + d.failures, 0)).toBe(5000);
    } finally {
      vi.useRealTimers();
    }
  });
});
