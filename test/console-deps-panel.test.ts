// 依赖面板（控制台二期 C4b，#1066）：depsPanel 每 2 分钟（可注入）调一次 gather、经 depsLayout 折成整图加每个
// 父议题的子图缓存进 state——创建时不自动首拉（ui 在打印链接后用 setImmediate 触发）；refresh 成功整体替换
// issues / views、标题先脱敏再截 200 并清掉 error；失败与待办面板相反：issues / views 清空（不拿旧图冒充新
// 数据）、原因脱敏并截到 300 写进 error、不往外抛；返回值不是数组 / 议题号不是正整数 / state 不在四态里都走
// error（fail-closed）；state() 只读缓存；close() 清掉定时器。depsPanelFor 带假 forge：范围懒解析、picked
// 标签列议题、Blocked by / Parent 解析、stuck / ready-for-human → action、pr-open → review（压过 blocked、被
// stuck 压）、列表内 blocker → blocked。时钟全部注入，用假定时器推进。
// The deps panel (console phase 2 C4b, #1066): depsPanel calls gather once every 2 minutes (injectable) and folds
// the rows through depsLayout into the whole graph plus one subgraph per parent, cached in state — no first pull at
// construction (ui triggers it with setImmediate after printing the link); a successful refresh replaces issues /
// views wholesale, redacts then caps titles at 200 and clears the error; a failed one — opposite to the to-do panel —
// empties issues / views (the old graph never poses as fresh data), redacts the reason, caps it at 300 into error and
// never rethrows; a non-array return, a non-positive-integer issue number or a state outside the five all land in
// error (fail-closed); state() only reads the cache; close() clears the timer. depsPanelFor with a fake forge: lazy
// scope resolution, listing on the picked label, Blocked by / Parent parsing, stuck / ready-for-human → action,
// pr-open → review (over blocked, under stuck), an in-list blocker → blocked. The clock is injected and fake timers
// drive the interval.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { depsPanel, depsPanelFor } from "../src/console/deps-panel.ts";
import type { DepsIssue } from "../src/console/deps-graph.ts";
import type { Forge, ForgeIssue } from "../src/forge.ts";
import { DEFAULT_LABELS, type Project } from "../src/profile.ts";
import { setTermLanguage } from "../src/term.ts";

const NOW = Date.parse("2026-12-23T07:00:00.000Z");
/** 假秘密：失败原因和标题里的值，断言脱敏后带不出去。 / A fake secret inside failure reasons and titles, asserted gone after redaction. */
const SECRET = "deps-e2e-secret-9932";

/** 造一行依赖图输入。 / Make one dependency-graph input row. */
const dep = (number: number, overrides: Partial<DepsIssue> = {}): DepsIssue => ({
  number,
  title: `标题 ${number}`,
  state: "queued",
  blockers: [],
  ...overrides,
});

/** 造一个议题（depsPanelFor 的假 forge 用）。 / Make one ticket (for depsPanelFor's fake forge). */
const issue = (number: number, body = "", labels: string[] = []): ForgeIssue => ({
  number,
  title: `标题 ${number}`,
  body,
  labels,
  updatedAt: new Date(NOW - 60_000).toISOString(),
  author: { login: "u", bot: false },
  assignees: [],
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("depsPanel", () => {
  it("创建时不拉平台；refresh() 调一次 gather，issues / views / fetchedAt 进缓存，views[0] 是整图（#1066 验收标准的首拉）", () => {
    const gather = vi.fn(() => [dep(1), dep(2, { state: "blocked", blockers: [1] })]);
    const panel = depsPanel({ gather, redact: (s) => s, now: () => NOW });
    expect(gather).not.toHaveBeenCalled();
    expect(panel.state().fetchedAt).toBeNull();
    expect(panel.state().issues).toEqual([]);
    panel.refresh();
    expect(gather).toHaveBeenCalledTimes(1);
    expect(panel.state().issues.map((i) => i.number)).toEqual([1, 2]);
    expect(panel.state().fetchedAt).toBe(new Date(NOW).toISOString());
    expect(panel.state().error).toBeUndefined();
    // views[0] 是整图（parent null），没有父议题时只有这一项。 / views[0] is the whole graph (parent null); without
    // parents it is the only one.
    expect(panel.state().views).toHaveLength(1);
    expect(panel.state().views[0].parent).toBeNull();
    expect(panel.state().views[0].layout.nodes.map((n) => n.number)).toEqual([1, 2]);
    expect(panel.state().views[0].layout.edges).toEqual([{ from: 1, to: 2, kind: "blocked" }]);
    panel.close();
  });

  it("2 分钟内反复取快照只调一次平台；到 120 秒下一次拉（假时钟，不进每 2 秒的 SSE 循环）", () => {
    const gather = vi.fn(() => [dep(1)]);
    const panel = depsPanel({ gather, redact: (s) => s, now: () => NOW });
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

  it("第二次拉取失败：issues / views 清空不冒充新数据（fetchedAt 仍是上次成功的时刻），error 脱敏且不往外抛；再成功清掉 error", () => {
    const gather = vi.fn(() => [dep(7)]);
    const panel = depsPanel({ gather, redact: (s) => s.replaceAll(SECRET, "***"), now: () => NOW });
    panel.refresh();
    const before = panel.state();
    expect(before.error).toBeUndefined();
    // mockImplementationOnce 从下一次调用起按序消费：第二次抛、第三次给新清单。 / mockImplementationOnce is
    // consumed in order from the next call: the second pull throws, the third returns a fresh list.
    gather.mockImplementationOnce(() => {
      throw new Error(`列议题失败 ${SECRET}`);
    }).mockImplementationOnce(() => [dep(9)]);
    expect(() => panel.refresh()).not.toThrow();
    const after = panel.state();
    expect(after.issues).toEqual([]);
    expect(after.views).toEqual([]);
    expect(after.fetchedAt).toBe(before.fetchedAt);
    expect(after.error).toBe("列议题失败 ***");
    expect(after.error).not.toContain(SECRET);
    panel.refresh();
    expect(panel.state().error).toBeUndefined();
    expect(panel.state().issues.map((i) => i.number)).toEqual([9]);
    panel.close();
  });

  it("标题先脱敏再截 200，views 里的节点标题和 issues 同源（#1066 验收标准）", () => {
    const long = "x".repeat(300);
    const panel = depsPanel({
      gather: () => [dep(1, { title: `机密 ${SECRET}` }), dep(2, { title: long })],
      redact: (s) => s.replaceAll(SECRET, "***"),
      now: () => NOW,
    });
    panel.refresh();
    const [first, second] = panel.state().issues;
    expect(first.title).toBe("机密 ***");
    expect(first.title).not.toContain(SECRET);
    expect(second.title).toHaveLength(200);
    // 布局的节点标题吃同一份清洗后的行。 / Layout node titles consume those same cleaned rows.
    expect(panel.state().views[0].layout.nodes.map((n) => n.title)).toEqual(["机密 ***", second.title]);
    panel.close();
  });

  it("有父议题时 views 每个 parents 里的父议题各多一项，子图是该父议题及其子孙", () => {
    // 3 是 2 的父议题（2 有 Parent 段指向 3，deps-graph 只认 parent 字段）。 / 3 is 2's parent (2 carries a Parent
    // section pointing at 3; deps-graph only reads the parent field).
    const panel = depsPanel({
      gather: () => [
        dep(1, { state: "blocked", blockers: [2] }),
        dep(2, { state: "blocked", blockers: [1], parent: 3 }),
        dep(3),
      ],
      redact: (s) => s,
      now: () => NOW,
    });
    panel.refresh();
    expect(panel.state().views).toHaveLength(2);
    expect(panel.state().views[1].parent).toBe(3);
    // 子图只留 3 及其子孙 2（blocker 1 不在子集里，不出边）。 / The subgraph keeps 3 and its descendant 2 (blocker 1
    // is outside the subset, no edge).
    expect(panel.state().views[1].layout.nodes.map((n) => n.number)).toEqual([3, 2]);
    panel.close();
  });

  it("返回值不是数组、议题号不是正整数、blockers 不是列表、state 不在五态里：都走 error 不进快照（fail-closed）", () => {
    for (const bad of ["nope", [dep(1, { number: 0 })], [dep(1, { number: -3 })], [dep(1, { number: 1.5 })], [{ ...dep(1), blockers: 1 }], [{ ...dep(1), state: "unknown" }]] as unknown[]) {
      const panel = depsPanel({ gather: () => bad as DepsIssue[], redact: (s) => s, now: () => NOW });
      panel.refresh();
      expect(panel.state().error, JSON.stringify(bad)).toBeTruthy();
      expect(panel.state().issues).toEqual([]);
      expect(panel.state().views).toEqual([]);
      panel.close();
    }
  });

  it("state review 在白名单里：PR 已开等审的议题不再被当畸形数据、整图报「拉取失败」（#1157）", () => {
    const panel = depsPanel({ gather: () => [dep(1, { state: "review" })], redact: (s) => s, now: () => NOW });
    panel.refresh();
    expect(panel.state().error).toBeUndefined();
    expect(panel.state().issues).toEqual([dep(1, { state: "review" })]);
    panel.close();
  });

  it("labels 不是字符串列表时整键丢掉、不算畸形数据（fail-closed 但不炸整图）；是列表时逐条按固定顺序清洗、去重、截 40、最多 3 条（#1302 验收标准 2）", () => {
    for (const bad of ["不是列表", ["界面", 3], [null]] as unknown[]) {
      const panel = depsPanel({ gather: () => [{ ...dep(1), labels: bad } as unknown as DepsIssue, dep(2)], redact: (s) => s, now: () => NOW });
      panel.refresh();
      expect(panel.state().error, JSON.stringify(bad)).toBeUndefined();
      expect(panel.state().issues.map((i) => i.number)).toEqual([1, 2]);
      expect(panel.state().issues[0].labels).toBeUndefined();
      panel.close();
    }
    const panel = depsPanel({ gather: () => [dep(1, { labels: [`左\u202e右\u0007 ${SECRET}`, "重复", "x".repeat(60), "界面", "性能"] })], redact: (s) => s.replaceAll(SECRET, "***"), now: () => NOW });
    panel.refresh();
    // 清洗（剥控制字符、脱敏、截 40）、去重、最多 3 条。 / Cleaned (control characters stripped, masked, clipped
    // at 40), deduped, at most 3.
    expect(panel.state().issues[0].labels).toEqual([`左右 ***`, "重复", "x".repeat(40)]);
    panel.close();
  });

  it("error 截到 300 字符，超长原因不会整段进页面", () => {
    const panel = depsPanel({
      gather: () => {
        throw new Error("y".repeat(500));
      },
      redact: (s) => s,
      now: () => NOW,
    });
    expect(() => panel.refresh()).not.toThrow();
    expect(panel.state().error).toHaveLength(300);
    panel.close();
  });

  it("标题和 error 里的 U+202E 都被去掉，其余文字顺序不变（#1086 验收标准 2）", () => {
    // 标题路径：sanitizeText 剥掉双向控制符，views 里的节点标题同源。 / The title path: sanitizeText strips the
    // bidi control, and the node titles in views share the same source.
    const panel = depsPanel({ gather: () => [dep(1, { title: "左\u202E右" })], redact: (s) => s, now: () => NOW });
    panel.refresh();
    expect(panel.state().issues[0].title).toBe("左右");
    expect(panel.state().views[0].layout.nodes[0].title).toBe("左右");
    panel.close();
    // error 路径：失败原因同样剥掉双向控制符。 / The error path: the failure reason strips the bidi control too.
    const failing = depsPanel({
      gather: () => {
        throw new Error("列议题\u202E失败");
      },
      redact: (s) => s,
      now: () => NOW,
    });
    failing.refresh();
    expect(failing.state().error).toBe("列议题失败");
    failing.close();
  });

  it("秘密被 ANSI 颜色码劈成两半也脱得掉：先剥控制字符再脱敏，error 不带秘密原值（#1089 评审）", () => {
    // ANSI 颜色码包住 token 的一段：redact 按原值匹配认不出来，先剥掉转义序列才能按干净文本匹配；顺序反了
    // 剥完拼回的完整秘密会进快照。 / An ANSI color code wraps part of the token: matching on the raw value never
    // recognizes it, so the escape sequences go first and redact matches the clean text; the other order would let
    // the reassembled secret into the snapshot.
    const panel = depsPanel({
      gather: () => {
        throw new Error(`列议题失败 ${SECRET.slice(0, 5)}\u001b[31m${SECRET.slice(5)}\u001b[39m`);
      },
      redact: (s) => s.replaceAll(SECRET, "***"),
      now: () => NOW,
    });
    panel.refresh();
    expect(panel.state().error).toBe("列议题失败 ***");
    expect(panel.state().error).not.toContain(SECRET);
    panel.close();
  });

  it("close() 之后定时器不再触发拉取", () => {
    const gather = vi.fn(() => [dep(1)]);
    const panel = depsPanel({ gather, redact: (s) => s, now: () => NOW });
    panel.close();
    vi.advanceTimersByTime(10 * 120_000);
    expect(gather).not.toHaveBeenCalled();
  });
});

describe("depsPanelFor", () => {
  it("范围在 gather 里懒解析：建面板不连 forge，picked 标签传给 listOpenIssues，viewerLogin 失败只算这一次，下一次 refresh 恢复", async () => {
    const prev = process.env.SANDCASTLE_SCOPE;
    process.env.SANDCASTLE_SCOPE = "assignee:@me";
    const viewerLogin = vi.fn<() => string>(() => {
      throw new Error("gh api user 临时失败");
    });
    // 假 forge：只给面板会调到的读方法；议题指派给 alice，范围 @me 解析成 alice 后应留下。 / A fake forge with only
    // the read methods the panel calls; the ticket is assigned to alice, so it stays once @me resolves to alice.
    const listOpenIssues = vi.fn((labels: string[]) => (labels[0] === DEFAULT_LABELS.picked ? [{ ...issue(5), assignees: ["alice"] }] : []));
    const forge = {
      name: "github",
      listOpenIssues,
      findPr: () => undefined,
      viewerLogin,
    } as unknown as Forge;
    const loadProject = async () => ({ language: "zh", labels: DEFAULT_LABELS, forge }) as unknown as Project;
    try {
      const panel = await depsPanelFor(process.cwd(), { loadProject });
      expect(viewerLogin).not.toHaveBeenCalled();
      expect(listOpenIssues).not.toHaveBeenCalled();
      panel.refresh();
      expect(panel.state().error).toContain("gh api user 临时失败");
      expect(panel.state().fetchedAt).toBeNull();
      viewerLogin.mockImplementation(() => "alice");
      panel.refresh();
      expect(panel.state().error).toBeUndefined();
      expect(listOpenIssues).toHaveBeenCalledWith([DEFAULT_LABELS.picked]);
      expect(panel.state().issues.map((i) => i.number)).toEqual([5]);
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

  it("Blocked by / Parent 解析与状态：stuck / ready-for-human → action（压过 blocked），pr-open → review（压过 blocked、被 stuck 压），列表内 blocker → blocked，列表外不算，其余 queued", async () => {
    const prev = process.env.SANDCASTLE_SCOPE;
    // 显式给空串：进程环境或 .sandcastle/.env 里恰好设了范围时也不误伤这条用例（rawScope 先认进程环境）。
    // An explicit empty string: the case stays intact even when the process env or .sandcastle/.env happens to set
    // a scope (rawScope reads the process env first).
    process.env.SANDCASTLE_SCOPE = "";
    const forge = {
      name: "github",
      listOpenIssues: (labels: string[]) =>
        labels[0] === DEFAULT_LABELS.picked
          ? [
              issue(1, "## Blocked by\n- #2", [DEFAULT_LABELS.stuck]),
              issue(2, "## Blocked by\n- #1\n\n## Parent\n- #3", []),
              issue(3, "## Split into\n- [ ] #2", []),
              issue(4, "", [DEFAULT_LABELS.readyForHuman]),
              issue(5, "## Blocked by\n- #999", []),
              issue(6, "", []),
              // pr-open（#1157）：只带 pr-open → review；stuck + pr-open 仍 action；pr-open + 列表内 blocker 仍 review。
              // pr-open (#1157): pr-open alone → review; stuck + pr-open stays action; pr-open with an in-list
              // blocker stays review.
              issue(7, "", [DEFAULT_LABELS.prOpen]),
              issue(8, "", [DEFAULT_LABELS.stuck, DEFAULT_LABELS.prOpen]),
              issue(9, "## Blocked by\n- #2", [DEFAULT_LABELS.prOpen]),
            ]
          : [],
      findPr: () => undefined,
      viewerLogin: () => "u",
    } as unknown as Forge;
    const loadProject = async () => ({ language: "zh", labels: DEFAULT_LABELS, forge }) as unknown as Project;
    try {
      const panel = await depsPanelFor(process.cwd(), { loadProject });
      panel.refresh();
      expect(panel.state().error).toBeUndefined();
      const rows = new Map(panel.state().issues.map((i) => [i.number, i]));
      expect(panel.state().issues).toHaveLength(9);
      expect(rows.get(1)?.state).toBe("action");
      expect(rows.get(2)).toMatchObject({ state: "blocked", blockers: [1], parent: 3 });
      expect(rows.get(3)?.state).toBe("queued");
      expect(rows.get(4)?.state).toBe("action");
      expect(rows.get(5)).toMatchObject({ state: "queued", blockers: [999] });
      expect(rows.get(6)?.state).toBe("queued");
      expect(rows.get(7)?.state).toBe("review");
      expect(rows.get(8)?.state).toBe("action");
      expect(rows.get(9)).toMatchObject({ state: "review", blockers: [2] });
      // views：整图加父议题 3 的子图。 / views: the whole graph plus parent 3's subgraph.
      expect(panel.state().views.map((v) => v.parent)).toEqual([null, 3]);
      panel.close();
    } finally {
      if (prev === undefined) delete process.env.SANDCASTLE_SCOPE;
      else process.env.SANDCASTLE_SCOPE = prev;
      setTermLanguage("zh", {});
    }
  });

  it("loadProject 失败不退出：面板照建，gather 抛出原因，第一次 refresh 写进 error（页面显示「拉取失败」的来源）", async () => {
    const panel = await depsPanelFor(process.cwd(), {
      loadProject: async () => {
        throw new Error(`配置读不到 ${SECRET}`);
      },
    });
    panel.refresh();
    expect(panel.state().error).toContain(`配置读不到 ${SECRET}`);
    expect(panel.state().fetchedAt).toBeNull();
    panel.close();
  });

  it("议题行带类型标签（#1302 验收标准 2）：管线状态类标签筛掉（项目配置值、triage 词汇、needs- 前缀、sandcastle: / branch: 前缀），去重后最多 3 条", async () => {
    const prev = process.env.SANDCASTLE_SCOPE;
    process.env.SANDCASTLE_SCOPE = "";
    // 议题 1 的标签里混了：picked 本身（配置值，算管线状态）、四条类型标签、stuck（sandcastle: 前缀）、
    // triage 词汇与 needs- 前缀、branch: 前缀——筛完只剩「界面 / 性能 / 文档」三条。议题 2 验去重与清洗。
    // / Issue 1's labels mix the picked label itself (a configured value, a pipeline state), four type labels,
    // stuck (sandcastle: prefix), the triage vocabulary and the needs- prefix, and a branch: prefix — only
    // 界面 / 性能 / 文档 survive. Issue 2 checks dedup and cleaning.
    const forge = {
      name: "github",
      listOpenIssues: (labels: string[]) =>
        labels[0] === DEFAULT_LABELS.picked
          ? [
              issue(1, "", [DEFAULT_LABELS.picked, "界面", "性能", "文档", "逻辑", DEFAULT_LABELS.stuck, "ready-for-agent", "ready-for-human", "wontfix", "needs-info", "branch:sandbox/issue-1"]),
              issue(2, "", ["重复", "重复", "左\u202e\u0007脏", "x".repeat(60)]),
            ]
          : [],
      findPr: () => undefined,
      viewerLogin: () => "u",
    } as unknown as Forge;
    const loadProject = async () => ({ language: "zh", labels: DEFAULT_LABELS, forge }) as unknown as Project;
    try {
      const panel = await depsPanelFor(process.cwd(), { loadProject });
      panel.refresh();
      expect(panel.state().error).toBeUndefined();
      expect(panel.state().issues[0].labels).toEqual(["界面", "性能", "文档"]);
      // 去重、剥掉双向与控制字符、按码点截 40。 / Dedup, strip the bidi and control characters, clip at 40 code points.
      expect(panel.state().issues[1].labels).toEqual(["重复", "左脏", "x".repeat(40)]);
      panel.close();
    } finally {
      if (prev === undefined) delete process.env.SANDCASTLE_SCOPE;
      else process.env.SANDCASTLE_SCOPE = prev;
      setTermLanguage("zh", {});
    }
  });
});
