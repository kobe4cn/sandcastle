// PR 验收会话的注入内容拼装与报告路径（#705）：acceptContext 把控制进程读好的 PR 正文、关联票、已过滤评论
// 拼成一段 Markdown；acceptReportPath 给出验收报告的落盘路径。评论过滤由调用方做，这里收到的已是过滤后的。
// The injected content and report path for the PR-acceptance session (#705): acceptContext assembles what the
// control process read (PR body, related tickets, filtered comments) into one Markdown block; acceptReportPath
// gives the on-disk path for the acceptance report. Comment filtering is the caller's job; what arrives is filtered.
import { describe, expect, it } from "vitest";
import { acceptContext, acceptReportPath } from "../src/accept-session.ts";

describe("acceptContext（#705）", () => {
  it("PR 正文、关联票（标题 + 正文）和评论都拼进同一段 Markdown", () => {
    const out = acceptContext({
      prBody: "修复了登录后的重定向",
      issues: [{ id: "12", title: "登录重定向绕过校验", body: "## What to build\n修好重定向校验" }],
      comments: [{ author: "kobe", body: "注意 open redirect" }],
    });
    expect(out).toContain("### PR 正文");
    expect(out).toContain("修复了登录后的重定向");
    expect(out).toContain("#### #12：登录重定向绕过校验");
    expect(out).toContain("## What to build");
    expect(out).toContain("### 评论");
    expect(out).toContain("**kobe**");
    expect(out).toContain("注意 open redirect");
  });

  it("PR 正文读不到写「读取失败」，小节不省略", () => {
    const out = acceptContext({ prBody: undefined, issues: [], comments: [] });
    expect(out).toContain("### PR 正文");
    expect(out).toContain("读取失败");
  });

  it("关联票读不到（failed 或缺正文）写「读取失败」，不是当成没有", () => {
    for (const bad of [{ id: "9", failed: true, title: "t", body: "b" }, { id: "9", title: "t" }] as const) {
      const out = acceptContext({ prBody: "x", issues: [bad], comments: [] });
      expect(out).toContain("#### #9");
      expect(out).toContain("读取失败");
      expect(out).not.toContain("#### #9：t");
    }
  });

  it("没有关联票时明确写按 PR 正文和从 diff 推出的声称核对、推出部分要标明", () => {
    const out = acceptContext({ prBody: "加了导出按钮", issues: [], comments: [] });
    expect(out).toContain("### 关联的票");
    expect(out).toContain("按 PR 正文和从 diff 推出的声称核对");
    expect(out).toContain("标明");
  });

  it("PR 正文和票正文放进围栏代码块：正文里的 ## 和更长的反引号串都原样保留", () => {
    const out = acceptContext({
      prBody: "正文里有 ``` 围栏和 ## 标题",
      issues: [{ id: "5", title: "t", body: "```\n## 不是小节标题\n```" }],
      comments: [],
    });
    expect(out).toContain("````markdown\n正文里有 ``` 围栏和 ## 标题\n````");
    expect(out).toContain("````markdown\n```\n## 不是小节标题\n```\n````");
  });

  it("评论正文放进引用块，空评论列表写「无」", () => {
    const out = acceptContext({
      prBody: "x",
      issues: [],
      comments: [
        { author: "a", body: "第一行\n第二行" },
        { author: "b", body: "一条" },
      ],
    });
    expect(out).toContain("- **a**：\n  > 第一行\n  > 第二行");
    expect(out).toContain("- **b**：\n  > 一条");
    expect(acceptContext({ prBody: "x", issues: [], comments: [] })).toContain("### 评论\n\n无");
  });
});

describe("acceptReportPath（#705）", () => {
  it("是 .sandcastle/logs/pr-accept/<id>-<sha 前 8 位>.md", () => {
    expect(acceptReportPath("12", "0123456789abcdef")).toBe(".sandcastle/logs/pr-accept/12-01234567.md");
  });

  it("sha 短于 8 位时有多少用多少", () => {
    expect(acceptReportPath("3", "abc")).toBe(".sandcastle/logs/pr-accept/3-abc.md");
  });

  it("id / sha 里的分隔符和控制字符换成下划线（防路径穿越，平台数据仍按不可信处理）", () => {
    expect(acceptReportPath("../..", "a/b\ncde")).toBe(".sandcastle/logs/pr-accept/.._..-a_b_cde.md");
  });
});
