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

// ---------------------------------------------------------------------------
// 等检查 / 合并期间议题被关闭的收尾守卫（#1232）：落地入口查过一次议题没关，进入合并收尾以后就不再查——
// 等 CI 期间人手动合并了 PR 或关了议题时，mergePr 会失败、流程接着走 rebase 补救（开沙箱、可能 force-push），
// 然后给已关闭的议题贴 pr-open、在已合并的 PR 上评论「没合并」。下面三个纯函数把「现在关了没有」「摘残留
// 标签」「rebase / leave 的守卫」从 main.ts 抽出来（main.ts 有顶层副作用不能 import，这里也不 import 它）。
// The finish guard for a ticket closed while its checks / merge ran (#1232): the landing entry point checks the
// ticket once, and nothing checks again inside the merge finish — when a human merges the PR or closes the ticket
// while CI runs, mergePr fails and the flow goes on to rebase recovery (opens a sandbox, may force-push), then
// sticks pr-open on the closed ticket and comments "not merged" on the merged PR. The three pure functions below
// lift "is it closed now", "sweep the leftover labels" and the rebase / leave guard out of main.ts (main.ts has
// top-level side effects and can't be imported; this module doesn't import it either).
// ---------------------------------------------------------------------------

/**
 * 议题现在是不是已关：只有 forge 明确返回 closed 才算（ADR 0004 的自举语义同 main.ts 原 issueClosed）。
 * 查不到（missing）和查询抛错都当没关——fail-open 只用在「要不要跳过收尾」这一件事上：查询抖动不能拦下
 * 正常的合并收尾，而守卫只在明确 closed 时生效。
 * Whether the ticket is closed right now: only an explicit closed from the forge counts (the same semantics as
 * main.ts's original issueClosed). Missing and a failed lookup both count as open — fail-open applies only to
 * "should the finish be skipped": a lookup hiccup must not hold up an ordinary merge finish, and the guard only
 * takes effect on an explicit closed.
 */
export function isClosedNow(forge: Pick<CloseForge, "issueState">, id: string): boolean {
  const r = attempt(() => forge.issueState(id));
  return r.ok && r.value === "closed";
}

/** 摘标签失败的记录：listClosedIssueNumbers 失败没有议题号（只有 out），removeLabel 失败带上议题号。 / A label-sweep failure: a failed listing has no ticket id (only out), a failed removeLabel carries it. */
export type LabelWarn = { id?: string; out: string };

/** 一个标签的清扫结果：cleared 是已摘的 `#n` 列表（终端那行继续用），warns 按 LabelWarn 解释。 / The sweep result for one label: cleared lists the removed `#n`s (the terminal line keeps using them), warns are explained per LabelWarn. */
export type LabelSweep = { label: string; cleared: string[]; warns: LabelWarn[] };

/**
 * 逐个标签查已关议题并摘掉状态标签（#867 的清扫，main.ts 的 clearClosedIssueLabels 抽出来的循环）：一个标签
 * 查询失败记一条 warn、继续查下一个，removeLabel 失败也只记 warn，都不抛出——清扫只是清理，抛错会把调度
 * 开头这步变成硬失败。标签列表由调用方传入（main.ts 传六个状态标签：prepped / pr-open / merging / reviewed /
 * stuck / waiting-main，不含 decided 和 flaky）。
 * Query closed tickets per label and strip the status labels (the #867 sweep, the loop lifted out of main.ts's
 * clearClosedIssueLabels): a failed listing records one warn and moves on to the next label, a failed removeLabel
 * only warns, and neither throws — the sweep is housekeeping, and throwing would turn this step at the top of the
 * schedule into a hard failure. The caller passes the label list (main.ts passes the six status labels: prepped /
 * pr-open / merging / reviewed / stuck / waiting-main, never decided or flaky).
 */
export function clearClosedLabels(forge: { listClosedIssueNumbers(label: string): (string | number)[]; removeLabel(id: string, label: string): void }, labels: string[]): LabelSweep[] {
  const sweeps: LabelSweep[] = [];
  for (const label of labels) {
    const listed = attempt(() => forge.listClosedIssueNumbers(label));
    if (!listed.ok) {
      sweeps.push({ label, cleared: [], warns: [{ out: listed.out }] });
      continue;
    }
    const cleared: string[] = [];
    const warns: LabelWarn[] = [];
    for (const n of listed.value.map(String)) {
      const edited = attempt(() => forge.removeLabel(n, label));
      if (edited.ok) cleared.push(`#${n}`);
      else warns.push({ id: n, out: edited.out });
    }
    sweeps.push({ label, cleared, warns });
  }
  return sweeps;
}

/**
 * rebase 包装器在议题已关时返回的失败原因：只进 MergeResult，同一个守卫也把 leaveForHuman 挡住，这段文字
 * 不会出现在评论或事件里（英文短码，EXTERNAL_QUOTA_REASON 同款约定）。
 * The failure reason the rebase wrapper returns when the ticket is closed: it only lives inside a MergeResult, the
 * same guard holds leaveForHuman too, so the text never reaches a comment or an event (a short English code, the
 * same convention as EXTERNAL_QUOTA_REASON).
 */
export const CLOSED_MID_RUN = "issue closed mid-run";

/**
 * rebase / leave 的收尾守卫：isClosed 在包装器被调用时才查（等 CI 期间被合并 / 关闭，到出口那一刻才知道）。
 * 已关时 rebase 返回 { ok: false, reason: CLOSED_MID_RUN } 且不调 fn（不补救、不记 rebase 事件），leave 直接
 * 返回（不留 PR、不评论）；两个出口同时撞上都只回调一次 onClosed（打一行跳过、记进 closedThisRun）。没关或
 * isClosed 抛错照常透传（fail-open 同 isClosedNow）。
 * The finish guard over rebase / leave: isClosed is queried when the wrapper runs (a merge / close during the CI
 * wait only shows at the exit). When closed, rebase returns { ok: false, reason: CLOSED_MID_RUN } without calling
 * fn (no recovery, no rebase event) and leave returns straight away (no PR left open, no comment); onClosed fires
 * once even when both exits hit (one skipped line, one note into closedThisRun). Open, or isClosed throwing,
 * passes through untouched (fail-open, same as isClosedNow).
 */
export function closedGuard(isClosed: () => boolean, onClosed: () => void): {
  rebase(fn: () => Promise<{ ok: true } | { ok: false; reason: string; held?: { line: string } }>): () => Promise<{ ok: true } | { ok: false; reason: string; held?: { line: string } }>;
  leave<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void;
} {
  let noted = false;
  // 真的关了才拦，onClosed 整个守卫只回调一次（rebase 和 leave 两个出口撞同一个已关议题，跳过行只打一行）。
  // isClosed 抛错当没关（同 isClosedNow 的 fail-open）：查询抖动不能拦下正常的收尾。
  // Only a real close holds; onClosed fires once for the whole guard (the rebase and leave exits hitting the same
  // closed ticket print one skipped line). A throw from isClosed counts as open (fail-open like isClosedNow): a
  // lookup hiccup must not hold up an ordinary finish.
  const skip = (): boolean => {
    let closed = false;
    try {
      closed = isClosed();
    } catch {
      return false;
    }
    if (!closed) return false;
    if (!noted) {
      noted = true;
      onClosed();
    }
    return true;
  };
  return {
    rebase(fn) {
      return async () => (skip() ? { ok: false, reason: CLOSED_MID_RUN } : fn());
    },
    leave<const A extends unknown[]>(fn: (...args: A) => void) {
      return (...args: A) => {
        if (!skip()) fn(...args);
      };
    },
  };
}
