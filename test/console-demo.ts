// 控制台演示启动器（#1062，#1010 拆出）：不依赖真实 gh、不依赖真实控制器的演示控制台——临时目录里写好一份
// 夹具 .sandcastle（新鲜租约、在跑交付、队列快照、今天的用量、限额、一个带选项 A/B 的 stuck 议题 #953、一个带
// PR 的等审议题 #1001 且正文声明受保护路径、两条通知目标——generic 的 URL 已写、feishu 的 URL 与密钥没写，
// #1060、#953 的两次交付时间线与日志尾部夹具 #1035），配上内存假 forge（commentIssue / removeLabel / addLabel /
// ensureLabel / commentPr 各打一行到 stdout，页面上提交决定或放行后日志里能看到调用）与依赖图面板的演示数据
// （父子、跨层 badge、环，#1035），常驻起在固定端口，把带 ?token= 的链接写进 --url-file 给 verify 会话用。
// 放 test/ 是因为它在 tsconfig 的 include 里（typecheck 覆盖）、scripts/ 受保护且不在 include 里；不做成
// sandpipe ui --demo（不进 dist、不改 CLI 公共接口）。夹具的写法（假 forge 的共享标签集合、租约的新鲜 / 过期
// 判据）和 console-e2e.test.ts 共用这一份。
// The console demo launcher (#1062, split from #1010): a demo console that needs no real gh and no real controller —
// it writes a fixture .sandcastle into a temp directory (a fresh lease, one running delivery, a queue snapshot,
// today's usage, limits, one stuck issue #953 with options A/B, and one PR-carrying awaiting-review issue #1001
// whose body declares protected paths, plus two notify targets — the generic one's URL written, the feishu one's
// URL and secret unwritten, #1060, and #953's two-delivery timeline with log-tail fixtures, #1035) and pairs it
// with an in-memory fake forge whose commentIssue / removeLabel / addLabel / ensureLabel / commentPr each print one
// line to stdout (so a decision or an allow submitted on the page shows up in the log) and the deps panel's demo
// data (parent-child, cross-layer badges, a cycle, #1035). It stays up on a fixed port and writes the ?token= link
// into --url-file for the verify session. It lives in test/ because that is inside tsconfig's include (typecheck
// covers it) while scripts/ is protected and outside it; it is not a sandpipe ui --demo (nothing in dist, no CLI
// surface change). The fixture writing (the fake forge's shared label set, the fresh / stale lease criteria) is
// shared with console-e2e.test.ts through this file.
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type ManageDeps } from "../src/console/actions.ts";
import { depsLayout, type DepsIssue } from "../src/console/deps-graph.ts";
import type { DepsState } from "../src/console/deps-panel.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import type { BoardRule } from "../src/console/rules.ts";
import { startConsole, reviewLookupFor, stuckLookupFor } from "../src/console/server.ts";
import { todoPanel, type TodoState } from "../src/console/todo-panel.ts";
import { writeBoardForge, type BoardForgeCard, type BoardForgeReviewCard } from "../src/board-forge.ts";
import { DELIVERIES_DIR, newDeliveryId, readDeliveryState, saveDeliveryState, writeJsonAtomic, type DeliveryState } from "../src/delivery-state.ts";
import { ACTION_LOG_FILE } from "../src/console/actions.ts";
import { LESSONS_MD_FILE, lessonId, writeLessonsFile } from "../src/lessons.ts";
import { EVENTS_FILE, type FailureEvent } from "../src/events.ts";
import { messages } from "../src/i18n.ts";
import { reviewedComment } from "../src/resume-state.ts";
import { t } from "../src/term.ts";
import { MERGES_FILE } from "../src/metrics.ts";
import { REVERTS_FILE } from "../src/reverts.ts";
import type { Forge, ForgeComment, ForgeIssue, IssueState } from "../src/forge.ts";
import { writeLease } from "../src/lease.ts";
import { runLockPath } from "../src/lifecycle.ts";
import type { ResolvedNotifyTarget } from "../src/notify-targets.ts";
import { CONFIG_FILE, DEFAULT_LABELS } from "../src/profile.ts";
import { prLink } from "../src/leave-action.ts";
import { readQueueSnapshot, writeQueueSnapshot } from "../src/queue-snapshot.ts";
import { repoHash6, type Podman } from "../src/sandbox/services.ts";
import { buildTodo } from "../src/todo.ts";
import { execRun, type CiConfig, type CiRun } from "../src/console/infra-ci.ts";
import { writeConsoleRecord } from "../src/console/console-record.ts";
import { deadPid } from "./fixtures.ts";

/** 演示（和 e2e）的 stuck 议题号。 / The demo's (and e2e's) stuck issue number. */
export const ISSUE = "953";
/** 演示（和 e2e）的等审议题号与它的 PR 号（#1059 评审意见 7：放行弹窗的演示行）。 / The demo's (and e2e's) awaiting-review issue number and its PR (review note 7 on #1059: the allow dialog's demo row). */
export const PR_OPEN_ISSUE = "1001";
export const PR_OPEN_PR = "1042";
/** 等审议题的正文：实现指引里声明受保护路径——放行预览读路由据此把路径列表下发进弹窗。 / The awaiting-review issue's body: the implementation guide declares protected paths — the allow preview read route parses the dialog's path list from it. */
export const PR_OPEN_BODY = [
  "放行弹窗的演示议题：PR 改到了受保护路径上，等人放行。",
  "",
  "## Implementation guide",
  "",
  "- 主要改动放 `src/console/`。",
  "- **Protected**：`src/trust.ts`、`src/protected-paths.ts/`",
].join("\n");
/** 假的 agent 登录名（卡住评论的作者，可信判据里算 bot 身份）。 / The fake agent login (the stuck comment's author, a bot identity for the trust check). */
export const AGENT_LOGIN = "sandcastle-agent";
/** 假的宿主机登录名（viewer，决定评论以它发出）。 / The fake host login (the viewer the decision comment goes out under). */
export const HOST_LOGIN = "host-user";

/**
 * stuck 议题 #953 的标题：中间夹 U+202E 和 BEL（#1088 浏览器验收）——待办标题过共用净化函数后读作「要人拍板：接入方式选哪个」，
 * 浏览器里能直接验没有反向文字或乱码。 / The stuck issue #953's title: U+202E and BEL in the middle (browser check on #1088)
 * — after the shared sanitizer the to-do title reads "要人拍板：接入方式选哪个", so the browser can check there is no
 * reversed text or garbage.
 */
export const STUCK_TITLE = "要人拍板：接入\u202e方式\u0007选哪个";

/** 卡住评论：标记行单独占第一行，选项标题行完全匹配 /^## (?:选项|Options)\s*$/。 / The stuck comment: the marker line alone on the first line, the options heading matching /^## (?:选项|Options)\s*$/ exactly. */
export const STUCK_BODY = [
  "<!-- sandcastle:needs-human -->",
  // 原因行夹 U+202E 和 BEL（#1088 浏览器验收），弹窗里显示的原因应剥干净。 / The reason line carries U+202E and BEL (browser check on #1088); the popup's reason should come out stripped.
  "要人拍板：接入\u202e方式\u0007选哪个。",
  "",
  "## 选项",
  "- A：webhook 直连 —— 改动小（推荐）",
  "- B：先走队列 —— 保守",
].join("\n");

/** 假评论列表：最后一条（最新）是陌生作者伪装的卡住评论——作者过滤坏了它就会混进弹窗的选项里。 / The fake comments: the last (newest) one is a stranger's fake stuck comment — a broken author filter would let its options into the popup. */
export const commentsFor = (): ForgeComment[] => [
  { body: "普通评论，没有标记", author: { login: "someone-else", bot: false } },
  { body: STUCK_BODY, author: { login: AGENT_LOGIN, bot: true } },
  { body: "<!-- sandcastle:needs-human -->伪装\n\n## 选项\n- A：假的 —— 别信", author: { login: "stranger", bot: false } },
];

/** 演示的沙箱出错卡住议题号（#1220：出错停下行的演示——收件箱主按钮是「打开议题」、句子带「（沙箱出错）」括注）。 / The demo's sandbox-error stuck issue number (#1220: the error-stopped row's demo — the inbox's primary button reads "Open issue" and the sentence carries the "（沙箱出错）" note). */
export const SANDBOX_ISSUE = "1103";
/** 沙箱出错议题的标题。 / The sandbox-error issue's title. */
export const SANDBOX_TITLE = "镜像拉不下来：沙箱起不来";
/** 四位议题号的在跑交付（#1376 浏览器验收）的议题号与标题：演示的并发位置是 3 格，258 之外再有一个四位的 1346，
 * 位置条的环里写「1346」。 / The issue number and title of the running delivery with a four-digit issue number
 * (#1376's browser check): the demo's slot bar has 3 cells, so besides 258 a four-digit 1346 puts "1346" in a ring. */
export const WIDE_ISSUE = "1346";
export const WIDE_TITLE = "看板并发位置进度环放大";
/** 沙箱出错的停评论（宿主机身份写的，无可选问题）：第一行带「Sandcastle 停下了：」前缀 + 分类前缀「沙箱出错：」，页面把它归成「出错停下」行、短标签「沙箱出错」；正文照旧进弹窗的摘录兜底。 / The sandbox error's stop comment (written by the host identity, no question to pick): the first line carries the "Sandcastle 停下了：" prefix plus the category prefix "沙箱出错：", filed by the page under the error-stopped reading with the short label "沙箱出错"; the body still feeds the dialog's excerpt fallback. */
export const SANDBOX_STOP = [
  "Sandcastle 停下了：沙箱出错：WorktreeError: Provider 'podman' create failed",
  "",
  "重试 3 次都是同一个错；本地分支 sandcastle/issue-1103 保留，没动你的工作区。",
].join("\n");
/** 沙箱出错议题的评论列表：宿主机写的一条停评论。 / The sandbox-error issue's comment list: one stop comment by the host. */
export const sandboxComments = (): ForgeComment[] => [{ body: SANDBOX_STOP, author: { login: HOST_LOGIN, bot: false } }];
/**
 * 演示的待分诊议题号与标题（#1428 浏览器验收：收件箱「提醒」徽章的那一行——needs-triage 归提醒级；只在 triage 开关
 * 下加入）。 / The demo's needs-triage issue number and title (#1428's browser check: the row behind the inbox
 * "reminder" badge — needs-triage sits at reminder level; it joins only under the triage switch).
 */
export const TRIAGE_ISSUE = "1215";
export const TRIAGE_TITLE = "新议题的作者没有写权限，等人确认";

/** 1001 的评审摘要（reviewed 标记里的 summary，#1304）：演示的 pr-open 行带它进待办快照。 / Issue 1001's review summary (the summary in the reviewed marker, #1304): the demo's pr-open row carries it into the to-do snapshot. */
export const REVIEWED_SUMMARY = "实现与验收说明一致，受保护路径已放行。";
/** 1001 的评论列表（#1304）：共享列表之外补一条 agent 身份的 reviewed 标记评论——评审摘要只认可信作者，这里用 agent 身份（页面上看得到，编排侧 resume 只认宿主机，两者口径的差别在 reviewLookupFor 的注释）。 / Issue 1001's comment list (#1304): the shared list plus one agent-authored reviewed marker comment — the review summary only counts trusted authors, here the agent identity (the display shows it while the orchestration-side resume only honors the host; the difference is noted in reviewLookupFor's note). */
const prOpenComments = (): ForgeComment[] => [
  ...commentsFor(),
  { body: reviewedComment("a".repeat(40), { summary: REVIEWED_SUMMARY, revisions: [], browserTag: undefined, browserVerdict: undefined }, messages("zh")), author: { login: AGENT_LOGIN, bot: true } },
];

/**
 * 假 forge：标签集合是一份共享真相，removeLabel 与 addLabel 都真的改它——listOpenIssues（decide 的 409 确认和
 * 待办 gather 都用它）按它过滤，刷新后 stuck 待办才会消失、放行后的议题能按两个标签查到。calls 记下写调用的
 * 标签与议题号（added / addIds、removed / removedIds、ensured、prComments），断言用。echo 为真时每次写调用多打
 * 一行到 stdout（演示器用：页面上提交决定或放行后能在日志里看到评论正文和标签）。 / The fake forge: the label
 * set is one shared truth and both removeLabel and addLabel really mutate it — listOpenIssues (used by decide's
 * 409 check and the to-do gather alike) filters through it, so the stuck to-do item disappears after the refresh
 * and an allowed issue is findable by its two labels. calls records the write calls' labels and issue numbers
 * (added / addIds, removed / removedIds, ensured, prComments) for assertions. With echo on, every write call also
 * prints one line to stdout (the demo uses this: after a decision or an allow on the page the log shows the
 * comment body and the labels).
 */
export const makeForge = (o: { comments: ForgeComment[]; echo?: boolean; sandbox?: boolean; triage?: boolean }) => {
  // 第二个开着的议题 #960 不带待办四类标签（不进待办面板），只让设置页的勾选列表有两行以上（#1058 评审意见 1）。
  // / The second open issue #960 carries none of the four to-do labels (stays out of the to-do panel); it only gives
  // the settings checklist more than one row (review note 1 on #1058).
  const labelsByIssue = new Map<number, string[]>([
    [Number(ISSUE), [DEFAULT_LABELS.stuck, DEFAULT_LABELS.readyForHuman]],
    [Number(PR_OPEN_ISSUE), [DEFAULT_LABELS.prOpen]],
    [960, [DEFAULT_LABELS.readyForAgent]],
  ]);
  // 沙箱出错议题（#1220）只在 sandbox 开关下加入——直接写死会让只认单卡旧行的既有断言（demo/e2e）变红。
  // / The sandbox-error issue (#1220) joins only under the sandbox switch — hardcoding it would redden the
  // existing assertions that expect a single stuck row (demo/e2e).
  if (o.sandbox === true) {
    labelsByIssue.set(Number(SANDBOX_ISSUE), [DEFAULT_LABELS.stuck]);
  }
  // 待分诊议题（#1428）同样只在 triage 开关下加入：直接写死，待办里就多一条提醒级的行，默认待办的断言（demo/e2e）
  // 变红。 / The needs-triage issue (#1428) likewise joins only under the triage switch — hardcoding it would add
  // a reminder-level to-do row and redden the default to-do assertions (demo/e2e).
  if (o.triage === true) labelsByIssue.set(Number(TRIAGE_ISSUE), [DEFAULT_LABELS.needsTriage]);
  const titles = new Map<number, string>([[960, "设置页勾选列表‮每个议题单独占一行"], [Number(PR_OPEN_ISSUE), "放行弹窗的演示议题"]]);
  if (o.sandbox === true) titles.set(Number(SANDBOX_ISSUE), SANDBOX_TITLE);
  if (o.triage === true) titles.set(Number(TRIAGE_ISSUE), TRIAGE_TITLE);
  // 议题正文按号给（#1059 评审意见 7）：等审议题带 Protected 声明，其余正文为空。 / Issue bodies keyed by number
  // (review note 7 on #1059): the awaiting-review issue declares Protected paths, the rest have empty bodies.
  const bodies = new Map<number, string>([[Number(PR_OPEN_ISSUE), PR_OPEN_BODY]]);
  const calls = { comments: [] as string[], removed: [] as string[], removedIds: [] as string[], added: [] as string[], addIds: [] as string[], ensured: [] as { name: string; color: string; desc: string }[], prComments: [] as { id: string; body: string }[] };
  // 派活假议题号从 2001 起递增（#1327）：演示里每次确认都回新号，浏览器里能看到结果行变化。
  // / Dispatch's fake issue numbers rise from 2001 (#1327): every confirm answers a fresh number, so the result
  // line visibly changes in the browser.
  let dispatchSeq = 2001;
  // 卡住行的「已等」要非零（#1224）：updatedAt 在构造时一次算好「当前时刻减 25 分钟」，各议题共用——原来每次
  // issue() 调用取当下，演示 gatherFor 传空事件流、等待起点退回 updatedAt，「已等」恒为 0 秒。演示夹具只动这里，
  // 不改 gatherFor 去读真实事件。
  // / The stuck rows' waited times must be non-zero (#1224): updatedAt is computed once at construction, "now
  // minus 25 minutes", shared by every issue — the old per-call new Date() kept the waiting start at the current
  // moment, and since the demo's gatherFor passes an empty event stream the start falls back to updatedAt, so
  // "waited" was always 0 seconds. This is the only fixture change; gatherFor stays off the real events.
  const staleAt = new Date(Date.now() - 25 * 60_000).toISOString();
  const issue = (number: number): ForgeIssue => ({ number, title: titles.get(number) ?? STUCK_TITLE, body: bodies.get(number) ?? "", labels: labelsByIssue.get(number) ?? [], updatedAt: staleAt, author: { login: AGENT_LOGIN, bot: true } });
  const forge = {
    listOpenIssues: (labels: string[]) => [...labelsByIssue].filter(([, ls]) => labels.every((l) => ls.includes(l))).map(([n]) => issue(n)),
    // 沙箱出错议题的停评论单独给（#1220），1001 的评论补 reviewed 标记（#1304）——默认列表只服务其余议题。
    // / The sandbox-error issue gets its own stop comment (#1220), and 1001's comments gain the reviewed marker
    // (#1304) — the default list only serves the remaining issues.
    issueComments: (id: string): ForgeComment[] => (o.sandbox === true && id === SANDBOX_ISSUE ? sandboxComments() : id === PR_OPEN_ISSUE ? prOpenComments() : o.comments),
    // 放行预览读路由与写路由读关联议题正文（manage.forge.issue）解析「- **Protected**」路径（#1059 浏览器验收 1：
    // 原先 issue 只是局部函数、没挂到 forge 上，演示里弹窗报 is not a function）。 / The allow preview read route and
    // the write route read the linked issue's body (manage.forge.issue) to parse the "- **Protected**" paths (browser
    // check 1 on #1059: issue used to be a local function only, so the demo dialog reported "is not a function").
    issue: (id: string): ForgeIssue => issue(Number(id)),
    // 议题页链接（#1220）：出错停下弹窗的「在 GitHub 查看完整评论」走 /api/stuck 返回的 url；假 forge 此前没有
    // 这个方法，弹窗的兜底链接就拿不到地址。 / The issue page link (#1220): the error-stopped dialog's "view the
    // full comment on GitHub" rides the url the /api/stuck route returns; the fake forge had no such method, so
    // the dialog's fallback link had no address to take.
    issueUrl: (id: string): string => `https://github.com/example/demo/issues/${id}`,
    // 一句话派活（#1327）：echo 一个递增的假议题号（从 2001 起），演示控制台的预览 → 确认能在浏览器里走通；
    // 与 issueUrl 同域，确认后的结果行能画出链接。
    // / One-line dispatch (#1327): echoes a rising fake issue number (from 2001 on) so the demo console's preview
    // → confirm walks through in a browser; same domain as issueUrl, so the result line draws its link after a
    // confirm.
    createIssue: (draft: { title: string; body: string; labels: string[] }): string => {
      const n = dispatchSeq++;
      if (o.echo) console.log(`fake-forge createIssue #${n} ${draft.title}`);
      return String(n);
    },
    commentIssue: (id: string, body: string): void => {
      if (o.echo) console.log(`fake-forge commentIssue ${id} ${body}`);
      calls.comments.push(body);
    },
    // 放行（#1059）的两个写调用也 echo：演示里提交放行后日志能看到「经控制台放行」评论与标签的建立。
    // / The allow's (#1059) two write calls echo too: after an allow in the demo the log shows the "allowed via
    // console" comment and the label being ensured.
    ensureLabel: (name: string, color: string, desc: string): void => {
      if (o.echo) console.log(`fake-forge ensureLabel ${name} ${color} ${desc}`);
      calls.ensured.push({ name, color, desc });
    },
    commentPr: (id: string, body: string): void => {
      if (o.echo) console.log(`fake-forge commentPr ${id} ${body}`);
      calls.prComments.push({ id, body });
    },
    addLabel: (id: string, label: string): void => {
      if (o.echo) console.log(`fake-forge addLabel ${id} ${label}`);
      calls.added.push(label);
      calls.addIds.push(id);
      const ls = labelsByIssue.get(Number(id));
      if (ls === undefined) labelsByIssue.set(Number(id), [label]);
      else if (!ls.includes(label)) ls.push(label);
    },
    removeLabel: (id: string, label: string): void => {
      if (o.echo) console.log(`fake-forge removeLabel ${id} ${label}`);
      calls.removed.push(label);
      calls.removedIds.push(id);
      const ls = labelsByIssue.get(Number(id));
      if (ls !== undefined) labelsByIssue.set(Number(id), ls.filter((l) => l !== label));
    },
    // 恢复路由先确认议题存在且打开（#1057 评审意见 8）：演示里的议题都当打开。 / The resume route first confirms
    // the issue exists and is open (review note 8 on #1057): every demo issue counts as open.
    issueState: (): IssueState => "open",
    viewerLogin: (): string => HOST_LOGIN,
  } as unknown as Forge;
  return { forge, calls };
};

/** 待办面板的 gather：照 ui() 的 todoPanelFor 用同一个 forge 列四类议题，PR 与事件留空。 / The to-do panel's gather: lists the four issue kinds through the same forge like ui()'s todoPanelFor, with no PRs or events. */
export const gatherFor = (forge: Forge) => (now: number): Parameters<typeof buildTodo>[0] => {
  // 议题链接（#1082）：放行弹窗里的「议题 #{i}」链接靠快照项的 url（buildTodo 的 issueUrl 入参）；弹窗只认
  // https，所以给假仓库域名。提出来给 prUrl 共用。 / The issue link (#1082): the allow dialog's "Issue #{i}"
  // link rides the to-do item's url (buildTodo's issueUrl input); the dialog only takes https, hence the fake
  // repo host. Lifted out so prUrl can reuse it.
  const issueUrl = (id: string): string => `https://github.com/example/demo/issues/${id}`;
  return {
    // 四类议题全列，stuck 之外都空。 / All four kinds listed, everything but stuck empty.
    issues: {
      stuck: forge.listOpenIssues([DEFAULT_LABELS.stuck]),
      prOpen: forge.listOpenIssues([DEFAULT_LABELS.prOpen]),
      needsTriage: forge.listOpenIssues([DEFAULT_LABELS.needsTriage]),
      mainBroken: forge.listOpenIssues([DEFAULT_LABELS.mainBroken]),
    },
    // PR 列表给等审议题的 PR（#1059 评审意见 7）：buildTodo 按 sandcastle/issue-<n> 分支配对，待办面板才出
    // 带 PR 的 prOpen 行（放行弹窗的入口）。 / The PR list carries the awaiting-review issue's PR (review note 7
    // on #1059): buildTodo pairs it through the sandcastle/issue-<n> branch, so the to-do panel gets a
    // PR-carrying prOpen row (the allow dialog's entry).
    prs: [{ id: PR_OPEN_PR, branch: `sandcastle/issue-${PR_OPEN_ISSUE}` }],
    issueUrl,
    // PR 链接照 gatherTodoInput 的接法从议题链接改写（#1186、#1187）：prLink 改写不出时退回「PR #n」
    // 兜底——那不是 URL，剥成 undefined 让 PR 只带编号。 / The PR link is rewritten from the ticket link
    // like gatherTodoInput does (#1186, #1187): prLink's "PR #n" fallback is not a URL, so it is stripped to
    // undefined and the PR carries just its number.
    prUrl: (prId, issueId) => {
      const u = prLink(issueUrl(issueId), issueId, prId);
      return u.startsWith("PR #") ? undefined : u;
    },
    events: [],
    now,
  };
};

/** 写新鲜租约（本进程、本机名、不写 procStart——快照按真实 Date.now() 和真实存活探测判 online）。 / Writes a fresh lease (this process, this host, no procStart — the snapshot judges online via the real Date.now() and liveness probes). */
export const writeFreshLease = (root: string): void => {
  writeLease(runLockPath(root), { pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() });
};

/** 写过期租约（pid 99999 不在本机跑、procStart 对不上——offline 判据是同机 pid 死或 procStart 不符，没有时间阈值）。 / Writes an expired lease (pid 99999 not running here, procStart mismatched — offline means a dead same-machine pid or a mismatched procStart, no time threshold). */
export const writeStaleLease = (root: string): void => {
  writeLease(runLockPath(root), { pid: 99999, host: hostname(), procStart: "nope", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() });
};

/** 场景的磁盘夹具：在跑交付（gate 阶段）、队列快照（今天写，不 stale；#1109 起在跑行带标题、跳过行带 blockers 原因）、今天的用量一行、未过期的限额。 / The scenario's on-disk fixtures: one running delivery (gate phase), a queue snapshot (written now, not stale; since #1109 the running row carries a title and the skipped row a blockers reason), one usage line from today, an unexpired limit. */
/** 在跑交付的 id：按进程启动时间往前 47 分钟生成，运行环境页的「已跑时长」才像真的（写死日期会越跑越长）；要旧记录的用例给 writeScenarioFiles 传自己的 id。 / The running delivery's id: generated 47 minutes before process start so the infra page's elapsed time looks real (a fixed date keeps growing). Tests that need an old record pass their own id to writeScenarioFiles. */
export const DEMO_RUNNING_DELIVERY = newDeliveryId("258", new Date(Date.now() - 47 * 60_000));

/** 演示动效场景（#1347）：把在跑的 258 挪进「已合并」列——交付状态改判 ended（在跑列的认领只收 phase !== "ended" 且 PR 未合并的交付），再往 merges.jsonl 追一条此刻的合并记录（boardFor 的认领优先级在跑压过合并，两条缺一不可）。只动 258 的状态与合并记录，writeScenarioFiles 落好的其余夹具原样不动；找不到交付状态就抛错（夹具没铺好，宁可炸也不画假场景）。 / The demo motion scenario (#1347): moves the running 258 into the "merged" column — the delivery state flips to ended (the running column only claims deliveries with phase !== "ended" and an unmerged PR) and a merge record dated this moment rides onto merges.jsonl (boardFor's claim priority ranks running over merged, so both sides are required). Only 258's state and merge record change; everything else writeScenarioFiles laid down stays untouched; a missing delivery state throws (the fixture was never laid down — better to blow up than draw a fake scenario). */
export const moveDemoToMerged = (root: string, issue = "258", at = Date.now()): void => {
  const s = readDeliveryState(root, issue);
  if (!s) throw new Error(`moveDemoToMerged: 议题 ${issue} 没有交付状态 / issue ${issue} has no delivery state`);
  saveDeliveryState(root, { ...s, phase: "ended", phaseResult: "ok" });
  appendFileSync(join(root, MERGES_FILE), `${JSON.stringify({ issue, pr: String(Number(issue) + 200), at: new Date(at).toISOString() })}\n`);
};

/** 演示卡住场景（#1347 浏览器验收）：卡住列来自假 forge 的内存标签，运行中没有文件可改——给议题（默认在跑的 258）补 stuck 标签再刷新待办，下一帧它进卡住列（卡住优先级最高，压过在跑）。演示启动器收到 SIGUSR2 时调它。 / The demo stuck scenario (#1347's browser check): the stuck column comes from the fake forge's in-memory labels, with no file to edit at runtime — this adds the stuck label to the issue (the running 258 by default) and refreshes the to-do panel, so the next frame puts it in the stuck column (stuck ranks highest, above running). The demo launcher calls it on SIGUSR2. */
export const moveDemoToStuck = (forge: Forge, todo: { refresh(): void }, issue = "258"): void => {
  forge.addLabel(issue, DEFAULT_LABELS.stuck);
  todo.refresh();
};

/** 演示的已合并列抽干场景（#1372 浏览器验收）：把 merges.jsonl 的原文按此刻拆成两阶段。one 只留窗内（最近 24 小时，
 * 含恰好 24 小时，与 boardFor 同口径）最新的一条合并记录，其余窗内记录整行拿掉；none 连它也拿掉。窗外记录、坏 JSON
 * 行、字段类型不对的行逐字保留（读侧照常逐行跳过），趋势页的数字基本不动。窗内一条都没有时两阶段相同（都是 none）。
 * now 可注入给测试。 / The demo's merged-column drain (#1372's browser check): the merges.jsonl text splits by
 * "now" into two phases. one keeps only the newest in-window (last 24 hours, exactly 24 included — the same rule as
 * boardFor) merge record and drops every other in-window line whole; none drops that one too. Out-of-window records,
 * the broken-JSON line and the wrong-typed line stay byte for byte (the readers still skip them line by line), so
 * the trends page barely moves. With no in-window record at all both phases are the same (none). now is injectable
 * for tests. */
export const demoMergedPhases = (text: string, now = Date.now()): { one: string; none: string } => {
  const lines = text.split("\n");
  const inWindow: number[] = [];
  let newest = -1;
  let newestMs = Number.NEGATIVE_INFINITY;
  lines.forEach((line, i) => {
    let v: unknown;
    // 坏行（截断的 JSON）解析失败就跳过，原样留在两阶段里。 / A broken (truncated JSON) line fails to parse and
    // is skipped, staying as is in both phases.
    try {
      v = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof v !== "object" || v === null) return;
    const r = v as Record<string, unknown>;
    if (typeof r.issue !== "string" || typeof r.pr !== "string" || typeof r.at !== "string") return;
    const ms = Date.parse(r.at);
    if (!Number.isFinite(ms) || now - ms > 24 * HOUR_MS) return;
    inWindow.push(i);
    if (ms > newestMs) {
      newestMs = ms;
      newest = i;
    }
  });
  const drop = (keep: number): string => lines.filter((_, i) => !inWindow.includes(i) || i === keep).join("\n");
  return { one: drop(newest), none: drop(-1) };
};

/** 抽干循环的默认周期（毫秒）：启动时已合并列 1 张，之后每个周期在 1 张 / 0 张之间来回切，淡出看得见也来得及看。 / The drain loop's default period (ms): the merged column starts with one card, then flips between one and none every period — the fade is visible and there is time to watch it. */
export const DEMO_DRAIN_PERIOD_MS = 8_000;

/** 抽干循环（演示启动器的 --merged-drain 与 e2e 共用）：先把 merges.jsonl 整份写成 one，之后每个周期在 one / none 之间
 * 来回切，返回停表函数（会把文件写回原文）。merges.jsonl 读不到就抛错（夹具没铺好，宁可炸也不画假场景）。整份写走
 * 临时文件加 rename：控制台每 2 秒读一次这个文件，不会读到半截。periodMs 可调，e2e 用短周期。 / The drain loop (the
 * demo launcher's --merged-drain and the e2e share it): merges.jsonl is rewritten whole as one first, then flips
 * between one and none every period; the returned stop function restores the original text. An unreadable
 * merges.jsonl throws (the fixture was never laid down — better to blow up than draw a fake scenario). Each write
 * goes through a temp file plus rename: the console reads this file every 2 seconds and never sees a half write.
 * periodMs is tunable — the e2e uses a short one. */
export const startDemoMergedDrain = (root: string, periodMs: number = DEMO_DRAIN_PERIOD_MS): (() => void) => {
  const file = join(root, MERGES_FILE);
  let base: string;
  try {
    base = readFileSync(file, "utf8");
  } catch {
    throw new Error(`startDemoMergedDrain: ${MERGES_FILE} 读不到 / unreadable`);
  }
  const phases = demoMergedPhases(base);
  const write = (text: string): void => {
    writeFileSync(`${file}.tmp-${process.pid}`, text);
    renameSync(`${file}.tmp-${process.pid}`, file);
  };
  let live = true;
  write(phases.one);
  const timer = setInterval(() => {
    write(live ? phases.none : phases.one);
    live = !live;
  }, periodMs);
  return () => {
    clearInterval(timer);
    write(base);
  };
};

export const writeScenarioFiles = (root: string, delivery: string = DEMO_RUNNING_DELIVERY): void => {
  saveDeliveryState(root, {
    repo: root, issue: "258", delivery, attempt: 2, attempts: 2,
    phase: "gate", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
    // 控制器写的槽位状态（#1155 评审决定）：演示的 258 在门槛里干活、占一个槽位。 / The controller-written
    // slot state (#1155's review decision): the demo's 258 works inside the gate and holds one slot.
    slotState: "working",
    // resource.owner 是当前租约持有者（#1161）：有效租约下 owner 缺失或对不上会被判成遗留交付（控制器已重启），
    // 演示与 e2e 的 258 都该照旧在跑，所以照 writeFreshLease 的口径（host:pid）写当前进程。 / resource.owner is
    // the current lease holder (#1161): under a valid lease a missing or mismatching owner judges leftover
    // (controller restarted), and the demo's and e2e's 258 should stay running, so it's written as this process,
    // matching writeFreshLease (host:pid).
    resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
  });
  // 在跑面板的 gate 日志尾：补一份刚写（writeFileSync 落盘即当前）的日志，演示能看到「运行中 · gate」的尾行。
  // / The running panel's gate log tail: write a just-written log (writeFileSync lands at now) so the demo shows
  // the tail lines of "running · gate".
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  // 日志名里的时刻往前挪 5 分钟（#1216）：门槛段的起点取日志名时刻、终点取当前（在跑段终点取当前时刻），
  // 演示里在跑段有分钟级的可见长度，不再是起点终点相同、耗时显示「0 秒」。
  // / The moment in the log's name moves back 5 minutes (#1216): the gate segment starts at the log-name moment
  // and ends at the current moment (a running segment's end takes now), so the demo's running segment shows a
  // visible minutes-long span instead of identical start and end with a "0 秒" duration.
  writeFileSync(join(root, ".sandcastle/logs", `gate-258-${localStamp(Date.now() - 5 * 60_000)}.log`), "门禁跑批进行中（演示夹具）\n");
  // 看板位置条的可展开日志（#1343）：给在跑的 258 写一份会话日志（latestIssueLog 认的三种日志里 mtime 最新
  // 的那份——用 utimesSync 摆到 5 秒后，压过上面刚写的 gate 日志），六行内容、其中一行是假秘密（演示经 .env
  // 认得，/api/log 逐行脱敏后展开卡里看到的是 ***）。 / The board slot bar's expandable log (#1343): write the
  // running 258 a session log (the newest-mtime one among the three kinds latestIssueLog knows — staged 5
  // seconds ahead with utimesSync, beating the gate log just written above), six lines with one fake-secret
  // line (known to the demo through the .env; after /api/log's per-line redaction the expansion card shows ***).
  const sessionLog = join(root, ".sandcastle/logs", "sandcastle-issue-258-implement-258-2.log");
  writeFileSync(sessionLog, [
    "[07:55:01] 开始实现看板位置展开（演示夹具）",
    "[07:55:02] 读取 src/console/page.ts 的看板段落",
    `SANDPIPE_NOTIFY_WEBHOOK=${DEMO_WEBHOOK_URL}`,
    "[07:55:04] 位置条改成 details，展开拉 /api/log",
    "[07:55:05] 回包按行脱敏，取最后 5 行",
    "[07:55:06] 收起时序号 +1，迟到回包丢弃",
  ].join("\n"));
  // utimesSync 的数字参数按秒算，传毫秒会把 mtime 摆到几百年后；用 Date 传。 / utimesSync reads a number as seconds — passing ms lands the mtime centuries ahead; pass a Date.
  utimesSync(sessionLog, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  // 已调度 1120 带一条脏标题（#1111 浏览器验收）：议题页应显示剥净、遮掉、截到 200 码点后的样子；1009 不带标题，议题页仍显示「—」。
  // / Scheduled 1120 carries a dirty title (browser check on #1111): the issues page should show it stripped, masked
  // and clipped to 200 code points; 1009 carries none and still shows "—".
  // 在跑 258 和上面的在跑交付同号（议题页的标题回退落到同一行）；跳过 1101 等的是 #1100——议题页跳过行在位置后显示「在等 #1100 关闭」，与总览队列面板同一行同一份文案；跳过 1102 与在跑的 258 文件冲突——队列里有一行文件冲突，英文演示（SANDPIPE_LANG=en）才看得到改后的修饰读法「it and in-progress #258 both change …」（#1216）。 / Running 258 shares the number with the running delivery above (the issues page's title fallback lands on the same row); skipped 1101 waits on #1100 — the issues page shows "waiting on #1100 to close" after the location, the same copy as the overview queue panel's row; skipped 1102 conflicts with the running 258 over a file — with one fileConflict row in the queue, the English demo (SANDPIPE_LANG=en) can show the reworded qualifier "it and in-progress #258 both change …" (#1216).
  writeQueueSnapshot(root, {
    at: new Date().toISOString(),
    tickets: [
      { issue: ISSUE, state: "scheduled" },
      { issue: "1009", state: "scheduled" },
      { issue: "1120", state: "scheduled", title: DIRTY_QUEUE_TITLE },
      { issue: "258", state: "running", title: "队列快照的标题贯通到议题页" },
      { issue: "1101", state: "skipped", reason: { kind: "blockers", issues: ["#1100"] } },
      { issue: "1102", state: "skipped", reason: { kind: "fileConflict", owner: "258", ownerKind: "running", file: "src/queue.ts" } },
    ],
  });
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(root, ".sandcastle/logs/usage.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), profile: "glm", phase: "implement", input: 120, cacheCreation: 0, cacheRead: 0, output: 0 })}\n`);
  writeFileSync(join(root, ".sandcastle/logs/limits.json"), JSON.stringify({ glm: { until: Date.now() + 60_000 } }));
};

// —— 趋势页的演示夹具（#1033 浏览器验收）：GET /api/trends 在演示里有非空数据可看。时间都相对 now（默认启动
// 时刻），只写交付历史子目录（不写 deliveries/<n>.json，在跑面板不受影响）。days=7 下：当前窗合并 901 / 902 /
// 903 加 902 的跟进 PR 二次合并（#1302 看板「已合并」列的演示），前一窗合并 904 / 905——合并 4 比 2、中位周期
// 5h 比 11h、首次过门槛率 2/3 比 1/2（901 的交付重试两次、第一次挂过 gate，按交付去重只算一次；902 的二次
// 合并分母按议题去重不涨、交付开工早于上一次合并进不了周期样本）三张卡变好；人工介入按议题去重 2 比 1 变差（953 的 stuck 与 decide
// 只算一次，加 959 的 leftForHuman——merge 阶段非 policy（合并失败留给人），land 阶段的留 PR 给人合并在
// #1185 后不算介入了；环比两个方向都看得到）；当前窗的失败事件五类齐全：门槛 1、审查 1、
// 限额 1（带 profile 又是 transient，按限额算）、断连 1、其他 2（953 的 stuck 与 959 的合并失败留给人）。窗口边界恰在 now − days×24h 依赖请求时刻，演示里摆不出来，由 test/console-trends.test.ts
// 锁住。
// —— Demo fixtures for the trends route (#1033 browser check): GET /api/trends has non-empty data in the demo.
// Every time is relative to now (startup by default); only the delivery history subdirectories are written (no
// deliveries/<n>.json, so the running panel is untouched). With days=7: 901 / 902 / 903 merge in the current
// window plus 902's follow-up PR merging again (the board's merged-column demo, #1302), 904 / 905 in the previous
// one — merged 4 vs 2, median cycle 5h vs 11h, first-pass 2/3 vs 1/2 (901's delivery retried twice with a gate
// failure on the first, deduped by delivery to one; 902's second merge leaves the by-issue denominator alone and
// its delivery starts before the previous merge, never entering the cycle samples) all improve; interventions
// dedupe by issue to 2 vs 1, worsening (953's stuck and decide once, plus 959's leftForHuman — merge phase,
// non-policy, a merge failure left to a human; the land-phase PR left for a human to merge stopped counting after
// #1185; both directions visible); the current window's failures cover all five causes: gate 1, review 1, limit 1 (a profile on a
// transient event counts as the limit), transient 1, other 2 (953's stuck and 959's merge failure left to a human). A window edge exactly at now − days×24h hinges on the request time,
// can't be staged in a demo, and is locked by test/console-trends.test.ts.

const HOUR_MS = 3_600_000;
/** 交付 ID：议题号 + 尾部 14 位 UTC 时间戳（deliveryTimestamp 的格式）。 / A delivery id: the issue plus a trailing 14-digit UTC stamp (deliveryTimestamp's format). */
const deliveryIdAt = (issue: string, ms: number): string => `${issue}-${new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;

/** 写趋势夹具：merges.jsonl、交付历史、events.jsonl、console-actions.jsonl、reverts.json。 / Writes the trend fixtures: merges.jsonl, the delivery history, events.jsonl, console-actions.jsonl, reverts.json. */
export const writeTrendFiles = (root: string, at = Date.now()): void => {
  // 对齐到整秒：交付 ID 只记到秒，中位周期才是整 5h / 11h。 / Aligned to a whole second: delivery ids stop at seconds, so the median cycle comes out at exactly 5h / 11h.
  const now = Math.floor(at / 1000) * 1000;
  const ago = (h: number): number => now - h * HOUR_MS;
  const iso = (h: number): string => new Date(ago(h)).toISOString();
  // [议题, 开工距 now 的小时数, 合并距 now 的小时数, 尝试次数] / [issue, start hours ago, merge hours ago, attempts]
  const runs: [string, number, number, number][] = [
    ["901", 77, 72, 2],
    ["902", 51, 48, 1],
    ["903", 32, 24, 1],
    ["904", 250, 240, 1],
    ["905", 228, 216, 1],
  ];
  const did = new Map<string, string>();
  for (const [issue, start, , attempts] of runs) {
    const delivery = deliveryIdAt(issue, ago(start));
    did.set(issue, delivery);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const s: DeliveryState = { repo: root, issue, delivery, attempt, attempts, phase: "ended", phaseResult: attempt === attempts ? "ok" : "failed", baseSha: "b".repeat(40), headSha: "a".repeat(40) };
      writeJsonAtomic(join(root, DELIVERIES_DIR, issue, `${delivery}-${attempt}.json`), s);
    }
  }
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  // 每份 jsonl 末尾夹一行坏 JSON（截断）和一行字段类型不对的行，交付历史夹一份坏文件：读侧逐行跳过，
  // 浏览器里 /api/trends 照常回 200、数字与没有坏行时一样（#1033 浏览器验收「坏行跳过」）。
  // / Each jsonl ends with a broken-JSON (truncated) line and a wrong-typed line, the delivery history carries one
  // broken file: the readers skip them line by line, so /api/trends in the browser still answers 200 with the same
  // numbers as without them (#1033 browser check "broken lines skipped").
  const BROKEN = '{"issue":"999","at":"坏行 / broken line\n';
  const lines = (rows: unknown[], wrongTyped: unknown): string => `${rows.map((r) => `${JSON.stringify(r)}\n`).join("")}${BROKEN}${JSON.stringify(wrongTyped)}\n`;
  writeFileSync(join(root, DELIVERIES_DIR, "901", "broken.json"), '{"issue":"901","delivery":');
  // 902 的跟进 PR 二次合并（#1302 看板「已合并」列的演示）：2 小时前、PR 1202。趋势合并卡 3→4、每日合计 3→4；
  // 首次过门槛率不动——分母按议题去重仍是 {901,902,903}，902 的合并交付没挂过门槛照旧算过；周期样本也不动——
  // 902 的交付开工（51h 前）早于它上一次合并（48h 前），进不了「上一次合并之后」的样本窗。
  // / 902's follow-up PR merges a second time (the board's merged-column demo, #1302): 2 hours ago, PR 1202. The
  // trends' merged card goes 3→4 and the daily sum 3→4; the first-pass rate is untouched — the denominator dedupes
  // by issue to {901,902,903} and 902's merging delivery never failed the gate, still a pass; the cycle samples are
  // untouched too — 902's delivery started (51h back) before its previous merge (48h back), so it never enters the
  // "after the previous merge" sample window.
  writeFileSync(join(root, MERGES_FILE), lines([...runs.map(([issue, , merged]) => ({ issue, pr: String(Number(issue) + 200), at: iso(merged) })), { issue: "902", pr: "1202", at: iso(2) }], { issue: 901, pr: "1101", at: iso(1) }));
  // 回滚记录（#1320 趋势页回滚率卡的演示）：1101（72h 前合并）60h 前被 revert、1105（216h 前合并，前窗）
  // 200h 前被 revert——days=7 时回滚率 1/4=0.25、前窗 1/2=0.5（变好），days=30 时 2/6；99 是查无此合并的
  // 记录，分子分母都不算。scanReverts 平时由控制器写，演示夹具直接落同一份文件。
  // / Revert records (the trends page's revert-rate card demo, #1320): 1101 (merged 72h back) reverted 60h back
  // and 1105 (merged 216h back, the previous window) reverted 200h back — at days=7 the rate reads 1/4 = 0.25
  // against a previous 1/2 = 0.5 (better), at days=30 it reads 2/6; 99 matches no merge and counts in neither
  // side. scanReverts normally writes this from the controller; the demo fixture lays down the same file directly.
  writeJsonAtomic(join(root, REVERTS_FILE), [
    { pr: "1101", at: iso(60), sha: "c".repeat(40) },
    { pr: "1105", at: iso(200), sha: "d".repeat(40) },
    { pr: "99", at: iso(30), sha: "e".repeat(40) },
  ]);
  const events: FailureEvent[] = [
    // 当前窗：门槛（901 第一次尝试）、审查、限额、断连、其他两条（953 的 stuck 与 959 的 leftForHuman——
    // merge 阶段非 policy 的合并失败留给人，#1156 评审；两者都算人工介入。#1185 后 land 阶段的 leftForHuman
    // 即留 PR 给人合并不再算介入，夹具里不留这类事件）。
    // / Current window: gate (901's first attempt), review, limit, transient, two others (953's stuck and 959's
    // leftForHuman — a merge failure left to a human, non-policy, #1156 review; both count as interventions.
    // After #1185 a land-phase leftForHuman, i.e. the PR left for a human to merge, is no intervention and the
    // fixture keeps no such event).
    { at: iso(76), issue: "901", delivery: did.get("901"), attempt: 1, phase: "gate", class: "code", reason: "lint 不过 / lint failed" },
    { at: iso(31), issue: "903", delivery: did.get("903"), attempt: 1, phase: "review", class: "code", reason: "评审打回 / review rejected" },
    { at: iso(49), issue: "958", phase: "implement", class: "transient", reason: "撞用量限额 / usage limit hit", profile: "glm" },
    { at: iso(96), issue: "958", phase: "implement", class: "transient", reason: "连接被重置 / connection reset" },
    { at: iso(120), issue: ISSUE, phase: "implement", class: "code", reason: "要人拍板 / needs a human", notify: "stuck" },
    { at: iso(12), issue: "959", phase: "merge", class: "code", reason: "合并冲突留给人 / merge conflict left to a human", notify: "leftForHuman" },
    // 1001 的留 PR 原因（#1305）：autoMerge 关着时的标准出口（main.ts 的 prAwaitingMerge），merge 阶段、
    // policy 类——介入与失败计数都排除它（trends 的 isAwaitingHuman 口径），只喂看板待审卡的原因行。
    // / 1001's left-PR reason (#1305): the standard autoMerge-off exit (main.ts's prAwaitingMerge), merge
    // phase, policy class — both the intervention and failure counts exclude it (trends' isAwaitingHuman rule),
    // it only feeds the board review card's reason row.
    { at: iso(10), issue: PR_OPEN_ISSUE, phase: "merge", class: "policy", reason: "autoMerge 关着，留给人合并 / autoMerge off, left to a human merge", notify: "prAwaitingMerge" },
    // 前一窗：904 挂过 gate；一条 stuck。 / Previous window: 904's gate failure; one stuck.
    { at: iso(249), issue: "904", delivery: did.get("904"), attempt: 1, phase: "gate", class: "code", reason: "测试不过 / tests failed" },
    { at: iso(260), issue: "906", phase: "implement", class: "code", reason: "要人拍板 / needs a human", notify: "stuck" },
  ];
  writeFileSync(join(root, EVENTS_FILE), lines(events, { at: 12345, issue: "901", phase: "gate", class: "code", reason: "类型不对 / wrong type" }));
  // 控制台动作：只有 decide 且成功的那行算介入；失败的 decide 与 resume 不算。 / Console actions: only the successful decide counts; the failed decide and the resume don't.
  writeFileSync(join(root, ACTION_LOG_FILE), lines([
    { at: iso(20), action: "decide", target: ISSUE, ok: true, message: "choice A" },
    { at: iso(21), action: "decide", target: ISSUE, ok: false, message: "409" },
    { at: iso(22), action: "resume", target: "958", ok: true, message: "resumed" },
  ], { at: iso(23), action: "decide", target: ISSUE, ok: "true", message: "类型不对 / wrong type" }));
};

// —— 时间线与日志尾部的演示夹具（#1035 浏览器验收）：#/issue/953 的七条泳道有真形状可看——两次交付、
// 门槛重试叠两段（最新在前、第 1 次被失败事件认领标 ✕）、实现 / 审查也各两次；点门槛色块能看到带假秘密的
// 日志尾部（演示进程经 .env 认得这个值，页面显示 ***；e2e 里用 registerSecret 登记同一值）。
// —— Demo fixtures for the timeline and the log tail (browser check on #1035): #/issue/953's seven lanes get a
// real shape to look at — two deliveries, the gate's retry stacked as two segments (newest first, the first one
// claimed by the failure event and marked ✕), implement / review twice each; clicking a gate segment opens a log
// tail carrying the fake secret (the demo process knows the value through the .env and the page shows ***; the e2e
// registers the same value via registerSecret).

/** 文件名里的本地时区戳 yyyymmdd-HHMMSS（GATE_LOG_RE 的捕获形状；timeline 的 localStampMs 按本机时区读回，所以写也用本地字段）。 / The file-name stamp in the machine's local zone yyyymmdd-HHMMSS (GATE_LOG_RE's captured shape; timeline's localStampMs reads it back in the local zone, so the writer uses local fields too). */
const localStamp = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

/**
 * 写 #953 的时间线夹具：交付历史（writeJsonAtomic 只写子目录，不写 deliveries/953.json，在跑面板不受影响）、
 * 五份会话日志（没有用量行 → 对数近似段，泳道取自日志名前缀）、两个门槛日志（段的起点取文件名里的本地戳、
 * 终点取 mtime，所以两样都用 utimesSync 摆准）与一条追加进 events.jsonl 的 gate 失败事件——它落在第 1 个门槛
 * 段 ±90 秒的认领窗里，第 1 次尝试才标 failed。日志内容各夹一行假秘密（DEMO_WEBHOOK_URL，example.invalid）。
 * / Writes #953's timeline fixtures: the delivery history (writeJsonAtomic into the subdirectory only, no
 * deliveries/953.json so the running panel stays untouched), five session logs (no usage rows → log-only approx
 * segments, the lane taken from the log-name prefix), two gate logs (a segment's start comes from the local stamp
 * in the file name and its end from the mtime — both are staged with utimesSync), and one gate failure event
 * appended to events.jsonl — it lands inside the first gate segment's ±90s claim window, so attempt 1 is marked
 * failed. Each gate log carries one fake-secret line (DEMO_WEBHOOK_URL, example.invalid).
 */
export const writeTimelineFiles = (root: string, at = Date.now()): void => {
  const logDir = join(root, ".sandcastle", "logs");
  mkdirSync(logDir, { recursive: true });
  // 两段交付历史：第 1 次失败、第 2 次成功。 / Two history entries: the first attempt failed, the second ok.
  const delivery = deliveryIdAt(ISSUE, at);
  for (const attempt of [1, 2] as const) {
    const s: DeliveryState = { repo: root, issue: ISSUE, delivery, attempt, attempts: 2, phase: "ended", phaseResult: attempt === 2 ? "ok" : "failed", baseSha: "b".repeat(40), headSha: "a".repeat(40) };
    writeJsonAtomic(join(root, DELIVERIES_DIR, ISSUE, `${delivery}-${attempt}.json`), s);
  }
  // 会话日志：prep 一次、implement 与 review 各两次（文件名尾缀 -1/-2），泳道靠前缀。内容与脱敏无关，两三行即够。
  // / Session logs: prep once, implement and review twice each (the -1/-2 name suffixes); the lane rides the prefix.
  // Content stays clear of redaction — a couple of lines each is enough.
  const touch = (name: string, offsetMs: number, body: string[]): void => {
    const p = join(logDir, name);
    writeFileSync(p, `${body.join("\n")}\n`);
    // utimesSync 的数字参数按秒算，传毫秒会把 mtime 摆到几百年后；用 Date 传。 / utimesSync reads a number as seconds — passing ms lands the mtime centuries ahead; pass a Date.
    utimesSync(p, new Date(at + offsetMs), new Date(at + offsetMs));
  };
  touch(`sandcastle-prep-base-prep-${ISSUE}.log`, 0.5 * HOUR_MS, ["准备基线 / prepping the base branch"]);
  touch(`sandcastle-issue-${ISSUE}-implement-${ISSUE}-1.log`, 2 * HOUR_MS, ["实现第 1 次：改 src/console / implementing, take 1"]);
  touch(`sandcastle-issue-${ISSUE}-review-${ISSUE}-1.log`, 3 * HOUR_MS, ["自审第 1 次 / reviewing, take 1"]);
  touch(`sandcastle-issue-${ISSUE}-implement-${ISSUE}-2.log`, 5.5 * HOUR_MS, ["实现第 2 次：按评审改 / implementing, take 2"]);
  touch(`sandcastle-issue-${ISSUE}-review-${ISSUE}-2.log`, 6 * HOUR_MS, ["自审第 2 次 / reviewing, take 2"]);
  // 两个门槛日志：起点在文件名里（第 1 次开工后 3h、第 2 次 6h），终点用 mtime 摆到 40 / 30 分钟后；日志里各
  // 夹一行假秘密，浏览器点色块看尾部时应只见 ***。 / Two gate logs: the starts live in the file names (3h after
  // kickoff for take 1, 6h for take 2), the ends staged 40 / 30 minutes later via mtime; each carries one
  // fake-secret line, so a click's log tail should show only ***.
  const gateBody = (take: number, why: string): string[] => [
    `门槛第 ${take} 次：${why} / gate take ${take}: ${why}`,
    `SANDPIPE_NOTIFY_WEBHOOK=${DEMO_WEBHOOK_URL}`,
  ];
  touch(`gate-${ISSUE}-${localStamp(at + 3 * HOUR_MS)}.log`, 3 * HOUR_MS + 40 * 60_000, gateBody(1, "lint 不过 / lint failed"));
  touch(`gate-${ISSUE}-${localStamp(at + 6 * HOUR_MS)}.log`, 6 * HOUR_MS + 30 * 60_000, gateBody(2, "通过 / passed"));
  // gate 失败事件追加在 events.jsonl 末尾（appendFileSync 建缺失的文件）：时刻落在第 1 个门槛段 [3h, 3h40m] 的
  // ±90 秒认领窗内、又不在第 2 段的窗里，于是认领给第 1 段标 failed。必须追加而不是重写——writeTrendFiles 先
  // 整写 events.jsonl，这里的行要排在它后面才活下来（seedConsoleDemo 的顺序保证）。 / The gate failure event is
  // appended to events.jsonl (appendFileSync creates a missing file): its time falls inside the first gate
  // segment's [3h, 3h40m] ±90s claim window and outside the second's, so it claims take 1 and marks it failed.
  // Appending is mandatory — writeTrendFiles writes events.jsonl wholesale first, and this row only survives when
  // it comes after (seedConsoleDemo's ordering guarantees that).
  const failedAt = at + 3 * HOUR_MS + 41 * 60_000;
  const ev: FailureEvent = { at: new Date(failedAt).toISOString(), issue: ISSUE, delivery, attempt: 1, phase: "gate", class: "code", reason: "lint 不过 / lint failed" };
  appendFileSync(join(root, EVENTS_FILE), `${JSON.stringify(ev)}\n`);
};

/**
 * 被中断议题的时间线夹具（#1211 浏览器验收，labors #3044 形状）：议题 1211，交付已收尾（phase ended，
 * 不触发「进行中」标记，画面全静态）。实现会话（开工 30 分）与验收会话（开工 1 小时）在 3 小时处被同一次
 * 控制器接管打断——两个日志的 mtime 都停在 3 小时，两场的末段认领窗都罩住同一条 interrupt / cancelled
 * 事件（旧口径两段终点都被拉到中断时刻、互相重叠）；新控制器 3 小时 20 分重开实现，随后两次修复——照编排器的真实命名写进同一个 fix-1211 日志（修复 run 名恒为 fix-<id>，
 * 两次修复是同一日志里的两个开工头，第二个拆段时标 resumed；前一段没被中断，所以照样算新的一次、显示「修复 #2」）。封顶后实现泳道的子条
 * 互不重叠：实现 #1 以验收的开工时刻（1 小时）收尾，验收 #1 止于中断时刻、标「已中断」，实现泳道合计按
 * 并集不超过整条时间线的跨度。日志体一两行即够（时间线只读文件名、mtime 与 `--- Run started:` 头）；
 * 事件必须追加——writeTrendFiles 先整写 events.jsonl，seedConsoleDemo 的顺序保证这行排在后面。不并进
 * writeTimelineFiles：它被 console-viz-e2e 直接调用、断言 953 的形状，别动。
 * / The interrupted issue's timeline fixture (#1211's browser check, labors #3044's shape): issue 1211, the
 * delivery ended (phase ended — no "running" marks fire, the picture is fully static). The implement session
 * (started at 30 minutes) and the verify session (started at 1 hour) are both broken by one controller takeover
 * at the 3-hour mark — both logs' mtimes stop there, so both sessions' final claim windows swallow the same
 * interrupt / cancelled event (the old rule pulled both ends to the interrupt moment and they overlapped); the
 * new controller reopens implement at 3h20m, then two fixes follow — written the way the orchestrator really
 * names them, into one fix-1211 log (a fix run's name is always fix-<id>, so the two fixes are two start headers
 * in one log and the second splits off as resumed; the first was not interrupted, so it still counts as a new fix
 * and reads "修复 #2"). Once capped the implement lane's sub-steps
 * never overlap: implement #1 ends at verify's start (1 hour), verify #1 ends at the interrupt moment marked
 * "interrupted", and the implement lane's union total stays inside the whole timeline's span. A line or two of
 * body each is enough (the timeline reads only the file name, the mtime and the `--- Run started:` headers);
 * the event must be appended — writeTrendFiles writes events.jsonl wholesale first, and seedConsoleDemo's
 * ordering keeps this row after it. Kept apart from writeTimelineFiles: console-viz-e2e calls that one directly
 * and asserts 953's shape, so it stays untouched.
 */
const TL_INTERRUPTED_ISSUE = "1211";
export const writeInterruptedTimelineFiles = (root: string, at = Date.now()): void => {
  const logDir = join(root, ".sandcastle", "logs");
  mkdirSync(logDir, { recursive: true });
  const delivery = deliveryIdAt(TL_INTERRUPTED_ISSUE, at);
  const st: DeliveryState = { repo: root, issue: TL_INTERRUPTED_ISSUE, delivery, attempt: 1, attempts: 1, phase: "ended", phaseResult: "ok", baseSha: "b".repeat(40), headSha: "a".repeat(40) };
  writeJsonAtomic(join(root, DELIVERIES_DIR, TL_INTERRUPTED_ISSUE, `${delivery}-1.json`), st);
  // mtime 用 utimesSync 摆（数字参数按秒算，传 Date，同 writeTimelineFiles 的 touch）。 / The mtimes are
  // staged with utimesSync (its number form reads seconds, so pass Date values, like writeTimelineFiles's touch).
  const touch = (name: string, offsetMs: number, headers: number[], body: string[]): void => {
    const p = join(logDir, name);
    const lines = headers.map((t) => `--- Run started: ${new Date(t).toISOString()} ---`);
    writeFileSync(p, `${[...lines, ...body].join("\n")}\n`);
    utimesSync(p, new Date(at + offsetMs), new Date(at + offsetMs));
  };
  const intAt = at + 3 * HOUR_MS;
  touch(`sandcastle-issue-${TL_INTERRUPTED_ISSUE}-implement-${TL_INTERRUPTED_ISSUE}-1.log`, 3 * HOUR_MS, [at + 30 * 60_000], ["实现第 1 次：改 src/console / implementing, take 1"]);
  touch(`sandcastle-issue-${TL_INTERRUPTED_ISSUE}-verify-${TL_INTERRUPTED_ISSUE}-1.log`, 3 * HOUR_MS, [at + HOUR_MS], ["验收第 1 次：跑测试 / verifying, take 1"]);
  touch(`sandcastle-issue-${TL_INTERRUPTED_ISSUE}-implement-${TL_INTERRUPTED_ISSUE}-2.log`, 4 * HOUR_MS, [intAt + 20 * 60_000], ["实现第 2 次：新控制器重开 / implementing, take 2 (new controller)"]);
  touch(`sandcastle-issue-${TL_INTERRUPTED_ISSUE}-fix-${TL_INTERRUPTED_ISSUE}.log`, 5 * HOUR_MS + 30 * 60_000, [intAt + 70 * 60_000, intAt + 110 * 60_000], ["修复第 1 次：按门槛输出改 / fixing, take 1", "修复第 2 次：按复审意见改 / fixing, take 2"]);
  // 接管补写的 interrupt / cancelled 事件追加在 events.jsonl 末尾（appendFileSync 建缺失的文件）。
  // / The takeover's backfilled interrupt / cancelled event appends to the end of events.jsonl (appendFileSync
  // creates a missing file).
  const ev: FailureEvent = { at: new Date(intAt).toISOString(), issue: TL_INTERRUPTED_ISSUE, delivery, attempt: 1, phase: "interrupt", class: "cancelled", reason: "控制器被接管，运行被中断 / controller taken over, run interrupted" };
  appendFileSync(join(root, EVENTS_FILE), `${JSON.stringify(ev)}\n`);
};

/**
 * 依赖图面板的演示数据（#1035 浏览器验收）：八个议题——在跑 258（#1184 之二起必须列进来：演示的队列快照里
 * 258 在跑，控制台会把「拉取成功且晚于快照、不在已开列表」的在跑行反推成「可能已关闭」）；父议题 1100 排队中；
 * 1101 是它的子议题、被它挡；1102 被它挡；1103 被子议题 1101 挡而自己的 parent 是 1100（隔两层 → 角标 ↖ #1100）；
 * 1104 ⇄ 1105 一对环；等审 959（#1302 看板用：writeTrendFiles 给它留了一条 12 小时前的 leftForHuman 事件，
 * 看板「待审」列的这张卡带着那条留 PR 的原因）。views[0] 是整图（8 节点），views[1] 是按父议题 1100 的子图
 * （1100/1101/1103，3 < 8，下拉筛选有变化可看）。
 * / The deps panel's demo data (browser check on #1035): eight issues — the running 258 (from #1184's part two it
 * must be listed: the demo's queue snapshot has 258 running, and the console back-infers a running row absent from
 * a successfully-pulled, newer open list as "possibly closed"); parent 1100 queued; 1101 its child, blocked by it;
 * 1102 blocked by it; 1103 blocked by the child 1101 while its own parent is 1100 (two layers up → the ↖ #1100
 * badge); a 1104 ⇄ 1105 cycle; and 959 awaiting review (for the board, #1302: writeTrendFiles leaves it a
 * 12-hour-old leftForHuman event, and this column's board card carries that left-the-PR reason). views[0] is the
 * whole graph (8 nodes), views[1] the subtree under parent 1100 (1100/1101/1103, 3 < 8 — the dropdown's filter
 * visibly changes the picture).
 */
export const demoDepsPanel = (): { state(): DepsState; close(): void } => {
  // 类型标签（#1302）：几行带上已筛过的类型标签（真面板里由 deps-panel 的 typeLabelsOf 筛、capLabels 洗，
  // 这里直接写筛完的样子），看板卡照同号议题原样拷——浏览器验收在快照的 deps 行与 board 卡上都看得到。
  // / Type labels (#1302): a few rows carry already-filtered type labels (the real panel filters them with
  // deps-panel's typeLabelsOf and cleans with capLabels; here they are written post-filter), and board cards copy
  // the same-numbered issue's verbatim — the browser check sees them on both the snapshot's deps rows and cards.
  const issues: DepsIssue[] = [
    { number: 258, title: "队列快照的标题贯通到议题页", state: "running", blockers: [], labels: ["console"] },
    // 959 不进队列快照、没有待办项：deps 是它在看板上唯一的出处（#1302）。state review 让它落「待审」列，
    // 留 PR 的原因取 writeTrendFiles 里那条 12 小时前的 leftForHuman 事件。
    // 959 sits in neither the queue snapshot nor the to-do list: deps is its only board source (#1302). The review
    // state lands it in the review column, and its left-the-PR reason comes from the 12-hour-old leftForHuman
    // event in writeTrendFiles.
    { number: 959, title: "解决上游合并冲突", state: "review", blockers: [], labels: ["bug", "merge"] },
    { number: 1100, title: "可视化二期：总议题", state: "queued", blockers: [] },
    { number: 1101, title: "时间线泳道", state: "blocked", blockers: [1100], parent: 1100, labels: ["enhancement", "console", "viz"] },
    { number: 1102, title: "依赖图分层", state: "blocked", blockers: [1100], labels: ["enhancement"] },
    { number: 1103, title: "趋势页接入", state: "blocked", blockers: [1101], parent: 1100, labels: ["console"] },
    { number: 1104, title: "环演示 A", state: "blocked", blockers: [1105] },
    { number: 1105, title: "环演示 B", state: "blocked", blockers: [1104] },
  ];
  return {
    state: (): DepsState => ({ fetchedAt: new Date().toISOString(), issues, views: [{ parent: null, layout: depsLayout(issues) }, { parent: 1100, layout: depsLayout(issues, 1100) }] }),
    // 面板没有定时器要清，startConsole 的收尾统一调 close，留空即可。 / The panel holds no timer; startConsole's
    // teardown calls close regardless, so an empty body is right.
    close: (): void => {},
  };
};

// —— 通知目标的演示夹具（#1060）：设置页「通知」卡片的只读展示素材。generic 一行的 URL 写进临时 .env（页面上
// 显示「已设置」），feishu 一行连 URL 带签名密钥都不写（显示「未设置」）。值全是假的 example.invalid；凭据
// 口径（docs/design/console.md §7）下页面只显示变量名与是否已设置，URL 与密钥的值不出现。
// —— Demo fixtures for the notify targets (#1060): material for the settings page's read-only Notifications card.
// The generic row's URL goes into the temp .env (shown as set); the feishu row's URL and signing secret both stay
// unwritten (shown as unset). Every value is a fake example.invalid; under the credential rule
// (docs/design/console.md §7) the page shows variable names and set / unset only — no URL or secret values.

/** 演示的两行通知目标：generic 已设置、feishu 连签名密钥一起未设置。 / The demo's two notify rows: the generic one set, the feishu one unset including its signing secret. */
export const DEMO_NOTIFY: ResolvedNotifyTarget[] = [
  { format: "generic", env: "SANDPIPE_NOTIFY_WEBHOOK", minLevel: "info" },
  { format: "feishu", env: "SANDPIPE_FEISHU_URL", secretEnv: "SANDPIPE_FEISHU_SECRET", minLevel: "remind" },
];
/** 演示用的假 webhook URL（只写 generic 那行；example.invalid 不会真发）。 / The demo's fake webhook URL (only the generic row is written; example.invalid never sends). */
export const DEMO_WEBHOOK_URL = "https://hooks.example.invalid/demo-webhook";

// 看板规则卡（#1342）的演示数据：五条固定条目——protected 用两条假路径正则、humanMerge 写
// sandcastle:human-merge、browser、parallel n:3（与演示传的 maxParallel: 3 一致，#1376 起从 2 调成 3：位置条
// 258、1346 两格之外留一个空闲格）、onePr。演示不读真配置，放在模块级导出：演示入口与场景 e2e（#1343 的展开
// 日志用例接 GET /api/rules）共用同一份数据。
// / The board rules card's (#1342) demo data: five fixed entries — protected with two fake path regexes,
// humanMerge as sandcastle:human-merge, browser, parallel n:3 (matching the demo's maxParallel: 3 — raised
// from 2 by #1376 so the bar keeps an idle cell beyond the 258 and 1346 cells) and onePr.
// The demo never reads the real config; the module-level export lets the demo entry and the scenario e2e (the
// #1343 log-expansion case wiring GET /api/rules) share one copy.
export const demoRules: BoardRule[] = [
  { kind: "protected", paths: ["^\\.sandcastle/(PROJECT\\.md|config\\.[a-z]+)$", "^src/trust\\.ts$"] },
  { kind: "humanMerge", label: "sandcastle:human-merge" },
  { kind: "browser" },
  { kind: "parallel", n: 3 },
  { kind: "onePr" }
];

/**
 * 已调度 1120 的快照标题（#1111 浏览器验收）：中间夹 U+202E 和 BEL、带假密钥 DEMO_WEBHOOK_URL（演示经 .env 认得）、
 * 总长超过 200 个码点。服务端净化后读作「快照标题净化演示：接入方式 *** 长长…」，正好 200 个码点。
 * / Scheduled 1120's snapshot title (browser check on #1111): U+202E and BEL in the middle, the fake secret
 * DEMO_WEBHOOK_URL (known to the demo through the .env), over 200 code points long. After server-side cleaning it
 * reads "快照标题净化演示：接入方式 *** 长长…", exactly 200 code points.
 */
export const DIRTY_QUEUE_TITLE = `快照标题净化演示：接入\u202e方式\u0007 ${DEMO_WEBHOOK_URL} ${"长".repeat(240)}`;

/** 把演示的 .env 写进临时 root（只写有值的那一行）。 / Writes the demo's .env into the temp root (only the row carrying a value). */
export const writeDemoEnv = (root: string): void => {
  mkdirSync(join(root, ".sandcastle"), { recursive: true });
  writeFileSync(join(root, ".sandcastle", ".env"), `SANDPIPE_NOTIFY_WEBHOOK=${DEMO_WEBHOOK_URL}\n`);
};

/**
 * 一次写完演示夹具：租约（默认新鲜，stale 为真写过期的）+ 磁盘场景文件 + 趋势夹具（#1033）+ 时间线夹具
 * （#1035，时间落在 8 天前）+ 被中断议题的时间线夹具（#1211，同样落在 8 天前）+ 通知目标的 .env + 运行
 * 环境页的遗留 worktree（#1122：sandcastle-issue-953 没在跑 → 列出；sandcastle-issue-258 在跑 → 不列；
 * sandcastle-prep-base 名字不认 → 不列——三条规则一眼可看）。
 * 临时 root 是唯一的写入目标。时间线必须排在趋势之后：events.jsonl 的追加行要落在 writeTrendFiles 整写之后
 * 才不被冲掉；落在 8 天前则趋势 7 天窗的数字原样不变（test/console-demo.test.ts 的「趋势夹具」断言依赖它），
 * 时间线没有时间窗、形状不受影响。
 * Seeds the demo fixtures in one call: the lease (fresh by default, expired with stale), the on-disk scenario
 * files, the trend fixtures (#1033), the timeline fixtures (#1035, timed 8 days back), the interrupted issue's
 * timeline fixture (#1211, also 8 days back), the notify targets' .env and the infra page's leftover worktrees
 * (#1122: sandcastle-issue-953 isn't running → listed; sandcastle-issue-258 is running → not listed;
 * sandcastle-prep-base's name isn't recognized → not listed — all three rules visible at a glance). The temp
 * root is the only write target. The timeline must come after the trends: the events.jsonl append only survives
 * when it lands after writeTrendFiles' wholesale write; landing 8 days back leaves the trends 7-day window's
 * numbers untouched (the demo test's "trend fixtures" assertions rely on that), and the timeline, windowless,
 * keeps its shape.
 */
/**
 * 等 CI 的交付（#1230 浏览器验收）：等审议题 1001（PR #1042）开工 2 小时、停在 re-review、槽位状态 ci-waiting，
 * 运行环境页画一张灰字「等 CI（不占空位）」卡，阶段显示走泳道名映射（「复审」/ Re-review），不占槽位。owner 照
 * writeScenarioFiles 的口径写当前进程（对不上会被判成遗留）。只进 seedConsoleDemo、不并进 writeScenarioFiles——
 * 后者被 e2e 直接调用、断言在跑只有 258。
 * / The CI-waiting delivery (#1230's browser check): awaiting-review issue 1001 (PR #1042) started 2 hours ago,
 * sits at re-review with slot state ci-waiting, so the infra page draws a gray "waiting for CI (no slot)" card whose
 * phase rides the lane-name mapping ("复审" / Re-review), holding no slot. The owner is this process, matching
 * writeScenarioFiles (a mismatch would judge it leftover). Only seedConsoleDemo calls it, kept out of
 * writeScenarioFiles — e2e calls that one directly and asserts 258 is the only running delivery.
 */
const writeCiWaitingDelivery = (root: string): void => {
  saveDeliveryState(root, {
    repo: root, issue: PR_OPEN_ISSUE, delivery: newDeliveryId(PR_OPEN_ISSUE, new Date(Date.now() - 2 * HOUR_MS)), attempt: 1, attempts: 1,
    phase: "re-review", phaseResult: "running", baseSha: "b".repeat(40), headSha: "c".repeat(40),
    pr: { id: PR_OPEN_PR, state: "open" },
    slotState: "ci-waiting",
    resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
  });
};

/**
 * 四位议题号的在跑交付（#1374 / #1376 浏览器验收）：议题 1346 在实现阶段干活、占一个槽位——位置条的环里写「1346」
 * （不带 #、不被压扁），环下写「实现」。同时在队列快照补一行在跑票给标题（看板卡的标题只从待办 / 队列行 /
 * 依赖图取，三处都没有会写「标题未取到」）。owner 照 writeScenarioFiles 的口径写当前进程（对不上会被判成遗留）。
 * 只进 seedConsoleDemo、不并进 writeScenarioFiles——后者被 e2e 直接调用、断言在跑只有 258。
 * / A running delivery with a four-digit issue number (#1374 / #1376's browser check): issue 1346 works in the
 * implement phase and holds a slot — the slot bar's ring reads "1346" (no #, never squeezed) with "实现" under
 * it. A running ticket joins the queue snapshot for the title (a board card's title comes only from the to-do
 * list, a queue row, or the deps graph — with none it reads "title not fetched"). The owner is this process,
 * matching writeScenarioFiles (a mismatch would judge it leftover). Only seedConsoleDemo calls it, kept out of
 * writeScenarioFiles — e2e calls that one directly and asserts 258 is the only running delivery.
 */
const writeWideIssueDelivery = (root: string): void => {
  saveDeliveryState(root, {
    repo: root, issue: WIDE_ISSUE, delivery: newDeliveryId(WIDE_ISSUE, new Date(Date.now() - 20 * 60_000)), attempt: 1, attempts: 1,
    phase: "implement", phaseResult: "running", baseSha: "b".repeat(40), headSha: "a".repeat(40),
    slotState: "working",
    resource: { providerId: "podman", owner: `${hostname()}:${process.pid}`, heartbeatAt: new Date().toISOString() },
  });
  const q = readQueueSnapshot(root);
  if (q) writeQueueSnapshot(root, { ...q, tickets: [...q.tickets, { issue: WIDE_ISSUE, state: "running", title: WIDE_TITLE }] });
};

export const seedConsoleDemo = (root: string, o?: { stale?: boolean }): void => {
  if (o?.stale === true) writeStaleLease(root);
  else writeFreshLease(root);
  writeScenarioFiles(root);
  writeCiWaitingDelivery(root);
  writeWideIssueDelivery(root);
  writeTrendFiles(root);
  writeTimelineFiles(root, Date.now() - 8 * 24 * HOUR_MS);
  // 被中断议题 1211 的夹具同样排在趋势之后（events.jsonl 追加），时间也落在 8 天前。 / The interrupted
  // issue 1211's fixture also lands after the trends (events.jsonl append), timed 8 days back like the others.
  // 基准取整到整秒：mtime 经 utimesSync 按秒浮点落盘，毫秒尾数会让合计差几微秒、页面截断显示少 1 分。 / The
  // base rounds to a whole second: utimesSync stores mtimes as float seconds, and a millisecond tail would leave
  // the total a few microseconds short, truncated on the page to one minute less.
  writeInterruptedTimelineFiles(root, Math.floor((Date.now() - 8 * 24 * HOUR_MS) / 1000) * 1000);
  // 沙箱出错议题 1103 的 stuck 事件也追加在趋势之后（#1220）：时刻取 16 天前——趋势两个 7 天窗的数字原样不动
  // （demo/e2e 的趋势断言都依赖），而 1103 弹窗「卡在」的阶段取这行的 phase（准备）。 / The sandbox-error issue
  // 1103's stuck event also appends after the trends (#1220), timed 16 days back — the trends' two 7-day windows
  // keep their numbers untouched (the demo/e2e trend assertions rely on it), while 1103's dialog "stuck at" stage
  // takes the row's phase (prep).
  appendFileSync(
    join(root, EVENTS_FILE),
    `${JSON.stringify({ at: new Date(Date.now() - 16 * 24 * HOUR_MS).toISOString(), issue: SANDBOX_ISSUE, phase: "prep", class: "transient", reason: "podman create failed", notify: "stuck" } satisfies FailureEvent)}\n`,
  );
  writeDemoEnv(root);
  // 项目经验规则夹具（#1331）：两条待批准的候选 + lessons.md 一条已采纳规则（带标记 → 快照带 id，看板画删除
  // 钮的那行）。候选 id 用 lessonId 现算，同一把 key 每次演示都得到同一个 id。 / The project-lessons fixtures
  // (#1331): two pending candidates plus one adopted rule in lessons.md (marker included → an id in the
  // snapshot, the row the board draws a delete button for). Candidate ids come from lessonId — the same key
  // yields the same id on every demo start.
  writeLessonsFile(root, {
    version: 1,
    observations: [],
    candidates: [
      { id: lessonId("demo:lessons-tests"), key: "demo:lessons-tests", text: "提交前先跑通测试（pnpm test）", issues: ["1001"], count: 2, status: "pending" },
      { id: lessonId("demo:lessons-docs"), key: "demo:lessons-docs", text: "改文档要同步中英两份", issues: ["1202"], count: 1, status: "pending" },
    ],
  });
  writeFileSync(join(root, ".sandcastle", LESSONS_MD_FILE), `- 合并前先跑 pnpm typecheck <!-- lesson:${lessonId("demo:lessons-merged")} -->\n`);
  // 遗留 worktree 的三条例子（#1122）。 / The three leftover-worktree examples (#1122).
  mkdirSync(join(root, ".sandcastle", "worktrees", "sandcastle-issue-953"), { recursive: true });
  mkdirSync(join(root, ".sandcastle", "worktrees", "sandcastle-issue-258"), { recursive: true });
  mkdirSync(join(root, ".sandcastle", "worktrees", "sandcastle-prep-base"), { recursive: true });
};

/**
 * 工厂页待审 / 卡住票的演示数据（#1380）：项目 A 的工厂快照里待审 2 张（DEMO_REVIEW_CARDS，#1387 起快照带清单）、
 * 卡住 6 张（议题号升序）。数据层只给页面前 5 张卡住票，第 6 张看不到，正好演示「前 5 张」；第 4 张没有 reason
 * （页面画「原因未知」）；第 3 张的标题带假秘密 DEMO_WEBHOOK_URL（A 自己的 .env 里有它，服务端遮成 ***）；第 5 张
 * 是长标题配长原因（390 / 768 / 1440 三种宽度的换行验收用）。模块级导出：演示入口与场景 e2e（#1380 的
 * /api/factory 用例）共用同一份数据。
 * / The in-review / stuck-ticket demo data for the factory page (#1380): project A's factory snapshot holds 2 in
 * review (DEMO_REVIEW_CARDS — the snapshot has carried the list since #1387) and 6 stuck (issue numbers ascending).
 * The data layer hands the page only the first 5 stuck tickets, the sixth never shows, which is exactly the "first
 * 5" demo; the fourth carries no reason (the page draws "reason unknown"); the third's title carries the fake secret
 * DEMO_WEBHOOK_URL (A's own .env holds it, the server masks it to ***); the fifth is a long title with a long reason
 * (for the wrapping check at 390 / 768 / 1440). A module-level export: the demo entry and the scenario e2e (#1380's
 * /api/factory case) share one copy.
 */
export const DEMO_REVIEW_CARDS: readonly BoardForgeReviewCard[] = [
  { issue: 1316, title: "导出页的 CSV 用表格软件打开是乱码" },
  { issue: 1317, title: "通知重试的次数没按配置走，失败后只发了一次" },
];
export const DEMO_FORGE_REVIEW = DEMO_REVIEW_CARDS.length;
export const DEMO_STUCK_CARDS: readonly BoardForgeCard[] = [
  { issue: 1310, title: "看板卡片标签去重后进度环错位", reason: "等 #1308 合并", phase: "review" },
  { issue: 1311, title: "趋势页七天切换后坐标轴不刷新", reason: "评审意见 3 等人拍板", phase: "verify" },
  { issue: 1312, title: `沙箱健康检查探针超时，通知发到 ${DEMO_WEBHOOK_URL} 失败`, reason: "门槛连挂 3 次：单测超时", phase: "gate" },
  { issue: 1313, title: "依赖图拖拽节点后连线不跟随" },
  {
    issue: 1314,
    title: "工厂页画待审 / 卡住数与卡住票列表：卡住票的长标题在 390 / 768 / 1440 三种宽度下都要折行，原因里的长句子也一样，页面不出横向滚动条",
    reason: "复现步骤不全：只说了窄屏下看不全，没写设备宽度与浏览器，等人补 390 宽的截图和系统字体大小",
  },
  { issue: 1315, title: "设置页保存后提示不消失", reason: "等 #1379 合并" },
];
/** 项目 B 的工厂快照写在多久之前（#1380）：45 分钟，早于它 20 分钟的新鲜窗。 / How far back project B's factory snapshot is dated (#1380): 45 minutes, past its 20-minute freshness window. */
export const DEMO_FORGE_STALE_MS = 45 * 60_000;
/** 项目 B 那份过期运行记录里写的端口（#1382）：一个固定的演示端口号，只是记录里的数字，没有任何进程监听它。 / The port named in project B's stale run record (#1382): a fixed demo port number, only a digit in the record with no process listening on it. */
export const DEMO_STALE_CONSOLE_PORT = 4567;

/**
 * 在演示 root 里种工厂页的多项目夹具（#1322）：演示 root 自己当项目 A（在跑交付与趋势夹具的合并记录 +
 * seedConsoleDemo 的新鲜租约 → 在跑 / 在线），B、C 建在 base 里随临时 root 一起清理——B 只有合并与回滚记录
 * （无租约 → 离线），C 的 run.lock 写垃圾 → broken（状态文件损坏卡）；登记文件写进
 * base/.sandcastle/factory-projects.json，调用方把它显式传给 startConsole 的 projectsFile，绝不读宿主机
 * 真实的 ~/.config/sandpipe/projects.json。返回登记文件路径。工厂快照（#1380）：A 的此刻写（新鲜）、B 的写
 * 在 45 分钟前（过期），都要在 seedConsoleDemo 之后调——A 的 .env 由它落盘，快照里标题的假秘密才认得。
 * 控制台运行记录（#1382）：A 的记录由控制台自己监听成功后写（root 就是 base，不用在这里写）→ 卡带
 * consoleUrl、出「打开控制台」链接；B 写一份 pid 已退出的过期记录 → 不带 consoleUrl、只画启动命令。
 * 登记表（#1409）只写 B、C：A 不登记，数据层把它当「当前项目 · 未登记」卡（unregistered: true）排在最前、
 * 照常计入合计 → 工厂页的 A 卡带标记与登记命令。
 * / Seeds the factory page's multi-project fixtures (#1322) inside the demo root: the demo root itself is project
 * A (running deliveries plus the trend fixtures' merge records and seedConsoleDemo's fresh lease → running /
 * online), while B and C are created inside base and cleaned up with the temp root — B carries only merge and
 * revert records (no lease → offline), C's run.lock holds garbage → broken (the broken-state-files card); the
 * registry lands at base/.sandcastle/factory-projects.json and the caller passes it to startConsole's
 * projectsFile explicitly, never the host's real ~/.config/sandpipe/projects.json. Returns the registry's path.
 * The factory snapshots (#1380): A's is dated this moment (fresh) and B's 45 minutes back (stale); call this after
 * seedConsoleDemo — it lays down A's .env, the only way the fake secret in a snapshot title is recognized.
 * Console run records (#1382): A's is written by the console itself once listening (root is base, nothing to write
 * here) → its card carries consoleUrl and draws the "open console" link; B gets a stale record with an exited pid
 * → no consoleUrl, only the launch command.
 * The registry (#1409) lists only B and C: A stays unregistered, so the data layer adds it as the "current project ·
 * not registered" card (unregistered: true) first in line and counted in the totals → the factory page's A card
 * carries the marker and the registration command.
 */
export const seedFactoryDemo = (base: string): string => {
  const agoIso = (h: number): string => new Date(Date.now() - h * HOUR_MS).toISOString();
  // A 就是演示根目录：seedConsoleDemo 不写 sandpipe 配置，这里补一份让它算项目（在跑、租约、合并 / 回滚
  // 都由 seedConsoleDemo 落盘）。 / A is the demo root itself: seedConsoleDemo writes no sandpipe config, so
  // one is added here to make it count as a project (the running deliveries, the lease and the merges /
  // reverts all land via seedConsoleDemo).
  mkdirSync(join(base, ".sandcastle"), { recursive: true });
  writeFileSync(join(base, ".sandcastle", CONFIG_FILE), "// 工厂演示项目 A\n");
  // A 的工厂快照（#1380）：此刻写、间隔写 1 小时 → 新鲜窗 2 小时（isBoardForgeFresh 取 max(10 分钟, 2×间隔)；按
  // 默认的 10 分钟只有 20 分钟，演示控制台常一开半天，A 卡很快也过期成 —，新鲜的样例就看不到了）。at 必须相对
  // Date.now()：演示项目 A 走真实时钟，写死一个时刻页面就读成过期。
  // / A's factory snapshot (#1380): dated this moment with a one-hour interval → a two-hour freshness window
  // (isBoardForgeFresh takes max(10 min, 2 × interval); the default 10 minutes gives only 20, and a demo console
  // often stays open half a day — A's card would soon go stale to — too and the fresh example would vanish). `at`
  // must be relative to Date.now(): demo project A runs on the real clock, and a hard-coded instant would read
  // stale.
  writeBoardForge(base, { at: new Date(Date.now()).toISOString(), pollIntervalMs: HOUR_MS, review: DEMO_FORGE_REVIEW, stuck: DEMO_STUCK_CARDS.length, stuckCards: [...DEMO_STUCK_CARDS], reviewCards: [...DEMO_REVIEW_CARDS] });
  // B（demo-b）：两条合并（3h、72h 前，30 天窗内都在）与一条回滚（回滚掉 3h 前那条）——今日合并 1、
  // 30 天 2/1、回滚率 0.5；没有租约与在跑交付 → 未在跑。 / B (demo-b): two merges (3h and 72h back, both inside
  // the 30-day window) and one revert (of the 3h one) — merged today 1, 30-day 2/1, revert rate 0.5; no lease
  // and no running deliveries → not running.
  const b = join(base, "factory-demo-b");
  mkdirSync(join(b, ".sandcastle", "logs"), { recursive: true });
  writeFileSync(join(b, ".sandcastle", CONFIG_FILE), "// 工厂演示项目 B\n");
  writeFileSync(join(b, MERGES_FILE), `${JSON.stringify({ issue: "800", pr: "1080", at: agoIso(3) })}\n${JSON.stringify({ issue: "801", pr: "1081", at: agoIso(72) })}\n`);
  writeJsonAtomic(join(b, REVERTS_FILE), [{ pr: "1080", at: agoIso(2), sha: "b".repeat(40) }]);
  // B 的工厂快照（#1380）：45 分钟前写的、间隔 10 分钟 → 过期（新鲜窗 20 分钟）。文件里的数和两张票照写——过期的
  // 是文件不是内容，数据层读得到、只是不采信：卡上两个数与列表收回 null、留下数据时间，页面画 — 加「数据时间」。
  // / B's factory snapshot (#1380): dated 45 minutes back with a 10-minute interval → stale (a 20-minute window).
  // The numbers and two tickets are still written — it is the file that is stale, not its contents: the data layer
  // reads it and declines to trust it, handing both numbers and the list back as null and keeping the data
  // instant, so the page draws — plus "data as of".
  writeBoardForge(b, { at: new Date(Date.now() - DEMO_FORGE_STALE_MS).toISOString(), pollIntervalMs: 10 * 60_000, review: 1, stuck: 2, stuckCards: [{ issue: 820, title: "demo-b 的旧卡住票：这份快照已经过期", reason: "等上游发新版本" }, { issue: 821, title: "demo-b 的第二张旧卡住票" }], reviewCards: [{ issue: 830, title: "demo-b 的旧待审票：这份快照已经过期" }] });
  // B 的控制台运行记录（#1382）：「记录过期」的样例——文件在、写着端口 4567，但 pid 是一个已经退出的进程
  // （deadPid：起一个立刻退出的子进程，等它退出后拿 pid，不写死猜一个没被占用的号）。数据层探测到 pid 不在就不给
  // consoleUrl，工厂页的 B 卡只画启动命令、不出「打开控制台」链接；文件留着是为了让样例是「过期」而不是「没写」。
  // startedAt 写此刻：时间不参与判定（readConsoleUrl 只看 pid），不用倒拨。
  // / B's console run record (#1382): the "stale record" sample — the file is there naming port 4567, but its pid
  // is a process that has already exited (deadPid: a child spawned to exit at once, its pid taken after the exit
  // — never a hardcoded number merely guessed to be unused). The data layer probes the pid, finds it gone and
  // hands over no consoleUrl, so the factory page's B card draws only the launch command, no "open console" link;
  // the file stays so the sample reads as "stale" rather than "never written". startedAt is this moment: the time
  // plays no part in the check (readConsoleUrl only looks at the pid), so it needs no winding back.
  writeConsoleRecord(b, { pid: deadPid(), port: DEMO_STALE_CONSOLE_PORT, startedAt: new Date().toISOString() });
  // C（demo-c）：run.lock 写垃圾 → broken 卡（其他项目不受影响）。 / C (demo-c): garbage in run.lock → a broken
  // card (no other project affected).
  const c = join(base, "factory-demo-c");
  // run.lock 在 .sandcastle/logs/ 下，目录也要有（只建 .sandcastle 会 ENOENT）。 / run.lock sits under
  // .sandcastle/logs/, so that directory has to exist too (only mkdir .sandcastle would ENOENT).
  mkdirSync(join(c, ".sandcastle", "logs"), { recursive: true });
  writeFileSync(join(c, ".sandcastle", CONFIG_FILE), "// 工厂演示项目 C\n");
  writeFileSync(runLockPath(c), "不是 JSON 的垃圾 / garbage, not JSON");
  // 登记表只写 B、C（带名字）：A 不登记（#1409）——演示 root 就是控制台开在的目录，数据层把它当「当前项目 ·
  // 未登记」卡（unregistered: true、路径取真实路径）排在 B、C 前面并照常计入合计，工厂页的 A 卡因此带着标记与
  // 登记命令。A 的名字照旧是目录名，不用登记表给。 / The registry lists only B and C (named): A stays
  // unregistered (#1409) — the demo root is the directory the console was started in, so the data layer adds it as
  // the "current project · not registered" card (unregistered: true, real path) ahead of B and C and counts it in
  // the totals; the factory page's A card therefore carries the marker and the registration command. A's name is
  // still its directory name, with no need for the registry to supply it.
  const registry = join(base, ".sandcastle", "factory-projects.json");
  writeFileSync(registry, `${JSON.stringify([{ path: b, name: "demo-b" }, { path: c, name: "demo-c" }])}\n`);
  return registry;
};

/**
 * 演示的一套进程内依赖：echo 开的假 forge + 待办面板（构造后先手动 refresh 一次）+ 人工决定依赖（照 ui() 的
 * 组装：viewer 是宿主登录名、agentLogin 是 agent 登录名、refresh 接面板）。调用方负责 seedConsoleDemo 和
 * startConsole，负责 close 面板与服务。 / One set of in-process demo deps: the echoing fake forge, the to-do panel
 * (refreshed once by hand after construction) and the decide deps assembled like ui()'s (viewer is the host login,
 * agentLogin the agent login, refresh wired to the panel). The caller seeds with seedConsoleDemo, starts with
 * startConsole and closes the panel and the server. `triage` (#1428) adds the needs-triage ticket to the fake
 * forge for --triage; left out, the fixture is unchanged.
 */
export const demoDeps = (root: string, o: { triage?: boolean } = {}): { forge: Forge; todo: { state(): TodoState; refresh(): void; close(): void }; manage: ManageDeps } => {
  // sandbox 开关（#1220）：出错停下的卡住议题 1103 只进演示档。卡住标记照 ui() 的组装从磁盘读（latestStuck +
  // 最近事件阶段），演示文件由 seedConsoleDemo 落盘。 / The sandbox switch (#1220): the error-stopped stuck issue
  // 1103 joins the demo deps only. The stuck mark is read from disk like ui()'s assembly (latestStuck + the last
  // event's phase); the demo files are seeded by seedConsoleDemo.
  const { forge } = makeForge({ comments: commentsFor(), echo: true, sandbox: true, triage: o.triage === true });
  const redact = consoleRedactor(root);
  const todo = todoPanel({
    gather: gatherFor(forge),
    redact,
    stuck: stuckLookupFor(root, { forge, viewerLogin: () => forge.viewerLogin(), agentLogin: AGENT_LOGIN, redact }),
    // 评审摘要（#1304）：pr-open 行的 reviewed 标记解析照 ui() 的组装。 / The review summary (#1304): the pr-open
    // row's reviewed marker parsing, wired like ui()'s assembly.
    review: reviewLookupFor(root, { forge, viewerLogin: () => forge.viewerLogin(), agentLogin: AGENT_LOGIN, redact }),
  });
  todo.refresh();
  // manage 带 todo 只读 getter（#1059 评审意见 7）：放行预览读路由与写路由从待办缓存把 PR 映射回议题——没接
  // todo 的演示起不了放行弹窗。 / manage carries the todo read getter (review note 7 on #1059): the allow
  // preview read route and the write route map the PR back to its issue through the to-do cache — a demo without
  // it could never open the allow dialog.
  const manage: ManageDeps = { forge, labels: { stuck: DEFAULT_LABELS.stuck, readyForHuman: DEFAULT_LABELS.readyForHuman, picked: DEFAULT_LABELS.picked, allowProtected: DEFAULT_LABELS.allowProtected, readyForAgent: DEFAULT_LABELS.readyForAgent }, viewer: HOST_LOGIN, agentLogin: AGENT_LOGIN, refresh: () => todo.refresh(), todo: () => todo.state() };
  return { forge, todo, manage };
};

/** --gh-fail 档待办拉取失败的 gh 报错（照 todo-panel 的真实形状：gh 命令输出原文）。 / The --gh-fail mode's to-do pull gh error (shaped like todo-panel's real one: raw gh output). */
export const DEMO_TODO_ERROR = "gh: HTTP 502: Bad Gateway (https://api.github.com/graphql)";
/** --gh-fail 档依赖面板拉取失败的 gh 报错。 / The --gh-fail mode's deps panel pull gh error. */
export const DEMO_DEPS_ERROR = "gh: GraphQL: Could not resolve to a Repository with the name 'example/demo'. (repository)";

/**
 * --gh-fail 档（#1230 评审浏览器验收）：包住待办与依赖面板，读快照时各挂一条 gh 报错（上一轮的条目照留，
 * 和真面板拉取失败时一样），并把头一条卡住行的 waitedMs 去掉——待办「拉取失败 <时刻>」、收件箱错误行、依赖
 * 面板错误行与「已等 —」在浏览器里都看得到。只包读口、不改原面板，refresh / close 照转。
 * The --gh-fail mode (#1230's review browser check): wraps the to-do and deps panels so each snapshot read
 * carries a gh error (the previous round's items kept, as the real panels do on a failed pull) and the first
 * stuck row loses its waitedMs — the to-do "fetch failed <time>", the inbox error line, the deps panel error
 * line and "waited —" all become visible in the browser. Only the read side is wrapped, the original panels
 * untouched, refresh / close passed through.
 */
export const failDemoPulls = <T extends { state(): TodoState; refresh(): void; close(): void }, D extends { state(): DepsState; close(): void }>(p: { todo: T; deps: D }): { todo: T; deps: D } => {
  const todo = {
    ...p.todo,
    state: (): TodoState => {
      const s = p.todo.state();
      let dropped = false;
      const items = s.items.map((it) => {
        if (dropped || it.kind !== "stuck") return it;
        dropped = true;
        const { waitedMs: _drop, ...rest } = it;
        return rest as typeof it;
      });
      return { ...s, items, error: DEMO_TODO_ERROR };
    },
    refresh: (): void => p.todo.refresh(),
    close: (): void => p.todo.close(),
  };
  const deps = { ...p.deps, state: (): DepsState => ({ ...p.deps.state(), error: DEMO_DEPS_ERROR }), close: (): void => p.deps.close() };
  return { todo, deps };
};

/**
 * 演示 CI 块的档（#1125 浏览器验收）：--ci github（缺省）/ gitlab / off 是正常数据；其余是 fail-closed 档——
 * github-badjson（PR 列表不是 JSON）、github-badshape（PR 列表元素 number 是字符串）、github-flaky（前两次 PR
 * 列表查询 HTTP 503 回整块 unknown、不进缓存，第三次起恢复成 github 档的数据并缓存）、github-exit8（不用注入桩，
 * 走真 execRun，PATH 临时指向一个假 gh 可执行文件：退出码 8 带 JSON、退出码 1 带 JSON、退出码 0 非 JSON、退出码
 * 0 不是数组各一条 PR）、gitlab-bad（Runner 返回不是 JSON、排队 job 返回不是数组）。翻页档（#1252 浏览器验收）：
 * gitlab-many（120 台分两页 100 + 20，前 100 台离线、只有第二页的 #1120 在线；tag_list=sandpipe 查询也是两页
 * 100 + 1，第二页那条是 #1120——页面上读全 120 台、在线那台带 sandpipe 标签），gitlab-page2-fail（第一页满 100、
 * 第二页 HTTP 502，Runner 半块 unknown、不回半份），gitlab-overpage（每页都满 100，翻到 50 页上限仍没读完，
 * Runner 半块 unknown）；三档的排队 job 照 gitlab 档。
 * The demo CI block's modes (browser check on #1125): --ci github (default) / gitlab / off carry normal data; the
 * rest are fail-closed modes — github-badjson (the PR list isn't JSON), github-badshape (a PR-list element's number
 * is a string), github-flaky (the first two PR-list queries fail with HTTP 503, so the whole block is unknown and
 * uncached; from the third on it recovers to the github mode's data and caches), github-exit8 (no injected stub:
 * the real execRun with PATH pointed for the call at a fake gh executable — one PR each for exit 8 with JSON, exit
 * 1 with JSON, exit 0 non-JSON and exit 0 not an array) and gitlab-bad (the runners output isn't JSON, the
 * pending-jobs output isn't an array). Paging modes (browser check on #1252): gitlab-many (120 runners over two
 * pages of 100 + 20, the first 100 offline and only #1120 on page 2 online; the tag_list=sandpipe query is two
 * pages too, 100 + 1, the page-2 row being #1120 — the page reads all 120 and the online one carries the sandpipe
 * tag), gitlab-page2-fail (page 1 a full 100, page 2 HTTP 502: the runners half is unknown, no partial list) and
 * gitlab-overpage (every page a full 100, still unread at the 50-page cap: the runners half is unknown); all three
 * keep the gitlab mode's pending jobs.
 */
export type DemoCiKind =
  | "github"
  | "gitlab"
  | "off"
  | "github-badjson"
  | "github-badshape"
  | "github-flaky"
  | "github-exit8"
  | "gitlab-bad"
  | "gitlab-many"
  | "gitlab-page2-fail"
  | "gitlab-overpage";
export const DEMO_CI_KINDS: readonly DemoCiKind[] = [
  "github",
  "gitlab",
  "off",
  "github-badjson",
  "github-badshape",
  "github-flaky",
  "github-exit8",
  "gitlab-bad",
  "gitlab-many",
  "gitlab-page2-fail",
  "gitlab-overpage",
];

/**
 * 翻页档的一页 Runner：从 first 起 count 台连续 id 的项目级 Runner，online 里的 id 在线、其余离线。
 * One page of runners for the paging modes: count project runners with consecutive ids from first; ids in online are online, the rest offline.
 */
const demoRunnerPage = (first: number, count: number, online: readonly number[] = []): unknown[] =>
  Array.from({ length: count }, (_, i) => ({
    id: first + i,
    description: `demo runner ${first + i}`,
    runner_type: "project_type",
    status: online.includes(first + i) ? "online" : "offline",
    paused: false,
  }));

/** 从 glab api 的查询里读 page=N（没有记 1）。 / Reads page=N from a glab api query (1 when absent). */
const demoPageOf = (query: string): number => Number(/[?&]page=(\d+)/.exec(query)?.[1] ?? "1");

/** fake-ci 日志行：命令加前两个参数，pr checks 再带 PR 号。 / The fake-ci log line: the command plus its first two arguments, and the PR number for pr checks. */
const logFakeCi = (cmd: string, args: string[]): void => {
  console.log(`fake-ci ${cmd} ${args.slice(0, 2).join(" ")}${args[0] === "pr" && args[1] === "checks" ? ` ${args[2] ?? ""}` : ""}`);
};

/**
 * github-exit8 档的假 gh（sh 脚本）：pr list 回 2001–2004 四条 PR；pr checks 2001 打 JSON（一项在跑、一项通过）
 * 后以 8 退出，2002 打全通过的 JSON 后以 1 退出（stderr 写原因），2003 以 0 退出但打的不是 JSON，2004 以 0 退出
 * 但打的是对象不是数组。
 * The fake gh for github-exit8 (an sh script): pr list answers PRs 2001–2004; pr checks 2001 prints JSON (one
 * running, one passing) and exits 8, 2002 prints all-passing JSON and exits 1 (reason on stderr), 2003 exits 0 with
 * non-JSON output, 2004 exits 0 with an object rather than an array.
 */
const FAKE_GH_SCRIPT = `#!/bin/sh
if [ "$1 $2" = "pr list" ]; then
  echo '[{"number":2001,"headRefName":"sandcastle/issue-2001","isCrossRepository":false},{"number":2002,"headRefName":"sandcastle/issue-2002","isCrossRepository":false},{"number":2003,"headRefName":"sandcastle/issue-2003","isCrossRepository":false},{"number":2004,"headRefName":"sandcastle/issue-2004","isCrossRepository":false}]'
  exit 0
fi
if [ "$1 $2" = "pr checks" ]; then
  case "$3" in
    2001) echo '[{"bucket":"pending","name":"gate","startedAt":"2026-12-26T05:55:49Z","state":"IN_PROGRESS"},{"bucket":"pass","name":"lint","startedAt":"2026-12-26T05:50:00Z","state":"SUCCESS"}]'; exit 8 ;;
    2002) echo '[{"bucket":"pass","name":"gate","startedAt":"2026-12-26T05:55:49Z","state":"SUCCESS"}]'; echo 'fake gh: exit 1 even though stdout has JSON' >&2; exit 1 ;;
    2003) echo 'checks are loading, try again later'; exit 0 ;;
    2004) echo '{"checks":[]}'; exit 0 ;;
  esac
fi
echo "fake gh: unexpected $*" >&2
exit 1
`;

/** github-exit8 档的 run：把假 gh 写进临时目录，每次调用期间把它放到 PATH 最前再调真 execRun（同步调用，调完立刻还原）。 / The run for github-exit8: writes the fake gh into a temp dir and, for each call, puts it at the front of PATH and calls the real execRun (synchronous, restored right after). */
const fakeGhExecRun = (root: string): CiRun => {
  const bin = mkdtempSync(join(tmpdir(), "sandpipe-demo-fake-gh-"));
  writeFileSync(join(bin, "gh"), FAKE_GH_SCRIPT);
  chmodSync(join(bin, "gh"), 0o755);
  const real = execRun(root);
  return (cmd, args) => {
    logFakeCi(cmd, args);
    const before = process.env.PATH;
    process.env.PATH = `${bin}:${before ?? ""}`;
    try {
      return real(cmd, args);
    } finally {
      process.env.PATH = before;
    }
  };
};

/**
 * 演示的 CI 依赖（#1125 浏览器验收）：假 gh / glab，不碰网络，每次调用打一行 fake-ci 到 stdout（缓存命中不打、
 * refresh=1 重打，日志里看得出 60 秒缓存）。输出照宿主机实测的 JSON 形状拼。github 档：PR #1042 四种状态各一项、
 * 最早排队的等了 12 分钟（warn）；#1043 排队检查的 startedAt 是零值（等待未知）；#1044 没有检查；#1045 查询失败
 * （只这条 unknown）；#1048 只有运行中的检查（已等写「等待时长未知」不写 —，#1158）；另有一条非 sandcastle/ 分支、
 * 一条跨仓库 PR，都会
 * 被筛掉。gitlab 档：项目 / 群组 / 共享三台 Runner（只有项目那台带 sandpipe 标签，群组那台暂停、共享那台离线）、
 * 3 个排队 job；Runner 带 description / token 字段，响应里不应出现。off 档：checks: "none"。失败档见 DemoCiKind。
 * The demo's CI deps (browser check on #1125): fake gh / glab, no network, each call printing one
 * fake-ci line to stdout (a cache hit prints none, refresh=1 prints again, so the log shows the 60-second cache).
 * Output mimics the JSON shapes measured on the host. github: PR #1042 has one check in each of the four states
 * with the oldest queued one 12 minutes old (warn); #1043's queued check has a zero startedAt (wait unknown); #1044
 * has no checks; #1045's query fails (only that row is unknown); #1048 carries running-only checks (the wait cell
 * reads "wait unknown", never "—", #1158); one
 * non-sandcastle/ branch and one cross-repository PR are filtered out. gitlab: project / group / instance runners
 * (only the project one tagged sandpipe, the group one paused, the instance one offline) and 3 pending jobs; the
 * runners carry description / token fields that must not reach the response. off: checks: "none". The fail-closed
 * modes are described at DemoCiKind.
 */
export const demoCi = (kind: DemoCiKind, now: () => number = Date.now, root: string = tmpdir()): CiConfig => {
  if (kind === "off") return { forge: "github", checks: "none" };
  if (kind === "github-exit8") return { forge: "github", checks: "required", run: fakeGhExecRun(root), now };
  const iso = (secAgo: number): string => new Date(now() - secAgo * 1000).toISOString().replace(/\.\d+Z$/, "Z");
  const ok = (out: unknown): ReturnType<CiRun> => ({ ok: true, out: JSON.stringify(out) });
  let prListCalls = 0;
  const run: CiRun = (cmd, args) => {
    logFakeCi(cmd, args);
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list") {
      prListCalls++;
      if (kind === "github-badjson") return { ok: true, out: "<html><body>502 Bad Gateway</body></html>" };
      if (kind === "github-badshape") return ok([{ number: "1042", headRefName: `sandcastle/issue-${PR_OPEN_ISSUE}`, isCrossRepository: false }]);
      if (kind === "github-flaky" && prListCalls <= 2) return { ok: false, out: "HTTP 503: Service Unavailable (https://api.github.com/graphql)" };
      return ok([
        // 1042 带上 +/− 行数（#1305）：看板待审卡 PR 号旁的「+120 −45」取自这里。 / 1042 carries the +/- counts
        // (#1305): the review card's "+120 −45" beside the PR number comes from here.
        { number: 1042, headRefName: `sandcastle/issue-${PR_OPEN_ISSUE}`, isCrossRepository: false, additions: 120, deletions: 45 },
        { number: 1043, headRefName: "sandcastle/issue-1060", isCrossRepository: false },
        { number: 1044, headRefName: `sandcastle/issue-${ISSUE}`, isCrossRepository: false },
        { number: 1045, headRefName: "sandcastle/issue-1120", isCrossRepository: false },
        { number: 1048, headRefName: "sandcastle/issue-1062", isCrossRepository: false },
        { number: 1046, headRefName: "feature/manual-work", isCrossRepository: false },
        { number: 1047, headRefName: "sandcastle/issue-1", isCrossRepository: true },
      ]);
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "checks") {
      switch (args[2]) {
        case "1042":
          return ok([
            { bucket: "pending", name: "gate", startedAt: iso(720), state: "QUEUED" },
            { bucket: "pending", name: "lint", startedAt: iso(90), state: "IN_PROGRESS" },
            { bucket: "fail", name: "unit", startedAt: iso(300), state: "FAILURE" },
            { bucket: "pass", name: "typecheck", startedAt: iso(400), state: "SUCCESS" },
          ]);
        case "1043":
          return ok([
            { bucket: "pending", name: "gate", startedAt: "0001-01-01T00:00:00Z", state: "QUEUED" },
            { bucket: "pass", name: "lint", startedAt: iso(200), state: "SUCCESS" },
          ]);
        case "1044":
          return { ok: false, out: `no checks reported on the 'sandcastle/issue-${ISSUE}' branch` };
        case "1048":
          // 只有运行中的检查（queued 0、running 为正，#1158）：已等格写「等待时长未知」，不写 —。
          // / Running-only checks (queued 0, running positive, #1158): the wait cell reads "wait unknown",
          // never "—".
          return ok([{ bucket: "pending", name: "gate", startedAt: iso(90), state: "IN_PROGRESS" }]);
        default:
          return { ok: false, out: "HTTP 502: Bad Gateway (https://api.github.com/graphql)" };
      }
    }
    // #1252 起查询带 per_page=100&page=1：按前缀匹配（3 台是短页，翻页一次即停）
    // Since #1252 the query carries per_page=100&page=1: matched by prefix (3 runners make a short page, so paging stops after one).
    if (cmd === "glab" && args[1]?.startsWith("projects/:id/runners?per_page=")) {
      const page = demoPageOf(args[1]);
      if (kind === "gitlab-many") return ok(page === 1 ? demoRunnerPage(1001, 100) : page === 2 ? demoRunnerPage(1101, 20, [1120]) : []);
      if (kind === "gitlab-page2-fail")
        return page === 1 ? ok(demoRunnerPage(1001, 100)) : { ok: false, out: "HTTP 502: Bad Gateway (https://gitlab.example.com/api/v4/projects/1/runners)" };
      // 每页都满 100：翻到 50 页上限还没读完。 / Every page a full 100: still unread at the 50-page cap.
      if (kind === "gitlab-overpage") return ok(demoRunnerPage(1001 + (page - 1) * 100, 100));
      if (kind === "gitlab-bad") return { ok: true, out: "<!DOCTYPE html><title>GitLab is not responding</title>" };
      return ok([
        { id: 11, description: "demo project runner", token: "glrt-demo-not-a-secret", runner_type: "project_type", status: "online", paused: false },
        { id: 12, description: "demo group runner", runner_type: "group_type", status: "online", paused: true },
        { id: 13, description: "demo shared runner", runner_type: "instance_type", status: "offline", paused: false },
      ]);
    }
    if (cmd === "glab" && args[1]?.startsWith("projects/:id/runners?tag_list=")) {
      // gitlab-many 的 tag 查询也翻两页：100 + 1，第二页那条是在线的 #1120。 / gitlab-many's tag query pages too: 100 + 1, the page-2 row being the online #1120.
      if (kind === "gitlab-many") return ok(demoPageOf(args[1]) === 1 ? demoRunnerPage(1001, 100) : [{ id: 1120, description: "demo runner 1120" }]);
      return ok([{ id: 11, description: "demo project runner" }]);
    }
    if (cmd === "glab" && args[1]?.startsWith("projects/:id/jobs?")) {
      if (kind === "gitlab-bad") return ok({ message: "403 Forbidden" });
      return ok([{ id: 901 }, { id: 902 }, { id: 903 }]);
    }
    return { ok: false, out: `fake-ci: unexpected ${cmd} ${args.join(" ")}` };
  };
  return { forge: kind.startsWith("gitlab") ? "gitlab" : "github", checks: "required", run, now };
};

// —— 命令行入口：node --import tsx test/console-demo.ts [--port <p>] [--url-file <f>] [--stale] [--ci <档 / mode>] [--gh-fail] [--merged-drain [<毫秒 / ms>]] [--warnings] [--queue-ended] [--triage] ——
// —— CLI entry: node --import tsx test/console-demo.ts [--port <p>] [--url-file <f>] [--stale] [--ci <档 / mode>] [--gh-fail] [--merged-drain [<毫秒 / ms>]] [--warnings] [--queue-ended] [--triage] ——

/** 端口默认 5190（PROJECT.md 的浏览器验收步骤写死它）；--url-file 默认 /tmp/console-url。 / The port defaults to 5190 (the PROJECT.md browser steps pin it); --url-file defaults to /tmp/console-url. */
const DEFAULT_PORT = 5190;
const DEFAULT_URL_FILE = "/tmp/console-url";

/** --warnings 用的假启动警告（#1419 浏览器验收）：照 doctor「浏览器 e2e」那句提示的前半句写死（不带手册链接），中英各一份。
 * / The fake startup warning behind --warnings (#1419's browser check): a fixed copy of the first half of doctor's
 * "Browser e2e" hint (no manual link), one per language. */
export const DEMO_WARNING = {
  zh: "项目有页面，但门槛没跑浏览器 e2e：改坏页面时拦不住。把 e2e 命令接进 gate.script（装 @playwright/test，用 Playwright 的 webServer 在门槛里起 dev server），依赖的服务写进 gate.services（沙箱访问用 isolation.env 配合 toContainerHost）。",
  en: "The project has pages but the gate runs no browser e2e: broken pages slip through. Add the e2e command to gate.script (install @playwright/test and start the dev server inside the gate with Playwright's webServer), put the services it depends on into gate.services (the sandbox reaches them through isolation.env with toContainerHost).",
};

/** --warnings 交给 startConsole 的启动警告：只有 DEMO_WARNING 这一句。 / The startup warnings --warnings hands to startConsole: just the one DEMO_WARNING line. */
export const demoWarnings = (): string[] => [t(DEMO_WARNING.zh, DEMO_WARNING.en)];

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) {
  const args = process.argv.slice(2);
  const flagValue = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const port = Number(flagValue("--port") ?? String(DEFAULT_PORT));
  const urlFile = flagValue("--url-file") ?? DEFAULT_URL_FILE;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`console-demo: --port ${flagValue("--port") ?? ""} 不是合法端口 / not a valid port`);
    process.exit(1);
  }
  const ciKind = (flagValue("--ci") ?? "github") as DemoCiKind;
  if (!DEMO_CI_KINDS.includes(ciKind)) {
    console.error(`console-demo: --ci ${ciKind} 只认 / only takes ${DEMO_CI_KINDS.join(" / ")}`);
    process.exit(1);
  }
  // 夹具全部写进临时 root，不碰仓库自己的 .sandcastle。 / All fixtures go into the temp root, never the repo's own .sandcastle.
  const root = mkdtempSync(join(tmpdir(), "sandpipe-console-demo-"));
  seedConsoleDemo(root, { stale: args.includes("--stale") });
  // --queue-ended（#1419 浏览器验收）：夹具写完后把在跑的 258 挪成已合并——队列快照还停在 running、交付记录已收尾，队列里
  // 这一行的状态是「已结束（快照未更新）」，窄屏下用它看队列表在自己的滚动容器里滚、不撑宽整页。 / --queue-ended
  // (#1419's browser check): with the fixtures written, the running 258 moves to merged — the queue snapshot still
  // says running while its delivery record has wrapped up, so the row's state reads "ended (snapshot not updated)",
  // there to watch the queue table scroll inside its own wrapper instead of widening the page on narrow screens.
  if (args.includes("--queue-ended")) moveDemoToMerged(root);
  // --warnings（#1419 浏览器验收）：给 startConsole 传一句固定的假警告，总览页的警告横幅才有东西可画；不带开关时
  // 不传，横幅照旧藏着。 / --warnings (#1419's browser check): hands startConsole one fixed fake warning so the
  // overview's warning banner has a line to draw; without the switch nothing is passed and the banner stays hidden.
  const warnings = args.includes("--warnings") ? demoWarnings() : undefined;
  // --merged-drain [<毫秒 / ms>]（#1372 浏览器验收）：已合并列唯一的那张 #902 每个周期离场一次、再回来——淡出期间
  // 列保高、卡在原位可见，节点移除后空态才出现。周期不写或不是正整数就用默认值。 / --merged-drain [<ms>] (#1372's
  // browser check): the merged column's only card, #902, leaves once per period and comes back — the column keeps its
  // height and the card stays visible in place through the fade, and the empty state shows only once the node is gone.
  // Without a period, or with anything but a positive integer, the default applies.
  const drainArg = flagValue("--merged-drain");
  const drainMs = drainArg !== undefined && /^\d+$/.test(drainArg) && Number(drainArg) > 0 ? Number(drainArg) : DEMO_DRAIN_PERIOD_MS;
  const stopDrain = args.includes("--merged-drain") ? startDemoMergedDrain(root, drainMs) : null;
  // 工厂页的多项目登记（#1322）：显式传给 startConsole 的 projectsFile，不碰 XDG_CONFIG_HOME。 / The factory
  // page's multi-project registry (#1322): passed to startConsole's projectsFile explicitly, XDG_CONFIG_HOME
  // untouched.
  const factoryRegistry = seedFactoryDemo(root);
  // --triage（#1428 浏览器验收）：假 forge 里多一张带 needs-triage 标签的议题，收件箱才有「提醒」级的行、徽章才画得
  // 出来；不带开关时夹具不变。 / --triage (#1428's browser check): the fake forge gains one needs-triage ticket, so
  // the inbox has a reminder-level row and its badge gets drawn; without the switch the fixture is unchanged.
  const { forge, todo, manage } = demoDeps(root, { triage: args.includes("--triage") });
  // 「沙箱与服务」（#1121）的假 podman：两个沙箱容器（一个挂议题 953 的 worktree、一个只挂仓库内目录，
  // 议题列写「非议题沙箱」）加三个共享服务——postgres 没配健康检查（演示「未配置健康检查」）、redis 健康
  // （healthy）、minio 启动中（starting），健康列的三种文案各有一行可看（#1230）；输出照 podman ps -a /
  // inspect 的真实格式拼，全部挂在本仓库 root 之下，别的项目的容器不会出现。
  // The fake podman for sandboxes-and-services (#1121): two sandbox containers (one mounting issue 953's
  // worktree, one mounting just a directory inside the repo so the issue column prints "not an issue sandbox")
  // plus three shared services — postgres with no health check (demonstrating exactly that cell), redis
  // healthy and minio starting, so each of the health column's wordings has a row to look at (#1230); the
  // output mimics real podman ps -a / inspect formats, everything mounts under this repo's root, and other
  // projects' containers never appear.
  const startedIso = (minutesAgo: number): string => {
    // podman 的 Go 模板把 StartedAt 打成「YYYY-MM-DD HH:MM:SS +0000 UTC」。 / podman's Go template prints
    // StartedAt as "YYYY-MM-DD HH:MM:SS +0000 UTC".
    return new Date(Date.now() - minutesAgo * 60_000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " +0000 UTC");
  };
  const demoPodman: Podman = (podmanArgs: string[]): Promise<string> => {
    if (podmanArgs[0] === "inspect") {
      return Promise.resolve([
        `sandcastle-issue-953-sbx|running|${startedIso(37)}|${join(root, ".sandcastle", "worktrees", "sandcastle-issue-953")},`,
        `sandcastle-helper-sbx|running|${startedIso(184)}|${join(root, "docs")},`
      ].join("\n") + "\n");
    }
    if (podmanArgs.some((a) => a.startsWith("name=^sandcastle-"))) {
      return Promise.resolve("sandcastle-issue-953-sbx\nsandcastle-helper-sbx\n");
    }
    return Promise.resolve(JSON.stringify([
      { Names: ["sandpipe-demo-postgres"], State: "running", Status: "Up 41 minutes", Labels: { "sandpipe.repo": repoHash6(root) } },
      { Names: ["sandpipe-demo-redis"], State: "running", Status: "Up 3 days", Health: { Status: "healthy", Log: { Status: "healthy" } }, Labels: { "sandpipe.repo": repoHash6(root) } },
      { Names: ["sandpipe-demo-minio"], State: "running", Status: "Up 2 minutes (starting)", Health: { Status: "starting" }, Labels: { "sandpipe.repo": repoHash6(root) } }
    ]));
  };
  // deps 面板（#1035）：依赖图页在演示里有父子、跨层角标与环可看。 / The deps panel (#1035): the deps page gets
  // parent-child, cross-layer badges and a cycle to look at in the demo.
  // --gh-fail（#1230 评审）：待办 / 依赖拉取失败、头一条卡住行没有 waitedMs。 / --gh-fail (#1230's review): the
  // to-do / deps pulls fail and the first stuck row has no waitedMs.
  const panels = args.includes("--gh-fail") ? failDemoPulls({ todo, deps: demoDepsPanel() }) : { todo, deps: demoDepsPanel() };
  const console_ = await startConsole({ root, port, todo: panels.todo, manage, deps: panels.deps, maxParallel: 3, notify: DEMO_NOTIFY, infra: { backend: "podman", podman: demoPodman }, ci: demoCi(ciKind, Date.now, root), projectsFile: factoryRegistry, rules: () => Promise.resolve(demoRules), warnings });
  // 链接带一次性 token，只经这个文件给出去；--port 0 时这里是实际绑到的端口。 / The link carries the one-time
  // token and is handed out only through this file; with --port 0 it names the port actually bound.
  writeFileSync(urlFile, `${console_.url}\n`);
  console.log(console_.url);
  const shutdown = (): void => {
    // close() 连面板定时器一起关（todo 传了进去），进程随即退出。 / close() also clears the panel's timer (todo went
    // in), and the process exits right after.
    stopDrain?.();
    void console_.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // 浏览器验收的卡住场景（#1347）：`kill -USR2 <pid>` 让在跑的 258 进卡住列（看板抖动红光、卡住计数加一）。
  // / The browser check's stuck scenario (#1347): `kill -USR2 <pid>` moves the running 258 into the stuck column
  // (the board's shake and red glow, the stuck count up by one).
  process.on("SIGUSR2", () => moveDemoToStuck(forge, panels.todo));
  console.log(`console-demo: pid ${process.pid}（kill -USR2 让 258 进卡住列 / kill -USR2 moves 258 into stuck）`);
  if (stopDrain) {
    console.log(`console-demo: --merged-drain 开着 / on：已合并列每 ${drainMs < 1000 ? drainMs + " 毫秒 / ms" : drainMs / 1000 + " 秒 / s"}在 1 张 / 0 张之间切 / the merged column flips between 1 and 0 cards every ${drainMs}ms`);
  }
}
