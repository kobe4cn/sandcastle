// 待办面板（控制台 5，#686）：todoPanel 每 2 分钟（可注入）调一次 gather、经 buildTodo 出清单缓存进 state——
// 创建时不自动首拉（ui 在打印链接后用 setImmediate 触发）；refresh 成功整体替换 items / fetchedAt 并清掉
// error；失败保留旧 items 和 fetchedAt、把原因脱敏并截到 300 写进 error、不往外抛（gather 同步调 forge，
// 抛错不能带崩控制台进程）；state() 只读缓存不碰 gather；close() 清掉定时器。#1220：卡住行按注入的 stuck()
// 合并出分类标记（decide / error + 归类短标签 + 卡在的阶段）；注入抛错或结果畸形按 error 降级，脏字段不进快照。
// 时钟全部注入，用假定时器推进。#1304：decide 行另带 question（needs-human 问题原文）、error 行另带 excerpt
// （停下评论摘录），都按固定顺序清洗截 600，非字符串或空串不带字段；pr-open 行另带 review.summary（评审摘要，
// 清洗截 300，注入抛错或畸形只丢字段）。
// The to-do panel (console 5, #686): todoPanel calls gather once every 2 minutes (injectable) and caches
// buildTodo's list in state — no first pull at construction (ui triggers it with setImmediate after printing the
// link); a successful refresh replaces items / fetchedAt wholesale and clears the error; a failed one keeps the old
// items and fetchedAt, redacts the reason, caps it at 300 into error and never rethrows (gather calls the forge
// synchronously, so a throw must not take the console process down); state() only reads the cache and never touches
// gather; close() clears the timer. #1220: a stuck row merges its classification mark (decide / error + short
// category + the stuck stage) from the injected stuck(); a throwing injection or a malformed result degrades to
// error and dirty fields never reach the snapshot. The clock is injected and fake timers drive the interval.
// #1304: a decide row also carries question (the needs-human question verbatim) and an error row excerpt (the stop
// comment's excerpt), both cleaned in the fixed order and clipped at 600; a non-string or empty value leaves the
// field out; a pr-open row also carries review.summary (the review summary, cleaned and clipped at 300 — a
// throwing or malformed injection drops just the field).
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { todoPanelFor } from "../src/console/server.ts";
import { todoPanel } from "../src/console/todo-panel.ts";
import type { Forge, ForgeIssue } from "../src/forge.ts";
import { messages } from "../src/i18n.ts";
import { reviewedComment } from "../src/resume-state.ts";
import { DEFAULT_LABELS, type Project } from "../src/profile.ts";
import { setTermLanguage } from "../src/term.ts";
import type { StuckMark } from "../src/todo.ts";

/** 每个用例一个空目录。 / A fresh empty directory per case. */
const tempDir = (): string => mkdtempSync(join(tmpdir(), "todo-panel-"));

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

describe("todoPanel 的卡住分类注入（#1220）", () => {
  it("卡住行按注入的 stuck() 合并 mode / category / stage；没注入时 items 不带 stuck 字段", () => {
    const gather = vi.fn(() => gatherInput(7));
    const plain = todoPanel({ gather, redact: (s) => s, now: () => NOW });
    plain.refresh();
    expect(plain.state().items[0].stuck).toBeUndefined();
    plain.close();
    const panel = todoPanel({
      gather,
      redact: (s) => s,
      now: () => NOW,
      stuck: (issue) => ({ mode: issue === "7" ? "error" : "decide", category: "沙箱出错", stage: "gate" }),
    });
    panel.refresh();
    expect(panel.state().items[0].stuck).toEqual({ mode: "error", category: "沙箱出错", stage: "gate" });
    panel.close();
  });

  it("注入抛错（latestStuck 失败）：refresh 不往外抛，行降级成 mode=error，不带脏字段", () => {
    const gather = vi.fn(() => gatherInput(7));
    const panel = todoPanel({
      gather,
      redact: (s) => s,
      now: () => NOW,
      stuck: () => {
        throw new Error("issueComments 临时失败");
      },
    });
    expect(() => panel.refresh()).not.toThrow();
    expect(panel.state().items[0].stuck).toEqual({ mode: "error" });
    panel.close();
  });

  it("注入结果畸形（mode 不是 decide/error、字段类型不对）：按 error 降级，脏字段不进快照", () => {
    const gather = vi.fn(() => gatherInput(7));
    const panel = todoPanel({
      gather,
      redact: (s) => s,
      now: () => NOW,
      stuck: () => ({ mode: "weird", category: 42, stage: null }) as unknown as StuckMark,
    });
    panel.refresh();
    expect(panel.state().items[0].stuck).toEqual({ mode: "error" });
    panel.close();
  });

  it("category / stage 按固定顺序清洗：先剥控制字符、再脱敏、最后按码点截 60", () => {
    const base = gatherInput(7);
    const panel = todoPanel({
      gather: () => base,
      redact: (s) => s.replaceAll(SECRET, "***"),
      now: () => NOW,
      stuck: () => ({ mode: "decide", category: `沙‮箱 ${SECRET}`, stage: `门‮槛 ${SECRET}` }),
    });
    panel.refresh();
    const stuck = panel.state().items[0].stuck;
    expect(stuck).toEqual({ mode: "decide", category: "沙箱 ***", stage: `门槛 ***` });
    expect(JSON.stringify(stuck)).not.toContain(SECRET);
    expect(JSON.stringify(stuck)).not.toContain("‮");
    panel.close();
  });

  it("category / stage 超长截到 60 码点，截断不劈开代理对", () => {
    const panel = todoPanel({
      gather: () => gatherInput(7),
      redact: (s) => s,
      now: () => NOW,
      stuck: () => ({ mode: "error", category: "长".repeat(59) + "😀x", stage: "gate" }),
    });
    panel.refresh();
    const stuck = panel.state().items[0].stuck;
    expect(stuck?.category).toBe("长".repeat(59) + "😀");
    expect(stuck?.stage).toBe("gate");
    panel.close();
  });

  it("只有非卡住行时注入不会被调用；stuck() 拿到的是不带 # 的议题号", () => {
    const gather = vi.fn(() => gatherInput());
    const stuck = vi.fn<(issue: string) => StuckMark>(() => ({ mode: "decide" }));
    const panel = todoPanel({ gather, redact: (s) => s, now: () => NOW, stuck });
    panel.refresh();
    expect(stuck).not.toHaveBeenCalled();
    panel.close();
    const withStuck = vi.fn<(issue: string) => StuckMark>(() => ({ mode: "decide" }));
    const panel2 = todoPanel({ gather: vi.fn(() => gatherInput(12)), redact: (s) => s, now: () => NOW, stuck: withStuck });
    panel2.refresh();
    expect(withStuck).toHaveBeenCalledWith("12");
    panel2.close();
  });
});

describe("todoPanel 的卡住问题与摘录（#1304）", () => {
  it("question / excerpt 按固定顺序清洗：先剥控制字符、再脱敏、最后按码点截 600", () => {
    const base = gatherInput(7);
    const panel = todoPanel({
      gather: () => base,
      redact: (s) => s.replaceAll(SECRET, "***"),
      now: () => NOW,
      stuck: () => ({ mode: "decide", question: `接入‮方式 ${SECRET}`, excerpt: `摘‮录 ${SECRET}` }),
    });
    panel.refresh();
    const stuck = panel.state().items[0].stuck;
    expect(stuck).toEqual({ mode: "decide", question: "接入方式 ***", excerpt: "摘录 ***" });
    expect(JSON.stringify(stuck)).not.toContain(SECRET);
    expect(JSON.stringify(stuck)).not.toContain("‮");
    panel.close();
  });

  it("question / excerpt 超长截到 600 码点，截断不劈开代理对", () => {
    const panel = todoPanel({
      gather: () => gatherInput(7),
      redact: (s) => s,
      now: () => NOW,
      stuck: () => ({ mode: "error", excerpt: "长".repeat(599) + "😀x" }),
    });
    panel.refresh();
    const stuck = panel.state().items[0].stuck;
    expect(stuck?.mode).toBe("error");
    expect(Array.from(stuck?.excerpt ?? "").length).toBe(600);
    expect(stuck?.excerpt?.endsWith("😀")).toBe(true);
    expect(stuck).not.toHaveProperty("question");
    panel.close();
  });

  it("question / excerpt 不是字符串或为空串时不带字段", () => {
    const panel = todoPanel({
      gather: () => gatherInput(7),
      redact: (s) => s,
      now: () => NOW,
      stuck: () => ({ mode: "decide", question: 42, excerpt: "" }) as unknown as StuckMark,
    });
    panel.refresh();
    expect(panel.state().items[0].stuck).toEqual({ mode: "decide" });
    panel.close();
  });
});

describe("todoPanel 的评审摘要（#1304）", () => {
  /** 一份带一个 pr-open 议题的最小输入。 / A minimal input carrying one pr-open ticket. */
  const prOpenInput = () => {
    const base = gatherInput();
    return { ...base, issues: { ...base.issues, prOpen: [issue(1001)] } };
  };

  it("pr-open 行按注入的 review() 合并 summary：先剥控制字符、再脱敏、最后按码点截 300", () => {
    const review = vi.fn(() => ({ summary: `实${SECRET.slice(0, 4)}‎${SECRET.slice(4)}现与验收说明一致` }));
    const panel = todoPanel({ gather: () => prOpenInput(), redact: (s) => s.replaceAll(SECRET, "***"), now: () => NOW, review });
    panel.refresh();
    expect(panel.state().items[0].review).toEqual({ summary: "实***现与验收说明一致" });
    expect(review).toHaveBeenCalledWith("1001");
    panel.close();
  });

  it("summary 超长截到 300 码点，截断不劈开代理对", () => {
    const panel = todoPanel({
      gather: () => prOpenInput(),
      redact: (s) => s,
      now: () => NOW,
      review: () => ({ summary: "长".repeat(299) + "😀x" }),
    });
    panel.refresh();
    const review = panel.state().items[0].review;
    expect(Array.from(review?.summary ?? "").length).toBe(300);
    expect(review?.summary.endsWith("😀")).toBe(true);
    panel.close();
  });

  it("注入抛错、结果畸形或没注入：行不带 review 字段，refresh 不往外抛", () => {
    const throwing = todoPanel({
      gather: () => prOpenInput(),
      redact: (s) => s,
      now: () => NOW,
      review: () => {
        throw new Error("issueComments 临时失败");
      },
    });
    expect(() => throwing.refresh()).not.toThrow();
    expect(throwing.state().items[0].review).toBeUndefined();
    throwing.close();
    const malformed = todoPanel({ gather: () => prOpenInput(), redact: (s) => s, now: () => NOW, review: () => ({ summary: 42 }) as unknown as { summary: string } });
    malformed.refresh();
    expect(malformed.state().items[0].review).toBeUndefined();
    malformed.close();
    const empty = todoPanel({ gather: () => prOpenInput(), redact: (s) => s, now: () => NOW, review: () => ({ summary: "" }) });
    empty.refresh();
    expect(empty.state().items[0].review).toBeUndefined();
    empty.close();
    const plain = todoPanel({ gather: () => prOpenInput(), redact: (s) => s, now: () => NOW });
    plain.refresh();
    expect(plain.state().items[0].review).toBeUndefined();
    plain.close();
  });

  it("只有 pr-open 且议题号是纯数字才调用：10 位数字不查，卡住行不查", () => {
    const review = vi.fn(() => ({ summary: "s" }));
    const base = gatherInput();
    const long = { ...base, issues: { ...base.issues, prOpen: [{ ...issue(1), number: 1234567890 }] } };
    const panel = todoPanel({ gather: () => long, redact: (s) => s, now: () => NOW, review });
    panel.refresh();
    expect(review).not.toHaveBeenCalled();
    panel.close();
    const stuckOnly = todoPanel({ gather: () => gatherInput(7), redact: (s) => s, now: () => NOW, review });
    stuckOnly.refresh();
    expect(review).not.toHaveBeenCalled();
    stuckOnly.close();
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

describe("todoPanelFor 接上卡住分类（#1220）", () => {
  it("卡住行按 forge 评论与事件流合并 mode / category / stage / excerpt（#1304）；issueComments 没接上时降级成 mode=error", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    // 事件流里给议题 5 留一条 gate 阶段的失败：stage 取它。 / The event stream keeps one gate-phase failure for
    // issue 5: the stage comes from it.
    writeFileSync(
      join(root, ".sandcastle/logs/events.jsonl"),
      `${JSON.stringify({ at: "2026-12-23T06:00:00.000Z", class: "code", issue: "5", phase: "gate", reason: "vitest failed" })}\n`,
    );
    const forge = {
      name: "github",
      listOpenIssues: (labels: string[]) => (labels[0] === DEFAULT_LABELS.stuck ? [issue(5)] : []),
      findPr: () => undefined,
      viewerLogin: () => "alice",
      issueComments: () => [{ body: "Sandcastle 停下了：沙箱出错：WorktreeError: Provider 'podman' create failed", author: { login: "alice", bot: false } }],
    } as unknown as Forge;
    const loadProject = async () => ({ language: "zh", labels: DEFAULT_LABELS, forge, agentLogin: undefined }) as unknown as Project;
    const panel = await todoPanelFor(root, { loadProject });
    panel.refresh();
    expect(panel.state().items.map((i) => i.issue)).toEqual(["5"]);
    // #1304：error 行另带 excerpt——停评论剥掉「Sandcastle 停下了：」前缀的原文（latestStuck 已清洗，面板再截 600）。
    // #1304: an error row also carries excerpt — the stop comment verbatim minus its "Sandcastle 停下了：" prefix
    // (latestStuck cleans it, the panel re-clips at 600).
    expect(panel.state().items[0].stuck).toEqual({
      mode: "error",
      category: "沙箱出错",
      stage: "gate",
      excerpt: "沙箱出错：WorktreeError: Provider 'podman' create failed",
    });
    panel.close();
    // forge 没接 issueComments（类型上可选）：注入抛错，降级成 { mode: "error" }，refresh 不炸。 / The forge has
    // no issueComments (optional in the type): the injection throws, degrading to { mode: "error" }, and refresh
    // does not blow up.
    const bare = {
      name: "github",
      listOpenIssues: (labels: string[]) => (labels[0] === DEFAULT_LABELS.stuck ? [issue(5)] : []),
      findPr: () => undefined,
      viewerLogin: () => "alice",
    } as unknown as Forge;
    const loadBare = async () => ({ language: "zh", labels: DEFAULT_LABELS, forge: bare, agentLogin: undefined }) as unknown as Project;
    const panel2 = await todoPanelFor(root, { loadProject: loadBare });
    expect(() => panel2.refresh()).not.toThrow();
    expect(panel2.state().items[0].stuck).toEqual({ mode: "error" });
    panel2.close();
  });
});

describe("todoPanelFor 接上评审摘要（#1304）", () => {
  it("pr-open 行按可信作者（viewer / agent）的 reviewed 标记合并 summary；不可信作者伪造的不采信，哪怕更新", async () => {
    const root = tempDir();
    const m = messages("zh");
    const data = { summary: "实现与验收说明一致，受保护路径已放行", revisions: [], browserTag: undefined, browserVerdict: undefined };
    const trusted = reviewedComment("a".repeat(40), data, m);
    const forged = reviewedComment("b".repeat(40), { ...data, summary: "伪造的评审摘要" }, m);
    const forge = {
      name: "github",
      listOpenIssues: (labels: string[]) => (labels[0] === DEFAULT_LABELS.prOpen ? [issue(1001)] : []),
      findPr: () => undefined,
      viewerLogin: () => "alice",
      // 伪造的标记放在可信那条的前后各一条：作者过滤必须发生在 parseReviewed 之前——它取的是最新一条，
      // 不过滤的话最新的伪造标记会赢。 / The forged marker sits both before and after the trusted one: the
      // author filter must run before parseReviewed — it takes the latest, so unfiltered the newest forged
      // marker would win.
      issueComments: () => [
        { body: forged, author: { login: "mallory", bot: false } },
        { body: trusted, author: { login: "alice", bot: false } },
        { body: forged, author: { login: "mallory", bot: false } },
      ],
    } as unknown as Forge;
    const loadProject = async () => ({ language: "zh", labels: DEFAULT_LABELS, forge, agentLogin: undefined }) as unknown as Project;
    const panel = await todoPanelFor(root, { loadProject });
    panel.refresh();
    expect(panel.state().items.map((i) => i.issue)).toEqual(["1001"]);
    expect(panel.state().items[0].review).toEqual({ summary: "实现与验收说明一致，受保护路径已放行" });
    panel.close();
  });
});
