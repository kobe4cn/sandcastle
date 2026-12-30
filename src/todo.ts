// sandpipe todo（#673、父议题 #667 的通知系列）：把「等人处理的事」列成一份待办清单——stuck（要人拍板）、
// pr-open（PR 等人审）、needs-triage（要人确认作者可信）、main-broken（要人修 main）的议题，每项带链接、要做的
// 动作和等了多久，超过 24 小时的排前并标出。只读命令（ADR 0009）：每类一次 forge 读，不写任何平台对象；范围
// 照 run 的写法解析（--scope / SANDCASTLE_SCOPE，命令行优先），但即使配了 scope.required 也不拒绝运行——没给
// 范围就显示全部。buildTodo / renderTodo 是纯函数（#674 的每日汇总复用）：不读文件、不调 forge、不读时钟，时间
// 和标签名都由调用方注入。等待起点取 events.jsonl 里对应通知事件的 at（stuck → notify "stuck"、pr-open →
// notify "leftForHuman"；main.ts 有两处实时 stuck 只发通知不写事件，这类议题退回 updatedAt，属预期），没有事件时
// 退回议题的 updatedAt。议题分支名模式和默认仓库级标签在模块内自定义（不从 main.ts 导入——它有顶层副作用）。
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
import { prLink } from "./leave-action.ts";
import { sandcastleEnv } from "./models.ts";
import { loadProject, type Labels } from "./profile.ts";
import { redactKnown, redactingForge } from "./redact.ts";
import { listedInScope, rawScope, resolveScope, scopeArg } from "./scope.ts";
import type { Scope } from "./scope.ts";
import { attempt } from "./shell.ts";
import { setTermLanguage, t } from "./term.ts";

/** 议题的工作分支名前缀（main.ts / promote.ts 有同样的式子，各自定义、不导入）。 / The prefix of a ticket's work branch (main.ts / promote.ts carry the same expression, each defined on its own, never imported). */
const ISSUE_BRANCH_PREFIX = "sandcastle/issue-";

/**
 * 仓库级标签的缺省名（main.ts 的 REPO_WIDE_LABELS 同义）：带这些标签的议题不受范围限制、全仓库可见。调用方配置了
 * 别的标签名时经 buildTodo 的 repoWideLabels 传入。
 * The default repo-wide label names (synonym of main.ts's REPO_WIDE_LABELS): tickets carrying them escape the scope
 * and stay visible repo-wide. A caller with other configured names passes them via buildTodo's repoWideLabels.
 */
const DEFAULT_REPO_WIDE_LABELS = ["sandcastle:main-broken", "flaky"];

/** 超过 24 小时算「等太久了」：排到前面并标出。 / Past 24 hours counts as "waited too long": sorted first and flagged. */
const OVERDUE_MS = 24 * 60 * 60 * 1000;

/** 待办类别：stuck（要人拍板）、pr-open（PR 等人审）、needs-triage（要人确认作者可信）、main-broken（要人修 main）。 / To-do kinds: stuck (a human must decide), pr-open (a PR awaiting review), needs-triage (a human must confirm the author), main-broken (a human must fix main). */
export type TodoKind = "stuck" | "prOpen" | "needsTriage" | "mainBroken";

/**
 * 收件箱卡住行的分类标记（#1220）：decide=做决定（弹窗拿 needs-human 问题当原因）；error=出错停下（行主按钮
 * 改「打开议题」），category 是归类短标签（如「沙箱出错」，认不出没有这个字段），stage 是卡在哪个阶段
 * （events.jsonl 最后一条事件的 phase，没有也没有这个字段）。#1304：decide 行另有 question——needs-human
 * 问题原文（latestStuck 的 reason，弹窗同源）；error 行另有 excerpt——停下评论剥掉「Sandcastle 停下了：」前缀
 * 的摘录。两者都按 sanitizeText → redact → clipText 清洗截 600，不是字符串或为空串时没有字段。只有卡住行带；
 * 注入失败或结果畸形时只剩 mode: "error"。
 * The inbox stuck row's classification mark (#1220): decide=do decide (the popup's reason is the needs-human
 * question); error=stopped on an error (the row's primary button becomes "open the issue"), category is the short
 * category label (like "sandbox error"; the field is absent when unrecognized), stage is where it got stuck (the
 * phase of the last event in events.jsonl; absent when there is none). #1304: a decide row also carries question —
 * the needs-human question verbatim (latestStuck's reason, the same source as the popup); an error row also carries
 * excerpt — the stop comment's excerpt minus the "Sandcastle 停下了：" prefix. Both are cleaned through sanitizeText
 * → redact → clipText and clipped at 600; a non-string or empty value leaves the field out. Only stuck rows carry
 * it; a failed or malformed injection leaves just mode: "error".
 */
export type StuckMark = { mode: "decide" | "error"; category?: string; stage?: string; question?: string; excerpt?: string };

/** 一条待办：类别、议题号（不带 #）、标题、议题的链接、pr-open 项对上的 PR、等了多久、是否超过 24 小时；卡住行另有分类标记 stuck（#1220）；pr-open 行另有 review——评审摘要（#1304：可信作者的 reviewed 标记解析出的 summary，清洗后截 300；解析不出或抛错时没有这个字段）。 / One to-do: kind, issue number (no #), title, the issue's link, the matched PR on a pr-open item, how long waited, whether past 24 hours; a stuck row also carries its classification mark stuck (#1220); a pr-open row also carries review — the review summary (#1304: the summary parsed from a trusted author's reviewed marker, cleaned and clipped at 300; unparseable or throwing leaves the field out). */
export type TodoItem = {
  kind: TodoKind;
  issue: string;
  title: string;
  url?: string;
  pr?: { id: string; url?: string };
  waitedMs: number;
  overdue: boolean;
  stuck?: StuckMark;
  review?: { summary: string };
};

/** 每类等的事件（needs-triage、main-broken 永远没有对应事件，直接退回 updatedAt）。 / The event each kind waits on (needs-triage and main-broken never have one and fall back to updatedAt directly). */
const KIND_NOTIFY: Record<TodoKind, "stuck" | "leftForHuman" | undefined> = {
  stuck: "stuck",
  prOpen: "leftForHuman",
  needsTriage: undefined,
  mainBroken: undefined,
};

/** 类别的固定顺序（同一个议题两项都列时按这个先后）。 / The kinds' fixed order (a twice-listed ticket follows it). */
const KINDS: readonly TodoKind[] = ["stuck", "prOpen", "needsTriage", "mainBroken"];

/** 该议题最后一条带这个 notify 的事件的 at（事件按写入序，数组里最后一条即最新）；没有时 undefined。 / The `at` of the ticket's last event carrying this notify (events are in write order, so the last in the array is the newest); undefined when there is none. */
function lastEventAt(events: readonly FailureEvent[], issue: string, notify: "stuck" | "leftForHuman"): string | undefined {
  let at: string | undefined;
  for (const ev of events) if (ev.issue === issue && ev.notify === notify) at = ev.at;
  return at;
}

/** 按分支 sandcastle/issue-<n> 在 open PR 列表里对上这个议题的 PR；对不上时 undefined（该项不显示 PR，动作文案照给）。PR 链接只取 prUrl（由调用方从议题链接改写，第二参数带议题号），没给或改写不出时只带编号。 / Match the ticket's PR from the open-PR list by branch sandcastle/issue-<n>; undefined when unmatched (the item shows no PR, the action text still given). The PR link comes only from prUrl (rewritten from the ticket link by the caller, the second argument carrying the ticket number); without one, or when nothing rewrites, just the number. */
function prFor(prs: readonly { id: string; branch: string }[], id: string, prUrl?: (prId: string, issueId: string) => string | undefined): { id: string; url?: string } | undefined {
  const found = prs.find((p) => p.branch === `${ISSUE_BRANCH_PREFIX}${id}`);
  if (found === undefined) return undefined;
  const url = prUrl?.(found.id, id);
  return url === undefined ? { id: found.id } : { id: found.id, url };
}

/**
 * 生成待办清单（纯函数）：每类每个议题一项（同一个议题同时带 stuck 和 pr-open 时两项都列，要人做的动作不同）；范围经
 * listedInScope 过滤（带仓库级标签的议题豁免）；等待起点取对应通知事件的 at、没有退回 updatedAt；超过 24 小时
 * overdue；排序 overdue 在前、组内等待从长到短。议题的链接用 issueUrl，PR 的链接由 prUrl 从议题链接改写
 * （#1186：GitHub /pull/<PR 号>、GitLab /-/merge_requests/<MR 号>），改写不出（没有议题链接、或结尾不是本议题号）
 * 时 PR 只带编号。时间认不出（非 ISO）或时钟回拨时按 0 算——宁可显示「刚发生」，也不显示 NaN / 负数。
 * Build the to-do list (pure): one item per ticket per kind (a ticket carrying both stuck and pr-open lists twice —
 * the human actions differ); the scope filters through listedInScope (repo-wide-labelled tickets exempt); the waiting
 * start is the matching notification event's at, updatedAt without one; past 24 hours is overdue; sorting puts
 * overdue first, longest-waited first within each group. The ticket's link uses issueUrl; the PR's link is rewritten
 * from the ticket link by prUrl (#1186: GitHub /pull/<PR number>, GitLab /-/merge_requests/<MR number>), and when
 * nothing rewrites (no ticket link, or one not ending in this ticket's number) the PR carries just its number. An
 * unreadable time (not ISO) or a clock set back counts as 0 — better "just happened" than NaN / a negative wait.
 */
export function buildTodo(input: {
  issues: Record<TodoKind, ForgeIssue[]>;
  prs: { id: string; branch: string }[];
  events: FailureEvent[];
  now: number;
  scope?: Scope;
  issueUrl?: (id: string) => string | undefined;
  prUrl?: (prId: string, issueId: string) => string | undefined;
  repoWideLabels?: readonly string[];
}): TodoItem[] {
  const repoWide = input.repoWideLabels ?? DEFAULT_REPO_WIDE_LABELS;
  const items: TodoItem[] = [];
  for (const kind of KINDS) {
    const notify = KIND_NOTIFY[kind];
    for (const issue of input.issues[kind] ?? []) {
      // include 传空：仓库级豁免由议题上的标签判断（main-broken 的议题本来就带这个标签列进来）。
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

/** 议题标题压成一行：控制字符（含 TAB / LF / CR）换成空格——待办清单一行一项，标题里的换行不能伪造清单条目（needs-triage 的议题正是不可信作者开的）。 / Flatten a ticket title to one line: control characters (TAB / LF / CR included) become spaces — one item per line, so a newline in a title can't forge list entries (needs-triage tickets come from untrusted authors precisely). */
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
      action: t("看议题上的评论，拍板后去掉 sandcastle:stuck 和 ready-for-human", "read the ticket's comments, decide, then remove sandcastle:stuck and ready-for-human"),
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
 * 渲染待办清单（纯函数）：每项一行——标记（超过 24 小时加「⚠ 超过 24 小时」）、类别、`#n 标题`、链接（议题的，
 * pr-open 项再带 PR 的；PR 没有链接时只写 PR #N）、要做的动作、等了多久；空清单返回「没有等人处理的事」。 waitedMs 已在 buildTodo 算好，
 * 这里不读时钟。
 * Render the to-do list (pure): one line per item — the marker ("⚠ over 24h" added past 24 hours), the kind,
 * `#n title`, links (the issue's, plus the PR's on a pr-open item; a PR without a link is just PR #N), the action to take and how long waited; an
 * empty list returns "Nothing is waiting on you". waitedMs is already computed by buildTodo; no clock is read here.
 */
export function renderTodo(items: readonly TodoItem[]): string {
  if (items.length === 0) return t("没有等人处理的事", "Nothing is waiting on you");
  return items
    .map((it) => {
      const parts = todoParts(it);
      if (it.overdue) parts.unshift(t("⚠ 超过 24 小时", "⚠ over 24h"));
      return parts.join(" · ");
    })
    .join("\n");
}

/** 组一项的各段（两类渲染共用）：类别、`#n 标题`、议题链接、PR、要做的动作、等了多久。 / One item's parts (shared by both renderers): the kind, `#n title`, the issue link, the PR, the action to take, how long waited. */
const todoParts = (it: TodoItem): string[] => {
  const K = kindText();
  const parts: string[] = [K[it.kind].name, `#${it.issue} ${oneLine(it.title)}`];
  if (it.url !== undefined) parts.push(it.url);
  // PR 链接是 buildTodo 经 prUrl 生成的（#1186：从议题链接改写，GitHub /pull/<PR 号>、GitLab /-/merge_requests/<MR 号>，
  // 取代 #673 当年「只在 GitHub 上给、/issues/<PR 号> 会跳转」的 decided 评论）；改写不出时没有链接，只写 PR #N，不猜地址。
  // The PR link is what buildTodo produced via prUrl (#1186: rewritten from the ticket link — GitHub /pull/<PR number>,
  // GitLab /-/merge_requests/<MR number> — superseding #673's then-decided "GitHub only, where /issues/<PR number>
  // redirects"); nothing rewritten means no link, just PR #N, never a guessed address.
  if (it.pr !== undefined) parts.push(`PR #${it.pr.id}${it.pr.url === undefined ? "" : ` ${it.pr.url}`}`);
  parts.push(K[it.kind].action, t(`等了 ${waitedText(it.waitedMs)}`, `waited ${waitedText(it.waitedMs)}`));
  return parts;
};

/**
 * 渲染待办清单的 mrkdwn 版（纯函数，#700 每日汇总的 action 用）：每项一行，同 renderTodo 的段，但超过 24 小时的
 * 项不加 ⚠ 标记、整行用 `*…*` 包起来加粗。链接只放裸 URL——notify.ts 会把 `<` `>` `&` 转义，Slack 的
 * `<url|文字>` 链接语法在这里写不出来。空清单返回空串（调用方不发空汇总）。
 * Render the to-do list as mrkdwn (pure, the #700 daily digest's action): one line per item with the same parts as
 * renderTodo, except an item past 24 hours gets no ⚠ marker — the whole line is wrapped in `*…*` for bold. Links are
 * bare URLs only — notify.ts escapes `<` `>` `&`, so Slack's `<url|text>` link syntax can't be written here. An empty
 * list returns the empty string (the caller sends no empty digest).
 */
export function renderTodoMrkdwn(items: readonly TodoItem[]): string {
  return items
    .map((it) => {
      const line = todoParts(it).join(" · ");
      return it.overdue ? `*${line}*` : line;
    })
    .join("\n");
}

/**
 * 收集 buildTodo 的输入（#700 从 todo() 抽出，每日汇总 digest.ts 复用）：四类各一次 listOpenIssues；PR 号优先
 * listOpenPrs 一次拿全（只有 GitHub 实现），没有该方法或读失败时逐张 findPr（listOpenPrs / findPr 都包 attempt，
 * 取不到的议题不显示 PR）；事件读 root 下的事件文件；issueUrl 直接给，prUrl 由 prLink 从议题链接改写（#1186：
 * GitHub /pull/<PR 号>、GitLab /-/merge_requests/<MR 号>，改写不出时没有 PR 链接）；仓库级标签用配置的标签名。
 * 只读不写、不调 setTermLanguage / console.log（留在命令层）；forge 的同步读可能抛错（比如限流），
 * 由调用方决定怎么处理。
 * Gathers buildTodo's input (extracted from todo() by #700, reused by the daily digest in digest.ts): one
 * listOpenIssues per kind; PR numbers prefer one listOpenPrs call (GitHub-only) and, without the method or when it
 * fails, findPr per ticket (listOpenPrs / findPr both wrapped in attempt — a ticket whose PR can't be found shows
 * none); events come from the events file under root; issueUrl is passed through and prUrl is rewritten from the
 * ticket link via prLink (#1186: GitHub /pull/<PR number>, GitLab /-/merge_requests/<MR number>, no PR link when
 * nothing rewrites); the repo-wide labels use the configured names. Read-only, and never calls setTermLanguage /
 * console.log (those stay at the command layer); the forge's synchronous reads may throw (a rate limit, say) — the
 * caller decides how to handle that.
 */
export function gatherTodoInput(forge: Forge, labels: Labels, root: string, now: number, scope?: Scope): Parameters<typeof buildTodo>[0] {
  const issues: Record<TodoKind, ForgeIssue[]> = {
    stuck: forge.listOpenIssues([labels.stuck]),
    prOpen: forge.listOpenIssues([labels.prOpen]),
    needsTriage: forge.listOpenIssues([labels.needsTriage]),
    mainBroken: forge.listOpenIssues([labels.mainBroken]),
  };
  // PR 号：有 listOpenPrs 时一次拿全；没有该方法、或读失败时逐张 findPr，取不到的议题不显示 PR。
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
  return {
    issues,
    prs,
    events: readEvents(root),
    now,
    issueUrl: (id) => forge.issueUrl?.(id),
    // PR 链接从议题链接改写（prLink——Forge 接口没有 prUrl，src/forges/* 是受保护路径不能加方法；#1186）：
    // GitHub /pull/<PR 号>、GitLab /-/merge_requests/<MR 号>；改写不出（没有 issueUrl 或结尾不是本议题号）时
    // prLink 退回「PR #n」兜底——那不是 URL，剥掉让 PR 只带编号。
    // The PR link is rewritten from the ticket link (prLink — the Forge interface has no prUrl and src/forges/* is
    // on the protected paths so no method can be added there; #1186): GitHub /pull/<PR number>, GitLab
    // /-/merge_requests/<MR number>; when nothing rewrites (no issueUrl, or one not ending in this ticket's number)
    // prLink falls back to the "PR #n" sentinel — not a URL, so it is stripped and the PR carries just its number.
    prUrl: (prId, issueId) => {
      const u = prLink(forge.issueUrl?.(issueId), issueId, prId);
      return u.startsWith("PR #") ? undefined : u;
    },
    repoWideLabels: [labels.mainBroken, labels.flaky],
    scope,
  };
}

/**
 * `sandpipe todo [--scope …]`（#673）：在终端打印等人处理的待办清单。照 promote 加载项目与 forge（cli.ts 动态
 * import，不加载 main.ts），收集交给 gatherTodoInput；范围照 run 解析但从不拒绝运行。返回算好的 items 供测试。
 * `sandpipe todo [--scope …]` (#673): prints the waiting-on-a-human to-do list to the terminal. It loads the
 * project and forge the way promote does (dynamically imported by cli.ts, never loading main.ts) and leaves the
 * gathering to gatherTodoInput; the scope parses the way run's does but never refuses to run. Returns the built
 * items for tests.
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
  // 范围照 run 解析（--scope / 进程环境 / .sandcastle/.env，命令行优先）；todo 只读，scope.required 也不拒绝。
  // The scope parses the way run's does (--scope / process env / .sandcastle/.env, the command line winning);
  // todo is read-only, so scope.required never refuses.
  const scope = resolveScope(scopeArg(args) ?? rawScope(process.env.SANDCASTLE_SCOPE, sandcastleEnv().SANDCASTLE_SCOPE), () => forge.viewerLogin());
  const items = buildTodo(gatherTodoInput(forge, project.labels, deps.root ?? process.cwd(), deps.now ?? Date.now(), scope));
  console.log(renderTodo(items));
  return items;
}
