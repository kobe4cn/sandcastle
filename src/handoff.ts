// 交接（#770、#777，GLOSSARY「交接」）：一次实现会话做不完时，在 issue 上留固定四节的结构化交接评论，
// 隐藏标记带发评论时分支 HEAD 的完整 sha（agent 先提交再取，编排器注入前核对 HEAD，见 #770 决定 1、6）。
// 本模块只定格式与解析纯函数，不改编排（注入在 #770 的其他子票）。有效 = 标记 + 四节标题都齐全，缺任何一样
// 返回 undefined（fail-closed，下一个会话退回老办法自己读）。标记不加 ^ 锚：第一行是模型档案行，标记在其后；
// head 只认 40 位小写十六进制（大写、短 sha、非十六进制都不算）；四节标题按整行匹配，正文里引用的「### 坑」不算。
// 只把可信作者的评论正文交进来（ADR 0006）。
// Handoff (#770, #777, GLOSSARY "交接"): when one implement session can't finish, it leaves a structured four-section
// handoff comment on the issue, whose hidden marker carries the full sha of the branch HEAD at posting time (the agent
// commits first, then reads it; the pipeline checks the HEAD before injecting, see #770 decisions 1 and 6).
// This module only fixes the format and parsing pure functions, not the orchestration (injection lives in other children
// of #770). Valid = the marker plus all four section headings; missing any of them returns undefined (fail-closed, and the
// next session falls back to reading things itself). The marker carries no ^ anchor: the profile line is the first line and
// the marker sits after it; head accepts exactly 40 lowercase hex chars (uppercase, short shas and non-hex never count);
// section headings match whole lines, so a "### 坑" quoted inside the body doesn't count.
// Pass only trusted authors' bodies (ADR 0006).

// 照 claim.ts 的 CLAIM_RE 写法（不加 ^ 锚、允许标记两侧留白）；四节标题用 m 标志按整行匹配。
// Follows claim.ts's CLAIM_RE style (no ^ anchor, whitespace tolerated around the marker); section headings match whole lines with the m flag.
const HANDOFF_RE = /<!--\s*sandcastle:handoff\s+head=([0-9a-f]{40})\s*-->/;
const SECTIONS = [/^### 已改\s*$/m, /^### 验收标准\s*$/m, /^### 下一步\s*$/m, /^### 坑\s*$/m] as const;

/**
 * 解析一条交接评论：标记（head = 40 位小写十六进制）和四个节标题都齐全才算有效，返回标记里的 head 和整条正文；
 * 缺任何一样返回 undefined。text 不截断，拼进 prompt 前由调用方用 clampHandoff 截。
 * Parse one handoff comment: valid only when the marker (head = 40 lowercase hex chars) and all four section headings
 * are present, returning the head from the marker plus the whole body; undefined when anything is missing.
 * text comes unclamped; the caller clamps it with clampHandoff before splicing it into a prompt.
 */
export function parseHandoff(body: string): { head: string; text: string } | undefined {
  const m = HANDOFF_RE.exec(body);
  if (!m || !SECTIONS.every((re) => re.test(body))) return undefined;
  return { head: m[1], text: body };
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
