// 控制台服务（sandpipe ui，ADR 0018）：独立进程、只绑 127.0.0.1、node:http 不加依赖。
// 鉴权照预览网关（src/sandbox/preview.ts 的 GATEWAY_SOURCE）：启动时生成 token，带 ?token= 的请求换成
// HttpOnly / SameSite=Strict 的 cookie 后 302 回去掉 token 的地址，之后一律凭 cookie；不设 Max-Age——
// token 在进程存活期间一直有效。所有路由（/、/events、/api/*、未知路径）都先过鉴权：读路由（页面、/events、
// GET /api/nonce）没过一律 401，写路由（POST /api/*，#685）没过一律 403 且带 ?token= 也不换 cookie——写操作
// 不该被一个能猜到 token 的跨站请求顺手发出。Host 头必须指向本机这个端口（127.0.0.1 或 localhost），防
// DNS rebinding，不符合 403。写操作还要过 actions.ts 的 Origin 与一次性 nonce 两道门，GET 永远不写文件。
// cookie 名带端口 sandpipe_ui_<端口>（#1381）：浏览器的 cookie 不分端口，同机开两个项目各一个控制台时都叫
// sandpipe_ui 会互相顶掉；带上端口后各认各的。监听成功后写运行记录 .sandcastle/logs/console.json（pid、端口、
// 启动时间，不含 token；console-record.ts），工厂总览据此给在跑的项目卡带 consoleUrl，close() 时只删自己的。
// #1004 起另有 /api/stuck/:issue 读路由（弹窗取卡住原因与选项，凭 cookie）和 /api/decide/:issue 写路由
// （表单提交人工决定），#1057 起再有 /api/issue-pause|issue-unpause/:issue 写路由（暂停 / 恢复议题，同一套
// 表单与防护），写路由的请求体限长 8 KB（#1326 把 4 提到 8：派活的正文带草稿议题全文）、超限回 413 并断开；
// #1125 起另有 /api/infra/ci 读路由（运行环境页的
// CI 块，按需现算、服务端缓存 60 秒、?refresh=1 重拉）；#1326 起再有 /api/dispatch 写路由（一句话派活，
// SSE 帧带 dispatch 开关，本机监听或 console.dispatchOnRemote 开启时才启用）。
// --port 指定的端口被占用时打一句提示、退出码 1。GET /events 是 SSE：连上推一次，之后每 2 秒推一次快照
// （先 JSON 序列化再整串过脱敏），连接断开清掉自己的定时器，close() 结束全部连接。
// The console server (sandpipe ui, ADR 0018): its own process, bound to 127.0.0.1 only, node:http with no extra
// dependencies. Auth follows the preview gateway (GATEWAY_SOURCE in src/sandbox/preview.ts): a token is minted at
// startup, a request carrying ?token= gets a HttpOnly / SameSite=Strict cookie and a 302 back to the address with
// the token stripped, and everything after rides on the cookie; no Max-Age — the token lasts while the process
// lives. Every route (/, /events, /api/*, unknown paths) passes auth first: reads (the page, /events, GET
// /api/nonce) get 401 otherwise, writes (POST /api/*, #685) get 403 — and a ?token= on a write never mints a
// cookie either, so a cross-site request that merely guessed the token cannot fire a write on the way. The Host
// header must name this local port (127.0.0.1 or localhost) to guard against DNS rebinding, 403 otherwise. A write
// still has to pass actions.ts's Origin and one-time-nonce gates; GET never writes files. The cookie name carries
// the port, sandpipe_ui_<port> (#1381): browser cookies ignore the port, so with one console per project on one
// machine a shared sandpipe_ui would overwrite itself; with the port each console honors its own. Once listen
// succeeds the run record .sandcastle/logs/console.json is written (pid, port and start time, never the token;
// console-record.ts), the factory overview reads it to give a running project's card its consoleUrl, and close()
// removes only its own.
// #1004 adds the /api/stuck/:issue read route (the popup's stuck reason and options, riding on the cookie) and the /api/decide/:issue
// write route (a manual decision submitted as a form); #1057 adds the /api/issue-pause|issue-unpause/:issue write
// routes (pause / resume an issue, same form and guards); write-route bodies are capped at 8 KB (raised from 4 by
// #1326 — a dispatch's body carries the full draft issue) — over it, 413 and
// cut; #1125 adds the /api/infra/ci read route (the infra page's CI block, computed fresh on demand and cached
// server-side for 60 seconds, ?refresh=1 re-pulls); #1326 adds the /api/dispatch write route (one-line dispatch,
// whose switch rides every SSE frame as dispatch, enabled on a loopback listen or with console.dispatchOnRemote on).
// A --port already taken answers with one line and exit code 1. GET /events is SSE: one push on connect, then one
// every 2 seconds (JSON-serialized, then the whole string through redaction), each connection clearing its own timer
// on disconnect, and close() ends them all.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { createNonces, decodeIssueNumber, handleAction, matchApiRoute, resolveAllowTarget, settingsSnapshot, type ActionName, type ManageDeps } from "./actions.ts";
import { latestStuck, stuckLogins, stuckPhase } from "./stuck.ts";
import { consolePage, CONSOLE_FAVICON_SVG } from "./page.ts";
import { consoleRedactor, setConsoleNotifyKeys } from "./redact.ts";
import { dispatchEnabled } from "./dispatch.ts";
import { consoleSnapshot } from "./snapshot.ts";
import { emptyTimeline, readTimelineInput, timelineFor } from "./timeline.ts";
import { emptyTrends, readTrendsInput, trendsFor } from "./trends.ts";
import { emptyFactory, factoryFor } from "./factory.ts";
import { removeConsoleRecord, writeConsoleRecord } from "./console-record.ts";
import { projectsFile, readProjects } from "../projects.ts";
import { backendOf, collectInfraEnv, podmanTimed, type InfraBackend, type InfraEnv } from "./infra-env.ts";
import { ciCache, collectCi, execRun, type CiConfig, type InfraCi } from "./infra-ci.ts";
import { isStaleRecord, runningDeliveries, stripOwner } from "./run-panel.ts";
import { boardFor } from "./board.ts";
import { ciDrift } from "./ci-drift.ts";
import { boardRules, type BoardRule } from "./rules.ts";
import { readMerges } from "../metrics.ts";
import { ciWaitingOf } from "./infra-slots.ts";
import type { Podman } from "../sandbox/services.ts";
import { leaseValid, readLease } from "../lease.ts";
import { runLockPath } from "../lifecycle.ts";
import { MAX_BYTES, readEvents, type FailureEvent } from "../events.ts";
import { logTail } from "./log-tail.ts";
import { repoWebBase } from "./queue-panel.ts";
import { todoPanel, type TodoState } from "./todo-panel.ts";
import { depsPanelFor, type DepsState } from "./deps-panel.ts";
import { sandcastleEnv } from "../models.ts";
import { bodiesBy, type Forge } from "../forge.ts";
import { parseReviewed } from "../resume-state.ts";
import { loadProject, type Project } from "../profile.ts";
import { readNotifyUrl } from "../notify.ts";
import { notifyEnvKeys, type ResolvedNotifyTarget } from "../notify-targets.ts";
import { redactingForge } from "../redact.ts";
import { rawScope, resolveScope, type Scope } from "../scope.ts";
import { newToken } from "../sandbox/preview.ts";
import { gatherTodoInput, type StuckMark } from "../todo.ts";
import { setTermLanguage, t } from "../term.ts";
import { flagValue } from "../cli-args.ts";
import { e2eGateWarning } from "../doctor.ts";
import { detectProject } from "../detect.ts";

/** SSE 推送间隔。 / The SSE push interval. */
const SSE_INTERVAL_MS = 2_000;
/** 写路由请求体的限长（#1004，#1326 从 4 KB 提到 8 KB：派活的 body 带草稿议题全文，4 KB 会把正常的一句话拒在门外）：超过就算滥用，回 413 并断开。 / The write-route body cap (#1004, raised from 4 KB to 8 KB by #1326 — a dispatch's body carries the full draft issue, and 4 KB would shut out a normal sentence): anything over it is abuse — 413 and cut. */
const BODY_LIMIT_BYTES = 8192;
/**
 * 会话 cookie 名的前缀，全名带端口：sandpipe_ui_<端口>（#1381）。浏览器的 cookie 不分端口，同机开两个项目各一个
 * 控制台时同一个名字会互相顶掉（后登录的把先登录的挤出去）；带上端口后各认各的。预览网关的是 sandpipe_preview，
 * 前缀就分开，不会互相盖。
 * The session cookie name's prefix; the full name carries the port: sandpipe_ui_<port> (#1381). Browser cookies
 * ignore the port, so with one console per project on one machine a single name would overwrite itself (the later
 * login pushing out the earlier); with the port each console honors its own. The preview gateway's is
 * sandpipe_preview, a separate prefix, so the two never collide.
 */
const COOKIE = "sandpipe_ui";
/** 本控制台的 cookie 全名：前缀加监听端口。 / This console's full cookie name: the prefix plus the listening port. */
const cookieName = (port: number): string => `${COOKIE}_${port}`;
/** /api/infra 的缓存时长（#1121）：打开 #/infra 才按需调用，podman 一轮要起好几个进程，10 秒内的请求回同一份。 / The /api/infra cache duration (#1121): fetched on demand only while #/infra is open, and one podman round spawns several processes, so requests within 10 seconds share one answer. */
const INFRA_CACHE_MS = 10_000;

/** sha256 后先比长度再 timingSafeEqual（照 GATEWAY_SOURCE 的 ok）。 / sha256 first, then a length compare before timingSafeEqual (following GATEWAY_SOURCE's ok). */
const tokenOk = (tok: string | undefined, hash: string): boolean => {
  if (!tok || !hash) return false;
  const a = Buffer.from(createHash("sha256").update(tok).digest("hex"));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * 从 Cookie 头取指定名字的 cookie 值（name 只会是 cookieName 拼出来的「前缀_端口」，不含正则元字符）。
 * 浏览器对同一个 host 会把它记的所有 cookie 一起发来，其中可能有别的端口的 sandpipe_ui_<端口>：靠名字里
 * 的端口只挑自己那一枚，别人的 token 顶不掉、也不认。
 * Reads the value of the named cookie out of the Cookie header (name is only ever cookieName's "prefix_port", which
 * carries no regex metacharacters). For one host the browser sends every cookie it remembers, possibly including
 * another port's sandpipe_ui_<port>: the port in the name picks out only this console's own, so another console's
 * token neither displaces it nor gets honored.
 */
const cookieOf = (header: string | undefined, name: string): string | undefined => {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(header ?? "");
  return m ? m[1] : undefined;
};

/** Host 头必须指向本机这个端口（DNS rebinding 防线）。 / The Host header must name this local port (the DNS-rebinding guard). */
const hostOk = (header: string | undefined, port: number): boolean =>
  header === `127.0.0.1:${port}` || header === `localhost:${port}`;

/** 是不是写路由（POST 打到四个写操作之一）：鉴权层据此区分 401（读路由）和 403（写路由）。 / Whether this is a write route (a POST hitting one of the four write actions): the auth layer tells 401 (read routes) from 403 (write routes) by it. */
const writeRoute = (pathname: string, method: string | undefined): boolean => method === "POST" && matchApiRoute(pathname)?.kind === "action";

/** 单值化一个请求头：多值（node 拼成的数组）算没带，fail-closed。 / Narrows a request header to one value: multi-valued (node's array) counts as absent, fail-closed. */
const headerOne = (v: string | string[] | undefined): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * 限长读一个写路由的请求体（#1004）：累计超过 limit 就回 null（调用方回 413 并断开），读满返回整串 utf8。
 * 连接出错按空串算（校验层会回 4xx），不让读挂死。
 * Reads a write route's body up to the limit (#1004): past limit cumulatively it answers null (the caller replies 413
 * and cuts the connection), a full read resolves the whole utf8 string. A broken connection resolves to "" (the
 * validation layer answers 4xx) so the read never hangs.
 */
const readBody = (req: IncomingMessage, limit: number): Promise<string | null> =>
  new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });

/** 一个 SSE 客户端：响应和它自己的推送定时器。 / One SSE client: the response plus its own push timer. */
type Client = { res: ServerResponse; timer: NodeJS.Timeout };

/** 设置页通知行（#1060）的形状：变量名与布尔而已；secretEnv / hasSecret 只在目标配了签名密钥时出现。 / The settings-page notify row's (#1060) shape: variable names and booleans; secretEnv / hasSecret appear only when the target configures a signing secret. */
type NotifySettingsRow = {
  format: ResolvedNotifyTarget["format"];
  env: string;
  minLevel: ResolvedNotifyTarget["minLevel"];
  hasUrl: boolean;
  secretEnv?: string;
  hasSecret?: boolean;
};

/**
 * 设置页的只读通知目标（#1060）：每个目标给 format、env 变量名、minLevel 和「env 现在有没有值」——值本身经
 * readNotifyUrl 读出来只为判断有无，绝不进返回值；配了 secretEnv 的目标附 secretEnv 变量名与 hasSecret 同款
 * 布尔。凭据的口径照设计文档 §7：只写变量名和「已设置 / 未设置」。root 必须显式传（readNotifyUrl 缺省会读
 * 进程 cwd，控制台的 root 才是 .sandcastle/.env 的落点）。
 * The settings page's read-only notify targets (#1060): each target gives its format, env variable name, minLevel
 * and whether the env currently holds a value — the value itself passes through readNotifyUrl only for that
 * presence check and never enters the result; a target with a secretEnv also carries the secretEnv variable name
 * and the same-style hasSecret boolean. The credential rule follows the design doc's §7: variable names and
 * "set / unset" only. root must be passed explicitly (readNotifyUrl defaults to the process cwd; the console's
 * root is where .sandcastle/.env actually lives).
 */
const notifySettings = (root: string, targets: ResolvedNotifyTarget[]): NotifySettingsRow[] =>
  targets.map((t) => ({
    format: t.format,
    env: t.env,
    minLevel: t.minLevel,
    hasUrl: readNotifyUrl(t.env, root) !== undefined,
    ...(t.secretEnv ? { secretEnv: t.secretEnv, hasSecret: readNotifyUrl(t.secretEnv, root) !== undefined } : {}),
  }));

/**
 * 控制台的启动警告（#1410）：项目有页面但门槛没跑浏览器 e2e 那句，和 doctor 的「浏览器 e2e」一项、sandpipe run 的启动警告
 * 同一个函数（e2eGateWarning）、同一句文案，总览页顶部画成横幅。ui() 启动时算一次交给 startConsole，不进每 2 秒的快照。
 * 文案取当前终端语言（ui() 先按项目配置设好）。算不出结论就当没有警告、不往外抛：探测只读本地文件，但目录没了会抛；
 * gate.script 是用户代码，抛错在 e2eGateWarning 里算 skip——控制台不因为一句提醒起不来。
 * The console's startup warnings (#1410): the pages-without-browser-e2e line from the same function as doctor's
 * "Browser e2e" row and sandpipe run's startup warning (e2eGateWarning), the same text, drawn as a banner atop
 * the overview. ui() computes it once at startup and hands it to startConsole; never in the 2-second snapshot.
 * The text is in the current terminal language (ui() sets it from the project config first). No verdict counts as
 * no warning and nothing is thrown out: detection only reads local files but throws on a missing directory, and
 * gate.script is user code whose throw e2eGateWarning counts as a skip — a reminder never keeps the console from starting.
 */
export function startupWarnings(project: Project, root: string): string[] {
  try {
    const gate = e2eGateWarning(project, detectProject(root));
    return gate.kind === "warn" ? [gate.text] : [];
  } catch {
    return [];
  }
}

/**
 * 起控制台服务（测试在进程内直接调，用 port: 0 拿随机端口）。todo 传待办面板（ui 建，测试传假的）时快照带上
 * 它的缓存 state——只读缓存，绝不在这里碰平台；deps 同款带依赖面板的缓存（#1066）；不传时不带对应键，行为和
 * 原来一样。now 只注入 nonce 表的时钟（测试验过期用）。快照另带 board 字段（#1302）：boardFor 把在跑交付、
 * 队列面板、待办 / 依赖图缓存、merges.jsonl 与 events.jsonl 归成五列看板（见 board.ts），随快照每 2 秒下发。
 * decide（#1004，ui 建好交进来，测试传假的）接上人工决定：POST /api/decide/:issue 过
 * handleAction 的三道门后发决定评论、摘 stuck / ready-for-human，GET /api/stuck/:issue 返回卡住原因与选项；
 * #1057 起同一份依赖（改名 manage）再接 POST /api/issue-pause/:issue（摘 picked 标签，表单 cancel=1 时按
 * runningDeliveries 查到的交付 id 取消在跑交付）与 POST /api/issue-unpause/:issue（加回 picked 标签）——
 * 没传时这些路由回 503。GET /api/settings 的响应并进 notify 只读行（#1060，notifySettings 只给变量名与布尔；
 * notify 没传时是空数组）。POST /api/* 的写操作交给 actions.ts 的 handleAction（Origin + 一次性 nonce 两道门在那边，
 * nonce 表放在这里的闭包里；decide、暂停 / 恢复、scope 与 dispatch 的请求体限长 8 KB、要表单类型，其余写路由
 * 照旧丢弃）；GET /api/nonce 只发
 * nonce、不写文件。#1121 起另有可选 infra { backend, podman }：GET /api/infra 按需回运行环境页的沙箱与服务
 * （backend 由 ui() 从项目配置判一次、podman 用异步执行器；回答在闭包里缓存 10 秒，now 拨这个钟），不传时
 * backend 视为「未知」。#1125 起另有可选 ci（CiConfig）：GET /api/infra/ci 按需回运行环境页的 CI 块（collectCi
 * 同步调 gh / glab，闭包里缓存 60 秒、?refresh=1 重拉），没传时整块回 unknown——fail-closed，不装成正常。
 * #1321 起另有可选 projectsFile（本机项目登记文件路径，缺省 projectsFile(process.env)）：GET /api/factory
 * 按需回工厂总览，请求时逐个项目现算（factory.ts 只读本机文件，不跑 git、不访问网络、不进 SSE）。
 * #1326 起另有可选 dispatchOnRemote（console.dispatchOnRemote）、dispatchHost（只给测试注入的假监听地址）与
 * onlyEnv（范围环境变量，缺省 process.env.SANDCASTLE_ONLY）：
 * 启用判定是 dispatchEnabled(dispatchHost ?? host, dispatchOnRemote)（console/dispatch.ts），同一个结果既进每帧
 * SSE 的 dispatch 键、也进 handleAction 的 deps.dispatch（POST /api/dispatch 的第三道门，关着回 403）；
 * #1341 起另有可选 rules：GET /api/rules 回看板规则卡——从项目配置推出的当前生效放行规则条目。闭包由 ui()
 * 接线（loadProject(undefined, { fresh: true }) 再 boardRules 过控制台脱敏）：每次请求都重读配置，改了配置
 * 刷新页面就跟着变；不传时接口回 503——fail-closed，不能让页面把「没接上」读成「没有规则」。
 * 两处同源，不会出现帧说开、接口说关。
 * #1410 起另有可选 warnings（启动警告，字符串数组）：ui() 读到项目配置后用 startupWarnings 算一次交进来（项目有页面
 * 但门槛没跑浏览器 e2e 那句，和 doctor 同一个函数），每帧原样带在 warnings 键里、整串照旧过脱敏——只在启动时探测一次，
 * 不进每 2 秒的快照；不传时是空数组，总览页不出警告横幅。
 * 返回打印给用户的链接（token 只在这里出现一次）、实际绑到的地址和端口、在连的 SSE 数
 * （测试观察断开清理用）和 close()；listen 失败（端口被占用等）reject 给 ui() 接住；close() 结束全部 SSE、
 * 清掉定时器、停掉监听并关掉面板的定时器，ui() 在 SIGINT 里调它。
 * Starts the console (tests call it in-process, with port: 0 for a random port). With todo — the to-do panel (built
 * by ui, a fake in tests) — the snapshot carries its cached state, cache reads only, the platform is never touched
 * here; deps does the same for the deps panel's cache (#1066); without either the snapshot has no matching key and
 * behaves exactly as before. now only injects the nonce table's clock
 * (tests checking expiry). The snapshot also carries a board field (#1302): boardFor folds the running deliveries,
 * the queue panel, the to-do / deps caches, merges.jsonl and events.jsonl into a five-column board (see board.ts),
 * pushed with the snapshot every 2 seconds. decide (#1004, built by ui, a fake in tests) wires the manual decision: POST
 * /api/decide/:issue posts the decision comment and removes stuck / ready-for-human past handleAction's three gates,
 * GET /api/stuck/:issue answers the stuck reason and options; since #1057 the same deps (renamed manage) also wire
 * POST /api/issue-pause/:issue (removes the picked label; with the form's cancel=1 it cancels running deliveries by
 * the ids runningDeliveries found) and POST /api/issue-unpause/:issue (adds the picked label back) — without it
 * those routes answer 503. GET /api/settings's response merges in the read-only notify rows (#1060,
 * notifySettings handing over variable names and booleans only; an empty array when notify is absent). POST /api/* writes
 * go to actions.ts's handleAction (the Origin and one-time-nonce gates live there, the nonce table in this closure;
 * decide's, pause / resume's, scope's and dispatch's bodies are capped at 8 KB and must be a form, other write routes
 * still drain and
 * drop it); GET /api/nonce
 * issues a nonce and writes nothing. #1121 adds the optional infra { backend, podman }: GET /api/infra answers
 * the infra page's sandboxes and services on demand (the backend judged once by ui() from the project config,
 * podman the async executor; the answer is cached in this closure for 10 seconds, now winding that clock), and
 * without infra the backend reads as unknown. #1125 adds the optional ci (CiConfig): GET /api/infra/ci answers
 * the infra page's CI block on demand (collectCi calling gh / glab synchronously, cached in this closure for 60
 * seconds with ?refresh=1 re-pulling), and without ci the whole block answers unknown — fail-closed, never
 * looking normal. #1321 adds the optional projectsFile (the local project registry's path, defaulting to
 * projectsFile(process.env)): GET /api/factory answers the factory overview on demand, computed fresh per
 * request project by project (factory.ts only reads local files — no git, no network, never in the SSE).
 * #1326 adds the optional dispatchOnRemote (console.dispatchOnRemote), dispatchHost (a fake listen address,
 * tests only) and onlyEnv (the scope's variable, defaulting to process.env.SANDCASTLE_ONLY): the enabled verdict
 * is dispatchEnabled(dispatchHost ?? host, dispatchOnRemote)
 * (console/dispatch.ts), one result feeding both every frame's dispatch key and handleAction's deps.dispatch
 * (POST /api/dispatch's third gate, 403 while off) — one source, so the frame and the endpoint can never
 * disagree. #1341 adds the optional rules: GET /api/rules answers the board's rules card — the effective merge
 * rules derived from the project config. The closure is wired in ui() (loadProject(undefined, { fresh: true })
 * then boardRules over the console's redactor): the config re-reads on every request, so a rewrite follows on
 * refresh; without rules the endpoint answers 503 — fail-closed, the page must not read "unwired" as "no rules".
 * #1410 adds the optional warnings (startup warnings, an array of strings): ui() computes them once with
 * startupWarnings after reading the project config (the pages-without-browser-e2e line, the same function as
 * doctor's) and hands them in; every frame carries them verbatim under the warnings key, the whole string redacted
 * as usual — detection runs once at startup, never in the 2-second snapshot; absent, it's an empty array and the
 * overview shows no warning banner.
 * Returns the link printed for the user (the token shows up only
 * there), the
 * address and port actually bound, the live SSE count (tests watch it to check disconnect cleanup) and close();
 * listen failures (a taken port and the like) reject for ui() to catch; close() ends every SSE connection, clears
 * the timers, stops the listener and closes the panel's timer too — ui() calls it from SIGINT.
 */
export async function startConsole(o: { root: string; port?: number; todo?: { state(): TodoState; close(): void }; deps?: { state(): DepsState; close(): void }; now?: () => number; maxParallel?: number; pollIntervalMs?: number; manage?: ManageDeps; notify?: ResolvedNotifyTarget[]; infra?: { backend: InfraBackend; podman?: Podman }; ci?: CiConfig; projectsFile?: string; dispatchOnRemote?: boolean; dispatchHost?: string; onlyEnv?: string; rules?: () => Promise<BoardRule[]>; warnings?: string[] }): Promise<{ url: string; host: string; port: number; sseClients(): number; close(): Promise<void> }> {
  const { token, hash } = newToken();
  // nonce 表在闭包里（#685）：页面每次操作前 GET /api/nonce 取一个新的一次性 nonce。 / The nonce table lives in
  // the closure (#685): the page fetches a fresh one-time nonce from GET /api/nonce before each action.
  const nonces = createNonces(o.now);
  // 快照的每个字符串都要过脱敏：gateTail 每行在序列化前进一遍（秘密值带引号、反斜杠、换行时整串替换匹配不上），
  // 整串 JSON 序列化之后再过一遍兜底。 / Every string in the snapshot goes through redaction: gateTail passes line by
  // line before serialization (a secret with quotes, backslashes or newlines never matches after the whole-string
  // pass), then the whole JSON-serialized string goes through once more as the second layer.
  const redact = consoleRedactor(o.root);
  // /api/infra 的 10 秒缓存（#1121）：{ at, value } 存最终脱敏后的响应串，缓存期内 byte 级原样回。
  // The /api/infra 10-second cache (#1121): { at, value } keeps the final redacted response string, answered
  // byte-identical within the window.
  let infraCache: { at: number; value: string } | null = null;
  // /api/infra/ci 的 60 秒缓存（#1125）：infra-ci.ts 的 ciCache 存 collectCi 的结构化结果，缓存期内序列化结果
  // byte 级一致；?refresh=1 走 refresh 跳过缓存重拉。
  // The /api/infra/ci 60-second cache (#1125): infra-ci.ts's ciCache keeps collectCi's structured result,
  // serialized byte-identical within the window; ?refresh=1 passes refresh to skip the cache and re-pull.
  const ciStore = ciCache();
  // 队列面板的 issue 链接前缀启动时算一次（解析本地 git remote，不连平台）；不能每 2 秒跑一次 git。
  // The queue panel's issue-URL prefix is computed once at startup (parsing the local git remote, never the
  // platform); git must not run every 2 seconds.
  const webBase = repoWebBase(o.root);
  // host / port 在 listen 之后才知道实际值（--port 0 或不传时随机分配）；line() 与 serveAction 的闭包只在
  // listen 之后才会被调用（SSE 推帧、写请求都晚于 listen），这里先声明、listen 后赋值——#1326 的 dispatch
  // 启用判定与 actions.ts 的 Origin 门用的就是它们。
  // host / port only hold their real values after listen (a random one with --port 0 or nothing); the line() and
  // serveAction closures only ever run after listen (SSE pushes and write requests both come later) — declared
  // here, assigned after listen, and used by both #1326's dispatch verdict and actions.ts's Origin gate.
  let host = "127.0.0.1";
  let port = 0;
  // 一句话派活的启用判定（#1326，console/dispatch.ts 的 dispatchEnabled）：本机监听就算启用，否则看
  // console.dispatchOnRemote。dispatchHost 只给测试注入假监听地址（真实流程不传，用的就是绑到的 host）。
  // 同一个结果既进每帧 SSE 的 dispatch 键、也进 handleAction 的 deps.dispatch，两处永远一致。
  // One-line dispatch's enabled verdict (#1326, dispatchEnabled in console/dispatch.ts): a loopback listen counts
  // as enabled, otherwise console.dispatchOnRemote decides. dispatchHost injects a fake listen address for tests
  // only (the real run never passes it, so the bound host is used). One result feeds both every frame's dispatch
  // key and handleAction's deps.dispatch — always in agreement.
  const dispatchOn = (): boolean => dispatchEnabled(o.dispatchHost ?? host, o.dispatchOnRemote);
  // maxParallel 透传给快照（状态条「运行中 N / max」用；没传 = 读不到项目配置，页面显示 —）。
  // pollIntervalMs 也透传（队列快照的过期阈值 = 2 个调度周期，#1183；没传 = 读不到项目配置，按兜底周期 20
  // 分钟算）。
  // maxParallel passes through to the snapshot (for the strip's "running N / max"; absent = the project config
  // couldn't be read, the page shows —). pollIntervalMs rides along too (the queue snapshot's staleness threshold
  // = two poll intervals, #1183; absent = the project config couldn't be read, the 20-minute fallback period
  // applies).
  // deps.state() 一帧只调一次（#1184 之二）：同一个缓存对象既进快照的队列判定（depsState），也原样进 deps 字段，
  // 两处看到的数据严格一致。 / deps.state() runs once per frame (#1184's part two): the same cached object feeds
  // both the snapshot's queue judgment (depsState) and the deps field verbatim, so both see exactly the same data.
  // 看板（#1302）：boardFor 吃这一帧已读好的数据——快照的在跑交付与队列面板（含交叉核对结果）、待办与依赖图
  // 的缓存 state——加 merges.jsonl 与 events.jsonl（两个读取自己兜底坏文件、不抛），归成五列随快照下发；
  // board 内部已按固定顺序清洗过标题 / 原因，整串 JSON 再过一次 redact（页面拿到的每条字符串都脱过敏）。
  // 时刻用 o.now（测试注入）与快照同一只钟。 / The board (#1302): boardFor eats the data this frame has already
  // read — the snapshot's running deliveries and queue panel (cross-check results included), the to-do and deps
  // panel's cached states — plus merges.jsonl and events.jsonl (both readers absorb broken files themselves,
  // never throwing), folding them into five columns that ride out with the snapshot; the board cleans titles /
  // reasons in the fixed order internally, and the whole JSON string passes one more redact (every string the page
  // gets is redacted). The instant uses o.now (injected in tests), the same clock as the snapshot.
  // #1412 起两份记录先存成局部变量：同一份再给 ciDrift（console/ci-drift.ts）算最近 20 个流水线 PR 里「门槛过、CI 挂」的
  // 条数与比例，随帧的 ciDrift 键下发（只有数字和布尔）——每帧不多读文件。
  // Since #1412 the two files land in locals first: the same copy also feeds ciDrift (console/ci-drift.ts), which
  // counts the "passed the gate but failed CI" PRs among the latest 20 pipeline PRs and ships the counts in the
  // frame's ciDrift key (numbers and a boolean only) — no extra file read per frame.
  const line = (): string => {
    const deps = o.deps?.state();
    const snap = consoleSnapshot(o.root, {}, redact, webBase, o.maxParallel ?? null, o.pollIntervalMs ?? null, deps);
    const todo = o.todo?.state();
    // merges.jsonl 与 events.jsonl 每帧只读这一次：看板（boardFor）与门槛 / CI 的近期一致性（ciDrift）共用同一份。
    // merges.jsonl and events.jsonl are read exactly once per frame here: the board (boardFor) and the gate-vs-CI
    // agreement (ciDrift) share this one copy.
    const merges = readMerges(o.root, MAX_BYTES);
    const events = readEvents(o.root, MAX_BYTES);
    return redact(
      JSON.stringify({
        ...snap,
        // 启动警告（#1410）：ui() 启动时算好的字符串数组，每帧原样带（整串照旧过脱敏）；没传是空数组。
        // Startup warnings (#1410): the array of strings ui() computed at startup, carried verbatim by every frame
        // (the whole string redacted as usual); an empty array when absent.
        warnings: o.warnings ?? [],
        // 门槛与 CI 的近期一致性（#1412）：最近 20 个流水线 PR 里「门槛过、CI 挂」的条数与要不要提示，每帧现算；
        // 页面在 warn 为真时追加进项目警告横幅。
        // Gate-vs-CI agreement (#1412): how many of the latest 20 pipeline PRs passed the gate but failed CI, and
        // whether to warn — computed fresh every frame; the page appends it to the project warning banner when warn is true.
        ciDrift: ciDrift(merges, events),
        board: boardFor({
          running: snap.running,
          queue: snap.queue,
          ...(todo === undefined ? {} : { todo }),
          ...(deps === undefined ? {} : { deps }),
          merges,
          events,
          now: o.now?.() ?? Date.now(),
          redact,
        }),
        ...(todo === undefined ? {} : { todo }),
        ...(deps === undefined ? {} : { deps }),
        // 一句话派活的开关（#1326）：页面据此显示或隐藏派活入口；manage 没接上时接口回 503，一并算关——
        // 与写接口的判定同源（dispatchOn），页面看到的和接口给的永远一致。
        // One-line dispatch's switch (#1326): the page shows or hides the dispatch entry by it; with manage
        // unwired the endpoint answers 503, so that counts as off too — one source (dispatchOn) with the write
        // endpoint's verdict, what the page sees always matching what the endpoint gives.
        dispatch: o.manage !== undefined && dispatchOn(),
      }),
    );
  };
  const clients = new Set<Client>();
  // 写操作成功后立刻给每个 SSE 连接补一帧（#1241）：页面随这一帧立即重画对应面板，不用等下一个 2 秒间隔。
  // 整帧快照只算一次、逐连接写；写不进按断开算，close 事件马上会清定时器。 / After a successful write (#1241)
  // every SSE connection gets a frame at once: the page redraws the panel on that frame instead of waiting out
  // the next 2s interval. The whole-frame snapshot is computed once and written per connection; a failed write
  // counts as gone, and the close event clears the timer right away.
  const pushAll = (): void => {
    const frame = `data: ${line()}\n\n`;
    for (const client of clients) {
      try {
        client.res.write(frame);
      } catch {
        // 写不进就是连接已断，close 事件马上会清定时器。 / A failed write means the connection is gone; the close event clears the timer right away.
      }
    }
  };
  const deny = (res: ServerResponse, status: number, message: string): void => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
    res.end(`${message}\n`);
  };
  const openEvents = (req: IncomingMessage, res: ServerResponse): void => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const push = (): void => {
      try {
        res.write(`data: ${line()}\n\n`);
      } catch {
        // 写不进就是连接已断，close 事件马上会清定时器。 / A failed write means the connection is gone; the close event clears the timer right away.
      }
    };
    push();
    const client: Client = { res, timer: setInterval(push, SSE_INTERVAL_MS) };
    clients.add(client);
    req.on("close", () => {
      clearInterval(client.timer);
      clients.delete(client);
    });
  };
  // 一个写操作请求（#1004）：decide、issue-pause / issue-unpause（#1057）、scope（#1058，设置页保存）与
  // dispatch（#1326，一句话派活）要求表单类型并限长读体（超 8 KB 回 413 并断开，不继续收），其余写路由照旧
  // 丢弃请求体；读完交给 handleAction（Origin + nonce 两道门在那边）。结果函数抛错回 500，不泄堆栈。
  // One write-action request (#1004): decide, issue-pause / issue-unpause (#1057), scope (#1058, the settings
  // page's save) and dispatch (#1326, one-line dispatch) demand the form content type
  // and a bounded body read (over 8 KB answers 413 and cuts the connection instead of keeping it), other write
  // routes still drain and drop the body; the read string goes to handleAction (the Origin + nonce gates live
  // there). A throwing result function answers 500 with no stack leaked.
  const serveAction = async (req: IncomingMessage, res: ServerResponse, action: ActionName, rawTarget?: string): Promise<void> => {
    const cutAfterAnswer = (): void => {
      // 响应发完再断请求连接：先回 413 / 415，客户端收得到结论，超限的请求体也不再收。
      // Cut the request connection once the response is out: the client gets the 413 / 415 first, and the oversized
      // body stops being received.
      res.on("finish", () => req.destroy());
    };
    // 教训接口（#1330）也是表单动作：adopt 的 text 字段在表单里；reject / delete 的表单是空的，但同一道门
    // 挡住非表单的调用方（415 一致，页面代码也照一种方式发）。 / The lesson endpoints (#1330) are form actions
    // too: adopt's text field rides in the form; reject / delete carry an empty form but sit behind the same gate,
    // so non-form callers get the same 415 and the page code posts one way everywhere.
    const formAction = action === "decide" || action === "issue-pause" || action === "issue-unpause" || action === "scope" || action === "allow-protected" || action === "dispatch" || action === "lesson-adopt" || action === "lesson-reject" || action === "lesson-delete";
    if (formAction && !(headerOne(req.headers["content-type"]) ?? "").startsWith("application/x-www-form-urlencoded")) {
      cutAfterAnswer();
      deny(res, 415, t("sandpipe ui：decide、暂停 / 恢复、放行、设置页保存、派活与项目经验规则只收表单（application/x-www-form-urlencoded）", "sandpipe ui: decide, pause / resume, allow, the settings-page save, dispatch and the lesson rules only take a form (application/x-www-form-urlencoded)"));
      return;
    }
    const form = await readBody(req, BODY_LIMIT_BYTES);
    if (form === null) {
      cutAfterAnswer();
      deny(res, 413, t("sandpipe ui：请求体超过 8 KB，已拒收", "sandpipe ui: the request body exceeds 8 KB and was refused"));
      return;
    }
    const out = await handleAction(
      o.root,
      { action, rawTarget, origin: headerOne(req.headers.origin), nonce: headerOne(req.headers["x-sandpipe-nonce"]), form: formAction ? form : undefined },
      // onlyEnv 照 settingsSnapshot 同源（process.env.SANDCASTLE_ONLY，#1058 的口径；onlyEnv 注入给测试换值）：
      // dispatch 的范围预检用。
      // onlyEnv shares settingsSnapshot's source (process.env.SANDCASTLE_ONLY, #1058's reading; the onlyEnv
      // injection swaps it in tests): dispatch's scope pre-check uses it.
      { nonces, port, manage: o.manage, dispatch: dispatchOn(), onlyEnv: o.onlyEnv ?? process.env.SANDCASTLE_ONLY },
    );
    // 写成功就先补帧再回响应（#1241）：页面收到帧立即重画对应面板；失败的写不推，页面留在原状态。
    // 预览不推（#1326）：push:false 的结果（dispatch 预览）没改任何状态，推帧反而打草惊蛇。
    // / A successful write pushes the frame ahead of the response (#1241): the page redraws the panel on
    // receipt; a failed write pushes nothing and the page keeps its state. Previews never push (#1326): a
    // push:false result (a dispatch preview) changed no state, and a frame would only stir the pot.
    if (out.body.ok && out.push !== false) pushAll();
    res.writeHead(out.status, { "content-type": "application/json; charset=utf-8" });
    res.end(`${JSON.stringify(out.body)}\n`);
  };
  // /api/infra 的一轮现算（#1121、#1130）：算出数据并返回最终脱敏后的响应串；结果带 unknown（podman 失败，
  // 连同兜底 catch）不写 infraCache——失败不缓存，podman 或平台恢复后下次请求就能看到，不用等 10 秒
  // （#1125 的 CI 块同口径；#1130 decided 评论的选项 A）。
  // One /api/infra round (#1121, #1130): computes the data and returns the final redacted response string; a
  // result carrying unknown (a podman failure, the backstop catch included) never enters infraCache — failures
  // aren't cached so the next request sees the recovery without waiting out the 10 seconds (the same rule as
  // #1125's CI block; option A of #1130's decided comment).
  const infraRound = async (at: number): Promise<string> => {
    let value: InfraEnv;
    try {
      // 遗留判断的租约有效性（#1122）照 snapshot.ts 的写法现读 run.lock：文件不在或解析不出都按无效
      // （fail-closed——没有租约时共享服务一律算遗留候选）。 / The lease validity for the leftover judgment
      // (#1122) reads run.lock fresh, the way snapshot.ts does: a missing or unparsable file counts as invalid
      // (fail-closed — with no lease every shared service is a leftover candidate).
      let lease: ReturnType<typeof readLease> = null;
      try {
        lease = readLease(readFileSync(runLockPath(o.root), "utf8"), hostname());
      } catch {
        // 文件不在或读不了：没有租约。 / Missing or unreadable file: no lease.
      }
      // 遗留的交付记录（#1138 加 #1161）不算「在跑交付」：isStaleRecord 拿同一份现读的租约与本轮时刻判——
      // owner 记着已失效控制器的（restarted，#1161）与超过 24 小时的（old，#1138）都滤出 running，对应沙箱与
      // worktree 随之按遗留提醒（collectInfraEnv 的口径不变）；判定用的 owner 经 stripOwner 剥掉再往下传。
      // / Leftover delivery records (#1138 plus #1161) no longer count among the "running deliveries":
      // isStaleRecord judges with this same freshly-read lease and this round's moment — an owner recorded under a
      // defunct controller ("restarted", #1161) and records past 24 hours ("old", #1138) both filter out of
      // running, their sandboxes and worktrees following with the leftover reminder (collectInfraEnv's rules stay);
      // the judgment's owner is stripped by stripOwner before anything is handed on.
      const leaseOk = lease !== null && leaseValid(lease);
      const running = runningDeliveries(o.root, redact)
        .filter((r) => isStaleRecord(r, r.owner, lease, at) === null)
        .map(stripOwner);
      // 等 CI 的交付（#1155 评审决定，控制器写的 slotState 照读）不算「在跑交付」，与快照的 infra.busy 同口径
      // （ciWaitingOf 同一份判据）。 / CI-waiting deliveries (#1155 review decision, the controller-written
      // slotState read verbatim) don't count among the "running deliveries" — the same rule as the snapshot's
      // infra.busy (the same ciWaitingOf judgment).
      value = await collectInfraEnv({ root: o.root, backend: o.infra?.backend ?? "unknown", podman: o.infra?.podman, running, redact, leaseValid: leaseOk, now: at, waiting: ciWaitingOf(running) });
    } catch {
      value = { backend: o.infra?.backend ?? "unknown", running: 0, unknown: { reason: t("运行环境读不到", "the infrastructure is unreadable") } };
    }
    const out = `${redact(JSON.stringify(value))}\n`;
    if (!("unknown" in value)) infraCache = { at, value: out };
    return out;
  };
  // 缓存过期后的并发请求合并（#1130）：进行中的一轮共享给同时来的请求，只起一轮 podman（podman 一轮要起好
  // 几个进程，不该按并发数翻倍）；轮次结束（finally）清掉 inflight，下一批请求重新起轮。
  // Concurrent requests past the cache merge (#1130): a round in flight is shared with the requests arriving
  // while it runs, so only one podman round starts (one round already spawns several processes — they must not
  // multiply by concurrency); the finally clears inflight once the round ends, so the next batch starts fresh.
  let infraInflight: Promise<string> | null = null;
  const serveInfra = async (res: ServerResponse, at: number): Promise<void> => {
    let round = infraInflight;
    if (round === null) {
      round = infraRound(at).finally(() => {
        infraInflight = null;
      });
      infraInflight = round;
    }
    const out = await round;
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(out);
  };
  // /api/infra/ci 的处理（#1125）：collectCi 同步调 gh / glab（execRun 自带 cwd 与 20 秒超时；同步的代价
  // ADR 0018 已接受——每个 PR 一次子进程、最多 50 个），成功的结果（github / gitlab / off）进 ciStore 缓存
  // 60 秒；缓存期内回同一份结构化结果，?refresh=1 跳过；整块 unknown 不缓存，下次请求重新查。collectCi 抛错也按 unknown 报（fail-closed，不给 500）；整串 JSON 过脱敏兜底。
  // The /api/infra/ci handler (#1125): collectCi calls gh / glab synchronously (execRun carries its own cwd and
  // a 20-second timeout; the synchronous cost is accepted by ADR 0018 — one subprocess per PR, at most 50), and
  // a successful result (github / gitlab / off) goes into the ciStore cache for 60 seconds; within the window the
  // same structured result answers, ?refresh=1 skips it; a whole-block unknown is never cached, so the next
  // request queries again. A collectCi throw answers unknown too (fail-closed, never 500); the whole JSON string
  // passes the redaction backstop.
  const serveCi = (res: ServerResponse, at: number, refresh: boolean): void => {
    const cached = ciStore.get(at, refresh);
    if (cached === null) {
      let value: InfraCi;
      try {
        value = collectCi({ forge: o.ci?.forge, checks: o.ci?.checks }, o.ci?.run ?? execRun(o.root), o.ci?.now?.() ?? at);
      } catch {
        value = { kind: "unknown", reason: t("CI 状态读不到", "the CI status is unreadable") };
      }
      // 整块 unknown（查询失败或抛错）不进缓存：平台恢复后下次请求就能看到，不用再等一分钟。
      // A whole-block unknown (a failed query or a throw) stays out of the cache: once the forge recovers the next
      // request sees it, without another minute's wait.
      if (value.kind !== "unknown") ciStore.put(value, at);
      const out = `${redact(JSON.stringify(value))}\n`;
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(out);
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(`${redact(JSON.stringify(cached))}\n`);
  };
  const server: Server = createServer((req, res) => {
    // req.url 是外部进程发来的原样字节，畸形路径（坏的百分号编码等）会让 new URL 抛错：接住回 400，不能崩掉服务。
    // req.url is the raw bytes another process sent; a malformed path (bad percent-encoding and the like) makes new URL
    // throw: catch it and answer 400, never crash the server.
    let u: URL;
    try {
      u = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      deny(res, 400, t("sandpipe ui：请求路径解析不了", "sandpipe ui: the request path doesn't parse"));
      return;
    }
    if (!hostOk(req.headers.host, port)) {
      deny(res, 403, t("sandpipe ui：Host 头不是本机这个端口", "sandpipe ui: the Host header is not this local port"));
      return;
    }
    const q = u.searchParams.get("token");
    // 写路由不换 cookie（本议题 decided 评论 1）：带 ?token= 的 POST 一律 403，不走 302——写操作不该被一个只猜到
    // token 的请求顺手发出，也不能靠 URL 里的 token 完成。 / Write routes never mint a cookie (this ticket's
    // decided comment 1): a POST carrying ?token= always gets 403 instead of the 302 — a write must not be fired by
    // a request that only guessed the token, nor completed by a token sitting in a URL.
    if (q !== null) {
      if (writeRoute(u.pathname, req.method)) {
        deny(res, 403, t("sandpipe ui：写操作不接受 URL 里的 token，请从页面操作", "sandpipe ui: writes don't take a token from the URL; act from the page"));
        return;
      }
      if (!tokenOk(q, hash)) {
        deny(res, 401, t("sandpipe ui：用启动时打印的链接打开", "sandpipe ui: open the link printed at startup"));
        return;
      }
      u.searchParams.delete("token");
      res.writeHead(302, {
        "set-cookie": `${cookieName(port)}=${q}; HttpOnly; SameSite=Strict; Path=/`,
        location: `${u.pathname}${u.search}`,
      });
      res.end();
      return;
    }
    if (!tokenOk(cookieOf(req.headers.cookie, cookieName(port)), hash)) {
      // 写路由 cookie 不过回 403（本议题 decided 评论 1：验收标准的「任一不满足返回 403」），读路由照旧 401。
      // A write route answers 403 on a failed cookie (this ticket's decided comment 1, the acceptance criterion's
      // "any of the three unmet gets 403"); reads keep the old 401.
      deny(res, writeRoute(u.pathname, req.method) ? 403 : 401, t("sandpipe ui：用启动时打印的链接打开", "sandpipe ui: open the link printed at startup"));
      return;
    }
    if (u.pathname === "/events") {
      openEvents(req, res);
      return;
    }
    if (u.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(consolePage());
      return;
    }
    if (u.pathname === "/favicon.ico") {
      // 内联 favicon 回写死的 SVG（浏览器地址栏的 /favicon.ico 不再 404）；放在 cookie 鉴权之后：同源请求
      // 浏览器会带 cookie，没 cookie 仍 401，不放宽鉴权。 / The inline favicon answers with the hardcoded SVG
      // (the browser's automatic /favicon.ico stops 404ing); it sits behind the cookie auth: same-origin requests
      // carry the cookie, without one it stays 401 — auth is not loosened.
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end(CONSOLE_FAVICON_SVG);
      return;
    }
    const route = matchApiRoute(u.pathname);
    if (route !== null) {
      if (route.kind === "nonce") {
        // GET /api/nonce 只发一次性 nonce：内存里发，不写任何文件；其他方法 405。 / GET /api/nonce only issues a
        // one-time nonce: handed out in memory, no file written; other methods get 405.
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(`${JSON.stringify({ nonce: nonces.issue() })}\n`);
        return;
      }
      // 卡住的议题（#1004，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），议题号不合格 400、没接上
      // decide 依赖 503；issueComments 同步调 forge（只在弹窗打开时发生，不进 SSE 循环），抛错回 502、消息
      // 过脱敏。返回 { reason, options, decided, mode, category, excerpt, url }（#1220 起带分类）：reason 是
      // agent 输出、只脱敏后返回，页面要用 textContent 渲染；mode=error 时弹窗原因改用 excerpt（停下评论剥掉
      // 前缀后脱敏截 600），url 是议题页链接（forge 给了 issueUrl 才有），「在 GitHub 查看完整评论」用它。
      // The stuck issue (#1004, a GET read route): rides on the cookie (the read 401 happened in the auth layer), a
      // malformed issue number 400, decide deps missing 503; issueComments calls the forge synchronously (only when
      // a popup opens, never in the SSE loop), a throw answers 502 with the message redacted. Returns
      // { reason, options, decided, mode, category, excerpt, url } (classified since #1220): the reason is agent
      // output, returned only after redaction, and the page must render it with textContent; on mode=error the
      // popup's reason switches to the excerpt (the stop comment with its prefix stripped, redacted, capped at
      // 600), and url is the issue page's link (present only when the forge gives issueUrl) for the "view the full
      // comment on GitHub" link.
      if (route.kind === "stuck") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        const id = decodeIssueNumber(route.rawTarget);
        if (id === null) {
          deny(res, 400, t("sandpipe ui：议题号格式不对", "sandpipe ui: bad issue-number format"));
          return;
        }
        if (o.manage === undefined) {
          deny(res, 503, t("sandpipe ui：人工决定没有接上（项目配置或身份取不到）", "sandpipe ui: the manual decision is not wired up (the project config or the identity is unreadable)"));
          return;
        }
        try {
          const stuck = latestStuck(o.manage.forge.issueComments(id), stuckLogins(o.manage.viewer, o.manage.agentLogin), redact);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          // 带出 decided（卡住评论之后已有决定，decide 会回 409），判断与 decide 同一个 latestStuck；url 过
          // 一遍脱敏（链接由 forge 拼出，保守起见不原样出站）。 / Passes decided through (a decision already
          // follows the stuck comment, decide would 409), the same latestStuck as decide; url goes through
          // redaction once (the forge builds the link — it never leaves as is, to be safe).
          const url = o.manage.forge.issueUrl?.(String(id));
          res.end(
            `${JSON.stringify({
              reason: stuck.reason,
              options: stuck.options,
              decided: stuck.decided,
              mode: stuck.mode,
              category: stuck.category,
              excerpt: stuck.excerpt,
              ...(url === undefined ? {} : { url: redact(url) }),
            })}\n`,
          );
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          deny(res, 502, t(`sandpipe ui：读卡住评论失败：${redact(message)}`, `sandpipe ui: failed to read the stuck comment: ${redact(message)}`));
        }
        return;
      }
      // 议题时间线（#1030，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），非 GET 405、议题号不合格
      // 400；只在请求时现算（不进每 2 秒的 SSE line()），返回的整串 JSON 过控制台脱敏——日志名等字段可能
      // 带进本地敏感值（日志名在序列化前已逐个先脱敏后截断，这里是兜底）；读盘意外抛错也回 200 加七条空泳道，不回 500（时间线是派生视图，缺数据按「无记录」）。
      // The issue timeline (#1030, a GET read route): rides on the cookie (the read 401 happened in the auth
      // layer), non-GET 405, a malformed issue number 400; computed fresh per request (never inside the SSE
      // line() every 2 seconds), the whole JSON string passes the console's redaction — fields like log names may
      // carry local secrets (log names are already redacted then clipped one by one before serialization, this is
      // the backstop); an unexpected throw while reading still answers 200 with seven empty lanes, never
      // 500 (the timeline is a derived view, missing data reads as "no record").
      if (route.kind === "timeline") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        const id = decodeIssueNumber(route.rawTarget);
        if (id === null) {
          deny(res, 400, t("sandpipe ui：议题号格式不对", "sandpipe ui: bad issue-number format"));
          return;
        }
        let body: string;
        try {
          body = JSON.stringify(timelineFor(readTimelineInput(o.root, id, redact), o.now?.() ?? Date.now()));
        } catch {
          body = JSON.stringify(emptyTimeline());
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(`${redact(body)}\n`);
        return;
      }
      // 议题日志尾部（#1031，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），非 GET 405、议题号不合格
      // 400；`file` 是请求带来的不可信输入，logTail 只拿它和日志目录列表逐项比对、绝不拼进路径——名字不合规
      // 或不在列表里同一个 404（不回显差别，不给探测目录结构的回声），在列表里但读不了（刚被清理）回
      // { pruned: true }；行已在 logTail 里逐行脱敏，整串 JSON 再过一次兜底（同 timeline 的 131–134 行注释）。
      // The issue log tail (#1031, a GET read route): rides on the cookie (the read 401 happened in the auth
      // layer), non-GET 405, a malformed issue number 400; `file` is untrusted input from the request, and
      // logTail only compares it item by item against the log directory's listing, never splicing it into a
      // path — malformed or absent from the listing share one 404 (no echo of the difference, nothing to probe
      // the directory layout with), present but unreadable (just pruned) answers { pruned: true }; lines were
      // redacted one by one inside logTail, and the whole JSON string passes once more as the backstop (same as
      // the timeline's comment at lines 131–134).
      if (route.kind === "log") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        const id = decodeIssueNumber(route.rawTarget);
        if (id === null) {
          deny(res, 400, t("sandpipe ui：议题号格式不对", "sandpipe ui: bad issue-number format"));
          return;
        }
        const tail = logTail(o.root, id, u.searchParams.get("file") ?? "", redact);
        if (tail === null) {
          deny(res, 404, t("sandpipe ui：没有这份日志", "sandpipe ui: no such log"));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(`${redact(JSON.stringify(tail))}\n`);
        return;
      }
      // 趋势聚合（#1033，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），非 GET 405；days 是请求带来
      // 的不可信输入，只认 7、30、90，缺省 30，其余值 400，重复给出多个 days 也 400；数据在请求时从本地
      // 运行记录现算（trends.ts，ADR 0020「可视化不保存状态」，不进每 2 秒的 SSE line()），整串 JSON 过
      // 控制台脱敏再返回——返回体里全是数字与日期、不该有自由字符串，脱敏只是兜底；读盘或计算抛错回 200
      // 带空快照（趋势是派生视图，缺数据按「没有记录」读，不给 500）。
      // The trends aggregation (#1033, a GET read route): rides on the cookie (the read 401 happened in the auth
      // layer), non-GET 405; days is untrusted input from the request, only 7, 30 or 90 accepted, 30 by default,
      // anything else 400, several days params at once 400 too; the data is computed fresh per request from the
      // local run records (trends.ts, ADR 0020
      // "visualization stores no state", never inside the SSE line() every 2 seconds), and the whole JSON string
      // passes the console's redaction before returning — the body carries numbers and dates only, no free-form
      // strings should be there, redaction is just the backstop; an unexpected throw while reading still answers
      // 200 with the empty snapshot (the trends are a derived view, missing data reads as "no record", never 500).
      if (route.kind === "trends") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        // days 用 getAll：重复给出多个 days（days=7&days=90、days=90&days=abc）一律 400——不能让
        // searchParams.get 只看第一个、把后面的非法值吞掉。
        // days goes through getAll: several days params at once (days=7&days=90, days=90&days=abc) always
        // 400 — searchParams.get reads only the first and would swallow a later invalid value.
        const raws = u.searchParams.getAll("days");
        let days: 7 | 30 | 90;
        if (raws.length === 0) days = 30;
        else if (raws.length === 1) {
          const raw = raws[0];
          if (raw === "7") days = 7;
          else if (raw === "30") days = 30;
          else if (raw === "90") days = 90;
          else {
            deny(res, 400, t("sandpipe ui：days 只认 7、30、90", "sandpipe ui: days only takes 7, 30 or 90"));
            return;
          }
        } else {
          deny(res, 400, t("sandpipe ui：days 只认 7、30、90", "sandpipe ui: days only takes 7, 30 or 90"));
          return;
        }
        let body: string;
        try {
          body = JSON.stringify(trendsFor(readTrendsInput(o.root, MAX_BYTES), days, o.now?.() ?? Date.now()));
        } catch {
          body = JSON.stringify(emptyTrends(days));
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(`${redact(body)}\n`);
        return;
      }
      // 工厂总览（#1321，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），非 GET 405。数据在请求时按
      // 登记文件（o.projectsFile，缺省 projectsFile(process.env)）逐个项目现算（factory.ts 只读本机文件、
      // 不跑 git、不访问网络，ADR 0018 / 0020；控制台自己的目录 o.root 一并传进去，没登记时照样出一张带
      // unregistered 的当前项目卡，#1408），不缓存、不进每 2 秒的 SSE line()；整串 JSON 过控制台脱敏
      // 再返回（卡上的名字与路径在序列化前已逐个清洗，这里是兜底）；读盘或计算抛错回 200 带空总览（总览
      // 是派生视图，缺数据按「没有」读，不给 500）。
      // The factory overview (#1321, a GET read route): rides on the cookie (the read 401 happened in the auth
      // layer), non-GET 405. The data is computed fresh per request from the registry (o.projectsFile, defaulting
      // to projectsFile(process.env)), project by project (factory.ts only reads local files — no git, no
      // network, ADR 0018 / 0020; the console's own directory o.root is passed along too, so an unregistered
      // current project still gets a card with unregistered, #1408), uncached and never inside the SSE line()
      // every 2 seconds; the whole JSON string passes the console's redaction before returning (each card's name
      // and path are cleaned one by one before serialization, this is the backstop); an unexpected throw while
      // reading still answers 200 with the empty overview (the overview is a derived view, missing data reads as
      // "none", never 500).
      if (route.kind === "factory") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        let body: string;
        try {
          body = JSON.stringify(factoryFor(readProjects(o.projectsFile ?? projectsFile()), { now: o.now?.() ?? Date.now(), maxBytes: MAX_BYTES, root: o.root }));
        } catch {
          body = JSON.stringify(emptyFactory(o.now?.() ?? Date.now()));
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(`${redact(body)}\n`);
        return;
      }
      // 运行环境页「沙箱与服务」的数据（#1121，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），非 GET
      // 405。打开 #/infra 时页面按需来取（不进每 2 秒的 SSE），podman 一轮要起好几个进程，闭包里存
      // { at, value } 缓存 10 秒（时间取注入的 now，测试可拨钟；缓存期内回 byte 级同一份，失败的轮不进缓存）；
      // 缓存过期才调 serveInfra 现算（异步闭包，写操作 serveAction 同款收尾），过期后同时来的请求合并进
      // 进行中的一轮（#1130）。
      // The infra page's "sandboxes and services" data (#1121, a GET read route): rides on the cookie (the read
      // 401 happened in the auth layer), non-GET 405. The page fetches on demand while #/infra is open (never
      // inside the 2-second SSE), and one podman round spawns several processes, so the closure keeps an { at,
      // value } cache for 10 seconds (time from the injected now — tests can wind the clock; within the window
      // the byte-identical response answers, and a failed round never enters it); only a stale cache calls
      // serveInfra to recompute (an async closure, finished off like the write routes' serveAction), and requests
      // arriving together past expiry merge into the round in flight (#1130).
      if (route.kind === "infra") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        const nowMs = o.now?.() ?? Date.now();
        if (infraCache !== null && nowMs - infraCache.at < INFRA_CACHE_MS) {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(infraCache.value);
          return;
        }
        void serveInfra(res, nowMs).catch(() => {
          // serveInfra 内部已兜底，这里接住的是「响应已发出后再抛」之类的边角：别让服务崩。
          // serveInfra has its own backstop; what lands here is the stray "threw after the response went out" —
          // the service must not crash.
        });
        return;
      }
      // 运行环境页「CI」块的数据（#1125，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），非 GET 405。
      // `refresh` 是请求带来的不可信输入：只认一个 refresh=1（跳过 60 秒缓存重拉），出现别的值或重复多个
      // 一律 400（照 trends 的 days 口径，不能让 searchParams.get 只看第一个）。数据同步现算（collectCi，
      // ADR 0018 接受同步代价），闭包里缓存 60 秒。
      // The infra page's "CI" block data (#1125, a GET read route): rides on the cookie (the read 401 happened
      // in the auth layer), non-GET 405. `refresh` is untrusted input from the request: only a single refresh=1
      // (skipping the 60-second cache and re-pulling) is accepted, any other value or several at once answers
      // 400 (the trends days rule — searchParams.get reading only the first would swallow the rest). The data is
      // computed synchronously (collectCi, the synchronous cost accepted by ADR 0018), cached in the closure for
      // 60 seconds.
      if (route.kind === "infraCi") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        const refreshes = u.searchParams.getAll("refresh");
        let refresh = false;
        if (refreshes.length === 1) {
          if (refreshes[0] !== "1") {
            deny(res, 400, t("sandpipe ui：refresh 只认 1", "sandpipe ui: refresh only takes 1"));
            return;
          }
          refresh = true;
        } else if (refreshes.length > 1) {
          deny(res, 400, t("sandpipe ui：refresh 只认 1", "sandpipe ui: refresh only takes 1"));
          return;
        }
        serveCi(res, o.now?.() ?? Date.now(), refresh);
        return;
      }
      // 设置页的数据（#1058，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），非 GET 405、没接上 manage
      // 503；settingsSnapshot 在请求时现算（开着的议题 + only.txt 当前名单 + 生效范围的来源，不进每 2 秒的
      // SSE line()），整串 JSON 过控制台脱敏再返回（议题标题是 forge 数据，照 timeline 的兜底口径）；读盘或
      // 解析失败回 502——fail-closed，页面拿不到真实状态就不能给出可保存的样子。
      // The settings page's data (#1058, a GET read route): rides on the cookie (the read 401 happened in the auth
      // layer), non-GET 405, manage missing 503; settingsSnapshot is computed fresh per request (the open issues,
      // the current only.txt list and the effective scope's source, never inside the SSE line() every 2 seconds),
      // and the whole JSON string passes the console's redaction before returning (issue titles are forge data —
      // the timeline's backstop); a disk or parse failure answers 502 — fail-closed, without the real state the
      // page must not look savable.
      if (route.kind === "settings") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        if (o.manage === undefined) {
          deny(res, 503, t("sandpipe ui：设置页保存没有接上（项目配置或身份取不到）", "sandpipe ui: the settings-page save is not wired up (the project config or the identity is unreadable)"));
          return;
        }
        try {
          const snap = settingsSnapshot(o.root, o.manage);
          // 通知目标只读行（#1060）在这里并进响应：notify 没传（配置读不到）就是空数组，接口不编造目标；
          // 行里只有变量名与布尔（notifySettings 的口径），整串照旧过脱敏兜底。 / The read-only notify rows
          // (#1060) merge into the response here: with notify absent (the config unreadable) it's an empty
          // array — the endpoint invents no targets; the rows carry variable names and booleans only
          // (notifySettings's rule), and the whole string still goes through the redaction backstop.
          const body = JSON.stringify({ ...snap, notify: notifySettings(o.root, o.notify ?? []) });
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(`${redact(body)}\n`);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          deny(res, 502, t(`sandpipe ui：读设置失败：${redact(message)}`, `sandpipe ui: failed to read the settings: ${redact(message)}`));
        }
        return;
      }
      // 看板规则卡的数据（#1341，GET 读路由）：凭 cookie（读路由的 401 在鉴权层已做），非 GET 405、没注入
      // rules 503；rules 在请求时现算（ui() 接的 loadProject(undefined, { fresh: true }) 再 boardRules——配置
      // 每次请求都重读，改了刷新页面就跟着变），条目里的字符串字段已在 boardRules 里逐字段清洗过，整串 JSON
      // 照旧过控制台脱敏兜底再返回；读配置或推条目抛错回 502——fail-closed，配置读不出绝不能回空列表冒充
      // 「没有规则」（页面会把保护路径当没配）。
      // The board rules card's data (#1341, a GET read route): rides on the cookie (the read 401 happened in the
      // auth layer), non-GET 405, rules unwired 503; rules computes fresh per request (ui() wires
      // loadProject(undefined, { fresh: true }) then boardRules — the config re-reads on every request, so a
      // rewrite follows on refresh), the entries' string fields were already cleaned per field inside boardRules,
      // and the whole JSON string still passes the console's redaction backstop before returning; a throw while
      // reading the config or deriving the entries answers 502 — fail-closed, an unreadable config must never
      // come back as an empty list posing as "no rules" (the page would read the protected paths as unset).
      if (route.kind === "rules") {
        if (req.method !== "GET") {
          deny(res, 405, t("sandpipe ui：这个接口只认 GET", "sandpipe ui: this endpoint only accepts GET"));
          return;
        }
        if (o.rules === undefined) {
          deny(res, 503, t("sandpipe ui：规则卡没有接上（项目配置取不到）", "sandpipe ui: the rules card is not wired up (the project config is unreadable)"));
          return;
        }
        void o.rules().then(
          (rules) => {
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(`${redact(JSON.stringify(rules))}\n`);
          },
          (e: unknown) => {
            const message = e instanceof Error ? e.message : String(e);
            deny(res, 502, t(`sandpipe ui：读规则失败：${redact(message)}`, `sandpipe ui: failed to read the rules: ${redact(message)}`));
          },
        );
        return;
      }
      // 放行预览（#1059 评审意见 2，GET 读路由）：弹窗打开时把放行范围（关联议题 + 指引里声明的 Protected 路径）
      // 先给人看——解析用写路由同一份 resolveAllowTarget（fail-closed 口径完全一致：agent 门、待办缓存映射、读
      // 正文），所以预览能出来的范围和真正放行的范围是同一份。凭 cookie（读路由的 401 在鉴权层已做；GET 打到
      // 写路由名不算写操作，writeRoute 只认 POST），PR 号不合格 400、没接 manage 503、resolver 的 409 / 502 /
      // 503 状态码与消息原样透传（消息过 redact——议题正文是外部内容）；只在请求时现算（不进每 2 秒的 SSE
      // line()）。脱敏逐字段做（#1082）：issue 与每条路径各自过 redact 再 JSON 序列化——整串脱敏的替换文本可能
      // 吃掉 `"]}` 这类结构符号（如 PEM 头遮到文本末尾）让响应不是合法 JSON、弹窗预览失败；失败分支的 message
      // 是纯文本，照旧整串脱敏。
      // The allow preview (#1059 review note 2, a GET read route): when the dialog opens it shows the allow scope
      // (the linked issue plus the Protected paths the guide declares) to the human first — the parse is the write
      // route's own resolveAllowTarget (fail-closed rules exactly alike: the agent gate, the to-do cache mapping,
      // the body read), so the scope a preview shows and the scope an allow grants are the same one. It rides on
      // the cookie (the read 401 happened in the auth layer; a GET on a write-action name is no write, writeRoute
      // only takes POST), a malformed PR number 400, manage missing 503, the resolver's 409 / 502 / 503 status and
      // message passed through as they are (the message through redact — issue bodies are outside content);
      // computed fresh per request (never inside the SSE line() every 2 seconds). Redaction is per field (#1082):
      // the issue and each path go through redact on their own before JSON.stringify — redacting the whole string
      // could have the replacement text swallow structural symbols like `"]}` (a PEM header masking to the end of
      // the text) and break the JSON, failing the dialog's preview; the failure branch's message is plain text and
      // stays whole-string redacted.
      if (route.kind === "action" && route.action === "allow-protected" && req.method === "GET") {
        // action 路由的 rawTarget 可缺（/api/scope 没有路径参数）——缺了当畸形 400。 / An action route's rawTarget
        // may be absent (/api/scope has no path parameter) — absence counts as malformed 400.
        const pr = decodeIssueNumber(route.rawTarget ?? "");
        if (pr === null) {
          deny(res, 400, t("sandpipe ui：PR 号格式不对", "sandpipe ui: bad PR-number format"));
          return;
        }
        if (o.manage === undefined) {
          deny(res, 503, t("sandpipe ui：放行没有接上（项目配置或身份取不到）", "sandpipe ui: the allow is not wired up (the project config or the identity is unreadable)"));
          return;
        }
        const res2 = resolveAllowTarget(pr, o.manage);
        if (!res2.ok) {
          deny(res, res2.status, redact(res2.message));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        // 逐字段脱敏（#1082）后再序列化，JSON 结构不被替换文本破坏。 / Redact per field (#1082) before serializing,
        // so the replacement text never breaks the JSON's structure.
        res.end(`${JSON.stringify({ issue: redact(res2.issue), paths: res2.paths.map((p) => redact(p)) })}\n`);
        return;
      }
      // 写操作只认 POST（GET 永远不写文件）。 / Writes only take POST (GET never writes files).
      if (req.method !== "POST") {
        deny(res, 405, t("sandpipe ui：这个接口只认 POST", "sandpipe ui: this endpoint only accepts POST"));
        return;
      }
      void serveAction(req, res, route.action, route.rawTarget).catch(() => {
        // 结果函数抛错（日志或请求文件写不进等）：fail-closed 回 500，不把堆栈泄进响应、不让服务崩。
        // A throwing result function (log or request file unwritable and the like): fail-closed with a 500, no
        // stack leaked into the response and no crash.
        try {
          deny(res, 500, t("sandpipe ui：操作没做成", "sandpipe ui: the action failed"));
        } catch {
          // 响应已经断了的连接写不进去，忽略。 / An already-gone connection can't be written to; ignore.
        }
      });
      return;
    }
    deny(res, 404, t("sandpipe ui：没有这个路径", "sandpipe ui: no such path"));
  });
  await new Promise<void>((resolve, reject) => {
    // listen 失败（端口被占用等）走 error 事件：reject 出去由 ui() 接住打一句提示，不让进程带着堆栈崩掉。
    // A listen failure (a taken port and the like) comes through the error event: reject it for ui() to answer with
    // one line, instead of the process crashing with a stack trace.
    server.once("error", reject);
    server.listen(o.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  // host 取实际绑到的地址：测试锁「只绑 127.0.0.1」读的就是它，url 也由它拼；listen 之后赋值给闭包里声明的
  // host / port（#1326 的 dispatch 判定由此生效）。 / host is the address actually bound: the test locking "binds
  // 127.0.0.1 only" reads it, and the url is built from it; after listen it lands in the closure-declared host /
  // port (#1326's dispatch verdict takes effect from here).
  host = typeof address === "object" && address ? address.address : "127.0.0.1";
  port = typeof address === "object" && address ? address.port : (o.port ?? 0);
  // 运行记录（#1381）：监听成功后才写，工厂总览读它判断这个项目的控制台在不在跑。写不进只告警（console-record.ts
  // 里兜住），控制台照起。 / The run record (#1381): written only once listen has succeeded — the factory overview reads
  // it to tell whether this project's console is running. A failed write only warns (handled inside
  // console-record.ts) and the console still starts.
  writeConsoleRecord(o.root, { pid: process.pid, port, startedAt: new Date(o.now?.() ?? Date.now()).toISOString() });
  const close = async (): Promise<void> => {
    // 运行记录只删自己的（同项目后起的控制台已经把记录盖成它的时留着，#1381）。 / The run record is removed only
    // when still its own (a later console on the same project has already overwritten it — leave that one, #1381).
    removeConsoleRecord(o.root, { pid: process.pid, port });
    // 面板的定时器一并清掉（SIGINT / 测试收尾走这里）。 / The panel's timer is cleared here too (SIGINT / test teardown).
    o.todo?.close();
    o.deps?.close();
    for (const client of clients) {
      clearInterval(client.timer);
      try {
        client.res.end();
      } catch {
        // 已经断了的连接 end 会抛，清掉定时器就够。 / end throws on an already-gone connection; clearing the timer is enough.
      }
    }
    clients.clear();
    server.close();
    // fetch（undici）会留 keep-alive 连接，不等它们：close() 是 Ctrl-C / 测试收尾，直接断。 / fetch (undici) leaves keep-alive sockets behind; don't wait for them — close() is Ctrl-C / test teardown, cut them.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.once("close", resolve));
  };
  return { url: `http://${host}:${port}/?token=${token}`, host, port, sseClients: () => clients.size, close };
}

/**
 * 建待办面板（#686）：读项目配置定语言，forge 过控制台的脱敏（不用 redactKnown——控制台进程没登记运行期秘密，
 * 见 console/redact.ts 的注释），范围照 todo() 解析、在 gather 里懒解析（第一次成功后缓存，失败只算那一次），gather 包在面板的
 * try 里每 2 分钟跑一次；建面板本身不连 forge。deps.loadProject 供测试注入。
 * loadProject 失败（配置读不到等）不退出：面板照建，gather 直接抛出原因，第一次 refresh 就把
 * 原因写进 error，页面显示「拉取失败」。
 * Builds the to-do panel (#686): loads the project config and sets the language, the forge goes through the
 * console's redaction (never redactKnown — the console process has no runtime secrets registered, see
 * console/redact.ts's comment), the scope resolves the way todo() does, lazily inside gather (cached after the
 * first success, a failure counting for that pull only), and gather runs inside the panel's try every 2 minutes;
 * building the panel never reaches the forge. deps.loadProject is injectable for tests. A loadProject failure
 * (config missing and the like) doesn't exit: the panel is still built, gather rethrows the reason, and the first
 * refresh puts it into error for the page's
 * "fetch failed" display.
 */
export async function todoPanelFor(
  root: string,
  deps: { loadProject?: typeof loadProject } = {},
): Promise<ReturnType<typeof todoPanel>> {
  const redact = consoleRedactor(root);
  let project: Project;
  let forge: Forge;
  try {
    project = await (deps.loadProject ?? loadProject)();
    setTermLanguage(project.language);
    // 脱敏层照 todo() 的真实运行路径（redactingForge），写文案的调用这里没有、只读列表。 / The redaction layer
    // follows todo()'s real-run path (redactingForge); the text-writing calls don't exist here, only list reads.
    forge = redactingForge(project.forge, redact);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return todoPanel({
      gather: () => {
        throw new Error(message);
      },
      redact,
    });
  }
  const { labels } = project;
  // 范围在 gather 里懒解析：`assignee:@me` 要同步连 forge（gh api user），不能卡在 listen 之前；第一次成功才
  // 缓存，解析抛错就让这次 gather 抛出、由 refresh 写进 error，下一次定时 refresh 再试。
  // The scope resolves lazily inside gather: `assignee:@me` reaches the forge synchronously (gh api user), which
  // must not block before listen; it's cached only after the first success, and a throw fails just this gather —
  // refresh puts it into error and the next timed refresh tries again.
  let scope: Scope | undefined;
  let resolved = false;
  // viewer 登录名也懒解析（#1220 的卡住分类要它做作者过滤）：范围解析顺带缓存（不额外连 forge），范围没走到
  // viewerLogin 时第一次注入自己查一次，失败当 undefined（stuckLogins 就只剩 agent 身份）。
  // The viewer login resolves lazily too (#1220's classification needs it for the author filter): scope resolution
  // caches it on the way (no extra forge call), and when resolution never reached viewerLogin the first injection
  // looks it up once, a failure counting as undefined (stuckLogins then holds the agent identity alone).
  let viewer: string | undefined;
  // viewer 的查取带缓存：范围解析顺带填，注入这边只在没填过时查一次、成功也缓存，失败抛给 stuckMark 降级。
  // The viewer lookup is cached: scope resolution fills it on the way, and the injection only looks it up when
  // never filled — caching the success too, a throw going to stuckMark's degrade.
  const viewerOf = (): string | undefined => {
    if (viewer !== undefined) return viewer;
    viewer = forge.viewerLogin();
    return viewer;
  };
  // 卡住分类（#1220）：stuckLookupFor 接 latestStuck 与事件流（factory 的注释里有完整口径）；viewer 登录名走
  // 上面的懒解析。 / The stuck classification (#1220): stuckLookupFor wires latestStuck and the event stream
  // (the factory's note carries the full rules); the viewer login goes through the lazy resolution above.
  const stuckFor = stuckLookupFor(root, { forge, viewerLogin: viewerOf, agentLogin: project.agentLogin, redact });
  // 评审摘要（#1304）：reviewLookupFor 接 reviewed 标记解析（工厂注释里有完整口径），viewer 登录名走上面的懒解析。
  // / The review summary (#1304): reviewLookupFor wires the reviewed marker parsing in (the factory's note carries
  // the full rules); the viewer login goes through the lazy resolution above.
  const reviewFor = reviewLookupFor(root, { forge, viewerLogin: viewerOf, agentLogin: project.agentLogin, redact });
  return todoPanel({
    gather: (now) => {
      if (!resolved) {
        scope = resolveScope(rawScope(process.env.SANDCASTLE_SCOPE, sandcastleEnv().SANDCASTLE_SCOPE), () => {
          const v = forge.viewerLogin();
          viewer = v;
          return v;
        });
        resolved = true;
      }
      return gatherTodoInput(forge, labels, root, now, scope);
    },
    redact,
    stuck: stuckFor,
    review: reviewFor,
  });
}

/**
 * 卡住分类的查取工厂（#1220）：按议题号读该议题的评论取 mode / category（latestStuck 与 decide 路由共用同一份
 * 判断），stage 走 stuckPhase 按优先级取（needs-human 的 needsDecision 事件 → 本次交付最近一条 stuck 事件 →
 * 最近一条非 land 事件，#1224；readEvents 读不了当空事件流，stage 留空、页面只写「已等 <时长>」）。事件流每次
 * 查取重读一次（阶段要新鲜；查取只在面板 refresh 里按卡住行发生，每 2 分钟几次小文件读）；forge 或文件出抛错由
 * 面板的 stuckMark 降级，不影响清单本身。控制台服务（todoPanelFor）和演示器（test/console-demo.ts 的
 * demoDeps）共用这一个接法，页面快照里的卡住行与弹窗才是一个口径。#1304：返回值另带 question（decide 行的
 * needs-human 问题原文）与 excerpt（停评论摘录）。
 * The stuck classification's lookup factory (#1220): per issue number the issue's comments give mode / category
 * (latestStuck, one check shared with the decide route), and the stage goes through stuckPhase's priority (the
 * needs-human needsDecision event → this delivery's latest stuck event → the latest non-land event, #1224; an
 * unreadable stream counts as empty, the stage stays unset, the page writes only "waited <duration>").
 * The stream re-reads per lookup (the stage must be fresh; lookups only happen per stuck row inside the panel's
 * refresh — a few small file reads every 2 minutes); a throwing forge or file degrades through the panel's
 * stuckMark — the list itself is never affected. The console server (todoPanelFor) and the demo launcher
 * (test/console-demo.ts's demoDeps) share this one wiring, so the snapshot's stuck rows and the dialog read the
 * same way. #1304: the result also carries question (a decide row's needs-human question verbatim) and excerpt
 * (the stop comment's excerpt).
 */
export function stuckLookupFor(
  root: string,
  o: { forge: Forge; viewerLogin: () => string | undefined; agentLogin: string | undefined; redact: (s: string) => string },
): (issue: string) => StuckMark {
  return (issue) => {
    const s = latestStuck(o.forge.issueComments(issue), stuckLogins(o.viewerLogin(), o.agentLogin), o.redact);
    let events: FailureEvent[] = [];
    try {
      events = readEvents(root, MAX_BYTES);
    } catch {
      // 读不了就当空事件流：stage 留空，页面只写「已等 <时长>」（#1224）。 / Unreadable counts as an empty
      // stream: the stage stays unset, the page writes only "waited <duration>" (#1224).
    }
    const stage = stuckPhase(events, issue);
    // #1304：decide 行另带 question——needs-human 问题原文（弹窗同源的 reason；已决定 / 作废后 mode 不是
    // decide，自然不带）；error 行另带 excerpt——停评论摘录（latestStuck 已按固定顺序清洗，空串不带字段）。
    // #1304: a decide row also carries question — the needs-human question verbatim (the popup's reason from the
    // same source; once decided or voided the mode is no longer decide, so it drops out); an error row also
    // carries excerpt — the stop comment's excerpt (latestStuck cleans it in the fixed order, an empty string
    // leaving the field out).
    return {
      mode: s.mode,
      ...(s.category === "" ? {} : { category: s.category }),
      ...(stage === undefined ? {} : { stage }),
      ...(s.mode === "decide" && s.reason !== "" ? { question: s.reason } : {}),
      ...(s.excerpt === "" ? {} : { excerpt: s.excerpt }),
    };
  };
}

/**
 * 评审摘要的查取工厂（#1304）：按议题号读评论，先按可信作者（viewer 与 agent 身份，含 bot 变体，stuckLogins
 * 同一份判据，ADR 0006）过滤正文、再 parseReviewed——标记取的是最新一条，不先滤作者的话伪造的更新标记会赢。
 * 解析不出（没有标记或标记损坏）或 forge 抛错都返回 undefined，面板端再逐行清洗截 300。root 与 stuckLookupFor
 * 的工厂签名对齐（此查取只连 forge、不读盘）。注意与编排侧的差别（#1304 拍板）：resume 的 resumeReviewed 只认
 * 宿主机身份写的标记（防 agent 自评放行），这里的口径是「可信身份写的都显示」——收件箱与看板只读、不驱动任何
 * 动作，agent 写的评审摘要也给人看。调用时机：每个 pr-open 行一次 issueComments，照旧发生在面板 2 分钟一次的
 * refresh 里，没有新增轮询或缓存。
 * The review summary's lookup factory (#1304): per issue number the issue's comments are read, the bodies filtered
 * by trusted authors first (viewer and agent identities including the bot variant — one check with stuckLogins,
 * ADR 0006) and only then parseReviewed — the marker takes the latest, so without filtering authors first a forged
 * newer marker would win. Unparseable (no marker or a broken one) and a throwing forge both return undefined; the
 * panel side cleans and clips at 300 per row. root lines up with stuckLookupFor's factory signature (this lookup
 * only reaches the forge, never the disk). Note the difference from the orchestration side (decided on #1304):
 * resume's resumeReviewed only honors markers written by the host identity (so an agent can't approve its own
 * work), while the display rule here is "trusted identities all show" — the inbox and the board are read-only and
 * drive no action, so a summary the agent wrote is still shown to people. Call timing: one issueComments per
 * pr-open row, still inside the panel's 2-minute refresh — no new polling or caching.
 */
export function reviewLookupFor(
  root: string,
  o: { forge: Forge; viewerLogin: () => string | undefined; agentLogin: string | undefined; redact: (s: string) => string },
): (issue: string) => { summary: string } | undefined {
  return (issue) => {
    try {
      const r = parseReviewed(bodiesBy(o.forge.issueComments(issue), stuckLogins(o.viewerLogin(), o.agentLogin)));
      return r === null ? undefined : { summary: r.summary };
    } catch {
      return undefined;
    }
  };
}

/**
 * `sandpipe ui [--port <端口>]`：起服务并打印带 token 的链接（顺带建好待办和依赖两块面板），首拉用 setImmediate
 * 放在链接之后——gather 同步调 forge（几秒），不能卡在 listen 之前或请求路径里（ADR 0018 接受这个卡顿）；之后每 2 分钟
 * 一次，一直挂着到 Ctrl-C。
 * `sandpipe ui [--port <port>]`: starts the server and prints the token-bearing link (building the to-do and deps
 * panels on the way), with the first pull behind setImmediate after the link — gather calls the forge synchronously (a few
 * seconds), so it must not block the listen or sit in the request path (ADR 0018 accepts that pause); every 2
 * minutes after that, up until Ctrl-C.
 */
export async function ui(argv: string[], root: string = process.cwd()): Promise<void> {
  const usage = t("用法：sandpipe ui [--port <端口>]", "Usage: sandpipe ui [--port <port>]");
  // --port 与 --port=<值> 都认（#1259 评审：等号写法原来被静默丢掉按默认端口跑）；缺值按不合法打用法。
  // Both --port <value> and --port=<value> are read (#1259 review: the = form used to be dropped silently, running
  // the default port); a missing value counts as invalid and prints the usage.
  let port: number | undefined;
  try {
    const raw = flagValue(argv, "--port");
    port = raw === undefined ? undefined : Number(raw);
  } catch {
    port = Number.NaN;
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  // maxParallel 给状态条「运行中 N / max」：项目配置只加载一次，todoPanelFor 和这里共用同一个 promise；
  // 读不到（配置缺失等）时为 null，状态条显示 —，服务照常起。
  // maxParallel feeds the strip's "running N / max": the project config loads once, shared between todoPanelFor
  // and here as the same promise; when it can't be read (a missing config and the like) it's null, the strip
  // shows — and the server still starts.
  let loading: Promise<Project> | null = null;
  const loadOnce = (): Promise<Project> => (loading ??= loadProject());
  // 脱敏扫的通知键（#1043）：配置读到就把全部目标的键注入 setConsoleNotifyKeys（后续 consoleRedactor 的所有
  // 调用点都生效），读不到保留默认键 SANDPIPE_NOTIFY_WEBHOOK，服务照常起。
  // The redaction scan's notify keys (#1043): with the config readable, inject every target's key into
  // setConsoleNotifyKeys (every later consoleRedactor call site picks it up); the default key
  // SANDPIPE_NOTIFY_WEBHOOK stays when it isn't, and the server still starts.
  await loadOnce().then((p) => setConsoleNotifyKeys(notifyEnvKeys(p.notify)), () => {});
  const panel = await todoPanelFor(root, { loadProject: loadOnce });
  // 依赖面板（#1066）：和待办面板共用同一个 loadOnce，2 分钟拉一次范围内议题进快照的 deps 字段。
  // The deps panel (#1066): shares this same loadOnce with the to-do panel, pulling in-range issues every 2 minutes
  // into the snapshot's deps field.
  const depsP = await depsPanelFor(root, { loadProject: loadOnce });
  let maxParallel: number | null = null;
  // 队列快照的过期阈值取项目调度周期（#1183，2 个周期没更新算过期）：只收有限正数；loadOnce 失败时保持
  // undefined，startConsole 按兜底周期 20 分钟算（阈值 40 分钟）。
  // The queue snapshot's staleness threshold takes the project's poll interval (#1183, stale after two without an
  // update): finite positives only; it stays undefined when loadOnce fails, and startConsole works off the
  // 20-minute fallback period (a 40-minute threshold).
  let pollIntervalMs: number | undefined;
  // 人工决定与暂停 / 恢复、放行受保护 PR 的依赖（#1004、#1057、#1059 共用的 ManageDeps）：forge 过控制台脱敏，
  // viewer 在启动时解析一次（失败就不给 manage，这些路由都回 503）——只这一步同步连 forge、在 listen 之前，比
  // gather 的四次列议题快得多。labels 整包传入（含 picked，暂停 = 摘它、恢复 = 加回；含 allowProtected，放行 =
  // 给议题加它）。refresh 接待办面板：决定成功后立刻刷新，不用等下一轮定时拉取。
  // The manual decision's, pause / resume's and allow-protected-PR's deps (the ManageDeps shared by #1004, #1057
  // and #1059): the forge goes through the console's redaction and viewer resolves once at startup (a failure hands
  // over no manage, all those routes answer 503) — the only synchronous forge call before listen, far quicker than
  // gather's four listings. labels goes in whole (picked included: pause removes it, resume adds it back;
  // allowProtected included: allow adds it to the issue). refresh is the to-do panel: a successful decision
  // refreshes right away instead of waiting for the next timed pull.
  let manage: ManageDeps | undefined;
  // 设置页的只读通知目标（#1060）：同一个 loadOnce 里的 project.notify.targets，读不到就保持 undefined（
  // startConsole 把它当空数组，接口不编造目标）。 / The settings page's read-only notify targets (#1060):
  // project.notify.targets from the same loadOnce; stays undefined when unreadable (startConsole then treats it
  // as an empty array, the endpoint invents no targets).
  let notify: ResolvedNotifyTarget[] | undefined;
  // 沙箱与服务（#1121、#1130）：backend 由项目配置判一次（启动时定死，配置不会中途换），podman 执行器用
  // 控制台自己的 podmanTimed（execFile 带 5 秒 timeout + SIGKILL，超时真正杀掉子进程；绝不碰同步的
  // Run / trySh——那会卡住整个服务和 SSE；src/sandbox/ 的 podmanRun 不动，受 ADR 0008 保护且 main.ts 的
  // 长操作共用它）；读不到项目时 infra 缺省，接口把 backend 视为「未知」。 / Sandboxes and services (#1121,
  // #1130): the backend is judged once from the project config (fixed at startup; the config doesn't swap
  // mid-run), the podman executor being the console's own podmanTimed (execFile with a 5-second timeout + SIGKILL,
  // a timeout really kills the child; never the synchronous Run / trySh — those would stall the whole service and
  // the SSE; src/sandbox/'s podmanRun stays untouched, protected by ADR 0008 and shared with main.ts's long
  // operations); with the project unreadable infra stays absent and the endpoint reads the backend as unknown.
  let infra: { backend: InfraBackend; podman: Podman } | undefined;
  // CI 块（#1125）：forge 名与 checks 档从项目配置取（启动时定死），run / now 缺省（execRun 自带 cwd 与超时、
  // 时钟用 startConsole 的）；读不到项目时 ci 缺省，接口整块回 unknown。 / The CI block (#1125): the forge name
  // and checks mode come from the project config (fixed at startup), run / now defaulting (execRun carries its
  // own cwd and timeout, the clock startConsole's); with the project unreadable ci stays absent and the endpoint
  // answers the whole block unknown.
  let ci: CiConfig | undefined;
  // 一句话派活的远程开关（#1326）：见下面 try 块。 / One-line dispatch's remote switch (#1326): see the try below.
  let dispatchOnRemote: boolean | undefined;
  // 看板规则卡（#1341）：每次请求都 fresh 重读项目配置再推条目——loadOnce 是只读一次的缓存，别复用它，
  // 配置改了规则卡要跟着变（#1342 的说明写：控制台读到的可能比正在跑的控制器新，控制器启动时只读一次）。
  // 脱敏用控制台自己的 consoleRedactor（与服务端整串兜底同源）；配置读不出时闭包抛错，接口回 502
  // （fail-closed），服务照常起。
  // The board rules card (#1341): every request re-reads the project config fresh before deriving the entries —
  // loadOnce caches a single read, never reused here, so the card follows a config rewrite (#1342's copy will
  // note the console may read a config newer than the running controller's, which reads it once at startup).
  // Redaction uses the console's own consoleRedactor (the same source as the server's whole-body backstop); an
  // unreadable config makes the closure throw, the endpoint answers 502 (fail-closed), and the server still
  // starts.
  const rules = (): Promise<BoardRule[]> => loadProject(undefined, { fresh: true }).then((p) => boardRules(p, consoleRedactor(root)));
  // 启动警告（#1410）：项目有页面但门槛没跑浏览器 e2e 那句（startupWarnings，和 doctor 同一个函数），读到项目配置后算一次
  // 交给 startConsole，每帧带在 warnings 键里、总览页画成横幅。读不到项目时保持空数组，不出横幅。
  // Startup warnings (#1410): the pages-without-browser-e2e line (startupWarnings, the same function as doctor's),
  // computed once after the project config loads and handed to startConsole; every frame carries it under the
  // warnings key and the overview draws it as a banner. An empty array with the project unreadable, so no banner.
  let warnings: string[] = [];
  try {
    const project = await loadOnce();
    maxParallel = project.maxParallel ?? null;
    // loadProject 成功就一定带默认值（profile.ts 兜 10 分钟），这里仍只认有限正数（配置手写、防畸形值）。
    // / A successful loadProject always carries the default (profile.ts pads 10 minutes); finite positives only
    // all the same (the config is hand-written, malformed values kept out).
    pollIntervalMs = typeof project.pollIntervalMs === "number" && Number.isFinite(project.pollIntervalMs) && project.pollIntervalMs > 0 ? project.pollIntervalMs : undefined;
    notify = project.notify.targets;
    infra = { backend: backendOf(project), podman: podmanTimed };
    ci = { forge: project.forge.name, checks: project.mergeRequires.checks };
    // 警告文案走 t()：语言按项目配置再设一次，不依赖 todoPanelFor 设过的那次排在前面（#1410）。
    // The warning text goes through t(): the language is set from the project config once more, not relying on
    // todoPanelFor's earlier set having come first (#1410).
    setTermLanguage(project.language);
    warnings = startupWarnings(project, root);
    // 一句话派活的远程开关（#1326）：项目配置的 console.dispatchOnRemote，启动时定死（配置不会中途换）；
    // 读不到项目时保持 undefined，startConsole 按关（false）算——fail-closed。
    // One-line dispatch's remote switch (#1326): the project config's console.dispatchOnRemote, fixed at startup
    // (the config doesn't swap mid-run); it stays undefined when the project is unreadable, and startConsole
    // counts that as off (false) — fail-closed.
    dispatchOnRemote = project.console.dispatchOnRemote;
    manage = {
      forge: redactingForge(project.forge, consoleRedactor(root)),
      labels: project.labels,
      viewer: project.forge.viewerLogin(),
      agentLogin: project.agentLogin,
      refresh: () => panel.refresh(),
      // 放行受保护 PR（#1059）经待办缓存把 PR 号映射回关联议题：只读缓存 getter，绝不在这里碰平台。
      // Allowing a protected PR (#1059) maps the PR number back to its linked issue through the to-do cache: a
      // read-only cache getter, the platform is never touched here.
      todo: () => panel.state(),
    };
  } catch {
    // 配置读不到或身份取不到：maxParallel 保持 null、pollIntervalMs 保持 undefined（阈值按兜底周期算）、manage
    // 缺省（这些路由回 503）、dispatchOnRemote 保持 undefined（派活按关算，#1326），服务照常起；配置读不到时
    // warnings 也保持空数组（不出警告横幅，#1410）。
    // Config unreadable or the identity unreadable: maxParallel stays null, pollIntervalMs stays undefined (the
    // threshold works off the fallback period), manage stays absent (those routes answer 503), dispatchOnRemote
    // stays undefined (dispatch counts as off, #1326), the server still starts; with the config unreadable
    // warnings stays an empty array too (no warning banner, #1410).
  }
  try {
    const console_ = await startConsole({ root, port, todo: panel, deps: depsP, maxParallel: maxParallel ?? undefined, pollIntervalMs, manage, notify, infra, ci, dispatchOnRemote, rules, warnings });
    console.log(console_.url);
    // 首拉：setImmediate 让出事件循环，先让启动流程（listen、打印链接）走完。 / The first pull: setImmediate
    // yields the event loop so startup (listen, printing the link) finishes first.
    setImmediate(() => panel.refresh());
    // 依赖面板的首拉同款：不卡在 listen 之前，也不进每 2 秒的 SSE 循环。 / The deps panel's first pull works the same
    // way: never before the listen, never inside the 2-second SSE loop.
    setImmediate(() => depsP.refresh());
    // Ctrl-C：先关服务（结束 SSE、清定时器、关面板）再退出。 / Ctrl-C: close the server first (ends SSE, clears the timers, closes the panel), then exit.
    process.on("SIGINT", () => {
      void console_.close().then(() => process.exit(0));
    });
  } catch (e) {
    // 服务没起来：先关掉已建好的面板定时器，别留在进程里（进程内调 ui 的测试也不残留）。 / The server didn't start:
    // close the already-built panel's timer first so it doesn't linger (nor in tests that call ui in-process).
    panel.close();
    depsP.close();
    // 只接端口占用这一种，给一句换端口的提示；别的错误照常抛出去。 / Only the taken-port case is caught, with a pick-another-port hint; anything else rethrows.
    if ((e as NodeJS.ErrnoException | undefined)?.code !== "EADDRINUSE") throw e;
    console.error(t(`sandpipe ui：端口 ${port} 被占用，换一个 --port 再试`, `sandpipe ui: port ${port} is already in use; pick another with --port`));
    process.exitCode = 1;
  }
}
