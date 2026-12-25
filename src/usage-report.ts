// 用量命令（#373 子议题 2，#390）：`sandpipe usage [<议题号>]` 在终端列出 token 用量——每个议题一行合计、下面每个
// 有记录的阶段一行（implement 拆「首次 / 续接」两行、各带 warmup 中位数，#778 交接），再每天一行合计；配了
// `spendLimit.ticketTokens` / `dayTokens` 时在合计行后面写占比，没配写 —。表格后另起「预估 vs 实际」一段（#783
// 拆议题校准）：每个有预估的议题一行对照预估与实际（verify 议题带议题类型和 checks，#836），议题类型汇总取超预算最多的前 5 组
// （只算 code 议题），verify 议题单独一组给议题数 / 超预算占比 / checks 范围；没有带 estimate 的记录时整段不输出。
// token 口径与花费上限一致（budget.recordTokens：有 models 取各模型合计、没有取主行四项之和，limited 的记录也
// 计入），按运行机器的本地日期分组（同 daySpend）。只读命令（ADR 0009）：数据只从 `.sandcastle/logs/usage.jsonl`
// 读，不连 forge、不写任何文件；项目配置的 spendLimit 尽力读（照 ops.s3ConfigOf 的写法动态 import profile.ts，
// 读不到当没配上限，一次 forge 都不连）。各阶段行在该阶段累计的 Stop hook 拦截（`stopBlocked`，#847）> 0 时行尾
// 标「Stop 拦截 N 次」，0 不出现——配合「implement 续接」行看 Stop hook 拦下的续接会话有没有减少。
// Phase rows end with "stop blocked N" when the phase's summed `stopBlocked` (#847) is > 0; 0 never shows. Read it
// next to the "implement resumed" row to see whether Stop-hook-blocked resumed sessions are shrinking.
// The usage command (sub-ticket 2 of #373, #390): `sandpipe usage [<issue>]` lists token usage in the terminal — one
// total row per ticket with a row per phase that has records below it (implement split into "first / resumed" rows,
// each with its warmup median, #778 handoff), then one total row per day; with
// `spendLimit.ticketTokens` / `dayTokens` set each total row carries its share of the cap, — otherwise. An
// estimate-vs-actual section follows the table (split calibration #783): one pair per ticket carrying an estimate
// (verify tickets carry their kind and checks, #836), then the top-5 ticket types by over-budget tickets (code
// tickets only) and a separate verify-ticket group with its count, over-budget share and checks range; with no
// record carrying an estimate the whole section stays out. Tokens are
// counted as the spend caps count (budget.recordTokens: models' per-model totals when present, the main line's four
// fields otherwise, limited records included), grouped by the running machine's local date (as daySpend is). A
// read-only command (ADR 0009): data comes from `.sandcastle/logs/usage.jsonl` only, contacting no forge and writing
// nothing; the config's spendLimit is read best-effort (importing profile.ts dynamically the way ops.s3ConfigOf does,
// unreadable counting as no caps, so not one forge call is made).
import { join } from "node:path";
import { recordTokens } from "./budget.ts";
import type { TicketEstimate } from "./guide.ts";
import { formatK, PHASES, readAllUsage, type Phase, type UsageRecord } from "./models.ts";
import { t } from "./term.ts";

/** 上限（undefined 表示没配，那一行的占比写 —）。 / Caps (undefined means unset; that row's share reads —). */
export interface UsageCaps {
  ticketTokens?: number;
  dayTokens?: number;
}

/** 一天的合计。 / One day's total. */
export interface DayTotal {
  /** 本地日期 YYYY-MM-DD（new Date(at) 的本地年月日，同 daySpend 的口径）。 / The local date YYYY-MM-DD (new Date(at)'s local y/m/d, daySpend's basis). */
  day: string;
  tokens: number;
}

/** 一个阶段的合计。 / One phase's total. */
export interface PhaseTotal {
  phase: Phase;
  tokens: number;
  /**
   * 阶段行的显示名（#778）：只有 implement 拆出的「首次 / 续接」两行有——label 比 10 字符长，渲染时显式加空格、不靠 padEnd；其他阶段用 phase 本名。
   * The row's display label (#778): only implement's split "first / resumed" rows carry one — the label outgrows 10 chars, so rendering adds an explicit space instead of padEnd; other phases use the phase name.
   */
  label?: string;
  /** 这行里各条记录 warmup 的中位数（#778 交接）：没有一条带 warmup 时不写，渲染成 `-`。 / The median warmup of this row's records (#778 handoff): absent when none carries one, rendered as `-`. */
  warmupMedian?: number;
  /**
   * 这行里各条记录的 Stop hook 拦截次数合计（#847）：0 时不写，渲染也不出现。
   * The stop-hook blocks summed across this row's records (#847): left out when 0, never rendered either.
   */
  stopBlocked?: number;
}

/** 一个议题的汇总（各阶段只列有记录的，按 PHASES 顺序）。 / One ticket's summary (only phases with records, in PHASES order). */
export interface TicketUsage {
  issue: string;
  total: number;
  phases: PhaseTotal[];
}

/** summarizeUsage 的结果：议题按议题号升序（数字比大小）、天按日期升序；带议题号时只含这个议题，days 也只是它的。 / summarizeUsage's result: tickets ascending by issue (compared numerically), days ascending by date; with an issue only that ticket is present, days covering only its records. */
export interface UsageSummary {
  /** 传入的议题号（不带议题号时 undefined）。 / The requested issue (undefined without one). */
  issue?: string;
  caps: UsageCaps;
  tickets: TicketUsage[];
  days: DayTotal[];
}

/** 议题类型（#833 决定 1）：guide.ts 的 TicketEstimate 没导出这个别名，就地取。 / The ticket kind (#833 decision 1): guide.ts' TicketEstimate exports no alias, so derive it here. */
type TicketKind = NonNullable<TicketEstimate["kind"]>;

/** 一个议题的预估与实际对照（拆议题校准 #783）：预估来自该议题最近一条带 estimate 的 implement 记录，实际只数非 limited 的 implement 记录。 / One ticket's estimate-vs-actual pair (split calibration #783): the estimate comes from the ticket's latest implement record carrying one, the actuals count only non-limited implement records. */
export interface TicketSizing {
  issue: string;
  /** 该议题最近一条带 estimate 的 implement 记录上的预估（撞限额那条也可以当来源）。 / The estimate on the ticket's latest implement record carrying one (a limit-hit one can be the source). */
  estimate: TicketEstimate;
  /** 议题类型（#836）：老记录没有 kind、或值认不出时按 code。 / The ticket kind (#836): older records without kind, or an unrecognized value, count as code. */
  kind: TicketKind;
  /** 验证工作量（#836）：记录没写 checks 时按 0。 / The verification effort (#836): records without checks count 0. */
  checks: number;
  /** implement 会话数：非 limited 的 implement 记录条数（每个会话一次 run、写一条记录；首次与续接合起来算）。 / Implement session count: the number of non-limited implement records (one run per session, one record each; first and resumed count together). */
  sessions: number;
  /** 非 limited implement 记录的最大上下文峰值（顶层 peak，不是 totals）。 / The largest context peak across the non-limited implement records (the top-level peak, not totals). */
  peak: number;
  /** 被预算收尾的次数（budgetWrap === true 的非 limited implement 记录条数；不在报告里按 soft 重判）。 / How often the budget wrapped the session up (non-limited implement records with budgetWrap === true; never re-judged from soft here). */
  budgetWraps: number;
  /** 超预算：implement 会话数 > 1 或被预算收尾过一次。 / Over budget: more than one implement session, or wrapped up by the budget at least once. */
  over: boolean;
}

/** 预估行数落在的桶（unknown 是记录没写 lines，老记录）。 / The band the predicted lines fall in (unknown when the record carries no lines — older records). */
export type LinesBand = "≤200" | "≤400" | "≤800" | ">800" | "unknown";

/** 一个议题类型桶：预估大小（标准数 / Change 行数 / 行数桶 / 是否兜底）一样的议题归一组，看超预算占比。只装 code 议题（#836）：verify 议题单独一组（VerifySizing），不进前 5。 / One ticket-type bucket: tickets whose estimates (criteria / Change lines / lines band / fallback) agree, watched for their over-budget share. Code tickets only (#836): verify tickets get their own group (VerifySizing) and never enter the top 5. */
export interface SizeBucket {
  /** 验收标准条数。 / The acceptance-criteria count. */
  criteria: number;
  /** Change 行数。 / The Change-line count. */
  change: number;
  /** 预估行数桶。 / The predicted-lines band. */
  band: LinesBand;
  /** 预估的 Change 走了兜底（正文没有 Change 行），渲染时标「兜底」。 / The estimated Change came from the fallback (no Change lines in the body), marked as such when rendered. */
  fallback: boolean;
  /** 组里的议题数。 / Tickets in the bucket. */
  tickets: number;
  /** 组里超预算的议题数。 / Over-budget tickets in the bucket. */
  over: number;
}

/** verify 议题组的汇总（#836）：verify 议题不进议题类型前 5，单独给议题数 / 超预算数与占比 / checks 范围——#768 / #769 的拆议题尺寸结论只看 code 组。 / The verify-ticket group's summary (#836): verify tickets stay out of the type top 5 and get their own ticket count, over-budget count and share, checks range — the #768 / #769 sizing conclusions read the code group only. */
export interface VerifySizing {
  /** 组里的 verify 议题数。 / Verify tickets in the group. */
  tickets: number;
  /** 组里超预算的议题数。 / Over-budget tickets in the group. */
  over: number;
  /** 超预算占比（over / tickets，0–1）。 / The over-budget share (over / tickets, 0–1). */
  share: number;
  /** 组里最小的 checks。 / The smallest checks in the group. */
  minChecks: number;
  /** 组里最大的 checks。 / The largest checks in the group. */
  maxChecks: number;
}

/** summarizeSizing 的结果：议题按议题号升序（数字比大小）；带议题号时只有这个议题、两组汇总都不出（#836）。 / summarizeSizing's result: tickets ascending by issue (compared numerically); with an issue only that ticket and neither summary (#836). */
export interface SizingSummary {
  /** 传入的议题号（不带议题号时 undefined）。 / The requested issue (undefined without one). */
  issue?: string;
  tickets: TicketSizing[];
  /** 议题类型桶（只装 code 议题），按超预算议题数降序的前 5 组；带议题号时为空。 / The ticket-type buckets (code tickets only), the top 5 by over-budget tickets; empty with an issue. */
  buckets: SizeBucket[];
  /** verify 议题组的汇总（#836）：没有 verify 议题、或带议题号时没有。 / The verify-ticket group's summary (#836): absent when there are no verify tickets or with an issue. */
  verify?: VerifySizing;
}

/** `at`（UTC ISO）折算成本地日期串。at 不能截前 10 位——本地日期和 UTC 日期常常不是同一天（同 daySpend）。 / Fold `at` (UTC ISO) into a local date string. Its first 10 characters won't do — the local date is often not the UTC date (as with daySpend). */
const localDay = (at: string): string => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 议题号排序：都是数字按数值比（#9 排在 #10 前），否则字典序。 / Issue ordering: numeric when both are digits (#9 before #10), lexicographic otherwise. */
const byIssue = (a: string, b: string): number => (/^\d+$/.test(a) && /^\d+$/.test(b) ? Number(a) - Number(b) : a < b ? -1 : a > b ? 1 : 0);

/** 中位数（#778）：偶数个取中间两数平均、奇数个取中间那个；空数组没有中位数（undefined）。 / The median (#778): the middle two's average for an even count, the middle one for odd; an empty array has none (undefined). */
const median = (ns: readonly number[]): number | undefined => {
  if (ns.length === 0) return undefined;
  const sorted = [...ns].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/**
 * 把用量记录折算成按议题 / 按天 / 按阶段的汇总：每条记录按 `recordTokens` 折算（models 明细不重复相加、limited
 * 也计入，与上限口径一致）；带议题号时只汇总这个议题（days 也只是它的——这一天其余议题的用量不在这张表里）。
 * implement 按 `handoff === true` 拆「首次 / 续接」两行（#778 交接）：老记录、无字段、false 都算首次，各自带
 * warmup 的中位数，只有一桶有记录时只输出那一行。
 * Fold usage records into per-ticket / per-day / per-phase totals: each record counts as `recordTokens` does (the
 * models detail never double-added, limited ones included, the caps' counting); with an issue only that ticket is
 * summarized (days covering only its records — the day's other tickets' usage isn't in this table). implement splits
 * into "first / resumed" rows by `handoff === true` (#778 handoff): older records, an absent field and false all count
 * as first, each row carrying its warmup median, and a bucket with no records yields no row.
 */
export function summarizeUsage(records: readonly UsageRecord[], caps: UsageCaps, issue?: string): UsageSummary {
  const picked = issue === undefined ? records : records.filter((r) => r.issue === issue);
  // 桶键：其他阶段就是阶段名，implement 另设续接桶（handoff === true 的记录进去，其余都进首桶）。
  // Bucket key: the phase name for other phases, implement keeping a separate resumed bucket (handoff === true records; all the rest fall into the first bucket).
  const bucketKey = (r: UsageRecord): string => (r.phase === "implement" && r.handoff === true ? "implement:resumed" : r.phase);
  const tickets = new Map<string, { total: number; phases: Map<string, { phase: Phase; tokens: number; warmups: number[]; stopBlocked: number }> }>();
  const days = new Map<string, number>();
  for (const r of picked) {
    const n = recordTokens(r);
    const ticket = tickets.get(r.issue) ?? { total: 0, phases: new Map() };
    ticket.total += n;
    const key = bucketKey(r);
    const bucket = ticket.phases.get(key) ?? { phase: r.phase, tokens: 0, warmups: [], stopBlocked: 0 };
    bucket.tokens += n;
    if (r.warmup !== undefined) bucket.warmups.push(r.warmup);
    // Stop hook 拦截次数按桶累加（#847），老记录没有字段按 0。 / Stop-hook blocks accumulate per bucket (#847), older records lacking the field count as 0.
    bucket.stopBlocked += r.stopBlocked ?? 0;
    ticket.phases.set(key, bucket);
    tickets.set(r.issue, ticket);
    const day = localDay(r.at);
    days.set(day, (days.get(day) ?? 0) + n);
  }
  return {
    ...(issue === undefined ? {} : { issue }),
    caps,
    tickets: [...tickets.entries()]
      .sort(([a], [b]) => byIssue(a, b))
      .map(([issue2, v]) => ({
        issue: issue2,
        total: v.total,
        phases: PHASES.flatMap((p): PhaseTotal[] => {
          // implement 的首桶带 label、warmup 中位数；续接桶（有记录才出现）排在它后面，其他阶段照旧一行。
          // implement's first bucket carries a label and the warmup median; the resumed bucket (only when it has records) follows it, other phases keep their single row.
          if (p !== "implement") {
            const b = v.phases.get(p);
            return b ? [{ phase: p, tokens: b.tokens, ...(b.stopBlocked > 0 ? { stopBlocked: b.stopBlocked } : {}) }] : [];
          }
          const split = (b: { tokens: number; warmups: number[]; stopBlocked: number } | undefined, label: string) => {
            if (!b) return [];
            const med = median(b.warmups);
            return [{ phase: p, tokens: b.tokens, label, ...(med !== undefined ? { warmupMedian: med } : {}), ...(b.stopBlocked > 0 ? { stopBlocked: b.stopBlocked } : {}) }];
          };
          return [...split(v.phases.get(p), t("implement 首次", "implement first")), ...split(v.phases.get("implement:resumed"), t("implement 续接", "implement resumed"))];
        }),
      })),
    days: [...days.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([day, tokens]) => ({ day, tokens })),
  };
}

/** 合计行的占比：配了（> 0）写四舍五入到整数的百分比，超上限照写（可以大于 100%）；没配写 —。 / A total row's share of its cap: rounded to a whole percent when set (> 0), over-cap included (may exceed 100%); — when unset. */
const share = (tokens: number, cap: number | undefined): string => {
  if (cap === undefined || cap <= 0) return t("（—）", "(—)");
  const pct = `${Math.round((tokens / cap) * 100)}%`;
  return t(`（${pct}）`, `(${pct})`);
};

/**
 * 渲染成终端表格：每个议题一行合计（占单个议题上限的比例）、下面每个有记录的阶段一行，然后一节按天（每天一行合计，
 * 占每天上限的比例）。带议题号时表里只有这个议题，按天一节列它各天的合计。implement 拆出的「首次 / 续接」两行带
 * warmup 中位数（无数据写 ASCII `-`，别和占比里的 `—` 混用）；label 超过 padEnd 的 10 字符，显式加空格。
 * 阶段的 Stop hook 拦截（#847）> 0 时行尾追加「Stop 拦截 N 次」，0 不出现、既有行不变。
 * Render the terminal table: one total row per ticket (its share of the ticket cap) with a row per phase that has
 * records below, then a by-day section (one total row per day, its share of the day cap). With an issue the table
 * holds only that ticket, the by-day section listing its per-day totals. implement's split "first / resumed" rows
 * carry the warmup median (ASCII `-` for no data — don't mix it up with the shares' `—`); the label outgrows
 * padEnd's 10 chars, so an explicit space is added. A phase's stop-hook blocks (#847) > 0 append "stop blocked N"
 * to the row's end; 0 stays out and existing rows are unchanged.
 */
export function renderUsage(summary: UsageSummary): string {
  const lines: string[] = [];
  if (summary.issue === undefined) {
    lines.push(t("Token 用量（口径与花费上限一致，读 .sandcastle/logs/usage.jsonl）：", "Token usage (counted as the spend caps count, from .sandcastle/logs/usage.jsonl):"));
  }
  for (const tk of summary.tickets) {
    lines.push(`#${tk.issue}  ${t("合计", "total")} ${formatK(tk.total)}${share(tk.total, summary.caps.ticketTokens)}`);
    for (const p of tk.phases) {
      // 阶段行尾的 Stop 拦截标注（#847）：>0 才追加，0 不出现、既有行不变。 / The stop-block note at a phase row's end (#847): appended only when > 0; 0 stays out and existing rows are unchanged.
      const stopNote = (n: number | undefined): string => (n !== undefined && n > 0 ? `  ${t(`Stop 拦截 ${n} 次`, `stop blocked ${n}`)}` : "");
      if (p.label === undefined) lines.push(`  ${p.phase.padEnd(10)}${formatK(p.tokens)}${stopNote(p.stopBlocked)}`);
      else lines.push(`  ${p.label} ${formatK(p.tokens)}  ${t("warmup 中位", "warmup median")} ${p.warmupMedian === undefined ? "-" : formatK(p.warmupMedian)}${stopNote(p.stopBlocked)}`);
    }
  }
  lines.push("", t("按天", "By day"));
  for (const d of summary.days) lines.push(`${d.day}  ${formatK(d.tokens)}${share(d.tokens, summary.caps.dayTokens)}`);
  return lines.join("\n");
}

/** 预估行数折算成桶：≤200、≤400、≤800、>800，没写 lines（老记录）是 unknown。 / Fold the predicted lines into a band: ≤200, ≤400, ≤800, >800; no lines (older records) is unknown. */
const bandOf = (lines: number | undefined): LinesBand => {
  if (lines === undefined) return "unknown";
  if (lines <= 200) return "≤200";
  if (lines <= 400) return "≤400";
  if (lines <= 800) return "≤800";
  return ">800";
};

/**
 * 记录上议题类型的归一化（#836）：只有 kind 严格等于 "verify" 才算 verify 议题——usage.jsonl 原样读回，kind 可能缺失
 * （老记录）或是不认识的值，一律按 code；checks 不是有限数（缺失、坏值）按 0。不改写记录（ADR 0013），只在算汇总时折算。
 * Normalize a record's ticket kind (#836): only a kind strictly equal to "verify" counts as a verify ticket —
 * usage.jsonl is read back verbatim, so kind may be missing (older records) or unrecognized, all counting as code;
 * checks that is not a finite number (missing, broken) counts 0. Records are never rewritten (ADR 0013); the fold
 * happens only while summarizing.
 */
const ticketKindOf = (e: TicketEstimate): TicketKind => (e.kind === "verify" ? "verify" : "code");
const checksOf = (e: TicketEstimate): number => (typeof e.checks === "number" && Number.isFinite(e.checks) ? e.checks : 0);

/**
 * 按议题对照拆议题的预估与实际（#783）：只看 implement 记录——预估取该议题按数组顺序最后一条带 estimate 的（撞限额那条
 * 也可以当来源），会话数、最大峰值、budgetWrap 次数只数非 limited 的记录（撞限额后换档案重跑，重跑那条才是实际；
 * 首次与续接合起来算）；整个议题一条 estimate 都没有（老记录）不进这一段。议题「超预算」= 会话数 > 1 或被预算收尾过
 * 一次。议题类型按标准数 / Change 行数 / 行数桶 / 是否兜底分组，按超预算议题数降序、同数按占比降序取前 5——只算 code
 * 议题（#836，kind 归一化见 ticketKindOf）；verify 议题不进前 5，单独一组给议题数 / 超预算数与占比 / checks 范围；带
 * 议题号时只汇总这个议题、两组汇总都不出。只读：不改记录、不碰 forge。
 * Pair each ticket's estimate with its actuals (split calibration, #783), looking at implement records only: the
 * estimate is the ticket's latest one in array order (a limit-hit one can be the source), while the session count,
 * the largest peak and the budgetWrap count cover non-limited records only (a limit hit retries on the next profile
 * and that retry is the session's actuals; first and resumed count together). A ticket with no estimate at all
 * (older records) stays out of this section. "Over budget" means more than one implement session or at least one
 * budget wrap. Ticket types group by criteria / Change lines / lines band / fallback, the top 5 by over-budget
 * tickets, ties broken by their share — code tickets only (#836, the kind normalization lives in ticketKindOf);
 * verify tickets stay out of the top 5 and get their own group with the ticket count, over-budget count and share,
 * checks range; with an issue only that ticket is summarized and neither summary comes out.
 * Read-only: no records touched, no forge contacted.
 */
export function summarizeSizing(records: readonly UsageRecord[], issue?: string): SizingSummary {
  const picked = issue === undefined ? records : records.filter((r) => r.issue === issue);
  // 每个议题的累计：estimate 跟着最后一条带它的 implement 记录走，其余三项只数非 limited 的记录。
  // Per-ticket accumulation: the estimate follows the latest implement record carrying one, the other three count non-limited records only.
  const acc = new Map<string, { estimate?: TicketEstimate; sessions: number; peak: number; wraps: number }>();
  for (const r of picked) {
    if (r.phase !== "implement") continue;
    const v = acc.get(r.issue) ?? { sessions: 0, peak: 0, wraps: 0 };
    if (r.estimate !== undefined) v.estimate = r.estimate;
    if (r.limited !== true) {
      v.sessions += 1;
      v.peak = Math.max(v.peak, r.peak);
      if (r.budgetWrap === true) v.wraps += 1;
    }
    acc.set(r.issue, v);
  }
  const tickets: TicketSizing[] = [];
  for (const [issue2, v] of acc) {
    if (v.estimate === undefined) continue;
    tickets.push({ issue: issue2, estimate: v.estimate, kind: ticketKindOf(v.estimate), checks: checksOf(v.estimate), sessions: v.sessions, peak: v.peak, budgetWraps: v.wraps, over: v.sessions > 1 || v.wraps > 0 });
  }
  tickets.sort((a, b) => byIssue(a.issue, b.issue));
  if (issue !== undefined) return { issue, tickets, buckets: [] };
  // 议题类型前 5 只算 code 议题（#836）：verify 议题单独汇总、不挤进前 5——#768 / #769 的拆议题尺寸结论只看 code 组。
  // The type top 5 counts code tickets only (#836): verify tickets summarize separately and never crowd the top 5 — the #768 / #769 sizing conclusions read the code group only.
  const codeTickets = tickets.filter((tk) => tk.kind === "code");
  // 同议题类型的议题归一组（Map 保插入序，同键按 tickets 排序时的稳定序）。
  // Tickets of one type share a bucket (Maps keep insertion order, ties keep the stable tickets order).
  const buckets = new Map<string, SizeBucket>();
  for (const tk of codeTickets) {
    const band = bandOf(tk.estimate.lines);
    const key = `${tk.estimate.criteria}|${tk.estimate.change}|${band}|${tk.estimate.fallback}`;
    const b = buckets.get(key) ?? { criteria: tk.estimate.criteria, change: tk.estimate.change, band, fallback: tk.estimate.fallback, tickets: 0, over: 0 };
    b.tickets += 1;
    if (tk.over) b.over += 1;
    buckets.set(key, b);
  }
  const verifyTickets = tickets.filter((tk) => tk.kind === "verify");
  const verifyOver = verifyTickets.filter((tk) => tk.over).length;
  return {
    tickets,
    buckets: [...buckets.values()]
      .sort((a, b) => b.over - a.over || b.over / b.tickets - a.over / a.tickets)
      .slice(0, 5),
    verify:
      verifyTickets.length === 0
        ? undefined
        : {
            tickets: verifyTickets.length,
            over: verifyOver,
            share: verifyOver / verifyTickets.length,
            minChecks: Math.min(...verifyTickets.map((tk) => tk.checks)),
            maxChecks: Math.max(...verifyTickets.map((tk) => tk.checks)),
          },
  };
}

/**
 * 渲染「预估 vs 实际」一段：每个有预估的议题一行（预估 = 标准数 / Change 行数 / 预估行数，verify 议题加标 verify
 * checks=N，实际 = 会话数 / 峰值 / 预算收尾次数，超预算标 ← 超预算），再议题类型一节（超预算最多的前 5 组，只算
 * code 议题，兜底来源的议题类型标「兜底」），有 verify 议题组时最后接一行（议题数 / 超预算数与占比 / checks 范围）。没有
 * 任何带 estimate 的记录时返回空串，调用方整段（连同前面的空行）都不输出。
 * Render the estimate-vs-actual section: one row per ticket carrying an estimate (the estimate's criteria / Change
 * lines / predicted lines, verify tickets annotated `verify checks=N`, vs the session count / peak / budget wraps,
 * `← over budget` when over), then a ticket-type section (the top 5 buckets by over-budget tickets, code tickets
 * only, fallback-sourced types marked), and a verify-ticket group line last when one exists (ticket count, count and
 * share over budget, checks range). With no record carrying an estimate it returns an empty string so the caller
 * skips the whole section, blank line included.
 */
export function renderSizing(s: SizingSummary): string {
  if (s.tickets.length === 0) return "";
  // 行数或行数桶的显示：没写（老记录）或 unknown 都显示「行数未知」。
  // How a line count or band reads: missing (older records) and unknown both render as "lines unknown".
  const linesText = (v: number | LinesBand | undefined): string => (v === undefined || v === "unknown" ? t("行数未知", "lines unknown") : t(`${v} 行`, `${v} lines`));
  const lines: string[] = [t("预估 vs 实际（超预算 = implement 会话 > 1 或被预算收尾）：", "Estimate vs actual (over budget = more than one implement session or a budget wrap):")];
  for (const tk of s.tickets) {
    const e = tk.estimate;
    const actual = `${t("会话", "sessions")} ${tk.sessions} / ${t("峰值", "peak")} ${formatK(tk.peak)} / ${t("预算收尾", "budget wraps")} ${tk.budgetWraps}`;
    // verify 议题在预估后面标议题类型和验证量（#836）。 / Verify tickets carry their kind and checks after the estimate (#836).
    const kindMark = tk.kind === "verify" ? `  verify checks=${tk.checks}` : "";
    lines.push(`#${tk.issue}  ${t("预估", "estimate")} ${t("标准", "criteria")} ${e.criteria} / Change ${e.change} / ${linesText(e.lines)}${kindMark}  ${t("实际", "actual")} ${actual}${tk.over ? `  ← ${t("超预算", "over budget")}` : ""}`);
  }
  if (s.buckets.length > 0) {
    lines.push("", t("议题类型（超预算最多的前 5，只算 code 议题）：", "Ticket types (top 5 by over-budget tickets, code tickets only):"));
    for (const b of s.buckets) {
      const fb = b.fallback ? t("（兜底）", " (fallback)") : "";
      const pct = `${Math.round((b.over / b.tickets) * 100)}%`;
      lines.push(`  ${t("标准", "criteria")} ${b.criteria} / Change ${b.change} / ${linesText(b.band)}${fb}  ${b.tickets} ${t("议题", "tickets")} · ${t("超预算", "over budget")} ${b.over}${t(`（${pct}）`, ` (${pct})`)}`);
    }
  }
  // verify 议题组（#836）：议题数、超预算数与占比、checks 范围；占比括号与议题类型行同一口径（中文全角、英文半角）。
  // The verify-ticket group (#836): ticket count, count and share over budget, checks range; the share's parentheses follow the bucket rows (full-width in Chinese, half-width in English).
  if (s.verify !== undefined) {
    const v = s.verify;
    const pct = `${Math.round(v.share * 100)}%`;
    lines.push(t(`verify 议题：${v.tickets} 议题 · 超预算 ${v.over}（${pct}）· checks ${v.minChecks}–${v.maxChecks}`, `verify tickets: ${v.tickets} tickets · over budget ${v.over} (${pct}) · checks ${v.minChecks}–${v.maxChecks}`));
  }
  return lines.join("\n");
}

/** usage 的注入点：loadProject 可注入（测试用），不传时动态读项目配置（见 usage 的注释）。 / usage's injection point: loadProject is injectable (for tests); without it the project config is read dynamically (see usage's comment). */
export interface UsageDeps {
  loadProject?: () => Promise<{ spendLimit?: { ticketTokens?: number; dayTokens?: number } }>;
}

/**
 * `sandpipe usage [<议题号>]`：列出用量（见文件头）。议题号非数字时报错并以退出码 1 结束（照 report 的写法用
 * process.exitCode，不 process.exit——留默认 0 的出口给别的路径）；没有记录（usage.jsonl 不存在、没有可读的
 * 行，或这个议题一条都没有）只提示、退出码 0。项目配置读不到（文件缺失、配置坏了）当没配上限，占比写 —。
 * `sandpipe usage [<issue>]`: list usage (see the file header). A non-numeric issue errors and ends with exit code 1
 * (process.exitCode as report does, not process.exit — the default-0 exit stays for the other paths); with no records
 * (usage.jsonl missing, no readable lines, or none for this ticket) only a note, exit 0. An unreadable project config
 * (missing file, broken config) counts as no caps and the shares read —.
 */
export async function usage(args: readonly string[], root = process.cwd(), deps: UsageDeps = {}): Promise<void> {
  const issue = args[0];
  if (issue !== undefined && !/^\d+$/.test(issue)) {
    console.error(t("议题号须是纯数字，如 sandpipe usage 390", "The issue number must be digits only, e.g. sandpipe usage 390"));
    process.exitCode = 1;
    return;
  }
  // 尽力读项目配置的 spendLimit（照 ops.s3ConfigOf 的写法）：loadProject 可注入；读不到当没配上限。profile.ts
  // 静态引入会把 forges / podman provider 一起拉进来（违反只读命令不连 forge 的约定），只能动态 import。
  // Best-effort read of the config's spendLimit (the way ops.s3ConfigOf does it): loadProject is injectable; an
  // unreadable one counts as no caps. A static import of profile.ts pulls forges / the podman provider in with it
  // (against the read-only commands' no-forge convention), so it can only be imported dynamically here.
  let caps: UsageCaps = {};
  try {
    const project = await (deps.loadProject ?? (async () => {
      const p = await import("./profile.ts");
      return p.loadProject(p.configDir(root));
    }))();
    caps = { ticketTokens: project.spendLimit?.ticketTokens, dayTokens: project.spendLimit?.dayTokens };
  } catch {
    // 读不到按没配（ADR 0009：读不回按「没有」）。 / Unreadable counts as unset (ADR 0009: an unreadable read counts as "none").
  }
  const records = readAllUsage(root).filter((r) => issue === undefined || r.issue === issue);
  if (records.length === 0) {
    console.log(t("没有用量记录（.sandcastle/logs/usage.jsonl 不存在、没有可读的行，或这个议题一条都没有）。", "No usage records (.sandcastle/logs/usage.jsonl missing, no readable lines, or none for this ticket)."));
    return;
  }
  console.log(renderUsage(summarizeUsage(records, caps, issue)));
  // 表格后空一行另起「预估 vs 实际」一段（#783）：没有带 estimate 的记录时 renderSizing 是空串，整段（连同空行）都不输出，现有输出逐字不变。
  // An estimate-vs-actual section follows the table after a blank line (#783): with no record carrying an estimate renderSizing is empty and the whole section (blank line included) stays out, the existing output byte-for-byte unchanged.
  const sizing = renderSizing(summarizeSizing(records, issue));
  if (sizing !== "") console.log(`\n${sizing}`);
}
