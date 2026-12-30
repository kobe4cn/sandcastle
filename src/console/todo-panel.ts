// 控制台（sandpipe ui，ADR 0018）的待办面板：后台每 2 分钟（可注入）调一次 gather 复用 sandpipe todo 的
// gatherTodoInput / buildTodo（不另写查询），清单连同拉取时间缓存在进程里，state() 只读缓存——打开页面、
// 刷新 SSE 都不会触发额外的平台调用。标题与失败原因都按 sanitizeText → redact → clipText 清洗（先剥控制字符
// 再脱敏——秘密中间夹控制字符时按原值匹配认不出来——最后按码点截断，标题 200、原因 300，见 console/redact.ts）。
// gather 是同步的（execFileSync 四次列
// 议题加 PR 查询），只在定时器回调里跑，创建时不自动首拉（ui 在打印链接后用 setImmediate 触发，测试直接调
// refresh()）；抛错接住不外传——保留旧 items 和 fetchedAt，原因清洗后截 300 进 error，页面照常显示旧数据加
// 「拉取失败」。定时器 unref()：面板不挡进程自然退出。
// #1220：卡住行按注入的 stuck()（按议题号）合并分类标记 decide / error（含归类短标签与卡在的阶段），字段按
// 固定顺序清洗截 60；注入抛错或结果畸形一律降级成 mode: "error"，脏字段不进快照。#1304：decide 行另带
// question（needs-human 问题原文）、error 行另带 excerpt（停评论摘录），同一顺序清洗截 600；pr-open 行另带
// review.summary（评审摘要，清洗截 300，抛错或畸形只丢这个字段）。
// The console's (sandpipe ui, ADR 0018) to-do panel: once every 2 minutes (injectable) a background pass calls
// gather, reusing sandpipe todo's gatherTodoInput / buildTodo (no separate queries), caching the list with its
// fetch time in the process — state() only reads the cache, so opening the page or refreshing SSE never triggers an
// extra platform call. Titles and failure reasons both go through sanitizeText → redact → clipText (control
// characters go first — a secret with control characters inside never matches on the raw value — then code-point
// clipping; titles 200, reasons 300 — see console/redact.ts).
// gather is synchronous (execFileSync, four issue listings plus the PR query), so it only runs
// in the timer callback; construction never pulls (ui triggers the first pull with setImmediate after printing the
// link, tests call refresh() directly); a throw is caught, never rethrown — the old items and fetchedAt stay, the
// cleaned reason is capped at 300 into error, and the page shows the old data plus "fetch failed". The timer
// is unref()ed: the panel never keeps the process alive on its own.
// #1220: a stuck row merges its classification mark decide / error from the injected stuck() (per issue number),
// with the short category and the stuck stage; the fields are cleaned in the fixed order and clipped at 60; a
// throwing or malformed injection degrades to mode: "error" and dirty fields never reach the snapshot. #1304: a
// decide row also carries question (the needs-human question verbatim) and an error row excerpt (the stop comment's
// excerpt), cleaned in the same order and clipped at 600; a pr-open row also carries review.summary (the review
// summary, cleaned and clipped at 300 — a throwing or malformed injection drops just the field).
// The console's (sandpipe ui, ADR 0018) to-do panel: once every 2 minutes (injectable) a background pass calls
// gather, reusing sandpipe todo's gatherTodoInput / buildTodo (no separate queries), caching the list with its
// fetch time in the process — state() only reads the cache, so opening the page or refreshing SSE never triggers an
// extra platform call. Titles and failure reasons both go through sanitizeText → redact → clipText (control
// characters go first — a secret with control characters inside never matches on the raw value — then code-point
// clipping; titles 200, reasons 300 — see console/redact.ts).
// gather is synchronous (execFileSync, four issue listings plus the PR query), so it only runs
// in the timer callback; construction never pulls (ui triggers the first pull with setImmediate after printing the
// link, tests call refresh() directly); a throw is caught, never rethrown — the old items and fetchedAt stay, the
// cleaned reason is capped at 300 into error, and the page shows the old data plus "fetch failed". The timer
// is unref()ed: the panel never keeps the process alive on its own.
import { buildTodo, type StuckMark, type TodoItem } from "../todo.ts";
import { clipText, sanitizeText } from "./redact.ts";

/** 待办面板的缓存状态：清单、最后一次成功拉取的时刻（没拉过为 null）和上一次失败的原因（脱敏后）。 / The panel's cached state: the list, when the last successful pull happened (null before any) and the last failure's reason (redacted). */
export type TodoState = { items: TodoItem[]; fetchedAt: string | null; error?: string };

/** 默认拉取间隔（ADR 0018：每 2 分钟）。 / The default pull interval (ADR 0018: every 2 minutes). */
const EVERY_MS = 120_000;
/** error 截断上限：失败原因可能带命令输出，进页面前截断。 / The error cap: a failure reason may carry command output, truncated before it reaches the page. */
const ERROR_LIMIT = 300;
/** 标题截断上限（#1086）：和依赖面板一致，按码点截。 / The title cap (#1086): same as the deps panel, clipped by code point. */
const TITLE_LIMIT = 200;
/** 卡住分类字段（归类短标签、阶段名）截断上限（#1220），按码点截。 / The classification field cap (#1220) for the short category and the stage name, clipped by code point. */
const STUCK_TEXT_LIMIT = 60;
/** 卡住行的问题原文与摘录截断上限（#1304），按码点截；比分类字段宽，装得下一段评论原文。 / The question and excerpt cap (#1304) for stuck rows, clipped by code point; wider than the classification fields so a comment's verbatim text fits. */
const STUCK_QUESTION_LIMIT = 600;
/** 评审摘要截断上限（#1304），按码点截。 / The review summary cap (#1304), clipped by code point. */
const REVIEW_SUMMARY_LIMIT = 300;

/**
 * 合并卡住行的分类标记（#1220）：注入抛错或结果畸形（mode 不是精确的 "decide"、category / stage 不是非空字符串）
 * 一律降级成 { mode: "error" }——宁可不分类，也不能让脏数据进页面；category / stage 按固定顺序清洗截 60。
 * #1304：question / excerpt 同一顺序清洗、截 600，不是字符串或为空串时不带字段。
 * Merges a stuck row's classification mark (#1220): a throwing lookup or a malformed result (mode anything but the
 * exact "decide", category / stage not a non-empty string) degrades to { mode: "error" } — better unclassified than
 * dirty data on the page; category / stage are cleaned in the fixed order and clipped at 60. #1304: question /
 * excerpt are cleaned in the same order and clipped at 600, a non-string or empty value leaving the field out.
 */
const stuckMark = (issue: string, lookup: ((issue: string) => StuckMark) | undefined, redact: (s: string) => string): StuckMark | undefined => {
  if (lookup === undefined) return undefined;
  let raw: StuckMark;
  try {
    raw = lookup(issue);
  } catch {
    return { mode: "error" };
  }
  const mark: StuckMark = { mode: raw?.mode === "decide" ? "decide" : "error" };
  if (typeof raw?.category === "string" && raw.category !== "") mark.category = clipText(redact(sanitizeText(raw.category)), STUCK_TEXT_LIMIT);
  if (typeof raw?.stage === "string" && raw.stage !== "") mark.stage = clipText(redact(sanitizeText(raw.stage)), STUCK_TEXT_LIMIT);
  if (typeof raw?.question === "string" && raw.question !== "") mark.question = clipText(redact(sanitizeText(raw.question)), STUCK_QUESTION_LIMIT);
  if (typeof raw?.excerpt === "string" && raw.excerpt !== "") mark.excerpt = clipText(redact(sanitizeText(raw.excerpt)), STUCK_QUESTION_LIMIT);
  return mark;
};

/**
 * 合并 pr-open 行的评审摘要（#1304）：注入抛错或结果畸形（summary 不是非空字符串）只丢这个字段——清单照出，
 * 不带崩 refresh；summary 按固定顺序清洗截 300，洗完空串也不带。
 * Merges a pr-open row's review summary (#1304): a throwing lookup or a malformed result (summary not a non-empty
 * string) drops just this field — the list still renders, refresh never blows up; the summary is cleaned in the
 * fixed order and clipped at 300, an empty cleaned value also left out.
 */
const reviewMark = (issue: string, lookup: ((issue: string) => { summary: string } | undefined) | undefined, redact: (s: string) => string): { summary: string } | undefined => {
  if (lookup === undefined) return undefined;
  let raw: { summary: string } | undefined;
  try {
    raw = lookup(issue);
  } catch {
    return undefined;
  }
  if (typeof raw?.summary !== "string" || raw.summary === "") return undefined;
  const summary = clipText(redact(sanitizeText(raw.summary)), REVIEW_SUMMARY_LIMIT);
  return summary === "" ? undefined : { summary };
};

/**
 * 建待办面板：refresh() 拉一次（成功整体替换——标题 sanitizeText → redact → clipText 到 200——并清掉 error；
 * 失败保留旧数据、error 记清洗后的原因），state() 只读缓存，close() 清掉定时器。now / every 注入（测试）；
 * gather / redact 必给；stuck 可选（#1220：按议题号取卡住分类，server 接 latestStuck 与事件流）；review 可选
 * （#1304：按议题号取 pr-open 行的评审摘要，server 接 reviewed 标记解析）。构造函数不拉、不抛。
 * Builds the panel: refresh() pulls once (a success replaces wholesale — titles through sanitizeText → redact →
 * clipText at 200 — and clears the error; a failure keeps the old data and records the cleaned reason in error),
 * state() only reads the cache, close() clears the timer. now / every are injected (for tests); gather / redact are
 * required; stuck is optional (#1220: the stuck classification per issue number — the server wires latestStuck and
 * the event stream in); review is optional (#1304: the pr-open row's review summary per issue number — the server
 * wires the reviewed marker parsing in). The constructor neither pulls nor throws.
 */
export function todoPanel(o: {
  gather: (now: number) => Parameters<typeof buildTodo>[0];
  redact: (s: string) => string;
  now?: () => number;
  every?: number;
  stuck?: (issue: string) => StuckMark;
  review?: (issue: string) => { summary: string } | undefined;
}): { state(): TodoState; refresh(): void; close(): void } {
  const now = o.now ?? Date.now;
  let state: TodoState = { items: [], fetchedAt: null };
  const refresh = (): void => {
    const at = now();
    try {
      // 标题按固定顺序清洗：先剥控制字符再脱敏，最后按码点截断（#1086；先剥控制字符，秘密中间夹控制字符时
      // redact 才认得出来，#1089 评审）。 / Titles are cleaned in the fixed order: strip control characters first
      // so redact can match a secret with controls inside, then clip by code point (#1086, #1089 review).
      // 卡住行再合并分类标记（#1220）：只有数字议题号的卡住行查，别的行不带 stuck 字段。 / A stuck row then
      // merges its classification mark (#1220): only stuck rows with a numeric issue look it up, other rows carry
      // no stuck field.
      const items = buildTodo(o.gather(at)).map((i) => {
        const stuck = i.kind === "stuck" && /^\d{1,9}$/.test(i.issue) ? stuckMark(i.issue, o.stuck, o.redact) : undefined;
        // 评审摘要（#1304）：只有 pr-open 且纯数字议题号的行查，别的行不带 review 字段。 / The review summary
        // (#1304): only pr-open rows with a numeric issue look it up, other rows carry no review field.
        const review = i.kind === "prOpen" && /^\d{1,9}$/.test(i.issue) ? reviewMark(i.issue, o.review, o.redact) : undefined;
        return { ...i, title: clipText(o.redact(sanitizeText(i.title)), TITLE_LIMIT), ...(stuck === undefined ? {} : { stuck }), ...(review === undefined ? {} : { review }) };
      });
      state = { items, fetchedAt: new Date(at).toISOString() };
    } catch (e) {
      // 失败保留上一次的 items 和 fetchedAt（页面标「拉取失败，数据来自 <时间>」）；原因按 sanitizeText →
      // redact → clipText 清洗——截断放在最后，免得截断点上的秘密只剩认不出的半段。不往外抛：gather
      // 同步调 forge，抛错会带崩控制台进程。
      // A failure keeps the previous items and fetchedAt (the page flags "fetch failed, data from <time>"); the
      // reason goes through sanitizeText → redact → clipText — truncation last, so a secret straddling the cut
      // never survives as a half. Never rethrown: gather calls the forge synchronously, a rethrow would take the
      // console process down.
      const message = e instanceof Error ? e.message : String(e);
      state = { ...state, error: clipText(o.redact(sanitizeText(message)), ERROR_LIMIT) };
    }
  };
  const timer = setInterval(refresh, o.every ?? EVERY_MS);
  timer.unref();
  return { state: () => state, refresh, close: () => clearInterval(timer) };
}
