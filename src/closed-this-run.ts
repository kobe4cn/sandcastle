// closed-this-run：本次运行里已合并 / 已认定关闭的议题号集合，合并后主动关议题（#519）。
// PR 正文 `closes #n` 关议题是 forge 异步做的：下一轮调度列议题时刚合并的议题还报 OPEN，plan 又把它开工，
// 白占一个空位和一次 implement 会话（议题分支已删，会话只能落到「没有改动」）。两个动作堵住这个窗口：
//   · 记集合 + filterOpen：合并成功的议题和本轮清理认定已关闭的议题记进内存集合，唯一的列议题入口把它过滤掉，
//     同一轮及之后都不再 plan（也修「同一轮清理知道议题关了、plan 还列它」的循环）。
//   · closeAfterMerge：合并成功后控制进程先查 issueState 再主动关议题（GitLab 的 closeIssue 先评论再关，
//     已关闭时会多一条评论，所以先判断、不靠吞错误）；关不上只警告，绝不抛——抛了会让已合并的议题走失败出口。
// 集合只在内存、不落盘（ADR 0009，本地状态可丢：丢了最多多问一次 issueState，行为退回现状）；也只管本
// 进程（ADR 0014，多控制进程时别的进程靠 forge 状态兜底）。main.ts 有顶层副作用不能直接测多轮调度，
// 所以这套逻辑抽在独立模块里。
// closed-this-run: the in-memory set of ticket numbers merged / confirmed closed during this run, plus closing a
// ticket right after its merge (#519).
// Closing via the PR body's `closes #n` is asynchronous on the forge: when the next scheduling pass lists tickets,
// a just-merged ticket still reports OPEN and plan starts it again — a wasted slot and a wasted implement session
// (its branch is gone, so the session can only end with "no changes"). Two actions close that window:
//   · the set + filterOpen: successfully merged tickets and tickets confirmed closed by this pass's cleanup are
//     remembered in the memory set and filtered out by the single ticket-listing entry point, so they are never
//     planned again this pass or later (also fixes the loop where cleanup knows a ticket is closed while plan still
//     lists it in the same pass);
//   · closeAfterMerge: right after a successful merge the control process queries issueState and closes the ticket
//     itself (GitLab's closeIssue comments before closing and would leave an extra comment on an already-closed
//     ticket, so check first instead of relying on swallowed errors); a failure only warns and never throws —
//     throwing would send an already-merged ticket down the failure exit.
// The set is memory-only (ADR 0009, local state is disposable: losing it costs at most one extra issueState query,
// falling back to current behaviour) and per-process (ADR 0014: other control processes fall back to forge state).
// main.ts has top-level side effects so multi-pass scheduling can't be tested directly; that's why this logic lives
// in its own module.

import { attempt } from "./shell.ts";

/** 关议题要用的那一小截 Forge。查询单个议题状态、关议题；都不该被其他实现覆盖。 / The slice of Forge closeAfterMerge needs: state lookup and closing. */
type CloseForge = {
  issueState(id: string): "open" | "closed" | "missing";
  closeIssue(id: string, comment: string): void;
};

/** 判定结果：closed 说明这次真的调了 closeIssue；关不上时带 warn 文本（调用方只警告）。 / Verdict: closed means closeIssue was actually called; a failure carries warn text (the caller only warns). */
export type CloseVerdict = { closed: boolean; warn?: string };

/**
 * 合并成功后的主动关议题（#519）：issueState 已是 closed / missing 就不重复关（GitLab 的 closeIssue 先评论再关，
 * 对已关的议题会多留一条评论）；查询失败按「没关」处理、照常去关——关议题失败远比状态查询失败少见，真关不上时
 * 下一轮调度开头 issueClosed 还是会认定它；closeIssue 抛错转成带 warn 的结果返回，绝不抛——合并已经成功，
 * 抛了会让这个议题走失败出口被打 stuck。
 * Close the ticket proactively right after its merge (#519): when issueState is already closed / missing, don't close
 * again (GitLab's closeIssue comments before closing and would leave an extra comment); a failed lookup counts as "not
 * closed" and closing proceeds anyway — closeIssue failing is far rarer than a state-lookup hiccup, and if closing
 * truly fails the next pass's issueClosed at the top of the schedule still confirms it; a closeIssue error is turned
 * into a warn result instead of thrown — the merge already succeeded, and throwing would send this ticket down the
 * failure exit and get it stuck.
 */
export function closeAfterMerge(forge: CloseForge, id: string, comment: string): CloseVerdict {
  const state = attempt(() => forge.issueState(id));
  if (state.ok && state.value !== "open") return { closed: false };
  const closed = attempt(() => forge.closeIssue(id, comment));
  return closed.ok ? { closed: true } : { closed: false, warn: closed.out };
}

/**
 * 本次运行里已合并 / 已认定关闭的议题号集合。编号一律是字符串（议题 id 的既定写法），议题号 number 由 note 换算。
 * The set of ticket numbers merged / confirmed closed during this run. Numbers are always strings (the ticket id's
 * established form); a numeric number is converted by note.
 */
export type ClosedThisRun = {
  /** 记一个已合并 / 已认定关闭的议题（编号与议题 id 同为字符串；number 换算）。 / Remember a merged / confirmed-closed ticket (string id like the ticket id; a number is converted). */
  note(id: string | number): void;
  /** 这个议题是不是本次运行里已经合并 / 已认定关闭的。 / Whether this ticket was merged / confirmed closed during this run. */
  has(id: string | number): boolean;
  /** 从列议题结果里去掉本次已合并 / 已认定关闭的议题。 / Drop tickets merged / confirmed closed during this run from a listing. */
  filterOpen<T extends { number: number }>(issues: T[]): T[];
};

/**
 * 建集合（模块级单例，main.ts 顶层建一次、活过多轮调度）。
 * Create the set (a module-level singleton: main.ts creates it once and it survives every scheduling pass).
 */
export function createClosedThisRun(): ClosedThisRun {
  const ids = new Set<string>();
  const key = (id: string | number) => String(id);
  return {
    note(id) {
      ids.add(key(id));
    },
    has(id) {
      return ids.has(key(id));
    },
    filterOpen(issues) {
      return issues.filter((issue) => !ids.has(key(issue.number)));
    },
  };
}
