// 控制台第二期 A7 的场景走通 e2e（#1009，#970 的 Scenario）：进程内起控制台（假 forge + 真 todoPanel），
// 一个用例锁新外壳的页面结构与四块面板的数据来源（导航八项、状态条 5 格、主题切换 / 命令面板 / 帮助 / 决定弹窗、
// 收件箱与运行 / 待办 / 队列 / 用量 / 限额面板，首帧 SSE 快照 controller 在线、待办含 stuck 议题），一个用例锁
// 租约过期时首帧 controller 离线、页面带离线横幅元素，一个用例把人工决定走完整条链路：/api/stuck 的选项 A、B
// → 取 nonce → choice=B 过三道门 → 假 forge 发「决定：B（经控制台）」、依次摘 stuck 与 ready-for-human、
// 从不加 decided → setImmediate 刷新后新开 /events 的首帧里这条 stuck 待办消失 → console-actions.jsonl 多一行
// decide。SSE 间隔是常量不能注入：消失 / 在场都各开一条新连接读首帧，读完 cancel，不等第二帧。
// The scenario e2e for console phase 2 A7 (#1009, #970's Scenario): the console starts in-process (fake forge +
// real todoPanel). One case locks the new shell's page structure and where the four panels' data comes from (8 nav
// items, 5 strip stats, theme toggle / command palette / help / decide dialog, the inbox and running / to-do /
// queue / usage / limits panels; the first SSE frame's controller online and the to-do carrying the stuck issue).
// One case locks the expired lease: the first frame's controller offline and the page carrying the offline banner
// element. One case walks the whole manual decision: /api/stuck's options A and B → fetch a nonce → choice=B past
// the three gates → the fake forge posts "决定：B（经控制台）", removes stuck then ready-for-human in order, never
// adds decided → after the setImmediate refresh a NEW /events connection's first frame no longer carries that stuck
// item → console-actions.jsonl gains one decide line. The SSE interval is a constant and can't be injected: presence
// and absence each open their own connection and read the first frame only, then cancel.
import { request } from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACTION_LOG_FILE, type ManageDeps } from "../src/console/actions.ts";
import type { Forge } from "../src/forge.ts";
import type { InfraBackend } from "../src/console/infra-env.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { startConsole, startupWarnings } from "../src/console/server.ts";
import { consolePage } from "../src/console/page.ts";
import { consoleStyle } from "../src/console/page-style.ts";
import { repoHash6, type Podman } from "../src/sandbox/services.ts";
import type { CiConfig, CiRun } from "../src/console/infra-ci.ts";
import { todoPanel, type TodoState } from "../src/console/todo-panel.ts";
import type { DepsState } from "../src/console/deps-panel.ts";
import type { ConsoleSnapshot } from "../src/console/snapshot.ts";
import { NOTIFY_STATE_FILE } from "../src/notify-policy.ts";
import { EVENTS_FILE, type FailureEvent } from "../src/events.ts";
import { writeQueueSnapshot } from "../src/queue-snapshot.ts";
import { DEFAULT_LABELS, resolveProject } from "../src/profile.ts";
import { MERGES_FILE } from "../src/metrics.ts";
import type { CiDrift } from "../src/console/ci-drift.ts";
import { canonical } from "../src/projects.ts";
import { buildTodo } from "../src/todo.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";
import { newDeliveryId, saveDeliveryState } from "../src/delivery-state.ts";
// 场景夹具与假 forge 挪进了 test/console-demo.ts（#1062：演示器与 e2e 共用这一份）。 / The scenario fixtures and
// the fake forge moved into test/console-demo.ts (#1062: the demo and the e2e share this one copy).
import { AGENT_LOGIN, commentsFor, demoDeps, DEMO_RUNNING_DELIVERY, DEMO_STALE_CONSOLE_PORT, DEMO_WEBHOOK_URL, demoDepsPanel, gatherFor, HOST_LOGIN, ISSUE, makeForge, PR_OPEN_ISSUE, PR_OPEN_PR, seedConsoleDemo, seedFactoryDemo, writeFreshLease, writeScenarioFiles, writeStaleLease } from "./console-demo.ts";
import { consoleRecordPath } from "../src/console/console-record.ts";
import { bannerDoc } from "./console-dom.ts";

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-e2e-"));
  dirs.push(d);
  return d;
};
beforeEach(() => {
  setTermLanguage("zh", {});
});
afterEach(async () => {
  setTermLanguage("zh", {});
  resetSecretsForTest();
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 起一个随机端口的服务（todo / deps / manage / maxParallel / pollIntervalMs / infra / ci 都手动传，ui() 不参与），自动登记收尾。 / Starts a server on a random port (todo / deps / manage / maxParallel / pollIntervalMs / infra / ci all passed by hand — ui() stays out of it), registered for teardown. */
const started = async (o: { root: string; todo?: { state(): TodoState; close(): void }; deps?: { state(): DepsState; close(): void }; manage?: ManageDeps; maxParallel?: number; pollIntervalMs?: number; infra?: { backend: InfraBackend; podman?: Podman }; ci?: CiConfig; projectsFile?: string; dispatchOnRemote?: boolean; dispatchHost?: string; onlyEnv?: string }) => {
  const c = await startConsole({ ...o, port: 0 });
  servers.push(c);
  return c;
};

/** node:http 的请求（fetch 会拦 Host 等头，这里全可自定义；Host 默认指向本机端口）。 / A request through node:http (fetch refuses Host and friends; all settable here, Host defaulting to this local port). */
const rawApi = (port: number, path: string, o: { method?: string; cookie?: string; origin?: string; nonce?: string; body?: string; contentType?: string } = {}): Promise<{ status: number | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}` };
    if (o.cookie !== undefined) headers.cookie = o.cookie;
    if (o.origin !== undefined) headers.origin = o.origin;
    if (o.nonce !== undefined) headers["x-sandpipe-nonce"] = o.nonce;
    if (o.contentType !== undefined) headers["content-type"] = o.contentType;
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end(o.body);
  });

/** 带 token 访问一次，拿 Set-Cookie 的名值对（后续请求凭它放行）。 / One visit with the token, taking the Set-Cookie pair (later requests ride on it). */
const cookieFor = async (c: { port: number; url: string }): Promise<string> => {
  const token = new URL(c.url).searchParams.get("token")!;
  const auth = await fetch(`http://127.0.0.1:${c.port}/?token=${token}`, { redirect: "manual" });
  return (auth.headers.get("set-cookie") ?? "").split(";")[0];
};

/** 已登录客户端的一次性 nonce（GET /api/nonce，cookie 门内）。 / A logged-in client's one-time nonce (GET /api/nonce, inside the cookie gate). */
const nonceOf = async (c: { port: number }, cookie: string): Promise<string> => {
  const r = await rawApi(c.port, "/api/nonce", { cookie });
  expect(r.status).toBe(200);
  return (JSON.parse(r.body) as { nonce: string }).nonce;
};

/** 带三道门与表单类型的 POST（Origin 是控制台自己的地址）。 / A POST with all three gates and the form content type (the Origin is the console's own address). */
const postForm = (c: { port: number }, cookie: string, path: string, nonce: string, body: string): Promise<{ status: number | undefined; body: string }> =>
  rawApi(c.port, path, { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce, body, contentType: "application/x-www-form-urlencoded" });

/** 读 SSE 流的第一块。 / Reads the first chunk of the SSE stream. */
const firstChunk = async (res: Response): Promise<string> => {
  const reader = res.body!.getReader();
  const { value } = await reader.read();
  void reader.cancel();
  return new TextDecoder().decode(value);
};

/** 一帧快照：快照本体加帧里另带的键——待办、派活开关、启动警告（#1410）、门槛与 CI 的近期一致性（#1412）。 / A frame: the snapshot plus the keys the frame adds — to-do, the dispatch switch, startup warnings (#1410), gate-vs-CI agreement (#1412). */
type Snap = ConsoleSnapshot & { todo?: TodoState; dispatch?: boolean; warnings?: string[]; ciDrift?: CiDrift };

/** 新开一条 /events 读首帧快照（SSE 间隔是常量，不能在同一连接上等第二帧），读完 cancel。 / Opens a NEW /events connection and reads the first frame's snapshot (the SSE interval is a constant — never wait for a second frame on the same connection), then cancels. */
const firstFrame = async (c: { port: number }, cookie: string): Promise<Snap> => {
  const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie } });
  expect(res.status).toBe(200);
  const chunk = await firstChunk(res);
  expect(chunk).toMatch(/^data: /);
  return JSON.parse(chunk.slice("data: ".length)) as Snap;
};

// —— 场景夹具（#1062 起挪进 test/console-demo.ts，与演示器共用）：一个 stuck 议题（#953）+ 一条在跑交付 + 队列 / 用量 / 限额文件 ——
// —— The scenario fixtures (moved into test/console-demo.ts in #1062, shared with the demo): one stuck issue (#953) + one running delivery + queue / usage / limits files. ——

/** 新外壳的页面锚点（page.ts）：导航八项之外的结构都在这份清单里。 / The new shell's page anchors (page.ts): everything beyond the 8 nav items lives in this list. */
const ANCHORS = [
  '<div class="status-strip" id="strip"',
  'id="stat-controller"',
  'id="stat-running"',
  'id="stat-limits"',
  'id="stat-ago"',
  'id="stat-sse"',
  'id="theme-btn"',
  'id="cmdk-btn"',
  '<dialog id="cmdk"',
  '<dialog id="help-dlg"',
  '<dialog id="decide-dlg"',
  '<section class="card" id="inbox"',
  '<section class="card" id="notify-card" hidden>',
  '<table id="notify-table">',
  '<table id="running">',
  '<table id="queue">',
  '<ul id="todo-list"></ul>',
  '<div class="table-scroll"><table id="usage-table"></table></div>',
  '<div class="table-scroll"><table id="limits-table"></table></div>',
  'id="banner-offline"',
];

describe("控制台场景走通 e2e（#1009）", () => {
  it("新外壳与四块面板（验收标准 1）：token 换 cookie 后页面带导航八项、状态条、主题 / 命令面板 / 帮助 / 决定弹窗与离线横幅锚点，首帧快照在线且四块面板各有数据", async () => {
    const root = tempDir();
    writeFreshLease(root);
    writeScenarioFiles(root);
    // 1120 的快照标题夹着假密钥 DEMO_WEBHOOK_URL：演示进程经 .env 认得它，这里照 #1035 的做法用 registerSecret 登记同一值。
    // / 1120's snapshot title carries the fake secret DEMO_WEBHOOK_URL: the demo knows it through the .env; here the
    // same value is registered via registerSecret, as #1035 does.
    registerSecret(DEMO_WEBHOOK_URL);
    const { forge } = makeForge({ comments: commentsFor() });
    const panel = todoPanel({ gather: gatherFor(forge), redact: consoleRedactor(root) });
    panel.refresh();
    const manage: ManageDeps = { forge, labels: { stuck: DEFAULT_LABELS.stuck, readyForHuman: DEFAULT_LABELS.readyForHuman, picked: DEFAULT_LABELS.picked, allowProtected: DEFAULT_LABELS.allowProtected, readyForAgent: DEFAULT_LABELS.readyForAgent }, viewer: HOST_LOGIN, agentLogin: AGENT_LOGIN, refresh: () => panel.refresh() };
    const c = await started({ root, todo: panel, manage, maxParallel: 3 });
    // ?token= 先换 cookie（302），页面 GET 的 Host 头指向本机端口（DNS rebinding 防线在门内）。 / ?token= swaps for
    // the cookie first (302); the page GET's Host header names this local port (the DNS-rebinding guard inside).
    const cookie = await cookieFor(c);
    // cookie 名带端口（#1381）。 / The cookie name carries the port (#1381).
    expect(cookie.startsWith(`sandpipe_ui_${c.port}=`)).toBe(true);
    const token = new URL(c.url).searchParams.get("token")!;
    const withToken = await rawApi(c.port, `/?token=${token}`);
    expect(withToken.status).toBe(302);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    // 导航恰好八项、顺序固定（深链接的路由名；看板排在依赖图与趋势之间 #1303，工厂排在趋势与运行环境之间
    // #1322）。 / Exactly 8 nav items in a fixed order (the deep links' route names; board sits between deps and
    // trends #1303, factory between trends and infra #1322).
    const nav = page.body.slice(page.body.indexOf('<nav class="nav"'), page.body.indexOf("</nav>"));
    expect([...nav.matchAll(/data-route="([a-z]+)"/g)].map((m) => m[1])).toEqual(["overview", "issues", "deps", "board", "trends", "factory", "infra", "settings"]);
    expect(nav).toContain('href="#/trends"');
    for (const a of ANCHORS) expect(page.body, a).toContain(a);
    // 主题切换、深链接、键盘的机制都在页内脚本里（截图核对前的进程内锁）。 / The theme toggle, deep links and
    // keyboard all live in the inline script (the in-process lock ahead of the screenshot check).
    expect(page.body).toContain('localStorage.getItem("sandpipe-theme")');
    expect(page.body).toContain('setAttribute("data-theme"');
    expect(page.body).toContain('addEventListener("hashchange", route)');
    expect(page.body).toContain("e.ctrlKey || e.metaKey");
    // 首帧快照：控制器在线、maxParallel 透传、待办含那条 stuck、四块面板各有夹具数据。 / The first frame: the
    // controller online, maxParallel passed through, the to-do carrying the stuck item, all four panels with fixture data.
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("online");
    expect(snap.maxParallel).toBe(3);
    expect(snap.todo?.items.filter((i) => i.kind === "stuck").map((i) => i.issue)).toEqual([ISSUE]);
    expect(snap.running.map((r) => r.issue)).toEqual(["258"]);
    expect(snap.queue.status).toBe("fresh");
    // #1109：队列快照带标题的在跑 258（和在跑交付同号）与带 blockers 原因的跳过 1101——行序 scheduled / running
    // 在前、组内按号升序；标题经服务端净化后原样，跳过行的原因和总览队列面板同一行同文案；#1216 起还有一行
    // 与在跑 258 文件冲突的跳过 1102（英文演示看得到改后的修饰读法）。
    // / #1109: the queue snapshot's running 258 with a title (same number as the running delivery) and skipped
    // 1101 with a blockers reason — row order scheduled / running first, ascending by number within the group; the
    // title comes out as written (cleaned server-side), the skipped row's reason is the same copy as the overview
    // queue panel's row; since #1216 a skipped 1102 conflicting with the running 258 also joins (the English demo
    // can see the reworded qualifier).
    expect(snap.queue.rows.map((r) => [r.issue, r.state, r.title])).toEqual([
      ["258", "running", "队列快照的标题贯通到议题页"],
      [ISSUE, "scheduled", null],
      ["1009", "scheduled", null],
      ["1120", "scheduled", `快照标题净化演示：接入方式 *** ${"长".repeat(182)}`],
      ["1101", "skipped", null],
      ["1102", "skipped", null],
    ]);
    expect(snap.queue.rows[4]?.reason).toBe("在等 #1100 关闭");
    // #1216：文件冲突行进演示快照，英文浏览器验收看得到改后的修饰读法。 / #1216: the fileConflict row joins the
    // demo snapshot so the English browser check can see the reworded qualifier.
    expect(snap.queue.rows[5]?.reason).toBe("和正在做的 #258 都改 src/queue.ts");
    expect(snap.usage.today).toEqual([{ profile: "glm", phase: "implement", tokens: 120 }]);
    expect(snap.limits.map((l) => l.profile)).toEqual(["glm"]);
    panel.close();
  });

  it("运行环境页执行槽位（#1113 验收标准 3）：两格占用、其余空闲——maxParallel 4 时快照 infra.max 为 4、两条在跑交付各占一格，演示限额未过期所以空槽原因取 limit，页面带 #/infra 导航入口与路由区块（不改共享演示数据）", async () => {
    const root = tempDir();
    writeFreshLease(root);
    writeScenarioFiles(root);
    // 在共享场景上再写一条在跑交付（不碰 console-demo.ts 本身，README 截图与 console-demo.test.ts 不受影响）：
    // 777 不在队列快照里，议题页标题的回退会落到「—」。 / One more running delivery on top of the shared
    // scenario (console-demo.ts itself untouched, so the README screenshots and console-demo.test.ts stay put):
    // 777 isn't in the queue snapshot, the issue page's title fallback lands on "—".
    saveDeliveryState(root, {
      repo: root, issue: "777", delivery: "777-20261129040740", attempt: 1, attempts: 1,
      phase: "implement", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
      // 有效租约下 owner 缺失会判成遗留（#1161）：777 该照旧在跑，owner 照 writeFreshLease 的口径写当前进程。
      // / Under a valid lease a missing owner judges leftover (#1161): 777 should stay running, so its owner is
      // written as this process, matching writeFreshLease.
      resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
    });
    const c = await started({ root, maxParallel: 4 });
    const cookie = await cookieFor(c);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    // 侧栏入口在趋势和设置之间，主区带路由区块（默认隐藏，亮不亮由脚本按 hash 决定）。 / The nav entry sits
    // between trends and settings, the main area carries the route section (hidden by default; the script
    // decides visibility from the hash).
    expect(page.body).toContain('<a href="#/infra" data-route="infra">');
    expect(page.body).toContain('<section data-route="infra" id="route-infra" hidden>');
    expect(page.body).toContain('<ul class="slots" id="infra-slots">');
    const snap = await firstFrame(c, cookie);
    expect(snap.running.map((r) => r.issue)).toEqual(["258", "777"]);
    expect(snap.infra.max).toBe(4);
    // 演示限额（glm，until 在一分钟后）没过期：空槽原因按优先级取 limit，带 ISO 恢复时刻。 / The demo limit
    // (glm, until a minute out) hasn't expired: the empty-slot reason takes limit by priority, carrying an ISO
    // reset time.
    expect(snap.infra.reason).toEqual({ kind: "limit", until: expect.any(String) });
  });

  it("遗留交付记录整个场景（#1138 验收标准 1）：控制器不在线且 #258 的记录超过 24 小时——快照 running 为空、stale 单独带它，/api/infra 的 running 为 0，页面带 if-stale 骨架与中英文案；控制器在线时同一条记录照旧在跑", async () => {
    // —— 不在线场景：过期租约（pid 99999）+ 共享场景的 #258，交付 id 写死 2026-11-29（超过 24 小时；夹具默认按当前时间生成）。
    // / The offline scenario: an expired lease (pid 99999) plus the shared scenario's #258 with a delivery id pinned to
    // 2026-11-29 (past 24 hours; the fixture defaults to the current time).
    const root = tempDir();
    writeStaleLease(root);
    writeScenarioFiles(root, "258-20261129040735");
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("offline");
    expect(snap.running).toEqual([]);
    expect(snap.stale.map((r) => [r.issue, r.phase])).toEqual([["258", "gate"]]);
    const raw = await rawApi(c.port, "/api/infra", { cookie });
    expect(raw.status).toBe(200);
    // 「在跑交付」同样不算它：未知后端只回后端名与个数。 / The "deliveries running" count drops it too: an
    // unknown backend answers only the backend name and the count.
    expect((JSON.parse(raw.body) as { backend: string; running: number }).running).toBe(0);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    // 页面骨架：if-stale 隐藏文案与中文原文（{n} 是占位符原样出现，替换在客户端画格子时做；页面随服务端语言
    // 出中文，英文原文在 console-server.test.ts 单独断言）。
    // / The page skeleton: the if-stale hidden copy with the Chinese original ({n} appears verbatim — the client
    // swaps it while drawing the cell; the page follows the server's language, the English original is asserted
    // separately in console-server.test.ts).
    expect(page.body).toContain('<span id="if-stale" hidden>');
    expect(page.body).toContain("上次记录 #{n} · 控制器不在线");
    // —— 在线场景：新鲜租约，同一条 #258 记录照旧算在跑。 / The online scenario: a fresh lease, the very same
    // #258 record still counts as running.
    const root2 = tempDir();
    writeFreshLease(root2);
    writeScenarioFiles(root2, "258-20261129040735");
    const c2 = await started({ root: root2 });
    const cookie2 = await cookieFor(c2);
    const snap2 = await firstFrame(c2, cookie2);
    expect(snap2.controller).toBe("online");
    expect(snap2.running.map((r) => r.issue)).toEqual(["258"]);
    expect(snap2.stale).toEqual([]);
    const raw2 = await rawApi(c2.port, "/api/infra", { cookie: cookie2 });
    expect((JSON.parse(raw2.body) as { running: number }).running).toBe(1);
  });

  // #1284：390px 窄屏所有页面不横向溢出的条件锁在结构与样式上（真实的 scrollWidth 由 verify 的浏览器验收逐页
  // 实测，见议题 Browser check；decided 评论选了方案 A，不加 Playwright 依赖）。五张宽表（总览运行表、议题页
  // 运行表、设置页推送目标表、趋势页两张展开数据表 #tr-daily-table / #tr-fail-table，后者 #1289 补上）各包一
  // 层 .table-scroll 在容器里横向滚动；#notify-denied 在 ≤1100px（窄屏加 #1298 评审打回的中间宽度
  // 901～1100）放开换行、抵消宽屏的省略号截断（宽屏单行截断属于 #1298）；趋势页两张 SVG 图（trDailyChart
  // 的 .trend-chart、trFailChart 的 .stack-bar）设 max-width:100% 随容器缩放；运行表的阶段 / 已用时长格加
  // cell-nowrap 窄屏不折行；表头本来就全局 nowrap；看板页窄屏的三条规则（#1306：五列退单列、四统计退两列、
  // 类型标签放开换行）也锁在 ≤900px 的媒体查询块里。
  // / #1284: the conditions for "no horizontal overflow at 390px on any page" are locked as structure and style
  // (the real scrollWidth is measured page by page by verify's browser acceptance, see the issue's Browser
  // check; the decided comment picked option A, no Playwright dependency). The five wide tables (the overview
  // runs table, the issue page's runs table, the settings page's push-targets table, and the trends page's two
  // expandable data tables #tr-daily-table / #tr-fail-table, the latter added by #1289) each sit in a
  // .table-scroll wrapper and scroll inside it; #notify-denied wraps again at ≤1100px (the narrow range plus
  // mid widths 901–1100 from #1298's review rejection) and undoes the wide-screen ellipsis truncation (that
  // single line belongs to #1298); the trends page's two SVG figures (trDailyChart's .trend-chart,
  // trFailChart's .stack-bar) set max-width:100% and scale with their container; the runs table's phase /
  // elapsed cells carry cell-nowrap so they never fold on narrow screens; headers were already nowrap globally;
  // the board page's three narrow-screen rules (#1306: five columns fall to one, the counters to two, the type
  // tags wrap) are locked inside the ≤900px media-query block too.
  it("窄屏不横向溢出（#1284）：#running、#issue-runs、#notify-table、趋势页 #tr-daily-table 与 #tr-fail-table（#1289）各在 .table-scroll 里，#notify-denied 中间宽度与窄屏（≤1100px）能换行、趋势 SVG max-width:100%、运行表阶段与时长两格 nowrap、看板 ≤900px 三条规则（#1306）、工厂卡「打开控制台」链接与提示 anywhere（#1382）、总览队列表（#1419）；英文夹具再断言一遍", async () => {
    // 页面结构断言随服务端语言跑一遍（标签随语言变，结构不变）；样式断言语言无关，一并放进每组。
    // / The page-structure assertions run once per server language (labels follow the language, the structure
    // doesn't change); the style assertions are language-independent and ride along in each group.
    const expectNarrowSafe = async (srv: { port: number; url: string }): Promise<void> => {
      const page = (await rawApi(srv.port, "/", { cookie: await cookieFor(srv) })).body;
      expect(page).toContain('<div class="table-scroll">\n<table id="running">');
      // 总览队列表（#1419）：状态格 nowrap，英文「ended (snapshot not updated)」在 390px 下把表撑到 392px。
      // / The overview queue table (#1419): the state cell is nowrap, and the English "ended (snapshot not
      // updated)" pushed the table to 392px at 390px wide.
      expect(page).toContain('<div class="table-scroll">\n<table id="queue">');
      expect(page).toContain('<div class="table-scroll"><table id="issue-runs"></table></div>');
      expect(page).toContain('<div class="table-scroll"><table id="notify-table"></table></div>');
      // 趋势页两张展开数据表也在滚动容器里（#1289：Failure causes 展开后英文 390px 溢出到 400px）。
      // / The trends page's two expandable data tables sit in the scroll container too (#1289: Failure causes
      // overflowed to 400px at 390px wide in English once expanded).
      expect(page).toContain('<div class="table-scroll"><table><tbody id="tr-daily-tbody"></tbody></table></div>');
      expect(page).toContain('<div class="table-scroll"><table><tbody id="tr-fail-tbody"></tbody></table></div>');
      // 表头窄屏不折行：th 全局 nowrap（#1284 验收标准 3）。 / Headers never fold on narrow screens: th is
      // nowrap globally (#1284's acceptance 3).
      expect(consoleStyle()).toMatch(/th \{[^}]*white-space:nowrap/);
      // #1298：宽屏整段提示放不下单行，说明在 .top-actions 里收缩、省略号截断，状态条不收缩（Live 和限额
      // 徽章不再被裁）；#1049 的单行保留给宽屏，≤1100px 放开换行、抵消截断（评审打回后中间宽度 901～1100
      // 也换行：状态条不收缩，这个区间单行放不下状态条加按钮组，会把整页撑宽）。 / #1298: the wide-screen
      // line can't hold the whole note, so the note shrinks inside .top-actions and truncates with an ellipsis
      // while the status strip stops shrinking (the Live and limits badges are no longer clipped); #1049's
      // single line stays for wide screens, and screens at ≤1100px wrap again and undo the truncation (the
      // review rejection folded mid widths 901–1100 in: with the strip not shrinking, this range can't fit the
      // strip plus the action group on one line and would widen the page).
      expect(consoleStyle()).toContain("#notify-denied { white-space:nowrap; min-width:0; overflow:hidden; text-overflow:ellipsis; }");
      expect(consoleStyle()).toContain(".top-actions { display:flex; gap:4px; align-items:center; min-width:0; }");
      expect(consoleStyle()).toContain(".status-strip { display:flex; align-items:center; gap:4px; flex:1 0 auto; font-size:13px; }");
      expect(consoleStyle()).not.toContain("flex:1; min-width:0; overflow:hidden");
      expect(consoleStyle()).toContain("#notify-denied { white-space:normal; overflow:visible; text-overflow:clip; }");
      // 评审打回：顶栏换行策略从 ≤900px 延伸到 ≤1100px——顶栏多行、行高放开，状态条独立成行、内部仍可换行
      // （徽章不被裁），按钮组放不下能换行（英文三个按钮合起来 369.5px，#1289 验收发现把整页撑到 394px），
      // 页面主体仍到 ≤900px 才退化。 / Review rejection: the top-bar wrap strategy extends from ≤900px up to
      // ≤1100px — the top bar goes multi-line with its height freed, the strip gets its own row and can still
      // wrap inside it (badges unclipped), the action group wraps when out of room (the three English buttons
      // add up to 369.5px and #1289's check found them pushing the page to 394px), and the page body still only
      // degrades at ≤900px.
      expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?\.topbar \{ flex-wrap:wrap; height:auto; padding:8px 12px; gap:8px; \}/);
      expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?\.app \{ grid-template-rows:auto 1fr; \}/);
      expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?\.status-strip \{ order:3; flex-basis:100%; flex-wrap:wrap; overflow:visible; \}/);
      expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?\.top-actions \{ flex-wrap:wrap; min-width:0; \}/);
      expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?#notify-denied \{ white-space:normal; overflow:visible; text-overflow:clip; \}/);
      // 顺序锁：≤900px 时两条查询都生效，窄屏的 .app 列数行数必须盖住中间宽度的，1100 的查询排在 900 之前。
      // / Order lock: at ≤900px both queries apply and the narrow one's .app column and row counts must
      // override the mid-width one's, so the 1100 query comes before the 900 one.
      expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*@media \(max-width: 900px\) \{[\s\S]*?\.app \{ grid-template-columns:1fr; grid-template-rows:auto auto 1fr; \}/);
      // 趋势两张图都随容器缩放；阶段 / 时长两格的 nowrap class 在。 / Both trends figures scale with their
      // container; the phase / elapsed cells' nowrap class is there.
      expect(consoleStyle()).toContain(".trend-chart, .stack-bar { max-width:100%; height:auto; }");
      expect(consoleStyle()).toContain("td.cell-nowrap { white-space:nowrap; }");
      // class 真的落到运行表上：runRow 的 cells 第 3、4 格是阶段、已用时长，循环里只有下标 ≥2 的格拿到
      // cell-nowrap（光有样式表规则锁不住页面不用它）。 / The class really lands on the runs table: runRow's
      // cells 3 and 4 are phase and elapsed, and only indexes ≥2 get cell-nowrap in the loop (a stylesheet rule
      // alone doesn't lock the page into using it).
      expect(page).toMatch(
        /function runRow\(r, snap\) \{[\s\S]*?var cells = \[r\.issue, r\.delivery, tlLaneName\([^\n]*\), elapsed\(r\.startedAt, snap\.at\)\];\n\s*for \(var i = 0; i < cells\.length; i\+\+\) \{[\s\S]*?if \(i >= 2\) td\.className = "cell-nowrap";[\s\S]*?var ops = /,
      );
      // 窄屏单列的轨道最小宽度是 0：1fr 的最小值是内容宽，运行表会把轨道连同整页撑宽，.table-scroll 自己反而
      // 不滚（#1284 验收发现：总览 407 / 443px）。 / The narrow single-column track's minimum is 0: a bare 1fr's
      // minimum is its content width, so the runs table widened the track and the page while .table-scroll itself
      // never scrolled (found in #1284's check: overview at 407 / 443px).
      expect(consoleStyle()).toContain(".grid-2 { grid-template-columns:minmax(0,1fr); }");
      expect(consoleStyle()).not.toContain(".grid-2 { grid-template-columns:1fr; }");
      // 看板页窄屏三条规则（#1306）：五列退单列、四统计退两列、类型标签放开换行——都在 ≤900px 的媒体查询块
      // 里（.board-cols / .board-stats 的宽屏版在块外，锚在块上才锁得住生效范围）。 / The board page's three
      // narrow-screen rules (#1306): five columns fall back to one, the four counters to two, and the type tags
      // wrap again — all inside the ≤900px media-query block (the wide-screen .board-cols / .board-stats rules
      // live outside the block, so anchoring on the block is what locks where they apply).
      expect(consoleStyle()).toMatch(/@media \(max-width: 900px\) \{[\s\S]*?\.board-cols \{ grid-template-columns:1fr; \}/);
      expect(consoleStyle()).toMatch(/@media \(max-width: 900px\) \{[\s\S]*?\.board-stats \{ grid-template-columns:repeat\(2, minmax\(0,1fr\)\); \}/);
      expect(consoleStyle()).toMatch(/@media \(max-width: 900px\) \{[\s\S]*?\.board-tag \{ white-space:normal; overflow-wrap:anywhere; \}/);
      // #1350：宽屏五列每列最小 200px、列区装进横向滚动容器（页面本身不出横向滚动条，列总宽小于可用宽度时
      // 照常平分）；类型标签单行省略号截断、完整名字进悬停 title——宽屏规则在块外、窄屏三条规则锁在 ≤900px
      // 块里（上面的锚不动）。 / #1350: at wide widths each of the five columns bottoms out at 200px and the
      // column area sits in a horizontally scrolling wrapper (the page itself never grows a horizontal
      // scrollbar; columns still split evenly when their total width is smaller than the available one); a tag
      // truncates on one line with an ellipsis, its full name rides the hover title — the wide rules live
      // outside the block, the three narrow ones stay locked inside the ≤900px block (the anchors above
      // untouched).
      expect(consoleStyle()).toContain(".board-scroll { overflow-x:auto; min-width:0; }");
      const colsRule = consoleStyle().split("\n").find((l) => l.startsWith(".board-cols {")) ?? "";
      expect(colsRule).toContain("repeat(5, minmax(200px,1fr))");
      const tagRule = consoleStyle().split("\n").find((l) => l.startsWith(".board-tag {")) ?? "";
      expect(tagRule).toContain("max-width:100%");
      expect(tagRule).toContain("overflow:hidden");
      expect(tagRule).toContain("text-overflow:ellipsis");
      expect(page).toContain('<div class="board-scroll">\n<div class="board-cols">');
      // #1344：宽屏每列的卡列表自己竖向滚动（封顶视口推导高度、保底 240px），≤900px 窄屏取消封顶照常堆叠——
      // 取消规则锁在 ≤900px 块里、宽屏规则在块外（口径与上面三条窄屏规则一致）。 / #1344: at wide widths each
      // column's card list scrolls vertically on its own (capped by a viewport-derived height, floored at
      // 240px); at ≤900px the cap is lifted and cards stack as usual — the cancel rule stays locked inside the
      // ≤900px block and the wide rule outside it (same wording as the three narrow rules above).
      expect(consoleStyle()).toContain(".board-cards { max-height:max(240px, calc(100vh - 420px)); overflow-y:auto; }");
      expect(consoleStyle()).toMatch(/@media \(max-width: 900px\) \{[\s\S]*?\.board-cards \{ max-height:none; overflow:visible; \}/);
      // #1347：窄屏块只动布局——没有任何 animation:none（动画的停与走归基础规则与 reduced-motion 块管），
      // 动效 class 的规则也不在窄屏块里改写（状态动效在窄屏照常演，卡片堆叠不受影响）。块后没有别的规则，
      // 切到文件尾即整个 ≤900px 块。 / #1347: the narrow block only touches layout — no animation:none
      // anywhere (whether animations run stays with the base rules and the reduced-motion block), and the
      // motion classes' rules are never overridden inside it (the state motion plays the same on narrow
      // screens, card stacking unaffected). No rules follow the block, so slicing to EOF is the whole ≤900px
      // block.
      const narrowBlock = consoleStyle().slice(consoleStyle().indexOf("@media (max-width: 900px)"));
      expect(narrowBlock).not.toContain("animation:none");
      expect(narrowBlock).not.toContain("board-just-");
      // 工厂卡（#1382）：「打开控制台」链接与登录提示逐字符可换行——英文提示一句较长，在 390 宽的单列卡里要折行、
      // 不能把卡撑破。卡是 min-width:0 的纵向 flex 列，链接与提示是卡的直接子项、宽度跟着卡走；窄屏 .fc-cards 退单列
      // 1fr（1fr 轨道的最小值是内容宽，靠卡的 min-width:0 兜住）。两条规则在窄屏块外、块内没有对它们的改写。
      // / Factory cards (#1382): the "open console" link and its sign-in hint break anywhere — the English hint
      // is a long sentence that must fold inside a 390px single-column card instead of bursting it. The card is
      // a min-width:0 flex column and the link / hint are its direct children, following the card's width; on
      // narrow screens .fc-cards falls back to a single 1fr track (a 1fr track's minimum is its content width,
      // caught by the card's min-width:0). Both rules live outside the narrow block and nothing inside rewrites them.
      expect(consoleStyle()).toContain(".fc-card { display:flex; flex-direction:column; gap:6px; padding:10px 12px; border:1px solid var(--border); border-radius:8px; font-size:13px; min-width:0; }");
      expect(consoleStyle()).toMatch(/@media \(max-width: 900px\) \{[\s\S]*?\.fc-cards \{ grid-template-columns:1fr; \}/);
      const openRule = consoleStyle().split("\n").find((l) => l.startsWith(".fc-card-open {")) ?? "";
      expect(openRule).toContain("overflow-wrap:anywhere");
      const openHintRule = consoleStyle().split("\n").find((l) => l.startsWith(".fc-card-open-hint {")) ?? "";
      expect(openHintRule).toContain("overflow-wrap:anywhere");
      expect(narrowBlock).not.toContain("fc-card-open");
      // 「当前项目 · 未登记」小标与登记命令（#1409）同样逐字符可换行：英文小标「Current project · not registered」和
      // 带长路径的 sandpipe projects add <路径> 在 390 宽的单列卡里要折行、不能把卡撑破；小标是卡的直接子项、只占文字
      // 那么宽（align-self:flex-start），颜色走 warn 变量。两条规则在窄屏块外、块内没有对它们的改写。
      // / The "current project · not registered" tag and the registration command (#1409) break anywhere as well:
      // the English tag "Current project · not registered" and sandpipe projects add <a long path> must wrap
      // inside a 390px single-column card instead of bursting it; the tag is a direct child of the card only as
      // wide as its text (align-self:flex-start), colored through the warn variable. Both rules live outside the
      // narrow block and nothing inside rewrites them.
      const unregRule = consoleStyle().split("\n").find((l) => l.startsWith(".fc-unreg {")) ?? "";
      expect(unregRule).toContain("overflow-wrap:anywhere");
      expect(unregRule).toContain("align-self:flex-start");
      expect(unregRule).not.toContain("white-space:nowrap");
      const regCmdRule = consoleStyle().split("\n").find((l) => l.startsWith(".fc-reg-cmd {")) ?? "";
      expect(regCmdRule).toContain("overflow-wrap:anywhere");
      expect(narrowBlock).not.toContain("fc-unreg");
      expect(narrowBlock).not.toContain("fc-reg-cmd");
    };
    const root = tempDir();
    writeFreshLease(root);
    writeScenarioFiles(root);
    await expectNarrowSafe(await started({ root }));
    // 英文整份再断言一遍。 / The whole thing again in English.
    setTermLanguage("en", {});
    try {
      const rootEn = tempDir();
      writeFreshLease(rootEn);
      writeScenarioFiles(rootEn);
      await expectNarrowSafe(await started({ root: rootEn }));
    } finally {
      setTermLanguage("zh", {});
    }
  });

  // #1296 三处外观修复的收尾核对（#1299，父议题 #1296）：#1297 与 #1298 合并后，一个用例同时锁住三处——
  // 议题时间轴刻度按可用宽度取间隔的顶层函数（页面字符串里有 function tlTicks(，drawTimeline 真调它）、宽屏
  // #notify-denied 的省略号截断（样式表里有 ellipsis 一条，renderNotify 只在 denied 分支把全文写进 title）、
  // 中文 prep 泳道名改叫「准备」（#1230 当时的例外撤掉，英文仍是 Prep）。真实显示仍靠发版前的浏览器复测
  // （控制台测试没有真浏览器）。
  // / The closing check for #1296's three cosmetic fixes (#1299, parent #1296): with #1297 and #1298 merged,
  // one case locks all three at once — the top-level function that picks timeline ticks by available width
  // (function tlTicks( in the page string, really called from drawTimeline), the wide-screen ellipsis
  // truncation of #notify-denied (one ellipsis rule in the stylesheet, renderNotify writing the full text into
  // title only in the denied branch), and the Chinese prep lane renamed to "准备" (#1230's exception withdrawn;
  // English stays "Prep"). The real rendering still rides on the pre-release browser pass (the console tests
  // have no real browser).
  it("#1296 三处外观修复收尾核对（#1299）：tlTicks 按宽度取刻度且 drawTimeline 调用、宽屏 #notify-denied 省略号截断且 denied 分支写 title、中文 prep 泳道「准备」英文 Prep；同一服务切语言再取一遍", async () => {
    const root = tempDir();
    writeFreshLease(root);
    writeScenarioFiles(root);
    const srv = await started({ root });
    const cookie = await cookieFor(srv);
    // 修复 1（#1297）：刻度段是顶层纯函数 tlTicks，drawTimeline 真调它（光有声明不调用锁不住行为）。
    // / Fix 1 (#1297): tick picking lives in the top-level pure tlTicks, really called from drawTimeline (a
    // declaration without the call wouldn't lock the behavior).
    const zh = (await rawApi(srv.port, "/", { cookie })).body;
    expect(zh).toContain("function tlTicks(");
    expect(zh).toMatch(/function drawTimeline\([\s\S]*?\btlTicks\(/);
    // 修复 2（#1298）：宽屏单行省略号截断一条在样式表；页面脚本 title 写在 denied 分支里（整函数切片定位，
    // 同 #1049 的源码锁写法；三态行为本身由 console-server 那条锁逐分支断言）。 / Fix 2 (#1298): the
    // wide-screen single-line ellipsis rule in the stylesheet; the page script writes title inside the denied
    // branch (located on a slice of the whole function, like #1049's source lock; the three-branch behavior
    // itself is asserted branch by branch by the console-server lock).
    expect(consoleStyle()).toContain("#notify-denied { white-space:nowrap; min-width:0; overflow:hidden; text-overflow:ellipsis; }");
    const fn = zh.slice(zh.indexOf("function renderNotify()"), zh.indexOf("// 见过的通知 id"));
    expect(fn.length).toBeGreaterThan(0);
    expect(fn.indexOf('notifyDenied.setAttribute("title", NOTIFY.denied);')).toBeGreaterThan(fn.indexOf('} else if (p === "denied") {'));
    expect(fn.indexOf('notifyDenied.setAttribute("title", NOTIFY.denied);')).toBeLessThan(fn.indexOf("notifyBtn.textContent = NOTIFY.btn;"));
    // 修复 3（#1299）：中文 prep 泳道名「准备」，原始键「prep」不再上页面。 / Fix 3 (#1299): the Chinese prep
    // lane reads "准备"; the raw key "prep" never shows on the page again.
    expect(zh).toContain('<span id="tl-lane-prep" hidden>准备</span>');
    expect(zh).not.toContain('<span id="tl-lane-prep" hidden>prep</span>');
    // 英文整份再取一遍：语言在渲染时取，同一服务切语言即可（finally 还原中文）。 / The English page fetched
    // again in full: language is taken at render time, so the same server serves both (restored to Chinese in
    // finally).
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const en = (await rawApi(srv.port, "/", { cookie })).body;
      expect(en).toContain('<span id="tl-lane-prep" hidden>Prep</span>');
      expect(en).toContain("function tlTicks(");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("遗留交付（控制器已重启）整个场景（#1161 验收标准）：有效租约下 #779 的 owner 记着已失效控制器——快照 running 不含它、stale 单独带它（restarted），owner 是当前持有者的 #258 照旧在跑，/api/infra 不把它算在跑，队列面板以它为占用方的文件冲突行改口，页面带 if-stale-restarted 骨架；owner 原串不进快照 JSON", async () => {
    const root = tempDir();
    writeFreshLease(root);
    writeScenarioFiles(root);
    // 遗留交付 779：owner 是已失效控制器（本机名 + 一个不在跑的 pid 99999），槽位照旧写着 working（旧控制器
    // 的遗留写盘），外加一条打断事件（interrupt，class cancelled）。 / The leftover delivery 779: its owner
    // names a defunct controller (this host plus a pid 99999 that isn't running), the slot state still says
    // working (the old controller's leftover write), plus one interrupt event (class cancelled).
    const staleOwner = `${hostname()}:99999`;
    saveDeliveryState(root, {
      repo: root, issue: "779", delivery: "779-20261227040000", attempt: 1, attempts: 1,
      phase: "implement", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
      slotState: "working",
      resource: { providerId: "podman", owner: staleOwner, heartbeatAt: new Date().toISOString() },
    });
    const ev: FailureEvent = { at: new Date().toISOString(), issue: "779", delivery: "779-20261227040000", attempt: 1, phase: "implement", class: "cancelled", reason: "控制器重启，779 被打断 / the controller restarted, 779 interrupted" };
    appendFileSync(join(root, EVENTS_FILE), `${JSON.stringify(ev)}\n`);
    // 队列快照在共享场景之后重写：1102 与 779 都改 src/q.ts，占用方记「正在做的 779」（控制器重启前的口径）。
    // / The queue snapshot is rewritten over the shared scenario's: 1102 and 779 both change src/q.ts, the holder
    // recorded as "in progress 779" (the pre-restart wording).
    writeQueueSnapshot(root, { at: new Date().toISOString(), tickets: [{ issue: "1102", state: "skipped", reason: { kind: "fileConflict", owner: "779", ownerKind: "running", file: "src/q.ts" } }] });
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("online");
    // 顶栏 / 议题页 / 执行槽位 / 依赖图读的 running 只剩当前持有者的 258；779 挪进 stale（restarted）。
    // / The running the strip, issue page, execution slots and deps graph all read keeps only the current
    // holder's 258; 779 moves into stale ("restarted").
    expect(snap.running.map((r) => r.issue)).toEqual(["258"]);
    expect(snap.stale.map((r) => [r.issue, r.staleReason])).toEqual([["779", "restarted"]]);
    // 遗留的不占执行槽位（258 的 slotState working 独占 busy）。 / The leftover occupies no slot (258's
    // slotState working alone fills busy).
    expect(snap.infra.busy).toBe(1);
    // owner 原串不进快照 JSON：遗留的与当前持有者的都不带。 / The raw owner strings never enter the snapshot
    // JSON: neither the leftover's nor the current holder's.
    const rawJson = JSON.stringify(snap);
    expect(rawJson).not.toContain(staleOwner);
    expect(rawJson).not.toContain(`${hostname()}:${process.pid}`);
    // 队列面板：以 779 为占用方的文件冲突行不再说「正在做的 #779」。 / The queue panel: the file-conflict row
    // held by 779 no longer reads "in progress #779".
    expect(snap.queue.rows.map((r) => [r.issue, r.reason])).toEqual([["1102", "占用方是遗留交付（控制器已重启），等控制器收尾"]]);
    // /api/infra 同口径：779 不算在跑，只有 258。 / /api/infra takes the same rule: 779 isn't running, 258 only.
    const raw = await rawApi(c.port, "/api/infra", { cookie });
    expect(raw.status).toBe(200);
    expect((JSON.parse(raw.body) as { running: number }).running).toBe(1);
    // 页面骨架：if-stale-restarted 隐藏文案与中文原文（{n} 原样出现，替换在客户端画格子时做；英文原文在
    // console-server.test.ts 单独断言）。 / The page skeleton: the if-stale-restarted hidden copy with the
    // Chinese original ({n} verbatim — the client swaps it while drawing the cell; the English original is
    // asserted separately in console-server.test.ts).
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<span id="if-stale-restarted" hidden>');
    expect(page.body).toContain("遗留 #{n}（控制器已重启）");
  });

  // #1183 验收标准 1 的整个场景：queue.json 是 3 小时前生成的，里面在跑的 258 对应的交付已 ended——快照 stale、
  // note 写「队列快照已过期（180 分钟前）」（不再带 ISO 原文）、258 行改画「已结束（快照未更新）」（服务端行态
  // ended，页面按 label 画）、在跑计数不含它、总览队列卡带生成时刻元素；英文整份再断言一遍。
  // / The whole scenario of #1183's acceptance 1: queue.json was generated 3 hours ago and the 258 running inside
  // it has an ended delivery — the snapshot goes stale, the note reads "队列快照已过期（180 分钟前）" (no raw ISO
  // any more), 258's row draws "ended (snapshot not updated)" (the server-side row state, the page draws it by
  // label), the running count excludes it and the overview queue card carries the snapshot-instant element; the
  // English copy is asserted over a full second scenario.
  it("过期快照整个场景（#1183 验收标准 1）：3 小时前的 queue.json 加已 ended 的在跑交付——stale、note 写 180 分钟前、258 行 ended、在跑数不含它；英文再断言一遍", async () => {
    // 中英各一份夹具：交付 258 改写成 phase ended，queue.json 重写成 3 小时前（258 还停在 running）。
    // One fixture per language: delivery 258 rewritten as phase ended, queue.json rewritten 3 hours old (258 still running in it).
    const seeded = async (): Promise<string> => {
      const root = tempDir();
      writeFreshLease(root);
      writeScenarioFiles(root);
      saveDeliveryState(root, {
        repo: root, issue: "258", delivery: DEMO_RUNNING_DELIVERY, attempt: 2, attempts: 2,
        phase: "ended", phaseResult: "ok", baseSha: "b".repeat(40), headSha: "a".repeat(40),
        resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
      });
      // mtime 摆准（#1196 之一）：快照 at 是 3 小时前、258 没有 runningSince，基准退回 at——把记录的 mtime
      // 钉到 2 小时前（晚于 at、早于真实 now），不靠墙上时钟。 / The mtime is pinned (#1196's part one): the
      // snapshot at sits 3 hours back and 258 carries no runningSince, so the baseline falls back to at — the
      // record's mtime is pinned 2 hours back (after at, before the real now), never leaning on the wall clock.
      const rec = join(root, ".sandcastle/logs/deliveries/258.json");
      const mt = new Date(Date.now() - 2 * 60 * 60_000);
      utimesSync(rec, mt, mt);
      writeQueueSnapshot(root, {
        at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
        tickets: [
          { issue: "953", state: "scheduled" },
          { issue: "1009", state: "scheduled" },
          { issue: "258", state: "running", title: "队列快照的标题贯通到议题页" },
          { issue: "1101", state: "skipped", reason: { kind: "blockers", issues: ["#1100"] } },
        ],
      });
      return root;
    };
    const c = await started({ root: await seeded() });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("online");
    // 快照 3 小时前：stale，note 是「队列快照已过期（180 分钟前）」，ISO 原文不再出现。
    // / A 3-hour-old snapshot: stale, the note reading "队列快照已过期（180 分钟前）", the raw ISO gone.
    expect(snap.queue.status).toBe("stale");
    expect(snap.queue.note).toBe("队列快照已过期（180 分钟前）");
    expect(snap.queue.note).not.toContain("T");
    // 快照里还停在 running 的 258 交叉核对成 ended、在跑计数不含它；scheduled / skipped 行照旧列出（行序照
    // 既有排序：非跳过的按议题号数字升序、跳过的垫底，258 最小排最前）。 / 258, still running inside the
    // snapshot, cross-checks to ended and drops out of the running count; scheduled / skipped rows still list
    // (order per the existing sort: non-skipped by numeric issue, skipped last — 258, the smallest, leads).
    expect(snap.queue.rows.map((r) => [r.issue, r.state])).toEqual([
      ["258", "ended"],
      ["953", "scheduled"],
      ["1009", "scheduled"],
      ["1101", "skipped"],
    ]);
    expect(snap.queue.running).toBe(0);
    // 快照时刻照旧带出（页面画「快照 HH:MM」、完整 ISO 放 title 用）。 / The snapshot instant still rides along (the page draws "Snapshot HH:MM" with the full ISO on the title).
    expect(snap.queue.at).toBeTruthy();
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('id="queue-at"');
    // 英文整份再跑一遍。 / The whole thing again in English.
    setTermLanguage("en", {});
    const cEn = await started({ root: await seeded() });
    const snapEn = await firstFrame(cEn, await cookieFor(cEn));
    expect(snapEn.queue.status).toBe("stale");
    expect(snapEn.queue.note).toBe("Queue snapshot is stale (180 min ago)");
    expect(snapEn.queue.rows.find((r) => r.issue === "258")?.state).toBe("ended");
    expect(snapEn.queue.running).toBe(0);
  });

  // #1184 之二的整个场景：依赖面板拉取成功（error 为空）且 fetchedAt 晚于队列快照时，不在已开列表的在跑 258
  // 反推成 gone（文案「可能已关闭」）、在跑计数不含它；等它的跳过 1102 句尾加「（该议题可能已关闭）」，等
  // 1100（在列表里）的 1101 照旧；上一次拉取出错（error 非空、issues 被清空、fetchedAt 保留）时照旧显示在跑；
  // 英文再断言一遍。
  // / The whole scenario of #1184's part two: with a successful deps pull (an empty error) fetched later than the
  // queue snapshot, the running 258 absent from the open list back-infers to "gone" (worded "possibly closed") and
  // drops out of the running count; the skipped 1102 waiting on it gains "（该议题可能已关闭）" at the end of its
  // reason, while 1101 waiting on 1100 (in the list) stays as-is; a failed last pull (a non-empty error, issues
  // emptied, fetchedAt kept) keeps showing running; asserted again in English.
  it("依赖面板反推整个场景（#1184 之二）：拉取成功且晚于快照、已开列表缺 258（遗留交付，无有效心跳）——行 gone、在跑数不含它、等它的跳过原因加注；出错照旧在跑；英文再断言一遍", async () => {
    // 假面板工厂：state 原样回吐（server.ts 一帧只调一次，deps 字段与队列判定共用同一份）。 / The fake panel
    // factory: state spits the same object back (server.ts calls it once per frame — the deps field and the queue
    // judgment share one copy).
    const panel = (s: DepsState): { state(): DepsState; close(): void } => ({ state: (): DepsState => s, close: (): void => {} });
    const seeded = (): string => {
      const root = tempDir();
      writeFreshLease(root);
      writeScenarioFiles(root);
      // #1196 之二起有效心跳优先：258 的 owner 改记已失效的控制器（遗留交付，不算心跳、进 stale）——否则有效
      // 心跳会让这行照旧在跑，反推 gone 就没有用例了。 / Since #1196's part two the live heartbeat wins: 258's
      // owner is rewritten to a defunct controller (a leftover delivery — no heartbeat, into stale); otherwise a
      // valid heartbeat would keep the row running and the back-inferred gone would have no case left.
      saveDeliveryState(root, {
        repo: root, issue: "258", delivery: DEMO_RUNNING_DELIVERY, attempt: 2, attempts: 2,
        phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
        slotState: "working",
        resource: { providerId: "podman", owner: "other-host:1:1", heartbeatAt: new Date().toISOString() },
      });
      // 队列在共享场景之后重写：在跑 258 之外补一条等 #258 的跳过 1102（原因要引用可能已关闭的议题）。
      // / The queue is rewritten over the shared scenario's: on top of the running 258, a skipped 1102 waiting on
      // #258 joins (a reason must reference the possibly-closed issue).
      writeQueueSnapshot(root, {
        at: new Date().toISOString(),
        tickets: [
          { issue: ISSUE, state: "scheduled" },
          { issue: "1009", state: "scheduled" },
          { issue: "258", state: "running", title: "队列快照的标题贯通到议题页" },
          { issue: "1101", state: "skipped", reason: { kind: "blockers", issues: ["#1100"] } },
          { issue: "1102", state: "skipped", reason: { kind: "blockers", issues: ["#258"] } },
        ],
      });
      return root;
    };
    // 拉取成功、时刻在队列快照之后，但已开列表里没有 258（其他议题在，证明不是空表兜底）。
    // / A successful pull after the queue instant, with 258 missing from the open list (other issues present —
    // proving it isn't an empty-table fallback).
    const okPanel = panel({ fetchedAt: new Date(Date.now() + 60_000).toISOString(), issues: [{ number: 1100, title: "", state: "queued", blockers: [] }], views: [] });
    const c = await started({ root: seeded(), deps: okPanel });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("online");
    // deps 字段与队列判定共用一次 state()：首帧 deps 里确实没有 258。 / The deps field and the queue judgment
    // share one state() call: the first frame's deps truly lacks 258.
    expect(snap.deps?.issues.some((i) => i.number === 258)).toBe(false);
    // 行序照既有排序：非跳过按号升序（258、953、1009），跳过垫底（1101、1102）。 / Row order per the existing
    // sort: non-skipped ascending (258, 953, 1009), skipped last (1101, 1102).
    expect(snap.queue.rows.map((r) => [r.issue, r.state])).toEqual([
      ["258", "gone"],
      [ISSUE, "scheduled"],
      ["1009", "scheduled"],
      ["1101", "skipped"],
      ["1102", "skipped"],
    ]);
    expect(snap.queue.running).toBe(0);
    const reasons = new Map(snap.queue.rows.map((r) => [r.issue, r.reason]));
    // 等 1100（在列表里）的照旧；等 258（不在列表里）的句尾加注。 / Waiting on 1100 (in the list) stays; waiting
    // on 258 (absent) gains the note at the end.
    expect(reasons.get("1101")).toBe("在等 #1100 关闭");
    expect(reasons.get("1102")).toBe("在等 #258 关闭（该议题可能已关闭）");
    // 页面外壳带 gone 的隐藏文案与中文原文。 / The page shell carries the gone hidden span and the Chinese original.
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<span id="q-gone" hidden>');
    expect(page.body).toContain("可能已关闭（不在已开议题列表里）");
    // 出错变体：error 非空（issues 被清空、fetchedAt 保留）——不判，258 照旧在跑、原因不加注。 / The error
    // variant: a non-empty error (issues emptied, fetchedAt kept) — no judgment, 258 stays running, no note.
    const cErr = await started({ root: seeded(), deps: panel({ fetchedAt: new Date(Date.now() + 60_000).toISOString(), error: "拉取失败", issues: [], views: [] }) });
    const snapErr = await firstFrame(cErr, await cookieFor(cErr));
    expect(snapErr.queue.rows.map((r) => [r.issue, r.state])).toEqual([
      ["258", "running"],
      [ISSUE, "scheduled"],
      ["1009", "scheduled"],
      ["1101", "skipped"],
      ["1102", "skipped"],
    ]);
    expect(snapErr.queue.running).toBe(1);
    expect(snapErr.queue.rows.find((r) => r.issue === "1102")?.reason).toBe("在等 #258 关闭");
    // 英文整份再跑一遍：gone 行与英文注语。 / The whole thing again in English: the gone row and the English note.
    setTermLanguage("en", {});
    const cEn = await started({ root: seeded(), deps: okPanel });
    const snapEn = await firstFrame(cEn, await cookieFor(cEn));
    expect(snapEn.queue.rows.find((r) => r.issue === "258")?.state).toBe("gone");
    expect(snapEn.queue.rows.find((r) => r.issue === "1102")?.reason).toBe("waiting on #258 to close (that issue may be closed)");
    expect(snapEn.queue.running).toBe(0);
  });

  // #1196 之二的整个场景：控制器在线（有效租约 + owner 对得上的在跑交付）时队列面板心跳优先——
  // 1) queue.json 的 at 晚于交付收尾（mtime）而 258 的 runningSince 早于收尾 → 行 ended、在跑数不含它（#1196
  //    之一在整个场景里不回退）；2) 重新排上的 1104（runningSince 晚于旧交付的 mtime，且还在已开列表里）照旧
  //    在跑；3) 有效心跳但不在已开列表里的 777 照旧在跑（#1184 之二不再误报），等它的跳过 1106 不加注语。
  // 对照组把 777 的 owner 换成别的控制器（不算心跳、进 stale）：同一份已开列表缺它 → 行 gone、注语缀上——
  // 证明照旧在跑靠的确实是有效心跳。中英各跑一遍。
  // / The whole scenario of #1196's part two: with the controller online (a valid lease plus an owner-matching
  // running delivery) the queue panel puts the heartbeat first —
  // 1) with queue.json's at after the delivery wrap-up (mtime) and 258's runningSince before it, the row draws
  //    "ended" and drops out of the running count (#1196's part one holds in the whole scenario);
  // 2) the re-scheduled 1104 (runningSince after the old delivery's mtime, still on the open list) stays running;
  // 3) the live-heartbeat 777 missing from the open list stays running too (#1184's part two no longer
  //    misreports), and the skipped 1106 waiting on it gains no note.
  // The control group swaps 777's owner for another controller's (no heartbeat, into stale): the same open list
  // lacking it turns the row gone with the note appended — proving it really is the valid heartbeat that keeps it
  // running. Run once per language.
  it("心跳优先整个场景（#1196 之二）：控制器在线时收尾比对判 ended、重新排上的照旧在跑、有效心跳但不在已开列表的照旧在跑（对照：owner 失效判 gone）；英文再断言一遍", async () => {
    // 中英各一份夹具。brokenOwner 让 777 的 owner 记着别的控制器（stale，不算心跳），其余一致。
    // One fixture per language. brokenOwner records 777's owner under another controller (stale, no heartbeat); everything else matches.
    const seeded = (brokenOwner = false): string => {
      const root = tempDir();
      writeFreshLease(root);
      // 有效心跳：777 的 owner 是当前租约持有者（writeFreshLease 同口径的 host:pid），phase 不是 ended。
      // / A live heartbeat: 777's owner is the current lease holder (writeFreshLease's host:pid), the phase not ended.
      saveDeliveryState(root, {
        repo: root, issue: "777", delivery: newDeliveryId("777", new Date(Date.now() - 10 * 60_000)), attempt: 1, attempts: 1,
        phase: "implement", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
        resource: { providerId: "podman", owner: brokenOwner ? "other-host:1:1" : `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
      });
      // 258 / 1104 的旧交付已收尾，mtime 都钉在 40 分钟前（utimesSync，不靠墙上时钟）：258 的 runningSince
      // 是 50 分钟前（早于 mtime）→ 判已结束；1104 的 runningSince 是 20 分钟前（晚于 mtime，重新排上）→ 照旧
      // 在跑。 / The old deliveries of 258 / 1104 have wrapped up, both mtimes pinned 40 minutes back (utimesSync,
      // never the wall clock): 258's runningSince sits 50 minutes back (before the mtime) → ended; 1104's
      // runningSince 20 minutes back (after the mtime — re-scheduled) → running as before.
      for (const issue of ["258", "1104"]) {
        saveDeliveryState(root, {
          repo: root, issue, delivery: newDeliveryId(issue, new Date(Date.now() - 60 * 60_000)), attempt: 1, attempts: 1,
          phase: "ended", phaseResult: "ok", baseSha: "b".repeat(40), headSha: "a".repeat(40),
          resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
        });
        const rec = join(root, ".sandcastle/logs/deliveries", `${issue}.json`);
        const mt = new Date(Date.now() - 40 * 60_000);
        utimesSync(rec, mt, mt);
      }
      // at 30 分钟前（fresh：阈值 40 分钟），晚于收尾 mtime。 / at 30 minutes back (fresh: the threshold is 40), after the wrap-up mtime.
      writeQueueSnapshot(root, {
        at: new Date(Date.now() - 30 * 60_000).toISOString(),
        tickets: [
          { issue: "258", state: "running", runningSince: new Date(Date.now() - 50 * 60_000).toISOString() },
          { issue: "777", state: "running", title: "队列快照的标题贯通到议题页" },
          { issue: "1104", state: "running", runningSince: new Date(Date.now() - 20 * 60_000).toISOString() },
          { issue: "1106", state: "skipped", reason: { kind: "blockers", issues: ["#777"] } },
        ],
      });
      return root;
    };
    // 拉取成功且晚于快照；已开列表有重新排上的 1104（有选中标签、在范围内——真实口径），缺在跑的 777（列表
    // 滞后——心跳优先要救的正是这种）和已收尾的 258。 / A successful pull after the snapshot; the open list has
    // the re-scheduled 1104 (picked label, in scope — the real rule) and lacks the running 777 (a lagging list —
    // exactly what heartbeat priority exists for) and the wrapped-up 258.
    const panel = (s: DepsState): { state(): DepsState; close(): void } => ({ state: (): DepsState => s, close: (): void => {} });
    const okDeps = { fetchedAt: new Date(Date.now() + 60_000).toISOString(), issues: [{ number: 1104, title: "", state: "queued" as const, blockers: [] }], views: [] };
    const c = await started({ root: seeded(), deps: panel(okDeps) });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("online");
    // 行序照既有排序：非跳过按号升序（258、777、1104），跳过垫底（1106）。 / Row order per the existing sort: non-skipped ascending (258, 777, 1104), skipped last (1106).
    expect(snap.queue.rows.map((r) => [r.issue, r.state])).toEqual([
      ["258", "ended"],
      ["777", "running"],
      ["1104", "running"],
      ["1106", "skipped"],
    ]);
    // 在跑数不含已结束的 258（777、1104 两条）。 / The running count excludes the ended 258 (777 and 1104 make two).
    expect(snap.queue.running).toBe(2);
    // 心跳优先：等 777 的跳过原因不加注语。 / Heartbeat first: the skip reason waiting on 777 gains no note.
    expect(snap.queue.rows.find((r) => r.issue === "1106")?.reason).toBe("在等 #777 关闭");
    // 运行状态卡里 777 确实在跑（队列卡照旧在跑靠的就是这份心跳）。 / 777 truly runs in the running panel (the heartbeat that keeps the queue row running).
    expect(snap.running.some((r) => r.issue === "777")).toBe(true);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    // 对照组：owner 失效 → 777 不算心跳（进 stale），同一份已开列表缺它 → gone、注语缀上。
    // / The control group: a stale owner → 777 is no heartbeat (into stale), the same open list lacking it → gone with the note.
    const cCtl = await started({ root: seeded(true), deps: panel(okDeps) });
    const snapCtl = await firstFrame(cCtl, await cookieFor(cCtl));
    expect(snapCtl.running.some((r) => r.issue === "777")).toBe(false);
    expect(snapCtl.queue.rows.find((r) => r.issue === "777")?.state).toBe("gone");
    expect(snapCtl.queue.rows.find((r) => r.issue === "1106")?.reason).toBe("在等 #777 关闭（该议题可能已关闭）");
    expect(snapCtl.queue.running).toBe(1);
    // 英文整份再跑一遍。 / The whole thing again in English.
    setTermLanguage("en", {});
    const cEn = await started({ root: seeded(), deps: panel(okDeps) });
    const snapEn = await firstFrame(cEn, await cookieFor(cEn));
    expect(snapEn.queue.rows.find((r) => r.issue === "258")?.state).toBe("ended");
    expect(snapEn.queue.rows.find((r) => r.issue === "777")?.state).toBe("running");
    expect(snapEn.queue.rows.find((r) => r.issue === "1104")?.state).toBe("running");
    expect(snapEn.queue.rows.find((r) => r.issue === "1106")?.reason).toBe("waiting on #777 to close");
    expect(snapEn.queue.running).toBe(2);
  });

  // #1183 验收标准 2：快照新的时候显示照旧（fresh、note 为 null、行原样、在跑数照旧），只多一个生成时刻——
  // 快照 JSON 带 at、页面带 #queue-at 元素与 q-at 文案；startConsole 的 pollIntervalMs 选项决定阈值：50 分钟前
  // 的快照在缺省（兜底周期 20 分钟、阈值 40 分钟）下过期，传 30 分钟的周期（阈值 60 分钟）时同一份快照仍新鲜。
  // / #1183's acceptance 2: a fresh snapshot displays as before (fresh, a null note, rows unchanged, the running
  // count as usual) plus the generation moment — the snapshot JSON carries at and the page the #queue-at element
  // with the q-at copy; startConsole's pollIntervalMs option sets the threshold: a 50-minute-old snapshot goes
  // stale under the default (the 20-minute fallback period, a 40-minute threshold) and stays fresh with a
  // 30-minute period (a 60-minute threshold).
  it("新鲜快照照旧只多生成时刻（#1183 验收标准 2）；pollIntervalMs 决定过期阈值（缺省 40 分钟、传 30 分钟时 60 分钟）", async () => {
    const root = tempDir();
    writeFreshLease(root);
    writeScenarioFiles(root);
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.queue.status).toBe("fresh");
    expect(snap.queue.note).toBeNull();
    expect(snap.queue.at).toBeTruthy();
    expect(snap.queue.running).toBe(1);
    expect(snap.queue.rows.find((r) => r.issue === "258")?.state).toBe("running");
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('id="queue-at"');
    expect(page.body).toContain('<span id="q-at" hidden>');
    // 同一份快照改写成 50 分钟前：缺省阈值（2 × 兜底周期 20 分钟）判过期。 / The same snapshot rewritten 50 minutes old: the default threshold (2 × the 20-minute fallback period) judges it stale.
    writeQueueSnapshot(root, { at: new Date(Date.now() - 50 * 60_000).toISOString(), tickets: [{ issue: "258", state: "running" }] });
    const c2 = await started({ root });
    const snap2 = await firstFrame(c2, await cookieFor(c2));
    expect(snap2.queue.status).toBe("stale");
    // 传 30 分钟的调度周期（阈值 60 分钟）：同一份 50 分钟前的快照仍新鲜。
    // / With a 30-minute poll interval (a 60-minute threshold): the same 50-minute-old snapshot stays fresh.
    const c3 = await started({ root, pollIntervalMs: 30 * 60_000 });
    const snap3 = await firstFrame(c3, await cookieFor(c3));
    expect(snap3.queue.status).toBe("fresh");
    expect(snap3.queue.note).toBeNull();
  });

  it("#1180 整个场景 e2e（#1187 验收标准 3）：演示仓库追加 land 阶段的 leftForHuman（1001）与别的议题的 stuck（1002）——介入数只多算 stuck 的 1002、1001 时间线 merge 泳道的段是 awaiting 不是 failed、首帧快照 prOpen 项的 pr.url 以 /pull/ 结尾", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    // 首帧快照：prOpen 待办项（1001 / PR 1042）的 pr.url 是 prLink 从议题链接改写的 /pull/ 链接（#1186 的
    // 改写接进演示 gather）。 / The first frame's snapshot: the prOpen to-do item (1001 / PR 1042) carries
    // pr.url rewritten from the ticket link by prLink (#1186's rewrite wired into the demo gather).
    const snap = await firstFrame(c, cookie);
    const row = snap.todo?.items.find((i) => i.kind === "prOpen" && i.issue === PR_OPEN_ISSUE && i.pr?.id === PR_OPEN_PR);
    expect(row?.pr?.url).toBe(`https://github.com/example/demo/pull/${PR_OPEN_PR}`);
    // 基线：介入 2（953 的 stuck + decide 一次、959 的 merge leftForHuman）。 / The baseline: 2 interventions
    // (953's stuck + decide once, 959's merge leftForHuman).
    const before = await rawApi(c.port, "/api/trends?days=7", { cookie });
    expect(before.status).toBe(200);
    type Trend = { cards: { key: string; value: number | null }[] };
    const base = (JSON.parse(before.body) as Trend).cards.find((x) => x.key === "interventions")?.value;
    expect(base).toBe(2);
    // 追加两条事件（必须追加——writeTrendFiles 先整写 events.jsonl，seedConsoleDemo 的顺序保证）：1001 的
    // land leftForHuman（等 PR 给人合并，reviewer hold 场景）不算介入；1002 的 stuck 算。 / Two appended
    // events (appending is mandatory — writeTrendFiles writes events.jsonl wholesale first, seedConsoleDemo's
    // ordering guarantees it): 1001's land leftForHuman (the PR left for a human to merge, the reviewer-hold
    // scenario) is no intervention; 1002's stuck is.
    const now = new Date().toISOString();
    const ev = (issue: string, ev: Omit<FailureEvent, "at" | "issue">): string => `${JSON.stringify({ at: now, issue, ...ev })}\n`;
    appendFileSync(join(root, EVENTS_FILE), ev(PR_OPEN_ISSUE, { phase: "land", class: "policy", reason: "等 PR 给人合并 / PR left for a human to merge", notify: "leftForHuman" }));
    appendFileSync(join(root, EVENTS_FILE), ev("1002", { phase: "implement", class: "code", reason: "要人拍板 / needs a human", notify: "stuck" }));
    const after = await rawApi(c.port, "/api/trends?days=7", { cookie });
    // 介入只多算 stuck 的 1002：2 → 3，land 的 leftForHuman 不在内。 / Interventions gain only the stuck 1002:
    // 2 → 3, the land leftForHuman stays out.
    expect((JSON.parse(after.body) as Trend).cards.find((x) => x.key === "interventions")?.value).toBe((base ?? 0) + 1);
    // 1001 的时间线：merge 泳道两条点段都是等人、不是 failed——夹具里 #1305 给 1001 种的 prAwaitingMerge
    // （autoMerge 关着的留 PR 原因，10 小时前）与这里追加的 land leftForHuman 各落一条（merge 泳道没有带
    // start 的段可认领，都落成单独的点段），旧到新排、追加的那条在后。 / 1001's timeline: both merge-lane
    // point segments await a human, neither failed — the prAwaitingMerge the fixture seeds for 1001 (#1305's
    // autoMerge-off left-the-PR reason, 10 hours back) and the land leftForHuman appended here each land one
    // (the merge lane has no start-carrying segment to claim them, so both fall out as standalone points),
    // ordered old to new with the appended one last.
    const r = await rawApi(c.port, `/api/timeline/${PR_OPEN_ISSUE}`, { cookie });
    expect(r.status).toBe(200);
    type Lane = { lane: string; segments: { status: string; start?: number }[] };
    const merge = (JSON.parse(r.body) as { lanes: Lane[] }).lanes.find((l) => l.lane === "merge");
    expect(merge?.segments).toHaveLength(2);
    expect(merge?.segments[0]?.status).toBe("awaiting");
    expect(merge?.segments[0]?.start).toBeUndefined();
    expect(merge?.segments[1]?.status).toBe("awaiting");
    expect(merge?.segments[1]?.start).toBeUndefined();
    todo.close();
  });

  it("运行环境页沙箱与服务整个场景（#1114 验收标准 3，#1123）：Podman 下 /api/infra 回两组、对不上在跑交付的沙箱行标遗留、staleWorktrees 列出没在跑的 worktree，页面骨架带卡片与远端提示元素；ECS 下只回后端名与在跑个数、桩 podman 一次都不调", async () => {
    // —— Podman 场景：临时 root 种一条在跑交付（#777）与一个没在跑的 worktree（#258），桩 podman 给两个沙箱
    // （一个对得上在跑交付、一个对不上）与一个 postgres 服务。 / The Podman scenario: one running delivery
    // (#777) and one idle worktree (#258) seeded on the temp root, a stub podman answering two sandboxes (one
    // matching a running delivery, one not) and one postgres service.
    const root = tempDir();
    writeFreshLease(root);
    saveDeliveryState(root, {
      repo: root, issue: "777", delivery: "777-20261226000000", attempt: 1, attempts: 1,
      phase: "implement", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
      // 同 #1161：777 该算在跑（对得上沙箱行），owner 照 writeFreshLease 的口径写当前进程。 / Same as #1161:
      // 777 counts as running (matching its sandbox row), its owner written as this process per writeFreshLease.
      resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
    });
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-issue-258"), { recursive: true });
    const h = repoHash6(root);
    const calls: string[][] = [];
    const podman: Podman = async (args) => {
      calls.push(args);
      if (args[0] === "ps" && args.includes("name=^sandcastle-")) return "s1\ns2\n";
      if (args[0] === "inspect") return [
        `sandcastle-777-sbx|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-777")},${join(root, ".git")},`,
        `sandcastle-258-sbx|running|2026-12-26T00:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-258")},${join(root, ".git")},`,
      ].join("\n");
      if (args[0] === "ps") return JSON.stringify([{ Names: [`sandpipe-svc-${h}-postgres-1`], State: "running", Labels: { "sandpipe.repo": h, "sandpipe.service": "postgres" } }]);
      throw new Error(`unexpected podman ${args.join(" ")}`);
    };
    const c = await started({ root, infra: { backend: "podman", podman } });
    const cookie = await cookieFor(c);
    const raw = await rawApi(c.port, "/api/infra", { cookie });
    expect(raw.status).toBe(200);
    const out = JSON.parse(raw.body) as { backend: string; running: number; sandboxes: { issue: number | null; name: string; status: string; startedAt: string | null; stale: boolean }[]; services: { name: string; stale: boolean }[]; staleWorktrees: number[] };
    expect(out.backend).toBe("podman");
    expect(out.running).toBe(1);
    // 对得上的不标遗留、对不上在跑交付的标遗留；服务在租约有效下不标；遗留 worktree 只列 258。
    // The matching one stays unmarked, the one without a running delivery marks leftover; the service stays
    // unmarked under a valid lease; only 258 lists among the leftover worktrees.
    expect(out.sandboxes).toEqual([
      { issue: 777, name: "sandcastle-777-sbx", status: "running", startedAt: "2026-12-26T01:00:00.000Z", stale: false },
      { issue: 258, name: "sandcastle-258-sbx", status: "running", startedAt: "2026-12-26T00:00:00.000Z", stale: true },
    ]);
    expect(out.services).toEqual([{ name: `sandpipe-svc-${h}-postgres-1`, status: "running", health: null, stale: false }]);
    expect(out.staleWorktrees).toEqual([258]);
    // 页面骨架：卡片、两张表的 id、远端提示元素都在。 / The page skeleton: the card, both tables' ids and the
    // remote-note element all present.
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<section class="card" id="infra-env-card">');
    expect(page.body).toContain('<div class="table-scroll"><table id="infra-sbx-table" hidden></table></div>');
    expect(page.body).toContain('<div class="table-scroll"><table id="infra-svc-table" hidden></table></div>');
    expect(page.body).toContain('<p class="lease card-empty" id="infra-env-remote" hidden></p>');
    // —— ECS 场景：另起一个 console（10 秒缓存按实例算，不在同一个 console 里换后端），桩 podman 记下每次
    // 调用。 / The ECS scenario: another console (the 10-second cache is per instance — never swap backends
    // inside one), a stub podman recording every call.
    const root2 = tempDir();
    writeFreshLease(root2);
    saveDeliveryState(root2, {
      repo: root2, issue: "777", delivery: "777-20261226000000", attempt: 1, attempts: 1,
      phase: "implement", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
      // 同 #1161：777 该算在跑，owner 照 writeFreshLease 的口径写当前进程。 / Same as #1161: 777 counts as
      // running, its owner written as this process per writeFreshLease.
      resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
    });
    const ecsCalls: string[][] = [];
    const ecsPodman: Podman = async (args) => {
      ecsCalls.push(args);
      return "";
    };
    const c2 = await started({ root: root2, infra: { backend: "ecs", podman: ecsPodman } });
    const r2 = await rawApi(c2.port, "/api/infra", { cookie: await cookieFor(c2) });
    expect(r2.status).toBe(200);
    // 只有后端名与在跑个数，没有容器字段；远端 API 与 podman 都不碰。 / Only the backend name and the running
    // count, no container fields; neither the remote API nor podman is touched.
    expect(JSON.parse(r2.body)).toEqual({ backend: "ecs", running: 1 });
    expect(ecsCalls).toEqual([]);
  });

  it("租约过期（验收标准 1）：首帧快照 controller 为 offline，页面仍带离线横幅元素（HTML 里始终 hidden，亮不亮由脚本按快照决定）", async () => {
    const root = tempDir();
    writeStaleLease(root);
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/id="banner-offline"[^>]*hidden/);
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("offline");
  });

  it("人工决定走完整条链路（验收标准 2）：/api/stuck 的选项 A、B → 取 nonce → choice=B 发「决定：B（经控制台）」并依次摘 stuck / ready-for-human、从不加 decided → 刷新后新连接的首帧里 stuck 待办消失 → 日志多一行 decide", async () => {
    const root = tempDir();
    writeFreshLease(root);
    const { forge, calls } = makeForge({ comments: commentsFor() });
    const panel = todoPanel({ gather: gatherFor(forge), redact: consoleRedactor(root) });
    panel.refresh();
    const manage: ManageDeps = { forge, labels: { stuck: DEFAULT_LABELS.stuck, readyForHuman: DEFAULT_LABELS.readyForHuman, picked: DEFAULT_LABELS.picked, allowProtected: DEFAULT_LABELS.allowProtected, readyForAgent: DEFAULT_LABELS.readyForAgent }, viewer: HOST_LOGIN, agentLogin: AGENT_LOGIN, refresh: () => panel.refresh() };
    const c = await started({ root, todo: panel, manage });
    const cookie = await cookieFor(c);
    // 决定前：首帧里这条 stuck 待办在场。 / Before the decision: the stuck item is in the first frame.
    const before = await firstFrame(c, cookie);
    expect(before.todo?.items.filter((i) => i.kind === "stuck").map((i) => i.issue)).toEqual([ISSUE]);
    // 弹窗三步：读卡住原因与选项（陌生作者伪装的选项不出现）→ 取 nonce → 提交（GET 不消费 nonce）。 / The popup's
    // three steps: read the stuck reason and options (the stranger's fake options never appear) → fetch a nonce →
    // submit (GETs never spend the nonce).
    const stuckRaw = await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie });
    expect(stuckRaw.status).toBe(200);
    const stuck = JSON.parse(stuckRaw.body) as { reason: string; options: { key: string; title: string }[] };
    expect(stuck.reason).toContain("要人拍板：接入方式选哪个。");
    expect(stuck.options.map((o) => o.key)).toEqual(["A", "B"]);
    const nonce = await nonceOf(c, cookie);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, nonce, "choice=B");
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { ok: boolean }).ok).toBe(true);
    // 假 forge：恰好一条评论，评论 → 摘 stuck → 摘 ready-for-human 的顺序，从不加 decided。 / The fake forge:
    // exactly one comment, comment → remove stuck → remove ready-for-human in order, decided never added.
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
    expect(calls.removed).toEqual([DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman]);
    expect(calls.added).toEqual([]);
    // decide.refresh 经 setImmediate 触发面板刷新；标签集合已改，刷新后这条 stuck 待办不再列出来。 /
    // decide.refresh fires the panel's refresh via setImmediate; the label set has changed, so the refresh no longer
    // lists the stuck item.
    await new Promise((resolve) => setImmediate(resolve));
    const after = await firstFrame(c, cookie);
    expect(after.todo?.items.filter((i) => i.kind === "stuck")).toEqual([]);
    // 操作日志多一行 decide：target 是议题号、ok 为 true。 / The action log gains one decide line: the issue number
    // as target, ok true.
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: "decide", target: ISSUE, ok: true });
    panel.close();
  });

  it("净化端到端（验收标准 2，#1085 整个场景）：待办标题、通知原因、议题日志里的 U+202E 与控制字符在首帧快照与 /api/log 里都剥干净，\\t 保留", async () => {
    const root = tempDir();
    writeFreshLease(root);
    // 磁盘夹具：action 级通知的原因与议题日志一行各带 U+202E 和 BEL，日志行里的 \t 要原样保留。 / The on-disk
    // fixtures: the action-level notify reason and one issue-log line each carry U+202E and BEL, with the log
    // line's \t meant to survive as is.
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(join(root, NOTIFY_STATE_FILE), JSON.stringify({ recent: [{ event: "stuck", issue: ISSUE, reason: "a‮b\u0007c\nd", at: 1700 }] }));
    writeFileSync(join(root, ".sandcastle", "logs", "sandcastle-issue-953-implement-953-1.log"), "a\tb‮c\u0007d\n");
    // 真 todoPanel（不直接塞 state）：gather 返回标题带 U+202E 与 BEL 的 stuck 议题，标题真的走过共用函数。
    // / A real todoPanel (never stuffing state directly): gather returns a stuck issue whose title carries
    // U+202E and BEL, so the title really goes through the shared functions.
    const gather = (): Parameters<typeof buildTodo>[0] => ({
      issues: {
        stuck: [{ number: Number(ISSUE), title: "标题‮里的控制\u0007字符", body: "", labels: [DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman], updatedAt: new Date().toISOString(), author: { login: AGENT_LOGIN, bot: true } }],
        prOpen: [],
        needsTriage: [],
        mainBroken: [],
      },
      prs: [],
      events: [],
      now: Date.now(),
    });
    const panel = todoPanel({ gather, redact: consoleRedactor(root) });
    panel.refresh();
    const c = await started({ root, todo: panel });
    const cookie = await cookieFor(c);
    // 首帧快照：待办标题与通知文本里两种字符都剥掉，其余文字顺序不变（\n 保留）。 / The first frame: both
    // characters stripped from the to-do title and the alert text, the remaining text in order (\n kept).
    const snap = await firstFrame(c, cookie);
    expect(snap.todo?.items.map((i) => i.title)).toEqual(["标题里的控制字符"]);
    expect(snap.alerts.map((a) => a.text)).toEqual(["abc\nd"]);
    // /api/log：返回的这一行是 a\tbcd——U+202E 与 BEL 剥掉、\t 原样保留（断言对 JSON 解析后的字符串做）。
    // / /api/log: the line comes back as a\tbcd — U+202E and BEL stripped, \t intact (asserted on the
    // JSON-parsed strings).
    const logRaw = await rawApi(c.port, `/api/log/${ISSUE}?file=${encodeURIComponent("sandcastle-issue-953-implement-953-1.log")}`, { cookie });
    expect(logRaw.status).toBe(200);
    const tail = JSON.parse(logRaw.body) as { lines: string[] };
    expect(tail.lines).toEqual(["a\tbcd"]);
    panel.close();
  });
});

// —— GET /api/infra/ci 路由（#1125）：读路由的门（401 / 405）、JSON 形状、60 秒缓存与 ?refresh=1 重拉。 ——
// —— The GET /api/infra/ci route (#1125): the read route's gates (401 / 405), the JSON shape, the 60-second
// cache and the ?refresh=1 re-pull. ——
describe("GET /api/infra/ci 路由（#1125）", () => {
  /** GitHub 桩：一个开着的 sandcastle PR、检查返回空数组（0 检查）。 / A GitHub stub: one open sandcastle PR whose checks come back as an empty array (0 checks). */
  const ghStub = (): { ci: CiConfig; calls: string[] } => {
    const calls: string[] = [];
    const run: CiRun = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      const key = [cmd, ...args].join(" ");
      if (key.startsWith("gh pr list")) return { ok: true, out: JSON.stringify([{ number: 1125, headRefName: "sandcastle/issue-1125", isCrossRepository: false }]) };
      return { ok: true, out: "[]" };
    };
    return { ci: { forge: "github", checks: "all", run }, calls };
  };

  it("验收标准 3：未登录 401；带 cookie GET 返回 JSON（GitHub 块、结尾换行）；POST 405、refresh 非 1 时 400", async () => {
    const { ci } = ghStub();
    const c = await started({ root: tempDir(), ci });
    // 无 cookie：401（读路由的门）。 / No cookie: 401 (the read route's gate).
    expect((await rawApi(c.port, "/api/infra/ci", {})).status).toBe(401);
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/infra/ci", { cookie });
    expect(r.status).toBe(200);
    expect(r.body.endsWith("\n")).toBe(true);
    expect(JSON.parse(r.body)).toEqual({ kind: "github", prs: [{ number: 1125, branch: "sandcastle/issue-1125", queued: 0, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false }], truncated: false });
    // POST 405；refresh 只认 1。 / POST 405; refresh only takes 1.
    const nonce = await nonceOf(c, cookie);
    expect((await rawApi(c.port, "/api/infra/ci", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce })).status).toBe(405);
    expect((await rawApi(c.port, "/api/infra/ci?refresh=true", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/infra/ci?refresh=1&refresh=1", { cookie })).status).toBe(400);
  });

  it("60 秒缓存：窗口内第二次请求不再查 forge；?refresh=1 绕开缓存重拉，之后窗口内又命中缓存", async () => {
    const { ci, calls } = ghStub();
    const c = await started({ root: tempDir(), ci });
    const cookie = await cookieFor(c);
    await rawApi(c.port, "/api/infra/ci", { cookie });
    const afterFirst = calls.length;
    // 窗口内：缓存命中，stub 不再被调。 / Inside the window: cache hit, the stub isn't called again.
    const r2 = await rawApi(c.port, "/api/infra/ci", { cookie });
    expect(r2.status).toBe(200);
    expect(calls.length).toBe(afterFirst);
    // ?refresh=1：绕开缓存重拉（stub 再被调）。 / ?refresh=1: bypasses the cache and re-pulls (the stub is called again).
    await rawApi(c.port, "/api/infra/ci?refresh=1", { cookie });
    expect(calls.length).toBeGreaterThan(afterFirst);
    const afterRefresh = calls.length;
    // 重拉后窗口内：又是缓存。 / After the re-pull, inside the window: cached again.
    await rawApi(c.port, "/api/infra/ci", { cookie });
    expect(calls.length).toBe(afterRefresh);
  });

  it("unknown 不进缓存：桩先失败回 unknown，窗口内（不带 refresh）第二次请求会再调命令，恢复后拿到 github 并缓存", async () => {
    const calls: string[] = [];
    let healthy = false;
    const run: CiRun = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return healthy ? { ok: true, out: "[]" } : { ok: false, out: "gh: HTTP 502" };
    };
    const c = await started({ root: tempDir(), ci: { forge: "github", checks: "all", run } });
    const cookie = await cookieFor(c);
    const r1 = JSON.parse((await rawApi(c.port, "/api/infra/ci", { cookie })).body) as { kind: string };
    expect(r1.kind).toBe("unknown");
    expect(calls.length).toBe(1);
    // 平台恢复：窗口内、不带 refresh 也重新查，拿到正常结果。 / The forge recovers: re-queried inside the window without refresh, getting the real answer.
    healthy = true;
    const r2 = JSON.parse((await rawApi(c.port, "/api/infra/ci", { cookie })).body) as { kind: string };
    expect(r2.kind).toBe("github");
    expect(calls.length).toBe(2);
    // 成功的结果进缓存：再请求不重调。 / The successful result is cached: another request doesn't re-run.
    await rawApi(c.port, "/api/infra/ci", { cookie });
    expect(calls.length).toBe(2);
  });

  it("collectCi 抛错得到的 unknown 也不进缓存：下次请求重新查", async () => {
    let n = 0;
    const run: CiRun = () => {
      n++;
      throw new Error("boom");
    };
    const c = await started({ root: tempDir(), ci: { forge: "github", checks: "all", run } });
    const cookie = await cookieFor(c);
    expect((JSON.parse((await rawApi(c.port, "/api/infra/ci", { cookie })).body) as { kind: string }).kind).toBe("unknown");
    expect((JSON.parse((await rawApi(c.port, "/api/infra/ci", { cookie })).body) as { kind: string }).kind).toBe("unknown");
    expect(n).toBe(2);
  });

  it("没接 ci（ui() 读不到项目配置时的缺省）：fail-closed 回 unknown，不调用任何 forge 命令", async () => {
    const c = await started({ root: tempDir() });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/infra/ci", { cookie });
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { kind: string; reason: string };
    expect(out.kind).toBe("unknown");
    expect(out.reason).toContain("项目配置");
  });
});

// —— 运行环境页 CI 卡片整个场景（#1126，#1115 验收标准 3）：GitHub 桩（一条排队 11 分钟 warn、一条四态齐，
// ?refresh=1 真重拉）、GitLab 桩（Runner 类型 / 在线 / 暂停 / sandpipe 标签、排队满 100 的 atLeast）、
// checks none 的 off 与 gh 失败的 unknown，各起一个 console（60 秒缓存按实例算，不在同一个 console 里换桩）；
// 页面骨架带 CI 卡与刷新按钮。 gh / glab 桩的输出形状照抄 test/console-infra-ci.test.ts。 ——
// —— The infra page's CI-card whole scenario (#1126, #1115's acceptance criterion 3): a GitHub stub (one PR
// queued 11 minutes carrying warn, one with all four states, ?refresh=1 really re-pulling), a GitLab stub
// (runner type / online / paused / the sandpipe tag, pending jobs full 100 carrying atLeast), checks none's off
// and a failing gh's unknown — each console started separately (the 60-second cache is per instance, never swap
// stubs inside one); the page skeleton carries the CI card and its refresh button. The gh / glab stubs' output
// shapes copy test/console-infra-ci.test.ts. ——
describe("运行环境页 CI 卡片整个场景（#1126）", () => {
  const NOW = 1_767_000_000_000;
  /** now 往前 sec 秒的 ISO 时刻（gh 的 startedAt 形状）。 / An ISO instant sec seconds before now (gh's startedAt shape). */
  const ago = (sec: number): string => new Date(NOW - sec * 1000).toISOString();
  /** 一条 gh pr checks 的检查行（真实输出形状：name、state、bucket、startedAt）。 / One gh pr checks row (the real output shape: name, state, bucket, startedAt). */
  const check = (state: string, bucket: string, startedAt?: string): unknown => ({ name: "gate", state, bucket, ...(startedAt === undefined ? {} : { startedAt }) });
  // #1305 后 pr list 的 --json 带 additions,deletions（这场景不种行数，回体照旧不带，字段可选）。 / After
  // #1305 pr list's --json carries additions,deletions (this scenario seeds no line counts, the body still
  // omits them — the fields are optional).
  const listArgs = "gh pr list --state open --search head:sandcastle/ --json number,headRefName,isCrossRepository,additions,deletions --limit 50";
  const checksArgs = (n: number): string => `gh pr checks ${n} --json name,state,bucket,startedAt`;

  it("GitHub：排队 11 分钟的 PR warn: true、四态 PR warn: false，?refresh=1 回 200 并真重拉，页面骨架带 infra-ci-card 与刷新按钮", async () => {
    const calls: string[] = [];
    const run: CiRun = (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      calls.push(key);
      if (key === listArgs) return { ok: true, out: JSON.stringify([
        { number: 1126, headRefName: "sandcastle/issue-1126", isCrossRepository: false },
        { number: 777, headRefName: "sandcastle/issue-777", isCrossRepository: false },
      ]) };
      if (key === checksArgs(1126)) return { ok: true, out: JSON.stringify([check("QUEUED", "pending", ago(660)), check("SUCCESS", "pass")]) };
      if (key === checksArgs(777)) return { ok: true, out: JSON.stringify([check("QUEUED", "pending", ago(30)), check("IN_PROGRESS", "pending"), check("FAILURE", "fail"), check("SUCCESS", "pass")]) };
      return { ok: false, out: `stub: unexpected ${key}` };
    };
    const c = await started({ root: tempDir(), ci: { forge: "github", checks: "all", run, now: () => NOW } });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/infra/ci", { cookie });
    expect(r.status).toBe(200);
    // 排队 660 秒（> 10 分钟）的那条 warn、四态齐的那条不 warn。 / The 660-second (past 10 minutes) row warns,
    // the all-four-states one doesn't.
    expect(JSON.parse(r.body)).toEqual({
      kind: "github",
      prs: [
        { number: 1126, branch: "sandcastle/issue-1126", queued: 1, running: 0, failed: 0, passed: 1, oldestQueuedSec: 660, warn: true },
        { number: 777, branch: "sandcastle/issue-777", queued: 1, running: 1, failed: 1, passed: 1, oldestQueuedSec: 30, warn: false },
      ],
      truncated: false,
    });
    // ?refresh=1 回 200 并真的跳过缓存重拉（pr list 桩被调第二次）。 / ?refresh=1 answers 200 and really skips
    // the cache to re-pull (the pr list stub runs a second time).
    expect((await rawApi(c.port, "/api/infra/ci?refresh=1", { cookie })).status).toBe(200);
    expect(calls.filter((k) => k === listArgs).length).toBe(2);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<section class="card" id="infra-ci-card">');
    expect(page.body).toContain('<div class="card-head"><h2>CI</h2><button type="button" class="btn-ghost" id="infra-ci-refresh">刷新</button></div>');
  });

  it("GitLab：Runner 的类型 / 在线 / 暂停 / sandpipe 标签照实回，排队 job 满 100 带 atLeast: true", async () => {
    // #1252 起两次 Runner 查询带 per_page=100&page=1（翻页读完，短页即停，桩只出一页）
    // Since #1252 both runner queries carry per_page=100&page=1 (read to the end, a short page stops; the stub answers one page).
    const runnersArgs = "glab api projects/:id/runners?per_page=100&page=1";
    const tagArgs = "glab api projects/:id/runners?tag_list=sandpipe&per_page=100&page=1";
    const jobsArgs = "glab api projects/:id/jobs?scope[]=pending&per_page=100";
    const run: CiRun = (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      if (key === runnersArgs) return { ok: true, out: JSON.stringify([
        { id: 9, status: "online", runner_type: "project_type" },
        { id: 10, status: "online", paused: true, runner_type: "group_type" },
        { id: 11, status: "offline", runner_type: "instance_type" },
      ]) };
      if (key === tagArgs) return { ok: true, out: JSON.stringify([{ id: 9 }]) };
      if (key === jobsArgs) return { ok: true, out: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i }))) };
      return { ok: false, out: `stub: unexpected ${key}` };
    };
    const c = await started({ root: tempDir(), ci: { forge: "gitlab", checks: "required", run } });
    const r = await rawApi(c.port, "/api/infra/ci", { cookie: await cookieFor(c) });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({
      kind: "gitlab",
      runners: { ok: true, runners: [
        { id: 9, type: "project", online: true, paused: false, available: true, sandpipe: true },
        { id: 10, type: "group", online: true, paused: true, available: false, sandpipe: false },
        { id: 11, type: "instance", online: false, paused: false, available: false, sandpipe: false },
      ] },
      pending: { ok: true, jobs: 100, atLeast: true },
    });
  });

  it("off 与 unknown：checks none 一个命令不调直接 off；gh 失败 fail-closed 回 unknown 带原因", async () => {
    const cOff = await started({ root: tempDir(), ci: { forge: "github", checks: "none" } });
    expect(JSON.parse((await rawApi(cOff.port, "/api/infra/ci", { cookie: await cookieFor(cOff) })).body)).toEqual({ kind: "off" });
    const run: CiRun = () => ({ ok: false, out: "gh: HTTP 502" });
    const cBad = await started({ root: tempDir(), ci: { forge: "github", checks: "all", run } });
    const out = JSON.parse((await rawApi(cBad.port, "/api/infra/ci", { cookie: await cookieFor(cBad) })).body) as { kind: string; reason: string };
    expect(out.kind).toBe("unknown");
    expect(out.reason).toContain("查开着的 PR 失败");
    expect(out.reason).toContain("502");
  });
});

// 一句话派活的整个场景 e2e（#1327，验收标准 1）：进程内起控制台，管理接口接照 console-actions.test.ts 的
// fakeDispatchForge 打桩的 forge（只实现 createIssue / issueUrl，记录入参、可注入失败），SANDCASTLE_PROJECT_DIR
// 用 pointProjectDir 指到临时根（#1058 起的 only.txt 读写跟它走）、onlyEnv 显式传 ""（沙箱里可能带着
// SANDCASTLE_ONLY，不传会把范围判定变成「来自环境变量」）。四个用例：预览 → 确认创建并追加进范围、审计一行
// ok:true；预览 → 取消（不 confirm）什么都不创建、范围与审计都不动；forge 抛错回 502 友好报错、范围不动、审计
// ok:false；dispatch 关（dispatchHost 注入非本机地址）时首帧不带开关、页面骨架照旧带 hidden 卡、过三道门的
// POST 照样 403。
// The whole-scenario e2e for one-line dispatch (#1327, criterion 1): the console starts in-process with the
// manage wiring stubbed like console-actions.test.ts's fakeDispatchForge (a forge implementing only
// createIssue / issueUrl — it records the arguments and takes an injectable failure). SANDCASTLE_PROJECT_DIR is
// pointed at a temp root with pointProjectDir (only.txt reads and writes follow it since #1058), and onlyEnv is
// passed as "" explicitly (the sandbox may carry SANDCASTLE_ONLY; leaving it out would turn the scope verdict
// into "comes from the environment"). Four cases: preview → confirm creates the ticket, appends the scope and
// audits one ok:true line; preview → cancel (no confirm) creates nothing and leaves scope and audit untouched; a
// throwing forge answers 502 with a friendly message, the scope untouched, an ok:false audit line; with dispatch
// off (dispatchHost injecting a non-loopback address) the first frame carries no switch, the page skeleton still
// has the hidden card, and a POST past all three gates still answers 403.
describe("一句话派活整个场景 e2e（#1327）", () => {
  type Created = { title: string; body: string; labels: string[] };

  /** 只实现 createIssue（可选 issueUrl）的桩 forge，记录入参、可注入失败。 / A stub forge implementing only createIssue (optional issueUrl): it records the arguments and takes an injectable failure. */
  const fakeDispatchForge = (o: { failCreate?: Error; issueUrl?: (id: string) => string | undefined } = {}): { forge: Forge; created: Created[] } => {
    const created: Created[] = [];
    const forge: Forge = {
      createIssue: (draft: { title: string; body: string; labels: string[] }) => {
        if (o.failCreate) throw o.failCreate;
        // 抛错不记入 created：这里记的是「真建成的票」，抛错的尝试由审计日志的 ok:false 行交代。
        // / A throw is not recorded in created: it lists tickets that really came back; failed attempts are
        // told by the audit log's ok:false line.
        created.push({ title: draft.title, body: draft.body, labels: [...draft.labels] });
        return "77";
      },
      ...(o.issueUrl ? { issueUrl: o.issueUrl } : {}),
      viewerLogin: HOST_LOGIN,
    } as unknown as Forge;
    return { forge, created };
  };

  /** 管理接口接桩 forge 的 ManageDeps（没有待办面板，refresh 是空操作）。 / The ManageDeps wiring the stub forge into the manage routes (no to-do panel — refresh is a no-op). */
  const dispatchManage = (forge: Forge): ManageDeps => ({ forge, labels: { stuck: DEFAULT_LABELS.stuck, readyForHuman: DEFAULT_LABELS.readyForHuman, picked: DEFAULT_LABELS.picked, allowProtected: DEFAULT_LABELS.allowProtected, readyForAgent: DEFAULT_LABELS.readyForAgent }, viewer: HOST_LOGIN, agentLogin: AGENT_LOGIN, refresh: () => {} });

  /** 把 SANDCASTLE_PROJECT_DIR 指到 root（only.txt 读写跟它走），返回恢复函数。 / Points SANDCASTLE_PROJECT_DIR at root (only.txt reads and writes follow it), returning a restore function. */
  const pointProjectDir = (root: string): (() => void) => {
    const prev = process.env.SANDCASTLE_PROJECT_DIR;
    process.env.SANDCASTLE_PROJECT_DIR = root;
    return () => {
      if (prev === undefined) delete process.env.SANDCASTLE_PROJECT_DIR;
      else process.env.SANDCASTLE_PROJECT_DIR = prev;
    };
  };

  /** 读审计日志（没有文件回空数组）。 / The audit log entries (an empty array when there is no file). */
  const actionLog = (root: string): { action: string; target: string; ok: boolean; message: string; text?: string }[] => {
    const file = join(root, ACTION_LOG_FILE);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean; message: string; text?: string });
  };

  /** 派活表单体（confirm 缺省不带 = 预览）。 / The dispatch form body (confirm omitted = preview). */
  const dispatchBody = (text: string, confirm?: boolean): string =>
    new URLSearchParams(confirm === true ? { text, confirm: "1" } : { text }).toString();

  /** 过三道门 POST /api/dispatch。 / POST /api/dispatch past all three gates. */
  const postDispatch = async (c: Awaited<ReturnType<typeof started>>, text: string, confirm?: boolean): Promise<{ status: number | undefined; body: string }> => {
    const cookie = await cookieFor(c);
    return postForm(c, cookie, "/api/dispatch", await nonceOf(c, cookie), dispatchBody(text, confirm));
  };

  const SENTENCE = "帮我把登录页的报错修一下";

  it("预览 → 确认：200 带议题号与链接、only.txt 追加新号、审计一行 ok:true；首帧带 dispatch 开关、页面带派活卡", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    try {
      writeFileSync(join(root, "only.txt"), "12\n");
      const { forge, created } = fakeDispatchForge({ issueUrl: (id) => `https://github.test/acme/widget/issues/${id}` });
      const c = await started({ root, manage: dispatchManage(forge), onlyEnv: "" });
      const cookie = await cookieFor(c);
      // 页面骨架带派活卡（hidden 由页内脚本按首帧开关掀开），首帧快照 dispatch 为 true（本机监听默认启用）。
      // / The page skeleton carries the dispatch card (hidden until the inline script lifts it by the first
      // frame's switch); the first frame's snapshot has dispatch true (on by default for a loopback listen).
      const page = await rawApi(c.port, "/", { cookie });
      expect(page.status).toBe(200);
      expect(page.body).toContain('<section class="card" id="dispatch-card" hidden>');
      const snap = await firstFrame(c, cookie);
      expect(snap.dispatch).toBe(true);
      // 预览：200 带 title / body / labels，不建议题、不动范围、不写审计。 / Preview: 200 with title / body /
      // labels, no ticket created, no scope change, no audit line.
      const pre = await postDispatch(c, SENTENCE);
      expect(pre.status).toBe(200);
      const preOut = JSON.parse(pre.body) as { ok: boolean; title: string; body: string; labels: string[] };
      expect(preOut.ok).toBe(true);
      expect(preOut.title).toBe(SENTENCE);
      expect(preOut.body).toBe(`${SENTENCE}\n\n由控制台派活创建，待 prep 补全验收标准`);
      expect(preOut.labels).toEqual([DEFAULT_LABELS.readyForAgent, DEFAULT_LABELS.picked]);
      expect(created).toEqual([]);
      expect(readFileSync(join(root, "only.txt"), "utf8")).toBe("12\n");
      expect(actionLog(root)).toEqual([]);
      // 确认：200 带议题号与 forge 的链接，only.txt 追加 77，审计一行 ok:true。 / Confirm: 200 with the issue
      // number and the forge's link, only.txt gains 77, one ok:true audit line.
      const conf = await postDispatch(c, SENTENCE, true);
      expect(conf.status).toBe(200);
      const out = JSON.parse(conf.body) as { ok: boolean; number: number; url: string };
      expect(out.ok).toBe(true);
      expect(out.number).toBe(77);
      expect(out.url).toBe("https://github.test/acme/widget/issues/77");
      expect(created.map((c2) => c2.title)).toEqual([SENTENCE]);
      expect(readFileSync(join(root, "only.txt"), "utf8")).toBe("12\n77\n");
      const log = actionLog(root);
      expect(log.length).toBe(1);
      expect(log[0]?.action).toBe("dispatch");
      expect(log[0]?.target).toBe("77");
      expect(log[0]?.ok).toBe(true);
      expect(log[0]?.text).toBe(SENTENCE);
    } finally {
      undo();
    }
  });

  it("预览 → 取消（不 confirm）：createIssue 没被调、only.txt 原样、审计一行不加", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    try {
      writeFileSync(join(root, "only.txt"), "12\n");
      const { forge, created } = fakeDispatchForge();
      const c = await started({ root, manage: dispatchManage(forge), onlyEnv: "" });
      const pre = await postDispatch(c, SENTENCE);
      expect(pre.status).toBe(200);
      expect((JSON.parse(pre.body) as { ok: boolean }).ok).toBe(true);
      expect(created).toEqual([]);
      expect(readFileSync(join(root, "only.txt"), "utf8")).toBe("12\n");
      expect(actionLog(root)).toEqual([]);
    } finally {
      undo();
    }
  });

  it("forge 抛错：502 友好报错、only.txt 不动、审计一行 ok:false", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    try {
      writeFileSync(join(root, "only.txt"), "12\n");
      const { forge, created } = fakeDispatchForge({ failCreate: new Error("boom") });
      const c = await started({ root, manage: dispatchManage(forge), onlyEnv: "" });
      const conf = await postDispatch(c, SENTENCE, true);
      expect(conf.status).toBe(502);
      const out = JSON.parse(conf.body) as { ok: boolean; message: string };
      expect(out.ok).toBe(false);
      expect(out.message).toContain("创建议题失败");
      expect(out.message).toContain("boom");
      expect(created).toEqual([]);
      expect(readFileSync(join(root, "only.txt"), "utf8")).toBe("12\n");
      const log = actionLog(root);
      expect(log.length).toBe(1);
      expect(log[0]?.ok).toBe(false);
    } finally {
      undo();
    }
  });

  it("dispatch 关：dispatchHost 注入非本机地址时首帧不带开关、页面照旧带 hidden 骨架、过三道门的 POST 回 403", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    try {
      const { forge } = fakeDispatchForge();
      const c = await started({ root, manage: dispatchManage(forge), onlyEnv: "", dispatchHost: "10.0.0.2" });
      const cookie = await cookieFor(c);
      const snap = await firstFrame(c, cookie);
      expect(snap.dispatch).not.toBe(true);
      const page = await rawApi(c.port, "/", { cookie });
      expect(page.status).toBe(200);
      expect(page.body).toContain('<section class="card" id="dispatch-card" hidden>');
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(403);
      expect((JSON.parse(r.body) as { ok: boolean }).ok).toBe(false);
    } finally {
      undo();
    }
  });

  // —— #1358：确认成功后弹窗剩下的那颗按钮写「关闭」——页面脚本里的 dispatchPreview / dispatchConfirm 原样抠出来真跑。
  // / —— #1358: the dialog's one remaining button reads "Close" after a confirmed success — the page script's own dispatchPreview / dispatchConfirm sliced out and run for real. ——

  /** 页面脚本的假节点：脚本只写 hidden / textContent / href / disabled / value，弹窗只调 showModal / close。 / The page script's fake node: the script only writes hidden / textContent / href / disabled / value and the dialog only gets showModal / close. */
  class PageEl {
    hidden = false;
    textContent = "";
    href = "";
    disabled = false;
    open = false;
    value = "";
    kids: PageEl[] = [];
    appendChild(c: PageEl): void {
      this.kids.push(c);
    }
    showModal(): void {
      this.open = true;
    }
    close(): void {
      this.open = false;
    }
  }

  /** 最小的 Response 替身：派活脚本只用 ok / json() / text()。 / The smallest Response stand-in: the dispatch script only uses ok / json() / text(). */
  type PageResponse = { ok: boolean; status: number | undefined; json(): Promise<unknown>; text(): Promise<string> };

  /**
   * 从真实页面抠出派活脚本的文案包（var DP）与「var dpBusy 起到 closeDispatch 之前」一段（状态、三个辅助函数、
   * dispatchPreview、dispatchConfirm，都是页面原文），连同 isIssueNum / safeUrl 原文放进 new Function 真跑；假 document
   * 按需发节点，隐藏 span 的文字用正则从真实 HTML 取；fetch 用 node:http 转发到真实控制台（带 cookie、Origin 与脚本
   * 给的头——fetch 会拦 Origin，不能用）。settle 等在途请求数归零：归零在响应回调里先做、再resolve，续体微任务里发的
   * 下一个请求会把计数顶回去，所以在一个宏任务边界上看到 0 就是整条链跑完了。
   * / Slices the dispatch copy bundle (var DP) and the span from "var dpBusy" up to closeDispatch (the state, the
   * three helpers, dispatchPreview and dispatchConfirm — the page's own text) out of the real page and runs them
   * for real in a new Function along with the isIssueNum / safeUrl originals; the fake document hands out nodes on
   * demand, the hidden spans' text comes off the real HTML by regex; fetch forwards to the real console through
   * node:http (cookie, Origin and the script's own headers — fetch refuses Origin, so it can't be used). settle waits
   * for the in-flight count to hit zero: the count drops in the response callback before the resolve, and the next
   * request a continuation microtask sends pushes it back up, so a zero seen at a macrotask boundary means the
   * whole chain has run.
   */
  const pageDispatch = (port: number, body: string, cookie: string): { el(id: string): PageEl; preview(): void; confirm(): void; settle(): Promise<void> } => {
    const els: Map<string, PageEl> = new Map();
    const el = (id: string): PageEl => {
      let e = els.get(id);
      if (!e) {
        e = new PageEl();
        els.set(id, e);
      }
      return e;
    };
    const grab = (name: string): string => {
      const s = body.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return body.slice(s, body.indexOf("\n}", s) + 3);
    };
    const dpStart = body.indexOf("var DP = {");
    expect(dpStart).toBeGreaterThan(0);
    const dpSrc = body.slice(dpStart, body.indexOf("};", dpStart) + 2);
    const from = body.indexOf("var dpBusy = false;");
    const to = body.indexOf("function closeDispatch(");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const fns = body.slice(from, to);
    // 隐藏文案 span 的文字照真实 HTML 种进假 document（页面渲染时按语言定好、经 escapeHtml，这里还原五个实体）。
    // / The hidden copy spans' text is seeded into the fake document off the real HTML (fixed per language at
    // render time through escapeHtml — the five entities restored here).
    const unescape = (s: string): string => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    for (const m of body.matchAll(/<span id="([^"]+)" hidden>([^<]*)<\/span>/g)) el(m[1]!).textContent = unescape(m[2]!);
    // 取消钮的初始文字照真实 HTML 的可见按钮种下（隐藏 span 只管之后的改写）。 / The cancel button's initial
    // text is seeded from the real HTML's visible button (the hidden spans only cover later rewrites).
    const cancelHtml = /<button id="dp-cancel"[^>]*>([^<]*)<\/button>/.exec(body);
    expect(cancelHtml).not.toBeNull();
    el("dp-cancel").textContent = cancelHtml ? cancelHtml[1]! : "";
    let pending = 0;
    const pageFetch = (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<PageResponse> =>
      new Promise((resolve, reject) => {
        pending++;
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path,
            method: init.method ?? "GET",
            headers: { host: `127.0.0.1:${port}`, cookie, origin: `http://127.0.0.1:${port}`, ...(init.headers ?? {}) },
          },
          (res) => {
            let data = "";
            res.on("data", (c: Buffer) => (data += c.toString()));
            res.on("end", () => {
              pending--;
              resolve({ ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300, status: res.statusCode, json: () => Promise.resolve(JSON.parse(data)), text: () => Promise.resolve(data) });
            });
          },
        );
        req.on("error", (e) => {
          pending--;
          reject(e);
        });
        req.end(init.body);
      });
    type Driver = { preview(): void; confirm(): void };
    const driver = new Function(
      "document", "fetch",
      [
        grab("isIssueNum"),
        grab("safeUrl"),
        "function label(id) { return document.getElementById(id).textContent; }",
        dpSrc,
        fns,
        "return { preview: dispatchPreview, confirm: dispatchConfirm };",
      ].join("\n"),
    )(
      {
        getElementById: el,
        createElement: (): PageEl => new PageEl(),
        createTextNode: (t: string): PageEl => {
          const n = new PageEl();
          n.textContent = t;
          return n;
        },
      },
      pageFetch,
    ) as Driver;
    return {
      el,
      preview: () => driver.preview(),
      confirm: () => driver.confirm(),
      settle: async () => {
        const deadline = Date.now() + 5000;
        for (;;) {
          await new Promise((r) => setImmediate(r));
          if (pending === 0) break;
          if (Date.now() > deadline) throw new Error("page dispatch requests did not settle");
        }
        for (let i = 0; i < 50; i++) await Promise.resolve();
      },
    };
  };

  /** 预览 → 确认成功 → 关掉重新预览的整条流程：成功后只剩「关闭」，重开恢复取消文案并收起结果。 / The whole preview → confirmed success → close and preview again flow: only "Close" remains after the success, a reopen restores the cancel copy and tucks the result away. */
  const expectCloseAfterSuccess = async (close: string, cancel: string): Promise<void> => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    try {
      const { forge, created } = fakeDispatchForge();
      const c = await started({ root, manage: dispatchManage(forge), onlyEnv: "" });
      const cookie = await cookieFor(c);
      const page = await rawApi(c.port, "/", { cookie });
      expect(page.status).toBe(200);
      const ui = pageDispatch(c.port, page.body, cookie);
      // 初始文字是取消；预览开出弹窗，确认钮可见、取消钮照旧。 / The initial text is the cancel copy; preview
      // opens the dialog with the confirm button visible and the cancel button unchanged.
      expect(ui.el("dp-cancel").textContent).toBe(cancel);
      ui.el("dispatch-text").value = SENTENCE;
      ui.preview();
      await ui.settle();
      expect(ui.el("dispatch-dlg").open).toBe(true);
      expect(ui.el("dp-confirm").hidden).toBe(false);
      expect(ui.el("dp-cancel").textContent).toBe(cancel);
      expect(created).toEqual([]);
      // 确认成功：议题建好，确认钮收起，弹窗只剩的那颗按钮写「关闭」。 / Confirmed success: the ticket is filed,
      // the confirm button folds and the dialog's one remaining button reads "Close".
      ui.confirm();
      await ui.settle();
      expect(created.map((x) => x.title)).toEqual([SENTENCE]);
      expect(ui.el("dp-confirm").hidden).toBe(true);
      expect(ui.el("dp-cancel").textContent).toBe(close);
      expect(ui.el("dp-result").hidden).toBe(false);
      expect(ui.el("dp-error").hidden).toBe(true);
      // 关掉再预览另一句：确认钮回来，按钮变回「取消」，上一轮的结果收起、没有再建议题。 / Close and preview
      // another sentence: the confirm button returns, the button reads as cancel again, the last result tucks
      // away and nothing more is filed.
      ui.el("dispatch-dlg").close();
      ui.el("dispatch-text").value = `${SENTENCE}（二）`;
      ui.preview();
      await ui.settle();
      expect(ui.el("dp-confirm").hidden).toBe(false);
      expect(ui.el("dp-cancel").textContent).toBe(cancel);
      expect(ui.el("dp-result").hidden).toBe(true);
      expect(created).toHaveLength(1);
    } finally {
      undo();
    }
  };

  it("预览 → 确认成功（页面脚本真跑）：弹窗剩下的按钮写「关闭」，关掉后重新预览变回「取消」（#1358）", async () => {
    await expectCloseAfterSuccess("关闭", "取消");
  });

  it("预览 → 确认成功（英文页面）：弹窗剩下的按钮写「Close」，重新预览变回「Cancel」（#1358）", async () => {
    setTermLanguage("en", {});
    try {
      await expectCloseAfterSuccess("Close", "Cancel");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

// —— #1382：点项目卡跳到在跑的控制台——整个场景：演示夹具起真实控制台 → 真实 GET /api/factory（运行记录是真文件、pid 真探
// 活）→ 真实页面脚本（fcIsNum 到 loadFactory 原文）对着这个响应渲染。单测（console-server.test.ts）用假数据锁了链接画法的
// 各条边界，这里锁的是两头接得上：数据层给的 consoleUrl 落到 A 卡的链接上，过期记录的 B 卡只有启动命令。
// / —— #1382: clicking a project card through to its running console — the whole scene: the demo fixtures start a real
// console → the real GET /api/factory (run records are real files, the pid really probed) → the real page script (the
// fcIsNum-to-loadFactory text) rendering that response. The unit tests (console-server.test.ts) lock the link-drawing
// edges with fake data; what gets locked here is that the two ends meet: the data layer's consoleUrl lands on A's card as
// the link, and B with its stale record shows only the launch command. ——
describe("工厂页跳到在跑的控制台整个场景 e2e（#1382）", () => {
  /**
   * 页面脚本的假节点：记标签名、class、href / target / rel、title 与 setAttribute 写的属性。写 textContent 清掉子节点
   * （与真 DOM 一致），有子节点时读出来是子节点文字的拼接。
   * / The page script's fake node: it records the tag name, class, href / target / rel, title and the attributes
   * setAttribute writes. Writing textContent drops the children (as a real DOM does); with children present the read
   * gives their text joined.
   */
  class PageEl {
    tag = "";
    className = "";
    title = "";
    hidden = false;
    href = "";
    target = "";
    rel = "";
    attrs: Record<string, string> = {};
    kids: PageEl[] = [];
    private text = "";
    get textContent(): string {
      return this.kids.length > 0 ? this.kids.map((k) => k.textContent).join("") : this.text;
    }
    set textContent(v: string) {
      this.text = v;
      this.kids = [];
    }
    appendChild(c: PageEl): void {
      this.kids.push(c);
    }
    setAttribute(name: string, value: string): void {
      this.attrs[name] = value;
    }
  }

  /** 一棵假节点树里的全部文字与属性值（找 token 用）。 / Every text and attribute value in a fake-node tree (for hunting the token). */
  const stringsOf = (e: PageEl): string[] => [e.href, e.target, e.rel, e.title, e.textContent, ...Object.values(e.attrs), ...e.kids.flatMap(stringsOf)];
  /** 一棵假节点树里的全部标签名（数链接用）。 / Every tag name in a fake-node tree (for counting links). */
  const tagsOf = (e: PageEl): string[] => [e.tag, ...e.kids.flatMap(tagsOf)];

  type Card = { name: string; path: string; error?: string; controller: string; counts: { running: number }; forgeAt: string | null; consoleUrl?: string; unregistered?: true };
  type FactoryApi = { empty: boolean; totals: { running: number; mergedToday: number; review: number | null; stuck: number | null; revertRate: number | null; forgeIncomplete: boolean }; projects: Card[] };

  /**
   * 从真实页面抠出工厂页脚本的原文——pad2 / fmtT / fmtShort / icon、CTRL 与 FC 两个文案包、fcIsNum 到 loadFactory——放进
   * new Function 真跑：假 document 按需发节点，隐藏 span 的文字照真实 HTML 种下（页面按语言渲染时经 escapeHtml，这里
   * 还原五个实体），fetch 原样打到真实控制台（带 cookie）。visibleRoute 预设成 route-factory——真页面里它由路由函数在
   * 进 #/factory 时写，这里不跑路由。返回按 id 取节点的句柄与脚本真发过的请求路径。
   * / Slices the factory page script's own text out of the real page — pad2 / fmtT / fmtShort / icon, the CTRL and
   * FC copy bundles, fcIsNum through loadFactory — and runs it for real in a new Function: the fake document hands
   * out nodes on demand, the hidden spans' text is seeded off the real HTML (escaped at render time, the five
   * entities restored here) and fetch goes straight to the real console (with the cookie). visibleRoute is preset
   * to route-factory — in the real page the router writes it on entering #/factory, and no routing runs here.
   * Returns the by-id node handle plus the paths the script really requested.
   */
  const pageFactory = async (port: number, body: string, cookie: string): Promise<{ el(id: string): PageEl; paths: string[] }> => {
    const els: Map<string, PageEl> = new Map();
    const el = (id: string): PageEl => {
      let e = els.get(id);
      if (!e) {
        e = new PageEl();
        els.set(id, e);
      }
      return e;
    };
    const grab = (name: string): string => {
      const s = body.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return body.slice(s, body.indexOf("\n}", s) + 3);
    };
    const bundle = (head: string): string => {
      const s = body.indexOf(head);
      expect(s, head).toBeGreaterThan(0);
      return body.slice(s, body.indexOf("};", s) + 2);
    };
    const unescape = (s: string): string => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    for (const m of body.matchAll(/<span id="([^"]+)" hidden>([^<]*)<\/span>/g)) el(m[1]!).textContent = unescape(m[2]!);
    const paths: string[] = [];
    const pageFetch = (path: string): Promise<Response> => {
      paths.push(path);
      return fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie } });
    };
    const doc = {
      getElementById: el,
      createElement: (tag: string): PageEl => {
        const e = new PageEl();
        e.tag = tag;
        return e;
      },
      createElementNS: (_ns: string, tag: string): PageEl => {
        const e = new PageEl();
        e.tag = tag;
        return e;
      },
    };
    new Function(
      "document",
      "fetch",
      [
        'var visibleRoute = "route-factory";',
        "var factorySeq = 0;",
        grab("pad2"),
        grab("fmtT"),
        grab("fmtShort"),
        grab("icon"),
        bundle("var CTRL = {"),
        bundle("var FC = {"),
        "function label(id) { return document.getElementById(id).textContent; }",
        grab("fcIsNum"),
        grab("fcNum"),
        grab("fcPct"),
        grab("fcOk"),
        grab("fcCard"),
        grab("fcFail"),
        grab("renderFactory"),
        grab("loadFactory"),
        "loadFactory();",
      ].join("\n"),
    )(doc, pageFetch);
    // 等脚本的 fetch 链跑完：画出了卡片或进了失败行才算到头（每轮让出一个宏任务，真请求要时间），到头后再让几轮
    // 微任务跑尽；5 秒还没动静就报错，不一声不响地挂着。
    // / Wait for the script's fetch chain: it is done once cards are drawn or the failure line shows (each turn
    // yields a macrotask — a real request takes time), then a few more microtask turns drain; 5 seconds with no
    // result raises instead of hanging in silence.
    const deadline = Date.now() + 5000;
    while (el("fc-cards").kids.length === 0 && el("fc-fail").hidden) {
      if (Date.now() > deadline) throw new Error("工厂页脚本没画出卡片也没进失败行 / the factory page script drew no cards and never reached the failure line");
      await new Promise((r) => setImmediate(r));
    }
    for (let i = 0; i < 50; i++) await Promise.resolve();
    return { el, paths };
  };

  /** 整个场景：夹具 → 真实 /api/factory → 真实页面脚本，中英各跑一遍（文案随语言）。 / The whole scene: fixtures → the real /api/factory → the real page script, once per language (the copy follows it). */
  const expectJump = async (open: string, hint: string, asOf: string, more: string, unreg: string): Promise<void> => {
    const root = tempDir();
    seedConsoleDemo(root);
    const registry = seedFactoryDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel(), projectsFile: registry });
    const cookie = await cookieFor(c);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    // 数据层：A（演示 root，本控制台在跑）带 consoleUrl 且就是本控制台地址；B（过期记录：文件在、pid 已死）不带；C 仍是
    // 损坏卡；合计只含 A+B——在做 3、回滚率 (2+1)/(6+2)，B 的快照过期所以「不全」。
    // / The data layer: A (the demo root, this very console running) carries consoleUrl equal to this console's
    // address; B (a stale record — the file is there, the pid is dead) carries none; C stays a broken card; the
    // totals hold A+B only — 3 running, revert rate (2+1)/(6+2), "incomplete" because B's snapshot is stale.
    const r = await rawApi(c.port, "/api/factory", { cookie });
    expect(r.status).toBe(200);
    const f = JSON.parse(r.body) as FactoryApi;
    expect(f.empty).toBe(false);
    expect(f.projects).toHaveLength(3);
    // 演示登记文件里只有 B、C（#1409 夹具）：A 是当前项目（控制台所在仓库）没登记的卡——路径是真实路径（canonical：
    // 符号链接、/var 与 /private/var 回到同一个写法，macOS 的临时目录就经 /var）、带 unregistered、排最前；B、C 是登记里的
    // 卡，没有这个键。 / The demo registry holds only B and C (the #1409 fixture): A is the current project's (the
    // console's own repository) unregistered card — its path is the real one (canonical: a symlink, /var against
    // /private/var, folds back to one spelling; macOS's temp directory sits behind /var), it carries unregistered
    // and comes first; B and C are registered cards with no such key.
    const real = canonical(root);
    const a = f.projects.find((p) => p.path === real);
    expect(a).toBeDefined();
    expect(f.projects[0]).toBe(a);
    expect(a!.unregistered).toBe(true);
    expect(a!.consoleUrl).toBe(`http://127.0.0.1:${c.port}/`);
    const b = f.projects.find((p) => p.name === "demo-b");
    expect(b).toBeDefined();
    expect(b!.controller).toBe("offline");
    expect("consoleUrl" in b!).toBe(false);
    expect("unregistered" in b!).toBe(false);
    // B 不带链接是因为「过期」而不是「没写」：记录文件在，端口是夹具写的那个。 / B lacks the link because its
    // record is stale, not missing: the file is there with the port the fixture wrote.
    const bRecord = JSON.parse(readFileSync(consoleRecordPath(join(root, "factory-demo-b")), "utf8")) as { port: number };
    expect(bRecord.port).toBe(DEMO_STALE_CONSOLE_PORT);
    const broken = f.projects.find((p) => p.name === "demo-c");
    expect(broken).toBeDefined();
    expect(broken!.error).toBe("broken");
    expect("unregistered" in broken!).toBe(false);
    expect(f.totals.running).toBe(3);
    expect(f.totals.revertRate).toBeCloseTo(0.375, 9);
    expect(f.totals.forgeIncomplete).toBe(true);
    // 登录 token 只在控制台终端打印的链接里，响应与页面都不带。 / The sign-in token lives only in the link the
    // console prints in its terminal — neither the response nor the page carries it.
    const token = new URL(c.url).searchParams.get("token")!;
    expect(token.length).toBeGreaterThan(0);
    expect(r.body).not.toContain(token);
    expect(page.body).not.toContain(token);
    // 页面脚本真跑：只发一次 /api/factory。 / The page script for real: exactly one /api/factory request.
    const ui = await pageFactory(c.port, page.body, cookie);
    expect(ui.paths).toEqual(["/api/factory"]);
    const cards = ui.el("fc-cards").kids;
    expect(cards).toHaveLength(3);
    const cardOf = (name: string): PageEl => {
      const k = cards.find((x) => x.kids[0]?.textContent === name);
      expect(k, name).toBeDefined();
      return k!;
    };
    // A 卡：名字、路径、「当前项目 · 未登记」标记（#1409）、在线徽标、四格加回滚率、卡住票列表，然后是「打开控制台」链接
    // （href 是数据层给的地址、新标签页、noopener noreferrer、文字只走 textContent）、紧跟着登录提示、启动命令，登记命令
    // sandpipe projects add <真实路径> 在最下面（#1409）。
    // / A's card: name, path, the "current project · not registered" tag (#1409), the online badge, the four cells
    // plus the revert rate, the stuck list, then the "open console" link (href is the data layer's address, new
    // tab, noopener noreferrer, text through textContent only), the sign-in hint right under it, the launch
    // command and last the registration command sandpipe projects add <the real path> (#1409).
    const cardA = cardOf(a!.name);
    expect(cardA.className).toBe("fc-card");
    expect(cardA.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-unreg", "fc-ctl t-ok", "fc-grid", "fc-stuck", "fc-card-open", "fc-card-open-hint", "fc-card-cmd", "fc-reg-cmd"]);
    expect(cardA.kids[1]!.textContent).toBe(real);
    // 标记是一行纯文字（跟页面语言走）、不带子节点。 / The tag is one line of plain text (in the page's
    // language) with no child node.
    expect(cardA.kids[2]!.tag).toBe("span");
    expect(cardA.kids[2]!.textContent).toBe(unreg);
    expect(cardA.kids[2]!.kids).toHaveLength(0);
    // A 卡卡住 6、列表只列前 5 张（#1382 追加）：列表后一行 muted 小字「还有 1 张」/「1 more」。 / A's card: stuck 6
    // with only the first 5 listed (#1382 follow-up) — a muted "1 more" line follows the list.
    const stuckBox = cardA.kids[5]!;
    expect(stuckBox.kids.map((k) => k.className)).toEqual(["fc-stuck-h", "fc-stuck-list", "fc-stuck-more"]);
    expect(stuckBox.kids[1]!.kids).toHaveLength(5);
    expect(stuckBox.kids[2]!.textContent).toBe(more);
    const link = cardA.kids[6]!;
    expect(link.tag).toBe("a");
    expect(link.href).toBe(`http://127.0.0.1:${c.port}/`);
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
    expect(link.textContent).toBe(open);
    expect(link.kids).toHaveLength(0);
    const hintEl = cardA.kids[7]!;
    expect(hintEl.tag).toBe("span");
    expect(hintEl.textContent).toBe(hint);
    expect(cardA.kids[8]!.textContent).toBe(`cd ${real} && sandpipe ui`);
    // 登记命令（#1409）：一个 code 元素，文字就是命令加卡上的真实路径（中英同一句），不带子节点。 / The
    // registration command (#1409): a code element whose text is the command plus the card's real path (the same
    // line in both languages), with no child node.
    expect(cardA.kids[9]!.tag).toBe("code");
    expect(cardA.kids[9]!.textContent).toBe(`sandpipe projects add ${real}`);
    expect(cardA.kids[9]!.kids).toHaveLength(0);
    // B 卡（记录过期）：整棵卡里没有一个链接——控制器离线、数据时间一行、只有启动命令（对照：A 卡的整棵树里只有
    // 「打开控制台」那一个 a）。 / B's card (stale record): not one link in the whole card — the controller is
    // offline, there is a data-time line and only the launch command (against A's tree holding exactly one a, the
    // "open console" link itself).
    const cardB = cardOf("demo-b");
    expect(cardB.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-ctl t-action", "fc-grid", "fc-stale", "fc-card-cmd"]);
    expect(tagsOf(cardB)).not.toContain("a");
    expect(tagsOf(cardA).filter((t) => t === "a")).toHaveLength(1);
    expect(cardB.kids[4]!.textContent.startsWith(asOf + " ")).toBe(true);
    expect(cardB.kids[4]!.title).toBe(b!.forgeAt);
    expect(cardB.kids[5]!.textContent).toBe(`cd ${join(root, "factory-demo-b")} && sandpipe ui`);
    // C 卡：损坏卡只画错误说明。 / C's card: the broken card draws only its error note.
    const cardC = cardOf("demo-c");
    expect(cardC.className).toBe("fc-card fc-card-err");
    expect(cardC.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-card-errnote"]);
    // 三张卡里只有 A（当前项目未登记）带标记与登记命令，B、C 都没有（#1409）；登记不在时合计照样计入 A——「在做 3」
    // 里 A 占 3、B 占 0。 / Of the three cards only A (the unregistered current project) carries the tag and the
    // registration command, B and C neither (#1409); unregistered or not A still enters the totals — A holds 3 of
    // the "3 running", B 0.
    const withClass = (cls: string): string[] => cards.filter((x) => x.kids.some((k) => k.className === cls)).map((x) => x.kids[0]!.textContent);
    expect(withClass("fc-unreg")).toEqual([a!.name]);
    expect(withClass("fc-reg-cmd")).toEqual([a!.name]);
    expect(a!.counts.running).toBe(3);
    expect(b!.counts.running).toBe(0);
    // 整页没进失败行，合计五格照数据层给的画、「不全」小标亮。 / The page never lands in the failure line;
    // the five totals cells draw what the data layer handed over and the "incomplete" tag shows.
    expect(ui.el("fc-fail").hidden).toBe(true);
    expect(ui.el("fc-empty").hidden).toBe(true);
    expect(ui.el("fc-n-running").textContent).toBe("3");
    expect(ui.el("fc-n-merged").textContent).toBe(String(f.totals.mergedToday));
    expect(ui.el("fc-n-revert").textContent).toBe(`${Math.round(f.totals.revertRate! * 100)}%`);
    expect(ui.el("fc-n-review").textContent).toBe(String(f.totals.review));
    expect(ui.el("fc-n-stuck").textContent).toBe(String(f.totals.stuck));
    expect(ui.el("fc-incomplete").hidden).toBe(false);
    // 渲染出来的三张卡里没有登录 token（文字与属性都不带）。 / None of the three rendered cards carries the
    // sign-in token (neither text nor attributes).
    expect(cards.flatMap(stringsOf).some((s) => s.includes(token))).toBe(false);
  };

  it("点项目卡跳到在跑的控制台：A 卡出「打开控制台」链接与登录提示、B 卡（记录过期）只有启动命令（#1382）；A 卡带「当前项目 · 未登记」标记与登记命令、B / C 不带且合计照常计入 A（#1409）", async () => {
    await expectJump("打开控制台", "用该控制台终端打印的带 token 链接登录", "数据时间", "还有 1 张", "当前项目 · 未登记");
  });

  it("点项目卡跳到在跑的控制台（英文页面）：A 卡链接写「Open console」、提示「Sign in with …」（#1382），标记写「Current project · not registered」（#1409）", async () => {
    setTermLanguage("en", {});
    try {
      await expectJump("Open console", "Sign in with the token link printed in that console's terminal", "Data as of", "1 more", "Current project · not registered");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

// —— 门槛过、CI 挂的场景（#1412，#1406 场景收尾）：门槛没接浏览器 e2e 的项目，控制台总览页出现 #1410 的 e2e 警告；
// events.jsonl 里 2 条检查失败留 PR + merges.jsonl 里 3 条合并时再出现「门槛和 CI 可能不一致」（最近 5 个里 2 个），
// 1 条失败 + 4 条合并不出现。用干净的 tmp root（不用 seedConsoleDemo：它的 writeTrendFiles 会写大量 merges 进分母）；
// SSE 间隔是常量，每组数据各起一个控制台读首帧，再用页面里抠出来的 renderBanners 把这一帧画到假 DOM 上。
// / The "passed the gate but failed CI" scenario (#1412, closing #1406's scenario): in a project whose gate has no
// browser e2e the console overview shows #1410's e2e warning; with two check-failure PRs in events.jsonl plus three
// merges in merges.jsonl it also shows "gate and CI may disagree" (2 of the last 5), and with one failure plus four
// merges it doesn't. Each data set uses a clean tmp root (not seedConsoleDemo, whose writeTrendFiles writes many
// merges into the denominator) and its own console to read the first frame (the SSE interval is a constant), and the
// frame is then drawn by the page's lifted renderBanners onto a fake DOM.
describe("门槛过、CI 挂的场景 e2e（#1412）", () => {
  const at = (min: number): string => new Date(Date.UTC(2026, 0, 20) + min * 60_000).toISOString();
  /** 干净的 root（带新鲜租约）：merges.jsonl 写 merges 条合并、events.jsonl 写 left 条 merge 阶段带 checks 的留 PR，交错着放、留 PR 更新。 / A clean root: merges.jsonl with merges merges, events.jsonl with left merge-phase PRs carrying checks, interleaved with the left PRs newer. */
  const rootWith = (merges: number, left: number): string => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    // 控制器在跑（新鲜租约）：帧是在线快照，renderBanners 只走到警告横幅。 / The controller is running (a fresh
    // lease): the frame is an online snapshot and renderBanners only reaches the warning banner.
    writeFreshLease(root);
    const rows = (xs: unknown[]): string => xs.map((x) => `${JSON.stringify(x)}\n`).join("");
    writeFileSync(join(root, MERGES_FILE), rows(Array.from({ length: merges }, (_, i) => ({ issue: String(500 + i), pr: String(900 + i), at: at(2 * i) }))));
    const events: FailureEvent[] = Array.from({ length: left }, (_, i) => ({ at: at(2 * i + 1), issue: String(700 + i), delivery: `${700 + i}-20260120040000`, phase: "merge", class: "code", reason: "检查失败：build / failed checks: build", checks: ["build"] }));
    if (events.length > 0) writeFileSync(join(root, EVENTS_FILE), rows(events));
    return root;
  };
  /** 门槛没接浏览器 e2e、有页面的项目（pnpm test 里没有 e2e，配了 browser.pagePaths）。 / A project with pages whose gate has no browser e2e (pnpm test runs none, browser.pagePaths set). */
  const projectWith = (language: "zh" | "en"): ReturnType<typeof resolveProject> =>
    resolveProject({ install: { onSandboxReady: "x" }, isolation: { env: () => ({}) }, gate: { script: () => "pnpm test", testFile: /t/, typecheck: "true" }, browser: { pagePaths: [/\.tsx$/] }, language });
  /** 起控制台读首帧：启动警告照 ui() 的接法（先按项目语言设终端语言）交给 startConsole。 / Starts a console and reads the first frame: the startup warnings go to startConsole the way ui() wires them (terminal language set from the project first). */
  const frameFor = async (root: string, language: "zh" | "en" = "zh"): Promise<Snap> => {
    setTermLanguage(language, {});
    const c = await startConsole({ root, port: 0, warnings: startupWarnings(projectWith(language), root) });
    servers.push(c);
    return firstFrame(c, await cookieFor(c));
  };
  /** 把一帧交给页面里抠出来的 renderBanners（当前终端语言的那一页），回警告横幅里各段的文字；BANNER.ciDrift 取页面隐藏 span 的原文。 / Hands a frame to the page's lifted renderBanners (the page in the current terminal language) and returns the warning banner's paragraphs; BANNER.ciDrift is the page's own hidden span text. */
  const bannerLines = (snap: Snap): string[] => {
    const page = consolePage();
    const at = page.indexOf("function renderBanners(");
    const body = page.slice(at, page.indexOf("\n}\n", at) + 3);
    const span = /<span id="b-ci-drift" hidden>([^<]*)<\/span>/.exec(page);
    expect(span).not.toBeNull();
    const { doc, body: warnBody } = bannerDoc();
    new Function("snap", "document", "BANNER", `${body}\nrenderBanners(snap);`)(snap, doc, { ciDrift: span === null ? "" : span[1] });
    return warnBody.kids.map((k) => k.textContent);
  };
  const e2eWarning = /^项目有页面，但门槛没跑浏览器 e2e/;

  it("门槛没接 e2e、还没有任何合并与留 PR 记录：总览页出现 e2e 警告一行，没有门槛与 CI 的提示", async () => {
    const snap = await frameFor(rootWith(0, 0));
    expect(snap.controller).toBe("online");
    expect(snap.warnings).toHaveLength(1);
    expect(snap.warnings![0]).toMatch(e2eWarning);
    expect(snap.ciDrift).toEqual({ failed: 0, total: 0, warn: false });
    expect(bannerLines(snap)).toEqual(snap.warnings);
  });

  it("2 条检查失败留 PR + 3 条合并：总览页同时出现 e2e 警告和「门槛和 CI 可能不一致」（最近 5 个流水线 PR 里 2 个）", async () => {
    const snap = await frameFor(rootWith(3, 2));
    expect(snap.ciDrift).toEqual({ failed: 2, total: 5, warn: true });
    const lines = bannerLines(snap);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(e2eWarning);
    expect(lines[1]).toContain("门槛和 CI 可能不一致");
    expect(lines[1]).toContain("最近 5 个流水线 PR 里 2 个");
    expect(lines[1]).toContain("sandpipe doctor");
    expect(lines[1]).toBe("门槛和 CI 可能不一致（最近 5 个流水线 PR 里 2 个门槛过、CI 挂），跑 sandpipe doctor 核对");
  });

  it("1 条检查失败留 PR + 4 条合并：比例到了 20% 但不满 2 条，总览页只有 e2e 警告一行", async () => {
    const snap = await frameFor(rootWith(4, 1));
    expect(snap.ciDrift).toEqual({ failed: 1, total: 5, warn: false });
    expect(bannerLines(snap)).toEqual([expect.stringMatching(e2eWarning)]);
  });

  it("英文项目：两条提示都是英文、整段不带中文", async () => {
    try {
      const snap = await frameFor(rootWith(3, 2), "en");
      expect(snap.ciDrift).toEqual({ failed: 2, total: 5, warn: true });
      const lines = bannerLines(snap);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe("Gate and CI may disagree (2 of the last 5 pipeline PRs passed the gate but failed CI); run sandpipe doctor to check");
      expect(lines.join("\n")).not.toMatch(/[一-鿿]/);
    } finally {
      setTermLanguage("zh", {});
    }
  });
});
