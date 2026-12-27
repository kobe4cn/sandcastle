// 运维命令（S10b，#279 的只读 status / runs / inspect、S10c，#280 的 cancel）：summarize 从租约、当前交付状态、
// 尝试历史、events.jsonl 汇总出结构化结果，三个只读命令只做格式化；所有读文件失败一律按「没有」，只读命令
// 不写任何文件、不连 forge（inspect 例外：配了 artifacts.s3 时尽力读配置、先从 S3 镜像补下载产物再校验，
// #328）。cancel（幂等）只有一种结果写请求文件，其余只提示。
// Ops commands (the read-only status / runs / inspect of S10b #279, and cancel from S10c #280): summarize turns the
// lease, the current delivery states, the attempt history and events.jsonl into a structured result the three
// read-only commands only format; every file-read failure counts as "none", the read-only commands write nothing and
// contact no forge (inspect excepted: with artifacts.s3 set it reads the config best-effort, backfills artifacts from
// the S3 mirror before verifying, #328). cancel (idempotent) writes the request file for one outcome only and
// otherwise only notes.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildManifest, localArtifactStore } from "../src/artifacts.ts";
import { appendEvent, EVENTS_FILE, EXTERNAL_QUOTA_REASON, type FailureEvent } from "../src/events.ts";
import { appendMerge, writeMetrics } from "../src/metrics.ts";
import { DELIVERIES_DIR, readDeliveryState, saveDeliveryState, writeJsonAtomic, type DeliveryState } from "../src/delivery-state.ts";
import { writeLease } from "../src/lease.ts";
import { runLockPath } from "../src/lifecycle.ts";
import { artifactChecks, CANCEL_REQUESTS_DIR, cancel, cancelDecision, envLine, inspect, nextActions, readEvents, requestCancel, requestDecision, requestRetryResume, resume, retry, runs, status, summarize } from "../src/ops.ts";
import { loadOrCreateKey, signBytes } from "../src/signing.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-ops-"));
  dirs.push(d);
  return d;
};

beforeEach(() => {
  setTermLanguage("zh", {});
});
afterEach(() => {
  setTermLanguage("zh", {});
  vi.restoreAllMocks();
  // inspect 会设 process.exitCode，测完还原，别影响 vitest 自己的退出码。 / inspect sets process.exitCode; restore it so vitest's own exit code is unaffected.
  process.exitCode = 0;
});

/** 注入的租约探测：host 是 here、pid 活着、procStart 对得上、本机标识取不到（可按用例覆盖）。 / Injected lease probes: host "here", a live pid, a matching procStart, no machine identity (overridable per case). */
const deps = (over: { alive?: (pid: number) => boolean; procStart?: (pid: number) => string | undefined; machineId?: () => string | undefined } = {}) => ({
  hostname: "here",
  machineId: over.machineId ?? (() => undefined),
  lease: { alive: over.alive ?? (() => true), procStart: over.procStart ?? (() => "111") },
});

/** 注入的当前时刻（2026-11-29T12:00Z，种子数据都在这天）：24 小时窗口和当天 token 都相对它算。 / The injected now (2026-11-29T12:00Z; the seed's data is all this day): the 24-hour window and today's tokens count relative to it. */
const NOW = new Date("2026-11-29T12:00:00.000Z");

/** 建一个有租约、两个议题当前状态、三份尝试历史、四条事件和一份通过校验的产物清单的 root。 / Build a root with a lease, two tickets' current state, three attempt-history files, four events and one verifying artifact manifest. */
const seeded = (): string => {
  const root = tempDir();
  writeLease(runLockPath(root), { pid: 333, host: "here", procStart: "111", startedAt: "2026-11-29T08:00:00.000Z", heartbeatAt: "2026-11-29T08:00:30.000Z" });
  // 产物清单先建好（目录 + 文件 + manifest），交付状态里引用它的路径。
  // The manifest first (directory + file + manifest); the delivery state references its path.
  const store = localArtifactStore(root);
  const dir = store.dir("258", "258-20261129040735", 2);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "RESULT.md"), "# ok\n");
  store.writeManifest(dir, buildManifest(dir, { issue: "258", delivery: "258-20261129040735", attempt: 2, createdAt: "2026-11-29T04:09:00.000Z" }));
  const base: DeliveryState = {
    repo: root,
    issue: "258",
    delivery: "258-20261129040735",
    attempt: 2,
    phase: "gate",
    phaseResult: "running",
    attempts: 2,
    baseSha: "b".repeat(40),
    headSha: "a".repeat(40),
    // owner 写成当前租约的持有者（leaseOwner = here:333:111）：#1160 起 status 会拿租约判遗留，没写 owner 的
    // 记录会被当成上一任控制器留下的（#1159 同一口径），种子里这张要照旧算在跑就得写上。
    // owner records the current lease's holder (leaseOwner = here:333:111): since #1160 status judges staleness with
    // the lease, and a record without an owner reads as left by the previous controller (same rule as #1159), this
    // seed's ticket must carry it to keep counting as running.
    resource: { providerId: "podman", owner: "here:333:111", heartbeatAt: "2026-11-29T08:00:30.000Z" },
    artifacts: [{ manifestPath: join(dir, "manifest.json"), sha: "f".repeat(64) }],
  };
  saveDeliveryState(root, { ...base, attempt: 1, attempts: 1, phaseResult: "failed", artifacts: undefined });
  saveDeliveryState(root, base);
  const events: FailureEvent[] = [
    { at: "2026-11-29T04:08:00.000Z", issue: "258", delivery: "258-20261129040735", attempt: 1, phase: "gate", class: "code", reason: "test or assertion failure" },
    { at: "2026-11-29T04:09:30.000Z", issue: "258", delivery: "258-20261129040735", attempt: 2, phase: "gate", class: "resource", reason: "resources limit line" },
    { at: "2026-11-29T04:09:40.000Z", issue: "258", delivery: "258-20261129040735", phase: "gate", class: "policy", reason: "policy blocking (runPolicy enforce)" },
    { at: "2026-11-29T04:09:50.000Z", phase: "start", class: "policy", reason: "policy blocking (runPolicy enforce)" },
  ];
  for (const ev of events) appendEvent(ev, root);
  saveDeliveryState(root, { ...base, issue: "259", delivery: "259-20261129040800", phase: "ended", phaseResult: "ok", artifacts: undefined });
  // #396 全局视图的数据：控制进程写的指标快照（队列 #300、#301，截至 11:00）、一条 24 小时内的合并记录、
  // 一条和注入 now 同一时刻的用量（当天 token = 100+200+5000+50 = 5350）。
  // The data for #396's global view: the control process's metrics snapshot (queue #300, #301, as of 11:00), one merge
  // record within 24 hours, and one usage line at the injected now's moment (today's tokens = 100+200+5000+50 = 5350).
  writeMetrics(root, {
    at: "2026-11-29T11:00:00.000Z",
    running: [{ issue: "258", phase: "gate" }],
    queued: ["300", "301"],
    merged24h: 1,
    stuck: 1,
    failuresByClass: { code: 2 },
    avgTicketMs: 28 * 3_600_000,
    tokensToday: 5350,
  });
  // 合并记录挂在没有在跑交付的议题号上：挂在 258 会命中 #854 的兜底（记录晚于交付开工时刻），258 就不再算在跑。
  // The merge record attaches to a ticket with no live delivery: on 258 it would hit #854's fallback (the record postdates the delivery's start) and 258 would leave running.
  appendMerge(root, { issue: "260", pr: "88", at: "2026-11-29T06:00:00.000Z" });
  writeFileSync(join(root, ".sandcastle/logs/usage.jsonl"), `${JSON.stringify({ at: "2026-11-29T12:00:00.000Z", issue: "396", phase: "implement", run: "r1", profile: "p", model: "m", sessions: 1, input: 100, cacheCreation: 200, cacheRead: 5000, output: 50, peak: 5300 })}\n`);
  return root;
};

/** seeded root 里 2 号尝试的清单路径。 / The seeded root's attempt-2 manifest path. */
const SEEDED_MANIFEST = join(".sandcastle", "artifacts", "258", "258-20261129040735", "2", "manifest.json");
/**
 * 建一个签了名的 seeded root（#410，#375 决定 1A）：密钥目录用临时目录注入（不写真的 ~/.config），给 2 号尝试的
 * 清单原始字节签名，sig / publicKey 记进交付状态的 artifacts（照 collectBrowserCheck 落盘的口径）。
 * Build a signed seeded root (#410, #375's decision 1A): the key directory is an injected temp directory (the real
 * ~/.config is never written), the attempt-2 manifest's raw bytes are signed, and sig / publicKey go into the
 * delivery state's artifacts (the same shape collectBrowserCheck persists).
 */
const signedRoot = (): string => {
  const root = seeded();
  const manifestPath = join(root, SEEDED_MANIFEST);
  const { privateKey, publicKeyPem } = loadOrCreateKey(join(tempDir(), "signing"));
  const state = readDeliveryState(root, "258")!;
  saveDeliveryState(root, {
    ...state,
    artifacts: [{ manifestPath, sha: state.artifacts![0].sha, sig: signBytes(readFileSync(manifestPath), privateKey), publicKey: publicKeyPem }],
  });
  return root;
};

/**
 * #1160 的遗留夹具：往 root 加一张 owner 记着上一任控制器（旧 pid / 旧 procStart）、phaseResult 还是 running 的
 * 交付 #261，外加一条旧控制器死时留下的 interrupt 事件；快照的排队里也排上 #261（新控制器不知道旧记录）。
 * The #1160 stale fixture: adds to root a delivery #261 whose owner records the previous controller (old pid / old
 * procStart) with phaseResult still running, plus the interrupt event left when that controller died; the snapshot's
 * queue lists #261 too (the new controller doesn't know the old record).
 */
const withStale261 = (root: string): string => {
  saveDeliveryState(root, {
    repo: root,
    issue: "261",
    delivery: "261-20261129040700",
    attempt: 1,
    attempts: 1,
    phase: "gate",
    phaseResult: "running",
    baseSha: "b".repeat(40),
    headSha: "a".repeat(40),
    resource: { providerId: "podman", owner: "here:444:999", heartbeatAt: "2026-11-29T04:06:00.000Z" },
  });
  appendEvent({ at: "2026-11-29T04:07:00.000Z", issue: "261", delivery: "261-20261129040700", phase: "interrupt", class: "cancelled", reason: "interrupt signal", evidence: "SIGTERM" }, root);
  writeMetrics(root, {
    at: "2026-11-29T11:00:00.000Z",
    running: [{ issue: "258", phase: "gate" }],
    queued: ["261", "300", "301"],
    merged24h: 1,
    stuck: 1,
    failuresByClass: { code: 2 },
    tokensToday: 5350,
  });
  return root;
};

/** 递归列 root 下全部相对路径，跑命令前后各拍一张快照（只读命令和 cancel 共用）。 / List every relative path under root recursively; snapshot before and after running the commands (shared by the read-only commands and cancel). */
const snapshot = (root: string): string[] => {
  const walk = (rel: string): string[] =>
    readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(rel, e.name)) : [join(rel, e.name)]));
  try {
    return walk("");
  } catch {
    return [];
  }
};
/** 跑一个命令并收走 console 输出（不打进测试输出）。 / Run one command, capturing its console output. */
const run = (fn: (args: string[]) => void, args: string[]): string => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  fn(args);
  return log.mock.calls.map((c) => c.join(" ")).join("\n");
};
/** 跑一个 async 命令并收走 console 输出（inspect 现在是 async，要等动态读配置和补下载完再断言）。 / Run one async command, capturing its console output (inspect is async now — wait for the dynamic config read and the backfill before asserting). */
const runA = async (fn: (args: string[]) => Promise<void>, args: string[]): Promise<string> => {
  // vitest 4 里重复 vi.spyOn 不清调用记录，同一个 it 里跑两次时先 mockClear，行为与 v3 一致。
  // In vitest 4 re-spying keeps old calls; mockClear first so a second run inside one it behaves like v3.
  const log = vi.spyOn(console, "log").mockClear().mockImplementation(() => {});
  await fn(args);
  return log.mock.calls.map((c) => c.join(" ")).join("\n");
};
/** 抛错的 loadProject：注入它，避免读到本仓库真实的 .sandcastle 配置。 / A throwing loadProject: injected so this repo's real .sandcastle config is never read. */
const noConfig = async (): Promise<never> => {
  throw new Error("no project config in tests");
};

describe("summarize", () => {
  it("租约、当前每个议题状态、按时间排的历史、每行带最后失败类别；事件照读（验收标准 2）", () => {
    const root = seeded();
    const s = summarize(root, deps());
    expect(s.lease.lease).toMatchObject({ pid: 333, host: "here" });
    expect(s.lease.valid).toBe(true);
    expect(s.current.map((c) => [c.issue, c.delivery, c.attempt, c.phase, c.phaseResult])).toEqual([
      ["258", "258-20261129040735", 2, "gate", "running"],
      ["259", "259-20261129040800", 2, "ended", "ok"],
    ]);
    expect(s.history.map((r) => [r.state.issue, r.state.delivery, r.state.attempt, r.state.phaseResult])).toEqual([
      ["258", "258-20261129040735", 1, "failed"],
      ["258", "258-20261129040735", 2, "running"],
      ["259", "259-20261129040800", 2, "ok"],
    ]);
    // 每行的最后失败类别只看这次尝试的事件；没带尝试号的事件不挂在具体尝试上（inspect 里按交付整段看）。
    // A row's last failure class looks only at that attempt's events; one without an attempt number attaches to no row (inspect shows the whole delivery's).
    expect(s.history[0]?.lastFailureClass).toBe("code");
    expect(s.history[1]?.lastFailureClass).toBe("resource");
    expect(s.history[2]?.lastFailureClass).toBeUndefined();
    expect(s.events).toHaveLength(4);
  });

  it("租约无效（pid 死了）：valid false，照旧带出 pid / host / 心跳", () => {
    const s = summarize(seeded(), deps({ alive: () => false }));
    expect(s.lease.valid).toBe(false);
    expect(s.lease.lease?.heartbeatAt).toBe("2026-11-29T08:00:30.000Z");
  });

  it("本地文件全缺：租约没有、状态和历史为空、事件为空、指标各项为空或 0，全部按「没有」（验收标准 2）", () => {
    const s = summarize(tempDir(), { ...deps(), now: () => NOW });
    expect(s).toEqual({
      lease: { lease: null, valid: false },
      current: [],
      history: [],
      events: [],
      metrics: { at: NOW.toISOString(), running: [], queued: [], merged24h: 0, stuck: 0, failuresByClass: {}, avgTicketMs: undefined, tokensToday: 0 },
      snapshotAt: null,
      otherHost: false,
    });
  });

  it("JSON 损坏：坏的事件行、坏的历史文件都跳过，好的照读（验收标准 2）", () => {
    const root = seeded();
    // 追两行坏的、一行好的和两条结构不对的事件进 events.jsonl；再放一份坏的历史文件。
    // Append two broken lines, one good one and two malformed events to events.jsonl; drop in one broken history file too.
    const file = join(root, EVENTS_FILE);
    writeFileSync(file, `${readFileSync(file, "utf8")}{ 坏的 JSON\nnot json\n{"at":"2026-11-29T05:00:00.000Z","phase":"gate","class":"code","reason":"later"}\n` +
      // 缺 reason、class 不在八类里：结构不对的事件也跳过。 / Missing reason, a class outside the eight: malformed events are skipped too.
      `{"at":"2026-11-29T05:01:00.000Z","phase":"gate","class":"code"}\n{"at":"2026-11-29T05:02:00.000Z","phase":"gate","class":"oops","reason":"x"}\n` +
      // 可选字段类型不对（exitCode 是字符串、evidence 是数字、artifacts 不是数组 / 项缺 sha）：整行跳过。
      // Mistyped optional fields (string exitCode, numeric evidence, non-array artifacts / an item missing sha): the whole line is skipped.
      `{"at":"2026-11-29T05:03:00.000Z","phase":"gate","class":"code","reason":"x","exitCode":"<script>alert(1)</script>"}\n` +
      `{"at":"2026-11-29T05:04:00.000Z","phase":"gate","class":"code","reason":"x","evidence":3}\n` +
      `{"at":"2026-11-29T05:05:00.000Z","phase":"gate","class":"code","reason":"x","artifacts":"m.json"}\n` +
      `{"at":"2026-11-29T05:06:00.000Z","phase":"gate","class":"code","reason":"x","artifacts":[{"manifestPath":"m.json"}]}\n`);
    writeFileSync(join(root, ".sandcastle/logs/deliveries/258/258-20261129040736-9.json"), "{ 坏的 JSON");
    const s = summarize(root, deps());
    expect(s.events.map((e) => e.at)).toEqual(["2026-11-29T04:08:00.000Z", "2026-11-29T04:09:30.000Z", "2026-11-29T04:09:40.000Z", "2026-11-29T04:09:50.000Z", "2026-11-29T05:00:00.000Z"]);
    expect(s.history).toHaveLength(3);
    expect(readEvents(root)).toHaveLength(5);
    expect(readEvents(tempDir())).toEqual([]);
  });
});

describe("status / runs / inspect（只读命令）", () => {
  it("status：租约一行、每个议题当前的交付 / 尝试 / 阶段 / 结果，文案注明本地视角（验收标准 2）", () => {
    const root = seeded();
    const out = run((a) => status(a, root), []);
    expect(out).toContain("本地视角");
    expect(out).toContain("pid 333");
    expect(out).toContain("here");
    expect(out).toContain("2026-11-29T08:00:30.000Z");
    expect(out).toContain("#258");
    expect(out).toContain("258-20261129040735");
    expect(out).toContain("gate");
    expect(out).toContain("running");
    expect(out).toContain("#259");
  });

  it("status 全局视图：在跑的议题和阶段、排队（截至快照时刻）、24 小时合并 / stuck、失败分布（类别中文）、平均耗时、当天 token，租约标「本机」（验收标准 1）", () => {
    const root = seeded();
    // 种子四条事件没有 notify: stuck，补一条 24 小时内的 stuck（#258 的 land 阶段）让 stuck 计 1、code 计 2。
    // The seed's four events carry no notify: stuck; add one within 24 hours (#258's land phase) so stuck counts 1 and code 2.
    appendEvent({ at: "2026-11-29T05:00:00.000Z", issue: "258", phase: "land", class: "code", reason: "test or assertion failure", notify: "stuck" }, root);
    // #259 已结束：把状态文件 mtime 设进 24 小时窗口，平均耗时 = 12:00 - 04:08 = 7h52m = 472.0 分钟。
    // #259 has ended: set its state file's mtime inside the 24-hour window — average duration = 12:00 - 04:08 = 7h52m = 472.0 minutes.
    utimesSync(join(root, DELIVERIES_DIR, "259.json"), NOW, NOW);
    const out = run((a) => status(a, root, { ...deps(), now: () => NOW }), []);
    expect(out).toContain("全局视图");
    expect(out).toContain("在跑 1 张：#258 gate");
    // 队列读控制进程写的指标快照，注明「截至」；快照里排了 #300、#301。
    // The queue reads the control process's metrics snapshot with the as-of moment; the snapshot queues #300, #301.
    expect(out).toContain("排队（截至 2026-11-29T11:00:00.000Z）：#300、#301");
    expect(out).toContain("最近 24 小时：合并 1 张、stuck 1 张");
    // 失败分布按类别计数、类别经 classText 显示中文：种子的 code 1 / resource 1 / policy 2 加补的那条 code。
    // The failure distribution counts by class, classes shown in Chinese via classText: the seed's code 1 / resource 1 / policy 2 plus the appended code.
    expect(out).toContain("代码或断言失败: 2");
    expect(out).toContain("资源超限: 1");
    expect(out).toContain("策略阻断: 2");
    expect(out).toContain("平均耗时：472.0 分钟");
    expect(out).toContain("当天 token：5350");
    // 种子的快照不带 quota：不出额度行（验收标准 1）。 / The seeded snapshot carries no quota: no quota line (AC 1).
    expect(out).not.toContain("forge 额度");
    // 租约 host 就是注入的本机名：标「本机」、不标「其他机器」。 / The lease's host is the injected local name: marked "this machine", not "another".
    expect(out).toContain("@ here (本机");
    expect(out).not.toContain("其他机器");
  });

  it("status 全局视图带 forge 额度：逐项 remaining/limit、最早重置时刻取全部项的最小 reset（验收标准 1，#870）", () => {
    const root = seeded();
    // 重写快照带上 quota（#869 写进快照的字段）：三项额度，search 的 reset 最早。 / Rewrite the snapshot with quota
    // (the #869 field): three entries, search's reset earliest.
    writeMetrics(root, {
      at: "2026-11-29T11:00:00.000Z",
      running: [{ issue: "258", phase: "gate" }],
      queued: ["300", "301"],
      merged24h: 1,
      stuck: 1,
      failuresByClass: { code: 2 },
      avgTicketMs: 28 * 3_600_000,
      tokensToday: 5350,
      // reset 彼此拉开几十分钟（HH:MM 是分钟粒度，只差几秒测不出「取最小」），最早的是最后一项 search。
      // Resets are tens of minutes apart (HH:MM is minute-granular; seconds apart can't detect "take the smallest"),
      // the earliest being the last entry, search.
      quota: [
        { resource: "core", remaining: 4950, limit: 5000, reset: 1790003600 },
        { resource: "graphql", remaining: 3162, limit: 5000, reset: 1790001800 },
        { resource: "search", remaining: 2, limit: 30, reset: 1790000000 },
      ],
    });
    const out = run((a) => status(a, root, { ...deps(), now: () => NOW }), []);
    expect(out).toContain("forge 额度：core 4950/5000、graphql 3162/5000、search 2/30");
    // 最早重置取全部项（不只低额度项）里最小的 reset，HH:MM 按本地时区现算（vitest 没固定 TZ）。
    // The earliest reset takes the smallest across all entries (not only the low ones); HH:MM computed in local time (vitest pins no TZ).
    const earliest = new Date(1790000000 * 1000);
    const hhmm = `${String(earliest.getHours()).padStart(2, "0")}:${String(earliest.getMinutes()).padStart(2, "0")}`;
    expect(out).toContain(`（最早 ${hhmm} 重置）`);
  });

  it("快照的 quota 是空数组：和缺省一样不出额度行（验收标准 1，#870）", () => {
    const root = seeded();
    writeMetrics(root, {
      at: "2026-11-29T11:00:00.000Z",
      running: [{ issue: "258", phase: "gate" }],
      queued: ["300", "301"],
      merged24h: 1,
      stuck: 1,
      failuresByClass: { code: 2 },
      tokensToday: 5350,
      quota: [],
    });
    expect(run((a) => status(a, root, { ...deps(), now: () => NOW }), [])).not.toContain("forge 额度");
  });

  it("status --json 原样带出快照里的 quota（验收标准 1，#870）", () => {
    const root = seeded();
    writeMetrics(root, {
      at: "2026-11-29T11:00:00.000Z",
      running: [{ issue: "258", phase: "gate" }],
      queued: ["300", "301"],
      merged24h: 1,
      stuck: 1,
      failuresByClass: { code: 2 },
      tokensToday: 5350,
      quota: [
        { resource: "core", remaining: 4950, limit: 5000, reset: 1790000030 },
        { resource: "graphql", remaining: 3162, limit: 5000, reset: 1790000060 },
        { resource: "search", remaining: 2, limit: 30, reset: 1790000000 },
      ],
    });
    const json = run((a) => status(a, root, { ...deps(), now: () => NOW }), ["--json"]);
    expect((JSON.parse(json) as Record<string, unknown>).quota).toEqual([
      { resource: "core", remaining: 4950, limit: 5000, reset: 1790000030 },
      { resource: "graphql", remaining: 3162, limit: 5000, reset: 1790000060 },
      { resource: "search", remaining: 2, limit: 30, reset: 1790000000 },
    ]);
  });

  it("注入的租约 host 不是本机（云上的机器看）：标明「其他机器 <host>」（验收标准 1，#374 代拍板第 2 条）", () => {
    const root = seeded();
    const out = run((a) => status(a, root, { ...deps(), hostname: "elsewhere", now: () => NOW }), []);
    expect(out).toContain("其他机器 here");
    expect(out).not.toContain("本机)");
  });

  it("hostname 不同（macOS 变过名）但本机标识相同：不标「其他机器」（#483）", () => {
    const root = seeded();
    // 租约带 machineId、本机也取到同一个：hostname 变了仍算同一台机器（otherHost false）。
    // The lease carries a machineId and this machine resolves the same one: a changed hostname still means the same machine (otherHost false).
    writeLease(runLockPath(root), { pid: 333, host: "here", machineId: "m1", procStart: "111", startedAt: "2026-11-29T08:00:00.000Z", heartbeatAt: "2026-11-29T08:00:30.000Z" });
    const s = summarize(root, { ...deps(), hostname: "elsewhere", machineId: () => "m1" });
    expect(s.otherHost).toBe(false);
    const out = run((a) => status(a, root, { ...deps(), hostname: "elsewhere", machineId: () => "m1", now: () => NOW }), []);
    expect(out).not.toContain("其他机器");
  });

  it("没有指标快照时排队写「不知道」，不显示成空队列；各项没有的写「没有」（验收标准 1）", () => {
    const root = seeded();
    rmSync(join(root, ".sandcastle/logs/metrics.json"));
    // #259 的 mtime 挪到 24 小时窗口外（27 号），窗口里就没有已结束的交付 → 平均耗时「没有」。
    // Move #259's mtime outside the 24-hour window (the 27th) so no ended delivery sits in it → average duration "none".
    const old = new Date("2026-11-27T00:00:00.000Z");
    utimesSync(join(root, DELIVERIES_DIR, "259.json"), old, old);
    const out = run((a) => status(a, root, { ...deps(), now: () => NOW }), []);
    expect(out).toContain("排队：不知道");
    expect(out).not.toContain("排队（截至");
    expect(out).toContain("平均耗时：没有");
    expect(out).toContain("失败分布：");
    // 没有快照也没有额度行（验收标准 1）。 / No snapshot, no quota line either (AC 1).
    expect(out).not.toContain("forge 额度");
  });

  it("status --json：一份合法 JSON——字段和 Metrics 一致（队列来自快照、at 是注入的 now），另有 lease / otherHost / snapshotAt，退出码 0（验收标准 2）", () => {
    const root = seeded();
    const out = run((a) => status(a, root, { ...deps(), now: () => NOW }), ["--json"]);
    const v = JSON.parse(out) as Record<string, unknown>;
    expect(v).toMatchObject({
      at: NOW.toISOString(),
      running: [{ issue: "258", phase: "gate" }],
      queued: ["300", "301"],
      merged24h: 1,
      snapshotAt: "2026-11-29T11:00:00.000Z",
      otherHost: false,
    });
    // 快照不带 quota 时 --json 写 null：键一直在，消费方不用猜（验收标准 1）。 / With no quota in the snapshot --json
    // writes null: the key always exists, consumers need not guess (AC 1).
    expect(v.quota).toBeNull();
    expect(v.lease).toMatchObject({ valid: true });
    // 只调一次 console.log（整份 JSON 一口气输出，前面不打任何行）。 / Exactly one console.log (the whole JSON at once, no line before it).
    expect(out.startsWith("{")).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("status --json 本地文件全缺：仍是合法 JSON，各项为空或 0、avgTicketMs / snapshotAt 为 null、lease.lease 为 null、退出码 0（验收标准 2）", () => {
    const root = tempDir();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    status(["--json"], root, { ...deps(), now: () => NOW });
    expect(log).toHaveBeenCalledTimes(1);
    const v = JSON.parse(log.mock.calls[0]!.join(" ")) as Record<string, unknown>;
    expect(v.running).toEqual([]);
    expect(v.queued).toEqual([]);
    expect(v.merged24h).toBe(0);
    expect(v.stuck).toBe(0);
    expect(v.tokensToday).toBe(0);
    expect(v.failuresByClass).toEqual({});
    // 没有的值写 null：键一直在，消费方不用猜（#396 代拍板第 1 条）。 / Missing values are null: the key always exists, consumers need not guess (#396's decided comment 1).
    expect(v.avgTicketMs).toBeNull();
    expect(v.snapshotAt).toBeNull();
    expect(v.quota).toBeNull();
    // stale 键一直在（没有遗留时是空数组）：消费方不用猜（#1160）。 / The stale key always exists (an empty array with
    // no stale deliveries): consumers need not guess (#1160).
    expect(v.stale).toEqual([]);
    expect(v.otherHost).toBe(false);
    expect(v.lease).toEqual({ lease: null, valid: false });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("status：owner 是旧控制器的在跑交付不进在跑、单独列「遗留（控制器已重启）」、从排队去掉；owner 是当前持有者的照旧在跑（#1160 验收标准）", () => {
    const root = withStale261(seeded());
    const json = run((a) => status(a, root, { ...deps(), now: () => NOW }), ["--json"]);
    const v = JSON.parse(json) as { running: { issue: string }[]; stale: { issue: string; phase: string }[]; queued: string[] };
    // 在跑列表与在跑数不含 #261；#258 的 owner 就是当前租约持有者（here:333:111），照旧在跑。
    // The running list and count exclude #261; #258's owner IS the current lease holder (here:333:111) and still runs.
    expect(v.running).toEqual([{ issue: "258", phase: "gate" }]);
    // #261 单独列进 stale。 / #261 is listed separately in stale.
    expect(v.stale).toEqual([{ issue: "261", phase: "gate" }]);
    // 同一议题只出现一处：#261 在 stale 里，就不再留在排队。 / One place per ticket: #261 sits in stale, out of the queue.
    expect(v.queued).toEqual(["300", "301"]);
    // 文本视图单独一行，跟在在跑那行后面。 / The text view gets its own line, right after the running one.
    const text = run((a) => status(a, root, { ...deps(), now: () => NOW }), []);
    expect(text).toContain("在跑 1 张：#258 gate");
    expect(text).toContain("遗留（控制器已重启）：#261 gate");
    expect(text.indexOf("遗留（控制器已重启）：#261 gate")).toBeGreaterThan(text.indexOf("在跑 1 张：#258 gate"));
  });

  it("status：租约过期（pid 死了）时不拆遗留：261 照旧在跑、stale 为空数组、还在排队，文本没有遗留行（#1165 验收标准）", () => {
    const root = withStale261(seeded());
    const d = { ...deps({ alive: () => false }), now: () => NOW };
    const json = run((a) => status(a, root, d), ["--json"]);
    const v = JSON.parse(json) as { running: { issue: string }[]; stale: { issue: string; phase: string }[]; queued: string[] };
    // ownerStale 在租约失效时判 false（不猜谁是当前持有者）：261 不拆出 stale、照旧在跑。 / ownerStale says false
    // on an expired lease (the current holder is never guessed): 261 stays in running, never split into stale.
    expect(v.running).toEqual([{ issue: "258", phase: "gate" }, { issue: "261", phase: "gate" }]);
    expect(v.stale).toEqual([]);
    // 没东西进 stale 就不去排队。 / Nothing entered stale, so nothing left the queue.
    expect(v.queued).toEqual(["261", "300", "301"]);
    const text = run((a) => status(a, root, d), []);
    expect(text).toContain("在跑 2 张：#258 gate、#261 gate");
    expect(text).not.toContain("遗留（控制器已重启）");
  });

  it("status：没有租约文件时不拆遗留：261 照旧在跑、stale 为空数组、还在排队（#1165 验收标准）", () => {
    const root = withStale261(seeded());
    rmSync(runLockPath(root));
    const json = run((a) => status(a, root, { ...deps(), now: () => NOW }), ["--json"]);
    const v = JSON.parse(json) as { running: { issue: string }[]; stale: { issue: string; phase: string }[]; queued: string[] };
    // 租约读不回时 lease 为 null，ownerStale 判 false，拆分不跑。 / With the lease unreadable it reads null,
    // ownerStale says false, the split never runs.
    expect(v.running).toEqual([{ issue: "258", phase: "gate" }, { issue: "261", phase: "gate" }]);
    expect(v.stale).toEqual([]);
    expect(v.queued).toEqual(["261", "300", "301"]);
  });

  it("status --json 不写任何文件（验收标准 3）", () => {
    const root = seeded();
    const before = snapshot(root);
    run((a) => status(a, root, deps()), ["--json"]);
    expect(snapshot(root)).toEqual(before);
  });

  it("runs：按时间一行一次尝试，带议题号、交付、尝试、阶段、结果、最后失败类别（验收标准 2）", () => {
    const root = seeded();
    const out = run((a) => runs(a, root), []);
    const lines = out.split("\n").filter((l) => l.includes("258-2026112904073"));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("code");
    expect(lines[1]).toContain("resource");
    expect(out).toContain("#259");
  });

  it("runs 按时间排：议题 9 较早的交付排在议题 10 较晚的前面，不按议题号字面序", () => {
    const root = tempDir();
    const base: DeliveryState = {
      repo: root, issue: "10", delivery: "10-20261129040735", attempt: 1, phase: "ended", phaseResult: "ok", attempts: 1,
      baseSha: "b".repeat(40), headSha: "a".repeat(40),
    };
    saveDeliveryState(root, base);
    saveDeliveryState(root, { ...base, issue: "9", delivery: "9-20251129040735" });
    const out = run((a) => runs(a, root), []);
    expect(out.indexOf("9-20251129040735")).toBeGreaterThan(-1);
    expect(out.indexOf("9-20251129040735")).toBeLessThan(out.indexOf("10-20261129040735"));
  });

  it("inspect：各次尝试、属于它的失败事件（每条一次）和产物清单校验（验收标准 2）", async () => {
    const root = seeded();
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig }), ["258-20261129040735"]);
    expect(out).toContain("失败事件（按写入序）：");
    // 两行尝试、三条事件，每条只出现一次（不随尝试行重复）。 / Two attempt rows and three events, each event exactly once (never repeated per attempt row).
    expect(out.split("尝试 1/").length - 1).toBe(1);
    expect(out.split("尝试 2/").length - 1).toBe(1);
    expect(out.split("failure event").length - 1 + out.split("失败事件 ").length - 1).toBe(3);
    // 没带尝试号的事件也属于这个交付，inspect 看得见（行里尝试号显示 -）。 / An event without an attempt number still belongs to this delivery and inspect shows it (the line's attempt shows -).
    expect(out).toContain("策略阻断");
    expect(out).toContain("manifest.json");
    expect(out).toContain("✓");
  });

  it("inspect 的失败事件行按界面语言显示（#394）：中文界面类别和原因不再是英文码（events.jsonl 里存的是旧英文码），evidence 不动", async () => {
    const root = seeded();
    // cancel 命令的事件：main.ts 写的英文码（验收标准 3），显示时翻成中文。
    // A cancel-command event: the English code main.ts writes (acceptance criterion 3), translated for display.
    appendEvent({ at: "2026-11-29T04:09:45.000Z", issue: "258", delivery: "258-20261129040735", attempt: 2, phase: "build", class: "cancelled", reason: "cancel command" }, root);
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig }), ["258-20261129040735"]);
    expect(out).toContain("代码或断言失败: 测试或断言失败");
    expect(out).toContain("资源超限: 内存或 PID 资源超限");
    expect(out).toContain("策略阻断: 策略阻断（runPolicy enforce）");
    expect(out).toContain("人工取消: 取消命令");
    expect(out).not.toContain("test or assertion failure");
    expect(out).not.toContain("resources limit line");
    expect(out).not.toContain("policy blocking");
    expect(out).not.toContain("cancel command");
  });

  it("inspect 找不到交付：退出码 1、提示中英两份（验收标准 2）", async () => {
    const root = seeded();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await inspect(["258-20990101000000"], root, { loadProject: noConfig });
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("258-20990101000000");
    expect(String(err.mock.calls[0]?.[0])).toContain("找不到");
    process.exitCode = 0;
    setTermLanguage("en", {});
    await inspect(["258-20990101000000"], root, { loadProject: noConfig });
    expect(String(err.mock.calls.at(-1)?.[0])).toContain("No local record of delivery");
  });

  it("本地文件全缺时三个命令都能跑：不报堆栈，status / runs 退出码 0，inspect 找不到交付退出码 1（验收标准 2）", async () => {
    const root = tempDir();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    status([], root);
    runs([], root);
    expect(err).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(2);
    expect(process.exitCode ?? 0).toBe(0);
    // inspect 在空 root 下只提示「找不到交付」，不打堆栈、退出码 1（验收标准里的例外）。 / On an empty root inspect only says the delivery is missing — no stack, exit code 1 (the criterion's exception).
    await inspect(["258-20261129040735"], root, { loadProject: noConfig });
    expect(String(err.mock.calls[0]?.[0])).toContain("找不到");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("三个命令都不写任何文件（验收标准 3）", async () => {
    const root = seeded();
    const before = snapshot(root);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    status([], root);
    runs([], root);
    await inspect(["258-20261129040735"], root, { loadProject: noConfig });
    expect(snapshot(root)).toEqual(before);
    expect(log).toHaveBeenCalledTimes(3);
  });

  it("不连 forge：ops.ts 不 import forge / forges / main，profile.ts 只能动态 import（验收标准 3）", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/ops.ts", import.meta.url)), "utf8");
    expect(src).not.toMatch(/from "\.\/(forge|forges\/github|forges\/gitlab|main)\.ts"/);
    // 静态 import profile.ts 会把 forges / podman provider 一起拉进来，违反只读命令的约定；inspect 只动态读它
    // （类型引入会被编译器擦掉，允许）。 / A static import of profile.ts pulls forges / the podman provider in with
    // it, against the read-only convention; inspect may only import it dynamically (type-only imports are erased by
    // the compiler, so those are fine).
    expect(src).not.toMatch(/^import (?!type\b)[^;]*from "\.\/profile\.ts"/m);
  });
});

describe("artifactChecks（inspect 的产物清单校验）", () => {
  it("清单在且文件没动：ok；文件被改一字节：sha256 mismatch；清单缺失：missing", () => {
    const root = seeded();
    const s = summarize(root, deps());
    const good = s.history.find((r) => r.state.attempt === 2 && r.state.issue === "258");
    expect(good && artifactChecks(root, good.state).map((a) => a.check)).toEqual([{ ok: true }]);
    writeFileSync(join(root, ".sandcastle/artifacts/258/258-20261129040735/2/RESULT.md"), "# 改过了\n");
    const bad = good && artifactChecks(root, good.state).map((a) => a.check);
    expect(bad && bad[0]).toMatchObject({ ok: false });
    const gone = { ...(good?.state ?? null), artifacts: [{ manifestPath: join(root, ".sandcastle/artifacts/258/258-20261129040735/9/manifest.json"), sha: "0".repeat(64) }] } as DeliveryState;
    expect(artifactChecks(root, gone).map((a) => a.check)).toEqual([{ ok: false, reason: "manifest missing or unreadable" }]);
    // 状态里没记产物：空数组。 / No artifacts recorded in the state: an empty array.
    expect(artifactChecks(root, { ...gone, artifacts: undefined })).toEqual([]);
  });

  // 清单签名（#410，#375 决定 1A）：inspect 用签名区分「文件被改」（逐文件 sha256 不符，signature 仍是 ok）和
  // 「清单被换」（签名不符，不再跑逐文件比对——清单本身不可信）。/ Manifest signing (#410, #375's decision 1A):
  // inspect uses the signature to tell "a file was modified" (a per-file sha256 mismatch, signature still ok) from
  // "the manifest was replaced" (a signature mismatch; the per-file comparison no longer runs — the manifest itself is untrusted).
  it("清单被改（签名不变）：signature mismatch、不再逐文件比对；inspect 显示「签名不符（清单被换）」（验收标准 3）", async () => {
    const root = signedRoot();
    const manifestPath = join(root, SEEDED_MANIFEST);
    // 改清单 JSON（只动 createdAt，仍是合法清单、files 没变）：逐文件比对照样会过，只有签名抓得住。
    // Rewrite the manifest JSON (createdAt only — still a valid manifest with the same files): the per-file comparison still passes; only the signature catches it.
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { createdAt: string };
    writeFileSync(manifestPath, JSON.stringify({ ...m, createdAt: "2026-11-29T05:00:00.000Z" }, null, 2));
    const rows = artifactChecks(root, readDeliveryState(root, "258")!);
    expect(rows[0].signature).toBe("mismatch");
    expect(rows[0].check).toEqual({ ok: false, reason: "signature mismatch (manifest replaced)" });
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig }), ["258-20261129040735"]);
    expect(out).toContain("签名不符（清单被换）");
    expect(out).toContain("✗");
  });

  it("清单没动、只改产物文件：还是原来的 sha256 不符（文件被改过），signature ok（验收标准 3）", async () => {
    const root = signedRoot();
    writeFileSync(join(root, ".sandcastle/artifacts/258/258-20261129040735/2/RESULT.md"), "# 改过了\n");
    const rows = artifactChecks(root, readDeliveryState(root, "258")!);
    expect(rows[0].signature).toBe("ok");
    expect(rows[0].check).toEqual({ ok: false, reason: "sha256 mismatch: RESULT.md" });
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig }), ["258-20261129040735"]);
    expect(out).toContain("sha256 不符（文件被改过）：RESULT.md");
  });

  it("旧记录没有签名：✓ 且标「未签名」，不算失败（验收标准 3）", async () => {
    const root = seeded();
    expect(artifactChecks(root, readDeliveryState(root, "258")!)[0].signature).toBe("unsigned");
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig }), ["258-20261129040735"]);
    expect(out).toContain("✓");
    expect(out).toContain("校验通过，未签名");
  });
});

describe("cancel（S10c，#280：幂等、保留证据）", () => {
  /** 一份能过校验的 #258 状态，按用例覆盖。 / A validating #258 state, overridable per case. */
  const state = (over: Partial<DeliveryState> = {}): DeliveryState => ({
    repo: "r", issue: "258", delivery: "258-20261129040735", attempt: 1, attempts: 1, phase: "gate", phaseResult: "running",
    baseSha: "b".repeat(40), headSha: "a".repeat(40), ...over,
  });

  it("cancelDecision 四种结果：找不到 absent；别的交付 / 已结束 / 已取消 / 请求文件已在 already；租约无效 idle；其余 request（验收标准 1）", () => {
    const id = "258-20261129040735";
    expect(cancelDecision(null, id, false, true, false)).toBe("absent");
    expect(cancelDecision(state({ delivery: "258-20261129041000" }), id, true, true, false)).toBe("already");
    expect(cancelDecision(state({ phase: "ended" }), id, true, true, false)).toBe("already");
    expect(cancelDecision(state({ phaseResult: "cancelled" }), id, true, true, false)).toBe("already");
    expect(cancelDecision(state(), id, true, true, true)).toBe("already");
    expect(cancelDecision(state(), id, true, false, false)).toBe("idle");
    expect(cancelDecision(state(), id, true, true, false)).toBe("request");
    // 当前状态读不回（null）不满足任何 already 条件，照常往下判；请求文件对不上在跑的议题会被扫描删掉。 / An unreadable current state (null) matches no already condition and falls through; a request file matching no running ticket is deleted by the scan.
    expect(cancelDecision(null, id, true, true, false)).toBe("request");
  });

  it("cancel 在跑的交付：写请求文件（含交付和请求时间）、打印已请求取消、退出码 0（验收标准 1）", () => {
    const root = seeded();
    const out = run((a) => cancel(a, root, deps()), ["258-20261129040735"]);
    expect(out).toContain("已请求取消");
    expect(process.exitCode ?? 0).toBe(0);
    const v = JSON.parse(readFileSync(join(root, CANCEL_REQUESTS_DIR, "cancel-258-20261129040735"), "utf8")) as { delivery?: string; requestedAt?: string };
    expect(v.delivery).toBe("258-20261129040735");
    expect(v.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("重复 cancel 无害：第二次 already、退出码 0、目录快照不变（验收标准 1）", () => {
    const root = seeded();
    run((a) => cancel(a, root, deps()), ["258-20261129040735"]);
    const before = snapshot(root);
    const out = run((a) => cancel(a, root, deps()), ["258-20261129040735"]);
    expect(out).toContain("已经取消");
    expect(process.exitCode ?? 0).toBe(0);
    expect(snapshot(root)).toEqual(before);
  });

  it("只有当前状态、没有尝试历史的交付（历史出现之前留下的）也认得：已结束按 already 处理、退出码 0", () => {
    const root = seeded();
    writeJsonAtomic(join(root, DELIVERIES_DIR, "300.json"), state({ issue: "300", delivery: "300-20261129050000", phase: "ended", phaseResult: "ok" }));
    const out = run((a) => cancel(a, root, deps()), ["300-20261129050000"]);
    expect(out).toContain("已经取消");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("已结束 / 已取消 / 已有更新交付的 cancel：只提示、退出码 0、不写任何文件（验收标准 1）", () => {
    const root = seeded();
    const before = snapshot(root);
    // #259 已结束（phase ended）。 / #259 has ended (phase ended).
    expect(run((a) => cancel(a, root, deps()), ["259-20261129040800"])).toContain("已经取消");
    // #258 的当前状态改成已取消。 / #258's current state becomes cancelled.
    saveDeliveryState(root, { ...readDeliveryState(root, "258")!, phaseResult: "cancelled" });
    const cancelledBefore = snapshot(root);
    expect(run((a) => cancel(a, root, deps()), ["258-20261129040735"])).toContain("已经取消");
    expect(snapshot(root)).toEqual(cancelledBefore);
    // #258 开了更新的交付：cancel 旧的按已经结束处理，不去打扰新交付。 / #258 opened a newer delivery: cancelling the old one counts as already, leaving the new one alone.
    saveDeliveryState(root, { ...readDeliveryState(root, "258")!, delivery: "258-20261129041000", phaseResult: "running", attempt: 3, attempts: 3 });
    const newerBefore = snapshot(root);
    expect(run((a) => cancel(a, root, deps()), ["258-20261129040735"])).toContain("已经取消");
    expect(snapshot(root)).toEqual(newerBefore);
    expect(process.exitCode ?? 0).toBe(0);
    expect(before.includes(join(CANCEL_REQUESTS_DIR, "cancel-258-20261129040735"))).toBe(false);
  });

  it("没有控制进程时 cancel：提示没有在跑的 sandpipe、退出码 0、不写任何文件（验收标准 1）", () => {
    const root = seeded();
    const before = snapshot(root);
    const out = run((a) => cancel(a, root, deps({ alive: () => false })), ["258-20261129040735"]);
    expect(out).toContain("没有在跑的 sandpipe");
    expect(process.exitCode ?? 0).toBe(0);
    expect(snapshot(root)).toEqual(before);
  });

  it("cancel 不存在的交付：退出码 1、提示中英两份（验收标准 1）", () => {
    const root = seeded();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    cancel(["258-20990101000000"], root, deps());
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("258-20990101000000");
    expect(String(err.mock.calls[0]?.[0])).toContain("找不到");
    process.exitCode = 0;
    setTermLanguage("en", {});
    cancel(["258-20990101000000"], root, deps());
    expect(String(err.mock.calls.at(-1)?.[0])).toContain("No local record of delivery");
  });

  it("cancel 有英文（setTermLanguage(\"en\")）：请求 / 已经取消 / 没有控制进程（验收标准 1）", () => {
    setTermLanguage("en", {});
    const root = seeded();
    // 先测 idle（还没写请求文件），再写请求，最后 already 用另一个议题的已结束交付。 / idle first (no request file yet), then the request, and already last via another ticket's ended delivery.
    expect(run((a) => cancel(a, root, deps({ alive: () => false })), ["258-20261129040735"])).toContain("No sandpipe is running");
    expect(run((a) => cancel(a, root, deps()), ["258-20261129040735"])).toContain("Cancellation of delivery");
    expect(run((a) => cancel(a, root, deps()), ["259-20261129040800"])).toContain("already cancelled or ended");
  });
});

describe("retry / resume（S10d，#281：新尝试不覆盖旧记录、恢复前验证）", () => {
  /** 一份能过校验的 #258 状态，按用例覆盖。 / A validating #258 state, overridable per case. */
  const state = (over: Partial<DeliveryState> = {}): DeliveryState => ({
    repo: "r", issue: "258", delivery: "258-20261129040735", attempt: 1, attempts: 1, phase: "gate", phaseResult: "running",
    baseSha: "b".repeat(40), headSha: "a".repeat(40), ...over,
  });
  /** #258 的状态改成本地已取消（cancel 留下的样子）。 / #258's state as cancel leaves it (locally cancelled). */
  const cancelled = (root: string): void => {
    saveDeliveryState(root, { ...readDeliveryState(root, "258")!, phaseResult: "cancelled" });
  };

  it("requestDecision 各分支：absent / notCurrent（含状态读不回）/ ended / notCheckpoint（只 resume）/ running / already / request（验收标准 1、2）", () => {
    const id = "258-20261129040735";
    // 找不到交付。 / No such delivery.
    expect(requestDecision("retry", null, id, false, true, false)).toBe("absent");
    expect(requestDecision("resume", null, id, false, true, false)).toBe("absent");
    // 不是当前交付（议题上有更新的）；当前状态读不回（null）也按对不上拒绝——请求的消费要拿它做变换。
    // Not the current delivery (a newer one exists); an unreadable current state (null) is rejected as a mismatch too — consuming the request needs it.
    expect(requestDecision("retry", state({ delivery: "258-20261129041000" }), id, true, true, false)).toBe("notCurrent");
    expect(requestDecision("resume", state({ delivery: "258-20261129041000" }), id, true, true, false)).toBe("notCurrent");
    expect(requestDecision("retry", null, id, true, true, false)).toBe("notCurrent");
    expect(requestDecision("resume", null, id, true, true, false)).toBe("notCurrent");
    // 已结束（retry 同样拒绝，本议题 decided 评 论 5）。 / Ended (retry rejected the same way — this ticket's decided comment 5).
    expect(requestDecision("retry", state({ phase: "ended", phaseResult: "ok" }), id, true, true, false)).toBe("ended");
    expect(requestDecision("resume", state({ phase: "ended", phaseResult: "failed" }), id, true, true, false)).toBe("ended");
    // 阶段不是检查点只有 resume 判；retry 不管阶段。 / Only resume checks the checkpoint; retry doesn't care about the phase.
    expect(requestDecision("resume", state({ phase: "rebase", phaseResult: "failed" }), id, true, true, false)).toBe("notCheckpoint");
    expect(requestDecision("retry", state({ phase: "rebase", phaseResult: "failed" }), id, true, true, false)).toBe("request");
    // 正在跑：租约有效 + phaseResult running + 没 pending（ended 已在前面挡掉）。 / Running: a valid lease + phaseResult running + no pending (ended is filtered above).
    expect(requestDecision("retry", state(), id, true, true, false)).toBe("running");
    expect(requestDecision("resume", state(), id, true, true, false)).toBe("running");
    // 带 pending（请求已消费、还没开工）不算正在跑；租约无效也不算（请求留给下一次 run 消费）。 / A pending state (consumed, not started) isn't running; neither is an invalid lease (the request waits for the next run).
    expect(requestDecision("retry", state({ pending: "retry" }), id, true, true, false)).toBe("request");
    expect(requestDecision("resume", state({ pending: "resume" }), id, true, true, false)).toBe("request");
    expect(requestDecision("resume", state({ phaseResult: "failed" }), id, true, false, false)).toBe("request");
    // 请求文件已在：幂等。 / The request file exists: idempotent.
    expect(requestDecision("retry", state({ phaseResult: "cancelled" }), id, true, true, true)).toBe("already");
    expect(requestDecision("resume", state({ phaseResult: "cancelled" }), id, true, true, true)).toBe("already");
    // 其余：写请求。 / Otherwise: write the request.
    expect(requestDecision("retry", state({ phaseResult: "cancelled" }), id, true, true, false)).toBe("request");
    expect(requestDecision("resume", state({ phaseResult: "cancelled" }), id, true, true, false)).toBe("request");
  });

  it("resume 五种拒绝都退出码 1：不存在 / 不是当前交付 / 已结束 / 阶段不是检查点 / 正在跑（先 cancel）（验收标准 2）", () => {
    const root = seeded();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // 不存在。 / No such delivery.
    resume(["258-20990101000000"], root, deps());
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("找不到");
    // 不是当前交付：议题上开了更新的交付。 / Not the current delivery: a newer one exists on the ticket.
    saveDeliveryState(root, { ...readDeliveryState(root, "258")!, delivery: "258-20261129041000", attempt: 3, attempts: 3 });
    resume(["258-20261129040735"], root, deps());
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain("不是 #258 的当前交付");
    // 已结束：#259 的交付走完了。 / Ended: #259's delivery finished.
    resume(["259-20261129040800"], root, deps());
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain("已经结束");
    // 阶段不是检查点（rebase 不在 implement / review / gate / pr 里）。 / Not a checkpoint phase (rebase isn't in implement / review / gate / pr).
    saveDeliveryState(root, { ...readDeliveryState(root, "258")!, phase: "rebase", phaseResult: "failed" });
    resume(["258-20261129041000"], root, deps());
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain("不在允许恢复的检查点");
    // 正在跑：提示先 cancel。 / Running: told to cancel first.
    saveDeliveryState(root, { ...readDeliveryState(root, "258")!, phase: "gate", phaseResult: "running" });
    resume(["258-20261129041000"], root, deps());
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain("sandpipe cancel");
    // 五次都没写任何请求文件。 / None of the five wrote a request file.
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
  });

  it("retry 在已取消的交付上写请求文件（含交付和请求时间）+ stuck 提示，退出码 0（验收标准 1）", () => {
    const root = seeded();
    cancelled(root);
    const out = run((a) => retry(a, root, deps()), ["258-20261129040735"]);
    expect(out).toContain("已请求重试");
    expect(out).toContain("sandcastle:stuck");
    expect(process.exitCode ?? 0).toBe(0);
    const v = JSON.parse(readFileSync(join(root, CANCEL_REQUESTS_DIR, "retry-258-20261129040735"), "utf8")) as { delivery?: string; requestedAt?: string };
    expect(v.delivery).toBe("258-20261129040735");
    expect(v.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("resume 验证通过（检查点、没在跑）写请求文件，退出码 0（验收标准 2）", () => {
    const root = seeded();
    cancelled(root);
    const out = run((a) => resume(a, root, deps()), ["258-20261129040735"]);
    expect(out).toContain("已请求恢复");
    expect(process.exitCode ?? 0).toBe(0);
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR, "resume-258-20261129040735"))).toBe(true);
  });

  it("没有控制进程（租约无效）也照写：请求留给下一次 sandpipe run 消费，退出码 0", () => {
    const root = seeded();
    cancelled(root);
    const out = run((a) => retry(a, root, deps({ alive: () => false })), ["258-20261129040735"]);
    expect(out).toContain("已请求重试");
    expect(process.exitCode ?? 0).toBe(0);
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR, "retry-258-20261129040735"))).toBe(true);
  });

  it("重复请求幂等：第二次「已请求」退出码 0、目录快照不变（验收标准 1、2）", () => {
    const root = seeded();
    cancelled(root);
    run((a) => retry(a, root, deps()), ["258-20261129040735"]);
    run((a) => resume(a, root, deps()), ["258-20261129040735"]);
    const before = snapshot(root);
    // 两种请求各写各的文件，第二次各自报「已请求」。 / Each kind writes its own file; the second call of each reports "already requested".
    expect(run((a) => retry(a, root, deps()), ["258-20261129040735"])).toContain("已经请求过");
    expect(run((a) => resume(a, root, deps()), ["258-20261129040735"])).toContain("已经请求过");
    expect(process.exitCode ?? 0).toBe(0);
    expect(snapshot(root)).toEqual(before);
  });

  it("retry / resume 不写 forge、不改本地状态文件：只有请求目录多一个文件（验收标准 1）", () => {
    const root = seeded();
    cancelled(root);
    const before = snapshot(root).filter((f) => !f.startsWith(join(CANCEL_REQUESTS_DIR)));
    run((a) => retry(a, root, deps()), ["258-20261129040735"]);
    expect(snapshot(root).filter((f) => !f.startsWith(join(CANCEL_REQUESTS_DIR)))).toEqual(before);
    // 本地状态没被 CLI 动过（改状态的是控制进程消费请求的时候）。 / The CLI didn't touch the local state (the control process does that when consuming).
    expect(readDeliveryState(root, "258")).toMatchObject({ phaseResult: "cancelled" });
  });

  it("不带参数：提示要给交付 ID、退出码 1", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    retry([], tempDir(), deps());
    resume([], tempDir(), deps());
    expect(process.exitCode).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain("sandpipe retry");
    expect(String(err.mock.calls.at(-1)?.[0])).toContain("sandpipe resume");
  });
});

describe("requestCancel / requestRetryResume（#685：控制台与 CLI 共用的结果函数）", () => {
  const id = "258-20261129040735";
  const requestFile = (root: string, name: string): string => join(root, CANCEL_REQUESTS_DIR, name);
  /** #258 的状态改成本地已取消（cancel 留下的样子），让 retry 可以请求。 / #258's state as cancel leaves it (locally cancelled), so retry can be requested. */
  const cancelled = (root: string): void => {
    saveDeliveryState(root, { ...readDeliveryState(root, "258")!, phaseResult: "cancelled" });
  };

  it("requestCancel 在跑的交付：写请求文件，传了 source 才有这个键；CLI 不传保持原样（验收标准 1）", () => {
    const root = seeded();
    const r = requestCancel(root, id, { source: "console", deps: deps() });
    expect(r.ok).toBe(true);
    expect(r.message).toContain(`已请求取消交付 ${id}`);
    const v = JSON.parse(readFileSync(requestFile(root, `cancel-${id}`), "utf8")) as { delivery?: string; requestedAt?: string; source?: string };
    expect(v.delivery).toBe(id);
    expect(v.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(v.source).toBe("console");
    // CLI 的调用（不传 source）：文件里没有 source 键，控制进程看到的内容与 #213 时代一致。 / The CLI call (no
    // source): no source key in the file — what the control process sees matches the #213 era exactly.
    const root2 = seeded();
    const r2 = requestCancel(root2, id, { deps: deps() });
    expect(r2.ok).toBe(true);
    const v2 = JSON.parse(readFileSync(requestFile(root2, `cancel-${id}`), "utf8")) as { source?: string };
    expect("source" in v2).toBe(false);
  });

  it("requestCancel 拒绝与幂等：absent ok:false 且不写文件；already / idle ok:true 退出码 0 语义", () => {
    const root = seeded();
    const missing = requestCancel(root, "777-20261129040735", { deps: deps() });
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain("找不到交付 777-20261129040735");
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
    requestCancel(root, id, { deps: deps() });
    const before = snapshot(root);
    // 再取消一次：请求文件已在 → already，ok:true 且不再写。 / Cancelling again: the request file exists → already, ok:true, nothing new written.
    const again = requestCancel(root, id, { deps: deps() });
    expect(again.ok).toBe(true);
    expect(again.message).toContain("已经取消或已经结束");
    expect(snapshot(root)).toEqual(before);
    // 租约无效 → idle：ok:true（CLI 对这两种都退出码 0，控制台同判）。 / An invalid lease → idle: ok:true (the CLI exits 0 on both; the console judges the same).
    const idle = requestCancel(seeded(), id, { deps: deps({ alive: () => false }) });
    expect(idle.ok).toBe(true);
    expect(idle.message).toContain("没有在跑的 sandpipe");
  });

  it("requestRetryResume request：写请求文件带 source，message 两行（结果 + stuck 提示）（验收标准 1）", () => {
    const root = seeded();
    cancelled(root);
    const r = requestRetryResume("retry", root, id, { source: "console", deps: deps() });
    expect(r.ok).toBe(true);
    expect(r.message).toContain(`已请求重试交付 ${id}`);
    expect(r.message).toContain("sandcastle:stuck");
    expect(r.message).toContain("\n");
    const v = JSON.parse(readFileSync(requestFile(root, `retry-${id}`), "utf8")) as { delivery?: string; source?: string };
    expect(v.delivery).toBe(id);
    expect(v.source).toBe("console");
  });

  it("requestRetryResume 拒绝回 ok:false 且不写文件：running（先 cancel）/ ended / already", () => {
    // seeded 的 #258 正在跑：resume 判 running。 / seeded's #258 is running: resume judges "running".
    const root = seeded();
    const running = requestRetryResume("resume", root, id, { deps: deps() });
    expect(running.ok).toBe(false);
    expect(running.message).toContain("先停掉再恢复");
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR))).toBe(false);
    // #259 已结束：retry 拒绝。 / #259 has ended: retry refuses.
    const root2 = seeded();
    const ended = requestRetryResume("retry", root2, "259-20261129040800", { deps: deps() });
    expect(ended.ok).toBe(false);
    expect(ended.message).toContain("已经结束");
    expect(existsSync(join(root2, CANCEL_REQUESTS_DIR))).toBe(false);
    // 本地已取消的 #258：retry 可以请求；请求文件已在 → already，ok:true。 / A locally-cancelled #258: retry is
    // requestable; with the request file already there → already, ok:true.
    cancelled(root);
    requestRetryResume("retry", root, id, { source: "console", deps: deps() });
    const already = requestRetryResume("retry", root, id, { deps: deps() });
    expect(already.ok).toBe(true);
    expect(already.message).toContain("已经请求过重试");
  });

  it("requestRetryResume：owner 是旧控制器的遗留记录不算「正在跑」，resume / retry 能写请求，inspect 的下一步也列得上（#1160 验收标准）", async () => {
    // #261 的 phaseResult 还是 running，但 owner 是上一任控制器（旧 pid / 旧 procStart）：只看租约有效会把
    // resume 拒成 running；带上 metrics.stale 后认遗留、放行。 / #261's phaseResult still reads running, but its
    // owner is the previous controller (old pid / old procStart): judging on a valid lease alone refused resume as
    // "running"; with metrics.stale in the picture it reads stale and goes through.
    const root = withStale261(seeded());
    const r = requestRetryResume("resume", root, "261-20261129040700", { deps: deps() });
    expect(r.ok).toBe(true);
    expect(r.message).toContain("已请求恢复交付 261-20261129040700");
    expect(existsSync(join(root, CANCEL_REQUESTS_DIR, "resume-261-20261129040700"))).toBe(true);
    // retry 同判。 / retry decides the same.
    const root2 = withStale261(seeded());
    const r2 = requestRetryResume("retry", root2, "261-20261129040700", { deps: deps() });
    expect(r2.ok).toBe(true);
    expect(existsSync(join(root2, CANCEL_REQUESTS_DIR, "retry-261-20261129040700"))).toBe(true);
    // inspect 的下一步可执行列得上 retry / resume（同一套判定，遗留不算在跑）。 / inspect's next actions list
    // retry / resume (the same decisions — stale doesn't count as running).
    const root3 = withStale261(seeded());
    const ins = await runA((a) => inspect(a, root3, { loadProject: noConfig }), ["261-20261129040700"]);
    expect(ins).toContain("sandpipe retry 261-20261129040700");
    expect(ins).toContain("sandpipe resume 261-20261129040700");
  });

  it("遗留交付的 cancel：inspect 的下一步与 sandpipe cancel 同按原始租约判定（#1165 验收标准）", async () => {
    // 租约有效：inspect 列出 cancel（和 retry / resume 并列），requestCancel 也写出请求——同一口径。
    // / With a valid lease inspect lists cancel (next to retry / resume) and requestCancel writes the request —
    // the same rule.
    const root = withStale261(seeded());
    const ins = await runA((a) => inspect(a, root, { loadProject: noConfig, ...deps() }), ["261-20261129040700"]);
    expect(ins).toContain("sandpipe cancel 261-20261129040700");
    expect(ins).toContain("sandpipe retry 261-20261129040700");
    const root2 = withStale261(seeded());
    const r = requestCancel(root2, "261-20261129040700", { deps: deps() });
    expect(r.ok).toBe(true);
    expect(r.written).toBe(true);
    expect(existsSync(join(root2, CANCEL_REQUESTS_DIR, "cancel-261-20261129040700"))).toBe(true);
    // 租约过期（pid 死了）：inspect 不列 cancel，requestCancel 也不写（idle）——inspect 与 cancel 一致。
    // / With an expired lease (dead pid) inspect lists no cancel and requestCancel writes none (idle) — inspect
    // and cancel agree.
    const root3 = withStale261(seeded());
    const ins3 = await runA((a) => inspect(a, root3, { loadProject: noConfig, ...deps({ alive: () => false }) }), ["261-20261129040700"]);
    expect(ins3).not.toContain("sandpipe cancel 261-20261129040700");
    const root4 = withStale261(seeded());
    const r4 = requestCancel(root4, "261-20261129040700", { deps: deps({ alive: () => false }) });
    expect(r4.ok).toBe(true);
    expect(r4.written).toBeUndefined();
    expect(existsSync(join(root4, CANCEL_REQUESTS_DIR, "cancel-261-20261129040700"))).toBe(false);
  });
});

describe("英文文案", () => {
  it("retry / resume 都有英文（setTermLanguage(\"en\")）：拒绝（正在跑）/ 已请求 / 请求写入 + stuck 提示（验收标准 1、2）", () => {
    setTermLanguage("en", {});
    const root = seeded();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // 正在跑（租约有效、phaseResult running）。 / Running (a valid lease, phaseResult running).
    resume(["258-20261129040735"], root, deps());
    expect(String(err.mock.calls[0]?.[0])).toContain("stop it first");
    process.exitCode = 0;
    saveDeliveryState(root, { ...readDeliveryState(root, "258")!, phaseResult: "cancelled" });
    expect(run((a) => retry(a, root, deps()), ["258-20261129040735"])).toContain("Retry of delivery");
    expect(run((a) => retry(a, root, deps()), ["258-20261129040735"])).toContain("already requested");
    const resumed = run((a) => resume(a, root, deps()), ["258-20261129040735"]);
    expect(resumed).toContain("Resume of delivery");
    expect(resumed).toContain("sandcastle:stuck");
  });

  it("status / runs / inspect 都有英文（setTermLanguage(\"en\")）", async () => {
    setTermLanguage("en", {});
    const root = seeded();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    status([], root);
    const st = log.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(st).toContain("Local view");
    expect(st).toContain("control process");
    runs([], root);
    expect(log.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("failure class");
    await inspect(["258-20261129040735"], root, { loadProject: noConfig });
    expect(log.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("verified");
    // 失败事件行照旧显示英文码（#394：英文界面不变）。 / The failure-event line still shows the English codes (#394: English interface unchanged).
    expect(log.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("code: test or assertion failure");
    expect(log.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("resource: resources limit line");
  });

  it("status 的全局视图有英文（#396）：在跑 / 排队 / 24 小时 / 失败类别（经 classText 的英文码）/ 平均耗时 / 当天 token、租约标 other machine", () => {
    setTermLanguage("en", {});
    const root = seeded();
    appendEvent({ at: "2026-11-29T05:00:00.000Z", issue: "258", phase: "land", class: "code", reason: "test or assertion failure", notify: "stuck" }, root);
    utimesSync(join(root, DELIVERIES_DIR, "259.json"), NOW, NOW);
    const out = run((a) => status(a, root, { ...deps(), hostname: "elsewhere", now: () => NOW }), []);
    expect(out).toContain("Global view:");
    expect(out).toContain("Running 1: #258 gate");
    expect(out).toContain("Queue (as of 2026-11-29T11:00:00.000Z): #300, #301");
    expect(out).toContain("Last 24 hours: 1 merged, 1 stuck");
    // 类别照旧显示英文码（classText 英文界面不变）。 / Classes still show the English codes (classText keeps English interfaces unchanged).
    expect(out).toContain("code: 2");
    expect(out).toContain("resource: 1");
    expect(out).toContain("Average duration: 472.0 min");
    expect(out).toContain("Tokens today: 5350");
    expect(out).toContain("other machine here");
    expect(out).not.toContain("this machine");
  });

  it("status 的遗留一行有英文（#1160）：Stale (controller restarted)", () => {
    setTermLanguage("en", {});
    const root = withStale261(seeded());
    const out = run((a) => status(a, root, { ...deps(), now: () => NOW }), []);
    expect(out).toContain("Running 1: #258 gate");
    expect(out).toContain("Stale (controller restarted): #261 gate");
  });

  it("status 的 forge 额度行有英文（#870）：逐项 remaining/limit、最早重置时刻（验收标准 1）", () => {
    setTermLanguage("en", {});
    const root = seeded();
    writeMetrics(root, {
      at: "2026-11-29T11:00:00.000Z",
      running: [{ issue: "258", phase: "gate" }],
      queued: ["300", "301"],
      merged24h: 1,
      stuck: 1,
      failuresByClass: { code: 2 },
      tokensToday: 5350,
      // 与上面中文用例同一组 reset：彼此拉开几十分钟、最早的 search 在最后。 / Same resets as the Chinese case above:
      // tens of minutes apart, the earliest (search) last.
      quota: [
        { resource: "core", remaining: 4950, limit: 5000, reset: 1790003600 },
        { resource: "graphql", remaining: 3162, limit: 5000, reset: 1790001800 },
        { resource: "search", remaining: 2, limit: 30, reset: 1790000000 },
      ],
    });
    const out = run((a) => status(a, root, { ...deps(), now: () => NOW }), []);
    expect(out).toContain("Forge quota: core 4950/5000, graphql 3162/5000, search 2/30");
    const earliest = new Date(1790000000 * 1000);
    const hhmm = `${String(earliest.getHours()).padStart(2, "0")}:${String(earliest.getMinutes()).padStart(2, "0")}`;
    expect(out).toContain(`(earliest resets at ${hhmm})`);
  });

  it("inspect 的清单签名有英文（#410）：signature mismatch (manifest replaced) 和 unsigned（验收标准 3）", async () => {
    // 换过的清单：英文界面报 signature mismatch (manifest replaced)。 / A replaced manifest: the English interface says signature mismatch (manifest replaced).
    const root = signedRoot();
    const manifestPath = join(root, SEEDED_MANIFEST);
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { createdAt: string };
    writeFileSync(manifestPath, JSON.stringify({ ...m, createdAt: "2026-11-29T05:00:00.000Z" }, null, 2));
    setTermLanguage("en", {});
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig }), ["258-20261129040735"]);
    expect(out).toContain("signature mismatch (manifest replaced)");
    // 没签的旧记录：verified 后带 , unsigned。 / An unsigned old record: verified followed by ", unsigned".
    const unsigned = await runA((a) => inspect(a, seeded(), { loadProject: noConfig }), ["258-20261129040735"]);
    expect(unsigned).toContain("verified, unsigned");
  });

  it("inspect 的外部额度提示有英文（#391）：写明不是代码失败，下一步带 sandpipe retry", async () => {
    setTermLanguage("en", {});
    const root = seeded();
    appendEvent(
      { at: "2026-11-29T04:10:00.000Z", issue: "258", delivery: "258-20261129040735", attempt: 2, phase: "merge", class: "resource", reason: EXTERNAL_QUOTA_REASON },
      root,
    );
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig, ...deps() }), ["258-20261129040735"]);
    expect(out).toContain("External quota problem (not a code failure)");
    expect(out).toContain("Settings → Billing");
    expect(out).toContain("sandpipe retry 258-20261129040735");
    expect(out).toContain("merge the PR by hand");
  });

  it("inspect 的限额提示有英文（#636）：档案、恢复时间和 sandpipe limits clear；没有 until 时恢复时间未知", async () => {
    setTermLanguage("en", {});
    const root = seeded();
    appendEvent(
      { at: "2026-11-29T04:10:00.000Z", issue: "258", delivery: "258-20261129040735", attempt: 2, phase: "implement", class: "resource", reason: "usage limit", profile: "opus", until: "2026-11-26T06:22:00.000Z" },
      root,
    );
    appendEvent(
      { at: "2026-11-29T04:11:00.000Z", issue: "258", delivery: "258-20261129040735", attempt: 2, phase: "review", class: "resource", reason: "usage limit", profile: "glm" },
      root,
    );
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig, ...deps() }), ["258-20261129040735"]);
    expect(out).toContain(`Profile opus, recovery time ${new Date("2026-11-26T06:22:00.000Z").toLocaleString()}`);
    expect(out).toContain("sandpipe limits clear opus");
    expect(out).toContain("Profile glm, recovery time unknown");
    expect(out).toContain("sandpipe limits clear glm");
  });
});

describe("inspect 从 S3 镜像补下载（S12a-2，#328）", () => {
  /** 配了 S3 镜像的注入（bucket 有用，prefix / region 这里不带）。 / Injections with the S3 mirror configured (only bucket matters here; no prefix / region). */
  const withS3 = (run?: (cmd: string, args: string[]) => { ok: boolean; out: string }) => ({
    loadProject: async () => ({ artifacts: { s3: { bucket: "b" } } }),
    ...(run === undefined ? {} : { run }),
  });

  it("配了 artifacts.s3、本地目录缺失时先从镜像下载回本地，再照常校验显示 ✓（验收标准 1）", async () => {
    const root = seeded();
    const dir = localArtifactStore(root).dir("258", "258-20261129040735", 2);
    // 「远端」副本先拷走，本地删掉模拟换主机后的缺失。 / The "remote" copy is taken first, the local directory removed to simulate the loss after a host switch.
    const remote = join(root, "remote");
    cpSync(dir, remote, { recursive: true });
    rmSync(dir, { recursive: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const calls: [string, string[]][] = [];
    const out = await runA((a) => inspect(a, root, withS3((_cmd, args) => {
      calls.push(["aws", args]);
      // ensureLocal 先 mkdir 了空目录，删掉再整体拷，免得远端变成它的子目录。 / ensureLocal has mkdir'd an empty directory; remove it and copy as a whole so the remote doesn't land inside it.
      rmSync(dir, { recursive: true, force: true });
      cpSync(remote, dir, { recursive: true });
      return { ok: true, out: "" };
    })), ["258-20261129040735"]);
    // 下载参数是目录对应的 S3 地址（尾斜杠留住），不带 prefix / region。 / The download targets the directory's S3 address (trailing slash kept), without prefix / region.
    expect(calls).toEqual([["aws", ["s3", "sync", "s3://b/258/258-20261129040735/2/", dir]]]);
    expect(warn).not.toHaveBeenCalled();
    expect(out).toContain("✓");
  });

  it("下载失败只告警（stderr），结果照旧报校验失败 ✗（验收标准 1）", async () => {
    const root = seeded();
    const dir = localArtifactStore(root).dir("258", "258-20261129040735", 2);
    rmSync(dir, { recursive: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await runA((a) => inspect(a, root, withS3(() => ({ ok: false, out: "download failed: AccessDenied" }))), ["258-20261129040735"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join("\n")).toContain("下载失败");
    // 目录被 ensureLocal mkdir 成空目录，清单照旧缺失，校验失败。 / The directory was mkdir'd empty by ensureLocal; the manifest is still missing and the check fails.
    expect(out).toContain("✗");
    expect(out).not.toContain("✓");
    expect(out).toContain("清单缺失或读不出");
  });

  it("不配 s3 或读不到项目配置：runner 一次都不跑，行为与从前完全一样（验收标准 2）", async () => {
    const root = seeded();
    const dir = localArtifactStore(root).dir("258", "258-20261129040735", 2);
    rmSync(dir, { recursive: true });
    const run = vi.fn(() => ({ ok: true, out: "" }));
    // 配置读到了但没配 artifacts.s3：不跑 aws。 / The config reads fine but artifacts.s3 is unset: no aws.
    const noS3 = await runA((a) => inspect(a, root, { loadProject: async () => ({}), run }), ["258-20261129040735"]);
    expect(run).not.toHaveBeenCalled();
    expect(noS3).toContain("✗");
    // 配置读不到（loadProject 抛错）：跳过补下载、不告警，结果一样。 / The config is unreadable (loadProject throws): the backfill is skipped, no warning, same result.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unreadable = await runA((a) => inspect(a, root, { loadProject: noConfig, run }), ["258-20261129040735"]);
    expect(run).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(unreadable).toBe(noS3);
  });
});

// M3 出口（#225）：inspect 补上环境、日志位置和下一步可执行的操作。 / M3 exit (#225): inspect adds the environment, the log location and the allowed next actions.
describe("inspect 的环境与下一步（#225）", () => {
  const st = (over: Partial<DeliveryState> = {}): DeliveryState => ({
    repo: "/r", issue: "7", delivery: "7-20261201000000", attempt: 1, attempts: 1, phase: "gate", phaseResult: "running", baseSha: "b", headSha: "a", ...over,
  });
  const id = "7-20261201000000";

  it("envLine：有 env 时列架构、镜像、工具链、配置（哈希截 12 位），没有时 undefined", () => {
    setTermLanguage("zh", {});
    expect(envLine(st({ env: { arch: "arm64", imageId: "sha256:" + "1".repeat(64), toolchain: "2".repeat(64), config: "3".repeat(16) } }))).toBe(`环境: arm64 image ${"1".repeat(12)} toolchain ${"2".repeat(12)} config ${"3".repeat(12)}`);
    expect(envLine(st({ env: { arch: "arm64", config: "3".repeat(16), lockHash: "4".repeat(64) } }))).toBe(`环境: arm64 image ? toolchain ? config ${"3".repeat(12)} lock ${"4".repeat(12)}`);
    expect(envLine(st())).toBeUndefined();
  });

  it("nextActions：在跑只能 cancel；失败且没控制进程可 retry / resume；取消后可 retry / resume；已结束、不是当前交付给原因", () => {
    setTermLanguage("zh", {});
    expect(nextActions(st(), id, true)).toBe(`sandpipe cancel ${id}`);
    expect(nextActions(st({ phaseResult: "failed" }), id, false)).toBe(`sandpipe retry ${id}, sandpipe resume ${id}`);
    expect(nextActions(st({ phaseResult: "cancelled" }), id, true)).toBe(`sandpipe retry ${id}, sandpipe resume ${id}`);
    expect(nextActions(st({ phase: "prep", phaseResult: "failed" }), id, false)).toBe(`sandpipe retry ${id}`);
    expect(nextActions(st({ phase: "ended", phaseResult: "ok" }), id, false)).toBe("无（交付已结束）");
    expect(nextActions(st({ delivery: "7-20261202000000" }), id, false)).toBe("无（不是这个议题的当前交付）");
    expect(nextActions(null, id, false)).toBe("无（不是这个议题的当前交付）");
    expect(nextActions(st({ phaseResult: "failed" }), id, false, (k) => k === "retry")).toBe(`（已请求重试）, sandpipe resume ${id}`);
    expect(nextActions(st(), id, true, (k) => k === "cancel")).toBe("（已请求取消）");
  });

  it("nextActions：cancel 一项用第五个参数 cancelLeaseValid（默认取 leaseValid，老调用点不变；#1165）", () => {
    setTermLanguage("zh", {});
    // running + leaseValid=false：cancel 不列（idle），retry / resume 照旧列得上。 / running with leaseValid=false:
    // no cancel (idle), retry / resume still listed.
    expect(nextActions(st(), id, false)).toBe(`sandpipe retry ${id}, sandpipe resume ${id}`);
    // 第五个参数放开 cancel：inspect 对遗留交付传原始租约有效性，cancel 与 retry / resume 并列。 / The fifth
    // argument re-enables cancel: inspect passes the raw lease validity for stale deliveries, cancel joins retry / resume.
    expect(nextActions(st(), id, false, () => false, true)).toBe(`sandpipe cancel ${id}, sandpipe retry ${id}, sandpipe resume ${id}`);
    // 反向也成立：leaseValid=true、cancelLeaseValid=false 时只少 cancel 一项。 / And the other way: leaseValid=true
    // with cancelLeaseValid=false loses exactly the cancel item.
    expect(nextActions(st({ phaseResult: "failed" }), id, true, () => false, false)).toBe(`sandpipe retry ${id}, sandpipe resume ${id}`);
  });

  it("inspect 输出带环境、日志路径和下一步（用注入的租约探测）", async () => {
    const root = seeded();
    const cur = readDeliveryState(root, "258")!;
    saveDeliveryState(root, { ...cur, env: { arch: "arm64", imageId: "9".repeat(64), toolchain: "8".repeat(64), config: "7".repeat(16) } });
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig, ...deps() }), ["258-20261129040735"]);
    expect(out).toContain("环境: arm64 image 999999999999");
    expect(out).toContain(".sandcastle/logs/sandcastle-issue-258-*.log");
    expect(out).toContain("下一步可执行: sandpipe cancel 258-20261129040735");
  });

  it("外部额度的失败事件下加一行提示和下一步（#391）：写明不是代码失败，最后落到 sandpipe retry", async () => {
    const root = seeded();
    appendEvent(
      { at: "2026-11-29T04:10:00.000Z", issue: "258", delivery: "258-20261129040735", attempt: 2, phase: "merge", class: "resource", reason: EXTERNAL_QUOTA_REASON },
      root,
    );
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig, ...deps() }), ["258-20261129040735"]);
    expect(out).toContain("外部额度问题（不是代码失败）");
    expect(out).toContain("Settings → Billing");
    expect(out).toContain("等限流恢复");
    expect(out).toContain("sandpipe retry 258-20261129040735");
    expect(out).toContain("人工合并 PR");
  });

  it("限额事件的失败事件下加一行：档案、恢复时间和 sandpipe limits clear（#636）；没有 until 时恢复时间未知", async () => {
    const root = seeded();
    appendEvent(
      { at: "2026-11-29T04:10:00.000Z", issue: "258", delivery: "258-20261129040735", attempt: 2, phase: "implement", class: "resource", reason: "usage limit", profile: "opus", until: "2026-11-26T06:22:00.000Z" },
      root,
    );
    // 认不出重置时间的事件不带 until（#636 的决定）：显示恢复时间未知。
    // An event whose reset time was unreadable carries no until (#636's decision): an unknown recovery time shows.
    appendEvent(
      { at: "2026-11-29T04:11:00.000Z", issue: "258", delivery: "258-20261129040735", attempt: 2, phase: "review", class: "resource", reason: "usage limit", profile: "glm" },
      root,
    );
    const out = await runA((a) => inspect(a, root, { loadProject: noConfig, ...deps() }), ["258-20261129040735"]);
    expect(out).toContain(`档案 opus，恢复时间 ${new Date("2026-11-26T06:22:00.000Z").toLocaleString()}`);
    expect(out).toContain("sandpipe limits clear opus");
    expect(out).toContain("档案 glm，恢复时间未知");
    expect(out).toContain("sandpipe limits clear glm");
  });
});
