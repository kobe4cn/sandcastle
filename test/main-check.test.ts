// main-check：兜底完整测试的按分支计数状态（#603、ADR 0016 + 0013）。
// 纯函数：旧状态文件照常读、坏文件回落为空、base 与集成分支的计数互不影响；开 main-broken 议题前后的
// 「同一分支已有议题」筛选也在这里。文案（标题 / 正文 / 再次失败评论）随 branch 参数带分支名的断言也在本文件。
import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { defaultTexts } from "../src/profile.ts";
import { branchCheck, parseMainCheck, sameBranchMainBroken, withBranchCheck, type MainCheckState } from "../src/main-check.ts";

describe("parseMainCheck", () => {
  it("旧格式（没有 branches）照常读，顶层就是 baseBranch 的计数", () => {
    expect(parseMainCheck({ lastPass: "abc", selectedSince: 2 })).toEqual({ lastPass: "abc", selectedSince: 2 });
    expect(parseMainCheck({ lastPass: null, selectedSince: 0 })).toEqual({ lastPass: null, selectedSince: 0 });
  });

  it("带 branches 的新格式逐项读回", () => {
    const s = { lastPass: "a", selectedSince: 1, branches: { develop: { lastPass: "b", selectedSince: 3 } } };
    expect(parseMainCheck(s)).toEqual(s);
  });

  it("形状不对（非对象、字段类型不对）回落为空（AC1）", () => {
    const empty = { lastPass: null, selectedSince: 0 };
    expect(parseMainCheck(null)).toEqual(empty);
    expect(parseMainCheck("x")).toEqual(empty);
    expect(parseMainCheck(3)).toEqual(empty);
    expect(parseMainCheck({ lastPass: 5, selectedSince: 1 })).toEqual(empty);
    expect(parseMainCheck({ lastPass: "a", selectedSince: "1" })).toEqual(empty);
    expect(parseMainCheck({ selectedSince: 1 })).toEqual(empty);
  });

  it("branches 里有形状不对的项丢掉、其余保留；branches 本身不是对象就当没有", () => {
    expect(
      parseMainCheck({ lastPass: "a", selectedSince: 1, branches: { develop: { lastPass: "b", selectedSince: 2 }, bad: { lastPass: "x" }, worse: 7 } }),
    ).toEqual({ lastPass: "a", selectedSince: 1, branches: { develop: { lastPass: "b", selectedSince: 2 } } });
    expect(parseMainCheck({ lastPass: "a", selectedSince: 1, branches: "nope" })).toEqual({ lastPass: "a", selectedSince: 1 });
  });
});

describe("branchCheck / withBranchCheck", () => {
  const base = "main";
  const s: MainCheckState = { lastPass: "top", selectedSince: 4, branches: { develop: { lastPass: "dev", selectedSince: 1 } } };

  it("branchCheck：base 取顶层、集成分支取自己那份、没有的分支给空计数（AC1）", () => {
    expect(branchCheck(s, base, base)).toEqual({ lastPass: "top", selectedSince: 4 });
    expect(branchCheck(s, "develop", base)).toEqual({ lastPass: "dev", selectedSince: 1 });
    expect(branchCheck({ lastPass: "top", selectedSince: 4 }, "feat/x", base)).toEqual({ lastPass: null, selectedSince: 0 });
  });

  it("withBranchCheck：写 base 落顶层、保留 branches；写别的分支只动 branches、顶层不动（AC1）", () => {
    expect(withBranchCheck(s, base, base, { lastPass: "n", selectedSince: 0 })).toEqual({
      lastPass: "n",
      selectedSince: 0,
      branches: { develop: { lastPass: "dev", selectedSince: 1 } },
    });
    expect(withBranchCheck(s, "develop", base, { lastPass: "n", selectedSince: 0 })).toEqual({
      lastPass: "top",
      selectedSince: 4,
      branches: { develop: { lastPass: "n", selectedSince: 0 } },
    });
    // 原来没有 branches 时写集成分支，从空对象建起来
    expect(withBranchCheck({ lastPass: "top", selectedSince: 4 }, "feat/x", base, { lastPass: null, selectedSince: 2 })).toEqual({
      lastPass: "top",
      selectedSince: 4,
      branches: { "feat/x": { lastPass: null, selectedSince: 2 } },
    });
  });

  it("branchCheck / withBranchCheck 都不改入参（AC1）", () => {
    const frozen: MainCheckState = structuredClone(s);
    branchCheck(frozen, "develop", base);
    withBranchCheck(frozen, "develop", base, { lastPass: "n", selectedSince: 9 });
    withBranchCheck(frozen, base, base, { lastPass: "n", selectedSince: 9 });
    expect(frozen).toEqual(s);
    const v = { lastPass: "n", selectedSince: 9 };
    withBranchCheck(frozen, "develop", base, v);
    expect(v).toEqual({ lastPass: "n", selectedSince: 9 });
  });
});

describe("sameBranchMainBroken", () => {
  const base = "main";
  // 号即内容：10 是 base 议题（不带 branch: 标签）、11/12 是 branch:A、13 是 branch:B、14/15 解析出错
  const issue = (number: number, labels: string[]) => ({ number, labels });
  const open = [
    issue(10, []),
    issue(11, ["branch:A"]),
    issue(12, ["branch:A", "sandcastle:main-broken"]),
    issue(13, ["branch:B"]),
    issue(14, ["branch:A", "branch:B"]),
    issue(15, ["branch:a..b"]),
  ];

  it("按分支各取对的那几个：base 议题只归 base、branch:A 归 A、解析出错的议题不算任何分支（AC2）", () => {
    expect(sameBranchMainBroken(open, base, base).map((i) => i.number)).toEqual([10]);
    expect(sameBranchMainBroken(open, "A", base).map((i) => i.number)).toEqual([11, 12]);
    expect(sameBranchMainBroken(open, "B", base).map((i) => i.number)).toEqual([13]);
  });

  it("base 与 A 各一张时按分支取最小号：调用方拿筛选结果排序取号最小的那张", () => {
    const list = [issue(11, ["branch:A"]), issue(3, [])];
    expect(Math.min(...sameBranchMainBroken(list, "A", base).map((i) => i.number))).toBe(11);
    expect(Math.min(...sameBranchMainBroken(list, base, base).map((i) => i.number))).toBe(3);
  });
});

describe("main-broken 文案带分支", () => {
  it("不给 branch 时与现状相同：不含「集成分支」，仍写 main（AC2）", () => {
    const zh = messages("zh");
    const en = messages("en");
    expect(zh.mainBrokenTitle("abcd1234")).toBe("main 上的兜底完整测试失败（abcd1234）");
    expect(zh.mainBrokenAgain("abcd1234", "```x```")).toBe("main（abcd1234）上的兜底完整测试又失败了：\n\n```x```");
    expect(zh.mainBrokenIssueBody("s", "sum", "c")).not.toContain("集成分支");
    expect(zh.mainBrokenIssueBody("s", "sum", "c")).toContain("在 main 的 `s` 上");
    expect(en.mainBrokenTitle("abcd1234")).toBe("Full test run failed on main (abcd1234)");
    expect(en.mainBrokenAgain("abcd1234", "```x```")).toBe("The full test run on main (abcd1234) failed again:\n\n```x```");
    expect(en.mainBrokenIssueBody("s", "sum", "c")).not.toContain("integration branch");
    expect(en.mainBrokenIssueBody("s", "sum", "c")).toContain("on main at `s`");
  });

  it("给 branch 时标题 / 正文 / 再次失败评论都含分支名，中英都说「集成分支」（AC2）", () => {
    const zh = messages("zh");
    const en = messages("en");
    expect(zh.mainBrokenTitle("abcd1234", "develop")).toContain("集成分支 `develop`");
    expect(zh.mainBrokenAgain("abcd1234", "```x```", "develop")).toContain("集成分支 `develop`");
    const body = zh.mainBrokenIssueBody("s", "sum", "c", "develop");
    expect(body).toContain("集成分支 `develop` 的 `s`");
    expect(body).toContain("进集成分支 `develop` 的提交");
    expect(en.mainBrokenTitle("abcd1234", "develop")).toContain("integration branch `develop`");
    expect(en.mainBrokenAgain("abcd1234", "```x```", "develop")).toContain("integration branch `develop`");
    const enBody = en.mainBrokenIssueBody("s", "sum", "c", "develop");
    expect(enBody).toContain("integration branch `develop` at `s`");
    expect(enBody).toContain("merged into integration branch `develop`");
  });

  it("默认 texts 把 branch 透传给 mainBrokenIssueBody（不给时是 undefined，AC2）", () => {
    const zh = defaultTexts("zh");
    expect(zh.mainBrokenIssueBody({ sha: "s", summary: "sum", commits: "c", branch: "develop" })).toContain("集成分支 `develop`");
    expect(zh.mainBrokenIssueBody({ sha: "s", summary: "sum", commits: "c" })).not.toContain("集成分支");
    const en = defaultTexts("en");
    expect(en.mainBrokenIssueBody({ sha: "s", summary: "sum", commits: "c", branch: "develop" })).toContain("integration branch `develop`");
  });
});
