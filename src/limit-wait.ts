// 用量限额：等到重置后接着跑，不当成议题的失败。从 main.ts 搬出来，好单测「醒来重读 models.json」（main.ts 有顶层副作用，测试不 import 它）。
// Usage limits: wait for the reset and continue, not counted as a ticket failure. Moved out of main.ts so "reread models.json on waking" can be unit-tested (main.ts has top-level side effects and tests don't import it).
//
// 撞限额的识别、重置时间的解析和换档案在 models.ts；这里处理「这个阶段的档案都在等」：等到最早恢复的那个再从头跑。
// Detecting limits, parsing reset times and switching profiles live in models.ts; this handles "every profile for this phase is waiting": wait for the earliest one, then rerun from the start.
import { AllProfilesLimited, CLAUDE_LIMIT_PATTERN, limitResetAt, phaseLimitedUntil, reloadModels } from "./models.ts";
import { t } from "./term.ts";

export const LIMIT_RESUME_SLACK_MS = 2 * 60_000; // 重置时间之后再多等一会儿 / wait a little longer after the reset time
export const LIMIT_FALLBACK_WAIT_MS = 30 * 60_000; // 认不出重置时间时每次等这么久再试 / how long to wait between tries when the reset time can't be read

/**
 * 一步睡：定时器或 wake 的 abort 事件先到者结束这一步（#891，停领叫醒）；结束前清掉定时器、摘掉监听。
 * abort 事件是同步派发的，而这里执行器同 tick 内就注册完监听，不存在注册前已派发的情况；已 aborted 的 signal
 * 由 sleepUntil 在入口挡下。
 * One step of sleeping: the timer or wake's abort event, whichever fires first, ends the step (#891, the drain
 * wake); the timer is cleared and the listener removed before resolving. Abort events dispatch synchronously and the
 * executor registers the listener within the same tick, so none can fire before registration; an already-aborted
 * signal is stopped at sleepUntil's entrance.
 */
const sleepStep = (ms: number, wake?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      wake?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, ms);
    wake?.addEventListener("abort", onAbort);
  });

/**
 * 分步睡：笔记本合盖时计时器会停，醒来按墙上时间判断。每轮（≤60 秒）醒来先问一次 recheck（#634）：
 * 返回的时间已过——limits.json 里的记录被 CLI 清掉了——就提前结束，不用重启。
 * wake 是叫醒信号（#891，主循环停领用的 AbortSignal）：收到信号后本步立即结束、整体直接返回，不等满 60 秒——
 * 只传了 recheck 的老路径行为不变；已 aborted 的 signal 直接返回。
 * Sleep in steps: timers stop while a laptop lid is closed, so after waking judge by wall-clock time. On every wake-up
 * (≤60 s) recheck is asked first (#634): when the time it returns is past — the record in limits.json was cleared by
 * the CLI — end early, no restart needed. wake is the wake-up signal (#891, the main loop's drain AbortSignal): once
 * its abort fires the step ends at once and the whole sleep returns instead of sitting out 60 s — the old path
 * without it is unchanged; an already-aborted signal returns straight away.
 */
export async function sleepUntil(at: number, recheck?: () => number, wake?: AbortSignal) {
  if (wake?.aborted) return;
  while (Date.now() < at) {
    const rerun = recheck?.();
    if (rerun !== undefined && rerun <= Date.now()) return;
    await sleepStep(Math.min(60_000, at - Date.now()), wake);
    if (wake?.aborted) return;
  }
}

/**
 * 跑 fn，撞上用量限额就等到重置后重跑；其他错误照抛。
 * fn 要能从头重跑：prep 本来就幂等；build 重跑时在原分支上接着做（implementer 先看已有提交）。
 * onLimit 在等之前调用，比如把分支推到远端。
 * 醒来后先重读 models.json 再重跑（#43）：等待期间补上的新档案马上能用。配置是模块级的，所有议题共用。
 * AllProfilesLimited 的等待带 recheck（#634）：每轮醒来重读 limits.json，CLI 清掉记录后不用重启就续跑；
 * 普通限额报错等的是报错里的重置时间，没有可重读的状态，不带。
 * deps 给测试注入假的 sleepUntil / reload。deps.comment 在抛 AllProfilesLimited 进入等待时调（#48），同一次调用里只调一次；
 * 普通限额报错不调（没有档案列表）。comment 自己兜住错误（main.ts 用 attempt 只警告）。
 * Run fn; on a usage limit wait for the reset and rerun it; other errors are rethrown.
 * fn must be rerunnable from the start: prep is idempotent anyway; build continues on the same branch when rerun (the implementer looks at existing commits first).
 * onLimit is called before waiting, e.g. to push the branch to the remote.
 * After waking, models.json is reread before rerunning (#43): profiles added while waiting are usable right away. The config is module-level and shared by all tickets.
 * An AllProfilesLimited wait carries a recheck (#634): every wake-up rereads limits.json, so a record cleared by the CLI resumes without a restart;
 * a plain limit error waits on the reset time in its own message, with no state to reread, and carries none.
 * deps lets tests inject a fake sleepUntil / reload. deps.comment is called when an AllProfilesLimited starts a wait (#48), at most once per call;
 * plain limit errors don't call it (no profile list). comment handles its own errors (main.ts wraps it in attempt and only warns).
 */
export async function untilAfterLimit<T>(
  what: string,
  fn: () => Promise<T>,
  onLimit?: () => void | Promise<void>,
  deps: { sleepUntil?: (at: number, recheck?: () => number) => Promise<void>; reload?: () => void; comment?: (limited: AllProfilesLimited) => void } = {},
): Promise<T> {
  const { sleepUntil: sleepFor = sleepUntil, reload = reloadModels, comment } = deps;
  // 醒来再撞、认不出重置时间每 30 分钟重来都算同一次等待，只评论一次。 / Hitting it again on waking, or retrying every 30 minutes, is the same wait: comment once.
  let commented = false;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      const limit = limitWait(e);
      if (!limit) throw e;
      await onLimit?.();
      if (e instanceof AllProfilesLimited && comment && !commented) {
        commented = true;
        comment(e);
      }
      const until = new Date(limit.until).toLocaleString();
      // 按 limits.json 的记录跳过（#635）时换措辞、给清除命令；真撞限额的措辞不变。等待、recheck 不动。
      // Skipped by limits.json records (#635): a different message with the clear command; a fresh hit keeps its message. The wait and the recheck stay as they are.
      if (e instanceof AllProfilesLimited && e.fromRecord) console.log(recordSkipLine(what, e));
      else console.log(t(`  ⏸ ${what} 撞上用量限额，${limit.why}等到 ${until} 再接着跑`, `  ⏸ ${what} hit the usage limit; ${limit.why}resuming at ${until}`));
      // AllProfilesLimited 等的是档案表：recheck 每轮重读 limits.json（#634）；普通限额报错没有可重读的状态，不传。
      // An AllProfilesLimited waits on the profile table: recheck rereads limits.json every round (#634); a plain
      // limit error has no state to reread and passes none.
      await sleepFor(limit.until, e instanceof AllProfilesLimited ? () => phaseLimitedUntil(e.phase) : undefined);
      reload();
    }
  }
}

/**
 * 按 limits.json 的记录跳过档案时的提示（#635）：措辞和真撞限额区分开，并给出清除命令。
 * 每个档案一行：记录的恢复时间、报错时间（旧数字格式的条目没有，ADR 0013）和 `sandpipe limits clear`。
 * 时间沿用 new Date(ms).toLocaleString()，和真撞限额的措辞、limits-cmd.ts 一致。
 * The message when profiles are skipped by their limits.json records (#635): worded apart from a fresh limit hit,
 * with the clear command. One line per profile: the recorded reset time, when the error was recorded (absent for
 * old-numeric entries, ADR 0013) and `sandpipe limits clear`. Times use new Date(ms).toLocaleString(), matching the
 * fresh-hit message and limits-cmd.ts.
 */
export function recordSkipLine(what: string, e: AllProfilesLimited): string {
  return e.records
    .map(({ name, until, at }) => {
      const from = at === undefined ? "" : t(`（来自 ${new Date(at).toLocaleString()} 的报错）`, ` (error from ${new Date(at).toLocaleString()})`);
      return t(
        `  ⏸ ${what}：档案 ${name} 在 limits.json 里记着 ${new Date(until).toLocaleString()} 前不可用${from}，跳过；额度已重置可运行 sandpipe limits clear ${name}`,
        `  ⏸ ${what}: profile ${name} is recorded in limits.json as unavailable until ${new Date(until).toLocaleString()}${from}, skipped; once the quota has reset, run sandpipe limits clear ${name}`,
      );
    })
    .join("\n");
}

/** 错误是用量限额时，该等到什么时候（含余量）；不是限额返回 null。 / When the error is a usage limit, when to resume (with slack); null when it isn't a limit. */
export function limitWait(e: unknown): { until: number; why: string } | null {
  // AllProfilesLimited 的 until 已经含了余量。 / AllProfilesLimited's until already includes the slack.
  if (e instanceof AllProfilesLimited) return { until: e.until, why: "" };
  const message = String(e);
  if (!CLAUDE_LIMIT_PATTERN.test(message)) return null;
  const resetAt = limitResetAt(message);
  return resetAt === null
    ? { until: Date.now() + LIMIT_FALLBACK_WAIT_MS, why: t(`认不出重置时间（${message.slice(0, 200)}），`, `couldn't read the reset time (${message.slice(0, 200)}); `) }
    : { until: resetAt + LIMIT_RESUME_SLACK_MS, why: "" };
}
