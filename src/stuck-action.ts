// stuck 通知的「需要你做」段（#670，通知之三）：会话上限的 stuck（再 prep 后仍没做完、外部 PR 超限）列
// 分支上已有的提交（最多 STUCK_COMMITS_MAX 条，超出注明一共几条）和分支链接，要人拍板的 stuck 写去议题上
// 评论回复，其余出口共用通用重来办法（去掉 stuck 重新调度）。纯函数，不调 forge、不读全局：分支链接从议题
// 链接推导（Forge 接口没有 branchUrl，`src/forges/*` 在受保护路径里不能加方法）；mrkdwn 转义和截断在
// notify.ts、脱敏在 redact.ts，这里不重复做。重跑不写 `sandpipe retry`：落地后交付已经是 ended，retry
// 会被拒（#670 的 decided 评论；放宽另见 #679）。
// The "what you need to do" section of the stuck notification (#670, notification part 3): a session-limit stuck
// (still unfinished after a re-prep, or over the limit on an external PR) lists the commits already on the branch
// (at most STUCK_COMMITS_MAX, noting the total beyond that) plus the branch link, a needs-a-decision stuck says to
// read the decision question on the ticket and reply in a comment, and the other exits share the generic rerun note
// (remove stuck and it gets scheduled again). Pure functions with no forge calls and no globals: the branch link is
// derived from the ticket link (the Forge interface has no branchUrl, and src/forges/* is on the protected paths so
// no method can be added there); mrkdwn escaping and clipping live in notify.ts, redaction in redact.ts — not
// repeated here. No `sandpipe retry` in the rerun note: after landing the delivery is already ended and retry would
// be refused (this ticket's decided comment; relaxing that is #679).

import type { Messages } from "./i18n.ts";

/** 会话上限的 stuck 列出的提交条数上限，超出时注明一共几条。 / How many commits a session-limit stuck lists at most, noting the total beyond. */
export const STUCK_COMMITS_MAX = 10;

/**
 * stuck 通知的「需要你做」段：三种出口最后都带通用重来办法一行；session 的提交行是 `git log
 * --format="- %h %s"` 的行（`- <短哈希> <标题>`），没有提交时写一句不列列表。多行纯文本，不做 mrkdwn
 * 转义（notify.ts 负责）。
 * The "what you need to do" section of a stuck notification: all three kinds end with the generic rerun line;
 * a session's commit lines are the lines of `git log --format="- %h %s"` (`- <short hash> <subject>`), and with no
 * commits a single sentence replaces the list. Multi-line plain text with no mrkdwn escaping (notify.ts does that).
 */
export function stuckAction(
  a: { kind: "retry"; stuckLabel: string } | { kind: "decision"; stuckLabel: string } | { kind: "session"; stuckLabel: string; branch: string; commits: readonly string[]; branchUrl?: string },
  M: Messages,
): string {
  const rerun = M.notifyActionUnstuck(a.stuckLabel);
  if (a.kind === "retry") return rerun;
  if (a.kind === "decision") return [M.notifyActionDecide(), rerun].join("\n");
  const lines = [M.notifyActionBranch(a.branch, a.branchUrl)];
  if (a.commits.length === 0) lines.push(M.notifyActionNoCommits);
  else {
    lines.push(M.notifyActionCommits(a.commits.slice(0, STUCK_COMMITS_MAX)));
    if (a.commits.length > STUCK_COMMITS_MAX) lines.push(M.notifyActionCommitsMore(a.commits.length, STUCK_COMMITS_MAX));
  }
  lines.push(rerun);
  return lines.join("\n");
}

/**
 * 从议题链接推分支链接：GitHub 的 `/issues/<议题号>` 换成 `/tree/<分支>`，GitLab 的 `/-/issues/<议题号>` 换成
 * `/-/tree/<分支>`（GitLab 先判：它的链接结尾同样是 /issues/<议题号>，落到 GitHub 的改写会把 -/ 段留下）；
 * 分支名 URL 编码但保留 `/`。认不出格式或没有 url 时返回 undefined，调用方只写分支名、不猜地址。
 * Derives the branch link from the ticket link: GitHub's `/issues/<id>` becomes `/tree/<branch>` and GitLab's
 * `/-/issues/<id>` becomes `/-/tree/<branch>` (GitLab first: its links also end in /issues/<id>, so the GitHub
 * rewrite would keep the -/ segment); the branch name is URL-encoded with `/` kept. Unrecognized formats or a
 * missing url return undefined — the caller writes the branch name only and never guesses an address.
 */
export function branchUrlFromIssueUrl(issueUrl: string | undefined, branch: string): string | undefined {
  if (issueUrl === undefined) return undefined;
  // encodeURIComponent 会编码 `/`，这里保留它（分支名里的斜杠是路径段，不是分隔符）。 / encodeURIComponent
  // encodes `/` too; keep it (a slash in a branch name is a path segment, not a separator).
  const enc = encodeURIComponent(branch).replace(/%2F/g, "/");
  const gitlab = issueUrl.replace(/\/-\/issues\/[^/]+$/, `/-/tree/${enc}`);
  if (gitlab !== issueUrl) return gitlab;
  const github = issueUrl.replace(/\/issues\/[^/]+$/, `/tree/${enc}`);
  return github !== issueUrl ? github : undefined;
}
