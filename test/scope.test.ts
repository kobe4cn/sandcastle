import { describe, expect, it } from "vitest";
import { inScope, parseScope, resolveScope, scopeArg, scopeMarks, scopeMissing } from "../src/scope.ts";

const issue = (labels: string[], assignees?: string[]) => ({ labels, assignees });

describe("parseScope", () => {
  it("空文本不限范围", () => {
    expect(parseScope(undefined)).toBeUndefined();
    expect(parseScope("  ")).toBeUndefined();
  });
  it("逗号分隔的多项都解析出来", () => {
    expect(parseScope("assignee:@me, label:team-a")?.terms).toEqual([
      { kind: "assignee", login: "@me" },
      { kind: "label", name: "team-a" },
    ]);
  });
  it("写错的项抛出并点名", () => {
    expect(() => parseScope("owner:alice")).toThrow(/owner:alice/);
    expect(() => parseScope("label:")).toThrow(/label:/);
  });
});

describe("resolveScope", () => {
  it("@me 换成宿主机登录名", () => {
    const s = resolveScope(parseScope("assignee:@me")!, () => "alice");
    expect(s.terms).toEqual([{ kind: "assignee", login: "alice" }]);
  });
  it("没用 @me 时不查登录名", () => {
    const viewer = () => {
      throw new Error("不该调用");
    };
    expect(resolveScope(parseScope("label:x")!, viewer).terms).toEqual([{ kind: "label", name: "x" }]);
  });
});

describe("inScope", () => {
  const alice = parseScope("assignee:alice");
  it("没设范围时都在范围内", () => {
    expect(inScope(issue([]), undefined)).toBe(true);
  });
  it("按指派人筛，不分大小写", () => {
    expect(inScope(issue([], ["Alice"]), alice)).toBe(true);
    expect(inScope(issue([], ["bob"]), alice)).toBe(false);
    expect(inScope(issue([]), alice)).toBe(false);
  });
  it("多项是「且」", () => {
    const s = parseScope("assignee:alice,label:team-a");
    expect(inScope(issue(["team-a"], ["alice"]), s)).toBe(true);
    expect(inScope(issue([], ["alice"]), s)).toBe(false);
    expect(inScope(issue(["team-a"], ["bob"]), s)).toBe(false);
  });
  it("豁免标签（main-broken、flaky）不受范围限制", () => {
    expect(inScope(issue(["sandcastle:main-broken"]), alice, ["sandcastle:main-broken"])).toBe(true);
  });
});

describe("scopeArg / scopeMissing / scopeMarks", () => {
  it("取 --scope 的两种写法", () => {
    expect(scopeArg(["--scope", "label:x"])).toBe("label:x");
    expect(scopeArg(["--scope=assignee:@me"])).toBe("assignee:@me");
    expect(scopeArg(["--other"])).toBeUndefined();
  });
  it("要求范围而没设时拒绝", () => {
    expect(scopeMissing(undefined, true)).toBe(true);
    expect(scopeMissing(undefined, false)).toBe(false);
    expect(scopeMissing(parseScope("label:x"), true)).toBe(false);
  });
  it("子票要补的指派人和标签", () => {
    expect(scopeMarks(parseScope("assignee:alice,label:team-a"))).toEqual({ assignees: ["alice"], labels: ["team-a"] });
    expect(scopeMarks(undefined)).toEqual({ assignees: [], labels: [] });
  });
});
