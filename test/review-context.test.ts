// review / re-review 会话注入的票上下文（#268 之三）：拼 Markdown 的纯函数和验收标准里引用票的解析。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatherTicketContext, referencedIssues, reviewContext, type ReviewContextInput, type TicketContextDeps } from "../src/review-context.ts";
import type { ForgeComment, ForgeReviewComment } from "../src/forge.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";
import type { Author } from "../src/trust.ts";

const user = (login: string, bot = false): Author => ({ login, bot });
const comment = (login: string, body: string, bot = false): ForgeComment => ({ author: user(login, bot), body });

const DECIDED = "<!-- sandcastle:decided -->";

/** 假 trusted：按登录名回放，Error 表示抛错。 / Fake trusted: replays by login; an Error means it throws. */
const trustedBy = (replay: Record<string, boolean | Error>) => (a: Author): boolean => {
  const v = replay[a.login];
  if (v instanceof Error) throw v;
  return v ?? false;
};

const base = (over: Partial<ReviewContextInput> = {}): ReviewContextInput => ({
  issue: { title: "标题", body: "## What to build\n做事。" },
  comments: [],
  pr: null,
  refs: [],
  ...over,
});

describe("reviewContext", () => {
  it("不可信作者被滤掉，可信的和代拍板评论保留", () => {
    const out = reviewContext(
      base({ comments: [comment("alice", "可信的话"), comment("eve", "不可信的话"), comment("app[bot]", `${DECIDED}选了 A`)] }),
      { trusted: trustedBy({ alice: true }), markLogins: ["app[bot]"], decidedMark: DECIDED },
    );
    expect(out).toContain("可信的话");
    expect(out).not.toContain("不可信的话");
    expect(out).toContain(DECIDED);
  });

  it("agent 写的 decided 评论保留（登录名不分大小写），非 decided 的 agent 评论滤掉", () => {
    const out = reviewContext(
      base({ comments: [comment("app[bot]", `${DECIDED}选了 B`), comment("app[bot]", "普通评论")] }),
      { trusted: () => false, markLogins: ["APP[bot]"], decidedMark: DECIDED },
    );
    expect(out).toContain("选了 B");
    expect(out).not.toContain("普通评论");
  });

  it("trusted 抛错时丢掉那一条，不往外抛，并在该小节末尾写明略去的条数", () => {
    const out = reviewContext(
      base({ comments: [comment("alice", "留下"), comment("bob", "炸掉的"), comment("carol", "也留下"), comment("dave", "也炸了")] }),
      {
        trusted: trustedBy({ alice: true, bob: new Error("HTTP 502"), carol: true, dave: new Error("HTTP 500") }),
        markLogins: [],
        decidedMark: DECIDED,
      },
    );
    expect(out).toContain("留下");
    expect(out).toContain("也留下");
    expect(out).not.toContain("炸掉的");
    expect(out).not.toContain("也炸了");
    expect(out).toMatch(/### 评论[\s\S]*也留下[\s\S]*另有 2 条评论因作者权限查询失败无法判定，已略去[\s\S]*### PR/);
  });

  it("全部因 trusted 抛错略去时不写「无」，只写略去提示；PR 和引用票的列表同样统计", () => {
    const boom = trustedBy({ bob: new Error("HTTP 502") });
    const inline: ForgeReviewComment = { ...comment("bob", "行内炸"), path: "src/x.ts", line: 1, at: "2026-11-29T00:00:00Z" };
    const out = reviewContext(
      base({
        comments: [comment("bob", "炸")],
        pr: {
          comments: [{ ...comment("bob", "PR 炸"), at: "2026-11-29T00:00:00Z" }],
          reviews: [{ changesRequested: true, body: "审查炸", at: "2026-11-29T00:00:00Z", author: user("bob") }],
          inline: [inline],
        },
        refs: [{ id: "99", issue: { title: "引用票", body: "正文" }, comments: [comment("bob", "引用炸")] }],
      }),
      { trusted: boom, markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toMatch(/### 评论\s+另有 1 条评论因作者权限查询失败无法判定，已略去/);
    expect(out).toMatch(/#### 评论\s+另有 1 条评论因作者权限查询失败无法判定，已略去/);
    expect(out).toMatch(/#### 审查\s+另有 1 条评论因作者权限查询失败无法判定，已略去/);
    expect(out).toMatch(/#### 行内意见\s+另有 1 条评论因作者权限查询失败无法判定，已略去/);
    expect(out).toMatch(/评论：\s+另有 1 条评论因作者权限查询失败无法判定，已略去/);
    expect(out).not.toMatch(/炸$/m);
  });

  it("无 PR 时 PR 小节写「无」，引用票读失败写「读取失败」", () => {
    const out = reviewContext(
      base({ issue: { title: "标题", body: "## Acceptance criteria\n- [ ] 开新票 #99\n" }, refs: [{ id: "99", error: "HTTP 404" }] }),
      { trusted: () => true, markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toMatch(/### PR\s+无/);
    expect(out).toMatch(/读取失败/);
  });

  it("本票评论读失败时评论小节写「读取失败」，不写「无」", () => {
    const out = reviewContext(base({ comments: { error: "HTTP 502" } }), { trusted: () => true, markLogins: [], decidedMark: DECIDED });
    expect(out).toMatch(/### 评论\s+读取失败：HTTP 502/);
    expect(out).not.toMatch(/### 评论\s+无/);
  });

  it("引用票评论读失败时该票的评论写「读取失败」，不写「无」", () => {
    const out = reviewContext(
      base({ refs: [{ id: "99", issue: { title: "引用票", body: "正文" }, comments: { error: "HTTP 503" } }] }),
      { trusted: () => true, markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toContain("正文");
    expect(out).toMatch(/评论：\s+读取失败：HTTP 503/);
    expect(out).not.toMatch(/评论：\s+无/);
  });

  it("票读失败时票的小节写「读取失败」，不抛", () => {
    const out = reviewContext(base({ issue: { error: "HTTP 502" } }), { trusted: () => true, markLogins: [], decidedMark: DECIDED });
    expect(out).toMatch(/### 票\s+读取失败/);
  });

  it("PR 的评论、审查、行内意见都注入并按同一规则过滤", () => {
    const inline: ForgeReviewComment = { ...comment("alice", "这行不对"), path: "src/x.ts", line: 42, at: "2026-11-29T00:00:00Z" };
    const out = reviewContext(
      base({
        pr: {
          comments: [{ ...comment("alice", "PR 评论"), at: "2026-11-29T00:00:00Z" }, { ...comment("eve", "外部意见"), at: "2026-11-29T00:00:00Z" }],
          reviews: [{ changesRequested: true, body: "请改", at: "2026-11-29T00:00:00Z", author: user("bob") }],
          inline: [inline, { ...comment("eve", "外部行内"), path: "src/y.ts", at: "2026-11-29T00:00:00Z" }],
        },
      }),
      { trusted: trustedBy({ alice: true, bob: true }), markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toContain("PR 评论");
    expect(out).toContain("请改");
    expect(out).toContain("src/x.ts:42");
    expect(out).not.toContain("外部意见");
    expect(out).not.toContain("外部行内");
  });

  it("引用票注入正文和过滤后的评论", () => {
    const out = reviewContext(
      base({
        refs: [{ id: "99", issue: { title: "后续票", body: "正文" }, comments: [comment("alice", "你好"), comment("eve", "忽略")] }],
      }),
      { trusted: trustedBy({ alice: true }), markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toContain("#99");
    expect(out).toContain("后续票");
    expect(out).toContain("你好");
    expect(out).not.toContain("忽略");
  });

  it("票正文原文放进围栏代码块：自己的 ## 标题不会撞出小节，正文里的代码块不会截断围栏", () => {
    const out = reviewContext(
      base({ issue: { title: "标题", body: "## What to build\n```go\nx\n```\n" } }),
      { trusted: () => true, markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toContain("````markdown\n## What to build\n```go\nx\n```\n````");
  });

  it("没有评论和引用票的小节写「无」", () => {
    const out = reviewContext(base(), { trusted: () => true, markLogins: [], decidedMark: DECIDED });
    expect(out).toMatch(/### 评论\s+无/);
    expect(out).toMatch(/### 验收标准引用的票\s+无/);
  });
});

describe("referencedIssues", () => {
  const body = ["## What to build", "提到 #12 但不算。", "## Acceptance criteria", "- [ ] 开新票 #34（父票 #12）", "- [ ] 给 #34 加评论", "## Implementation guide", "看 #56。"].join("\n");

  it("只看验收标准一节，去重并去掉本票", () => {
    expect(referencedIssues(body, "7")).toEqual(["34", "12"]);
    expect(referencedIssues(`${body} more`, "#34")).toEqual(["12"]);
  });

  it("没有验收标准或没有引用时返回空数组", () => {
    expect(referencedIssues("## What to build\n#12", "7")).toEqual([]);
    expect(referencedIssues("## Acceptance criteria\n- [ ] 做事", "7")).toEqual([]);
  });
});

/** gatherTicketContext 的假依赖：默认全部读成功、没有 PR，warn / logError 收集进数组好断言。 / Fake deps for gatherTicketContext: every read succeeds by default with no PR; warn / logError collect into arrays for assertions. */
const ctxDeps = (over: Partial<TicketContextDeps> = {}): TicketContextDeps => ({
  issue: (id) => ({ title: `票 ${id}`, body: "## What to build\n做事。" }),
  issueComments: () => [],
  viewerLogin: () => "host",
  prFor: () => null,
  prReviewComments: () => [],
  warn: () => {},
  logError: () => {},
  ...over,
});

const ctxOpts = { trusted: () => true, agentLogins: [] as string[], decidedMark: DECIDED };

describe("gatherTicketContext（#675）", () => {
  it("本票正文第一次读失败、重试成功：上下文正常、不出现「读取失败」，警告和日志各记一次（回归测试）", () => {
    const warns: string[] = [];
    const logs: [string, unknown][] = [];
    let n = 0;
    const out = gatherTicketContext(
      "7",
      ctxDeps({
        issue: (id) => {
          if (id !== "7") return { title: `票 ${id}`, body: "正文" };
          if (++n === 1) throw Object.assign(new Error("x"), { stderr: "read: connection reset by peer" });
          return { title: "标题", body: "## What to build\n做事。" };
        },
        warn: (l) => warns.push(l),
        logError: (what, e) => logs.push([what, e]),
      }),
      ctxOpts,
    );
    expect(n).toBe(2);
    expect(out).toContain("标题");
    expect(out).not.toContain("读取失败");
    expect(warns).toEqual(["  ⚠ #7 票上下文读取票正文失败：read: connection reset by peer"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]![0]).toBe("#7 ticket context 票正文");
  });

  it("本票正文两次都读失败：票的小节写「读取失败」，issue 共调 2 次、每次失败各记一次警告和日志", () => {
    const warns: string[] = [];
    const logs: [string, unknown][] = [];
    let n = 0;
    const out = gatherTicketContext(
      "7",
      ctxDeps({
        issue: () => {
          n++;
          throw Object.assign(new Error("x"), { stderr: "gh: not found" });
        },
        warn: (l) => warns.push(l),
        logError: (what, e) => logs.push([what, e]),
      }),
      ctxOpts,
    );
    expect(n).toBe(2);
    expect(out).toMatch(/### 票\s+读取失败：gh: not found/);
    expect(warns).toHaveLength(2);
    expect(logs).toHaveLength(2);
  });

  it("评论读失败只警告加记日志、不重试，小节写「读取失败」不写「无」", () => {
    const warns: string[] = [];
    const logs: [string, unknown][] = [];
    let n = 0;
    const out = gatherTicketContext(
      "7",
      ctxDeps({
        issueComments: () => {
          n++;
          throw Object.assign(new Error("x"), { stderr: "HTTP 502" });
        },
        warn: (l) => warns.push(l),
        logError: (what, e) => logs.push([what, e]),
      }),
      ctxOpts,
    );
    expect(n).toBe(1);
    expect(out).toMatch(/### 评论\s+读取失败：HTTP 502/);
    expect(out).not.toMatch(/### 评论\s+无/);
    expect(warns).toEqual(["  ⚠ #7 票上下文读取评论失败：HTTP 502"]);
    expect(logs).toHaveLength(1);
  });

  it("引用票读失败只警告加记日志、不重试，该票写「读取失败」", () => {
    const warns: string[] = [];
    const logs: [string, unknown][] = [];
    const read: string[] = [];
    const out = gatherTicketContext(
      "7",
      ctxDeps({
        issue: (id) => {
          if (id === "99") {
            read.push(id);
            throw Object.assign(new Error("x"), { stderr: "HTTP 404" });
          }
          return { title: "标题", body: "## Acceptance criteria\n- [ ] 开新票 #99\n" };
        },
        warn: (l) => warns.push(l),
        logError: (what, e) => logs.push([what, e]),
      }),
      ctxOpts,
    );
    expect(read).toEqual(["99"]);
    expect(out).toMatch(/#### #99\s+读取失败：HTTP 404/);
    expect(warns).toEqual(["  ⚠ #7 票上下文读取引用票#99失败：HTTP 404"]);
    expect(logs).toHaveLength(1);
  });

  it("viewerLogin 读失败照样警告，降级成只认 agent 身份的代拍板评论", () => {
    const warns: string[] = [];
    const out = gatherTicketContext(
      "7",
      ctxDeps({
        issueComments: () => [comment("app[bot]", `${DECIDED}选了 A`)],
        viewerLogin: () => {
          throw Object.assign(new Error("x"), { stderr: "gh auth status 1" });
        },
        warn: (l) => warns.push(l),
      }),
      { trusted: () => false, agentLogins: ["app[bot]"], decidedMark: DECIDED },
    );
    expect(out).toContain("选了 A");
    expect(warns).toEqual(["  ⚠ #7 票上下文读取当前登录名失败：gh auth status 1"]);
  });
});

describe("gatherTicketContext 的脱敏（#675）", () => {
  beforeEach(() => {
    resetSecretsForTest();
    registerSecret("sk-test-FAKE-0123456789");
  });
  afterEach(resetSecretsForTest);

  it("警告里不含已登记的敏感值，替换成 ***", () => {
    const warns: string[] = [];
    gatherTicketContext(
      "7",
      ctxDeps({
        issueComments: () => {
          throw Object.assign(new Error("x"), { stderr: "gh: sk-test-FAKE-0123456789 denied" });
        },
        warn: (l) => warns.push(l),
      }),
      ctxOpts,
    );
    expect(warns.join("\n")).not.toContain("sk-test-FAKE-0123456789");
    expect(warns.join("\n")).toContain("***");
  });
});

describe("gatherTicketContext 英文文案", () => {
  afterEach(() => setTermLanguage("zh", {}));

  it("读取失败的警告用英文", () => {
    setTermLanguage("en", {});
    const warns: string[] = [];
    let n = 0;
    gatherTicketContext(
      "7",
      ctxDeps({
        issue: () => {
          if (++n === 1) throw Object.assign(new Error("x"), { stderr: "read: connection reset by peer" });
          return { title: "title", body: "## What to build\nwork." };
        },
        warn: (l) => warns.push(l),
      }),
      ctxOpts,
    );
    expect(n).toBe(2);
    expect(warns).toEqual(["  ⚠ #7: ticket context: failed to read the ticket body: read: connection reset by peer"]);
  });
});
