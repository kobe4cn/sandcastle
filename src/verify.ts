// verify 阶段的触发判定（ADR 0019）：浏览器验收从 implement 搬进独立的 verify 会话后，
// implement 结束时决定这个议题要不要起 verify；verify 不通过时怎么从 RESULT.md 里挑出失败项、评审 revise 改没改到
// 页面、最终结论在 land 要不要挡合并（#775）。触发判定只决定跑不跑 verify，不在 protectedPaths 里。
// The trigger for the verify phase (ADR 0019): after the browser check moved out of implement into its own verify
// session, this decides at the end of implement whether the ticket gets one; how failing items are picked from
// RESULT.md when verify fails, whether the post-review revise hit pages, and whether the final verdict blocks the
// merge at land (#775). The trigger only decides whether verify runs and is not in protectedPaths.

import { pageFiles } from "./browser-gate.ts";

// 与 browser-gate 的 RESULT.md 口径一致：只看列表行和表格行（`图例：✅ 通过 ❌ 没过` 不算），❌ / ⚠ / 「未验」都算没过。
// Same bar as browser-gate for RESULT.md: only list and table rows (a `Legend: ✅ pass ❌ fail` line doesn't count); ❌ / ⚠ / "unverified" all count as failing.
const ITEM_LINE = /^\s*([-*]|\d+\.|\|)/;
// 不带 U+FE0F：「⚠️」里也有「⚠」。 / Without U+FE0F: "⚠️" contains "⚠" too.
const FAILED = /❌|⚠|未验/;
// verify 会话没收尾（没有 RESULT.md 或没输出 VERIFIED）时补进失败清单的那条，固定中文：RESULT.md 本身就固定中文。
// The entry appended to the failures when the verify session didn't finish (no RESULT.md or no VERIFIED output); fixed Chinese, since RESULT.md itself is fixed Chinese.
const NOT_COMPLETED = "verify 没有完成验收（没有 RESULT.md / 没输出 VERIFIED）";

/**
 * 这个议题是不是「页面议题」、implement 之后要起一次 verify 会话：项目开了浏览器验收（PROJECT.md 有「浏览器验收」一节），
 * 并且议题里写了 Browser check，或 implement 的 diff 命中 `browser.pagePaths`。diff 取不到（undefined）也算（fail-closed，
 * 与 browserStale 同口径）：宁可多跑一次 verify，不让改了页面的议题漏掉浏览器验收。项目没开浏览器验收时一律 false，
 * verify 提示词也渲染为空。
 * Whether the ticket is a "page ticket" that gets one verify session after implement: the project has browser checks on
 * (PROJECT.md holds a Browser check section), and either the ticket carries a Browser check or implement's diff hits
 * `browser.pagePaths`. An unreadable diff (undefined) counts too (fail-closed, same bar as browserStale): rather run one
 * verify too many than let a page-changing ticket skip the browser check. With browser checks off for the project this is
 * always false, and the verify prompt renders empty.
 */
export function isPageTicket(o: {
  hasBrowser: boolean;
  /** 议题正文有没有 `- **Browser check**`（main.ts 的 ticketHasBrowserCheck）。 / Whether the ticket body has `- **Browser check**` (ticketHasBrowserCheck in main.ts). */
  browserCheck?: boolean;
  /** implement 相对目标分支的改动文件；取不到为 undefined。 / The files implement changed against the target branch; undefined when unreadable. */
  changed: string[] | undefined;
  pagePaths: RegExp[];
}): boolean {
  if (!o.hasBrowser) return false;
  if (o.browserCheck) return true;
  if (o.changed === undefined) return true;
  return pageFiles(o.changed, o.pagePaths).length > 0;
}

/**
 * verify 不通过的项（空数组就是通过，ADR 0019，#775）：RESULT.md 里含 ❌ / ⚠ / 「未验」的列表行和表格行（trim 后），
 * 加上会话没收尾时补的一条（`result` 为 undefined 或 `completed` 为 false——没有 RESULT.md / 没输出 VERIFIED）。
 * 这些行原样进 verify revise 的修改意见。RESULT.md 固定中文（prompts/verify.md），所以匹配的也是中文「未验」。
 * The failing items of verify (an empty array means it passed, ADR 0019, #775): RESULT.md's list and table rows containing
 * ❌ / ⚠ / "unverified" (trimmed), plus one appended entry when the session didn't finish (`result` undefined or
 * `completed` false — no RESULT.md / no VERIFIED output). These rows feed the verify revise's requested changes as-is.
 * RESULT.md is fixed Chinese (prompts/verify.md), so the "unverified" match is the Chinese word too.
 */
export function verifyFailures(result: string | undefined, completed: boolean): string[] {
  const failures = result === undefined ? [] : result.split("\n").filter((l) => ITEM_LINE.test(l) && FAILED.test(l)).map((l) => l.trim());
  if (result === undefined || !completed) failures.push(NOT_COMPLETED);
  return failures;
}

/**
 * 评审打回后的 revise 改没改到页面（ADR 0019，#775）：改到了要先重跑 verify 再进下一轮评审。
 * `changed` 取不到时返回 true（fail-closed，与 isPageTicket 同口径）：宁可多跑一次 verify，不拿旧截图进评审。
 * Whether the post-review-revise changes hit a page (ADR 0019, #775): if so, verify reruns before the next review round.
 * An unreadable `changed` returns true (fail-closed, same bar as isPageTicket): rather run one verify too many than
 * walk into review with stale screenshots.
 */
export function revisePagesHit(changed: string[] | undefined, pagePaths: RegExp[]): boolean {
  if (changed === undefined) return true;
  return pageFiles(changed, pagePaths).length > 0;
}

/**
 * verify 的最终结论要不要挡自动合并（ADR 0019，#775 PR 验收 must-fix 1、复验 must-fix 1）：main.ts 的 verifyLoop
 * 把最后一轮 verifyFailures 的「失败项为空」存成 Reviewed.verifyPassed，并随评审标记落盘。页面议题（land 按最终 diff
 * 与议题上的 Browser check 用 isPageTicket 的口径重判）在结论不是 true 时都挡、留 PR 给人：false 是用完轮数仍有 ❌ /
 * ⚠ / 「未验」项或没收尾（没输出 VERIFIED 时 RESULT.md 可能还是全 ✅，这个缺口 browser-gate 看不到）；undefined 是
 * 恢复路径的老标记没存过这个字段——只写了 Browser check、diff 又没命中 pagePaths 的议题 browserStale 也不成立，
 * 不挡会被自动合并，所以按没通过算（fail-closed）。非页面议题 verify 没跑过，不挡。
 * Whether verify's final verdict must block the auto-merge (ADR 0019, #775 PR acceptance must-fix 1 and re-review
 * must-fix 1): verifyLoop in main.ts stores "the last round's verifyFailures is empty" as Reviewed.verifyPassed and
 * persists it with the review marker. A page ticket (re-judged at land from the final diff and the ticket's Browser
 * check, per isPageTicket) is held whenever the verdict isn't true: false means rounds ran out with ❌ / ⚠ / "unverified"
 * rows or the session never finished (no VERIFIED output, while RESULT.md may still be all ✅ — a gap browser-gate
 * can't see); undefined means an old resume marker never stored the field — for a ticket whose Browser check is in the
 * body but whose diff misses pagePaths browserStale doesn't hold either, so without this block it would auto-merge,
 * hence it counts as not passed (fail-closed). Non-page tickets never ran verify and aren't blocked.
 */
export function verifyBlocksMerge(pageTicket: boolean, verifyPassed: boolean | undefined): boolean {
  return pageTicket && verifyPassed !== true;
}
