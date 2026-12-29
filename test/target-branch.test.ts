import { beforeEach, describe, expect, it } from "vitest";
import { isValidBranchName, mainBrokenHolding, mainBrokenTarget, mergeBlock, resolveTargetBranch, type BranchRule } from "../src/target-branch.ts";
import { setTermLanguage } from "../src/term.ts";

// mergeBlock 的文案走 t()：每条用例前固定回中文，英文用例自己切、自己恢复。
// mergeBlock's wording goes through t(): fix back to Chinese before each case; the English case switches and restores itself.
beforeEach(() => setTermLanguage("zh", {}));

describe("isValidBranchName", () => {
  // git check-ref-format --branch 的规则表：合法名 / 非法名各一组。
  // The rule table of git check-ref-format --branch: legal names / illegal names.
  const legal = [
    "main",
    "develop",
    "feat/login",
    "release-1.2",
    "release/1.2",
    "sandcastle/issue-582",
    "a/b/c",
    "v1.0",
    "trailing/dot.mid",
    "x/-y",
    "HEADS",
    "feat/HEAD",
  ];
  const illegal = [
    ["空串", ""],
    ["以 - 开头", "-main"],
    ["等于 @", "@"],
    ["含 ..", "a..b"],
    ["含 @{", "a@{b"],
    ["含 //", "a//b"],
    // 白名单（#1235）：分支名会进宿主机 / 沙箱的 shell 命令，shell 元字符与非 ASCII 一律拒绝。
    // Whitelist (#1235): branch names end up in host / sandbox shell commands, so shell metacharacters and non-ASCII are all refused.
    ["含 ;", "a;b"],
    ["含 $()", "$(id)"],
    ["含 $() 嵌在中间", "a$(id)b"],
    ["含反引号", "a`id`b"],
    ["含 |", "a|b"],
    ["含 &", "a&b"],
    ["含 '", "a'b"],
    ["含 \"", "a\"b"],
    ["含 <", "a<b"],
    ["含 >", "a>b"],
    ["含 @（白名单外）", "user@host"],
    ["含 @（白名单外）", "a@b"],
    ["非 ASCII（白名单外）", "集成分支"],
    ["含空格", "a b"],
    ["含制表符", "a\tb"],
    ["含 ~", "a~b"],
    ["含 ^", "a^b"],
    ["含 :", "a:b"],
    ["含 ?", "a?b"],
    ["含 *", "a*b"],
    ["含 [", "a[b"],
    ["含反斜杠", "a\\b"],
    ["以 / 结尾", "feat/"],
    ["以 . 结尾", "feat."],
    ["首段以 . 开头", ".hidden"],
    ["中段以 . 开头", "a/.b"],
    ["段以 .lock 结尾", "foo.lock"],
    ["中段以 .lock 结尾", "a/b.lock/c"],
    ["以 / 开头", "/foo"],
    ["只有 /", "/"],
    ["等于 HEAD", "HEAD"],
  ] as [string, string][];

  it.each(legal.map((name) => [name, name] as [string, string]))("%s 合法", (name) => {
    expect(isValidBranchName(name)).toBe(true);
  });
  it.each(illegal)("%s 非法", (_name, bad) => {
    expect(isValidBranchName(bad)).toBe(false);
  });
});

describe("resolveTargetBranch", () => {
  const rules: BranchRule[] = [
    { assignee: "alice", branch: "feat/alice" },
    { label: "ui", branch: "feat/ui" },
    { assignee: "Bob", label: "backend", branch: "feat/bob-backend" },
  ];
  const issue = (labels: string[], assignees?: string[]) => ({ labels, assignees });

  it("议题上有 branch: 标签时优先于规则和 baseBranch", () => {
    expect(resolveTargetBranch(issue(["branch:feat/v2", "ui"], ["alice"]), rules, "main")).toBe("feat/v2");
  });

  it("branch: 标签只按第一个冒号切（分支名里可以再有冒号以外的字符段）", () => {
    // parseScope 的同款语义：`branch:` 后面整个都是值，这里值里再带冒号属于非法分支名（含 :），另行用例覆盖；
    // 本用例确认切分不取第二个冒号——值 `feat/v2` 不受后面影响。
    expect(resolveTargetBranch(issue(["branch:feat/v2"]), rules, "main")).toBe("feat/v2");
  });

  it("branch: 标签的值等于 baseBranch 时直接返回，不报错", () => {
    expect(resolveTargetBranch(issue(["branch:main"]), rules, "main")).toBe("main");
  });

  it("branch: 标签的值是不合法分支名时报错", () => {
    expect(() => resolveTargetBranch(issue(["branch:a..b"]), rules, "main")).toThrow();
    expect(() => resolveTargetBranch(issue(["branch:"]), rules, "main")).toThrow();
  });

  it("branch: 标签的值带 shell 元字符时报错并写明白名单字符集，不回退默认分支（#1235）", () => {
    expect(() => resolveTargetBranch(issue(["branch:main;id"]), rules, "main")).toThrow(/A-Z a-z 0-9 . _ \/ -/);
    expect(() => resolveTargetBranch(issue(["branch:main;id"]), rules, "main")).toThrow(/main;id/);
  });

  it("议题上有多个 branch: 标签时报错，不猜", () => {
    expect(() => resolveTargetBranch(issue(["branch:feat/a", "branch:feat/b"]), rules, "main")).toThrow();
  });

  it("按 assignee 匹配规则", () => {
    expect(resolveTargetBranch(issue([], ["alice"]), rules, "main")).toBe("feat/alice");
  });

  it("assignee 比对不分大小写", () => {
    expect(resolveTargetBranch(issue([], ["ALICE"]), rules, "main")).toBe("feat/alice");
  });

  it("没指派人的议题不匹配 assignee 规则，回落 baseBranch", () => {
    expect(resolveTargetBranch(issue([], []), rules, "main")).toBe("main");
    expect(resolveTargetBranch(issue([]), rules, "main")).toBe("main");
  });

  it("指派了别人时不匹配该 assignee 规则", () => {
    expect(resolveTargetBranch(issue([], ["carol"]), rules, "main")).toBe("main");
  });

  it("按 label 匹配规则", () => {
    expect(resolveTargetBranch(issue(["ui"], ["carol"]), rules, "main")).toBe("feat/ui");
  });

  it("规则按顺序匹配，第一条命中的生效", () => {
    const both: BranchRule[] = [
      { label: "ui", branch: "feat/first" },
      { assignee: "alice", branch: "feat/second" },
    ];
    expect(resolveTargetBranch(issue(["ui"], ["alice"]), both, "main")).toBe("feat/first");
    expect(resolveTargetBranch(issue(["ui"], ["carol"]), both, "main")).toBe("feat/first");
    expect(resolveTargetBranch(issue([], ["alice"]), both, "main")).toBe("feat/second");
  });

  it("规则同时写了 assignee 和 label 时两者都要满足（且，decided 评论）", () => {
    expect(resolveTargetBranch(issue(["backend"], ["bob"]), rules, "main")).toBe("feat/bob-backend");
    expect(resolveTargetBranch(issue(["backend"], ["carol"]), rules, "main")).toBe("main");
    expect(resolveTargetBranch(issue(["ui"], ["bob"]), rules, "main")).toBe("feat/ui");
  });

  it("没有规则、议题上也没有 branch: 标签时回落 baseBranch", () => {
    expect(resolveTargetBranch(issue([], ["alice"]), [], "develop")).toBe("develop");
  });
});

describe("mergeBlock", () => {
  it("PR base 与目标分支一致时放行，返回 undefined（AC2）", () => {
    expect(mergeBlock("develop", "develop")).toBeUndefined();
    expect(mergeBlock("main", "main")).toBeUndefined();
  });

  it("PR base 与目标分支不一致时返回拒绝原因，原因里写出两个分支名（AC2）", () => {
    const reason = mergeBlock("main", "feat/v2");
    expect(reason).toBeDefined();
    expect(reason).toContain("main");
    expect(reason).toContain("feat/v2");
  });

  it("PR base 读不到（undefined）时也拒绝，原因里带目标分支名（fail-closed，AC2）", () => {
    const reason = mergeBlock(undefined, "develop");
    expect(reason).toBeDefined();
    expect(reason).toContain("develop");
  });

  it("英文文案：拒绝原因是英文（setTermLanguage(\"en\")）", () => {
    setTermLanguage("en", {});
    const reason = mergeBlock("main", "feat/v2");
    expect(reason).toContain("feat/v2");
    expect(reason).toContain("auto-merge refused");
    expect(reason).not.toMatch(/[一-鿿]/);
  });
});

describe("mainBrokenTarget", () => {
  const issue = (labels: string[]) => ({ labels });

  it("带 branch:A 标签的 main-broken 议题解析出 A，只认标签、不套 branches 规则", () => {
    expect(mainBrokenTarget(issue(["branch:A"]), "main")).toBe("A");
    // 给同样的议题配 assignee / label 规则也不会被路由走：base 的 main-broken 议题不因规则错配变成不挡
    expect(resolveTargetBranch(issue(["branch:A"]), [{ assignee: "alice", branch: "feat/alice" }], "main")).toBe("A");
  });

  it("不带 branch: 标签的议题回落 base，表示 baseBranch 坏了", () => {
    expect(mainBrokenTarget(issue([]), "main")).toBe("main");
    expect(mainBrokenTarget(issue(["ui"]), "main")).toBe("main");
  });

  it("branch: 标签的值等于 baseBranch 时返回 base（显式写 base 坏了）", () => {
    expect(mainBrokenTarget(issue(["branch:main"]), "main")).toBe("main");
  });

  it("branch: 标签解析出错（多个、名字不合法）时返回 undefined（fail-closed，AC2）", () => {
    expect(mainBrokenTarget(issue(["branch:A", "branch:B"]), "main")).toBeUndefined();
    expect(mainBrokenTarget(issue(["branch:a..b"]), "main")).toBeUndefined();
    expect(mainBrokenTarget(issue(["branch:"]), "main")).toBeUndefined();
  });
});

describe("mainBrokenHolding", () => {
  const ticket = (labels: string[]) => ({ labels });

  it("带 branch:A 的 main-broken 议题只挡目标是 A 的议题，目标是别的分支或 base 时不挡（AC1）", () => {
    const a = ticket(["branch:A"]);
    expect(mainBrokenHolding([a], "A", "main")).toEqual([a]);
    expect(mainBrokenHolding([a], "B", "main")).toEqual([]);
    expect(mainBrokenHolding([a], "main", "main")).toEqual([]);
  });

  it("不带 branch: 标签的 main-broken 议题（base 坏了）照旧挡所有目标的议题（AC2）", () => {
    const base = ticket([]);
    expect(mainBrokenHolding([base], "B", "main")).toEqual([base]);
    expect(mainBrokenHolding([base], "main", "main")).toEqual([base]);
  });

  it("混着多个 main-broken 议题时只留挡住这个目标的", () => {
    const base = ticket([]);
    const a = ticket(["branch:A"]);
    const b = ticket(["branch:B"]);
    expect(mainBrokenHolding([a, b, base], "A", "main")).toEqual([a, base]);
    expect(mainBrokenHolding([a, b], "main", "main")).toEqual([]);
  });

  it("branch: 标签解析出错的议题按挡住处理：保留（fail-closed，AC2）", () => {
    expect(mainBrokenHolding([ticket(["branch:A", "branch:B"])], "B", "main").length).toBe(1);
    expect(mainBrokenHolding([ticket(["branch:a..b"])], "main", "main").length).toBe(1);
  });
});
