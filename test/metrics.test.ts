// 指标文件导出（#395，#374 子议题 2）的测试：collectMetrics 从本地文件算字段（缺文件、坏行按「没有」）、
// writeMetrics 原子写 metrics.json 并写同内容的 metrics.prom、appendMerge 追加 merges.jsonl、24 小时边界。
// Metrics-file export tests (#395, #374's sub-ticket 2): collectMetrics computes fields from local files (missing
// files and broken lines count as none), writeMetrics writes metrics.json atomically plus the same-content metrics.prom,
// appendMerge appends to merges.jsonl, and the 24-hour boundary.
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DELIVERIES_DIR, endedLocal, readDeliveryState, saveDeliveryState, type DeliveryState } from "../src/delivery-state.ts";
import { appendEvent, type FailureEvent } from "../src/events.ts";
import type { Lease, LeaseDeps } from "../src/lease.ts";
import { appendMerge, collectMetrics, MERGES_FILE, METRICS_JSON, METRICS_PROM, promText, readMetricsSnapshot, writeMetrics, type Metrics } from "../src/metrics.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-metrics-"));
  dirs.push(d);
  return d;
};

/** 注入的当前时刻（2026-12-01T12:00Z）；所有「24 小时内 / 外」都相对它算。 / The injected now (2026-12-01T12:00Z); every "within / outside 24 hours" is relative to it. */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const NOW_MS = NOW.getTime();
const DAY_MS = 86_400_000;
/** 往状态文件设 mtime（collectMetrics 用它当交付结束时刻）。 / Set a state file's mtime (collectMetrics reads it as the delivery's end time). */
const mtimeOf = (root: string, issue: string, at: Date): void => utimesSync(join(root, DELIVERIES_DIR, `${issue}.json`), at, at);

/** 一条用量记录（只写 daySpend 要用的字段，其余按 0 补齐）。 / One usage record (only the fields daySpend reads; the rest pad to 0). */
const usageLine = (at: string, over: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ at, issue: "395", phase: "implement", run: "r1", profile: "p", model: "m", sessions: 1, input: 100, cacheCreation: 200, cacheRead: 5000, output: 50, peak: 5300, ...over })}\n`;

/** 建一个有一张在跑、两张已结束（一张 24 小时内、一张更早）的交付状态、五条事件、一份 merges.jsonl 和一份 usage.jsonl 的 root。 / Build a root with one running and two ended delivery states (one within 24 hours, one older), five events, a merges.jsonl and a usage.jsonl. */
const seeded = (): string => {
  const root = tempDir();
  const base: DeliveryState = {
    repo: root,
    issue: "395",
    delivery: "395-20261130120000",
    attempt: 1,
    phase: "implement",
    phaseResult: "running",
    attempts: 1,
    baseSha: "b".repeat(40),
    headSha: "a".repeat(40),
  };
  saveDeliveryState(root, base);
  // 396：2026-11-30T06:00Z 开工，状态文件 mtime 设为 NOW 前 2 小时 → 24 小时内结束，耗时 (NOW-2h) - 开工 = 28h。
  // 396: started 2026-11-30T06:00Z, state mtime set to 2 hours before NOW → ended within 24 hours, duration (NOW-2h) - start = 28h.
  saveDeliveryState(root, { ...base, issue: "396", delivery: "396-20261130060000", phase: "ended", phaseResult: "ok" });
  mtimeOf(root, "396", new Date(NOW_MS - 2 * 3_600_000));
  // 397：mtime 在 25 小时前 → 不进 24 小时窗口，不进平均值。 / 397: mtime 25 hours ago → outside the 24-hour window, excluded from the average.
  saveDeliveryState(root, { ...base, issue: "397", delivery: "397-20261128060000", phase: "ended", phaseResult: "failed" });
  mtimeOf(root, "397", new Date(NOW_MS - 25 * 3_600_000));
  const events: FailureEvent[] = [
    { at: new Date(NOW_MS - 25 * 3_600_000).toISOString(), issue: "390", phase: "gate", class: "code", reason: "test or assertion failure" },
    { at: new Date(NOW_MS - DAY_MS).toISOString(), issue: "391", phase: "gate", class: "transient", reason: "transient error" },
    { at: new Date(NOW_MS - 3 * 3_600_000).toISOString(), issue: "392", phase: "land", class: "code", reason: "test or assertion failure", notify: "stuck" },
    { at: new Date(NOW_MS - 2 * 3_600_000).toISOString(), issue: "393", phase: "merge", class: "transient", reason: "transient error" },
    { at: new Date(NOW_MS - 3_600_000).toISOString(), issue: "394", phase: "gate", class: "code", reason: "test or assertion failure" },
    { at: new Date(NOW_MS - 25 * 3_600_000).toISOString(), issue: "389", phase: "land", class: "policy", reason: "policy blocking (runPolicy enforce)", notify: "stuck" },
  ];
  for (const ev of events) appendEvent(ev, root);
  writeFileSync(
    join(root, MERGES_FILE),
    `${JSON.stringify({ issue: "380", pr: "80", at: new Date(NOW_MS - 25 * 3_600_000).toISOString() })}\n` +
      `{ 坏的 JSON\n` +
      `${JSON.stringify({ issue: "390", pr: "88", at: new Date(NOW_MS - 3_600_000).toISOString() })}\n` +
      `${JSON.stringify({ issue: "381", pr: "81" })}\n`,
  );
  writeFileSync(
    join(root, ".sandcastle/logs/usage.jsonl"),
    usageLine(new Date(NOW_MS - 2 * DAY_MS).toISOString()) +
      `{ 坏的 JSON\n` +
      usageLine(NOW.toISOString(), { models: [{ model: "haiku", input: 10, cacheCreation: 0, cacheRead: 0, output: 5 }] }) +
      usageLine(NOW.toISOString()),
  );
  return root;
};

describe("collectMetrics", () => {
  it("从交付状态、events、merges、usage 算出各字段，queued 由 extra 带入（验收标准 1）", () => {
    const root = seeded();
    const m = collectMetrics(root, NOW, { queued: ["398", "399"] });
    expect(m).toEqual({
      at: NOW.toISOString(),
      running: [{ issue: "395", phase: "implement" }],
      queued: ["398", "399"],
      merged24h: 1,
      // 24 小时内的四条事件：两条 code、两条 transient（边界上那条算），notify 为 stuck 的只有 392 那条。
      // The four events within 24 hours: two code and two transient (the one on the boundary counts); only #392's notified stuck.
      stuck: 1,
      failuresByClass: { code: 2, transient: 2 },
      // 只有 396 进窗口：(NOW-2h) - 2026-11-30T06:00Z = 28 小时。 / Only 396 is in the window: (NOW-2h) - 2026-11-30T06:00Z = 28 hours.
      avgTicketMs: 28 * 3_600_000,
      tokensToday: 5350 + 15,
    });
  });

  it("extra.quota 透传进快照；extra 不带时字段缺省（#869）", () => {
    const root = seeded();
    const quota = [{ resource: "core", remaining: 4990, limit: 5000, reset: 1760000000 }];
    expect(collectMetrics(root, NOW, { queued: ["398"], quota }).quota).toEqual(quota);
    expect(collectMetrics(root, NOW, { queued: ["398"] }).quota).toBeUndefined();
  });

  it("extra 带 lease 时：owner 不是当前租约持有者的在跑交付不进 running、进 stale；owner 是持有者的照旧在跑；queued 去掉两边的议题号（#1160 验收标准）", () => {
    const root = tempDir();
    const base: DeliveryState = {
      repo: root,
      issue: "910",
      delivery: "910-20261130120000",
      attempt: 1,
      phase: "implement",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
    };
    // #910 的 owner 是上一任控制器的（旧 pid / 旧 procStart，租约已在别的进程名下）→ 遗留。
    // #910's owner belongs to the previous controller (old pid / old procStart, the lease now belongs to another
    // process) → stale.
    saveDeliveryState(root, { ...base, resource: { providerId: "podman", owner: "here:444:999", heartbeatAt: "2026-12-01T08:00:00.000Z" } });
    // #911 的 owner 就是当前租约的持有者（leaseOwner = here:333:111）→ 照旧算在跑。
    // #911's owner is the current lease's holder itself (leaseOwner = here:333:111) → still running as before.
    saveDeliveryState(root, { ...base, issue: "911", delivery: "911-20261130120000", resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-01T08:00:00.000Z" } });
    // 没有 resource 的老记录同样按遗留算（#1159 的口径：认不出持有者就当不是自己）。
    // Older records without a resource also count as stale (#1159's rule: an unrecognized holder is not us).
    saveDeliveryState(root, { ...base, issue: "912", delivery: "912-20261130120000" });
    const lease: Lease = { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-01T04:00:00.000Z", heartbeatAt: "2026-12-01T11:59:00.000Z" };
    const leaseDeps: LeaseDeps = { hostname: () => "here", alive: () => true, procStart: () => "111", machineId: () => undefined };
    const m = collectMetrics(root, NOW, { queued: ["910", "913"], lease: { lease, deps: leaseDeps } });
    expect(m.running).toEqual([{ issue: "911", phase: "implement" }]);
    expect(m.stale).toEqual([
      { issue: "910", phase: "implement" },
      { issue: "912", phase: "implement" },
    ]);
    // 同一议题只出现一处：#910 在 stale 里，就不再留在 queued；#913 没有本地记录，照旧排队。
    // One place per ticket: #910 sits in stale and leaves queued; #913 has no local record and stays queued.
    expect(m.queued).toEqual(["913"]);
  });

  it("extra 带 lease 但没有遗留时，stale 键整个不写（JSON 里不出现）；queued 原样", () => {
    const root = tempDir();
    const base: DeliveryState = {
      repo: root,
      issue: "920",
      delivery: "920-20261130120000",
      attempt: 1,
      phase: "implement",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-12-01T08:00:00.000Z" },
    };
    saveDeliveryState(root, base);
    const lease: Lease = { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-01T04:00:00.000Z", heartbeatAt: "2026-12-01T11:59:00.000Z" };
    const leaseDeps: LeaseDeps = { hostname: () => "here", alive: () => true, procStart: () => "111", machineId: () => undefined };
    // toEqual 整体比对：若实现误写 stale: []，这条会红。 / Whole-object toEqual: a mistaken stale: [] turns this red.
    expect(collectMetrics(root, NOW, { queued: ["921"], lease: { lease, deps: leaseDeps } })).toEqual({
      at: NOW.toISOString(),
      running: [{ issue: "920", phase: "implement" }],
      queued: ["921"],
      merged24h: 0,
      stuck: 0,
      failuresByClass: {},
      avgTicketMs: undefined,
      tokensToday: 0,
    });
  });

  it("extra 不带 lease 时照旧：外来 owner 的在跑交付留在 running、不写 stale（没接租约的调用方不受影响）", () => {
    const root = tempDir();
    const base: DeliveryState = {
      repo: root,
      issue: "930",
      delivery: "930-20261130120000",
      attempt: 1,
      phase: "implement",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      resource: { providerId: "podman", owner: "here:444:999", heartbeatAt: "2026-12-01T08:00:00.000Z" },
    };
    saveDeliveryState(root, base);
    const m = collectMetrics(root, NOW, { queued: ["931"] });
    expect(m.running).toEqual([{ issue: "930", phase: "implement" }]);
    expect(m.stale).toBeUndefined();
    expect(m.queued).toEqual(["931"]);
  });

  it("租约过期或没有租约时不拆 stale：外来 owner 的在跑交付留在 running（#1165 验收标准）", () => {
    const root = tempDir();
    const base: DeliveryState = {
      repo: root,
      issue: "940",
      delivery: "940-20261130120000",
      attempt: 1,
      phase: "implement",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      // owner 记着旧控制器（here:444:999 ≠ 当前租约的 here:333:111），单看 owner 会判遗留。
      // The owner records the old controller (here:444:999 ≠ the current lease's here:333:111); owner alone would
      // read stale.
      resource: { providerId: "podman", owner: "here:444:999", heartbeatAt: "2026-12-01T08:00:00.000Z" },
    };
    saveDeliveryState(root, base);
    const lease: Lease = { pid: 333, host: "here", procStart: "111", startedAt: "2026-12-01T04:00:00.000Z", heartbeatAt: "2026-12-01T11:59:00.000Z" };
    // 租约过期（pid 死了）：ownerStale 在 leaseValid 判 false 时返回 false，940 留在 running、不写 stale、不去排队。
    // / An expired lease (dead pid): ownerStale returns false when leaseValid says invalid — 940 stays in running,
    // no stale key, nothing leaves the queue.
    const dead: LeaseDeps = { hostname: () => "here", alive: () => false, procStart: () => "111", machineId: () => undefined };
    const m = collectMetrics(root, NOW, { queued: ["941"], lease: { lease, deps: dead } });
    expect(m.running).toEqual([{ issue: "940", phase: "implement" }]);
    expect(m.stale).toBeUndefined();
    expect(m.queued).toEqual(["941"]);
    // 没有租约文件（lease 为 null）：同样不拆、不猜。 / No lease file (lease null): likewise no split, no guessing.
    const m2 = collectMetrics(root, NOW, { queued: ["941"], lease: { lease: null, deps: dead } });
    expect(m2.running).toEqual([{ issue: "940", phase: "implement" }]);
    expect(m2.stale).toBeUndefined();
    expect(m2.queued).toEqual(["941"]);
  });

  it("重启后接着等 → 合并（#851）：phase=gate 的本地状态经 endedLocal 补写成 ended 后不进 running", () => {
    const root = tempDir();
    // 模拟「重启后接着等」：上一轮已开工到 gate（议题上有没结束的交付标记），控制进程重启后 resumeMerging
    // 接着等检查并合并——这条路径不经过 build，本地 phase 停在 gate。
    // Simulating "resume after a restart": the previous run got the ticket to gate (an open delivery mark on the
    // ticket); after a restart resumeMerging waits for the checks again and merges — build never runs on this path,
    // so the local phase stays at gate.
    const gate: DeliveryState = {
      repo: root,
      issue: "851",
      delivery: "851-20261201000000",
      attempt: 1,
      phase: "gate",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
    };
    saveDeliveryState(root, gate);
    expect(collectMetrics(root, NOW).running).toEqual([{ issue: "851", phase: "gate" }]);
    // 合并后 endDeliveryMark 读议题上最后一条标记（这里直接给出 ended）并用 endedLocal 的结果补写本地状态。
    // After the merge endDeliveryMark reads the ticket's last mark (given as ended here) and patches the local state with endedLocal's result.
    const marks = { id: "851-20261201000000", ended: true };
    const patched = endedLocal(marks, readDeliveryState(root, "851"), "ok");
    expect(patched).toEqual({ ...gate, phase: "ended", phaseResult: "ok" });
    saveDeliveryState(root, patched!);
    expect(collectMetrics(root, NOW).running).toEqual([]);
  });

  it("兜底（#854）：phase=gate 但 PR 已 merged 的交付不进 running，对照 open 的议题仍在", () => {
    const root = tempDir();
    const base: DeliveryState = {
      repo: root,
      issue: "900",
      delivery: "900-20261130120000",
      attempt: 1,
      phase: "gate",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      pr: { id: "90", state: "merged" },
    };
    saveDeliveryState(root, base);
    saveDeliveryState(root, { ...base, issue: "901", delivery: "901-20261130120000", pr: { id: "91", state: "open" } });
    const m = collectMetrics(root, NOW);
    expect(m.running).toEqual([{ issue: "901", phase: "gate" }]);
    expect(promText(m)).not.toContain('sandpipe_running{issue="900"');
    expect(promText(m)).toContain('sandpipe_running{issue="901",phase="gate"} 1');
  });

  it("兜底（#854）：phase=gate、没有 pr，merges.jsonl 有开工之后的合并记录时不进 running；别的议题的记录不影响", () => {
    const root = tempDir();
    const base: DeliveryState = {
      repo: root,
      issue: "902",
      delivery: "902-20261130120000",
      attempt: 1,
      phase: "gate",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
    };
    saveDeliveryState(root, base);
    saveDeliveryState(root, { ...base, issue: "903", delivery: "903-20261130120000" });
    // 902 的合并记录在开工（2026-11-30T12:00Z）之后：按已落地排除；903 没有自己的记录，留在 running。
    // #902's merge record sits after its start (2026-11-30T12:00Z): excluded as landed; #903 has no record of its own and stays in running.
    appendMerge(root, { issue: "902", pr: "92", at: "2026-12-01T00:00:00.000Z" });
    expect(collectMetrics(root, NOW).running).toEqual([{ issue: "903", phase: "gate" }]);
  });

  it("兜底（#854）：议题重开后的新交付仍进 running——旧合并记录早于本次交付 ID 的开工时刻", () => {
    const root = tempDir();
    // 904 第一次交付 2026-11-29 合并过，议题重开后新交付 2026-12-01T06:00Z（NOW 前 6 小时）开工。
    // #904 merged once on 2026-11-29; after the ticket reopened the new delivery started 2026-12-01T06:00Z (6 hours before NOW).
    saveDeliveryState(root, {
      repo: root,
      issue: "904",
      delivery: "904-20261201060000",
      attempt: 1,
      phase: "implement",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
    });
    appendMerge(root, { issue: "904", pr: "94", at: "2026-11-29T00:00:00.000Z" });
    expect(collectMetrics(root, NOW).running).toEqual([{ issue: "904", phase: "implement" }]);
  });

  it("兜底（#854）：老格式交付 ID 推不出开工时刻时，有这个议题的任意一条合并记录就排除", () => {
    const root = tempDir();
    saveDeliveryState(root, {
      repo: root,
      issue: "905",
      delivery: "905-attempt1",
      attempt: 1,
      phase: "gate",
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
    });
    appendMerge(root, { issue: "905", pr: "95", at: "2020-01-01T00:00:00.000Z" });
    expect(collectMetrics(root, NOW).running).toEqual([]);
  });

  it("本地文件全缺：全部按「没有」，不抛错（验收标准 1）", () => {
    const root = tempDir();
    expect(collectMetrics(root, NOW)).toEqual({
      at: NOW.toISOString(),
      running: [],
      queued: [],
      merged24h: 0,
      stuck: 0,
      failuresByClass: {},
      avgTicketMs: undefined,
      tokensToday: 0,
    });
  });

  it("坏行跳过：events / merges / usage 的坏行和缺字段的行不算，好的照读（验收标准 1）", () => {
    const root = seeded();
    // 再往三个文件里塞坏行和缺字段的行；断言只少不少——上面那条好记录仍然被读到。
    // Stuff broken and field-less lines into the three files; assert nothing good is lost — the good record above is still read.
    writeFileSync(
      join(root, ".sandcastle/logs/events.jsonl"),
      `{ 坏的 JSON\n{"at":"2026-11-29T05:00:00.000Z","phase":"gate","class":"oops","reason":"x"}\n`,
      { flag: "a" },
    );
    writeFileSync(join(root, MERGES_FILE), `not json\n{"issue":"382","pr":"82"}\n`, { flag: "a" });
    writeFileSync(join(root, ".sandcastle/logs/usage.jsonl"), `not json\n{"phase":"implement"}\n`, { flag: "a" });
    const m = collectMetrics(root, NOW, { queued: [] });
    expect(m.merged24h).toBe(1);
    expect(m.tokensToday).toBe(5350 + 15);
    expect(m.stuck).toBe(1);
  });

  it("24 小时边界：恰好 24 小时前的 merge 和事件算，早 1 毫秒的不算（验收标准 3）", () => {
    const root = tempDir();
    const iso = (ms: number) => new Date(ms).toISOString();
    appendMerge(root, { issue: "1", pr: "1", at: iso(NOW_MS - DAY_MS) });
    appendMerge(root, { issue: "2", pr: "2", at: iso(NOW_MS - DAY_MS - 1) });
    appendEvent({ at: iso(NOW_MS - DAY_MS), phase: "gate", class: "code", reason: "r", notify: "stuck" }, root);
    appendEvent({ at: iso(NOW_MS - DAY_MS - 1), phase: "gate", class: "code", reason: "r", notify: "stuck" }, root);
    const m = collectMetrics(root, NOW);
    expect(m.merged24h).toBe(1);
    expect(m.failuresByClass).toEqual({ code: 1 });
    expect(m.stuck).toBe(1);
  });
});

describe("promText", () => {
  it("sandpipe_ 前缀、计数 gauge、按类别的失败带 class 标签；类别按固定顺序排（验收标准 2）", () => {
    const m: Metrics = {
      at: NOW.toISOString(),
      running: [{ issue: "395", phase: "implement" }, { issue: "396", phase: "review" }],
      queued: ["398", "399"],
      merged24h: 2,
      stuck: 1,
      failuresByClass: { transient: 1, code: 2 },
      avgTicketMs: 100_800_000,
      tokensToday: 5365,
    };
    expect(promText(m)).toBe(
      `# TYPE sandpipe_running gauge
sandpipe_running{issue="395",phase="implement"} 1
sandpipe_running{issue="396",phase="review"} 1
# TYPE sandpipe_queued gauge
sandpipe_queued{issue="398"} 1
sandpipe_queued{issue="399"} 1
# TYPE sandpipe_merged_24h gauge
sandpipe_merged_24h 2
# TYPE sandpipe_stuck_24h gauge
sandpipe_stuck_24h 1
# TYPE sandpipe_failures_24h gauge
sandpipe_failures_24h{class="code"} 2
sandpipe_failures_24h{class="transient"} 1
# TYPE sandpipe_avg_ticket_ms gauge
sandpipe_avg_ticket_ms 100800000
# TYPE sandpipe_tokens_today gauge
sandpipe_tokens_today 5365
`,
    );
  });

  it("avgTicketMs 没有时不出那一行；标签值里的引号和反斜杠转义", () => {
    const m: Metrics = {
      at: NOW.toISOString(),
      running: [{ issue: "395", phase: 're"view\\' }],
      queued: [],
      merged24h: 0,
      stuck: 0,
      failuresByClass: {},
      avgTicketMs: undefined,
      tokensToday: 0,
    };
    const text = promText(m);
    expect(text).not.toContain("sandpipe_avg_ticket_ms");
    expect(text).toContain('sandpipe_running{issue="395",phase="re\\"view\\\\"} 1');
  });

  it("quota 非空时在 tokens_today 之后追加三组 gauge：remaining / limit / reset_seconds，带 resource 标签（#869）", () => {
    const m: Metrics = {
      at: NOW.toISOString(),
      running: [],
      queued: [],
      merged24h: 0,
      stuck: 0,
      failuresByClass: {},
      avgTicketMs: undefined,
      tokensToday: 0,
      quota: [
        { resource: "core", remaining: 4990, limit: 5000, reset: 1760000000 },
        { resource: 'sea"rch', remaining: 29, limit: 30, reset: 1760000005 },
      ],
    };
    expect(promText(m).split("# TYPE sandpipe_tokens_today gauge\nsandpipe_tokens_today 0\n")[1]).toBe(
      `# HELP sandpipe_forge_quota_remaining forge API 剩余额度（Unix 秒的重置时刻见 reset_seconds） / Remaining forge API quota (reset time in Unix seconds under reset_seconds)
# TYPE sandpipe_forge_quota_remaining gauge
sandpipe_forge_quota_remaining{resource="core"} 4990
sandpipe_forge_quota_remaining{resource="sea\\"rch"} 29
# HELP sandpipe_forge_quota_limit forge API 额度上限 / The forge API's quota limit
# TYPE sandpipe_forge_quota_limit gauge
sandpipe_forge_quota_limit{resource="core"} 5000
sandpipe_forge_quota_limit{resource="sea\\"rch"} 30
# HELP sandpipe_forge_quota_reset_seconds forge API 额度重置时刻（Unix 秒） / When each forge API quota resets (Unix seconds)
# TYPE sandpipe_forge_quota_reset_seconds gauge
sandpipe_forge_quota_reset_seconds{resource="core"} 1760000000
sandpipe_forge_quota_reset_seconds{resource="sea\\"rch"} 1760000005
`,
    );
    // 空数组同缺省：一组都不出。 / An empty array counts as absent: no group at all.
    expect(promText({ ...m, quota: [] })).not.toContain("sandpipe_forge_quota");
  });
});

describe("writeMetrics / readMetricsSnapshot", () => {
  it("写出 metrics.json 和同内容的 metrics.prom，快照读得回（验收标准 2）", () => {
    const root = tempDir();
    const m = collectMetrics(seeded(), NOW, { queued: ["398"] });
    writeMetrics(root, m);
    expect(JSON.parse(readFileSync(join(root, METRICS_JSON), "utf8"))).toEqual(m);
    expect(readFileSync(join(root, METRICS_PROM), "utf8")).toBe(promText(m));
    expect(readMetricsSnapshot(root)).toEqual(m);
  });

  it("读不回按 undefined：文件缺失或坏 JSON 都不抛（验收标准 2）", () => {
    const root = tempDir();
    expect(readMetricsSnapshot(root)).toBeUndefined();
    writeMetrics(root, collectMetrics(root, NOW));
    writeFileSync(join(root, METRICS_JSON), "{ 坏的 JSON");
    expect(readMetricsSnapshot(root)).toBeUndefined();
  });

  it("quota 写出后读得回（#869）", () => {
    const root = tempDir();
    const quota = [
      { resource: "graphql", remaining: 4900, limit: 5000, reset: 1760000300 },
      { resource: "search", remaining: 29, limit: 30, reset: 1760000005 },
    ];
    const m = collectMetrics(seeded(), NOW, { queued: ["398"], quota });
    writeMetrics(root, m);
    expect(readMetricsSnapshot(root)).toEqual({ ...m, quota });
  });

  it("quota 格式坏时其余字段照读、quota 为 undefined，不让整份快照作废（#869）", () => {
    const root = tempDir();
    writeMetrics(root, collectMetrics(seeded(), NOW, { queued: ["398"] }));
    const good = JSON.parse(readFileSync(join(root, METRICS_JSON), "utf8")) as Record<string, unknown>;
    // 坏值都用 JSON.stringify 后保持原样的写法（Infinity 会被序列化成 null、锁不住 isNum 的判定，#893 改掉）：
    // remaining 的字符串 "1" 和 null 都不是有限数字——删掉校验里的 isNum(x.remaining) 这两条就变红；reset 的
    // 字符串 "x" 锁 isNum(x.reset)。
    // Bad values all survive JSON.stringify unchanged (Infinity serializes to null and pins no isNum judgement —
    // fixed in #893): remaining as the string "1" and as null both fail isNum — dropping the isNum(x.remaining) term
    // turns those two red; reset as the string "x" pins isNum(x.reset).
    for (const bad of ["not an array", [{ resource: "core" }], [{ resource: 1, remaining: 0, limit: 0, reset: 0 }], [{ resource: "core", remaining: "1", limit: 0, reset: 0 }], [{ resource: "core", remaining: null, limit: 1, reset: 0 }], [{ resource: "core", remaining: 1, limit: 1, reset: "x" }]]) {
      writeFileSync(join(root, METRICS_JSON), JSON.stringify({ ...good, quota: bad }));
      const s = readMetricsSnapshot(root);
      expect(s?.queued).toEqual(["398"]);
      expect(s?.quota).toBeUndefined();
    }
    // 老快照没有 quota 字段：照读、quota 为 undefined。 / Old snapshots have no quota field: read fine, quota undefined.
    writeFileSync(join(root, METRICS_JSON), JSON.stringify(good));
    const old = readMetricsSnapshot(root);
    expect(old?.queued).toEqual(["398"]);
    expect(old?.quota).toBeUndefined();
  });

  it("写失败只警告、不抛（验收标准 2）", () => {
    const root = tempDir();
    // .sandcastle 是普通文件时建不出 logs 目录，两个文件都写不进。 / With .sandcastle a regular file the logs directory can't be created, so neither file can be written.
    writeFileSync(join(root, ".sandcastle"), "");
    // vitest 4 里重复 vi.spyOn 不清调用记录，跨用例会累积，先 mockClear 再用 / vitest 4 keeps calls when re-spying the same target; clear first so counts start at zero
    const warn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    expect(() => writeMetrics(root, collectMetrics(root, NOW))).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("英文文案：写失败的警告是英文", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    writeFileSync(join(root, ".sandcastle"), "");
    // 同上：先 mockClear，保证 mock.calls[0] 是本用例的英文警告 / Same as above: mockClear so mock.calls[0] is this case's English warning
    const warn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    writeMetrics(root, collectMetrics(root, NOW));
    expect(warn.mock.calls[0]?.[0]).toContain("metrics");
    setTermLanguage("zh", {});
  });
});

describe("appendMerge", () => {
  it("追加一行（议题号、PR、时间），merged24h 读得到（验收标准 3）", () => {
    const root = tempDir();
    const at = NOW.toISOString();
    appendMerge(root, { issue: "395", pr: "99", at });
    expect(JSON.parse(readFileSync(join(root, MERGES_FILE), "utf8"))).toEqual({ issue: "395", pr: "99", at });
    expect(collectMetrics(root, NOW).merged24h).toBe(1);
    // 再追加一条 25 小时前的：merged24h 只算 24 小时内的。 / Append one from 25 hours ago: merged24h counts only the last 24 hours.
    appendMerge(root, { issue: "390", pr: "88", at: new Date(NOW_MS - 25 * 3_600_000).toISOString() });
    expect(collectMetrics(root, NOW).merged24h).toBe(1);
  });

  it("写失败只警告、不抛（验收标准 3）", () => {
    const root = tempDir();
    writeFileSync(join(root, ".sandcastle"), "");
    // 同上：先 mockClear，appendMerge 的警告次数从零数起 / Same as above: mockClear so appendMerge's warning count starts at zero
    const warn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    expect(() => appendMerge(root, { issue: "395", pr: "99", at: NOW.toISOString() })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
