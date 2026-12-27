// 控制台「运行环境」页的执行槽位判断（#1113，#1155 评审决定）：空槽原因的四种与优先级（离线压过限额、限额
// 压过在等的票）、「在等」只算四类跳过原因、队列快照不可用不算在等、maxParallel 读不到时格子数兜底、占用
// 按控制器写的 slotState 算（只有 ci-waiting 不占槽位，缺字段 / 非法值一律算占），以及页面文案的中英。
// The infra page's execution-slot judgment (#1113; #1155's review decision): the four empty-slot reasons and their
// priority (offline beats a limit, a limit beats waiting tickets), only four skip kinds counting as "waiting", an
// unusable queue snapshot never claiming waiting tickets, the slot count's fallback when maxParallel is unreadable,
// occupancy following the controller-written slotState (only ci-waiting holds no slot; a missing field or a bad
// value always counts as occupying), and the page copy in both languages.
import { afterEach, describe, expect, it } from "vitest";
import { ciWaitingOf, infraView, slotReason } from "../src/console/infra-slots.ts";
import { consolePage } from "../src/console/page.ts";
import type { QueuePanel, QueueRow } from "../src/console/queue-panel.ts";
import type { RunningDelivery } from "../src/console/run-panel.ts";
import type { LimitRow } from "../src/console/usage-panel.ts";
import { setTermLanguage } from "../src/term.ts";

afterEach(() => {
  setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
});

/** 一份空的队列面板（status 与 rows 按用例覆盖）。 / An empty queue panel (status and rows overridden per case). */
const queue = (status: QueuePanel["status"], rows: QueuePanel["rows"] = []): QueuePanel => ({ status, at: null, note: null, rows, running: 0 });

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

/** 一条 gate 阶段的在跑交付（slotState / startedAt 按用例覆盖）。 / One gate-phase running record (slotState / startedAt overridden per case). */
const gate = (issue: string, over: Partial<RunningDelivery> = {}): RunningDelivery => ({
  issue,
  delivery: `${issue}-20261226090000`,
  phase: "gate",
  startedAt: "2026-12-26T10:00:00.000Z",
  gateTail: [],
  slotState: "working",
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

describe("infraView 的格子数与超额标记（#1155 评审决定）", () => {
  const base = { controller: "online" as const, limits: [], queue: queue("fresh") };
  // 非 gate 阶段的在跑记录。 / Non-gate running records.
  const impl = (issue: string): RunningDelivery => ({ issue, delivery: `${issue}-d`, phase: "implement", startedAt: null, gateTail: [], slotState: "working" });
  // 等 CI 的记录（不占槽位）。 / A CI-waiting record (holds no slot).
  const ciw = (issue: string): RunningDelivery => ({ issue, delivery: `${issue}-d`, phase: "pr", startedAt: null, gateTail: [], slotState: "ci-waiting" });
  it("评审给的口径：2 个 working + 1 个 gate-queued + 3 个 ci-waiting、maxParallel 3 → 运行中 3/3、等 CI 3、没有空格子", () => {
    const running = [impl("12"), gate("13"), gate("14", { slotState: "gate-queued" }), ciw("15"), ciw("16"), ciw("17")];
    expect(infraView({ ...base, maxParallel: 3, running })).toEqual({
      max: 3,
      busy: 3,
      ciWaiting: ["15-d", "16-d", "17-d"],
      over: false,
      reason: { kind: "idle" },
    });
  });

  it("max 照 maxParallel 显示，不再与在跑数取大；busy 超过上限时 over 为 true", () => {
    const three = [impl("12"), impl("13"), impl("14")];
    expect(infraView({ ...base, maxParallel: 2, running: three })).toEqual({ max: 2, busy: 3, ciWaiting: [], over: true, reason: { kind: "idle" } });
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

  it("等 CI 的交付不占槽位（busy 扣掉它），排队等门槛的照占（busy 不扣它）", () => {
    const running = [impl("12"), gate("13", { slotState: "gate-queued" }), gate("14", { slotState: "ci-waiting" })];
    expect(infraView({ ...base, maxParallel: 3, running })).toMatchObject({ busy: 2, over: false });
    // 同样一格：排门槛队的算占（busy 1），等 CI 的不算（busy 0）。 / The same single slot: gate-queued counts as
    // occupying (busy 1), ci-waiting doesn't (busy 0).
    expect(infraView({ ...base, maxParallel: 1, running: [gate("13", { slotState: "gate-queued" })] })).toMatchObject({ busy: 1, over: false });
    expect(infraView({ ...base, maxParallel: 1, running: [gate("13", { slotState: "ci-waiting" })] })).toMatchObject({ busy: 0, over: false });
  });

  it("旧快照没有 slotState 字段：全部照占槽位算（不推断、不减），ciWaiting 为空", () => {
    const old = [
      { issue: "12", delivery: "12-d", phase: "implement", startedAt: null, gateTail: [], slotState: null },
      { issue: "13", delivery: "13-d", phase: "gate", startedAt: null, gateTail: [], slotState: null },
    ] satisfies RunningDelivery[];
    expect(infraView({ ...base, maxParallel: 1, running: [...old] })).toEqual({ max: 1, busy: 2, ciWaiting: [], over: true, reason: { kind: "idle" } });
  });

  it("slotState 是非法值（坏记录）：照占槽位算，不进 ciWaiting", () => {
    const bad = [{ issue: "12", delivery: "12-d", phase: "gate", startedAt: null, gateTail: [], slotState: "paused" }] as unknown as RunningDelivery[];
    expect(infraView({ ...base, maxParallel: 2, running: bad })).toMatchObject({ busy: 1, ciWaiting: [], over: false });
  });

  it("ciWaiting 按 running 的顺序带出去（页面按同一顺序画格子）", () => {
    const running = [ciw("15"), impl("12"), ciw("17")];
    expect(infraView({ ...base, maxParallel: 1, running }).ciWaiting).toEqual(["15-d", "17-d"]);
  });

  it("reason 照 slotReason 的优先级放进视图", () => {
    expect(infraView({ controller: "offline", limits: [], queue: queue("fresh"), maxParallel: 2, running: [] })).toEqual({
      max: 2,
      busy: 0,
      ciWaiting: [],
      over: false,
      reason: { kind: "offline" },
    });
  });
});

describe("ciWaitingOf（#1155 评审决定）：slotState 恰为 ci-waiting 的交付", () => {
  it("只有恰为 ci-waiting 的进集合；working / gate-queued / 缺字段 / 非法值都不进（fail-closed 到「占着」）", () => {
    const running = [
      gate("12", { slotState: "ci-waiting" }),
      gate("13", { slotState: "working" }),
      gate("14", { slotState: "gate-queued" }),
      { issue: "15", delivery: "15-20261226090000", phase: "pr", startedAt: null, gateTail: [], slotState: null },
    ] satisfies RunningDelivery[];
    // 非法值走真实链路到不了这里（delivery-state 校验器整条拒收），视图层仍 fail-closed：手造一条坏记录验证。
    // / An illegal value can't reach here on the real path (the delivery-state validator rejects the whole
    // record), and the view still fails closed: hand-build one bad record to prove it.
    const bad = { issue: "16", delivery: "16-20261226090000", phase: "pr", startedAt: null, gateTail: [], slotState: "paused" } as unknown as RunningDelivery;
    expect(ciWaitingOf([...running, bad])).toEqual(new Set(["12-20261226090000"]));
  });

  it("running 不是数组（快照折了）返回空集合", () => {
    expect(ciWaitingOf(null as unknown as RunningDelivery[])).toEqual(new Set());
    expect(ciWaitingOf(undefined as unknown as RunningDelivery[])).toEqual(new Set());
  });

  it("空数组返回空集合", () => {
    expect(ciWaitingOf([])).toEqual(new Set());
  });
});

describe("页面文案中英（#1113，#1155 评审决定：排队等门槛 / 等 CI / 超额提示）", () => {
  it("中文页面带执行槽位与四种空槽原因的文案", () => {
    const page = consolePage();
    expect(page).toContain('id="route-infra"');
    expect(page).toContain("最大并行数未知");
    expect(page).toContain("控制器不在线");
    expect(page).toContain("被限额暂停，{t} 恢复");
    expect(page).not.toContain("写到 {t}");
    expect(page).toContain("有 {n} 张票在等（冲突 / blocker）");
    expect(page).toContain("没有可开工的票");
    expect(page).toContain('<span id="if-gate-queued" hidden>排队等门槛</span>');
    expect(page).toContain('<span id="if-ci-wait" hidden>等 CI（不占空位）</span>');
    expect(page).toContain('<span id="if-ci-strip" hidden>等 CI {n}</span>');
    expect(page).toContain('<span id="if-over" hidden>占槽位 {n} 个，超过最大并行数 {max}</span>');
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
      expect(page).toContain('<span id="if-gate-queued" hidden>Queued for the gate</span>');
      expect(page).toContain('<span id="if-ci-wait" hidden>Waiting for CI (no slot)</span>');
      expect(page).toContain('<span id="if-ci-strip" hidden>Waiting for CI {n}</span>');
      expect(page).toContain('<span id="if-over" hidden>{n} slots taken, above max parallelism {max}</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });
});
