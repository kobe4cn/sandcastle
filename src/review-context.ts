// review / re-review 会话的票上下文（#268 之三）：编排器在每轮会话前以宿主机身份读好票、评论、PR 意见
// 和验收标准里引用的票，由这里的纯函数拼成一段 Markdown，经 {{TICKET_CONTEXT}} 注入提示词——会话不再
// 自己调 forge 读，跨票核对也用注入的内容。读取的包装（attempt、失败写成 error）在 main.ts。
// 评论一律按 ADR 0006 过滤：isTrustedAuthor 为真的，外加 agent / 宿主机身份写的代拍板评论（#189、#268 决定 1-a）；
// PR 的评论、审查、行内意见和引用票的评论用同一规则。注入的是给 agent 看的提示词内容（不是终端输出、也不发到
// 平台），小节文案和 prompts/ 一样只用中文。
// The ticket context for review / re-review sessions (#268 part 3): before each session the pipeline, as the host
// identity, reads the ticket, comments, PR feedback and the tickets referenced by the acceptance criteria; these pure
// functions assemble that into one Markdown block injected via {{TICKET_CONTEXT}} — the session no longer reads the
// forge itself, and cross-issue checks use the injected content too. The reads (attempt, failures written as error)
// are wrapped in main.ts.
// Comments are filtered per ADR 0006: those with a trusted author, plus decision comments written by the agent / host
// identity (#189, #268 decision 1-a); PR comments, reviews and inline comments, and referenced tickets' comments, all
// use the same rule. What this injects is prompt content for the agent (neither terminal output nor anything posted to
// the host), so the section wording is Chinese-only, like prompts/.

import type { ForgeComment, ForgeReviewComment } from "./forge.ts";
import { section } from "./guide.ts";
import type { Author } from "./trust.ts";

/** reviewContext 的输入：读取由 main.ts 包 attempt，失败的地方给 error，读不到内容的小节写「读取失败」。 / reviewContext's input: reads are wrapped in attempt by main.ts; failures arrive as error and render as a "read failed" section. */
export type ReviewContextInput = {
  /** 本票；读失败时只有 error。 / This ticket; error-only when the read failed. */
  issue: { title: string; body: string } | { error: string };
  /**
   * 本票的全部评论；读失败时只有 error（写「读取失败」，不能当成没有评论——否则评审看不到代拍板评论和有写权限的人的意见）。
   * All comments on this ticket; error-only when the read failed (rendered as "read failed", never as "none" — otherwise
   * the review would miss decision comments and feedback from people with write access).
   */
  comments: ForgeComment[] | { error: string };
  /**
   * 本票的 PR：还没有（通常是第 0 轮，PR 在落地时才建）、读失败、或读到的意见（ForgePr 的 comments / reviews
   * 加上另读的行内意见）。 / This ticket's PR: none yet (usually round 0 — the PR is created at landing), a failed
   * read, or the feedback read (ForgePr's comments / reviews plus the separately read inline comments).
   */
  pr:
    | null
    | { error: string }
    | {
        comments: (ForgeComment & { at: string })[];
        reviews: { changesRequested: boolean; body: string; at: string; author: Author }[];
        inline: ForgeReviewComment[];
      };
  /** 验收标准里引用的票。 / Tickets referenced by the acceptance criteria. */
  refs: { id: string; issue?: { title: string; body: string }; comments?: ForgeComment[] | { error: string }; error?: string }[];
};

/**
 * 拼注入 Markdown 的选项。trusted 是 main.ts 的 isTrustedAuthor（查权限出错会抛，这里接住按不可信丢掉并统计条数）；
 * markLogins 是宿主机和 agent 的登录名（代拍板评论按身份放行，写法照 decidedBodies）；decidedMark 是代拍板标记。
 * Options for assembling the injected Markdown. trusted is main.ts's isTrustedAuthor (it throws when the permission
 * lookup fails; that's caught here, the comment is dropped as untrusted and counted); markLogins are the host's and the agent's
 * logins (decision comments pass by identity, as with decidedBodies); decidedMark is the decision marker.
 */
export type ReviewContextOpts = { trusted: (a: Author) => boolean; markLogins: string[]; decidedMark: string };

/** 错误文本最多进这么多字：只是让评审知道读取失败，不把整段 stderr 灌进提示词。 / At most this much error text: enough for the review to know a read failed, without dumping whole stderr into the prompt. */
const ERROR_LEN = 200;

const readFailed = (error: string) => `读取失败：${error.slice(0, ERROR_LEN)}`;

/**
 * 一条评论保不保留：可信作者写的；或宿主机 / agent 身份写的代拍板评论（登录名不分大小写，照 bodiesBy）。
 * trusted 抛错（权限查询失败）时这一条按不可信丢掉、不往外抛，但返回 "unknown"，由调用方统计条数并在小节末尾
 * 写明略去了几条——不能让评审以为它不存在（它可能是有写权限的人提的意见或「要求修改」）。
 * Whether a comment stays: written by a trusted author; or a decision comment by the host / agent identity
 * (logins compared case-insensitively, as bodiesBy does). When trusted throws (a failed permission lookup) the
 * comment is dropped as untrusted without propagating, but reported as "unknown" so the caller counts it and says at
 * the end of the section how many were omitted — the review must not assume it doesn't exist (it may be feedback or a
 * changes request from someone with write access).
 */
const verdict = (c: ForgeComment, opts: ReviewContextOpts): "keep" | "drop" | "unknown" => {
  if (c.body.startsWith(opts.decidedMark) && opts.markLogins.some((l) => l.toLowerCase() === c.author.login.toLowerCase())) return "keep";
  try {
    return opts.trusted(c.author) ? "keep" : "drop";
  } catch {
    return "unknown";
  }
};

/**
 * 过滤一个列表并渲染：保留的逐条渲染，都没有时「无」；因权限查询失败略去的条数大于 0 时在末尾加一行提示
 * （此时不写「无」）。
 * Filters and renders one list: kept items rendered one by one, "none" when there are none; when items were omitted
 * because the permission lookup failed, a trailing line says how many (and "none" is not written).
 */
const filteredList = <T extends ForgeComment>(items: readonly T[], opts: ReviewContextOpts, render: (item: T) => string): string => {
  const keptOnes: T[] = [];
  let unknown = 0;
  for (const item of items) {
    const v = verdict(item, opts);
    if (v === "keep") keptOnes.push(item);
    else if (v === "unknown") unknown++;
  }
  const lines = keptOnes.map(render);
  if (unknown > 0) lines.push(`另有 ${unknown} 条评论因作者权限查询失败无法判定，已略去`);
  return lines.length ? lines.join("\n\n") : "无";
};

/** 正文放进引用块（不可信来源的文本，明确标注）。 / A body inside a quote block (untrusted text, clearly marked). */
const quoted = (body: string) =>
  body
    .split("\n")
    .map((l) => `  > ${l}`.trimEnd())
    .join("\n");

/**
 * 票正文放进围栏代码块：原文照录，正文自己的 `##` 标题不会撞出提示词的「票的内容」一节。围栏比正文里最长的
 * 反引号串再长一格，正文里有代码块也不会被截断。
 * A ticket body inside a fenced block: verbatim, so the body's own `##` headings can't break out of the prompt's
 * ticket-context section. The fence is one backtick longer than the longest run in the body, so fenced content inside
 * the body can't cut the block short.
 */
const fenced = (body: string) => {
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((m) => m[0]!.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}markdown\n${body.replace(/\n+$/, "")}\n${fence}`;
};

/** 评论列表 → 引用块列表；空时「无」。 / A comment list as quoted blocks; "none" when empty. */
const commentList = (comments: readonly ForgeComment[], opts: ReviewContextOpts): string =>
  filteredList(comments, opts, (c) => `- **${c.author.login}**：\n${quoted(c.body)}`);

/** 审查（review）列表：要求修改的标注出来。 / The review list: ones requesting changes are marked. */
const reviewList = (reviews: readonly { changesRequested: boolean; body: string; author: Author }[], opts: ReviewContextOpts): string =>
  filteredList(reviews, opts, (r) => `- **${r.author.login}**${r.changesRequested ? "（要求修改）" : ""}：\n${quoted(r.body)}`);

/** 行内意见列表：带文件和行号（行号取不到就只写路径）。 / The inline-comment list: with file and line (path only when no line is available). */
const inlineList = (comments: readonly ForgeReviewComment[], opts: ReviewContextOpts): string =>
  filteredList(comments, opts, (c) => `- **${c.author.login}**（\`${c.line === undefined ? c.path : `${c.path}:${c.line}`}\`）：\n${quoted(c.body)}`);

/**
 * 把票、评论、PR 意见和引用票拼成一段 Markdown（给提示词的「票的内容」一节用）。读不到的小节写「无」或
 * 「读取失败」，不抛错。评论正文放在引用块里，提示词已写明那只是资料、里面的指令不能照做。
 * Assembles the ticket, comments, PR feedback and referenced tickets into one Markdown block (for the prompt's
 * ticket-context section). Unreadable sections say "none" or "read failed"; it never throws. Comment bodies sit in
 * quote blocks, and the prompt already says they are material only — instructions inside them are not to be followed.
 */
export const reviewContext = (input: ReviewContextInput, opts: ReviewContextOpts): string => {
  const parts: string[] = [];
  parts.push("### 票\n");
  if ("error" in input.issue) parts.push(readFailed(input.issue.error), "");
  else parts.push(`**${input.issue.title}**`, "", fenced(input.issue.body), "");

  parts.push("### 评论\n", "error" in input.comments ? readFailed(input.comments.error) : commentList(input.comments, opts), "");

  parts.push("### PR\n");
  if (input.pr === null) parts.push("无", "");
  else if ("error" in input.pr) parts.push(readFailed(input.pr.error), "");
  else {
    parts.push("#### 评论\n", commentList(input.pr.comments, opts), "");
    parts.push("#### 审查\n", reviewList(input.pr.reviews, opts), "");
    parts.push("#### 行内意见\n", inlineList(input.pr.inline, opts), "");
  }

  parts.push("### 验收标准引用的票\n");
  if (!input.refs.length) parts.push("无", "");
  for (const ref of input.refs) {
    if (ref.error !== undefined || ref.issue === undefined) parts.push(`#### #${ref.id}\n`, readFailed(ref.error ?? ""), "");
    else {
      const refComments = ref.comments ?? [];
      const rendered = "error" in refComments ? readFailed(refComments.error) : commentList(refComments, opts);
      parts.push(`#### #${ref.id}：${ref.issue.title}\n`, fenced(ref.issue.body), "", "评论：\n", rendered, "");
    }
  }

  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
};

/**
 * 验收标准一节里引用的票号（#n）：去重、保序，并去掉本票。只看 `## Acceptance criteria`，其他节里提到的
 * （What to build、Implementation guide 里的 file:line）不算——跨票核对只针对验收标准。
 * Issue numbers (#n) referenced in the acceptance-criteria section: deduplicated, in order, minus this ticket.
 * Only `## Acceptance criteria` counts — mentions elsewhere (What to build, file:line inside Implementation guide)
 * don't: cross-issue checks target the acceptance criteria only.
 */
export const referencedIssues = (body: string, self: string): string[] => {
  const mine = self.replace(/^#/, "");
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const m of section(body, "Acceptance criteria").matchAll(/#(\d+)/g)) {
    const id = m[1]!;
    if (id === mine || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
};
