// 跳过原因的去重 + heldUntrusted 的核对（#1393）。
// 带 picked 标签、在范围内的议题被调度排除时，原先有几处不出声：toPrep 按 needs-triage / stuck 标签滤掉的票、
// plan 安静模式判不可信的票、plan 判本地已取消的票。控制器因此可以一直空转而终端上什么都没有——bot 建的子票
// 被挡下打了 needs-triage，有写权限的人照提示打上 trusted、去掉 needs-triage 之后，同一进程还是调度不到它。
// 现在每一处都打一行原因；同一张票原因没变只打一次（skipOnce），不每轮刷屏；这一轮没出现的票从表里删掉，
// 下次再出现重新打（pruneSkips）。
// heldUntrusted 是本进程打过 needs-triage 的议题号：forge 的 ETag 条件请求缓存跨轮存活（#872），304 复用的旧行里
// 那张票可能还带着 needs-triage，所以集合非空时每轮调度开头丢一次缓存、拿完整列表；列表里看到它已经不带
// needs-triage（或者已经不在列表里）才从集合删掉（pruneHeld），之后恢复用 304 省 core 额度。
// 两份表都只在内存、不落盘（ADR 0009）。main.ts 有顶层副作用不能直接测，判定放在这里。
// Dedupe of skip reasons plus the heldUntrusted check (#1393).
// Picked, in-scope tickets used to drop out of scheduling silently in a few places: filtered from toPrep by the
// needs-triage / stuck labels, judged untrusted by plan in quiet mode, judged cancelled locally by plan. The
// controller could idle forever with nothing on the terminal — a bot-authored child ticket held and labelled
// needs-triage stayed unschedulable in the same process even after someone with write access added trusted and
// removed needs-triage as instructed. Each place now prints a reason; an unchanged reason prints once per ticket
// (skipOnce), never every pass; a ticket absent this pass is dropped from the table and prints again when it
// reappears (pruneSkips).
// heldUntrusted holds the numbers this process labelled needs-triage: the forge's ETag conditional-request cache
// outlives the pass (#872), and the old rows a 304 reuses may still carry needs-triage on that ticket — so while
// the set is non-empty every pass starts by dropping the cache and fetching a full listing; only a listing that shows
// the ticket without needs-triage (or no longer listed) removes it (pruneHeld), after which 304s save core quota again.
// Both tables are memory-only (ADR 0009). main.ts has top-level side effects and can't be tested directly, so the
// judgment lives here.

import type { ForgeIssue } from "./forge.ts";

/** 按标签进不了 prep、也进不了 plan 的 picked 议题卡在哪个标签上。 / Which label keeps a picked ticket out of both prep and plan. */
export type LabelHold = "needsTriage" | "stuck";

/**
 * 带 picked 标签的议题是不是被标签挡在外面：needs-triage（等人确认信任）或 stuck（等人处理）都是，两个都带时
 * needs-triage 优先（先解决信任）。带 pr-open 的票在等人审，plan 的 waiting 组照常给它占文件，不算被挡。
 * Is a picked ticket kept out by a label: needs-triage (waiting on trust) or stuck (waiting on a human); with both,
 * needs-triage comes first (trust is resolved first). A pr-open ticket awaits review and still claims files in plan's
 * waiting group, so it isn't held.
 */
export function heldByLabel(labels: readonly string[], watch: { prOpen: string; needsTriage: string; stuck: string }): LabelHold | undefined {
  if (labels.includes(watch.prOpen)) return undefined;
  if (labels.includes(watch.needsTriage)) return "needsTriage";
  if (labels.includes(watch.stuck)) return "stuck";
  return undefined;
}

/**
 * 带 picked 标签的议题按标签能不能进 toPrep：带 prepped / pr-open / stuck / needs-triage 中任一个都不进，和改之前
 * `listIssues([picked], [prepped, prOpen, stuck, needsTriage])` 的 exclude 列表一样（带 pr-open、PR 还开着的票不重跑
 * prep）。heldByLabel 只决定 noteLabelHolds 打哪一行日志，不决定进不进 toPrep。
 * Can a picked ticket enter toPrep by its labels: any of prepped / pr-open / stuck / needs-triage keeps it out, the
 * same as the former exclude list of `listIssues([picked], [prepped, prOpen, stuck, needsTriage])` (a pr-open ticket
 * whose PR is still open never reruns prep). heldByLabel only picks noteLabelHolds's log line, never toPrep membership.
 */
export function entersPrep(labels: readonly string[], watch: { prepped: string; prOpen: string; needsTriage: string; stuck: string }): boolean {
  return ![watch.prepped, watch.prOpen, watch.stuck, watch.needsTriage].some((l) => labels.includes(l));
}

/**
 * 同一张票同一个原因只放行一次：第一次出现、或者原因变了，返回 true 并记下；原因没变返回 false。
 * Lets a reason through once per ticket: true and remembered on first sight or when the reason changed, false while unchanged.
 */
export function skipOnce(seen: Map<number, string>, n: number, reason: string): boolean {
  if (seen.get(n) === reason) return false;
  seen.set(n, reason);
  return true;
}

/**
 * 这一轮没出现的票从去重表里删掉，下次再出现会重新打。present 是这一轮列表里的议题号。
 * Drops tickets absent this pass from the dedupe table so they print again when they reappear; present is this pass's listed numbers.
 */
export function pruneSkips(seen: Map<number, string>, present: ReadonlySet<number>): void {
  for (const n of seen.keys()) if (!present.has(n)) seen.delete(n);
}

/**
 * 核对本进程挡下过的票：这一轮的列表里已经不带 needs-triage、或者不在列表里（关了、去掉 picked）的，从 held
 * 删掉——从下一轮起不再丢 ETag 缓存；还带着的留着。picked 是这一轮带 picked 标签、过完范围过滤的列表。
 * Rechecks the tickets this process held: one no longer carrying needs-triage in this pass's listing, or no longer
 * listed (closed, unpicked), leaves held — ETags stop being dropped from the next pass on; one still carrying it
 * stays. picked is this pass's picked listing after the scope filters.
 */
export function pruneHeld(held: Set<number>, picked: readonly Pick<ForgeIssue, "number" | "labels">[], needsTriage: string): void {
  const listed = new Map(picked.map((issue) => [issue.number, issue.labels] as const));
  for (const n of held) {
    const labels = listed.get(n);
    if (labels === undefined || !labels.includes(needsTriage)) held.delete(n);
  }
}
