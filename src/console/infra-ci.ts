// 控制台「运行环境」页 CI 块（#1125，#1115 第二片）的服务端判断：GitHub 汇总 sandpipe 开着的 PR 的检查状态与
// 排队时长，GitLab 列 Runner 与排队 job 数。GET /api/infra/ci 由 #1126 的页面在打开 CI 块或按刷新按钮时按需调
// （不进每 2 秒的 SSE），服务端用 ciCache 缓存 60 秒（server.ts），`?refresh=1` 跳过缓存重拉。按
// project.forge.name 识别平台。不新增 forge 方法——src/forges/(github|gitlab).ts 受保护，PrCheck 也没有
// queued / in_progress 区分和时间字段，所以在控制台模块里直接调 gh / glab：同步 execFileSync（execRun 自带
// cwd 与 20 秒超时）。代价已接受（ADR 0018）：GitHub 每个 PR 单独一次 `gh pr checks` 同步调用，会阻塞 SSE，
// PR 数上限 50——最坏 51 次子进程、每次最多 20 秒。pr list 带 `--search head:sandcastle/` 让服务端先筛再截断，
// 回满 50 条时 github 结果带 truncated: true，告诉页面列表可能不完整（本地前缀 / 非跨仓库筛选留作兜底）。任何查询失败一律 fail-closed 成「未知」带原因：pr list
// 失败、非 JSON、形状不对整块 unknown；单个 PR 的 checks 失败或认不出的检查状态只让那条 PR unknown，绝不默认
// 算通过。排队检查的 startedAt 缺失或零值（0001-01-01T00:00:00Z）时 oldestQueuedSec 给 null（页面显示
// 「等待时长未知」），不标黄。GitLab 的 runners / pending 两部分各自独立 fail-closed；Runner 判定用 #1124 的
// parseRunners（doctor 与本页同一份口径），#1252 起两次 Runner 查询都经 listRunnerPages 按 per_page=100 翻页
// 读完（Runner 超 20 台不再只看到第一页），是否带 sandpipe 标签另跑一次 tag_list=sandpipe 的查询、按返回的
// id 集合判断（id 为 null 的记 false；tag 查询失败整块 runners 按 unknown，不能默认 false），不带
// findOnlineRunner 的 type=project_type 过滤——群组 Runner 和共享 Runner 也要看到。不可信文本（分支名、
// 认不出的检查状态、原因）在这里 sanitize + clip（ADR 0020 的前两层），秘密的替换由 server.ts 把整串 JSON
// 过 consoleRedactor 兜底。检查名不进返回值（只有计数），少一层暴露面。本模块不产页面文案，页面文案走
// #1126 的 page.ts 隐藏 span。
// The infra page's CI block judgment (#1125, the second slice of #1115), server side: GitHub sums up the check
// states and queue ages of the open PRs sandpipe owns, GitLab lists runners and pending job counts. GET
// /api/infra/ci is fetched on demand by #1126's page when the CI block opens or its refresh button is pressed
// (never inside the 2-second SSE), cached server-side for 60 seconds by ciCache (server.ts), and `?refresh=1`
// skips the cache. The platform is picked by project.forge.name. No new forge methods — src/forges/(github|gitlab).ts
// is protected, and PrCheck has no queued / in_progress split or time fields, so this module shells out to gh /
// glab directly: synchronous execFileSync (execRun carries its own cwd and a 20-second timeout). The cost is
// accepted (ADR 0018): GitHub runs one synchronous `gh pr checks` per PR, which stalls the SSE, with a cap of 50
// PRs — at worst 51 subprocesses, each up to 20 seconds. pr list carries `--search head:sandcastle/` so the server
// filters before truncating, and a full 50 rows sets truncated: true on the github result, telling the page the
// list may be incomplete (the local prefix / not-cross-repository filter stays as a backstop). Any failed query fails closed into "unknown" with a
// reason: a failed pr list, non-JSON or a wrong shape makes the whole block unknown; a PR whose checks call fails
// or whose check states are unrecognized marks just that PR unknown, never defaulting to a pass. When a queued
// check's startedAt is missing or a zero value (0001-01-01T00:00:00Z), oldestQueuedSec is null (the page shows
// "wait unknown") and no warning is raised. GitLab's runners / pending halves fail closed independently; the
// runner verdict rides #1124's parseRunners (one set of rules shared with doctor); since #1252 both runner
// queries go through listRunnerPages and read to the end with per_page=100 (past 20 runners the page no longer
// sees only the first page), and the sandpipe tag is judged
// by a separate tag_list=sandpipe query's id set (id null records false; a failed tag query makes the whole
// runners half unknown, never defaulting to false), without findOnlineRunner's type=project_type filter — group
// and shared runners must show up too. Untrusted text (branch names, unrecognized check states, reasons) goes
// through sanitize + clip here (the first two layers of ADR 0020), with secret replacement as the backstop when
// server.ts passes the whole JSON string through consoleRedactor. Check names never enter the result (counts
// only), keeping one exposure fewer. This module emits no page copy; copy rides #1126's page.ts hidden spans.
import { execFileSync } from "node:child_process";
import { listRunnerPages, parseRunnerItems, type GitlabRunner } from "../gitlab-runners.ts";
import type { TryResult } from "../shell.ts";
import { clipText, sanitizeText } from "./redact.ts";
import { t } from "../term.ts";

/** gh / glab 单次调用的超时：接口按需调用，等不起默认的 10 分钟。 / One gh / glab call's timeout: an on-demand endpoint cannot wait the default 10 minutes. */
export const CI_TIMEOUT_MS = 20_000;

/** CI 结果的缓存时长（#1125）：页面上按钮按出来刷新，60 秒内的请求回同一份。 / The CI answer's cache duration (#1125): the page's refresh button fetches, requests within 60 seconds share one answer. */
export const CI_CACHE_MS = 60_000;

/** 每条 PR 的排队等待超过 10 分钟带 warn（页面标黄用）。 / A PR queued past 10 minutes carries warn (the page flags it). */
const WARN_QUEUED_SEC = 600;

/** GitHub 一次最多看多少个开着的 PR：每个 PR 还要一次同步的 checks 调用，太多会长时间卡住 SSE。 / How many open PRs GitHub looks at per call: each PR costs another synchronous checks call, too many would stall the SSE for a long time. */
const PR_LIMIT = 50;

/** GitLab 排队 job 的一页大小：满一页说明还有更多，页面写「至少 N」。 / The GitLab pending-jobs page size: a full page means more exist, the page says "at least N". */
const PENDING_PAGE = 100;

/** sandpipe 开的分支前缀与共享标签。 / The branch prefix sandpipe opens and the shared tag. */
const BRANCH_PREFIX = "sandcastle/";
const TAG = "sandpipe";

/** 不可信文本的清洗上限：分支名 80、原因 300、认不出的状态值 40。 / Clip caps for untrusted text: branch names 80, reasons 300, unrecognized state values 40. */
const CLIP_BRANCH = 80;
const CLIP_REASON = 300;
const CLIP_VALUE = 40;

/** collectCi 的平台查询函数：cmd + 参数数组，TryResult 形状（只有 gh 退出码 8 时 ok 照 true、out 是 stdout，其余非零退出一律 ok:false，见 execRun）。 / The forge-command function collectCi queries with: cmd plus an argument array, TryResult-shaped (only gh's exit 8 reads as ok with out the stdout; every other non-zero exit is ok:false — see execRun). */
export type CiRun = (cmd: string, args: string[]) => TryResult;

/** mergeRequires.checks 的三档（startConsole 的 ci.checks 类型）。 / The three mergeRequires.checks modes (startConsole's ci.checks type). */
export type CiChecks = "none" | "required" | "all";

/** startConsole 的 ci 依赖：forge 名与 checks 档由 ui() 从项目配置取，run / now 测试注入（缺省 execRun + 注入 now）。 / startConsole's ci deps: the forge name and checks mode come from the project config via ui(), run / now are injectable for tests (defaults execRun and the injected now). */
export type CiConfig = { forge: string; checks: CiChecks; run?: CiRun; now?: () => number };

/** GitHub 一条 PR 的检查汇总：排队 / 运行中 / 失败 / 通过计数、最早一个排队中检查已等的秒数（等待未知为 null）、标黄标记（等待超过 10 分钟），加 +/− 行数（#1305：pr list 带回 additions / deletions，两个都校验过才带、缺一个就不带）。 / One PR's check summary on GitHub: queued / running / failed / passed counts, the seconds the oldest queued check has waited (null when the wait is unknown), the flag mark (waiting past 10 minutes), plus the +/- line counts (#1305: additions / deletions come back from pr list, carried only when both validate, dropped when either is missing). */
export type PrCi = { number: number; branch: string; queued: number; running: number; failed: number; passed: number; oldestQueuedSec: number | null; warn: boolean; additions?: number; deletions?: number };

/** GitHub 一条 PR 的行：汇总，或这条 PR 查不了 / 状态认不出时的 unknown 带原因（fail-closed，绝不默认算通过）；行数与 checks 无关，两种形状都照带。 / One GitHub PR's row: the summary, or unknown with a reason when this PR can't be queried or its states are unrecognized (fail-closed, never defaulting to a pass); the line counts are independent of checks, carried in both shapes. */
export type PrCiRow = PrCi | { number: number; branch: string; unknown: { reason: string }; additions?: number; deletions?: number };

/** GitLab 的 Runner 半块：列表（parseRunners 的判定加 sandpipe 标签标记），或查询 / 解析失败时的 unknown 带原因。 / GitLab's runners half: the list (parseRunners's verdict plus the sandpipe-tag mark), or unknown with a reason when the query or parse fails. */
export type CiRunners = { ok: true; runners: (GitlabRunner & { sandpipe: boolean })[] } | { ok: false; reason: string };

/** GitLab 的排队 job 半块：条数与「至少 N」标记（满一页 100 条时为 true），或查询失败时的 unknown 带原因。 / GitLab's pending-jobs half: the count plus an "at least N" mark (true on a full 100-item page), or unknown with a reason when the query fails. */
export type CiPending = { ok: true; jobs: number; atLeast: boolean } | { ok: false; reason: string };

/** GET /api/infra/ci 的返回：off（checks: "none"，合并不等 CI）、unknown（整块查不了，带脱敏原因）、github（PR 汇总列表，truncated 为 true 表示 gh pr list 回满了 50 条上限、列表可能不完整）或 gitlab（runners / pending 两半各自可 unknown）。 / What GET /api/infra/ci answers: off (checks: "none", merging doesn't wait for CI), unknown (the whole block can't be queried, with a redacted reason), github (per-PR summaries; truncated true means gh pr list hit its 50-row cap and the list may be incomplete) or gitlab (runners / pending halves, each independently unknown). */
export type InfraCi =
  | { kind: "off" }
  | { kind: "unknown"; reason: string }
  | { kind: "github"; prs: PrCiRow[]; truncated: boolean }
  | { kind: "gitlab"; runners: CiRunners; pending: CiPending };

/** summarizeChecks 的结果：四格计数与排队等待，或这份检查返回认不出（让整条 PR unknown）。 / summarizeChecks's result: the four counts plus the queue age, or an unrecognized checks return (making the whole PR unknown). */
export type CheckSummary =
  | { ok: true; queued: number; running: number; failed: number; passed: number; oldestQueuedSec: number | null; warn: boolean }
  | { ok: false; reason: string };

/** state 的这几种算排队（gh 的 QUEUED、PENDING、WAITING、REQUESTED）；IN_PROGRESS 算运行中，其余按 bucket 归类。 / These states count as queued (gh's QUEUED, PENDING, WAITING, REQUESTED); IN_PROGRESS counts as running, the rest classify by bucket. */
const QUEUED_STATES = new Set(["QUEUED", "PENDING", "WAITING", "REQUESTED"]);

/** 原因统一收成一行再剥控制 / 双向字符、按码点截短（页面上原因只占一行；秘密的替换由 server.ts 整串兜底）。 / Reasons collapse to one line, then shed control / bidi characters and clip by code point (a reason takes one page line; secret replacement stays server.ts's whole-string backstop). */
const cleanReason = (s: string): string => clipText(sanitizeText(s.replace(/\s+/g, " ").trim()), CLIP_REASON);

/** 认不出的状态值进原因前先收成短字符串：字符串原样、其余 JSON 化，剥控制字符后截短。 / An unrecognized state value collapses into a short string before entering a reason: strings as-is, everything else JSON'd, control characters stripped, then clipped. */
const valueText = (v: unknown): string => {
  let s: string;
  if (typeof v === "string") s = v;
  else if (typeof v === "object" && v !== null) s = JSON.stringify(v);
  else s = String(v);
  return clipText(sanitizeText(s), CLIP_VALUE);
};

/**
 * 排队检查的 startedAt：缺失、空串、解析不了或零值（0001-01-01T00:00:00Z，Date.parse 是负数）都算「等待未知」回 null。
 * A queued check's startedAt: missing, empty, unparsable or a zero value (0001-01-01T00:00:00Z — Date.parse goes negative) all read as "wait unknown", returning null.
 */
const startedAtMs = (v: unknown): number | null => {
  if (typeof v !== "string" || v === "") return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

/**
 * 纯函数：解析 `gh pr checks <n> --json name,state,bucket,startedAt` 的 stdout，给四格计数与排队等待。
 * state 是 QUEUED / PENDING / WAITING / REQUESTED 算排队，IN_PROGRESS 算运行中，其余按 bucket 归类（fail / cancel
 * 算失败，pass / skipping 算通过）；认不出的 state / bucket 组合让整条 PR unknown（ok: false），绝不默认算通过。
 * 排队检查的 startedAt 缺失或零值时等待未知（oldestQueuedSec null、不标黄）；排队等待超过 10 分钟带 warn。
 * Pure: parses the stdout of `gh pr checks <n> --json name,state,bucket,startedAt` into the four counts and the
 * queue age. State QUEUED / PENDING / WAITING / REQUESTED counts queued, IN_PROGRESS counts running, the rest
 * classify by bucket (fail / cancel as failed, pass / skipping as passed); an unrecognized state / bucket
 * combination makes the whole PR unknown (ok: false), never defaulting to a pass. A queued check's missing or
 * zero startedAt leaves the wait unknown (oldestQueuedSec null, no flag); waiting past 10 minutes carries warn.
 */
export function summarizeChecks(json: string, now: number): CheckSummary {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, reason: t("gh 的检查返回不是 JSON", "gh's checks output isn't JSON") };
  }
  if (!Array.isArray(raw)) return { ok: false, reason: t("gh 的检查返回不是数组", "gh's checks output isn't an array") };
  let queued = 0;
  let running = 0;
  let failed = 0;
  let passed = 0;
  let oldestStartedAt: number | null = null;
  let queuedWithoutStartedAt = false;
  for (const item of raw) {
    if (typeof item !== "object" || item === null)
      return { ok: false, reason: t("检查列表里有元素不是对象", "a checks-list element isn't an object") };
    const r = item as Record<string, unknown>;
    if (typeof r.state !== "string")
      return { ok: false, reason: t(`一项检查缺字符串 state（${valueText(r.state)}）`, `a check lacks a string state (got ${valueText(r.state)})`) };
    if (QUEUED_STATES.has(r.state)) {
      queued++;
      // 有一个排队检查不知道开始时刻，「最早」就推不出来：等待未知（fail-closed，不标黄）。 / One queued check without
      // a start time makes "the oldest" underivable: the wait is unknown (fail-closed, no flag).
      const at = startedAtMs(r.startedAt);
      if (at === null) queuedWithoutStartedAt = true;
      else oldestStartedAt = oldestStartedAt === null ? at : Math.min(oldestStartedAt, at);
      continue;
    }
    if (r.state === "IN_PROGRESS") {
      running++;
      continue;
    }
    // 剩下的按 bucket 归类；认不出的组合让整条 PR unknown，绝不默认算通过。 / The rest classify by bucket; an
    // unrecognized combination makes the whole PR unknown, never defaulting to a pass.
    if (r.bucket === "fail" || r.bucket === "cancel") {
      failed++;
      continue;
    }
    if (r.bucket === "pass" || r.bucket === "skipping") {
      passed++;
      continue;
    }
    return {
      ok: false,
      reason: t(`一项检查的状态认不出：state ${valueText(r.state)}、bucket ${valueText(r.bucket)}`, `a check's state is unrecognized: state ${valueText(r.state)}, bucket ${valueText(r.bucket)}`),
    };
  }
  const oldestQueuedSec =
    queued === 0 || queuedWithoutStartedAt || oldestStartedAt === null ? null : Math.max(0, Math.floor((now - oldestStartedAt) / 1000));
  return { ok: true, queued, running, failed, passed, oldestQueuedSec, warn: oldestQueuedSec !== null && oldestQueuedSec > WARN_QUEUED_SEC };
}

/**
 * 默认的平台查询：execFileSync 参数数组、cwd 是仓库根（gh / glab 都要站在仓库里才认得出项目）、20 秒超时。
 * `gh pr checks` 有检查在跑时以 8 退出、stdout 里仍有 JSON（trySh 只回 stderr、拿不到 stdout），所以只有
 * cmd 是 gh 且退出码正好 8、stdout 非空时才拿 stdout 照成功算；其余非零退出（gh 的其他退出码、glab 的任何
 * 非零退出、超时）一律 ok:false，回 stderr 当原因，下游显示「未知」——不因 stdout 里碰巧有 JSON 就 fail-open。
 * 没有检查时 gh 的 stderr 含 no checks reported，由 prRow 按合法的 0 项处理。
 * The default forge-command runner: execFileSync with an argument array, cwd at the repo root (gh / glab only
 * recognize the project standing in it) and a 20-second timeout. `gh pr checks` exits 8 while checks are pending
 * with the JSON still in stdout (trySh only hands back stderr and loses the stdout), so only cmd gh exiting exactly
 * 8 with non-empty stdout reads the stdout as success; every other non-zero exit (gh's other codes, any non-zero
 * glab exit, a timeout) is ok:false with stderr as the reason and shows "unknown" downstream — JSON that happens to
 * sit in stdout never makes it fail open. With no checks at all gh's stderr carries "no checks reported", which
 * prRow treats as legitimate zeros.
 */
export const execRun = (root: string, timeoutMs = CI_TIMEOUT_MS): CiRun => (cmd, args) => {
  try {
    return { ok: true as const, out: execFileSync(cmd, args, { cwd: root, timeout: timeoutMs, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() };
  } catch (e) {
    const err = e as { status?: unknown; stdout?: unknown; stderr?: unknown };
    const stdout = typeof err.stdout === "string" ? err.stdout.trim() : "";
    if (cmd === "gh" && err.status === 8 && stdout !== "") return { ok: true as const, out: stdout };
    return { ok: false as const, out: typeof err.stderr === "string" && err.stderr !== "" ? err.stderr : String(e) };
  }
};

/**
 * 60 秒缓存（#1125）：{ at, value } 存 collectCi 的结构化结果，缓存期内序列化结果 byte 级一致；refresh 为
 * true 时 get 必回 null（`?refresh=1` 跳过缓存重拉）。now 由调用方注入（server.ts 用 startConsole 的时钟）。
 * The 60-second cache (#1125): { at, value } keeps collectCi's structured result, serialized byte-identical
 * within the window; get always answers null when refresh is true (`?refresh=1` skips the cache and re-pulls).
 * now is injected by the caller (server.ts winds it with startConsole's clock).
 */
export function ciCache(ttlMs = CI_CACHE_MS): { get(now: number, refresh: boolean): InfraCi | null; put(value: InfraCi, now: number): void } {
  let entry: { at: number; value: InfraCi } | null = null;
  return {
    get(now: number, refresh: boolean): InfraCi | null {
      if (refresh || entry === null || now - entry.at >= ttlMs) return null;
      return entry.value;
    },
    put(value: InfraCi, now: number): void {
      entry = { at: now, value };
    },
  };
}

/** GitHub 分支的 gh 调用：列出本仓库开着的 PR——`--search head:sandcastle/` 让 GitHub 服务端先筛分支再按 --limit 截断（否则非 sandcastle 的 PR 一多就把 sandpipe 的挤出前 50 条），本地的前缀与非跨仓库筛选照旧留作兜底；每条 PR 再单独查一次检查。 / The GitHub branch's gh calls: list this repo's open PRs — `--search head:sandcastle/` makes GitHub filter branches server-side before --limit truncates (otherwise enough non-sandcastle PRs would push sandpipe's out of the first 50), with the local prefix and not-cross-repository filter kept as a backstop; then one checks query per PR. */
const ghPrListArgs = ["pr", "list", "--state", "open", "--search", `head:${BRANCH_PREFIX}`, "--json", "number,headRefName,isCrossRepository,additions,deletions", "--limit", String(PR_LIMIT)];
const ghChecksArgs = (number: number): string[] => ["pr", "checks", String(number), "--json", "name,state,bucket,startedAt"];

/** 没有任何检查（gh 的 stderr 含 no checks reported）：合法的 0 项，四格全 0、等待未知、不标黄。 / No checks at all (gh's stderr carries "no checks reported"): legitimate zeros — all four counts 0, wait unknown, no flag. */
const emptyPrCi = (number: number, branch: string): PrCi => ({ number, branch, queued: 0, running: 0, failed: 0, passed: 0, oldestQueuedSec: null, warn: false });

/** 一条 PR 的检查汇总（调用 gh pr checks）：调用失败（无检查除外）或状态认不出时这条 PR unknown 带原因；lines 是 pr list 校验过的 +/− 行数，三种结局照抄（#1305）。 / One PR's check summary (calls gh pr checks): a failed call (barring "no checks") or unrecognized states marks this PR unknown with a reason; lines is the +/- counts pr list already validated, copied into all three outcomes (#1305). */
const prRow = (run: CiRun, number: number, branch: string, now: number, lines: { additions?: number; deletions?: number } = {}): PrCiRow => {
  const cleanBranch = clipText(sanitizeText(branch), CLIP_BRANCH);
  const res = run("gh", ghChecksArgs(number));
  if (!res.ok) {
    if (/no checks reported/i.test(res.out)) return { ...emptyPrCi(number, cleanBranch), ...lines };
    return { number, branch: cleanBranch, unknown: { reason: cleanReason(t(`查 PR #${number} 的检查失败：${res.out}`, `checking PR #${number} failed: ${res.out}`)) }, ...lines };
  }
  const sum = summarizeChecks(res.out, now);
  if (!sum.ok) return { number, branch: cleanBranch, unknown: { reason: cleanReason(sum.reason) }, ...lines };
  return { number, branch: cleanBranch, queued: sum.queued, running: sum.running, failed: sum.failed, passed: sum.passed, oldestQueuedSec: sum.oldestQueuedSec, warn: sum.warn, ...lines };
};

/** GitHub 块：pr list 失败、非 JSON 或形状不对整块 unknown（fail-closed，跟 parseRunners 一个口径）；每个 PR 的检查单独查、单独失败。 / The GitHub block: a failed pr list, non-JSON or a wrong shape makes the whole block unknown (fail-closed, parseRunners's rule); each PR's checks fail on their own. */
const githubCi = (run: CiRun, now: number): InfraCi => {
  const res = run("gh", ghPrListArgs);
  if (!res.ok) return { kind: "unknown", reason: cleanReason(t(`查开着的 PR 失败：${res.out}`, `listing open PRs failed: ${res.out}`)) };
  let raw: unknown;
  try {
    raw = JSON.parse(res.out);
  } catch {
    return { kind: "unknown", reason: cleanReason(t("gh 的 PR 列表不是 JSON", "gh's PR list isn't JSON")) };
  }
  if (!Array.isArray(raw)) return { kind: "unknown", reason: cleanReason(t("gh 的 PR 列表不是数组", "gh's PR list isn't an array")) };
  const prs: PrCiRow[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null)
      return { kind: "unknown", reason: cleanReason(t("PR 列表里有元素不是对象", "a PR-list element isn't an object")) };
    const r = item as Record<string, unknown>;
    // 三个字段缺一都算形状不对（gh --json 一定带回它们）：整块 unknown，绝不把看不懂的装成没有 PR。
    // A missing field among the three is a wrong shape (gh --json always carries them): the whole block goes
    // unknown, never dressing up the unreadable as "no PRs".
    const number = r.number;
    if (typeof number !== "number" || !Number.isSafeInteger(number))
      return { kind: "unknown", reason: cleanReason(t("PR 列表里有元素缺数字 number", "a PR-list element lacks a numeric number")) };
    if (typeof r.headRefName !== "string")
      return { kind: "unknown", reason: cleanReason(t("PR 列表里有元素缺字符串 headRefName", "a PR-list element lacks a string headRefName")) };
    if (typeof r.isCrossRepository !== "boolean")
      return { kind: "unknown", reason: cleanReason(t("PR 列表里有元素缺布尔 isCrossRepository", "a PR-list element lacks a boolean isCrossRepository")) };
    // 只看 sandpipe 自己开的 PR：分支前缀 sandcastle/ 且非跨仓库；其余的不进列表（这是筛选条件，不是失败）。
    // Only PRs sandpipe opened itself: branch prefix sandcastle/ and not cross-repository; the rest stay out of
    // the list (a filter, not a failure).
    if (r.isCrossRepository || !r.headRefName.startsWith(BRANCH_PREFIX)) continue;
    // +/− 行数（#1305）：两个都校验过（非负安全整数）才照抄；缺一个或形状不对就两个都不带——页面画「—」，不算失败。
    // The +/- counts (#1305): copied through only when both validate (non-negative safe integers); a missing or
    // malformed one drops both — the page draws "—", no failure.
    const additions = r.additions;
    const deletions = r.deletions;
    const lines =
      typeof additions === "number" && Number.isSafeInteger(additions) && additions >= 0 && typeof deletions === "number" && Number.isSafeInteger(deletions) && deletions >= 0 ? { additions, deletions } : {};
    prs.push(prRow(run, number, r.headRefName, now, lines));
  }
  // 回的条数正好等于上限：后面可能还有，告诉页面这不是完整数据（按筛选前的条数判，筛掉的也占名额）。
  // Exactly the limit came back: more may exist, so tell the page this isn't the full picture (judged on the
  // pre-filter count — filtered-out rows used up slots too).
  return { kind: "github", prs, truncated: raw.length >= PR_LIMIT };
};

/** 带标签查询返回的 id 集合（#1252 起收 listRunnerPages 拼好的数组）：元素必须是对象（形状不对 fail-closed），id 不是有限安全整数的元素进不了集合（照 parseRunners 对 id 的宽口径）。 / The id set from the tagged-runners query (since #1252 it takes the array listRunnerPages concatenated): elements must be objects (a wrong shape fails closed); elements whose id isn't a finite safe integer never join the set (parseRunners's lenient id rule). */
const parseTaggedIds = (items: unknown[]): { ok: true; ids: Set<number> } | { ok: false; kind: "shape" } => {
  const ids = new Set<number>();
  for (const item of items) {
    if (typeof item !== "object" || item === null) return { ok: false, kind: "shape" };
    const id = (item as Record<string, unknown>).id;
    if (typeof id === "number" && Number.isSafeInteger(id)) ids.add(id);
  }
  return { ok: true, ids };
};

/** GitLab 的 runners 半块：两次查询都经 listRunnerPages 翻页读完（#1252，Runner 超 20 台不再误报），parseRunnerItems 判定 + tag_list 查询按 id 集合标 sandpipe；任何一步失败整半块 unknown（不能默认 false）。 / GitLab's runners half: both queries go through listRunnerPages and read to the end (#1252, no more misreporting past 20 runners), parseRunnerItems's verdict plus a tag_list query marking sandpipe by the id set; any failing step makes the half unknown (never defaulting to false). */
const gitlabRunners = (run: CiRun): CiRunners => {
  const res = listRunnerPages(run, "projects/:id/runners");
  if (!res.ok)
    return { ok: false, reason: cleanReason(t(`查项目可用的 Runner 失败：${res.reason}`, `listing the runners available to the project failed: ${res.reason}`)) };
  const parsed = parseRunnerItems(res.items);
  if (!parsed.ok)
    return { ok: false, reason: cleanReason(t(`Runner 列表解析不了（${parsed.kind}）：${parsed.reason}`, `the runners list doesn't parse (${parsed.kind}): ${parsed.reason}`)) };
  const tag = listRunnerPages(run, `projects/:id/runners?tag_list=${TAG}`);
  if (!tag.ok)
    return { ok: false, reason: cleanReason(t(`查带 ${TAG} 标签的 Runner 失败：${tag.reason}`, `listing runners tagged ${TAG} failed: ${tag.reason}`)) };
  const ids = parseTaggedIds(tag.items);
  if (!ids.ok)
    return { ok: false, reason: cleanReason(t(`带 ${TAG} 标签的 Runner 返回解析不了（${ids.kind}）`, `the tagged-runners list doesn't parse (${ids.kind})`)) };
  // id 推不出的 Runner（null）没法跟集合比对，记 false。 / A runner whose id is underivable (null) can't be
  // matched against the set and records false.
  return { ok: true, runners: parsed.runners.map((r) => ({ ...r, sandpipe: r.id !== null && ids.ids.has(r.id) })) };
};

/** GitLab 的排队 job 半块：只数条数（元素形状不影响计数，不逐项校验），满一页（100）标 atLeast——页面写「至少 100」。 / GitLab's pending-jobs half: counts rows only (element shapes don't affect the count, so they're not validated per item); a full page (100) sets atLeast — the page says "at least 100". */
const gitlabPending = (run: CiRun): CiPending => {
  const res = run("glab", ["api", `projects/:id/jobs?scope[]=pending&per_page=${PENDING_PAGE}`]);
  if (!res.ok) return { ok: false, reason: cleanReason(t(`查排队中的 job 失败：${res.out}`, `listing pending jobs failed: ${res.out}`)) };
  let raw: unknown;
  try {
    raw = JSON.parse(res.out);
  } catch {
    return { ok: false, reason: cleanReason(t("排队 job 的返回不是 JSON", "the pending-jobs output isn't JSON")) };
  }
  if (!Array.isArray(raw)) return { ok: false, reason: cleanReason(t("排队 job 的返回不是数组", "the pending-jobs output isn't an array")) };
  return { ok: true, jobs: raw.length, atLeast: raw.length >= PENDING_PAGE };
};

/**
 * 纯函数（注入 run）：按平台查 CI 状态。checks: "none" 合并不等 CI，直接 off（不调任何命令）；forge 读不到
 * 或认不出回 unknown；github / gitlab 各自走自己的查询，失败 fail-closed。
 * Pure (run injected): queries the CI status by platform. checks: "none" — merging doesn't wait for CI — answers
 * off straight away (no command runs); an unreadable or unrecognized forge answers unknown; github / gitlab each
 * run their own queries, failing closed.
 */
export function collectCi(o: { forge?: string; checks?: CiChecks }, run: CiRun, now: number): InfraCi {
  if (o.checks === "none") return { kind: "off" };
  if (typeof o.forge !== "string" || o.forge === "")
    return { kind: "unknown", reason: cleanReason(t("项目配置读不到，查不了 CI 状态", "the project config is unreadable; the CI status can't be queried")) };
  if (o.forge === "github") return githubCi(run, now);
  if (o.forge === "gitlab") return { kind: "gitlab", runners: gitlabRunners(run), pending: gitlabPending(run) };
  return { kind: "unknown", reason: cleanReason(t(`不支持的平台：${o.forge}`, `unsupported forge: ${o.forge}`)) };
}
