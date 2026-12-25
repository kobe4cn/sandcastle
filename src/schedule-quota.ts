// 调度轮碰到 GitHub 限流的整轮跳过（#482）：一次瞬时限流（GraphQL 的 API rate limit already exceeded，也可能是
// secondary rate limit）不该结束整个控制进程——S2 验收里 46 分钟时一次限流就退出、扔下 15 个议题。判断抽成纯函数，
// 只认 events.ts 的 EXTERNAL_QUOTA；不进 lifecycle.ts 是因为那边 import 了 events，反向会成环。
// The scheduling pass skipping a whole pass on a GitHub rate limit (#482): one short-lived limit (GraphQL's
// "API rate limit already exceeded", or a secondary rate limit) must not end the whole control process — the S2
// acceptance run exited on a single hit at minute 46, dropping 15 tickets. The check is a pure function matching only
// events.ts's EXTERNAL_QUOTA; it doesn't live in lifecycle.ts because that module imports events and importing back would cycle.
import { EXTERNAL_QUOTA } from "./events.ts";

/** 调度轮连续碰到限流的上限（#482 的局部取舍：常量 10、和 TRANSIENT 的 3 轮分开计数）。 / The cap on scheduling passes hitting a rate limit consecutively (a #482 local trade-off: the constant 10, counted separately from TRANSIENT's 3). */
export const SCHEDULE_QUOTA_FAIL_MAX = 10;

/** 限流退避的封顶（#488）：连续次数翻倍上来后每轮最多等这么久。 / The cap of the rate-limit backoff (#488): once the doubling climbs past it, each pass waits at most this long. */
export const QUOTA_BACKOFF_CAP_MS = 10 * 60_000;

/**
 * 限流退避要等多久（#488）：基数 × 2^(failures - 1)，封顶 max(cap, 基数)——基数 1 分钟时 1、2、4、8、10、10…分钟，
 * SCHEDULE_QUOTA_FAIL_MAX（10）轮合计约 75 分钟，盖得住一次十几分钟的短时限流；基数不小于封顶（默认配置
 * pollIntervalMs 10 分钟）时每轮就是基数。failures ≥ 1（调用方先步进再取等待）；基数从调用方传，不写死。
 * How long a rate-limit backoff waits (#488): base × 2^(failures - 1), capped at max(cap, base) — with a 1-minute base,
 * 1, 2, 4, 8, 10, 10… minutes, so SCHEDULE_QUOTA_FAIL_MAX (10) passes total ~75 minutes, outlasting a limit of a dozen
 * or so minutes; with a base at or above the cap (the default pollIntervalMs of 10 minutes) every pass waits the base.
 * failures ≥ 1 (the caller steps first, then asks for the wait); the base comes from the caller, never hard-coded.
 */
export function quotaBackoffMs(failures: number, baseMs: number, capMs = QUOTA_BACKOFF_CAP_MS): number {
  return Math.min(baseMs * 2 ** (failures - 1), Math.max(capMs, baseMs));
}

/**
 * 限流计数的步进（#488 抽出给两处共用）：next 是算上这一轮的连续限流轮数，stop 为真表示超过了 max（next > max，
 * 即第 max + 1 次）、该抛错结束运行并写明原因；预检里的限流（preflightProblems 的 quota）没有错误对象可测，
 * 也走这一份步进。
 * The stepping of the rate-limit count (#488, extracted for two callers): next is the number of consecutive limited
 * passes including this one, and a true stop means max is exceeded (next > max, the max + 1st hit) and the error should
 * be thrown to end the run with the reason spelled out; a rate limit in the preflight (preflightProblems's quota) has no
 * error object to test and steps through this same function.
 */
export function quotaStep(failures: number, max = SCHEDULE_QUOTA_FAIL_MAX): { next: number; stop: boolean } {
  const next = failures + 1;
  return { next, stop: next > max };
}

/**
 * 调度轮限流的计数步进（#482）：错误文本（stderr 优先，同 main.ts 对 TRANSIENT 的取法）不命中 EXTERNAL_QUOTA
 * 返回 undefined，交回原来的 TRANSIENT 逻辑；命中则 next 是算上这一轮的连续限流轮数，stop 为真表示超过了
 * max（next > max，即第 max + 1 次）、该抛错结束运行并写明原因，否则本轮当空转跳过、等一个调度间隔再试。
 * 任一轮成功由调用方把计数清零。与 lifecycle.ts 的 scheduleFailStep 同构，但不 import 它：那边依赖 events.ts，
 * 这里按议题里的指引只 import EXTERNAL_QUOTA，步进语义照议题面写（超过上限才停，不是到上限就停）。
 * The counting step for a scheduling pass hitting a rate limit (#482): when the error text (stderr first, the same
 * read main.ts applies for TRANSIENT) misses EXTERNAL_QUOTA, undefined goes back to the original TRANSIENT logic; on a
 * hit, next is the number of consecutive limited passes including this one, and a true stop means max is exceeded
 * (next > max, i.e. the max + 1st hit) and the error should be thrown to end the run with the reason spelled out —
 * otherwise this pass is skipped like an idle one and retried after one scheduling interval. Any successful pass has
 * the caller reset the count. Structurally like scheduleFailStep in lifecycle.ts but without importing it: that module
 * depends on events.ts, and per the ticket this module imports only EXTERNAL_QUOTA, with the step semantics as the
 * ticket words them (stop only past the cap, not at it).
 */
export function schedulePassQuota(e: unknown, failures: number, max = SCHEDULE_QUOTA_FAIL_MAX): { next: number; stop: boolean } | undefined {
  if (!isForgeQuota(e)) return undefined;
  return quotaStep(failures, max);
}

/** shell.ts 超时报错的开头（中英，同 shell.ts 的 TIMEOUT_TEXT 加时长），其后整段都是命令行。 / The start of shell.ts's timeout error (either language, TIMEOUT_TEXT plus the duration); everything after it is the command line. */
const TIMEOUT_PREFIX = /(命令超时（[^）]*）：|command timed out \([^)]*\): )[\s\S]*/;
/** execFileSync 报错 message 的首行：Command failed: <命令>。 / The first line of an execFileSync error message: Command failed: <command>. */
const COMMAND_FAILED_LINE = /^(?:Error: )?Command failed: [^\n]*\n?/;

/**
 * 拿来判限流的错误文本（#868 验收打回）：命令行本身不进匹配——gh pr create --body 的标题 / 正文写着「API rate limit
 * exceeded」不能被认成限流、让 untilForgeQuota 无限挂起。有 stderr 属性（execFileSync 报错）只看 stderr，空串也不回落
 * 到 message（那时 message 里只剩命令行）；没有 stderr 时取 message，去掉 Command failed: 首行和 shell.ts 超时报错里的命令部分。
 * The error text checked for a rate limit (#868 review): the command line itself never gets matched — a gh pr create
 * --body whose title / body says "API rate limit exceeded" mustn't read as a rate limit and suspend untilForgeQuota
 * forever. With a stderr property (an execFileSync error) only stderr counts, an empty one included, with no fallback to
 * the message (which would then hold nothing but the command line); without stderr the message is used with the
 * Command failed: first line and the command part of shell.ts's timeout error removed.
 */
function quotaText(e: unknown): string {
  const stderr = (e as { stderr?: unknown } | null | undefined)?.stderr;
  if (stderr !== undefined && stderr !== null) return String(stderr);
  const message = e instanceof Error ? e.message : String(e);
  return message.replace(TIMEOUT_PREFIX, "$1").replace(COMMAND_FAILED_LINE, "");
}

/**
 * 落地撞 forge 限流的判定（#868）：错误文本（stderr 优先、命令行不进匹配，见 quotaText）命中 EXTERNAL_QUOTA 就是。
 * schedulePassQuota 走同一个判断。
 * Whether the landing hit a forge rate limit (#868): the error text (stderr first, the command line excluded — see
 * quotaText) matches EXTERNAL_QUOTA. schedulePassQuota uses the same check.
 */
export function isForgeQuota(e: unknown): boolean {
  return EXTERNAL_QUOTA.test(quotaText(e));
}

/**
 * 落地撞 forge 限流时挂起等额度恢复（#868，结构照 limit-wait.ts 的 untilAfterLimit）：fn 抛出的错误不是限流
 * （isForgeQuota 不命中）就原样抛出；是限流且 cancelled 已为 true 就抛出这次的错误；否则按 quotaBackoffMs(n, baseMs)
 * （n 从 1 数起）睡一轮再重跑 fn，直到成功、抛出非限流错误或取消。不设次数上限——议题面就是一直等到额度恢复。
 * 等待要发生在宿主机锁之外（main.ts 的接线把 untilForgeQuota 包在 withHost 外面），一个议题等额度不卡别的议题落地；
 * 等待期间不记失败事件（调用方在 onWait 里只打日志）。sleep / baseMs 由调用方注入（main.ts 用 limit-wait 的
 * sleepUntil 按 60 秒分步睡，测试注入假 sleep），cancelled 在开跑前和每次睡醒后各查一次，都抛最后一次的错误。
 * what 与 untilAfterLimit / retryTransient 的第一参对齐，目前不直接输出：等待日志由调用方在 onWait 里拼。
 * Suspending the landing for a forge quota to recover (#868, after untilAfterLimit in limit-wait.ts): an error that
 * isn't a rate limit (isForgeQuota misses) rethrows as-is; a rate limit with cancelled already true throws this one;
 * otherwise it sleeps one round of quotaBackoffMs(n, baseMs) (n counted from 1) and reruns fn, until success, a
 * non-quota error or a cancel. No attempt cap — the ticket says to wait the quota out. The wait must happen outside
 * the host lock (main.ts wraps untilForgeQuota around withHost), so one ticket's quota wait doesn't hold up other
 * tickets' landings; nothing is recorded as a failure while waiting (onWait is for the caller's log line only).
 * sleep / baseMs are injected by the caller (main.ts passes limit-wait's sleepUntil to sleep in 60 s steps; tests
 * inject a fake); cancelled is checked once before rerunning and once after each wake, both throwing the last error.
 * what mirrors the first argument of untilAfterLimit / retryTransient and isn't printed directly: the caller composes
 * the wait log in onWait.
 */
export async function untilForgeQuota<T>(
  what: string,
  fn: () => Promise<T>,
  deps: {
    sleep: (ms: number) => Promise<void>;
    baseMs: number;
    cancelled?: () => boolean;
    onWait?: (n: number, ms: number, e: unknown) => void;
  },
): Promise<T> {
  let n = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (!isForgeQuota(e)) throw e;
      if (deps.cancelled?.()) throw e;
      n += 1;
      const ms = quotaBackoffMs(n, deps.baseMs);
      deps.onWait?.(n, ms, e);
      await deps.sleep(ms);
      // 醒来再查一次取消（等了一整个退避间隔，命令可能已进来）：不重跑、抛最后一次的错误。
      // Cancel is checked again on waking (a whole backoff interval has passed; the command may have arrived): no rerun, the last error throws.
      if (deps.cancelled?.()) throw e;
    }
  }
}

/** 已关闭议题残留清理与拆分父议题自动关闭的节流间隔（#867 的局部取舍）：每轮查六个标签加一次 search 太费限额，首轮照跑、之后至少隔这么久。 / The throttle interval for the closed-ticket sweep and split-parent auto-close (#867's local trade-off): querying six labels plus one search every pass spends too much quota — the first pass runs it, afterwards at most once per this long. */
export const CLOSED_SWEEP_INTERVAL_MS = 30 * 60_000;

/**
 * 已关闭议题清扫到没到点（#867）：lastAt 为 undefined（进程启动后的第一轮）就是 true；now 距上次执行满 intervalMs
 * （默认 CLOSED_SWEEP_INTERVAL_MS）才算 true——「至少隔 30 分钟才再跑一次」，间隔内的轮直接跳过。时钟回拨（now <
 * lastAt，#876）也算到点：差值是负数永远凑不满间隔，不特殊处理的话回拨后会长时间不清扫已关闭议题的残留。时间戳由调用方
 * 在执行之后才写（失败也写），这里只做纯判断。
 * Whether the closed-ticket sweep is due (#867): an undefined lastAt (the first pass after the process started) is true;
 * true only when now is intervalMs (CLOSED_SWEEP_INTERVAL_MS by default) or more past the last run — "at least 30 minutes
 * between runs", passes inside the interval skip it. A clock rollback (now < lastAt, #876) counts as due too: the delta
 * goes negative and never reaches the interval, so without this the stale-closed-ticket sweep would stall for a long time
 * after a rollback. The caller writes the timestamp after executing (on failures too); this is a pure check.
 */
export function sweepDue(lastAt: number | undefined, now: number, intervalMs = CLOSED_SWEEP_INTERVAL_MS): boolean {
  if (lastAt === undefined) return true;
  return now < lastAt || now - lastAt >= intervalMs;
}
