// issue-list-cache：调度轮内的列议题缓存 + 写标签后失效（#872，父议题 #861）。
// listIssues 是调用量最大的查询（plan 的 candidates、toPrep、resume-merging / newlySplit 都经过它），
// 同一轮里同一组 include 标签的结果不会变（变的地方都经过本进程的 forge 写方法或 prep 会话），缓存后
// 一轮只查一次。两处失效：
//   · invalidatingForge：本进程的 addLabel / removeLabel / createIssue（成功或抛错都算写过了）之后清空——
//     #393 的「刚打上的标签查不到」不能回来；
//   · prep 会话结束由 main.ts 清一次：prep 的 agent 在沙箱里直接用 gh 打 prepped / human-merge、建子议题，
//     不经过本进程的 forge，只靠 invalidatingForge 会漏。
// 缓存只在一轮内有效（每轮 schedule() 开头清空，ADR 0014：别的控制进程打的标签下一轮才看到，可接受）；
// 只在内存、不落盘（ADR 0009）。落地闸门（humanMergeHold / mainBrokenHold）直接调 forge.listOpenIssues，
// 不经过这里，照旧实时（ADR 0007）。main.ts 有顶层副作用不能直接测，逻辑抽在独立模块里。
// issue-list-cache: the per-pass issue-list cache plus invalidation on label writes (#872, parent #861).
// listIssues is the most-called query (plan's candidates, toPrep and the resume-merging / newlySplit listings all
// flow through it), and within one pass the result for a label set cannot change (every place that changes it goes
// through this process's forge write methods or a prep session), so one query per pass is enough. Two invalidations:
//   · invalidatingForge: after this process's addLabel / removeLabel / createIssue (a throw still counts as a write)
//     the cache clears — #393's "freshly labelled ticket not found" must not come back;
//   · main.ts clears once when a prep session ends: prep's agent labels prepped / human-merge and creates child
//     tickets with gh directly inside the sandbox, bypassing this process's forge, so invalidatingForge alone misses it.
// The cache is valid for one pass only (cleared at the top of every schedule(); ADR 0014: labels written by other
// control processes become visible next pass, acceptable) and is memory-only (ADR 0009). The landing gates
// (humanMergeHold / mainBrokenHold) call forge.listOpenIssues directly, bypassing this, and stay real-time (ADR 0007).
// main.ts has top-level side effects so the logic lives in its own module.

import type { Forge, ForgeIssue } from "./forge.ts";

/**
 * 按标签组合缓存的列议题结果：get 未命中时调 load 并记住结果，命中时直接返回缓存的同一数组；clear 全清。
 * Caches listed issues per label combination: get calls load on a miss and remembers the result, a hit returns the
 * same cached array; clear empties everything.
 */
export function createIssueListCache() {
  // key = include 标签排序后 JSON 串：JSON.stringify 不会有「a,b 拼成一个标签」的歧义。 / key = the sorted include
  // labels as JSON: JSON.stringify avoids the "a,b joining into one label" ambiguity.
  const cache = new Map<string, ForgeIssue[]>();
  return {
    get(labels: string[], load: () => ForgeIssue[]): ForgeIssue[] {
      const key = JSON.stringify([...labels].sort());
      let rows = cache.get(key);
      if (rows === undefined) {
        rows = load();
        cache.set(key, rows);
      }
      return rows;
    },
    clear() {
      cache.clear();
    },
  };
}

/**
 * 包一层 forge：写标签 / 新建议题的动作之后清一次缓存（原方法抛错也清——写可能已在平台上生效），其余方法照
 * redactingForge 用展开透传，不用 Proxy（Forge 的可选方法按「是否存在」判定，Proxy 的无条件 get 会伪造出它）。
 * Wraps a forge: writes to labels / tickets clear the cache afterwards (a thrown error still clears — the write may
 * have taken effect on the platform); every other method passes through via the spread, like redactingForge, without
 * a Proxy (Forge's optional methods are detected by presence, which an unconditional Proxy get would fake).
 */
export function invalidatingForge(forge: Forge, onWrite: () => void): Forge {
  return {
    ...forge,
    addLabel: (id, label) => {
      try {
        forge.addLabel(id, label);
      } finally {
        onWrite();
      }
    },
    removeLabel: (id, label) => {
      try {
        forge.removeLabel(id, label);
      } finally {
        onWrite();
      }
    },
    createIssue: (issue) => {
      try {
        return forge.createIssue(issue);
      } finally {
        onWrite();
      }
    },
  };
}
