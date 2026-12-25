// 按轮列议题缓存 + 写标签失效包装的契约（#872，父议题 #861）：同一轮里同一组标签只查一次 forge，
// 本进程写标签（addLabel / removeLabel / createIssue）后失效，prep 结束由调用方 clear。
// Contract of the per-pass issue-list cache and the write-invalidating forge wrapper (#872, parent #861): the same
// label set queries the forge once per pass; writes through this process (addLabel / removeLabel / createIssue)
// invalidate it, and the caller clears when a prep session ends.

import { describe, expect, it } from "vitest";
import { createIssueListCache, invalidatingForge } from "../src/issue-list-cache.ts";
import type { Forge, ForgeIssue } from "../src/forge.ts";

const issue = (n: number): ForgeIssue => ({
  number: n,
  title: `t${n}`,
  body: "",
  labels: ["Sandcastle"],
  updatedAt: "u",
  author: { login: "alice", bot: false },
  assignees: [],
});

describe("createIssueListCache", () => {
  it("同一组标签第二次 get 命中缓存不再查；不同标签组合各自查；clear() 后重新查", () => {
    const cache = createIssueListCache();
    let loads = 0;
    const load = () => [issue(++loads)];
    expect(cache.get(["Sandcastle"], load)).toEqual([issue(1)]);
    expect(cache.get(["Sandcastle"], load)).toEqual([issue(1)]);
    expect(loads).toBe(1);
    expect(cache.get(["Sandcastle", "ready-for-agent"], load)).toEqual([issue(2)]);
    expect(loads).toBe(2);
    cache.clear();
    expect(cache.get(["Sandcastle"], load)).toEqual([issue(3)]);
    expect(loads).toBe(3);
  });

  it("标签顺序不同也命中同一缓存（key 按排序拼）", () => {
    const cache = createIssueListCache();
    let loads = 0;
    const load = () => [issue(++loads)];
    expect(cache.get(["ready-for-agent", "Sandcastle"], load)).toEqual([issue(1)]);
    expect(cache.get(["Sandcastle", "ready-for-agent"], load)).toEqual([issue(1)]);
    expect(loads).toBe(1);
  });

  it("命中时返回缓存里的同一个数组（load 未再调用）", () => {
    const cache = createIssueListCache();
    const rows = [issue(1)];
    expect(cache.get(["Sandcastle"], () => rows)).toBe(rows);
    expect(cache.get(["Sandcastle"], () => [issue(2)])).toBe(rows);
  });
});

describe("invalidatingForge", () => {
  /** 只实现被包装覆盖的方法和一名读方法的假 forge，cast 成 Forge（照 test/promote.test.ts 的写法）。 */
  function fakeForge() {
    const calls: string[] = [];
    let throwing = false;
    const inner = {
      addLabel(id: string, label: string) {
        calls.push(`add ${label}`);
        if (throwing) throw new Error("boom");
      },
      removeLabel(id: string, label: string) {
        calls.push(`remove ${label}`);
        if (throwing) throw new Error("boom");
      },
      createIssue(issue: { title: string; body: string; labels: string[] }) {
        calls.push(`create ${issue.title}`);
        if (throwing) throw new Error("boom");
        return "42";
      },
      viewerLogin() {
        calls.push("viewer");
        return "host";
      },
    } as unknown as Forge;
    return { inner, calls, fail: () => (throwing = true) };
  }

  it("addLabel / removeLabel / createIssue 之后缓存失效，下次 get 重新查；返回值原样透传", () => {
    const cache = createIssueListCache();
    let loads = 0;
    const load = () => [issue(++loads)];
    cache.get(["Sandcastle"], load);
    const { inner } = fakeForge();
    const forge = invalidatingForge(inner, () => cache.clear());
    expect(forge.addLabel("7", "ready-for-agent")).toBeUndefined();
    expect(cache.get(["Sandcastle"], load)).toEqual([issue(2)]);
    expect(forge.removeLabel("7", "ready-for-agent")).toBeUndefined();
    expect(cache.get(["Sandcastle"], load)).toEqual([issue(3)]);
    expect(forge.createIssue({ title: "n", body: "b", labels: ["Sandcastle"] })).toBe("42");
    expect(cache.get(["Sandcastle"], load)).toEqual([issue(4)]);
    expect(loads).toBe(4);
  });

  it("写方法抛错时也失效（下次 get 重新查）", () => {
    const cache = createIssueListCache();
    let loads = 0;
    const load = () => [issue(++loads)];
    cache.get(["Sandcastle"], load);
    const { inner, fail } = fakeForge();
    const forge = invalidatingForge(inner, () => cache.clear());
    fail();
    expect(() => forge.addLabel("7", "x")).toThrow();
    expect(() => forge.removeLabel("7", "x")).toThrow();
    expect(() => forge.createIssue({ title: "n", body: "b", labels: [] })).toThrow();
    // 三次失败都各自失效过；最后一次失效后缓存为空，这里重新查。
    expect(cache.get(["Sandcastle"], load)).toEqual([issue(2)]);
    expect(loads).toBe(2);
  });

  it("没覆盖的读方法（viewerLogin）不失效缓存", () => {
    const cache = createIssueListCache();
    let loads = 0;
    const load = () => [issue(++loads)];
    cache.get(["Sandcastle"], load);
    const { inner, calls } = fakeForge();
    const forge = invalidatingForge(inner, () => cache.clear());
    expect(forge.viewerLogin()).toBe("host");
    expect(cache.get(["Sandcastle"], load)).toEqual([issue(1)]);
    expect(loads).toBe(1);
    expect(calls).toContain("viewer");
  });
});
