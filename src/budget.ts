// 花费上限（#61 之一，#151、#152）：单个议题累计和当天合计的 token 口径、单个议题超限的报错，以及会话开始前的检查 spendGate（#373 从 main.ts 的 runAgent 抽出）。
// 口径是 #61 决定评论定的：只按 token（别家档案的记录没有 costUSD，按金额算等于不计费）；
// 四项相加（输入、缓存写、缓存读、输出——缓存读往往比其他几项大一个数量级，上限要按这个口径设）；
// 算这个议题在 usage.jsonl 里的全部记录（各阶段、各次运行、limited 的都算），重启后照样有效。
// 当天合计（#152）按运行机器的本地日期筛当天的记录，超限时暂停开新会话、本地 0 点后恢复。
// Spend caps (#61 part 1, #151, #152): how tokens are counted, per ticket cumulatively and per day; the per-ticket over-cap error; and spendGate, the pre-session check (extracted from runAgent in main.ts for #373).
// The counting follows #61's decision comment: tokens only (other vendors' records carry no costUSD, so a money cap would bill nothing);
// four fields summed (input, cache write, cache read, output — cache reads are often an order of magnitude larger, so set the cap with this in mind);
// every record of this ticket in usage.jsonl counts (all phases, all runs, limited ones included), so it survives restarts.
// The day total (#152) picks the current day's records by the running machine's local date; over the cap new sessions pause and resume after local midnight.

import { formatK, type UsageRecord } from "./models.ts";
import { t } from "./term.ts";

/**
 * 一条记录折算成 token：有 `models`（含子代理的各模型合计）就取它，没有（老记录、或没拿到 result 行）退回主行的四项之和。
 * How many tokens one record is: with `models` (per-model totals, subagents included) take that; without it (older records, or no result line seen) fall back to the main line's four fields.
 */
export function recordTokens(r: UsageRecord): number {
  const models = r.models ?? [];
  // models 为空数组和没写一样：主行是主会话 JSONL 的口径，看不出子代理用的模型，有合计就不用主行。 / An empty models array is the same as absent: the main line reflects the main session's JSONL, which can't see subagent models, so the totals replace it.
  if (models.length > 0) {
    return models.reduce((sum, m) => sum + m.input + m.cacheCreation + m.cacheRead + m.output, 0);
  }
  return r.input + r.cacheCreation + r.cacheRead + r.output;
}

/**
 * 这个议题已经用掉的 token：各条记录折算后相加。 / Tokens this ticket has already spent: its records' token counts summed.
 */
export function ticketSpend(records: readonly UsageRecord[]): number {
  return records.reduce((sum, r) => sum + recordTokens(r), 0);
}

/**
 * 当天（#152）已经用掉的 token：按运行机器的本地日期筛出 `at` 和 `now` 同一本地日的记录，各条折算后相加。
 * `at` 是 UTC 的 ISO 串，不能截前 10 位比——本地日期和 UTC 日期常常不是同一天；全部议题、全部阶段的记录都算。
 * Tokens already spent today (#152): records whose `at` falls on `now`'s local date (the running machine's), each converted and summed.
 * `at` is a UTC ISO string, so its first 10 characters can't be compared — the local date is often not the UTC date; every ticket's and phase's records count.
 */
export function daySpend(records: readonly UsageRecord[], now: Date): number {
  return records.reduce((sum, r) => {
    // 本地日比较用 Date 的年月日分量，时区无关 / Compare local dates via the Date's y/m/d components, timezone-independent
    const at = new Date(r.at);
    return at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate()
      ? sum + recordTokens(r)
      : sum;
  }, 0);
}

/**
 * 下一个本地 0 点的时刻（epoch 毫秒，#152 超限恢复点）。用年月日 +1 天构造，不用 +24h——夏令时切换日不是 24 小时。
 * The next local midnight (epoch ms; where an over-cap day recovers, #152). Built as y/m/d plus one day, not by adding 24h — a DST transition day isn't 24 hours long.
 */
export function nextLocalMidnight(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
}

/**
 * 单个议题花费超限：会话开之前抛出（#151），implement / review 等走落地的失败分支、prep 走自己的 catch，都打 stuck。
 * 只在本进程里创建和捕获（不跨沙箱），`instanceof` 认得出来；不是临时错误，retryTransient 不重试。
 * The per-ticket spend cap was exceeded: thrown before a session starts (#151); implement / review etc. take the landing's failure branch and prep its own catch, both marking the ticket stuck.
 * Only created and caught inside this process (never crosses the sandbox), so `instanceof` works; not a transient error, retryTransient doesn't retry it.
 */
export class BudgetExceeded extends Error {
  /** 已经用掉的 token（ticketSpend 的口径）。 / Tokens already spent (as counted by ticketSpend). */
  readonly used: number;
  /** 配置的上限。 / The configured cap. */
  readonly limit: number;
  constructor(used: number, limit: number) {
    // 报错文本只进终端和本地日志，写原始数字即可；议题上的评论走 i18n 的 ticketBudget（k 式格式）。注意不要写成会撞上 TRANSIENT / CLAUDE_LIMIT_PATTERN 的词（不能被当成临时错误或用量限额重试）。
    // This text only reaches the terminal and a local log, so raw numbers; the ticket comment goes through i18n's ticketBudget (k-style). Worded to avoid TRANSIENT / CLAUDE_LIMIT_PATTERN matches (it must not be retried as a transient error or a usage limit).
    super(`ticket budget: used ${used} / cap ${limit}`);
    this.name = "BudgetExceeded";
    this.used = used;
    this.limit = limit;
  }
}

/**
 * 会话开始前的花费上限检查（#373 从 main.ts 的 runAgent 抽出，行为不变）：用量记录、上限、时钟、sleepUntil、日志都由调用方注入，
 * 假时钟和假用量能把「单个议题超限」「每天超限睡到本地 0 点」两个场景真正跑一遍（main.ts 有顶层副作用，测试不 import 它）。
 * 顺序：先每天上限、后单个议题上限——睡到本地 0 点醒来后，单个议题检查读到的才是醒来后的用量（每次都重新调 records() / now()，不取睡前快照）。
 * 每天上限不抛错：睡过去再开；单个议题上限抛 BudgetExceeded 给调用方——implement / review 等走落地的失败分支、prep 走自己的 catch，都打 stuck。
 * 会话中途超出不打断，下一个会话才停；rebase、re-review 也走这里，同样受检。
 * The pre-session spend-cap check (extracted from runAgent in main.ts for #373, behavior unchanged): usage records, caps, clock, sleepUntil and logging are all injected by the caller,
 * so a fake clock and fake usage can actually run the "per-ticket over cap" and "day cap sleeps to local midnight" scenarios (main.ts has top-level side effects; tests don't import it).
 * Order: day cap first, per-ticket second — after sleeping to local midnight the per-ticket check reads the post-wake spend (records() / now() are called fresh every time, never a pre-sleep snapshot).
 * The day cap never throws: sleep through it and start; the per-ticket cap throws BudgetExceeded to the caller — implement / review etc. take the landing's failure branch, prep its own catch, both marking the ticket stuck.
 * A session already running is never cut short; the next one just doesn't start. Rebase and re-review go through here too and are checked the same way.
 */
export async function spendGate(
  issue: string,
  deps: {
    records(): UsageRecord[];
    caps: { ticketTokens?: number; dayTokens?: number };
    now(): Date;
    sleepUntil(ms: number): Promise<void>;
    log(s: string): void;
  },
): Promise<void> {
  // 当天合计上限（#152）：放在单个议题检查之前——睡到本地 0 点醒来后，单个议题检查读到的才是醒来后的用量（0 点后别的议题新开的会话已在 usage.jsonl 里）。
  // 等的时候这个议题占着空位（#61 决定 5 接受的代价）；正在跑的其他会话照常做完。
  // The day total cap (#152): ahead of the per-ticket check — after sleeping to local midnight, the per-ticket check reads the post-midnight spend (sessions other tickets opened after midnight are already in usage.jsonl).
  // While waiting this ticket holds its slot (the accepted cost of #61 decision 5); other sessions already running finish normally.
  const dayLimit = deps.caps.dayTokens;
  if (dayLimit !== undefined) {
    for (let used = daySpend(deps.records(), deps.now()); used >= dayLimit; used = daySpend(deps.records(), deps.now())) {
      const next = nextLocalMidnight(deps.now());
      deps.log(t(
        `  ⏸ 当天 token 合计已到上限：已用 ${formatK(used)} / 上限 ${formatK(dayLimit)}，本地 0 点（${new Date(next).toLocaleString()}）后恢复，先不开这个会话`,
        `  ⏸ Today's token total is over the day cap: used ${formatK(used)} / cap ${formatK(dayLimit)}, resuming after local midnight (${new Date(next).toLocaleString()}); holding this session`,
      ));
      await deps.sleepUntil(next);
    }
  }
  // 单个议题花费上限（#151）：开每个会话之前先算这个议题已经用掉的 token（它的全部记录，各阶段、各次运行、limited 的都算），
  // 已用 ≥ 上限就不开这个会话，BudgetExceeded 抛给调用方。
  // Per-ticket spend cap (#151): before each session starts, sum what this ticket has already spent (all its records — every phase, every run, limited ones included);
  // at or over the cap the session doesn't open and BudgetExceeded goes to the caller.
  const cap = deps.caps.ticketTokens;
  if (cap !== undefined) {
    const used = ticketSpend(deps.records().filter((r) => r.issue === issue));
    if (used >= cap) throw new BudgetExceeded(used, cap);
  }
}
