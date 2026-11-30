// review / re-review 会话注入的票上下文（#268 之三）：拼 Markdown 的纯函数和验收标准里引用票的解析。
import { describe, expect, it } from "vitest";
import { referencedIssues, reviewContext, type ReviewContextInput } from "../src/review-context.ts";
import type { ForgeComment, ForgeReviewComment } from "../src/forge.ts";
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
