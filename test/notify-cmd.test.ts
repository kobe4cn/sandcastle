// sendTestToTargets：逐目标发 test 通知（#1044）——注入 fetcher，不连网。
// sendTestToTargets: sends one test notification per target (#1044) — an injected fetcher, never the network.
import { describe, expect, it } from "vitest";
import { sendTestToTargets } from "../src/notify-cmd.ts";
import type { ResolvedNotifyTarget } from "../src/notify-targets.ts";

const WEBHOOK = "https://hooks.example.invalid/hook";
const FEISHU = "https://open.feishu.example.invalid/hook";
const SECRET = "feishu-secret-xyz";

/** 记录每次请求的假 fetch，每次都返回同一个 res / 抛同一个 err（不连网）。 */
const fakeFetch = (res: Response | Error) => {
  const calls: { url: unknown; init: RequestInit | undefined }[] = [];
  return {
    calls,
    fetch: (async (url: unknown, init?: RequestInit) => {
      calls.push({ url, init });
      if (res instanceof Error) throw res;
      return res;
    }) as typeof fetch,
  };
};

const target = (over: Partial<ResolvedNotifyTarget>): ResolvedNotifyTarget => ({
  format: "generic",
  env: "HOOK_A",
  minLevel: "info",
  ...over,
});

describe("sendTestToTargets", () => {
  it("两个目标一个 2xx 一个 500：逐目标出结果，每个目标恰好收到一次 POST", async () => {
    const calls: { url: unknown; init: RequestInit | undefined }[] = [];
    const f = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(url === FEISHU ? "nope" : "ok", { status: url === FEISHU ? 500 : 200 });
    }) as typeof fetch;
    const results = await sendTestToTargets({
      targets: [target({}), target({ env: "HOOK_B", format: "feishu", secretEnv: "FEISHU_SECRET", minLevel: "remind" })],
      vars: { HOOK_A: WEBHOOK, HOOK_B: FEISHU, FEISHU_SECRET: SECRET },
      language: "zh",
      fetcher: f,
      reason: "测试",
    });
    expect(results.map((r) => [r.ok, r.detail])).toEqual([
      [true, expect.stringContaining("200")],
      [false, expect.stringContaining("500")],
    ]);
    expect(calls.map((c) => c.url)).toEqual([WEBHOOK, FEISHU]);
    for (const c of calls) expect(c.init?.method).toBe("POST");
    // 飞书目标带签名密钥：payload 里带 sign。 / The Feishu target has a signing secret: the payload carries sign.
    const body = JSON.parse(String(calls[1]?.init?.body)) as { sign?: string };
    expect(typeof body.sign).toBe("string");
  });

  it("minLevel 是 action 的目标也收到 test（sendTestToTargets 直接调 createNotifier，不做级别过滤）", async () => {
    const { calls, fetch } = fakeFetch(new Response(null, { status: 200 }));
    const results = await sendTestToTargets({
      targets: [target({ minLevel: "action" })],
      vars: { HOOK_A: WEBHOOK },
      language: "zh",
      fetcher: fetch,
      reason: "测试",
    });
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("fetch 抛错且错误消息里带 URL 和密钥：detail 先抹成 ***", async () => {
    const { fetch } = fakeFetch(new TypeError(`boom ${WEBHOOK} ${SECRET}`));
    const results = await sendTestToTargets({
      targets: [target({ env: "HOOK_B", format: "feishu", secretEnv: "FEISHU_SECRET" })],
      vars: { HOOK_B: WEBHOOK, FEISHU_SECRET: SECRET },
      language: "zh",
      fetcher: fetch,
      reason: "测试",
    });
    expect(results[0]?.ok).toBe(false);
    const detail = results[0]?.detail ?? "";
    expect(detail).toContain("boom");
    expect(detail).toContain("***");
    expect(detail).not.toContain(WEBHOOK);
    expect(detail).not.toContain(SECRET);
  });

  it("URL 没配的目标：报未配置、ok=false、不发请求", async () => {
    const { calls, fetch } = fakeFetch(new Response(null, { status: 200 }));
    const results = await sendTestToTargets({
      targets: [target({ env: "HOOK_MISSING" })],
      vars: {},
      language: "zh",
      fetcher: fetch,
      reason: "测试",
    });
    expect(results[0]).toMatchObject({ ok: false, detail: "未配置，不发通知" });
    expect(calls).toEqual([]);
  });

  it("声明了 secretEnv 但没设值：报密钥变量没设值（只写变量名）、ok=false、不发请求", async () => {
    const { calls, fetch } = fakeFetch(new Response(null, { status: 200 }));
    const results = await sendTestToTargets({
      targets: [target({ env: "HOOK_B", format: "feishu", secretEnv: "FEISHU_SECRET" })],
      vars: { HOOK_B: WEBHOOK },
      language: "zh",
      fetcher: fetch,
      reason: "测试",
    });
    expect(results[0]).toMatchObject({ ok: false, detail: "密钥变量 FEISHU_SECRET 没设值" });
    expect(calls).toEqual([]);
  });

  it("language 是 en：detail 是英文", async () => {
    const { fetch } = fakeFetch(new Response(null, { status: 200 }));
    const [r] = await sendTestToTargets({
      targets: [target({})],
      vars: { HOOK_A: WEBHOOK },
      language: "en",
      fetcher: fetch,
      reason: "test",
    });
    expect(r?.ok).toBe(true);
    expect(r?.detail).toBe("test message delivered (HTTP 200)");
  });
});
