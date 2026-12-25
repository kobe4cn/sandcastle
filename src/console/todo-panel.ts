// 控制台（sandpipe ui，ADR 0018）的待办面板：后台每 2 分钟（可注入）调一次 gather 复用 sandpipe todo 的
// gatherTodoInput / buildTodo（不另写查询），清单连同拉取时间缓存在进程里，state() 只读缓存——打开页面、
// 刷新 SSE 都不会触发额外的平台调用。标题与失败原因都按 sanitizeText → redact → clipText 清洗（先剥控制字符
// 再脱敏——秘密中间夹控制字符时按原值匹配认不出来——最后按码点截断，标题 200、原因 300，见 console/redact.ts）。
// gather 是同步的（execFileSync 四次列
// 议题加 PR 查询），只在定时器回调里跑，创建时不自动首拉（ui 在打印链接后用 setImmediate 触发，测试直接调
// refresh()）；抛错接住不外传——保留旧 items 和 fetchedAt，原因清洗后截 300 进 error，页面照常显示旧数据加
// 「拉取失败」。定时器 unref()：面板不挡进程自然退出。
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
import { buildTodo, type TodoItem } from "../todo.ts";
import { clipText, sanitizeText } from "./redact.ts";

/** 待办面板的缓存状态：清单、最后一次成功拉取的时刻（没拉过为 null）和上一次失败的原因（脱敏后）。 / The panel's cached state: the list, when the last successful pull happened (null before any) and the last failure's reason (redacted). */
export type TodoState = { items: TodoItem[]; fetchedAt: string | null; error?: string };

/** 默认拉取间隔（ADR 0018：每 2 分钟）。 / The default pull interval (ADR 0018: every 2 minutes). */
const EVERY_MS = 120_000;
/** error 截断上限：失败原因可能带命令输出，进页面前截断。 / The error cap: a failure reason may carry command output, truncated before it reaches the page. */
const ERROR_LIMIT = 300;
/** 标题截断上限（#1086）：和依赖面板一致，按码点截。 / The title cap (#1086): same as the deps panel, clipped by code point. */
const TITLE_LIMIT = 200;

/**
 * 建待办面板：refresh() 拉一次（成功整体替换——标题 sanitizeText → redact → clipText 到 200——并清掉 error；
 * 失败保留旧数据、error 记清洗后的原因），state() 只读缓存，close() 清掉定时器。now / every 注入（测试）；
 * gather / redact 必给。构造函数不拉、不抛。
 * Builds the panel: refresh() pulls once (a success replaces wholesale — titles through sanitizeText → redact →
 * clipText at 200 — and clears the error; a failure keeps the old data and records the cleaned reason in error),
 * state() only reads the cache, close() clears the timer. now / every are injected (for tests); gather / redact are
 * required. The constructor neither pulls nor throws.
 */
export function todoPanel(o: {
  gather: (now: number) => Parameters<typeof buildTodo>[0];
  redact: (s: string) => string;
  now?: () => number;
  every?: number;
}): { state(): TodoState; refresh(): void; close(): void } {
  const now = o.now ?? Date.now;
  let state: TodoState = { items: [], fetchedAt: null };
  const refresh = (): void => {
    const at = now();
    try {
      // 标题按固定顺序清洗：先剥控制字符再脱敏，最后按码点截断（#1086；先剥控制字符，秘密中间夹控制字符时
      // redact 才认得出来，#1089 评审）。 / Titles are cleaned in the fixed order: strip control characters first
      // so redact can match a secret with controls inside, then clip by code point (#1086, #1089 review).
      const items = buildTodo(o.gather(at)).map((i) => ({ ...i, title: clipText(o.redact(sanitizeText(i.title)), TITLE_LIMIT) }));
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
