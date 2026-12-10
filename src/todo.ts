// sandpipe todo（#673、父票 #667 的通知系列）：把「等人处理的事」列成一份待办清单——stuck（要人拍板）、
// pr-open（PR 等人审）、needs-triage（要人确认作者可信）、main-broken（要人修 main）的票，每项带链接、要做的
// 动作和等了多久，超过 24 小时的排前并标出。只读命令（ADR 0009）：每类一次 forge 读，不写任何平台对象；范围
// 照 run 的写法解析（--scope / SANDCASTLE_SCOPE，命令行优先），但即使配了 scope.required 也不拒绝运行——没给
// 范围就显示全部。buildTodo / renderTodo 是纯函数（#674 的每日汇总复用）：不读文件、不调 forge、不读时钟，时间
// 和标签名都由调用方注入。等待起点取 events.jsonl 里对应通知事件的 at（stuck → notify "stuck"、pr-open →
// notify "leftForHuman"；main.ts 有两处实时 stuck 只发通知不写事件，这类票退回 updatedAt，属预期），没有事件时
// 退回票的 updatedAt。票分支名模式和默认仓库级标签在模块内自定义（不从 main.ts 导入——它有顶层副作用）。
// sandpipe todo (#673, the notification series of parent #667): lists "what's waiting on a human" as one to-do
// list — stuck (a human must decide), pr-open (a PR awaiting review), needs-triage (a human must confirm the
// author), main-broken (a human must fix main) tickets, each with a link, the action to take and how long it has
// waited; anything past 24 hours sorts first and gets flagged. A read-only command (ADR 0009): one forge read per
// kind, nothing written on the platform; the scope parses the way run's does (--scope / SANDCASTLE_SCOPE, the
// command line winning), but even scope.required never refuses to run — with no scope set everything shows.
// buildTodo / renderTodo are pure (#674's daily digest reuses them): no file reads, no forge calls, no clock reads —
// time and label names are injected by the caller. The waiting start comes from the matching notification event's
// `at` in events.jsonl (stuck → notify "stuck", pr-open → notify "leftForHuman"; two live stuck spots in main.ts
// only notify without recording an event, and those tickets fall back to updatedAt, as intended); without an event
// the issue's updatedAt. The ticket-branch pattern and the default repo-wide labels are defined in-module (never
// imported from main.ts — top-level side effects).
import type { FailureEvent } from "./events.ts";
import { readEvents } from "./events.ts";
import type { Forge, ForgeIssue } from "./forge.ts";
import { sandcastleEnv } from "./models.ts";
import { loadProject } from "./profile.ts";
import { redactKnown, redactingForge } from "./redact.ts";
import { listedInScope, rawScope, resolveScope, scopeArg } from "./scope.ts";
import type { Scope } from "./scope.ts";
import { attempt } from "./shell.ts";
import { setTermLanguage, t } from "./term.ts";

/** 票的工作分支名前缀（main.ts / promote.ts 有同样的式子，各自定义、不导入）。 / The prefix of a ticket's work branch (main.ts / promote.ts carry the same expression, each defined on its own, never imported). */
const ISSUE_BRANCH_PREFIX = "sandcastle/issue-";

/**
 * 仓库级标签的缺省名（main.ts 的 REPO_WIDE_LABELS 同义）：带这些标签的票不受范围限制、全仓库可见。调用方配置了
 * 别的标签名时经 buildTodo 的 repoWideLabels 传入。
 * The default repo-wide label names (synonym of main.ts's REPO_WIDE_LABELS): tickets carrying them escape the scope
 * and stay visible repo-wide. A caller with other configured names passes them via buildTodo's repoWideLabels.
 */
const DEFAULT_REPO_WIDE_LABELS = ["sandcastle:main-broken", "flaky"];

/** 超过 24 小时算「等太久了」：排到前面并标出。 / Past 24 hours counts as "waited too long": sorted first and flagged. */
const OVERDUE_MS = 24 * 60 * 60 * 1000;

/** 待办类别：stuck（要人拍板）、pr-open（PR 等人审）、needs-triage（要人确认作者可信）、main-broken（要人修 main）。 / To-do kinds: stuck (a human must decide), pr-open (a PR awaiting review), needs-triage (a human must confirm the author), main-broken (a human must fix main). */
export type TodoKind = "stuck" | "prOpen" | "needsTriage" | "mainBroken";

/** 一条待办：类别、票号（不带 #）、标题、票的链接、pr-open 项对上的 PR、等了多久、是否超过 24 小时。 / One to-do: kind, issue number (no #), title, the issue's link, the matched PR on a pr-open item, how long waited, whether past 24 hours. */
export type TodoItem = {
  kind: TodoKind;
  issue: string;
  title: string;
  url?: string;
  pr?: { id: string; url?: string };
  waitedMs: number;
  overdue: boolean;
};

/** 每类等的事件（needs-triage、main-broken 永远没有对应事件，直接退回 updatedAt）。 / The event each kind waits on (needs-triage and main-broken never have one and fall back to updatedAt directly). */
const KIND_NOTIFY: Record<TodoKind, "stuck" | "leftForHuman" | undefined> = {
  stuck: "stuck",
  prOpen: "leftForHuman",
  needsTriage: undefined,
  mainBroken: undefined,
};

/** 类别的固定顺序（同一张票两项都列时按这个先后）。 / The kinds' fixed order (a twice-listed ticket follows it). */
const KINDS: readonly TodoKind[] = ["stuck", "prOpen", "needsTriage", "mainBroken"];

/** 该票最后一条带这个 notify 的事件的 at（事件按写入序，数组里最后一条即最新）；没有时 undefined。 / The `at` of the ticket's last event carrying this notify (events are in write order, so the last in the array is the newest); undefined when there is none. */
function lastEventAt(events: readonly FailureEvent[], issue: string, notify: "stuck" | "leftForHuman"): string | undefined {
  let at: string | undefined;
  for (const ev of events) if (ev.issue === issue && ev.notify === notify) at = ev.at;
  return at;
}

/** 按分支 sandcastle/issue-<n> 在 open PR 列表里对上这张票的 PR；对不上时 undefined（该项不显示 PR，动作文案照给）。PR 链接只取 prUrl，没给时只带编号。 / Match the ticket's PR from the open-PR list by branch sandcastle/issue-<n>; undefined when unmatched (the item shows no PR, the action text still given). The PR link comes only from prUrl; without it the PR carries just its number. */
function prFor(prs: readonly { id: string; branch: string }[], id: string, prUrl?: (prId: string) => string | undefined): { id: string; url?: string } | undefined {
  const found = prs.find((p) => p.branch === `${ISSUE_BRANCH_PREFIX}${id}`);
  if (found === undefined) return undefined;
  const url = prUrl?.(found.id);
  return url === undefined ? { id: found.id } : { id: found.id, url };
}

/**
 * 生成待办清单（纯函数）：每类每张票一项（同一张票同时带 stuck 和 pr-open 时两项都列，要人做的动作不同）；范围经
 * listedInScope 过滤（带仓库级标签的票豁免）；等待起点取对应通知事件的 at、没有退回 updatedAt；超过 24 小时
 * overdue；排序 overdue 在前、组内等待从长到短。票的链接用 issueUrl，PR 的链接只用 prUrl（不拿 issueUrl 生成：
 * GitLab 上 MR 和 issue 是两套编号，issueUrl(MR 号) 会指到同号的票），没给 prUrl 时 PR 只带编号。时间认不出
 * （非 ISO）或时钟回拨时按 0 算——宁可显示「刚发生」，也不显示 NaN / 负数。
 * Build the to-do list (pure): one item per ticket per kind (a ticket carrying both stuck and pr-open lists twice —
 * the human actions differ); the scope filters through listedInScope (repo-wide-labelled tickets exempt); the waiting
 * start is the matching notification event's at, updatedAt without one; past 24 hours is overdue; sorting puts
 * overdue first, longest-waited first within each group. The ticket's link uses issueUrl; the PR's link uses only
 * prUrl (never issueUrl: on GitLab MRs and issues are numbered separately, so issueUrl(MR number) points at the
 * same-numbered ticket), and without prUrl the PR carries just its number. An unreadable time (not ISO) or a clock
 * set back counts as 0 — better "just happened" than NaN / a negative wait.
 */
export function buildTodo(input: {
  issues: Record<TodoKind, ForgeIssue[]>;
  prs: { id: string; branch: string }[];
  events: FailureEvent[];
  now: number;
  scope?: Scope;
  issueUrl?: (id: string) => string | undefined;
  prUrl?: (prId: string) => string | undefined;
  repoWideLabels?: readonly string[];
}): TodoItem[] {
  const repoWide = input.repoWideLabels ?? DEFAULT_REPO_WIDE_LABELS;
  const items: TodoItem[] = [];
  for (const kind of KINDS) {
    const notify = KIND_NOTIFY[kind];
    for (const issue of input.issues[kind] ?? []) {
      // include 传空：仓库级豁免由票上的标签判断（main-broken 的票本来就带这个标签列进来）。
      // An empty include: the repo-wide exemption is decided by the ticket's own labels (a main-broken ticket is
      // listed here precisely because it carries that label).
      if (!listedInScope(input.scope, issue, [], repoWide)) continue;
      const id = String(issue.number);
      const at = notify === undefined ? undefined : lastEventAt(input.events, id, notify);
      const start = Date.parse(at ?? issue.updatedAt);
      const waitedMs = Number.isNaN(start) ? 0 : Math.max(0, input.now - start);
      const pr = kind === "prOpen" ? prFor(input.prs, id, input.prUrl) : undefined;
      const url = input.issueUrl?.(id);
      items.push({
        kind,
        issue: id,
        title: issue.title,
        ...(url === undefined ? {} : { url }),
        ...(pr === undefined ? {} : { pr }),
        waitedMs,
        overdue: waitedMs > OVERDUE_MS,
      });
    }
  }
  return items.sort((a, b) => Number(b.overdue) - Number(a.overdue) || b.waitedMs - a.waitedMs);
}

/** 票标题压成一行：控制字符（含 TAB / LF / CR）换成空格——待办清单一行一项，标题里的换行不能伪造清单条目（needs-triage 的票正是不可信作者开的）。 / Flatten a ticket title to one line: control characters (TAB / LF / CR included) become spaces — one item per line, so a newline in a title can't forge list entries (needs-triage tickets come from untrusted authors precisely). */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, " ");

/** 等了多久的人话：不到 1 分钟 / N 分钟 / N 小时 / N 天。 / How long waited in plain words: under a minute / N minutes / N hours / N days. */
function waitedText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return t("不到 1 分钟", "under a minute");
  if (minutes < 60) return t(`${minutes} 分钟`, `${minutes} min`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(`${hours} 小时`, `${hours}h`);
  const days = Math.floor(hours / 24);
  return t(`${days} 天`, `${days}d`);
}

/** 类别的显示名和要做的动作（终端文案，措辞可调；语言在渲染时取，不冻结在模块加载时刻）。 / Each kind's display name and the action to take (terminal text, wording adjustable; the language is read at render time, never frozen at module load). */
function kindText(): Record<TodoKind, { name: string; action: string }> {
  return {
    stuck: {
      name: t("卡住", "stuck"),
      action: t("看票上的评论，拍板后去掉 sandcastle:stuck 和 ready-for-human", "read the ticket's comments, decide, then remove sandcastle:stuck and ready-for-human"),
    },
    prOpen: {
      name: t("等审 PR", "PR awaiting review"),
      action: t("审核并合并 PR", "review and merge the PR"),
    },
    needsTriage: {
      name: t("待分诊", "needs triage"),
      action: t("确认作者可信后分诊", "confirm the author is trusted and triage"),
    },
    mainBroken: {
      name: t("main 坏了", "main broken"),
      action: t("修好主分支后去掉 main-broken", "fix main, then remove main-broken"),
    },
  };
}

/**
 * 渲染待办清单（纯函数）：每项一行——标记（超过 24 小时加「⚠ 超过 24 小时」）、类别、`#n 标题`、链接（票的，
 * pr-open 项再带 PR 的；PR 没有链接时只写 PR #N）、要做的动作、等了多久；空清单返回「没有等人处理的事」。 waitedMs 已在 buildTodo 算好，
 * 这里不读时钟。
 * Render the to-do list (pure): one line per item — the marker ("⚠ over 24h" added past 24 hours), the kind,
 * `#n title`, links (the issue's, plus the PR's on a pr-open item; a PR without a link is just PR #N), the action to take and how long waited; an
 * empty list returns "Nothing is waiting on you". waitedMs is already computed by buildTodo; no clock is read here.
 */
export function renderTodo(items: readonly TodoItem[]): string {
  if (items.length === 0) return t("没有等人处理的事", "Nothing is waiting on you");
  const K = kindText();
  return items
    .map((it) => {
      const parts: string[] = [];
      if (it.overdue) parts.push(t("⚠ 超过 24 小时", "⚠ over 24h"));
      parts.push(K[it.kind].name, `#${it.issue} ${oneLine(it.title)}`);
      if (it.url !== undefined) parts.push(it.url);
      // PR 链接是 buildTodo 经 prUrl 生成的（#673 的 decided 评论：只在 GitHub 上给，/issues/<PR 号> 会跳到 PR）；
      // 没有链接时只写 PR #N（GitLab 上 MR 和 issue 是两套编号，不拿 issueUrl 凑链接）。
      // The PR link is what buildTodo produced via prUrl (#673's decided comment: given only on GitHub, where
      // /issues/<PR number> redirects to the PR); without one just PR #N is written (on GitLab MRs and issues are
      // numbered separately, so no link is cobbled together from issueUrl).
      if (it.pr !== undefined) parts.push(`PR #${it.pr.id}${it.pr.url === undefined ? "" : ` ${it.pr.url}`}`);
      parts.push(K[it.kind].action, t(`等了 ${waitedText(it.waitedMs)}`, `waited ${waitedText(it.waitedMs)}`));
      return parts.join(" · ");
    })
    .join("\n");
}

/**
 * `sandpipe todo [--scope …]`（#673）：在终端打印等人处理的待办清单。照 promote 加载项目与 forge（cli.ts 动态
 * import，不加载 main.ts），四类各调一次 listOpenIssues（多标签是「且」，这里要的是每类单查）；PR 号优先
 * listOpenPrs 一次拿全（只有 GitHub 实现），没有该方法或读失败时逐张 findPr（try/catch，取不到的票不显示 PR）；
 * PR 链接只在 GitHub 上给（GitLab 的 MR 与 issue 两套编号，只显示编号）；事件读 root 下的事件文件；范围照 run 解析但从不拒绝运行。返回算好的 items 供测试。
 * `sandpipe todo [--scope …]` (#673): prints the waiting-on-a-human to-do list to the terminal. It loads the
 * project and forge the way promote does (dynamically imported by cli.ts, never loading main.ts) and calls
 * listOpenIssues once per kind (multiple labels AND, so each kind is queried alone); PR numbers prefer one
 * listOpenPrs call (GitHub-only) and, without the method or when it fails, fall back to findPr per ticket
 * (try/catch — a ticket whose PR can't be found shows none); a PR link is given only on GitHub (GitLab numbers MRs
 * and issues separately, so only the number shows); events come from the events file under root; the scope
 * parses the way run's does but never refuses to run. Returns the built items for tests.
 */
export async function todo(
  args: string[],
  deps: { forge?: Forge; loadProject?: typeof loadProject; root?: string; now?: number } = {},
): Promise<TodoItem[]> {
  const project = await (deps.loadProject ?? loadProject)();
  setTermLanguage(project.language);
  // 没注入 forge 时（真实运行）照 main.ts 过一层脱敏；spread 会带上全部可选方法。
  // Without an injected forge (a real run), redact as main.ts does; the spread carries every optional method through.
  const forge = deps.forge ?? redactingForge(project.forge, redactKnown);
  const labels = project.labels;
  const issues: Record<TodoKind, ForgeIssue[]> = {
    stuck: forge.listOpenIssues([labels.stuck]),
    prOpen: forge.listOpenIssues([labels.prOpen]),
    needsTriage: forge.listOpenIssues([labels.needsTriage]),
    mainBroken: forge.listOpenIssues([labels.mainBroken]),
  };
  // PR 号：有 listOpenPrs 时一次拿全；没有该方法、或读失败时逐张 findPr，取不到的票不显示 PR。
  // PR numbers: one listOpenPrs call when available; without the method — or when it fails — findPr per ticket,
  // and a ticket whose PR can't be found shows none.
  const listOpenPrs = forge.listOpenPrs;
  let prs: { id: string; branch: string }[] | undefined;
  if (listOpenPrs !== undefined) {
    const listed = attempt(() => listOpenPrs(ISSUE_BRANCH_PREFIX));
    if (listed.ok) prs = listed.value;
  }
  if (prs === undefined) {
    prs = [];
    for (const it of issues.prOpen) {
      const branch = `${ISSUE_BRANCH_PREFIX}${it.number}`;
      const found = attempt(() => forge.findPr(branch, "open"));
      if (found.ok && found.value !== undefined) prs.push({ id: found.value, branch });
    }
  }
  const items = buildTodo({
    issues,
    prs,
    events: readEvents(deps.root ?? process.cwd()),
    now: deps.now ?? Date.now(),
    // 范围照 run 解析（--scope / 进程环境 / .sandcastle/.env，命令行优先）；todo 只读，scope.required 也不拒绝。
    // The scope parses the way run's does (--scope / process env / .sandcastle/.env, the command line winning);
    // todo is read-only, so scope.required never refuses.
    scope: resolveScope(scopeArg(args) ?? rawScope(process.env.SANDCASTLE_SCOPE, sandcastleEnv().SANDCASTLE_SCOPE), () => forge.viewerLogin()),
    issueUrl: (id) => forge.issueUrl?.(id),
    // PR 链接只在 GitHub 上给：/issues/<PR 号> 会跳到 PR；GitLab 的 issueUrl(MR 号) 会指到同号的票，所以不传、只显示编号。
    // A PR link only on GitHub, where /issues/<PR number> redirects to the PR; GitLab's issueUrl(MR number) would
    // point at the same-numbered ticket, so nothing is passed and only the number shows.
    ...(forge.name === "github" ? { prUrl: (id: string) => forge.issueUrl?.(id) } : {}),
    repoWideLabels: [labels.mainBroken, labels.flaky],
  });
  console.log(renderTodo(items));
  return items;
}
