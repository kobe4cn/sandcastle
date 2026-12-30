// 依赖图分层纯函数（控制台二期 C4a，#1065，父票 #1032；布局规则见 docs/design/console.md §5「依赖图」）：
// depsLayout 把范围内开着的议题折成 (layer, row) 网格——被挡的排在挡它的右边、有子议题的父议题锚在第 0 层。
// 只认输入里出现的议题号：blockers / parent 指向输入之外（范围外或已关闭，listOpenIssues 不会返回）的一律
// 忽略，不出边、不影响分层。环用「最多 N 轮（N = 节点数）的松弛」求层，第 N 轮仍在变的节点（环上的、或被
// 环挡住的）标 cycle、层封顶在第 N 轮的值，保证终止——全程循环不递归，环不会爆栈。锚在第 0 层的父议题是
// 定位点，不参与松弛（它自己再被谁挡也不挪层）。不 import forge / fs，无状态不落盘（ADR 0020）；标题原样
// 透传（脱敏、截断在 #1066 的面板里做，不要拿它拼任何东西）。入口由 #1066 接上（依赖面板在控制台进程里
// 调它，结果进快照），页面由 #1067 画（x = layer × 节点宽 + 间距，y = row × 节点高 + 间距）。
// The dependency-graph layout pure function (console phase 2 C4a, #1065, parent #1032; layout rules in
// docs/design/console.md §5 "dependency graph"): depsLayout folds the in-range open issues into a (layer, row)
// grid — blocked issues sit right of their blockers, parents that have children anchor at layer 0. Only issue
// numbers present in the input are honored: blockers / parent pointing outside it (out of range or closed,
// listOpenIssues never returns those) are ignored — no edges, no effect on layering. Cycles are laid out with at
// most N rounds of relaxation (N = node count); nodes still moving in round N (on a cycle, or blocked by one) are
// flagged cycle with the layer capped at its round-N value, which guarantees termination — loops only, no
// recursion, so cycles cannot blow the stack. Anchored parents are pins: they do not take part in the relaxation
// (whoever blocks them does not move them). No forge / fs imports, stateless and unsaved (ADR 0020); titles pass
// through verbatim (redaction and truncation happen in #1066's panel — never build anything out of them). #1066
// wires the entry (the deps panel calls this in the console process, results go into the snapshot), #1067 draws
// the page (x = layer × node width + gap, y = row × node height + gap).

/** 节点五态：待动作 / 等审 PR / 在跑 / 被挡 / 排队（「4」是历史名，留着不改、免得改动面变大）。 / The five node states: needs action, PR awaiting review, running, blocked, queued ("4" is a historical name, kept as is to keep the change surface small). */
export type DepsState4 = "action" | "review" | "running" | "blocked" | "queued";

/** 输入议题：议题号、标题、四态、挡它的议题号列表、父议题号（可选）、类型标签（可选，#1302：管线状态类标签筛掉后的前 3 条，deps-panel 生成时清洗并校验；depsLayout 不读它，只随行进快照给看板拷）。 / An input ticket: number, title, state, blocker numbers, optional parent number, optional type labels (#1302: the first 3 after the pipeline-state ones are filtered; deps-panel cleans and validates them when building; depsLayout never reads them — they only ride along in the snapshot for the board to copy). */
export type DepsIssue = {
  number: number;
  title: string;
  state: DepsState4;
  blockers: number[];
  parent?: number;
  labels?: string[];
};

/** 输出节点：网格坐标 layer / row（行按层内议题号升序、0 起）、跨层父子角标 badge、环路标记 cycle。 / An output node: grid coords layer / row (rows ascend by number within a layer, from 0), the cross-layer parent badge, the cycle flag. */
export type DepsNode = {
  number: number;
  layer: number;
  row: number;
  title: string;
  state: DepsState4;
  badge?: number;
  cycle?: boolean;
};

/** 输出连线：blocked 实线（blocker → 被挡者）、parent 虚线（只在相邻层出）。 / An output edge: blocked solid (blocker → blocked), parent dashed (adjacent layers only). */
export type DepsEdge = { from: number; to: number; kind: "blocked" | "parent" };

/** 布局结果：节点按 (layer, row) 排好、连线确定序、下拉用的父议题号升序。 / The layout: nodes ordered by (layer, row), edges in a deterministic order, parent numbers ascending for the dropdown. */
export type DepsLayout = { nodes: DepsNode[]; edges: DepsEdge[]; parents: number[] };

/**
 * 把范围内开着的议题折成分层布局；parentFilter 给了就先留该父议题及其子孙再排层。
 * Folds the in-range open issues into a layered layout; with parentFilter, keeps that parent and its descendants first, then layers them.
 */
export function depsLayout(issues: DepsIssue[], parentFilter?: number): DepsLayout {
  if (parentFilter === undefined) return layout(issues);
  const all = dedupeByNumber(issues);
  const root = all.get(parentFilter);
  // 父议题号不在输入里：空布局。 / The parent number is not in the input: an empty layout.
  if (root === undefined) return { nodes: [], edges: [], parents: [] };
  return layout(subtree(root, all));
}

/** 去重（同号取首个，输入该来自 listOpenIssues 不重号，防御性）。 / Dedupe by number (first wins; the input comes from listOpenIssues with unique numbers — defensive). */
function dedupeByNumber(issues: DepsIssue[]): Map<number, DepsIssue> {
  const all = new Map<number, DepsIssue>();
  for (const i of issues) if (!all.has(i.number)) all.set(i.number, i);
  return all;
}

/** 父议题的子孙集合：沿 parent 反向（谁把我当父）用栈走，带访问集合防 parent 环；不含父议题的祖先。 / The parent's descendant set: walk who-treats-me-as-parent with a stack, a visited set guarding against parent cycles; the parent's own ancestors are not included. */
function subtree(root: DepsIssue, all: Map<number, DepsIssue>): DepsIssue[] {
  const kids = new Map<number, number[]>();
  for (const i of all.values()) {
    if (i.parent === undefined || !all.has(i.parent)) continue;
    if (!kids.has(i.parent)) kids.set(i.parent, []);
    kids.get(i.parent)?.push(i.number);
  }
  const keep = new Set<number>([root.number]);
  const stack = [root.number];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === undefined) break;
    for (const k of kids.get(cur) ?? []) {
      if (keep.has(k)) continue;
      keep.add(k);
      stack.push(k);
    }
  }
  return [...all.values()].filter((i) => keep.has(i.number));
}

/** 对（去重后的）输入排层出边。 / Layers the (deduped) input and produces the edges. */
function layout(issues: DepsIssue[]): DepsLayout {
  const all = dedupeByNumber(issues);
  const list = [...all.values()];

  // 有效关系：blocker 去重升序、parent 指向输入内的才认（自指 parent 丢弃；自指 blocker 保留——自环即环）。
  // Valid relations: blockers deduped ascending, parent only when it points inside the input (self-parent is
  // dropped; a self-blocker is kept — a self-loop is a cycle).
  const blockersOf = new Map<number, number[]>();
  const parentOf = new Map<number, number>();
  for (const i of list) {
    const seen = new Set<number>();
    const bs: number[] = [];
    for (const b of i.blockers) {
      if (seen.has(b) || !all.has(b)) continue;
      seen.add(b);
      bs.push(b);
    }
    bs.sort((a, b) => a - b);
    blockersOf.set(i.number, bs);
    if (i.parent !== undefined && i.parent !== i.number && all.has(i.parent)) {
      parentOf.set(i.number, i.parent);
    }
  }
  const isAnchor = new Set(parentOf.values());
  const anchored = (n: number) => isAnchor.has(n) || ((blockersOf.get(n)?.length ?? 0) === 0 && !parentOf.has(n));

  // 松弛求层：锚定点恒 0，其余每轮取 max(各 blocker 层 + 1, 父层 + 1)、同轮同快照同步更新；最多 N 轮，
  // 第 N 轮仍在变的（环上的、被环挡住的）记进 movers 标 cycle。
  // Relaxation: anchors stay 0; everyone else takes max(blocker layers + 1, parent layer + 1) each round from the
  // same snapshot, updated simultaneously; at most N rounds, and those still moving in round N (on a cycle or
  // blocked by one) land in movers for the cycle flag.
  const layers = new Map<number, number>();
  for (const i of list) layers.set(i.number, 0);
  const layerOf = (n: number) => layers.get(n) ?? 0;
  let movers: number[] = [];
  for (let round = 1; round <= list.length; round++) {
    const prev = new Map(layers);
    const changed: number[] = [];
    for (const i of list) {
      let l = 0;
      if (!anchored(i.number)) {
        for (const b of blockersOf.get(i.number) ?? []) l = Math.max(l, (prev.get(b) ?? 0) + 1);
        const p = parentOf.get(i.number);
        if (p !== undefined) l = Math.max(l, (prev.get(p) ?? 0) + 1);
      }
      layers.set(i.number, l);
      if (l !== (prev.get(i.number) ?? 0)) changed.push(i.number);
    }
    movers = changed;
    if (changed.length === 0) break;
  }
  const cyclic = new Set(movers);

  // 节点按 (layer, 议题号) 排、层内给 row；parent 边只在相邻层出，跨层不出边、改给子节点 badge。
  // Nodes ordered by (layer, number), rows within a layer; the parent edge only between adjacent layers —
  // otherwise no edge and the child carries the badge.
  const ordered = [...list].sort((a, b) => layerOf(a.number) - layerOf(b.number) || a.number - b.number);
  const rowsByLayer = new Map<number, number>();
  const nodes: DepsNode[] = ordered.map((i) => {
    const layer = layerOf(i.number);
    const row = rowsByLayer.get(layer) ?? 0;
    rowsByLayer.set(layer, row + 1);
    const node: DepsNode = { number: i.number, layer, row, title: i.title, state: i.state };
    const p = parentOf.get(i.number);
    if (p !== undefined && layer - layerOf(p) !== 1) node.badge = p;
    if (cyclic.has(i.number)) node.cycle = true;
    return node;
  });

  const edges: DepsEdge[] = [];
  for (const i of ordered) {
    for (const b of blockersOf.get(i.number) ?? []) edges.push({ from: b, to: i.number, kind: "blocked" });
  }
  for (const i of ordered) {
    const p = parentOf.get(i.number);
    if (p !== undefined && layerOf(i.number) - layerOf(p) === 1) edges.push({ from: p, to: i.number, kind: "parent" });
  }

  const parents = [...new Set(parentOf.values())].sort((a, b) => a - b);
  return { nodes, edges, parents };
}
