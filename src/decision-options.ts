// 卡住选项的固定格式与解析（#1003，ADR 0020「选项写成固定格式」）：agent 卡住时在评论末尾的 `## 选项` 小节
// 按 `- A：标题 —— 一句说明` 逐行列出选项（prompts/prep.md 结果 3 / 4、prompts/implement.md 的「必须停下」），
// 控制台（#1004 接线）解析后显示成单选按钮；解析不出返回空数组，控制台据此退回文本框让人自己写。
// 评论正文是 agent 输出（不可信输入）：这里只返回数据、不执行任何东西；正文先截断、单行超长直接不合规、
// 匹配全靠逐字符扫描（正则只有锚定的标题一行），都是线性写法、防灾难性回溯。
// Fixed format and parsing for the options a stuck agent lists (#1003, ADR 0020 "options in a fixed format"): the
// agent lists them line by line as `- A：title —— note` under a `## 选项` section at the end of its comment
// (prompts/prep.md outcomes 3 / 4, the must-stop path of prompts/implement.md), the console (#1004 wiring) parses
// them into radio buttons, and an empty return (unparseable) makes it fall back to a textbox. Comment bodies are
// agent output (untrusted input): this module only returns data and executes nothing; the body is clipped first,
// an over-long line is malformed outright, and matching is per-character scanning (the only regex is the anchored
// heading line) — all linear, guarding against catastrophic backtracking.

import { messages, type Messages } from "./i18n.ts";

/** 一条选项：key 是字母 A–I；title / note 各截 200 字。 / One option: key is a letter A–I; title / note are clipped to 200 chars each. */
export type DecisionOption = { key: string; title: string; note: string };

/** 正文先截到的长度，再长的小节找不到就当没有。 / The body is clipped to this first; a section lost beyond it counts as absent. */
const BODY_MAX = 20000;
/** 标题、说明各截到的长度。 / Title and note are each clipped to this. */
const FIELD_MAX = 200;
/** 单行超过这个长度直接不合规（正常选项行最多 ~420 字，千字往上是垃圾或注入填充）。 / A line beyond this is malformed outright (a normal option line tops out around 420 chars; anything near a thousand is garbage or injection padding). */
const LINE_MAX = 1000;
/** 自由文本写进评论前截到的长度（写进评论的原文要截断；decide 路由校验用同一值，#1004）。 / Free text is clipped to this before it goes into a comment (verbatim text into comments must be clipped; the decide route validates against the same value, #1004). */
export const TEXT_MAX = 2000;
/** 选项字母写进评论前截到的长度，正常只有一位。 / The option letter is clipped to this before going into a comment; normally one char. */
const KEY_MAX = 40;
/** 选项小节标题：也认英文拼写（控制台找卡住评论也用它认这条小节，#1004）。 / The options section heading; the English spelling counts too (the console spots the section with it too, #1004). */
export const OPTIONS_HEADING = /^## (?:选项|Options)\s*$/;
/** 选项字母从 A 起最多到 I（最多 9 项；控制台 decide 校验 choice 也用它，#1004）。 / Option letters run A through I (at most 9 options; the console's decide checks choice against it too, #1004). */
export const KEYS = "ABCDEFGHI";
/** 标题与说明之间的分隔写法。 / Separator spellings between title and note. */
const SEPARATORS = ["——", "—", "--"] as const;

/**
 * 按 UTF-16 码元截断，末尾劈开代理对时退一位（不可信输入里可能有 emoji 等 4 字节字符）。
 * Clip by UTF-16 code units, backing off one when the cut would split a surrogate pair (untrusted input may carry emoji and other astral chars).
 */
export const clip = (s: string, max: number): string => {
  const cut = s.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
};

/**
 * 解析一行选项 `- A[：:] 标题 [——|—|--] 说明`，分隔符取从左往右第一个命中的写法；不合规返回 undefined。
 * 说明可缺；标题 / 说明各截 200 字。
 * Parse one option line `- A[：:] title [——|—|--] note`, taking the first separator spelling that matches scanning
 * left to right; undefined when malformed. The note may be absent; title / note are each clipped to 200 chars.
 */
const parseOptionLine = (line: string): DecisionOption | undefined => {
  if (line.length > LINE_MAX) return undefined;
  if (!line.startsWith("- ")) return undefined;
  if (!KEYS.includes(line[2] ?? "")) return undefined;
  if (line[3] !== "：" && line[3] !== ":") return undefined;
  const rest = line.slice(4).trim();
  for (let i = 0; i < rest.length; i++) {
    const sep = SEPARATORS.find((s) => rest.startsWith(s, i));
    if (sep === undefined) continue;
    const title = rest.slice(0, i).trim();
    if (title === "") return undefined;
    return { key: line[2], title: clip(title, FIELD_MAX), note: clip(rest.slice(i + sep.length).trim(), FIELD_MAX) };
  }
  if (rest === "") return undefined;
  return { key: line[2], title: clip(rest, FIELD_MAX), note: "" };
};

/**
 * 从一条评论正文里解析卡住时的选项（#1003）：找最后一个 `## 选项`（也认 `## Options`）标题，取到下一个 `#`
 * 开头的行或文末；小节标题后的空行和正文末尾的空行不算夹杂，选项行之间必须连续——任一行不合规（不是选项行、
 * 空行夹杂、字母不从 A 起或跳号 / 重复、超长行）就整体返回空数组，控制台据此退回文本框。解析不出不抛错、
 * 不返回部分结果：半截的选项列表当没有。
 * Parse the options a stuck agent listed from one comment body (#1003): find the last `## 选项` (or `## Options`)
 * heading, take lines up to the next `#` heading or the end of the body; blank lines right after the heading and at
 * the end of the body don't count as interspersed, and option lines must be contiguous — any malformed line (not an
 * option line, a blank line interspersed, letters not consecutive from A, or over-long) returns [] as a whole, the
 * console's cue to fall back to the textbox. Never throws and never returns a partial list: half an option list
 * counts as none.
 */
export const parseDecisionOptions = (body: string): DecisionOption[] => {
  const lines = clip(body, BODY_MAX).split("\n");
  // 从后往前找最后一个选项小节标题（标题行本身锚定、线性）。 / Find the last options heading scanning backwards (the heading line is anchored and linear).
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (OPTIONS_HEADING.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start === -1) return [];
  // 小节 = 标题之后到下一个 `#` 开头的行；先去掉末尾的空行（正文末尾的换行不算夹杂）。
  // The section = lines after the heading up to the next `#` line; strip trailing blanks first (a body's final
  // newline is not interspersing).
  const section: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("#")) break;
    section.push(lines[i]);
  }
  while (section.length > 0 && section[section.length - 1].trim() === "") section.pop();
  const options: DecisionOption[] = [];
  for (const line of section) {
    if (line.trim() === "") {
      // 选项行之间的空行算夹杂。 / A blank line between option lines is interspersing.
      if (options.length > 0) return [];
      continue;
    }
    const option = parseOptionLine(line);
    if (option === undefined) return [];
    if (option.key !== KEYS[options.length]) return [];
    options.push(option);
  }
  return options;
};

/**
 * 控制台人工决定评论的正文（ADR 0020）：选选项是 `决定：<字母>（经控制台）`，自己写的是
 * `决定：<文字>（经控制台）`。文案在 i18n（评论正文按项目语言）；写入的字母 / 文字裁空白并截断。
 * The console's decision comment body (ADR 0020): picking an option gives `Decision: <key> (via console)`, free
 * text gives `Decision: <text> (via console)`. Copy lives in i18n (comment bodies follow the project language);
 * the key / text are trimmed and clipped before use.
 */
export const decisionCommentBody = (
  choice: { key: string } | { text: string },
  M: Messages = messages(),
): string =>
  "text" in choice
    ? M.decideText(clip(choice.text.trim(), TEXT_MAX))
    : M.decideOption(clip(choice.key.trim(), KEY_MAX));
