// 用量命令（#373 子票 2，#390）：`sandpipe usage [<票号>]` 在终端列出 token 用量——每张票一行合计、下面每个
// 有记录的阶段一行，再每天一行合计；配了 `spendLimit.ticketTokens` / `dayTokens` 时在合计行后面写占比，没配写 —。
// token 口径与花费上限一致（budget.recordTokens：有 models 取各模型合计、没有取主行四项之和，limited 的记录也
// 计入），按运行机器的本地日期分组（同 daySpend）。只读命令（ADR 0009）：数据只从 `.sandcastle/logs/usage.jsonl`
// 读，不连 forge、不写任何文件；项目配置的 spendLimit 尽力读（照 ops.s3ConfigOf 的写法动态 import profile.ts，
// 读不到当没配上限，一次 forge 都不连）。
// The usage command (sub-ticket 2 of #373, #390): `sandpipe usage [<issue>]` lists token usage in the terminal — one
// total row per ticket with a row per phase that has records below it, then one total row per day; with
// `spendLimit.ticketTokens` / `dayTokens` set each total row carries its share of the cap, — otherwise. Tokens are
// counted as the spend caps count (budget.recordTokens: models' per-model totals when present, the main line's four
// fields otherwise, limited records included), grouped by the running machine's local date (as daySpend is). A
// read-only command (ADR 0009): data comes from `.sandcastle/logs/usage.jsonl` only, contacting no forge and writing
// nothing; the config's spendLimit is read best-effort (importing profile.ts dynamically the way ops.s3ConfigOf does,
// unreadable counting as no caps, so not one forge call is made).
import { join } from "node:path";
import { recordTokens } from "./budget.ts";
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
}

/** 一张票的汇总（各阶段只列有记录的，按 PHASES 顺序）。 / One ticket's summary (only phases with records, in PHASES order). */
export interface TicketUsage {
  issue: string;
  total: number;
  phases: PhaseTotal[];
}

/** summarizeUsage 的结果：票按票号升序（数字比大小）、天按日期升序；带票号时只含这张票，days 也只是它的。 / summarizeUsage's result: tickets ascending by issue (compared numerically), days ascending by date; with an issue only that ticket is present, days covering only its records. */
export interface UsageSummary {
  /** 传入的票号（不带票号时 undefined）。 / The requested issue (undefined without one). */
  issue?: string;
  caps: UsageCaps;
  tickets: TicketUsage[];
  days: DayTotal[];
}

/** `at`（UTC ISO）折算成本地日期串。at 不能截前 10 位——本地日期和 UTC 日期常常不是同一天（同 daySpend）。 / Fold `at` (UTC ISO) into a local date string. Its first 10 characters won't do — the local date is often not the UTC date (as with daySpend). */
const localDay = (at: string): string => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 票号排序：都是数字按数值比（#9 排在 #10 前），否则字典序。 / Issue ordering: numeric when both are digits (#9 before #10), lexicographic otherwise. */
const byIssue = (a: string, b: string): number => (/^\d+$/.test(a) && /^\d+$/.test(b) ? Number(a) - Number(b) : a < b ? -1 : a > b ? 1 : 0);

/**
 * 把用量记录折算成按票 / 按天 / 按阶段的汇总：每条记录按 `recordTokens` 折算（models 明细不重复相加、limited
 * 也计入，与上限口径一致）；带票号时只汇总这张票（days 也只是它的——这一天其余票的用量不在这张表里）。
 * Fold usage records into per-ticket / per-day / per-phase totals: each record counts as `recordTokens` does (the
 * models detail never double-added, limited ones included, the caps' counting); with an issue only that ticket is
 * summarized (days covering only its records — the day's other tickets' usage isn't in this table).
 */
export function summarizeUsage(records: readonly UsageRecord[], caps: UsageCaps, issue?: string): UsageSummary {
  const picked = issue === undefined ? records : records.filter((r) => r.issue === issue);
  const tickets = new Map<string, { total: number; phases: Map<Phase, number> }>();
  const days = new Map<string, number>();
  for (const r of picked) {
    const n = recordTokens(r);
    const ticket = tickets.get(r.issue) ?? { total: 0, phases: new Map<Phase, number>() };
    ticket.total += n;
    ticket.phases.set(r.phase, (ticket.phases.get(r.phase) ?? 0) + n);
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
        phases: PHASES.filter((p) => v.phases.has(p)).map((p) => ({ phase: p, tokens: v.phases.get(p)! })),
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
 * 渲染成终端表格：每张票一行合计（占单票上限的比例）、下面每个有记录的阶段一行，然后一节按天（每天一行合计，
 * 占每天上限的比例）。带票号时表里只有这张票，按天一节列它各天的合计。
 * Render the terminal table: one total row per ticket (its share of the ticket cap) with a row per phase that has
 * records below, then a by-day section (one total row per day, its share of the day cap). With an issue the table
 * holds only that ticket, the by-day section listing its per-day totals.
 */
export function renderUsage(summary: UsageSummary): string {
  const lines: string[] = [];
  if (summary.issue === undefined) {
    lines.push(t("Token 用量（口径与花费上限一致，读 .sandcastle/logs/usage.jsonl）：", "Token usage (counted as the spend caps count, from .sandcastle/logs/usage.jsonl):"));
  }
  for (const tk of summary.tickets) {
    lines.push(`#${tk.issue}  ${t("合计", "total")} ${formatK(tk.total)}${share(tk.total, summary.caps.ticketTokens)}`);
    for (const p of tk.phases) lines.push(`  ${p.phase.padEnd(10)}${formatK(p.tokens)}`);
  }
  lines.push("", t("按天", "By day"));
  for (const d of summary.days) lines.push(`${d.day}  ${formatK(d.tokens)}${share(d.tokens, summary.caps.dayTokens)}`);
  return lines.join("\n");
}

/** usage 的注入点：loadProject 可注入（测试用），不传时动态读项目配置（见 usage 的注释）。 / usage's injection point: loadProject is injectable (for tests); without it the project config is read dynamically (see usage's comment). */
export interface UsageDeps {
  loadProject?: () => Promise<{ spendLimit?: { ticketTokens?: number; dayTokens?: number } }>;
}

/**
 * `sandpipe usage [<票号>]`：列出用量（见文件头）。票号非数字时报错并以退出码 1 结束（照 report 的写法用
 * process.exitCode，不 process.exit——留默认 0 的出口给别的路径）；没有记录（usage.jsonl 不存在、没有可读的
 * 行，或这张票一条都没有）只提示、退出码 0。项目配置读不到（文件缺失、配置坏了）当没配上限，占比写 —。
 * `sandpipe usage [<issue>]`: list usage (see the file header). A non-numeric issue errors and ends with exit code 1
 * (process.exitCode as report does, not process.exit — the default-0 exit stays for the other paths); with no records
 * (usage.jsonl missing, no readable lines, or none for this ticket) only a note, exit 0. An unreadable project config
 * (missing file, broken config) counts as no caps and the shares read —.
 */
export async function usage(args: readonly string[], root = process.cwd(), deps: UsageDeps = {}): Promise<void> {
  const issue = args[0];
  if (issue !== undefined && !/^\d+$/.test(issue)) {
    console.error(t("票号须是纯数字，如 sandpipe usage 390", "The issue number must be digits only, e.g. sandpipe usage 390"));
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
    console.log(t("没有用量记录（.sandcastle/logs/usage.jsonl 不存在、没有可读的行，或这张票一条都没有）。", "No usage records (.sandcastle/logs/usage.jsonl missing, no readable lines, or none for this ticket)."));
    return;
  }
  console.log(renderUsage(summarizeUsage(records, caps, issue)));
}
