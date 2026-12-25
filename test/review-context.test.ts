// review / re-review 会话注入的议题上下文（#268 之三）：拼 Markdown 的纯函数和正文里引用议题的解析（#925 起 Parent 优先、整份正文、最多 5 个）。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatherTicketContext, looksLikeIssueRef, referencedIssues, reviewContext, type ReviewContextInput, type TicketContextDeps } from "../src/review-context.ts";
import { TRANSIENT } from "../src/lifecycle.ts";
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

  it("全部因 trusted 抛错略去时不写「无」，只写略去提示；PR 和引用议题的列表同样统计", () => {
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
        refs: [{ id: "99", issue: { title: "引用议题", body: "正文" }, comments: [comment("bob", "引用炸")] }],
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

  it("无 PR 时 PR 小节写「无」，引用议题读失败写「读取失败」", () => {
    const out = reviewContext(
      base({ issue: { title: "标题", body: "## Acceptance criteria\n- [ ] 开新议题 #99\n" }, refs: [{ id: "99", error: "HTTP 404" }] }),
      { trusted: () => true, markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toMatch(/### PR\s+无/);
    expect(out).toMatch(/读取失败/);
  });

  it("本议题评论读失败时评论小节写「读取失败」，不写「无」", () => {
    const out = reviewContext(base({ comments: { error: "HTTP 502" } }), { trusted: () => true, markLogins: [], decidedMark: DECIDED });
    expect(out).toMatch(/### 评论\s+读取失败：HTTP 502/);
    expect(out).not.toMatch(/### 评论\s+无/);
  });

  it("引用议题评论读失败时该议题的评论写「读取失败」，不写「无」", () => {
    const out = reviewContext(
      base({ refs: [{ id: "99", issue: { title: "引用议题", body: "正文" }, comments: { error: "HTTP 503" } }] }),
      { trusted: () => true, markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toContain("正文");
    expect(out).toMatch(/评论：\s+读取失败：HTTP 503/);
    expect(out).not.toMatch(/评论：\s+无/);
  });

  it("议题读失败时议题的小节写「读取失败」，不抛", () => {
    const out = reviewContext(base({ issue: { error: "HTTP 502" } }), { trusted: () => true, markLogins: [], decidedMark: DECIDED });
    expect(out).toMatch(/### 议题\s+读取失败/);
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

  it("引用议题注入正文和过滤后的评论", () => {
    const out = reviewContext(
      base({
        refs: [{ id: "99", issue: { title: "后续议题", body: "正文" }, comments: [comment("alice", "你好"), comment("eve", "忽略")] }],
      }),
      { trusted: trustedBy({ alice: true }), markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toContain("#99");
    expect(out).toContain("后续议题");
    expect(out).toContain("你好");
    expect(out).not.toContain("忽略");
  });

  it("议题正文原文放进围栏代码块：自己的 ## 标题不会撞出小节，正文里的代码块不会截断围栏", () => {
    const out = reviewContext(
      base({ issue: { title: "标题", body: "## What to build\n```go\nx\n```\n" } }),
      { trusted: () => true, markLogins: [], decidedMark: DECIDED },
    );
    expect(out).toContain("````markdown\n## What to build\n```go\nx\n```\n````");
  });

  it("没有评论和引用议题的小节写「无」", () => {
    const out = reviewContext(base(), { trusted: () => true, markLogins: [], decidedMark: DECIDED });
    expect(out).toMatch(/### 评论\s+无/);
    expect(out).toMatch(/### 引用的议题\s+无/);
  });

  // 提示词按小节名引用注入内容，两边改名必须同步：提示词里的「引用的议题」对应注入输出的 ### 引用的议题（#976）。
  it("review / re-review 提示词引用的小节名与注入输出一致（#976）", () => {
    const review = readFileSync(new URL("../prompts/review.md", import.meta.url), "utf8");
    const reReview = readFileSync(new URL("../prompts/re-review.md", import.meta.url), "utf8");
    expect(review).toContain("引用的议题");
    expect(reReview).toContain("引用的议题");
    const out = reviewContext(base(), { trusted: () => true, markLogins: [], decidedMark: DECIDED });
    expect(out).toContain("### 引用的议题");
  });
});

describe("referencedIssues", () => {
  it("Parent 一节的议题号排最前，整份正文（What to build / Implementation guide）里的 #n 也算，去重并去掉本议题（#925）", () => {
    const body = [
      "## Parent", "#12（父议题，评审对照细节用）", "",
      "## What to build", "决策来源见 #34。", "",
      "## Acceptance criteria", "- [ ] 开新议题 #56", "",
      "## Implementation guide", "看 #78，评论见 #12。",
    ].join("\n");
    expect(referencedIssues(body, "7")).toEqual(["12", "34", "56", "78"]);
    expect(referencedIssues(body, "#12")).toEqual(["34", "56", "78"]);
  });

  it("去重、去掉本议题之后最多留 5 个（#925）", () => {
    const body = "## What to build\n看 #11 #12 #13 #14 #15 #16 #17。";
    expect(referencedIssues(body, "7")).toEqual(["11", "12", "13", "14", "15"]);
  });

  it("Parent 一节超过 5 个时也只留 5 个（#925）", () => {
    const body = "## Parent\n#7 #11 #12 #13 #14 #15 #16\n\n## What to build\n#17";
    expect(referencedIssues(body, "7")).toEqual(["11", "12", "13", "14", "15"]);
  });

  it("没有引用时返回空数组（#925）", () => {
    expect(referencedIssues("## What to build\n做事。", "7")).toEqual([]);
  });

  it("色值、#0、HTML 实体这类不像议题号的写法不返回（#1038）", () => {
    for (const body of ["`#475569`", "#0", "#007", "&#123;", "a#12", "#1F2B40"]) {
      expect(referencedIssues(body, "7")).toEqual([]);
    }
    expect(looksLikeIssueRef("`#475569`", 1, "475569")).toBe(false);
    expect(looksLikeIssueRef("#0", 0, "0")).toBe(false);
  });

  it("普通引用照常返回：#1011、(#998)、- #12、紧跟中文（#1038；四位反引号 `#1011` 一条按 #1073 改为不返回）", () => {
    expect(referencedIssues("见 #1011。", "7")).toEqual(["1011"]);
    expect(referencedIssues("(#998)", "7")).toEqual(["998"]);
    expect(referencedIssues("- #12", "7")).toEqual(["12"]);
    // 行内代码里的引用不当引用（#1073 的代拍板决定，推翻 #1038 的旧断言）
    expect(referencedIssues("`#1011`", "7")).toEqual([]);
    expect(referencedIssues("#12父议题", "7")).toEqual(["12"]);
    expect(referencedIssues("#34。", "7")).toEqual(["34"]);
  });

  it("误识别的号码不占 MAX_REFS 名额：色值加 5 个真实引用时真实引用全部保留（#1038）", () => {
    const body = "## What to build\n`#475569` `#1F2B40` #0 `#abcdef01` 之后看 #11 #12 #13 #14 #15。";
    expect(referencedIssues(body, "7")).toEqual(["11", "12", "13", "14", "15"]);
  });

  it("行内代码和围栏代码块里的 #数字 不产生引用，普通文字里的照常（#1073）", () => {
    // #1063 正文里 `--surface-2 #172235` 这类全数字色值就是被行内代码包住的
    for (const body of ["`--surface-2 #172235`", "`#123`", "`` a`#12 ``", "```js\n#123\n```", "~~~\n#123\n~~~"]) {
      expect(referencedIssues(body, "7")).toEqual([]);
    }
    expect(referencedIssues("先 `npm run` 再看 #123。", "7")).toEqual(["123"]);
    expect(referencedIssues("`#123` 外面看 #123", "7")).toEqual(["123"]);
  });

  it("未闭合的围栏其后整段当代码（fail-closed）、不成对的单个反引号当普通文字（#1073）", () => {
    expect(referencedIssues("```\n#123", "7")).toEqual([]);
    expect(referencedIssues("~~~\n看 #123\n没关", "7")).toEqual([]);
    expect(referencedIssues("`看 #123", "7")).toEqual(["123"]);
  });

  it("6 位及以上的号码不当引用，5 位以内的照常（#1073）", () => {
    for (const body of ["#172235", "#100000", "## Parent\n#172235（父议题，评审对照细节用）"]) {
      expect(referencedIssues(body, "7")).toEqual([]);
    }
    expect(referencedIssues("看 #1063 和 #99999。", "7")).toEqual(["1063", "99999"]);
    expect(looksLikeIssueRef("#172235", 0, "172235")).toBe(false);
    expect(looksLikeIssueRef("#99999", 0, "99999")).toBe(true);
  });
});

/** gatherTicketContext 的假依赖：默认全部读成功、没有 PR、sleep 立即返回，warn / logError 收集进数组好断言。 / Fake deps for gatherTicketContext: every read succeeds by default with no PR and a no-op sleep; warn / logError collect into arrays for assertions. */
const ctxDeps = (over: Partial<TicketContextDeps> = {}): TicketContextDeps => ({
  issue: (id) => ({ title: `议题 ${id}`, body: "## What to build\n做事。" }),
  issueComments: () => [],
  viewerLogin: () => "host",
  prFor: () => null,
  prReviewComments: () => [],
  sleep: () => Promise.resolve(),
  warn: () => {},
  logError: () => {},
  ...over,
});

const ctxOpts = { trusted: () => true, agentLogins: [] as string[], decidedMark: DECIDED };

describe("gatherTicketContext（#675、#925）", () => {
  it("本议题正文第一次读失败、退避 30 秒后重读成功：上下文正常、不出现「读取失败」，警告和日志各记一次（回归测试）", async () => {
    const warns: string[] = [];
    const logs: [string, unknown][] = [];
    const sleeps: number[] = [];
    let n = 0;
    const out = await gatherTicketContext(
      "7",
      ctxDeps({
        issue: (id) => {
          if (id !== "7") return { title: `议题 ${id}`, body: "正文" };
          if (++n === 1) throw Object.assign(new Error("x"), { stderr: "read: connection reset by peer" });
          return { title: "标题", body: "## What to build\n做事。" };
        },
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        warn: (l) => warns.push(l),
        logError: (what, e) => logs.push([what, e]),
      }),
      ctxOpts,
    );
    expect(n).toBe(2);
    expect(sleeps).toEqual([30_000]);
    expect(out).toContain("标题");
    expect(out).not.toContain("读取失败");
    expect(warns).toEqual(["  ⚠ #7 议题上下文读取议题正文失败：read: connection reset by peer"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]![0]).toBe("#7 ticket context 议题正文");
  });

  it("本议题正文三次都读失败：退避 30s、120s 用完后抛出 TRANSIENT 认得出的错误，issue 共调 3 次、每次失败各记一次警告和日志", async () => {
    const warns: string[] = [];
    const logs: [string, unknown][] = [];
    const sleeps: number[] = [];
    let n = 0;
    const run = () =>
      gatherTicketContext(
        "7",
        ctxDeps({
          issue: () => {
            n++;
            throw Object.assign(new Error("x"), { stderr: "gh: not found" });
          },
          sleep: (ms) => {
            sleeps.push(ms);
            return Promise.resolve();
          },
          warn: (l) => warns.push(l),
          logError: (what, e) => logs.push([what, e]),
        }),
        ctxOpts,
      );
    const thrown = await run().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(thrown?.message).toContain("#7 议题正文读取退避重试后仍失败（timed out）：gh: not found");
    expect(TRANSIENT.test(thrown?.message ?? "")).toBe(true);
    expect(n).toBe(3);
    expect(sleeps).toEqual([30_000, 120_000]);
    expect(warns).toHaveLength(3);
    expect(logs).toHaveLength(3);
  });

  it("评论读失败只警告加记日志、不重试、不触发退避，小节写「读取失败」不写「无」", async () => {
    const warns: string[] = [];
    const logs: [string, unknown][] = [];
    const sleeps: number[] = [];
    let n = 0;
    const out = await gatherTicketContext(
      "7",
      ctxDeps({
        issueComments: () => {
          n++;
          throw Object.assign(new Error("x"), { stderr: "HTTP 502" });
        },
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        warn: (l) => warns.push(l),
        logError: (what, e) => logs.push([what, e]),
      }),
      ctxOpts,
    );
    expect(n).toBe(1);
    expect(sleeps).toEqual([]);
    expect(out).toMatch(/### 评论\s+读取失败：HTTP 502/);
    expect(out).not.toMatch(/### 评论\s+无/);
    expect(warns).toEqual(["  ⚠ #7 议题上下文读取评论失败：HTTP 502"]);
    expect(logs).toHaveLength(1);
  });

  it("引用议题读失败只警告加记日志、不重试、不触发退避，该议题写「读取失败」", async () => {
    const warns: string[] = [];
    const logs: [string, unknown][] = [];
    const sleeps: number[] = [];
    const read: string[] = [];
    const out = await gatherTicketContext(
      "7",
      ctxDeps({
        issue: (id) => {
          if (id === "99") {
            read.push(id);
            throw Object.assign(new Error("x"), { stderr: "HTTP 404" });
          }
          return { title: "标题", body: "## Acceptance criteria\n- [ ] 开新议题 #99\n" };
        },
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        warn: (l) => warns.push(l),
        logError: (what, e) => logs.push([what, e]),
      }),
      ctxOpts,
    );
    expect(read).toEqual(["99"]);
    expect(sleeps).toEqual([]);
    expect(out).toMatch(/#### #99\s+读取失败：HTTP 404/);
    expect(warns).toEqual(["  ⚠ #7 议题上下文读取引用议题#99失败：HTTP 404"]);
    expect(logs).toHaveLength(1);
  });

  it("viewerLogin 读失败照样警告，降级成只认 agent 身份的代拍板评论", async () => {
    const warns: string[] = [];
    const out = await gatherTicketContext(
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
    expect(warns).toEqual(["  ⚠ #7 议题上下文读取当前登录名失败：gh auth status 1"]);
  });
});

describe("gatherTicketContext 的脱敏（#675）", () => {
  beforeEach(() => {
    resetSecretsForTest();
    registerSecret("sk-test-FAKE-0123456789");
  });
  afterEach(resetSecretsForTest);

  it("警告里不含已登记的敏感值，替换成 ***", async () => {
    const warns: string[] = [];
    await gatherTicketContext(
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

  it("读取失败的警告用英文", async () => {
    setTermLanguage("en", {});
    const warns: string[] = [];
    let n = 0;
    await gatherTicketContext(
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

  it("退避用完抛错的文案用英文，含 still failing after backoff (timed out)（TRANSIENT 靠它匹配，#925）", async () => {
    setTermLanguage("en", {});
    await expect(
      gatherTicketContext(
        "7",
        ctxDeps({
          issue: () => {
            throw Object.assign(new Error("x"), { stderr: "gh: not found" });
          },
        }),
        ctxOpts,
      ),
    ).rejects.toThrow(/#7: ticket body still failing after backoff \(timed out\): gh: not found/);
  });
});
