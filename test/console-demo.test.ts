// 控制台演示启动器的测试（#1062）：锁 seedConsoleDemo + demoDeps + startConsole 的组合——新鲜租约首帧
// controller 在线、待办含那条 stuck 议题；--stale（过期租约）首帧离线、页面带离线横幅元素；页面上提交决定后
// 假 forge 的调用（评论正文、摘掉的标签）打到 stdout；最后 spawn 一次真进程（--port 0 --url-file），等
// url-file 出现、GET 它得 302（token 换 cookie）后 SIGTERM 干净退出。夹具与 HTTP 助手照抄 console-e2e.test.ts。
// The console demo launcher's tests (#1062): they lock the seedConsoleDemo + demoDeps + startConsole combination —
// a fresh lease answers a first frame with the controller online and the to-do carrying the stuck issue; --stale (an
// expired lease) answers offline with the offline banner element on the page; a decision submitted on the page puts
// the fake forge's calls (the comment body, the labels removed) on stdout; and a real process is spawned once
// (--port 0 --url-file), waiting for the url file, GETting it for a 302 (token for cookie) and exiting cleanly on
// SIGTERM. Fixtures and HTTP helpers follow console-e2e.test.ts.
import { request } from "node:http";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startConsole } from "../src/console/server.ts";
import { ACTION_LOG_FILE, type ManageDeps } from "../src/console/actions.ts";
import type { TodoState } from "../src/console/todo-panel.ts";
import type { DepsState } from "../src/console/deps-panel.ts";
import type { Board } from "../src/console/board.ts";
import type { ConsoleSnapshot } from "../src/console/snapshot.ts";
import type { CiConfig, InfraCi } from "../src/console/infra-ci.ts";
import { DEFAULT_LABELS } from "../src/profile.ts";
import { lessonId } from "../src/lessons.ts";
import { resetSecretsForTest, registerSecret } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";
import type { BoardRule } from "../src/console/rules.ts";
import { demoCi, demoDeps, demoDepsPanel, failDemoPulls, moveDemoToMerged, moveDemoToStuck, seedConsoleDemo, seedFactoryDemo, writeTrendFiles, demoMergedPhases, startDemoMergedDrain, DEMO_DEPS_ERROR, DEMO_FORGE_REVIEW, DEMO_STUCK_CARDS, DEMO_FORGE_STALE_MS, DEMO_STALE_CONSOLE_PORT, DEMO_TODO_ERROR, DEMO_WEBHOOK_URL, demoRules, demoWarnings, DEMO_WARNING, ISSUE, PR_OPEN_ISSUE, PR_OPEN_PR, REVIEWED_SUMMARY, SANDBOX_ISSUE, SANDBOX_STOP, SANDBOX_TITLE, STUCK_BODY, STUCK_TITLE, TRIAGE_ISSUE, TRIAGE_TITLE, WIDE_ISSUE, WIDE_TITLE } from "./console-demo.ts";
import type { BoardForgeCard } from "../src/board-forge.ts";
import { MERGES_FILE, readMerges } from "../src/metrics.ts";
import { boardSandbox, boardWorld, BOARD_BD, type MotionEl } from "./console-dom.ts";
import { consoleRecordPath } from "../src/console/console-record.ts";
import { canonical } from "../src/projects.ts";
// 1120 的脏标题经服务端净化后的样子：剥掉 U+202E 与 BEL、假密钥（.env 里的 DEMO_WEBHOOK_URL）遮成 ***、按码点截到 200（#1111 浏览器验收）。
// / How 1120's dirty title reads after server-side cleaning: U+202E and BEL stripped, the fake secret (DEMO_WEBHOOK_URL from the .env) masked as ***, clipped to 200 code points (browser check on #1111).
const DIRTY_QUEUE_TITLE_CLEAN = `快照标题净化演示：接入方式 *** ${"长".repeat(182)}`;

const DEMO = fileURLToPath(new URL("./console-demo.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** spawn 的 tsx 加载器（照 test/cli.test.ts 的写法，从本仓库的依赖里解析）。 / The spawn's tsx loader (as in test/cli.test.ts, resolved from this repo's deps). */
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const children: ChildProcess[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-demo-test-"));
  dirs.push(d);
  return d;
};
beforeEach(() => {
  setTermLanguage("zh", {});
});
afterEach(async () => {
  setTermLanguage("zh", {});
  resetSecretsForTest();
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await s.close();
  // spawn 的子进程一定 kill（SIGTERM 不走就 SIGKILL），否则挂住 vitest。 / Spawned children are always killed
  // (SIGKILL when SIGTERM doesn't take), or vitest hangs.
  for (const c of children.splice(0)) {
    if (c.exitCode === null && !c.killed) c.kill("SIGTERM");
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 起一个随机端口的服务（todo / manage / maxParallel 都手动传，ui() 不参与），自动登记收尾。 / Starts a server on a random port (todo / manage / maxParallel all passed by hand — ui() stays out of it), registered for teardown. */
const started = async (o: { root: string; todo?: { state(): TodoState; close(): void }; manage?: ManageDeps; deps?: { state(): DepsState; close(): void }; maxParallel?: number; ci?: CiConfig; now?: () => number; projectsFile?: string; onlyEnv?: string; rules?: () => Promise<BoardRule[]> }) => {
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
  expect(auth.status).toBe(302);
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

// warnings 是 #1410 起帧里带的启动警告（类型上没并进 ConsoleSnapshot，这里补上给 --warnings 的断言用）。 / warnings is the
// startup warnings the frame has carried since #1410 (not merged into ConsoleSnapshot's type; added here for the
// --warnings assertions).
type Snap = ConsoleSnapshot & { todo?: TodoState; deps?: DepsState; board?: Board; dispatch?: boolean; warnings?: string[] };

/** 新开一条 /events 读首帧快照（SSE 间隔是常量，不能在同一连接上等第二帧），读完 cancel。 / Opens a NEW /events connection and reads the first frame's snapshot (the SSE interval is a constant — never wait for a second frame on the same connection), then cancels. */
const firstFrame = async (c: { port: number }, cookie: string): Promise<Snap> => {
  const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie } });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const { value } = await reader.read();
  void reader.cancel();
  const chunk = new TextDecoder().decode(value);
  expect(chunk).toMatch(/^data: /);
  return JSON.parse(chunk.slice("data: ".length)) as Snap;
};

/** 轮询等一个条件成立（spawn 起服务、写 url-file 都是异步的），到时限为止每 100ms 试一次。 / Polls until a condition holds (spawning the server and writing the url file are async), retrying every 100ms up to the deadline. */
const until = async (ok: () => boolean, ms = 15_000): Promise<void> => {
  const dead = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > dead) throw new Error("轮询超时 / poll timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
};

describe("控制台演示启动器（#1062）", () => {
  it("演示夹具与依赖（验收标准 1）：seedConsoleDemo + demoDeps 起的服务首帧 controller 在线、maxParallel 透传、待办含那条 stuck 议题，队列 / 用量 / 限额面板各有夹具数据", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("online");
    expect(snap.maxParallel).toBe(2);
    // #1220 起出错停下的 1103 也进卡住行：两边的等待起点都是 makeForge 里算好的同一时刻（#1224 的 25 分钟前），
    // 顺序仍按号排序比对。 / Since #1220 the error-stopped 1103 also joins the stuck rows: both waiting starts
    // are the one moment makeForge computed (#1224's 25 minutes back), so the comparison still sorts by issue
    // number.
    expect(snap.todo?.items.filter((i) => i.kind === "stuck").map((i) => i.issue).sort()).toEqual([ISSUE, SANDBOX_ISSUE].sort());
    expect(snap.queue.status).toBe("fresh");
    // #1109：队列快照里带标题的在跑 258 与带原因的跳过 1101 首帧就在（议题页的标题与位置后原因取自这里）；
    // #1216 起还有与在跑 258 文件冲突的跳过 1102；#1376 起多一条在跑的 1346（进度环放大演示用的 4 位议题号，
    // 标题靠这张票带到看板卡上），排在已排期的几行后面。
    // / #1109: the queue snapshot's running 258 with a title and skipped 1101 with a reason are in the first frame
    // (where the issues page's title and after-location reason come from); since #1216 a skipped 1102 conflicting
    // with the running 258 also joins; since #1376 the running 1346 (the four-digit issue number the enlarged
    // ring demo shows, its title riding this ticket onto the board card) takes a row after the scheduled ones.
    expect(snap.queue.rows.map((r) => [r.issue, r.state, r.title])).toEqual([
      ["258", "running", "队列快照的标题贯通到议题页"],
      [ISSUE, "scheduled", null],
      ["1009", "scheduled", null],
      ["1120", "scheduled", DIRTY_QUEUE_TITLE_CLEAN],
      [WIDE_ISSUE, "running", WIDE_TITLE],
      ["1101", "skipped", null],
      ["1102", "skipped", null],
    ]);
    expect(snap.queue.rows[5]?.reason).toBe("在等 #1100 关闭");
    // #1216：队列里有一行文件冲突，英文演示的浏览器验收看得到改后的修饰读法。 / #1216: with one fileConflict
    // row in the queue, the English demo's browser check can see the reworded qualifier.
    expect(snap.queue.rows[6]?.reason).toBe("和正在做的 #258 都改 src/queue.ts");
    expect(snap.usage.today).toEqual([{ profile: "glm", phase: "implement", tokens: 120 }]);
    expect(snap.limits.map((l) => l.profile)).toEqual(["glm"]);
    todo.close();
  });

  // —— #1331 教训沉淀夹具：seedConsoleDemo 落两条待批准候选与一条已采纳规则，看板页「项目经验规则」区块
  // （候选两组、已生效一组带删除钮的样子）与浏览器验收都有真数据。首帧快照 toEqual 锁整块形状：候选只收
  // pending、规则文本是剥掉标记后的正文、无超长无读失败。
  // —— The #1331 lessons fixtures: seedConsoleDemo lands two pending candidates and one adopted rule, giving the
  // board page's project-lessons section (the pending group, the effective group with its delete button) and the
  // browser check real data. The first frame's toEqual locks the whole block's shape: candidates take pending
  // only, a rule's text is the marker-stripped body, no over-limit and no read failure.
  it("教训沉淀夹具（#1331）：seedConsoleDemo 首帧 lessons 带两条待批准候选与一条已采纳规则，overLimit 与 error 都空", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.lessons).toEqual({
      candidates: [
        { id: lessonId("demo:lessons-tests"), text: "提交前先跑通测试（pnpm test）", issues: ["1001"], count: 2 },
        { id: lessonId("demo:lessons-docs"), text: "改文档要同步中英两份", issues: ["1202"], count: 1 },
      ],
      rules: [{ id: lessonId("demo:lessons-merged"), text: "合并前先跑 pnpm typecheck" }],
      overLimit: false,
      error: null,
    });
    todo.close();
  });

  // —— #1035 浏览器验收：演示进程带上 deps 面板与 #953 时间线夹具（seedConsoleDemo 内部写，时间落在 8 天前，
  // 不碰趋势 7 天窗的数字），浏览器里 #/issue/953 的七条泳道、#/deps 的整图与 #/trends 才都有真数据可看。
  // 这里锁两件事：演示首帧快照带 deps.views（至少一个节点），GET /api/timeline/953 的门槛泳道两段（重试叠放）。
  // —— Browser check on #1035: the demo process carries the deps panel and the #953 timeline fixture (written by
  // seedConsoleDemo, timed 8 days back so the trends 7-day window's numbers stay untouched), giving the browser's
  // #/issue/953 seven lanes, #/deps whole graph and #/trends real data to show. This locks two things: the demo's
  // first frame carries deps.views (at least one node), and GET /api/timeline/953's gate lane has two segments
  // (the stacked retry).
  it("演示带 deps 与时间线夹具（#1035 浏览器验收）：首帧快照带 deps.views，GET /api/timeline/953 的门槛泳道两段重试", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.deps?.views[0]?.layout.nodes.length).toBeGreaterThan(0);
    const r = await rawApi(c.port, `/api/timeline/${ISSUE}`, { cookie });
    expect(r.status).toBe(200);
    const gate = (JSON.parse(r.body) as { lanes: { lane: string; segments: unknown[]; count: number }[] }).lanes.find((l) => l.lane === "gate");
    expect(gate?.count).toBe(2);
    expect(gate?.segments).toHaveLength(2);
    todo.close();
  });

  // —— #1302 看板：演示快照的 board 字段五列都有卡，计数各等于对应列长。归类的冲突都摆了真实的样子：953
  // 既在待办卡住又在队列已调度 → 只进「卡住」；1001 既开着 PR 又有在跑交付（ci-waiting）→ 只进「待审」；
  // 已合并取 902 的跟进 PR（2 小时前，24h 内）——903 恰好合并在 24 小时边界上，服务时钟晚于落盘时刻必然
  // 出界，只当「边界内侧有卡」的陪衬。留 PR 的原因取 959 那条 12 小时前的 leftForHuman 事件。
  // —— The board (#1302): the demo snapshot's board field has a card in all five columns, the counters each
  // equal the matching column's length. The classification conflicts are staged for real: 953 is both a stuck
  // to-do and a scheduled queue row → stuck only; 1001 has both an open PR and a ci-waiting running delivery →
  // review only; merged takes 902's follow-up PR (2 hours back, inside 24h) — 903 merged exactly on the 24-hour
  // boundary and the server clock runs later than the seeded instant, so it always falls out, only framing the
  // boundary-inside card. The left-the-PR reason comes from 959's 12-hour-old leftForHuman event.
  it("演示快照带看板（#1302）：五列各有卡、计数与列长一致、冲突归类照优先级、待审卡带留 PR 的原因", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const board = snap.board!;
    const col = (k: keyof Board["columns"]): string[] => board.columns[k].map((x) => x.issue);
    // 卡住：953（待办卡住项，卡住标记原样带上）与 1103（沙箱出错，#1220）。 / Stuck: 953 (a stuck to-do item
    // carrying the mark verbatim) and 1103 (the sandbox error, #1220).
    expect(col("stuck").sort()).toEqual([ISSUE, SANDBOX_ISSUE].sort());
    expect(board.columns.stuck.find((x) => x.issue === ISSUE)?.stuck).toBeDefined();
    // 待审两张：1001 带着待办项里的 PR 1042（prOpen 压过 ci-waiting 在跑）、评审摘要（#1304 的待办
    // review.summary 进卡）与留 PR 原因（#1305 的 prAwaitingMerge 事件）；959 来自依赖面板的等审行，
    // 原因与阶段取 writeTrendFiles 里那条 merge 阶段的 leftForHuman 事件。 / Two review cards: 1001 with the
    // to-do item's PR 1042 (prOpen beats the ci-waiting running delivery), the review summary (#1304's to-do
    // review.summary reaching the card) and the left-PR reason (#1305's prAwaitingMerge event); 959 from the
    // deps panel's awaiting-review row, its reason and phase from writeTrendFiles's merge-phase leftForHuman
    // event.
    expect(board.columns.review.find((x) => x.issue === PR_OPEN_ISSUE)).toMatchObject({
      pr: PR_OPEN_PR,
      reviewSummary: REVIEWED_SUMMARY,
      // 原因原文（双语句）不改、快照照带；prAwaitingMerge 事件派生出 leftCode（#1349），页面按界面语言只显示一种。
      // / The raw reason (the dual sentence) stays and rides the snapshot; the prAwaitingMerge event derives
      // leftCode (#1349) for the page to show only one form per the interface language.
      leftReason: "autoMerge 关着，留给人合并 / autoMerge off, left to a human merge",
      leftPhase: "merge",
      leftCode: "autoMergeOff",
    });
    const r959 = board.columns.review.find((x) => x.issue === "959");
    expect(r959?.leftReason).toContain("合并冲突留给人");
    expect(r959?.leftPhase).toBe("merge");
    // 959 的最后一条留 PR 事件是 leftForHuman：不派生原因码。 / 959's last left-PR event is leftForHuman: no
    // reason code derives.
    expect(r959).not.toHaveProperty("leftCode");
    // 在做：258（门槛里干活、占一个槽位）；#1376 起还有 1346（实现里干活、4 位议题号，进度环放大的演示数据），
    // 两张的标题都取自队列快照的票。 / Running: 258 (working inside the gate, holding one slot); since #1376
    // also 1346 (working inside implement, a four-digit issue number — the demo data for the enlarged ring), both
    // titles taken from the queue snapshot's tickets.
    expect(board.columns.running.find((x) => x.issue === "258")).toMatchObject({ phase: "gate", slotState: "working" });
    expect(board.columns.running.find((x) => x.issue === WIDE_ISSUE)).toMatchObject({
      issue: WIDE_ISSUE,
      title: WIDE_TITLE,
      phase: "implement",
      slotState: "working",
    });
    // 待开工：队列的 scheduled / skipped 行按队列面板的行序（953 被卡住列认领走、258 的 running 行不进这列）；
    // 1101 的 blockers 是渲染原因里的议题号，1102 的原因照队列面板渲染出的原句。 / To-do: the queue's
    // scheduled / skipped rows in queue-panel order (953 claimed by stuck; 258's running row never joins);
    // 1101's blockers are the issue numbers inside the rendered reason, 1102's reason the queue panel's rendered
    // wording.
    expect(col("todo")).toEqual(["1009", "1120", "1101", "1102"]);
    expect(board.columns.todo.find((x) => x.issue === "1101")).toMatchObject({ blockers: ["#1100"] });
    expect(board.columns.todo.find((x) => x.issue === "1102")?.queueReason).toBe("和正在做的 #258 都改 src/queue.ts");
    // 已合并：902 的跟进 PR 1202（2 小时前）。 / Merged: 902's follow-up PR 1202 (2 hours back).
    expect(col("merged")).toEqual(["902"]);
    expect(board.columns.merged[0]).toMatchObject({ pr: "1202" });
    expect(board.counts).toEqual({ mergedToday: 1, running: 2, review: 2, stuck: 2 });
    // 类型标签：演示 deps 行带的类型标签原样拷到同号议题的卡上（浏览器验收能在快照里看到），deps 里没有的
    // 议题（953 只来自待办、1001 只来自待办与交付）为空列表。 / Type labels: the demo deps rows' type labels copy
    // verbatim onto the same-numbered cards (visible in the snapshot for the browser check); issues absent from
    // deps (953 from the to-do list only, 1001 from the to-do list and a delivery) get an empty list.
    expect(board.columns.review.find((x) => x.issue === "959")?.labels).toEqual(["bug", "merge"]);
    expect(board.columns.running.find((x) => x.issue === "258")?.labels).toEqual(["console"]);
    expect(board.columns.todo.find((x) => x.issue === "1101")?.labels).toEqual(["enhancement", "console", "viz"]);
    expect(board.columns.stuck.find((x) => x.issue === SANDBOX_ISSUE)?.labels).toEqual(["console"]);
    expect(board.columns.stuck.find((x) => x.issue === ISSUE)?.labels).toEqual([]);
    expect(snap.deps?.issues.find((i) => i.number === 959)?.labels).toEqual(["bug", "merge"]);
    todo.close();
  });

  // —— 卡住卡的摘录前缀跨语言（#1377，验收 #1376 时在英文界面下发现）：停评论是控制器写的、这里是中文，英文界面下
  // 归类翻译成「sandbox error」，摘录开头却还是中文的「沙箱出错：」，页面对不上、没剥。现在两种语言的归类写法都比对，
  // 英文界面下摘录一样不带前缀。演示数据不动——停评论本来就该按控制器的语言写，换成英文只是把问题藏起来。 ——
  // The stuck card's excerpt prefix across languages (#1377, found verifying #1376 in the English UI): the stop
  // comment is the controller's, here in Chinese — in English the category translates to "sandbox error" while
  // the excerpt still opens with the Chinese "沙箱出错：", the page can't match it and strips nothing. Now both
  // language spellings get a try and the English card loses the prefix too. The demo data stays as it is — a
  // stop comment is rightly written in the controller's language, and rewording it in English would only hide
  // the problem.
  it("演示看板英文界面（#1377）：沙箱出错卡 1103 的归类是 sandbox error，摘录不带中文前缀「沙箱出错：」", async () => {
    const root = tempDir();
    // 语言先切再建依赖：待办面板建起来时就归类一遍（真演示是进程启动前 SANDPIPE_LANG 已设好）。 / The language
    // switches before the deps are built: the to-do panel classifies once as it comes up (in the real demo
    // SANDPIPE_LANG is set before the process starts).
    setTermLanguage("en", {});
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    // 整份页面是英文的（摘录前缀「Excerpt: 」），归类的中英两列与界面语言无关、都在。 / The whole page is
    // English (the excerpt prefix "Excerpt: "), and both language columns of the categories ship regardless.
    const page = (await rawApi(c.port, "/", { cookie })).body;
    expect(page).toContain('<span id="bd-excerpt" hidden>Excerpt: </span>');
    expect(page).toContain('<span id="bd-stuck-cats-zh" hidden>沙箱出错\n');
    expect(page).toContain('<span id="bd-stuck-cats-en" hidden>sandbox error\n');
    // 快照照旧：归类按界面语言翻译，摘录是停评论的原文（控制器用中文写的，两段都在）。 / The snapshot as
    // ever: the category translated into the UI language, the excerpt the stop comment's own text (the
    // controller's Chinese, both paragraphs).
    const excerpt = "沙箱出错：WorktreeError: Provider 'podman' create failed\n\n重试 3 次都是同一个错；本地分支 sandcastle/issue-1103 保留，没动你的工作区。";
    const snap = await firstFrame(c, cookie);
    const board = snap.board!;
    expect(board.columns.stuck.find((x) => x.issue === SANDBOX_ISSUE)?.stuck).toMatchObject({ mode: "error", category: "sandbox error", excerpt: excerpt });
    // 画出来：英文页面的两句前缀换上（沙箱的 BD 是固定中文串），卡上红字写 sandbox error、摘录只剩原因，整卡
    // 不再出现「沙箱出错」。 / Drawn: the two English-page prefixes swapped in (the sandbox's BD holds fixed
    // Chinese strings) — the card's red row reads sandbox error, the excerpt keeps the reason alone, and
    // "沙箱出错" shows nowhere on the card.
    const zhWhy = BOARD_BD.why;
    const zhExcerpt = BOARD_BD.excerpt;
    BOARD_BD.why = "stuck at {s}";
    BOARD_BD.excerpt = "Excerpt: ";
    try {
      const sb = boardSandbox(boardWorld(), "route-board", false);
      sb.draw(board.columns as unknown as Record<string, unknown[]>, board.counts as unknown as Record<string, number>);
      const li = sb.doc.getElementById("bd-list-stuck").kids.find((e) => e.attrs["data-issue"] === SANDBOX_ISSUE) as InstanceType<typeof MotionEl>;
      expect(li).toBeDefined();
      const elsOf = (e: InstanceType<typeof MotionEl>): InstanceType<typeof MotionEl>[] => [e, ...e.kids.flatMap(elsOf)];
      const texts = elsOf(li).map((e) => e.textContent);
      const q = elsOf(li).find((e) => e.className === "board-q");
      expect(q?.textContent).toBe("WorktreeError: Provider 'podman' create failed\n\n重试 3 次都是同一个错；本地分支 sandcastle/issue-1103 保留，没动你的工作区。");
      expect(q?.title).toBe("WorktreeError: Provider 'podman' create failed\n\n重试 3 次都是同一个错；本地分支 sandcastle/issue-1103 保留，没动你的工作区。");
      expect(texts.filter((s) => s === "sandbox error")).toHaveLength(1);
      expect(texts.some((s) => s.includes("沙箱出错"))).toBe(false);
    } finally {
      BOARD_BD.why = zhWhy;
      BOARD_BD.excerpt = zhExcerpt;
    }
    todo.close();
  });

  // —— 看板场景 e2e（#1301，收尾在 #1306）：#1302 的快照用例只锁各列的代表卡，这条按父议题整个场景过一遍——
  // 列归类优先级（953 卡住压过 scheduled 队列行、1001 待审压过 ci-waiting 在跑）、在做卡的阶段与开始时间、
  // 待开工卡的 blockers、已合并列的 24 小时窗（含恰好 24 小时：903 落在边界上，服务时钟晚于落盘时刻必然
  // 出界）、每张卡的必备字段与四个计数各等于列长，最后页面看板区块整段只读（无按钮 / 无 data-action / 无
  // 表单），整卡链接锁 isIssueNum 守卫的 #/issue/<n>（卡片是客户端画的，页面 HTML 里锁画卡代码）。
  // —— The board scenario e2e (#1301, closed out by #1306): the #1302 snapshot case only locks each column's
  // representative card; this one walks the parent issue's whole scenario — the classification priority (953
  // stuck beats its scheduled queue row, 1001 review beats its ci-waiting running delivery), the running card's
  // phase and start time, the to-do card's blockers, the merged column's 24-hour window (exactly 24 included:
  // 903 sits on the boundary and the server clock runs later than the seeded instant, so it always falls out),
  // every card's required fields and the four counters each matching its column's length — and finally the page's
  // board section read-only end to end (no buttons / data-action / forms), the whole-card link locked as the
  // isIssueNum-guarded #/issue/<n> (cards draw client-side, so the page HTML locks the drawing code).
  it("看板场景 e2e（#1301）：列归类按优先级、在做卡带阶段与开始时间、待开工卡带 blockers、已合并取 24 小时窗内、每卡必备字段、看板区块只读且整卡链到议题详情", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const board = snap.board!;
    const col = (k: keyof Board["columns"]): string[] => board.columns[k].map((x) => x.issue);
    // 卡住压过队列行：953 同时是 scheduled 队列行与待办卡住项，只进卡住列。 / Stuck beats the queue row: 953 is
    // both a scheduled queue row and a stuck to-do, so it lands in the stuck column only.
    expect(col("stuck")).toContain(ISSUE);
    expect(col("todo")).not.toContain(ISSUE);
    // 待审压过在跑：1001 同时是 ci-waiting 的在跑交付与带 PR 1042 的待办项，只进待审列。 / Review beats
    // running: 1001 is both the ci-waiting running delivery and a to-do with PR 1042, so it lands in review only.
    expect(board.columns.review.find((x) => x.issue === PR_OPEN_ISSUE)?.pr).toBe(PR_OPEN_PR);
    expect(col("running")).not.toContain(PR_OPEN_ISSUE);
    // 在做卡带非空阶段与开始时间；待开工卡带着等着的议题。 / The running card carries a non-empty phase and
    // start time; the to-do card carries what it waits on.
    const r258 = board.columns.running.find((x) => x.issue === "258");
    expect(r258?.phase).toBeTruthy();
    expect(r258?.startedAt).toBeTruthy();
    expect(board.columns.todo.find((x) => x.issue === "1101")?.blockers).toContain("#1100");
    // 已合并列只取快照 at 之前 24 小时内的合并（含恰好 24 小时）：902 在列里，恰好落在边界上的 903 不在。
    // / The merged column only takes merges inside the 24 hours before the snapshot's at (exactly 24 included):
    // 902 is in, 903 sitting exactly on the boundary is not.
    expect(col("merged")).toEqual(["902"]);
    for (const card of board.columns.merged) {
      const age = Date.parse(snap.at) - Date.parse(card.mergedAt ?? "");
      expect(Number.isFinite(age)).toBe(true);
      expect(age).toBeGreaterThanOrEqual(0);
      expect(age).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    }
    // 每张卡都有议题号、标题、类型标签；四个计数各等于对应列长。 / Every card has an issue number, a title and
    // type labels; each of the four counters equals its column's length.
    for (const key of Object.keys(board.columns) as (keyof Board["columns"])[]) {
      for (const card of board.columns[key]) {
        expect(card.issue).toMatch(/^[1-9][0-9]{0,8}$/);
        expect(typeof card.title).toBe("string");
        expect(Array.isArray(card.labels)).toBe(true);
      }
    }
    expect(board.counts.mergedToday).toBe(board.columns.merged.length);
    expect(board.counts.running).toBe(board.columns.running.length);
    expect(board.counts.review).toBe(board.columns.review.length);
    expect(board.counts.stuck).toBe(board.columns.stuck.length);
    expect(board.counts).toEqual({ mergedToday: 1, running: 2, review: 2, stuck: 2 });
    // 看板区块的静态 HTML 里没有操作标记（#1332 起教训区块住在规则卡里，它的四个操作也全由 renderLessons
    // 生成）：整段（到下一区块为止）没有按钮、没有 data-action、没有表单；整卡链接是过 isIssueNum 守卫的
    // #/issue/<n>，点进去就是议题详情。 / The board slice's static HTML carries no action marks (the lessons
    // section lives in the rules card since #1332, and its four actions are all built by renderLessons): the
    // whole slice (up to the next section) carries no button, no data-action and no form; the whole-card link is
    // the isIssueNum-guarded #/issue/<n>, clicking through to the issue page.
    const page = (await rawApi(c.port, "/", { cookie })).body;
    const section = page.slice(page.indexOf('<section data-route="board" id="route-board" hidden>'), page.indexOf('<section data-route="trends" id="route-trends" hidden>'));
    expect(section.length).toBeGreaterThan(0);
    expect(section).not.toContain("<button");
    expect(section).not.toContain("data-action");
    expect(section).not.toContain("<form");
    // 规则卡（#1342）在区块里，放行规则照旧只读（教训两组 #1332 起住在里面）。 / The rules card (#1342) sits in
    // the section, its merge rules read-only as ever (the lessons groups have lived inside since #1332).
    expect(section).toContain('id="board-rules"');
    expect(page).toContain('if (isIssueNum(c.issue)) a.href = "#/issue/" + c.issue;');
    todo.close();
  });

  // —— 看板动效场景 e2e（#1316/#1347，父议题 #1316 拍板「进程内快照 + 假 DOM」）：同一演示根目录前后两帧
  // 快照喂同一个假 document 的 renderBoard——中间用 moveDemoToMerged 把在跑 258 挪进已合并（交付判 ended +
  // merges.jsonl 追记录），第二帧里 258 的 li 换列带 FLIP transform 与 board-just-merged 绿光 class、统计从
  // 1 滚到 2（先跳回旧目标值）；rAF 冲刷完 transform 清空、兜底计时器（reduced-motion 下 animationend 不会
  // 来）摘掉 class、计数落 2；reduced-motion 沙箱整帧无内联样式无 class、计数直落终值。 / —— The board
  // motion scenario e2e (#1316/#1347, the parent issue decided "in-process snapshots + a fake DOM"): two
  // before / after snapshots from the same demo root feed renderBoard on one fake document — between them
  // moveDemoToMerged moves the running 258 into merged (the delivery judged ended plus a merges.jsonl
  // append), and in the second frame 258's li changes columns carrying the FLIP transform and the
  // board-just-merged glow class while the counter rolls 1 → 2 (jumping back to the previous target first);
  // once rAF drains, the transform clears, the fallback timer (animationend never arrives under
  // reduced-motion) strips the class, and the counter lands on 2; a reduced-motion sandbox draws the whole
  // frame with no inline styles, no class, and the counter landing directly.
  it("看板动效场景 e2e（#1347）：两帧快照喂同一 renderBoard——258 换列带 FLIP 与绿光 class、冲刷收尾干净、计数滚动落值；reduced-motion 直落终值", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const a = await firstFrame(c, cookie);
    moveDemoToMerged(root);
    const b = await firstFrame(c, cookie);
    const boardA = a.board!;
    const boardB = b.board!;
    // 夹具生效：A 帧的 258 在做、B 帧进已合并，计数 1 → 2、在做 2 → 1（#1376 起演示还带着在跑的 1346，两帧
    // 都留在在做列）。 / The fixture took effect: frame A holds 258 running, frame B moves it into merged, with
    // counts 1 → 2 and running 2 → 1 (since #1376 the demo also carries the running 1346, which stays in the
    // running column across both frames).
    expect(boardA.columns.running.map((x) => x.issue)).toContain("258");
    expect(boardA.columns.merged.map((x) => x.issue)).toEqual(["902"]);
    expect(boardB.columns.merged.map((x) => x.issue)).toEqual(["902", "258"]);
    expect(boardB.columns.running.map((x) => x.issue)).not.toContain("258");
    expect(boardB.counts).toMatchObject({ mergedToday: 2, running: 1, review: 2, stuck: 2 });
    const feed = (sb: ReturnType<typeof boardSandbox>, snap: Snap): void => {
      const board = snap.board!;
      sb.draw(board.columns as unknown as Record<string, unknown[]>, board.counts as unknown as Record<string, number>);
    };
    const byIssue = (ul: { kids: { attrs: Record<string, string> }[] }, issue: string): unknown =>
      ul.kids.find((e) => e.attrs["data-issue"] === issue);
    // 动效开：A 帧落位（首帧无 class 无内联样式），B 帧 258 的 li 换列——同一个节点复用、带 FLIP transform
    // 与绿光 class、计数先跳回旧目标值 1。 / Motion on: frame A settles (first frame, no class or inline
    // style), frame B moves 258's li across — the same node reused, carrying the FLIP transform and the glow
    // class, the counter first jumping back to the previous target 1.
    const w = boardWorld();
    const sb = boardSandbox(w, "route-board", false);
    feed(sb, a);
    const liA = byIssue(sb.doc.getElementById("bd-list-running"), "258") as InstanceType<typeof MotionEl>;
    expect(liA).toBeDefined();
    expect(liA.className).toBe("");
    feed(sb, b);
    const liB = byIssue(sb.doc.getElementById("bd-list-merged"), "258") as InstanceType<typeof MotionEl>;
    expect(liB).toBe(liA);
    expect(liB.className).toBe("board-just-merged board-fx-delay");
    // 在做列（1 号位，left 1500）→ 已合并列（left 3000）的 FLIP；258 落在 902 后面——#1376 起在做列前面还排着
    // 1346（交付记录按议题号排序），258 本来就在第二行，挪过去还在第二行，top 不变（换行的 dy 断言在
    // console-server 的 #1345 动效用例里）。 / The FLIP from the running column (slot 1, left 1500) to merged
    // (left 3000); 258 lands behind 902 — and since #1376 the running column lists 1346 ahead of it (delivery
    // records sort by issue number), so 258 already sat on the second row and keeps it: the top is unchanged
    // (the row-shift dy assertion lives in the #1345 motion cases in console-server).
    expect(liB.style.transform).toBe("translate(-1500px,0px)");
    expect(sb.doc.getElementById("bd-n-merged").textContent).toBe("1");
    expect(w.rafQ.length).toBeGreaterThan(0);
    for (let i = 0; i < 6; i++) w.flushRaf();
    // 冲刷完：transform 清空、过渡挂上又收干净、已合并计数滚到 2、在做滚到 1（1346 还在跑）。 / Drained: the
    // transform cleared, the transition hung and tidied away, the merged counter rolled to 2 and running to 1
    // (1346 still runs).
    expect(liB.style.transform).toBe("");
    expect(sb.doc.getElementById("bd-n-merged").textContent).toBe("2");
    expect(sb.doc.getElementById("bd-n-running").textContent).toBe("1");
    expect(w.rafQ).toHaveLength(0);
    // 兜底计时器收尾：假 DOM 不会来 animationend，滑动卡的「延迟 400ms + 光 1.2s + 200ms」= 1800ms 计时器
    // 摘掉绿光与延迟 class。 / The fallback timer finishes: a fake DOM never fires animationend, so the
    // sliding card's 400ms delay + 1.2s glow + 200ms = 1800ms timer strips the glow and delay classes.
    expect(liB.className).toBe("board-just-merged board-fx-delay");
    w.runClock();
    expect(liB.className).toBe("");
    expect(w.clock).toHaveLength(0);
    // reduced-motion：两帧都直落终值——无内联 transform、无状态 class、计数直接是 2，rAF 一个不排。
    // / reduced-motion: both frames land directly — no inline transform, no state class, the counter is 2
    // right away, and not one rAF is queued.
    const wr = boardWorld();
    const sr = boardSandbox(wr, "route-board", true);
    feed(sr, a);
    feed(sr, b);
    const liR = byIssue(sr.doc.getElementById("bd-list-merged"), "258") as InstanceType<typeof MotionEl>;
    expect(liR).toBeDefined();
    expect(liR.className).toBe("");
    expect("transform" in liR.style).toBe(false);
    expect("opacity" in liR.style).toBe(false);
    expect(sr.doc.getElementById("bd-n-merged").textContent).toBe("2");
    expect(wr.rafQ).toHaveLength(0);
    todo.close();
  });

  // —— 看板卡住场景 e2e（#1347 浏览器验收）：演示进程里没有办法让一张卡进卡住列（卡住列来自假 forge 的内存
  // 标签），moveDemoToStuck 给在跑 258 补 stuck 标签并刷新待办（演示启动器收 SIGUSR2 时调它）；第二帧 258 进
  // 卡住列、卡住计数 2 → 3，renderBoard 给它挂 board-just-stuck（滑动卡带 board-fx-delay），兜底计时器摘掉；
  // reduced-motion 不挂 class、计数直落终值。 / —— The board stuck scenario e2e (#1347's browser check): the
  // demo process had no way to move a card into the stuck column (it comes from the fake forge's in-memory
  // labels), so moveDemoToStuck gives the running 258 the stuck label and refreshes the to-do panel (the demo
  // launcher calls it on SIGUSR2); in the second frame 258 enters stuck with the stuck count going 2 → 3,
  // renderBoard hangs board-just-stuck on it (a sliding card also gets board-fx-delay), and the fallback timer
  // strips it; reduced-motion hangs no class and the counter lands directly.
  it("看板卡住场景 e2e（#1347）：moveDemoToStuck 让 258 进卡住列——挂 board-just-stuck、计时器收尾、计数 2 → 3；reduced-motion 直落终值", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { forge, todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const a = await firstFrame(c, cookie);
    moveDemoToStuck(forge, todo);
    const b = await firstFrame(c, cookie);
    expect(a.board!.columns.running.map((x) => x.issue)).toContain("258");
    expect(a.board!.counts.stuck).toBe(2);
    expect(b.board!.columns.stuck.map((x) => x.issue)).toContain("258");
    expect(b.board!.columns.running.map((x) => x.issue)).not.toContain("258");
    // 在做 2 → 1：#1376 起演示还带着在跑的 1346，两帧都在在做列。 / Running 2 → 1: since #1376 the demo also
    // carries the running 1346, in the running column across both frames.
    expect(a.board!.counts.running).toBe(2);
    expect(b.board!.counts).toMatchObject({ running: 1, stuck: 3 });
    const feed = (sb: ReturnType<typeof boardSandbox>, snap: Snap): void => {
      const board = snap.board!;
      sb.draw(board.columns as unknown as Record<string, unknown[]>, board.counts as unknown as Record<string, number>);
    };
    const byIssue = (ul: { kids: { attrs: Record<string, string> }[] }, issue: string): unknown =>
      ul.kids.find((e) => e.attrs["data-issue"] === issue);
    const w = boardWorld();
    const sb = boardSandbox(w, "route-board", false);
    feed(sb, a);
    feed(sb, b);
    const li = byIssue(sb.doc.getElementById("bd-list-stuck"), "258") as InstanceType<typeof MotionEl>;
    expect(li).toBeDefined();
    expect(li.className).toBe("board-just-stuck board-fx-delay");
    for (let i = 0; i < 6; i++) w.flushRaf();
    expect(sb.doc.getElementById("bd-n-stuck").textContent).toBe("3");
    w.runClock();
    expect(li.className).toBe("");
    const wr = boardWorld();
    const sr = boardSandbox(wr, "route-board", true);
    feed(sr, a);
    feed(sr, b);
    const liR = byIssue(sr.doc.getElementById("bd-list-stuck"), "258") as InstanceType<typeof MotionEl>;
    expect(liR.className).toBe("");
    expect("transform" in liR.style).toBe(false);
    expect(sr.doc.getElementById("bd-n-stuck").textContent).toBe("3");
    expect(wr.rafQ).toHaveLength(0);
    todo.close();
  });

  // —— 抽干两阶段（#1372）：merges.jsonl 的原文拆成 one / none——窗内（最近 24 小时，含恰好 24 小时）最新的一条
  // 留下、其余窗内记录整行拿掉 / 连它也拿掉；窗外记录、坏 JSON 行与类型不对的行逐字保留，读侧 readMerges 照常跳过
  // 坏行。 —— The drain's two phases (#1372): the merges.jsonl text splits into one / none — the newest in-window
  // (last 24 hours, exactly 24 included) record stays while the other in-window lines go / it goes too;
  // out-of-window records, the broken-JSON line and the wrong-typed line stay byte for byte, and the reader
  // readMerges still skips the broken ones.
  it("抽干两阶段（#1372）：merges.jsonl 拆成「窗内只留最新一条」与「窗内清空」——窗外记录、坏行逐字保留，恰好 24 小时算窗内、未来时刻也算窗内", () => {
    const root = tempDir();
    const now = Math.floor(Date.now() / 1000) * 1000;
    writeTrendFiles(root, now);
    const text = readFileSync(join(root, MERGES_FILE), "utf8");
    const lines = text.split("\n");
    const row = (issue: string, pr: string): string => {
      const hit = lines.find((l) => l.startsWith(`{"issue":"${issue}","pr":"${pr}"`));
      expect(hit, issue + "/" + pr).toBeDefined();
      return hit!;
    };
    // 夹具里合法记录 6 条，其中窗内两条：恰好 24 小时的 903 与 2 小时前的 902 跟进 PR，最新的是后者。 / The
    // fixture holds 6 valid records, two of them in-window: 903 at exactly 24 hours and 902's follow-up PR 2 hours
    // back — the latter is the newest.
    const valid = lines.filter((l) => /^\{"issue":"\d+","pr":"\d+","at":"[^"]*"\}$/.test(l));
    expect(valid).toHaveLength(6);
    expect(valid.map((l) => JSON.parse(l).at)).toEqual([72, 48, 24, 240, 216, 2].map((h) => new Date(now - h * 3_600_000).toISOString()));
    const p = demoMergedPhases(text, now);
    expect(p.one.split("\n")).toEqual(lines.filter((l) => l !== row("903", "1103")));
    expect(p.none.split("\n")).toEqual(lines.filter((l) => l !== row("903", "1103") && l !== row("902", "1202")));
    // 坏 JSON 行（带原始换行，拆开后落在 902/1202 之后那一行）与类型不对的行在两阶段里都逐字保留。 / The
    // broken-JSON line (it carries a raw newline, so it lands on the line after 902/1202 once split) and the
    // wrong-typed line survive byte for byte in both phases.
    const broken = lines.find((l) => l.includes("坏行 / broken line"))!;
    const wrongTyped = lines.find((l) => l.startsWith('{"issue":901,'))!;
    expect(broken).toBeDefined();
    expect(wrongTyped).toBeDefined();
    for (const phase of [p.one, p.none]) {
      expect(phase.split("\n")).toContain(broken);
      expect(phase.split("\n")).toContain(wrongTyped);
    }
    // 原文末尾的换行照旧。 / The trailing newline of the original stays.
    expect(p.one.endsWith("\n")).toBe(true);
    expect(p.none.endsWith("\n")).toBe(true);
    // 读侧：两阶段都只剩合法记录，坏行与类型不对的行（1 小时前的数字号 901）照样跳过。 / The reader's view:
    // both phases leave only valid records, the broken line and the wrong-typed one (the numeric 901 an hour back) skipped as ever.
    writeFileSync(join(root, MERGES_FILE), p.one);
    expect(readMerges(root).map((m) => [m.issue, m.pr])).toEqual([["901", "1101"], ["902", "1102"], ["904", "1104"], ["905", "1105"], ["902", "1202"]]);
    writeFileSync(join(root, MERGES_FILE), p.none);
    expect(readMerges(root).map((m) => [m.issue, m.pr])).toEqual([["901", "1101"], ["902", "1102"], ["904", "1104"], ["905", "1105"]]);
    // 晚 1 秒再量：恰好 24 小时的 903 出窗，one 与原文相同。 / A second later: 903 at exactly 24 hours falls out
    // of the window, and one equals the original.
    const later = demoMergedPhases(text, now + 1000);
    expect(later.one).toBe(text);
    expect(later.none.split("\n")).toEqual(lines.filter((l) => l !== row("902", "1202")));
    // 窗内一条都没有：两阶段相同，原文不动。 / No in-window record at all: both phases are the same and the
    // original is untouched.
    const old = `{"issue":"901","pr":"1101","at":"2000-01-01T00:00:00.000Z"}\n`;
    expect(demoMergedPhases(old, now)).toEqual({ one: old, none: old });
    expect(demoMergedPhases("", now)).toEqual({ one: "", none: "" });
    // 未来时刻（时钟偏差）与 boardFor 同口径算窗内，更新的那条留下。 / A future instant (clock skew) counts as
    // in-window just like boardFor, and the newer of the two stays.
    const iso = (ms: number): string => new Date(ms).toISOString();
    const skewed = `{"issue":"7","pr":"707","at":"${iso(now - 3_600_000)}"}\n{"issue":"8","pr":"808","at":"${iso(now + 3_600_000)}"}\n`;
    expect(demoMergedPhases(skewed, now)).toEqual({ one: `{"issue":"8","pr":"808","at":"${iso(now + 3_600_000)}"}\n`, none: "" });
  });

  // —— 抽干场景 e2e（#1372）：startDemoMergedDrain 把 merges.jsonl 在「窗内 1 条 / 0 条」之间来回切（演示启动器的
  // --merged-drain 用它，e2e 给短周期）。快照面：已合并列 1 张、今日合并 1 → 0 张、0 → 1 张；两帧真实快照喂页面
  // 的 renderBoard：淡出期间列的 min-height 是离场前的列高、卡还在、空态藏着，收尾后清空、空态出现；reduced-motion
  // 不设 min-height、空态立即出现；停表后文件写回原文。 —— The drain scenario e2e (#1372): startDemoMergedDrain flips
  // merges.jsonl between "one in-window record" and "none" (the demo launcher's --merged-drain uses it, the e2e passes a
  // short period). Snapshots: the merged column goes 1 card, merged today 1 → 0 cards, 0 → 1; the two real snapshots
  // feed the page's renderBoard: through the fade the column's min-height is its pre-leave height with the card still
  // there and the empty state hidden, then it clears and the empty state shows; reduced-motion sets no min-height and
  // shows the empty state at once; stopping restores the original file.
  it("抽干场景 e2e（#1372）：已合并列 1 张、今日合并 1 → 0 张、0 → 1 张；两帧真实快照喂 renderBoard——淡出期间列保高、空态等节点移除后才出现", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const mergesFile = join(root, MERGES_FILE);
    const original = readFileSync(mergesFile, "utf8");
    const a = (await firstFrame(c, cookie)).board!;
    const stop = startDemoMergedDrain(root, 300);
    try {
      // 轮询到抽干的那一帧，再轮询到卡回来的那一帧。 / Poll to the drained frame, then to the frame where the card returns.
      const waitBoard = async (pred: (b: Board) => boolean): Promise<Board> => {
        const dead = Date.now() + 15_000;
        for (;;) {
          const b = (await firstFrame(c, cookie)).board;
          if (b && pred(b)) return b;
          if (Date.now() > dead) throw new Error("轮询超时 / poll timed out");
          await new Promise((r) => setTimeout(r, 50));
        }
      };
      const drained = await waitBoard((b) => b.columns.merged.length === 0);
      const back = await waitBoard((b) => b.columns.merged.length === 1);
      expect(a.columns.merged.map((x) => x.issue)).toEqual(["902"]);
      expect(a.counts.mergedToday).toBe(1);
      expect(drained.columns.merged).toEqual([]);
      expect(drained.counts.mergedToday).toBe(0);
      expect(back.columns.merged.map((x) => x.issue)).toEqual(["902"]);
      expect(back.counts.mergedToday).toBe(1);
      const feed = (sb: ReturnType<typeof boardSandbox>, b: Board): void => {
        sb.draw(b.columns as unknown as Record<string, unknown[]>, b.counts as unknown as Record<string, number>);
      };
      // 动效开：A 帧已合并列一张卡；抽干帧它离场——淡出期间 ul 的 min-height 是离场前的列高（假 DOM 里
      // 1 张卡 = 50px）、卡还在列里、空态藏着；rAF 后挂 board-leave，计时器收尾后清空、节点移除、空态出现。
      // / Motion on: frame A holds one card in merged; the drained frame makes it leave — through the fade the
      // ul's min-height is its pre-leave height (50px for one card in the fake DOM), the card is still in the
      // column and the empty state stays hidden; board-leave hangs after the rAF, and once the timer finishes the
      // min-height clears, the node drops and the empty state shows.
      const w = boardWorld();
      const sb = boardSandbox(w, "route-board", false);
      feed(sb, a);
      const ul = sb.doc.getElementById("bd-list-merged");
      const li = ul.kids[0]!;
      expect(li.attrs["data-issue"]).toBe("902");
      expect("minHeight" in ul.style).toBe(false);
      feed(sb, drained);
      expect(ul.style.minHeight).toBe("50px");
      expect(ul.kids).toEqual([li]);
      expect(li.style.position).toBe("absolute");
      expect(sb.doc.getElementById("bd-e-merged").hidden).toBe(true);
      w.flushRaf();
      expect(li.className).toContain("board-leave");
      expect(ul.style.minHeight).toBe("50px");
      w.runClock();
      expect(ul.style.minHeight).toBe("");
      expect(ul.kids).toHaveLength(0);
      expect(sb.doc.getElementById("bd-e-merged").hidden).toBe(false);
      expect(w.clock).toHaveLength(0);
      // reduced-motion：不设 min-height，节点立即移除，空态立即出现。 / reduced-motion: no min-height, the node
      // drops at once and the empty state shows immediately.
      const wr = boardWorld();
      const sr = boardSandbox(wr, "route-board", true);
      feed(sr, a);
      const ulr = sr.doc.getElementById("bd-list-merged");
      feed(sr, drained);
      expect("minHeight" in ulr.style).toBe(false);
      expect(ulr.kids).toHaveLength(0);
      expect(sr.doc.getElementById("bd-e-merged").hidden).toBe(false);
    } finally {
      stop();
      todo.close();
    }
    expect(readFileSync(mergesFile, "utf8")).toBe(original);
  });

  // —— 看板位置展开场景 e2e（#1343）：验收标准 1 的数据面——演示夹具给在跑 258 一份会话日志（latestIssueLog
  // 认的三种日志里 mtime 最新），快照的 running 行带 sessionLog（位置条展开控件的数据源）；展开拉的
  // /api/log/258?file=<sessionLog> 回夹具 6 行，客户端取尾 5 行画进展开卡，假秘密行显示 ***、原文不见
  // （服务端逐行脱敏）；GET /api/rules 回演示的五条规则。展开 / 收起的客户端画法（details、缓存、节流、
  // 迟到回包丢弃）没有真浏览器可点，由 console-server 的沙箱用例锁。 / —— The board slot expansion scenario
  // e2e (#1343): acceptance 1's data side — the demo fixture gives the running 258 a session log (the newest
  // mtime among the three kinds latestIssueLog knows), the snapshot's running row carries sessionLog (the slot
  // bar's expansion control's data source); the expansion fetches /api/log/258?file=<sessionLog>, which answers
  // the fixture's 6 lines — the client draws the tail 5 into the expansion card, the fake-secret line shown as
  // *** with the raw value gone (server-side per-line redaction); GET /api/rules answers the demo's five rule
  // entries. The expand / collapse client drawing (details, cache, throttle, late-response drop) has no real
  // browser to click and is locked by console-server's sandbox cases.
  it("看板位置展开场景 e2e（#1343）：在跑行带 sessionLog、/api/log 回尾行且假秘密脱敏成 ***、/api/rules 回演示规则条目", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    // 假秘密与演示 .env 同值：e2e 进程里 registerSecret 登记同一值（演示进程走 knownNotifySecrets 认得它）。
    // / The fake secret shares the demo .env's value: the e2e process registers it via registerSecret (the demo
    // process recognizes it through knownNotifySecrets).
    registerSecret(DEMO_WEBHOOK_URL);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel(), rules: () => Promise.resolve(demoRules) });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const r258 = snap.running.find((x) => x.issue === "258");
    expect(r258?.sessionLog).toMatch(/^sandcastle-issue-258-.+\.log$/);
    // 展开拉的就是快照给的这份日志：回包 6 行（接口窗口 200 行不裁），客户端取的尾 5 行里假秘密行是 ***。
    // / The expansion fetches exactly the log the snapshot named: the response carries 6 lines (the endpoint's
    // 200-line window leaves them whole), and the tail 5 the client takes hold the fake-secret line as ***.
    const log = await rawApi(c.port, `/api/log/258?file=${encodeURIComponent(r258!.sessionLog!)}`, { cookie });
    expect(log.status).toBe(200);
    const lines = (JSON.parse(log.body) as { lines: unknown[] }).lines;
    expect(lines).toHaveLength(6);
    const tail5 = lines.slice(-5) as string[];
    expect(tail5[0]).toBe("[07:55:02] 读取 src/console/page.ts 的看板段落");
    expect(tail5[1]).toContain("***");
    expect(tail5[1]).not.toContain(DEMO_WEBHOOK_URL);
    expect(tail5[2]).toBe("[07:55:04] 位置条改成 details，展开拉 /api/log");
    expect(tail5[3]).toBe("[07:55:05] 回包按行脱敏，取最后 5 行");
    expect(tail5[4]).toBe("[07:55:06] 收起时序号 +1，迟到回包丢弃");
    // 整串回包再兜一遍：原文不出现在任何字节里。 / One backstop over the whole response body: the raw value
    // never appears in any byte of it.
    expect(log.body).not.toContain(DEMO_WEBHOOK_URL);
    // 规则卡数据（#1342 接的 GET /api/rules）回演示的五条：kind 依次齐。 / The rules card's data (GET /api/rules
    // wired by #1342) answers the demo's five entries: the kinds all present in order.
    const rules = await rawApi(c.port, "/api/rules", { cookie });
    expect(rules.status).toBe(200);
    expect((JSON.parse(rules.body) as { kind: string }[]).map((x) => x.kind)).toEqual(["protected", "humanMerge", "browser", "parallel", "onePr"]);
    todo.close();
  });

  // —— 看板卡片修正场景 e2e（#1336，#1348 / #1349 / #1350 收尾）：页面侧的画法（详情在卡内、原因单语、缺
  // 标题回退、meta 省略空段、标签截断）已由 console-server / console-e2e 的结构与样式断言锁住，这条锁演示
  // 夹具的数据面正好撑起整个场景——902 只出现在 merges.jsonl（跟进 PR 1202，待办 / 队列 / 依赖图都没有
  // 它）、1009 是没带标题的 scheduled 队列行，两张卡的标题都是空串（页面画卡时落「（标题未取到）」回退）；
  // 1001 的留 PR 事件带结构化原因码 autoMergeOff（#1349，页面按界面语言只显示一种原因）；1101 / 1102 的
  // 类型标签从依赖图同号议题原样拷贝（页面 max-width:100% + 省略号 + title 截断长标签）。
  // —— The board card fix scenario e2e (#1336, closed out by #1348 / #1349 / #1350): the page side's drawing
  // (details inside the card, single-language reasons, the missing-title fallback, meta dropping empty segments,
  // tag truncation) is locked by console-server / console-e2e structure and style assertions; this one locks the
  // demo fixture's data side carrying the whole scenario — 902 appears only in merges.jsonl (the follow-up PR
  // 1202; nowhere in the to-do, queue or deps) and 1009 is a scheduled queue row without a title, both cards
  // carrying an empty title (the page falls back to "(title unavailable)" when drawing); 1001's left-PR event
  // carries the structured reason code autoMergeOff (#1349, the page shows only one reason per the interface
  // language); 1101 / 1102's type labels copy verbatim from the same-numbered deps issues (the page truncates
  // long ones with max-width:100% + ellipsis + title).
  it("看板卡片修正场景 e2e（#1336）：902 与 1009 标题为空、1001 留 PR 带原因码 autoMergeOff、1101 与 1102 类型标签来自依赖图", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const board = snap.board!;
    // 缺标题的两类来源：已合并卡只在 merges 里、队列行没带标题——数据面 title 都是空串（页面画卡时才落
    // 回退文案）。 / The two title-less sources: a merged card living only in merges and a queue row carrying
    // none — both carry an empty title on the data side (the page falls back only when drawing).
    const m902 = board.columns.merged.find((x) => x.issue === "902");
    expect(m902?.pr).toBe("1202");
    expect(m902?.title).toBe("");
    expect(board.columns.todo.find((x) => x.issue === "1009")?.title).toBe("");
    // 原因码（#1349）与依赖图拷贝的类型标签照快照口径进卡。 / The reason code (#1349) and the deps-copied
    // type labels ride into the cards per the snapshot's own terms.
    expect(board.columns.review.find((x) => x.issue === PR_OPEN_ISSUE)?.leftCode).toBe("autoMergeOff");
    expect(board.columns.todo.find((x) => x.issue === "1101")?.labels).toEqual(["enhancement", "console", "viz"]);
    expect(board.columns.todo.find((x) => x.issue === "1102")?.labels).toEqual(["enhancement"]);
    todo.close();
  });

  // —— 看板页（#1303）：演示服务端出的页面带看板路由区块与八项导航（区块只读、没有按钮），页面级留给浏览器验收。
  // —— The board page (#1303): the demo server's page carries the board route section and the eight-item nav (the
  // section is read-only, no buttons); page-level checking stays with the browser check.
  it("演示页面带看板区块（#1303）：导航八项、五列容器、区块里没有按钮", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel() });
    const cookie = await cookieFor(c);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<a href="#/board" data-route="board">');
    expect(page.body).toContain('<section data-route="board" id="route-board" hidden>');
    const board = page.body.slice(page.body.indexOf('<section data-route="board" id="route-board" hidden>'), page.body.indexOf('<section data-route="trends" id="route-trends" hidden>'));
    expect(board.length).toBeGreaterThan(0);
    expect(board).not.toContain("<button");
    todo.close();
  });

  // —— 工厂页（#1322）：演示登记 3 个项目（A = 演示 root、B 只有合并与回滚、C 的 run.lock 坏）→ /api/factory
  // 出 3 张卡：损坏卡只影响自己（数字全 0、不进合计）、合计只含 A+B；A 不登记（#1409 夹具）→ 它是「当前项目 ·
  // 未登记」卡：带 unregistered:true、路径取真实路径、排最前，B、C 没有这个键。登记为空 → empty:true，页面带
  // 空登记说明 span（标一句、正文一段）。待审 / 卡住两个数出自工厂快照（#1380 夹具：A 新鲜、B 过期），卡住票
  // 列表、数据时间与合计的「不全」锁在下一个用例。页面级（溢出、重叠）留给浏览器验收。
  // —— The factory page (#1322): the demo registry holds 3 projects (A = the demo root, B merges-and-reverts
  // only, C with a broken run.lock) → /api/factory answers 3 cards: the broken card touches only itself (all
  // zeros, out of the totals), the totals carry A+B only; A is left unregistered (the #1409 fixture) → it is the
  // "current project · not registered" card: unregistered:true, real path, first in line, while B and C carry no
  // such key. An empty registry → empty:true and the page carries the empty-registry note spans (a one-line
  // title and a body paragraph). The in-review / stuck numbers come from the factory snapshot (the #1380
  // fixture: A fresh, B stale); the stuck list, the data time and the totals' "incomplete" are locked by the next
  // case. Page-level checks (overflow, overlap) stay with the browser check.
  it("演示页面带工厂区块（#1322、#1409）：三张项目卡、A 是未登记的当前项目卡（unregistered:true、真实路径、排最前）、损坏卡只影响自己、合计只含 A+B、空登记出说明文字", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const registry = seedFactoryDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel(), projectsFile: registry });
    const cookie = await cookieFor(c);
    // 页面：导航带工厂项与路由区块，区块只读。 / The page: the nav carries the factory entry and the route
    // section, which is read-only.
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<a href="#/factory" data-route="factory">');
    expect(page.body).toContain('<section data-route="factory" id="route-factory" hidden>');
    const section = page.body.slice(page.body.indexOf('<section data-route="factory" id="route-factory" hidden>'), page.body.indexOf('<section data-route="infra" id="route-infra" hidden>'));
    expect(section.length).toBeGreaterThan(0);
    expect(section).not.toContain("<button");
    // /api/factory：三张卡。 / /api/factory: three cards.
    const r = await rawApi(c.port, "/api/factory", { cookie });
    expect(r.status).toBe(200);
    const f = JSON.parse(r.body) as { empty: boolean; totals: { running: number; mergedToday: number; revertRate: number | null }; projects: { name: string; path: string; error?: string; controller: string; counts: { running: number; mergedToday: number; review: number | null; stuck: number | null }; revertRate: number | null; consoleUrl?: string; unregistered?: true }[] };
    expect(f.empty).toBe(false);
    expect(f.projects).toHaveLength(3);
    const byName = (name: string): (typeof f.projects)[number] => {
      const card = f.projects.find((p) => p.name === name);
      expect(card, name).toBeDefined();
      return card!;
    };
    // A（演示 root，不在登记表里 → 名字是目录名）：在跑 3（258、1001 与 #1376 加的 1346）、在线、有合并与回滚率。
    // / A (the demo root, absent from the registry → its name is the directory name): 3 running (258, 1001 and
    // #1376's 1346), online, with merges and a revert rate.
    const a = f.projects.find((p) => p.path === canonical(root));
    expect(a).toBeDefined();
    // A 没登记（#1409）：卡的路径是真实路径（canonical，#1397 的口径）、带 unregistered:true、排最前；登记了的
    // B、C 没有这个键。 / A is unregistered (#1409): its card is found by the real path (canonical, #1397's rule),
    // carries unregistered:true and sits first in line; the registered B and C carry no such key.
    expect(a!.unregistered).toBe(true);
    expect(f.projects[0]).toBe(a);
    expect(f.projects.map((p) => p.name)).toEqual([a!.name, "demo-b", "demo-c"]);
    expect(a!.name.startsWith("sandpipe-console-demo-")).toBe(true);
    expect(a!.error).toBeUndefined();
    expect(a!.controller).toBe("online");
    expect(a!.counts.running).toBe(3);
    expect(a!.counts.mergedToday).toBeGreaterThanOrEqual(1);
    // A 的工厂快照新鲜（#1380 夹具）：待审 / 卡住两个数照快照出，不是 null。 / A's factory snapshot is fresh (the
    // #1380 fixture): the in-review / stuck numbers follow the snapshot, never null.
    expect(a!.counts.review).toBe(DEMO_FORGE_REVIEW);
    expect(a!.counts.stuck).toBe(DEMO_STUCK_CARDS.length);
    // A 的 30 天回滚率：1101（60h 前）与 1105（200h 前）都在 30 天窗内，2/6。 / A's 30-day revert rate: 1101
    // (60h back) and 1105 (200h back) both sit inside the 30-day window, 2/6.
    expect(a!.revertRate).toBeCloseTo(2 / 6, 9);
    // A 的控制台就是这个演示进程（#1381）：运行记录有效、pid 活着 → 卡带 consoleUrl——工厂页的「在跑」样例
    // （#1382 夹具）；地址里没有 token，登录仍要用那个控制台终端里打印的链接，整个响应里也没有 token 字样。
    // / A's console is this demo process itself (#1381): the run record is valid with a live pid, so the card
    // carries consoleUrl — the factory page's "running" sample (the #1382 fixture); the address holds no token
    // (signing in still takes the link printed in that console's terminal) and neither does the whole response.
    expect(a!.consoleUrl).toBe(`http://127.0.0.1:${c.port}/`);
    // B：只有合并与回滚 → 今日合并 1、回滚率 0.5、无租约未在跑；快照过期（#1380 夹具）→ 待审 / 卡住是 null，
    // 不是 0。 / B: merges and a revert only → merged today 1, revert rate 0.5, no lease so not running; its
    // snapshot is stale (the #1380 fixture) → in-review / stuck read null, never 0.
    const b = byName("demo-b");
    expect(b.error).toBeUndefined();
    expect(b.counts).toEqual({ running: 0, mergedToday: 1, review: null, stuck: null });
    expect(b.revertRate).toBe(0.5);
    expect(b.controller).toBe("offline");
    // B 的「记录过期」样例（#1382 夹具）：运行记录文件还在、端口 4567，但 pid 已经退出 → 数据层不给 consoleUrl
    // 键。文件存在证明这是「过期」而不是「没写」——工厂页据此只画启动命令、不出「打开控制台」链接。
    // / B's "stale record" sample (the #1382 fixture): the run record file is still there naming port 4567, but
    // its pid has exited → the data layer hands over no consoleUrl key. The file's presence proves this is
    // "stale" rather than "never written" — the factory page draws only the launch command, no "open console" link.
    const bRecordPath = consoleRecordPath(join(root, "factory-demo-b"));
    expect(existsSync(bRecordPath)).toBe(true);
    const bRecord = JSON.parse(readFileSync(bRecordPath, "utf8")) as { pid: number; port: number; startedAt: string };
    expect(bRecord.port).toBe(DEMO_STALE_CONSOLE_PORT);
    expect(Number.isSafeInteger(bRecord.pid)).toBe(true);
    expect(bRecord.pid).not.toBe(process.pid);
    expect("consoleUrl" in b).toBe(false);
    // B、C 在登记表里：没有 unregistered 键。 / B and C sit in the registry: no unregistered key.
    expect("unregistered" in b).toBe(false);
    // 整个响应里带 consoleUrl 的只有 A 一张卡。 / Across the whole response only A's card carries consoleUrl.
    expect(f.projects.filter((p) => "consoleUrl" in p).map((p) => p.name)).toEqual([a!.name]);
    expect(f.projects.find((p) => p.name === "demo-c" && "consoleUrl" in p)).toBeUndefined();
    // 这个控制台自己的登录 token 不出现在 /api/factory 的响应里。 / This console's own sign-in token appears
    // nowhere in the /api/factory response.
    expect(r.body).not.toContain(new URL(c.url).searchParams.get("token")!);
    // C：run.lock 坏 → broken 卡，数字全 0。 / C: broken run.lock → a broken card, all numbers zero.
    const broken = byName("demo-c");
    expect(broken.error).toBe("broken");
    expect("unregistered" in broken).toBe(false);
    expect(broken.counts).toEqual({ running: 0, mergedToday: 0, review: null, stuck: null });
    expect(broken.revertRate).toBeNull();
    // 合计只含 A+B：在做 3（A 的 3 + B 的 0）、回滚率 (2+1)/(6+2)=0.375，损坏的 C 不进来。
    // / The totals carry A+B only: running 3 (A's 3 plus B's 0), revert rate (2+1)/(6+2) = 0.375 — broken C
    // never enters.
    expect(f.totals.running).toBe(3);
    expect(f.totals.revertRate).toBeCloseTo(0.375, 9);
    todo.close();
  });

  // —— 工厂页卡住列表（#1380）：演示夹具给 A 写一份此刻的工厂快照（真实时钟；卡住 6 张，一张没有原因、一张标题带
  // 假秘密、一张长标题配长原因），给 B 写一份 45 分钟前的（过期）→ /api/factory：A 卡带待审 / 卡住两个数和前 5 张
  // （数据层截到 5、无原因那行不带 reason 键、假秘密遮成 ***），B 卡两个数与 stuckCards 都是 null 但带数据时间
  // forgeAt（过期不冒充 0，也不冒充没卡住），合计只含 A 且 forgeIncomplete: true，损坏卡 C 照旧只影响自己。页面
  // 怎么画（— 加数据时间、「卡住的票」列表、「不全」小标）锁在 console-server 的工厂页渲染用例。
  // —— The factory page's stuck list (#1380): the demo fixture writes project A a snapshot dated this moment (real
  // clock; 6 stuck tickets — one without a reason, one title carrying the fake secret, one long title with a long
  // reason) and project B one dated 45 minutes back (stale) → /api/factory: A's card carries its in-review / stuck
  // numbers and the first 5 tickets (capped at 5 by the data layer, the reasonless row leaving the reason key out,
  // the fake secret masked to ***), B's card has both numbers and stuckCards null yet carries the data instant
  // forgeAt (stale never poses as 0, nor as nothing stuck), the totals carry A only with forgeIncomplete: true, and
  // broken C still touches only itself. How the page draws (— plus the data time, the stuck list, the "incomplete"
  // tag) is locked by console-server's factory render case.
  it("演示页面工厂卡住票 e2e（#1380）：A 卡带待审 / 卡住数与前 5 张（无原因那行不带 reason、假秘密脱敏成 ***）、B 卡过期为 null 且带数据时间、合计只含 A 且标不全、损坏卡 C 照旧", async () => {
    const root = tempDir();
    const seededAt = Date.now();
    seedConsoleDemo(root);
    const registry = seedFactoryDemo(root);
    const seededBy = Date.now();
    // 假秘密与演示 .env 同值：e2e 进程里 registerSecret 登记同一值（照 #1343 的展开日志用例）。
    // / The fake secret shares the demo .env's value: the e2e process registers it via registerSecret (as the
    // #1343 log-expansion case does).
    registerSecret(DEMO_WEBHOOK_URL);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel(), projectsFile: registry });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/factory", { cookie });
    expect(r.status).toBe(200);
    type Stuck = { issue: number; title: string; reason?: string; phase?: string };
    type Card = { path: string; error?: string; counts: { running: number; mergedToday: number; review: number | null; stuck: number | null }; stuckCards: Stuck[] | null; forgeAt: string | null };
    const f = JSON.parse(r.body) as { totals: { review: number | null; stuck: number | null; forgeIncomplete: boolean }; projects: Card[] };
    expect(f.projects).toHaveLength(3);
    const byPath = (p: string): Card => {
      const card = f.projects.find((x) => x.path === p);
      expect(card, p).toBeDefined();
      return card!;
    };
    // A：快照是夹具落盘的那一刻（真实时钟，夹具调用前后各取一次 now 夹住它）；两个数照快照出。
    // / A: the snapshot dates to the instant the fixture wrote it (the real clock, bracketed by a now taken
    // either side of the fixture call); both numbers follow the snapshot.
    // A 没登记（#1409 夹具）→ 卡的路径是真实路径，要拿 canonical(root) 找。 / A is unregistered (the #1409
    // fixture) → its card rides the real path, so it is looked up by canonical(root).
    const a = byPath(canonical(root));
    expect(a.error).toBeUndefined();
    expect(a.counts.running).toBe(3);
    expect(a.counts.review).toBe(DEMO_FORGE_REVIEW);
    expect(a.counts.stuck).toBe(DEMO_STUCK_CARDS.length);
    expect(Date.parse(a.forgeAt!)).toBeGreaterThanOrEqual(seededAt);
    expect(Date.parse(a.forgeAt!)).toBeLessThanOrEqual(seededBy);
    // 列表只有前 5 张：夹具写 6 张（少了就验不出「截到 5」），议题号升序，字段照夹具原样透传，标题里的假秘密
    // 换成 ***。 / The list holds only the first 5: the fixture writes 6 (any fewer and "capped at 5" goes
    // unverified), issue numbers ascending, fields passed through as the fixture wrote them, the fake secret in a
    // title swapped for ***.
    expect(DEMO_STUCK_CARDS).toHaveLength(6);
    const masked = ({ issue, title, reason, phase }: BoardForgeCard): Stuck => ({ issue, title: title.split(DEMO_WEBHOOK_URL).join("***"), ...(reason === undefined ? {} : { reason }), ...(phase === undefined ? {} : { phase }) });
    expect(a.stuckCards).toEqual(DEMO_STUCK_CARDS.slice(0, 5).map(masked));
    expect(a.stuckCards!.map((x) => x.issue)).toEqual([1310, 1311, 1312, 1313, 1314]);
    // 两行点名：没有原因的那行不带 reason 键（页面画「原因未知」）；标题里的假秘密按 A 自己 .env 里的值遮成
    // ***，原文不出现在整包响应的任何字节里。 / Two rows by name: the reasonless row leaves the reason key
    // out (the page draws "reason unknown"); the fake secret in a title is masked to *** against A's own .env, and
    // the raw value appears in no byte of the whole response.
    expect(a.stuckCards![3]).toEqual({ issue: 1313, title: "依赖图拖拽节点后连线不跟随" });
    expect(a.stuckCards![2]!.title).toBe("沙箱健康检查探针超时，通知发到 *** 失败");
    expect(a.stuckCards![2]!.reason).toBe("门槛连挂 3 次：单测超时");
    expect(r.body).not.toContain(DEMO_WEBHOOK_URL);
    // B：快照过期 → 两个数与列表都是 null（不冒充 0、不冒充没卡住），数据时间照带，就是夹具落盘那一刻往前
    // 45 分钟。 / B: a stale snapshot → both numbers and the list read null (never posing as 0 or as nothing
    // stuck) while the data instant still rides, exactly 45 minutes before the instant the fixture wrote it.
    const b = byPath(join(root, "factory-demo-b"));
    expect(b.error).toBeUndefined();
    expect(b.counts).toEqual({ running: 0, mergedToday: 1, review: null, stuck: null });
    expect(b.stuckCards).toBeNull();
    expect(Date.parse(b.forgeAt!) + DEMO_FORGE_STALE_MS).toBeGreaterThanOrEqual(seededAt);
    expect(Date.parse(b.forgeAt!) + DEMO_FORGE_STALE_MS).toBeLessThanOrEqual(seededBy);
    // 合计只含 A（B 缺数据不进和）：待审 2、卡住 6，并标出不全。 / The totals carry A only (dataless B stays
    // out of the sum): in review 2, stuck 6, flagged incomplete.
    expect(f.totals.review).toBe(DEMO_FORGE_REVIEW);
    expect(f.totals.stuck).toBe(DEMO_STUCK_CARDS.length);
    expect(f.totals.forgeIncomplete).toBe(true);
    // 损坏的 C 只影响自己：错卡不读快照，三项都没有。 / Broken C touches only itself: an errored card never
    // reads the snapshot, so all three fields are absent.
    const broken = byPath(join(root, "factory-demo-c"));
    expect(broken.error).toBe("broken");
    expect(broken.counts).toEqual({ running: 0, mergedToday: 0, review: null, stuck: null });
    expect(broken.stuckCards).toBeNull();
    expect(broken.forgeAt).toBeNull();
    todo.close();
  });

  // —— 工厂页（#1322）空登记：登记文件是空数组 → /api/factory 回 empty:true，页面带空登记说明 span（中文页面；
  // #1409 起说明是「一句标题 + 一段正文」）。#1408 / #1409：给了 root，说明块之外还照出一张未登记的当前项目卡
  // （unregistered:true、真实路径），页面带「当前项目 · 未登记」标记与登记命令（带 {p} 占位）的 span，旧的
  // 「还没登记项目：运行 …」文案不再出现。
  // —— The factory page's (#1322) empty registry: an empty-array registry file → /api/factory answers empty:true
  // and the page carries the empty-registry note spans (the zh page; since #1409 the note is "one-line title plus a
  // body paragraph"). #1408 / #1409: with root given, an unregistered current-project card rides beside the note
  // (unregistered:true, real path), the page carries the "current project · not registered" marker and the
  // registration command span (a {p} placeholder inside), and the old "no project registered yet: run …" copy is gone.
  it("工厂页空登记（#1322、#1409）：/api/factory 回 empty:true 与未登记的当前项目卡、页面带说明文字与「当前项目 · 未登记」标记、登记命令 span", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2, deps: demoDepsPanel(), projectsFile: join(root, ".sandcastle", "empty-projects.json") });
    writeFileSync(join(root, ".sandcastle", "empty-projects.json"), "[]\n");
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/factory", { cookie });
    expect(r.status).toBe(200);
    const f = JSON.parse(r.body) as { empty: boolean; error?: string; projects: { path: string; unregistered?: true }[] };
    // 空表照旧 empty:true，另外带着那张未登记的当前项目卡（#1408）。 / An empty registry still answers
    // empty:true, plus the unregistered current-project card (#1408).
    expect(f.empty).toBe(true);
    expect(f.error).toBeUndefined();
    expect(f.projects).toHaveLength(1);
    expect(f.projects[0]!.path).toBe(canonical(root));
    expect(f.projects[0]!.unregistered).toBe(true);
    const page = await rawApi(c.port, "/", { cookie });
    // 说明块：标题一句、正文一段（三句连写，< > 照 escapeHtml 转成实体）。 / The note block: a one-line title
    // and a body paragraph (three sentences run together; < > escaped to entities by escapeHtml).
    expect(page.body).toContain('<span id="fc-empty-guide" hidden>工厂页汇总本机多个项目的进度</span>');
    expect(page.body).toContain('<span id="fc-empty-note" hidden>要加其他项目，运行 sandpipe projects add &lt;路径&gt;。只有一个项目不用登记，登记与否不影响流水线。登记信息只保存在本机。</span>');
    // 标记与登记命令：命令里的路径是 {p} 占位，页面画卡时才换成数据层给的真实路径。 / The marker and the
    // registration command: the command's path is a {p} placeholder, swapped for the data layer's real path when
    // the page draws a card.
    expect(page.body).toContain('<span id="fc-unreg" hidden>当前项目 · 未登记</span>');
    expect(page.body).toContain('<span id="fc-reg-cmd" hidden>sandpipe projects add {p}</span>');
    // 旧的引导文案不再出现。 / The old guide copy no longer appears.
    expect(page.body).not.toContain("还没登记项目：运行 sandpipe projects add");
    todo.close();
  });

  // —— #1216：演示 #258 的门槛段在跑、耗时不许再显示「0 秒」——夹具的门槛日志名时刻往前挪几分钟，
  // 在跑段终点取当前时刻，起止差是分钟级，与横条长度一致。
  // —— #1216: the demo's #258 gate segment runs and its duration no longer reads "0 秒" — the fixture's gate
  // log-name moment moves back a few minutes, the running segment's end takes the current moment, and the span
  // is minutes long, matching the bar length.
  it("演示 #258 的门槛在跑段：状态 running、起止差超过 60 秒（#1216）", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/timeline/258", { cookie });
    expect(r.status).toBe(200);
    const gate = (JSON.parse(r.body) as { lanes: { lane: string; segments: { start?: number; end: number; status: string }[] }[] }).lanes.find((l) => l.lane === "gate");
    expect(gate?.segments).toHaveLength(1);
    const seg = gate?.segments[0];
    expect(seg?.status).toBe("running");
    expect((seg?.end ?? 0) - (seg?.start ?? 0)).toBeGreaterThan(60_000);
    todo.close();
  });

  // —— #1230 浏览器验收：演示要有一张「等 CI」卡——等审议题 1001（PR #1042）的交付停在 re-review、槽位状态
  // ci-waiting，运行环境页画灰字等 CI 格子、阶段走泳道名映射（「复审」/ Re-review），不占槽位（busy 只算占槽的
  // 258 与 #1376 加的 1346）。
  // —— #1230's browser check: the demo needs a "waiting for CI" card — the awaiting-review issue 1001's (PR #1042)
  // delivery sits at re-review with slot state ci-waiting, so the infra page draws a gray waiting-for-CI cell whose
  // phase rides the lane-name mapping ("复审" / Re-review), holding no slot (busy counts only the slot holders 258
  // and #1376's 1346).
  it("演示带一张等 CI 卡（#1230 浏览器验收）：1001 的交付 ci-waiting、阶段 re-review，不占槽位", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const row = snap.running.find((r) => r.issue === PR_OPEN_ISSUE);
    expect(row?.phase).toBe("re-review");
    expect(snap.infra?.ciWaiting).toEqual([row?.delivery]);
    // busy 只数占槽的交付：258 与 1346 各一个，等 CI 的 1001 不在里头。 / busy counts only the slot holders:
    // one each for 258 and 1346, the CI-waiting 1001 left out.
    expect(snap.infra?.busy).toBe(2);
    expect(snap.stale.map((r) => r.issue)).not.toContain(PR_OPEN_ISSUE);
    todo.close();
  });

  // —— #1230 评审：--gh-fail 档让待办 / 收件箱 / 依赖三处拉取失败的正文与「已等 —」在浏览器里看得到——待办与
  // 依赖快照各带一条 gh 报错（上一轮的条目照留，和真面板拉取失败时一样），收件箱头一条卡住行去掉 waitedMs。
  // —— #1230's review: the --gh-fail mode makes the to-do / inbox / deps failed-pull body and "waited —" visible
  // in the browser — the to-do and deps snapshots each carry a gh error (the previous round's items kept, as
  // the real panels do on a failed pull), and the inbox's first stuck row loses its waitedMs.
  it("--gh-fail 档（#1230 评审浏览器验收）：首帧待办与依赖各带 gh 报错、条目照留，头一条卡住行没有 waitedMs、其余照旧是有限数", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const failed = failDemoPulls({ todo, deps: demoDepsPanel() });
    const c = await started({ root, todo: failed.todo, manage, maxParallel: 2, deps: failed.deps });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.todo?.error).toBe(DEMO_TODO_ERROR);
    expect(snap.deps?.error).toBe(DEMO_DEPS_ERROR);
    expect(snap.todo?.fetchedAt).toEqual(expect.any(String));
    expect(snap.deps?.views[0]?.layout.nodes.length).toBeGreaterThan(0);
    const stuck = snap.todo?.items.filter((i) => i.kind === "stuck") ?? [];
    expect(stuck.length).toBeGreaterThan(1);
    expect(stuck[0]).not.toHaveProperty("waitedMs");
    expect(stuck.slice(1).every((i) => Number.isFinite(i.waitedMs))).toBe(true);
    // 不带档的演示不受影响：原面板的状态没被改写。 / The demo without the mode is untouched: the original
    // panel's state isn't rewritten.
    expect(todo.state().error).toBeUndefined();
    expect(todo.state().items.filter((i) => i.kind === "stuck").every((i) => Number.isFinite(i.waitedMs))).toBe(true);
    todo.close();
  });

  // —— #1082：gatherFor 补 issueUrl，放行弹窗里的议题链接在演示里显示得出来——带 PR 的 prOpen 项带 https 的
  // url（弹窗只认 https，page.ts 的 openAllow）。
  // —— #1082: gatherFor carries issueUrl, so the allow dialog's issue link shows in the demo — the PR-carrying
  // prOpen item carries an https url (the dialog only takes https, page.ts's openAllow).
  it("待办 prOpen 项带议题链接（#1082）：等审议题那一项的 url 以 https:// 开头，放行弹窗的议题链接在演示里能显示", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const row = snap.todo?.items.find((i) => i.kind === "prOpen" && i.issue === PR_OPEN_ISSUE && i.pr?.id === PR_OPEN_PR);
    expect(row).toBeDefined();
    expect(row?.url).toMatch(/^https:\/\//);
    todo.close();
  });

  // —— #1304 验收标准 3：待办面板的 pr-open 行带评审摘要——reviewed 标记只认可信作者（agent / 宿主机）的评论，
  // 摘要清洗后截 300；演示里 1001 的评论由假 forge 补一条 agent 身份的标记评论。
  // —— Acceptance 3 on #1304: the to-do panel's pr-open row carries the review summary — the reviewed marker only
  // counts from a trusted author's (agent / host) comments, the summary cleaned and clipped at 300; in the demo
  // issue 1001's comments gain one agent-authored marker comment from the fake forge.
  it("pr-open 行带评审摘要（#1304 验收标准 3）：1001 的待办行 review.summary 是演示评审摘要", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const row = snap.todo?.items.find((i) => i.kind === "prOpen" && i.issue === PR_OPEN_ISSUE);
    expect(row?.review).toEqual({ summary: REVIEWED_SUMMARY });
    todo.close();
  });

  // —— #1088 浏览器验收：演示的 stuck 议题标题与卡住评论原因带 U+202E 和 BEL，浏览器里能直接验待办标题、
  // 做决定弹窗原因都被剥干净（剥掉后读起来与原先一样，文字顺序不变）。
  // —— Browser check on #1088: the demo's stuck issue title and stuck comment reason carry U+202E and BEL, so the
  // browser can check the to-do title and the decision popup's reason come out stripped (reading as before).
  it("演示数据带控制字符（#1088 浏览器验收）：stuck 标题与卡住原因含 U+202E 和 BEL，首帧待办标题与 GET /api/stuck 的原因都剥干净、文字顺序不变", async () => {
    expect(STUCK_TITLE).toContain("\u202e");
    expect(STUCK_TITLE).toContain("\u0007");
    expect(STUCK_BODY).toContain("\u202e");
    expect(STUCK_BODY).toContain("\u0007");
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.todo?.items.filter((i) => i.kind === "stuck").map((i) => i.title).sort()).toEqual(["要人拍板：接入方式选哪个", SANDBOX_TITLE].sort());
    const r = await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie });
    expect(r.status).toBe(200);
    const reason = (JSON.parse(r.body) as { reason: string }).reason;
    expect(reason).toContain("要人拍板：接入方式选哪个。");
    expect(reason).not.toMatch(/[\u202e\u0007]/);
    todo.close();
  });

  // \u2014\u2014 #1220 \u6d4f\u89c8\u5668\u9a8c\u6536\uff1a\u6f14\u793a\u5939\u5177\u5e26\u4e00\u4e2a\u6c99\u7bb1\u51fa\u9519\u7684\u5361\u4f4f\u8bae\u9898 1103\u2014\u2014\u6536\u4ef6\u7bb1\u5feb\u7167\u6807\u300c\u51fa\u9519\u505c\u4e0b\u300d\uff08mode error\u3001
  // \u77ed\u6807\u7b7e\u6c99\u7bb1\u51fa\u9519\u3001\u5361\u5728\u9636\u6bb5\u53d6\u672c\u6b21\u4ea4\u4ed8 stuck \u4e8b\u4ef6\u7684 phase=\u51c6\u5907\uff09\uff0cGET /api/stuck/1103 \u56de mode error\u3001\u65e0\u53ef\u9009\u95ee\u9898\u3001
  // \u6458\u5f55\u6765\u81ea\u505c\u8bc4\u8bba\u3001\u94fe\u63a5\u53d6\u8bae\u9898\u9875\uff1b953 \u7684\u505a\u51b3\u5b9a\u884c\u4e0d\u53d7\u5f71\u54cd\uff08\u8fd8\u662f mode decide\u3001\u9009\u9879 A/B\uff09\u3002
  // \u2014\u2014 Browser check on #1220: the demo fixture carries a sandbox-error stuck issue 1103 \u2014 the inbox snapshot
  // marks it error-stopped (mode error, short label sandbox error, stuck-at stage from this delivery's stuck
  // event's phase=prep), GET /api/stuck/1103 answers mode error with no question to pick, an excerpt from the
  // stop comment and the issue page link; 953's decide row is untouched (still mode decide, options A/B).
  it("\u6c99\u7bb1\u51fa\u9519\u5939\u5177\uff08#1220 \u9a8c\u6536\u6807\u51c6 3\uff09\uff1a1103 \u8fdb\u5361\u4f4f\u884c\u4e14\u5feb\u7167\u5e26 mode error \u7684\u6807\u8bb0\uff0c/api/stuck/1103 \u56de\u6458\u5f55\u539f\u56e0\u4e0e\u8bae\u9898\u9875\u94fe\u63a5\uff0c953 \u4ecd\u662f\u505a\u51b3\u5b9a\u884c", async () => {
    expect(SANDBOX_STOP).toContain("\u6c99\u7bb1\u51fa\u9519\uff1a");
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    const stuck = snap.todo?.items.filter((i) => i.kind === "stuck") ?? [];
    expect(stuck.map((i) => i.issue).sort()).toEqual([ISSUE, SANDBOX_ISSUE].sort());
    const err = stuck.find((i) => i.issue === SANDBOX_ISSUE);
    expect(err?.title).toBe(SANDBOX_TITLE);
    // #1304\uff1aerror \u884c\u53e6\u5e26 excerpt\u2014\u2014SANDBOX_STOP \u5265\u6389\u300cSandcastle \u505c\u4e0b\u4e86\uff1a\u300d\u524d\u7f00\u7684\u539f\u6587\u3002
    // #1304: an error row also carries excerpt \u2014 SANDBOX_STOP verbatim minus its "Sandcastle \u505c\u4e0b\u4e86\uff1a" prefix.
    expect(err?.stuck).toEqual({
      mode: "error",
      category: "\u6c99\u7bb1\u51fa\u9519",
      stage: "prep",
      excerpt: SANDBOX_STOP.slice("Sandcastle \u505c\u4e0b\u4e86\uff1a".length),
    });
    // #1224\uff1a\u4e24\u6761\u5361\u4f4f\u884c\u7684\u300c\u5df2\u7b49\u300d\u5728 25 \u5206\u949f\u4e0a\u4e0b\uff0824\u201326 \u5206\u7a97\uff09\u2014\u2014\u6f14\u793a\u7684\u7b49\u5f85\u8d77\u70b9\u53d6 makeForge \u7b97\u597d\u7684 updatedAt
    // \uff0825 \u5206\u949f\u524d\uff09\uff0c\u65e7\u7684\u6bcf\u6b21\u53d6\u5f53\u4e0b\u4f1a\u8ba9\u5b83\u53ea\u5269\u51e0\u6beb\u79d2\uff1b953 \u7684\u300c\u5361\u5728\u300d\u53d6\u672c\u6b21\u4ea4\u4ed8\uff08\u65e0 delivery \u7684 stuck \u4e8b\u4ef6\u7b97\u5728
    // \u5185\uff09\u6700\u8fd1\u4e00\u6761 stuck \u4e8b\u4ef6\u7684 implement\uff0c\u4e0d\u518d\u53d6\u6700\u65b0\u4e00\u6761\u4e8b\u4ef6\uff08\u65f6\u95f4\u7ebf\u5939\u5177\u8ffd\u52a0\u7684 8 \u5929\u524d gate \u4e8b\u4ef6\uff09\u3002
    // / #1224: both stuck rows' waited times sit around 25 minutes (a 24\u201326 minute window) \u2014 the demo's waiting
    // start is the updatedAt makeForge computed (25 minutes back), where the old per-call current moment left a
    // few milliseconds; 953's "stuck at" takes this delivery's latest stuck event's implement (a delivery-less
    // stuck event counts in), no longer the latest event (the timeline fixture's appended 8-days-ago gate event).
    expect(stuck.every((i) => i.waitedMs >= 24 * 60_000 && i.waitedMs <= 26 * 60_000)).toBe(true);
    const row953 = stuck.find((i) => i.issue === ISSUE);
    // #1304：decide 行另带 question——STUCK_BODY 去掉标记行、剥掉 U+202E / BEL 的问题原文（弹窗 reason 同源）。
    // #1304: a decide row also carries question — STUCK_BODY minus the marker line with U+202E / BEL stripped (the
    // same source as the popup's reason).
    expect(row953?.stuck).toEqual({
      mode: "decide",
      stage: "implement",
      question: "要人拍板：接入方式选哪个。\n\n## 选项\n- A：webhook 直连 —— 改动小（推荐）\n- B：先走队列 —— 保守",
    });
    const raw = await rawApi(c.port, `/api/stuck/${SANDBOX_ISSUE}`, { cookie });
    expect(raw.status).toBe(200);
    const mark = JSON.parse(raw.body) as { mode: string; category: string; options: { key: string }[]; decided: boolean; excerpt: string; url: string };
    expect(mark.mode).toBe("error");
    expect(mark.category).toBe("\u6c99\u7bb1\u51fa\u9519");
    expect(mark.options).toEqual([]);
    expect(mark.decided).toBe(false);
    expect(mark.excerpt).toContain("WorktreeError");
    expect(mark.url).toBe(`https://github.com/example/demo/issues/${SANDBOX_ISSUE}`);
    // 953 \u7684\u505a\u51b3\u5b9a\u884c\u539f\u6837\uff1amode decide\u3001\u5e26\u95ee\u9898\u4e0e\u9009\u9879 A/B\u3002 / 953's decide row as before: mode decide, with the
    // question and options A/B.
    const decide = JSON.parse((await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie })).body) as { mode: string; options: { key: string }[] };
    expect(decide.mode).toBe("decide");
    expect(decide.options.map((o) => o.key)).toEqual(["A", "B"]);
    todo.close();
  });

  // —— #1033 浏览器验收：演示夹具带趋势数据（合并、交付历史、失败事件、控制台动作、回滚记录，时间都相对启动
  // 时刻），浏览器里 GET /api/trends 能看到非空的五张卡、环比两个方向和五类失败原因。
  // —— #1033 browser check: the demo fixture carries trend data (merges, delivery history, failure events, console
  // actions, revert records — all timed relative to startup), so GET /api/trends in the browser shows non-empty
  // cards, both period-over-period directions and all five failure causes.
  it("趋势夹具（#1033 浏览器验收）：days=7 时五张卡非空且环比两个方向都有，五类失败原因各有数，同一交付重试只算一次", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/trends?days=7", { cookie });
    expect(r.status).toBe(200);
    type T = { cards: { key: string; value: number | null; prev: number | null; better: boolean | null }[]; daily: { merged: number; failures: number }[]; failures: Record<string, number>[] };
    const t = JSON.parse(r.body) as T;
    const card = (k: string) => t.cards.find((x) => x.key === k);
    // 902 的跟进 PR 二次合并（#1302）让当前窗合并到 4；分母按议题去重，首次过门槛率仍是 2/3。
    // / 902's follow-up PR merging again (#1302) brings the current window's merges to 4; the first-pass rate
    // stays 2/3 with its by-issue denominator.
    expect(card("merged")).toMatchObject({ value: 4, prev: 2, better: true });
    expect(card("cycle")).toMatchObject({ value: 5 * 3_600_000, prev: 11 * 3_600_000, better: true });
    // 901 的交付重试了两次、第一次挂过 gate：按交付去重只算一次不通过，2/3。 / 901's delivery retried twice with a gate failure on the first: deduped by delivery it fails once, 2/3.
    expect(card("firstPass")?.value).toBeCloseTo(2 / 3);
    expect(card("firstPass")).toMatchObject({ prev: 0.5, better: true });
    // 介入按议题去重后 2（953 的 stuck + decide 算一次、959 的 leftForHuman——merge 阶段非 policy 的合并失败
    // 留给人，#1185 后 land 阶段的留 PR 给人合并不算介入）对 1 仍是变差：better false（环比看好坏不看涨跌）。
    // / Interventions dedupe by issue to 2 (953's stuck + decide once, 959's leftForHuman — a merge failure left
    // to a human, non-policy; after #1185 the land-phase PR left for a human to merge doesn't count) against 1,
    // still worse: better false (good/bad, not up/down).
    expect(card("interventions")).toMatchObject({ value: 2, prev: 1, better: false });
    // 回滚率（#1320）：当前窗 4 条合并里 1101 被 revert（60h 前）→ 1/4；前窗 2 条（1104、1105）里 1105 被
    // revert（200h 前，晚于 216h 前的合并）→ 1/2，越低越好 → better true。夹具里那条 pr=99 的记录查无此合并，
    // 两边都不算。 / The revert rate (#1320): one of the current window's four merges (1101, reverted 60h back)
    // → 1/4; one of the previous window's two (1104, 1105 — 1105 reverted 200h back, after its 216h-back merge)
    // → 1/2, and lower is better → better true. The fixture's pr=99 record matches no merge and counts on neither
    // side.
    expect(card("revert")).toMatchObject({ value: 0.25, prev: 0.5, better: true });
    const sum = (k: string) => t.failures.reduce((n, w) => n + (w[k] ?? 0), 0);
    // 其他类两条：953 的 stuck 与 959 的合并失败留给人（#1156 评审口径：非 policy 的 rebase / merge 失败照计）。
    // / Two in other: 953's stuck and 959's merge failure left to a human (#1156 review: a non-policy rebase /
    // merge failure still counts).
    expect({ gate: sum("gate"), review: sum("review"), limit: sum("limit"), transient: sum("transient"), other: sum("other") }).toEqual({ gate: 1, review: 1, limit: 1, transient: 1, other: 2 });
    expect(t.daily.reduce((n, d) => n + d.merged, 0)).toBe(4);
    todo.close();
  });

  // —— #1033 浏览器验收（坏行跳过）：四份趋势输入各夹一行坏 JSON 和一行字段类型不对的行，交付历史夹一份坏文件；
  // 上一条用例的数字原样不变，说明坏行都被跳过、接口照常回 200。
  // —— #1033 browser check (broken lines skipped): each of the trend inputs carries one broken-JSON line and one
  // wrong-typed line, the delivery history one broken file; the previous case's numbers stay as they are, so every
  // broken line is skipped and the route still answers 200.
  it("趋势夹具坏行（#1033 浏览器验收）：merges / events / console-actions 各有坏 JSON 行与类型不对的行，交付历史有坏文件", () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const bad = (rel: string): string[] =>
      readFileSync(join(root, rel), "utf8").split("\n").filter((l) => {
        if (l.trim() === "") return false;
        try {
          JSON.parse(l);
          return false;
        } catch {
          return true;
        }
      });
    for (const f of [".sandcastle/logs/merges.jsonl", ".sandcastle/logs/events.jsonl", ".sandcastle/logs/console-actions.jsonl"]) expect(bad(f).length, f).toBeGreaterThan(0);
    expect(readFileSync(join(root, ".sandcastle/logs/merges.jsonl"), "utf8")).toContain('"issue":901');
    expect(readFileSync(join(root, ".sandcastle/logs/console-actions.jsonl"), "utf8")).toContain('"ok":"true"');
    expect(existsSync(join(root, ".sandcastle/logs/deliveries/901/broken.json"))).toBe(true);
  });

  it("--stale（验收标准 1）：过期租约的首帧 controller 为 offline，页面仍带离线横幅元素（HTML 里始终 hidden，亮不亮由脚本按快照决定）", async () => {
    const root = tempDir();
    seedConsoleDemo(root, { stale: true });
    const { todo, manage } = demoDeps(root);
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/id="banner-offline"[^>]*hidden/);
    const snap = await firstFrame(c, cookie);
    expect(snap.controller).toBe("offline");
    todo.close();
  });

  it("决定打到 stdout（验收标准 1）：页面上提交 choice=B 后，假 forge 的调用以 fake-forge 行打到 stdout——评论正文、依次摘 stuck / ready-for-human，从不 addLabel", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    // 弹窗的选项来自那条可信卡住评论：A、B。 / The popup's options come from the trusted stuck comment: A and B.
    const stuckRaw = await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie });
    expect(stuckRaw.status).toBe(200);
    expect((JSON.parse(stuckRaw.body) as { options: { key: string }[] }).options.map((o) => o.key)).toEqual(["A", "B"]);
    const nonce = await nonceOf(c, cookie);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, nonce, "choice=B");
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { ok: boolean }).ok).toBe(true);
    // stdout（这里接进 logs）恰有三行 fake-forge：评论 → 摘 stuck → 摘 ready-for-human，没有 addLabel。 /
    // stdout (captured into logs here) carries exactly three fake-forge lines: the comment → remove stuck → remove
    // ready-for-human, no addLabel.
    const forgeLines = logs.filter((l) => l.startsWith("fake-forge "));
    expect(forgeLines).toHaveLength(3);
    expect(forgeLines[0]).toBe(`fake-forge commentIssue ${ISSUE} 决定：B（经控制台）`);
    expect(forgeLines.slice(1)).toEqual([`fake-forge removeLabel ${ISSUE} ${DEFAULT_LABELS.stuck}`, `fake-forge removeLabel ${ISSUE} ${DEFAULT_LABELS.readyForHuman}`]);
    spy.mockRestore();
    todo.close();
  });

  it("放行弹窗可直接验收（#1059 浏览器验收 1）：演示依赖下 GET /api/allow-protected/<PR> 预览回 200 带议题与 Protected 路径，POST 放行回 200 且 ensureLabel → addLabel(议题) → commentPr(PR) 打到 stdout", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { todo, manage } = demoDeps(root);
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    const c = await started({ root, todo, manage, maxParallel: 2 });
    const cookie = await cookieFor(c);
    const preview = await rawApi(c.port, `/api/allow-protected/${PR_OPEN_PR}`, { cookie });
    expect(preview.body).not.toMatch(/is not a function/);
    expect(preview.status).toBe(200);
    const p = JSON.parse(preview.body) as { issue: string; paths: string[] };
    expect(p.issue).toBe(PR_OPEN_ISSUE);
    expect(p.paths.length).toBeGreaterThan(0);
    const nonce = await nonceOf(c, cookie);
    const r = await postForm(c, cookie, `/api/allow-protected/${PR_OPEN_PR}`, nonce, `pr=${PR_OPEN_PR}`);
    expect(r.body).not.toMatch(/is not a function/);
    expect(r.status).toBe(200);
    const forgeLines = logs.filter((l) => l.startsWith("fake-forge "));
    expect(forgeLines.map((l) => l.split(" ").slice(0, 3).join(" "))).toEqual([`fake-forge ensureLabel ${DEFAULT_LABELS.allowProtected}`, `fake-forge addLabel ${PR_OPEN_ISSUE}`, `fake-forge commentPr ${PR_OPEN_PR}`]);
    spy.mockRestore();
    todo.close();
  });

  it("CI 演示桩（#1125 浏览器验收）：--ci github 时 GET /api/infra/ci 回四种状态与超 10 分钟 warn、零值 startedAt 等待未知、无检查算 0、单条失败 unknown，非 sandcastle/ 与跨仓库 PR 不进列表；fake-ci 行打到 stdout，60 秒内再取不重调、refresh=1 重拉", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    let clock = Date.parse("2026-12-26T08:00:00Z");
    const c = await started({ root, now: () => clock, ci: demoCi("github", () => clock) });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/infra/ci", { cookie });
    expect(r.status).toBe(200);
    const ci = JSON.parse(r.body) as InfraCi;
    expect(ci.kind).toBe("github");
    if (ci.kind !== "github") throw new Error("not github");
    expect(ci.prs.map((p) => p.number)).toEqual([1042, 1043, 1044, 1045, 1048]);
    // 1042 带 +/− 行数（#1305）：demo pr list 给的 120 / 45 照实带出行。 / 1042 carries the +/- counts (#1305):
    // the demo pr list's 120 / 45 ride the row verbatim.
    expect(ci.prs[0]).toEqual({ number: 1042, branch: "sandcastle/issue-1001", queued: 1, running: 1, failed: 1, passed: 1, oldestQueuedSec: 720, warn: true, additions: 120, deletions: 45 });
    expect(ci.prs[1]).toEqual({ number: 1043, branch: "sandcastle/issue-1060", queued: 1, running: 0, failed: 0, passed: 1, oldestQueuedSec: null, warn: false });
    expect(ci.prs[2]).toEqual({ number: 1044, branch: "sandcastle/issue-953", queued: 0, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false });
    expect(ci.prs[3]).toMatchObject({ number: 1045, branch: "sandcastle/issue-1120", unknown: { reason: expect.stringContaining("#1045") } });
    // 只有运行中的检查（#1158）：queued 0、running 1，等待时长未知。 / Running-only checks (#1158): queued 0, running 1, wait unknown.
    expect(ci.prs[4]).toEqual({ number: 1048, branch: "sandcastle/issue-1062", queued: 0, running: 1, failed: 0, passed: 0, oldestQueuedSec: null, warn: false });
    const calls = (): string[] => logs.filter((l) => l.startsWith("fake-ci "));
    expect(calls()[0]).toBe("fake-ci gh pr list");
    expect(calls()).toHaveLength(6);
    // 缓存期内（59 秒）再取不重调；refresh=1 重拉一轮。 / Within the cache window (59 s) no re-call; refresh=1 re-pulls a round.
    clock += 59_000;
    expect((await rawApi(c.port, "/api/infra/ci", { cookie })).status).toBe(200);
    expect(calls()).toHaveLength(6);
    expect((await rawApi(c.port, "/api/infra/ci?refresh=1", { cookie })).status).toBe(200);
    expect(calls()).toHaveLength(12);
    spy.mockRestore();
  });

  it("CI 演示桩（#1125 浏览器验收）：--ci gitlab 回三台 Runner（类型 / 在线 / 暂停 / sandpipe 标签）与排队 job 数，不带 description、token；--ci off 回 off 且不调命令", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    const c = await started({ root, ci: demoCi("gitlab") });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/infra/ci", { cookie });
    expect(r.status).toBe(200);
    expect(r.body).not.toMatch(/description|token/);
    const ci = JSON.parse(r.body) as InfraCi;
    expect(ci).toMatchObject({
      kind: "gitlab",
      runners: { ok: true, runners: [
        { id: 11, type: "project", online: true, paused: false, sandpipe: true },
        { id: 12, type: "group", online: true, paused: true, sandpipe: false },
        { id: 13, type: "instance", online: false, paused: false, sandpipe: false },
      ] },
      pending: { ok: true, jobs: 3, atLeast: false },
    });
    const off = await started({ root, ci: demoCi("off") });
    const offCookie = await cookieFor(off);
    const before = logs.filter((l) => l.startsWith("fake-ci ")).length;
    const o = await rawApi(off.port, "/api/infra/ci", { cookie: offCookie });
    expect(JSON.parse(o.body)).toEqual({ kind: "off" });
    expect(logs.filter((l) => l.startsWith("fake-ci ")).length).toBe(before);
    spy.mockRestore();
  });

  it("CI 演示桩失败档（#1125 浏览器验收）：--ci github-badjson / github-badshape 的 PR 列表非 JSON、形状不对，整块 unknown 带原因；gitlab-bad 的 Runner 非 JSON、排队 job 不是数组，两半各自 unknown", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const get = async (ci: CiConfig): Promise<InfraCi> => {
      const c = await started({ root, ci });
      const r = await rawApi(c.port, "/api/infra/ci", { cookie: await cookieFor(c) });
      expect(r.status).toBe(200);
      return JSON.parse(r.body) as InfraCi;
    };
    expect(await get(demoCi("github-badjson"))).toEqual({ kind: "unknown", reason: "gh 的 PR 列表不是 JSON" });
    expect(await get(demoCi("github-badshape"))).toEqual({ kind: "unknown", reason: "PR 列表里有元素缺数字 number" });
    expect(await get(demoCi("gitlab-bad"))).toMatchObject({
      kind: "gitlab",
      runners: { ok: false, reason: expect.stringMatching(/JSON/) },
      pending: { ok: false, reason: "排队 job 的返回不是数组" },
    });
  });

  it("CI 演示桩翻页档（#1252 浏览器验收）：--ci gitlab-many 两次查询都翻两页读全 120 台、第二页那台在线且带 sandpipe；gitlab-page2-fail 第二页失败、gitlab-overpage 超 50 页都整半块 unknown，不回半份", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    const get = async (ci: CiConfig): Promise<InfraCi> => {
      const c = await started({ root, ci });
      const r = await rawApi(c.port, "/api/infra/ci", { cookie: await cookieFor(c) });
      expect(r.status).toBe(200);
      return JSON.parse(r.body) as InfraCi;
    };
    const many = await get(demoCi("gitlab-many"));
    if (many.kind !== "gitlab" || !many.runners.ok) throw new Error(`expected gitlab runners ok, got ${JSON.stringify(many)}`);
    expect(many.runners.runners).toHaveLength(120);
    expect(many.runners.runners.filter((r) => r.online)).toMatchObject([{ id: 1120, type: "project", online: true, paused: false, sandpipe: true }]);
    expect(many.runners.runners.filter((r) => r.sandpipe)).toHaveLength(101);
    expect(logs).toContain("fake-ci glab api projects/:id/runners?per_page=100&page=2");
    expect(logs).toContain("fake-ci glab api projects/:id/runners?tag_list=sandpipe&per_page=100&page=2");
    expect(await get(demoCi("gitlab-page2-fail"))).toMatchObject({
      kind: "gitlab",
      runners: { ok: false, reason: expect.stringMatching(/page 2 .*failed: HTTP 502/) },
      pending: { ok: true, jobs: 3 },
    });
    expect(await get(demoCi("gitlab-overpage"))).toMatchObject({
      kind: "gitlab",
      runners: { ok: false, reason: expect.stringMatching(/exceeds 50 pages/) },
      pending: { ok: true, jobs: 3 },
    });
  });

  it("CI 演示桩 --ci github-flaky（#1125 浏览器验收）：前两次 PR 列表查询失败回整块 unknown 且不进缓存（每次请求都重查），第三次恢复后回 github 并缓存 60 秒", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    const clock = Date.parse("2026-12-26T08:00:00Z");
    const c = await started({ root, now: () => clock, ci: demoCi("github-flaky", () => clock) });
    const cookie = await cookieFor(c);
    const get = async (): Promise<InfraCi> => JSON.parse((await rawApi(c.port, "/api/infra/ci", { cookie })).body) as InfraCi;
    const lists = (): number => logs.filter((l) => l === "fake-ci gh pr list").length;
    expect(await get()).toMatchObject({ kind: "unknown", reason: expect.stringContaining("HTTP 503") });
    expect(lists()).toBe(1);
    expect(await get()).toMatchObject({ kind: "unknown" });
    expect(lists()).toBe(2);
    expect((await get()).kind).toBe("github");
    expect(lists()).toBe(3);
    expect((await get()).kind).toBe("github");
    expect(lists()).toBe(3);
  });

  it("CI 演示桩 --ci github-exit8（#1125 浏览器验收）：走真 execRun + 临时目录里的假 gh 可执行文件——退出码 8 带 JSON 照常解析，退出码 1 即使 stdout 有 JSON 也只那条 unknown，退出码 0 但检查非 JSON / 不是数组的各自 unknown", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    });
    const pathBefore = process.env.PATH;
    const c = await started({ root, ci: demoCi("github-exit8") });
    const r = await rawApi(c.port, "/api/infra/ci", { cookie: await cookieFor(c) });
    expect(process.env.PATH).toBe(pathBefore);
    const ci = JSON.parse(r.body) as InfraCi;
    if (ci.kind !== "github") throw new Error(`not github: ${r.body}`);
    expect(ci.prs.map((p) => p.number)).toEqual([2001, 2002, 2003, 2004]);
    expect(ci.prs[0]).toMatchObject({ number: 2001, queued: 0, running: 1, failed: 0, passed: 1 });
    expect(ci.prs[1]).toMatchObject({ number: 2002, unknown: { reason: expect.stringContaining("exit 1") } });
    expect(ci.prs[2]).toMatchObject({ number: 2003, unknown: { reason: expect.stringContaining("不是 JSON") } });
    expect(ci.prs[3]).toMatchObject({ number: 2004, unknown: { reason: expect.stringContaining("不是数组") } });
    expect(logs.filter((l) => l.startsWith("fake-ci gh "))).toHaveLength(5);
  });

  it("spawn 真进程（验收标准 1）：node --import tsx test/console-demo.ts --port 0 --url-file <f> 起得来、url-file 写进实际端口的链接、GET 它 302，SIGTERM 干净退出", async () => {
    const dir = tempDir();
    const urlFile = join(dir, "console-url");
    const child = spawn(process.execPath, ["--import", TSX, DEMO, "--port", "0", "--url-file", urlFile], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const out: string[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c.toString()));
    child.stderr?.on("data", (c: Buffer) => out.push(c.toString()));
    // 等 url-file 出现再读：--port 0 时链接里是实际绑到的端口。 / Wait for the url file, then read it: with
    // --port 0 the link names the port actually bound.
    // writeFileSync 不是原子的：文件出现到内容写完之间有窗口，等到非空再读。 / writeFileSync isn't atomic: wait
    // until the file is non-empty, not merely present.
    await until(() => existsSync(urlFile) && readFileSync(urlFile, "utf8").trim() !== "");
    const url = readFileSync(urlFile, "utf8").trim();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=/);
    const port = Number(new URL(url).port);
    // GET 链接 → 302（token 换 HttpOnly cookie），Host 是 127.0.0.1:<port>。 / GET the link → 302 (the token swaps
    // for the HttpOnly cookie), the Host being 127.0.0.1:<port>.
    const auth = await fetch(`http://127.0.0.1:${port}/?token=${new URL(url).searchParams.get("token")!}`, { redirect: "manual" });
    expect(auth.status).toBe(302);
    // cookie 名带端口（#1381）。 / The cookie name carries the port (#1381).
    expect((auth.headers.get("set-cookie") ?? "").startsWith(`sandpipe_ui_${port}=`)).toBe(true);
    // 不带开关（#1419）：首帧 warnings 为空、队列的 258 行还在跑——警告横幅和「已结束」行只在带了 --warnings / --queue-ended
    // 时才出现。 / Without the switches (#1419): the first frame's warnings are empty and the queue's 258 row still
    // runs — the warning banner and the "ended" row only appear with --warnings / --queue-ended on.
    const bare = await firstFrame({ port }, (auth.headers.get("set-cookie") ?? "").split(";")[0]);
    expect(bare.warnings).toEqual([]);
    expect(bare.queue?.rows.find((r) => r.issue === "258")?.state).toBe("running");
    // 不带开关（#1428）：待办里没有待分诊行——收件箱「提醒」徽章的那行演示数据只在带了 --triage 时出现。 / Without
    // the switch (#1428): no needs-triage row among the to-dos — the demo row behind the inbox "reminder" badge
    // only appears with --triage on.
    expect(bare.todo?.items.filter((i) => i.kind === "needsTriage")).toEqual([]);
    // SIGTERM 后干净退出（退出码 0）：close() 连面板定时器一起清。 / A clean exit after SIGTERM (code 0): close()
    // clears the panel's timer too.
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    const code = await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`子进程没退出 / child did not exit: ${out.join("")}`)), 5000))]);
    expect(code).toBe(0);
    // 显式 30 秒：起真进程含 tsx 冷启动，整套测试并行跑、机器忙时默认 5 秒不够（#1152）。 / An explicit 30 s: spawning a real
    // process includes a tsx cold start, and the default 5 s isn't enough when the full suite runs in parallel on a busy machine (#1152).
  }, 30_000);

  // —— --merged-drain 真进程（#1372 浏览器验收的开关）：带开关起进程，启动行打出抽干提示；快照的已合并列在 1 张 /
  // 0 张之间来回切（周期参数给 300 毫秒，默认 8 秒留给浏览器验收看清楚）；SIGTERM 照旧干净退出。 —— The real
  // --merged-drain process (#1372's browser-check switch): started with the switch, the startup log names the drain
  // and the snapshot's merged column flips between 1 and 0 cards (the period argument is 300 ms here; the default
  // 8 s is there to be watched in the browser); SIGTERM still exits cleanly.
  it("spawn 真进程带 --merged-drain（#1372）：启动行打出抽干提示，快照的已合并列在 1 张 / 0 张之间来回切，SIGTERM 干净退出", async () => {
    const dir = tempDir();
    const urlFile = join(dir, "console-url");
    const child = spawn(process.execPath, ["--import", TSX, DEMO, "--port", "0", "--url-file", urlFile, "--merged-drain", "300"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const out: string[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c.toString()));
    child.stderr?.on("data", (c: Buffer) => out.push(c.toString()));
    await until(() => existsSync(urlFile) && readFileSync(urlFile, "utf8").trim() !== "");
    const url = readFileSync(urlFile, "utf8").trim();
    const port = Number(new URL(url).port);
    const cookie = await cookieFor({ port, url });
    // 轮询到两种列长都见过为止；每一帧今日合并都等于已合并列长。 / Poll until both column lengths have been
    // seen; on every frame merged today equals the merged column's length.
    const seen = new Set<number>();
    const dead = Date.now() + 15_000;
    while (seen.size < 2 && Date.now() < dead) {
      const b = (await firstFrame({ port }, cookie)).board;
      expect(b).toBeDefined();
      seen.add(b!.columns.merged.length);
      expect(b!.counts.mergedToday).toBe(b!.columns.merged.length);
      await new Promise((r) => setTimeout(r, 40));
    }
    expect([...seen].sort()).toEqual([0, 1]);
    expect(out.join("")).toContain("console-demo: --merged-drain 开着 / on");
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    const code = await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`子进程没退出 / child did not exit: ${out.join("")}`)), 5000))]);
    expect(code).toBe(0);
  }, 30_000);

  // —— #1419 浏览器验收的两个开关：--warnings 给 startConsole 传一句固定的假警告（总览页的警告横幅才有东西可画），
  // --queue-ended 把在跑的 258 挪成已结束（队列里多一行「已结束（快照未更新）」，用来看窄屏下队列表在容器里横向滚动）。
  // —— The two switches for #1419's browser check: --warnings hands startConsole one fixed fake warning (so the
  // overview's warning banner has a line to draw) and --queue-ended moves the running 258 to ended (the queue gains
  // an "ended (snapshot not updated)" row, there to watch the queue table scroll inside its wrapper on narrow screens).
  it("spawn 真进程带 --warnings --queue-ended（#1419）：首帧 warnings 是那一句假警告、队列 258 行 ended；SIGTERM 干净退出", async () => {
    const dir = tempDir();
    const urlFile = join(dir, "console-url");
    // 语言钉死中文：子进程的文案跟 SANDPIPE_LANG 走，不随宿主机的 locale 变。 / The language is pinned to Chinese:
    // the child's copy follows SANDPIPE_LANG, never the host's locale.
    const child = spawn(process.execPath, ["--import", TSX, DEMO, "--port", "0", "--url-file", urlFile, "--warnings", "--queue-ended"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SANDPIPE_LANG: "zh" } });
    children.push(child);
    const out: string[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c.toString()));
    child.stderr?.on("data", (c: Buffer) => out.push(c.toString()));
    await until(() => existsSync(urlFile) && readFileSync(urlFile, "utf8").trim() !== "");
    const url = readFileSync(urlFile, "utf8").trim();
    const port = Number(new URL(url).port);
    const cookie = await cookieFor({ port, url });
    const snap = await firstFrame({ port }, cookie);
    expect(snap.warnings).toEqual([DEMO_WARNING.zh]);
    // 队列快照里 258 还停在 running、交付记录已收尾：这一行画成 ended。 / The queue snapshot still lists 258 as
    // running while its delivery record has wrapped up: the row draws as ended.
    expect(snap.queue?.rows.find((r) => r.issue === "258")?.state).toBe("ended");
    // 页面骨架带着 #1419 改过的两处结构：警告修饰类的横幅、包在滚动容器里的队列表。 / The page skeleton carries
    // both structures #1419 changed: the banner with its warning modifier and the queue table in its scroll wrapper.
    const page = await rawApi(port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<div class="banner banner-warn" id="banner-warnings" role="status" hidden>');
    expect(page.body).toContain('<div class="table-scroll">\n<table id="queue">');
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    const code = await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`子进程没退出 / child did not exit: ${out.join("")}`)), 5000))]);
    expect(code).toBe(0);
  }, 30_000);

  // —— #1428 浏览器验收的开关：--triage 往假 forge 里加一张带 needs-triage 标签的议题，收件箱才有「提醒」级的行、
  // 徽章（.ib-badge-rem）才画得出来。不带开关时夹具不变（见上面不带开关的 spawn 用例）。—— The switch for #1428's
  // browser check: --triage adds one needs-triage ticket to the fake forge, so the inbox gets a reminder-level row
  // and its badge (.ib-badge-rem) gets drawn. Without the switch the fixture is unchanged (see the bare spawn
  // case above).
  it("spawn 真进程带 --triage（#1428）：首帧待办多一条待分诊行（带那张假议题的号和标题），卡住行不变；SIGTERM 干净退出", async () => {
    const dir = tempDir();
    const urlFile = join(dir, "console-url");
    const child = spawn(process.execPath, ["--import", TSX, DEMO, "--port", "0", "--url-file", urlFile, "--triage"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SANDPIPE_LANG: "zh" } });
    children.push(child);
    const out: string[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c.toString()));
    child.stderr?.on("data", (c: Buffer) => out.push(c.toString()));
    await until(() => existsSync(urlFile) && readFileSync(urlFile, "utf8").trim() !== "");
    const url = readFileSync(urlFile, "utf8").trim();
    const port = Number(new URL(url).port);
    const cookie = await cookieFor({ port, url });
    const snap = await firstFrame({ port }, cookie);
    // 提醒级那行：类别 needsTriage，议题号和标题都是开关加的那张假议题——标题不写死就落回卡住议题的标题。
    // / The reminder-level row: kind needsTriage, with the number and title of the fake ticket the switch added —
    // without its own title it would fall back to the stuck ticket's title.
    expect(snap.todo?.items.filter((i) => i.kind === "needsTriage")).toMatchObject([{ issue: TRIAGE_ISSUE, title: TRIAGE_TITLE }]);
    // 开关只加不减：卡住行照旧是 953 和 1103 两张。 / The switch only adds: the stuck rows are still 953 and 1103.
    expect(snap.todo?.items.filter((i) => i.kind === "stuck").map((i) => i.issue).sort()).toEqual([ISSUE, SANDBOX_ISSUE].sort());
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    child.kill("SIGTERM");
    const code = await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`子进程没退出 / child did not exit: ${out.join("")}`)), 5000))]);
    expect(code).toBe(0);
  }, 30_000);

  it("假警告随终端语言（#1419）：demoWarnings 中文是那句提示的中文，终端语言是英文时取英文句，始终只有一句", () => {
    expect(demoWarnings()).toEqual([DEMO_WARNING.zh]);
    setTermLanguage("en", {});
    expect(demoWarnings()).toEqual([DEMO_WARNING.en]);
    setTermLanguage("zh", {});
    expect(demoWarnings()).toEqual([DEMO_WARNING.zh]);
  });

  it("演示夹具带派活（#1327）：demoDeps 起的服务首帧 dispatch 为 true、页面带派活卡；createIssue 从 2001 起自增；演示没预置 only.txt，确认后回 unrestricted:true、不写文件、审计一行 ok:true", async () => {
    const root = tempDir();
    seedConsoleDemo(root);
    const { forge, todo, manage } = demoDeps(root);
    // onlyEnv 显式传 ""：沙箱可能带着 SANDCASTLE_ONLY，不传会把范围判定变成「来自环境变量」、确认被 409 拒。
    // / Pass onlyEnv as "" explicitly: the sandbox may carry SANDCASTLE_ONLY, and leaving it out would turn the
    // scope verdict into "comes from the environment" with the confirm refused as 409.
    const c = await started({ root, todo, manage, maxParallel: 2, onlyEnv: "" });
    const cookie = await cookieFor(c);
    const snap = await firstFrame(c, cookie);
    expect(snap.dispatch).toBe(true);
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<section class="card" id="dispatch-card" hidden>');
    // 演示没预置 only.txt：确认创建后范围判定是「不限范围」，only.txt 保持不写、回体带 unrestricted:true。
    // / The demo seeds no only.txt: after a confirmed create the scope verdict is "unlimited" — only.txt stays
    // unwritten and the body carries unrestricted:true.
    const conf = await postForm(c, cookie, "/api/dispatch", await nonceOf(c, cookie), new URLSearchParams({ text: "帮我把登录页的报错修一下", confirm: "1" }).toString());
    expect(conf.status).toBe(200);
    const out = JSON.parse(conf.body) as { ok: boolean; number: number; unrestricted: boolean };
    expect(out.ok).toBe(true);
    expect(out.unrestricted).toBe(true);
    // 议题号是演示 forge 的假号：第一个从 2001 起。 / The issue number is the demo forge's fake one: the first starts at 2001.
    expect(out.number).toBe(2001);
    expect(existsSync(join(root, "only.txt"))).toBe(false);
    // 演示的趋势夹具在同一个 jsonl 里埋了坏 JSON 行（#1033），审计读法只挑解析得过、action 是 dispatch 的行。
    // / The demo's trend fixtures bury bad JSON lines in the same jsonl (#1033); the audit read keeps only lines
    // that parse and carry action dispatch.
    const log = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").filter((l) => l !== "").flatMap((l) => {
      try { return [JSON.parse(l) as { action: string; target: string; ok: boolean }]; } catch { return []; }
    }).filter((e) => e.action === "dispatch");
    expect(log.length).toBe(1);
    expect(log[0]?.action).toBe("dispatch");
    expect(log[0]?.target).toBe("2001");
    expect(log[0]?.ok).toBe(true);
    // 同一个 forge 再要一个号：自增成 2002。 / The same forge hands out the next number: 2002.
    expect(forge.createIssue({ title: "演示二", body: "", labels: [] })).toBe("2002");
  });
});
