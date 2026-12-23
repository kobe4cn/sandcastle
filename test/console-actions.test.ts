// 控制台写操作（控制台 4，#685）：真实服务上验三道门——无 nonce、nonce 用两次、nonce 过期（注入 now）、
// Origin 不对或缺失、无 cookie、URL 带 token 的 POST 都回 403 且 .sandcastle/logs/requests 不存在；在跑的交付
// POST cancel 写出 cancel-<id> 且带 source: "console"；GET 写路由不写文件；limits clear 真的清掉 limits.json
// 的条目（已过期的条目不算错误）；console-actions.jsonl 每次操作（含被拒的）各一行；拒绝文案有英文。
// The console's write actions (console 4, #685): on a real server, the three gates — no nonce, a nonce used twice,
// an expired nonce (injected now), a wrong or missing Origin, no cookie, and a POST with the token in the URL all
// answer 403 with .sandcastle/logs/requests never created; POSTing cancel of a running delivery writes cancel-<id>
// with source: "console"; a GET on a write route writes nothing; a limits clear really drops the entry from
// limits.json (an expired entry is no error); console-actions.jsonl carries one line per action (rejected included);
// and the rejection copy exists in English.
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ACTION_LOG_FILE } from "../src/console/actions.ts";
import { startConsole } from "../src/console/server.ts";
import { saveDeliveryState } from "../src/delivery-state.ts";
import { writeLease } from "../src/lease.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { readLimits } from "../src/models.ts";
import { CANCEL_REQUESTS_DIR } from "../src/ops.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";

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

/** 起一个随机端口的服务（now 可注入验 nonce 过期），自动登记收尾。 / Starts a server on a random port (now injectable for the nonce-expiry case), registered for teardown. */
const started = async (o: { root: string; now?: () => number }) => {
  const c = await startConsole({ ...o, port: 0 });
  servers.push(c);
  return c;
};

/** node:http 的请求（Host / Origin / cookie / nonce 头都可自定义；fetch 会拦其中几个）。 / A request through node:http (the Host / Origin / cookie / nonce headers are all settable; fetch refuses some of them). */
const rawApi = (port: number, path: string, o: { method?: string; host?: string; cookie?: string; origin?: string; nonce?: string } = {}): Promise<{ status: number | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}` };
    if (o.cookie !== undefined) headers.cookie = o.cookie;
    if (o.origin !== undefined) headers.origin = o.origin;
    if (o.nonce !== undefined) headers["x-sandpipe-nonce"] = o.nonce;
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end();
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

  it("POST limits/clear 清掉一个档案、再清全部；已过期的条目清除不算错误（验收标准 1）", async () => {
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
    // 已过期条目：readLimits 丢掉它，清除回 ok:true 加可能已过期的提示（面板上点过期行不报错）。 / An expired
    // entry: readLimits drops it, the clear answers ok:true with the possibly-expired note (clicking an expired row
    // on the page is no error).
    writeLimitsFile(root, { glm: { until: Date.now() - 1_000, at: Date.now() } });
    const expired = await post(c, cookie, "/api/limits/clear/glm", await nonceOf(c, cookie));
    expect(expired.status).toBe(200);
    expect((JSON.parse(expired.body) as { ok: boolean; message: string }).ok).toBe(true);
    expect((JSON.parse(expired.body) as { message: string }).message).toContain("可能已过期");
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
