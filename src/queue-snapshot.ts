// 队列快照（#687，#681 的子议题）：控制进程每轮调度后把每个候选议题的状态和没开工的原因写进
// `.sandcastle/logs/queue.json`，给控制台（#688，ADR 0018）和以后的 `sandpipe todo` 读。此前这些原因只在
// plan() 的终端日志里，跑完就没了。每种 reason.kind 和 plan() 的一处跳过日志一一对应；快照里有议题号、
// 分支名和文件名，#1110 起还带议题标题（可选字段 title），不放议题正文或作者名。标题来自平台、是不可信文本，
// 这里原样透传、不脱敏，净化在控制台读取处做（ADR 0020）。写法照 metrics.ts 的 writeMetrics：原子写、写失败只
// 警告、不挡调度；读回对缺失 / 坏 JSON / 字段不对一律按「没有」（fail-closed），未知 kind 的议题整条丢、
// 不当作放行。`limit` 由 markLimit 在当天 token 上限预检失败的轮次产出：沿用上一轮 tickets，除 running 以外的
// 候选一律 skipped + limit（#907）。
// #912 起逐个议题的跳过判定也搬到这里：judgeQueue 是纯函数（「候选议题 → scheduled / skipped + reason」），依赖
// 经参数注入、本身不打日志不写文件；writeSnapshotsSeparately 让指标和快照各自兜各自的错。
// The queue snapshot (#687, #681's sub-ticket): after each scheduling pass the control process writes every
// candidate ticket's state and why it didn't start into `.sandcastle/logs/queue.json`, for the console (#688,
// ADR 0018) and a future `sandpipe todo` to read. Until now those reasons only lived in plan()'s terminal logs,
// gone once the pass ends. Every reason.kind corresponds one-to-one with a skip log in plan(); the snapshot holds
// issue numbers, branch names and file names, plus the issue title since #1110 (optional field title) — no ticket
// bodies or author names. Titles come from the forge and are untrusted text, passed through unredacted here;
// sanitization happens where the console reads them (ADR 0020). The writing follows metrics.ts's writeMetrics: atomic, failures only warn, scheduling never blocked; reading
// treats a missing file, broken JSON or mistyped fields all as "none" (fail-closed), dropping a ticket with an
// unknown kind entirely rather than passing it through. `limit` is produced by markLimit on the pass whose day
// token-cap precheck failed: the previous snapshot's tickets carry over and every non-running candidate becomes
// skipped + limit (#907).
// Since #912 the per-ticket skip judgment lives here too: judgeQueue is a pure function ("candidates → scheduled /
// skipped + reason") with its dependencies injected, never logging or writing files itself; writeSnapshotsSeparately
// lets metrics and the snapshot each catch their own failure.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./delivery-state.ts";
import { errorLine } from "./lifecycle.ts";
import { t } from "./term.ts";

/** 没开工的原因（按 kind 区分）：每一种 kind 都对应 plan() 里的一处跳过日志（#687 验收标准 1）。 / Why a ticket didn't start, discriminated by kind: every kind maps to one skip log in plan() (#687's acceptance criterion 1). */
export type QueueReason =
  | { kind: "blockers"; issues: string[] }
  | { kind: "untrusted" }
  | { kind: "missingBlockers"; issues: string[] }
  | { kind: "fileConflict"; owner: string; ownerKind: "review" | "running" | "picked"; file: string }
  | { kind: "closed" }
  | { kind: "targetBranch" }
  | { kind: "dependencyBranch"; blocker: string; mergedOn?: string; target: string }
  | { kind: "cancelledLocally" }
  | { kind: "noSlot" }
  | { kind: "limit" };

/** 快照里的一个议题：scheduled 是本轮开工的，skipped 带 reason，running 是占着空位的（含 merging）。title 是议题标题（#1110，可选）：来自控制器手里的议题信息，拿不到或空串就不写。runningSince 是首次变成 running 的时刻（ISO，#1196 之一，可选）：只由写盘前的 carrySince 套上（沿用上一份写出去的快照，首次出现取本份 at），交付核对拿交付记录文件的 mtime 和它比、晚于才判已结束；非 running 行不带。 / One ticket in the snapshot: scheduled started this pass, skipped carries a reason, running holds a slot (merging included). title is the issue title (#1110, optional), taken from the issue info the controller already holds; omitted when unavailable or empty. runningSince is the instant the ticket first turned running (ISO, #1196's part one, optional): applied only by carrySince before the write (carried from the previously written snapshot, this snapshot's at when first seen) so the delivery cross-check can compare the record file's mtime against it and judge ended only when later; non-running rows never carry it. */
export type QueueTicket = { issue: string; state: "scheduled" | "skipped" | "running"; reason?: QueueReason; title?: string; runningSince?: string };

/** 一份队列快照：at 是 ISO 时刻，tickets 按首次出现的顺序排列。 / One queue snapshot: at is an ISO instant, tickets ordered by first appearance. */
export type QueueSnapshot = { at: string; tickets: QueueTicket[] };

/** 快照文件路径（相对项目根）。 / The snapshot file path (relative to the project root). */
export const QUEUE_JSON = ".sandcastle/logs/queue.json";

/**
 * 一轮调度的记录器：plan() 各跳过分支往里记，done 在轮末收出整份快照（不写文件，plan 抛错时主循环会整轮
 * 退避重跑）。同一个议题后记的覆盖先记的（title 也整体覆盖），输出按首次出现的顺序排列（Map 保序）。title
 * 可选（#1110），只在非空字符串时写。
 * One scheduling pass's recorder: plan()'s skip branches record into it and done collects the whole snapshot at the
 * end of the pass (no file writing — a throwing plan makes the main loop back off and rerun the pass). A later
 * record for the same ticket overwrites an earlier one (title overwritten along with it); output keeps
 * first-occurrence order (Maps preserve order). title is optional (#1110) and only written when a non-empty string.
 */
export type QueueRecorder = {
  schedule(issue: string, title?: string): void;
  running(issue: string, title?: string): void;
  skip(issue: string, reason: QueueReason, title?: string): void;
  done(at: Date): QueueSnapshot;
};

/** 建一份空的记录器。 / Make an empty recorder. */
export const queueRecorder = (): QueueRecorder => {
  const tickets = new Map<string, QueueTicket>();
  const put = (issue: string, state: QueueTicket["state"], reason?: QueueReason, title?: string): void => {
    const ticket: QueueTicket = reason === undefined ? { issue, state } : { issue, state, reason };
    // 标题只在拿到非空字符串时写：拿不到或空串都不带这个键（#1110）。 / The title is written only for a non-empty string: unavailable or empty leaves the key out (#1110).
    if (title !== undefined && title.length > 0) ticket.title = title;
    tickets.set(issue, ticket);
  };
  return {
    schedule: (issue, title) => put(issue, "scheduled", undefined, title),
    running: (issue, title) => put(issue, "running", undefined, title),
    skip: (issue, reason, title) => put(issue, "skipped", reason, title),
    done: (at) => ({ at: at.toISOString(), tickets: [...tickets.values()] }),
  };
};

/**
 * 在跑议题的 ticket（refreshRunning / markLimit 共用，#1110）：titleOf 给得出非空字符串就带上标题，拿不到或空串
 * 都不带。
 * A running ticket (shared by refreshRunning / markLimit, #1110): the title rides along when titleOf yields a
 * non-empty string, unavailable or empty leaves it out.
 */
const runningTicket = (issue: string, titleOf?: (issue: string) => string | undefined): QueueTicket => {
  const title = titleOf?.(issue);
  return title === undefined || title.length === 0 ? { issue, state: "running" } : { issue, state: "running", title };
};

/**
 * 沿用上一轮的在跑议题：原样保留旧 title（#1110），state 改 running 并去掉 reason（原因已经不成立）；old 带
 * runningSince 时一并保留（carrySince 以「上一份写出去的快照」为准再套一层，这里保住链路，#1196 之一）。
 * A carried-over running ticket: the old title is kept as is (#1110) while the state turns running with its reason
 * dropped (it no longer holds); an old runningSince rides along too (carrySince layers on top against the
 * previously written snapshot, so this keeps the chain intact — #1196's part one).
 */
const carriedRunning = (old: QueueTicket): QueueTicket => {
  const tk: QueueTicket =
    old.title === undefined ? { issue: old.issue, state: "running" } : { issue: old.issue, state: "running", title: old.title };
  if (old.runningSince !== undefined) tk.runningSince = old.runningSince;
  return tk;
};

/**
 * 沿用上一轮、本轮被记成 limit 的议题：同样保留旧 title（#1110）——这轮没有新判定，标题还是控制器手里那份。
 * A carried-over ticket now marked limit: the old title is kept too (#1110) — the pass judged nothing, so the title
 * is still the one the controller already holds.
 */
const limitTicket = (old: QueueTicket): QueueTicket =>
  old.title === undefined
    ? { issue: old.issue, state: "skipped", reason: { kind: "limit" } }
    : { issue: old.issue, state: "skipped", reason: { kind: "limit" }, title: old.title };

/**
 * 空位占满、没有调度的那一轮沿用上一轮的快照：running 集合里的议题改成 running 并去掉 reason（原因已经不成立）、
 * 保留旧 title（#1110），其余原样，上一轮没有的 running 议题补在末尾（标题用 titleOf 取，拿不到或空串不写），
 * at 更新。还没有上一轮时只写 running 的议题。
 * For a slots-all-taken pass with no scheduling, carry the previous snapshot: tickets now in the running set turn
 * running with their reason dropped (it no longer holds) and their old title kept (#1110), the rest stay as they
 * were, running tickets missing from the previous snapshot append at the end (titles via titleOf, unavailable or
 * empty leaves the field out), and at updates. Without a previous snapshot only the running tickets go in.
 */
export const refreshRunning = (prev: QueueSnapshot | undefined, running: Iterable<string>, at: Date, titleOf?: (issue: string) => string | undefined): QueueSnapshot => {
  const pending = new Set(running);
  const tickets: QueueTicket[] = [];
  if (prev !== undefined) {
    for (const old of prev.tickets) {
      if (pending.delete(old.issue)) tickets.push(carriedRunning(old));
      else tickets.push(old);
    }
  }
  for (const issue of pending) tickets.push(runningTicket(issue, titleOf));
  return { at: at.toISOString(), tickets };
};

/**
 * 当天 token 上限预检失败的那一轮（#907）：沿用上一轮的 tickets，在跑的议题照 refreshRunning 记 running 并去掉
 * reason、保留旧 title（#1110；上一轮没有的在跑议题补在末尾，标题用 titleOf 取，拿不到或空串不写），其余候选
 * 一律 skipped + limit、旧 title 照样保留。结果不赋回上一轮快照：过了 0 点恢复后，空位全满那一轮的
 * refreshRunning 不能把 limit 延续下去。
 * The pass whose day token-cap precheck failed (#907): carry the previous snapshot's tickets across, tickets holding a
 * slot record running with their reason dropped and their old title kept like refreshRunning (#1110; running tickets
 * missing from the previous snapshot append at the end, titles via titleOf, unavailable or empty leaves the field
 * out), and every other candidate becomes skipped + limit with its old title kept. The result is never assigned back
 * to the previous snapshot: after the past-midnight recovery, refreshRunning on a slots-all-taken pass must not carry
 * limit forward.
 */
export const markLimit = (prev: QueueSnapshot | undefined, running: Iterable<string>, at: Date, titleOf?: (issue: string) => string | undefined): QueueSnapshot => {
  const keep = new Set(running);
  const tickets: QueueTicket[] = [];
  if (prev !== undefined) {
    for (const old of prev.tickets) {
      if (keep.delete(old.issue)) tickets.push(carriedRunning(old));
      else tickets.push(limitTicket(old));
    }
  }
  for (const issue of keep) tickets.push(runningTicket(issue, titleOf));
  return { at: at.toISOString(), tickets };
};

/**
 * 写盘前统一套的一层（#1196 之一）：给 next 里每条 running 行补 runningSince——上一份写出去的快照（prev）里
 * 同一议题也是 running、并且带解析得出的 runningSince 时沿用原串（「首次变成 running」的时刻不随每轮刷新 at
 * 前移，控制台的交付核对才有个稳定基准），否则取 next.at；非 running 行一律去掉 runningSince（scheduled /
 * skipped 没有在跑时刻）。prev 为空（控制器重启后第一轮）全部取 next.at：基准偏晚只会让交付核对照旧显示在跑，
 * 属于 fail-closed，不从磁盘补。调度轮的 running 行由 queueRecorder 记、refreshRunning 的结果也不赋回
 * lastQueueSnapshot，所以 runningSince 不能在那些路径里顺手带——只能集中在这一处套。返回新对象：next 的
 * ticket 可能就是上一轮沿用下来的同一引用（refreshRunning 原样 push），就地改会污染调用方手里的旧快照。
 * The uniform layer applied before the write (#1196's part one): every running row in next gains a runningSince —
 * carried verbatim from prev (the previously written snapshot) when the same issue is running there with a
 * parseable runningSince (the "first turned running" instant must not advance with each pass's refreshed at, or
 * the console's delivery cross-check would lose its stable baseline), otherwise next.at; non-running rows always
 * drop runningSince (scheduled / skipped hold no running instant). Without a prev (the first pass after a
 * controller restart) everything takes next.at: a too-late baseline only keeps the row showing as running in the
 * cross-check — fail-closed, never backfilled from disk. A scheduling pass's running rows come from queueRecorder
 * and refreshRunning's result is never assigned back to lastQueueSnapshot, so runningSince can't ride those paths —
 * it has to be applied in this one place. A new object is returned: next's tickets may be the very references
 * carried over from the last pass (refreshRunning pushes them as is), and mutating in place would poison the old
 * snapshot the caller still holds.
 */
export const carrySince = (next: QueueSnapshot, prev: QueueSnapshot | undefined): QueueSnapshot => {
  const carried = new Map<string, string>();
  if (prev !== undefined) {
    for (const tk of prev.tickets) {
      if (tk.state !== "running") continue;
      // 可解析才沿用：坏值当没有（读侧同样丢弃）。 / Only a parseable one carries over: a bad value counts as absent (the reader drops it alike).
      if (tk.runningSince !== undefined && !Number.isNaN(Date.parse(tk.runningSince))) carried.set(tk.issue, tk.runningSince);
    }
  }
  const tickets = next.tickets.map((tk) => {
    if (tk.state !== "running") {
      if (tk.runningSince === undefined) return tk;
      const row: QueueTicket =
        tk.reason === undefined ? { issue: tk.issue, state: tk.state } : { issue: tk.issue, state: tk.state, reason: tk.reason };
      if (tk.title !== undefined) row.title = tk.title;
      return row;
    }
    return { ...tk, runningSince: carried.get(tk.issue) ?? next.at };
  });
  return { at: next.at, tickets };
};

/**
 * 逐个议题判定的一个结果（#912）：scheduled 只带议题，skipped 必带 reason；targetBranch 的 error 是 errorLine 收拾过
 * 的单行报错，供 plan 那边 markStuck 用。
 * One verdict of the per-ticket judgment (#912): scheduled carries only the ticket, skipped always carries a reason;
 * targetBranch's error is the single line errorLine reduced, for plan's markStuck.
 */
export type QueueVerdict<T> =
  | { issue: T; state: "scheduled" }
  | { issue: T; state: "skipped"; reason: QueueReason; error?: string };

/**
 * judgeQueue 的注入依赖（#912，签名照 plan() 现有逻辑取名）：全部同步回调、惰性、有顺序——closed 只查要开工的
 * 议题、依赖只在目标分支解析成功后查，预取会改变 forge 调用次数，还会提前触发 untrusted 的打标签 / 评论副作用。
 * 纯函数本身不打日志、不写文件；fallback / 没认出文件的两条 ⚠ 不是跳过、不进快照，由 files 的实现在判定途中打。
 * judgeQueue's injected dependencies (#912, named after plan()'s existing logic): all synchronous, lazy and ordered —
 * closed is confirmed only for tickets about to start and dependencies only after the target resolves; prefetching
 * would change the forge call count and fire untrusted's labelling / commenting side effects early. The pure function
 * never logs or writes files itself; the fallback / no-files ⚠ warns are not skips and stay out of the snapshot — the
 * files implementation prints them mid-judgment.
 */
export type QueueDeps<T> = {
  /** 候选排序（byUrgency）：冲突时编号小的先做，noSlot 也按这个顺序记。 / Candidate order (byUrgency): on a clash the lower number goes first, and noSlot follows the same order. */
  sort(a: T, b: T): number;
  /** 本地取消。 / Cancelled locally. */
  isCancelled(issue: T): boolean;
  /** 不可信作者；打标签 / 评论的副作用在实现里，quiet 透传。 / Untrusted author; its labelling / commenting side effects live in the implementation, quiet passed through. */
  untrusted(issue: T, quiet: boolean): boolean;
  /** 缺 blocker 编号（实现里查 issueState）。 / Missing blocker numbers (issueState queried in the implementation). */
  missingBlockers(issue: T): number[];
  /** 未关 blocker 编号。 / Open blocker numbers. */
  openBlockers(issue: T): number[];
  /** 本议题要改的文件（changedFiles）。 / The files this ticket changes (changedFiles). */
  files(issue: T): string[];
  /** 议题是否还开着（列表滞后的再确认；查询出错按 open 处理在实现里）。 / Whether the ticket is still open (the stale-listing reconfirmation; a failed lookup counts as open in the implementation). */
  issueState(issue: T): "open" | "closed" | "missing";
  /** 目标分支；多个 branch: 标签、名字不合法时抛错。 / The target branch; throws on several branch: labels or an illegal name. */
  resolveTarget(issue: T): string;
  /** 依赖合并在哪条分支（目标不是 base 才查）：不满足时返回 dependencyBranch 的 reason，满足返回 undefined。 / Where dependencies merged (queried only when the target isn't base): a dependencyBranch reason when unmet, undefined when met. */
  dependencyCheck(issue: T, target: string): QueueReason | undefined;
};

/** judgeQueue 的判定环境：已占文件的种子、三种 ownerKind 背后的归属集合和 quiet。 / judgeQueue's context: the seeded file claims, the owner sets behind the three ownerKinds, and quiet. */
export type QueueCtx = {
  /** 等人审 / 正在做 / 上一轮 picked 已占的文件（judgeQueue 在副本上继续记账，不动调用方的 Map）。 / Files claimed by review / running / last pass's picked (judgeQueue keeps its own copy, never touching the caller's Map). */
  taken: ReadonlyMap<string, number>;
  /** 等人审的议题号（ownerKind: review）。 / Tickets waiting for review (ownerKind: review). */
  awaitingReview: ReadonlySet<number>;
  /** 占着空位的议题号（ownerKind: running）。 / Tickets holding a slot (ownerKind: running). */
  running: ReadonlySet<string>;
  /** quiet 探测：透传给 untrusted，副作用在实现里跳过。 / Quiet probe: passed to untrusted, whose side effects skip it. */
  quiet: boolean;
};

/**
 * 「候选议题 → scheduled / skipped + reason」的逐个议题判定（#912，plan() 的调度循环抽出来的纯函数）：依赖全部经
 * `deps` 注入，判定顺序就是 plan() 原来的顺序——cancelledLocally 在排序前过滤（先记），之后按 `deps.sort`
 * 排序逐个议题过 untrusted / missingBlockers / blockers / fileConflict / noSlot / closed / targetBranch /
 * dependencyBranch；空位占满时把当前议题和排序后剩下的候选一起记 noSlot。 Forge 查询是惰性的：跳过分支短路，
 * 不预取（closed 只查要开工的议题、依赖只在目标不是 base 时查——由 deps 自己判断），forge 调用次数和原实现
 * 一致。自己维护 taken 的副本：本轮 scheduled 的议题逐个占文件，影响后续议题的 fileConflict 判定。不打日志、
 * 不写文件、不碰记录器——副作用和日志由调用方按返回的 verdict 执行。
 * The per-ticket "candidates → scheduled / skipped + reason" judgment (#912, extracted from plan()'s scheduling
 * loop): every dependency is injected via `deps`, and the judgment order is plan()'s original one — cancelledLocally
 * filters before the sort (recorded first), then the sorted queue passes untrusted / missingBlockers / blockers /
 * fileConflict / noSlot / closed / targetBranch / dependencyBranch per ticket; with the slots full, the current
 * ticket and the remaining sorted candidates all record noSlot. Forge lookups are lazy: skip branches short-circuit
 * and nothing is prefetched (closed is confirmed only for tickets about to start, dependencies only when the target
 * isn't base — judged by deps itself), so the forge call count matches the original implementation. taken's copy is
 * maintained locally: tickets scheduled this pass claim their files one by one, shaping later tickets' fileConflict
 * verdicts. No logging, no file writing, no recorder access — the caller runs side effects and logs per verdict.
 */
export function judgeQueue<T extends { number: number }>(candidates: T[], slots: number, deps: QueueDeps<T>, ctx: QueueCtx): QueueVerdict<T>[] {
  const taken = new Map(ctx.taken);
  const verdicts: QueueVerdict<T>[] = [];
  const queue = candidates
    .filter((c) => {
      // 本地取消的议题进快照（#687）；这一处原本没有日志。被 allowed（only 范围）排除的议题不进这里（调用方已滤）。
      // Locally cancelled tickets go into the snapshot (#687); this branch never logged. Tickets excluded by allowed
      // (the only scope) never get here (the caller filtered them out).
      if (deps.isCancelled(c)) {
        verdicts.push({ issue: c, state: "skipped", reason: { kind: "cancelledLocally" } });
        return false;
      }
      return true;
    })
    .sort(deps.sort);
  let picked = 0;
  for (let qi = 0; qi < queue.length; qi++) {
    const issue = queue[qi];
    if (deps.untrusted(issue, ctx.quiet)) {
      verdicts.push({ issue, state: "skipped", reason: { kind: "untrusted" } }); // 和 deps.untrusted 的判定一一对应（#687） / one-to-one with deps.untrusted's verdict (#687)
      continue;
    }
    const missing = deps.missingBlockers(issue);
    if (missing.length > 0) {
      verdicts.push({ issue, state: "skipped", reason: { kind: "missingBlockers", issues: missing.map((n) => `#${n}`) } });
      continue;
    }
    const open = deps.openBlockers(issue);
    if (open.length > 0) {
      verdicts.push({ issue, state: "skipped", reason: { kind: "blockers", issues: open.map((n) => `#${n}`) } });
      continue;
    }
    // fallback / 没认出文件的两条 ⚠ 由 deps.files 的实现在这里打（不是跳过、不进快照，文案不变）。
    // The fallback / no-files ⚠ warns are printed here by deps.files's implementation (not skips, out of the
    // snapshot, texts unchanged).
    const files = deps.files(issue);
    const clash = files.find((f) => taken.has(f));
    if (clash) {
      const owner = taken.get(clash)!;
      // ownerKind 和 plan 那边 why 的三种文案一一对应：等人审的、正在做的、本轮刚 picked 的（#687）。
      // ownerKind maps one-to-one onto why's three texts in plan: awaiting review, in progress, picked this pass (#687).
      let ownerKind: "review" | "running" | "picked";
      if (ctx.awaitingReview.has(owner)) ownerKind = "review";
      else if (ctx.running.has(String(owner))) ownerKind = "running";
      else ownerKind = "picked";
      verdicts.push({ issue, state: "skipped", reason: { kind: "fileConflict", owner: String(owner), ownerKind, file: clash } });
      continue;
    }
    if (picked >= slots) {
      // 空位占满：当前议题和排序后剩下的候选都记 noSlot（#687），快照里能看出「排到了但没位子」。
      // Slots all taken: the current ticket and the remaining sorted candidates all record noSlot (#687), so the
      // snapshot shows "queued but no slot".
      for (const rest of queue.slice(qi)) verdicts.push({ issue: rest, state: "skipped", reason: { kind: "noSlot" } });
      break;
    }
    // closed / targetBranch / dependencyBranch 只查要开工的议题：noSlot 在它们之前，被挡住的议题不浪费 forge 查询。
    // closed / targetBranch / dependencyBranch are only asked for tickets about to start: noSlot precedes them, and
    // stopped tickets waste no forge lookups.
    if (deps.issueState(issue) !== "open") {
      verdicts.push({ issue, state: "skipped", reason: { kind: "closed" } });
      continue;
    }
    let target: string;
    try {
      target = deps.resolveTarget(issue);
    } catch (e) {
      verdicts.push({ issue, state: "skipped", reason: { kind: "targetBranch" }, error: errorLine(e) });
      continue;
    }
    const depReason = deps.dependencyCheck(issue, target);
    if (depReason) {
      verdicts.push({ issue, state: "skipped", reason: depReason });
      continue;
    }
    picked++;
    for (const f of files) taken.set(f, issue.number);
    verdicts.push({ issue, state: "scheduled" });
  }
  return verdicts;
}

/**
 * 原子写一份快照（照 writeMetrics 的写法）：写失败只警告、不抛、不挡调度。
 * Write one snapshot atomically (after writeMetrics): a failure only warns, never throws, scheduling never blocked.
 */
export function writeQueueSnapshot(root: string, snap: QueueSnapshot): void {
  try {
    writeJsonAtomic(join(root, QUEUE_JSON), snap);
  } catch (e) {
    console.warn(t(`  ⚠ 队列快照没写进 ${QUEUE_JSON}：`, `  ⚠ The queue snapshot wasn't written to ${QUEUE_JSON}: `) + String(e));
  }
}

/**
 * 指标和队列快照分开兜（#912）：两步各自 try/catch，一步抛错不影响另一步、各自只警告——collectMetrics 抛错时
 * 快照照样写。警告文案（原有两条）由调用方经参数传入，这里不写死终端文案。
 * Metrics and the queue snapshot fail separately (#912): each step gets its own try/catch, one throwing never stops
 * the other and each only warns — the snapshot is still written when collectMetrics throws. The caller passes the
 * warning texts (the two existing ones) in; no terminal wording is hardcoded here.
 */
export function writeSnapshotsSeparately(metrics: () => void, queue: () => void, warnMetrics: (e: unknown) => void, warnQueue: (e: unknown) => void): void {
  try {
    metrics();
  } catch (e) {
    warnMetrics(e);
  }
  try {
    queue();
  } catch (e) {
    warnQueue(e);
  }
}

const isStr = (v: unknown): v is string => typeof v === "string";
const fields = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);

/**
 * 校验并收一条 reason：字段不对或 kind 不认识都返回 undefined，调用方把整条议题丢掉（fail-closed，不当放行）。
 * Validate and collect one reason: mistyped fields or an unknown kind both return undefined and the caller drops the
 * whole ticket (fail-closed, never a pass-through).
 */
function reasonOf(v: unknown): QueueReason | undefined {
  const r = fields(v);
  if (r === null) return undefined;
  switch (r.kind) {
    case "blockers":
    case "missingBlockers":
      return Array.isArray(r.issues) && r.issues.every(isStr) ? { kind: r.kind, issues: r.issues } : undefined;
    case "fileConflict":
      if (!isStr(r.owner) || !isStr(r.file)) return undefined;
      if (r.ownerKind !== "review" && r.ownerKind !== "running" && r.ownerKind !== "picked") return undefined;
      return { kind: "fileConflict", owner: r.owner, ownerKind: r.ownerKind, file: r.file };
    case "dependencyBranch":
      // mergedOn 可选（查询失败的那支不带）：缺省或字符串都收，其余类型整条丢。 / mergedOn is optional (the failed-lookup branch omits it): absent or a string passes, other types drop the ticket.
      if (r.mergedOn !== undefined && !isStr(r.mergedOn)) return undefined;
      if (!isStr(r.blocker) || !isStr(r.target)) return undefined;
      return r.mergedOn === undefined
        ? { kind: "dependencyBranch", blocker: r.blocker, target: r.target }
        : { kind: "dependencyBranch", blocker: r.blocker, mergedOn: r.mergedOn, target: r.target };
    case "untrusted":
    case "closed":
    case "targetBranch":
    case "cancelledLocally":
    case "noSlot":
    case "limit":
      return { kind: r.kind };
    default:
      return undefined;
  }
}

/**
 * 读回最近一份队列快照（控制台 #688、`sandpipe todo` 用）：文件缺失、坏 JSON 或顶层字段不对都返回 undefined，
 * 不抛；字段不对的议题整条丢（未知 kind 同），其余照读。
 * Read back the latest queue snapshot (console #688 and `sandpipe todo`): a missing file, broken JSON or mistyped
 * top-level fields all return undefined, never a throw; a mistyped ticket drops entirely (unknown kind alike) while
 * the rest read as they are.
 */
export function readQueueSnapshot(root: string): QueueSnapshot | undefined {
  let text: string;
  try {
    text = readFileSync(join(root, QUEUE_JSON), "utf8");
  } catch {
    return undefined;
  }
  try {
    const s = fields(JSON.parse(text));
    if (s === null || !isStr(s.at) || !Array.isArray(s.tickets)) return undefined;
    const tickets: QueueTicket[] = [];
    for (const raw of s.tickets) {
      const x = fields(raw);
      if (x === null || !isStr(x.issue) || (x.state !== "scheduled" && x.state !== "skipped" && x.state !== "running")) continue;
      let reason: QueueReason | undefined;
      if (x.reason !== undefined) {
        reason = reasonOf(x.reason);
        if (reason === undefined) continue;
      }
      const ticket: QueueTicket = reason === undefined ? { issue: x.issue, state: x.state } : { issue: x.issue, state: x.state, reason };
      // title 是可选字段：是字符串才带上（#1110），缺失或不是字符串都当没有标题，整条 ticket 照读。
      // title is optional: carried only when a string (#1110); missing or mistyped means no title, the ticket still reads as is.
      if (isStr(x.title)) ticket.title = x.title;
      // runningSince 同是可选字段（#1196 之一）：是字符串且解析得出才带上，坏值当没有、整条 ticket 照读——
      // 基准退回 queue.at 由核对侧兜（fail-closed 的方向是照旧在跑，不是丢议题）。
      // runningSince is an optional field likewise (#1196's part one): carried only when a string that parses; a
      // bad value counts as absent and the ticket still reads whole — the cross-check side falls back to queue.at
      // (fail-closed in the direction of still-running, never a dropped ticket).
      if (isStr(x.runningSince) && !Number.isNaN(Date.parse(x.runningSince))) ticket.runningSince = x.runningSince;
      tickets.push(ticket);
    }
    return { at: s.at, tickets };
  } catch {
    return undefined;
  }
}
