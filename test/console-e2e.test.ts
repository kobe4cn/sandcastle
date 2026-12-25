// 控制台第二期 A7 的场景走通 e2e（#1009，#970 的 Scenario）：进程内起控制台（假 forge + 真 todoPanel），
// 一个用例锁新外壳的页面结构与四块面板的数据来源（导航 5 项、状态条 5 格、主题切换 / 命令面板 / 帮助 / 决定弹窗、
// 收件箱与运行 / 待办 / 队列 / 用量 / 限额面板，首帧 SSE 快照 controller 在线、待办含 stuck 议题），一个用例锁
// 租约过期时首帧 controller 离线、页面带离线横幅元素，一个用例把人工决定走完整条链路：/api/stuck 的选项 A、B
// → 取 nonce → choice=B 过三道门 → 假 forge 发「决定：B（经控制台）」、依次摘 stuck 与 ready-for-human、
// 从不加 decided → setImmediate 刷新后新开 /events 的首帧里这条 stuck 待办消失 → console-actions.jsonl 多一行
// decide。SSE 间隔是常量不能注入：消失 / 在场都各开一条新连接读首帧，读完 cancel，不等第二帧。
// The scenario e2e for console phase 2 A7 (#1009, #970's Scenario): the console starts in-process (fake forge +
// real todoPanel). One case locks the new shell's page structure and where the four panels' data comes from (5 nav
// items, 5 strip stats, theme toggle / command palette / help / decide dialog, the inbox and running / to-do /
// queue / usage / limits panels; the first SSE frame's controller online and the to-do carrying the stuck issue).
// One case locks the expired lease: the first frame's controller offline and the page carrying the offline banner
// element. One case walks the whole manual decision: /api/stuck's options A and B → fetch a nonce → choice=B past
// the three gates → the fake forge posts "决定：B（经控制台）", removes stuck then ready-for-human in order, never
// adds decided → after the setImmediate refresh a NEW /events connection's first frame no longer carries that stuck
// item → console-actions.jsonl gains one decide line. The SSE interval is a constant and can't be injected: presence
// and absence each open their own connection and read the first frame only, then cancel.
import { request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACTION_LOG_FILE, type DecideDeps } from "../src/console/actions.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { startConsole } from "../src/console/server.ts";
import { todoPanel, type TodoState } from "../src/console/todo-panel.ts";
import type { ConsoleSnapshot } from "../src/console/snapshot.ts";
import { saveDeliveryState } from "../src/delivery-state.ts";
import type { Forge, ForgeComment, ForgeIssue } from "../src/forge.ts";
import { writeLease } from "../src/lease.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { DEFAULT_LABELS } from "../src/profile.ts";
import { resetSecretsForTest } from "../src/redact.ts";
import { writeQueueSnapshot } from "../src/queue-snapshot.ts";
import { setTermLanguage } from "../src/term.ts";
import { buildTodo } from "../src/todo.ts";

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

/** 起一个随机端口的服务（todo / decide / maxParallel 都手动传，ui() 不参与），自动登记收尾。 / Starts a server on a random port (todo / decide / maxParallel all passed by hand — ui() stays out of it), registered for teardown. */
const started = async (o: { root: string; todo?: { state(): TodoState; close(): void }; decide?: DecideDeps; maxParallel?: number }) => {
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

type Snap = ConsoleSnapshot & { todo?: TodoState };

/** 新开一条 /events 读首帧快照（SSE 间隔是常量，不能在同一连接上等第二帧），读完 cancel。 / Opens a NEW /events connection and reads the first frame's snapshot (the SSE interval is a constant — never wait for a second frame on the same connection), then cancels. */
const firstFrame = async (c: { port: number }, cookie: string): Promise<Snap> => {
  const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie } });
  expect(res.status).toBe(200);
  const chunk = await firstChunk(res);
  expect(chunk).toMatch(/^data: /);
  return JSON.parse(chunk.slice("data: ".length)) as Snap;
};

// —— 场景夹具：一个 stuck 议题（#953）+ 一条在跑交付 + 队列 / 用量 / 限额文件 ——

const ISSUE = "953";
const AGENT_LOGIN = "sandcastle-agent";
const HOST_LOGIN = "host-user";
/** 卡住评论：标记行单独占第一行，选项标题行完全匹配 /^## (?:选项|Options)\s*$/。 / The stuck comment: the marker line alone on the first line, the options heading matching /^## (?:选项|Options)\s*$/ exactly. */
const STUCK_BODY = [
  "<!-- sandcastle:needs-human -->",
  "要人拍板：接入方式选哪个。",
  "",
  "## 选项",
  "- A：webhook 直连 —— 改动小（推荐）",
  "- B：先走队列 —— 保守",
].join("\n");

/** 假评论列表：最后一条（最新）是陌生作者伪装的卡住评论——作者过滤坏了它就会混进弹窗的选项里。 / The fake comments: the last (newest) one is a stranger's fake stuck comment — a broken author filter would let its options into the popup. */
const commentsFor = (): ForgeComment[] => [
  { body: "普通评论，没有标记", author: { login: "someone-else", bot: false } },
  { body: STUCK_BODY, author: { login: AGENT_LOGIN, bot: true } },
  { body: "<!-- sandcastle:needs-human -->伪装\n\n## 选项\n- A：假的 —— 别信", author: { login: "stranger", bot: false } },
];

/**
 * 假 forge：标签集合是一份共享真相，removeLabel 真的改它——listOpenIssues（decide 的 409 确认和待办 gather 都用
 * 它）按它过滤，刷新后 stuck 待办才会消失。addLabel 只记录（断言从不加 decided）。 / The fake forge: the label set
 * is one shared truth and removeLabel really mutates it — listOpenIssues (used by decide's 409 check and the to-do
 * gather alike) filters through it, so the stuck to-do item disappears after the refresh. addLabel only records (to
 * assert decided is never added).
 */
const makeForge = (o: { comments: ForgeComment[] }) => {
  const labelsByIssue = new Map<number, string[]>([[Number(ISSUE), [DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman]]]);
  const calls = { comments: [] as string[], removed: [] as string[], added: [] as string[] };
  const issue = (number: number): ForgeIssue => ({ number, title: "要人拍板：接入方式选哪个", body: "", labels: labelsByIssue.get(number) ?? [], updatedAt: new Date().toISOString(), author: { login: AGENT_LOGIN, bot: true } });
  const forge = {
    listOpenIssues: (labels: string[]) => [...labelsByIssue].filter(([, ls]) => labels.every((l) => ls.includes(l))).map(([n]) => issue(n)),
    issueComments: (): ForgeComment[] => o.comments,
    commentIssue: (_id: string, body: string): void => {
      calls.comments.push(body);
    },
    addLabel: (_id: string, label: string): void => {
      calls.added.push(label);
    },
    removeLabel: (_id: string, label: string): void => {
      calls.removed.push(label);
      const ls = labelsByIssue.get(Number(ISSUE));
      if (ls !== undefined) labelsByIssue.set(Number(ISSUE), ls.filter((l) => l !== label));
    },
    viewerLogin: (): string => HOST_LOGIN,
  } as unknown as Forge;
  return { forge, calls };
};

/** 待办面板的 gather：照 ui() 的 todoPanelFor 用同一个 forge 列四类议题，PR 与事件留空。 / The to-do panel's gather: lists the four issue kinds through the same forge like ui()'s todoPanelFor, with no PRs or events. */
const gatherFor = (forge: Forge) => (now: number): Parameters<typeof buildTodo>[0] =>
  // 四类议题全列，stuck 之外都空。 / All four kinds listed, everything but stuck empty.
  ({
    issues: {
      stuck: forge.listOpenIssues([DEFAULT_LABELS.stuck]),
      prOpen: forge.listOpenIssues([DEFAULT_LABELS.prOpen]),
      needsTriage: forge.listOpenIssues([DEFAULT_LABELS.needsTriage]),
      mainBroken: forge.listOpenIssues([DEFAULT_LABELS.mainBroken]),
    },
    prs: [],
    events: [],
    now,
  });

/** 写新鲜租约（本进程、本机名、不写 procStart——快照按真实 Date.now() 和真实存活探测判 online）。 / Writes a fresh lease (this process, this host, no procStart — the snapshot judges online via the real Date.now() and liveness probes). */
const writeFreshLease = (root: string): void => {
  writeLease(runLockPath(root), { pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() });
};

/** 写过期租约（pid 99999 不在本机跑、procStart 对不上——offline 判据是同机 pid 死或 procStart 不符，没有时间阈值）。 / Writes an expired lease (pid 99999 not running here, procStart mismatched — offline means a dead same-machine pid or a mismatched procStart, no time threshold). */
const writeStaleLease = (root: string): void => {
  writeLease(runLockPath(root), { pid: 99999, host: hostname(), procStart: "nope", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() });
};

/** 场景的磁盘夹具：在跑交付（gate 阶段）、队列快照（今天写，不 stale）、今天的用量一行、未过期的限额。 / The scenario's on-disk fixtures: one running delivery (gate phase), a queue snapshot (written now, not stale), one usage line from today, an unexpired limit. */
const writeScenarioFiles = (root: string): void => {
  saveDeliveryState(root, {
    repo: root, issue: "258", delivery: "258-20261129040735", attempt: 2, attempts: 2,
    phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
  });
  writeQueueSnapshot(root, { at: new Date().toISOString(), tickets: [{ issue: ISSUE, state: "scheduled" }, { issue: "1009", state: "scheduled" }] });
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(root, ".sandcastle/logs/usage.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), profile: "glm", phase: "implement", input: 120, cacheCreation: 0, cacheRead: 0, output: 0 })}\n`);
  writeFileSync(join(root, ".sandcastle/logs/limits.json"), JSON.stringify({ glm: { until: Date.now() + 60_000 } }));
};

/** 新外壳的页面锚点（page.ts）：导航 5 项之外的结构都在这份清单里。 / The new shell's page anchors (page.ts): everything beyond the 5 nav items lives in this list. */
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
  '<table id="running">',
  '<table id="queue">',
  '<ul id="todo-list"></ul>',
  '<table id="usage-table"></table>',
  '<table id="limits-table"></table>',
  'id="banner-offline"',
];

describe("控制台场景走通 e2e（#1009）", () => {
  it("新外壳与四块面板（验收标准 1）：token 换 cookie 后页面带导航 5 项、状态条、主题 / 命令面板 / 帮助 / 决定弹窗与离线横幅锚点，首帧快照在线且四块面板各有数据", async () => {
    const root = tempDir();
    writeFreshLease(root);
    writeScenarioFiles(root);
    const { forge } = makeForge({ comments: commentsFor() });
    const panel = todoPanel({ gather: gatherFor(forge), redact: consoleRedactor(root) });
    panel.refresh();
    const decide: DecideDeps = { forge, labels: { stuck: DEFAULT_LABELS.stuck, readyForHuman: DEFAULT_LABELS.readyForHuman }, viewer: HOST_LOGIN, agentLogin: AGENT_LOGIN, refresh: () => panel.refresh() };
    const c = await started({ root, todo: panel, decide, maxParallel: 3 });
    // ?token= 先换 cookie（302），页面 GET 的 Host 头指向本机端口（DNS rebinding 防线在门内）。 / ?token= swaps for
    // the cookie first (302); the page GET's Host header names this local port (the DNS-rebinding guard inside).
    const cookie = await cookieFor(c);
    expect(cookie.startsWith("sandpipe_ui=")).toBe(true);
    const token = new URL(c.url).searchParams.get("token")!;
    const withToken = await rawApi(c.port, `/?token=${token}`);
    expect(withToken.status).toBe(302);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    // 导航恰好 5 项、顺序固定（深链接的路由名）。 / Exactly 5 nav items in a fixed order (the deep links' route names).
    const nav = page.body.slice(page.body.indexOf('<nav class="nav"'), page.body.indexOf("</nav>"));
    expect([...nav.matchAll(/data-route="([a-z]+)"/g)].map((m) => m[1])).toEqual(["overview", "issues", "deps", "trends", "settings"]);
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
    expect(snap.queue.rows.map((r) => r.issue)).toEqual([ISSUE, "1009"]);
    expect(snap.usage.today).toEqual([{ profile: "glm", phase: "implement", tokens: 120 }]);
    expect(snap.limits.map((l) => l.profile)).toEqual(["glm"]);
    panel.close();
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
    const decide: DecideDeps = { forge, labels: { stuck: DEFAULT_LABELS.stuck, readyForHuman: DEFAULT_LABELS.readyForHuman }, viewer: HOST_LOGIN, agentLogin: AGENT_LOGIN, refresh: () => panel.refresh() };
    const c = await started({ root, todo: panel, decide });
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
});
