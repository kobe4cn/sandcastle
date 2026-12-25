// prep 拆出的子议题继承父议题里程碑（#962）：prep 会话结束的 finally 里（紧接子议题背书之后）给 `## Parent`
// 指回父议题、自己没有里程碑的 open 子议题补上父议题的里程碑；已有里程碑的不动，任何一步失败只 console.warn、
// 不挡调度（#958 有写权限的人的决定 1）。forge 可选方法（issueMilestone / setIssueMilestone）只有 GitHub
// 实现，GitLab / 自定义 forge 没实现时整段跳过。
// Split children inherit the parent's milestone (#962): in the finally after a prep session ends (right after the
// child endorsement), open children whose `## Parent` points back to the parent and that carry no milestone of
// their own get the parent's milestone; children with one already are untouched, and every step only warns via
// console.warn without holding up scheduling (decision 1 by a write-permission human in #958). The optional forge
// methods (issueMilestone / setIssueMilestone) are GitHub-only; GitLab / custom forges without them skip entirely.
import { parentMentions } from "./guide.ts";
import { attempt } from "./shell.ts";
import { t } from "./term.ts";
import type { Forge } from "./forge.ts";

/**
 * 拆议题后要继承父议题里程碑的子议题号：正文 `## Parent` 段里任一 `#n` 等于 parent 的议题（与 childrenToEndorse 的
 * Parent 判定口径一致，孙议题的 `#祖父（由 #父议题 拆出）` 也算指回祖父，#548），排除父议题自己，保持输入顺序。
 * Children that should inherit the parent's milestone after a split: tickets whose `## Parent` section mentions
 * parent (the same Parent check as childrenToEndorse, so a grandchild's `#grandparent (split from #parent)` also
 * counts, #548), the parent itself excluded, in input order.
 */
export const milestoneHeirs = (parent: number, children: readonly { number: number; body: string }[]): number[] =>
  children.filter((c) => c.number !== parent && parentMentions(c.body).includes(parent)).map((c) => c.number);

/**
 * prep 结束后给拆出的子议题补上父议题的里程碑（#962）：先查父议题的里程碑一次——没有里程碑整段跳过（不列 open
 * 议题）；再列 open 议题、用 milestoneHeirs 挑子议题，逐个先查自己的里程碑（查询失败跳过这个、不当成「没有里程碑」
 * 去写），undefined 才写。两个可选方法缺一就 return（GitLab / 自定义 forge）。查询或写入失败只 console.warn、
 * 不抛出，整个函数不挡后续流程。
 * Applies the parent's milestone to split children after prep ends (#962): reads the parent's milestone once —
 * without one the whole step is skipped (open tickets aren't even listed); then lists open tickets, picks children
 * with milestoneHeirs and, for each, reads its own milestone first (a failed read skips that child rather than
 * treating it as "no milestone" and writing), writing only on undefined. Missing either optional method returns
 * early (GitLab / custom forges). Read or write failures only console.warn and never throw; the function never
 * holds up what follows.
 */
export function inheritSplitMilestones(
  forge: Pick<Forge, "listOpenIssues" | "issueMilestone" | "setIssueMilestone">,
  parent: number,
): void {
  if (forge.issueMilestone === undefined || forge.setIssueMilestone === undefined) return;
  const readMilestone = forge.issueMilestone.bind(forge);
  const setMilestone = forge.setIssueMilestone.bind(forge);
  const parentMilestone = attempt(() => readMilestone(String(parent)));
  if (!parentMilestone.ok) {
    console.warn(
      t(`  ⚠ 查父议题 #${parent} 的里程碑失败，不给子议题补里程碑：`, `  ⚠ Reading the parent #${parent}'s milestone failed, not applying one to children: `) +
        parentMilestone.out.slice(0, 200),
    );
    return;
  }
  if (parentMilestone.value === undefined) return;
  // 收窄进 const：回调里的属性访问不保窄。/ Narrow into a const: property narrowing doesn't survive into callbacks.
  const milestone = parentMilestone.value;
  const open = attempt(() => forge.listOpenIssues([]));
  if (!open.ok) {
    console.warn(
      t("  ⚠ 查 open 议题给拆出的子议题补里程碑失败：", "  ⚠ Listing open tickets to apply the parent's milestone to split children failed: ") +
        open.out.slice(0, 200),
    );
    return;
  }
  for (const n of milestoneHeirs(parent, open.value)) {
    const current = attempt(() => readMilestone(String(n)));
    if (!current.ok) {
      console.warn(
        t(`  ⚠ 查子议题 #${n} 的里程碑失败，跳过这个：`, `  ⚠ Reading child #${n}'s milestone failed, skipping it: `) + current.out.slice(0, 200),
      );
      continue;
    }
    // 已有里程碑的子议题不动（#958 决定 1）。/ A child with a milestone of its own is untouched (decision 1 in #958).
    if (current.value !== undefined) continue;
    const set = attempt(() => setMilestone(String(n), milestone));
    if (set.ok) {
      console.log(t(`  ✓ 给拆出的子议题 #${n} 补上父议题 #${parent} 的里程碑`, `  ✓ Applied the parent #${parent}'s milestone to split child #${n}`));
    } else {
      console.warn(
        t(`  ⚠ 给拆出的子议题 #${n} 补里程碑失败：`, `  ⚠ Applying the milestone to split child #${n} failed: `) + set.out.slice(0, 200),
      );
    }
  }
}
