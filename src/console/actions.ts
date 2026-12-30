// 控制台写操作（控制台 4，#685，ADR 0018）：取消 / 重试 / 恢复 / 清除限额四个接口（#1004 起加人工决定
// /api/decide/:issue，#1057 起再加暂停 / 恢复议题 /api/issue-pause|issue-unpause/:issue，#1058 起再加设置页保存
// /api/scope 与它的读路由数据源 settingsSnapshot，#1059 起再加放行受保护 PR /api/allow-protected/:pr，#1326 起
// 再加一句话派活 /api/dispatch（草稿与范围追加的判定在 console/dispatch.ts，#1325，这里只接线）），判定和
// 请求文件与 CLI 共用（ops.ts 的 requestCancel / requestRetryResume、limits-cmd.ts 的 clearLimitsResult），请求
// 文件多带 source: "console"，控制进程只看文件名消费、不受影响。写操作三道门（验收标准 2）：cookie 在 server.ts
// 已过、这里查 Origin 等于自身地址、一次性 nonce（x-sandpipe-nonce 头，用过即作废、5 分钟过期）；任一不满足回
// 403 且不写任何文件、也不碰 forge——decide 的评论、allow-protected 的标签与评论都以宿主机身份发出、会被当成
// 可信作者的决定。每次操作（含被拒的）往 .sandcastle/logs/console-actions.jsonl 追加一行，target / message 过
// 脱敏、截 200 字。
// The console's write actions (console 4, #685, ADR 0018): the four endpoints for cancel / retry / resume / limits
// clear (plus the manual decision /api/decide/:issue since #1004, pause / resume issue
// /api/issue-pause|issue-unpause/:issue since #1057, the settings-page save /api/scope with its read-route data
// source settingsSnapshot since #1058, and allowing a protected PR /api/allow-protected/:pr since #1059) share the
// CLI's decisions and request files (requestCancel / requestRetryResume in ops.ts, clearLimitsResult in
// limits-cmd.ts), with source: "console" added to the files — the control process consumes by file name only, so it
// is unaffected. Three gates for a write (acceptance 2): the cookie already checked in server.ts, then the Origin
// here must equal the console's own address, then a one-time nonce (the x-sandpipe-nonce header, dead after one use,
// expiring in 5 minutes); any failure answers 403 and writes nothing, nor touches the forge — decide's comment and
// allow-protected's label and comment all go out under the host identity and would count as a trusted author's
// decision. Every action (rejected ones included) appends a line to
// .sandcastle/logs/console-actions.jsonl, the target and message redacted and capped at 200 chars.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { safeDelivery } from "../artifacts.ts";
import { decisionCommentBody, KEYS, TEXT_MAX } from "../decision-options.ts";
import type { Forge, IssueState } from "../forge.ts";
import { errorLine, onlyTicketNumbers } from "../lifecycle.ts";
import { adoptCandidate, deleteRule, rejectCandidate, type LessonWriteResult } from "../lessons.ts";
import { messages } from "../i18n.ts";
import { parseOnly, renderOnly, resolveOnlyRoots, writeOnlyAtomic } from "../only-scope.ts";
import { clearLimitsResult } from "../limits-cmd.ts";
import { requestCancel, requestRetryResume } from "../ops.ts";
import { configDir } from "../profile.ts";
import type { TodoState } from "./todo-panel.ts";
import { runningDeliveries } from "./run-panel.ts";
import { latestStuck, stripCommentMarkers, stuckLogins } from "./stuck.ts";
import { consoleRedactor, sanitizeText } from "./redact.ts";
import { appendScope, DISPATCH_MAX, draftIssue } from "./dispatch.ts";
import { allowedProtected } from "../protected-paths.ts";
import { isAgentLogin } from "../trust.ts";
import { t } from "../term.ts";
import { TIMEOUT_TEXT } from "../shell.ts";

/** 一次性 nonce 的有效期：发出来超过这么久就作废（用过即删与它无关）。 / The one-time nonce's time to live: issued longer ago than this, it is dead (one-time deletion is separate). */
export const NONCE_TTL_MS = 5 * 60_000;

/** 操作日志（JSONL，每行 {at, action, target, ok, message}；#1326 的 dispatch 行多带 text = 原文一句话）。 / The action log (JSONL, one {at, action, target, ok, message} per line; a #1326 dispatch line carries the extra text = the original sentence). */
export const ACTION_LOG_FILE = ".sandcastle/logs/console-actions.jsonl";

/** 写操作的名字（日志的 action 字段；limits-clear 是 /api/limits/clear[/:profile]，decide 是 /api/decide/:issue，#1004；issue-pause / issue-unpause 是 /api/issue-pause|issue-unpause/:issue，#1057——resume 这个词已被交付恢复占用，不能复用；scope 是 /api/scope，#1058；allow-protected 是 /api/allow-protected/:pr，#1059；dispatch 是 /api/dispatch，#1326；lesson-adopt / lesson-reject / lesson-delete 是 /api/lessons/<adopt|reject|delete>/:id，#1330）。 / A write action's name (the log's action field; limits-clear is /api/limits/clear[/:profile], decide is /api/decide/:issue, #1004; issue-pause / issue-unpause are /api/issue-pause|issue-unpause/:issue, #1057 — the bare word resume is taken by delivery resume and can't be reused; scope is /api/scope, #1058; allow-protected is /api/allow-protected/:pr, #1059; dispatch is /api/dispatch, #1326; lesson-adopt / lesson-reject / lesson-delete are /api/lessons/<adopt|reject|delete>/:id, #1330). */
export type ActionName = "cancel" | "retry" | "resume" | "limits-clear" | "decide" | "issue-pause" | "issue-unpause" | "scope" | "allow-protected" | "dispatch" | "lesson-adopt" | "lesson-reject" | "lesson-delete";

/** 控制台管理写操作的依赖（#1004 的 DecideDeps 推广成共用形式，#972 后续管理票复用）：forge 已经过
 * redactingForge，viewer 是启动时 forge.viewerLogin() 的结果——取不到身份时整组不交给 startConsole，路由回 503。
 * labels 比 decide 多带 picked（暂停 = 摘它、恢复 = 加回，取 project.labels.picked，默认 "Sandcastle"）、
 * allowProtected（#1059 放行受保护 PR = 给议题加它）与 readyForAgent（#1326 一句话派活建议题时打它）。
 * refresh 是待办面板的立即刷新，决定成功后才触发（暂停 /
 * 恢复、放行不触发：标签不改变待办的解析结果）。todo 是待办面板的只读缓存 getter（#1059 放行时经它把 PR 号
 * 映射回关联议题；ADR 0018 平台数据 2 分钟缓存，state() 只读缓存、不碰平台）——缺席时放行路由回 503。
 * The console's management-write deps (DecideDeps from #1004 generalized into a shared shape, reused by #972's later
 * management tickets): forge has been through redactingForge, viewer is forge.viewerLogin()'s result from startup —
 * when the identity can't be read, the whole group is never handed to startConsole and the routes answer 503.
 * labels carries picked beyond decide's two (pause removes it, resume adds it back; project.labels.picked, default
 * "Sandcastle"), allowProtected (#1059's allow-protected-PR grants add it to the issue) and readyForAgent (#1326's
 * dispatch labels the ticket it creates with it). refresh is the to-do
 * panel's immediate refresh, fired only after a successful decision (pause / resume and allow don't fire it: the
 * label doesn't change what the to-do parses). todo is the to-do panel's read-only cache getter (#1059's allow maps
 * a PR number back to its linked issue through it; ADR 0018's 2-minute platform-data cache, state() reads the cache
 * only and never touches the platform) — the allow route answers 503 without it.
 */
export type ManageDeps = {
  forge: Forge;
  labels: { stuck: string; readyForHuman: string; picked: string; allowProtected: string; readyForAgent: string };
  viewer: string;
  agentLogin?: string;
  refresh?: () => void;
  todo?: () => TodoState;
};

/** 截到 200 字（照 limit-wait.ts 等处的截法，不加省略号）。 / Cap at 200 chars (the slice used in limit-wait.ts and elsewhere, no ellipsis). */
const cut = (s: string): string => s.slice(0, 200);

/**
 * 一次性 nonce 表（#685）：issue 发一个（randomBytes 十六进制，记下发时刻），take 核销——用过即删（同一 nonce
 * 第二次必对不上），超过 5 分钟回 false；核销时顺手把其他过期项也清掉，表不会越积越大。now 可注入（测试验过期）。
 * The one-time nonce table (#685): issue mints one (randomBytes hex, recording the issue time), take redeems it —
 * deleted on use (the same nonce never matches twice) and false past 5 minutes; redeeming also sweeps other expired
 * entries so the table never grows unbounded. now is injectable (tests check expiry).
 */
export function createNonces(now: () => number = Date.now): { issue(): string; take(n: string): boolean } {
  const live = new Map<string, number>();
  return {
    issue(): string {
      const n = randomBytes(16).toString("hex");
      live.set(n, now());
      return n;
    },
    take(n: string): boolean {
      const issuedAt = live.get(n);
      if (issuedAt === undefined) return false;
      live.delete(n);
      const at = now();
      for (const [k, issued] of live) if (at - issued > NONCE_TTL_MS) live.delete(k);
      return at - issuedAt <= NONCE_TTL_MS;
    },
  };
}

/** createNonces 的返回类型（handleAction 的 deps 里带一张表）。 / createNonces' return type (handleAction's deps carry one table). */
export type Nonces = ReturnType<typeof createNonces>;

/**
 * /api 路由的解析（server.ts 和 handleAction 共用一份真相）：/api/nonce 是 GET 读；写操作各自认一条路径，
 * 交付 id / 档案名是路径的最后一段（原样字节，decode 在 handleAction 的参数校验里做）；limits/clear 不带档案是
 * 清全部（rawTarget undefined）；#1004 起另有 /api/stuck/:issue 读路由（弹窗取卡住原因与选项）和 /api/decide/:issue
 * 写路由（人工决定）；#1030 起另有 /api/timeline/:issue 读路由（议题详情的时间线，请求时现算）；#1031 起另有
 * /api/log/:issue 读路由（时间线色块展开的日志尾部，?file= 指定日志名）；#1033 起另有 /api/trends 读路由
 * （趋势聚合，请求时现算）；#1121 起另有 /api/infra 读路由（运行环境页的沙箱与服务，按需现算、服务端缓存 10 秒）；
 * #1125 起另有 /api/infra/ci 读路由（运行环境页的 CI 块，按需现算、服务端缓存 60 秒、?refresh=1 重拉）；
 * #1321 起另有 /api/factory 读路由（工厂总览聚合，请求时按登记文件逐项目现算）；#1326 起另有 /api/dispatch 写路由
 * （一句话派活，照 scope 不带 target，一句话在表单里）；#1341 起另有 /api/rules 读路由（看板规则卡：从项目配置
 * 推出的当前生效放行规则，每次请求都 fresh 重读配置）。
 * 认不出的路径回 null（server 回 404）。
 * The /api route parse (one source of truth shared by server.ts and handleAction): /api/nonce is a GET read; each
 * write action names one path whose last segment is the delivery id / profile name (raw bytes, decoded in
 * handleAction's parameter check); limits/clear without a profile clears everything (rawTarget undefined); #1004 adds
 * the /api/stuck/:issue read route (the popup's stuck reason and options) and the /api/decide/:issue write route (the
 * manual decision); #1030 adds the /api/timeline/:issue read route (the issue detail's timeline, computed fresh per
 * request); #1031 adds the /api/log/:issue read route (the log tail a timeline segment expands, ?file= names the log);
 * #1058 adds the /api/scope write route (the settings page's save, no target segment) and the /api/settings read
 * route (the settings page's data: open issues plus the current list); #1059 adds the /api/allow-protected/:pr write
 * route (allowing a protected PR, its number parsed like an issue number); #1033 adds the /api/trends read route
 * (the trends aggregation, computed fresh per request); #1121 adds the /api/infra read route (the infra page's
 * sandboxes and services, computed fresh on demand and cached server-side for 10 seconds); #1125 adds the
 * /api/infra/ci read route (the infra page's CI block, computed fresh on demand and cached server-side for 60
 * seconds, ?refresh=1 re-pulls); #1321 adds the /api/factory read route (the factory-overview aggregation,
 * computed fresh per request from the registry, one project at a time); #1326 adds the /api/dispatch write route
 * (one-line dispatch, target-less like scope — the sentence rides in the form); #1341 adds the /api/rules read
 * route (the board's rules card: the effective merge rules derived from the project config, re-read fresh on
 * every request).
 * An unrecognized path returns null (the server answers 404).
 */
export type ApiRoute = { kind: "nonce" } | { kind: "action"; action: ActionName; rawTarget?: string } | { kind: "stuck"; rawTarget: string } | { kind: "timeline"; rawTarget: string } | { kind: "log"; rawTarget: string } | { kind: "settings" } | { kind: "trends" } | { kind: "factory" } | { kind: "infra" } | { kind: "infraCi" } | { kind: "rules" };

const KIND_BY_WORD: Record<string, ActionName | undefined> = { cancel: "cancel", retry: "retry", resume: "resume", decide: "decide", "issue-pause": "issue-pause", "issue-unpause": "issue-unpause", "allow-protected": "allow-protected" };

/** lessons 路由的动词到动作名（#1330）：/api/lessons/adopt|reject|delete/:id。 / The lessons route's verb to action name (#1330): /api/lessons/adopt|reject|delete/:id. */
const LESSON_BY_WORD: Record<string, ActionName | undefined> = { adopt: "lesson-adopt", reject: "lesson-reject", delete: "lesson-delete" };

export function matchApiRoute(pathname: string): ApiRoute | null {
  if (pathname === "/api/nonce") return { kind: "nonce" };
  if (pathname === "/api/scope") return { kind: "action", action: "scope" };
  if (pathname === "/api/dispatch") return { kind: "action", action: "dispatch" };
  if (pathname === "/api/settings") return { kind: "settings" };
  if (pathname === "/api/trends") return { kind: "trends" };
  if (pathname === "/api/factory") return { kind: "factory" };
  if (pathname === "/api/rules") return { kind: "rules" };
  if (pathname === "/api/infra") return { kind: "infra" };
  if (pathname === "/api/infra/ci") return { kind: "infraCi" };
  const m = /^\/api\/(?:(cancel|retry|resume|decide|issue-pause|issue-unpause|allow-protected)\/([^/]+)|limits\/clear(?:\/([^/]+))?|stuck\/([^/]+)|timeline\/([^/]+)|log\/([^/]+)|lessons\/(adopt|reject|delete)\/([^/]+))$/.exec(pathname);
  if (m === null) return null;
  const action = KIND_BY_WORD[m[1] ?? ""];
  if (action !== undefined) return { kind: "action", action, rawTarget: m[2] ?? "" };
  if (m[4] !== undefined) return { kind: "stuck", rawTarget: m[4] };
  if (m[5] !== undefined) return { kind: "timeline", rawTarget: m[5] };
  if (m[6] !== undefined) return { kind: "log", rawTarget: m[6] };
  const lesson = LESSON_BY_WORD[m[7] ?? ""];
  if (lesson !== undefined) return { kind: "action", action: lesson, rawTarget: m[8] ?? "" };
  return { kind: "action", action: "limits-clear", rawTarget: m[3] };
}

/** 一次写操作请求带进来的信息：路由段（server.ts 已按 matchApiRoute 认过）加 Origin / nonce 头（多值头不算带，fail-closed）和限长读到的请求体（decide 与 issue-pause 用，server.ts 读好传进来）。 / What one write-action request brings: the route segments (already matched via matchApiRoute in server.ts), the Origin / nonce headers (a multi-valued header counts as absent, fail-closed) and the body read up to the limit (decide and issue-pause use it; server.ts reads it and passes it in). */
export type ActionCall = { action: ActionName; rawTarget?: string; origin?: string; nonce?: string; form?: string };

/** handleAction 的依赖：nonce 表、控制台自己的端口（Origin 要等于它的地址）、可选的 manage 依赖（decide 与暂停 / 恢复共用，没接上时这些路由回 503）、一句话派活的启用判定（#1326：server.ts 用同一个 dispatchEnabled 结果填，没带就当关）与范围的环境变量值（#1326，照 settingsSnapshot 把 process.env.SANDCASTLE_ONLY 做成可注入）。 / handleAction's deps: the nonce table, the console's own port (the Origin must equal its address), the optional manage deps (decide and pause / resume share them; those routes answer 503 without), one-line dispatch's enabled verdict (#1326: server.ts fills it with the same dispatchEnabled result; absent counts as off) and the scope's environment-variable value (#1326, process.env.SANDCASTLE_ONLY made injectable like settingsSnapshot). */
export type ActionDeps = { nonces: Nonces; port: number; manage?: ManageDeps; dispatch?: boolean; onlyEnv?: string };

/** 接口的返回：HTTP 状态加 {ok, message}（中英文按终端语言），派活等接口再带自己的字段（title/body/labels、number/url/unrestricted）；push 为 false 时 serveAction 不补推 SSE 帧（#1326 的预览）。 / The endpoint's answer: an HTTP status plus {ok, message} (in the terminal language), with a route's own fields alongside (title/body/labels, number/url/unrestricted for dispatch); push:false makes serveAction skip the SSE push (#1326's preview). */
export type ActionResult = { status: number; body: { ok: boolean; message: string } & Record<string, unknown>; push?: boolean };

/** decode 并校验一个路径段（交付 id 或档案名，同一套字符集）：decodeURIComponent 抛错、空串、字符集不对都算格式不对回 null。 / Decodes and validates one path segment (a delivery id or profile name, the same charset): a decodeURIComponent throw, an empty string or a bad charset are all bad format, returning null. */
const decodeSegment = (raw: string): string | null => {
  let s: string;
  try {
    s = decodeURIComponent(raw);
  } catch {
    return null;
  }
  // 档案名和交付 id 都过 safeDelivery 同一款正则（^[A-Za-z0-9._-]+$，且不是 . / ..）。 / Profile names and delivery ids both go through safeDelivery's same regex (^[A-Za-z0-9._-]+$, not . / ..).
  return s !== "" && safeDelivery(s) ? s : null;
};

/**
 * decode 并校验一个议题号路径段（#1004：/api/decide 与 /api/stuck 共用）：decodeURIComponent 抛错、不是 1–9 位
 * 数字或以 0 开头都算格式不对回 null（#1057 评审意见 1：真实 gh 把 01 当成 #1、0 不是合法议题号，所以前导 0
 * 一律不收）。议题号进 forge 调用前先过这里，畸形输入到不了 gh。
 * Decodes and validates one issue-number path segment (#1004, shared by /api/decide and /api/stuck): a
 * decodeURIComponent throw, anything but 1–9 digits, or a leading zero is bad format, returning null (review note 1
 * on #1057: real gh reads 01 as #1 and 0 is no legal issue number, so leading zeros are never accepted). Issue
 * numbers pass through here before any forge call, so malformed input never reaches gh.
 */
export const decodeIssueNumber = (raw: string): string | null => {
  let s: string;
  try {
    s = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return /^[1-9]\d{0,8}$/.test(s) ? s : null;
};

/**
 * decide 分支（#1004）：议题号、choice / text 的格式校验全过了才碰 forge 的写方法——评论以宿主机身份发出、
 * 会被当成可信作者的决定，所以任何一道校验不过都不能发出任何东西（issueComments 只读，允许在校验阶段调）。
 * 格式过了之后先只读确认议题在等人决定：带 stuck 标签（listOpenIssues 查）、latestStuck 找得到可信卡住评论、
 * 那条之后还没有决定评论，任一不满足回 409（kobe4cn PR 意见）。
 * choice 必须是最新一条卡住评论解析出的某个选项的 key（decisionCommentBody 本身不校验，kobe4cn 2026-12-25 评论）；
 * text 先去掉全部 HTML 注释定界符再去空白，空或超长回 400。三个 forge 调用按 评论 → 摘 stuck → 摘
 * ready-for-human 顺序，任一抛错回 502、消息过脱敏（finish 里做），评论已发出后的抛错另说「已发出、标签要手动摘」；成功后 setImmediate 触发待办面板刷新。
 * The decide branch (#1004): only past every format check on the issue number and choice / text does a forge write
 * run — the comment goes out under the host identity and counts as a trusted author's decision, so nothing may be
 * posted when any check fails (issueComments is a read, allowed during validation). Past the format checks it first
 * confirms read-only that the issue awaits a decision: it carries the stuck label (via listOpenIssues), latestStuck
 * finds a trusted stuck comment, and no decision follows it — any miss answers 409 (kobe4cn's PR review). choice must be one of the keys
 * the latest stuck comment parsed into (decisionCommentBody never checks that itself, kobe4cn's 2026-12-25 comment);
 * text has every HTML comment delimiter stripped before trimming, 400 when empty or over-long. The three forge calls
 * run comment → remove stuck → remove ready-for-human, any throw answers 502 with the message redacted (finish does
 * it), a throw after the comment went out saying it was posted and the labels need removing by hand; on success setImmediate fires the to-do panel's refresh.
 */
const handleDecide = (call: ActionCall, manage: ManageDeps, target: string, finish: (status: number, target: string, ok: boolean, message: string) => ActionResult, redact: (s: string) => string): ActionResult => {
  const params = new URLSearchParams(call.form ?? "");
  const hasChoice = params.has("choice");
  const hasText = params.has("text");
  if (hasChoice === hasText) {
    return finish(400, target, false, t("choice 与 text 必须恰好带一个。", "Provide exactly one of choice and text."));
  }
  // 格式校验（只看表单、不碰 forge）。 / Format checks (the form only, no forge).
  const choice = hasChoice ? (params.get("choice") ?? "") : "";
  const text = hasChoice ? "" : stripCommentMarkers(params.get("text") ?? "").trim();
  if (hasChoice && (choice.length !== 1 || !KEYS.includes(choice))) {
    return finish(400, target, false, t("choice 必须是单个选项字母。", "choice must be a single option letter."));
  }
  if (!hasChoice && (text === "" || text.length > TEXT_MAX)) {
    return finish(400, target, false, t("自由文本去掉标记后为空，或超过 2000 字。", "The free text is empty once the markers are stripped, or longer than 2000 chars."));
  }
  let posted = false;
  try {
    // 议题必须在等人决定（kobe4cn PR 意见）：带 stuck 标签、有可信卡住评论、那条之后还没有决定评论——choice 与
    // text 都先只读确认，任一不满足回 409、不写 forge。 / The issue must be awaiting a decision (kobe4cn's PR
    // review): it carries the stuck label, has a trusted stuck comment, and no decision comment follows it — both
    // choice and text confirm this read-only first; any miss answers 409 with no forge write.
    const labelled = manage.forge.listOpenIssues([manage.labels.stuck]).some((i) => String(i.number) === target);
    const stuck = labelled ? latestStuck(manage.forge.issueComments(target), stuckLogins(manage.viewer, manage.agentLogin), redact) : undefined;
    if (stuck === undefined || !stuck.found || stuck.decided) {
      let why: string;
      if (stuck === undefined) {
        why = t(`议题 #${target} 没有 ${manage.labels.stuck} 标签`, `issue #${target} has no ${manage.labels.stuck} label`);
      } else if (!stuck.found) {
        why = t(`议题 #${target} 没有可信作者的卡住评论`, `issue #${target} has no stuck comment from a trusted author`);
      } else {
        why = t(`议题 #${target} 的卡住评论之后已经有决定评论`, `issue #${target} already has a decision after its stuck comment`);
      }
      return finish(409, target, false, t(`${why}，不在等人决定，没有发评论。`, `${why}, so it is not awaiting a decision; no comment was posted.`));
    }
    let body: string;
    if (hasChoice) {
      // key 必须在那条卡住评论解析出的选项里。 / The key must be among the options that stuck comment parsed into.
      if (!stuck.options.some((o) => o.key === choice)) {
        return finish(400, target, false, t("choice 不在这条卡住评论列出的选项里，没有发评论。", "choice is not among the options this stuck comment lists; no comment was posted."));
      }
      body = decisionCommentBody({ key: choice });
    } else {
      body = decisionCommentBody({ text });
    }
    manage.forge.commentIssue(target, body);
    posted = true;
    manage.forge.removeLabel(target, manage.labels.stuck);
    manage.forge.removeLabel(target, manage.labels.readyForHuman);
    if (manage.refresh !== undefined) setImmediate(manage.refresh);
    return finish(200, target, true, t(`决定已发到议题 #${target}，${manage.labels.stuck} / ${manage.labels.readyForHuman} 标签已摘掉。`, `The decision was posted to issue #${target}; the ${manage.labels.stuck} / ${manage.labels.readyForHuman} labels were removed.`));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // 评论发出前后分开说（#1004 评审）：发出后摘标签失败时决定已经生效，只差标签要人手动摘。 / Before and after
    // the comment are told apart (#1004 review): once posted the decision stands, only the labels need removing by hand.
    if (posted) {
      return finish(502, target, false, t(`决定评论已发出，标签没摘掉，请手动去掉 ${manage.labels.stuck} / ${manage.labels.readyForHuman}：${message}`, `The decision comment was posted but the labels were not removed; remove ${manage.labels.stuck} / ${manage.labels.readyForHuman} by hand: ${message}`));
    }
    return finish(502, target, false, t(`决定没有发出去：${message}`, `The decision was not posted: ${message}`));
  }
};

/**
 * 暂停 / 恢复分支（#1057）：暂停 = 摘 picked 标签（forge.removeLabel）、恢复 = 加回（forge.addLabel），议题号已
 * 在 handleAction 里过 decodeIssueNumber。恢复先只读确认议题存在且打开（forge.issueState，#1057 评审意见 8）：
 * 平台确认不存在的编号回 404、已关闭回 409、查状态抛错 fail-closed 回 502——三者的共同点是不调 addLabel，任
 * 意正整数都加不上 picked 标签（这道门只拦恢复；摘标签对已关闭议题也说得通，暂停不做）。先动标签、再谈取消：
 * 标签动不成回 502、什么都没改。暂停时读表单 cancel=1 才取消在跑交付——交付 id 一律不信表单，用
 * runningDeliveries(root)（磁盘上的交付状态，字段 issue / delivery / phase / startedAt）按议题号现查、逐个
 * requestCancel(root, 交付 id, { source: "console" })；默认（没勾或没带 cancel=1）不写任何取消请求文件。
 * requestCancel 的 already / idle 算 ok 但没写出请求文件（written 非 true，#1057 评审意见 2）：不计数、原话并进
 * 「未写取消请求」说明，不冒充「已请求取消」；取消段任何抛错（磁盘不可写等）回 502 并说明标签已改、取消请求未
 * 写出，和 ok:false 一样进日志（finish 里记）。没有在跑的交付也照常成功。恢复不吃表单（unpause 的 cancel=1 是
 * 无效参数，直接忽略，避免把「恢复」误做成「取消」）。服务端查到几个就取消几个，不因一个失败停掉其余的。
 * The pause / resume branch (#1057): pause removes the picked label (forge.removeLabel), resume adds it back
 * (forge.addLabel); the issue number has already been through decodeIssueNumber in handleAction. Resume first
 * confirms read-only that the issue exists and is open (forge.issueState, review note 8 on #1057): a number the
 * forge confirms missing answers 404, a closed one 409, and a throwing lookup is fail-closed with 502 — what all
 * three share is never calling addLabel, so no arbitrary positive integer can pick up the picked label (the gate
 * only guards resume; removing a label from a closed issue still makes sense, so pause skips it). Labels move
 * first, cancellation second: a failed label change answers 502 and nothing else happened. On pause the form's
 * cancel=1 gates cancelling running deliveries — the delivery ids never come from the form; they are looked up
 * fresh by issue number via runningDeliveries(root) (the on-disk delivery states, fields issue / delivery / phase /
 * startedAt) and each one goes through requestCancel(root, delivery id, { source: "console" }); by default (unchecked
 * or no cancel=1) no cancellation request file is ever written. requestCancel's already / idle count as ok but wrote
 * no request file (written not true, review note 2 on #1057): they are not counted and their own words join a
 * "no cancellation request written" note instead of posing as "cancellation requested"; any throw inside the cancel
 * section (an unwritable disk and the like) answers 502 saying the label moved but the cancellation request was not
 * written, logged like ok:false (finish logs it). No running deliveries still succeeds. Resume ignores the form (a
 * cancel=1 on unpause is a dead parameter, dropped on purpose, so "resume" can never be turned into "cancel").
 * Every delivery the server finds gets its cancellation; one failure doesn't stop the rest.
 */
const handleIssuePause = (root: string, call: ActionCall, manage: ManageDeps, target: string, pause: boolean, finish: (status: number, target: string, ok: boolean, message: string) => ActionResult): ActionResult => {
  // 恢复的议题状态门（#1057 评审意见 8）：查不到状态 fail-closed（502）、确认不存在 404、已关闭 409，都不加
  // 标签。 / Resume's issue-state gate (review note 8 on #1057): an unreadable state is fail-closed (502), a
  // confirmed-missing number 404, a closed one 409 — none of them adds the label.
  if (!pause) {
    let st: IssueState;
    try {
      st = manage.forge.issueState(target);
    } catch (e) {
      // 程序缺陷类报错（TypeError / ReferenceError，例如 forge 没实现 issueState）是内部原文，不给用户看，只说查询失败；
      // forge 自己抛的错（已脱敏）照常带原因。 / A programming-defect error (TypeError / ReferenceError, e.g. a forge
      // without issueState) is internal text the user never sees — just "the query failed"; the forge's own (redacted)
      // errors still carry their reason.
      if (e instanceof TypeError || e instanceof ReferenceError) {
        return finish(502, target, false, t(`查不到议题 #${target} 的状态（状态查询失败），标签没动。`, `Cannot read issue #${target}'s state (the state query failed); the label was not touched.`));
      }
      const message = e instanceof Error ? e.message : String(e);
      return finish(502, target, false, t(`查不到议题 #${target} 的状态，标签没动：${message}`, `Cannot read issue #${target}'s state; the label was not touched: ${message}`));
    }
    if (st === "missing") {
      return finish(404, target, false, t(`议题 #${target} 不存在，标签没动。`, `Issue #${target} does not exist; the label was not touched.`));
    }
    if (st === "closed") {
      return finish(409, target, false, t(`议题 #${target} 已关闭，标签没动（已关闭的议题不会再被领取）。`, `Issue #${target} is closed; the label was not touched (a closed issue is never picked up again).`));
    }
  }
  try {
    if (pause) manage.forge.removeLabel(target, manage.labels.picked);
    else manage.forge.addLabel(target, manage.labels.picked);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return finish(502, target, false, t(`标签没动成：${message}`, `The label change failed: ${message}`));
  }
  // cancel=1 只在暂停时读：恢复不碰表单。 / cancel=1 is only read on pause: resume never touches the form.
  const wantCancel = pause && new URLSearchParams(call.form ?? "").get("cancel") === "1";
  if (wantCancel) {
    // 交付 id 只认服务端磁盘上按议题号查到的，表单里传来的一律不信。 / Only delivery ids the server itself found
    // on disk by issue number count; anything the form sends is never trusted.
    const running = runningDeliveries(root).filter((d) => String(d.issue) === target);
    let cancels = 0;
    const notes: string[] = [];
    let failMsg = "";
    try {
      for (const d of running) {
        const r = requestCancel(root, d.delivery, { source: "console" });
        // 只有真正写出请求文件才计数；already / idle 算 ok 但没写，原话并进说明（#1057 评审意见 2）。 / Only a
        // request file actually written counts; already / idle count as ok but wrote nothing, so their own words
        // join the note (review note 2 on #1057).
        if (r.written === true) cancels++;
        // 原话自带句末标点，去掉再由下面统一收尾，免得「。。」。 / Its own words end in a full stop; strip it so the
        // single closing one below doesn't double up.
        else if (r.ok) notes.push(r.message.replace(/[。.]+$/u, ""));
        else if (failMsg === "") failMsg = r.message;
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return finish(502, target, false, t(`标签已改，取消请求未写出：${message}`, `The label moved, but the cancellation request was not written: ${message}`));
    }
    if (failMsg !== "") {
      return finish(502, target, false, t(`标签已改，取消请求未写出：${failMsg}`, `The label moved, but the cancellation request was not written: ${failMsg}`));
    }
    const pausedCopy = t(`议题 #${target} 已暂停：${manage.labels.picked} 标签已摘掉`, `Issue #${target} paused: the ${manage.labels.picked} label was removed`);
    if (notes.length > 0) {
      return finish(200, target, true, t(`${pausedCopy}；未写取消请求：${notes.join("；")}。`, `${pausedCopy}; no cancellation request written: ${notes.join("; ")}.`));
    }
    if (cancels === 0) {
      return finish(200, target, true, t(`${pausedCopy}；没有在跑的交付，无需取消。`, `${pausedCopy}; nothing is running, no cancellation needed.`));
    }
    return finish(200, target, true, t(`${pausedCopy}；已请求取消 ${cancels} 个在跑交付。`, `${pausedCopy}; cancellation requested for ${cancels} running deliver${cancels === 1 ? "y" : "ies"}.`));
  }
  if (pause) {
    return finish(200, target, true, t(`议题 #${target} 已暂停：${manage.labels.picked} 标签已摘掉，不再被领取。`, `Issue #${target} paused: the ${manage.labels.picked} label was removed and it will not be picked up again.`));
  }
  return finish(200, target, true, t(`议题 #${target} 已恢复：${manage.labels.picked} 标签已加回。`, `Issue #${target} resumed: the ${manage.labels.picked} label was added back.`));
};

/**
 * 放行的解析（#1059，写路由与 GET 预览读路由共用一份，fail-closed 口径完全一致）：agent 身份门 → 待办缓存映射
 * （恰好一项）→ 读关联议题正文解析指引的 Protected 路径。ok 时给出议题号与路径列表；不 ok 时给出直接回给调用方
 * 的 status / message。顺序有意为之：agent 门在任何 forge 调用之前（main.ts protectedGrant 的 labelActorOk 会拒
 * 掉 agent 打的标签，#1059 评审意见 1——这时的放行是假成功），待办映射不碰 forge，只有读正文这一步同步调一次
 * forge.issue（弹窗打开 / 写放行各一次，不进 SSE 循环，照 stuck 读路由的口径）。
 * The allow's resolution (#1059, one copy shared by the write route and the GET preview read route, fail-closed
 * rules exactly alike): the agent-identity gate → the to-do cache mapping (exactly one item) → reading the linked
 * issue's body to parse the guide's Protected paths. When ok it yields the issue number and the path list; when
 * not, the status / message to answer the caller with. The order is deliberate: the agent gate runs before any
 * forge call (protectedGrant's labelActorOk in main.ts refuses agent-applied labels, review note 1 on #1059 — an
 * allow then would be a fake success), the to-do mapping never touches the forge, and only the body read makes one
 * synchronous forge.issue call (once per opened dialog / write, never inside the SSE loop — the stuck read route's
 * rule).
 */
export type AllowResolution =
  | { ok: true; issue: string; paths: string[] }
  | { ok: false; status: number; message: string };

export const resolveAllowTarget = (pr: string, manage: ManageDeps): AllowResolution => {
  // agent 身份先挡（不碰 forge）：agent 打的放行标签会被流水线的可信判定拒掉，照实说，请人用人的账号跑 ui。
  // / The agent identity is gated first (the forge untouched): an agent-applied allow label would be refused by
  // the pipeline's trust check — say so honestly and have a human run the ui under their own account.
  if (isAgentLogin(manage.viewer, manage.agentLogin)) {
    return { ok: false, status: 409, message: t("控制台以 agent 账号身份运行，打的放行标签不会被控制器认，请用人的账号运行 sandpipe ui。", "The console runs as the agent account; an allow label it applies would not be recognized by the controller — run sandpipe ui under a human account.") };
  }
  // 映射只认待办缓存；todo 缺席或抛错（面板坏了）都 503、没拉到也 503。 / The mapping trusts only the to-do
  // cache; an absent todo or a throwing one (a broken panel) answers 503, so does an unpulled cache.
  if (manage.todo === undefined) {
    return { ok: false, status: 503, message: t("控制台没有接上放行所需的待办面板（项目配置或身份取不到）。", "The console has no to-do panel wired up for allows (the project config or the identity is unreadable).") };
  }
  let todo: TodoState;
  try {
    todo = manage.todo();
  } catch {
    return { ok: false, status: 503, message: t("待办数据取不到，放行被拒。", "The to-do data is unreadable; the allow was refused.") };
  }
  if (todo.fetchedAt === null) {
    return { ok: false, status: 503, message: t("待办数据还没拉到，放行被拒；等面板拉取后再试。", "The to-do data has not been fetched yet; the allow was refused — wait for the panel's pull and try again.") };
  }
  // 缓存里找 kind === "prOpen" 且 pr.id 等于该 PR 号的项，要求恰好一项（评审意见 5：不取第一项——同号 PR 对应
  // 多项说明缓存畸形，一样拒绝）；没有、多项、或唯一一项的议题号格式不对（缓存数据畸形）都 409、不碰 forge。
  // / The cache must hold exactly one item of kind "prOpen" whose pr.id equals the PR number (review note 5: never
  // take the first — one PR number matching several items means a corrupted cache, refused all the same); none,
  // several, or a sole item whose issue number fails the format check (a corrupted cache) all answer 409, the
  // forge untouched.
  const matches = todo.items.filter((it) => it.kind === "prOpen" && it.pr !== undefined && String(it.pr.id) === pr);
  const issue = matches.length === 1 ? decodeIssueNumber(matches[0]!.issue) : null;
  if (issue === null) {
    if (matches.length > 1) {
      return { ok: false, status: 409, message: t(`待办缓存里 PR #${pr} 对应多个等审项，放行被拒（fail-closed）。`, `PR #${pr} matches several awaiting-review items in the to-do cache; the allow was refused (fail-closed).`) };
    }
    return { ok: false, status: 409, message: t(`待办缓存里没有 PR #${pr} 对应的等审项，放行被拒（映射不到议题，fail-closed）。`, `No awaiting-review item for PR #${pr} in the to-do cache; the allow was refused (it maps to no issue, fail-closed).`) };
  }
  // 只放行确实声明了 Protected 路径的议题（评审意见 2）：解析用流水线同一份 allowedProtected（protectedGrant
  // 同源，只认 `## Implementation guide` 里的 `- **Protected**` 项）；读正文失败 502、解析不出路径 409——都在
  // ensureLabel 之前 fail-closed，人是在看得见放行范围的情况下确认的（路径列表经 GET 预览下发给弹窗）。
  // / Only issues that actually declare Protected paths are allowed (review note 2): the parse is the pipeline's
  // own allowedProtected (the same source as protectedGrant, reading only the `- **Protected**` item under
  // `## Implementation guide`); an unreadable body answers 502, an empty parse 409 — both fail-closed before
  // ensureLabel, and the human confirms with the scope on screen (the path list reaches the dialog through the GET
  // preview).
  let body: string;
  try {
    body = manage.forge.issue(issue).body;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, status: 502, message: t(`放行被拒：读不到关联议题 #${issue} 的正文：${message}`, `The allow was refused: the linked issue #${issue}'s body is unreadable: ${message}`) };
  }
  const paths = allowedProtected(body);
  if (paths.length === 0) {
    return { ok: false, status: 409, message: t(`议题 #${issue} 的实现指引里没有「- **Protected**」声明的路径，放行被拒（fail-closed）。`, `Issue #${issue}'s implementation guide declares no “- **Protected**” paths; the allow was refused (fail-closed).`) };
  }
  return { ok: true, issue, paths };
};

/**
 * 放行受保护 PR 分支（#1059，ADR 0018 / 0020）：路径里的 PR 号已在 handleAction 过 decodeIssueNumber。① 表单
 * pr= 必须与路径 PR 号逐字相同（弹窗要求手动输入 PR 号确认；不一致 400、在碰 forge 之前）。② 解析交给共用
 * resolveAllowTarget（agent 门 → 待办缓存映射恰好一项 → 读正文解析 Protected 路径，状态码 409 / 502 / 503 原样
 * 回、失败的调用一个不发）。③ 三个 forge 调用按 ensureLabel（颜色与说明照 main.ts 留 PR 提示用的那份，"b60205"
 * + allowProtectedLabelDesc）→ 给议题加标签 → 在 PR 发「经控制台放行」评论（M.allowProtectedPrComment）顺序，
 * 任一抛错回 502、消息写明已做到哪一步（照 handleDecide 的 posted 写法）。成功不触发待办刷新（allow-protected
 * 不改变待办的解析结果，照 issue-pause 的口径）；评论与标签说明走项目语言（messages()，与 decide 的评论同一口
 * 径，不跟终端语言）。
 * The allow-protected-PR branch (#1059, ADR 0018 / 0020): the path's PR number has already been through
 * decodeIssueNumber in handleAction. ① The form's pr= must equal the path's PR number byte for byte (the dialog
 * demands the number typed by hand; a mismatch answers 400 before any forge call). ② The resolution goes through
 * the shared resolveAllowTarget (the agent gate → the to-do cache mapping of exactly one item → reading the body
 * for the Protected paths, its 409 / 502 / 503 statuses answered as they are, not one call made on a failure). ③
 * The three forge calls run ensureLabel (the color and description matching main.ts's leave-for-human hint,
 * "b60205" + allowProtectedLabelDesc) → add the label to the issue → post the "allowed via console" comment on the
 * PR (M.allowProtectedPrComment); any throw answers 502 with the message saying how far it got (handleDecide's
 * posted pattern). Success fires no to-do refresh (allow-protected never changes what the to-do parses, matching
 * issue-pause); the comment and the label description follow the project language (messages(), the same rule as
 * decide's comment, not the terminal language).
 */
const handleAllowProtected = (call: ActionCall, manage: ManageDeps, target: string, finish: (status: number, target: string, ok: boolean, message: string) => ActionResult): ActionResult => {
  // ① 表单的 pr= 必须等于路径 PR 号（外部值对外部值，逐字比较、不先归一化——多空格 / 前导 0 都算不一致）。
  // ① The form's pr= must equal the path's PR number (external value against external value, compared byte for
  // byte with no normalization first — extra spaces and leading zeros both count as a mismatch).
  if ((new URLSearchParams(call.form ?? "").get("pr") ?? "") !== target) {
    return finish(400, target, false, t("表单里的 PR 号与路径里的不一致，放行被拒。", "The form's PR number differs from the one in the path; the allow was refused."));
  }
  // ② agent 门、待办映射、Protected 路径解析：共用一份，状态码与消息原样回。 / ② The agent gate, the to-do
  // mapping and the Protected-path parse: one shared copy, statuses and messages answered as they are.
  const res = resolveAllowTarget(target, manage);
  if (!res.ok) {
    return finish(res.status, target, false, res.message);
  }
  const { issue } = res;
  const M = messages();
  let ensured = false;
  let labelled = false;
  try {
    manage.forge.ensureLabel(manage.labels.allowProtected, "b60205", M.allowProtectedLabelDesc);
    ensured = true;
    manage.forge.addLabel(issue, manage.labels.allowProtected);
    labelled = true;
    manage.forge.commentPr(target, M.allowProtectedPrComment(issue, manage.labels.allowProtected));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // 三步各说各的：建标签失败什么都没改；加标签失败标签还没生效；评论失败标签已经打上（放行已生效，只差留痕）。
    // Each step speaks for itself: a failed label create changed nothing; a failed label add left the grant
    // unapplied; a failed comment leaves the label in place (the allow stands, only the record is missing).
    if (!ensured) {
      return finish(502, target, false, t(`放行没有完成：标签没建成：${message}`, `The allow did not finish: creating the label failed: ${message}`));
    }
    if (!labelled) {
      return finish(502, target, false, t(`放行没有完成：标签已确保存在，但没能加到议题 #${issue}：${message}`, `The allow did not finish: the label exists but was not added to issue #${issue}: ${message}`));
    }
    return finish(502, target, false, t(`放行没有完成：${manage.labels.allowProtected} 已加到议题 #${issue}，但 PR 评论没发出：${message}`, `The allow did not finish: ${manage.labels.allowProtected} was added to issue #${issue} but the PR comment was not posted: ${message}`));
  }
  return finish(200, target, true, t(`已放行：议题 #${issue} 打上 ${manage.labels.allowProtected}，PR #${target} 已留「经控制台放行」评论。`, `Allowed: issue #${issue} now carries ${manage.labels.allowProtected} and PR #${target} has the "allowed via console" comment.`));
};

/**
 * 读 only.txt（#1058）：路径是 join(configDir(root), "only.txt")——跟控制台的 root 走、不跟进程 cwd 走（sandpipe ui
 * 正式运行时 root 就是 cwd，与 main.ts 的 reloadOnly 是同一份；设了 SANDCASTLE_PROJECT_DIR 时跟着走）。ENOENT 算没有文件返回 null（保存即新建，
 * 已拍板）；其他读错误抛给调用方——fail-closed，读不了就不写（handleScope 回 500、settingsSnapshot 回 502）。
 * Reads only.txt (#1058): the path is join(configDir(root), "only.txt") — it follows the console's root, not the
 * process cwd (under a real sandpipe ui the root is the cwd, the same file main.ts's reloadOnly re-reads; it
 * follows SANDCASTLE_PROJECT_DIR when set). ENOENT
 * counts as no file and returns null (a save then creates it, as decided); any other read error throws to the
 * caller — fail-closed, nothing is written when the file can't be read (handleScope answers 500, settingsSnapshot
 * 502).
 */
export const readOnlyFile = (root: string): string | null => {
  try {
    return readFileSync(join(configDir(root), "only.txt"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
};

/** settingsSnapshot 的结果（#1058）：issues 是当前开着的议题（升序，标题给页面渲染）；only 是 only.txt 现在的名单（没有文件为 null）——与 issues 是两回事，名单里可以有已经关掉的号，页面上要照实标出来。scopeSource 说当前生效的名单来自哪（评审意见 3：一个都不勾时页面得写明控制器此刻的实际行为，不能看起来像「什么都不做」）：file = only.txt 生效（空文件也算——实际行为是不限范围）；env = 环境变量生效，envOnly 是它解析出的号（升序）；envBroken = 环境变量设了但解析不出（主流程每轮都在警告）；none = 文件和环境变量都没有、或环境变量解析出空名单——不限范围。 / settingsSnapshot's result (#1058): issues are the currently open ones (ascending, titles for the page to render); only is the list now in only.txt (null when there is no file) — a different thing from issues: the list may hold closed numbers, which the page reports as they are. scopeSource says where the effective list comes from (review note 3: with nothing ticked the page must state what the controller is actually doing, not look like "doing nothing"): file = only.txt rules (an empty file too — the behavior really is unrestricted); env = the variable rules, envOnly its parsed numbers (ascending); envBroken = the variable is set but unparsable (the main process warns every pass); none = neither file nor variable, or the variable parses to an empty list — unrestricted. */
export type SettingsSnapshot = { issues: { number: number; title: string }[]; only: number[] | null; scopeSource: "file" | "env" | "envBroken" | "none"; envOnly: number[] | null };

/**
 * 环境变量这一侧的生效状态（评审意见 3）：没设、或解析出空名单，都算不限范围（resolveOnlyRoots 的口径——
 * 空名单的实际行为就是不限）；解析不出归 envBroken，页面如实说明、不摆出「不限范围」的样子（fail-closed）。
 * The variable side of the effective state (review note 3): unset, or parsing to an empty list, both count as
 * unrestricted (resolveOnlyRoots's reading — an empty list really behaves as no limit); unparsable is envBroken,
 * which the page reports honestly instead of showing an unrestricted look (fail-closed).
 */
const scopeFromEnv = (env: string | undefined): { source: "env" | "envBroken" | "none"; numbers: number[] | null } => {
  if (env === undefined) return { source: "none", numbers: null };
  const numbers = onlyTicketNumbers(resolveOnlyRoots(undefined, env));
  if (numbers === undefined) return { source: "envBroken", numbers: null };
  if (numbers.length === 0) return { source: "none", numbers: null };
  return { source: "env", numbers: [...numbers].sort((a, b) => a - b) };
};

/**
 * 设置页的数据源（#1058，GET /api/settings 用）：开着的议题全体（listOpenIssues([])——不筛标签）加 only.txt 的
 * 当前名单，再加当前生效范围的来源（scopeSource / envOnly，评审意见 3），都在请求时现算。env 缺省取
 * process.env.SANDCASTLE_ONLY（与 main.ts 的 reloadOnly 同源），测试注入别的值。旧文件存在却解析不出时抛错
 *（fail-closed：页面拿不到真实状态就不能给出可保存的样子），server.ts 接住回 502；forge 与读盘的抛错同样
 * 往外抛。
 * The settings page's data source (#1058, used by GET /api/settings): every open issue (listOpenIssues([]) — no
 * label filter) plus the list currently in only.txt, plus where the effective scope comes from (scopeSource /
 * envOnly, review note 3), all computed fresh per request. env defaults to process.env.SANDCASTLE_ONLY (the same
 * source main.ts's reloadOnly reads); tests inject their own. A present old file that cannot be parsed throws
 * (fail-closed: without the real state the page must not look savable), caught in server.ts for a 502; forge and
 * disk-read throws go out the same way.
 */
export function settingsSnapshot(root: string, manage: ManageDeps, env: string | undefined = process.env.SANDCASTLE_ONLY): SettingsSnapshot {
  // 议题标题是不可信输入（作者可以是任何开议题的人），与其他页面同一净化（#1209）；页面只画不判，净化只在
  // 服务端做。 / Issue titles are untrusted input (anyone may open one); sanitized like every other page
  // (#1209). The page renders only — stripping happens here, on the server.
  const issues = manage.forge.listOpenIssues([]).map((i) => ({ number: i.number, title: sanitizeText(i.title) })).sort((a, b) => a.number - b.number);
  const text = readOnlyFile(root);
  if (text === null) {
    const fromEnv = scopeFromEnv(env);
    return { issues, only: null, scopeSource: fromEnv.source, envOnly: fromEnv.numbers };
  }
  const roots = onlyTicketNumbers(parseOnly(text));
  if (roots === undefined) {
    throw new Error(t("only.txt 里有解析不出的内容（不是议题号），请手工整理后再打开设置页。", "only.txt holds something that cannot be parsed (not an issue number); tidy the file by hand before opening the settings page."));
  }
  return { issues, only: [...roots].sort((a, b) => a - b), scopeSource: "file", envOnly: null };
}

/** scope 操作写日志用的 target（保存动作落点只有一个文件）。 / The target logged for scope actions (the save lands on one file only). */
const SCOPE_TARGET = "only.txt";

/** 教训动作派给对应的数据层函数（#1330）。 / Dispatches a lesson action to its data-layer function (#1330). */
const runLessonWrite = (root: string, action: "lesson-adopt" | "lesson-reject" | "lesson-delete", id: string, text: string | undefined, redact: (s: string) => string): LessonWriteResult => {
  switch (action) {
    case "lesson-adopt":
      return adoptCandidate(root, id, text, redact);
    case "lesson-reject":
      return rejectCandidate(root, id);
    case "lesson-delete":
      return deleteRule(root, id);
  }
};

/** 教训动作结果到状态码与中英文案（#1330）：成功 200，not-found 404、empty 400、corrupt / conflict 409。 / A lesson action's result to a status code and bilingual message (#1330): success 200, not-found 404, empty 400, corrupt / conflict 409. */
const lessonReply = (action: "lesson-adopt" | "lesson-reject" | "lesson-delete", id: string, out: LessonWriteResult): { status: number; message: string } => {
  if (out.ok) {
    switch (action) {
      case "lesson-adopt":
        return { status: 200, message: t(`已采纳候选 ${id}，规则写进 .sandcastle/lessons.md。`, `Candidate ${id} adopted; the rule was written to .sandcastle/lessons.md.`) };
      case "lesson-reject":
        return { status: 200, message: t(`已驳回候选 ${id}，同一类失败以后不再提出。`, `Candidate ${id} rejected; this failure class will not be proposed again.`) };
      case "lesson-delete":
        return { status: 200, message: t(`已删掉 .sandcastle/lessons.md 里的规则 ${id}，候选改为驳回。`, `Rule ${id} was removed from .sandcastle/lessons.md and the candidate is now rejected.`) };
    }
  }
  switch (out.reason) {
    case "corrupt":
      return { status: 409, message: t("lessons.md 或候选文件读不出结构，没有写入（fail-closed）；先手工修好再操作。", "lessons.md or the candidates file is unreadable; nothing was written (fail-closed) — fix it by hand first.") };
    case "not-found":
      return { status: 404, message: t(`找不到这个 id 的候选或规则：${id}。`, `No candidate or rule with this id: ${id}.`) };
    case "conflict":
      return { status: 409, message: t(`候选 ${id} 已经采纳或驳回过，这个操作不再适用。`, `Candidate ${id} was already adopted or rejected; this action no longer applies.`) };
    case "empty":
      return { status: 400, message: t("规则文本清洗后是空的，没有写入。", "The rule text came out empty once cleaned; nothing was written.") };
  }
};

/**
 * 设置页保存（#1058）：表单 issues=12,15（逗号分隔的议题号），全部校验过了才写——格式（1–9 位数字、无前导 0，
 * 同 decodeIssueNumber 的正则）→ 至少一个（空名单等于不限范围，设置页不许写出「放开」，误点不能收掉范围）→
 * 都是当前开着的议题（listOpenIssues([]) 现查，不在的直接点名回 400）→ 旧文件读得了（ENOENT 算空文本，其他读
 * 错误 500）→ 旧内容解析得出（解析不出 409，fail-closed，人得先手工整理）→ writeOnlyAtomic 原子写（renderOnly
 * 保留手写注释）。任一步没过都一个字节不写。成功不触发待办刷新（only.txt 不改变待办的解析结果，照 issue-pause
 * 的口径）。议题号是表单数据：逐段过正则才进 Number，畸形输入到不了 forge、也进不了文件。
 * The settings page's save (#1058): the form's issues=12,15 (comma-separated issue numbers), written only after
 * every check passes — format (1–9 digits, no leading zero, decodeIssueNumber's regex) → at least one (an empty
 * list means no scope limit, and the settings page must never write "open up" — a stray click cannot drop the
 * scope) → all currently open (checked fresh via listOpenIssues([]), offenders named in the 400) → the old file is
 * readable (ENOENT counts as empty text, any other read error 500) → the old content parses (409 when it doesn't,
 * fail-closed — a human tidies it first) → writeOnlyAtomic's atomic write (renderOnly keeps hand-written
 * comments). Failing any step writes not a single byte. Success fires no to-do refresh (only.txt never changes
 * what the to-do parses, matching issue-pause). Issue numbers are form data: each segment passes the regex before
 * Number, so malformed input never reaches the forge nor the file.
 */
const handleScope = (root: string, call: ActionCall, manage: ManageDeps, finish: (status: number, target: string, ok: boolean, message: string) => ActionResult): ActionResult => {
  const raw = new URLSearchParams(call.form ?? "").get("issues") ?? "";
  const picked: number[] = [];
  for (const token of raw.split(",")) {
    const s = token.trim();
    if (s === "") continue;
    if (!/^[1-9]\d{0,8}$/.test(s)) {
      return finish(400, SCOPE_TARGET, false, t("名单格式不对：只收议题号，用逗号分隔。", "Bad list format: issue numbers only, comma separated."));
    }
    picked.push(Number(s));
  }
  if (picked.length === 0) {
    return finish(400, SCOPE_TARGET, false, t("一个议题都没勾：空名单等于不限范围，请至少勾选一个议题。", "No issue is ticked: an empty list means no scope limit; tick at least one issue."));
  }
  const numbers = [...new Set(picked)];
  let open: number[];
  try {
    open = manage.forge.listOpenIssues([]).map((i) => i.number);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return finish(502, SCOPE_TARGET, false, t(`读当前开着的议题失败，没有写入：${message}`, `Failed to list the currently open issues; nothing was written: ${message}`));
  }
  const ghosts = numbers.filter((n) => !open.includes(n));
  if (ghosts.length > 0) {
    return finish(400, SCOPE_TARGET, false, t(`这些议题号不在当前开着的议题里，没有写入：${ghosts.join("、")}。`, `These numbers are not currently open issues; nothing was written: ${ghosts.join(", ")}.`));
  }
  let oldText: string | null;
  try {
    oldText = readOnlyFile(root);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return finish(500, SCOPE_TARGET, false, t(`读原来的 only.txt 失败，没有写入：${message}`, `Failed to read the existing only.txt; nothing was written: ${message}`));
  }
  if (oldText !== null && onlyTicketNumbers(parseOnly(oldText)) === undefined) {
    return finish(409, SCOPE_TARGET, false, t("原来的 only.txt 解析不出（有不是议题号的内容），没有写入；请手工整理这个文件后再保存。", "The existing only.txt cannot be parsed (it holds something that is not an issue number); nothing was written — tidy the file by hand and save again."));
  }
  try {
    writeOnlyAtomic(join(configDir(root), "only.txt"), renderOnly(oldText ?? "", numbers));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return finish(502, SCOPE_TARGET, false, t(`only.txt 没有写成：${message}`, `The only.txt write failed: ${message}`));
  }
  return finish(200, SCOPE_TARGET, true, t(`已写入 .sandcastle/only.txt（${numbers.length} 个议题），下一轮调度生效。`, `Written to .sandcastle/only.txt (${numbers.length} issue${numbers.length === 1 ? "" : "s"}); it applies on the next scheduling pass.`));
};

/**
 * 建议题失败的原因（#1326 评审意见 1）：execFileSync 的报错 message 是「Command failed: gh issue create --title … --body
 * <原文>」，shell.ts 的超时报错也拼着命令行——原文不能进 message / 审计日志，命令行占满 200 字还会把真正的原因截掉。
 * 有非空 stderr 只取它的第一行非空文本（errorLine，已脱敏）；没有就看 message 首行，以 Command failed: 或超时前缀
 * 开头只回笼统原因，否则回首行。
 * Why creating the issue failed (review note 1 on #1326): an execFileSync error message is "Command failed: gh issue
 * create --title … --body <sentence>", and shell.ts's timeout error carries the command line too — the sentence must
 * stay out of the message / audit log, and a 200-char-filling command line would cut off the real reason. A non-blank
 * stderr yields only its first non-empty line (errorLine, redacted); otherwise the message's first line is used, cut
 * down to a generic reason when it starts with Command failed: or a timeout prefix.
 */
const createFailReason = (e: unknown): string => {
  const stderr = (e as { stderr?: unknown } | null | undefined)?.stderr;
  if (stderr !== undefined && stderr !== null && String(stderr).trim() !== "") return errorLine(e);
  const first = (e instanceof Error ? e.message : String(e)).split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  if (new RegExp(`^(?:Error: )?(?:${TIMEOUT_TEXT})`).test(first)) return t("命令超时", "the command timed out");
  if (/^(?:Error: )?Command failed:/.test(first)) return t("forge 命令执行失败（没有错误输出）", "the forge command failed (no error output)");
  return first;
};

/**
 * 范围拒绝的理由（预检 409 与建成后的 500 共用）：why 只说原因、短到能嵌进 500 的「议题 #n 已创建…」里，fix 是
 * 409 的处理建议。英文整句都控制在 200 字以内——finish 的 cut 截 200，超了会把处理建议截掉（浏览器验收）。
 * Scope-reject reasons (shared by the pre-check's 409 and the post-create 500): why is the cause alone, short enough
 * to sit inside the 500's "Issue #n was created…", and fix is the 409's remedy. The English sentences stay under 200
 * chars — finish's cut caps at 200 and would clip the remedy (browser check).
 */
const dispatchScopeWhy = (reason: "env" | "envBroken" | "unparsable"): string => {
  switch (reason) {
    case "env":
      return t("范围只由环境变量 SANDCASTLE_ONLY 决定，写文件会整体取代它", "the scope comes from SANDCASTLE_ONLY alone and a file write would replace it");
    case "envBroken":
      return t("环境变量 SANDCASTLE_ONLY 设了但解析不出议题号", "SANDCASTLE_ONLY is set but does not parse to issue numbers");
    case "unparsable":
      return t("only.txt 里有解析不出议题号的内容", "only.txt holds something that is not an issue number");
  }
};

/** 预检 409 的整句：原因 + 没建议题 + 处理建议。 / The pre-check 409's sentence: cause, no ticket created, remedy. */
const dispatchScopeReject = (reason: "env" | "envBroken" | "unparsable"): string => {
  const why = dispatchScopeWhy(reason);
  switch (reason) {
    case "env":
      return t(`${why}，派活没有创建议题；请清掉该变量或改用设置页保存范围。`, `${why[0]!.toUpperCase()}${why.slice(1)}; no ticket was created — clear the variable or save the scope from the settings page.`);
    case "envBroken":
      return t(`${why}，派活没有创建议题；请先修正或清掉它。`, `${why}; no ticket was created — fix or clear it first.`);
    case "unparsable":
      return t(`${why}，派活没有创建议题；请先手工整理这个文件。`, `${why}; no ticket was created — tidy the file by hand first.`);
  }
};

/**
 * 一句话派活（#1326，父议题 #1310）：表单字段 text（一句话）与 confirm。不带 confirm=1 是预览——只回 draftIssue
 * 的 {title, body, labels}，不碰 forge、不写文件、不写日志（直接 return 不走 finish，push:false 让 serveAction
 * 不补推 SSE 帧；空或超长的预览同样直接回 400）。带 confirm=1 的顺序照 #1310 decided 的范围语义（fail-closed，宁可少做也不写坏范围）：读
 * only.txt（读错 500，还没创建）→ appendScope(file, env, 0) 预检（号位用 0 占位，appendScope 只看旧文本与环境
 * 变量；reject 回 409，一个 forge 调用都不发）→ createIssue（redactingForge 已包，标题与正文发出前过脱敏；抛错
 * 或返回值不是 1–9 位数字回 502，GitHub 的 createIssue 返回的是链接末段、不保证是数字）→ 建成后**重读一次**
 * only.txt 再 appendScope(file, env, n)：write 走 writeOnlyAtomic 原子写，unrestricted 不写并在回包
 * unrestricted:true 说明，重读失败 / 写失败 / 此时 reject 都回 500 且 message 带议题号——议题已经存在，人得知道
 * 把哪个号补进范围。成功回 {number, url}，url 取 forge.issueUrl?.(String(n))（可选方法，redactingForge 原样保留），
 * 缺席或抛错整个省略、绝不挡成功。确认派活成功失败都经 finish 写一行审计日志（原文进 text 字段，脱敏截 200 在
 * appendActionLog；失败 target 记空串）。manage 与 dispatch 开关的门在 handleAction 的分支里（503 / 403）。
 * One-line dispatch (#1326, parent #1310): form fields text (the sentence) and confirm. Without confirm=1 it is a
 * preview — the draftIssue {title, body, labels} only, no forge, no file write, no log line (a bare return, never
 * finish, with push:false so serveAction skips the SSE push; an empty / too-long preview answers 400 the same bare way). With confirm=1 the order follows decision A of #1310's
 * decided (fail-closed — rather do less than write a broken scope): read only.txt (a read error answers 500, before
 * creating anything) → appendScope(file, env, 0) as the pre-check (the number slot is a 0 placeholder; appendScope
 * only looks at the old text and the variable; a reject answers 409 before a single forge call) → createIssue
 * (already wrapped by redactingForge, the title and body redacted before they go out; a throw or a return that is
 * not 1–9 digits answers 502 — GitHub's createIssue returns a URL's last segment and need not be a number) → once
 * created, **re-read** only.txt and appendScope(file, env, n): write goes through writeOnlyAtomic's atomic write,
 * unrestricted writes nothing and says so with unrestricted:true, and a failed re-read / failed write / reject here
 * all answer 500 with the issue number in the message — the ticket exists now, so the human must learn which number
 * to add to the scope. Success answers {number, url}, url from forge.issueUrl?.(String(n)) (an optional method,
 * kept verbatim by redactingForge) — omitted entirely when missing or throwing, never blocking success. Every
 * confirmation, success or failure, writes one audit-log line through finish (the sentence in the text field,
 * redacted and capped at 200 in appendActionLog; failures log an empty target). The manage and dispatch-switch
 * gates live in handleAction's branch (503 / 403).
 */
const handleDispatch = (root: string, call: ActionCall, manage: ManageDeps, deps: ActionDeps, finish: (status: number, target: string, ok: boolean, message: string, text?: string) => ActionResult): ActionResult => {
  const form = new URLSearchParams(call.form ?? "");
  const text = form.get("text") ?? "";
  const draft = draftIssue(text, { readyForAgent: manage.labels.readyForAgent, picked: manage.labels.picked });
  const confirmed = form.get("confirm") === "1";
  if (!draft.ok) {
    const message = draft.reason === "empty" ? t("一句话是空的，写点要做什么再派。", "The sentence is empty; write what should be done before dispatching.") : t(`一句话超过 ${DISPATCH_MAX} 个码点，精简后再派。`, `The sentence exceeds ${DISPATCH_MAX} code points; trim it before dispatching.`);
    // 只有确认请求才记审计日志：不带 confirm=1 的无效输入仍是预览请求，照样 400 但不写日志（验收标准 3）。
    // Only confirmations are audited: invalid input without confirm=1 is still a preview request, 400 all the same but unlogged (criterion 3).
    if (!confirmed) return { status: 400, body: { ok: false, message }, push: false };
    return finish(400, "", false, message, text);
  }
  if (!confirmed) {
    return { status: 200, body: { ok: true, message: t("这是预览；带 confirm=1 确认后才会创建议题并更新范围。", "This is a preview; the ticket is created and the scope updated only after confirming with confirm=1."), title: draft.title, body: draft.body, labels: draft.labels }, push: false };
  }
  let file: string | null;
  try {
    file = readOnlyFile(root);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return finish(500, "", false, t(`读 only.txt 失败，没有创建议题：${message}`, `Failed to read only.txt; no ticket was created: ${message}`), text);
  }
  const pre = appendScope(file, deps.onlyEnv, 0);
  if (pre.kind === "reject") {
    return finish(409, "", false, dispatchScopeReject(pre.reason), text);
  }
  let n: number;
  try {
    const created = manage.forge.createIssue({ title: draft.title, body: draft.body, labels: draft.labels });
    if (!/^[1-9]\d{0,8}$/.test(created)) {
      return finish(502, "", false, t(`创建议题的返回不是合法议题号：${created}`, `The issue creation did not return a valid issue number: ${created}`), text);
    }
    n = Number(created);
  } catch (e) {
    const message = createFailReason(e);
    return finish(502, "", false, t(`创建议题失败：${message}`, `Creating the issue failed: ${message}`), text);
  }
  // 建成后重读再追加：范围可能刚被别的进程改过（控制器与控制台写同一个文件），预检的文本不算数。
  // Re-read and append after creating: the scope may have just changed under us (the controller and the console
  // write the same file), so the pre-check's text no longer counts.
  let after: string | null;
  try {
    after = readOnlyFile(root);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return finish(500, "", false, t(`议题 #${n} 已创建，但重读 only.txt 失败、范围没有更新，请手工把 #${n} 加进范围：${message}`, `Issue #${n} was created, but re-reading only.txt failed and the scope was not updated; add #${n} by hand: ${message}`), text);
  }
  const post = appendScope(after, deps.onlyEnv, n);
  if (post.kind === "write") {
    try {
      writeOnlyAtomic(join(configDir(root), "only.txt"), post.text);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return finish(500, "", false, t(`议题 #${n} 已创建，但 only.txt 没有写成，请手工把 #${n} 加进范围：${message}`, `Issue #${n} was created, but the only.txt write failed; add #${n} by hand: ${message}`), text);
    }
  } else if (post.kind === "reject") {
    return finish(500, "", false, t(`议题 #${n} 已创建，但范围没有更新（${dispatchScopeWhy(post.reason)}），请手工把 #${n} 加进范围。`, `Issue #${n} was created, but the scope was not updated (${dispatchScopeWhy(post.reason)}); add #${n} by hand.`), text);
  }
  const unrestricted = post.kind === "unrestricted";
  let url: string | undefined;
  try {
    url = manage.forge.issueUrl?.(String(n));
  } catch {
    url = undefined;
  }
  const okOut = finish(200, String(n), true, unrestricted ? t(`已创建议题 #${n}；当前不限范围，only.txt 保持未写。`, `Issue #${n} created; the scope is currently unlimited and only.txt stays unwritten.`) : t(`已创建议题 #${n}，并追加进 .sandcastle/only.txt。`, `Issue #${n} created and appended to .sandcastle/only.txt.`), text);
  return { ...okOut, body: { ...okOut.body, number: n, ...(url === undefined ? {} : { url }), ...(unrestricted ? { unrestricted: true } : {}) } };
};

/**
 * 一次写操作（#685 验收标准 1、2）：校验顺序 Origin → nonce → 参数格式 → 结果函数（#1058 起的 scope 没有路径
 * 参数，名单在表单里、在 handleScope 里校验）。Origin 必须等于
 * `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（照 hostOk 的写法），缺失也算不等；nonce 过 deps.nonces
 * 的 take（一次性、5 分钟）；参数先 decodeURIComponent 再过 safeDelivery 同款正则，格式不对回 400。三道门全过才调
 * CLI 同款的结果函数写文件（cancel / retry / resume 带 source: "console"）。返回 {ok, message}，message 过脱敏、
 * 截 200 字，同一份进响应和操作日志（被拒的也记一行）。limits-clear 的判定与文案全在 clearLimitsResult（#1285 起
 * 已到期的记录也清得掉、面板上点过期行得到与表格一致的「已清掉…」，ok 照实返回、不再改写）。
 * One write action (#685 acceptance 1, 2): the check order is Origin → nonce → parameter format → result function.
 * The Origin must equal `http://127.0.0.1:<port>` or `http://localhost:<port>` (following hostOk), a missing one
 * counts as unequal; the nonce goes through deps.nonces' take (one-time, 5 minutes); parameters are decodeURIComponent'd
 * then checked against safeDelivery's regex, 400 on bad format. Only past all three gates does the CLI's own result
 * function run and write (cancel / retry / resume with source: "console"). Returns {ok, message}, the message
 * redacted and capped at 200 chars, the same text going into the response and the action log (rejections logged
 * too). A limits-clear's decision and copy live entirely in clearLimitsResult (since #1285 expired records clear
 * too, so clicking clear on an expired row answers the table-consistent "cleared…", ok returned as-is, no rewrite).
 */
export async function handleAction(root: string, call: ActionCall, deps: ActionDeps): Promise<ActionResult> {
  const redact = consoleRedactor(root);
  // 每次操作（含被拒的）记一行；target / message 过脱敏截 200，同一份进日志和响应。 / Every action (rejected ones
  // included) logs one line; the target and message are redacted and capped at 200, the same text in log and response.
  // text 是 #1326 派活的原文一句话：成功失败都随日志留痕（脱敏截 200 在 appendActionLog 一处做），其他动作不传。
  // text is #1326 dispatch's original sentence: kept in the log on success and failure alike (redaction and the
  // 200-cap happen in one place, appendActionLog); other actions never pass it.
  const finish = (status: number, target: string, ok: boolean, message: string, text?: string): ActionResult => {
    const clean = cut(redact(message));
    appendActionLog(root, { at: new Date().toISOString(), action: call.action, target: cut(redact(target)), ok, message: clean, ...(text === undefined ? {} : { text }) });
    return { status, body: { ok, message: clean } };
  };
  if (call.origin !== `http://127.0.0.1:${deps.port}` && call.origin !== `http://localhost:${deps.port}`) {
    return finish(403, "", false, t("Origin 不是本控制台的地址，请求被拒。", "The Origin is not this console's address; the request was refused."));
  }
  if (call.nonce === undefined || !deps.nonces.take(call.nonce)) {
    return finish(403, "", false, t("一次性 nonce 缺失、无效或已用过，请求被拒。", "The one-time nonce is missing, invalid or already used; the request was refused."));
  }
  // 人工决定与暂停 / 恢复（#1004、#1057）、放行受保护 PR（#1059）：议题号（放行是 PR 号，同一套校验）不合格
  // 400；没接上 manage 依赖（项目配置或身份取不到）503；decide 的其余在 handleDecide、暂停 / 恢复的其余在
  // handleIssuePause、放行的其余在 handleAllowProtected。
  // The manual decision and pause / resume (#1004, #1057) and allowing a protected PR (#1059): a malformed issue
  // number (for allow, the PR number — the same check) 400; manage deps missing (project config or identity
  // unreadable) 503; decide's rest lives in handleDecide, pause / resume's in handleIssuePause, allow's in
  // handleAllowProtected.
  if (call.action === "decide" || call.action === "issue-pause" || call.action === "issue-unpause" || call.action === "allow-protected") {
    const target = decodeIssueNumber(call.rawTarget ?? "");
    if (target === null) {
      return finish(400, "", false, t("参数格式不对。", "Bad parameter format."));
    }
    if (deps.manage === undefined) {
      if (call.action === "decide") {
        return finish(503, target, false, t("控制台没有接上人工决定（项目配置或身份取不到）。", "The console has no manual decision wired up (the project config or the identity is unreadable)."));
      }
      return finish(503, target, false, t("控制台没有接上议题管理操作（项目配置或身份取不到）。", "The console has no issue management wired up (the project config or the identity is unreadable)."));
    }
    if (call.action === "allow-protected") {
      return handleAllowProtected(call, deps.manage, target, finish);
    }
    if (call.action !== "decide") {
      return handleIssuePause(root, call, deps.manage, target, call.action === "issue-pause", finish);
    }
    return handleDecide(call, deps.manage, target, finish, redact);
  }
  // 设置页保存（#1058）：没有 target 参数（名单在表单里），manage 缺 503，其余在 handleScope。 / The settings
  // page's save (#1058): no target parameter (the list rides in the form), manage missing answers 503, the rest
  // lives in handleScope.
  if (call.action === "scope") {
    if (deps.manage === undefined) {
      return finish(503, SCOPE_TARGET, false, t("控制台没有接上设置页保存（项目配置或身份取不到）。", "The console has no settings-page save wired up (the project config or the identity is unreadable)."));
    }
    return handleScope(root, call, deps.manage, finish);
  }
  // 一句话派活（#1326）：manage 缺 503（redactingForge 都没得包，创建议题无从谈起）；deps.dispatch 不是 true
  // （isLoopback || console.dispatchOnRemote 的结果，server.ts 注入）403——远程暴露的控制台不给一句无凭据的
  // 表单创建议题的口子。预览也过这两道门：三道门之后才有预览，开关关着连预览都不给。
  // One-line dispatch (#1326): manage missing answers 503 (there is no forge to wrap in redactingForge, so no
  // ticket can be created); deps.dispatch not true (the isLoopback || console.dispatchOnRemote verdict, injected
  // by server.ts) answers 403 — a console exposed beyond loopback gets no unauthenticated form-to-issue door.
  // Previews pass these two gates too: the preview lives past the three gates, and with the switch off even the
  // preview is refused.
  if (call.action === "dispatch") {
    if (deps.manage === undefined) {
      return finish(503, "", false, t("控制台没有接上一句话派活（项目配置或身份取不到）。", "The console has no one-line dispatch wired up (the project config or the identity is unreadable)."));
    }
    if (deps.dispatch !== true) {
      return finish(403, "", false, t("一句话派活没有启用：控制台不在本机监听，且没有开启 console.dispatchOnRemote。", "One-line dispatch is not enabled: the console is not listening on loopback and console.dispatchOnRemote is off."));
    }
    return handleDispatch(root, call, deps.manage, deps, finish);
  }
  // 项目经验规则的采纳 / 驳回 / 删除（#1330）：id 是候选的 12 位 hex（服务端生成的形状，不走 decodeSegment，
  // 其他形状一律 400 到不了数据层）；只碰本地两份经验文件，不依赖 manage——没接项目配置的控制台也能用，
  // 绝不 503。修改后采纳的 text 在表单里，清洗（换行压平、脱敏、截断、marker 中和）全在数据层
  // adoptCandidate；四种 not-ok：corrupt 409（fail-closed）、not-found 404、conflict 409、empty 400。
  // 读写抛出的异常（权限、读成目录、写不进等）在这里接住回 500 并经 finish 记审计日志（验收标准 2，照
  // handleScope）；adopt / delete 先写 lessons.md 再写候选，抛错时 lessons.md 可能已经改了，文案请人核对。
  // The lesson rules' adopt / reject / delete (#1330): the id is a candidate's 12 hex chars (a server-generated
  // shape, not decodeSegment — anything else is 400 before the data layer); these only touch the two local lesson
  // files and need no manage — a console without a project config can still use them, never 503. A modified
  // adopt's text rides in the form, and its cleaning (newlines flattened, redaction, clip, marker neutralization)
  // lives entirely in the data layer's adoptCandidate; the four not-ok reasons: corrupt 409 (fail-closed),
  // not-found 404, conflict 409, empty 400. A read or write throw (permissions, a directory in place of a file,
  // unwritable…) is caught here as a 500 and logged through finish (acceptance criterion 2, like handleScope);
  // adopt / delete write lessons.md before the candidates, so on a throw lessons.md may already have changed —
  // the message asks for a check.
  if (call.action === "lesson-adopt" || call.action === "lesson-reject" || call.action === "lesson-delete") {
    const id = /^[0-9a-f]{12}$/.test(call.rawTarget ?? "") ? call.rawTarget! : null;
    if (id === null) {
      return finish(400, "", false, t("参数格式不对。", "Bad parameter format."));
    }
    const form = call.action === "lesson-adopt" && call.form !== undefined ? new URLSearchParams(call.form) : undefined;
    const text = form !== undefined && form.has("text") ? form.get("text") ?? "" : undefined;
    let out: LessonWriteResult;
    try {
      out = runLessonWrite(root, call.action, id, text, redact);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return finish(500, id, false, t(`项目经验规则没写成（lessons.md 可能已经写入，请核对后再操作）：${message}`, `The lesson rule write failed (lessons.md may already have been written; check it before retrying): ${message}`));
    }
    const reply = lessonReply(call.action, id, out);
    return finish(reply.status, id, out.ok, reply.message);
  }
  const target: string | null = call.action === "limits-clear" && call.rawTarget === undefined ? "all" : decodeSegment(call.rawTarget ?? "");
  if (target === null) {
    return finish(400, "", false, t("参数格式不对。", "Bad parameter format."));
  }
  let out: { ok: boolean; message: string };
  switch (call.action) {
    case "cancel":
      out = requestCancel(root, target, { source: "console" });
      break;
    case "retry":
      out = requestRetryResume("retry", root, target, { source: "console" });
      break;
    case "resume":
      out = requestRetryResume("resume", root, target, { source: "console" });
      break;
    case "limits-clear":
      // #1285 起 clearLimits 连已到期的记录一起清：ok:true 的「已清掉…」和限额表一致；ok:false 只剩「档案确实
      // 没有记录」一种（过期不再是），不再改写、ok 照实返回。 / Since #1285 clearLimits takes expired records too:
      // ok:true's "cleared…" matches the limits table, and ok:false only remains for "the profile has no record at
      // all" (expiry is no longer a case) — no rewrite, ok returned as-is.
      out = clearLimitsResult(root, call.rawTarget === undefined ? undefined : target);
      break;
  }
  return finish(200, target, out.ok, out.message);
}

/**
 * 往 .sandcastle/logs/console-actions.jsonl 追加一行（#685 验收标准 3）：写前建目录（recursive），target 和
 * message 截 200 字并过 consoleRedactor(root)；#1326 的 dispatch 行多带 text（原文一句话，同一套脱敏截 200）。
 * 被拒的请求也记——但这里只碰日志文件，.sandcastle/logs/requests/
 * 只有三道门全过后的结果函数才会建。写失败抛给调用方（handleAction 里接住回 500，不让服务崩）。
 * Appends one line to .sandcastle/logs/console-actions.jsonl (#685 acceptance 3): the directory is created first
 * (recursive), the target and message capped at 200 chars and put through consoleRedactor(root); a #1326 dispatch
 * line carries the extra text (the original sentence, the same redaction and 200-cap). Rejected requests
 * are logged too — but this only touches the log file; .sandcastle/logs/requests/ is only ever created by the result
 * functions past all three gates. A failed write throws to the caller (caught in handleAction for a 500, never
 * crashing the server).
 */
export function appendActionLog(root: string, entry: { at: string; action: string; target: string; ok: boolean; message: string; text?: string }): void {
  const file = join(root, ACTION_LOG_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const redact = consoleRedactor(root);
  // text 是派活的原文（#1326）：与其他字段同一套脱敏截 200；缺席时不多出键，老动作的行保持原形。
  // text is the dispatch sentence (#1326): the same redaction and 200-cap as the other fields; when absent no key is
  // added and the older actions' lines keep their shape.
  appendFileSync(file, `${JSON.stringify({ at: entry.at, action: entry.action, target: cut(redact(entry.target)), ok: entry.ok, message: cut(redact(entry.message)), ...(entry.text === undefined ? {} : { text: cut(redact(entry.text)) }) })}\n`);
}
