// 落地重跑时的评论去重（#868 验收打回第 3 条）：撞 forge 限流后 untilForgeQuota 会从头重跑 land，前面已经发出去的
// PR 评论（代拍板、改了页面却没有 Browser check、flaky）不能每轮再发一条。每条评论带一个隐藏标记（种类 + 交付号），
// 发之前先查 PR 上宿主机身份写的评论里有没有（调用方负责只传宿主机写的正文，ADR 0006 / #189：别人冒写标记不能把评论挡掉），
// 再加一层进程内的已发集合兜底：读 PR 评论失败（viewPr 吞错返回 null）时同一进程里的重跑照样不重发。
// Comment dedup when landing reruns (#868 review item 3): after a forge rate limit untilForgeQuota reruns land from the
// top, and PR comments already posted (agent decisions, pages changed without a Browser check, flaky) mustn't go out
// again every round. Each comment carries a hidden marker (kind + delivery); before posting, the host-written comments on
// the PR are checked for it (the caller passes only host-written bodies, ADR 0006 / #189: a marker forged by someone else
// can't suppress the comment), with an in-process set of posted markers as a backstop: when reading the PR's comments
// fails (viewPr swallows errors into null), a rerun in the same process still doesn't post twice.

/** 需要去重的落地评论种类。 / The kinds of landing comments deduplicated. */
export type LandOnceKind = "decisions" | "noTicketCheck" | "flaky";

/** 隐藏标记：种类加交付号（读不到交付时写 -）。同一 PR 被后来的交付沿用时照常再发一次。 / The hidden marker: kind plus delivery (- when unknown). A later delivery reusing the PR posts again as before. */
export function landOnceMark(kind: LandOnceKind, delivery: string | undefined): string {
  return `<!-- sandcastle:land-once ${kind} ${delivery ?? "-"} -->`;
}

/**
 * 这条评论发过没有：进程内集合里有，或宿主机写的评论正文里带着标记。bodies 为 undefined 表示读不到（只看集合）。
 * Whether this comment was posted: the in-process set has it, or a host-written comment body carries the marker. An undefined bodies means unreadable (only the set counts).
 */
export function landPosted(bodies: readonly string[] | undefined, done: ReadonlySet<string>, kind: LandOnceKind, delivery: string | undefined): boolean {
  const mark = landOnceMark(kind, delivery);
  return done.has(mark) || (bodies ?? []).some((b) => b.includes(mark));
}

/**
 * 发一条只发一次的落地评论：发过就跳过返回 false；否则调 post（正文末尾附上标记），post 返回 true（发出去了）才记进集合。
 * post 失败时不记，下一轮照常再试——和原来一样，评论发不出去不挡落地。
 * Post a landing comment at most once: skip and return false when already posted; otherwise call post (the marker
 * appended to the body), recording it in the set only when post returns true (it went out). A failed post isn't
 * recorded and the next round tries again — as before, a comment that can't be posted doesn't block landing.
 */
export function postLandOnce(
  deps: { bodies: readonly string[] | undefined; done: Set<string>; post: (body: string) => boolean },
  kind: LandOnceKind,
  delivery: string | undefined,
  body: string,
): boolean {
  if (landPosted(deps.bodies, deps.done, kind, delivery)) return false;
  const mark = landOnceMark(kind, delivery);
  if (!deps.post(`${body}\n\n${mark}`)) return false;
  deps.done.add(mark);
  return true;
}
