// 留 PR 给人时通知的「需要你做」段（#669，通知之二）：受保护路径挡合并时列命中的文件和放行办法，门槛 / 复审 /
// 浏览器验收没过时逐行列失败项，merge-flow 内的出口（检查失败、human-merge、main-broken hold、autoMerge 关）用
// reason 原文加「需要人合并或处理后重跑」。纯函数，不调 forge、不读全局：PR 链接从票链接改写（Forge 接口没有
// prUrl，`src/forges/*` 在受保护路径里不能加方法）；mrkdwn 转义和截断在 notify.ts、脱敏在 redact.ts，这里不重复做。
// The "what you need to do" section of the left-for-human notification (#669, notification part 2): a protected-path block
// lists the hit files and how to allow them; a failed gate / re-review / browser check lists the failed items one per line;
// merge-flow exits (failed checks, human-merge, main-broken hold, autoMerge off) use the reason verbatim plus "a human
// needs to merge it, or fix it and rerun". Pure functions with no forge calls and no globals: the PR link is rewritten from
// the ticket link (the Forge interface has no prUrl, and src/forges/* is on the protected paths so no method can be added
// there); mrkdwn escaping and clipping live in notify.ts, redaction in redact.ts — not repeated here.

import type { Messages } from "./i18n.ts";

/**
 * 从票链接改写出 PR 链接：GitHub 的 `/issues/<票号>` 换成 `/pull/<pr>`，GitLab 的 `/-/issues/<票号>` 换成
 * `/-/merge_requests/<pr>`（只认结尾正好是这张票号的链接）；改写不了或没有 url 时退回 `PR #<pr>`，不猜地址。
 * Rewrites the ticket link into a PR link: GitHub's `/issues/<id>` becomes `/pull/<pr>` and GitLab's `/-/issues/<id>`
 * becomes `/-/merge_requests/<pr>` (only a link ending exactly in this ticket's number counts); with no url or nothing
 * rewritten it falls back to `PR #<pr>` rather than guessing an address.
 */
export function prLink(issueUrl: string | undefined, issueId: string, pr: string): string {
  if (issueUrl === undefined) return `PR #${pr}`;
  // 票号按字面量匹配（先转义；实践中是数字）。 / The ticket number is matched literally (escaped first; a number in practice).
  const id = issueId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // GitLab 先判：它的链接结尾同样是 /issues/<票号>，落到 GitHub 的改写会把 -/ 段留下。 / GitLab first: its links
  // also end in /issues/<id>, so falling through to the GitHub rewrite would keep the -/ segment.
  const gitlab = issueUrl.replace(new RegExp(`/-/issues/${id}$`), `/-/merge_requests/${pr}`);
  if (gitlab !== issueUrl) return gitlab;
  const github = issueUrl.replace(new RegExp(`/issues/${id}$`), `/pull/${pr}`);
  return github !== issueUrl ? github : `PR #${pr}`;
}

/**
 * 受保护路径挡合并的「需要你做」段：列命中的文件（blocked 为 undefined 时写取不到 diff，不列文件）、PR 链接、
 * 放行办法。打 `sandcastle:allow-protected` 只放行指引 `- **Protected**` 里列出的路径（grantedProtected），所以兜底写「或直接合并 PR」。
 * The "what you need to do" section for a protected-path block: the hit files (or "diff unreadable" — no files — when
 * blocked is undefined), the PR link, and how to allow. `sandcastle:allow-protected` only covers the paths the guide's
 * `- **Protected**` lists (grantedProtected), so "or just merge the PR" is written as the catch-all.
 */
export function protectedAction(blocked: string[] | undefined, link: string, label: string, M: Messages): string {
  const files = blocked === undefined ? M.notifyActionNoDiff : M.notifyActionProtectedFiles(blocked);
  return [files, M.notifyActionPr(link), M.notifyActionAllowProtected(label)].join("\n");
}

/**
 * 门槛 / 复审 / 浏览器验收没过的「需要你做」段：逐行列失败项，加 PR 链接。
 * The "what you need to do" section for a failed gate / re-review / browser check: the failed items one per line, plus the PR link.
 */
export function failuresAction(items: string[], link: string, M: Messages): string {
  return [M.notifyActionFailures(items), M.notifyActionPr(link)].join("\n");
}

/**
 * merge-flow 内出口（检查失败、human-merge、main-broken hold、autoMerge 关）的通用「需要你做」段：
 * reason 原文 + PR 链接 + 「需要人合并或处理后重跑」。
 * The generic "what you need to do" section for merge-flow exits (failed checks, human-merge, main-broken hold,
 * autoMerge off): the reason verbatim, the PR link, and "a human needs to merge it, or fix it and rerun".
 */
export function rerunAction(reason: string, link: string, M: Messages): string {
  return [reason, M.notifyActionPr(link), M.notifyActionRerun].join("\n");
}
