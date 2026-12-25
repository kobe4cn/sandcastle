// 集成分支同步冲突新建议题的去重（#605、ADR 0016）：syncTargetBranch 返回 conflict 时不推送，由人在集成分支上
// 手动合并 base 解决；这里决定要不要开 ready-for-human 议题——按正文标记在「同分支」内去重（人处理时可能先
// 去掉 ready-for-human，所以不能只靠标签筛，见 #585 的 decided 评论），列议题失败这一轮不开（fail-closed）。
// 标记字符串固定、不随 labels 配置变：去重只认这串字。main.ts 只做编排（列议题、ensureLabel、新建议题），判断都
// 收在这里便于测试。
// Dedup for the integration-branch sync-conflict tickets (#605, ADR 0016): when syncTargetBranch returns a
// conflict nothing is pushed and a human merges the base by hand; this module decides whether to open a
// ready-for-human ticket — deduplicated per branch by a body marker (a human may drop ready-for-human while
// working on it, so the label alone can't be the filter; see the decided comment on #585), and a listing
// failure opens nothing this pass (fail-closed). The marker string is fixed regardless of the labels config:
// dedup only ever looks for these bytes. main.ts only orchestrates (listing, ensureLabel, creating); the
// decisions live here for testability.
import type { ForgeIssue } from "./forge.ts";

/** 冲突议题正文里的去重标记：同一分支已有带这个标记的开着的议题就不再开。 / The dedup marker in a conflict ticket's body: an open ticket carrying it for the same branch means no new one. */
export const syncConflictMarker = (branch: string): string => `<!-- sandcastle:sync-conflict branch=${branch} -->`;

/** 开着的议题里是否已有这个分支的冲突议题（标记带结尾的 ` -->`，分支 `a` 不会匹配 `ab`）。 / Whether an open conflict ticket for this branch already exists (the marker ends with ` -->`, so branch `a` doesn't match `ab`). */
export const hasOpenSyncConflict = (open: Pick<ForgeIssue, "body">[], branch: string): boolean =>
  open.some((i) => i.body.includes(syncConflictMarker(branch)));

/**
 * 冲突之后要不要新建议题：列议题失败（ok: false）不开——去重判断不了就宁可少开（fail-closed，下一轮再试）；同分支
 * 已有议题不开；否则开。别的分支的议题不算重复。
 * Whether to open a ticket after a conflict: a listing failure (ok: false) opens nothing — when dedup can't be
 * judged, rather open less (fail-closed, retried next pass); an existing ticket for the same branch opens
 * nothing; otherwise open. Another branch's ticket doesn't count as a duplicate.
 */
export const shouldOpenSyncConflict = (
  listed: { ok: true; value: Pick<ForgeIssue, "body">[] } | { ok: false },
  branch: string,
): boolean => (listed.ok ? !hasOpenSyncConflict(listed.value, branch) : false);
