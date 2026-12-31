// 跳过原因的去重（#1393）。
// 带 picked 标签、在范围内的议题被调度排除时，原先有几处不出声：toPrep 按 needs-triage / stuck 标签滤掉的票、
// plan 安静模式判作者不可信的票、plan 判本地交付记录已取消的票。控制器空转时终端上什么都没有，无从排查是哪张票、
// 为什么。现在每一处都打一行原因。去重键是「议题号 + 原因」：同一个原因同一张票只打一次，不每轮刷屏；原因换了
// 再打一行，切回已经打过的原因（先 stuck、后 needs-triage、又回到 stuck）不重复；这一轮没出现的票从表里删掉，
// 下次再出现重新打（pruneSkips）。表只在内存、不落盘（ADR 0009）。日志只写议题号、标签名和原因，不写正文和标题。
// main.ts 有顶层副作用不能直接测，判定放在这里。
// Dedupe of skip reasons (#1393).
// Picked, in-scope tickets used to drop out of scheduling silently in a few places: filtered from toPrep by the
// needs-triage / stuck labels, judged untrusted by plan in quiet mode, judged cancelled by plan from the local
// delivery record. An idling controller printed nothing at all, with no way to tell which ticket was held or why.
// Each place now prints a reason. The dedupe key is "ticket + reason": one reason prints once per ticket, never every
// pass; a changed reason prints again, and switching back to a reason already printed (stuck, then needs-triage,
// then stuck again) doesn't repeat; a ticket absent this pass is dropped from the table and prints again when it
// reappears (pruneSkips). The table is memory-only (ADR 0009). Lines carry the ticket number, label names and the
// reason only — never a body or a title. main.ts has top-level side effects and can't be tested directly, so the
// judgment lives here.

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
 * 同一张票同一个原因只放行一次：这个原因第一次出现返回 true 并记下，之后再出现返回 false。同一张票换了原因照常
 * 放行（再打一行），切回已经打过的原因不重复。seen 按议题号记已经打过的原因。
 * Lets a reason through once per ticket: true and remembered the first time a reason appears, false afterwards. A
 * different reason for the same ticket still goes through (it prints again); switching back to a reason already
 * printed doesn't repeat. seen holds the printed reasons per ticket number.
 */
export function skipOnce(seen: Map<number, Set<string>>, n: number, reason: string): boolean {
  const printed = seen.get(n) ?? new Set<string>();
  if (printed.has(reason)) return false;
  printed.add(reason);
  seen.set(n, printed);
  return true;
}

/**
 * 这一轮没出现的票从去重表里删掉，下次再出现会重新打。present 是这一轮列表里的议题号。
 * Drops tickets absent this pass from the dedupe table so they print again when they reappear; present is this pass's listed numbers.
 */
export function pruneSkips(seen: Map<number, Set<string>>, present: ReadonlySet<number>): void {
  for (const n of seen.keys()) if (!present.has(n)) seen.delete(n);
}
