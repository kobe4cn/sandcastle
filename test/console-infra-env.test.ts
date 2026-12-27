// 运行环境页「沙箱与服务」（#1121 第一片、#1122 第二片）：纯函数测 backendOf 各分支（绝不调 project.sandbox({})）、
// 桩 podman 测两组解析（沙箱按 inspect 输出、服务按 ps --format json）、「本仓库」判定（名字前缀 + 挂载来源、
// sandpipe.repo label）、别的仓库 / preview / egress 容器被排除；#1122 起解析三态（不是 JSON / 字段形状不对，
// 原因带第一个坏字段，坏行绝不把整块装成正常）、podman 失败整块 unknown 带原因且三种失败分开报
// （不可用 / 不是 JSON / 形状不对）、遗留三处（沙箱按在跑议题集合标、服务照 staleServiceContainers、
// worktrees 下 sandcastle-issue-<n> 目录列遗留）、文本过 sanitize → redact → clip（ADR 0020）、异步 5 秒超时；
// 路由照 trends 的写法测 200 / 405 / 401 与 10 秒缓存（10 秒内第二次请求不再调 podman），并把 run.lock 的
// 租约有效性传进遗留判断（有效租约不标服务遗留、死租约标）。
// The infra page's "sandboxes and services" (#1121, the first slice of #1114; #1122, the second): pure functions
// test every backendOf branch (never calling project.sandbox({})), a stub podman drives both groups' parsing
// (sandboxes off the inspect output, services off ps --format json), the "this repo" judgment (name prefix +
// mount sources, the sandpipe.repo label), other repos' / preview / egress containers being excluded; since #1122
// parsing is tri-state (not JSON / wrong field shape, the reason carrying the first bad field — a bad row never
// makes the block look normal), a podman failure answers the whole block as unknown with a reason and the three
// failure kinds report separately (unavailable / not JSON / wrong shape), leftovers surface in three places
// (sandboxes marked against the running-issue set, services per staleServiceContainers, sandcastle-issue-<n>
// directories under worktrees listed as leftover worktrees), text goes through sanitize → redact → clip
// (ADR 0020), the async 5-second timeout; the route tests 200 / 405 / 401 and the 10-second cache the way trends
// does (a second request within 10 seconds calls podman no more) and hands run.lock's lease validity into the
// leftover judgment (a valid lease leaves services unmarked, a dead one marks them).
import { request } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { utimesSync } from "node:fs";
import { saveDeliveryState } from "../src/delivery-state.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchApiRoute } from "../src/console/actions.ts";
import { backendOf, collectInfraEnv, parseSandboxRows, parseServiceRows, staleWorktrees, type InfraBackend, type PodmanParse } from "../src/console/infra-env.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { startConsole } from "../src/console/server.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { writeLease } from "../src/lease.ts";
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

/** 三态解析断言：ok 才回行；bad 直接炸测试（忘了看 ok 立刻红）。 / The tri-state parse assertion: rows only when ok; a bad result blows the test up (forgetting the ok check goes red at once). */
const okRows = <T>(p: PodmanParse<T>): T[] => {
  if (p.ok) return p.rows;
  throw new Error(`解析本应 ok，实际 bad=${p.bad}${p.bad === "shape" ? ` field=${p.field}` : ""} / expected ok, got bad=${p.bad}${p.bad === "shape" ? ` field=${p.field}` : ""}`);
};

/** 新鲜租约（本进程、本机名、不写 procStart——leaseValid 按 pid 活着判有效）。 / A fresh lease (this process, this host, no procStart — leaseValid judges it valid by the pid being alive). */
const freshLease = (root: string): void => {
  writeLease(runLockPath(root), { pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() });
};

/** 死租约（pid 99999 不在本机跑、procStart 对不上——同机 pid 死即无效）。 / A dead lease (pid 99999 not running here, procStart mismatched — a dead same-machine pid is invalid). */
const deadLease = (root: string): void => {
  writeLease(runLockPath(root), { pid: 99999, host: hostname(), procStart: "nope", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() });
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
    const rows = okRows(parseSandboxRows(out, ROOTS));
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
    const rows = okRows(parseSandboxRows(`/sandcastle-1|running||${ROOT}/.git,\nsandcastle-2|created|not-a-date|${ROOT},`, ROOTS));
    expect(rows[0]?.startedAt).toBeNull();
    expect(rows[1]?.startedAt).toBeNull();
    expect(okRows(parseSandboxRows("", ROOTS))).toEqual([]);
    expect(okRows(parseSandboxRows("\n", ROOTS))).toEqual([]);
  });

  it("#1122 形状不对（fail-closed）：行缺来源段 → Mounts、名字空 → Name、状态空 → State.Status，整块报形状不对（bad 行来自别的仓库的容器也照样报，绝不静默跳过）", () => {
    expect(parseSandboxRows(`/sandcastle-1|running|2026-12-26T00:00:00.000Z`, ROOTS)).toEqual({ ok: false, bad: "shape", field: "Mounts" });
    expect(parseSandboxRows(`|running|2026-12-26T00:00:00.000Z|${ROOT}/.git,`, ROOTS)).toEqual({ ok: false, bad: "shape", field: "Name" });
    expect(parseSandboxRows(`/sandcastle-1||2026-12-26T00:00:00.000Z|${ROOT}/.git,`, ROOTS)).toEqual({ ok: false, bad: "shape", field: "State.Status" });
    // 别的仓库的坏行也不跳过：一个坏行就说明 podman 输出不可信。 / Another repo's bad row doesn't skip either: one bad row means the podman output itself can't be trusted.
    expect(parseSandboxRows(`/sandcastle-other|running`, ROOTS)).toEqual({ ok: false, bad: "shape", field: "Mounts" });
  });
});

describe("解析共享服务容器（ps --format json）", () => {
  it("sandpipe.repo 对上本仓库的列出（名称、状态、健康），别的仓库 label、preview、egress 被排除；健康取 Health 字段（对象取 Status），没配健康检查 → null；labels 保留给遗留判断", () => {
    const h = repoHash6("/repo");
    const out = JSON.stringify([
      { Names: [`sandpipe-svc-${h}-postgres-1123`], State: "running", Status: "Up 2 hours (healthy)", Health: { Status: "healthy", FailingStreak: 0 }, Labels: { "sandpipe.repo": h, "sandpipe.service": "postgres" } },
      { Names: ["sandpipe-svc-ffffff-mysql-9"], State: "running", Labels: { "sandpipe.repo": "ffffff", "sandpipe.service": "mysql" } },
      { Names: ["sandpipe-preview-1121"], State: "running", Labels: { "sandpipe.repo": h, "sandpipe.preview": "1121" } },
      { Names: ["sandpipe-egress-abcdef1234"], State: "running", Labels: { "sandpipe.repo": h } },
      { Names: ["sandpipe-svc-x-redis-2"], State: "running", Health: "starting", Labels: { "sandpipe.repo": h } },
      { Names: ["sandpipe-svc-y-rabbit-3"], State: "running", Labels: { "sandpipe.repo": h } },
    ]);
    const rows = okRows(parseServiceRows(out, h));
    // 三行：postgres（对象健康）、redis（字符串健康 starting）、rabbit（没配健康检查 → null）；别的仓库、
    // preview、egress 都不要。取不出名字的项不再静默跳过（#1122 起按形状不对整块报，见下一条）。
    // Three rows: postgres (object health), redis (string health starting), rabbit (no health check → null); the
    // other repo, preview and egress all drop. An item without a name no longer skips silently (since #1122 it
    // reports the whole block as a shape problem, see the next test).
    expect(rows.map((r) => r.name)).toEqual([`sandpipe-svc-${h}-postgres-1123`, "sandpipe-svc-x-redis-2", "sandpipe-svc-y-rabbit-3"]);
    expect(rows.map((r) => r.status)).toEqual(["running", "running", "running"]);
    expect(rows.map((r) => r.health)).toEqual(["healthy", "starting", null]);
    // labels 原样保留（staleServiceContainers 要读 sandpipe.expires / sandpipe.owner）。 / Labels come through as-is (staleServiceContainers reads sandpipe.expires / sandpipe.owner off them).
    expect(rows[0]?.labels).toEqual({ "sandpipe.repo": h, "sandpipe.service": "postgres" });
  });

  it("#1122 三态：podman 对空结果打 null → ok 空数组；不是 JSON → bad json；根不是数组 → bad shape field=array", () => {
    const h = repoHash6("/repo");
    expect(parseServiceRows("null", h)).toEqual({ ok: true, rows: [] });
    expect(parseServiceRows("not json", h)).toEqual({ ok: false, bad: "json" });
    expect(parseServiceRows('{"a":1}', h)).toEqual({ ok: false, bad: "shape", field: "array" });
  });

  it("#1122 形状不对（fail-closed）：条目不是对象或取不出名字 → Names、Labels 缺失 / 不是对象（数组也算）→ Labels，整块报绝不静默跳过", () => {
    const h = repoHash6("/repo");
    // 条目不是对象。 / An item that isn't an object.
    expect(parseServiceRows("[1]", h)).toEqual({ ok: false, bad: "shape", field: "Names" });
    // 取不出名字（没有 Names 数组也没有 Name 字符串）。 / No name derivable (neither a Names array nor a Name string).
    expect(parseServiceRows(JSON.stringify([{ State: "running", Labels: { "sandpipe.repo": h } }]), h)).toEqual({ ok: false, bad: "shape", field: "Names" });
    // Labels 缺失（旧版当 {} 会悄悄通过归属复核——fail-open，现在整块报）。 / Labels missing (the old code treated it as {}, silently passing the ownership re-check — fail-open; now the whole block reports).
    expect(parseServiceRows(JSON.stringify([{ Names: ["sandpipe-svc-x-redis-2"], State: "running" }]), h)).toEqual({ ok: false, bad: "shape", field: "Labels" });
    // Labels 是数组（typeof "object" 的漏网形状）。 / Labels as an array (the shape that slips through typeof "object").
    expect(parseServiceRows(JSON.stringify([{ Names: ["sandpipe-svc-x-redis-2"], State: "running", Labels: ["a"] }]), h)).toEqual({ ok: false, bad: "shape", field: "Labels" });
  });
});

describe("staleWorktrees（#1122）", () => {
  it("sandcastle-issue-<n> 目录且议题没在跑 → 列出（升序）；在跑的不列；prep-base 等别的名字不列；散文件不算；目录不存在 → 空且无错", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-issue-258"), { recursive: true });
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-issue-7"), { recursive: true });
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-prep-base"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/worktrees/sandcastle-issue-1121"), "同名散文件不是目录");
    // #258 在跑：不列；#7 没在跑：列；prep-base 名字不认；同名文件不是目录不算。升序。
    // #258 is running: not listed; #7 isn't: listed; the prep-base name isn't recognized; a same-named file
    // isn't a directory and doesn't count. Ascending.
    expect(staleWorktrees(root, new Set([258]))).toEqual({ numbers: [7], error: null });
    // 谁都没在跑：两个议题目录都列。 / Nobody running: both issue directories list.
    expect(staleWorktrees(root, new Set())).toEqual({ numbers: [7, 258], error: null });
    // 目录不存在（ENOENT）当没有遗留——不是错误。 / A missing directory (ENOENT) means no leftovers — not an error.
    expect(staleWorktrees(tempDir(), new Set())).toEqual({ numbers: [], error: null });
  });

  it("worktrees 路径是文件（读取错误）→ numbers 空且带 error 原因——「读不了」绝不装成「没有遗留」", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle/worktrees"), "不是目录");
    const out = staleWorktrees(root, new Set());
    expect(out.numbers).toEqual([]);
    expect(out.error).not.toBeNull();
    expect(out.error).toContain("ENOTDIR");
  });
});

describe("collectInfraEnv", () => {
  it("#1155：waiting 里的等门槛交付不算进 running 个数，但仍算在跑议题——它们的沙箱与 worktree 不标遗留", async () => {
    const root = tempDir();
    const gate = (issue: string) => ({ issue, delivery: `${issue}-1`, phase: "gate", startedAt: null, gateTail: [], gateLogMs: null });
    const running = [gate("12"), gate("13"), gate("14")];
    const redact = (s: string) => s;
    // 非 Podman：running 只数真在跑的那个。 / Non-Podman: running counts only the one actually running.
    expect(await collectInfraEnv({ root, backend: "daytona", running, redact, leaseValid: true, waiting: new Set(["13-1", "14-1"]) })).toEqual({ backend: "daytona", running: 1 });
    // 不传 waiting：照旧全数。 / Without waiting: counts everything as before.
    expect(await collectInfraEnv({ root, backend: "daytona", running, redact, leaseValid: true })).toEqual({ backend: "daytona", running: 3 });
    // Podman：等门槛的 #13 沙箱与 worktree 不标遗留。 / Podman: waiting #13's sandbox and worktree stay unmarked.
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-issue-13"), { recursive: true });
    const { podman } = stubPodman({ ids: "a1\n", inspect: `/sandcastle-13-1|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-13")},`, services: "[]" });
    const out = await collectInfraEnv({ root, backend: "podman", podman, running, redact, leaseValid: true, waiting: new Set(["13-1", "14-1"]) });
    expect(out).toMatchObject({ backend: "podman", running: 1, staleWorktrees: [] });
    expect("sandboxes" in out && out.sandboxes[0]?.stale).toBe(false);
  });

  it("Podman 后端：两组并行列出（沙箱两行、服务一行 postgres），在跑交付个数照带，行带 stale 标记、顶层带 staleWorktrees；非 Podman 只回后端名与在跑数，绝不调 podman", async () => {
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
      { issue: "1121", delivery: "1121-1", phase: "gate", startedAt: "2026-12-26T01:00:00.000Z", gateTail: [], gateLogMs: null },
      { issue: "7", delivery: "7-1", phase: "run", startedAt: null, gateTail: [], gateLogMs: null },
    ];
    const out = await collectInfraEnv({ root, backend: "podman", podman, running, redact: consoleRedactor(root), leaseValid: true, now: 1_700_000_000_000 });
    expect(out).toEqual({
      backend: "podman",
      running: 2,
      sandboxes: [
        // #1121 在跑 → 不标遗留；main-check 推不出议题号 → 绝不标。 / #1121 is running → unmarked; main-check
        // derives no issue number → never marked.
        { issue: 1121, name: "sandcastle-1121-3", status: "running", startedAt: "2026-12-26T01:00:00.000Z", stale: false },
        { issue: null, name: "sandcastle-main-check", status: "exited", startedAt: "2026-12-26T00:00:00.000Z", stale: false },
      ],
      services: [{ name: `sandpipe-svc-${h}-postgres-1123`, status: "running", health: null, stale: false }],
      staleWorktrees: [],
    });
    expect(calls.length).toBe(3);
    // 非 Podman：只回后端名与在跑数，一次 podman 都不调。 / Non-Podman: only the backend name and the running count, podman never called.
    const { podman: unused, calls: calls2 } = stubPodman({});
    const ecsOut = await collectInfraEnv({ root, backend: "ecs", podman: unused, running, redact: consoleRedactor(root), leaseValid: true });
    expect(ecsOut).toEqual({ backend: "ecs", running: 2 });
    expect(calls2.length).toBe(0);
  });

  it("#1122 遗留沙箱：推得出议题号且没在跑交付 → stale；议题在跑 → 不 stale；推不出议题号（prep 等）→ 绝不 stale", async () => {
    const root = tempDir();
    const { podman } = stubPodman({
      ids: "a1\na2\na3\n",
      inspect: [
        `/sandcastle-1121-3|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-1121")},`,
        `/sandcastle-7-implement|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-7")},`,
        `/sandcastle-prep|running|2026-12-26T00:00:00.000Z|${join(root)},`,
      ].join("\n"),
      services: "null",
    });
    const running = [{ issue: "7", delivery: "7-1", phase: "run", startedAt: null, gateTail: [], gateLogMs: null }];
    const out = (await collectInfraEnv({ root, backend: "podman", podman, running, redact: consoleRedactor(root), leaseValid: true, now: 1_700_000_000_000 })) as { sandboxes: { issue: number | null; stale: boolean }[] };
    // #1121 没在跑 → 遗留；#7 在跑 → 正常；prep 推不出 → 不标。 / #1121 isn't running → leftover; #7 is →
    // normal; prep derives nothing → unmarked.
    expect(out.sandboxes.map((r) => [r.issue, r.stale])).toEqual([[1121, true], [7, false], [null, false]]);
  });

  it("#1122 遗留服务照 staleServiceContainers（ADR 0011：不看在跑交付）：过了 sandpipe.expires → stale；没过期但本仓库无有效租约 → stale；租约有效未过期 → 不 stale", async () => {
    const root = tempDir();
    const h = repoHash6(root);
    const svcJson = (expires: string): string =>
      JSON.stringify([{ Names: [`sandpipe-svc-${h}-postgres-1123`], State: "running", Labels: { "sandpipe.repo": h, "sandpipe.service": "postgres", "sandpipe.expires": expires } }]);
    const staleOf = async (o: { expires: string; leaseValid: boolean; running?: { issue: string; delivery: string; phase: string; startedAt: string | null; gateTail: string[]; gateLogMs: number | null }[] }): Promise<boolean> => {
      const { podman } = stubPodman({ ids: "", services: svcJson(o.expires) });
      const out = (await collectInfraEnv({ root, backend: "podman", podman, running: o.running ?? [], redact: consoleRedactor(root), leaseValid: o.leaseValid, now: 1_700_000_000_000 })) as { services: { stale: boolean }[] };
      return out.services[0]?.stale === true;
    };
    // 已过期（注入的 now 是 2023-11-14，expires 在它之前）：即便租约有效也遗留。 / Expired (the injected now
    // reads 2023-11-14, expires sits before it): leftover even with a valid lease.
    expect(await staleOf({ expires: "2023-01-01T00:00:00.000Z", leaseValid: true })).toBe(true);
    // 没过期、无有效租约：遗留候选（fail-closed）。 / Unexpired, no valid lease: a leftover candidate (fail-closed).
    expect(await staleOf({ expires: "2099-01-01T00:00:00.000Z", leaseValid: false })).toBe(true);
    // 没过期、租约有效：不标。 / Unexpired, valid lease: unmarked.
    expect(await staleOf({ expires: "2099-01-01T00:00:00.000Z", leaseValid: true })).toBe(false);
    // ADR 0011：该议题在跑交付也救不了无租约的服务——共享服务跨交付存活，判断只看过期与租约。
    // ADR 0011: even a running delivery for the issue can't save an unleased service — shared services outlive
    // a delivery, the judgment reads expiry and the lease alone.
    expect(await staleOf({ expires: "2099-01-01T00:00:00.000Z", leaseValid: false, running: [{ issue: "1123", delivery: "1123-1", phase: "run", startedAt: null, gateTail: [], gateLogMs: null }] })).toBe(true);
  });

  it("#1122 遗留 worktree：collectInfraEnv 带出 staleWorktrees（没在跑的 sandcastle-issue-<n>）；在跑的议题不列；目录不在 → 空数组", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-issue-953"), { recursive: true });
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-issue-7"), { recursive: true });
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-prep-base"), { recursive: true });
    const { podman } = stubPodman({ ids: "", services: "null" });
    const running = [{ issue: "7", delivery: "7-1", phase: "run", startedAt: null, gateTail: [], gateLogMs: null }];
    const out = (await collectInfraEnv({ root, backend: "podman", podman, running, redact: consoleRedactor(root), leaseValid: true, now: 1_700_000_000_000 })) as { staleWorktrees: number[] };
    // #953 没在跑 → 列；#7 在跑 → 不列；prep-base 名字不认。 / #953 isn't running → listed; #7 is → not;
    // prep-base's name isn't recognized.
    expect(out.staleWorktrees).toEqual([953]);
    // 没有目录：空数组、不带 error。 / No directory: an empty array, no error.
    const out2 = (await collectInfraEnv({ root: tempDir(), backend: "podman", podman: stubPodman({ ids: "", services: "null" }).podman, running: [], redact: consoleRedactor(root), leaseValid: true, now: 1_700_000_000_000 })) as { staleWorktrees: number[]; staleWorktreesError?: string };
    expect(out2.staleWorktrees).toEqual([]);
    expect(out2).not.toHaveProperty("staleWorktreesError");
  });

  it("podman 失败（ps、inspect、服务查询）→ 整块 unknown 带原因，绝不是空列表；原因带「podman 不可用：」前缀；podman 没接上同理", async () => {
    const root = tempDir();
    for (const fail of ["ps", "inspect", "services"] as const) {
      // inspect 失败那档给非空 ids：ps 输出为空时本就跳过 inspect（真没有 ≠ 查不到）。
      // The inspect case hands in non-empty ids: an empty ps output skips inspect by design (genuinely none ≠ couldn't list).
      const { podman } = stubPodman({ fail, ids: "a1\n" });
      const out = await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root), leaseValid: false });
      const reason = (out as { unknown?: { reason?: string } }).unknown?.reason;
      expect(reason, `fail=${fail}`).toBeTruthy();
      expect(reason).toContain("podman");
      // 三种失败里「podman 不可用」这一类带前缀（区别于 #1122 的不是 JSON / 形状不对）。
      // The "podman unavailable" class of the three failures carries the prefix (distinct from #1122's
      // not-JSON / wrong-shape).
      expect(reason!.startsWith("podman 不可用："), `fail=${fail}`).toBe(true);
      expect(out).not.toHaveProperty("sandboxes");
      expect(out).not.toHaveProperty("services");
    }
    // podman 执行器没接上（后端判了 podman 但没传）也 fail-visible。 / A missing podman executor (backend judged podman but none passed) fails visibly too.
    const out2 = await collectInfraEnv({ root, backend: "podman", running: [], redact: consoleRedactor(root), leaseValid: false });
    expect(out2).toHaveProperty("unknown");
  });

  it("#1122 三种失败分开报原因：执行器抛错 / 非零退出 / 超时 → 「podman 不可用：<错误>」；输出不是 JSON → 「podman 输出不是 JSON」；字段形状不对 → 「podman 输出字段形状不对：<字段>」", async () => {
    const root = tempDir();
    const reasonOf = async (podman: Podman): Promise<string> => ((await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root), leaseValid: false })) as { unknown: { reason: string } }).unknown.reason;
    // 一类：执行器抛错（Podman 执行器把非零退出也抛成错）→ 「podman 不可用：」。 / Class one: the executor
    // throwing (the Podman executor raises non-zero exits as errors too) → "podman unavailable:".
    const thrown = await reasonOf(async () => {
      throw new Error("podman ps 失败：exit 1");
    });
    expect(thrown.startsWith("podman 不可用：")).toBe(true);
    expect(thrown).toContain("exit 1");
    // 二类：服务组的 JSON 输出根本不是 JSON。 / Class two: the services' JSON output isn't JSON at all.
    const notJson = await reasonOf(stubPodman({ ids: "", services: "oops" }).podman);
    expect(notJson).toBe("podman 输出不是 JSON");
    // 三类：形状不对，原因带第一个坏字段。 / Class three: a wrong shape, the reason carrying the first bad field.
    expect(await reasonOf(stubPodman({ ids: "", services: '{"a":1}' }).podman)).toBe("podman 输出字段形状不对：array");
    expect(await reasonOf(stubPodman({ ids: "", services: JSON.stringify([{ State: "running", Labels: {} }]) }).podman)).toBe("podman 输出字段形状不对：Names");
    expect(await reasonOf(stubPodman({ ids: "", services: JSON.stringify([{ Names: ["sandpipe-svc-x-redis-2"], State: "running" }]) }).podman)).toBe("podman 输出字段形状不对：Labels");
    // 沙箱组同样按形状报（服务组输出得先合法——服务先解析）。 / The sandbox group reports by shape the same way
    // (the services' output has to be legal first — services parse first).
    expect(await reasonOf(stubPodman({ ids: "a1\n", inspect: "/sandcastle-1|running", services: "null" }).podman)).toBe("podman 输出字段形状不对：Mounts");
    expect(await reasonOf(stubPodman({ ids: "a1\n", inspect: "|running|2026-12-26T00:00:00.000Z|/x,", services: "null" }).podman)).toBe("podman 输出字段形状不对：Name");
    expect(await reasonOf(stubPodman({ ids: "a1\n", inspect: "/sandcastle-1||2026-12-26T00:00:00.000Z|/x,", services: "null" }).podman)).toBe("podman 输出字段形状不对：State.Status");
  });

  it("#1122 三种失败的英文文案（SANDPIPE_LANG=en）：unavailable / isn't JSON / field shape 各自的说法", async () => {
    // 空环境变量对象：绕开外部进程的 SANDPIPE_LANG=zh，强制英文。 / An empty env object: bypass the outer
    // process's SANDPIPE_LANG=zh and force English.
    setTermLanguage("en", {});
    const root = tempDir();
    const reasonOf = async (podman: Podman): Promise<string> => ((await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root), leaseValid: false })) as { unknown: { reason: string } }).unknown.reason;
    expect((await reasonOf(async () => {
      throw new Error("connection refused");
    })).startsWith("podman unavailable: ")).toBe(true);
    expect(await reasonOf(stubPodman({ ids: "", services: "oops" }).podman)).toBe("the podman output isn't JSON");
    expect(await reasonOf(stubPodman({ ids: "", services: '{"a":1}' }).podman)).toBe("the podman output's field shape is wrong: array");
    expect(await reasonOf(stubPodman({ ids: "a1\n", inspect: "/sandcastle-1|running", services: "null" }).podman)).toBe("the podman output's field shape is wrong: Mounts");
  });

  it("podman 真没有容器（ps 输出为空、服务是 null）→ 两组空数组，不算 unknown", async () => {
    const root = tempDir();
    const { podman } = stubPodman({ ids: "", services: "null" });
    const out = await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root), leaseValid: true, now: 1_700_000_000_000 });
    expect(out).toEqual({ backend: "podman", running: 0, sandboxes: [], services: [], staleWorktrees: [] });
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
    const out = (await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root), leaseValid: true, now: 1_700_000_000_000 })) as { sandboxes: { name: string }[]; services: { name: string }[] };
    expect(out.sandboxes[0]?.name).toContain("***");
    expect(out.sandboxes[0]?.name).not.toContain(secret);
    expect(out.services[0]?.name).toContain("***");
    // 错误原因同样脱敏、限长 300。 / The error reason redacts the same way, capped at 300.
    const bad: Podman = async () => {
      throw new Error(`podman ps 失败：${secret} 连接不上`);
    };
    const out2 = (await collectInfraEnv({ root, backend: "podman", podman: bad, running: [], redact: consoleRedactor(root), leaseValid: false })) as { unknown: { reason: string } };
    expect(out2.unknown.reason).toContain("***");
    expect(out2.unknown.reason).not.toContain(secret);
    expect(out2.unknown.reason.length).toBeLessThanOrEqual(300);
  });

  it("podman 卡住不返回 → 5 秒超时按失败算（unknown 带超时原因，归「podman 不可用：」类）", async () => {
    vi.useFakeTimers();
    const root = tempDir();
    const hanging: Podman = () => new Promise<string>(() => undefined);
    const p = collectInfraEnv({ root, backend: "podman", podman: hanging, running: [], redact: consoleRedactor(root), leaseValid: false });
    await vi.advanceTimersByTimeAsync(5_100);
    const out = (await p) as { unknown: { reason: string } };
    expect(out.unknown.reason).toContain("超时");
    expect(out.unknown.reason.startsWith("podman 不可用：")).toBe(true);
  });

  it("#1130 容忍 inspect 竞态：批量 inspect 报 no such container → 退回逐个，报这个错的 id 跳过、其余容器照常列出", async () => {
    const root = tempDir();
    const calls: string[][] = [];
    const line = (id: string): string => `/sandcastle-${id}|running|2026-12-26T01:00:00.000Z|${join(root, ".git")},`;
    // 批量（多个 id）报 no such container；退回逐个时 a2 报同一个错、a1 / a3 正常——a2 是 ps 和 inspect 之间
    // 被删掉的容器，只跳过它。 / The batch (several ids) reports no such container; per-id, a2 reports it again
    // while a1 / a3 answer normally — a2 is the container removed between ps and inspect, and only it is skipped.
    const podman: Podman = async (args) => {
      calls.push(args);
      if (args[0] === "ps" && args.includes("name=^sandcastle-")) return "a1\na2\na3\n";
      if (args[0] === "ps") return "null";
      if (args[0] === "inspect") {
        if (args.length > 4) throw new Error("Error: no such container a2");
        if (args.includes("a2")) throw new Error("Error: no such container a2");
        return line(args[3] ?? "");
      }
      throw new Error(`unexpected podman ${args.join(" ")}`);
    };
    const out = (await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root), leaseValid: true, now: 1_700_000_000_000 })) as { sandboxes: { name: string }[] };
    expect(out.sandboxes.map((r) => r.name)).toEqual(["sandcastle-a1", "sandcastle-a3"]);
    // 一次批量 + 三个逐个 = 4 次 inspect（退回是为了找出缺的是哪个 id——批量失败时 stdout 被丢，猜不出来）。 / One batched + three per-id = 4 inspects (the fallback has to find the missing id — a failed batch drops its stdout, so it can't be guessed).
    expect(calls.filter((a) => a[0] === "inspect").length).toBe(4);
  });

  it("#1130 逐个 inspect 遇到其他错误（拿不准是不是 no such container）→ 仍整块 unknown（fail-closed 不变）", async () => {
    const root = tempDir();
    const podman: Podman = async (args) => {
      if (args[0] === "ps" && args.includes("name=^sandcastle-")) return "a1\na2\n";
      if (args[0] === "ps") return "null";
      if (args[0] === "inspect") {
        if (args.length > 4) throw new Error("Error: no such container a2");
        if (args.includes("a2")) throw new Error("podman inspect 失败：断了");
        return `/sandcastle-a1|running|2026-12-26T01:00:00.000Z|${join(root, ".git")},`;
      }
      throw new Error(`unexpected podman ${args.join(" ")}`);
    };
    const out = (await collectInfraEnv({ root, backend: "podman", podman, running: [], redact: consoleRedactor(root), leaseValid: true, now: 1_700_000_000_000 })) as { unknown?: { reason: string } };
    expect(out.unknown?.reason).toContain("podman");
    expect(out).not.toHaveProperty("sandboxes");
  });
});

describe("GET /api/infra 路由", () => {
  it("#1155：「在跑交付」不数等门槛的交付——3 个停在 gate、只有 1 个有正在写的 gate 日志 → running 1", async () => {
    const root = tempDir();
    for (const [issue, delivery] of [["12", "12-20261223080000"], ["13", "13-20261223080001"], ["14", "14-20261223080002"]] as const) {
      saveDeliveryState(root, { repo: root, issue, delivery, phase: "gate", attempt: 1, phaseResult: "running", attempts: 1, baseSha: "b".repeat(40), headSha: "a".repeat(40) });
    }
    mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
    const log = join(root, ".sandcastle/logs", "gate-12-20261223-080000.log");
    writeFileSync(log, "gate running\n");
    const logAt = new Date("2026-12-23T08:04:00.000Z");
    utimesSync(log, logAt, logAt);
    const c = await started({ root, now: () => Date.parse("2026-12-23T08:05:00.000Z"), infra: { backend: "daytona" } });
    const r = JSON.parse((await rawApi(c.port, "/api/infra", { cookie: await cookieFor(c) })).body) as Record<string, unknown>;
    expect(r).toEqual({ backend: "daytona", running: 1 });
  });

  it("matchApiRoute 认 /api/infra → { kind: \"infra\" }，别的 /api/infra/* 不认", () => {
    expect(matchApiRoute("/api/infra")).toEqual({ kind: "infra" });
    expect(matchApiRoute("/api/infra/1")).toBeNull();
  });

  it("验收标准：Podman 下 200 按两组返回本仓库容器（行带 stale 标记、带遗留 worktree）；10 秒内第二次请求不再调 podman，过了 10 秒才再调；POST 405、无 cookie 401", async () => {
    const root = tempDir();
    const h = repoHash6(root);
    const { podman, calls } = stubPodman({
      ids: "a1\n",
      inspect: `/sandcastle-1121-3|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-1121")},`,
      services: JSON.stringify([{ Names: [`sandpipe-svc-${h}-postgres-1123`], State: "running", Labels: { "sandpipe.repo": h } }]),
    });
    // 新鲜租约：服务不标遗留；#1121 没在跑交付 → 沙箱标遗留（#1122）。
    // A fresh lease: services go unmarked; #1121 has no running delivery → the sandbox marks leftover (#1122).
    freshLease(root);
    let clock = 1_700_000_000_000;
    const c = await started({ root, now: () => clock, infra: { backend: "podman", podman } });
    const cookie = await cookieFor(c);
    const r1 = await rawApi(c.port, "/api/infra", { cookie });
    expect(r1.status).toBe(200);
    expect(JSON.parse(r1.body)).toEqual({
      backend: "podman",
      running: 0,
      sandboxes: [{ issue: 1121, name: "sandcastle-1121-3", status: "running", startedAt: "2026-12-26T01:00:00.000Z", stale: true }],
      services: [{ name: `sandpipe-svc-${h}-postgres-1123`, status: "running", health: null, stale: false }],
      staleWorktrees: [],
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

  it("#1130：缓存过期后两个并发请求合并成一轮 podman（只多一轮 3 次，两个响应 byte 级一致）", async () => {
    const root = tempDir();
    const calls: string[][] = [];
    // parkNext 让下一轮的第一个调用挂住（测试手动放行）：给第二个请求留出「进行中的一轮」可合并的窗口。 / parkNext parks the next round's first call (the test releases it by hand): the window for a second request to join the round in flight.
    const parkNext = { on: false };
    let release: (() => void) | undefined;
    const podman: Podman = async (args) => {
      calls.push(args);
      if (parkNext.on) {
        parkNext.on = false;
        await new Promise<void>((r) => (release = r));
      }
      if (args[0] === "ps" && args.includes("name=^sandcastle-")) return "a1\n";
      if (args[0] === "ps") return "null";
      if (args[0] === "inspect") return `/sandcastle-1121-3|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-1121")},`;
      throw new Error(`unexpected podman ${args.join(" ")}`);
    };
    let clock = 1_700_000_000_000;
    const c = await started({ root, now: () => clock, infra: { backend: "podman", podman } });
    const cookie = await cookieFor(c);
    await rawApi(c.port, "/api/infra", { cookie });
    const afterFirst = calls.length;
    clock += 10_001;
    parkNext.on = true;
    const both = Promise.all([rawApi(c.port, "/api/infra", { cookie }), rawApi(c.port, "/api/infra", { cookie })]);
    // 第二个请求到达时轮还挂着（release 没调）——合并进 inflight 是它唯一的出路，起不了第二轮。 / The second
    // request arrives while the round is parked (release uncalled) — joining the inflight round is its only way
    // forward, a second round cannot start.
    for (let i = 0; i < 200 && typeof release !== "function"; i++) await new Promise((r) => setTimeout(r, 5));
    expect(typeof release).toBe("function");
    expect(calls.length).toBe(afterFirst + 1);
    // 再给第二个请求一点到达时间（loopback 上毫秒级），然后放行这一轮。 / A little more time for the second request to arrive (loopback is millisecond-scale), then the round goes.
    await new Promise((r) => setTimeout(r, 50));
    release?.();
    const [r1, r2] = await both;
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body).toBe(r2.body);
    expect(calls.length).toBe(afterFirst + 3);
  });

  it("#1130：失败（unknown）不写缓存——拨过 10 秒的下一次请求重新调 podman，不回缓存的 unknown", async () => {
    const root = tempDir();
    const { podman, calls } = stubPodman({ fail: "ps" });
    let clock = 1_700_000_000_000;
    const c = await started({ root, now: () => clock, infra: { backend: "podman", podman } });
    const cookie = await cookieFor(c);
    const r1 = await rawApi(c.port, "/api/infra", { cookie });
    expect((JSON.parse(r1.body) as { unknown?: unknown }).unknown).toBeTruthy();
    const afterFirst = calls.length;
    clock += 10_001;
    const r2 = await rawApi(c.port, "/api/infra", { cookie });
    expect((JSON.parse(r2.body) as { unknown?: unknown }).unknown).toBeTruthy();
    // 失败轮只 1 次调用（ps 就断了）；重新查说明没吃缓存的 unknown。 / A failed round makes 1 call (ps breaks first); the re-pull proves the cached unknown wasn't served.
    expect(calls.length).toBe(afterFirst + 1);
  });

  it("#1122：路由把 run.lock 的租约有效性传进遗留判断——新鲜租约不标服务遗留，死租约标；沙箱按在跑议题集合标、遗留 worktree 照列", async () => {
    const root = tempDir();
    const h = repoHash6(root);
    const { podman } = stubPodman({
      ids: "a1\n",
      inspect: `/sandcastle-953-1|running|2026-12-26T01:00:00.000Z|${join(root, ".sandcastle/worktrees/sandcastle-issue-953")},`,
      // 没过期：服务标不标只看租约（ADR 0011）。 / Unexpired: whether the service marks rides on the lease alone (ADR 0011).
      services: JSON.stringify([{ Names: [`sandpipe-svc-${h}-postgres-953`], State: "running", Labels: { "sandpipe.repo": h, "sandpipe.service": "postgres", "sandpipe.expires": "2099-01-01T00:00:00.000Z" } }]),
    });
    mkdirSync(join(root, ".sandcastle/worktrees/sandcastle-issue-953"), { recursive: true });
    // 新鲜租约（本进程活着）→ leaseValid true → 服务不标遗留。 / A fresh lease (this process alive) → leaseValid
    // true → the service goes unmarked.
    freshLease(root);
    const c = await started({ root, infra: { backend: "podman", podman } });
    const cookie = await cookieFor(c);
    const r1 = JSON.parse((await rawApi(c.port, "/api/infra", { cookie })).body) as { sandboxes: { issue: number; stale: boolean }[]; services: { stale: boolean }[]; staleWorktrees: number[] };
    // #953 没在跑交付 → 沙箱标遗留、worktree 列出；服务不标。 / #953 has no running delivery → the sandbox
    // marks leftover and the worktree lists; the service goes unmarked.
    expect(r1.sandboxes).toEqual([{ issue: 953, name: "sandcastle-953-1", status: "running", startedAt: "2026-12-26T01:00:00.000Z", stale: true }]);
    expect(r1.services[0]?.stale).toBe(false);
    expect(r1.staleWorktrees).toEqual([953]);
    // 换死租约再起一个服务（新实例新缓存，绕开 10 秒缓存）→ leaseValid false → 服务标遗留。
    // Swap in a dead lease and start another server (a fresh instance and cache, sidestepping the 10-second
    // cache) → leaseValid false → the service marks leftover.
    deadLease(root);
    const c2 = await started({ root, infra: { backend: "podman", podman } });
    const r2 = JSON.parse((await rawApi(c2.port, "/api/infra", { cookie: await cookieFor(c2) })).body) as { services: { stale: boolean }[] };
    expect(r2.services[0]?.stale).toBe(true);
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
