// 控制台人工决定（#1004，ADR 0020）与卡住分类（#1220）读、写两条路由共用的纯函数：从可信作者（宿主机身份加
// agent 身份）的评论里找最新一条卡住评论——含 needs-human 标记、或有 `## 选项` 小节标题——给出弹窗要显示的
// 原因（去掉标记行、按 sanitizeText → redact → clipText 清洗、按码点截 4000 字）和 `parseDecisionOptions`
// 解析出的选项。GET（弹窗显示）和 decide（choice 校验）共用同一份结果，保证弹窗显示的选项与提交时校验的
// 完全一致。其他作者的评论哪怕带着标记也不采信（ADR 0006：评论正文是 agent 输出、不可信，标记只认宿主机 /
// agent 身份写的）。找不到时返回空 reason 和空选项，控制台退回自由文本框。
// #1220 把卡住分成两种：可信的 needs-human 问题未决定、之后没有出错停下的评论 → decide（做决定）；其余（沙箱
// / 门槛 / 落地出错这类宿主机「Sandcastle 停下了：…」评论）→ error（打开议题），mode/category/excerpt 取自
// 最新一条停下评论（stopCategory 只认中英两种停下文案的前缀，认不出归类是空串；要人拍板的托管停下评论不算
// 「之后又停」）。
// The console's manual decision (#1004, ADR 0020) and stuck classification (#1220) pure functions shared by the
// read and write routes: among the trusted authors' comments (the host identity plus the agent identity) find the
// latest stuck comment — one carrying the needs-human marker, or with an `## 选项` section heading — and produce
// both the reason the popup shows (marker lines stripped, cleaned through sanitizeText → redact → clipText, capped
// at 4000 code points) and the options parsed by parseDecisionOptions. GET (popup display) and decide (choice
// validation) share one result, so the options the popup shows are exactly the options the submit validates
// against. Comments by any other author are never honoured even when they carry the marker (ADR 0006: comment
// bodies are agent output, untrusted; markers only count from the host / agent identities). Nothing found returns
// an empty reason and no options — the console falls back to the free-text box.
// #1220 splits stuck tickets in two: a trusted needs-human question that is undecided with no error stop comment
// after it → decide (do decide); everything else (sandbox / gate / landing errors — the host's "Sandcastle
// stopped: …" comments) → error (open the issue), with mode/category/excerpt taken from the latest stop comment
// (stopCategory honours only the stop-copy prefixes in either language; an unrecognized body gets an empty
// category, and the needs-a-decision companion stop does not count as a later stop).
import { OPTIONS_HEADING, parseDecisionOptions, type DecisionOption } from "../decision-options.ts";
import { NEEDS_HUMAN_MARK } from "../guide.ts";
import { agentLoginVariants, bodiesBy, type ForgeComment } from "../forge.ts";
import { messages, type Language } from "../i18n.ts";
import { clipText, sanitizeText } from "./redact.ts";
import { termLanguage } from "../term.ts";

/** 卡住原因截到的长度（清洗之后再按码点截）。 / The cap for the stuck reason (cleaned first, then clipped by code point). */
export const STUCK_REASON_MAX = 4000;

/** 出错停下时弹窗兜底摘录截到的长度（清洗之后再按码点截）。 / The cap for the stop-comment excerpt the popup falls back to when stuck on an error (cleaned first, then clipped by code point). */
export const STUCK_EXCERPT_MAX = 600;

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

// —— 卡住分类（#1220）—— / —— The stuck classification (#1220) —— /

/** 宿主机停下评论的前缀（中英两种 M.stuck 文案，拿占位符劈开；markStuck 的评论都以它开头）。 / The host stop comment's prefixes (M.stuck in both languages, split at a placeholder; markStuck's comments all start with one). */
const STOP_PREFIXES: readonly string[] = (["zh", "en"] as Language[])
  .flatMap((lang) => messages(lang).stuck("\u0000").split("\u0000")[0])
  .filter((pre) => pre !== "");

/** 去掉开头的中英停下前缀并收尾空白；没有前缀就原样（收尾空白后）返回。 / Drops a leading stop prefix in either language and trims; without one the body comes back as is (trimmed). */
const stripStuckPrefix = (body: string): string => {
  const s = body.trim();
  for (const pre of STOP_PREFIXES) {
    if (s.startsWith(pre)) return s.slice(pre.length).trim();
  }
  return s;
};

/** 出错停下的归类：短标签的 i18n 键。 / The stop-on-error categories: i18n keys of the short labels. */
type StopKey = "sandbox" | "podman" | "gate" | "land" | "decision" | "service" | "unreachable" | "auth" | "idle" | "budget" | "blocker" | "incomplete" | "noChange";

/**
 * 归类前缀表（#1220）：每种停下文案取占位符前的固定开头当识别前缀，中英都收（认哪种语言写的评论都行）。
 * landError 的模板自己带了停下前缀，先剥掉再当前缀；以占位符开头的模板（sandboxGone、runTimeout、resourceLimit、
 * reprep 这些）没有固定开头，前缀是空串，跳过——认不出就归类为空串，页面显示兜底的「出错停下」。
 * The category prefix table (#1220): each stop template's fixed opening before the placeholder becomes its
 * recognition prefix, collected in both languages (a comment in either language classifies). The landError
 * template bakes the stop prefix in itself — strip it before use; templates that start at a placeholder
 * (sandboxGone, runTimeout, resourceLimit, reprep and friends) have no fixed opening, yield an empty prefix and
 * are skipped — an unrecognized body gets an empty category and the page shows the "stopped on error" fallback.
 */
const CATEGORY_PREFIXES: readonly { key: StopKey; pre: string }[] = (["zh", "en"] as Language[]).flatMap((lang) => {
  const M = messages(lang);
  const pre = (s: string): string => stripStuckPrefix(s.split("\u0000")[0]);
  return (
    [
      ["sandbox", M.sandboxError("\u0000")],
      ["podman", M.podmanDown("\u0000")],
      ["gate", M.gateEnvDown("\u0000", "\u0000")],
      ["land", M.landError("\u0000", "\u0000", "\u0000")],
      ["decision", M.needsDecision("\u0000", "\u0000", "\u0000")],
      ["service", M.serviceDown("\u0000", "\u0000")],
      ["unreachable", M.serviceUnreachable("\u0000")],
      ["auth", M.authExhausted("\u0000", "\u0000")],
      ["idle", M.agentIdleTimeout(0, "\u0000")],
      ["budget", M.ticketBudget("\u0000", "\u0000", "\u0000")],
      ["blocker", M.missingBlocker("\u0000", "\u0000")],
      ["blocker", M.blockerOnOtherBranch("\u0000", "\u0000", "\u0000", "\u0000")],
      ["incomplete", M.reprepFailed(0, "\u0000")],
      ["incomplete", M.externalIncomplete("\u0000", 0, "\u0000", "\u0000")],
      ["noChange", M.noChange("\u0000", "\u0000", "\u0000")],
    ] as const
  )
    .map(([key, t]) => ({ key, pre: pre(t) }))
    .filter((e) => e.pre !== "");
});

/** 归类短标签按语言取（页面语言与服务器术语语言一致，见 console.md §1）。 / The short category labels, in a language (the page language matches the server's term language, see console.md §1). */
const categoryLabelAll = (lang: Language): Record<StopKey, string> => {
  const M = messages(lang);
  return {
    sandbox: M.stuckCategorySandbox,
    podman: M.stuckCategoryPodman,
    gate: M.stuckCategoryGate,
    land: M.stuckCategoryLand,
    decision: M.stuckCategoryDecision,
    service: M.stuckCategoryService,
    unreachable: M.stuckCategoryUnreachable,
    auth: M.stuckCategoryAuth,
    idle: M.stuckCategoryIdle,
    budget: M.stuckCategoryBudget,
    blocker: M.stuckCategoryBlocker,
    incomplete: M.stuckCategoryIncomplete,
    noChange: M.stuckCategoryNoChange,
  };
};
const categoryLabel = (key: StopKey): string => categoryLabelAll(termLanguage())[key];

/**
 * 归类短标签排成一列（#1377）：顺序固定，中英两列同序——停评论按控制器的语言写、归类标签按控制台页面的语言
 * 翻译，两边语言不同时页面拿这两列把标签换回另一种写法（卡住卡的摘录按它剥前缀）。
 * The category labels as one column (#1377): a fixed order, the zh and en columns sharing it — a stop comment
 * is written in the controller's language while the label is translated into the console page's, and when the
 * two differ the page uses these columns to swap a label back to its other spelling (a stuck card's excerpt
 * strips its prefix by it).
 */
export const stuckCategoryLabels = (lang: Language): string[] => Object.values(categoryLabelAll(lang));

/**
 * 一条评论正文按开头归出的出错短标签（#1220）：剥掉停下前缀后与归类前缀表比对，认不出返回空串。收件箱行的
 * 「卡住 #n（沙箱出错）」、弹窗的归类都走这里。
 * The stop-on-error short label a comment body classifies to by its opening (#1220): the stop prefix is stripped,
 * then the body matches the category prefix table; unrecognized bodies return "". The inbox row's
 * "stuck #n (sandbox error)" and the popup's category both go through here.
 */
export const stopCategory = (body: string): string => {
  const s = stripStuckPrefix(body);
  for (const e of CATEGORY_PREFIXES) {
    if (s.startsWith(e.pre)) return categoryLabel(e.key);
  }
  return "";
};

/** 是不是宿主机的停下评论：带中英停下前缀，或归类前缀表里有匹配（landError 这类模板自带前缀的走后者）。 / Whether a body is a host stop comment: it carries a stop prefix in either language, or matches the category table (templates that bake the prefix in, like landError, match the latter). */
const isStopBody = (body: string): boolean => {
  const s = stripStuckPrefix(body);
  return s !== body.trim() || CATEGORY_PREFIXES.some((e) => s.startsWith(e.pre));
};

/** 是不是「要人拍板」的托管停下评论（needsDecision 文案，中英都认）——它跟在问题后面不算「之后又停」。 / Whether a body is the needs-a-decision companion stop (the needsDecision copy, either language) — following a question it does not count as a later stop. */
const isDecisionStop = (body: string): boolean => {
  const s = stripStuckPrefix(body);
  return CATEGORY_PREFIXES.some((e) => e.key === "decision" && s.startsWith(e.pre));
};

/** latestStuck 的结果。 / latestStuck's result. */
export type StuckState = {
  reason: string;
  options: DecisionOption[];
  found: boolean;
  decided: boolean;
  /** #1220：decide=弹窗拿问题当原因（做决定）；error=出错停下，行主按钮改「打开议题」。 / #1220: decide=the popup's reason is the question (do decide); error=stopped on an error, the row's primary button becomes "open the issue". */
  mode: "decide" | "error";
  /** 最新一条停下评论的归类短标签，认不出是空串。 / The latest stop comment's short category label, empty when unrecognized. */
  category: string;
  /** 停下评论的摘录（剥掉停下前缀、清洗、截 600 码点），弹窗原因的兜底。 / The stop comment's excerpt (stop prefix stripped, cleaned, capped at 600 code points) — the popup reason's fallback. */
  excerpt: string;
};

/**
 * 弹窗「卡在：<阶段>」取的阶段（#1224，不再取最新一条事件；#1226 三档都限本次交付）：按优先级——①needs-human
 * 对应的事件：限本次交付（同第②档的口径，见下「本次交付」）、`notify === "stuck"` 且 reason 或 evidence 任一经
 * isDecisionStop 认出是 needsDecision 停下（markStuck 不传
 * ctx.reason，真实事件 reason 是分类器短原因、停评文本在 evidence，两个字段都要看）；这条
 * 事件的 phase 由 markStuck 默认值写成 land，而 needsDecision 只在 implement 收尾触发，land 读作 implement；
 * ②「本次交付」里最近一条 `notify === "stuck"` 的事件的 phase；③最近一条 phase 不是 land 的事件；④都没有返回
 * undefined（页面只写「已等 <时长>」）。「本次交付」= 该议题最后一条带 delivery 的事件的 delivery 值 D，候选只留
 * delivery 等于 D 或没写 delivery 的事件（没写 delivery 说明交付状态当时读不到，认不出属于别的交付，不当成另一
 * 次交付排除——演示 953 的 stuck 事件就是这么写的）；该议题一条带 delivery 的都没有时 D 不存在、用它的全部事件。
 * 数组按写入顺序（不是按 at）从后往前扫，事件行是不可信输入：字段一律先校验类型。别的议题的事件跳过，phase
 * 缺失 / 非字符串 / 空串的事件跳过。
 * The stage for the popup's "stuck at <phase>" (#1224; no longer the latest event; #1226 scopes all three tiers to
 * the current delivery): by priority — ① the
 * needs-human event: within this delivery (same rule as tier ②, see "this delivery" below), `notify === "stuck"`, and either the reason or the evidence recognized by
 * isDecisionStop as a needsDecision stop (markStuck passes no ctx.reason, so a real event's reason is the
 * classifier's short reason and the stop text sits in evidence — both fields are checked); that event's phase is written as land by markStuck's
 * default while needsDecision only fires at implement's end, so land reads as implement; ② the latest
 * `notify === "stuck"` event's phase within "this delivery"; ③ the latest event whose phase isn't land; ④ none of
 * them returns undefined (the page writes only "waited <duration>"). "This delivery" = the delivery value D of the
 * ticket's last event carrying one; candidates keep only delivery === D or events with no delivery at all (no
 * delivery means the delivery state was unreadable at the time — the event can't be pinned to another delivery, so
 * it is not dropped as one — the demo's 953 stuck event is written exactly like that); when the ticket has no
 * delivery-bearing event there is no D and all its events count. The array scans backwards in write order (not by
 * at); event rows are untrusted input, so every field is type-checked first. Other tickets' events are skipped,
 * and an event with a missing, non-string or empty phase is skipped too.
 */
export const stuckPhase = (
  events: readonly { readonly issue?: unknown; readonly delivery?: unknown; readonly phase?: unknown; readonly reason?: unknown; readonly evidence?: unknown; readonly notify?: unknown; readonly [key: string]: unknown }[],
  issue: string,
): string | undefined => {
  /** 事件的 phase 校验成非空字符串，畸形给 undefined。 / The event's phase validated to a non-empty string, undefined when malformed. */
  const phaseOf = (e: { readonly phase?: unknown }): string | undefined => (typeof e.phase === "string" && e.phase !== "" ? e.phase : undefined);
  // D：该议题最后一条（文件序最后）带 delivery 的事件的值。 / D: the value on the ticket's last (latest in file
  // order) event carrying a delivery.
  let delivery: string | undefined;
  for (const e of events) {
    if (e.issue === issue && typeof e.delivery === "string" && e.delivery !== "") delivery = e.delivery;
  }
  // 候选范围：delivery 等于 D，或压根没写 delivery（认不出别的交付）；没有 D 时全部事件都算。
  // / The candidate scope: delivery === D, or no delivery written at all (another delivery can't be pinned); with
  // no D every event of the ticket counts.
  const inScope = (e: { readonly issue?: unknown; readonly delivery?: unknown }): boolean =>
    e.issue === issue && (delivery === undefined || typeof e.delivery !== "string" || e.delivery === "" || e.delivery === delivery);
  // ①：needs-human 对应的 needsDecision 停下事件。 / ①: the needs-human event, a needsDecision stop.
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (!inScope(e) || e.notify !== "stuck") continue;
    // reason 与 evidence 任一认出即算：markStuck 不传 ctx.reason，真实事件的 reason 是分类器短原因（总是字符串），
    // 停评文本在 evidence。 / Either field matching counts: markStuck passes no ctx.reason, so a real event's reason
    // is the classifier's short reason (always a string) and the stop text sits in evidence.
    const decision = (typeof e.reason === "string" && isDecisionStop(e.reason)) || (typeof e.evidence === "string" && isDecisionStop(e.evidence));
    if (!decision) continue;
    const p = phaseOf(e);
    if (p === undefined) continue;
    return p === "land" ? "implement" : p;
  }
  // ②：本次交付里最近一条 stuck 事件。 / ②: the latest stuck event within this delivery.
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (!inScope(e) || e.notify !== "stuck") continue;
    const p = phaseOf(e);
    if (p !== undefined) return p;
  }
  // ③：最近一条非 land 的失败事件（events.jsonl 每一行都是失败事件）。 / ③: the latest non-land failure event
  // (every line in events.jsonl is a failure event).
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (!inScope(e)) continue;
    const p = phaseOf(e);
    if (p !== undefined && p !== "land") return p;
  }
  return undefined;
};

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
 * GET 原样带出，两边走同一条判断。
 * found says a stuck comment exists; decided says a trusted author's decision comment (isDecisionBody) follows it —
 * decide answers 409 on it and GET passes it through, both on one check.
 * 分类（#1220）：mode/category/excerpt 一律取自最新一条可信作者的「停下」评论——找不到问题（found=false）或
 * 已决定、或问题之后宿主机又发了出错停下（要人拍板的托管评论不算，它跟问题是一对），mode 都是 error；
 * excerpt 剥掉停下前缀后按 sanitizeText → redact → clipText 清洗截 600，弹窗原因的兜底。
 * The classification (#1220): mode/category/excerpt always come from the latest trusted "stop" comment — no
 * question found (found=false), already decided, or a host error stop after the question (the needs-a-decision
 * companion doesn't count; it travels with the question) all give mode=error; the excerpt is cleaned through
 * sanitizeText → redact → clipText at 600 after the stop prefix is stripped — the popup reason's fallback.
 */
export const latestStuck = (
  comments: readonly ForgeComment[],
  logins: readonly (string | undefined)[],
  redact: (s: string) => string,
): StuckState => {
  const bodies = bodiesBy(comments, logins);
  // 最后一条宿主机 / agent 身份的停下评论：markStuck 与 landError 的直接评论都以停下文案开头。 / The latest
  // host / agent stop comment: markStuck's and landError's direct comments all open with the stop copy.
  let stopIdx = -1;
  for (let i = bodies.length - 1; i >= 0; i--) {
    if (isStopBody(bodies[i])) {
      stopIdx = i;
      break;
    }
  }
  const category = stopIdx === -1 ? "" : stopCategory(bodies[stopIdx]);
  // 弹窗原因的兜底摘录：同样按固定顺序清洗（#1088），剥掉「Sandcastle 停下了：」前缀再截 600。 / The popup
  // reason's fallback excerpt: cleaned in the same fixed order (#1088), the "Sandcastle stopped:" prefix stripped,
  // then capped at 600.
  const excerpt = stopIdx === -1 ? "" : clipText(redact(sanitizeText(stripStuckPrefix(bodies[stopIdx]))), STUCK_EXCERPT_MAX);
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
    // 问题之后宿主机又发了出错停下的评论，这次提问就算作废——要人拍板的托管评论不算（它跟问题是一对，弹窗
    // 仍拿问题当原因）；已决定的也不再回到做决定。 / A host error stop after the question voids it — the
    // needs-a-decision companion doesn't count (it travels with the question, and the popup still shows it);
    // a decided question never goes back to decide either.
    const stale = bodies.slice(i + 1).some((b) => isStopBody(b) && !isDecisionStop(b));
    return {
      reason,
      options: parseDecisionOptions(body),
      found: true,
      decided,
      mode: decided || stale ? "error" : "decide",
      category,
      excerpt,
    };
  }
  return { reason: "", options: [], found: false, decided: false, mode: "error", category, excerpt };
};
