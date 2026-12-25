// 兜底完整测试的按分支计数状态（#603、ADR 0016 + 0013）：议题合并到哪个目标分支就计在谁名下——顶层一份是
// baseBranch 的，`branches` 里每个集成分支一份；攒够 mainCheckEvery 个就对那个分支跑一次兜底、开（或追加到）
// 那个分支自己的 main-broken 议题。状态文件是旧格式（没有 `branches`）时顶层照旧读（旧版本忽略未知字段的约定
// 反过来也成立）；形状不对回落为空。main.ts 只做编排（读写文件、跑门槛、新建议题 / 评论），判断都收在这里便于测试。
// The per-branch counting state for the fallback full runs (#603, ADR 0016 + 0013): a merged ticket counts towards its
// own target branch — the top level is the baseBranch's copy and `branches` holds one per integration branch; once
// mainCheckEvery accumulate, a fallback runs against that branch and opens (or appends to) that branch's own main-broken
// ticket. A state file in the old format (no `branches`) reads with the top level as before (the old-versions-ignore-
// unknown-fields contract holds in reverse too); a wrong shape falls back to empty. main.ts only orchestrates (file
// I/O, gates, ticket comments); the decisions live here for testability.
import type { ForgeIssue } from "./forge.ts";
import { mainBrokenTarget } from "./target-branch.ts";

/** 一份计数：上次兜底通过的提交、上次通过以来攒下的按依赖选测试的议题数。 / One counting copy: the commit of the last passing fallback and the dependency-selected tickets merged since. */
export type BranchCheck = { lastPass: string | null; selectedSince: number };

/**
 * 兜底计数的落盘状态（`.sandcastle/logs/main-check.json`）：顶层是 baseBranch 的计数，`branches` 里每个集成分支
 * 一份（可选：旧文件没有）。只加可选字段，旧版本写的文件照常读（ADR 0013）。
 * The persisted fallback counter (`.sandcastle/logs/main-check.json`): the top level is the baseBranch's copy, with one
 * per integration branch under `branches` (optional: old files have none). Only an optional field is added, so files
 * written by older versions still read (ADR 0013).
 */
export type MainCheckState = { lastPass: string | null; selectedSince: number; branches?: Record<string, BranchCheck> };

/** 一份计数的形状（顶层和 branches 里的项同构）：lastPass 是 string 或 null、selectedSince 是数字。 / The shape of one counting copy (the top level and a branches entry alike): lastPass a string or null, selectedSince a number. */
const isCount = (v: unknown): v is BranchCheck => {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  return (c.lastPass === null || typeof c.lastPass === "string") && typeof c.selectedSince === "number";
};

/**
 * 读回落盘状态：顶层形状不对（非对象、字段类型不对）整体回落为空；`branches` 里形状不对的项丢掉、其余保留
 * （ADR 0013：坏一项不废整个文件）。
 * Read the persisted state back: a wrong top-level shape (not an object, mistyped fields) falls back to empty
 * wholesale; inside `branches`, mistyped entries are dropped and the rest kept (ADR 0013: one bad entry doesn't void
 * the whole file).
 */
export function parseMainCheck(raw: unknown): MainCheckState {
  if (!isCount(raw)) return { lastPass: null, selectedSince: 0 };
  const base: BranchCheck = { lastPass: raw.lastPass, selectedSince: raw.selectedSince };
  const rawBranches = (raw as Record<string, unknown>).branches;
  if (typeof rawBranches !== "object" || rawBranches === null) return base;
  const kept: Record<string, BranchCheck> = {};
  for (const [name, entry] of Object.entries(rawBranches as Record<string, unknown>)) {
    if (isCount(entry)) kept[name] = { lastPass: entry.lastPass, selectedSince: entry.selectedSince };
  }
  return { ...base, branches: kept };
}

/**
 * 取某张分支的计数：base 取顶层，集成分支取 `branches` 里那份、没有就给空计数（从头攒）。
 * 返回新对象，调用方改它不动入参。
 * The counting copy for one branch: base reads the top level, an integration branch its `branches` entry, an empty
 * copy when absent (counting from scratch). Returns a fresh object, so callers may mutate it without touching the input.
 */
export function branchCheck(s: MainCheckState, branch: string, base: string): BranchCheck {
  if (branch === base) return { lastPass: s.lastPass, selectedSince: s.selectedSince };
  return { ...(s.branches?.[branch] ?? { lastPass: null, selectedSince: 0 }) };
}

/**
 * 写回某张分支的计数（不改入参）：base 写顶层、保留 `branches`；其他分支只写 `branches[branch]`、顶层不动。
 * Record one branch's counting copy back (without mutating the input): base goes top-level with `branches` kept;
 * another branch only writes `branches[branch]`, leaving the top level alone.
 */
export function withBranchCheck(s: MainCheckState, branch: string, base: string, v: BranchCheck): MainCheckState {
  if (branch === base) return { ...s, lastPass: v.lastPass, selectedSince: v.selectedSince };
  return { ...s, branches: { ...s.branches, [branch]: { lastPass: v.lastPass, selectedSince: v.selectedSince } } };
}

/**
 * 开着的 main-broken 议题里属于这个分支的（#603、ADR 0016）：只留 `mainBrokenTarget` 解析为 branch 的议题——不带
 * `branch:` 标签的解析为 base（base 的议题不算任何集成分支的），解析出错的议题（多个 `branch:` 标签、名字不合法）
 * 不算任何分支的。新建议题前的「已有议题」和新建议题后的去重共用，都只在同分支内做。
 * Which of the open main-broken tickets belong to this branch (#603, ADR 0016): keep only those whose
 * `mainBrokenTarget` resolves to branch — one without a `branch:` label resolves to base (a base ticket isn't any
 * integration branch's), and a resolution failure (several `branch:` labels, an illegal name) belongs to no branch.
 * Shared by the look-before-opening check and the post-open dedup, both within one branch.
 */
export function sameBranchMainBroken<T extends Pick<ForgeIssue, "labels" | "number">>(open: T[], branch: string, base: string): T[] {
  return open.filter((i) => mainBrokenTarget(i, base) === branch);
}
