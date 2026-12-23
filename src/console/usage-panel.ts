// 控制台「用量和限额」面板的数据读取（控制台 3，#684）：照 src/metrics.ts 的做法直接读 usage.jsonl 和
// limits.json，不 import src/models.ts / src/budget.ts（值 import 会把 @ai-hero/sandcastle 拉进控制台，token
// 口径和限额解析照原样抄在本模块）。两个文件都是本机不可信输入，控制台每 2 秒读一次：先 statSync，超过
// 8 MB 按「没有」处理；逐行 / 逐条校验，坏行和认不出的条目跳过，任何错误都返回空（页面显示「无」），不抛错。
// The console's usage-and-limits panel reader (console 3, #684): reads usage.jsonl and limits.json directly, as
// src/metrics.ts does, without importing src/models.ts / src/budget.ts (a value import would pull
// @ai-hero/sandcastle into the console, so the token counting and limit parsing are copied here verbatim). Both
// files are untrusted local input read every 2 seconds: statSync first, over 8 MB counts as absent; lines and
// entries are validated one by one, bad lines and unrecognized entries skipped, and any error returns empty (the
// page shows "none") instead of throwing.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** usage.jsonl：和 src/metrics.ts、src/models.ts 各自定义一份，避免值 import。 / usage.jsonl: defined separately here, as in src/metrics.ts and src/models.ts, to avoid a value import. */
const USAGE_LOG = ".sandcastle/logs/usage.jsonl";
/** limits.json：同上（models.ts 的 readLimits 会丢掉已到期条目，面板要照样列出）。 / limits.json: ditto (models.ts's readLimits drops expired entries, but the panel must still list them). */
const LIMITS_FILE = ".sandcastle/logs/limits.json";
/** 本机日志文件的大小上限：超过按「没有」处理（超大文件不能拖住每 2 秒一次的读取）。 / Size cap for the local log files: over it counts as absent (an oversized file must not slow down the read every 2 seconds). */
const MAX_BYTES = 8 * 1024 * 1024;
/** Date 能表示的 epoch 毫秒范围（±8.64e15）：范围外的数字转 ISO 会抛 RangeError，先挡掉。 / The epoch-ms range Date can represent (±8.64e15): converting a number outside it to ISO throws a RangeError, so screen it first. */
const MAX_EPOCH_MS = 8.64e15;

/** 用量面板的一行：档案 + 阶段的 token 合计。 / One usage-panel row: tokens summed over a profile + phase. */
export type UsageRow = { profile: string; phase: string; tokens: number };

/** 限额面板的一行：档案、恢复时间、记录时间（旧格式没有，为 null）和是否已到期。 / One limits-panel row: the profile, the reset time, the record time (null in the old format) and whether it has expired. */
export type LimitRow = { profile: string; until: string; at: string | null; expired: boolean };

/** 一行 usage 折出来的最小记录：at / profile / phase 认过是字符串，tokens 已折算。 / The minimal record folded from one usage line: at / profile / phase validated as strings, tokens already converted. */
type UsageLine = { at: string; profile: string; phase: string; tokens: number };

const isStr = (v: unknown): v is string => typeof v === "string";
const isEpoch = (v: number): boolean => Number.isFinite(v) && Math.abs(v) <= MAX_EPOCH_MS;
const num0 = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const cmp = (a: string, b: string): number => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

/**
 * 读一个小文本文件：不在、读不了或超过 8 MB 返回 null，调用方按「没有」处理。
 * Reads a small text file: missing, unreadable or over 8 MB gives null, which the caller treats as absent.
 */
function readSmall(path: string): string | null {
  try {
    if (statSync(path).size > MAX_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * 一条记录折算成 token（照 src/budget.ts 的 recordTokens 抄在这里）：有非空 models 取各模型四数之和，
 * 没有退回主行四数之和；不是有限数字按 0。
 * Tokens of one record (copied here after src/budget.ts's recordTokens): a non-empty models array takes the
 * per-model sums, otherwise the main line's four fields; a non-finite number counts as 0.
 */
function recordTokens(f: Record<string, unknown>): number {
  const four = (g: Record<string, unknown>): number => num0(g.input) + num0(g.cacheCreation) + num0(g.cacheRead) + num0(g.output);
  const models: unknown = f.models;
  if (Array.isArray(models) && models.length > 0) {
    let sum = 0;
    for (const m of models) {
      // models 各项得是普通对象，数组 / null 跳过。 / Each models entry must be a plain object; arrays and null are skipped.
      if (m !== null && typeof m === "object" && !Array.isArray(m)) sum += four(m as Record<string, unknown>);
    }
    return sum;
  }
  return four(f);
}

/**
 * 一行 usage 折成面板要的最小记录：at / profile / phase 缺字符串字段的行返回 null（整行跳过）。
 * Folds one usage line into the minimal record the panel needs: a line missing any of at / profile / phase as a
 * string gives null (the whole line is skipped).
 */
function usageLine(raw: unknown): UsageLine | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  if (!isStr(f.at) || !isStr(f.profile) || !isStr(f.phase)) return null;
  return { at: f.at, profile: f.profile, phase: f.phase, tokens: recordTokens(f) };
}

/**
 * 汇总表折成面板行：键存的是 JSON.stringify([profile, phase])，自己写出去的所以自己解得回来；按 tokens 降序，
 * 并列按档案、阶段字典序（显示顺序稳定，不随 JSONL 的行序变）。
 * Folds a summing map into panel rows: the key carries JSON.stringify([profile, phase]) — written by us, so parsed
 * back safely; sorted by tokens descending, ties by profile then phase (a stable display order, independent of the
 * JSONL's line order).
 */
function rows(m: Map<string, number>): UsageRow[] {
  return [...m.entries()]
    .map(([key, tokens]) => {
      const [profile, phase] = JSON.parse(key) as [string, string];
      return { profile, phase, tokens };
    })
    .sort((a, b) => b.tokens - a.tokens || cmp(a.profile, b.profile) || cmp(a.phase, b.phase));
}

/**
 * 读用量面板：usage.jsonl 按 `at` 的本地日期归桶——「今天」是本地日等于 now 的记录，「最近 7 天」是含今天的
 * 7 个本地日（起点用年月日 -6 天构造的本地 0 点，不用 now - 6*86400000——夏令时切换日不是 24 小时，同
 * budget.ts 的 nextLocalMidnight）；晚于 now 和解析不出时间的记录不计入。
 * Reads the usage panel: usage.jsonl bucketed by the local date of `at` — "today" means records whose local date
 * equals now's, "the last 7 days" means the 7 local days including today (the start built as a local midnight of
 * y/m/d minus 6 days, not now - 6*86400000 — a DST transition day isn't 24 hours, as with budget.ts's
 * nextLocalMidnight); records after now and ones with an unparseable time don't count.
 */
export function readUsagePanel(root: string, now: Date): { today: UsageRow[]; week: UsageRow[] } {
  const empty: { today: UsageRow[]; week: UsageRow[] } = { today: [], week: [] };
  try {
    const text = readSmall(join(root, USAGE_LOG));
    if (text === null) return empty;
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
    const nowMs = now.getTime();
    const today = new Map<string, number>();
    const week = new Map<string, number>();
    for (const line of text.split("\n")) {
      const s = line.trim();
      if (!s.startsWith("{")) continue;
      let row: UsageLine | null = null;
      try {
        row = usageLine(JSON.parse(s));
      } catch {
        // 坏行跳过：面板是派生视图，丢一行不影响别的。 / Skip a broken line: the panel is a derived view and one loss doesn't affect the rest.
      }
      if (row === null) continue;
      const at = new Date(row.at);
      const ms = at.getTime();
      if (!Number.isFinite(ms) || ms > nowMs || ms < start) continue;
      const key = JSON.stringify([row.profile, row.phase]);
      // 今天必然在 7 天窗口里（起点是 now 本地日的 0 点往前 6 天），两个桶各记各的。 / Today is always inside the 7-day window (the start is 6 days before now's local midnight), so the two buckets record separately.
      if (at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate()) {
        today.set(key, (today.get(key) ?? 0) + row.tokens);
      }
      week.set(key, (week.get(key) ?? 0) + row.tokens);
    }
    return { today: rows(today), week: rows(week) };
  } catch {
    return empty;
  }
}

/**
 * 一条限额的值：旧版的纯数字就是恢复时间（记录时间为 null）；对象要 until 是合法的 epoch 毫秒，at 可选但
 * 同样得是；认不出返回 null。照 src/models.ts 的 parseLimitEntry，另挡 epoch 范围（Infinity / 超范围数字转
 * ISO 会抛 RangeError）。
 * One limit entry's value: the old plain number is just the reset time (record time null); an object needs a valid
 * epoch-ms until, with an optional but equally valid at; unrecognized gives null. After src/models.ts's
 * parseLimitEntry, plus the epoch range (converting Infinity / an out-of-range number to ISO throws a RangeError).
 */
function limitEntry(value: unknown): { until: number; at: number | null } | null {
  if (typeof value === "number") return isEpoch(value) ? { until: value, at: null } : null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { until, at } = value as Record<string, unknown>;
  if (typeof until !== "number" || !isEpoch(until)) return null;
  // at 一定要写明 null（不省字段）：调用方靠 === null 分流，undefined 会走错分支。 / at must be an explicit null (never an omitted field): the caller branches on === null, and undefined would take the wrong branch.
  return typeof at === "number" && isEpoch(at) ? { until, at } : { until, at: null };
}

/**
 * 读限额面板：limits.json 的值认对象（{ until, at }，epoch 毫秒）和旧版的纯数字（ADR 0013，at 为 null），
 * 认不出的条目跳过；已到期的照样列出（expired = until <= now），页面标「已到期」。按恢复时间升序、并列按
 * 档案，顶层不是非数组对象一律返回空。
 * Reads the limits panel: a value is either an object ({ until, at }, epoch ms) or the old plain number (ADR 0013,
 * at null), unrecognized entries skipped; expired ones are still listed (expired = until <= now) and the page marks
 * them "expired". Sorted by reset time ascending, ties by profile; a top level that isn't a non-array object gives
 * empty across the board.
 */
export function readLimitsPanel(root: string, now: Date): LimitRow[] {
  try {
    const text = readSmall(join(root, LIMITS_FILE));
    if (text === null) return [];
    const data: unknown = JSON.parse(text);
    if (data === null || typeof data !== "object" || Array.isArray(data)) return [];
    const out: LimitRow[] = [];
    for (const [profile, value] of Object.entries(data)) {
      const entry = limitEntry(value);
      if (entry === null) continue;
      out.push({
        profile,
        until: new Date(entry.until).toISOString(),
        at: entry.at === null ? null : new Date(entry.at).toISOString(),
        expired: entry.until <= now.getTime(),
      });
    }
    return out.sort((a, b) => cmp(a.until, b.until) || cmp(a.profile, b.profile));
  } catch {
    return [];
  }
}
