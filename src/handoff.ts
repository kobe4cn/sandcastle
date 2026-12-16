// 交接（#770、#777，GLOSSARY「交接」）：一次实现会话做不完时，在 issue 上留固定四节的结构化交接评论，
// 隐藏标记带发评论时分支 HEAD 的完整 sha（agent 先提交再取，编排器注入前核对 HEAD，见 #770 决定 1、6）。
// 本模块只定格式与解析纯函数，不改编排（注入在 #770 的其他子票）。有效 = 标记 + 四节标题都齐全，缺任何一样
// 返回 undefined（fail-closed，下一个会话退回老办法自己读）。标记不加 ^ 锚：第一行是模型档案行，标记在其后；
// head 只认 40 位小写十六进制（大写、短 sha、非十六进制都不算）；四节标题按整行匹配，正文里引用的「### 坑」不算。
// #804 再收紧：多个标记 head 不一致、某一节只有标题没有内容、节标题只出现在 ``` 围栏里，都算无效——
// 解析拿不准就拒绝，不为兼容放宽。只把可信作者的评论正文交进来（ADR 0006）。
// Handoff (#770, #777, GLOSSARY "交接"): when one implement session can't finish, it leaves a structured four-section
// handoff comment on the issue, whose hidden marker carries the full sha of the branch HEAD at posting time (the agent
// commits first, then reads it; the pipeline checks the HEAD before injecting, see #770 decisions 1 and 6).
// This module only fixes the format and parsing pure functions, not the orchestration (injection lives in other children
// of #770). Valid = the marker plus all four section headings; missing any of them returns undefined (fail-closed, and the
// next session falls back to reading things itself). The marker carries no ^ anchor: the profile line is the first line and
// the marker sits after it; head accepts exactly 40 lowercase hex chars (uppercase, short shas and non-hex never count);
// section headings match whole lines, so a "### 坑" quoted inside the body doesn't count.
// #804 tightens further: markers with mismatched heads, a section that has only its heading and no content, and section
// headings that appear only inside ``` fences are all invalid — uncertain parses are rejected, never loosened for compat.
// Pass only trusted authors' bodies (ADR 0006).

// 照 claim.ts 的 CLAIM_RE 写法（不加 ^ 锚、允许标记两侧留白）；g 标志配合 matchAll 收集全部标记
// （matchAll 内部克隆正则，模块级的 lastIndex 不会被污染）；四节标题用 m 标志按整行匹配。
// Follows claim.ts's CLAIM_RE style (no ^ anchor, whitespace tolerated around the marker); the g flag feeds matchAll
// to collect every marker (matchAll clones the regex, so the module-level lastIndex stays untouched); section headings
// match whole lines with the m flag.
const HANDOFF_RE = /<!--\s*sandcastle:handoff\s+head=([0-9a-f]{40})\s*-->/g;
// 围栏行：行首（允许缩进）的三个反引号，后面的信息串不管。 / Fence line: ``` at line start (indent allowed), info string ignored.
const FENCE_RE = /^\s*```/;
const SECTIONS = [/^### 已改\s*$/m, /^### 验收标准\s*$/m, /^### 下一步\s*$/m, /^### 坑\s*$/m] as const;

// 去掉 ``` 围栏内的行（围栏行本身也去掉）：节标题只在围栏外认，节内容也只看围栏外的行；围栏不成对时
// 后半段整段按围栏内处理（fail-closed）。
// Drop the lines inside ``` fences (the fence lines themselves too): section headings are only recognized outside
// fences and section content is only judged from outside-fence lines; an unmatched fence treats the rest as inside
// (fail-closed).
function outsideFences(body: string): string {
  const kept: string[] = [];
  let inside = false;
  for (const line of body.split("\n")) {
    if (FENCE_RE.test(line)) inside = !inside;
    else if (!inside) kept.push(line);
  }
  return kept.join("\n");
}

/**
 * 解析一条交接评论：标记（head = 40 位小写十六进制，出现多个时 head 必须全同）和四个节标题都齐全、且每个
 * 节标题之后到下一节标题（或结尾）之间有非空白内容才算有效（判节只在 ``` 围栏外：围栏里的节标题不算数，
 * 空节、不一致的多标记都无效），返回标记里的 head 和整条正文；任一条不满足返回 undefined。text 仍是原文
 * （不剥围栏），不截断，拼进 prompt 前由调用方用 clampHandoff 截。
 * Parse one handoff comment: valid only when the marker (head = 40 lowercase hex chars; with several markers all
 * heads must agree) and all four section headings are present, each heading followed by non-whitespace content until
 * the next heading or the end (sections are judged outside ``` fences: headings inside a fence don't count, empty
 * sections and mismatched markers are invalid), returning the head from the marker plus the whole body; undefined
 * when anything fails. text is still the original body (fences not stripped) and unclamped; the caller clamps it
 * with clampHandoff before splicing it into a prompt.
 */
export function parseHandoff(body: string): { head: string; text: string } | undefined {
  const heads = [...body.matchAll(HANDOFF_RE)].map((m) => m[1]);
  if (heads.length === 0 || new Set(heads).size !== 1) return undefined;
  const lines = outsideFences(body).split("\n");
  if (!SECTIONS.every((re) => lines.some((line) => re.test(line)))) return undefined;
  // 每个节标题（含重复出现的）到下一个节标题（或结尾）之间的行要有非空白内容，只有标题的空节无效。
  // Every section heading (duplicates included) must have non-whitespace lines before the next heading (or the end);
  // a section that is only its heading is invalid.
  const bounds: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (SECTIONS.some((re) => re.test(lines[i]))) bounds.push(i);
  }
  for (let b = 0; b < bounds.length; b++) {
    const end = b + 1 < bounds.length ? bounds[b + 1] : lines.length;
    if (!/\S/.test(lines.slice(bounds[b] + 1, end).join("\n"))) return undefined;
  }
  return { head: heads[0], text: body };
}

/**
 * 一组评论里最新的一条有效交接：从后往前（评论按时间升序传入）第一条 parseHandoff 认可的，末尾无效的跳过；
 * 一条都没有返回 undefined。
 * The latest valid handoff among a group of comments: the first one parseHandoff accepts scanning from the end
 * (comments arrive oldest first); trailing invalid ones are skipped. undefined when there is none.
 */
export function latestHandoff(bodies: readonly string[]): { head: string; text: string } | undefined {
  for (let i = bodies.length - 1; i >= 0; i--) {
    const h = parseHandoff(bodies[i]);
    if (h) return h;
  }
  return undefined;
}

/**
 * 交接正文拼进 prompt 前按码点截到 max（默认 4000，#770 决定 2）：`[...text]` 按码点展开，emoji 不被劈成
 * 半个；不超过 max 原样返回（不新建字符串），截断也不追加后缀——前后有没有截过由调用方看长度。
 * Clamp a handoff body to max code points (4000 by default, #770 decision 2) before splicing it into a prompt:
 * `[...text]` spreads by code point so an emoji is never cut in half; at or under max the input is returned as-is
 * (no fresh string), and truncation appends no suffix — whether a clamp happened is told by the length, not the text.
 */
export function clampHandoff(text: string, max = 4000): string {
  const cps = [...text];
  if (cps.length <= max) return text;
  return cps.slice(0, Math.max(0, max)).join("");
}
