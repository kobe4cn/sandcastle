// 控制台「运行环境」页的执行槽位判断（#1113）：空槽原因的四种与优先级（离线压过限额、限额压过在等的票）、
// 「在等」只算四类跳过原因、队列快照不可用不算在等、maxParallel 读不到时格子数兜底，以及页面文案的中英。
// The infra page's execution-slot judgment (#1113): the four empty-slot reasons and their priority (offline
// beats a limit, a limit beats waiting tickets), only four skip kinds counting as "waiting", an unusable queue
// snapshot never claiming waiting tickets, the slot count's fallback when maxParallel is unreadable, and the
// page copy in both languages.
import { afterEach, describe, expect, it } from "vitest";
import { gateWaiting, GATE_FRESH_MS, infraView, slotReason } from "../src/console/infra-slots.ts";
import { consolePage } from "../src/console/page.ts";
import type { QueuePanel, QueueRow } from "../src/console/queue-panel.ts";
import type { RunningDelivery } from "../src/console/run-panel.ts";
import type { LimitRow } from "../src/console/usage-panel.ts";
import { setTermLanguage } from "../src/term.ts";

afterEach(() => {
  setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
});

/** 一份空的队列面板（status 与 rows 按用例覆盖）。 / An empty queue panel (status and rows overridden per case). */
const queue = (status: QueuePanel["status"], rows: QueuePanel["rows"] = []): QueuePanel => ({ status, at: null, note: null, rows });

/** 一条限额行。 / One limit row. */
const limit = (over: Partial<LimitRow> = {}): LimitRow => ({ profile: "glm", until: "2026-12-26T10:00:00.000Z", at: null, expired: false, ...over });

/** 一条跳过行（reason.kind 直接收字符串，测试里不拼完整 QueueReason）。 / One skipped row (the reason's kind taken as a bare string, no full QueueReason assembled in tests). */
const skipped = (issue: string, kind: string): QueueRow => ({
  issue,
  href: null,
  state: "skipped",
  reason: "在等",
  links: [],
  title: null,
  kind: kind as QueueRow["kind"],
});

/** 一条 gate 阶段的在跑交付（gateLogMs / startedAt 按用例覆盖）。 / One gate-phase running record (gateLogMs / startedAt overridden per case). */
const gate = (issue: string, over: Partial<RunningDelivery> = {}): RunningDelivery => ({
  issue,
  delivery: `${issue}-20261226090000`,
  phase: "gate",
  startedAt: "2026-12-26T10:00:00.000Z",
  gateTail: [],
  gateLogMs: null,
  ...over,
});

describe("slotReason 的四种空槽原因（#1113）", () => {
  it("控制器离线 → offline；在别的主机（otherHost）也是 offline", () => {
    expect(slotReason({ controller: "offline", limits: [], queue: queue("fresh") })).toEqual({ kind: "offline" });
    expect(slotReason({ controller: "otherHost", limits: [], queue: queue("fresh") })).toEqual({ kind: "offline" });
  });

  it("限额生效中 → limit，带恢复时刻；已到期的不算", () => {
    expect(slotReason({ controller: "online", limits: [limit()], queue: queue("fresh") })).toEqual({
      kind: "limit",
      until: "2026-12-26T10:00:00.000Z",
    });
    expect(slotReason({ controller: "online", limits: [limit({ expired: true })], queue: queue("fresh") })).toEqual({ kind: "idle" });
  });

  it("队列快照有「在等」类跳过行 → waiting，n 是行数", () => {
    const rows = [skipped("12", "blockers"), skipped("13", "fileConflict")];
    expect(slotReason({ controller: "online", limits: [], queue: queue("fresh", rows) })).toEqual({ kind: "waiting", n: 2 });
    expect(slotReason({ controller: "online", limits: [], queue: queue("stale", [skipped("12", "dependencyBranch")]) })).toEqual({
      kind: "waiting",
      n: 1,
    });
  });

  it("其余情况 → idle：快照新鲜但只有 noSlot / limit / untrusted 跳过行", () => {
    const rows = [skipped("12", "noSlot"), skipped("13", "limit"), skipped("14", "untrusted")];
    expect(slotReason({ controller: "online", limits: [], queue: queue("fresh", rows) })).toEqual({ kind: "idle" });
  });

  it("队列快照 none / corrupt 不算有在等的票（fail-closed 到 idle）", () => {
    const rows = [skipped("12", "blockers")];
    expect(slotReason({ controller: "online", limits: [], queue: queue("none", rows) })).toEqual({ kind: "idle" });
    expect(slotReason({ controller: "online", limits: [], queue: queue("corrupt", rows) })).toEqual({ kind: "idle" });
  });

  it("优先级：离线同时有限额 → offline；限额同时有在等的票 → limit；都在线无限额才轮到 waiting", () => {
    expect(slotReason({ controller: "offline", limits: [limit()], queue: queue("fresh", [skipped("12", "blockers")]) })).toEqual({
      kind: "offline",
    });
    expect(slotReason({ controller: "online", limits: [limit()], queue: queue("fresh", [skipped("12", "blockers")]) })).toEqual({
      kind: "limit",
      until: "2026-12-26T10:00:00.000Z",
    });
    expect(slotReason({ controller: "online", limits: [limit({ expired: true })], queue: queue("fresh", [skipped("12", "blockers")]) })).toEqual({
      kind: "waiting",
      n: 1,
    });
  });
});

describe("infraView 的格子数与超额标记（#1155）", () => {
  const base = { controller: "online" as const, limits: [], queue: queue("fresh"), nowMs: 0 };
  // 非 gate 阶段的在跑记录（gateWaiting 不碰它们，busy 照数）。 / Non-gate running records (gateWaiting leaves
  // them alone, busy still counts them).
  const impl = (issue: string): RunningDelivery => ({ issue, delivery: `${issue}-d`, phase: "implement", startedAt: null, gateTail: [], gateLogMs: null });
  it("max 照 maxParallel 显示，不再与在跑数取大；busy 超过上限时 over 为 true", () => {
    const three = [impl("12"), impl("13"), impl("14")];
    expect(infraView({ ...base, maxParallel: 2, running: three })).toEqual({ max: 2, busy: 3, waiting: [], over: true, reason: { kind: "idle" } });
    expect(infraView({ ...base, maxParallel: 2, running: three.slice(0, 2) }).over).toBe(false);
    expect(infraView({ ...base, maxParallel: 4, running: [] }).max).toBe(4);
  });

  it("maxParallel 读不到（null）或形状不对（0 / 小数 / 非数字）→ null，页面只画在跑的格子", () => {
    expect(infraView({ ...base, maxParallel: null, running: [] }).max).toBeNull();
    expect(infraView({ ...base, maxParallel: 0, running: [] }).max).toBeNull();
    expect(infraView({ ...base, maxParallel: 1.5, running: [] }).max).toBeNull();
    expect(infraView({ ...base, maxParallel: "4" as unknown as number, running: [] }).max).toBeNull();
    expect(infraView({ ...base, maxParallel: null, running: [impl("12")] }).over).toBe(false);
  });

  it("等门槛的交付不算进 busy、单独进 waiting（busy 3 个里 1 个在等 → busy 2、over 只看 busy）", () => {
    const now = Date.parse("2026-12-26T10:05:00.000Z");
    const running = [impl("12"), gate("13", { gateLogMs: now - 60_000 }), gate("14", { gateLogMs: now - GATE_FRESH_MS - 1 })];
    expect(infraView({ ...base, maxParallel: 2, running, nowMs: now })).toEqual({
      max: 2,
      busy: 2,
      waiting: ["14-20261226090000"],
      over: false,
      reason: { kind: "idle" },
    });
  });

  it("reason 照 slotReason 的优先级放进视图", () => {
    expect(infraView({ controller: "offline", limits: [], queue: queue("fresh"), maxParallel: 2, running: [], nowMs: 0 })).toEqual({
      max: 2,
      busy: 0,
      waiting: [],
      over: false,
      reason: { kind: "offline" },
    });
  });
});

describe("gateWaiting（#1155）：gate 阶段但门槛没在跑的交付", () => {
  const now = Date.parse("2026-12-26T10:05:00.000Z");
  it("3 个 gate、只有 1 个有新鲜 gate 日志（mtime 在阈值内且晚于开始时间）→ 其余 2 个等门槛", () => {
    const running = [
      gate("12", { gateLogMs: now - 60_000 }),
      gate("13", { gateLogMs: null }),
      gate("14", { gateLogMs: now - GATE_FRESH_MS - 1 }),
    ];
    expect(gateWaiting(running, now)).toEqual(new Set(["13-20261226090000", "14-20261226090000"]));
  });

  it("阈值边界：恰好 10 分钟不算等（超过才等），10 分钟 + 1 毫秒算等", () => {
    // 开始时间提前到 09:00，免得日志 mtime 早于开始时间、撞上另一条判据。 / The start moves to 09:00 so the log's
    // mtime never lands before it and trips the other rule.
    const early = gate("12", { startedAt: "2026-12-26T09:00:00.000Z" });
    expect(gateWaiting([{ ...early, gateLogMs: now - GATE_FRESH_MS }], now)).toEqual(new Set());
    expect(gateWaiting([{ ...early, gateLogMs: now - GATE_FRESH_MS - 1 }], now)).toEqual(new Set(["12-20261226090000"]));
  });

  it("日志早于交付开始时间（上一次交付的旧日志）→ 等门槛", () => {
    expect(gateWaiting([gate("12", { gateLogMs: Date.parse("2026-12-26T09:59:59.999Z") })], now)).toEqual(new Set(["12-20261226090000"]));
    // 恰好等于开始时间的算这次的。 / One exactly at the start time counts as this delivery's.
    expect(gateWaiting([gate("12", { gateLogMs: Date.parse("2026-12-26T10:00:00.000Z") })], now)).toEqual(new Set());
  });

  it("startedAt 缺失（老格式交付 ID）或解析不出 → 等门槛（fail-closed，不算在跑）", () => {
    expect(gateWaiting([gate("12", { startedAt: null, gateLogMs: now - 60_000 })], now)).toEqual(new Set(["12-20261226090000"]));
    expect(gateWaiting([gate("12", { startedAt: "不是时刻", gateLogMs: now - 60_000 })], now)).toEqual(new Set(["12-20261226090000"]));
  });

  it("gateLogMs 为 null（没有日志 / stat 失败 / 非有限数）→ 等门槛", () => {
    expect(gateWaiting([gate("12")], now)).toEqual(new Set(["12-20261226090000"]));
    expect(gateWaiting([gate("12", { gateLogMs: Number.NaN })], now)).toEqual(new Set(["12-20261226090000"]));
  });

  it("两个都新鲜的 gate 日志只算 mtime 最新的那个在跑（门槛一次只跑一个），其余等门槛", () => {
    const running = [gate("12", { gateLogMs: now - 120_000 }), gate("13", { gateLogMs: now - 60_000 })];
    expect(gateWaiting(running, now)).toEqual(new Set(["12-20261226090000"]));
  });

  it("非 gate 阶段不受影响：implement / review 即使没有任何日志也不进集合", () => {
    const running: RunningDelivery[] = [
      { issue: "12", delivery: "12-d", phase: "implement", startedAt: null, gateTail: [], gateLogMs: null },
      { issue: "13", delivery: "13-d", phase: "review", startedAt: null, gateTail: [], gateLogMs: null },
    ];
    expect(gateWaiting(running, now)).toEqual(new Set());
  });
});

describe("页面文案中英（#1113，#1155 等门槛与超额提示）", () => {
  it("中文页面带执行槽位与四种空槽原因的文案", () => {
    const page = consolePage();
    expect(page).toContain('id="route-infra"');
    expect(page).toContain("最大并行数未知");
    expect(page).toContain("控制器不在线");
    expect(page).toContain("被限额暂停，{t} 恢复");
    expect(page).not.toContain("写到 {t}");
    expect(page).toContain("有 {n} 张票在等（冲突 / blocker）");
    expect(page).toContain("没有可开工的票");
    expect(page).toContain('<span id="if-gate-wait" hidden>等门槛</span>');
    expect(page).toContain('<span id="if-over" hidden>在跑 {n} 个，超过最大并行数 {max}</span>');
    expect(page).toContain('id="infra-over"');
  });

  it("原因行与格子网格之间留出间距（浏览器验收：文字不能紧贴格子顶边）", () => {
    const page = consolePage();
    expect(page).toMatch(/\.card p#infra-reason \{[^}]*margin:0 0 12px;/);
  });

  it("英文页面：空槽原因与状态文字用英文", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain("Max parallelism unknown");
      expect(page).toContain("The controller is offline");
      expect(page).toContain("Paused by a usage limit; lifts at {t}");
      expect(page).toContain("{n} tickets are waiting (conflicts / blockers)");
      expect(page).toContain("No ticket ready to start");
      expect(page).toContain(">Idle<");
      expect(page).toContain('<span id="if-gate-wait" hidden>Waiting for the gate</span>');
      expect(page).toContain('<span id="if-over" hidden>{n} running, above max parallelism {max}</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });
});
