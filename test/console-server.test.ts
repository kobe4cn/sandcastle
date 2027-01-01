// 控制台服务：只绑 127.0.0.1（锁实际绑定地址，不只看 url 字符串）、无 token / 错 token 一律 401（含 /events）、
// ?token= 换 HttpOnly cookie 后 302（cookie 名带端口 sandpipe_ui_<端口>，#1381）、cookie 放行、Host 头不对 403、
// /events 推得出第一条整串脱敏的快照、启动写运行记录与关闭时只删自己的（#1381）、/api/factory 给在跑项目的卡带
// consoleUrl、
// --port 被占用打一句提示退出码 1、SSE 断开把连接移除（定时器跟着清掉）；#1326 起 SSE 帧带 dispatch 开关
// （接上 manage 且本机监听、或显式开了 console.dispatchOnRemote 才算启用）。
// The console server: binds 127.0.0.1 only (locked against the address actually bound, not the url string), no token
// / a wrong token always 401 (incl. /events), ?token= swapped for a HttpOnly cookie with a 302 (the cookie name
// carrying the port, sandpipe_ui_<port>, #1381), the cookie letting
// requests through, a wrong Host header 403, /events delivering a first fully redacted snapshot, the run record
// written at startup and removed on close only when still its own (#1381), /api/factory giving a running project's
// card its consoleUrl, a taken --port
// answered with one line and exit code 1, and a disconnected SSE client removed (its timer cleared with it); since
// #1326 the SSE frame carries a dispatch switch (on only with manage wired and a loopback listen, or an explicit
// console.dispatchOnRemote).
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleRecordPath } from "../src/console/console-record.ts";
import { consolePage } from "../src/console/page.ts";
import { consoleStyle } from "../src/console/page-style.ts";
import type { ManageDeps } from "../src/console/actions.ts";
import { startConsole, startupWarnings } from "../src/console/server.ts";
import { saveDeliveryState, type DeliveryState } from "../src/delivery-state.ts";
import { writeLease } from "../src/lease.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { PHASES } from "../src/models.ts";
import { CONFIG_FILE, resolveProject } from "../src/profile.ts";
import { setTermLanguage } from "../src/term.ts";
import { writeQueueSnapshot } from "../src/queue-snapshot.ts";
import { MERGES_FILE } from "../src/metrics.ts";
import { EVENTS_FILE } from "../src/events.ts";
import { demoRules } from "./console-demo.ts";
import { bannerDoc, BOARD_BD, boardSandbox, boardWorld } from "./console-dom.ts";
import { stuckCategoryLabels } from "../src/console/stuck.ts";

// lblOf 桩（#1230）：页面函数改走 lblOf 查标签表，抠出来真跑时桩要连 LBL_UNKNOWN 一起给——用例里的查表全部
// 命中，兜底值不会真出现；英文用例单独覆写 LBL_UNKNOWN。
// An lblOf stub (#1230): page functions now read label maps through lblOf, so lifting one out to run it for real
// needs the stub handed LBL_UNKNOWN too — every lookup in these cases hits, so the fallback value never shows;
// English cases override LBL_UNKNOWN themselves.
const LBL_STUB =
  "function lblOf(map, key) { return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : LBL_UNKNOWN; }\n";

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-srv-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 起一个随机端口的服务，自动登记收尾。 / Starts a server on a random port, registered for teardown. */
const started = async () => {
  const c = await startConsole({ root: tempDir(), port: 0 });
  servers.push(c);
  return c;
};

/** node:http 的 GET（Host 头可自定义；fetch 会拦 Host）。 / A GET through node:http (the Host header is settable; fetch refuses it). */
const rawGet = (port: number, path: string, host: string, cookie?: string): Promise<{ status: number | undefined }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host, ...(cookie ? { cookie } : {}) } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.on("error", reject);
    req.end();
  });

/** 读 SSE 流的第一块。 / Reads the first chunk of the SSE stream. */
const firstChunk = async (res: Response): Promise<string> => {
  const reader = res.body!.getReader();
  const { value } = await reader.read();
  void reader.cancel();
  return new TextDecoder().decode(value);
};

/** 带 token 访问一次，拿 Set-Cookie 的名值对（后续请求凭它放行）。 / One visit with the token, taking the Set-Cookie pair (later requests ride on it). */
const cookieFor = async (c: { port: number; url: string }): Promise<string> => {
  const token = new URL(c.url).searchParams.get("token")!;
  const auth = await fetch(`http://127.0.0.1:${c.port}/?token=${token}`, { redirect: "manual" });
  return (auth.headers.get("set-cookie") ?? "").split(";")[0];
};

describe("startConsole", () => {
  it("url 以 http://127.0.0.1: 开头，port 是实际监听端口，token 只出现在链接里（#682 验收标准 1）", async () => {
    const a = await started();
    expect(a.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=/);
    expect(a.url).toContain(`:${a.port}/`);
    const b = await started();
    expect(b.port).not.toBe(a.port);
  });

  it("无 token / 错 token 一律 401：/、/events、未知路径都一样，SSE 也不放行（#682 验收标准 2）", async () => {
    const c = await started();
    const base = `http://127.0.0.1:${c.port}`;
    for (const path of ["/", "/events", "/whatever"]) {
      expect((await fetch(`${base}${path}`, { redirect: "manual" })).status).toBe(401);
      expect((await fetch(`${base}${path}?token=wrong`, { redirect: "manual" })).status).toBe(401);
      expect((await fetch(`${base}${path}`, { headers: { cookie: `sandpipe_ui_${c.port}=wrong` }, redirect: "manual" })).status).toBe(401);
    }
  });

  it("带正确 token 回 302，Set-Cookie 含 HttpOnly 和 SameSite=Strict，跳回去掉 token 的地址（#682 验收标准 2）", async () => {
    const c = await started();
    const token = new URL(c.url).searchParams.get("token")!;
    const r = await fetch(`http://127.0.0.1:${c.port}/?a=1&token=${token}`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/?a=1");
    const cookie = r.headers.get("set-cookie") ?? "";
    // cookie 名带端口（#1381）。 / The cookie name carries the port (#1381).
    expect(cookie).toContain(`sandpipe_ui_${c.port}=${token}`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    // 错 token 不换 cookie。 / A wrong token never mints a cookie.
    const bad = await fetch(`http://127.0.0.1:${c.port}/?token=wrong`, { redirect: "manual" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("set-cookie")).toBeNull();
  });

  it("cookie 名按端口区分（#1381 验收标准 2）：两个控制台的 Set-Cookie 名各是 sandpipe_ui_<端口>，各凭各的 cookie 通过、互不覆盖，cookie 不跨端口通用", async () => {
    const a = await started();
    const b = await started();
    const cookieA = await cookieFor(a);
    const cookieB = await cookieFor(b);
    expect(cookieA.startsWith(`sandpipe_ui_${a.port}=`)).toBe(true);
    expect(cookieB.startsWith(`sandpipe_ui_${b.port}=`)).toBe(true);
    expect(cookieA).not.toBe(cookieB);
    // 各自鉴权通过。 / Each cookie authenticates its own console.
    expect((await fetch(`http://127.0.0.1:${a.port}/`, { headers: { cookie: cookieA }, redirect: "manual" })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${b.port}/`, { headers: { cookie: cookieB }, redirect: "manual" })).status).toBe(200);
    // 浏览器的 cookie 不分端口：改名前同机两个控制台的 cookie 都叫 sandpipe_ui，后登录的顶掉先登录的。带上端口后
    // A 的 cookie 访问 B 被拒、反过来也一样（读 401、写 403）。
    // Browser cookies ignore the port: before the rename both consoles on one machine shared the name sandpipe_ui and
    // the later login overwrote the earlier one. With the port in the name, A's cookie is refused by B and vice versa
    // (401 on a read, 403 on a write).
    expect((await fetch(`http://127.0.0.1:${b.port}/`, { headers: { cookie: cookieA }, redirect: "manual" })).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${a.port}/`, { headers: { cookie: cookieB }, redirect: "manual" })).status).toBe(401);
    // 写路由：/api/decide/:issue 在鉴权层就被拒（还没轮到 Origin / nonce 两道门）。 / On a write route:
    // /api/decide/:issue is refused right at the auth layer (long before the Origin / nonce gates).
    expect((await fetch(`http://127.0.0.1:${b.port}/api/decide/1`, { method: "POST", headers: { cookie: cookieA } })).status).toBe(403);
    // 浏览器对 127.0.0.1 会把两枚 cookie 一起发：每个端口只认自己名字的那一枚。 / The browser sends both cookies to
    // 127.0.0.1 together: each port honors only the one under its own name.
    const both = `${cookieA}; ${cookieB}`;
    expect((await fetch(`http://127.0.0.1:${a.port}/`, { headers: { cookie: both }, redirect: "manual" })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${b.port}/`, { headers: { cookie: both }, redirect: "manual" })).status).toBe(200);
    // 浏览器里遗留的旧名 cookie（sandpipe_ui）带着对的 token 也不再鉴权：重新打开启动时打印的链接即可。 / A leftover
    // old-name cookie (sandpipe_ui) no longer authenticates even with the right token: reopen the printed link.
    const tokenA = new URL(a.url).searchParams.get("token")!;
    expect((await fetch(`http://127.0.0.1:${a.port}/`, { headers: { cookie: `sandpipe_ui=${tokenA}` }, redirect: "manual" })).status).toBe(401);
  });

  it("启动写运行记录、关闭时删掉（#1381 验收标准 1）：<root>/.sandcastle/logs/console.json 里只有 pid、端口、启动时间，不含 token", async () => {
    const root = tempDir();
    const startedAt = "2026-12-31T03:00:00.000Z";
    const c = await startConsole({ root, port: 0, now: () => Date.parse(startedAt) });
    const record = consoleRecordPath(root);
    const text = readFileSync(record, "utf8");
    expect(JSON.parse(text)).toEqual({ pid: process.pid, port: c.port, startedAt });
    // token 只在启动时打印的链接里。 / The token lives only in the link printed at startup.
    expect(text).not.toContain(new URL(c.url).searchParams.get("token")!);
    expect(text).not.toContain("token");
    await c.close();
    expect(existsSync(record)).toBe(false);
  });

  it("同项目开两个控制台：后起的覆盖运行记录，先起的退出不删后起的，后起的退出才删（#1381 验收标准 1）", async () => {
    const root = tempDir();
    const record = consoleRecordPath(root);
    const first = await startConsole({ root, port: 0 });
    const second = await startConsole({ root, port: 0 });
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ pid: process.pid, port: second.port });
    await first.close();
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ pid: process.pid, port: second.port });
    await second.close();
    expect(existsSync(record)).toBe(false);
  });

  it("运行记录写不进只告警、控制台照常起（#1381）：.sandcastle/logs 被一个普通文件占着时服务照常鉴权，关闭不再告警", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle"));
    writeFileSync(join(root, ".sandcastle", "logs"), "占位");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const c = await startConsole({ root, port: 0 });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("运行记录写不进");
      expect((await fetch(`http://127.0.0.1:${c.port}/`, { headers: { cookie: await cookieFor(c) }, redirect: "manual" })).status).toBe(200);
      await c.close();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("监听失败不写运行记录（#1381）：端口被占用起不来时项目目录里不留记录，同项目在跑的那个控制台的记录不动", async () => {
    const root = tempDir();
    const record = consoleRecordPath(root);
    const running = await startConsole({ root, port: 0 });
    // 记录是监听成功之后才写的：没起来就没有，也不会把同项目在跑的那份盖掉。 / The record is written only after a
    // successful listen: no listen, no record — and the one belonging to the console already running on this project
    // stays as it was.
    await expect(startConsole({ root, port: running.port })).rejects.toThrow();
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ pid: process.pid, port: running.port, startedAt: expect.any(String) });
    await running.close();
    expect(existsSync(record)).toBe(false);
  });

  it("/api/factory 给在跑项目的卡带 consoleUrl（#1381 验收标准 1）：不带 token；没有记录的项目不带；那个控制台关掉后字段消失、卡上其余照常", async () => {
    const project = tempDir();
    mkdirSync(join(project, ".sandcastle"));
    writeFileSync(join(project, ".sandcastle", CONFIG_FILE), "// 测试项目\n");
    const registry = join(tempDir(), "projects.json");
    writeFileSync(registry, `${JSON.stringify([{ path: project }])}\n`);
    const running = await startConsole({ root: project, port: 0 });
    const viewer = await startConsole({ root: tempDir(), port: 0, projectsFile: registry });
    servers.push(viewer);
    const cookie = await cookieFor(viewer);
    type Card = Record<string, unknown>;
    const cards = async (): Promise<Card[]> => {
      const r = await fetch(`http://127.0.0.1:${viewer.port}/api/factory`, { headers: { cookie } });
      expect(r.status).toBe(200);
      return (JSON.parse(await r.text()) as { projects: Card[] }).projects;
    };
    const live = await cards();
    // 看数据这台控制台开在一个没登记的普通目录上：它自己的卡（#1408，notProject 错卡、带 unregistered）排最前面，
    // 登记的项目跟在后面；这个用例只看项目那张。 / The viewing console runs from a plain, unregistered directory:
    // its own card (#1408, a notProject errored card with unregistered) rides first and the registered project
    // follows; this case reads only the project's card.
    expect(live).toHaveLength(2);
    expect(live[0]).toMatchObject({ unregistered: true, error: "notProject" });
    expect(live[1]).toMatchObject({ path: project, consoleUrl: `http://127.0.0.1:${running.port}/` });
    // consoleUrl 不带 token：登录仍要用那个控制台自己打印的链接。 / consoleUrl carries no token: signing in still
    // takes the link that console itself printed.
    expect(JSON.stringify(live)).not.toContain(new URL(running.url).searchParams.get("token")!);
    await running.close();
    const after = await cards();
    expect("consoleUrl" in after[1]).toBe(false);
    expect(after[1]).toEqual({ ...live[1], consoleUrl: undefined });
  });

  it("favicon：凭 cookie 访问 /favicon.ico 回 200 的 SVG，无 cookie 仍 401；页面 head 带内联 data URI 图标（#1025 验收标准 3）", async () => {
    const c = await started();
    const cookie = await cookieFor(c);
    const ok = await fetch(`http://127.0.0.1:${c.port}/favicon.ico`, { headers: { cookie } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/svg+xml");
    expect(await ok.text()).toContain("<svg");
    // favicon 在 cookie 鉴权之后：浏览器同源请求会带 cookie，没 cookie 不放宽。 / The favicon sits behind the
    // cookie auth: same-origin browser requests carry the cookie, and without one nothing is loosened.
    expect((await fetch(`http://127.0.0.1:${c.port}/favicon.ico`, { redirect: "manual" })).status).toBe(401);
    // 页面 head 里是 data URI 的 SVG；「#」必须编成 %23，不编会在属性里截断。 / The head carries the SVG as a data
    // URI; “#” must encode to %23 or the URI truncates inside the attribute.
    const page = consolePage();
    expect(page).toContain('<link rel="icon" href="data:image/svg+xml,');
    expect(page).toContain("%23");
  });

  it("凭 cookie 访问 / 回 200 HTML；localhost 的 Host 也认（#682 验收标准 2）", async () => {
    const c = await started();
    const page = await fetch(`http://localhost:${c.port}/`, { headers: { cookie: await cookieFor(c) }, redirect: "manual" });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain('new EventSource("/events")');
  });

  it("页面带用量和限额两张表，表头文案在隐藏 span 里（#684 验收标准 1）", async () => {
    const c = await started();
    const page = await fetch(`http://localhost:${c.port}/`, { headers: { cookie: await cookieFor(c) }, redirect: "manual" });
    const html = await page.text();
    expect(html).toContain('id="usage-table"');
    expect(html).toContain('id="limits-table"');
    // vitest 固定中文：表头的隐藏 span 是中文文案。 / Vitest pins Chinese: the headers' hidden spans carry the Chinese copy.
    expect(html).toContain("恢复时间");
    expect(html).toContain("7 天");
    expect(html).toContain("已到期");
  });

  it("英文页面：两张表的表头和状态文案用英文（#684）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain("Reset at");
      expect(page).toContain("Recorded at");
      expect(page).toContain("7 days");
      expect(page).toContain(">expired<");
      expect(page).toContain(">waiting<");
      expect(page).toContain(">none<");
      // #1285：无日志尾巴占位文案的英文。 / #1285: the no-log-tail placeholder's English copy.
      expect(page).toContain(">No log yet<");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("用量表 token 紧凑写法：列头带单位、compactTokens / groupTokens 中英各边界、完整数放 title、数字列右对齐（#1116）", () => {
    const page = consolePage();
    // 列头写明单位（隐藏 span 的中文文案）。 / Column headers carry the unit (the hidden spans' Chinese copy).
    expect(page).toContain('<span id="h-ut" hidden>今天（token）</span>');
    expect(page).toContain('<span id="h-uw" hidden>7 天（token）</span>');
    // 把 compactTokens / groupTokens 抠出来执行（自包含纯函数，不碰 DOM、不调 label）。 / Lift compactTokens /
    // groupTokens out of the page and run them (self-contained pure functions, no DOM, no label).
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const fns = new Function(grab("compactTokens") + grab("groupTokens") + "return { compactTokens: compactTokens, groupTokens: groupTokens };")() as {
      compactTokens(n: number, lang: string): string;
      groupTokens(n: number): string;
    };
    // 中文：不足 1 万照写原数，1 万起用 万 / 亿；进位先四舍五入再升级（99995000 → 1 亿，不显示 10000 万）。
    // / Chinese: below 一万 the raw number prints, 万 / 亿 from 1 万 upward; round first, then promote
    // (99995000 → 1 亿, never 10000 万).
    expect(fns.compactTokens(0, "zh")).toBe("0");
    expect(fns.compactTokens(999, "zh")).toBe("999");
    expect(fns.compactTokens(1000, "zh")).toBe("1000");
    expect(fns.compactTokens(9999, "zh")).toBe("9999");
    expect(fns.compactTokens(10000, "zh")).toBe("1 万");
    expect(fns.compactTokens(364570, "zh")).toBe("36.5 万");
    expect(fns.compactTokens(5802758, "zh")).toBe("580.3 万");
    expect(fns.compactTokens(313489443, "zh")).toBe("3.1 亿");
    expect(fns.compactTokens(1903857744, "zh")).toBe("19 亿");
    expect(fns.compactTokens(20000, "zh")).toBe("2 万");
    expect(fns.compactTokens(99995000, "zh")).toBe("1 亿");
    // 英文：不足 1000 照写原数，1000 起用 K / M / B（999950 → 1M，不显示 1000K）。 / English: below 1000 the
    // raw number prints, K / M / B from 1000 upward (999950 → 1M, never 1000K).
    expect(fns.compactTokens(0, "en")).toBe("0");
    expect(fns.compactTokens(999, "en")).toBe("999");
    expect(fns.compactTokens(1000, "en")).toBe("1K");
    expect(fns.compactTokens(9999, "en")).toBe("10K");
    expect(fns.compactTokens(364570, "en")).toBe("364.6K");
    expect(fns.compactTokens(313489443, "en")).toBe("313.5M");
    expect(fns.compactTokens(1903857744, "en")).toBe("1.9B");
    expect(fns.compactTokens(2000000, "en")).toBe("2M");
    expect(fns.compactTokens(999950, "en")).toBe("1M");
    // groupTokens 手写千分位。 / groupTokens: handwritten thousands separators.
    expect(fns.groupTokens(313489443)).toBe("313,489,443");
    expect(fns.groupTokens(0)).toBe("0");
    // showTables 的用量行换紧凑写法，完整数放 title；数字列表头与单元格都加 num 右对齐。 / showTables's usage
    // rows switch to the compact form with the full number in title; both numeric headers and cells take num.
    expect(page).toContain("{ text: compactTokens(r.today, LANG), title: groupTokens(r.today), cls: \"num\" }");
    expect(page).toContain("{ text: compactTokens(r.week, LANG), title: groupTokens(r.week), cls: \"num\" }");
    expect(page).toContain('head(ut, ["h-up", "h-uph", "h-ut", "h-uw"], ["", "", "num", "num"])');
    expect(page).toContain("th.num, td.num { text-align:right; }");
  });

  it("用量表列头英文带 tokens 单位（#1116）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain('<span id="h-ut" hidden>Today (tokens)</span>');
      expect(page).toContain('<span id="h-uw" hidden>7 days (tokens)</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("页面操作按钮：取消和清除限额弹窗确认，重试和恢复不弹；nonce 走 x-sandpipe-nonce 头（#685 验收标准 3）；按钮传进 action 就近写结果（#1241）", () => {
    const page = consolePage();
    for (const id of ["a-cancel", "a-retry", "a-resume", "a-clear", "a-clearall", "a-busy"]) expect(page).toContain(`<span id="${id}" hidden>`);
    for (const id of ["a-confirm-cancel", "a-confirm-clear", "a-confirm-clearall"]) expect(page).toContain(`<span id="${id}" hidden>`);
    expect(page).toContain('id="action-msg"');
    expect(page).toContain('id="clear-all"');
    // 取消 / 清除的调用带确认文案（action 第二个参数非空才 confirm()）与被点的按钮（#1241 第三个参数）。 /
    // Cancel / clear pass the confirm copy (action's second parameter gates confirm()) and the clicked button
    // (the third one since #1241).
    expect(page).toContain("action(cancelPath, ACT.confirmCancel, b);");
    expect(page).toContain('fn: function (b) { action("/api/limits/clear/" + encodeURIComponent(r.profile), ACT.confirmClear, b); }');
    expect(page).toContain('action("/api/limits/clear", ACT.confirmClearAll, document.getElementById("clear-all"));');
    expect(page).toContain("if (ask && !confirm(ask)) return;");
    // 重试 / 恢复第二参数为空，不弹窗；按钮同样传进 action（#1241）。 / Retry / resume leave the second
    // parameter empty, no dialog; the button rides into action too (#1241).
    expect(page).toContain("action(retryPath, null, b);");
    expect(page).toContain("action(resumePath, null, b);");
    // 路径算一次给两处用：opButton 的 path 查 actBusy、点击回调传给 action。 / The path is computed once for
    // both uses: opButton's path consults actBusy, the click callback hands it to action.
    expect(page).toContain('opButton(ACT.cancel, function (b) { action(cancelPath, ACT.confirmCancel, b); }, cancelPath)');
    expect(page).toContain('opButton(ACT.retry, function (b) { action(retryPath, null, b); }, retryPath)');
    expect(page).toContain('opButton(ACT.resume, function (b) { action(resumePath, null, b); }, resumePath)');
    expect(page).toContain("opButton(c.btn.text, c.btn.fn, c.btn.path)");
    expect(page).toContain('headers: { "x-sandpipe-nonce": n.nonce }');
    // vitest 固定中文。 / Vitest pins Chinese.
    expect(page).toContain("取消这张交付的当前尝试？");
    expect(page).toContain("处理中…");
  });

  it("英文页面：操作确认文案用英文（#685）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      // 隐藏 span 过 escapeHtml，撇号是 &#39;，浏览器 textContent 还原成 '。 / The hidden span is HTML-escaped, so the
      // apostrophe is &#39; in the markup and textContent turns it back into '.
      expect(page).toContain("Cancel this delivery&#39;s current attempt?");
      expect(page).toContain("Clear this limit record?");
      expect(page).toContain("Clear all limit records?");
      expect(page).toContain(">Cancel<");
      expect(page).toContain(">Retry<");
      expect(page).toContain(">Resume<");
      // #1241 的忙碌文案英文档是 Working…。 / #1241's busy copy reads Working… under the English profile.
      expect(page).toContain('<span id="a-busy" hidden>Working…</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  // #1241 验收标准 1：写操作的结果就近显示——被点按钮禁用 +「处理中…」，返回后在按钮所在卡片里的
  // p.act-note 写结果（成功 t-ok / 失败 t-action）、顶部 action-msg 照旧、actBusy 删账重画；网络错也解忙；
  // 确认框点取消不进 busy；busy 期间重建的按钮查 actBusy 建成禁用 + 处理中。opButton / actNote / action
  // 抠出来配假 document / fetch / confirm / 定时器真跑。
  // / #1241's criterion 1: write results land beside the button — the clicked one sits disabled at
  // "working", then the result lands in a p.act-note inside its card (t-ok on success / t-action on failure)
  // with the top action-msg kept as is, actBusy dropped before the redraw; a network error un-busies too;
  // cancelling the confirm never goes busy; buttons rebuilt mid-busy consult actBusy and build disabled at
  // "working". opButton / actNote / action are lifted out with a fake document / fetch / confirm / clock and
  // really run.
  it("写操作就近显示（#1241）：点下按钮禁用 + 处理中，返回后卡片内 act-note 分色写结果、顶部照旧、actBusy 清账，网络错与确认取消都解忙，重建的按钮照表画忙碌", async () => {
    const page = consolePage();
    const lift = (name: string) => {
      const at = page.indexOf(`function ${name}(`);
      expect(at, name).toBeGreaterThan(0);
      return page.slice(at, page.indexOf("\n}\n", at) + 3);
    };
    class FakeEl {
      kids: FakeEl[] = [];
      parent: FakeEl | null = null;
      tag = "";
      #text = "";
      className = "";
      disabled = false;
      hidden = false;
      fadeTimer: number | null = null;
      onclick: ((e: { stopPropagation(): void }) => void) | null = null;
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.kids = [];
        this.#text = v;
      }
      classList = {
        remove: (c: string): void => {
          this.className = this.className.split(" ").filter((x) => x !== c).join(" ");
        },
        add: (c: string): void => {
          this.className = (this.className + " " + c).trim();
        },
        toggle(): void {},
      };
      appendChild(c: FakeEl): void {
        c.parent = this;
        this.kids.push(c);
      }
      // closest 只认本测试用到的 section.card。 / closest only knows this test's section.card.
      closest(sel: string): FakeEl | null {
        let e: FakeEl | null = this;
        while (e) {
          if (e.tag === sel) return e;
          e = e.parent;
        }
        return null;
      }
      // querySelector 只认本测试用到的 p.act-note（tag p + class 里有 act-note）。 / querySelector only knows
      // this test's p.act-note (tag p with act-note among the classes).
      querySelector(sel: string): FakeEl | null {
        const want = (e: FakeEl): boolean => sel === "p.act-note" && e.tag === "p" && e.className.split(" ").includes("act-note");
        const walk = (e: FakeEl): FakeEl | null => {
          for (const k of e.kids) {
            if (want(k)) return k;
            const found = walk(k);
            if (found) return found;
          }
          return null;
        };
        return walk(this);
      }
    }
    // 手动时钟：actNote 的淡出定时器进队，测试按需触发；两跳（5 秒淡出 + 250 毫秒藏行）一口气跑完。
    // / A manual clock: actNote's fade timers queue up for the test to fire; both hops (the 5s fade plus the
    // 250ms hide) run in one go.
    let clock: (() => void)[] = [];
    const setTimeoutFake = (fn: () => void): number => {
      clock.push(fn);
      return clock.length;
    };
    const clearTimeoutFake = (id: number): void => {
      clock = clock.filter((_, i) => i !== id - 1);
    };
    const runClock = (): void => {
      while (clock.length) clock.shift()!();
    };
    const els = new Map<string, FakeEl>();
    const doc = {
      getElementById: (id: string): FakeEl => {
        let e = els.get(id);
        if (!e) {
          e = new FakeEl();
          els.set(id, e);
        }
        return e;
      },
      createElement: (tag: string): FakeEl => {
        const e = new FakeEl();
        e.tag = tag;
        return e;
      },
    };
    const el = (id: string): FakeEl => doc.getElementById(id);
    const card = new FakeEl();
    card.tag = "section.card";
    const shows: unknown[] = [];
    const ACT = { failed: "操作失败，稍后再试。", busy: "处理中…" };
    const actBusy: Record<string, boolean> = Object.create(null);
    const LAST: Record<string, unknown> = { at: "x" };
    // fetch 桩：/api/nonce 恒回新 nonce；写路径的返回体由 postBody 定、postReject 时按网络错处理。 / The
    // fetch stub: /api/nonce always answers a fresh nonce; the write path's body comes from postBody, and
    // postReject answers it with a network error.
    let postBody: unknown = null;
    let postReject = false;
    const fetchCalls: string[] = [];
    const fetchFake = (url: string): Promise<{ json(): Promise<unknown> }> => {
      fetchCalls.push(url);
      if (url === "/api/nonce") return Promise.resolve({ json: () => Promise.resolve({ nonce: "n" }) });
      if (postReject) return Promise.reject(new TypeError("fetch failed"));
      return Promise.resolve({ json: () => Promise.resolve(postBody) });
    };
    let confirmYes = true;
    const api = new Function(
      "document", "ACT", "actBusy", "confirm", "fetch", "setTimeout", "clearTimeout", "last", "show",
      lift("opButton") + "\n" + lift("actNote") + "\n" + lift("action") + "\nreturn { opButton: opButton, action: action };",
    )(doc, ACT, actBusy, () => confirmYes, fetchFake, setTimeoutFake, clearTimeoutFake, LAST, (snap: unknown) => {
      shows.push(snap);
    }) as { opButton(text: string, fn: (b: FakeEl) => void, path?: string): FakeEl; action(path: string, ask: string | null, btn: FakeEl): void };
    // 只等微任务在本环境里冲不干净整条链，改走 setTimeout 宏任务兜底。
    // Microtasks alone don't drain the whole chain in this environment; fall back to setTimeout macrotasks.
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
    };
    const click = (b: FakeEl): void => b.onclick!({ stopPropagation(): void {} });
    const PATH = "/api/limits/clear/glm";

    // 建在卡片里的按钮（closest 找得到卡）。 / A button inside the card (closest finds the card).
    const btn = api.opButton("清除", (b) => api.action(PATH, "清除这条限额记录？", b), PATH);
    card.appendChild(btn);

    // 确认框点取消：不进 busy、不发请求。 / The confirm cancelled: no busy, no request.
    confirmYes = false;
    click(btn);
    await flush();
    expect(fetchCalls).toHaveLength(0);
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe("清除");
    expect(Object.keys(actBusy)).toHaveLength(0);

    // 确认通过：进 busy——按钮禁用 + 处理中，actBusy 记账，nonce 先取。 / The confirm accepted: busy — the
    // button disabled at "working", actBusy booked, the nonce fetched first.
    confirmYes = true;
    click(btn);
    expect(fetchCalls).toEqual(["/api/nonce"]);
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe("处理中…");
    expect(actBusy[PATH]).toBe(true);

    // busy 期间重建的按钮（每 2 秒 SSE 帧都会重建表格）：查 actBusy 建成禁用 + 处理中，忙碌态不被冲掉。
    // / A button rebuilt mid-busy (tables rebuild with every 2s SSE frame): actBusy builds it disabled at
    // "working", the busy state survives the rebuild.
    const rebuilt = api.opButton("清除", () => {}, PATH);
    expect(rebuilt.disabled).toBe(true);
    expect(rebuilt.textContent).toBe("处理中…");
    // 没在进行中的路径照旧可点。 / A path not in flight stays clickable.
    const idle = api.opButton("清除", () => {}, "/api/limits/clear/opus");
    expect(idle.disabled).toBe(false);
    expect(idle.textContent).toBe("清除");

    // 成功返回：卡片里 p.act-note 写结果（t-ok + act-show，就近可见）、顶部 action-msg 照旧、actBusy 删账、
    // 重画、按钮解禁。 / The success return: the card's p.act-note carries the result (t-ok + act-show,
    // visible beside the button), the top action-msg keeps it too, actBusy drops, the view redraws and the
    // button un-busies.
    postBody = { ok: true, message: "已清掉档案 glm 的限额记录" };
    await flush();
    expect(fetchCalls).toEqual(["/api/nonce", PATH]);
    const msg = el("action-msg");
    expect(msg.textContent).toBe("已清掉档案 glm 的限额记录");
    const note = card.querySelector("p.act-note")!;
    expect(note).not.toBeNull();
    expect(note.textContent).toBe("已清掉档案 glm 的限额记录");
    expect(note.className).toBe("act-note t-ok act-show");
    expect(Object.keys(actBusy)).toHaveLength(0);
    expect(btn.disabled).toBe(false);
    expect(shows).toHaveLength(1);
    expect(shows[0]).toBe(LAST);
    // 淡出定时器已挂上。 / The fade timer is armed.
    expect(clock).toHaveLength(1);

    // 到点淡出 + 藏行（两跳一口气跑完）。 / On expiry the fade fires and the line hides (both hops in one go).
    runClock();
    expect(note.className).toBe("act-note t-ok");
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe("");

    // 失败返回（ok:false）：t-action 分色，文案照写。 / A failed return (ok:false): t-action, copy as is.
    click(btn);
    postBody = { ok: false, message: "没找到这张交付" };
    await flush();
    const note2 = card.querySelector("p.act-note")!;
    expect(note2.textContent).toBe("没找到这张交付");
    expect(note2.className).toBe("act-note t-action act-show");
    expect(msg.textContent).toBe("没找到这张交付");
    expect(Object.keys(actBusy)).toHaveLength(0);
    expect(clock).toHaveLength(1);
    runClock();

    // 网络错：也解忙、也就近写失败文案——不解忙按钮会一直禁用。 / A network error un-busies too and writes the
    // failure copy beside the button — without it the button would stay disabled forever.
    postReject = true;
    click(btn);
    await flush();
    const note3 = card.querySelector("p.act-note")!;
    expect(note3.textContent).toBe("操作失败，稍后再试。");
    expect(note3.className).toBe("act-note t-action act-show");
    expect(msg.textContent).toBe("操作失败，稍后再试。");
    expect(Object.keys(actBusy)).toHaveLength(0);
    expect(btn.disabled).toBe(false);
    expect(shows).toHaveLength(3);
    runClock();

    // 重复点击重置淡出定时器：两次写完只有一条定时器在队、文案是后一条。 / A repeat click resets the fade
    // timer: after two writes only one timer sits in the queue and the copy is the later one.
    postReject = false;
    postBody = { ok: true, message: "一" };
    click(btn);
    await flush();
    postBody = { ok: true, message: "二" };
    click(btn);
    await flush();
    expect(card.querySelector("p.act-note")!.textContent).toBe("二");
    expect(clock).toHaveLength(1);
    // 没有卡片可挂（按钮不在卡里）时只留顶部一行，不抛错；这颗常驻按钮（清除全部，不在 show 的重画范围）
    // 的文案也要还原——忙碌改写「处理中…」后必须亲手放回原字。 / With no card to hang on (the button outside
    // one) only the top line stays, no throw; the resident button's label (clear-all, outside show's redraw)
    // must be restored too — once busy rewrote it to "working" only action puts the original text back.
    const free = new FakeEl();
    free.textContent = "清除全部";
    api.action("/api/limits/clear", "清除全部限额记录？", free);
    expect(free.disabled).toBe(true);
    expect(free.textContent).toBe("处理中…");
    postBody = { ok: true, message: "已清掉全部限额记录" };
    await flush();
    expect(msg.textContent).toBe("已清掉全部限额记录");
    expect(Object.keys(actBusy)).toHaveLength(0);
    expect(free.disabled).toBe(false);
    expect(free.textContent).toBe("清除全部");
  });

  it("外壳骨架：左导航八项、主区八个路由区块、状态条五项和主题按钮（#1005 验收标准 1、3，#1303 加看板，#1322 加工厂）", () => {
    const page = consolePage();
    // 导航八个入口和主区八个区块一一对应。 / Eight nav entries map one-to-one onto eight main-area sections.
    for (const r of ["overview", "issues", "deps", "board", "trends", "factory", "infra", "settings"]) {
      expect(page).toContain(`<a href="#/${r}" data-route="${r}">`);
      expect(page).toContain(`id="route-${r}"`);
    }
    expect(page).toContain('addEventListener("hashchange", route)');
    // 认不出的 hash 回总览。 / An unknown hash falls back to the overview.
    expect(page).toContain('ROUTES.indexOf(h) >= 0 ? h : "overview"');
    // hash 为空（302 跳回 / 后）时用 replaceState 补写 #/overview，不多一条历史记录。 / With an empty hash (after the
    // 302 back to /) replaceState fills in #/overview without adding a history entry.
    expect(page).toContain('if (location.hash === "" || location.hash === "#") history.replaceState(null, "", "#/overview");');
    // 状态条：控制器、运行中 N/max、限额、刷新于 N 秒前（仅断开或超 5 秒未推送时显示）、SSE，加主题按钮。 / The strip:
    // the controller, running N/max, limits, refreshed-N-seconds-ago (shown only while disconnected or stale past 5s),
    // SSE — plus the theme button.
    for (const id of ["strip", "stat-controller", "stat-running", "run-count", "run-max", "stat-limits", "limits-stat", "stat-ago", "ago", "stat-sse", "sse", "theme-btn"]) {
      expect(page).toContain(`id="${id}"`);
    }
    expect(page).toContain("setInterval(tickAgo, 1000)");
    expect(page).toContain("sandpipe-theme");
    expect(page).toContain("sseState(true)");
    expect(page).toContain("sseState(false)");
    // 总览默认显示，其余七页先藏起来。 / The overview shows by default; the other seven pages start hidden.
    expect(page).toContain('<section data-route="overview" id="route-overview">');
    for (const r of ["issues", "deps", "board", "trends", "factory", "infra", "settings"]) expect(page).toContain(`<section data-route="${r}" id="route-${r}" hidden>`);
  });

  it("运行环境页「沙箱与服务」卡片（#1121）：两张表 + 状态行加空状态的骨架、if-env-* 隐藏文案中英齐、进路由才按需拉 /api/infra（seq + 可见路由双守卫），新脚本不碰 innerHTML", () => {
    const page = consolePage();
    // 卡片骨架：执行槽位那张卡之后（同一路由区块内）。 / The card skeleton: after the execution-slots card (inside the same route section).
    expect(page).toContain('<section class="card" id="infra-env-card">');
    for (const id of ["infra-env-status", "infra-env-none", "infra-sbx-table", "infra-svc-table"]) {
      expect(page).toContain(`id="${id}"`);
    }
    // 隐藏文案 span（中文页面原文）；表头 span 照 head() 的取法。 / The hidden copy spans (the zh page's exact text); header spans follow head()'s lookup.
    for (const [id, text] of [
      ["if-env-backend", "后端 {b}"],
      ["if-env-running", "在跑交付 {n}"],
      ["if-env-unknown", "未知：{r}"],
      ["if-env-nonissue", "非议题沙箱"],
      ["if-env-nohealth", "未配置健康检查"],
      ["if-env-none", "本仓库现在没有沙箱或服务容器"],
      ["if-env-loadfail", "加载失败"],
      ["if-env-custom", "自定义"],
      ["if-env-b-unknown", "未知"],
      ["if-env-stale", "遗留"],
      ["if-env-stalewt", "遗留 worktree"],
      ["if-env-wtunknown", "未知：{r}"],
      ["h-ie-issue", "议题"],
      ["h-ie-status", "状态"],
      ["h-ie-dur", "运行时长"],
      ["h-ie-name", "名称"],
      ["h-ie-health", "健康"],
    ] as const) {
      expect(page).toContain(`<span id="${id}" hidden>${text}</span>`);
    }
    // INFRA 对象带上对应键。 / The INFRA object carries the matching keys.
    expect(page).toContain('envBackend: label("if-env-backend")');
    expect(page).toContain('envNoHealth: label("if-env-nohealth")');
    expect(page).toContain('envStale: label("if-env-stale")');
    expect(page).toContain('envStaleWt: label("if-env-stalewt")');
    expect(page).toContain('envWtUnknown: label("if-env-wtunknown")');
    // 按需拉取 + 递增序号 + 可见路由双守卫。 / The on-demand fetch with the rising sequence plus the visible-route guard.
    expect(page).toContain('if (key === "infra") loadInfra();');
    expect(page).toContain("var infraEnvSeq = 0;");
    expect(page).toContain('fetch("/api/infra")');
    expect(page).toContain('if (seq !== infraEnvSeq || visibleRoute !== "route-infra") return;');
    // 新画的整段脚本不碰 innerHTML（loadInfra + renderInfraEnv 落在 renderInfra 与 show 之间）。 / The newly drawn script never touches innerHTML (loadInfra + renderInfraEnv sit between renderInfra and show).
    const fn = page.slice(page.indexOf("var infraEnvSeq = 0;"), page.indexOf("function show(snap)"));
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).not.toContain("innerHTML");
    // 英文页面的同款文案。 / The en page's matching copy.
    setTermLanguage("en", {});
    const en = consolePage();
    expect(en).toContain('<span id="if-env-nohealth" hidden>No health check configured</span>');
    expect(en).toContain('<span id="if-env-nonissue" hidden>Not an issue sandbox</span>');
    expect(en).toContain('<span id="if-env-loadfail" hidden>Failed to load</span>');
    expect(en).toContain('<span id="if-env-stale" hidden>Leftover</span>');
    expect(en).toContain('<span id="if-env-stalewt" hidden>Leftover worktrees</span>');
    expect(en).toContain('<span id="if-env-wtunknown" hidden>Unknown: {r}</span>');
    expect(en).toContain("<h2>Sandboxes and services</h2>");
    setTermLanguage("zh", {});
  });

  it("执行槽位的遗留记录格子（#1138 加 #1161）：if-stale / if-stale-restarted 中英文案齐、INFRA 带 stale 与 staleRestarted、样式 slot-stale 灰字；infraStaleCell 按服务端判好的 staleReason 二选一，renderInfra 画完在跑格子后画 stale，空格子数与空槽判断扣掉遗留个数，遗留判定只在服务端（页面不算 24 小时、不比对 owner）", () => {
    const page = consolePage();
    expect(page).toContain('<span id="if-stale" hidden>上次记录 #{n} · 控制器不在线</span>');
    expect(page).toContain('<span id="if-stale-restarted" hidden>遗留 #{n}（控制器已重启）</span>');
    expect(page).toContain('stale: label("if-stale")');
    expect(page).toContain('staleRestarted: label("if-stale-restarted")');
    expect(consoleStyle()).toContain(".slot-stale { color:var(--muted); }");
    const fn = page.slice(page.indexOf("function renderInfra(snap)"), page.indexOf("var infraEnvSeq = 0;"));
    expect(fn.length).toBeGreaterThan(0);
    // 在跑格子在前、遗留格子（infraStaleCell）随后，空格子按 busy + stale 扣减且不小于 0；空槽判断同口径。
    // / Running cells first, leftover cells (infraStaleCell) after; empty cells subtract busy + stale, never
    // below zero; the why-empty judgment takes the same count.
    expect(fn).toContain("var stale = snap.stale || [];");
    expect(fn.indexOf("infraStaleCell(stale[j])")).toBeGreaterThan(fn.indexOf("infraBusyCell(live["));
    expect(fn).toContain("Math.max(0, count - busy - stale.length)");
    expect(fn).toContain("count === 0 || count > busy + stale.length");
    // 文案按 staleReason 二选一（#1161）：页面只挑键，不自己判（infraStaleCell 在 renderInfra 之前的切片里）。
    // / The copy picks by staleReason (#1161): the page only chooses the key, never judges itself (infraStaleCell
    // sits in its own slice, ahead of renderInfra).
    const cell = page.slice(page.indexOf("function infraStaleCell(r)"), page.indexOf("function renderInfra(snap)"));
    expect(cell).toContain('r.staleReason === "restarted" ? INFRA.staleRestarted : INFRA.stale');
    expect(cell).not.toContain("innerHTML");
    // 遗留判定只在服务端：渲染函数自己不解析时刻、不碰 innerHTML（ADR 0018 / 0020）。
    // / The leftover judgment is server-side only: the render function parses no times and never touches
    // innerHTML (ADR 0018 / 0020).
    expect(fn).not.toContain("Date.parse");
    expect(fn).not.toContain("innerHTML");
    // 英文页面的同款文案。 / The en page's matching copy.
    setTermLanguage("en", {});
    const en = consolePage();
    expect(en).toContain('<span id="if-stale" hidden>Last record #{n} · controller offline</span>');
    expect(en).toContain('<span id="if-stale-restarted" hidden>Leftover #{n} (controller restarted)</span>');
    setTermLanguage("zh", {});
  });

  it("等 CI 拆分与超额提示（#1155 评审决定）：if-gate-queued / if-ci-wait / if-ci-strip / if-over 中英文案齐、INFRA 带 gateQueued / ciWait / ciWaitStrip / over、骨架带 infra-over 与 run-ci；renderInfra 按 slotState 分三路（gate-queued 占槽位、灰格子排占用格后；ci-waiting 灰格子排整页最后、不占空格子数），超额提示照 infra.over 显隐；renderStrip 的在跑数读 infra.busy、max 读 infra.max、等 CI 数读 infra.ciWaiting，拆分判断不进页面（切片无 Date.parse）", () => {
    const page = consolePage();
    expect(page).toContain('<span id="if-gate-queued" hidden>排队等门槛</span>');
    expect(page).toContain('<span id="if-ci-wait" hidden>等 CI（不占空位）</span>');
    expect(page).toContain('<span id="if-ci-strip" hidden>等 CI {n}</span>');
    expect(page).toContain('<span id="if-over" hidden>占槽位 {n} 个，超过最大并行数 {max}</span>');
    expect(page).toContain('gateQueued: label("if-gate-queued")');
    expect(page).toContain('ciWait: label("if-ci-wait")');
    expect(page).toContain('ciWaitStrip: label("if-ci-strip")');
    expect(page).toContain('over: label("if-over")');
    expect(page).toContain('<p class="lease t-warn" id="infra-over" hidden></p>');
    expect(page).toContain('<span class="lease" id="run-ci" hidden></span>');
    // 浏览器验收：.lease 排在 .t-warn 之后、同优先级会压掉琥珀色，超额提示要用 id 选择器显式取 --warn。
    // Browser check: .lease follows .t-warn at equal specificity and would win, so the over note takes --warn via its id.
    expect(consoleStyle()).toContain("#infra-over { color:var(--warn); }");
    expect(consoleStyle()).toContain(".slot-stale { color:var(--muted); }");
    const fn = page.slice(page.indexOf("function renderInfra(snap)"), page.indexOf("var infraEnvSeq = 0;"));
    // 上限照 maxParallel：不再 Math.max(max, running.length)。 / The cap shows maxParallel: no more
    // Math.max(max, running.length).
    expect(fn).not.toContain("Math.max(max, running.length)");
    // 等 CI 读服务端的 infra.ciWaiting：在跑格子跳过它们；gate-queued 占槽位排占用格后，等 CI 的按 running 顺序
    // 排整页最后；空格子数只扣占用 + 遗留（等 CI 的不扣）。 / CI-waiting reads the server's infra.ciWaiting:
    // running cells skip them; gate-queued holds a slot and follows the occupied cells; the CI-waiting ones draw
    // last in running's order, and empty cells subtract only occupied + leftover (never the CI-waiting ones).
    expect(fn).toContain("infra.ciWaiting");
    expect(fn).toContain('running[i].slotState === "gate-queued"');
    expect(fn.indexOf("infraHoldCell(queued[q]")).toBeGreaterThan(fn.indexOf("infraBusyCell(live["));
    expect(fn.indexOf("infraHoldCell(running[w]")).toBeGreaterThan(fn.indexOf("infraStaleCell(stale[j])"));
    // 「整页最后」连空闲格子也排在前面（浏览器验收：空闲格子曾排在等 CI 之后）。 / "Very last" means after the
    // idle cells too (browser check: idle cells used to follow the CI-waiting ones).
    expect(fn.indexOf("infraHoldCell(running[w]")).toBeGreaterThan(fn.indexOf('empty.className = "slot slot-empty"'));
    expect(fn).toContain("Math.max(0, count - busy - stale.length)");
    // 超额提示照服务端算好的 infra.over 显隐（页面不重算）。 / The over note shows and hides by the server's
    // infra.over (never recomputed here).
    expect(fn).toContain("infra.over");
    // 等 CI 与超额判断都在服务端：渲染切片不解析时刻。 / Both the CI-waiting and over judgments are
    // server-side: the render slice parses no times.
    expect(fn).not.toContain("Date.parse");
    // 顶栏在跑数读 infra.busy（快照缺 infra 时回退 running 总数），max 读 infra.max，等 CI 数读 infra.ciWaiting。
    // / The strip's running count reads infra.busy (falling back to the raw running count without an infra field),
    // max reads infra.max, the CI-waiting count reads infra.ciWaiting.
    const strip = page.slice(page.indexOf("function renderStrip"), page.indexOf("function tickAgo"));
    expect(strip).toContain("infra.busy");
    expect(strip).toContain("infra.max");
    expect(strip).toContain("infra.ciWaiting");
    expect(strip).toContain("infra.over");
    // 英文页面的同款文案。 / The en page's matching copy.
    setTermLanguage("en", {});
    const en = consolePage();
    expect(en).toContain('<span id="if-gate-queued" hidden>Queued for the gate</span>');
    expect(en).toContain('<span id="if-ci-wait" hidden>Waiting for CI (no slot)</span>');
    expect(en).toContain('<span id="if-ci-strip" hidden>Waiting for CI {n}</span>');
    expect(en).toContain('<span id="if-over" hidden>{n} slots taken, above max parallelism {max}</span>');
    setTermLanguage("zh", {});
  });

  it("「沙箱与服务」远端后端提示（#1123）：骨架带 infra-env-remote、if-env-remote 中英文案齐、INFRA 带 envRemote；renderInfraEnv 非 Podman 分支填文案取消 hidden，未知块与 Podman 路径都把它藏回去", () => {
    const page = consolePage();
    // 提示行紧挨空状态（同一张卡片里，状态行之下）。 / The note line sits next to the empty state (same card, under the status line).
    expect(page).toContain('<p class="lease card-empty" id="infra-env-none" hidden></p>\n<p class="lease card-empty" id="infra-env-remote" hidden></p>');
    expect(page).toContain('<span id="if-env-remote" hidden>远端沙箱详情暂不显示</span>');
    expect(page).toContain('envRemote: label("if-env-remote")');
    const fn = page.slice(page.indexOf("function renderInfraEnv(data)"), page.indexOf("function show(snap)"));
    // 非 Podman 分支：先填文案再取消 hidden。 / The non-Podman branch: fill the copy first, then unhide.
    expect(fn).toContain("remoteEl.textContent = INFRA.envRemote;");
    expect(fn.indexOf("remoteEl.textContent = INFRA.envRemote;")).toBeLessThan(fn.indexOf("remoteEl.hidden = false;"));
    // 未知块与非 Podman 之外（Podman 继续）的两条路都藏回去（各一次）。 / Both the unknown block and the beyond-the-early-return (Podman continues) path hide it again (once each).
    expect(fn.split("remoteEl.hidden = true;").length - 1).toBe(2);
    expect(fn).not.toContain("innerHTML");
    // 英文页面的同款文案。 / The en page's matching copy.
    setTermLanguage("en", {});
    const en = consolePage();
    expect(en).toContain('<span id="if-env-remote" hidden>Remote sandbox details are not shown yet</span>');
    expect(en).toContain('<p class="lease card-empty" id="infra-env-remote" hidden></p>');
    setTermLanguage("zh", {});
  });

  it("运行环境页 CI 卡片（#1126）：卡片骨架与刷新按钮、if-ci-* / h-ic-* 隐藏文案中英齐、INFRA 带 ci 键；只在进 #/infra 时拉 /api/infra/ci（seq + 可见路由双守卫），刷新带 refresh=1、拉取期间按钮禁用，新脚本不碰 innerHTML", () => {
    const page = consolePage();
    // 卡片骨架：沙箱与服务那张卡之后（同一路由区块内），卡头是标题与刷新按钮。 / The card skeleton: after the
    // sandboxes-and-services card (inside the same route section), the head carrying the title and the refresh button.
    expect(page).toContain('<section class="card" id="infra-ci-card">');
    expect(page).toContain('<div class="card-head"><h2>CI</h2><button type="button" class="btn-ghost" id="infra-ci-refresh">刷新</button></div>');
    for (const id of ["infra-ci-off", "infra-ci-status", "infra-ci-table", "infra-ci-pending", "infra-ci-note"]) {
      expect(page).toContain(`id="${id}"`);
    }
    // off 行与 unknown 状态行同一缩进（都只用 lease，不带 card-empty 的额外内边距；浏览器验收观察）。 / The off line
    // and the unknown status line share one indent (both lease only, without card-empty's extra padding; a
    // browser-check observation).
    expect(page).toContain('<p class="lease" id="infra-ci-off" hidden></p>');
    expect(page).toContain('<p class="lease" id="infra-ci-status" hidden></p>');
    // 隐藏文案 span（中文页面原文）；表头 span 照 head() 的取法。 / The hidden copy spans (the zh page's exact text); header spans follow head()'s lookup.
    for (const [id, text] of [
      ["if-ci-fetchfail", "查 CI 状态失败"],
      ["if-ci-checkfail", "查检查失败"],
      ["if-ci-runnerfail", "查 Runner 失败"],
      ["if-ci-pendingfail", "查排队 job 失败"],
      ["if-ci-wait-unknown", "等待时长未知"],
      ["if-ci-warn", "可能是 Actions 并发或额度满了"],
      ["if-ci-off", "本项目合并不等 CI"],
      ["if-ci-pending", "排队中 job：{n}"],
      ["if-ci-atleast", "至少 {n}"],
      ["if-ci-truncated", "PR 列表可能不完整"],
      ["if-ci-nopr", "没有开着的 sandcastle/ PR"],
      ["if-ci-norunner", "没有 Runner"],
      ["if-ci-t-project", "项目"],
      ["if-ci-t-group", "群组"],
      ["if-ci-t-instance", "共享"],
      ["if-ci-online", "在线"],
      ["if-ci-paused", "已暂停"],
      ["if-ci-offline", "离线"],
      ["if-ci-tag-yes", "带 sandpipe 标签"],
      ["if-ci-tag-no", "不带"],
      ["h-ic-pr", "PR"],
      ["h-ic-branch", "分支"],
      ["h-ic-queued", "排队"],
      ["h-ic-running", "运行中"],
      ["h-ic-failed", "失败"],
      ["h-ic-passed", "通过"],
      ["h-ic-wait", "已等"],
      ["h-ic-runner", "Runner"],
      ["h-ic-type", "类型"],
      ["h-ic-state", "状态"],
      ["h-ic-tag", "sandpipe 标签"],
    ] as const) {
      expect(page).toContain(`<span id="${id}" hidden>${text}</span>`);
    }
    // INFRA 对象带上对应键。 / The INFRA object carries the matching keys.
    expect(page).toContain('ciFetchFail: label("if-ci-fetchfail")');
    expect(page).toContain('ciCheckFail: label("if-ci-checkfail")');
    expect(page).toContain('ciRunnerFail: label("if-ci-runnerfail")');
    expect(page).toContain('ciPendingFail: label("if-ci-pendingfail")');
    expect(page).toContain('ciWaitUnknown: label("if-ci-wait-unknown")');
    expect(page).toContain('ciWarn: label("if-ci-warn")');
    expect(page).toContain('ciOff: label("if-ci-off")');
    expect(page).toContain('ciAtLeast: label("if-ci-atleast")');
    expect(page).toContain('ciTruncated: label("if-ci-truncated")');
    // 只在进路由时拉（loadInfraCi 只出现定义与路由钩子两次，不进 SSE 轮询）；刷新带 ?refresh=1；按钮拉取期间
    // 禁用、先禁再发；序号 + 可见路由双守卫照 loadTrends。 / Fetched only on route entry (loadInfraCi shows up
    // in exactly three places — its definition, the route hook and the refresh button — never inside the SSE loop); refresh carries ?refresh=1;
    // the button disables while fetching, disabled before the request goes out; the sequence plus the
    // visible-route guard follow loadTrends.
    expect(page).toContain('if (key === "infra") loadInfraCi(false);');
    // 「刷新」按钮绑了点击：点一下调 loadInfraCi(true)（定义、路由钩子、点击绑定共三处）。 / The "refresh"
    // button has a click handler calling loadInfraCi(true) (definition, route hook, click binding: three in all).
    expect(page).toContain('document.getElementById("infra-ci-refresh").addEventListener("click", function () { loadInfraCi(true); });');
    expect(page.split("loadInfraCi").length - 1).toBe(3);
    expect(page).toContain("var infraCiSeq = 0;");
    expect(page).toContain('fetch("/api/infra/ci"');
    expect(page).toContain('"?refresh=1"');
    expect(page).toContain("if (seq !== infraCiSeq || visibleRoute !== \"route-infra\") return;");
    expect(page.indexOf("btn.disabled = true;")).toBeGreaterThan(-1);
    expect(page.indexOf("btn.disabled = true;")).toBeLessThan(page.indexOf('fetch("/api/infra/ci"'));
    // 两处原是 CI 刷新按钮的解禁，#1241 的 action() 完成后解禁按钮再加一处，#1331 的 lessonPost 同款流程再加一处。
    // Two were originally the CI refresh button's re-enable; #1241's action() adds one more after finishing, and
    // #1331's lessonPost adds one more with the same flow.
    expect(page.split("btn.disabled = false;").length - 1).toBe(4);
    // 新画的整段脚本不碰 innerHTML（loadInfraCi + renderInfraCi 落在 renderInfraEnv 之后、show 之前）。
    // The newly drawn script never touches innerHTML (loadInfraCi + renderInfraCi sit after renderInfraEnv,
    // before show).
    const fn = page.slice(page.indexOf("var infraCiSeq = 0;"), page.indexOf("function show(snap)"));
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).not.toContain("innerHTML");
    // 英文页面的同款文案。 / The en page's matching copy.
    setTermLanguage("en", {});
    const en = consolePage();
    expect(en).toContain('<div class="card-head"><h2>CI</h2><button type="button" class="btn-ghost" id="infra-ci-refresh">Refresh</button></div>');
    expect(en).toContain('<span id="if-ci-fetchfail" hidden>CI status lookup failed</span>');
    expect(en).toContain('<span id="if-ci-checkfail" hidden>Check lookup failed</span>');
    expect(en).toContain('<span id="if-ci-runnerfail" hidden>Runner lookup failed</span>');
    expect(en).toContain('<span id="if-ci-pendingfail" hidden>Pending-jobs lookup failed</span>');
    expect(en).toContain('<span id="if-ci-wait-unknown" hidden>Wait unknown</span>');
    expect(en).toContain('<span id="if-ci-warn" hidden>Possibly Actions concurrency or a full quota</span>');
    expect(en).toContain('<span id="if-ci-off" hidden>CI is not a merge gate in this project</span>');
    expect(en).toContain('<span id="if-ci-pending" hidden>Pending jobs: {n}</span>');
    expect(en).toContain('<span id="if-ci-atleast" hidden>at least {n}</span>');
    expect(en).toContain('<span id="if-ci-truncated" hidden>The PR list may be incomplete</span>');
    expect(en).toContain('<span id="if-ci-t-instance" hidden>Shared</span>');
    expect(en).toContain('<span id="if-ci-paused" hidden>Paused</span>');
    expect(en).toContain('<span id="if-ci-tag-yes" hidden>tagged sandpipe</span>');
    expect(en).toContain('<span id="h-ic-branch" hidden>Branch</span>');
    expect(en).toContain('<span id="h-ic-wait" hidden>Waited</span>');
    setTermLanguage("zh", {});
  });

  it("运行环境页 CI 卡片绘制（#1126）：off / unknown 整块换一行结论、GitHub 表七列（计数右对齐、等待时长按 N 分 M 秒、warn 行标黄带 ⚠ 小标、单条 PR 查不了整行「查检查失败」）、GitLab 表 Runner 三态与 sandpipe 标签、排队 job 行独立 fail-closed——四处查不了的正文只有本地化说明、原因只进 title（#1230 评审）", () => {
    const page = consolePage();
    const fn = page.slice(page.indexOf("var infraCiSeq = 0;"), page.indexOf("function show(snap)"));
    expect(fn.length).toBeGreaterThan(0);
    // off 一行结论；unknown（与认不出的 kind）走状态行只写「查 CI 状态失败」，原因（含 gh 原始报错）只进
    // title——整段 CI 绘制不再有把原因拼进正文的 ciUnknown。 / off is one verdict line; unknown (and an
    // unrecognized kind) takes the status line reading only the localized "CI status lookup failed", the reason
    // (raw gh error included) living in the title — no ciUnknown left interpolating a reason into a body.
    expect(fn).toContain("offEl.textContent = INFRA.ciOff;");
    expect(fn).toContain('kind === "unknown" && typeof data.reason === "string" && data.reason !== "" ? data.reason : ""');
    expect(fn).not.toContain("INFRA.ciUnknown");
    // GitHub：七列表头，计数列右对齐（复用用量表的 num）；等待时长统一走 dur（#1145），取不到写
    // 「等待时长未知」；warn 行整行 ci-warn、等待格带 ⚠ 小标；单条 PR 查不了整行「未知」带原因。 / GitHub: a
    // seven-column head, count columns right-aligned (the usage table's num reused); the wait rides the shared
    // dur (#1145), unreadable reading "wait unknown"; a warn row takes ci-warn whole with the ⚠ mark on the
    // wait cell; an unqueryable PR reads unknown whole with its reason.
    expect(fn).toContain('head(tbl, ["h-ic-pr", "h-ic-branch", "h-ic-queued", "h-ic-running", "h-ic-failed", "h-ic-passed", "h-ic-wait"], ["", "", "num", "num", "num", "num", "num"])');
    expect(fn).toContain("return dur(sec * 1000);");
    expect(fn).toContain("return INFRA.ciWaitUnknown;");
    expect(fn).toContain('tbl.lastChild.className = "ci-warn";');
    expect(fn).toContain('tag: o.warn === true ? "⚠ " + INFRA.ciWarn : ""');
    expect(fn).toContain('{ text: INFRA.ciCheckFail, span: 5, title: un }');
    expect(fn).toContain("noteEl.textContent = INFRA.ciTruncated;");
    // GitLab：Runner 表（类型 / 状态 / sandpipe 标签，两半各自 fail-closed），排队 job 行写条数或「至少 N」。
    // GitLab: the runner table (type / state / sandpipe tag, both halves failing closed on their own), the
    // pending-jobs line carrying the count or "at least N".
    expect(fn).toContain('head(tbl, ["h-ic-runner", "h-ic-type", "h-ic-state", "h-ic-tag"])');
    expect(fn).toContain("if (rn.paused === true) return INFRA.ciPaused;");
    expect(fn).toContain("if (rn.online === true) return INFRA.ciOnline;");
    expect(fn).toContain("return INFRA.ciOffline;");
    expect(fn).toContain('rn.sandpipe === true ? INFRA.ciTagYes : INFRA.ciTagNo');
    expect(fn).toContain('INFRA.ciAtLeast.split("{n}")');
    expect(fn).not.toContain("innerHTML");
  });

  // 抠 CI 绘制函数出来配桩真跑（#1126）：off / unknown 整行、GitHub warn 行与查不了行、GitLab Runner 行与排队
  // job 行、等待时长边界；四处查不了的正文只有本地化说明、原因（gh / glab 原始报错）只在 title（#1230 评审），
  // 全程只碰 textContent / title。 / The CI drawing functions are lifted out with stubs and really run (#1126):
  // the off / unknown whole lines, the GitHub warn and unqueryable rows, the GitLab runner and pending-jobs
  // lines, and the wait boundaries; all four look-up failures keep the raw gh / glab error off the body and in
  // the title alone (#1230's review) — textContent / title only, throughout.
  it("运行环境页 CI 卡片绘制真跑（#1126）：warn 行整行 ci-warn、等待格「11 分 0 秒」带 ⚠ 小标、单条 PR 查不了整行「查检查失败」与坏行 fail-visible、GitLab Runner 三态与排队 job「至少 N」、等待时长人话边界——查不了的原文只在 title（#1230 评审）", () => {
    const page = consolePage();
    const lift = (name: string) => {
      const at = page.indexOf(`function ${name}(`);
      expect(at, name).toBeGreaterThan(0);
      return page.slice(at, page.indexOf("\n}\n", at) + 3);
    };
    class FakeEl {
      kids: FakeEl[] = [];
      #text = "";
      className = "";
      hidden = true;
      lastChild: FakeEl | null = null;
      colSpan = 0;
      // title 悬停提示照真 DOM：赋值存下来供断言（row() 与正文分支都走它）。 / The hover title follows the real
      // DOM: assignment keeps it for the assertions (row() and the body branches both write it).
      title = "";
      // textContent 照真 DOM 语义：赋值先清空子节点（否则重画时行会越叠越多）。 / textContent follows real DOM
      // semantics: assignment clears the children first (otherwise redraws pile rows up).
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.kids = [];
        this.lastChild = null;
        this.#text = v;
      }
      appendChild(c: FakeEl): void {
        this.kids.push(c);
        this.lastChild = c;
      }
    }
    const els = new Map<string, FakeEl>();
    const doc = {
      getElementById: (id: string): FakeEl => {
        let e = els.get(id);
        if (!e) {
          e = new FakeEl();
          els.set(id, e);
        }
        return e;
      },
      createElement: (): FakeEl => new FakeEl(),
    };
    const el = (id: string): FakeEl => doc.getElementById(id);
    // INFRA 文案照页面隐藏 span 的中文原样给桩（{r} / {n} 占位符也在）。 / The INFRA copy stubs carry the page
    // hidden spans' Chinese text verbatim ({r} / {n} placeholders included).
    const INFRA = {
      ciFetchFail: "查 CI 状态失败",
      ciCheckFail: "查检查失败",
      ciRunnerFail: "查 Runner 失败",
      ciPendingFail: "查排队 job 失败",
      ciWaitUnknown: "等待时长未知",
      ciWarn: "可能是 Actions 并发或额度满了",
      ciOff: "本项目合并不等 CI",
      ciPending: "排队中 job：{n}",
      ciAtLeast: "至少 {n}",
      ciTruncated: "PR 列表可能不完整",
      ciNoPr: "没有开着的 sandcastle/ PR",
      ciNoRunner: "没有 Runner",
      ciTProject: "项目",
      ciTGroup: "群组",
      ciTInstance: "共享",
      ciOnline: "在线",
      ciPaused: "已暂停",
      ciOffline: "离线",
      ciTagYes: "带 sandpipe 标签",
      ciTagNo: "不带 sandpipe 标签",
      envBUnknown: "未知",
      envLoadFail: "加载失败",
    };
    const HEADS: Record<string, string> = {
      "h-ic-pr": "PR",
      "h-ic-branch": "分支",
      "h-ic-queued": "排队",
      "h-ic-running": "运行中",
      "h-ic-failed": "失败",
      "h-ic-passed": "通过",
      "h-ic-wait": "已等",
      "h-ic-runner": "Runner",
      "h-ic-type": "类型",
      "h-ic-state": "状态",
      "h-ic-tag": "sandpipe 标签",
    };
    const api = new Function(
      "document", "label", "INFRA", "UNITS", "LANG",
      lift("dur") + "\n" + lift("head") + "\n" + lift("row") + "\n" + lift("ciWait") + "\n" + lift("ciNum") + "\n" +
        lift("ciRunnerType") + "\n" + lift("ciRunnerState") + "\n" + lift("renderInfraCi") +
        "\nreturn { renderInfraCi: renderInfraCi, ciWait: ciWait, ciNum: ciNum };",
    )(doc, (id: string) => HEADS[id] ?? "", INFRA, { m: "分", s: "秒" }, "zh") as {
      renderInfraCi(data: unknown): void;
      ciWait(sec: unknown): string;
      ciNum(v: unknown): string;
    };
    // off：整卡换一行结论，表藏起来。 / off: the whole card becomes one verdict line, the table hidden.
    api.renderInfraCi({ kind: "off" });
    expect(el("infra-ci-off").textContent).toBe("本项目合并不等 CI");
    expect(el("infra-ci-off").hidden).toBe(false);
    expect(el("infra-ci-table").hidden).toBe(true);
    // unknown 带原因：正文只写「查 CI 状态失败」、gh 原文只进 title；认不出的 kind 同一行，没有原因就没有
    // title（fail-visible）。 / unknown carries its reason: the body reads only the localized verdict, the raw
    // gh text living in the title alone; an unrecognized kind takes the same line, no title without a reason.
    api.renderInfraCi({ kind: "unknown", reason: "gh: HTTP 502" });
    expect(el("infra-ci-status").textContent).toBe("查 CI 状态失败");
    expect(el("infra-ci-status").title).toBe("gh: HTTP 502");
    api.renderInfraCi({ kind: "wat" });
    expect(el("infra-ci-status").textContent).toBe("查 CI 状态失败");
    expect(el("infra-ci-status").title).toBe("");
    // 等待时长人话边界：600 秒整「10 分 0 秒」，不足一分只写秒，取不到 / 负数写「等待时长未知」；计数取不到
    // 写 —。 / Wait boundaries in words: 600s flat "10 分 0 秒", under a minute seconds only, unreadable /
    // negative reading "wait unknown"; unreadable counts read —.
    expect(api.ciWait(600)).toBe("10 分 0 秒");
    expect(api.ciWait(45)).toBe("45 秒");
    expect(api.ciWait(null)).toBe("等待时长未知");
    expect(api.ciWait(-5)).toBe("等待时长未知");
    expect(api.ciNum(3)).toBe("3");
    expect(api.ciNum(undefined)).toBe("—");
    // GitHub：warn 行整行 ci-warn（等待格「11 分 0 秒」加 ⚠ 小标）、单条 PR 未知整行跨五列、混进的 null 整行
    // 「—」跨六列、截断提示行点亮。 / GitHub: the warn row reads ci-warn whole (the wait cell "11 分 0 秒"
    // with the ⚠ mark), an unqueryable PR one unknown row spanning five, a smuggled null one "—" row spanning
    // six, and the truncation note lights up.
    api.renderInfraCi({
      kind: "github",
      prs: [
        { number: 1126, branch: "sandcastle/issue-1126", queued: 1, failed: 2, passed: 3, oldestQueuedSec: 660, warn: true },
        { number: 777, branch: "x", unknown: { reason: "gh pr checks 777: boom" } },
        null,
      ],
      truncated: true,
    });
    const tbl = el("infra-ci-table");
    expect(tbl.hidden).toBe(false);
    expect(tbl.kids).toHaveLength(4);
    const headRow = tbl.kids[0] as FakeEl;
    expect(headRow.kids).toHaveLength(7);
    expect((headRow.kids[6] as FakeEl).textContent).toBe("已等");
    expect((headRow.kids[2] as FakeEl).className).toBe("num");
    expect((headRow.kids[1] as FakeEl).className).toBe("");
    const warnRow = tbl.kids[1] as FakeEl;
    expect(warnRow.className).toBe("ci-warn");
    expect(warnRow.kids).toHaveLength(7);
    expect((warnRow.kids[2] as FakeEl).textContent).toBe("1");
    expect((warnRow.kids[3] as FakeEl).textContent).toBe("—");
    expect((warnRow.kids[6] as FakeEl).textContent).toBe("11 分 0 秒");
    expect((warnRow.kids[6] as FakeEl).kids[0]?.className).toBe("stale-tag");
    expect((warnRow.kids[6] as FakeEl).kids[0]?.textContent).toBe("⚠ 可能是 Actions 并发或额度满了");
    const unRow = tbl.kids[2] as FakeEl;
    expect(unRow.kids).toHaveLength(3);
    expect((unRow.kids[2] as FakeEl).textContent).toBe("查检查失败");
    expect((unRow.kids[2] as FakeEl).textContent).not.toContain("boom");
    expect((unRow.kids[2] as FakeEl).title).toBe("gh pr checks 777: boom");
    expect((unRow.kids[2] as FakeEl).colSpan).toBe(5);
    const dashRow = tbl.kids[3] as FakeEl;
    expect((dashRow.kids[1] as FakeEl).textContent).toBe("—");
    expect((dashRow.kids[1] as FakeEl).colSpan).toBe(6);
    expect(el("infra-ci-note").textContent).toBe("PR 列表可能不完整");
    expect(el("infra-ci-note").hidden).toBe(false);
    // 没有排队检查（queued 为 0）时等待格写「—」，不写「等待时长未知」；有排队但时长取不到才写未知。 / With no
    // queued check (queued 0) the wait cell reads "—", not "wait unknown"; only a queued check with an
    // unreadable wait reads unknown.
    api.renderInfraCi({
      kind: "github",
      prs: [
        { number: 1044, branch: "a", queued: 0, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false },
        { number: 1046, branch: "b", queued: 2, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false },
      ],
      truncated: false,
    });
    expect(((el("infra-ci-table").kids[1] as FakeEl).kids[6] as FakeEl).textContent).toBe("—");
    expect(((el("infra-ci-table").kids[2] as FakeEl).kids[6] as FakeEl).textContent).toBe("等待时长未知");
    // 只有运行中的检查（queued 0、running 为正）不再写「—」（#1158 labors 实测「运行中 2」配「已等 —」）：
    // 服务端给不出等待时长时写「等待时长未知」。 / Running-only checks (queued 0, running positive) no longer
    // read "—" (#1158's labors sighting: "running 2" next to "waited —"): with no wait data from the server
    // the cell reads "wait unknown".
    api.renderInfraCi({
      kind: "github",
      prs: [{ number: 1158, branch: "c", queued: 0, running: 2, failed: 0, passed: 0, oldestQueuedSec: null, warn: false }],
      truncated: false,
    });
    expect(((el("infra-ci-table").kids[1] as FakeEl).kids[6] as FakeEl).textContent).toBe("等待时长未知");
    // 空列表走状态行不画表。 / An empty list takes the status line, no table.
    api.renderInfraCi({ kind: "github", prs: [] });
    expect(el("infra-ci-status").textContent).toBe("没有开着的 sandcastle/ PR");
    // GitLab：Runner 行四格（号 / 类型 / 状态 / 标签，暂停优先于在线），排队 job「至少 100」。 / GitLab: the
    // runner rows in four cells (number / type / state / tag, paused outranking online), pending jobs
    // "at least 100".
    api.renderInfraCi({
      kind: "gitlab",
      runners: { ok: true, runners: [
        { id: 9, type: "project", online: true, sandpipe: true },
        { id: 10, type: "group", online: true, paused: true, sandpipe: false },
      ] },
      pending: { ok: true, jobs: 100, atLeast: true },
    });
    const gl = el("infra-ci-table");
    expect(gl.hidden).toBe(false);
    expect((gl.kids[0] as FakeEl).kids).toHaveLength(4);
    const r9 = gl.kids[1] as FakeEl;
    expect(r9.kids).toHaveLength(4);
    expect((r9.kids[0] as FakeEl).textContent).toBe("#9");
    expect((r9.kids[1] as FakeEl).textContent).toBe("项目");
    expect((r9.kids[2] as FakeEl).textContent).toBe("在线");
    expect((r9.kids[3] as FakeEl).textContent).toBe("带 sandpipe 标签");
    const r10 = gl.kids[2] as FakeEl;
    expect((r10.kids[1] as FakeEl).textContent).toBe("群组");
    expect((r10.kids[2] as FakeEl).textContent).toBe("已暂停");
    expect((r10.kids[3] as FakeEl).textContent).toBe("不带 sandpipe 标签");
    expect(el("infra-ci-pending").textContent).toBe("排队中 job：至少 100");
    // runners 半块查不了整行「查 Runner 失败」跨四列、原文只在 title；pending 半块独立 fail-closed（行写
    // 「查排队 job 失败」、原文只在 title）。 / An unqueryable runners half reads the localized "runner lookup
    // failed" whole spanning four with the raw text in the title alone; the pending half fails closed on its
    // own (the line reading "pending-jobs lookup failed", raw text in the title alone).
    api.renderInfraCi({
      kind: "gitlab",
      runners: { ok: false, reason: "gl: HTTP 403" },
      pending: { ok: false, reason: "gl jobs: boom" },
    });
    const fb = el("infra-ci-table");
    expect(fb.kids).toHaveLength(2);
    expect((fb.kids[1] as FakeEl).kids).toHaveLength(1);
    expect(((fb.kids[1] as FakeEl).kids[0] as FakeEl).textContent).toBe("查 Runner 失败");
    expect(((fb.kids[1] as FakeEl).kids[0] as FakeEl).title).toBe("gl: HTTP 403");
    expect(((fb.kids[1] as FakeEl).kids[0] as FakeEl).colSpan).toBe(4);
    expect(el("infra-ci-pending").textContent).toBe("查排队 job 失败");
    expect(el("infra-ci-pending").title).toBe("gl jobs: boom");
    // title 不残留（#1230 评审）：上一轮 unknown / pending 失败挂上的原因，下一轮 github 空列表与 pending
    // 成功重画时必须清掉，原始报错不留在悬停提示上。 / No leftover title (#1230's review): the reason an
    // earlier unknown / failed pending round hung up must be cleared when the next github empty list and
    // successful pending redraw, so no raw error lingers in the hover tip.
    api.renderInfraCi({ kind: "unknown", reason: "gh: HTTP 502" });
    expect(el("infra-ci-status").title).toBe("gh: HTTP 502");
    api.renderInfraCi({ kind: "github", prs: [] });
    expect(el("infra-ci-status").textContent).toBe("没有开着的 sandcastle/ PR");
    expect(el("infra-ci-status").title).toBe("");
    api.renderInfraCi({
      kind: "gitlab",
      runners: { ok: false, reason: "gl: HTTP 403" },
      pending: { ok: false, reason: "gl jobs: boom" },
    });
    expect(el("infra-ci-pending").title).toBe("gl jobs: boom");
    api.renderInfraCi({
      kind: "gitlab",
      runners: { ok: true, runners: [] },
      pending: { ok: true, jobs: 2 },
    });
    expect(el("infra-ci-pending").textContent).toBe("排队中 job：2");
    expect(el("infra-ci-pending").title).toBe("");
    expect(el("infra-ci-note").title).toBe("");
  });

  // 运行环境页沙箱状态翻译、加载中提示与两处时长口径（#1158）：sbxStatus 抠出来配 INFRA 桩真跑——认识的
  // 原值翻文案、没见过的写「未知」（#1230）、空值写 —；加载中提示与两处时长口径用源码锁；中英文案都锁隐藏 span。
  // / The infra page's sandbox status translation, loading hints and two duration wordings (#1158): sbxStatus
  // lifted with an INFRA stub and really run — known values translate, unrecognized ones read "unknown"
  // (#1230), empty ones read —; the loading hints and the two wordings are source-locked; both languages' copy
  // is locked on the hidden spans.
  it("运行环境页沙箱状态翻译、加载中提示与两处时长口径（#1158）", () => {
    const page = consolePage();
    // 中英文案齐：加载中、两处口径、podman State.Status 取值。 / Both languages: loading, the two wordings,
    // the podman State.Status values.
    expect(page).toContain('<span id="if-loading" hidden>加载中…</span>');
    expect(page).toContain('<span id="if-busy-since" hidden>从交付开工算</span>');
    expect(page).toContain('<span id="if-env-since-start" hidden>从沙箱启动算</span>');
    expect(page).toContain('<span id="if-sbx-running" hidden>运行中</span>');
    expect(page).toContain('<span id="if-sbx-exited" hidden>已退出</span>');
    expect(page).toContain('<span id="if-sbx-unknown" hidden>未知</span>');
    expect(page).toContain('loading: label("if-loading")');
    expect(page).toContain('busySince: label("if-busy-since")');
    expect(page).toContain('envSinceStart: label("if-env-since-start")');
    expect(page).toContain('sbxRunning: label("if-sbx-running")');
    // 英文页面的同款文案。 / The en page's matching copy.
    setTermLanguage("en", {});
    const en = consolePage();
    expect(en).toContain('<span id="if-loading" hidden>Loading…</span>');
    expect(en).toContain('<span id="if-busy-since" hidden>Since the delivery started</span>');
    expect(en).toContain('<span id="if-env-since-start" hidden>Since the sandbox started</span>');
    expect(en).toContain('<span id="if-sbx-running" hidden>Running</span>');
    expect(en).toContain('<span id="if-sbx-dead" hidden>Dead</span>');
    setTermLanguage("zh", {});
    // sbxStatus 抠出来真跑（INFRA 桩只给状态键）。 / sbxStatus lifted and really run (the INFRA stub carries
    // only the status keys).
    const at = page.indexOf("function sbxStatus(");
    expect(at).toBeGreaterThan(0);
    const INFRA = {
      sbxCreated: "已创建", sbxRunning: "运行中", sbxPaused: "已暂停", sbxExited: "已退出", sbxStopped: "已停止",
      sbxStopping: "正在停止", sbxRemoving: "正在删除", sbxConfigured: "已配置", sbxInitialized: "已初始化",
      sbxDead: "僵死", sbxUnknown: "未知",
    };
    const sbxStatus = new Function("INFRA", page.slice(at, page.indexOf("\n}\n", at) + 3) + "\nreturn sbxStatus;")(INFRA) as (s: unknown) => string;
    expect(sbxStatus("running")).toBe("运行中");
    expect(sbxStatus("created")).toBe("已创建");
    expect(sbxStatus("dead")).toBe("僵死");
    // 没见过的原始值写「未知」（#1230，原始键名不出现在页面上）；原型链键不撞（无原型表）。
    // / An unrecognized raw value reads "unknown" (#1230, a raw key name never shows on the page);
    // prototype-chain keys never hit (the map is prototype-less).
    expect(sbxStatus("somestate")).toBe("未知");
    expect(sbxStatus("constructor")).toBe("未知");
    expect(sbxStatus("__proto__")).toBe("未知");
    // 空值与非字符串写 —（照旧 fail-visible，不装成正常）。 / Empty and non-string values read — (fail-visible
    // as before, never dressed up as healthy).
    expect(sbxStatus("")).toBe("—");
    expect(sbxStatus(null)).toBe("—");
    expect(sbxStatus(undefined)).toBe("—");
    // 加载中提示接线源码锁：loadInfra 写状态行并藏两张表（组标题跟表走），loadInfraCi 写 CI 状态行并显出来。
    // / Source locks on the loading wiring: loadInfra writes the status line and hides both tables (titles
    // following), loadInfraCi writes the CI status line and shows it.
    expect(page).toContain('document.getElementById("infra-env-status").textContent = INFRA.loading;');
    expect(page).toContain('document.getElementById("infra-sbx-table").hidden = true;');
    expect(page).toContain('var statusEl = document.getElementById("infra-ci-status");\n  statusEl.textContent = INFRA.loading;');
    // 两处时长口径源码锁：沙箱表时长格 title「从沙箱启动算」（表头 head() 不支持 title，表头不动）、槽位卡
    // span title「从交付开工算」。 / Source locks on the two duration wordings: the sandbox table's duration
    // cell title "since the sandbox started" (head() carries no title, the header stays), the slot card's
    // span title "since the delivery started".
    expect(page).toContain('{ text: elapsed(r.startedAt, new Date().toISOString()), title: INFRA.envSinceStart }');
    expect(page).toContain("el.title = INFRA.busySince;");
    // 两处状态格都走 sbxStatus（沙箱与服务共用同一张翻译表）。 / Both status cells go through sbxStatus
    // (sandboxes and services share one translation table).
    expect(page).toContain("{ text: sbxStatus(r.status), tag:");
  });

  // 运行环境页服务健康翻译（#1230）：svcHealth 抠出来配 INFRA 桩真跑，做法照 sbxStatus 用例——podman 的
  // healthy / starting / unhealthy 中英各翻一套、没配健康检查（空值 / 非字符串）写「未配置健康检查」、没见过
  // 与原型键写「未知」，原始键名不上页面；服务健康列源码锁走 svcHealth，隐藏 span 中英都锁。
  // / The infra page's service health translation (#1230): svcHealth lifted with an INFRA stub and really run,
  // the sbxStatus case's pattern — podman's healthy / starting / unhealthy translate in both languages, no
  // health check (empty or non-string) reads "no health check configured", unrecognized values and prototype
  // keys read "unknown", and a raw key name never lands on the page; the service health column is source-locked
  // onto svcHealth, with both languages' hidden spans locked.
  it("运行环境页服务健康翻译：三种状态中英、未配置健康检查、未知兜底，服务健康列走 svcHealth（#1230）", () => {
    const page = consolePage();
    expect(page).toContain('<span id="if-health-healthy" hidden>健康</span>');
    expect(page).toContain('<span id="if-health-starting" hidden>启动中</span>');
    expect(page).toContain('<span id="if-health-unhealthy" hidden>不健康</span>');
    expect(page).toContain('healthHealthy: label("if-health-healthy")');
    expect(page).toContain('healthStarting: label("if-health-starting")');
    expect(page).toContain('healthUnhealthy: label("if-health-unhealthy")');
    // svcHealth 抠出来真跑（INFRA 桩只给健康相关的键）。 / svcHealth lifted and really run (the INFRA stub
    // carries only the health keys).
    const at = page.indexOf("function svcHealth(");
    expect(at).toBeGreaterThan(0);
    const INFRA = { envNoHealth: "未配置健康检查", healthHealthy: "健康", healthStarting: "启动中", healthUnhealthy: "不健康", sbxUnknown: "未知" };
    const svcHealth = new Function("INFRA", page.slice(at, page.indexOf("\n}\n", at) + 3) + "\nreturn svcHealth;")(INFRA) as (s: unknown) => string;
    expect(svcHealth("healthy")).toBe("健康");
    expect(svcHealth("starting")).toBe("启动中");
    expect(svcHealth("unhealthy")).toBe("不健康");
    // podman 的对象形状在服务端 healthOf 已取成 .Status 字符串，页面只收字符串：非字符串一律「未配置健康
    // 检查」（fail-visible，不装成正常）。 / podman's object shape became the .Status string server-side in
    // healthOf; the page only takes strings: any non-string reads "no health check configured" (fail-visible,
    // never dressed up as healthy).
    expect(svcHealth("")).toBe("未配置健康检查");
    expect(svcHealth(null)).toBe("未配置健康检查");
    expect(svcHealth(undefined)).toBe("未配置健康检查");
    expect(svcHealth({ Status: "healthy" })).toBe("未配置健康检查");
    // 没见过的原始值与原型链键写「未知」（无原型表，constructor 撞不上），原始键名不上页面。
    // / Unrecognized raw values and prototype-chain keys read "unknown" (a prototype-less map, constructor never
    // hits), the raw key name never lands on the page.
    for (const weird of ["somestate", "constructor", "__proto__"]) {
      const out = svcHealth(weird);
      expect(out).toBe("未知");
      expect(out).not.toContain(weird);
    }
    // 服务健康列走 svcHealth，旧的「空值兜底、其余原样」三元不再出现。 / The service health column goes through
    // svcHealth; the old ternary (empty-value fallback, everything else verbatim) is gone.
    expect(page).toContain("{ text: svcHealth(r.health) }");
    expect(page).not.toContain("? INFRA.envNoHealth : r.health");
    // 英文页面的同款文案。 / The en page's matching copy.
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const en = consolePage();
      expect(en).toContain('<span id="if-health-healthy" hidden>Healthy</span>');
      expect(en).toContain('<span id="if-health-starting" hidden>Starting</span>');
      expect(en).toContain('<span id="if-health-unhealthy" hidden>Unhealthy</span>');
      expect(en).toContain('<span id="if-env-nohealth" hidden>No health check configured</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  // 重进运行环境页时「加载中」不残留上一次画的内容（#1174）：loadInfra 把遗留 worktree 组（组标题、原因行、
  // 列表）和两张表一起藏，loadInfraCi 把 CI 表与三行文案一起藏。两个加载函数抠出来配 DOM 桩真跑，fetch 用
  // 永不 resolve 的桩（只看拉取前的加载中状态；失败路径照旧由 renderInfraEnv(null) / renderInfraCi(null)
  // 画「未知」，已有用例锁着，不在本用例重复）。
  // / Re-entering the infra page shows no leftovers from the last draw while "Loading…" (#1174): loadInfra
  // hides the leftover-worktrees group (title, reason line, list) together with both tables, loadInfraCi hides
  // the CI table and its three copy lines. Both loaders lifted out and run against DOM stubs, fetch stubbed
  // never to resolve (only the pre-fetch loading state is checked; the failure path still draws "unknown"
  // through renderInfraEnv(null) / renderInfraCi(null), locked by existing cases and not repeated here).
  it("重进运行环境页时加载中不残留上次内容：遗留 worktree 组与 CI 表格一起藏（#1174）", () => {
    const page = consolePage();
    const grabFn = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    type El = { hidden: boolean; textContent: string; disabled: boolean };
    const els = new Map<string, El>();
    const el = (id: string): El => {
      let e = els.get(id);
      if (!e) {
        e = { hidden: false, textContent: "", disabled: false };
        els.set(id, e);
      }
      return e;
    };
    const doc = { getElementById: el };
    const never = new Promise<never>(() => {});
    // 上一次画的内容先摆出来（可见），再调加载函数，断言拉取前就藏干净。 / The last draw's content sits out
    // (visible) first, then the loader runs: clean-hidden before the fetch is asserted.
    const loadInfra = new Function("document", "INFRA", "infraEnvSeq", "visibleRoute", "fetch", grabFn("loadInfra") + "\nreturn loadInfra;")(
      doc, { loading: "加载中…" }, 0, "route-infra", () => never
    ) as () => void;
    el("infra-wt-title").textContent = "遗留 worktree";
    el("infra-wt-title").hidden = false;
    el("infra-wt-error").hidden = false;
    el("infra-stale-wt").hidden = false;
    el("infra-sbx-table").hidden = false;
    loadInfra();
    expect(el("infra-env-status").textContent).toBe("加载中…");
    expect(el("infra-wt-title").hidden).toBe(true);
    expect(el("infra-wt-error").hidden).toBe(true);
    expect(el("infra-stale-wt").hidden).toBe(true);
    expect(el("infra-sbx-table").hidden).toBe(true);
    expect(el("infra-svc-table").hidden).toBe(true);
    expect(el("infra-sbx-title").hidden).toBe(true);
    expect(el("infra-svc-title").hidden).toBe(true);
    const loadInfraCi = new Function("document", "INFRA", "infraCiSeq", "visibleRoute", "fetch", grabFn("loadInfraCi") + "\nreturn loadInfraCi;")(
      doc, { loading: "加载中…" }, 0, "route-infra", () => never
    ) as (refresh?: boolean) => void;
    el("infra-ci-table").hidden = false;
    el("infra-ci-note").hidden = false;
    loadInfraCi(false);
    expect(el("infra-ci-status").textContent).toBe("加载中…");
    expect(el("infra-ci-status").hidden).toBe(false);
    expect(el("infra-ci-table").hidden).toBe(true);
    expect(el("infra-ci-off").hidden).toBe(true);
    expect(el("infra-ci-pending").hidden).toBe(true);
    expect(el("infra-ci-note").hidden).toBe(true);
    expect(el("infra-ci-refresh").disabled).toBe(true);
  });

  it("「沙箱与服务」两张表上方各有组标题（沙箱 / 共享服务），随表一起显隐；状态行上方不再多出外边距（#1121 验收版面观察）", () => {
    const page = consolePage();
    // 组标题紧跟在各自表格前面，初始和表一起藏着。 / Each group title sits right before its table, hidden with it at first.
    expect(page).toContain('<h3 class="infra-group" id="infra-sbx-title" hidden>沙箱</h3>\n<div class="table-scroll"><table id="infra-sbx-table" hidden></table></div>');
    expect(page).toContain('<h3 class="infra-group" id="infra-svc-title" hidden>共享服务</h3>\n<div class="table-scroll"><table id="infra-svc-table" hidden></table></div>');
    // 重画时标题跟着表的 hidden 走（每处设表 hidden 的地方都同步标题）。 / Redraws keep each title's hidden in step with its table.
    const fn = page.slice(page.indexOf("function renderInfraEnv(data)"), page.indexOf("function show(snap)"));
    expect(fn.split("sbxTitle.hidden = sbxEl.hidden;").length - 1).toBe(3);
    expect(fn.split("svcTitle.hidden = svcEl.hidden;").length - 1).toBe(3);
    // 样式：状态行去掉上外边距、下留 12px；组标题 13px，第二组上方留空分开两张表。 / Styles: the status line drops its top margin and keeps 12px below; group titles at 13px, the second group spaced from the first.
    expect(page).toContain(".card p#infra-env-status { margin:0 0 12px; }");
    expect(page).toContain(".infra-group { font-size:13px; font-weight:600; margin:0 0 6px; }");
    expect(page).toContain(".table-scroll + .infra-group { margin-top:16px; }");
    setTermLanguage("en", {});
    const en = consolePage();
    expect(en).toContain('<h3 class="infra-group" id="infra-sbx-title" hidden>Sandboxes</h3>');
    expect(en).toContain('<h3 class="infra-group" id="infra-svc-title" hidden>Shared services</h3>');
    setTermLanguage("zh", {});
  });

  it("非议题沙箱行带容器名（#1122 验收：遗留标记要能对到具体容器）：议题格显示「非议题沙箱 · <容器名>」，名字空时只显示文案", () => {
    const page = consolePage();
    const fn = page.slice(page.indexOf("function renderInfraEnv(data)"), page.indexOf("function show(snap)"));
    expect(fn).toContain('var issueText = INFRA.envNonIssue;');
    expect(fn).toContain('if (typeof r.issue === "number") issueText = "#" + String(r.issue);');
    expect(fn).toContain('else if (r.name) issueText = INFRA.envNonIssue + " · " + r.name;');
    expect(fn).toContain("{ text: issueText },");
    expect(fn).not.toContain("innerHTML");
  });

  it("运行环境页遗留标记（#1122）：沙箱 / 服务的状态格带「⚠ 遗留」小标、末尾遗留 worktree 组（读出错显未知原因、画在空状态之前）、卡片没有任何删除按钮、样式齐", () => {
    const page = consolePage();
    // 卡片末尾的组骨架：服务表之后是组标题（文案由 JS 从隐藏 span 取，不写死）、原因行、列表，初始全藏。
    // The group skeleton at the card's tail: after the services table come the group title (copy filled by JS
    // from the hidden span, never written here), the reason line and the list, all hidden at first.
    expect(page).toContain('<div class="table-scroll"><table id="infra-svc-table" hidden></table></div>\n<h3 class="infra-group" id="infra-wt-title" hidden></h3>\n<p class="lease" id="infra-wt-error" hidden></p>\n<ul class="infra-wt" id="infra-stale-wt" hidden></ul>');
    const fn = page.slice(page.indexOf("function renderInfraEnv(data)"), page.indexOf("function show(snap)"));
    // 未知 / 非 podman 的两条提前返回都把整组三件套藏掉（各一次）。 / Both early returns (unknown /
    // non-podman) hide the whole trio (once each).
    expect(fn.split("wtTitle.hidden = true;").length - 1).toBe(2);
    // 遗留 worktree 在「两组全空」的空状态之前画：没有容器也照样能列遗留 worktree。 / The leftover worktrees
    // draw before the both-groups-empty state: leftover worktrees still list with no containers.
    expect(fn.indexOf("drawWt(data);")).toBeGreaterThanOrEqual(0);
    expect(fn.indexOf("drawWt(data);")).toBeLessThan(fn.indexOf("if (boxes.length === 0 && svcs.length === 0)"));
    // 读出错 → 「未知：<原因>」（{r} 替换）；正常 → 每项 sandcastle-issue-<n>；整段只碰 textContent。
    // A read error → "unknown: <reason>" ({r} swapped); normally one sandcastle-issue-<n> per item; the whole
    // slice touches textContent only.
    expect(fn).toContain('wtErr.textContent = INFRA.envWtUnknown.split("{r}").join(err);');
    expect(fn).toContain('li.textContent = "sandcastle-issue-" + String(n);');
    expect(fn).not.toContain("innerHTML");
    // 沙箱与服务的状态格都带「⚠ 遗留」小标（图标加文字，不只靠颜色），stale 不为 true 不标。 / Both tables'
    // status cells carry the "⚠ leftover" mark (icon plus text, never color alone); nothing marks stale !== true.
    expect(fn.split('tag: r.stale === true ? "⚠ " + INFRA.envStale : ""').length - 1).toBe(2);
    // 小标追加在状态格文本后（row 的 tag 分支，span.stale-tag）。 / The mark appends after the status cell's
    // text (row's tag branch, span.stale-tag).
    expect(page).toContain('tg.className = "stale-tag";');
    expect(page).toContain("tg.textContent = c.tag;");
    // 卡片整块没有任何删除按钮（只提醒不删）；#1126 起同一区块后面还有 CI 卡，切片到它为止，CI 卡自己
    // 单独查——只有「刷新」一个按钮，也没有删除。 / The whole card carries no delete button (a reminder, never
    // removal); since #1126 the CI card follows in the same route, so the slice ends at it and the CI card is
    // checked on its own — only the one "refresh" button, no delete either.
    const card = page.slice(page.indexOf('<section class="card" id="infra-env-card">'), page.indexOf('<section class="card" id="infra-ci-card">'));
    expect(card.length).toBeGreaterThan(0);
    expect(card).not.toContain("<button");
    expect(card).not.toContain("opButton");
    expect(card).not.toContain("删除");
    const ciCard = page.slice(page.indexOf('<section class="card" id="infra-ci-card">'), page.indexOf('<section data-route="settings"'));
    expect(ciCard.length).toBeGreaterThan(0);
    expect(ciCard).not.toContain("删除");
    expect(ciCard).not.toContain("opButton");
    expect(ciCard.split("<button").length - 1).toBe(1);
    // 样式：警告色小标、小字号缩进列表。 / Styles: the warning-colored mark, the small indented list.
    expect(page).toContain(".stale-tag { color:var(--warn); font-weight:600; margin-left:8px; }");
    expect(page).toContain(".infra-wt { margin:0; padding:0 0 0 18px; font-size:13px; }");
    // 英文页面的同款文案。 / The en page's matching copy.
    setTermLanguage("en", {});
    const en = consolePage();
    expect(en).toContain('<span id="if-env-stale" hidden>Leftover</span>');
    expect(en).toContain('<span id="if-env-stalewt" hidden>Leftover worktrees</span>');
    expect(en).toContain('<span id="if-env-wtunknown" hidden>Unknown: {r}</span>');
    setTermLanguage("zh", {});
  });

  it("状态条「刷新于 N 秒前」只在断开或超过 5 秒没收到推送时显示（#1026 验收标准 1）", () => {
    const page = consolePage();
    // 阈值是具名常量 5 秒。 / The threshold is a named constant, 5 seconds.
    expect(page).toContain("var STALE_MS = 5000;");
    // 新鲜的判据：SSE 已连上且距上次收到推送不超过 5 秒，此时整项隐藏；否则显示。 / Fresh means SSE connected
    // and the last frame within 5s: the whole entry hides; otherwise it shows.
    expect(page).toContain("if (connected && recvAt !== null && Date.now() - recvAt <= STALE_MS) {");
    expect(page).toContain('document.getElementById("stat-ago").hidden = true;');
    expect(page).toContain('document.getElementById("stat-ago").hidden = false;');
    // recvAt 只在 onmessage 解析成功、show 之后写，不在 renderStrip 里写（行展开回调会重跑它）。 / recvAt is
    // written only in onmessage after the frame parses and renders, never in renderStrip (which the row-expand
    // callback re-runs).
    const onmessage = page.slice(page.indexOf("es.onmessage"), page.indexOf("sseState(false);", page.indexOf("es.onmessage")));
    expect(onmessage).toContain("recvAt = Date.now();");
    const renderStrip = page.slice(page.indexOf("function renderStrip"), page.indexOf("function tickAgo"));
    expect(renderStrip).not.toContain("recvAt =");
    expect(renderStrip).toContain('document.getElementById("stat-ago").setAttribute("title", snap.at);');
    // 旧的「从快照时刻起算」变量已改名换义。 / The old "count from the snapshot moment" variable is renamed away.
    expect(page).not.toContain("lastAt");
    // onerror 设 connected = false 并立刻重算一次（断开马上露出「刷新于」）；onopen 设回 true。 / onerror clears
    // connected and recomputes right away ("refreshed" shows the moment we drop); onopen sets it back.
    const onerror = page.slice(page.indexOf("es.onerror"), page.indexOf("es.onmessage"));
    expect(onerror).toContain("connected = false;");
    expect(onerror).toContain("tickAgo();");
    const onopen = page.slice(page.indexOf("es.onopen"), page.indexOf("es.onerror"));
    expect(onopen).toContain("connected = true;");
    // 每秒一跳的定时器保留，数字自然递增。 / The 1s ticker stays, so the number counts up by itself.
    expect(page).toContain("setInterval(tickAgo, 1000)");
  });

  it("状态条限额恢复时间短格式（#1130）：fmtShort 当天 HH:MM、跨天 MM/DD HH:MM、非法 —；完整 ISO 放 title，不再原样拼接进文本", () => {
    const page = consolePage();
    // 把 pad2 / fmtT / fmtShort 抠出来执行（自包含纯函数，不碰 DOM、不调 label）。 / Lift pad2 / fmtT /
    // fmtShort out of the page and run them (self-contained pure functions, no DOM, no label).
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const fns = new Function(grab("pad2") + grab("fmtT") + grab("fmtShort") + "return { fmtShort: fmtShort };")() as { fmtShort(t: string, now: number): string };
    // 当天只出 HH:MM，跨天补 MM/DD，秒非零照 fmtT 带上；解析不了给 —。 / The same day reads HH:MM only,
    // another day adds MM/DD, nonzero seconds keep fmtT's suffix; unparseable reads —.
    const now = new Date(2026, 11, 26, 20, 3, 0).getTime();
    expect(fns.fmtShort(new Date(2026, 11, 26, 20, 3, 0).toISOString(), now)).toBe("20:03");
    expect(fns.fmtShort(new Date(2026, 11, 26, 7, 3, 14).toISOString(), now)).toBe("07:03:14");
    expect(fns.fmtShort(new Date(2026, 11, 27, 8, 3, 0).toISOString(), now)).toBe("12/27 08:03");
    expect(fns.fmtShort(new Date(2027, 0, 2, 9, 5, 0).toISOString(), now)).toBe("01/02 09:05");
    expect(fns.fmtShort("not a time", now)).toBe("—");
    // renderStrip 不再把 ISO 原文拼进文本，改成 fmtShort；完整 ISO 进 title，没有限额时清掉 title。 / renderStrip
    // stops concatenating the raw ISO into the text for fmtShort; the full ISO rides title, and no-limit clears it.
    const strip = page.slice(page.indexOf("function renderStrip"), page.indexOf("function tickAgo"));
    expect(strip).toContain('fmtShort(first.until, Date.now())');
    expect(strip).toContain('ls.setAttribute("title", first.until);');
    expect(strip).toContain('ls.removeAttribute("title");');
    expect(strip).not.toContain('" " + first.until');
    // 执行槽位的限额原因行同格式，两处一致（#1130）。 / The slots' limit reason line formats the same way, both places consistent (#1130).
    expect(page).toContain('INFRA.rLimit.split("{t}").join(fmtShort(reason.until, Date.now()))');
    expect(page).not.toContain('INFRA.rLimit.split("{t}").join(fmtT(reason.until))');
  });

  it("时长统一走 dur（#1145）：中文「X 小时 Y 分 / Y 分 Z 秒 / Z 秒」数字与单位空一格、英文紧挨「Xh Ym / Ym Zs / Zs」，1 小时以上不写秒、跨天不进位到天，负数与 NaN 当 0", () => {
    const page = consolePage();
    // 把 dur 抠出来执行（自包含：只碰注入的 UNITS / LANG）。 / Lift dur out and run it (self-contained: only
    // the injected UNITS / LANG are touched).
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const mk = (lang: string): ((ms: number) => string) =>
      new Function("UNITS", "LANG", grab("dur") + "return dur;")(
        lang === "en" ? { h: "h", m: "m", s: "s" } : { h: "小时", m: "分", s: "秒" },
        lang,
      );
    const zh = mk("zh");
    const en = mk("en");
    // 边界：0、59 秒、1 分、59 分 59 秒、1 小时、跨天（25 小时 1 分，不进位到天）。 / Boundaries: 0, 59s,
    // 1min, 59m59s, 1h, and across days (25h 1m, never promoted to days).
    expect(zh(0)).toBe("0 秒");
    expect(zh(59000)).toBe("59 秒");
    expect(zh(60000)).toBe("1 分 0 秒");
    expect(zh(3599000)).toBe("59 分 59 秒");
    expect(zh(3600000)).toBe("1 小时 0 分");
    expect(zh(90061000)).toBe("25 小时 1 分");
    expect(en(0)).toBe("0s");
    expect(en(59000)).toBe("59s");
    expect(en(60000)).toBe("1m 0s");
    expect(en(3599000)).toBe("59m 59s");
    expect(en(3600000)).toBe("1h 0m");
    expect(en(90061000)).toBe("25h 1m");
    // 负数、NaN 当 0。 / Negatives and NaN count as 0.
    expect(zh(-1000)).toBe("0 秒");
    expect(zh(NaN)).toBe("0 秒");
    expect(en(-1000)).toBe("0s");
    // elapsed 只留取不到 startedAt / 晚于快照写 —，毫秒交给 dur（#1145 前是自拼 XhYYm）。 / elapsed keeps only
    // the missing-startedAt / later-than-snapshot "—" and hands the milliseconds to dur (before #1145 it
    // hand-built XhYYm).
    const fns = new Function("UNITS", "LANG", grab("dur") + grab("elapsed") + "return { elapsed: elapsed };")(
      { h: "小时", m: "分", s: "秒" },
      "zh",
    ) as { elapsed(startedAt: unknown, at: string): string };
    expect(fns.elapsed(undefined, "2026-12-26T20:03:00.000Z")).toBe("—");
    expect(fns.elapsed("2026-12-26T20:03:01.000Z", "2026-12-26T20:03:00.000Z")).toBe("—");
    expect(fns.elapsed("2026-12-26T20:03:00.000Z", "2026-12-26T20:03:00.000Z")).toBe("0 秒");
    expect(fns.elapsed("2026-12-26T19:15:10.000Z", "2026-12-26T20:03:00.000Z")).toBe("47 分 50 秒");
  });

  it("限额表与待办的原始 ISO 改短格式（#1145）：恢复 / 记录时刻走 fmtShort、完整 ISO 放 title，记录缺时照旧 —；待办与收件箱的拉取时刻同格式带 title、没拉过清 title", () => {
    const page = consolePage();
    // 限额表：恢复与记录两格走 fmtShort（#1130 同款：当天 HH:MM、跨天 MM/DD HH:MM），完整 ISO 进 title；
    // 记录时刻缺时空值占位符与其他地方一致用长破折号（#1208）。 / The limits table: the reset and recorded
    // cells ride fmtShort (the #1130 style: HH:MM the same day, MM/DD HH:MM across days) with the full ISO on
    // the title; a missing recorded time reads the em dash placeholder, matching everywhere else (#1208).
    expect(page).toContain("{ text: fmtShort(r.until, Date.now()), title: r.until }");
    expect(page).toContain('{ text: r.at ? fmtShort(r.at, Date.now()) : "—", title: r.at || "" }');
    expect(page).not.toContain("{ text: r.until }");
    expect(page).not.toContain("{ text: r.at || \"-\" }");
    expect(page).not.toContain('fmtShort(r.at, Date.now()) : "-"');
    // 待办：拉取时刻走 fmtShort，完整 ISO 进 title，没拉过清掉 title（照 renderStrip 的写法）；gh 报错原文
    // 不上正文、与完整 ISO 合并成 title 的两行（#1230）。 / The to-do: the fetch moment rides fmtShort with
    // the full ISO on the title, cleared when never fetched (renderStrip's pattern); the raw gh error stays
    // off the body and joins the full ISO as the title's two lines (#1230).
    const todo = page.slice(page.indexOf("function renderTodo"), page.indexOf("function loadReads"));
    expect(todo).toContain("fmtShort(todo.fetchedAt, Date.now())");
    expect(todo).toContain('meta.setAttribute("title", todo.fetchedAt)');
    expect(todo).toContain('meta.removeAttribute("title")');
    expect(todo).not.toContain('" " + todo.fetchedAt');
    expect(todo).toContain('meta.setAttribute("title", todo.fetchedAt + "\\n" + todo.error)');
    expect(todo).not.toContain('+ " " + todo.error');
    // 收件箱的错误行同样不再原样拼 todo.fetchedAt，报错原文也只在 title（#1230）：错误行只在 failed（带
    // todo.error）分支出现，title 两分支必设——有 ISO 是两行、没 ISO 只放报错原文，removeAttribute 不再需要。
    // / The inbox's failure line stops splicing todo.fetchedAt in raw the same way, and the raw error rides the
    // title only (#1230): the failure line only renders in the failed branch (which implies todo.error), so both
    // branches set the title — two lines with the ISO, the error alone without it; removeAttribute is no longer
    // needed.
    const inbox = page.slice(page.indexOf("function renderInbox"), page.indexOf("function toast"));
    expect(inbox).toContain("fmtShort(todo.fetchedAt, Date.now())");
    expect(inbox).toContain('err.setAttribute("title", todo.fetchedAt + "\\n" + todo.error)');
    expect(inbox).toContain('else err.setAttribute("title", todo.error)');
    expect(inbox).not.toContain('" " + todo.fetchedAt');
    expect(inbox).not.toContain('+ " " + todo.error');
  });

  // gh 报错与查表兜底真跑（#1230）：renderTodo / renderInbox / renderDeps 配 FakeEl 真跑报错分支——正文只写
  // 「拉取失败，数据来自 <短时刻>」（renderDeps 复用 TODO_META.failed 的文案），gh 原文只在 title（有拉取时刻
  // 是「ISO\n原文」两行、没有只放原文），renderDeps 依赖面板多锁 fetched 行改写「上次成功」；lblOf 对
  // constructor / 怪键出「未知」。等待时长补两处源码锁：收件箱等待格与 aria-live 播报都走 waitedDur。
  // / The gh error and the lookup fallback really run (#1230): renderTodo / renderInbox / renderDeps lifted with
  // FakeEl through their failure branches — the body carries only the localized note ("fetch failed; data from
  // <short moment>"; renderDeps reuses TODO_META.failed's copy), the raw gh text rides the title alone (two
  // lines "ISO\nerror" with a fetch moment, the error alone without); renderDeps additionally locks the fetched
  // line rewritten to "last succeeded"; lblOf reads "unknown" for constructor / odd keys. Two more waited source
  // locks: the inbox wait cell and the aria-live announcement both go through waitedDur.
  it("gh 报错真跑：三个面板的报错行正文只有「拉取失败…」、原文只在 title（ISO+原文两行），lblOf 对 constructor / 怪键出「未知」，等待格与播报走 waitedDur（#1230）", () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const spans = (pg: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const m of pg.matchAll(/<span id="([^"]+)" hidden>([\s\S]*?)<\/span>/g)) out[m[1]!] = m[2]!;
      return out;
    };
    const copy = spans(page);
    const labelStub = (id: string): string => {
      const v = copy[id];
      if (v === undefined) throw new Error("no hidden span: " + id);
      return v;
    };
    class FakeEl {
      id = "";
      kids: FakeEl[] = [];
      #text = "";
      hidden = false;
      attrs: Record<string, string> = {};
      title = "";
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.#text = String(v);
      }
      appendChild(c: FakeEl): void {
        this.kids.push(c);
      }
      setAttribute(k: string, v: string): void {
        this.attrs[k] = String(v);
      }
      getAttribute(k: string): string {
        return this.attrs[k] ?? "";
      }
      removeAttribute(k: string): void {
        delete this.attrs[k];
      }
    }
    const els: Record<string, FakeEl> = {};
    const doc = {
      getElementById: (id: string): FakeEl => {
        if (!els[id]) {
          els[id] = new FakeEl();
          els[id].id = id;
        }
        return els[id];
      },
      createElement: (): FakeEl => new FakeEl(),
      createTextNode: (t: string): FakeEl => {
        const e = new FakeEl();
        e.textContent = t;
        return e;
      },
    };
    // TODO_META 照页面写法从隐藏 span 读出来。 / TODO_META read from the hidden spans exactly as the page does.
    const TODO_META = { fetched: labelStub("t-fetched"), failed: labelStub("t-failed"), pending: labelStub("t-pending") };
    const ghError = 'gh: issue view 953 failed (exit 1): 拉取出错的那句原文';
    const iso = "2026-12-28T10:00:00.000Z";

    // fmtShort 抠出来真用（正文里的短时刻和它对得上）。 / fmtShort lifted and really used (the body's short
    // moment matches it).
    const fmtShort = new Function(grab("pad2") + "\n" + grab("fmtT") + "\n" + grab("fmtShort") + "\nreturn fmtShort;")() as (t: string, now: number) => string;
    // renderTodo：报错分支正文 = 「拉取失败，数据来自 」+ fmtShort，原文不上正文；title 两行。 / renderTodo:
    // the failure branch's body = the failed note + fmtShort, the raw text off the body; a two-line title.
    const renderTodo = new Function(
      "document", "TODO_META", "fmtShort", "todoItem",
      grab("renderTodo") + "\nreturn renderTodo;",
    )(doc, TODO_META, fmtShort, (): FakeEl => new FakeEl()) as (snap: Record<string, unknown>) => void;
    renderTodo({ todo: { error: ghError, fetchedAt: iso } });
    const meta = doc.getElementById("todo-meta");
    expect(meta.textContent).toBe(TODO_META.failed + " " + fmtShort(iso, Date.now()));
    expect(meta.textContent).not.toContain(ghError);
    expect(meta.getAttribute("title")).toBe(iso + "\n" + ghError);
    // 没拉过（无 fetchedAt）：正文写 —，title 只放原文。 / Never fetched (no fetchedAt): the body reads —, the
    // title carries the error alone.
    renderTodo({ todo: { error: ghError } });
    expect(meta.textContent).toBe(TODO_META.failed + " —");
    expect(meta.getAttribute("title")).toBe(ghError);
    // 成功拉取不受影响：title 只有 ISO。 / A successful pull is untouched: the title keeps the ISO only.
    renderTodo({ todo: { items: [], fetchedAt: iso } });
    expect(meta.textContent).toBe(TODO_META.fetched + " " + fmtShort(iso, Date.now()));
    expect(meta.getAttribute("title")).toBe(iso);

    // renderInbox：错误行与待办同口径；正文不含原文、title 两行。DOM 桩只够跑到错误分支（清单空、无播报）。
    // / renderInbox: the failure line matches the to-do panel; the body never carries the raw text, the title is
    // two lines. The DOM stub only needs to reach the failure branch (empty list, no announcements).
    const waitedDur = new Function("return " + grab("waitedDur"))() as (v: unknown, d: (ms: number) => string) => string;
    const renderInbox = new Function(
      "document", "LEVEL", "IB", "TODO_META", "fmtShort", "waitedDur", "dur", "inboxPending", "inboxSeen", "inboxNewAt",
      "inboxTimers", "readKeyOf", "inboxSentence", "inboxRow", "inboxFocusNow", "inboxFocusBack", "isReadKey", "toast", "fadeNewInbox", "setTimeout",
      grab("renderInbox") + "\nreturn renderInbox;",
    )(
      doc,
      { stuck: "act" },
      { livePre: "", liveWait: "", wait: "已等", emptyNoData: "", emptyNone: "", emptyPending: "" },
      TODO_META, fmtShort, waitedDur, (ms: number) => Math.floor(ms / 1000) + "秒",
      {}, null, {}, {},
      (it: Record<string, unknown>) => String(it.kind) + ":" + String(it.issue),
      (it: Record<string, unknown>) => String(it.title), (): FakeEl => new FakeEl(),
      (): null => null, (): void => {}, (): boolean => false, (): void => {}, (): void => {}, (): number => 0,
    ) as (snap: Record<string, unknown>) => void;
    renderInbox({ todo: { error: ghError, fetchedAt: iso } });
    const err = doc.getElementById("inbox-error");
    expect(err.hidden).toBe(false);
    expect(err.textContent).toBe(TODO_META.failed + " " + fmtShort(iso, Date.now()));
    expect(err.textContent).not.toContain(ghError);
    expect(err.getAttribute("title")).toBe(iso + "\n" + ghError);
    expect(doc.getElementById("inbox-empty").hidden).toBe(true);

    // renderDeps：正文 = 「拉取失败，数据来自 」+ fmtT（deps 面板本来就用 fmtT），原文进 title；fetched 行
    // 改写「上次成功」（depsFetched 收 failed=true）。 / renderDeps: the body = the failed note + fmtT (the deps
    // panel always used fmtT), the raw text on the title; the fetched line rewritten to "last succeeded"
    // (depsFetched takes failed=true).
    const DL = { fetched: labelStub("dp-fetched"), fetchedFail: labelStub("dp-fetched-fail"), why: { pending: "", open: "" } };
    const fmtT = new Function(grab("pad2") + "\n" + grab("fmtT") + "\nreturn fmtT;")() as (t: string, alwaysSec?: boolean) => string;
    const depsFetched = new Function("fmtT", grab("depsFetched") + "\nreturn depsFetched;")(fmtT) as (el: FakeEl, at: unknown, failed: boolean, L: Record<string, string>) => void;
    const renderDeps = new Function(
      "document", "depsLabels", "TODO_META", "fmtT", "depsFetched", "depsSel", "depsViewOk",
      grab("renderDeps") + "\nreturn renderDeps;",
    )(doc, (): Record<string, unknown> => DL, TODO_META, fmtT, depsFetched, "", (): boolean => false) as (snap: Record<string, unknown>) => void;
    const depTime = "2026-12-28T09:30:00.000Z";
    renderDeps({ deps: { error: ghError, fetchedAt: depTime, views: [], issues: [] } });
    const derr = doc.getElementById("deps-error");
    expect(derr.textContent).toBe(TODO_META.failed + " " + fmtT(depTime));
    expect(derr.textContent).not.toContain(ghError);
    expect(derr.getAttribute("title")).toBe(ghError);
    expect(doc.getElementById("deps-failed").hidden).toBe(false);
    expect(doc.getElementById("deps-fetched").hidden).toBe(false);
    expect(doc.getElementById("deps-fetched").textContent).toBe(DL.fetchedFail.replace("{t}", fmtT(depTime)));

    // lblOf 真跑（#1230 的通用兜底）：命中回表值，constructor / __proto__ / 怪键回「未知」。 / lblOf really run
    // (the generic #1230 fallback): a hit reads the map value, constructor / __proto__ / odd keys read "unknown".
    const lblOf = new Function("LBL_UNKNOWN", "return " + grab("lblOf"))("未知") as (map: Record<string, string>, key: unknown) => string;
    expect(lblOf({ stuck: "卡住等人" }, "stuck")).toBe("卡住等人");
    expect(lblOf({ stuck: "卡住等人" }, "constructor")).toBe("未知");
    expect(lblOf({ stuck: "卡住等人" }, "__proto__")).toBe("未知");
    expect(lblOf({ stuck: "卡住等人" }, "weird-x")).toBe("未知");
    expect(lblOf({ stuck: "卡住等人" }, undefined)).toBe("未知");

    // 等待时长两处源码锁：收件箱等待格与 aria-live 播报都走 waitedDur（非有限数写「—」）。
    // / Two waited source locks: the inbox wait cell and the aria-live announcement both go through waitedDur
    // (a non-finite value reads the em dash).
    expect(page).toContain('waited.textContent = IB.wait + " " + waitedDur(it.waitedMs, dur);');
    expect(page).toContain('IB.liveWait + " " + waitedDur(it.waitedMs, dur)');
    // 排序照旧按 0（「宁可显示刚出现不显 NaN」），非有限数不影响排序口径。 / Sorting still counts 0 ("just
    // appeared" beats NaN), a non-finite value never disturbs the sort order.
    expect(page).toContain("(Number(b.waitedMs) || 0) - (Number(a.waitedMs) || 0)");
  });

  it("议题页运行状态表头 5 列与数据行一一对应（#1208）：h-riss「议题号」在首列、真跑 head 与 runRow 数 th / td 一致、tailRow 的 colSpan 同数、总览 #running 表头也是 5 列", () => {
    const page = consolePage();
    // renderIssue 的表头 id 数组：5 个，议题号在首位（错位的原因就是它少了一个）。 / renderIssue's header id
    // array: five ids, the issue number first (its absence was exactly the misalignment).
    const m = page.match(/head\(rEl, \[([^\]]*)\]\)/);
    expect(m, "head(rEl, …)").not.toBeNull();
    const ids = m![1].split(",").map((s) => s.trim().replace(/"/g, ""));
    expect(ids).toEqual(["h-riss", "h-rid", "h-rph", "h-rel", "h-rac"]);
    // 真跑 head 和 runRow（#1126 的 lift + FakeEl 写法）：th 个数与 td 个数一致。 / Really run head and runRow
    // (the #1126 lift + FakeEl pattern): the th count matches the td count.
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    // 隐藏 span 的文案照页面原样收进 map（label 桩从这里读，读不到就抛）。 / The hidden spans' copy goes into a
    // map verbatim (the label stub reads from it and throws on a miss).
    const spans = new Map<string, string>();
    for (const sm of page.matchAll(/<span id="([^"]+)" hidden>([^<]*)<\/span>/g)) spans.set(sm[1], sm[2]);
    class FakeEl {
      kids: FakeEl[] = [];
      #text = "";
      className = "";
      hidden = true;
      lastChild: FakeEl | null = null;
      colSpan = 0;
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.kids = [];
        this.lastChild = null;
        // 真 DOM 语义：数字等非字符串赋值转成串（议题号从快照 JSON 进来是数字）。 / Real DOM semantics:
        // non-string values (an issue number arrives from the snapshot JSON as a number) coerce to string.
        this.#text = String(v);
      }
      appendChild(c: FakeEl): void {
        this.kids.push(c);
        this.lastChild = c;
      }
    }
    const doc = {
      getElementById: (_id: string): FakeEl => new FakeEl(),
      createElement: (): FakeEl => new FakeEl(),
      createTextNode: (t: string): FakeEl => {
        const e = new FakeEl();
        e.textContent = t;
        return e;
      },
    };
    const fns = new Function(
      // opButton（#1241）读外层 actBusy 记账表，抽函数一起截进来、参数传入置空。
      // / opButton (#1241) reads the outer actBusy ledger; lifted along, passed in as a parameter set to empty.
      "document", "label", "ACT", "actBusy", "expanded", "last", "show", "focusRow", "action", "UNITS", "LANG", "TL",
      grab("dur") + grab("elapsed") + grab("opButton") + grab("head") + grab("runRow") + grab("tailRow") +
        // 阶段列走 tlLaneName（#1228），抽函数一起截进来；TL 是页面脚本的外层缓存，参数传入置空。
        // / The phase column goes through tlLaneName (#1228), lifted along; TL is the page script's outer
        // cache, passed in as a parameter set to null.
        grab("tlLabels") + grab("tlLaneName") +
        "return { head: head, runRow: runRow, tailRow: tailRow };",
    )(
      doc,
      (id: string) => {
        const v = spans.get(id);
        if (v === undefined) throw new Error("no hidden span: " + id);
        return v;
      },
      { cancel: "取消", retry: "重试", resume: "恢复", confirmCancel: "", confirmClear: "" },
      Object.create(null) as Record<string, true>,
      {} as Record<string, boolean>, null, () => {}, () => {}, () => {},
      { h: "小时", m: "分", s: "秒" }, "zh", null,
    ) as {
      head(table: FakeEl, ids: string[]): void;
      runRow(r: { issue: number; delivery: string; phase: string; startedAt: string }, snap: { at: string }): FakeEl;
      tailRow(r: { issue: number; gateTail?: string[] }): FakeEl;
    };
    const table = new FakeEl();
    fns.head(table, ids);
    const ths = table.kids[0].kids;
    expect(ths.map((t) => t.textContent)).toEqual(["议题号", "交付 ID", "阶段", "已用时长", "操作"]);
    const tr = fns.runRow(
      { issue: 258, delivery: "258-20261228-a1b2", phase: "implement", startedAt: "2026-12-28T10:00:00.000Z" },
      { at: "2026-12-28T10:01:00.000Z" },
    );
    expect(tr.kids.length).toBe(ths.length);
    expect(tr.kids[0].textContent).toBe("258");
    expect(tr.kids[1].textContent).toBe("258-20261228-a1b2");
    expect(tr.kids[2].textContent).toBe("实现");
    const tail = fns.tailRow({ issue: 258 });
    expect(tail.kids[0].colSpan).toBe(ths.length);
    // #1285：无日志尾巴的展开区显示「暂无日志」（muted 类），不是一片空白；有日志时照旧原文、不带类。 / #1285:
    // an expanded row with no log tail shows "No log yet" (muted class) instead of a blank; with logs the text is
    // verbatim and the class stays off.
    const emptyTail = fns.tailRow({ issue: 1, gateTail: [] });
    expect(emptyTail.kids[0].kids[0].textContent).toBe("暂无日志");
    expect(emptyTail.kids[0].kids[0].className).toBe("tail-nolog");
    const withTail = fns.tailRow({ issue: 2, gateTail: ["第一行", "第二行"] });
    expect(withTail.kids[0].kids[0].textContent).toBe("第一行\n第二行");
    expect(withTail.kids[0].kids[0].className).toBe("");
    // 中文文案来自页面的隐藏 span。 / The Chinese copy comes from the page's hidden span.
    expect(spans.get("run-nolog")).toBe("暂无日志");
    // 总览的 #running 表头写死在 HTML 里，同为 5 列（复用同一 runRow）。 / The overview #running header is baked
    // into the HTML, also five columns (it reuses the same runRow).
    const thead = page.slice(page.indexOf('<table id="running">'), page.indexOf("</thead>"));
    expect((thead.match(/<th>/g) ?? []).length).toBe(ths.length);
    // h-riss 的文案中英各一份。 / The h-riss copy ships in both languages.
    expect(spans.get("h-riss")).toBe("议题号");
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const en = consolePage();
      const enSpans = new Map<string, string>();
      for (const sm of en.matchAll(/<span id="([^"]+)" hidden>([^<]*)<\/span>/g)) enSpans.set(sm[1], sm[2]);
      expect(enSpans.get("h-riss")).toBe("Issue");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  // #1228：运行状态表（总览 #running 与议题页共用 runRow）的阶段列与决定弹窗共用时间线泳道名映射：中英各出
  // 映射名（#1230 起 models.ts 的全部真实阶段都在白名单里，verify 出「验证」/ Verify），认不出的键
  // （Object.prototype 上的键、随意串、缺相位）一律「其他阶段」，原始键名不出现在单元格文本里。真跑 runRow
  // （#1126 的 lift + FakeEl 写法），每种语言各建一次作用域（TL 缓存随建）。
  // / #1228: the run-status table's phase column (the overview #running and the issue page share runRow) maps
  // through the same timeline lane names as the decide dialog: mapped names in either language (from #1230
  // every real phase in models.ts is whitelisted, verify reads 验证 / Verify), while every unmapped key
  // (Object.prototype's own, arbitrary strings, a missing phase) reads "another stage" and a raw key name never
  // appears in a cell's text. runRow runs for real (the #1126 lift + FakeEl pattern), a fresh scope per
  // language (the TL cache builds with it).
  it("运行状态表阶段列走泳道名映射（#1228）：中文 gate/implement/land/verify 出「门槛/实现/落地/验证」、未知出「其他阶段」，英文出 Gate/Implement/Land / Verify / another stage，原始键名不出现在单元格里", () => {
    const page = consolePage();
    const spans = (pg: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const m of pg.matchAll(/<span id="([^"]+)" hidden>([\s\S]*?)<\/span>/g)) out[m[1]!] = m[2]!;
      return out;
    };
    class FakeEl {
      kids: FakeEl[] = [];
      #text = "";
      className = "";
      hidden = true;
      lastChild: FakeEl | null = null;
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.#text = String(v);
      }
      appendChild(c: FakeEl): void {
        this.kids.push(c);
        this.lastChild = c;
      }
    }
    const runRowOf = (pg: string): (r: { phase?: unknown }, snap: { at: string }) => FakeEl => {
      const grab = (name: string) => {
        const s = pg.indexOf("function " + name + "(");
        expect(s, name).toBeGreaterThan(0);
        return pg.slice(s, pg.indexOf("\n}", s) + 3);
      };
      const doc = {
        getElementById: (): FakeEl => new FakeEl(),
        createElement: (): FakeEl => new FakeEl(),
        createTextNode: (t: string): FakeEl => {
          const e = new FakeEl();
          e.textContent = t;
          return e;
        },
      };
      const copy = spans(pg);
      return new Function(
        // opButton（#1241）读外层 actBusy 记账表，抽函数一起截进来、参数传入置空。
        // / opButton (#1241) reads the outer actBusy ledger; lifted along, passed in as a parameter set to empty.
        "document", "label", "ACT", "actBusy", "expanded", "last", "show", "focusRow", "action", "UNITS", "LANG", "TL",
        grab("dur") + grab("elapsed") + grab("opButton") + grab("tlLabels") + grab("tlLaneName") + grab("runRow") +
          "return runRow;",
      )(
        doc,
        (id: string) => {
          const v = copy[id];
          if (v === undefined) throw new Error("no hidden span: " + id);
          return v;
        },
        { cancel: "取消", retry: "重试", resume: "恢复", confirmCancel: "", confirmClear: "" },
        Object.create(null) as Record<string, true>,
        {} as Record<string, boolean>, null, () => {}, () => {}, () => {},
        { h: "小时", m: "分", s: "秒" }, "zh", null,
      ) as (r: { phase?: unknown }, snap: { at: string }) => FakeEl;
    };
    const row = (phase: unknown) => ({ issue: 258, delivery: "258-20261228-a1b2", phase, startedAt: "2026-12-28T10:00:00.000Z" });
    const snap = { at: "2026-12-28T10:01:00.000Z" };
    const phaseCell = (tr: FakeEl): string => tr.kids[2]!.textContent;
    const zh = runRowOf(page);
    expect(phaseCell(zh(row("gate"), snap))).toBe("门槛");
    expect(phaseCell(zh(row("implement"), snap))).toBe("实现");
    expect(phaseCell(zh(row("land"), snap))).toBe("落地");
    expect(phaseCell(zh(row("verify"), snap))).toBe("验证");
    // 未知键（Object.prototype 的键、随意串、缺相位）都归「其他阶段」，原始键名不出现在单元格里。 / Unknown
    // keys (Object prototype's own, arbitrary strings, a missing phase) all read "another stage"; the raw key
    // never lands in the cell.
    for (const unknown of ["constructor", "weird-x", undefined]) {
      const cell = phaseCell(zh(row(unknown), snap));
      expect(cell).toBe("其他阶段");
      if (typeof unknown === "string") expect(cell).not.toContain(unknown);
    }
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const en = runRowOf(consolePage());
      expect(phaseCell(en(row("gate"), snap))).toBe("Gate");
      expect(phaseCell(en(row("implement"), snap))).toBe("Implement");
      expect(phaseCell(en(row("land"), snap))).toBe("Land");
      expect(phaseCell(en(row("verify"), snap))).toBe("Verify");
      const cell = phaseCell(en(row("weird-x"), snap));
      expect(cell).toBe("another stage");
      expect(cell).not.toContain("weird-x");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  // 阶段名映射全量锁（#1230 验收标准 1）：以 models.ts 的 PHASES 为准，每个阶段都有一条 tl-lane 隐藏 span
  // 和 tlLabels 的 lanes 键，中英映射名非空且不等于原始键（#1299 起中文 prep 泳道也改叫「准备」，不再有例外）；
  // 用量表 / 槽位卡 / 等 CI 卡源码锁不再拼原始键。
  // / The stage-name mapping's whole-list lock (#1230 acceptance 1): per models.ts's PHASES, every phase has a
  // tl-lane hidden span and a lanes key in tlLabels, with both languages' names non-empty and different from the
  // raw key (since #1299 the Chinese prep lane reads "准备" too — no more exceptions); the usage table and the
  // infra page's slot / CI-wait cards are source-locked off the raw keys.
  it("阶段名映射全量锁：models.ts 每个阶段都有 tl-lane span 与 lanes 键、中英映射名非空且不等于原始键，三处渲染不再拼原始键（#1230）", () => {
    const page = consolePage();
    const spans = (pg: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const m of pg.matchAll(/<span id="([^"]+)" hidden>([\s\S]*?)<\/span>/g)) out[m[1]!] = m[2]!;
      return out;
    };
    // tlLabels 抠出来配 label 桩真跑：lanes 是普通对象，用 hasOwnProperty 判键（不撞原型链）。
    // / tlLabels lifted with a label stub and really run: lanes is a plain object, keys judged by hasOwnProperty
    // (no prototype-chain hits).
    const liftTl = (pg: string) => {
      const copy = spans(pg);
      const at = pg.indexOf("function tlLabels(");
      expect(at).toBeGreaterThan(0);
      // var TL = null 桩：tlLabels 引用页面顶层的缓存变量，抠出来时补上（每次真跑都重建映射）。
      // / The var TL = null stub: tlLabels reads the page-top cache variable; supply it when lifted (every real
      // run rebuilds the map).
      const tlLabels = new Function("label", "var TL = null;\n" + pg.slice(at, pg.indexOf("\n}", at) + 3) + "\nreturn tlLabels;")(
        (id: string) => {
          const v = copy[id];
          if (v === undefined) throw new Error("no hidden span: " + id);
          return v;
        },
      ) as () => { lanes: Record<string, string>; other: string };
      return { copy, lanes: tlLabels().lanes };
    };
    const zh = liftTl(page);
    for (const p of PHASES) {
      expect(page).toContain(`id="tl-lane-${p}"`);
      expect(Object.prototype.hasOwnProperty.call(zh.lanes, p), p).toBe(true);
      // 中英映射名非空且不等于原始键（#1299 起 prep 也不例外）。 / Both languages' names non-empty and
      // different from the raw key (prep included since #1299).
      expect(zh.copy[`tl-lane-${p}`].length).toBeGreaterThan(0);
      expect(zh.copy[`tl-lane-${p}`]).not.toBe(p);
    }
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const en = liftTl(consolePage());
      for (const p of PHASES) {
        expect(Object.prototype.hasOwnProperty.call(en.lanes, p), p).toBe(true);
        expect(en.copy[`tl-lane-${p}`].length).toBeGreaterThan(0);
        expect(en.copy[`tl-lane-${p}`]).not.toBe(p);
      }
      // 抽查几条（#1228 已逐条锁过 gate / implement / land / verify，这里补真实阶段的新键）。
      // / A spot check (#1228 already locks gate / implement / land / verify one by one; the newly added real
      // phases are covered here).
      expect(en.copy["tl-lane-re-review"]).toBe("Re-review");
      expect(en.copy["tl-lane-rebase"]).toBe("Rebase");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
    // 用量表阶段格、槽位卡 / 等 CI 卡的「阶段 X」都不再拼原始键，统一走 tlLaneName（映射表）。
    // / The usage table's phase cell and the slot / CI-wait cards' "phase X" lines never splice the raw key;
    // tlLaneName (the mapping table) everywhere.
    expect(page).toContain("{ text: tlLaneName(tlLabels(), r.phase) }");
    expect(page).toContain('INFRA.phase + " " + tlLaneName(tlLabels(), r.phase)');
    expect(page).not.toContain("text: r.phase");
    expect(page).not.toContain('INFRA.phase + " " + r.phase');
  });

  it("英文计数单复数（#1208）：tl-times / if-env-running / if-r-waiting / log-more-n 与依赖图 aria 各带 -one 单数片段、中文两份同文，pickCount 真跑 n=1 出单数", () => {
    const page = consolePage();
    // 中文没有单复数：每对两个 span 写同一句，{n} / {m} 照常替换。 / Chinese has no plural: each pair writes the
    // same sentence twice, {n} / {m} replaced as usual.
    expect(page).toContain('<span id="tl-times" hidden>{n} 次</span>');
    expect(page).toContain('<span id="tl-times-one" hidden>{n} 次</span>');
    expect(page).toContain('<span id="if-env-running" hidden>在跑交付 {n}</span>');
    expect(page).toContain('<span id="if-env-running-one" hidden>在跑交付 {n}</span>');
    expect(page).toContain('<span id="if-r-waiting" hidden>有 {n} 张票在等（冲突 / blocker）</span>');
    expect(page).toContain('<span id="if-r-waiting-one" hidden>有 {n} 张票在等（冲突 / blocker）</span>');
    expect(page).toContain('<span id="log-more-n" hidden>↓ 有 {n} 行新输出</span>');
    expect(page).toContain('<span id="log-more-n-one" hidden>↓ 有 {n} 行新输出</span>');
    // 依赖图 aria 拆成片段拼接：n 与 m 各自判单复数。 / The deps graph aria splits into fragments joined: n and
    // m each judge their own plural.
    expect(page).toContain('<span id="dp-aria-pre" hidden>依赖图：</span>');
    expect(page).toContain('<span id="dp-aria-n" hidden>{n} 个议题</span>');
    expect(page).toContain('<span id="dp-aria-n-one" hidden>{n} 个议题</span>');
    expect(page).toContain('<span id="dp-aria-m" hidden>，{m} 条依赖</span>');
    expect(page).toContain('<span id="dp-aria-m-one" hidden>，{m} 条依赖</span>');
    // 读取处都走 pickCount 选用。 / Every reader picks through pickCount.
    expect(page).toContain("pickCount(L.timesOne, L.times, count)");
    expect(page).toContain("pickCount(tlLabels().logMoreOne, tlLabels().logMore, logPending)");
    expect(page).toContain("pickCount(INFRA.rWaitingOne, INFRA.rWaiting, n)");
    expect(page).toContain("pickCount(INFRA.envRunningOne, INFRA.envRunning, rn)");
    expect(page).toContain("pickCount(L.ariaNOne, L.ariaN, drawn)");
    expect(page).toContain("pickCount(L.ariaMOne, L.ariaM, edgeDrawn)");
    // 真跑 pickCount（tl-times 的选用逻辑）：n=1 单数、其余复数、0 也是复数。 / Really run pickCount (tl-times's
    // selection logic): n = 1 singular, the rest plural, 0 plural too.
    const pick = new Function(
      "return " + page.slice(page.indexOf("function pickCount("), page.indexOf("\n}", page.indexOf("function pickCount(")) + 3),
    )() as (one: string, many: string, n: number) => string;
    expect(pick("{n} run", "{n} runs", 1).replace("{n}", "1")).toBe("1 run");
    expect(pick("{n} run", "{n} runs", 2).replace("{n}", "2")).toBe("2 runs");
    expect(pick("{n} run", "{n} runs", 0).replace("{n}", "0")).toBe("0 runs");
    // 英文页面：单数片段都在。 / The English page: every singular fragment is there.
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const en = consolePage();
      expect(en).toContain('<span id="tl-times-one" hidden>{n} run</span>');
      expect(en).toContain('<span id="tl-times" hidden>{n} runs</span>');
      expect(en).toContain('<span id="if-env-running-one" hidden>{n} delivery running</span>');
      expect(en).toContain('<span id="if-env-running" hidden>{n} deliveries running</span>');
      expect(en).toContain('<span id="if-r-waiting-one" hidden>{n} ticket is waiting (conflicts / blockers)</span>');
      expect(en).toContain('<span id="if-r-waiting" hidden>{n} tickets are waiting (conflicts / blockers)</span>');
      expect(en).toContain('<span id="log-more-n-one" hidden>↓ {n} new line</span>');
      expect(en).toContain('<span id="dp-aria-n-one" hidden>{n} issue</span>');
      expect(en).toContain('<span id="dp-aria-n" hidden>{n} issues</span>');
      expect(en).toContain('<span id="dp-aria-m-one" hidden>, {m} dependency</span>');
      expect(en).toContain('<span id="dp-aria-m" hidden>, {m} dependencies</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("四块面板（运行、待办、队列、用量 / 限额）都迁进了总览区块（#1005 验收标准 1）", () => {
    const page = consolePage();
    const overviewStart = page.indexOf('id="route-overview"');
    const overviewEnd = page.indexOf('id="route-issues"');
    expect(overviewStart).toBeGreaterThan(0);
    expect(overviewEnd).toBeGreaterThan(overviewStart);
    for (const id of ["running", "running-body", "todo-meta", "todo-list", "queue", "queue-body", "usage-table", "limits-table", "clear-all", "action-msg"]) {
      const at = page.indexOf(`id="${id}"`);
      expect(at).toBeGreaterThan(overviewStart);
      expect(at).toBeLessThan(overviewEnd);
    }
  });

  it("收件箱：总览首屏「需要你处理」卡片、已读键、级别排序、⋯ 菜单和高亮播报都在页面里（#1007 验收标准 1、2）", () => {
    const page = consolePage();
    // 卡片在操作提示之后、两栏网格之前，默认 hidden、由脚本在收到快照时取消隐藏。 / The card sits between the
    // action line and the two-column grid, hidden until the script unhides it on the first snapshot.
    const atMsg = page.indexOf('id="action-msg"');
    const atInbox = page.indexOf('id="inbox"');
    const atGrid = page.indexOf('id="overview-grid"');
    expect(atMsg).toBeGreaterThan(0);
    expect(atInbox).toBeGreaterThan(atMsg);
    expect(atGrid).toBeGreaterThan(atInbox);
    expect(page).toContain('<section class="card" id="inbox" hidden>');
    for (const id of ["inbox-list", "inbox-empty", "inbox-error"]) expect(page).toContain(`id="${id}"`);
    // 播报区在卡片外、不 hidden（display:none 会让部分读屏不播）。 / The live region sits outside the card and
    // never hidden (display:none keeps some screen readers from announcing).
    expect(page).toContain('<span id="inbox-live" class="sr-only" aria-live="polite"></span>');
    // 文案走服务端下发的隐藏 span。 / Copy rides the server-supplied hidden spans.
    expect(page).toContain('<span id="ib-act" hidden>');
    expect(page).toContain('<span id="ib-rem" hidden>');
    // 已读状态只存 localStorage（ADR 0020）：键名、坏 JSON / 非数组当空、最多 500 条。 / Read state lives only
    // in localStorage (ADR 0020): the key, bad JSON / non-arrays counting as empty, capped at 500.
    expect(page).toContain('var READ_KEY = "sandpipe-console-read"');
    expect(page).toContain("Array.isArray(arr)");
    expect(page).toContain(".slice(-500)");
    // 排序（§1）：需要动作在提醒前（级别 0/1），同级等待从长到短；后端 buildTodo 先超时再时长的排序不重用。
    // Sorting (§1): action before reminders (levels 0/1), longest wait first within a level; the backend
    // buildTodo's overdue-first order is not reused.
    expect(page).toContain("var LEVEL = Object.create(null);");
    expect(page).toContain('LEVEL.stuck = "act";');
    expect(page).toContain('LEVEL.needsTriage = "rem";');
    expect(page).toContain("if (ra !== rb) return ra - rb;");
    expect(page).toContain("(Number(b.waitedMs) || 0) - (Number(a.waitedMs) || 0)");
    // 首帧只记录（刷新页面不把已有项全闪一遍），之后新出现的需要动作项高亮 3 秒并经 aria-live 播报。
    // The first frame only records (a reload never re-flashes what's already there); afterwards newly seen
    // action rows flash for 3 seconds and get an aria-live sentence.
    expect(page).toContain("inboxSeen === null");
    expect(page).toContain("}, 3000);");
    expect(page).toContain('id="inbox-live"');
    // ⋯ 菜单（§8）：role="menu" / menuitem、Esc 关闭还焦点、按钮 aria-label + aria-haspopup。
    // The ⋯ menu (§8): role="menu" / menuitem, Esc closes handing focus back, and the button carries an
    // aria-label with aria-haspopup.
    expect(page).toContain('menu.setAttribute("role", "menu")');
    expect(page).toContain('b.setAttribute("role", "menuitem")');
    expect(page).toContain('more.setAttribute("aria-haspopup", "menu")');
    expect(page).toContain('if (e.key === "Escape") closeInboxMenu(true);');
    // 行键同源：focusRow 写进 data-row-key 的是带前缀的 "inbox:" + key，inboxRowByKey 必须拿同一个串比，
    // 否则 Esc 还焦点、菜单首项聚焦、3 秒褪去高亮都找不到行。 / Row keys share one source: focusRow writes
    // "inbox:" + key into data-row-key, so inboxRowByKey must compare that same string, or handing focus back on
    // Esc, focusing the first menu item and the 3-second fade all miss the row.
    expect(page).toContain('focusRow(li, primaryFn, "inbox:" + key);');
    expect(page).toContain('getAttribute("data-row-key") === "inbox:" + key');
    // 跨 2 秒重绘保留行内控件焦点（§8 菜单可 Tab 到达）：重绘前记下焦点所在收件箱行的键和第几个控件
    // （主按钮 / ⋯ / 菜单项），重绘后按行键找回同一行再 focus 同序号控件；全局 focusedRowKey 语义不动。
    // Keep in-row control focus across the 2-second redraw (§8: the menu is Tab-reachable): before the redraw
    // note the focused inbox row's key and which control (primary / ⋯ / menu item) held focus, afterwards find
    // the same row by key and refocus the control at that index; the global focusedRowKey semantics stay put.
    expect(page).toContain('var INBOX_CONTROLS = ".ib-primary, .ib-more, .ib-menu button";');
    expect(page).toContain("var keep = inboxFocusNow();");
    expect(page).toContain("inboxFocusBack(keep);");
    const render = page.slice(page.indexOf("function renderInbox(snap)"), page.indexOf("// 队列面板"));
    expect(render.indexOf("var keep = inboxFocusNow();")).toBeGreaterThan(0);
    expect(render.indexOf("var keep = inboxFocusNow();")).toBeLessThan(render.indexOf('list.textContent = "";'));
    expect(render.indexOf("inboxFocusBack(keep);")).toBeGreaterThan(render.indexOf("list.appendChild(inboxRow(it, key));"));
    // 主按钮 / 行上 Enter（§1 点主按钮即已读）：没有可用链接时直接 return、不标已读；标已读后立即重绘，未读点
    // 和 (N) Sandcastle 与菜单「标为已读」一样当场更新。 / Primary button / Enter on the row (§1: the primary
    // button marks read): with no usable link it returns without marking; after marking it redraws at once, so
    // the unread dot and (N) Sandcastle update on the spot just like the menu's "mark read".
    expect(page).toContain(
      'var openTarget = function () {\n    if (!target) return;\n    markReadKey(key, true);\n    if (last) renderInbox(last);\n',
    );
    // 超时（§1）标「已超时」+ 等待时长；标签页标题 (N) Sandcastle / Sandcastle。 / Overdue (§1) gets an
    // "overdue" flag next to the wait; the tab title reads (N) Sandcastle / Sandcastle.
    expect(page).toContain('over.className = "ib-overdue"');
    expect(page).toContain("<title>Sandcastle</title>");
    expect(page).toContain('document.title = n > 0 ? "(" + n + ") Sandcastle" : "Sandcastle";');
    // show() 每帧重绘收件箱。 / show() redraws the inbox every frame.
    expect(page).toContain("renderInbox(snap);");
    // 不可信输入（forge 的标题 / 链接）：收件箱整段脚本不碰 innerHTML。 / Untrusted input (forge titles and
    // links): the whole inbox script never touches innerHTML.
    const fn = page.slice(page.indexOf("var READ_KEY"), page.indexOf("// 队列面板"));
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).not.toContain("innerHTML");
  });

  it("议题列表状态格不折行：td.st 的 nowrap 在样式表里，状态格固定带 st 类、scheduled 的空 cls 也不漏（#1216）", () => {
    // nowrap 挂在 td.st 上（#1216）：scheduled 的状态类是空串，没固定类就没地方挂。 / nowrap hangs off
    // td.st (#1216): scheduled's state class is the empty string, and without a fixed class there is nowhere
    // to hang it.
    expect(consoleStyle()).toContain("td.st { white-space:nowrap; }");
    const page = consolePage();
    // renderIssues 真跑：状态格 className 固定含 st。 / renderIssues really runs: the state cell's className
    // always contains st.
    const lift = (name: string) => {
      const at = page.indexOf(`function ${name}(`);
      expect(at).toBeGreaterThan(0);
      return page.slice(at, page.indexOf("\n}\n", at) + 3);
    };
    type Kid = { className?: string; textContent?: string };
    class FakeEl {
      kids: (FakeEl | Kid)[] = [];
      textContent = "";
      className = "";
      appendChild(c: Kid): void { this.kids.push(c); }
    }
    const body = new FakeEl();
    const els: Record<string, FakeEl> = { "issues-body": body, issues: new FakeEl(), "issues-empty": new FakeEl() };
    const doc = {
      getElementById: (id: string): FakeEl => {
        if (!els[id]) els[id] = new FakeEl();
        return els[id];
      },
      createElement: (): FakeEl => new FakeEl(),
      createTextNode: (t: string): Kid => ({ textContent: t }),
    };
    const renderIssues = new Function(
      "document", "issueIndex", "icon", "LOC", "focusRow",
      lift("isIssueNum") + "\n" + lift("renderIssues") + "\nreturn renderIssues;",
    )(
      doc,
      () => [
        { num: "70", title: "跳过标题", state: { icon: "i-idle", cls: "t-idle", text: "待分诊" }, run: false, todo: false, queue: true, reason: "" },
        { num: "90", title: "本轮排上", state: { icon: "i-clock", cls: "", text: "本轮排上" }, run: false, todo: false, queue: true, reason: "" },
      ],
      (n: string): Kid => ({ className: "i", textContent: n }),
      { run: "在跑", todo: "待办", queue: "队列" },
      (): void => {},
    ) as (snap: Record<string, unknown>) => void;
    renderIssues({});
    const stCell = (i: number): FakeEl => (body.kids[i] as FakeEl).kids[2] as FakeEl;
    expect(stCell(0).className).toBe("st t-idle");
    expect(stCell(1).className).toBe("st");
  });

  it("收件箱间距：#inbox 与下面的网格之间留出和其他卡片一样的间距，间距在样式表里、页面不写内联 style（#1049 验收标准 1）", () => {
    // 16px 对齐 .grid-2 / .stack 的 gap 和横幅的下外边距：卡片间距统一走样式表。 / 16px matches .grid-2 /
    // .stack's gap and the banner's bottom margin: card spacing stays in the stylesheet.
    expect(consoleStyle()).toContain("#inbox { margin:0 0 16px; }");
    const page = consolePage();
    expect(page).toContain('<section class="card" id="inbox" hidden>');
    // 不写内联 style：间距只在 page-style.ts 一处。 / No inline style: the spacing lives only in page-style.ts.
    expect(page).not.toContain('id="inbox" hidden style=');
    // 通知拒绝说明只用现成的 muted class（.lease）；#1298 起宽屏整段放不下，说明作为 .top-actions 的 flex
    // 子项收缩、单行省略号截断，状态条不再收缩（Live 和限额徽章不再被裁）；#1284 起单行只属于宽屏，≤1100px
    // 的媒体查询里放开换行、抵消截断（#1298 评审打回把中间宽度 901～1100 纳入：状态条不收缩，这个区间单行
    // 放不下状态条加按钮组，会把整页撑宽），390px 不再把顶栏撑宽。 / The notification-denied note rides the
    // existing muted class (.lease); since #1298 the wide-screen line can't hold the whole sentence, so the
    // note shrinks as a flex item of .top-actions and truncates to one line with an ellipsis while the status
    // strip stops shrinking (the Live and limits badges are no longer clipped); since #1284 that single line
    // belongs to wide screens only — the ≤1100px media query lets it wrap again and undoes the truncation
    // (#1298's review rejection folded mid widths 901–1100 in: with the strip not shrinking, this range can't
    // fit the strip plus the action group on one line and would widen the page) instead of stretching the top
    // bar at 390px.
    expect(consoleStyle()).toContain("#notify-denied { white-space:nowrap; min-width:0; overflow:hidden; text-overflow:ellipsis; }");
    expect(consoleStyle()).toContain(".top-actions { display:flex; gap:4px; align-items:center; min-width:0; }");
    expect(consoleStyle()).toContain(".status-strip { display:flex; align-items:center; gap:4px; flex:1 0 auto; font-size:13px; }");
    expect(consoleStyle()).not.toContain("flex:1; min-width:0; overflow:hidden");
    expect(consoleStyle()).toContain("#notify-denied { white-space:normal; overflow:visible; text-overflow:clip; }");
    expect(consoleStyle()).not.toContain("#notify-denied { color:");
    // #1298 评审打回：顶栏换行策略从 ≤900px 延伸到 ≤1100px——顶栏多行、行高放开（.app 的顶栏行从 44px 改
    // auto），状态条独立成行、内部仍可换行（徽章不被裁），说明放开换行；页面主体仍到 ≤900px 才退化。
    // / Rejected in #1298's review: the top-bar wrap strategy extends from ≤900px up to ≤1100px — the top bar
    // goes multi-line with its height freed (.app's top-bar row drops the 44px for auto), the strip gets its
    // own row and can still wrap inside it (badges unclipped), the note wraps again; the page body still only
    // degrades at ≤900px.
    expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?\.topbar \{ flex-wrap:wrap; height:auto; padding:8px 12px; gap:8px; \}/);
    expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?\.app \{ grid-template-rows:auto 1fr; \}/);
    expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?\.status-strip \{ order:3; flex-basis:100%; flex-wrap:wrap; overflow:visible; \}/);
    expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?\.top-actions \{ flex-wrap:wrap; min-width:0; \}/);
    expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*?#notify-denied \{ white-space:normal; overflow:visible; text-overflow:clip; \}/);
    // 顺序锁：≤900px 时两条查询都生效，窄屏的 .app 列数行数（单列、三段行）必须盖住中间宽度的，1100 的查询
    // 得排在 900 之前。 / Order lock: at ≤900px both queries apply and the narrow one's .app column and row
    // counts (single column, three row bands) must override the mid-width one's, so the 1100 query has to come
    // before the 900 one.
    expect(consoleStyle()).toMatch(/@media \(max-width: 1100px\) \{[\s\S]*@media \(max-width: 900px\) \{[\s\S]*?\.app \{ grid-template-columns:1fr; grid-template-rows:auto auto 1fr; \}/);
  });

  it("运行卡片的门槛日志尾部：2000 字无空格长行在 <pre> 里按字符折行，不把表格撑出卡片（#1087 验收发现）", () => {
    // 表格是自动布局，pre-wrap 遇到无空格长串不折行，最小内容宽就是整行宽，td 跟着撑宽、溢出卡片挡住旁边面板。
    // overflow-wrap:anywhere 会算进最小内容宽，长串按字符折行。 / The table uses auto layout and pre-wrap won't
    // break an unbroken run, so its min-content width is the whole line and the cell spills past the card;
    // overflow-wrap:anywhere counts toward min-content, so the run breaks per character.
    expect(consoleStyle()).toMatch(/td pre \{[^}]*white-space:pre-wrap;[^}]*overflow-wrap:anywhere;[^}]*\}/);
  });

  it("右栏窄卡片的表格包在横向滚动容器里：1280 宽下限额表（含操作列）表头底色条不再超出卡片右边框（#1077 验收发现）", () => {
    // 表头 nowrap、五列放不进 2fr 的右栏时，表格在容器里横向滚动，不撑出卡片。 / With nowrap headers, five columns
    // that don't fit the 2fr right column scroll inside the wrapper instead of spilling out of the card.
    expect(consoleStyle()).toContain(".table-scroll { overflow-x:auto; }");
    const page = consolePage();
    expect(page).toContain('<div class="table-scroll"><table id="usage-table"></table></div>');
    expect(page).toContain('<div class="table-scroll"><table id="limits-table"></table></div>');
  });

  it("收件箱 ⋯ 菜单点外部关闭：document 级 click 监听放行 ⋯ 与菜单自身、关时不移焦点，Esc 还焦点的行为不变（#1049 验收标准 2）", () => {
    const page = consolePage();
    // 整页唯一一个 document 级 click 监听：菜单没开直接返回，⋯ / 菜单内的点击放行。 / The page's only
    // document-level click listener: return at once with no menu open, and let clicks inside the ⋯ or the
    // menu through.
    const at = page.indexOf('document.addEventListener("click", function (e) {');
    expect(at).toBeGreaterThan(0);
    const doc = page.slice(at, page.indexOf("});", at));
    expect(doc).toContain("inboxMenuOpen === null");
    // 判目标必须用 closest（⋯ 点击重建整行，冒泡到 document 时原按钮已脱离 DOM，closest 对脱离节点也能匹配
    // 自身；contains 会一点开就被关掉）。 / The target check must be closest (a ⋯ click rebuilds the whole
    // row, so the original button is detached by the time the event reaches document; closest still matches a
    // detached node against itself — contains would close the menu the moment it opens).
    expect(doc).toContain('tg.closest(".ib-more, .ib-menu")');
    // 关闭不还焦点（点外部焦点不跳走）；Esc 还焦点的旧行为保持。 / Closing without handing focus back (an
    // outside click never moves focus); Esc keeps the old hand-back.
    expect(doc).toContain("closeInboxMenu(false);");
    expect(doc).not.toContain("closeInboxMenu(true)");
    expect(page).toContain('if (e.key === "Escape") closeInboxMenu(true);');
  });

  it("人工决定弹窗：radio 卡、自己写文本框、后果预览、待确认与快照确认 toast 都在页面里（#1008 验收标准 2、3）", () => {
    const page = consolePage();
    // 弹窗本体在 help-dlg 旁边：原生 <dialog> + radiogroup + 自己写文本框，轻提示在弹窗外。 / The dialog body
    // sits next to help-dlg: a native <dialog> + radiogroup + the write-my-own textbox, the toast outside it.
    expect(page).toContain('<dialog id="decide-dlg" class="dlg" aria-labelledby="dc-heading">');
    expect(page).toContain('id="dc-options" role="radiogroup"');
    expect(page).toContain('<textarea id="dc-text" maxlength="2000" rows="3"');
    expect(page).toContain('<div id="toast" role="status"></div>');
    // 文案走隐藏 span；decfmt / textfmt 是决定评论的模板，与 decisionCommentBody 的默认（messages() 永远 zh）
    // 同一条——预览才和 POST /api/decide 实际发出的正文一字不差，不随页面语言走。 / Copy rides the hidden spans;
    // decfmt / textfmt are the decision-comment templates, the very one decisionCommentBody defaults to
    // (messages() is always zh) — only then does the preview match what POST /api/decide actually posts,
    // character for character, whatever the page language.
    expect(page).toContain('<span id="dc-title" hidden>为议题 {n} 做决定</span>');
    expect(page).toContain('<span id="dc-decfmt" hidden>决定：{c}（经控制台）</span>');
    expect(page).toContain('<span id="dc-textfmt" hidden>决定：{c}（经控制台）</span>');
    expect(page).toContain("⟳ 已提交，等待控制器处理");
    expect(page).toContain("已回到队列（快照已确认）");
    expect(page).toContain("将在 GitHub #{n} 发表评论");
    // 原因（agent 评论，不可信）整段进 textContent——#1220 起经 decideReason 三级兜底（问题 → 停评摘录 → 固定
    // 句），页面不再直接读 s.reason；解析不出选项就只剩文本框（hidden = 有可用选项）。 / The reason (an agent
    // comment, untrusted) goes whole into textContent — since #1220 through decideReason's three-tier fallback
    // (question → stop-comment excerpt → fixed sentence), the page no longer reads s.reason directly; with no
    // parseable options only the textbox remains (hidden = usable options exist).
    expect(page).toContain("var res = decideReason(s, DC);");
    expect(page).toContain('document.getElementById("dc-reason").textContent = res.text;');
    expect(page).toContain('document.getElementById("dc-write-wrap").hidden = usable.length > 0;');
    // radio 卡全由脚本建：role / aria-checked 走 setAttribute（键不拼进选择器）；A–I 直接选挂在弹窗自己的
    // keydown 上（全局单键处理在弹窗里一律退场）。 / Radio cards are built entirely by the script: role /
    // aria-checked via setAttribute (keys never spliced into selectors); A–I direct select hangs on the dialog's
    // own keydown (the global single-key handling steps aside inside dialogs).
    expect(page).toContain('card.setAttribute("role", "radio")');
    expect(page).toContain('card.setAttribute("aria-checked", "false")');
    expect(page).toContain('setAttribute("aria-checked", k === key ? "true" : "false")');
    expect(page).toContain('document.getElementById("decide-dlg").addEventListener("keydown", decideKeys)');
    // 后果预览：{n} 先换、{c} 后换，都用 split().join()（$ 序列不会被当成替换模式）。 / The consequence preview:
    // {n} swapped before {c}, both via split().join() (a $ sequence never reads as a replacement pattern).
    expect(page).toContain('cons.textContent = DC.cons.split("{n}").join(String(decIssue)).split("{c}").join(body);');
    // 待确认（#1008）：提交成功记行键与时刻、行按钮换「已提交」禁用；快照里该项消失且这次拉取晚于提交才算
    // 确认，拉取失败（todo.error）不判——拿不准就不确认。 / Pending decisions (#1008): a successful submit
    // notes the row key and time and the row's button swaps to the disabled "submitted"; confirmed only when the
    // item is gone from a snapshot fetched after the submit, and a failed pull (todo.error) decides nothing —
    // never confirm on unsure ground.
    expect(page).toContain("var inboxPending = Object.create(null);");
    // 提交时刻在点下那一刻记（#1063 验收 5e）：服务端决定成功后紧接着（setImmediate）刷新待办，那次拉取的
    // fetchedAt 晚于点下、早于浏览器收到响应——响应回来后才记 Date.now() 的话即时那次永远不算确认，toast 要等
    // 下一轮定时拉取。
    // / The submit time is noted at the click (#1063, check 5e): right after a successful decision the server
    // refreshes the to-do panel (setImmediate), so that pull's fetchedAt is after the click but before the browser
    // receives the response — noting Date.now() only once the response arrives would never let that pull confirm,
    // and the toast would wait for the next timed pull.
    expect(page).toContain("inboxPending[subRowKey] = { at: subAt };");
    expect(page).not.toContain("inboxPending[subRowKey] = { at: Date.now() };");
    const submitAt = page.indexOf("function submitDecide()");
    const clickPart = page.slice(submitAt, page.indexOf('fetch("/api/nonce")', submitAt));
    expect(clickPart).toContain("var subAt = Date.now();");
    expect(page).toContain("if (inboxPending[key] !== undefined) {");
    expect(page).toContain("if (todo && !todo.error && todo.fetchedAt) {");
    expect(page).toContain('toast(DC.toast.split("{n}").join(goneIssue));');
    // 行键断言同步（#1008、#1220）：待决定的 stuck 行的主动作换成 openDecide，其余行（含出错停下的 stuck）
    // 仍是打开链接。 / The row-key assertion is synced (#1008, #1220): a decide-mode stuck row's primary action
    // swaps to openDecide, the rest (error-stopped stuck rows included) still open their link.
    expect(page).toContain('focusRow(li, primaryFn, "inbox:" + key);');
    expect(page).toContain('var decide = it.kind === "stuck" && stuckMode(it) === "decide";');
    expect(page).toContain("primary.textContent = decide ? DC.open : (usePr ? IB.openPr : IB.open);");
    expect(page).toContain('if (decide) primaryFn = function () { openDecide(it, key); };');
    // 出错停下的 stuck 行没有可用链接时主按钮也禁用（照其余 kind 的口径）；待决定的行不需要链接，不禁。 /
    // An error-stopped stuck row without a usable link disables its primary button too (the other kinds' rule);
    // a decide-mode row needs no link and stays enabled.
    expect(page).toContain("} else if (!target && !decide) {");
    // 已提交待确认时行上 Enter 也不许重开弹窗：primaryFn 在待确认分支里换成空操作再交给 focusRow。 / While a
    // submit awaits confirmation the row's Enter must not reopen the dialog either: primaryFn swaps to a no-op in
    // the pending branch before focusRow gets it.
    const pendingBranch = page.slice(page.indexOf("if (inboxPending[key] !== undefined) {"), page.indexOf("actCell.appendChild(primary);"));
    expect(pendingBranch).toContain("primaryFn = function () {};");
    expect(pendingBranch.indexOf("primaryFn = function () {};")).toBeLessThan(pendingBranch.indexOf("} else"));
    // 提交先取一次性 nonce（x-sandpipe-nonce 头）再 POST 表单编码正文。 / A submit takes a fresh one-time nonce
    // (the x-sandpipe-nonce header) before POSTing the form-encoded body.
    expect(page).toContain('headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" }');
    // 服务端先拒的请求（403 / 401 / 413 / 415 / 404）回 text/plain：两步请求都先看 r.ok，非 ok 读 r.text() 再试
    // JSON.parse 取 message，取不到显示原文；nonce 失败不接着 POST；只有网络错误才是泛泛的「操作失败」。 /
    // Requests the server turns away first (403 / 401 / 413 / 415 / 404) answer text/plain: both steps check r.ok
    // first, a non-ok response reads r.text() then tries JSON.parse for message, falling back to the raw text; a
    // failed nonce never goes on to POST; only a network error shows the generic "action failed".
    const submit = page.slice(page.indexOf("function submitDecide()"), page.indexOf("function decideKeys"));
    expect(submit).toContain("if (!r.ok) return decideFail(r);");
    expect(submit.split("if (!r.ok) return decideFail(r);").length).toBe(3);
    expect(submit).toContain("return r.text().then(function (b) {");
    expect(submit).toContain("JSON.parse(b)");
    expect(submit).toContain('typeof j.message === "string"');
    expect(submit.indexOf("if (!r.ok) return decideFail(r);")).toBeLessThan(submit.indexOf("return r.json();"));
    expect(submit).not.toContain("always answers {ok, message}");
    // 不可信输入（agent 的原因 / 选项）：收件箱加弹窗整段脚本不碰 innerHTML。 / Untrusted input (the agent's
    // reason / options): the whole inbox + dialog script never touches innerHTML.
    const fn = page.slice(page.indexOf("var READ_KEY"), page.indexOf("// 队列面板"));
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).not.toContain("innerHTML");
  });

  it("暂停 / 恢复弹窗与入口：后果文案、运行中才出现的勾选框默认不勾、⋯ 菜单与议题页两个入口、提交定格与 cancel=1（#1057 验收标准 3）", () => {
    const page = consolePage();
    // 弹窗本体照 decide-dlg：原生 <dialog>，后果说明、错误行、按钮组沿用同一批 class。 / The dialog body
    // mirrors decide-dlg: a native <dialog>, the consequence sentence, the error line and the buttons reusing the
    // same classes.
    expect(page).toContain('<dialog id="pause-dlg" class="dlg" aria-labelledby="pa-heading">');
    expect(page).toContain('<p class="dc-cons" id="pa-cons"></p>');
    // 「同时取消当前运行」默认不勾：input 上没有 checked 属性，打开弹窗时脚本再显式复位一次。 / "Also cancel
    // the current run" starts unchecked: no checked attribute on the input, and the script resets it again on
    // every open.
    expect(page).toContain('<label><input type="checkbox" id="pa-cancel"> <span id="pa-run-text"></span></label>');
    expect(page).not.toContain('id="pa-cancel" checked');
    expect(page).toContain('document.getElementById("pa-cancel").checked = false;');
    // 勾选框只在暂停且快照显示有在跑交付时出现（恢复永远不出现）。 / The checkbox only appears when pausing and
    // the snapshot shows running deliveries (never on resume).
    expect(page).toContain('document.getElementById("pa-run-wrap").hidden = !(pause && running);');
    // 文案走隐藏 span（vitest 固定中文）；标题按方向写（评审意见 6），这次是暂停还是恢复一眼可辨。 / Copy rides
    // the hidden spans (vitest pins Chinese); the title names the direction (review note 6), so whether this is a
    // pause or a resume is legible at a glance.
    expect(page).toContain('<span id="pa-title-pause" hidden>暂停议题 {n}</span>');
    expect(page).toContain('<span id="pa-title-resume" hidden>恢复议题 {n}</span>');
    expect(page).not.toContain('id="pa-title"');
    expect(page).toContain('<span id="ib-pause" hidden>暂停议题</span>');
    expect(page).toContain('<span id="ib-resume" hidden>恢复议题</span>');
    expect(page).toContain("<span id=\"pa-cons-pause\" hidden>确认后会摘掉议题 #{n} 的人工选中标签：它不再被领取，也会从 pr-open / 等主分支的候选里消失。</span>");
    expect(page).toContain("<span id=\"pa-cons-resume\" hidden>确认后会把人工选中标签加回议题 #{n}：它恢复被领取。</span>");
    expect(page).toContain("<span id=\"pa-run\" hidden>同时取消当前运行</span>");
    expect(page).toContain('<span id="pa-toast-pause" hidden>#{n} 已暂停</span>');
    expect(page).toContain('<span id="pa-toast-resume" hidden>#{n} 已恢复</span>');
    // 弹窗文字全走 textContent（议号来自快照 / URL，不可信），{n} 用 split().join() 整串换。 / All dialog text
    // goes through textContent (the issue number comes from the snapshot / URL, untrusted), {n} swapped whole via
    // split().join().
    expect(page).toContain('document.getElementById("pa-heading").textContent = (paPause ? PA.titlePause : PA.titleResume).split("{n}").join("#" + paIssue);');
    // 确认按钮按方向写「暂停议题」/「恢复议题」（评审意见 6：单写「确认」看不出这次是哪个动作，「恢复议题」
    // 也和运行状态行里交付的「恢复」按钮区分开）。 / The confirm button names the direction, "Pause issue" /
    // "Resume issue" (review note 6: a bare "Confirm" cannot tell which action this is, and "Resume issue" also
    // stays distinct from the delivery "Resume" button in the running row).
    expect(page).toContain('document.getElementById("pa-submit").textContent = paPause ? PA.pause : PA.resume;');
    // 初始焦点落在「取消」按钮上（评审意见 5）：默认焦点压在「同时取消当前运行」勾选框的话，按空格就会勾上
    // 破坏性选项。 / Initial focus sits on the "Cancel" button (review note 5): with the default focus on the
    // "also cancel the current run" checkbox, one spacebar press would tick the destructive option.
    expect(page).toContain('<button id="pa-close" type="button" autofocus>');
    // 关闭（取消按钮、Esc、成功后脚本 close）焦点回触发元素（评审意见 4）：⋯ 菜单开的回对应行的 .ib-more（按
    // 行键现查，重绘换行也能找回），议题页开的回触发按钮。 / Closing (the cancel button, Esc, a script close
    // after success) hands focus back to the trigger (review note 4): opened from the ⋯ menu it goes to the
    // row's .ib-more (looked up fresh by row key, surviving redraws), opened from the issue page to the trigger
    // button.
    expect(page).toContain('document.getElementById("pause-dlg").addEventListener("close", function () {');
    expect(page).toContain('var b = row && row.querySelector(".ib-more");');
    expect(page).toContain('var pb = document.getElementById("issue-pause");');
    // 模板自带 #，替换值不能再补 # / the template already carries the #, the swapped value must not add another
    expect(page).not.toContain('(pause ? PA.consPause : PA.consResume).split("{n}").join("#"');
    expect(page).toContain('document.getElementById("pa-cons").textContent = (pause ? PA.consPause : PA.consResume).split("{n}").join(paIssue);');
    // 入口两处：⋯ 菜单项（文案随 pausedHere 切、议号不过 isIssueNum 就禁用）和议题页按钮（议题在快照里才
    // 显示）。 / Two entries: the ⋯ menu item (text swapping by pausedHere, disabled unless the number passes
    // isIssueNum) and the issue-page button (shown only while the issue is in the snapshot).
    expect(page).toContain('menu.appendChild(inboxMenuItem(pausedHere[String(it.issue)] ? PA.resume : PA.pause, function () {');
    expect(page).toContain('openPause(String(it.issue), !pausedHere[String(it.issue)], key);');
    expect(page).toContain('<button type="button" id="issue-pause" hidden></button>');
    // 议题页按钮与下面的卡片之间留 16px（对齐卡片间距），走样式表、不写内联 style。 / The issue-page button keeps
    // 16px to the card below (matching the card gap), via the stylesheet, no inline style.
    expect(consoleStyle()).toContain("#issue-pause { margin:0 0 16px; }");
    expect(page).toContain("paBtn.hidden = !found;");
    expect(page).toContain("paBtn.textContent = pausedHere[num] ? PA.resume : PA.pause;");
    // 打开弹窗：议号不过 isIssueNum 不开；运行与否只看快照的 last.running。 / Opening: a number failing
    // isIssueNum never opens; running-ness reads only the snapshot's last.running.
    expect(page).toContain("((last && last.running) || []).forEach(function (r) {");
    expect(page).toContain("if (String(r.issue) === paIssue) running = true;");
    expect(page).toContain('document.getElementById("pause-dlg").showModal();');
    // 快照不带标签：恢复入口只认本页记忆 pausedHere，成功暂停记上、成功恢复删掉。 / The snapshot carries no
    // labels: the resume entry only trusts this page's pausedHere memory, noted on a successful pause and
    // deleted on a successful resume.
    expect(page).toContain("var pausedHere = Object.create(null);");
    expect(page).toContain("if (subPause) pausedHere[subIssue] = true;");
    expect(page).toContain("else delete pausedHere[subIssue];");
    // 提交先取一次性 nonce 再 POST 表单（nonce 放 x-sandpipe-nonce 头），cancel=1 只在勾了取消时发。 / A
    // submit takes a fresh one-time nonce before POSTing the form (the nonce in the x-sandpipe-nonce header),
    // cancel=1 sent only when the cancellation is ticked.
    const sub = page.slice(page.indexOf("function submitPause()"), page.indexOf("function showPauseError"));
    expect(sub.length).toBeGreaterThan(0);
    expect(sub).toContain('"/api/" + (subPause ? "issue-pause" : "issue-unpause") + "/" + encodeURIComponent(subIssue)');
    expect(sub).toContain('headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" }');
    expect(sub).toContain('body: subCancel ? "cancel=1" : ""');
    // 点下定格：subCancel 在置 busy 之前捕获，nonce 回来后不再读勾选框（submitPause 全段只读这一次）。 /
    // Everything freezes at the click: subCancel captured before busy sets, the checkbox never re-read once the
    // nonce returns (read exactly once in all of submitPause).
    expect(sub.indexOf("var subCancel =")).toBeLessThan(sub.indexOf("paBusy = true;"));
    expect(sub.split('document.getElementById("pa-cancel").checked').length).toBe(2);
    // 两步请求都先看 r.ok；非 ok 走 r.text() → JSON.parse 取 message（服务端先拒的请求回 text/plain）。 /
    // Both steps check r.ok first; a non-ok response goes through r.text() → JSON.parse for message (requests
    // the server turns away first answer text/plain).
    expect(sub).toContain("if (!r.ok) return pauseFail(r);");
    expect(sub).toContain("JSON.parse(b)");
    expect(sub).not.toContain("innerHTML");
    // 成功后重绘收件箱与议题页（菜单 / 按钮文字当场翻转）并弹确认 toast；勾了取消时 toast 用服务端的如实结果
    // （写了几个 / 为什么没写，评审意见 7），没勾保持短文案。 / On success the inbox and the issue page redraw
    // (the menu's / button's text flips on the spot) and a confirmation toast pops; with the cancellation ticked
    // the toast carries the server's honest result (how many were written / why not, review note 7), unticked
    // keeps the short copy.
    expect(page).toContain('var paDone = (subPause ? PA.toastPause : PA.toastResume).split("{n}").join(subIssue);');
    expect(page).toContain('if (subCancel && out && typeof out.message === "string" && out.message !== "") paDone = out.message;');
    expect(page).toContain("toast(paDone);");
    expect(page).not.toContain('PA.toastResume).split("{n}").join("#"');
  });

  it("暂停 / 恢复弹窗英文文案（#1057）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      // 隐藏 span 过 escapeHtml，撇号是 &#39;，浏览器 textContent 还原成 '。 / The hidden span is HTML-escaped, so
      // the apostrophe is &#39; in the markup and textContent turns it back into '.
      expect(page).toContain('<span id="ib-pause" hidden>Pause issue</span>');
      expect(page).toContain('<span id="ib-resume" hidden>Resume issue</span>');
      expect(page).toContain('<span id="pa-title-pause" hidden>Pause issue {n}</span>');
      expect(page).toContain('<span id="pa-title-resume" hidden>Resume issue {n}</span>');
      expect(page).toContain("<span id=\"pa-cons-pause\" hidden>Confirming removes issue #{n}&#39;s human-picked label: it stops being picked up and disappears from the pr-open / awaiting-main candidates.</span>");
      expect(page).toContain("<span id=\"pa-cons-resume\" hidden>Confirming adds the human-picked label back to issue #{n}; it can be picked up again.</span>");
      expect(page).toContain("<span id=\"pa-run\" hidden>Also cancel the current run</span>");
      expect(page).toContain('<span id="pa-toast-pause" hidden>#{n} paused</span>');
      expect(page).toContain('<span id="pa-toast-resume" hidden>#{n} resumed</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("放行受保护 PR 弹窗与入口：后果写清打标签的是议题、输入 PR 号逐字相等才可确认、⋯ 菜单只在带 PR 的 prOpen 行、提交定格（#1059 验收标准 3）", () => {
    const page = consolePage();
    // 弹窗本体照 pause-dlg / scope-dlg：原生 <dialog>，后果说明、错误行、按钮组沿用同一批 class。 / The dialog
    // body mirrors pause-dlg / scope-dlg: a native <dialog>, the consequence sentence, the error line and the
    // buttons reusing the same classes.
    expect(page).toContain('<dialog id="allow-dlg" class="dlg" aria-labelledby="ap-heading">');
    expect(page).toContain('<p class="dc-cons" id="ap-cons-text"></p>');
    expect(page).toContain('<p class="dc-error" id="ap-error" hidden></p>');
    // PR 号输入框：初始焦点落在输入框上（这里没有勾选框可误触，打数字无害，Esc 总能取消）。 / The PR number
    // input: initial focus sits on it (no checkbox to mistick here, typing digits is harmless, Esc always
    // cancels).
    expect(page).toContain('<input type="text" id="ap-pr" autocomplete="off" inputmode="numeric" autofocus>');
    // 确认按钮初始禁用；输入框样式照 #dc-text（#1059）。 / The confirm button starts disabled; the input's style
    // follows #dc-text (#1059).
    expect(page).toContain('<button id="ap-submit" type="button" disabled>');
    expect(consoleStyle()).toContain("#ap-pr { width:100%; box-sizing:border-box;");
    // 弹窗不在 main 里，吃不到 main button:disabled；弹窗按钮禁用态要自己有淡化与禁止光标，否则输错号码时
    // 「确认放行」看起来和可点时一模一样（#1059 浏览器验收发现）。 / The dialog sits outside main, so main
    // button:disabled never reaches it; dialog buttons need their own faded, not-allowed disabled look, or
    // "Confirm allow" looks clickable while the typed number is wrong (#1059 browser check).
    expect(consoleStyle()).toContain(".dc-btns button:disabled { opacity:.5; cursor:not-allowed; }");
    // 文案走隐藏 span（vitest 固定中文）：标题与后果带占位，后果写明打放行标签的是议题本体、只放行指引
    // Protected 列的路径、不会自动合并。 / Copy rides the hidden spans (vitest pins Chinese): title and
    // consequence carry placeholders, the consequence naming the issue as the label's target, the guide's
    // Protected paths as the scope, and no auto-merge.
    expect(page).toContain('<span id="ap-title" hidden>放行受保护 PR {n}</span>');
    expect(page).toContain('<span id="ib-allow" hidden>放行受保护 PR</span>');
    expect(page).toContain("<span id=\"ap-cons\" hidden>只对挡在受保护路径上的 PR 有用：确认后会给这条 PR 关联的议题 #{i} 打上放行标签（sandcastle:allow-protected），只放行该议题实现指引「- **Protected**」列出的路径，并给 PR #{n} 留一条「经控制台放行」评论。不会自动合并，也不会立刻重新过门槛，合并条件不变。</span>");
    expect(page).toContain('<span id="ap-pr-label" hidden>输入这条 PR 的号码以确认：</span>');
    expect(page).toContain('<span id="ap-toast" hidden>已放行 PR #{n}</span>');
    // 放行范围区（评审意见 2）：加载说明行、议题链接行、路径标题、路径列表、超出条数行——预览随弹窗数据下发，
    // span 只管文案、目标元素另起 id（照 ap-cons / ap-cons-text 的办法，免得 getElementById 撞名）。
    // / The allow-scope block (review note 2): the loading line, the issue-link line, the paths heading, the path
    // list and the overflow line — the scope reaches the dialog as data; spans carry copy only and the target
    // elements take their own ids (ap-cons / ap-cons-text's pattern, so getElementById never collides).
    expect(page).toContain('<span id="ap-scope-loading" hidden>正在读取放行范围…</span>');
    expect(page).toContain('<span id="ap-issue-link" hidden>议题 #{i}</span>');
    expect(page).toContain('<span id="ap-paths-head" hidden>该议题指引声明可放行的路径：</span>');
    expect(page).toContain('<span id="ap-paths-more" hidden>…还有 {n} 条</span>');
    expect(page).toContain('<p class="dc-cons" id="ap-scope-status" hidden></p>');
    expect(page).toContain('<p class="dc-cons" id="ap-issue-link-wrap" hidden><a id="ap-issue-a" target="_blank" rel="noopener"></a></p>');
    expect(page).toContain('<p class="dc-cons" id="ap-paths-head-text" hidden></p>');
    expect(page).toContain('<ul id="ap-paths" class="ap-paths" hidden></ul>');
    expect(page).toContain('<p class="dc-cons" id="ap-paths-more-text" hidden></p>');
    expect(consoleStyle()).toContain(".ap-paths {");
    // 弹窗文字全走 textContent（PR / 议题号来自快照，不可信），{n} / {i} 用 split().join() 整串换。 / All dialog
    // text goes through textContent (the PR / issue numbers come from the snapshot, untrusted), {n} / {i}
    // swapped whole via split().join().
    expect(page).toContain('document.getElementById("ap-heading").textContent = AP.title.split("{n}").join("#" + apPr);');
    // 模板里已自带「#」（#{i} / #{n}），替换只填裸号码，否则显示成「##1042」（#1059 验收发现）。 / The templates
    // already carry the "#" (#{i} / #{n}), so the swap fills bare numbers only — otherwise it reads "##1042"
    // (found in #1059's browser check).
    expect(page).toContain('document.getElementById("ap-cons-text").textContent = AP.cons.split("{n}").join(apPr).split("{i}").join(apIssue ?? "");');
    expect(page).not.toContain('AP.cons.split("{n}").join("#"');
    expect(page).not.toContain('AP.toast.split("{n}").join("#"');
    // 打开弹窗：PR 号不过 isIssueNum 不开；每次打开先复位（输入清空、错误行收起）。 / Opening: a PR number
    // failing isIssueNum never opens; every open resets first (the input emptied, the error line hidden).
    expect(page).toContain("function openAllow(prId, issue, rowKey, issueUrl) {");
    expect(page).toContain('document.getElementById("allow-dlg").showModal();');
    expect(page).toContain('input.value = "";');
    expect(page).toContain('err.textContent = "";');
    // 入口把议题链接（快照里的 it.url）传给弹窗。 / The entry passes the issue link (the snapshot's it.url) to the
    // dialog.
    expect(page).toContain('openAllow(String(it.pr.id), String(it.issue), key, typeof it.url === "string" ? it.url : undefined);');
    // 预览（评审意见 2）：打开时 GET 读路由拉放行范围；链接只认 https（快照数据不可信）；路径逐条
    // createElement + textContent（转义），超 AP_PATHS_MAX 进「还有 n 条」行。 / The preview (review note 2):
    // opening GETs the read route for the allow scope; the link only takes https (snapshot data, untrusted); each
    // path goes through createElement + textContent (escaped), the ones past AP_PATHS_MAX land in the "n more"
    // line.
    const scope = page.slice(page.indexOf("function openAllow"), page.indexOf("function submitAllow"));
    expect(scope.length).toBeGreaterThan(0);
    expect(scope).toContain('fetch("/api/allow-protected/" + encodeURIComponent(prId))');
    expect(scope).toContain('issueUrl.slice(0, 8) === "https://"');
    expect(scope).toContain("var AP_PATHS_MAX = 10;");
    expect(scope).toContain("var li = document.createElement(\"li\");");
    expect(scope).toContain("li.textContent = p;");
    // 输入框按 Enter（评审意见 6）：号码逐字相等才提交，不等时只拦住默认行为（form 里没有包裹，但 Enter 别引发
    //别的提交）；预览失败时同样不提交（#1082）。 / Enter in the input (review note 6): submits only on byte
    // equality; otherwise the default is just refused; nothing submits with a failed preview either (#1082).
    expect(page).toContain('document.getElementById("ap-pr").addEventListener("keydown", function (e) {');
    expect(page).toContain('if (!apBusy && !apPreviewFailed && apPr !== null && document.getElementById("ap-pr").value === apPr) submitAllow();');
    // 确认按钮只在输入与 PR 号逐字相等时可用：busy 或预览失败时锁死，解锁回到逐字相等判定，输入监听实时判定
    // （#1082）。 / The confirm button enables only when the input equals the PR number byte for byte: locked
    // while busy or with a failed preview, back to the byte-equality test on unlock, judged live by the input
    // listener (#1082).
    expect(page).toContain("document.getElementById(\"ap-submit\").disabled = busy || apPreviewFailed || document.getElementById(\"ap-pr\").value !== apPr;");
    expect(page).toContain('document.getElementById("ap-submit").disabled = apPreviewFailed || document.getElementById("ap-pr").value !== apPr;');
    // 入口只在带 PR 的 prOpen 行的 ⋯ 菜单里（议题号畸形的服务端也会拒绝，菜单只做第一道筛）。 / The entry lives
    // only in a PR-carrying prOpen row's ⋯ menu (a malformed issue number is still refused server-side — the
    // menu is only the first sieve).
    expect(page).toContain('if (it.kind === "prOpen" && it.pr && isIssueNum(String(it.pr.id))) {');
    // 提交契约：先取一次性 nonce 再 POST /api/allow-protected/<PR>（nonce 放 x-sandpipe-nonce 头），表单体
    // pr=<逐字输入的号>；输入与 PR 号逐字相等才提交。 / The submit contract: a fresh one-time nonce before
    // POSTing /api/allow-protected/<PR> (the nonce in the x-sandpipe-nonce header), the form body pr=<the
    // verbatim typed number>; the input must equal the PR number byte for byte before submitting.
    const sub = page.slice(page.indexOf("function submitAllow()"), page.indexOf("function showAllowError"));
    expect(sub.length).toBeGreaterThan(0);
    expect(sub).toContain('"/api/allow-protected/" + encodeURIComponent(subPr)');
    expect(sub).toContain('headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" }');
    expect(sub).toContain('body: "pr=" + encodeURIComponent(subTyped)');
    expect(sub).toContain("if (subTyped !== subPr) return;");
    // 点下定格：subPr / subTyped 在置 busy 之前捕获，请求拼装只用捕获值。 / Everything freezes at the click:
    // subPr / subTyped captured before busy sets, the request built only from the captured values.
    expect(sub.indexOf("var subTyped =")).toBeLessThan(sub.indexOf("apBusy = true;"));
    // 两步请求都先看 r.ok；非 ok 走 r.text() → JSON.parse 取 message。 / Both steps check r.ok first; a non-ok
    // response goes through r.text() → JSON.parse for message.
    expect(sub).toContain("if (!r.ok) return allowFail(r);");
    expect(sub).toContain("JSON.parse(b)");
    // 不可信输入（PR / 议题号、服务端原因）：放行整段脚本不碰 innerHTML。 / Untrusted input (the PR / issue
    // numbers, the server's reason): the whole allow script never touches innerHTML.
    const fn = page.slice(page.indexOf("var apPr = null;"), page.indexOf('document.getElementById("ap-submit").onclick = submitAllow;'));
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).not.toContain("innerHTML");
    // 关闭（取消、Esc、成功）焦点回触发行 ⋯：按 apRowKey 现查（照 pause 的办法，重绘换行也能找回）。 /
    // Closing (cancel, Esc, success) hands focus to the trigger row's ⋯: looked up fresh by apRowKey (pause's
    // approach, surviving redraws).
    expect(page).toContain('document.getElementById("allow-dlg").addEventListener("close", function () {');
    expect(page).toContain("var row = inboxRowByKey(apRowKey);");
    // 成功 toast 用短文案（服务端的如实长消息留在弹窗错误行的职责之外——放行成功后弹窗已关）。 / The success
    // toast uses the short copy (the server's long honest message has no dialog error line left to fill — the
    // dialog is closed on success).
    expect(page).toContain('toast(AP.toast.split("{n}").join(subPr));');
  });

  // —— 评审意见 3/4：提交失败后焦点回到弹窗内（busy 置位禁用了持焦点的元素，焦点掉到 body）；busy 时 Esc 的
  // cancel 事件被拦（提交中关弹窗会把失败吞进一个看不见的弹窗）；响应回来弹窗已关时错误改走 toast。
  // —— Review notes 3/4: after a failed submit focus returns into the dialog (setting busy disabled the focused
  // element, dropping focus to body); Esc's cancel event is refused while busy (closing mid-submit would swallow
  // the failure into an invisible dialog); an error arriving after the dialog closed goes to the toast instead.
  it("写弹窗失败收尾：busy 时 Esc 不关、失败焦点回弹窗内、弹窗已关错误走 toast（#1059 评审意见 3/4）", () => {
    const page = consolePage();
    // 四个写弹窗各一条 cancel 监听，busy 时 preventDefault。 / One cancel listener per write dialog, preventDefault
    // while busy.
    expect(page).toMatch(/document\.getElementById\("allow-dlg"\)\.addEventListener\("cancel", function \(e\) \{\n  if \(apBusy\) e\.preventDefault\(\);\n\}\);/);
    expect(page).toMatch(/document\.getElementById\("pause-dlg"\)\.addEventListener\("cancel", function \(e\) \{\n  if \(paBusy\) e\.preventDefault\(\);\n\}\);/);
    expect(page).toMatch(/document\.getElementById\("decide-dlg"\)\.addEventListener\("cancel", function \(e\) \{\n  if \(decBusy\) e\.preventDefault\(\);\n\}\);/);
    expect(page).toMatch(/document\.getElementById\("scope-dlg"\)\.addEventListener\("cancel", function \(e\) \{\n  if \(scBusy\) e\.preventDefault\(\);\n\}\);/);
    // 失败收尾统一形（allowBack / pauseBack / decideBack / scopeBack）：解锁 → 弹窗已关 toast 兜底 → 开着才写
    // 错误行并把焦点放回弹窗内的元素（放行回输入框、暂停回取消按钮、决定回取消按钮、保存回取消按钮）。
    // / One shared failure shape (allowBack / pauseBack / decideBack / scopeBack): unlock → the closed-dialog
    // toast fallback → only when open, fill the error line and put focus back inside the dialog (allow to the
    // input, pause to Cancel, decide to Cancel, save to Cancel).
    const back = (name: string): string => page.slice(page.indexOf(`function ${name}(msg)`), page.indexOf(`function ${name}(msg)`) + 400);
    for (const name of ["allowBack", "pauseBack", "decideBack", "scopeBack"]) {
      const body = back(name);
      expect(body.length).toBeGreaterThan(0);
      expect(body).toContain("if (!dlg.open) { toast(msg); return; }");
    }
    expect(page.slice(page.indexOf("function allowBack"))).toContain('document.getElementById("ap-pr").focus();');
    expect(page.slice(page.indexOf("function pauseBack"))).toContain('document.getElementById("pa-close").focus();');
    expect(page.slice(page.indexOf("function decideBack"))).toContain('document.getElementById("dc-cancel").focus();');
    expect(page.slice(page.indexOf("function scopeBack"))).toContain('document.getElementById("sc-close").focus();');
    // 失败路径都走各自的收尾函数（不再直接 showXxxError）。 / Failure paths all go through their wrap-up (never
    // showXxxError directly any more).
    const sub = page.slice(page.indexOf("function submitAllow()"), page.indexOf("function showAllowError"));
    expect(sub).toContain("allowBack(");
    expect(sub).not.toContain("showAllowError(");
  });

  // —— #1082：GET 预览失败后确认按钮保持禁用（Enter 也提交不了），重开弹窗才复位。服务端会用同一份解析再拒
  // 一次、不会误放行，但弹窗里已经显示错误还亮着确认按钮，交互上误导。
  // —— #1082: after a failed GET preview the confirm button stays disabled (Enter refuses too) and only
  // reopening the dialog resets it. The server would refuse the same parse once more — nothing slips through —
  // but a lit confirm button beside a visible error misleads.
  it("预览失败禁用确认（#1082）：catch 在 seq 守卫后置 apPreviewFailed 并禁用按钮、openAllow 复位、四处重算与提交守卫都带该标志", () => {
    const page = consolePage();
    // 预览失败的收尾：catch 自己的 seq 守卫（lastIndexOf——.then 里的同款在前）之后才置标志（旧弹窗请求的
    // 失败不锁新打开的弹窗），然后禁用确认按钮。 / The failed preview's wrap-up: the flag sets only after the
    // catch's own seq guard (lastIndexOf — the .then's twin sits earlier; a stale request's failure never locks
    // a freshly opened dialog), then the confirm button disables.
    const scope = page.slice(page.indexOf("function openAllow"), page.indexOf("function submitAllow"));
    expect(scope).toContain("apPreviewFailed = true;");
    expect(scope.indexOf("apPreviewFailed = true;")).toBeGreaterThan(scope.lastIndexOf("seq !== apSeq"));
    expect(scope.slice(scope.indexOf("apPreviewFailed = true;"))).toContain('document.getElementById("ap-submit").disabled = true;');
    // openAllow 的复位段清标志、且在 showModal 之前（重开弹窗后确认按钮回到「逐字相等」判定）。 / openAllow's
    // reset clears the flag and sits before showModal (a reopened dialog's confirm button falls back to the
    // byte-equality test).
    expect(scope).toContain("apPreviewFailed = false;");
    expect(scope.indexOf("apPreviewFailed = false;")).toBeLessThan(scope.indexOf("showModal()"));
    // 确认按钮的四处重算与提交守卫都带标志：setAllowBusy（allowBack 解锁走它）、输入监听、Enter、submitAllow
    // 开头——漏一处，提交失败点「返回」后按钮会重新亮。 / All four recalcs of the confirm button and the submit
    // guard carry the flag: setAllowBusy (allowBack unlocks through it), the input listener, Enter, and the head
    // of submitAllow — missing one relights the button after a failed submit.
    expect(page).toContain("document.getElementById(\"ap-submit\").disabled = busy || apPreviewFailed || document.getElementById(\"ap-pr\").value !== apPr;");
    expect(page).toContain('document.getElementById("ap-submit").disabled = apPreviewFailed || document.getElementById("ap-pr").value !== apPr;');
    expect(page).toContain('if (!apBusy && !apPreviewFailed && apPr !== null && document.getElementById("ap-pr").value === apPr) submitAllow();');
    const sub = page.slice(page.indexOf("function submitAllow()"), page.indexOf("function showAllowError"));
    expect(sub).toContain("if (apPr === null || apBusy || apPreviewFailed) return;");
  });

  it("放行受保护 PR 弹窗英文文案（#1059）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      // 隐藏 span 过 escapeHtml，撇号是 &#39;，浏览器 textContent 还原成 '。 / The hidden span is HTML-escaped, so
      // the apostrophe is &#39; in the markup and textContent turns it back into '.
      expect(page).toContain('<span id="ap-title" hidden>Allow protected PR {n}</span>');
      expect(page).toContain('<span id="ib-allow" hidden>Allow protected PR</span>');
      expect(page).toContain("<span id=\"ap-cons\" hidden>Only useful for a PR held up by protected paths: confirming adds the allow label (sandcastle:allow-protected) to this PR&#39;s linked issue #{i}, which allows only the paths listed under “- **Protected**” in that issue&#39;s implementation guide, and posts an “allowed via console” comment on PR #{n}. Nothing auto-merges and the gates don&#39;t re-run right away; merge conditions are unchanged.</span>");
      expect(page).toContain("<span id=\"ap-pr-label\" hidden>Type this PR&#39;s number to confirm: </span>");
      expect(page).toContain('<span id="ap-toast" hidden>PR #{n} allowed</span>');
      expect(page).toContain('<span id="ap-scope-loading" hidden>Reading the allow scope…</span>');
      expect(page).toContain('<span id="ap-issue-link" hidden>Issue #{i}</span>');
      expect(page).toContain("<span id=\"ap-paths-head\" hidden>Paths the issue&#39;s guide allows:</span>");
      expect(page).toContain('<span id="ap-paths-more" hidden>…and {n} more</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("设置页（#1058 验收标准 3）：勾选列表与确认弹窗、保存按钮与 toast，占位说明移除；设置区块不再有 maxParallel / 启停控制入口", () => {
    const page = consolePage();
    // 占位说明被真面板替换。 / The placeholder note is replaced by the real panel.
    expect(page).not.toContain("设置项还没迁进来");
    // 面板骨架：数据拿不到的空状态、卡片、当前范围状态行、过期提示行、列表、错误行、页脚保存按钮（没勾时
    // 禁用、旁边 muted 说明讲清为什么——评审意见 4：直接消失没有说明）。 / Panel skeleton: the empty state
    // for unreadable data, the card, the current-scope status line, the stale note, the list, the error line
    // and the footer save button (disabled with nothing ticked, the muted line beside it saying why — review
    // note 4: vanishing explains nothing).
    expect(page).toContain('<div class="empty" id="scope-empty" hidden>');
    expect(page).toContain('<p id="scope-empty-sub"></p>');
    expect(page).toContain('<section class="card" id="scope-card" hidden>');
    expect(page).toContain("<h2>编辑范围</h2>");
    expect(page).toContain('<p class="lease" id="scope-state"></p>');
    expect(page).toContain('<p class="dc-error" id="scope-stale" hidden></p>');
    expect(page).toContain('<div id="scope-list"></div>');
    expect(page).toContain('<p class="dc-error" id="scope-error" hidden></p>');
    expect(page).toContain('<p class="card-foot"><button id="scope-save" type="button" disabled>');
    expect(page).toContain('<span class="lease" id="scope-none">至少选一个议题；要不限范围请删除 only.txt。</span>');
    // 文案走隐藏 span（vitest 固定中文）。 / Copy rides hidden spans (vitest pins Chinese).
    expect(page).toContain("<span id=\"sc-title\" hidden>保存指定议题名单？</span>");
    expect(page).toContain("<span id=\"sc-cons\" hidden>将原子写入 .sandcastle/only.txt，下一轮调度生效。正在跑的议题不受影响。</span>");
    // 已拍板的确认弹窗补话：第一次保存（还没有 only.txt）会顶替 SANDCASTLE_ONLY 环境变量。 / The decided
    // dialog addition: a first save (no only.txt yet) replaces the SANDCASTLE_ONLY environment variable.
    expect(page).toContain("<span id=\"sc-cons-new\" hidden>之前没有 only.txt，新建后会顶替 SANDCASTLE_ONLY 环境变量。</span>");
    expect(page).toContain("<span id=\"sc-stale\" hidden>名单里这些议题已经不在开着的议题里，保存后会去掉：</span>");
    expect(page).toContain("<span id=\"sc-diff-add\" hidden>将写入：</span>");
    expect(page).toContain("<span id=\"sc-diff-drop\" hidden>将从名单去掉：</span>");
    expect(page).toContain('<span id="sc-toast" hidden>已写入 .sandcastle/only.txt，下一轮生效</span>');
    // 当前范围状态行与收窄提示（评审意见 3）：一个都不勾时页面照样说清控制器此刻的实际行为。 / The current-scope
    // status line and the narrowing note (review note 3): with nothing ticked the page still states what the
    // controller is actually doing.
    expect(page).toContain('<span id="sc-state-file" hidden>当前名单（only.txt）：</span>');
    expect(page).toContain('<span id="sc-state-file-empty" hidden>当前不限范围：only.txt 里没有议题号。</span>');
    expect(page).toContain('<span id="sc-state-env" hidden>当前按环境变量 SANDCASTLE_ONLY：</span>');
    expect(page).toContain('<span id="sc-state-env-broken" hidden>环境变量 SANDCASTLE_ONLY 里的名字认不出：先在终端修正它，或在这里保存一份名单接手。</span>');
    expect(page).toContain('<span id="sc-state-none" hidden>当前不限范围（没有 only.txt）。</span>');
    expect(page).toContain('<span id="sc-narrow" hidden>这次保存会从不限范围收窄为 {N} 个议题。</span>');
    expect(page).toContain('<span id="sc-narrow-one" hidden>这次保存会从不限范围收窄为 1 个议题。</span>');
    // 弹窗照 pause-dlg 的 class 组合：原生 <dialog>、后果说明、差异行、错误行、按钮组；初始焦点在「取消」。
    // / The dialog mirrors pause-dlg's class set: a native <dialog>, the consequence sentence, the diff line,
    // the error line and the buttons; initial focus on "Cancel".
    expect(page).toContain('<dialog id="scope-dlg" class="dlg" aria-labelledby="sc-heading">');
    expect(page).toContain('<p class="dc-cons" id="sc-cons-text"></p>');
    // 差异区是块级容器（<p> 里不能套 div），「将写入」「将从名单去掉」各占一行。 / The diff area is a block
    // container (a <p> cannot hold divs); "will write" and "will drop" each take their own line.
    expect(page).toContain('<div class="dc-cons" id="sc-diff"></div>');
    expect(page).not.toContain('<p class="dc-cons" id="sc-diff">');
    expect(page).toContain('<p class="dc-error" id="sc-error" hidden></p>');
    expect(page).toContain('<button id="sc-close" type="button" autofocus>');
    expect(page).toContain('<button id="sc-submit" type="button">确认写入</button>');
    // 第一次保存的后果多带「顶替 SANDCASTLE_ONLY」一句。 / A first save adds the "replaces SANDCASTLE_ONLY"
    // sentence to the consequences.
    expect(page).toContain("settingsOnly === null ? SC.cons + SC.consNew : SC.cons");
    // 列表与标题全走 createElement / textContent（标题是 forge 数据，不可信）；重画先清空。 / List and titles
    // go through createElement / textContent (titles are forge data, untrusted); a redraw clears first.
    expect(page).toContain('txt.textContent = "#" + it.number + " " + it.title;');
    // 每个议题一行：label 外面套块级 div 再挂进列表（label 是行内元素，直接挂会挤成一段折行）。 / One issue
    // per row: each label is wrapped in a block-level div before joining the list (a bare inline label would
    // run together into one wrapped paragraph).
    expect(page).toContain('var row = document.createElement("div");');
    expect(page).toContain("row.appendChild(lab);");
    expect(page).toContain("list.appendChild(row);");
    expect(page).not.toContain("list.appendChild(lab);");
    expect(page).toContain("while (list.firstChild) list.removeChild(list.firstChild);");
    // 差异两行：先清空，每段一个 div 用 textContent 填（不再空格拼进同一行）；两段都空整块隐藏。 / Two diff
    // lines: clear first, one div per part filled via textContent (no more space-joining into one line); both
    // empty hides the whole block.
    expect(page).toContain("while (diff.firstChild) diff.removeChild(diff.firstChild);");
    expect(page).toContain('var line = document.createElement("div");');
    expect(page).toContain("line.textContent = t;");
    expect(page).toContain("diff.appendChild(line);");
    expect(page).toContain("diff.hidden = parts.length === 0;");
    expect(page).not.toContain('parts.join(" ")');
    // 勾选状态进 data-num，勾选集合按它取（议题号不进 innerHTML）。 / Tick state rides data-num and the ticked
    // set reads from it (issue numbers never enter innerHTML).
    expect(page).toContain('box.setAttribute("data-num", String(it.number));');
    expect(page).toContain('c.getAttribute("data-num")');
    // 空勾不开弹窗、不发请求（空名单等于不限范围，绝不从设置页写出）。 / An empty tick set never opens the
    // dialog nor sends anything (an empty list means no scope limit — never written from the settings page).
    expect(page).toContain("if (picked.length === 0) return;");
    // 提交定格照 pause：busy + seq，晚到的响应不动弹窗；请求体只用点下时刻捕获的勾选。 / The submit freezes
    // like pause: busy + seq, a late response never touches the dialog; the body only carries the click-time
    // ticks.
    expect(page).toContain("function setScopeBusy(busy) {");
    expect(page).toContain("if (seq === scSeq) {");
    expect(page).toContain('body: "issues=" + encodeURIComponent(subPicked.join(","))');
    // 成功后关弹窗、toast、重拉数据（勾选状态与过期提示跟着新名单变）。 / On success: close the dialog, toast
    // and refetch (tick state and the stale note follow the new list).
    expect(page).toContain("toast(SC.toast);");
    expect(page).toContain("loadSettings();");
    // 被拒后解锁并把焦点放回弹窗的「取消」（评审意见 2：提交禁用了持焦点的按钮，焦点落到 body）。 / A rejection
    // unlocks and puts focus back on the dialog's "Cancel" (review note 2: submitting disabled the focused
    // button, dropping focus to body).
    expect(page).toContain("function scopeBack(msg) {");
    expect(page).toContain('document.getElementById("sc-close").focus();');
    // 关闭弹窗焦点回保存按钮。 / Closing the dialog hands focus back to the save button.
    expect(page).toContain('var b = document.getElementById("scope-save");');
    // 状态行按 scopeSource 分四种如实写（评审意见 3），来源字段认不出也算数据坏（fail-closed）。 / The status
    // line writes all four scopeSource kinds honestly (review note 3), and an unknown source counts as broken
    // data too (fail-closed).
    expect(page).toContain('if (settingsSource === "file") {');
    expect(page).toContain('stateEl.textContent = SC.stateEnvBroken;');
    expect(page).toContain('if (src !== "file" && src !== "env" && src !== "envBroken" && src !== "none") throw');
    // 没勾时禁用保存按钮（不隐藏），旁边那行 muted 说明是解释。 / The save button disables (never hides) with
    // nothing ticked; the muted line beside it is the explanation.
    expect(page).toContain('document.getElementById("scope-save").disabled = scopeChecked().length === 0;');
    // 从不限范围收窄时确认框第一行写明（评审意见 3）。 / Narrowing from unrestricted names itself on the dialog's
    // first line (review note 3).
    // 只勾一个用单数句（英文 1 issues 单复数不对）。 / One ticked uses the singular sentence.
    expect(page).toContain('parts.push(picked.length === 1 ? SC.narrowOne : SC.narrow.replace("{N}", String(picked.length)));');
    expect(page).toContain('narrowOne: label("sc-narrow-one")');
    // 进设置页才拉数据（route() 里挂 settings 键）。 / Data loads only when entering the route (keyed on
    // settings inside route()).
    expect(page).toContain('if (key === "settings") loadSettings();');
    // 设置区块不再有 maxParallel / 启停控制入口（ADR 0020：范围编辑只是原子写 only.txt）。 / The settings
    // section carries no maxParallel / start-stop controller entries (ADR 0020: scope editing is only an atomic
    // only.txt write).
    const slice = page.slice(page.indexOf('id="route-settings"'), page.indexOf('<span id="l-online"'));
    expect(slice).not.toContain("maxParallel");
    expect(slice).not.toContain("启动");
    expect(slice).not.toContain("停止");
  });

  it("设置页英文文案（#1058）：sc-* span 与按钮都是英文", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain("<h2>Edit the scope</h2>");
      expect(page).toContain("<span id=\"sc-title\" hidden>Save the ticket list?</span>");
      expect(page).toContain("<span id=\"sc-cons\" hidden>Writes .sandcastle/only.txt atomically; it applies on the next scheduling pass. Running issues are unaffected. </span>");
      expect(page).toContain("<span id=\"sc-cons-new\" hidden>There is no only.txt yet; once created it replaces the SANDCASTLE_ONLY environment variable.</span>");
      expect(page).toContain("<span id=\"sc-stale\" hidden>These numbers in the list are no longer open issues and will be dropped on save: </span>");
      expect(page).toContain('<span id="sc-diff-add" hidden>Will write: </span>');
      expect(page).toContain('<span id="sc-diff-drop" hidden>Will drop from the list: </span>');
      expect(page).toContain('<span id="sc-toast" hidden>Written to .sandcastle/only.txt; it applies next pass</span>');
      expect(page).toContain('<span id="sc-state-file" hidden>The current list (only.txt): </span>');
      expect(page).toContain('<span id="sc-state-file-empty" hidden>Currently unrestricted: only.txt holds no issue numbers.</span>');
      expect(page).toContain('<span id="sc-state-env" hidden>Currently following the SANDCASTLE_ONLY environment variable: </span>');
      expect(page).toContain('<span id="sc-state-env-broken" hidden>The SANDCASTLE_ONLY environment variable holds names that cannot be parsed: fix it in your terminal first, or save a list here to take over.</span>');
      expect(page).toContain('<span id="sc-state-none" hidden>Currently unrestricted (no only.txt).</span>');
      expect(page).toContain('<span id="sc-narrow" hidden>This save narrows the scope from unrestricted to {N} issues.</span>');
      expect(page).toContain('<span id="sc-narrow-one" hidden>This save narrows the scope from unrestricted to 1 issue.</span>');
      expect(page).not.toContain("to 1 issues");
      expect(page).toContain('<span class="lease" id="scope-none">Tick at least one issue; to go unrestricted, delete only.txt.</span>');
      expect(page).toContain('<button id="sc-submit" type="button">Confirm write</button>');
      expect(page).toContain(">Save the list</button>");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("设置页通知目标只读展示（#1060 验收标准 1）：卡片只有一张表加一行空状态，没有 input / button，接口行画进表且全部 textContent；中英文案齐", () => {
    const page = consolePage();
    // 卡片骨架：标题、只读说明、表格、空状态；整张卡片没有编辑入口。 / Card skeleton: the heading, the
    // read-only note, the table and the empty state; the whole card carries no editing entry.
    // 结束标记从卡片起点往后找：运行环境页（#1113）在设置页之前也以「卡片 + 路由区块」收尾，
    // 全页第一个「</section>\n</section>」不再落在 notify-card 上。 / The end marker is searched from the
    // card's start: the infra page (#1113) now also closes with "card + route section" before the settings
    // page, so the page's first "</section>\n</section>" no longer lands on notify-card.
    const notifyStart = page.indexOf('<section class="card" id="notify-card"');
    const slice = page.slice(notifyStart, page.indexOf("</section>\n</section>", notifyStart));
    expect(slice).toContain("<h2>通知</h2>");
    expect(slice).toContain("推送目标只读展示");
    expect(slice).toContain('<table id="notify-table"></table>');
    expect(slice).toContain('<p class="lease" id="notify-empty" hidden>未配置推送目标。</p>');
    expect(slice).not.toContain("<input");
    expect(slice).not.toContain("<button");
    // 凭据口径（设计文档 §7）：变量名与「已设置 / 未设置」，没有 URL 值的展示位。 / The credential rule
    // (design doc §7): variable names and "set / unset" — no slot that could show a URL value.
    expect(page).toContain('<span id="nt-format" hidden>格式</span>');
    expect(page).toContain('<span id="nt-env" hidden>URL 变量</span>');
    expect(page).toContain('<span id="nt-level" hidden>最低级别</span>');
    expect(page).toContain('<span id="nt-state" hidden>是否已设置</span>');
    expect(page).toContain('<span id="nt-set" hidden>已设置</span>');
    expect(page).toContain('<span id="nt-unset" hidden>未设置</span>');
    expect(page).toContain('<span id="nt-secret-set" hidden>；签名密钥 {e}：已设置</span>');
    expect(page).toContain('<span id="nt-secret-unset" hidden>；签名密钥 {e}：未设置</span>');
    // 画表契约：copy 对象、进设置页后随 loadSettings 重画、每格 textContent，绝无 innerHTML；名字带 Targets
    // 不与浏览器推送授权的 renderNotify（#1049）相撞。 / The draw contract: the copy object, redrawn by
    // loadSettings when entering the route, every cell via textContent and never innerHTML; the name carries
    // Targets so it never collides with the browser-push renderNotify (#1049).
    expect(page).toContain("var NT = {");
    expect(page).toContain("format: label(\"nt-format\")");
    expect(page).toContain("function renderNotifyTargets()");
    const fn = page.slice(page.indexOf("function renderNotifyTargets"), page.indexOf("function loadSettings"));
    expect(fn).toContain('head(table, ["nt-format", "nt-env", "nt-level", "nt-state"])');
    expect(fn).not.toContain("innerHTML");
    expect(fn.split("textContent").length).toBeGreaterThanOrEqual(2);
    expect(page).toContain("renderNotifyTargets();");
    // 数据坏了整卡片换空状态（fail-closed），与 scope-card 同一口径。 / Broken data swaps the whole card for
    // the empty state (fail-closed), the same rule as scope-card.
    expect(page).toContain('document.getElementById("notify-card").hidden = false;');
    expect(page).toContain('document.getElementById("notify-card").hidden = true;');
    expect(page).toContain("settingsNotify = [];");
  });

  it("设置页通知目标英文文案（#1060）：nt-* span 是英文", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain("<h2>Notifications</h2>");
      expect(page).toContain('<span id="nt-format" hidden>Format</span>');
      expect(page).toContain('<span id="nt-env" hidden>URL variable</span>');
      expect(page).toContain('<span id="nt-level" hidden>Minimum level</span>');
      expect(page).toContain('<span id="nt-state" hidden>Set?</span>');
      expect(page).toContain('<span id="nt-set" hidden>set</span>');
      expect(page).toContain('<span id="nt-unset" hidden>unset</span>');
      expect(page).toContain('<span id="nt-secret-set" hidden>; signing secret {e}: set</span>');
      expect(page).toContain('<span id="nt-secret-unset" hidden>; signing secret {e}: unset</span>');
      expect(page).toContain("No push targets are configured.");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("决定弹窗打回意见：提交定格、busy 锁控件、空白不算正文、焦点进第一张卡、过期响应丢弃（#1008）", () => {
    const page = consolePage();
    // 意见 1：请求体在点下时刻定格。choice / text 先捕获，busy 置位在取 nonce 之前；nonce 回来后拼请求体只用
    // 捕获值、不再读界面——提交中改选 / 改字改变不了发出的正文。 / Note 1: the request body freezes at the
    // click. choice / text captured first, busy set before the nonce fetch; past the nonce the body only ever
    // uses the captured values and never re-reads the UI — re-picking or retyping mid-submit cannot change what
    // gets posted.
    const submit = page.slice(page.indexOf("function submitDecide()"), page.indexOf("function decideKeys"));
    const capChoice = submit.indexOf("var subChoice = decChoice;");
    const capText = submit.indexOf('var subText = subWriting ? document.getElementById("dc-text").value.trim() : "";');
    const capBusy = submit.indexOf("decBusy = true;");
    const nonce = submit.indexOf('fetch("/api/nonce")');
    expect(capChoice).toBeGreaterThan(-1);
    expect(capText).toBeGreaterThan(capChoice);
    expect(capBusy).toBeGreaterThan(capText);
    expect(capBusy).toBeLessThan(nonce);
    const afterNonce = submit.slice(nonce);
    expect(afterNonce).toContain('"text=" + encodeURIComponent(subText)');
    expect(afterNonce).toContain('"choice=" + encodeURIComponent(subChoice)');
    expect(afterNonce).not.toContain('getElementById("dc-text").value');
    // 议号、行键、序号一并定格：POST 行用 subIssue（往返回合里重开别的议题不会把 #5 的决定发到 #7），成功记
    // 待确认用 subRowKey，三条出路全按 seq 核对——迟到的失败不画进新弹窗、不清新一轮的 busy。 / Issue, row
    // key and sequence freeze along: the POST line uses subIssue (reopening another issue mid-round-trip cannot
    // post #5's decision at #7), success notes pending on subRowKey, and every exit checks seq — a late failure
    // never paints into the new dialog nor clears the next round's busy.
    expect(submit).toContain("var subRowKey = decRowKey;");
    expect(submit).toContain("var subIssue = decIssue;");
    expect(submit).toContain("var seq = decSeq;");
    expect(afterNonce).toContain('"/api/decide/" + encodeURIComponent(subIssue)');
    expect(afterNonce).not.toContain("encodeURIComponent(decIssue)");
    expect(submit.split("seq === decSeq").length).toBe(4);
    // busy 锁住全部控件（选项卡 + 文本框），selectDecide / updateDecideConsequence 在 busy 里退场——按钮不可能
    // 被重新点亮，键盘 A–I 也改不了选择。 / busy locks every control (cards + textbox) and selectDecide /
    // updateDecideConsequence bow out while busy — the button can never relight and A–I cannot re-pick either.
    expect(page).toContain("function setDecideBusy(on)");
    expect(page.slice(page.indexOf("function setDecideBusy(on)"), page.indexOf("function showDecideError")))
      .toContain('document.getElementById("dc-text").disabled = on;');
    const upd = page.slice(page.indexOf("function updateDecideConsequence()"), page.indexOf("function submitDecide()"));
    expect(upd.indexOf("if (decBusy) return;")).toBeGreaterThan(-1);
    const sel = page.slice(page.indexOf("function selectDecide(key)"), page.indexOf("// 后果预览"));
    expect(sel.indexOf("if (decBusy) return;")).toBeGreaterThan(-1);
    // 三条出路（成功 / 业务失败 / 网络错误）都清 busy：成功就地清，两条失败走 decideBack 收尾（评审意见 3/4：
    // 弹窗已关错误走 toast、开着才写错误行并把焦点放回「取消」）；openDecide 每次打开也复位——Esc 中途关掉再开
    // 不卡死。 / All three exits (success / business failure / network error) clear busy: success clears inline,
    // the two failures go through decideBack's wrap-up (review notes 3/4: a closed dialog sends the error to the
    // toast, and only when open the error line fills with focus back on "Cancel"); openDecide resets on every
    // open — an Esc closed mid-submit never wedges the next open.
    expect(submit.split("decBusy = false;").length).toBe(2);
    expect(submit.split("decideBack(").length).toBe(3);
    expect(page.slice(page.indexOf("function decideBack(msg)"), page.indexOf("function renderDecide(s)"))).toContain("decBusy = false;");
    const openFn = page.slice(page.indexOf("function openDecide("), page.indexOf("function setDecideBusy(on)"));
    expect(openFn).toContain("decBusy = false;");
    // 意见 4：过期响应整份丢弃——openDecide 里序号自增，三处回调（非 ok、json、网络错误）都核对序号。 / Note
    // 4: stale responses drop whole — openDecide bumps the sequence and all three callbacks (non-ok, json,
    // network error) check it.
    expect(openFn).toContain("decSeq++");
    expect(openFn.split("seq === decSeq").length).toBe(4);
    // 意见 2：renderDecide 收尾把焦点交给第一张选项卡；没有选项时 selectDecide("write") 已把焦点放进文本框。 /
    // Note 2: renderDecide hands focus to the first option card; with no options selectDecide("write") already
    // lands focus in the textbox.
    const render = page.slice(page.indexOf("function renderDecide(s)"), page.indexOf("function decideCard(o, key)"));
    expect(render).toContain("wrap.children[0].focus();");
    expect(page).toContain('if (decWriting) document.getElementById("dc-text").focus();');
    // 意见 3：自己写去掉首尾空白后没字就算没写——只填空格不再点亮提交。 / Note 3: write-my-own blank after
    // trimming counts as unwritten — whitespace alone no longer lights the submit.
    expect(upd).toContain('text === "" ? "" : DC.textFmt.split("{c}").join(text)');
    // 意见 5：选中卡深色主题下可辨——✓ 徽 + --focus 16% 淡底（样式在 page-style.ts）。 / Note 5: the selected
    // card reads in the dark theme — a ✓ badge over a --focus 16% tint (styles live in page-style.ts).
    const style = consoleStyle();
    expect(style).toContain('.dc-opt[aria-checked="true"]::before { content:"✓";');
    expect(style).toContain(".dc-opt[aria-checked=\"true\"] { border-color:var(--focus); background:color-mix(in srgb,var(--focus) 16%,var(--surface)); }");
    expect(style).not.toContain("var(--focus) 6%");
  });

  it("英文页面：收件箱文案用英文（#1007）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain("Needs your attention");
      expect(page).toContain(">Needs action<");
      expect(page).toContain(">Reminder<");
      expect(page).toContain(">Overdue<");
      expect(page).toContain(">Open issue<");
      expect(page).toContain(">Open PR<");
      expect(page).toContain(">Copy issue number<");
      expect(page).toContain(">Mark read<");
      expect(page).toContain(">Mark unread<");
      expect(page).toContain(">More actions<");
      expect(page).toContain("New item: ");
      expect(page).toContain(", waited");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("英文页面：决定弹窗文案用英文，决定评论模板仍跟 decisionCommentBody 的默认（#1008）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain('<span id="dc-title" hidden>Decide issue {n}</span>');
      expect(page).toContain('<span id="dc-open" hidden>Decide</span>');
      expect(page).toContain('<span id="dc-write" hidden>Write my own</span>');
      expect(page).toContain('<span id="dc-submitted" hidden>⟳ Submitted; waiting for the controller</span>');
      expect(page).toContain('<span id="dc-toast" hidden>#{n} is back in the queue (snapshot confirmed)</span>');
      expect(page).toContain("Will post “{c}” on #{n}");
      expect(page).toContain('aria-label="Options"');
      // 决定评论的模板跟 decisionCommentBody 的默认（messages() 默认 zh）走，不随页面语言——预览和实际发表的
      // 正文一字不差。 / The decision-comment templates follow decisionCommentBody's default (messages()
      // defaults to zh), never the page language — the preview and the body actually posted match exactly.
      expect(page).toContain('<span id="dc-decfmt" hidden>决定：{c}（经控制台）</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("浏览器通知：按钮、授权和弹通知的分支都在页面脚本里，通知只用纯文本（#1016）", () => {
    const page = consolePage();
    // 顶栏按钮默认 hidden，脚本只在浏览器支持 Notification 时把它显示出来。 / The top-bar button starts hidden;
    // the script only reveals it when the browser supports Notification.
    expect(page).toContain('<button class="btn-ghost" id="notify-btn" type="button" hidden>');
    // 文案走服务端下发的隐藏 span，中英都在页面里。 / Copy rides the server-supplied hidden spans, both languages
    // in the page.
    expect(page).toContain('<span id="n-btn" hidden>');
    expect(page).toContain('<span id="n-title" hidden>');
    expect(page).toContain("sandpipe：需要你处理");
    // 英文页面：通知标题和按钮文案也是英文（vitest 平时固定中文）。 / An English page: the notification title and
    // the button copy are English too (vitest pins Chinese otherwise).
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      expect(consolePage()).toContain("sandpipe: needs you");
      expect(consolePage()).toContain(">Enable notifications<");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
    // 不支持 Notification 时什么都不做。 / Without Notification support nothing happens.
    expect(page).toContain('typeof Notification !== "undefined"');
    // 授权只在按钮点击里调（浏览器要求用户手势），旧浏览器返回值不是 Promise（没有 .then）也兼容；授权结果
    // 回来后由 renderNotify 按新状态重画。 / Permission is only asked from the click (browsers require a user
    // gesture); an old browser whose return value isn't a Promise (no .then) is fine too. Once the answer
    // arrives, renderNotify redraws against the new state.
    expect(page).toContain('Notification.requestPermission(function () { renderNotify(); })');
    expect(page).toContain('typeof p.then === "function"');
    // 已授权才弹、没授权不弹。 / Only granted permission pops; an ungranted one never pops.
    expect(page).toContain('Notification.permission !== "granted"');
    // 第一帧只记 id 不弹（无原型对象），新 id 各弹一次，tag 同 id 去重。 / The first frame records ids without
    // popping (a prototype-less object); each new id pops once, tag doubling the id for dedup.
    expect(page).toContain("seen = Object.create(null)");
    expect(page).toContain("new Notification(");
    expect(page).toContain("body: a.text, tag: a.id");
    // 快照的 alerts 每帧都进 notifyAlerts。 / The snapshot's alerts reach notifyAlerts on every frame.
    expect(page).toContain("notifyAlerts(snap);");
    // 通知链路不碰 innerHTML：标题和正文只经 Notification 构造参数（浏览器当纯文本渲染）。 / The notification
    // path never touches innerHTML: title and body only go through the Notification constructor's arguments
    // (which the browser renders as plain text).
    const fn = page.slice(page.indexOf("function notifyAlerts"), page.indexOf("notifyBtn.onclick"));
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).not.toContain("innerHTML");
  });

  it("浏览器通知按授权状态显示：granted 双藏、denied 藏按钮换 muted 说明、default 只显按钮，加载与授权后各重画一次（#1049 验收标准 3）", () => {
    const page = consolePage();
    // 顶栏的说明位与文案 span：说明走现成的 .lease（muted），文案中英都由服务端下发。 / The top-bar note slot
    // and copy span: the note rides the existing .lease (muted), copy supplied per language by the server.
    expect(page).toContain('<span class="lease" id="notify-denied" hidden></span>');
    expect(page).toContain('<span id="n-denied" hidden>');
    expect(page).toContain("浏览器已拒绝通知，可在浏览器设置里开启");
    expect(page).toContain('denied: label("n-denied")');
    // 三态都收在 renderNotify 里：先判不支持（notifyOk）再读 permission，否则无 Notification 环境直接抛。
    // All three states live in renderNotify: notifyOk is checked before reading permission, or an environment
    // without Notification throws outright.
    const fn = page.slice(page.indexOf("function renderNotify()"), page.indexOf("// 见过的通知 id"));
    expect(fn.length).toBeGreaterThan(0);
    expect(fn.indexOf("if (!notifyOk) return;")).toBeGreaterThan(-1);
    expect(fn.indexOf("if (!notifyOk) return;")).toBeLessThan(fn.indexOf("Notification.permission"));
    expect(fn).toContain('if (p === "granted") {');
    expect(fn).toContain('} else if (p === "denied") {');
    expect(fn).toContain("notifyDenied.textContent = NOTIFY.denied;");
    // 被拒时全文同时放进 title（#1298：宽屏单行省略号截断后 hover 仍能看到全文），位置在 denied 分支里、
    // default 分支之前；另两个分支各清一次 title。 / When denied the full text also goes into title (#1298:
    // hover still shows it once the wide-screen ellipsis truncates), inside the denied branch before the
    // default one; the other two branches each clear it.
    expect(fn.indexOf('notifyDenied.setAttribute("title", NOTIFY.denied);')).toBeGreaterThan(fn.indexOf('} else if (p === "denied") {'));
    expect(fn.indexOf('notifyDenied.setAttribute("title", NOTIFY.denied);')).toBeLessThan(fn.indexOf("notifyBtn.textContent = NOTIFY.btn;"));
    expect(fn.split('notifyDenied.removeAttribute("title");').length).toBe(3);
    // granted：按钮和说明都藏（没有可开的了）；denied：按钮藏、说明显示；default：只显按钮。
    // granted: both the button and the note hide (nothing left to enable); denied: the button hides and the
    // note shows; default: the button alone.
    expect(fn.split("hidden = true").length).toBe(5);
    expect(fn.split("hidden = false").length).toBe(3);
    // 加载时画一次，授权的 promise 和旧式回调里各再画一次。 / Drawn once on load, then once more from both the
    // permission promise and the old-style callback.
    expect(page).toContain("\nrenderNotify();");
    expect(page).toContain("p.then(renderNotify);");
    expect(page).toContain("Notification.requestPermission(function () { renderNotify(); })");
    // 英文文案单独断言（vitest 平时固定中文）。 / The English copy gets its own assertion (vitest pins Chinese
    // otherwise).
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      expect(consolePage()).toContain("Notifications are blocked by the browser; enable them in the browser settings");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("主题在 head 里首次绘制前应用：内联脚本钉 data-theme，刷新不再闪浅色（#1025 验收标准 2）", () => {
    const page = consolePage();
    const head = page.slice(0, page.indexOf("</head>"));
    // 读 sandpipe-theme、只认 light / dark：auto（与读不到）不设属性、跟随系统，和主脚本的 THEME_KEY 一致。
    // Reads sandpipe-theme, honoring only light / dark: auto (and an unreadable value) sets no attribute and
    // follows the system, matching the main script's THEME_KEY.
    expect(head).toContain('localStorage.getItem("sandpipe-theme")');
    expect(head).toContain('document.documentElement.setAttribute("data-theme", v)');
    expect(head).toContain('v === "light" || v === "dark"');
    // 脚本要在 <style> 之前，首帧就用上主题。 / The script sits before <style>, so the theme holds from frame one.
    expect(head.indexOf("<script>")).toBeGreaterThan(-1);
    expect(head.indexOf("<script>")).toBeLessThan(head.indexOf("<style>"));
    // 末尾的 applyTheme() 保留：它还要等 body 有了才画 #theme-btn。 / The trailing applyTheme() stays: it still
    // waits for body to exist before drawing #theme-btn.
    expect(page).toContain("\napplyTheme();");
  });

  it("队列空状态与其他卡片一致：三处一行空状态都用 card-empty、不再写内联 padding（#1025 验收标准 1）", () => {
    const page = consolePage();
    // 「还没有队列快照」（queue-note）、「没有候选议题」（queue-empty）、「没有在跑的交付」（issue-run-none）。
    // “No queue snapshot yet” (queue-note), “No candidate tickets” (queue-empty), “No running deliveries”
    // (issue-run-none).
    expect(page).toContain('<p class="lease card-empty" id="queue-note" hidden>');
    expect(page).toContain('<p class="lease card-empty" id="queue-empty" hidden>');
    expect(page).toContain('<p class="lease card-empty" id="issue-run-none" hidden>');
    // 大号空状态（运行面板）不随这批改。 / The large empty state (the runs panel) stays out of this change.
    expect(page).toContain('<div class="empty" id="running-empty" hidden style="padding:16px">');
    // 三处都不再有内联 padding。 / None of the three carries an inline padding anymore.
    expect(page).not.toContain('id="queue-note" hidden style=');
    expect(page).not.toContain('id="queue-empty" hidden style=');
    expect(page).not.toContain('id="issue-run-none" hidden style=');
  });

  it("深浅两套的琥珀文字 --warn 按 §9 对底色 ≥ 4.5:1（#1025 验收标准 1）", () => {
    const css = consoleStyle();
    const grab = (block: string, name: string): string =>
      block.match(new RegExp(`--${name}:#([0-9A-Fa-f]{6})`))?.[1] ?? "";
    const dark = css.match(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";
    const light = css.match(/:root \{([^}]*)\}/)?.[1] ?? "";
    // WCAG 相对亮度与对比度（亮者作分子）。 / WCAG relative luminance and contrast (the lighter one on top).
    const linear = (v: number): number => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    const lum = (hex: string): number => {
      const c = [0, 2, 4].map((i) => linear(parseInt(hex.slice(i, i + 2), 16) / 255));
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
    };
    const ratio = (a: string, b: string): number => {
      const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (l1 + 0.05) / (l2 + 0.05);
    };
    // queue-note 的文字色是 --warn（#queue-note { color:var(--warn) }），当文字查：两套都 ≥ 4.5:1。
    // queue-note's text color is --warn (#queue-note { color:var(--warn) }), checked as text: both themes ≥ 4.5:1.
    for (const [name, block, bg, surface] of [
      ["深色", dark, grab(dark, "bg"), grab(dark, "surface")],
      ["浅色", light, grab(light, "bg"), grab(light, "surface")],
    ] as const) {
      const warn = grab(block, "warn");
      expect(warn, `缺 --warn / missing --warn (${name})`).toBeTruthy();
      expect(ratio(warn, bg), `${name} --warn #${warn} 对 / vs --bg #${bg}: ${ratio(warn, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      expect(ratio(warn, surface), `${name} --warn #${warn} 对 / vs --surface #${surface}: ${ratio(warn, surface).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("样式：深浅两套 token、跟随系统加手动覆盖、系统字体栈、reduced-motion 降级（#1005 验收标准 3）", () => {
    const css = consoleStyle();
    expect(css).toContain("--bg:#F8FAFC");
    expect(css).toContain("--bg:#0B1220");
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain(':root:not([data-theme="light"])');
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("-apple-system");
    // 页面内联了样式并带主题切换：跟随系统时不设 data-theme，选择记进 localStorage。 / The page inlines the
    // styles and carries the theme switch: auto removes data-theme, and the choice persists in localStorage.
    const page = consolePage();
    expect(page).toContain(consoleStyle());
    expect(page).toContain('removeAttribute("data-theme")');
    expect(page).toContain("localStorage.setItem(THEME_KEY, themeMode)");
    expect(page).toContain("主题：跟随系统");
    expect(page).toContain("主题：浅");
    expect(page).toContain("主题：深");
  });

  it("中文文案：导航、状态条和限额状态（#1005 验收标准 2，#1303 加看板，#1322 加工厂）", () => {
    const page = consolePage();
    for (const w of ["总览", "议题", "依赖图", "看板", "趋势", "工厂", "设置"]) expect(page).toContain(`>${w}</a>`);
    expect(page).toContain("运行中");
    expect(page).toContain("无限额");
    expect(page).toContain("限额中");
    expect(page).toContain("最早恢复");
    expect(page).toContain("刷新于");
    expect(page).toContain("秒前");
    expect(page).toContain(">实时</span>");
    expect(page).toContain(">重连中…</span>");
  });

  it("英文页面：导航、状态条和主题文案用英文（#1005）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      for (const w of ["Overview", "Issues", "Dependencies", "Board", "Trends", "Factory", "Settings"]) expect(page).toContain(`>${w}</a>`);
      expect(page).toContain("No limit");
      expect(page).toContain("Limited");
      expect(page).toContain("lifts at");
      expect(page).toContain("Refreshed");
      expect(page).toContain(">Live</span>");
      expect(page).toContain(">Reconnecting…</span>");
      expect(page).toContain("Theme: system");
      expect(page).toContain("Theme: light");
      expect(page).toContain("Theme: dark");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("交互外壳：⌘K 命令面板、? 帮助、g 跳页、j / k 行焦点，输入框和弹窗里单键不响应（#1006 验收标准 1）", () => {
    const page = consolePage();
    // 两个原生 <dialog> + showModal：Esc 由原生关闭并把焦点还给触发元素（§8）。 / Two native <dialog>s +
    // showModal: Esc closes natively and hands focus back to the trigger (§8).
    expect(page).toContain('<dialog id="cmdk" class="dlg">');
    expect(page).toContain('<dialog id="help-dlg" class="dlg">');
    expect(page).toContain("showModal()");
    expect(page).toContain('id="cmdk-btn"');
    // ⌘K / Ctrl+K（不带 Alt）打开命令面板。 / ⌘K / Ctrl+K (no Alt) opens the palette.
    expect(page).toContain('(e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K")');
    // ? 开帮助。 / ? opens help.
    expect(page).toContain('e.key === "?"');
    // 焦点在输入框 / 弹窗里时单键不响应（Esc 分支提前返回，顺带取消挂着的 g）。 / With the focus in an input or
    // a dialog single keys never respond (the Escape branch returns early and also cancels a pending g).
    expect(page).toContain('e.key === "Escape" || inTextTarget(tgt)');
    expect(page).toContain('tgt.closest("dialog")');
    expect(page).toContain('tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!(tg && tg.isContentEditable)');
    // g 等第二键；八个跳页映射（无原型对象，防 __proto__ 这类键）。 / g waits for its second key; the eight jump
    // entries (a prototype-less object, keeping __proto__-like keys out).
    expect(page).toContain("var pendingG = false;");
    // 带 Ctrl / ⌘ / Alt 的组合键（如 Ctrl+J 下载、Alt+G）不进单键分支，并取消挂着的 g。 / Combos with Ctrl /
    // ⌘ / Alt (e.g. Ctrl+J downloads, Alt+G) skip the single-key branch and cancel a pending g.
    expect(page).toContain("if (e.ctrlKey || e.metaKey || e.altKey) {\n    pendingG = false;\n    return;\n  }");
    for (const [k, r] of [["o", "overview"], ["i", "issues"], ["d", "deps"], ["b", "board"], ["t", "trends"], ["f", "factory"], ["e", "infra"], ["s", "settings"]] as const) {
      expect(page).toContain(`GOTO.${k} = "${r}"`);
    }
    // j / k 在当前可见路由的行间移动；行靠 tabindex=0 进来，Enter 执行主动作。 / j / k move across the visible
    // route's rows; rows join via tabindex=0 and Enter runs the primary action.
    expect(page).toContain("function moveFocus(dir)");
    expect(page).toContain("var visibleRoute =");
    expect(page).toContain('setAttribute("tabindex", "0")');
    // j / k 的行选择器排除 [role=radio]（#1095）：趋势页分段控件 roving 之后选中档也带 tabindex=0，
    // 不能被当成「行」。 / The j / k row selector excludes [role=radio] (#1095): after the trends segmented
    // control went roving, its selected segment also carries tabindex=0 and must not read as a "row".
    expect(page).toContain('querySelectorAll("[tabindex=\\"0\\"]:not([role=radio])")');
    // 行的 Enter 只在焦点就在行本身时执行主动作：行内按钮 / 链接冒上来的 Enter 留给它们自己。 / A row's Enter
    // runs the primary action only when the row itself has focus: an Enter bubbling up from a button or link inside
    // the row is left to that control.
    expect(page).toContain('if (e.target !== tr) return;');
    // 队列行的点击不接行内 <a> / <button> 冒上来的点击（否则点链接会多开一个标签页）。 / A queue row's click
    // ignores clicks bubbling up from an <a> / <button> inside it (else clicking a link opens an extra tab).
    expect(page).toContain('e.target.closest && e.target.closest("a,button")');
    // 快照每 2 秒重绘会换掉行：show() 开头记下焦点行的稳定键（data-row-key），重绘后在可见路由里按键相等
    // 找回同一行再 focus，比较用 getAttribute 不拼选择器。 / The 2-second snapshot redraw replaces the rows: show()
    // first notes the focused row's stable key (data-row-key), and after the redraw finds the same row in the
    // visible route by key equality and refocuses it — compared via getAttribute, never spliced into a selector.
    expect(page).toContain('tr.setAttribute("data-row-key", key)');
    expect(page).toContain("var focusKey = focusedRowKey();");
    expect(page).toContain("restoreRowFocus(focusKey);");
    expect(page).toContain('rows[i].getAttribute("data-row-key") === key');
    expect(page).toContain('"queue:" + r.issue');
    expect(page).toContain('"run:" + r.delivery');
    // 面板条目：页面 + 快照议题，模糊匹配先子串后子序列，不拿输入拼正则。 / Palette items: pages plus the
    // snapshot's issues, matched substring-first then subsequence — the input never becomes a regex.
    expect(page).toContain("function fuzzy(q, text)");
    expect(page).toContain("text.indexOf(q) >= 0");
    expect(page).toContain("text.charAt(j) === q.charAt(i)");
    expect(page).toContain("issueIndex(last)");
  });

  it("议题页：#/issues 四列表格与空状态，#/issue/<n> 详情，非纯数字议题号进空状态（#1006 验收标准 2）", () => {
    const page = consolePage();
    // 列表：议题号 / 标题 / 状态 / 所在位置 四列（label 服务端已求值）。 / The list: issue / title / state /
    // location, four columns (label already evaluated server-side).
    expect(page).toContain("<th>议题号</th><th>标题</th><th>状态</th><th>所在位置</th>");
    expect(page).toContain('id="issues-body"');
    expect(page).toContain('id="issues-empty"');
    // 一期占位的「还没接上」不再出现：列表是真数据了。 / Phase one's "not wired up yet" placeholder is gone:
    // the list is real data now.
    expect(page).not.toContain("还没接上");
    // 详情路由 + 空状态（畸形号 / 不在快照里 / 没快照共用）+ 三张卡片。 / The detail route + empty state
    // (malformed / not in the snapshot / no snapshot all share it) + the three cards.
    for (const id of ["route-issue", "issue-title", "issue-empty", "issue-detail", "issue-queue", "issue-todos", "issue-todo-none", "issue-runs", "issue-run-none"]) {
      expect(page).toContain(`id="${id}"`);
    }
    // 深链解析：非五路由的 hash 以 issue/ 开头进议题路由。 / Deep links: a hash outside the five routes that
    // starts with issue/ enters the issue route.
    expect(page).toContain('h.indexOf("issue/") === 0 ? h.slice(6) : null');
    // 议题号先验纯数字再拼链接 / hash。 / Issue numbers are checked to be pure digits before any link / hash.
    expect(page).toContain("/^[0-9]{1,9}$/.test");
    // 不在快照里的议题标题占位 —。 / An issue missing from the snapshot gets the — title placeholder.
    expect(page).toContain('title: "—"');
    // 显隐和高亮拆成两个变量（#1024 验收标准 1）：#/issue/<n> 只显示议题区块、列表不再跟着一起显示，
    // 导航「议题」照常高亮。 / Visibility and highlighting split into two variables (acceptance 1 on #1024):
    // #/issue/<n> shows only the issue section — the list no longer renders along with it — while the nav keeps
    // highlighting Issues.
    expect(page).toContain('document.getElementById("route-" + r).hidden = r !== key;');
    expect(page).toContain('var hl = seg !== null ? r === "issues" : r === key;');
    // 队列卡片空状态写 §6 的三件事：现状、为什么、可以做什么，不再只写「无」（#1024 验收标准 3）；为什么按
    // 队列状态分两种。 / The queue card's empty state names the three §6 things: the state, why, and what to do —
    // never a bare "none" (acceptance 3 on #1024); the why splits on the queue status.
    expect(page).toContain('id="q-empty-none"');
    expect(page).toContain('id="q-empty-notin"');
    expect(page).toContain('id="q-empty-act"');
    expect(page).toContain("还没有队列快照，或队列文件读不了");
    expect(page).toContain("这个议题不在当前队列里");
    expect(page).toContain("检查范围 .sandcastle/only.txt");
    expect(page).toContain('st === "fresh" || st === "stale" ? QUEUE_EMPTY.notIn : QUEUE_EMPTY.none');
    expect(page).not.toContain('qEl.textContent = label("l-none")');
  });

  // #1220：出错停下的卡住行——收件箱句子带归类短标签（没归类的用「出错停下」）、主按钮换「打开议题」；弹窗
  // 原因永不为空（问题 → 停评摘录 + GitHub 链接 → 固定兜底句），并亮出「卡在：<阶段>，已等 <时长>」。句子与
  // 两个纯函数抠出来真跑（常量桩，不碰 DOM），接线用源码锁。
  // / #1220: a stuck row stopped on error — the inbox sentence carries the short category ("stopped on error"
  // when unclassified) and the primary button swaps to "Open issue"; the dialog reason is never empty (the
  // question → the stop-comment excerpt plus a GitHub link → the fixed fallback) above a "Stuck at <stage>,
  // waited <duration>" line. The sentence and the two pure helpers are lifted out and run for real (constant
  // stubs, no DOM); the wiring rides source locks.
  describe("收件箱与决定弹窗的出错停下分类（#1220）", () => {
    const grabOf = (page: string, name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };

    it("隐藏文案与弹窗元素都在页面里（中文）", () => {
      const page = consolePage();
      expect(page).toContain('<span id="ib-st-cat-pre" hidden>（</span>');
      expect(page).toContain('<span id="ib-st-cat-post" hidden>）</span>');
      expect(page).toContain('<span id="ib-st-error" hidden>出错停下</span>');
      expect(page).toContain('<span id="dc-stage-fmt" hidden>卡在：{s}，已等 {d}</span>');
      expect(page).toContain('<span id="dc-waited-fmt" hidden>已等 {d}</span>');
      expect(page).not.toContain('dc-stage-unknown');
      expect(page).toContain('<span id="dc-reason-link" hidden>在 GitHub 查看完整评论</span>');
      expect(page).toContain('<span id="dc-reason-fallback" hidden>没取到卡住评论，请到议题上查看。</span>');
      expect(page).toContain('<p class="dc-stage" id="dc-stage" hidden></p>');
      expect(page).toContain('<p id="dc-reason-link-wrap" hidden><a id="dc-reason-a" target="_blank" rel="noopener"></a></p>');
      expect(page).toContain('stCatPre: label("ib-st-cat-pre")');
      expect(page).toContain('stCatPost: label("ib-st-cat-post")');
      expect(page).toContain('stError: label("ib-st-error")');
      expect(page).toContain('stageFmt: label("dc-stage-fmt")');
      expect(page).toContain('waitedFmt: label("dc-waited-fmt")');
      expect(page).toContain('reasonLink: label("dc-reason-link")');
      expect(page).toContain('reasonFallback: label("dc-reason-fallback")');
    });

    it("隐藏文案（英文）", () => {
      setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
      try {
        const page = consolePage();
        expect(page).toContain('<span id="ib-st-cat-pre" hidden> (</span>');
        expect(page).toContain('<span id="ib-st-cat-post" hidden>)</span>');
        expect(page).toContain('<span id="ib-st-error" hidden>stopped on error</span>');
        expect(page).toContain('<span id="dc-stage-fmt" hidden>Stuck at {s}, waited {d}</span>');
        expect(page).toContain('<span id="dc-waited-fmt" hidden>Waited {d}</span>');
        expect(page).toContain('<span id="dc-reason-link" hidden>View the full comment on GitHub</span>');
        expect(page).toContain('<span id="dc-reason-fallback" hidden>No stuck comment could be read; check the issue on GitHub.</span>');
      } finally {
        setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
      }
    });

    it("收件箱句子（中文）：出错停下带括注归类，没归类用「出错停下」；待决定的行照旧", () => {
      const page = consolePage();
      const sentence = new Function(
        "var LBL_UNKNOWN = '未知';\n" + LBL_STUB +
        "var TODO_LABEL = { stuck: '卡住等人' };\nvar IB = { stCatPre: '（', stCatPost: '）', stError: '出错停下' };\n" +
          grabOf(page, "stuckMode") + "\n" + grabOf(page, "inboxSentence") + "\nreturn inboxSentence;",
      )() as (it: Record<string, unknown>) => string;
      expect(sentence({ kind: "stuck", issue: "12", title: "修弹窗", stuck: { mode: "error", category: "沙箱出错" } })).toBe("卡住等人 #12（沙箱出错） 修弹窗");
      expect(sentence({ kind: "stuck", issue: "12", title: "修弹窗", stuck: { mode: "error" } })).toBe("卡住等人 #12（出错停下） 修弹窗");
      // 类别字段畸形（非字符串 / 空串）按没归处理。 / A malformed category (not a string, or empty) reads as
      // unclassified.
      expect(sentence({ kind: "stuck", issue: "12", title: "修弹窗", stuck: { mode: "error", category: "" } })).toBe("卡住等人 #12（出错停下） 修弹窗");
      expect(sentence({ kind: "stuck", issue: "12", title: "修弹窗", stuck: { mode: "error", category: 42 } })).toBe("卡住等人 #12（出错停下） 修弹窗");
      // 待决定与快照没带 stuck 字段的旧行照旧：不加括注。 / Decide rows and legacy rows without a stuck field
      // stay as they were: no parenthesized note.
      expect(sentence({ kind: "stuck", issue: "12", title: "修弹窗", stuck: { mode: "decide" } })).toBe("卡住等人 #12 修弹窗");
      expect(sentence({ kind: "stuck", issue: "12", title: "修弹窗" })).toBe("卡住等人 #12 修弹窗");
    });

    it("收件箱句子（英文）：括注各带空格", () => {
      const page = consolePage();
      const sentence = new Function(
        "var LBL_UNKNOWN = 'Unknown';\n" + LBL_STUB +
        "var TODO_LABEL = { stuck: 'Stuck' };\nvar IB = { stCatPre: ' (', stCatPost: ')', stError: 'stopped on error' };\n" +
          grabOf(page, "stuckMode") + "\n" + grabOf(page, "inboxSentence") + "\nreturn inboxSentence;",
      )() as (it: Record<string, unknown>) => string;
      expect(sentence({ kind: "stuck", issue: "12", title: "Demo", stuck: { mode: "error", category: "sandbox error" } })).toBe("Stuck #12 (sandbox error) Demo");
      expect(sentence({ kind: "stuck", issue: "12", title: "Demo", stuck: { mode: "error" } })).toBe("Stuck #12 (stopped on error) Demo");
      expect(sentence({ kind: "stuck", issue: "12", title: "Demo", stuck: { mode: "decide" } })).toBe("Stuck #12 Demo");
    });

    it("decideReason 三级兜底：问题 → 摘录 + safeUrl 过的链接 → 固定句，永不为空", () => {
      const page = consolePage();
      const reason = new Function(
        grabOf(page, "safeUrl") + "\n" + grabOf(page, "decideReason") + "\nreturn decideReason;",
      )() as (s: unknown, dc: { reasonFallback: string }) => { text: string; link: string | null };
      const dc = { reasonFallback: "没取到卡住评论，请到议题上查看。" };
      // 有问题（decide 模式）：原因原样，不带链接。 / A question (decide mode): the reason verbatim, no link.
      expect(reason({ reason: "接入方式选哪个。", options: [{ key: "A" }] }, dc)).toEqual({ text: "接入方式选哪个。", link: null });
      // 出错停下：摘录 + https 链接。 / Stopped on error: the excerpt plus the https link.
      expect(reason({ reason: "", excerpt: "沙箱出错：EOF", url: "https://github.com/o/r/issues/12" }, dc)).toEqual({ text: "沙箱出错：EOF", link: "https://github.com/o/r/issues/12" });
      // http 不过 safeUrl：摘录留下、链接不给。 / http fails safeUrl: the excerpt stays, the link goes.
      expect(reason({ reason: "", excerpt: "摘录", url: "http://evil.example/issues/12" }, dc)).toEqual({ text: "摘录", link: null });
      // 摘录也没有：固定兜底句（永不为空的最后一层）。 / No excerpt either: the fixed fallback (never-empty's
      // last tier).
      expect(reason({ reason: "", excerpt: "" }, dc)).toEqual({ text: dc.reasonFallback, link: null });
      // 快照畸形（不可信）一律走兜底。 / A malformed snapshot (untrusted) all takes the fallback.
      expect(reason(null, dc)).toEqual({ text: dc.reasonFallback, link: null });
      expect(reason(undefined, dc)).toEqual({ text: dc.reasonFallback, link: null });
      expect(reason({ reason: 42, excerpt: null, url: 7 }, dc)).toEqual({ text: dc.reasonFallback, link: null });
    });

    it("decideStage：有阶段走「卡在」模板，缺阶段只写「已等」，waitedMs 非有限数写「—」不出「已等 0 秒」（#1230），占位整串换", () => {
      const page = consolePage();
      const stage = new Function(
        grabOf(page, "waitedDur") + "\n" + grabOf(page, "decideStage") + "\nreturn decideStage;",
      )() as (it: unknown, dc: Record<string, string>, laneName: (s: string) => string, d: (ms: number) => string) => string;
      const dc = { stageFmt: "卡在：{s}，已等 {d}", waitedFmt: "已等 {d}" };
      const laneName = (s: string) => ({ gate: "门槛", implement: "实现" } as Record<string, string>)[s] || s;
      expect(stage({ stuck: { stage: "gate" }, waitedMs: 5000 }, dc, laneName, (ms) => ms + "ms")).toBe("卡在：门槛，已等 5000ms");
      // 没带阶段 / 空串：不写「卡在」，只写「已等」（#1224，不再写「卡在：未知」）。 / No stage, or empty: no
      // "stuck at", only "waited" (#1224, no more "stuck at unknown").
      expect(stage({ waitedMs: 1000 }, dc, laneName, (ms) => String(ms))).toBe("已等 1000");
      expect(stage({ stuck: { stage: "" }, waitedMs: 1000 }, dc, laneName, (ms) => String(ms))).toBe("已等 1000");
      // waitedMs 缺 / null / 非数 / NaN 都写「—」（#1230），不拼「已等 0」；行整个畸形也是已等 + 「—」。 / A
      // missing, null, non-numeric or NaN waitedMs reads the dash (#1230), never a spliced "waited 0"; a wholly
      // malformed row reads waited plus the dash.
      expect(stage({ stuck: { stage: "gate" } }, dc, laneName, (ms) => String(ms))).toBe("卡在：门槛，已等 —");
      expect(stage({ stuck: { stage: "gate" }, waitedMs: null }, dc, laneName, (ms) => String(ms))).toBe("卡在：门槛，已等 —");
      expect(stage({ stuck: { stage: "gate" }, waitedMs: "x" }, dc, laneName, (ms) => String(ms))).toBe("卡在：门槛，已等 —");
      expect(stage({ stuck: { stage: "gate" }, waitedMs: NaN }, dc, laneName, (ms) => String(ms))).toBe("卡在：门槛，已等 —");
      expect(stage({ stuck: { stage: "gate" }, waitedMs: Infinity }, dc, laneName, (ms) => String(ms))).toBe("卡在：门槛，已等 —");
      expect(stage(null, dc, laneName, (ms) => String(ms))).toBe("已等 —");
      // 占位整串换：值里的 $ 序列不进替换模式（split().join()）。 / Placeholders swap whole: $ sequences in the
      // values never read as replacement patterns (split().join()).
      expect(stage({ stuck: { stage: "$&x" }, waitedMs: 3 }, dc, laneName, (ms) => String(ms))).toBe("卡在：$&x，已等 3");
      expect(stage({ stuck: { stage: "gate" }, waitedMs: 3 }, { stageFmt: "Stuck at {s}, waited {d}", waitedFmt: "Waited {d}" }, laneName, (ms) => String(ms))).toBe("Stuck at 门槛, waited 3");
      expect(stage({ waitedMs: 5 }, { stageFmt: "Stuck at {s}, waited {d}", waitedFmt: "Waited {d}" }, laneName, (ms) => String(ms))).toBe("Waited 5");
    });

    it("tlLaneName：land 与未知 phase 都走映射（中英两套），原始键名不出现在输出里（验收 2）", () => {
      // 页面隐藏 span 的文本当 label 桩的取值来源，抽出 tlLabels + tlLaneName 真跑（TL 缓存在函数内自建）。
      // / The page's hidden span texts feed a label stub; tlLabels plus tlLaneName are lifted out and run for
      // real (the TL cache is built inside the function).
      const spans = (page: string): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const m of page.matchAll(/<span id="([^"]+)" hidden>([\s\S]*?)<\/span>/g)) out[m[1]!] = m[2]!;
        return out;
      };
      const laneNameOf = (page: string): ((lane: unknown) => string) =>
        new Function(
          "var spans = " + JSON.stringify(spans(page)) + ";\nvar label = function (id) { return spans[id]; };\nvar TL = null;\n" +
            grabOf(page, "tlLabels") + "\n" + grabOf(page, "tlLaneName") + "\nreturn function (lane) { return tlLaneName(tlLabels(), lane); };",
        )() as (lane: unknown) => string;
      const zh = laneNameOf(consolePage());
      expect(zh("land")).toBe("落地");
      expect(zh("implement")).toBe("实现");
      // #1299 起中文 prep 泳道叫「准备」，不再是原始键「prep」。 / Since #1299 the Chinese prep lane reads
      // "准备", no longer the raw key "prep".
      expect(zh("prep")).toBe("准备");
      // 未知键（含 Object.prototype 上的键）都归「其他阶段」，原始键名不出现在输出里。 / Unknown keys (including
      // Object.prototype's own) read "another stage"; the raw key never shows up in the output.
      expect(zh("sandbox")).toBe("其他阶段");
      expect(zh("constructor")).toBe("其他阶段");
      expect(zh("constructor")).not.toContain("constructor");
      expect(zh("")).toBe("其他阶段");
      expect(zh(undefined)).toBe("其他阶段");
      setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
      try {
        const en = laneNameOf(consolePage());
        expect(en("land")).toBe("Land");
        expect(en("prep")).toBe("Prep");
        expect(en("nope")).toBe("another stage");
        expect(en("constructor")).toBe("another stage");
        expect(en("constructor")).not.toContain("constructor");
      } finally {
        setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
      }
    });

    it("接线源码锁：主按钮与主动作只对待决定的行开弹窗；openDecide 填卡在行并复位链接；renderDecide 走三级兜底", () => {
      const page = consolePage();
      // 出错停下的 stuck 行主按钮是「打开议题」、主动作走 openTarget；只有待决定的行才开弹窗（#1220）。
      // / An error-stopped stuck row's primary button reads "Open issue" and its primary action opens the link;
      // only a decide-mode row opens the dialog (#1220).
      expect(page).toContain('var decide = it.kind === "stuck" && stuckMode(it) === "decide";');
      expect(page).toContain("primary.textContent = decide ? DC.open : (usePr ? IB.openPr : IB.open);");
      expect(page).toContain('if (decide) primaryFn = function () { openDecide(it, key); };');
      // openDecide 一打开就填「卡在」行（阶段经 tlLaneName、时长走 dur）并复位链接；原因清空留给 renderDecide。
      // / openDecide fills the "stuck at" line right at open (stage via tlLaneName, duration via dur) and resets
      // the link; the reason clears for renderDecide.
      const openPart = page.slice(page.indexOf("function openDecide("), page.indexOf("function setDecideBusy("));
      expect(openPart).toContain('document.getElementById("dc-reason").textContent = "";');
      expect(openPart).toContain('var stageEl = document.getElementById("dc-stage");');
      expect(openPart).toContain('stageEl.textContent = decideStage(it, DC, function (s) { return tlLaneName(tlLabels(), s); }, dur);');
      expect(openPart).toContain("stageEl.hidden = false;");
      expect(openPart).toContain('var linkEl = document.getElementById("dc-reason-link-wrap");');
      expect(openPart).toContain("linkEl.hidden = true;");
      expect(openPart).toContain('document.getElementById("dc-reason-a").removeAttribute("href");');
      // renderDecide：原因经 decideReason；摘录档才挂「在 GitHub 查看完整评论」链接（href 只收 decideReason
      // 筛过的 https）。 / renderDecide: the reason via decideReason; only the excerpt tier hangs the "View the
      // full comment on GitHub" link (the href only ever takes the https decideReason screened).
      expect(page).toContain("var res = decideReason(s, DC);");
      expect(page).toContain('document.getElementById("dc-reason").textContent = res.text;');
      expect(page).toContain('linkA.textContent = DC.reasonLink;');
      expect(page).toContain('linkA.setAttribute("href", res.link);');
    });
  });

  it("等审 PR 的一句话与队列卡（#1157）：收件箱 / 播报写 PR 号、议题号另注括号里，队列卡写 PR 号不出 only.txt 提示", () => {
    const page = consolePage();
    // inboxSentence 抠出来真跑（照 #1109 的常量桩写法，不碰 DOM）。 / inboxSentence lifted out and run for real
    // (constant stubs like #1109's, no DOM).
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const consts = ["var LBL_UNKNOWN = '未知';", LBL_STUB, "var TODO_LABEL = { stuck: '卡住等人', prOpen: '等审 PR' };", "var IB = { prIssue: '（议题 #{n}）', prNoId: '议题 #{n} 等审 PR' };"].join("\n");
    const sentence = new Function(`${consts}\n${grab("stuckMode")}\n${grab("hasPrId")}\n${grab("inboxSentence")}\nreturn inboxSentence;`)() as (it: Record<string, unknown>) => string;
    // prOpen 带 PR（labors #3044 / PR #3142 的形状，PR 号 ≠ 议题号）：总览写 PR 号，议题号在括号里另注（中文
    // 全角括号后不空格）。 / A prOpen item carrying its PR (the labors #3044 / PR #3142 shape, PR number ≠ issue
    // number): the overview names the PR number and notes the issue number in parentheses (no space after the
    // full-width zh paren).
    expect(sentence({ kind: "prOpen", issue: "3044", title: "放行弹窗的演示议题", pr: { id: "3142" } })).toBe("等审 PR #3142（议题 #3044）放行弹窗的演示议题");
    // 没有 it.pr（待办面板还没拉到数据）写「议题 #n 等审 PR 标题」（#1174）：议题号不再跟在「PR」后面。
    // / Without it.pr (the to-do panel hasn't pulled yet) it reads "Issue #n awaiting PR review title" (#1174):
    // the issue number no longer follows "PR".
    expect(sentence({ kind: "prOpen", issue: "3044", title: "放行弹窗的演示议题" })).toBe("议题 #3044 等审 PR 放行弹窗的演示议题");
    expect(sentence({ kind: "stuck", issue: "3044", title: "放行弹窗的演示议题", pr: undefined })).toBe("卡住等人 #3044 放行弹窗的演示议题");
    // 收件箱行与 aria-live 播报共用这一句，不再各拼一遍。 / The inbox row and the aria-live announcement share the
    // sentence, no longer each concatenating its own.
    expect(page).toContain("main.textContent = inboxSentence(it);");
    expect(page).toContain("announce.push(IB.livePre + inboxSentence(it)");
    // 队列卡 pr-open 分支源码锁：分支体只写 PR 号一句话（或 #1174 的无 PR 号整句兜底），不出现
    // QUEUE_EMPTY.act——only.txt 提示只属于没排上的议题，对等审的 PR 是误导（#1157 验收标准 1）。 / Source
    // lock on the queue card's pr-open branch: the body only writes the PR-number sentence (or #1174's
    // whole-sentence fallback without a PR number) and never QUEUE_EMPTY.act — the only.txt advice belongs to
    // tickets that never got scheduled and misleads on a PR under review (acceptance 1 on #1157).
    const branchStart = page.indexOf("if (prOpenIt && hasPrId(prOpenIt)) {");
    const branchEnd = page.indexOf("var st = snap.queue");
    expect(branchStart, "pr-open 分支").toBeGreaterThan(0);
    expect(branchEnd).toBeGreaterThan(branchStart);
    const prBranch = page.slice(branchStart, branchEnd);
    expect(prBranch).toContain("QUEUE_EMPTY.prOpenPre");
    expect(prBranch).toContain("QUEUE_EMPTY.prOpenPost");
    expect(prBranch).toContain("QUEUE_EMPTY.prNoId");
    expect(prBranch).not.toContain("QUEUE_EMPTY.act");
    // 行键 kind:issue:pr 不动：toast 从中间段还原议题号。 / The row key kind:issue:pr stays: the toast rebuilds the
    // issue number from the middle segment.
    expect(page).toContain('return it.kind + ":" + it.issue + ":" + (it.pr ? it.pr.id : "");');
  });

  it("等审 PR 英文文案（#1157）：依赖图五态、图例、队列卡与括号注记都是英文", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain('<span id="dp-st-review" hidden>PR awaiting review</span>');
      expect(page).toContain('<span id="q-pr-open-pre" hidden>PR </span>');
      expect(page).toContain('<span id="q-pr-open-post" hidden> is open, awaiting review</span>');
      expect(page).toContain('<span id="ib-pr-issue" hidden> (issue #{n}) </span>');
      // #1174 的两条英文兜底文案：无 PR 号的待办项 / 收件箱句、无 PR 号的队列卡整句。
      // / #1174's two English fallbacks: the to-do / inbox sentence without a PR number, and the queue card's
      // whole sentence without one.
      expect(page).toContain('<span id="ib-pr-noid" hidden>Issue #{n} awaiting PR review</span>');
      expect(page).toContain('<span id="q-pr-noid" hidden>PR is open, awaiting review (PR number not available yet)</span>');
      // 整句英文（#1157 验收标准 3）：PR 号在前、议题号括号注记、标题前空一格。 / The whole English sentence
      // (acceptance 3 on #1157): the PR number first, the issue number noted in parentheses, one space before the
      // title.
      const grab = (name: string) => {
        const s = page.indexOf("function " + name + "(");
        expect(s, name).toBeGreaterThan(0);
        return page.slice(s, page.indexOf("\n}", s) + 3);
      };
      const sentence = new Function("var LBL_UNKNOWN = 'Unknown';\n" + LBL_STUB + "var TODO_LABEL = { prOpen: 'PR awaiting review' };\nvar IB = { prIssue: ' (issue #{n}) ', prNoId: 'Issue #{n} awaiting PR review' };\n" + grab("hasPrId") + "\n" + grab("inboxSentence") + "\nreturn inboxSentence;")() as (it: Record<string, unknown>) => string;
      expect(sentence({ kind: "prOpen", issue: "3044", title: "Demo", pr: { id: "3142" } })).toBe("PR awaiting review #3142 (issue #3044) Demo");
      // 无 PR 号（#1174）：议题号不再跟在「PR」后面。 / Without a PR number (#1174): the issue number no longer
      // follows "PR".
      expect(sentence({ kind: "prOpen", issue: "3044", title: "Demo" })).toBe("Issue #3044 awaiting PR review Demo");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  // 待办卡的 prOpen 写法与收件箱一致（#1174）：有 PR 号写收件箱同一句、链到 PR；没有写「议题 #n 等审 PR」、
  // 链回议题——议题号不再跟在「PR」后面。「有没有 PR 号」三处共用 hasPrId（pr.id 非空字符串）。todoItem 抠
  // 出来配 DOM 桩真跑（不碰页面）。
  // / The to-do card's prOpen wording matches the inbox's (#1174): with a PR number the inbox's own sentence and
  // a link to the PR; without, "Issue #n awaiting PR review" and a link back to the issue — the issue number no
  // longer sits after "PR". One hasPrId (pr.id a non-empty string) shared by all three places. todoItem lifted
  // out and run against DOM stubs (the page untouched).
  it("待办卡的 prOpen 写法与收件箱一致、共用 hasPrId 判法（#1174）：有 PR 号链 PR、没有写「议题 #n 等审 PR」", () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    // 中文隐藏 span 与两处接线。 / The zh hidden spans and both wirings.
    expect(page).toContain('<span id="ib-pr-noid" hidden>议题 #{n} 等审 PR</span>');
    expect(page).toContain('<span id="q-pr-noid" hidden>已开 PR，等人审（暂时取不到 PR 号）</span>');
    expect(page).toContain('prNoId: label("ib-pr-noid")');
    expect(page).toContain('prNoId: label("q-pr-noid")');
    // 「有没有 PR 号」只有一个判法（kobe4cn 的决定）：pr.id 是非空字符串；空串、数字、缺 pr、null 都算没有。
    // / One judgment for "is there a PR number" (kobe4cn's decision): pr.id a non-empty string; the empty
    // string, a number, a missing pr and null all count as without.
    const hasPrId = new Function(grab("hasPrId") + "\nreturn hasPrId;")() as (it: unknown) => boolean;
    expect(hasPrId({ kind: "prOpen", pr: { id: "3142" } })).toBe(true);
    expect(hasPrId({ kind: "prOpen", pr: { id: "0" } })).toBe(true);
    expect(hasPrId({ kind: "prOpen", pr: { id: "" } })).toBe(false);
    expect(hasPrId({ kind: "prOpen", pr: { id: 3142 } })).toBe(false);
    expect(hasPrId({ kind: "prOpen", pr: null })).toBe(false);
    expect(hasPrId({ kind: "prOpen" })).toBe(false);
    expect(hasPrId(null)).toBe(false);
    // 队列卡查找只认 kind、不再要求 pr.id（#1174）：无 PR 号的 prOpen 也能被找到、走整句兜底。 / The queue
    // card's lookup reads kind only, no pr.id demanded (#1174): a prOpen without a PR number is found too and
    // takes the whole-sentence fallback.
    expect(page).toContain('if (pit && pit.kind === "prOpen") { prOpenIt = pit; break; }');
    // todoItem 抠出来真跑。 / todoItem lifted out and run for real.
    type El = { tag: string; textContent: string; href: string; kids: El[]; appendChild(c: El): void };
    const mkEl = (tag: string): El => ({
      tag, textContent: "", href: "", kids: [],
      appendChild(c: El): void { this.kids.push(c); },
    });
    const doc = {
      createElement: (tag: string): El => mkEl(tag),
      createTextNode: (t: string) => ({ text: t }),
    };
    const rowKeys: string[] = [];
    const mk = (labels: string, ib: string) =>
      new Function(
        "document", "isIssueNum", "focusRow", "window",
        labels + "\n" + ib + "\n" + LBL_STUB + grab("safeUrl") + "\n" + grab("hasPrId") + "\n" + grab("inboxSentence") + "\n" + grab("todoItem") + "\nreturn todoItem;"
      )(doc, (n: unknown) => typeof n === "string" && /^\d+$/.test(n), (_li: unknown, _fn: unknown, key: string) => { rowKeys.push(key); }, { open: () => {} }) as (it: Record<string, unknown>) => El;
    const todoItem = mk("var LBL_UNKNOWN = '未知';\nvar TODO_LABEL = { prOpen: '等审 PR', stuck: '卡住等人' };", "var IB = { prIssue: '（议题 #{n}）', prNoId: '议题 #{n} 等审 PR' };");
    const issueUrl = "https://github.com/kobe4cn/sandcastle/issues/3044";
    const prUrl = "https://github.com/kobe4cn/sandcastle/pull/3142";
    // 有 PR 号：类别不再单独一格，整句 = 收件箱句，链接是 safeUrl 过的 PR。 / With a PR: no separate kind cell,
    // the whole sentence equals the inbox's, the link the safeUrl-screened PR.
    const withPr = todoItem({ kind: "prOpen", issue: "3044", title: "放行弹窗的演示议题", url: issueUrl, pr: { id: "3142", url: prUrl } });
    expect(withPr.kids.length).toBe(1);
    expect(withPr.kids[0].tag).toBe("a");
    expect(withPr.kids[0].href).toBe(prUrl);
    expect(withPr.kids[0].textContent).toBe("等审 PR #3142（议题 #3044）放行弹窗的演示议题");
    expect(rowKeys).toEqual(["todo:prOpen:3044"]);
    // 没有 PR 号：写「议题 #n 等审 PR 标题」，链接退回议题。 / Without a PR number: "Issue #n awaiting PR review
    // title", the link falls back to the issue.
    rowKeys.length = 0;
    const noPr = todoItem({ kind: "prOpen", issue: "3044", title: "放行弹窗的演示议题", url: issueUrl });
    expect(noPr.kids.length).toBe(1);
    expect(noPr.kids[0].tag).toBe("a");
    expect(noPr.kids[0].href).toBe(issueUrl);
    expect(noPr.kids[0].textContent).toBe("议题 #3044 等审 PR 放行弹窗的演示议题");
    expect(rowKeys).toEqual(["todo:prOpen:3044"]);
    // 连议题 url 都取不到：整句退成纯文本 span。 / Even the issue url missing: the whole sentence degrades to a
    // plain-text span.
    const bare = todoItem({ kind: "prOpen", issue: "3044", title: "放行弹窗的演示议题" });
    expect(bare.kids[0].tag).toBe("span");
    expect(bare.kids[0].textContent).toBe("议题 #3044 等审 PR 放行弹窗的演示议题");
    // PR 号有但 url 不过 safeUrl（http）：链接退回议题，句子仍写 PR 号。 / A PR id whose url fails safeUrl
    // (http): the link falls back to the issue, the sentence still names the PR number.
    const httpPr = todoItem({ kind: "prOpen", issue: "3044", title: "T", url: issueUrl, pr: { id: "3142", url: "http://evil.example/pull/1" } });
    expect(httpPr.kids[0].href).toBe(issueUrl);
    expect(httpPr.kids[0].textContent).toBe("等审 PR #3142（议题 #3044）T");
    // 其余 kind 照旧：类别单独一格 + 「#议题号 标题」链到议题。 / The other kinds stay: the kind in its own cell
    // plus "#issue title" linking the issue.
    rowKeys.length = 0;
    const stuck = todoItem({ kind: "stuck", issue: "3044", title: "放行弹窗的演示议题", url: issueUrl });
    expect(stuck.kids.length).toBe(2);
    expect(stuck.kids[0].textContent).toBe("卡住等人 ");
    expect(stuck.kids[1].tag).toBe("a");
    expect(stuck.kids[1].textContent).toBe("#3044 放行弹窗的演示议题");
    expect(stuck.kids[1].href).toBe(issueUrl);
    expect(rowKeys).toEqual(["todo:stuck:3044"]);
    // 不可信标题（$& 替换模式、反斜杠、换行）原样进 textContent：占位整串 split/join，不当替换模式、不拼
    // HTML。 / An untrusted title ($& replacement patterns, backslashes, newlines) lands verbatim in
    // textContent: placeholders swap whole via split/join, never read as replacement patterns, never spliced
    // HTML.
    const nasty = "a$&b\\c\nd";
    const evil = todoItem({ kind: "prOpen", issue: "3044", title: nasty });
    expect(evil.kids[0].textContent).toBe("议题 #3044 等审 PR " + nasty);
    // 英文一组（#1174 验收标准 2）：同一 todoItem 配英文桩。 / An English group (acceptance 2 on #1174): the same
    // todoItem against English stubs.
    const enItem = mk("var LBL_UNKNOWN = 'Unknown';\nvar TODO_LABEL = { prOpen: 'PR awaiting review' };", "var IB = { prIssue: ' (issue #{n}) ', prNoId: 'Issue #{n} awaiting PR review' };");
    expect(enItem({ kind: "prOpen", issue: "3044", title: "Demo", url: issueUrl, pr: { id: "3142", url: prUrl } }).kids[0].textContent).toBe("PR awaiting review #3142 (issue #3044) Demo");
    expect(enItem({ kind: "prOpen", issue: "3044", title: "Demo", url: issueUrl }).kids[0].textContent).toBe("Issue #3044 awaiting PR review Demo");
  });

  // 议题页标题的三级回退（#1109）：待办 → 队列行（快照带标题）→ 依赖图同号议题 →「—」；跳过行的没开工的
  // 原因只在显示状态取自队列时记进行对象（待办 / 在跑已占了状态的行不显示）。把常量桩和 issueIndex 抠出来
  // 执行（不碰 DOM），畸形输入都走兜底。
  // / The issues page's three-level title fallback (#1109): to-do → queue row (the snapshot's title) → the deps
  // graph's same-numbered issue → "—"; a skipped row's why-it-didn't-start is recorded on the row object only when
  // the shown state comes from the queue (to-do / running rows that claimed the state show none). Lift the constant
  // stubs and issueIndex out of the page and run them (no DOM); malformed input all takes the fallbacks.
  it("议题页标题三级回退与跳过原因（#1109）：待办 → 队列行 → 依赖图 →「—」，原因只在状态取自队列的跳过行记", () => {
    const page = consolePage();
    const consts = [
      "var LBL_UNKNOWN = '未知';",
      LBL_STUB,
      "var TODO_STATE = { stuck: { icon: 'i-action', cls: 't-action' } };",
      "var TODO_LABEL = { stuck: '卡住等人' };",
      "var QUEUE_STATE = { running: { icon: 'i-running', cls: 't-running' }, scheduled: { icon: 'i-clock', cls: '' }, skipped: { icon: 'i-idle', cls: 't-idle' } };",
      "var QUEUE_LABEL = { scheduled: '本轮排上', running: '在跑', skipped: '跳过' };",
    ].join("\n");
    const start = page.indexOf("function issueIndex(");
    expect(start).toBeGreaterThan(0);
    const issueIndex = new Function(`${consts}\n${page.slice(start, page.indexOf("\n}\n", start) + 3)}\nreturn issueIndex;`)() as (
      snap: Record<string, unknown>,
    ) => { num: string; title: string; reason: string; state: { text: string } | null; run: boolean; todo: boolean; queue: boolean }[];
    const snap = {
      todo: { items: [{ issue: "50", kind: "stuck", title: "待办标题" }] },
      running: [{ issue: "258" }],
      queue: {
        status: "fresh",
        rows: [
          // 待办占了状态：跳过行的原因不记（待办行的说明有自己的口径）。 / The to-do claimed the state: the
          // skipped row's reason is not recorded (to-do rows word their own reason).
          { issue: "50", state: "skipped", title: "队列标题", reason: "在等 #49 关闭" },
          { issue: "258", state: "running", title: "在跑标题", reason: "" },
          // 在跑已占了状态：同号后一条跳过行不覆盖状态、也不记原因。 / Running claimed the state: a later
          // same-number skipped row neither overwrites the state nor records a reason.
          { issue: "258", state: "skipped", reason: "在等 #257 关闭" },
          { issue: "70", state: "skipped", title: "跳过标题", reason: "在等 #60 关闭" },
          { issue: "80", state: "skipped", reason: "没有空位" },
          { issue: "90", state: "scheduled", reason: "" },
        ],
      },
      deps: {
        issues: [
          { number: 90, title: "依赖图标题" },
          // 空串 / 非字符串标题 / 非数字议号：都不认。 / Empty / non-string titles and non-numeric numbers never count.
          { number: 80, title: "" },
          { number: 81, title: 42 },
          { number: "82", title: "依赖图标题" },
        ],
      },
    };
    const rows = issueIndex(snap);
    const byNum = (n: string) => rows.find((r) => r.num === n)!;
    // 待办标题压过队列行标题；状态与文案取待办一重。 / The to-do title beats the queue row's; the state and its
    // text come from the to-do leg.
    expect(byNum("50").title).toBe("待办标题");
    expect(byNum("50").state?.text).toBe("卡住等人");
    expect(byNum("50").reason).toBe("");
    // 在跑标题从队列行取；后一条跳过行不覆盖状态、不记原因。 / The running title comes from the queue row; the
    // later skipped row neither overwrites the state nor records a reason.
    expect(byNum("258").title).toBe("在跑标题");
    expect(byNum("258").state?.text).toBe("在跑");
    expect(byNum("258").reason).toBe("");
    expect(byNum("258").run).toBe(true);
    // 跳过行：状态、原因都来自队列（和总览队列面板同一份文案），标题取快照。 / A skipped row: the state and the
    // reason both come from the queue (the same copy as the overview queue panel), the title from the snapshot.
    expect(byNum("70").state?.text).toBe("跳过");
    expect(byNum("70").reason).toBe("在等 #60 关闭");
    expect(byNum("70").title).toBe("跳过标题");
    // 快照没带 title 的行：依赖图的空串标题也不补，仍显示「—」。 / A row without a snapshot title: the deps
    // graph's empty title doesn't fill it either, still "—".
    expect(byNum("80").title).toBe("—");
    expect(byNum("80").reason).toBe("没有空位");
    // 三级都拿不到的行由依赖图同号议题补上（scheduled 行没有原因）。 / A row missing all three levels takes the
    // same-numbered deps issue's title (a scheduled row carries no reason).
    expect(byNum("90").title).toBe("依赖图标题");
    expect(byNum("90").reason).toBe("");
    // deps 缺失或 issues 不是数组：不抛错，标题留在「—」。 / A missing deps or a non-array issues: no throw, the
    // title stays "—".
    const bare = issueIndex({ queue: { status: "fresh", rows: [{ issue: "80", state: "skipped", reason: "没有空位" }] } });
    expect(bare[0]?.title).toBe("—");
    expect(() => issueIndex({ queue: { status: "fresh", rows: [] }, deps: { issues: "不是数组" } })).not.toThrow();
  });

  // 议题详情页标题的第二级（#1158）：不在待办里的议题从 issueIndex 的结果取标题（队列行 / 依赖图；槽位卡的
  // 标题本来也取自它，running[] 不带标题），都取不到只写议题号。issueTitle 抠出来配常量桩真跑，
  // renderIssue 的兜底用源码锁。
  // / The issue detail page's second title leg (#1158): an issue missing from the to-dos takes its title from
  // issueIndex's result (queue row / deps graph; slot cards draw theirs from it too — running[] carries no
  // title), falling back to the bare number when none has it. issueTitle is lifted with constant stubs and
  // really run; renderIssue's fallback is source-locked.
  it("议题页标题从待办 → 队列行 / 依赖图依次取，都取不到只写议题号（#1158）", () => {
    const page = consolePage();
    const consts = [
      "var LBL_UNKNOWN = '未知';",
      LBL_STUB,
      "var TODO_STATE = { stuck: { icon: 'i-action', cls: 't-action' } };",
      "var TODO_LABEL = { stuck: '卡住等人' };",
      "var QUEUE_STATE = { running: { icon: 'i-running', cls: 't-running' }, scheduled: { icon: 'i-clock', cls: '' }, skipped: { icon: 'i-idle', cls: 't-idle' } };",
      "var QUEUE_LABEL = { scheduled: '本轮排上', running: '在跑', skipped: '跳过' };",
    ].join("\n");
    const grab = (name: string) => {
      const s = page.indexOf(`function ${name}(`);
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}\n", s) + 3);
    };
    const api = new Function(`${consts}\n${grab("issueIndex")}\n${grab("issueTitle")}\nreturn { issueTitle };`)() as {
      issueTitle(snap: Record<string, unknown> | null, num: string): string | null;
    };
    // 不在待办、在队列快照里带标题的议题返回该标题（labors 实测 #3082 的形状：详情页原来只写「#3082」）。
    // / An issue outside the to-dos but in the queue snapshot with a title returns that title (the #3082
    // shape seen in labors: the detail page used to show only "#3082").
    expect(api.issueTitle({ queue: { status: "fresh", rows: [{ issue: "3082", state: "scheduled", title: "队列里的标题" }] } }, "3082")).toBe("队列里的标题");
    // 只在跑的议题走依赖图补标题（槽位卡的标题本来也取自 issueIndex）。 / A running-only issue takes the
    // deps leg (slot cards draw their title from issueIndex already).
    expect(api.issueTitle({ running: [{ issue: "3088" }], deps: { issues: [{ number: 3088, title: "依赖图标题" }] } }, "3088")).toBe("依赖图标题");
    // 待办标题（第一级）优先。 / The to-do title (first leg) wins.
    expect(api.issueTitle({ todo: { items: [{ issue: "50", kind: "stuck", title: "待办标题" }] } }, "50")).toBe("待办标题");
    // 三级都取不到返回 null（调用方只写议题号）；不在 fresh / stale 快照里的队列行不认；没有快照返回 null。
    // / With all three legs missing it returns null (the caller writes the bare number); queue rows outside
    // a fresh / stale snapshot don't count; no snapshot returns null.
    expect(api.issueTitle({ queue: { status: "fresh", rows: [{ issue: "80", state: "skipped" }] } }, "80")).toBeNull();
    expect(api.issueTitle({ queue: { status: "garbled", rows: [{ issue: "80", state: "scheduled", title: "畸形快照的标题" }] } }, "80")).toBeNull();
    expect(api.issueTitle(null, "80")).toBeNull();
    // renderIssue 的两级接线与裸议题号兜底源码锁（待办标题优先，否则走 issueTitle，都取不到保持 #num）。
    // / Source locks on renderIssue's two legs and the bare-number fallback (the to-do title first, else
    // issueTitle, else "#num" stays).
    expect(page).toContain('if (todos.length > 0 && todos[0].title) title.textContent = "#" + num + " " + todos[0].title;');
    expect(page).toContain("var t = issueTitle(snap, num);");
  });

  // 议题页渲染（#1109）：跳过行的没开工的原因拼在所在位置后（同一格，不新开列——四列表头不动），textContent
  // 渲染。抠 renderIssues 出来配桩真跑。
  // / The issues page's rendering (#1109): a skipped row's why-it-didn't-start joins after the location (same
  // cell, no new column — the four headers stay put), rendered via textContent. renderIssues is lifted out with
  // stubs and really run.
  it("议题页跳过行的原因拼在位置后同一格，四列不变（#1109）", () => {
    const page = consolePage();
    const lift = (name: string) => {
      const at = page.indexOf(`function ${name}(`);
      expect(at).toBeGreaterThan(0);
      return page.slice(at, page.indexOf("\n}\n", at) + 3);
    };
    type Kid = { className?: string; textContent?: string };
    class FakeEl {
      kids: (FakeEl | Kid)[] = [];
      textContent = "";
      className = "";
      appendChild(c: Kid): void { this.kids.push(c); }
    }
    const body = new FakeEl();
    const els: Record<string, FakeEl> = { "issues-body": body, issues: new FakeEl(), "issues-empty": new FakeEl() };
    const doc = {
      getElementById: (id: string): FakeEl => {
        if (!els[id]) els[id] = new FakeEl();
        return els[id];
      },
      createElement: (): FakeEl => new FakeEl(),
      createTextNode: (t: string): Kid => ({ textContent: t }),
    };
    const renderIssues = new Function(
      "document", "issueIndex", "icon", "LOC", "focusRow",
      lift("isIssueNum") + "\n" + lift("renderIssues") + "\nreturn renderIssues;",
    )(
      doc,
      (snap: Record<string, unknown>) => [
        { num: "70", title: "跳过标题", state: { icon: "i-idle", cls: "t-idle", text: "跳过" }, run: false, todo: false, queue: true, reason: "在等 #60 关闭" },
        { num: "90", title: "依赖图标题", state: { icon: "i-clock", cls: "", text: "本轮排上" }, run: false, todo: false, queue: true, reason: "" },
        { num: "258", title: "在跑标题", state: { icon: "i-running", cls: "t-running", text: "在跑" }, run: true, todo: false, queue: true, reason: "" },
      ],
      (n: string): Kid => ({ className: "i", textContent: n }),
      { run: "在跑", todo: "待办", queue: "队列" },
      (): void => {},
    ) as (snap: Record<string, unknown>) => void;
    renderIssues({});
    expect(body.kids).toHaveLength(3);
    // 每行四格：议题号、标题、状态、位置——原因拼在第四格的文本里，不加列。 / Four cells per row: issue, title,
    // state, location — the reason joins the fourth cell's text, no added column.
    const locCell = (i: number): FakeEl => (body.kids[i] as FakeEl).kids[3] as FakeEl;
    // 70：跳过行——位置「队列」后拼「 · 在等 #60 关闭」。 / 70: a skipped row — the location "队列" gains
    // " · 在等 #60 关闭".
    expect(locCell(0).textContent).toBe("队列 · 在等 #60 关闭");
    // 90：原因空串不加（位置只有「队列」）；258：在跑行没有原因（issueIndex 对占过状态的行不记），位置只有
    // 「在跑 · 队列」。 / 90: no reason when empty (location only "队列"); 258: the running row carries no reason
    // (issueIndex never records one for rows whose state was claimed), location only "在跑 · 队列".
    expect(locCell(1).textContent).toBe("队列");
    expect(locCell(2).textContent).toBe("在跑 · 队列");
  });

  it("议题时间线：泳道卡片、隐藏文案 span、取数与手绘 SVG 的脚本模式都在页面里（#1030 验收标准 3）", () => {
    const page = consolePage();
    // 卡片与数据表：SVG 容器、展开数据表 <details>、表体。 / The card and the data table: the SVG host, the
    // "expand data table" <details>, and the table body.
    for (const id of ["issue-tl-card", "tl-svg", "tl-details", "tl-tbody"]) {
      expect(page).toContain(`id="${id}"`);
    }
    expect(page).toContain("展开数据表");
    // 动态文案走服务端隐藏 span（§6）：泳道名、段状态、重试、合计与表头。 / Dynamic copy goes through the
    // server's hidden spans (§6): lane names, segment states, retries, totals, and the table headers.
    for (const id of ["tl-aria", "tl-none", "tl-resumed", "tl-times", "tl-approx", "tl-at",
      "tl-lane-prep", "tl-lane-implement", "tl-lane-review", "tl-lane-gate", "tl-lane-pr", "tl-lane-accept", "tl-lane-merge",
      "tl-lane-verify", "tl-lane-revise", "tl-lane-fix", "tl-lane-rebase", "tl-lane-re-review", "tl-lane-land", "tl-lane-other",
      "tl-seg-done", "tl-seg-running", "tl-seg-failed", "tl-seg-interrupted", "tl-seg-unknown", "tl-seg-awaiting",
      "tl-kind-implement", "tl-kind-verify", "tl-kind-revise", "tl-kind-fix",
      "h-tl-lane", "h-tl-att", "h-tl-span", "h-tl-dur"]) {
      expect(page).toContain(`id="${id}"`);
    }
    // 进路由取一次：fetchTimeline 在 route() 里跟 renderIssue 一起调。 / Fetch once on entering the route:
    // route() calls fetchTimeline alongside renderIssue.
    expect(page).toContain('fetch("/api/timeline/" + num)');
    expect(page).toContain("tlCache = Object.create(null)");
    // 缓存按议题号、离开路由后的响应不画（routedIssue 守卫）；不在快照里的议题要真有段（有运行记录）才显示。
    // / Cached by issue number; a response arriving after leaving the route doesn't draw (the routedIssue guard);
    // an issue missing from the snapshot shows only with a real segment (run records exist).
    expect(page).toContain("var tlData = tlCache[num];");
    expect(page).toContain("(found || tlHasSeg(tlData))");
    expect(page).toContain("routedIssue !== num");
    // 议题不在快照里但有运行记录也显示时间线：空状态把时间线缓存也算进「有事可看」。 / The timeline shows even
    // when the issue isn't in the snapshot but run records exist: the empty state counts a cached timeline as
    // something to look at.
    expect(page).toContain("empty.hidden = found || hasTl;");
    expect(page).toContain("tlCard.hidden = !hasTl;");
    // SVG 手绘：role="img"、整图 aria-label、createElementNS 画矩形、色块最小宽 48。 / Hand-drawn SVG: role="img",
    // a whole-figure aria-label, rects via createElementNS, the 48px minimum block width.
    expect(page).toContain('svg.setAttribute("role", "img")');
    expect(page).toContain('createElementNS(SVGNS, "rect")');
    expect(page).toContain("Math.max(48,");
    // 失败斜纹 pattern 与泳道分隔线；title / aria-label 都写在段上。 / The failure-hatch pattern and the lane
    // separators; title and aria-label both sit on the segment.
    expect(page).toContain('pat.setAttribute("id", "tl-hatch")');
    expect(page).toContain('r.appendChild(title)');
    expect(page).toContain('r.setAttribute("aria-label", line)');
    // 样式（内联 <style>）：失败红斜纹走 token、旧重试更淡、✕ 用 --action。 / Styles (the inline <style>): the
    // failure hatch goes through tokens, older retries fade, and the ✕ uses --action.
    expect(page).toContain(".seg.fail { fill:url(#tl-hatch)");
    expect(page).toContain(".tl-att-old");
    expect(page).toContain(".tl-x { fill:var(--action)");
    // #1046 验收标准 2：SVG 按容器实际宽出图（不再有固定 760 的 viewBox），ResizeObserver 跟着卡片显示与
    // 窗口变化重画；点段（无时长的开 PR 等）画成菱形（rotate(45) 的细块），不再占 48px 实心块。
    // / #1046 acceptance 2: the SVG draws at the container's real width (no fixed 760 viewBox), a
    // ResizeObserver redraws as the card shows or the window changes; point events (duration-less, like
    // open-PR) draw as diamonds (rotate(45) thin marks), no longer 48px solid blocks.
    expect(page).not.toContain('"0 0 760 ');
    expect(page).toContain("clientWidth");
    expect(page).toContain("ResizeObserver");
    expect(page).toContain('rotate(45');
    expect(page).toContain("seg-point");
    // #1046 验收标准 3：刻度只取整步长（顶层 TICK_STEPS，#1297 起档位与标签提成 tlTicks / tlTickLabel），
    // 时刻手拼 24 小时、不问浏览器 locale，单位「天」走隐藏 span；数据表把点段的起止收成一个时刻
    // （s.point 分叉）。字号只许 12/13/14/16/20（10/11px 清掉）。
    // / #1046 acceptance 3: ticks take whole steps only (top-level TICK_STEPS; since #1297 the tiers and
    // labels live in tlTicks / tlTickLabel), times are hand-built 24h and never ask the browser's locale, the
    // "day" unit goes through a hidden span; the data table folds a point's start and end into one moment
    // (the s.point branch). Font sizes stay 12/13/14/16/20 (no 10/11px).
    expect(page).toContain("var TICK_STEPS = [60000, 300000, 600000, 900000, 1800000, 3600000, 7200000, 10800000, 21600000, 43200000, 86400000];");
    expect(page).toContain("function tlTicks(minMs, maxMs, spanW, trackX) {");
    expect(page).not.toContain("toLocaleTimeString");
    expect(page).toContain('<span id="u-d" hidden>天</span>');
    expect(page).toContain("s.point ?");
    // 空泳道右列只写一个「—」：次数行只在有段时画（#1046 验收标准 3）。
    expect(page).toContain("if (rows.length > 0) {\n      cnt.textContent = pickCount(L.timesOne, L.times, count)");
    expect(page).not.toContain(": \"—\";\n    g.appendChild(tot);\n    g.appendChild(cnt);");
    // tickLabel 提成顶层 tlTickLabel（#1297），跨天仍带余下的小时（36 小时 →「1 天 12 小时」，不与 24 小时
    // 的「1 天」重复）。 / tickLabel is now the top-level tlTickLabel (#1297), still keeping the remaining
    // hours past a day (36 h → "1 d 12 h", never a duplicate of 24 h's "1 d").
    expect(page).toContain("function tlTickLabel(ms) {");
    expect(page).toContain('if (h > 0) return d + " " + UNITS.d + " " + h + " " + UNITS.h;');
    expect(page).not.toContain("font-size:10px");
    expect(page).not.toContain("font-size:11px");
  });

  it("时间线贴右边界：映射右端留一个最小块宽（最后一段保有 48px、不收窄），点段 #N 左翻留 10px（#1046 评审）", () => {
    const page = consolePage();
    // 评审 2：时间轴（刻度与段的起止）映射到 [TRACK_X, trackEnd - 48]，轨道右端留出最小块宽——贴着右边界
    // 的最新段也保有 48px；旧的收窄钳制（trackEnd - fx，实测最后一块只剩 14px）删掉。页面脚本没有 DOM 可
    // 跑，断言钉住机制：轴右端 = SPAN_W = TRACK_W - 48、钳制不存在；于是最后一段 fx ≤ trackEnd - 48、
    // fw ≥ 48，宽度 ≥ 48 由映射保证。 / Review 2: the time axis (ticks and segment starts) maps onto
    // [TRACK_X, trackEnd - 48], keeping one min block width at the track's right end — the newest segment
    // hugging the boundary keeps its 48px; the old narrowing clamp (trackEnd - fx, the last block measured
    // 14px in practice) is gone. The page script has no DOM to run, so the assertions pin the mechanism: the
    // axis ends at SPAN_W = TRACK_W - 48 with no clamp; the last segment then has fx ≤ trackEnd - 48 and
    // fw ≥ 48, its width ≥ 48 guaranteed by the mapping.
    expect(page).toContain("var SPAN_W = TRACK_W - 48;");
    expect(page).toContain("* SPAN_W");
    expect(page).not.toContain("Math.max(1, trackEnd - fx)");
    // 评审 3：点段的 #N 左翻留 10px——菱形半对角线约 7.07px，原来的 fx - 6 会压上约 1px。 / Review 3: a
    // point's flipped #N leaves 10px — the diamond's half-diagonal is ~7.07px and the old fx - 6 overlapped
    // it by about 1px.
    // #1178 起标签位置挪进 tlLabelPos，左翻仍留 10px。 / From #1178 placement lives in tlLabelPos, the flip
    // still leaves 10px.
    expect(page).toContain('{ x: fx - 10, anchor: "end" }');
    expect(page).not.toContain("fx - 6");
  });

  it("议题时间线中断段：interrupted 透传与「已中断」文案，样式沿用 failed（#1149 验收标准 1）", () => {
    const page = consolePage();
    // 隐藏文案 span 在页面里；vitest 固定中文：中文「已中断」（英文另测）。 / The hidden span sits in the
    // page; vitest pins Chinese: "已中断" (English tested separately).
    expect(page).toContain('id="tl-seg-interrupted"');
    expect(page).toContain("已中断");
    // tlSegs 透传 interrupted（响应按不可信校验，只有 === true 才算数）。 / tlSegs passes interrupted through
    // (the response is validated as untrusted; only === true counts).
    expect(page).toContain("interrupted: s.interrupted === true");
    // drawSeg 的 title / aria 行在中断段用「已中断」；status 查表走 lblOf（#1230：认不出的原始键不再原样出现在
    // 页面），斜纹 / ✕ 走 failed 的 status，样式类不改。 / drawSeg's title / aria line reads "Interrupted" on an
    // interrupted segment; the status lookup goes through lblOf (#1230: an unrecognized raw key no longer lands
    // on the page verbatim), the hatch / ✕ follow failed's status, no style-class change.
    expect(page).toContain('s.interrupted === true ? L.status.interrupted : lblOf(L.status, s.status)');
    expect(page).toContain('"tl-seg-interrupted"');
    expect(page).toContain(".seg.fail { fill:url(#tl-hatch)");
  });

  it("议题时间线中断段英文文案（#1149）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      expect(consolePage()).toContain('id="tl-seg-interrupted"');
      expect(consolePage()).toContain("Interrupted");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("议题时间线段名：实现 / 验收 / 修改 / 修复按 run 前缀带序号，kind / seq 校验透传（#1150 验收标准 3、#1211 验收标准 3）", () => {
    const page = consolePage();
    // 隐藏文案 span 在页面里；vitest 固定中文：「实现 #{n}」等（英文另测）。修复段（#1211）模板
    // 「修复 #{n}」——修复段以前没有编号、退回「泳道名 #N」显示成「实现 #15」，误读成第 15 次实现。
    // / The hidden spans sit in the page; vitest pins Chinese: "实现 #{n}" and friends (English tested
    // separately). The fix segment's template (#1211) is 「修复 #{n}」 — fix segments used to have no ordinal,
    // fell back to "lane name #N" and read as 实现 #15, misread as the 15th implement run.
    expect(page).toContain('id="tl-kind-implement"');
    expect(page).toContain('id="tl-kind-verify"');
    expect(page).toContain('id="tl-kind-revise"');
    expect(page).toContain('id="tl-kind-fix"');
    expect(page).toContain('id="tl-kind-implement" hidden>实现 #{n}</span>');
    expect(page).toContain('id="tl-kind-verify" hidden>验收 #{n}</span>');
    expect(page).toContain('id="tl-kind-revise" hidden>修改 #{n}</span>');
    expect(page).toContain('id="tl-kind-fix" hidden>修复 #{n}</span>');
    // tlLabels 读进 L.kind。 / tlLabels reads them into L.kind.
    expect(page).toContain('kind: { implement: label("tl-kind-implement"), verify: label("tl-kind-verify"), revise: label("tl-kind-revise"), fix: label("tl-kind-fix") }');
    // tlSegs 按白名单透传 kind、只收正整数 seq（响应按不可信校验，其余值折叠成 null、退回「泳道名 #N」）。
    // / tlSegs passes kind through a whitelist and only accepts positive-integer seq (the response is
    // validated as untrusted; anything else folds to null and falls back to "lane name #N").
    expect(page).toContain('s.kind === "implement" || s.kind === "verify" || s.kind === "revise" || s.kind === "fix"');
    expect(page).toContain("sq !== null && sq > 0 && sq % 1 === 0 ? sq : null");
    // segName：两种都合法才查表，否则「泳道名 #N」；数据表第 2 列、drawSeg 的 title/aria、日志标题都走它。
    // / segName: only both-valid fields reach the lookup, otherwise "lane name #N"; the table's second
    // column, drawSeg's title/aria and the log title all go through it.
    expect(page).toContain("function segName(L, s)");
    expect(page).toContain("var att2 = segName(L, s)");
    expect(page).toContain('var line = segName(L, s) + " · "');
    expect(page).toContain('segName(L, seg) + " · " + L.logCap');
  });

  it("议题时间线段名英文文案（#1150、#1211）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain('id="tl-kind-implement" hidden>Implement #{n}</span>');
      expect(page).toContain('id="tl-kind-verify" hidden>Verify #{n}</span>');
      expect(page).toContain('id="tl-kind-revise" hidden>Revise #{n}</span>');
      // 英文照议题原文小写 "fix #{n}"（代拍板评论：不与 Implement 的首字母大写统一，要改回一句话的事）。
      // / English keeps the issue's lowercase "fix #{n}" (the decided comment: not unified with Implement's
      // capital; one reply changes it).
      expect(page).toContain('id="tl-kind-fix" hidden>fix #{n}</span>');
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("时间线右列合计读服务端透传的并集总时长，页面不再按段相加（#1211 验收标准 2）", () => {
    const page = consolePage();
    // 合计改读服务端算好的区间并集（tlSegs 每段透传 ln.totalMs，右列取本泳道第一段的即可）——封顶与并集
    // 都在服务端算，页面只画不判（ADR 0020）；客户端按段相加的 s0Span 删掉：它会把互相重叠的子步骤重复
    // 计时，合计超过整条时间线的跨度（labors #3044）。 / The total reads the server-computed interval union
    // (tlSegs passes ln.totalMs on every segment, the right column takes the lane's first) — capping and the
    // union are computed server-side, the page only draws and never judges (ADR 0020); the client's
    // per-segment s0Span is deleted: it double-billed overlapping sub-steps, so a lane's total outgrew the
    // whole timeline's span (labors #3044).
    expect(page).toContain("total: tlNum(ln.totalMs)");
    expect(page).toContain("var total = rows.length > 0 ? rows[0].total : null;");
    expect(page).toContain('tot.textContent = total === null || total <= 0 ? "—" : dur(total);');
    expect(page).not.toContain("s0Span");
  });

  it("议题时间线段名统一、恢复段拼后缀、块外标签与表时刻带秒（#1178）", () => {
    const page = consolePage();
    // 「第 {n} 次」退场（#1178 验收标准 2）：tl-att span 删掉，页面与脚本都不再引用。 / "attempt {n}" is
    // gone (acceptance 2 on #1178): the tl-att span is deleted, nothing on the page or in the script cites it.
    expect(page).not.toContain('id="tl-att"');
    expect(page).not.toContain("第 {n} 次");
    expect(page).not.toContain("L.att");
    // 恢复后缀的中文隐藏 span；表头「第几次」改「段」。 / The Chinese hidden span for the resumed suffix; the
    // table header renames "attempt index" to "segment".
    expect(page).toContain('id="tl-resumed" hidden>（恢复）</span>');
    expect(page).toContain('id="h-tl-att" hidden>段</span>');
    // tlLabels 读 L.resumed。 / tlLabels reads L.resumed.
    expect(page).toContain('resumed: label("tl-resumed")');
    // 无 kind / seq 的段写「泳道名 #N」（不再「第 N 次」）。 / Segments without kind / seq read "lane name #N"
    // (no more "attempt N").
    expect(page).toContain("function segShortName(L, s)");
    expect(page).toContain('return tlLaneName(L, s.lane) + " #" + String(s.attempt)');
    // 完整段名 = 短名 + 恢复后缀。 / The full name = the short name + the resumed suffix.
    expect(page).toContain('return segShortName(L, s) + (s.resumed === true ? L.resumed : "")');
    // tlSegs 透传 resumed。 / tlSegs passes resumed through.
    expect(page).toContain("resumed: s.resumed === true");
    // 数据表第 2 列一律走完整段名；起止时刻强制带秒。 / The table's second column always takes the full name;
    // the start–end times always carry seconds.
    expect(page).toContain("var att2 = segName(L, s)");
    expect(page).toContain("fmtShort(s.end, Date.now(), true)");
    // 块外标签不再写裸「#N」，改短段名。 / The outside-block label drops the bare "#N" for the short name.
    expect(page).not.toContain('"#" + s.attempt');
    expect(page).toContain("var rnText = segShortName(L, s)");
    expect(page).toContain("rn.textContent = rnText");
  });

  it("议题时间线块上标签放不下就挪块外，不超出色块（#1178 浏览器验收）", () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const fns = new Function(grab("tlTextW") + grab("tlLabelPos") + "return { tlTextW: tlTextW, tlLabelPos: tlLabelPos };")() as {
      tlTextW(t: string): number;
      tlLabelPos(w: number, fx: number, fw: number, point: boolean, failed: boolean, trackEnd: number): { x: number; anchor: string };
    };
    // 宽度估算：CJK 全角按 12px（字号），其余按 7px；「实现 #1」比 "#1" 宽。 / Width estimate: CJK at 12px (the
    // font size), the rest at 7px.
    expect(fns.tlTextW("#1")).toBe(14);
    expect(fns.tlTextW("实现 #1")).toBe(12 * 2 + 7 * 3);
    expect(fns.tlTextW("Implement #1")).toBe(7 * 12);
    const w = fns.tlTextW("Implement #1");
    // 48px 最小块放不下 "Implement #1"：挪到块外右侧。 / A 48px block can't fit it: moved outside on the right.
    expect(fns.tlLabelPos(w, 100, 48, false, false, 1000)).toEqual({ x: 152, anchor: "start" });
    // 宽块放得下：照旧块内左侧 fx + 8。 / A wide block fits it: inside at fx + 8 as before.
    expect(fns.tlLabelPos(w, 100, 200, false, false, 1000)).toEqual({ x: 108, anchor: "start" });
    // 块外右侧会越过轨道右端：翻到块左侧。 / Outside on the right would pass the track end: flip left of the block.
    expect(fns.tlLabelPos(w, 900, 48, false, false, 1000)).toEqual({ x: 896, anchor: "end" });
    // 失败块一律块外（不压斜纹和 ✕），越界判定按真实标签宽而不是 24。 / A failed block always goes outside,
    // the overflow check uses the real label width, not 24.
    expect(fns.tlLabelPos(w, 100, 200, false, true, 1000)).toEqual({ x: 304, anchor: "start" });
    expect(fns.tlLabelPos(w, 880, 48, false, true, 1000)).toEqual({ x: 876, anchor: "end" });
    // 点段贴菱形，失败点排在 ✕ 后；靠右翻到左侧。 / A point sits by its diamond, after the ✕ when failed;
    // flips left near the boundary.
    expect(fns.tlLabelPos(w, 100, 0, true, false, 1000)).toEqual({ x: 110, anchor: "start" });
    expect(fns.tlLabelPos(w, 100, 0, true, true, 1000)).toEqual({ x: 126, anchor: "start" });
    expect(fns.tlLabelPos(w, 950, 0, true, false, 1000)).toEqual({ x: 940, anchor: "end" });
    // drawSeg 接线。 / drawSeg wiring.
    expect(page).toContain("tlLabelPos(tlTextW(rnText), fx, fw, point, s.status === \"failed\" || s.status === \"awaiting\", trackEnd)");
    expect(page).not.toContain("nx + 24 > trackEnd");
  });

  it("议题时间线段名统一英文文案（#1178）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain('id="tl-resumed" hidden> (resumed)</span>');
      expect(page).toContain('id="h-tl-att" hidden>Segment</span>');
      expect(page).not.toContain("attempt {n}");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("议题时间线「已结束（结果未知）」段：unknown 透传、独立文案与样式，与完成区分（#1149 评审 1）", () => {
    const page = consolePage();
    // 隐藏文案 span 在页面里；vitest 固定中文：中文「已结束（结果未知）」（英文另测）。 / The hidden span sits
    // in the page; vitest pins Chinese: "已结束（结果未知）" (English tested separately).
    expect(page).toContain('id="tl-seg-unknown"');
    expect(page).toContain("已结束（结果未知）");
    // tlSegs 把 unknown 与 failed / running 一起透传（其余值仍折叠成 done）。 / tlSegs passes unknown through
    // alongside failed / running (other values still fold to done).
    expect(page).toContain('s.status === "failed" || s.status === "running" || s.status === "unknown" || s.status === "awaiting"');
    // SEG_CLS / SEG_FILL 有独立条目，样式类与完成区分。 / SEG_CLS / SEG_FILL carry standalone entries, the
    // style class stays apart from done.
    expect(page).toContain('unknown: "unknown"');
    expect(page).toContain('unknown: "var(--idle)"');
    expect(page).toContain(".seg.unknown");
  });

  it("议题时间线「等人」段：awaiting 透传、独立文案与样式，画暂停标记不画 ✕（#1187 验收标准 2）", () => {
    const page = consolePage();
    // 隐藏文案 span 在页面里；vitest 固定中文：中文「等人」（英文另测）。 / The hidden span sits in the page;
    // vitest pins Chinese: "等人" (English tested separately).
    expect(page).toContain('id="tl-seg-awaiting"');
    expect(page).toContain("等人");
    // tlLabels 的 status 表加 awaiting（title / aria 的状态段走它）。 / tlLabels' status table gains awaiting
    // (the title / aria status slot reads it).
    expect(page).toContain("awaiting: label(\"tl-seg-awaiting\")");
    // tlSegs 把 awaiting 与 failed / running / unknown 一起透传（其余值仍折叠成 done）。 / tlSegs passes
    // awaiting through alongside failed / running / unknown (other values still fold to done).
    expect(page).toContain('s.status === "failed" || s.status === "running" || s.status === "unknown" || s.status === "awaiting"');
    // SEG_CLS / SEG_FILL 有独立条目：类 awaiting、填色 var(--idle)，与 failed 的红 ✕ 区分。 / SEG_CLS /
    // SEG_FILL carry standalone entries: class awaiting, fill var(--idle), kept apart from failed's red ✕.
    expect(page).toContain('awaiting: "awaiting"');
    expect(page).toContain('awaiting: "var(--idle)"');
    expect(page).toContain(".seg.awaiting");
    // 暂停标记：画在 ✕ 分支后面的 awaiting 分支里（✕ 分支的条件仍是只认 failed——awaiting 落不进 ✕），
    // 两个细 rect、class tl-pause，不用 ⏸ 字符。 / The pause mark: an awaiting branch right after the ✕
    // branch (whose condition still only takes failed — awaiting never lands in the ✕), two thin rects with
    // class tl-pause, never the ⏸ character.
    expect(page).toContain('else if (s.status === "awaiting")');
    expect(page).toContain('"tl-pause"');
    expect(page).not.toContain("⏸");
    // 块外标签位置：awaiting 与 failed 一样挪块外（不压暂停标记）。 / The outside label: awaiting moves
    // outside like failed (never over the pause mark).
    expect(page).toContain('tlLabelPos(tlTextW(rnText), fx, fw, point, s.status === "failed" || s.status === "awaiting", trackEnd)');
  });

  it("议题时间线「等人」英文文案（#1187 验收标准 2）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      expect(consolePage()).toContain('id="tl-seg-awaiting"');
      expect(consolePage()).toContain("Awaiting a human");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("议题时间线右列：合计耗时与次数两行基线间距 ≥ 1.25 倍字号，不贴在一起（#1149 浏览器验收）", () => {
    const page = consolePage();
    // 12px 字、两行基线差原先只有 12（行距 1.0），1280 宽截图里「14 分 21 秒」「2 次」贴住；拉到 ≥ 15。
    // / 12px text with only 12 between the two baselines (line height 1.0) touched in the 1280-wide shot;
    // widen it to at least 15.
    const tot = page.match(/tot\.setAttribute\("y", String\(y0 \+ (\d+)\)\)/);
    const cnt = page.match(/cnt\.setAttribute\("y", String\(y0 \+ (\d+)\)\)/);
    expect(tot).not.toBeNull();
    expect(cnt).not.toBeNull();
    expect(Number(cnt![1]) - Number(tot![1])).toBeGreaterThanOrEqual(15);
    // 次数行仍落在单段泳道（ROW_H 22 + 底边 8 = 30）之内。 / The count line still fits inside a single-row lane
    // (ROW_H 22 + bottom pad 8 = 30).
    expect(Number(cnt![1])).toBeLessThanOrEqual(28);
  });

  it("议题时间线「已结束（结果未知）」英文文案（#1149 评审 1）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      expect(consolePage()).toContain('id="tl-seg-unknown"');
      expect(consolePage()).toContain("Ended (result unknown)");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("日志尾部：日志区骨架、隐藏文案 span、可聚焦色块与 2 秒轮询的脚本模式都在页面里（#1031 验收标准 2）", () => {
    const page = consolePage();
    // 日志区默认隐藏：标题 + 状态区、<pre class="log">、浮条按钮。 / The log area starts hidden: title plus
    // state, the <pre class="log">, and the floating bar button.
    for (const id of ["log-area", "log-title", "log-state", "log-pre", "log-more"]) {
      expect(page).toContain(`id="${id}"`);
    }
    expect(page).toContain('<div id="log-area" hidden>');
    expect(page).toContain('class="log" id="log-pre"');
    // 动态文案走服务端隐藏 span（§6）：标题尾段、已暂停跟随、新行浮条、日志已被清理。 / Dynamic copy goes
    // through the server's hidden spans (§6): the title's tail, following paused, the new-lines bar, log pruned.
    for (const id of ["log-cap", "log-paused", "log-more-n", "log-pruned"]) {
      expect(page).toContain(`id="${id}"`);
    }
    expect(page).toContain("日志尾部 200 行 · 已脱敏");
    expect(page).toContain("已暂停跟随");
    expect(page).toContain("↓ 有 {n} 行新输出");
    expect(page).toContain("日志已被清理");
    // 有 log 的段可点（§8）：tabindex 进 Tab 序、click 与 keydown(Enter) 都调 openLog；没有 log 的段不加。
    // / A segment with a log is clickable (§8): tabindex puts it in the tab order, both click and
    // keydown(Enter) call openLog; segments without a log get neither.
    expect(page).toContain('r.setAttribute("tabindex", "0")');
    expect(page).toContain('r.addEventListener("click", function () { openLog(num, s, r); })');
    expect(page).toContain("if (e.key === \"Enter\")");
    // 每 2 秒轮询 /api/log、file 过 encodeURIComponent 透传；离开议题、换议题或换段的旧回包不写（gen 守卫）。
    // / Polls /api/log every 2 seconds with file riding encodeURIComponent; stale responses after leaving the
    // issue, switching issues or segments never write (the gen guard).
    expect(page).toContain('fetch("/api/log/" + num + "?file=" + encodeURIComponent(seg.log))');
    expect(page).toContain("setInterval(poll, 2000)");
    expect(page).toContain("if (gen !== logGen || routedIssue !== num");
    // 404 与 pruned 同一种处理：显示「日志已被清理」并停轮询。 / 404 and pruned share one treatment: show
    // "log pruned" and stop polling.
    expect(page).toContain("if (r.status === 404) return { pruned: true, lines: [] };");
    expect(page).toContain("logPruned = true;");
    // 跟随：滚回底部（容差 4px）恢复、离开底部暂停；*** 拆 <mark> 节点不拼 innerHTML。 / Following: back to
    // the bottom (a 4px tolerance) resumes, leaving it pauses; *** splits into <mark> nodes, no innerHTML.
    expect(page).toContain("pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4");
    expect(page).toContain('document.createElement("mark")');
    // 代码里不出现 innerHTML 赋值（注释里提它的地方不算）。 / No innerHTML assignment in the code (comments
    // mentioning it don't count).
    expect(page).not.toContain(".innerHTML =");
    // 离开议题页清定时器、换议题收日志：closeLog 至少 3 处调用（openLog 重开、renderIssue 换议题、route
    // 离开页面），换议题的判定串单独锁；样式有可点光标与 .seg 焦点框。 / Leaving the page clears the timer
    // and switching issues collapses the log: closeLog has at least three call sites (openLog reopening,
    // renderIssue on a switch, route on leaving), the switch condition is locked on its own; styles carry the
    // clickable cursor and the .seg focus ring.
    expect((page.match(/closeLog\(\);/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(page).toContain("if (logIssue !== null && logIssue !== num) closeLog();");
    expect(page).toContain(".seg.clickable { cursor:pointer; }");
    expect(page).toContain(".seg:focus-visible { outline:2px solid var(--focus)");
    expect(page).toContain("pre.log mark { background:var(--surface)");
    // 暂停期间新行数累加（先 3 后 2 浮条显示 5 不是 2，#1053 评审）：logPending += fresh，恢复跟随
    // （resumeLog）和收起日志区（closeLog）都清零。 / The new-line count accumulates while paused (3 then 2
    // reads 5 on the bar, not 2, the PR #1053 review): logPending += fresh, zeroed both when following
    // resumes (resumeLog) and when the log area collapses (closeLog).
    expect(page).toContain("logPending += fresh;");
    expect(page).toContain('pickCount(tlLabels().logMoreOne, tlLabels().logMore, logPending).replace("{n}", String(logPending))');
    expect(page).toContain("logFollowing = true;\n  logPending = 0;");
    expect((page.match(/logPending = 0;/g) ?? []).length).toBeGreaterThanOrEqual(2);
    // 展开着的色块标 aria-expanded="true"（配 .seg[aria-expanded="true"] 的常驻 2px --focus 描边，焦点移走
    // 也认得出，#1053 评审）：其余可点段显式 false、openLog 收 rect 元素、closeLog 摘标、时间线重画按
    // lane+attempt（logKey）补标。 / The expanded segment carries aria-expanded="true" (with the persistent
    // 2px --focus stroke of .seg[aria-expanded="true"], recognizable once focus moves away, the PR #1053
    // review): every other clickable segment states false explicitly, openLog takes the rect element,
    // closeLog unmarks, and a timeline redraw re-marks by lane+attempt (logKey).
    expect(page).toContain('r.setAttribute("aria-expanded", "true")');
    expect(page).toContain('r.setAttribute("aria-expanded", "false")');
    expect(page).toContain('function openLog(num, seg, el)');
    expect(page).toContain('el.setAttribute("aria-expanded", "true")');
    expect(page).toContain('logSegEl.setAttribute("aria-expanded", "false")');
    expect(page).toContain("logKey.lane === s.lane && logKey.attempt === s.attempt");
    expect(page).toContain('openLog(num, s, r)');
    expect(page).toContain('.seg[aria-expanded="true"] { stroke:var(--focus); stroke-width:2; }');
  });

  it("离线红横幅、数据过期琥珀横幅、骨架屏与加载失败兜底（#1006 验收标准 3）", () => {
    const page = consolePage();
    // 离线：红色横幅 role="alert"（§8），写租约多久前过期、数据来自哪次快照、写操作排进请求文件与启动命令。
    // / Offline: a red banner with role="alert" (§8) naming how long ago the lease expired, which snapshot the
    // data came from, and that writes queue into request files plus the start command.
    expect(page).toContain('<div class="banner banner-offline" id="banner-offline" role="alert" hidden>');
    expect(page).toContain('id="banner-offline-lease"');
    expect(page).toContain('id="banner-offline-snap"');
    expect(page).toContain("<code>sandpipe run</code>");
    expect(page).toContain("控制器离线");
    // 横幅标题由脚本赋值（#1024 验收标准 2）；数据有多旧锚在租约心跳——快照每 2 秒重新生成，从 snap.at 起算
    // 永远是 0 秒——没有租约退到队列文件时刻，两样都取不到写「没有记录」；数值走 dur()（隔得久秒数很大），
    // 旧的从 snap.at 起算的秒数不再出现。 / The banner title is assigned by the script (acceptance 2 on
    // #1024); the data age anchors on the lease heartbeat — the snapshot regenerates every 2 seconds, so
    // measuring from snap.at always reads 0 — falls back to the queue file's instant without a lease, and reads
    // "no record" with neither; the value goes through dur() (huge second counts over long gaps), and the old
    // snap.at-based second count is gone.
    expect(page).toContain('id="banner-offline-title"');
    expect(page).toContain('getElementById("banner-offline-title").textContent = LABEL.offline;');
    expect(page).toContain("var t = !isNaN(hb) ? hb : Date.parse(snap.queue && snap.queue.at);");
    expect(page).toContain('BANNER.snapPre + " " + dur(Date.now() - t) + BANNER.snapPost');
    expect(page).toContain("isNaN(t) ? BANNER.noRecord");
    expect(page).not.toContain("Math.floor((Date.now() - at) / 1000)");
    // SSE 断开超过 10 秒出琥珀「数据过期」横幅：onerror 记断开时刻、onopen 清掉。 / SSE down past 10 seconds
    // raises the amber "data stale" banner: onerror notes the moment, onopen clears it.
    expect(page).toContain('<div class="banner banner-stale" id="banner-stale" role="status" hidden>');
    expect(page).toContain("var sseDownAt = null;");
    expect(page).toContain("if (sseDownAt === null) sseDownAt = Date.now();");
    expect(page).toContain("Date.now() - sseDownAt <= 10000");
    expect(page).toContain("数据过期");
    // 首次加载骨架屏；10 秒没快照换错误说明（骨架收起、错误展开）。 / The skeleton on first load; past 10
    // seconds without a snapshot it swaps to the error note (skeleton away, error in).
    expect(page).toContain('id="skeleton"');
    expect(page).toContain('class="sk-row"');
    expect(page).toContain('id="load-error"');
    expect(page).toContain("}, 10000);");
    expect(page).toContain("没有收到快照");
    // 总览两栏等首帧快照才展开；控制器离线时运行面板换空状态。 / The overview's two columns stay collapsed
    // until the first frame; with the controller offline the run panel swaps to an empty state.
    expect(page).toContain('id="overview-grid" hidden');
    expect(page).toContain('id="running-empty-title"');
    expect(page).toContain('id="running-empty-body"');
  });

  it("依赖图页：筛选下拉、SVG 容器、表格 details、空状态与拉取失败块、i-blocked 图标、隐藏文案 span 与 renderDeps 的脚本模式都在页面里（#1067 验收标准 1）", () => {
    const page = consolePage();
    // 骨架：下拉、横向滚动容器、表格（details + 表体）、空状态与拉取失败块都在 route-deps 里。 / The skeleton: the
    // dropdown, the horizontally scrollable host, the table (details + body), the empty state and the fetch-failed
    // block all sit inside route-deps.
    for (const id of ["deps-top", "deps-side", "deps-legend", "deps-fetched", "deps-filter", "deps-wrap", "deps-table", "deps-grid", "deps-tbody", "deps-empty", "deps-empty-why", "deps-failed", "deps-error"]) {
      expect(page).toContain(`id="${id}"`);
    }
    expect(page).toContain("以表格查看依赖");
    // 新图标 i-blocked（§4：被挡住 = idle 色 + 圆内斜杠）。 / The new icon i-blocked (§4: blocked = the idle color
    // plus a slash inside the circle).
    expect(page).toContain('<symbol id="i-blocked" viewBox="0 0 24 24">');
    // 动态文案走服务端隐藏 span（§6）：下拉「全部」、整图 aria（三个片段拼接，n 与 m 各自判英文单复数，#1208）、
    // 四列表头、两个空状态原因、五态文字。 / Dynamic copy rides the server's hidden spans (§6): the dropdown's
    // "all", the whole-figure aria (three fragments joined, n and m each judging their own English plural,
    // #1208), the four column headers, the two empty-state reasons and the five state names.
    for (const id of ["dp-all", "dp-aria-pre", "dp-aria-n", "dp-aria-n-one", "dp-aria-m", "dp-aria-m-one", "dp-h-issue", "dp-h-state", "dp-h-blocked", "dp-h-parent", "dp-empty-pending", "dp-empty-open", "dp-st-action", "dp-st-review", "dp-st-running", "dp-st-blocked", "dp-st-queued", "dp-fetched", "dp-fetched-fail"]) {
      expect(page).toContain(`id="${id}"`);
    }
    // 判空顺序：deps.error 有值 → 拉取失败块、不画图（不能按 fetchedAt 判断——失败时它保留上次成功时刻）；
    // 空 issues / views 的原因按 fetchedAt === null 挑。 / The judgment order: a set deps.error → the fetch-failed
    // block and no graph (never judged off fetchedAt — through a failure it keeps the last success's moment); with
    // empty issues / views the reason is picked off fetchedAt === null.
    expect(page).toContain('if (ok && typeof d.error === "string" && d.error !== "") {');
    expect(page).toContain("d.fetchedAt === null ? L.why.pending : L.why.open");
    // 布局由服务端 depsLayout 排好，页面只折算坐标：节点 176×56、列距 64、行距 24；筛选不重算布局，直接取对应
    // view 重画。 / The layout comes precomputed from the server's depsLayout and the page only maps coordinates:
    // nodes 176×56, column gap 64, row gap 24; a filter never recomputes the layout — it picks the matching view
    // and redraws.
    expect(page).toContain("var DN_W = 176, DN_H = 56, DGAP_X = 64, DGAP_Y = 24, DPAD = 24;");
    // 节点头部的状态文字放不下时压到议题号右边（#1157 浏览器验收：英文「PR awaiting review」右对齐到 x=166 时
    // 起点 64.0 压到「#1102」右边缘 65.7）。depsStateFit 抠出来真跑：放得下返回 0（不动），放不下返回可用宽度，
    // 交给 textLength + lengthAdjust 压缩。 / The node header's state text squeezes right of the issue number when
    // it doesn't fit (#1157 browser check: English "PR awaiting review" end-anchored at x=166 started at 64.0, over
    // "#1102"'s right edge at 65.7). depsStateFit lifted out and run: 0 when it fits (untouched), else the room left,
    // handed to textLength + lengthAdjust.
    {
      const s = page.indexOf("function depsStateFit(");
      expect(s).toBeGreaterThan(0);
      const fit = new Function(`var DN_W = 176;\n${page.slice(s, page.indexOf("\n}", s) + 3)}\nreturn depsStateFit;`)() as (idRight: number, stWidth: number) => number;
      // 中文「等审 PR」很短：放得下。 / Chinese "等审 PR" is short: fits.
      expect(fit(65.7, 48)).toBe(0);
      // 验收里的形状：#1102 右边缘 65.7、英文状态约 102 宽 → 压到 166 - (65.7 + 6)。 / The check's shape.
      const w = fit(65.7, 102);
      expect(w).toBeCloseTo(166 - 71.7, 5);
      expect(166 - w).toBeGreaterThanOrEqual(65.7 + 6);
      // 刚好放得下不压。 / Exactly fitting is left alone.
      expect(fit(60, 100)).toBe(0);
      // 测不出宽度（节点未渲染、getComputedTextLength 回 0）不动。 / Unmeasurable widths leave it untouched.
      expect(fit(32, 0)).toBe(0);
    }
    expect(page).toContain('stx.setAttribute("lengthAdjust", "spacingAndGlyphs");');
    // 进依赖图页立刻重画一次：隐藏时画的节点量不出宽度。 / Entering the deps route redraws at once: nodes drawn
    // while hidden can't be measured.
    expect(page).toContain('if (key === "deps" && last !== null) renderDeps(last);');
    // SVG 手绘：role="img"、整图 aria-label 三片段拼接换 {n}/{m}（n 与 m 各自判英文单复数，#1208）、
    // createElementNS 画 path、Blocked by 实线带箭头 marker、Parent 虚线。 / Hand-drawn SVG: role="img", the
    // whole-figure aria-label joining three fragments over {n}/{m} (n and m each judging their own English
    // plural, #1208), paths via createElementNS, Blocked by solid with the arrow marker, Parent dashed.
    expect(page).toContain('svg.setAttribute("role", "img")');
    expect(page).toContain("pickCount(L.ariaNOne, L.ariaN, drawn)");
    expect(page).toContain('createElementNS(SVGNS, "path")');
    expect(page).toContain('p.setAttribute("marker-end", "url(#dp-arr)")');
    expect(page).toContain('p.setAttribute("class", isParent ? "dedge parent" : "dedge")');
    // 节点可聚焦：data-row-key="deps:<n>"（焦点恢复按它找回），Enter 进 #/issue/<n> 前先 isIssueNum。 / Focusable
    // nodes: data-row-key="deps:<n>" (focus restoration finds them back), and isIssueNum before Enter goes to
    // #/issue/<n>.
    expect(page).toContain('focusRow(g, open, "deps:" + nd.number)');
    expect(page).toContain('location.hash = "#/issue/" + num');
    // running 合并：依赖面板自己从不产出 running，用快照在跑交付的 issue（字符串）把节点改画成 running。 / The
    // running merge: the deps panel never produces running itself, so the snapshot's running deliveries' issue
    // (a string) repaints the node as running.
    expect(page).toContain('runningNums[rr.issue] = true');
    expect(page).toContain('runningNums[String(nd.number)] === true ? "running"');
    // 下拉：选中值存模块变量、SSE 刷新时保持（change 后重画 deps）。 / The dropdown: the selection lives in a
    // module variable and survives an SSE refresh (a change redraws deps).
    expect(page).toContain("depsSel = this.value;");
    expect(page).toContain("if (last !== null) renderDeps(last);");
    // show() 每帧都调 renderDeps：SSE 刷新后图才会跟着更新。 / show() calls renderDeps every frame: only then does
    // the graph follow a refresh.
    const show = page.slice(page.indexOf("function show(snap)"), page.indexOf("function moveFocus"));
    expect(show).toContain("renderDeps(snap);");
    // 样式（内联 <style>）：滚动容器限高 70vh、纵横双向滚（评审 #1084：大图的横向滚动条先滚页面才看得到，限高
    // 后留在视口内）、连线虚线与 focus-visible、cycle 描边。 / Styles (the inline <style>): the scroll host capped
    // at 70vh scrolling both ways (review #1084: a wide graph's horizontal scrollbar only showed after scrolling
    // the page — capping keeps it in the viewport), the dashed edges and focus-visible, the cycle stroke.
    expect(page).toContain("#deps-wrap { overflow-x:auto; overflow-y:auto; max-height:70vh; }");
    expect(page).toContain(".dedge.parent { stroke-dasharray:4 3; }");
    expect(page).toContain(".dnode:focus-visible { outline:2px solid var(--focus); outline-offset:2px; }");
    expect(page).toContain(".dnode .dbox.cycle { stroke:var(--warn); stroke-dasharray:4 3; }");
  });

  it("依赖图连线走向：Parent 虚线与 Blocked by 实线不共用路径、回边从目标左侧朝内进、下拉框吃主题 token（#1067 浏览器验收）", () => {
    const page = consolePage();
    // 把页面里的常量行和纯函数 depsEdgePath 抠出来执行（不碰 DOM）。 / Lift the constants line and the pure
    // depsEdgePath out of the page and run them (no DOM).
    const consts = page.slice(page.indexOf("var DN_W = 176"), page.indexOf(";", page.indexOf("var DN_W = 176")) + 1);
    const fStart = page.indexOf("function depsEdgePath(");
    expect(fStart).toBeGreaterThan(0);
    const fEnd = page.indexOf("\n}\n", fStart) + 3;
    const edgePath = new Function(consts + page.slice(fStart, fEnd) + "return depsEdgePath;")() as (
      a: { x: number; y: number; layer: number },
      b: { x: number; y: number; layer: number },
      isParent: boolean,
      lane: number,
      inn?: number,
      cor?: number,
    ) => string;
    const pts = (d: string) => {
      // 把 M/H/V 折线还原成点列。 / Turn the M/H/V polyline back into points.
      const out: [number, number][] = [];
      const re = /([MHV])([-\d.]+)(?: ([-\d.]+))?/g;
      let m: RegExpExecArray | null;
      let x = 0, y = 0;
      while ((m = re.exec(d)) !== null) {
        if (m[1] === "M") { x = Number(m[2]); y = Number(m[3]); }
        else if (m[1] === "H") x = Number(m[2]);
        else y = Number(m[2]);
        out.push([x, y]);
      }
      return out;
    };
    const at = (layer: number, row: number) => ({ x: 24 + layer * 240, y: 24 + row * 80, layer });
    // 同一对节点既有 Parent 又有 Blocked by：两条线没有一段重合（竖线和横线都不同）。 / One pair with both a
    // Parent and a Blocked by edge: the two lines share no segment (verticals and horizontals both differ).
    const blk = pts(edgePath(at(0, 0), at(1, 1), false, 0));
    const par = pts(edgePath(at(0, 0), at(1, 1), true, 0));
    const xs = (p: [number, number][]) => new Set(p.slice(1, -1).map((q) => q[0]));
    const ys = (p: [number, number][]) => new Set(p.map((q) => q[1]));
    for (const x of xs(par)) expect(xs(blk).has(x)).toBe(false);
    for (const y of ys(par)) expect(ys(blk).has(y)).toBe(false);
    // 不同源的 Parent 横线与 Blocked by 进同一行的横线不在同一高度（不会读成「父议题挡了它」）。 / A Parent
    // horizontal never sits at the height of a Blocked by entering the same row.
    const parOther = pts(edgePath(at(0, 2), at(1, 1), true, 1));
    expect(parOther[parOther.length - 1][1]).not.toBe(blk[blk.length - 1][1]);
    // 回边（目标层 ≤ 源层，环上才有）：最后一段从上往下落在目标顶边，箭头朝内；不从左边朝外、也不穿过目标
    // 节点；目标在第 0 层也不出画布左缘。 / A back edge (target layer ≤ source layer, only on cycles): the last
    // segment drops onto the target's top edge, arrow pointing in — never outward from its left, never across the
    // node; a target on layer 0 still stays inside the canvas's left edge.
    for (const [src, dst] of [[at(3, 1), at(2, 1)], [at(1, 0), at(0, 0)], [at(1, 0), at(1, 2)]] as const) {
      const back = pts(edgePath(src, dst, false, 0));
      const [px, py] = back[back.length - 2];
      const [ex, ey] = back[back.length - 1];
      expect(px).toBe(ex);
      expect(ey).toBeGreaterThan(py);
      expect(ey).toBeLessThanOrEqual(dst.y);
      expect(ex).toBeGreaterThan(dst.x);
      expect(ex).toBeLessThan(dst.x + 176);
      expect(Math.min(...back.map((q) => q[0]))).toBeGreaterThanOrEqual(0);
      expect(Math.min(...back.map((q) => q[1]))).toBeGreaterThanOrEqual(0);
    }
    const back = pts(edgePath(at(3, 1), at(2, 1), false, 0));
    // 回边的长横线走目标行上方的走廊（行间空隙里），不压在任何节点行上。 / The back edge's long horizontal rides
    // the corridor above the target row (inside the row gap), never over a node row.
    expect(back.some((q, k) => k > 0 && q[1] === back[k - 1][1] && q[1] < at(2, 1).y && q[1] > at(2, 1).y - 24)).toBe(true);
    // 不同源的连线不共用任何线段（浏览器验收 #5：#10 → #12 进 #12 的横线和 #20 → #21 出 #20 的横线同高、
    // 在列间空隙里重合一段）。把折线拆成水平 / 竖直线段，任意两条不同源的边不能有共线且长度 > 0 的重叠。 /
    // Edges from different sources share no segment (browser check #5: #10 → #12 entering #12 and #20 → #21
    // leaving #20 sat at one height and overlapped in the gap). Split each polyline into H / V segments; no two
    // edges from different sources may overlap collinearly over a positive length.
    type Seg = { h: boolean; c: number; lo: number; hi: number };
    const segs = (p: [number, number][]) => {
      const out: Seg[] = [];
      for (let k = 1; k < p.length; k++) {
        const [ax, ay] = p[k - 1];
        const [bx, by] = p[k];
        if (ay === by && ax !== bx) out.push({ h: true, c: ay, lo: Math.min(ax, bx), hi: Math.max(ax, bx) });
        else if (ax === bx && ay !== by) out.push({ h: false, c: ax, lo: Math.min(ay, by), hi: Math.max(ay, by) });
      }
      return out;
    };
    const overlaps = (p: [number, number][], q: [number, number][]) =>
      segs(p).some((s) => segs(q).some((t) => s.h === t.h && s.c === t.c && Math.min(s.hi, t.hi) - Math.max(s.lo, t.lo) > 0));
    // 验收现场原样：#10(0,0) → #12(1,1)、#20(0,1) → #21(1,2)。 / The check's exact scene.
    expect(overlaps(pts(edgePath(at(0, 0), at(1, 1), false, 0, 0, 0)), pts(edgePath(at(0, 1), at(1, 2), false, 1, 0, 0)))).toBe(false);
    // 一张更密的图：同列多源、汇入同一目标、两条跨层边进同一行的走廊、回边——按页面的分配方式给 lane（源在层内
    // 的序号）、inn（进同一目标的序号）、cor（走同一行走廊的序号）。 / A denser graph: many sources per column,
    // converging edges, two cross-layer edges sharing a row's corridor, back edges — lane / inn / cor assigned the
    // way the page does it.
    const grid: Record<number, [number, number]> = { 1: [0, 0], 2: [0, 1], 3: [0, 2], 4: [1, 0], 5: [1, 1], 6: [1, 2], 7: [2, 1], 8: [3, 1], 9: [2, 0] };
    const es: [number, number, boolean][] = [
      [1, 5, false], [2, 5, false], [3, 5, false], [1, 4, true], [2, 6, false], [3, 6, true], [2, 4, false],
      [1, 7, false], [4, 8, false], [5, 7, false], [7, 8, false], [8, 7, false], [9, 4, false], [6, 9, false],
    ];
    const laneOf: Record<number, number> = {};
    const perL: Record<number, number> = {};
    for (const n of Object.keys(grid).map(Number).sort((a, b) => a - b)) {
      const l = grid[n][0];
      laneOf[n] = perL[l] ?? 0;
      perL[l] = (perL[l] ?? 0) + 1;
    }
    const innC: Record<number, number> = {};
    const corC: Record<number, number> = {};
    const drawnEs = es.map(([f, t, par]) => {
      const a = at(...grid[f]);
      const b = at(...grid[t]);
      const inn = innC[t] ?? 0;
      innC[t] = inn + 1;
      const usesCor = b.layer <= a.layer || b.layer - a.layer > 1;
      const cor = usesCor ? corC[grid[t][1]] ?? 0 : 0;
      if (usesCor) corC[grid[t][1]] = cor + 1;
      return { f, p: pts(edgePath(a, b, par, laneOf[f], inn, cor)) };
    });
    for (const x of drawnEs) {
      for (const y of drawnEs) {
        if (x.f !== y.f) expect(overlaps(x.p, y.p), x.f + "->" + y.f).toBe(false);
      }
    }
    // 画布宽度：最右一层有回边（出线往右拐进右侧空隙）时，画布要多留出一个列间空隙，回边的竖线不被裁掉
    // （浏览器验收 #6：竖线画在 x=2626、画布只有 2624 宽）。 / Canvas width: with a back edge out of the last layer
    // (it turns right into the gutter) the canvas keeps an extra gap so the vertical isn't clipped (browser check
    // #6: the vertical sat at x=2626 on a 2624-wide canvas).
    const wStart = page.indexOf("function depsCanvasW(");
    expect(wStart).toBeGreaterThan(0);
    const canvasW = new Function(consts + page.slice(wStart, page.indexOf("\n}\n", wStart) + 3) + "return depsCanvasW;")() as (
      maxLayer: number,
      gutter: boolean,
    ) => number;
    const lastBack = pts(edgePath(at(2, 1), at(2, 0), false, 3, 0, 0));
    expect(Math.max(...lastBack.map((q) => q[0]))).toBeLessThan(canvasW(2, true));
    expect(canvasW(2, false)).toBe(24 * 2 + 3 * 240 - 64);
    // 空层压掉：depsLayout 给环封顶的层号会跳很远（验收里环被排到第 10 层、前面隔约 1500px 空白），页面按出现过
    // 的层号排名重新编号，不留空列；层的先后不变。 / Empty layers collapse: depsLayout's capped cycle layer can
    // jump far (the check saw the cycle on layer 10 after ~1500px of blank); the page renumbers by the rank of the
    // layers that occur, no blank columns, order kept.
    const dStart = page.indexOf("function depsDenseLayers(");
    expect(dStart).toBeGreaterThan(0);
    const dense = new Function(page.slice(page.indexOf("function dCoord("), page.indexOf("\n}\n", page.indexOf("function dCoord(")) + 3) + page.slice(dStart, page.indexOf("\n}\n", dStart) + 3) + "return depsDenseLayers;")() as (
      nodes: unknown[],
    ) => Record<number, number>;
    const m = dense([{ layer: 0 }, { layer: 2 }, { layer: 10 }, { layer: 10 }, { layer: 1 }, null]);
    expect([m[0], m[1], m[2], m[10]]).toEqual([0, 1, 2, 3]);
    expect(page).toContain("depsDenseLayers(nodes)");
    // 下拉框按主题 token 着色：深色主题下不再是原生浅色亮块。 / The dropdown is colored via theme tokens: no native
    // light block under the dark theme.
    expect(page).toContain("#deps-filter { background:var(--surface); color:var(--fg); border:1px solid var(--border-strong);");
  });

  it("依赖图页评审修复（PR #1084）：图上方一行放图例（右）与拉取时刻（左）、下拉选项不每帧重建", () => {
    const page = consolePage();
    // 评审 1（图例，§5「图例写在图上方右侧」）：deps-top 一行里左边是下拉与时刻（deps-side），右边是图例——四态
    // 各配色条 + 图标 + 文字，两种连线各一小段样线（实线带箭头 / 虚线），环描边与跨层角标各带一句说明。
    // / Review 1 (the legend, §5 "the legend sits top right of the figure"): the deps-top row keeps the dropdown
    // and the moment on the left (deps-side) and the legend on the right — four states each with bar + icon +
    // text, one sample line per edge kind (solid with arrow / dashed), one sentence each for the cycle stroke and
    // the cross-layer badge.
    expect(page).toContain('class="dl-solid"');
    expect(page).toContain('class="dl-dash"');
    expect(page).toContain("实线箭头：被谁挡（Blocked by）");
    expect(page).toContain("虚线：父议题（Parent）");
    expect(page).toContain("橙色虚线描边：议题互相等待成环");
    expect(page).toContain("角标：父议题隔多层，指向它");
    expect(page).toContain(".dl-cycle { width:14px; height:10px; border:1.5px dashed var(--warn); border-radius:3px; }");
    // 浏览器验收：图例约 1110px 宽，原来整块折到下拉框下面靠左。现在左边 deps-side 不伸缩，图例占这一行剩下的
    // 宽度（flex:1 1 280px：剩下的不足 280px 才折行，所以宽屏和下拉同一行），条目在图例里靠右排、放不下时
    // 在右侧折行；窄屏折到下一行时条目照样靠右。 / Browser acceptance: the ~1110px legend used to wrap whole below the
    // dropdown, flush left. Now deps-side doesn't flex, the legend takes the rest of the row (flex:1 1 280px:
    // it only wraps when under 280px is left, so wide screens keep it beside the dropdown), its items pack to the
    // right and wrap on the right; on a narrow screen that wraps it, the items still sit right.
    expect(page).toContain(".deps-side { flex:0 0 auto;");
    expect(page).toContain(
      ".deps-legend { flex:1 1 280px; min-width:0; display:flex; justify-content:flex-end; align-items:center; gap:4px 12px; flex-wrap:wrap;",
    );
    // 评审 2（fetchedAt）：下拉框旁边一行时刻——成功「拉取于 {t}」、失败「上次成功 {t}」（失败时 fetchedAt 保留
    // 上次成功时刻）、从未成功不写；时刻走时间线同一个 fmtT（24 小时制）。 / Review 2 (fetchedAt): a moment line
    // beside the dropdown — "Fetched at {t}" on success, "Last succeeded at {t}" on failure (fetchedAt keeps the
    // last success's moment through one), nothing when it never succeeded; the moment rides the timeline's own
    // fmtT (24-hour).
    expect(page).toContain("L.fetchedFail : L.fetched).replace(\"{t}\", t)");
    expect(page).toContain("fmtT(at)");
    // depsFetched 真跑一遍（抠 pad2 / fmtT / depsFetched 出来执行，不碰 DOM）：成功「拉取于 HH:MM」、失败
    // 「上次成功 HH:MM」、null 或解析不出整行隐藏且清空文字。 / depsFetched actually runs (lifting pad2 / fmtT /
    // depsFetched out to execute, no DOM): "Fetched at HH:MM" on success, "Last succeeded at HH:MM" on failure,
    // the line hidden whole and its text cleared on null or an unparseable value.
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const fetchedLine = new Function(grab("pad2") + grab("fmtT") + grab("depsFetched") + "return depsFetched;")() as (
      el: { hidden: boolean; textContent: string },
      at: unknown,
      failed: boolean,
      L: { fetched: string; fetchedFail: string },
    ) => void;
    const el = { hidden: true, textContent: "" };
    const Lf = { fetched: "拉取于 {t}", fetchedFail: "上次成功 {t}" };
    fetchedLine(el, "2026-12-25T08:00:00.000Z", false, Lf);
    expect(el.hidden).toBe(false);
    expect(el.textContent).toMatch(/^拉取于 \d{2}:\d{2}$/);
    fetchedLine(el, "2026-12-25T08:00:00.000Z", true, Lf);
    expect(el.textContent).toMatch(/^上次成功 \d{2}:\d{2}$/);
    fetchedLine(el, null, false, Lf);
    expect(el.hidden).toBe(true);
    expect(el.textContent).toBe("");
    fetchedLine(el, "not a date", true, Lf);
    expect(el.hidden).toBe(true);
    expect(el.textContent).toBe("");
    // 评审 3（下拉）：parents 名单没变就跳过清空重建——SSE 刷新不再收起展开中的原生下拉。 / Review 3 (the
    // dropdown): an unchanged parents list skips the clear-and-rebuild — an SSE refresh no longer collapses an
    // open native dropdown.
    expect(page).toContain("if (pk !== depsParentsKey) {");
    expect(page).toContain("var depsParentsKey = null;");
  });

  it("趋势页：五张指标卡骨架、7/30/90 分段控件默认 30、两图 role=img 与 aria、展开数据表、空状态与取数计时都在页面里（#1034 验收标准 1，#1320 加回滚率）", () => {
    const page = consolePage();
    // 一期占位退场：趋势页是真数据骨架了。 / Phase one's placeholder is gone: the trends page is a real-data
    // skeleton now.
    expect(page).not.toContain("趋势还没有视图");
    // 骨架 id：五张卡、每日折线卡、失败原因卡、两个图的容器、两张数据表、空状态与原因行。 / The skeleton ids:
    // five cards, the daily card, the failure-causes card, the two figure hosts, the two data tables, the empty
    // state and its reason line.
    for (const id of [
      "tr-kpis", "tr-card-merged", "tr-card-cycle", "tr-card-firstPass", "tr-card-interventions", "tr-card-revert",
      "tr-val-merged", "tr-val-cycle", "tr-val-firstPass", "tr-val-interventions", "tr-val-revert",
      "tr-delta-merged", "tr-delta-cycle", "tr-delta-firstPass", "tr-delta-interventions", "tr-delta-revert",
      "tr-spark-merged", "tr-spark-cycle", "tr-spark-firstPass", "tr-spark-interventions", "tr-spark-revert",
      "tr-daily-card", "tr-daily-chart", "tr-daily-table", "tr-daily-tbody",
      "tr-fail-card", "tr-fail-chart", "tr-fail-table", "tr-fail-tbody", "tr-fail-note",
      "tr-empty", "tr-empty-why",
    ]) {
      expect(page).toContain(`id="${id}"`);
    }
    // 五张卡的标签文字（服务端已求值）。 / The five cards' labels (evaluated server-side).
    expect(page).toContain("合并的 PR");
    expect(page).toContain("中位周期");
    expect(page).toContain("首次过门槛率");
    expect(page).toContain("需人工介入的议题");
    expect(page).toContain("回滚率");
    expect(page).not.toContain("人工介入次数");
    expect(page).toContain('<span id="tr-u-issues" hidden>个</span>');
    // 7/30/90 分段控件：role=radiogroup、默认选中 30。 / The 7/30/90 segmented control: role=radiogroup with 30
    // preselected.
    expect(page).toContain('id="tr-range"');
    expect(page).toContain('role="radiogroup"');
    expect(page).toContain('id="tr-d7"');
    expect(page).toContain('id="tr-d30"');
    expect(page).toContain('id="tr-d90"');
    expect(page).toContain('data-days="7"');
    expect(page).toContain('data-days="30"');
    expect(page).toContain('data-days="90"');
    expect(page).toContain('aria-checked="true" data-days="30"');
    // 每张图可展开数据表。 / Each figure carries an expandable data table.
    expect(page).toContain("展开数据表");
    // 空状态带原因：没数据的「最近 {n} 天还没有合并或失败记录」与拉取失败的兜底。 / The empty state carries its
    // reason: "no merges or failures in the last {n} days" and the fetch-failure fallback.
    expect(page).toContain("最近 {n} 天还没有合并或失败记录");
    expect(page).toContain("趋势数据拿不到");
    // 取数：进趋势路由拉一次、days 收窄成 7/30/90、递增序号守卫丢弃旧响应、fetch 前后计时写 data-render-ms。
    // / The fetch: entering the route fetches once, days narrows to 7/30/90, a rising sequence guard drops stale
    // responses, and timing around the fetch lands in data-render-ms.
    expect(page).toContain('if (key === "trends") loadTrends(trendsDays);');
    expect(page).toContain("var trendsDays = 30;");
    expect(page).toContain("var trendsSeq = 0;");
    expect(page).toContain('if (days !== 7 && days !== 30 && days !== 90) return;');
    expect(page).toContain("var seq = ++trendsSeq;");
    expect(page).toContain('if (seq !== trendsSeq || visibleRoute !== "route-trends") return;');
    expect(page).toContain('setAttribute("data-render-ms"');
    // 响应形状校验（fail-closed）与空状态判断：所有计数都为 0 或 daily 为空都算没数据。 / The response shape
    // check (fail-closed) and the empty judgment: all-zero counts or an empty daily both count as no data.
    expect(page).toContain("function trOk(data)");
    expect(page).toContain("function trHasData(data)");
    // 环比：箭头跟数值的正负——涨 i-up、跌 i-down、持平写「—」（#1112）；颜色才看好坏——变好 trend-up 绿、
    // 变差 trend-down 红、持平或取不到 trend-flat 中性。 / The delta: the arrow follows the amount's sign — up
    // i-up, down i-down, tied reads "—" (#1112); the color reads good/bad — better in green trend-up, worse in
    // red trend-down, tied or unknown in neutral trend-flat.
    expect(page).toContain('icon("i-up")');
    expect(page).toContain('icon("i-down")');
    expect(page).toContain('"kpi-delta trend-up"');
    expect(page).toContain('"kpi-delta trend-down"');
    expect(page).toContain('"kpi-delta trend-flat"');
    // SVG 手绘：网格线、轴文字、折线、迷你走势线、堆叠条各有自己的类，颜色全走 token。 / Hand-drawn SVG: the
    // gridlines, axis text, polylines, sparklines and stacked bars each carry their own class, colors through
    // tokens only.
    expect(page).toContain('"chart-grid"');
    expect(page).toContain('"chart-axis"');
    expect(page).toContain('"chart-line"');
    expect(page).toContain("chart-1");
    expect(page).toContain("chart-4");
    expect(page).toContain("function trSpark(");
    expect(page).toContain("function trDailyChart(");
    expect(page).toContain("function trFailChart(");
    // 占位整串换：环比「较前 {n} 天」、结论句 {c}/{p}、不满一周注记。 / Placeholders swapped whole: the "vs
    // previous {n} days" tail, the verdict's {c}/{p}, the partial-week note.
    expect(page).toContain('split("{n}").join');
    expect(page).toContain('split("{c}").join');
    expect(page).toContain('split("{p}").join');
  });

  it("趋势页每日折线纵轴：5 个刻度两两不同、都是整数、顶刻度不小于数据最大值（#1034 浏览器验收第 7 项）", () => {
    const page = consolePage();
    const s = page.indexOf("function trTicks(");
    expect(s).toBeGreaterThan(0);
    const trTicks = new Function(page.slice(s, page.indexOf("\n}", s) + 3) + "return trTicks;")() as (max: number) => number[];
    // 最大值 0、1、2、3（浏览器里看到「0 1 2 2 3」「0 1 1 2 2」的情形）到大数都要 5 条不重叠的线。 / From a max of
    // 0, 1, 2, 3 (where the browser showed "0 1 2 2 3" and "0 1 1 2 2") up to large values: five non-overlapping lines.
    for (const max of [0, 1, 2, 3, 4, 5, 7, 9, 13, 50, 99, 1000]) {
      const t = trTicks(max);
      expect(t, String(max)).toHaveLength(5);
      expect(new Set(t).size, String(max)).toBe(5);
      expect(t[0]).toBe(0);
      for (const v of t) expect(Number.isInteger(v)).toBe(true);
      for (let i = 1; i < 5; i++) expect(t[i] - t[i - 1]).toBe(t[1]);
      expect(t[4], String(max)).toBeGreaterThanOrEqual(max);
    }
    expect(trTicks(3)).toEqual([0, 1, 2, 3, 4]);
    expect(trTicks(2)).toEqual([0, 1, 2, 3, 4]);
  });

  it("趋势页分段控件靠卡片右上、空状态与失败状态不藏分段控件（#1034 浏览器验收第 5、12 项）", () => {
    const page = consolePage();
    // 第 5 项：卡头里的分段控件 margin-left:auto 推到右端。 / Item 5: the segmented control in a card head is pushed
    // to the right end.
    expect(page).toContain(".card-head .seg-ctl { margin-left:auto; }");
    // 第 12 项：空状态只藏每日卡的图表主体，卡头（含 7/30/90）留着，换个范围能再拉。 / Item 12: the empty state
    // hides only the daily card's body; the head with 7/30/90 stays so another range can be fetched.
    expect(page).toContain('id="tr-daily-body"');
    const s = page.indexOf("function trEmpty(");
    const body = page.slice(s, page.indexOf("\n}", s));
    expect(body).toContain('getElementById("tr-daily-body").hidden = true');
    expect(body).not.toContain('getElementById("tr-daily-card").hidden = true');
    const r = page.indexOf("function renderTrends(");
    const rbody = page.slice(r, page.indexOf("\n}", r));
    expect(rbody).toContain('getElementById("tr-daily-card").hidden = false');
    expect(rbody).toContain('getElementById("tr-daily-body").hidden = !has');
  });

  it("趋势页 data-render-ms 在 SVG 插入完成后才写：从请求到出图都算进去，重画不覆盖首帧测量（#1034 验收标准 2）", () => {
    const page = consolePage();
    const r = page.indexOf("function renderTrends(");
    const rbody = page.slice(r, page.indexOf("\n}", r));
    const failAppend = rbody.indexOf('getElementById("tr-fail-chart")');
    const appendAfter = rbody.indexOf("fh.appendChild(", failAppend);
    expect(failAppend).toBeGreaterThan(-1);
    expect(appendAfter).toBeGreaterThan(-1);
    // 最后一次写属性在失败原因图 appendChild 之后（没数据分支的写在前面，按最后一处比）。 / The last attribute
    // write comes after the failure chart's appendChild (the no-data branch writes earlier, so compare the last).
    expect(rbody.lastIndexOf('setAttribute("data-render-ms"')).toBeGreaterThan(appendAfter);
    // loadTrends 只传 t0，不在出图前算好耗时。 / loadTrends passes only t0, never a pre-render elapsed time.
    const l = page.indexOf("function loadTrends(");
    const lbody = page.slice(l, page.indexOf("\n}", l));
    expect(lbody).not.toContain("performance.now() - t0");
    // ResizeObserver 重画不写测量值。 / The ResizeObserver redraw doesn't write a measurement.
    const o = page.indexOf("function trRedrawOnResize(");
    const obody = page.slice(o, page.indexOf("\n}", o));
    expect(obody).toContain("renderTrends(trCache, trCacheDays, null)");
  });

  it("趋势页首次过门槛率与回滚率的环比单位都是百分点不是 %（#1112 起在 trAmount，#1320 回滚率并轨），没人读的卡名隐藏 span 已删（#1034 验收标准 1）", () => {
    const page = consolePage();
    const s = page.indexOf("function trAmount(");
    const body = page.slice(s, page.indexOf("\n}", s));
    expect(body).toContain("L.pt");
    // 回滚率与首次过门槛率同一条比率分支：值转百分比、差值落百分点（trValue / trAmount 同一条件）。
    // / The revert rate rides the same ratio branch as the first-pass rate: the value percentages, the diff
    // lands in percentage points (the same condition in trValue / trAmount).
    expect(body).toContain('key === "firstPass" || key === "revert"');
    const vs = page.indexOf("function trValue(");
    expect(page.slice(vs, page.indexOf("\n}", vs))).toContain('key === "firstPass" || key === "revert"');
    expect(page).toContain('id="tr-u-pt"');
    expect(page).not.toContain('id="tr-k-');
    expect(page).not.toContain("cards: { merged: label(");
  });

  it("趋势页口径提示：五张卡与异常事件图例都有 kpi-help 且 title 非空，人工介入写明口径，失败事件改名异常事件（#1112 验收标准 2，#1320 加回滚率）", () => {
    const page = consolePage();
    // 「?」口径提示共 6 处：五张指标卡 + 每日图例的异常事件，都带非空 title（服务端 label() 已转义，可直接进属性）。
    // / Six "?" definition hints: the five metric cards plus the daily legend's anomalies, each with a non-empty
    // title (escaped server-side by label(), attribute-safe as-is).
    const helps = [...page.matchAll(/class="kpi-help"[^>]*?title="([^"]*)"/g)].map((m) => m[1]);
    expect(helps).toHaveLength(6);
    for (const t of helps) expect(t.length).toBeGreaterThan(0);
    // 人工介入的口径用议题「决定」里给的那句（#1156：按议题去重；#1210：等人合并、策略阻断都不算；#1230：
    // 中文不再夹杂英文「policy」，统一写「策略阻断」）。 / Interventions carries the sentence the issue decided on
    // (#1156: deduplicated by issue; #1210: neither a merge wait nor a policy block counts; #1230: Chinese copy
    // no longer mixes in the English "policy" — it reads 策略阻断 throughout).
    expect(page).toContain("窗口里需要人介入过的议题数（卡住、rebase / 合并失败留给人、在控制台做过决定；等人合并、策略阻断不算，同一议题只算一次）");
    // 异常事件图例写明等人的事件不计（#1156）；「无前期数据」的隐藏 span 在。 / The anomalies legend says
    // awaiting-a-human events don't count (#1156); the "no prior data" hidden span is in.
    expect(page).toContain("落地留给人审、策略阻断、等人合并的不算（rebase / 合并失败留给人的照算）");
    expect(page).toContain('<span id="tr-noprev" hidden>无前期数据</span>');
    // 图例与数据表表头都改名「异常事件」，整图 aria 同步；旧名不再出现在趋势页这几处。
    // / The legend and the table header rename to "anomalies" and the whole-figure aria follows; the old name
    // is gone from these spots on the trends page.
    expect(page).toContain("异常事件（虚线）");
    expect(page).toContain('<span id="tr-h-failures" hidden>异常事件</span>');
    expect(page).toContain('<span id="tr-daily-aria" hidden>近 {n} 天每日合并的 PR 与异常事件折线图，数据表见下</span>');
    expect(page).not.toContain("失败事件（虚线）");
    expect(page).not.toContain("每日合并的 PR 与失败事件");
  });

  it("趋势页加载态：trBusy 真跑置位/清除，busy 的清除只在请求仍持有序号时发生（#1095 验收标准 1）", () => {
    const page = consolePage();
    // trBusy 真跑一遍（抠出来执行，document 打桩）：置位时两块 card-body 带 aria-busy=true 与降透明度
    // 类、提示可见并从隐藏 span 取文案；清除时全部还原。 / trBusy actually runs (lifted out with a stubbed
    // document): while on, both card-body blocks carry aria-busy=true and the dimming class, the note is
    // visible with copy taken from the hidden span; clearing restores everything.
    const bodies = [0, 1].map(() => ({
      attrs: {} as Record<string, string>,
      setAttribute(k: string, v: string) { this.attrs[k] = v; },
    }));
    const span = { textContent: "加载中…" };
    const note = { hidden: true, textContent: "" };
    const doc = {
      querySelectorAll: () => bodies,
      getElementById: (id: string) => (id === "tr-loading-note" ? note : span),
    };
    const s = page.indexOf("function trBusy(");
    expect(s).toBeGreaterThan(0);
    const trBusy = new Function("document", "trLabels", page.slice(s, page.indexOf("\n}", s) + 3) + "return trBusy;")(
      doc, () => ({ loading: "加载中…" }),
    ) as (on: boolean) => void;
    trBusy(true);
    expect(bodies[0].attrs["aria-busy"]).toBe("true");
    expect(bodies[1].attrs["class"]).toBe("card-body tr-busy");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe("加载中…");
    trBusy(false);
    expect(bodies[0].attrs["aria-busy"]).toBe("false");
    expect(bodies[1].attrs["class"]).toBe("card-body");
    expect(note.hidden).toBe(true);
    expect(note.textContent).toBe("");
    // loadTrends：busy 置位在序号之后、fetch 之前；清除在守卫之后，且只有仍持有序号的请求才清（被顶掉的
    // 旧响应绝不能清，否则会灭掉新请求刚点亮的加载态）。 / loadTrends: busy is set after the sequence and
    // before the fetch; cleared after the guard, and only by a request that still owns the sequence (a
    // displaced response never clears, or it would snuff out the newer request's loading state).
    const l = page.indexOf("function loadTrends(");
    const lbody = page.slice(l, page.indexOf("\n}", l));
    expect(lbody.indexOf("var seq = ++trendsSeq;")).toBeLessThan(lbody.indexOf("trBusy(true);"));
    expect(lbody.indexOf("trBusy(true);")).toBeLessThan(lbody.indexOf("fetch("));
    const guard = lbody.indexOf('if (seq !== trendsSeq || visibleRoute !== "route-trends") return;');
    const settle = lbody.indexOf("if (seq === trendsSeq) trBusy(false);");
    expect(guard).toBeGreaterThan(-1);
    expect(settle).toBeGreaterThan(guard);
    // catch 分支：trEmpty 之后清 busy（fetch 失败也把加载态撤掉）。 / The catch branch: busy clears after
    // trEmpty (a failed fetch withdraws the loading state too).
    const cbody = lbody.slice(lbody.indexOf(".catch(function () {"));
    expect(cbody.indexOf("trEmpty(")).toBeGreaterThan(-1);
    expect(cbody.indexOf("trBusy(false);")).toBeGreaterThan(cbody.indexOf("trEmpty("));
    // 骨架里两块 card-body 之前有 role=status 的加载提示元素，文案走隐藏 span。 / The skeleton carries a
    // role=status loading note ahead of both card-body blocks, its copy from a hidden span.
    expect(page).toContain('<p class="tr-loading" id="tr-loading-note" role="status" hidden></p>');
    expect(page).toContain('<span id="tr-loading" hidden>');
    expect(page.indexOf('id="tr-loading-note"')).toBeLessThan(page.indexOf('id="tr-daily-body"'));
  });

  it("趋势页分段控件方向键循环切换且只有选中档 tabindex=0（#1095 验收标准 3）", () => {
    const page = consolePage();
    // 骨架：30 档 tabindex=0、其余两档 -1（roving tabindex），keydown 接在 radiogroup 上。
    // / Skeleton: the 30-day button holds tabindex=0 and the other two -1 (roving tabindex), keydown wired
    // on the radiogroup.
    expect(page).toContain('data-days="30" tabindex="0"');
    expect(page).toContain('data-days="7" tabindex="-1"');
    expect(page).toContain('data-days="90" tabindex="-1"');
    expect(page).toContain('addEventListener("keydown", trRangeKey)');
    // trRangeKey 抠出来真跑（document / loadTrends 打桩）：ArrowRight 7→30→90→7 循环、ArrowLeft 反向，
    // 焦点跟到新档、preventDefault、按新档重拉；其余键不拦不拉。 / trRangeKey lifted out and actually run
    // (document / loadTrends stubbed): ArrowRight cycles 7→30→90→7 and ArrowLeft the other way, focus
    // lands on the new segment with preventDefault and the new range refetches; other keys pass through.
    const s = page.indexOf("function trRangeKey(");
    expect(s).toBeGreaterThan(0);
    const mkBtn = (days: string, checked: string) => ({
      days,
      checked,
      focused: 0,
      attrs: {} as Record<string, string>,
      getAttribute(k: string) { return k === "data-days" ? this.days : (k === "aria-checked" ? this.checked : this.attrs[k]); },
      setAttribute(k: string, v: string) { this.attrs[k] = v; },
      focus() { this.focused += 1; },
    });
    const btns = [mkBtn("7", "false"), mkBtn("30", "true"), mkBtn("90", "false")];
    const fetched: number[] = [];
    const doc = { querySelectorAll: () => btns };
    // 打桩的 loadTrends 按真函数的口径同步 aria-checked（roving 的起点是选中档）。 / The stubbed loadTrends
    // mirrors the real one's aria-checked sync (roving starts from the selected segment).
    const loadTrends = (d: number) => {
      fetched.push(d);
      for (const b of btns) b.checked = b.days === String(d) ? "true" : "false";
    };
    const trRangeKey = new Function("document", "loadTrends", page.slice(s, page.indexOf("\n}", s) + 3) + "return trRangeKey;")(doc, loadTrends) as (e: { key: string; preventDefault: () => void }) => void;
    let prevented = 0;
    const key = (k: string) => trRangeKey({ key: k, preventDefault: () => { prevented += 1; } });
    key("ArrowRight"); // 30 → 90
    expect(btns[2].focused).toBe(1);
    expect(fetched).toEqual([90]);
    expect(prevented).toBe(1);
    key("ArrowRight"); // 90 → 7（循环回头 / wraps around）
    expect(btns[0].focused).toBe(1);
    expect(fetched).toEqual([90, 7]);
    key("ArrowRight"); // 7 → 30
    expect(fetched).toEqual([90, 7, 30]);
    key("ArrowLeft"); // 30 → 7
    expect(fetched).toEqual([90, 7, 30, 7]);
    expect(btns[0].focused).toBe(2);
    key("j");
    key("ArrowUp");
    expect(fetched).toEqual([90, 7, 30, 7]);
    expect(prevented).toBe(4);
  });

  it("趋势页环比：箭头跟数值正负、颜色跟好坏、完整句进 title 与 aria-label（#1112 验收标准 1），前窗没有可比数据写无前期数据（#1156）", () => {
    const page = consolePage();
    // trCard 连同真的 trValue / trDeltaText / trAmount / trSentence 一起抠出来真跑（document 打桩）：
    // 箭头跟 value − prev 的正负（涨 i-up、跌 i-down、持平写「—」），class 跟 better（变好 trend-up 绿、
    // 变差 trend-down 红、持平或取不到 trend-flat 中性），完整句（较前 N 天 方向 数值，好坏）进 title 与
    // aria-label；value 是数而 prev 取不到（前窗没有可比数据）时只写「无前期数据」。 / trCard lifted out with
    // the real trValue / trDeltaText / trAmount / trSentence and run (document stubbed): the arrow follows
    // value − prev's sign (up i-up, down i-down, tied reads "—"), the class follows better (better trend-up
    // green, worse trend-down red, tied or unknown trend-flat neutral), the full sentence (vs-previous-N-days
    // direction amount, verdict) goes into title and aria-label, and a numeric value with an unknown prev
    // (nothing comparable in the previous window) reads only "no prior data".
    const lift = (name: string) => {
      const at = page.indexOf("function " + name + "(");
      expect(at).toBeGreaterThan(0);
      return page.slice(at, page.indexOf("\n}", at) + 3);
    };
    type Kid = { className?: string; textContent?: string; icon?: string };
    class FakeEl {
      kids: Kid[] = [];
      attrs: Record<string, string> = {};
      className = "";
      private text = "";
      get textContent(): string { return this.text; }
      // 真实 DOM 的 textContent = "" 会清空子节点，桩照做——重画场景靠它清掉上一次的环比子节点。
      // / The real DOM's textContent = "" empties the children too, and so does the stub — the redraw
      // scenario relies on it to drop the previous delta's children.
      set textContent(v: string) { this.text = v; if (v === "") this.kids = []; }
      appendChild(c: Kid): void { this.kids.push(c); }
      setAttribute(k: string, v: string): void { this.attrs[k] = v; }
      removeAttribute(k: string): void { delete this.attrs[k]; }
    }
    const make = () => {
      const els: Record<string, FakeEl> = {};
      const el = (id: string): FakeEl => (els[id] = els[id] || new FakeEl());
      const doc = {
        getElementById: (id: string) => el(id),
        createElement: () => ({ className: "", textContent: "" }),
        createTextNode: (t: string) => ({ textContent: t }),
      };
      const trCard = new Function(
        "document", "icon", "trSpark",
        lift("trValue") + "\n" + lift("trDeltaText") + "\n" + lift("trAmount") + "\n" + lift("trSentence") + "\n" + lift("trCard") + "\nreturn trCard;",
      )(
        doc,
        (n: string) => ({ icon: n }),
        () => ({}),
      ) as (L: Record<string, string>, c: { key: string; value: number | null; prev: number | null; better: boolean | null; spark: number[] }, days: number) => void;
      return { trCard, el };
    };
    const L = {
      ctx: "较前 {n} 天", pct: "%", count: "个", issues: "个", pt: "个百分点",
      better: "变好", worse: "变差", noprev: "无前期数据", dirUp: "增加", dirDown: "减少", dirFlat: "持平",
      full: "较前 {n} 天{dir} {v}", fullVerdict: "，{verdict}",
    };
    // 越低越好的指标（人工介入）数值下降：↓ 绿——i-down + trend-up，sr-only 变好，
    // 完整句「较前 7 天减少 347 个，变好」。 / A lower-is-better metric (interventions) falling: down in
    // green — i-down + trend-up, the sr-only "better", the full sentence reading "fewer … , better".
    const a = make();
    a.trCard(L, { key: "interventions", value: 180, prev: 527, better: true, spark: [] }, 7);
    const fewer = a.el("tr-delta-interventions");
    expect(fewer.className).toBe("kpi-delta trend-up");
    expect(fewer.kids[0]).toEqual({ icon: "i-down" });
    expect(fewer.kids[1]).toEqual({ className: "sr-only", textContent: "变好" });
    expect(fewer.kids[2].textContent).toContain("−347 个");
    expect(fewer.attrs["title"]).toBe("较前 7 天减少 347 个，变好");
    expect(fewer.attrs["aria-label"]).toBe("较前 7 天减少 347 个，变好");
    // 越高越好的指标（合并的 PR）数值下降：↓ 红——i-down + trend-down，sr-only 变差。 / A higher-is-better
    // metric (merged PRs) falling: down in red — i-down + trend-down, the sr-only "worse".
    const b = make();
    b.trCard(L, { key: "merged", value: 5, prev: 8, better: false, spark: [] }, 30);
    const down = b.el("tr-delta-merged");
    expect(down.className).toBe("kpi-delta trend-down");
    expect(down.kids[0]).toEqual({ icon: "i-down" });
    expect(down.kids[1]).toEqual({ className: "sr-only", textContent: "变差" });
    expect(down.attrs["title"]).toBe("较前 30 天减少 3 个，变差");
    // 持平：写「—」不加箭头，中性 trend-flat，无数值、无 sr-only，完整句「较前 7 天持平」。 / Tied: the "—"
    // text, no arrow, neutral trend-flat, no amount, no sr-only word, the full sentence reading "unchanged".
    const c = make();
    c.trCard(L, { key: "merged", value: 5, prev: 5, better: null, spark: [] }, 7);
    const flat = c.el("tr-delta-merged");
    expect(flat.className).toBe("kpi-delta trend-flat");
    expect(flat.kids).toHaveLength(2);
    expect(flat.kids[0].textContent).toBe("—");
    expect(flat.kids[1].textContent).toBe(" 较前 7 天");
    expect(flat.attrs["title"]).toBe("较前 7 天持平");
    // better 取不到但有差值（防御）：数值照显、中性色、无 sr-only，完整句不带好坏。 / better unknown with a
    // real diff (defensive): the amount still shows, neutral class, no sr-only word, sentence without a verdict.
    const d = make();
    d.trCard(L, { key: "merged", value: 5, prev: 3, better: null, spark: [] }, 30);
    const noVerdict = d.el("tr-delta-merged");
    expect(noVerdict.className).toBe("kpi-delta trend-flat");
    expect(noVerdict.kids[0]).toEqual({ icon: "i-up" });
    expect(noVerdict.kids[1].textContent).toContain("+2 个");
    expect(noVerdict.attrs["aria-label"]).toBe("较前 30 天增加 2 个");
    // 英文模板同一条路径：完整句「vs previous 7 days: down 347, better」。 / The English template rides the
    // same path: the full sentence "vs previous 7 days: down 347, better".
    const en = make();
    en.trCard({ ...L, ctx: "vs previous {n} days", issues: "", better: "Better", worse: "Worse", dirUp: "up", dirDown: "down", dirFlat: "unchanged", full: "vs previous {n} days: {dir} {v}", fullVerdict: ", {verdict}" }, { key: "interventions", value: 180, prev: 527, better: true, spark: [] }, 7);
    expect(en.el("tr-delta-interventions").attrs["title"]).toBe("vs previous 7 days: down 347, Better");
    // 回滚率卡（#1320）走同一条比率分支：值 0.25 画成 25%，差值 −0.25 用百分点（「−25 个百分点」）不套 %；
    // 越低越好且降了 → i-down + trend-up + sr-only 变好，完整句「较前 7 天减少 25 个百分点，变好」。
    // / The revert card (#1320) rides the same ratio branch: value 0.25 draws as 25%, the −0.25 diff in
    // percentage points ("−25 个百分点"), never "%"; lower is better and it fell → i-down + trend-up with the
    // sr-only "better", the full sentence "较前 7 天减少 25 个百分点，变好".
    const r = make();
    r.trCard(L, { key: "revert", value: 0.25, prev: 0.5, better: true, spark: [] }, 7);
    expect(r.el("tr-val-revert").textContent).toBe("25");
    expect(r.el("tr-unit-revert").textContent).toBe("%");
    const rv = r.el("tr-delta-revert");
    expect(rv.className).toBe("kpi-delta trend-up");
    expect(rv.kids[0]).toEqual({ icon: "i-down" });
    expect(rv.kids[1]).toEqual({ className: "sr-only", textContent: "变好" });
    expect(rv.kids[2].textContent).toContain("−25 个百分点");
    expect(rv.attrs["title"]).toBe("较前 7 天减少 25 个百分点，变好");
    // 同一元素重画成「前窗没有可比数据」（value 是数、prev null，#1156）：环比行只写「无前期数据」——
    // 没有箭头与好坏色（class 保持中性 kpi-delta）、没有 sr-only 方向，title 与 aria-label 同写这句，
    // 上次的环比子节点一并清掉。 / The same element redrawn with nothing comparable in the previous window
    // (a numeric value, null prev, #1156): the delta row reads only "no prior data" — no arrow or good/bad
    // color (the class stays the neutral kpi-delta), no sr-only direction, the same words in title and
    // aria-label, and the previous delta's children are cleared along the way.
    b.trCard(L, { key: "merged", value: 5, prev: null, better: null, spark: [] }, 30);
    expect(down.className).toBe("kpi-delta");
    expect(down.kids).toHaveLength(0);
    expect(down.textContent).toBe("无前期数据");
    expect(down.attrs["title"]).toBe("无前期数据");
    expect(down.attrs["aria-label"]).toBe("无前期数据");
    expect(Object.keys(down.attrs)).toHaveLength(2);
    // value 也取不到（如中位周期两边都没有样本）：整行照旧留空，title / aria-label 清掉。
    // / With the value unknown too (say a median cycle without samples on either side): the row empties as
    // before and the title / aria-label are cleared.
    b.trCard(L, { key: "cycle", value: null, prev: null, better: null, spark: [] }, 30);
    const empty = b.el("tr-delta-cycle");
    expect(empty.className).toBe("kpi-delta");
    expect(empty.kids).toHaveLength(0);
    expect(empty.textContent).toBe("");
    expect(Object.keys(empty.attrs)).toHaveLength(0);
  });

  it("趋势页失败原因图上方右侧有五类图例，trSpark 的孤立单点画成 r=1.5 的圆点（#1095 验收标准 2）", () => {
    const page = consolePage();
    // 图例在失败原因图之前、靠右（§5：图例写在图上方右侧），五个色块类齐全。 / The legend sits before the
    // failure chart, right-aligned (§5: legends go above the figure at the right), all five swatch classes in.
    const legend = page.indexOf('class="tr-legend tr-legend-end"');
    expect(legend).toBeGreaterThan(-1);
    expect(legend).toBeLessThan(page.indexOf('id="tr-fail-chart"'));
    for (const c of ["tr-sw-1", "tr-sw-2", "tr-sw-3", "tr-sw-4", "tr-sw-5"]) expect(page).toContain(c);
    // trSpark 抠出来真跑（document.createElementNS 打桩）：[null, 3, null] 的中间孤立点画成一个 r=1.5 的
    // circle，不丢点；连续段照旧走 polyline。 / trSpark lifted out and actually run
    // (document.createElementNS stubbed): [null, 3, null]'s isolated middle point draws as one circle at
    // r=1.5 instead of being dropped; contiguous runs still go through polyline.
    const s = page.indexOf("function trSpark(");
    expect(s).toBeGreaterThan(0);
    const created: { tag: string; attrs: Record<string, string> }[] = [];
    const doc = {
      createElementNS: (_ns: string, tag: string) => {
        const el: { tag: string; attrs: Record<string, string>; kids: unknown[]; setAttribute: (k: string, v: string) => void; appendChild: (c: unknown) => void } = {
          tag,
          attrs: {},
          kids: [],
          setAttribute(k: string, v: string) { this.attrs[k] = v; },
          appendChild(c: unknown) { this.kids.push(c); },
        };
        created.push(el);
        return el;
      },
    };
    const trSpark = new Function("document", "SVGNS", page.slice(s, page.indexOf("\n}", s) + 3) + "return trSpark;")(
      doc, "http://www.w3.org/2000/svg",
    ) as (vals: (number | null)[]) => unknown;
    trSpark([null, 3, null]);
    let circles = created.filter((e) => e.tag === "circle");
    expect(circles).toHaveLength(1);
    expect(circles[0].attrs["r"]).toBe("1.5");
    expect(created.some((e) => e.tag === "polyline")).toBe(false);
    // 末尾孤立点同样画圆点、前面的连续段走折线。 / A trailing isolated point draws a dot too while the run
    // before it stays a polyline.
    created.length = 0;
    trSpark([1, 2, null, 3]);
    expect(created.filter((e) => e.tag === "circle")).toHaveLength(1);
    expect(created.filter((e) => e.tag === "polyline")).toHaveLength(1);
  });

  it("趋势两张图在容器很窄（0 < W < 182）时不出负的 width/height，浏览器 console 无报错（#1291）", () => {
    const page = consolePage();
    // 从页面字符串切函数真跑（document.createElementNS 打桩，建出的元素收进 created）；trFailChart 依赖
    // trMd，trDailyChart 还依赖 trTicks，一起切出来。 / Cut the functions out of the page string and run
    // them for real (document.createElementNS stubbed, created elements collected); trFailChart needs trMd
    // and trDailyChart also needs trTicks, so their sources come along.
    const grab = (name: string) => {
      const at = page.indexOf("function " + name + "(");
      expect(at).toBeGreaterThan(0);
      return page.slice(at, page.indexOf("\n}", at) + 3);
    };
    const created: { tag: string; attrs: Record<string, string> }[] = [];
    const doc = {
      createElementNS: (_ns: string, tag: string) => {
        const el: { tag: string; attrs: Record<string, string>; kids: unknown[]; setAttribute: (k: string, v: string) => void; appendChild: (c: unknown) => void } = {
          tag,
          attrs: {},
          kids: [],
          setAttribute(k: string, v: string) { this.attrs[k] = v; },
          appendChild(c: unknown) { this.kids.push(c); },
        };
        created.push(el);
        return el;
      },
    };
    const L = {
      failAria: "每周失败原因", partial: "（不满一周）",
      cats: { gate: "门槛", review: "审查", limit: "限额", transient: "断连", other: "其他" },
      dailyAria: "最近 {n} 天每天合并与失败数",
    };
    const weeks = [{ week: "2026-12-21", gate: 3, review: 1, limit: 0, transient: 2, other: 1 }];
    const daily = [{ date: "2026-12-29", merged: 2, failures: 1 }];
    const trFailChart = new Function("document", "SVGNS", grab("trMd") + "\n" + grab("trFailChart") + "\nreturn trFailChart;")(
      doc, "http://www.w3.org/2000/svg",
    ) as (L: Record<string, unknown>, weeks: Record<string, unknown>[], W: number) => unknown;
    const trDailyChart = new Function("document", "SVGNS", grab("trMd") + "\n" + grab("trTicks") + "\n" + grab("trDailyChart") + "\nreturn trDailyChart;")(
      doc, "http://www.w3.org/2000/svg",
    ) as (L: Record<string, unknown>, days: number, daily: Record<string, unknown>[], W: number) => unknown;
    // W=0 本来就退 760（无负数），真正出负数的是 0 < W < 182，用 100 和 181 夹住；两张图都要过一遍。
    // / W=0 already falls back to 760 (no negatives); the real negatives live in 0 < W < 182, so 100 and
    // 181 bracket them, and both charts get checked.
    for (const W of [0, 100, 181]) {
      created.length = 0;
      trFailChart(L, weeks, W);
      expect(created.filter((e) => e.tag === "rect").length).toBeGreaterThan(0);
      trDailyChart(L, 7, daily, W);
      // 每个元素的 width / height 属性 parseFloat 后不小于 0，也不能是 toFixed 的「-0.0」。
      // / Every element's width / height attribute parses to at least 0 and is never the toFixed "-0.0".
      for (const el of created) {
        for (const k of ["width", "height"]) {
          if (!(k in el.attrs)) continue;
          expect(parseFloat(el.attrs[k])).toBeGreaterThanOrEqual(0);
          expect(el.attrs[k]).not.toBe("-0.0");
        }
      }
    }
  });

  it("趋势每日产出图 x 轴刻度在窄屏互不重叠、宽屏（1440）刻度不变（#1294）", () => {
    const page = consolePage();
    // 从页面字符串切 trMd + trTicks + trDailyChart 真跑（document.createElementNS 打桩，建出的元素收进
    // created）；x 轴标签取 tag=text 且 y=H-8=212 的元素——纵轴刻度的 y 是 Y(v)+4，撞不上这个值。
    // / Cut trMd + trTicks + trDailyChart out of the page string and run them for real (createElementNS
    // stubbed, created elements collected); x-axis labels are tag=text elements with y=H-8=212 — the y-axis
    // ticks sit at Y(v)+4 and never hit that value.
    const grab = (name: string) => {
      const at = page.indexOf("function " + name + "(");
      expect(at).toBeGreaterThan(0);
      return page.slice(at, page.indexOf("\n}", at) + 3);
    };
    const created: { tag: string; attrs: Record<string, string>; textContent?: string }[] = [];
    const doc = {
      createElementNS: (_ns: string, tag: string) => {
        const el: { tag: string; attrs: Record<string, string>; kids: unknown[]; textContent?: string; setAttribute: (k: string, v: string) => void; appendChild: (c: unknown) => void } = {
          tag,
          attrs: {},
          kids: [],
          setAttribute(k: string, v: string) { this.attrs[k] = v; },
          appendChild(c: unknown) { this.kids.push(c); },
        };
        created.push(el);
        return el;
      },
    };
    // 30 / 90 条 daily，最后一天 2026-12-30（对齐议题里 30 天档 12/26 与 12/30、90 天档 12/16 与 12/30 的重叠）。
    // / 30 / 90 daily rows ending 2026-12-30 (matching the issue's overlapping pairs: 12/26 & 12/30 at 30 days,
    // 12/16 & 12/30 at 90 days).
    const mkDaily = (n: number) => {
      const arr: { date: string; merged: number; failures: number }[] = [];
      for (let i = n - 1; i >= 0; i--) {
        const d = new Date(Date.UTC(2026, 11, 30) - i * 86400000);
        arr.push({ date: d.toISOString().slice(0, 10), merged: 1, failures: 0 });
      }
      return arr;
    };
    const trDailyChart = new Function("document", "SVGNS", grab("trMd") + "\n" + grab("trTicks") + "\n" + grab("trDailyChart") + "\nreturn trDailyChart;")(
      doc, "http://www.w3.org/2000/svg",
    ) as (L: Record<string, unknown>, days: number, daily: Record<string, unknown>[], W: number) => unknown;
    const L = { dailyAria: "最近 {n} 天每天合并与失败数" };
    // 标签宽按 7px/字估（12px 字号，测试环境没有 getBBox），按 text-anchor 换算成占用的区间。
    // / Label widths estimate at 7px per character (12px font, no getBBox in tests) and convert to occupied
    // intervals via text-anchor.
    const labels = () => created
      .filter((e) => e.tag === "text" && e.attrs.y === "212")
      .map((e) => ({ x: parseFloat(e.attrs.x), anchor: e.attrs["text-anchor"], text: e.textContent ?? "" }))
      .sort((a, b) => a.x - b.x);
    const checkNoOverlap = () => {
      const ls = labels();
      expect(ls.length).toBeGreaterThan(0);
      let prevRight = -Infinity;
      for (const lab of ls) {
        const w = lab.text.length * 7;
        let left: number;
        let right: number;
        if (lab.anchor === "start") {
          left = lab.x;
          right = lab.x + w;
        } else if (lab.anchor === "end") {
          left = lab.x - w;
          right = lab.x;
        } else {
          left = lab.x - w / 2;
          right = lab.x + w / 2;
        }
        expect(left).toBeGreaterThan(prevRight);
        prevRight = right;
      }
      return ls;
    };
    // 340 / 390（390 视口下卡片内容宽比视口还小，340 更苛刻）与 768（议题点名的三档宽度），30 天与 90 天
    // 档都要过；最后一个标签永远是最后一天。 / 340 / 390 (at a 390 viewport the card's content box is
    // narrower still, so 340 is the harsher case) and 768 (the three widths the issue names), both 30- and
    // 90-day; the last label is always the final day.
    for (const W of [340, 390, 768]) {
      for (const days of [30, 90]) {
        created.length = 0;
        trDailyChart(L, days, mkDaily(days), W);
        const ls = checkNoOverlap();
        expect(ls[ls.length - 1].text).toBe("12/30");
      }
    }
    // 宽屏 1440 的 30 天档刻度不变：索引 [0,5,10,15,20,25,29] 对应的日期。
    // / The 30-day ticks at a wide 1440 stay as before: the dates at indices [0,5,10,15,20,25,29].
    created.length = 0;
    trDailyChart(L, 30, mkDaily(30), 1440);
    expect(labels().map((l) => l.text)).toEqual(["12/1", "12/6", "12/11", "12/16", "12/21", "12/26", "12/30"]);
  });

  it("议题时间轴刻度按可用宽度取间隔：窄屏相邻标签占宽区间互不相交、0 刻度保留，宽屏（1440）序列不变（#1297）", () => {
    const page = consolePage();
    // 从页面字符串切出顶层 tlTickLabel / tlTicks / tlTextW 与 TICK_STEPS 真跑（drawTimeline 依赖 DOM，纯函数
    // 不用）；中英两套单位分别注入（隐藏 span 的值：zh 天 / 小时 / 分 / 秒，en d / h / m / s）。
    // / Cut the top-level tlTickLabel / tlTicks / tlTextW and TICK_STEPS out of the page string and run them
    // for real (drawTimeline needs a DOM, the pure functions don't); Chinese and English unit sets injected
    // separately (the hidden spans read: zh 天 / 小时 / 分 / 秒, en d / h / m / s).
    const grab = (name: string) => {
      const at = page.indexOf("function " + name + "(");
      expect(at).toBeGreaterThan(0);
      return page.slice(at, page.indexOf("\n}", at) + 3);
    };
    const tsAt = page.indexOf("var TICK_STEPS = ");
    expect(tsAt).toBeGreaterThan(0);
    const TICK_STEPS = new Function(
      "return " + page.slice(tsAt + "var TICK_STEPS = ".length, page.indexOf(";", tsAt)) + ";",
    )() as number[];
    expect(TICK_STEPS.length).toBe(11);
    const tlTextW = new Function(grab("tlTextW") + "\nreturn tlTextW;")() as (t: string) => number;
    const mk = (units: Record<string, string>) =>
      new Function("UNITS", "TICK_STEPS", "tlTextW", grab("tlTickLabel") + "\n" + grab("tlTicks") + "\nreturn tlTicks;")(
        units, TICK_STEPS, tlTextW,
      ) as (minMs: number, maxMs: number, spanW: number, trackX: number) => { ms: number; x: number; anchor: string; text: string }[];
    const zh = mk({ h: "小时", m: "分", s: "秒", d: "天" });
    const en = mk({ h: "h", m: "m", s: "s", d: "d" });
    // 占宽区间按 text-anchor 换算（tlTextW 估宽）：相邻区间不相交，首刻度是 0、start 锚。
    // / Occupied intervals converted by text-anchor (tlTextW widths): adjacent intervals disjoint, the first
    // tick at 0 with the start anchor.
    type Tick = ReturnType<typeof zh>;
    const check = (ticks: Tick) => {
      expect(ticks.length).toBeGreaterThan(0);
      expect(ticks[0].ms).toBe(0);
      expect(ticks[0].anchor).toBe("start");
      let prevRight = -Infinity;
      for (const t of ticks) {
        const w = tlTextW(t.text);
        const left = t.anchor === "start" ? t.x : t.anchor === "end" ? t.x - w : t.x - w / 2;
        expect(left).toBeGreaterThan(prevRight);
        prevRight = left + w;
      }
    };
    const texts = (ticks: Tick) => ticks.map((t) => t.text);
    const TRACK_X = 96;
    // 跨度复现议题点名的重叠（2.5 天的「1 天」/「2 天」）加短轴（90 分、6 小时）；宽度 72（SPAN_W 下限）、
    // 76（390 视口）、608（768 视口），中英都要过。 / Spans reproduce the issue's overlap (2.5 d's "1 天" vs
    // "2 天") plus short axes (90 min, 6 h); widths 72 (the SPAN_W floor), 76 (a 390 viewport), 608 (768),
    // both languages.
    for (const spanW of [72, 76, 608]) {
      for (const spanMs of [2.5 * 86400000, 90 * 60000, 6 * 3600000]) {
        check(zh(0, spanMs, spanW, TRACK_X));
        check(en(0, spanMs, spanW, TRACK_X));
      }
    }
    // 窄屏 2.5 天不再同时出现「1 天」和「2 天」（390 宽下旧行为两者相撞）：留 0 和「2 天」，中间的丢掉。
    // / At a narrow width a 2.5 d span no longer shows "1 天" and "2 天" together (they collided at 390
    // before): 0 and "2 天" stay, the middle one drops.
    expect(texts(zh(0, 2.5 * 86400000, 76, TRACK_X))).toEqual(["0 分", "2 天"]);
    expect(texts(en(0, 2.5 * 86400000, 76, TRACK_X))).toEqual(["0 m", "2 d"]);
    // 宽屏序列不变：2.5 天在 1440（SPAN_W≈1184）与 768（SPAN_W≈608）仍是旧算法的 12 小时档 6 刻度（中英）。
    // / Wide-screen sequences unchanged: a 2.5 d span keeps the old algorithm's 12-hour tier with 6 ticks at
    // 1440 (SPAN_W≈1184) and 768 (SPAN_W≈608), both languages.
    const wide25 = ["0 分", "12 小时", "1 天", "1 天 12 小时", "2 天", "2 天 12 小时"];
    expect(texts(zh(0, 2.5 * 86400000, 1184, TRACK_X))).toEqual(wide25);
    expect(texts(en(0, 2.5 * 86400000, 1184, TRACK_X))).toEqual(["0 m", "12 h", "1 d", "1 d 12 h", "2 d", "2 d 12 h"]);
    expect(texts(zh(0, 2.5 * 86400000, 608, TRACK_X))).toEqual(wide25);
    // 短轴与长轴（走 >6 格翻倍老规则的 40 天）在 1440 也照旧。 / Short axes and long ones (40 days through
    // the old >6-tile doubling rule) stay the same at 1440 too.
    expect(texts(zh(0, 90 * 60000, 1184, TRACK_X))).toEqual(["0 分", "30 分", "1 小时", "1 小时 30 分"]);
    expect(texts(zh(0, 6 * 3600000, 1184, TRACK_X))).toEqual(["0 分", "2 小时", "4 小时", "6 小时"]);
    expect(texts(zh(0, 40 * 86400000, 1184, TRACK_X))).toEqual(["0 分", "8 天", "16 天", "24 天", "32 天", "40 天"]);
  });

  it("趋势页失败分支的空状态标题是「趋势数据暂不可用」，无数据分支仍是「趋势还没有数据」（#1095 验收标准 2）", () => {
    const page = consolePage();
    const s = page.indexOf("function trEmpty(");
    expect(s).toBeGreaterThan(0);
    const run = (fail: boolean) => {
      const els: Record<string, { hidden: boolean; textContent: string }> = {};
      const doc = { getElementById: (id: string) => (els[id] = els[id] || { hidden: true, textContent: "" }) };
      const L = {
        emptyFail: "趋势数据拿不到，稍后再试。", emptyNone: "最近 {n} 天还没有合并或失败记录。",
        titleFail: "趋势数据暂不可用", titleNone: "趋势还没有数据",
      };
      const trEmpty = new Function("document", page.slice(s, page.indexOf("\n}", s) + 3) + "return trEmpty;")(doc) as (L: Record<string, string>, fail: boolean, days: number) => void;
      trEmpty(L, fail, 30);
      return els;
    };
    const fail = run(true);
    expect(fail["tr-empty-title"].textContent).toBe("趋势数据暂不可用");
    expect(fail["tr-empty-why"].textContent).toContain("趋势数据拿不到");
    const none = run(false);
    expect(none["tr-empty-title"].textContent).toBe("趋势还没有数据");
    expect(none["tr-empty-why"].textContent).toContain("30");
    // renderTrends 的无数据分支也写标题：两条路径共用同一个元素。 / renderTrends's no-data branch writes the
    // title too: both paths share the one element.
    const r = page.indexOf("function renderTrends(");
    expect(page.slice(r, page.indexOf("\n}", r))).toContain("textContent = L.titleNone");
    // 骨架：标题元素带 id，两个标题的文案走隐藏 span。 / Skeleton: the title element carries an id and both
    // titles' copy rides hidden spans.
    expect(page).toContain('<b id="tr-empty-title">');
    expect(page).toContain('<span id="tr-title-fail" hidden>趋势数据暂不可用</span>');
    expect(page).toContain('<span id="tr-title-none" hidden>趋势还没有数据</span>');
  });

  it("英文页面：横幅、骨架、议题页和命令面板文案用英文（#1006）", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain("Controller offline");
      expect(page).toContain("Data may be stale");
      expect(page).toContain("No snapshot arrived");
      expect(page).toContain("Loading");
      expect(page).toContain("Keyboard shortcuts");
      expect(page).toContain("Command palette");
      expect(page).toContain("Search pages and issues");
      expect(page).toContain("Location");
      expect(page).toContain("Title");
      // 横幅标题赋值与「没有记录」、队列卡片空状态（#1024）的英文文案。 / The English copy for the banner-title
      // assignment and "no record", plus the queue card's empty state (#1024).
      expect(page).toContain("no record");
      expect(page).toContain("Data is from the snapshot");
      expect(page).toContain("No queue snapshot yet, or the queue file is unreadable");
      expect(page).toContain("This issue isn&#39;t in the current queue");
      expect(page).toContain("Try: check the scope in .sandcastle/only.txt");
      // 时间线（#1030 验收标准 3）：卡片标题、数据表、泳道名与重试的英文文案。 / The timeline (acceptance 3 on
      // #1030): the card title, the data table, lane names, and retry copy in English.
      expect(page).toContain(">Timeline</h2>");
      expect(page).toContain("Expand data table");
      expect(page).toContain("Issue timeline: seven lanes, earliest to latest across");
      expect(page).toContain(">Implement</span>");
      expect(page).toContain(">PR acceptance</span>");
      // #1178：「第 {n} 次」退场，恢复后缀与表头「段」的英文文案顶上。 / From #1178 "attempt {n}" is gone,
      // replaced by the resumed suffix and the "Segment" header in English.
      expect(page).toContain('id="tl-resumed" hidden> (resumed)</span>');
      expect(page).toContain('id="h-tl-att" hidden>Segment</span>');
      expect(page).not.toContain("attempt {n}");
      expect(page).toContain(">{n} runs</span>");
      // 时间线 #1046：刻度单位「天」的英文隐藏 span。 / Timeline #1046: the English hidden span for the
      // "day" tick unit.
      expect(page).toContain('<span id="u-d" hidden>d</span>');
      // 日志尾部（#1031 验收标准 2）：标题尾段、暂停跟随、新行浮条与已清理的英文文案。 / The log tail
      // (acceptance 2 on #1031): the title tail, following paused, the new-lines bar, and pruned copy in English.
      expect(page).toContain("log tail, 200 lines · redacted");
      expect(page).toContain("Following paused");
      expect(page).toContain("↓ {n} new lines");
      expect(page).toContain("Log pruned");
      // 依赖图（#1067）：下拉 aria、表格 summary、空状态与整图 aria 的英文文案。 / The deps graph (#1067): English
      // copy for the dropdown aria, the table summary, the empty state and the whole-figure aria.
      expect(page).toContain("Filter by parent issue");
      expect(page).toContain("View dependencies as a table");
      expect(page).toContain("No issues yet");
      expect(page).toContain("Fetch failed");
      // 整图 aria 拆成三片段（#1208）：n 与 m 各自判英文单复数。 / The whole-figure aria splits into three
      // fragments (#1208): n and m each judge their own English plural.
      expect(page).toContain('<span id="dp-aria-pre" hidden>Dependency graph: </span>');
      expect(page).toContain('<span id="dp-aria-n" hidden>{n} issues</span>');
      expect(page).toContain('<span id="dp-aria-m" hidden>, {m} dependencies</span>');
      expect(page).toContain('<span id="dp-all" hidden>All</span>');
      expect(page).toContain('<span id="dp-st-action" hidden>Needs action</span>');
      expect(page).toContain('<span id="dp-st-blocked" hidden>Blocked</span>');
      expect(page).toContain('<span id="dp-st-queued" hidden>Queued</span>');
      // 评审 #1084：拉取时刻两态与图例两种连线的英文文案。 / Review #1084: the English copy for both fetchedAt
      // states and the legend's two line samples.
      expect(page).toContain('<span id="dp-fetched" hidden>Fetched at {t}</span>');
      expect(page).toContain('<span id="dp-fetched-fail" hidden>Last succeeded at {t}</span>');
      expect(page).toContain("Solid arrow: Blocked by");
      expect(page).toContain("Dashed line: Parent");
      // 趋势页（#1034）：标题、五张卡、分段控件三档、图例、环比尾段、结论句模板与空状态两种原因的英文文案。
      // / The trends page (#1034): the title, the five cards, the three range buttons, the legend, the delta's
      // tail, the verdict template and both empty-state reasons in English.
      expect(page).toContain("<h1>Trends</h1>");
      expect(page).toContain("Merged PRs");
      expect(page).toContain("Median cycle");
      expect(page).toContain("First-pass rate");
      expect(page).toContain("Issues needing a human");
      expect(page).toContain("Revert rate");
      expect(page).not.toContain("Human interventions");
      expect(page).toContain('<span id="tr-u-issues" hidden></span>');
      expect(page).toContain("Daily output");
      expect(page).toContain("Failure causes");
      expect(page).toContain('<span id="tr-ctx" hidden>vs previous {n} days</span>');
      expect(page).toContain("Time range");
      expect(page).toContain(">7 days</button>");
      expect(page).toContain(">30 days</button>");
      expect(page).toContain(">90 days</button>");
      expect(page).toContain("Daily merged PRs and anomalies over the last {n} days; the data table is below");
      expect(page).toContain("Failure causes stacked by week; the data table is below");
      expect(page).toContain("are the largest share ({p}%)");
      expect(page).toContain("No merges or failures in the last {n} days");
      expect(page).toContain("Trends data is unavailable; try again later");
      expect(page).toContain('<span id="tr-partial" hidden> (partial)</span>');
      // 收尾 #1095：加载中、空状态两个标题、失败图例五类与环比 sr-only 变好 / 变差的英文文案。
      // / Wrap-up #1095: English copy for loading, both empty-state titles, the failure legend's five
      // classes and the delta's sr-only better / worse.
      expect(page).toContain('<span id="tr-loading" hidden>Loading…</span>');
      expect(page).toContain('<span id="tr-title-none" hidden>No trends data yet</span>');
      expect(page).toContain('<span id="tr-title-fail" hidden>Trends unavailable</span>');
      expect(page).toContain('<span id="tr-better" hidden>Better</span>');
      expect(page).toContain('<span id="tr-worse" hidden>Worse</span>');
      // #1156：「无前期数据」的英文文案。 / #1156: the "no prior data" copy in English.
      expect(page).toContain('<span id="tr-noprev" hidden>no prior data</span>');
      // #1112：异常事件改名、两处口径提示、环比方向三档与完整句模板的英文文案；#1156 改掉两处口径的英文。
      // / #1112: the anomalies rename, the two definition hints, and the delta's three direction words and
      // full-sentence templates in English; #1156 rewords both hints.
      expect(page).toContain('<span id="tr-h-failures" hidden>Anomalies</span>');
      expect(page).toContain("Anomalies (dashed)");
      // #1210：介入卡的英文口径提示同步改（等人合并与 policy 阻断都不算）。 / #1210: the interventions card's
      // English hint follows (neither a merge wait nor a policy block counts).
      expect(page).toContain("Issues a human had to step into within the window (stuck, a failed rebase / merge left to a human, decided in the console; awaiting a merge or a policy block does not count; each issue once)");
      expect(page).toContain("One record per gate rejection, review send-back, transient retry, or limit hit; a PR left for review at landing, a policy block, or awaiting merge does not count (a failed rebase or merge left for a human does), and retries of the same issue count separately");
      expect(page).toContain('<span id="tr-dir-up" hidden>up</span>');
      expect(page).toContain('<span id="tr-dir-down" hidden>down</span>');
      expect(page).toContain('<span id="tr-dir-flat" hidden>unchanged</span>');
      expect(page).toContain('<span id="tr-full" hidden>vs previous {n} days: {dir} {v}</span>');
      expect(page).toContain('<span id="tr-full-verdict" hidden>, {verdict}</span>');
      expect(page).toContain("></span>Gate</span>");
      expect(page).toContain("></span>Other</span>");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("内联脚本能整体解析：模板串转义没写坏（new Function 只编译不执行）", () => {
    const page = consolePage();
    // 遍历全部 <script>…</script> 逐段编译：head 的主题脚本和主脚本都要查，只取第一个会漏掉其余。
    // Walk every <script>…</script> and compile each: the head theme script and the main script both get checked —
    // taking only the first would skip the rest.
    const bodies: string[] = [];
    let from = 0;
    for (;;) {
      const start = page.indexOf("<script>", from);
      if (start < 0) break;
      const end = page.indexOf("</script>", start);
      expect(end).toBeGreaterThan(start);
      bodies.push(page.slice(start + "<script>".length, end));
      from = end + "</script>".length;
    }
    // head 主题脚本 + 主脚本，至少两段。 / The head theme script plus the main script: at least two blocks.
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    // 模板串里 ${ 与反引号的转义写错只会在这里炸成语法错误。 / A mis-escaped ${ or backtick in the template
    // string only blows up here as a syntax error.
    for (const body of bodies) expect(() => new Function(body)).not.toThrow();
  });

  it("实际绑定的地址就是 127.0.0.1（listen 改绑别处会打红，#682 验收标准 1）", async () => {
    const c = await started();
    expect(c.host).toBe("127.0.0.1");
    expect(c.url).toContain(`http://${c.host}:${c.port}/`);
  });

  it("Host 头指向别处回 403（DNS rebinding 防线），在鉴权之前", async () => {
    const c = await started();
    const noAuth = await rawGet(c.port, "/", "evil.example:80");
    expect(noAuth.status).toBe(403);
    const token = new URL(c.url).searchParams.get("token")!;
    const withAuth = await rawGet(c.port, `/?token=${token}`, "evil.example:80");
    expect(withAuth.status).toBe(403);
  });

  it("畸形请求路径回 400，服务不崩：之后正常请求照常放行", async () => {
    const c = await started();
    const bad = await rawGet(c.port, "//[", `127.0.0.1:${c.port}`, `sandpipe_ui_${c.port}=nope`);
    expect(bad.status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${c.port}/`, { redirect: "manual" })).status).toBe(401);
  });

  it("凭 cookie 连 /events 能读到第一条 data:，里面是脱敏后的快照 JSON（#682 验收标准 3）", async () => {
    const c = await started();
    const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie: await cookieFor(c) } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const chunk = await firstChunk(res);
    expect(chunk).toMatch(/^data: /);
    const snap = JSON.parse(chunk.slice("data: ".length)) as { controller: string; at: string };
    expect(snap.controller).toBe("offline");
    expect(snap.at).toBeTruthy();
  });

  it("传入待办面板时 /events 第一帧带 todo 的缓存 state，close() 关掉面板定时器；不传面板时不带 todo 键（#686 验收标准 1）", async () => {
    // 假面板只回缓存：快照合并只读 state()，这里一个平台调用都没有。 / The fake panel answers from its cache
    // only: the snapshot merge reads state() and never makes a platform call here.
    let closed = 0;
    const state = { items: [{ kind: "stuck" as const, issue: "12", title: "需要拍板", waitedMs: 0, overdue: false }], fetchedAt: "2026-12-23T07:00:00.000Z" };
    const c = await startConsole({ root: tempDir(), port: 0, todo: { state: () => state, close: () => closed++ } });
    servers.push(c);
    const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie: await cookieFor(c) } });
    const chunk = await firstChunk(res);
    const snap = JSON.parse(chunk.slice("data: ".length)) as { controller: string; todo?: { items: { title: string }[]; fetchedAt: string } };
    expect(snap.controller).toBe("offline");
    expect(snap.todo?.fetchedAt).toBe("2026-12-23T07:00:00.000Z");
    expect(snap.todo?.items.map((i) => i.title)).toEqual(["需要拍板"]);
    await c.close();
    expect(closed).toBe(1);
    // 不传面板：快照没有 todo 键（老调用方行为不变）。 / Without a panel: no todo key in the snapshot (callers' old behavior unchanged).
    const plain = await started();
    const plainChunk = await firstChunk(await fetch(`http://127.0.0.1:${plain.port}/events`, { headers: { cookie: await cookieFor(plain) } }));
    expect("todo" in (JSON.parse(plainChunk.slice("data: ".length)) as Record<string, unknown>)).toBe(false);
  });

  it("传入依赖面板时 /events 第一帧带 deps 的缓存 state，close() 关掉面板定时器；不传面板时不带 deps 键（#1066 验收标准）", async () => {
    // 假面板只回缓存：快照合并只读 state()，这里一个平台调用都没有。 / The fake panel answers from its cache
    // only: the snapshot merge reads state() and never makes a platform call here.
    let closed = 0;
    const state = {
      fetchedAt: "2026-12-23T07:00:00.000Z",
      issues: [{ number: 12, title: "被挡的票", state: "blocked" as const, blockers: [11] }],
      views: [{ parent: null, layout: { nodes: [], edges: [], parents: [] } }],
    };
    const c = await startConsole({ root: tempDir(), port: 0, deps: { state: () => state, close: () => closed++ } });
    servers.push(c);
    const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie: await cookieFor(c) } });
    const chunk = await firstChunk(res);
    const snap = JSON.parse(chunk.slice("data: ".length)) as { deps?: { issues: { number: number; title: string }[]; fetchedAt: string; views: { parent: number | null }[] } };
    expect(snap.deps?.fetchedAt).toBe("2026-12-23T07:00:00.000Z");
    expect(snap.deps?.issues.map((i) => i.number)).toEqual([12]);
    expect(snap.deps?.views.map((v) => v.parent)).toEqual([null]);
    await c.close();
    expect(closed).toBe(1);
    // 不传面板：快照没有 deps 键（老调用方行为不变）。 / Without a panel: no deps key in the snapshot (callers' old behavior unchanged).
    const plain = await started();
    const plainChunk = await firstChunk(await fetch(`http://127.0.0.1:${plain.port}/events`, { headers: { cookie: await cookieFor(plain) } }));
    expect("deps" in (JSON.parse(plainChunk.slice("data: ".length)) as Record<string, unknown>)).toBe(false);
  });

  it("SSE 帧带 dispatch 开关（#1326 验收标准 3）：接上 manage 且本机监听为 true、注入非本机 dispatchHost 为 false、非本机但开了 dispatchOnRemote 为 true、manage 没接上为 false", async () => {
    // manage 只要形状在：帧路径从不调 forge。 / manage only needs its shape: the frame path never calls the forge.
    const manage = { forge: {}, labels: { stuck: "sandcastle:stuck", readyForHuman: "ready-for-human", picked: "Sandcastle", allowProtected: "sandcastle:allow-protected", readyForAgent: "ready-for-agent" }, viewer: "host", agentLogin: "agent", refresh: () => {} } as unknown as ManageDeps;
    const flagOf = async (o: { manage?: ManageDeps; dispatchHost?: string; dispatchOnRemote?: boolean }): Promise<boolean | undefined> => {
      const c = await startConsole({ root: tempDir(), port: 0, ...o });
      servers.push(c);
      const chunk = await firstChunk(await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie: await cookieFor(c) } }));
      await c.close();
      return (JSON.parse(chunk.slice("data: ".length)) as { dispatch?: boolean }).dispatch;
    };
    // 本机监听即启用（默认绑 127.0.0.1）。 / A loopback listen enables it (the default bind is 127.0.0.1).
    expect(await flagOf({ manage })).toBe(true);
    // 非本机地址（测试注入假 host）默认关。 / A non-loopback address (a fake host injected for tests) is off by default.
    expect(await flagOf({ manage, dispatchHost: "0.0.0.0" })).toBe(false);
    // 非本机但显式开了 console.dispatchOnRemote 算启用。 / Non-loopback with console.dispatchOnRemote on counts as enabled.
    expect(await flagOf({ manage, dispatchHost: "0.0.0.0", dispatchOnRemote: true })).toBe(true);
    // manage 没接上：接口回 503，帧一并算关，页面不摆输入框。 / manage unwired: the endpoint answers 503, the frame counts it off, the page shows no input.
    expect(await flagOf({})).toBe(false);
  });

  it("快照带 board（#1302 验收标准 2）：五列归类随 SSE 首帧下发，标题按固定顺序清洗，四个计数与列长一致，deps 议题行的类型标签照带", async () => {
    const now = Date.parse("2026-12-30T07:00:00.000Z");
    const root = tempDir();
    // 队列快照：一行 skipped 等 blocker（页面写「等 #39」）。 / Queue snapshot: one skipped row waiting on a
    // blocker (the page writes "等 #39").
    writeQueueSnapshot(root, { at: new Date(now).toISOString(), tickets: [{ issue: "40", state: "skipped", reason: { kind: "blockers", issues: ["#39"] } }] });
    // merges.jsonl：2 小时前合并的一条（看板的 24 小时窗口内）。 / merges.jsonl: one merge from 2 hours ago
    // (inside the board's 24-hour window).
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(root, MERGES_FILE), `${JSON.stringify({ issue: "50", pr: "60", at: new Date(now - 2 * 3_600_000).toISOString() })}\n`);
    // 假面板只回缓存：卡住 12 的标题带双向与控制字符（清洗后「要人拍板：接入方式选哪个」），prOpen 30 带
    // PR；依赖图给 30 一条 review 与已筛好的类型标签（depsPanelFor 的筛选在 deps-panel 用例里验）。
    // / The fake panels answer from cache only: stuck 12's title carries a bidi and a control character (cleaned
    // to 要人拍板：接入方式选哪个), prOpen 30 carries a PR; the deps graph gives 30 a review state with
    // already-filtered type labels (depsPanelFor's filtering is checked in the deps-panel cases).
    const todoState = {
      items: [
        { kind: "stuck" as const, issue: "12", title: "要人拍板：接入\u202e方式\u0007选哪个", waitedMs: 0, overdue: false, stuck: { mode: "decide" as const, category: "沙箱出错" } },
        { kind: "prOpen" as const, issue: "30", title: "等审", waitedMs: 0, overdue: false, pr: { id: "1042" } },
      ],
      fetchedAt: "2026-12-30T07:00:00.000Z",
    };
    const depsState = {
      fetchedAt: "2026-12-30T07:00:00.000Z",
      issues: [
        { number: 30, title: "等审", state: "review" as const, blockers: [], labels: ["界面", "性能", "文档", "逻辑"] },
        { number: 99, title: "排队", state: "queued" as const, blockers: [] },
      ],
      views: [{ parent: null, layout: { nodes: [], edges: [], parents: [] } }],
    };
    const c = await startConsole({ root, port: 0, now: () => now, todo: { state: () => todoState, close: () => {} }, deps: { state: () => depsState, close: () => {} } });
    servers.push(c);
    const chunk = await firstChunk(await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie: await cookieFor(c) } }));
    type BoardSnap = {
      board?: {
        columns: { todo: { issue: string; title: string; labels: string[]; blockers?: string[] }[]; running: unknown[]; stuck: { issue: string; title: string; labels: string[]; stuck?: unknown }[]; review: { issue: string; labels: string[]; pr?: string }[]; merged: { issue: string; pr: string }[] };
        counts: { mergedToday: number; running: number; review: number; stuck: number };
      };
      deps?: { issues: { number: number; labels?: string[] }[] };
    };
    const snap = JSON.parse(chunk.slice("data: ".length)) as BoardSnap;
    expect(snap.board?.counts).toEqual({ mergedToday: 1, running: 0, review: 1, stuck: 1 });
    expect(snap.board?.columns.stuck).toEqual([{ issue: "12", title: "要人拍板：接入方式选哪个", labels: [], stuck: { mode: "decide", category: "沙箱出错" } }]);
    expect(snap.board?.columns.review).toHaveLength(1);
    expect(snap.board?.columns.review[0]).toMatchObject({ issue: "30", pr: "1042" });
    expect(snap.board?.columns.review[0]?.labels).toEqual(["界面", "性能", "文档", "逻辑"]);
    expect(snap.board?.columns.todo[0]).toMatchObject({ issue: "40", blockers: ["#39"] });
    expect(snap.board?.columns.merged[0]).toMatchObject({ issue: "50", pr: "60" });
    expect(snap.board?.columns.running).toEqual([]);
    // deps 议题行带类型标签（快照原样带）。 / The deps issue rows carry the type labels (the snapshot rides them through).
    expect(snap.deps?.issues[0].labels).toEqual(["界面", "性能", "文档", "逻辑"]);
    await c.close();
  });

  it("看板页骨架（#1303）：导航第七项、路由区块、五列容器、bd-* 中文文案齐全、区块只读没有按钮、g b 跳页进帮助", () => {
    const page = consolePage();
    // 导航项在依赖图与趋势之间（顺序数组三处锁：nav 本体、ROUTES、e2e 的导航用例）。 / The nav entry sits between
    // deps and trends (three order locks: the nav itself, ROUTES, and the e2e nav case).
    // 浏览器验收打回第二条：「看板」与「议题」共用同一个列表图标，换成外框加分栏线的看板图标。 / Second
    // browser verify bounce: "Board" shared the list icon with "Issues"; switch to a board icon with an outer
    // frame and column dividers.
    expect(page).toContain('<a href="#/issues" data-route="issues"><svg class="i" aria-hidden="true"><use href="#i-list"/></svg>议题</a>');
    expect(page).toContain('<a href="#/board" data-route="board"><svg class="i" aria-hidden="true"><use href="#i-board"/></svg>看板</a>');
    expect(page).toContain('id="i-board"');
    // 工厂页（#1322）进 ROUTES 后这里的数组带 factory（完整的八项锁在工厂页骨架用例）。 / With the factory page
    // (#1322) in ROUTES the array here carries factory too (the full eight-item lock lives in the factory
    // skeleton case).
    expect(page).toContain('var ROUTES = ["overview", "issues", "deps", "board", "trends", "factory", "infra", "settings"];');
    // 路由区块带顶部四统计、并发位置条与五列容器；列序固定 待开工 / 在做 / 卡住 / 待审 / 已合并。 / The route
    // section carries the top four counters, the parallel slot bar and the five column containers; the column
    // order is fixed: to do / in progress / stuck / in review / merged.
    expect(page).toContain('<section data-route="board" id="route-board" hidden>');
    for (const k of ["todo", "running", "stuck", "review", "merged"]) {
      expect(page).toContain(`id="bd-h-${k}"`);
      expect(page).toContain(`id="bd-e-${k}"`);
      expect(page).toContain(`id="bd-list-${k}"`);
    }
    for (const id of ["bd-n-merged", "bd-n-running", "bd-n-review", "bd-n-stuck", "bd-l-merged", "bd-l-running", "bd-l-review", "bd-l-stuck", "board-slots"]) {
      expect(page).toContain(`id="${id}"`);
    }
    // #1344：统计数字带 board-stat-<键> 上色 class；每列 section 带 board-col-<键>，列头包 board-col-head
    // （彩色圆点 + 列名 + 数量徽章 bd-cnt-<键>）。 / #1344: the stat numbers carry board-stat-<key> color
    // classes; each section carries board-col-<key> and each column head wraps in board-col-head (a colored dot
    // + the column name + the bd-cnt-<key> count badge).
    for (const k of ["merged", "running", "review", "stuck"]) {
      expect(page).toContain(`class="board-stat-n board-stat-${k}"`);
    }
    for (const k of ["todo", "running", "stuck", "review", "merged"]) {
      expect(page).toContain(`class="board-col board-col-${k}"`);
      expect(page).toContain(`<span class="board-col-dot board-col-dot-${k}"></span>`);
      expect(page).toContain(`id="bd-cnt-${k}"`);
    }
    expect(page).toContain('class="board-col-head"');
    // 隐藏文案 span：五列名、五条空状态、四个统计名、空闲、进度、六步、其他阶段、PR 号；#1304 另带卡住细节
    // （原因模板、问题 / 摘录前缀、到议题回答）、等 #n 与分隔符；#1305 再带 CI 四档与「CI 未知」、
    // 「在 GitHub / GitLab 打开」外链、评审摘要与留 PR 原因前缀。 / The hidden copy spans: five column names,
    // five empty-state notes, four counter names, idle, the progress, six steps, other phase, the PR number;
    // #1304 adds the stuck detail (the reason template, the question / excerpt prefixes, answer on the issue),
    // waiting-on and the separator; #1305 adds the CI tiers plus "CI unknown", the open-on-GitHub / GitLab links,
    // and the review-summary / left-PR prefixes.
    for (const [id, zh] of [
      ["bd-col-todo", "待开工"],
      ["bd-col-running", "在做"],
      ["bd-col-stuck", "卡住"],
      ["bd-col-review", "待审"],
      ["bd-col-merged", "已合并"],
      ["bd-empty-todo", "队列里没有等待开工的议题"],
      ["bd-empty-running", "现在没有进行中的交付"],
      ["bd-empty-stuck", "没有卡住等你处理的议题"],
      ["bd-empty-review", "没有等你评审的 PR"],
      ["bd-empty-merged", "最近 24 小时没有合并"],
      ["bd-c-merged", "今日合并"],
      ["bd-c-running", "在做"],
      ["bd-c-review", "待审"],
      ["bd-c-stuck", "卡住"],
      ["bd-idle", "空闲"],
      ["bd-progress", "第 {n}/6 步"],
      ["bd-step-prep", "准备"],
      ["bd-step-implement", "实现"],
      ["bd-step-verify", "验证"],
      ["bd-step-review", "评审"],
      ["bd-step-gate", "门槛"],
      ["bd-step-land", "落地"],
      ["bd-step-other", "其他阶段"],
      ["bd-pr", "PR #{n}"],
      ["bd-why", "卡在 {s}"],
      ["bd-question", "问题："],
      ["bd-excerpt", "摘录："],
      // #1377：卡住归类的 13 个短标签，中英各一列、按行排（与页面语言无关，两列都在）——停评论按控制器的语言写，
      // 页面语言的归类对不上摘录开头时拿另一列去认。 / #1377: the 13 stuck-category labels, one column per
      // language, one per line (independent of the page language — both columns are always there): a stop
      // comment is written in the controller's language, and when the page language's label doesn't match the
      // excerpt's opening the page tries the other column.
      ["bd-stuck-cats-zh", "沙箱出错\npodman 连不上\n门槛服务连不上\n落地出错\n要人拍板\n服务容器停了\n服务不可达\n认证失效\nagent 空闲超时\n花费超限\n依赖没就绪\n没跑完\n没有改动"],
      ["bd-stuck-cats-en", "sandbox error\npodman unreachable\ngate service down\nlanding error\nneeds a decision\nservice container down\nservice unreachable\nauth failure\nagent idle timeout\nspend cap reached\ndependency not ready\nincomplete run\nno changes"],
      ["bd-answer", "到议题上回答"],
      ["bd-decide", "等人拍板"],
      ["bd-blocker", "等 #{n}"],
      ["bd-sep", "、"],
      ["bd-ci-fail", "CI 失败"],
      ["bd-ci-run", "CI 运行中"],
      ["bd-ci-pass", "CI 通过"],
      ["bd-ci-none", "无检查"],
      ["bd-ci-unknown", "CI 未知"],
      // #1344 待审卡状态行的三档短文案（带图标字符）。 / #1344: the review card's three short per-tier status
      // texts (with their mark characters).
      ["bd-ci-pass-s", "✓ 检查通过"],
      ["bd-ci-fail-s", "✗ 失败"],
      ["bd-ci-run-s", "◌ 进行中"],
      ["bd-open-github", "在 GitHub 打开"],
      ["bd-open-gitlab", "在 GitLab 打开"],
      ["bd-review-sum", "评审："],
      ["bd-left", "留 PR："],
      ["bd-left-automerge", "autoMerge 关着，留给人合并"],
      ["bd-no-title", "（标题未取到）"],
      // #1342 规则卡：卡标题、五句白话模板（{label} / {n} 调用处整串替换）、失败提示与说明小字；失败提示与
      // 说明小字的 span 带 -text 后缀，不与同名可见节点撞（照 lx-over / lx-over-text 的做法）。
      // / The #1342 rules card: the card title, the five plain-language templates ({label} / {n} swapped whole
      // at the call site), the failure note and the small print; the failure / note spans carry the -text suffix
      // so they don't collide with the like-named visible nodes (the lx-over / lx-over-text approach).
      ["bd-rules-h", "放行规则"],
      ["bd-rule-protected", "受保护路径（这些文件的改动要人看过）："],
      ["bd-rule-humanmerge", "带 {label} 标签的 PR 要人合并"],
      ["bd-rule-browser", "页面改动要过浏览器验收"],
      ["bd-rule-parallel", "最多同时 {n} 张票"],
      ["bd-rule-onepr", "每张票一个 PR"],
      // #1366：受保护路径条目旁的小号「正则」标记（条目还带 ^ $ 之外的元字符时才画）。 / #1366: the small
      // "regex" mark beside a protected-path entry (drawn only when the entry keeps metacharacters beyond ^ $).
      ["bd-rule-regex", "正则"],
      ["bd-rules-fail-text", "规则读取失败"],
      ["bd-rules-note-text", "控制台每次刷新重读配置，正在跑的控制进程要重启才用新配置。"],
      // #1343 并发位置展开日志：展开 / 收起提示词、日志还没有输出、日志读取失败；位置条的可见节点不带 id，
      // 与隐藏 span 不撞名。 / #1343 the running slot's log expansion: the expand / collapse hints, no-output-yet
      // and read-failure notes; the slot bar's visible nodes carry no ids, colliding with nothing here.
      ["bd-slot-expand", "展开日志"],
      ["bd-slot-collapse", "收起"],
      ["bd-slot-empty", "日志还没有输出"],
      ["bd-slot-fail", "日志读取失败"],
    ] as const) {
      expect(page, id).toContain(`<span id="${id}" hidden>${zh}</span>`);
    }
    // #1377：两列按行拆开进 BD.stuckCats，卡住卡的摘录据此在归类的两种语言写法间对上。 / #1377: both columns
    // split per line into BD.stuckCats, where a stuck card's excerpt matches between the category's two
    // language spellings.
    expect(page).toContain('stuckCats: { zh: label("bd-stuck-cats-zh").split("\\n"), en: label("bd-stuck-cats-en").split("\\n") }');
    // 两列按行拼进隐藏 span：拆开来就是 stuckCategoryLabels 的那一列（拼 / 拆用的是同一种换行）。 / Both columns
    // join into their hidden spans per line: split back out they are exactly stuckCategoryLabels' column (the
    // join and the split share one newline).
    const column = (id: string): string[] | undefined => new RegExp(`<span id="${id}" hidden>([^<]*)</span>`).exec(page)?.[1]?.split("\n");
    expect(column("bd-stuck-cats-zh")).toEqual(stuckCategoryLabels("zh"));
    expect(column("bd-stuck-cats-en")).toEqual(stuckCategoryLabels("en"));
    // 规则卡（#1342，父票 #1307）：页顶卡、放行规则只读，列表、失败提示与说明小字由 renderRules 画，静态
    // HTML 只有空壳；#1332 已把项目经验规则挂进这个容器（bd-rules-note 之后的子容器），section 的 id 锁死。
    // / The rules card (#1342, parent #1307): a card at the top whose merge-rules part is read-only, the list,
    // the failure note and the small print drawn by renderRules — the static HTML is only the shell; #1332 has
    // moved the lessons section into this container (the sub-container after bd-rules-note), the section id is
    // locked.
    expect(page).toContain('<section class="board-rules" id="board-rules">');
    expect(page).toContain('id="bd-rules-title"');
    expect(page).toContain('<ul class="board-rules-list" id="bd-rules-list"></ul>');
    expect(page).toContain('id="bd-rules-fail"');
    expect(page).toContain('id="bd-rules-note"');
    // 进看板路由拉一次规则卡（#1342），且 renderBoard（每帧走 show）不拉——不跟 SSE、不加轮询（ADR 0018）。
    // / The rules card fetches once on entering the board route (#1342), and renderBoard (per-frame via show)
    // never fetches it — never the SSE, no new polling (ADR 0018).
    const routeBlock = page.slice(page.indexOf('if (key === "board") {'), page.indexOf('if (key === "deps"', page.indexOf('if (key === "board") {')));
    expect(routeBlock.length).toBeGreaterThan(0);
    expect(routeBlock).toContain("loadBoardRules();");
    const renderBoardBlock = page.slice(page.indexOf("function renderBoard("), page.indexOf("\n}", page.indexOf("function renderBoard(")));
    expect(renderBoardBlock).not.toContain("loadBoardRules");
    // 区块整段只读：没有任何按钮（ADR 0018 只画不判）。 / The whole section is read-only: not a single button
    // (ADR 0018 draws, never judges).
    const board = page.slice(page.indexOf('<section data-route="board" id="route-board" hidden>'), page.indexOf('<section data-route="trends" id="route-trends" hidden>'));
    expect(board.length).toBeGreaterThan(0);
    expect(board).not.toContain("<button");
    expect(board).not.toContain("opButton");
    // show() 每帧都调 renderBoard：跟现有 2 秒 SSE 快照自动刷新。 / show() calls renderBoard every frame: the
    // refresh rides the existing 2-second SSE snapshot.
    const show = page.slice(page.indexOf("function show(snap)"), page.indexOf("\n}\n", page.indexOf("function show(snap)")));
    expect(show).toContain("renderBoard(snap);");
    // #1305 验收标准 3 的机制锁：进看板路由拉一次 CI（先把当前快照的待审 PR 集合 key 预记，首帧不双拉）；
    // loadBoardCi 用序号 + 可见路由双守卫丢弃离开页面后的响应，失败存 { failed: true }；renderBoard 只在待审
    // PR 集合变化且正在看板页时再拉。 / The mechanism locks for acceptance 3 on #1305: entering the board route
    // fetches CI once (pre-recording the current snapshot's review PR set key so the first frame doesn't
    // double-fetch); loadBoardCi's sequence-plus-visible-route double guard drops responses arriving after
    // leaving the page and stores { failed: true } on failure; renderBoard refetches only on a changed review PR
    // set while actually on the board page.
    expect(page).toContain('if (key === "board") {');
    expect(page).toContain("boardCiKey = boardReviewKey(");
    expect(page).toContain('if (seq !== boardCiSeq || visibleRoute !== "route-board") return;');
    expect(page).toContain("boardCiData = { failed: true };");
    // 签名带 soft（#1347 评审打回）：CI 拉回与展开日志的回包拿同一帧数据重画时跳过 boardSettle，不打断
    // 在途动画。 / The signature carries soft (#1347 review bounce): the CI refetch and log-expansion
    // responses redraw the same frame data and skip boardSettle, leaving in-flight animations alone.
    const renderBoardSrc = page.slice(page.indexOf("function renderBoard(snap, soft)"), page.indexOf("\n}", page.indexOf("function renderBoard(snap, soft)")));
    expect(renderBoardSrc).toContain('if (visibleRoute === "route-board") {');
    expect(renderBoardSrc).toContain("boardReviewKey(cols)");
    // #1345 起卡片按议题号增量更新，单卡变量从 cards[m] 收进循环里的 c。 / Since #1345 cards update
    // incrementally keyed by issue, the single-card variable moved from cards[m] into the loop's c.
    expect(renderBoardSrc).toContain("boardDetail(c, k);");
    // #1348：li 只挂外层 div.board-card，详情 div 追加进容器、排在整卡链接后面。 / #1348: the li mounts the outer
    // div.board-card alone; the detail div appends into the container, after the whole-card link.
    expect(renderBoardSrc).toContain("if (d) card.appendChild(d);");
    expect(renderBoardSrc).toContain("li.appendChild(card);");
    expect(renderBoardSrc).not.toContain("li.appendChild(d);");
    // #1343 位置条展开日志的机制锁：忙碌格只有带着日志名且议题号合法才走 slotCell（fail-closed，坏号不给
    // 展开控件）；slotLogFetch 入口先挡收起的格与离页，回包守卫序号 + 展开集合 + 可见路由；toggle 处理器
    // 先比对展开集合（代码设 open 也会异步触发 toggle，不比对就每帧重拉）。 / #1343's mechanism locks for the
    // slot bar's log expansion: only a busy cell with a log name and a valid issue number goes through slotCell
    // (fail-closed, a bad number earns no expansion control); slotLogFetch's entrance stops collapsed cells and
    // off-page first, the response guard checks sequence + open set + visible route; the toggle handler compares
    // the open set first (a programmatic open also fires toggle asynchronously — without the comparison every
    // frame would refetch).
    expect(renderBoardSrc).toContain("slotCell(r)");
    expect(renderBoardSrc).toContain('r.sessionLog !== "" && isIssueNum(r.issue)');
    expect(page).toContain('if (boardSlotOpen[issue] !== true || visibleRoute !== "route-board") return;');
    expect(page).toContain("if ((boardSlotOpen[issue] === true) === now) return;");
    expect(page).toContain('if (seq !== boardSlotSeq[issue] || boardSlotOpen[issue] !== true || visibleRoute !== "route-board") return;');
    // 展开格里多行日志按真换行拼（page.ts 模板串里写 \\n，整页输出才是 "\n"）。 / The expanded cell joins
    // multi-line logs with a real newline (page.ts's template writes \\n so the whole-page output carries "\n").
    expect(page).toContain('c.lines.join("\\n")');
    // 帮助弹窗里 g 的第二键加 b，句子带看板。 / The help dialog's g second keys gain b, the sentence names board.
    expect(page).toContain('<kbd>g</kbd> <kbd>o</kbd> <kbd>i</kbd> <kbd>d</kbd> <kbd>b</kbd> <kbd>t</kbd> <kbd>f</kbd> <kbd>e</kbd> <kbd>s</kbd>');
    expect(page).toContain("g 后按第二键跳页：总览 / 议题 / 依赖图 / 看板 / 趋势 / 工厂 / 运行环境 / 设置");
    // 浏览器验收打回：卡片 meta 行（阶段 · 第 n/6 步 · 已跑时长 · PR 号）在中文 1440 宽五列下被单行省略号截掉已用
    // 时长，改成整句换行、不截断。 / Browser verify bounce: the card meta line (step · Step n/6 · elapsed · PR) lost
    // its elapsed time to a one-line ellipsis in the Chinese 1440 five-column layout; it now wraps whole, never clipped.
    const metaRule = consoleStyle().split("\n").find((l) => l.startsWith(".board-card-meta {")) ?? "";
    expect(metaRule).toContain("white-space:normal");
    expect(metaRule).toContain("overflow-wrap:anywhere");
    expect(metaRule).not.toContain("nowrap");
    expect(metaRule).not.toContain("ellipsis");
    // 浏览器验收打回第三条：1024 宽五列每列约 149px，标题单行省略号只露 5 个汉字、悬停也看不到全文——
    // 改成最多 3 行截断（-webkit-line-clamp 配 display:-webkit-box）加逐词换行，中文 ≤20 字、英文 ≤40 字符
    // 的常规标题在 1024 / 1440 都完整显示，全文进悬停 title。 / Third browser verify bounce: at 1024 each of the
    // five columns is ~149px and the one-line ellipsis title showed ~5 Chinese characters with no full text on
    // hover — clamp to 3 lines (-webkit-line-clamp with display:-webkit-box) plus word wrapping, so a normal
    // title (≤20 Chinese characters, ≤40 latin ones) fits whole at 1024 / 1440 and the full text rides the title.
    const titleRule = consoleStyle().split("\n").find((l) => l.startsWith(".board-card-title {")) ?? "";
    expect(titleRule).toContain("display:-webkit-box");
    expect(titleRule).toContain("-webkit-box-orient:vertical");
    expect(titleRule).toContain("-webkit-line-clamp");
    expect(titleRule).toContain("overflow-wrap:anywhere");
    expect(titleRule).not.toContain("nowrap");
    expect(titleRule).not.toContain("ellipsis");
    // #1348：卡片两层——外层 div.board-card 留边框 / padding / hover，链接样式（color:inherit、
    // text-decoration:none）挪进整卡链接 a.board-card-link。 / #1348: the card is two layers — the outer
    // div.board-card keeps border / padding / hover, and the link styles (color:inherit, text-decoration:none)
    // move into the whole-card link a.board-card-link.
    const cardRule = consoleStyle().split("\n").find((l) => l.startsWith(".board-card {")) ?? "";
    expect(cardRule).toContain("border:1px solid");
    expect(cardRule).toContain("padding:8px 10px");
    expect(cardRule).toContain("display:flex");
    expect(cardRule).not.toContain("text-decoration");
    const linkRule = consoleStyle().split("\n").find((l) => l.startsWith(".board-card-link {")) ?? "";
    expect(linkRule).not.toBe("");
    expect(linkRule).toContain("text-decoration:none");
    expect(linkRule).toContain("color:inherit");
    expect(linkRule).toContain("display:flex");
    expect(consoleStyle().split("\n").find((l) => l.startsWith(".board-card:hover")) ?? "").not.toBe("");
    // #1344：卡片 12px 圆角、轻阴影（阴影色用 color-mix 从 --fg 调出，规则里不写死 hex）、hover 只动 transform
    // 微微抬起；卡住卡左侧 3px 红边框；标题加粗；统计数字 28px 且四档各用一个语义 token 上色；问题正文 span
    // 保留换行（pre-line）加 4 行收起（line-clamp）加逐字符换行。 / #1344: the card gains a 12px radius and a
    // light shadow (the shadow color mixed out of --fg via color-mix, no hardcoded hex in the rule) and hover
    // lifts it slightly via transform alone; a stuck card gains the 3px red left border; the title turns bold;
    // the stat numbers grow to 28px and take one semantic token each; the question body span keeps newlines
    // (pre-line), collapses to 4 lines (line-clamp) and wraps per character.
    expect(cardRule).toContain("border-radius:12px");
    expect(cardRule).toContain("box-shadow:0 1px 3px color-mix(in srgb, var(--fg) 8%, transparent)");
    expect(cardRule).not.toContain("#");
    // 卡片自带 --surface 底：卡住 / 已合并列的 color-mix 底只染列的空白处，卡内文字（含深色主题）仍落在
    // --surface 上，对比度测试的口径才成立。 / The card carries its own --surface fill: the stuck / merged
    // columns' color-mix tint only colors the column's gaps, so text inside cards (dark theme included) still lands
    // on --surface, which is what the contrast tests assume.
    expect(cardRule).toContain("background:var(--surface)");
    const hoverRule = consoleStyle().split("\n").find((l) => l.startsWith(".board-card:hover")) ?? "";
    expect(hoverRule).toContain("transform:translateY(-2px)");
    const sLine = consoleStyle().split("\n");
    const sRule = (name: string) => sLine.find((l) => l.startsWith(name)) ?? "";
    expect(sRule(".board-card-stuck {")).toContain("border-left:3px solid var(--action)");
    expect(titleRule).toContain("font-weight:600");
    expect(sRule(".board-stat-n {")).toContain("font-size:28px");
    for (const [cls, tok] of [["merged", "--ok"], ["running", "--running"], ["review", "--warn"], ["stuck", "--action"]] as const) {
      expect(sRule(`.board-stat-${cls} {`)).toContain(`color:var(${tok})`);
    }
    const qRule = sRule(".board-q {");
    expect(qRule).toContain("white-space:pre-line");
    expect(qRule).toContain("-webkit-line-clamp:4");
    expect(qRule).toContain("overflow-wrap:anywhere");
    // #1344：类型色只给圆点当底色（五档 board-type-* 各引用一个 --type-*）；进度条填充 --running、宽度走
    // transition，条纹动画在 ::after 上、prefers-reduced-motion 里单独关；卡住 / 已合并列底用 color-mix 混
    // 既有语义色。 / #1344: type colors dot the dots only (each of the five board-type-* rules references one
    // --type-*); the progress fill takes --running with a width transition, the stripe animation lives on
    // ::after and turns off separately under prefers-reduced-motion; the stuck / merged column backgrounds mix
    // the existing semantic colors with color-mix.
    // 评审打回：类型容器在 flex 卡头里 margin-left:auto 靠右上角、不被挤缩（超长类型名靠 max-width 在容器里
    // 省略），窄列换行时照样靠右。 / Review bounce: the type container takes margin-left:auto in the flex head to
    // pin top-right and never shrinks (an overlong type name ellipsizes inside it under a max-width cap), so it
    // stays right-aligned when a narrow column wraps.
    // 卡头不换行、左段 .board-card-head-main 自己换行，类型容器因此总在第一行。 / The head never wraps and
    // the left .board-card-head-main wraps on its own, so the type container always stays on the first row.
    expect(sRule(".board-type {")).toContain("margin-left:auto");
    expect(sRule(".board-type {")).toContain("flex:none");
    expect(sRule(".board-card-head {")).toContain("flex-wrap:nowrap");
    expect(sRule(".board-card-head-main {")).toContain("flex-wrap:wrap");
    expect(sRule(".board-card-head-main {")).toContain("min-width:0");
    for (const t of ["bug", "feature", "design", "perf", "other"]) {
      expect(sRule(`.board-type-dot.board-type-${t} {`)).toContain(`background:var(--type-${t})`);
    }
    const fillRule = sRule(".board-prog-fill {");
    expect(fillRule).toContain("background:var(--running)");
    expect(fillRule).toContain("transition:width .4s");
    expect(sRule(".board-prog-fill::after")).toContain("animation:board-prog-stripes");
    expect(sLine.find((l) => l === "  .board-prog-fill::after { animation:none; }") ?? "").not.toBe("");
    expect(sRule(".board-col-stuck {")).toContain("color-mix(in srgb, var(--action) 6%, var(--surface))");
    expect(sRule(".board-col-merged {")).toContain("color-mix(in srgb, var(--ok) 6%, var(--surface))");
    // #1305：CI 徽标五个档位的修饰 class 各自复用一个既有颜色令牌，徽标里的文字来自 bd-* span，
    // 不只靠颜色区分。 / #1305: each of the five CI badge tier classes reuses one existing colour token; the
    // badge text comes from the bd-* spans, so colour is never the only signal.
    const styleLines = consoleStyle().split("\n");
    const ciRule = (name: string) => styleLines.find((l) => l.startsWith(name)) ?? "";
    expect(ciRule(".board-ci {")).toContain("border:1px solid");
    expect(ciRule(".board-ci-fail")).toContain("var(--action)");
    expect(ciRule(".board-ci-run")).toContain("var(--running)");
    expect(ciRule(".board-ci-pass")).toContain("var(--ok)");
    expect(ciRule(".board-ci-none")).toContain("var(--muted)");
    expect(ciRule(".board-ci-unknown")).toContain("var(--warn)");
    // #1343：展开态与日志 pre 的样式——日志行的折行三件套（pre-wrap / anywhere / max-width:100%）在基础
    // 样式里（日志行没有空格、可达 2000 码点，任何宽度都要逐字符折行），窄屏块里展开的格占满一行。
    // / #1343: the open state and the log pre — the log line's folding trio (pre-wrap / anywhere /
    // max-width:100%) lives in the base styles (log lines carry no spaces and reach 2000 code points, every
    // width folds character by character), and the ≤900px block gives an expanded slot the whole row.
    const slotLogRule = styleLines.find((l) => l.startsWith(".board-slot-log {")) ?? "";
    expect(slotLogRule).toContain("white-space:pre-wrap");
    expect(slotLogRule).toContain("overflow-wrap:anywhere");
    expect(slotLogRule).toContain("max-width:100%");
    expect(styleLines.find((l) => l.startsWith(".board-slot summary {")) ?? "").not.toBe("");
    expect(styleLines.find((l) => l.startsWith(".board-slot[open] {")) ?? "").not.toBe("");
    const narrow = consoleStyle().slice(consoleStyle().indexOf("@media (max-width: 900px)"));
    expect(narrow).toContain(".board-slots .board-slot[open] { flex-basis:100%; }");
    // #1345：看板样式的动效锁——看板区块（.board-stats 起、.board-rules 止）里所有 transition 与
    // @keyframes 只许动 transform / opacity，唯一的具名例外是进度条的 width 过渡（#1344 的 stripes 动画
    // 本来就只动 transform）；宽高这类布局属性不进过渡，避免逐帧回流。 / #1345: the board style's motion
    // lock — every transition and @keyframes in the board block (from .board-stats up to .board-rules) may
    // only animate transform / opacity, with the progress bar's width transition the sole named exception
    // (#1344's stripes animation only transforms anyway); layout properties like width never enter a
    // transition, so there is no per-frame reflow.
    // 注释先剥掉再匹配：双语注释的说明文字里也会写到 transition / @keyframes 这两个词，锁只看真正的声明。
    // / Comments strip out before matching: the bilingual comments' own prose also says transition /
    // @keyframes, and the lock judges real declarations only.
    const boardCss = consoleStyle()
      .slice(consoleStyle().indexOf(".board-stats"), consoleStyle().indexOf(".board-rules {"))
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(boardCss).toContain(".board-cards { position:relative; }");
    // #1376（#1347 验收发现）：合并绿光 / 卡住红光画在 .board-card::after 的 box-shadow 上（外扩约 14px），列的
    // 卡片列表 ul 是 overflow-y:auto 的滚动容器，按内边距盒裁切——原来内边距为 0，首尾卡的上下边与所有卡的左右边
    // 一点余量都没有，光晕被裁平。列表加 4px 6px 内边距给光晕留地方，再用等量负外边距抵回（卡片位置不变）；
    // overflow 不去掉（列内滚动照旧）。 / Found verifying #1347, folded into #1376: the merged green / stuck
    // red glow paints .board-card::after's box-shadow (spreading ~14px), and a column's card list ul is an
    // overflow-y:auto scroll container clipping at its padding box — with zero padding the first and last cards'
    // top / bottom edges and every card's left / right edges had no room at all, so the glow was sliced flat.
    // The list gains 4px 6px of padding to give the glow room and an equal negative margin hands the place back
    // (the cards stay put); overflow stays (the in-column scroll is unchanged).
    expect(boardCss).toContain(".board-cards { display:flex; flex-direction:column; gap:8px; margin:-4px -6px; padding:4px 6px; list-style:none; }");
    expect(boardCss).toContain(".board-cards { max-height:max(240px, calc(100vh - 420px)); overflow-y:auto; }");
    // #1347：.board-card 自带 position:relative——绿 / 红光的 ::after 靠它做 absolute 铺底。
    // / #1347: .board-card carries position:relative itself — the glow's ::after needs it for the absolute
    // overlay.
    expect(boardCss).toContain(".board-card { position:relative;");
    expect(boardCss).toContain(".board-enter { opacity:0; transform:scale(.96); }");
    expect(boardCss).toContain(".board-enter-active { transition:opacity 400ms ease-out, transform 400ms ease-out; }");
    expect(boardCss).toContain(".board-leave { opacity:0; transition:opacity 400ms ease-out, transform 400ms ease-out; }");
    const boardTransProps = [...boardCss.matchAll(/transition:([^;}]+)/g)].flatMap((m) =>
      m[1]!.split(",").map((p) => p.trim().split(/[\s(]/)[0]!),
    );
    expect(boardTransProps.filter((p) => p !== "transform" && p !== "opacity")).toEqual(["width"]);
    const boardKf = [...boardCss.matchAll(/@keyframes ([a-z0-9-]+)/g)].map((m) => m[1]!);
    // #1347 的绿光 / 抖动两只 keyframes 排进锁：光只动 opacity、抖动只动 transform（样式锁两属性内）。
    // / #1347's glow and shake keyframes join the lock: the glow touches opacity only, the shake transform
    // only (both inside the motion lock's two properties).
    expect(boardKf).toEqual(["board-breathe", "board-glow", "board-shake", "board-prog-stripes"]);
    // 两只 keyframes 的体按各自的收尾花括号切（后面还有别的规则，不能一路切到 .board-rules）：斜纹只动
    // transform，#1346 的呼吸光晕只动 opacity / transform。 / Both keyframes' bodies slice to their own closing
    // braces (other rules follow, so slicing all the way to .board-rules would overreach): the stripes touch
    // transform only, #1346's breathing glow opacity / transform only.
    const kfBodyOf = (name: string): string => {
      const at = boardCss.indexOf("@keyframes " + name);
      return boardCss.slice(at, boardCss.indexOf("\n}", at) + 1);
    };
    expect([...kfBodyOf("board-prog-stripes").matchAll(/[{;]\s*([a-z-]+)\s*:/g)].map((m) => m[1]!)).toEqual(["transform", "transform"]);
    expect([...kfBodyOf("board-breathe").matchAll(/[{;]\s*([a-z-]+)\s*:/g)].map((m) => m[1]!)).toEqual(["opacity", "transform", "opacity", "transform"]);
    // #1347：光体只动 opacity（定格 box-shadow 的出现 / 退场），抖动体只动 transform（五帧横移）；状态 class
    // 的规则本体也锁——光在 .board-card::after（box-shadow 定格、动画只写 opacity）、抖动在 .board-card 本体，
    // class 挂 li、动画不碰 li 的 FLIP 内联 transform。 / #1347: the glow body touches opacity only (a frozen
    // box-shadow arriving / fading), the shake body transform only (five horizontal frames); the state-class
    // rules lock too — the glow on .board-card::after (a frozen box-shadow, animation writing opacity alone)
    // and the shake on the .board-card body, class on the li, the animation never touching the li's FLIP
    // inline transform.
    expect([...kfBodyOf("board-glow").matchAll(/[{;]\s*([a-z-]+)\s*:/g)].map((m) => m[1]!)).toEqual(["opacity", "opacity"]);
    expect([...kfBodyOf("board-shake").matchAll(/[{;]\s*([a-z-]+)\s*:/g)].map((m) => m[1]!)).toEqual(["transform", "transform", "transform", "transform", "transform"]);
    const justRule = (name: string) => styleLines.find((l) => l.startsWith(name)) ?? "";
    expect(justRule(".board-just-merged .board-card::after {")).toContain("box-shadow:0 0 0 2px var(--ok), 0 0 14px 4px color-mix(in srgb, var(--ok) 75%, transparent)");
    expect(justRule(".board-just-stuck .board-card::after {")).toContain("box-shadow:0 0 0 2px var(--action), 0 0 14px 4px color-mix(in srgb, var(--action) 75%, transparent)");
    expect(justRule(".board-just-merged .board-card::after {")).toContain("animation:board-glow 1.2s ease-out 1");
    expect(justRule(".board-just-stuck .board-card::after {")).toContain("animation:board-glow 1.2s ease-out 1");
    expect(justRule(".board-just-stuck .board-card {")).toContain("animation:board-shake .6s ease-in-out 1");
    // #1347 评审打回：光的时长 1.2s（前一半满光再渐隐，keyframes 从 0%,40% 改 0%,50%）；同一帧还做滑动的卡
    // 用 board-fx-delay 延后 400ms（与 FLIP 时长一致）——延迟规则必须排在两条基础规则之后（animation 简写
    // 会把 animation-delay 归零，同优先级后写的赢）。
    // / #1347 review bounce: the glow lasts 1.2s (full through the first half, then fading — the keyframes
    // moved 0%,40% to 0%,50%); a card that also slides this frame takes board-fx-delay for a 400ms delay
    // (matching the FLIP duration) — the delay rules must sit after the two base ones (the animation
    // shorthand resets animation-delay, and the later rule wins at equal specificity).
    expect(kfBodyOf("board-glow")).toContain("0%, 50%");
    expect(justRule(".board-fx-delay .board-card {")).toContain("animation-delay:400ms");
    expect(justRule(".board-fx-delay .board-card::after {")).toContain("animation-delay:400ms");
    expect(boardCss.indexOf(".board-fx-delay .board-card {")).toBeGreaterThan(boardCss.indexOf(".board-just-stuck .board-card {"));
    expect(boardCss.indexOf(".board-fx-delay .board-card::after {")).toBeGreaterThan(boardCss.indexOf(".board-just-merged .board-card::after {"));
    // #1346：环的颜色全走语义色变量（进度弧 --running、底环 --border、空闲底环压到 --idle），reduced-motion
    // 块单独点名呼吸光晕（真元素动画，* 规则本就停得掉，点名是给锁一个明确锚点）。 / #1346: the ring's colors
    // all ride semantic variables (the arc --running, the track --border, an idle track dropping to --idle), and
    // the reduced-motion block names the breathing glow apart (a real-element animation the * rule already
    // stops — naming it gives the lock a clear anchor).
    const ringRule = (name: string) => styleLines.find((l) => l.startsWith(name)) ?? "";
    expect(ringRule(".board-ring-arc {")).toContain("stroke:var(--running)");
    expect(ringRule(".board-ring-track {")).toContain("stroke:var(--border)");
    expect(ringRule(".board-slot-idle .board-ring-track {")).toContain("stroke:var(--idle)");
    // #1374：环放大到 48px——环里的字 12px；空闲格环里不再有字（它的文字配色规则随之删掉）；环下阶段名放宽到
    // 96px、居中逐字符折行、不再省略号截断（装得下「#12345 · 门槛」，坏议题号的原文也不丢）；光晕的 inset 跟着
    // 环走；提示词行高对齐 48px 的环。 / #1374: the ring grows to 48px — the in-ring text is 12px; an idle
    // ring no longer holds text (its text-colour rule goes with it); the phase under the ring widens to 96px,
    // centres and folds character by character, and drops the ellipsis (room for "#12345 · 门槛", and a bad
    // issue number's raw text is never lost); the glow's inset follows the ring; the hint's line height matches
    // the 48px ring.
    expect(ringRule(".board-ring-text {")).toContain("font-size:12px");
    expect(boardCss).not.toContain(".board-slot-idle .board-ring-text");
    const ringPhaseRule = ringRule(".board-ring-phase {");
    expect(ringPhaseRule).toContain("max-width:96px");
    expect(ringPhaseRule).toContain("overflow-wrap:anywhere");
    expect(ringPhaseRule).toContain("text-align:center");
    expect(ringPhaseRule).not.toContain("text-overflow");
    expect(ringRule(".board-ring-glow {")).toContain("inset:-4px");
    expect(ringRule(".board-slot-hint {")).toContain("line-height:48px");
    // ≤900px：环只缩到 44px（viewBox 不变、整环按 44/48 缩放），环里字号按同一比例补回——屏幕上仍是 12px；
    // 补偿式里的两个数必须正好是 viewBox 宽与 CSS 宽，屏幕字号才等于 12px。 / At ≤900px the ring only
    // shrinks to 44px (the viewBox holds, the whole ring scales by 44/48) and the in-ring font scales back up
    // by the same ratio — still 12px on screen; the two numbers in the calc must be exactly the viewBox width
    // and the CSS width for the on-screen size to land on 12px.
    const narrowRing = narrow.match(/\.board-slots \.board-ring-disc svg \{ width:(\d+)px; height:(\d+)px; \}/);
    expect(narrowRing).not.toBe(null);
    expect(narrowRing![2]).toBe(narrowRing![1]);
    expect(narrow).toContain(".board-slots .board-slot-hint { line-height:" + narrowRing![1] + "px; }");
    const narrowFont = narrow.match(/\.board-slots \.board-ring-text \{ font-size:calc\((\d+)px \* (\d+) \/ (\d+)\); \}/);
    expect(narrowFont).not.toBe(null);
    expect(narrowFont![1]).toBe("12");
    expect(narrowFont![2]).toBe("48");
    expect(narrowFont![3]).toBe(narrowRing![1]);
    expect(narrow).not.toContain("width:28px");
    const rmCss = consoleStyle().slice(consoleStyle().indexOf("prefers-reduced-motion"));
    expect(rmCss).toContain(".board-ring-glow { animation:none; }");
    // #1347：状态动效的三个动画载体在 reduced-motion 块逐一点名关掉（* 停不掉伪元素）；关掉后光停在基础
    // opacity:0（不可见）、抖动停在起点，页面脚本的 motion 门也不写内联样式。
    // / #1347: the state motion's three carriers each turn off by name in the reduced-motion block (* can't
    // stop a pseudo-element); stopped, the glow rests at its base opacity:0 (invisible) and the shake at its
    // start, and the page script's motion gate writes no inline styles either.
    expect(rmCss).toContain(".board-just-merged .board-card::after { animation:none; }");
    expect(rmCss).toContain(".board-just-stuck .board-card::after { animation:none; }");
    expect(rmCss).toContain(".board-just-stuck .board-card { animation:none; }");
  });

  it("看板页英文文案（#1303）：列名、空状态、统计名、六步与进度都是英文", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      for (const [id, en] of [
        ["bd-col-todo", "To do"],
        ["bd-col-running", "In progress"],
        ["bd-col-stuck", "Stuck"],
        ["bd-col-review", "In review"],
        ["bd-col-merged", "Merged"],
        ["bd-empty-todo", "No issues waiting to start in the queue"],
        ["bd-empty-running", "No deliveries in progress"],
        ["bd-empty-stuck", "No issues stuck waiting on you"],
        ["bd-empty-review", "No PRs waiting for your review"],
        ["bd-empty-merged", "Nothing merged in the last 24 hours"],
        ["bd-c-merged", "Merged today"],
        ["bd-idle", "Idle"],
        ["bd-progress", "Step {n}/6"],
        ["bd-step-prep", "Prep"],
        ["bd-step-implement", "Implement"],
        ["bd-step-verify", "Verify"],
        ["bd-step-review", "Review"],
        ["bd-step-gate", "Gate"],
        ["bd-step-land", "Land"],
        ["bd-step-other", "Other phase"],
        ["bd-pr", "PR #{n}"],
        ["bd-why", "stuck at {s}"],
        ["bd-question", "Question: "],
        ["bd-excerpt", "Excerpt: "],
        // #1377：归类的中英两列与页面语言无关，英文页面同样两列都带。 / #1377: the zh and en columns of the
        // categories are independent of the page language — the English page carries both too.
        ["bd-stuck-cats-zh", "沙箱出错\npodman 连不上\n门槛服务连不上\n落地出错\n要人拍板\n服务容器停了\n服务不可达\n认证失效\nagent 空闲超时\n花费超限\n依赖没就绪\n没跑完\n没有改动"],
        ["bd-stuck-cats-en", "sandbox error\npodman unreachable\ngate service down\nlanding error\nneeds a decision\nservice container down\nservice unreachable\nauth failure\nagent idle timeout\nspend cap reached\ndependency not ready\nincomplete run\nno changes"],
        ["bd-answer", "Answer on the issue"],
        ["bd-decide", "awaiting a decision"],
        ["bd-blocker", "waiting on #{n}"],
        ["bd-sep", ", "],
        ["bd-ci-fail", "CI failing"],
        ["bd-ci-run", "CI running"],
        ["bd-ci-pass", "CI passed"],
        ["bd-ci-none", "No checks"],
        ["bd-ci-unknown", "CI unknown"],
        // #1344：三档短文案的英文精确匹配。 / #1344: the three short texts' exact English matches.
        ["bd-ci-pass-s", "✓ checks passed"],
        ["bd-ci-fail-s", "✗ failing"],
        ["bd-ci-run-s", "◌ running"],
        ["bd-open-github", "Open on GitHub"],
        ["bd-open-gitlab", "Open on GitLab"],
        ["bd-review-sum", "Review: "],
        ["bd-left", "Left PR: "],
        ["bd-left-automerge", "autoMerge off, left to a human merge"],
        ["bd-no-title", "(title unavailable)"],
        // #1342 规则卡的英文精确匹配。 / The #1342 rules card's exact English copy.
        ["bd-rules-h", "Merge rules"],
        ["bd-rule-protected", "Protected paths (changes to these files need a human review):"],
        ["bd-rule-humanmerge", "PRs carrying the {label} label need a human merge"],
        ["bd-rule-browser", "Page changes go through browser acceptance"],
        ["bd-rule-parallel", "At most {n} tickets at once"],
        ["bd-rule-onepr", "One PR per ticket"],
        // #1366：受保护路径条目旁的小号「正则」标记。 / #1366: the small "regex" mark beside a protected-path entry.
        ["bd-rule-regex", "regex"],
        ["bd-rules-fail-text", "Failed to read the rules"],
        ["bd-rules-note-text", "The console re-reads the config on every refresh; a running controller picks up new settings only after a restart."],
        // #1343 并发位置展开日志的英文精确匹配。 / The #1343 running-slot log expansion's exact English copy.
        ["bd-slot-expand", "Expand log"],
        ["bd-slot-collapse", "Collapse"],
        ["bd-slot-empty", "The log has no output yet"],
        ["bd-slot-fail", "Failed to read the log"],
      ] as const) {
        expect(page, id).toContain(`<span id="${id}" hidden>${en}</span>`);
      }
      expect(page).toContain("After g a second key jumps: overview / issues / deps / board / trends / factory / infra / settings");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("项目经验规则区块骨架（#1331，#1332 起住在规则卡里）：lx-* 节点在规则卡切片 bd-rules-note 之后、独立卡不再出现、lx-* 中文文案齐全、修改后采纳弹窗与 500 上限、renderBoard 末尾调 renderLessons、静态区块没有操作标记、lessonPost 带表单头与 id 校验", () => {
    const page = consolePage();
    const style = consoleStyle().split("\n");
    // 区块住在看板规则卡（#1342）的 section#board-rules 里（#1332 挪入，#1331 原是列区下方的一张独立卡），
    // 在 bd-rules-note 之后的 board-rules-lessons 子容器；骨架切片（看板 → 趋势）里不再有独立的 lessons
    // 卡、照旧没有静态操作标记——四个操作全由 renderLessons 生成。 / The section lives in the board rules
    // card's section#board-rules (#1332 moved it there; #1331 originally had it as a card of its own under the
    // columns), in the board-rules-lessons sub-container after bd-rules-note; the skeleton slice (board →
    // trends) no longer carries a standalone lessons card and still carries no static action marks — all four
    // actions are built by renderLessons.
    const board = page.slice(page.indexOf('<section data-route="board" id="route-board" hidden>'), page.indexOf('<section data-route="trends" id="route-trends" hidden>'));
    expect(board.length).toBeGreaterThan(0);
    expect(board).not.toContain('<section id="lessons"');
    const rulesCard = board.slice(board.indexOf('<section class="board-rules" id="board-rules">'), board.indexOf("</section>", board.indexOf('<section class="board-rules" id="board-rules">')));
    expect(rulesCard.length).toBeGreaterThan(0);
    for (const id of ["bd-rules-note", "lx-heading", "lx-over", "lx-error", "lx-cand-list", "lx-cand-empty", "lx-rule-list", "lx-rule-empty"]) {
      expect(rulesCard, id).toContain(`id="${id}"`);
    }
    // 先放行规则（bd-rules-note）、后两组（lx-heading 起），卡标题从 h2 降成 h3 免得抢 h2#bd-rules-title 的层级。
    // / Merge rules first (bd-rules-note), the two groups after (from lx-heading), and the card heading drops
    // from h2 to h3 so it never competes with h2#bd-rules-title.
    expect(rulesCard.indexOf('id="bd-rules-note"')).toBeLessThan(rulesCard.indexOf('id="lx-heading"'));
    expect(rulesCard).toContain('<div class="board-rules-lessons">');
    expect(rulesCard).toContain('<h3 id="lx-heading"></h3>');
    expect(board).not.toContain("<button");
    expect(board).not.toContain("opButton");
    for (const id of ["lx-heading", "lx-over", "lx-error", "lx-cand-list", "lx-cand-empty", "lx-rule-list", "lx-rule-empty"]) {
      expect(board, id).toContain(`id="${id}"`);
    }
    // lx-* 隐藏文案：标题、两组标题与空状态、四个操作、四个确认句、超长与两种读失败、次数模板、弹窗三句。
    // / The lx-* hidden copy: the title, the two groups' headings and empty states, the four actions, the four
    // confirm sentences, over-limit plus the two read failures, the count template and the dialog's three lines.
    for (const [id, zh] of [
      ["lx-title", "项目经验规则"],
      ["lx-pending-title", "待批准的候选"],
      ["lx-rules-title", "已生效规则"],
      ["lx-pending-empty", "没有待批准的候选。"],
      ["lx-rules-empty", "还没有已生效规则。"],
      ["lx-adopt", "采纳"],
      ["lx-adopt-edit", "修改后采纳"],
      ["lx-reject", "驳回"],
      ["lx-delete", "删除"],
      ["lx-confirm-adopt", "将把这条候选写进 .sandcastle/lessons.md 作为项目经验规则。确定采纳吗？"],
      ["lx-confirm-edit", "将把改过的文本写进 .sandcastle/lessons.md，候选保留原文。确定采纳吗？"],
      ["lx-confirm-reject", "将驳回这条候选，同一类失败以后不再提出。确定驳回吗？"],
      ["lx-confirm-delete", "将从 .sandcastle/lessons.md 删掉这条规则，候选改回驳回。确定删除吗？"],
      ["lx-over-text", "规则总长超过上限，已截断，请精简。"],
      ["lx-err-corrupt", "经验规则文件读不出结构，暂不显示；先手工修好 .sandcastle 下的两份文件再操作。"],
      ["lx-err-unreadable", "经验规则文件读不了，暂不显示。"],
      ["lx-count", "出现 {n} 次"],
      ["lx-count-one", "出现 1 次"],
      // 候选行下的提示（#1399）：文本来自 agent 输出。 / The hint under each candidate row (#1399): the text comes from agent output.
      ["lx-agent-text", "文本来自 agent 输出，建议改写后再采纳"],
      ["lx-dlg-title", "修改后采纳"],
      ["lx-dlg-cons-text", "保存会把文本框里的内容写进 .sandcastle/lessons.md，作为以后会话的项目经验规则。"],
      ["lx-dlg-save-text", "保存"],
    ] as const) {
      expect(page, id).toContain(`<span id="${id}" hidden>${zh}</span>`);
    }
    // 修改后采纳弹窗照 pause-dlg 的组合：原生 <dialog>、后果说明、错误行、取消 / 保存两钮（autofocus 在取消）；
    // 文本框 maxlength 500 照数据层的 LESSON_RULE_MAX；文案包 LX 带 title 与 overLimit 提示的键。弹窗在骨架
    // 切片之外（page 的弹窗区）。 / The adopt-as-edited dialog follows pause-dlg's composition: a native
    // <dialog>, the consequence sentence, the error line, Cancel / Save (autofocus on Cancel); the textbox caps at
    // 500 after the data layer's LESSON_RULE_MAX; the LX bundle carries the title and the over-limit keys. The
    // dialog lives outside the skeleton slice (the page's dialog area).
    expect(page).toContain('<dialog id="lessons-dlg" class="dlg" aria-labelledby="lx-dlg-h">');
    expect(page).toContain('<textarea id="lx-text" maxlength="500"');
    expect(page).toContain('<button id="lx-dlg-cancel" type="button" autofocus>');
    expect(page).toContain('<button id="lx-dlg-save" type="button">');
    expect(page).toContain('title: label("lx-title")');
    // 整页 id 不重复：隐藏文案 span 与可见节点同 id 时 getElementById 取到的是先出现的那个——#1331 验收时
    // 两组标题空白、弹窗「保存」点不动就是这个原因。 / No id repeats on the page: when a hidden copy span shares
    // an id with a visible node, getElementById returns whichever comes first — #1331's browser check found blank
    // group headings and a dead Save button for exactly this reason.
    const idCount = new Map<string, number>();
    for (const m of page.matchAll(/\sid="([^"]+)"/g)) idCount.set(m[1]!, (idCount.get(m[1]!) ?? 0) + 1);
    expect([...idCount].filter(([, n]) => n > 1)).toEqual([]);
    expect(page).toContain('over: label("lx-over-text")');
    expect(page).toContain("errCorrupt: label(");
    expect(page).toContain("errUnreadable: label(");
    expect(page).toContain('agentText: label("lx-agent-text")');
    // show 每帧调 renderBoard、renderBoard 末尾调 renderLessons：跟现有 2 秒 SSE 快照自动刷新，不新增轮询。
    // / show calls renderBoard every frame and renderBoard ends in renderLessons: the refresh rides the existing
    // 2-second snapshot, no new polling.
    const renderBoardSrc = page.slice(page.indexOf("function renderBoard(snap, soft)"), page.indexOf("\n}", page.indexOf("function renderBoard(snap, soft)")));
    expect(renderBoardSrc).toContain("renderLessons(snap);");
    // lessonPost：表单头与 body 是教训接口的门（不带 content-type 服务端回 415），确认 / nonce / 就近结果与
    // action 同流程；id 进 URL 前按服务端同口径校验 12 位小写 hex（fail-closed）。 / lessonPost: the form header
    // and body are the lesson routes' gate (without the content type the server answers 415), while confirm /
    // nonce / card-local result follow action's flow; an id passes the server's own 12-lowercase-hex gate before
    // entering a URL (fail-closed).
    const lessonPost = page.slice(page.indexOf("function lessonPost("), page.indexOf("\n}", page.indexOf("function lessonPost(")));
    expect(lessonPost).toContain('headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" }');
    expect(lessonPost).toContain("body: body");
    expect(lessonPost).toContain('closest("section.card, section.board-rules")');
    const renderLessons = page.slice(page.indexOf("function renderLessons(snap)"), page.indexOf("\n}", page.indexOf("function renderLessons(snap)")));
    expect(renderLessons).toContain('box.error === "corrupt"');
    expect(renderLessons).toContain('box.error === "unreadable"');
    expect(renderLessons).toContain("box.overLimit !== true");
    // id 的 12 位 hex 校验在行构造函数里（id 合法才有操作钮——校验与按钮同处）。 / The id's 12-hex check lives in
    // the row builders (a valid id is what earns the action buttons — check and buttons stay together).
    for (const fn of ["lessonCandItem", "lessonRuleItem"]) {
      const src = page.slice(page.indexOf("function " + fn + "("), page.indexOf("\n}", page.indexOf("function " + fn + "(")));
      expect(src, fn).toContain("/^[0-9a-f]{12}$/.test(");
    }
    // 弹窗的 busy 锁：提交中 cancel 事件拦下（照 pause-dlg）。 / The dialog's busy lock: Esc's cancel event is
    // refused mid-submit (like pause-dlg's).
    expect(page).toContain('document.getElementById("lessons-dlg").addEventListener("cancel"');
    // 样式：长文本逐字符断行、两组列表竖排、超长与读失败提示用 warn 色；操作钮排不下就换行（所有宽度，不必
    // 等窄屏媒体查询）。 / Styles: long text breaks per character, the two lists stack, the over-limit /
    // read-failure notes take the warn colour; the action buttons wrap whenever a line runs out (at every
    // width — no need to wait for a narrow-screen media query).
    const rule = (name: string) => style.find((l) => l.startsWith(name)) ?? "";
    expect(rule(".lx-text {")).toContain("overflow-wrap:anywhere");
    expect(rule(".lx-list {")).toContain("flex-direction:column");
    expect(rule(".lx-note {")).toContain("var(--warn)");
    expect(rule(".lx-ops {")).toContain("flex-wrap:wrap");
    // 候选行下的提示（#1399）是浅色小字，单独一个 class（不复用 .lx-meta——按 class 取 meta 的地方别取到两个）。
    // / The hint under a candidate row (#1399) is small muted text under its own class (not .lx-meta, so nothing
    // fetching the meta by class picks up two).
    expect(rule(".lx-meta {")).toContain("color:var(--muted)");
    expect(rule(".lx-hint {")).toContain("color:var(--muted)");
    expect(rule(".lx-hint {")).toContain("font-size:12px");
    // 子容器在规则卡里：卡已有内边距（.board-rules），子容器不叠内边距，只拿上间距和一条上分隔线把两组和
    // 放行规则分开。 / The sub-container sits inside the rules card: the card already has padding (.board-rules),
    // so the sub-container stacks none of its own — just a top margin and one top border line parting the two
    // groups from the merge rules.
    expect(rule(".board-rules-lessons {")).toContain("margin-top:12px");
    expect(rule(".board-rules-lessons {")).toContain("padding-top:10px");
    expect(rule(".board-rules-lessons {")).toContain("border-top:1px solid var(--border)");
  });

  it("项目经验规则区块英文文案（#1331）：标题、两组、按钮与提示都是英文", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      for (const [id, en] of [
        ["lx-title", "Project lessons"],
        ["lx-pending-title", "Candidates pending approval"],
        ["lx-rules-title", "Effective rules"],
        ["lx-pending-empty", "No candidates waiting for approval."],
        ["lx-rules-empty", "No effective rules yet."],
        ["lx-adopt", "Adopt"],
        ["lx-adopt-edit", "Adopt as edited"],
        ["lx-reject", "Reject"],
        ["lx-delete", "Delete"],
        ["lx-confirm-adopt", "This writes the candidate into .sandcastle/lessons.md as a project lesson. Adopt it?"],
        ["lx-confirm-edit", "This writes the edited text into .sandcastle/lessons.md; the candidate keeps its original. Adopt it?"],
        ["lx-confirm-reject", "This rejects the candidate; this failure class will not be proposed again. Reject it?"],
        ["lx-confirm-delete", "This removes the rule from .sandcastle/lessons.md and flips the candidate back to rejected. Delete it?"],
        ["lx-over-text", "The rules are over the length cap and were truncated — trim them down."],
        ["lx-err-corrupt", "The lessons files are unreadable as a structure; nothing is shown for now — fix the two files under .sandcastle by hand first."],
        // 隐藏 span 过 escapeHtml，撇号是 &#39;，浏览器 textContent 还原成 '。 / The hidden span is HTML-escaped, so
        // the apostrophe is &#39; in the markup and textContent turns it back into '.
        ["lx-err-unreadable", "The lessons files can&#39;t be read; nothing is shown for now."],
        ["lx-count", "seen {n} times"],
        ["lx-count-one", "seen once"],
        // 候选行下的提示（#1399）：英文界面是英文，这句中文不出现在页面里。 / The hint under each candidate row
        // (#1399): English on the English interface, and the Chinese sentence is nowhere on the page.
        ["lx-agent-text", "Text comes from agent output — consider editing before adopting"],
        ["lx-dlg-title", "Adopt as edited"],
        ["lx-dlg-cons-text", "Saving writes the textbox&#39;s content into .sandcastle/lessons.md as a project lesson for coming sessions."],
        ["lx-dlg-save-text", "Save"],
      ] as const) {
        expect(page, id).toContain(`<span id="${id}" hidden>${en}</span>`);
      }
      expect(page).toContain("<button id=\"lx-dlg-cancel\" type=\"button\" autofocus>Cancel</button>");
      expect(page).toContain("<button id=\"lx-dlg-save\" type=\"button\">Save</button>");
      expect(page).not.toContain("文本来自 agent 输出");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("工厂页骨架（#1322、#1380、#1409）：导航第八项、路由区块、五个合计格与「不全」小标、fc-* 中文文案齐全（含空登记说明与「当前项目 · 未登记」标记）、区块只读没有按钮、g f 跳页进帮助、进路由按需拉取", () => {
    const page = consolePage();
    // 导航项在趋势与运行环境之间（顺序数组三处锁：nav 本体、ROUTES、e2e 的导航用例）。 / The nav entry sits
    // between trends and infra (three order locks: the nav itself, ROUTES, and the e2e nav case).
    expect(page).toContain('<a href="#/trends" data-route="trends"><svg class="i" aria-hidden="true"><use href="#i-chart"/></svg>趋势</a>');
    expect(page).toContain('<a href="#/factory" data-route="factory"><svg class="i" aria-hidden="true"><use href="#i-factory"/></svg>工厂</a>');
    expect(page).toContain('id="i-factory"');
    expect(page).toContain('var ROUTES = ["overview", "issues", "deps", "board", "trends", "factory", "infra", "settings"];');
    // 路由区块：合计五格（数字全有 id 由 renderFactory 填；待审 / 卡住来自工厂快照 #1380，#1323 的占位说明与「?」
    // 已去掉，卡住格里多一个默认隐藏的「不全」小标）、加载失败行、卡片容器与空登记 / 登记读不了的说明。
    // / The route section: five totals cells (every number carries an id for renderFactory to fill; in-review /
    // stuck come from the factory snapshot #1380 — #1323's placeholder notes and the "?" are gone, and the stuck
    // cell holds a hidden-by-default "incomplete" tag), the load-failure line, the card container and the empty /
    // unreadable registry note.
    expect(page).toContain('<section data-route="factory" id="route-factory" hidden>');
    for (const id of ["fc-n-running", "fc-n-merged", "fc-n-revert", "fc-n-review", "fc-n-stuck", "fc-incomplete", "fc-fail", "fc-cards", "fc-empty", "fc-empty-title", "fc-empty-why"]) {
      expect(page).toContain(`id="${id}"`);
    }
    // 隐藏文案 span：五个计数名（卡上格子用，合计行由服务端语言直接内联）、控制器三态、三种错误说明、启动
    // 命令、空登记引导与登记文件读不了、加载失败，以及待审 / 卡住的附属文字（#1380：数据时间、原因未知、
    // 卡住的票），与「打开控制台」链接及登录提示（#1382）。 / The hidden copy spans: the five count names (the
    // cards' cells; the totals row inlines the server language directly), the controller's three states, the three
    // error notes, the launch command, the empty-registry guide, the unreadable registry and the load failure, plus
    // the review / stuck side texts (#1380: data as of, reason unknown, stuck tickets) and the "open console" link
    // with its sign-in hint (#1382).
    for (const [id, zh] of [
      ["fc-c-running", "在做"],
      ["fc-c-merged", "今日合并"],
      ["fc-c-review", "待审"],
      ["fc-c-stuck", "卡住"],
      ["fc-c-revert", "回滚率 30 天"],
      ["fc-on", "在跑"],
      ["fc-off", "未在跑"],
      ["fc-other", "在别的机器"],
      ["fc-err-missing", "路径不存在"],
      ["fc-err-notProject", "不是 sandpipe 项目"],
      ["fc-err-broken", "状态文件损坏"],
      ["fc-cmd", "cd {p} &amp;&amp; sandpipe ui"],
      ["fc-empty-guide", "工厂页汇总本机多个项目的进度"],
      ["fc-empty-note", "要加其他项目，运行 sandpipe projects add &lt;路径&gt;。只有一个项目不用登记，登记与否不影响流水线。登记信息只保存在本机。"],
      ["fc-unreg", "当前项目 · 未登记"],
      ["fc-reg-cmd", "sandpipe projects add {p}"],
      ["fc-regfail", "登记文件读不出来"],
      ["fc-fail-msg", "工厂数据加载失败，稍后再试。"],
      ["fc-as-of", "数据时间"],
      ["fc-no-reason", "原因未知"],
      ["fc-stuck-list", "卡住的票"],
      ["fc-more", "还有 {n} 张"],
      ["fc-open", "打开控制台"],
      ["fc-open-hint", "用该控制台终端打印的带 token 链接登录"],
    ] as const) {
      expect(page, id).toContain(`<span id="${id}" hidden>${zh}</span>`);
    }
    // 失败行与它的隐藏文案不能同 id：label(id) 取文档里第一个元素，撞名会读到空的失败行（真浏览器里
    // FC.fail 成了空串）。 / The failure line and its hidden copy must not share an id: label(id) takes the
    // document's first element, so a clash reads the empty failure line (FC.fail became "" in a real browser).
    expect(page.split('id="fc-fail"').length).toBe(2);
    expect(page.split('id="fc-fail-msg"').length).toBe(2);
    // 合计五格的数字都带 id：没有留一个不带 id、永远画 — 的数字格；待审 / 卡住的标签是普通标签，#1323 的
    // 占位说明、title / aria-label / tabindex 与「?」都不在了。 / All five totals numbers carry ids — not one
    // id-less cell drawing — forever is left; the in-review / stuck labels are plain, and #1323's placeholder
    // note, its title / aria-label / tabindex and the "?" are all gone.
    const factorySection = page.slice(page.indexOf('<section data-route="factory" id="route-factory" hidden>'), page.indexOf('<section data-route="infra" id="route-infra" hidden>'));
    expect(factorySection.length).toBeGreaterThan(0);
    const statsRow = factorySection.slice(0, factorySection.indexOf('<p class="lease t-warn" id="fc-fail"'));
    expect(statsRow.match(/<span class="fc-stat-n" id="[^"]+">—<\/span>/g)).toEqual([
      '<span class="fc-stat-n" id="fc-n-running">—</span>',
      '<span class="fc-stat-n" id="fc-n-merged">—</span>',
      '<span class="fc-stat-n" id="fc-n-revert">—</span>',
      '<span class="fc-stat-n" id="fc-n-review">—</span>',
      '<span class="fc-stat-n" id="fc-n-stuck">—</span>',
    ]);
    expect(statsRow).toContain('<span class="fc-stat-l">待审</span>');
    expect(statsRow).toContain(
      '<span class="fc-stat-l">卡住<span class="fc-part" id="fc-incomplete" hidden title="有的项目没有待审 / 卡住数据（工厂快照缺失、损坏或过期），这两格只是已有数据的项目之和">不全</span></span>',
    );
    expect(factorySection).not.toContain("#1323");
    expect(factorySection).not.toContain("kpi-help");
    expect(factorySection).not.toContain("tabindex");
    // 区块整段只读：没有任何按钮，也没有 data-action（ADR 0018 只画不判、ADR 0020 区块里不放操作）。
    // / The whole section is read-only: not a single button and no data-action (ADR 0018 draws, never judges;
    // ADR 0020 keeps actions out of sections).
    expect(factorySection).not.toContain("<button");
    expect(factorySection).not.toContain("data-action");
    // 进工厂路由按需拉一次（照趋势 / 运行环境页），守卫用递增序号 + 可见路由双判。 / Entering the factory route
    // fetches once on demand (like the trends / infra pages), guarded by the rising sequence plus the visible route.
    expect(page).toContain('if (key === "factory") loadFactory();');
    expect(page).toContain('if (seq !== factorySeq || visibleRoute !== "route-factory") return;');
    // 帮助弹窗里 g 的第二键带 f，句子带工厂（七项的旧锁已在看板骨架用例里同步）。 / The help dialog's g second
    // keys carry f and the sentence names factory (the seven-item old locks are synced in the board skeleton case).
    expect(page).toContain('<kbd>g</kbd> <kbd>o</kbd> <kbd>i</kbd> <kbd>d</kbd> <kbd>b</kbd> <kbd>t</kbd> <kbd>f</kbd> <kbd>e</kbd> <kbd>s</kbd>');
    expect(page).toContain("g 后按第二键跳页：总览 / 议题 / 依赖图 / 看板 / 趋势 / 工厂 / 运行环境 / 设置");
    // 样式：合计行五列、卡片网格自适应最小 260px、路径与命令逐字符可换行；≤900px 合计退两列、卡片单列。
    // / Styles: the totals row five columns, the card grid auto-fill at a 260px minimum, paths and commands
    // breaking anywhere; at ≤900px the totals drop to two columns and the cards to a single one.
    const styleLines = consoleStyle().split("\n");
    const rule = (name: string) => styleLines.find((l) => l.startsWith(name)) ?? "";
    expect(rule(".fc-stats {")).toContain("repeat(5, minmax(0,1fr))");
    expect(rule(".fc-cards {")).toContain("repeat(auto-fill, minmax(260px, 1fr))");
    expect(rule(".fc-card {")).toContain("border:1px solid");
    expect(rule(".fc-card-path {")).toContain("overflow-wrap:anywhere");
    expect(rule(".fc-card-cmd {")).toContain("overflow-wrap:anywhere");
    // 样式（#1409）：「当前项目 · 未登记」小标与登记命令逐字符可换行——英文小标与长路径在 390 宽的单列卡里也要
    // 折行、不撑破卡；小标用 warn 变量（深色主题自动跟随）。 / Styles (#1409): the "current project · not
    // registered" tag and the registration command break anywhere — the English tag and a long path must wrap
    // inside a 390-wide single-column card instead of bursting it; the tag rides the warn variable (dark theme follows).
    expect(rule(".fc-unreg {")).toContain("overflow-wrap:anywhere");
    expect(rule(".fc-unreg {")).toContain("var(--warn)");
    expect(rule(".fc-reg-cmd {")).toContain("overflow-wrap:anywhere");
    // 样式（#1382）：「打开控制台」链接与登录提示逐字符可换行——英文提示在 390 宽的单列卡里也要折行、不撑破卡；
    // 链接用链接色、提示是 muted 小字。 / Styles (#1382): the "open console" link and its sign-in hint break
    // anywhere — the English hint must wrap inside a 390-wide single-column card instead of bursting it; the link
    // takes the link color and the hint is muted small print.
    expect(rule(".fc-card-open {")).toContain("overflow-wrap:anywhere");
    expect(rule(".fc-card-open {")).toContain("color:var(--running)");
    expect(rule(".fc-card-open-hint {")).toContain("overflow-wrap:anywhere");
    expect(rule(".fc-card-open-hint {")).toContain("color:var(--muted)");
    expect(rule(".fc-card-open-hint {")).toContain("font-size:12px");
    expect(consoleStyle()).toMatch(/@media \(max-width: 900px\) \{[\s\S]*?\.fc-stats \{ grid-template-columns:repeat\(2, minmax\(0,1fr\)\); \}/);
    expect(consoleStyle()).toMatch(/@media \(max-width: 900px\) \{[\s\S]*?\.fc-cards \{ grid-template-columns:1fr; \}/);
    // 样式（#1380）：卡住列表整块逐字符可换行、最小宽 0、去掉列表符号（200 码点的标题、300 码点的原因在 390 宽的
    // 单列卡里折行，不把卡撑破），列表里没有 nowrap；数据时间是逐字符可换行的小字；「不全」小标不换行（劈成两行
    // 就认不出是一个标记）。 / Styles (#1380): the stuck list block breaks anywhere at a zero minimum width and
    // drops its markers (a 200-code-point title or 300-code-point reason wraps instead of bursting the card even in
    // a 390-wide single column) with no nowrap inside the list; the data time is small print that breaks anywhere;
    // the "incomplete" tag never wraps (split over two lines it stops reading as one tag).
    expect(rule(".fc-stuck {")).toContain("min-width:0");
    expect(rule(".fc-stuck {")).toContain("overflow-wrap:anywhere");
    expect(rule(".fc-stuck-list {")).toContain("list-style:none");
    expect(rule(".fc-stuck-list {")).toContain("margin:0");
    expect(rule(".fc-stuck-list {")).toContain("padding:0");
    expect(rule(".fc-stuck-list {")).toContain("min-width:0");
    expect(rule(".fc-stale {")).toContain("overflow-wrap:anywhere");
    // 「还有 N 张」（#1382 追加）：照 .fc-stale 的 muted 12px 小字。 / "N more" (#1382 follow-up): muted 12px
    // small print like .fc-stale.
    expect(rule(".fc-stuck-more {")).toContain("color:var(--muted)");
    expect(rule(".fc-stuck-more {")).toContain("font-size:12px");
    expect(rule(".fc-part {")).toContain("white-space:nowrap");
    expect(rule(".fc-part {")).toContain("display:inline-block");
    for (const name of [".fc-stuck ", ".fc-stuck-h ", ".fc-stuck-list ", ".fc-stuck-no ", ".fc-stuck-reason "]) {
      expect(rule(name), name).not.toContain("nowrap");
    }
  });

  it("工厂页英文文案（#1322、#1409）：计数名、控制器三态、三种错误说明、空登记说明与「当前项目 · 未登记」标记都是英文", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      for (const [id, en] of [
        ["fc-c-running", "In progress"],
        ["fc-c-merged", "Merged today"],
        ["fc-c-review", "In review"],
        ["fc-c-stuck", "Stuck"],
        ["fc-c-revert", "Revert rate (30d)"],
        ["fc-on", "Running"],
        ["fc-off", "Not running"],
        ["fc-other", "On another host"],
        ["fc-err-missing", "Path not found"],
        ["fc-err-notProject", "Not a sandpipe project"],
        ["fc-err-broken", "State files broken"],
        ["fc-cmd", "cd {p} &amp;&amp; sandpipe ui"],
        ["fc-empty-guide", "The factory page sums up progress across several projects on this machine"],
        ["fc-empty-note", "To add another project, run sandpipe projects add &lt;path&gt;. A single project needs no registration, and registering never affects the pipeline. The registry is saved on this machine only."],
        ["fc-unreg", "Current project · not registered"],
        ["fc-reg-cmd", "sandpipe projects add {p}"],
        ["fc-regfail", "Can&#39;t read the project registry"],
        ["fc-fail-msg", "Factory data failed to load; try again later."],
        ["fc-as-of", "Data as of"],
        ["fc-no-reason", "Reason unknown"],
        ["fc-stuck-list", "Stuck tickets"],
        ["fc-more", "{n} more"],
        ["fc-open", "Open console"],
        ["fc-open-hint", "Sign in with the token link printed in that console&#39;s terminal"],
      ] as const) {
        expect(page, id).toContain(`<span id="${id}" hidden>${en}</span>`);
      }
      // #1409 的文案（空登记说明的标题与正文、「当前项目 · 未登记」标记）在英文页面里是英文：同 id 的隐藏 span 不带
      // 中文版（页面脚本注释里本来就有中文说明文字，所以按 span 比对、不按整页搜中文）；#1322 那句旧引导整页不再出现。
      // / The #1409 copy (the empty-registry note's title and body, the "current project · not registered" tag)
      // is English on the English page: the same hidden spans never carry the Chinese version (the page script's
      // comments hold Chinese prose anyway, so the check matches spans rather than searching the page for Chinese);
      // #1322's old one-sentence guide is gone from the whole page.
      for (const [id, zh] of [
        ["fc-empty-guide", "工厂页汇总本机多个项目的进度"],
        ["fc-empty-note", "要加其他项目，运行 sandpipe projects add &lt;路径&gt;。"],
        ["fc-unreg", "当前项目 · 未登记"],
      ] as const) {
        expect(page, id).not.toContain(`<span id="${id}" hidden>${zh}`);
      }
      expect(page).not.toContain("还没登记项目：运行 sandpipe projects add");
      // 合计行的待审 / 卡住标签与「不全」小标内联英文（#1380）：小标默认隐藏，标题（悬停）说明合计只是已有数据的
      // 项目之和；#1323 的占位说明不再出现。 / The totals row's in-review / stuck labels and the "incomplete"
      // tag inline English (#1380): the tag is hidden by default, its hover title explains the totals sum only the
      // projects that carry the data; #1323's placeholder note is gone.
      const factorySection = page.slice(page.indexOf('<section data-route="factory" id="route-factory" hidden>'), page.indexOf('<section data-route="infra" id="route-infra" hidden>'));
      expect(factorySection.length).toBeGreaterThan(0);
      expect(factorySection).toContain('<span class="fc-stat-l">In review</span>');
      // 合计行「在做」的英文与项目卡格子一致写「In progress」（#1382 追加，和看板用词一致），不再是「In flight」。
      // / The totals row's in-progress label matches the card cells' "In progress" (#1382 follow-up, the board's
      // wording), no longer "In flight".
      expect(factorySection).toContain('<span class="fc-stat-n" id="fc-n-running">—</span><span class="fc-stat-l">In progress</span>');
      expect(factorySection).not.toContain("In flight");
      expect(factorySection).toContain(
        '<span class="fc-stat-l">Stuck<span class="fc-part" id="fc-incomplete" hidden title="Some projects carry no in-review / stuck data (factory snapshot missing, corrupt or stale); the two cells sum only the projects that have it">Incomplete</span></span>',
      );
      expect(factorySection).not.toContain("#1323");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("工厂页渲染（#1322、#1380）：fcNum / fcPct 的 null 与非有限数回 —、renderFactory 照 /api/factory 画合计与卡片、待审 / 卡住为 null 画 —、过期的卡标数据时间、卡住票列表只用 textContent（无原因写原因未知、坏条目跳过）、带合法 consoleUrl 的卡出「打开控制台」链接与登录提示而不带或不合法只画启动命令（#1382）、带 unregistered 的卡出「当前项目 · 未登记」标记与登记命令而错误卡只出标记、不是 true 什么都不画、路径里的特殊字符只成文字（#1409）、forgeIncomplete 出「不全」、错误卡只画错误说明、空登记出说明文字与登记读不了进说明、bad shape 与拉取失败进失败行（连新两格与小标一起清）、守卫丢弃离开页面后的响应", async () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    class FcEl {
      kids: FcEl[] = [];
      tag = "";
      #text = "";
      className = "";
      hidden = false;
      title = "";
      href = "";
      target = "";
      rel = "";
      attrs: Record<string, string> = {};
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.kids = [];
        this.#text = v;
      }
      appendChild(c: FcEl): void {
        this.kids.push(c);
      }
      setAttribute(k: string, v: string): void {
        if (k === "class") this.className = v;
        else this.attrs[k] = v;
      }
      getAttribute(k: string): string | null {
        return k === "class" ? this.className : this.attrs[k] ?? null;
      }
    }
    const mkDoc = (els: Map<string, FcEl>) => ({
      getElementById: (id: string): FcEl => {
        let e = els.get(id);
        if (!e) {
          e = new FcEl();
          els.set(id, e);
        }
        return e;
      },
      createElement: (tag: string): FcEl => {
        const e = new FcEl();
        e.tag = tag;
        return e;
      },
      createElementNS: (_ns: string, tag: string): FcEl => {
        const e = new FcEl();
        e.tag = tag;
        return e;
      },
    });
    const FC = {
      c: { running: "在做", merged: "今日合并", review: "待审", stuck: "卡住", revert: "回滚率 30 天" },
      on: "在跑",
      off: "未在跑",
      other: "在别的机器",
      err: { missing: "路径不存在", notProject: "不是 sandpipe 项目", broken: "状态文件损坏" },
      cmd: "cd {p} && sandpipe ui",
      emptyGuide: "工厂页汇总本机多个项目的进度",
      emptyNote: "要加其他项目，运行 sandpipe projects add <路径>。只有一个项目不用登记，登记与否不影响流水线。登记信息只保存在本机。",
      unreg: "当前项目 · 未登记",
      regCmd: "sandpipe projects add {p}",
      regfail: "登记文件读不出来",
      fail: "工厂数据加载失败，稍后再试。",
      asOf: "数据时间",
      noReason: "原因未知",
      stuckList: "卡住的票",
      more: "还有 {n} 张",
      open: "打开控制台",
      openHint: "用该控制台终端打印的带 token 链接登录",
    };
    const CTRL = {
      online: { icon: "i-ok", cls: "t-ok" },
      offline: { icon: "i-action", cls: "t-action" },
      otherHost: { icon: "i-warn", cls: "t-warn" },
    };
    const icon = (name: string): FcEl => {
      const svg = new FcEl();
      svg.tag = "svg";
      svg.setAttribute("class", "i");
      svg.setAttribute("aria-hidden", "true");
      const use = new FcEl();
      use.tag = "use";
      use.setAttribute("href", "#" + name);
      svg.appendChild(use);
      return svg;
    };
    type FcApi = {
      fcNum(v: unknown): string;
      fcPct(v: unknown): string;
      renderFactory(data: unknown): void;
      loadFactory(): void;
    };
    const mkApi = (route: string): { doc: ReturnType<typeof mkDoc>; api: FcApi; resolve: (data: unknown) => Promise<void>; reject: () => Promise<void> } => {
      const els: Map<string, FcEl> = new Map();
      // 「不全」小标在骨架里默认隐藏（照页面）。 / The "incomplete" tag starts hidden as in the page's skeleton.
      els.set("fc-incomplete", Object.assign(new FcEl(), { hidden: true }));
      const doc = mkDoc(els);
      let resolveFetch: ((d: unknown) => void) | null = null;
      let rejectFetch: (() => void) | null = null;
      const fetchStub = (): Promise<unknown> =>
        new Promise((resolve, reject) => {
          resolveFetch = (d: unknown) => resolve({ ok: true, json: () => Promise.resolve(d) });
          rejectFetch = () => reject(new Error("fetch failed"));
        });
      // fcCard 的数据时间行用页面自己的 fmtShort：从页面源码里取出来（连同它调的 fmtT、pad2）单独求值成真函数再
      // 注入——new Function 的作用域里没有页面的其他函数，不注入就 ReferenceError。 / fcCard's data-as-of line
      // uses the page's own fmtShort: taken out of the page source (with the fmtT and pad2 it calls), evaluated
      // into the real function on its own and injected — new Function's scope holds none of the page's other
      // functions, so without the injection it is a ReferenceError.
      const fmtShort = new Function([grab("pad2"), grab("fmtT"), grab("fmtShort")].join("\n") + "\nreturn fmtShort;")() as (t: number, now: number) => string;
      const api = new Function(
        "document", "FC", "CTRL", "icon", "visibleRoute", "factorySeq", "fetch", "fmtShort",
        [
          grab("fcNum"),
          grab("fcPct"),
          grab("fcIsNum"),
          grab("fcOk"),
          grab("fcCard"),
          grab("fcFail"),
          grab("renderFactory"),
          grab("loadFactory"),
        ].join("\n") +
          "\nreturn { fcNum: fcNum, fcPct: fcPct, renderFactory: renderFactory, loadFactory: loadFactory };",
      )(doc, FC, CTRL, icon, route, 0, fetchStub, fmtShort) as FcApi;
      const flush = async (): Promise<void> => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      };
      return {
        doc,
        api,
        resolve: async (data: unknown): Promise<void> => {
          resolveFetch!(data);
          await flush();
        },
        reject: async (): Promise<void> => {
          rejectFetch!();
          await flush();
        },
      };
    };
    // 数字与比率：null / 非有限数回 —，0 是合法值写 0；比率四舍五入到百分比。 / Numbers and rates: null and
    // non-finite read —, 0 is a legal value and writes 0; rates round to a percentage.
    const numApi = mkApi("route-factory");
    expect(numApi.api.fcNum(null)).toBe("—");
    expect(numApi.api.fcNum(0)).toBe("0");
    expect(numApi.api.fcNum(3)).toBe("3");
    expect(numApi.api.fcNum(Number.NaN)).toBe("—");
    expect(numApi.api.fcNum(Number.POSITIVE_INFINITY)).toBe("—");
    expect(numApi.api.fcNum("5")).toBe("—");
    expect(numApi.api.fcNum(undefined)).toBe("—");
    expect(numApi.api.fcPct(null)).toBe("—");
    expect(numApi.api.fcPct(0)).toBe("0%");
    expect(numApi.api.fcPct(0.1452)).toBe("15%");
    expect(numApi.api.fcPct(1)).toBe("100%");
    expect(numApi.api.fcPct(Number.NaN)).toBe("—");
    expect(numApi.api.fcPct("10%")).toBe("—");
    const doc = numApi.doc;
    const api = numApi.api;
    // 满数据的工厂：合计三格照 totals（回滚率四舍五入到百分比），三张卡——A 在跑带四数与比率、B 零数字
    // （revertRate null 画 —）、C 错误卡只画错误说明（没有计数格与启动命令）。 / A full factory: the three
    // totals ride totals (the rate rounded to a percentage), three cards — A running with its four numbers and
    // rate, B all zeros (a null revertRate draws —), C the error card drawing only its error note (no count
    // cells, no launch command).
    api.renderFactory({
      at: "2026-12-30T12:00:00.000Z",
      empty: false,
      totals: { running: 2, mergedToday: 3, revertRate: 0.1452 },
      projects: [
        { name: "demo-a", path: "/tmp/a", controller: "online", counts: { running: 2, mergedToday: 3, review: null, stuck: null }, stuckCards: null, revertRate: 0.25, merged30: 4, reverted30: 1 },
        { name: "demo-b", path: "/tmp/b", controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 },
        { name: "demo-c", path: "/tmp/c", error: "broken", controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 },
      ],
    });
    const t = (id: string): string => doc.getElementById(id).textContent;
    expect(t("fc-n-running")).toBe("2");
    expect(t("fc-n-merged")).toBe("3");
    expect(t("fc-n-revert")).toBe("15%");
    expect(doc.getElementById("fc-empty").hidden).toBe(true);
    expect(doc.getElementById("fc-fail").hidden).toBe(true);
    const cards = doc.getElementById("fc-cards").kids;
    expect(cards).toHaveLength(3);
    const cellN = (card: FcEl, i: number): string => card.kids.find((k) => k.className === "fc-grid")!.kids[i].kids[0].textContent;
    const cellL = (card: FcEl, i: number): string => card.kids.find((k) => k.className === "fc-grid")!.kids[i].kids[1].textContent;
    expect(cards[0]!.className).toBe("fc-card");
    expect(cards[0]!.kids[0].textContent).toBe("demo-a");
    expect(cards[0]!.kids[1].textContent).toBe("/tmp/a");
    // 控制器徽标：图标（use 的 href）+ 文字，两重编码都齐。 / The controller badge: icon (the use's href) plus
    // text, both encoding legs present.
    const badge = cards[0]!.kids[2];
    expect(badge.className).toContain("fc-ctl");
    expect(badge.className).toContain("t-ok");
    expect(badge.kids[0].tag).toBe("svg");
    expect(badge.kids[0].kids[0].getAttribute("href")).toBe("#i-ok");
    expect(badge.kids[1].textContent).toBe("在跑");
    expect(cellN(cards[0]!, 0)).toBe("2");
    expect(cellL(cards[0]!, 0)).toBe("在做");
    expect(cellN(cards[0]!, 1)).toBe("3");
    expect(cellL(cards[0]!, 1)).toBe("今日合并");
    expect(cellN(cards[0]!, 2)).toBe("—");
    expect(cellL(cards[0]!, 2)).toBe("待审");
    expect(cellN(cards[0]!, 3)).toBe("—");
    expect(cellN(cards[0]!, 4)).toBe("25%");
    expect(cellL(cards[0]!, 4)).toBe("回滚率 30 天");
    // B：offline 徽标（t-action）、revertRate null 画 —、命令行用卡上的路径拼。 / B: the offline badge
    // (t-action), a null revertRate drawing —, the command line built from the card's path.
    expect(cards[1]!.kids[2].className).toContain("t-action");
    expect(cellN(cards[1]!, 4)).toBe("—");
    const cmdOf = (card: FcEl): FcEl => card.kids.find((k) => k.className === "fc-card-cmd")!;
    expect(cmdOf(cards[1]!).textContent).toBe("cd /tmp/b && sandpipe ui");
    // C：错误卡带 fc-card-err 修饰类、只画错误说明——没有控制器徽标、计数格与命令。 / C: the error card with
    // the fc-card-err modifier draws only its error note — no controller badge, count cells or command.
    expect(cards[2]!.className).toBe("fc-card fc-card-err");
    expect(cards[2]!.kids.some((k) => k.className === "fc-grid")).toBe(false);
    expect(cards[2]!.kids.some((k) => k.className === "fc-card-cmd")).toBe(false);
    expect(cards[2]!.kids.some((k) => k.className === "fc-ctl")).toBe(false);
    expect(cards[2]!.kids.map((k) => k.textContent)).toEqual(["demo-c", "/tmp/c", "状态文件损坏"]);
    // 错误码映射：missing / notProject 各回各的说明，认不出的码原样写（服务端文本，textContent 兜住）。
    // / The error-code mapping: missing and notProject each read their own note, an unknown code written raw
    // (server text, held by textContent).
    api.renderFactory({
      at: "2026-12-30T12:00:00.000Z",
      empty: false,
      totals: { running: 0, mergedToday: 0, revertRate: null },
      projects: [
        { name: "m", path: "/tmp/m", error: "missing", controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 },
        { name: "n", path: "/tmp/n", error: "notProject", controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 },
        { name: "u", path: "/tmp/u", error: "mystery", controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 },
      ],
    });
    const cards2 = doc.getElementById("fc-cards").kids;
    expect(cards2[0]!.kids[2].textContent).toBe("路径不存在");
    expect(cards2[1]!.kids[2].textContent).toBe("不是 sandpipe 项目");
    expect(cards2[2]!.kids[2].textContent).toBe("mystery");
    // 控制器三态的另外两种：otherHost 画警示徽标「在别的机器」；认不出的值退回「未在跑」（关着比开着保守）。
    // / The controller's other states: otherHost draws the warn badge "on another host"; an unknown value falls
    // back to "not running" (off is the conservative read).
    api.renderFactory({
      at: "2026-12-30T12:00:00.000Z",
      empty: false,
      totals: { running: 0, mergedToday: 0, revertRate: null },
      projects: [
        { name: "o", path: "/tmp/o", controller: "otherHost", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 },
        { name: "x", path: "/tmp/x", controller: "zombie", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 },
      ],
    });
    const cards3 = doc.getElementById("fc-cards").kids;
    expect(cards3[0]!.kids[2].className).toContain("t-warn");
    expect(cards3[0]!.kids[2].kids[0].kids[0].getAttribute("href")).toBe("#i-warn");
    expect(cards3[0]!.kids[2].kids[1].textContent).toBe("在别的机器");
    expect(cards3[1]!.kids[2].className).toContain("t-action");
    expect(cards3[1]!.kids[2].kids[0].kids[0].getAttribute("href")).toBe("#i-action");
    expect(cards3[1]!.kids[2].kids[1].textContent).toBe("未在跑");
    // 后面各段共用的一张普通好卡（在跑、零数）。 / One plain good card (running, all zeros) shared by the sections below.
    const plain = { name: "a", path: "/tmp/a", controller: "online", counts: { running: 1, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 };
    // —— 「当前项目 · 未登记」标记与登记命令（#1408 / #1409）——
    // 只认 unregistered === true（数据层只给当前项目没登记的那一张卡）：正常卡在路径下画小标、启动命令下再画一行登记
    // 命令 sandpipe projects add <卡的 path>；错误卡（目录不存在 / 不是 sandpipe 项目）只画小标、不给登记命令（登记
    // 一个不是 sandpipe 项目的目录没有意义）；不是 true（缺键、字符串、数字、对象、null）什么都不画。文字只经
    // textContent——路径带标签、&、引号、反斜杠、控制字符、近形字符、超长串时原样成文字、不生出元素；fcOk 不看这个
    // 字段，坏值不让整页进失败行。
    // / —— The "current project · not registered" tag and the registration command (#1408 / #1409) ——
    // Only unregistered === true counts (the data layer sets it on the one card of an unregistered current
    // project): a normal card draws the tag under its path and the registration command sandpipe projects add
    // <the card's path> under its launch command; an error card (a missing directory / not a sandpipe project) draws
    // the tag only and no registration command (registering a non-sandpipe directory is pointless); anything but
    // true (no key, a string, a number, an object, null) draws nothing. Text rides textContent only — a path with
    // tags, ampersands, quotes, backslashes, control characters, look-alike characters or an overlong run turns into
    // literal text and spawns no element; fcOk never looks at the field, so a bad value never sends the whole page
    // into the failure line.
    const draw = (projects: unknown[], extra: Record<string, unknown> = {}): FcEl[] => {
      api.renderFactory({ at: "2026-12-30T12:00:00.000Z", empty: false, totals: { running: 0, mergedToday: 0, revertRate: null }, projects, ...extra });
      return doc.getElementById("fc-cards").kids;
    };
    const unregOf = (card: FcEl): FcEl | undefined => card.kids.find((k) => k.className === "fc-unreg");
    const regOf = (card: FcEl): FcEl | undefined => card.kids.find((k) => k.className === "fc-reg-cmd");
    // 正常卡：小标紧跟路径（在徽标与计数格之前）、是一行纯文字；登记命令是启动命令下面的一个 code 元素，命令里的
    // 路径就是卡上的 path。 / A normal card: the tag sits right under the path (before the badge and the count
    // cells) as one line of plain text; the registration command is a code element under the launch command and
    // carries the card's own path.
    const marked = draw([{ ...plain, path: "/tmp/current", unregistered: true }])[0]!;
    expect(marked.className).toBe("fc-card");
    expect(marked.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-unreg", "fc-ctl t-ok", "fc-grid", "fc-card-cmd", "fc-reg-cmd"]);
    expect(marked.kids[2]!.tag).toBe("span");
    expect(marked.kids[2]!.textContent).toBe("当前项目 · 未登记");
    expect(marked.kids[2]!.kids).toHaveLength(0);
    expect(marked.kids[5]!.textContent).toBe("cd /tmp/current && sandpipe ui");
    expect(marked.kids[6]!.tag).toBe("code");
    expect(marked.kids[6]!.textContent).toBe("sandpipe projects add /tmp/current");
    expect(marked.kids[6]!.kids).toHaveLength(0);
    expect(doc.getElementById("fc-fail").hidden).toBe(true);
    // 带「打开控制台」链接时登记命令仍在最下面（链接 → 提示 → 启动命令 → 登记命令）。 / With the "open console"
    // link the registration command still comes last (link → hint → launch command → registration command).
    const markedOpen = draw([{ ...plain, path: "/tmp/current", unregistered: true, consoleUrl: "http://127.0.0.1:4567/" }])[0]!;
    expect(markedOpen.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-unreg", "fc-ctl t-ok", "fc-grid", "fc-card-open", "fc-card-open-hint", "fc-card-cmd", "fc-reg-cmd"]);
    expect(markedOpen.kids[8]!.textContent).toBe("sandpipe projects add /tmp/current");
    // 路径里的特殊字符只成文字：标签、&、两种引号、反斜杠、控制字符（TAB / LF / CR / NUL）、双向控制符、近形字符、空串、
    // 超长串，另有 String.replace 会当成替换模式的 $ 写法和路径自己带的 {p} 占位（所以用 split().join() 整串替换）——
    // 标记与命令都是原样的一行文字，不生出 img / script 之类的元素，整页不进失败行。 / Special characters in the
    // path stay text: tags, ampersands, both quotes, a backslash, control characters (TAB / LF / CR / NUL), a bidi
    // control, look-alike characters, an empty string and an overlong run, plus the $ spellings String.replace would
    // read as replacement patterns and a {p} placeholder inside the path itself (hence the whole-string
    // split().join()) — the tag and the command are the same literal line, no img / script element ever appears, and
    // the whole page stays out of the failure line.
    const oddPaths = [
      ["标签", "<img src=x onerror=alert(1)>"],
      ["script 标签", "</code><script>alert(1)</script>"],
      ["&", "/tmp/a&b"],
      ["实体", "/tmp/&lt;img&gt;"],
      ["双引号", '/tmp/a"b'],
      ["单引号", "/tmp/a'b"],
      ["反斜杠", "/tmp/a\\b"],
      ["TAB", "/tmp/a\tb"],
      ["LF", "/tmp/a\nb"],
      ["CR", "/tmp/a\rb"],
      ["NUL", "/tmp/a\0b"],
      ["双向控制符", "/tmp/a\u202Eb"],
      ["全角斜杠", "/tmp/ａ/ｂ"],
      ["西里尔字母", "/tmp/с"],
      ["$ 替换模式", "/tmp/$&$1$'"],
      ["占位符本身", "/tmp/{p}"],
      ["空串", ""],
      ["超长串", `/${"x".repeat(5000)}`],
    ] as const;
    for (const [label, path] of oddPaths) {
      const card = draw([{ ...plain, path, unregistered: true }])[0]!;
      expect(unregOf(card)?.textContent, label).toBe("当前项目 · 未登记");
      const reg = regOf(card);
      expect(reg?.tag, label).toBe("code");
      expect(reg?.textContent, label).toBe(`sandpipe projects add ${path}`);
      expect(reg?.kids, label).toHaveLength(0);
      expect(card.kids.map((k) => k.tag).join(","), label).not.toMatch(/img|script/);
      expect(doc.getElementById("fc-fail").hidden, label).toBe(true);
    }
    // 错误卡（目录不存在 / 不是 sandpipe 项目 / 状态文件损坏）带标志：只多一个小标（路径下、错误说明前），不给登记
    // 命令——登记一个不是 sandpipe 项目的目录没有意义。 / An error card (a missing directory / not a sandpipe
    // project / broken state files) with the flag: only the tag is added (under the path, before the error note),
    // no registration command — registering a non-sandpipe directory is pointless.
    for (const error of ["missing", "notProject", "broken"] as const) {
      const card = draw([{ ...plain, path: "/tmp/current", unregistered: true, error }])[0]!;
      expect(card.className, error).toBe("fc-card fc-card-err");
      expect(card.kids.map((k) => k.className), error).toEqual(["fc-card-name", "fc-card-path", "fc-unreg", "fc-card-errnote"]);
      expect(unregOf(card)?.textContent, error).toBe("当前项目 · 未登记");
      expect(regOf(card), error).toBeUndefined();
      expect(card.kids.some((k) => k.className === "fc-card-cmd"), error).toBe(false);
    }
    // 不是 true：缺键、字符串（"true" / "yes"）、数字 1、对象、null——正常卡与错误卡都不画标记和登记命令，卡和没有
    // 这个字段时一模一样，整页不进失败行（fcOk 不看这个字段）。 / Anything but true: no key, a string ("true" /
    // "yes"), the number 1, an object, null — neither a normal card nor an error card draws the tag or the
    // registration command, each card is exactly what it is without the field, and the whole page stays out of the
    // failure line (fcOk never looks at the field).
    const [noKey, noKeyErr] = draw([plain, { ...plain, path: "/tmp/e", error: "missing" }]);
    expect(noKey!.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-ctl t-ok", "fc-grid", "fc-card-cmd"]);
    expect(unregOf(noKey!)).toBeUndefined();
    expect(regOf(noKey!)).toBeUndefined();
    expect(noKeyErr!.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-card-errnote"]);
    for (const bad of [undefined, "true", "yes", 1, {}, null] as const) {
      const [card, errCard] = draw([
        { ...plain, unregistered: bad },
        { ...plain, path: "/tmp/e", error: "missing", unregistered: bad },
      ]);
      expect(card!.kids.map((k) => k.className), String(bad)).toEqual(["fc-card-name", "fc-card-path", "fc-ctl t-ok", "fc-grid", "fc-card-cmd"]);
      expect(unregOf(card!), String(bad)).toBeUndefined();
      expect(regOf(card!), String(bad)).toBeUndefined();
      expect(errCard!.kids.map((k) => k.className), String(bad)).toEqual(["fc-card-name", "fc-card-path", "fc-card-errnote"]);
      expect(unregOf(errCard!), String(bad)).toBeUndefined();
      expect(regOf(errCard!), String(bad)).toBeUndefined();
      expect(doc.getElementById("fc-fail").hidden, String(bad)).toBe(true);
    }
    // —— 「打开控制台」链接（#1382）—— / —— The "open console" link (#1382) ——
    // 卡带合法 consoleUrl（页面再校验 ^http://127\.0\.0\.1:\d{1,5}/$，只监听本机）：卡底出链接与登录提示，顺序是
    // 链接 → 提示 → 启动命令（命令照旧保留——链接打开的是没登录的页面，命令是另一条路）；href 原样、新标签页、
    // rel 带 noopener noreferrer，文字只经 textContent。
    // / A card with a legal consoleUrl (re-validated by the page against ^http://127\.0\.0\.1:\d{1,5}/$, loopback
    // only): the card's foot gains the link and its sign-in hint, ordered link → hint → launch command (the command
    // stays — the link opens an unsigned-in page, the command is the other way in); href verbatim, a new tab, rel
    // carrying noopener noreferrer, text riding textContent only.
    const withUrl = (consoleUrl: unknown, extra: Record<string, unknown> = {}): FcEl[] => {
      api.renderFactory({ at: "2026-12-30T12:00:00.000Z", empty: false, totals: { running: 1, mergedToday: 0, revertRate: null }, projects: [{ ...plain, ...extra, consoleUrl }] });
      return doc.getElementById("fc-cards").kids;
    };
    const openOf = (card: FcEl): FcEl | undefined => card.kids.find((k) => k.className === "fc-card-open");
    const hintOf = (card: FcEl): FcEl | undefined => card.kids.find((k) => k.className === "fc-card-open-hint");
    for (const url of ["http://127.0.0.1:4567/", "http://127.0.0.1:1/", "http://127.0.0.1:65535/"]) {
      const card = withUrl(url)[0]!;
      const link = openOf(card);
      expect(link, url).toBeDefined();
      expect(link!.tag).toBe("a");
      expect(link!.href).toBe(url);
      expect(link!.href).not.toContain("token");
      expect(link!.target).toBe("_blank");
      expect(link!.rel).toBe("noopener noreferrer");
      expect(link!.textContent).toBe("打开控制台");
      expect(hintOf(card)?.textContent).toBe("用该控制台终端打印的带 token 链接登录");
      // 顺序：链接 → 提示 → 启动命令；命令行照旧在，卡上别的格子不受影响。 / Order: link → hint → launch
      // command; the command line stays and the card's other cells are untouched.
      expect(card.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-ctl t-ok", "fc-grid", "fc-card-open", "fc-card-open-hint", "fc-card-cmd"]);
      expect(cmdOf(card).textContent).toBe("cd /tmp/a && sandpipe ui");
      expect(doc.getElementById("fc-fail").hidden).toBe(true);
    }
    // 不带或不合法：只显示启动命令，不出链接与提示，整页不进失败行（fcOk 不看 consoleUrl，坏值天然只影响链接）。
    // / Missing or illegal: only the launch command shows, no link or hint, and the whole page never lands in the
    // failure line (fcOk never looks at consoleUrl, so a bad value only costs the link).
    const noLink = (card: FcEl, label: string): void => {
      expect(openOf(card), label).toBeUndefined();
      expect(hintOf(card), label).toBeUndefined();
      expect(card.kids.map((k) => k.className), label).toEqual(["fc-card-name", "fc-card-path", "fc-ctl t-ok", "fc-grid", "fc-card-cmd"]);
      expect(cmdOf(card).textContent, label).toBe("cd /tmp/a && sandpipe ui");
      expect(doc.getElementById("fc-fail").hidden, label).toBe(true);
    };
    // 字段缺失（键不在）与各种坏值：别的协议、别的主机、带查询串 / 路径 / 用户信息、空串、控制字符（TAB / LF /
    // CR）、反斜杠、近形字符（全角数字、西里尔字母）、超长串。 / A missing field (no key) and the bad values:
    // another scheme, another host, a query string / path / user info, an empty string, control characters (TAB /
    // LF / CR), a backslash, look-alikes (full-width digits, a Cyrillic letter) and an overlong string.
    api.renderFactory({ at: "2026-12-30T12:00:00.000Z", empty: false, totals: { running: 1, mergedToday: 0, revertRate: null }, projects: [plain] });
    noLink(doc.getElementById("fc-cards").kids[0]!, "缺失");
    const badUrls: [string, unknown][] = [
      ["数字", 4567],
      ["null", null],
      ["对象", { href: "http://127.0.0.1:1/" }],
      ["数组", ["http://127.0.0.1:1/"]],
      ["javascript:", "javascript:alert(1)"],
      ["data:", "data:text/html,<script>alert(1)</script>"],
      ["https", "https://127.0.0.1:1/"],
      ["localhost", "http://localhost:1/"],
      ["带 token", "http://127.0.0.1:1/?token=x"],
      ["带路径", "http://127.0.0.1:1/x"],
      ["带片段", "http://127.0.0.1:1/#x"],
      ["空串", ""],
      ["只有协议", "http://"],
      ["无端口", "http://127.0.0.1/"],
      ["无结尾斜杠", "http://127.0.0.1:1"],
      ["大写协议", "HTTP://127.0.0.1:1/"],
      ["端口 0 位", "http://127.0.0.1:/"],
      ["端口 6 位", "http://127.0.0.1:123456/"],
      ["端口带加号", "http://127.0.0.1:+1/"],
      ["用户信息", "http://user:pass@127.0.0.1:1/"],
      ["别的本机地址", "http://127.0.0.2:1/"],
      ["别的网段", "http://192.168.1.2:1/"],
      ["前导空格", " http://127.0.0.1:1/"],
      ["尾随空格", "http://127.0.0.1:1/ "],
      ["前导 TAB", "\thttp://127.0.0.1:1/"],
      ["尾随 LF", "http://127.0.0.1:1/\n"],
      ["尾随 CR", "http://127.0.0.1:1/\r"],
      ["第二行", "http://127.0.0.1:1/\nhttp://evil.example/"],
      ["反斜杠", "http://127.0.0.1:1/\\"],
      ["反斜杠当斜杠", "http:\\/\\/127.0.0.1:1\\/"],
      ["全角数字端口", "http://127.0.0.1:１２/"],
      ["西里尔字母 о", "httоp://127.0.0.1:1/"],
      ["带标签", "<a href=http://127.0.0.1:1/>"],
      ["超长串", `http://127.0.0.1:${"1".repeat(5000)}/`],
      ["超长路径", `http://127.0.0.1:1/${"x".repeat(5000)}`],
    ];
    for (const [label, url] of badUrls) noLink(withUrl(url)[0]!, label);
    // 错误卡带合法 consoleUrl（数据层不会这么给，页面也不认）：仍只画错误说明，没有链接。 / An error card
    // with a legal consoleUrl (the data layer never sends one, and the page ignores it anyway): still only the
    // error note, no link.
    const errCard = withUrl("http://127.0.0.1:4567/", { error: "broken" })[0]!;
    expect(errCard.className).toBe("fc-card fc-card-err");
    expect(openOf(errCard)).toBeUndefined();
    expect(errCard.kids.map((k) => k.textContent)).toEqual(["a", "/tmp/a", "状态文件损坏"]);
    // 链接与卡住票列表、数据时间并存：链接仍在启动命令正上方。 / The link beside a stuck list and a data time:
    // it still sits right above the launch command.
    const busy = withUrl("http://127.0.0.1:4567/", { forgeAt: "2026-12-30T03:00:00.000Z", stuckCards: [{ issue: 7, title: "卡住的票", reason: "等人" }] })[0]!;
    expect(busy.kids.map((k) => k.className)).toEqual(["fc-card-name", "fc-card-path", "fc-ctl t-ok", "fc-grid", "fc-stale", "fc-stuck", "fc-card-open", "fc-card-open-hint", "fc-card-cmd"]);
    // —— 卡住票列表与数据时间（#1380）—— / —— The stuck-ticket list and the data time (#1380) ——
    // A 的新鲜快照：待审 4、卡住 6，列表是数据层截好的前 5 张（页面不再截）；没有原因的行写「原因未知」；标题与
    // 原因只经 textContent——带标签的标题、控制字符、反斜杠、近形字符、超长串都原样成文字，不进 innerHTML。
    // B 的快照过期：两格 null 画 —，forgeAt 还在 → 卡上标出「数据时间」（同一天只出 HH:MM，跨天补 MM/DD，完整
    // ISO 放 title）；stuckCards null 不画列表（不能当成没卡住）。C 没有文件（forgeAt null）：只画 —、没有数据
    // 时间行。D 有数据而真没有卡住：卡住画 0、空列表不画列表。
    // / A's fresh snapshot: review 4, stuck 6, the list being the data layer's own first 5 (the page never
    // truncates); a row without a reason reads "reason unknown"; titles and reasons ride textContent only — a
    // tagged title, control characters, backslashes, look-alike characters and overlong strings all turn into
    // literal text, never innerHTML. B's stale snapshot: both null cells draw — and forgeAt still rides, so the
    // card carries the "data as of" line (HH:MM on the same day, an MM/DD prefix across days, the full ISO on the
    // title); stuckCards null draws no list (it must not read as nothing stuck). C with no file (forgeAt null):
    // — only, no data line. D with data and nothing stuck: stuck draws 0 and the empty list draws no list.
    const local = (d: number, h: number, m: number): number => new Date(2026, 11, d, h, m, 0).getTime();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(local(30, 12, 0));
    try {
      const base = { revertRate: null, merged30: 0, reverted30: 0 };
      const longTitle = "长".repeat(200);
      const longReason = "因".repeat(300);
      const rows = [
        { issue: 1380, title: "工厂页画待审 / 卡住数与卡住票列表", reason: "等 #1379 合并" },
        { issue: 1381, title: "<img src=x onerror=alert(1)> 标题", reason: "" },
        { issue: 1382, title: "控制台写运行记录" },
        { issue: 1383, title: "\\ 反斜杠 \" 引号 \u202e 近形", reason: "原因\t含 TAB" },
        { issue: 1384, title: longTitle, reason: longReason },
      ];
      api.renderFactory({
        at: new Date(local(30, 12, 0)).toISOString(),
        empty: false,
        totals: { running: 1, mergedToday: 0, review: 6, stuck: 6, revertRate: null, forgeIncomplete: true },
        projects: [
          { name: "a", path: "/tmp/a", ...base, controller: "online", counts: { running: 1, mergedToday: 0, review: 4, stuck: 6 }, forgeAt: new Date(local(30, 11, 50)).toISOString(), stuckCards: rows },
          { name: "b", path: "/tmp/b", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, forgeAt: new Date(local(30, 11, 20)).toISOString(), stuckCards: null },
          { name: "b2", path: "/tmp/b2", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, forgeAt: new Date(local(29, 23, 40)).toISOString(), stuckCards: null },
          { name: "c", path: "/tmp/c", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, forgeAt: null, stuckCards: null },
          { name: "d", path: "/tmp/d", ...base, controller: "online", counts: { running: 0, mergedToday: 0, review: 2, stuck: 0 }, forgeAt: new Date(local(30, 11, 55)).toISOString(), stuckCards: [] },
        ],
      });
      expect(doc.getElementById("fc-fail").hidden).toBe(true);
      const byClass = (card: FcEl, cls: string): FcEl | undefined => card.kids.find((k) => k.className === cls);
      const fc = doc.getElementById("fc-cards").kids;
      expect(fc).toHaveLength(5);
      // —— 合计行（#1380）：待审 / 卡住两格照 totals（各项目之和：待审 4 + 2、卡住 6 + 0）；B、B2、C 三张好卡缺数据
      // → forgeIncomplete true，「不全」小标显出来。
      // / —— The totals row (#1380): the in-review / stuck cells ride totals (the projects' sums: review 4 + 2,
      // stuck 6 + 0); the three good cards B, B2 and C lack data → forgeIncomplete true and the "incomplete" tag
      // shows.
      expect(doc.getElementById("fc-n-review").textContent).toBe("6");
      expect(doc.getElementById("fc-n-stuck").textContent).toBe("6");
      expect(doc.getElementById("fc-incomplete").hidden).toBe(false);
      // A：待审 4、卡住 6（照出全量，不是列表的 5 行）；列表 = 标题行 + <ul>，五行「#号 标题 · 原因」三个 span。
      // / A: review 4, stuck 6 (the full count, not the list's 5 rows); the list = a heading plus a <ul> with
      // five "#no title · reason" rows of three spans each.
      expect(cellN(fc[0]!, 2)).toBe("4");
      expect(cellL(fc[0]!, 2)).toBe("待审");
      expect(cellN(fc[0]!, 3)).toBe("6");
      expect(cellL(fc[0]!, 3)).toBe("卡住");
      const stuck = byClass(fc[0]!, "fc-stuck");
      expect(stuck, "A 的卡住列表 / A's stuck list").toBeDefined();
      expect(stuck!.kids[0]!.className).toBe("fc-stuck-h");
      expect(stuck!.kids[0]!.textContent).toBe("卡住的票");
      const list = stuck!.kids[1]!;
      expect(list.tag).toBe("ul");
      expect(list.className).toBe("fc-stuck-list");
      expect(list.kids.map((li) => li.tag)).toEqual(["li", "li", "li", "li", "li"]);
      expect(list.kids.map((li) => li.className)).toEqual(Array.from({ length: 5 }, () => "fc-stuck-row"));
      expect(list.kids.map((li) => li.kids.map((s) => s.className))).toEqual(Array.from({ length: 5 }, () => ["fc-stuck-no", "fc-stuck-title", "fc-stuck-reason"]));
      expect(list.kids.map((li) => li.kids.map((s) => s.textContent))).toEqual([
        ["#1380 ", "工厂页画待审 / 卡住数与卡住票列表", " · 等 #1379 合并"],
        ["#1381 ", "<img src=x onerror=alert(1)> 标题", " · 原因未知"],
        ["#1382 ", "控制台写运行记录", " · 原因未知"],
        ["#1383 ", "\\ 反斜杠 \" 引号 \u202e 近形", " · 原因\t含 TAB"],
        ["#1384 ", longTitle, " · " + longReason],
      ]);
      // 卡住 6、列出 5 张（#1382 追加）：列表后多一行 muted 小字「还有 1 张」，只走 textContent。 / Stuck 6 with 5
      // listed (#1382 follow-up): a muted "1 more" line follows the list, through textContent only.
      expect(stuck!.kids).toHaveLength(3);
      expect(stuck!.kids[2]!.className).toBe("fc-stuck-more");
      expect(stuck!.kids[2]!.textContent).toBe("还有 1 张");
      // 新鲜的卡不标数据时间（只有过期才说这份数有多旧）。 / A fresh card carries no data line (only a stale
      // one says how old its numbers are).
      expect(byClass(fc[0]!, "fc-stale")).toBeUndefined();
      // B（过期，同一天）：两格 —，没有卡住列表，数据时间行只出 HH:MM、title 是完整 ISO。 / B (stale, the
      // same day): both cells —, no stuck list, and the data line reads HH:MM with the full ISO on its title.
      expect(cellN(fc[1]!, 2)).toBe("—");
      expect(cellN(fc[1]!, 3)).toBe("—");
      expect(byClass(fc[1]!, "fc-stuck")).toBeUndefined();
      expect(byClass(fc[1]!, "fc-stale")!.textContent).toBe("数据时间 11:20");
      expect(byClass(fc[1]!, "fc-stale")!.title).toBe(new Date(local(30, 11, 20)).toISOString());
      // 跨天的过期快照补 MM/DD。 / A stale snapshot from another day carries the MM/DD prefix.
      expect(cellN(fc[2]!, 2)).toBe("—");
      expect(byClass(fc[2]!, "fc-stale")!.textContent).toBe("数据时间 12/29 23:40");
      // C（没有文件）：两格 —、没有数据时间行（没有时间可标）。 / C (no file): both cells — and no data line
      // (there is no instant to show).
      expect(cellN(fc[3]!, 2)).toBe("—");
      expect(cellN(fc[3]!, 3)).toBe("—");
      expect(byClass(fc[3]!, "fc-stale")).toBeUndefined();
      // D（有数据、真没有卡住）：卡住是 0 不是 —，空列表不画列表，也没有数据时间行。 / D (data, nothing
      // stuck): stuck reads 0, not —, the empty list draws no list, and there is no data line.
      expect(cellN(fc[4]!, 2)).toBe("2");
      expect(cellN(fc[4]!, 3)).toBe("0");
      expect(byClass(fc[4]!, "fc-stuck")).toBeUndefined();
      expect(byClass(fc[4]!, "fc-stale")).toBeUndefined();
      // 列表里的坏条目跳过（不是对象的条目、议题号不是正整数的条目、标题不是字符串的条目），认得出的照画；
      // stuckCards 不是数组就当没有列表可画、不抛。 / Bad entries in the list skip (non-objects, a
      // non-positive-integer issue number, a non-string title) while the readable ones draw; a non-array
      // stuckCards means no list to draw and never throws.
      api.renderFactory({
        at: new Date(local(30, 12, 0)).toISOString(),
        empty: false,
        totals: { running: 0, mergedToday: 0, review: 0, stuck: 1, revertRate: null, forgeIncomplete: false },
        projects: [
          { name: "e", path: "/tmp/e", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: 0, stuck: 1 }, forgeAt: null, stuckCards: [null, "x", 7, { issue: 0, title: "零号" }, { issue: -3, title: "负号" }, { issue: 1.5, title: "小数" }, { issue: "9", title: "字符串号" }, { issue: 8, title: 42 }, { issue: 7, title: "认得出的行" }] },
          { name: "f", path: "/tmp/f", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: 0, stuck: null }, forgeAt: null, stuckCards: "nope" },
          { name: "g", path: "/tmp/g", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: 0, stuck: null }, forgeAt: null, stuckCards: [{ issue: 11, title: "数是 null" }] },
          { name: "h", path: "/tmp/h", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: 0, stuck: "6" }, forgeAt: null, stuckCards: [{ issue: 12, title: "数是字符串" }] },
          { name: "i", path: "/tmp/i", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: 0, stuck: 3 }, forgeAt: null, stuckCards: [null, { issue: 13, title: "一" }, { issue: 0, title: "坏" }] },
        ],
      });
      const fc2 = doc.getElementById("fc-cards").kids;
      expect(byClass(fc2[0]!, "fc-stuck")!.kids[1]!.kids.map((li) => li.kids.map((s) => s.textContent))).toEqual([["#7 ", "认得出的行", " · 原因未知"]]);
      // 「还有 N 张」（#1382 追加）：卡住数与画出的行数相等（坏条目不算）不加；卡住数是 null 或不是数不加；卡住 3、
      // 画出 1 行（两条坏条目跳过）时写「还有 2 张」。 / "N more" (#1382 follow-up): none when the stuck count
      // equals the drawn rows (bad entries not counted), none when the count is null or not a number; stuck 3 with 1
      // drawn row (two bad entries skipped) reads "2 more".
      expect(byClass(fc2[0]!, "fc-stuck")!.kids).toHaveLength(2);
      expect(byClass(fc2[2]!, "fc-stuck")!.kids).toHaveLength(2);
      expect(byClass(fc2[3]!, "fc-stuck")!.kids).toHaveLength(2);
      expect(byClass(fc2[4]!, "fc-stuck")!.kids.map((k) => [k.className, k.textContent])[2]).toEqual(["fc-stuck-more", "还有 2 张"]);
      expect(byClass(fc2[1]!, "fc-stuck")).toBeUndefined();
      expect(cellN(fc2[1]!, 3)).toBe("—");
      // —— 合计的「不全」小标（#1380）：forgeIncomplete 为 true 且至少一个数非 null 才显；两张都 null（所有好卡
      // 都没有文件）只画 —、不显小标；forgeIncomplete false 或字段缺失也不显；待审 / 卡住 / forgeIncomplete 缺字段
      // 或类型不对只画 —，不让整页进失败行（宽松）；一个有数一个 null 时照显。
      // / —— The totals' "incomplete" tag (#1380): it shows only when forgeIncomplete is true and at least one
      // number is non-null; both null (no good card has a file) draws — with no tag; a false or missing
      // forgeIncomplete shows none either; a missing or wrongly-typed review / stuck / forgeIncomplete only draws
      // — and never sends the page into the failure line (loose); one number and one null still shows it.
      const totalsCell = (id: string): string => doc.getElementById(id).textContent;
      const bad = { name: "z", path: "/tmp/z", ...base, controller: "offline", counts: { running: 0, mergedToday: 0, review: null, stuck: null }, forgeAt: null, stuckCards: null };
      const withTotals = (totals: unknown): void => api.renderFactory({ at: "2026-12-30T04:00:00.000Z", empty: false, totals, projects: [bad] });
      withTotals({ running: 0, mergedToday: 0, review: null, stuck: null, revertRate: null, forgeIncomplete: true });
      expect(totalsCell("fc-n-review")).toBe("—");
      expect(totalsCell("fc-n-stuck")).toBe("—");
      expect(doc.getElementById("fc-incomplete").hidden).toBe(true);
      withTotals({ running: 0, mergedToday: 0, review: 0, stuck: 0, revertRate: null, forgeIncomplete: false });
      expect(totalsCell("fc-n-review")).toBe("0");
      expect(totalsCell("fc-n-stuck")).toBe("0");
      expect(doc.getElementById("fc-incomplete").hidden).toBe(true);
      // 一个有数、一个 null：照显小标。 / One number and one null: the tag still shows.
      withTotals({ running: 0, mergedToday: 0, review: 3, stuck: null, revertRate: null, forgeIncomplete: true });
      expect(totalsCell("fc-n-review")).toBe("3");
      expect(totalsCell("fc-n-stuck")).toBe("—");
      expect(doc.getElementById("fc-incomplete").hidden).toBe(false);
      // 老形状（没有待审 / 卡住 / forgeIncomplete 三个键）照样画，两格 —、小标不显。 / The old shape (without
      // the review / stuck / forgeIncomplete keys) still draws: both cells —, no tag.
      withTotals({ running: 0, mergedToday: 0, revertRate: null });
      expect(doc.getElementById("fc-fail").hidden).toBe(true);
      expect(totalsCell("fc-n-review")).toBe("—");
      expect(totalsCell("fc-n-stuck")).toBe("—");
      expect(doc.getElementById("fc-incomplete").hidden).toBe(true);
      // 类型不对（字符串、NaN、对象）同样只画 —。 / Wrong types (a string, NaN, an object) only draw — too.
      withTotals({ running: 0, mergedToday: 0, review: "5", stuck: Number.NaN, revertRate: null, forgeIncomplete: "yes" });
      expect(doc.getElementById("fc-fail").hidden).toBe(true);
      expect(totalsCell("fc-n-review")).toBe("—");
      expect(totalsCell("fc-n-stuck")).toBe("—");
      expect(doc.getElementById("fc-incomplete").hidden).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
    // 空登记（#1409）：说明块显出来，标题一句（工厂页汇总本机多个项目的进度）、正文是登记说明（怎么加别的项目、
    // 只有一个项目不用登记、登记与否不影响流水线、登记信息只保存在本机）；旧的一句引导不再出现。
    // / An empty registry (#1409): the note shows with a one-line title (the factory page sums up this
    // machine's projects) and the registration explanation as its body (how to add another project, a single
    // project needs no registration, registering never affects the pipeline, the registry stays on this machine);
    // the old one-sentence guide is gone.
    api.renderFactory({ at: "2026-12-30T12:00:00.000Z", empty: true, totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] });
    expect(doc.getElementById("fc-empty").hidden).toBe(false);
    expect(doc.getElementById("fc-empty-title").textContent).toBe("工厂页汇总本机多个项目的进度");
    expect(doc.getElementById("fc-empty-why").textContent).toBe("要加其他项目，运行 sandpipe projects add <路径>。只有一个项目不用登记，登记与否不影响流水线。登记信息只保存在本机。");
    expect(doc.getElementById("fc-cards").kids).toHaveLength(0);
    // 空登记而当前项目没登记（#1408 之后的现状）：说明块和带标记的当前项目卡同屏——卡上有小标与登记命令，说明块
    // 照出，合计照卡画。 / An empty registry with an unregistered current project (the state since #1408): the
    // note and the flagged current project's card share the screen — the card carries the tag and the
    // registration command, the note still shows and the totals follow the card.
    draw([{ ...plain, path: "/tmp/current", unregistered: true }], { empty: true, totals: { running: 1, mergedToday: 0, revertRate: null } });
    expect(doc.getElementById("fc-empty").hidden).toBe(false);
    expect(doc.getElementById("fc-empty-title").textContent).toBe("工厂页汇总本机多个项目的进度");
    expect(doc.getElementById("fc-cards").kids).toHaveLength(1);
    expect(unregOf(doc.getElementById("fc-cards").kids[0]!)?.textContent).toBe("当前项目 · 未登记");
    expect(regOf(doc.getElementById("fc-cards").kids[0]!)?.textContent).toBe("sandpipe projects add /tmp/current");
    expect(t("fc-n-running")).toBe("1");
    // 登记文件本身读不了：标题换说明、原因行是服务端给的可打印错误（textContent）。 / The registry file itself
    // unreadable: the title swaps to the note, the reason line is the server's printable error (textContent).
    api.renderFactory({ at: "2026-12-30T12:00:00.000Z", empty: false, error: "EACCES: /x/y/projects.json", totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] });
    expect(doc.getElementById("fc-empty").hidden).toBe(false);
    expect(doc.getElementById("fc-empty-title").textContent).toBe("登记文件读不出来");
    expect(doc.getElementById("fc-empty-why").textContent).toBe("EACCES: /x/y/projects.json");
    // bad shape：整页进失败行，不给画一半。 / A bad shape: the whole page lands in the failure line, never half-drawn.
    api.renderFactory({ totals: "nope" });
    expect(doc.getElementById("fc-fail").hidden).toBe(false);
    expect(doc.getElementById("fc-fail").textContent).toBe("工厂数据加载失败，稍后再试。");
    // 先画过正常数据再判不过：旧卡片、合计五格、说明块与「不全」小标都清掉，不让失败提示和旧数同屏（不画一半）。
    // / A bad shape after a good render: the old cards, the five totals, the note and the "incomplete" tag all
    // clear, so the failure note never shares the screen with stale numbers (never half-drawn).
    const staleCheck = (d: typeof doc): void => {
      expect(d.getElementById("fc-cards").kids).toHaveLength(0);
      expect(d.getElementById("fc-n-running").textContent).toBe("—");
      expect(d.getElementById("fc-n-merged").textContent).toBe("—");
      expect(d.getElementById("fc-n-revert").textContent).toBe("—");
      expect(d.getElementById("fc-n-review").textContent).toBe("—");
      expect(d.getElementById("fc-n-stuck").textContent).toBe("—");
      expect(d.getElementById("fc-incomplete").hidden).toBe(true);
      expect(d.getElementById("fc-empty").hidden).toBe(true);
      expect(d.getElementById("fc-fail").hidden).toBe(false);
      expect(d.getElementById("fc-fail").textContent).toBe("工厂数据加载失败，稍后再试。");
    };
    const goodData = {
      at: "2026-12-30T12:00:00.000Z",
      empty: false,
      totals: { running: 2, mergedToday: 3, review: 5, stuck: 1, revertRate: 0.5, forgeIncomplete: true },
      projects: [{ name: "g", path: "/tmp/g", controller: "online", counts: { running: 2, mergedToday: 3, review: null, stuck: null }, stuckCards: null, revertRate: 0.5, merged30: 2, reverted30: 1 }],
    };
    api.renderFactory(goodData);
    expect(doc.getElementById("fc-cards").kids).toHaveLength(1);
    // 失败前待审 / 卡住两格有数、小标显着——失败后要清掉的就是这些。 / Before the failure the review / stuck
    // cells hold numbers and the tag shows — exactly what the failure must clear.
    expect(doc.getElementById("fc-n-review").textContent).toBe("5");
    expect(doc.getElementById("fc-n-stuck").textContent).toBe("1");
    expect(doc.getElementById("fc-incomplete").hidden).toBe(false);
    api.renderFactory({ totals: "nope" });
    staleCheck(doc);
    // 说明块显着（空登记）时判不过也要藏掉。 / The note showing (empty registry) hides on a failed check too.
    api.renderFactory({ at: "2026-12-30T12:00:00.000Z", empty: true, totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] });
    expect(doc.getElementById("fc-empty").hidden).toBe(false);
    api.renderFactory(null);
    staleCheck(doc);
    // fetch 拒绝也一样：先拉成功画出数据，再拉一次被拒，旧数据清掉。 / A fetch rejection likewise: a first
    // fetch draws data, a second one is rejected, and the old data clears.
    const again = mkApi("route-factory");
    void again.api.loadFactory();
    await again.resolve(goodData);
    expect(again.doc.getElementById("fc-cards").kids).toHaveLength(1);
    expect(again.doc.getElementById("fc-n-running").textContent).toBe("2");
    void again.api.loadFactory();
    await again.reject();
    staleCheck(again.doc);
    // 缺卡数组的 projects、null 数据同样进失败行。 / A projects field missing the array, and a null payload,
    // land in the failure line too.
    api.renderFactory(null);
    expect(doc.getElementById("fc-fail").hidden).toBe(false);
    // loadFactory：守卫画对路由，离开页面后的响应不画；fetch 失败进失败行、不抛。 / loadFactory: the guard
    // draws on the right route, a response after leaving the page doesn't draw, and a fetch failure lands in
    // the failure line without throwing.
    const live = mkApi("route-factory");
    const waiting = mkApi("route-factory");
    void waiting.api.loadFactory();
    void live.api.loadFactory();
    // 路由已离开：响应到了也不画。 / The route already left: the response arrives but draws nothing.
    const gone = mkApi("route-board");
    void gone.api.loadFactory();
    await gone.resolve({ at: "2026-12-30T12:00:00.000Z", empty: true, totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] });
    expect(gone.doc.getElementById("fc-empty").hidden).toBe(true);
    expect(gone.doc.getElementById("fc-cards").kids).toHaveLength(0);
    await live.resolve({
      at: "2026-12-30T12:00:00.000Z",
      empty: false,
      totals: { running: 1, mergedToday: 0, revertRate: null },
      projects: [{ name: "p", path: "/tmp/p", controller: "offline", counts: { running: 1, mergedToday: 0, review: null, stuck: null }, stuckCards: null, revertRate: null, merged30: 0, reverted30: 0 }],
    });
    expect(live.doc.getElementById("fc-n-running").textContent).toBe("1");
    expect(live.doc.getElementById("fc-cards").kids).toHaveLength(1);
    // fetch 拒绝：失败行显出来、不抛出。 / A fetch rejection: the failure line shows and nothing throws.
    await waiting.reject();
    expect(waiting.doc.getElementById("fc-fail").hidden).toBe(false);
    expect(waiting.doc.getElementById("fc-fail").textContent).toBe("工厂数据加载失败，稍后再试。");
    // 成功后再拉：失败行被清掉。 / A later success clears the failure line.
    await live.resolve({ at: "2026-12-30T12:00:00.000Z", empty: true, totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] });
    expect(live.doc.getElementById("fc-fail").hidden).toBe(true);
  });

  it("总览派活卡与预览弹窗骨架（#1327）：卡片默认 hidden、textarea maxlength=500、dispatch-dlg 骨架 id 齐全、dp-* 中文文案齐全、显隐随帧的 dispatch 开关", () => {
    const page = consolePage();
    // 卡片在总览区块里（收件箱之前）、默认 hidden——首帧没到或 dispatch 不是 true 都不出现（fail-closed）。
    // / The card sits in the overview section (before the inbox), hidden by default — no first frame or a
    // dispatch other than true keeps it hidden (fail-closed).
    const overview = page.slice(page.indexOf('<section data-route="overview" id="route-overview">'), page.indexOf('<section data-route="issues"'));
    expect(overview.length).toBeGreaterThan(0);
    expect(overview).toContain('<section class="card" id="dispatch-card" hidden>');
    expect(overview.indexOf('id="dispatch-card"')).toBeLessThan(overview.indexOf('id="inbox"'));
    expect(overview).toContain('<form id="dispatch-form">');
    expect(overview).toContain('<textarea id="dispatch-text" name="text" maxlength="500" rows="3"');
    expect(overview).toContain('<button id="dispatch-preview" type="submit">预览</button>');
    expect(overview).toContain('<p class="dc-error" id="dispatch-error" hidden></p>');
    // 预览弹窗骨架：标题、草稿标题、正文 pre、标签区、错误行、提交中提示、结果行（议题号 + https 外链）、
    // 不限范围附注、取消与确认两颗按钮。 / The preview dialog's skeleton: heading, draft title, the body pre,
    // the labels block, the error line, the in-flight hint, the result line (issue number plus an https link),
    // the unrestricted note, and the cancel / confirm buttons.
    for (const id of ["dp-heading", "dp-title-text", "dp-body", "dp-labels", "dp-error", "dp-busy", "dp-result", "dp-result-num", "dp-result-a", "dp-note", "dp-cancel", "dp-confirm"]) {
      expect(page, id).toContain(`id="${id}"`);
    }
    expect(page).toContain('<dialog id="dispatch-dlg" class="dlg" aria-labelledby="dp-heading">');
    expect(page).toContain('<pre class="dispatch-body" id="dp-body"');
    expect(page).toContain('<a id="dp-result-a" target="_blank" rel="noopener" hidden></a>');
    expect(page.split('id="dp-error"').length).toBe(2);
    expect(page).toContain('<button id="dp-cancel" type="button" autofocus>取消</button>');
    expect(page).toContain('<button id="dp-confirm" type="button">确认派活</button>');
    // 隐藏文案 span（中文表）。 / The hidden copy spans (the Chinese table).
    for (const [id, zh] of [
      ["dp-empty", "一句话是空的，写点要做什么再派。"],
      ["dp-failed", "请求失败，稍后再试。"],
      ["dp-title", "派活预览"],
      ["dp-labels-head", "标签："],
      ["dp-result-fmt", "已创建议题 #{n}"],
      ["dp-view", "打开议题"],
      ["dp-unrestricted", "当前不限范围，only.txt 保持未写。"],
      ["dp-maybe-created", "议题可能已创建，请到 forge 上查看，不要再次确认。"],
      // #1358：取消钮成功后改写的「关闭」与重开预览时恢复的「取消」。 / #1358: the "Close" the cancel button
      // takes after a success and the "Cancel" a reopened preview restores.
      ["dp-close-lbl", "关闭"],
      ["dp-cancel-lbl", "取消"],
    ] as const) {
      expect(page, id).toContain(`<span id="${id}" hidden>${zh}</span>`);
    }
    // 显隐随帧：dispatch 不是 true 一律藏（帧里没有该键也一样）。 / Visibility rides the frame: anything but
    // true hides (a frame missing the key included).
    expect(page).toContain('document.getElementById("dispatch-card").hidden = snap.dispatch !== true;');
    // 脚本骨架：预览 / 确认 / 兜底与关闭、表单 submit 拦默认、两段请求都带 nonce 头与表单类型、确认才带
    // confirm=1 且发预览时刻捕获的同一句话。 / The script's skeleton: preview / confirm / the fallback and
    // close, the form's submit default refused, both requests carrying the nonce header and the form type, and
    // only the confirm sending confirm=1 with the very sentence captured at preview time.
    expect(page).toContain("function dispatchPreview()");
    expect(page).toContain("function dispatchConfirm()");
    expect(page).toContain("function closeDispatch()");
    expect(page).toContain('document.getElementById("dispatch-form").addEventListener("submit"');
    expect(page).toMatch(/headers: \{ "x-sandpipe-nonce": n\.nonce, "content-type": "application\/x-www-form-urlencoded" \}/g);
    expect(page).toContain('body: "text=" + encodeURIComponent(text)');
    expect(page).toContain('body: "text=" + encodeURIComponent(dpText) + "&confirm=1"');
    // fail-closed：草稿形状判不过不弹窗、议题号过 isIssueNum 才画结果、链接 href 只收 safeUrl 过的 https。
    // / Fail-closed: a draft failing its shape never opens the dialog, the result draws only past isIssueNum,
    // and the link's href only ever takes the safeUrl-screened https.
    const preview = page.slice(page.indexOf("function dispatchPreview()"), page.indexOf("function dispatchConfirm()"));
    expect(preview).toContain('out.ok !== true || typeof out.title !== "string" || typeof out.body !== "string" || !Array.isArray(out.labels)');
    const confirm = page.slice(page.indexOf("function dispatchConfirm()"), page.indexOf("function closeDispatch()"));
    expect(confirm).toContain("isIssueNum(out.number)");
    expect(confirm).toContain("var url = safeUrl(out.url);");
    // review 意见 3：回包 ok:true 但议题号过不了 isIssueNum 时服务端已建好议题——这一分支里先收起确认钮再报
    // 「可能已创建」，不留再点一次建出重复议题的口子。 / Review point 3: ok:true with a number failing isIssueNum
    // means the server already filed the issue — that branch folds the confirm button before reporting "may
    // already exist", leaving no second press to file a duplicate.
    const badNum = confirm.slice(confirm.indexOf("!isIssueNum(out.number)) {"));
    expect(badNum.indexOf('document.getElementById("dp-confirm").hidden = true;')).toBeGreaterThan(0);
    expect(badNum.indexOf('document.getElementById("dp-confirm").hidden = true;')).toBeLessThan(badNum.indexOf("throw { shown: DP.maybeCreated };"));
    expect(badNum.indexOf("throw { shown: DP.maybeCreated };")).toBeLessThan(badNum.indexOf("\n    }"));
    expect(page).toContain('maybeCreated: label("dp-maybe-created")');
    // #1358：确认钮收起后弹窗只剩取消钮一颗——议题已经建好，再写「取消」像能撤回。成功分支与上面议题号不合法
    // 的分支都在收起确认钮的同一处把取消钮改写成「关闭」（DP.close 共两处）；Esc / 原生 cancel 关弹窗不经过
    // closeDispatch，所以恢复「取消」（DP.cancel）放在 dispatchPreview 重开预览、确认钮恢复可见的地方。
    // / #1358: once the confirm button folds the cancel button is the dialog's only one — the ticket already
    // exists, so "Cancel" reads as undoable. The success branch and the bad-number branch above both rewrite the
    // cancel button to "Close" where they fold the confirm button (DP.close twice in all); Esc / the native
    // cancel event close the dialog without passing through closeDispatch, so the "Cancel" restore (DP.cancel)
    // sits in dispatchPreview where a reopened preview brings the confirm button back.
    const closeAt = 'document.getElementById("dp-cancel").textContent = DP.close;';
    expect(confirm.split(closeAt)).toHaveLength(3);
    expect(badNum.indexOf(closeAt)).toBeGreaterThan(0);
    expect(badNum.indexOf(closeAt)).toBeLessThan(badNum.indexOf("throw { shown: DP.maybeCreated };"));
    const success = confirm.slice(confirm.indexOf('document.getElementById("dp-result").hidden = false;'));
    expect(success.indexOf(closeAt)).toBeGreaterThan(0);
    expect(preview.split('document.getElementById("dp-cancel").textContent = DP.cancel;')).toHaveLength(2);
    expect(preview.indexOf('document.getElementById("dp-cancel").textContent = DP.cancel;')).toBeGreaterThan(preview.indexOf('document.getElementById("dp-confirm").hidden = false;'));
    expect(preview.indexOf('document.getElementById("dp-cancel").textContent = DP.cancel;')).toBeLessThan(preview.indexOf('document.getElementById("dispatch-dlg").showModal();'));
    expect(page).toContain('close: label("dp-close-lbl")');
    expect(page).toContain('cancel: label("dp-cancel-lbl")');
    // 样式：输入框满宽不溢出、正文 pre-wrap 逐字符断行、标签可换行、≤600px 按钮换行不挤压。
    // / Styles: the full-width input never overflowing, the body pre-wrap breaking per character, labels
    // wrapping, and at ≤600px the buttons wrapping instead of squeezing.
    const styleLines = consoleStyle().split("\n");
    const rule = (name: string) => styleLines.find((l) => l.startsWith(name)) ?? "";
    expect(rule("#dispatch-text {")).toContain("width:100%; box-sizing:border-box");
    expect(rule(".dispatch-body {")).toContain("white-space:pre-wrap");
    expect(rule(".dispatch-body {")).toContain("overflow-wrap:anywhere");
    expect(rule(".dispatch-label {")).toContain("display:inline-block");
    expect(consoleStyle()).toMatch(/@media \(max-width: 600px\) \{ \.dispatch-btns \{ flex-wrap:wrap; \}/);
    // 浏览器验收（#1327）：表单照其他卡片的 12px 16px 内边距，输入框 / 错误行 / 按钮不贴卡片边框；成功结果行
    // 用绿色 .dispatch-result，不借琥珀色 .dc-cons（看着像警告）。 / Browser check (#1327): the form takes the
    // other cards' 12px 16px padding so the textarea / error line / button never touch the card border; the
    // success line uses a green .dispatch-result rather than the amber .dc-cons (which reads as a warning).
    expect(rule("#dispatch-form {")).toContain("padding:12px 16px");
    expect(rule(".dispatch-result {")).toContain("var(--ok)");
    expect(page).toContain('<p class="dispatch-result" id="dp-result" hidden>');
    // 浏览器验收（#1327）：派活卡与下方收件箱卡之间照 #inbox 留 16px，不贴成一条双线边框。 / Browser check
    // (#1327): the dispatch card keeps #inbox's 16px gap above the inbox card instead of fusing into a double border.
    expect(rule("#dispatch-card {")).toContain("margin:0 0 16px");
  });

  it("总览派活卡英文文案（#1327）：卡片标题、按钮与 dp-* 隐藏文案都是英文", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      expect(page).toContain('<div class="card-head"><h2>Dispatch in one sentence</h2></div>');
      expect(page).toContain('<button id="dispatch-preview" type="submit">Preview</button>');
      for (const [id, en] of [
        ["dp-empty", "The sentence is empty; write what should be done before dispatching."],
        ["dp-failed", "The request failed; try again later."],
        ["dp-title", "Dispatch preview"],
        ["dp-labels-head", "Labels: "],
        ["dp-result-fmt", "Issue #{n} created"],
        ["dp-view", "Open issue"],
        ["dp-unrestricted", "The scope is currently unlimited and only.txt stays unwritten."],
        ["dp-maybe-created", "The issue may already exist; check the forge instead of confirming again."],
        // #1358：成功后的「Close」与重开预览恢复的「Cancel」。 / #1358: "Close" after a success, "Cancel" restored on a reopened preview.
        ["dp-close-lbl", "Close"],
        ["dp-cancel-lbl", "Cancel"],
      ] as const) {
        expect(page, id).toContain(`<span id="${id}" hidden>${en}</span>`);
      }
      expect(page).toContain("<button id=\"dp-confirm\" type=\"button\">Confirm dispatch</button>");
      expect(page).toContain("⟳ Creating…");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("看板页渲染（#1303）：boardStep 六步映射认不出回 0、renderBoard 照服务端 board 画统计与五列、位置条只认非等 CI 的占用格、bad snap 当全空看板", async () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const bdKeys = page.slice(page.indexOf("var BD_COL_KEYS"), page.indexOf("];", page.indexOf("var BD_COL_KEYS")) + 2);
    const mkDoc = (els: Map<string, FakeEl>) => ({
      getElementById: (id: string): FakeEl => {
        let e = els.get(id);
        if (!e) {
          e = new FakeEl();
          els.set(id, e);
        }
        return e;
      },
      createElement: (tag: string): FakeEl => {
        const e = new FakeEl();
        e.tag = tag;
        return e;
      },
      // #1346：并发位置的圆环走 createElementNS 画 SVG（命名空间参数原样收下）。 / #1346: the parallel
      // slot's ring draws its SVG through createElementNS (the namespace argument taken as is).
      createElementNS: (_ns: string, tag: string): FakeEl => {
        const e = new FakeEl();
        e.tag = tag;
        return e;
      },
    });
    class FakeEl {
      kids: FakeEl[] = [];
      tag = "";
      #text = "";
      className = "";
      hidden = false;
      href = "";
      title = "";
      target = "";
      rel = "";
      // #1346：SVG 圆环的形状全走 setAttribute，假元素要存得住、供断言读回。 / #1346: the SVG ring's shape
      // rides setAttribute throughout — the fake element must remember it for assertions to read back.
      attrs: Record<string, string> = {};
      setAttribute(k: string, v: string): void {
        this.attrs[k] = v;
      }
      getAttribute(k: string): string | undefined {
        return this.attrs[k];
      }
      // #1343：<details> 的展开态与 toggle 监听（slotCell 恢复展开、比对展开集合）。 / #1343: the <details>'
      // open state and toggle listeners (slotCell restores the expansion, compares the open set).
      open = false;
      listeners: Record<string, (() => void)[]> = {};
      // #1344：进度条填充用 style.width 写宽度，假元素要有一只 style 袋子接住它。 / #1344: the progress fill
      // writes its width through style.width — the fake element needs a style bag to catch it.
      style: Record<string, string> = {};
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.kids = [];
        this.#text = v;
      }
      appendChild(c: FakeEl): void {
        this.kids.push(c);
      }
      addEventListener(type: string, fn: () => void): void {
        (this.listeners[type] ??= []).push(fn);
      }
      removeChild(c: FakeEl): FakeEl {
        const i = this.kids.indexOf(c);
        if (i >= 0) this.kids.splice(i, 1);
        return c;
      }
    }
    const BD = {
      cols: { todo: "待开工", running: "在做", stuck: "卡住", review: "待审", merged: "已合并" },
      empty: { todo: "队列里没有等待开工的议题", running: "现在没有进行中的交付", stuck: "没有卡住等你处理的议题", review: "没有等你评审的 PR", merged: "最近 24 小时没有合并" },
      c: { merged: "今日合并", running: "在做", review: "待审", stuck: "卡住" },
      idle: "空闲",
      progress: "第 {n}/6 步",
      steps: ["准备", "实现", "验证", "评审", "门槛", "落地"],
      other: "其他阶段",
      pr: "PR #{n}",
      why: "卡在 {s}",
      question: "问题：",
      excerpt: "摘录：",
      // #1377：卡住归类的中英两列（真 BD 按行拆隐藏 span，这里直接给拆好的）。 / #1377: the zh and en columns
      // of the stuck categories (the real BD splits them out of hidden spans; the split result goes in here).
      stuckCats: { zh: stuckCategoryLabels("zh"), en: stuckCategoryLabels("en") },
      answer: "到议题上回答",
      decide: "等人拍板",
      blocker: "等 #{n}",
      sep: "、",
      // #1305：CI 四档与「CI 未知」、外链与两个前缀。 / #1305: the CI tiers plus "CI unknown", the external link
      // and the two prefixes.
      ci: { fail: "CI 失败", run: "CI 运行中", pass: "CI 通过", none: "无检查", unknown: "CI 未知" },
      // #1344：待审卡状态行的三档短文案。 / #1344: the review card's three short per-tier status texts.
      ciS: { fail: "✗ 失败", run: "◌ 进行中", pass: "✓ 检查通过" },
      openGithub: "在 GitHub 打开",
      openGitlab: "在 GitLab 打开",
      reviewSum: "评审：",
      left: "留 PR：",
      leftAutoMerge: "autoMerge 关着，留给人合并",
      noTitle: "（标题未取到）",
      // #1343：位置条展开日志的四句文案（真 BD 从页面切片，这里照抄键形）。 / #1343: the four slot-expansion
      // strings (the real BD is sliced off the page; the key shape mirrors it here).
      slot: { expand: "展开日志", collapse: "收起", empty: "日志还没有输出", fail: "日志读取失败" },
    };
    const isIssueNum = new Function("return " + grab("isIssueNum"))() as (n: unknown) => boolean;
    // #1304：细节块用到泳道名与码点截断，真函数从页面切片取出；tlLabels 注入假表（真函数读缓存 DOM，沙箱里没有）。
    // #1305 起泳道表带上 merge（留 PR 原因行用）。 / #1304: the detail block needs the lane names and code-point
    // clipping — the real functions sliced out of the page; tlLabels injects a fake table (the real one reads a
    // cached DOM the sandbox lacks). From #1305 the table carries merge (the left-PR reason row uses it).
    const tlLaneName = new Function("return " + grab("tlLaneName"))() as (L: { lanes: Record<string, string>; other: string }, lane: string) => string;
    const clipCp = new Function("return " + grab("clipCp"))() as (s: unknown, n: number) => string;
    const safeUrl = new Function("return " + grab("safeUrl"))() as (url: unknown) => string | null;
    type BoardApi = {
      boardStep(phase: unknown): number;
      boardCiTier(row: unknown): string;
      boardPrHost(href: unknown): string | null;
      boardLines(row: unknown): string;
      boardLeftText(reason: unknown, code: unknown, lang: unknown, map: unknown): string;
      boardReviewKey(cols: unknown): string;
      renderBoard(snap: Record<string, unknown>): void;
      loadBoardCiCalls(): number;
      // #1343：回包处理器里 `if (last !== null) renderBoard(last)`，沙箱里 last 初始是 null，测试先 setLast
      // 才能让回包自动重画；fetchCount 供节流 / busy 断言数请求数。 / #1343: the response handler runs
      // `if (last !== null) renderBoard(last)` — the sandbox's last starts null, so a test must setLast first
      // for a response to redraw on its own; fetchCount counts requests for the throttle / busy assertions.
      setLast(snap: Record<string, unknown>): void;
      fetchCount(): number;
    };
    // #1343：fetch 桩与收到的 URL 列表放在 mkApi 外面，每个子场景自己清零重设；默认拒绝连接，忘了设桩的
    // 断言会立刻看到 catch 分支的失败文案。 / #1343: the fetch stub and the list of seen URLs live outside
    // mkApi — each sub-scenario resets and re-aims them; the default rejects, so a test that forgot its stub
    // sees the catch branch's fail copy at once.
    let fetchImpl: ((url: string) => Promise<unknown>) | null = null;
    const fetchCalls: string[] = [];
    // #1305：每次 mkApi 给一份独立的 document 与 CI 数据 / 可见路由——守卫断言要在不同 route 与数据下数拉取
    // 次数；loadBoardCi 用桩替身，renderBoard 自己先记 key 再调桩，计数才有意义。 / #1305: each mkApi hands out
    // an independent document plus CI data / visible route — the guard assertions count fetches under different
    // routes and data; loadBoardCi is a stub, and renderBoard recording the key before calling it is what keeps
    // the counter meaningful.
    const mkApi = (ciData: unknown, route: string, lang = "zh"): { doc: ReturnType<typeof mkDoc>; api: BoardApi } => {
      const els: Map<string, FakeEl> = new Map();
      const doc = mkDoc(els);
      const api = new Function(
        "document", "BD", "INFRA", "elapsed", "isIssueNum", "IB", "tlLabels", "tlLaneName", "clipCp",
        "safeUrl", "visibleRoute", "boardCiData", "LANG", "renderLessons", "fetch", "fmtShort", "SVGNS",
        bdKeys +
          "\n" +
          [
            grab("boardStep"),
            grab("boardCount"),
            grab("boardStepName"),
            grab("boardCiTier"),
            grab("boardType"),
            grab("boardTypeName"),
            grab("boardPrHost"),
            grab("boardLines"),
            grab("boardLeftText"),
            grab("boardCiRow"),
            grab("boardReviewKey"),
            grab("boardCard"),
            // #1377：卡住卡的摘录按归类的两种语言写法剥前缀，boardDetail 调它。 / #1377: the stuck card's excerpt
            // drops its prefix by either language spelling of the category — boardDetail calls it.
            grab("stuckExcerpt"),
            grab("boardDetail"),
            grab("slotLogFetch"),
            grab("slotPre"),
            // #1346：圆环与其弧长纯函数进沙箱（slotCell 与 renderBoard 的格都画它）。 / #1346: the ring and
            // its arc-length pure function join the sandbox (slotCell and renderBoard's cells both draw it).
            grab("boardRingDash"),
            grab("slotRing"),
            grab("slotCell"),
            // #1345：renderBoard 开头无条件调 boardSettle / boardMotion，且给合法卡写 data-issue 走
            // boardAttr——这三个函数必须进沙箱；boardMeasure / boardFly 等只在动效开启时才求值，本沙箱
            // （没有 window / rAF）motion 恒为假，不求值也不会抛。 / #1345: renderBoard unconditionally
            // calls boardSettle / boardMotion and writes data-issue through boardAttr — these three must be
            // in the sandbox; boardMeasure / boardFly and friends only evaluate while motion is on, and this
            // sandbox (no window / rAF) keeps motion false, so the unevaluated ones never throw.
            grab("boardMotion"),
            grab("boardAttr"),
            grab("boardSettle"),
            // #1347：renderBoard 开头无条件走滚动计数 boardTick（motion 恒假 → 直写终值），它必须进沙箱；
            // boardFx 只在动效开时才求值，本沙箱不求值也不会抛。 / #1347: renderBoard unconditionally runs
            // the rolling counter boardTick (motion stays false → terminal written directly), so it joins the
            // sandbox; boardFx only evaluates while motion is on and never throws unevaluated here.
            grab("boardTick"),
            grab("renderBoard"),
          ].join("\n") +
          // #1343：五个 boardSlot* 是页面里的模块级状态，沙箱里没有全局，先声明再跑；回包处理器读 last，
          // 由 setLast 暴露。 / #1343: the five boardSlot* vars are module-level page state the sandbox has no
          // global for — declare them before running; the response handler reads last, exposed via setLast.
          "\nvar boardSlotOpen = {}, boardSlotCache = {}, boardSlotBusy = {}, boardSlotSeq = {}, boardSlotAt = {};\nvar last = null;\n" +
          // #1345：卡片动效的四个模块级状态同上先声明（boardMotion 恒假，只会被读成初值）；#1347 的滚动
          // 计数三个状态同批补上（boardTick 直写路径会记 boardTickFrom）。 / #1345: the four module-level
          // card-motion states declared the same way (motion stays false, so they only ever read as their
          // initial values); #1347's three rolling-counter states join the batch (boardTick's direct-write
          // path records boardTickFrom).
          "\nvar boardPool = {}, boardHome = {}, boardSeen = null, boardAnim = [], boardTickFrom = {}, boardTickGen = {}, boardTickRaf = {};\n" +
          "\nvar boardCiKey = null;\nvar loadBoardCiCalls = 0;\nvar loadBoardCi = function () { loadBoardCiCalls++; };\nreturn { boardStep: boardStep, boardCiTier: boardCiTier, boardPrHost: boardPrHost, boardLines: boardLines, boardLeftText: boardLeftText, boardReviewKey: boardReviewKey, renderBoard: renderBoard, loadBoardCiCalls: function () { return loadBoardCiCalls; }, setLast: function (s) { last = s; }, fetchCount: function () { return fetchCalls.length; } };",
      )(
        doc,
        BD,
        { elapsed: "已用" },
        (startedAt: string | null): string => (startedAt ? "1 小时" : "—"),
        isIssueNum,
        { stError: "出错停下" },
        (): { lanes: Record<string, string>; other: string } => ({ lanes: { prep: "准备", implement: "实现", verify: "验证", review: "评审", gate: "门槛", land: "落地", merge: "合并" }, other: "其他阶段" }),
        tlLaneName,
        clipCp,
        safeUrl,
        route,
        ciData,
        lang,
        // renderLessons 用空桩：本用例只测 renderBoard 自己的画法，经验规则区块另有专测（#1331）。
        // / renderLessons takes an empty stub: this case tests renderBoard's own drawing only; the lessons
        // section has its own test (#1331).
        (): void => {},
        // #1343：fetch 桩记下每个 URL 再转给可换的 fetchImpl。 / #1343: the fetch stub records every URL and
        // forwards to the swappable fetchImpl.
        (url: string): Promise<unknown> => {
          fetchCalls.push(url);
          return fetchImpl === null ? Promise.reject(new Error("no fetch stub")) : fetchImpl(url);
        },
        // #1344：合并时间走 fmtShort——沙箱注入桩：时刻带着回固定串、缺着回「—」，与真函数「非法回 —」的口径
        // 一致。 / #1344: merge times ride fmtShort — the sandbox injects a stub: a present instant reads the
        // fixed string and a missing one "—", matching the real function's "invalid reads —" rule.
        (t: unknown): string => (t ? "12/30 08:00" : "—"),
        // #1346：slotRing 画 SVG 用页面全局 SVGNS，沙箱里作为参数注入同一常量。 / #1346: slotRing draws its
        // SVG with the page's global SVGNS — the sandbox injects the same constant as a parameter.
        "http://www.w3.org/2000/svg",
      ) as BoardApi;
      return { doc, api };
    };
    const main = mkApi(null, "route-board");
    const doc = main.doc;
    const api = main.api;
    // 六步映射（#1303 拍板）：prep→1、implement / revise / fix→2、verify→3、review / re-review→4、gate / accept /
    // pr→5、land / merge / rebase→6；认不出的键（含原型链上的 constructor 与 undefined）回 0。 / The six-step map
    // (decided on #1303): prep→1, implement / revise / fix→2, verify→3, review / re-review→4, gate / accept /
    // pr→5, land / merge / rebase→6; an unknown key (a prototype-chain constructor or undefined included) returns 0.
    expect(api.boardStep("prep")).toBe(1);
    expect(api.boardStep("implement")).toBe(2);
    expect(api.boardStep("revise")).toBe(2);
    expect(api.boardStep("fix")).toBe(2);
    expect(api.boardStep("verify")).toBe(3);
    expect(api.boardStep("review")).toBe(4);
    expect(api.boardStep("re-review")).toBe(4);
    expect(api.boardStep("gate")).toBe(5);
    expect(api.boardStep("accept")).toBe(5);
    expect(api.boardStep("pr")).toBe(5);
    expect(api.boardStep("land")).toBe(6);
    expect(api.boardStep("merge")).toBe(6);
    expect(api.boardStep("rebase")).toBe(6);
    expect(api.boardStep("mystery")).toBe(0);
    expect(api.boardStep("constructor")).toBe(0);
    expect(api.boardStep(undefined)).toBe(0);
    // 满员快照：统计照 counts、位置条 max=3 画三格（等 CI 的 300 不占位、认不出的阶段写「其他阶段」、余格写
    // 「空闲」）；五列各出卡，卡上议题号 / 标题 / 标签 / 阶段进度 / 已用 / PR 齐。 / A full snapshot: the counters
    // ride counts, the slot bar draws three cells at max=3 (the CI-waiting 300 holds no slot, an unknown phase
    // reads other phase, the spare cell reads idle); all five columns produce cards with the issue number / title /
    // labels / phase progress / elapsed / PR all present.
    const iso = "2026-12-30T06:00:00.000Z";
    api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: 3 },
      running: [
        { issue: "258", phase: "gate", slotState: "working", startedAt: iso },
        { issue: "300", phase: "implement", slotState: "ci-waiting", startedAt: null },
        { issue: "301", phase: "mystery", slotState: "working", startedAt: null },
      ],
      board: {
        counts: { mergedToday: 1, running: 2, review: 1, stuck: 1 },
        columns: {
          todo: [{ issue: "40", title: "排队卡", labels: [] }],
          running: [{ issue: "258", title: "在跑卡", labels: ["界面"], phase: "gate", startedAt: iso, slotState: "working" }],
          stuck: [{ issue: "12", title: "", labels: ["性能"] }],
          review: [{ issue: "30", title: "等审卡", labels: [], pr: "1042" }],
          merged: [{ issue: "50", title: "合并卡", labels: [], pr: "60" }],
        },
      },
    });
    const t = (id: string): string => doc.getElementById(id).textContent;
    expect(t("bd-n-merged")).toBe("1");
    expect(t("bd-n-running")).toBe("2");
    expect(t("bd-n-review")).toBe("1");
    expect(t("bd-n-stuck")).toBe("1");
    expect(t("bd-l-merged")).toBe("今日合并");
    expect(t("bd-h-todo")).toBe("待开工");
    expect(t("bd-e-review")).toBe("没有等你评审的 PR");
    const bar = doc.getElementById("board-slots").kids;
    // #1346：位置条每格是一个圆环——环里只写议题号的数字（不带 #，#1374）在 svg 的 text 节点，环下的
    // span.board-ring-phase 写阶段名（空闲格环里不建文字节点、环下写「空闲」）；进度弧按 step 建（认不出的阶段
    // 与空闲格没有弧）。 / #1346: every slot cell is a ring — the ring holds only the issue number's digits
    // (no #, #1374) in the svg's text node and the phase in span.board-ring-phase under it (an idle cell builds
    // no text node in the ring and reads "空闲" under it); the progress arc builds by step (an unknown phase and
    // idle have none).
    const ringSvgOf = (cell: FakeEl): FakeEl => {
      const disc = cell.kids[0]!.kids[0]!;
      return disc.kids[disc.kids.length - 1]!;
    };
    const ringTextsOf = (cell: FakeEl): FakeEl[] => ringSvgOf(cell).kids.filter((k) => k.tag === "text");
    const ringTextOf = (cell: FakeEl): string => (ringTextsOf(cell)[0] !== undefined ? ringTextsOf(cell)[0]!.textContent : "");
    const ringPhaseOf = (cell: FakeEl): string => (cell.kids[0]!.kids[1] !== undefined ? cell.kids[0]!.kids[1]!.textContent : "");
    const ringArcsOf = (cell: FakeEl): FakeEl[] => ringSvgOf(cell).kids.filter((k) => k.tag === "circle" && k.attrs["class"] === "board-ring-arc");
    expect(bar.map(ringTextOf)).toEqual(["258", "301", ""]);
    expect(bar.map(ringPhaseOf)).toEqual(["门槛", "其他阶段", "空闲"]);
    expect(bar.map((c) => ringArcsOf(c).length)).toEqual([1, 0, 0]);
    expect(bar.map((c) => ringTextsOf(c).length)).toEqual([1, 1, 0]);
    expect(bar[0]?.className).toBe("board-slot board-slot-busy");
    expect(bar[2]?.className).toBe("board-slot board-slot-idle");
    for (const c of bar) expect(c.kids[0]!.kids[1]!.className).toBe("board-ring-phase");
    // 忙碌格有光晕层（真元素，reduced-motion 的 * 规则停得掉）、空闲格没有；svg 的 aria-label 拼议题号加
    // 阶段（空闲格只有「空闲」），role="img"。 / A busy cell carries the glow layer (a real element
    // reduced-motion's * rule can stop), an idle one none; the svg's aria-label assembles the issue number plus
    // the phase (idle just "空闲"), with role="img".
    expect(bar[0]!.kids[0]!.kids[0]!.kids[0]!.className).toBe("board-ring-glow");
    expect(bar[2]!.kids[0]!.kids[0]!.kids).toHaveLength(1);
    expect(bar[0]!.kids[0]!.kids[0]!.kids[1]!.attrs["role"]).toBe("img");
    expect(bar[0]!.kids[0]!.kids[0]!.kids[1]!.attrs["aria-label"]).toBe("#258 门槛");
    expect(bar[2]!.kids[0]!.kids[0]!.kids[0]!.attrs["aria-label"]).toBe("空闲");
    // 进度弧的 dasharray 对得上 step=5（gate）：弧长 = 周长 × 5/6，rotate(-90) 让弧从 12 点起画。#1374：环放大到
    // 48×48（viewBox 跟着 0 0 48 48、半径 20、描边 4——内径 36），环里的数字 12px、text-anchor 与
    // dominant-baseline 居中，任何长度都不写 textLength（三位数的 258 在 12px 下约 21px 宽，在内径里）。
    // / The arc's dasharray matches step=5 (gate): the arc length = circumference × 5/6, and rotate(-90) starts
    // it at 12 o'clock. #1374: the ring grows to 48×48 (the viewBox follows at 0 0 48 48, radius 20, stroke 4 —
    // a 36 inner diameter); the digits in the ring are 12px, centred by text-anchor and dominant-baseline, and
    // no length ever writes textLength (three digits like 258 run ~21px wide at 12px, inside the inner diameter).
    const ringC = 2 * Math.PI * 20;
    expect(ringArcsOf(bar[0]!)[0]!.attrs["stroke-dasharray"]).toBe(ringC * (5 / 6) + " " + (ringC - ringC * (5 / 6)));
    expect(ringArcsOf(bar[0]!)[0]!.attrs["transform"]).toBe("rotate(-90 24 24)");
    expect(ringSvgOf(bar[0]!).attrs["viewBox"]).toBe("0 0 48 48");
    expect(ringSvgOf(bar[0]!).attrs["width"]).toBe("48");
    expect(ringSvgOf(bar[0]!).attrs["height"]).toBe("48");
    const ringTrackOf = (cell: FakeEl): FakeEl => ringSvgOf(cell).kids.filter((k) => k.tag === "circle" && k.attrs["class"] === "board-ring-track")[0]!;
    for (const c of bar) {
      for (const k of [ringTrackOf(c), ...ringArcsOf(c)]) {
        expect(k.attrs["cx"]).toBe("24");
        expect(k.attrs["cy"]).toBe("24");
        expect(k.attrs["r"]).toBe("20");
        expect(k.attrs["stroke-width"]).toBe("4");
      }
    }
    expect(ringTextsOf(bar[0]!)[0]!.attrs["class"]).toBe("board-ring-text");
    for (const c of bar) {
      for (const t of ringTextsOf(c)) {
        expect(t.attrs["x"]).toBe("24");
        expect(t.attrs["y"]).toBe("24");
        expect(t.attrs["text-anchor"]).toBe("middle");
        expect(t.attrs["dominant-baseline"]).toBe("central");
        expect(t.attrs["textLength"]).toBeUndefined();
        expect(t.attrs["lengthAdjust"]).toBeUndefined();
      }
    }
    // boardRingDash 边界（#1346）：0..6 的整数照算（6 的 gap 为 0、弧画满一圈），0 没有弧长；不是 0..6 的
    // 整数（负数、小数、NaN、字符串）一律按 0，大于 6 的整数夹到 6。 / boardRingDash's edges (#1346):
    // integers in 0..6 compute as is (6's gap is 0, the arc closes the circle) and 0 has no arc length; anything
    // failing to be an integer in 0..6 (negatives, fractions, NaN, strings) reads as 0, an integer above 6
    // clamps to 6.
    const boardRingDash = new Function("return " + grab("boardRingDash"))() as (step: unknown, r: number) => { len: number; gap: number };
    // 期望值按函数的同一条算式拼（先除后乘的比例式），别用 π 的代数恒等式——浮点上 2πr×3/6 ≠ πr。 /
    // Expected values ride the function's own formula (the divide-first ratio), never π's algebraic identity —
    // in floating point 2πr×3/6 ≠ πr.
    const dashOf = (s: number): { len: number; gap: number } => {
      const c = 2 * Math.PI * 15;
      return { len: c * (s / 6), gap: c - c * (s / 6) };
    };
    expect(boardRingDash(0, 15)).toEqual(dashOf(0));
    expect(dashOf(0).len).toBe(0);
    expect(boardRingDash(3, 15)).toEqual(dashOf(3));
    expect(boardRingDash(6, 15)).toEqual(dashOf(6));
    expect(dashOf(6).gap).toBe(0);
    expect(boardRingDash(7, 15)).toEqual(dashOf(6));
    expect(boardRingDash(99, 15)).toEqual(dashOf(6));
    expect(boardRingDash(-1, 15)).toEqual(dashOf(0));
    expect(boardRingDash(2.5, 15)).toEqual(dashOf(0));
    expect(boardRingDash(NaN, 15)).toEqual(dashOf(0));
    expect(boardRingDash("3", 15)).toEqual(dashOf(0));
    expect(boardRingDash(undefined, 15)).toEqual(dashOf(0));
    // #1348：li 只挂 div.board-card 容器，cardOf 取的是容器里的整卡链接 a.board-card-link（议题号合法才有 href，
    // bad snap 的号码不拼链接，fail-closed）。 / #1348: the li mounts the div.board-card container alone and cardOf
    // takes the whole-card link a.board-card-link inside it (only a valid issue number earns the href, a bad
    // snapshot's number builds no link, fail-closed).
    const cardBoxOf = (k: string): FakeEl => doc.getElementById("bd-list-" + k).kids[0]!.kids[0]!;
    const cardOf = (k: string): FakeEl => cardBoxOf(k).kids[0]!;
    expect(cardBoxOf("running").kids).toHaveLength(1);
    expect(cardBoxOf("running").tag).toBe("div");
    expect(cardBoxOf("running").className).toBe("board-card");
    expect(cardOf("running").tag).toBe("a");
    expect(cardOf("running").className).toBe("board-card-link");
    expect(cardOf("running").href).toBe("#/issue/258");
    // #1344（评审打回）：卡头两段——左边 span.board-card-head-main 装议题号与标签（窄列在里面换行），右边
    // 类型容器 span.board-type（圆点 + 类型名）排卡头最后、钉在右上角；#1370 起没有已知类型时右上角写第一个
    // 标签名（灰点 + 灰字），标签条不再重复它——「界面」是唯一的标签，左段只剩议题号。 / #1344 (review
    // bounce): the head holds two parts — span.board-card-head-main on the left with the issue number and tags
    // (wrapping inside it in a narrow column), and the span.board-type container (dot + type name) last in the
    // head, pinned top-right; from #1370 a card with no known type writes its first label top-right (gray dot +
    // gray name) and the tag strip never repeats it — "界面" is the only label here, so the left part keeps the
    // issue number alone.
    expect(cardOf("running").kids[0]?.kids.map((k) => k.className)).toEqual(["board-card-head-main", "board-type"]);
    expect(cardOf("running").kids[0]?.kids[0]?.kids.map((k) => k.textContent)).toEqual(["#258"]);
    const runType = cardOf("running").kids[0]!.kids[cardOf("running").kids[0]!.kids.length - 1]!;
    expect(runType.className).toBe("board-type");
    expect(runType.kids.map((k) => k.className)).toEqual(["board-type-dot board-type-other", "board-type-name"]);
    expect(runType.kids[0]?.textContent).toBe("");
    expect(runType.kids[1]?.textContent).toBe("界面");
    // #1370：右上角名字的完整原文进悬停 title（容器 max-width:60% 会截断，标签条里又不再有这个名字）。 / #1370:
    // the top-right name's full text rides the hover title (the container's max-width:60% may truncate it, and
    // the tag strip no longer repeats it).
    expect(runType.kids[1]?.title).toBe("界面");
    expect(cardOf("running").kids[1]?.textContent).toBe("在跑卡");
    // 浏览器验收打回第三条：标题全文进悬停 title（行数截断后悬停仍看得到整句）；#1350 起空标题显示「（标题
    // 未取到）」回退文案（title 带回退文案）、整卡链接照常可点。 / Third browser verify bounce: the full title
    // rides the hover title (the whole sentence stays readable after the line clamp); from #1350 an empty title
    // shows the "(title unavailable)" fallback (the hover title carries the fallback too) and the whole-card
    // link stays clickable.
    expect(cardOf("running").kids[1]?.title).toBe("在跑卡");
    expect(cardOf("stuck").href).toBe("#/issue/12");
    expect(cardOf("stuck").kids[1]?.title).toBe("（标题未取到）");
    expect(cardOf("running").kids[2]?.textContent).toBe("门槛 · 第 5/6 步 · 已用 1 小时");
    // #1305：PR 号旁接行数位；#1350 起取不到时该段省略——CI 数据没到就只剩「PR #1042」，不再出现孤立的「—」。
    // / #1305: the counts slot follows the PR number; from #1350 an unavailable slot drops the segment — with
    // the CI data absent only "PR #1042" remains, no lone "—".
    expect(cardOf("review").kids[2]?.textContent).toBe("PR #1042");
    expect(cardOf("merged").kids[2]?.textContent).toBe("PR #60");
    expect(cardOf("todo").href).toBe("#/issue/40");
    // #1344：列头数量徽章填该列卡片数（满员快照每列一张）。 / #1344: the column head's count badge takes that
    // column's card count (one card per column in this full snapshot).
    expect(t("bd-cnt-todo")).toBe("1");
    expect(t("bd-cnt-running")).toBe("1");
    expect(t("bd-cnt-stuck")).toBe("1");
    expect(t("bd-cnt-review")).toBe("1");
    expect(t("bd-cnt-merged")).toBe("1");
    // 无 meta 的列（待开工 / 卡住）不画 meta 行；空标题照回退文案显示；空列亮出说明。 / Columns without meta
    // (to do / stuck) draw no meta line; an empty title shows the fallback copy; an empty column lights its note.
    expect(cardOf("todo").kids).toHaveLength(2);
    expect(cardOf("stuck").kids[1]?.textContent).toBe("（标题未取到）");
    // #1344：在做卡的状态行——阶段名加进度条（gate = 第 5/6 步 → 宽度 83%）。 / #1344: a running card's status
    // row — the phase name plus a progress bar (gate = step 5/6 → width 83%).
    expect(cardOf("running").kids[3]?.className).toBe("board-status");
    expect(cardOf("running").kids[3]?.kids[0]?.textContent).toBe("门槛");
    expect(cardOf("running").kids[3]?.kids[1]?.className).toBe("board-prog");
    expect(cardOf("running").kids[3]?.kids[1]?.kids[0]?.className).toBe("board-prog-fill");
    expect(cardOf("running").kids[3]?.kids[1]?.kids[0]?.style.width).toBe("83%");
    // #1344：待审卡状态行——CI 数据没到时写「CI 未知」（绝不默认算通过），没有行数段；已合并卡写对勾
    // （mergedAt 缺时时间省略）。 / #1344: a review card's status row — with no CI data yet it writes "CI
    // unknown" (never a default pass), no counts segment; a merged card draws the check (a missing mergedAt
    // drops the time).
    expect(cardOf("review").kids[3]?.kids.map((k) => k.textContent)).toEqual(["CI 未知"]);
    expect(cardOf("review").kids[3]?.kids[0]?.className).toBe("board-st-ci board-st-ci-unknown");
    expect(cardOf("merged").kids[3]?.kids.map((k) => k.textContent)).toEqual(["✓"]);
    expect(cardOf("merged").kids[3]?.kids[0]?.className).toBe("board-st-merged");
    // #1344：卡住卡根节点带 board-card-stuck（红左边框钩子）；依赖图来的卡没有 stuck 字段、状态行不画
    // （kids 仍是 头部+标题 两段）。「性能」不在已知类型名里 → 灰点；#1370 起它作为第一个标签写进右上角
    // （灰字），标签条不再画它，左段只有议题号。 / #1344: a stuck card's root carries board-card-stuck (the red
    // left-border hook); a deps-graph card without a stuck field draws no status row (kids stay the head + title
    // pair). "性能" is no known type name → the gray dot; from #1370 it is the first label and writes top-right
    // (gray name), the tag strip skips it, the left part holds the issue number alone.
    expect(cardBoxOf("stuck").className).toBe("board-card board-card-stuck");
    expect(cardOf("stuck").kids).toHaveLength(2);
    expect(cardOf("stuck").kids[0]?.kids[0]?.kids.map((k) => k.textContent)).toEqual(["#12"]);
    expect(cardOf("stuck").kids[0]?.kids).toHaveLength(2);
    expect(cardOf("stuck").kids[0]?.kids[1]?.className).toBe("board-type");
    expect(cardOf("stuck").kids[0]?.kids[1]?.kids.map((k) => k.className)).toEqual(["board-type-dot board-type-other", "board-type-name"]);
    expect(cardOf("stuck").kids[0]?.kids[1]?.kids[1]?.textContent).toBe("性能");
    // 有卡的列藏起说明。 / A column holding cards hides its note.
    expect(doc.getElementById("bd-e-todo").hidden).toBe(true);
    expect(doc.getElementById("bd-e-running").hidden).toBe(true);
    // #1304：没带 stuck 字段的卡（依赖图来的）容器里只有整卡链接一段，没有细节块。 / #1304: a card without a
    // stuck field (from the deps graph) keeps the container to the single whole-card link, no detail block.
    expect(doc.getElementById("bd-list-stuck").kids[0]?.kids[0]?.kids).toHaveLength(1);
    // 快照里的议题号不可信：含 <b> 的原文进 textContent、不拼 HTML（ADR 0020）。#1374：议题号不是纯数字时环里
    // 不建文字节点（收紧，不留半截），原文只进环下 span 的 textContent「#原文 · 阶段名」——span 没有子节点、
    // 字号不降（页面字号档最小 12px）。放在满员快照断言之后，免得这次重画把列清空、弄丢上面还要用的卡结构。
    // / A snapshot's issue numbers are untrusted: raw text carrying <b> lands in textContent, never spliced into
    // HTML (ADR 0020). #1374: a non-numeric issue number builds no text node in the ring (fail closed, no half
    // run) and the raw text goes only into the span under the ring via textContent, "#raw · phase" — the span
    // has no children and the font never steps down (the page's smallest type is 12px). It sits after the
    // full-snapshot assertions so this redraw emptying the columns can't drop the card structure they still need.
    api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: 1 },
      running: [{ issue: "<b>258</b>", phase: "gate", slotState: "working", startedAt: null }],
      board: { counts: { mergedToday: 0, running: 1, review: 0, stuck: 0 }, columns: { todo: [], running: [], stuck: [], review: [], merged: [] } },
    });
    const xssBar = doc.getElementById("board-slots").kids;
    expect(xssBar.map((c) => c.tag)).toEqual(["span"]);
    expect(ringTextsOf(xssBar[0]!)).toHaveLength(0);
    expect(ringTextOf(xssBar[0]!)).toBe("");
    const xssUnder = xssBar[0]!.kids[0]!.kids[1]!;
    expect(xssUnder.className).toBe("board-ring-phase");
    expect(xssUnder.textContent).toBe("#<b>258</b> · 门槛");
    expect(xssUnder.kids).toHaveLength(0);
    expect(ringSvgOf(xssBar[0]!).kids.filter((k) => k.tag === "b")).toHaveLength(0);
    expect(ringSvgOf(xssBar[0]!).attrs["aria-label"]).toBe("#<b>258</b> 门槛");
    // #1304 验收标准 1：卡住卡带细节块——「卡在 <泳道名>」一行（阶段走泳道名，认不出落「其他阶段」；#1370 起
    // 归类原因只在卡片状态行的红字里）、有问题时问题原文（按码点截 120，截断补省略号）、没有时退摘录，最后
    // 「到议题上回答」链接（坏议题号不拼）。 / Acceptance 1 on #1304: a stuck card carries a detail block — the
    // "stuck at <lane>" row (the stage through the lane names, unknown falling to "other phase"; from #1370 the
    // category reason lives on the card's red status row alone), the question verbatim when present (clipped at
    // 120 code points with an ellipsis when cut), the excerpt otherwise, and finally the answer-on-the-issue link
    // (a bad number builds none).
    api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 0, stuck: 4 },
        columns: {
          todo: [{ issue: "40", title: "排队卡", labels: [], blockers: ["#1100", "12x"], queueReason: "排满：并发位置已占完" }],
          running: [],
          stuck: [
            { issue: "953", title: "要人拍板", labels: [], stuck: { mode: "decide", stage: "implement", question: "要".repeat(130) } },
            { issue: "1103", title: "沙箱出错", labels: [], stuck: { mode: "error", category: "沙箱出错", stage: "prep", excerpt: "WorktreeError: Provider 'podman' create failed" } },
            { issue: "1104", title: "认不出阶段", labels: [], stuck: { mode: "decide", stage: "mystery" } },
            { issue: "12x", title: "裸卡住", labels: [], stuck: { mode: "error" } },
          ],
          review: [],
          merged: [],
        },
      },
    });
    const stuckLis = doc.getElementById("bd-list-stuck").kids;
    // #1348：每张卡的 li.kids[0] 是 div.board-card 容器，详情块是容器里整卡链接后面的孩子。 / #1348: each card's
    // li.kids[0] is the div.board-card container, the detail block a child of the container after the whole-card
    // link.
    expect(stuckLis.map((li) => li.kids[0]?.tag)).toEqual(["div", "div", "div", "div"]);
    // #1344：卡住列的卡容器带 board-card-stuck（红左边框）。 / #1344: card containers in the stuck column carry
    // board-card-stuck (the red left border).
    expect(stuckLis.map((li) => li.kids[0]?.className)).toEqual(["board-card board-card-stuck", "board-card board-card-stuck", "board-card board-card-stuck", "board-card board-card-stuck"]);
    const d953 = stuckLis[0]!.kids[0]!.kids[1]!;
    expect(d953.tag).toBe("div");
    // 浏览器验收打回：待拍板（mode: "decide"）的卡归类认不出时落「等人拍板」，不再误写「出错停下」。 / Browser
    // verify bounce: a decide card with no recognized category falls to "awaiting a decision", no longer the
    // misleading "stopped on error".
    // #1370：原因文字（等人拍板）只由卡片状态行的红字写（整卡链接的末段），细节块的首行只写「卡在 <泳道名>」。
    // / #1370: the reason text (awaiting a decision) is written once by the card's red status row (the whole-card
    // link's last part); the detail block's first row only says "stuck at <lane>".
    expect(d953.kids[0]?.textContent).toBe("卡在 实现");
    expect(stuckLis[0]!.kids[0]!.kids[0]!.kids[2]?.className).toBe("board-status");
    expect(stuckLis[0]!.kids[0]!.kids[0]!.kids[2]?.kids[0]?.className).toBe("board-st-stuck");
    expect(stuckLis[0]!.kids[0]!.kids[0]!.kids[2]?.kids[0]?.textContent).toBe("等人拍板");
    // #1344：正文行前缀照旧、整段原文放进 .board-q 子 span（不在 JS 里截断），码点超 120 时全文进悬停
    // title，span 里没有任何子元素。 / #1344: the body line keeps its prefix and the whole verbatim text moves
    // into a .board-q child span (no JS-side clipping), the full text riding the hover title past 120 code
    // points, the span carrying no child elements.
    expect(d953.kids[1]?.textContent).toBe("问题：");
    const q953 = d953.kids[1]?.kids[0];
    expect(q953?.className).toBe("board-q");
    expect(q953?.textContent).toBe("要".repeat(130));
    expect(q953?.title).toBe("要".repeat(130));
    expect(q953?.kids).toHaveLength(0);
    // 「到议题上回答」与「等 #n」同一写法：div.board-card-meta 里放一个不带类的 <a>，拿普通链接色，看得出能点
    // （浏览器验收打回）。 / The answer link matches the waiting-on line: a class-less <a> inside a
    // div.board-card-meta, earning the regular link colour so it reads as clickable (browser verify bounce).
    expect(d953.kids[2]?.tag).toBe("div");
    expect(d953.kids[2]?.className).toBe("board-card-meta");
    expect(d953.kids[2]?.kids[0]?.tag).toBe("a");
    expect(d953.kids[2]?.kids[0]?.className).toBe("");
    expect(d953.kids[2]?.kids[0]?.href).toBe("#/issue/953");
    expect(d953.kids[2]?.kids[0]?.textContent).toBe("到议题上回答");
    const d1103 = stuckLis[1]!.kids[0]!.kids[1]!;
    expect(d1103.kids[0]?.textContent).toBe("卡在 准备");
    // #1344 浏览器验收打回：line-clamp 按版面收起，窄列里不足 120 码点的原文也会被收掉几行，JS 量不到——
    // 所以不足 120 码点也照样写悬停 title（全文），正文整段在 .board-q span 里。 / #1344 browser verify
    // bounce: line-clamp collapses by layout, so a narrow column hides lines of a body under 120 code points
    // too, which JS can't measure — the hover title carries the full text under 120 code points as well, the
    // whole body sitting in the .board-q span.
    expect(d1103.kids[1]?.textContent).toBe("摘录：");
    const q1103 = d1103.kids[1]?.kids[0];
    expect(q1103?.className).toBe("board-q");
    expect(q1103?.textContent).toBe("WorktreeError: Provider 'podman' create failed");
    expect(q1103?.title).toBe("WorktreeError: Provider 'podman' create failed");
    expect(d1103.kids[2]?.kids[0]?.href).toBe("#/issue/1103");
    // 认不出的阶段落「其他阶段」；没有 question / excerpt 就没有正文行。 / An unknown stage falls to "other
    // phase"; no question / excerpt means no body line.
    expect(stuckLis[2]!.kids[0]!.kids[1]!.kids[0]?.textContent).toBe("卡在 其他阶段");
    expect(stuckLis[2]!.kids[0]!.kids[1]!.kids[1]?.kids[0]?.textContent).toBe("到议题上回答");
    expect(stuckLis[2]!.kids[0]!.kids[1]!.kids).toHaveLength(2);
    // 裸 { mode: "error" }：无归类无阶段——#1370 起没有阶段就不画「卡在」行，原因只留卡片状态行的红字兜底
    // （「出错停下」），细节块一行都不剩、整块不画（容器里只有整卡链接）；坏议题号连「到议题上回答」也不画
    // （fail-closed）。 / A bare { mode: "error" }: no category, no stage — from #1370 no stage draws no
    // "stuck at" row, the reason stays with the card's red status row alone (the fallback "stopped on error"),
    // the detail block has no row left and never mounts (the container holds the whole-card link alone); a bad
    // number drops the answer link too (fail-closed).
    expect(stuckLis[3]!.kids[0]!.kids).toHaveLength(1);
    expect(stuckLis[3]!.kids[0]!.kids[0]!.kids[2]?.kids[0]?.className).toBe("board-st-stuck");
    expect(stuckLis[3]!.kids[0]!.kids[0]!.kids[2]?.kids[0]?.textContent).toBe("出错停下");
    // #1304 验收标准 2：待开工卡画「等 #n」——合法号码是链接、坏号只有文本，多项之间用分隔符；队列快照的
    // 没开工原因原句照画（不另加前缀）。 / Acceptance 2 on #1304: a to-do card draws "waiting on #n" — a valid
    // number is a link, a bad one text only, items joined by the separator; the queue snapshot's not-started
    // reason draws verbatim (no extra prefix).
    const todoLi = doc.getElementById("bd-list-todo").kids[0]!;
    expect(todoLi.kids[0]?.tag).toBe("div");
    const dTodo = todoLi.kids[0]!.kids[1]!;
    // FakeEl 的 textContent 不聚合子节点，等行整句按子节点列表断言。 / FakeEl's textContent doesn't aggregate
    // children, so the waiting line asserts as its child list.
    expect(dTodo.kids[0]?.kids.map((k) => k.textContent)).toEqual(["等 #1100", "、", "等 #12x"]);
    expect(dTodo.kids[0]?.kids[0]?.tag).toBe("a");
    expect(dTodo.kids[0]?.kids[0]?.href).toBe("#/issue/1100");
    expect(dTodo.kids[0]?.kids[1]?.tag).toBe("span");
    expect(dTodo.kids[0]?.kids[2]?.tag).toBe("span");
    expect(dTodo.kids[1]?.textContent).toBe("排满：并发位置已占完");
    // —— #1370 验收标准 1–3：同一个标签名一张卡只出现一次——已知类型标签（enhancement）进了右上角后标签条
    // 不再画它，重名的标签也只画一次；只有非类型标签（console）的卡右上角是灰点加「console」（完整名字进
    // 悬停 title），标签条里不再有它；完全没有标签的卡右上角只有圆点一个子节点、不留空的文字节点；卡住卡
    // 的原因文字整张卡只出现一次，「卡在 <阶段>」照旧。整卡文字按 FakeEl 树逐节点收集（textContent 不聚合
    // 子节点）。 / —— #1370 acceptance 1–3: a label name appears once per card — a known type label
    // (enhancement) moves top-right and the tag strip skips it, a repeated name draws once too; a card with only
    // a non-type label (console) shows the gray dot plus "console" top-right (the full name on the hover title)
    // and the strip never repeats it; a card with no label keeps the dot as the top-right's only child, no empty
    // text node; a stuck card's reason text appears once on the whole card, "stuck at <phase>" unchanged. The
    // whole card's text is gathered node by node off the FakeEl tree (textContent doesn't aggregate children).
    const textsOf = (el: FakeEl): string[] => [el.textContent, ...el.kids.flatMap(textsOf)];
    const count = (els: FakeEl[], needle: string): number => els.map(textsOf).flat().reduce((n, s) => n + s.split(needle).length - 1, 0);
    api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 2, review: 0, stuck: 2 },
        columns: {
          todo: [],
          running: [
            { issue: "1101", title: "类型加普通标签", labels: ["enhancement", "console", "viz", "console"], phase: "implement", startedAt: null, slotState: "ci-waiting" },
            { issue: "258", title: "只有普通标签", labels: ["console"], phase: "implement", startedAt: null, slotState: "ci-waiting" },
          ],
          stuck: [
            { issue: "953", title: "无标签卡住", labels: [], stuck: { mode: "decide", stage: "implement", question: "要继续吗" } },
            { issue: "1103", title: "建沙箱失败", labels: [], stuck: { mode: "error", category: "沙箱出错", stage: "prep", excerpt: "沙箱出错：WorktreeError: create failed" } },
          ],
          review: [],
          merged: [],
        },
      },
    });
    const runLis = doc.getElementById("bd-list-running").kids;
    const typeOf = (box: FakeEl): FakeEl => box.kids[0]!.kids[0]!.kids[1]!;
    const tagsOf = (box: FakeEl): FakeEl[] => box.kids[0]!.kids[0]!.kids[0]!.kids.slice(1);
    expect(typeOf(runLis[0]!.kids[0]!).kids.map((k) => k.className)).toEqual(["board-type-dot board-type-feature", "board-type-name"]);
    expect(typeOf(runLis[0]!.kids[0]!).kids[1]?.textContent).toBe("enhancement");
    expect(typeOf(runLis[0]!.kids[0]!).kids[1]?.title).toBe("enhancement");
    expect(tagsOf(runLis[0]!.kids[0]!).map((k) => k.textContent)).toEqual(["console", "viz"]);
    expect(tagsOf(runLis[0]!.kids[0]!).map((k) => k.className)).toEqual(["board-tag board-type-other", "board-tag board-type-other"]);
    expect(count([runLis[0]!.kids[0]!], "enhancement")).toBe(1);
    expect(count([runLis[0]!.kids[0]!], "console")).toBe(1);
    expect(typeOf(runLis[1]!.kids[0]!).kids.map((k) => k.className)).toEqual(["board-type-dot board-type-other", "board-type-name"]);
    expect(typeOf(runLis[1]!.kids[0]!).kids[1]?.textContent).toBe("console");
    expect(typeOf(runLis[1]!.kids[0]!).kids[1]?.title).toBe("console");
    expect(tagsOf(runLis[1]!.kids[0]!)).toHaveLength(0);
    expect(count([runLis[1]!.kids[0]!], "console")).toBe(1);
    const noLabelBox = doc.getElementById("bd-list-stuck").kids[0]!.kids[0]!;
    expect(typeOf(noLabelBox).kids.map((k) => k.className)).toEqual(["board-type-dot board-type-other"]);
    expect(typeOf(noLabelBox).kids).toHaveLength(1);
    const sandboxBox = doc.getElementById("bd-list-stuck").kids[1]!.kids[0]!;
    expect(count([sandboxBox], "沙箱出错")).toBe(1);
    expect(sandboxBox.kids[0]!.kids[2]?.kids[0]?.textContent).toBe("沙箱出错");
    expect(sandboxBox.kids[1]!.kids[0]?.textContent).toBe("卡在 准备");
    // 真实停评论的摘录以归类前缀开头（「沙箱出错：…」，归类本就按开头认）：卡上摘录剥掉这个前缀，原因整卡只出现
    // 一次（#1376 验收打回）；正文其余部分与悬停 title 照旧。 / A real stop comment's excerpt opens with the
    // category prefix ("沙箱出错：…" — the category is read off that opening): the card's excerpt drops it so the
    // reason shows once per card (#1376 verify bounce); the rest of the body and the hover title stay.
    const sandboxQ = sandboxBox.kids[1]!.kids[1]!;
    expect(sandboxQ.textContent).toBe("摘录：");
    expect(sandboxQ.kids[0]?.textContent).toBe("WorktreeError: create failed");
    expect(sandboxQ.kids[0]?.title).toBe("WorktreeError: create failed");
    expect(count([noLabelBox], "等人拍板")).toBe(1);
    expect(noLabelBox.kids[1]!.kids[0]?.textContent).toBe("卡在 实现");
    // 英文文案：bd-why 模板换成英文份（真页面按终端语言渲染）后同一张卡写「stuck at <阶段>」，原因仍只在红字行。
    // / English copy: with the bd-why template swapped for the English one (the real page renders it by the
    // terminal language) the same card reads "stuck at <phase>", the reason still on the red row alone.
    const zhWhy = BD.why;
    BD.why = "stuck at {s}";
    try {
      const enView = mkApi(null, "route-board", "en");
      enView.api.renderBoard({
        at: "2026-12-30T07:00:00.000Z",
        infra: { max: null },
        running: [],
        board: {
          counts: { mergedToday: 0, running: 0, review: 0, stuck: 4 },
          columns: { todo: [], running: [], stuck: [
            { issue: "1103", title: "", labels: [], stuck: { mode: "error", category: "Sandbox error", stage: "prep" } },
            { issue: "1105", title: "", labels: [], stuck: { mode: "error", category: "sandbox error", stage: "prep", excerpt: "sandbox error: WorktreeError: boom" } },
            // 摘录只剩前缀：不剥成空行，原文照写。 / An excerpt that is nothing but the prefix isn't stripped to an empty line.
            { issue: "1106", title: "", labels: [], stuck: { mode: "error", category: "sandbox error", stage: "prep", excerpt: "sandbox error:" } },
            // 前缀后不是冒号（只是同词开头）：不剥。 / The category word without a colon after it: not stripped.
            { issue: "1107", title: "", labels: [], stuck: { mode: "error", category: "sandbox error", stage: "prep", excerpt: "sandbox errors piled up" } },
          ], review: [], merged: [] },
        },
      });
      const enList = enView.doc.getElementById("bd-list-stuck").kids;
      const enBox = enList[0]!.kids[0]!;
      expect(enBox.kids[0]!.kids[2]?.kids[0]?.textContent).toBe("Sandbox error");
      expect(enBox.kids[1]!.kids[0]?.textContent).toBe("stuck at 准备");
      expect(enList[1]!.kids[0]!.kids[1]!.kids[1]!.kids[0]?.textContent).toBe("WorktreeError: boom");
      expect(count([enList[1]!.kids[0]!], "sandbox error")).toBe(1);
      expect(enList[2]!.kids[0]!.kids[1]!.kids[1]!.kids[0]?.textContent).toBe("sandbox error:");
      expect(enList[3]!.kids[0]!.kids[1]!.kids[1]!.kids[0]?.textContent).toBe("sandbox errors piled up");
    } finally {
      BD.why = zhWhy;
    }
    // #1377：停评论按控制器的语言写、卡片按控制台页面自己的语言显示，两边语言不同时摘录开头是归类的另一种语言
    // 写法——两种写法各比对一次，哪种对上剥哪种（英文界面验收 #1376 时发现：摘录带着中文前缀「沙箱出错：」）。
    // 英文页面 + 中文控制器的停评论（演示控制台的 #1103 就是这一种）：红字行写翻译后的「sandbox error」，摘录剥掉
    // 中文前缀，悬停 title 同步；中英冒号都认，只差大小写不算对上。 / #1377: a stop comment is written in the
    // controller's language while the card shows the console page's own — when the two differ the excerpt opens
    // with the category's other-language spelling, so both spellings get a try and whichever matches strips
    // (found verifying #1376 in English: the excerpt kept the Chinese prefix "沙箱出错："). An English page with
    // a zh controller's stop comment (the demo console's #1103 is exactly this): the red row shows the
    // translated "sandbox error", the excerpt drops the Chinese prefix, the hover title follows; both colon
    // widths count, a case difference is no match.
    const zhExcerpt = BD.excerpt;
    BD.why = "stuck at {s}";
    BD.excerpt = "Excerpt: ";
    const crossRow = (issue: string, category: string, excerpt: string): Record<string, unknown> => ({ issue: issue, title: "", labels: [], stuck: { mode: "error", category: category, stage: "prep", excerpt: excerpt } });
    try {
      const crossView = mkApi(null, "route-board", "en");
      crossView.api.renderBoard({
        at: "2026-12-30T07:00:00.000Z",
        infra: { max: null },
        running: [],
        board: {
          counts: { mergedToday: 0, running: 0, review: 0, stuck: 8 },
          columns: { todo: [], running: [], review: [], merged: [], stuck: [
            crossRow("1103", "sandbox error", "沙箱出错：WorktreeError: create failed"),
            crossRow("1104", "sandbox error", "沙箱出错: WorktreeError: half-width colon"),
            // 另一种语言的归类后面不是冒号（只是同词开头）、剥完为空：照原文写。 / The other language's
            // category without a colon after it (a same-word opening only), or nothing left after: verbatim.
            crossRow("1105", "sandbox error", "沙箱出错（重试多次仍失败）：EOF"),
            crossRow("1106", "sandbox error", "沙箱出错："),
            // 归类认不出（空串）或对不上这个前缀（别的归类）：红字行写的是别的，摘录是原因唯一出处——不剥。
            // / An unrecognized category (empty) or one that isn't this prefix (another category): the red row
            // wrote something else and the excerpt is the reason's only spot — not stripped.
            crossRow("1107", "", "沙箱出错：WorktreeError: create failed"),
            crossRow("1108", "needs a decision", "沙箱出错：WorktreeError: create failed"),
            // 只差大小写不算对上（前缀比对整串、区分大小写）。 / A case difference is no match (the prefix
            // comparison is whole-string and case-sensitive).
            crossRow("1109", "sandbox error", "Sandbox error: WorktreeError: boom"),
            // 归类认不出时，摘录自己以冒号开头也不剥。 / With no recognized category an excerpt that opens
            // with a colon of its own isn't stripped either.
            crossRow("1110", "", "：只剩冒号"),
          ] },
        },
      });
      const crossList = crossView.doc.getElementById("bd-list-stuck").kids;
      const qOf = (box: FakeEl): FakeEl | undefined => box.kids[1]!.kids[1]!.kids[0];
      const crossBox = crossList[0]!.kids[0]!;
      expect(crossBox.kids[0]!.kids[2]?.kids[0]?.textContent).toBe("sandbox error");
      expect(crossBox.kids[1]!.kids[1]!.textContent).toBe("Excerpt: ");
      expect(qOf(crossBox)?.textContent).toBe("WorktreeError: create failed");
      expect(qOf(crossBox)?.title).toBe("WorktreeError: create failed");
      expect(qOf(crossBox)?.kids).toHaveLength(0);
      expect(count([crossBox], "沙箱出错")).toBe(0);
      expect(count([crossBox], "sandbox error")).toBe(1);
      expect(qOf(crossList[1]!.kids[0]!)?.textContent).toBe("WorktreeError: half-width colon");
      expect(qOf(crossList[2]!.kids[0]!)?.textContent).toBe("沙箱出错（重试多次仍失败）：EOF");
      expect(qOf(crossList[3]!.kids[0]!)?.textContent).toBe("沙箱出错：");
      expect(qOf(crossList[4]!.kids[0]!)?.textContent).toBe("沙箱出错：WorktreeError: create failed");
      expect(qOf(crossList[5]!.kids[0]!)?.textContent).toBe("沙箱出错：WorktreeError: create failed");
      expect(qOf(crossList[6]!.kids[0]!)?.textContent).toBe("Sandbox error: WorktreeError: boom");
      expect(qOf(crossList[7]!.kids[0]!)?.textContent).toBe("：只剩冒号");
    } finally {
      BD.why = zhWhy;
      BD.excerpt = zhExcerpt;
    }
    // 反过来（中文页面 + 英文控制器的停评论）同理。 / And the other way round (a zh page with an en
    // controller's stop comment).
    api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 0, stuck: 1 },
        columns: { todo: [], running: [], review: [], merged: [], stuck: [{ issue: "1103", title: "", labels: [], stuck: { mode: "error", category: "沙箱出错", stage: "prep", excerpt: "sandbox error: WorktreeError: boom" } }] },
      },
    });
    const mirrorBox = doc.getElementById("bd-list-stuck").kids[0]!.kids[0]!;
    expect(mirrorBox.kids[0]!.kids[2]?.kids[0]?.textContent).toBe("沙箱出错");
    expect(mirrorBox.kids[1]!.kids[1]!.kids[0]?.textContent).toBe("WorktreeError: boom");
    expect(count([mirrorBox], "sandbox error")).toBe(0);
    // 没被挡的卡没有「等」行，只有队列原因。 / An unblocked card has no waiting line, just the queue reason.
    api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 0, stuck: 0 },
        columns: { todo: [{ issue: "41", title: "没挡卡", labels: [], queueReason: "排在前面的议题还没开工" }], running: [], stuck: [], review: [], merged: [] },
      },
    });
    expect(doc.getElementById("bd-list-todo").kids[0]?.kids[0]?.kids).toHaveLength(2);
    expect(doc.getElementById("bd-list-todo").kids[0]?.kids[0]?.kids[1]?.kids.map((k) => k.textContent)).toEqual(["排在前面的议题还没开工"]);
    // 非法议题号：卡不拼链接但照常显示。 / An invalid issue number: no link, the card still shows.
    api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: { counts: { mergedToday: 0, running: 0, review: 0, stuck: 0 }, columns: { todo: [{ issue: "12x", title: "坏号卡", labels: [] }], running: [], stuck: [], review: [], merged: [] } },
    });
    expect(doc.getElementById("bd-list-todo").kids[0]?.kids[0]?.kids[0]?.href).toBe("");
    expect(doc.getElementById("bd-list-todo").kids[0]?.kids[0]?.kids[0]?.kids[0]?.kids[0]?.kids[0]?.textContent).toBe("#12x");
    // 空列亮出说明。 / An empty column lights its note.
    expect(doc.getElementById("bd-e-todo").hidden).toBe(true);
    expect(doc.getElementById("bd-e-running").hidden).toBe(false);
    // #1350：meta 的已用时长段——startedAt 没带（elapsed 回「—」）时整段省略，meta 不出现孤立的「—」；阶段与
    // 照常能算的进度还在。 / #1350: the meta's elapsed segment — a missing startedAt (elapsed reading "—") drops
    // the whole segment, no lone "—" in the meta; the phase and the still-computable progress stay.
    api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 1, review: 0, stuck: 0 },
        columns: { todo: [], running: [{ issue: "77", title: "没开始时间卡", labels: [], phase: "implement", startedAt: null, slotState: "ci-waiting" }], stuck: [], review: [], merged: [] },
      },
    });
    const noTime = doc.getElementById("bd-list-running").kids[0]!.kids[0]!.kids[0]!;
    expect(noTime.kids[2]?.textContent).toBe("实现 · 第 2/6 步");
    expect(noTime.kids[2]?.textContent).not.toContain("—");
    // 位置条 max 读不到只画占用格；snap.board 整个缺席（老服务端）当全空看板，五列清空、说明全亮、不抛错。
    // / Without a readable max the bar draws occupied cells only; a wholly missing snap.board (an older server)
    // reads as an empty board — five columns cleared, every note lit, no throw.
    api.renderBoard({ at: "2026-12-30T07:00:00.000Z", running: [{ issue: "9", phase: "verify", slotState: "working", startedAt: null }] });
    expect(doc.getElementById("board-slots").kids.map(ringTextOf)).toEqual(["9"]);
    expect(doc.getElementById("board-slots").kids.map(ringPhaseOf)).toEqual(["验证"]);
    expect(doc.getElementById("board-slots").kids.map((c) => ringArcsOf(c).length)).toEqual([1]);
    expect(t("bd-n-merged")).toBe("0");
    expect(doc.getElementById("bd-list-todo").kids).toHaveLength(0);
    expect(doc.getElementById("bd-e-todo").hidden).toBe(false);
    // #1374 验收：环里只写数字、超过四位只写后四位（按字符串截，前导零不丢），完整的「#议题号 · 阶段名」落到环下
    // 的 span；四位以内环下只写阶段名；环里的字 12px 且不用 textLength——位数 × 每位约 7px（等宽数字 12px 的
    // 上限）不超过内径（2 × (半径 − 描边 / 2)）；空闲格环里没有文字、环下「空闲」。 / Acceptance on #1374: the
    // ring holds digits only and from five digits on just the last four (sliced as a string, leading zeros kept),
    // with the whole "#issue · phase" dropping to the span under the ring; four digits or fewer keep just the
    // phase under it; the in-ring text is 12px with no textLength — digits × ~7px each (the ceiling for
    // tabular 12px digits) stays within the inner diameter (2 × (radius − stroke / 2)); an idle cell has no
    // text in the ring and "空闲" under it.
    const ringCase = (issue: string, max: number): FakeEl[] => {
      api.renderBoard({
        at: "2026-12-30T07:00:00.000Z",
        infra: { max },
        running: [{ issue, phase: "implement", slotState: "working", startedAt: null }],
        board: { counts: { mergedToday: 0, running: 1, review: 0, stuck: 0 }, columns: { todo: [], running: [], stuck: [], review: [], merged: [] } },
      });
      return doc.getElementById("board-slots").kids;
    };
    const expectFitsRing = (cell: FakeEl): void => {
      const texts = ringTextsOf(cell);
      const track = ringTrackOf(cell);
      const inner = 2 * (parseFloat(track.attrs["r"]) - parseFloat(track.attrs["stroke-width"]) / 2);
      for (const t of texts) {
        expect(t.attrs["textLength"]).toBeUndefined();
        expect(Array.from(t.textContent).length * 7).toBeLessThanOrEqual(inner);
      }
    };
    const five = ringCase("12345", 2);
    expect(five.map(ringTextOf)).toEqual(["2345", ""]);
    expect(five.map(ringPhaseOf)).toEqual(["#12345 · 实现", "空闲"]);
    expect(ringSvgOf(five[0]!).attrs["aria-label"]).toBe("#12345 实现");
    expectFitsRing(five[0]!);
    const four = ringCase("1346", 2);
    expect(four.map(ringTextOf)).toEqual(["1346", ""]);
    expect(four.map(ringPhaseOf)).toEqual(["实现", "空闲"]);
    expectFitsRing(four[0]!);
    const padded = ringCase("0012345", 2);
    expect(padded.map(ringTextOf)).toEqual(["2345", ""]);
    expect(padded.map(ringPhaseOf)).toEqual(["#0012345 · 实现", "空闲"]);
    // 环里的文字节点只有文字、没有子节点；环下 span 同理（原文再长也不拆成元素）。 / The ring's text node
    // holds text and no children; so does the span under it (however long the raw text, it never splits into elements).
    for (const cell of [five[0]!, four[0]!, padded[0]!]) {
      expect(ringTextsOf(cell)[0]!.kids).toHaveLength(0);
      expect(cell.kids[0]!.kids[1]!.kids).toHaveLength(0);
    }
    // #1305 三个纯函数的边界：档位顺序 failed > 运行中/排队 > 通过 > 全 0，行缺失、带 unknown、坏计数（负数 /
    // 小数 / 字符串）一律回 unknown、绝不默认通过；外链平台只认 https 加两种固定路径形状；行数两个都是非负
    // 整数才画「+a −d」（U+2212 减号），缺一或类型不对回「—」。 / The three #1305 pure functions' edges: the
    // tier order failed > running/queued > passed > all zero, with a missing row, an unknown one, or bad counts
    // (negative / fractional / string) reading unknown, never a default pass; the link platform accepts only
    // https plus the two fixed path shapes; "+a −d" (a U+2212 minus) draws only when both counts are non-negative
    // integers, missing one or a bad type reading "—".
    expect(api.boardCiTier(null)).toBe("unknown");
    expect(api.boardCiTier({ number: 1, branch: "b", unknown: { reason: "no checks reported on the branch" } })).toBe("unknown");
    expect(api.boardCiTier({ failed: 0, running: 0, queued: 0, passed: 0 })).toBe("none");
    expect(api.boardCiTier({ failed: 0, running: 0, queued: 2, passed: 0 })).toBe("run");
    expect(api.boardCiTier({ failed: 0, running: 1, queued: 0, passed: 0 })).toBe("run");
    expect(api.boardCiTier({ failed: 2, running: 0, queued: 0, passed: 3 })).toBe("fail");
    expect(api.boardCiTier({ failed: 0, running: 0, queued: 0, passed: 5 })).toBe("pass");
    expect(api.boardCiTier({ failed: "2", running: 0, queued: 0, passed: 5 })).toBe("unknown");
    expect(api.boardCiTier({ failed: -1, running: 0, queued: 0, passed: 5 })).toBe("unknown");
    expect(api.boardCiTier({ failed: 1.5, running: 0, queued: 0, passed: 5 })).toBe("unknown");
    expect(api.boardPrHost("https://github.com/o/r/pull/1042")).toBe("github");
    expect(api.boardPrHost("https://gitlab.com/g/p/-/merge_requests/60")).toBe("gitlab");
    expect(api.boardPrHost("http://github.com/o/r/pull/1042")).toBeNull();
    expect(api.boardPrHost("javascript:alert(1)")).toBeNull();
    expect(api.boardPrHost("https://github.com/o/r/compare/abc")).toBeNull();
    expect(api.boardPrHost("https://github.com/o/r/pull/abc")).toBeNull();
    expect(api.boardPrHost(undefined)).toBeNull();
    expect(api.boardLines(null)).toBe("—");
    expect(api.boardLines({ additions: 120, deletions: 45 })).toBe("+120 −45");
    expect(api.boardLines({ additions: 0, deletions: 0 })).toBe("+0 −0");
    expect(api.boardLines({ additions: 120 })).toBe("—");
    expect(api.boardLines({ additions: 1.5, deletions: 0 })).toBe("—");
    expect(api.boardLines({ additions: "12", deletions: 0 })).toBe("—");
    // #1305 验收标准 1 整帧：待审卡画原因行（泳道名 + 原因）、摘要行、CI 徽标（fail 档）与 GitHub 外链——外链
    // 挂在卡 <a> 外面的兄弟位置（嵌套 a 非法 HTML），rel / target 齐全；meta 行 PR 号后接「+120 −45」。
    // / Acceptance 1 on #1305, whole frame: the review card draws the reason row (lane name plus reason), the
    // summary row, the CI badge (fail tier) and the GitHub link — the link a sibling outside the card's <a>
    // (nested a is illegal HTML) with rel / target set; the meta line gains "+120 −45" after the PR number.
    const gh = mkApi(
      { kind: "github", prs: [{ number: 1042, branch: "sandcastle/issue-30", queued: 0, running: 0, failed: 2, passed: 1, additions: 120, deletions: 45 }] },
      "route-board",
    );
    gh.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 1, stuck: 0 },
        columns: {
          todo: [],
          running: [],
          stuck: [],
          review: [{ issue: "30", title: "等审卡", labels: [], pr: "1042", prHref: "https://github.com/o/r/pull/1042", leftPhase: "merge", leftReason: "autoMerge 关，留给人合并", leftCode: "autoMergeOff", reviewSummary: "实现与验收说明一致，受保护路径已放行。" }],
          merged: [],
        },
      },
    });
    const rc = gh.doc.getElementById("bd-list-review").kids[0]!;
    expect(rc.kids[0]?.tag).toBe("div");
    expect(rc.kids[0]?.kids[0]?.tag).toBe("a");
    expect(rc.kids[0]?.kids[0]?.kids[2]?.textContent).toBe("PR #1042 · +120 −45");
    const rd = rc.kids[0]!.kids[1]!;
    expect(rd.tag).toBe("div");
    // #1349：带 leftCode 的卡「留 PR：」行显示映射文案（服务端 hidden 文案），不显示原因原文、也不含「 / 」。
    // / #1349: a card with leftCode shows the mapped text (the server's hidden copy) on the "Left PR:" row —
    // never the raw reason, and never a " / ".
    expect(rd.kids[0]?.textContent).toBe("留 PR：合并 · autoMerge 关着，留给人合并");
    expect(rd.kids[0]?.textContent).not.toContain(" / ");
    expect(rd.kids[1]?.textContent).toBe("评审：实现与验收说明一致，受保护路径已放行。");
    expect(rd.kids[2]?.className).toBe("board-card-meta");
    expect(rd.kids[2]?.kids[0]?.className).toBe("board-ci board-ci-fail");
    expect(rd.kids[2]?.kids[0]?.textContent).toBe("CI 失败");
    expect(rd.kids[3]?.tag).toBe("div");
    expect(rd.kids[3]?.kids[0]?.tag).toBe("a");
    expect(rd.kids[3]?.kids[0]?.href).toBe("https://github.com/o/r/pull/1042");
    expect(rd.kids[3]?.kids[0]?.target).toBe("_blank");
    expect(rd.kids[3]?.kids[0]?.rel).toBe("noopener noreferrer");
    expect(rd.kids[3]?.kids[0]?.textContent).toBe("在 GitHub 打开");
    // GitLab 形状的 prHref 画「在 GitLab 打开」；CI 数据整个没到（null）时徽标是「CI 未知」，#1350 起行数位
    // 省略（meta 只剩「PR #60」），缺原因 / 摘要的行省略，卡片照画——fail-closed，绝不默认通过。 / A
    // GitLab-shaped prHref draws "Open on GitLab"; with the CI data wholly absent (null) the badge reads "CI
    // unknown" and from #1350 the counts slot drops out (the meta keeps only "PR #60"), the missing reason /
    // summary rows omitted, the card drawn all the same — fail-closed, never a default pass.
    const gl = mkApi(null, "route-board");
    gl.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 1, stuck: 0 },
        columns: { todo: [], running: [], stuck: [], review: [{ issue: "31", title: "等审卡二", labels: [], pr: "60", prHref: "https://gitlab.com/g/p/-/merge_requests/60" }], merged: [] },
      },
    });
    const gld = gl.doc.getElementById("bd-list-review").kids[0]!.kids[0]!.kids[1]!;
    expect(gld.kids).toHaveLength(2);
    expect(gld.kids[0]?.kids[0]?.className).toBe("board-ci board-ci-unknown");
    expect(gld.kids[0]?.kids[0]?.textContent).toBe("CI 未知");
    expect(gld.kids[1]?.kids[0]?.textContent).toBe("在 GitLab 打开");
    expect(gl.doc.getElementById("bd-list-review").kids[0]!.kids[0]?.kids[0]?.kids[2]?.textContent).toBe("PR #60");
    // 没有 PR 的依赖图待审卡：不画徽标行也不画外链（「CI 未知」会让人以为有 PR 查不了），整块回 null、li 只有
    // 卡本身。 / A deps-graph review card with no PR: neither a badge row nor a link draws ("CI unknown" would
    // read as a PR we failed to query), the block reads null and the li keeps the card alone.
    const noPr = mkApi({ kind: "github", prs: [] }, "route-board");
    noPr.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 1, stuck: 0 },
        columns: { todo: [], running: [], stuck: [], review: [{ issue: "959", title: "依赖图卡", labels: [] }], merged: [] },
      },
    });
    expect(noPr.doc.getElementById("bd-list-review").kids[0]!.kids).toHaveLength(1);
    // #1348：整块详情回 null，容器里只有整卡链接一段。 / #1348: the whole detail block reads null, the container
    // keeps the whole-card link alone.
    expect(noPr.doc.getElementById("bd-list-review").kids[0]!.kids[0]!.kids).toHaveLength(1);
    // meta 行没有 PR 位就没有行数位（省略）。 / No PR slot in the meta line means no counts slot (omitted).
    expect(noPr.doc.getElementById("bd-list-review").kids[0]!.kids[0]!.kids[0]?.kids).toHaveLength(2);
    // 验收标准 3：拉取失败存 { failed: true }，徽标「CI 未知」，卡上的标题与原因照画。 / Acceptance 3: a failed
    // fetch stores { failed: true }, the badge reads "CI unknown", the card's title and reason drawn all the same.
    const bad = mkApi({ failed: true }, "route-board");
    bad.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 1, stuck: 0 },
        columns: { todo: [], running: [], stuck: [], review: [{ issue: "30", title: "等审卡", labels: [], pr: "1042", prHref: "https://github.com/o/r/pull/1042", leftReason: "autoMerge 关，留给人合并", leftCode: "autoMergeOff", leftPhase: "merge" }], merged: [] },
      },
    });
    const bd = bad.doc.getElementById("bd-list-review").kids[0]!;
    expect(bd.kids[0]?.kids[0]?.kids[1]?.textContent).toBe("等审卡");
    expect(bd.kids[0]?.kids[1]?.kids[1]?.kids[0]?.className).toBe("board-ci board-ci-unknown");
    expect(bd.kids[0]?.kids[1]?.kids[1]?.kids[0]?.textContent).toBe("CI 未知");
    expect(bd.kids[0]?.kids[1]?.kids[0]?.textContent).toBe("留 PR：合并 · autoMerge 关着，留给人合并");
    // #1348 验收标准（FakeEl 递归断言）：卡住 / 待开工 / 待审三类卡的详情元素都是该卡 div.board-card 容器的
    // 后代（详情 div 是容器的直接孩子、排在整卡链接后面），整卡链接 a.board-card-link 的子树里没有任何
    // <a>——详情里的链接（到议题上回答 / 等 #n / 在 GitHub 打开）都落在容器内、链接外（嵌套 a 非法 HTML）。
    // / Acceptance on #1348 (a FakeEl recursive walk): a stuck, to-do and review card's detail elements are all
    // descendants of that card's div.board-card container (the detail div a direct child of the container, after
    // the whole-card link), and the whole-card link a.board-card-link's subtree holds no <a> at all — the
    // details' links (answer on the issue / waiting on #n / open on GitHub) all live inside the container,
    // outside the link (nested a is illegal HTML).
    const allFrame = mkApi({ kind: "github", prs: [{ number: 1042, branch: "sandcastle/issue-30", queued: 0, running: 0, failed: 1, passed: 2 }] }, "route-board");
    allFrame.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 1, stuck: 1 },
        columns: {
          todo: [{ issue: "40", title: "排队卡", labels: [], blockers: ["#1100"], queueReason: "排在前面的议题还没开工" }],
          running: [],
          stuck: [{ issue: "953", title: "要人拍板", labels: [], stuck: { mode: "decide", stage: "implement", question: "要不要升级依赖" } }],
          review: [{ issue: "30", title: "等审卡", labels: [], pr: "1042", prHref: "https://github.com/o/r/pull/1042", leftPhase: "merge", leftReason: "autoMerge 关，留给人合并", leftCode: "autoMergeOff", reviewSummary: "实现与验收说明一致。" }],
          merged: [],
        },
      },
    });
    const linkIn = (e: FakeEl): boolean => e.tag === "a" || e.kids.some(linkIn);
    for (const key of ["stuck", "todo", "review"]) {
      const li = allFrame.doc.getElementById("bd-list-" + key).kids[0]!;
      const box = li.kids[0]!;
      expect(box.tag, key).toBe("div");
      // #1344：卡住列的卡根节点带 board-card-stuck，其余列不带。 / #1344: a stuck-column card's root carries
      // board-card-stuck, the other columns don't.
      expect(box.className, key).toBe(key === "stuck" ? "board-card board-card-stuck" : "board-card");
      expect(box.kids, key).toHaveLength(2);
      const link = box.kids[0]!;
      const detail = box.kids[1]!;
      expect(link.tag, key).toBe("a");
      expect(link.className, key).toBe("board-card-link");
      expect(detail.tag, key).toBe("div");
      // 详情 div 是容器里排在整卡链接后面的兄弟；链接子树无 a（linkIn 对链接自身为真，查的是孩子）、详情子树有 a。
      // / The detail div a sibling inside the container, after the whole-card link; the link's subtree holds no a
      // (linkIn is true for the link itself, the walk checks the kids), the detail's subtree holds one.
      expect(link.kids.some(linkIn), key).toBe(false);
      expect(linkIn(detail), key).toBe(true);
    }
    // 验收标准 3 的拉取守卫：同一快照重复画不再拉；待审 PR 集合变了才再拉；key 排序后比较（同集合倒序不算
    // 变）；不在看板页时集合再变也不拉。 / Acceptance 3's fetch guard: redrawing the same snapshot never
    // refetches; a changed review PR set does; the key compares sorted (the same set reversed is no change); off
    // the board page even a changed set fetches nothing.
    const guard = mkApi(null, "route-board");
    const guardCols = (): Record<string, unknown[]> => ({ todo: [], running: [], stuck: [], review: [], merged: [] });
    const guardSnap = (review: unknown[]): Record<string, unknown> => ({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: { counts: { mergedToday: 0, running: 0, review: review.length, stuck: 0 }, columns: { ...guardCols(), review } },
    });
    const gA = guardSnap([{ issue: "30", pr: "1042" }]);
    guard.api.renderBoard(gA);
    expect(guard.api.loadBoardCiCalls()).toBe(1);
    guard.api.renderBoard(gA);
    expect(guard.api.loadBoardCiCalls()).toBe(1);
    guard.api.renderBoard(guardSnap([{ issue: "30", pr: "1042" }, { issue: "31", pr: "60" }]));
    expect(guard.api.loadBoardCiCalls()).toBe(2);
    // 同集合倒序：排序后的 key 相同，不再拉。 / The same set reversed: the sorted key matches, no refetch.
    guard.api.renderBoard(guardSnap([{ issue: "30", pr: "60" }, { issue: "31", pr: "1042" }]));
    expect(guard.api.loadBoardCiCalls()).toBe(2);
    guard.api.renderBoard(guardSnap([{ issue: "30", pr: "1042" }, { issue: "31", pr: "61" }]));
    expect(guard.api.loadBoardCiCalls()).toBe(3);
    const off = mkApi(null, "route-overview");
    off.api.renderBoard(guardSnap([{ issue: "30", pr: "1042" }]));
    expect(off.api.loadBoardCiCalls()).toBe(0);
    expect(api.boardReviewKey({ review: [{ pr: "1042" }, { pr: "60" }] })).toBe("1042,60");
    // #1349 的渲染面：双语句原因不带码 → 中文界面取前半、英文界面取后半，带码 → 映射文案；行里不再出现
    // 「 / 」（验收标准：中英文界面下都看不到「 / 」拼接的双语句）。LANG 只管原因取哪一半，「留 PR：」前缀
    // 来自测试注入的 BD（中文份），服务端整页按终端语言渲染时才是英文。 / #1349's render side: a dual-sentence
    // reason without a code takes the front half in the Chinese interface and the back half in the English one;
    // with a code the mapped text wins; the row never shows " / " again (the acceptance criterion: neither
    // interface shows the " / "-joined dual sentence). LANG only picks which reason half; the "Left PR: " prefix
    // comes from the test-injected BD (the Chinese copy) and reads English only in a full server-rendered page.
    const dual = "autoMerge 关着，留给人合并 / autoMerge off, left to a human merge";
    // li → 卡容器 div.board-card → 详情 div → 首行（留 PR 原因行）。 / li → the card container div.board-card →
    // the detail div → its first row (the left-PR reason row).
    const leftRow = (li: FakeEl): string => li.kids[0]!.kids[1]!.kids[0]!.textContent;
    const zhApi2 = mkApi(null, "route-board");
    zhApi2.api.renderBoard(guardSnap([{ issue: "30", leftPhase: "merge", leftReason: dual }, { issue: "31", leftPhase: "merge", leftReason: dual, leftCode: "autoMergeOff" }]));
    const zhRows = zhApi2.doc.getElementById("bd-list-review").kids.map((li) => leftRow(li));
    expect(zhRows[0]).toBe("留 PR：合并 · autoMerge 关着，留给人合并");
    expect(zhRows[1]).toBe("留 PR：合并 · autoMerge 关着，留给人合并");
    for (const row of zhRows) expect(row).not.toContain(" / ");
    const enApi2 = mkApi(null, "route-board", "en");
    enApi2.api.renderBoard(guardSnap([{ issue: "30", leftPhase: "merge", leftReason: dual }]));
    const enRow = leftRow(enApi2.doc.getElementById("bd-list-review").kids[0]!);
    expect(enRow).toBe("留 PR：合并 · autoMerge off, left to a human merge");
    expect(enRow).not.toContain(" / ");
    // —— #1343 验收标准 1：并发位置展开 / 收起最近日志（脱敏在 /api/log 服务端逐行做，场景 e2e 锁 *** ；
    // 这里锁画法与守卫）。每个子场景一个独立沙箱——boardSlot* 是页面模块级状态，沙箱里各有一份，fetchCalls
    // 在子场景开头清零。 / —— #1343 acceptance 1: the running slots' expand / collapse of the latest log
    // (redaction happens per line server-side in /api/log, locked to *** by the scenario e2e; this locks the
    // drawing and the guards). One sandbox per sub-scenario — the boardSlot* page-module state exists per
    // sandbox, and fetchCalls zeroes at each sub-scenario's start.
    fetchCalls.length = 0;
    const slotSnap = {
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: 4 },
      running: [
        { issue: "258", phase: "gate", slotState: "working", startedAt: null, sessionLog: "sandcastle-issue-258-implement 2.log" },
        { issue: "301", phase: "mystery", slotState: "working", startedAt: null },
        { issue: "12x", phase: "gate", slotState: "working", startedAt: null, sessionLog: "sandcastle-issue-12x.log" },
      ],
    };
    // 每个子场景同一套驱动：setLast（回包处理器靠 last 重画）、画一帧、把第一格程序设 open 并手动触发
    // toggle（浏览器里 toggle 由 details 原生发）、等微任务让回包落地。 / One driver per sub-scenario:
    // setLast (the response handler redraws off last), draw a frame, programmatically open the first cell with
    // its toggle fired by hand (a real details emits it natively), wait the microtasks out for the response.
    const driveExpand = async (view: { doc: ReturnType<typeof mkDoc>; api: BoardApi }, snap: Record<string, unknown>): Promise<FakeEl[]> => {
      view.api.setLast(snap);
      view.api.renderBoard(snap);
      const first = view.doc.getElementById("board-slots").kids[0]!;
      first.open = true;
      for (const fn of first.listeners.toggle ?? []) fn();
      await new Promise((r) => setTimeout(r, 0));
      return view.doc.getElementById("board-slots").kids;
    };
    const slotApi = mkApi(null, "route-board");
    const sdoc = slotApi.doc;
    const sapi = slotApi.api;
    // 初始画：带日志名的忙碌格是 details（summary 只有圆环与提示 span、open=false、只有 summary 一段），不带
    // 日志的忙碌格、坏议题号（isIssueNum 不过，不给展开控件）与空闲格都退回 span；收起的格绝不发请求。
    // / The initial draw: a busy cell with a log name is a details (the summary carries the ring and the hint
    // span alone, open=false, the summary its only child), while the busy one without a log, a bad issue number
    // (isIssueNum failing — no expansion control) and the idle cell all fall back to spans; a collapsed cell
    // never sends a request.
    sapi.renderBoard(slotSnap);
    let sbar = sdoc.getElementById("board-slots").kids;
    expect(sbar.map((c) => c.tag)).toEqual(["details", "span", "span", "span"]);
    expect(sbar[0]!.open).toBe(false);
    expect(sbar[0]!.kids).toHaveLength(1);
    // #1346：summary 里是圆环加提示 span（环里议题号的数字、环下阶段名、提示词单独一只 span，sync / toggle 只改
    // 它），不再有「#258 门槛 · 展开日志」的整段胶囊文字。 / #1346: the summary holds the ring plus the hint
    // span (the issue number's digits in the ring, the phase under it, the hint in a span of its own that
    // sync / toggle rewrite alone), no more whole-capsule "#258 门槛 · 展开日志" text.
    expect(sbar[0]!.kids[0]!.kids).toHaveLength(2);
    expect(sbar[0]!.kids[0]!.kids[0]!.className).toBe("board-ring");
    // details 格的取法与普通格不同：ringSvgOf 认「格 → 第一段环 → 环里第一层圆盘」的两跳，details 里 summary
    // 夹在中间，所以要传 summary；阶段名在环自己身上（summary 的第二段是提示词 span）。 / A details cell is
    // reached differently from a plain one: ringSvgOf reads the two hops "cell → ring as first child → the disc
    // as the ring's first", and with a summary sandwiched into a details one passes the summary; the phase sits
    // on the ring itself (the summary's second child is the hint span).
    expect(ringTextOf(sbar[0]!.kids[0]!)).toBe("258");
    expect(sbar[0]!.kids[0]!.kids[0]!.kids[1]!.textContent).toBe("门槛");
    expect(sbar[0]!.kids[0]!.kids[1]!.textContent).toBe("展开日志");
    // #1374：议题号不是纯数字时环里不写字，环下写「#原文 · 阶段名」。 / #1374: a non-numeric issue number
    // leaves the ring blank and puts "#raw · phase" under it.
    expect(ringTextOf(sbar[2]!)).toBe("");
    expect(ringPhaseOf(sbar[2]!)).toBe("#12x · 门槛");
    expect(fetchCalls).toHaveLength(0);
    // 展开：summary 换「收起」、补 pre（缓存还空、留白等回包）、立即拉一份，日志名过 encodeURIComponent。
    // / Expanding: the summary swaps to the collapse hint, the pre appends (the cache still empty, blank until
    // the response), one fetch goes out at once, the log name through encodeURIComponent.
    sapi.setLast(slotSnap);
    let resolve1: ((v: unknown) => void) | null = null;
    fetchImpl = () => new Promise((res) => { resolve1 = res; });
    const t0 = Date.now();
    sbar[0]!.open = true;
    for (const fn of sbar[0]!.listeners.toggle ?? []) fn();
    expect(fetchCalls).toEqual(["/api/log/258?file=" + encodeURIComponent("sandcastle-issue-258-implement 2.log")]);
    expect(sbar[0]!.kids[0]!.kids[1]!.textContent).toBe("收起");
    // 环没有消失：展开态 summary 里圆环还在。 / The ring never vanished: the expanded summary still carries it.
    expect(sbar[0]!.kids[0]!.kids[0]!.className).toBe("board-ring");
    expect(ringTextOf(sbar[0]!.kids[0]!)).toBe("258");
    expect(sbar[0]!.kids).toHaveLength(2);
    // 节流窗内重画：open 与 pre 恢复（展开态不闪）、不再发请求；拨快 6 秒、回包还在途时重画也不发（busy）。
    // / A redraw within the throttle window: open and the pre restored (the expansion never flashes), no new
    // request; the clock 6 seconds on with the response still in flight — a redraw sends nothing either (busy).
    sapi.renderBoard(slotSnap);
    sbar = sdoc.getElementById("board-slots").kids;
    expect(fetchCalls).toHaveLength(1);
    expect(sbar[0]!.open).toBe(true);
    expect(sbar[0]!.kids).toHaveLength(2);
    vi.setSystemTime(t0 + 6000);
    sapi.renderBoard(slotSnap);
    expect(fetchCalls).toHaveLength(1);
    // 回包 7 行混一行非字符串（桩给 Response 形状，页面先看 ok 再 json()）：只留字符串取最后 5 行进缓存并
    // 自动重画，pre 读最后 5 行；回包清了 busy，时钟已过节流窗、回包自己的重画就补拉第二份（fetch2 也用可解
    // 的桩），在途时再重画不发。pre 的行间是真换行（沙箱编译的整页输出里 join("\n") 已是真换行转义）。
    // / The response's 7 lines with one non-string mixed in (the stub answers a Response shape — the page checks
    // ok then json()): strings kept, the last 5 cached with an automatic redraw — the pre reads the last 5; the
    // response cleared busy, and with the clock past the throttle window the response's own redraw refills a
    // second fetch (fetch2 rides a resolvable stub too), a redraw while in flight sends nothing. The pre's line
    // separator is a real newline (in the compiled whole-page output the sandbox runs, join("\n") already is a
    // real newline escape).
    let resolve2: ((v: unknown) => void) | null = null;
    fetchImpl = () => new Promise((res) => { resolve2 = res; });
    resolve1!({ ok: true, json: () => Promise.resolve({ lines: ["l1", "l2", "l3", "l4", "l5", "l6", 7] }) });
    await new Promise((r) => setTimeout(r, 0));
    sbar = sdoc.getElementById("board-slots").kids;
    expect(sbar[0]!.open).toBe(true);
    expect(sbar[0]!.kids[1]!.textContent).toBe("l2\nl3\nl4\nl5\nl6");
    expect(fetchCalls).toHaveLength(2);
    sapi.renderBoard(slotSnap);
    expect(fetchCalls).toHaveLength(2);
    // 收起：pre 立刻摘掉、summary 换回「展开日志」、序号 +1；收起的格不发请求（slotLogFetch 入口挡住）。
    // / Collapsing: the pre unmounted at once, the summary back to the expand hint, the sequence bumped; a
    // collapsed cell sends no request (stopped at slotLogFetch's entrance).
    sbar = sdoc.getElementById("board-slots").kids;
    sbar[0]!.open = false;
    for (const fn of sbar[0]!.listeners.toggle ?? []) fn();
    expect(sbar[0]!.kids).toHaveLength(1);
    expect(sbar[0]!.kids[0]!.kids[1]!.textContent).toBe("展开日志");
    expect(fetchCalls).toHaveLength(2);
    // 迟到的回包按序号丢弃：不重画（收起态保持）、缓存没被 b 组行覆盖——再展开时 pre 照旧缓存（a 组最后 5
    // 行）画，5 秒节流窗内再展开也不补拉。 / The late response drops on the sequence: no redraw (the collapsed
    // state stays), the cache not overwritten by the b group — expanding again draws the pre from the old cache
    // (the a group's last 5), and re-expanding within the 5-second window refills nothing.
    resolve2!({ ok: true, json: () => Promise.resolve({ lines: ["b1", "b2", "b3", "b4", "b5", "b6", "b7"] }) });
    await new Promise((r) => setTimeout(r, 0));
    sbar = sdoc.getElementById("board-slots").kids;
    expect(sbar[0]!.kids).toHaveLength(1);
    sbar[0]!.open = true;
    for (const fn of sbar[0]!.listeners.toggle ?? []) fn();
    expect(sbar[0]!.kids).toHaveLength(2);
    expect(sbar[0]!.kids[1]!.textContent).toBe("l2\nl3\nl4\nl5\nl6");
    expect(fetchCalls).toHaveLength(2);
    // —— 404（日志名脱敏后对不上、被清理）：pre 亮「日志读取失败」，绝不冒充空日志（fail-closed）。
    // / —— a 404 (the name redacted into a mismatch, pruned): the pre lights the failure copy, never posing as
    // an empty log (fail-closed).
    fetchCalls.length = 0;
    fetchImpl = () => Promise.resolve({ ok: false });
    const failBar = await driveExpand(mkApi(null, "route-board"), slotSnap);
    expect(fetchCalls).toEqual(["/api/log/258?file=" + encodeURIComponent("sandcastle-issue-258-implement 2.log")]);
    expect(failBar[0]!.open).toBe(true);
    expect(failBar[0]!.kids[1]!.textContent).toBe("日志读取失败");
    // —— lines 是空数组：亮「日志还没有输出」空态。 / —— an empty lines array lights the empty state.
    fetchCalls.length = 0;
    fetchImpl = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ lines: [] }) });
    const emptyBar = await driveExpand(mkApi(null, "route-board"), slotSnap);
    expect(emptyBar[0]!.kids[1]!.textContent).toBe("日志还没有输出");
    // —— 不在看板页：展开的格连请求都不发（slotLogFetch 的第二道守卫；本地展开仍可用，pre 留白等回包）。
    // / —— off the board page: an expanded cell sends no request at all (slotLogFetch's second guard; the
    // local expansion still works, the pre blank until a response).
    fetchCalls.length = 0;
    const offSlot = mkApi(null, "route-overview");
    offSlot.api.renderBoard(slotSnap);
    const obar = offSlot.doc.getElementById("board-slots").kids[0]!;
    obar.open = true;
    for (const fn of obar.listeners.toggle ?? []) fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchCalls).toHaveLength(0);
    expect(obar.kids).toHaveLength(2);
    // #1344 验收标准 1：boardType 把标签名映射成 bug|feature|design|perf|other——enhancement 与 feature 都算
    // feature、performance 算 perf；不区分大小写、取第一个命中的、非字符串与缺列都不算命中。boardTypeName
    // 回第一个命中已知类型名的原始标签（保留原样大小写），没命中回空串。 / Acceptance 1 on #1344: boardType
    // maps label names to bug|feature|design|perf|other — enhancement and feature both count as feature,
    // performance as perf; case-insensitive, first hit wins, non-strings and missing lists never hit.
    // boardTypeName reads back the first original label hitting a known type (original casing kept), the empty
    // string on no hit.
    const boardType = new Function("return " + grab("boardType"))() as (labels: unknown) => string;
    expect(boardType(["bug", "merge"])).toBe("bug");
    expect(boardType(["merge", "enhancement"])).toBe("feature");
    expect(boardType(["Feature"])).toBe("feature");
    expect(boardType(["console", "design"])).toBe("design");
    expect(boardType(["Performance"])).toBe("perf");
    expect(boardType(["界面"])).toBe("other");
    expect(boardType([])).toBe("other");
    expect(boardType(undefined)).toBe("other");
    expect(boardType([42])).toBe("other");
    const boardTypeName = new Function("return " + grab("boardTypeName"))() as (labels: unknown) => string;
    expect(boardTypeName(["merge", "BUG"])).toBe("BUG");
    expect(boardTypeName(["界面"])).toBe("");
    expect(boardTypeName(undefined)).toBe("");
    // #1344 验收标准 2：四种状态行按列分别画出，一张快照看全——在做卡（verify = 第 3/6 步 → 宽度 50%）画
    // 阶段名加进度条；待审卡按 CI 档位画「◌ 进行中」加 +12 绿 / −3 红两个 span；已合并卡画对勾加合并时间；
    // 卡住卡根带 board-card-stuck、状态行写原因摘要、bug 标签画红点；待开工卡没有状态行（kids 只有 头部+标题
    // 两段）。 / Acceptance 2 on #1344: the four status rows draw per column, one snapshot covering all — the
    // running card (verify = step 3/6 → width 50%) draws the phase name plus a progress bar; the review card
    // draws "◌ running" by CI tier plus a green +12 / red −3 span pair; the merged card draws the check plus the
    // merge time; the stuck card's root carries board-card-stuck with the reason summary in its status row and a
    // red dot off the bug label; the to-do card draws no status row (kids stay the head + title pair).
    const vis = mkApi({ kind: "github", prs: [{ number: 1042, branch: "sandcastle/issue-30", queued: 0, running: 1, failed: 0, passed: 0, additions: 12, deletions: 3 }] }, "route-board");
    vis.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 1, running: 1, review: 1, stuck: 1 },
        columns: {
          todo: [{ issue: "40", title: "排队卡", labels: [] }],
          running: [{ issue: "77", title: "验证卡", labels: [], phase: "verify", startedAt: null, slotState: "ci-waiting" }],
          stuck: [{ issue: "953", title: "要人拍板", labels: ["bug"], stuck: { mode: "decide", stage: "implement", question: "要不要升级依赖" } }],
          review: [{ issue: "30", title: "等审卡", labels: [], pr: "1042" }],
          merged: [{ issue: "50", title: "合并卡", labels: ["performance"], pr: "60", mergedAt: "2026-12-30T06:30:00.000Z" }],
        },
      },
    });
    const vcard = (k: string): FakeEl => vis.doc.getElementById("bd-list-" + k).kids[0]!.kids[0]!.kids[0]!;
    expect(vcard("running").kids[3]?.kids[0]?.textContent).toBe("验证");
    expect(vcard("running").kids[3]?.kids[1]?.kids[0]?.style.width).toBe("50%");
    expect(vcard("review").kids[3]?.kids.map((k) => k.textContent)).toEqual(["◌ 进行中", "+12", "−3"]);
    expect(vcard("review").kids[3]?.kids[0]?.className).toBe("board-st-ci board-st-ci-run");
    expect(vcard("review").kids[3]?.kids[1]?.className).toBe("board-add");
    expect(vcard("review").kids[3]?.kids[2]?.className).toBe("board-del");
    expect(vcard("merged").kids[3]?.kids.map((k) => k.textContent)).toEqual(["✓ 12/30 08:00"]);
    // #1344：performance 标签画黄点、类型名写原名「performance」；#1370 起它是唯一的标签，进了右上角就不再进
    // 标签条（左段只剩议题号）。 / #1344: a performance label draws the yellow dot with the type name
    // "performance"; from #1370, being the only label, it sits top-right and skips the tag strip (the left
    // part keeps the issue number alone).
    expect(vcard("merged").kids[0]?.kids[0]?.kids.map((k) => k.textContent)).toEqual(["#50"]);
    expect(vcard("merged").kids[0]?.kids).toHaveLength(2);
    expect(vcard("merged").kids[0]?.kids[1]?.className).toBe("board-type");
    expect(vcard("merged").kids[0]?.kids[1]?.kids[0]?.className).toBe("board-type-dot board-type-perf");
    expect(vcard("merged").kids[0]?.kids[1]?.kids[1]?.textContent).toBe("performance");
    expect(vis.doc.getElementById("bd-list-stuck").kids[0]!.kids[0]!.className).toBe("board-card board-card-stuck");
    // 卡住卡没有 meta 段（没 phase、没 pr），整卡链接里状态行排在 kids[2]。 / A stuck card has no meta segment
    // (no phase, no PR), so its status row rides kids[2] of the whole-card link.
    expect(vcard("stuck").kids).toHaveLength(3);
    expect(vcard("stuck").kids[2]?.kids.map((k) => k.textContent)).toEqual(["等人拍板"]);
    expect(vcard("stuck").kids[2]?.kids[0]?.className).toBe("board-st-stuck");
    // 卡头最后一个子元素是类型容器（靠右上角）：红点 + 「bug」。 / The head's last child is the type
    // container (pinned top-right): the red dot plus "bug".
    const stHead = vcard("stuck").kids[0]!;
    const stType = stHead.kids[stHead.kids.length - 1]!;
    expect(stType.className).toBe("board-type");
    expect(stType.kids[0]?.className).toBe("board-type-dot board-type-bug");
    expect(stType.kids[1]?.className).toBe("board-type-name");
    expect(stType.kids[1]?.textContent).toBe("bug");
    expect(vcard("todo").kids).toHaveLength(2);
    // #1344：认不出的阶段不画进度条（状态行只有阶段名「其他阶段」）。 / #1344: an unknown phase draws no
    // progress bar (the status row carries the "other phase" name alone).
    vis.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 1, review: 0, stuck: 0 },
        columns: { todo: [], running: [{ issue: "301", title: "怪阶段卡", labels: [], phase: "mystery", startedAt: null, slotState: "working" }], stuck: [], review: [], merged: [] },
      },
    });
    expect(vcard("running").kids[3]?.kids.map((k) => k.textContent)).toEqual(["其他阶段"]);
    expect(vcard("running").kids[3]?.kids[1]).toBeUndefined();
    // #1344：CI none 档整段省略（有行数时状态行只剩增删两个 span，没有行数时整行不画）。 / #1344: the CI none
    // tier omits the whole mark segment (with counts the status row keeps just the add / del span pair, without
    // them the row never draws).
    const none = mkApi({ kind: "github", prs: [{ number: 1042, branch: "sandcastle/issue-30", queued: 0, running: 0, failed: 0, passed: 0 }] }, "route-board");
    none.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 1, stuck: 0 },
        columns: { todo: [], running: [], stuck: [], review: [{ issue: "30", title: "等审卡", labels: [], pr: "1042", prHref: "https://github.com/o/r/pull/1042" }], merged: [] },
      },
    });
    const ncard = none.doc.getElementById("bd-list-review").kids[0]!.kids[0]!.kids[0]!;
    // 有 pr 就有 meta 段，基线是 头部+标题+meta 三段；none 档没画标记、也没行数 → 状态行整行不画（kids[3] 不存在）。
    // / A pr draws the meta segment, so the baseline is head + title + meta; the none tier draws no mark and has
    // no counts → the status row never draws (no kids[3]).
    expect(ncard.kids).toHaveLength(3);
    expect(ncard.kids[3]).toBeUndefined();
    const noneAdd = mkApi({ kind: "github", prs: [{ number: 1042, branch: "sandcastle/issue-30", queued: 0, running: 0, failed: 0, passed: 0, additions: 5, deletions: 1 }] }, "route-board");
    noneAdd.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 1, stuck: 0 },
        columns: { todo: [], running: [], stuck: [], review: [{ issue: "30", title: "等审卡", labels: [], pr: "1042" }], merged: [] },
      },
    });
    const acard = noneAdd.doc.getElementById("bd-list-review").kids[0]!.kids[0]!.kids[0]!;
    expect(acard.kids[3]?.kids.map((k) => k.textContent)).toEqual(["+5", "−1"]);
    // #1344 验收标准 3：问题原文多行——含 <b>、# 标题、- 列表的原文按原样进 .board-q 的 textContent（不解析
    // HTML、不解析 markdown，span 里没有任何子元素）；码点超 120 时全文进悬停 title。 / Acceptance 3 on #1344:
    // a multi-line question — text carrying <b>, a "# heading" and a "- list" lands verbatim in the .board-q
    // textContent (no HTML or markdown parsing, the span holding no child elements); past 120 code points the
    // full text rides the hover title.
    const richQ = "<b>加粗</b>\n# 标题\n- 列表" + "字".repeat(110);
    vis.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 0, stuck: 1 },
        columns: { todo: [], running: [], stuck: [{ issue: "953", title: "要人拍板", labels: [], stuck: { mode: "decide", stage: "implement", question: richQ } }], review: [], merged: [] },
      },
    });
    const richLine = vis.doc.getElementById("bd-list-stuck").kids[0]!.kids[0]!.kids[1]!.kids[1]!;
    expect(richLine.textContent).toBe("问题：");
    const richQ2 = richLine.kids[0]!;
    expect(richQ2.className).toBe("board-q");
    expect(richQ2.textContent).toContain("<b>加粗</b>");
    expect(richQ2.textContent).toContain("# 标题");
    expect(richQ2.textContent).toContain("- 列表");
    expect(richQ2.textContent).toBe(richQ);
    expect(richQ2.title).toBe(richQ);
    expect(richQ2.kids).toHaveLength(0);
    // #1344 浏览器验收打回：61 码点的多行原文（demo #953 的形状）四行收起后后两行看不到，悬停 title 照样带全文。
    // / #1344 browser verify bounce: a 61-code-point multi-line question (demo #953's shape) loses its last
    // lines to the four-line clamp, so the hover title still carries the full text.
    const shortQ = "要人拍板：接入方式选哪个。\n\n## 选项\n- A：webhook 直连\n- B：轮询";
    vis.api.renderBoard({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: null },
      running: [],
      board: {
        counts: { mergedToday: 0, running: 0, review: 0, stuck: 1 },
        columns: { todo: [], running: [], stuck: [{ issue: "953", title: "要人拍板", labels: [], stuck: { mode: "decide", stage: "implement", question: shortQ } }], review: [], merged: [] },
      },
    });
    const shortQ2 = vis.doc.getElementById("bd-list-stuck").kids[0]!.kids[0]!.kids[1]!.kids[1]!.kids[0]!;
    expect(shortQ2.textContent).toBe(shortQ);
    expect(shortQ2.title).toBe(shortQ);
    expect(shortQ2.kids).toHaveLength(0);
  });

  // #1376 验收打回、#1377 补跨语言：卡住卡摘录开头与红字行重复的归类前缀剥掉（stuckExcerpt）。照上面 #1349 的写法用
  // new Function 从页面切片抠出来直接调用，把不可信输入的各类恶意形状过一遍：比对永远只有「正文开头整串等于归类、
  // 紧跟一个冒号」一种，不做任何规范化，剥完的正文原样交回（调用处只写 textContent 与 title）。归类不是字符串时
  // boardDetail 的调用处按空串处理（走共享的整卡沙箱）。
  // #1376 verify bounce, #1377 adds the cross-language case: a stuck card's excerpt drops the category prefix the
  // red row already wrote (stuckExcerpt). Following #1349's approach above, the function is sliced out of the page
  // with new Function and called directly, running the hostile shapes of untrusted input through it: the only
  // comparison ever made is "the body opens with the whole category, then one colon", nothing is normalized, and
  // the remainder comes back verbatim (the call site writes textContent and title alone). A non-string category is
  // treated as empty at boardDetail's call site (through the shared whole-card sandbox).
  it("看板卡住摘录剥前缀（#1376 #1377）：stuckExcerpt 直调——多行与 TAB / LF / CR、反斜杠、近形字符、首尾空白、双向控制符、空串、超长都只做整串前缀比对、剥完的正文原样；归类不是字符串时调用处按空串处理", () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const stuckExcerpt = new Function("BD", "return " + grab("stuckExcerpt"))(BOARD_BD) as (body: string, cat: string) => string;
    const cases: [string, string, string][] = [
      // 英文界面 + 中文前缀：多行正文里的换行、TAB、CR、行尾的全角空格原样保留，只剥「归类 + 冒号 + 紧跟的空白」。
      // / An English page with a Chinese prefix: the newlines, TAB, CR and the trailing ideographic space of the
      // multi-line body all stay; only "category + colon + the whitespace right after it" goes.
      ["沙箱出错：第一行\n\t第二行\r\n第三行\u3000", "sandbox error", "第一行\n\t第二行\r\n第三行\u3000"],
      // 反方向（中文界面 + 英文前缀）。 / The other direction (a zh page with an English prefix).
      ["sandbox error: line1\n\tline2\r\nline3", "沙箱出错", "line1\n\tline2\r\nline3"],
      // 反斜杠（Windows 路径、转义序列的写法）不当任何特殊记号。 / Backslashes (a Windows path, escape-sequence
      // spellings) are no special mark.
      ["沙箱出错：C:\\op\\work\\x.ts 改不了（\\n 原样）", "sandbox error", "C:\\op\\work\\x.ts 改不了（\\n 原样）"],
      // 近形字符：西里尔字母 а、繁体「錯」都不是归类——整串比对不上，不剥。 / Lookalikes: a Cyrillic а, the
      // traditional 錯 — not the label, the whole-string compare misses, nothing is stripped.
      ["sаndbox error: boom", "sandbox error", "sаndbox error: boom"],
      ["沙箱出錯：boom", "sandbox error", "沙箱出錯：boom"],
      // 归类与冒号之间、正文开头有空白：对不上（不跳空白、不 trim）。 / Whitespace between the label and the
      // colon, or at the body's opening: no match (no whitespace skipping, no trim).
      ["沙箱出错\t：boom", "sandbox error", "沙箱出错\t：boom"],
      [" 沙箱出错：boom", "sandbox error", " 沙箱出错：boom"],
      // 冒号后面的双向控制符原样进正文（页面不替它做展示上的处理，与 #1344 的口径一致）。 / A bidi control
      // character after the colon rides into the body as is (the page does no display-side handling for it, the
      // same stance as #1344).
      ["沙箱出错：\u202Eboom", "sandbox error", "\u202Eboom"],
      // 归类认不出（空串）：摘录自己以「别的归类 + 冒号」或只剩冒号开头也不剥（没有可对的红字行）。 / With no
      // recognized category (empty): an excerpt opening with "another label + colon", or with a lone colon, is
      // not stripped either (there is no red row to match against).
      ["沙箱出错：boom", "", "沙箱出错：boom"],
      ["：只剩冒号", "", "：只剩冒号"],
      // 空串、只剩前缀、冒号后只有空白：原样（不产生空的摘录正文）。 / An empty body, a prefix alone, only
      // whitespace after the colon: as is (never an empty excerpt body).
      ["", "sandbox error", ""],
      ["沙箱出错：", "sandbox error", "沙箱出错："],
      ["沙箱出错： \u3000 ", "sandbox error", "沙箱出错： \u3000 "],
      // 超长：两万码点的正文只少一个前缀；归类超长、或带控制字符时不在两列里，只当同语言候选整串比一次（红字行
      // 写的也是这个原串，剥掉它与红字行重复的开头）。 / Overlong: a 20,000-code-point body loses just the
      // prefix; an overlong category, or one carrying control characters, sits in neither column and only gets the
      // same-language whole-string try (the red row writes that same raw string, so its opening goes as a repeat).
      ["沙箱出错：" + "错".repeat(20000), "sandbox error", "错".repeat(20000)],
      ["x", "a".repeat(5000), "x"],
      ["沙箱出错\n：boom", "沙箱出错\n", "boom"],
      ["沙箱出错\n：boom", "sandbox error", "沙箱出错\n：boom"],
    ];
    for (const [body, cat, want] of cases) {
      expect(stuckExcerpt(body, cat), JSON.stringify([body.slice(0, 40), cat.slice(0, 40)])).toBe(want);
    }
    // 归类不是字符串（坏快照）：boardDetail 的调用处按空串处理——不剥、不抛，摘录原样，红字行走兜底文案。
    // / A non-string category (a bad snapshot): boardDetail's call site treats it as empty — no strip, no throw,
    // the excerpt verbatim, the red row on the fallback copy.
    const guard = boardSandbox(boardWorld(), "route-board", false);
    for (const bad of [7, null, { en: "sandbox error" }, ["sandbox error"]]) {
      guard.draw({ todo: [], running: [], review: [], merged: [], stuck: [{ issue: "1103", title: "", labels: [], stuck: { mode: "error", category: bad, stage: "prep", excerpt: "沙箱出错：WorktreeError: boom" } }] });
      const gBox = guard.doc.getElementById("bd-list-stuck").kids[0]!.kids[0]!;
      const gQ = gBox.kids[1]!.kids[1]!.kids[0];
      expect(gQ?.textContent, JSON.stringify(bad)).toBe("沙箱出错：WorktreeError: boom");
      expect(gQ?.title, JSON.stringify(bad)).toBe("沙箱出错：WorktreeError: boom");
      expect(gBox.kids[0]!.kids[2]?.kids[0]?.textContent, JSON.stringify(bad)).toBe("出错停下");
    }
  });

  // —— 看板动效（#1345）：卡片按议题号增量更新（li[data-issue] 跨帧复用同一节点、内容照新数据重画）、换列
  // FLIP（transform 先放回旧位置，rAF 后挂过渡再清空，transitionend / 450ms 兜底收尾）、新卡 board-enter
  // 淡入、离板卡 board-leave 绝对定位淡出后移除（列高不跳）、动画中途来新帧先全部跳终态不叠加、
  // reduced-motion 与别的路由一律瞬时（不设任何内联样式、不挂任何 class）。仓库没有真浏览器测试框架，照
  // #1316 上 decided 评论的口径：进程内假 DOM 对同一 document 先后调两次 renderBoard 锁住。
  // —— The board motion (#1345): cards update incrementally keyed by issue number (the same li[data-issue]
  // reused across frames, content redrawn from the new data), the column-change FLIP (transform puts the card
  // back at its old spot first, the transition rides only after a rAF and then the transform clears, finished
  // by transitionend / the 450ms fallback), new cards fade in via board-enter, leaving cards fade out
  // absolutely positioned via board-leave and then drop (column heights never jump), a frame arriving
  // mid-animation settles every in-flight card first so nothing stacks, and reduced-motion or another route
  // stays instant (no inline styles, no classes). The repo has no real-browser test framework, so per the
  // decided comment on #1316 an in-process fake DOM calls renderBoard twice on the same document to lock it.
  it("看板动效（#1345）：li[data-issue] 跨帧复用、换列 FLIP 与进出场淡入淡出、中途打断跳终态、reduced-motion 与别的路由不设内联样式不挂 class；最后一张卡离场时列保高、空态等节点移除后才出现（#1372）；淡出中途来软帧（CI 回包 / 日志展开）不截断淡出，待审列多张卡同帧离场也看得见淡出（#1372 验收打回）", async () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const bdKeys = page.slice(page.indexOf("var BD_COL_KEYS"), page.indexOf("];", page.indexOf("var BD_COL_KEYS")) + 2);
    // 动效的状态与工具函数整块切片（var boardPool … 到 renderBoard 之前），沙箱自带模块级状态，不用再补
    // 声明。 / The motion state and helpers sliced as one block (var boardPool … up to just before
    // renderBoard) — the sandbox carries the module state itself, no extra declarations needed.
    const block = page.slice(page.indexOf("var boardPool"), page.indexOf("function renderBoard("));
    const mkDoc = (els: Map<string, MotionEl>) => ({
      getElementById: (id: string): MotionEl => {
        let e = els.get(id);
        if (!e) {
          e = new MotionEl();
          e.id = id;
          els.set(id, e);
        }
        return e;
      },
      createElement: (tag: string): MotionEl => {
        const e = new MotionEl();
        e.tag = tag;
        return e;
      },
      // #1346 的并发位置改成 SVG 进度环，renderBoard 会经 createElementNS 造 svg / circle / text。
      // / #1346 turns each concurrency slot into an SVG progress ring, so renderBoard builds svg / circle /
      // text through createElementNS.
      createElementNS: (_ns: string, tag: string): MotionEl => {
        const e = new MotionEl();
        e.tag = tag;
        return e;
      },
    });
    // #1345 验收补修的探针：detachLog 记被摘下的 li 议题号；layoutProbe 在每次量 rect（浏览器里会强制排版）
    // 时回调，用来断言排版那一刻列没有被清空成半截。 / Probes for the #1345 acceptance fix: detachLog records
    // the issue numbers of detached li; layoutProbe fires on every rect read (a forced layout in a browser),
    // so the test can assert no column sits half-emptied at that moment.
    let detachLog: string[] = [];
    let layoutProbe: (() => void) | null = null;
    let scrollShift = 0;
    let pageClamp: MotionEl | null = null;
    class MotionEl {
      kids: MotionEl[] = [];
      id = "";
      tag = "";
      #text = "";
      className = "";
      hidden = false;
      href = "";
      title = "";
      target = "";
      rel = "";
      open = false;
      tabIndex = 0;
      // 事件回调带可选事件参（#1347 的状态动效按 animationName 过滤 board-glow，抖动先结束不得提前摘 class）。
      // / Event callbacks take an optional event argument (#1347's state motion filters board-glow by
      // animationName — the shake ending first must not strip the class early).
      listeners: Record<string, ((ev?: { animationName?: string }) => void)[]> = {};
      attrs: Record<string, string> = {};
      style: Record<string, string> = {};
      parentNode: MotionEl | null = null;
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        for (const k of this.kids) {
          if (k.attrs["data-issue"]) detachLog.push(k.attrs["data-issue"]);
          k.parentNode = null;
        }
        this.kids = [];
        this.#text = v;
      }
      // appendChild 即移动：先从旧父节点摘掉再挂进来（真 DOM 的语义，FLIP 的跨列移动靠它）。
      // / appendChild moves: the node detaches from its old parent first, then mounts here (the real DOM's
      // semantics — the FLIP cross-column move rides on it).
      appendChild(c: MotionEl): MotionEl {
        if (c.parentNode !== null) {
          if (c.attrs["data-issue"]) detachLog.push(c.attrs["data-issue"]);
          const i = c.parentNode.kids.indexOf(c);
          if (i >= 0) c.parentNode.kids.splice(i, 1);
        }
        this.kids.push(c);
        c.parentNode = this;
        return c;
      }
      removeChild(c: MotionEl): MotionEl {
        const i = this.kids.indexOf(c);
        if (i >= 0) this.kids.splice(i, 1);
        if (c.attrs["data-issue"]) detachLog.push(c.attrs["data-issue"]);
        c.parentNode = null;
        return c;
      }
      // #1345 验收补修：children 与 insertBefore（也是移动语义），renderBoard 就地对齐列内顺序靠它；每次把
      // 已挂着的 li 摘下都记进 detachLog（对应浏览器里 MutationObserver 看到的 removed）。 / #1345 acceptance
      // fix: children and insertBefore (move semantics too) — renderBoard reconciles the in-column order in
      // place with them; every detach of a mounted li lands in detachLog (what a browser MutationObserver
      // would see as removed).
      get children(): MotionEl[] {
        return this.kids;
      }
      insertBefore(c: MotionEl, ref: MotionEl | null): MotionEl {
        if (c.parentNode !== null) {
          if (c.attrs["data-issue"]) detachLog.push(c.attrs["data-issue"]);
          const i = c.parentNode.kids.indexOf(c);
          if (i >= 0) c.parentNode.kids.splice(i, 1);
        }
        const at = ref === null ? -1 : this.kids.indexOf(ref);
        if (at < 0) this.kids.push(c);
        else this.kids.splice(at, 0, c);
        c.parentNode = this;
        return c;
      }
      addEventListener(type: string, fn: (ev?: { animationName?: string }) => void): void {
        (this.listeners[type] ??= []).push(fn);
      }
      setAttribute(n: string, v: string): void {
        this.attrs[n] = v;
      }
      getAttribute(n: string): string | null {
        return n in this.attrs ? this.attrs[n] : null;
      }
      classList = {
        contains: (c: string): boolean => this.className.split(" ").includes(c),
        add: (c: string): void => {
          if (!this.classList.contains(c)) this.className = (this.className + " " + c).trim();
        },
        remove: (c: string): void => {
          this.className = this.className.split(" ").filter((x) => x !== c).join(" ");
        },
      };
      // getBoundingClientRect 按列序号与列内下标出确定性的假坐标：ul 的 id（bd-list-<键>）给列号，li 看
      // parentNode 的列与自己在 kids 里的下标——FLIP 的 dx / dy 因此可精确断言。 / getBoundingClientRect
      // gives deterministic fake coordinates from the column index and the in-column position: the ul's id
      // (bd-list-<key>) gives the column, a li reads its parentNode's column plus its own kids index — so
      // FLIP's dx / dy can be asserted exactly.
      getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
        if (layoutProbe !== null) layoutProbe();
        const COLS = ["todo", "running", "stuck", "review", "merged"];
        const colOf = (e: MotionEl | null): number => (e !== null && e.id.indexOf("bd-list-") === 0 ? COLS.indexOf(e.id.slice(8)) : -1);
        const cu = colOf(this);
        // 列 ul 的高度 = 在流的卡数 × 50（#1372：renderBoard 改动 DOM 前量它，离场淡出期间写进 min-height）。
        // / A column ul's height = in-flow cards × 50 (#1372: renderBoard measures it before touching the DOM and
        // writes it into min-height for the leave fade).
        // #1372 验收补修：pageClamp 开着时模拟「页面滚到底、看板变矮、浏览器把 scrollY 夹小」——任何一次量
        // rect 时已合并列流里没卡、也没挂 min-height，页面就算变矮了，此后所有视口坐标整体下移 87px（scrollY
        // 夹小 87）。scrollShift 也可由用例直接改（别的列变矮引起的夹滚动）。 / #1372 acceptance fix: with
        // pageClamp on, model "page scrolled to the bottom, the board shrinks, the browser clamps scrollY" — if
        // at any rect read the merged column has no in-flow card and no min-height, the page got shorter and every
        // viewport coordinate from then on shifts down by 87px (scrollY clamped by 87). scrollShift may also be set
        // directly by a case (a clamp caused by another column shrinking).
        if (pageClamp !== null && scrollShift === 0 && !pageClamp.style.minHeight && pageClamp.kids.length === 0) scrollShift = 87;
        if (cu >= 0) return { left: 1000 + cu * 500, top: 10000 + scrollShift, width: 200, height: this.kids.length * 50 };
        const p = this.parentNode;
        if (p === null) return { left: 0, top: 0, width: 120, height: 40 };
        const cp = colOf(p);
        if (cp < 0) return { left: 0, top: 0, width: 120, height: 40 };
        return { left: 1000 + cp * 500, top: 10010 + 50 * p.kids.indexOf(this) + scrollShift, width: 120, height: 40 };
      }
      querySelectorAll(sel: string): MotionEl[] {
        const out: MotionEl[] = [];
        const walk = (e: MotionEl): void => {
          for (const k of e.kids) {
            if (k.tag === sel) out.push(k);
            walk(k);
          }
        };
        walk(this);
        return out;
      }
    }
    // 手动 rAF 队列与计时器：renderBoard 之后按需冲刷，证明「过渡只在下一帧挂上」与 450ms 兜底收尾。
    // #1347：一轮只跑当前队列的快照并推进伪时间戳——滚动计数的步进回调会重排自己，整队排空会让假 rAF
    // 死循环；过渡类回调不重排、也不读时间戳，行为不变。 / A manual rAF queue and clock: flushed on demand
    // after renderBoard, proving the transition only rides on the next frame and the 450ms fallback finish.
    // #1347: one round runs a snapshot of the current queue and advances a fake timestamp — the rolling
    // counter's step re-queues itself, so draining to empty would loop the fake rAF forever; transition-style
    // callbacks neither re-queue nor read the timestamp, so their behavior is unchanged.
    let rafQ: ((ts?: number) => void)[] = [];
    let rafTs = 1000;
    let rafId = 0;
    const flushRaf = (): void => {
      const q = rafQ.splice(0, rafQ.length);
      for (let i = 0; i < q.length; i++) q[i](rafTs);
      rafTs += 100;
    };
    let clock: (() => void)[] = [];
    const setTimeoutFake = (fn: () => void): number => {
      clock.push(fn);
      return clock.length;
    };
    const clearTimeoutFake = (id: number): void => {
      clock = clock.filter((_, i) => i !== id - 1);
    };
    // 计时器先全部出队再执行：fin 内部的 clearTimeout 按序号过滤的是「当前」数组，边执行边清会把还没跑的
    // 兜底 fin 误删（#1343 的同类坑：序号是入队时的位置，出队后错位）。 / The timers all dequeue first, then
    // run: a fin's inner clearTimeout filters the CURRENT array by id, so draining while running would drop a
    // fallback fin that hasn't fired yet (the same trap as #1343 — ids are enqueue-time positions and shift
    // once dequeueing starts).
    const runClock = (): void => {
      const fns = clock;
      clock = [];
      for (let i = 0; i < fns.length; i++) fns[i]();
    };
    const BD = {
      cols: { todo: "待开工", running: "在做", stuck: "卡住", review: "待审", merged: "已合并" },
      empty: { todo: "队列里没有等待开工的议题", running: "现在没有进行中的交付", stuck: "没有卡住等你处理的议题", review: "没有等你评审的 PR", merged: "最近 24 小时没有合并" },
      c: { merged: "今日合并", running: "在做", review: "待审", stuck: "卡住" },
      idle: "空闲",
      progress: "第 {n}/6 步",
      steps: ["准备", "实现", "验证", "评审", "门槛", "落地"],
      other: "其他阶段",
      pr: "PR #{n}",
      why: "卡在 {s}",
      question: "问题：",
      excerpt: "摘录：",
      // #1377：卡住归类的中英两列（真 BD 按行拆隐藏 span，这里直接给拆好的）。 / #1377: the zh and en columns
      // of the stuck categories (the real BD splits them out of hidden spans; the split result goes in here).
      stuckCats: { zh: stuckCategoryLabels("zh"), en: stuckCategoryLabels("en") },
      answer: "到议题上回答",
      decide: "等人拍板",
      blocker: "等 #{n}",
      sep: "、",
      ci: { fail: "CI 失败", run: "CI 运行中", pass: "CI 通过", none: "无检查", unknown: "CI 未知" },
      ciS: { fail: "✗ 失败", run: "◌ 进行中", pass: "✓ 检查通过" },
      openGithub: "在 GitHub 打开",
      openGitlab: "在 GitLab 打开",
      reviewSum: "评审：",
      left: "留 PR：",
      leftAutoMerge: "autoMerge 关着，留给人合并",
      noTitle: "（标题未取到）",
      slot: { expand: "展开日志", collapse: "收起", empty: "日志还没有输出", fail: "日志读取失败" },
    };
    const isIssueNum = new Function("return " + grab("isIssueNum"))() as (n: unknown) => boolean;
    const tlLaneName = new Function("return " + grab("tlLaneName"))() as (L: { lanes: Record<string, string>; other: string }, lane: string) => string;
    const clipCp = new Function("return " + grab("clipCp"))() as (s: unknown, n: number) => string;
    const safeUrl = new Function("return " + grab("safeUrl"))() as (url: unknown) => string | null;
    const cd = (issue: string): Record<string, unknown> => ({ issue: issue, title: "卡" + issue, labels: [] });
    const snap = (columns: Record<string, unknown[]>): Record<string, unknown> => ({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: 2 },
      running: [],
      board: { counts: { mergedToday: 0, running: 1, review: 0, stuck: 0 }, columns: columns },
    });
    // ciLoader 为真时沙箱里装真的 loadBoardCi（fetch 桩被拒 → catch 同样重渲染，正是评审命中的路径），
    // 默认仍是空壳——普通用例不掺 CI 拉回的迟到重渲染。 / With ciLoader true the sandbox mounts the real
    // loadBoardCi (the fetch stub rejects — the catch re-renders too, exactly the path the review hit); the
    // default stays a no-op so ordinary cases don't mix in CI's late re-render.
    const mkApi = (route: string, reduce: boolean, ciLoader = false): { doc: ReturnType<typeof mkDoc>; draw(c: Record<string, unknown[]>): void; api: { renderBoard(s: Record<string, unknown>): void; noteLast?(s: unknown): void } } => {
      const els: Map<string, MotionEl> = new Map();
      const doc = mkDoc(els);
      const api = new Function(
        "document", "BD", "INFRA", "elapsed", "isIssueNum", "IB", "tlLabels", "tlLaneName", "clipCp",
        "safeUrl", "visibleRoute", "boardCiData", "LANG", "renderLessons", "fetch", "fmtShort",
        "window", "requestAnimationFrame", "setTimeout", "clearTimeout", "SVGNS",
        bdKeys +
          "\n" +
          block +
          "\n" +
          [
            grab("boardStep"),
            grab("boardCount"),
            grab("boardStepName"),
            grab("boardCiTier"),
            grab("boardType"),
            grab("boardTypeName"),
            grab("boardPrHost"),
            grab("boardLines"),
            grab("boardLeftText"),
            grab("boardCiRow"),
            grab("boardReviewKey"),
            grab("boardCard"),
            // #1377：卡住卡的摘录按归类的两种语言写法剥前缀，boardDetail 调它。 / #1377: the stuck card's excerpt
            // drops its prefix by either language spelling of the category — boardDetail calls it.
            grab("stuckExcerpt"),
            grab("boardDetail"),
            grab("slotLogFetch"),
            grab("slotPre"),
            // #1346 后并发位置由 slotRing 画环，renderBoard 依赖它与 boardRingDash。 / Since #1346 the
            // concurrency slot draws a ring via slotRing, which renderBoard depends on together with
            // boardRingDash.
            grab("boardRingDash"),
            grab("slotRing"),
            grab("slotCell"),
            grab("renderBoard"),
            // #1347 评审打回的失败路径要真的 loadBoardCi（声明被下面的空壳 var 覆盖，默认不生效）。
            // / The #1347 review-bounce failing path needs the real loadBoardCi (its declaration is shadowed
            // by the no-op var below unless ciLoader asks for it).
            grab("loadBoardCi"),
          ].join("\n") +
          // boardSlot* 与 CI 缓存照 #1343 / #1305 的口径先声明（本用例不点日志展开，给空壳即可）。
          // / The boardSlot* and CI cache declared up front like #1343 / #1305 (this case never opens a log
          // expansion, empty shells suffice).
          "\nvar boardSlotOpen = {}, boardSlotCache = {}, boardSlotBusy = {}, boardSlotSeq = {}, boardSlotAt = {};\nvar last = null;\n" +
          (ciLoader
            ? "\nvar boardCiKey = null;\nvar boardCiSeq = 0;\nvar boardCiData = null;\nreturn { renderBoard: renderBoard, noteLast: function (s) { last = s; } };"
            : "\nvar boardCiKey = null;\nvar loadBoardCi = function () {};\nreturn { renderBoard: renderBoard };"),
      )(
        doc,
        BD,
        { elapsed: "已用" },
        (startedAt: string | null): string => (startedAt ? "1 小时" : "—"),
        isIssueNum,
        { stError: "出错停下" },
        (): { lanes: Record<string, string>; other: string } => ({ lanes: { prep: "准备", implement: "实现", verify: "验证", review: "评审", gate: "门槛", land: "落地", merge: "合并" }, other: "其他阶段" }),
        tlLaneName,
        clipCp,
        safeUrl,
        route,
        null,
        "zh",
        (): void => {},
        (): Promise<unknown> => Promise.reject(new Error("no fetch stub")),
        (t: unknown): string => (t ? "12/30 08:00" : "—"),
        // matchMedia 桩：reduce 为真时「减少动态效果」开着，boardMotion 必须自己关掉动画。 / The matchMedia
        // stub: with reduce true the system's "reduce motion" is on and boardMotion must switch the animation
        // off itself.
        { matchMedia: (q: string) => ({ matches: reduce && q === "(prefers-reduced-motion: reduce)" }) },
        // 照浏览器回非零 id（boardTick 靠 boardTickRaf 非空认「正在滚」）。 / Returns a non-zero id like a
        // browser does (boardTick reads a non-null boardTickRaf as "rolling").
        (fn: () => void): number => {
          rafQ.push(fn);
          return ++rafId;
        },
        setTimeoutFake,
        clearTimeoutFake,
        "http://www.w3.org/2000/svg",
      ) as { renderBoard(s: Record<string, unknown>): void; noteLast?(s: unknown): void };
      // #1347：api 一并交出——滚动计数的用例要传自定义 counts（draw 的 snap 固定一组统计，滚不起来）。
      // ciLoader 沙箱的 draw 照 show 的次序先记 last 再画（loadBoardCi 的重渲染读 last）。
      // / #1347: api comes out too — the rolling-counter cases pass custom counts (draw's snap fixes one set,
      // nothing to roll). The ciLoader sandbox's draw records last before drawing, the way show does
      // (loadBoardCi's re-render reads last).
      return {
        doc: doc,
        draw: (c: Record<string, unknown[]>): void => {
          const s = snap(c);
          api.noteLast?.(s);
          api.renderBoard(s);
        },
        api: api,
      };
    };
    const vis = mkApi("route-board", false);
    const doc = vis.doc;
    const col = (k: string): MotionEl[] => doc.getElementById("bd-list-" + k).kids;
    // ① 首帧：#258 在在做、#40 在待开工。boardSeen 为 null——所有卡都不带进场 class、不设内联样式，
    // data-issue 已写上。 / ① The first frame: #258 running, #40 to-do. boardSeen is null — no card carries
    // an enter class or inline style, and data-issue is already written.
    vis.draw({ todo: [cd("40")], running: [{ issue: "258", title: "在跑卡", labels: [], phase: "gate", startedAt: null, slotState: "working" }], stuck: [], review: [], merged: [] });
    const li40 = col("todo")[0]!;
    const li258 = col("running")[0]!;
    expect(li258.getAttribute("data-issue")).toBe("258");
    expect(li40.getAttribute("data-issue")).toBe("40");
    expect(li258.className).toBe("");
    expect(li40.className).toBe("");
    expect("transform" in li258.style).toBe(false);
    // ② 第二帧：#258 换列到待审（FLIP），#999 新出现（进场淡入）。复用的是同一个 li 节点——
    // li[data-issue] 跨帧成立。 / ② The second frame: #258 changes column to review (FLIP), #999 appears
    // (enter fade). The reused node is the very same li — li[data-issue] holds across frames.
    vis.draw({ todo: [cd("40"), cd("999")], running: [], stuck: [], review: [cd("258")], merged: [] });
    const li999 = col("todo")[1]!;
    expect(col("review")[0]).toBe(li258);
    expect(li258.getAttribute("data-issue")).toBe("258");
    // 冲刷 rAF 前：transform 已把卡放回旧位置（在做列 left 1500 → 待审列 left 2500），过渡还没挂。
    // / Before the rAF flush: the transform already puts the card back at its old spot (running left 1500 →
    // review left 2500), with no transition yet.
    expect(li258.style.transform).toBe("translate(-1000px,0px)");
    expect("transition" in li258.style).toBe(false);
    // 新卡带进场起点与过渡 class，换列的旧卡不带。 / The new card carries the enter start and transition
    // classes; the moved old card carries none.
    expect(li999.classList.contains("board-enter")).toBe(true);
    expect(li999.classList.contains("board-enter-active")).toBe(true);
    expect(li258.classList.contains("board-enter")).toBe(false);
    // 冲刷 rAF：过渡挂上、transform 清空；进场的起点 class 摘掉、过渡 class 保留到收尾。 / Flushing the
    // rAF: the transition rides and the transform clears; the enter start class strips while the transition
    // class stays for the finish.
    flushRaf();
    expect(li258.style.transition).toBe("transform 400ms ease-out");
    expect(li258.style.transform).toBe("");
    expect(li999.classList.contains("board-enter")).toBe(false);
    expect(li999.classList.contains("board-enter-active")).toBe(true);
    // 450ms 兜底计时器（transitionend 的保底）：内联 transition / transform 都清空、class 全摘。
    // / The 450ms fallback timer (transitionend's safety net): inline transition / transform both clear and
    // every class strips.
    runClock();
    expect(li258.style.transition).toBe("");
    expect(li258.style.transform).toBe("");
    expect(li999.classList.contains("board-enter-active")).toBe(false);
    expect(li999.className).toBe("");
    // ③ 中途打断：第三帧让 #258 回在做（新一轮 FLIP）、#999 离板（淡出开始）——不冲刷 rAF、不跑计时器，
    // 直接来同一份数据的第四帧。 / ③ Interrupted mid-flight: the third frame sends #258 back to running (a
    // new FLIP) and drops #999 off the board (its fade starts) — no rAF flush, no clock, then a fourth frame
    // with the same data arrives.
    vis.draw({ todo: [cd("40")], running: [cd("258")], stuck: [], review: [], merged: [] });
    expect(col("todo")).toHaveLength(2);
    expect(col("todo")[1]).toBe(li999);
    // 淡出中的卡：绝对定位在旧位置（todo 内下标 1 → top 10060，列顶 top 10000）、aria-hidden、卡内链接
    // tabIndex=-1；board-leave class 要等下一帧（rAF 没冲刷，还没挂）。 / The fading card: absolutely
    // positioned at its old spot (todo index 1 → top 10060, the column top 10000), aria-hidden, the card's
    // links tabIndex=-1; the board-leave class waits for the next frame (no rAF flush, not on yet).
    expect(li999.style.position).toBe("absolute");
    expect(li999.style.transform).toBe("translate(0px,60px)");
    expect(li999.getAttribute("aria-hidden")).toBe("true");
    expect(li999.kids[0]!.kids[0]!.tabIndex).toBe(-1);
    expect(li999.classList.contains("board-leave")).toBe(false);
    expect(li258.style.transform).toBe("translate(1000px,0px)");
    // 第四帧（动画中途到达）：先全部跳终态——上一轮的内联样式清空、正在淡出的节点移除、class 摘掉——再
    // 画新帧，没有重复的 li。 / The fourth frame (arriving mid-animation): everything jumps to its end state
    // first — last round's inline styles clear, the fading node drops, classes strip — then the new frame
    // draws with no duplicate li.
    vis.draw({ todo: [cd("40")], running: [cd("258")], stuck: [], review: [], merged: [] });
    expect(li258.style.transform).toBe("");
    expect(li258.style.transition).toBe("");
    expect(li258.className).toBe("");
    expect(col("todo")).toHaveLength(1);
    expect(col("todo")[0]).toBe(li40);
    expect(col("running")[0]).toBe(li258);
    // 上一轮排进 rAF 队列的回调在真浏览器里仍会触发（真浏览器也不能撤回已入队的 rAF），档案已 done——
    // 回调必须是空操作，什么都不再改。 / The last round's rAF callbacks still fire in a real browser (a real
    // browser can't retract queued rAFs either), and the records are done — the callbacks must be no-ops that
    // change nothing.
    flushRaf();
    expect(li258.style.transition).toBe("");
    expect(li258.style.transform).toBe("");
    expect(col("todo")).toHaveLength(1);
    const all258 = ["todo", "running", "stuck", "review", "merged"].flatMap((k) => col(k).filter((x) => x.getAttribute("data-issue") === "258"));
    expect(all258).toEqual([li258]);
    // ②（离场完整走一遍）：淡出的 board-leave class 在 rAF 后挂上，计时器（transitionend 的兜底）后节点
    // 真的离开 DOM。 / ② (the leave plays out in full): the fading board-leave class rides after the rAF,
    // and after the timer (transitionend's fallback) the node really leaves the DOM.
    vis.draw({ todo: [cd("40"), cd("999")], running: [], stuck: [], review: [cd("258")], merged: [] });
    const li999b = col("todo")[1]!;
    vis.draw({ todo: [cd("40")], running: [], stuck: [], review: [cd("258")], merged: [] });
    expect(col("todo")).toHaveLength(2);
    expect(col("todo")[1]).toBe(li999b);
    flushRaf();
    expect(li999b.classList.contains("board-leave")).toBe(true);
    runClock();
    expect(col("todo")).toHaveLength(1);
    expect(li999b.parentNode).toBeNull();
    // ③b 真浏览器里的打断（#1345 验收补修）：rAF 已冲刷、过渡正在跑时，只清内联 transition 会退回默认的
    // transition: all 0s，all 仍含 transform，按规范正在跑的过渡不取消，下一帧量到的是半路位置。打断必须
    // 先设 transition:none 并强制一次排版（量 rect）取消过渡，再清回空。 / ③b Interrupting in a real browser
    // (#1345 acceptance fix): with the rAF flushed and the transition running, clearing only the inline
    // transition falls back to the default transition: all 0s — all still covers transform, so per spec the
    // running transition is not cancelled and the next frame measures a half-way spot. The interrupt must set
    // transition:none and force a layout (a rect read) to cancel it, then clear back to empty.
    vis.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [cd("258")] });
    flushRaf();
    expect(li258.style.transition).toBe("transform 400ms ease-out");
    const seen: string[] = [];
    layoutProbe = () => {
      seen.push(li258.style.transition + "|" + li258.style.transform);
    };
    vis.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [cd("258")] });
    layoutProbe = null;
    expect(seen[0]).toBe("none|");
    expect(li258.style.transition).toBe("");
    expect(li258.style.transform).toBe("");
    runClock();
    // ④ reduced-motion：换列、进场、离场都不设内联 transform / opacity / transition、不挂 enter / leave
    // class，离板的卡直接消失；增量更新照旧——同一个 li 仍复用。 / ④ reduced-motion: column changes,
    // entries and leaves set no inline transform / opacity / transition and no enter / leave class, and a
    // leaving card vanishes at once; the incremental update still works — the same li is still reused.
    const rm = mkApi("route-board", true);
    rm.draw({ todo: [cd("40")], running: [cd("258")], stuck: [], review: [], merged: [] });
    const rli258 = rm.doc.getElementById("bd-list-running").kids[0]!;
    rm.draw({ todo: [cd("999")], running: [], stuck: [], review: [cd("258")], merged: [] });
    expect(rm.doc.getElementById("bd-list-review").kids[0]).toBe(rli258);
    expect(rli258.getAttribute("data-issue")).toBe("258");
    expect("transform" in rli258.style).toBe(false);
    expect("opacity" in rli258.style).toBe(false);
    expect("transition" in rli258.style).toBe(false);
    expect(rli258.className).toBe("");
    expect(rm.doc.getElementById("bd-list-todo").kids).toHaveLength(1);
    const rli999 = rm.doc.getElementById("bd-list-todo").kids[0]!;
    expect(rli999.className).toBe("");
    expect("transform" in rli999.style).toBe(false);
    expect(rafQ).toHaveLength(0);
    expect(clock).toHaveLength(0);
    // ④（别的路由）：visibleRoute 不是看板时 motion 同样关——什么都不动画。 / ④ (another route): with
    // visibleRoute off the board, motion switches off the same way — nothing animates.
    const ov = mkApi("route-overview", false);
    ov.draw({ todo: [cd("40")], running: [cd("258")], stuck: [], review: [], merged: [] });
    const oli258 = ov.doc.getElementById("bd-list-running").kids[0]!;
    ov.draw({ todo: [cd("999")], running: [], stuck: [], review: [cd("258")], merged: [] });
    expect(ov.doc.getElementById("bd-list-review").kids[0]).toBe(oli258);
    expect("transform" in oli258.style).toBe(false);
    expect(oli258.className).toBe("");
    expect(ov.doc.getElementById("bd-list-todo").kids).toHaveLength(1);
    // ⑤（浏览器验收 1b）：列内滚动位置不跳回顶部。根因是每帧先清空列再逐张挂回、边挂边量 rect——强制排版那
    // 一刻列只剩半截，scrollTop 被截到 0。现在要求：留在原列原位的 li 一帧下来一次都不被摘下；换列只摘那一张；
    // 量 rect 的每一刻五列都已是本帧的完整内容。 / ⑤ (browser acceptance 1b): the in-column scroll position
    // never jumps back to the top. The root cause was emptying each column then re-mounting card by card while
    // reading rects — at that forced layout the column was half there and scrollTop clamped to 0. Now: a li
    // staying put in its column is never detached across a frame; a column change detaches just that one; and
    // at every rect read all five columns already hold this frame's full content.
    const sc = mkApi("route-board", false);
    const many = ["11", "12", "13", "14", "15", "16"].map(cd);
    sc.draw({ todo: many, running: [cd("258")], stuck: [], review: [cd("300")], merged: [] });
    flushRaf();
    runClock();
    const lens = (): number[] => ["todo", "running", "stuck", "review", "merged"].map((k) => sc.doc.getElementById("bd-list-" + k).kids.length);
    const reads: number[][] = [];
    detachLog = [];
    layoutProbe = (): void => {
      reads.push(lens());
    };
    sc.draw({ todo: many, running: [], stuck: [], review: [cd("258"), cd("300")], merged: [] });
    layoutProbe = null;
    expect(detachLog).toEqual(["258"]);
    expect(reads.length).toBeGreaterThan(0);
    // 每次读数要么是上一帧的完整五列（DOM 更新前量旧位置），要么是本帧的完整五列（全部挂完后量新位置），
    // 绝不是挂到一半的列。本帧没有离场卡，终态就是 settled。 / Every reading is either the last frame's full
    // five columns (old spots measured before the DOM update) or this frame's full five (new spots measured
    // once everything mounted), never a half-mounted column. No card leaves this frame, so the end state is
    // settled.
    const before = JSON.stringify([6, 1, 0, 1, 0]);
    const settled = JSON.stringify([6, 0, 0, 2, 0]);
    for (const r of reads) expect([before, settled]).toContain(JSON.stringify(r));
    expect(reads.map((r) => JSON.stringify(r))).toContain(settled);
    // 内容照常重画、顺序对齐：待审列 #258 插到 #300 前面。 / Content still redraws and the order reconciles:
    // #258 lands ahead of #300 in review.
    expect(sc.doc.getElementById("bd-list-review").kids.map((e) => e.attrs["data-issue"])).toEqual(["258", "300"]);
    expect(sc.doc.getElementById("bd-list-todo").kids.map((e) => e.attrs["data-issue"])).toEqual(["11", "12", "13", "14", "15", "16"]);
    // ⑥（#1347 滚动计数）：统计从上一个目标值滚到新值（约 400ms 线性插值、Math.round 落整），首帧直写
    // 终值；新帧打断先跳回旧目标值再重新滚，被顶掉的旧步进回调不再重排。 / ⑥ (#1347 rolling counters): a
    // stat rolls from its previous target to the new value (~400ms linear interpolation, Math.round to land),
    // the first frame writes the terminal value directly; a new frame first jumps back to the previous target
    // and rolls again, and a bumped stale step callback stops re-queueing.
    flushRaf();
    runClock();
    const ck = mkApi("route-board", false);
    const statSnap = (counts: Record<string, number>): Record<string, unknown> => ({
      at: "2026-12-30T07:00:00.000Z",
      infra: { max: 2 },
      running: [],
      board: { counts: counts, columns: { todo: [], running: [], stuck: [], review: [], merged: [] } },
    });
    const mergedN = (): string => ck.doc.getElementById("bd-n-merged").textContent;
    ck.api.renderBoard(statSnap({ mergedToday: 3, running: 0, review: 0, stuck: 0 }));
    expect(mergedN()).toBe("3");
    expect(rafQ).toHaveLength(0);
    ck.api.renderBoard(statSnap({ mergedToday: 9, running: 0, review: 0, stuck: 0 }));
    expect(mergedN()).toBe("3");
    flushRaf();
    expect(mergedN()).toBe("3");
    flushRaf();
    expect(mergedN()).toBe("5");
    flushRaf();
    expect(mergedN()).toBe("6");
    flushRaf();
    expect(mergedN()).toBe("8");
    flushRaf();
    expect(mergedN()).toBe("9");
    expect(rafQ).toHaveLength(0);
    // 中途打断：9 → 20 的新帧把数字先跳回旧目标值 9，再从头滚；滚到半路（9 与 20 之间）时来 → 0 的新帧，
    // 数字先跳回「上一个目标值」20（不是上上次落定的 9），再从 20 滚到 0。 / Interrupting mid-roll: the 9 → 20
    // frame first jumps back to the old target 9 then rolls from scratch; a → 0 frame arriving half-way (between
    // 9 and 20) jumps the number back to the previous target 20 (not the 9 settled before it), then rolls 20 → 0.
    ck.api.renderBoard(statSnap({ mergedToday: 20, running: 0, review: 0, stuck: 0 }));
    expect(mergedN()).toBe("9");
    flushRaf();
    expect(mergedN()).toBe("9");
    flushRaf();
    const mid = Number(mergedN());
    expect(mid).toBeGreaterThan(9);
    expect(mid).toBeLessThan(20);
    expect(rafQ).toHaveLength(1);
    ck.api.renderBoard(statSnap({ mergedToday: 0, running: 0, review: 0, stuck: 0 }));
    expect(mergedN()).toBe("20");
    flushRaf();
    expect(mergedN()).toBe("20");
    expect(rafQ).toHaveLength(1);
    flushRaf();
    const down = Number(mergedN());
    expect(down).toBeGreaterThan(0);
    expect(down).toBeLessThan(20);
    flushRaf();
    flushRaf();
    flushRaf();
    expect(mergedN()).toBe("0");
    expect(rafQ).toHaveLength(0);
    // ⑦（#1347 reduced-motion）：计数不滚、每帧直写终值，rAF 一个不排。 / ⑦ (#1347 reduced-motion): the
    // counters never roll, each frame writes the terminal value directly, and no rAF is queued.
    rm.api.renderBoard(statSnap({ mergedToday: 7, running: 0, review: 0, stuck: 0 }));
    expect(rm.doc.getElementById("bd-n-merged").textContent).toBe("7");
    rm.api.renderBoard(statSnap({ mergedToday: 2, running: 0, review: 0, stuck: 0 }));
    expect(rm.doc.getElementById("bd-n-merged").textContent).toBe("2");
    expect(rafQ).toHaveLength(0);
    // ⑧（#1347 状态动效）：上一帧在别的列、这一帧进「已合并」/「卡住」的卡挂状态 class（换列滑动时带
    // board-fx-delay，动画延到滑动落定再演），board-glow 的 animationend 或兜底计时器（滑动卡 1800ms /
    // 原地 1400ms）收尾摘 class，抖动先结束的 animationend 不收；新帧打断（boardSettle）同步摘 class 清
    // 计时器；首帧与 reduced-motion 都不挂。 / ⑧ (#1347 state motion): a card that sat in another column
    // last frame and lands in "merged" / "stuck" hangs a state class (with board-fx-delay when it also
    // slides, so the animation starts after the slide lands), finished off by a board-glow animationend or
    // the fallback timer (1800ms sliding / 1400ms in place) which strips the class, while the shake's
    // earlier animationend does not finish it; a new frame interrupting (boardSettle) strips it
    // synchronously and clears the timer; neither the first frame nor reduced-motion hangs one.
    const fx = mkApi("route-board", false);
    fx.draw({ todo: [cd("12")], running: [cd("258")], stuck: [], review: [], merged: [] });
    expect(fx.doc.getElementById("bd-list-merged").kids).toHaveLength(0);
    fx.draw({ todo: [cd("12")], running: [], stuck: [], review: [], merged: [cd("258")] });
    const fli = fx.doc.getElementById("bd-list-merged").kids[0]!;
    expect(fli.attrs["data-issue"]).toBe("258");
    expect(fli.className).toBe("board-just-merged board-fx-delay");
    expect(fli.style.transform).toBe("translate(-1500px,0px)");
    // 两个兜底计时器：FLIP 的 transitionend 收尾 + 状态动效的 animationend 收尾。
    // / Two fallback timers: the FLIP's transitionend finisher plus the state motion's animationend one.
    expect(clock).toHaveLength(2);
    // 抖动 .6s 先结束，它的 animationend 不得提前摘 class；光 1.2s 的 board-glow 到了才收。
    // / The shake ends first at .6s and its animationend must not strip the class early; only the glow's
    // board-glow (1.2s) finishes it.
    fli.listeners["animationend"]![0]!({ animationName: "board-shake" });
    expect(fli.className).toBe("board-just-merged board-fx-delay");
    fli.listeners["animationend"]![0]!({ animationName: "board-glow" });
    expect(fli.className).toBe("");
    runClock();
    expect(clock).toHaveLength(0);
    fx.draw({ todo: [], running: [], stuck: [cd("12")], review: [], merged: [cd("258")] });
    const sli = fx.doc.getElementById("bd-list-stuck").kids[0]!;
    expect(sli.className).toBe("board-just-stuck board-fx-delay");
    runClock();
    expect(sli.className).toBe("");
    // 打断：刚合并的卡还没来得及演完，下一帧把它挪去待审——boardSettle 同步摘 class 并清掉兜底计时器。
    // / Interrupted: a just-merged card never finishes its show — the next frame moves it to review, and
    // boardSettle strips the class synchronously and clears the fallback timer.
    const fx2 = mkApi("route-board", false);
    fx2.draw({ todo: [cd("999")], running: [], stuck: [], review: [], merged: [] });
    fx2.draw({ todo: [], running: [], stuck: [], review: [], merged: [cd("999")] });
    const xli = fx2.doc.getElementById("bd-list-merged").kids[0]!;
    expect(xli.className).toBe("board-just-merged board-fx-delay");
    fx2.draw({ todo: [], running: [], stuck: [], review: [cd("999")], merged: [] });
    expect(xli.className).toBe("");
    runClock();
    expect(clock).toHaveLength(0);
    // 上一帧所在 ul 读不出列键（没有 id）就当作没换列，不挂状态 class（与 renderBoard 注释一致）。
    // / When last frame's ul has no readable column key (no id) treat it as no column change and hang no
    // state class (matching the renderBoard comment).
    const fx3 = mkApi("route-board", false);
    fx3.draw({ todo: [cd("777")], running: [], stuck: [], review: [], merged: [] });
    const noIdUl = fx3.doc.getElementById("bd-list-todo");
    noIdUl.id = "";
    fx3.draw({ todo: [], running: [], stuck: [], review: [], merged: [cd("777")] });
    const nli = fx3.doc.getElementById("bd-list-merged").kids[0]!;
    expect(nli.attrs["data-issue"]).toBe("777");
    expect(nli.className).toBe("");
    noIdUl.id = "bd-list-todo";
    runClock();
    // fx / fx2 各帧排队的 FLIP 回调冲掉（四份档案都已被收尾置 done，回调全是空跑），别留到 reduced-motion
    // 的 rAF 断言里。 / Flush the FLIP callbacks queued across fx / fx2's frames (all four records already
    // done via the finishers, the callbacks all no-op) so they don't leak into the reduced-motion rAF
    // assertion.
    flushRaf();
    // 动效关着（reduced-motion）不挂状态 class。 / With motion off (reduced-motion) no state class hangs.
    rm.draw({ todo: [], running: [], stuck: [], review: [], merged: [cd("258")] });
    expect(rli258.className).toBe("");
    expect(rafQ).toHaveLength(0);
    // ⑨（#1347 评审打回，失败路径）：进卡住列的那一帧动了待审集合，loadBoardCi 的迟到重渲染（同一帧数据照
    // last 再画一遍）不得把进行中的动画跳到终态——评审实测 3ms 时 class 与 FLIP transform 还在、14ms 全没。
    // 修法是 CI 回来的重渲染走 soft 帧、跳过 boardSettle。真浏览器里这一拍落在动画开始后十几毫秒；进程内假
    // DOM 没有 CSS 动画引擎，「.board-card 的 computed transform 不是 none」由样式锁（board-shake 只动
    // .board-card 的 transform）与真浏览器验收覆盖，这里锁 class 与 li 内联 transform 的存活窗口。
    // / ⑨ (#1347 review bounce, the failing path): the frame that moves a card into stuck also changes the
    // review set, and loadBoardCi's late re-render (the same frame data redrawn from last) must not jump
    // in-flight animations to their end states — the review measured the class and FLIP transform alive at
    // 3ms and all gone at 14ms. The fix makes the CI re-render a soft frame that skips boardSettle. In a real
    // browser this lands a dozen milliseconds into the animation; the in-process fake DOM has no CSS engine,
    // so ".board-card's computed transform is not none" stays covered by the style lock (board-shake
    // animates the .board-card transform only) and the real-browser check — here we lock the survival window
    // of the class and the li's inline transform.
    const cj = mkApi("route-board", false, true);
    cj.draw({ todo: [], running: [cd("258")], stuck: [], review: [cd("1001")], merged: [] });
    flushRaf();
    runClock();
    cj.draw({ todo: [], running: [], stuck: [cd("1001")], review: [], merged: [cd("258")] });
    const cli1 = cj.doc.getElementById("bd-list-stuck").kids[0]!;
    const cli2 = cj.doc.getElementById("bd-list-merged").kids[0]!;
    expect(cli1.className).toContain("board-just-stuck");
    expect(cli2.className).toContain("board-just-merged");
    expect(cli1.style.transform).toBe("translate(500px,0px)");
    expect(cli2.style.transform).toBe("translate(-1500px,0px)");
    // CI 回包落在动画中途：微任务跑完（真 setTimeout 一拍冲净 fetch 的 then / catch 链）后，class 与
    // transform 必须都还活着——旧代码在这里被 boardSettle 清光。 / The CI response lands mid-animation:
    // drain the microtasks (one real setTimeout tick flushes the fetch then/catch chain) and both the class
    // and the transform must still be alive — the old code had boardSettle wipe them right here.
    await new Promise((r) => setTimeout(r, 0));
    expect(cli1.className).toContain("board-just-stuck");
    expect(cli2.className).toContain("board-just-merged");
    expect(cli1.style.transform).toBe("translate(500px,0px)");
    expect(cli2.style.transform).toBe("translate(-1500px,0px)");
    // 收尾照旧：光伪元素的 animationend（board-glow 冒泡到 li）摘 class，兜底计时器清空。 / The finisher is
    // unchanged: the glow pseudo-element's animationend (bubbling to the li) strips the class, and the
    // fallback timers drain.
    (cli1.listeners["animationend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.({ animationName: "board-glow" });
    (cli2.listeners["animationend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.({ animationName: "board-glow" });
    expect(cli1.className).not.toContain("board-just-stuck");
    expect(cli2.className).not.toContain("board-just-merged");
    runClock();
    expect(clock).toHaveLength(0);
    flushRaf();
    // ⑩（#1347 二次评审打回，失败路径）：软帧不跳 boardSettle 还不够——复用的 li 每帧清空子节点、挂新的
    // .board-card，发光（.board-card::after）与抖动（.board-card 本体）画在这个内层节点上，节点一换 CSS 动画
    // 就从头重跑（抖两次、光被兜底计时器半路摘掉）。软帧必须复用 li 里已有的 .board-card（同一个节点），
    // class 活到兜底计时器。 / ⑩ (#1347 second review bounce, the failing path): skipping boardSettle on soft
    // frames is not enough — a reused li empties its children every frame and mounts a new .board-card, and
    // the glow (.board-card::after) and shake (.board-card itself) paint on that inner node, so swapping it
    // restarts the CSS animations (a second shake, a glow cut mid-way by the fallback timer). A soft frame must
    // reuse the li's existing .board-card (the very same node), and the class survives until the fallback timer.
    const cs = mkApi("route-board", false);
    const ts1 = snap({ todo: [], running: [cd("258")], stuck: [], review: [], merged: [] });
    cs.api.renderBoard(ts1);
    flushRaf();
    runClock();
    const ts2 = snap({ todo: [], running: [], stuck: [cd("258")], review: [], merged: [] });
    cs.api.renderBoard(ts2);
    const tli = cs.doc.getElementById("bd-list-stuck").kids[0]!;
    const tinner = tli.kids[0]!;
    expect(tli.className).toContain("board-just-stuck");
    expect(tinner.className).toContain("board-card");
    (cs.api.renderBoard as (s: Record<string, unknown>, soft?: boolean) => void)(ts2, true);
    expect(tli.kids[0]).toBe(tinner);
    expect(tli.kids).toHaveLength(1);
    expect(tinner.className).toContain("board-card");
    expect(tinner.className).toContain("board-card-stuck");
    expect(tinner.kids.length).toBeGreaterThan(0);
    expect(tli.className).toContain("board-just-stuck");
    runClock();
    expect(tli.className).not.toContain("board-just-stuck");
    flushRaf();
    // ⑪（#1347 三次评审打回，失败路径）：软帧（CI 回包 / 日志展开，同一帧数据）不打断在途的滚动计数——
    // 目标值没变且正朝它滚时 boardTick 直接返回，不加代次、不取消 rAF、不写终值。 / ⑪ (#1347 third review
    // bounce, the failing path): a soft frame (CI reply / log expand, same frame data) does not interrupt an
    // in-flight rolling counter — with the target unchanged and a roll already heading there, boardTick returns
    // without bumping the generation, cancelling the rAF or writing the terminal value.
    const sk = mkApi("route-board", false);
    const skN = (): string => sk.doc.getElementById("bd-n-merged").textContent;
    sk.api.renderBoard(statSnap({ mergedToday: 1, running: 0, review: 0, stuck: 0 }));
    expect(skN()).toBe("1");
    const sk2 = statSnap({ mergedToday: 2, running: 0, review: 0, stuck: 0 });
    sk.api.renderBoard(sk2);
    expect(skN()).toBe("1");
    flushRaf();
    expect(rafQ).toHaveLength(1);
    (sk.api.renderBoard as (s: Record<string, unknown>, soft?: boolean) => void)(sk2, true);
    expect(rafQ).toHaveLength(1);
    expect(skN()).toBe("1");
    flushRaf();
    flushRaf();
    flushRaf();
    flushRaf();
    expect(skN()).toBe("2");
    expect(rafQ).toHaveLength(0);
    // ⑫（#1372，验收标准 1）：一列最后一张卡离场。列 ul 是 overflow-y:auto 的滚动容器，卡一绝对定位、流里
    // 没有别的卡，ul 就塌到 0 高把淡出中的卡整个裁掉，空态还在第一帧冒出来。修法：淡出期间 ul 挂离场前量到的
    // min-height、空态藏到节点移除之后。两次快照——第二帧清空已合并列，淡出中途断言 min-height、卡还在、空态
    // 没出现；收尾后断言 min-height 清空、卡移除、空态出现。 / ⑫ (#1372, acceptance 1): the last card of a
    // column leaves. The column ul is an overflow-y:auto scroll container — once the card goes absolute with
    // nothing left in flow, the ul collapses to height 0 and clips the whole fading card, while the empty state
    // pops in on the very first frame. The fix: the ul carries the min-height measured before the leave for the
    // duration of the fade, and the empty state stays hidden until the node is removed. Two snapshots — the
    // second empties the merged column; mid-fade assert the min-height, the card still there and no empty state;
    // after the finish assert the min-height cleared, the card removed and the empty state shown.
    const lv = mkApi("route-board", false);
    const lvUl = lv.doc.getElementById("bd-list-merged");
    const lvEmpty = lv.doc.getElementById("bd-e-merged");
    lv.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [cd("902")] });
    const lvLi = lvUl.kids[0]!;
    expect("minHeight" in lvUl.style).toBe(false);
    expect(lvEmpty.hidden).toBe(true);
    // 验收补修（390 宽滚到页底）：已合并列是单列布局的最后一列，节点摘掉让页面变矮、浏览器把 scrollY 夹小，
    // 旧写法拿「离场前的卡 rect − 此刻 ul 的 rect」算位移，被夹的 87px 算进去，卡跑到 ul 上沿上方 87px。
    // 现在：min-height 在摘节点之前就挂上（页面不变矮、不夹滚动），位移按离场前同一时刻量的卡与 ul 的 rect
    // 算（与滚动无关）。卡在 ul 内下标 0 → 位移 (0, 10)。 / Acceptance fix (390 wide, scrolled to the page
    // bottom): the merged column is the last one in the single-column layout; detaching the node shortened the
    // page and the browser clamped scrollY, and the old "pre-leave card rect − the ul's rect now" offset took the
    // clamped 87px in, parking the card 87px above the ul's top. Now the min-height goes on before any node is
    // detached (the page never shrinks, no clamp), and the offset uses the card and ul rects read at the same
    // pre-leave moment (scroll-independent). The card sat at index 0 → offset (0, 10).
    const lvMin: string[] = [];
    layoutProbe = () => {
      if (lvUl.kids.length === 0) lvMin.push(String(lvUl.style.minHeight));
    };
    pageClamp = lvUl;
    lv.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [] });
    pageClamp = null;
    layoutProbe = null;
    expect(lvMin.every((x) => x === "50px")).toBe(true);
    expect(scrollShift).toBe(0);
    expect(lvLi.style.transform).toBe("translate(0px,10px)");
    expect(lvUl.style.minHeight).toBe("50px");
    expect(lvUl.kids).toEqual([lvLi]);
    expect(lvLi.style.position).toBe("absolute");
    expect(lvLi.classList.contains("board-leave")).toBe(false);
    expect(lvEmpty.hidden).toBe(true);
    expect(lvEmpty.textContent).toBe("最近 24 小时没有合并");
    flushRaf();
    expect(lvLi.classList.contains("board-leave")).toBe(true);
    expect(lvUl.style.minHeight).toBe("50px");
    expect(lvEmpty.hidden).toBe(true);
    runClock();
    expect(lvUl.style.minHeight).toBe("");
    expect(lvUl.kids).toHaveLength(0);
    expect(lvLi.parentNode).toBeNull();
    expect(lvEmpty.hidden).toBe(false);
    expect(clock).toHaveLength(0);
    // transitionend 路径同样收尾（不靠 450ms 兜底）：待开工列最后一张卡离场；这一帧没有卡离场的已合并列
    // 不碰。 / The transitionend path finishes the same way (no 450ms fallback needed): the last card of the
    // to-do column leaves, while the merged column with no leaving card this frame stays untouched.
    lv.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [cd("902")] });
    flushRaf();
    runClock();
    lv.draw({ todo: [], running: [], stuck: [], review: [], merged: [cd("902")] });
    const lvTodo = lv.doc.getElementById("bd-list-todo");
    const lvLi40 = lvTodo.kids[0]!;
    expect(lvTodo.style.minHeight).toBe("50px");
    expect(lv.doc.getElementById("bd-e-todo").hidden).toBe(true);
    expect(lvUl.style.minHeight).toBe("");
    flushRaf();
    (lvLi40.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(lvTodo.style.minHeight).toBe("");
    expect(lvTodo.kids).toHaveLength(0);
    expect(lv.doc.getElementById("bd-e-todo").hidden).toBe(false);
    expect(lv.doc.getElementById("bd-e-merged").hidden).toBe(true);
    runClock();
    expect(clock).toHaveLength(0);
    // ⑫b（#1372 验收补修）：别的原因夹了滚动（摘节点之后视口坐标整体下移 87px）——位移照样按离场前同一时刻
    // 量的卡与 ul 算，卡停在列内原位 (0, 10)，不跟着夹滚动跑到 ul 外。 / ⑫b (#1372 acceptance fix): scroll
    // clamped for some other reason (every viewport coordinate shifts by 87px once nodes are detached) — the
    // offset still comes from the card and ul read at the same pre-leave moment, so the card stays at its
    // in-column slot (0, 10) instead of drifting outside the ul with the clamp.
    const cl = mkApi("route-board", false);
    const clUl = cl.doc.getElementById("bd-list-merged");
    cl.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [cd("902")] });
    const clLi = clUl.kids[0]!;
    layoutProbe = () => {
      if (clUl.kids.length === 0) scrollShift = 87;
    };
    cl.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [] });
    layoutProbe = null;
    scrollShift = 0;
    expect(clLi.style.transform).toBe("translate(0px,10px)");
    expect(clUl.style.minHeight).toBe("50px");
    flushRaf();
    runClock();
    expect(clUl.style.minHeight).toBe("");
    expect(cl.doc.getElementById("bd-e-merged").hidden).toBe(false);
    // ⑬（#1372）：同一列两张卡同一帧离场——min-height 用离场前的列高（100px），一张先收尾不清，等最后一张
    // 收尾才清、空态才出现。 / ⑬ (#1372): two cards of one column leave in the same frame — the min-height is
    // the pre-leave column height (100px); the first one to finish does not clear it, only the last one does, and
    // only then does the empty state show.
    const l2 = mkApi("route-board", false);
    const l2Ul = l2.doc.getElementById("bd-list-review");
    l2.draw({ todo: [], running: [], stuck: [], review: [cd("1001"), cd("1002")], merged: [] });
    const l2A = l2Ul.kids[0]!;
    const l2B = l2Ul.kids[1]!;
    l2.draw({ todo: [], running: [], stuck: [], review: [], merged: [] });
    expect(l2Ul.style.minHeight).toBe("100px");
    expect(l2Ul.kids).toEqual([l2A, l2B]);
    expect(l2.doc.getElementById("bd-e-review").hidden).toBe(true);
    flushRaf();
    (l2A.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(l2Ul.style.minHeight).toBe("100px");
    expect(l2Ul.kids).toEqual([l2B]);
    expect(l2.doc.getElementById("bd-e-review").hidden).toBe(true);
    (l2B.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(l2Ul.style.minHeight).toBe("");
    expect(l2Ul.kids).toHaveLength(0);
    expect(l2.doc.getElementById("bd-e-review").hidden).toBe(false);
    runClock();
    expect(clock).toHaveLength(0);
    // ⑭（#1372）：列里还有别的卡时也设 min-height（离场卡留在原位不被挤），收尾后照常清空；空态从头到尾
    // 不出现。 / ⑭ (#1372): with other cards left in the column the min-height is set too (the leaving card keeps
    // its spot uncrushed) and clears on the finish as usual; the empty state never shows.
    l2.draw({ todo: [], running: [], stuck: [], review: [cd("1001"), cd("1002")], merged: [] });
    const l2C = l2Ul.kids[0]!;
    const l2D = l2Ul.kids[1]!;
    l2.draw({ todo: [], running: [], stuck: [], review: [cd("1002")], merged: [] });
    expect(l2Ul.style.minHeight).toBe("100px");
    expect(l2Ul.kids).toEqual([l2D, l2C]);
    expect(l2.doc.getElementById("bd-e-review").hidden).toBe(true);
    runClock();
    expect(l2Ul.style.minHeight).toBe("");
    expect(l2Ul.kids).toEqual([l2D]);
    expect(l2.doc.getElementById("bd-e-review").hidden).toBe(true);
    // ⑮（#1372，验收标准 2）：淡出中途来常规帧（打断）——照旧立即摘节点、不设 min-height、空态立即出现，
    // 哪怕新帧的数据与上一帧相同。 / ⑮ (#1372, acceptance 2): a regular frame lands mid-fade (interrupt) — the
    // node still drops at once, no min-height is set and the empty state shows immediately, even when the new frame
    // carries the same data as the last one.
    lv.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [cd("902")] });
    lv.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [] });
    flushRaf();
    expect(lvUl.style.minHeight).toBe("50px");
    lv.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [] });
    expect(lvUl.style.minHeight).toBe("");
    expect(lvUl.kids).toHaveLength(0);
    expect(lvEmpty.hidden).toBe(false);
    runClock();
    expect(clock).toHaveLength(0);
    // 打断的同时卡回到别的列：离场过的节点不复用（回列的是新 li，不带离场的内联样式、class 与
    // aria-hidden），min-height 清空、空态出现。 / The interrupt brings the card back in another column: a node
    // that has left is never reused (the returning card is a fresh li, free of the leave's inline styles, class
    // and aria-hidden), the min-height clears and the empty state shows.
    lv.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [cd("902")] });
    flushRaf();
    runClock();
    lv.draw({ todo: [cd("40")], running: [], stuck: [], review: [], merged: [] });
    const lvLi902 = lvUl.kids[0]!;
    flushRaf();
    lv.draw({ todo: [cd("40"), cd("902")], running: [], stuck: [], review: [], merged: [] });
    const lvBack = lv.doc.getElementById("bd-list-todo").kids[1]!;
    expect(lvBack).not.toBe(lvLi902);
    expect(lvBack.getAttribute("data-issue")).toBe("902");
    expect("position" in lvBack.style).toBe(false);
    expect(lvBack.classList.contains("board-leave")).toBe(false);
    expect(lvBack.getAttribute("aria-hidden")).toBeNull();
    expect(lvUl.style.minHeight).toBe("");
    expect(lvEmpty.hidden).toBe(false);
    runClock();
    expect(clock).toHaveLength(0);
    // 软帧直画：照 CI 回包 / 日志展开回包的写法拿同一帧数据 renderBoard(last, true)，不经 draw（那是常规帧）。
    // / A direct soft frame: the way the CI reply / log-expansion reply do it, renderBoard(last, true) on the same
    // frame data — never through draw (that is a regular frame).
    const softDraw = (box: ReturnType<typeof mkApi>, columns: Record<string, unknown[]>): void => {
      (box.api.renderBoard as (s: Record<string, unknown>, soft?: boolean) => void)(snap(columns), true);
    };
    // ⑯（#1372 浏览器验收打回后改）：淡出中途来软帧（CI 回包 / 日志展开，同一帧数据）——淡出中的节点不摘，
    // 留给它自己的 transitionend / 兜底收尾：li 还在列里、.board-leave 与绝对定位都在，min-height 保持、空态
    // 藏着。旧写法在软帧的尾部清理里把节点摘掉并当场收尾；可待审列的 PR 集合一变就重拉 CI，回包只要落在淡出
    // 结束之前，那一列的离场淡出就整段看不见（演示与验收实测回包只要几十毫秒）。淡出走完（transitionend）才
    // 摘节点、清 min-height、露空态，兜底计时器跟着清空。
    // / ⑯ (revised after #1372's browser-acceptance bounce): a soft frame lands mid-fade (CI reply / log
    // expansion, the same frame data) — the fading node is not detached and is left to its own transitionend /
    // fallback finish: the li stays in its column with .board-leave and the absolute position, the min-height
    // holds and the empty state stays hidden. The old code detached and finished it right in the tail cleanup;
    // but any change to the review column's PR set refetches CI, and a reply landing before the fade ended hid
    // that column's whole leave fade (the demo and the acceptance measured the reply within tens of
    // milliseconds). Only once the fade ends (transitionend) does the node drop, the min-height clear and the
    // empty state show; the fallback timer drains with it.
    const ls = mkApi("route-board", false);
    const lsUl = ls.doc.getElementById("bd-list-merged");
    ls.draw({ todo: [], running: [], stuck: [], review: [], merged: [cd("902")] });
    ls.draw({ todo: [], running: [], stuck: [], review: [], merged: [] });
    flushRaf();
    const lsFade = lsUl.kids[0]!;
    const lsEmpty = ls.doc.getElementById("bd-e-merged");
    expect(lsFade.classList.contains("board-leave")).toBe(true);
    softDraw(ls, { todo: [], running: [], stuck: [], review: [], merged: [] });
    expect(lsUl.kids).toEqual([lsFade]);
    expect(lsFade.classList.contains("board-leave")).toBe(true);
    expect(lsFade.style.position).toBe("absolute");
    expect(lsUl.style.minHeight).toBe("50px");
    expect(lsEmpty.hidden).toBe(true);
    (lsFade.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(lsUl.kids).toHaveLength(0);
    expect(lsFade.parentNode).toBeNull();
    expect(lsUl.style.minHeight).toBe("");
    expect(lsEmpty.hidden).toBe(false);
    runClock();
    expect(clock).toHaveLength(0);
    // 回包落在挂 .board-leave 的那一拍 rAF 之前也一样：节点留着，rAF 照常挂 class。 / The same when the reply
    // lands before the rAF that hangs .board-leave: the node stays and the rAF still adds the class.
    ls.draw({ todo: [], running: [], stuck: [], review: [], merged: [cd("902")] });
    ls.draw({ todo: [], running: [], stuck: [], review: [], merged: [] });
    const lsFade2 = lsUl.kids[0]!;
    expect(lsFade2.classList.contains("board-leave")).toBe(false);
    softDraw(ls, { todo: [], running: [], stuck: [], review: [], merged: [] });
    expect(lsUl.kids).toEqual([lsFade2]);
    expect(lsUl.style.minHeight).toBe("50px");
    flushRaf();
    expect(lsFade2.classList.contains("board-leave")).toBe(true);
    // 这一段走 450ms 兜底计时器收尾（transitionend 没来）。 / This stretch finishes on the 450ms fallback
    // timer (no transitionend arrives).
    runClock();
    expect(lsUl.kids).toHaveLength(0);
    expect(lsUl.style.minHeight).toBe("");
    expect(lsEmpty.hidden).toBe(false);
    expect(clock).toHaveLength(0);
    // 两张卡同帧离场后来软帧（连着两帧：CI 回包之后再展开日志）：两张都留在列里，一张先收尾不清，最后一张
    // 收尾才清、空态才出现。 / Two cards leave in one frame, then soft frames (two in a row: the CI reply,
    // then a log expansion): both stay in the column, the first to finish does not clear, only the last one
    // does and only then does the empty state show.
    const ls2 = mkApi("route-board", false);
    const ls2Ul = ls2.doc.getElementById("bd-list-review");
    ls2.draw({ todo: [], running: [], stuck: [], review: [cd("1001"), cd("1002")], merged: [] });
    const ls2E = ls2Ul.kids[0]!;
    const ls2F = ls2Ul.kids[1]!;
    ls2.draw({ todo: [], running: [], stuck: [], review: [], merged: [] });
    flushRaf();
    softDraw(ls2, { todo: [], running: [], stuck: [], review: [], merged: [] });
    softDraw(ls2, { todo: [], running: [], stuck: [], review: [], merged: [] });
    expect(ls2Ul.style.minHeight).toBe("100px");
    expect(ls2Ul.kids).toEqual([ls2E, ls2F]);
    expect(ls2E.classList.contains("board-leave")).toBe(true);
    expect(ls2F.classList.contains("board-leave")).toBe(true);
    expect(ls2.doc.getElementById("bd-e-review").hidden).toBe(true);
    (ls2E.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(ls2Ul.style.minHeight).toBe("100px");
    expect(ls2Ul.kids).toEqual([ls2F]);
    expect(ls2.doc.getElementById("bd-e-review").hidden).toBe(true);
    (ls2F.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(ls2Ul.style.minHeight).toBe("");
    expect(ls2Ul.kids).toHaveLength(0);
    expect(ls2.doc.getElementById("bd-e-review").hidden).toBe(false);
    runClock();
    expect(clock).toHaveLength(0);
    // 软帧只跳过淡出中的那一个：号没过校验的卡每帧新建，它的旧节点排在淡出节点前面，照样摘掉——跳过的范围
    // 收不住（整段第 n 位之后都不摘）时列里会一帧多攒一个。 / A soft frame skips only the fading one: a card
    // whose number fails validation rebuilds every frame, and its old node — sitting ahead of the fading node —
    // still drops; were the skip any wider (nothing past slot n dropped) the column would gain one per frame.
    const ls3 = mkApi("route-board", false);
    const ls3Ul = ls3.doc.getElementById("bd-list-todo");
    const bad = { issue: "12x", title: "坏号卡", labels: [] };
    ls3.draw({ todo: [cd("1001"), bad], running: [], stuck: [], review: [], merged: [] });
    ls3.draw({ todo: [bad], running: [], stuck: [], review: [], merged: [] });
    flushRaf();
    expect(ls3Ul.kids).toHaveLength(2);
    const ls3Fade = ls3Ul.kids[1]!;
    expect(ls3Fade.getAttribute("data-issue")).toBe("1001");
    expect(ls3Fade.classList.contains("board-leave")).toBe(true);
    softDraw(ls3, { todo: [bad], running: [], stuck: [], review: [], merged: [] });
    expect(ls3Ul.kids).toHaveLength(2);
    expect(ls3Ul.kids[0]!.getAttribute("data-issue")).toBeNull();
    expect(ls3Ul.kids[1]).toBe(ls3Fade);
    expect(ls3Ul.style.minHeight).toBe("100px");
    (ls3Fade.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(ls3Ul.kids).toHaveLength(1);
    expect(ls3Fade.parentNode).toBeNull();
    expect(ls3Ul.style.minHeight).toBe("");
    runClock();
    expect(clock).toHaveLength(0);
    // ⑰（#1372，验收标准 2）：reduced-motion 下一列最后一张卡离场——不设 min-height、节点立即移除、空态立即
    // 出现。 / ⑰ (#1372, acceptance 2): the last card of a column leaves under reduced-motion — no min-height,
    // the node drops at once and the empty state shows immediately.
    const lrm = mkApi("route-board", true);
    const lrmUl = lrm.doc.getElementById("bd-list-merged");
    lrm.draw({ todo: [], running: [], stuck: [], review: [], merged: [cd("902")] });
    lrm.draw({ todo: [], running: [], stuck: [], review: [], merged: [] });
    expect("minHeight" in lrmUl.style).toBe(false);
    expect(lrmUl.kids).toHaveLength(0);
    expect(lrm.doc.getElementById("bd-e-merged").hidden).toBe(false);
    runClock();
    expect(clock).toHaveLength(0);
    expect(rafQ).toHaveLength(0);
    // ⑱（#1372 浏览器验收打回，先红后绿）：待审列两张带 PR 号的卡同一帧离场、列变空。待审 PR 集合一变，
    // renderBoard 就重拉 CI，回包（这里的 fetch 桩被拒，catch 同样重画）拿同一帧数据走软帧——真浏览器里几十
    // 毫秒内就到。淡出中途断言两张 li 都还在列里、.board-leave 与绝对定位都在，ul 保持离场前的高度、空态没
    // 出现；淡出走完 li 被移除、空态出现。进程内假 DOM 没有 CSS 引擎，「opacity 介于 0 和 1 之间」由样式锁
    // （.board-leave 把 opacity 过渡到 0、400ms）加「class 挂着、节点没摘」保证，数值只能在真浏览器里量（验收
    // 会话的事）。 / ⑱ (#1372's browser-acceptance bounce, red then green): two cards carrying PR numbers leave
    // the review column in one frame and the column empties. Any change to the review PR set makes renderBoard
    // refetch CI, and the reply (the fetch stub here rejects, the catch re-renders too) redraws the same frame
    // data as a soft frame — within tens of milliseconds in a real browser. Mid-fade assert both li's stay in
    // the column with .board-leave and the absolute position, the ul keeps the pre-leave height and the empty
    // state has not appeared; once the fade ends the li's are removed and the empty state shows. The in-process
    // fake DOM has no CSS engine, so "opacity between 0 and 1" rests on the style lock (.board-leave
    // transitions opacity to 0 over 400ms) plus "the class is on and the node is not detached"; the numeric
    // values can only be measured in a real browser (the verify session's job).
    const lci = mkApi("route-board", false, true);
    const lciUl = lci.doc.getElementById("bd-list-review");
    const rcd = (issue: string, pr: string): Record<string, unknown> => ({ issue: issue, title: "待审卡" + issue, labels: [], pr: pr });
    lci.draw({ todo: [], running: [], stuck: [], review: [rcd("1001", "1042"), rcd("959", "1043")], merged: [] });
    // 首帧进路由那一次 CI 拉取先让它落定，下一帧重拉的回包才是落在淡出中途的那一个。 / Let the route-entry
    // CI fetch of the first frame settle first, so the refetch reply of the next frame is the one landing
    // mid-fade.
    await new Promise((r) => setTimeout(r, 0));
    const lciA = lciUl.kids[0]!;
    const lciB = lciUl.kids[1]!;
    expect("minHeight" in lciUl.style).toBe(false);
    lci.draw({ todo: [], running: [], stuck: [], review: [], merged: [] });
    flushRaf();
    expect(lciUl.style.minHeight).toBe("100px");
    expect(consoleStyle()).toContain(".board-leave { opacity:0; transition:opacity 400ms ease-out, transform 400ms ease-out; }");
    // CI 回包的软帧落在淡出中途：微任务跑完后两张 li 都还在、class 与绝对定位都在，列高与空态都没动。
    // / The CI reply's soft frame lands mid-fade: with the microtasks drained both li's are still there with
    // the class and the absolute position, the column height and the empty state untouched.
    await new Promise((r) => setTimeout(r, 0));
    expect(lciUl.style.minHeight).toBe("100px");
    // 离场节点按议题号升序挂回列尾（boardPool 的整数键次序），DOM 先后不是约定，只断言两张都在。 / The leaving
    // nodes re-append in ascending issue-number order (boardPool's integer-key order); their DOM order is no
    // contract, so only assert both are there.
    expect(lciUl.kids).toHaveLength(2);
    expect(lciUl.kids).toEqual(expect.arrayContaining([lciA, lciB]));
    expect(lciA.classList.contains("board-leave")).toBe(true);
    expect(lciB.classList.contains("board-leave")).toBe(true);
    expect(lciA.style.position).toBe("absolute");
    expect(lciB.style.position).toBe("absolute");
    expect(lci.doc.getElementById("bd-e-review").hidden).toBe(true);
    // 结束：两张各自 transitionend 收尾，最后一张之后 li 全部移除、min-height 清空、空态出现。
    // / The end: each finishes on its own transitionend; after the last one the li's are all removed, the
    // min-height clears and the empty state shows.
    (lciA.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(lciUl.style.minHeight).toBe("100px");
    expect(lciUl.kids).toEqual([lciB]);
    expect(lci.doc.getElementById("bd-e-review").hidden).toBe(true);
    (lciB.listeners["transitionend"]?.[0] as ((ev?: { animationName?: string }) => void) | undefined)?.();
    expect(lciUl.style.minHeight).toBe("");
    expect(lciUl.kids).toHaveLength(0);
    expect(lciA.parentNode).toBeNull();
    expect(lciB.parentNode).toBeNull();
    expect(lci.doc.getElementById("bd-e-review").hidden).toBe(false);
    expect(lci.doc.getElementById("bd-e-review").textContent).toBe("没有等你评审的 PR");
    runClock();
    expect(clock).toHaveLength(0);
    expect(rafQ).toHaveLength(0);
  });

  // —— 看板规则卡渲染（#1342）：renderRules 照入参画（纯函数，DOM 全靠假 document）——全五条五个 li（路径
  // 逐条进子列表、标签按原文进文字）；缺 protected 与 browser 只剩三条；拉取失败（null、非数组、条目 kind
  // 全认不出）三种输入都亮失败提示、列表为空，绝不冒充「没有规则」；一条 kind 认不出或字段不合格只跳那一
  // 条；含 <b> 的标签按原文进 textContent（不拼 HTML）。
  // —— The board rules card's rendering (#1342): renderRules draws off its argument (a pure function, the DOM
  // entirely faked) — all five entries make five li (paths one per item into a sub-list, the label verbatim into
  // the text); without protected and browser only three remain; fetch failure (null, a non-array, entries whose
  // kinds are all unrecognized) lights the failure note with an empty list for all three inputs, never posing as
  // "no rules"; one unrecognized kind or bad field shape skips that entry alone; a label carrying <b> lands in
  // textContent verbatim (no HTML concatenation).
  it("看板规则卡渲染（#1342）：renderRules 全五条画五句、缺条目少画、失败亮「规则读取失败」且列表为空、认不出的条目跳过、文字只用 textContent", () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    class FakeEl {
      kids: FakeEl[] = [];
      tag = "";
      #text = "";
      title = "";
      className = "";
      hidden = false;
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.kids = [];
        this.#text = v;
      }
      appendChild(c: FakeEl): void {
        this.kids.push(c);
      }
    }
    const mkDoc = (els: Map<string, FakeEl>) => ({
      getElementById: (id: string): FakeEl => {
        let e = els.get(id);
        if (!e) {
          e = new FakeEl();
          els.set(id, e);
        }
        return e;
      },
      createElement: (tag: string): FakeEl => {
        const e = new FakeEl();
        e.tag = tag;
        return e;
      },
    });
    // BD 只注入 rules 包（renderRules 只读它；regex 是 #1366 的「正则」标记文字）。 / BD carries the rules
    // bundle only (all renderRules reads; regex is #1366's "regex" mark text).
    const BD = {
      rules: {
        h: "放行规则",
        protected: "受保护路径（这些文件的改动要人看过）：",
        humanMerge: "带 {label} 标签的 PR 要人合并",
        browser: "页面改动要过浏览器验收",
        parallel: "最多同时 {n} 张票",
        onePr: "每张票一个 PR",
        regex: "正则",
        fail: "规则读取失败",
        note: "控制台每次刷新重读配置，正在跑的控制进程要重启才用新配置。",
      },
    };
    const mkApi = (): { doc: ReturnType<typeof mkDoc>; renderRules: (rules: unknown) => void } => {
      const els: Map<string, FakeEl> = new Map();
      const doc = mkDoc(els);
      const api = new Function(
        "document", "BD",
        [grab("rulePath"), grab("renderRules"), grab("ruleLi")].join("\n") +
        "\nreturn { renderRules: renderRules };",
      )(doc, BD) as { renderRules: (rules: unknown) => void };
      return { doc, renderRules: api.renderRules };
    };
    const allFive = (): unknown[] => [
      { kind: "protected", paths: ["^src/trust\\.ts$", "^\\.sandcastle/config\\.[a-z]+$"] },
      { kind: "humanMerge", label: "sandcastle:human-merge" },
      { kind: "browser" },
      { kind: "parallel", n: 2 },
      { kind: "onePr" },
    ];
    // 全五条：五个 li，顺序固定；protected 的路径逐条进 li 里的子列表，标签进句子、占位符整串替换。
    // / All five: five li in the fixed order; protected's paths go one per item into the li's sub-list, the
    // label into the sentence with the placeholder swapped whole.
    const full = mkApi();
    full.renderRules(allFive());
    const list = full.doc.getElementById("bd-rules-list");
    expect(list.kids).toHaveLength(5);
    expect(full.doc.getElementById("bd-rules-title").textContent).toBe("放行规则");
    expect(full.doc.getElementById("bd-rules-note").textContent).toBe(BD.rules.note);
    expect(full.doc.getElementById("bd-rules-fail").hidden).toBe(true);
    const texts = list.kids.map((li) => li.textContent);
    expect(texts[0]).toBe(BD.rules.protected);
    expect(texts[0]).not.toContain("sandcastle:human-merge");
    expect(list.kids[0]!.kids[0]!.tag).toBe("ul");
    // 子列表写路径写法（#1366）：去掉首尾 ^ $、\. 还原成 .；title 留正则原文；带 [a-z]+ 的第二条带「正则」
    // 标记，第一条不带。 / The sub-list shows path notation (#1366): the leading ^ and trailing $ gone, \. back
    // to .; title keeps the regex source; the second entry, carrying [a-z]+, wears the "regex" mark, the first
    // wears none.
    const sub = list.kids[0]!.kids[0]!.kids;
    expect(sub.map((p) => p.textContent)).toEqual(["src/trust.ts", ".sandcastle/config.[a-z]+"]);
    expect(sub.map((p) => p.title)).toEqual(["^src/trust\\.ts$", "^\\.sandcastle/config\\.[a-z]+$"]);
    expect(sub[0]!.kids).toHaveLength(0);
    expect(sub[1]!.kids.map((m) => [m.tag, m.className, m.textContent])).toEqual([["span", "board-rules-re", "正则"]]);
    expect(texts[1]).toBe("带 sandcastle:human-merge 标签的 PR 要人合并");
    expect(texts[2]).toBe(BD.rules.browser);
    expect(texts[3]).toBe("最多同时 2 张票");
    expect(texts[4]).toBe(BD.rules.onePr);
    // 缺 protected 与 browser：只剩 humanMerge / parallel / onePr 三条。 / Without protected and browser: only
    // the humanMerge / parallel / onePr three remain.
    const fewer = mkApi();
    fewer.renderRules([allFive()[1], allFive()[3], allFive()[4]]);
    expect(fewer.doc.getElementById("bd-rules-list").kids).toHaveLength(3);
    expect(fewer.doc.getElementById("bd-rules-fail").hidden).toBe(true);
    // 失败三种（null、非数组、kind 全认不出）：失败提示亮起带文案、列表清空——绝不冒充「没有规则」。
    // / Three failures (null, a non-array, all kinds unrecognized): the failure note lights with its copy and
    // the list empties — never posing as "no rules".
    const listTexts = (m: ReturnType<typeof mkApi>): string[] => m.doc.getElementById("bd-rules-list").kids.map((li) => li.textContent);
    for (const broken of [null, { no: "array" }, [{ kind: "mystery" }, 42]]) {
      const failed = mkApi();
      failed.renderRules(broken);
      const failEl = failed.doc.getElementById("bd-rules-fail");
      expect(failEl.hidden, JSON.stringify(broken)).toBe(false);
      expect(failEl.textContent, JSON.stringify(broken)).toBe("规则读取失败");
      expect(listTexts(failed), JSON.stringify(broken)).toEqual([]);
    }
    // 先失败再成功：失败提示收起，列表照常画（每次画都全量重建）。 / Failed then successful: the failure note
    // tucks away and the list draws as usual (every draw rebuilds whole).
    const recover = mkApi();
    recover.renderRules(null);
    expect(recover.doc.getElementById("bd-rules-fail").hidden).toBe(false);
    recover.renderRules(allFive());
    expect(recover.doc.getElementById("bd-rules-fail").hidden).toBe(true);
    expect(recover.doc.getElementById("bd-rules-list").kids).toHaveLength(5);
    // 认不出的条目只跳那一条：五条里 parallel 的 n 不合格（0、小数、字符串），其余四条照画。
    // / An unrecognized entry skips alone: of five, parallel's n is bad (0, fractional, a string) and the other
    // four draw as usual.
    for (const badN of [0, 1.5, "2"]) {
      const mixed = mkApi();
      const five = allFive() as Record<string, unknown>[];
      (five[3] as Record<string, unknown>).n = badN;
      mixed.renderRules(five);
      expect(mixed.doc.getElementById("bd-rules-list").kids, String(badN)).toHaveLength(4);
      expect(listTexts(mixed)).not.toContain("最多同时 2 张票");
    }
    // protected 的 paths 空数组 / 带非字符串项、humanMerge 的 label 空串：整条跳过。 / protected with an empty
    // paths or a non-string item, humanMerge with an empty label: the whole entry skips.
    const skipProtected = mkApi();
    skipProtected.renderRules([{ kind: "protected", paths: [] }, { kind: "onePr" }]);
    expect(skipProtected.doc.getElementById("bd-rules-list").kids).toHaveLength(1);
    const skipBadPath = mkApi();
    skipBadPath.renderRules([{ kind: "protected", paths: ["^ok$", 7] }, { kind: "onePr" }]);
    expect(skipBadPath.doc.getElementById("bd-rules-list").kids).toHaveLength(1);
    const skipLabel = mkApi();
    skipLabel.renderRules([{ kind: "humanMerge", label: "" }, { kind: "onePr" }]);
    expect(skipLabel.doc.getElementById("bd-rules-list").kids).toHaveLength(1);
    // 含 <b> 的标签按原文进 textContent（textContent 赋值，不拼 HTML）。 / A label carrying <b> lands in
    // textContent verbatim (a textContent assignment, no HTML concatenation).
    const evil = mkApi();
    evil.renderRules([{ kind: "humanMerge", label: "<b>human</b><script>alert(1)</script>" }]);
    expect(listTexts(evil)).toEqual(["带 <b>human</b><script>alert(1)</script> 标签的 PR 要人合并"]);
    expect(evil.doc.getElementById("bd-rules-list").kids[0]!.kids).toHaveLength(0);
  });

  // —— The rules card's path notation (#1366): rulePath turns a regex source into path notation (a pure
  // function, scanning character by character) — the leading ^ and the trailing $ drop, \. and \/ restore to .
  // and /, a paired, unnested (a|b) group stays; any other metacharacter left over marks the entry as a regex
  // while the converted text still shows (the source goes only into title). renderRules writes the converted
  // text into the sub-list, keeps the source in title and hangs the small "regex" mark on a marked entry alone;
  // the server's clipping mark "…" is no metacharacter, a clipped half group is.
  it("看板规则卡路径写法（#1366）：rulePath 去首尾定位符、\\. 与 \\/ 还原成路径、成对不嵌套的 (a|b) 分组保留、其余元字符判为正则；renderRules 子列表写转换后文本、title 留原文、只有判为正则的条目带「正则」标记", () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    type Shown = { text: string; re: boolean };
    const rulePath = new Function("return " + grab("rulePath"))() as (src: string) => Shown;
    const cases: [string, string, boolean][] = [
      // 普通路径。 / A plain path.
      ["^src/trust\\.ts$", "src/trust.ts", false],
      // 带分组的路径。 / A grouped path.
      ["^\\.sandcastle/(PROJECT\\.md|config\\.md)$", ".sandcastle/(PROJECT.md|config.md)", false],
      // \/: 本仓库真实 protectedPaths 的写法，按 / 显示。 / \/: this repo's real protectedPaths spelling, shown as /.
      ["^src\\/forges\\/(github|gitlab)\\.ts$", "src/forges/(github|gitlab).ts", false],
      // 没有定位符、只有一头：有哪头去哪头。 / No anchors, or one end only: whichever anchor is there goes.
      ["src/trust\\.ts", "src/trust.ts", false],
      ["^src/trust\\.ts", "src/trust.ts", false],
      ["src/trust\\.ts$", "src/trust.ts", false],
      // 带其他元字符：字符类与量词、\d、未转义的 .、*、?、{}。 / Other metacharacters: a character class with a
      // quantifier, \d, an unescaped ., *, ?, {}.
      ["^\\.sandcastle/(PROJECT\\.md|config\\.[a-z]+)$", ".sandcastle/(PROJECT.md|config.[a-z]+)", true],
      ["^logs\\/run-\\d+\\.txt$", "logs/run-\\d+.txt", true],
      ["^src/.+\\.ts$", "src/.+.ts", true],
      ["^docs/**/README\\.md$", "docs/**/README.md", true],
      ["^src/card_?\\.ts$", "src/card_?.ts", true],
      ["^a{2,}\\.ts$", "a{2,}.ts", true],
      // 分组之外（或不成对）的括号与 |、以 ? 开头的分组、嵌套分组、中间的 ^ $。 / Parens and | outside a
      // (well-formed) group, a group opening with ?, a nested group, anchors in the middle.
      ["^src/a|b\\.ts$", "src/a|b.ts", true],
      ["^src/(a)\\.ts|^docs/(b)\\.md$", "src/(a).ts|^docs/(b).md", true],
      ["^src/(?:a|b)\\.ts$", "src/(?:a|b).ts", true],
      ["^src/a)\\.ts$", "src/a).ts", true],
      ["^src/(a\\.ts$", "src/(a.ts", true],
      ["^src/((a|b)|c)\\.ts$", "src/((a|b)|c).ts", true],
      ["^a$b^c$", "a$b^c", true],
      // 其他反斜杠转义（\s、\1、\u…、\\）与孤立的 \。 / Other backslash escapes (\s, \1, \u…, \\) and a lone \.
      ["^src/a\\s b\\.ts$", "src/a\\s b.ts", true],
      ["^(a|b)\\1\\.ts$", "(a|b)\\1.ts", true],
      ["^\\u00e9\\.ts$", "\\u00e9.ts", true],
      ["^src/a\\\\.b\\.ts$", "src/a\\\\.b.ts", true],
      ["^src/a\\", "src/a\\", true],
      // 服务端截断补的「…」不是元字符：截断的普通路径不判正则，截出的半分组括号不成对、判正则（安全方向）。
      // The server's clipping mark "…" is no metacharacter: a clipped plain path isn't a regex, a clipped half
      // group's parens don't pair and it is (the safe direction).
      ["^src/trust\\.ts…", "src/trust.ts…", false],
      ["^\\.sandcastle/(PROJECT\\.md|config\\.md|…", ".sandcastle/(PROJECT.md|config.md|…", true],
      // 只有定位符：转换后没字可显示，退回原文并判正则（不画空条目）。 / Anchors only: nothing converted to
      // show, so the source comes back as a regex (no empty bullet).
      ["^$", "^$", true],
      ["^", "^", true],
      ["", "", false],
      // 控制字符与非 ASCII 字符不是元字符，原样过（只进 textContent 与 title）。 / Control characters and
      // non-ASCII characters are no metacharacters and pass through (into textContent and title only).
      ["^src/a\tb\u202ecé\\.ts$", "src/a\tb\u202ecé.ts", false],
      // LF、CR 各一条；超长串（服务端截到 200 码点，页面函数自己不设上限）去尾定位符后原样过。 / One each
      // with LF and with CR; an overlong string (the server clips at 200 code points, the page function sets no
      // limit of its own) passes through minus the anchors.
      ["^src/a\nb\\.ts$", "src/a\nb.ts", false],
      ["^src/a\rb\\.ts$", "src/a\rb.ts", false],
      ["^" + "a".repeat(5000) + "\\.ts$", "a".repeat(5000) + ".ts", false],
    ];
    for (const [src, text, re] of cases) {
      expect(rulePath(src), JSON.stringify(src)).toEqual({ text, re });
    }
    // 演示数据（test/console-demo.ts 的 demoRules）就是验收标准里的两条。 / The demo data (demoRules in
    // test/console-demo.ts) is exactly the acceptance criteria's two entries.
    expect(demoRules[0]).toEqual({ kind: "protected", paths: ["^\\.sandcastle/(PROJECT\\.md|config\\.[a-z]+)$", "^src/trust\\.ts$"] });
    class FakeEl {
      kids: FakeEl[] = [];
      tag = "";
      #text = "";
      title = "";
      className = "";
      hidden = false;
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.kids = [];
        this.#text = v;
      }
      appendChild(c: FakeEl): void {
        this.kids.push(c);
      }
    }
    // 画一次规则卡，回列表的 li（标记文字由 regex 给，照 BD.rules.regex 的取法）。 / Draws the rules card once
    // and returns the list's li (the mark text arrives as regex, the way BD.rules.regex does).
    const draw = (regex: string, rules: unknown): FakeEl[] => {
      const els = new Map<string, FakeEl>();
      const mk = (tag: string): FakeEl => {
        const e = new FakeEl();
        e.tag = tag;
        return e;
      };
      const document = {
        getElementById: (id: string): FakeEl => {
          let e = els.get(id);
          if (!e) {
            e = mk("");
            els.set(id, e);
          }
          return e;
        },
        createElement: mk,
      };
      const BD = { rules: { h: "放行规则", protected: "受保护路径：", humanMerge: "{label}", browser: "b", parallel: "{n}", onePr: "o", regex, fail: "规则读取失败", note: "n" } };
      const renderRules = new Function(
        "document", "BD",
        [grab("rulePath"), grab("renderRules"), grab("ruleLi")].join("\n") + "\nreturn renderRules;",
      )(document, BD) as (rules: unknown) => void;
      renderRules(rules);
      return els.get("bd-rules-list")?.kids ?? [];
    };
    // 演示两条走 renderRules：子 li 的文字是路径写法、title 是正则原文；带 [a-z]+ 的第一条挂一个「正则」标记
    // （span.board-rules-re），第二条没有。 / The demo's two entries through renderRules: each sub li's text is
    // path notation and its title the regex source; the first, carrying [a-z]+, hangs one "regex" mark
    // (span.board-rules-re), the second none.
    const [zh] = draw("正则", demoRules);
    const items = zh!.kids[0]!.kids;
    expect(items.map((p) => p.textContent)).toEqual([".sandcastle/(PROJECT.md|config.[a-z]+)", "src/trust.ts"]);
    expect(items.map((p) => p.title)).toEqual(["^\\.sandcastle/(PROJECT\\.md|config\\.[a-z]+)$", "^src/trust\\.ts$"]);
    expect(items[0]!.kids.map((m) => [m.tag, m.className, m.textContent])).toEqual([["span", "board-rules-re", "正则"]]);
    expect(items[1]!.kids).toEqual([]);
    // 英文页面的标记文字。 / The mark's text on the English page.
    const [en] = draw("regex", demoRules);
    expect(en!.kids[0]!.kids[0]!.kids[0]!.textContent).toBe("regex");
    // 路径里的 HTML 与引号只进 textContent 与 title，不生出元素（ADR 0020）。 / HTML and quotes inside a path
    // reach textContent and title only, spawning no elements (ADR 0020).
    const [html] = draw("正则", [{ kind: "protected", paths: ["^<img src=x onerror=\"alert(1)\">\\.ts$"] }]);
    const only = html!.kids[0]!.kids;
    expect(only).toHaveLength(1);
    expect(only[0]!.textContent).toBe('<img src=x onerror="alert(1)">.ts');
    expect(only[0]!.title).toBe('^<img src=x onerror="alert(1)">\\.ts$');
    expect(only[0]!.kids).toEqual([]);
    // 标记的样式：小号字（12px——页面最小字号，时间线用例锁了不出 10px / 11px）、muted、细描边、左边留空隙、
    // 不折行。 / The mark's style: small type (12px — the page's floor, the timeline case locks out 10px / 11px),
    // muted, a thin border, a gap on the left, never wrapping.
    const re = consoleStyle().split("\n").find((l) => l.startsWith(".board-rules-re {")) ?? "";
    expect(re).toContain("font-size:12px");
    expect(re).toContain("var(--muted)");
    expect(re).toContain("border:1px solid var(--border)");
    expect(re).toContain("margin-left:6px");
    expect(re).toContain("white-space:nowrap");
    // 文案包接上隐藏 span（页面脚本取 BD.rules.regex）。 / The copy bundle wires the hidden span (the page
    // script reads BD.rules.regex).
    expect(page).toContain('regex: label("bd-rule-regex")');
  });

  it("项目经验规则区块渲染（#1331）：renderLessons 画候选文本 / 议题号 / 次数与三钮、规则删除钮、id 为 null 无删除、overLimit 与两种 error 提示、空态与坏快照不抛", () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    class FakeEl {
      kids: FakeEl[] = [];
      tag = "";
      #text = "";
      className = "";
      hidden = false;
      disabled = false;
      #attrs = new Map<string, string>();
      get textContent(): string {
        return this.#text;
      }
      set textContent(v: string) {
        this.kids = [];
        this.#text = v;
      }
      appendChild(c: FakeEl): void {
        this.kids.push(c);
      }
      setAttribute(k: string, v: string): void {
        this.#attrs.set(k, v);
      }
      getAttribute(k: string): string | null {
        return this.#attrs.get(k) ?? null;
      }
    }
    const mkDoc = (els: Map<string, FakeEl>) => ({
      getElementById: (id: string): FakeEl => {
        let e = els.get(id);
        if (!e) {
          e = new FakeEl();
          els.set(id, e);
        }
        return e;
      },
      createElement: (tag: string): FakeEl => {
        const e = new FakeEl();
        e.tag = tag;
        return e;
      },
    });
    const LX = {
      title: "项目经验规则",
      pendingH: "待批准的候选",
      rulesH: "已生效规则",
      pendingEmpty: "没有待批准的候选。",
      rulesEmpty: "还没有已生效规则。",
      adopt: "采纳",
      adoptEdit: "修改后采纳",
      reject: "驳回",
      del: "删除",
      over: "规则总长超过上限，已截断，请精简。",
      errCorrupt: "经验规则文件读不出结构，暂不显示；先手工修好 .sandcastle 下的两份文件再操作。",
      errUnreadable: "经验规则文件读不了，暂不显示。",
      count: "出现 {n} 次",
      countOne: "出现一次",
      agentText: "文本来自 agent 输出，建议改写后再采纳",
    };
    // opButton 与两个行构造函数从页面切片取出（真函数，busy 查 actBusy），renderLessons 连同它们一起在沙箱里跑。
    // / opButton and the two row builders are sliced out of the page (real ones, busy consulting actBusy);
    // renderLessons runs in the sandbox together with them.
    type LessonsApi = { renderLessons(snap: Record<string, unknown>): void };
    const mkApi = (): { doc: ReturnType<typeof mkDoc>; api: LessonsApi } => {
      const els: Map<string, FakeEl> = new Map();
      const doc = mkDoc(els);
      const api = new Function(
        "document", "LX", "BD", "ACT", "actBusy",
        [grab("opButton"), grab("lessonCandItem"), grab("lessonRuleItem"), grab("renderLessons")].join("\n") + "\nreturn { renderLessons: renderLessons };",
      )(doc, LX, { sep: "、" }, { busy: "处理中" }, {}) as LessonsApi;
      return { doc, api };
    };
    const main = mkApi();
    const api = main.api;
    const doc = main.doc;
    // 有候选有规则：候选行画文本、议题号（#12、#13）与次数，三钮齐全；规则行带删除钮，id 为 null（手写行）
    // 只有文本没有删除——删手写规则请直接编辑 lessons.md（ADR 0021）。 / With a candidate and a rule: the
    // candidate row draws text, issue numbers (#12, #13) and the count with all three buttons; a rule row carries
    // delete, while an id-null (hand-written) one is text only — a hand-written rule is deleted by editing
    // lessons.md (ADR 0021).
    api.renderLessons({
      lessons: {
        candidates: [{ id: "a1b2c3d4e5f6", text: "提交前先跑通测试", issues: ["12", "13"], count: 2 }],
        rules: [{ id: "0aa0bb0cc0dd", text: "评审打回先补测试" }, { id: null, text: "手写的规则" }],
        overLimit: true,
        error: null,
      },
    });
    const t = (id: string): string => doc.getElementById(id).textContent;
    expect(t("lx-heading")).toBe("项目经验规则");
    expect(doc.getElementById("lx-over").hidden).toBe(false);
    expect(t("lx-over")).toBe(LX.over);
    expect(doc.getElementById("lx-error").hidden).toBe(true);
    const cand = doc.getElementById("lx-cand-list").kids[0]!;
    expect(cand.className).toBe("lx-item");
    expect(cand.kids[0]?.textContent).toBe("提交前先跑通测试");
    expect(cand.kids[1]?.textContent).toBe("#12、#13、出现 2 次");
    // meta 下、三钮之上有一行提示（#1399）：文本来自 agent 输出，建议改写后再采纳；提示是单独的 class，不挂在
    // meta 上。 / Between the meta line and the three buttons sits the hint (#1399): the text comes from agent
    // output — consider editing before adopting; it carries its own class, never the meta's.
    expect(cand.kids[2]?.className).toBe("lx-hint");
    expect(cand.kids[2]?.textContent).toBe("文本来自 agent 输出，建议改写后再采纳");
    expect(cand.kids[1]?.className).toBe("lx-meta");
    // 次数为 1 走单数文案（英文 "seen once"，不是 "seen 1 times"）。 / A count of 1 takes the singular copy
    // (English "seen once", not "seen 1 times").
    const one = mkApi();
    one.api.renderLessons({ lessons: { candidates: [{ id: "b1b2c3d4e5f6", text: "x", issues: ["7"], count: 1 }], rules: [], overLimit: false, error: null } });
    expect(one.doc.getElementById("lx-cand-list").kids[0]?.kids[1]?.textContent).toBe("#7、出现一次");
    // meta 整段省略的候选（没有议题号、没有次数）：文本下面照样是这一行提示（文本总来自 agent 输出）。 / A
    // candidate whose meta is omitted entirely (no issue numbers, no count) still gets the hint right under its text
    // (the text always comes from agent output).
    const bare = mkApi();
    bare.api.renderLessons({ lessons: { candidates: [{ id: "c1b2c3d4e5f6", text: "y" }, { id: "../evil", text: "z" }], rules: [], overLimit: false, error: null } });
    const bareKids = bare.doc.getElementById("lx-cand-list").kids;
    expect(bareKids.map((k) => k.className)).toEqual(["lx-item", "lx-item"]);
    expect(bareKids[0]?.kids.map((k) => k.className)).toEqual(["lx-text", "lx-hint", "lx-ops"]);
    expect(bareKids[0]?.kids[1]?.textContent).toBe("文本来自 agent 输出，建议改写后再采纳");
    expect(bareKids[1]?.kids.map((k) => k.className)).toEqual(["lx-text", "lx-hint"]);
    const candBtns = cand.kids[3]?.kids ?? [];
    expect(candBtns.map((b) => b.textContent)).toEqual(["采纳", "修改后采纳", "驳回"]);
    // 候选行上写 data-lx-id（弹窗关闭后按它把焦点还回本行）。 / A candidate row carries data-lx-id (the dialog's
    // close uses it to hand focus back to the row).
    expect(cand.getAttribute("data-lx-id")).toBe("a1b2c3d4e5f6");
    const rules = doc.getElementById("lx-rule-list").kids;
    expect(rules).toHaveLength(2);
    expect(rules[0]?.kids[0]?.textContent).toBe("评审打回先补测试");
    expect(rules[0]?.kids[1]?.kids.map((b) => b.textContent)).toEqual(["删除"]);
    expect(rules[1]?.kids[0]?.textContent).toBe("手写的规则");
    expect(rules[1]?.kids).toHaveLength(1);
    // 手写规则行不带 data-lx-id（没有操作钮、也没有要还的焦点）。 / A hand-written rule's row carries no
    // data-lx-id (no action buttons, no focus to hand back).
    expect(rules[1]?.getAttribute("data-lx-id")).toBeNull();
    // 空列表与无提示：overLimit 为假藏超长行、两组各亮空态。 / Empty lists and no notes: a false overLimit
    // hides the over line, both groups light their empty states.
    api.renderLessons({ lessons: { candidates: [], rules: [], overLimit: false, error: null } });
    expect(doc.getElementById("lx-over").hidden).toBe(true);
    expect(doc.getElementById("lx-cand-empty").hidden).toBe(false);
    expect(t("lx-cand-empty")).toBe("没有待批准的候选。");
    expect(doc.getElementById("lx-rule-empty").hidden).toBe(false);
    expect(t("lx-rule-empty")).toBe("还没有已生效规则。");
    expect(doc.getElementById("lx-cand-list").kids).toEqual([]);
    // 两种读失败各亮自己的提示（fail-closed：不当成空列表静默）。 / Each read failure lights its own note
    // (fail-closed: never read silently as an empty list).
    api.renderLessons({ lessons: { candidates: [], rules: [], overLimit: false, error: "corrupt" } });
    expect(doc.getElementById("lx-error").hidden).toBe(false);
    expect(t("lx-error")).toBe(LX.errCorrupt);
    api.renderLessons({ lessons: { candidates: [], rules: [], overLimit: false, error: "unreadable" } });
    expect(t("lx-error")).toBe(LX.errUnreadable);
    // 坏快照（老服务端没有 lessons 字段、candidates 不是数组、id / count 形状不对）不抛、当空画。
    // / A bad snapshot (an older server without lessons, candidates not an array, a malformed id / count)
    // doesn't throw and draws as empty.
    expect(() => api.renderLessons({})).not.toThrow();
    expect(() => api.renderLessons({ lessons: { candidates: "nope", rules: 3, overLimit: "yes", error: 1 } })).not.toThrow();
    const bad = mkApi();
    bad.api.renderLessons({ lessons: { candidates: [{ id: "../evil", text: 5, issues: "12", count: "many" }], rules: [{ id: 7 }], overLimit: true, error: null } });
    expect(bad.doc.getElementById("lx-cand-list").kids[0]?.kids[0]?.textContent).toBe("");
    // 文本下面只有那一行提示（#1399）：没有 meta（议题号 / 次数形状不对）、id 不合法没有操作钮。 / Under the text
    // only the hint (#1399): no meta (a malformed issues / count) and no buttons (an invalid id).
    expect(bad.doc.getElementById("lx-cand-list").kids[0]?.kids.map((k) => k.className)).toEqual(["lx-text", "lx-hint"]);
    expect(bad.doc.getElementById("lx-rule-list").kids[0]?.kids[0]?.textContent).toBe("");
    expect(bad.doc.getElementById("lx-rule-list").kids[0]?.kids).toHaveLength(1);
  });

  // #1349：留 PR 原因按界面语言只显示一种。boardLeftText 用 new Function 从页面切片抠出来直接调用（照上面
  // #1303 的写法），渲染用例走 mkApi 画整卡。
  // #1349: the left-PR reason shows one form per the interface language. boardLeftText is sliced out of the page
  // with new Function and called directly (following #1303's approach above); the render cases draw whole cards
  // through mkApi.
  it("看板留 PR 原因按界面语言只显示一种（#1349）：原因码映射、双语句拆一半、无法拆分原样", () => {
    const page = consolePage();
    const grab = (name: string) => {
      const s = page.indexOf("function " + name + "(");
      expect(s, name).toBeGreaterThan(0);
      return page.slice(s, page.indexOf("\n}", s) + 3);
    };
    const boardLeftText = new Function("return " + grab("boardLeftText"))() as (reason: unknown, code: unknown, lang: unknown, map: unknown) => string;
    const dual = "autoMerge 关着，留给人合并 / autoMerge off, left to a human merge";
    const map = { autoMergeOff: "autoMerge 关着，留给人合并" };
    // 原因码映射：有码时中文、英文界面都用服务端定好的映射文案（同一份页面按终端语言渲染成对应文案，页面按码取）。
    // / Code mapping: with a code both the Chinese and English interfaces read the server's mapped copy (the page
    // renders one of them per the terminal language; the page picks by the code).
    expect(boardLeftText(dual, "autoMergeOff", "zh", map)).toBe("autoMerge 关着，留给人合并");
    expect(boardLeftText(dual, "autoMergeOff", "en", { autoMergeOff: "autoMerge off, left to a human merge" })).toBe("autoMerge off, left to a human merge");
    // 码认不出（页面没这个词）、映射文案为空或 map 不是对象：退回双语句拆分。 / An unrecognized code (the page
    // lacks that entry), an empty mapped text or a non-object map fall back to the dual-sentence split.
    expect(boardLeftText(dual, "mergeConflict", "zh", map)).toBe("autoMerge 关着，留给人合并");
    expect(boardLeftText(dual, "autoMergeOff", "zh", { autoMergeOff: "" })).toBe("autoMerge 关着，留给人合并");
    expect(boardLeftText(dual, "autoMergeOff", "zh", null)).toBe("autoMerge 关着，留给人合并");
    // 双语句拆分：zh 取前半、en 取后半，两半 trim。 / The dual sentence splits: zh takes the front half, en the
    // back half, both trimmed.
    expect(boardLeftText(dual, undefined, "zh", map)).toBe("autoMerge 关着，留给人合并");
    expect(boardLeftText(dual, undefined, "en", map)).toBe("autoMerge off, left to a human merge");
    expect(boardLeftText("  合并冲突留给人 / merge conflict left to a human  ", undefined, "zh", map)).toBe("合并冲突留给人");
    expect(boardLeftText("  合并冲突留给人 / merge conflict left to a human  ", undefined, "en", map)).toBe("merge conflict left to a human");
    expect(boardLeftText(dual, undefined, "en", map)).not.toContain(" / ");
    // 无法拆分原样：没有分隔符、多于一个分隔符（含路径的单语原因）、一半为空、reason 不是字符串回空。
    // / Unsplittable reasons stay as-is: no separator, more than one (a monolingual reason with a path), an empty
    // half; a non-string reason reads "".
    expect(boardLeftText("合并冲突留给人", undefined, "zh", map)).toBe("合并冲突留给人");
    expect(boardLeftText("路径 a / b / c 都要人确认", undefined, "zh", map)).toBe("路径 a / b / c 都要人确认");
    expect(boardLeftText(" / ", undefined, "zh", map)).toBe(" / ");
    expect(boardLeftText("前半 / ", undefined, "zh", map)).toBe("前半 / ");
    expect(boardLeftText(" / 后半", undefined, "en", map)).toBe(" / 后半");
    expect(boardLeftText(undefined, undefined, "zh", map)).toBe("");
    expect(boardLeftText(42, undefined, "zh", map)).toBe("");
  });

  it("startConsole 的 maxParallel 进 SSE 首帧快照：传 3 带 3，不传为 null（#1005 验收标准 2）", async () => {
    const withMax = await startConsole({ root: tempDir(), port: 0, maxParallel: 3 });
    servers.push(withMax);
    const chunk = await firstChunk(await fetch(`http://127.0.0.1:${withMax.port}/events`, { headers: { cookie: await cookieFor(withMax) } }));
    expect((JSON.parse(chunk.slice("data: ".length)) as { maxParallel: number | null }).maxParallel).toBe(3);
    // 不传：null（页面显示 —）。 / Without it: null (the page shows —).
    const plain = await started();
    const plainChunk = await firstChunk(await fetch(`http://127.0.0.1:${plain.port}/events`, { headers: { cookie: await cookieFor(plain) } }));
    expect((JSON.parse(plainChunk.slice("data: ".length)) as { maxParallel: number | null }).maxParallel).toBeNull();
  });

  it("/api/infra 不把遗留交付算在跑（#1161）：owner 记着已失效控制器的交付滤出 running、当前持有者的照常计数，owner 原串不出现在响应里", async () => {
    const root = tempDir();
    // 真探测下的有效租约：本进程的 pid 与主机名（owner 照 leaseOwner 口径拼，租约没写 procStart 就是 host:pid）。
    // / A valid lease under the real probes: this process's pid and hostname (owners assembled the way leaseOwner
    // does — no procStart in the lease, so plain host:pid).
    writeLease(runLockPath(root), { pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() });
    const nowIso = new Date().toISOString();
    // 一条最小交付状态（只写状态文件校验要用的字段）。 / One minimal delivery state (only the fields the state
    // validator reads).
    const seeded = (over: Partial<DeliveryState> & Pick<DeliveryState, "issue" | "delivery" | "phase" | "resource">): DeliveryState => ({
      repo: root,
      attempt: 1,
      phaseResult: "running",
      attempts: 1,
      baseSha: "b".repeat(40),
      headSha: "a".repeat(40),
      ...over,
    });
    saveDeliveryState(root, seeded({ issue: "12", delivery: "12-20261223080000", phase: "gate", resource: { providerId: "podman", owner: `${hostname()}:99999`, heartbeatAt: nowIso } }));
    saveDeliveryState(root, seeded({ issue: "13", delivery: "13-20261223080001", phase: "implement", resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: nowIso } }));
    const c = await startConsole({ root, port: 0 });
    servers.push(c);
    const res = await fetch(`http://127.0.0.1:${c.port}/api/infra`, { headers: { cookie: await cookieFor(c) } });
    expect(res.status).toBe(200);
    const body = await res.text();
    const env = JSON.parse(body) as { running: number };
    // 只有 owner 是当前租约持有者的 #13 算在跑；owner 是已失效控制器的 #12 滤出去（一并验证 #1138 同口径）。
    // / Only #13, whose owner is the current lease holder, counts as running; #12, whose owner names a defunct
    // controller, filters out (the same rule as #1138 verified alongside).
    expect(env.running).toBe(1);
    // owner 原串不出现在响应里：遗留的与当前持有者的都不带（stripOwner + 整串脱敏兜底）。 / The raw owner strings
    // never appear in the response: neither the leftover's nor the current holder's (stripOwner plus the
    // whole-string redact backstop).
    expect(body).not.toContain(`${hostname()}:99999`);
    expect(body).not.toContain(`${hostname()}:${process.pid}`);
  });

  it("/events 推的快照整串过脱敏：.env 的秘密值经租约 host 带出也不会出现在推送里（#682 验收标准 3）", async () => {
    const root = tempDir();
    // 秘密值写在 .sandcastle/.env，租约的 host 整个就是它：不走脱敏的话，推送原文会把这个值带出去。
    // The secret sits in .sandcastle/.env and the lease's host is exactly it: without redaction the push would carry
    // the value out verbatim.
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle", ".env"), "E2E_TOKEN=sse-e2e-secret-9911\n");
    writeLease(runLockPath(root), { pid: 99999, host: "sse-e2e-secret-9911", procStart: "nope", startedAt: "2026-12-23T07:00:00.000Z", heartbeatAt: "2026-12-23T07:00:30.000Z" });
    const prev = process.cwd();
    process.chdir(root);
    try {
      // sandcastleEnv() 按进程当前目录读 .sandcastle/.env，进目录再起服务，脱敏集合里才有这个值。 / sandcastleEnv() reads .sandcastle/.env from the process cwd, so start the server from inside it for the value to join the redaction set.
      const c = await startConsole({ root, port: 0 });
      servers.push(c);
      const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie: await cookieFor(c) } });
      const chunk = await firstChunk(res);
      expect(chunk).not.toContain("sse-e2e-secret-9911");
      const snap = JSON.parse(chunk.slice("data: ".length)) as { lease: { host: string } | null };
      expect(snap.lease?.host).toBe("***");
    } finally {
      process.chdir(prev);
    }
  });

  it("SSE 客户端断开后连接被移除（推送定时器跟着清掉）", async () => {
    const c = await started();
    const cookie = await cookieFor(c);
    let seen = -1;
    await new Promise<void>((resolve) => {
      const req = request(
        { host: "127.0.0.1", port: c.port, path: "/events", headers: { host: `127.0.0.1:${c.port}`, cookie } },
        (res) => {
          res.once("data", () => {
            seen = c.sseClients();
            // 客户端主动断开：服务端 req 的 close 事件该把这条连接清出集合。 / The client hangs up: the server-side req's close event should drop this client from the set.
            req.destroy();
            resolve();
          });
        },
      );
      // 客户端自己 destroy，这边必然报错，忽略。 / The client destroys itself, so an error here is guaranteed; ignore it.
      req.on("error", () => {});
      req.end();
    });
    expect(seen).toBe(1);
    await vi.waitFor(() => expect(c.sseClients()).toBe(0), { timeout: 3000 });
  });

  it("--port 被占用时打一句提示、退出码 1，不带着堆栈崩（#682 评审）", async () => {
    setTermLanguage("en", {});
    // ui 现在建待办面板会先读项目配置：指到没有配置的空目录，loadProject 走错误面板路径，语言不被项目配置盖掉（#686）。
    // ui now loads the project config on the way to building the to-do panel: point it at an empty dir without one,
    // so loadProject lands in the error-panel path and the project config doesn't override the language (#686).
    const prevDir = process.env.SANDCASTLE_PROJECT_DIR;
    process.env.SANDCASTLE_PROJECT_DIR = tempDir();
    const c = await started();
    const { ui } = await import("../src/console/server.ts");
    const r = { out: "" };
    const err = console.error.bind(console);
    console.error = (m: string) => (r.out += m);
    // 服务没起来时已建好的待办面板要 close()，定时器不残留（#686 评审）。 / When the server fails to start, the
    // already-built to-do panel must be closed so its timer doesn't linger (#686 review).
    const cleared = vi.spyOn(globalThis, "clearInterval");
    try {
      await ui(["--port", String(c.port)], tempDir());
      expect(cleared).toHaveBeenCalled();
    } finally {
      cleared.mockRestore();
      console.error = err;
      if (prevDir === undefined) delete process.env.SANDCASTLE_PROJECT_DIR;
      else process.env.SANDCASTLE_PROJECT_DIR = prevDir;
    }
    expect(r.out).toContain("already in use");
    expect(typeof process.exitCode === "number" ? process.exitCode : 0).toBe(1);
    process.exitCode = 0;
  });

  it("--port=<端口> 等号写法读到该端口，不被静默丢掉按默认端口跑（#1259 评审）", async () => {
    setTermLanguage("en", {});
    const prevDir = process.env.SANDCASTLE_PROJECT_DIR;
    process.env.SANDCASTLE_PROJECT_DIR = tempDir();
    // 端口先被占住：读到了才会报 already in use；值被丢掉会去绑默认端口。
    // The port is taken first: only reading it yields "already in use"; dropping the value would bind the default port.
    const c = await started();
    const { ui } = await import("../src/console/server.ts");
    const r = { out: "" };
    const err = console.error.bind(console);
    console.error = (m: string) => (r.out += m);
    try {
      await ui([`--port=${c.port}`], tempDir());
    } finally {
      console.error = err;
      if (prevDir === undefined) delete process.env.SANDCASTLE_PROJECT_DIR;
      else process.env.SANDCASTLE_PROJECT_DIR = prevDir;
    }
    expect(r.out).toContain("already in use");
    expect(r.out).toContain(String(c.port));
    expect(typeof process.exitCode === "number" ? process.exitCode : 0).toBe(1);
    process.exitCode = 0;
  });

  it("--port 非法时打用法、退出码 1，不起服务", async () => {
    setTermLanguage("en", {});
    const { ui } = await import("../src/console/server.ts");
    for (const args of [["ui", "--port"], ["ui", "--port="], ["ui", "--port", "0"], ["ui", "--port", "70000"], ["ui", "--port", "abc"]]) {
      const r = { out: "" };
      const log = console.log.bind(console);
      const err = console.error.bind(console);
      console.log = (m: string) => (r.out += m);
      console.error = (m: string) => (r.out += m);
      try {
        await ui(args.slice(1), tempDir());
      } finally {
        console.log = log;
        console.error = err;
        const code = typeof process.exitCode === "number" ? process.exitCode : 0;
        process.exitCode = 0;
        expect(code).toBe(1);
      }
      expect(r.out).toContain("Usage: sandpipe ui [--port <port>]");
    }
  });

  // —— 项目警告（#1410）：有页面但门槛没跑浏览器 e2e 那句，和 doctor 同一个函数（e2eGateWarning）。控制台启动时算一次
  // （startupWarnings），每帧带在 warnings 键里、整串照旧过脱敏，总览页画成横幅；读不到项目时是空数组。 / Project
  // warnings (#1410): the pages-without-browser-e2e line from the same function as doctor (e2eGateWarning). The console
  // computes it once at startup (startupWarnings), every frame carries it under the warnings key with the whole string
  // redacted as usual, and the overview draws it as a banner; an unreadable project gives an empty array.
  /** 最小项目，门槛脚本由用例给；browser 给了就是有页面的项目。 / A minimal project with the gate script supplied by the case; with browser it's a project that has pages. */
  const paged = (script: () => string, over: { browser?: { pagePaths: RegExp[] }; language?: "zh" | "en" } = {}) =>
    resolveProject({ install: { onSandboxReady: "x" }, isolation: { env: () => ({}) }, gate: { script, testFile: /t/, typecheck: "true" }, ...over });

  it("startupWarnings（#1410 验收标准 2）：有页面但门槛没跑 e2e 给 doctor 那一句中文文案；门槛跑了 e2e、没有页面、gate.script 抛错、探测抛错都给空数组、不往外抛", () => {
    setTermLanguage("zh", {});
    const root = tempDir();
    const pages = { pagePaths: [/\.tsx$/] };
    const warned = startupWarnings(paged(() => "pnpm test", { browser: pages }), root);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/^项目有页面，但门槛没跑浏览器 e2e：改坏页面时拦不住。/);
    expect(warned[0]).toContain("docs/config.zh-CN.md");
    // 门槛跑了 e2e / 没有页面 / gate.script 抛错 / 探测抛错（目录不存在）：都是空数组。 / e2e in the gate / no
    // pages / gate.script throwing / detection throwing (a missing directory): all empty arrays.
    expect(startupWarnings(paged(() => "pnpm exec playwright test", { browser: pages }), root)).toEqual([]);
    expect(startupWarnings(paged(() => "pnpm test"), root)).toEqual([]);
    expect(
      startupWarnings(
        paged(() => {
          throw new Error("配置读不了");
        }, { browser: pages }),
        root,
      ),
    ).toEqual([]);
    expect(startupWarnings(paged(() => "pnpm test", { browser: pages }), join(root, "nope"))).toEqual([]);
  });

  it("startupWarnings 英文项目（#1410 验收标准 2）：文案是 doctor 英文版那一句（手册路径是 docs/config.md），整句不出现中文", () => {
    setTermLanguage("en", {});
    try {
      const warned = startupWarnings(paged(() => "uv run pytest", { browser: { pagePaths: [/\.tsx$/] }, language: "en" }), tempDir());
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatch(/^The project has pages but the gate runs no browser e2e: /);
      expect(warned[0]).toContain("docs/config.md");
      expect(warned[0]).not.toMatch(/[一-鿿]/);
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("SSE 帧带 warnings（#1410 验收标准 2）：传了启动警告每帧原样带、整串照旧过脱敏；没传是空数组", async () => {
    const root = tempDir();
    // 秘密值写在 .sandcastle/.env，警告文案里夹着它：帧的整串脱敏要把这一处也换掉。 / The secret sits in
    // .sandcastle/.env and the warning text carries it: the frame's whole-string redaction must swap this occurrence too.
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle", ".env"), "E2E_TOKEN=sse-e2e-secret-9911\n");
    const prev = process.cwd();
    process.chdir(root);
    try {
      // 文案里再夹换行、假帧、TAB、CR、反斜杠和孤立代理项：JSON 转义后帧仍是完整的一帧，解析回来原样。 / The text also
      // carries newlines, a fake frame, TAB, CR, a backslash and a lone surrogate: JSON escaping keeps it one whole
      // frame and it parses back verbatim.
      const odd = "换行\n\n data: 假帧\n\tTab\r回车\\反斜杠 \ud800";
      const c = await startConsole({ root, port: 0, warnings: ["项目有页面，但门槛没跑浏览器 e2e（sse-e2e-secret-9911）", "", odd] });
      servers.push(c);
      const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie: await cookieFor(c) } });
      const chunk = await firstChunk(res);
      expect(chunk).not.toContain("sse-e2e-secret-9911");
      const snap = JSON.parse(chunk.slice("data: ".length)) as { warnings: string[] };
      expect(snap.warnings).toEqual(["项目有页面，但门槛没跑浏览器 e2e（***）", "", odd]);
    } finally {
      process.chdir(prev);
    }
    const bare = await started();
    const res = await fetch(`http://127.0.0.1:${bare.port}/events`, { headers: { cookie: await cookieFor(bare) } });
    const snap = JSON.parse((await firstChunk(res)).slice("data: ".length)) as { warnings: string[] };
    expect(snap.warnings).toEqual([]);
  });

  it("警告横幅用警告配色、图标与文字横排，总览队列表包在 .table-scroll 里（#1419 验收标准 1、3）", () => {
    const page = consolePage();
    const style = consoleStyle();
    // 骨架：警告横幅带 banner-warn 修饰类，图标和文字容器是它的直接子节点（下面的子选择器靠这一层）。 / The
    // skeleton: the warning banner carries the banner-warn modifier, the icon and the text box its direct children
    // (the child selectors below rely on that).
    expect(page).toContain('<div class="banner banner-warn" id="banner-warnings" role="status" hidden>\n<svg class="i" aria-hidden="true"><use href="#i-warn"/></svg>\n<div id="banner-warnings-body"></div>\n</div>');
    // 配色与数据过期横幅共用一条规则：正文用 --warn-text，40% 边框、10% 背景仍混 --warn（琥珀底照旧）。#1423 起
    // --warn-text 是独立的文字色 token：浅色往 --fg 调深，深色原样指回 --warn，--warn 本身不动——按主题色值算
    // 对比度的锁在 console-contrast.test.ts。 / The colors share one rule with the stale-data banner: text in
    // --warn-text, while the 40% border and 10% background still mix --warn (the amber background stays). Since
    // #1423 --warn-text is its own text-color token: light darkens it toward --fg, dark points it back at --warn,
    // and --warn itself is untouched — the lock that computes the ratio from theme values is in
    // console-contrast.test.ts.
    const colored = style.split("\n").find((l) => l.startsWith(".banner-stale, .banner-warn {")) ?? "";
    expect(colored).toContain("color:var(--warn-text);");
    expect(colored).toContain("border-color:color-mix(in srgb,var(--warn) 40%,transparent);");
    expect(colored).toContain("background:color-mix(in srgb,var(--warn) 10%,var(--surface));");
    // --warn 本身两个主题的值都没变。 / --warn itself keeps its value in both themes.
    expect(style).toContain("--warn:#B45309;");
    expect(style).toContain("--warn:#FBBF24;");
    // 图标固定宽度、颜色跟 --warn。 / The icon keeps a fixed width and takes --warn.
    expect(style).toContain("svg.i { width:16px; height:16px; flex:none;");
    expect(style).toContain(".banner-warn > svg { margin-top:2px; color:var(--warn); }");
    // 横排：图标在左、上对齐，文字区占满剩余宽度、放不下时在图标右边换行；多条警告每条一段、段间留白。 / Row
    // layout: the icon sits on the left, top-aligned, the text box fills the rest and wraps beside the icon when out
    // of room; each warning is its own paragraph with a little space between them.
    expect(style).toContain(".banner-warn { flex-direction:row; align-items:flex-start; gap:8px; }");
    expect(style).toContain(".banner-warn > div { flex:1; min-width:0; overflow-wrap:anywhere; }");
    expect(style).toContain("#banner-warnings-body p + p { margin-top:4px; }");
    // 顺序锁：横排与 .banner 的纵排同优先级，排在它后面才盖得住。 / Order lock: the row rule ties .banner's column
    // rule on specificity, so it only wins from later in the sheet.
    expect(style.indexOf(".banner-warn { flex-direction:row")).toBeGreaterThan(style.indexOf(".banner { display:flex; flex-direction:column;"));
    // 其余横幅的排法不动：.banner 本身仍纵排，都没有改横排。离线红横幅的两条配色规则自 #1431 起正文和加粗标题用
    // --action-text（浅色往 --fg 调深的派生 token，深色指回 --action），40% 描边和 10% 背景仍混 --action——红底
    // 照旧；数据过期横幅的加粗标题跟正文同用 --warn-text。 / The other banners keep their layout: .banner
    // itself still stacks and none switches to a row. Since #1431 the offline banner's two color rules put the
    // text and bold title in --action-text (a token derived by darkening toward --fg in light, pointing back at
    // --action in dark) while the 40% border and 10% background still mix --action — the red ground stays; the
    // stale banner's bold title follows its text in --warn-text.
    expect(style).toContain(".banner { display:flex; flex-direction:column; gap:2px; padding:12px 16px; margin:0 0 16px; border:1px solid; border-radius:8px; font-size:13px; }");
    expect(style).toContain(".banner-offline { color:var(--action-text); border-color:color-mix(in srgb,var(--action) 40%,transparent); background:color-mix(in srgb,var(--action) 10%,var(--surface)); }");
    expect(style).toContain(".banner-offline b { color:var(--action-text); }");
    expect(style).toContain(".banner-stale b { color:var(--warn-text); }");
    for (const line of style.split("\n").filter((l) => l.startsWith(".banner"))) {
      expect(line.includes("flex-direction:row")).toBe(line.startsWith(".banner-warn {"));
    }
    // 队列表照 #running 包一层 .table-scroll：状态格 nowrap，窄屏在容器里横向滚动、不撑宽整页。 / The queue table
    // sits in a .table-scroll wrapper like #running: the state cell is nowrap, so on narrow screens the table
    // scrolls inside the wrapper instead of widening the page.
    expect(style).toContain("td.st { white-space:nowrap; }");
    expect(style).toContain(".table-scroll { overflow-x:auto; }");
    expect(page).toContain('<div class="table-scroll">\n<table id="queue">');
    expect(page).toContain('<tbody id="queue-body"></tbody>\n</table>\n</div>');
  });

  it("总览页的项目警告横幅（#1410 验收标准 2）：默认 hidden 的 role=status 横幅排在数据过期横幅之后；帧里 warnings 的非空字符串逐条画成一段，只用 createElement + textContent", () => {
    const page = consolePage();
    const staleAt = page.indexOf('<div class="banner banner-stale" id="banner-stale" role="status" hidden>');
    const warnAt = page.indexOf('<div class="banner banner-warn" id="banner-warnings" role="status" hidden>');
    expect(staleAt).toBeGreaterThan(0);
    expect(warnAt).toBeGreaterThan(staleAt);
    expect(warnAt).toBeLessThan(page.indexOf('id="skeleton"'));
    expect(page).toContain('<div id="banner-warnings-body"></div>');
    // 每帧都过 renderBanners。 / Every frame goes through renderBanners.
    expect(page).toContain("renderBanners(snap);");
    // 抠出 renderBanners 配假 DOM 真跑（在线快照：只走到警告横幅这一段）。 / renderBanners is lifted out and run on a
    // fake DOM (an online snapshot: only the warning banner part runs).
    const at = page.indexOf("function renderBanners(");
    const body = page.slice(at, page.indexOf("\n}\n", at) + 3);
    expect(body).not.toContain("innerHTML");
    class El {
      kids: El[] = [];
      tag = "";
      text = "";
      hidden = true;
      get textContent(): string {
        return this.text;
      }
      // 赋值照真 DOM：先清空子节点。 / Assignment follows the real DOM: the children go first.
      set textContent(v: string) {
        this.kids = [];
        this.text = v;
      }
      appendChild(c: El): void {
        this.kids.push(c);
      }
      get children(): El[] {
        return this.kids;
      }
    }
    const created: El[] = [];
    const box = new El();
    const bodyEl = new El();
    // 在线快照下离线横幅只是被藏起来，给个空元素接住。 / On an online snapshot the offline banner is merely hidden; an empty element takes it.
    const offline = new El();
    const document = {
      getElementById: (id: string): El => {
        if (id === "banner-warnings") return box;
        if (id === "banner-warnings-body") return bodyEl;
        if (id === "banner-offline") return offline;
        throw new Error(`意外的 id / unexpected id: ${id}`);
      },
      createElement: (tag: string): El => {
        const e = new El();
        e.tag = tag;
        created.push(e);
        return e;
      },
    };
    // 抠出来的是函数声明：拼上调用再跑。 / What's lifted is a function declaration: append the call before running it.
    const render = (snap: unknown): void => new Function("snap", "document", `${body}\nrenderBanners(snap);`)(snap, document);
    const texts = (): string[] => bodyEl.kids.map((k) => k.textContent);
    // 没有警告（帧里没这个键、空数组、不是数组）：横幅藏着，什么都不画。 / No warnings (the key missing, an empty
    // array, not an array): the banner stays hidden and nothing is drawn.
    for (const snap of [{ controller: "online" }, { controller: "online", warnings: [] }, { controller: "online", warnings: "一句话" }]) {
      render(snap);
      expect(box.hidden).toBe(true);
      expect(texts()).toEqual([]);
    }
    expect(created).toHaveLength(0);
    // 有警告：横幅显示，逐条一段、文字原样。 / With warnings: the banner shows, one paragraph each, the text verbatim.
    render({ controller: "online", warnings: ["第一句", "第二句"] });
    expect(box.hidden).toBe(false);
    expect(texts()).toEqual(["第一句", "第二句"]);
    expect(bodyEl.kids.map((k) => k.tag)).toEqual(["p", "p"]);
    // 同一帧内容再来一次不重画：role="status" 是播报区，每 2 秒重画会让读屏反复念。 / The same content again
    // redraws nothing: role="status" is an announcement region, and redrawing every 2 seconds would make screen readers repeat it.
    render({ controller: "online", warnings: ["第一句", "第二句"] });
    expect(created).toHaveLength(2);
    // 带标签、转义与控制字符（TAB / LF / CR / ESC / BEL）、反斜杠、双向覆盖符、近形字符（全角、西里尔字母）、孤立代理项、
    // 超长的字符串只是一个文本节点；数字、null、对象、数组、空白串、空串不成段。 / Strings carrying markup,
    // escapes and control characters (TAB / LF / CR / ESC / BEL), backslashes, a bidi override, look-alike characters
    // (fullwidth, Cyrillic), a lone surrogate or a huge length stay a single text node; numbers, null, objects, arrays,
    // blank and empty strings make no paragraph.
    const hostile = [
      "<img src=x onerror=alert(1)>",
      "\u001b[31m\u0007红\u202e色",
      "长".repeat(3000),
      "\t第一行\n第二行\r\\u003c反斜杠\\",
      "ＷАRN「项目有页面」ⲅun",
      "\ud800孤立代理项",
    ];
    render({ controller: "online", warnings: [...hostile, 7, null, {}, ["x"], "   ", ""] });
    expect(box.hidden).toBe(false);
    expect(texts()).toEqual(hostile);
    expect(created).toHaveLength(8);
    expect(created.slice(2).every((e) => e.tag === "p" && e.kids.length === 0)).toBe(true);
    // 警告没了：横幅藏起来、已画的段落清掉。 / The warnings are gone: the banner hides and the drawn paragraphs go.
    render({ controller: "online", warnings: [] });
    expect(box.hidden).toBe(true);
    expect(texts()).toEqual([]);
  });

  // —— 门槛与 CI 的近期一致性（#1412，父议题 #1406）：每帧的 ciDrift 由 merges.jsonl 与 events.jsonl 现算（console/ci-drift.ts
  // 的纯函数，口径见它的单测），warn 为真时页面在项目警告后面追加一段、提醒跑 sandpipe doctor 核对。
  // / Gate-vs-CI agreement (#1412, parent #1406): each frame's ciDrift is computed from merges.jsonl and events.jsonl
  // (the pure function in console/ci-drift.ts, its rules covered by that module's unit tests); when warn is true the
  // page appends one paragraph after the project warnings, pointing at sandpipe doctor.
  it("SSE 帧带 ciDrift（#1412 验收标准 2）：每帧按 merges.jsonl 与 events.jsonl 现算最近 20 个流水线 PR 里「门槛过、CI 挂」的条数；没有记录是 { failed: 0, total: 0, warn: false }", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    const at = (min: number): string => new Date(Date.UTC(2026, 0, 20) + min * 60_000).toISOString();
    const rows = (xs: unknown[]): string => xs.map((x) => `${JSON.stringify(x)}\n`).join("");
    writeFileSync(join(root, MERGES_FILE), rows([1, 2, 3].map((i) => ({ issue: String(i), pr: String(100 + i), at: at(i) }))));
    writeFileSync(join(root, EVENTS_FILE), rows([
      { at: at(4), issue: "7", delivery: "7-1", phase: "merge", class: "code", reason: "检查失败 / checks failed", checks: ["build"] },
      { at: at(5), issue: "8", delivery: "8-1", phase: "merge", class: "code", reason: "检查失败 / checks failed", checks: ["build"] },
      // 不计入的两条：等检查超时留 PR（不带 checks）、门槛阶段的失败（不是 merge）。 / Two that never count: a PR
      // left after the checks timed out (no checks) and a gate-phase failure (not merge).
      { at: at(6), issue: "9", delivery: "9-1", phase: "merge", class: "transient", reason: "等检查超时 / checks timed out" },
      { at: at(7), issue: "10", delivery: "10-1", phase: "gate", class: "code", reason: "门槛失败 / gate failed", checks: ["build"] },
      // 坏行照旧跳过。 / A broken line is skipped as usual.
      "{not json",
    ]));
    const c = await startConsole({ root, port: 0, warnings: ["项目有页面，但门槛没跑浏览器 e2e"] });
    servers.push(c);
    const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie: await cookieFor(c) } });
    const snap = JSON.parse((await firstChunk(res)).slice("data: ".length)) as { ciDrift: unknown; warnings: string[] };
    // 3 条合并 + 2 条检查失败留 PR：2 / 5 到 20% 且满 2 条。 / Three merges plus two PRs left by failed checks:
    // 2 / 5 reaches 20% with at least two.
    expect(snap.ciDrift).toEqual({ failed: 2, total: 5, warn: true });
    expect(snap.warnings).toEqual(["项目有页面，但门槛没跑浏览器 e2e"]);
    // 没有任何记录的 root：零、不提示；帧里照样带这个键。 / A root with no records at all: zero, no warning, the key still present.
    const bare = await started();
    const bareRes = await fetch(`http://127.0.0.1:${bare.port}/events`, { headers: { cookie: await cookieFor(bare) } });
    const bareSnap = JSON.parse((await firstChunk(bareRes)).slice("data: ".length)) as { ciDrift: unknown };
    expect(bareSnap.ciDrift).toEqual({ failed: 0, total: 0, warn: false });
  });

  it("line() 的接线源码锁（#1412 验收标准 2）：merges.jsonl 与 events.jsonl 每帧只读一次，看板和 ciDrift 共用同一份；帧里只有数字和布尔，不走别的文件读取", () => {
    const src = readFileSync(resolve("src/console/server.ts"), "utf8");
    expect(src).toContain('import { ciDrift } from "./ci-drift.ts";');
    const at = src.indexOf("const line = (): string => {");
    expect(at).toBeGreaterThan(0);
    const body = src.slice(at, src.indexOf("const clients = new Set<Client>();", at));
    expect(body.match(/readMerges\(o\.root, MAX_BYTES\)/g)).toHaveLength(1);
    expect(body.match(/readEvents\(o\.root, MAX_BYTES\)/g)).toHaveLength(1);
    expect(body.match(/\bciDrift\(/g)).toHaveLength(1);
    // 读出来的先存局部变量，再同时交给 ciDrift 与 boardFor。 / What was read lands in locals first, then goes to
    // both ciDrift and boardFor.
    const mergesAt = body.indexOf("const merges = readMerges(o.root, MAX_BYTES);");
    const eventsAt = body.indexOf("const events = readEvents(o.root, MAX_BYTES);");
    const driftAt = body.indexOf("ciDrift: ciDrift(merges, events),");
    const boardAt = body.indexOf("board: boardFor({");
    expect(mergesAt).toBeGreaterThan(0);
    expect(eventsAt).toBeGreaterThan(mergesAt);
    expect(driftAt).toBeGreaterThan(eventsAt);
    expect(boardAt).toBeGreaterThan(driftAt);
    expect(body).toContain("merges,\n          events,\n");
  });

  it("总览页的门槛与 CI 不一致提示（#1412 验收标准 2）：隐藏 span b-ci-drift 是中文那一句、BANNER 带 ciDrift；帧里 ciDrift.warn 为真时在 warnings 后面追加一段、{m} / {n} 换成条数，只用 createElement + textContent；warn 不为真、条数不是非负整数时不画也不读 BANNER；两帧相同不重画", () => {
    const page = consolePage();
    const line = "门槛和 CI 可能不一致（最近 {n} 个流水线 PR 里 {m} 个门槛过、CI 挂），跑 sandpipe doctor 核对";
    expect(page).toContain(`<span id="b-ci-drift" hidden>${line}</span>`);
    expect(page).toContain('ciDrift: label("b-ci-drift")');
    // 抠出 renderBanners 配假 DOM 真跑（在线快照：只走到警告横幅这一段）。 / renderBanners is lifted out and run on
    // a fake DOM (an online snapshot: only the warning banner part runs).
    const at = page.indexOf("function renderBanners(");
    const body = page.slice(at, page.indexOf("\n}\n", at) + 3);
    expect(body).not.toContain("innerHTML");
    // 假 DOM 用共享件（test/console-dom.ts 的 bannerDoc）。 / The fake DOM is the shared one (bannerDoc in test/console-dom.ts).
    const { doc: document, box, body: bodyEl, created } = bannerDoc();
    // BANNER 只要有 ciDrift 这一句；读到别的键、或 warn 不为真时被读到，都算错。 / BANNER carries just the ciDrift
    // sentence; reading any other key, or being read at all while warn isn't true, is a failure.
    let bannerReads = 0;
    const bannerFor = (text: string): Record<string, string> =>
      new Proxy({}, {
        get: (_t, key: string): string => {
          bannerReads++;
          if (key !== "ciDrift") throw new Error(`读了 BANNER.${key} / read BANNER.${key}`);
          return text;
        },
      });
    const render = (snap: unknown, banner: Record<string, string> = bannerFor(line)): void => {
      bannerReads = 0;
      new Function("snap", "document", "BANNER", `${body}\nrenderBanners(snap);`)(snap, document, banner);
    };
    const texts = (): string[] => bodyEl.kids.map((k) => k.textContent);
    const drift = (failed: number, total: number, warn: boolean) => ({ failed, total, warn });
    // 帧里没有 ciDrift、warn 为假：不画、横幅藏着，也不去读 BANNER。 / No ciDrift in the frame, or warn false:
    // nothing drawn, the banner hidden, BANNER never read.
    for (const snap of [
      { controller: "online" },
      { controller: "online", ciDrift: drift(0, 0, false) },
      { controller: "online", ciDrift: drift(2, 5, false) },
      { controller: "online", ciDrift: { failed: 2, total: 5 } },
      { controller: "online", ciDrift: { failed: 2, total: 5, warn: "true" } },
      { controller: "online", ciDrift: { failed: 2, total: 5, warn: 1 } },
      { controller: "online", ciDrift: [] },
      { controller: "online", ciDrift: "warn" },
      { controller: "online", ciDrift: null },
    ]) {
      render(snap);
      expect(box.hidden).toBe(true);
      expect(texts()).toEqual([]);
      expect(bannerReads).toBe(0);
    }
    expect(created).toHaveLength(0);
    // warn 为真：横幅显示，一句话、{m} / {n} 换成条数，只用 createElement + textContent。 / warn true: the banner
    // shows one sentence with {m} / {n} replaced by the counts, createElement + textContent only.
    render({ controller: "online", ciDrift: drift(2, 5, true) });
    expect(box.hidden).toBe(false);
    expect(texts()).toEqual(["门槛和 CI 可能不一致（最近 5 个流水线 PR 里 2 个门槛过、CI 挂），跑 sandpipe doctor 核对"]);
    expect(created.map((e) => [e.tag, e.kids.length])).toEqual([["p", 0]]);
    expect(bannerReads).toBe(1);
    // 同一帧再来一次不重画：role="status" 是播报区。 / The same frame again redraws nothing: role="status" is an
    // announcement region.
    render({ controller: "online", ciDrift: drift(2, 5, true) });
    expect(created).toHaveLength(1);
    // 条数变了才重画。 / Only a changed count redraws.
    render({ controller: "online", ciDrift: drift(3, 10, true) });
    expect(texts()).toEqual(["门槛和 CI 可能不一致（最近 10 个流水线 PR 里 3 个门槛过、CI 挂），跑 sandpipe doctor 核对"]);
    expect(created).toHaveLength(2);
    // 与 #1410 的 e2e 警告并存：两条都在，项目警告在前、门槛与 CI 提示在后；warnings 过滤空串后编号不变。
    // / Alongside #1410's e2e warning: both present, the project warning first and the gate-vs-CI line after it;
    // the line still lands after warnings have dropped their blank strings.
    render({ controller: "online", warnings: ["项目有页面，但门槛没跑浏览器 e2e", "  ", ""], ciDrift: drift(4, 20, true) });
    expect(texts()).toEqual(["项目有页面，但门槛没跑浏览器 e2e", "门槛和 CI 可能不一致（最近 20 个流水线 PR 里 4 个门槛过、CI 挂），跑 sandpipe doctor 核对"]);
    render({ controller: "online", ciDrift: drift(2, 5, true) });
    // 条数不是非负有限整数（负数、小数、字符串、NaN、无穷、缺失）时 warn 写着 true 也不画、不读 BANNER。
    // / A count that isn't a non-negative finite integer (negative, fractional, a string, NaN, infinite, missing)
    // draws nothing and never reads BANNER even with warn set to true.
    for (const bad of [
      { failed: -1, total: 5, warn: true },
      { failed: 1.5, total: 5, warn: true },
      { failed: "2", total: 5, warn: true },
      { failed: NaN, total: 5, warn: true },
      { failed: Infinity, total: 5, warn: true },
      { failed: 2, total: 5.5, warn: true },
      { failed: 2, total: -5, warn: true },
      { failed: 2, total: "5", warn: true },
      { failed: 2, warn: true },
      { total: 5, warn: true },
      { failed: null, total: 5, warn: true },
    ]) {
      render({ controller: "online", ciDrift: bad });
      expect(box.hidden).toBe(true);
      expect(texts()).toEqual([]);
      expect(bannerReads).toBe(0);
    }
    // 提示退回去以后：横幅藏起来、已画的段落清掉。 / Once the warning goes away: the banner hides and the drawn paragraphs go.
    render({ controller: "online", ciDrift: drift(2, 11, false) });
    expect(box.hidden).toBe(true);
    expect(texts()).toEqual([]);
    // 文案是空白（隐藏 span 被清空）时不成段。 / A blank sentence (the hidden span emptied) makes no paragraph.
    render({ controller: "online", ciDrift: drift(2, 5, true) }, bannerFor("  "));
    expect(box.hidden).toBe(true);
    expect(texts()).toEqual([]);
  });

  it("总览页门槛与 CI 提示的英文文案（#1412 验收标准 2）：英文页面的 b-ci-drift 是英文那一句，同 id 的 span 不带中文版", () => {
    setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
    try {
      const page = consolePage();
      const en = "Gate and CI may disagree ({m} of the last {n} pipeline PRs passed the gate but failed CI); run sandpipe doctor to check";
      expect(page).toContain(`<span id="b-ci-drift" hidden>${en}</span>`);
      expect(page).not.toContain('<span id="b-ci-drift" hidden>门槛和 CI 可能不一致');
      expect(en).not.toMatch(/[一-鿿]/);
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("ui() 的项目警告接线源码锁（#1410 验收标准 2）：读到项目配置后按项目语言算一次 startupWarnings 交给 startConsole；探测只出现在 startupWarnings 里，不进每 2 秒的快照——ui() 成功路径测试跑不起来，靠源码锁钉住", () => {
    const src = readFileSync(resolve("src/console/server.ts"), "utf8");
    expect(src).toContain('import { e2eGateWarning } from "../doctor.ts";');
    expect(src).toContain("e2eGateWarning(project, detectProject(root))");
    // detectProject 全文件只出现这一次，而且在 startupWarnings 的函数体里（line() 和快照都不探测）。 / detectProject
    // appears exactly once in the whole file, inside startupWarnings's body (neither line() nor the snapshot detects).
    const fn = src.indexOf("export function startupWarnings(");
    const detect = src.indexOf("detectProject(");
    expect(fn).toBeGreaterThan(0);
    expect(detect).toBeGreaterThan(fn);
    expect(detect).toBeLessThan(src.indexOf("\n}\n", fn));
    expect(src.indexOf("detectProject(", detect + 1)).toBe(-1);
    // 接线在 try 块里：读不到项目时 warnings 保持空数组，服务照常起。 / The wiring sits in the try block: with the
    // project unreadable warnings stays an empty array and the server still starts.
    const tryAt = src.indexOf("const project = await loadOnce();");
    const wired = "setTermLanguage(project.language);\n    warnings = startupWarnings(project, root);";
    const wiredAt = src.indexOf(wired);
    expect(tryAt).toBeGreaterThan(0);
    expect(wiredAt).toBeGreaterThan(tryAt);
    expect(wiredAt).toBeLessThan(src.indexOf("manage = {", tryAt));
    expect(src).toContain("dispatchOnRemote, rules, warnings })");
    expect(src).toContain("warnings: o.warnings ?? []");
    expect(src.match(/startupWarnings\(/g)).toHaveLength(2);
  });
});
