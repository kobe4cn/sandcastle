// 范围（#370 子票 1、ADR 0014）：SANDCASTLE_SCOPE / --scope 的 label: 写法——解析、票在不在范围内、
// listIssues 的过滤。两个控制进程用不同范围各跑各的票，靠这些纯函数挡住范围外的票。
// Scope (#370 sub-ticket 1, ADR 0014): the label: form of SANDCASTLE_SCOPE / --scope — parsing, whether a ticket
// is in scope, and the listIssues filter. Two control processes with different scopes each mind their own tickets;
// these pure functions keep out-of-scope tickets out.
import { describe, expect, it } from "vitest";
import { setTermLanguage } from "../src/term.ts";
import { checkScope, inScope, listedInScope, parseScope, rawScope, resolveScope, scopeArg, scopeLine } from "../src/scope.ts";

describe("scopeArg（命令行 --scope）", () => {
  it("--scope <值> 和 --scope=<值> 都能取到", () => {
    expect(scopeArg(["--scope", "label:owner:alice"])).toBe("label:owner:alice");
    expect(scopeArg(["--scope=label:owner:alice"])).toBe("label:owner:alice");
  });

  it("没写时 undefined", () => {
    expect(scopeArg([])).toBeUndefined();
    expect(scopeArg(["--verbose"])).toBeUndefined();
  });

  it("明确给了 --scope 但值缺失、为空或只有空白时抛错并给出正确写法（不当作没设、不放行全仓库）", () => {
    for (const args of [["--scope"], ["--scope="], ["--scope", ""], ["--scope", "  "], ["--scope=  "], ["--scope", "--verbose"]]) {
      expect(() => scopeArg(args)).toThrow(/label:<标签名>|label:<name>/);
    }
  });

  it("命令行给了空值、.env 有值时也报错，不静默改用 .env", () => {
    expect(() => rawScope(scopeArg(["--scope="]), "label:team-b")).toThrow(/label:<标签名>|label:<name>/);
    expect(() => rawScope(scopeArg(["--scope"]), "label:team-b")).toThrow(/label:<标签名>|label:<name>/);
  });
});

describe("rawScope（两个来源，命令行在前）", () => {
  it("两处都设了以命令行为准（.env 的被盖住）", () => {
    expect(rawScope("label:team-a", "label:team-b")).toBe("label:team-a");
  });

  it("命令行没设时用 .env 的值；空白当没设；两处都没设是 undefined", () => {
    expect(rawScope(undefined, "label:team-b")).toBe("label:team-b");
    expect(rawScope("  ", "label:team-b")).toBe("label:team-b");
    expect(rawScope(undefined, undefined)).toBeUndefined();
  });
});

describe("resolveScope", () => {
  it("空文本（没设、只有空白）得 undefined，设了照 parseScope 解析", () => {
    expect(resolveScope(undefined, () => "alice")).toBeUndefined();
    expect(resolveScope("  ", () => "alice")).toBeUndefined();
    expect(resolveScope("label:owner:alice", () => "alice")).toEqual({ labels: ["owner:alice"], text: "label:owner:alice" });
  });

  it("写错时照 parseScope 抛错", () => {
    expect(() => resolveScope("assignee:alice", () => "alice")).toThrow(/暂不支持/u);
  });
});

describe("checkScope（scope.required 的拒绝启动）", () => {
  it("required 打开但没设范围：返回拒绝提示，写明两种设置方法", () => {
    const message = checkScope(undefined, true);
    expect(message).toBeDefined();
    expect(message).toContain("SANDCASTLE_SCOPE");
    expect(message).toContain("--scope");
    expect(message).toContain(".sandcastle/.env");
  });

  it("required 打开、设了范围时不拒绝；required 关掉时设不设都不拒绝", () => {
    expect(checkScope("label:owner:alice", true)).toBeUndefined();
    expect(checkScope(undefined, false)).toBeUndefined();
    expect(checkScope("label:owner:alice", false)).toBeUndefined();
  });
});

describe("scopeLine（启动日志第一行）", () => {
  it("写出只处理带范围标签且带 Sandcastle 标签的票", () => {
    expect(scopeLine(parseScope("label:owner:alice"))).toBe("本次只处理：带 owner:alice 标签且带 Sandcastle 标签的票");
    expect(scopeLine(parseScope("label:team-a, label:owner:alice"))).toBe("本次只处理：带 team-a、owner:alice 标签且带 Sandcastle 标签的票");
  });

  it("英文文案：setTermLanguage(\"en\") 后是英文", () => {
    setTermLanguage("en", {});
    expect(scopeLine(parseScope("label:owner:alice"))).toBe(
      "This run handles only tickets with both the owner:alice and Sandcastle labels",
    );
    expect(checkScope(undefined, true)).toContain("scope.required");
    setTermLanguage("zh", {});
  });
});

const issue = (labels: string[]) => ({ labels });

describe("parseScope", () => {
  it("第一个冒号后面的全部内容都算标签名：label:owner:alice 的标签是 owner:alice", () => {
    expect(parseScope("label:owner:alice")).toEqual({ labels: ["owner:alice"], text: "label:owner:alice" });
  });

  it("逗号分隔的多项是「且」，都要带齐", () => {
    expect(parseScope("label:team-a, label:owner:alice").labels).toEqual(["team-a", "owner:alice"]);
  });

  it("写法不合法时报错，错误里给出正确写法", () => {
    expect(() => parseScope("owner:alice")).toThrow(/label:/u);
    expect(() => parseScope("label:")).toThrow(/label:/u);
  });

  it("assignee: 写法暂不支持（下一张子票放开），错误里写明", () => {
    expect(() => parseScope("assignee:alice")).toThrow(/暂不支持/u);
    expect(() => parseScope("assignee:@me")).toThrow(/label:/u);
  });
});

describe("inScope", () => {
  const scope = parseScope("label:owner:alice");

  it("没设范围时所有票都在范围内（行为不变）", () => {
    expect(inScope(undefined, issue(["Sandcastle"]))).toBe(true);
  });

  it("带范围标签的票在范围内，不带的不在", () => {
    expect(inScope(scope, issue(["Sandcastle", "owner:alice"]))).toBe(true);
    expect(inScope(scope, issue(["Sandcastle", "owner:bob"]))).toBe(false);
    expect(inScope(scope, issue(["Sandcastle"]))).toBe(false);
  });

  it("多个范围标签要同时带齐", () => {
    const both = parseScope("label:team-a,label:owner:alice");
    expect(inScope(both, issue(["team-a", "owner:alice"]))).toBe(true);
    expect(inScope(both, issue(["team-a"]))).toBe(false);
  });
});

describe("listedInScope（listIssues 的过滤）", () => {
  const scope = parseScope("label:owner:alice");
  const repoWide = ["sandcastle:main-broken", "flaky"];

  it("带 main-broken / flaky 的票不受范围限制", () => {
    expect(listedInScope(scope, issue(["sandcastle:main-broken"]), ["Sandcastle"], repoWide)).toBe(true);
    expect(listedInScope(scope, issue(["flaky", "Sandcastle"]), ["Sandcastle"], repoWide)).toBe(true);
  });

  it("include 里含这两个标签的调用整体不受范围限制", () => {
    expect(listedInScope(scope, issue(["什么标签都行"]), ["flaky"], repoWide)).toBe(true);
    expect(listedInScope(scope, issue(["什么标签都行"]), ["sandcastle:main-broken", "Sandcastle"], repoWide)).toBe(true);
  });

  it("其余票按范围过滤；没设范围时全留（行为不变）", () => {
    expect(listedInScope(scope, issue(["owner:alice"]), ["Sandcastle"], repoWide)).toBe(true);
    expect(listedInScope(scope, issue(["owner:bob"]), ["Sandcastle"], repoWide)).toBe(false);
    expect(listedInScope(undefined, issue(["owner:bob"]), ["Sandcastle"], repoWide)).toBe(true);
  });
});
