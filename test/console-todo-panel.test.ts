// 待办面板（控制台 5，#686）：todoPanel 每 2 分钟（可注入）调一次 gather、经 buildTodo 出清单缓存进 state——
// 创建时不自动首拉（ui 在打印链接后用 setImmediate 触发）；refresh 成功整体替换 items / fetchedAt 并清掉
// error；失败保留旧 items 和 fetchedAt、把原因脱敏并截到 300 写进 error、不往外抛（gather 同步调 forge，
// 抛错不能带崩控制台进程）；state() 只读缓存不碰 gather；close() 清掉定时器。时钟全部注入，用假定时器推进。
// The to-do panel (console 5, #686): todoPanel calls gather once every 2 minutes (injectable) and caches
// buildTodo's list in state — no first pull at construction (ui triggers it with setImmediate after printing the
// link); a successful refresh replaces items / fetchedAt wholesale and clears the error; a failed one keeps the old
// items and fetchedAt, redacts the reason, caps it at 300 into error and never rethrows (gather calls the forge
// synchronously, so a throw must not take the console process down); state() only reads the cache and never touches
// gather; close() clears the timer. The clock is injected and fake timers drive the interval.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { todoPanelFor } from "../src/console/server.ts";
import { todoPanel } from "../src/console/todo-panel.ts";
import type { Forge, ForgeIssue } from "../src/forge.ts";
import { DEFAULT_LABELS, type Project } from "../src/profile.ts";
import { setTermLanguage } from "../src/term.ts";

const NOW = Date.parse("2026-12-23T07:00:00.000Z");
/** 假秘密：失败原因里的值，断言脱敏后带不出去。 / A fake secret inside the failure reason, asserted gone after redaction. */
const SECRET = "todo-e2e-secret-9931";

/** 造一个议题，只写 buildTodo 要读的字段（照 test/todo.test.ts 的 issue）。 / Make one ticket with only the fields buildTodo reads (after test/todo.test.ts's issue). */
const issue = (number: number): ForgeIssue => ({
  number,
  title: `标题 ${number}`,
  body: "",
  labels: ["sandcastle:stuck"],
  updatedAt: new Date(NOW - 60_000).toISOString(),
  author: { login: "u", bot: false },
  assignees: [],
});

/** buildTodo 的一份最小输入（一个 stuck 议题或全空）。 / A minimal buildTodo input (one stuck ticket, or all empty). */
const gatherInput = (number?: number) => ({
  issues: { stuck: number === undefined ? [] : [issue(number)], prOpen: [], needsTriage: [], mainBroken: [] },
  prs: [],
  events: [],
  now: NOW,
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("todoPanel", () => {
  it("创建时不拉平台；refresh() 调一次 gather，items 和 fetchedAt 进缓存（#686 验收标准 1 的首拉）", () => {
    const gather = vi.fn(() => gatherInput(12));
    const panel = todoPanel({ gather, redact: (s) => s, now: () => NOW });
    expect(gather).not.toHaveBeenCalled();
    expect(panel.state().fetchedAt).toBeNull();
    expect(panel.state().items).toEqual([]);
    panel.refresh();
    expect(gather).toHaveBeenCalledTimes(1);
    expect(panel.state().items.map((i) => i.issue)).toEqual(["12"]);
    expect(panel.state().fetchedAt).toBe(new Date(NOW).toISOString());
    expect(panel.state().error).toBeUndefined();
    panel.close();
  });

  it("2 分钟内反复取快照只调一次平台；到 120 秒下一次拉（#686 验收标准 3 的假时钟）", () => {
    const gather = vi.fn(() => gatherInput());
    const panel = todoPanel({ gather, redact: (s) => s, now: () => NOW });
    panel.refresh();
    expect(gather).toHaveBeenCalledTimes(1);
    // SSE 每 2 秒推一次快照、多个客户端轮询 state()：都只读缓存，不得触发 gather。 / SSE pushes a snapshot every
    // 2 seconds and clients poll state() in turn: cache reads only, never a gather.
    for (let i = 0; i < 60; i++) void panel.state();
    vi.advanceTimersByTime(119_999);
    expect(gather).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(gather).toHaveBeenCalledTimes(2);
    panel.close();
  });

  it("第二次拉取失败：保留旧 items 和 fetchedAt，error 脱敏且不往外抛；再成功时清掉 error、替换 items（#686 验收标准 2）", () => {
    const gather = vi.fn(() => gatherInput(7));
    const panel = todoPanel({ gather, redact: (s) => s.replaceAll(SECRET, "***"), now: () => NOW });
    panel.refresh();
    const before = panel.state();
    expect(before.error).toBeUndefined();
    // mockImplementationOnce 从下一次调用起按序消费：第二次抛、第三次给新清单。 / mockImplementationOnce is
    // consumed in order from the next call: the second pull throws, the third returns a fresh list.
    gather.mockImplementationOnce(() => {
      throw new Error(`限流 ${SECRET}`);
    }).mockImplementationOnce(() => gatherInput(9));
    expect(() => panel.refresh()).not.toThrow();
    const after = panel.state();
    expect(after.items).toEqual(before.items);
    expect(after.fetchedAt).toBe(before.fetchedAt);
    expect(after.error).toBe("限流 ***");
    expect(after.error).not.toContain(SECRET);
    panel.refresh();
    expect(panel.state().error).toBeUndefined();
    expect(panel.state().items.map((i) => i.issue)).toEqual(["9"]);
    panel.close();
  });

  it("error 截到 300 字符，超长原因不会整段进页面", () => {
    const panel = todoPanel({
      gather: () => {
        throw new Error("x".repeat(500));
      },
      redact: (s) => s,
      now: () => NOW,
    });
    expect(() => panel.refresh()).not.toThrow();
    expect(panel.state().error).toHaveLength(300);
    panel.close();
  });

  it("标题里的 U+202E 被去掉，其余文字顺序不变（#1086 验收标准 2）", () => {
    const base = gatherInput(3);
    const panel = todoPanel({
      gather: () => ({ ...base, issues: { ...base.issues, stuck: [{ ...base.issues.stuck[0], title: "按\u202E序排列" }] } }),
      redact: (s) => s,
      now: () => NOW,
    });
    panel.refresh();
    expect(panel.state().items.map((i) => i.title)).toEqual(["按序排列"]);
    panel.close();
  });

  it("秘密被 U+200E 劈成两半也脱得掉：先剥控制字符再脱敏，标题不带秘密原值（#1089 评审）", () => {
    const base = gatherInput(5);
    // 秘密中间夹 U+200E：按原值匹配认不出来，先剥掉控制字符 redact 才能按干净文本匹配；顺序反了剥完拼回
    // 的完整秘密会进快照。 / A U+200E sits inside the secret: matching on the raw value never recognizes it, so
    // control characters go first and redact matches the clean text; the other order would let the reassembled
    // secret into the snapshot.
    const panel = todoPanel({
      gather: () => ({ ...base, issues: { ...base.issues, stuck: [{ ...base.issues.stuck[0], title: `标${SECRET.slice(0, 5)}\u200E${SECRET.slice(5)}题` }] } }),
      redact: (s) => s.replaceAll(SECRET, "***"),
      now: () => NOW,
    });
    panel.refresh();
    const title = panel.state().items[0].title;
    expect(title).not.toContain(SECRET);
    expect(title).not.toContain("\u200E");
    expect(title).toBe("标***题");
    panel.close();
  });

  it("标题超 200 码点截断，边界上的 emoji 不劈半（#1086 验收标准 2）", () => {
    const base = gatherInput(4);
    const panel = todoPanel({
      gather: () => ({ ...base, issues: { ...base.issues, stuck: [{ ...base.issues.stuck[0], title: "长".repeat(199) + "😀x" }] } }),
      redact: (s) => s,
      now: () => NOW,
    });
    panel.refresh();
    const title = panel.state().items[0].title;
    expect(Array.from(title).length).toBe(200);
    expect(title.endsWith("😀")).toBe(true);
    expect(title).not.toMatch(/[\ud800-\udbff]$/);
    panel.close();
  });

  it("失败原因同样过 sanitizeText：U+202E 去掉、其余顺序不变，再按码点截 300", () => {
    const panel = todoPanel({
      gather: () => {
        throw new Error("列议题\u202E时失败");
      },
      redact: (s) => s,
      now: () => NOW,
    });
    panel.refresh();
    expect(panel.state().error).toBe("列议题时失败");
    panel.close();
  });

  it("close() 之后定时器不再触发拉取", () => {
    const gather = vi.fn(() => gatherInput());
    const panel = todoPanel({ gather, redact: (s) => s, now: () => NOW });
    panel.close();
    vi.advanceTimersByTime(10 * 120_000);
    expect(gather).not.toHaveBeenCalled();
  });
});

describe("todoPanelFor", () => {
  it("范围在 gather 里懒解析：建面板不连 forge，viewerLogin 第一次失败只算这一次，下一次 refresh 恢复（#686 评审）", async () => {
    const prev = process.env.SANDCASTLE_SCOPE;
    process.env.SANDCASTLE_SCOPE = "assignee:@me";
    const viewerLogin = vi.fn<() => string>(() => {
      throw new Error("gh api user 临时失败");
    });
    // 假 forge：只给面板会调到的读方法；议题指派给 alice，范围 @me 解析成 alice 后应留下。 / A fake forge with only
    // the read methods the panel calls; the ticket is assigned to alice, so it stays once @me resolves to alice.
    const forge = {
      name: "github",
      listOpenIssues: (labels: string[]) => (labels[0] === DEFAULT_LABELS.stuck ? [{ ...issue(5), assignees: ["alice"] }] : []),
      findPr: () => undefined,
      viewerLogin,
    } as unknown as Forge;
    const loadProject = async () => ({ language: "zh", labels: DEFAULT_LABELS, forge }) as unknown as Project;
    try {
      const panel = await todoPanelFor(process.cwd(), { loadProject });
      expect(viewerLogin).not.toHaveBeenCalled();
      panel.refresh();
      expect(panel.state().error).toContain("gh api user 临时失败");
      expect(panel.state().fetchedAt).toBeNull();
      viewerLogin.mockImplementation(() => "alice");
      panel.refresh();
      expect(panel.state().error).toBeUndefined();
      expect(panel.state().items.map((i) => i.issue)).toEqual(["5"]);
      // 解析成功后缓存，之后的 refresh 不再查登录名。 / Cached once resolved; later refreshes don't look up the login again.
      panel.refresh();
      expect(viewerLogin).toHaveBeenCalledTimes(2);
      panel.close();
    } finally {
      if (prev === undefined) delete process.env.SANDCASTLE_SCOPE;
      else process.env.SANDCASTLE_SCOPE = prev;
      setTermLanguage("zh", {});
    }
  });
});
