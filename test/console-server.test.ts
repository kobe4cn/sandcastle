// 控制台服务：只绑 127.0.0.1、无 token / 错 token 一律 401（含 /events）、?token= 换 HttpOnly cookie 后 302、
// cookie 放行、Host 头不对 403、/events 推得出第一条快照。
// The console server: binds 127.0.0.1 only, no token / a wrong token always 401 (incl. /events), ?token= swapped
// for a HttpOnly cookie with a 302, the cookie letting requests through, a wrong Host header 403, and /events
// delivering a first snapshot.
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startConsole } from "../src/console/server.ts";
import { setTermLanguage } from "../src/term.ts";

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
      expect((await fetch(`${base}${path}`, { headers: { cookie: "sandpipe_ui=wrong" }, redirect: "manual" })).status).toBe(401);
    }
  });

  it("带正确 token 回 302，Set-Cookie 含 HttpOnly 和 SameSite=Strict，跳回去掉 token 的地址（#682 验收标准 2）", async () => {
    const c = await started();
    const token = new URL(c.url).searchParams.get("token")!;
    const r = await fetch(`http://127.0.0.1:${c.port}/?a=1&token=${token}`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/?a=1");
    const cookie = r.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`sandpipe_ui=${token}`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    // 错 token 不换 cookie。 / A wrong token never mints a cookie.
    const bad = await fetch(`http://127.0.0.1:${c.port}/?token=wrong`, { redirect: "manual" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("set-cookie")).toBeNull();
  });

  it("凭 cookie 访问 / 回 200 HTML；localhost 的 Host 也认（#682 验收标准 2）", async () => {
    const c = await started();
    const token = new URL(c.url).searchParams.get("token")!;
    const ok = await fetch(`http://localhost:${c.port}/?token=${token}`, { redirect: "manual" });
    expect(ok.status).toBe(302);
    const cookie = (ok.headers.get("set-cookie") ?? "").split(";")[0];
    const page = await fetch(`http://localhost:${c.port}/`, { headers: { cookie }, redirect: "manual" });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain('new EventSource("/events")');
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
    const bad = await rawGet(c.port, "//[", `127.0.0.1:${c.port}`, "sandpipe_ui=nope");
    expect(bad.status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${c.port}/`, { redirect: "manual" })).status).toBe(401);
  });

  it("凭 cookie 连 /events 能读到第一条 data:，里面是脱敏后的快照 JSON（#682 验收标准 3）", async () => {
    const c = await started();
    const token = new URL(c.url).searchParams.get("token")!;
    const auth = await fetch(`http://127.0.0.1:${c.port}/?token=${token}`, { redirect: "manual" });
    const cookie = (auth.headers.get("set-cookie") ?? "").split(";")[0];
    const res = await fetch(`http://127.0.0.1:${c.port}/events`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const chunk = await firstChunk(res);
    expect(chunk).toMatch(/^data: /);
    const snap = JSON.parse(chunk.slice("data: ".length)) as { controller: string; at: string };
    expect(snap.controller).toBe("offline");
    expect(snap.at).toBeTruthy();
  });

  it("--port 非法时打用法、退出码 1，不起服务", async () => {
    setTermLanguage("en", {});
    const { ui } = await import("../src/console/server.ts");
    for (const args of [["ui", "--port"], ["ui", "--port", "0"], ["ui", "--port", "70000"], ["ui", "--port", "abc"]]) {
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
});
