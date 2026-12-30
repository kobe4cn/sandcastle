// 控制台二期 D4（#1060）的 e2e：设置页通知目标只读展示 + 三条写路由（暂停 / 恢复、放行受保护 PR、编辑范围）
// 的统一防护总表。进程内起控制台（假 forge，管理路由照 e2e 手动接线），一个用例锁 /api/settings 的 notify
// 形状（只给 format / env / minLevel / hasUrl，配了 secretEnv 再给 secretEnv / hasSecret，全是变量名与布尔，
// URL 与密钥原值在响应体和页面里都不出现）与通知卡片只读（无 input / button），一个用例锁没传 notify 时
// notify 是空数组；防护总表用 it.each 把三条写路由 × 三种缺防护（缺 nonce / 跨源 / 缺 token）各过一遍：
// 全部 403、forge 一个调用不发、only.txt 一个字节不动，缺 nonce / 跨源各在操作日志记一行（缺 token 在鉴权层
// 被拒、不记日志——#1057 拍板的 Option A 口径），再各走一条成功链路锁行为本身。夹具与假 forge 复用
// test/console-demo.ts（#1062 起共用这一份），helper 照 console-e2e.test.ts 抄。#1330 的三条项目经验规则
// 路由进同一张总表，另锁修改后采纳（带 text）的防护、一次性 nonce 用过第二次被拒与三条成功链路；#1331 的
// 场景 e2e 再把整条链一次锁完（候选进快照 → 采纳 → 已生效规则 → lessonsPrompt 注入采纳文本）。
// The phase-2 D4 e2e (#1060): the settings page's read-only notify targets plus the unified-protection table for
// the three write routes (pause / resume, allow a protected PR, edit the scope). The console starts in-process
// (fake forge, manage wired by hand like the e2e). One case locks /api/settings's notify shape (format / env /
// minLevel / hasUrl only, plus secretEnv / hasSecret when the target has a secretEnv — variable names and
// booleans throughout, the URL and secret values never appearing in the response body or the page) and the notify
// card's read-only-ness (no input / button); one case locks notify being [] when nothing is passed. The
// protection table runs it.each over three write routes × three missing guards (no nonce / cross-origin / no
// token): all 403, zero forge calls, only.txt byte-identical, with a missing nonce / cross-origin each adding one
// action-log line (a missing token is refused in the auth layer and logs nothing — the Option A reading decided in
// #1057), then one success path per route locks the behavior itself. Fixtures and the fake forge come from
// test/console-demo.ts (shared since #1062); the helpers are copied from console-e2e.test.ts. The three lesson-rule
// routes from #1330 join the same table, with extra locks for adopt-with-text's guards, a nonce refused on its
// second use, and one success path each; #1331's scenario e2e then locks the whole chain in one go (candidate in a
// snapshot → adopt → effective rule → lessonsPrompt injecting the adopted text).
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACTION_LOG_FILE, type ManageDeps } from "../src/console/actions.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { LESSONS_CANDIDATES_FILE, LESSONS_MD_FILE, lessonId, writeLessonsFile, type LessonCandidate, type LessonsFile } from "../src/lessons.ts";
import { lessonsPrompt } from "../src/lessons-prompt.ts";
import { startConsole } from "../src/console/server.ts";
import type { ConsoleSnapshot } from "../src/console/snapshot.ts";
import { todoPanel } from "../src/console/todo-panel.ts";
import type { Forge } from "../src/forge.ts";
import type { ResolvedNotifyTarget } from "../src/notify-targets.ts";
import { DEFAULT_LABELS } from "../src/profile.ts";
import { resetSecretsForTest } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";
import { AGENT_LOGIN, DEMO_RUNNING_DELIVERY, HOST_LOGIN, gatherFor, makeForge, PR_OPEN_ISSUE, PR_OPEN_PR, writeFreshLease, writeScenarioFiles } from "./console-demo.ts";

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-manage-"));
  dirs.push(d);
  return d;
};
// readNotifyUrl 在 .env 没写时会落到宿主机同名环境变量（src/notify.ts）：这几个键必须先摘掉，否则「未设置」
// 的断言取决于跑测试的机器。摘掉的键收尾恢复。 / When .env lacks a value, readNotifyUrl falls back to the
// same-named host environment variable (src/notify.ts): these keys must be stripped first, or the "unset"
// assertions depend on the machine running the tests. Stripped keys are restored on teardown.
const STRIPPED_ENV = ["SANDPIPE_FEISHU_URL", "SANDPIPE_FEISHU_SECRET", "SANDPIPE_SLACK_URL", "SANDCASTLE_ONLY", "SANDCASTLE_PROJECT_DIR"] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  setTermLanguage("zh", {});
  for (const k of STRIPPED_ENV) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(async () => {
  setTermLanguage("zh", {});
  resetSecretsForTest();
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const k of STRIPPED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/** 起一个随机端口的服务（参数全手动传，ui() 不参与），自动登记收尾。 / Starts a server on a random port (every option passed by hand — ui() stays out of it), registered for teardown. */
const started = async (o: { root: string; manage?: ManageDeps; notify?: ResolvedNotifyTarget[] }) => {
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

/** 管理依赖的最小接线：forge 是假件、标签用默认值（本文件不依赖待办面板）。 / The minimal manage wiring: a fake forge and the default labels (this file never relies on the to-do panel). */
const manageFor = (forge: ReturnType<typeof makeForge>["forge"]): ManageDeps => ({
  forge,
  labels: { stuck: DEFAULT_LABELS.stuck, readyForHuman: DEFAULT_LABELS.readyForHuman, picked: DEFAULT_LABELS.picked, allowProtected: DEFAULT_LABELS.allowProtected, readyForAgent: DEFAULT_LABELS.readyForAgent },
  viewer: HOST_LOGIN,
  agentLogin: AGENT_LOGIN,
});

// —— 假凭据：只进夹具与断言，绝不进被测代码的常量。 / Fake credentials: fixture and assertion material only, never constants of the code under test. ——
const FAKE_URL = "https://hooks.example.invalid/fake-webhook";
const FAKE_SLACK_URL = "https://hooks.example.invalid/fake-slack";
const FAKE_SECRET = "fake-feishu-signing-secret-value";

/** 把假 URL / 假密钥写进 <root>/.sandcastle/.env（readNotifyUrl 读的就是这份）。 / Writes the fake URL / fake secret into <root>/.sandcastle/.env (exactly what readNotifyUrl reads). */
const writeEnvFile = (root: string): void => {
  mkdirSync(join(root, ".sandcastle"), { recursive: true });
  writeFileSync(join(root, ".sandcastle", ".env"), [`SANDPIPE_NOTIFY_WEBHOOK=${FAKE_URL}`, `SANDPIPE_SLACK_URL=${FAKE_SLACK_URL}`, `SANDPIPE_FEISHU_SECRET=${FAKE_SECRET}`].join("\n") + "\n");
};

describe("控制台设置页通知目标只读展示（#1060 验收标准 1）", () => {
  it("/api/settings 的 notify 只给变量名与布尔：三个目标各回 format / env / minLevel / hasUrl（配了 secretEnv 再回 secretEnv / hasSecret），响应体与页面都不含 URL 或密钥原值，通知卡片没有编辑入口", async () => {
    const root = tempDir();
    writeEnvFile(root);
    const { forge } = makeForge({ comments: [] });
    const notify: ResolvedNotifyTarget[] = [
      { format: "generic", env: "SANDPIPE_NOTIFY_WEBHOOK", minLevel: "info" },
      { format: "feishu", env: "SANDPIPE_FEISHU_URL", secretEnv: "SANDPIPE_FEISHU_SECRET", minLevel: "remind" },
      { format: "slack", env: "SANDPIPE_SLACK_URL", minLevel: "action" },
    ];
    const c = await started({ root, manage: manageFor(forge), notify });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/settings", { cookie });
    expect(r.status).toBe(200);
    const snap = JSON.parse(r.body) as { notify: unknown };
    // toEqual 锁整行形状：多给一个键（比如把 URL 值带出来）都会红。 / toEqual locks the whole row's shape: one
    // extra key (say a URL value slipping in) turns it red.
    expect(snap.notify).toEqual([
      { format: "generic", env: "SANDPIPE_NOTIFY_WEBHOOK", minLevel: "info", hasUrl: true },
      { format: "feishu", env: "SANDPIPE_FEISHU_URL", minLevel: "remind", hasUrl: false, secretEnv: "SANDPIPE_FEISHU_SECRET", hasSecret: true },
      { format: "slack", env: "SANDPIPE_SLACK_URL", minLevel: "action", hasUrl: true },
    ]);
    // 凭据原值一个都不出现（URL 两枚、密钥一枚；脱敏是兜底，接口本来就不该带上）。 / None of the raw
    // credentials appear (two URLs, one secret; redaction is the backstop — the endpoint should never carry them).
    expect(r.body).not.toContain(FAKE_URL);
    expect(r.body).not.toContain(FAKE_SLACK_URL);
    expect(r.body).not.toContain(FAKE_SECRET);
    // 页面：通知卡片与表格锚点在，卡片内没有 input / button（只读，没有编辑入口），页面上也不出现原值。 /
    // The page: the notify card and table anchors are there, the card holds no input / button (read-only, no
    // editing entry), and none of the raw credentials appear on the page either.
    const page = await rawApi(c.port, "/", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('<section class="card" id="notify-card"');
    const card = page.body.slice(page.body.indexOf('<section class="card" id="notify-card"'), page.body.indexOf("</main>"));
    expect(card).toContain('<table id="notify-table">');
    expect(card).not.toContain("<input");
    expect(card).not.toContain("<button");
    expect(page.body).toContain('id="nt-format"');
    expect(page.body).toContain('id="nt-state"');
    expect(page.body).toContain('id="notify-empty"');
    expect(page.body).not.toContain(FAKE_URL);
    expect(page.body).not.toContain(FAKE_SECRET);
  });

  it("没传 notify 时 notify 是空数组（配置读不到的 ui() 走这条路），接口不编造目标", async () => {
    const root = tempDir();
    const { forge } = makeForge({ comments: [] });
    const c = await started({ root, manage: manageFor(forge) });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/settings", { cookie });
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { notify: unknown }).notify).toEqual([]);
  });
});

// —— AC2：三条写路由（暂停 / 恢复、放行受保护 PR、编辑范围）的统一防护总表与各自的成功链路。这些行为本身
// 是 #1057 / #1059 / #1058 合进去的，这里用 e2e 把「整个场景还走得通」锁住：防护断言全部坐在防护的效果上
// （403 状态、forge 零属性访问、only.txt 逐字节、日志行数），拆掉任何一道门用例就红。
// —— AC2: the unified-protection table for the three write routes (pause / resume, allow a protected PR, edit
// the scope) plus each route's success path. The behavior itself shipped in #1057 / #1059 / #1058; this e2e
// locks "the whole scenario still walks through": every protection assertion sits on a guard's effect (the 403
// status, zero forge property reads, byte-identical only.txt, the log-line count), so removing any gate turns
// the case red.

/** 数 forge 对象被读了几次：Proxy get 陷阱——被门拒掉的请求连 forge 的一个属性都不该碰。 / Counts how often the forge object is even read: a Proxy get trap — a gate-rejected request must not touch a single forge property. */
const countedForge = (forge: Forge): { proxy: Forge; count: () => number } => {
  let n = 0;
  const proxy = new Proxy(forge, { get: (t, p, r) => { n++; return Reflect.get(t, p, r); } }) as unknown as Forge;
  return { proxy, count: () => n };
};

/** 读操作日志的每行（action / target / ok）。 / Reads the action log's lines (action / target / ok). */
const logLines = (root: string): { action: string; target: string; ok: boolean }[] =>
  readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });

describe("三条写路由的统一防护（#1060 验收标准 2）", () => {
  it.each([
    ["暂停议题", "/api/issue-pause/953", "", "issue-pause"],
    ["放行受保护 PR", "/api/allow-protected/1042", "pr=1042", "allow-protected"],
    ["编辑范围", "/api/scope", "issues=12", "scope"],
    // #1330 的三条项目经验规则路由也进这张总表：同三道门、同日志口径。 / The three lesson-rule routes from
    // #1330 join the same table: same three gates, same log reading.
    ["采纳项目经验规则", `/api/lessons/adopt/${lessonId("e2e:采纳")}`, "", "lesson-adopt"],
    ["驳回项目经验规则", `/api/lessons/reject/${lessonId("e2e:驳回")}`, "", "lesson-reject"],
    ["删除项目经验规则", `/api/lessons/delete/${lessonId("e2e:删除")}`, "", "lesson-delete"],
  ])("%s：缺 nonce / 跨源 / 缺 token（无 cookie、URL 带 token）都 403，forge 零调用、only.txt 一个字节不动；缺 nonce 与跨源各记一行被拒日志，缺 token 在鉴权层被拒不记（Option A）", async (_name, path, body, action) => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    const before = Buffer.from("# 手写注释\n953\n");
    writeFileSync(join(root, ".sandcastle", "only.txt"), before);
    const { forge } = makeForge({ comments: [] });
    const { proxy, count } = countedForge(forge);
    const c = await started({ root, manage: manageFor(proxy) });
    const cookie = await cookieFor(c);
    const org = `http://127.0.0.1:${c.port}`;
    const form = { contentType: "application/x-www-form-urlencoded", body };
    // 缺 nonce：cookie 与同源 Origin 都在，就差一次性 nonce。 / Missing nonce: cookie and same-origin Origin
    // both present, only the one-time nonce absent.
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: org, ...form })).status).toBe(403);
    // 跨源：nonce 合法，Origin 指向别处。 / Cross-origin: the nonce valid, the Origin pointing elsewhere.
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: "http://evil.example:80", nonce: await nonceOf(c, cookie), ...form })).status).toBe(403);
    // 缺 token 的两种形态——无 cookie、URL 带 token：鉴权层就拒，到不了 handleAction。 / The two shapes of a
    // missing token — no cookie, or the token in the URL: both refused in the auth layer, handleAction never reached.
    expect((await rawApi(c.port, path, { method: "POST", origin: org, nonce: await nonceOf(c, cookie), ...form })).status).toBe(403);
    const token = new URL(c.url).searchParams.get("token")!;
    expect((await rawApi(c.port, `${path}?token=${token}`, { method: "POST", cookie, origin: org, nonce: await nonceOf(c, cookie), ...form })).status).toBe(403);
    // forge 一个属性都没被读（Proxy 陷阱计数为 0——包括 listOpenIssues 这类读调用）。 / Not one forge
    // property was read (the Proxy trap's count is 0 — read calls like listOpenIssues included).
    expect(count()).toBe(0);
    // only.txt 逐字节不动。 / only.txt stays byte-identical.
    expect(readFileSync(join(root, ".sandcastle", "only.txt"))).toEqual(before);
    // 日志恰好两行：缺 nonce 与跨源（到过 handleAction 的被拒请求，target 空串）；缺 token 的两次不记。 /
    // Exactly two log lines: the missing nonce and the cross-origin (rejected requests that reached
    // handleAction, empty target); the two missing-token attempts log nothing.
    expect(logLines(root)).toEqual([0, 1].map(() => expect.objectContaining({ action, target: "", ok: false })));
  });
});

describe("暂停 / 恢复成功链路（#1060 验收标准 2）", () => {
  it("暂停默认只摘 picked：258 正在跑也不写取消请求；恢复把标签加回；日志各一行 ok:true、target 议题号", async () => {
    const root = tempDir();
    writeScenarioFiles(root);
    const { forge, calls } = makeForge({ comments: [] });
    const c = await started({ root, manage: manageFor(forge) });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, "/api/issue-pause/258", await nonceOf(c, cookie), "");
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { ok: boolean }).ok).toBe(true);
    expect(calls.removedIds).toEqual(["258"]);
    expect(calls.removed).toEqual([DEFAULT_LABELS.picked]);
    expect(calls.added).toEqual([]);
    // 默认不取消：连取消请求目录都不建。 / No cancel by default: the cancel-requests directory isn't even created.
    expect(existsSync(join(root, ".sandcastle/logs/requests"))).toBe(false);
    const resumed = await postForm(c, cookie, "/api/issue-unpause/258", await nonceOf(c, cookie), "");
    expect(resumed.status).toBe(200);
    expect((JSON.parse(resumed.body) as { ok: boolean }).ok).toBe(true);
    expect(calls.added).toEqual([DEFAULT_LABELS.picked]);
    expect(calls.addIds).toEqual(["258"]);
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "issue-pause", target: "258", ok: true }), expect.objectContaining({ action: "issue-unpause", target: "258", ok: true })]);
  });

  it("暂停带 cancel=1：取消请求文件按服务端自己查到的交付 id 写（表单不信交付 id），标签照摘", async () => {
    const root = tempDir();
    // 新鲜租约是前提：requestCancel 只在 sandpipe 本尊在跑（租约的 pid 活着）时才写真取消请求。 / A fresh lease
    // is the precondition: requestCancel writes a real cancel request only while the sandpipe itself runs (the
    // lease's pid is alive).
    writeFreshLease(root);
    writeScenarioFiles(root);
    const { forge, calls } = makeForge({ comments: [] });
    const c = await started({ root, manage: manageFor(forge) });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, "/api/issue-pause/258", await nonceOf(c, cookie), "cancel=1");
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { ok: boolean }).ok).toBe(true);
    expect(calls.removedIds).toEqual(["258"]);
    // 夹具的在跑交付 DEMO_RUNNING_DELIVERY：恰好一个取消请求文件，名字就是 cancel-<交付 id>。 / The fixture's
    // running delivery DEMO_RUNNING_DELIVERY: exactly one cancel-request file, named cancel-<delivery id>.
    expect(readdirSync(join(root, ".sandcastle/logs/requests"))).toEqual([`cancel-${DEMO_RUNNING_DELIVERY}`]);
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "issue-pause", target: "258", ok: true })]);
  });
});

describe("放行受保护 PR 成功链路（#1060 验收标准 2）", () => {
  it("表单 pr 与路径不一致 400 不碰 forge；一致则建标签、给议题 #1001 打放行标签、给 PR 留评论，日志 ok:true", async () => {
    const root = tempDir();
    const { forge, calls } = makeForge({ comments: [] });
    const panel = todoPanel({ gather: gatherFor(forge), redact: consoleRedactor(root) });
    panel.refresh();
    const manage: ManageDeps = { ...manageFor(forge), refresh: () => panel.refresh(), todo: () => panel.state() };
    const c = await started({ root, manage });
    const cookie = await cookieFor(c);
    // 表单 pr=42 与路径 /1042 不一致：400，forge 零调用。 / The form's pr=42 against the path's /1042: 400, the
    // forge untouched.
    const bad = await postForm(c, cookie, "/api/allow-protected/1042", await nonceOf(c, cookie), "pr=42");
    expect(bad.status).toBe(400);
    expect(calls.added).toEqual([]);
    expect(calls.prComments).toEqual([]);
    // 一致：三步成功——ensureLabel（放行标签）、给议题 1001 加标签、给 PR 1042 留「经控制台放行」评论。 /
    // Matching: three successful steps — ensureLabel (the allow label), the label onto issue 1001, and the
    // "allowed via console" comment on PR 1042.
    const ok = await postForm(c, cookie, "/api/allow-protected/1042", await nonceOf(c, cookie), "pr=1042");
    expect(ok.status).toBe(200);
    expect((JSON.parse(ok.body) as { ok: boolean }).ok).toBe(true);
    expect(calls.ensured.map((e) => e.name)).toEqual([DEFAULT_LABELS.allowProtected]);
    expect(calls.added).toEqual([DEFAULT_LABELS.allowProtected]);
    expect(calls.addIds).toEqual([PR_OPEN_ISSUE]);
    expect(calls.prComments).toEqual([{ id: PR_OPEN_PR, body: expect.stringContaining("经控制台放行") }]);
    // 议题 1001 现在同时带 prOpen 与放行标签（假 forge 的标签集合改过）。 / Issue 1001 now carries both prOpen
    // and the allow label (the fake forge's label set was really mutated).
    expect(forge.listOpenIssues([DEFAULT_LABELS.prOpen, DEFAULT_LABELS.allowProtected]).map((i) => i.number)).toEqual([Number(PR_OPEN_ISSUE)]);
    // 日志两行：先是被拒的 400（pr 与路径不一致也到过 handleAction，记一行 ok:false），再是成功那行。 /
    // Two log lines: the refused 400 first (the mismatched pr reached handleAction too, one ok:false line), then
    // the success.
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "allow-protected", target: PR_OPEN_PR, ok: false }), expect.objectContaining({ action: "allow-protected", target: PR_OPEN_PR, ok: true })]);
    panel.close();
  });
});

describe("编辑范围成功链路（#1060 验收标准 2）", () => {
  it("保存勾选到带手写注释的 only.txt：注释保留、号去重升序、无 .tmp 残留、设置页读回 file 名单；一个都没勾服务端 400、文件原样", async () => {
    const root = tempDir();
    const { forge } = makeForge({ comments: [] });
    const c = await started({ root, manage: manageFor(forge) });
    const cookie = await cookieFor(c);
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    const onlyPath = join(root, ".sandcastle", "only.txt");
    writeFileSync(onlyPath, "# 手写注释\n953\n");
    const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=960,953");
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { ok: boolean }).ok).toBe(true);
    // 手写注释原样保留在最前面，号去重升序。 / The hand-written comment kept verbatim at the top, the numbers
    // deduped and ascending.
    expect(readFileSync(onlyPath, "utf8")).toBe("# 手写注释\n953\n960\n");
    // 临时文件独占创建、写完提交：目录里没有 .tmp 残留。 / The temp file is exclusively created and committed
    // on write: no .tmp residue in the directory.
    expect(readdirSync(join(root, ".sandcastle")).filter((f) => f.includes(".tmp-"))).toEqual([]);
    // 设置页读回：only 是文件里的号表、来源 file。 / The settings page reads it back: only the file's numbers,
    // source file.
    const after = await rawApi(c.port, "/api/settings", { cookie });
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body) as { only: number[] | null; scopeSource: string }).toMatchObject({ only: [953, 960], scopeSource: "file" });
    // 一个都没勾：服务端 400（空名单等于不限范围，设置页不许写出「放开」），文件逐字节原样。 / Nothing ticked:
    // the server answers 400 (an empty list equals unrestricted — the settings page must never write "open up"),
    // the file byte-identical.
    const before = readFileSync(onlyPath);
    const empty = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=");
    expect(empty.status).toBe(400);
    expect(readFileSync(onlyPath)).toEqual(before);
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "scope", target: "only.txt", ok: true }), expect.objectContaining({ action: "scope", target: "only.txt", ok: false })]);
  });
});

// —— #1330 的三条项目经验规则路由：总表之外再锁三件事——修改后采纳（带 text）过同样的门、一次性 nonce
// 用过第二次被拒、以及采纳 / 驳回 / 删除各走一条真实成功链路（lessons.md 与候选状态真的落盘、审计日志
// 各一行 ok:true）。forge 全程零调用：教训沉淀不碰 forge。
// —— The three lesson-rule routes from #1330: beyond the table, three more locks — adopt-with-text passing the
// same gates, a one-time nonce refused on its second use, and one real success path each for adopt / reject /
// delete (lessons.md and the candidate statuses really written, one ok:true audit line each). The forge is never
// touched: lessons never call it.
describe("项目经验规则路由（#1330）", () => {
  const candPath = (root: string): string => join(root, ".sandcastle", LESSONS_CANDIDATES_FILE);
  const mdPath = (root: string): string => join(root, ".sandcastle", LESSONS_MD_FILE);
  /** 造一条待审候选（本文件摘了 SANDCASTLE_PROJECT_DIR，configDir(root) 就是 root/.sandcastle）。 / One pending candidate (this file strips SANDCASTLE_PROJECT_DIR, so configDir(root) is root/.sandcastle). */
  const cand = (key: string, text: string): LessonCandidate => ({ id: lessonId(key), key, text, issues: ["12"], count: 2, status: "pending" });
  const seed = (root: string, ...cands: LessonCandidate[]): void => {
    writeLessonsFile(root, { version: 1, observations: [], candidates: cands });
  };

  it("修改后采纳（带 text）同属 adopt 路由：缺 nonce / 跨源照样 403 各记一行被拒日志，forge 零调用", async () => {
    const root = tempDir();
    const { forge } = makeForge({ comments: [] });
    const { proxy, count } = countedForge(forge);
    const c = await started({ root, manage: manageFor(proxy) });
    const cookie = await cookieFor(c);
    const org = `http://127.0.0.1:${c.port}`;
    const form = { contentType: "application/x-www-form-urlencoded", body: `text=${encodeURIComponent("提交前先跑通测试再提交")}` };
    // 缺 nonce。 / Missing nonce.
    expect((await rawApi(c.port, `/api/lessons/adopt/${lessonId("e2e:改文")}`, { method: "POST", cookie, origin: org, ...form })).status).toBe(403);
    // 跨源。 / Cross-origin.
    expect((await rawApi(c.port, `/api/lessons/adopt/${lessonId("e2e:改文")}`, { method: "POST", cookie, origin: "http://evil.example:80", nonce: await nonceOf(c, cookie), ...form })).status).toBe(403);
    expect(count()).toBe(0);
    expect(existsSync(mdPath(root))).toBe(false);
    expect(logLines(root)).toEqual([0, 1].map(() => expect.objectContaining({ action: "lesson-adopt", target: "", ok: false })));
  });

  it("一次性 nonce 用过第二次被拒：第一次真采纳成功（200），同一个 nonce 再 POST 一次 403 并记一行 ok:false", async () => {
    const root = tempDir();
    const id = lessonId("e2e:一次性");
    seed(root, cand("e2e:一次性", "提交前先跑通测试"));
    const { forge } = makeForge({ comments: [] });
    const c = await started({ root, manage: manageFor(forge) });
    const cookie = await cookieFor(c);
    const nonce = await nonceOf(c, cookie);
    const first = await postForm(c, cookie, `/api/lessons/adopt/${id}`, nonce, "");
    expect(first.status).toBe(200);
    expect((JSON.parse(first.body) as { ok: boolean }).ok).toBe(true);
    // 同一个 nonce 复用：403，数据层没被第二次碰到（状态还是已采纳、没有第二条规则行）。 / The same nonce
    // reused: 403, the data layer never reached a second time (still adopted, no second rule line).
    expect((await postForm(c, cookie, `/api/lessons/adopt/${id}`, nonce, "")).status).toBe(403);
    expect(readFileSync(mdPath(root), "utf8").split(`<!-- lesson:${id} -->`)).toHaveLength(2);
    expect(logLines(root)).toEqual([
      expect.objectContaining({ action: "lesson-adopt", target: id, ok: true }),
      expect.objectContaining({ action: "lesson-adopt", target: "", ok: false }),
    ]);
  });

  it("成功链路：采纳（换成维护者的文本）→ 驳回 → 删除，lessons.md 与候选状态照写、审计日志三行 ok:true、forge 零调用", async () => {
    const root = tempDir();
    const { forge } = makeForge({ comments: [] });
    const { proxy, count } = countedForge(forge);
    const c = await started({ root, manage: manageFor(proxy) });
    const cookie = await cookieFor(c);
    const a = lessonId("e2e:采纳");
    const b = lessonId("e2e:驳回");
    seed(root, cand("e2e:采纳", "提交前先跑通测试"), cand("e2e:驳回", "别把密钥写进提交"));
    // 采纳第一个候选，但文本换成维护者改过的。 / Adopt the first candidate, but with the maintainer's edited text.
    const adopt = await postForm(c, cookie, `/api/lessons/adopt/${a}`, await nonceOf(c, cookie), `text=${encodeURIComponent("提交前先跑通测试，再跑 pnpm typecheck")}`);
    expect(adopt.status).toBe(200);
    expect((JSON.parse(adopt.body) as { ok: boolean }).ok).toBe(true);
    expect(readFileSync(mdPath(root), "utf8")).toBe(`- 提交前先跑通测试，再跑 pnpm typecheck <!-- lesson:${a} -->\n`);
    const statusesOf = (): Record<string, string | undefined> => {
      const f = JSON.parse(readFileSync(candPath(root), "utf8")) as LessonsFile;
      return Object.fromEntries(f.candidates.map((x) => [x.id, x.status]));
    };
    expect(statusesOf()[a]).toBe("adopted");
    // 驳回第二个候选：lessons.md 不动。 / Reject the second candidate: lessons.md untouched.
    const reject = await postForm(c, cookie, `/api/lessons/reject/${b}`, await nonceOf(c, cookie), "");
    expect(reject.status).toBe(200);
    expect(statusesOf()[b]).toBe("rejected");
    expect(readFileSync(mdPath(root), "utf8")).toBe(`- 提交前先跑通测试，再跑 pnpm typecheck <!-- lesson:${a} -->\n`);
    // 删除已采纳规则：lessons.md 回到空文件，候选改为驳回。 / Delete the adopted rule: lessons.md back to an
    // empty file, the candidate flipped to rejected.
    const del = await postForm(c, cookie, `/api/lessons/delete/${a}`, await nonceOf(c, cookie), "");
    expect(del.status).toBe(200);
    expect(readFileSync(mdPath(root), "utf8")).toBe("");
    expect(statusesOf()[a]).toBe("rejected");
    // 全程 forge 一个属性都没被读。 / Not one forge property read the whole way.
    expect(count()).toBe(0);
    expect(logLines(root)).toEqual([
      expect.objectContaining({ action: "lesson-adopt", target: a, ok: true }),
      expect.objectContaining({ action: "lesson-reject", target: b, ok: true }),
      expect.objectContaining({ action: "lesson-delete", target: a, ok: true }),
    ]);
  });
});

// —— #1331 的场景 e2e：整条链一次锁完——候选进快照（/events 首帧）→ 页面同款 POST 采纳（换成维护者的文本）
// → 下一帧候选消失、规则出现 → lessonsPrompt（下个会话注入的正是这段）带的是采纳后的文本、不带候选原文。
// / #1331's scenario e2e: the whole chain locked in one go — the candidate shows up in a snapshot (an /events
// first frame) → a page-identical POST adopts it (with the maintainer's edited text) → the next frame has the
// candidate gone and the rule in → lessonsPrompt (what the next session injects) carries the adopted text, not
// the candidate's original.
describe("项目经验规则场景（#1331）", () => {
  /** 读 /events 首帧（连接一开就推当前快照，不用等 2 秒节拍；照 console-demo.test.ts 的同款 helper）。 / Reads an /events first frame (a connection pushes the current snapshot the moment it opens, no waiting on the 2-second beat; the same helper as console-demo.test.ts). */
  const firstFrame = async (c: { port: number }, cookie: string): Promise<ConsoleSnapshot> => {
    const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    void reader.cancel();
    const chunk = new TextDecoder().decode(value!);
    expect(chunk).toMatch(/^data: /);
    return JSON.parse(chunk.slice("data: ".length)) as ConsoleSnapshot;
  };

  it("候选 → 采纳（修改后采纳的文本）→ 已生效规则 → lessonsPrompt 注入采纳文本：三个环节各在快照与提示词里对上", async () => {
    const root = tempDir();
    const id = lessonId("e2e:场景");
    // 两段文本互不为子串，「提示词不带候选原文」的断言才有意义。 / The two texts are substrings of neither
    // other, or the "prompt without the candidate's original" assertion means nothing.
    const candText = "提交前先跑通测试再推分支";
    const maintainerText = "提交前先跑通测试，再跑 pnpm typecheck";
    writeLessonsFile(root, { version: 1, observations: [], candidates: [{ id, key: "e2e:场景", text: candText, issues: ["12"], count: 2, status: "pending" }] });
    const { forge } = makeForge({ comments: [] });
    const c = await started({ root, manage: manageFor(forge) });
    const cookie = await cookieFor(c);
    // 首帧：候选在 pending 列表里、规则空、无超长无读失败。 / The first frame: the candidate sits in the pending
    // list, rules empty, no over-limit and no read failure.
    const first = await firstFrame(c, cookie);
    expect(first.lessons).toEqual({ candidates: [{ id, text: candText, issues: ["12"], count: 2 }], rules: [], overLimit: false, error: null });
    // 页面同款写法（nonce → 带表单头 POST text=）：采纳，文本换成维护者的。 / The page's very own flow (nonce →
    // a form-headed POST with text=): adopt, with the maintainer's text.
    const adopt = await postForm(c, cookie, `/api/lessons/adopt/${id}`, await nonceOf(c, cookie), `text=${encodeURIComponent(maintainerText)}`);
    expect(adopt.status).toBe(200);
    expect((JSON.parse(adopt.body) as { ok: boolean }).ok).toBe(true);
    // 下一帧：候选离开 pending、规则出现（带标记 id，页面据此画删除钮）。 / The next frame: the candidate has
    // left pending and the rule is in (marker id included — what the page's delete button hangs off).
    const second = await firstFrame(c, cookie);
    expect(second.lessons).toEqual({ candidates: [], rules: [{ id, text: maintainerText }], overLimit: false, error: null });
    // 下个会话的提示词（lessonsPrompt 现读 lessons.md）带采纳文本、不带候选原文——注入的就是批准过的那段。
    // / The next session's prompt (lessonsPrompt reads lessons.md fresh) carries the adopted text, not the
    // candidate's original — exactly the approved paragraph goes in.
    const prompt = lessonsPrompt(root, () => {});
    expect(prompt).toContain(maintainerText);
    expect(prompt).not.toContain(candText);
  });
});
