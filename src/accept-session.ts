// PR 验收会话（ADR 0017、#705）的注入内容拼装与报告路径：控制进程以宿主机身份读好 PR 正文、关联的票和评论，
// 这里的纯函数把读到的拼成一段 Markdown，经 {{ACCEPT_CONTEXT}} 注入 prompts/accept.md——会话没有平台 token，
// 自己不读。评论到这之前已由调用方按可信作者过滤（ADR 0006）；读不到的小节写「读取失败」而不是省略——省略
// 会让验收以为「没有」并照常给结论。起会话、落盘报告、发 review 在 main.ts（后续子票接线，本票不接）。
// 结论的解析（acceptVerdict）在 src/re-review.ts：判合并的解析要待在受保护文件里。
// 注入的是给 agent 看的提示词内容（不发到平台），小节文案和 prompts/ 一样只用中文。
// The injected content and report path for the PR-acceptance session (ADR 0017, #705): the control process, as the
// host identity, reads the PR body, the related tickets and the comments; these pure functions assemble what was read
// into one Markdown block injected via {{ACCEPT_CONTEXT}} into prompts/accept.md — the session has no platform token
// and reads nothing itself. Comments arrive already filtered to trusted authors by the caller (ADR 0006); unreadable
// sections say "read failed" rather than being omitted — an omission would make the acceptance look like "there is
// none" and hand down a verdict anyway. Starting the session, writing the report and posting the review live in
// main.ts (wired by a later ticket, not this one). Verdict parsing (acceptVerdict) lives in src/re-review.ts: parsing
// for merge decisions must stay in protected files. What this injects is prompt content for the agent (never posted),
// so the section wording is Chinese-only, like prompts/.

import { fenced, quoted } from "./review-context.ts";

/** acceptContext 的输入：读到的原文（评论已按可信作者过滤）；读不到的地方由调用方标记。 / acceptContext's input: what was read (comments already filtered to trusted authors); the caller marks what couldn't be read. */
export type AcceptContextInput = {
  /** PR 正文；读失败时 undefined（渲染成「读取失败」）。 / The PR body; undefined when the read failed (rendered as "read failed"). */
  prBody: string | undefined;
  /** 正文里关联的票（标题 + 正文）；failed 为 true 或缺正文表示那张票读不到。 / Tickets related by the body (title + body); failed true or a missing body means that ticket couldn't be read. */
  issues: { id: string; title?: string; body?: string; failed?: boolean }[];
  /** 已按可信作者过滤的评论，原样逐条列出。 / Comments already filtered to trusted authors, listed verbatim. */
  comments: { author: string; body: string }[];
};

/**
 * 把 PR 正文、关联的票和评论拼成注入用的一段 Markdown（给 prompts/accept.md 的 {{ACCEPT_CONTEXT}}）。
 * 某项读不到时写「读取失败」，不省略；没有关联票时明确写「按 PR 正文和从 diff 推出的声称核对，推出部分要
 * 标明」（ADR 0017 的验收依据回退）。正文进围栏代码块、评论进引用块：不可信的文本撞不出提示词的结构。
 * Assembles the PR body, related tickets and comments into one Markdown block (for {{ACCEPT_CONTEXT}} in
 * prompts/accept.md). An unreadable item says "read failed", never omitted; with no related tickets it says
 * explicitly to check the PR body plus claims derived from the diff, marking the derived ones (ADR 0017's fallback
 * acceptance basis). Bodies go into fenced blocks and comments into quote blocks: untrusted text can't break the
 * prompt's structure.
 */
export function acceptContext(input: AcceptContextInput): string {
  const parts: string[] = [];
  parts.push("### PR 正文\n");
  parts.push(input.prBody === undefined ? "读取失败" : fenced(input.prBody), "");

  parts.push("### 关联的票\n");
  if (!input.issues.length) parts.push("无。按 PR 正文和从 diff 推出的声称核对：PR 正文没写、从改动本身推出来的声称，每条都要标明「从 diff 推出」。", "");
  for (const issue of input.issues) {
    if (issue.failed || issue.body === undefined) parts.push(`#### #${issue.id}\n`, "读取失败", "");
    else parts.push(`#### #${issue.id}${issue.title === undefined ? "" : `：${issue.title}`}\n`, fenced(issue.body), "");
  }

  parts.push("### 评论\n");
  const comments = input.comments.map((c) => `- **${c.author}**：\n${quoted(c.body)}`);
  parts.push(comments.length ? comments.join("\n") : "无", "");

  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** 验收报告的目录（root 下的相对路径；pruneLogDir 只清第一层 *.log，子目录不会被误删）。 / The acceptance-report directory (relative to root; pruneLogDir only removes first-level *.log and never touches subdirectories). */
export const ACCEPT_REPORT_DIR = ".sandcastle/logs/pr-accept";

/** 文件名里只留这些字符：PR 号和 sha 来自平台，仍按不可信处理，挡住路径分隔符和控制字符。 / Only these characters survive in file names: the PR id and sha come from the platform and are still treated as untrusted, keeping out path separators and control characters. */
const fileSafe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

/**
 * 验收报告的落盘路径：`.sandcastle/logs/pr-accept/<id>-<sha 前 8 位>.md`。结论绑定 head SHA（ADR 0017），文件名
 * 带 sha 前缀，同一 PR 每次验收各存一份。
 * The on-disk path for an acceptance report: `.sandcastle/logs/pr-accept/<id>-<first 8 of sha>.md`. Verdicts bind to
 * the head SHA (ADR 0017); the file name carries the sha prefix so each acceptance of one PR gets its own file.
 */
export function acceptReportPath(id: string, sha: string): string {
  return `${ACCEPT_REPORT_DIR}/${fileSafe(id)}-${fileSafe(sha.slice(0, 8))}.md`;
}
