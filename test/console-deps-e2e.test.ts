// 依赖图页的场景走通 e2e（#1067，父票 #1032 的 Scenario）：进程内起控制台、注入假依赖面板（快照合并只读
// state()，一个平台调用都没有），自己带 started helper（接受 deps 参数，不改 console-e2e.test.ts 的）。夹具
// 不手捏布局：用真 depsLayout 排一份带父子 + 跨层 + 环的议题（父 10 → 子 11 相邻层出 parent 边；13 的父议题
// 隔两层、depsLayout 给它 badge；14 ⇄ 15 互挡成环、六轮松弛封顶后标 cycle），views[0] 是整图、views[1] 是按
// 父议题 10 的子图（节点更少）。三个场景各开一条新 /events 连接读首帧（SSE 间隔是常量，不在同一连接上等第二
// 帧）、各 GET 一次页面：有数据时页面带下拉 / 横向滚动容器 / 表格骨架与文案 span；state 报 error 时首帧把原因
// 原样带出（脱敏在面板已做）、页面带「拉取失败」块；空 issues 且无 error 时页面带「还没有议题」空状态文案。
// 客户端画图逻辑没有 DOM 可跑，页内机制（判空顺序、坐标、running 合并、焦点行）由 console-server.test.ts 的
// 页面断言钉住，这里锁「快照带 deps → 页面骨架在」的整条链路。
// The deps page's scenario e2e (#1067, parent #1032's Scenario): the console starts in-process with a fake deps
// panel injected (the snapshot merge reads state() only — zero platform calls), with its own started helper
// (taking a deps param; console-e2e.test.ts stays untouched). The fixture never hand-crafts a layout: a real
// depsLayout lays out issues carrying parent-child + cross-layer + cycle relations (parent 10 → child 11 gets a
// parent edge across adjacent layers; 13's parent sits two layers up and depsLayout gives it a badge; 14 ⇄ 15
// block each other into a cycle, flagged after the six-round relaxation caps out), views[0] the whole graph and
// views[1] the subgraph of parent 10 (fewer nodes). Each scenario opens a NEW /events connection for the first
// frame (the SSE interval is a constant — never wait for a second frame on the same connection) and GETs the page
// once: with data the page carries the dropdown / scrollable host / table skeleton and the copy spans; when state
// reports an error the first frame carries the reason verbatim (redaction already happened in the panel) and the
// page carries the "fetch failed" block; with empty issues and no error the page carries the "no issues yet"
// empty-state copy. The client's drawing logic has no DOM to run, so the in-page mechanisms (judgment order,
// coordinates, the running merge, focus rows) are pinned by console-server.test.ts's page assertions — this file
// locks the whole chain "a snapshot with deps → the page skeleton is there".
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { depsLayout, type DepsIssue } from "../src/console/deps-graph.ts";
import { type DepsState } from "../src/console/deps-panel.ts";
import { startConsole } from "../src/console/server.ts";
import type { ConsoleSnapshot } from "../src/console/snapshot.ts";
import { resetSecretsForTest } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-deps-e2e-"));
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

/** 起一个随机端口的服务（deps 面板手动传，ui() 不参与），自动登记收尾。 / Starts a server on a random port (the deps panel passed by hand — ui() stays out of it), registered for teardown. */
const started = async (o: { root: string; deps?: { state(): DepsState; close(): void } }) => {
  const c = await startConsole({ ...o, port: 0 });
  servers.push(c);
  return c;
};

/** 带 token 访问一次，拿 Set-Cookie 的名值对（后续请求凭它放行）。 / One visit with the token, taking the Set-Cookie pair (later requests ride on it). */
const cookieFor = async (c: { port: number; url: string }): Promise<string> => {
  const token = new URL(c.url).searchParams.get("token")!;
  const auth = await fetch(`http://127.0.0.1:${c.port}/?token=${token}`, { redirect: "manual" });
  return (auth.headers.get("set-cookie") ?? "").split(";")[0];
};

/** 页面 GET（Host 头指向本机端口，DNS rebinding 防线在门内）。 / A page GET (the Host header names this local port — the DNS-rebinding guard inside). */
const getPage = async (c: { port: number }, cookie: string): Promise<string> => {
  const res = await fetch(`http://127.0.0.1:${c.port}/`, { headers: { cookie, host: `127.0.0.1:${c.port}` } });
  expect(res.status).toBe(200);
  return await res.text();
};

/** 读 SSE 流的第一块。 / Reads the first chunk of the SSE stream. */
const firstChunk = async (res: Response): Promise<string> => {
  const reader = res.body!.getReader();
  const { value } = await reader.read();
  void reader.cancel();
  return new TextDecoder().decode(value);
};

type Snap = ConsoleSnapshot & { deps?: DepsState };

/** 新开一条 /events 读首帧快照（SSE 间隔是常量，不能在同一连接上等第二帧），读完 cancel。 / Opens a NEW /events connection and reads the first frame's snapshot (the SSE interval is a constant — never wait for a second frame on the same connection), then cancels. */
const firstFrame = async (c: { port: number }, cookie: string): Promise<Snap> => {
  const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie } });
  expect(res.status).toBe(200);
  const chunk = await firstChunk(res);
  expect(chunk).toMatch(/^data: /);
  return JSON.parse(chunk.slice("data: ".length)) as Snap;
};

// —— 场景夹具：真 depsLayout 排出的父子 + 跨层 + 环 ——
// —— The scenario fixture: parent-child + cross-layer + cycle laid out by the real depsLayout ——

const ISSUES: DepsIssue[] = [
  { number: 10, title: "父议题：依赖图页", state: "queued", blockers: [] },
  { number: 11, title: "子议题：依赖面板", state: "queued", blockers: [10], parent: 10 },
  { number: 12, title: "被挡的议题", state: "blocked", blockers: [10] },
  { number: 13, title: "跨层子议题", state: "blocked", blockers: [11], parent: 10 },
  { number: 14, title: "环路甲", state: "blocked", blockers: [15] },
  { number: 15, title: "环路乙", state: "blocked", blockers: [14] },
];

/** 整图 + 按父议题 10 的子图（#1066 面板成功路径的 views 形状）。 / The whole graph plus the subgraph of parent 10 (the success path's views shape from #1066's panel). */
const depState = (): DepsState => ({
  fetchedAt: "2026-12-25T08:00:00.000Z",
  issues: ISSUES,
  views: [
    { parent: null, layout: depsLayout(ISSUES) },
    { parent: 10, layout: depsLayout(ISSUES, 10) },
  ],
});

describe("控制台依赖图页场景 e2e（#1067）", () => {
  it("依赖图页场景（验收标准 2）：首帧快照带 deps，整图 view 有跨层 badge 节点与 cycle 节点、按父议题的 view 节点更少；页面带下拉 / 滚动容器 / 表格骨架与文案 span；close() 关掉面板定时器", async () => {
    let closed = 0;
    const c = await started({ root: tempDir(), deps: { state: () => depState(), close: () => closed++ } });
    const cookie = await cookieFor(c);
    const page = await getPage(c, cookie);
    // 页面骨架：依赖图路由区块、下拉、横向滚动容器、表格 details，文案 span 是服务端下发的中文。
    // / The page skeleton: the deps route section, the dropdown, the scrollable host, the table details — the copy
    // spans are the server's Chinese ones.
    expect(page).toContain('<section data-route="deps" id="route-deps" hidden>');
    for (const id of ["deps-top", "deps-side", "deps-legend", "deps-fetched", "deps-filter", "deps-wrap", "deps-table"]) expect(page, id).toContain(`id="${id}"`);
    expect(page).toContain("以表格查看依赖");
    expect(page).toContain('<span id="dp-all" hidden>全部</span>');
    expect(page).toContain('<span id="dp-aria-pre" hidden>依赖图：</span>');
    expect(page).toContain('<span id="dp-aria-n" hidden>{n} 个议题</span>');
    expect(page).toContain('<span id="dp-aria-m" hidden>，{m} 条依赖</span>');
    // 评审 #1084：图例（图上方右侧）与拉取时刻（下拉旁）的骨架与中文文案随页面下发。 / Review #1084: the legend
    // (top right above the figure) and the fetch moment (beside the dropdown) ship with the page, skeleton and
    // Chinese copy.
    expect(page).toContain("实线箭头：被谁挡（Blocked by）");
    expect(page).toContain('<span id="dp-fetched" hidden>拉取于 {t}</span>');
    // 首帧快照：整图 6 个节点（10/11/12/13/14/15），13 的父议题隔两层 → badge 10，14 与 15 成环 → cycle；
    // 按父议题 10 的子图只剩 10/11/13 三个节点，比整图少。 / The first frame: the whole graph's 6 nodes
    // (10/11/12/13/14/15), 13's parent two layers up → badge 10, 14 and 15 cycle → cycle; the subgraph of parent
    // 10 keeps only 10/11/13 — fewer than the whole graph.
    const snap = await firstFrame(c, cookie);
    const whole = snap.deps?.views[0]?.layout;
    expect(whole?.nodes.map((n) => n.number)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(whole?.nodes.find((n) => n.number === 13)?.badge).toBe(10);
    expect(whole?.nodes.filter((n) => n.cycle === true).map((n) => n.number)).toEqual([14, 15]);
    expect(whole?.parents).toEqual([10]);
    const sub = snap.deps?.views[1];
    expect(sub?.parent).toBe(10);
    expect(sub?.layout.nodes.map((n) => n.number)).toEqual([10, 11, 13]);
    expect(sub!.layout.nodes.length).toBeLessThan(whole!.nodes.length);
    await c.close();
    expect(closed).toBe(1);
  });

  it("拉取失败（验收标准 2）：假面板 state 报 error 时首帧把原因原样带出，页面带「拉取失败」块与原因容器", async () => {
    const state: DepsState = { fetchedAt: null, issues: [], views: [], error: "boom" };
    const c = await started({ root: tempDir(), deps: { state: () => state, close: () => {} } });
    const cookie = await cookieFor(c);
    const page = await getPage(c, cookie);
    // 页面带拉取失败块：标题是服务端下发的「拉取失败」，原因容器 deps-error 等脚本按 deps.error 填。
    // / The page carries the fetch-failed block: the title is the server's "拉取失败", and the reason container
    // deps-error awaits the script filling it from deps.error.
    expect(page).toContain('<div class="empty" id="deps-failed" hidden>');
    expect(page).toContain("<b>拉取失败</b>");
    expect(page).toContain('id="deps-error"');
    const snap = await firstFrame(c, cookie);
    expect(snap.deps?.error).toBe("boom");
    expect(snap.deps?.issues).toEqual([]);
    expect(snap.deps?.views).toEqual([]);
  });

  it("空范围（验收标准 2）：无 error 且 issues 为空时首帧 deps 不带 error，页面带「还没有议题」空状态与两个原因 span", async () => {
    const state: DepsState = { fetchedAt: null, issues: [], views: [] };
    const c = await started({ root: tempDir(), deps: { state: () => state, close: () => {} } });
    const cookie = await cookieFor(c);
    const page = await getPage(c, cookie);
    // 页面带空状态块与两个原因 span（尚未拉取 / 范围内没有开着的议题），选哪个由脚本按 fetchedAt 挑。
    // / The page carries the empty-state block and both reason spans (not fetched yet / no open issues in scope);
    // the script picks one off fetchedAt.
    expect(page).toContain('<div class="empty" id="deps-empty" hidden>');
    expect(page).toContain("<b>还没有议题</b>");
    expect(page).toContain("尚未拉取");
    expect(page).toContain("范围内没有开着的议题");
    const snap = await firstFrame(c, cookie);
    expect(snap.deps?.fetchedAt).toBeNull();
    expect(snap.deps?.error).toBeUndefined();
    expect(snap.deps?.issues).toEqual([]);
  });
});
