// 运行环境页「沙箱与服务」（#1121，#1114 第一片）：纯函数测 backendOf 各分支（绝不调 project.sandbox({})）、
// 桩 podman 测两组解析（沙箱按 inspect 输出、服务按 ps --format json）、「本仓库」判定（名字前缀 + 挂载来源、
// sandpipe.repo label）、别的仓库 / preview / egress 容器被排除、podman 失败整块 unknown 带原因（不是空列表）、
// 文本过 sanitize → redact → clip（ADR 0020）、异步 5 秒超时；路由照 trends 的写法测 200 / 405 / 401 与
// 10 秒缓存（10 秒内第二次请求不再调 podman）。
// The infra page's "sandboxes and services" (#1121, the first slice of #1114): pure functions test every
// backendOf branch (never calling project.sandbox({})), a stub podman drives both groups' parsing (sandboxes off
// the inspect output, services off ps --format json), the "this repo" judgment (name prefix + mount sources, the
// sandpipe.repo label), other repos' / preview / egress containers being excluded, a podman failure answering the
// whole block as unknown with a reason (never an empty list), text through sanitize → redact → clip (ADR 0020),
// the async 5-second timeout; the route tests 200 / 405 / 401 and the 10-second cache the way trends does (a
// second request within 10 seconds calls podman no more).
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchApiRoute } from "../src/console/actions.ts";
import { backendOf, collectInfraEnv, parseSandboxRows, parseServiceRows, type InfraBackend } from "../src/console/infra-env.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { startConsole } from "../src/console/server.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { repoHash6, type Podman } from "../src/sandbox/services.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
const servers: { close(): Promise<void> }[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-env-"));
  dirs.push(d);
  return d;
};
beforeEach(() => {
  setTermLanguage("zh", {});
});
afterEach(async () => {
  setTermLanguage("zh", {});
  resetSecretsForTest();
  vi.useRealTimers();
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 起一个随机端口的服务（infra 注入假 podman、now 注入时钟），自动登记收尾。 / Starts a server on a random port (infra injects the fake podman, now injects the clock), registered for teardown. */
const started = async (o: { root: string; now?: () => number; infra?: { backend: InfraBackend; podman?: Podman } }) => {
  const c = await startConsole({ ...o, port: 0 });
  servers.push(c);
  return c;
};

/** node:http 的请求（fetch 拦其中几个头）。 / A request through node:http (fetch refuses some of these headers). */
const rawApi = (port: number, path: string, o: { method?: string; cookie?: string; origin?: string; nonce?: string; body?: string } = {}): Promise<{ status: number | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}` };
    if (o.cookie !== undefined) headers.cookie = o.cookie;
    if (o.origin !== undefined) headers.origin = o.origin;
    if (o.nonce !== undefined) headers["x-sandpipe-nonce"] = o.nonce;
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers }, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => (data += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end(o.body);
  });

/** 带 token 访问一次，拿 Set-Cookie 的名值对。 / One visit with the token, taking the Set-Cookie pair. */
const cookieFor = async (c: { port: number; url: string }): Promise<string> => {
  const token = new URL(c.url).searchParams.get("token")!;
  const auth = await fetch(`http://127.0.0.1:${c.port}/?token=${token}`, { redirect: "manual" });
  return (auth.headers.get("set-cookie") ?? "").split(";")[0];
};

/** 已登录客户端的一次性 nonce。 / A logged-in client's one-time nonce. */
const nonceOf = async (c: { port: number }, cookie: string): Promise<string> => {
  const r = await rawApi(c.port, "/api/nonce", { cookie });
  expect(r.status).toBe(200);
  return (JSON.parse(r.body) as { nonce: string }).nonce;
};

/** 桩 podman：按参数分派（ps -aq 沙箱、inspect、ps label 服务），并记录每次调用。 / A stub podman dispatching on the arguments (ps -aq sandboxes, inspect, the ps label branch for services), recording every call. */
const stubPodman = (o: { ids?: string; inspect?: string; services?: string; fail?: "ps" | "inspect" | "services" }): { podman: Podman; calls: string[][] } => {
  const calls: string[][] = [];
  const podman: Podman = async (args) => {
    calls.push(args);
    if (o.fail === "ps" && args[0] === "ps" && args.includes("name=^sandcastle-")) throw new Error("podman ps 失败：连接不上");
    if (o.fail === "inspect" && args[0] === "inspect") throw new Error("podman inspect 失败：断了");
    if (o.fail === "services" && args[0] === "ps" && !args.includes("name=^sandcastle-")) throw new Error("podman ps 失败：断了");
    if (args[0] === "ps" && args.includes("name=^sandcastle-")) return o.ids ?? "";
    if (args[0] === "inspect") return o.inspect ?? "";
    if (args[0] === "ps") return o.services ?? "null";
    throw new Error(`unexpected podman ${args.join(" ")}`);
  };
  return { podman, calls };
};

describe("backendOf", () => {
  it("不是 customSandbox → podman；ecs 标记优先于 reapOrphans（ECS 工厂两者都带）；只带 reapOrphans 的工厂 → daytona；其余工厂 → custom；读不到 → unknown", () => {
    expect(backendOf({ customSandbox: false, sandbox: () => ({} as never) })).toBe("podman");
    expect(backendOf({})).toBe("podman");
    expect(backendOf(null)).toBe("unknown");
    expect(backendOf(undefined)).toBe("unknown");
    // ecs 标记（ecsInfoOf 的鸭子判断）：工厂函数带 .ecs 对象，即便也带 reapOrphans 也算 ecs。
    // The ecs marker (ecsInfoOf's duck check): a factory function carrying a .ecs object counts as ecs even
    // when it also carries reapOrphans.
    const ecsFactory = Object.assign(() => ({} as never), { ecs: { region: "us-east-1" }, reapOrphans: async () => 0 });
    expect(backendOf({ customSandbox: true, sandbox: ecsFactory })).toBe("ecs");
    // daytona：工厂带 reapOrphans 函数、没有 ecs 标记。 / daytona: a factory with a reapOrphans function, no ecs marker.
    const daytonaFactory = Object.assign(() => ({} as never), { reapOrphans: async () => 0 });
    expect(backendOf({ customSandbox: true, sandbox: daytonaFactory })).toBe("daytona");
    // 其余函数工厂 → custom。 / Any other function factory → custom.
    expect(backendOf({ customSandbox: true, sandbox: () => ({} as never) })).toBe("custom");
    // sandbox 不是函数 / 缺失 → unknown。 / A non-function or missing sandbox → unknown.
    expect(backendOf({ customSandbox: true, sandbox: "nope" })).toBe("unknown");
    expect(backendOf({ customSandbox: true, sandbox: undefined })).toBe("unknown");
    // ecs 标记也认对象工厂（ecsInfoOf 的载体判断）。 / The ecs marker also takes an object factory (ecsInfoOf's carrier check).
    expect(backendOf({ customSandbox: true, sandbox: { ecs: {} } })).toBe("ecs");
  });

  it("绝不调用 project.sandbox({})（判断只读工厂自带的属性，造沙箱是贵操作）", () => {
    const factory = vi.fn(() => ({} as never));
    backendOf({ customSandbox: true, sandbox: factory });
    expect(factory).not.toHaveBeenCalled();
  });
});

describe("解析沙箱容器（inspect 输出）", () => {
  const ROOT = "/repo";
  const ROOTS = [ROOT];

  it("名字前缀 sandcastle- 且挂载来源在本仓库下的列出：议题号从 worktrees/sandcastle-issue-<n> 反推，推不出的照样列出（页面显示非议题沙箱）；别的仓库与 preview / egress 不出现", () => {
    const out = [
      `/sandcastle-1121-3|running|2026-12-26T01:00:00.000Z|${ROOT}/.sandcastle/worktrees/sandcastle-issue-1121,${ROOT}/.git,`,
      `/sandcastle-7-implement-7-1|exited|2026-12-26 09:30:00 +0000 UTC|${ROOT}/.git,`,
      `/sandcastle-prep|running|2026-12-26T00:00:00.000Z|${ROOT},`,
      `/sandcastle-other-project|running|2026-12-26T00:00:00.000Z|/tmp/other-project/.git,`,
      `/sandpipe-preview-abc|running|2026-12-26T00:00:00.000Z|${ROOT},`,
      `/sandpipe-egress-abcdef1234|running|2026-12-26T00:00:00.000Z|${ROOT},`,
    ].join("\n");
    const rows = parseSandboxRows(out, ROOTS);
    // 本仓库的三行：1121 反推出议题号；main-check 只挂 .git、prep 挂仓库根本身——推不出议题号，照样列出。
    // Three rows of this repo: #1121's issue is derived from the worktree; the main-check one mounts only .git
    // and prep mounts the repo root itself — no issue derivable, still listed.
    expect(rows.map((r) => r.issue)).toEqual([1121, null, null]);
    expect(rows.map((r) => r.name)).toEqual(["sandcastle-1121-3", "sandcastle-7-implement-7-1", "sandcastle-prep"]);
    expect(rows.map((r) => r.status)).toEqual(["running", "exited", "running"]);
    // podman 的 UTC 格式 startedAt 归一成 ISO；prep 用 ISO 原样。 / podman's UTC-format startedAt normalizes to ISO; prep's ISO passes through.
    expect(rows[0]?.startedAt).toBe("2026-12-26T01:00:00.000Z");
    expect(rows[1]?.startedAt).toBe("2026-12-26T09:30:00.000Z");
    expect(rows[2]?.startedAt).toBe("2026-12-26T00:00:00.000Z");
    // 别的仓库的（挂载来源不在本仓库下）与 preview / egress 容器不出现。 / The other repo's (mount sources outside this repo) and the preview / egress containers never appear.
    expect(rows.some((r) => r.name.includes("other-project"))).toBe(false);
    expect(rows.some((r) => r.name.startsWith("sandpipe-preview-") || r.name.startsWith("sandpipe-egress-"))).toBe(false);
  });

  it("读不到 startedAt（空串、怪格式）→ null，页面显示 —；空输出 → 空数组（是真没有，不是查不到）", () => {
    const rows = parseSandboxRows(`/sandcastle-1|running||${ROOT}/.git,\nsandcastle-2|created|not-a-date|${ROOT},`, ROOTS);
    expect(rows[0]?.startedAt).toBeNull();
    expect(rows[1]?.startedAt).toBeNull();
    expect(parseSandboxRows("", ROOTS)).toEqual([]);
    expect(parseSandboxRows("\n", ROOTS)).toEqual([]);
  });
});

describe("解析共享服务容器（ps --format json）", () => {
  it("sandpipe.repo 对上本仓库的列出（名称、状态、健康），别的仓库 label、preview、egress 被排除；健康取 Health 字段（对象取 Status），没配健康检查 → null", () => {
    const h = repoHash6("/repo");
    const out = JSON.stringify([
      { Names: [`sandpipe-svc-${h}-postgres-1123`], State: "running", Status: "Up 2 hours (healthy)", Health: { Status: "healthy", FailingStreak: 0 }, Labels: { "sandpipe.repo": h, "sandpipe.service": "postgres" } },
      { Names: ["sandpipe-svc-ffffff-mysql-9"], State: "running", Labels: { "sandpipe.repo": "ffffff", "sandpipe.service": "mysql" } },
      { Names: ["sandpipe-preview-1121"], State: "running", Labels: { "sandpipe.repo": h, "sandpipe.preview": "1121" } },
      { Names: ["sandpipe-egress-abcdef1234"], State: "running", Labels: { "sandpipe.repo": h } },
      { Names: ["sandpipe-svc-x-redis-2"], State: "running", Health: "starting", Labels: { "sandpipe.repo": h } },
      { Names: ["sandpipe-svc-y-rabbit-3"], State: "running", Labels: { "sandpipe.repo": h } },
      { State: "running", Labels: { "sandpipe.repo": h } },
    ]);
    const rows = parseServiceRows(out, h);
    expect(rows).not.toBeNull();
    // 三行：postgres（对象健康）、redis（字符串健康 starting）、rabbit（没配健康检查 → null）；别的仓库、
    // preview、egress 与取不出名字的项都不要。 / Three rows: postgres (object health), redis (string health
    // starting), rabbit (no health check → null); the other repo, preview, egress and the unnamed item all drop.
    expect(rows!.map((r) => r.name)).toEqual([`sandpipe-svc-${h}-postgres-1123`, "sandpipe-svc-x-redis-2", "sandpipe-svc-y-rabbit-3"]);
    expect(rows!.map((r) => r.status)).toEqual(["running", "running", "running"]);
    expect(rows!.map((r) => r.health)).toEqual(["healthy", "starting", null]);
  });

  it("podman 对空结果打 null → 空数组；解析不了或不是数组 → null（调用方区分「没有」和「查不到」）", () => {
    expect(parseServiceRows("null", repoHash6("/repo"))).toEqual([]);
    expect(parseServiceRows("not json", repoHash6("/repo"))).toBeNull();
    expect(parseServiceRows('{"a":1}', repoHash6("/repo"))).toBeNull();
  });
});

describe("collectInfraEnv", () => {
  it("Podman 后端：两组并行列出（沙箱两行、服务一行 postgres），在跑交付个数照带；非 Podman 只回后端名与在跑数，绝不调 podman", async () => {
    const root = tempDir();
    const h = repoHash6(root);
    const { podman, calls } = stubPodman({
      ids: "a1\na2\n",
      inspect: [
        `/sandcastle-1121-3|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-1121")},${join(root, ".git")},`,
        `/sandcastle-main-check|exited|2026-12-26T00:00:00.000Z|${join(root, ".git")},`,
      ].join("\n"),
      services: JSON.stringify([{ Names: [`sandpipe-svc-${h}-postgres-1123`], State: "running", Labels: { "sandpipe.repo": h, "sandpipe.service": "postgres" } }]),
    });
    const running = [
      { issue: "1121", delivery: "1121-1", phase: "gate", startedAt: "2026-12-26T01:00:00.000Z", gateTail: [] },
      { issue: "7", delivery: "7-1", phase: "run", startedAt: null, gateTail: [] },
    ];
    const out = await collectInfraEnv({ root, backend: "podman", podman, running, redact: consoleRedactor(root) });
    expect(out).toEqual({
      backend: "podman",
      running: 2,
      sandboxes: [
        { issue: 1121, name: "sandcastle-1121-3", status: "running", startedAt: "2026-12-26T01:00:00.000Z" },
        { issue: null, name: "sandcastle-main-check", status: "exited", startedAt: "2026-12-26T00:00:00.000Z" },
      ],
      services: [{ name: `sandpipe-svc-${h}-postgres-1123`, status: "running", health: null }],
    });
    expect(calls.length).toBe(3);
    // 非 Podman：只回后端名与在跑数，一次 podman 都不调。 / Non-Podman: only the backend name and the running count, podman never called.
    const { podman: unused, calls: calls2 } = stubPodman({});
    const ecsOut = await collectInfraEnv({ root, backend: "ecs", podman: unused, running, redact: consoleRedactor(root) });
    expect(ecsOut).toEqual({ backend: "ecs", running: 2 });
    expect(calls2.length).toBe(0);
  });

  it("podman 失败（ps、inspect、服务查询）→ 整块 unknown 带原因，绝不是空列表；podman 没接上同理", async () => {
    const root = tempDir();
    for (const fail of ["ps", "inspect", "services"] as const) {
      // inspect 失败那档给非空 ids：ps 输出为空时本就跳过 inspect（真没有 ≠ 查不到）。
      // The inspect case hands in non-empty ids: an empty ps output skips inspect by design (genuinely none ≠ couldn't list).
      const { podman } = stubPodman({ fail, ids: "a1\n" });
      const out = await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root) });
      const reason = (out as { unknown?: { reason?: string } }).unknown?.reason;
      expect(reason, `fail=${fail}`).toBeTruthy();
      expect(reason).toContain("podman");
      expect(out).not.toHaveProperty("sandboxes");
      expect(out).not.toHaveProperty("services");
    }
    // podman 执行器没接上（后端判了 podman 但没传）也 fail-visible。 / A missing podman executor (backend judged podman but none passed) fails visibly too.
    const out2 = await collectInfraEnv({ root, backend: "podman", running: [], redact: consoleRedactor(root) });
    expect(out2).toHaveProperty("unknown");
  });

  it("podman 真没有容器（ps 输出为空、服务是 null）→ 两组空数组，不算 unknown", async () => {
    const root = tempDir();
    const { podman } = stubPodman({ ids: "", services: "null" });
    const out = await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root) });
    expect(out).toEqual({ backend: "podman", running: 0, sandboxes: [], services: [] });
  });

  it("文本按 sanitize → redact → clip（ADR 0020）：容器名与错误原因里的秘密变 ***、超长截短", async () => {
    const root = tempDir();
    const secret = "infra-env-hush-token";
    registerSecret(secret);
    const { podman } = stubPodman({
      ids: "a1\n",
      inspect: `/sandcastle-${secret}-x|running|2026-12-26T00:00:00.000Z|${join(root, ".git")},`,
      services: JSON.stringify([{ Names: [`svc-${secret}-postgres`], State: "running", Labels: { "sandpipe.repo": repoHash6(root) } }]),
    });
    const out = (await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root) })) as { sandboxes: { name: string }[]; services: { name: string }[] };
    expect(out.sandboxes[0]?.name).toContain("***");
    expect(out.sandboxes[0]?.name).not.toContain(secret);
    expect(out.services[0]?.name).toContain("***");
    // 错误原因同样脱敏、限长 300。 / The error reason redacts the same way, capped at 300.
    const bad: Podman = async () => {
      throw new Error(`podman ps 失败：${secret} 连接不上`);
    };
    const out2 = (await collectInfraEnv({ root, backend: "podman", podman: bad, running: [], redact: consoleRedactor(root) })) as { unknown: { reason: string } };
    expect(out2.unknown.reason).toContain("***");
    expect(out2.unknown.reason).not.toContain(secret);
    expect(out2.unknown.reason.length).toBeLessThanOrEqual(300);
  });

  it("podman 卡住不返回 → 5 秒超时按失败算（unknown 带超时原因）", async () => {
    vi.useFakeTimers();
    const root = tempDir();
    const hanging: Podman = () => new Promise<string>(() => undefined);
    const p = collectInfraEnv({ root, backend: "podman", podman: hanging, running: [], redact: consoleRedactor(root) });
    await vi.advanceTimersByTimeAsync(5_100);
    const out = (await p) as { unknown: { reason: string } };
    expect(out.unknown.reason).toContain("超时");
  });
});

describe("GET /api/infra 路由", () => {
  it("matchApiRoute 认 /api/infra → { kind: \"infra\" }，别的 /api/infra/* 不认", () => {
    expect(matchApiRoute("/api/infra")).toEqual({ kind: "infra" });
    expect(matchApiRoute("/api/infra/1")).toBeNull();
  });

  it("验收标准：Podman 下 200 按两组返回本仓库容器；10 秒内第二次请求不再调 podman，过了 10 秒才再调；POST 405、无 cookie 401", async () => {
    const root = tempDir();
    const h = repoHash6(root);
    const { podman, calls } = stubPodman({
      ids: "a1\n",
      inspect: `/sandcastle-1121-3|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-1121")},`,
      services: JSON.stringify([{ Names: [`sandpipe-svc-${h}-postgres-1123`], State: "running", Labels: { "sandpipe.repo": h } }]),
    });
    let clock = 1_700_000_000_000;
    const c = await started({ root, now: () => clock, infra: { backend: "podman", podman } });
    const cookie = await cookieFor(c);
    const r1 = await rawApi(c.port, "/api/infra", { cookie });
    expect(r1.status).toBe(200);
    expect(JSON.parse(r1.body)).toEqual({
      backend: "podman",
      running: 0,
      sandboxes: [{ issue: 1121, name: "sandcastle-1121-3", status: "running", startedAt: "2026-12-26T01:00:00.000Z" }],
      services: [{ name: `sandpipe-svc-${h}-postgres-1123`, status: "running", health: null }],
    });
    expect(r1.body.endsWith("\n")).toBe(true);
    const afterFirst = calls.length;
    // 10 秒内：缓存，podman 不再被调。 / Within 10 seconds: the cache serves, podman is not called again.
    clock += 9_999;
    const r2 = await rawApi(c.port, "/api/infra", { cookie });
    expect(r2.status).toBe(200);
    expect(r2.body).toBe(r1.body);
    expect(calls.length).toBe(afterFirst);
    // 过了 10 秒：重算（沙箱 ps + inspect、服务 ps，共 3 次）。 / Past 10 seconds: recompute (the sandboxes' ps + inspect and the services' ps, 3 calls).
    clock += 10_001;
    await rawApi(c.port, "/api/infra", { cookie });
    expect(calls.length).toBe(afterFirst + 3);
    // POST 405（读路由）；无 cookie 401。 / POST 405 (a read route); no cookie 401.
    const nonce = await nonceOf(c, cookie);
    expect((await rawApi(c.port, "/api/infra", { method: "POST", cookie, origin: `http://127.0.0.1:${c.port}`, nonce })).status).toBe(405);
    expect((await rawApi(c.port, "/api/infra", {})).status).toBe(401);
  });

  it("podman 失败 → 200 带 unknown.reason（fail-visible，不给 500 也不给空列表）；非 Podman 后端与没接 infra 都只回后端名与在跑数", async () => {
    const root = tempDir();
    const { podman } = stubPodman({ fail: "ps" });
    const c = await started({ root, infra: { backend: "podman", podman } });
    const cookie = await cookieFor(c);
    const r = await rawApi(c.port, "/api/infra", { cookie });
    expect(r.status).toBe(200);
    const out = JSON.parse(r.body) as { backend: string; running: number; unknown?: { reason: string } };
    expect(out.unknown?.reason).toContain("podman");
    // 非 Podman：只有 backend 与 running。 / Non-Podman: only backend and running.
    const c2 = await started({ root: tempDir(), infra: { backend: "daytona" } });
    const r2 = JSON.parse((await rawApi(c2.port, "/api/infra", { cookie: await cookieFor(c2) })).body) as Record<string, unknown>;
    expect(r2).toEqual({ backend: "daytona", running: 0 });
    // 没接 infra（缺省）：backend 视为「未知」。 / No infra wired (the default): the backend reads as unknown.
    const c3 = await started({ root: tempDir() });
    const r3 = JSON.parse((await rawApi(c3.port, "/api/infra", { cookie: await cookieFor(c3) })).body) as Record<string, unknown>;
    expect(r3.backend).toBe("unknown");
    expect(r3.running).toBe(0);
  });
});
