// depsLayout 的分层锁定测试（控制台二期 C4a，#1065）：一条用例对应票里一条验收标准——空数据；被挡的排在
// 挡它的右边；Parent 只在相邻层画边、跨层改角标；blocker 指向范围外不画边也不影响分层；环路不死循环、环上
// 节点照常出图并标 cycle；按父议题筛选只留该父及其子孙；另锁行序、重复 blocker 去重与标题原样透传。
// Layering-lock tests for depsLayout (console phase 2 C4a, #1065): one case per acceptance bullet — empty data;
// blocked right of blockers; parent edges only between adjacent layers, cross-layer becomes a badge; out-of-range
// blockers draw nothing and don't affect layering; cycles terminate and flag cycle; filtering by parent keeps
// only that parent and its descendants; plus row order, duplicate-blocker dedupe and verbatim titles.
import { describe, expect, it } from "vitest";
import { depsLayout, type DepsIssue, type DepsLayout } from "../src/console/deps-graph.ts";

/** 造一个议题：默认 action、无 blocker、无父，只覆盖要断言的字段。 / Make one ticket: action by default, no blockers, no parent — only the asserted fields. */
const iss = (n: number, opts: Partial<Omit<DepsIssue, "number">> = {}): DepsIssue => ({
  title: `标题 ${n}`,
  state: "action",
  blockers: [],
  ...opts,
  number: n,
});

/** 按议题号取节点（不存在时测试自己失败）。 / Fetch a node by number (a miss fails the test on its own). */
const node = (l: DepsLayout, n: number) => {
  const found = l.nodes.find((x) => x.number === n);
  if (!found) throw new Error(`#${n} 不在 nodes 里 / missing from nodes`);
  return found;
};

describe("depsLayout 空数据", () => {
  it("空数组返回三个空数组", () => {
    expect(depsLayout([])).toEqual({ nodes: [], edges: [], parents: [] });
  });
});

describe("depsLayout 分层", () => {
  it("A 挡 B、B 挡 C：层 0/1/2，两条 blocked 边", () => {
    const l = depsLayout([iss(1), iss(2, { blockers: [1] }), iss(3, { blockers: [2] })]);
    expect(node(l, 1).layer).toBe(0);
    expect(node(l, 2).layer).toBe(1);
    expect(node(l, 3).layer).toBe(2);
    expect(l.edges).toEqual([
      { from: 1, to: 2, kind: "blocked" },
      { from: 2, to: 3, kind: "blocked" },
    ]);
    expect(l.parents).toEqual([]);
  });

  it("四节点的链收敛到层 0/1/2/3（N 轮上限够链到底）", () => {
    const l = depsLayout([iss(1), iss(2, { blockers: [1] }), iss(3, { blockers: [2] }), iss(4, { blockers: [3] })]);
    expect(l.nodes.map((n) => [n.number, n.layer])).toEqual([
      [1, 0],
      [2, 1],
      [3, 2],
      [4, 3],
    ]);
  });

  it("同层按议题号升序给行（0 起），节点按 (layer, row) 排", () => {
    const l = depsLayout([iss(4, { blockers: [1, 2, 3] }), iss(2), iss(3), iss(1)]);
    expect(node(l, 1).row).toBe(0);
    expect(node(l, 2).row).toBe(1);
    expect(node(l, 3).row).toBe(2);
    expect(node(l, 4)).toMatchObject({ layer: 1, row: 0 });
    expect(l.nodes.map((n) => n.number)).toEqual([1, 2, 3, 4]);
  });
});

describe("depsLayout 父子边", () => {
  it("父第 0 层、子第 1 层：一条 parent 边、无角标，parents 给被引用的父", () => {
    const l = depsLayout([iss(1), iss(2, { parent: 1 })]);
    expect(node(l, 1).layer).toBe(0);
    expect(node(l, 2).layer).toBe(1);
    expect(l.edges).toEqual([{ from: 1, to: 2, kind: "parent" }]);
    expect(node(l, 2).badge).toBeUndefined();
    expect(l.parents).toEqual([1]);
  });

  it("子被别的议题挡到第 2 层：不画 parent 边、子节点 badge 为父号", () => {
    // 挡链 4 → 3 → 2 把子顶到第 2 层，父 1 还在第 0 层：跨层不出 parent 边、改角标。
    // The chain 4 → 3 → 2 pushes the child to layer 2 while parent 1 stays at layer 0: no parent edge across
    // layers, a badge instead.
    const l = depsLayout([iss(1), iss(4), iss(3, { blockers: [4] }), iss(2, { blockers: [3], parent: 1 })]);
    expect(node(l, 2).layer).toBe(2);
    expect(l.edges).toEqual([
      { from: 4, to: 3, kind: "blocked" },
      { from: 3, to: 2, kind: "blocked" },
    ]);
    expect(node(l, 2).badge).toBe(1);
    expect(l.parents).toEqual([1]);
  });

  it("有子议题的父议题锚在第 0 层：自己被挡也不挪层", () => {
    // 1 是 2 的父、又被 3 挡：1 锚定 0 层不挪（父议题是定位点，不参与松弛），子 2 = 1+1 与父相邻照画虚线。
    // 1 is 2's parent and is itself blocked by 3: 1 stays anchored at layer 0 (parents are anchors and take no
    // part in the relaxation), child 2 = 1+1 is adjacent, so the dashed edge is still drawn.
    const l = depsLayout([iss(1, { blockers: [3] }), iss(3), iss(2, { parent: 1 })]);
    expect(node(l, 1).layer).toBe(0);
    expect(node(l, 2).layer).toBe(1);
    expect(l.edges).toEqual([
      { from: 3, to: 1, kind: "blocked" },
      { from: 1, to: 2, kind: "parent" },
    ]);
    expect(node(l, 2).badge).toBeUndefined();
  });

  it("两个父议题时 parents 升序", () => {
    const l = depsLayout([iss(7), iss(3, { parent: 7 }), iss(5), iss(4, { parent: 5 })]);
    expect(l.parents).toEqual([5, 7]);
  });
});

describe("depsLayout 范围外的引用", () => {
  it("blocker 号不在输入里：不出边、被挡者仍在第 0 层", () => {
    const l = depsLayout([iss(2, { blockers: [99] })]);
    expect(l.edges).toEqual([]);
    expect(node(l, 2).layer).toBe(0);
    expect(l.parents).toEqual([]);
  });

  it("parent 号不在输入里：不进 parents、不影响分层", () => {
    const l = depsLayout([iss(2, { parent: 99 })]);
    expect(l.edges).toEqual([]);
    expect(node(l, 2).layer).toBe(0);
    expect(l.parents).toEqual([]);
  });

  it("重复 blocker 去重：同一条边只出一次", () => {
    const l = depsLayout([iss(1), iss(2, { blockers: [1, 1] })]);
    expect(l.edges).toEqual([{ from: 1, to: 2, kind: "blocked" }]);
  });
});

describe("depsLayout 环路", () => {
  // 不给这个用例加超时：默认 5s 超时就是兜底，实现死循环会在这里红。
  // No explicit timeout here: the default 5s is the backstop — a looping implementation goes red right here.
  it("A 挡 B、B 挡 A：函数返回，两节点都在图里并标 cycle", () => {
    const l = depsLayout([iss(1, { blockers: [2] }), iss(2, { blockers: [1] })]);
    expect(node(l, 1).cycle).toBe(true);
    expect(node(l, 2).cycle).toBe(true);
    expect(node(l, 1).layer).toBe(node(l, 2).layer);
    expect(node(l, 1).layer).toBeGreaterThan(0);
    expect(l.edges).toEqual([
      { from: 2, to: 1, kind: "blocked" },
      { from: 1, to: 2, kind: "blocked" },
    ]);
  });

  it("被环挡住的议题也标 cycle，层封顶在同一层", () => {
    const l = depsLayout([iss(1, { blockers: [2] }), iss(2, { blockers: [1] }), iss(3, { blockers: [1] })]);
    expect(node(l, 3).cycle).toBe(true);
    expect(node(l, 3).layer).toBe(node(l, 1).layer);
    expect(node(l, 1).cycle).toBe(true);
  });
});

describe("depsLayout 按父议题筛选", () => {
  const issues = [
    iss(1),
    iss(2, { parent: 1 }),
    iss(3, { blockers: [2], parent: 1 }),
    iss(4),
    iss(5, { parent: 4 }),
  ];

  it("筛选父议题 1：只剩该父及其子孙，子集重新排层", () => {
    const l = depsLayout(issues, 1);
    expect(l.nodes.map((n) => n.number)).toEqual([1, 2, 3]);
    expect(node(l, 1).layer).toBe(0);
    expect(node(l, 2).layer).toBe(1);
    expect(node(l, 3).layer).toBe(2);
    expect(l.parents).toEqual([1]);
    expect(l.edges).toContainEqual({ from: 1, to: 2, kind: "parent" });
    expect(l.edges).toContainEqual({ from: 2, to: 3, kind: "blocked" });
  });

  it("筛选父议题 4：别的父的子议题不在", () => {
    const l = depsLayout(issues, 4);
    expect(l.nodes.map((n) => n.number)).toEqual([4, 5]);
    expect(l.parents).toEqual([4]);
  });

  it("父议题号不在输入里：空布局", () => {
    expect(depsLayout(issues, 99)).toEqual({ nodes: [], edges: [], parents: [] });
  });

  it("子孙带 parent 环也终止：只留可达的节点", () => {
    // 6 与 7 互为父子（环），8 的父是 7；从 6 筛可达集恰好 6、7、8，访问集合防沿环打转。
    // 6 and 7 are each other's parent (a cycle), 8's parent is 7; filtering from 6 reaches exactly 6, 7, 8 —
    // the visited set keeps the walk from spinning on the cycle.
    const l = depsLayout([iss(6, { parent: 7 }), iss(7, { parent: 6 }), iss(8, { parent: 7 })], 6);
    expect(l.nodes.map((n) => n.number)).toEqual([6, 7, 8]);
  });
});

describe("depsLayout 透传与状态", () => {
  it("标题原样透传（控制字符不加工），state 原样带上", () => {
    const title = "坏标题\t\n↖伪装";
    const l = depsLayout([iss(1, { title, state: "running" })]);
    expect(node(l, 1).title).toBe(title);
    expect(node(l, 1).state).toBe("running");
    expect(node(l, 1).badge).toBeUndefined();
    expect(node(l, 1).cycle).toBeUndefined();
  });
});
