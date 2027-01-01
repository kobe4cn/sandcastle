// 控制台写操作（控制台 4，#685；#1004 起含人工决定）：真实服务上验三道门——无 nonce、nonce 用两次、nonce 过期
// （注入 now）、Origin 不对或缺失、无 cookie、URL 带 token 的 POST 都回 403 且 .sandcastle/logs/requests 不存在；
// 在跑的交付 POST cancel 写出 cancel-<id> 且带 source: "console"；GET 写路由不写文件；limits clear 真的清掉
// limits.json 的条目（已到期的条目也清得掉，提示与面板一致，#1285）；console-actions.jsonl 每次操作（含被拒的）
// 各一行；拒绝文案有英文。
// 人工决定路由：choice 过三道门后必须能对上最新一条可信作者卡住评论解析出的选项才发评论、摘两个标签、从不加
// decided；text 去掉 HTML 注释定界符再发；防护（格式、限长、content-type）与 GET /api/stuck 的作者过滤都有锁。
// 设置页保存（#1058）：POST /api/scope 三道门照旧，名单只收当前开着的议题号、空勾选拒、旧文件解析不出或读不了
// 都 fail-closed 不写，原子写保留手写注释，GET /api/settings 带出开着的议题与当前名单（没有文件为 null）。
// 一句话派活（#1310）：POST /api/dispatch 三道门照旧、非表单 415、空与超 500 码点 400；无 confirm=1 只回预览、
// 不调 forge 不写文件不记日志；范围来自环境变量或解析不出都在建议题之前 409；确认成功建议题、按追加语义写
// only.txt（不限范围不写并说明），forge 抛错 / 返回号不合法 502，建成后再写范围失败 500 且带议题号；GitHub /
// GitLab 真实现各一条成功用例锁 argv 数组与「原文只在正文参数里」；审计日志成功失败各一行（原文脱敏截 200），
// 预览不写。
// The console's write actions (console 4, #685; the manual decision included since #1004): on a real server, the
// three gates — no nonce, a nonce used twice, an expired nonce (injected now), a wrong or missing Origin, no cookie,
// and a POST with the token in the URL all answer 403 with .sandcastle/logs/requests never created; POSTing cancel
// of a running delivery writes cancel-<id> with source: "console"; a GET on a write route writes nothing; a limits
// clear really drops the entry from limits.json (expired entries clear too, the note matching the panel, #1285);
// console-actions.jsonl carries one line per action (rejected included); and the rejection copy exists in English.
// The decision routes: past the three gates choice must match an option parsed from the latest trusted-author stuck
// comment before a comment is posted
// and the two labels removed — never decided; text goes out with the HTML comment delimiters stripped; the guards
// (format, size cap, content type) and GET /api/stuck's author filter are all locked. The settings-page save
// (#1058): POST /api/scope keeps the same three gates, the list only takes currently open issue numbers, an empty
// selection is refused, an unparsable or unreadable old file writes nothing (fail-closed), the atomic write keeps
// hand-written comments, and GET /api/settings carries the open issues and the current list (null when no file).
// One-line dispatch (#1310): POST /api/dispatch keeps the three gates, non-form 415, empty and over-500-code-point
// 400; without confirm=1 it answers the preview only — no forge, no file write, no log line; a scope from the
// variable or an unparsable one rejects 409 before the ticket is created; a confirmed success creates the ticket
// and updates only.txt by the append semantics (unrestricted writes nothing and says so), a forge throw or an
// invalid number answers 502, and failing the post-create scope write answers 500 with the issue number; the real
// GitHub / GitLab forges each get one success case locking the argv arrays and "the sentence only in the body arg";
// the audit log writes one line per confirmation (the sentence redacted and capped at 200), previews write none.
import { request } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACTION_LOG_FILE, matchApiRoute, type ManageDeps } from "../src/console/actions.ts";
import { DISPATCH_NOTE } from "../src/console/dispatch.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { boardRules, type BoardRule } from "../src/console/rules.ts";
import { startConsole } from "../src/console/server.ts";
import { latestStuck, stuckLogins } from "../src/console/stuck.ts";
import { type TodoState } from "../src/console/todo-panel.ts";
import { readLimitsPanel } from "../src/console/usage-panel.ts";
import { saveDeliveryState } from "../src/delivery-state.ts";
import type { Forge, ForgeComment, ForgeIssue, IssueState } from "../src/forge.ts";
import { splitPicked } from "../src/issue-lists.ts";
import { writeLease } from "../src/lease.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { LESSONS_CANDIDATES_FILE, LESSONS_MD_FILE, lessonId, readLessonsFile, writeLessonsFile, type LessonCandidate, type LessonsFile } from "../src/lessons.ts";
import { MERGES_FILE } from "../src/metrics.ts";
import { readLimits } from "../src/models.ts";
import { CANCEL_REQUESTS_DIR } from "../src/ops.ts";
import { gitlabForge } from "../src/forges/gitlab.ts";
import { githubForge } from "../src/forges/github.ts";
import { CONFIG_FILE, configDir, DEFAULT_LABELS, loadProject } from "../src/profile.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { reviewContext } from "../src/review-context.ts";
import { setTermLanguage } from "../src/term.ts";
import type { Author } from "../src/trust.ts";
import { type TodoItem } from "../src/todo.ts";

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-act-"));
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

/** 起一个随机端口的服务（now 可注入验 nonce 过期；decide 注入人工决定依赖；dispatchOnRemote / dispatchHost / onlyEnv 给一句话派活的用例），自动登记收尾。 / Starts a server on a random port (now injectable for the nonce-expiry case; decide injects the manual-decision deps; dispatchOnRemote / dispatchHost / onlyEnv for the one-line dispatch cases), registered for teardown. */
const started = async (o: { root: string; now?: () => number; manage?: ManageDeps; projectsFile?: string; dispatchOnRemote?: boolean; dispatchHost?: string; onlyEnv?: string; rules?: () => Promise<BoardRule[]> }) => {
  const c = await startConsole({ ...o, port: 0 });
  servers.push(c);
  return c;
};

/** node:http 的请求（Host / Origin / cookie / nonce / content-type 头与请求体都可自定义；fetch 会拦其中几个）。 / A request through node:http (the Host / Origin / cookie / nonce / content-type headers and the body are all settable; fetch refuses some of them). */
const rawApi = (port: number, path: string, o: { method?: string; host?: string; cookie?: string; origin?: string; nonce?: string; contentType?: string; body?: string } = {}): Promise<{ status: number | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}` };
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

/** 带正确三道门的 POST 助手。 / A POST helper with all three gates passed. */
const post = (c: { port: number }, cookie: string, path: string, nonce: string, origin?: string): Promise<{ status: number | undefined; body: string }> =>
  rawApi(c.port, path, { method: "POST", cookie, origin: origin ?? `http://127.0.0.1:${c.port}`, nonce });

/** 建一个有有效租约（本进程、本机名，默认探测判有效）和一份在跑交付（#258 的 gate 阶段）的 root。 / Builds a root with a valid lease (this process, this host — valid under the default probes) and one running delivery (#258 at the gate phase). */
const runningRoot = (): string => {
  const root = tempDir();
  writeLease(runLockPath(root), { pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() });
  saveDeliveryState(root, {
    repo: root, issue: "258", delivery: "258-20261129040735", attempt: 2, attempts: 2,
    phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
  });
  return root;
};

/** 写一份 limits.json（直接落盘，条目带 until / at）。 / Writes a limits.json (straight to disk, entries with until / at). */
const writeLimitsFile = (root: string, value: unknown): void => {
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(root, ".sandcastle/logs/limits.json"), JSON.stringify(value));
};

describe("控制台写操作", () => {
  it("三道门（验收标准 2）：无 nonce、nonce 用两次、过期、Origin 不对 / 缺失、无 cookie、URL 带 token 的 POST 都回 403，且不建 .sandcastle/logs/requests", async () => {
    const root = tempDir();
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const org = `http://127.0.0.1:${c.port}`;
    const path = "/api/cancel/258-20261129040735";
    // 无 nonce。 / No nonce.
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: org })).status).toBe(403);
    // Origin 缺失 / 指向别处。 / The Origin missing / pointing elsewhere.
    expect((await rawApi(c.port, path, { method: "POST", cookie, nonce: await nonceOf(c, cookie) })).status).toBe(403);
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: "http://evil.example:80", nonce: await nonceOf(c, cookie) })).status).toBe(403);
    // 无 cookie：写路由 403（读路由才是 401）。 / No cookie: a write route 403 (reads are the 401s).
    expect((await rawApi(c.port, path, { method: "POST", origin: org, nonce: await nonceOf(c, cookie) })).status).toBe(403);
    // URL 带 token 的 POST：直接 403，不换 cookie。 / A POST with the token in the URL: straight 403, no cookie minted.
    const token = new URL(c.url).searchParams.get("token")!;
    expect((await rawApi(c.port, `${path}?token=${token}`, { method: "POST", cookie, origin: org, nonce: await nonceOf(c, cookie) })).status).toBe(403);
    // nonce 用两次：第一次过门（200，交付不存在所以 ok:false），第二次同一 nonce 403。 / A nonce used twice: the
    // first passes the gates (200 — ok:false since the delivery doesn't exist), the second with the same nonce 403.
    const n = await nonceOf(c, cookie);
    const first = await post(c, cookie, path, n);
    expect(first.status).toBe(200);
    expect((JSON.parse(first.body) as { ok: boolean }).ok).toBe(false);
    expect((await post(c, cookie, path, n)).status).toBe(403);
    // nonce 过期：注入时钟，取 nonce 后把钟拨过有效期。 / An expired nonce: inject the clock, then move it past the TTL after fetching.
    let now = 1_000_000_000_000;
    const c2 = await started({ root: tempDir(), now: () => now });
    const cookie2 = await cookieFor(c2);
    const n2 = await nonceOf(c2, cookie2);
    now += 5 * 60_000 + 1;
    const late = await post(c2, cookie2, path, n2, `http://127.0.0.1:${c2.port}`);
    expect(late.status).toBe(403);
    // 三道门挡下的请求一个请求文件都没写（操作日志在，requests 不在）。 / Rejected requests wrote no request file
    // at all (the action log exists, requests doesn't).
    expect(existsSync(join(root, ".sandcastle/logs/console-actions.jsonl"))).toBe(true);
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
  });

  it("Origin 判定严格等于自身地址（评审）：同主机不同端口、端口段拼在别人域名、https、null 都回 403，不写请求文件且各记一行被拒日志", async () => {
    const root = tempDir();
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const path = "/api/cancel/258-20261129040735";
    // 这些都带着 127.0.0.1 的影子，「startsWith("http://127.0.0.1") 就放行」的宽松判定会漏过它们——
    // 只有逐字节等于 `http://127.0.0.1:<本端口>` / `http://localhost:<本端口>` 才放行。 / These all carry the
    // 127.0.0.1 shape and slip past a loose `startsWith("http://127.0.0.1")` check — only a byte-for-byte match of
    // `http://127.0.0.1:<port>` / `http://localhost:<port>` may pass.
    const near = [
      `http://127.0.0.1:${c.port + 1}`, // 同主机、不同端口。 / Same host, another port.
      `http://127.0.0.1:${c.port}.evil.com`, // 端口段拼在攻击者的域名上。 / The port glued onto an attacker's domain.
      `https://127.0.0.1:${c.port}`, // 协议不同。 / A different scheme.
    ];
    for (const org of near) {
      expect((await rawApi(c.port, path, { method: "POST", cookie, origin: org, nonce: await nonceOf(c, cookie) })).status).toBe(403);
    }
    // Origin 为 null（重定向、沙箱 iframe 会发这个字面量）也不放行。 / A literal `null` Origin (sent on redirects
    // and sandboxed iframes) is refused too.
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: "null", nonce: await nonceOf(c, cookie) })).status).toBe(403);
    // 一次请求文件都没写；被拒的 4 次各记一行 ok:false、target 记空串。 / No request file at all; the 4 rejections
    // each log one ok:false line with an empty target.
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(JSON.parse(l) as { action: string; target: string; ok: boolean }).toMatchObject({ action: "cancel", target: "", ok: false });
  });

  it("在跑的交付 POST cancel：200 ok:true、写出 cancel-<id> 带 source: console；GET 写路由 405 不写文件（验收标准 1、2）", async () => {
    const root = runningRoot();
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const r = await post(c, cookie, "/api/cancel/258-20261129040735", await nonceOf(c, cookie));
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(true);
    expect(out.message).toContain("已请求取消交付 258-20261129040735");
    const v = JSON.parse(readFileSync(join(root, CANCEL_REQUESTS_DIR, "cancel-258-20261129040735"), "utf8")) as { delivery: string; requestedAt: string; source: string };
    expect(v.delivery).toBe("258-20261129040735");
    expect(v.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(v.source).toBe("console");
    // GET 打同一个写路径：405，不写任何新请求文件。 / GET on the same write path: 405, no new request file.
    const before = readdirSync(join(root, CANCEL_REQUESTS_DIR)).sort();
    expect((await rawApi(c.port, "/api/cancel/258-20261129040735", { cookie })).status).toBe(405);
    expect((await rawApi(c.port, "/api/limits/clear/opus", { cookie })).status).toBe(405);
    expect((await rawApi(c.port, "/api/nonce", { method: "POST", cookie })).status).toBe(405);
    expect(readdirSync(join(root, CANCEL_REQUESTS_DIR)).sort()).toEqual(before);
    // 未知 /api 路径照旧 404。 / An unknown /api path stays 404.
    expect((await rawApi(c.port, "/api/whatever", { method: "POST", cookie })).status).toBe(404);
  });

  it("POST limits/clear 清掉一个档案、再清全部；已到期的条目清除后行消失、提示与表格一致（验收标准 1，#1285）", async () => {
    const root = tempDir();
    writeLimitsFile(root, { opus: { until: Date.now() + 3_600_000, at: Date.now() }, glm: { until: Date.now() + 7_200_000, at: Date.now() } });
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const one = await post(c, cookie, "/api/limits/clear/opus", await nonceOf(c, cookie));
    expect(one.status).toBe(200);
    expect((JSON.parse(one.body) as { ok: boolean; message: string }).message).toContain("已清掉档案 opus 的限额记录");
    expect([...readLimits(root).keys()]).toEqual(["glm"]);
    const all = await post(c, cookie, "/api/limits/clear", await nonceOf(c, cookie));
    expect(all.status).toBe(200);
    expect((JSON.parse(all.body) as { ok: boolean }).ok).toBe(true);
    expect(readLimits(root).size).toBe(0);
    // 已到期条目（#1285）：面板把这条标「已到期」，清除要真删掉——提示是「已清掉…」，面板读函数（列表同源）
    // 不再列出它，不再有「（可能已过期）」这种和表格矛盾的提示。 / An expired entry (#1285): the panel marks it
    // "expired" and the clear must really delete it — the note is "cleared…" and the panel's reader (the same
    // source as the table) stops listing it; no more "may have expired" copy contradicting the table.
    writeLimitsFile(root, { glm: { until: Date.now() - 1_000, at: Date.now() } });
    expect(readLimitsPanel(root, new Date()).map((r) => r.profile)).toEqual(["glm"]);
    const expired = await post(c, cookie, "/api/limits/clear/glm", await nonceOf(c, cookie));
    expect(expired.status).toBe(200);
    expect((JSON.parse(expired.body) as { ok: boolean; message: string }).ok).toBe(true);
    expect((JSON.parse(expired.body) as { message: string }).message).toContain("已清掉档案 glm 的限额记录");
    expect(readLimitsPanel(root, new Date())).toEqual([]);
    // 清全部连到期条目一起清（#1285）：提示报出条数，面板读空。 / Clear-all takes expired entries too (#1285):
    // the note reports the count and the panel reads empty.
    writeLimitsFile(root, { glm: { until: Date.now() - 1_000 }, sonnet: { until: Date.now() + 60_000 } });
    const allExpired = await post(c, cookie, "/api/limits/clear", await nonceOf(c, cookie));
    expect(allExpired.status).toBe(200);
    expect((JSON.parse(allExpired.body) as { message: string }).message).toContain("已清掉 2 条限额记录（glm、sonnet）");
    expect(readLimitsPanel(root, new Date())).toEqual([]);
  });

  it("写成功立即推 SSE 帧、写失败不推（#1241 验收标准 1）：1 秒内到达的下一帧已不含被清档案，失败后 1.2 秒静默", async () => {
    const root = tempDir();
    writeLimitsFile(root, { opus: { until: Date.now() + 3_600_000, at: Date.now() } });
    const c = await started({ root });
    const cookie = await cookieFor(c);
    // SSE 帧读取器：race 一个超时，超时即取消读流（读挂在流上时取消会把 pending read 收掉）。
    // The SSE frame reader: race a timeout, cancelling the stream on timeout (cancelling settles a pending read).
    const dec = new TextDecoder();
    const openStream = async (): Promise<{ next(ms: number): Promise<string | null>; stop(): void }> => {
      const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie } });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      return {
        next: async (ms: number): Promise<string | null> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const got = await Promise.race([
            reader.read(),
            new Promise<null>((r) => {
              timer = setTimeout(() => r(null), ms);
            }),
          ]);
          clearTimeout(timer!);
          if (got === null || got.done) return null;
          return dec.decode(got.value);
        },
        stop: (): void => {
          void reader.cancel().catch(() => {});
        },
      };
    };
    const snapOf = (chunk: string): { limits: { profile: string }[] } => JSON.parse(chunk.replace(/^data: /, "")) as { limits: { profile: string }[] };

    // 连接一（验证成功推帧）：首帧限额还在，清除后 1 秒内到达的帧（2 秒定时帧来不及）已不含 opus。
    // Connection 1 (the successful push): the first frame still has the limit; the frame arriving within 1s of
    // the clear (the 2s interval frame cannot make it) no longer has opus.
    const s1 = await openStream();
    const first = await s1.next(2_000);
    expect(first).not.toBeNull();
    expect(snapOf(first!).limits.map((r) => r.profile)).toEqual(["opus"]);
    const cleared = await post(c, cookie, "/api/limits/clear/opus", await nonceOf(c, cookie));
    expect(cleared.status).toBe(200);
    expect((JSON.parse(cleared.body) as { ok: boolean }).ok).toBe(true);
    const pushed = await s1.next(1_000);
    expect(pushed).not.toBeNull();
    expect(snapOf(pushed!).limits).toEqual([]);
    s1.stop();

    // 连接二（验证失败不推）：取消一条不存在的交付回 ok:false，1.2 秒内没有下一帧（远小于 2 秒定时帧）。
    // Connection 2 (the failed write pushes nothing): cancelling a nonexistent delivery answers ok:false, and
    // no next frame lands within 1.2s (well inside the 2s interval frame).
    const s2 = await openStream();
    const base = await s2.next(2_000);
    expect(base).not.toBeNull();
    const miss = await post(c, cookie, "/api/cancel/404-20260101000000", await nonceOf(c, cookie));
    expect(miss.status).toBe(200);
    expect((JSON.parse(miss.body) as { ok: boolean }).ok).toBe(false);
    expect(await s2.next(1_200)).toBeNull();
    s2.stop();
  });

  it("路径穿越 / 畸形编码的交付 id 回 400 不写文件（不可信输入自查）", async () => {
    const root = tempDir();
    const c = await started({ root });
    const cookie = await cookieFor(c);
    // %2F 在 pathname 里原样保留，decode 出来带 / 过不了 safeDelivery；%C3 是坏 UTF-8，decodeURIComponent 抛错。 /
    // %2F survives into the pathname and decodes to a / that safeDelivery refuses; %C3 is broken UTF-8, and
    // decodeURIComponent throws on it.
    expect((await post(c, cookie, "/api/cancel/..%2F..%2Fx", await nonceOf(c, cookie))).status).toBe(400);
    expect((await post(c, cookie, "/api/cancel/%C3", await nonceOf(c, cookie))).status).toBe(400);
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
  });

  it("console-actions.jsonl 每次操作（含被拒的）各记一行 {at, action, target, ok, message}（验收标准 3）", async () => {
    const root = tempDir();
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const org = `http://127.0.0.1:${c.port}`;
    // 被拒（无 nonce；被门挡下的请求 target 记空串）。 / Rejected (no nonce; a gate-rejected request logs an empty target).
    await rawApi(c.port, "/api/cancel/258-1", { method: "POST", cookie, origin: org });
    // 被拒（坏编码 → 400）。 / Rejected (bad encoding → 400).
    await post(c, cookie, "/api/cancel/%C3", await nonceOf(c, cookie));
    // 成功（清全部，没有记录也 ok）。 / Success (clear all, ok even with no records).
    await post(c, cookie, "/api/limits/clear", await nonceOf(c, cookie));
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { at: string; action: string; target: string; ok: boolean; message: string });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ action: "cancel", target: "", ok: false });
    expect(lines[1]).toMatchObject({ action: "cancel", target: "", ok: false });
    expect(lines[2]).toMatchObject({ action: "limits-clear", target: "all", ok: true });
    for (const l of lines) {
      expect(l.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(l.message).not.toBe("");
    }
  });

  it("英文文案：拒绝与成功的 message 都是英文（终端语言 en）", async () => {
    setTermLanguage("en", {});
    const root = runningRoot();
    const c = await started({ root });
    const cookie = await cookieFor(c);
    // 被拒：Origin 不对。 / Rejected: a wrong Origin.
    const denied = await post(c, cookie, "/api/cancel/258-20261129040735", await nonceOf(c, cookie), "http://evil.example:80");
    expect(denied.status).toBe(403);
    expect((JSON.parse(denied.body) as { message: string }).message).toContain("The Origin is not this console's address");
    // 成功：取消。 / Success: cancel.
    const ok = await post(c, cookie, "/api/cancel/258-20261129040735", await nonceOf(c, cookie));
    expect((JSON.parse(ok.body) as { ok: boolean; message: string }).message).toContain(`Cancellation of delivery 258-20261129040735 requested`);
    // 成功：清已到期的限额记录（#1285：到期条目走同一条成功路径，英文文案不含「可能已过期」的改写）。 /
    // Success: clearing an expired limit record (#1285: an expired entry takes the same success path; the English
    // note carries no "may have expired" rewrite).
    writeLimitsFile(root, { opus: { until: Date.now() - 1_000, at: Date.now() } });
    const lim = await post(c, cookie, "/api/limits/clear/opus", await nonceOf(c, cookie));
    expect((JSON.parse(lim.body) as { ok: boolean; message: string }).ok).toBe(true);
    expect((JSON.parse(lim.body) as { message: string }).message).toContain("Cleared the limit record of profile opus");
    expect(readLimitsPanel(root, new Date())).toEqual([]);
  });

  it("响应体的 message 也过脱敏（评审建议）：运行期登记的秘密值不出现在返回给页面的 message 里", async () => {
    const root = tempDir();
    const c = await started({ root });
    const cookie = await cookieFor(c);
    // 秘密值要能当交付 id（过 safeDelivery 的字符集）才会被拼进 message：取消一个不存在的交付，absent 的文案带 id。 /
    // The secret must double as a delivery id (safeDelivery's charset) to land in a message: cancelling a missing
    // delivery makes the absent copy carry the id.
    const secret = "hush-run-258val";
    registerSecret(secret);
    const r = await post(c, cookie, `/api/cancel/${secret}`, await nonceOf(c, cookie));
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(false);
    expect(out.message).not.toContain(secret);
    expect(out.message).toContain("***");
    // 操作日志那一行同样不带原值。 / The action log line carries the raw value neither.
    const line = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim();
    expect(line).not.toContain(secret);
    expect(line).toContain("***");
  });
});

// —— 人工决定路由（#1004）——
const ISSUE = "953";
/** 放行用例的 PR 号（待办缓存里 prOpen 项对上的那个）。 / The allow cases' PR number (the one a prOpen item in the to-do cache pairs up). */
const PR = "42";
const AGENT_LOGIN = "sandcastle-agent";
const HOST_LOGIN = "host-user";
const STUCK_BODY = [
  "<!-- sandcastle:needs-human -->",
  "要人拍板：接入方式选哪个。",
  "",
  "## 选项",
  "- A：webhook 直连 —— 改动小（推荐）",
  "- B：先走队列 —— 保守",
].join("\n");

/** 放行用例的关联议题正文：实现指引里有一行 `- **Protected**`，声明两条路径（放行解析的成功样板）。 / The allow cases' linked issue body: the implementation guide carries one `- **Protected**` line declaring two paths (the allow parse's working sample). */
const PROTECTED_BODY = [
  "放行用例的议题正文。",
  "",
  "## Implementation guide",
  "- 改 `src/console/actions.ts` 的放行分支",
  "- **Protected**：`src/trust.ts`、`src/protected-paths.ts/`",
].join("\n");

/** 假评论列表：最后一条（最新）是陌生作者伪装的卡住评论——作者过滤坏了就会被当成最新卡住评论。 / The fake comments: the last (newest) one is a stranger's fake stuck comment — a broken author filter would take it as the latest. */
const commentsFor = (): ForgeComment[] => [
  { body: "普通评论，没有标记", author: { login: "someone-else", bot: false } },
  { body: "agent 之前的普通进展评论", author: { login: AGENT_LOGIN, bot: true } },
  { body: STUCK_BODY, author: { login: AGENT_LOGIN, bot: true } },
  { body: "<!-- sandcastle:needs-human -->伪装\n\n## 选项\n- A：假的 —— 别信", author: { login: "stranger", bot: false } },
];

/** 记录调用的假 forge：commentIssue 可注入抛错（验 502），addLabel / removeLabel 也能（#1057 暂停 / 恢复的 502）；
 * issueState 可注入状态或抛错（#1057 评审意见 8：恢复先确认议题存在且打开）；ensureLabel / commentPr 记录调用并可
 * 抛错（#1059 放行的分步 502）；issue 返回关联议题正文（issueBody 注入、failIssue 抛错，#1059 评审意见 2：放行
 * 先解析指引的 Protected 路径），issues 记下读过的议题号；读与写都只记录，removedIds / addedIds 记下议题号
 * （#1057 断言动的是对的议题）。
 * / A call-recording fake forge: commentIssue can be made to throw (for the 502 case), and addLabel / removeLabel
 * too (#1057's pause / resume 502); issueState takes an injected state or a throw (review note 8 on #1057: resume
 * confirms the issue exists and is open first); ensureLabel / commentPr record their calls and can throw (#1059
 * allow's per-step 502); issue answers the linked issue's body (issueBody injects it, failIssue throws — review
 * note 2 on #1059: the allow parses the guide's Protected paths first), with issues noting the read issue numbers;
 * reads and writes are only recorded, with removedIds / addedIds noting the issue numbers (#1057 asserts the right
 * issue was touched). */
const fakeDecideForge = (o: { comments: ForgeComment[]; failComment?: Error; failRemove?: Error; failAdd?: Error; stuckIssues?: number[]; issueState?: IssueState; failState?: Error; openIssues?: { number: number; title: string }[]; failList?: Error; failEnsure?: Error; failPrComment?: Error; issueBody?: string; failIssue?: Error; issueUrl?: (id: string) => string | undefined }) => {
  // order 只记 #1059 放行关心的三个写调用（ensureLabel → addLabel → commentPr），断言放行的先后与「没混进别的写」。
  // / order records only the three write calls the #1059 allow cares about (ensureLabel → addLabel → commentPr),
  // asserting the allow's sequence and that no other write got mixed in.
  const calls = { reads: 0, listed: [] as string[][], comments: [] as string[], removed: [] as string[], added: [] as string[], removedIds: [] as string[], addedIds: [] as string[], states: [] as string[], ensured: [] as { name: string; color: string; desc: string }[], prComments: [] as { id: string; body: string }[], order: [] as string[], issues: [] as string[] };
  const forge = {
    // 带 stuck 标签的 open 议题（默认只有 ISSUE）；openIssues 注入设置页要的全体开着的议题（#1058，标题可查
    // 页面渲染），failList 让列表调用抛错。 / Open issues carrying the stuck label (ISSUE only by default);
    // openIssues injects every open issue the settings page wants (#1058, titles for the page to render), and
    // failList makes the listing call throw.
    listOpenIssues: (labels: string[]) => {
      calls.listed.push(labels);
      if (o.failList) throw o.failList;
      const src = o.openIssues ?? (o.stuckIssues ?? [Number(ISSUE)]).map((number) => ({ number, title: "" }));
      return src.map((i) => ({ number: i.number, title: i.title, body: "", labels, updatedAt: "" }));
    },
    issueComments: (): ForgeComment[] => {
      calls.reads++;
      return o.comments;
    },
    commentIssue: (id: string, body: string): void => {
      if (o.failComment) throw o.failComment;
      calls.comments.push(body);
    },
    // 放行（#1059）的第一步：确保 allow-protected 标签存在（名字、颜色、描述都记下）。 / The allow's (#1059) first
    // step: making sure the allow-protected label exists (the name, color and description all recorded).
    ensureLabel: (name: string, color: string, description: string): void => {
      if (o.failEnsure) throw o.failEnsure;
      calls.order.push(`ensureLabel ${name}`);
      calls.ensured.push({ name, color, desc: description });
    },
    // 放行（#1059）的最后一步：给 PR 本体发「经控制台放行」评论（记下发给哪个 PR）。 / The allow's (#1059) last
    // step: posting the "allowed via console" comment on the PR itself (which PR is recorded).
    commentPr: (id: string, body: string): void => {
      if (o.failPrComment) throw o.failPrComment;
      calls.order.push(`commentPr #${id}`);
      calls.prComments.push({ id, body });
    },
    addLabel: (id: string, label: string): void => {
      if (o.failAdd) throw o.failAdd;
      calls.order.push(`addLabel ${label} #${id}`);
      calls.added.push(label);
      calls.addedIds.push(id);
    },
    removeLabel: (id: string, label: string): void => {
      if (o.failRemove) throw o.failRemove;
      calls.removed.push(label);
      calls.removedIds.push(id);
    },
    // 议题状态默认 open，可注入 missing / closed 或让它抛错。 / The issue's state defaults to open; injectable
    // as missing / closed, or made to throw.
    issueState: (id: string): IssueState => {
      if (o.failState) throw o.failState;
      calls.states.push(id);
      return o.issueState ?? "open";
    },
    // 放行（#1059 评审意见 2）解析 Protected 路径前要读关联议题的正文：默认带 Protected 行（成功样板），issueBody
    // 整体换、failIssue 抛错（502 fail-closed）。 / Parsing the Protected paths (review note 2 on #1059) reads the
    // linked issue's body first: the default carries the Protected line (the working sample), issueBody swaps it
    // wholesale and failIssue throws (502 fail-closed).
    issue: (id: string): { title: string; body: string } => {
      // 先记录再抛错：502 用例断言 calls.issues 是 [ISSUE]，说的是「读已发出、只是失败」。 / Records first, throws
      // after: the 502 case asserts calls.issues is [ISSUE], meaning "the read went out and only failed".
      calls.issues.push(id);
      if (o.failIssue) throw o.failIssue;
      return { title: "", body: o.issueBody ?? PROTECTED_BODY };
    },
    // #1220：弹窗的「在 GitHub 查看完整评论」链接指向议题页；issueUrl 可注入，不给就没有这个方法（forge.ts 里
    // 它本来就是可选的）。 / #1220: the popup's "view the full comment on GitHub" link points at the issue page;
    // issueUrl is injectable, and without it the method is absent (it is optional in forge.ts to begin with).
    ...(o.issueUrl === undefined ? {} : { issueUrl: o.issueUrl }),
    viewerLogin: (): string => HOST_LOGIN,
  } as unknown as Forge;
  return { forge, calls };
};

/** 一份已拉取的待办缓存：默认一条 PR 对上 ISSUE 的 prOpen 项（放行的映射源），items 可整体换。 / A fetched to-do cache: by default one prOpen item pairing the PR with ISSUE (the allow's mapping source), items swappable wholesale. */
const todoState = (items: TodoItem[] = [{ kind: "prOpen", issue: ISSUE, title: "放行用例的 PR", pr: { id: PR }, waitedMs: 0, overdue: false }]): TodoState => ({ items, fetchedAt: new Date().toISOString() });

/** 人工决定、暂停 / 恢复与放行共用的 manage 依赖（带刷新计数；todo 给了才接待办缓存；viewer 可换成 agent 身份，放行的 agent 门用例要它）。 / The manage deps shared by the manual decision, pause / resume and allow (with a refresh counter; the to-do cache goes in only when given; viewer can be swapped for the agent identity — the allow's agent-gate case needs it). */
const manageDeps = (forge: Forge, todo?: TodoState, viewer: string = HOST_LOGIN): { deps: ManageDeps; refreshes: () => number } => {
  let refreshes = 0;
  return {
    deps: {
      forge,
      labels: { stuck: DEFAULT_LABELS.stuck, readyForHuman: DEFAULT_LABELS.readyForHuman, picked: DEFAULT_LABELS.picked, allowProtected: DEFAULT_LABELS.allowProtected, readyForAgent: DEFAULT_LABELS.readyForAgent },
      viewer,
      agentLogin: AGENT_LOGIN,
      refresh: () => {
        refreshes++;
      },
      ...(todo === undefined ? {} : { todo: () => todo }),
    },
    refreshes: () => refreshes,
  };
};

/** 带三道门与表单类型的 POST。 / A POST with all three gates and the form content type. */
const postForm = (c: { port: number }, cookie: string, path: string, nonce: string, body: string, contentType = "application/x-www-form-urlencoded"): Promise<{ status: number | undefined; body: string }> =>
  rawApi(c.port, path, { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce, contentType, body });

/** 把 SANDCASTLE_PROJECT_DIR 指到 root（#1058 的 only.txt 读写路径跟 configDir 走），返回恢复函数（finally 里调，不污染别的用例）。 / Points SANDCASTLE_PROJECT_DIR at root (#1058's only.txt reads and writes follow configDir), returning a restore function (call it in finally, no leaking into other cases). */
const pointProjectDir = (root: string): (() => void) => {
  const prev = process.env.SANDCASTLE_PROJECT_DIR;
  process.env.SANDCASTLE_PROJECT_DIR = root;
  return () => {
    if (prev === undefined) delete process.env.SANDCASTLE_PROJECT_DIR;
    else process.env.SANDCASTLE_PROJECT_DIR = prev;
  };
};

/** 设置页的 only.txt 路径（与被测代码同一个 configDir 规则）。 / The settings page's only.txt path (the same configDir rule as the code under test). */
const onlyPath = (root: string): string => join(root, "only.txt");

/** 断言一次 decide 回 409：只读了 stuck 标签列表，没发评论、没动标签、没刷新，日志一行 ok:false。 / Asserts one decide answers 409: only the stuck-label listing was read, nothing posted, no label touched, no refresh, one ok:false log line. */
const expectConflict = async (k: { comments: ForgeComment[]; stuckIssues?: number[]; form: string }): Promise<void> => {
  const root = tempDir();
  const { forge, calls } = fakeDecideForge({ comments: k.comments, stuckIssues: k.stuckIssues });
  const { deps, refreshes } = manageDeps(forge);
  const c = await started({ root, manage: deps });
  const cookie = await cookieFor(c);
  const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), k.form);
  expect(r.status, k.form).toBe(409);
  expect((JSON.parse(r.body) as { ok: boolean }).ok).toBe(false);
  expect(calls.listed).toEqual([[DEFAULT_LABELS.stuck]]);
  expect(calls.comments).toEqual([]);
  expect(calls.removed).toEqual([]);
  expect(calls.added).toEqual([]);
  await new Promise((resolve) => setImmediate(resolve));
  expect(refreshes()).toBe(0);
  const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
  expect(lines).toEqual([expect.objectContaining({ action: "decide", target: ISSUE, ok: false })]);
};

describe("人工决定路由（#1004）", () => {
  it("页面契约链路（#1008 验收标准 1）：GET /api/nonce → GET /api/stuck/953 得 A、B → POST /api/decide/953 choice=B 发「决定：B（经控制台）」、摘 stuck 与 ready-for-human、不加 decided", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor() });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    // 弹窗的三步契约：取 nonce → 读卡住原因与选项 → 提交决定（nonce 在前两步之间不核销，GET 不消费）。 / The
    // popup's three-step contract: fetch a nonce → read the stuck reason and options → submit the decision (the
    // nonce survives the two GETs, reads never spend it).
    const nonce = await nonceOf(c, cookie);
    const stuckRaw = await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie });
    expect(stuckRaw.status).toBe(200);
    const stuck = JSON.parse(stuckRaw.body) as { reason: string; options: { key: string; title: string }[] };
    expect(stuck.reason).toContain("要人拍板：接入方式选哪个。");
    expect(stuck.options.map((o) => o.key)).toEqual(["A", "B"]);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, nonce, "choice=B");
    expect(r.status).toBe(200);
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
    expect(calls.removed).toEqual([DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman]);
    expect(calls.added).toEqual([]);
  });

  it("卡住评论没有 ## 选项（#1008 验收标准 2）：/api/stuck 返回空 options（弹窗只显示文本框），text 提交照样发出决定评论", async () => {
    const root = tempDir();
    const comments: ForgeComment[] = [
      { body: "<!-- sandcastle:needs-human -->\n要人拍板：先修哪个。（没有列选项）", author: { login: AGENT_LOGIN, bot: true } },
    ];
    const { forge, calls } = fakeDecideForge({ comments });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const stuckRaw = await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie });
    expect(stuckRaw.status).toBe(200);
    const stuck = JSON.parse(stuckRaw.body) as { reason: string; options: string[] };
    expect(stuck.options).toEqual([]);
    expect(stuck.reason).toContain("要人拍板：先修哪个。");
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), `text=${encodeURIComponent("先修 A")}`);
    expect(r.status).toBe(200);
    expect(calls.comments[0]).toContain("决定：先修 A（经控制台）");
    expect(calls.removed).toEqual([DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman]);
  });

  it("choice=B 过三道门后发决定评论、摘 stuck / ready-for-human、从不加 decided；成功后立即刷新待办；日志记一行 decide（验收标准 1）", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor() });
    const { deps, refreshes } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=B");
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(true);
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
    expect(calls.removed).toEqual([DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman]);
    // 从不加 sandcastle:decided——评论以宿主机身份发出，标签状态机不能被控制台改写。 / Never adds
    // sandcastle:decided — the comment goes out under the host identity, the label state machine must stay
    // untouched by the console.
    expect(calls.added).toEqual([]);
    // 成功后 setImmediate 触发待办面板刷新。 / On success setImmediate fires the to-do panel's refresh.
    await new Promise((resolve) => setImmediate(resolve));
    expect(refreshes()).toBe(1);
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: "decide", target: ISSUE, ok: true });
  });

  it("agentLogin 配置不带 [bot] 后缀、卡住评论作者是 name[bot]：choice=B 照样认（同 src/main.ts 的 agentLogins）", async () => {
    const root = tempDir();
    const comments = commentsFor().map((c) => (c.author.login === AGENT_LOGIN ? { ...c, author: { login: `${AGENT_LOGIN}[bot]`, bot: true } } : c));
    const { forge, calls } = fakeDecideForge({ comments });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=B");
    expect(r.status).toBe(200);
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
    const s = await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie });
    expect((JSON.parse(s.body) as { options: { key: string }[] }).options.map((o) => o.key)).toEqual(["A", "B"]);
  });

  it("choice 校验（修订后口径）：必须是解析出的选项 key——不在选项里、非单个字母、同时带 choice 和 text、两个都不带都回 400 且不发评论不摘标签", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor() });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    // 逐个试：每次都要新 nonce（400 也把 nonce 用掉）。 / One by one: each attempt needs a fresh nonce (a 400
    // consumes one too).
    for (const form of ["choice=C", "choice=AB", "choice=b", "choice=", "choice=A&text=自己写", "text=自己写&choice=A", "other=1"]) {
      const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), form);
      expect(r.status, form).toBe(400);
    }
    // choice=C 读过评论（校验允许只读），但没发任何评论、没动任何标签。 / choice=C did read the comments
    // (validation may read), but posted nothing and touched no label.
    expect(calls.reads).toBeGreaterThanOrEqual(1);
    expect(calls.comments).toEqual([]);
    expect(calls.removed).toEqual([]);
    expect(calls.added).toEqual([]);
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; ok: boolean; target: string });
    expect(lines).toHaveLength(7);
    for (const l of lines) expect(l).toMatchObject({ action: "decide", ok: false, target: ISSUE });
  });

  it("text：发出的正文去掉全部 <!-- 与 -->，机器标记带不出去；只剩标记或超 2000 字回 400；正好 2000 字放行", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor() });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const marked = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), `text=${encodeURIComponent("按 A 改，先补测试 <!-- sandcastle:decided -->")}`);
    expect(marked.status).toBe(200);
    expect(calls.comments[0]).not.toContain("<!--");
    expect(calls.comments[0]).not.toContain("-->");
    expect(calls.comments[0]).toContain("按 A 改，先补测试");
    expect(calls.comments[0]).toContain("（经控制台）");
    // 只剩标记：去完为空回 400。 / Markers only: empty once stripped, 400.
    expect((await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), `text=${encodeURIComponent("<!---->")}`)).status).toBe(400);
    // 超长（2001）400，正好 2000 放行。 / Over-long (2001) 400, exactly 2000 passes.
    expect((await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), `text=${encodeURIComponent("x".repeat(2001))}`)).status).toBe(400);
    expect(calls.comments).toHaveLength(1);
    const boundary = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), `text=${encodeURIComponent("x".repeat(2000))}`);
    expect(boundary.status).toBe(200);
    expect(calls.comments).toHaveLength(2);
  });

  it("防护（验收标准 2）：三道门任一不过 403、议题号与请求体格式 4xx、超 8 KB 回 413、content-type 不对回 415，全程不调 forge", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor() });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const org = `http://127.0.0.1:${c.port}`;
    const path = `/api/decide/${ISSUE}`;
    // 无 nonce / 跨源 / 无 cookie / URL 带 token 的 POST 都 403。 / No nonce / cross-origin / no cookie / a token in
    // the URL: all 403.
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: org, contentType: "application/x-www-form-urlencoded", body: "choice=A" })).status).toBe(403);
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: "http://evil.example:80", nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded", body: "choice=A" })).status).toBe(403);
    expect((await rawApi(c.port, path, { method: "POST", origin: org, nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded", body: "choice=A" })).status).toBe(403);
    const token = new URL(c.url).searchParams.get("token")!;
    expect((await rawApi(c.port, `${path}?token=${token}`, { method: "POST", cookie, origin: org, nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded", body: "choice=A" })).status).toBe(403);
    // nonce 复用：第一次 400（C 不在选项里），同一 nonce 第二次 403。 / A nonce reused: first 400 (C is not among
    // the options), the same nonce a second time 403.
    const n = await nonceOf(c, cookie);
    expect((await postForm(c, cookie, path, n, "choice=C")).status).toBe(400);
    expect((await postForm(c, cookie, path, n, "choice=A")).status).toBe(403);
    // 议题号不合格式：非数字、超 9 位、坏编码都 400。 / Bad issue numbers: not digits, over 9 digits, broken
    // encoding — all 400.
    expect((await postForm(c, cookie, "/api/decide/abc", await nonceOf(c, cookie), "choice=A")).status).toBe(400);
    expect((await postForm(c, cookie, "/api/decide/1234567890", await nonceOf(c, cookie), "choice=A")).status).toBe(400);
    expect((await postForm(c, cookie, "/api/decide/%C3", await nonceOf(c, cookie), "choice=A")).status).toBe(400);
    // 请求体超过 8 KB（#1326 起 4 提 8，派活的 body 带草稿议题全文）回 413；content-type 不是表单回 415。
    // / A body over 8 KB (4 raised to 8 since #1326, a dispatch's body carries the full draft issue) 413; a
    // non-form content type 415.
    expect((await postForm(c, cookie, path, await nonceOf(c, cookie), `choice=A&pad=${"x".repeat(9000)}`)).status).toBe(413);
    expect((await postForm(c, cookie, path, await nonceOf(c, cookie), "choice=A", "text/plain")).status).toBe(415);
    // 没发过评论、没动过标签；唯一一次读是 choice=C 那次校验读（只读、允许）。 / Nothing posted, no label
    // touched; the only read is the choice=C validation read (read-only, allowed).
    expect(calls.reads).toBe(1);
    expect(calls.comments).toEqual([]);
    expect(calls.removed).toEqual([]);
    // 日志只记进了 handleAction 的 7 次尝试（无 cookie、token 进 URL、413、415 在鉴权层 / serveAction 就拒了，
    // 不进 handleAction 的 finish）；门拒的 target 记空串，校验拒的记议题号。 / The log carries only the 7 attempts
    // that reached handleAction (no-cookie, token-in-URL, 413 and 415 are refused in the auth layer / serveAction,
    // before handleAction's finish); gate rejections log an empty target, validation ones the issue number.
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(7);
    expect(lines.map((l) => l.target)).toEqual(["", "", ISSUE, "", "", "", ""]);
    for (const l of lines) expect(l).toMatchObject({ action: "decide", ok: false });
  });

  it("forge 抛错回 502、消息已脱敏，评论发不出去就不摘标签（验收标准 2）", async () => {
    const root = tempDir();
    const secret = "hush-run-258val";
    registerSecret(secret);
    const { forge, calls } = fakeDecideForge({ comments: commentsFor(), failComment: new Error(`gh api failed: ${secret}`) });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=A");
    expect(r.status).toBe(502);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(false);
    expect(out.message).not.toContain(secret);
    expect(out.message).toContain("***");
    // 评论没发出去，标签一个都没摘。 / No comment went out, no label was removed.
    expect(calls.removed).toEqual([]);
    const line = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim();
    expect(line).not.toContain(secret);
  });

  it("议题没有 stuck 标签回 409（kobe4cn PR 意见）：text 与 choice 都不发评论不摘标签，日志照记 ok:false", async () => {
    await expectConflict({ comments: commentsFor(), stuckIssues: [1], form: `text=${encodeURIComponent("就按 A")}` });
    await expectConflict({ comments: commentsFor(), stuckIssues: [], form: "choice=A" });
  });

  it("没有可信作者的卡住评论回 409（只有陌生作者伪装的不算）：text 也不发", async () => {
    await expectConflict({ comments: commentsFor().filter((c) => c.body !== STUCK_BODY), form: `text=${encodeURIComponent("就按 A")}` });
  });

  it("卡住评论之后已有可信作者的决定评论回 409：中英两种文案都认，choice 与 text 都不再发", async () => {
    await expectConflict({ comments: [...commentsFor(), { body: "Decision: A (via console)", author: { login: HOST_LOGIN, bot: false } }], form: "choice=B" });
    await expectConflict({ comments: [...commentsFor(), { body: "决定：先补测试（经控制台）", author: { login: HOST_LOGIN, bot: false } }], form: `text=${encodeURIComponent("再来一次")}` });
  });

  it("卡住评论之前的旧决定评论不算数：再次卡住后照样能决定", async () => {
    const root = tempDir();
    const comments = [{ body: "决定：A（经控制台）", author: { login: HOST_LOGIN, bot: false } }, ...commentsFor()];
    const { forge, calls } = fakeDecideForge({ comments });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    expect((await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=B")).status).toBe(200);
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
  });

  it("评论已发出、摘标签抛错：回 502 且写明「决定评论已发出」，commentIssue 恰好一次；英文同样分开说", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor(), failRemove: new Error("gh label failed") });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=B");
    expect(r.status).toBe(502);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(false);
    expect(out.message).toContain("已发出");
    expect(out.message).not.toContain("没有发出去");
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
    setTermLanguage("en", {});
    const r2 = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=B");
    expect(r2.status).toBe(502);
    expect((JSON.parse(r2.body) as { message: string }).message).toContain("was posted");
  });

  it("没接上 decide（项目配置或身份取不到）：decide 回 503、stuck 回 503，都不碰 forge", async () => {
    const root = tempDir();
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const n = await nonceOf(c, cookie);
    expect((await postForm(c, cookie, `/api/decide/${ISSUE}`, n, "choice=A")).status).toBe(503);
    expect((await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie })).status).toBe(503);
  });

  it("GET /api/stuck：只取可信作者的最新一条卡住评论（陌生作者的标记评论不采信），reason 去标记行、options 解析；议题号不合格 400、无 cookie 401、POST 405、forge 抛错 502（验收标准 3）", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor() });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie });
    expect(r.status).toBe(200);
    const stuck = JSON.parse(r.body) as { reason: string; options: { key: string; title: string; note: string }[]; mode: string };
    expect(stuck.reason).toContain("要人拍板：接入方式选哪个。");
    expect(stuck.reason).not.toContain("sandcastle:needs-human");
    expect(stuck.options).toEqual([
      { key: "A", title: "webhook 直连", note: "改动小（推荐）" },
      { key: "B", title: "先走队列", note: "保守" },
    ]);
    // #1220：有可信的 needs-human 问题就还是做决定。 / #1220: a trusted needs-human question still means decide.
    expect(stuck.mode).toBe("decide");
    // 议题号不合格式 400；无 cookie 401（读路由）；POST 到读路由 405。 / Bad issue numbers 400; no cookie 401 (a
    // read route); POST to a read route 405.
    expect((await rawApi(c.port, "/api/stuck/abc", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/stuck/%C3", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, `/api/stuck/${ISSUE}`, {})).status).toBe(401);
    expect((await rawApi(c.port, `/api/stuck/${ISSUE}`, { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce: await nonceOf(c, cookie) })).status).toBe(405);
    expect(calls.reads).toBe(1);
    // forge 抛错回 502。 / A throwing forge 502.
    const boom = fakeDecideForge({ comments: [] });
    (boom.forge as unknown as { issueComments: () => ForgeComment[] }).issueComments = () => {
      throw new Error("gh api comments failed");
    };
    const { deps: boomDeps } = manageDeps(boom.forge);
    const c2 = await started({ root: tempDir(), manage: boomDeps });
    expect((await rawApi(c2.port, `/api/stuck/${ISSUE}`, { cookie: await cookieFor(c2) })).status).toBe(502);
  });

  it("GET /api/stuck（#1220）：出错停下的卡住回 mode=error、归类短标签、剥前缀脱敏的摘录与议题链接；forge 没给 issueUrl 就没有 url 字段", async () => {
    const root = tempDir();
    const secret = "hush-err-secret";
    registerSecret(secret);
    // 出错停下：宿主机身份的沙箱出错评论，没有 needs-human 标记。 / Stopped on an error: the host identity's
    // sandbox-error comment, no needs-human marker.
    const { forge } = fakeDecideForge({
      comments: [{ body: `Sandcastle 停下了：沙箱出错：WorktreeError: Provider 'podman' create failed ${secret}`, author: { login: HOST_LOGIN, bot: false } }],
      issueUrl: (id) => `https://github.com/o/r/issues/${id}`,
    });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, `/api/stuck/${ISSUE}`, { cookie });
    expect(r.status).toBe(200);
    const stuck = JSON.parse(r.body) as { reason: string; options: unknown[]; decided: boolean; mode: string; category: string; excerpt: string; url: string };
    expect(stuck.mode).toBe("error");
    expect(stuck.category).toBe("沙箱出错");
    expect(stuck.excerpt).toBe(`沙箱出错：WorktreeError: Provider 'podman' create failed ***`);
    expect(stuck.reason).toBe("");
    expect(stuck.options).toEqual([]);
    expect(stuck.url).toBe(`https://github.com/o/r/issues/${ISSUE}`);
    // forge 没给 issueUrl 时响应不带 url 字段；门槛服务停下的归类是「门槛服务连不上」。 / Without the forge's
    // issueUrl the response carries no url field; a gate-service stop classifies as "gate service down".
    const plain = fakeDecideForge({ comments: [{ body: "Sandcastle 停下了：门槛依赖的服务连不上（`vitest`），重试用完仍未恢复。先把服务起来，再去掉 sandcastle:stuck。", author: { login: HOST_LOGIN, bot: false } }] });
    const { deps: deps2 } = manageDeps(plain.forge);
    const c3 = await started({ root: tempDir(), manage: deps2 });
    const r2 = await rawApi(c3.port, `/api/stuck/${ISSUE}`, { cookie: await cookieFor(c3) });
    const stuck2 = JSON.parse(r2.body) as { mode: string; category: string; url?: string };
    expect(stuck2.mode).toBe("error");
    expect(stuck2.category).toBe("门槛服务连不上");
    expect(stuck2).not.toHaveProperty("url");
  });

  it("GET /api/timeline：请求时现算七条泳道（没夹具的议题回全空）、整串 JSON 脱敏（日志名里的秘密值盖住）；议题号不合格 400、无 cookie 401、POST 405（#1030 验收标准 2）", async () => {
    const root = tempDir();
    const secret = "hush-token-9";
    registerSecret(secret);
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    // 日志名里埋秘密值：响应里必须被盖住（#1030 的整串 JSON 脱敏）。 / A secret planted in a log name: the response must cover it (#1030's whole-string JSON redaction).
    writeFileSync(join(root, ".sandcastle/logs", `sandcastle-issue-42-implement-42-1-${secret}.log`), "run\n");
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/timeline/42", { cookie });
    expect(r.status).toBe(200);
    const tl = JSON.parse(r.body) as { lanes: { lane: string; count: number; segments: { log?: string; approx?: boolean }[] }[] };
    expect(tl.lanes.map((l) => l.lane)).toEqual(["prep", "implement", "review", "gate", "pr", "accept", "merge"]);
    const impl = tl.lanes.find((l) => l.lane === "implement");
    expect(impl?.count).toBe(1);
    expect(impl?.segments[0]?.approx).toBe(true);
    expect(impl?.segments[0]?.log).toContain("***");
    expect(r.body).not.toContain(secret);
    expect(r.body.endsWith("\n")).toBe(true);
    // 议题号不合格式 400；无 cookie 401（读路由）；POST 到读路由 405。 / Bad issue numbers 400; no cookie 401 (a
    // read route); POST to a read route 405.
    expect((await rawApi(c.port, "/api/timeline/abc", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/timeline/%C3", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/timeline/42", {})).status).toBe(401);
    expect((await rawApi(c.port, "/api/timeline/42", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce: await nonceOf(c, cookie) })).status).toBe(405);
  });

  // 前缀检查：秘密值任何 ≥4 字的前缀都不能出现在响应里（原样或 JSON 转义后）。 / Prefix check: no prefix (≥4 chars) of the secret may appear in the response, raw or JSON-escaped.
  const expectNoSecretPrefix = (body: string, secret: string): void => {
    for (let n = 4; n <= secret.length; n++) {
      const p = secret.slice(0, n);
      expect(body).not.toContain(p);
      expect(body).not.toContain(JSON.stringify(p).slice(1, -1));
    }
  };

  it("GET /api/timeline：秘密值跨在日志名第 110–130 字（截断点 120）时先脱敏后截断，响应里不出现它的任何前缀（#1030 review）", async () => {
    const root = tempDir();
    const secret = "Zq7WvKpM9tRb2nLs8yHc";
    registerSecret(secret);
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    const head = "sandcastle-issue-42-implement-42-1-";
    const name = `${head}${"x".repeat(110 - head.length)}${secret}.log`;
    expect(name.indexOf(secret)).toBe(110);
    writeFileSync(join(root, ".sandcastle/logs", name), "run\n");
    const c = await started({ root });
    const r = await rawApi(c.port, "/api/timeline/42", { cookie: await cookieFor(c) });
    expect(r.status).toBe(200);
    const impl = (JSON.parse(r.body) as { lanes: { lane: string; segments: { log?: string }[] }[] }).lanes.find((l) => l.lane === "implement");
    expect(impl?.segments[0]?.log).toContain("***");
    expectNoSecretPrefix(r.body, secret);
  });

  it("GET /api/timeline：秘密值里带反斜杠（JSON 会转义）时序列化前逐个脱敏，响应里不出现它的任何前缀（#1030 review）", async () => {
    const root = tempDir();
    const secret = "Qd4\\Fj8sNw2\\Tk6";
    registerSecret(secret);
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/logs", `sandcastle-issue-42-implement-42-1-${secret}.log`), "run\n");
    const c = await started({ root });
    const r = await rawApi(c.port, "/api/timeline/42", { cookie: await cookieFor(c) });
    expect(r.status).toBe(200);
    const impl = (JSON.parse(r.body) as { lanes: { lane: string; segments: { log?: string }[] }[] }).lanes.find((l) => l.lane === "implement");
    expect(impl?.segments[0]?.log).toContain("***");
    expectNoSecretPrefix(r.body, secret);
  });

  it("GET /api/log：列表里的日志回尾部行、先脱敏再截断，整串 JSON 兜底脱敏；不在列表 / 名字不合规 404、坏议题号 400、无 cookie 401、POST 405（#1031 验收标准 1）", async () => {
    const root = tempDir();
    const secret = "hush-token-9";
    registerSecret(secret);
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/logs", "sandcastle-issue-42-implement-42-1.log"), `${"x".repeat(1990)}${secret} tail\nline2\n`);
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const file = encodeURIComponent("sandcastle-issue-42-implement-42-1.log");
    const r = await rawApi(c.port, `/api/log/42?file=${file}`, { cookie });
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { lines: string[]; pruned: boolean };
    expect(out.pruned).toBe(false);
    expect(out.lines).toHaveLength(2);
    // 先脱敏再截断：第 2000 字上的秘密值盖成 ***，前半段残片不明文出现；整串响应里也不出现。
    // Redact before truncate: the secret at char 2000 covers to ***, no plaintext fragment survives; the whole
    // response carries none either.
    expect(out.lines[0]).not.toContain(secret.slice(0, 10));
    expect(r.body).not.toContain(secret);
    expect(r.body.endsWith("\n")).toBe(true);
    // 不在列表里的名字和名字不合规同一个 404。 / A name absent from the listing and a malformed one share the same 404.
    expect((await rawApi(c.port, `/api/log/42?file=${encodeURIComponent("sandcastle-issue-42-implement-42-9.log")}`, { cookie })).status).toBe(404);
    expect((await rawApi(c.port, `/api/log/42?file=${encodeURIComponent("../x.log")}`, { cookie })).status).toBe(404);
    expect((await rawApi(c.port, "/api/log/42", { cookie })).status).toBe(404);
    expect((await rawApi(c.port, "/api/log/abc?file=x.log", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/log/%C3?file=x.log", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/log/42?file=x.log", {})).status).toBe(401);
    expect((await rawApi(c.port, "/api/log/42?file=x.log", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce: await nonceOf(c, cookie) })).status).toBe(405);
  });

  it.skipIf(process.getuid?.() === 0)(
    "GET /api/log：在列表里但读不了（无读权限）回 { pruned: true }，文件被清理时页面按「日志已被清理」处理（#1031 验收标准 1）",
    async () => {
      const root = tempDir();
      mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
      // chmod 000 制造「列表里是普通文件、openSync EACCES」（同名的目录占位已被 isFile 过滤挡在列表外，
      // 见 test/console-log-tail.test.ts）。 / chmod 000 fakes "a regular file in the listing, openSync
      // EACCES" (a same-named directory placeholder is kept out of the listing by the isFile filter, see
      // test/console-log-tail.test.ts).
      const p = join(root, ".sandcastle/logs", "gate-42-20260115-120000.log");
      writeFileSync(p, "gate\n");
      chmodSync(p, 0o000);
      const c = await started({ root });
      const r = await rawApi(c.port, `/api/log/42?file=${encodeURIComponent("gate-42-20260115-120000.log")}`, { cookie: await cookieFor(c) });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toEqual({ lines: [], pruned: true });
    },
  );

  it("GET /api/log：秘密值里带反斜杠（JSON 会转义）时逐行脱敏在前、整串兜底在后，响应里不出现它的任何前缀（#1031）", async () => {
    const root = tempDir();
    const secret = "Qd4\\Fj8sNw2\\Tk6";
    registerSecret(secret);
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/logs", "sandcastle-issue-42-implement-42-1.log"), `run ${secret}\n`);
    const c = await started({ root });
    const r = await rawApi(c.port, `/api/log/42?file=${encodeURIComponent("sandcastle-issue-42-implement-42-1.log")}`, { cookie: await cookieFor(c) });
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { lines: string[] }).lines[0]).toContain("***");
    expectNoSecretPrefix(r.body, secret);
  });

  it("GET /api/trends：请求时现算五张卡与每日折线（缺省 days=30、只认 7/30/90）、整串 JSON 兜底脱敏；days 不合格 400、无 cookie 401、POST 405（#1033 验收标准 2）", async () => {
    const root = tempDir();
    const secret = "hush-token-trends";
    registerSecret(secret);
    const dir = join(root, ".sandcastle/logs");
    mkdirSync(dir, { recursive: true });
    // 一条刚发生的合并（pr 字段里埋秘密值：响应体不该把它带出去）；没有交付历史 → 首次过门槛率按
    // fail-closed 是 0。 / One just-now merge (the secret planted in the pr field: the response body must
    // never carry it out); no delivery history → the first-pass rate sits at 0 by fail-closed.
    writeFileSync(join(dir, "merges.jsonl"), `${JSON.stringify({ issue: "42", pr: `12-${secret}`, at: new Date().toISOString() })}\n`);
    const c = await started({ root });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/trends", { cookie });
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { days: number; cards: { key: string; value: number | null; prev: number | null }[]; daily: { date: string; merged: number }[]; failures: unknown[] };
    // 缺省 days=30；卡片按固定顺序；折线补满 30 个点、周汇总至少覆盖本周。 / days defaults to 30; the cards
    // follow the fixed order; the polyline pads to 30 points and the weekly rows cover at least this week.
    expect(out.days).toBe(30);
    expect(out.cards.map((x) => x.key)).toEqual(["merged", "cycle", "firstPass", "interventions", "revert"]);
    // 前一窗口没有任何活动 → prev 按取不到算 null（#1156）。 / The previous window has no activity at all →
    // prev counts as unavailable, null (#1156).
    expect(out.cards[0]).toMatchObject({ value: 1, prev: null });
    expect(out.cards[2]?.value).toBe(0);
    // 回滚率（#1320）：窗内一条合并、没有 reverts.json（readReverts 按没有算）→ 值 0、前窗零合并 null。
    // / The revert rate (#1320): one in-window merge and no reverts.json (readReverts counts that as none) →
    // value 0, and null for a merge-less previous window.
    expect(out.cards[4]).toMatchObject({ value: 0, prev: null });
    expect(out.daily).toHaveLength(30);
    expect(out.failures.length).toBeGreaterThan(0);
    expect(r.body).not.toContain(secret);
    expectNoSecretPrefix(r.body, secret);
    expect(r.body.endsWith("\n")).toBe(true);
    // days 只认 7、30、90：7 与 90 都 200 且折线跟着变，8 / abc / 空串一律 400。 / days takes only 7, 30
    // and 90: 7 and 90 answer 200 with the polyline following, while 8 / abc / empty all 400.
    expect((await rawApi(c.port, "/api/trends?days=7", { cookie })).status).toBe(200);
    const d7 = JSON.parse((await rawApi(c.port, "/api/trends?days=7", { cookie })).body) as { days: number; daily: unknown[] };
    expect(d7.days).toBe(7);
    expect(d7.daily).toHaveLength(7);
    const d90 = JSON.parse((await rawApi(c.port, "/api/trends?days=90", { cookie })).body) as { days: number; daily: unknown[] };
    expect(d90.days).toBe(90);
    expect(d90.daily).toHaveLength(90);
    expect((await rawApi(c.port, "/api/trends?days=8", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/trends?days=abc", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/trends?days=", { cookie })).status).toBe(400);
    // 重复给出多个 days 一律 400：两个合法值、一合法一非法都不许过——不能让前面的合法值把后面的非法值吞掉。
    // / Several days params at once always 400: two legal values, or one legal and one broken, none may
    // through — an earlier legal value must not swallow a later invalid one.
    expect((await rawApi(c.port, "/api/trends?days=7&days=90", { cookie })).status).toBe(400);
    expect((await rawApi(c.port, "/api/trends?days=90&days=abc", { cookie })).status).toBe(400);
    // 无 cookie 401（读路由）；POST 到读路由 405。 / No cookie 401 (a read route); POST to a read route 405.
    expect((await rawApi(c.port, "/api/trends", {})).status).toBe(401);
    expect((await rawApi(c.port, "/api/trends", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce: await nonceOf(c, cookie) })).status).toBe(405);
  });

  it("GET /api/factory：请求时按登记文件逐项目现算（好卡数字、错卡只标自己、合计相加）；秘密值不出现在响应、无 cookie 401、POST 405（#1321 验收标准 3）", async () => {
    const secret = "hush-token-factory";
    registerSecret(secret);
    // 一个好项目：sandpipe 配置 + 一条在跑交付 + 一条刚发生的合并。 / One good project: the sandpipe config,
    // one running delivery, and one just-now merge.
    const good = tempDir();
    mkdirSync(join(good, ".sandcastle"), { recursive: true });
    writeFileSync(join(good, ".sandcastle", CONFIG_FILE), "// 测试项目\n");
    saveDeliveryState(good, {
      repo: good, issue: "258", delivery: "d-258", attempt: 1, attempts: 1,
      phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40), slotState: "working",
    });
    mkdirSync(join(good, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(good, MERGES_FILE), `${JSON.stringify({ issue: "42", pr: "12", at: new Date().toISOString() })}\n`);
    // 登记文件写在另一个临时目录：一个好项目（名字里埋秘密值）加一个不存在的路径。 / The registry lives in
    // another temp dir: one good project (the secret planted in its display name) plus a missing path.
    const registry = join(tempDir(), "projects.json");
    writeFileSync(registry, JSON.stringify([{ path: good, name: `工厂 ${secret}` }, { path: join(tempDir(), "gone") }]));
    // 控制台自己的目录（这里不是 sandpipe 项目）没登记：照样排最前面出一张带 unregistered 的卡（#1408）。
    // The console's own directory (no sandpipe project here) is unregistered: its flagged card still rides first (#1408).
    const root = tempDir();
    const c = await started({ root, projectsFile: registry });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/factory", { cookie });
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as {
      empty: boolean; error?: string;
      totals: { running: number; mergedToday: number; review: number | null; stuck: number | null; revertRate: number | null; forgeIncomplete: boolean };
      projects: { name: string; path: string; error?: string; unregistered?: boolean; controller: string; counts: { running: number; mergedToday: number }; revertRate: number | null }[];
    };
    expect(out.empty).toBe(false);
    expect(out.error).toBeUndefined();
    expect(out.projects).toHaveLength(3);
    // 当前项目的目录不是 sandpipe 项目：出的是 notProject 错卡、带 unregistered，不计入合计（#1408）。
    // The current project's directory is no sandpipe project: a notProject errored card with unregistered, outside the totals (#1408).
    expect(out.projects[0]).toMatchObject({ path: realpathSync(root), error: "notProject", unregistered: true });
    // 好卡：在做 1、今日合并 1、30 天 1 合并 0 回滚 → 回滚率 0；没有租约 → offline。 / The good card: 1
    // running, 1 merged today, 1 merge in 30 days with 0 reverts → rate 0; no lease → offline.
    expect(out.projects[1]).toMatchObject({ name: "工厂 ***", path: good, controller: "offline", counts: { running: 1, mergedToday: 1 }, revertRate: 0, merged30: 1, reverted30: 0 });
    expect(out.projects[2]?.error).toBe("missing");
    // 合计只加好卡；好项目没有工厂快照，待审 / 卡住是 null（不是 0）并标出不全。 / The totals sum the good cards only; the good project has no factory snapshot, so review / stuck are null (never 0) and flagged incomplete.
    expect(out.totals).toEqual({ running: 1, mergedToday: 1, revertRate: 0, review: null, stuck: null, forgeIncomplete: true });
    expect(r.body).not.toContain(secret);
    expectNoSecretPrefix(r.body, secret);
    expect(r.body.endsWith("\n")).toBe(true);
    // 无 cookie 401（读路由）；POST 到读路由 405。 / No cookie 401 (a read route); POST to a read route 405.
    expect((await rawApi(c.port, "/api/factory", {})).status).toBe(401);
    expect((await rawApi(c.port, "/api/factory", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce: await nonceOf(c, cookie) })).status).toBe(405);
  });

  it("matchApiRoute 认 /api/rules → { kind: \"rules\" }，子路径不认（#1341）", () => {
    expect(matchApiRoute("/api/rules")).toEqual({ kind: "rules" });
    expect(matchApiRoute("/api/rules/1")).toBeNull();
  });

  it("GET /api/rules：每次请求都重读配置（改写后条目跟着变）、条目按配置推、秘密值不出现在响应；无 cookie 401、POST 405、没注入 503、配置读不出 502（fail-closed）（#1341 验收标准 2）", async () => {
    const secret = "hush-token-rules";
    registerSecret(secret);
    const root = tempDir();
    const cfgDir = join(root, ".sandcastle");
    mkdirSync(cfgDir, { recursive: true });
    const cfg = join(cfgDir, CONFIG_FILE);
    // 配置里埋一条带秘密值的保护路径：逐字段脱敏（boardRules 的 redact）负责让它出不了门。 / The config plants
    // a protected path carrying the secret: the per-field redaction (boardRules's redact) keeps it from leaving.
    const body = (over: string) =>
      `import { defineProject } from ${JSON.stringify(resolve("src/profile.ts"))};\nexport default defineProject({ install: { onSandboxReady: "x" }, gate: { script: () => "true", testFile: /t/, typecheck: "true" }, isolation: { env: () => ({}) }, ${over} });`;
    writeFileSync(cfg, body(`maxParallel: 5, protectedPaths: [/^src\\/trust\\.ts$/, /${secret}/], labels: { humanMerge: "hm" }`));
    // ui() 的接线同款：fresh 重读 + boardRules 过控制台脱敏；configDir 走 SANDCASTLE_PROJECT_DIR 指到临时目录。 / The same wiring as ui(): a fresh re-read plus boardRules over the console's redactor; configDir points at the temp directory via SANDCASTLE_PROJECT_DIR.
    const restore = pointProjectDir(cfgDir);
    try {
      const c = await started({ root, rules: () => loadProject(undefined, { fresh: true }).then((p) => boardRules(p, consoleRedactor(root))) });
      const cookie = await cookieFor(c);
      const r1 = await rawApi(c.port, "/api/rules", { cookie });
      expect(r1.status).toBe(200);
      expect(JSON.parse(r1.body)).toEqual([
        { kind: "protected", paths: ["^src\\/trust\\.ts$", "***"] },
        { kind: "humanMerge", label: "hm" },
        { kind: "parallel", n: 5 },
        { kind: "onePr" },
      ]);
      expect(r1.body).not.toContain(secret);
      expectNoSecretPrefix(r1.body, secret);
      expect(r1.body.endsWith("\n")).toBe(true);
      // 改写配置（utimes 拨动 mtime，确保 fresh 的 query 变）→ 再请求跟着变：不缓存，配置改了刷新就变。 /
      // Rewrite the config (utimes nudges the mtime so fresh's query changes) → the next request follows: no
      // cache, a rewrite shows up on refresh.
      writeFileSync(cfg, body("maxParallel: 3, browser: { pagePaths: [/^src\\/console\\//] }"));
      utimesSync(cfg, new Date(), new Date(Date.now() + 5_000));
      const r2 = await rawApi(c.port, "/api/rules", { cookie });
      expect(r2.status).toBe(200);
      expect(JSON.parse(r2.body)).toEqual([
        { kind: "humanMerge", label: "sandcastle:human-merge" },
        { kind: "browser" },
        { kind: "parallel", n: 3 },
        { kind: "onePr" },
      ]);
      // 无 cookie 401（读路由）；POST 到读路由 405。 / No cookie 401 (a read route); POST to a read route 405.
      expect((await rawApi(c.port, "/api/rules", {})).status).toBe(401);
      expect((await rawApi(c.port, "/api/rules", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce: await nonceOf(c, cookie) })).status).toBe(405);
      // 配置读不出 502（fail-closed）：配置删掉后 fresh 读不到就抛，绝不回空列表冒充「没有规则」。 / An
      // unreadable config 502s (fail-closed): with the config removed, fresh throws instead of answering an
      // empty list posing as "no rules".
      rmSync(cfg);
      expect((await rawApi(c.port, "/api/rules", { cookie })).status).toBe(502);
    } finally {
      restore();
    }
    // 没注入 rules 503：不能让页面把「没接上」读成「没有规则」。 / rules unwired 503: the page must not read
    // "unwired" as "no rules".
    const c2 = await started({ root: tempDir() });
    expect((await rawApi(c2.port, "/api/rules", { cookie: await cookieFor(c2) })).status).toBe(503);
  });

  it("GET /api/factory：每个项目用它自己 .sandcastle/.env 里的凭据脱敏——两个项目各自的 GH_TOKEN 埋进登记显示名，响应里都不出现，控制台进程自己的 .env 不用含它们（#1321 review）", async () => {
    const tokenA = "ghp-route-red-aaaa";
    const tokenB = "ghp-route-red-bbbb";
    // 两个项目各自的 .sandcastle/.env 放不同的 GH_TOKEN；服务端 root（控制台进程 cwd）自己的 .env 不写这两个值，
    // 每张卡只能靠该项目自己的 .env 脱敏。 / Two projects each carry a different GH_TOKEN in their own
    // .sandcastle/.env; the server root's (the console process's cwd) own .env never holds either, so each card can
    // only be redacted through that project's own .env.
    const mk = (token: string): string => {
      const d = tempDir();
      mkdirSync(join(d, ".sandcastle"), { recursive: true });
      writeFileSync(join(d, ".sandcastle", CONFIG_FILE), "// 测试项目\n");
      writeFileSync(join(d, ".sandcastle", ".env"), `GH_TOKEN=${token}\n`);
      return d;
    };
    const a = mk(tokenA);
    const b = mk(tokenB);
    // 各自 .env 里的值埋进各自的登记显示名；卡住原因等字段 #1323 接上时走同一条每项目 redactor。
    // Each project's own .env value planted in its own registry display name; the stuck-reason and other fields
    // ride the same per-project redactor once #1323 wires them up.
    const registry = join(tempDir(), "projects.json");
    writeFileSync(registry, JSON.stringify([{ path: a, name: `甲 ${tokenA}` }, { path: b, name: `乙 ${tokenB}` }]));
    const c = await started({ root: tempDir(), projectsFile: registry });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/factory", { cookie });
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { projects: { name: string; path: string; unregistered?: boolean }[] };
    // 第一张是控制台自己的目录（没登记，#1408），两张登记的卡排在后面。 / The first card is the console's own
    // directory (unregistered, #1408); the two registered cards follow it.
    expect(out.projects).toHaveLength(3);
    expect(out.projects[0]?.unregistered).toBe(true);
    expect(out.projects[1]).toMatchObject({ name: "甲 ***", path: a });
    expect(out.projects[2]).toMatchObject({ name: "乙 ***", path: b });
    // 整串响应里两个 token 都不出现（含逐前缀）。 / Neither token appears anywhere in the whole body (prefixes too).
    for (const token of [tokenA, tokenB]) {
      expect(r.body).not.toContain(token);
      for (let n = 4; n <= token.length; n++) {
        const p = token.slice(0, n);
        expect(r.body).not.toContain(p);
        expect(r.body).not.toContain(JSON.stringify(p).slice(1, -1));
      }
    }
  });

  it("GET /api/factory：控制台进程设了绝对路径的 SANDCASTLE_PROJECT_DIR（目录里有自己的 .env）时，每个项目仍按它自己的 <root>/.sandcastle/.env 脱敏（#1321 review 3）", async () => {
    const tokenA = "ghp-route-pdir-aaaa";
    const tokenB = "ghp-route-pdir-bbbb";
    const other = tempDir();
    writeFileSync(join(other, ".env"), "GH_TOKEN=ghp-console-own-zzzz\n");
    const mk = (token: string): string => {
      const d = tempDir();
      mkdirSync(join(d, ".sandcastle"), { recursive: true });
      writeFileSync(join(d, ".sandcastle", CONFIG_FILE), "// 测试项目\n");
      writeFileSync(join(d, ".sandcastle", ".env"), `GH_TOKEN=${token}\n`);
      return d;
    };
    const a = mk(tokenA);
    const b = mk(tokenB);
    const registry = join(tempDir(), "projects.json");
    writeFileSync(registry, JSON.stringify([{ path: a, name: `甲 ${tokenA}` }, { path: b, name: `乙 ${tokenB}` }]));
    const saved = process.env.SANDCASTLE_PROJECT_DIR;
    process.env.SANDCASTLE_PROJECT_DIR = other;
    try {
      const c = await started({ root: tempDir(), projectsFile: registry });
      const r = await rawApi(c.port, "/api/factory", { cookie: await cookieFor(c) });
      expect(r.status).toBe(200);
      const out = JSON.parse(r.body) as { projects: { name: string; unregistered?: boolean }[] };
      // 第一张是控制台自己的目录（没登记，#1408）。 / The first card is the console's own directory (unregistered, #1408).
      expect(out.projects[0]?.unregistered).toBe(true);
      expect(out.projects.slice(1).map((p) => p.name)).toEqual(["甲 ***", "乙 ***"]);
      for (const token of [tokenA, tokenB]) {
        for (let n = 4; n <= token.length; n++) expect(r.body).not.toContain(token.slice(0, n));
      }
    } finally {
      if (saved === undefined) delete process.env.SANDCASTLE_PROJECT_DIR;
      else process.env.SANDCASTLE_PROJECT_DIR = saved;
    }
  });

  it("GET /api/factory：登记文件坏 → 200 带 error 不抛（fail-closed）；空登记表 → empty:true（#1321 验收标准 1）", async () => {
    const bad = join(tempDir(), "projects.json");
    writeFileSync(bad, "这不是 json");
    const root = tempDir();
    const c = await started({ root, projectsFile: bad });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/factory", { cookie });
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { empty: boolean; error?: string; projects: { path: string; unregistered?: boolean }[] };
    expect(out.empty).toBe(false);
    expect(out.error).toContain("登记文件不是合法 JSON");
    // 登记坏了照样给出当前项目的卡（#1408）：这里 root 不是 sandpipe 项目，所以是带标志的错卡。
    // A broken registry still answers the current project's card (#1408): root is no sandpipe project here, so a flagged errored card.
    expect(out.projects).toMatchObject([{ path: realpathSync(root), error: "notProject", unregistered: true }]);
    // 空登记表：empty:true、没有 error，只有当前项目的卡（#1408）。 / An empty registry: empty:true, no error, and only the current project's card (#1408).
    const empty = join(tempDir(), "projects.json");
    writeFileSync(empty, "[]");
    const root2 = tempDir();
    const c2 = await started({ root: root2, projectsFile: empty });
    const r2 = await rawApi(c2.port, "/api/factory", { cookie: await cookieFor(c2) });
    expect(r2.status).toBe(200);
    const out2 = JSON.parse(r2.body) as { empty: boolean; error?: string; projects: { path: string; unregistered?: boolean }[] };
    expect(out2.empty).toBe(true);
    expect(out2.error).toBeUndefined();
    expect(out2.projects).toMatchObject([{ path: realpathSync(root2), error: "notProject", unregistered: true }]);
  });

  it("GET /api/factory 始终带当前项目的卡（#1408 验收标准 1）：控制台 root 是没登记的 sandpipe 项目 → 卡带 unregistered:true、排最前面、计入合计；root 经符号链接打开而已登记真实路径 → 只出登记的那张、不带标志；登记文件不存在 → empty:true 加当前项目卡", async () => {
    const mk = (): string => {
      const d = tempDir();
      mkdirSync(join(d, ".sandcastle"), { recursive: true });
      writeFileSync(join(d, ".sandcastle", CONFIG_FILE), "// 测试项目\n");
      return d;
    };
    // 当前项目：一条在跑交付、一条刚发生的合并。 / The current project: one running delivery and one just-now merge.
    const root = mk();
    saveDeliveryState(root, {
      repo: root, issue: "1408", delivery: "d-1408", attempt: 1, attempts: 1,
      phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40), slotState: "working",
    });
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(root, MERGES_FILE), `${JSON.stringify({ issue: "7", pr: "70", at: new Date().toISOString() })}\n`);
    const other = mk();
    type Overview = {
      empty: boolean; error?: string;
      totals: { running: number; mergedToday: number; revertRate: number | null; review: number | null; stuck: number | null; forgeIncomplete: boolean };
      projects: { name: string; path: string; unregistered?: boolean; error?: string; counts: { running: number; mergedToday: number } }[];
    };
    // 登记里只有别的项目：当前项目卡带标志排最前面，在做 / 今日合并把它加进合计。 / The registry holds only
    // another project: the current project's flagged card rides first, and running / merged today count it in.
    const registry = join(tempDir(), "projects.json");
    writeFileSync(registry, JSON.stringify([{ path: other, name: "别的项目" }]));
    const c = await started({ root, projectsFile: registry });
    const out = JSON.parse((await rawApi(c.port, "/api/factory", { cookie: await cookieFor(c) })).body) as Overview;
    expect(out).toMatchObject({ empty: false });
    expect(out.error).toBeUndefined();
    expect(out.projects.map((p) => p.name)).toEqual([basename(root), "别的项目"]);
    expect(out.projects[0]).toMatchObject({ path: realpathSync(root), unregistered: true, counts: { running: 1, mergedToday: 1 } });
    expect(out.projects[0]?.error).toBeUndefined();
    expect(out.projects[1]).not.toHaveProperty("unregistered");
    expect(out.totals).toEqual({ running: 1, mergedToday: 1, revertRate: 0, review: null, stuck: null, forgeIncomplete: true });
    // 当前项目经符号链接打开、登记的是真实路径：按真实路径认出来，只出登记的那张、不带标志、合计不重复加。
    // The current project opened through a symlink while the registry holds the real path: recognized by real path,
    // so only the registered card appears, without the flag, and the totals never count it twice.
    const viaLink = join(tempDir(), "link");
    symlinkSync(root, viaLink);
    writeFileSync(registry, JSON.stringify([{ path: root, name: "本店" }, { path: other, name: "别的项目" }]));
    const c2 = await started({ root: viaLink, projectsFile: registry });
    const out2 = JSON.parse((await rawApi(c2.port, "/api/factory", { cookie: await cookieFor(c2) })).body) as Overview;
    expect(out2.projects.map((p) => p.name)).toEqual(["本店", "别的项目"]);
    expect(JSON.stringify(out2)).not.toContain("unregistered");
    expect(out2.totals).toMatchObject({ running: 1, mergedToday: 1 });
    // 登记文件不存在：按空表读，empty:true，当前项目卡照出、计入合计。 / A missing registry file reads as an
    // empty one: empty:true, with the current project's card still there and inside the totals.
    const c3 = await started({ root, projectsFile: join(tempDir(), "projects.json") });
    const out3 = JSON.parse((await rawApi(c3.port, "/api/factory", { cookie: await cookieFor(c3) })).body) as Overview;
    expect(out3).toMatchObject({ empty: true });
    expect(out3.error).toBeUndefined();
    expect(out3.projects).toMatchObject([{ path: realpathSync(root), unregistered: true, counts: { running: 1, mergedToday: 1 } }]);
    expect(out3.totals).toMatchObject({ running: 1, mergedToday: 1 });
  });

  it("文案分两路：终端语言 en 时响应 message 是英文，评论正文仍按项目语言（SANDPIPE_LANG=zh）是中文", async () => {
    setTermLanguage("en", {});
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor() });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=B");
    expect(r.status).toBe(200);
    expect((JSON.parse(r.body) as { message: string }).message).toContain(`The decision was posted to issue #${ISSUE}`);
    // 评论正文跟项目语言（i18n 的 messages()），不跟终端语言。 / The comment body follows the project language
    // (i18n's messages()), not the terminal language.
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
  });
});

// —— 暂停 / 恢复议题（#1057）——
describe("暂停 / 恢复议题（#1057）", () => {
  it("防护（验收标准 1）：缺 nonce、跨源、nonce 重用、缺 cookie、token 进 URL、content-type 不对都挡下，议题号非法 400、没接 manage 503，全程不调 forge；到过 handleAction 的尝试各记一行日志", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const org = `http://127.0.0.1:${c.port}`;
    const path = "/api/issue-pause/953";
    // 无 nonce / 跨源 / 无 cookie / URL 带 token 都 403。 / No nonce / cross-origin / no cookie / a token in the
    // URL: all 403.
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: org, contentType: "application/x-www-form-urlencoded" })).status).toBe(403);
    expect((await rawApi(c.port, path, { method: "POST", cookie, origin: "http://evil.example:80", nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded" })).status).toBe(403);
    expect((await rawApi(c.port, path, { method: "POST", origin: org, nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded" })).status).toBe(403);
    const token = new URL(c.url).searchParams.get("token")!;
    expect((await rawApi(c.port, `${path}?token=${token}`, { method: "POST", cookie, origin: org, nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded" })).status).toBe(403);
    // content-type 不是表单回 415；nonce 重用：第一次 400（议题号非法，用 abc 路径——好议题号会 200 把 nonce
    // 消费成一次成功操作），第二次 403。 / A non-form content type 415; a nonce reused: first 400 (the issue
    // number is malformed — the abc path, since a good number would answer 200 and spend the nonce on a real
    // action), then 403.
    expect((await postForm(c, cookie, path, await nonceOf(c, cookie), "", "text/plain")).status).toBe(415);
    const n = await nonceOf(c, cookie);
    expect((await postForm(c, cookie, "/api/issue-pause/abc", n, "")).status).toBe(400);
    expect((await postForm(c, cookie, "/api/issue-pause/abc", n, "")).status).toBe(403);
    // 议题号不合格式：非数字、超 9 位、坏编码都 400。 / Bad issue numbers: not digits, over 9 digits, broken
    // encoding — all 400.
    expect((await postForm(c, cookie, "/api/issue-pause/abc", await nonceOf(c, cookie), "")).status).toBe(400);
    expect((await postForm(c, cookie, "/api/issue-unpause/1234567890", await nonceOf(c, cookie), "")).status).toBe(400);
    expect((await postForm(c, cookie, "/api/issue-unpause/%C3", await nonceOf(c, cookie), "")).status).toBe(400);
    // 没接 manage：decide 照旧 503，暂停 / 恢复也是 503。 / Without manage: decide stays 503, and pause / resume
    // are 503 too.
    const c2 = await started({ root: tempDir() });
    const cookie2 = await cookieFor(c2);
    expect((await postForm(c2, cookie2, "/api/issue-pause/953", await nonceOf(c2, cookie2), "")).status).toBe(503);
    expect((await postForm(c2, cookie2, "/api/issue-unpause/953", await nonceOf(c2, cookie2), "")).status).toBe(503);
    // forge 全程没被调：没读评论、没列议题、没动标签。 / The forge was never touched: no comment read, no label
    // listing, no label moved.
    expect(calls.reads).toBe(0);
    expect(calls.listed).toEqual([]);
    expect(calls.comments).toEqual([]);
    expect(calls.removed).toEqual([]);
    expect(calls.added).toEqual([]);
    // 日志只记到过 handleAction 的尝试（无 cookie、token 进 URL、415 在鉴权层 / serveAction 就拒了）：无 nonce、
    // 跨源、重用的 400 与 403、三个非法议题号，共 7 行，target 都记空串（门拒与 decode 失败都没有 target）。
    // The log only carries the attempts that reached handleAction (no-cookie, token-in-URL and 415 are refused in
    // the auth layer / serveAction): no-nonce, cross-origin, the reuse's 400 and 403, and the three malformed issue
    // numbers — 7 lines, all with an empty target (gates and decode failures have no target).
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(7);
    expect(lines.slice(0, 5)).toEqual(lines.slice(0, 5).map(() => expect.objectContaining({ action: "issue-pause", target: "", ok: false })));
    expect(lines[5]).toMatchObject({ action: "issue-unpause", target: "", ok: false });
    expect(lines[6]).toMatchObject({ action: "issue-unpause", target: "", ok: false });
  });

  it("暂停正在运行的议题默认不取消（验收标准 2）：摘 picked 标签、不写取消请求文件、日志一行 ok:true", async () => {
    const root = runningRoot();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, "/api/issue-pause/258", await nonceOf(c, cookie), "");
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(true);
    expect(out.message).toContain("议题 #258 已暂停");
    expect(calls.removed).toEqual([DEFAULT_LABELS.picked]);
    expect(calls.removedIds).toEqual(["258"]);
    expect(calls.added).toEqual([]);
    // 258 有在跑交付，但表单没带 cancel=1：一个取消请求文件都不写。 / Issue 258 has a running delivery, but the
    // form carries no cancel=1: not a single cancellation request file is written.
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: "issue-pause", target: "258", ok: true });
  });

  it("cancel=1 才取消：交付 id 只认服务端 runningDeliveries 查到的，表单传来的一律不信（验收标准 2）", async () => {
    const root = runningRoot();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    // 表单里的 delivery=777-bogus 不采信：写出的文件名是服务端查到的 258 的交付 id。 / The form's
    // delivery=777-bogus is never trusted: the file written is named after the delivery id the server itself
    // found for 258.
    const r = await postForm(c, cookie, "/api/issue-pause/258", await nonceOf(c, cookie), "cancel=1&delivery=777-bogus");
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(true);
    expect(out.message).toContain("已请求取消 1 个在跑交付");
    expect(calls.removed).toEqual([DEFAULT_LABELS.picked]);
    expect(readdirSync(join(root, CANCEL_REQUESTS_DIR)).sort()).toEqual(["cancel-258-20261129040735"]);
    const v = JSON.parse(readFileSync(join(root, CANCEL_REQUESTS_DIR, "cancel-258-20261129040735"), "utf8")) as { delivery: string; source: string };
    expect(v.delivery).toBe("258-20261129040735");
    expect(v.source).toBe("console");
    // 日志一行 ok:true。 / One ok:true log line.
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: "issue-pause", target: "258", ok: true });
  });

  it("cancel=1 但没有在跑的交付：照常成功且不写文件", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, "/api/issue-pause/953", await nonceOf(c, cookie), "cancel=1");
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(true);
    expect(out.message).toContain("没有在跑的交付");
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
    expect(calls.removed).toEqual([DEFAULT_LABELS.picked]);
  });

  it("恢复：加回 picked 标签、表单被忽略（带着 cancel=1 与真交付 id 也不取消）（验收标准 1、2）", async () => {
    const root = runningRoot();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, "/api/issue-unpause/258", await nonceOf(c, cookie), `cancel=1&delivery=${encodeURIComponent("258-20261129040735")}`);
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(true);
    expect(out.message).toContain("议题 #258 已恢复");
    expect(calls.added).toEqual([DEFAULT_LABELS.picked]);
    expect(calls.addedIds).toEqual(["258"]);
    expect(calls.removed).toEqual([]);
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: "issue-unpause", target: "258", ok: true });
  });

  it("议题号 0、01、007 非法（评审意见 1）：decide、暂停、恢复都回 400 且 forge 全程未被调", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    // 真实 gh 把 01 当成 #1、0 不是合法议题号：前导 0 与全 0 都算格式不对（decodeIssueNumber 的正则口径）。 /
    // Real gh reads 01 as #1, and 0 is no legal issue number: leading zeros and bare zero are all bad format
    // (decodeIssueNumber's regex).
    for (const n of ["0", "01", "007"]) {
      expect((await postForm(c, cookie, `/api/decide/${n}`, await nonceOf(c, cookie), "choice=A")).status).toBe(400);
      expect((await postForm(c, cookie, `/api/issue-pause/${n}`, await nonceOf(c, cookie), "")).status).toBe(400);
      expect((await postForm(c, cookie, `/api/issue-unpause/${n}`, await nonceOf(c, cookie), "")).status).toBe(400);
    }
    expect(calls.comments).toEqual([]);
    expect(calls.removed).toEqual([]);
    expect(calls.added).toEqual([]);
    expect(calls.states).toEqual([]);
  });

  it("恢复先确认议题存在且打开（评审意见 8）：missing 404、closed 409、issueState 抛错 502，都不调 addLabel、各记一行日志；暂停不做这道门", async () => {
    const setup = (o: { issueState?: IssueState; failState?: Error }) => {
      const root = tempDir();
      const { forge, calls } = fakeDecideForge({ comments: [], ...o });
      return { root, forge, calls };
    };
    // missing：平台确认没有这个议题号，404、不加标签。 / missing: the forge confirms no such number — 404, no
    // label added.
    const miss = setup({ issueState: "missing" });
    const c1 = await started({ root: miss.root, manage: manageDeps(miss.forge).deps });
    const cookie1 = await cookieFor(c1);
    const r1 = await postForm(c1, cookie1, "/api/issue-unpause/953", await nonceOf(c1, cookie1), "");
    expect(r1.status).toBe(404);
    expect((JSON.parse(r1.body) as { message: string }).message).toContain("不存在");
    expect(miss.calls.added).toEqual([]);
    // closed：已关闭的议题不会再被领取，409、不加标签。 / closed: a closed issue is never picked up again —
    // 409, no label added.
    const shut = setup({ issueState: "closed" });
    const c2 = await started({ root: shut.root, manage: manageDeps(shut.forge).deps });
    const cookie2 = await cookieFor(c2);
    const r2 = await postForm(c2, cookie2, "/api/issue-unpause/953", await nonceOf(c2, cookie2), "");
    expect(r2.status).toBe(409);
    expect((JSON.parse(r2.body) as { message: string }).message).toContain("已关闭");
    expect(shut.calls.added).toEqual([]);
    // issueState 抛错：查不到状态就 fail-closed，502、不加标签。 / A throwing issueState: an unreadable state
    // is fail-closed — 502, no label added.
    const boom = setup({ failState: new Error("gh api down") });
    const c3 = await started({ root: boom.root, manage: manageDeps(boom.forge).deps });
    const cookie3 = await cookieFor(c3);
    const r3 = await postForm(c3, cookie3, "/api/issue-unpause/953", await nonceOf(c3, cookie3), "");
    expect(r3.status).toBe(502);
    expect((JSON.parse(r3.body) as { message: string }).message).toContain("查不到议题");
    expect(boom.calls.added).toEqual([]);
    // 程序缺陷类报错（TypeError 等，如 forge 没实现 issueState）不把 JS 内部原文给用户，只说状态查询失败。 /
    // A programming-defect error (TypeError and the like, e.g. a forge without issueState) never shows the raw JS
    // text to the user, only that the state query failed.
    const bug = setup({ failState: new TypeError("manage.forge.issueState is not a function") });
    const c5 = await started({ root: bug.root, manage: manageDeps(bug.forge).deps });
    const cookie5 = await cookieFor(c5);
    const r5 = await postForm(c5, cookie5, "/api/issue-unpause/953", await nonceOf(c5, cookie5), "");
    expect(r5.status).toBe(502);
    const m5 = (JSON.parse(r5.body) as { message: string }).message;
    expect(m5).toContain("查不到议题");
    expect(m5).not.toContain("is not a function");
    expect(m5).not.toContain("issueState");
    expect(bug.calls.added).toEqual([]);
    // 暂停不做这道门（评审只要求恢复）：missing 也照样摘标签。 / Pause has no such gate (the review only asked
    // for resume): missing still removes the label.
    const r4 = await postForm(c1, cookie1, "/api/issue-pause/953", await nonceOf(c1, cookie1), "");
    expect(r4.status).toBe(200);
    expect(miss.calls.removed).toEqual([DEFAULT_LABELS.picked]);
    // 三次被拒各记一行日志（target 记议号）；miss.root 里还有成功暂停自己的 ok:true 一行。 / Each rejection
    // logs one line (target carries the issue number); miss.root also carries the successful pause's own ok:true
    // line.
    const lines = [miss, shut, boom].flatMap((k) => readFileSync(join(k.root, ACTION_LOG_FILE), "utf8").trim().split("\n")).map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(4);
    expect(lines.filter((l) => l.action === "issue-unpause" && l.target === "953" && !l.ok)).toHaveLength(3);
    expect(lines.filter((l) => l.action === "issue-pause" && l.ok)).toHaveLength(1);
  });

  it("cancel=1 但取消请求没写出（评审意见 2）：idle（控制器没在跑）与 already（已有取消请求）都如实说明、不冒充已取消", async () => {
    // idle：在跑交付的磁盘状态在、但没有有效租约（没有在跑的控制进程）→ requestCancel 落 idle、不写文件。 /
    // idle: the on-disk running state exists but the lease is invalid (no control process running) →
    // requestCancel lands on idle and writes nothing.
    const idleRoot = tempDir();
    saveDeliveryState(idleRoot, {
      repo: idleRoot, issue: "258", delivery: "258-20261129040735", attempt: 2, attempts: 2,
      phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
    });
    const idleForge = fakeDecideForge({ comments: [] });
    const c1 = await started({ root: idleRoot, manage: manageDeps(idleForge.forge).deps });
    const cookie1 = await cookieFor(c1);
    const r1 = await postForm(c1, cookie1, "/api/issue-pause/258", await nonceOf(c1, cookie1), "cancel=1");
    expect(r1.status).toBe(200);
    const out1 = JSON.parse(r1.body) as { ok: boolean; message: string };
    expect(out1.ok).toBe(true);
    expect(out1.message).toContain("未写取消请求");
    expect(out1.message).toContain("没有在跑的 sandpipe");
    expect(existsSync(join(idleRoot, CANCEL_REQUESTS_DIR))).toBe(false);
    expect(idleForge.calls.removed).toEqual([DEFAULT_LABELS.picked]);
    // already：取消请求文件已在（之前请求过、还没被消费）→ requestCancel 落 already、不重写文件。 / already:
    // the request file is already there (requested earlier, not yet consumed) → requestCancel lands on already
    // and never rewrites it.
    const doneRoot = runningRoot();
    mkdirSync(join(doneRoot, CANCEL_REQUESTS_DIR), { recursive: true });
    const file = join(doneRoot, CANCEL_REQUESTS_DIR, "cancel-258-20261129040735");
    writeFileSync(file, JSON.stringify({ delivery: "258-20261129040735", requestedAt: "2020-01-01T00:00:00.000Z", source: "console" }));
    const doneForge = fakeDecideForge({ comments: [] });
    const c2 = await started({ root: doneRoot, manage: manageDeps(doneForge.forge).deps });
    const cookie2 = await cookieFor(c2);
    const r2 = await postForm(c2, cookie2, "/api/issue-pause/258", await nonceOf(c2, cookie2), "cancel=1");
    expect(r2.status).toBe(200);
    const out2 = JSON.parse(r2.body) as { ok: boolean; message: string };
    expect(out2.ok).toBe(true);
    expect(out2.message).toContain("未写取消请求");
    expect(out2.message).toContain("已经取消或已经结束");
    // 句尾不重复句号（requestCancel 的原话自带「。」）。 / No doubled full stop (requestCancel's words end in one).
    expect(out2.message).not.toContain("。。");
    expect(out1.message).not.toContain("。。");
    expect(readFileSync(file, "utf8")).toContain("2020-01-01T00:00:00.000Z");
    expect(doneForge.calls.removed).toEqual([DEFAULT_LABELS.picked]);
  });

  it("取消段抛错（评审意见 3）：标签已摘、回 502 说明「标签已改，取消请求未写出」，日志一行 ok:false", async () => {
    const root = runningRoot();
    // 把 .sandcastle/logs/requests 换成普通文件：writeJsonAtomic 建目录 / 写文件都炸，requestCancel 抛出。 /
    // Swap .sandcastle/logs/requests for a plain file: writeJsonAtomic's mkdir / write blows up and
    // requestCancel throws.
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/logs/requests"), "not a dir");
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, "/api/issue-pause/258", await nonceOf(c, cookie), "cancel=1");
    expect(r.status).toBe(502);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(false);
    expect(out.message).toContain("标签已改，取消请求未写出");
    expect(calls.removed).toEqual([DEFAULT_LABELS.picked]);
    const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: "issue-pause", target: "258", ok: false });
  });

  it("forge 抛错回 502（验收标准 1）：暂停摘标签、恢复加标签都一样，秘密值不进 message 与日志", async () => {
    const secret = "hush-run-258val";
    registerSecret(secret);
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [], failRemove: new Error(`gh api failed: ${secret}`) });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, "/api/issue-pause/953", await nonceOf(c, cookie), "cancel=1");
    expect(r.status).toBe(502);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(false);
    expect(out.message).toContain("标签没动成");
    expect(out.message).not.toContain(secret);
    expect(out.message).toContain("***");
    // 摘标签失败时不查在跑交付：没有取消文件。 / A failed removal never looks at running deliveries: no
    // cancellation file.
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
    const line = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim();
    expect(line).not.toContain(secret);
    // 恢复同款：addLabel 抛错回 502。 / The same on resume: a throwing addLabel 502.
    const boom = fakeDecideForge({ comments: [], failAdd: new Error("gh label failed") });
    const { deps: boomDeps } = manageDeps(boom.forge);
    const c2 = await started({ root: tempDir(), manage: boomDeps });
    const r2 = await postForm(c2, await cookieFor(c2), "/api/issue-unpause/953", await nonceOf(c2, await cookieFor(c2)), "");
    expect(r2.status).toBe(502);
    expect((JSON.parse(r2.body) as { message: string }).message).toContain("标签没动成");
    expect(boom.calls.added).toEqual([]);
  });

  it("英文文案（终端语言 en）：暂停、取消、恢复与 502 的 message 都是英文", async () => {
    setTermLanguage("en", {});
    const root = runningRoot();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const paused = await postForm(c, cookie, "/api/issue-pause/258", await nonceOf(c, cookie), "");
    expect((JSON.parse(paused.body) as { message: string }).message).toContain(`Issue #258 paused: the ${DEFAULT_LABELS.picked} label was removed`);
    // 再暂停一次带 cancel=1（标签已被假 forge 摘过也不影响，假 forge 不做状态）：取消文案也是英文。 / Pausing
    // again with cancel=1 (the fake forge keeps no state, so the label removal repeats): the cancellation copy is
    // English too.
    const cancelled = await postForm(c, cookie, "/api/issue-pause/258", await nonceOf(c, cookie), "cancel=1");
    expect((JSON.parse(cancelled.body) as { message: string }).message).toContain("cancellation requested for 1 running delivery.");
    const resumed = await postForm(c, cookie, "/api/issue-unpause/258", await nonceOf(c, cookie), "");
    expect((JSON.parse(resumed.body) as { message: string }).message).toContain(`Issue #258 resumed: the ${DEFAULT_LABELS.picked} label was added back.`);
    // 评审意见 2 的英文文案：取消请求没写出时如实说明。 / The English copy from review note 2: an unwritten
    // cancellation request says so honestly.
    mkdirSync(join(root, CANCEL_REQUESTS_DIR), { recursive: true });
    writeFileSync(join(root, CANCEL_REQUESTS_DIR, "cancel-258-20261129040735"), JSON.stringify({ delivery: "258-20261129040735", requestedAt: "2020-01-01T00:00:00.000Z", source: "console" }));
    const again = await postForm(c, cookie, "/api/issue-pause/258", await nonceOf(c, cookie), "cancel=1");
    expect((JSON.parse(again.body) as { message: string }).message).toContain("no cancellation request written");
    expect((JSON.parse(again.body) as { message: string }).message).toContain("already cancelled or ended");
    // 评审意见 8 的英文文案：恢复平台确认不存在的议题 404。 / The English copy from review note 8: resuming an
    // issue the forge confirms missing answers 404.
    const goneForge = fakeDecideForge({ comments: [], issueState: "missing" });
    const c4 = await started({ root: tempDir(), manage: manageDeps(goneForge.forge).deps });
    const cookie4 = await cookieFor(c4);
    const r4 = await postForm(c4, cookie4, "/api/issue-unpause/953", await nonceOf(c4, cookie4), "");
    expect(r4.status).toBe(404);
    expect((JSON.parse(r4.body) as { message: string }).message).toContain("does not exist");
    // 没接 manage 的 503 文案也是英文。 / The no-manage 503 copy is English too.
    const c2 = await started({ root: tempDir() });
    const r2 = await postForm(c2, await cookieFor(c2), "/api/issue-pause/953", await nonceOf(c2, await cookieFor(c2)), "");
    expect(r2.status).toBe(503);
    expect((JSON.parse(r2.body) as { message: string }).message).toContain("The console has no issue management wired up");
    // forge 抛错的 502 文案。 / The throwing-forge 502 copy.
    const boom = fakeDecideForge({ comments: [], failRemove: new Error("gh api failed") });
    const { deps: boomDeps } = manageDeps(boom.forge);
    const c3 = await started({ root: tempDir(), manage: boomDeps });
    const r3 = await postForm(c3, await cookieFor(c3), "/api/issue-pause/953", await nonceOf(c3, await cookieFor(c3)), "");
    expect(r3.status).toBe(502);
    expect((JSON.parse(r3.body) as { message: string }).message).toContain("The label change failed");
  });
});

// —— 放行受保护 PR（#1059）——

describe("放行受保护 PR（#1059）", () => {
  const allowPath = `/api/allow-protected/${PR}`;

  /** 放行用例共用的 forge 零调用断言（读写一个都没碰）。 / The forge-untouched assertion shared by the allow cases (no reads, no writes). */
  const expectForgeUntouched = (calls: ReturnType<typeof fakeDecideForge>["calls"]): void => {
    expect(calls.reads).toBe(0);
    expect(calls.listed).toEqual([]);
    expect(calls.comments).toEqual([]);
    expect(calls.removedIds).toEqual([]);
    expect(calls.addedIds).toEqual([]);
    expect(calls.states).toEqual([]);
    expect(calls.ensured).toEqual([]);
    expect(calls.prComments).toEqual([]);
    expect(calls.order).toEqual([]);
    expect(calls.issues).toEqual([]);
  };

  /** 读操作日志的每行（action / target / ok）。 / Reads the action log's lines (action / target / ok). */
  const logLines = (root: string): { action: string; target: string; ok: boolean }[] =>
    readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });

  it("三道门（验收标准 1）：无 nonce、Origin 缺失 / 指向别处都 403 且进日志；无 cookie、URL 带 token、表单类型不对也拒——forge 全程零调用", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge, todoState());
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const org = `http://127.0.0.1:${c.port}`;
    const form = { contentType: "application/x-www-form-urlencoded", body: `pr=${PR}` };
    // 无 nonce。 / No nonce.
    expect((await rawApi(c.port, allowPath, { method: "POST", cookie, origin: org, ...form })).status).toBe(403);
    // Origin 缺失 / 指向别处。 / The Origin missing / pointing elsewhere.
    expect((await rawApi(c.port, allowPath, { method: "POST", cookie, nonce: await nonceOf(c, cookie), ...form })).status).toBe(403);
    expect((await rawApi(c.port, allowPath, { method: "POST", cookie, origin: "http://evil.example:80", nonce: await nonceOf(c, cookie), ...form })).status).toBe(403);
    // 无 cookie：写路由 403。 / No cookie: a write route is 403.
    expect((await rawApi(c.port, allowPath, { method: "POST", origin: org, nonce: await nonceOf(c, cookie), ...form })).status).toBe(403);
    // URL 带 token 的 POST：直接 403，不换 cookie。 / A POST with the token in the URL: straight 403, no cookie minted.
    const token = new URL(c.url).searchParams.get("token")!;
    expect((await rawApi(c.port, `${allowPath}?token=${token}`, { method: "POST", cookie, origin: org, nonce: await nonceOf(c, cookie), ...form })).status).toBe(403);
    // 表单类型不对：门全过也 415。 / A wrong body type: 415 even past every gate.
    expect((await rawApi(c.port, allowPath, { method: "POST", cookie, origin: org, nonce: await nonceOf(c, cookie), contentType: "application/json", body: `{"pr":"${PR}"}` })).status).toBe(415);
    expectForgeUntouched(calls);
    // 日志只记到过 handleAction 的三次尝试（无 cookie、token 进 URL、415 在鉴权层就拒了）：无 nonce 与两种坏
    // Origin 各一行 ok:false、target 空串。 / The log only carries the three attempts that reached handleAction
    // (no-cookie, token-in-URL and 415 are refused in the auth layer): one ok:false line each for no-nonce and the
    // two bad Origins, with an empty target.
    expect(logLines(root)).toEqual([1, 2, 3].map(() => expect.objectContaining({ action: "allow-protected", target: "", ok: false })));
  });

  it("PR 号格式（验收标准 1）：0、前导 0、超 9 位、非数字、坏编码都 400——forge 零调用，各记一行 target 空的被拒日志", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge, todoState());
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    for (const bad of ["0", "01", "007", "1234567890", "abc", "%C3"]) {
      const r = await postForm(c, cookie, `/api/allow-protected/${bad}`, await nonceOf(c, cookie), `pr=${bad}`);
      expect(r.status, bad).toBe(400);
      expect((JSON.parse(r.body) as { message: string }).message).toContain("参数格式不对");
    }
    expectForgeUntouched(calls);
    expect(logLines(root)).toEqual([1, 2, 3, 4, 5, 6].map(() => expect.objectContaining({ action: "allow-protected", target: "", ok: false })));
  });

  it("表单 pr 与路径不一致（验收标准 1）：改号、缺号、前导 0 都 400 逐字比较不归一化——forge 零调用，日志记在路径 PR 号上", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge, todoState());
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    // 表单号不同、表单没带 pr、前导 0（042 ≠ 42，不先归一化）。 / A different number, no pr at all, a leading zero
    // (042 ≠ 42, no normalization first).
    for (const body of [`pr=43`, "", `pr=0${PR}`]) {
      const r = await postForm(c, cookie, allowPath, await nonceOf(c, cookie), body);
      expect(r.status, body).toBe(400);
      expect((JSON.parse(r.body) as { message: string }).message).toContain("表单里的 PR 号与路径里的不一致");
    }
    expectForgeUntouched(calls);
    expect(logLines(root)).toEqual([1, 2, 3].map(() => expect.objectContaining({ action: "allow-protected", target: PR, ok: false })));
  });

  it("待办缓存门（验收标准 2）：没接面板、面板抛错、缓存还没拉到（fetchedAt null）都 503 fail-closed——forge 零调用", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    // 三种残缺依赖：没接 todo、todo 一调就炸、todo 还没拉到过。 / Three broken dep shapes: no todo at all, a todo
    // that throws on touch, a todo never fetched.
    const base = manageDeps(forge).deps;
    const throwing: ManageDeps = { ...base, todo: () => { throw new Error("panel broke"); } };
    const unfetched: ManageDeps = { ...base, todo: () => ({ items: [], fetchedAt: null }) };
    const c1 = await started({ root, manage: base });
    const c2 = await started({ root: tempDir(), manage: throwing });
    const c3 = await started({ root: tempDir(), manage: unfetched });
    const r1 = await postForm(c1, await cookieFor(c1), allowPath, await nonceOf(c1, await cookieFor(c1)), `pr=${PR}`);
    const r2 = await postForm(c2, await cookieFor(c2), allowPath, await nonceOf(c2, await cookieFor(c2)), `pr=${PR}`);
    const r3 = await postForm(c3, await cookieFor(c3), allowPath, await nonceOf(c3, await cookieFor(c3)), `pr=${PR}`);
    expect(r1.status).toBe(503);
    expect(r2.status).toBe(503);
    expect(r3.status).toBe(503);
    expect((JSON.parse(r1.body) as { message: string }).message).toContain("没有接上放行所需的待办面板");
    expect((JSON.parse(r2.body) as { message: string }).message).toContain("待办数据取不到");
    expect((JSON.parse(r3.body) as { message: string }).message).toContain("还没拉到");
    expectForgeUntouched(calls);
    for (const r of [r1, r2, r3]) expect((JSON.parse(r.body) as { ok: boolean }).ok).toBe(false);
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "allow-protected", target: PR, ok: false })]);
  });

  it("映射不到议题（验收标准 2）：缓存里没有该 PR 的 prOpen 项、项没带 PR、stuck 项带同号 PR、映射出的议题号畸形都 409——forge 零调用", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    // 四种映射不上的缓存：别的 PR 的项、没带 pr 的 prOpen 项、同号 PR 挂在 stuck 项上（kind 不对）、议题号畸形。
    // / Four caches that map nowhere: another PR's item, a prOpen item with no pr, the same PR id on a stuck item
    // (wrong kind), and a malformed mapped issue number.
    const otherPr = todoState([{ kind: "prOpen", issue: ISSUE, title: "别的 PR", pr: { id: "43" }, waitedMs: 0, overdue: false }]);
    const noPr = todoState([{ kind: "prOpen", issue: ISSUE, title: "没带 PR", waitedMs: 0, overdue: false }]);
    const wrongKind = todoState([{ kind: "stuck", issue: ISSUE, title: "卡住项带同号 PR", pr: { id: PR }, waitedMs: 0, overdue: false }]);
    const badIssue = todoState([{ kind: "prOpen", issue: "abc", title: "议题号畸形", pr: { id: PR }, waitedMs: 0, overdue: false }]);
    const c1 = await started({ root, manage: manageDeps(forge, otherPr).deps });
    const c2 = await started({ root: tempDir(), manage: manageDeps(forge, noPr).deps });
    const c3 = await started({ root: tempDir(), manage: manageDeps(forge, wrongKind).deps });
    const c4 = await started({ root: tempDir(), manage: manageDeps(forge, badIssue).deps });
    const rs = [c1, c2, c3, c4].map(async (ci) => postForm(ci, await cookieFor(ci), allowPath, await nonceOf(ci, await cookieFor(ci)), `pr=${PR}`));
    for (const p of rs) {
      const r = await p;
      expect(r.status).toBe(409);
      const out = JSON.parse(r.body) as { ok: boolean; message: string };
      expect(out.ok).toBe(false);
      expect(out.message).toContain(`PR #${PR} 对应的等审项`);
      expect(out.message).toContain("映射不到议题");
    }
    expectForgeUntouched(calls);
    // 409 也进日志：一行 ok:false、target 记路径上的 PR 号。 / A 409 still logs: one ok:false line whose target
    // is the path's PR number.
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "allow-protected", target: PR, ok: false })]);
  });

  it("成功（验收标准 2）：顺序锁定 ensureLabel（颜色 b60205、描述走项目语言）→ 给议题 #953 加标签 → 给 PR #42 留评论；日志一行 ok:true，不触发面板刷新", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps, refreshes } = manageDeps(forge, todoState());
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, allowPath, await nonceOf(c, cookie), `pr=${PR}`);
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(true);
    expect(out.message).toContain(`已放行：议题 #${ISSUE} 打上 ${DEFAULT_LABELS.allowProtected}`);
    expect(out.message).toContain(`PR #${PR}`);
    // 三步顺序与参数锁定；中间没混进别的写调用。 / The three steps' order and parameters locked; no other write
    // got mixed in.
    expect(calls.order).toEqual([`ensureLabel ${DEFAULT_LABELS.allowProtected}`, `addLabel ${DEFAULT_LABELS.allowProtected} #${ISSUE}`, `commentPr #${PR}`]);
    expect(calls.ensured).toEqual([{ name: DEFAULT_LABELS.allowProtected, color: "b60205", desc: "有写权限的人确认指引里列的受保护路径可以自动合并" }]);
    expect(calls.addedIds).toEqual([ISSUE]);
    expect(calls.prComments).toHaveLength(1);
    expect(calls.prComments[0].id).toBe(PR);
    expect(calls.prComments[0].body).toContain(`#${ISSUE}`);
    expect(calls.prComments[0].body).toContain(DEFAULT_LABELS.allowProtected);
    // 议题本体没被评论（评论只落在 PR 上）。 / The issue itself was never commented on (the comment only lands on the PR).
    expect(calls.comments).toEqual([]);
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "allow-protected", target: PR, ok: true })]);
    // 放行不触发面板刷新（和 issue-pause 同口径）。 / An allow never refreshes the panel (the issue-pause rule).
    await new Promise((resolve) => setImmediate(resolve));
    expect(refreshes()).toBe(0);
  });

  it("forge 三步各自抛错都 502（验收标准 2）：文案分步说清进行到哪，秘密不进 message 与日志", async () => {
    const secret = "hush-allow-42val";
    registerSecret(secret);
    // 第一步炸：什么都没改。 / The first step blows: nothing changed.
    const rootA = tempDir();
    const a = fakeDecideForge({ comments: [], failEnsure: new Error(`gh label create failed: ${secret}`) });
    const ca = await started({ root: rootA, manage: manageDeps(a.forge, todoState()).deps });
    const cookieA = await cookieFor(ca);
    const ra = await postForm(ca, cookieA, allowPath, await nonceOf(ca, cookieA), `pr=${PR}`);
    expect(ra.status).toBe(502);
    expect((JSON.parse(ra.body) as { message: string }).message).toContain("放行没有完成：标签没建成");
    expect(a.calls.addedIds).toEqual([]);
    // 第二步炸：标签已确保存在、议题没打上。 / The second step blows: the label exists, the issue unlabelled.
    const rootB = tempDir();
    const b = fakeDecideForge({ comments: [], failAdd: new Error(`gh add-label failed: ${secret}`) });
    const cb = await started({ root: rootB, manage: manageDeps(b.forge, todoState()).deps });
    const cookieB = await cookieFor(cb);
    const rb = await postForm(cb, cookieB, allowPath, await nonceOf(cb, cookieB), `pr=${PR}`);
    expect(rb.status).toBe(502);
    expect((JSON.parse(rb.body) as { message: string }).message).toContain(`放行没有完成：标签已确保存在，但没能加到议题 #${ISSUE}`);
    expect(b.calls.ensured).toHaveLength(1);
    expect(b.calls.prComments).toEqual([]);
    // 第三步炸：标签已经打上（放行已生效），只差 PR 评论留痕。 / The third step blows: the label is on (the allow
    // stands), only the PR comment is missing.
    const rootD = tempDir();
    const d = fakeDecideForge({ comments: [], failPrComment: new Error(`gh comment failed: ${secret}`) });
    const cd = await started({ root: rootD, manage: manageDeps(d.forge, todoState()).deps });
    const cookieD = await cookieFor(cd);
    const rd = await postForm(cd, cookieD, allowPath, await nonceOf(cd, cookieD), `pr=${PR}`);
    expect(rd.status).toBe(502);
    expect((JSON.parse(rd.body) as { message: string }).message).toContain(`${DEFAULT_LABELS.allowProtected} 已加到议题 #${ISSUE}，但 PR 评论没发出`);
    expect(d.calls.addedIds).toEqual([ISSUE]);
    expect(d.calls.prComments).toEqual([]);
    // 秘密在三个 message 与三份日志里都脱敏成 ***；日志各一行 ok:false、target 记 PR 号。 / The secret is redacted
    // to *** in all three messages and all three logs; one ok:false line each, the target being the PR number.
    for (const [r, root] of [[ra, rootA], [rb, rootB], [rd, rootD]] as const) {
      const out = JSON.parse(r.body) as { message: string };
      expect(out.message).not.toContain(secret);
      expect(out.message).toContain("***");
      const log = readFileSync(join(root, ACTION_LOG_FILE), "utf8");
      expect(log).not.toContain(secret);
      expect(log).toContain("***");
      expect(logLines(root)).toEqual([expect.objectContaining({ action: "allow-protected", target: PR, ok: false })]);
    }
  });

  it("英文文案（终端语言 en）：响应 message 英文；PR 评论与标签描述仍是中文（项目语言）", async () => {
    setTermLanguage("en", {});
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge, todoState());
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const ok = await postForm(c, cookie, allowPath, await nonceOf(c, cookie), `pr=${PR}`);
    expect(ok.status).toBe(200);
    expect((JSON.parse(ok.body) as { message: string }).message).toContain(`Allowed: issue #${ISSUE} now carries ${DEFAULT_LABELS.allowProtected}`);
    // 评论与标签描述不跟终端语言：与 decide 的评论同一口径，留在 PR 上的正文、ensureLabel 的描述都是项目语言。
    // / The comment and the label description ignore the terminal language (decide's comment rule): the PR
    // comment's body and ensureLabel's description stay in the project language.
    expect(calls.prComments[0].body).toContain("经控制台放行");
    expect(calls.ensured[0].desc).toContain("有写权限的人");
    // 拒绝文案也英文：表单不一致 400、没接 manage 503。 / The rejection copy is English too: the form mismatch's
    // 400 and the no-manage 503.
    const bad = await postForm(c, cookie, allowPath, await nonceOf(c, cookie), `pr=43`);
    expect(bad.status).toBe(400);
    expect((JSON.parse(bad.body) as { message: string }).message).toContain("differs from the one in the path");
    const c2 = await started({ root: tempDir() });
    const cookie2 = await cookieFor(c2);
    const r2 = await postForm(c2, cookie2, allowPath, await nonceOf(c2, cookie2), `pr=${PR}`);
    expect(r2.status).toBe(503);
    expect((JSON.parse(r2.body) as { message: string }).message).toContain("The console has no issue management wired up");
  });

  // —— #1059 评审意见 1：宿主机身份就是 agent 账号时，protectedGrant 的 labelActorOk 会拒掉 agent 打的标签，
  // 放行成了假成功——放行前先挡，409、forge 零调用、文案写明用人的账号。 / Review note 1 on #1059: with the host
  // identity being the agent account, protectedGrant's labelActorOk would refuse the agent-applied label and the
  // allow would be a fake success — gate it before anything, 409, the forge untouched, the copy naming the human
  // account.
  it("agent 身份门（评审意见 1）：viewer 等于 agentLogin 时 409、forge 零调用、文案写明请用人的账号；英文终端下文案也是英文", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const { deps } = manageDeps(forge, todoState(), AGENT_LOGIN);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, allowPath, await nonceOf(c, cookie), `pr=${PR}`);
    expect(r.status).toBe(409);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(false);
    expect(out.message).toContain("agent 账号身份运行");
    expect(out.message).toContain("请用人的账号运行 sandpipe ui");
    expectForgeUntouched(calls);
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "allow-protected", target: PR, ok: false })]);
    // 英文文案。 / The English copy.
    setTermLanguage("en", {});
    const rootEn = tempDir();
    const en = fakeDecideForge({ comments: [] });
    const cEn = await started({ root: rootEn, manage: manageDeps(en.forge, todoState(), AGENT_LOGIN).deps });
    const rEn = await postForm(cEn, await cookieFor(cEn), allowPath, await nonceOf(cEn, await cookieFor(cEn)), `pr=${PR}`);
    expect(rEn.status).toBe(409);
    expect((JSON.parse(rEn.body) as { message: string }).message).toContain("runs as the agent account");
  });

  // —— #1059 评审意见 2：只放行确实有 Protected 路径要放行的议题——解析不出路径 409、读正文失败 502，都在
  // ensureLabel 之前 fail-closed。 / Review note 2 on #1059: only allow issues that actually declare Protected
  // paths — an empty parse answers 409, an unreadable body 502, both fail-closed before ensureLabel.
  it("指引没有 Protected 路径（评审意见 2）：解析不出路径 409、读正文失败 502——都发生在 ensureLabel 之前，一个写调用都没有", async () => {
    const root1 = tempDir();
    const noPaths = fakeDecideForge({ comments: [], issueBody: "## Implementation guide\n- 改 `src/console/page.ts`，没有受保护路径" });
    const c1 = await started({ root: root1, manage: manageDeps(noPaths.forge, todoState()).deps });
    const r1 = await postForm(c1, await cookieFor(c1), allowPath, await nonceOf(c1, await cookieFor(c1)), `pr=${PR}`);
    expect(r1.status).toBe(409);
    const out1 = JSON.parse(r1.body) as { ok: boolean; message: string };
    expect(out1.ok).toBe(false);
    expect(out1.message).toContain(`议题 #${ISSUE} 的实现指引里没有「- **Protected**」声明的路径`);
    // 正文读了（解析要用），但三个写调用一个没发生。 / The body was read (the parse needs it), but not one of the
    // three writes happened.
    expect(noPaths.calls.issues).toEqual([ISSUE]);
    expect(noPaths.calls.ensured).toEqual([]);
    expect(noPaths.calls.addedIds).toEqual([]);
    expect(noPaths.calls.prComments).toEqual([]);
    expect(noPaths.calls.order).toEqual([]);
    // 读正文失败：502、消息带原因、没有写调用。 / An unreadable body: 502, the message carries the reason, no
    // write calls.
    const root2 = tempDir();
    const failRead = fakeDecideForge({ comments: [], failIssue: new Error("gh issue view failed") });
    const c2 = await started({ root: root2, manage: manageDeps(failRead.forge, todoState()).deps });
    const r2 = await postForm(c2, await cookieFor(c2), allowPath, await nonceOf(c2, await cookieFor(c2)), `pr=${PR}`);
    expect(r2.status).toBe(502);
    const out2 = JSON.parse(r2.body) as { ok: boolean; message: string };
    expect(out2.ok).toBe(false);
    expect(out2.message).toContain("读不到关联议题");
    expect(out2.message).toContain("gh issue view failed");
    expect(failRead.calls.issues).toEqual([ISSUE]);
    expect(failRead.calls.ensured).toEqual([]);
    expect(failRead.calls.order).toEqual([]);
    // 两种被拒都进日志（ok:false、target 记路径 PR 号）。 / Both refusals still log (ok:false, target the path's
    // PR number).
    for (const root of [root1, root2]) {
      expect(logLines(root)).toEqual([expect.objectContaining({ action: "allow-protected", target: PR, ok: false })]);
    }
  });

  // —— #1059 评审意见 5：映射不取「第一项」——同号 PR 对应多个等审项（缓存畸形）也 409 fail-closed。
  // / Review note 5 on #1059: the mapping never takes "the first item" — one PR number matching several
  // awaiting-review items (a corrupted cache) answers 409 fail-closed too.
  it("映射恰好一项（评审意见 5）：同号 PR 挂在两个 prOpen 项上 409、forge 零调用", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [] });
    const dup = todoState([
      { kind: "prOpen", issue: ISSUE, title: "第一个", pr: { id: PR }, waitedMs: 0, overdue: false },
      { kind: "prOpen", issue: "960", title: "第二个", pr: { id: PR }, waitedMs: 0, overdue: false },
    ]);
    const c = await started({ root, manage: manageDeps(forge, dup).deps });
    const r = await postForm(c, await cookieFor(c), allowPath, await nonceOf(c, await cookieFor(c)), `pr=${PR}`);
    expect(r.status).toBe(409);
    const out = JSON.parse(r.body) as { ok: boolean; message: string };
    expect(out.ok).toBe(false);
    expect(out.message).toContain(`PR #${PR} 对应多个等审项`);
    expectForgeUntouched(calls);
    expect(logLines(root)).toEqual([expect.objectContaining({ action: "allow-protected", target: PR, ok: false })]);
  });

  // —— #1059 评审意见 2 的弹窗半边：GET /api/allow-protected/<PR> 读路由把放行范围（关联议题 + Protected 路径）
  // 下发给弹窗；与写路由同一个解析，fail-closed 状态码透传；POST 写路由不受影响。 / The dialog half of review
  // note 2 on #1059: a GET /api/allow-protected/<PR> read route hands the allow scope (the linked issue plus the
  // Protected paths) to the dialog; the same resolver as the write route, fail-closed statuses passed through;
  // the POST write route is untouched.
  it("放行预览读路由（评审意见 2）：GET 回关联议题与 Protected 路径；PR 号畸形 400、没接 manage 503、解析失败状态码透传；无 cookie 401", async () => {
    const ok = fakeDecideForge({ comments: [] });
    const c = await started({ root: tempDir(), manage: manageDeps(ok.forge, todoState()).deps });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, allowPath, { cookie });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ issue: ISSUE, paths: ["src/trust.ts", "src/protected-paths.ts/"] });
    expect(ok.calls.issues).toEqual([ISSUE]);
    expect(ok.calls.ensured).toEqual([]);
    // 无 cookie 401（读路由在鉴权层拒）、PR 号畸形 400。 / No cookie 401 (a read route refused in the auth
    // layer), a malformed PR number 400.
    expect((await rawApi(c.port, allowPath, {})).status).toBe(401);
    expect((await rawApi(c.port, "/api/allow-protected/abc", { cookie })).status).toBe(400);
    // 解析失败照写路由的口径透传：没接 manage 503、映射不到 409、无 Protected 路径 409、读正文失败 502。
    // / Resolver failures pass through with the write route's rule: no manage 503, unmapped 409, no Protected
    // paths 409, an unreadable body 502.
    const c2 = await started({ root: tempDir() });
    expect((await rawApi(c2.port, allowPath, { cookie: await cookieFor(c2) })).status).toBe(503);
    const unmapped = fakeDecideForge({ comments: [] });
    const c3 = await started({ root: tempDir(), manage: manageDeps(unmapped.forge, todoState([{ kind: "prOpen", issue: ISSUE, title: "别的 PR", pr: { id: "43" }, waitedMs: 0, overdue: false }])).deps });
    const r3 = await rawApi(c3.port, allowPath, { cookie: await cookieFor(c3) });
    expect(r3.status).toBe(409);
    // deny 是纯文本体（stuck / settings 的读路由同一口径），直接对文本断言。 / deny writes a plain-text body (the
    // stuck / settings read routes' same rule), so assert on the text directly.
    expect(r3.body).toContain("映射不到议题");
    const noPaths = fakeDecideForge({ comments: [], issueBody: "没有指引" });
    const c4 = await started({ root: tempDir(), manage: manageDeps(noPaths.forge, todoState()).deps });
    const r4 = await rawApi(c4.port, allowPath, { cookie: await cookieFor(c4) });
    expect(r4.status).toBe(409);
    expect(r4.body).toContain("没有「- **Protected**」声明的路径");
    const failRead = fakeDecideForge({ comments: [], failIssue: new Error("boom") });
    const c5 = await started({ root: tempDir(), manage: manageDeps(failRead.forge, todoState()).deps });
    const r5 = await rawApi(c5.port, allowPath, { cookie: await cookieFor(c5) });
    expect(r5.status).toBe(502);
    expect(r5.body).toContain("boom");
    // 预览是读：不走写路由的三道门，也不写日志；agent 身份同样 409（与写路由同源）。 / The preview is a read: no
    // write gates, no log lines; the agent identity answers 409 all the same (one resolver with the write route).
    const agent = fakeDecideForge({ comments: [] });
    const rootAgent = tempDir();
    const c6 = await started({ root: rootAgent, manage: manageDeps(agent.forge, todoState(), AGENT_LOGIN).deps });
    const r6 = await rawApi(c6.port, allowPath, { cookie: await cookieFor(c6) });
    expect(r6.status).toBe(409);
    expect(r6.body).toContain("agent 账号身份运行");
    expect(agent.calls.issues).toEqual([]);
    expect(existsSync(join(rootAgent, ACTION_LOG_FILE))).toBe(false);
    // 成功放行照旧（预览没花掉 nonce，GET 读不核销）。 / A successful allow still works (the preview never spent
    // a nonce — GET reads don't redeem).
    const cw = await started({ root: tempDir(), manage: manageDeps(fakeDecideForge({ comments: [] }).forge, todoState()).deps });
    const cookieW = await cookieFor(cw);
    const rw = await postForm(cw, cookieW, allowPath, await nonceOf(cw, cookieW), `pr=${PR}`);
    expect(rw.status).toBe(200);
  });

  // —— #1082：预览路由逐字段脱敏后再序列化。整串脱敏时 PEM 头的整块遮盖（无 END 遮到文本末尾）会把 `"]}`
  // 一起吃掉，响应不再是合法 JSON、弹窗预览失败；先遮 issue 与每条路径再 stringify 才稳。
  // —— #1082: the preview route redacts per field before serializing. Redacting the whole string had the PEM
  // header's whole-block masking (no END, so to the end of the text) swallow `"]}` too, breaking the JSON and
  // failing the dialog's preview; masking the issue and each path before stringify holds.
  it("放行预览逐字段脱敏（#1082）：字段含会被脱敏的串时响应仍是合法 JSON，paths 各项单独遮、issue 原样", async () => {
    // 登记带 PEM 头的敏感值：redactSecrets 遇 PEM 头遮到同类型 END 或文本末尾——整串脱敏会吃掉结尾的 `"]}`。
    // / Registers a PEM-headed secret: redactSecrets masks a PEM header through its same-type END or the end of
    // the text — whole-string redaction swallows the trailing `"]}`.
    registerSecret("-----BEGIN PRIVATE KEY-----\nMIIfakefake");
    const pemBody = [
      "放行用例的议题正文。",
      "",
      "## Implementation guide",
      "- **Protected**：`-----BEGIN PRIVATE KEY-----`、`src/trust.ts`",
    ].join("\n");
    const c = await started({ root: tempDir(), manage: manageDeps(fakeDecideForge({ comments: [], issueBody: pemBody }).forge, todoState()).deps });
    const r = await rawApi(c.port, allowPath, { cookie: await cookieFor(c) });
    expect(r.status).toBe(200);
    // 响应是合法 JSON（整串脱敏的版本在这里就解析失败）。 / The response parses as JSON (the whole-string
    // version already fails right here).
    const out = JSON.parse(r.body) as { issue: string; paths: string[] };
    expect(out.issue).toBe(ISSUE);
    // 第一条路径整块被遮（PEM 头不外泄）、第二条不受第一条影响原样保留。 / The first path masks as a whole
    // block (no PEM header leaks), the second stays untouched by the first.
    expect(out.paths[0]).not.toContain("BEGIN PRIVATE KEY");
    expect(out.paths[0]).toBe("***");
    expect(out.paths[1]).toBe("src/trust.ts");
  });
});

// —— 设置页保存（#1058）——

describe("设置页保存（#1058）", () => {
  it("三道门照旧（验收标准 2）：/api/scope 无 nonce、Origin 不对、无 cookie 都 403，非表单 415，且 only.txt 不被创建、forge 不被碰", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "做这个" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      const cookie = await cookieFor(c);
      const org = `http://127.0.0.1:${c.port}`;
      const path = "/api/scope";
      // 无 nonce。 / No nonce.
      expect((await rawApi(c.port, path, { method: "POST", cookie, origin: org, contentType: "application/x-www-form-urlencoded", body: "issues=12" })).status).toBe(403);
      // Origin 缺失。 / The Origin missing.
      expect((await rawApi(c.port, path, { method: "POST", cookie, nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded", body: "issues=12" })).status).toBe(403);
      // 无 cookie：写路由 403。 / No cookie: a write route 403.
      expect((await rawApi(c.port, path, { method: "POST", origin: org, nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded", body: "issues=12" })).status).toBe(403);
      // 非 application/x-www-form-urlencoded 的写请求 415（同 decide / issue-pause）。 / A write without the form
      // content type answers 415 (same as decide / issue-pause).
      expect((await rawApi(c.port, path, { method: "POST", cookie, origin: org, nonce: await nonceOf(c, cookie), contentType: "application/json", body: "{}" })).status).toBe(415);
      expect(existsSync(onlyPath(root))).toBe(false);
      expect(calls.listed).toEqual([]);
    } finally {
      restore();
    }
  });

  it("空勾选 400（空名单等于不限范围，不许从设置页写出）：issues 缺失、为空、全是空段都拒且不写文件", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "做这个" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      const cookie = await cookieFor(c);
      for (const body of ["", "issues=", "issues=,, "]) {
        const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), body);
        expect(r.status, body).toBe(400);
        expect((JSON.parse(r.body) as { message: string }).message).toContain("一个议题都没勾");
      }
      expect(existsSync(onlyPath(root))).toBe(false);
    } finally {
      restore();
    }
  });

  it("名单格式 400：非议题号（abc）、前导 0（012）、# 开头的引用（#13）都拒，不写文件", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "做这个" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      const cookie = await cookieFor(c);
      for (const body of ["issues=abc", "issues=012", "issues=12,%2313", "issues=9999999999"]) {
        const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), body);
        expect(r.status, body).toBe(400);
        expect((JSON.parse(r.body) as { message: string }).message).toContain("名单格式不对");
      }
      expect(existsSync(onlyPath(root))).toBe(false);
    } finally {
      restore();
    }
  });

  it("不在开着的议题里 400 并点名（只写当前开着的议题号），旧文件逐字节原样", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "做这个" }, { number: 15, title: "做那个" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      writeFileSync(onlyPath(root), "12\n");
      const cookie = await cookieFor(c);
      const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=12,99");
      expect(r.status).toBe(400);
      const out = JSON.parse(r.body) as { message: string };
      expect(out.message).toContain("不在当前开着的议题里");
      expect(out.message).toContain("99");
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n");
    } finally {
      restore();
    }
  });

  it("forge 列开着的议题抛错 502，没有写入", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], failList: new Error("gh api failed") });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      const cookie = await cookieFor(c);
      const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=12");
      expect(r.status).toBe(502);
      expect((JSON.parse(r.body) as { message: string }).message).toContain("读当前开着的议题失败");
      expect(existsSync(onlyPath(root))).toBe(false);
    } finally {
      restore();
    }
  });

  it("only.txt 读不了（是个目录）500 且什么都没写（fail-closed），目录里没有 .tmp- 残留", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "做这个" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      mkdirSync(onlyPath(root));
      const cookie = await cookieFor(c);
      const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=12");
      expect(r.status).toBe(500);
      expect((JSON.parse(r.body) as { message: string }).message).toContain("读原来的 only.txt 失败");
      expect(readdirSync(root).filter((n) => n.includes(".tmp-"))).toEqual([]);
    } finally {
      restore();
    }
  });

  it("旧内容解析不出 409（fail-closed）：保存被拒，文件（含注释）原样", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "做这个" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      writeFileSync(onlyPath(root), "# 手写的备忘\nabc\n");
      const cookie = await cookieFor(c);
      const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=12");
      expect(r.status).toBe(409);
      expect((JSON.parse(r.body) as { message: string }).message).toContain("解析不出");
      expect(readFileSync(onlyPath(root), "utf8")).toBe("# 手写的备忘\nabc\n");
    } finally {
      restore();
    }
  });

  it("没有 only.txt 时首次保存即新建（已拍板：ENOENT 算空文本）：issues=15,12 写出升序两行，日志一行 ok:true，待办不刷新，forge 只被读了一次全体开着的议题", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: [], openIssues: [{ number: 15, title: "乙" }, { number: 12, title: "甲" }] });
    const { deps, refreshes } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const restore = pointProjectDir(root);
    try {
      const cookie = await cookieFor(c);
      const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=15,12");
      expect(r.status).toBe(200);
      expect((JSON.parse(r.body) as { ok: boolean; message: string }).ok).toBe(true);
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n15\n");
      // 保存不触发待办刷新（only.txt 不改变待办的解析结果，照 issue-pause 的口径）。 / A save fires no to-do
      // refresh (only.txt never changes what the to-do parses, matching issue-pause).
      await new Promise((resolve) => setImmediate(resolve));
      expect(refreshes()).toBe(0);
      const lines = readFileSync(join(root, ACTION_LOG_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean });
      expect(lines).toEqual([expect.objectContaining({ action: "scope", target: "only.txt", ok: true })]);
      expect(calls.listed).toEqual([[]]);
    } finally {
      restore();
    }
  });

  it("路径跟控制台的 root 走、不跟进程 cwd 走（root ≠ cwd、没设 SANDCASTLE_PROJECT_DIR）：GET /api/settings 读、POST /api/scope 写的都是 <root>/.sandcastle/only.txt", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "甲" }, { number: 13, title: "乙" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const prev = process.env.SANDCASTLE_PROJECT_DIR;
    delete process.env.SANDCASTLE_PROJECT_DIR;
    const file = join(root, ".sandcastle", "only.txt");
    const cwdFile = join(process.cwd(), ".sandcastle", "only.txt");
    const cwdBefore = existsSync(cwdFile) ? readFileSync(cwdFile, "utf8") : null;
    try {
      expect(process.cwd()).not.toBe(root);
      mkdirSync(join(root, ".sandcastle"), { recursive: true });
      writeFileSync(file, "# 备忘\n13\n");
      const cookie = await cookieFor(c);
      const g = await rawApi(c.port, "/api/settings", { cookie });
      expect(g.status).toBe(200);
      expect((JSON.parse(g.body) as { only: number[] | null }).only).toEqual([13]);
      const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=12");
      expect(r.status).toBe(200);
      expect(readFileSync(file, "utf8")).toBe("# 备忘\n12\n");
      expect(existsSync(cwdFile) ? readFileSync(cwdFile, "utf8") : null).toBe(cwdBefore);
    } finally {
      if (prev === undefined) delete process.env.SANDCASTLE_PROJECT_DIR;
      else process.env.SANDCASTLE_PROJECT_DIR = prev;
    }
  });

  it("成功保存保留手写注释（验收标准 1）：注释行在前原样，议题号去重升序", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "甲" }, { number: 13, title: "乙" }, { number: 14, title: "丙" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      writeFileSync(onlyPath(root), "# 先做这两张\n12\n13\n");
      const cookie = await cookieFor(c);
      const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=13,14,12,12");
      expect(r.status).toBe(200);
      expect(readFileSync(onlyPath(root), "utf8")).toBe("# 先做这两张\n12\n13\n14\n");
    } finally {
      restore();
    }
  });

  it("没接 manage 503：POST /api/scope 与 GET /api/settings 都回 503", async () => {
    const root = tempDir();
    const c = await started({ root });
    const restore = pointProjectDir(root);
    try {
      const cookie = await cookieFor(c);
      const r = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=12");
      expect(r.status).toBe(503);
      expect((JSON.parse(r.body) as { message: string }).message).toContain("设置页保存");
      const g = await rawApi(c.port, "/api/settings", { cookie });
      expect(g.status).toBe(503);
    } finally {
      restore();
    }
  });

  it("GET /api/settings：开着的议题带标题升序、无文件 only 为 null、有文件为号表；非 GET 405；解析不出 502（fail-closed）", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 15, title: "乙 & <tag>" }, { number: 12, title: "甲" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    // scopeSource 断言要求环境变量没设（来源用例单独注入）。 / The scopeSource assertions need the variable
    // unset (the source test injects its own).
    const prevOnly = process.env.SANDCASTLE_ONLY;
    delete process.env.SANDCASTLE_ONLY;
    try {
      const cookie = await cookieFor(c);
      const empty = await rawApi(c.port, "/api/settings", { cookie });
      expect(empty.status).toBe(200);
      // notify 是 #1060 给设置页并进的只读通知目标行；startConsole 没传 notify 时是空数组。 / notify is the
      // read-only notify-target rows #1060 merges into the settings page; [] when startConsole gets no notify.
      expect(JSON.parse(empty.body)).toEqual({ issues: [{ number: 12, title: "甲" }, { number: 15, title: "乙 & <tag>" }], only: null, scopeSource: "none", envOnly: null, notify: [] });
      writeFileSync(onlyPath(root), "# 手写注释\n12\n");
      const withFile = await rawApi(c.port, "/api/settings", { cookie });
      expect(withFile.status).toBe(200);
      expect(JSON.parse(withFile.body)).toEqual({ issues: [{ number: 12, title: "甲" }, { number: 15, title: "乙 & <tag>" }], only: [12], scopeSource: "file", envOnly: null, notify: [] });
      // 非 GET 405（nonce 只是随手取的，读分支不核销）。 / Non-GET 405 (the nonce is fetched in passing; read
      // branches never spend one).
      expect((await rawApi(c.port, "/api/settings", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce: await nonceOf(c, cookie), contentType: "application/x-www-form-urlencoded", body: "" })).status).toBe(405);
      // 解析不出 502：页面拿不到真实状态就不能给出可保存的样子。 / Unparsable 502: without the real state the
      // page must not look savable.
      writeFileSync(onlyPath(root), "abc\n");
      const bad = await rawApi(c.port, "/api/settings", { cookie });
      expect(bad.status).toBe(502);
    } finally {
      if (prevOnly === undefined) delete process.env.SANDCASTLE_ONLY;
      else process.env.SANDCASTLE_ONLY = prevOnly;
      restore();
    }
  });

  it("设置页议题标题过 sanitizeText（#1209）：U+202E 与 C0 控制字符剥掉，原始响应体里也不含", async () => {
    const root = tempDir();
    // 标题埋 U+202E（RLO，颠倒阅读顺序）与 BEL / SOH（C0 控制字符），净化后其余文字顺序不变。 / The title
    // carries U+202E (RLO, which reverses reading order) plus BEL / SOH (C0 controls); sanitized, the rest keeps
    // its order.
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "颠倒‮接\u0007入\u0001" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    const prevOnly = process.env.SANDCASTLE_ONLY;
    delete process.env.SANDCASTLE_ONLY;
    try {
      const cookie = await cookieFor(c);
      const r = await rawApi(c.port, "/api/settings", { cookie });
      expect(r.status).toBe(200);
      expect((JSON.parse(r.body) as { issues: Array<{ number: number; title: string }> }).issues).toEqual([{ number: 12, title: "颠倒接入" }]);
      // 原始响应体断言（不只解析后的字段）：页面拿到的串里没有这些字符。 / Assert on the raw body (not just the
      // parsed field): the string the page receives carries none of them.
      for (const ch of ["‮", "\u0007", "\u0001"]) expect(r.body).not.toContain(ch);
    } finally {
      if (prevOnly === undefined) delete process.env.SANDCASTLE_ONLY;
      else process.env.SANDCASTLE_ONLY = prevOnly;
      restore();
    }
  });

  it("GET /api/settings 带生效范围的来源（评审意见 3）：环境变量生效带 envOnly 升序、解析不出 envBroken、空名单不限范围、文件里只剩注释是 file + 空名单", async () => {
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "甲" }, { number: 13, title: "乙" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    const prev = process.env.SANDCASTLE_ONLY;
    const issues = [{ number: 12, title: "甲" }, { number: 13, title: "乙" }];
    try {
      const cookie = await cookieFor(c);
      // 环境变量生效：envOnly 去重升序。 / The variable rules: envOnly deduped, ascending.
      process.env.SANDCASTLE_ONLY = "13, 12, 13";
      const env = await rawApi(c.port, "/api/settings", { cookie });
      expect(env.status).toBe(200);
      expect(JSON.parse(env.body)).toEqual({ issues, only: null, scopeSource: "env", envOnly: [12, 13], notify: [] });
      // 解析不出：envBroken（fail-closed——页面如实说明，不摆「不限范围」的样子）。 / Unparsable: envBroken
      // (fail-closed — the page says so instead of showing an unrestricted look).
      process.env.SANDCASTLE_ONLY = "abc";
      const broken = await rawApi(c.port, "/api/settings", { cookie });
      expect(broken.status).toBe(200);
      expect(JSON.parse(broken.body)).toEqual({ issues, only: null, scopeSource: "envBroken", envOnly: null, notify: [] });
      // 空名单等于不限范围。 / An empty list means unrestricted.
      process.env.SANDCASTLE_ONLY = "";
      const blank = await rawApi(c.port, "/api/settings", { cookie });
      expect(blank.status).toBe(200);
      expect(JSON.parse(blank.body)).toEqual({ issues, only: null, scopeSource: "none", envOnly: null, notify: [] });
      // 文件里只剩注释：file + only []——实际行为不限范围，状态行照实写。 / A comments-only file: file with an
      // empty only — behaviorally unrestricted, the status line says exactly that.
      delete process.env.SANDCASTLE_ONLY;
      writeFileSync(onlyPath(root), "# 只写注释\n\n");
      const commentsOnly = await rawApi(c.port, "/api/settings", { cookie });
      expect(commentsOnly.status).toBe(200);
      expect(JSON.parse(commentsOnly.body)).toEqual({ issues, only: [], scopeSource: "file", envOnly: null, notify: [] });
    } finally {
      if (prev === undefined) delete process.env.SANDCASTLE_ONLY;
      else process.env.SANDCASTLE_ONLY = prev;
      restore();
    }
  });

  it("英文文案（终端语言 en）：成功与空勾选被拒的 message 都是英文", async () => {
    setTermLanguage("en", {});
    const root = tempDir();
    const { forge } = fakeDecideForge({ comments: [], openIssues: [{ number: 12, title: "first" }] });
    const c = await started({ root, manage: manageDeps(forge).deps });
    const restore = pointProjectDir(root);
    try {
      const cookie = await cookieFor(c);
      const denied = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=");
      expect(denied.status).toBe(400);
      expect((JSON.parse(denied.body) as { message: string }).message).toContain("No issue is ticked");
      const ok = await postForm(c, cookie, "/api/scope", await nonceOf(c, cookie), "issues=12");
      expect(ok.status).toBe(200);
      expect((JSON.parse(ok.body) as { message: string }).message).toContain("Written to .sandcastle/only.txt");
    } finally {
      restore();
    }
  });
});

// —— 卡住恢复链（#1231）：决定弹窗发的决定评论怎么让议题回到可开工，以及不可信作者的决定为什么不算 ——
// —— The stuck-recovery chain (#1231): how a decision comment posted from the decide dialog gets a ticket back to
// startable, and why a stranger's decision comment counts for nothing ——

/** splitPicked 用的标签名（照 main.ts 的 LABEL / DEFAULT_LABELS 同一套）。 / The label names for splitPicked (the same set as main.ts's LABEL / DEFAULT_LABELS). */
const LIST_LABELS = { prepped: DEFAULT_LABELS.prepped, prOpen: DEFAULT_LABELS.prOpen, stuck: DEFAULT_LABELS.stuck, needsTriage: DEFAULT_LABELS.needsTriage };

/** 代拍板标记（main.ts 的 DECIDED_MARK，只认宿主机 / agent 身份写的）。 / The decision marker (main.ts's DECIDED_MARK, honoured only from the host / agent identities). */
const DECIDED_MARK = "<!-- sandcastle:decided -->";

/** 卡住 / 恢复用例里的议题（卡住时带 picked + prepped + stuck + ready-for-human）。 / The ticket in the stuck / recovery cases (stuck it carries picked + prepped + stuck + ready-for-human). */
const relisted = (labels: string[]): ForgeIssue => ({ number: Number(ISSUE), title: "接入方式选哪个", body: "", labels, updatedAt: "", author: { login: "kobe", bot: false } });

/** reviewContext 的选项：宿主机身份有写权限（可信），agent 与陌生人都不可信。 / reviewContext's options: the host identity has write access (trusted); the agent and strangers don't. */
const ctxOpts = { trusted: (a: Author) => a.login === HOST_LOGIN, markLogins: [HOST_LOGIN, AGENT_LOGIN], decidedMark: DECIDED_MARK };

describe("卡住恢复链（#1231）", () => {
  it("验收 1：决定弹窗发「决定：B（经控制台）」并摘 stuck / ready-for-human → splitPicked 下一轮进 candidates → 决定正文进实现上下文 → latestStuck 认已决定", async () => {
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: commentsFor() });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=B");
    expect(r.status).toBe(200);
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
    expect(calls.removed).toEqual([DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman]);
    expect(calls.removedIds).toEqual([ISSUE, ISSUE]);
    // 标签变化按断言到的 removed 调用记到议题上（fakeDecideForge 不保存标签状态）：摘掉后只剩 picked + prepped。
    // / The label moves land on the ticket per the asserted removed calls (fakeDecideForge keeps no label state):
    // after removal only picked + prepped remain.
    const labelsBefore = [DEFAULT_LABELS.picked, DEFAULT_LABELS.prepped, DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman];
    const labelsAfter = labelsBefore.filter((l) => !calls.removed.includes(l));
    expect(labelsAfter).toEqual([DEFAULT_LABELS.picked, DEFAULT_LABELS.prepped]);
    // 卡住时同一份 picked 列表不进 candidates；摘掉标签后下一轮列出的就是它——可开工。
    // / While stuck the same picked listing yields no candidate; with the labels off, the next listing is this one —
    // startable.
    expect(splitPicked([relisted(labelsBefore)], LIST_LABELS).candidates).toEqual([]);
    const { candidates, waiting } = splitPicked([relisted(labelsAfter)], LIST_LABELS);
    expect(candidates.map((i) => i.number)).toEqual([Number(ISSUE)]);
    expect(waiting).toEqual([]);
    // 实现上下文：下一轮以宿主机身份读到的评论（卡住评论 + 发出的决定）拼进注入 Markdown——决定正文在里面，
    // 卡住问题本身是 agent 写的、不可信，不进。 / The implementation context: the comments the next gather reads
    // as the host (stuck comment plus the posted decision) assemble into the injected Markdown — the decision body
    // is in it; the stuck question itself is the agent's, untrusted, and stays out.
    const decidedComments: ForgeComment[] = [...commentsFor(), { body: calls.comments[0]!, author: { login: HOST_LOGIN, bot: false } }];
    const ctx = reviewContext(
      { issue: { title: "接入方式选哪个", body: "## What to build\n照选项 B 接。" }, comments: decidedComments, pr: null, refs: [] },
      ctxOpts,
    );
    expect(ctx).toContain("决定：B（经控制台）");
    expect(ctx).not.toContain("要人拍板：接入方式选哪个。");
    // 决定之后弹窗与 decide 路由共用的 latestStuck 认「已决定」。 / After the decision, latestStuck — shared by the
    // popup and the decide route — reads it as decided.
    const stuck = latestStuck(decidedComments, stuckLogins(HOST_LOGIN, AGENT_LOGIN), (s) => s);
    expect(stuck.found).toBe(true);
    expect(stuck.decided).toBe(true);
  });

  it("验收 2：陌生作者写「决定：A」不生效——splitPicked 仍排除、上下文里没有、latestStuck 不认已决定，/api/decide 照常可提交", async () => {
    // 陌生作者（无写权限、不在可信名单）在卡住评论之后写「决定：A」：forge 返回的全部评论里它就在，
    // 三个读数（调度、上下文、决定弹窗）都不能把它当决定。 / A stranger (no write access, not on the trusted
    // list) writes "决定：A" after the stuck comment: it sits in the full comment list the forge returns, and none
    // of the three readings (scheduling, context, decide dialog) may take it as a decision.
    // 另一条照抄控制台格式「决定：A（经控制台）」：格式对上也不算，只认宿主机 / agent 身份写的。 / Another copies the
    // console format "决定：A（经控制台）" verbatim: a matching format still counts for nothing off the host / agent identities.
    const withStranger: ForgeComment[] = [
      ...commentsFor(),
      { body: "决定：A", author: { login: "stranger", bot: false } },
      { body: "决定：A（经控制台）", author: { login: "stranger", bot: false } },
    ];
    const root = tempDir();
    const { forge, calls } = fakeDecideForge({ comments: withStranger });
    const { deps } = manageDeps(forge);
    const c = await started({ root, manage: deps });
    const cookie = await cookieFor(c);
    // stuck 标签没人摘：同一份 picked 列表不进 candidates。 / Nobody removed the stuck label: the same picked
    // listing yields no candidate.
    const { candidates, waiting } = splitPicked([relisted([DEFAULT_LABELS.picked, DEFAULT_LABELS.prepped, DEFAULT_LABELS.stuck])], LIST_LABELS);
    expect(candidates).toEqual([]);
    expect(waiting).toEqual([]);
    // 上下文里没有陌生人的决定。 / The context does not carry the stranger's decision.
    const ctx = reviewContext(
      { issue: { title: "接入方式选哪个", body: "## What to build\n照选项 B 接。" }, comments: withStranger, pr: null, refs: [] },
      ctxOpts,
    );
    expect(ctx).not.toContain("决定：A");
    // latestStuck 不认已决定——弹窗照旧可打开。 / latestStuck does not read it as decided — the popup still opens.
    const stuck = latestStuck(withStranger, stuckLogins(HOST_LOGIN, AGENT_LOGIN), (s) => s);
    expect(stuck.found).toBe(true);
    expect(stuck.decided).toBe(false);
    // /api/decide 照常可提交：决定照发、两个标签照摘（控制台的决定不受陌生评论影响）。 / /api/decide still
    // submits: the decision posts and both labels come off (a console decision is untouched by the stranger's comment).
    const r = await postForm(c, cookie, `/api/decide/${ISSUE}`, await nonceOf(c, cookie), "choice=B");
    expect(r.status).toBe(200);
    expect(calls.comments).toEqual(["决定：B（经控制台）"]);
    expect(calls.removed).toEqual([DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman]);
  });
});

describe("一句话派活（#1310）", () => {
  /** createIssue 的入参记录（标题 / 正文 / 标签）。 / The createIssue arguments on record (title / body / labels). */
  type Created = { title: string; body: string; labels: string[] };

  /** 只实现 createIssue（可选 issueUrl）的桩 forge，记录入参、可注入失败与「创建后」钩子。 / A stub forge implementing only createIssue (optional issueUrl): it records the arguments and takes injectable failure and an "after create" hook. */
  const fakeDispatchForge = (o: { number?: string; failCreate?: Error; issueUrl?: (id: string) => string | undefined; afterCreate?: () => void } = {}): { forge: Forge; created: Created[] } => {
    const created: Created[] = [];
    const forge: Forge = {
      createIssue: (draft: { title: string; body: string; labels: string[] }) => {
        created.push({ title: draft.title, body: draft.body, labels: [...draft.labels] });
        o.afterCreate?.();
        if (o.failCreate) throw o.failCreate;
        return o.number ?? "77";
      },
      ...(o.issueUrl ? { issueUrl: o.issueUrl } : {}),
      viewerLogin: HOST_LOGIN,
    } as unknown as Forge;
    return { forge, created };
  };

  /** 真 githubForge 包一层假 gh：记录 argv、按顺序回放输出。 / The real githubForge over a fake gh: it records argv and replays outputs in order. */
  const fakeGh = (...outputs: string[]): { forge: Forge; calls: string[][] } => {
    const calls: string[][] = [];
    return { calls, forge: githubForge((args) => { calls.push(args); return outputs.shift() ?? ""; }) };
  };

  /** 真 gitlabForge 包一层假 glab：记录 argv、按顺序回放输出。 / The real gitlabForge over a fake glab: it records argv and replays outputs in order. */
  const fakeGlab = (...outputs: string[]): { forge: Forge; calls: string[][] } => {
    const calls: string[][] = [];
    return { calls, forge: gitlabForge((args) => { calls.push(args); return outputs.shift() ?? ""; }) };
  };

  // 一句话正文里带断言标记，且标记落在 80 码点之后（标题最多截 80 码点，绝不可能带上它）。 / The sentence carries an
  // assertion marker past 80 code points (the title clips at 80, so it can never pick the marker up).
  const SENTENCE = "帮我把登录页的报错修一下";
  const LONG_SENTENCE =
    "请把导入向导第三步的行政区划选择改成可跳过，并在页面页脚加上当前版本的构建号、构建时间和对应提交号，方便现场排查问题时把版本一次报全，也省得再让人翻构建日志逐条对。另请在导出报告里附上这两项。\n（这行是给断言用的标记 SENTINEL-MARKER-9Q）";

  /** 派活表单体（confirm 缺省不带 = 预览）。 / The dispatch form body (confirm omitted = preview). */
  const dispatchBody = (text: string, confirm?: boolean): string =>
    new URLSearchParams(confirm === true ? { text, confirm: "1" } : { text }).toString();

  /** 过三道门 POST /api/dispatch。 / POST /api/dispatch past all three gates. */
  const postDispatch = async (c: Awaited<ReturnType<typeof started>>, text: string, confirm?: boolean): Promise<{ status: number | undefined; body: string }> => {
    const cookie = await cookieFor(c);
    return postForm(c, cookie, "/api/dispatch", await nonceOf(c, cookie), dispatchBody(text, confirm));
  };

  /** 读审计日志（没有文件回空数组）。 / The audit log entries (an empty array when there is no file). */
  const actionLog = (root: string): { action: string; target: string; ok: boolean; message: string; text?: string }[] => {
    const file = join(root, ACTION_LOG_FILE);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean; message: string; text?: string });
  };

  it("三道门：缺 nonce / 错 Origin / 缺 cookie 一律 403，非表单 415；forge 与 only.txt 都不动（验收标准 1）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "12\n");
      const { forge, created } = fakeDispatchForge();
      c = await started({ root, manage: manageDeps(forge).deps });
      const cookie = await cookieFor(c);
      const nonce = await nonceOf(c, cookie);
      const body = dispatchBody(SENTENCE, true);
      const form = "application/x-www-form-urlencoded";
      // 缺 nonce（表单类型要在服务层的 415 门之前带上，缺 nonce 的 403 来自 actions 的第二道门）。 / No nonce (the
      // form type must come first — the server layer's 415 gate sits ahead of actions' nonce gate).
      expect((await rawApi(c.port, "/api/dispatch", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, contentType: form, body })).status).toBe(403);
      // Origin 不是控制台自己的地址。 / The Origin is not the console's own address.
      expect((await rawApi(c.port, "/api/dispatch", { method: "POST", cookie, origin: "http://127.0.0.1:9", nonce, contentType: form, body })).status).toBe(403);
      // 缺 cookie。 / No cookie.
      expect((await rawApi(c.port, "/api/dispatch", { method: "POST", origin: `http://127.0.0.1:${c.port}`, nonce, contentType: form, body })).status).toBe(403);
      // 不是表单。 / Not a form.
      expect((await rawApi(c.port, "/api/dispatch", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce, contentType: "application/json", body })).status).toBe(415);
      expect(created).toEqual([]);
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n");
      // 进了 handleAction 的两道 403（缺 nonce、错 Origin）走 finish，审计日志记 ok:false、空 target；
      // 服务层的缺 cookie 与非表单 415 不进审计日志。 / The two 403s that reach handleAction (no nonce, wrong
      // Origin) go through finish and land in the log as ok:false with an empty target; the server-layer no-cookie
      // refusal and the non-form 415 never reach it.
      const log = actionLog(root);
      expect(log).toHaveLength(2);
      expect(log.every((e) => e.action === "dispatch" && e.ok === false && e.target === "" && e.text === undefined)).toBe(true);
    } finally {
      undo();
      await c?.close();
    }
  });

  it("空一句话与超 500 码点回 400，范围文件不动；确认请求记 ok:false 与原文、预览请求不记（验收标准 1、3）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "12\n");
      const { forge, created } = fakeDispatchForge();
      c = await started({ root, manage: manageDeps(forge).deps });
      // 不带 confirm=1 的无效输入仍是预览请求：照样 400，但不写审计日志（验收标准 3）。
      // Invalid input without confirm=1 is still a preview request: 400 all the same, but no audit line (criterion 3).
      const emptyPreview = await postDispatch(c, "   ");
      expect(emptyPreview.status).toBe(400);
      expect(emptyPreview.body).toContain("一句话是空的");
      const longPreview = await postDispatch(c, "一".repeat(501));
      expect(longPreview.status).toBe(400);
      expect(longPreview.body).toContain("超过 500 个码点");
      expect(existsSync(join(root, ACTION_LOG_FILE))).toBe(false);
      const empty = await postDispatch(c, "   ", true);
      expect(empty.status).toBe(400);
      expect(empty.body).toContain("一句话是空的");
      const long = await postDispatch(c, "一".repeat(501), true);
      expect(long.status).toBe(400);
      expect(long.body).toContain("超过 500 个码点");
      expect(created).toEqual([]);
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n");
      const log = actionLog(root);
      expect(log).toHaveLength(2);
      expect(log.every((e) => e.action === "dispatch" && e.ok === false && e.target === "")).toBe(true);
      expect(log[0]?.text).toBe("   ");
      // 审计日志的 text 走 cut（200 码点）。 / The log's text goes through cut (200 code points).
      expect(log[1]?.text).toBe("一".repeat(200));
    } finally {
      undo();
      await c?.close();
    }
  });

  it("预览（不带 confirm）回标题 / 正文 / 标签，不建议题、不写 only.txt、不记审计日志（验收标准 2、3）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const { forge, created } = fakeDispatchForge();
      c = await started({ root, manage: manageDeps(forge).deps });
      const r = await postDispatch(c, SENTENCE);
      expect(r.status).toBe(200);
      const out = JSON.parse(r.body) as { ok: boolean; title: string; body: string; labels: string[]; message: string };
      expect(out.ok).toBe(true);
      expect(out.title).toBe(SENTENCE);
      expect(out.body).toBe(`${SENTENCE}\n\n${DISPATCH_NOTE}`);
      expect(out.labels).toEqual([DEFAULT_LABELS.readyForAgent, DEFAULT_LABELS.picked]);
      expect(out.message).toContain("预览");
      expect(created).toEqual([]);
      expect(existsSync(onlyPath(root))).toBe(false);
      expect(existsSync(join(root, ACTION_LOG_FILE))).toBe(false);
    } finally {
      undo();
      await c?.close();
    }
  });

  it("范围来自 SANDCASTLE_ONLY 时确认即 409（议题没建）；设了但解析不出也 409（验收标准 1）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    let c2: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const { forge, created } = fakeDispatchForge();
      c = await started({ root, manage: manageDeps(forge).deps, onlyEnv: "12,13" });
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(409);
      expect(r.body).toContain("环境变量 SANDCASTLE_ONLY");
      expect(created).toEqual([]);
      expect(existsSync(onlyPath(root))).toBe(false);
      // 设了但解析不出。 / Set but not parsable.
      const { forge: forge2, created: created2 } = fakeDispatchForge();
      c2 = await started({ root, manage: manageDeps(forge2).deps, onlyEnv: "foo" });
      const r2 = await postDispatch(c2, SENTENCE, true);
      expect(r2.status).toBe(409);
      expect(r2.body).toContain("设了但解析不出");
      expect(created2).toEqual([]);
      const log = actionLog(root);
      expect(log).toHaveLength(2);
      expect(log.every((e) => e.ok === false && e.target === "" && e.text === SENTENCE)).toBe(true);
    } finally {
      undo();
      await c?.close();
      await c2?.close();
    }
  });

  it("only.txt 解析不出议题号时确认即 409（议题没建），文件原样保留（验收标准 1）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "# 备注\nfoo\n");
      const { forge, created } = fakeDispatchForge();
      c = await started({ root, manage: manageDeps(forge).deps });
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(409);
      expect(r.body).toContain("解析不出");
      expect(created).toEqual([]);
      expect(readFileSync(onlyPath(root), "utf8")).toBe("# 备注\nfoo\n");
    } finally {
      undo();
      await c?.close();
    }
  });

  it("确认成功：创建议题并按 #1325 语义追加 only.txt，回议题号与 url，审计日志记 target 与原文（验收标准 2、3）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "12\n");
      const { forge, created } = fakeDispatchForge({ issueUrl: (id) => `https://github.test/acme/widget/issues/${id}` });
      c = await started({ root, manage: manageDeps(forge).deps });
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(200);
      const out = JSON.parse(r.body) as { ok: boolean; number: number; url: string; message: string };
      expect(out.ok).toBe(true);
      expect(out.number).toBe(77);
      expect(out.url).toBe("https://github.test/acme/widget/issues/77");
      expect(out.message).toContain("已创建议题 #77");
      expect(created).toEqual([{ title: SENTENCE, body: `${SENTENCE}\n\n${DISPATCH_NOTE}`, labels: [DEFAULT_LABELS.readyForAgent, DEFAULT_LABELS.picked] }]);
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n77\n");
      expect(actionLog(root)).toEqual([{ at: expect.any(String), action: "dispatch", target: "77", ok: true, message: expect.any(String), text: SENTENCE }]);
    } finally {
      undo();
      await c?.close();
    }
  });

  it("不限范围（only.txt 不存在且无环境变量）时确认成功不写文件，响应带 unrestricted:true（验收标准 2）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const { forge, created } = fakeDispatchForge();
      c = await started({ root, manage: manageDeps(forge).deps, onlyEnv: "" });
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(200);
      const out = JSON.parse(r.body) as { ok: boolean; number: number; unrestricted?: boolean; message: string };
      expect(out.ok).toBe(true);
      expect(out.number).toBe(77);
      expect(out.unrestricted).toBe(true);
      expect(out.message).toContain("不限范围");
      expect(created).toHaveLength(1);
      expect(existsSync(onlyPath(root))).toBe(false);
    } finally {
      undo();
      await c?.close();
    }
  });

  it("forge 抛错回 502 且 only.txt 不动、审计日志 ok:false；返回值不是议题号也 502（验收标准 2、3）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    let c2: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "12\n");
      const { forge, created } = fakeDispatchForge({ failCreate: new Error("boom") });
      c = await started({ root, manage: manageDeps(forge).deps });
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(502);
      expect(r.body).toContain("创建议题失败");
      expect(created).toHaveLength(1);
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n");
      expect(actionLog(root)[0]?.ok).toBe(false);
      expect(actionLog(root)[0]?.target).toBe("");
      // 返回值不是合法议题号。 / The return value is not a valid issue number.
      const { forge: forge2 } = fakeDispatchForge({ number: "https://example.test/none" });
      c2 = await started({ root, manage: manageDeps(forge2).deps });
      const r2 = await postDispatch(c2, SENTENCE, true);
      expect(r2.status).toBe(502);
      expect(r2.body).toContain("不是合法议题号");
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n");
    } finally {
      undo();
      await c?.close();
      await c2?.close();
    }
  });

  it("gh 失败的 502 只带 stderr 首行：原文与命令行参数不进响应 message 与审计日志（评审意见 1）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "12\n");
      // 照 execFileSync 的错误形状：message 是「Command failed: 整条命令行」再接 stderr。 / Shaped like an
      // execFileSync error: the message is "Command failed: <whole command line>" followed by stderr.
      const forge = githubForge((args) => {
        throw Object.assign(new Error(`Command failed: gh ${args.join(" ")}\nHTTP 403: Resource not accessible`), { stderr: "HTTP 403: Resource not accessible\n" });
      });
      c = await started({ root, manage: manageDeps(forge).deps });
      const r = await postDispatch(c, LONG_SENTENCE, true);
      expect(r.status).toBe(502);
      const message = (JSON.parse(r.body) as { message: string }).message;
      expect(message).toContain("HTTP 403");
      expect(message).not.toContain("SENTINEL-MARKER-9Q");
      expect(message).not.toContain("--body");
      const last = actionLog(root).at(-1)!;
      expect(last.ok).toBe(false);
      expect(last.message).toContain("HTTP 403");
      expect(last.message).not.toContain("SENTINEL-MARKER-9Q");
      expect(last.message).not.toContain("--body");
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n");
    } finally {
      undo();
      await c?.close();
    }
  });

  it("没有 stderr 时 Command failed / 超时的 message 只留笼统原因，不带命令行（评审意见 1）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    const servers: Awaited<ReturnType<typeof started>>[] = [];
    try {
      writeFileSync(onlyPath(root), "12\n");
      const errors = [
        (args: string[]) => new Error(`Command failed: gh ${args.join(" ")}`),
        (args: string[]) => new Error(`command timed out (60s): gh ${args.join(" ").slice(0, 200)}`),
        (args: string[]) => new Error(`命令超时（60 秒）：gh ${args.join(" ").slice(0, 200)}`),
      ];
      for (const make of errors) {
        const forge = githubForge((args) => { throw make(args); });
        const c = await started({ root, manage: manageDeps(forge).deps });
        servers.push(c);
        const r = await postDispatch(c, LONG_SENTENCE, true);
        expect(r.status).toBe(502);
        const message = (JSON.parse(r.body) as { message: string }).message;
        expect(message).not.toContain("--title");
        expect(message).not.toContain("issue create");
        expect(actionLog(root).at(-1)!.message).not.toContain("--title");
      }
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n");
    } finally {
      undo();
      for (const s of servers) await s.close();
    }
  });

  it("议题已建但重读 only.txt 失败 / 范围解析不出：回 500 并带议题号、请手工加范围（验收标准 2）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    let c2: Awaited<ReturnType<typeof started>> | undefined;
    try {
      // 重读失败：only.txt 被换成目录。 / The re-read fails: only.txt is swapped for a directory.
      writeFileSync(onlyPath(root), "12\n");
      const file = onlyPath(root);
      const { forge } = fakeDispatchForge({ afterCreate: () => { rmSync(file); mkdirSync(file); } });
      c = await started({ root, manage: manageDeps(forge).deps });
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(500);
      expect(r.body).toContain("议题 #77 已创建");
      expect(r.body).toContain("请手工把 #77 加进范围");
      // 重读成功但解析不出（先把上一幕留下的目录换回文件）。 / The re-read succeeds but does not parse (first swap
      // the directory left by the previous act back for a file).
      rmSync(onlyPath(root), { recursive: true });
      writeFileSync(onlyPath(root), "12\n");
      const { forge: forge2 } = fakeDispatchForge({ afterCreate: () => writeFileSync(onlyPath(root), "foo\n") });
      c2 = await started({ root, manage: manageDeps(forge2).deps });
      const r2 = await postDispatch(c2, SENTENCE, true);
      expect(r2.status).toBe(500);
      expect(r2.body).toContain("范围没有更新");
      expect(r2.body).toContain("#77");
      expect(readFileSync(onlyPath(root), "utf8")).toBe("foo\n");
    } finally {
      undo();
      await c?.close();
      await c2?.close();
    }
  });

  it("英文界面下范围拒绝的 409 / 建成后 500 文案完整，不被 200 字的 cut 截掉（浏览器验收小问题）", async () => {
    setTermLanguage("en", {});
    const root = tempDir();
    const undo = pointProjectDir(root);
    const servers: Awaited<ReturnType<typeof started>>[] = [];
    try {
      const messageOf = (r: { body: string }) => (JSON.parse(r.body) as { message: string }).message;
      // 环境变量独占范围 / 解析不出 / only.txt 解析不出，三条 409 各自带完整的处理建议。 / The three 409s each keep
      // their whole remedy: variable-only scope, unparsable variable, unparsable only.txt.
      const env = await started({ root, manage: manageDeps(fakeDispatchForge().forge).deps, onlyEnv: "12,13" });
      servers.push(env);
      expect(messageOf(await postDispatch(env, SENTENCE, true))).toMatch(/save the scope from the settings page\.$/);
      const broken = await started({ root, manage: manageDeps(fakeDispatchForge().forge).deps, onlyEnv: "foo" });
      servers.push(broken);
      expect(messageOf(await postDispatch(broken, SENTENCE, true))).toMatch(/fix or clear it first\.$/);
      writeFileSync(onlyPath(root), "foo\n");
      const unparsable = await started({ root, manage: manageDeps(fakeDispatchForge().forge).deps });
      servers.push(unparsable);
      expect(messageOf(await postDispatch(unparsable, SENTENCE, true))).toMatch(/tidy the file by hand first\.$/);
      // 建成后 only.txt 被改得解析不出：议题号与「手工加」都留在消息里。 / After creation only.txt turns
      // unparsable: the issue number and the add-by-hand ask both survive.
      writeFileSync(onlyPath(root), "12\n");
      const post = await started({ root, manage: manageDeps(fakeDispatchForge({ afterCreate: () => writeFileSync(onlyPath(root), "foo\n") }).forge).deps });
      servers.push(post);
      const r = await postDispatch(post, SENTENCE, true);
      expect(r.status).toBe(500);
      expect(messageOf(r)).toMatch(/^Issue #77 was created.*add #77 by hand\.$/);
    } finally {
      undo();
      for (const s of servers) await s.close();
    }
  });

  it("GitHub 真 forge：argv 数组形状正确，整句只出现在 body 参数里；议题号与 url 回对（验收标准 2）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "12\n");
      const { forge, calls } = fakeGh("https://github.com/acme/widget/issues/77", "https://github.com/acme/widget");
      c = await started({ root, manage: manageDeps(forge).deps });
      const r = await postDispatch(c, LONG_SENTENCE, true);
      expect(r.status).toBe(200);
      expect(calls).toHaveLength(2);
      const argv = calls[0]!;
      expect(Array.isArray(argv)).toBe(true);
      expect(argv).toEqual([
        "issue", "create",
        "--title", expect.any(String),
        "--body", expect.any(String),
        "--label", DEFAULT_LABELS.readyForAgent,
        "--label", DEFAULT_LABELS.picked,
      ]);
      const title = argv[3] as string;
      const body = argv[5] as string;
      expect(title.endsWith("…")).toBe(true);
      expect(title).not.toContain("SENTINEL-MARKER-9Q");
      expect(body).toContain("SENTINEL-MARKER-9Q");
      expect(body).toContain(DISPATCH_NOTE);
      // repo view 的探测只拿仓库主页，不带句子。 / The repo view probe only fetches the repo URL, sentence-free.
      expect(calls[1]).not.toContain("SENTINEL-MARKER-9Q");
      const out = JSON.parse(r.body) as { number: number; url: string };
      expect(out.number).toBe(77);
      expect(out.url).toBe("https://github.com/acme/widget/issues/77");
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n77\n");
    } finally {
      undo();
      await c?.close();
    }
  });

  it("GitLab 真 forge：argv 数组形状正确，整句只出现在 description 参数里；议题号与 url 回对（验收标准 2）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "12\n");
      const { forge, calls } = fakeGlab(JSON.stringify({ iid: 77 }), JSON.stringify({ web_url: "https://gitlab.com/acme/widget/-/issues/77" }));
      c = await started({ root, manage: manageDeps(forge).deps });
      const r = await postDispatch(c, LONG_SENTENCE, true);
      expect(r.status).toBe(200);
      const argv = calls[0]!;
      expect(Array.isArray(argv)).toBe(true);
      // glab 把值并进一个参数（title=… / description=…），逐位断言。 / glab folds the value into one argument
      // (title=… / description=…), so the assertion goes position by position.
      expect(argv.slice(0, 4)).toEqual(["api", "--method", "POST", "projects/:id/issues"]);
      expect([argv[4], argv[6], argv[8]]).toEqual(["-f", "-f", "-f"]);
      expect(argv[9]).toBe(`labels=${DEFAULT_LABELS.readyForAgent},${DEFAULT_LABELS.picked}`);
      const title = (argv[5] as string).slice("title=".length);
      const description = (argv[7] as string).slice("description=".length);
      expect(title.endsWith("…")).toBe(true);
      expect(title).not.toContain("SENTINEL-MARKER-9Q");
      expect(description).toContain("SENTINEL-MARKER-9Q");
      const out = JSON.parse(r.body) as { number: number; url: string };
      expect(out.number).toBe(77);
      expect(out.url).toBe("https://gitlab.com/acme/widget/-/issues/77");
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n77\n");
    } finally {
      undo();
      await c?.close();
    }
  });

  it("manage 没接上回 503；非本机监听且没开 opt-in 回 403，forge 不动（验收标准 1）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    let c2: Awaited<ReturnType<typeof started>> | undefined;
    try {
      c = await started({ root });
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(503);
      expect(r.body).toContain("没有接上一句话派活");
      const { forge, created } = fakeDispatchForge();
      c2 = await started({ root, manage: manageDeps(forge).deps, dispatchHost: "0.0.0.0" });
      const r2 = await postDispatch(c2, SENTENCE, true);
      expect(r2.status).toBe(403);
      expect(r2.body).toContain("一句话派活没有启用");
      expect(created).toEqual([]);
    } finally {
      undo();
      await c?.close();
      await c2?.close();
    }
  });

  it("非本机监听但开了 console.dispatchOnRemote：派活照常 200（验收标准 1）", async () => {
    const root = tempDir();
    const undo = pointProjectDir(root);
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      writeFileSync(onlyPath(root), "12\n");
      const { forge, created } = fakeDispatchForge();
      c = await started({ root, manage: manageDeps(forge).deps, dispatchHost: "0.0.0.0", dispatchOnRemote: true });
      const r = await postDispatch(c, SENTENCE, true);
      expect(r.status).toBe(200);
      expect(created).toHaveLength(1);
      expect(readFileSync(onlyPath(root), "utf8")).toBe("12\n77\n");
    } finally {
      undo();
      await c?.close();
    }
  });
});

describe("项目经验规则的采纳 / 驳回 / 删除接口（#1330）", () => {
  /** 候选文件与 lessons.md 在临时项目里的路径（root 是项目根，configDir 在层内自己拼）。 / The candidates file's and lessons.md's paths inside a temp project (root is the project root; configDir is joined inside the layer). */
  const candPath = (root: string): string => join(configDir(root), LESSONS_CANDIDATES_FILE);
  const mdPath = (root: string): string => join(configDir(root), LESSONS_MD_FILE);
  /** 造一条候选（最小字段集）。 / One candidate (minimal fields). */
  const cand = (key: string, text: string, status: "pending" | "adopted" | "rejected" = "pending"): LessonCandidate => ({
    id: lessonId(key),
    key,
    text,
    issues: ["12"],
    count: 2,
    status,
  });
  /** 种一批候选进候选文件。 / Seeds candidates into the candidates file. */
  const seed = (root: string, ...cands: LessonCandidate[]): void => {
    writeLessonsFile(root, { version: 1, observations: [], candidates: cands });
  };
  /** 过三道门 POST 一条 lessons 路由。 / POSTs a lessons route past all three gates. */
  const postLesson = async (c: Awaited<ReturnType<typeof started>>, op: string, id: string, body = ""): Promise<{ status: number | undefined; body: string }> => {
    const cookie = await cookieFor(c);
    return postForm(c, cookie, `/api/lessons/${op}/${id}`, await nonceOf(c, cookie), body);
  };
  /** 读审计日志（没有文件回空数组）。 / The audit log entries (an empty array when there is no file). */
  const actionLog = (root: string): { action: string; target: string; ok: boolean; message: string }[] => {
    const file = join(root, ACTION_LOG_FILE);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { action: string; target: string; ok: boolean; message: string });
  };

  it("三道门：缺 nonce / 错 Origin / 缺 cookie 一律 403，非表单 415；两份经验文件一个字节不动（验收标准 2）", async () => {
    const root = tempDir();
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      mkdirSync(configDir(root), { recursive: true });
      writeFileSync(mdPath(root), "- 已有规则 <!-- lesson:abc123def456 -->\n");
      const beforeMd = readFileSync(mdPath(root), "utf8");
      c = await started({ root });
      const cookie = await cookieFor(c);
      const nonce = await nonceOf(c, cookie);
      const form = "application/x-www-form-urlencoded";
      const path = `/api/lessons/reject/${lessonId("verify:重复失败")}`;
      // 缺 nonce（表单类型要在服务层 415 门之前带上，403 来自 actions 的第二道门）。 / No nonce (the form type
      // must come first — the server layer's 415 gate sits ahead of actions' nonce gate).
      expect((await rawApi(c.port, path, { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, contentType: form, body: "" })).status).toBe(403);
      expect((await rawApi(c.port, path, { method: "POST", cookie, origin: "http://127.0.0.1:9", nonce, contentType: form, body: "" })).status).toBe(403);
      expect((await rawApi(c.port, path, { method: "POST", origin: `http://127.0.0.1:${c.port}`, nonce, contentType: form, body: "" })).status).toBe(403);
      expect((await rawApi(c.port, path, { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce, contentType: "application/json", body: "" })).status).toBe(415);
      expect(readFileSync(mdPath(root), "utf8")).toBe(beforeMd);
      expect(existsSync(candPath(root))).toBe(false);
      // 进了 handleAction 的两道 403（缺 nonce、错 Origin）走 finish 记 ok:false、target 空；服务层的缺 cookie
      // 与 415 不进日志。 / The two 403s reaching handleAction (no nonce, wrong Origin) go through finish as
      // ok:false with an empty target; the server-layer no-cookie refusal and the 415 never reach the log.
      const log = actionLog(root);
      expect(log).toHaveLength(2);
      expect(log.every((e) => e.action === "lesson-reject" && e.ok === false && e.target === "")).toBe(true);
    } finally {
      await c?.close();
    }
  });

  it("采纳：pending 候选追加进 lessons.md、改 adopted，日志记 ok:true 与 id；没接 manage 也能用（验收标准 1、2）", async () => {
    const root = tempDir();
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const key = "verify:重复失败";
      seed(root, cand(key, "提交前先跑通测试"));
      const id = lessonId(key);
      // 故意不接 manage：教训接口只碰本地文件，没有项目配置也必须能用，不能 503。
      // Deliberately no manage: the lesson endpoints only touch local files and must work without a project
      // config — never 503.
      c = await started({ root });
      const r = await postLesson(c, "adopt", id);
      expect(r.status).toBe(200);
      const out = JSON.parse(r.body) as { ok: boolean; message: string };
      expect(out.ok).toBe(true);
      expect(readFileSync(mdPath(root), "utf8")).toBe(`- 提交前先跑通测试 <!-- lesson:${id} -->\n`);
      expect((readLessonsFile(root) as LessonsFile).candidates[0]!.status).toBe("adopted");
      const log = actionLog(root);
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ action: "lesson-adopt", target: id, ok: true });
    } finally {
      await c?.close();
    }
  });

  it("修改后采纳：text 表单字段替换草稿（换行压平、密钥脱敏），草稿文本在候选文件里不动（验收标准 1）", async () => {
    const root = tempDir();
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const key = "gate:pnpm lint";
      seed(root, cand(key, "提交前先跑通 `pnpm lint`"));
      const id = lessonId(key);
      c = await started({ root });
      registerSecret("sk-live-secret");
      const form = new URLSearchParams({ text: "提交前先跑 pnpm lint\n再跑 typecheck（密钥 sk-live-secret 别写进提交）" }).toString();
      const r = await postLesson(c, "adopt", id, form);
      expect(r.status).toBe(200);
      const md = readFileSync(mdPath(root), "utf8");
      expect(md).toContain("- 提交前先跑 pnpm lint 再跑 typecheck（密钥 *** 别写进提交） <!-- lesson:");
      expect(md).not.toContain("sk-live-secret");
      expect(md.split("\n")).toHaveLength(2);
      expect((readLessonsFile(root) as LessonsFile).candidates[0]).toMatchObject({ status: "adopted", text: "提交前先跑通 `pnpm lint`" });
      expect(actionLog(root)[0]).toMatchObject({ action: "lesson-adopt", target: id, ok: true });
    } finally {
      await c?.close();
    }
  });

  it("驳回与删除：pending 改 rejected、删掉 lessons.md 里的行，各自记 ok:true（验收标准 1）", async () => {
    const root = tempDir();
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const key = "review:回锅";
      const other = cand("verify:别的", "别的规则", "adopted");
      seed(root, cand(key, "评审意见要逐条回应"), other);
      const id = lessonId(key);
      mkdirSync(configDir(root), { recursive: true });
      writeFileSync(mdPath(root), `- 评审意见要逐条回应 <!-- lesson:${id} -->\n- 别的规则 <!-- lesson:${other.id} -->\n`);
      c = await started({ root });
      const rj = await postLesson(c, "reject", id);
      expect(rj.status).toBe(200);
      expect((readLessonsFile(root) as LessonsFile).candidates.map((x) => x.status)).toEqual(["rejected", "adopted"]);
      expect(actionLog(root)[0]).toMatchObject({ action: "lesson-reject", target: id, ok: true });
      // 驳回不动 lessons.md。 / Rejecting leaves lessons.md alone.
      expect(readFileSync(mdPath(root), "utf8")).toBe(`- 评审意见要逐条回应 <!-- lesson:${id} -->\n- 别的规则 <!-- lesson:${other.id} -->\n`);
      const del = await postLesson(c, "delete", other.id);
      expect(del.status).toBe(200);
      expect(readFileSync(mdPath(root), "utf8")).toBe(`- 评审意见要逐条回应 <!-- lesson:${id} -->\n`);
      expect((readLessonsFile(root) as LessonsFile).candidates.map((x) => x.status)).toEqual(["rejected", "rejected"]);
      expect(actionLog(root)[1]).toMatchObject({ action: "lesson-delete", target: other.id, ok: true });
    } finally {
      await c?.close();
    }
  });

  it("参数与状态：id 不是 12 位 hex 回 400；not-found 404、conflict 409、空文本 400，全部记 ok:false（验收标准 2）", async () => {
    const root = tempDir();
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const key = "verify:重复失败";
      seed(root, cand(key, "提交前先跑通测试"));
      const id = lessonId(key);
      c = await started({ root });
      // id 不是 12 位 hex（短了、长了、带路径段）都 400。 / A non-12-hex id (too short, too long, a path segment) is 400.
      expect((await postLesson(c, "adopt", "abc")).status).toBe(400);
      expect((await postLesson(c, "adopt", `${id}a`)).status).toBe(400);
      expect((await postLesson(c, "adopt", "..%2Fetc")).status).toBe(400);
      expect((await postLesson(c, "adopt", "000000000000")).status).toBe(404);
      // 采纳两次：第二次 conflict。 / Adopting twice: the second is a conflict.
      expect((await postLesson(c, "adopt", id)).status).toBe(200);
      expect((await postLesson(c, "adopt", id)).status).toBe(409);
      // 空文本（text= 只有空白）400，候选保持 pending。 / An empty text (text= with only spaces) is 400; the candidate stays pending.
      const root2 = tempDir();
      seed(root2, cand(key, "草稿"));
      const id2 = lessonId(key);
      // root2 的服务另起（候选文件是 root2 的）。 / root2's server starts separately (the candidates file is root2's).
      const c2 = await started({ root: root2 });
      try {
        expect((await postLesson(c2, "adopt", id2, new URLSearchParams({ text: "   " }).toString())).status).toBe(400);
        expect((readLessonsFile(root2) as LessonsFile).candidates[0]!.status).toBe("pending");
        // 候选文件坏 JSON 回 409、一个字节不动。 / A corrupt candidates file is 409, not one byte touched.
        const before = readFileSync(candPath(root2), "utf8");
        writeFileSync(candPath(root2), "{ not json");
        expect((await postLesson(c2, "adopt", id2)).status).toBe(409);
        expect(readFileSync(candPath(root2), "utf8")).toBe("{ not json");
        expect(existsSync(mdPath(root2))).toBe(false);
      } finally {
        await c2.close();
      }
      const log = actionLog(root);
      expect(log.filter((e) => e.ok === false && e.target === "" && e.message.includes("参数格式不对"))).toHaveLength(3);
      expect(log.find((e) => e.action === "lesson-adopt" && e.ok === false && e.target === "000000000000")).toBeTruthy();
    } finally {
      await c?.close();
    }
  });

  it("数据层抛错（候选文件 / lessons.md 读成目录 EISDIR）回 500，审计日志恰好多一行 ok:false（验收标准 2）", async () => {
    const root = tempDir();
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const id = lessonId("verify:重复失败");
      // 候选文件建成目录：读它抛 EISDIR。 / The candidates file is a directory: reading it throws EISDIR.
      mkdirSync(candPath(root), { recursive: true });
      c = await started({ root });
      const r = await postLesson(c, "adopt", id);
      expect(r.status).toBe(500);
      const out = JSON.parse(r.body) as { ok: boolean; message: string };
      expect(out.ok).toBe(false);
      expect(out.message).toContain("lessons.md");
      let log = actionLog(root);
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ action: "lesson-adopt", target: id, ok: false });
      // lessons.md 建成目录、候选文件正常：删除照样 500 记一行。 / lessons.md is a directory with a sane
      // candidates file: a delete is likewise a 500 with one log line.
      rmSync(candPath(root), { recursive: true });
      seed(root, cand("verify:重复失败", "提交前先跑通测试"));
      mkdirSync(mdPath(root), { recursive: true });
      expect((await postLesson(c, "delete", id)).status).toBe(500);
      log = actionLog(root);
      expect(log).toHaveLength(2);
      expect(log[1]).toMatchObject({ action: "lesson-delete", target: id, ok: false });
    } finally {
      await c?.close();
    }
  });

  it("表单上限照旧：超 8 KB 的修改后采纳回 413，lessons.md 不建（验收标准 2）", async () => {
    const root = tempDir();
    let c: Awaited<ReturnType<typeof started>> | undefined;
    try {
      const key = "verify:重复失败";
      seed(root, cand(key, "草稿"));
      c = await started({ root });
      const cookie = await cookieFor(c);
      const big = new URLSearchParams({ text: "x".repeat(9000) }).toString();
      const r = await postForm(c, cookie, `/api/lessons/adopt/${lessonId(key)}`, await nonceOf(c, cookie), big);
      expect(r.status).toBe(413);
      expect(existsSync(mdPath(root))).toBe(false);
      expect((readLessonsFile(root) as LessonsFile).candidates[0]!.status).toBe("pending");
    } finally {
      await c?.close();
    }
  });
});
