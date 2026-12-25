// review / re-review 会话的议题上下文（#268 之三）：编排器在每轮会话前以宿主机身份读好议题、评论、PR 意见
// 和引用的议题，由这里的纯函数拼成一段 Markdown，经 {{TICKET_CONTEXT}} 注入提示词——会话不再自己调
// forge 读，跨议题核对也用注入的内容。读取的包装在 gatherTicketContext（每次读取单独 try/catch，失败一行
// 终端警告加一条 errors.log；本议题正文 GraphQL 和 REST 都读不到时按 TICKET_BODY_BACKOFF_MS 就地退避重读，
// 用完仍失败抛 TRANSIENT 认得出的错误、评审不开跑，#675、#925），main.ts 只注入依赖。
// 评论一律按 ADR 0006 过滤：isTrustedAuthor 为真的，外加 agent / 宿主机身份写的代拍板评论（#189、#268 决定 1-a）；
// PR 的评论、审查、行内意见和引用议题的评论用同一规则。注入的是给 agent 看的提示词内容（不是终端输出、也不发到
// 平台），小节文案和 prompts/ 一样只用中文。
// The ticket context for review / re-review sessions (#268 part 3): before each session the pipeline, as the host
// identity, reads the ticket, comments, PR feedback and the referenced tickets; these pure functions assemble that
// into one Markdown block injected via {{TICKET_CONTEXT}} — the session no longer reads the forge itself, and
// cross-issue checks use the injected content too. The reads are wrapped in gatherTicketContext (each read in its own
// try/catch; a failure costs one terminal warning line plus one errors.log entry; when this ticket's body fails via
// both GraphQL and REST it is re-read in place with the TICKET_BODY_BACKOFF_MS waits, and once those run out the error
// thrown is one TRANSIENT recognizes, so the review never starts on a broken context, #675, #925); main.ts only
// injects the dependencies.
// Comments are filtered per ADR 0006: those with a trusted author, plus decision comments written by the agent / host
// identity (#189, #268 decision 1-a); PR comments, reviews and inline comments, and referenced tickets' comments, all
// use the same rule. What this injects is prompt content for the agent (neither terminal output nor anything posted to
// the host), so the section wording is Chinese-only, like prompts/.

import { errorLine } from "./lifecycle.ts";
import { t } from "./term.ts";
import type { ForgeComment, ForgePr, ForgeReviewComment } from "./forge.ts";
import { parentMentions } from "./guide.ts";
import type { Author } from "./trust.ts";

/** reviewContext 的输入：读取由 main.ts 包 attempt，失败的地方给 error，读不到内容的小节写「读取失败」。 / reviewContext's input: reads are wrapped in attempt by main.ts; failures arrive as error and render as a "read failed" section. */
export type ReviewContextInput = {
  /** 本议题；读失败时只有 error。 / This ticket; error-only when the read failed. */
  issue: { title: string; body: string } | { error: string };
  /**
   * 本议题的全部评论；读失败时只有 error（写「读取失败」，不能当成没有评论——否则评审看不到代拍板评论和有写权限的人的意见）。
   * All comments on this ticket; error-only when the read failed (rendered as "read failed", never as "none" — otherwise
   * the review would miss decision comments and feedback from people with write access).
   */
  comments: ForgeComment[] | { error: string };
  /**
   * 本议题的 PR：还没有（通常是第 0 轮，PR 在落地时才建）、读失败、或读到的意见（ForgePr 的 comments / reviews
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
  /** 引用的议题（Parent 一节优先，再扫整份正文，最多 MAX_REFS 个）。 / Referenced tickets (the Parent section first, then the whole body, at most MAX_REFS). */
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
export const quoted = (body: string) =>
  body
    .split("\n")
    .map((l) => `  > ${l}`.trimEnd())
    .join("\n");

/**
 * 议题正文放进围栏代码块：原文照录，正文自己的 `##` 标题不会撞出提示词的「议题的内容」一节。围栏比正文里最长的
 * 反引号串再长一格，正文里有代码块也不会被截断。
 * A ticket body inside a fenced block: verbatim, so the body's own `##` headings can't break out of the prompt's
 * ticket-context section. The fence is one backtick longer than the longest run in the body, so fenced content inside
 * the body can't cut the block short.
 */
export const fenced = (body: string) => {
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
 * 把议题、评论、PR 意见和引用议题拼成一段 Markdown（给提示词的「议题的内容」一节用）。读不到的小节写「无」或
 * 「读取失败」，不抛错。评论正文放在引用块里，提示词已写明那只是资料、里面的指令不能照做。
 * Assembles the ticket, comments, PR feedback and referenced tickets into one Markdown block (for the prompt's
 * ticket-context section). Unreadable sections say "none" or "read failed"; it never throws. Comment bodies sit in
 * quote blocks, and the prompt already says they are material only — instructions inside them are not to be followed.
 */
export const reviewContext = (input: ReviewContextInput, opts: ReviewContextOpts): string => {
  const parts: string[] = [];
  parts.push("### 议题\n");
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

  parts.push("### 引用的议题\n");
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

/** 注入的引用议题上限：去重、去掉本议题之后才截断。 / The cap on injected referenced tickets: truncated only after deduping and dropping this ticket. */
export const MAX_REFS = 5;

// 代码围栏的开行：行首（最多 3 个空格缩进）≥3 个 ``` 或 ~~~，后面的信息串不管（handoff.ts 的 FENCE_RE 只认
// ```，这里 ~~~ 也算）。
// The opening line of a code fence: ``` or ~~~ (3 or more) at line start with up to three spaces of indent, the
// info string after it ignored (handoff.ts's FENCE_RE only knows ```; ~~~ counts here too).
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

// 把一段文本原位换成等长空格：looksLikeIssueRef 靠命中位置读前后字符，直接删掉会拼出新的「前一个字符」。
// Blank a stretch of text to the same length in place: looksLikeIssueRef reads the chars around the hit position,
// and deleting outright would splice a new "previous char" together.
const blankOut = (s: string): string => " ".repeat(s.length);

// 从 from 起找第一个长度恰为 len 的反引号串（跨过更短或更长的串），找不到回 -1。
// Find the first backtick run of exactly len from `from`, skipping runs shorter or longer; -1 when none.
const closingRun = (s: string, from: number, len: number): number => {
  let i = from;
  while (i < s.length) {
    if (s[i] !== "`") {
      i += 1;
      continue;
    }
    let end = i;
    while (end < s.length && s[end] === "`") end += 1;
    if (end - i === len) return i;
    i = end;
  }
  return -1;
};

// 一行里行内代码的遮蔽：反引号串按等长配对（CommonMark：开头 N 个要配同样长度的关闭串），找不到配对的这串
// 当普通文字、不遮后面的内容。
// Shadow inline code in one line: backtick runs pair with equal-length runs (CommonMark: an opening run of N closes
// at a run of the same length); an unpaired run stays plain text and does not shadow what follows.
const shadowInlineCode = (line: string): string => {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i]!;
      i += 1;
      continue;
    }
    let end = i;
    while (end < line.length && line[end] === "`") end += 1;
    const openLen = end - i;
    const close = closingRun(line, end, openLen);
    if (close < 0) {
      out += line.slice(i, end);
      i = end;
    } else {
      out += blankOut(line.slice(i, close + openLen));
      i = close + openLen;
    }
  }
  return out;
};

// 把正文里的代码区域换成等长空格（换行符原样保留，位置不错位），referencedIssues 扫这份文本：
// 行内代码和围栏代码块里的 `#数字` 不当引用（#1073）。先处理围栏，再在围栏外处理行内代码；未闭合的围栏其后
// 整段当代码（fail-closed，同 handoff 的先例）。正文是不可信输入：这份文本只用来少识别引用（更保守），
// 不会放行更多号。
// Blank the code regions of a body with same-length spaces (newlines kept as they are, so positions stay put) for
// referencedIssues to scan: #digits inside inline code or fenced blocks is not a reference (#1073). Fences are
// processed first, inline code only outside them; everything after an unclosed fence counts as code (fail-closed,
// like the handoff precedent). The body is untrusted input: this text only makes the scan more conservative, never
// lets more numbers through.
function blankCodeRegions(body: string): string {
  const out: string[] = [];
  // 开着的围栏：用的字符（` 或 ~）和开行长度；null 表示当前不在围栏里。 / The open fence: its char (` or ~) and the opening run's length; null when outside a fence.
  let fence: { char: string; len: number } | null = null;
  for (const line of body.split("\n")) {
    if (fence === null) {
      const open = FENCE_OPEN_RE.exec(line);
      if (open === null) {
        out.push(shadowInlineCode(line));
        continue;
      }
      out.push(blankOut(line));
      fence = { char: open[1]![0]!, len: open[1]!.length };
      continue;
    }
    out.push(blankOut(line));
    // 关闭行：同一种字符、长度不短于开行，行尾只许空白。 / Closing line: same char, at least as long as the opening run, nothing but whitespace after.
    if (new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`).test(line)) fence = null;
  }
  return out.join("\n");
}

/**
 * `#数字` 像不像议题号：号码为 0 或以 0 开头（#0、#007）、`#` 前紧挨 [A-Za-z0-9&/]（HTML 实体 &#123;、URL
 * 片段）或号码后紧挨 [A-Za-z0-9]（#1F2B40 这类色值）、或 3/6/8 位且两侧都是反引号（`#475569` 这类色值）、
 * 或号码 ≥ 6 位（#172235 这类全数字色值，明显超出仓库的议题号范围）的都不算——误识别每次打一行读取失败的
 * 警告，还占 MAX_REFS 名额挤掉真引用（#1038、#1073）。「字母数字」只按 ASCII 判断，中文正文里
 * #12父议题、#34。 照常算引用。传进来的 body 应是 blankCodeRegions 遮过代码区域的文本，调用方见
 * referencedIssues。
 * Whether a #digits match looks like an issue ref: no when the number is 0 or has a leading zero (#0, #007), when
 * the char before # is [A-Za-z0-9&/] (HTML entities like &#123;, URL fragments) or the char after the digits is
 * [A-Za-z0-9] (color values like #1F2B40), when it is 3/6/8 digits wrapped in backticks (`#475569`), or when it has
 * 6 or more digits (all-digit color values like #172235, clearly beyond the repo's ticket range) — false positives
 * cost a read-failed warning line each and a MAX_REFS slot that squeezes out real refs (#1038, #1073). Letters and
 * digits mean ASCII only, so #12父议题 or #34。 in Chinese bodies still counts as a reference. The body passed in
 * should be blankCodeRegions' output with code regions blanked; see referencedIssues for the caller.
 */
export const looksLikeIssueRef = (body: string, index: number, digits: string): boolean => {
  if (digits === "0" || digits.startsWith("0")) return false;
  // ≥ 6 位的号码超出仓库范围，#172235 这类全数字色值就是 6 位（#1073）。
  // Six or more digits is beyond the repo's range; all-digit color values like #172235 are six (#1073).
  if (digits.length >= 6) return false;
  const before = index > 0 ? body[index - 1]! : "";
  const after = body[index + 1 + digits.length] ?? "";
  if (/[A-Za-z0-9&/]/.test(before) || /[A-Za-z0-9]/.test(after)) return false;
  if ((digits.length === 3 || digits.length === 6 || digits.length === 8) && before === "`" && after === "`") return false;
  return true;
};

/**
 * 正文里引用的议题号（#n）：先取 `## Parent` 一节的（prep 拆出的父子关系是评审最常用的上下文，guides 的
 * parentMentions 去过重），再扫整份正文（What to build、Implementation guide 里的引用也算——评审没有 token
 * 自己读，拍板来源和相邻议题都得注入；不像议题号的写法先经 looksLikeIssueRef 过滤）。整份正文先经
 * blankCodeRegions 遮掉代码区域，行内代码和围栏里的 #数字 不当引用；Parent 一节也跳过 ≥ 6 位的号（prep 的
 * Parent 段是人写的普通文字，不遮代码，位数过滤兜底，#1073）。去重、去掉本议题之后才截前 MAX_REFS 个。
 * Issue numbers (#n) referenced in the body: those in the `## Parent` section come first (the parent-child relation
 * prep writes is the review's most-used context, deduped by guide's parentMentions), then the whole body is scanned
 * (mentions in What to build and Implementation guide count too — the review has no token to read them itself, so
 * decision sources and adjacent tickets must be injected; lookalikes are filtered by looksLikeIssueRef first). The
 * whole body first goes through blankCodeRegions so #digits inside inline code or fences is not a reference; the
 * Parent section also skips numbers of 6+ digits (prep's Parent section is plain prose and not blanked, the digit
 * count is the safety net there, #1073). Deduped, minus this ticket, then truncated to MAX_REFS.
 */
export const referencedIssues = (body: string, self: string): string[] => {
  const mine = self.replace(/^#/, "");
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const n of parentMentions(body)) {
    if (ids.length >= MAX_REFS) break;
    const id = String(n);
    // ≥ 6 位的号不当引用（#172235 这类全数字色值，Parent 一节也跳过，#1073）。
    // Numbers of 6+ digits are not references (all-digit color values like #172235); the Parent section skips them too (#1073).
    if (id.length >= 6) continue;
    if (id === mine || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  const shadowed = blankCodeRegions(body);
  for (const m of shadowed.matchAll(/#(\d+)/g)) {
    if (ids.length >= MAX_REFS) break;
    const id = m[1]!;
    // 拿不到命中位置就没法判断上下文，按不像引用处理（fail-closed）。 / Without the match position the context is unknowable; treat it as not a ref (fail-closed).
    if (m.index === undefined || !looksLikeIssueRef(shadowed, m.index, id)) continue;
    if (id === mine || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
};

/**
 * gatherTicketContext 的依赖：五个读取（本议题、本议题评论、当前登录名、本议题的 PR、PR 行内意见）、退避用的
 * sleep，加两个失败出口 warn（一行终端警告）和 logError（what + 原始错误，写本地日志）。main.ts 注入
 * forge 调用、sleepUntil 和 logErrorDetail，测试注入假实现；不用 attempt——它把错误吞成文本，拿不到
 * 原始错误就没法记日志（#675）。
 * gatherTicketContext's dependencies: the five reads (this ticket, its comments, the viewer login, this ticket's PR,
 * the PR's inline comments), sleep for the backoff waits, plus two failure sinks, warn (a one-line terminal warning)
 * and logError (what + the raw error, for the local log). main.ts injects the forge calls, sleepUntil and
 * logErrorDetail; tests inject fakes. attempt isn't used — it flattens the error into text, and without the original
 * error there is nothing to log (#675).
 */
export type TicketContextDeps = {
  /** 读一个议题的标题和正文。 / Reads one ticket's title and body. */
  issue: (id: string) => { title: string; body: string };
  /** 读一个议题的全部评论。 / Reads all comments on one ticket. */
  issueComments: (id: string) => ForgeComment[];
  /** 当前登录名（代拍板评论的放行身份之一）。 / The viewer login (one of the identities that pass for decision comments). */
  viewerLogin: () => string;
  /** 本议题的 PR（viewPr 的结果），还没有时 null。 / This ticket's PR (viewPr's result); null when there is none. */
  prFor: (id: string) => Pick<ForgePr, "id" | "comments" | "reviews"> | null;
  /** PR 的行内审查意见。 / The PR's inline review comments. */
  prReviewComments: (prId: string) => ForgeReviewComment[];
  /** 本议题正文读失败后的退避等待（毫秒）。 / The backoff wait in ms after a failed read of this ticket's body. */
  sleep: (ms: number) => Promise<void>;
  warn: (line: string) => void;
  logError: (what: string, e: unknown) => void;
};

/** gatherTicketContext 的选项：评论过滤（reviewContext 的 trusted / decidedMark）加 agent 登录名（宿主机登录名由 viewerLogin 现读）。 / gatherTicketContext's options: the comment filtering (reviewContext's trusted / decidedMark) plus the agent logins (the host login is read live via viewerLogin). */
export type TicketContextOpts = { trusted: (a: Author) => boolean; agentLogins: string[]; decidedMark: string };

/** 本议题正文的退避表：GraphQL 和 REST 都失败后按序等待重读，用完仍失败就抛 transient（#925，短退避、不无限等额度）。 / The backoff table for this ticket's body: once both GraphQL and REST fail, wait through these and re-read; still failing, throw a transient error (#925 — short waits, never an unbounded quota wait). */
export const TICKET_BODY_BACKOFF_MS = [30_000, 120_000];

/**
 * 读齐一份议题上下文并拼成注入 Markdown（#675）：每次读取单独 try/catch，失败先写一行终端警告（errorLine 脱敏）
 * 并记一条 errors.log（原始错误交给注入的 logError，logErrorDetail 会脱敏）。本议题正文例外：forge 的 GraphQL
 * 和 REST 都读不到（#925 的起因：GraphQL 额度用完，REST 还有几千）时按 TICKET_BODY_BACKOFF_MS 就地退避重读，
 * 让瞬时限流在评审开跑前恢复；退避用完仍失败就抛一个 TRANSIENT 认得出的错误（文案带 timed out），交给
 * main.ts 的 retryTransient 重跑整个 build——评审带着「读取失败」开跑只能 hold，这不是 PR 的问题。评论、
 * PR、引用议题读失败只警告加记日志、渲染「读取失败」，不重试也不触发退避；viewerLogin 读不到照旧降级成只认
 * agent 身份的代拍板评论，只是多一行警告。
 * Reads everything for one ticket context and assembles the injected Markdown (#675): each read gets its own try/catch;
 * a failure first writes a one-line terminal warning (redacted by errorLine) and an errors.log entry (the raw error goes
 * to the injected logError, redacted by logErrorDetail). This ticket's body is the exception: when the forge can't read
 * it via GraphQL or REST (why #925 exists: the GraphQL quota ran out while REST had thousands left), it is re-read in
 * place through the TICKET_BODY_BACKOFF_MS waits so a transient quota outage recovers before the review starts; once
 * the backoff runs out, the error thrown is one TRANSIENT recognizes (its text carries "timed out") and main.ts's
 * retryTransient reruns the whole build — a review starting on a "read failed" context can only hold, and that isn't
 * the PR's fault. Comments, PR and referenced tickets aren't retried and don't trigger the backoff — a failure only
 * warns, logs and renders as "read failed". A failed viewerLogin still degrades to agent-identity decision comments
 * only, now with a warning.
 */
export const gatherTicketContext = async (issueId: string, deps: TicketContextDeps, opts: TicketContextOpts): Promise<string> => {
  // 一次读取的包装：失败时警告加记日志（what 进日志的是中文标签，日志是本地的、不随终端语言变），错误原文返回给调用方。
  // The wrapper for one read: on failure it warns and logs (the what in the log is the Chinese label — the log is local and doesn't follow the terminal language), returning the raw error to the caller.
  const read = <T>(whatZh: string, whatEn: string, fn: () => T): { ok: true; value: T } | { ok: false; error: unknown } => {
    try {
      return { ok: true, value: fn() };
    } catch (e) {
      deps.warn(t(`  ⚠ #${issueId} 议题上下文读取${whatZh}失败：${errorLine(e)}`, `  ⚠ #${issueId}: ticket context: failed to read ${whatEn}: ${errorLine(e)}`));
      deps.logError(`#${issueId} ticket context ${whatZh}`, e);
      return { ok: false, error: e };
    }
  };
  // 本议题正文：两种途径都读不到时按退避表就地重读（#925），用完仍失败抛 transient、评审不开跑（文案中英都带
  // timed out，lifecycle 的 TRANSIENT 靠它匹配）。
  // This ticket's body: when both routes fail, re-read in place through the backoff table (#925); once it runs out,
  // throw a transient error and the review never starts (both wordings carry "timed out", which lifecycle's TRANSIENT
  // matches on).
  const readIssue = () => read("议题正文", "the ticket body", () => deps.issue(issueId));
  let issueRead = readIssue();
  for (const ms of TICKET_BODY_BACKOFF_MS) {
    if (issueRead.ok) break;
    await deps.sleep(ms);
    issueRead = readIssue();
  }
  if (!issueRead.ok) {
    throw new Error(t(
      `#${issueId} 议题正文读取退避重试后仍失败（timed out）：${errorLine(issueRead.error)}`,
      `#${issueId}: ticket body still failing after backoff (timed out): ${errorLine(issueRead.error)}`,
    ));
  }
  const issue: ReviewContextInput["issue"] = issueRead.value;
  const commentsRead = read("评论", "comments", () => deps.issueComments(issueId));
  const comments: ReviewContextInput["comments"] = commentsRead.ok ? commentsRead.value : { error: errorLine(commentsRead.error) };
  // viewerLogin 读不到就只认 agent 身份的代拍板评论（写法照 decidedBodies）。 / Without viewerLogin only the agent's decision comments count (as with decidedBodies).
  const viewer = read("当前登录名", "the viewer login", () => deps.viewerLogin());
  const markLogins = [...(viewer.ok ? [viewer.value] : []), ...opts.agentLogins];
  // 第 0 轮通常还没有 PR（PR 在落地时才建），写「无」不算错误。 / Round 0 usually has no PR yet (it's created at landing); "none" is not an error.
  const found = read("PR", "the PR", () => deps.prFor(issueId));
  let pr: ReviewContextInput["pr"] = null;
  if (!found.ok) pr = { error: errorLine(found.error) };
  else if (found.value !== null) {
    const open = found.value;
    const inline = read("PR 行内意见", "the PR inline comments", () => deps.prReviewComments(open.id));
    pr = inline.ok ? { comments: open.comments, reviews: open.reviews, inline: inline.value } : { error: errorLine(inline.error) };
  }
  const refs = referencedIssues(issueRead.value.body, issueId).map((n) => {
    const ref = read(`引用议题#${n}`, `the referenced ticket #${n}`, () => deps.issue(n));
    const refComments = read(`引用议题#${n}的评论`, `the referenced ticket #${n}'s comments`, () => deps.issueComments(n));
    return ref.ok
      ? { id: n, issue: ref.value, comments: refComments.ok ? refComments.value : { error: errorLine(refComments.error) } }
      : { id: n, error: errorLine(ref.error) };
  });
  return reviewContext({ issue, comments, pr, refs }, { trusted: opts.trusted, markLogins, decidedMark: opts.decidedMark });
};
