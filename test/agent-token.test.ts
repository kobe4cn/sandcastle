// src/agent-token.ts 的纯逻辑：RS256 JWT 的签名与 payload、安装 token 请求体（repositories 只带仓库名）、缓存与续签、非 2xx 的报错。
// 不发真实网络请求：fetch 注入假的记录调用，now 注入可控的时钟；密钥用 generateKeyPairSync 现生成，用 crypto.verify 验签。
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createAgentTokenSource } from "../src/agent-token.ts";

// 2048 位 RSA 现生成一对：私钥导出成 PEM 字符串进 createAgentTokenSource，公钥导出成 PEM 用来验 JWT 的签名。
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

/** 记下每次调用的假 fetch（照 notify.test.ts 用真 Response）；bodies 按调用次序返回，用完再调返回最后一个。 */
function recorder(bodies: { status?: number; body?: unknown }[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchLike = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const r = bodies[Math.min(calls.length - 1, bodies.length - 1)] ?? {};
    const status = r.status ?? 200;
    return new Response(JSON.stringify(r.body ?? {}), { status });
  }) as typeof fetch;
  return { calls, fetchLike };
}

/** 可控时钟：now 从 T0 开始，advance 推进毫秒。 */
const T0 = Date.parse("2026-11-28T11:00:00Z");
function clock() {
  let ms = T0;
  return { now: () => ms, advance: (d: number) => { ms += d; } };
}

const APP = { appId: 5970931, installationId: 186949070, privateKey: privatePem, repo: "kobe4cn/sandcastle" };

describe("createAgentTokenSource", () => {
  it("签 RS256 JWT 换安装 token：签名可用公钥验过，payload 的 iss / iat / exp 按议题的口径，请求体只带仓库名不带 owner", async () => {
    const { calls, fetchLike } = recorder([{ body: { token: "ghs_install_1", expires_at: "2026-11-28T12:00:00Z" } }]);
    const src = createAgentTokenSource({ ...APP, fetch: fetchLike, now: () => T0 });
    await expect(src.get()).resolves.toBe("ghs_install_1");

    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("https://api.github.com/app/installations/186949070/access_tokens");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ repositories: ["sandcastle"] });

    // Authorization 里的 JWT：三段 base64url，签名用公钥验，payload 查 iss / iat / exp
    const jwt = (calls[0]!.init.headers as Record<string, string>).Authorization.replace(/^Bearer /, "");
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicPem, Buffer.from(s!, "base64url"))).toBe(true);
    const sec = Math.floor(T0 / 1000);
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ iss: 5970931, iat: sec - 60, exp: sec + 9 * 60 });
  });

  it("token 缓存：离过期超过 10 分钟直接用缓存的，不再请求", async () => {
    const { calls, fetchLike } = recorder([{ body: { token: "ghs_a", expires_at: "2026-11-28T12:00:00Z" } }]);
    const c = clock();
    const src = createAgentTokenSource({ ...APP, fetch: fetchLike, now: c.now });
    await expect(src.get()).resolves.toBe("ghs_a");
    c.advance(30 * 60_000); // 11:30，离 12:00 过期还有 30 分钟：不重签
    await expect(src.get()).resolves.toBe("ghs_a");
    expect(calls.length).toBe(1);
  });

  it("离过期不到 10 分钟：重新签，拿到新 token", async () => {
    const { calls, fetchLike } = recorder([
      { body: { token: "ghs_old", expires_at: "2026-11-28T12:00:00Z" } },
      { body: { token: "ghs_new", expires_at: "2026-11-28T13:00:00Z" } },
    ]);
    const c = clock();
    const src = createAgentTokenSource({ ...APP, fetch: fetchLike, now: c.now });
    await expect(src.get()).resolves.toBe("ghs_old");
    c.advance(51 * 60_000); // 11:51，离 12:00 不到 10 分钟：重签
    await expect(src.get()).resolves.toBe("ghs_new");
    expect(calls.length).toBe(2);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ repositories: ["sandcastle"] });
  });

  it("非 2xx：报错带状态码和返回体的 message，不带 JWT", async () => {
    const { calls, fetchLike } = recorder([{ status: 401, body: { message: "Bad credentials" } }]);
    const src = createAgentTokenSource({ ...APP, fetch: fetchLike, now: () => T0 });
    await expect(src.get()).rejects.toThrow("401");
    await expect(src.get()).rejects.toThrow("Bad credentials");
    // 报错里不能出现 JWT（凭据不进日志）：三段都不在
    const jwt = (calls[0]!.init.headers as Record<string, string>).Authorization.replace(/^Bearer /, "");
    const err = await src.get().catch((e: unknown) => String((e as Error).message));
    for (const part of jwt.split(".")) expect(err).not.toContain(part);
  });

  it("2xx 但缺 token / expires_at：按取不到处理，抛错", async () => {
    const noToken = recorder([{ body: { expires_at: "2026-11-28T12:00:00Z" } }]);
    const src = createAgentTokenSource({ ...APP, fetch: noToken.fetchLike, now: () => T0 });
    await expect(src.get()).rejects.toThrow("token");
    const noExpiry = recorder([{ body: { token: "ghs_x" } }]);
    const src2 = createAgentTokenSource({ ...APP, fetch: noExpiry.fetchLike, now: () => T0 });
    await expect(src2.get()).rejects.toThrow("expires_at");
  });

  it("并发的 get 共用一次签名：不重复请求", async () => {
    const { calls, fetchLike } = recorder([{ body: { token: "ghs_once", expires_at: "2026-11-28T12:00:00Z" } }]);
    const src = createAgentTokenSource({ ...APP, fetch: fetchLike, now: () => T0 });
    await expect(Promise.all([src.get(), src.get(), src.get()])).resolves.toEqual(["ghs_once", "ghs_once", "ghs_once"]);
    expect(calls.length).toBe(1);
  });
});
