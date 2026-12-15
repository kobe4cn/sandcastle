// verify 阶段的触发判定（ADR 0019）：浏览器验收从 implement 搬进独立的 verify 会话后，
// implement 结束时决定这张票要不要起 verify。它只决定跑不跑 verify、不参与合并判定，不在 protectedPaths 里。
// The trigger for the verify phase (ADR 0019): after the browser check moved out of implement into its own verify
// session, this decides at the end of implement whether the ticket gets one. It only decides whether verify runs and
// takes no part in merge decisions, so it is not in protectedPaths.

import { pageFiles } from "./browser-gate.ts";

/**
 * 这张票是不是「页面票」、implement 之后要起一次 verify 会话：项目开了浏览器验收（PROJECT.md 有「浏览器验收」一节），
 * 并且票里写了 Browser check，或 implement 的 diff 命中 `browser.pagePaths`。diff 取不到（undefined）也算（fail-closed，
 * 与 browserStale 同口径）：宁可多跑一次 verify，不让改了页面的票漏掉浏览器验收。项目没开浏览器验收时一律 false，
 * verify 提示词也渲染为空。
 * Whether the ticket is a "page ticket" that gets one verify session after implement: the project has browser checks on
 * (PROJECT.md holds a Browser check section), and either the ticket carries a Browser check or implement's diff hits
 * `browser.pagePaths`. An unreadable diff (undefined) counts too (fail-closed, same bar as browserStale): rather run one
 * verify too many than let a page-changing ticket skip the browser check. With browser checks off for the project this is
 * always false, and the verify prompt renders empty.
 */
export function isPageTicket(o: {
  hasBrowser: boolean;
  /** 票正文有没有 `- **Browser check**`（main.ts 的 ticketHasBrowserCheck）。 / Whether the ticket body has `- **Browser check**` (ticketHasBrowserCheck in main.ts). */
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
