// test/stuck-action.test.ts —— stuck 通知的「需要你做」段（`src/stuck-action.ts`，纯函数）：
// 会话上限列分支上已有的提交（超过 STUCK_COMMITS_MAX 条截断并注明一共几条）和分支链接，
// 要人拍板写去议题上评论回复，通用出口只给重来办法；分支链接从议题链接推导（GitHub / GitLab / 认不出）。
import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { branchUrlFromIssueUrl, STUCK_COMMITS_MAX, stuckAction } from "../src/stuck-action.ts";

const zh = messages("zh");
const label = "sandcastle:stuck";

describe("stuckAction：会话上限（session）", () => {
  it("有 3 条提交：全列，带分支链接和重来办法", () => {
    const action = stuckAction(
      {
        kind: "session",
        stuckLabel: label,
        branch: "sandcastle/issue-670",
        commits: ["- abc1234 通知（1）", "- def5678 通知（2）", "- 90a1234 通知（3）"],
        branchUrl: "https://github.com/o/r/tree/sandcastle/issue-670",
      },
      zh,
    );
    expect(action).toBe(
      [
        "分支：https://github.com/o/r/tree/sandcastle/issue-670",
        "已有的提交：\n- abc1234 通知（1）\n- def5678 通知（2）\n- 90a1234 通知（3）",
        "去掉 `sandcastle:stuck`，下一轮会重新调度。",
      ].join("\n"),
    );
  });

  it(`有 12 条提交：只列前 ${STUCK_COMMITS_MAX} 条，并注明一共 12 条`, () => {
    const commits = Array.from({ length: 12 }, (_, i) => `- c${i}12345 第${i + 1}条`);
    const action = stuckAction({ kind: "session", stuckLabel: label, branch: "sandcastle/issue-670", commits }, zh);
    const listed = action.split("\n").filter((l) => l.startsWith("- "));
    expect(listed).toHaveLength(STUCK_COMMITS_MAX);
    expect(listed[0]).toBe("- c012345 第1条");
    expect(listed.at(-1)).toBe(`- c${STUCK_COMMITS_MAX - 1}12345 第${STUCK_COMMITS_MAX}条`);
    expect(action).not.toContain("第11条");
    expect(action).not.toContain("第12条");
    expect(action).toContain("一共 12 条");
  });

  it("没有提交：写一句没有提交、不列列表；没有链接时只写分支名", () => {
    const action = stuckAction({ kind: "session", stuckLabel: label, branch: "sandcastle/issue-670", commits: [] }, zh);
    expect(action).toBe(["分支：`sandcastle/issue-670`", "分支上还没有提交。", "去掉 `sandcastle:stuck`，下一轮会重新调度。"].join("\n"));
    expect(action).not.toContain("已有的提交");
  });
});

describe("stuckAction：要人拍板（decision）", () => {
  it("写明去议题上看决定问题并评论回复、去掉 stuck", () => {
    const action = stuckAction({ kind: "decision", stuckLabel: label }, zh);
    expect(action).toBe(["去议题上看 implementer 留的决定问题并评论回复。", "去掉 `sandcastle:stuck`，下一轮会重新调度。"].join("\n"));
  });
});

describe("stuckAction：通用重来办法（retry）", () => {
  it("只写去掉 stuck 重新调度，不写 sandpipe retry 命令（交付已 ended，retry 会被拒）", () => {
    expect(stuckAction({ kind: "retry", stuckLabel: label }, zh)).toBe("去掉 `sandcastle:stuck`，下一轮会重新调度。");
  });
});

describe("branchUrlFromIssueUrl：从议题链接推分支链接", () => {
  it("GitHub：/issues/<议题号> 换成 /tree/<分支>", () => {
    expect(branchUrlFromIssueUrl("https://github.com/o/r/issues/670", "sandcastle/issue-670")).toBe("https://github.com/o/r/tree/sandcastle/issue-670");
  });

  it("GitLab：/-/issues/<议题号> 换成 /-/tree/<分支>", () => {
    expect(branchUrlFromIssueUrl("https://gitlab.com/o/r/-/issues/670", "feat/x")).toBe("https://gitlab.com/o/r/-/tree/feat/x");
  });

  it("分支名 URL 编码但保留 /", () => {
    expect(branchUrlFromIssueUrl("https://github.com/o/r/issues/670", "feat/a b")).toBe("https://github.com/o/r/tree/feat/a%20b");
  });

  it("分支名里的 $ 是替换串的特殊字符：编码后不生效（a$&b 不会把匹配段插进链接）", () => {
    expect(branchUrlFromIssueUrl("https://github.com/o/r/issues/670", "a$&b")).toBe("https://github.com/o/r/tree/a%24%26b");
  });

  it("认不出的格式或没有 url：返回 undefined，不猜地址", () => {
    expect(branchUrlFromIssueUrl(undefined, "b")).toBeUndefined();
    expect(branchUrlFromIssueUrl("https://example.com/tickets/670", "b")).toBeUndefined();
    expect(branchUrlFromIssueUrl("https://github.com/o/r/issues/670/files", "b")).toBeUndefined();
    expect(branchUrlFromIssueUrl("https://gitlab.com/o/r/-/issues", "b")).toBeUndefined();
  });
});

describe("英文文案", () => {
  it("en 一版：session / decision / retry", () => {
    const en = messages("en");
    expect(
      stuckAction(
        { kind: "session", stuckLabel: label, branch: "feat/x", commits: ["- abc1234 one"], branchUrl: "https://github.com/o/r/tree/feat/x" },
        en,
      ),
    ).toBe(
      [
        "Branch: https://github.com/o/r/tree/feat/x",
        "Commits already on the branch:\n- abc1234 one",
        "Remove `sandcastle:stuck`; the next scheduling pass picks it up again.",
      ].join("\n"),
    );
    expect(stuckAction({ kind: "decision", stuckLabel: label }, en)).toBe(
      ["See the decision question the implementer left on the ticket and reply in a comment.", "Remove `sandcastle:stuck`; the next scheduling pass picks it up again."].join("\n"),
    );
    expect(stuckAction({ kind: "retry", stuckLabel: label }, en)).toBe("Remove `sandcastle:stuck`; the next scheduling pass picks it up again.");
  });
});
