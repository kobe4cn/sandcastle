// review 会话输出的代拍板块（#268 决定 1-a、2-a，#311）：review 不再自己写 forge，代拍板改成在输出里给
// <decided>…</decided> 块，由编排器（main.ts 的 postDecided）代发成 issue 评论。这里只放取块和拼评论正文的纯函数。
// 决定 2-a：review 不能「收窄范围」类代拍板，需要收窄的写进 <revise>——所以这里只有一种块，没有新建议题、改议题的内容。
//
// Decision blocks from review session output (#268 decisions 1-a / 2-a, #311): review no longer writes to the forge
// itself; decisions become <decided>…</decided> blocks that the orchestrator (postDecided in main.ts) posts as issue
// comments. Only the pure block extraction and comment assembly live here. Decision 2-a: review may not make
// scope-narrowing decisions (those go into <revise>), so there is just one kind of block — no ticket edits or new tickets.

/**
 * stdout 里全部 `<decided>…</decided>` 块的内容（去掉首尾空白，丢掉空块）。review 一轮可以代拍板多个决定，
 * 所以不能用只取第一个的 tagged()（src/re-review.ts）。
 * Every `<decided>…</decided>` block in stdout (trimmed, empty ones dropped). A review round may carry several
 * decisions, so tagged() (src/re-review.ts), which returns only the first, won't do.
 */
export const decidedBlocks = (stdout: string): string[] =>
  [...stdout.matchAll(/<decided>([\s\S]*?)<\/decided>/g)].map((m) => m[1].trim()).filter((b) => b !== "");

/**
 * 拼一条代拍板评论：先去掉正文自带的开头 mark（agent 有时会照抄提示词里的标记，去了才不重复），返回 `mark + "\n" + 正文`。
 * escape 为真时把正文里**所有** `<!--` 换成 `&lt;!--`：宿主机身份发的评论会被当成宿主机标记的来源（#189），
 * 只转义 `<!-- sandcastle:` 挡不住 `REPREP_MARK` / `LIMITED_MARK` 的 `.includes`、parseReviewed 和 delivery 标记的
 * 首行匹配，所以一律转义。agent 身份发的评论不被当宿主机标记读，escape 传 false 原样发。
 * Build one decision comment: first strip a leading mark the body itself carries (agents sometimes copy the marker
 * from the prompt; dropping it avoids a duplicate), returning `mark + "\n" + body`. With escape, **every** `<!--` in
 * the body becomes `&lt;!--`: a comment posted as the host counts as a source of host markers (#189), and escaping only
 * `<!-- sandcastle:` would still let `REPREP_MARK` / `LIMITED_MARK` through their `.includes`, parseReviewed and the
 * delivery marker's first-line matching. Comments posted as the agent aren't read as host markers; pass escape false.
 */
export function decidedComment(text: string, mark: string, escape: boolean): string {
  const body = (text.startsWith(mark) ? text.slice(mark.length) : text).trim();
  return `${mark}\n${escape ? body.replaceAll("<!--", "&lt;!--") : body}`;
}
