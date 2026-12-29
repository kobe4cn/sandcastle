// gc 命令（S10e，#282：所有权 + 租约 + 回收策略，支持 --dry-run）：gcPlan 按七类候选出计划（容器 / 服务容器 / 远端
// 沙箱 / 产物 / 日志 / 交付历史 / 请求文件），applyPlan 按同一份计划删，--dry-run 只列不删。用例覆盖验收 1（只清本
// 工具拥有、无有效租约、满足回收策略的资源）和验收 2（dry-run 列的候选与真实运行删掉的完全一致，dry-run 本身不删
// 不写），#1256 加远端沙箱候选（三个条件 + 跳过 / 失败路径）。
// gc command (S10e, #282: ownership + lease + reclaim policy, with --dry-run): gcPlan builds the plan of seven
// candidate kinds (container / service container / remote sandbox / artifact / log / history / request), applyPlan
// removes per that same plan, --dry-run only lists. The cases cover criterion 1 (only this tool's own resources with
// no valid lease and past the policy) and criterion 2 (dry-run's candidates match exactly what a real run removes;
// dry-run itself deletes and writes nothing); #1256 adds the remote-sandbox candidates (three conditions plus the
// skip / failure paths).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveDeliveryState, type DeliveryState } from "../src/delivery-state.ts";
import { applyPlan, gc, gcPlan } from "../src/gc.ts";
import { writeLease } from "../src/lease.ts";
import { runLockPath, type Run } from "../src/lifecycle.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { daytonaSandbox, repoLabel } from "../src/sandbox/daytona.ts";
import { repoHash6 } from "../src/sandbox/services.ts";
import type { TryResult } from "../src/shell.ts";
import { setTermLanguage } from "../src/term.ts";

const DAY = 24 * 60 * 60 * 1000;
/** 15 天前（超过 14 天线）和 1 天前（线内）两个时间点，用 utimesSync 钉在文件 / 目录上。 / Two timestamps — 15 days ago (past the 14-day line) and 1 day ago (within) — pinned onto files / directories via utimesSync. */
const OLD = new Date(Date.now() - 15 * DAY);
const FRESH = new Date(Date.now() - 1 * DAY);

/** #258 的当前交付（在跑）和旧交付、#259 的当前交付（已结束）。 / #258's current (running) and old deliveries, #259's current (ended) one. */
const A = "258-20261129040735";
const B = "258-20261128000000";
const C = "259-20261120000000";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-gc-"));
  dirs.push(d);
  return d;
};

beforeEach(() => {
  setTermLanguage("zh", {});
});
afterEach(() => {
  setTermLanguage("zh", {});
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** 注入的租约探测（照 test/ops.test.ts）：host 是 here、pid 活着、procStart 对得上；loadProject 默认自定义沙箱（跳过容器），容器用例自己换；run 默认回「一个容器都没有」，容器用例传自己的 run 覆盖。 / Injected lease probes (as in test/ops.test.ts): host "here", a live pid, a matching procStart; loadProject defaults to a custom sandbox (containers skipped) — the container cases swap their own; run defaults to "no containers at all", and the container cases pass their own run over it. */
const deps = (over: { alive?: (pid: number) => boolean } = {}) => ({
  hostname: "here",
  lease: { alive: over.alive ?? (() => true), procStart: () => "111" },
  loadProject: async () => ({ customSandbox: true }),
  // run 默认回「一个容器都没有」（ps 空输出、--format json 空数组）。远端候选那条 describe 的 load() 照生产形状是
  // customSandbox: false，gc 会扫容器；不带假 run 就落到 deps.run ?? trySh 的真 podman 上，CI 里 podman 连接慢——
  // 「只收三个条件」用例在 main 的 CI 已要 2794ms，本分支一次 CI 撞到 5240ms、超 5 秒用例超时；本地没装 podman
  // （trySh 秒失败）才一直显得快。根因是测试漏注入 run，不是 gc 变慢，也不调大超时。
  // run defaults to "no containers at all" (empty ps output, an empty --format json array). The remote-candidates
  // describe's load() mirrors production with customSandbox: false, so gc scans containers; without a fake run it
  // falls through to deps.run ?? trySh — real podman, slow to connect in CI: the three-conditions case already took
  // 2794ms on main's CI, and one run on this branch hit 5240ms, past the 5s test timeout. It only ever looked fast
  // locally because podman isn't installed there (trySh fails instantly). The root cause is the tests missing a run
  // injection, not gc getting slower — and the timeout stays where it is.
  run: (_cmd: string, args: string[]): TryResult => ({ ok: true, out: args.includes("json") ? "[]" : "" }),
});

/** 一份能过校验的 #258 状态，按用例覆盖。 / A validating #258 state, overridable per case. */
const state = (over: Partial<DeliveryState> = {}): DeliveryState => ({
  repo: "r", issue: "258", delivery: A, attempt: 1, attempts: 1, phase: "gate", phaseResult: "running",
  baseSha: "b".repeat(40), headSha: "a".repeat(40), ...over,
});

/** 写一个文件并把所在目录的 mtime 一并钉住。 / Write one file and pin its holding directory's mtime too. */
const put = (root: string, rel: string, text: string, mtime: Date): void => {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, mtime, mtime);
  utimesSync(dirname(file), mtime, mtime);
};

/** 把一个文件或目录的 mtime 钉住（gc 的产物候选看的是交付目录本身的 mtime，不是里面尝试目录的）。 / Pin a file or directory's mtime (gc's artifact candidates read the delivery directory's own mtime, not the attempt directory's inside). */
const age = (root: string, rel: string, mtime: Date): void => utimesSync(join(root, rel), mtime, mtime);

/** 假 Run：ps 给两个 id、inspect 给构造好的容器表、rm 记下完整 argv 并成功。 / Fake Run: ps gives two ids, inspect the fabricated container table, rm records the full argv and succeeds. */
const fakeRun = (out: string, rms: string[][] = []): Run =>
  (_cmd: string, args: string[]): TryResult => {
    if (args[0] === "ps") return { ok: true, out: "id1\nid2" };
    if (args[0] === "inspect") return { ok: true, out };
    if (args[0] === "rm") {
      rms.push(args);
      return { ok: true, out: "" };
    }
    return { ok: false, out: "" };
  };

/** 本仓库两个容器（在跑 / 已退出）+ 别的仓库的 sandcastle 容器 + 名字不匹配的容器 + created 的。 / Two of this repo's containers (running / exited) + another repo's sandcastle container + a name-mismatched one + a created one. */
const inspectOut = (root: string): string =>
  [
    `sandcastle-1|running|${root}/.git,`,
    `sandcastle-2|exited|${root}/.sandcastle/worktrees/sandcastle-issue-3,${root}/.git,`,
    `sandcastle-4|running|/Users/me/dev/other/.git,`,
    `postgres|running|${root}/data,`,
    `sandcastle-6|created|${root}/.git,`,
  ].join("\n");

// 服务容器一路的假 Run（S07d、#317）：ps --format json 给构造的服务容器表，其余照 fakeRun（不带 json 的 ps 仍回 id1\nid2）。
// The service-container lane's fake Run (S07d, #317): a ps --format json answers with the fabricated service table; everything else matches fakeRun (a ps without json still gets id1\nid2).
const svcRun = (services: string, rms: string[][] = []): Run => {
  const base = fakeRun("", rms);
  return (cmd: string, args: string[]): TryResult =>
    args[0] === "ps" && args.includes("json") ? { ok: true, out: services } : base(cmd, args);
};

// 本仓库四个服务容器 + 别的仓库一个：别的 owner（无 expires）、别的 owner 且已过期、自己的（无 expires）、自己的且未过期（未来的 expires）。
// This repo's four service containers plus another repo's one: another owner (no expires), another owner past expiry, ours (no expires), ours with a future expires.
const svcOut = (h: string, self: string, now: number): string =>
  JSON.stringify([
    { Names: [`sandpipe-svc-${h}-postgres-999`], Labels: { "sandpipe.repo": h, "sandpipe.owner": "999@here" } },
    { Names: [`sandpipe-svc-${h}-redis-998`], Labels: { "sandpipe.repo": h, "sandpipe.owner": "998@here", "sandpipe.expires": new Date(now - 3600_000).toISOString() } },
    { Names: [`sandpipe-svc-${h}-postgres-${process.pid}`], Labels: { "sandpipe.repo": h, "sandpipe.owner": self } },
    { Names: [`sandpipe-svc-${h}-redis-${process.pid}`], Labels: { "sandpipe.repo": h, "sandpipe.owner": self, "sandpipe.expires": new Date(now + 3600_000).toISOString() } },
    { Names: ["sandpipe-svc-zzzzzz-postgres-7"], Labels: { "sandpipe.repo": "zzzzzz", "sandpipe.owner": "7@here" } },
  ]);

/** 建一个有有效格式租约、两个议题当前状态和五类候选 / 非候选文件的 root。 / Build a root with a valid-format lease, two tickets' current states, and candidate / non-candidate files of all five kinds. */
const seeded = (): string => {
  const root = tempDir();
  writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-11-29T08:00:00.000Z", heartbeatAt: "2026-11-29T08:00:30.000Z" });
  saveDeliveryState(root, state());
  saveDeliveryState(root, state({ issue: "259", delivery: C, phase: "ended", phaseResult: "ok" }));
  // 尝试历史：旧交付 B 的（好 JSON，回收）、坏 JSON 的（只按 mtime，回收）、.tmp- 残留（不碰）、当前交付 A 的（过期也不删）。
  // Attempt history: old delivery B's (good JSON, reclaimed), a broken-JSON one (mtime only, reclaimed), a .tmp- leftover (untouched), current delivery A's (kept however old).
  put(root, `.sandcastle/logs/deliveries/258/${B}-1.json`, JSON.stringify(state({ delivery: B })), OLD);
  put(root, ".sandcastle/logs/deliveries/258/258-20261126000000-1.json", "{ 坏 JSON", OLD);
  put(root, ".sandcastle/logs/deliveries/258/.tmp-258-20261125000000-1.json", "{}", OLD);
  utimesSync(join(root, `.sandcastle/logs/deliveries/258/${A}-1.json`), OLD, OLD);
  // 产物：当前交付（过期也不删）、旧交付（删）、14 天内的（不删）、#259 当前交付已结束（过期也不删）、无当前状态的议题（删）、议题目录下的普通文件（不碰）。
  // Artifacts: the current delivery (kept however old), an old one (removed), one within 14 days (kept), #259's ended current delivery (kept), a ticket with no current state (removed), a plain file in a ticket directory (untouched).
  put(root, `.sandcastle/artifacts/258/${A}/1/RESULT.md`, "# ok\n", OLD);
  put(root, `.sandcastle/artifacts/258/${B}/1/RESULT.md`, "# old\n", OLD);
  put(root, ".sandcastle/artifacts/258/258-2026112877777/1/RESULT.md", "# new\n", FRESH);
  put(root, `.sandcastle/artifacts/259/${C}/1/RESULT.md`, "# ok\n", OLD);
  put(root, ".sandcastle/artifacts/260/260-20261101000000/1/RESULT.md", "# x\n", OLD);
  put(root, ".sandcastle/artifacts/258/plain.txt", "x", OLD);
  // 产物候选看的是交付目录自身的 mtime，单独钉一遍。
  // Artifact candidates read the delivery directory's own mtime; pin those separately.
  age(root, `.sandcastle/artifacts/258/${A}`, OLD);
  age(root, `.sandcastle/artifacts/258/${B}`, OLD);
  age(root, ".sandcastle/artifacts/258/258-2026112877777", FRESH);
  age(root, `.sandcastle/artifacts/259/${C}`, OLD);
  age(root, ".sandcastle/artifacts/260/260-20261101000000", OLD);
  // 日志：过期的 .log 和 errors.log.1（删）、新的 .log（不删）、usage.jsonl / *.json（不碰）。
  // Logs: an over-aged .log and errors.log.1 (removed), a fresh .log (kept), usage.jsonl / *.json (untouched).
  put(root, ".sandcastle/logs/implement-12-1.log", "x", OLD);
  put(root, ".sandcastle/logs/gate-9.log", "x", FRESH);
  put(root, ".sandcastle/logs/errors.log", "x", FRESH);
  put(root, ".sandcastle/logs/errors.log.1", "x", OLD);
  put(root, ".sandcastle/logs/usage.jsonl", "x", OLD);
  put(root, ".sandcastle/logs/env.json", "x", OLD);
  // 请求文件：当前交付在跑（不删）、旧交付被新交付取代（新的也删）、找不到交付超 14 天（删）、找不到交付且新（不删）。
  // Request files: the running current delivery (kept), an old delivery superseded by a newer one (removed even fresh), an unknown delivery past 14 days (removed), an unknown fresh one (kept).
  put(root, `.sandcastle/logs/requests/cancel-${A}`, "x", FRESH);
  put(root, `.sandcastle/logs/requests/cancel-${B}`, "x", FRESH);
  put(root, ".sandcastle/logs/requests/cancel-776-20260101000000", "x", OLD);
  put(root, ".sandcastle/logs/requests/cancel-777-20260101000000", "x", FRESH);
  return root;
};

/** 递归列 root 下全部相对路径，跑命令前后各拍一张快照（dry-run 只读的证明）。 / List every relative path under root recursively; snapshot before and after (the proof dry-run is read-only). */
const snapshot = (root: string): string[] => {
  const walk = (rel: string): string[] =>
    readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(rel, e.name)) : [join(rel, e.name)]));
  try {
    return walk("");
  } catch {
    return [];
  }
};

/** 桩掉 console.log，事后用 logged 拼回全文断言。 / Stub console.log; assemble the text afterwards with logged for assertions. */
const spyOnLog = (): { mock: { calls: unknown[][] } } => vi.spyOn(console, "log").mockImplementation(() => {});
/** 桩掉的 console.log 的全部输出拼成一段。 / All output of a stubbed console.log joined into one string. */
const logged = (log: ReturnType<typeof spyOnLog>): string => log.mock.calls.map((c) => c.join(" ")).join("\n");

describe("gcPlan：回收策略（验收标准 1）", () => {
  it("五类候选：超过 14 天且不是当前交付的产物 / 历史、过期日志、被取代或过期请求；14 天内、当前交付、usage.jsonl / *.json / .tmp- / 议题目录普通文件都不在计划里", async () => {
    const plan = await gcPlan(seeded(), deps());
    expect(plan.map((c) => c.target).sort()).toEqual(
      [
        `.sandcastle/artifacts/258/${B}`,
        ".sandcastle/artifacts/260/260-20261101000000",
        ".sandcastle/logs/implement-12-1.log",
        ".sandcastle/logs/errors.log.1",
        `.sandcastle/logs/deliveries/258/${B}-1.json`,
        ".sandcastle/logs/deliveries/258/258-20261126000000-1.json",
        `.sandcastle/logs/requests/cancel-${B}`,
        ".sandcastle/logs/requests/cancel-776-20260101000000",
      ].sort(),
    );
    expect(plan.map((c) => c.kind).sort()).toEqual(["artifact", "artifact", "history", "history", "log", "log", "request", "request"]);
    // 受保护的：14 天内的、当前交付的（产物和历史，即使过期）、数据文件、当前状态 deliveries/<议题>.json。
    // Protected: the within-14-days ones, the current deliveries' (artifacts and history, however old), data files, the current states deliveries/<issue>.json.
    const targets = plan.map((c) => c.target);
    for (const keep of [
      `.sandcastle/artifacts/258/${A}`,
      ".sandcastle/artifacts/258/258-2026112877777",
      `.sandcastle/artifacts/259/${C}`,
      ".sandcastle/artifacts/258/plain.txt",
      ".sandcastle/logs/gate-9.log",
      ".sandcastle/logs/errors.log",
      ".sandcastle/logs/usage.jsonl",
      ".sandcastle/logs/env.json",
      ".sandcastle/logs/run.lock",
      `.sandcastle/logs/deliveries/258/${A}-1.json`,
      ".sandcastle/logs/deliveries/258/.tmp-258-20261125000000-1.json",
      ".sandcastle/logs/deliveries/258.json",
      ".sandcastle/logs/deliveries/259.json",
      `.sandcastle/logs/requests/cancel-${A}`,
      ".sandcastle/logs/requests/cancel-777-20260101000000",
    ]) {
      expect(targets).not.toContain(keep);
    }
  });

  it("无有效租约：本仓库全部容器都进计划；别的仓库和名字不匹配的不进（验收标准 1）", async () => {
    const root = tempDir(); // 没有 run.lock：读不到租约 = 无有效租约
    const plan = await gcPlan(root, { ...deps({ alive: () => false }), run: fakeRun(inspectOut(root)), loadProject: async () => ({ customSandbox: false }) });
    const containers = plan.filter((c) => c.kind === "container");
    expect(containers.map((c) => c.target).sort()).toEqual(["sandcastle-1", "sandcastle-2", "sandcastle-6"]);
    expect(new Set(containers.map((c) => c.reason))).toEqual(new Set(["无有效租约"]));
  });

  it("有效租约：只回收已退出的容器，运行中的不进计划（验收标准 1）", async () => {
    const root = seeded();
    const plan = await gcPlan(root, { ...deps(), run: fakeRun(inspectOut(root)), loadProject: async () => ({ customSandbox: false }) });
    const containers = plan.filter((c) => c.kind === "container");
    expect(containers.map((c) => c.target)).toEqual(["sandcastle-2"]);
    expect(containers[0]?.reason).toBe("有效租约下已退出");
  });

  it("service 候选：无有效租约时别的 owner 的服务容器进计划（过期的另有原因），自己的和别的仓库的不进（验收标准 2）", async () => {
    const root = tempDir(); // 没有 run.lock：读不到租约 = 无有效租约
    const now = Date.now();
    const h = repoHash6(root);
    const plan = await gcPlan(root, {
      ...deps({ alive: () => false }), now,
      run: svcRun(svcOut(h, `${process.pid}@here`, now)),
      loadProject: async () => ({ customSandbox: false }),
    });
    const services = plan.filter((c) => c.kind === "service");
    expect(services.map((c) => c.target).sort()).toEqual([`sandpipe-svc-${h}-postgres-999`, `sandpipe-svc-${h}-redis-998`].sort());
    expect(services.map((c) => c.reason).sort()).toEqual(["已过 sandpipe.expires", "无有效租约"].sort());
  });

  it("service 候选：有效租约时只列已过期的服务容器，别的 owner 的不进（验收标准 2）", async () => {
    const root = seeded();
    const now = Date.now();
    const h = repoHash6(root);
    const plan = await gcPlan(root, {
      ...deps(), now,
      run: svcRun(svcOut(h, `${process.pid}@here`, now)),
      loadProject: async () => ({ customSandbox: false }),
    });
    const services = plan.filter((c) => c.kind === "service");
    expect(services.map((c) => c.target)).toEqual([`sandpipe-svc-${h}-redis-998`]);
    expect(services[0]?.reason).toBe("已过 sandpipe.expires");
  });

  it("loadProject 抛错或 customSandbox：跳过容器（打印一行原因，不进计划、不抛）", async () => {
    const log = spyOnLog();
    const broken = await gcPlan(seeded(), { ...deps(), loadProject: async () => { throw new Error("找不到 sandcastle.config.ts"); } });
    expect(broken.filter((c) => c.kind === "container")).toEqual([]);
    const custom = await gcPlan(seeded(), deps());
    expect(custom.filter((c) => c.kind === "container")).toEqual([]);
    const text = logged(log);
    expect(text).toContain("跳过容器");
  });

  it("podman 列不出容器（ps 失败）：gc 不抛、打印跳过、没有容器候选", async () => {
    const log = spyOnLog();
    const root = seeded();
    const plan = await gcPlan(root, { ...deps(), run: () => ({ ok: false, out: "Cannot connect to Podman" }), loadProject: async () => ({ customSandbox: false }) });
    expect(plan.filter((c) => c.kind === "container")).toEqual([]);
    await expect(gc(["--dry-run"], root, { ...deps(), run: () => ({ ok: false, out: "" }), loadProject: async () => ({ customSandbox: false }) })).resolves.toBeUndefined();
    expect(logged(log)).toContain("跳过容器");
  });

  it("空 root：没有候选", async () => {
    expect(await gcPlan(tempDir(), deps())).toEqual([]);
  });

  it("不连 forge、不加载 main：gc.ts 不 import forge / forges / main（验收标准 1）", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/gc.ts", import.meta.url)), "utf8");
    expect(src).not.toMatch(/from "\.\/(forge|forges\/github|forges\/gitlab|main)\.ts"/);
  });
});

describe("remote 候选（#1256：远端沙箱 gc，验收标准 2 / 3）", () => {
  /** 一条 listOwned 的返回：id 加标签表。 / One listOwned item: an id plus a label table. */
  const owned = (id: string, repo: string, labels: Record<string, string> = {}): unknown => ({ id, labels: { "sandpipe.repo": repo, ...labels } });
  /** 带回收方法的假沙箱工厂（鸭子类型上和 ECS 工厂同形）：listOwned 照表回或照表抛、reclaim 记 id 按表回。 / A fake sandbox factory carrying the reclaim methods (duck-shaped like the ECS factory): listOwned answers or throws per the table, reclaim records ids and answers per it. */
  const reclaimer = (items: unknown[] | Error, answers: (boolean | Error)[] = []): { sandbox: unknown; reclaimed: string[] } => {
    const reclaimed: string[] = [];
    const sandbox = Object.assign(() => { throw 0; }, {
      listOwned: items instanceof Error
        ? async (): Promise<unknown[]> => { throw items; }
        : async (): Promise<unknown[]> => items,
      reclaim: async (id: string): Promise<boolean> => {
        reclaimed.push(id);
        const a = answers[reclaimed.length - 1];
        if (a instanceof Error) throw a;
        return a ?? true;
      },
    });
    return { sandbox, reclaimed };
  };
  const load = (sandbox: unknown): { customSandbox: boolean; sandbox: unknown } => ({ customSandbox: false, sandbox });

  it("只收三个条件都满足的：本仓库标签 + 有 issue 标签 + 交付已 ended；别的仓库、没结束、读不到状态、无 issue 标签、形状不对的都不进（验收标准 2）", async () => {
    const root = seeded();
    const repo = repoLabel(root);
    const { sandbox } = reclaimer([
      owned("arn:ok", repo, { "sandpipe.issue": "259" }),
      owned("arn:running", repo, { "sandpipe.issue": "258" }),
      owned("arn:nostate", repo, { "sandpipe.issue": "999" }),
      owned("arn:other", "zzzzzz", { "sandpipe.issue": "259" }),
      owned("arn:noissue", repo),
      { id: "arn:nolabels" },
      "garbage",
    ]);
    const plan = await gcPlan(root, { ...deps(), loadProject: async () => load(sandbox) });
    const remote = plan.filter((c) => c.kind === "remote");
    expect(remote.map((c) => c.target)).toEqual(["arn:ok"]);
    expect(remote[0]?.reason).toBe("交付已结束");
  });

  it("ended / interrupted（#1159 启动收尾标的可恢复中断，resumeMerging / resumeLand 会接着在沙箱里跑）不进计划；同组 ended / ok 照常进（fail-closed）", async () => {
    const root = tempDir();
    const repo = repoLabel(root);
    saveDeliveryState(root, state({ issue: "270", delivery: "270-20261120000000", phase: "ended", phaseResult: "interrupted" }));
    saveDeliveryState(root, state({ issue: "271", delivery: "271-20261120000000", phase: "ended", phaseResult: "ok" }));
    const { sandbox } = reclaimer([
      owned("arn:interrupted", repo, { "sandpipe.issue": "270" }),
      owned("arn:ok", repo, { "sandpipe.issue": "271" }),
    ]);
    const plan = await gcPlan(root, { ...deps(), loadProject: async () => load(sandbox) });
    expect(plan.filter((c) => c.kind === "remote").map((c) => c.target)).toEqual(["arn:ok"]);
  });

  it("listOwned 抛错：打一行跳过远端沙箱（原因经 redactKnown 脱敏）、不进计划，其余候选照常（验收标准 3）", async () => {
    registerSecret("aws_secret_LIST");
    const log = spyOnLog();
    const { sandbox } = reclaimer(new Error("listing failed with aws_secret_LIST"));
    const plan = await gcPlan(seeded(), { ...deps(), loadProject: async () => load(sandbox) });
    expect(plan.filter((c) => c.kind === "remote")).toEqual([]);
    expect(plan.filter((c) => c.kind === "log").length).toBeGreaterThan(0);
    const text = logged(log);
    expect(text).toContain("跳过远端沙箱");
    expect(text).not.toContain("aws_secret_LIST");
    resetSecretsForTest();
  });

  it("loadProject 读不到：跳过远端沙箱一行（原因经 redactKnown 脱敏），其余各类候选照常进计划（验收标准 3）", async () => {
    registerSecret("aws_secret_CFG");
    const log = spyOnLog();
    const plan = await gcPlan(seeded(), {
      ...deps(),
      loadProject: async () => { throw new Error("config leaked aws_secret_CFG"); },
    });
    expect(plan.filter((c) => c.kind === "remote")).toEqual([]);
    expect(plan.filter((c) => c.kind === "log").length).toBeGreaterThan(0);
    const text = logged(log);
    expect(text).toContain("跳过远端沙箱");
    expect(text).not.toContain("aws_secret_CFG");
    resetSecretsForTest();
  });

  it("工厂没有 listOwned / reclaim（用户自定义沙箱）：静默不出候选、不打跳过行；customSandbox 时容器类照旧跳过（验收标准 2）", async () => {
    const log = spyOnLog();
    const root = seeded();
    const plain = await gcPlan(root, { ...deps(), loadProject: async () => ({ customSandbox: true, sandbox: () => { throw 0; } }) });
    const bare = await gcPlan(root, deps());
    expect(plain.filter((c) => c.kind === "remote")).toEqual([]);
    expect(bare.filter((c) => c.kind === "remote")).toEqual([]);
    const text = logged(log);
    expect(text).not.toContain("跳过远端沙箱");
    expect(text).toContain("跳过容器");
  });

  it("gc --dry-run 不调 reclaim；真实运行对每个候选调 reclaim，false / 抛错算没删掉、不中断其余（验收标准 2 / 3）", async () => {
    const root = tempDir();
    const repo = repoLabel(root);
    for (const issue of ["259", "260", "261"]) {
      saveDeliveryState(root, state({ issue, delivery: `${issue}-20261120000000`, phase: "ended", phaseResult: "ok" }));
    }
    const items = [owned("arn:a", repo, { "sandpipe.issue": "259" }), owned("arn:b", repo, { "sandpipe.issue": "260" }), owned("arn:c", repo, { "sandpipe.issue": "261" })];
    const log = spyOnLog();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dry = reclaimer(items);
    await gc(["--dry-run"], root, { ...deps(), loadProject: async () => load(dry.sandbox) });
    expect(dry.reclaimed).toEqual([]);
    const real = reclaimer(items, [true, false, new Error("throttled")]);
    await gc([], root, { ...deps(), loadProject: async () => load(real.sandbox) });
    expect(real.reclaimed).toEqual(["arn:a", "arn:b", "arn:c"]);
    expect(logged(log)).toContain("已清理 1/3");
    const warned = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(warned).toContain("arn:b");
    expect(warned).toContain("arn:c");
  });

  // 端到端（#1257，按 decided 评论收窄成两组各跑一轮：一个项目只配一个沙箱工厂，gc 每次只读一个）：ECS 组用假
  // reclaimer、Daytona 组用真 daytonaSandbox 工厂（注入假 SDK、密钥 stubEnv 假值），数据相同、id 前缀不同——
  // 交付已 ended 的、仍在 running 的、读不到交付状态的，混进别的仓库和没有 issue 标签的候选。每组 dry-run 只列出
  // ended 那一项且不调 reclaim / delete，真实运行只对它调一次、其余候选一个不碰，打印「已清理 1/1 项。」。
  // End-to-end (#1257, narrowed per the decided comment into two groups of one round each: a project configures one
  // sandbox factory and gc reads one at a time): the ECS group uses the fake reclaimer, the Daytona group the real
  // daytonaSandbox factory (fake SDK injected, the key stubbed to a fake value), same data with different id prefixes —
  // an ended delivery, a running one, an unreadable delivery state, mixed with another repo's and a no-issue-label
  // candidate. Each group's dry-run lists only the ended one without calling reclaim / delete; a real run calls it for
  // that one only, touches none of the rest, and prints 「已清理 1/1 项。」.
  it("端到端（#1257）：ECS 与 Daytona 各走 dry-run 和真实运行，都只回收本组交付已 ended 的那一项，其余候选不碰", async () => {
    const root = tempDir();
    const repo = repoLabel(root);
    saveDeliveryState(root, state({ issue: "270", delivery: "270-20261120000000", phase: "ended", phaseResult: "ok" }));
    saveDeliveryState(root, state({ issue: "271", delivery: "271-20261120000000", phase: "gate", phaseResult: "running" }));
    // 候选五种：ended（该回收）、running、读不到交付状态、别的仓库、没有 issue 标签。 / Five candidates: ended (reclaim), running, an unreadable delivery state, another repo's, no issue label.
    const items = (prefix: string): unknown[] => [
      owned(`${prefix}:ended`, repo, { "sandpipe.issue": "270" }),
      owned(`${prefix}:running`, repo, { "sandpipe.issue": "271" }),
      owned(`${prefix}:nostate`, repo, { "sandpipe.issue": "999" }),
      owned(`${prefix}:other`, "zzzzzz", { "sandpipe.issue": "270" }),
      owned(`${prefix}:noissue`, repo),
    ];
    const log = spyOnLog();
    // 每次 gc 只看这一次调用新增的输出（log 是累计的，不切片的话后一组的断言会被前一组的输出蒙混过去）。
    // Look only at the output each gc call adds (log accumulates; without slicing, a later group's assertion could pass on an earlier group's output).
    const gcOutput = async (args: string[], sandbox: unknown): Promise<string> => {
      const before = log.mock.calls.length;
      await gc(args, root, { ...deps(), loadProject: async () => load(sandbox) });
      return log.mock.calls.slice(before).map((c) => c.join(" ")).join("\n");
    };
    const onlyEnded = (text: string, prefix: string): void => {
      expect(text).toContain(`远端沙箱  ${prefix}:ended  交付已结束`);
      for (const rest of ["running", "nostate", "other", "noissue"]) expect(text).not.toContain(`${prefix}:${rest}`);
    };
    // ECS 组：假 reclaimer。 / The ECS group: the fake reclaimer.
    const ecsDry = reclaimer(items("ecs"));
    onlyEnded(await gcOutput(["--dry-run"], ecsDry.sandbox), "ecs");
    expect(ecsDry.reclaimed).toEqual([]);
    const ecsReal = reclaimer(items("ecs"));
    expect(await gcOutput([], ecsReal.sandbox)).toContain("已清理 1/1 项。");
    expect(ecsReal.reclaimed).toEqual(["ecs:ended"]);
    // Daytona 组：真 daytonaSandbox 工厂，list 走注入的假 SDK（异步生成器），delete 记 id。 / The Daytona group: the real daytonaSandbox factory, list through the injected fake SDK (async generator), delete recording ids.
    const fakeListSdk = (entries: { id: string; labels?: Record<string, string> }[], deleted: string[]) => ({
      Image: { fromDockerfile: (p: string) => ({ dockerfile: p }) },
      Daytona: class {
        list() {
          return (async function* () {
            yield* entries;
          })();
        }
        async delete(s: { id: string }) {
          deleted.push(s.id);
        }
      },
    });
    vi.stubEnv("DAYTONA_API_KEY", "fake");
    const dtItems = items("dt") as { id: string; labels?: Record<string, string> }[];
    const dtDeleted: string[] = [];
    const dtFactory = await daytonaSandbox({}, { sdk: fakeListSdk(dtItems, dtDeleted), root });
    onlyEnded(await gcOutput(["--dry-run"], dtFactory), "dt");
    expect(dtDeleted).toEqual([]);
    const dtRealDeleted: string[] = [];
    const dtReal = await daytonaSandbox({}, { sdk: fakeListSdk(dtItems, dtRealDeleted), root });
    expect(await gcOutput([], dtReal)).toContain("已清理 1/1 项。");
    expect(dtRealDeleted).toEqual(["dt:ended"]);
  });

  it("英文文案：reason 与跳过行都是英文（setTermLanguage en）（验收标准 3）", async () => {
    setTermLanguage("en", {});
    const root = seeded();
    const repo = repoLabel(root);
    const log = spyOnLog();
    const { sandbox: bad } = reclaimer(new Error("listing failed"));
    await gcPlan(root, { ...deps(), loadProject: async () => load(bad) });
    const broken = await gcPlan(root, { ...deps(), loadProject: async () => { throw new Error("unreadable"); } });
    expect(broken.filter((c) => c.kind === "remote")).toEqual([]);
    const { sandbox } = reclaimer([owned("arn:ok", repo, { "sandpipe.issue": "259" })]);
    const plan = await gcPlan(root, { ...deps(), loadProject: async () => load(sandbox) });
    expect(plan.find((c) => c.kind === "remote")?.reason).toBe("delivery ended");
    const text = logged(log);
    expect(text).toContain("Skipping remote sandboxes");
    expect(text).not.toContain("跳过");
  });
});

describe("dry-run 与真实运行一致（验收标准 2）", () => {
  it("同一 now 下 gcPlan 的 target 与 applyPlan 返回值相同，真删后这些路径不存在", async () => {
    const root = seeded();
    const now = Date.now();
    const d = { ...deps(), run: fakeRun(inspectOut(root)), loadProject: async () => ({ customSandbox: false }) };
    const plan = await gcPlan(root, { ...d, now });
    const removed = await applyPlan(root, plan, d);
    expect(removed.sort()).toEqual(plan.map((c) => c.target).sort());
    for (const c of plan) {
      if (c.kind === "container") continue; // 容器走假 podman，本地本就没有
      expect(existsSync(join(root, c.target))).toBe(false);
    }
  });

  it("gc --dry-run：前后 snapshot 相同、假 Run 没收到 rm、输出列出候选（验收标准 2）", async () => {
    const root = seeded();
    const rms: string[][] = [];
    const before = snapshot(root);
    const log = spyOnLog();
    await gc(["--dry-run"], root, { ...deps(), run: fakeRun(inspectOut(root), rms), loadProject: async () => ({ customSandbox: false }) });
    expect(snapshot(root)).toEqual(before);
    expect(rms).toEqual([]);
    const text = logged(log);
    expect(text).toContain(".sandcastle/logs/implement-12-1.log");
    expect(text).toContain("sandcastle-2");
    expect(text).not.toContain("无有效租约"); // 有效租约下 reason 是「有效租约下已退出」
  });

  it("gc --dry-run：服务容器只列不删，假 Run 没收到 rm（验收标准 2）", async () => {
    const root = tempDir();
    const now = Date.now();
    const h = repoHash6(root);
    const rms: string[][] = [];
    const log = spyOnLog();
    await gc(["--dry-run"], root, {
      ...deps({ alive: () => false }), now,
      run: svcRun(svcOut(h, `${process.pid}@here`, now), rms),
      loadProject: async () => ({ customSandbox: false }),
    });
    expect(rms).toEqual([]);
    const text = logged(log);
    expect(text).toContain(`sandpipe-svc-${h}-postgres-999`);
    expect(text).toContain("服务容器");
  });

  it("gc 真实运行：服务容器走 podman rm -f -v、打印清理数（验收标准 2）", async () => {
    const root = tempDir();
    const now = Date.now();
    const h = repoHash6(root);
    const rms: string[][] = [];
    const log = spyOnLog();
    await gc([], root, {
      ...deps({ alive: () => false }), now,
      run: svcRun(svcOut(h, `${process.pid}@here`, now), rms),
      loadProject: async () => ({ customSandbox: false }),
    });
    expect(rms.map((argv) => argv.join(" ")).sort()).toEqual([`rm -f -v sandpipe-svc-${h}-postgres-999`, `rm -f -v sandpipe-svc-${h}-redis-998`].sort());
    expect(logged(log)).toContain("已清理 2/2");
  });

  it("gc 真实运行：容器走 podman rm -f -v、文件真删、当前交付和数据文件保留、打印清理数（验收标准 2）", async () => {
    const root = seeded();
    const rms: string[][] = [];
    const log = spyOnLog();
    await gc([], root, { ...deps({ alive: () => false }), run: fakeRun(inspectOut(root), rms), loadProject: async () => ({ customSandbox: false }) });
    expect(rms.map((argv) => argv.join(" ")).sort()).toEqual(["rm -f -v sandcastle-1", "rm -f -v sandcastle-2", "rm -f -v sandcastle-6"].sort());
    for (const gone of [".sandcastle/logs/implement-12-1.log", ".sandcastle/logs/errors.log.1", `.sandcastle/artifacts/258/${B}`, `.sandcastle/logs/deliveries/258/${B}-1.json`, `.sandcastle/logs/requests/cancel-${B}`]) {
      expect(existsSync(join(root, gone))).toBe(false);
    }
    for (const keep of [`.sandcastle/artifacts/258/${A}`, `.sandcastle/artifacts/259/${C}`, ".sandcastle/logs/usage.jsonl", ".sandcastle/logs/errors.log", ".sandcastle/logs/deliveries/258.json", `.sandcastle/logs/deliveries/258/${A}-1.json`]) {
      expect(existsSync(join(root, keep))).toBe(true);
    }
    expect(logged(log)).toContain("已清理 11/11");
  });

  it("没有候选时只提示、退出码 0（不抛）", async () => {
    const log = spyOnLog();
    await gc(["--dry-run"], tempDir(), deps());
    expect(logged(log)).toContain("没有可回收");
    expect(process.exitCode ?? 0).toBe(0);
  });
});

describe("英文文案", () => {
  it("reason 和命令输出都有英文（setTermLanguage en）", async () => {
    setTermLanguage("en", {});
    const root = tempDir();
    const d = { hostname: "here", lease: { alive: () => false, procStart: () => "111" }, run: fakeRun(inspectOut(root)), loadProject: async () => ({ customSandbox: false }) };
    const plan = await gcPlan(root, d);
    expect(plan.find((c) => c.kind === "container")?.reason).toBe("no valid lease");
    const log = spyOnLog();
    await gc(["--dry-run"], root, d);
    const text = logged(log);
    expect(text).toContain("gc candidates");
    expect(text).not.toContain("exited under a valid lease"); // 无租约时 reason 是 no valid lease
  });
});
