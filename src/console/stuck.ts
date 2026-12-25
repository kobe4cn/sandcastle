// 控制台人工决定（#1004，ADR 0020）读、写两条路由共用的纯函数：从可信作者（宿主机身份加 agent 身份）的评论里
// 找最新一条卡住评论——含 needs-human 标记、或有 `## 选项` 小节标题——给出弹窗要显示的原因（去掉标记行、按
// sanitizeText → redact → clipText 清洗、按码点截 4000 字）和 `parseDecisionOptions` 解析出的选项。GET（弹窗显示）
// 和 decide（choice 校验）共用同一份结果，保证弹窗显示的选项与提交时校验的完全一致。其他作者的评论哪怕带着标记
// 也不采信（ADR 0006：评论正文是 agent 输出、不可信，标记只认宿主机 / agent 身份写的）。找不到时返回空 reason
// 和空选项，控制台退回自由文本框。
// The console's manual decision (#1004, ADR 0020) pure functions shared by the read and write routes: among the
// trusted authors' comments (the host identity plus the agent identity) find the latest stuck comment — one carrying
// the needs-human marker, or with an `## 选项` section heading — and produce both the reason the popup shows (marker
// lines stripped, cleaned through sanitizeText → redact → clipText, capped at 4000 code points) and the options
// parsed by parseDecisionOptions. GET (popup display) and decide (choice validation) share one result, so the
// options the popup shows are exactly the options the submit validates against. Comments by any other author are
// never honoured even when they carry the marker (ADR 0006: comment bodies are agent output, untrusted; markers
// only count from the host / agent identities). Nothing found returns an empty reason and no options — the
// console falls back to the free-text box.
import { OPTIONS_HEADING, parseDecisionOptions, type DecisionOption } from "../decision-options.ts";
import { NEEDS_HUMAN_MARK } from "../guide.ts";
import { agentLoginVariants, bodiesBy, type ForgeComment } from "../forge.ts";
import { messages, type Language } from "../i18n.ts";
import { clipText, sanitizeText } from "./redact.ts";

/** 卡住原因截到的长度（清洗之后再按码点截）。 / The cap for the stuck reason (cleaned first, then clipped by code point). */
export const STUCK_REASON_MAX = 4000;

/**
 * 循环去掉全部 HTML 注释定界符（`<!--` 与 `-->`）直到一个不剩：一次 replace 拼得出残留（`<!<!---->--` 去一轮
 * 会拼出新的定界符），自由文本发出前必须去到不再含为止，用户粘贴的内容才带不上 `<!-- sandcastle:… -->` 这类
 * 机器标记。只去定界符、不动里面的文字。
 * Strips every HTML comment delimiter (`<!--` and `-->`) in a loop until none is left: a single replace can splice
 * new delimiters together (`<!<!---->--` grows fresh ones after one pass), so free text must be stripped until it no
 * longer contains any before it goes out — only that keeps pasted content from carrying machine markers like
 * `<!-- sandcastle:… -->`. Only the delimiters go; the text between them stays.
 */
export const stripCommentMarkers = (s: string): string => {
  let out = s;
  for (;;) {
    const next = out.replace("<!--", "").replace("-->", "");
    if (next === out) return out;
    out = next;
  }
};

/**
 * 卡住评论采信的作者（#1004）：宿主机身份原样，agent 身份经 agentLoginVariants 展开（配置不带 `[bot]` 时也认
 * `name[bot]`，同编排器）。GET /api/stuck 与 decide 的选项校验都走这里，两边认的作者一致。
 * The authors a stuck comment is honoured from (#1004): the host identity as is, the agent identity expanded by
 * agentLoginVariants (a configured login without `[bot]` also matches `name[bot]`, as in the orchestrator). Both
 * GET /api/stuck and decide's option check go through here, so they honour the same authors.
 */
export const stuckLogins = (viewer: string | undefined, agentLogin: string | undefined): string[] => [
  ...(viewer === undefined ? [] : [viewer]),
  ...agentLoginVariants(agentLogin),
];

/** 决定评论的前后缀（decideOption / decideText 中英两种文案，拿占位符劈开）。 / The decision comment's prefix and suffix (decideOption / decideText in both languages, split at a placeholder). */
const DECISION_AFFIXES: readonly (readonly [string, string])[] = (["zh", "en"] as Language[]).flatMap((lang) => {
  const M = messages(lang);
  return [M.decideOption("\u0000"), M.decideText("\u0000")].map((s) => {
    const [pre, suf] = s.split("\u0000");
    return [pre, suf] as const;
  });
});

/**
 * 一条评论正文是不是控制台发的人工决定（#1004 评审）：去空白后以 decideOption / decideText 的前缀开头、后缀结尾
 * （中英两种文案都认），中间至少有一个字符。
 * Whether a comment body is a console manual decision (#1004 review): once trimmed, it starts with the decideOption /
 * decideText prefix and ends with the suffix (either language), with at least one character between.
 */
export const isDecisionBody = (body: string): boolean => {
  const s = body.trim();
  return DECISION_AFFIXES.some(([pre, suf]) => s.length > pre.length + suf.length && s.startsWith(pre) && s.endsWith(suf));
};

/** latestStuck 的结果。 / latestStuck's result. */
export type StuckState = { reason: string; options: DecisionOption[]; found: boolean; decided: boolean };

/**
 * 找最新一条卡住评论（#1004）：bodiesBy 先按作者过滤（登录名不分大小写，undefined 忽略），从后往前取第一条
 * 含 needs-human 标记、或有 `## 选项` 小节标题行的正文；options 按原文解析（小节畸形就是空数组，弹窗据此退回
 * 文本框），reason 去掉整行只有标记的行后按 sanitizeText → redact → clipText 清洗（#1088：先剥控制字符与双向
 * 控制符、`\n` 保留，再脱敏，最后按码点截 4000）。找不到返回 { reason: "", options: [] }。
 * Finds the latest stuck comment (#1004): bodiesBy filters by author first (logins case-insensitive, undefined
 * ignored), then the scan walks backwards for the first body carrying the needs-human marker or an `## 选项` section
 * heading line; options parse from the original body (a malformed section is an empty array — the popup's cue to
 * fall back to the textbox), while the reason drops the marker-only lines and is cleaned through sanitizeText →
 * redact → clipText (#1088: control and bidi characters stripped first with \n kept, redact second, then a
 * code-point cap at 4000). Nothing found returns { reason: "", options: [] }.
 * found 表示找到了卡住评论；decided 表示那条之后已有可信作者写的决定评论（isDecisionBody）——decide 据此回 409，
 * GET 原样带出，两边走同一条判断。 / found says a stuck comment exists; decided says a trusted author's decision
 * comment (isDecisionBody) follows it — decide answers 409 on it and GET passes it through, both on one check.
 */
export const latestStuck = (
  comments: readonly ForgeComment[],
  logins: readonly (string | undefined)[],
  redact: (s: string) => string,
): StuckState => {
  const bodies = bodiesBy(comments, logins);
  for (let i = bodies.length - 1; i >= 0; i--) {
    const body = bodies[i];
    const stuck =
      body.includes(NEEDS_HUMAN_MARK) || body.split("\n").some((line) => OPTIONS_HEADING.test(line));
    if (!stuck) continue;
    // 标记行整行去掉（prompts 固定标记独占第一行）；正文是 agent 输出，按 sanitizeText → redact → clipText
    // 清洗（#1088）——先剥控制字符与双向控制符（\n 保留，秘密中间夹着时按原值匹配认不出来），再脱敏，最后
    // 按码点截断，免得截断点上的秘密只剩认不出的半段（照 todo-panel 的顺序）。 / Marker-only lines go whole
    // (the prompts pin the marker as the first line on its own); the body is agent output, cleaned through
    // sanitizeText → redact → clipText (#1088) — control and bidi characters go first (\n kept; a secret with
    // any inside never matches on the raw value), redact second, and the code-point cut last, so a secret
    // straddling it never survives as a half (the todo-panel order).
    const reason = clipText(redact(sanitizeText(body.split("\n").filter((line) => line.trim() !== NEEDS_HUMAN_MARK).join("\n").trim())), STUCK_REASON_MAX);
    const decided = bodies.slice(i + 1).some(isDecisionBody);
    return { reason, options: parseDecisionOptions(body), found: true, decided };
  }
  return { reason: "", options: [], found: false, decided: false };
};
