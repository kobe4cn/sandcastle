// 调度轮碰到 GitHub 限流的整轮跳过（#482）：一次瞬时限流（GraphQL 的 API rate limit already exceeded，也可能是
// secondary rate limit）不该结束整个控制进程——S2 验收里 46 分钟时一次限流就退出、扔下 15 张票。判断抽成纯函数，
// 只认 events.ts 的 EXTERNAL_QUOTA；不进 lifecycle.ts 是因为那边 import 了 events，反向会成环。
// The scheduling pass skipping a whole pass on a GitHub rate limit (#482): one short-lived limit (GraphQL's
// "API rate limit already exceeded", or a secondary rate limit) must not end the whole control process — the S2
// acceptance run exited on a single hit at minute 46, dropping 15 tickets. The check is a pure function matching only
// events.ts's EXTERNAL_QUOTA; it doesn't live in lifecycle.ts because that module imports events and importing back would cycle.
import { EXTERNAL_QUOTA } from "./events.ts";

/** 调度轮连续碰到限流的上限（#482 的局部取舍：常量 10、和 TRANSIENT 的 3 轮分开计数）。 / The cap on scheduling passes hitting a rate limit consecutively (a #482 local trade-off: the constant 10, counted separately from TRANSIENT's 3). */
export const SCHEDULE_QUOTA_FAIL_MAX = 10;

/**
 * 调度轮限流的计数步进（#482）：错误文本（stderr 优先，同 main.ts 对 TRANSIENT 的取法）不命中 EXTERNAL_QUOTA
 * 返回 undefined，交回原来的 TRANSIENT 逻辑；命中则 next 是算上这一轮的连续限流轮数，stop 为真表示超过了
 * max（next > max，即第 max + 1 次）、该抛错结束运行并写明原因，否则本轮当空转跳过、等一个调度间隔再试。
 * 任一轮成功由调用方把计数清零。与 lifecycle.ts 的 scheduleFailStep 同构，但不 import 它：那边依赖 events.ts，
 * 这里按票里的指引只 import EXTERNAL_QUOTA，步进语义照票面写（超过上限才停，不是到上限就停）。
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
  if (!EXTERNAL_QUOTA.test(String((e as { stderr?: unknown }).stderr || e))) return undefined;
  const next = failures + 1;
  return { next, stop: next > max };
}
