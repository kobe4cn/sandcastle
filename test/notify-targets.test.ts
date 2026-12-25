// 多目标推送：飞书签名（已知答案）与 payload、Slack payload、minLevel 过滤、多目标发送器（单目标失败不影响其他目标、
// 警告不带 URL 和密钥）、notifyEnvKeys 与凭据清空列表。
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMultiNotifier, feishuPayload, feishuSign, notifyEnvKeys, passesMinLevel, slackPayload } from "../src/notify-targets.ts";

const startCwd = process.cwd();
afterEach(() => {
  process.chdir(startCwd);
  vi.resetModules();
});

describe("feishuSign", () => {
  // 已知答案：期望值先用 node:crypto 独立算出再写死，锁住「key 为 `${timestamp}\n${secret}`、消息为空串、base64」。
  // Known answers: the expected values were computed independently with node:crypto and written down literally, locking
  // "key = `${timestamp}\n${secret}`, empty message, base64".
  it("已知答案：key 为 timestamp\\nsecret、消息为空串、结果 base64", () => {
    expect(feishuSign(1700000000, "testsecret")).toBe("AOc8oJ7//5OlQlfWC3nRL0R+IkuzcD1FKcAyibRK9Q8=");
    expect(feishuSign(1699999999, "abc")).toBe("Ek3p0ZVpPdPIiVfrecJme34u5MnXjrL3tTRNDVd8CL0=");
  });

  it("换时间戳或密钥签名就变（key 拼法锁死：secret\\ntimestamp 不是已知答案）", () => {
    const base = feishuSign(1700000000, "testsecret");
    expect(feishuSign(1700000001, "testsecret")).not.toBe(base);
    expect(feishuSign(1700000000, "other")).not.toBe(base);
  });
});

describe("payload", () => {
  it("slackPayload 就是 { text }，不带别的键", () => {
    expect(slackPayload("hi")).toEqual({ text: "hi" });
  });

  it("feishuPayload 带签名时是 { timestamp, sign, msg_type, content }，时间戳是字符串（秒）", () => {
    const p = feishuPayload("hi", 1700000000, "sig");
    expect(p).toEqual({ timestamp: "1700000000", sign: "sig", msg_type: "text", content: { text: "hi" } });
  });

  it("feishuPayload 没有签名时不带 timestamp 和 sign 两个键", () => {
    const p = feishuPayload("hi");
    expect(p).toEqual({ msg_type: "text", content: { text: "hi" } });
    expect("timestamp" in p).toBe(false);
    expect("sign" in p).toBe(false);
  });
});

describe("passesMinLevel", () => {
  it("action 目标只收 action 级；remind 收 action 和 remind；info 全收", () => {
    expect(passesMinLevel("stuck", "action")).toBe(true);
    expect(passesMinLevel("limited", "action")).toBe(false);
    expect(passesMinLevel("digest", "action")).toBe(false);
    expect(passesMinLevel("stuck", "remind")).toBe(true);
    expect(passesMinLevel("limited", "remind")).toBe(true);
    expect(passesMinLevel("digest", "remind")).toBe(false);
    expect(passesMinLevel("exited", "info")).toBe(true);
    expect(passesMinLevel("digest", "info")).toBe(true);
  });

  it("test 事件不受 minLevel 限制，三级都放行", () => {
    expect(passesMinLevel("test", "action")).toBe(true);
    expect(passesMinLevel("test", "remind")).toBe(true);
    expect(passesMinLevel("test", "info")).toBe(true);
  });
});

describe("notifyEnvKeys", () => {
  it("notify.env 加全部目标的 env / secretEnv，按出现顺序去重", () => {
    expect(
      notifyEnvKeys({
        env: "MAIN",
        targets: [
          { format: "slack", env: "SLACK_URL" },
          { format: "feishu", env: "MAIN", secretEnv: "FEISHU_SIG" },
          { format: "generic", env: "THIRD", secretEnv: "FEISHU_SIG" },
        ],
      }),
    ).toEqual(["MAIN", "SLACK_URL", "FEISHU_SIG", "THIRD"]);
  });

  it("containerCredentialsCleared 里这些键都是空串；credentialUniverse 排除它们（照 models.test.ts 的写法）", async () => {
    const root = mkdtempSync(join(tmpdir(), "sc-targets-"));
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle", ".env"), "MAIN_URL=https://hooks.example/a\nFEISHU_SIG=sec\nGH_TOKEN=t\n");
    process.chdir(root);
    vi.resetModules();
    try {
      const m = await import("../src/models.ts");
      const keys = notifyEnvKeys({
        env: "MAIN_URL",
        targets: [
          { format: "slack", env: "MAIN_URL" },
          { format: "feishu", env: "FEISHU_URL", secretEnv: "FEISHU_SIG" },
        ],
      });
      const cleared = m.containerCredentialsCleared(false, keys);
      expect(cleared["MAIN_URL"]).toBe("");
      expect(cleared["FEISHU_URL"]).toBe("");
      expect(cleared["FEISHU_SIG"]).toBe("");
      const universe = m.credentialUniverse("GH_TOKEN", keys);
      expect(universe).toContain("GH_TOKEN");
      expect(universe).not.toContain("MAIN_URL");
      expect(universe).not.toContain("FEISHU_URL");
      expect(universe).not.toContain("FEISHU_SIG");
    } finally {
      process.chdir(startCwd);
    }
  });
});

describe("createMultiNotifier", () => {
  const capture = () => {
    const calls: { url: string; body: string }[] = [];
    const fetcher = (async (url: string | URL | RequestInfo, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    return { calls, fetcher };
  };
  const byUrl = (calls: { url: string; body: string }[], suffix: string) => JSON.parse(calls.find((c) => c.url.endsWith(suffix))!.body);

  it("每个目标按 format 收到自己的 payload，text 都是同一份四行", async () => {
    const { calls, fetcher } = capture();
    const notify = createMultiNotifier(
      [
        { target: { format: "slack", env: "SLACK_URL", minLevel: "info" }, url: "https://hooks.example/slack" },
        { target: { format: "feishu", env: "FEISHU_URL", secretEnv: "FEISHU_SIG", minLevel: "info" }, url: "https://hooks.example/feishu", secret: "k" },
      ],
      { language: "zh", fetcher, now: () => 1700000000000, sleep: async () => {} },
    );
    await notify({ event: "stuck", issue: "7", reason: "r" });
    expect(calls).toHaveLength(2);
    const slack = byUrl(calls, "slack");
    const feishu = byUrl(calls, "feishu");
    expect(slack).toEqual({ text: expect.any(String) });
    expect(slack.text.split("\n")).toHaveLength(4);
    expect(feishu.msg_type).toBe("text");
    expect(feishu.timestamp).toBe("1700000000");
    expect(feishu.sign).toBe(feishuSign(1700000000, "k"));
    expect(feishu.content.text).toBe(slack.text);
  });

  it("飞书目标没配签名密钥时 body 不带 timestamp 和 sign，只有 msg_type 与四行正文", async () => {
    const { calls, fetcher } = capture();
    const notify = createMultiNotifier(
      [
        { target: { format: "slack", env: "SLACK_URL", minLevel: "info" }, url: "https://hooks.example/slack" },
        { target: { format: "feishu", env: "FEISHU_URL", minLevel: "info" }, url: "https://hooks.example/feishu" },
      ],
      { language: "zh", fetcher, now: () => 1700000000000, sleep: async () => {} },
    );
    await notify({ event: "stuck", issue: "7", reason: "r" });
    const slack = byUrl(calls, "slack");
    const feishu = byUrl(calls, "feishu");
    expect(feishu).not.toHaveProperty("timestamp");
    expect(feishu).not.toHaveProperty("sign");
    expect(feishu.msg_type).toBe("text");
    expect(feishu.content.text.split("\n")).toHaveLength(4);
    expect(feishu.content.text).toBe(slack.text);
  });

  it("按 minLevel 过滤：remind 缺省目标收不到 info 事件，info 目标全收；test 事件三级都发", async () => {
    const { calls, fetcher } = capture();
    const notify = createMultiNotifier(
      [
        { target: { format: "slack", env: "SLACK_URL" }, url: "https://hooks.example/slack" },
        { target: { format: "generic", env: "ALL_URL", minLevel: "info" }, url: "https://hooks.example/all" },
      ],
      { language: "zh", fetcher, sleep: async () => {} },
    );
    await notify({ event: "digest", reason: "r" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://hooks.example/all");
    calls.length = 0;
    await notify({ event: "test", reason: "r" });
    expect(calls).toHaveLength(2);
    calls.length = 0;
    await notify({ event: "limited", reason: "r" });
    expect(calls).toHaveLength(2);
  });

  it("一个目标 fetch 抛错、另一个目标照常收到，整体不 reject；警告里没有 URL 和密钥", async () => {
    const warns: string[] = [];
    const calls: { url: string; body: string }[] = [];
    const fetcher = (async (url: string | URL | RequestInfo, init?: RequestInit) => {
      if (String(url).endsWith("bad")) throw new Error("dial https://hooks.example/bad with sk-topsecret failed");
      calls.push({ url: String(url), body: String(init?.body) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const notify = createMultiNotifier(
      [
        { target: { format: "feishu", env: "BAD_URL", secretEnv: "BAD_SIG", minLevel: "info" }, url: "https://hooks.example/bad", secret: "sk-topsecret" },
        { target: { format: "slack", env: "GOOD_URL", minLevel: "info" }, url: "https://hooks.example/good" },
      ],
      { language: "zh", fetcher, warn: (l) => warns.push(l), sleep: async () => {} },
    );
    await expect(notify({ event: "stuck", issue: "1", reason: "r" })).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://hooks.example/good");
    expect(warns.length).toBeGreaterThan(0);
    for (const line of warns) {
      expect(line).not.toContain("hooks.example");
      expect(line).not.toContain("sk-topsecret");
      expect(line).toContain("dial");
    }
  });

  it("一个目标返回 500（重试也 500）、另一个目标照常收到，整体不 reject", async () => {
    const warns: string[] = [];
    const calls: { url: string; body: string }[] = [];
    const fetcher = (async (url: string | URL | RequestInfo, init?: RequestInit) => {
      if (String(url).endsWith("bad")) return new Response("nope", { status: 500 });
      calls.push({ url: String(url), body: String(init?.body) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const notify = createMultiNotifier(
      [
        { target: { format: "generic", env: "BAD_URL", minLevel: "info" }, url: "https://hooks.example/bad" },
        { target: { format: "slack", env: "GOOD_URL", minLevel: "info" }, url: "https://hooks.example/good" },
      ],
      { language: "zh", fetcher, warn: (l) => warns.push(l), sleep: async () => {} },
    );
    await expect(notify({ event: "stuck", issue: "1", reason: "r" })).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://hooks.example/good");
    expect(warns).toHaveLength(1);
    expect(warns[0]).not.toContain("hooks.example");
  });
});
