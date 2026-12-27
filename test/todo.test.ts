// 待办清单与 sandpipe todo（#673）：buildTodo 按四类议题（stuck / pr-open / needs-triage / main-broken）生成
// 清单——等待起点取 events.jsonl 里对应通知事件的 at、没有退回 updatedAt，超过 24 小时排前标出，范围照
// listedInScope 过滤（main-broken / flaky 仓库级豁免），renderTodo 渲染终端文本（中英），todo 命令照 promote
// 加载项目与 forge（注入假依赖）。纯函数用例照 test/usage-report.test.ts（含「英文文案」），命令用例照
// test/promote.test.ts 的 fakeLoad / fakeForge。
// The to-do list and sandpipe todo (#673): buildTodo turns the four ticket kinds (stuck / pr-open / needs-triage /
// main-broken) into one list — the waiting start comes from the matching notification event's `at` in events.jsonl,
// falling back to updatedAt, items past 24 hours sort first and get flagged, and the scope filters through
// listedInScope (main-broken / flaky exempt as repo-wide); renderTodo draws the terminal text (zh / en) and the todo
// command loads the project and forge the way promote does (fake dependencies injected). Pure-function cases follow
// test/usage-report.test.ts (the "English texts" case included), command cases promote.test.ts's fakeLoad / fakeForge.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FailureEvent } from "../src/events.ts";
import type { Forge, ForgeIssue } from "../src/forge.ts";
import { DEFAULT_LABELS, type Labels, type Project } from "../src/profile.ts";
import { parseScope } from "../src/scope.ts";
import { setTermLanguage } from "../src/term.ts";
import { buildTodo, renderTodo, renderTodoMrkdwn, todo } from "../src/todo.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-10T12:00:00.000Z");
/** 相对 NOW 偏移 offsetMs 之前的 ISO 串（updatedAt / 事件 at 用），时间全部注入、不依赖 Date.now()。 / An ISO string offsetMs before NOW (for updatedAt / event at); time is fully injected, never Date.now(). */
const iso = (offsetMs: number) => new Date(NOW - offsetMs).toISOString();

/** 造一个议题，只写 buildTodo 要读的字段。 / Make one ticket, only the fields buildTodo reads. */
const issue = (number: number, updatedAt: string, o: { labels?: string[]; assignees?: string[] } = {}): ForgeIssue => ({
  number,
  title: `标题 ${number}`,
  body: "",
  labels: o.labels ?? [],
  updatedAt,
  author: { login: "u", bot: false },
  ...(o.assignees === undefined ? {} : { assignees: o.assignees }),
});

/** 造一条失败事件（带通知），只写 buildTodo 要读的字段。 / Make one failure event (with a notify), only the fields buildTodo reads. */
const ev = (issue: string, notify: "stuck" | "leftForHuman", at: string): FailureEvent => ({
  at,
  issue,
  phase: "implement",
  class: "policy",
  reason: "r",
  notify,
});

const empty = (): Record<"stuck" | "prOpen" | "needsTriage" | "mainBroken", ForgeIssue[]> => ({
  stuck: [],
  prOpen: [],
  needsTriage: [],
  mainBroken: [],
});

beforeEach(() => {
  setTermLanguage("zh", {});
});

afterEach(() => {
  setTermLanguage("zh", {});
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe("buildTodo", () => {
  it("排序：超过 24 小时的在前，组内等待久的在前（验收标准 1、3）", () => {
    const items = buildTodo({
      issues: { ...empty(), stuck: [issue(12, iso(2 * DAY)), issue(13, iso(3 * HOUR))], prOpen: [issue(14, iso(2 * HOUR)), issue(15, iso(30 * HOUR))] },
      prs: [],
      events: [],
      now: NOW,
    });
    expect(items.map((x) => `${x.kind}#${x.issue}`)).toEqual(["stuck#12", "prOpen#15", "stuck#13", "prOpen#14"]);
    expect(items.map((x) => x.overdue)).toEqual([true, true, false, false]);
  });

  it("同一个议题同时带 stuck 和 pr-open 时两项都列（要人做的动作不同）（验收标准 1）", () => {
    const items = buildTodo({ issues: { ...empty(), stuck: [issue(7, iso(HOUR))], prOpen: [issue(7, iso(HOUR))] }, prs: [], events: [], now: NOW });
    expect(items.map((x) => x.kind)).toEqual(["stuck", "prOpen"]);
  });

  it("24 小时标记：23 小时不标、25 小时标（验收标准 1、3）", () => {
    const items = buildTodo({ issues: { ...empty(), stuck: [issue(1, iso(23 * HOUR)), issue(2, iso(25 * HOUR))] }, prs: [], events: [], now: NOW });
    const byIssue = new Map(items.map((i) => [i.issue, i] as const));
    expect(byIssue.get("1")!.overdue).toBe(false);
    expect(byIssue.get("2")!.overdue).toBe(true);
  });

  it("等待起点：stuck 取最后一条 notify=stuck 事件、pr-open 取 leftForHuman，事件优先于 updatedAt（验收标准 1）", () => {
    const items = buildTodo({
      issues: { ...empty(), stuck: [issue(1, iso(HOUR))], prOpen: [issue(2, iso(HOUR))] },
      prs: [],
      events: [ev("1", "stuck", iso(5 * HOUR)), ev("1", "stuck", iso(2 * HOUR)), ev("2", "leftForHuman", iso(10 * HOUR)), ev("9", "stuck", iso(HOUR))],
      now: NOW,
    });
    // 议题 1 两条 stuck 事件取最后一条（2 小时前），不是第一条也不是 updatedAt 的 1 小时前。
    // Ticket 1 has two stuck events: the last one (2h ago) wins — neither the first nor updatedAt's 1h ago.
    expect(items.find((i) => i.issue === "1")!.waitedMs).toBe(2 * HOUR);
    // 议题 2 只认 leftForHuman，不拿其他议题或别类的事件。 / Ticket 2 honours leftForHuman only — never another ticket's or another kind's event.
    expect(items.find((i) => i.issue === "2")!.waitedMs).toBe(10 * HOUR);
  });

  it("没有事件退回 updatedAt（needs-triage、main-broken 永远没有事件，别的类型的事件也不用）（验收标准 1）", () => {
    const items = buildTodo({
      issues: { ...empty(), stuck: [issue(1, iso(4 * HOUR))], needsTriage: [issue(3, iso(90 * HOUR))], mainBroken: [issue(4, iso(50 * HOUR))] },
      prs: [],
      events: [ev("3", "stuck", iso(HOUR)), ev("4", "leftForHuman", iso(HOUR))],
      now: NOW,
    });
    expect(items.find((i) => i.issue === "1")!.waitedMs).toBe(4 * HOUR);
    expect(items.find((i) => i.issue === "3")!.waitedMs).toBe(90 * HOUR);
    expect(items.find((i) => i.issue === "3")!.overdue).toBe(true);
    expect(items.find((i) => i.issue === "4")!.waitedMs).toBe(50 * HOUR);
  });

  it("范围：范围外的议题不出现，没指派的议题仍在，带仓库级标签的议题不受范围限制（自定义标签名经 repoWideLabels 传入）（验收标准 1）", () => {
    const issues = {
      ...empty(),
      stuck: [issue(1, iso(HOUR), { assignees: ["bob"] }), issue(2, iso(HOUR)), issue(3, iso(HOUR), { labels: ["flaky"], assignees: ["bob"] })],
      mainBroken: [issue(4, iso(HOUR), { labels: ["sandcastle:main-broken"], assignees: ["bob"] }), issue(5, iso(HOUR), { labels: ["x:main-broken"], assignees: ["bob"] })],
    };
    const custom = buildTodo({ issues, prs: [], events: [], now: NOW, scope: parseScope("assignee:alice"), repoWideLabels: ["sandcastle:main-broken", "flaky", "x:main-broken"] });
    expect(custom.map((i) => i.issue)).toEqual(["2", "3", "4", "5"]);
    // 不传 repoWideLabels 时用默认标签名：x:main-broken 不算仓库级，照范围过滤掉。
    // Without repoWideLabels the default names apply: x:main-broken isn't repo-wide and stays scope-filtered.
    const defaults = buildTodo({ issues, prs: [], events: [], now: NOW, scope: parseScope("assignee:alice") });
    expect(defaults.map((i) => i.issue)).toEqual(["2", "3", "4"]);
  });

  it("pr-open 项按分支 sandcastle/issue-<n> 对上 PR、带 prUrl 生成的链接，对不上不显示 PR（验收标准 1）", () => {
    const items = buildTodo({
      issues: { ...empty(), prOpen: [issue(5, iso(HOUR)), issue(6, iso(HOUR))] },
      prs: [{ id: "901", branch: "sandcastle/issue-5" }, { id: "902", branch: "sandcastle/issue-99" }],
      events: [],
      now: NOW,
      issueUrl: (id) => (id === "5" ? "https://x/issues/5" : undefined),
      prUrl: (prId, issueId) => (prId === "901" && issueId === "5" ? "https://x/pull/901" : undefined),
    });
    const five = items.find((i) => i.issue === "5")!;
    expect(five.url).toBe("https://x/issues/5");
    expect(five.pr).toEqual({ id: "901", url: "https://x/pull/901" });
    expect(items.find((i) => i.issue === "6")!.pr).toBeUndefined();
  });

  it("只传 issueUrl、不传 prUrl 时 PR 不带链接（issueUrl 不用来生成 PR 链接）（验收标准 1）", () => {
    const items = buildTodo({
      issues: { ...empty(), prOpen: [issue(5, iso(HOUR))] },
      prs: [{ id: "901", branch: "sandcastle/issue-5" }],
      events: [],
      now: NOW,
      issueUrl: (id) => `https://x/issues/${id}`,
    });
    expect(items[0]!.url).toBe("https://x/issues/5");
    expect(items[0]!.pr).toEqual({ id: "901" });
    expect(items[0]!.pr!.url).toBeUndefined();
  });
});

describe("renderTodo", () => {
  it("空清单：中文「没有等人处理的事」（验收标准 2、3）", () => {
    expect(renderTodo([])).toBe("没有等人处理的事");
  });

  it("渲染：每项一行，含标记、类别、#n 标题、链接、动作、等了多久（验收标准 2、3）", () => {
    const text = renderTodo([
      { kind: "stuck", issue: "12", title: "修复登录", url: "https://x/issues/12", waitedMs: 2 * DAY, overdue: true },
      { kind: "prOpen", issue: "13", title: "实现 X", pr: { id: "901", url: "https://x/issues/901" }, waitedMs: 3 * HOUR, overdue: false },
    ]);
    const lines = text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("⚠ 超过 24 小时");
    expect(lines[0]).toContain("卡住");
    expect(lines[0]).toContain("#12 修复登录");
    expect(lines[0]).toContain("https://x/issues/12");
    expect(lines[0]).toContain("去掉 sandcastle:stuck");
    expect(lines[0]).toContain("等了 2 天");
    expect(lines[1]).not.toContain("超过 24 小时");
    expect(lines[1]).toContain("等审 PR");
    expect(lines[1]).toContain("#13 实现 X");
    expect(lines[1]).toContain("PR #901");
    expect(lines[1]).toContain("https://x/issues/901");
    expect(lines[1]).toContain("审核并合并 PR");
    expect(lines[1]).toContain("等了 3 小时");
  });

  it("议题标题里的控制字符（含 TAB / LF / CR）压成空格，不伪造清单条目", () => {
    const text = renderTodo([
      { kind: "stuck", issue: "1", title: "标题A\nB\tC\rD", waitedMs: HOUR, overdue: false },
      { kind: "prOpen", issue: "2", title: "T", waitedMs: HOUR, overdue: false },
    ]);
    expect(text.split("\n")).toHaveLength(2);
    expect(text).toContain("#1 标题A B C D");
  });

  it("英文文案：空清单、类别、动作、超时标记、等待时长都是英文", () => {
    setTermLanguage("en", {});
    expect(renderTodo([])).toBe("Nothing is waiting on you");
    const text = renderTodo([
      { kind: "stuck", issue: "12", title: "Fix login", waitedMs: 25 * HOUR, overdue: true },
      { kind: "needsTriage", issue: "3", title: "T", waitedMs: 30 * MIN, overdue: false },
    ]);
    expect(text).toContain("⚠ over 24h");
    expect(text).toContain("stuck");
    expect(text).toContain("remove sandcastle:stuck");
    expect(text).toContain("waited 1d");
    expect(text).toContain("needs triage");
    expect(text).toContain("waited 30 min");
    setTermLanguage("zh", {});
  });
});

describe("renderTodoMrkdwn", () => {
  it("每项一行：超过 24 小时的整行用 *…* 加粗、没有 ⚠ 标记，没超的不带 *（#700 验收标准 1）", () => {
    const text = renderTodoMrkdwn([
      { kind: "stuck", issue: "12", title: "修复登录", url: "https://x/issues/12", waitedMs: 2 * DAY, overdue: true },
      { kind: "prOpen", issue: "13", title: "实现 X", pr: { id: "901", url: "https://x/issues/901" }, waitedMs: 3 * HOUR, overdue: false },
    ]);
    const lines = text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0].startsWith("*")).toBe(true);
    expect(lines[0].endsWith("*")).toBe(true);
    expect(lines[0]).not.toContain("⚠");
    expect(lines[0]).toContain("卡住");
    expect(lines[0]).toContain("#12 修复登录");
    // 链接只放裸 URL：< > & 会被 notify.ts 转义，Slack 的 <url|文字> 语法写不出来。
    // Links are bare URLs only: < > & get escaped by notify.ts, so Slack's <url|text> syntax can't be written.
    expect(lines[0]).toContain("https://x/issues/12");
    expect(lines[0]).toContain("去掉 sandcastle:stuck");
    expect(lines[0]).toContain("等了 2 天");
    expect(lines[1]).not.toContain("*");
    expect(lines[1]).toContain("等审 PR");
    expect(lines[1]).toContain("#13 实现 X");
    expect(lines[1]).toContain("PR #901");
    expect(lines[1]).toContain("审核并合并 PR");
    expect(lines[1]).toContain("等了 3 小时");
  });

  it("空清单返回空串（调用方不发空汇总）", () => {
    expect(renderTodoMrkdwn([])).toBe("");
  });

  it("英文文案：加粗行和不加粗行都是英文", () => {
    setTermLanguage("en", {});
    const text = renderTodoMrkdwn([
      { kind: "stuck", issue: "12", title: "Fix login", waitedMs: 25 * HOUR, overdue: true },
      { kind: "needsTriage", issue: "3", title: "T", waitedMs: 30 * MIN, overdue: false },
    ]);
    const lines = text.split("\n");
    expect(lines[0]).toBe("*stuck · #12 Fix login · read the ticket's comments, decide, then remove sandcastle:stuck and ready-for-human · waited 1d*");
    expect(lines[1]).toContain("needs triage");
    expect(lines[1]).toContain("waited 30 min");
    setTermLanguage("zh", {});
  });
});

describe("todo 命令", () => {
  /** 假项目配置：todo 只读 language / labels（forge 走注入）。 / A fake project config: todo reads only language / labels (the forge comes injected). */
  const fakeLoad = (labels: Partial<Labels> = {}) =>
    async () => ({ language: "zh", labels: { ...DEFAULT_LABELS, ...labels } }) as unknown as Project;

  type ForgeSetup = {
    /** 按标签名（逗号连接）给 listOpenIssues 的返回。 / What listOpenIssues returns, keyed by the joined label names. */
    issues?: Record<string, ForgeIssue[]>;
    /** listOpenPrs 的返回；缺省键表示 forge 没有这个方法。 / listOpenPrs's return; omitting the key means the forge lacks the method. */
    openPrs?: { id: string; branch: string }[];
    /** findPr 的返回表（没有 listOpenPrs 时的回退路径）。 / findPr's answers (the fallback path without listOpenPrs). */
    findPr?: Record<string, string | undefined>;
    viewer?: string;
    issueUrl?: (id: string) => string | undefined;
    /** forge 名（缺省 "github"）：只有 GitHub 上 PR 带链接。 / The forge name ("github" by default): only on GitHub does a PR get a link. */
    name?: string;
  };

  /** 只实现 todo 会调到的读方法的假 forge（写方法一概没有——todo 只读）。 / A fake forge implementing only the read methods todo calls (no write methods at all — todo is read-only). */
  function fakeForge(setup: ForgeSetup = {}) {
    return {
      name: setup.name ?? "github",
      listOpenIssues: (labels: string[]) => setup.issues?.[labels.join(",")] ?? [],
      ...(setup.openPrs === undefined ? {} : { listOpenPrs: () => setup.openPrs! }),
      findPr: (branch: string) => setup.findPr?.[branch],
      viewerLogin: () => setup.viewer ?? "alice",
      ...(setup.issueUrl === undefined ? {} : { issueUrl: setup.issueUrl }),
    } as unknown as Forge;
  }

  const printed = () => vi.spyOn(console, "log").mockImplementation(() => {}).mock;

  it("四类各查一次对应标签的 open 议题、渲染到终端并返回 items（验收标准 2）", async () => {
    const spy = printed();
    const forge = fakeForge({
      issues: {
        "sandcastle:stuck": [issue(12, iso(2 * DAY))],
        "sandcastle:pr-open": [issue(13, iso(HOUR))],
        "sandcastle:main-broken": [issue(14, iso(30 * MIN), { labels: ["sandcastle:main-broken"] })],
      },
      openPrs: [{ id: "901", branch: "sandcastle/issue-13" }],
      issueUrl: (id) => `https://x/issues/${id}`,
    });
    const root = mkdtempSync(join(tmpdir(), "todo-"));
    try {
      const items = await todo([], { forge, loadProject: fakeLoad(), root, now: NOW });
      expect(items.map((i) => `${i.kind}#${i.issue}`)).toEqual(["stuck#12", "prOpen#13", "mainBroken#14"]);
      expect(items.find((i) => i.issue === "13")!.pr).toEqual({ id: "901", url: "https://x/pull/901" });
      const text = spy.calls.map((c) => c.join(" ")).join("\n");
      expect(text).toContain("⚠ 超过 24 小时");
      expect(text).toContain("#12 标题 12");
      expect(text).toContain("#14 标题 14");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("清单空时打印「没有等人处理的事」、返回空数组（验收标准 2、3）", async () => {
    const spy = printed();
    const root = mkdtempSync(join(tmpdir(), "todo-"));
    try {
      const items = await todo([], { forge: fakeForge(), loadProject: fakeLoad(), root, now: NOW });
      expect(items).toEqual([]);
      expect(spy.calls.map((c) => c.join(" ")).join("\n")).toBe("没有等人处理的事");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forge 没有 listOpenPrs 时逐张 findPr 对上 PR，取不到的议题不显示 PR（验收标准 2）", async () => {
    printed();
    const forge = fakeForge({
      issues: { "sandcastle:pr-open": [issue(13, iso(HOUR)), issue(15, iso(HOUR))] },
      findPr: { "sandcastle/issue-13": "901", "sandcastle/issue-15": undefined },
    });
    const items = await todo([], { forge, loadProject: fakeLoad(), root: mkdtempSync(join(tmpdir(), "todo-")), now: NOW });
    expect(items.find((i) => i.issue === "13")!.pr?.id).toBe("901");
    expect(items.find((i) => i.issue === "15")!.pr).toBeUndefined();
  });

  it("GitLab 上 PR 链接从议题链接改写成 /-/merge_requests/<MR 号>（MR 和 issue 是两套编号，改写只认/-/issues/<本议题号> 结尾）（验收标准 1、2）", async () => {
    printed();
    const forge = fakeForge({
      name: "gitlab",
      issues: { "sandcastle:pr-open": [issue(13, iso(HOUR))] },
      findPr: { "sandcastle/issue-13": "9" },
      issueUrl: (id) => `https://gl/x/-/issues/${id}`,
    });
    const root = mkdtempSync(join(tmpdir(), "todo-"));
    try {
      const items = await todo([], { forge, loadProject: fakeLoad(), root, now: NOW });
      const pr = items.find((i) => i.kind === "prOpen")!;
      expect(pr.url).toBe("https://gl/x/-/issues/13");
      expect(pr.pr).toEqual({ id: "9", url: "https://gl/x/-/merge_requests/9" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("issueUrl 取不到、或结尾不是本议题号时改写不出 PR 链接，PR 只带编号不带 url（兜底 PR #n 不当 url 塞）（验收标准 2）", async () => {
    printed();
    for (const issueUrl of [undefined, () => `https://x/repo/issues/13/files`, () => `https://x/issues/${Number.MAX_SAFE_INTEGER}`]) {
      const forge = fakeForge({
        issues: { "sandcastle:pr-open": [issue(13, iso(HOUR))] },
        findPr: { "sandcastle/issue-13": "901" },
        ...(issueUrl === undefined ? {} : { issueUrl }),
      });
      const root = mkdtempSync(join(tmpdir(), "todo-"));
      try {
        const items = await todo([], { forge, loadProject: fakeLoad(), root, now: NOW });
        const pr = items.find((i) => i.kind === "prOpen")!;
        expect(pr.pr).toEqual({ id: "901" });
        expect(pr.pr!.url).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("events.jsonl 里的事件做等待起点（没有文件退回 updatedAt）（验收标准 2）", async () => {
    printed();
    const root = mkdtempSync(join(tmpdir(), "todo-"));
    try {
      mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
      writeFileSync(join(root, ".sandcastle/logs/events.jsonl"), `${JSON.stringify(ev("12", "stuck", iso(2 * HOUR)))}\n`);
      const forge = fakeForge({ issues: { "sandcastle:stuck": [issue(12, iso(HOUR))] } });
      const items = await todo([], { forge, loadProject: fakeLoad(), root, now: NOW });
      expect(items[0]!.waitedMs).toBe(2 * HOUR);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--scope 过滤范围外的议题（assignee:@me 换成本机登录账号）（验收标准 2）", async () => {
    printed();
    const forge = fakeForge({
      issues: {
        "sandcastle:stuck": [issue(1, iso(HOUR), { assignees: ["bob"] }), issue(2, iso(HOUR))],
      },
      viewer: "alice",
    });
    const items = await todo(["--scope", "assignee:@me"], { forge, loadProject: fakeLoad(), root: mkdtempSync(join(tmpdir(), "todo-")), now: NOW });
    expect(items.map((i) => i.issue)).toEqual(["2"]);
  });
});
