// 控制台服务（sandpipe ui，ADR 0018）：独立进程、只绑 127.0.0.1、node:http 不加依赖。
// 鉴权照预览网关（src/sandbox/preview.ts 的 GATEWAY_SOURCE）：启动时生成 token，带 ?token= 的请求换成
// HttpOnly / SameSite=Strict 的 cookie 后 302 回去掉 token 的地址，之后一律凭 cookie；不设 Max-Age——
// token 在进程存活期间一直有效。所有路由（/、/events、/api/*、未知路径）都先过鉴权：读路由（页面、/events、
// GET /api/nonce）没过一律 401，写路由（POST /api/*，#685）没过一律 403 且带 ?token= 也不换 cookie——写操作
// 不该被一个能猜到 token 的跨站请求顺手发出。Host 头必须指向本机这个端口（127.0.0.1 或 localhost），防
// DNS rebinding，不符合 403。写操作还要过 actions.ts 的 Origin 与一次性 nonce 两道门，GET 永远不写文件。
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
// still has to pass actions.ts's Origin and one-time-nonce gates; GET never writes files. A --port already taken
// answers with one line and exit code 1. GET /events is SSE: one push on connect, then one every 2 seconds
// (JSON-serialized, then the whole string through redaction), each connection clearing its own timer on disconnect,
// and close() ends them all.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createNonces, handleAction, matchApiRoute } from "./actions.ts";
import { consolePage } from "./page.ts";
import { consoleRedactor } from "./redact.ts";
import { consoleSnapshot } from "./snapshot.ts";
import { repoWebBase } from "./queue-panel.ts";
import { todoPanel, type TodoState } from "./todo-panel.ts";
import { sandcastleEnv } from "../models.ts";
import type { Forge } from "../forge.ts";
import { loadProject, type Project } from "../profile.ts";
import { redactingForge } from "../redact.ts";
import { rawScope, resolveScope, type Scope } from "../scope.ts";
import { newToken } from "../sandbox/preview.ts";
import { gatherTodoInput } from "../todo.ts";
import { setTermLanguage, t } from "../term.ts";

/** SSE 推送间隔。 / The SSE push interval. */
const SSE_INTERVAL_MS = 2_000;
/** 会话 cookie 名（预览网关的是 sandpipe_preview，这里分开避免互相盖）。 / The session cookie's name (the preview gateway uses sandpipe_preview; separate so they never overwrite each other). */
const COOKIE = "sandpipe_ui";

/** sha256 后先比长度再 timingSafeEqual（照 GATEWAY_SOURCE 的 ok）。 / sha256 first, then a length compare before timingSafeEqual (following GATEWAY_SOURCE's ok). */
const tokenOk = (tok: string | undefined, hash: string): boolean => {
  if (!tok || !hash) return false;
  const a = Buffer.from(createHash("sha256").update(tok).digest("hex"));
  const b = Buffer.from(hash);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** 从 Cookie 头取本控制台的 cookie 值。 / Reads this console's cookie value out of the Cookie header. */
const cookieOf = (header: string | undefined): string | undefined => {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(header ?? "");
  return m ? m[1] : undefined;
};

/** Host 头必须指向本机这个端口（DNS rebinding 防线）。 / The Host header must name this local port (the DNS-rebinding guard). */
const hostOk = (header: string | undefined, port: number): boolean =>
  header === `127.0.0.1:${port}` || header === `localhost:${port}`;

/** 是不是写路由（POST 打到四个写操作之一）：鉴权层据此区分 401（读路由）和 403（写路由）。 / Whether this is a write route (a POST hitting one of the four write actions): the auth layer tells 401 (read routes) from 403 (write routes) by it. */
const writeRoute = (pathname: string, method: string | undefined): boolean => method === "POST" && matchApiRoute(pathname)?.kind === "action";

/** 单值化一个请求头：多值（node 拼成的数组）算没带，fail-closed。 / Narrows a request header to one value: multi-valued (node's array) counts as absent, fail-closed. */
const headerOne = (v: string | string[] | undefined): string | undefined => (typeof v === "string" ? v : undefined);

/** 一个 SSE 客户端：响应和它自己的推送定时器。 / One SSE client: the response plus its own push timer. */
type Client = { res: ServerResponse; timer: NodeJS.Timeout };

/**
 * 起控制台服务（测试在进程内直接调，用 port: 0 拿随机端口）。todo 传待办面板（ui 建，测试传假的）时快照带上
 * 它的缓存 state——只读缓存，绝不在这里碰平台；不传时不带 todo 键，行为和原来一样。now 只注入 nonce 表的时钟
 * （测试验过期用）。POST /api/* 的写操作交给 actions.ts 的 handleAction（Origin + 一次性 nonce 两道门在那边，
 * nonce 表放在这里的闭包里）；GET /api/nonce 只发 nonce、不写文件。返回打印给用户的链接（token 只在这里出现
 * 一次）、实际绑到的地址和端口、在连的 SSE 数（测试观察断开清理用）和 close()；listen 失败（端口被占用等）
 * reject 给 ui() 接住；close() 结束全部 SSE、清掉定时器、停掉监听并关掉面板的定时器，ui() 在 SIGINT 里调它。
 * Starts the console (tests call it in-process, with port: 0 for a random port). With todo — the to-do panel (built
 * by ui, a fake in tests) — the snapshot carries its cached state, cache reads only, the platform is never touched
 * here; without it the snapshot has no todo key and behaves exactly as before. now only injects the nonce table's
 * clock (tests checking expiry). POST /api/* writes go to actions.ts's handleAction (the Origin and one-time-nonce
 * gates live there, the nonce table in this closure); GET /api/nonce issues a nonce and writes nothing. Returns the
 * link printed for the user (the token shows up only there), the address and port actually bound, the live SSE count
 * (tests watch it to check disconnect cleanup) and close(); listen failures (a taken port and the like) reject for
 * ui() to catch; close() ends every SSE connection, clears the timers, stops the listener and closes the panel's
 * timer too — ui() calls it from SIGINT.
 */
export async function startConsole(o: { root: string; port?: number; todo?: { state(): TodoState; close(): void }; now?: () => number; maxParallel?: number }): Promise<{ url: string; host: string; port: number; sseClients(): number; close(): Promise<void> }> {
  const { token, hash } = newToken();
  // nonce 表在闭包里（#685）：页面每次操作前 GET /api/nonce 取一个新的一次性 nonce。 / The nonce table lives in
  // the closure (#685): the page fetches a fresh one-time nonce from GET /api/nonce before each action.
  const nonces = createNonces(o.now);
  // 快照的每个字符串都要过脱敏：gateTail 每行在序列化前进一遍（秘密值带引号、反斜杠、换行时整串替换匹配不上），
  // 整串 JSON 序列化之后再过一遍兜底。 / Every string in the snapshot goes through redaction: gateTail passes line by
  // line before serialization (a secret with quotes, backslashes or newlines never matches after the whole-string
  // pass), then the whole JSON-serialized string goes through once more as the second layer.
  const redact = consoleRedactor(o.root);
  // 队列面板的 issue 链接前缀启动时算一次（解析本地 git remote，不连平台）；不能每 2 秒跑一次 git。
  // The queue panel's issue-URL prefix is computed once at startup (parsing the local git remote, never the
  // platform); git must not run every 2 seconds.
  const webBase = repoWebBase(o.root);
  // maxParallel 透传给快照（状态条「运行中 N / max」用；没传 = 读不到项目配置，页面显示 —）。
  // maxParallel passes through to the snapshot (for the strip's "running N / max"; absent = the project config
  // couldn't be read, the page shows —).
  const line = (): string => redact(JSON.stringify({ ...consoleSnapshot(o.root, {}, redact, webBase, o.maxParallel ?? null), ...(o.todo ? { todo: o.todo.state() } : {}) }));
  const clients = new Set<Client>();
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
        "set-cookie": `${COOKIE}=${q}; HttpOnly; SameSite=Strict; Path=/`,
        location: `${u.pathname}${u.search}`,
      });
      res.end();
      return;
    }
    if (!tokenOk(cookieOf(req.headers.cookie), hash)) {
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
      // 写操作只认 POST（GET 永远不写文件），请求体不用、直接丢掉。 / Writes only take POST (GET never writes
      // files); the request body is unused and just drained.
      if (req.method !== "POST") {
        deny(res, 405, t("sandpipe ui：这个接口只认 POST", "sandpipe ui: this endpoint only accepts POST"));
        return;
      }
      req.resume();
      void handleAction(o.root, { action: route.action, rawTarget: route.rawTarget, origin: headerOne(req.headers.origin), nonce: headerOne(req.headers["x-sandpipe-nonce"]) }, { nonces, port })
        .then((out) => {
          res.writeHead(out.status, { "content-type": "application/json; charset=utf-8" });
          res.end(`${JSON.stringify(out.body)}\n`);
        })
        .catch(() => {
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
  // host 取实际绑到的地址：测试锁「只绑 127.0.0.1」读的就是它，url 也由它拼。 / host is the address actually bound: the test locking "binds 127.0.0.1 only" reads it, and the url is built from it.
  const host = typeof address === "object" && address ? address.address : "127.0.0.1";
  const port = typeof address === "object" && address ? address.port : (o.port ?? 0);
  const close = async (): Promise<void> => {
    // 面板的定时器一并清掉（SIGINT / 测试收尾走这里）。 / The panel's timer is cleared here too (SIGINT / test teardown).
    o.todo?.close();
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
  return todoPanel({
    gather: (now) => {
      if (!resolved) {
        scope = resolveScope(rawScope(process.env.SANDCASTLE_SCOPE, sandcastleEnv().SANDCASTLE_SCOPE), () => forge.viewerLogin());
        resolved = true;
      }
      return gatherTodoInput(forge, labels, root, now, scope);
    },
    redact,
  });
}

/**
 * `sandpipe ui [--port <端口>]`：起服务并打印带 token 的链接（顺带建好待办面板），首拉用 setImmediate 放在链接
 * 之后——gather 同步调 forge（几秒），不能卡在 listen 之前或请求路径里（ADR 0018 接受这个卡顿）；之后每 2 分钟
 * 一次，一直挂着到 Ctrl-C。
 * `sandpipe ui [--port <port>]`: starts the server and prints the token-bearing link (building the to-do panel on
 * the way), with the first pull behind setImmediate after the link — gather calls the forge synchronously (a few
 * seconds), so it must not block the listen or sit in the request path (ADR 0018 accepts that pause); every 2
 * minutes after that, up until Ctrl-C.
 */
export async function ui(argv: string[], root: string = process.cwd()): Promise<void> {
  const portAt = argv.indexOf("--port");
  const port = portAt >= 0 ? Number(argv[portAt + 1]) : undefined;
  const usage = t("用法：sandpipe ui [--port <端口>]", "Usage: sandpipe ui [--port <port>]");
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
  const panel = await todoPanelFor(root, { loadProject: loadOnce });
  let maxParallel: number | null = null;
  try {
    maxParallel = (await loadOnce()).maxParallel ?? null;
  } catch {
    // 配置读不到：快照的 maxParallel 保持 null。 / Config unreadable: the snapshot's maxParallel stays null.
  }
  try {
    const console_ = await startConsole({ root, port, todo: panel, maxParallel: maxParallel ?? undefined });
    console.log(console_.url);
    // 首拉：setImmediate 让出事件循环，先让启动流程（listen、打印链接）走完。 / The first pull: setImmediate
    // yields the event loop so startup (listen, printing the link) finishes first.
    setImmediate(() => panel.refresh());
    // Ctrl-C：先关服务（结束 SSE、清定时器、关面板）再退出。 / Ctrl-C: close the server first (ends SSE, clears the timers, closes the panel), then exit.
    process.on("SIGINT", () => {
      void console_.close().then(() => process.exit(0));
    });
  } catch (e) {
    // 服务没起来：先关掉已建好的面板定时器，别留在进程里（进程内调 ui 的测试也不残留）。 / The server didn't start:
    // close the already-built panel's timer first so it doesn't linger (nor in tests that call ui in-process).
    panel.close();
    // 只接端口占用这一种，给一句换端口的提示；别的错误照常抛出去。 / Only the taken-port case is caught, with a pick-another-port hint; anything else rethrows.
    if ((e as NodeJS.ErrnoException | undefined)?.code !== "EADDRINUSE") throw e;
    console.error(t(`sandpipe ui：端口 ${port} 被占用，换一个 --port 再试`, `sandpipe ui: port ${port} is already in use; pick another with --port`));
    process.exitCode = 1;
  }
}
