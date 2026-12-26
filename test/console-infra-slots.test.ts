// 控制台「运行环境」页的执行槽位判断（#1113）：空槽原因的四种与优先级（离线压过限额、限额压过在等的票）、
// 「在等」只算四类跳过原因、队列快照不可用不算在等、maxParallel 读不到时格子数兜底，以及页面文案的中英。
// The infra page's execution-slot judgment (#1113): the four empty-slot reasons and their priority (offline
// beats a limit, a limit beats waiting tickets), only four skip kinds counting as "waiting", an unusable queue
// snapshot never claiming waiting tickets, the slot count's fallback when maxParallel is unreadable, and the
// page copy in both languages.
import { afterEach, describe, expect, it } from "vitest";
import { infraView, slotReason } from "../src/console/infra-slots.ts";
import { consolePage } from "../src/console/page.ts";
import type { QueuePanel, QueueRow } from "../src/console/queue-panel.ts";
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

describe("infraView 的格子数", () => {
  const base = { controller: "online" as const, limits: [], queue: queue("fresh") };
  it("maxParallel 是数字时取 max(maxParallel, running.length)，在跑数超过时不丢格子", () => {
    expect(infraView({ ...base, maxParallel: 4, running: [] }).max).toBe(4);
    expect(infraView({ ...base, maxParallel: 2, running: [{ issue: "12", delivery: "d", phase: "gate", startedAt: null, gateTail: [] }, { issue: "13", delivery: "d", phase: "gate", startedAt: null, gateTail: [] }] }).max).toBe(2);
  });

  it("maxParallel 读不到（null）或形状不对（0 / 小数 / 非数字）→ null，页面只画在跑的格子", () => {
    expect(infraView({ ...base, maxParallel: null, running: [] }).max).toBeNull();
    expect(infraView({ ...base, maxParallel: 0, running: [] }).max).toBeNull();
    expect(infraView({ ...base, maxParallel: 1.5, running: [] }).max).toBeNull();
    expect(infraView({ ...base, maxParallel: "4" as unknown as number, running: [] }).max).toBeNull();
  });

  it("reason 照 slotReason 的优先级放进视图", () => {
    expect(infraView({ controller: "offline", limits: [], queue: queue("fresh"), maxParallel: 2, running: [] })).toEqual({
      max: 2,
      reason: { kind: "offline" },
    });
  });
});

describe("页面文案中英（#1113）", () => {
  it("中文页面带执行槽位与四种空槽原因的文案", () => {
    const page = consolePage();
    expect(page).toContain('id="route-infra"');
    expect(page).toContain("最大并行数未知");
    expect(page).toContain("控制器不在线");
    expect(page).toContain("被限额暂停，{t} 恢复");
    expect(page).not.toContain("写到 {t}");
    expect(page).toContain("有 {n} 张票在等（冲突 / blocker）");
    expect(page).toContain("没有可开工的票");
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
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });
});
