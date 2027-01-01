// 控制台页面（sandpipe ui，ADR 0018 / 0020）：第二期外壳——左侧导航（总览 / 议题 / 依赖图 / 趋势 / 运行环境 / 设置）、
// 顶部常驻状态条（控制器三态、运行中 N/max、限额、断开或超 5 秒没推送才显示的「刷新于 N 秒前」、SSE 实时 / 重连中）、主区按 URL hash 切换
// （认不出的 hash 回总览；#/issues 列快照里队列与待办涉及的议题，#/issue/<n> 显示单个议题的队列状态、待办
// 和在跑交付，外加进页面时向 /api/timeline/<n> 取一次、手绘 SVG 的七条泳道时间线）；第一版的运行、待办、队列、用量 / 限额面板在总览，依赖图 / 趋势 / 设置仍是
// 空状态占位。交互：⌘K / Ctrl+K 命令面板（页面 + 议题，子串 / 子序列模糊匹配）、j / k 行焦点 + Enter 主动作、
// g + 字母跳页、? 快捷键帮助（输入框和弹窗里单键不响应）、收件箱 stuck 行的「做决定」开人工决定弹窗（第二期
// A6，#1008：radio 卡 + 自己写文本框 + 后果预览，提交后「已提交」待快照确认再弹 toast）；控制器离线出红色横幅（role="alert"）、SSE 断开
// 超 10 秒出琥珀「数据过期」横幅、首次加载骨架屏（10 秒没快照换错误说明），空状态写现状 + 为什么 + 可以做什么。
// 仍照 ADR 0018：内联 HTML 加原生 JS（esbuild 入口只有 cli / index，见 scripts/build.mjs，所以不加 assets、
// 不引前端框架），样式在 page-style.ts 的 consoleStyle()。客户端只经 EventSource 收 /events 的快照、写值只用
// textContent / setAttribute（图标 href 全是页面里写死的 #i-* 常量，不拼任何数据；命令面板匹配不拿输入拼
// 正则）；服务端的插值（状态文案）一律过 escapeHtml，动态文案走隐藏 span，客户端 label(id) 读 textContent。
// 快照里的文本在服务端已脱敏。
// The console page (sandpipe ui, ADR 0018 / 0020): the phase-2 shell — left navigation (overview / issues /
// deps / trends / infra / settings), a persistent top status strip (the controller's three states, running N/max, the
// limits state, refreshed N seconds ago, SSE live / reconnecting), and the main area switched by URL hash (an
// unknown hash falls back to the overview; #/issues lists the issues the snapshot's queue and to-dos touch, and
// #/issue/<n> shows one issue's queue state, to-dos and running deliveries, plus a seven-lane timeline drawn as
// hand-written SVG and fetched once from /api/timeline/<n> on entering the route); the v1 runs, to-do, queue and usage / limits panels live in the overview, with deps / trends /
// settings still empty-state placeholders. Interaction: ⌘K / Ctrl+K the command palette (pages + issues, matched
// by substring / subsequence), j / k row focus + Enter for the primary action, g + a letter to jump pages, ?
// for help (single keys never respond inside inputs and dialogs), and a stuck inbox row's "Decide" opening the
// decide dialog (phase 2 A6, #1008: radio cards + a write-my-own textbox + the consequence preview; after
// submitting the row reads "submitted" until a snapshot confirms and the toast pops); the controller being
// offline raises the red
// banner (role="alert"), SSE down past 10 seconds the amber "data stale" one, and the first load shows a skeleton
// (swapped for an error note after 10 seconds without a snapshot), with empty states saying the situation + why +
// what to do. Still ADR 0018: inline HTML with vanilla JS (esbuild's entries are cli / index only, see
// scripts/build.mjs, so no assets and no front-end framework), with the styles in page-style.ts's consoleStyle().
// The client only receives /events snapshots through EventSource and only writes via textContent / setAttribute
// (icon hrefs are all #i-* constants defined in the page itself, no data is ever concatenated in; palette
// matching never turns the input into a regex); server-side interpolation (the state labels) always goes through
// escapeHtml, dynamic copy rides the hidden spans, and the client's label(id) reads their textContent. Text
// inside the snapshot is redacted server-side already.
import { escapeHtml } from "../report.ts";
import { messages } from "../i18n.ts";
import { t } from "../term.ts";
import { consoleStyle } from "./page-style.ts";
import { stuckCategoryLabels } from "./stuck.ts";

/** 内联 favicon：写死的常量、不拼任何数据，仿左上角 brand-mark（20×20、圆角 5、粗体 12px 字母 s 居中）。
    favicon 不吃页面样式、CSS 变量够不着，是 docs/design/console.md §2「组件不写 hex」的例外，颜色因此写死；
    字母用 y 基线定位（x 高字形在 20px 方框居中约在 13），不依赖 dominant-baseline（部分渲染器不认）。 /
    The inline favicon: a hardcoded constant, no data ever concatenated — a take on the brand-mark at the top left
    (20×20, radius 5, a bold 12px letter s centered). A favicon takes no page styles and can't reach CSS
    variables, the exception to docs/design/console.md §2's "no hex in components", so the colors are written out;
    the letter sits on a y baseline (an x-height glyph centers around 13 in a 20px box), not on
    dominant-baseline, which some renderers ignore. */
export const CONSOLE_FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" rx="5" fill="#0F172A"/><text x="10" y="13" fill="#F8FAFC" font-family="system-ui,sans-serif" font-size="12" font-weight="700" text-anchor="middle">s</text></svg>';

/** 渲染控制台页面（按终端语言；cookie 会随请求自动带上，页面不用碰 token）。 / Renders the console page (in the terminal language; the cookie rides along with requests, the page never touches the token). */
export function consolePage(): string {
  // 三种状态的文案在服务端定好、藏在页面里，客户端按 controller 键取——脚本里就没有服务端插值了。 / The three state labels are decided server-side and hidden in the page; the client picks one by the controller key, leaving no interpolation inside the script.
  const label = (zh: string, en: string): string => escapeHtml(t(zh, en));
  return `<!doctype html>
<html lang="${t("zh", "en")}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sandcastle</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(CONSOLE_FAVICON_SVG)}">
<script>
// 主题在首次绘制前就钉好：读 localStorage 里存的选择（主脚本 THEME_KEY 的同一字面量），只认 light / dark，
// auto 与读不到都不设属性、交给 prefers-color-scheme——不这样深色用户刷新会先闪一帧浅色。整页是一个模板
// 串，这段不能出现反引号和插值记号；末尾的 applyTheme() 保留，它要等 body 有了才能画 #theme-btn。
// Pin the theme before first paint: read the stored choice from localStorage (the same literal as the main
// script's THEME_KEY), honoring only light / dark — auto and an unreadable value set no attribute and defer to
// prefers-color-scheme, else dark users flash one light frame on refresh. The whole page is one template string,
// so no backticks or interpolation marks may appear here; the trailing applyTheme() stays, it needs body to
// exist before it can draw #theme-btn.
try {
  var v = localStorage.getItem("sandpipe-theme");
  if (v === "light" || v === "dark") document.documentElement.setAttribute("data-theme", v);
} catch (e) {}
</script>
<style>${consoleStyle()}</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
<symbol id="i-home" viewBox="0 0 24 24"><path d="M3 11 12 4l9 7"/><path d="M5 10v10h14V10"/></symbol>
<symbol id="i-list" viewBox="0 0 24 24"><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></symbol>
<symbol id="i-board" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 7v10M16 7v6"/></symbol>
<symbol id="i-graph" viewBox="0 0 24 24"><rect x="2.5" y="4" width="6" height="5" rx="1"/><rect x="15.5" y="4" width="6" height="5" rx="1"/><rect x="15.5" y="15" width="6" height="5" rx="1"/><path d="M8.5 6.5h7M12 6.5v11h3.5"/></symbol>
<symbol id="i-chart" viewBox="0 0 24 24"><path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 6-7"/></symbol>
<symbol id="i-factory" viewBox="0 0 24 24"><path d="M3 21V10l5 3v-3l5 3v-3l5 3V21z"/><path d="M8 10V4h4v8"/><path d="M6.5 17h.01M11.5 17h.01M16 17h.01"/></symbol>
<symbol id="i-gear" viewBox="0 0 24 24"><path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/></symbol>
<symbol id="i-ok" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.8 2.8L16 10"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></symbol>
<symbol id="i-action" viewBox="0 0 24 24"><path d="M12 3 2.5 20h19L12 3z"/><path d="M12 10v4M12 17.5v.01"/></symbol>
<symbol id="i-warn" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5v.01"/></symbol>
<symbol id="i-running" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m10 8.5 5 3.5-5 3.5z"/></symbol>
<symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></symbol>
<symbol id="i-signal" viewBox="0 0 24 24"><path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 19.5v.01"/></symbol>
<symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></symbol>
<symbol id="i-moon" viewBox="0 0 24 24"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></symbol>
<symbol id="i-auto" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" style="fill:currentColor;stroke:none"/></symbol>
<symbol id="i-idle" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/></symbol>
<symbol id="i-unknown" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.2a2.4 2.4 0 1 1 3.4 2.2c-.8.4-1 .9-1 1.8M12 16.5v.01"/></symbol>
<symbol id="i-blocked" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m6.5 6.5 11 11"/></symbol>
<symbol id="i-dots" viewBox="0 0 24 24"><path d="M5 12h.01M12 12h.01M19 12h.01"/></symbol>
<symbol id="i-up" viewBox="0 0 24 24"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></symbol>
<symbol id="i-down" viewBox="0 0 24 24"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></symbol>
</defs></svg>
<div class="app">
<header class="topbar">
<div class="brand"><span class="brand-mark" aria-hidden="true">s</span>sandpipe</div>
<div class="status-strip" id="strip" aria-label="${label("全局状态", "Global status")}">
<span class="stat" id="stat-controller"><svg class="i" aria-hidden="true"><use id="controller-use" href="#i-ok"/></svg><span id="controller">…</span></span>
<span class="stat" id="stat-running"><svg class="i" aria-hidden="true"><use href="#i-running"/></svg><span>${label("运行中", "Running")} <b id="run-count">0</b>/<span id="run-max">—</span></span><span class="lease" id="run-ci" hidden></span></span>
<span class="stat" id="stat-limits"><svg class="i" aria-hidden="true"><use id="limits-use" href="#i-check"/></svg><span id="limits-stat"></span></span>
<span class="stat" id="stat-ago"><svg class="i" aria-hidden="true"><use href="#i-clock"/></svg><span>${label("刷新于", "Refreshed")} <b id="ago">–</b> ${label("秒前", "s ago")}</span></span>
<span class="stat" id="stat-sse"><svg class="i" aria-hidden="true"><use id="sse-use" href="#i-signal"/></svg><span id="sse">…</span></span>
</div>
<div class="top-actions">
<button class="btn-ghost" id="cmdk-btn" type="button">${label("搜索", "Search")} <kbd>Ctrl K</kbd></button>
<button class="btn-ghost" id="notify-btn" type="button" hidden></button><span class="lease" id="notify-denied" hidden></span>
<button class="btn-ghost" id="theme-btn" type="button"></button>
</div>
</header>
<nav class="nav" aria-label="${label("主导航", "Main navigation")}">
<a href="#/overview" data-route="overview"><svg class="i" aria-hidden="true"><use href="#i-home"/></svg>${label("总览", "Overview")}</a>
<a href="#/issues" data-route="issues"><svg class="i" aria-hidden="true"><use href="#i-list"/></svg>${label("议题", "Issues")}</a>
<a href="#/deps" data-route="deps"><svg class="i" aria-hidden="true"><use href="#i-graph"/></svg>${label("依赖图", "Dependencies")}</a>
<a href="#/board" data-route="board"><svg class="i" aria-hidden="true"><use href="#i-board"/></svg>${label("看板", "Board")}</a>
<a href="#/trends" data-route="trends"><svg class="i" aria-hidden="true"><use href="#i-chart"/></svg>${label("趋势", "Trends")}</a>
<a href="#/factory" data-route="factory"><svg class="i" aria-hidden="true"><use href="#i-factory"/></svg>${label("工厂", "Factory")}</a>
<a href="#/infra" data-route="infra"><svg class="i" aria-hidden="true"><use href="#i-running"/></svg>${label("运行环境", "Infrastructure")}</a>
<a href="#/settings" data-route="settings"><svg class="i" aria-hidden="true"><use href="#i-gear"/></svg>${label("设置", "Settings")}</a>
</nav>
<main id="main">
<section data-route="overview" id="route-overview">
<h1>${label("总览", "Overview")}</h1>
<div class="banner banner-offline" id="banner-offline" role="alert" hidden>
<svg class="i" aria-hidden="true"><use href="#i-action"/></svg>
<div>
<b id="banner-offline-title"></b>
<p id="banner-offline-lease"></p>
<p id="banner-offline-snap"></p>
<p>${label("写操作会排进请求文件，控制器恢复后执行；启动命令", "Write actions queue into the request file and run once the controller is back; start it with")} <code>sandpipe run</code>${label("。", ".")}</p>
</div>
</div>
<div class="banner banner-stale" id="banner-stale" role="status" hidden>
<svg class="i" aria-hidden="true"><use href="#i-warn"/></svg>
<div>
<b>${label("数据过期", "Data may be stale")}</b>
<p>${label("实时连接已断开超过 10 秒，页面不再自动刷新；重连后会恢复。", "The live feed has been down for over 10 seconds and the page stops auto-refreshing; it recovers on reconnect.")}</p>
</div>
</div>
<div class="banner banner-warn" id="banner-warnings" role="status" hidden>
<svg class="i" aria-hidden="true"><use href="#i-warn"/></svg>
<div id="banner-warnings-body"></div>
</div>
<div id="skeleton" role="status" aria-label="${label("加载中", "Loading")}">
<div class="sk-row"></div>
<div class="sk-row"></div>
<div class="sk-row"></div>
<div class="sk-row"></div>
<div class="sk-row"></div>
<div class="sk-row"></div>
</div>
<div class="empty" id="load-error" hidden>
<svg class="i" aria-hidden="true"><use href="#i-warn"/></svg>
<b>${label("没有收到快照", "No snapshot arrived")}</b>
<p>${label("页面打开已超过 10 秒，仍没收到一次数据：可能控制台服务没在跑，或控制器还没写过快照。启动控制台", "The page has been open for over 10 seconds without a single data frame; the console service may not be running, or the controller hasn't written a snapshot yet. Start the console with")} <code>sandpipe ui</code>${label("、确认控制器", ", check the controller with")} <code>sandpipe run</code>${label("，然后刷新页面。", " and reload the page.")}</p>
</div>
<p class="lease" id="lease"></p>
<p class="lease" id="action-msg" role="status"></p>
<!-- 一句话派活（#1310，ADR 0018 / 0020）：SSE 帧 dispatch 为 true 才显示（首帧没到或帧里不是 true 一律
hidden，fail-closed，与服务端接口的判定同源）；textarea 的 maxlength=500 与服务端 DISPATCH_MAX 一致；
预览 → 弹窗 → 确认两步，建议题的写操作在弹窗里二次确认；来自输入与回包的文字只走 textContent。
/ One-line dispatch (#1310, ADR 0018 / 0020): shows only when the SSE frame's dispatch is true (hidden until
the first frame and whenever a frame says otherwise, fail-closed, one source with the endpoint's own verdict);
the textarea's maxlength=500 matches the server's DISPATCH_MAX; preview → dialog → confirm in two steps, the
ticket-creating write re-confirmed inside the dialog; text from the input or the response only ever rides
textContent. -->
<section class="card" id="dispatch-card" hidden>
<div class="card-head"><h2>${label("一句话派活", "Dispatch in one sentence")}</h2></div>
<form id="dispatch-form">
<textarea id="dispatch-text" name="text" maxlength="500" rows="3" aria-label="${label("要做什么", "What to do")}"></textarea>
<p class="dc-error" id="dispatch-error" hidden></p>
<div class="dispatch-btns">
<button id="dispatch-preview" type="submit">${label("预览", "Preview")}</button>
</div>
</form>
</section>
<!-- 收件箱（#1007，§1）：总览最上方的「需要你处理」，快照到了才取消 hidden；播报区在卡片外且不 hidden（display:none 会让部分读屏不播）。 / The inbox (#1007, §1): the overview's topmost "needs your attention", hidden until a snapshot arrives; the live region sits outside the card and unhidden (display:none keeps some screen readers from announcing). -->
<section class="card" id="inbox" hidden>
<div class="card-head"><h2>${label("需要你处理", "Needs your attention")}</h2></div>
<p class="lease card-empty" id="inbox-error" hidden></p>
<ul id="inbox-list"></ul>
<p class="lease card-empty" id="inbox-empty" hidden></p>
</section>
<span id="inbox-live" class="sr-only" aria-live="polite"></span>
<div class="grid-2" id="overview-grid" hidden>
<div class="stack">
<section class="card">
<div class="card-head"><h2>${t("运行状态", "Runs")}</h2></div>
<div class="table-scroll">
<table id="running">
<thead><tr><th>${label("议题号", "Issue")}</th><th>${label("交付 ID", "Delivery")}</th><th>${label("阶段", "Phase")}</th><th>${label("已用时长", "Elapsed")}</th><th>${label("操作", "Actions")}</th></tr></thead>
<tbody id="running-body"></tbody>
</table>
</div>
<div class="empty" id="running-empty" hidden style="padding:16px">
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b id="running-empty-title"></b>
<p id="running-empty-body"></p>
</div>
</section>
<section class="card">
<div class="card-head"><h2>${label("队列", "Queue")}</h2></div>
<p class="lease card-empty" id="queue-running" hidden></p>
<p class="lease card-empty" id="queue-note" hidden></p>
<p class="lease card-empty" id="queue-at" hidden></p>
<div class="table-scroll">
<table id="queue">
<thead><tr><th>${label("议题号", "Issue")}</th><th>${label("状态", "State")}</th><th>${label("没开工的原因", "Why not started")}</th></tr></thead>
<tbody id="queue-body"></tbody>
</table>
</div>
<p class="lease card-empty" id="queue-empty" hidden>${label("没有候选议题", "No candidate tickets")}</p>
</section>
</div>
<div class="stack">
<section class="card">
<div class="card-head"><h2>${t("待办", "To-dos")}</h2></div>
<div class="card-body">
<p class="lease" id="todo-meta"></p>
<ul id="todo-list"></ul>
<p class="lease" id="todo-empty" hidden>${label("没有等人处理的事", "Nothing is waiting on you")}</p>
</div>
</section>
<section class="card">
<div class="card-head"><h2>${label("用量", "Usage")}</h2></div>
<div class="table-scroll"><table id="usage-table"></table></div>
</section>
<section class="card">
<div class="card-head"><h2>${label("限额", "Limits")}</h2></div>
<div class="table-scroll"><table id="limits-table"></table></div>
<p class="card-foot"><button id="clear-all" type="button"></button></p>
</section>
</div>
</div>
</section>
<section data-route="issues" id="route-issues" hidden>
<h1>${label("议题", "Issues")}</h1>
<table id="issues">
<thead><tr><th>${label("议题号", "Issue")}</th><th>${label("标题", "Title")}</th><th>${label("状态", "State")}</th><th>${label("所在位置", "Location")}</th></tr></thead>
<tbody id="issues-body"></tbody>
</table>
<div class="empty" id="issues-empty" hidden>
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b>${label("快照里没有议题", "No issues in the snapshot")}</b>
<p>${label("议题列表来自控制器最近一次快照的队列和待办面板；还没收到快照，或快照里没有候选议题和待办。等控制器跑起来（sandpipe run）再回来看。", "The issue list comes from the controller's latest snapshot of the queue and to-do panels; either no snapshot has arrived yet or the snapshot has no candidate issues or to-dos. Come back once the controller runs (sandpipe run).")}</p>
</div>
</section>
<section data-route="issue" id="route-issue" hidden>
<h1 id="issue-title"></h1>
<!-- 暂停 / 恢复入口（#1057）：文字由 renderIssue 随 pausedHere 切（本页暂停过→恢复），议题不在快照里就藏。
同页刷新后 pausedHere 清空、入口也退回「暂停议题」——弹窗后果文案讲清状态来自页面记忆。 /
The pause / resume entry (#1057): renderIssue swaps the text by pausedHere (paused in this page session →
resume), hidden when the issue isn't in the snapshot. A same-page reload empties pausedHere and the entry falls
back to "Pause issue" — the dialog's consequence copy says the state comes from the page's memory. -->
<button type="button" id="issue-pause" hidden></button>
<div class="empty" id="issue-empty">
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b>${label("快照里没有这个议题", "The snapshot doesn't have this issue")}</b>
<p>${label("议题页显示当前快照里队列和待办涉及的议题；这个议题号不合规，或不在其中（也可能还没收到快照），也没有可画时间线的运行记录。可以在议题列表里找，或到 GitHub 直接看。", "The issue page shows the issues the current snapshot's queue and to-dos touch; this number is malformed or not among them (or no snapshot has arrived yet), and there are no run records to draw a timeline from. Look in the issue list or read the issue on GitHub directly.")}</p>
</div>
<section class="card" id="issue-tl-card" hidden>
<div class="card-head"><h2>${label("时间线", "Timeline")}</h2></div>
<div class="card-body" id="tl-body">
<div id="tl-svg"></div>
<details id="tl-details"><summary>${label("展开数据表", "Expand data table")}</summary>
<table id="tl-table"><tbody id="tl-tbody"></tbody></table>
</details>
<div id="log-area" hidden>
<div class="log-head"><b id="log-title"></b><span id="log-state" role="status"></span></div>
<div id="log-wrap">
<pre class="log" id="log-pre"></pre>
<button type="button" class="log-more" id="log-more" hidden></button>
</div>
</div>
</div>
</section>
<div class="stack" id="issue-detail" hidden>
<section class="card">
<div class="card-head"><h2>${label("队列", "Queue")}</h2></div>
<div class="card-body"><p class="lease" id="issue-queue"></p></div>
</section>
<section class="card">
<div class="card-head"><h2>${label("待办", "To-dos")}</h2></div>
<div class="card-body"><ul id="issue-todos"></ul><p class="lease" id="issue-todo-none" hidden>${label("没有对应的待办", "No matching to-dos")}</p></div>
</section>
<section class="card">
<div class="card-head"><h2>${t("运行状态", "Runs")}</h2></div>
<div class="table-scroll"><table id="issue-runs"></table></div>
<p class="lease card-empty" id="issue-run-none" hidden>${label("没有在跑的交付", "No running deliveries")}</p>
</section>
</div>
</section>
<section data-route="deps" id="route-deps" hidden>
<h1>${label("依赖图", "Dependencies")}</h1>
<!-- 图上方一行（评审 #1084，§5「图例写在图上方右侧」）：左边「按父议题筛选」下拉与拉取时刻，右边图例——五态
各配色条 + 图标 + 文字，两种连线各一小段样线，环描边与跨层角标各带一句说明。 / One row above the figure
(review #1084, §5 "the legend sits top right of the figure"): the filter-by-parent dropdown and the fetch moment
on the left, the legend on the right — five states each with bar + icon + text, one sample line per edge kind, and
one sentence each for the cycle stroke and the cross-layer badge. -->
<div class="deps-top" id="deps-top" hidden>
<div class="deps-side" id="deps-side">
<select id="deps-filter" hidden aria-label="${label("按父议题筛选", "Filter by parent issue")}"></select>
<span class="lease" id="deps-fetched" hidden></span>
</div>
<div class="deps-legend" id="deps-legend" hidden>
<span class="dl-item t-action"><span class="dl-bar" aria-hidden="true"></span><svg class="i" aria-hidden="true"><use href="#i-action"/></svg><span>${label("需要动作", "Needs action")}</span></span>
<span class="dl-item t-action"><span class="dl-bar" aria-hidden="true"></span><svg class="i" aria-hidden="true"><use href="#i-action"/></svg><span>${label("等审 PR", "PR awaiting review")}</span></span>
<span class="dl-item t-running"><span class="dl-bar" aria-hidden="true"></span><svg class="i" aria-hidden="true"><use href="#i-running"/></svg><span>${label("运行中", "Running")}</span></span>
<span class="dl-item t-idle"><span class="dl-bar" aria-hidden="true"></span><svg class="i" aria-hidden="true"><use href="#i-blocked"/></svg><span>${label("被挡住", "Blocked")}</span></span>
<span class="dl-item t-idle"><span class="dl-bar" aria-hidden="true"></span><svg class="i" aria-hidden="true"><use href="#i-idle"/></svg><span>${label("排队", "Queued")}</span></span>
<span class="dl-item"><svg class="dl-line" viewBox="0 0 44 10" aria-hidden="true"><line class="dl-solid" x1="2" y1="5" x2="32" y2="5"/><path class="dl-arrow" d="M32 1 42 5 32 9z"/></svg><span>${label("实线箭头：被谁挡（Blocked by）", "Solid arrow: Blocked by")}</span></span>
<span class="dl-item"><svg class="dl-line" viewBox="0 0 44 10" aria-hidden="true"><line class="dl-dash" x1="2" y1="5" x2="42" y2="5"/></svg><span>${label("虚线：父议题（Parent）", "Dashed line: Parent")}</span></span>
<span class="dl-item"><span class="dl-cycle" aria-hidden="true"></span><span>${label("橙色虚线描边：议题互相等待成环", "An amber dashed outline: the issues wait on each other in a cycle")}</span></span>
<span class="dl-item"><span class="dl-badge" aria-hidden="true">↖ #n</span><span>${label("角标：父议题隔多层，指向它", "The badge: the parent sits layers away, this points there")}</span></span>
</div>
</div>
<div id="deps-wrap" hidden></div>
<details id="deps-table" hidden>
<summary>${label("以表格查看依赖", "View dependencies as a table")}</summary>
<table id="deps-grid"><tbody id="deps-tbody"></tbody></table>
</details>
<div class="empty" id="deps-empty" hidden>
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b>${label("还没有议题", "No issues yet")}</b>
<p id="deps-empty-why"></p>
</div>
<div class="empty" id="deps-failed" hidden>
<svg class="i" aria-hidden="true"><use href="#i-warn"/></svg>
<b>${label("拉取失败", "Fetch failed")}</b>
<p id="deps-error"></p>
</div>
</section>
<section data-route="board" id="route-board" hidden>
<h1>${label("看板", "Board")}</h1>
<!-- 看板规则卡（#1342，父票 #1307，ADR 0018 只画不判）：页顶卡，放行规则那一段只读——进看板路由拉一次 GET /api/rules（不进
2 秒 SSE、不轮询），按条目逐句列出当前生效的放行规则；条目由 renderRules 生成，文字只用 textContent
（ADR 0020），失败亮 #bd-rules-fail、绝不画成空卡冒充「没有规则」。放行规则那段的静态 HTML 里没有按钮、表单或动作标记
（只读扫描直接扫看板切片，注释里也不出现那些字样）；#1332 已把项目经验规则区块挪进这个容器（bd-rules-note
之后的 board-rules-lessons 子容器），section 的 id 不要改。可见节点的 id 与隐藏文案 span 的 id 错开
（getElementById 取先出现的那个）：标题是 bd-rules-title、文案 span 是 bd-rules-h，失败提示与说明小字照
lx-over / lx-over-text 的做法带 -text 后缀。
/ The board rules card (#1342, parent #1307, ADR 0018 draws-never-judges): a card at the top of the page whose
merge-rules part is read-only; entering the board route fetches GET /api/rules once (never the 2-second SSE, no
polling) and lists the currently effective merge rules sentence by sentence; renderRules builds the entries, all
text goes through textContent (ADR 0020), and on failure #bd-rules-fail lights up — never an empty card posing
as "no rules". That part's static HTML carries no button, form or action mark (the read-only scans sweep the
board slice, so the comment itself avoids those literals); #1332 has moved the project-lessons section into this
container (the board-rules-lessons sub-container after bd-rules-note), so the section's id must not change. The
visible nodes' ids stay apart from the hidden copy spans' (getElementById returns whichever comes first): the
title is bd-rules-title while the copy span is bd-rules-h, and the failure note and small print take the -text
suffix like lx-over / lx-over-text. -->
<section class="board-rules" id="board-rules">
<h2 class="board-rules-h" id="bd-rules-title"></h2>
<ul class="board-rules-list" id="bd-rules-list"></ul>
<p id="bd-rules-fail" class="board-rules-fail" hidden></p>
<p id="bd-rules-note" class="board-rules-note"></p>
<!-- 项目经验规则区块（#1331，父票 #1311，ADR 0021；#1332 起挪进规则卡，放在放行规则下面）：分「待批准的候选」（采纳 /
修改后采纳 / 驳回）与「已生效规则」（删除）两组，候选永不自动生效、只经这里批准。这段静态 HTML 里没有按钮——
四个操作全由 renderLessons 照快照 lessons 生成；文本、议题号、次数一律 textContent，超长与读失败各占一行
提示（lx-over / lx-error），结果提示 actNote 落在本卡（section.board-rules）。规则卡失败时（#bd-rules-fail
亮起）这两组照常画——它们跟 SSE 快照走，和 /api/rules 互不影响。
/ The project-lessons section (#1331, parent #1311, ADR 0021; living inside the rules card since #1332, under
the merge rules): split into "candidates pending approval" (adopt / adopt-as-edited / reject) and "effective
rules" (delete) — a candidate never becomes a rule on its own, only through this section. This part's static
HTML carries no buttons — renderLessons builds all four from the snapshot's lessons; text, issue numbers and
counts only ever take textContent, with one hint line each for over-limit and read failure (lx-over /
lx-error), and actNote lands the result inside this card (a section.board-rules). When the rules card fails
(#bd-rules-fail lit) these two groups still draw — they ride the SSE snapshot and share nothing with /api/rules. -->
<div class="board-rules-lessons">
<h3 id="lx-heading"></h3>
<p id="lx-over" class="lx-note" hidden></p>
<p id="lx-error" class="lx-note" hidden></p>
<h3 id="lx-pending-h" class="lx-group-h"></h3>
<ul id="lx-cand-list" class="lx-list"></ul>
<p id="lx-cand-empty" class="lx-empty" hidden></p>
<h3 id="lx-rules-h" class="lx-group-h"></h3>
<ul id="lx-rule-list" class="lx-list"></ul>
<p id="lx-rule-empty" class="lx-empty" hidden></p>
</div>
</section>
<!-- 看板页（#1303，父票 #1301）的骨架：顶部四个统计（数字照服务端 board.counts）、并发位置条（格数照
snap.infra.max，占用格 = running 里 slotState !== "ci-waiting" 的交付）与五列容器（列序固定，卡片由
renderBoard 按 board.columns 填）。五列只读：列区里没有按钮，整卡是跳 #/issue/<n> 的链接，列归类与计数页面
不重算（ADR 0018 只画不判）；项目经验规则区块（#1331）已挪进页顶的规则卡（#1332），仍是这张页面上唯一的
写操作入口。
/ The board page's (#1303, parent #1301) skeleton: the top four counters (numbers from the server's
board.counts), the parallel slot bar (cell count from snap.infra.max, occupied cells = running deliveries with
slotState !== "ci-waiting") and the five column containers (fixed order, renderBoard fills the cards from
board.columns). The columns are read-only: no buttons in the column area, a whole card is one link to
#/issue/<n>, and classification and counts are never recomputed here (ADR 0018 draws, never judges); the
project-lessons section (#1331) has moved into the rules card at the top (#1332) and stays this page's only
write entry. -->
<div class="board-stats">
<!-- #1344：统计数字放大并按语义上色（今日合并绿、在做蓝、待审琥珀、卡住红），每个数字带 board-stat-<键>
class 供样式取色。 / #1344: the stat numbers grow and take semantic colors (merged-today green, running blue,
review amber, stuck red); each number carries a board-stat-<key> class for the stylesheet to color by. -->
<div class="board-stat"><span class="board-stat-n board-stat-merged" id="bd-n-merged">0</span><span class="board-stat-l" id="bd-l-merged"></span></div>
<div class="board-stat"><span class="board-stat-n board-stat-running" id="bd-n-running">0</span><span class="board-stat-l" id="bd-l-running"></span></div>
<div class="board-stat"><span class="board-stat-n board-stat-review" id="bd-n-review">0</span><span class="board-stat-l" id="bd-l-review"></span></div>
<div class="board-stat"><span class="board-stat-n board-stat-stuck" id="bd-n-stuck">0</span><span class="board-stat-l" id="bd-l-stuck"></span></div>
</div>
<div class="board-slots" id="board-slots"></div>
<!-- #1350：列区外包横向滚动容器——宽屏五列各最小 200px、放不下时在容器里横向滚动，页面本身不出横向滚动条。
/ #1350: the column area sits in a horizontally scrolling wrapper — at wide widths each of the five columns is
at least 200px and overflow scrolls inside the wrapper, the page itself never scrolls sideways. -->
<div class="board-scroll">
<div class="board-cols">
<!-- #1344：列头包一层（彩色圆点 + 列名 + 数量徽章），列名仍由 renderBoard 写进 h2（h2 只有文本，textContent
覆盖不会碰掉圆点与徽章）；数量徽章 bd-cnt-<键> 由 renderBoard 填该列卡片数。卡住列偏红底、已合并列偏绿底
（样式按 board-col-<键> 着色）。 / #1344: each column head wraps one row (colored dot + column name + count
badge); the name is still written by renderBoard into the h2 (text only, so the textContent overwrite never
touches the dot or the badge); renderBoard fills the bd-cnt-<key> badge with that column's card count. The
stuck column tints red and the merged column tints green (colored via board-col-<key> in the stylesheet). -->
<section class="board-col board-col-todo"><div class="board-col-head"><span class="board-col-dot board-col-dot-todo"></span><h2 class="board-col-h" id="bd-h-todo"></h2><span class="board-col-count" id="bd-cnt-todo">0</span></div><p class="board-empty" id="bd-e-todo" hidden></p><ul class="board-cards" id="bd-list-todo"></ul></section>
<section class="board-col board-col-running"><div class="board-col-head"><span class="board-col-dot board-col-dot-running"></span><h2 class="board-col-h" id="bd-h-running"></h2><span class="board-col-count" id="bd-cnt-running">0</span></div><p class="board-empty" id="bd-e-running" hidden></p><ul class="board-cards" id="bd-list-running"></ul></section>
<section class="board-col board-col-stuck"><div class="board-col-head"><span class="board-col-dot board-col-dot-stuck"></span><h2 class="board-col-h" id="bd-h-stuck"></h2><span class="board-col-count" id="bd-cnt-stuck">0</span></div><p class="board-empty" id="bd-e-stuck" hidden></p><ul class="board-cards" id="bd-list-stuck"></ul></section>
<section class="board-col board-col-review"><div class="board-col-head"><span class="board-col-dot board-col-dot-review"></span><h2 class="board-col-h" id="bd-h-review"></h2><span class="board-col-count" id="bd-cnt-review">0</span></div><p class="board-empty" id="bd-e-review" hidden></p><ul class="board-cards" id="bd-list-review"></ul></section>
<section class="board-col board-col-merged"><div class="board-col-head"><span class="board-col-dot board-col-dot-merged"></span><h2 class="board-col-h" id="bd-h-merged"></h2><span class="board-col-count" id="bd-cnt-merged">0</span></div><p class="board-empty" id="bd-e-merged" hidden></p><ul class="board-cards" id="bd-list-merged"></ul></section>
</div>
</div>
</section>
<section data-route="trends" id="route-trends" hidden>
<h1>${label("趋势", "Trends")}</h1>
<!-- 趋势页（#1034，§5）的骨架：五张指标卡（大数字 + 14px 单位 + 环比 + 迷你走势线）、每日折线卡（右上
7 / 30 / 90 分段控件，role=radiogroup，默认 30）、失败原因卡、各图的展开数据表、带原因的空状态（默认隐藏）。
数据由 loadTrends 拉 /api/trends 后填。卡上的迷你走势线是装饰性的（aria-hidden）：它画的就是该卡逐日的值，
与页面其他文字重复，真正逐日或逐周的两张图都带 role="img"、aria-label 和各自的数据表。 / The trends page's
(#1034, §5) skeleton: five metric cards (big number + 14px unit + delta + sparkline), the daily card (the
7 / 30 / 90 segmented control top right, role=radiogroup, 30 by default), the failure-causes card, each figure's
expandable data table, and the reason-carrying empty state (hidden by default). loadTrends fills it from
/api/trends. A card's sparkline is decorative (aria-hidden): it plots the card's own per-day values again, which
the surrounding text already states, while the two real figures — per-day and per-week — each carry role="img",
an aria-label and their own data table. -->
<div class="kpis" id="tr-kpis">
<div class="card kpi" id="tr-card-merged"><span class="kpi-label">${label("合并的 PR", "Merged PRs")}<span class="kpi-help" tabindex="0" title="${label("窗口内 merges.jsonl 的合并条数；同一张票重开后再合并，每条都算一次", "Merges recorded in merges.jsonl within the window; a reopened issue re-merging counts again")}" aria-label="${label("窗口内 merges.jsonl 的合并条数；同一张票重开后再合并，每条都算一次", "Merges recorded in merges.jsonl within the window; a reopened issue re-merging counts again")}">?</span></span><span class="kpi-value"><b id="tr-val-merged">—</b><span class="kpi-unit" id="tr-unit-merged"></span></span><span class="kpi-delta" id="tr-delta-merged"></span><span class="spark" id="tr-spark-merged"></span></div>
<div class="card kpi" id="tr-card-cycle"><span class="kpi-label">${label("中位周期", "Median cycle")}<span class="kpi-help" tabindex="0" title="${label("每次合并减该票这次合并前最早一次交付的开工时刻，取中位数", "Each merge minus the issue's earliest delivery start before that merge, reported as a median")}" aria-label="${label("每次合并减该票这次合并前最早一次交付的开工时刻，取中位数", "Each merge minus the issue's earliest delivery start before that merge, reported as a median")}">?</span></span><span class="kpi-value"><b id="tr-val-cycle">—</b><span class="kpi-unit" id="tr-unit-cycle"></span></span><span class="kpi-delta" id="tr-delta-cycle"></span><span class="spark" id="tr-spark-cycle"></span></div>
<div class="card kpi" id="tr-card-firstPass"><span class="kpi-label">${label("首次过门槛率", "First-pass rate")}<span class="kpi-help" tabindex="0" title="${label("窗口内合并的票中，合并那次交付没挂过门槛失败事件的占比", "Of the issues merged in the window, the share whose merging delivery carried no gate failure")}" aria-label="${label("窗口内合并的票中，合并那次交付没挂过门槛失败事件的占比", "Of the issues merged in the window, the share whose merging delivery carried no gate failure")}">?</span></span><span class="kpi-value"><b id="tr-val-firstPass">—</b><span class="kpi-unit" id="tr-unit-firstPass"></span></span><span class="kpi-delta" id="tr-delta-firstPass"></span><span class="spark" id="tr-spark-firstPass"></span></div>
<div class="card kpi" id="tr-card-interventions"><span class="kpi-label">${label("需人工介入的议题", "Issues needing a human")}<span class="kpi-help" tabindex="0" title="${label("窗口里需要人介入过的议题数（卡住、rebase / 合并失败留给人、在控制台做过决定；等人合并、策略阻断不算，同一议题只算一次）", "Issues a human had to step into within the window (stuck, a failed rebase / merge left to a human, decided in the console; awaiting a merge or a policy block does not count; each issue once)")}" aria-label="${label("窗口里需要人介入过的议题数（卡住、rebase / 合并失败留给人、在控制台做过决定；等人合并、策略阻断不算，同一议题只算一次）", "Issues a human had to step into within the window (stuck, a failed rebase / merge left to a human, decided in the console; awaiting a merge or a policy block does not count; each issue once)")}">?</span></span><span class="kpi-value"><b id="tr-val-interventions">—</b><span class="kpi-unit" id="tr-unit-interventions"></span></span><span class="kpi-delta" id="tr-delta-interventions"></span><span class="spark" id="tr-spark-interventions"></span></div>
<div class="card kpi" id="tr-card-revert"><span class="kpi-label">${label("回滚率", "Revert rate")}<span class="kpi-help" tabindex="0" title="${label("窗口内合并的 PR 中，后来在默认分支被回滚的占比（越低越好）；没有合并显示 —", "Of the PRs merged in the window, the share later reverted on the default branch (better lower); reads — with no merges")}" aria-label="${label("窗口内合并的 PR 中，后来在默认分支被回滚的占比（越低越好）；没有合并显示 —", "Of the PRs merged in the window, the share later reverted on the default branch (better lower); reads — with no merges")}">?</span></span><span class="kpi-value"><b id="tr-val-revert">—</b><span class="kpi-unit" id="tr-unit-revert"></span></span><span class="kpi-delta" id="tr-delta-revert"></span><span class="spark" id="tr-spark-revert"></span></div>
</div>
<p class="tr-loading" id="tr-loading-note" role="status" hidden></p>
<section class="card" id="tr-daily-card">
<div class="card-head"><h2>${label("每日产出", "Daily output")}</h2>
<div class="seg-ctl" id="tr-range" role="radiogroup" aria-label="${label("时间范围", "Time range")}">
<button type="button" role="radio" aria-checked="false" data-days="7" tabindex="-1" id="tr-d7">${label("7 天", "7 days")}</button>
<button type="button" role="radio" aria-checked="true" data-days="30" tabindex="0" id="tr-d30">${label("30 天", "30 days")}</button>
<button type="button" role="radio" aria-checked="false" data-days="90" tabindex="-1" id="tr-d90">${label("90 天", "90 days")}</button>
</div>
</div>
<div class="card-body" id="tr-daily-body">
<div class="tr-legend"><span class="tr-leg"><span class="tr-sw" aria-hidden="true"></span>${label("合并的 PR", "Merged PRs")}</span><span class="tr-leg"><span class="tr-sw tr-sw-dash" aria-hidden="true"></span>${label("异常事件（虚线）", "Anomalies (dashed)")}<span class="kpi-help" tabindex="0" title="${label("每次门槛不过、审查打回、断连重试、限额都记一条；落地留给人审、策略阻断、等人合并的不算（rebase / 合并失败留给人的照算），同一张票重试多次算多条", "One record per gate rejection, review send-back, transient retry, or limit hit; a PR left for review at landing, a policy block, or awaiting merge does not count (a failed rebase or merge left for a human does), and retries of the same issue count separately")}" aria-label="${label("每次门槛不过、审查打回、断连重试、限额都记一条；落地留给人审、策略阻断、等人合并的不算（rebase / 合并失败留给人的照算），同一张票重试多次算多条", "One record per gate rejection, review send-back, transient retry, or limit hit; a PR left for review at landing, a policy block, or awaiting merge does not count (a failed rebase or merge left for a human does), and retries of the same issue count separately")}">?</span></span></div>
<div id="tr-daily-chart"></div>
<details id="tr-daily-table"><summary>${label("展开数据表", "Expand data table")}</summary><div class="table-scroll"><table><tbody id="tr-daily-tbody"></tbody></table></div></details>
</div>
</section>
<section class="card" id="tr-fail-card">
<div class="card-head"><h2>${label("失败原因", "Failure causes")}</h2></div>
<div class="card-body">
<div class="tr-legend tr-legend-end"><span class="tr-leg"><span class="tr-sw tr-sw-solid tr-sw-1" aria-hidden="true"></span>${label("门槛", "Gate")}</span><span class="tr-leg"><span class="tr-sw tr-sw-solid tr-sw-2" aria-hidden="true"></span>${label("审查", "Review")}</span><span class="tr-leg"><span class="tr-sw tr-sw-solid tr-sw-3" aria-hidden="true"></span>${label("限额", "Limit")}</span><span class="tr-leg"><span class="tr-sw tr-sw-solid tr-sw-4" aria-hidden="true"></span>${label("断连", "Transient")}</span><span class="tr-leg"><span class="tr-sw tr-sw-solid tr-sw-5" aria-hidden="true"></span>${label("其他", "Other")}</span></div>
<div id="tr-fail-chart"></div>
<p class="lease" id="tr-fail-note" hidden></p>
<details id="tr-fail-table"><summary>${label("展开数据表", "Expand data table")}</summary><div class="table-scroll"><table><tbody id="tr-fail-tbody"></tbody></table></div></details>
</div>
</section>
<div class="empty" id="tr-empty" hidden>
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b id="tr-empty-title">${label("趋势还没有数据", "No trends data yet")}</b>
<p id="tr-empty-why"></p>
</div>
</section>
<section data-route="factory" id="route-factory" hidden>
<h1>${label("工厂", "Factory")}</h1>
<!-- 工厂页（#1322，§5）的骨架：五个合计格（在做、今日合并、回滚率 30 天、待审、卡住，数字全由 renderFactory
填）；待审 / 卡住来自各项目的工厂快照（#1380），有的项目缺数据时「卡住」格里显一个默认隐藏的「不全」小标（title
说明合计只是已有的项目之和）；卡片列表（每个登记项目一张卡，渲染与判定全在数据层 factoryFor，#1321，本页只画）；
失败行（拉取失败时显示）；空登记的说明块（默认隐藏，#1409 起是一句标题加一段登记说明）。数据由 loadFactory 拉 /api/factory 后填。
/ The factory page's (#1322, §5) skeleton: five totals cells (in flight, merged today, 30-day revert rate, in
review and stuck — every number filled by renderFactory); in-review / stuck come from each project's factory
snapshot (#1380), and when some project lacks the data a hidden-by-default "incomplete" tag shows inside the
"stuck" cell (its title explains the totals sum only the projects that have it); the card list (one card per
registered project; all rendering and judging happens in the data layer factoryFor, #1321, and this page only
draws); the failure line (shown when the fetch fails); and the empty-registry note (hidden by default; since
#1409 a one-line title plus a paragraph on registering).
loadFactory fills it from /api/factory. -->
<div class="fc-stats">
<span class="fc-stat"><span class="fc-stat-n" id="fc-n-running">—</span><span class="fc-stat-l">${label("在做", "In progress")}</span></span>
<span class="fc-stat"><span class="fc-stat-n" id="fc-n-merged">—</span><span class="fc-stat-l">${label("今日合并", "Merged today")}</span></span>
<span class="fc-stat"><span class="fc-stat-n" id="fc-n-revert">—</span><span class="fc-stat-l">${label("回滚率 30 天", "Revert rate 30d")}</span></span>
<span class="fc-stat"><span class="fc-stat-n" id="fc-n-review">—</span><span class="fc-stat-l">${label("待审", "In review")}</span></span>
<span class="fc-stat"><span class="fc-stat-n" id="fc-n-stuck">—</span><span class="fc-stat-l">${label("卡住", "Stuck")}<span class="fc-part" id="fc-incomplete" hidden title="${label("有的项目没有待审 / 卡住数据（工厂快照缺失、损坏或过期），这两格只是已有数据的项目之和", "Some projects carry no in-review / stuck data (factory snapshot missing, corrupt or stale); the two cells sum only the projects that have it")}">${label("不全", "Incomplete")}</span></span></span>
</div>
<p class="lease t-warn" id="fc-fail" hidden></p>
<div class="fc-cards" id="fc-cards"></div>
<div class="empty" id="fc-empty" hidden>
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b id="fc-empty-title"></b>
<p id="fc-empty-why"></p>
</div>
</section>
<section data-route="infra" id="route-infra" hidden>
<h1>${label("运行环境", "Infrastructure")}</h1>
<!-- 运行环境页（#1113）第一块「执行槽位」的骨架：格子数按 maxParallel 画、在跑的交付占格，格子本体由
renderInfra 用 DOM 画进 <ul>（语义化列表，状态有文字不只靠颜色）；空槽的原因整页共用一条，服务端
infra-slots.ts 按优先级算好放在快照的 infra.reason，waiting 的那条带去议题页的链接；maxParallel 读不到
在列表下注明。只读、没有操作按钮，数据跟着 SSE 快照走、不另外起轮询。 / The infra page's (#1113) first
block, the execution slots' skeleton: one cell per maxParallel slot with running deliveries occupying them, the
cells themselves drawn by renderInfra into the <ul> (a semantic list whose states carry text, never color
alone); the empty slots' reason is one line for the whole page, computed server-side by infra-slots.ts's
priority and riding the snapshot's infra.reason, the waiting one carrying a link to the issues page; with
maxParallel unreadable a note goes under the list. Read-only with no action buttons; the data follows the SSE
snapshot, no extra polling. -->
<section class="card" id="infra-card">
<div class="card-head"><h2>${label("执行槽位", "Execution slots")}</h2></div>
<div class="card-body">
<p class="lease" id="infra-reason" hidden></p>
<ul class="slots" id="infra-slots"></ul>
<p class="lease" id="infra-max-note" hidden></p>
<p class="lease t-warn" id="infra-over" hidden></p>
</div>
</section>
<!-- 「沙箱与服务」（#1121）的骨架：状态行放后端名与在跑交付数（或未知带原因），两张表分别列沙箱容器
（议题 / 状态 / 运行时长）与共享服务容器（名称 / 状态 / 健康），行体由 renderInfraEnv 用 DOM 画。数据不是
跟着 2 秒 SSE 走：进路由才按需请求 /api/infra，服务端缓存 10 秒；服务端已按 清洗 → 脱敏 → 截断（ADR 0020）
处理，这里只画 textContent。 / The sandboxes-and-services (#1121) skeleton: a status line for the backend name
and running-delivery count (or unknown with its reason), two tables listing the sandbox containers (issue /
status / runtime) and the shared service containers (name / status / health), their rows drawn as DOM by
renderInfraEnv. The data does not ride the 2-second SSE: entering the route fetches /api/infra on demand and the
server caches it for 10 seconds; the server has already applied sanitize → redact → clip (ADR 0020), so this
only draws textContent. 每张表上方有组标题（沙箱 / 共享服务），随表一起显隐。 / Each table carries a group title
above it (sandboxes / shared services), shown and hidden with its table. #1122 起末尾多一组「遗留 worktree」
（列表 id infra-stale-wt；组标题文案由 renderInfraEnv 从隐藏 span 取，所以这里不写死），读出错时改显原因行，
整组只提醒、没有任何删除按钮。非 Podman 后端只显状态行加「远端沙箱详情暂不显示」的提示（infra-env-remote，
#1114 决定：不调 podman、不调远端 API）。 / Since #1122 a trailing "leftover worktrees" group (list id
infra-stale-wt; the group title's copy comes from a hidden span via renderInfraEnv, so none is written here),
swapping to a reason line on a read error; the group only reminds and carries no delete button of any kind. A
non-Podman backend shows only the status line plus the "remote sandbox details are not shown yet" note
(infra-env-remote; #1114's decision: no podman calls, no remote API calls). -->
<section class="card" id="infra-env-card">
<div class="card-head"><h2>${label("沙箱与服务", "Sandboxes and services")}</h2></div>
<div class="card-body">
<p class="lease" id="infra-env-status"></p>
<p class="lease card-empty" id="infra-env-none" hidden></p>
<p class="lease card-empty" id="infra-env-remote" hidden></p>
<h3 class="infra-group" id="infra-sbx-title" hidden>${label("沙箱", "Sandboxes")}</h3>
<div class="table-scroll"><table id="infra-sbx-table" hidden></table></div>
<h3 class="infra-group" id="infra-svc-title" hidden>${label("共享服务", "Shared services")}</h3>
<div class="table-scroll"><table id="infra-svc-table" hidden></table></div>
<h3 class="infra-group" id="infra-wt-title" hidden></h3>
<p class="lease" id="infra-wt-error" hidden></p>
<ul class="infra-wt" id="infra-stale-wt" hidden></ul>
</div>
</section>
<!-- CI 卡片（#1126，#1115 第三片）的骨架：卡头是标题与「刷新」按钮（点一下带 ?refresh=1 重拉、拉取期间禁用），
卡体是 off 结论行、状态行（未知 / 空 PR 列表）、PR 表或 Runner 表（行体由 renderInfraCi 用 DOM 画，warn 行整行
标黄）、排队 job 行（GitLab）与提示行（列表可能不完整）。数据进路由才按需拉 /api/infra/ci——不进 2 秒 SSE、
服务端缓存 60 秒；warn 阈值、Runner 类型与「至少 N」都由服务端算好（ADR 0018：页面不放判断逻辑），文案全在
隐藏 span。 / The CI card's (#1126, #1115's third slice) skeleton: the card head carries the title and the
"refresh" button (one click re-pulls with ?refresh=1 and is disabled while fetching), the body an off verdict
line, a status line (unknown / an empty PR list), the PR or runner table (rows drawn as DOM by renderInfraCi,
warn rows flagged whole), the pending-jobs line (GitLab) and the note line (the list may be incomplete). Data is
fetched on demand only when entering the route via /api/infra/ci — never the 2-second SSE, the server caches it
for 60 seconds; the warn threshold, runner types and "at least N" are all computed server-side (ADR 0018: the
page holds no judgment logic), with all copy in hidden spans. -->
<section class="card" id="infra-ci-card">
<div class="card-head"><h2>${label("CI", "CI")}</h2><button type="button" class="btn-ghost" id="infra-ci-refresh">${label("刷新", "Refresh")}</button></div>
<div class="card-body">
<p class="lease" id="infra-ci-off" hidden></p>
<p class="lease" id="infra-ci-status" hidden></p>
<div class="table-scroll"><table id="infra-ci-table" hidden></table></div>
<p class="lease" id="infra-ci-pending" hidden></p>
<p class="lease" id="infra-ci-note" hidden></p>
</div>
</section>
</section>
<section data-route="settings" id="route-settings" hidden>
<h1>${label("设置", "Settings")}</h1>
<div class="empty" id="scope-empty" hidden>
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b>${label("设置数据拿不到", "The settings data is unavailable")}</b>
<p id="scope-empty-sub"></p>
</div>
<section class="card" id="scope-card" hidden>
<div class="card-head"><h2>${label("编辑范围", "Edit the scope")}</h2></div>
<div class="card-body">
<p class="lease">${label("勾选要做的议题：保存后写入 .sandcastle/only.txt，下一轮调度生效；手写注释原样保留。", "Tick the issues to work on: saving writes .sandcastle/only.txt and takes effect on the next scheduling round; hand-written comments are kept verbatim.")}</p>
<p class="lease" id="scope-state"></p>
<p class="dc-error" id="scope-stale" hidden></p>
<div id="scope-list"></div>
<p class="dc-error" id="scope-error" hidden></p>
<p class="card-foot"><button id="scope-save" type="button" disabled>${label("保存名单", "Save the list")}</button> <span class="lease" id="scope-none">${label("至少选一个议题；要不限范围请删除 only.txt。", "Tick at least one issue; to go unrestricted, delete only.txt.")}</span></p>
</div>
</section>
<!-- 通知目标卡片（#1060）：纯只读——一张表加一行空状态，没有 input / button；URL 与密钥的值按 §7 口径不出现，
只写变量名和「已设置 / 未设置」。表格与空状态由脚本按 /api/settings 的 notify 画。 / The notify-targets card
(#1060): purely read-only — one table plus one empty-state line, no input / button; per §7 the URL and secret
values never appear, only variable names and "set / unset". The table and the empty state are drawn by the script
from /api/settings's notify. -->
<section class="card" id="notify-card" hidden>
<div class="card-head"><h2>${label("通知", "Notifications")}</h2></div>
<div class="card-body">
<p class="lease">${label("推送目标只读展示：只列变量名和是否已设置，URL 与密钥的值不出现；要改就编辑 .sandcastle/sandcastle.config.ts 再重启。", "Push targets are read-only: variable names and whether each is set, that's all — URL and secret values never appear; to change them, edit .sandcastle/sandcastle.config.ts and restart.")}</p>
<div class="table-scroll"><table id="notify-table"></table></div>
<p class="lease" id="notify-empty" hidden>${label("未配置推送目标。", "No push targets are configured.")}</p>
</div>
</section>
</section>
</main>
</div>
<span id="l-online" hidden>${label("在线", "online")}</span>
<span id="l-offline" hidden>${label("控制器离线", "Controller offline")}</span>
<span id="l-otherHost" hidden>${label("在其他机器", "on another machine")}</span>
<span id="l-live" hidden>${label("实时", "Live")}</span>
<span id="l-reconnect" hidden>${label("重连中…", "Reconnecting…")}</span>
<span id="s-nolimit" hidden>${label("无限额", "No limit")}</span>
<span id="s-limited" hidden>${label("限额中", "Limited")}</span>
<span id="s-reset" hidden>${label("最早恢复", "lifts at")}</span>
<span id="th-auto" hidden>${label("主题：跟随系统", "Theme: system")}</span>
<span id="th-light" hidden>${label("主题：浅", "Theme: light")}</span>
<span id="th-dark" hidden>${label("主题：深", "Theme: dark")}</span>
<span id="h-up" hidden>${label("档案", "Profile")}</span>
<span id="h-uph" hidden>${label("阶段", "Phase")}</span>
<span id="h-ut" hidden>${label("今天（token）", "Today (tokens)")}</span>
<span id="h-uw" hidden>${label("7 天（token）", "7 days (tokens)")}</span>
<span id="h-lp" hidden>${label("档案", "Profile")}</span>
<span id="h-lu" hidden>${label("恢复时间", "Reset at")}</span>
<span id="h-la" hidden>${label("记录时间", "Recorded at")}</span>
<span id="h-ls" hidden>${label("状态", "Status")}</span>
<span id="h-lx" hidden>${label("操作", "Actions")}</span>
<span id="l-expired" hidden>${label("已到期", "expired")}</span>
<span id="l-waiting" hidden>${label("未到期", "waiting")}</span>
<span id="l-none" hidden>${label("无", "none")}</span>
<span id="a-cancel" hidden>${label("取消", "Cancel")}</span>
<span id="a-retry" hidden>${label("重试", "Retry")}</span>
<span id="a-resume" hidden>${label("恢复", "Resume")}</span>
<span id="a-clear" hidden>${label("清除", "Clear")}</span>
<span id="a-clearall" hidden>${label("清除全部", "Clear all")}</span>
<span id="a-confirm-cancel" hidden>${label("取消这张交付的当前尝试？", "Cancel this delivery's current attempt?")}</span>
<span id="a-confirm-clear" hidden>${label("清除这条限额记录？", "Clear this limit record?")}</span>
<span id="a-confirm-clearall" hidden>${label("清除全部限额记录？", "Clear all limit records?")}</span>
<span id="a-failed" hidden>${label("操作失败，稍后再试。", "The action failed; try again later.")}</span>
<span id="a-busy" hidden>${label("处理中…", "Working…")}</span>
<span id="n-btn" hidden>${label("开启通知", "Enable notifications")}</span>
<span id="n-title" hidden>${label("sandpipe：需要你处理", "sandpipe: needs you")}</span>
<span id="n-denied" hidden>${label("浏览器已拒绝通知，可在浏览器设置里开启","Notifications are blocked by the browser; enable them in the browser settings")}</span>
<span id="t-stuck" hidden>${label("卡住", "stuck")}</span>
<span id="t-prOpen" hidden>${label("等审 PR", "PR awaiting review")}</span>
<span id="t-needsTriage" hidden>${label("待分诊", "needs triage")}</span>
<span id="t-mainBroken" hidden>${label("main 坏了", "main broken")}</span>
<span id="t-fetched" hidden>${label("拉取于", "fetched at")}</span>
<span id="t-failed" hidden>${label("拉取失败，数据来自", "fetch failed; data from")}</span>
<span id="t-pending" hidden>${label("尚未拉取", "not fetched yet")}</span>
<span id="lbl-unknown" hidden>${label("未知", "Unknown")}</span>
<!-- 看板页（#1303）的文案：五列名与空状态说明、四个统计名、并发位置条的「空闲」、固定六步与「第 {n}/6 步」
进度、「其他阶段」和 PR 号；列归类与计数都是服务端算好的，这些 span 只放句子。 / The board page's (#1303)
copy: the five column names and empty-state notes, the four counter names, the slot bar's "idle", the fixed six
steps with the "step {n}/6" progress, the other-phase wording and the PR number; classification and counts are
computed server-side, these spans only hold the sentences. -->
<span id="bd-col-todo" hidden>${label("待开工", "To do")}</span>
<span id="bd-col-running" hidden>${label("在做", "In progress")}</span>
<span id="bd-col-stuck" hidden>${label("卡住", "Stuck")}</span>
<span id="bd-col-review" hidden>${label("待审", "In review")}</span>
<span id="bd-col-merged" hidden>${label("已合并", "Merged")}</span>
<span id="bd-empty-todo" hidden>${label("队列里没有等待开工的议题", "No issues waiting to start in the queue")}</span>
<span id="bd-empty-running" hidden>${label("现在没有进行中的交付", "No deliveries in progress")}</span>
<span id="bd-empty-stuck" hidden>${label("没有卡住等你处理的议题", "No issues stuck waiting on you")}</span>
<span id="bd-empty-review" hidden>${label("没有等你评审的 PR", "No PRs waiting for your review")}</span>
<span id="bd-empty-merged" hidden>${label("最近 24 小时没有合并", "Nothing merged in the last 24 hours")}</span>
<span id="bd-c-merged" hidden>${label("今日合并", "Merged today")}</span>
<span id="bd-c-running" hidden>${label("在做", "In progress")}</span>
<span id="bd-c-review" hidden>${label("待审", "In review")}</span>
<span id="bd-c-stuck" hidden>${label("卡住", "Stuck")}</span>
<span id="bd-idle" hidden>${label("空闲", "Idle")}</span>
<span id="bd-progress" hidden>${label("第 {n}/6 步", "Step {n}/6")}</span>
<span id="bd-step-prep" hidden>${label("准备", "Prep")}</span>
<span id="bd-step-implement" hidden>${label("实现", "Implement")}</span>
<span id="bd-step-verify" hidden>${label("验证", "Verify")}</span>
<span id="bd-step-review" hidden>${label("评审", "Review")}</span>
<span id="bd-step-gate" hidden>${label("门槛", "Gate")}</span>
<span id="bd-step-land" hidden>${label("落地", "Land")}</span>
<span id="bd-step-other" hidden>${label("其他阶段", "Other phase")}</span>
<span id="bd-pr" hidden>${label("PR #{n}", "PR #{n}")}</span>
<!-- #1304 的文案：卡住卡细节块「卡在 <泳道名>」的模板（#1370 起归类原因只由卡片状态行的红字写，这里不再带）、
问题 / 摘录前缀、到议题回答的链接文案；待开工卡的等 #n 与分隔符。 / #1304's copy: the stuck card's detail
template "stuck at <lane>" (from #1370 the category reason is written by the card's red status row alone, no
longer here), the question / excerpt prefixes, the answer-on-the-issue link text; the to-do card's waiting-on
and separator. -->
<span id="bd-why" hidden>${label("卡在 {s}", "stuck at {s}")}</span>
<span id="bd-question" hidden>${label("问题：", "Question: ")}</span>
<span id="bd-excerpt" hidden>${label("摘录：", "Excerpt: ")}</span>
<!-- #1377：卡住归类的 13 个短标签，中英各一列、按行排（取自终端文案 stuckCategory*，与页面语言无关，两列都带）。停评论
按控制器的语言写、归类标签按控制台页面的语言翻译，两边语言不同时摘录开头的前缀是另一种语言的写法——页面拿这两列把它
认出来。 / #1377: the 13 stuck-category labels, one column per language, one per line (taken from the terminal copy
stuckCategory*, independent of the page language — both columns ship). A stop comment is written in the
controller's language while the label is translated into the console page's; when the two differ the excerpt's
opening prefix is the other language's spelling, and the page recognizes it through these two columns. -->
<span id="bd-stuck-cats-zh" hidden>${escapeHtml(stuckCategoryLabels("zh").join("\n"))}</span>
<span id="bd-stuck-cats-en" hidden>${escapeHtml(stuckCategoryLabels("en").join("\n"))}</span>
<span id="bd-answer" hidden>${label("到议题上回答", "Answer on the issue")}</span>
<!-- 待拍板卡（mode: "decide"）归类认不出时的原因兜底，免得误写成「出错停下」（#1304 浏览器验收打回）。 / The
reason fallback for a decide card with no recognized category, so it no longer misreads as "stopped on error"
(#1304 browser verify bounce). -->
<span id="bd-decide" hidden>${label("等人拍板", "awaiting a decision")}</span>
<span id="bd-blocker" hidden>${label("等 #{n}", "waiting on #{n}")}</span>
<span id="bd-sep" hidden>${label("、", ", ")}</span>
<!-- #1305 的文案：CI 四档徽标（失败 / 运行中 / 通过 / 无检查）与「CI 未知」（查不了检查、拉取失败时，绝不
默认算通过）、「在 GitHub / GitLab 打开」外链（平台照 prHref 路径形状判断）、评审摘要与留 PR 原因前缀。 /
#1305's copy: the four CI tier badges (failing / running / passed / no checks) plus "CI unknown" (an
unqueryable PR or a failed fetch — never a default pass), the "open on GitHub / GitLab" links (the platform
judged from the prHref path shape), and the review-summary / left-PR prefixes. -->
<span id="bd-ci-fail" hidden>${label("CI 失败", "CI failing")}</span>
<span id="bd-ci-run" hidden>${label("CI 运行中", "CI running")}</span>
<span id="bd-ci-pass" hidden>${label("CI 通过", "CI passed")}</span>
<span id="bd-ci-none" hidden>${label("无检查", "No checks")}</span>
<span id="bd-ci-unknown" hidden>${label("CI 未知", "CI unknown")}</span>
<!-- #1344：待审卡状态行用的三档短文案（带图标字符），照 boardCiTier 画出；unknown 档仍写上面的「CI 未知」，
none 档整段省略。 / #1344: the three short per-tier texts (with their mark characters) for the review card's
status row, drawn per boardCiTier; the unknown tier still writes the "CI unknown" above, and the none tier
omits the whole segment. -->
<span id="bd-ci-pass-s" hidden>${label("✓ 检查通过", "✓ checks passed")}</span>
<span id="bd-ci-fail-s" hidden>${label("✗ 失败", "✗ failing")}</span>
<span id="bd-ci-run-s" hidden>${label("◌ 进行中", "◌ running")}</span>
<span id="bd-open-github" hidden>${label("在 GitHub 打开", "Open on GitHub")}</span>
<span id="bd-open-gitlab" hidden>${label("在 GitLab 打开", "Open on GitLab")}</span>
<span id="bd-review-sum" hidden>${label("评审：", "Review: ")}</span>
<span id="bd-left" hidden>${label("留 PR：", "Left PR: ")}</span>
<!-- #1349：autoMergeOff 原因码的映射文案，按终端语言定好藏在页面里，boardLeftText 按码取。 / #1349: the autoMergeOff code's mapped text, decided in the terminal language and hidden in the page for boardLeftText to pick by the code. -->
<span id="bd-left-automerge" hidden>${label("autoMerge 关着，留给人合并", "autoMerge off, left to a human merge")}</span>
<!-- #1350：标题取不到时（议题只在 merges / 队列里、没带标题）卡片标题的回退文案，藏在页面里 boardCard 取。
/ #1350: the fallback copy for a card whose title couldn't be fetched (the issue lives only in merges / the
queue, carrying none), hidden in the page for boardCard to pick. -->
<span id="bd-no-title" hidden>${label("（标题未取到）", "(title unavailable)")}</span>
<!-- 看板规则卡（#1342，父票 #1307）的文案：卡标题、五句白话规则模板（humanMerge 的 {label} 与 parallel 的
{n} 由调用处整串替换；protected 的路径不进句子，逐条进 li 里的子列表）、失败提示与说明小字，以及 #1366
受保护路径条目旁的小号「正则」标记（条目去掉 ^ $ 之后还带正则元字符时才画）。失败提示与说明小字的 span 带
-text 后缀——同名可见节点先出现，getElementById 会取到它。 / The board rules card's (#1342, parent #1307)
copy: the card title, the five plain-language templates ({label} of humanMerge and {n} of parallel swapped whole
at the call site; protected's paths never enter the sentence, they go one per item into the li's sub-list), the
failure note, the small print, and #1366's small "regex" mark beside a protected-path entry (drawn only when
the entry keeps regex metacharacters after ^ and $ drop). The failure / note spans carry the -text suffix — the
like-named visible nodes come first and getElementById would pick them. -->
<span id="bd-rules-h" hidden>${label("放行规则", "Merge rules")}</span>
<span id="bd-rule-protected" hidden>${label("受保护路径（这些文件的改动要人看过）：", "Protected paths (changes to these files need a human review):")}</span>
<span id="bd-rule-humanmerge" hidden>${label("带 {label} 标签的 PR 要人合并", "PRs carrying the {label} label need a human merge")}</span>
<span id="bd-rule-browser" hidden>${label("页面改动要过浏览器验收", "Page changes go through browser acceptance")}</span>
<span id="bd-rule-parallel" hidden>${label("最多同时 {n} 张票", "At most {n} tickets at once")}</span>
<span id="bd-rule-onepr" hidden>${label("每张票一个 PR", "One PR per ticket")}</span>
<span id="bd-rule-regex" hidden>${label("正则", "regex")}</span>
<span id="bd-rules-fail-text" hidden>${label("规则读取失败", "Failed to read the rules")}</span>
<span id="bd-rules-note-text" hidden>${label("控制台每次刷新重读配置，正在跑的控制进程要重启才用新配置。", "The console re-reads the config on every refresh; a running controller picks up new settings only after a restart.")}</span>
<!-- 并发位置展开日志（#1343，父票 #1307）的文案：展开 / 收起（summary 尾部的提示词）、日志还没有输出与
日志读取失败（读取失败绝不冒充空日志，fail-closed）。位置条的可见节点（details / summary / pre）都不带
id，与这里的隐藏 span 不会撞名。 / The running slot's log expansion (#1343, parent #1307) copy: expand /
collapse (the hint at the summary's tail), "no output yet" and "failed to read" (a failed read never poses as an
empty log, fail-closed). The slot bar's visible nodes (details / summary / pre) carry no ids at all, so nothing
here collides with them. -->
<span id="bd-slot-expand" hidden>${label("展开日志", "Expand log")}</span>
<span id="bd-slot-collapse" hidden>${label("收起", "Collapse")}</span>
<span id="bd-slot-empty" hidden>${label("日志还没有输出", "The log has no output yet")}</span>
<span id="bd-slot-fail" hidden>${label("日志读取失败", "Failed to read the log")}</span>
<!-- 项目经验规则区块（#1331）的文案：区块标题、两组标题与空状态、四个操作按钮、四个确认句、超长与两种读
失败提示、次数模板（{n} 调用处整串替换；次数为 1 另取单数句）、候选行下的提示（#1399：候选文本出自 agent 输出）与
修改后采纳弹窗的标题 / 说明 / 保存。span 的 id 不能和可见节点重名（getElementById 取先出现的那个），所以两组标题、
超长提示与弹窗两句用 -title / -text 后缀。 / The project-lessons section's (#1331) copy: the section title, the
two groups' headings and empty states, the four action buttons, the four confirm sentences, the over-limit and two
read-failure notes, the count template ({n} swapped whole at the call site; a count of 1 takes its own singular
line), the hint under each candidate row (#1399: the text comes from agent output) and the edit dialog's title /
explanation / save. A span's id must not repeat a visible node's (getElementById returns whichever comes first),
hence the -title / -text suffixes on the group headings, the over-limit note and the dialog's two lines. -->
<span id="lx-title" hidden>${label("项目经验规则", "Project lessons")}</span>
<span id="lx-pending-title" hidden>${label("待批准的候选", "Candidates pending approval")}</span>
<span id="lx-rules-title" hidden>${label("已生效规则", "Effective rules")}</span>
<span id="lx-pending-empty" hidden>${label("没有待批准的候选。", "No candidates waiting for approval.")}</span>
<span id="lx-rules-empty" hidden>${label("还没有已生效规则。", "No effective rules yet.")}</span>
<span id="lx-adopt" hidden>${label("采纳", "Adopt")}</span>
<span id="lx-adopt-edit" hidden>${label("修改后采纳", "Adopt as edited")}</span>
<span id="lx-reject" hidden>${label("驳回", "Reject")}</span>
<span id="lx-delete" hidden>${label("删除", "Delete")}</span>
<span id="lx-confirm-adopt" hidden>${label("将把这条候选写进 .sandcastle/lessons.md 作为项目经验规则。确定采纳吗？", "This writes the candidate into .sandcastle/lessons.md as a project lesson. Adopt it?")}</span>
<span id="lx-confirm-edit" hidden>${label("将把改过的文本写进 .sandcastle/lessons.md，候选保留原文。确定采纳吗？", "This writes the edited text into .sandcastle/lessons.md; the candidate keeps its original. Adopt it?")}</span>
<span id="lx-confirm-reject" hidden>${label("将驳回这条候选，同一类失败以后不再提出。确定驳回吗？", "This rejects the candidate; this failure class will not be proposed again. Reject it?")}</span>
<span id="lx-confirm-delete" hidden>${label("将从 .sandcastle/lessons.md 删掉这条规则，候选改回驳回。确定删除吗？", "This removes the rule from .sandcastle/lessons.md and flips the candidate back to rejected. Delete it?")}</span>
<span id="lx-over-text" hidden>${label("规则总长超过上限，已截断，请精简。", "The rules are over the length cap and were truncated — trim them down.")}</span>
<span id="lx-err-corrupt" hidden>${label("经验规则文件读不出结构，暂不显示；先手工修好 .sandcastle 下的两份文件再操作。", "The lessons files are unreadable as a structure; nothing is shown for now — fix the two files under .sandcastle by hand first.")}</span>
<span id="lx-err-unreadable" hidden>${label("经验规则文件读不了，暂不显示。", "The lessons files can't be read; nothing is shown for now.")}</span>
<span id="lx-count" hidden>${label("出现 {n} 次", "seen {n} times")}</span>
<span id="lx-count-one" hidden>${label("出现 1 次", "seen once")}</span>
<span id="lx-agent-text" hidden>${label("文本来自 agent 输出，建议改写后再采纳", "Text comes from agent output — consider editing before adopting")}</span>
<span id="lx-dlg-title" hidden>${label("修改后采纳", "Adopt as edited")}</span>
<span id="lx-dlg-cons-text" hidden>${label("保存会把文本框里的内容写进 .sandcastle/lessons.md，作为以后会话的项目经验规则。", "Saving writes the textbox's content into .sandcastle/lessons.md as a project lesson for coming sessions.")}</span>
<span id="lx-dlg-save-text" hidden>${label("保存", "Save")}</span>
<!-- 工厂页（#1322）的文案：卡上五个计数名、控制器三态、三种错误说明、启动命令、空登记说明的标题与正文（#1409：标题一句、
正文讲怎么加别的项目）、登记文件读不了、加载失败，以及待审 / 卡住的附属文字（#1380）：过期卡的数据时间、卡住票列表的
标题行、没有原因时的「原因未知」，和「打开控制台」链接与登录提示（#1382）；当前项目没登记的卡上的「当前项目 · 未登记」
标记与登记命令（#1409）。
/ The factory page's (#1322) copy: the five count names on the cards, the controller's three states, the three error
notes, the launch command, the empty-registry note's title and body (#1409: a one-line title, a body on adding
another project), the unreadable registry and the load failure, plus the review / stuck side texts (#1380): the
stale card's data time, the stuck list's heading and "reason unknown", and the "open console" link with its
sign-in hint (#1382); the "current project · not registered" tag and the registration command on an unregistered
current project's card (#1409). -->
<span id="fc-c-running" hidden>${label("在做", "In progress")}</span>
<span id="fc-c-merged" hidden>${label("今日合并", "Merged today")}</span>
<span id="fc-c-review" hidden>${label("待审", "In review")}</span>
<span id="fc-c-stuck" hidden>${label("卡住", "Stuck")}</span>
<span id="fc-c-revert" hidden>${label("回滚率 30 天", "Revert rate (30d)")}</span>
<span id="fc-on" hidden>${label("在跑", "Running")}</span>
<span id="fc-off" hidden>${label("未在跑", "Not running")}</span>
<span id="fc-other" hidden>${label("在别的机器", "On another host")}</span>
<span id="fc-err-missing" hidden>${label("路径不存在", "Path not found")}</span>
<span id="fc-err-notProject" hidden>${label("不是 sandpipe 项目", "Not a sandpipe project")}</span>
<span id="fc-err-broken" hidden>${label("状态文件损坏", "State files broken")}</span>
<span id="fc-cmd" hidden>${label("cd {p} && sandpipe ui", "cd {p} && sandpipe ui")}</span>
<span id="fc-unreg" hidden>${label("当前项目 · 未登记", "Current project · not registered")}</span>
<span id="fc-reg-cmd" hidden>${label("sandpipe projects add {p}", "sandpipe projects add {p}")}</span>
<span id="fc-empty-guide" hidden>${label("工厂页汇总本机多个项目的进度", "The factory page sums up progress across several projects on this machine")}</span>
<span id="fc-empty-note" hidden>${label("要加其他项目，运行 sandpipe projects add <路径>。只有一个项目不用登记，登记与否不影响流水线。登记信息只保存在本机。", "To add another project, run sandpipe projects add <path>. A single project needs no registration, and registering never affects the pipeline. The registry is saved on this machine only.")}</span>
<span id="fc-regfail" hidden>${label("登记文件读不出来", "Can't read the project registry")}</span>
<span id="fc-fail-msg" hidden>${label("工厂数据加载失败，稍后再试。", "Factory data failed to load; try again later.")}</span>
<span id="fc-as-of" hidden>${label("数据时间", "Data as of")}</span>
<span id="fc-no-reason" hidden>${label("原因未知", "Reason unknown")}</span>
<span id="fc-stuck-list" hidden>${label("卡住的票", "Stuck tickets")}</span>
<span id="fc-more" hidden>${label("还有 {n} 张", "{n} more")}</span>
<span id="fc-open" hidden>${label("打开控制台", "Open console")}</span>
<span id="fc-open-hint" hidden>${label("用该控制台终端打印的带 token 链接登录", "Sign in with the token link printed in that console's terminal")}</span>
<!-- 收件箱（#1007）的文案：类别徽章、主按钮、菜单项、等待与播报前缀、三种空状态原因，都由服务端按终端语言定好。 / The inbox's (#1007) copy: the level badges, the primary button, the menu items, the wait and announcement prefixes and the three empty-state reasons, all decided server-side in the terminal language. -->
<span id="ib-act" hidden>${label("需要动作", "Needs action")}</span>
<span id="ib-rem" hidden>${label("提醒", "Reminder")}</span>
<span id="ib-overdue" hidden>${label("已超时", "Overdue")}</span>
<span id="ib-open" hidden>${label("打开议题", "Open issue")}</span>
<span id="ib-openpr" hidden>${label("打开 PR", "Open PR")}</span>
<span id="ib-copy" hidden>${label("复制议题号", "Copy issue number")}</span>
<span id="ib-markread" hidden>${label("标为已读", "Mark read")}</span>
<span id="ib-markunread" hidden>${label("标为未读", "Mark unread")}</span>
<span id="ib-more" hidden>${label("更多操作", "More actions")}</span>
<span id="ib-wait" hidden>${label("已等", "waited")}</span>
<span id="ib-live-pre" hidden>${label("新事项：", "New item: ")}</span>
<span id="ib-live-wait" hidden>${label("，已等", ", waited")}</span>
<span id="ib-pr-issue" hidden>${label("（议题 #{n}）", " (issue #{n}) ")}</span>
<span id="ib-pr-noid" hidden>${label("议题 #{n} 等审 PR", "Issue #{n} awaiting PR review")}</span>
<!-- #1220：出错停下的卡住行的句子括注（左右括号中英各一套）与没归到类时的短标签。 / #1220: an error-stopped
stuck row's sentence note (both parentheses, one set per language) and the short label for an unclassified row. -->
<span id="ib-st-cat-pre" hidden>${label("（", " (")}</span>
<span id="ib-st-cat-post" hidden>${label("）", ")")}</span>
<span id="ib-st-error" hidden>${label("出错停下", "stopped on error")}</span>
<span id="ib-empty-none" hidden>${label("现在没有等人处理的事：议题卡住、PR 等审或 main 坏了时会出现在这里。", "Nothing is waiting on you: stuck tickets, PRs awaiting review or a broken main will show up here.")}</span>
<span id="ib-empty-pending" hidden>${label("待办还没拉取过：等下一次拉取（每 2 分钟），或刷新页面。", "The to-do hasn't been fetched yet: wait for the next pull (every 2 minutes) or reload the page.")}</span>
<span id="ib-empty-nodata" hidden>${label("还没有待办数据：控制台没带待办面板，用 sandpipe ui 启动后再看。", "No to-do data yet: the console runs without a to-do panel; start it with sandpipe ui and come back.")}</span>
<!-- 人工决定弹窗（#1008，ADR 0020）的文案：标题带 {n} 占位（脚本换成议题号）、后果预览句、已提交按钮、
确认 toast；decfmt / textfmt 是决定评论的两条模板——decisionCommentBody 的默认是 messages() 而它默认 zh
（控制台不读项目语言），所以这两条永远停留评论语言，预览才和将要发表的正文一字不差。占位都整串换、只用
split().join()。#1220 再加四条：「卡在：<阶段>，已等 <时长>」模板（{s} / {d} 占位）、阶段未知兜底、原因摘录档
的 GitHub 链接文字与取不到评论时的固定兜底句。 / The decide dialog's (#1008, ADR 0020) copy: the title carries an
{n} placeholder (the script swaps in the issue number), the consequence sentence, the submitted button and the
confirmation toast; decfmt / textfmt are the two decision-comment templates — decisionCommentBody's default is
messages(), which defaults to zh (the console never reads the project language), so both stay in the comment
language and the preview matches the body to be posted character for character. Placeholders are swapped whole,
split().join() only. #1220 adds four more: the "Stuck at {s}, waited {d}" template, the unknown-stage fallback,
the excerpt tier's GitHub link text and the fixed fallback for when no comment could be read. -->
<span id="dc-title" hidden>${label("为议题 {n} 做决定", "Decide issue {n}")}</span>
<span id="dc-open" hidden>${label("做决定", "Decide")}</span>
<span id="dc-write" hidden>${label("自己写", "Write my own")}</span>
<span id="dc-consfmt" hidden>${label("将在 GitHub #{n} 发表评论『{c}』并摘掉 stuck、ready-for-human 标签，议题回到队列。", "Will post “{c}” on #{n} and remove the stuck / ready-for-human labels; the issue returns to the queue.")}</span>
<span id="dc-submitted" hidden>${label("⟳ 已提交，等待控制器处理", "⟳ Submitted; waiting for the controller")}</span>
<span id="dc-toast" hidden>${label("#{n} 已回到队列（快照已确认）", "#{n} is back in the queue (snapshot confirmed)")}</span>
<span id="dc-stage-fmt" hidden>${label("卡在：{s}，已等 {d}", "Stuck at {s}, waited {d}")}</span>
<span id="dc-waited-fmt" hidden>${label("已等 {d}", "Waited {d}")}</span>
<span id="dc-reason-link" hidden>${label("在 GitHub 查看完整评论", "View the full comment on GitHub")}</span>
<span id="dc-reason-fallback" hidden>${label("没取到卡住评论，请到议题上查看。", "No stuck comment could be read; check the issue on GitHub.")}</span>
<span id="dc-decfmt" hidden>${escapeHtml(messages().decideOption("{c}"))}</span>
<span id="dc-textfmt" hidden>${escapeHtml(messages().decideText("{c}"))}</span>
<!-- 暂停 / 恢复议题弹窗（#1057，ADR 0020）的文案：标题按方向各一段（带 {n} 占位，评审意见 6：单写「暂停 /
恢复议题」看不出这次是哪个动作）、暂停 / 恢复两个后果说明（{n} 占位）、「同时取消当前运行」勾选框、两个确认
toast；ib-pause / ib-resume 同时用作 ⋯ 菜单、详情页按钮和弹窗确认按钮的文字。占位都整串换、只用 split().join()。
/ The pause / resume dialog's (#1057, ADR 0020) copy: one title per direction ({n} placeholder, review note 6: a
single "pause / resume issue" cannot tell which action this is), the two consequence sentences (pause / resume,
{n} placeholders), the "also cancel the current run" checkbox and the two confirmation toasts; ib-pause /
ib-resume double as the ⋯ menu's, the detail page button's and the dialog confirm button's text. Placeholders are
swapped whole, split().join() only. -->
<span id="pa-title-pause" hidden>${label("暂停议题 {n}", "Pause issue {n}")}</span>
<span id="pa-title-resume" hidden>${label("恢复议题 {n}", "Resume issue {n}")}</span>
<span id="ib-pause" hidden>${label("暂停议题", "Pause issue")}</span>
<span id="ib-resume" hidden>${label("恢复议题", "Resume issue")}</span>
<span id="pa-cons-pause" hidden>${label("确认后会摘掉议题 #{n} 的人工选中标签：它不再被领取，也会从 pr-open / 等主分支的候选里消失。", "Confirming removes issue #{n}'s human-picked label: it stops being picked up and disappears from the pr-open / awaiting-main candidates.")}</span>
<span id="pa-cons-resume" hidden>${label("确认后会把人工选中标签加回议题 #{n}：它恢复被领取。", "Confirming adds the human-picked label back to issue #{n}; it can be picked up again.")}</span>
<span id="pa-run" hidden>${label("同时取消当前运行", "Also cancel the current run")}</span>
<span id="pa-toast-pause" hidden>${label("#{n} 已暂停", "#{n} paused")}</span>
<span id="pa-toast-resume" hidden>${label("#{n} 已恢复", "#{n} resumed")}</span>
<!-- 放行受保护 PR 弹窗（#1059，ADR 0018 / 0020）的文案：标题带 {n}（PR 号）占位、⋯ 菜单项、后果说明（{n}=PR
号、{i}=议题号，写明打放行标签的是议题本体、只放行指引 Protected 列的路径、合并条件不变）、输入提示与确认
toast。标签名 sandcastle:allow-protected 照 decide 弹窗写 stuck / ready-for-human 的先例直接落在文案里。占位
都整串换、只用 split().join()。 / The allow-protected-PR dialog's (#1059, ADR 0018 / 0020) copy: a title with an
{n} (PR number) placeholder, the ⋯ menu item, the consequence sentence ({n} = PR number, {i} = issue number — it
says the label lands on the issue itself, only the guide's Protected paths are allowed, merge conditions are
unchanged), the input hint and the confirmation toast. The label name sandcastle:allow-protected sits in the copy
directly, the decide dialog's precedent for naming stuck / ready-for-human. Placeholders are swapped whole,
split().join() only. -->
<span id="ap-title" hidden>${label("放行受保护 PR {n}", "Allow protected PR {n}")}</span>
<span id="ib-allow" hidden>${label("放行受保护 PR", "Allow protected PR")}</span>
<span id="ap-cons" hidden>${label("只对挡在受保护路径上的 PR 有用：确认后会给这条 PR 关联的议题 #{i} 打上放行标签（sandcastle:allow-protected），只放行该议题实现指引「- **Protected**」列出的路径，并给 PR #{n} 留一条「经控制台放行」评论。不会自动合并，也不会立刻重新过门槛，合并条件不变。", "Only useful for a PR held up by protected paths: confirming adds the allow label (sandcastle:allow-protected) to this PR's linked issue #{i}, which allows only the paths listed under “- **Protected**” in that issue's implementation guide, and posts an “allowed via console” comment on PR #{n}. Nothing auto-merges and the gates don't re-run right away; merge conditions are unchanged.")}</span>
<span id="ap-pr-label" hidden>${label("输入这条 PR 的号码以确认：", "Type this PR's number to confirm: ")}</span>
<span id="ap-toast" hidden>${label("已放行 PR #{n}", "PR #{n} allowed")}</span>
<!-- 放行范围（#1059 评审意见 2）的文案：加载说明、议题链接（{i} = 议题号）、路径标题、超出条数（{n} = 条数）。
路径列表本体是脚本 createElement 的 <li>，不经过文案。 / The allow scope's (#1059 review note 2) copy: the
loading note, the issue link ({i} = issue number), the paths heading and the overflow count ({n} = how many). The
path list itself is script-built <li> elements, never through copy. -->
<span id="ap-scope-loading" hidden>${label("正在读取放行范围…", "Reading the allow scope…")}</span>
<span id="ap-issue-link" hidden>${label("议题 #{i}", "Issue #{i}")}</span>
<span id="ap-paths-head" hidden>${label("该议题指引声明可放行的路径：", "Paths the issue's guide allows:")}</span>
<span id="ap-paths-more" hidden>${label("…还有 {n} 条", "…and {n} more")}</span>
<!-- 设置页（#1058）的文案：后果说明两句（第二次起只取第一句）、过期提示、差异两行（冒号在 span 里，
列表由脚本拼在后面）、保存成功 toast；无 {n} 占位。 / The settings page's (#1058) copy: the two consequence
sentences (from the second save on only the first is used), the stale note, the two diff lines (the colon lives in
the span, the script appends the list) and the saved toast; no {n} placeholders. -->
<span id="sc-title" hidden>${label("保存指定议题名单？", "Save the ticket list?")}</span>
<span id="sc-cons" hidden>${label("将原子写入 .sandcastle/only.txt，下一轮调度生效。正在跑的议题不受影响。", "Writes .sandcastle/only.txt atomically; it applies on the next scheduling pass. Running issues are unaffected. ")}</span>
<span id="sc-cons-new" hidden>${label("之前没有 only.txt，新建后会顶替 SANDCASTLE_ONLY 环境变量。", "There is no only.txt yet; once created it replaces the SANDCASTLE_ONLY environment variable.")}</span>
<span id="sc-stale" hidden>${label("名单里这些议题已经不在开着的议题里，保存后会去掉：", "These numbers in the list are no longer open issues and will be dropped on save: ")}</span>
<span id="sc-diff-add" hidden>${label("将写入：", "Will write: ")}</span>
<span id="sc-diff-drop" hidden>${label("将从名单去掉：", "Will drop from the list: ")}</span>
<span id="sc-toast" hidden>${label("已写入 .sandcastle/only.txt，下一轮生效", "Written to .sandcastle/only.txt; it applies next pass")}</span>
<span id="sc-state-file" hidden>${label("当前名单（only.txt）：", "The current list (only.txt): ")}</span>
<span id="sc-state-file-empty" hidden>${label("当前不限范围：only.txt 里没有议题号。", "Currently unrestricted: only.txt holds no issue numbers.")}</span>
<span id="sc-state-env" hidden>${label("当前按环境变量 SANDCASTLE_ONLY：", "Currently following the SANDCASTLE_ONLY environment variable: ")}</span>
<span id="sc-state-env-broken" hidden>${label("环境变量 SANDCASTLE_ONLY 里的名字认不出：先在终端修正它，或在这里保存一份名单接手。", "The SANDCASTLE_ONLY environment variable holds names that cannot be parsed: fix it in your terminal first, or save a list here to take over.")}</span>
<span id="sc-state-none" hidden>${label("当前不限范围（没有 only.txt）。", "Currently unrestricted (no only.txt).")}</span>
<span id="sc-narrow" hidden>${label("这次保存会从不限范围收窄为 {N} 个议题。", "This save narrows the scope from unrestricted to {N} issues.")}</span>
<span id="sc-narrow-one" hidden>${label("这次保存会从不限范围收窄为 1 个议题。", "This save narrows the scope from unrestricted to 1 issue.")}</span>
<!-- 一句话派活（#1310）的动态文案：空句就地报错（与服务端空句文案一致）、请求失败兜底、预览弹窗标题、
结果行（{n} 议题号占位）、议题链接文字（不提平台——GitHub 与 GitLab 都走这里）、不限范围附注与创建中提示。占位整串换、只用 split().join()。
#1358：取消钮成功后改写的「关闭」与重开预览时恢复的「取消」（可见按钮 #dp-cancel 的初始文字不经过这里）。
/ One-line dispatch's (#1310) dynamic copy: the inline empty-sentence error (the server's own wording), the
request-failure fallback, the preview dialog's heading, the result line ({n} = issue number), the issue link
text (platform-neutral — GitHub and GitLab both land here), the unrestricted note and the in-flight hint. Placeholders swapped whole, split().join() only.
#1358: the "Close" the cancel button is rewritten to after a success and the "Cancel" a reopened preview restores (the visible #dp-cancel button's initial text never passes through here). -->
<span id="dp-empty" hidden>${label("一句话是空的，写点要做什么再派。", "The sentence is empty; write what should be done before dispatching.")}</span>
<span id="dp-failed" hidden>${label("请求失败，稍后再试。", "The request failed; try again later.")}</span>
<span id="dp-title" hidden>${label("派活预览", "Dispatch preview")}</span>
<span id="dp-labels-head" hidden>${label("标签：", "Labels: ")}</span>
<span id="dp-result-fmt" hidden>${label("已创建议题 #{n}", "Issue #{n} created")}</span>
<span id="dp-view" hidden>${label("打开议题", "Open issue")}</span>
<span id="dp-unrestricted" hidden>${label("当前不限范围，only.txt 保持未写。", "The scope is currently unlimited and only.txt stays unwritten.")}</span>
<span id="dp-maybe-created" hidden>${label("议题可能已创建，请到 forge 上查看，不要再次确认。", "The issue may already exist; check the forge instead of confirming again.")}</span>
<span id="dp-close-lbl" hidden>${label("关闭", "Close")}</span>
<span id="dp-cancel-lbl" hidden>${label("取消", "Cancel")}</span>
<!-- 通知目标表（#1060）的文案：四列表头、状态格的「已设置 / 未设置」、签名密钥注明（{e} 整串换）。
/ The notify-targets table's (#1060) copy: the four column headers, the status cell's "set / unset" and the
signing-secret note ({e} swapped whole). -->
<span id="nt-format" hidden>${label("格式", "Format")}</span>
<span id="nt-env" hidden>${label("URL 变量", "URL variable")}</span>
<span id="nt-level" hidden>${label("最低级别", "Minimum level")}</span>
<span id="nt-state" hidden>${label("是否已设置", "Set?")}</span>
<span id="nt-set" hidden>${label("已设置", "set")}</span>
<span id="nt-unset" hidden>${label("未设置", "unset")}</span>
<span id="nt-secret-set" hidden>${label("；签名密钥 {e}：已设置", "; signing secret {e}: set")}</span>
<span id="nt-secret-unset" hidden>${label("；签名密钥 {e}：未设置", "; signing secret {e}: unset")}</span>
<!-- 依赖图页（#1067）的文案：下拉「全部」、整图 aria（三个片段拼接，n 与 m 各自判英文单复数，#1208）、四列表头、
两个空状态原因、五态文字、拉取时刻两态（评审 #1084：成功「拉取于」、失败「上次成功」——失败时 fetchedAt 保留
上次成功时刻）。 / The deps page's (#1067) copy: the dropdown's "all", the whole-figure aria (three fragments
joined; n and m each judge their own English plural, #1208), the four column headers, the two empty-state
reasons, the five state names, and both fetchedAt states (review #1084: "Fetched at" on success, "Last succeeded
at" on failure — fetchedAt keeps the last success's moment through one). -->
<span id="dp-all" hidden>${label("全部", "All")}</span>
<span id="dp-aria-pre" hidden>${label("依赖图：", "Dependency graph: ")}</span>
<span id="dp-aria-n" hidden>${label("{n} 个议题", "{n} issues")}</span>
<span id="dp-aria-n-one" hidden>${label("{n} 个议题", "{n} issue")}</span>
<span id="dp-aria-m" hidden>${label("，{m} 条依赖", ", {m} dependencies")}</span>
<span id="dp-aria-m-one" hidden>${label("，{m} 条依赖", ", {m} dependency")}</span>
<span id="dp-h-issue" hidden>${label("议题", "Issue")}</span>
<span id="dp-h-state" hidden>${label("状态", "Status")}</span>
<span id="dp-h-blocked" hidden>${label("被谁挡", "Blocked by")}</span>
<span id="dp-h-parent" hidden>${label("父议题", "Parent")}</span>
<span id="dp-empty-pending" hidden>${label("尚未拉取：依赖面板还没完成第一次拉取（每 2 分钟一次），稍等或刷新页面。", "Not fetched yet: the deps panel hasn't finished its first pull (every 2 minutes) — wait a moment or reload.")}</span>
<span id="dp-empty-open" hidden>${label("范围内没有开着的议题：检查 SANDCASTLE_SCOPE 与议题上的 Sandcastle 标签，等下一轮拉取。", "No open issues in scope: check SANDCASTLE_SCOPE and the Sandcastle label on the issues, then wait for the next pull.")}</span>
<span id="dp-st-action" hidden>${label("需要动作", "Needs action")}</span>
<span id="dp-st-review" hidden>${label("等审 PR", "PR awaiting review")}</span>
<span id="dp-st-running" hidden>${label("运行中", "Running")}</span>
<span id="dp-st-blocked" hidden>${label("被挡住", "Blocked")}</span>
<span id="dp-st-queued" hidden>${label("排队", "Queued")}</span>
<span id="dp-fetched" hidden>${label("拉取于 {t}", "Fetched at {t}")}</span>
<span id="dp-fetched-fail" hidden>${label("上次成功 {t}", "Last succeeded at {t}")}</span>
<!-- 趋势页（#1034）的文案（五张卡的名字直接写在骨架里）：计数单位两态、比率卡的百分号、环比「较前 {n} 天」、
比率卡环比的百分点单位、五类失败名、两图的整图 aria（迷你走势线装饰性 aria-hidden，不配文案）、结论句模板（{c} 类别 / {p} 百分比整串换）、
空状态两个标题与两种原因、加载中提示、环比 sr-only 的变好 / 变差、环比方向三档与完整句模板（#1112）、无前期数据（#1156）、不满一周注记（括号随语言）、数据表四列表头。
分类颜色 --chart-1…5 的顺序固定为门槛 / 审查 / 限额 / 断连 / 其他（§5）。 / The trends page's (#1034) copy (the five cards' names sit
in the skeleton itself): the two count units, the ratio cards' percent sign, the "vs previous {n} days" delta tail,
the ratio deltas' percentage-point unit, the five failure-cause names, both figures' whole-figure aria
(the sparklines are decorative aria-hidden and carry no copy), the verdict template
({c} category / {p} percent swapped whole), both empty-state titles and reasons, the loading note, the delta's
sr-only better / worse, the delta's three direction words and the full-sentence templates (#1112), the no-prior-data
word (#1156), the partial-week note (parentheses follow the language) and the tables' four headers. The --chart-1…5 color order is fixed as
gate / review / limit / transient / other (§5). -->
<span id="tr-u-count" hidden>${label("个", "")}</span>
<span id="tr-u-issues" hidden>${label("个", "")}</span>
<span id="tr-u-pct" hidden>${label("%", "%")}</span>
<span id="tr-u-pt" hidden>${label("个百分点", "pt")}</span>
<span id="tr-ctx" hidden>${label("较前 {n} 天", "vs previous {n} days")}</span>
<span id="tr-cat-gate" hidden>${label("门槛", "Gate")}</span>
<span id="tr-cat-review" hidden>${label("审查", "Review")}</span>
<span id="tr-cat-limit" hidden>${label("限额", "Limit")}</span>
<span id="tr-cat-transient" hidden>${label("断连", "Transient")}</span>
<span id="tr-cat-other" hidden>${label("其他", "Other")}</span>
<span id="tr-daily-aria" hidden>${label("近 {n} 天每日合并的 PR 与异常事件折线图，数据表见下", "Daily merged PRs and anomalies over the last {n} days; the data table is below")}</span>
<span id="tr-fail-aria" hidden>${label("按周的失败原因堆叠条，数据表见下", "Failure causes stacked by week; the data table is below")}</span>
<span id="tr-verdict" hidden>${label("{c}类失败占比最高（{p}%）。", "{c} failures are the largest share ({p}%).")}</span>
<span id="tr-empty-none" hidden>${label("最近 {n} 天还没有合并或失败记录。", "No merges or failures in the last {n} days.")}</span>
<span id="tr-empty-fail" hidden>${label("趋势数据拿不到，稍后再试。", "Trends data is unavailable; try again later.")}</span>
<span id="tr-loading" hidden>${label("加载中…", "Loading…")}</span>
<span id="tr-title-none" hidden>${label("趋势还没有数据", "No trends data yet")}</span>
<span id="tr-title-fail" hidden>${label("趋势数据暂不可用", "Trends unavailable")}</span>
<span id="tr-better" hidden>${label("变好", "Better")}</span>
<span id="tr-worse" hidden>${label("变差", "Worse")}</span>
<span id="tr-noprev" hidden>${label("无前期数据", "no prior data")}</span>
<span id="tr-dir-up" hidden>${label("增加", "up")}</span>
<span id="tr-dir-down" hidden>${label("减少", "down")}</span>
<span id="tr-dir-flat" hidden>${label("持平", "unchanged")}</span>
<span id="tr-full" hidden>${label("较前 {n} 天{dir} {v}", "vs previous {n} days: {dir} {v}")}</span>
<span id="tr-full-verdict" hidden>${label("，{verdict}", ", {verdict}")}</span>
<span id="tr-partial" hidden>${label("（不满一周）", " (partial)")}</span>
<span id="tr-h-date" hidden>${label("日期", "Date")}</span>
<span id="tr-h-merged" hidden>${label("合并的 PR", "Merged PRs")}</span>
<span id="tr-h-failures" hidden>${label("异常事件", "Anomalies")}</span>
<span id="tr-h-week" hidden>${label("周", "Week")}</span>
<span id="q-scheduled" hidden>${label("已调度", "scheduled")}</span>
<span id="q-running" hidden>${label("在跑", "running")}</span>
<span id="q-ended" hidden>${label("已结束（快照未更新）", "ended (snapshot not updated)")}</span>
<span id="q-gone" hidden>${label("可能已关闭（不在已开议题列表里）", "possibly closed (not in the open issue list)")}</span>
<span id="q-skipped" hidden>${label("跳过", "skipped")}</span>
<span id="q-run-count" hidden>${label("在跑 {n}", "{n} running")}</span>
<span id="q-empty-none" hidden>${label("还没有队列快照，或队列文件读不了", "No queue snapshot yet, or the queue file is unreadable")}</span>
<span id="q-empty-notin" hidden>${label("这个议题不在当前队列里", "This issue isn't in the current queue")}</span>
<span id="q-empty-act" hidden>${label("可以：检查范围 .sandcastle/only.txt、标签是否齐，或等下一轮调度。", "Try: check the scope in .sandcastle/only.txt and whether labels are set, or wait for the next scheduling round.")}</span>
<span id="q-pr-open-pre" hidden>${label("已开 PR ", "PR ")}</span>
<span id="q-pr-open-post" hidden>${label("，等人审", " is open, awaiting review")}</span>
<span id="q-pr-noid" hidden>${label("已开 PR，等人审（暂时取不到 PR 号）", "PR is open, awaiting review (PR number not available yet)")}</span>
<span id="q-at" hidden>${label("快照", "Snapshot")}</span>
<span id="l-issue" hidden>${label("议题", "Issue")}</span>
<span id="u-h" hidden>${label("小时", "h")}</span>
<span id="u-m" hidden>${label("分", "m")}</span>
<span id="u-s" hidden>${label("秒", "s")}</span>
<span id="u-d" hidden>${label("天", "d")}</span>
<span id="b-ago-pre" hidden>${label("距最后一次心跳已", "Last heartbeat")}</span>
<span id="b-ago-post" hidden></span>
<span id="b-nolease" hidden>${label("没有租约", "No lease")}</span>
<span id="b-norecord" hidden>${label("没有记录", "no record")}</span>
<span id="b-snap-pre" hidden>${label("数据来自", "Data is from the snapshot")}</span>
<span id="b-snap-post" hidden>${label("前的快照", " ago.")}</span>
<span id="b-ci-drift" hidden>${label("门槛和 CI 可能不一致（最近 {n} 个流水线 PR 里 {m} 个门槛过、CI 挂），跑 sandpipe doctor 核对", "Gate and CI may disagree ({m} of the last {n} pipeline PRs passed the gate but failed CI); run sandpipe doctor to check")}</span>
<span id="r-empty-none" hidden>${label("没有在跑的交付", "No running deliveries")}</span>
<span id="r-empty-offline" hidden>${label("控制器离线，这里显示的是最后一次快照的数据；没有在跑的交付。启动控制器（sandpipe run）后这里恢复实时。", "The controller is offline, so this shows the last snapshot's data; nothing is running. It goes live again once the controller starts (sandpipe run).")}</span>
<span id="loc-run" hidden>${label("运行中", "Running")}</span>
<span id="loc-todo" hidden>${label("待办", "To-dos")}</span>
<span id="loc-queue" hidden>${label("队列", "Queue")}</span>
<span id="h-riss" hidden>${label("议题号", "Issue")}</span>
<span id="h-rid" hidden>${label("交付 ID", "Delivery")}</span>
<span id="h-rph" hidden>${label("阶段", "Phase")}</span>
<span id="h-rel" hidden>${label("已用时长", "Elapsed")}</span>
<span id="h-rac" hidden>${label("操作", "Actions")}</span>
<span id="run-nolog" hidden>${label("暂无日志", "No log yet")}</span>
<span id="tl-aria" hidden>${label("议题时间线：七条泳道，横轴从最早到最近", "Issue timeline: seven lanes, earliest to latest across")}</span>
<span id="tl-none" hidden>${label("无记录", "No record")}</span>
<span id="tl-lane-prep" hidden>${label("准备", "Prep")}</span>
<span id="tl-lane-implement" hidden>${label("实现", "Implement")}</span>
<span id="tl-lane-review" hidden>${label("审查", "Review")}</span>
<span id="tl-lane-gate" hidden>${label("门槛", "Gate")}</span>
<span id="tl-lane-pr" hidden>${label("开 PR", "Open PR")}</span>
<span id="tl-lane-accept" hidden>${label("PR 验收", "PR acceptance")}</span>
<span id="tl-lane-merge" hidden>${label("合并", "Merge")}</span>
<span id="tl-lane-verify" hidden>${label("验证", "Verify")}</span>
<span id="tl-lane-revise" hidden>${label("修改", "Revise")}</span>
<span id="tl-lane-fix" hidden>${label("修复", "Fix")}</span>
<span id="tl-lane-rebase" hidden>${label("变基", "Rebase")}</span>
<span id="tl-lane-re-review" hidden>${label("复审", "Re-review")}</span>
<span id="tl-lane-land" hidden>${label("落地", "Land")}</span>
<span id="tl-lane-other" hidden>${label("其他阶段", "another stage")}</span>
<span id="tl-seg-done" hidden>${label("完成", "Done")}</span>
<span id="tl-seg-running" hidden>${label("进行中", "Running")}</span>
<span id="tl-seg-failed" hidden>${label("失败", "Failed")}</span>
<span id="tl-seg-interrupted" hidden>${label("已中断", "Interrupted")}</span>
<span id="tl-seg-unknown" hidden>${label("已结束（结果未知）", "Ended (result unknown)")}</span>
<span id="tl-seg-awaiting" hidden>${label("等人", "Awaiting a human")}</span>
<span id="tl-resumed" hidden>${label("（恢复）", " (resumed)")}</span>
<!-- 段名一律用实现 / 验收 / 修改 / 修复的「{kind} #{n}」（#1150、#1211）或「泳道名 #N」（#1178，N 是泳道内
第几条段，「第 N 次」的旧写法退场）；同一会话中断后恢复的段段名拼（恢复）后缀。 / Segment names are always
"{kind} #{n}" for implement / verify / revise / fix (#1150, #1211) or "lane name #N" (#1178, N = the segment's
index within the lane; the old per-attempt copy is gone); a segment resumed after an interruption within the
same session appends the (resumed) suffix. -->
<span id="tl-kind-implement" hidden>${label("实现 #{n}", "Implement #{n}")}</span>
<span id="tl-kind-verify" hidden>${label("验收 #{n}", "Verify #{n}")}</span>
<span id="tl-kind-revise" hidden>${label("修改 #{n}", "Revise #{n}")}</span>
<span id="tl-kind-fix" hidden>${label("修复 #{n}", "fix #{n}")}</span>
<span id="tl-times" hidden>${label("{n} 次", "{n} runs")}</span>
<span id="tl-times-one" hidden>${label("{n} 次", "{n} run")}</span>
<span id="tl-approx" hidden>${label("（近似时刻）", " (approximate)")}</span>
<span id="tl-at" hidden>${label("时刻 ", "at ")}</span>
<span id="h-tl-lane" hidden>${label("泳道", "Lane")}</span>
<span id="h-tl-att" hidden>${label("段", "Segment")}</span>
<span id="h-tl-span" hidden>${label("起止", "Start – end")}</span>
<span id="h-tl-dur" hidden>${label("耗时", "Duration")}</span>
<span id="log-cap" hidden>${label("日志尾部 200 行 · 已脱敏", "log tail, 200 lines · redacted")}</span>
<span id="log-paused" hidden>${label("已暂停跟随", "Following paused")}</span>
<span id="log-more-n" hidden>${label("↓ 有 {n} 行新输出", "↓ {n} new lines")}</span>
<span id="log-more-n-one" hidden>${label("↓ 有 {n} 行新输出", "↓ {n} new line")}</span>
<span id="log-pruned" hidden>${label("日志已被清理", "Log pruned")}</span>
<!-- 运行环境页（#1113）「执行槽位」的文案：几种格子状态、阶段与已跑时长前缀、格子数未知注记、四种空槽原因
（limit 的 {t}、waiting 的 {n} 整串换）、waiting 原因带去的议题页链接文字、遗留记录格子（#1138）的
「上次记录 #n」（{n} 整串换）、遗留记录格子（#1161）的「遗留 #n（控制器已重启）」，与排队等门槛 / 等 CI 格子、
超额提示（#1155 评审决定，{n} / {max} 整串换）。
/ The infra page's (#1113) execution-slots copy: the cell states, the phase and elapsed prefixes, the
unknown-slot-count note, the four empty-slot reasons (limit's {t} and waiting's {n} swapped whole), the waiting
reason's link text to the issues page, a leftover-record cell's (#1138) "last record #n" ({n} swapped whole), a
leftover-record cell's (#1161) "leftover #n (controller restarted)", and the queued-for-the-gate /
waiting-for-CI cells plus the over-max note (#1155's review decision, {n} / {max} swapped whole). -->
<span id="if-busy" hidden>${label("运行中", "Running")}</span>
<span id="if-idle" hidden>${label("空闲", "Idle")}</span>
<span id="if-phase" hidden>${label("阶段", "Phase")}</span>
<span id="if-elapsed" hidden>${label("已跑时长", "Elapsed")}</span>
<span id="if-max-unknown" hidden>${label("最大并行数未知", "Max parallelism unknown")}</span>
<span id="if-r-offline" hidden>${label("控制器不在线", "The controller is offline")}</span>
<span id="if-r-limit" hidden>${label("被限额暂停，{t} 恢复", "Paused by a usage limit; lifts at {t}")}</span>
<span id="if-r-waiting" hidden>${label("有 {n} 张票在等（冲突 / blocker）", "{n} tickets are waiting (conflicts / blockers)")}</span>
<span id="if-r-waiting-one" hidden>${label("有 {n} 张票在等（冲突 / blocker）", "{n} ticket is waiting (conflicts / blockers)")}</span>
<span id="if-r-waiting-link" hidden>${label("去议题页看在等的票", "See the waiting tickets under Issues")}</span>
<span id="if-r-idle" hidden>${label("没有可开工的票", "No ticket ready to start")}</span>
<span id="if-stale" hidden>${label("上次记录 #{n} · 控制器不在线", "Last record #{n} · controller offline")}</span>
<span id="if-stale-restarted" hidden>${label("遗留 #{n}（控制器已重启）", "Leftover #{n} (controller restarted)")}</span>
<span id="if-gate-queued" hidden>${label("排队等门槛", "Queued for the gate")}</span>
<span id="if-ci-wait" hidden>${label("等 CI（不占空位）", "Waiting for CI (no slot)")}</span>
<span id="if-ci-strip" hidden>${label("等 CI {n}", "Waiting for CI {n}")}</span>
<span id="if-over" hidden>${label("占槽位 {n} 个，超过最大并行数 {max}", "{n} slots taken, above max parallelism {max}")}</span>
<!-- 「沙箱与服务」（#1121）的文案：状态行两段、未知原因、空状态与远端提示（#1123）、后端名，与两张表的表头。 / The
sandboxes-and-services (#1121) copy: the status line's two halves, the unknown reason, the empty state and the
remote note (#1123), the backend names, and both tables' headers. -->
<span id="if-env-backend" hidden>${label("后端 {b}", "Backend {b}")}</span>
<span id="if-env-running" hidden>${label("在跑交付 {n}", "{n} deliveries running")}</span>
<span id="if-env-running-one" hidden>${label("在跑交付 {n}", "{n} delivery running")}</span>
<span id="if-env-unknown" hidden>${label("未知：{r}", "Unknown: {r}")}</span>
<span id="if-env-nonissue" hidden>${label("非议题沙箱", "Not an issue sandbox")}</span>
<span id="if-env-nohealth" hidden>${label("未配置健康检查", "No health check configured")}</span>
<span id="if-env-none" hidden>${label("本仓库现在没有沙箱或服务容器", "No sandbox or service containers for this repo right now")}</span>
<span id="if-env-remote" hidden>${label("远端沙箱详情暂不显示", "Remote sandbox details are not shown yet")}</span>
<span id="if-env-loadfail" hidden>${label("加载失败", "Failed to load")}</span>
<span id="if-env-custom" hidden>${label("自定义", "Custom")}</span>
<span id="if-env-b-unknown" hidden>${label("未知", "Unknown")}</span>
<span id="if-env-stale" hidden>${label("遗留", "Leftover")}</span>
<span id="if-env-stalewt" hidden>${label("遗留 worktree", "Leftover worktrees")}</span>
<span id="if-env-wtunknown" hidden>${label("未知：{r}", "Unknown: {r}")}</span>
<!-- #1158：加载中提示、两处时长口径的悬停说明与沙箱 / 服务状态翻译（podman State.Status 取值，认不出的写
「未知」，#1230）；服务健康翻译（podman Health.Status 取值，#1230）。 / #1158: the loading hint, the two
duration wordings' hover notes and the sandbox / service status translations (podman State.Status values; an
unrecognized one reads "unknown", #1230); the service health translations (podman Health.Status values, #1230). -->
<span id="if-loading" hidden>${label("加载中…", "Loading…")}</span>
<span id="if-busy-since" hidden>${label("从交付开工算", "Since the delivery started")}</span>
<span id="if-env-since-start" hidden>${label("从沙箱启动算", "Since the sandbox started")}</span>
<span id="if-sbx-created" hidden>${label("已创建", "Created")}</span>
<span id="if-sbx-running" hidden>${label("运行中", "Running")}</span>
<span id="if-sbx-paused" hidden>${label("已暂停", "Paused")}</span>
<span id="if-sbx-exited" hidden>${label("已退出", "Exited")}</span>
<span id="if-sbx-stopped" hidden>${label("已停止", "Stopped")}</span>
<span id="if-sbx-stopping" hidden>${label("正在停止", "Stopping")}</span>
<span id="if-sbx-removing" hidden>${label("正在删除", "Removing")}</span>
<span id="if-sbx-configured" hidden>${label("已配置", "Configured")}</span>
<span id="if-sbx-initialized" hidden>${label("已初始化", "Initialized")}</span>
<span id="if-sbx-dead" hidden>${label("僵死", "Dead")}</span>
<span id="if-sbx-unknown" hidden>${label("未知", "Unknown")}</span>
<span id="if-health-healthy" hidden>${label("健康", "Healthy")}</span>
<span id="if-health-starting" hidden>${label("启动中", "Starting")}</span>
<span id="if-health-unhealthy" hidden>${label("不健康", "Unhealthy")}</span>
<span id="h-ie-issue" hidden>${label("议题", "Issue")}</span>
<span id="h-ie-status" hidden>${label("状态", "Status")}</span>
<span id="h-ie-dur" hidden>${label("运行时长", "Runtime")}</span>
<span id="h-ie-name" hidden>${label("名称", "Name")}</span>
<span id="h-ie-health" hidden>${label("健康", "Health")}</span>
<!-- CI 卡片（#1126）的文案：四处查不了的本地化说明（#1230 评审：原因含 gh / glab 原始报错，只进悬停
title、不上正文）、等待时长未知、warn 提示、off 结论、排队 job 行与「至少」、空列表、Runner 的类型 / 状态 /
sandpipe 标签、列表可能不完整，加 GitHub 与 GitLab 两张表的表头。 / The CI card's (#1126) copy: the four
localized look-up-failed wordings (#1230's review: the reason carries the raw gh / glab error and lives only in
the hover title, never on the body), wait unknown, the warn note, the off verdict, the pending-jobs line and "at
least", the empty lists, the runner's type / state / sandpipe tag, the possibly-incomplete list, plus both
tables' headers. -->
<span id="if-ci-fetchfail" hidden>${label("查 CI 状态失败", "CI status lookup failed")}</span>
<span id="if-ci-checkfail" hidden>${label("查检查失败", "Check lookup failed")}</span>
<span id="if-ci-runnerfail" hidden>${label("查 Runner 失败", "Runner lookup failed")}</span>
<span id="if-ci-pendingfail" hidden>${label("查排队 job 失败", "Pending-jobs lookup failed")}</span>
<span id="if-ci-wait-unknown" hidden>${label("等待时长未知", "Wait unknown")}</span>
<span id="if-ci-warn" hidden>${label("可能是 Actions 并发或额度满了", "Possibly Actions concurrency or a full quota")}</span>
<span id="if-ci-off" hidden>${label("本项目合并不等 CI", "CI is not a merge gate in this project")}</span>
<span id="if-ci-pending" hidden>${label("排队中 job：{n}", "Pending jobs: {n}")}</span>
<span id="if-ci-atleast" hidden>${label("至少 {n}", "at least {n}")}</span>
<span id="if-ci-truncated" hidden>${label("PR 列表可能不完整", "The PR list may be incomplete")}</span>
<span id="if-ci-nopr" hidden>${label("没有开着的 sandcastle/ PR", "No open sandcastle/ PRs")}</span>
<span id="if-ci-norunner" hidden>${label("没有 Runner", "No runners")}</span>
<span id="if-ci-t-project" hidden>${label("项目", "Project")}</span>
<span id="if-ci-t-group" hidden>${label("群组", "Group")}</span>
<span id="if-ci-t-instance" hidden>${label("共享", "Shared")}</span>
<span id="if-ci-online" hidden>${label("在线", "Online")}</span>
<span id="if-ci-paused" hidden>${label("已暂停", "Paused")}</span>
<span id="if-ci-offline" hidden>${label("离线", "Offline")}</span>
<span id="if-ci-tag-yes" hidden>${label("带 sandpipe 标签", "tagged sandpipe")}</span>
<span id="if-ci-tag-no" hidden>${label("不带", "untagged")}</span>
<span id="h-ic-pr" hidden>${label("PR", "PR")}</span>
<span id="h-ic-branch" hidden>${label("分支", "Branch")}</span>
<span id="h-ic-queued" hidden>${label("排队", "Queued")}</span>
<span id="h-ic-running" hidden>${label("运行中", "Running")}</span>
<span id="h-ic-failed" hidden>${label("失败", "Failed")}</span>
<span id="h-ic-passed" hidden>${label("通过", "Passed")}</span>
<span id="h-ic-wait" hidden>${label("已等", "Waited")}</span>
<span id="h-ic-runner" hidden>${label("Runner", "Runner")}</span>
<span id="h-ic-type" hidden>${label("类型", "Type")}</span>
<span id="h-ic-state" hidden>${label("状态", "State")}</span>
<span id="h-ic-tag" hidden>${label("sandpipe 标签", "sandpipe tag")}</span>
<dialog id="cmdk" class="dlg">
<input id="cmdk-input" type="text" autocomplete="off" placeholder="${label("跳到页面或议题…", "Jump to a page or issue…")}" aria-label="${label("搜索页面或议题", "Search pages and issues")}">
<ul id="cmdk-list"></ul>
<p class="lease" id="cmdk-empty" hidden>${label("没有匹配的页面或议题", "No matching page or issue")}</p>
</dialog>
<dialog id="help-dlg" class="dlg">
<h2>${label("快捷键", "Keyboard shortcuts")}</h2>
<table id="help-keys"><tbody>
<tr><td><kbd>Ctrl</kbd>/<kbd>⌘</kbd> <kbd>K</kbd></td><td>${label("命令面板", "Command palette")}</td></tr>
<tr><td><kbd>j</kbd> <kbd>k</kbd></td><td>${label("在当前页的列表里移动焦点", "Move focus within the current page's lists")}</td></tr>
<tr><td><kbd>Enter</kbd></td><td>${label("执行所在行的主动作（或打开链接）", "Run the focused row's primary action (or open its link)")}</td></tr>
<tr><td><kbd>g</kbd> <kbd>o</kbd> <kbd>i</kbd> <kbd>d</kbd> <kbd>b</kbd> <kbd>t</kbd> <kbd>f</kbd> <kbd>e</kbd> <kbd>s</kbd></td><td>${label("g 后按第二键跳页：总览 / 议题 / 依赖图 / 看板 / 趋势 / 工厂 / 运行环境 / 设置", "After g a second key jumps: overview / issues / deps / board / trends / factory / infra / settings")}</td></tr>
<tr><td><kbd>?</kbd></td><td>${label("快捷键帮助", "This help")}</td></tr>
<tr><td><kbd>Esc</kbd></td><td>${label("关闭弹窗，焦点回到触发元素", "Close the dialog; focus returns to the trigger")}</td></tr>
</tbody></table>
</dialog>
<!-- 人工决定弹窗（#1008，ADR 0020）：原生 <dialog> + showModal；原因 <pre> 只收 textContent（agent 评论，
不可信），radiogroup 的 radio 卡、后果预览和错误行都由脚本填；自己写文本框 2000 字上限与 decide 路由的
TEXT_MAX 一致；轻提示固定在底部、role="status" 播报快照确认。#1220 起标题下多一行「卡在：<阶段>，已等
<时长>」、原因下多一个「在 GitHub 查看完整评论」链接（href 只收 safeUrl 过的 https，两行都由脚本填）。 / The
decide dialog (#1008, ADR 0020): a native <dialog> + showModal; the reason <pre> only ever takes textContent (an
agent comment, untrusted), the radiogroup's radio cards, the consequence preview and the error line are all filled
by the script; the write-my-own textbox's 2000-char cap matches the decide route's TEXT_MAX; the toast sits pinned
at the bottom, role="status", announcing the snapshot confirmation. Since #1220 a "Stuck at <stage>, waited
<duration>" line sits under the heading and a "View the full comment on GitHub" link under the reason (the href
only ever takes the safeUrl-screened https; both lines are filled by the script). -->
<dialog id="decide-dlg" class="dlg" aria-labelledby="dc-heading">
<h2 id="dc-heading"></h2>
<p class="dc-stage" id="dc-stage" hidden></p>
<pre class="dc-reason" id="dc-reason" aria-label="${label("卡住原因", "Why it's stuck")}"></pre>
<p id="dc-reason-link-wrap" hidden><a id="dc-reason-a" target="_blank" rel="noopener"></a></p>
<div id="dc-options" role="radiogroup" aria-label="${label("选项", "Options")}"></div>
<div id="dc-write-wrap" hidden>
<textarea id="dc-text" maxlength="2000" rows="3" aria-label="${label("自己写", "Write my own")}"></textarea>
</div>
<p class="dc-cons" id="dc-cons" hidden></p>
<p class="dc-error" id="dc-error" hidden></p>
<p class="dc-decided" id="dc-decided-note" hidden>${label("这条卡住评论之后已有决定；请刷新页面或等控制器处理。", "A decision was already made after this stuck comment; reload the page or wait for the controller.")}</p>
<div class="dc-btns">
<button id="dc-cancel" type="button">${label("取消", "Cancel")}</button>
<button id="dc-submit" type="button" disabled>${label("确认并发表评论", "Confirm and post the comment")}</button>
</div>
</dialog>
<!-- 暂停 / 恢复议题弹窗（#1057，ADR 0020）：原生 <dialog> + showModal；标题、后果说明、确认按钮和勾选框文字
都由脚本填（议题号是路径参数、不可信）；「同时取消当前运行」只在议题正在跑时显示、默认不勾；初始焦点用
autofocus 定在「取消」按钮上（评审意见 5：默认会压在勾选框上，按空格就勾上破坏性选项）；错误行只收脚本写的
文字。样式沿用 decide-dlg 的 .dlg / .dc-cons / .dc-error / .dc-btns。 / The pause / resume dialog (#1057, ADR
0020): a native <dialog> + showModal; the title, the consequence sentence, the confirm button and the checkbox
text are all filled by the script (the issue number is a path parameter, untrusted); "also cancel the current
run" only shows while the issue is running and starts unchecked; autofocus pins the initial focus on the
"Cancel" button (review note 5: the default would land on the checkbox, where one spacebar press ticks the
destructive option); the error line only ever takes script-written text. Styles reuse the decide dialog's .dlg /
.dc-cons / .dc-error / .dc-btns. -->
<dialog id="pause-dlg" class="dlg" aria-labelledby="pa-heading">
<h2 id="pa-heading"></h2>
<p class="dc-cons" id="pa-cons"></p>
<div id="pa-run-wrap" hidden>
<label><input type="checkbox" id="pa-cancel"> <span id="pa-run-text"></span></label>
</div>
<p class="dc-error" id="pa-error" hidden></p>
<div class="dc-btns">
<button id="pa-close" type="button" autofocus>${label("取消", "Cancel")}</button>
<button id="pa-submit" type="button">${label("确认", "Confirm")}</button>
</div>
</dialog>
<!-- 修改后采纳弹窗（#1331，ADR 0020）：照 pause-dlg 的组合——原生 <dialog> + showModal、后果说明、错误行、
取消 / 保存两钮，autofocus 定在「取消」（默认焦点落在文本框的话一键就改了没确认过的文本；Cancel 在前同样
按 #1057 评审意见 5 的口径）；文本框照 #dc-text，maxlength 500 照数据层的 LESSON_RULE_MAX（码点上限，
UTF-16 单元数 ≥ 码点数，前端先卡一道）；标题、说明与保存钮文字由脚本填，提交中 cancel 事件拦下、两钮禁用。
弹窗在路由区块之外（骨架切片锁「静态没有 <button」的就是那段），样式沿用 .dlg / .dc-cons / .dc-error /
.dc-btns。 / The adopt-as-edited dialog (#1331, ADR 0020): pause-dlg's composition — a native <dialog> +
showModal, the consequence sentence, the error line and the Cancel / Save buttons, with autofocus pinned on
"Cancel" (a default focus in the textbox would let one keystroke edit unconfirmed text; Cancel first follows
#1057's review note 5 all the same); the textbox follows #dc-text with maxlength 500 after the data layer's
LESSON_RULE_MAX (a code-point cap; UTF-16 units ≥ code points, so the front end clamps first); title,
explanation and save-button text are filled by the script, Esc's cancel event is refused mid-submit and both
buttons disable. The dialog sits outside the route sections (that's the slice whose skeleton locks "no static
<button"), with styles reusing .dlg / .dc-cons / .dc-error / .dc-btns. -->
<dialog id="lessons-dlg" class="dlg" aria-labelledby="lx-dlg-h">
<h2 id="lx-dlg-h"></h2>
<p class="dc-cons" id="lx-dlg-cons"></p>
<textarea id="lx-text" maxlength="500" rows="3" aria-label="${label("规则文本", "Rule text")}"></textarea>
<p class="dc-error" id="lx-dlg-error" hidden></p>
<div class="dc-btns">
<button id="lx-dlg-cancel" type="button" autofocus>${label("取消", "Cancel")}</button>
<button id="lx-dlg-save" type="button">${label("保存", "Save")}</button>
</div>
</dialog>
<!-- 保存名单确认弹窗（#1058）：照 pause-dlg 的组合——原生 <dialog> + showModal、后果说明、差异行、错误行、
按钮组沿用 decide / pause 的 class；标题、后果与差异由脚本写 textContent（议题标题是 forge 数据，不可信）。
初始焦点照评审意见 5 落在「取消」上（默认焦点落进卡片里的话，空格键会误触勾选）；确认按钮「确认写入」不叫
「确认」——写文件的动作要一眼可辨。 / The save-list confirm dialog (#1058): pause-dlg's composition — a native
<dialog> + showModal, the consequence sentence, the two diff lines, the error line and the buttons reusing decide /
pause's classes; title, consequences and diff are script-written via textContent (issue titles are forge data,
untrusted). Initial focus sits on "Cancel" per review note 5 (with the default inside the card, one spacebar press
misticks a checkbox); the confirm button says "Confirm write", not a bare "Confirm" — a file-writing action must be
legible at a glance. -->
<dialog id="scope-dlg" class="dlg" aria-labelledby="sc-heading">
<h2 id="sc-heading"></h2>
<p class="dc-cons" id="sc-cons-text"></p>
<div class="dc-cons" id="sc-diff"></div>
<p class="dc-error" id="sc-error" hidden></p>
<div class="dc-btns">
<button id="sc-close" type="button" autofocus>${label("取消", "Cancel")}</button>
<button id="sc-submit" type="button">${label("确认写入", "Confirm write")}</button>
</div>
</dialog>
<!-- 放行受保护 PR 弹窗（#1059）：照 pause-dlg / scope-dlg 的组合——原生 <dialog> + showModal、后果说明、错误
行、按钮组沿用 decide / pause 的 class；标题与后果由脚本写 textContent（PR / 议题号来自快照，不可信）。放行
要人逐字输入 PR 号才确认：初始焦点落在输入框（评审意见 5 的口径在此不同——这里没有勾选框可误触，打数字无害
而取消总在 Esc），确认按钮只在输入与 PR 号逐字相等时可用。样式沿用 .dlg / .dc-cons / .dc-error / .dc-btns，
输入框用 #ap-pr 专用一条（照 #dc-text）。 / The allow-protected-PR dialog (#1059): pause-dlg / scope-dlg's
composition — a native <dialog> + showModal, the consequence sentence, the error line and the buttons reusing
decide / pause's classes; the title and consequence are script-written via textContent (the PR / issue numbers
come from the snapshot, untrusted). Allowing takes the PR number typed out verbatim: initial focus sits on the
input (review note 5's rule reads differently here — no checkbox to mistick, typing digits is harmless, and Esc
always cancels); the confirm button enables only when the input equals the PR number byte for byte. Below the
input sits the allow-scope block (review note 2): the loading note, then the issue link and the guide's Protected
paths, fed by the GET preview. Styles reuse .dlg / .dc-cons / .dc-error / .dc-btns, with one #ap-pr rule of its
own (after #dc-text) and one .ap-paths list rule. -->
<dialog id="allow-dlg" class="dlg" aria-labelledby="ap-heading">
<h2 id="ap-heading"></h2>
<p class="dc-cons" id="ap-cons-text"></p>
<label id="ap-pr-wrap"><span id="ap-pr-label-text"></span> <input type="text" id="ap-pr" autocomplete="off" inputmode="numeric" autofocus></label>
<!-- 放行范围区（评审意见 2）：打开时先显示「正在读取」，GET 预览回来后换成议题链接 + 路径列表（脚本
createElement / textContent，不拼 HTML）；失败收起本区、错误进 ap-error。span 的文案 id 与目标元素 id
不同名（ap-cons / ap-cons-text 的办法），getElementById 不撞名。 / The allow-scope block (review note 2): the
"reading" note shows on open, swapped for the issue link plus the path list once the GET preview returns (script
createElement / textContent, no HTML assembly); on failure the block folds away and the error lands in ap-error.
The copy spans and their target elements take different ids (ap-cons / ap-cons-text's pattern) so getElementById
never collides. -->
<p class="dc-cons" id="ap-scope-status" hidden></p>
<p class="dc-cons" id="ap-issue-link-wrap" hidden><a id="ap-issue-a" target="_blank" rel="noopener"></a></p>
<p class="dc-cons" id="ap-paths-head-text" hidden></p>
<ul id="ap-paths" class="ap-paths" hidden></ul>
<p class="dc-cons" id="ap-paths-more-text" hidden></p>
<p class="dc-error" id="ap-error" hidden></p>
<div class="dc-btns">
<button id="ap-close" type="button">${label("取消", "Cancel")}</button>
<button id="ap-submit" type="button" disabled>${label("确认放行", "Confirm allow")}</button>
</div>
</dialog>
<!-- 一句话派活预览弹窗（#1310，ADR 0020）：照 scope-dlg / pause-dlg 的组合——原生 <dialog> + showModal，
标题（含 {n} 占位的结果行）与标签区由脚本写 textContent；正文 <pre> 只收 textContent（草稿正文原样展示，
不可信），结果行链接的 href 只收 safeUrl 过的 https、过不了只显示议题号文字（fail-closed）；「确认派活」才带
confirm=1 二次 POST，「取消」关弹窗什么都不建；提交中 Esc 拦下。样式沿用 .dlg / .dc-cons / .dc-error /
.dc-btns，标题 / 正文 / 标签 / 成功结果行用 .dispatch-*。 / The one-line dispatch preview dialog (#1310, ADR 0020):
scope-dlg / pause-dlg's composition — a native <dialog> + showModal, the heading (the result line with its {n}
placeholder) and the labels block script-written via textContent; the body <pre> only ever takes textContent
(the draft body verbatim, untrusted), the result link's href only ever the safeUrl-screened https — failing
that, the bare issue number text (fail-closed); only "confirm" re-POSTs with confirm=1, "cancel" closes without
creating anything; Esc mid-submit is refused. Styles reuse .dlg / .dc-cons / .dc-error / .dc-btns, with
.dispatch-* for the title / body / labels / success line. -->
<dialog id="dispatch-dlg" class="dlg" aria-labelledby="dp-heading">
<h2 id="dp-heading"></h2>
<p class="dispatch-title" id="dp-title-text"></p>
<pre class="dispatch-body" id="dp-body" aria-label="${label("议题正文", "Issue body")}"></pre>
<p class="dispatch-labels" id="dp-labels"></p>
<p class="dc-error" id="dp-error" hidden></p>
<p class="dispatch-note" id="dp-busy" hidden>${label("⟳ 正在创建…", "⟳ Creating…")}</p>
<p class="dispatch-result" id="dp-result" hidden><span id="dp-result-num"></span> <a id="dp-result-a" target="_blank" rel="noopener" hidden></a></p>
<p class="dc-decided" id="dp-note" hidden></p>
<div class="dc-btns">
<button id="dp-cancel" type="button" autofocus>${label("取消", "Cancel")}</button>
<button id="dp-confirm" type="button">${label("确认派活", "Confirm dispatch")}</button>
</div>
</dialog>
<div id="toast" role="status"></div>
<script>
"use strict";
var LABEL = {
  online: document.getElementById("l-online").textContent,
  offline: document.getElementById("l-offline").textContent,
  otherHost: document.getElementById("l-otherHost").textContent
};
var TODO_LABEL = {
  stuck: document.getElementById("t-stuck").textContent,
  prOpen: document.getElementById("t-prOpen").textContent,
  needsTriage: document.getElementById("t-needsTriage").textContent,
  mainBroken: document.getElementById("t-mainBroken").textContent
};
var TODO_META = {
  fetched: document.getElementById("t-fetched").textContent,
  failed: document.getElementById("t-failed").textContent,
  pending: document.getElementById("t-pending").textContent
};
var QUEUE_LABEL = {
  scheduled: label("q-scheduled"),
  running: label("q-running"),
  ended: label("q-ended"),
  gone: label("q-gone"),
  skipped: label("q-skipped")
};
// 查表认不出的键统一写「未知」（#1230）：原始键名不出现在页面上。 / A lookup miss always reads "unknown"
// (#1230): a raw key name never shows on the page.
var LBL_UNKNOWN = label("lbl-unknown");
// 标签查表只认自有属性（#1230）：TODO_LABEL / QUEUE_LABEL / LABEL 这类是普通对象，写 LBL[k] || 原值的兜底
// 会把 Object.prototype 上的 constructor 查成函数源码拼进页面；键必须是自有属性才算数，查不到统一回「未知」，
// 跟 tlLaneName 的 hasOwnProperty 口径一致（#1224）。sbxStatus / svcHealth 用无原型表，不走这里。
// / Label lookups honour own properties only (#1230): TODO_LABEL / QUEUE_LABEL / LABEL are plain objects, and
// the old LBL[k] || raw fallback would look constructor up the prototype chain and splice a function's source
// into the page; a key counts only as an own property, and a miss always answers "unknown", matching
// tlLaneName's hasOwnProperty rule (#1224). sbxStatus / svcHealth use prototype-less maps and skip this.
function lblOf(map, key) {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : LBL_UNKNOWN;
}
var ACT = {
  cancel: label("a-cancel"),
  retry: label("a-retry"),
  resume: label("a-resume"),
  clear: label("a-clear"),
  clearAll: label("a-clearall"),
  confirmCancel: label("a-confirm-cancel"),
  confirmClear: label("a-confirm-clear"),
  confirmClearAll: label("a-confirm-clearall"),
  failed: label("a-failed"),
  busy: label("a-busy")
};
// 一次写操作进行中的记账（#1241）：path → true。表格每 2 秒随 SSE 帧整体重建，建按钮时查这张表把进行中的
// 建成禁用 + 处理中，忙碌态才不会被重建冲掉；结果回来（成功 / 失败 / 网络错）删掉这一项再重画。用无原型
// 对象避免 __proto__ 这类键。 / One write in flight, booked (#1241): path → true. Tables rebuild wholesale
// with every 2s SSE frame, and button builders consult this map to build in-flight ones disabled at
// "working" — without it a rebuild would wipe the busy state; on the result (success, failure or network
// error) the entry is dropped before the redraw. A prototype-less object keeps __proto__-like keys out.
var actBusy = Object.create(null);
// 状态条和主题的动态文案也走隐藏 span（服务端 t() 定好）。 / The strip's and the theme's dynamic copy rides the
// hidden spans too (decided server-side by t()).
var STRIP = {
  live: label("l-live"),
  reconnect: label("l-reconnect"),
  noLimit: label("s-nolimit"),
  limited: label("s-limited"),
  reset: label("s-reset")
};
// 浏览器通知（#1016）的按钮文案和通知标题也走隐藏 span。 / The browser notifications' (#1016) button copy and
// notification title ride the hidden spans too.
var NOTIFY = {
  btn: label("n-btn"),
  title: label("n-title"),
  denied: label("n-denied")
};
var THEME_LABEL = {
  auto: label("th-auto"),
  light: label("th-light"),
  dark: label("th-dark")
};
// 控制器三态各配一个图标 + 一个色（§4 三重编码的另两重是文字和颜色类）。 / Each controller state carries an
// icon and a color class (the other two legs of §4's triple encoding are the text and that class).
var CTRL = {
  online: { icon: "i-ok", cls: "t-ok" },
  offline: { icon: "i-action", cls: "t-action" },
  otherHost: { icon: "i-warn", cls: "t-warn" }
};
var ROUTES = ["overview", "issues", "deps", "board", "trends", "factory", "infra", "settings"];
// 时长单位与横幅文案（服务端 t() 定好）；d 供时间线刻度标「天」。 / Duration units and the banner copy
// (decided server-side by t()); d feeds the timeline's "day" tick labels.
var UNITS = {
  h: label("u-h"),
  m: label("u-m"),
  s: label("u-s"),
  d: label("u-d")
};
// 页面语言由服务端写进 <html lang>（zh / en），紧凑写法 compactTokens 按它挑单位。 / The page language is
// written into <html lang> by the server (zh / en); compactTokens picks its units from it.
var LANG = document.documentElement.lang;
var BANNER = {
  agoPre: label("b-ago-pre"),
  agoPost: label("b-ago-post"),
  noLease: label("b-nolease"),
  noRecord: label("b-norecord"),
  snapPre: label("b-snap-pre"),
  snapPost: label("b-snap-post"),
  ciDrift: label("b-ci-drift")
};
var RUN_EMPTY = {
  none: label("r-empty-none"),
  offline: label("r-empty-offline")
};
// 运行环境页（#1113）「执行槽位」的文案：空槽原因四选一（infra-slots.ts 的优先级在服务端算好，这里只按
// infra.reason.kind 挑句子拼占位）。 / The infra page's (#1113) execution-slots copy: one of four empty-slot
// reasons (the priority is computed server-side by infra-slots.ts; here the sentence is only picked by
// infra.reason.kind and its placeholder filled).
var INFRA = {
  busy: label("if-busy"),
  idle: label("if-idle"),
  phase: label("if-phase"),
  elapsed: label("if-elapsed"),
  maxUnknown: label("if-max-unknown"),
  rOffline: label("if-r-offline"),
  rLimit: label("if-r-limit"),
  rWaiting: label("if-r-waiting"),
  rWaitingOne: label("if-r-waiting-one"),
  rWaitingLink: label("if-r-waiting-link"),
  rIdle: label("if-r-idle"),
  // 遗留记录格子（#1138 加 #1161）的两个文案键：按服务端判好的 staleReason 二选一。 / The two copy keys for a
  // leftover-record cell (#1138 plus #1161): one is picked by the server-judged staleReason.
  stale: label("if-stale"),
  staleRestarted: label("if-stale-restarted"),
  // 排队等门槛 / 等 CI 格子与超额提示（#1155 评审决定）的文案键。 / The copy keys for the queued-for-the-gate and
  // waiting-for-CI cells and the over-max note (#1155's review decision).
  gateQueued: label("if-gate-queued"),
  ciWait: label("if-ci-wait"),
  ciWaitStrip: label("if-ci-strip"),
  over: label("if-over"),
  // 「沙箱与服务」（#1121）的文案键。 / The copy keys for sandboxes-and-services (#1121).
  envBackend: label("if-env-backend"),
  envRunning: label("if-env-running"),
  envRunningOne: label("if-env-running-one"),
  envUnknown: label("if-env-unknown"),
  envNonIssue: label("if-env-nonissue"),
  envNoHealth: label("if-env-nohealth"),
  envNone: label("if-env-none"),
  envRemote: label("if-env-remote"),
  envLoadFail: label("if-env-loadfail"),
  envCustom: label("if-env-custom"),
  envBUnknown: label("if-env-b-unknown"),
  // 遗留标记与遗留 worktree 组（#1122）的文案键。 / The copy keys for the leftover mark and the leftover-worktree group (#1122).
  envStale: label("if-env-stale"),
  envStaleWt: label("if-env-stalewt"),
  envWtUnknown: label("if-env-wtunknown"),
  // 加载中提示、槽位卡与沙箱表的时长口径悬停说明（#1158）。 / The loading hint and the slot card's and the
  // sandbox table's duration-wording hover notes (#1158).
  loading: label("if-loading"),
  busySince: label("if-busy-since"),
  envSinceStart: label("if-env-since-start"),
  // 沙箱 / 服务状态（podman State.Status 取值）的翻译键（#1158）。 / The translation keys for the sandbox /
  // service status (podman State.Status values, #1158).
  sbxCreated: label("if-sbx-created"),
  sbxRunning: label("if-sbx-running"),
  sbxPaused: label("if-sbx-paused"),
  sbxExited: label("if-sbx-exited"),
  sbxStopped: label("if-sbx-stopped"),
  sbxStopping: label("if-sbx-stopping"),
  sbxRemoving: label("if-sbx-removing"),
  sbxConfigured: label("if-sbx-configured"),
  sbxInitialized: label("if-sbx-initialized"),
  sbxDead: label("if-sbx-dead"),
  sbxUnknown: label("if-sbx-unknown"),
  // 服务健康（podman ps Health.Status 取值）的翻译键（#1230）。 / The translation keys for a service's health
  // (podman ps's Health.Status values, #1230).
  healthHealthy: label("if-health-healthy"),
  healthStarting: label("if-health-starting"),
  healthUnhealthy: label("if-health-unhealthy"),
  // CI 卡片（#1126）的文案键。 / The copy keys for the CI card (#1126).
  // 四处查不了的本地化说明（#1230 评审）：正文只写这句，原因（含 gh / glab 原始报错）进 title。 / The four
  // localized look-up-failed wordings (#1230's review): the body reads only these, the reason (raw gh / glab
  // error included) goes to the title.
  ciFetchFail: label("if-ci-fetchfail"),
  ciCheckFail: label("if-ci-checkfail"),
  ciRunnerFail: label("if-ci-runnerfail"),
  ciPendingFail: label("if-ci-pendingfail"),
  ciWaitUnknown: label("if-ci-wait-unknown"),
  ciWarn: label("if-ci-warn"),
  ciOff: label("if-ci-off"),
  ciPending: label("if-ci-pending"),
  ciAtLeast: label("if-ci-atleast"),
  ciTruncated: label("if-ci-truncated"),
  ciNoPr: label("if-ci-nopr"),
  ciNoRunner: label("if-ci-norunner"),
  ciTProject: label("if-ci-t-project"),
  ciTGroup: label("if-ci-t-group"),
  ciTInstance: label("if-ci-t-instance"),
  ciOnline: label("if-ci-online"),
  ciPaused: label("if-ci-paused"),
  ciOffline: label("if-ci-offline"),
  ciTagYes: label("if-ci-tag-yes"),
  ciTagNo: label("if-ci-tag-no")
};
// 看板页（#1303）的文案包：列名、空状态、统计名按服务端语言定好；steps 按固定六步的顺序排（boardStep 的
// 1–6 对应下标 0–5），progress / pr 里的 {n} 由调用处整串替换。#1304 另带卡住细节（原因模板的 {c} / {s}、
// 问题 / 摘录前缀、到议题回答）、等 #n 与分隔符；#1305 再带 CI 四档与「CI 未知」、外链文案与评审摘要 /
// 留 PR 前缀。 / The board page's (#1303) copy bundle: column names, empty states and counter names decided in
// the server's language; steps ordered by the fixed six steps (boardStep's 1–6 index 0–5 here), the {n} in
// progress / pr swapped whole at the call site. #1304 adds the stuck detail (the reason template's {c} / {s}, the
// question / excerpt prefixes, answer on the issue), waiting-on and the separator; #1305 adds the four CI tiers
// plus "CI unknown", the external-link wording and the review-summary / left-PR prefixes.
var BD = {
  cols: { todo: label("bd-col-todo"), running: label("bd-col-running"), stuck: label("bd-col-stuck"), review: label("bd-col-review"), merged: label("bd-col-merged") },
  empty: { todo: label("bd-empty-todo"), running: label("bd-empty-running"), stuck: label("bd-empty-stuck"), review: label("bd-empty-review"), merged: label("bd-empty-merged") },
  c: { merged: label("bd-c-merged"), running: label("bd-c-running"), review: label("bd-c-review"), stuck: label("bd-c-stuck") },
  idle: label("bd-idle"),
  progress: label("bd-progress"),
  steps: [label("bd-step-prep"), label("bd-step-implement"), label("bd-step-verify"), label("bd-step-review"), label("bd-step-gate"), label("bd-step-land")],
  other: label("bd-step-other"),
  pr: label("bd-pr"),
  why: label("bd-why"),
  question: label("bd-question"),
  excerpt: label("bd-excerpt"),
  // #1377：卡住归类的中英两列（隐藏 span 按行拆开），卡住卡的摘录据此在归类的两种语言写法间对上。 / #1377: the
  // zh and en columns of the stuck categories (the hidden spans split per line), by which a stuck card's excerpt
  // matches between the category's two language spellings.
  stuckCats: { zh: label("bd-stuck-cats-zh").split("\\n"), en: label("bd-stuck-cats-en").split("\\n") },
  answer: label("bd-answer"),
  decide: label("bd-decide"),
  blocker: label("bd-blocker"),
  sep: label("bd-sep"),
  ci: { fail: label("bd-ci-fail"), run: label("bd-ci-run"), pass: label("bd-ci-pass"), none: label("bd-ci-none"), unknown: label("bd-ci-unknown") },
  // #1344：待审卡状态行的三档短文案（fail / run / pass 映射成 ✗ / ◌ / ✓），unknown 仍取 ci.unknown。 /
  // #1344: the review card's status-row short texts (fail / run / pass map to ✗ / ◌ / ✓); unknown still takes
  // ci.unknown.
  ciS: { fail: label("bd-ci-fail-s"), run: label("bd-ci-run-s"), pass: label("bd-ci-pass-s") },
  openGithub: label("bd-open-github"),
  openGitlab: label("bd-open-gitlab"),
  reviewSum: label("bd-review-sum"),
  left: label("bd-left"),
  leftAutoMerge: label("bd-left-automerge"),
  // #1350：标题取不到时卡片标题的回退文案。 / #1350: the fallback copy for an unavailable card title.
  noTitle: label("bd-no-title"),
  // 看板规则卡（#1342）的文案包：卡标题、五句白话模板（humanMerge 的 {label} 与 parallel 的 {n} 调用处整串
  // 替换）、失败提示与说明小字；regex 是 #1366 受保护路径条目旁的「正则」标记。 / The board rules card's
  // (#1342) copy bundle: the card title, the five plain-language templates ({label} of humanMerge and {n} of
  // parallel swapped whole at the call site), the failure note and the small print; regex is #1366's "regex"
  // mark beside a protected-path entry.
  rules: {
    h: label("bd-rules-h"),
    protected: label("bd-rule-protected"),
    humanMerge: label("bd-rule-humanmerge"),
    browser: label("bd-rule-browser"),
    parallel: label("bd-rule-parallel"),
    onePr: label("bd-rule-onepr"),
    regex: label("bd-rule-regex"),
    fail: label("bd-rules-fail-text"),
    note: label("bd-rules-note-text")
  },
  // 并发位置展开日志（#1343）的文案包：展开 / 收起提示词、日志还没有输出、日志读取失败。 / The running slot's
  // log-expansion (#1343) copy bundle: the expand / collapse hints, no-output-yet and read-failure notes.
  slot: {
    expand: label("bd-slot-expand"),
    collapse: label("bd-slot-collapse"),
    empty: label("bd-slot-empty"),
    fail: label("bd-slot-fail")
  }
};
// 项目经验规则区块（#1331）的文案包：标题、两组标题与空状态、四个操作、四个确认句、超长与两种读失败、次数
// 模板（{n} 调用处整串替换）、候选行下的提示（#1399：候选文本出自 agent 输出）与修改后采纳弹窗的标题 / 说明 / 保存。
// / The project-lessons section's (#1331) copy bundle: the title, the two groups' headings and empty states, the
// four actions, the four confirm sentences, over-limit plus the two read failures, the count template ({n} swapped
// whole at the call site), the hint under each candidate row (#1399: the text comes from agent output) and the
// edit dialog's title / explanation / save.
var LX = {
  title: label("lx-title"),
  pendingH: label("lx-pending-title"),
  rulesH: label("lx-rules-title"),
  pendingEmpty: label("lx-pending-empty"),
  rulesEmpty: label("lx-rules-empty"),
  adopt: label("lx-adopt"),
  adoptEdit: label("lx-adopt-edit"),
  reject: label("lx-reject"),
  del: label("lx-delete"),
  confirmAdopt: label("lx-confirm-adopt"),
  confirmEdit: label("lx-confirm-edit"),
  confirmReject: label("lx-confirm-reject"),
  confirmDelete: label("lx-confirm-delete"),
  over: label("lx-over-text"),
  errCorrupt: label("lx-err-corrupt"),
  errUnreadable: label("lx-err-unreadable"),
  count: label("lx-count"),
  countOne: label("lx-count-one"),
  agentText: label("lx-agent-text"),
  dlgTitle: label("lx-dlg-title"),
  dlgCons: label("lx-dlg-cons-text"),
  dlgSave: label("lx-dlg-save-text")
};
// 工厂页（#1322）的文案包：五个计数名（卡的格子用）、控制器三态、三种错误说明（err 用无原型对象——错误码
// 来自服务端响应，__proto__ / constructor 这类键读不出继承值）、启动命令、「当前项目 · 未登记」标记与登记命令（#1409，
// 登记命令照启动命令用 {p} 占位）、空登记说明的标题与正文（#1409）与登记文件读不了、加载失败，以及待审 / 卡住的附属
// 文字（#1380）：过期卡的数据时间、卡住票列表的标题行、没有原因时的「原因未知」；再加「打开控制台」链接与登录提示
// （#1382）。合计行的「不全」小标是静态文字，照合计行其他标签由服务端语言直接内联，不进这里。字面量里不能出现 };
// ——e2e 测试靠它截取这一段。
// / The factory page's (#1322) copy bundle: the five count names (the cards' cells), the controller's three
// states, the three error notes (err is a prototype-less object — the code comes from the server's response, and
// __proto__ / constructor-like keys must not read inherited values), the launch command, the "current project ·
// not registered" tag and the registration command (#1409, the command using the launch command's {p}
// placeholder), the empty-registry note's title and body (#1409), the unreadable registry and the load failure,
// plus the review / stuck side texts (#1380): the stale card's data time, the stuck list's heading and "reason
// unknown", and the "open console" link with its sign-in hint (#1382). The totals row's "incomplete" tag is
// static text inlined in the server's language like the row's other labels, so it stays out of here. The literal
// must never contain }; — the e2e test slices it at that.
var FC = {
  c: { running: label("fc-c-running"), merged: label("fc-c-merged"), review: label("fc-c-review"), stuck: label("fc-c-stuck"), revert: label("fc-c-revert") },
  on: label("fc-on"),
  off: label("fc-off"),
  other: label("fc-other"),
  err: Object.assign(Object.create(null), { missing: label("fc-err-missing"), notProject: label("fc-err-notProject"), broken: label("fc-err-broken") }),
  cmd: label("fc-cmd"),
  unreg: label("fc-unreg"),
  regCmd: label("fc-reg-cmd"),
  emptyGuide: label("fc-empty-guide"),
  emptyNote: label("fc-empty-note"),
  regfail: label("fc-regfail"),
  fail: label("fc-fail-msg"),
  asOf: label("fc-as-of"),
  noReason: label("fc-no-reason"),
  stuckList: label("fc-stuck-list"),
  more: label("fc-more"),
  open: label("fc-open"),
  openHint: label("fc-open-hint")
};
// 看板五列的页面顺序（待开工 → 已合并），键名照快照 board.columns。 / The board's five columns in page order
// (to do → merged), the keys matching the snapshot's board.columns.
var BD_COL_KEYS = ["todo", "running", "stuck", "review", "merged"];
// 议题页队列卡片的空状态（§6 三件事：现状、为什么、可以做什么）。 / The issue page's queue-card empty state
// (the three §6 things: the state now, why, and what to do).
var QUEUE_EMPTY = {
  none: label("q-empty-none"),
  notIn: label("q-empty-notin"),
  act: label("q-empty-act"),
  // 已开 PR 的议题队列卡（#1157）：一句话前半 + 后半，PR 号夹在中间做链接（safeUrl 不过就写纯文本号）。
  // The queue card of an issue with an open PR (#1157): the sentence's two halves with the PR number between them
  // as the link (a bare-text number when safeUrl passes nothing).
  prOpenPre: label("q-pr-open-pre"),
  prOpenPost: label("q-pr-open-post"),
  // 待办还没拉到 pr 字段（#1174）：整句兜底，不出 only.txt 提示。 / The to-do hasn't pulled the pr field yet
  // (#1174): one whole-sentence fallback, never the only.txt advice.
  prNoId: label("q-pr-noid")
};
var LOC = {
  run: label("loc-run"),
  todo: label("loc-todo"),
  queue: label("loc-queue")
};
// 状态三重编码（§4）的图标 + 颜色类两重：待办四类与队列五态（文字一重走 TODO_LABEL / QUEUE_LABEL；ended 是
// #1182 的派生态：对勾 + 灰——交付已收尾只是快照没跟上，不用 running 蓝也不算失败红；gone 是 #1184 之二的
// 派生态：圆内问号 + 灰——「可能」已关闭只是从依赖面板反推的疑点，不能说成确定的已结束）。
// The icon + color-class legs of the state triple encoding (§4): the four to-do kinds and the five queue states
// (the text leg rides TODO_LABEL / QUEUE_LABEL; "ended" is #1182's derived state: a check in gray — the delivery
// has wrapped up and only the snapshot lags, so neither running's blue nor a failure's red; "gone" is #1184's part
// two, derived too: a question mark in a circle in gray — "possibly" closed is only an inference from the deps
// panel and must never read as a confirmed end).
var TODO_STATE = {
  stuck: { icon: "i-action", cls: "t-action" },
  prOpen: { icon: "i-clock", cls: "t-warn" },
  needsTriage: { icon: "i-warn", cls: "t-warn" },
  mainBroken: { icon: "i-action", cls: "t-action" }
};
var QUEUE_STATE = {
  running: { icon: "i-running", cls: "t-running" },
  scheduled: { icon: "i-clock", cls: "" },
  ended: { icon: "i-check", cls: "t-idle" },
  gone: { icon: "i-unknown", cls: "t-idle" },
  skipped: { icon: "i-idle", cls: "t-idle" }
};
// 展开着的门槛日志尾部按议题号记住，SSE 刷新后保持；用无原型对象避免 __proto__ 这类键。 / Gate-log tails stay open by issue across SSE refreshes; a prototype-less object keeps __proto__-like keys out.
var expanded = Object.create(null);
var last = null;
// 超过这么久没收到推送就不再算实时，「刷新于 N 秒前」整项露出（服务端每 2 秒推一次，5 秒 = 漏了两帧还多）。
// Past this long without a frame we're no longer live and the "refreshed N seconds ago" entry shows (the server
// pushes every 2s, so 5s means two missed frames and more).
var STALE_MS = 5000;
// SSE 是否已连上（onopen 置真、onerror 置假）：不能用「sseDownAt === null」代替，首次 onopen 之前它也是 null。
// Whether SSE is connected (true on open, false on error): "sseDownAt === null" won't do — it is also null
// before the first open.
var connected = false;
// 最近一次收到推送的时刻（onmessage 解析成功、show 之后写，不在 renderStrip 里写——行展开回调会重跑它，把
// 点击误判成刚收到）：「刷新于 N 秒前」从这里起算。 / The moment the last frame arrived (written in onmessage
// after it parses and renders, not in renderStrip — the row-expand callback re-runs that and would mistake a
// click for a fresh frame): "refreshed N seconds ago" counts from it.
var recvAt = null;
// SSE 断开的时刻（onopen 清掉）：tickAgo 据此在 10 秒后顶「数据过期」横幅。 / When SSE went down (cleared by
// onopen): tickAgo raises the "data stale" banner 10 seconds after it.
var sseDownAt = null;
// 当前路由的议题号（已过纯数字校验），不在议题路由时为 null。 / The routed issue number (digit-checked already),
// null off the issue route.
var routedIssue = null;
// 当前可见路由区块的 id，j / k 在它里面找行。 / The visible route section's id; j / k look for rows inside it.
var visibleRoute = "route-overview";
// 议题号必须 1–9 位纯数字（快照与 URL 里的都不可信，拼链接 / hash 前先验）。 / An issue number is 1–9 pure digits
// (both the snapshot's and the URL's are untrusted; check before building any link or hash).
function isIssueNum(n) {
  return /^[0-9]{1,9}$/.test(String(n));
}
// 行可聚焦（§8）：tabindex=0 让 j / k 能移进来，Enter 执行主动作。 / Rows are focusable (§8): tabindex=0 lets
// j / k move onto them, Enter runs the primary action. 只认焦点就在行本身时的 Enter：行内按钮 / 链接冒上来的
// Enter 留给它们自己（不 preventDefault）。 / Only an Enter with the row itself focused counts: one bubbling up
// from a button or link inside the row is left to that control (no preventDefault). key 是行的稳定键（区块 +
// 议题号 / 交付号），每 2 秒重绘后靠它把焦点还回同一行；只用 setAttribute 写、getAttribute 比，不拼选择器。
// key is the row's stable key (section + issue / delivery number), used to hand the focus back to the same row
// after each 2-second redraw; written with setAttribute and compared with getAttribute, never spliced into a
// selector.
function focusRow(tr, primary, key) {
  tr.setAttribute("tabindex", "0");
  if (key !== null && key !== undefined) tr.setAttribute("data-row-key", key);
  tr.addEventListener("keydown", function (e) {
    if (e.target !== tr) return;
    if (e.key === "Enter") {
      e.preventDefault();
      primary();
    }
  });
}
function label(id) { return document.getElementById(id).textContent; }
// 英文计数在 n 为 1 时选单数句（sc-narrow 的先例）：中文没有单复数，两份 span 写同一句；{n} / {m} 由调用处
// 照常替换。 / English counts pick the singular sentence at n = 1 (the sc-narrow precedent): Chinese has no
// plural and writes the same sentence in both spans; {n} / {m} are replaced at the call site as usual.
function pickCount(one, many, n) { return n === 1 ? one : many; }
function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}
// 已用时长在前端按快照时间算（写法统一走 dur，#1145）；startedAt 缺（老格式交付 ID）或晚于快照时显示 —。
// / Elapsed is computed here from the snapshot time (the wording rides the shared dur, #1145); — shows when
// startedAt is missing (an old delivery id) or later than the snapshot.
function elapsed(startedAt, at) {
  if (!startedAt) return "—";
  var ms = Date.parse(at) - Date.parse(startedAt);
  if (!(ms >= 0)) return "—";
  return dur(ms);
}
// token 数的紧凑写法（#1116）：中文用 万 / 亿、英文用 K / M / B，保留 1 位小数、去掉末尾的 .0；不足一万
//（英文不足一千）照写原数，0 与取不到照写 0。先按 1 位小数四舍五入、整数部分越过本级上限（中文 1 万、英文
// 1 千）再升一级（99995000 → 1 亿、999950 → 1M，不显示 10000 万 / 1000K）。自包含：不碰 DOM、不调 label()，
// 测试把函数源码抠出去执行，所以函数体里不能有顶格的 }。
// Compact notation for token counts (#1116): 万 / 亿 in Chinese, K / M / B in English, one decimal place with a
// trailing .0 stripped; below 一万 (a thousand in English) the raw number prints, 0 and missing print as 0. Round
// to one decimal first and promote once the integer part crosses this level's ceiling (10000 万 in Chinese, 1000
// in English: 99995000 → 1 亿, 999950 → 1M — never 10000 万 / 1000K). Self-contained: no DOM, no label(); tests
// lift the function source out and run it, so no top-level } inside the body.
function compactTokens(n, lang) {
  if (!(n > 0)) return "0";
  var zh = lang !== "en";
  // [单位, 这一级的门槛, 升一级的整数上限]。 / [unit, this level's threshold, the integer ceiling that promotes].
  var units = zh
    ? [["万", 10000, 10000], ["亿", 100000000, Infinity]]
    : [["K", 1000, 1000], ["M", 1000000, 1000], ["B", 1000000000, Infinity]];
  if (n < units[0][1]) return String(n);
  // 循环至少跑 i=0（上面挡住了小于最小门槛的数）。 / The loop always runs i=0 (the guard above catches numbers
  // below the smallest threshold).
  var name = "";
  var v = 0;
  for (var i = 0; i < units.length; i++) {
    v = n / units[i][1];
    name = units[i][0];
    if (Math.round(v) < units[i][2]) break;
  }
  var s = (Math.round(v * 10) / 10).toFixed(1);
  // 去掉末尾的 .0（字符串判断，不用正则：模板串里反斜杠要写两遍）。 / Strip the trailing .0 (string check, no
  // regex: backslashes double inside the template string).
  if (s.length > 2 && s.slice(-2) === ".0") s = s.slice(0, s.length - 2);
  return s + (zh ? " " : "") + name;
}
// token 数的千分位（#1116）：完整数放单元格 title；不调 toLocaleString()，理由同 fmtT。 / Thousands separators
// for token counts (#1116): the full number rides the cell's title; no toLocaleString(), same reason as fmtT.
function groupTokens(n) {
  var s = String(n);
  var out = "";
  for (var i = 0; i < s.length; i++) {
    var left = s.length - i;
    out += s.charAt(i);
    if (left > 1 && (left - 1) % 3 === 0) out += ",";
  }
  return out;
}
function tailRow(r) {
  var tr = document.createElement("tr");
  var td = document.createElement("td");
  td.colSpan = 5;
  var pre = document.createElement("pre");
  pre.id = "tail-" + r.issue;
  // 没有日志尾巴时显示「暂无日志」（muted），不是一片空白（#1285）。 / With no log tail, show "No log yet"
  // (muted) instead of a blank block (#1285).
  var tail = r.gateTail || [];
  if (tail.length > 0) {
    pre.textContent = tail.join("\\n");
  } else {
    pre.className = "tail-nolog";
    pre.textContent = label("run-nolog");
  }
  td.appendChild(pre);
  tr.appendChild(td);
  return tr;
}
// 建一个操作按钮：点击不当成所在行的展开（stopPropagation）；给 path 且 actBusy 命中就建成禁用 + 处理中
// （#1241：表格每 2 秒随 SSE 帧重建，不查表忙碌态会被冲掉）；点击回调收到按钮本身，好把结果写进它所在的卡。 /
// Builds an action button: its click must not count as the containing row's expand toggle (stopPropagation);
// with a path and an actBusy hit it builds disabled at "working" (#1241: tables rebuild with every 2s SSE
// frame, and without the map the busy state would be wiped); the click callback gets the button so the result
// can land in the card around it.
function opButton(text, fn, path) {
  var b = document.createElement("button");
  var busy = !!path && !!actBusy[path];
  b.textContent = busy ? ACT.busy : text;
  b.disabled = busy;
  b.onclick = function (e) {
    e.stopPropagation();
    fn(b);
  };
  return b;
}
// 卡片内的就近结果（#1241）：在被点按钮所在卡片里（表格之外）找或建一条 p.act-note，textContent 写结果
//（ADR 0018：不可信文本不走 innerHTML），成功 t-ok、失败 t-action；淡出定时器照 toast 的写法，重复点击
// 重置，到点先淡出（opacity 过渡）、过渡走完再整行藏起不留空占位。card 拿不到（点击时按钮不在卡里）就只
// 留顶部 action-msg 一行。
// / The card-local result (#1241): finds or makes a p.act-note inside the clicked button's card (outside the
// table) and writes the result through textContent (ADR 0018: untrusted text never touches innerHTML), t-ok on
// success and t-action on failure; the fade timer follows toast's shape, reset by a repeat click, fading on
// expiry (the opacity transition) and hiding the line once that transition is done so no placeholder space
// stays behind. Without a card (the button sat outside one at click time) only the top action-msg line stays.
function actNote(card, text, ok) {
  if (!card) return;
  var note = card.querySelector("p.act-note");
  if (!note) {
    note = document.createElement("p");
    card.appendChild(note);
  }
  note.hidden = false;
  note.textContent = text;
  note.className = "act-note " + (ok ? "t-ok" : "t-action") + " act-show";
  if (note.fadeTimer) clearTimeout(note.fadeTimer);
  note.fadeTimer = setTimeout(function () {
    note.fadeTimer = null;
    note.classList.remove("act-show");
    setTimeout(function () {
      if (!note.fadeTimer) {
        note.hidden = true;
        note.textContent = "";
      }
    }, 250);
  }, 5000);
}
// 一次控制台操作（#685）：取消 / 清除先弹窗确认（重试 / 恢复不弹，ask 不传就不问），确认后先 GET /api/nonce
// 取新的一次性 nonce，再 POST（nonce 放 x-sandpipe-nonce 头）。结果就近写在被点按钮所在卡片里（#1241：只写
// 页面顶部时离按钮 700 多像素，用户在卡片附近看不到任何反应，以为点了没生效），几秒后淡出；顶部 action-msg
// 照旧保留（role=status 给读屏）。进 busy 先记 actBusy、按钮禁用 + 处理中，返回后（成功 / 失败 / 网络错都要，
// 网络错不解忙按钮会一直禁用）删账重画；card 在点击时先取好——busy 期间 SSE 重建表格会把按钮换掉，
// closest 就找不到了，卡片本身不会重建。
// / One console action (#685): cancel / clear confirm first (retry / resume don't — no ask, no dialog), then a
// fresh one-time nonce comes from GET /api/nonce before the POST (in the x-sandpipe-nonce header). The result
// lands in the clicked button's card (#1241: top-of-page only sat 700px away from the button, so nothing seemed
// to happen where the user clicked), fading out after a few seconds; the top action-msg stays as is (role=status
// for screen readers). Busy books actBusy and disables the button at "working"; on return (success, failure or
// network error — a network error left unhandled would keep the button disabled forever) the booking drops and
// the view redraws; the card is captured at click time — a mid-busy SSE rebuild swaps the button out and
// closest would miss, while the card itself never rebuilds. The button's own label is also captured: the
// clear-all button never rebuilds (outside show's redraw), so its "working" text must be put back by hand —
// a rebuilt table button gets its label back from the rebuild either way.
function action(path, ask, btn) {
  if (ask && !confirm(ask)) return;
  var msg = document.getElementById("action-msg");
  var card = btn && btn.closest ? btn.closest("section.card") : null;
  var orig = btn ? btn.textContent : null;
  actBusy[path] = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = ACT.busy;
  }
  fetch("/api/nonce").then(function (r) { return r.json(); }).then(function (n) {
    return fetch(path, { method: "POST", headers: { "x-sandpipe-nonce": n.nonce } });
  }).then(function (r) { return r.json(); }).then(function (out) {
    msg.textContent = out.message;
    actNote(card, out.message, out.ok);
  }).catch(function () {
    msg.textContent = ACT.failed;
    actNote(card, ACT.failed, false);
  }).then(function () {
    delete actBusy[path];
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
    if (last) show(last);
  });
}
// 项目经验规则的写操作（#1331，照 action 的流程）：教训接口只收表单（content-type 不是
// application/x-www-form-urlencoded 服务端回 415，#1330），所以这一份带表单头与 body 再发——采纳 / 驳回 /
// 删除不改文本时 body 是空串，修改后采纳是 text=<encodeURIComponent 过的文本>（弹窗提交构造，见
// submitLessonsEdit）。其余与 action 一致：ask 传了先 confirm、GET /api/nonce 取一次性 nonce（放
// x-sandpipe-nonce 头）、结果就近写进所在卡（actNote，教训区块在规则卡里，是 section.board-rules——规则卡
// 没有 .card 类，closest 只认 section.card 会拿 null）、顶部 action-msg 照旧
//（role=status 给读屏）、busy 记 actBusy（opButton 建按钮时查同一张表）、返回后（成功 / 失败 / 网络错都要，
// 网络错不解忙按钮会一直禁用）删账重绘。不改 action 本身——它服务不带 body 的老接口，动签名会波及全部写操作。
// / The project-lessons write (#1331, action's flow): the lesson routes only take a form (a non-urlencoded
// content-type answers 415 server-side, #1330), so this one sends the form header plus a body — adopt / reject /
// delete without an edit send an empty body, an adopt-as-edit sends text=<an encodeURIComponent'd text> (built by
// the dialog's submit, see submitLessonsEdit). Everything else matches action: confirm() first when ask is
// given, a one-time nonce from GET /api/nonce (in the x-sandpipe-nonce header), the result landing in the
// clicked button's card (actNote — the lessons section lives in the rules card, a section.board-rules; the rules
// card carries no .card class, so a closest looking only for section.card would come back null), the top
// action-msg as is (role=status
// for screen readers), busy booked into actBusy (opButton consults the same map when building buttons), and the
// booking dropped with a redraw on return (success, failure or network error alike — an unhandled network error
// would leave the button disabled forever). action itself stays untouched — it serves the older body-less
// endpoints, and touching its signature would ripple through every write.
function lessonPost(path, body, ask, btn) {
  if (ask && !confirm(ask)) return;
  var msg = document.getElementById("action-msg");
  var card = btn && btn.closest ? btn.closest("section.card, section.board-rules") : null;
  var orig = btn ? btn.textContent : null;
  actBusy[path] = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = ACT.busy;
  }
  fetch("/api/nonce").then(function (r) { return r.json(); }).then(function (n) {
    return fetch(path, { method: "POST", headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" }, body: body });
  }).then(function (r) { return r.json(); }).then(function (out) {
    msg.textContent = out.message;
    actNote(card, out.message, out.ok);
  }).catch(function () {
    msg.textContent = ACT.failed;
    actNote(card, ACT.failed, false);
  }).then(function () {
    delete actBusy[path];
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
    if (last) show(last);
  });
}
function runRow(r, snap) {
  var tr = document.createElement("tr");
  // 阶段列与决定弹窗「卡在」共用时间线泳道名映射（#1228）：中文出「门槛」等映射名，认不出的键（含不在
  // 白名单的真实阶段 verify）一律回「其他阶段」，原始键名不出现在表里。
  // / The phase column shares the timeline lane-name map with the decide dialog's "stuck at" (#1228): Chinese
  // reads mapped names like "门槛", every unmapped key (including the real phase verify, not whitelisted) falls
  // back to "another stage", and a raw key name never shows in the table.
  var cells = [r.issue, r.delivery, tlLaneName(tlLabels(), r.phase), elapsed(r.startedAt, snap.at)];
  for (var i = 0; i < cells.length; i++) {
    var td = document.createElement("td");
    td.textContent = cells[i];
    // 阶段 / 已用时长两格窄屏不折行（#1284）：中文在 390px 下折成两行；class 只在窄屏媒体查询里生效，宽屏外观不变。
    // / The phase and elapsed cells don't fold onto two lines on narrow screens (#1284): Chinese wraps at 390px;
    // the class only takes effect in the narrow-screen media query, so wide screens look unchanged.
    if (i >= 2) td.className = "cell-nowrap";
    tr.appendChild(td);
  }
  var ops = document.createElement("td");
  // 路径算一次给两处用：opButton 查 actBusy 建忙碌态，点击回调查 actBusy 记账（#1241）。 / The path is computed
  // once for both uses: opButton consults actBusy to build the busy state, the click callback books actBusy
  // (#1241).
  var cancelPath = "/api/cancel/" + encodeURIComponent(r.delivery);
  var retryPath = "/api/retry/" + encodeURIComponent(r.delivery);
  var resumePath = "/api/resume/" + encodeURIComponent(r.delivery);
  ops.appendChild(opButton(ACT.cancel, function (b) { action(cancelPath, ACT.confirmCancel, b); }, cancelPath));
  ops.appendChild(document.createTextNode(" "));
  ops.appendChild(opButton(ACT.retry, function (b) { action(retryPath, null, b); }, retryPath));
  ops.appendChild(document.createTextNode(" "));
  ops.appendChild(opButton(ACT.resume, function (b) { action(resumePath, null, b); }, resumePath));
  tr.appendChild(ops);
  tr.className = "run-row";
  // 点一行展开 / 收起这个议题的门槛日志尾部；Enter 的主动作同——不是取消，取消是危险操作不绑 Enter（§6）。
  // Clicking a row toggles this ticket's gate-log tail; Enter's primary action is the same — not cancel, which is
  // dangerous and never binds to Enter (§6).
  var toggle = function () {
    expanded[r.issue] = !expanded[r.issue];
    if (last) show(last);
  };
  tr.onclick = toggle;
  focusRow(tr, toggle, "run:" + r.delivery);
  return tr;
}
function renderRunning(snap) {
  var running = snap.running || [];
  var table = document.getElementById("running");
  var empty = document.getElementById("running-empty");
  // 控制器离线：运行面板换成空状态（现状 + 为什么 + 可以做什么，§6），表收起；在线照旧。 / With the controller
  // offline the runs panel swaps to an empty state (situation + why + what to do, §6) and the table tucks away;
  // online stays as before.
  var off = snap.controller === "offline";
  table.hidden = off || running.length === 0;
  empty.hidden = !(off || running.length === 0);
  document.getElementById("running-empty-title").textContent = off ? LABEL.offline : RUN_EMPTY.none;
  document.getElementById("running-empty-body").textContent = off ? RUN_EMPTY.offline : "";
  var body = document.getElementById("running-body");
  body.textContent = "";
  running.forEach(function (r) {
    body.appendChild(runRow(r, snap));
    if (expanded[r.issue]) body.appendChild(tailRow(r));
  });
}
function head(table, ids, cls) {
  var tr = document.createElement("tr");
  ids.forEach(function (id, i) {
    var th = document.createElement("th");
    th.textContent = label(id);
    // cls 可选：按列给 th 加 class（如用量表数字列的 num 右对齐）。 / cls is optional: per-column classes on
    // the th (e.g. num, right-aligning the usage table's numeric columns).
    if (cls && cls[i]) th.className = cls[i];
    tr.appendChild(th);
  });
  table.appendChild(tr);
}
function row(table, cs) {
  var tr = document.createElement("tr");
  cs.forEach(function (c) {
    var td = document.createElement("td");
    if (c.btn) td.appendChild(opButton(c.btn.text, c.btn.fn, c.btn.path));
    else if (c.tag) {
      // tag：状态格后面追加的小标（如「⚠ 遗留」，图标加文字，不只靠颜色）。 / tag: a small mark appended
      // after the cell's text (say "⚠ leftover" — icon plus text, never color alone).
      td.textContent = c.text;
      var tg = document.createElement("span");
      tg.className = "stale-tag";
      tg.textContent = c.tag;
      td.appendChild(tg);
    }
    else td.textContent = c.text;
    // title 放完整文本（如用量数字的千分位原数），悬停可见。 / title carries the full text (e.g. the usage
    // number with separators), visible on hover.
    if (c.title) td.title = c.title;
    if (c.cls) td.className = c.cls;
    if (c.span) td.colSpan = c.span;
    tr.appendChild(td);
  });
  table.appendChild(tr);
}
// 链接只认 https:// 开头的 url：标题来自不可信作者，其余一律按纯文本渲染、不当链接。 / Only a url starting
// with https:// becomes a link: titles come from untrusted authors, everything else renders as plain text.
function safeUrl(url) {
  return typeof url === "string" && url.indexOf("https://") === 0 ? url : null;
}
function todoItem(it) {
  var li = document.createElement("li");
  // prOpen 行（#1174）直接用收件箱的同一句话（inboxSentence）：类别已在句首，不再单写一格；链接优先
  // safeUrl 过的 PR 链接、没有退回议题链接（inboxRow 的 usePr 口径）。其余 kind 照旧「类别 #议题号 标题」，
  // 类别单独一格。行键 todo:kind:issue 不动。
  // / A prOpen row (#1174) reuses the inbox's own sentence (inboxSentence): the kind already leads the sentence,
  // so no separate cell; the link prefers the safeUrl-screened PR link and falls back to the issue link
  // (inboxRow's usePr rule). The other kinds keep "kind #issue title" with the kind in its own cell. The row
  // key todo:kind:issue stays.
  var isPr = !!it && it.kind === "prOpen";
  var url = isPr ? (safeUrl(it.pr && it.pr.url) || safeUrl(it.url)) : safeUrl(it.url);
  if (!isPr) {
    var kind = document.createElement("span");
    kind.textContent = lblOf(TODO_LABEL, it.kind) + " ";
    li.appendChild(kind);
  }
  var title = document.createElement(url ? "a" : "span");
  // textContent 只写值，不碰 innerHTML：标题里的 <script> 之类永远是文本。 / textContent only ever writes, never
  // innerHTML: a <script> inside a title stays text forever.
  title.textContent = isPr ? inboxSentence(it) : "#" + it.issue + " " + it.title;
  if (url) {
    title.href = url;
    title.target = "_blank";
    title.rel = "noopener";
  }
  li.appendChild(title);
  // 有链接的待办行可聚焦，Enter 打开（§8：行支持 Enter）。 / A to-do row with a link is focusable and Enter opens
  // it (§8: rows support Enter).
  if (url) focusRow(li, function () { window.open(url, "_blank", "noopener"); }, isIssueNum(it.issue) ? "todo:" + it.kind + ":" + it.issue : null);
  return li;
}
// 待办面板（控制台 5，#686）：meta 行写拉取时间（没拉过「尚未拉取」；失败「拉取失败，数据来自 <上次时间>」
// 加脱敏后的原因），旧条目照常列出。 / The to-do panel (console 5, #686): the meta line carries the fetch time
// ("not fetched yet" before any; on failure "fetch failed; data from <last time>" plus the redacted reason), with
// the old items still listed.
function renderTodo(snap) {
  var todo = snap.todo;
  var items = (todo && todo.items) || [];
  var meta = document.getElementById("todo-meta");
  // 拉取时刻走 fmtShort 短格式（#1145：当天 HH:MM、跨天 MM/DD HH:MM，不露 ISO 原文），完整 ISO 放 title
  // 悬停可见、没拉过清掉 title（照 renderStrip 的写法）。 / The fetch moment rides fmtShort's short format
  // (#1145: HH:MM the same day, MM/DD HH:MM across days, the raw ISO never shows) with the full ISO on the
  // hover title, cleared when never fetched (renderStrip's pattern).
  if (todo && todo.error) {
    // gh 报错原文不摆上正文（#1230）：正文只写本地化说明（「拉取失败，数据来自 <短时刻>」），原文连完整
    // ISO 时刻一起进 title 悬停可见——两行，第一行 ISO、第二行报错原文；没拉过只放报错原文。gh 的报错
    // 服务端已脱敏截断，但仍是外部文本，一律走属性而不是正文。
    // / The raw gh error never lands in the body text (#1230): the body carries only the localized note
    // ("fetch failed; data from <short moment>"), while the raw text joins the full ISO moment on the hover
    // title — two lines, the ISO first then the error; with no fetch moment yet the error rides alone. The gh
    // error is redacted and capped server-side, but still outside text — always an attribute, never the body.
    meta.textContent = TODO_META.failed + " " + (todo.fetchedAt ? fmtShort(todo.fetchedAt, Date.now()) : "—");
    if (todo.fetchedAt) meta.setAttribute("title", todo.fetchedAt + "\\n" + todo.error);
    else meta.setAttribute("title", todo.error);
  } else if (todo && todo.fetchedAt) {
    meta.textContent = TODO_META.fetched + " " + fmtShort(todo.fetchedAt, Date.now());
    meta.setAttribute("title", todo.fetchedAt);
  } else {
    meta.textContent = TODO_META.pending;
    meta.removeAttribute("title");
  }
  var list = document.getElementById("todo-list");
  list.textContent = "";
  items.forEach(function (it) {
    list.appendChild(todoItem(it));
  });
  document.getElementById("todo-empty").hidden = items.length !== 0;
}
// 收件箱（#1007，docs/design/console.md §1、§6）：快照待办按通知级别重排——需要动作（stuck、prOpen、
// mainBroken）在提醒（needsTriage）前、同级等待从长到短；后端 buildTodo 的排序是先超时再时长，不是同一口径，
// 不直接重用。一行 = 未读点 + 级别徽章 + 一句话（类别 + #号 + 标题）+ 等待时长（过了 24 小时另标「已超时」）
// + 一个主按钮 + ⋯ 菜单。stuck 行的主按钮是「做决定」（#1008，开人工决定弹窗、不标已读），其余行点主按钮或
// 菜单「标为已读」即已读；未读只存浏览器 localStorage（键 sandpipe-console-read，ADR 0020）。新出现的需要
// 动作项红淡底高亮 3 秒（定时器褪去）并经 aria-live 播报一句；首帧只记录——刷新页面不能把已有项全闪一遍。
// 标题 / 链接来自 forge（不可信）：一律 textContent，链接只认 safeUrl 过的 https://。页面每 2 秒整块重绘：
// 开着的菜单和高亮窗口按行键跨帧保持。
// The inbox (#1007, docs/design/console.md §1 and §6): the snapshot's to-dos re-sorted by notification level —
// action (stuck, prOpen, mainBroken) before reminders (needsTriage), longest-waited first within a level; the
// backend buildTodo's order is overdue-first then duration, a different rule not reused as is. One row = an
// unread dot + a level badge + one sentence (kind + #n + title) + the wait (past 24 hours an "overdue" flag
// joins) + one primary button + a ⋯ menu. A stuck row's primary button is "Decide" (#1008, opening the decide
// dialog, never marking read); the other rows mark read by the primary button or the menu's "mark read", with
// unread state living only in browser localStorage (key sandpipe-console-read, ADR 0020). A newly seen
// action-level row flashes a faint red for 3 seconds (a timer fades it) and gets one aria-live sentence; the
// first frame only records — a page reload must not re-flash everything already there. Titles and links come
// from the forge (untrusted): textContent only, links only take safeUrl-screened https:// urls. The page
// redraws wholesale every 2 seconds: an open menu and the flash window both carry across frames by row key.
var READ_KEY = "sandpipe-console-read";
var IB = {
  act: label("ib-act"),
  rem: label("ib-rem"),
  overdue: label("ib-overdue"),
  open: label("ib-open"),
  openPr: label("ib-openpr"),
  copy: label("ib-copy"),
  markRead: label("ib-markread"),
  markUnread: label("ib-markunread"),
  more: label("ib-more"),
  wait: label("ib-wait"),
  prIssue: label("ib-pr-issue"),
  prNoId: label("ib-pr-noid"),
  // #1220：出错停下卡住行的句子括注（左右括号）与没归到类的短标签。 / #1220: an error-stopped stuck row's
  // sentence note (both parentheses) and the unclassified row's short label.
  stCatPre: label("ib-st-cat-pre"),
  stCatPost: label("ib-st-cat-post"),
  stError: label("ib-st-error"),
  livePre: label("ib-live-pre"),
  liveWait: label("ib-live-wait"),
  emptyNone: label("ib-empty-none"),
  emptyPending: label("ib-empty-pending"),
  emptyNoData: label("ib-empty-nodata")
};
// 人工决定弹窗（#1008）的动态文案：open 是待决定 stuck 行的主按钮（#1220：出错停下的行换「打开议题」）、
// submitted 是待确认态按钮、decFmt / textFmt 是决定评论的两条模板（藏进 dc-decfmt / dc-textfmt 的 span，
// 永远评论语言），cons 是后果预览句（{n}/{c} 占位）；stageFmt / waitedFmt / reasonLink / reasonFallback 是
// #1220 的卡在行（#1224：没有阶段时整行退成只写已等的 waitedFmt）与原因兜底。都整串换、只用 split().join()
// （见后果预览处的注释）。 / The decide dialog's (#1008) dynamic copy: open is a decide-mode stuck row's primary
// button (#1220: an error-stopped row swaps to "Open issue"), submitted the pending-state button, decFmt /
// textFmt the two decision-comment templates (hidden in the dc-decfmt / dc-textfmt spans, always the comment
// language), cons the consequence sentence ({n}/{c} placeholders); stageFmt / waitedFmt / reasonLink /
// reasonFallback are #1220's stuck-at line (#1224: with no stage the whole line degrades to waitedFmt, the
// waited-only sentence) and reason fallbacks. All swapped whole, split().join() only (see the consequence
// preview's note).
var DC = {
  title: label("dc-title"),
  open: label("dc-open"),
  write: label("dc-write"),
  cons: label("dc-consfmt"),
  submitted: label("dc-submitted"),
  toast: label("dc-toast"),
  decFmt: label("dc-decfmt"),
  textFmt: label("dc-textfmt"),
  // #1220：「卡在」行模板（{s} / {d} 占位）与没有阶段时只写已等的兜底模板（#1224）、原因摘录档的链接文字和
  // 取不到评论的固定句。 / #1220: the "stuck at" line's template ({s} / {d} placeholders) and the waited-only
  // fallback template for when there is no stage (#1224), the excerpt tier's link text and the fixed sentence
  // for when no comment could be read.
  stageFmt: label("dc-stage-fmt"),
  waitedFmt: label("dc-waited-fmt"),
  reasonLink: label("dc-reason-link"),
  reasonFallback: label("dc-reason-fallback")
};
// 暂停 / 恢复弹窗（#1057）的动态文案：菜单 / 详情按钮随 pausedHere 在 pause / resume 之间切、标题按方向分
// pause / resume 两段（评审意见 6：不再共用一个「暂停 / 恢复议题 #n」）、cons 是后果说明、run 是「同时取消
// 当前运行」勾选框文字、toast 确认。都整串换、只用 split().join()。 / The pause / resume dialog's (#1057)
// dynamic copy: the menu / detail button swaps between pause and resume by pausedHere, the title comes in two
// per-direction pieces pause / resume (review note 6: no more one shared "Pause / resume issue #n"), cons the
// consequence sentence, run the "also cancel the current run" checkbox text, toast the confirmation. All swapped
// whole, split().join() only.
var PA = {
  titlePause: label("pa-title-pause"),
  titleResume: label("pa-title-resume"),
  pause: label("ib-pause"),
  resume: label("ib-resume"),
  consPause: label("pa-cons-pause"),
  consResume: label("pa-cons-resume"),
  run: label("pa-run"),
  toastPause: label("pa-toast-pause"),
  toastResume: label("pa-toast-resume")
};
// 设置页（#1058）的文案对象，照 PA 的口诀：全部来自隐藏 span。 / The settings page's (#1058) copy object, PA's
// pattern: everything comes from hidden spans.
var SC = {
  title: label("sc-title"),
  cons: label("sc-cons"),
  consNew: label("sc-cons-new"),
  stale: label("sc-stale"),
  diffAdd: label("sc-diff-add"),
  diffDrop: label("sc-diff-drop"),
  toast: label("sc-toast"),
  stateFile: label("sc-state-file"),
  stateFileEmpty: label("sc-state-file-empty"),
  stateEnv: label("sc-state-env"),
  stateEnvBroken: label("sc-state-env-broken"),
  stateNone: label("sc-state-none"),
  narrow: label("sc-narrow"),
  narrowOne: label("sc-narrow-one")
};
// 通知目标表（#1060）的文案对象，照 SC 的口诀：全部来自隐藏 span。 / The notify-targets table's (#1060) copy
// object, SC's pattern: everything comes from hidden spans.
var NT = {
  format: label("nt-format"),
  env: label("nt-env"),
  level: label("nt-level"),
  state: label("nt-state"),
  set: label("nt-set"),
  unset: label("nt-unset"),
  secretSet: label("nt-secret-set"),
  secretUnset: label("nt-secret-unset")
};
// 放行受保护 PR 弹窗（#1059）的动态文案：menu 是 prOpen 行 ⋯ 菜单项、title 带占位 {n}（PR 号）、cons 带占位
// {n}（PR 号）与 {i}（议题号）、prLabel 输入提示、toast 确认。都整串换、只用 split().join()。 / The
// allow-protected-PR dialog's (#1059) dynamic copy: menu the prOpen row's ⋯ menu item, title carrying the {n} (PR
// number) placeholder, cons carrying {n} (PR number) and {i} (issue number), prLabel the input hint, toast the
// confirmation. All swapped whole, split().join() only.
var AP = {
  menu: label("ib-allow"),
  title: label("ap-title"),
  cons: label("ap-cons"),
  prLabel: label("ap-pr-label"),
  toast: label("ap-toast"),
  scopeLoading: label("ap-scope-loading"),
  issueLink: label("ap-issue-link"),
  pathsHead: label("ap-paths-head"),
  pathsMore: label("ap-paths-more")
};
// 一句话派活（#1310）的动态文案，照 AP 的口诀：全部来自隐藏 span。 / One-line dispatch's (#1310) dynamic
// copy, AP's pattern: everything comes from hidden spans.
var DP = {
  empty: label("dp-empty"),
  failed: label("dp-failed"),
  title: label("dp-title"),
  labelsHead: label("dp-labels-head"),
  resultFmt: label("dp-result-fmt"),
  view: label("dp-view"),
  unrestricted: label("dp-unrestricted"),
  maybeCreated: label("dp-maybe-created"),
  // #1358：取消钮的两份文字——确认钮收起后改「关闭」、重开预览恢复「取消」。 / #1358: the cancel button's two
  // texts — "Close" once the confirm button folds, "Cancel" restored on a reopened preview.
  close: label("dp-close-lbl"),
  cancel: label("dp-cancel-lbl")
};
// kind → 通知级别（§9：needs-triage 归提醒级；认不出的 kind 也按提醒处理）。无原型对象：键来自快照。
// kind → notification level (§9: needs-triage sits at reminder; unknown kinds count as reminders too). A
// prototype-less object: the keys come from the snapshot.
var LEVEL = Object.create(null);
LEVEL.stuck = "act";
LEVEL.prOpen = "act";
LEVEL.mainBroken = "act";
LEVEL.needsTriage = "rem";
// 已读集合（ADR 0020）：localStorage 里的字符串数组（项的身份 kind:issue:pr），坏 JSON / 非数组 / 非字符串
// 项当空，最多 500 条、超出丢最旧；读写都 try/catch（同主题键的写法），存不进时本次会话内仍然生效。
// The read set (ADR 0020): a string array in localStorage (a row's identity kind:issue:pr); bad JSON /
// non-arrays / non-string entries count as empty, capped at 500 with the oldest dropped; reads and writes both
// try/catch (the theme key's pattern), and when storing fails the state still holds for this visit.
var readIds = null;
function loadReads() {
  if (readIds !== null) return readIds;
  try {
    var raw = localStorage.getItem(READ_KEY);
    var arr = raw === null ? [] : JSON.parse(raw);
    readIds = Array.isArray(arr) ? arr.filter(function (x) { return typeof x === "string"; }).slice(-500) : [];
  } catch (e) {
    readIds = [];
  }
  return readIds;
}
function saveReads() {
  try {
    localStorage.setItem(READ_KEY, JSON.stringify(readIds.slice(-500)));
  } catch (e) {
    // 存不进：本次会话内仍然生效。 / Storing failed: the state still holds for this visit.
  }
}
function readKeyOf(it) {
  return it.kind + ":" + it.issue + ":" + (it.pr ? it.pr.id : "");
}
function isReadKey(key) {
  return loadReads().indexOf(key) >= 0;
}
function markReadKey(key, read) {
  var ids = loadReads();
  var at = ids.indexOf(key);
  if (read && at < 0) {
    ids.push(key);
    saveReads();
  } else if (!read && at >= 0) {
    ids.splice(at, 1);
    saveReads();
  }
}
// 开着菜单的行键（重绘后保持打开）、还在高亮窗口内的行键 → 出现时刻、行键 → 褪去定时器、首帧见过的行键
// （首帧全部记下、不高亮不播报）：都是无原型对象，键里有来自快照的议题号。 / The row key whose menu is open
// (kept across redraws), row keys still inside the flash window → when they appeared, row key → its fade timer,
// and row keys seen so far (the first frame records everything without flashing or announcing): all
// prototype-less, keys carry issue numbers from the snapshot.
var inboxMenuOpen = null;
var inboxNewAt = Object.create(null);
var inboxTimers = Object.create(null);
var inboxSeen = null;
// 已提交待确认的决定（#1008）：行键 → 提交时刻。提交成功立刻记、立即重绘把行换成「已提交」禁用态（不做
// 乐观删除——议题没真的摘标签前不藏行）；快照里该项消失且这次拉取晚于提交时刻才确认（confirmInboxPending），
// 只在页面内存里：刷新页面后待确认状态丢失，行恢复成「做决定」（服务端 decided / 409 兜底防重复发）。无原型
// 对象：键里有来自快照的议题号。 / Submitted decisions awaiting confirmation (#1008): row
// key → submit time. Noted the moment a submit succeeds, redrawing at once to swap the row to the disabled
// "submitted" state (no optimistic removal — the row never hides before the labels are really off); confirmed
// only when the item is gone from a snapshot fetched after the submit (confirmInboxPending). It lives in page
// memory only: a reload loses the pending state and the row reverts to "decide" (the server's decided / 409 guards
// against a duplicate post). A prototype-less object: keys carry issue numbers from the snapshot.
var inboxPending = Object.create(null);
// 按行键找行：遍历子节点比 data-row-key，不把键拼进任何选择器；行上写的是 focusRow 加了 "inbox:" 前缀的键
// （不和其他面板撞），这里拿同一个串比。 / Find a row by key: walk the children comparing data-row-key, never
// splicing the key into a selector; rows carry the "inbox:"-prefixed key focusRow wrote (no clash with other
// panels), so compare that very string.
function inboxRowByKey(key) {
  var list = document.getElementById("inbox-list");
  for (var i = 0; i < list.children.length; i++) {
    if (list.children[i].getAttribute("data-row-key") === "inbox:" + key) return list.children[i];
  }
  return null;
}
// 跨 2 秒重绘保留行内控件焦点（§8：菜单要能 Tab 到达，不能每帧把焦点甩回 body）：重绘前若焦点在某收件箱行的
// 主按钮 / ⋯ / 菜单项（或行本身，序号记 -1）上，记下行键和它在本行控件里的序号；重绘后按行键找回同一行、
// focus 同序号控件，找不到就不动。只管收件箱内部，全局 focusedRowKey / restoreRowFocus 的语义不变。
// Keep in-row control focus across the 2-second redraw (§8: the menu must stay Tab-reachable instead of
// dropping focus to body every frame): before the redraw, if focus sits on an inbox row's primary button / ⋯ /
// menu item (or the row itself, index -1), note the row key and that control's index within the row; afterwards
// find the same row by key and focus the control at that index, leaving things be when it's gone. Inbox-only:
// the global focusedRowKey / restoreRowFocus semantics stay put.
var INBOX_CONTROLS = ".ib-primary, .ib-more, .ib-menu button";
function inboxFocusNow() {
  var a = document.activeElement;
  var list = document.getElementById("inbox-list");
  if (!a || !list || !list.contains(a)) return null;
  for (var i = 0; i < list.children.length; i++) {
    var row = list.children[i];
    if (!row.contains(a)) continue;
    var rowKey = row.getAttribute("data-row-key");
    if (!rowKey || rowKey.indexOf("inbox:") !== 0) return null;
    if (row === a) return { key: rowKey.slice(6), at: -1 };
    var controls = row.querySelectorAll(INBOX_CONTROLS);
    for (var j = 0; j < controls.length; j++) {
      if (controls[j] === a) return { key: rowKey.slice(6), at: j };
    }
    return null;
  }
  return null;
}
function inboxFocusBack(keep) {
  if (keep === null) return;
  var row = inboxRowByKey(keep.key);
  if (!row) return;
  var c = keep.at < 0 ? row : row.querySelectorAll(INBOX_CONTROLS)[keep.at];
  if (c && document.activeElement !== c) c.focus();
}
function closeInboxMenu(backToTrigger) {
  var key = inboxMenuOpen;
  if (key === null) return;
  inboxMenuOpen = null;
  if (last) renderInbox(last);
  if (backToTrigger) {
    var row = inboxRowByKey(key);
    var btn = row && row.querySelector(".ib-more");
    if (btn) btn.focus();
  }
}
// 点菜单外部就关（#1049）：焦点不动（Esc 才还焦点）。菜单项自己会关菜单，监听里见到已关直接返回；⋯ / 菜单
// 内的点击要放行——⋯ 点击会经 onclick 重建整行，冒泡到 document 时 e.target 已是脱离 DOM 的旧按钮，必须用
// closest 判（对脱离节点也能匹配自身），contains 会一点开就被关掉。整页只有这一个 document 级 click 监听，
// 不与行展开冲突。
// An outside click closes the menu (#1049): focus stays put (only Esc hands it back). Menu items close it
// themselves, so the listener returns at once when it's already closed; clicks inside the ⋯ or the menu must
// pass — a ⋯ click rebuilds the whole row in its onclick, so by the time the event reaches document, e.target
// is the old detached button, and only closest decides right (it still matches a detached node against itself;
// contains would close the menu the moment it opens). This is the page's only document-level click listener,
// clashing with nothing.
document.addEventListener("click", function (e) {
  var tg = e.target;
  if (inboxMenuOpen === null || (tg && tg.closest && tg.closest(".ib-more, .ib-menu"))) return;
  closeInboxMenu(false);
});
function fadeNewInbox(key) {
  delete inboxNewAt[key];
  delete inboxTimers[key];
  var row = inboxRowByKey(key);
  if (row) row.classList.remove("ib-new");
}
function copyIssueNum(n) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(n).catch(function () {});
  } catch (e) {
    // 剪贴板不可用：静默失败（§6）。 / No usable clipboard: silent failure (§6).
  }
}
function inboxMenuItem(text, fn, disabled) {
  var b = document.createElement("button");
  b.type = "button";
  b.setAttribute("role", "menuitem");
  b.textContent = text;
  if (disabled) b.disabled = true;
  else b.onclick = fn;
  return b;
}
// 有没有 PR 号（#1174，kobe4cn 的决定）：只认 pr.id 是非空字符串。收件箱句子、队列卡、待办项三处共用这一个
// 判法，不再各写一份（收件箱原来要求非空字符串、队列卡只看真值，两处不一致）。
// Whether a PR number is available (#1174, kobe4cn's decision): only pr.id as a non-empty string counts. One
// check shared by the inbox sentence, the queue card and the to-do item, no longer one each (the inbox used to
// demand a non-empty string while the queue card took truthiness — the two disagreed).
function hasPrId(it) {
  return !!it && !!it.pr && typeof it.pr.id === "string" && it.pr.id !== "";
}
// 卡住行的两种口径（#1220）：出错停下（stuck.mode === "error"）的主按钮是「打开议题」、句子带归类短标签；
// 待决定（decide，含快照没带 stuck 字段的旧行）照旧开决定弹窗。it 来自快照（不可信）：字段畸形一律按
// decide 处理——弹窗里还有三级原因兜底，宁可多给信息，不给错分类。
// The two readings of a stuck row (#1220): stopped on error (stuck.mode === "error") gets "Open issue" as its
// primary button and a categorized sentence; awaiting a decision (decide, including legacy rows whose snapshot
// carries no stuck field) keeps the decide dialog. it comes from the snapshot (untrusted): malformed fields all
// read as decide — the dialog still has the three-tier reason fallback, better extra information than a wrong
// classification.
function stuckMode(it) {
  return it && it.stuck && it.stuck.mode === "error" ? "error" : "decide";
}
// 决定弹窗原因的三级兜底（#1220：永不为空）：问题原文 → 最新停评摘录（服务端已脱敏截 600）配 GitHub 链接 →
// 固定兜底句。url 经 safeUrl 筛（只放 https），筛掉的按没有链接处理；快照字段畸形走兜底。返回 { text, link }，
// link 可为 null。
// The decide dialog's reason in three fallback tiers (#1220: never empty): the question verbatim → the latest
// stop comment's excerpt (redacted and capped at 600 server-side) with the GitHub link → the fixed fallback
// sentence. url passes safeUrl (https only); a screened-out url reads as no link; malformed snapshot fields take
// the fallback. Returns { text, link }, link possibly null.
function decideReason(s, dc) {
  var reason = s && typeof s.reason === "string" ? s.reason : "";
  if (reason !== "") return { text: reason, link: null };
  var excerpt = s && typeof s.excerpt === "string" ? s.excerpt : "";
  var url = s && typeof s.url === "string" ? safeUrl(s.url) : null;
  if (excerpt !== "") return { text: excerpt, link: url };
  return { text: dc.reasonFallback, link: null };
}
// 「卡在：<阶段>，已等 <时长>」（#1220）：阶段先查时间线泳道名（laneName 注入；页面注入的 tlLaneName 对认不
// 出的键回「其他阶段」，不出原始键名，#1224）；没有阶段（服务端取不到，#1224）不再写「卡在：未知」，整行退
// 成只写已等的 waitedFmt；时长由注入的 dur 出（页面的 dur），waitedMs 非有限数按 waitedDur 写「—」不出
// 「已等 0 秒」（#1230）；行整个畸形也是已等 + 「—」。占位整串换、只用 split().join()（值里的 $ 序列不进
// 替换模式）。
// "Stuck at <stage>, waited <duration>" (#1220): the stage resolves through the timeline lane names first
// (laneName injected; the page-injected tlLaneName answers "another stage" for unmapped keys, never a raw key
// name, #1224); with no stage (the server couldn't pick one, #1224) the line no longer reads "stuck at unknown"
// and degrades to the waited-only waitedFmt; the duration comes from the injected dur (the page's dur), a
// non-finite waitedMs reads the em dash through waitedDur, never "waited 0s" (#1230); a wholly malformed row
// reads waited plus the dash. Placeholders swap whole, split().join() only ($ sequences in the values never
// read as replacement patterns).
function decideStage(it, dc, laneName, d) {
  var waited = waitedDur(it && it.waitedMs, d);
  var stage = it && it.stuck && typeof it.stuck.stage === "string" && it.stuck.stage !== "" ? laneName(it.stuck.stage) : null;
  if (stage === null) return dc.waitedFmt.split("{d}").join(waited);
  return dc.stageFmt.split("{s}").join(stage).split("{d}").join(waited);
}
// 收件箱行与 aria-live 播报共用的一句话（纯函数，#1157）：prOpen 且带 PR 时写「等审 PR #PR号（议题 #议题号）
// 标题」——总览写 PR 号、议题号另注，不把议题号冒充 PR 号；prOpen 拿不到 PR 号时（#1174）写「议题 #议题号
// 等审 PR 标题」，议题号不再跟在「PR」后面；出错停下的卡住行（#1220）写「卡住等人 #n（归类短标签） 标题」，
// 没归到类的短标签是「出错停下」；其余照旧「类别 #议题号 标题」。it 来自快照（不可信）：这里只
// 拼文本，写入走 textContent，标题里的 $ 序列不会被当成替换模式（占位整串 split/join）。
// The sentence shared by the inbox row and the aria-live announcement (pure, #1157): a prOpen item carrying a PR
// reads "PR awaiting review #PR (issue #issue) title" — the overview names the PR number and notes the issue
// number separately, never passing the issue number off as the PR's; a prOpen item without a PR number (#1174)
// reads "Issue #issue awaiting PR review title", the issue number no longer following "PR"; a stuck row stopped
// on error (#1220) reads "Stuck #issue (short category) title", the unclassified row's category reading
// "stopped on error"; the rest stay
// "kind #issue title". it comes from the snapshot (untrusted): this only builds text, written through
// textContent, so a $ sequence in a title never reads as a replacement pattern (placeholders swapped whole via
// split/join).
function inboxSentence(it) {
  if (it && it.kind === "prOpen" && hasPrId(it)) {
    // 中文全角括号后不空格、英文的空格在模板里（「 (issue #n) 」尾带一格），标题直接接上。
    // No space after the full-width zh paren; the en template carries its own trailing space, so the title joins
    // straight on.
    return lblOf(TODO_LABEL, "prOpen") + " #" + it.pr.id + IB.prIssue.split("{n}").join(String(it.issue)) + (it.title || "");
  }
  if (it && it.kind === "prOpen") {
    // 无 PR 号的兜底（#1174）：中英文模板都不带尾空格，标题前统一补一格。
    // The fallback without a PR number (#1174): neither template carries a trailing space, one space before the
    // title in both languages.
    return IB.prNoId.split("{n}").join(String(it.issue)) + " " + (it.title || "");
  }
  if (it && it.kind === "stuck" && stuckMode(it) === "error") {
    // 出错停下的卡住行（#1220）：句子带上归类短标签（括注来自隐藏 span，中英各一套括号），没归到类的用
    // 「出错停下」；类别字段畸形（非字符串或空串）按没归处理。 / A stuck row stopped on error (#1220): the
    // sentence carries the short category (the parentheses come from the hidden spans, one set per language);
    // unclassified rows read "stopped on error"; a malformed category (not a string, or empty) reads as
    // unclassified.
    var cat = it.stuck && typeof it.stuck.category === "string" && it.stuck.category !== "" ? it.stuck.category : IB.stError;
    return lblOf(TODO_LABEL, it.kind) + " #" + it.issue + IB.stCatPre + cat + IB.stCatPost + " " + (it.title || "");
  }
  return lblOf(TODO_LABEL, it.kind) + " #" + it.issue + " " + (it.title || "");
}
function inboxRow(it, key) {
  var act = LEVEL[it.kind] === "act";
  var issueUrl = safeUrl(it.url);
  var prUrl = it.pr ? safeUrl(it.pr.url) : null;
  var usePr = it.kind === "prOpen" && prUrl;
  var target = usePr ? prUrl : issueUrl;
  var li = document.createElement("li");
  li.className = "inbox-row" + (isReadKey(key) ? "" : " unread");
  var dot = document.createElement("span");
  dot.className = "ib-dot";
  dot.setAttribute("aria-hidden", "true");
  li.appendChild(dot);
  // 级别徽章（§2：底 10%、描边 30%、文字用 token 本身；图标是三重编码的另一重）。
  // The level badge (§2: a 10% ground, a 30% border, the token itself as text; the icon is the other leg of the
  // triple encoding).
  var badge = document.createElement("span");
  badge.className = "ib-badge " + (act ? "ib-badge-act" : "ib-badge-rem");
  badge.appendChild(icon(act ? "i-action" : "i-warn"));
  badge.appendChild(document.createTextNode(act ? IB.act : IB.rem));
  li.appendChild(badge);
  // 一句话（§1：类别 + #号 + 标题）：textContent 只写值。 / One sentence (§1: kind + #n + title): textContent
  // only ever writes.
  var main = document.createElement("span");
  main.className = "ib-main";
  main.textContent = inboxSentence(it);
  li.appendChild(main);
  var wait = document.createElement("span");
  wait.className = "ib-wait";
  if (it.overdue) {
    var over = document.createElement("span");
    over.className = "ib-overdue";
    over.appendChild(icon("i-clock"));
    over.appendChild(document.createTextNode(IB.overdue));
    wait.appendChild(over);
  }
  var waited = document.createElement("span");
  // 等待时长只认有限数（#1230）：取不到写「已等 —」，不再拼「已等 0 秒」。 / The waited duration honours finite
  // numbers only (#1230): an unreadable one reads "waited —", never the spliced "waited 0s".
  waited.textContent = IB.wait + " " + waitedDur(it.waitedMs, dur);
  wait.appendChild(waited);
  li.appendChild(wait);
  // 一个主按钮（§1：需要动作实心、提醒描边；待决定的 stuck 是「做决定」开弹窗、prOpen 打开 PR、其余打开
  // 议题——#1220：出错停下的 stuck 也是打开议题），点击打开链接的即已读。 / One primary button (§1: solid at
  // the action level, outlined for reminders; a decide-mode stuck reads "Decide" and opens the dialog, prOpen
  // opens the PR, the rest the issue — #1220: an error-stopped stuck opens the issue too), and the link-opening
  // ones mark it read.
  var actCell = document.createElement("span");
  actCell.className = "ib-act";
  var primary = document.createElement("button");
  primary.type = "button";
  primary.className = "ib-primary" + (act ? " ib-primary-act" : "");
  // 待决定 stuck 行的主动作是「做决定」（#1008），其余打开链接（#1220：出错停下的 stuck 打开议题）；已提交
  // 待确认的行换成「已提交」禁用态（快照确认前不许再点，也不用开链接——要不要处理已经定了）。 / A decide-mode
  // stuck row's primary action is "Decide" (#1008), the rest open their link (#1220: an error-stopped stuck
  // opens the issue); a submitted, unconfirmed row swaps to the disabled "submitted" state (nothing to click
  // before a snapshot confirms it, and no link to open either — the call has been made).
  var decide = it.kind === "stuck" && stuckMode(it) === "decide";
  primary.textContent = decide ? DC.open : (usePr ? IB.openPr : IB.open);
  // 没有可用链接（主按钮已禁用）时行上 Enter 也不标已读；标已读后立即重绘，未读点和标签页标题与菜单「标为
  // 已读」一样当场更新。 / With no usable link (primary disabled) an Enter on the row doesn't mark read either;
  // after marking, redraw at once so the unread dot and tab title update on the spot like the menu's "mark read".
  var openTarget = function () {
    if (!target) return;
    markReadKey(key, true);
    if (last) renderInbox(last);
    window.open(target, "_blank", "noopener");
  };
  // 主动作按行类别分派：待决定的 stuck 开决定弹窗、其余 openTarget（Esc 还焦点、行上 Enter 走的都是它）。
  // / The primary action dispatches by kind: a decide-mode stuck opens the decide dialog, the rest openTarget
  // (Esc hands focus back and the row's Enter both run it).
  var primaryFn = openTarget;
  if (decide) primaryFn = function () { openDecide(it, key); };
  if (inboxPending[key] !== undefined) {
    // 快照确认前不许再点：按钮禁用之外，交给 focusRow 的行上 Enter 也换成空操作，免得焦点退回行本身后再按
    // Enter（或 j/k 移来按 Enter）把弹窗重新打开。 / No second press before the snapshot confirms: beyond the
    // disabled button, the row's Enter handed to focusRow swaps to a no-op too, so Enter on the row (focus falls
    // back to it, or j/k lands on it) can't reopen the dialog.
    primaryFn = function () {};
    primary.disabled = true;
    primary.textContent = DC.submitted;
  } else if (!target && !decide) {
    // #1220：没链接就禁用的口径扩到出错停下的 stuck（照其余 kind）；待决定的行不需要链接（弹窗即动作），
    // 不禁。 / #1220: the disable-without-link rule extends to error-stopped stuck rows (the other kinds' rule);
    // a decide-mode row needs no link (the dialog is the action) and stays enabled.
    primary.disabled = true;
  } else {
    primary.onclick = primaryFn;
  }
  actCell.appendChild(primary);
  li.appendChild(actCell);
  // ⋯ 菜单（§8：role="menu" / menuitem、Esc 关闭并还焦点、图标 aria-hidden、按钮有 aria-label）。
  // The ⋯ menu (§8: role="menu" / menuitem, Esc closes and hands focus back, icons aria-hidden, the button
  // carries an aria-label).
  var more = document.createElement("button");
  more.type = "button";
  more.className = "ib-more";
  more.setAttribute("aria-label", IB.more);
  more.setAttribute("aria-haspopup", "menu");
  if (inboxMenuOpen === key) more.setAttribute("aria-expanded", "true");
  more.appendChild(icon("i-dots"));
  more.onclick = function () {
    if (inboxMenuOpen === key) closeInboxMenu(true);
    else {
      inboxMenuOpen = key;
      if (last) renderInbox(last);
      var first = inboxRowByKey(key);
      var b = first && first.querySelector(".ib-menu button");
      if (b) b.focus();
    }
  };
  li.appendChild(more);
  if (inboxMenuOpen === key) {
    var menu = document.createElement("div");
    menu.className = "ib-menu";
    menu.setAttribute("role", "menu");
    menu.appendChild(inboxMenuItem(IB.open, function () {
      closeInboxMenu(false);
      if (issueUrl) window.open(issueUrl, "_blank", "noopener");
    }, !issueUrl));
    menu.appendChild(inboxMenuItem(IB.copy, function () {
      closeInboxMenu(false);
      if (isIssueNum(it.issue)) copyIssueNum(String(it.issue));
    }, !isIssueNum(it.issue)));
    menu.appendChild(inboxMenuItem(isReadKey(key) ? IB.markUnread : IB.markRead, function () {
      markReadKey(key, !isReadKey(key));
      closeInboxMenu(true);
    }, false));
    // 暂停 / 恢复（#1057）：文案随 pausedHere 切（本页暂停过→恢复），议号不过 isIssueNum 就禁用。closeInbox
    // 先收菜单（会重绘行），再开弹窗——showModal 会把焦点接过去。 / Pause / resume (#1057): the text swaps by
    // pausedHere (paused in this page session → resume), disabled unless the number passes isIssueNum.
    // closeInboxMenu retracts the menu first (redrawing the row), then the dialog opens — showModal takes focus
    // from there.
    menu.appendChild(inboxMenuItem(pausedHere[String(it.issue)] ? PA.resume : PA.pause, function () {
      closeInboxMenu(false);
      openPause(String(it.issue), !pausedHere[String(it.issue)], key);
    }, !isIssueNum(it.issue)));
    // 放行受保护 PR（#1059）：只在带 PR 的 prOpen 行出现，PR 号不过 isIssueNum 就不画（服务端还要用待办缓存把
    // PR 映射回关联议题，映射不上会拒绝——菜单这里只是第一道筛）。closeInboxMenu 先收菜单再开弹窗，照暂停的
    // 次序。 / Allowing a protected PR (#1059): only drawn on prOpen rows carrying a PR, and only when the PR
    // number passes isIssueNum (the server still maps the PR back to its issue through the to-do cache and
    // refuses unmapped ones — the menu entry is only the first sieve). closeInboxMenu retracts the menu before
    // the dialog opens, pause's order.
    if (it.kind === "prOpen" && it.pr && isIssueNum(String(it.pr.id))) {
      menu.appendChild(inboxMenuItem(AP.menu, function () {
        closeInboxMenu(false);
        openAllow(String(it.pr.id), String(it.issue), key, typeof it.url === "string" ? it.url : undefined);
      }, false));
    }
    li.appendChild(menu);
  }
  focusRow(li, primaryFn, "inbox:" + key);
  if (inboxNewAt[key] !== undefined) li.classList.add("ib-new");
  return li;
}
function renderInbox(snap) {
  document.getElementById("inbox").hidden = false;
  var todo = snap.todo;
  var items = ((todo && todo.items) || []).slice();
  // 先级别（需要动作在提醒前）、同级等待从长到短（§1）；waitedMs 不是有限数按 0——宁可显示「刚出现」不显
  // NaN。 / Level first (action before reminders), longest-waited first within a level (§1); a non-finite
  // waitedMs counts as 0 — "just appeared" beats showing NaN.
  items.sort(function (a, b) {
    var ra = LEVEL[a.kind] === "act" ? 0 : 1;
    var rb = LEVEL[b.kind] === "act" ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return (Number(b.waitedMs) || 0) - (Number(a.waitedMs) || 0);
  });
  // 待确认的决定（#1008）：这一帧快照里项已消失、且拉取时刻晚于提交时刻，才算控制器确认——标签真的摘掉了，
  // toast「#n 已回到队列」。拉取失败（todo.error）或没有拉取时刻不判（旧清单说不准）；行还在就保持「已提交」
  // 禁用态，等下一帧。确认必须在建行前做，行才知道该不该仍显示待确认态。 / Pending decisions (#1008): an item
  // gone from this frame's snapshot with a fetch time later than the submit counts as the controller confirming —
  // the labels are really off, toast "n is back in the queue". A failed pull (todo.error) or no fetch time decides
  // nothing (an old list proves nothing); while the row remains it stays as the disabled "submitted" state,
  // waiting for the next frame. Confirming must happen before the rows are built, so a row knows whether it still
  // shows as pending.
  if (todo && !todo.error && todo.fetchedAt) {
    var fetchedMs = Date.parse(todo.fetchedAt);
    if (isFinite(fetchedMs)) {
      var gone = [];
      for (var pk in inboxPending) {
        var stillThere = false;
        for (var ii = 0; ii < items.length; ii++) {
          if (readKeyOf(items[ii]) === pk) {
            stillThere = true;
            break;
          }
        }
        if (!stillThere && fetchedMs > inboxPending[pk].at) gone.push(pk);
      }
      for (var gi = 0; gi < gone.length; gi++) {
        // 键是 kind:issue:pr，取中间段还原 #n；toast 文案整串换占位、textContent 写入。 / A key is kind:issue:pr;
        // the middle segment rebuilds #n. The toast copy swaps its placeholder whole and goes through
        // textContent.
        var goneIssue = gone[gi].split(":")[1] || "";
        delete inboxPending[gone[gi]];
        toast(DC.toast.split("{n}").join(goneIssue));
      }
    }
  }
  var keep = inboxFocusNow();
  var list = document.getElementById("inbox-list");
  list.textContent = "";
  // 新出现的需要动作项（§6）：高亮 3 秒 + aria-live 各播报一句；首帧只记录。播报整句拼接（不 replace），
  // 标题里的 $ 序列不会被当成替换模式。 / New action-level items (§6): a 3-second flash plus one aria-live
  // sentence each; the first frame only records. Announcements build the whole sentence by concatenation (no
  // replace), so a $ sequence in a title never reads as a replacement pattern.
  var firstFrame = inboxSeen === null;
  if (firstFrame) inboxSeen = Object.create(null);
  var announce = [];
  items.forEach(function (it) {
    var key = readKeyOf(it);
    if (!inboxSeen[key]) {
      inboxSeen[key] = true;
      if (!firstFrame && LEVEL[it.kind] === "act") {
        inboxNewAt[key] = Date.now();
        inboxTimers[key] = setTimeout(function () { fadeNewInbox(key); }, 3000);
        announce.push(IB.livePre + inboxSentence(it) + IB.liveWait + " " + waitedDur(it.waitedMs, dur));
      }
    }
    list.appendChild(inboxRow(it, key));
  });
  inboxFocusBack(keep);
  if (announce.length > 0) document.getElementById("inbox-live").textContent = announce.join("\\n");
  // 未读的需要动作项数进标签页标题（§1 的 (N) Sandcastle，0 个只写 Sandcastle）。
  // The unread action-level count rides the tab title (§1's (N) Sandcastle; with 0 just Sandcastle).
  var n = 0;
  items.forEach(function (it) {
    if (LEVEL[it.kind] === "act" && !isReadKey(readKeyOf(it))) n++;
  });
  document.title = n > 0 ? "(" + n + ") Sandcastle" : "Sandcastle";
  // 空状态写原因（§6）；拉取失败单独一行写在清单前（旧条目照常列出）。
  // The empty state names its reason (§6); a fetch failure gets its own line ahead of the list (old items still
  // listed).
  var empty = document.getElementById("inbox-empty");
  var failed = !!(todo && todo.error);
  if (items.length === 0 && !failed) {
    if (!todo) empty.textContent = IB.emptyNoData;
    else if (todo.fetchedAt) empty.textContent = IB.emptyNone;
    else empty.textContent = IB.emptyPending;
    empty.hidden = false;
  } else empty.hidden = true;
  var err = document.getElementById("inbox-error");
  if (failed) {
    // 错误行的拉取时刻与待办面板同格式（#1145）：fmtShort 短格式；gh 报错原文不摆上正文（#1230，同
    // renderTodo），连完整 ISO 时刻一起进 title——两行，第一行 ISO、第二行报错原文，没拉过只放报错原文。
    // / The failure line's fetch moment reads the to-do panel's format (#1145): fmtShort's short format; the
    // raw gh error never lands in the body text (#1230, renderTodo's rule), joining the full ISO moment on
    // the title — two lines, the ISO first then the error, the error alone with no fetch moment yet.
    err.textContent = TODO_META.failed + " " + (todo.fetchedAt ? fmtShort(todo.fetchedAt, Date.now()) : "—");
    if (todo.fetchedAt) err.setAttribute("title", todo.fetchedAt + "\\n" + todo.error);
    else err.setAttribute("title", todo.error);
    err.hidden = false;
  } else err.hidden = true;
}
// ---------- 人工决定弹窗（#1008，ADR 0020）：stuck 行的「做决定」----------
// ---------- The decide dialog (#1008, ADR 0020): a stuck row's "Decide" ----------
// 弹窗状态：当前议题号（已过 isIssueNum）、触发行键、选中项（A–I；「自己写」记在 decWriting、decChoice 空）、
// 卡住评论之后是否已有决定（decided 为真禁用提交）、toast 的褪去定时器。 / Dialog state: the current issue
// number (isIssueNum-checked already), the trigger row's key, the picked option (A–I; "write my own" lives in
// decWriting with decChoice empty), whether a decision already follows the stuck comment (decided disables
// submit) and the toast's fade timer.
var decIssue = null;
var decRowKey = null;
var decChoice = null;
var decWriting = false;
var decDecided = false;
// 提交进行中的锁（打回意见 1）：置位后卡片、文本框、提交钮全部锁死，selectDecide / updateDecideConsequence
// 直接退场——nonce 往返的窗口里改选、改字都改不了发出去的正文，按钮也不可能被重新点亮。 / The submitting
// lock (review note 1): once set, cards, the textbox and the submit button all lock and selectDecide /
// updateDecideConsequence bow out at once — no re-pick or retyping inside the nonce round-trip can change the
// posted body, and the button can never relight.
var decBusy = false;
// /api/stuck 的请求序号（打回意见 4）：每次打开自增，慢的旧响应回来时序号对不上就整份丢弃——不核对的话，先开
// #5 再开 #7，#5 的迟到响应会把新弹窗画回旧内容。 / A request sequence for /api/stuck (review note 4): bumped on
// every open; a slow stale response whose number no longer matches is dropped whole — without the check, opening
// #5 then #7 lets #5's late reply repaint the new dialog with old content.
var decSeq = 0;
var toastTimer = null;
// 轻提示（#1008）：底部一条 role="status"，show 类切显隐（CSS 过渡 200ms；系统减动效时页面样式整段禁掉过渡，
// 落为瞬切）。常驻 DOM、不用 alert：快照确认时弹「#n 已回到队列」。文本只经 textContent；重复弹出重置定时器。
// The toast (#1008): one role="status" line at the bottom, shown / hidden by the show class (a 200ms CSS
// transition; the page styles disable transitions wholesale under reduced motion, so it falls back to a snap).
// It stays in the DOM — no alert(): "n is back in the queue" pops when a snapshot confirms. Text goes through
// textContent only; a repeat pop resets the timer.
function toast(msg) {
  var el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () {
    toastTimer = null;
    el.classList.remove("show");
    el.textContent = "";
  }, 5000);
}
// 弹窗关闭后焦点回触发行（§8 的还焦点语义）：行还在就回到主按钮（「已提交」禁用态就退回行本身）；行没了
// 不动——2 秒重绘可能已经换掉这批行，原生还焦点会落到 body。 / After the dialog closes, focus returns to the
// trigger row (§8's hand-back): the primary button when the row remains (falling back to the row itself when the
// button sits disabled — the "submitted" state), staying put when the row is gone — the 2-second redraw may have
// swapped the rows out, and the native hand-back would land on body.
function inboxPrimaryBack(key) {
  if (key === null || key === undefined) return;
  var row = inboxRowByKey(key);
  if (!row) return;
  var b = row.querySelector(".ib-primary");
  if (b && !b.disabled) {
    if (document.activeElement !== b) b.focus();
    return;
  }
  if (document.activeElement !== row) row.focus();
}
// 打开决定弹窗（#1008）：行上的「做决定」或行上 Enter。议号不过 isIssueNum 不开（键里的议号来自快照，不可
// 信）；先重置控件、记下议题与触发行再 showModal，然后 GET /api/stuck/<n> 取这条卡住评论的解析结果（reason /
// options / decided）。HTTP 非 200 显示服务端返回的消息（409 已决定、502 读评论失败等，deny 是纯文本），网络
// 错误显示 ACT.failed。每次打开 busy 复位、请求序号自增——响应回来序号对不上就是上一次的迟到货，整份丢弃
// （打回意见 4）。 / Opening the decide dialog (#1008): the row's "Decide" or Enter on the row. A number failing
// isIssueNum never opens (the key's issue number comes from the snapshot, untrusted); controls reset first, the
// issue and trigger row noted, then showModal, then GET /api/stuck/<n> for this stuck comment's parsed result
// (reason / options / decided). A non-200 shows the server's message (a 409 already-decided, a 502 failed read
// and such — deny is plain text), a network error shows ACT.failed. Every open resets busy and bumps the request
// sequence — a response arriving with a stale number is last round's leftover and gets dropped whole (review
// note 4).
function openDecide(it, key) {
  if (!isIssueNum(it.issue)) return;
  decSeq++;
  var seq = decSeq;
  decIssue = String(it.issue);
  decRowKey = key;
  decChoice = null;
  decWriting = false;
  decDecided = false;
  decBusy = false;
  setDecideBusy(false);
  document.getElementById("dc-heading").textContent = "";
  document.getElementById("dc-reason").textContent = "";
  // 「卡在：<阶段>，已等 <时长>」（#1220）：一打开就按行数据填好（阶段查时间线泳道名、时长走 dur；行数据
  // 不可信，decideStage 里畸形都兜底）。原因链接也复位：上次打开留下的文字 / href 清掉，等 renderDecide 按
  // 快照决定挂不挂。 / "Stuck at <stage>, waited <duration>" (#1220): filled from the row right at open (the
  // stage resolves through the timeline lane names, the duration via dur; the row is untrusted and decideStage
  // falls back on any malformation). The reason link resets too: the previous open's text / href clear away
  // until renderDecide hangs it or not by the snapshot.
  var stageEl = document.getElementById("dc-stage");
  stageEl.textContent = decideStage(it, DC, function (s) { return tlLaneName(tlLabels(), s); }, dur);
  stageEl.hidden = false;
  var linkEl = document.getElementById("dc-reason-link-wrap");
  linkEl.hidden = true;
  document.getElementById("dc-reason-a").removeAttribute("href");
  document.getElementById("dc-options").textContent = "";
  var err = document.getElementById("dc-error");
  err.textContent = "";
  err.hidden = true;
  document.getElementById("dc-decided-note").hidden = true;
  document.getElementById("dc-text").value = "";
  updateDecideConsequence();
  document.getElementById("decide-dlg").showModal();
  fetch("/api/stuck/" + decIssue).then(function (r) {
    if (!r.ok) {
      return r.text().then(function (b) {
        // 弹窗可能在响应回来前被 Esc 关掉、或已被下一次打开顶掉（序号对不上）：都不画。 / The dialog may close
        // by Esc before the response lands, or have been superseded by a later open (sequence mismatch): neither
        // paints.
        if (seq === decSeq && document.getElementById("decide-dlg").open) showDecideError(b);
      });
    }
    return r.json().then(function (s) {
      if (seq === decSeq) renderDecide(s);
    });
  }).catch(function () {
    if (seq === decSeq && document.getElementById("decide-dlg").open) showDecideError(ACT.failed);
  });
}
// busy 的开关（打回意见 1）：选项卡是 <button>，直接 disabled 就锁得住；「自己写」文本框一并锁——提交期间
// 没有任何输入口。 / The busy switch (review note 1): the option cards are <button>s, so a plain disabled locks
// them; the write-my-own textbox locks along — no input path stays open while submitting.
function setDecideBusy(on) {
  var wrap = document.getElementById("dc-options");
  for (var i = 0; i < wrap.children.length; i++) wrap.children[i].disabled = on;
  document.getElementById("dc-text").disabled = on;
}
function showDecideError(msg) {
  var el = document.getElementById("dc-error");
  el.textContent = msg;
  el.hidden = false;
}
// 失败收尾（评审意见 3/4，allowBack 同款）：解锁；弹窗已关错误走 toast；开着才写错误行并把焦点放回「取消」
// 按钮（busy 置位禁用了持焦点的选项卡，焦点掉到 body）。 / The failure wrap-up (review notes 3/4, allowBack's
// shape): unlock; a closed dialog sends the error to the toast; only when open does the error line fill, with
// focus back on "Cancel" (setting busy disabled the focused option card, dropping focus to body).
function decideBack(msg) {
  decBusy = false;
  setDecideBusy(false);
  updateDecideConsequence();
  var dlg = document.getElementById("decide-dlg");
  if (!dlg.open) { toast(msg); return; }
  showDecideError(msg);
  document.getElementById("dc-cancel").focus();
}
// 画弹窗内容（#1008）：标题「为议题 #n 做决定」；原因整段进 textContent（agent 评论，不可信，脱敏已在服务
// 端做过），#1220 起经 decideReason 三级兜底、永不为空，摘录档配 GitHub 链接；选项过滤成 key 是单个 A–I 字母
// 且 title 是字符串的项（快照来的数据不可信，宁缺毋滥），空了自动选中「自己写」只剩文本框（验收标准 2：解析
// 不出就让人自己写）；decided 为真亮出已决定提示（提交由后果预览一并禁用）。 / Rendering the dialog (#1008):
// the heading "Decide issue #n"; the reason goes whole into textContent (an agent comment, untrusted — redaction
// happened server-side already), and since #1220 through decideReason's three-tier fallback, never empty, the
// excerpt tier carrying the GitHub link; options are filtered to
// entries whose key is a single A–I letter and whose title is a string (snapshot data is untrusted — better
// fewer than wrong), and an empty list auto-picks "write my own" leaving only the textbox (acceptance 2:
// unparseable means write it yourself); decided reveals the already-decided note (submit gets disabled by the
// consequence preview along with it).
function renderDecide(s) {
  if (decIssue === null || !document.getElementById("decide-dlg").open) return;
  document.getElementById("dc-heading").textContent = DC.title.split("{n}").join("#" + decIssue);
  // 原因（agent 评论，不可信，脱敏已在服务端做过）经 decideReason 三级兜底：问题 → 停评摘录 → 固定句，
  // 永不为空（#1220）；摘录档配「在 GitHub 查看完整评论」链接（href 只收 decideReason 里 safeUrl 筛过的
  // https），链接文字走 textContent。 / The reason (an agent comment, untrusted — redaction happened
  // server-side already) falls back three ways through decideReason: the question → the stop-comment excerpt →
  // the fixed sentence, never empty (#1220); the excerpt tier carries the "View the full comment on GitHub"
  // link (the href only ever takes the https safeUrl screened inside decideReason), the link's text via
  // textContent.
  var res = decideReason(s, DC);
  document.getElementById("dc-reason").textContent = res.text;
  var linkWrap = document.getElementById("dc-reason-link-wrap");
  var linkA = document.getElementById("dc-reason-a");
  if (res.link !== null) {
    linkA.textContent = DC.reasonLink;
    linkA.setAttribute("href", res.link);
    linkWrap.hidden = false;
  } else {
    linkWrap.hidden = true;
    linkA.removeAttribute("href");
  }
  var usable = [];
  if (Array.isArray(s.options)) {
    for (var i = 0; i < s.options.length; i++) {
      var o = s.options[i];
      if (o && /^[A-I]$/.test(o.key) && typeof o.title === "string") usable.push(o);
    }
  }
  var wrap = document.getElementById("dc-options");
  wrap.textContent = "";
  for (var j = 0; j < usable.length; j++) wrap.appendChild(decideCard(usable[j], usable[j].key));
  // 「自己写」恒挂末尾。 / The "write my own" card always trails.
  wrap.appendChild(decideCard(null, "write"));
  document.getElementById("dc-write-wrap").hidden = usable.length > 0;
  if (s.decided === true) {
    decDecided = true;
    document.getElementById("dc-decided-note").hidden = false;
  }
  if (usable.length === 0) selectDecide("write");
  else {
    updateDecideConsequence();
    // 焦点交给第一张选项卡（打回意见 2）：showModal 不动焦点，不这里接住的话焦点留在 body 上，A–I 直选和
    // Enter 都够不着弹窗，得先按一次 Tab。没有选项时 selectDecide("write") 已把焦点放进文本框。 / Focus hands
    // to the first option card (review note 2): showModal moves no focus, so without catching it here focus
    // stays on body, A–I and Enter never reach the dialog and a Tab is needed first. With no options
    // selectDecide("write") already lands focus in the textbox.
    wrap.children[0].focus();
  }
}
// 一张 radio 卡（#1008）：role="radio" + aria-checked 全 setAttribute（键不拼进任何选择器，找回靠遍历比
// data-dec-key）；字母徽（自己写卡用文字）+ 标题 + 说明全 textContent；点击选中。 / One radio card (#1008):
// role="radio" and aria-checked both via setAttribute (keys never spliced into a selector — lookup walks the
// children comparing data-dec-key); the letter badge (the write card gets the word) + title + note all
// textContent; a click selects.
function decideCard(o, key) {
  var card = document.createElement("button");
  card.type = "button";
  card.className = "dc-opt";
  card.setAttribute("role", "radio");
  card.setAttribute("data-dec-key", key);
  card.setAttribute("aria-checked", "false");
  var badge = document.createElement("span");
  badge.className = "dc-opt-key";
  badge.textContent = o ? o.key : DC.write;
  card.appendChild(badge);
  if (o) {
    var tt = document.createElement("span");
    tt.className = "dc-opt-title";
    tt.textContent = o.title;
    card.appendChild(tt);
    var note = document.createElement("span");
    note.className = "dc-opt-note";
    note.textContent = typeof o.note === "string" ? o.note : "";
    card.appendChild(note);
  }
  card.onclick = function () { selectDecide(key); };
  return card;
}
function decideCardByKey(key) {
  var wrap = document.getElementById("dc-options");
  for (var i = 0; i < wrap.children.length; i++) {
    if (wrap.children[i].getAttribute("data-dec-key") === key) return wrap.children[i];
  }
  return null;
}
// 选中一项（#1008）：aria-checked 全量重写；「自己写」展开文本框并聚焦，选选项卡收起文本框；后果预览跟着
// 重算。 / Selecting one (#1008): aria-checked rewritten across the group; "write my own" expands and focuses the
// textbox while an option card tucks it away; the consequence preview recomputes with it.
function selectDecide(key) {
  if (decBusy) return;
  decChoice = key === "write" ? null : key;
  decWriting = key === "write";
  var wrap = document.getElementById("dc-options");
  for (var i = 0; i < wrap.children.length; i++) {
    var k = wrap.children[i].getAttribute("data-dec-key");
    wrap.children[i].setAttribute("aria-checked", k === key ? "true" : "false");
  }
  document.getElementById("dc-write-wrap").hidden = !decWriting;
  if (decWriting) document.getElementById("dc-text").focus();
  updateDecideConsequence();
}
// 后果预览（#1008 验收标准 3）：把将要发表的评论正文拼出来亮在提交按钮上方——选项走 decFmt、自己写走
// textFmt（两条模板与 decisionCommentBody 的默认同一条，POST /api/decide 发的正文和预览一字不差）；{n} 先
// 换、{c} 后换，都用 split().join()（不 replace：正文里的 $ 序列不会被当成替换模式）。正文为空（没选、自己写
// 去掉首尾空白后没字——只填空格也算没写，免得点亮一个必被服务端 400 的提交，打回意见 3）或已决定态就藏起来
// 并禁用提交——提交按钮只在真有正文可发时可用。busy 期间直接退场：可用的重开只属于 busy 清掉之后的那次重算
// （打回意见 1）。 / The consequence preview (#1008, acceptance 3): the comment body that would be posted shows
// above the submit button — decFmt for an option, textFmt for free text (the same templates decisionCommentBody
// defaults to, so the preview and the body POST /api/decide sends match character for character); {n} swapped
// before {c}, both via split().join() (never replace: a $ sequence in the body never reads as a replacement
// pattern). An empty body (nothing picked, or free text blank after trimming — whitespace alone counts as
// unwritten, so the button can't light a submit the server would 400, review note 3) or the already-decided
// state hides it and disables submit — the button is live only when there is a body to post for real. While busy
// it bows out at once: reopening availability belongs only to the recompute after busy clears (review note 1).
function updateDecideConsequence() {
  if (decBusy) return;
  var text = document.getElementById("dc-text").value.trim();
  var body = decWriting
    ? (text === "" ? "" : DC.textFmt.split("{c}").join(text))
    : (decChoice === null ? "" : DC.decFmt.split("{c}").join(decChoice));
  var cons = document.getElementById("dc-cons");
  var submit = document.getElementById("dc-submit");
  if (body === "" || decDecided) {
    cons.textContent = "";
    cons.hidden = true;
    submit.disabled = true;
    return;
  }
  cons.textContent = DC.cons.split("{n}").join(String(decIssue)).split("{c}").join(body);
  cons.hidden = false;
  submit.disabled = false;
}
// 提交决定（#1008 验收标准 1）：先 GET /api/nonce 取一次性 nonce，再 POST /api/decide/<n>（choice= / text=
// 表单编码，nonce 放 x-sandpipe-nonce 头，议号过 encodeURIComponent）。点下这一刻就把决定定格（打回意见
// 1）：choice / text 先捕获，busy 置位锁死全部控件，nonce 回来后拼请求体只用捕获值、不再读界面——否则
// nonce 往返的窗口里改选，发出去的就是改选后的值。成功：记 inboxPending[行键] = 点下时刻、关弹窗（close 会把
// 焦点还回触发行）、立即重绘收件箱——行换「已提交」禁用态，快照确认前一直在；失败：弹窗里显示服务端的
// 原因、行不动，busy 清掉后按当前状态重算可用性。两条出路（含 catch）都清 busy、解锁控件，Esc 中途关掉
// 再打开也会在 openDecide 里复位。两步请求都先看 r.ok——服务端在路由之前拒掉的请求（403 跨源 / Host /
// token、401、413、415、404）回的是 text/plain，直接 r.json() 会抛错、只剩泛泛的「操作失败」；非 ok 读
// r.text() 再试 JSON.parse，有字符串 message 显示 message，否则显示原文（空串退回「操作失败」）；nonce
// 取不到就停、不接着 POST。只有网络错误（fetch 本身失败）才显示「操作失败」。 / Submitting the decision
// (#1008, acceptance 1): a fresh one-time nonce from GET /api/nonce first, then POST /api/decide/<n> (choice= /
// text= form-encoded, the nonce in the x-sandpipe-nonce header, the issue number through encodeURIComponent).
// The decision freezes at the click (review note 1): choice / text captured up front, busy set locking every
// control, and the request body built only from the captured values once the nonce returns — never re-read from
// the UI, otherwise a re-pick inside the nonce round-trip would leak into the posted body. On success:
// inboxPending[row key] = the click time noted, the dialog closed (close hands focus back to the trigger row) and the
// inbox redrawn at once — the row swaps to the disabled "submitted" state until a snapshot confirms it. On
// failure the dialog shows the server's reason and the row stays put, with busy cleared and availability
// recomputed from the current state. Both exits (catch included) clear busy and unlock, and an Esc closed
// mid-submit reopens through openDecide's reset anyway. Both steps check r.ok first — requests the server turns
// away before the route (403 cross-origin / Host / token, 401, 413, 415, 404) answer text/plain, where a bare
// r.json() throws and leaves only the generic "action failed"; a non-ok response reads r.text() then tries
// JSON.parse, showing message when it is a string and the raw text otherwise (an empty body falls back to
// "action failed"); a failed nonce stops there, never going on to POST. Only a network error (fetch itself
// failing) shows "action failed".
function submitDecide() {
  if (decIssue === null || decBusy) return;
  var submit = document.getElementById("dc-submit");
  if (submit.disabled) return;
  var subChoice = decChoice;
  var subWriting = decWriting;
  var subText = subWriting ? document.getElementById("dc-text").value.trim() : "";
  // 行键、议号、请求序号也在点下时刻捕获：POST 往返期间 Esc 掉再开另一个议题的话，decRowKey / decIssue 已换
  // 成新行新议题——迟到的成功不能把待确认记到错的行上、更不能把 #5 的决定 POST 到 #7，迟到的失败也不能把
  // 错误画进新弹窗、错手清掉新一轮的 busy。 / The row key, the issue and the request sequence are captured at
  // the click too: an Esc plus another issue's dialog during the POST round-trip has already moved decRowKey /
  // decIssue — a late success must not note pending on the wrong row, and certainly must not POST #5's decision
  // at #7, and a late failure must not paint into the new dialog or clear the next round's busy by mistake.
  var subRowKey = decRowKey;
  var subIssue = decIssue;
  var seq = decSeq;
  // 待确认的提交时刻也在点下这一刻记（#1063）：服务端决定成功后紧接着（setImmediate）刷新待办，那次拉取的
  // fetchedAt 晚于点下、早于浏览器收到响应——等响应回来再记 Date.now() 的话即时那次永远不算确认，toast 要拖到
  // 下一轮定时拉取。
  // / The pending submit time is noted at the click too (#1063): right after a successful decision the server
  // refreshes the to-do panel (setImmediate), so that pull's fetchedAt falls after the click but before the
  // browser receives the response — noting Date.now() once the response arrives would never let that pull
  // confirm, leaving the toast for the next timed pull.
  var subAt = Date.now();
  decBusy = true;
  setDecideBusy(true);
  // 非 ok 响应转成带 shown 的拒绝，让后面的 then 全跳过、直达 catch。 / A non-ok response becomes a rejection
  // carrying shown, skipping every later then straight to catch.
  function decideFail(r) {
    return r.text().then(function (b) {
      var msg = b;
      try {
        var j = JSON.parse(b);
        if (j && typeof j.message === "string") msg = j.message;
      } catch (e) {}
      throw { shown: msg || ACT.failed };
    });
  }
  fetch("/api/nonce").then(function (r) {
    if (!r.ok) return decideFail(r);
    return r.json();
  }).then(function (n) {
    // 请求行与请求体只用点下时刻捕获的 subIssue / subChoice / subText。 / The request line and body only ever
    // use the click-time subIssue / subChoice / subText.
    var form = subWriting
      ? "text=" + encodeURIComponent(subText)
      : "choice=" + encodeURIComponent(subChoice);
    return fetch("/api/decide/" + encodeURIComponent(subIssue), {
      method: "POST",
      headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" },
      body: form
    });
  }).then(function (r) {
    if (!r.ok) return decideFail(r);
    return r.json();
  }).then(function (out) {
    if (out.ok) {
      if (subRowKey !== null) inboxPending[subRowKey] = { at: subAt };
      if (seq === decSeq) {
        decBusy = false;
        setDecideBusy(false);
        document.getElementById("decide-dlg").close();
      }
      // 被更新的成功也要重绘：行照样换「已提交」待确认。 / A superseded success still redraws: the row swaps
      // to the pending "submitted" state all the same.
      if (last) renderInbox(last);
    } else if (seq === decSeq) {
      decideBack(typeof out.message === "string" ? out.message : ACT.failed);
    }
  }).catch(function (err) {
    if (seq === decSeq) {
      decideBack(err && typeof err.shown === "string" ? err.shown : ACT.failed);
    }
  });
}
// 弹窗里的键盘（#1008）：A–I 直接选。挂在弹窗自己的 keydown 上——全局单键处理对弹窗一律退场（见全局
// keydown 的注释），这里补上选项直达；带修饰键的组合、焦点在文本框里时不响应（打字优先），找不到对应卡片的
// 键就放过。 / The dialog's own keys (#1008): A–I selects directly. It hangs on the dialog's keydown — the global
// single-key handling steps aside inside dialogs (see the global keydown's note) — adding direct option access;
// modifier combos and a focus inside the textbox don't respond (typing wins), and a key matching no card just
// falls through.
function decideKeys(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (inTextTarget(e.target)) return;
  var ch = (e.key || "").toUpperCase();
  if (ch.length !== 1) return;
  if (decideCardByKey(ch) === null) return;
  e.preventDefault();
  selectDecide(ch);
}
document.getElementById("decide-dlg").addEventListener("keydown", decideKeys);
// 关闭（取消按钮、Esc 的原生行为、提交成功）：焦点回触发行。 / Closing (the cancel button, Esc's native
// behavior, a successful submit): focus hands back to the trigger row.
document.getElementById("decide-dlg").addEventListener("close", function () {
  inboxPrimaryBack(decRowKey);
});
document.getElementById("dc-cancel").onclick = function () {
  document.getElementById("decide-dlg").close();
};
// 提交中 Esc 的 cancel 事件拦下（评审意见 4，放行弹窗同款）。 / Esc's cancel event is refused mid-submit (review
// note 4, the allow dialog's shape).
document.getElementById("decide-dlg").addEventListener("cancel", function (e) {
  if (decBusy) e.preventDefault();
});
document.getElementById("dc-submit").onclick = submitDecide;
document.getElementById("dc-text").addEventListener("input", updateDecideConsequence);
// ---------- 暂停 / 恢复议题（#1057，ADR 0020）：⋯ 菜单与议题页的入口 ----------
// ---------- Pause / resume issue (#1057, ADR 0020): the ⋯ menu's and the issue page's entries ----------
// 快照不带标签，页面不知道 GitHub 上此刻是否真的还挂着人工选中标签；恢复入口只认本页会话里刚暂停过的议题
// （pausedHere：议号 → true，暂停成功才写、恢复成功就删）。刷新页面后记忆清空、入口退回「暂停议题」——这是
// 「不新增读接口」的代价（代拍板：加只读标签接口留待真需要时再议）。无原型对象：键全部来自本页写入的
// isIssueNum 议号。 / The snapshot carries no labels, so the page cannot know whether the human-picked label is
// really still on the issue on GitHub right now; the resume entry only trusts issues this page session paused
// (pausedHere: issue → true, written on a successful pause, deleted on a successful resume). A reload empties
// the memory and the entry falls back to "Pause issue" — the price of not adding a read endpoint (decided in
// the issue's stead: a read-only labels endpoint waits until truly needed). A prototype-less object: every key
// comes from this page's own isIssueNum-checked numbers.
var pausedHere = Object.create(null);
// 弹窗状态：当前议号（已过 isIssueNum）、这次是暂停还是恢复、提交锁、请求序号（照 decide 的打回意见 4——
// 慢的旧响应回来序号对不上就整份丢弃）。 / Dialog state: the current issue number (isIssueNum-checked
// already), whether this round pauses or resumes, the submit lock and the request sequence (like decide's
// review note 4 — a slow stale response whose number no longer matches is dropped whole).
var paIssue = null;
var paPause = false;
var paBusy = false;
var paSeq = 0;
// 关闭时把焦点还给谁（评审意见 4）：从收件箱 ⋯ 菜单进来记下行的 key、Esc 关掉后还给它那行的 ⋯ 按钮；
// 从议题页按钮进来是 null、还给 #issue-pause。 / Who gets the focus back on close (review note 4): entering
// from the inbox ⋯ menu notes the row's key, and Esc returns it to that row's ⋯ button; entering from the
// issue-page button is null and returns it to #issue-pause.
var paRowKey = null;
// 提交进行中的锁：置位后确认钮、取消钮、勾选框全部禁用——nonce 往返的窗口里勾选改不了发出去的表单。 /
// The submitting lock: once set, confirm, cancel and the checkbox all disable — no re-tick inside the nonce
// round-trip can change the posted form.
function setPauseBusy(busy) {
  document.getElementById("pa-submit").disabled = busy;
  document.getElementById("pa-close").disabled = busy;
  document.getElementById("pa-cancel").disabled = busy;
}
// 打开暂停 / 恢复弹窗：议号不过 isIssueNum 不开；先复位控件、记下议号、方向与触发行 key（评审意见 4，给
// 关闭还焦点用）再 showModal。标题与确认按钮按方向取（评审意见 6）：标题「暂停议题 #n」「恢复议题 #n」、
// 确认按钮「暂停议题」「恢复议题」。「同时取消当前运行」只在暂停且快照显示这个议题有在跑交付时显示，且
// 默认不勾（勾了要由人点）；弹窗文字全部走 textContent，{n} 整串换成 #号。 / Opening the pause / resume
// dialog: a number failing isIssueNum never opens; controls reset, the issue, direction and trigger row key
// noted (review note 4, for the focus-back on close), then showModal. Title and confirm button come per
// direction (review note 6): titles "Pause issue #n" / "Resume issue #n", confirm buttons "Pause issue" /
// "Resume issue". "Also cancel the current run" shows only when pausing and the snapshot shows this issue has
// running deliveries, and starts unchecked (ticking it is a human's click); all dialog text goes through
// textContent, {n} swapped whole for the #number.
function openPause(num, pause, rowKey) {
  if (!isIssueNum(num)) return;
  paSeq++;
  paIssue = String(num);
  paPause = pause;
  paRowKey = rowKey === undefined ? null : String(rowKey);
  paBusy = false;
  setPauseBusy(false);
  var running = false;
  ((last && last.running) || []).forEach(function (r) {
    if (String(r.issue) === paIssue) running = true;
  });
  document.getElementById("pa-run-wrap").hidden = !(pause && running);
  document.getElementById("pa-cancel").checked = false;
  var err = document.getElementById("pa-error");
  err.textContent = "";
  err.hidden = true;
  document.getElementById("pa-heading").textContent = (paPause ? PA.titlePause : PA.titleResume).split("{n}").join("#" + paIssue);
  document.getElementById("pa-submit").textContent = paPause ? PA.pause : PA.resume;
  document.getElementById("pa-cons").textContent = (pause ? PA.consPause : PA.consResume).split("{n}").join(paIssue);
  document.getElementById("pa-run-text").textContent = PA.run;
  document.getElementById("pause-dlg").showModal();
}
// 提交暂停 / 恢复（#1057 验收标准 2 的页面半边）：先 GET /api/nonce 取一次性 nonce，再 POST
// /api/issue-pause|issue-unpause/<n>（nonce 放 x-sandpipe-nonce 头，议号过 encodeURIComponent；表单体只在
// 勾了「同时取消当前运行」时是 cancel=1，否则空串）。点下这一刻定格：subIssue / subPause / subCancel 先捕获，
// busy 置位锁死控件，nonce 回来后拼请求只用捕获值。交付 id 从不在表单里发——服务端自己查 runningDeliveries，
// 表单给什么都当没看见。成功：pausedHere 记上 / 删掉、关弹窗、立即重绘收件箱与议题页（⋯ 菜单与详情按钮的
// 文字当场翻转）、弹 toast；失败：弹窗里显示服务端的原因（照 decide 的 r.text() → JSON.parse 模式，服务端
// 在路由之前拒掉的请求回的是 text/plain），busy 清掉。网络错误显示「操作失败」。 / Submitting the pause /
// resume (#1057 acceptance 2's page half): a fresh one-time nonce from GET /api/nonce first, then POST
// /api/issue-pause|issue-unpause/<n> (the nonce in the x-sandpipe-nonce header, the issue number through
// encodeURIComponent; the form body is cancel=1 only when "also cancel the current run" is ticked, an empty
// string otherwise). Everything freezes at the click: subIssue / subPause / subCancel captured up front, busy
// set locking the controls, and the request built only from the captured values once the nonce returns.
// Delivery ids never travel in the form — the server queries runningDeliveries itself and treats whatever the
// form carried as noise. On success: pausedHere noted / deleted, the dialog closed, the inbox and the issue
// page redrawn at once (the ⋯ menu's and the detail button's text flip on the spot) and a toast pops; on
// failure the dialog shows the server's reason (decide's r.text() → JSON.parse pattern — requests the server
// turns away before the route answer text/plain), with busy cleared. A network error shows "action failed".
function submitPause() {
  if (paIssue === null || paBusy) return;
  var subIssue = paIssue;
  var subPause = paPause;
  var subCancel = !document.getElementById("pa-run-wrap").hidden && document.getElementById("pa-cancel").checked;
  var seq = paSeq;
  paBusy = true;
  setPauseBusy(true);
  // 照 decide 的 pauseFail：非 ok 响应转成带 shown 的拒绝，让后面的 then 全跳过、直达 catch。 / Like decide's
  // pauseFail: a non-ok response becomes a rejection carrying shown, skipping every later then straight to
  // catch.
  function pauseFail(r) {
    return r.text().then(function (b) {
      var msg = b;
      try {
        var j = JSON.parse(b);
        if (j && typeof j.message === "string") msg = j.message;
      } catch (e) {}
      throw { shown: msg || ACT.failed };
    });
  }
  fetch("/api/nonce").then(function (r) {
    if (!r.ok) return pauseFail(r);
    return r.json();
  }).then(function (n) {
    // 请求行与请求体只用点下时刻捕获的 subIssue / subPause / subCancel。 / The request line and body only ever
    // use the click-time subIssue / subPause / subCancel.
    return fetch("/api/" + (subPause ? "issue-pause" : "issue-unpause") + "/" + encodeURIComponent(subIssue), {
      method: "POST",
      headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" },
      body: subCancel ? "cancel=1" : ""
    });
  }).then(function (r) {
    if (!r.ok) return pauseFail(r);
    return r.json();
  }).then(function (out) {
    if (out.ok) {
      if (subPause) pausedHere[subIssue] = true;
      else delete pausedHere[subIssue];
      if (seq === paSeq) {
        paBusy = false;
        setPauseBusy(false);
        document.getElementById("pause-dlg").close();
      }
      // 被更新的成功也要重绘：菜单 / 按钮的文字照样翻。 / A superseded success still redraws: the menu's and
      // the button's text flips all the same.
      if (last) renderInbox(last);
      if (routedIssue !== null) renderIssue(routedIssue);
      // 勾了「同时取消当前运行」时 toast 直接用服务端返回的如实消息（评审意见 7：idle / already / 出错的
      // 结果不能再被「已暂停」盖掉）；没勾才用简短的 {n} 已暂停 / 已恢复。
      // When "also cancel the current run" was ticked the toast shows the server's honest message wholesale
      // (review note 7: an idle / already / failed cancel result must not be covered by "paused"); without the
      // tick the short "{n} paused / resumed" copy stays.
      var paDone = (subPause ? PA.toastPause : PA.toastResume).split("{n}").join(subIssue);
      if (subCancel && out && typeof out.message === "string" && out.message !== "") paDone = out.message;
      toast(paDone);
    } else if (seq === paSeq) {
      pauseBack(typeof out.message === "string" ? out.message : ACT.failed);
    }
  }).catch(function (err) {
    if (seq === paSeq) {
      pauseBack(err && typeof err.shown === "string" ? err.shown : ACT.failed);
    }
  });
}
function showPauseError(msg) {
  var el = document.getElementById("pa-error");
  el.textContent = msg;
  el.hidden = false;
}
// 失败收尾（评审意见 3/4，allowBack 同款）：解锁；弹窗已关错误走 toast；开着才写错误行并把焦点放回「取消」
// 按钮。 / The failure wrap-up (review notes 3/4, allowBack's shape): unlock; a closed dialog sends the error to
// the toast; only when open does the error line fill, with focus back on "Cancel".
function pauseBack(msg) {
  paBusy = false;
  setPauseBusy(false);
  var dlg = document.getElementById("pause-dlg");
  if (!dlg.open) { toast(msg); return; }
  showPauseError(msg);
  document.getElementById("pa-close").focus();
}
// 关闭（取消按钮、Esc 的原生行为、提交成功后由脚本 close）：把焦点还给触发者（评审意见 4，不再依赖浏览器
// 原生的 showDialog 前落点——收件箱行重绘后原菜单项已脱离 DOM，原生落点会掉到 BODY 上）。从 ⋯ 菜单进来的
// 按 paRowKey 现查那一行（照 decide 的 inboxPrimaryBack，行被重绘换掉也能找回来），把焦点还给该行的
// .ib-more；找不到对应行就停在原地。从议题页按钮进来的还给 #issue-pause（按钮 disabled 时不动）。
// / Closing (the cancel button, Esc's native behavior, a script close after a successful submit): focus returns
// to the trigger (review note 4, no longer relying on the browser's native pre-showModal spot — after an inbox
// redraw the original menu item is detached and the native spot falls on BODY). Entering from the ⋯ menu looks
// the row up fresh by paRowKey (like decide's inboxPrimaryBack, surviving redraws) and hands focus to that row's
// .ib-more; no matching row leaves focus where it is. Entering from the issue-page button hands it to
// #issue-pause (untouched while the button is disabled).
document.getElementById("pa-close").onclick = function () {
  document.getElementById("pause-dlg").close();
};
// 提交中 Esc 的 cancel 事件拦下（评审意见 4，放行弹窗同款）。 / Esc's cancel event is refused mid-submit (review
// note 4, the allow dialog's shape).
document.getElementById("pause-dlg").addEventListener("cancel", function (e) {
  if (paBusy) e.preventDefault();
});
document.getElementById("pause-dlg").addEventListener("close", function () {
  if (paRowKey !== null) {
    var row = inboxRowByKey(paRowKey);
    var b = row && row.querySelector(".ib-more");
    if (b && !b.disabled) {
      if (document.activeElement !== b) b.focus();
      return;
    }
    return;
  }
  var pb = document.getElementById("issue-pause");
  if (pb && !pb.hidden && !pb.disabled && document.activeElement !== pb) pb.focus();
});
document.getElementById("pa-submit").onclick = submitPause;
// —— 放行受保护 PR（#1059）：入口只在带 PR 的 prOpen 行的 ⋯ 菜单（openAllow 记下 PR 号、行上的议题号与触发行
// key），提交走 POST /api/allow-protected/<PR>（decide / pause 同款 nonce 契约，表单体 pr=<逐字输入的 PR 号>）。
// 确认按钮只在输入与 PR 号逐字相等时可用（服务端也做同一比较，两道一致）；议题号只进后果文案（真正的映射在
// 服务端用待办缓存做，页面说的只是快照里看到的那一对）。打开时的 GET 预览失败后确认按钮保持禁用（Enter 也
// 提交不了），重开弹窗才复位（#1082）——服务端会用同一份解析再拒一次、不会误放行，但错误已经显示了还亮着
// 确认按钮，交互上误导。成功后关弹窗、toast；失败错误行显示服务端原因；关闭（取消、Esc、成功）把焦点还给
// 触发行 ⋯（照 pause 的 paRowKey 办法）。
// —— Allowing a protected PR (#1059): the entry lives only in a PR-carrying prOpen row's ⋯ menu (openAllow notes
// the PR number, the row's issue number and the trigger row key); submitting POSTs /api/allow-protected/<PR>
// (decide / pause's nonce contract, the form body pr=<the verbatim typed number>). The confirm button enables
// only when the input equals the PR number byte for byte (the server makes the same comparison — both sides
// agree); the issue number only feeds the consequence text (the real mapping is the server's, through the to-do
// cache — the page only quotes the pair the snapshot showed). After the GET preview fired on open fails, the
// confirm button stays disabled (Enter refuses too) and only reopening the dialog resets it (#1082) — the server
// would refuse the same parse once more and nothing slips through, but a lit confirm button beside an already
// visible error misleads. Success closes the dialog and toasts; failure puts the server's reason in the error
// line; closing (cancel, Esc, success) hands focus back to the trigger row's ⋯ (pause's paRowKey approach).
var apPr = null;
var apIssue = null;
var apRowKey = null;
var apBusy = false;
var apSeq = 0;
// GET 预览失败标志（#1082）：确认按钮的四处重算与提交守卫都带上它。 / The GET-preview-failed flag (#1082): all
// four recalcs of the confirm button and the submit guard carry it.
var apPreviewFailed = false;
// busy 置位或预览失败时锁输入与两个按钮；解锁且预览没失败时确认按钮回到「逐字相等」的判定上。 / While busy or
// with a failed preview the input and both buttons lock; on unlock with a good preview the confirm button falls
// back to the byte-equality test.
function setAllowBusy(busy) {
  document.getElementById("ap-pr").disabled = busy;
  document.getElementById("ap-close").disabled = busy;
  document.getElementById("ap-submit").disabled = busy || apPreviewFailed || document.getElementById("ap-pr").value !== apPr;
}
// 打开弹窗：PR 号不过 isIssueNum 不开；先复位控件（输入清空、确认按钮禁用、错误行收起）、记下 PR 号 / 议题号 /
// 触发行 key / 议题链接再 showModal；标题与后果的占位整串换。打开的同时发起 GET 预览（评审意见 2）。
// / Opening the dialog: a PR number failing isIssueNum never opens; controls reset (input emptied, confirm
// disabled, error line hidden), the PR number / issue number / trigger row key / issue link noted, then
// showModal; the title's and consequence's placeholders swap whole. The GET preview (review note 2) fires on open.
function openAllow(prId, issue, rowKey, issueUrl) {
  if (!isIssueNum(prId)) return;
  apSeq++;
  var seq = apSeq;
  apPr = String(prId);
  apIssue = issue === undefined ? null : String(issue);
  apRowKey = rowKey === undefined ? null : String(rowKey);
  apBusy = false;
  // 重开弹窗清掉上一次的预览失败标志（复位段在 showModal 之前，setAllowBusy(false) 才按「逐字相等」点亮）。
  // / Reopening clears the previous preview's failure flag (the reset sits before showModal, so
  // setAllowBusy(false) lights the button by the byte-equality test again).
  apPreviewFailed = false;
  var input = document.getElementById("ap-pr");
  input.value = "";
  setAllowBusy(false);
  var err = document.getElementById("ap-error");
  err.textContent = "";
  err.hidden = true;
  document.getElementById("ap-heading").textContent = AP.title.split("{n}").join("#" + apPr);
  document.getElementById("ap-cons-text").textContent = AP.cons.split("{n}").join(apPr).split("{i}").join(apIssue ?? "");
  document.getElementById("ap-pr-label-text").textContent = AP.prLabel;
  // 放行范围区复位成「正在读取」（评审意见 2）：链接、标题、列表、超出行全部收起清空，GET 预览回来再填。
  // / The allow-scope block resets to "reading" (review note 2): the link, the heading, the list and the overflow
  // line all fold away empty, refilled once the GET preview returns.
  var status = document.getElementById("ap-scope-status");
  status.textContent = AP.scopeLoading;
  status.hidden = false;
  document.getElementById("ap-issue-link-wrap").hidden = true;
  document.getElementById("ap-paths-head-text").hidden = true;
  var ul = document.getElementById("ap-paths");
  while (ul.firstChild) ul.removeChild(ul.firstChild);
  ul.hidden = true;
  document.getElementById("ap-paths-more-text").hidden = true;
  document.getElementById("allow-dlg").showModal();
  // GET 预览（读路由，与写路由同一份解析）：路径列表随弹窗数据下发；seq 防串台（弹窗重开后旧响应不写入）。
  // 议题链接只认 https（it.url 是快照数据，不可信，别的 scheme 一律不设 href）；路径逐条 createElement +
  // textContent（转义，绝不拼 HTML），超 AP_PATHS_MAX 的条数进「还有 n 条」行；失败本区收起、原因进错误行
  // （预览是读，不动焦点——焦点本来就在输入框上）。
  // / The GET preview (a read route, the same resolver as the write route): the path list reaches the dialog as
  // data; seq guards against cross-talk (a stale response never writes after a reopen). The issue link only takes
  // https (it.url is snapshot data, untrusted — any other scheme gets no href); each path goes through
  // createElement + textContent (escaped, HTML never assembled), the count past AP_PATHS_MAX lands in the "n
  // more" line; on failure the block folds away and the reason lands in the error line (a preview is a read,
  // focus untouched — it sits on the input already).
  fetch("/api/allow-protected/" + encodeURIComponent(prId)).then(function (r) {
    if (!r.ok) return previewFail(r);
    return r.json();
  }).then(function (out) {
    if (seq !== apSeq) return;
    status.hidden = true;
    if (typeof issueUrl === "string" && issueUrl.slice(0, 8) === "https://") {
      var a = document.getElementById("ap-issue-a");
      a.href = issueUrl;
      a.textContent = AP.issueLink.split("{i}").join(apIssue ?? "");
      document.getElementById("ap-issue-link-wrap").hidden = false;
    }
    var paths = Array.isArray(out.paths) ? out.paths.filter(function (p) { return typeof p === "string"; }) : [];
    paths.slice(0, AP_PATHS_MAX).forEach(function (p) {
      var li = document.createElement("li");
      li.textContent = p;
      ul.appendChild(li);
    });
    var head = document.getElementById("ap-paths-head-text");
    head.textContent = AP.pathsHead;
    head.hidden = paths.length === 0;
    ul.hidden = paths.length === 0;
    var more = document.getElementById("ap-paths-more-text");
    if (paths.length > AP_PATHS_MAX) {
      more.textContent = AP.pathsMore.split("{n}").join(String(paths.length - AP_PATHS_MAX));
      more.hidden = false;
    } else {
      more.hidden = true;
    }
  }).catch(function (e2) {
    if (seq !== apSeq) return;
    status.hidden = true;
    // 预览失败（#1082）：标志在 seq 守卫之后才置——旧请求的失败不能锁住新打开的弹窗；确认按钮禁用（Enter
    // 同样提交不了），放行范围没读出来就不该给人一个看起来能确认的按钮。 / Preview failed (#1082): the flag
    // sets only after the seq guard — a stale request's failure must not lock a freshly opened dialog; the
    // confirm button disables (Enter refuses too), no button that looks confirmable while the scope never read.
    apPreviewFailed = true;
    document.getElementById("ap-submit").disabled = true;
    showAllowError(e2 && typeof e2.shown === "string" ? e2.shown : ACT.failed);
  });
  // 非 ok 的预览响应转成带 shown 的拒绝（提交的 allowFail 同款）。 / A non-ok preview response becomes a rejection
  // carrying shown (the submit's allowFail, same shape).
  function previewFail(r) {
    return r.text().then(function (b) {
      var msg = b;
      try {
        var j = JSON.parse(b);
        if (j && typeof j.message === "string") msg = j.message;
      } catch (e3) {}
      throw { shown: msg || ACT.failed };
    });
  }
}
// 路径列表最多列 AP_PATHS_MAX 条（评审意见 2：限条数），超出的条数进「还有 n 条」行。 / The path list shows at
// most AP_PATHS_MAX entries (review note 2: capped), the count past it lands in the "n more" line.
var AP_PATHS_MAX = 10;
// 提交放行：输入与 PR 号逐字相等才往下走；点下这一刻定格（subPr / subTyped 先捕获，busy 置位锁死控件），nonce
// 回来后拼请求只用捕获值。失败照 decide 的 pauseFail 模式：非 ok 响应转成带 shown 的拒绝直达 catch（服务端在
// 路由之前拒掉的请求回 text/plain）；网络错误显示「操作失败」。成功关弹窗、toast（弹窗已被更新的成功不重复
// 关）。 / Submitting the allow: the input must equal the PR number byte for byte before anything moves;
// everything freezes at the click (subPr / subTyped captured up front, busy set locking the controls) and the
// request is built only from the captured values once the nonce returns. Failure follows decide's pauseFail
// pattern: a non-ok response becomes a rejection carrying shown, straight to catch (requests the server turns
// away before the route answer text/plain); a network error shows "action failed". Success closes the dialog and
// toasts (a superseded success doesn't re-close).
function submitAllow() {
  if (apPr === null || apBusy || apPreviewFailed) return;
  var subPr = apPr;
  var subTyped = document.getElementById("ap-pr").value;
  if (subTyped !== subPr) return;
  var seq = apSeq;
  apBusy = true;
  setAllowBusy(true);
  function allowFail(r) {
    return r.text().then(function (b) {
      var msg = b;
      try {
        var j = JSON.parse(b);
        if (j && typeof j.message === "string") msg = j.message;
      } catch (e) {}
      throw { shown: msg || ACT.failed };
    });
  }
  fetch("/api/nonce").then(function (r) {
    if (!r.ok) return allowFail(r);
    return r.json();
  }).then(function (n) {
    // 请求行与请求体只用点下时刻捕获的 subPr / subTyped。 / The request line and body only ever use the
    // click-time subPr / subTyped.
    return fetch("/api/allow-protected/" + encodeURIComponent(subPr), {
      method: "POST",
      headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" },
      body: "pr=" + encodeURIComponent(subTyped)
    });
  }).then(function (r) {
    if (!r.ok) return allowFail(r);
    return r.json();
  }).then(function (out) {
    if (out.ok) {
      if (seq === apSeq) {
        apBusy = false;
        setAllowBusy(false);
        document.getElementById("allow-dlg").close();
      }
      toast(AP.toast.split("{n}").join(subPr));
    } else if (seq === apSeq) {
      allowBack(typeof out.message === "string" ? out.message : ACT.failed);
    }
  }).catch(function (err) {
    if (seq === apSeq) {
      allowBack(err && typeof err.shown === "string" ? err.shown : ACT.failed);
    }
  });
}
function showAllowError(msg) {
  var el = document.getElementById("ap-error");
  el.textContent = msg;
  el.hidden = false;
}
// 失败收尾（评审意见 3/4）：解锁；响应回来时弹窗已被关（busy 期间正常途径关不掉，这是兜底）错误改走 toast——
// 往一个看不见的弹窗里写错误等于吞掉；开着才写错误行，并把焦点放回输入框（提交置 busy 禁用了持焦点的元素，
// 焦点掉到 body，键盘用户得从页面顶重新 Tab）。 / The failure wrap-up (review notes 3/4): unlock; if the dialog
// has already closed when the response lands (no normal path closes it while busy, this is the backstop) the
// error goes to the toast instead — writing into an invisible dialog is swallowing it; only when open does the
// error line fill, with focus back on the input (setting busy disabled the focused element, dropping focus to
// body, a keyboard user would re-Tab from the top of the page).
function allowBack(msg) {
  apBusy = false;
  setAllowBusy(false);
  var dlg = document.getElementById("allow-dlg");
  if (!dlg.open) { toast(msg); return; }
  showAllowError(msg);
  document.getElementById("ap-pr").focus();
}
// 输入实时判定：逐字相等才点亮确认按钮（busy 或预览失败时不动）。 / Live input check: the confirm button lights
// up on byte equality only (untouched while busy or with a failed preview).
document.getElementById("ap-pr").addEventListener("input", function () {
  if (apBusy) return;
  document.getElementById("ap-submit").disabled = apPreviewFailed || document.getElementById("ap-pr").value !== apPr;
});
// 输入框按 Enter（评审意见 6）：号码输对时等同点「确认放行」，没输对只拦默认行为、不提交；busy 或预览失败时
// 不提交（#1082）。 / Enter in the input (review note 6): the right number acts as clicking "Confirm allow"; a
// wrong one only has its default refused, no submit; nothing submits while busy or with a failed preview (#1082).
document.getElementById("ap-pr").addEventListener("keydown", function (e) {
  if (e.key !== "Enter") return;
  e.preventDefault();
  if (!apBusy && !apPreviewFailed && apPr !== null && document.getElementById("ap-pr").value === apPr) submitAllow();
});
// 提交中 Esc 的 cancel 事件拦下（评审意见 4）：busy 时关了弹窗，响应回来错误会写进一个看不见的弹窗——失败被
// 吞。 / Esc's cancel event is refused mid-submit (review note 4): closing the dialog while busy would have the
// response's error written into an invisible dialog — the failure swallowed.
document.getElementById("allow-dlg").addEventListener("cancel", function (e) {
  if (apBusy) e.preventDefault();
});
// 关闭（取消按钮、Esc 的原生行为、提交成功后由脚本 close）把焦点还给触发行的 ⋯：照 pause 的 close 监听，按
// apRowKey 现查（行被重绘换掉也能找回来）；没有触发行 key 就停在原地。 / Closing (the cancel button, Esc's
// native behavior, a script close after a successful submit) hands focus back to the trigger row's ⋯: pause's
// close listener, looked up fresh by apRowKey (surviving redraws); no trigger key leaves focus where it is.
document.getElementById("ap-close").onclick = function () {
  document.getElementById("allow-dlg").close();
};
document.getElementById("allow-dlg").addEventListener("close", function () {
  if (apRowKey === null) return;
  var row = inboxRowByKey(apRowKey);
  var b = row && row.querySelector(".ib-more");
  if (b && !b.disabled && document.activeElement !== b) b.focus();
});
document.getElementById("ap-submit").onclick = submitAllow;
// —— 设置页（#1058）：数据来自 GET /api/settings（开着的议题 + only.txt 当前名单，only 为 null 表示还没有文
// 件），保存走 POST /api/scope（同 decide / pause 的 nonce 契约）。列表、标题、差异全部 createElement /
// textContent：标题是 forge 数据、名单来自本地不可信文件，都不走 HTML 字符串拼接。
// —— The settings page (#1058): data from GET /api/settings (the open issues plus the list now in only.txt,
// only null meaning there is no file yet); saving goes through POST /api/scope (the same nonce contract as
// decide / pause). List, titles and diff are all createElement / textContent: titles are forge data and the list
// comes from an untrusted local file — neither is ever assembled through HTML string concatenation.
var settingsIssues = [];
var settingsOnly = null;
// 当前生效范围的来源（评审意见 3）：file = only.txt 生效；env = 环境变量生效（settingsEnv 是它解析出的号）；
// envBroken = 环境变量设了但解析不出；none = 文件和环境变量都没有（或环境变量为空名单）——不限范围。
// The current scope's effective source (review note 3): file = only.txt rules; env = the variable rules
// (settingsEnv holds its parsed numbers); envBroken = the variable is set but unparsable; none = neither file
// nor variable (or the variable parses empty) — unrestricted.
var settingsSource = "none";
var settingsEnv = null;
// 通知目标（#1060）的只读行：接口只给变量名与布尔（server.ts 的 notifySettings 口径），页面照画、没有编辑入口。
// / The notify targets' (#1060) read-only rows: the endpoint hands over variable names and booleans only (server.ts's
// notifySettings rule); the page draws exactly that, with no editing entry.
var settingsNotify = [];
var scBusy = false;
var scSeq = 0;
// 号表拼成 "#12, #13"（逗号加空格两种语言都成立；冒号在 span 的文案里）。 / A number list becomes "#12, #13"
// (comma + space reads fine in both languages; the colon lives in the span copy).
function scopeNames(arr) {
  var out = [];
  for (var i = 0; i < arr.length; i++) out.push("#" + arr[i]);
  return out.join(", ");
}
// 当前勾选的议题号（data-num 过 isIssueNum 才认）。 / The ticked numbers (data-num counts only past isIssueNum).
function scopeChecked() {
  var boxes = document.querySelectorAll("#scope-list input[type=checkbox]");
  var out = [];
  for (var i = 0; i < boxes.length; i++) {
    var c = boxes[i];
    if (c.checked) {
      var num = c.getAttribute("data-num");
      if (isIssueNum(num)) out.push(Number(num));
    }
  }
  return out;
}
// 画设置页：卡片常驻（列表可能为空），空状态只在数据拿不到时出现。状态行照实写当前生效的范围（评审意见 3）：
// 一个都不勾时页面上看起来像「什么都不做」，得写明此时控制器其实是不限范围或按环境变量来。过期提示先算——
// 名单里有不在开着的议题里的号，保存后它们会被去掉（服务端行为如实预告）。保存按钮没勾时禁用不隐藏（评审
// 意见 4：直接消失没有说明，旁边那行 muted 说明才是解释）；错误行复位。
// Draws the settings panel: the card stays (the list may be empty), the empty state only appears when the data is
// unreadable. The status line states the scope currently in effect (review note 3): with nothing ticked the page
// reads as "does nothing", so it must say the controller is in fact unrestricted or following the variable. The
// stale note is computed first — numbers in the list that are no longer open issues will be dropped on save (the
// server's behavior, announced honestly). The save button disables instead of hiding with nothing ticked (review
// note 4: vanishing explains nothing; the muted line beside it is the explanation); the error line resets.
function renderSettings() {
  var openNums = [];
  for (var i = 0; i < settingsIssues.length; i++) openNums.push(settingsIssues[i].number);
  var stale = settingsOnly === null ? [] : settingsOnly.filter(function (n) { return openNums.indexOf(n) < 0; });
  var staleEl = document.getElementById("scope-stale");
  if (stale.length > 0) {
    staleEl.textContent = SC.stale + scopeNames(stale);
    staleEl.hidden = false;
  } else {
    staleEl.hidden = true;
  }
  var stateEl = document.getElementById("scope-state");
  if (settingsSource === "file") {
    stateEl.textContent = settingsOnly !== null && settingsOnly.length > 0 ? SC.stateFile + scopeNames(settingsOnly) : SC.stateFileEmpty;
  } else if (settingsSource === "env") {
    stateEl.textContent = SC.stateEnv + (settingsEnv !== null ? scopeNames(settingsEnv) : "");
  } else if (settingsSource === "envBroken") {
    stateEl.textContent = SC.stateEnvBroken;
  } else {
    stateEl.textContent = SC.stateNone;
  }
  var list = document.getElementById("scope-list");
  while (list.firstChild) list.removeChild(list.firstChild);
  for (var j = 0; j < settingsIssues.length; j++) {
    var it = settingsIssues[j];
    var lab = document.createElement("label");
    var box = document.createElement("input");
    box.type = "checkbox";
    box.setAttribute("data-num", String(it.number));
    box.checked = settingsOnly !== null && settingsOnly.indexOf(it.number) >= 0;
    var txt = document.createElement("span");
    txt.textContent = "#" + it.number + " " + it.title;
    lab.appendChild(box);
    lab.appendChild(txt);
    // 每个议题单独一行：label 是行内元素，外面套块级 div 再挂进列表。 / One issue per row: the inline label is
    // wrapped in a block-level div before joining the list.
    var row = document.createElement("div");
    row.appendChild(lab);
    list.appendChild(row);
  }
  document.getElementById("scope-save").disabled = scopeChecked().length === 0;
  document.getElementById("scope-error").hidden = true;
}
// 画通知目标表（#1060）：四列（格式 / URL 变量 / 最低级别 / 是否已设置），配了签名密钥在状态格注明（{e} 整串
// 换）；一格一 td，全部 textContent——env 变量名虽是本地配置，也不走 HTML 拼接。没配目标清空表格、亮「未配置
// 推送目标」。这是纯只读展示：整张卡片没有 input / button，改动只能去 .sandcastle/sandcastle.config.ts。
// 名字刻意带 Targets：浏览器推送授权的三态画函数（#1049）占用了 renderNotify，同名声明会互相顶掉。
// Draws the notify-targets table (#1060): four columns (format / URL variable / minimum level / set?), with a
// signing secret noted inside the status cell ({e} swapped whole); one td per cell, all textContent — the env
// variable name may be local config, but it never goes through HTML concatenation either. With no targets the
// table clears and "no push targets" lights up. This is a purely read-only display: the whole card holds no
// input / button — changes belong in .sandcastle/sandcastle.config.ts. The name deliberately carries Targets:
// the browser-push permission's three-state painter (#1049) owns renderNotify, and same-named declarations
// shadow each other.
function renderNotifyTargets() {
  var table = document.getElementById("notify-table");
  table.textContent = "";
  var empty = document.getElementById("notify-empty");
  if (settingsNotify.length === 0) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  head(table, ["nt-format", "nt-env", "nt-level", "nt-state"]);
  for (var i = 0; i < settingsNotify.length; i++) {
    var t = settingsNotify[i];
    var status = t.hasUrl ? NT.set : NT.unset;
    if (typeof t.secretEnv === "string") status += (t.hasSecret ? NT.secretSet : NT.secretUnset).split("{e}").join(t.secretEnv);
    row(table, [{ text: t.format }, { text: t.env }, { text: t.minLevel }, { text: status }]);
  }
}
// 拉一次设置数据：进路由时调、保存成功后再调，成功重画；失败把整块卡片换成空状态（服务端 message 如实带出，
// 脱敏在服务端已做）。only 不是 null 也不是数组、issues 形状不对、scopeSource 认不出、envOnly 形状不对、notify
// 不是数组都算失败（fail-closed：没有真实状态就不给可保存的样子）。
// Fetches the settings data once: called on entering the route and again after a successful save, redrawing on
// success; a failure swaps the whole card for the empty state (the server's message carried verbatim — redaction
// already happened server-side). An only that is neither null nor an array, a misshapen issues, an unknown
// scopeSource, a misshapen envOnly or a non-array notify all count as failures too (fail-closed: without the real
// state nothing may look savable).
function loadSettings() {
  fetch("/api/settings").then(function (r) {
    if (!r.ok) return r.text().then(function (b) {
      var msg = b;
      try {
        var j = JSON.parse(b);
        if (j && typeof j.message === "string") msg = j.message;
      } catch (e) {}
      throw { shown: msg || ACT.failed };
    });
    return r.json();
  }).then(function (snap) {
    if (!snap || !Array.isArray(snap.issues) || !(snap.only === null || Array.isArray(snap.only))) throw { shown: ACT.failed };
    // 来源字段也要认得出（fail-closed）：认不出就当数据坏了，不给可保存的样子。 / The source field must be
    // recognizable too (fail-closed): an unknown one counts as broken data — nothing may look savable.
    var src = snap.scopeSource;
    if (src !== "file" && src !== "env" && src !== "envBroken" && src !== "none") throw { shown: ACT.failed };
    if (!(snap.envOnly === null || Array.isArray(snap.envOnly))) throw { shown: ACT.failed };
    // notify（#1060）也要认得出形状（fail-closed）：不是数组当数据坏了；逐项过滤，形状不对的行不画——
    // secretEnv 在的行必须带 hasSecret 布尔，接口不该给值本身、这里也不收。
    // notify (#1060) must be shape-checked too (fail-closed): a non-array counts as broken data; rows are
    // filtered one by one and misshapen ones never draw — a row with a secretEnv must carry the hasSecret
    // boolean; the endpoint should hand over no values and none are accepted here.
    if (!Array.isArray(snap.notify)) throw { shown: ACT.failed };
    settingsIssues = snap.issues.filter(function (it) {
      return it && typeof it.number === "number" && isIssueNum(String(it.number)) && typeof it.title === "string";
    });
    settingsOnly = snap.only === null ? null : snap.only.filter(function (n) { return typeof n === "number" && isIssueNum(String(n)); });
    settingsSource = src;
    settingsEnv = snap.envOnly === null ? null : snap.envOnly.filter(function (n) { return typeof n === "number" && isIssueNum(String(n)); });
    settingsNotify = snap.notify.filter(function (n) {
      return n && typeof n.format === "string" && typeof n.env === "string" && typeof n.minLevel === "string" && typeof n.hasUrl === "boolean" && (n.secretEnv === undefined || (typeof n.secretEnv === "string" && typeof n.hasSecret === "boolean"));
    });
    document.getElementById("scope-empty").hidden = true;
    document.getElementById("scope-card").hidden = false;
    renderSettings();
    document.getElementById("notify-card").hidden = false;
    renderNotifyTargets();
  }).catch(function (err) {
    settingsIssues = [];
    settingsOnly = null;
    settingsSource = "none";
    settingsEnv = null;
    settingsNotify = [];
    document.getElementById("scope-card").hidden = true;
    document.getElementById("notify-card").hidden = true;
    document.getElementById("scope-empty").hidden = false;
    document.getElementById("scope-empty-sub").textContent = err && typeof err.shown === "string" ? err.shown : ACT.failed;
  });
}
function setScopeBusy(busy) {
  document.getElementById("sc-submit").disabled = busy;
  document.getElementById("sc-close").disabled = busy;
  var boxes = document.querySelectorAll("#scope-list input[type=checkbox]");
  for (var i = 0; i < boxes.length; i++) boxes[i].disabled = busy;
}
function showScopeError(msg) {
  var el = document.getElementById("sc-error");
  el.textContent = msg;
  el.hidden = false;
}
// 被拒后收尾（评审意见 2，评审意见 3/4 补 open 判断与 toast 兜底）：解锁；弹窗已关错误走 toast；开着才把焦点
// 放回弹窗里的「取消」——提交时 setScopeBusy 禁用了当时持焦点的按钮，焦点落到 body，键盘用户得从页面顶重新
// Tab；错误文案就在弹窗里，焦点也该在弹窗里。
// The rejection wrap-up (review note 2, with review notes 3/4's open check and toast fallback): unlock; a closed
// dialog sends the error to the toast; only when open does focus return to the dialog's "Cancel" — submitting
// disabled the focused button via setScopeBusy, dropping focus to body, and a keyboard user would re-Tab from
// the top of the page; the error text lives in the dialog, and so should the focus.
function scopeBack(msg) {
  scBusy = false;
  setScopeBusy(false);
  var dlg = document.getElementById("scope-dlg");
  if (!dlg.open) { toast(msg); return; }
  showScopeError(msg);
  document.getElementById("sc-close").focus();
}
// 打开确认弹窗：一个都没勾就不开（也不发任何请求）。后果说明按有没有旧文件取：第一次保存多带「顶替
// SANDCASTLE_ONLY 环境变量」一句（已拍板的文案）。当前不限范围（没有文件、或文件里只有注释，环境变量也没设）
// 时先写明这次保存是收窄（评审意见 3）。差异两行如实列出这次保存会写入和去掉的号（各占一行）；没有变化就不显示
// 差异区（照旧名单保存一遍也要过弹窗——写文件的动作由人确认）。
// Opens the confirm dialog: nothing ticked, nothing opens (and nothing is sent). The consequence sentence picks
// by whether an old file exists: a first save adds the "replaces the SANDCASTLE_ONLY environment variable"
// sentence (the decided copy). When the scope is currently unrestricted (no file, or a comments-only file, with
// no variable either) the dialog states up front that this save narrows it (review note 3). The diff lines list
// honestly which numbers this save writes and drops; with no change the diff block hides (re-saving an unchanged
// list still passes the dialog — a file write is a human's confirm).
function openScope() {
  var picked = scopeChecked();
  if (picked.length === 0) return;
  scSeq++;
  scBusy = false;
  setScopeBusy(false);
  document.getElementById("sc-error").hidden = true;
  document.getElementById("sc-heading").textContent = SC.title;
  document.getElementById("sc-cons-text").textContent = settingsOnly === null ? SC.cons + SC.consNew : SC.cons;
  var old = settingsOnly === null ? [] : settingsOnly;
  var adds = picked.filter(function (n) { return old.indexOf(n) < 0; });
  var drops = old.filter(function (n) { return picked.indexOf(n) < 0; });
  var diff = document.getElementById("sc-diff");
  var parts = [];
  // 不限范围收窄成 N 个议题这句放差异区第一行；{N} 照 att 的占位写法替换。 / The "narrows from unrestricted to
  // N issues" sentence takes the diff block's first line; {N} replaces like att's placeholder. 只勾一个用单数句
  // （英文不写 1 issues）。 / One ticked uses the singular sentence (no "1 issues" in English).
  if (settingsSource === "none" || (settingsSource === "file" && settingsOnly !== null && settingsOnly.length === 0)) {
    parts.push(picked.length === 1 ? SC.narrowOne : SC.narrow.replace("{N}", String(picked.length)));
  }
  if (adds.length > 0) parts.push(SC.diffAdd + scopeNames(adds));
  if (drops.length > 0) parts.push(SC.diffDrop + scopeNames(drops));
  // 差异两行：每段一个块级 div 各占一行（空格拼进同一行时前一段的号和后一段的标题连着读，容易看错）。 / Two
  // diff lines: one block-level div per part (space-joined on one line, the first part's numbers ran into the
  // second part's label and misread).
  while (diff.firstChild) diff.removeChild(diff.firstChild);
  parts.forEach(function (t) {
    var line = document.createElement("div");
    line.textContent = t;
    diff.appendChild(line);
  });
  diff.hidden = parts.length === 0;
  document.getElementById("scope-dlg").showModal();
}
function submitScope() {
  if (scBusy) return;
  var subPicked = scopeChecked();
  if (subPicked.length === 0) return;
  var seq = scSeq;
  scBusy = true;
  setScopeBusy(true);
  // 照 pause 的 pauseFail：非 ok 响应转成带 shown 的拒绝，后面的 then 全跳过、直达 catch。 / Like pause's
  // pauseFail: a non-ok response becomes a rejection carrying shown, skipping every later then straight to catch.
  function scopeFail(r) {
    return r.text().then(function (b) {
      var msg = b;
      try {
        var j = JSON.parse(b);
        if (j && typeof j.message === "string") msg = j.message;
      } catch (e) {}
      throw { shown: msg || ACT.failed };
    });
  }
  fetch("/api/nonce").then(function (r) {
    if (!r.ok) return scopeFail(r);
    return r.json();
  }).then(function (n) {
    // 请求体只用点下时刻捕获的 subPicked：提交中改勾选改变不了发出的名单。 / The body only ever uses the
    // click-time subPicked: re-ticking mid-submit cannot change the list that gets sent.
    return fetch("/api/scope", {
      method: "POST",
      headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" },
      body: "issues=" + encodeURIComponent(subPicked.join(","))
    });
  }).then(function (r) {
    if (!r.ok) return scopeFail(r);
    return r.json();
  }).then(function (out) {
    if (out.ok) {
      if (seq === scSeq) {
        scBusy = false;
        setScopeBusy(false);
        document.getElementById("scope-dlg").close();
      }
      // 被更新的成功也 toast。 / A superseded success still toasts.
      toast(SC.toast);
      // 名单变了：重拉数据，勾选状态、过期提示、保存按钮跟着新名单走。 / The list changed: refetch, so tick
      // state, the stale note and the save button follow the new list.
      loadSettings();
    } else if (seq === scSeq) {
      scopeBack(typeof out.message === "string" && out.message !== "" ? out.message : ACT.failed);
    }
  }).catch(function (err) {
    if (seq === scSeq) {
      scopeBack(err && typeof err.shown === "string" ? err.shown : ACT.failed);
    }
  });
}
document.getElementById("sc-close").onclick = function () {
  document.getElementById("scope-dlg").close();
};
// 提交中 Esc 的 cancel 事件拦下（评审意见 4，放行弹窗同款）。 / Esc's cancel event is refused mid-submit (review
// note 4, the allow dialog's shape).
document.getElementById("scope-dlg").addEventListener("cancel", function (e) {
  if (scBusy) e.preventDefault();
});
// 关闭（取消、Esc、成功后脚本 close）焦点回保存按钮：它不随列表重画消失，但没勾时是禁用的，
// disabled 时不抢焦点。 / Closing (cancel, Esc, the script close after success) hands focus back to the save
// button: it never disappears with a list redraw, but sits disabled with nothing ticked — no focus stealing
// while disabled.
document.getElementById("scope-dlg").addEventListener("close", function () {
  var b = document.getElementById("scope-save");
  if (!b.hidden && !b.disabled && document.activeElement !== b) b.focus();
});
document.getElementById("sc-submit").onclick = submitScope;
document.getElementById("scope-save").onclick = openScope;
// 勾选变化委托在列表容器上（行会整体重画，监听挂在容器不丢）：没勾选就禁用保存按钮，旁边那行 muted 说明
// 讲清为什么（评审意见 4）。 / Tick changes delegate on the list container (rows redraw wholesale; the listener
// on the container survives): the save button disables with nothing ticked, and the muted line beside it says
// why (review note 4).
document.getElementById("scope-list").addEventListener("change", function () {
  document.getElementById("scope-save").disabled = scopeChecked().length === 0;
});
// 一句话派活（#1310）：预览 → 确认两步。确认发给预览时刻捕获的同一句话——弹窗里看到的草稿就是会建出来的
// 议题；所有来自输入与回包的文字只走 textContent（ADR 0020）；回包 number 过不了 isIssueNum 就不画结果只报
// 错、url 过不了 safeUrl 就只显示议题号文字不给链接（fail-closed）。 / One-line dispatch (#1310): preview
// then confirm in two steps. The confirm sends the very sentence captured at preview time — the dialog's draft
// is exactly the ticket that gets created; every text from the input or the response rides textContent only
// (ADR 0020); a response number failing isIssueNum draws no result, only the error, and a url failing safeUrl
// leaves the bare number text with no link (fail-closed).
var dpBusy = false;
var dpText = "";
function setDispatchBusy(busy) {
  dpBusy = busy;
  document.getElementById("dp-confirm").disabled = busy;
  document.getElementById("dp-cancel").disabled = busy;
  document.getElementById("dp-busy").hidden = !busy;
}
function showDispatchError(msg) {
  var el = document.getElementById("dp-error");
  el.textContent = msg;
  el.hidden = false;
}
// 非 ok / 非 JSON 回包的兜底（照 scopeFail）：尽力读 message，读不出退 DP.failed。 / The non-ok / non-JSON
// response fallback (scopeFail's shape): read the message best-effort, DP.failed when nothing parses.
function dispatchFail(r) {
  return r.text().then(function (b) {
    var msg = "";
    try {
      var j = JSON.parse(b);
      if (j && typeof j.message === "string") msg = j.message;
    } catch (e) {}
    throw { shown: msg || DP.failed };
  });
}
// 预览：拿草稿开弹窗，不建任何东西。空输入就地报错、不发请求（与服务端空句文案一致，省一次往返）；弹窗开着
// 或上一请求在途时不重复发。弹窗重开时确认按钮恢复（上一轮成功后收起了）、结果与错误清空。 / Preview: fetch
// the draft and open the dialog, creating nothing. An empty input errors inline and sends nothing (the server's
// empty-sentence wording, minus a round trip); no re-send while the dialog is open or a request is in flight.
// Reopening restores the confirm button (folded away after a previous success), puts the cancel button back to
// "Cancel" (#1358 — it read "Close" after the success; the restore lives here rather than in closeDispatch because
// Esc and the native cancel event close the dialog without passing through it) and clears result and error.
function dispatchPreview() {
  if (dpBusy || document.getElementById("dispatch-dlg").open) return;
  var ta = document.getElementById("dispatch-text");
  var text = ta.value;
  if (text.trim() === "") {
    var el = document.getElementById("dispatch-error");
    el.textContent = DP.empty;
    el.hidden = false;
    return;
  }
  document.getElementById("dispatch-error").hidden = true;
  dpBusy = true;
  setDispatchBusy(true);
  fetch("/api/nonce").then(function (r) {
    if (!r.ok) return dispatchFail(r);
    return r.json();
  }).then(function (n) {
    // 请求体只用点下时刻捕获的 text：提交中改输入改变不了发出的句子。 / The body only ever uses the click-time
    // text: editing the textarea mid-submit cannot change the sentence that gets sent.
    return fetch("/api/dispatch", {
      method: "POST",
      headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" },
      body: "text=" + encodeURIComponent(text)
    });
  }).then(function (r) {
    if (!r.ok) return dispatchFail(r);
    return r.json();
  }).then(function (out) {
    dpBusy = false;
    setDispatchBusy(false);
    // 草稿形状判不过当失败（fail-closed）：不弹只有半份内容的弹窗。 / A draft failing its shape counts as a
    // failure (fail-closed): no dialog opens with half a draft in it.
    if (!out || out.ok !== true || typeof out.title !== "string" || typeof out.body !== "string" || !Array.isArray(out.labels)) throw { shown: DP.failed };
    dpText = text;
    document.getElementById("dp-heading").textContent = DP.title;
    document.getElementById("dp-title-text").textContent = out.title;
    document.getElementById("dp-body").textContent = out.body;
    // 标签区：头部文字 + 每个标签一枚 span（textContent，逐个建）。 / The labels block: a heading plus one span
    // per label (textContent, built one by one).
    var labels = document.getElementById("dp-labels");
    labels.textContent = "";
    labels.appendChild(document.createTextNode(DP.labelsHead));
    out.labels.forEach(function (l) {
      var chip = document.createElement("span");
      chip.className = "dispatch-label";
      chip.textContent = String(l);
      labels.appendChild(chip);
    });
    document.getElementById("dp-error").hidden = true;
    document.getElementById("dp-result").hidden = true;
    document.getElementById("dp-note").hidden = true;
    document.getElementById("dp-confirm").hidden = false;
    document.getElementById("dp-cancel").textContent = DP.cancel;
    document.getElementById("dispatch-dlg").showModal();
  }).catch(function (err) {
    setDispatchBusy(false);
    document.getElementById("dispatch-error").textContent = err && typeof err.shown === "string" ? err.shown : DP.failed;
    document.getElementById("dispatch-error").hidden = false;
  });
}
// 确认：带 confirm=1 再 POST 一次，成功在弹窗里画结果行（议题号 + 可选链接）；失败报服务端 message。取消 /
// Esc / 成功后关弹窗都不建任何东西——创建只发生在 confirm=1 的那次 POST；成功后确认按钮收起，再点一次会建出
// 重复议题。 / Confirm: one more POST with confirm=1; success draws the result line (issue number plus an
// optional link) in the dialog; failure reports the server's message. Cancel, Esc or closing after success
// create nothing — creation happens only in the confirm=1 POST; on success the confirm button folds away, one
// more press would file a duplicate. Wherever the confirm button folds (success, or a bad issue number below)
// the cancel button is the dialog's only button left and reads "Close" (#1358) — the ticket already exists, so
// "Cancel" would read as undoable.
function dispatchConfirm() {
  if (dpBusy) return;
  dpBusy = true;
  setDispatchBusy(true);
  document.getElementById("dp-error").hidden = true;
  fetch("/api/nonce").then(function (r) {
    if (!r.ok) return dispatchFail(r);
    return r.json();
  }).then(function (n) {
    return fetch("/api/dispatch", {
      method: "POST",
      headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" },
      body: "text=" + encodeURIComponent(dpText) + "&confirm=1"
    });
  }).then(function (r) {
    if (!r.ok) return dispatchFail(r);
    return r.json();
  }).then(function (out) {
    setDispatchBusy(false);
    if (!out || out.ok !== true) throw { shown: out && typeof out.message === "string" && out.message !== "" ? out.message : DP.failed };
    // 议题号先过校验再显示（回包不可信）：认不出就不画结果。但 ok:true 说明服务端已建好议题，确认钮先收起、
    // 报「可能已创建」——再点一次会建出重复议题。 / The issue number passes its check before display (the
    // response is untrusted): unrecognized, no result draws. Yet ok:true means the server already filed it, so the
    // confirm button folds first and the error says "may already exist" — one more press would file a duplicate.
    if (typeof out.number !== "number" || !isIssueNum(out.number)) {
      document.getElementById("dp-confirm").hidden = true;
      document.getElementById("dp-cancel").textContent = DP.close;
      throw { shown: DP.maybeCreated };
    }
    document.getElementById("dp-result-num").textContent = DP.resultFmt.split("{n}").join(String(out.number));
    var a = document.getElementById("dp-result-a");
    var url = safeUrl(out.url);
    if (url !== null) {
      a.href = url;
      a.textContent = DP.view;
      a.hidden = false;
    } else {
      a.hidden = true;
    }
    document.getElementById("dp-result").hidden = false;
    // 不限范围附注（服务端 unrestricted:true 才亮）。 / The unrestricted note (lit only on the server's
    // unrestricted:true).
    if (out.unrestricted === true) {
      document.getElementById("dp-note").textContent = DP.unrestricted;
      document.getElementById("dp-note").hidden = false;
    }
    document.getElementById("dp-confirm").hidden = true;
    document.getElementById("dp-cancel").textContent = DP.close;
  }).catch(function (err) {
    setDispatchBusy(false);
    showDispatchError(err && typeof err.shown === "string" ? err.shown : DP.failed);
  });
}
// 「取消」在提交中被禁用（setDispatchBusy），Esc 的 cancel 事件提交中拦下（scope-dlg 同款）——确认请求在途时
// 关掉弹窗会让人以为没建。 / "Cancel" sits disabled mid-submit (setDispatchBusy) and Esc's cancel event is
// refused mid-submit (scope-dlg's shape) — closing while the confirm is in flight would read as nothing created.
function closeDispatch() {
  document.getElementById("dispatch-dlg").close();
}
document.getElementById("dp-cancel").onclick = closeDispatch;
document.getElementById("dp-confirm").onclick = dispatchConfirm;
document.getElementById("dispatch-dlg").addEventListener("cancel", function (e) {
  if (dpBusy) e.preventDefault();
});
// 关闭（取消、Esc、成功后）焦点回卡片的输入框：它不随帧重画消失，禁用态只发生在提交中、关闭即解禁，不抢焦点。
// / Closing (cancel, Esc, after success) hands focus back to the card's textarea: it never disappears with a
// frame redraw, sits disabled only mid-submit and is re-enabled by then — no focus stealing.
document.getElementById("dispatch-dlg").addEventListener("close", function () {
  var ta = document.getElementById("dispatch-text");
  if (document.activeElement !== ta) ta.focus();
});
document.getElementById("dispatch-form").addEventListener("submit", function (e) {
  e.preventDefault();
  dispatchPreview();
});
// 队列面板（控制台 6，#688）：说明和链接都是服务端算好的（议题号校验过才给 href），这里只渲染；链接仍只认
// https:// 开头，值一律 textContent。快照过期时 note 在上、行照常列出；损坏 / 缺失时只有 note。快照过期整块
// 降灰（#1182：表与行容器加 q-dim，说明行的琥珀警告照旧不降，fresh 时去掉）；行状态里的 ended 是服务端交叉
// 核对好的派生态（#1182），这里照 label 画；在跑数也是服务端算好的（q.running，只数仍是 running 的行），只在
// fresh / stale 且是数字时显示——none / corrupt 没有可信快照，不显数。快照生成时刻（#1183）也是服务端来的
// 原样值：fmtShort 短格式、完整 ISO 放 title。
// The queue panel (console 6, #688): the reasons and links are computed server-side (an href only for validated
// numbers); this only renders, links still take only https:// urls and every value goes through textContent. A
// stale snapshot shows the note above the rows as usual; a corrupt / missing one leaves just the note. A stale
// snapshot dims the whole block (#1182: the table and the row container gain q-dim while the note line's amber
// warning stays, and fresh clears it); an "ended" row state is the server-cross-checked derived state (#1182),
// drawn here by label alone; the running count is server-computed too (q.running, only rows still running) and
// shows only when fresh / stale and actually a number — none / corrupt has no trusted snapshot, so no number.
// The snapshot's instant (#1183) rides the server value verbatim too: fmtShort's short format, full ISO on the title.
function renderQueue(snap) {
  var q = snap.queue;
  var note = document.getElementById("queue-note");
  if (q && q.note) {
    note.textContent = q.note;
    note.hidden = false;
  } else {
    note.textContent = "";
    note.hidden = true;
  }
  // 只有 fresh 快照才可能是「空队列」；fresh / stale 列出行（stale 的 note 写明数据时刻）；缺失 / 损坏 / 认不出
  // 的状态（或没有 q）只显示 note（fail-closed）。
  // Only a fresh snapshot can be an "empty queue"; fresh / stale list the rows (stale's note dates the data); a
  // missing / corrupt / unknown status (or no q) shows just the note (fail-closed).
  var fresh = !!q && q.status === "fresh";
  var listed = fresh || (!!q && q.status === "stale");
  var rows = (listed && q.rows) || [];
  document.getElementById("queue").hidden = rows.length === 0;
  document.getElementById("queue-empty").hidden = !(fresh && rows.length === 0);
  // 快照过期整块降灰（#1182）：数据还是那份快照的，看之前先知道它旧了。 / A stale snapshot dims the whole block
  // (#1182): the data is still that snapshot's, and the reader should know it's old before looking.
  var dim = !!q && q.status === "stale";
  document.getElementById("queue").classList.toggle("q-dim", dim);
  document.getElementById("queue-body").classList.toggle("q-dim", dim);
  // 在跑数（#1182）：卡片说明行写服务端算好的在跑数，ended 行不算。 / The running count (#1182): the card's note
  // line carries the server-computed running count, ended rows excluded.
  var runEl = document.getElementById("queue-running");
  var running = q && typeof q.running === "number" && listed ? q.running : null;
  if (running === null) {
    runEl.textContent = "";
    runEl.hidden = true;
  } else {
    runEl.textContent = label("q-run-count").replace("{n}", String(running));
    runEl.hidden = false;
  }
  // 快照生成时刻（#1183）：说明区写「快照 + fmtShort 短格式」（完整 ISO 放 title 悬停可见），没有 at 或没有
  // 可信快照（none / corrupt）时清空隐藏。at 是本地输入，只走 textContent / setAttribute。
  // / The snapshot instant (#1183): the note line reads "Snapshot + fmtShort's short format" (full ISO on the
  // title for hover), cleared and hidden without an at or a trusted snapshot (none / corrupt). at is local input,
  // textContent / setAttribute only.
  var atEl = document.getElementById("queue-at");
  if (q && q.at) {
    atEl.textContent = label("q-at") + " " + fmtShort(q.at, Date.now());
    atEl.setAttribute("title", q.at);
    atEl.hidden = false;
  } else {
    atEl.textContent = "";
    atEl.removeAttribute("title");
    atEl.hidden = true;
  }
  var body = document.getElementById("queue-body");
  body.textContent = "";
  rows.forEach(function (r) {
    var tr = document.createElement("tr");
    var num = document.createElement("td");
    var url = safeUrl(r.href);
    var issue = document.createElement(url ? "a" : "span");
    issue.textContent = "#" + r.issue;
    if (url) {
      issue.href = url;
      issue.target = "_blank";
      issue.rel = "noopener noreferrer";
    }
    num.appendChild(issue);
    tr.appendChild(num);
    var state = document.createElement("td");
    // 状态格不折行（#1241，照 #1216 的 td.st）：「已结束（快照未更新）」折成两行把行撑高。 / The state cell
    // doesn't wrap (#1241, #1216's td.st): "ended (snapshot stale)" folded onto two lines and grew the row.
    state.className = "st";
    state.textContent = lblOf(QUEUE_LABEL, r.state);
    tr.appendChild(state);
    var why = document.createElement("td");
    // 没开工的原因（#1241）：在跑 / 已调度这类没有原因也没有链接的行写「—」，不再留空白格。 / Why not started
    // (#1241): rows with neither a reason nor links (running / scheduled and the like) read "—", never a blank
    // cell.
    if (!r.reason && (r.links || []).length === 0) {
      why.textContent = "—";
    } else {
      if (r.reason) why.appendChild(document.createTextNode(r.reason + " "));
      (r.links || []).forEach(function (l, i) {
        if (i > 0) why.appendChild(document.createTextNode(" "));
        var url2 = safeUrl(l.href);
        var link = document.createElement(url2 ? "a" : "span");
        link.textContent = l.text;
        if (url2) {
          link.href = url2;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
        }
        why.appendChild(link);
      });
    }
    tr.appendChild(why);
    // 有链接的队列行可聚焦，Enter / 点击都打开（§6：Enter 执行该行主按钮或打开）。行内 <a> / <button> 冒上来的
    // 点击交给它们自己，不再由行多开一个标签页。 / A queue row with a link is focusable; both Enter and a click
    // open it (§6: Enter runs the row's primary action or opens it). A click bubbling up from an <a> / <button>
    // inside the row belongs to that control; the row doesn't open an extra tab.
    if (url) {
      var openRow = function () { window.open(url, "_blank", "noopener"); };
      tr.onclick = function (e) {
        if (e.target.closest && e.target.closest("a,button")) return;
        openRow();
      };
      focusRow(tr, openRow, isIssueNum(r.issue) ? "queue:" + r.issue : null);
    }
    body.appendChild(tr);
  });
}
// 议题索引：把快照里队列与待办（和在跑）涉及的议题折成一行一条。标题按 待办 → 队列行（快照带标题，#1109）
// → 依赖图（已加载时的同号议题）→「—」取，服务端已清洗，这里只按纯文本渲染；状态取最有动作价值的一重：
// 待办 > 在跑 > 队列；显示状态取自队列且是跳过行时，把没开工的原因记进行对象（待办 / 在跑已占了状态的行不
// 显示），议题页拼在位置后。用无原型对象避免 __proto__ 这类键。
// The issue index: folds the issues the snapshot's queue and to-dos (and running deliveries) touch into one row
// each. The title comes as to-do → queue row (the snapshot's title, #1109) → the deps graph (the same-numbered
// issue, when loaded) → "—", all cleaned server-side and rendered as plain text here; the state is the most
// actionable leg: to-do > running > queue; when the shown state comes from the queue and is a skipped row, the
// reason rides on the row object (to-do / running rows that already claimed the state show none), and the issues
// page joins it after the location. A prototype-less object keeps __proto__-like keys out.
function issueIndex(snap) {
  var map = Object.create(null);
  var order = [];
  function slot(n) {
    var k = String(n);
    if (!(k in map)) {
      map[k] = { num: k, title: "—", state: null, run: false, todo: false, queue: false, reason: "" };
      order.push(k);
    }
    return map[k];
  }
  ((snap.todo && snap.todo.items) || []).forEach(function (it) {
    var s = slot(it.issue);
    s.todo = true;
    if (!s.state) {
      var ts = TODO_STATE[it.kind] || { icon: "i-idle", cls: "t-idle" };
      s.state = { icon: ts.icon, cls: ts.cls, text: lblOf(TODO_LABEL, it.kind) };
    }
    if (s.title === "—" && it.title) s.title = it.title;
  });
  (snap.running || []).forEach(function (r) {
    var s = slot(r.issue);
    s.run = true;
    if (!s.state) s.state = { icon: QUEUE_STATE.running.icon, cls: QUEUE_STATE.running.cls, text: QUEUE_LABEL.running };
  });
  var q = snap.queue;
  var rows = q && (q.status === "fresh" || q.status === "stale") ? q.rows || [] : [];
  rows.forEach(function (r) {
    var s = slot(r.issue);
    s.queue = true;
    if (!s.state) {
      var qs = QUEUE_STATE[r.state] || QUEUE_STATE.skipped;
      s.state = { icon: qs.icon, cls: qs.cls, text: lblOf(QUEUE_LABEL, r.state) };
      // 显示状态取自队列且是跳过行才记没开工的原因（和总览队列面板同一份文案，已在服务端清洗过）。
      // / The reason is recorded only when the shown state comes from the queue and the row is skipped (the same
      // copy as the overview queue panel, already cleaned server-side).
      if (r.state === "skipped" && r.reason) s.reason = r.reason;
    }
    // 快照带标题（服务端已清洗）且待办没给标题时补上。 / The snapshot's title (cleaned server-side) fills in
    // when the to-do gave none.
    if (s.title === "—" && r.title) s.title = r.title;
  });
  // 依赖图已加载时，用同号议题的标题补仍显示「—」的行（deps-panel 服务端已净化；number 是数字、title 是非空
  // 字符串才认，畸形元素跳过）。不在索引里的依赖图议题不新增行。 / With the deps graph loaded, an issue still
  // showing "—" takes its title from the same-numbered deps issue (sanitized by deps-panel server-side; an element
  // counts only with a numeric number and a non-empty string title, malformed ones are skipped). Deps issues
  // outside the index add no rows.
  if (snap.deps && typeof snap.deps === "object" && Array.isArray(snap.deps.issues)) {
    snap.deps.issues.forEach(function (d) {
      if (!d || typeof d !== "object" || typeof d.number !== "number" || typeof d.title !== "string" || d.title === "") return;
      var s = map[String(d.number)];
      if (s && s.title === "—") s.title = d.title;
    });
  }
  return order.map(function (k) { return map[k]; });
}
// 议题详情页标题的第二级（#1158）：不在待办里的议题从 issueIndex 的结果取标题——队列行（快照带标题）/
// 依赖图同号议题已带，槽位卡的标题本来也取自它（快照 running[] 不带标题字段，服务端不加）；按议题号找到行
// 且标题不是「—」才用，取不到返回 null（调用方只写议题号）。
// / The issue detail page's title's second leg (#1158): an issue missing from the to-dos takes its title from
// issueIndex's result — the queue row (the snapshot's title) / the deps graph's same-numbered issue already
// carry one, and the slot cards draw theirs from it too (the snapshot's running[] has no title field, and the
// server stays as-is). The row found by number and a title that isn't "—" both count; anything else returns
// null (the caller writes the bare number).
function issueTitle(snap, num) {
  if (!snap || typeof snap !== "object") return null;
  var rows = issueIndex(snap);
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].num === String(num) && rows[i].title !== "—") return rows[i].title;
  }
  return null;
}
// 议题页（#/issues）：议题号、标题、状态（三重编码）、所在位置四列；行可聚焦，Enter / 点击进 #/issue/<n>。
// The issues page (#/issues): issue, title, state (triple-encoded) and location columns; rows are focusable and
// both Enter and a click open #/issue/<n>.
function renderIssues(snap) {
  var list = snap ? issueIndex(snap) : [];
  var body = document.getElementById("issues-body");
  body.textContent = "";
  list.forEach(function (s) {
    var tr = document.createElement("tr");
    var num = document.createElement("td");
    if (isIssueNum(s.num)) {
      var a = document.createElement("a");
      a.textContent = "#" + s.num;
      a.href = "#/issue/" + s.num;
      num.appendChild(a);
    } else {
      num.textContent = "#" + s.num;
    }
    tr.appendChild(num);
    var title = document.createElement("td");
    title.textContent = s.title;
    tr.appendChild(title);
    var st = document.createElement("td");
    if (s.state) {
      // 状态格固定带 st 类（#1216）：nowrap 挂在样式表的 td.st 上——scheduled 的状态类是空串，
      // 没有固定类就没地方挂，「待分诊」「等审 PR」会折成两行。 / The state cell always carries the st
      // class (#1216): nowrap hangs off the stylesheet's td.st — scheduled's state class is the empty string,
      // and without a fixed class there is nowhere to hang it, so 待分诊 / 等审 PR wrap onto two lines.
      st.className = ("st " + s.state.cls).trim();
      st.appendChild(icon(s.state.icon));
      st.appendChild(document.createTextNode(" " + s.state.text));
    }
    tr.appendChild(st);
    var locs = [];
    if (s.run) locs.push(LOC.run);
    if (s.todo) locs.push(LOC.todo);
    if (s.queue) locs.push(LOC.queue);
    var loc = document.createElement("td");
    // 跳过行的没开工的原因拼在位置后（同一格，不新开列；服务端已清洗，textContent 渲染）。 / A skipped row's
    // why-it-didn't-start joins after the location (same cell, no new column; cleaned server-side, rendered via
    // textContent).
    var locText = locs.join(" · ");
    if (s.reason) locText += " · " + s.reason;
    loc.textContent = locText;
    tr.appendChild(loc);
    if (isIssueNum(s.num)) {
      var open = function () { location.hash = "#/issue/" + s.num; };
      tr.onclick = open;
      focusRow(tr, open, "issues:" + s.num);
    }
    body.appendChild(tr);
  });
  document.getElementById("issues").hidden = list.length === 0;
  document.getElementById("issues-empty").hidden = list.length !== 0;
}
// 单个议题页（#/issue/<n>）：队列状态和原因、对应待办、在跑交付三块，标题按 待办 → issueIndex（队列行 /
// 依赖图，#1158）取，都取不到只写议题号；时间线卡片另有数据来源（/api/timeline/<n>，取回过就显示）。议题号
// 不合规且没有时间线数据时显示空状态。议题号来自 URL（不可信），先正则校验才进文本。
// The single-issue page (#/issue/<n>): the queue state and reason, matching to-dos and running deliveries; the
// title comes as to-do → issueIndex (queue row / deps graph, #1158), falling back to the bare number when none
// has it. The timeline card has its own source (/api/timeline/<n>, shown once fetched). A malformed number with
// no timeline data shows the empty state. The number comes from the URL (untrusted) and is regex-checked before
// it joins any text.
function renderIssue(num) {
  // 换议题收起上一个议题的日志（#1031）：定时器与展开段都跟着议题走。 / Switching issues collapses the
  // previous issue's log (#1031): both the timer and the expanded segment ride the issue.
  if (logIssue !== null && logIssue !== num) closeLog();
  var snap = last;
  var detail = document.getElementById("issue-detail");
  var empty = document.getElementById("issue-empty");
  var title = document.getElementById("issue-title");
  var ok = isIssueNum(num);
  title.textContent = ok ? "#" + num : label("l-issue");
  var q = null;
  var todos = [];
  var runs = [];
  if (ok && snap) {
    var qp = snap.queue;
    var rows = qp && (qp.status === "fresh" || qp.status === "stale") ? qp.rows || [] : [];
    rows.forEach(function (r) {
      if (String(r.issue) === num) q = r;
    });
    ((snap.todo && snap.todo.items) || []).forEach(function (it) {
      if (String(it.issue) === num) todos.push(it);
    });
    (snap.running || []).forEach(function (r) {
      if (String(r.issue) === num) runs.push(r);
    });
    if (todos.length > 0 && todos[0].title) title.textContent = "#" + num + " " + todos[0].title;
    else {
      // 待办没给标题时按 issueIndex 的结果取（队列行 / 依赖图已带，#1158），取不到保持裸议题号。
      // / When the to-do gave no title, take issueIndex's result (the queue row / deps graph already carry
      // one, #1158); with none, the bare number stays.
      var t = issueTitle(snap, num);
      if (t !== null) title.textContent = "#" + num + " " + t;
    }
  }
  var found = ok && !!snap && (!!q || todos.length > 0 || runs.length > 0);
  // 时间线卡片（#1030）：快照里找得到的议题，取到过数据就显示（哪怕七条全空）；不在快照里的要真有段——
  // 有运行记录——才显示（#1030 验收：不在快照里只要有运行记录也显示时间线），否则空状态让位前先确认
  // 「没有可画时间线的运行记录」说得通。 / The timeline card (#1030): an issue present in the snapshot shows it
  // once the data has arrived (even all-empty lanes); one missing from the snapshot needs a real segment — run
  // records — for the timeline to show (acceptance on #1030: run records alone are enough), so the empty state's
  // "no run records to draw from" only stays up when it's true.
  var tlCard = document.getElementById("issue-tl-card");
  var tlData = tlCache[num];
  var hasTl = ok && tlData != null && (found || tlHasSeg(tlData));
  empty.hidden = found || hasTl;
  detail.hidden = !found;
  tlCard.hidden = !hasTl;
  // 暂停 / 恢复入口（#1057）：议题在快照里才显示，文字随 pausedHere 在暂停 / 恢复之间切；每次重绘都重挂
  // onclick（拿到的 num 是本次路由的议号，延迟读 pausedHere——暂停成功后 renderIssue 重放时文字立即翻转）。
  // / The pause / resume entry (#1057): shown only while the issue is in the snapshot, the text swapping between
  // pause / resume by pausedHere; every redraw re-hangs onclick (its num is this route's issue number, and
  // pausedHere is read late — after a successful pause the renderIssue replay flips the text at once).
  var paBtn = document.getElementById("issue-pause");
  paBtn.hidden = !found;
  if (found) {
    paBtn.textContent = pausedHere[num] ? PA.resume : PA.pause;
    paBtn.onclick = function () { openPause(num, !pausedHere[num]); };
  }
  if (!found) return;
  var qEl = document.getElementById("issue-queue");
  qEl.textContent = "";
  // 队列快照过期时议题页队列卡同样整块降灰（#1182）：数据来自旧快照，fresh 恢复正常色。
  // / The issue page's queue card dims the same way while the queue snapshot is stale (#1182): the data comes from
  // an old snapshot, and fresh restores the normal color.
  qEl.className = qp && qp.status === "stale" ? "lease q-dim" : "lease";
  if (q) {
    qEl.appendChild(document.createTextNode(lblOf(QUEUE_LABEL, q.state) + (q.reason ? " · " + q.reason : "")));
    (q.links || []).forEach(function (l, i) {
      if (i > 0 || q.reason) qEl.appendChild(document.createTextNode(" "));
      var url = safeUrl(l.href);
      var a = document.createElement(url ? "a" : "span");
      a.textContent = l.text;
      if (url) {
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
      qEl.appendChild(a);
    });
  } else {
    // 已开 PR 的等审议题（#1157）：交付已落地、PR 在等人审，本来就不在本轮队列里——队列卡写「已开 PR #号，
    // 等人审」，safeUrl 过的 PR 链接有就做 <a>、没有只写号码，不出「检查 only.txt」的提示（那是对没排上的
    // 议题说的，对等审的 PR 是误导）。待办还没拉到 pr 字段时（#1174，hasPrId 判）写整句兜底「已开 PR，
    // 等人审（暂时取不到 PR 号）」，同样不出 only.txt 提示。查找只认 kind（不再要求 pr.id），判断只看待办的
    // kind 与 pr 字段，不读标签。全部走 createElement + textContent，不拼 HTML。
    // / An awaiting-review issue whose PR is open (#1157): the delivery has landed and the PR waits for human
    // review, so being out of this round's queue is expected — the queue card says "PR #n is open, awaiting
    // review" with the safeUrl-screened PR link as an <a> when there is one, the bare number when not, and never
    // the "check only.txt" advice (that speaks to tickets that never got scheduled — misleading for a PR under
    // review). Before the to-do has pulled the pr field (#1174, judged by hasPrId) a whole-sentence fallback
    // reads "PR is open, awaiting review (PR number not available yet)", again without the only.txt advice. The
    // lookup reads only kind (no pr.id demanded), the judgment only the to-do's kind and pr fields, never labels.
    // Everything goes through createElement + textContent, never spliced HTML.
    var prOpenIt = null;
    for (var pi = 0; pi < todos.length; pi++) {
      var pit = todos[pi];
      if (pit && pit.kind === "prOpen") { prOpenIt = pit; break; }
    }
    if (prOpenIt && hasPrId(prOpenIt)) {
      var prUrlQ = safeUrl(prOpenIt.pr.url);
      qEl.appendChild(document.createTextNode(QUEUE_EMPTY.prOpenPre));
      var prNumQ = "#" + String(prOpenIt.pr.id);
      if (prUrlQ) {
        var prA = document.createElement("a");
        prA.href = prUrlQ;
        prA.target = "_blank";
        prA.rel = "noopener noreferrer";
        prA.textContent = prNumQ;
        qEl.appendChild(prA);
      } else {
        qEl.appendChild(document.createTextNode(prNumQ));
      }
      qEl.appendChild(document.createTextNode(QUEUE_EMPTY.prOpenPost));
    } else if (prOpenIt) {
      // PR 号暂时取不到（#1174）：只写一句话。等审的 PR 本来就不在本轮队列里，only.txt 那条建议在这里同样
      // 是误导。 / The PR number isn't available yet (#1174): one sentence only. A PR under review is out of
      // this round's queue by design, so the only.txt advice misleads here just the same.
      qEl.appendChild(document.createTextNode(QUEUE_EMPTY.prNoId));
    } else {
      // 空状态写 §6 的三件事：现状、为什么、可以做什么（不只写「无」）。为什么按快照的队列状态分两种：
      // fresh / stale 是「不在这个队列里」，none / corrupt / 没收到快照是「还没有队列快照」。全部走
      // createElement + textContent，不拼 HTML。 / The empty state names the three §6 things: the state now, why,
      // and what to do (never a bare "none"). The why splits on the snapshot's queue status: fresh / stale is "not
      // in this queue", none / corrupt / no snapshot yet is "no queue snapshot". Everything goes through
      // createElement + textContent, never spliced HTML.
      var st = snap.queue ? snap.queue.status : "none";
      var b = document.createElement("b");
      b.textContent = st === "fresh" || st === "stale" ? QUEUE_EMPTY.notIn : QUEUE_EMPTY.none;
      qEl.appendChild(b);
      qEl.appendChild(document.createElement("br"));
      qEl.appendChild(document.createTextNode(QUEUE_EMPTY.act));
    }
  }
  // 快照生成时刻（#1183）：队列卡末尾另起一行「快照 + fmtShort 短格式」，完整 ISO 放 title 悬停可见；做成卡内
  // 片段（<br> + span，textContent / setAttribute），q-dim 降灰时一起灰。qp 是队列快照本身，没有 at（none /
  // corrupt / 还没收到快照）时不写。
  // / The snapshot instant (#1183): the queue card ends with its own "Snapshot + fmtShort's short format" line,
  // full ISO on the title for hover; built as a fragment inside the card (<br> + span, textContent /
  // setAttribute) so it dims along with q-dim. qp is the queue snapshot itself; nothing is written without an at
  // (none / corrupt / no snapshot yet).
  // 快照不可信的说明行（#1184）：过期（「队列快照已过期（N 分钟前）」）或时钟不一致（「队列快照时刻在未来
  // （时钟不一致）」）时服务端把 note 算好带来，这里只画（ADR 0020），和总览同一份文案；textContent、
  // 不拼 HTML，琥珀沿用总览说明行（t-warn，自己的 color 规则不受卡片 q-dim 的继承影响），画在快照生成
  // 时刻那一行之前。
  // / The untrusted-snapshot note (#1184): when the snapshot is stale ("Queue snapshot is stale (N min ago)")
  // or the clocks disagree ("Queue snapshot is timestamped in the future (clock mismatch)"), the server
  // computes the note; this only draws it (ADR 0020), the same copy as the overview; textContent, never
  // spliced HTML, amber like the overview's note line (t-warn — its own color rule beats the card's q-dim
  // inheritance), placed before the snapshot-instant line.
  if (qp && qp.status === "stale" && qp.note) {
    qEl.appendChild(document.createElement("br"));
    var qNote = document.createElement("span");
    qNote.className = "t-warn";
    qNote.textContent = qp.note;
    qEl.appendChild(qNote);
  }
  if (qp && qp.at) {
    qEl.appendChild(document.createElement("br"));
    var qAt = document.createElement("span");
    qAt.textContent = label("q-at") + " " + fmtShort(qp.at, Date.now());
    qAt.setAttribute("title", qp.at);
    qEl.appendChild(qAt);
  }
  var tEl = document.getElementById("issue-todos");
  tEl.textContent = "";
  todos.forEach(function (it) {
    tEl.appendChild(todoItem(it));
  });
  document.getElementById("issue-todo-none").hidden = todos.length !== 0;
  var rEl = document.getElementById("issue-runs");
  rEl.textContent = "";
  // 表头 5 列照 runRow 的 5 格（含操作列）对齐；少一列整行错一格（#1208）。 / The header's five columns align
  // with runRow's five cells (actions included); one short and every row shifts a cell (#1208).
  head(rEl, ["h-riss", "h-rid", "h-rph", "h-rel", "h-rac"]);
  runs.forEach(function (r) {
    rEl.appendChild(runRow(r, snap));
    if (expanded[r.issue]) rEl.appendChild(tailRow(r));
  });
  document.getElementById("issue-run-none").hidden = runs.length !== 0;
}
// 时长写人话（§7），全控制台唯一的时长格式化函数（#1145，elapsed / ciWait / 时间线 / 横幅都走它）：不足
// 1 分钟只写秒，不足 1 小时写「分 秒」，1 小时以上写「小时 分」（不写秒、不进位到天，跨天照写
// 「25 小时 1 分」）；中文数字与单位之间空一格，英文紧挨（47m50s）。负数、NaN、无穷一律当 0。
// / Durations read like words (§7), the console's single duration formatter (#1145 — elapsed, ciWait, the
// timeline and the banners all go through it): under a minute seconds only, under an hour "min sec", from an
// hour "hours min" (no seconds, never promoted to days — across days it still reads 25h 1m). Chinese puts a
// space between the number and the unit, English runs them together (47m50s). Negative, NaN and Infinity all
// count as 0.
function dur(ms) {
  var s = isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  var sec = s % 60;
  if (LANG === "en") {
    if (h > 0) return h + UNITS.h + " " + m + UNITS.m;
    if (m > 0) return m + UNITS.m + " " + sec + UNITS.s;
    return sec + UNITS.s;
  }
  if (h > 0) return h + " " + UNITS.h + " " + m + " " + UNITS.m;
  if (m > 0) return m + " " + UNITS.m + " " + sec + " " + UNITS.s;
  return sec + " " + UNITS.s;
}
// 等待时长照 tlNum 的口径只认有限数（#1230）：缺字段 / null / 非数 / NaN / Infinity 都写长破折号，不再按 0
// 拼出「已等 0 秒」——不知道等了多久就如实写不出时长；总览收件箱的排序（renderInbox 的 items.sort）仍按
// 0，不打乱「同级等待从长到短」。d 是注入的时长格式化（页面的 dur）。
// / The waited duration honours finite numbers only, tlNum's rule (#1230): a missing field / null / non-number /
// NaN / Infinity all read the em dash instead of the old 0-based "waited 0s" — when the wait can't be told,
// no duration is honestly better than a fake one; the inbox's sorting (renderInbox's items.sort) still counts
// 0, leaving "longest waited first" intact. d is the injected duration formatter (the page's dur).
function waitedDur(v, d) {
  return typeof v === "number" && isFinite(v) ? d(v) : "—";
}
// 议题时间线（#1030）：进 #/issue/<n> 时向 /api/timeline/<n> 取一次（服务端请求时现算、整串脱敏），按议题号
// 缓存；取回后重放 renderIssue（快照里没这个议题也显示卡片）再画 SVG。取不到（接口失败）不动卡片。SVG 全程
// createElementNS + setAttribute / textContent，不拼 HTML；颜色只写 token，不写 hex；版式按 docs/design/console.md
// §5（#1046 修订，#1178 再修订）：七条泳道、整步长刻度、SVG 按容器实际宽出图（宽度拿不到退 760，
// ResizeObserver 补画）、实心块最小宽 48（点段画菱形不占块）、失败红斜纹加 ✕（「等人」段 awaiting 画灰底
// 加暂停标记、不画 ✕，#1187）、失败块与放不下的短段名挪块外、
// 重试最新在上旧的更矮更淡标短段名、右侧合计耗时和次数、时刻一律 24 小时手拼。
// The issue timeline (#1030): entering #/issue/<n> fetches /api/timeline/<n> once (computed fresh per request
// server-side, the whole string redacted), cached by issue number; on arrival it replays renderIssue (the card
// shows even when the snapshot lacks this issue) and then draws the SVG. Without one (the endpoint failing) the
// card stays as it was. The SVG goes through createElementNS + setAttribute / textContent throughout, never
// spliced HTML; colors are tokens only, never hex; the layout follows docs/design/console.md §5 (as revised by
// #1046, again by #1178): seven lanes, whole-step ticks, the SVG drawn at the container's real width (falling
// back to 760 when no width is available, a ResizeObserver catching up later), solid blocks at a 48px minimum
// (points draw as diamonds, never blocks), failures in the red hatch plus ✕ (an "awaiting a human" segment draws the grey ground plus a pause mark instead, #1187) with a failed block's (or a
// non-fitting) short segment name moved outside, retries stacked newest-first with older ones shorter and fainter labeled with
// the short segment name, the right column with total time and count, and times always hand-built 24-hour.
var SVGNS = "http://www.w3.org/2000/svg";
var tlCache = Object.create(null);
var TL = null;
function tlLabels() {
  if (TL === null) {
    TL = {
      aria: label("tl-aria"), none: label("tl-none"), resumed: label("tl-resumed"), times: label("tl-times"), timesOne: label("tl-times-one"),
      approx: label("tl-approx"), at: label("tl-at"),
      logCap: label("log-cap"), logPaused: label("log-paused"), logMore: label("log-more-n"), logMoreOne: label("log-more-n-one"), logPruned: label("log-pruned"),
      // lanes 的 7 条是时间线泳道（timeline.ts 固定 7 条）；其余键给阶段名映射用——land 是决定弹窗「卡在」
      // 的（#1224：事件 phase 有 land），verify / revise / fix / rebase / re-review 是 models.ts 的真实阶段，
      // 用量表与运行环境页的槽位卡 / 等 CI 卡画「阶段 X」时同走这张表（#1230），时间线都画不到它们；other
      // 是查不到时的兜底。
      // / The lanes' seven are the timeline's lanes (timeline.ts has a fixed seven); the rest serve stage-name
      // mapping — land the decide dialog's "stuck at" (#1224: an event's phase can be land), verify / revise /
      // fix / rebase / re-review the real phases in models.ts, the same table the usage table and the infra
      // page's slot / CI-wait cards read for their "phase X" lines (#1230) — none of them drawn by the
      // timeline; other is the lookup's fallback.
      lanes: { prep: label("tl-lane-prep"), implement: label("tl-lane-implement"), review: label("tl-lane-review"), gate: label("tl-lane-gate"), pr: label("tl-lane-pr"), accept: label("tl-lane-accept"), merge: label("tl-lane-merge"), verify: label("tl-lane-verify"), revise: label("tl-lane-revise"), fix: label("tl-lane-fix"), rebase: label("tl-lane-rebase"), "re-review": label("tl-lane-re-review"), land: label("tl-lane-land") },
      other: label("tl-lane-other"),
      kind: { implement: label("tl-kind-implement"), verify: label("tl-kind-verify"), revise: label("tl-kind-revise"), fix: label("tl-kind-fix") },
      status: { done: label("tl-seg-done"), running: label("tl-seg-running"), failed: label("tl-seg-failed"), interrupted: label("tl-seg-interrupted"), unknown: label("tl-seg-unknown"), awaiting: label("tl-seg-awaiting") },
    };
  }
  return TL;
}
// 响应是本机服务端给的，但数据源头是本地文件，仍按不可信校验：数值必须有限才算数。 / The response comes from
// the local server, but its source is local files, so it is validated as untrusted: only finite numbers count.
function tlNum(v) {
  return typeof v === "number" && isFinite(v) ? v : null;
}
// 泳道 / 阶段名只认白名单表（#1224）：认不出的键（含 Object.prototype 上的 constructor 这类，原来写 L.lanes[lane]
// 会把函数源码拼进页面）一律回 L.other 的「其他阶段」，原始键名不出现在输出里。
// Lane / stage names honour only the whitelist map (#1224): every unmapped key (including Object.prototype's own
// like constructor, which the old L.lanes[lane] lookup would splice a function's source into the page for) falls
// back to L.other's "another stage"; a raw key name never shows up in the output.
function tlLaneName(L, lane) {
  return Object.prototype.hasOwnProperty.call(L.lanes, lane) ? L.lanes[lane] : L.other;
}
// 段名（#1178）：短段名不带（恢复）——色块最小宽度 48px 放不下「实现 #1（恢复）」，块外标签与悬停点共用；
// 完整段名在短名后拼（恢复）后缀，给数据表、title / aria 与日志标题。实现 / 验收 / 修改三种 run 用各自的
// 序号文案（「验收 #2」），其余写「泳道名 #N」（N 是泳道内的段号 attempt，不再有「第 N 次」）。
// kind / seq 是响应里的不可信字段：tlSegs 已按白名单与正整数校验（不认就为 null），这里两种都合法才查表，
// 查不到值也不会走进模板串以外的 DOM 属性——fail-closed。 / Segment names (#1178): the short name drops the
// (resumed) suffix — the 48px minimum block width cannot fit "Implement #1 (resumed)" — shared by the
// outside-block label and the hover point; the full name appends the (resumed) suffix for the table, title /
// aria and the log title. Implement / verify / revise runs use their per-prefix numbered copy ("Verify #2"),
// everything else reads "lane name #N" (N = the segment's attempt within the lane; the old per-attempt copy is gone).
// kind / seq are untrusted response fields: tlSegs already validated them against a whitelist and positive
// integers (null when unrecognized), so both must be valid before the lookup — nothing but DOM text ever sees
// a raw value, fail-closed.
function segShortName(L, s) {
  if (s.kind !== null && s.seq !== null) return L.kind[s.kind].replace("{n}", String(s.seq));
  return tlLaneName(L, s.lane) + " #" + String(s.attempt);
}
function segName(L, s) {
  return segShortName(L, s) + (s.resumed === true ? L.resumed : "");
}
// 时刻一律手拼 24 小时（秒非零才带，alwaysSec 强制带秒——时间线数据表的「起止」列与悬停时刻用，#1178）：
// 两种控制台语言都用 24 小时制，所以不问浏览器 locale——语言跟着控制台走（#1046 验收标准 3）。
// / Times are always hand-built 24-hour (seconds only when nonzero, alwaysSec forces them — the timeline
// table's start–end column and the hover moment use it, #1178): both console languages are 24-hour, so the
// browser's locale is never consulted — the language follows the console's (#1046 acceptance 3).
function fmtT(t, alwaysSec) {
  var d = new Date(t);
  if (isNaN(d.getTime())) return "—";
  return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + (alwaysSec === true || d.getSeconds() > 0 ? ":" + pad2(d.getSeconds()) : "");
}
// 限额恢复时刻的短格式（#1130）：和 now 同一个本地日期只出 HH:MM（fmtT），跨天补「MM/DD 」前缀——状态条
// 「最早恢复 20:03」、跨天「最早恢复 12/27 20:03」，不再露 ISO 原文；完整的 ISO 放 title 悬停可见。不调
// toLocale*——理由同 fmtT：时刻格式不问浏览器 locale。now 取不到日期按跨天处理。
// / The limit reset's short format (#1130): the same local day as now reads HH:MM only (fmtT), another day adds
// the "MM/DD " prefix — the strip reads "reset 20:03", across days "reset 12/27 20:03", never the raw ISO; the
// full ISO rides the hover title. No toLocale* — same reason as fmtT: the time format never asks the browser's
// locale. An unreadable now counts as another day.
function fmtShort(t, now, alwaysSec) {
  var d = new Date(t);
  if (isNaN(d.getTime())) return "—";
  var n = new Date(now);
  var same = !isNaN(n.getTime()) && d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  if (same) return fmtT(t, alwaysSec);
  return pad2(d.getMonth() + 1) + "/" + pad2(d.getDate()) + " " + fmtT(t, alwaysSec);
}
function fetchTimeline(num) {
  fetch("/api/timeline/" + num).then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (tl) {
    if (routedIssue !== num || tl === null || typeof tl !== "object" || !Array.isArray(tl.lanes)) return;
    tlCache[num] = tl;
    renderIssue(num);
    drawTimeline(num, tl);
  }).catch(function () {});
}
// 快照里找不到的议题要真有段（有运行记录）时间线卡片才出现，全空七泳道顶不上去。 / An issue missing from the
// snapshot needs a real segment (run records exist) before its timeline card appears — seven all-empty lanes
// don't lift it.
function tlHasSeg(tl) {
  if (tl === null || typeof tl !== "object" || !Array.isArray(tl.lanes)) return false;
  for (var i = 0; i < tl.lanes.length; i++) {
    var ln = tl.lanes[i];
    if (ln !== null && typeof ln === "object" && Array.isArray(ln.segments) && ln.segments.length > 0) return true;
  }
  return false;
}
// 把响应收窄成段列表（坏形状的段跳过；点段 start 为 null 时画在 end 处）。point 标记无时长段：start
// 缺或与 end 相等——页面把它画成菱形、数据表收成一个时刻（#1046 验收标准 2/3）。 / Narrows the response into
// the segment list (malformed segments skipped; a point with a null start draws at its end). point flags
// duration-less segments: a missing start, or one equal to the end — the page draws those as diamonds and the
// data table folds them into a single moment (#1046 acceptance 2/3).
function tlSegs(tl) {
  var segs = [];
  tl.lanes.forEach(function (ln) {
    if (ln === null || typeof ln !== "object" || !Array.isArray(ln.segments)) return;
    var lane = typeof ln.lane === "string" ? ln.lane : "";
    ln.segments.forEach(function (s) {
      if (s === null || typeof s !== "object") return;
      var start = tlNum(s.start), end = tlNum(s.end);
      if (start === null && end === null) return;
      var an = tlNum(s.attempt);
      // kind 只认四个字面值（白名单，其余折叠成 null）、seq 只收正整数（#1150、#1211，不可信校验同其余字段）。
      // / kind only takes the four literals (whitelist, everything else folds to null) and seq only positive
      // integers (#1150, #1211, untrusted validation like every other field).
      var kind = s.kind === "implement" || s.kind === "verify" || s.kind === "revise" || s.kind === "fix" ? s.kind : null;
      var sq = tlNum(s.seq);
      segs.push({ lane: lane, start: start, end: end !== null ? end : start,
        status: s.status === "failed" || s.status === "running" || s.status === "unknown" || s.status === "awaiting" ? s.status : "done",
        approx: s.approx === true, point: start === null || start === end, attempt: an === null ? 1 : an,
        kind: kind, seq: sq !== null && sq > 0 && sq % 1 === 0 ? sq : null,
        interrupted: s.interrupted === true,
        resumed: s.resumed === true,
        log: typeof s.log === "string" && s.log !== "" ? s.log : null,
        total: tlNum(ln.totalMs), count: tlNum(ln.count) });
    });
  });
  return segs;
}
// 时间轴刻度整步长档位（#1046 验收标准 3）：1/5/10/15 分、0.5/1/2/3/6/12/24 小时。 / Timeline tick whole-step
// tiers (#1046 acceptance 3): 1/5/10/15 min, 0.5/1/2/3/6/12/24 h.
var TICK_STEPS = [60000, 300000, 600000, 900000, 1800000, 3600000, 7200000, 10800000, 21600000, 43200000, 86400000];
// 刻度标签整值拼法：0 写「0 分」，跨天带余下的小时（36 小时 →「1 天 12 小时」，不与 24 小时的「1 天」
// 重复），小时带余分，其余只写分。 / Whole-value tick label: 0 reads "0 m", past a day keeps the remaining
// hours (36 h → "1 d 12 h", never a duplicate of 24 h's "1 d"), an hour keeps its minutes, the rest are
// minutes only.
function tlTickLabel(ms) {
  var m = Math.round(ms / 60000);
  if (m <= 0) return "0 " + UNITS.m;
  var d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  if (d > 0) {
    if (h > 0) return d + " " + UNITS.d + " " + h + " " + UNITS.h;
    return d + " " + UNITS.d;
  }
  if (h > 0) return mm > 0 ? h + " " + UNITS.h + " " + mm + " " + UNITS.m : h + " " + UNITS.h;
  return mm + " " + UNITS.m;
}
// 刻度选取（#1297）：先按时长取档（能 ≤5 格铺满轴长的最小一档；轴长超过 24 小时 ×6 再翻倍到 ≤6 格——
// 2 天、4 天仍是整值），再按可用宽度放大：相邻标签按 tlTextW 实宽 + text-anchor 换算的占宽区间相撞
// （留 6px 间隙）且候选多于 3 个时，沿 TICK_STEPS 升一档、顶档后翻倍（标签永远是整值，绝不出
// 「2 小时 16 分」）；候选只剩 ≤3 个就不再放大——放大只能退化到 2 个整档，不如按实宽从右往左丢掉与已留
// 区间相撞的刻度，0 刻度强制保留（区间先占位）。锚点照旧：轴起点或贴左 40px 用 start、贴右 48px 用 end、
// 其余 middle，刻度位置本身不动。返回 [{ms, x, anchor, text}]，drawTimeline 只照着画。
// / Tick selection (#1297): take the duration tier first (the smallest tiling the axis in at most five;
// past 6x24h double until at most six tiles — 2 days, 4 days, still whole values), then widen by available
// width: while adjacent labels' occupied intervals (from tlTextW widths + text-anchor) collide (6px gap kept)
// and more than 3 candidates remain, step up TICK_STEPS a tier and double past the top (a label is always a
// whole value, never "2 h 16 m"); at 3 or fewer candidates widening could only degenerate to 2 whole tiers,
// so drop instead — right-to-left, every tick whose interval hits a kept one goes, the 0 tick stays for good
// (its interval reserved first). Anchors as before: start at the axis start or within 40px of the left edge,
// end within 48px of the right, middle otherwise, tick positions themselves never moving. Returns
// [{ms, x, anchor, text}] for drawTimeline to draw.
function tlTicks(minMs, maxMs, spanW, trackX) {
  if (!(maxMs > minMs) || !(spanW > 0)) return [];
  var spanMs = maxMs - minMs;
  var step = TICK_STEPS[TICK_STEPS.length - 1];
  var ti;
  for (ti = 0; ti < TICK_STEPS.length; ti++) {
    if (spanMs / TICK_STEPS[ti] <= 5) { step = TICK_STEPS[ti]; break; }
  }
  while (spanMs / step > 6) step *= 2;
  var gap = 6;
  // 一档步长的候选刻度：ms 是距轴起点的偏移，left / right 是标签按锚点换算的占宽区间。
  // / One step's candidate ticks: ms is the offset from the axis start, left / right the label's occupied
  // interval converted by anchor.
  var candidates = function (st) {
    var list = [];
    for (var tv = minMs; tv <= maxMs; tv += st) {
      var off = tv - minMs;
      var x = trackX + (off / spanMs) * spanW;
      var anchor = "middle";
      if (tv === minMs || x < trackX + 40) anchor = "start";
      else if (x > trackX + spanW - 48) anchor = "end";
      var text = tlTickLabel(off);
      var w = tlTextW(text);
      var left = x, right = x;
      if (anchor === "start") { left = x; right = x + w; }
      else if (anchor === "end") { left = x - w; right = x; }
      else { left = x - w / 2; right = x + w / 2; }
      list.push({ ms: off, x: x, anchor: anchor, text: text, left: left, right: right });
    }
    return list;
  };
  // 相邻候选的区间相撞（留 6px 间隙）。 / Adjacent candidates' intervals collide (6px gap kept).
  var collide = function (list) {
    for (var i = 1; i < list.length; i++) {
      if (list[i].left < list[i - 1].right + gap) return true;
    }
    return false;
  };
  var list = candidates(step);
  while (collide(list) && list.length > 3) {
    var ix = TICK_STEPS.indexOf(step);
    step = ix >= 0 && ix + 1 < TICK_STEPS.length ? TICK_STEPS[ix + 1] : step * 2;
    list = candidates(step);
  }
  // 从右往左丢掉与已留区间相撞的刻度，收尾按 ms 升序排回。 / Drop ticks whose interval hits a kept one,
  // right to left, then sort back by ms.
  var kept = [list[0]];
  var i2;
  for (i2 = list.length - 1; i2 >= 1; i2--) {
    var hit = false;
    for (var k = 0; k < kept.length; k++) {
      if (list[i2].left < kept[k].right + gap && kept[k].left < list[i2].right + gap) { hit = true; break; }
    }
    if (!hit) kept.push(list[i2]);
  }
  kept.sort(function (a, b) { return a.ms - b.ms; });
  return kept;
}
function drawTimeline(num, tl) {
  var host = document.getElementById("tl-svg");
  var tbody = document.getElementById("tl-tbody");
  if (host === null || tbody === null) return;
  host.textContent = "";
  tbody.textContent = "";
  var L = tlLabels();
  var lanes = [];
  tl.lanes.forEach(function (ln) {
    if (ln !== null && typeof ln === "object" && Array.isArray(ln.segments) && typeof ln.lane === "string") lanes.push(ln);
  });
  var segs = tlSegs(tl);
  head(tbody, ["h-tl-lane", "h-tl-att", "h-tl-span", "h-tl-dur"]);
  segs.forEach(function (s) {
    var tr = document.createElement("tr");
    // 点段（无时长）起止合成一个时刻、耗时写单个「—」（#1046 验收标准 3）；有起止的照旧写区间。
    // / A point (no duration) folds its start and end into one moment with a single "—" for the duration
    // (#1046 acceptance 3); a span keeps the range as before.
    // 第 2 列（#1178）：一律写完整段名 segName（实现 / 验收 / 修改「验收 #2」、其余「泳道名 #N」、恢复段拼
    // （恢复）），不再有「第 N 次」；起止时刻强制带秒（#1178——15:38 这种整分时刻看不出会话边界）。
    // / Column 2 (#1178): always the full segment name via segName ("Verify #2" for implement / verify /
    // revise, "lane name #N" for the rest, the (resumed) suffix appended when resumed) — no more "attempt N";
    // the start–end times always carry seconds (#1178 — a whole-minute moment like 15:38 hides the session
    // boundary).
    var att2 = segName(L, s);
    var tds = [tlLaneName(L, s.lane), att2,
      s.point ? fmtShort(s.end, Date.now(), true) : (s.start !== null ? fmtShort(s.start, Date.now(), true) : "—") + " – " + fmtShort(s.end, Date.now(), true),
      s.point || s.start === null ? "—" : dur(s.end - s.start)];
    tds.forEach(function (v) {
      var td = document.createElement("td");
      td.textContent = v;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  // 版式随容器实际宽（#1046 验收标准 2）：名称列从 8 起、轨道从 96 起、右列右对齐到 W-8，轨道右侧留 112
  // 给合计 / 次数；容器藏着时 clientWidth 是 0，退 760（与旧固定宽一致），显示后 ResizeObserver 按真宽补画。
  // / Layout follows the container's real width (#1046 acceptance 2): names from 8, the track from 96, the
  // right column right-aligned at W-8 with 112 kept to the track's right for totals / count; a hidden container
  // has clientWidth 0 and falls back to 760 (the old fixed width), with the ResizeObserver catching up at the
  // true width once it shows.
  var W = host.clientWidth;
  if (!(W > 0)) W = 760;
  var NAME_X = 8, TRACK_X = 96, RIGHT_X = W - 8, TRACK_W = Math.max(120, W - TRACK_X - 112), ROW_H = 22, OLD_H = 15, GAP = 4;
  var trackEnd = TRACK_X + TRACK_W;
  // 时间轴（刻度与段的起止）映射到 [TRACK_X, trackEnd - 48]：轨道右端留出一个最小块宽，贴着右边界的最新段
  // 也保有 48px、不再收窄（#1046 评审）。 / The time axis (ticks and segment starts) maps onto
  // [TRACK_X, trackEnd - 48]: the track's right end keeps one min block width, so even the newest segment
  // hugging the boundary keeps its 48px instead of being narrowed (#1046 review).
  var SPAN_W = TRACK_W - 48;
  var svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", L.aria);
  svg.setAttribute("class", "tl");
  // 失败斜纹 pattern：fill 走 url(#tl-hatch)，颜色是 token（--surface 底 + --action 纹）。 / The failure hatch
  // pattern: fill goes through url(#tl-hatch), colors are tokens (--surface ground + --action stripes).
  var defs = document.createElementNS(SVGNS, "defs");
  var pat = document.createElementNS(SVGNS, "pattern");
  pat.setAttribute("id", "tl-hatch");
  pat.setAttribute("width", "6");
  pat.setAttribute("height", "6");
  pat.setAttribute("patternUnits", "userSpaceOnUse");
  pat.setAttribute("patternTransform", "rotate(135)");
  var ground = document.createElementNS(SVGNS, "rect");
  ground.setAttribute("width", "6");
  ground.setAttribute("height", "6");
  ground.setAttribute("fill", "var(--surface)");
  var stripe = document.createElementNS(SVGNS, "line");
  stripe.setAttribute("y2", "6");
  stripe.setAttribute("stroke", "var(--action)");
  stripe.setAttribute("stroke-width", "2.5");
  pat.appendChild(ground);
  pat.appendChild(stripe);
  defs.appendChild(pat);
  svg.appendChild(defs);
  var min = Infinity, max = -Infinity;
  segs.forEach(function (s) {
    min = Math.min(min, s.start !== null ? s.start : s.end);
    max = Math.max(max, s.end);
  });
  if (!isFinite(min) || !isFinite(max)) { min = 0; max = 60000; }
  if (max <= min) max = min + 60000;
  var y = segs.length > 0 ? 26 : 8;
  // 时刻轴刻度（#1046 验收标准 3，#1297 起按可用宽度取间隔）：档位、整值标签与相撞丢弃都在顶层纯函数
  // tlTicks（TICK_STEPS / tlTickLabel 同在顶层），这里只照返回的 {x, anchor, text} 画。
  // / Time-axis ticks (#1046 acceptance 3, width-paced since #1297): the tiers, whole-value labels and the
  // collision drop all live in the top-level pure tlTicks (TICK_STEPS / tlTickLabel are top-level too);
  // drawing here only follows the returned {x, anchor, text}.
  if (segs.length > 0) {
    tlTicks(min, max, SPAN_W, TRACK_X).forEach(function (t) {
      var tick = document.createElementNS(SVGNS, "text");
      tick.setAttribute("x", String(t.x));
      tick.setAttribute("y", "16");
      tick.setAttribute("text-anchor", t.anchor);
      tick.setAttribute("class", "tl-tick");
      tick.textContent = t.text;
      svg.appendChild(tick);
    });
  }
  lanes.forEach(function (ln, li) {
    var y0 = y;
    var rows = segs.filter(function (s) { return s.lane === ln.lane; });
    var g = document.createElementNS(SVGNS, "g");
    g.setAttribute("class", "lane");
    var nm = document.createElementNS(SVGNS, "text");
    nm.setAttribute("x", String(NAME_X));
    nm.setAttribute("y", String(y0 + 13));
    nm.setAttribute("class", "tl-lane-name");
    nm.textContent = tlLaneName(L, ln.lane);
    g.appendChild(nm);
    if (rows.length === 0) {
      var none = document.createElementNS(SVGNS, "text");
      none.setAttribute("x", String(TRACK_X + 4));
      none.setAttribute("y", String(y0 + 14));
      none.setAttribute("class", "tl-muted");
      none.textContent = L.none;
      g.appendChild(none);
      y += 22;
    } else {
      var count = rows.length;
      // 服务端每条泳道的段就是最新在前；j > 0 的画矮一档、淡一档（§5 重试叠放）。 / The server's per-lane
      // segments are already newest-first; j > 0 draws one step shorter and fainter (§5's retry stack).
      rows.forEach(function (s, j) {
        var h = j === 0 ? ROW_H : OLD_H;
        drawSeg(g, s, y, h, count, j > 0, L, min, max, TRACK_X, SPAN_W, trackEnd, num);
        y += h + GAP;
      });
      y -= GAP;
    }
    // 右列：合计耗时（点段不计宽所以可能为 0，全点写 —）与次数。两行基线差 15（12px 字的 1.25 倍行距）：差 12
    // 时两行贴住（#1149 浏览器验收）；合计与泳道名同基线，次数行仍在单段泳道 30 高之内。 / The right column: total
    // time (points add no width so it can be 0, all-points writes —) and the count. The baselines sit 15 apart
    // (1.25 line height on 12px text): at 12 the two lines touched (#1149 browser check); the total shares the
    // lane name's baseline and the count still fits inside a single-row lane's 30.
    var tot = document.createElementNS(SVGNS, "text");
    tot.setAttribute("x", String(RIGHT_X));
    tot.setAttribute("y", String(y0 + 13));
    tot.setAttribute("text-anchor", "end");
    tot.setAttribute("class", "tl-total");
    // 合计直接读服务端透传的并集总时长（tlSegs 从 ln.totalMs 取、每段都带同一份，取本泳道第一段即可），
    // 页面只画不判（ADR 0020）：封顶与并集都在服务端算（#1211），页面不再自己按段相加。
    // / The total reads the server-passed union sum (tlSegs takes it from ln.totalMs, every segment carries the
    // same value, the lane's first will do), the page only draws and never judges (ADR 0020): capping and the
    // union are computed server-side (#1211), the page no longer sums the segments itself.
    var total = rows.length > 0 ? rows[0].total : null;
    tot.textContent = total === null || total <= 0 ? "—" : dur(total);
    var cnt = document.createElementNS(SVGNS, "text");
    cnt.setAttribute("x", String(RIGHT_X));
    cnt.setAttribute("y", String(y0 + 28));
    cnt.setAttribute("text-anchor", "end");
    cnt.setAttribute("class", "tl-total");
    g.appendChild(tot);
    // 没段的泳道右列只写一个「—」，次数行不画（#1046 验收标准 3）。 / A lane without segments writes a single
    // "—" in the right column and skips the count line (#1046 acceptance 3).
    if (rows.length > 0) {
      cnt.textContent = pickCount(L.timesOne, L.times, count).replace("{n}", String(count));
      g.appendChild(cnt);
    }
    y += 8;
    if (li < lanes.length - 1) {
      y += 3;
      var sep = document.createElementNS(SVGNS, "line");
      sep.setAttribute("x1", String(NAME_X));
      sep.setAttribute("x2", String(RIGHT_X));
      sep.setAttribute("y1", String(y));
      sep.setAttribute("y2", String(y));
      sep.setAttribute("class", "tl-sep");
      g.appendChild(sep);
      y += 4;
    }
    svg.appendChild(g);
  });
  // 出图按实际宽（#1046 验收标准 2）：width 属性兜底，viewBox 宽 = W，坐标 1:1 不缩放。
  // / Drawing at the real width (#1046 acceptance 2): the width attribute is the fallback, the viewBox width
  // is W, coordinates render 1:1 with no scaling.
  svg.setAttribute("width", String(W));
  svg.setAttribute("viewBox", "0 0 " + String(W) + " " + String(y + 2));
  host.appendChild(svg);
  tlLastW = W;
}
// 卡片显示 / 窗口变宽窄时按新宽重画（#1046 验收标准 2）：宽度没变（高度变化不算）或拿不到（卡片还藏着，
// clientWidth 0）都不动；没这个 API 的环境退回不重画——首帧已按当时宽画过。tlLastW 由 drawTimeline 维护，
// 观察器自己的重画不再触发重画。
// Redraws at the new width when the card shows or the window resizes (#1046 acceptance 2): an unchanged width
// (height-only changes don't count) or an unavailable one (the card still hidden, clientWidth 0) does nothing;
// without the API the fallback is no redraw — the first frame already drew at the width it had. tlLastW is
// maintained by drawTimeline so the observer's own redraws don't retrigger.
var tlRO = null;
var tlLastW = -1;
function tlRedrawOnResize() {
  var host = document.getElementById("tl-svg");
  if (host === null) return;
  var w = host.clientWidth;
  if (w === tlLastW || !(w > 0)) return;
  if (routedIssue === null || tlCache[routedIssue] == null) return;
  tlLastW = w;
  drawTimeline(routedIssue, tlCache[routedIssue]);
}
if (typeof ResizeObserver !== "undefined" && tlRO === null) {
  tlRO = new ResizeObserver(tlRedrawOnResize);
  var tlHost = document.getElementById("tl-svg");
  if (tlHost !== null) tlRO.observe(tlHost);
}
// 画一段：实心块（最小宽 48——时间轴在轨道右端留出一个块宽（SPAN_W），贴右边界也保有 48、不收窄，更不挪
// 标记本身：轴上的位置是数据）或点段菱形（10px 方块转 45°，不占 48 实心块，#1046 验收标准 2）+ 左 3px 状态条
// （点段没有）+ 失败 ✕ + 「等人」暂停标记（awaiting，#1187，两根细 rect、不画 ✕）+ 块外短段名（失败或
// awaiting 的块挪块外右侧，贴右边界翻到左侧，不压斜纹和 ✕ / 暂停标记；#1178 起块外标签
// 写短段名 segShortName——「实现 #1」「审查 #2」，不再写裸「#N」）+ 进行中右端虚线；title 与 aria-label 写
// 「段名 · 状态 · 耗时/时刻（近似）」（#1178 起段名走 segName：实现 / 验收 / 修改写「验收 #2」，其余
// 「泳道名 #N」，恢复段拼（恢复））。
// / Draws one segment: a solid block (48 minimum — the time axis keeps one block width at the track's right
// end (SPAN_W), so even a segment hugging the boundary holds its 48px, never narrowed, and the marker itself
// never moves: its axis position is the data) or a point diamond (a 10px square rotated 45°, never a 48px
// solid block, #1046 acceptance 2) + the left 3px status bar (no bar on points) + the failure ✕ + the
// "awaiting a human" pause mark (awaiting, #1187, two thin rects, no ✕) + the
// outside-block short segment name (a failed or awaiting block's moves outside on the right, flipping left near the
// boundary, never over the hatch, the ✕ or the pause mark; from #1178 the label reads the short name via segShortName —
// "Implement #1" / "Review #2", never a bare "#N") + the running segment's dashed right edge; title and
// aria-label carry "segment name · status · duration/moment (approx)" (from #1178 the name goes through
// segName: implement / verify / revise read "Verify #2", the rest "lane name #N", a resumed segment appends
// " (resumed)").
// 段状态 → 色块类名 / 状态条颜色（查表，不写嵌套三元）。 / Segment status → block class / status-bar colour (lookup
// tables, no nested ternaries).
var SEG_CLS = { failed: "fail", running: "running", done: "done", unknown: "unknown", awaiting: "awaiting" };
// 块标签宽度估算（#1178 浏览器验收：短段名「Implement #1」比 48px 最小块宽，原先照旧写在块内会超出色块
// 右边）：.tl-att-num 字号 12px，CJK 全角按 12px、其余按 7px 估——不调 getComputedTextLength（重画前
// 未挂上文档时量不到），宁可估宽一点、多挪块外。 / Label width estimate (#1178 browser check: the short
// name "Implement #1" is wider than the 48px minimum block and used to spill past the block's right edge):
// .tl-att-num is 12px, so CJK full-width counts 12px and everything else 7px — no getComputedTextLength (it
// can't measure before the node is attached), erring wide so the label moves outside more often.
function tlTextW(text) {
  var w = 0;
  for (var i = 0; i < text.length; i++) w += text.charCodeAt(i) >= 0x2e80 ? 12 : 7;
  return w;
}
// 块标签位置：点段贴菱形（失败点排在 ✕ 后）；实心块放得下（左 8 + 标签宽 + 右 4 不超块宽）且不是失败块
// 才写在块内，否则挪块外右侧（不压斜纹和 ✕，也不超出色块）；块外标签越过轨道右端就翻到左侧（点段留
// 10px 躲开菱形，实心块留 4px）。越界判定按估出的标签宽，不再写死 24（那是裸「#N」的宽度）。
// / Label placement: a point sits by its diamond (after the ✕ when failed); a solid block keeps the label
// inside only when it fits (8 left + label width + 4 right within the block) and the block isn't failed,
// otherwise it moves outside on the right (never over the hatch or the ✕, never spilling past the block);
// an outside label crossing the track end flips to the left (10px for a point to clear the diamond, 4px
// for a block). The overflow check uses the estimated width instead of the hardcoded 24 (a bare "#N").
function tlLabelPos(w, fx, fw, point, failed, trackEnd) {
  if (point) {
    var px = failed ? fx + 26 : fx + 10;
    return px + w > trackEnd ? { x: fx - 10, anchor: "end" } : { x: px, anchor: "start" };
  }
  if (!failed && 8 + w + 4 <= fw) return { x: fx + 8, anchor: "start" };
  var bx = fx + fw + 4;
  return bx + w > trackEnd ? { x: fx - 4, anchor: "end" } : { x: bx, anchor: "start" };
}
var SEG_FILL = { failed: "var(--action)", running: "var(--running)", done: "var(--ok)", unknown: "var(--idle)", awaiting: "var(--idle)" };
function drawSeg(parent, s, y, h, count, old, L, min, max, TRACK_X, SPAN_W, trackEnd, num) {
  var t0 = s.start !== null ? s.start : s.end;
  var fx = TRACK_X + ((t0 - min) / (max - min)) * SPAN_W;
  if (fx < TRACK_X) fx = TRACK_X;
  var point = s.point === true;
  var cy = y + h / 2;
  var cls = "seg " + (SEG_CLS[s.status] || "done");
  var fw = 0;
  if (point) {
    // 点段（无时长：开 PR、独立失败点）画 10px 菱形（方块绕中心转 45°）。 / A point (no duration: open-PR,
    // a standalone failure) draws a 10px diamond (a square rotated 45° about its center).
    cls += " seg-point";
  } else {
    fw = Math.max(48, ((s.end - t0) / (max - min)) * SPAN_W);
  }
  if (old) cls += " retry-old";
  // 有日志的段可点开（§8）：Tab 聚焦、Enter 展开；没有 log 的段不可点也不进 Tab 序。 / A segment with a log
  // opens on click (§8): Tab focuses it, Enter expands; a segment without a log is inert and never enters the
  // tab order.
  var clickable = s.log !== null;
  if (clickable) cls += " clickable";
  var r = document.createElementNS(SVGNS, "rect");
  if (point) {
    r.setAttribute("x", String(fx - 5));
    r.setAttribute("y", String(cy - 5));
    r.setAttribute("width", "10");
    r.setAttribute("height", "10");
    r.setAttribute("rx", "2");
    r.setAttribute("transform", "rotate(45 " + String(fx) + " " + String(cy) + ")");
  } else {
    r.setAttribute("x", String(fx));
    r.setAttribute("y", String(y));
    r.setAttribute("width", String(fw));
    r.setAttribute("height", String(h));
    r.setAttribute("rx", "4");
  }
  r.setAttribute("class", cls);
  // 点段没有可靠时长，写时刻；有起止写精确耗时。被 SIGTERM 打断的尝试（#1149）状态文案换成中断状态，
  // 样式沿用 failed（斜纹 + ✕，SEG_FILL / SEG_CLS 不改）；「已结束（结果未知）」的尝试走常规的状态查表
  // （#1149 评审：unknown 有自己的文案与样式类，与完成区分开）；「等人」（awaiting，#1187）同走查表，
  // 状态文案是「等人」、样式是灰底加暂停标记（见下面的 awaiting 分支）。
  // / A point has no trustworthy duration and shows its moment; a span shows the exact duration. A
  // SIGTERM-interrupted attempt (#1149) swaps the status copy for the interrupted label while keeping failed's
  // styling (hatch + ✕, SEG_FILL / SEG_CLS unchanged); an "ended, result unknown" attempt goes through the
  // regular status lookup (#1149 review: unknown carries its own copy and style class, kept apart from done);
  // "awaiting a human" (awaiting, #1187) goes through the same lookup — its copy is "Awaiting a human", its
  // styling the grey ground plus the pause mark (the awaiting branch below).
  // 悬停时刻强制带秒（#1178，与数据表同口径）。 / The hover moment always carries seconds (#1178, same rule
  // as the table).
  var line = segName(L, s) + " · " + (s.interrupted === true ? L.status.interrupted : lblOf(L.status, s.status)) + " · " + (s.start !== null ? dur(s.end - s.start) : fmtShort(s.end, Date.now(), true)) + (s.approx ? L.approx : "");
  var title = document.createElementNS(SVGNS, "title");
  title.textContent = line;
  r.appendChild(title);
  r.setAttribute("aria-label", line);
  if (clickable) {
    r.setAttribute("tabindex", "0");
    // 展开着的段标 aria-expanded="true"（配常驻 2px 描边样式，焦点移走也认得出）；重画后按 lane+attempt
    // 补标，其余可点段显式写 false。 / The expanded segment gets aria-expanded="true" (with a persistent
    // 2px-stroke style, recognizable once focus moves away); re-marked after a redraw by lane+attempt, every
    // other clickable segment states false explicitly.
    if (logIssue === num && logKey !== null && logKey.lane === s.lane && logKey.attempt === s.attempt) {
      r.setAttribute("aria-expanded", "true");
      logSegEl = r;
    } else {
      r.setAttribute("aria-expanded", "false");
    }
    r.addEventListener("click", function () { openLog(num, s, r); });
    r.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        openLog(num, s, r);
      }
    });
  }
  parent.appendChild(r);
  if (!point) {
    var bar = document.createElementNS(SVGNS, "rect");
    bar.setAttribute("x", String(fx));
    bar.setAttribute("y", String(y + 1));
    bar.setAttribute("width", "3");
    bar.setAttribute("height", String(h - 2));
    bar.setAttribute("fill", SEG_FILL[s.status] || "var(--ok)");
    parent.appendChild(bar);
  }
  if (s.status === "failed") {
    var mark = document.createElementNS(SVGNS, "text");
    // 点段的 ✕ 贴在菱形右侧、垂直居中；实心块的 ✕ 留在块内左上。 / A point's ✕ sits just right of the
    // diamond, vertically centered; a block's ✕ keeps its spot at the block's top left.
    mark.setAttribute("x", String(point ? fx + 10 : fx + 8));
    mark.setAttribute("y", String(point ? cy + 4 : y + h - 6));
    mark.setAttribute("class", "tl-x");
    mark.textContent = "✕";
    parent.appendChild(mark);
  } else if (s.status === "awaiting") {
    // 「等人」（#1187）：等人类事件（prAwaitingMerge，或 land / policy 类 leftForHuman）是中性的等人、不算失败，
    // 画灰色暂停标记（两根细 rect，不用暂停 emoji 字符——有些系统把它渲染成彩色 emoji），位置与失败 ✕ 相同：
    // 点段贴菱形右侧、实心块在块内左上。 / "Awaiting a human" (#1187): an awaiting-a-human event
    // (prAwaitingMerge, or a land / policy leftForHuman) is a neutral wait, not a failure — a grey pause mark
    // (two thin rects, never a pause emoji character, which some systems render as a colour emoji), at the ✕'s
    // spot: right of the diamond for a point, the block's top left for a span.
    var px0 = point ? fx + 10 : fx + 8;
    var py0 = point ? cy - 5 : y + h - 15;
    for (var pi = 0; pi < 2; pi++) {
      var pb = document.createElementNS(SVGNS, "rect");
      pb.setAttribute("x", String(px0 + pi * 4.5));
      pb.setAttribute("y", String(py0));
      pb.setAttribute("width", "2.5");
      pb.setAttribute("height", "10");
      pb.setAttribute("class", "tl-pause");
      parent.appendChild(pb);
    }
  }
  // 重试叠放才标段名（#1178 起块外标签写短段名 segShortName，不再写裸「#N」；最新一条在上、旧的更矮更淡，
  // 同一 run 拆出的各段短名相同——靠叠放次序、状态样式与 title / aria 区分）。位置见 tlLabelPos：块内放不下
  // 的标签同样挪块外（#1178 浏览器验收）。失败块的标签挪到块外右侧
  // （贴右边界翻到块左侧），不压斜纹和 ✕；点段的标签贴着菱形（失败点排在 ✕ 后），靠右边界时只挪标签到
  // 左侧（菱形半对角线约 7px，左翻留 10px 才压不到）——菱形本身不动。
  // / The labels appear only on a retry stack (from #1178 the outside label reads the short segment name via
  // segShortName, never a bare "#N"; the newest on top, the older ones shorter and fainter, segments split from
  // one run share the short name — told apart by stack order, status styling and title / aria). Placement lives
  // in tlLabelPos: a label that doesn't fit inside its block moves outside too (#1178 browser check). A failed
  // block's label moves outside the block on the right (flipping to the block's left near the right boundary),
  // never over the hatch or the ✕; a point's label sits beside its diamond (after the ✕ when failed), and only
  // the label flips left near the boundary (the diamond's half-diagonal is ~7px, so the flip keeps 10px — the
  // first gap that clears it) — the diamond itself never moves.
  if (count > 1) {
    var rn = document.createElementNS(SVGNS, "text");
    var rnText = segShortName(L, s);
    var pos = tlLabelPos(tlTextW(rnText), fx, fw, point, s.status === "failed" || s.status === "awaiting", trackEnd);
    rn.setAttribute("x", String(pos.x));
    rn.setAttribute("y", String(point ? cy + 4 : y + h - 6));
    rn.setAttribute("text-anchor", pos.anchor);
    rn.setAttribute("class", "tl-att-num" + (old ? " tl-att-old" : ""));
    rn.textContent = rnText;
    parent.appendChild(rn);
  }
  if (s.status === "running" && !point) {
    var live = document.createElementNS(SVGNS, "line");
    live.setAttribute("x1", String(fx + fw));
    live.setAttribute("x2", String(fx + fw));
    live.setAttribute("y1", String(y + 1));
    live.setAttribute("y2", String(y + h - 1));
    live.setAttribute("class", "tl-live");
    parent.appendChild(live);
  }
}
// 日志尾部（#1031）：点时间线色块展开对应日志的最后 200 行（服务端逐行脱敏、截断），每 2 秒轮询并跟随
// 新输出；向上滚动暂停跟随、底部浮条提示「↓ 有 N 行新输出」，点浮条或滚回底部恢复。file 参数不可信：
// 只按 encodeURIComponent 透传给 /api/log，服务端拿它和日志目录列表比对、不在列表回 404——404 与
// { pruned: true } 同一种处理：「日志已被清理」并停轮询。回包守卫同 fetchTimeline：离开议题、换议题或换
// 段（logGen 代次不符）的旧回包一律不写。行全部 textContent / createElement 写入，脱敏的 *** 拆成
// <mark> 节点，不拼 HTML。暂停期间新行数在 logPending 里累加（先 3 后 2 显示 5 不是 2），恢复跟随即清零；
// 展开着的色块带 aria-expanded="true"（常驻 2px 描边，焦点移走也能认出），时间线重画后按 lane+attempt
// （logKey）补标。
// The log tail (#1031): clicking a timeline segment expands the last 200 lines of its log (redacted and
// clipped per line server-side), polled every 2 seconds and following new output; scrolling up pauses
// following, a bar floats up at the bottom with "↓ N new lines", and clicking it or scrolling back to the
// bottom resumes. The file parameter is untrusted: it only rides encodeURIComponent to /api/log, and the
// server compares it against the log directory's listing, answering 404 when absent — 404 and
// { pruned: true } share one treatment: "log pruned" and polling stops. Response guards mirror fetchTimeline:
// stale responses arriving after leaving the issue, switching issues or segments (a stale logGen generation)
// never write. Lines go through textContent / createElement only, redacted *** splits into <mark> nodes, no
// spliced HTML. While paused the new-line count accumulates in logPending (3 then 2 reads 5, not 2), cleared
// the moment following resumes; the expanded segment carries aria-expanded="true" (a persistent 2px stroke,
// recognizable once focus moves away), re-applied after a timeline redraw by lane+attempt (logKey).
var logTimer = null;
var logGen = 0;
var logIssue = null;
var logPrev = null;
var logFollowing = true;
var logPruned = false;
var logPending = 0;
var logSegEl = null;
var logKey = null;
function closeLog() {
  if (logTimer !== null) {
    clearInterval(logTimer);
    logTimer = null;
  }
  logGen++;
  logIssue = null;
  logPrev = null;
  logFollowing = true;
  logPruned = false;
  logPending = 0;
  if (logSegEl !== null) {
    logSegEl.setAttribute("aria-expanded", "false");
    logSegEl = null;
  }
  logKey = null;
  document.getElementById("log-area").hidden = true;
  document.getElementById("log-more").hidden = true;
  document.getElementById("log-state").textContent = "";
}
function setLogState() {
  var L = tlLabels();
  var st = document.getElementById("log-state");
  if (logPruned) st.textContent = L.logPruned;
  else if (!logFollowing) st.textContent = L.logPaused;
  else st.textContent = "";
}
function logAtBottom() {
  var pre = document.getElementById("log-pre");
  return pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
}
function scrollLogToBottom() {
  var pre = document.getElementById("log-pre");
  pre.scrollTop = pre.scrollHeight;
}
function openLog(num, seg, el) {
  closeLog();
  logIssue = num;
  // 记下展开的是哪一段：时间线重画（新 fetchTimeline）会重建 rect 元素，按 lane+attempt 补标。
  // Remember which segment is expanded: a timeline redraw (a new fetchTimeline) rebuilds the rect elements,
  // re-marked by lane+attempt.
  logKey = { lane: seg.lane, attempt: seg.attempt };
  el.setAttribute("aria-expanded", "true");
  logSegEl = el;
  var L = tlLabels();
  // 标题走 segName（#1150 编号，#1178 起其余泳道写「泳道名 #N」）：实现 / 验收 / 修改写「验收 #2」，恢复段
  // 拼（恢复）。 / The title goes through segName (#1150 numbering; from #1178 other lanes read "lane name
  // #N"): implement / verify / revise read "Verify #2", a resumed segment appends " (resumed)".
  document.getElementById("log-title").textContent = segName(L, seg) + " · " + L.logCap;
  document.getElementById("log-pre").textContent = "";
  document.getElementById("log-area").hidden = false;
  setLogState();
  var gen = ++logGen;
  var poll = function () { pollLog(num, seg, gen); };
  poll();
  logTimer = setInterval(poll, 2000);
}
function pollLog(num, seg, gen) {
  fetch("/api/log/" + num + "?file=" + encodeURIComponent(seg.log)).then(function (r) {
    // 404（名字不在列表）与 pruned（在列表里但读不了）都按「日志已被清理」。 / 404 (the name isn't in the
    // listing) and pruned (in it but unreadable) both count as "log pruned".
    if (r.status === 404) return { pruned: true, lines: [] };
    return r.ok ? r.json() : null;
  }).then(function (out) {
    if (gen !== logGen || routedIssue !== num || out === null || typeof out !== "object" || !Array.isArray(out.lines)) return;
    var lines = out.lines.filter(function (l) { return typeof l === "string"; });
    if (out.pruned === true) {
      logPruned = true;
      if (logTimer !== null) {
        clearInterval(logTimer);
        logTimer = null;
      }
      setLogState();
      return;
    }
    var fresh = newLogLines(logPrev, lines);
    logPrev = lines;
    // 重画会清空 pre、浏览器把 scrollTop 夹到 0：暂停跟随时记下再还原，免得每 2 秒被甩回顶部。
    // Redrawing empties the pre and the browser clamps scrollTop to 0: remember and restore it while paused,
    // or each 2-second poll would throw the reader back to the top.
    var keepTop = document.getElementById("log-pre").scrollTop;
    renderLogLines(lines);
    if (!logFollowing) document.getElementById("log-pre").scrollTop = keepTop;
    if (logFollowing) {
      document.getElementById("log-more").hidden = true;
      scrollLogToBottom();
    } else if (fresh > 0) {
      // 暂停期间累加（先 3 后 2 显示 5 不是 2），恢复跟随时在 resumeLog 里清零。 / Accumulates while paused
      // (3 then 2 reads 5, not 2), zeroed in resumeLog when following resumes.
      logPending += fresh;
      document.getElementById("log-more").textContent = pickCount(tlLabels().logMoreOne, tlLabels().logMore, logPending).replace("{n}", String(logPending));
      document.getElementById("log-more").hidden = false;
    }
    setLogState();
  }).catch(function () {});
}
// 「有 N 行新输出」的 N：旧末行在新数组里最后出现的位置之后的行数；找不到旧末行（日志截断窗口滑走）按
// 全部算。首次响应不算新行。 / The N in "N new lines": the lines after the last position of the old final
// line in the new array; without the old final line (the truncation window slid past) count them all. The
// first response is never new lines.
function newLogLines(prev, next) {
  if (prev === null || prev.length === 0) return 0;
  var last = prev[prev.length - 1];
  var idx = -1;
  for (var i = next.length - 1; i >= 0; i--) {
    if (next[i] === last) {
      idx = i;
      break;
    }
  }
  return idx < 0 ? next.length : next.length - 1 - idx;
}
function renderLogLines(lines) {
  var pre = document.getElementById("log-pre");
  pre.textContent = "";
  var frag = document.createDocumentFragment();
  lines.forEach(function (line, i) {
    if (i > 0) frag.appendChild(document.createTextNode("\\n"));
    // 脱敏值显示成带底框的 ***：按 *** 拆行、分隔处插 <mark>，不用 innerHTML。 / Redacted values read as
    // boxed ***: split each line on ***, inserting a <mark> at every seam, never innerHTML.
    var parts = line.split("***");
    for (var p = 0; p < parts.length; p++) {
      if (p > 0) {
        var m = document.createElement("mark");
        m.textContent = "***";
        frag.appendChild(m);
      }
      if (parts[p] !== "") frag.appendChild(document.createTextNode(parts[p]));
    }
  });
  pre.appendChild(frag);
}
// 恢复跟随（点浮条或滚回底部）；已判清理的日志没有可跟随的新输出，浮条也不出现。 / Resumes following
// (clicking the bar or scrolling back to the bottom); a pruned log has no new output to follow and the bar
// never shows.
function resumeLog() {
  if (logPruned) return;
  logFollowing = true;
  logPending = 0;
  document.getElementById("log-more").hidden = true;
  setLogState();
  scrollLogToBottom();
}
document.getElementById("log-pre").addEventListener("scroll", function () {
  if (logIssue === null || logPruned) return;
  if (logAtBottom()) {
    if (!logFollowing) resumeLog();
  } else if (logFollowing) {
    logFollowing = false;
    setLogState();
  }
});
document.getElementById("log-more").addEventListener("click", resumeLog);
// 横幅：控制器离线顶红色横幅（role="alert"，§8）——标题（LABEL.offline）、租约最后一次心跳在多久前
// （heartbeatAt 与快照时刻的差近似，没有租约写「没有租约」）、数据有多旧、写操作排进请求文件、启动命令；
// 「数据过期」横幅由 tickAgo 按 SSE 断开时长收放。
// Banners: the controller being offline raises the red one (role="alert", §8) — the title (LABEL.offline), how
// long since the lease's last heartbeat (approximated by the heartbeatAt-to-snapshot gap, "no lease" without
// one), how old the data is, that writes queue into the request file, and the start command; tickAgo raises and
// lowers the "data stale" one by how long SSE has been down.
// 项目警告横幅（#1410）也在这里收放：文案来自帧的 warnings（服务端启动时算好，和 doctor 同一句），每帧核对。
// 门槛与 CI 不一致的那句（#1412）也进这个横幅：帧的 ciDrift.warn 为真时接在项目警告后面。
// The project warning banner (#1410) is raised and lowered here too: its text comes from the frame's warnings
// (computed once at startup on the server, the same sentence as doctor's), checked on every frame. The
// gate-vs-CI line (#1412) joins the same banner: when the frame's ciDrift.warn is true it follows the project warnings.
function renderBanners(snap) {
  // 只认非空字符串，逐条画成一段，只用 createElement + textContent（ADR 0020）；和已画的一样就不动——role="status"
  // 是播报区，每 2 秒重画会让读屏反复念；没有可画的就藏起来。
  // Only non-empty strings count, one paragraph each, createElement + textContent only (ADR 0020); when it matches
  // what's drawn nothing is touched — role="status" is an announcement region, and redrawing every 2 seconds would
  // make screen readers repeat it; hidden when there's nothing to draw.
  var warns = Array.isArray(snap.warnings)
    ? snap.warnings.filter(function (w) {
        return typeof w === "string" && w.trim() !== "";
      })
    : [];
  // 门槛与 CI 不一致（#1412）：帧里 ciDrift.warn 严格为 true、两个条数都是非负整数时才读文案（BANNER）并把 {m} / {n}
  // 换成条数，push 进同一个 warns 数组——和项目警告走同一条「逐个比 textContent、没变不重画」的路，不另外 append
  // （每帧都判为变化会让 role="status" 反复朗读）。warn 不为真或条数畸形时什么都不画，也不碰 BANNER。
  // Gate vs CI (#1412): only when the frame's ciDrift.warn is strictly true and both counts are non-negative
  // integers is the sentence (BANNER) read, {m} / {n} swapped for the counts, and the line pushed onto the same
  // warns array — it takes the project warnings' one road of comparing textContent and skipping unchanged redraws,
  // never a separate append (which would read as a change every frame and make role="status" repeat itself). With
  // warn not true or a malformed count nothing is drawn and BANNER is never touched.
  var drift = snap.ciDrift;
  if (drift && drift.warn === true && typeof drift.failed === "number" && Number.isInteger(drift.failed) && drift.failed >= 0 && typeof drift.total === "number" && Number.isInteger(drift.total) && drift.total >= 0) {
    var driftLine = BANNER.ciDrift.split("{m}").join(String(drift.failed)).split("{n}").join(String(drift.total));
    if (driftLine.trim() !== "") warns.push(driftLine);
  }
  var warnBox = document.getElementById("banner-warnings");
  var warnBody = document.getElementById("banner-warnings-body");
  var drawn = warnBody.children;
  var same = drawn.length === warns.length;
  for (var wi = 0; same && wi < warns.length; wi++) same = drawn[wi].textContent === warns[wi];
  if (!same) {
    warnBody.textContent = "";
    warns.forEach(function (w) {
      var p = document.createElement("p");
      p.textContent = w;
      warnBody.appendChild(p);
    });
  }
  warnBox.hidden = warns.length === 0;
  var off = snap.controller === "offline";
  document.getElementById("banner-offline").hidden = !off;
  if (!off) return;
  document.getElementById("banner-offline-title").textContent = LABEL.offline;
  var at = Date.parse(snap.at);
  var hb = snap.lease && snap.lease.heartbeatAt ? Date.parse(snap.lease.heartbeatAt) : NaN;
  var leaseEl = document.getElementById("banner-offline-lease");
  leaseEl.textContent = !isNaN(hb) && !isNaN(at) ? BANNER.agoPre + " " + dur(at - hb) + BANNER.agoPost : BANNER.noLease;
  // 「数据来自 N 前的快照」锚在租约心跳时刻：快照每 2 秒重新生成，从 snap.at 起算永远是 0 秒；没有租约退到
  // 队列文件时刻，两样都取不到写「没有记录」。数值走 dur()（隔得久时秒数很大）。 / The "data from a snapshot
  // N ago" line anchors on the lease heartbeat: the snapshot regenerates every 2 seconds, so measuring from
  // snap.at always reads 0; without a lease fall back to the queue file's instant, and with neither show "no
  // record". The value goes through dur() (the seconds get huge across long gaps).
  var t = !isNaN(hb) ? hb : Date.parse(snap.queue && snap.queue.at);
  var snapEl = document.getElementById("banner-offline-snap");
  snapEl.textContent = isNaN(t) ? BANNER.noRecord : BANNER.snapPre + " " + dur(Date.now() - t) + BANNER.snapPost;
}
/* 档案名来自本机的不可信文件，这里只走 createElement + textContent，不用 innerHTML。 / Profile names come from untrusted local files, so this only uses createElement + textContent, never innerHTML. */
function showTables(snap) {
  var usage = snap.usage || { today: [], week: [] };
  var ut = document.getElementById("usage-table");
  ut.textContent = "";
  head(ut, ["h-up", "h-uph", "h-ut", "h-uw"], ["", "", "num", "num"]);
  var merged = [];
  var index = {};
  function pick(list, key) {
    (list || []).forEach(function (r) {
      var k = r.profile + "\\u0000" + r.phase;
      var i = index[k];
      if (i === undefined) { i = merged.length; index[k] = i; merged.push({ profile: r.profile, phase: r.phase, today: 0, week: 0 }); }
      merged[i][key] = r.tokens;
    });
  }
  pick(usage.week, "week");
  pick(usage.today, "today");
  if (merged.length === 0) row(ut, [{ text: label("l-none"), span: 4 }]);
  else merged.forEach(function (r) {
    // token 数按紧凑写法显示，完整数（千分位）放 title 悬停可见（#1116）。 / Token counts show in the compact
    // form, the full number (with separators) riding title for hover (#1116).
    row(ut, [
      { text: r.profile },
      // 阶段列走泳道名映射（#1230）：models.ts 的真实阶段各出映射名，认不出的键归「其他阶段」，原始键名
      // 不出现在表里。 / The phase column rides the lane-name mapping (#1230): every real phase in models.ts
      // reads its mapped name, an unmapped key falls to "another stage", and a raw key name never shows in the
      // table.
      { text: tlLaneName(tlLabels(), r.phase) },
      { text: compactTokens(r.today, LANG), title: groupTokens(r.today), cls: "num" },
      { text: compactTokens(r.week, LANG), title: groupTokens(r.week), cls: "num" }
    ]);
  });
  var limits = snap.limits || [];
  var lt = document.getElementById("limits-table");
  lt.textContent = "";
  head(lt, ["h-lp", "h-lu", "h-la", "h-ls", "h-lx"]);
  if (limits.length === 0) row(lt, [{ text: label("l-none"), span: 5 }]);
  else limits.forEach(function (r) {
    row(lt, [
      { text: r.profile },
      // 恢复 / 记录时刻走 fmtShort 短格式（#1145，#1130 同款：当天 HH:MM、跨天 MM/DD HH:MM，不露 ISO 原文），
      // 完整 ISO 放 title 悬停可见（§7：精确信息放 title）；记录时刻缺时空值占位符与其他地方一致用长破折号
      // （#1208）。 / The reset / recorded moments ride fmtShort's short format (#1145, the #1130 style: HH:MM
      // the same day, MM/DD HH:MM across days, the raw ISO never shows) with the full ISO on the hover title
      // (§7: precise details in the title); a missing recorded time reads the em dash placeholder, matching
      // everywhere else (#1208).
      { text: fmtShort(r.until, Date.now()), title: r.until },
      { text: r.at ? fmtShort(r.at, Date.now()) : "—", title: r.at || "" },
      { text: r.expired ? label("l-expired") : label("l-waiting"), cls: r.expired ? "expired" : "" },
      // 每行一个清除按钮（弹窗确认，#685）：路径同样给两处（#1241），点击后结果就近写进限额卡片。 / One clear
      // button per row (with a confirm dialog, #685): the path feeds both places too (#1241), and the result
      // lands inside the limits card.
      { text: "", btn: { text: ACT.clear, path: "/api/limits/clear/" + encodeURIComponent(r.profile), fn: function (b) { action("/api/limits/clear/" + encodeURIComponent(r.profile), ACT.confirmClear, b); } } }
    ]);
  });
}
// 状态条：控制器三态（图标 + 文字 + 色）、运行中 N/max（max 是项目 maxParallel，读不到显示 —）、限额状态
//（有生效中的限额显示最早恢复时间，否则「无限额」）、「刷新于 N 秒前」（只在断开或超 5 秒没推送时显示，
// 见 tickAgo）。租约的 pid / host 放悬停提示和总览的 lease 行，状态条只写状态本身（§7：精确信息放 title）。
// The status strip: the controller's three states (icon + text + color), running N/max (max is the project's
// maxParallel, — when unreadable), the limits state (the earliest reset time while a limit is in force, "no
// limit" otherwise), and "refreshed N seconds ago" (shown only while disconnected or stale past 5s — tickAgo).
// The lease's pid / host go into the hover tip and the overview's lease line — the strip itself carries just
// the state (§7: precise details in the title).
function renderStrip(snap) {
  var c = CTRL[snap.controller] || CTRL.otherHost;
  document.getElementById("controller-use").setAttribute("href", "#" + c.icon);
  var el = document.getElementById("controller");
  el.textContent = lblOf(LABEL, snap.controller);
  el.className = c.cls;
  var lease = snap.lease;
  var leaseText = lease ? "pid " + lease.pid + " @ " + (lease.host || "-") : "";
  document.getElementById("stat-controller").setAttribute("title", leaseText);
  document.getElementById("lease").textContent = leaseText;
  // 「运行中 N/max」读服务端算好的 infra（#1155 评审决定）：N 是 busy（占槽位数，working + 排门槛队；等 CI 的
  // 不算，快照缺 infra 字段时回退在跑总数），max 照 maxParallel（读不到写 —）；busy 超过 max 时把超额提示放 N
  // 的悬停 title（数字本身不缩水）。等 CI 的个数在 N 旁单独画「等 CI Y」（0 或缺字段时隐藏）。
  // / The "running N/max" reads the server-computed infra (#1155's review decision): N is busy (slot holders,
  // working + gate-queued; CI-waiting ones don't count, falling back to the raw running count when the snapshot
  // carries no infra field), max shows maxParallel verbatim (— when unreadable); with busy above max the over note
  // rides the hover title on N (the number itself never shrinks). The CI-waiting count draws beside N as
  // "waiting for CI Y" (hidden when 0 or when the field is missing).
  var infra = snap.infra || null;
  var busyCount = infra && typeof infra.busy === "number" ? infra.busy : (snap.running || []).length;
  var maxShown = infra && typeof infra.max === "number" ? infra.max : null;
  var countEl = document.getElementById("run-count");
  countEl.textContent = String(busyCount);
  if (infra && infra.over) countEl.setAttribute("title", INFRA.over.split("{n}").join(String(busyCount)).split("{max}").join(String(maxShown)));
  else countEl.removeAttribute("title");
  document.getElementById("run-max").textContent = maxShown === null ? "—" : String(maxShown);
  var ciEl = document.getElementById("run-ci");
  var ciCount = infra && Array.isArray(infra.ciWaiting) ? infra.ciWaiting.length : 0;
  ciEl.hidden = ciCount === 0;
  ciEl.textContent = ciCount === 0 ? "" : INFRA.ciWaitStrip.split("{n}").join(String(ciCount));
  var active = (snap.limits || []).filter(function (r) { return !r.expired; });
  var ls = document.getElementById("limits-stat");
  if (active.length === 0) {
    document.getElementById("limits-use").setAttribute("href", "#i-check");
    ls.textContent = STRIP.noLimit;
    ls.className = "";
    // 没有限额时清掉悬停提示，免得留下上一轮的旧 ISO。 / No limit clears the hover tip, so a previous round's ISO never lingers.
    ls.removeAttribute("title");
  } else {
    // 快照的限额行已按恢复时间升序（usage-panel 排好），第一个未到期的就是最早恢复的一条。恢复时刻走短格式
    // （#1130：当天 HH:MM、跨天 MM/DD HH:MM，不露 ISO 原文），完整的 ISO 放 title 悬停可见（§7：精确信息放
    // title）。 / The snapshot's limit rows are sorted by reset time ascending (usage-panel does it), so the
    // first unexpired one lifts earliest. The reset time rides the short format (#1130: HH:MM the same day,
    // MM/DD HH:MM across days, the raw ISO never shows), with the full ISO on the hover title (§7: precise
    // details in the title).
    var first = active[0];
    document.getElementById("limits-use").setAttribute("href", "#i-clock");
    ls.textContent = STRIP.limited + " " + first.profile + " · " + STRIP.reset + " " + fmtShort(first.until, Date.now());
    ls.setAttribute("title", first.until);
    ls.className = "t-warn";
  }
  document.getElementById("stat-ago").setAttribute("title", snap.at);
  // 不在这里写 recvAt：renderStrip 会被行展开回调的 show(last) 重跑，写在这里会把点击误判成「刚收到」。
  // recvAt is not written here: renderStrip re-runs via the row-expand callback's show(last), which would mistake
  // a click for "just received".
  tickAgo();
}
// 「刷新于 N 秒前」只在不新鲜时显示：SSE 连着且 5 秒内收到过推送就整项隐藏（旁边的 SSE 信号已写着「实时」）；
// 断开或超过 5 秒没推送时显示，N 从最后一次收到推送起算、每秒递增，还没收到过推送显示「–」。时钟拨回时停在 0。
// "Refreshed N seconds ago" shows only while stale: with SSE up and a frame within 5s the whole entry hides (the
// SSE signal next to it already says Live); when disconnected or past 5s without a frame it shows, N counting up
// every second from the last received frame, "–" before the first one. Clamped at 0 if the clock moves backwards.
function tickAgo() {
  if (connected && recvAt !== null && Date.now() - recvAt <= STALE_MS) {
    document.getElementById("stat-ago").hidden = true;
  } else {
    document.getElementById("stat-ago").hidden = false;
  }
  if (recvAt === null) {
    document.getElementById("ago").textContent = "–";
  } else {
    var s = Math.max(0, Math.floor((Date.now() - recvAt) / 1000));
    document.getElementById("ago").textContent = String(s);
  }
  // SSE 断开超过 10 秒顶琥珀「数据过期」横幅，重连（onopen 清 sseDownAt）后下一秒收起。 / SSE down past 10
  // seconds raises the amber "data stale" banner; the second after reconnecting (onopen clears sseDownAt) it lowers.
  document.getElementById("banner-stale").hidden = sseDownAt === null || Date.now() - sseDownAt <= 10000;
}
setInterval(tickAgo, 1000);
// SSE 状态：连上「实时」（绿），断开「重连中…」（琥珀）——EventSource 自己重连，连上会再触发 onopen。
// SSE state: connected shows Live (green), disconnected shows Reconnecting… (amber) — EventSource reconnects by
// itself and fires onopen again once it does.
function sseState(ok) {
  var el = document.getElementById("sse");
  el.textContent = ok ? STRIP.live : STRIP.reconnect;
  el.className = ok ? "t-ok" : "t-warn";
  document.getElementById("sse-use").setAttribute("href", ok ? "#i-signal" : "#i-warn");
}
// 深浅主题：auto = 不设 data-theme（跟随 prefers-color-scheme，系统切换时跟着变）；light / dark 写在 <html> 的
// data-theme 上钉死。选择记进 localStorage，读不出 / 存不进就只在本次会话生效（页面只在本机，ADR 0018）。
// Theme: auto = no data-theme attribute (follows prefers-color-scheme, tracks system changes); light / dark pin
// the choice in <html>'s data-theme. The choice is kept in localStorage; when it can't be read or stored it only
// lasts this visit (the page is local-only, ADR 0018).
var THEME_KEY = "sandpipe-theme";
var themeMode = "auto";
try {
  var savedTheme = localStorage.getItem(THEME_KEY);
  if (savedTheme === "light" || savedTheme === "dark") themeMode = savedTheme;
} catch (e) {
  // localStorage 不可用：跟随系统。 / Without localStorage: follow the system.
}
function themeIcon(m) {
  if (m === "light") return "i-sun";
  if (m === "dark") return "i-moon";
  return "i-auto";
}
function nextTheme(m) {
  if (m === "auto") return "light";
  if (m === "light") return "dark";
  return "auto";
}
function applyTheme() {
  if (themeMode === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", themeMode);
  var b = document.getElementById("theme-btn");
  b.textContent = "";
  b.appendChild(icon(themeIcon(themeMode)));
  b.appendChild(document.createTextNode(THEME_LABEL[themeMode]));
}
document.getElementById("theme-btn").onclick = function () {
  themeMode = nextTheme(themeMode);
  try {
    localStorage.setItem(THEME_KEY, themeMode);
  } catch (e) {
    // 存不进：本次会话内仍生效。 / Storing failed: the choice still holds for this visit.
  }
  applyTheme();
};
// 浏览器通知（ADR 0020，#1016）：快照里出现新的需要动作级通知就弹一条，先在按钮上授权（requestPermission 只在
// 点击里调，浏览器要求用户手势）。浏览器不支持 Notification（老浏览器、无窗口环境）时按钮不出现、什么都不做；
// 旧浏览器的 requestPermission 返回值不是 Promise（没有 .then）也兼容。通知只放纯文本（标题 + 正文），不放链接
// （docs/design/console.md：推送里不放控制台链接）。
// Browser notifications (ADR 0020, #1016): every new action-level notification in the snapshot pops one, after the
// user grants permission via the button (requestPermission is only called from the click — browsers require a user
// gesture). Without Notification support (an old browser, no window) the button never shows and nothing happens; an
// old browser whose requestPermission returns a non-Promise (no .then) is fine too. A notification carries plain
// text only (title + body), never a link (docs/design/console.md: pushes carry no console link).
var notifyOk = typeof Notification !== "undefined";
var notifyBtn = document.getElementById("notify-btn");
var notifyDenied = document.getElementById("notify-denied");
// 按授权状态画按钮和说明（#1049）：granted 没有可开的了，按钮和说明都藏；denied 藏按钮、原位一行 .lease
// muted 文字指向浏览器设置，全文同时写进 title（#1298：宽屏说明被省略号截断，hover 靠它看全文）；default
// 只显按钮。granted 与 default 各清一次 title，换状态不残留。不支持 Notification 时两者都保持 hidden——先判
// notifyOk 再读 permission。别的标签页改授权这边收不到事件，接受：下次刷新 / 重连由本函数按当时的权限重画。
// Draw the button and note by permission state (#1049): granted has nothing left to enable so both hide;
// denied hides the button and shows a one-line .lease muted note pointing at the browser settings, with the
// full text also in title (#1298: the wide-screen note is ellipsis-truncated, hover reads it there); default
// shows the button alone. granted and default each clear title so a state switch leaves nothing behind.
// Without Notification support both stay hidden — notifyOk is checked before reading permission. A permission
// change in another tab fires no event here, accepted: the next reload / reconnect reruns this function
// against the then-current permission.
function renderNotify() {
  if (!notifyOk) return;
  var p = Notification.permission;
  if (p === "granted") {
    notifyBtn.hidden = true;
    notifyDenied.hidden = true;
    notifyDenied.removeAttribute("title");
  } else if (p === "denied") {
    notifyBtn.hidden = true;
    notifyDenied.hidden = false;
    notifyDenied.textContent = NOTIFY.denied;
    notifyDenied.setAttribute("title", NOTIFY.denied);
  } else {
    notifyBtn.hidden = false;
    notifyDenied.hidden = true;
    notifyBtn.textContent = NOTIFY.btn;
    notifyDenied.removeAttribute("title");
  }
}
renderNotify();
// 见过的通知 id（无原型对象，同 expanded）：第一帧收到的全部记下、不弹——刷新页面或 SSE 重连不能把最近的
// 通知再弹一遍；之后每个新 id 各弹一次，tag 同 id 让浏览器自己合并同一条。
// Seen notification ids (a prototype-less object, like expanded): everything in the first frame is recorded
// without popping — a page refresh or an SSE reconnect must not re-pop recent notifications; afterwards each new
// id pops once, and tag doubles the id so the browser merges duplicates on its own.
var seen = null;
function notifyAlerts(snap) {
  var alerts = (snap && snap.alerts) || [];
  if (seen === null) {
    seen = Object.create(null);
    alerts.forEach(function (a) { seen[a.id] = true; });
    return;
  }
  if (!notifyOk || Notification.permission !== "granted") return;
  alerts.forEach(function (a) {
    if (seen[a.id]) return;
    seen[a.id] = true;
    new Notification(NOTIFY.title + (a.issue ? " #" + a.issue : ""), { body: a.text, tag: a.id });
  });
}
notifyBtn.onclick = function () {
  if (!notifyOk || Notification.permission === "granted") return;
  // 授权结果回来按新状态重画；promise 和旧式回调各接一次（有的浏览器两边都触发，renderNotify 幂等）。
  // Redraw by the new state once the answer arrives; both the promise and the old-style callback are wired
  // (some browsers fire both, and renderNotify is idempotent).
  var p = Notification.requestPermission(function () { renderNotify(); });
  if (p && typeof p.then === "function") p.then(renderNotify);
};
// —— 依赖图页（#1067，§5 分层依赖图；§8：唯一允许横向滚动的图）——
// views[0] 是整图、之后每个父议题一项，布局由服务端 depsLayout 排好（节点带 layer / row / badge / cycle），页面只把
// (layer, row) 折算成坐标手绘 SVG：节点 176×56、列距 64、行距 24、外边距 24。筛选不在浏览器里重算布局——选中值
// 存模块变量，直接取对应 view 重画，父议题已不在 views（关了、或刷新后没排出来）回「全部」。判空顺序：快照没
// deps 键（面板没接）或形状不对 → 空状态「尚未拉取」；deps.error 有值 → 拉取失败块、不画图（不能按 fetchedAt
// 判断——失败时它保留上次成功时刻）；views / issues 空 → 空状态按 fetchedAt === null 挑原因。节点文本一律
// textContent（标题来自不可信作者，服务端已脱敏截 200）。
// —— The deps page (#1067, §5's layered graph; §8: the only figure allowed horizontal scroll) ——
// views[0] is the whole graph and each parent gets one more entry, the layout precomputed by the server's
// depsLayout (nodes carry layer / row / badge / cycle); the page only maps (layer, row) onto hand-drawn SVG
// coordinates: nodes 176×56, column gap 64, row gap 24, a 24px margin. A filter never recomputes the layout in the
// browser — the selection lives in a module variable, the matching view is taken and redrawn, and a parent gone
// from views (closed, or not laid out after a refresh) falls back to "all". Judgment order: no deps key in the
// snapshot (panel not wired) or a misshapen one → the "not fetched yet" empty state; a set deps.error → the
// fetch-failed block and no graph (never judged off fetchedAt — through a failure it keeps the last success's
// moment); empty views / issues → the empty state with the reason picked off fetchedAt === null. Node text always
// goes through textContent (titles come from untrusted authors, redacted and capped at 200 server-side).
var depsSel = "";
// 下拉已建选项对应的 parents 名单（逗号拼接）：没变就跳过重建（评审 #1084：每帧清空重建会把展开中的原生下拉
// 收起来）。null 表示还没建过。 / The parents list (comma-joined) behind the dropdown's current options: rebuild
// is skipped while unchanged (review #1084: clearing and rebuilding every frame collapses an open native
// dropdown). null means never built.
var depsParentsKey = null;
var DN_W = 176, DN_H = 56, DGAP_X = 64, DGAP_Y = 24, DPAD = 24;
// 节点头部：议题号从 x=32 起左对齐，状态文字右对齐到 DN_W - 10。状态文字比剩下的地方长（英文「PR awaiting
// review」、或议题号位数多）会压到议题号上（#1157 浏览器验收：「#1102PR awaiting review」重叠约 1.7px）。
// depsStateFit 给出状态文字可用的宽度：放得下（或测不出宽度、节点没渲染时 getComputedTextLength 回 0）返回 0
// 不动，放不下返回议题号右边缘 + 6px 到右边距之间的宽度，交给 textLength + lengthAdjust 压缩，文字不截断。
// / The node header: the issue number left-aligned from x=32, the state text end-anchored at DN_W - 10. A state
// text longer than the room left (English "PR awaiting review", or a many-digit issue number) runs over the number
// (#1157 browser check: "#1102PR awaiting review", ~1.7px overlap). depsStateFit gives the state text's room: 0
// (untouched) when it fits or can't be measured (getComputedTextLength returns 0 on an unrendered node), else the
// width between the number's right edge + 6px and the right margin, handed to textLength + lengthAdjust to squeeze
// it without truncating.
function depsStateFit(idRight, stWidth) {
  var room = DN_W - 10 - (idRight + 6);
  if (!(stWidth > 0) || stWidth <= room || room <= 0) return 0;
  return room;
}
var DL = null;
function depsLabels() {
  if (DL === null) {
    DL = {
      all: label("dp-all"), ariaPre: label("dp-aria-pre"), ariaN: label("dp-aria-n"), ariaNOne: label("dp-aria-n-one"),
      ariaM: label("dp-aria-m"), ariaMOne: label("dp-aria-m-one"), none: label("l-none"),
      why: { pending: label("dp-empty-pending"), open: label("dp-empty-open") },
      state: { action: label("dp-st-action"), review: label("dp-st-review"), running: label("dp-st-running"), blocked: label("dp-st-blocked"), queued: label("dp-st-queued") },
      fetched: label("dp-fetched"), fetchedFail: label("dp-fetched-fail"),
    };
  }
  return DL;
}
// 状态映射（照 QUEUE_STATE 的映射表写法）：图标 + 文字色类；被挡住的色是 idle（§4：被挡住 = idle 色 + 圆内斜杠
// i-blocked）。等审 PR 用 i-action + t-action（sprite 里没有专门的 PR 图标，不新增；等审也是要人动手的状态）。
// 认不出的状态退回排队（面板自己有五态白名单，这里是页面侧的兜底）。 / The state map (written like
// QUEUE_STATE's): icon + text color class; blocked rides the idle color (§4: blocked = the idle color plus the
// in-circle slash i-blocked). PR awaiting review takes i-action + t-action (the sprite has no dedicated PR icon and
// none is added; awaiting review is a needs-a-human state all the same). An unknown state falls back to queued (the
// panel itself whitelists the five states — this is the page-side stopgap).
var DEPS_STATE = {
  action: { icon: "i-action", cls: "t-action" },
  review: { icon: "i-action", cls: "t-action" },
  running: { icon: "i-running", cls: "t-running" },
  blocked: { icon: "i-blocked", cls: "t-idle" },
  queued: { icon: "i-idle", cls: "t-idle" },
};
// view 形状校验（fail-closed）：layout 要有 nodes / edges 数组，畸形 view 跳过不画。 / View shape check
// (fail-closed): the layout must carry nodes / edges arrays — a misshapen view is skipped, never drawn.
function depsViewOk(v) {
  return v !== null && typeof v === "object" && v.layout !== null && typeof v.layout === "object" && Array.isArray(v.layout.nodes) && Array.isArray(v.layout.edges);
}
// 有限非负数才算坐标（布局数据按不可信校验，坏行退 0、不画到界外）。 / Only a finite non-negative number is a
// coordinate (layout data is validated as untrusted; a bad row falls back to 0 instead of off-canvas).
function dCoord(v) {
  return typeof v === "number" && isFinite(v) && v >= 0 ? v : 0;
}
// 一条依赖边的正交折线（纯函数，坐标是节点左上角 + 层号）。Blocked by 出线在节点上部、入线在中线附近、竖线在列间空隙中间；Parent
// 走节点下沿附近、竖线在列间空隙靠左四分之一处——两种边同一对节点也不共用任何一段，Parent 横线也不会和
// 进同一行的 Blocked by 横线在同一高度汇合（浏览器验收：否则虚线被实线盖住、读成「父议题挡了它」）。跨多层的
// 边走目标行上方的走廊（目标行顶往上 10–22，按 cor 错开）。回边（目标层 ≤ 源层，只在环上出现）也走走廊，最后
// 从上往下落在目标顶边，箭头朝内，不从左边朝外、不穿目标节点、第 0 层也不出画布。 / One dependency edge's
// orthogonal polyline (pure; coordinates are the node's top-left plus its layer). Blocked by runs at the node's
// midline with its vertical mid-gap; Parent runs 10px above the node's bottom with its vertical a quarter into the
// gap — so the two kinds never share a segment even on the same pair, and a Parent horizontal never meets a
// Blocked by entering the same row at the same height (browser check: otherwise the dash hid under the solid line
// and read as "the parent blocks it"). Cross-multi-layer edges take the corridor above the target row (10–22
// above its top, staggered by cor). A back edge (target layer ≤ source layer, only on cycles) takes the corridor too and drops
// onto the target's top edge, arrow pointing in — never outward from its left, never across it, never off-canvas.
function depsEdgePath(a, b, isParent, lane, inn, cor) {
  // 三个序号各管一处错开（都按 4 取模）：lane 是源在层内的序号，错开出线竖线；inn 是进同一目标的序号，错开
  // 入线高度与跨层边的末段竖线；cor 是走同一行走廊的序号，错开走廊横线。出线高度（中线上方）与入线高度（中线
  // 附近、Parent 在下沿）在一行里从不相等，所以一个节点的出线横线和别的边进同一行的横线在列间空隙里不会重合
  // （浏览器验收：#10 → #12 与 #20 → #21 在空隙里同高重合一段）。 / Three indices each stagger one thing (all mod
  // 4): lane — the source's index within its layer — staggers outgoing verticals; inn — the index among edges into
  // one target — staggers entry heights and the cross-layer final vertical; cor — the index among edges sharing a
  // row's corridor — staggers the corridor horizontal. Exit heights (above the midline) never equal entry heights
  // (around the midline, Parent near the bottom) within a row, so a node's outgoing horizontal never overlaps
  // another edge entering that row inside the gap (browser check: #10 → #12 and #20 → #21 overlapped there).
  var off = ((lane % 4) - 1.5) * 4;
  var offIn = (((inn || 0) % 4) - 1.5) * 4;
  var y1 = a.y + (isParent ? DN_H - 16 : 12);
  var y2 = b.y + (isParent ? DN_H - 8 : 22 + ((inn || 0) % 4) * 4);
  var x1 = a.x + DN_W;
  var x2 = isParent ? b.x : b.x - 6;
  var mx = x1 + (isParent ? DGAP_X / 4 : DGAP_X / 2) + off;
  var cy = b.y - 10 - ((cor || 0) % 4) * 4 - (isParent ? 2 : 0);
  if (b.layer <= a.layer) {
    var tx = b.x + DN_W / 2 + offIn * 2;
    return "M" + x1 + " " + y1 + "H" + mx + "V" + cy + "H" + tx + "V" + (isParent ? b.y : b.y - 6);
  }
  if (b.layer - a.layer > 1) {
    var mx2 = b.x - (isParent ? 10 : 22) + offIn / 2;
    return "M" + x1 + " " + y1 + "H" + mx + "V" + cy + "H" + mx2 + "V" + y2 + "H" + x2;
  }
  return "M" + x1 + " " + y1 + "H" + mx + "V" + y2 + "H" + x2;
}
// 画布宽度（纯函数）：最右一层有回边时出线会往右拐进右侧空隙，多留一个列间空隙，回边竖线不被裁掉。 / Canvas
// width (pure): a back edge out of the last layer turns right into the gutter, so keep one more gap for it — the
// back edge's vertical isn't clipped.
function depsCanvasW(maxLayer, gutter) {
  return DPAD * 2 + (maxLayer + 1) * (DN_W + DGAP_X) - (gutter ? 0 : DGAP_X);
}
// 空层压掉（纯函数）：depsLayout 给环封顶的层号可能跳很远，按出现过的层号排名重新编号，层的先后不变、不留
// 空列。 / Empty layers collapse (pure): depsLayout's capped cycle layer can jump far, so renumber by the rank of
// the layers that occur — order kept, no blank columns.
function depsDenseLayers(nodes) {
  var seen = [];
  var have = Object.create(null);
  for (var k = 0; k < nodes.length; k++) {
    var q = nodes[k];
    if (q === null || typeof q !== "object") continue;
    var l = dCoord(q.layer);
    if (have[l] !== true) {
      have[l] = true;
      seen.push(l);
    }
  }
  seen.sort(function (x, y) { return x - y; });
  var out = Object.create(null);
  for (k = 0; k < seen.length; k++) out[seen[k]] = k;
  return out;
}
// 拉取时刻行（评审 #1084 第 2 条：放在下拉框旁边）。成功拉取写「拉取于 HH:MM」；deps.error 有值时 fetchedAt
// 保留的是上次成功时刻，改写「上次成功 HH:MM」；从未成功过（null）或解析不出（fmtT 给 —）整行不写。时刻走
// 时间线同一个 fmtT（两种语言都 24 小时制，不问浏览器 locale）。 / The fetchedAt line (review #1084 item 2:
// beside the dropdown). A successful fetch reads "Fetched at HH:MM"; with deps.error set, fetchedAt keeps the last
// success's moment, so it reads "Last succeeded at HH:MM"; never succeeded (null) or unparseable (fmtT answering
// —) hides the line whole. The moment rides the timeline's own fmtT (24-hour in both languages, browser locale
// never consulted).
function depsFetched(el, at, failed, L) {
  var t = typeof at === "string" && at !== "" ? fmtT(at) : "—";
  if (t === "—") {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.textContent = (failed ? L.fetchedFail : L.fetched).replace("{t}", t);
}
function renderDeps(snap) {
  var wrap = document.getElementById("deps-wrap");
  var sel = document.getElementById("deps-filter");
  var det = document.getElementById("deps-table");
  var empty = document.getElementById("deps-empty");
  var why = document.getElementById("deps-empty-why");
  var failed = document.getElementById("deps-failed");
  var err = document.getElementById("deps-error");
  var tbody = document.getElementById("deps-tbody");
  var top = document.getElementById("deps-top");
  var legend = document.getElementById("deps-legend");
  var fetched = document.getElementById("deps-fetched");
  var L = depsLabels();
  var d = snap !== null && typeof snap === "object" ? snap.deps : undefined;
  wrap.textContent = "";
  tbody.textContent = "";
  var ok = d !== null && typeof d === "object" && Array.isArray(d.views) && Array.isArray(d.issues);
  if (ok && typeof d.error === "string" && d.error !== "") {
    // 拉取失败：正文只写本地化说明（「拉取失败，数据来自 <短时刻>」，复用 TODO_META.failed 的文案），gh 报错
    // 原文不摆上正文（#1230，同 renderTodo）——原文进 title 悬停可见；fetchedAt 是上次成功时刻，上方的
    // fetched 行改写「上次成功」。 / Fetch failed: the body carries only the localized note ("fetch failed;
    // data from <short moment>", reusing TODO_META.failed's copy), the raw gh error never lands in the body
    // text (#1230, renderTodo's rule) — it rides the hover title; fetchedAt is the last success's moment, so
    // the fetched line above reads "last succeeded".
    empty.hidden = true;
    failed.hidden = false;
    err.textContent = TODO_META.failed + " " + (d.fetchedAt ? fmtT(d.fetchedAt) : "—");
    err.setAttribute("title", d.error);
    wrap.hidden = true;
    sel.hidden = true;
    det.hidden = true;
    legend.hidden = true;
    depsFetched(fetched, d.fetchedAt, true, L);
    top.hidden = fetched.hidden;
    return;
  }
  failed.hidden = true;
  if (!ok || d.views.length === 0 || d.issues.length === 0) {
    empty.hidden = false;
    why.textContent = !ok || d.fetchedAt === null ? L.why.pending : L.why.open;
    wrap.hidden = true;
    sel.hidden = true;
    det.hidden = true;
    legend.hidden = true;
    // 形状不对（!ok）时 fetchedAt 不可信，一律不写。 / With a misshapen state (!ok) fetchedAt is untrusted — the
    // line never shows.
    depsFetched(fetched, ok ? d.fetchedAt : null, false, L);
    top.hidden = fetched.hidden;
    return;
  }
  // 选中父议题的 view；选中的已不在 views（父议题关了、或刷新后没排出来）回「全部」。 / The selected parent's
  // view; one gone from views (the parent closed, or not laid out after a refresh) falls back to "all".
  var view = null;
  var vi, cand;
  if (depsSel !== "") {
    for (vi = 0; vi < d.views.length; vi++) {
      cand = d.views[vi];
      if (depsViewOk(cand) && String(cand.parent) === depsSel) {
        view = cand;
        break;
      }
    }
    if (view === null) depsSel = "";
  }
  if (view === null) {
    for (vi = 0; vi < d.views.length; vi++) {
      cand = d.views[vi];
      if (depsViewOk(cand) && cand.parent === null) {
        view = cand;
        break;
      }
    }
  }
  var ly = view !== null ? view.layout : null;
  var nodes = ly !== null ? ly.nodes : [];
  var edges = ly !== null ? ly.edges : [];
  if (nodes.length === 0) {
    // 布局没有节点（理论上不该发生）：按空状态处理。 / A node-less layout (which should not happen) counts as
    // the empty state.
    empty.hidden = false;
    why.textContent = L.why.open;
    wrap.hidden = true;
    sel.hidden = true;
    det.hidden = true;
    legend.hidden = true;
    depsFetched(fetched, d.fetchedAt, false, L);
    top.hidden = fetched.hidden;
    return;
  }
  // 坐标表与每层内的源序号（0 起）：不同源的竖线按它错开 4px，不共用主干（§5）。 / The coordinate table plus
  // each source's index within its layer (from 0): verticals offset 4px by it, never sharing a trunk (§5).
  var pos = Object.create(null);
  var laneIdx = Object.create(null);
  var perLayer = Object.create(null);
  var maxLayer = 0, maxRow = 0;
  var i, n;
  var dense = depsDenseLayers(nodes);
  for (i = 0; i < nodes.length; i++) {
    n = nodes[i];
    if (n === null || typeof n !== "object" || !isIssueNum(n.number)) continue;
    var layer = dense[dCoord(n.layer)] || 0, rowN = dCoord(n.row);
    pos[n.number] = { x: DPAD + layer * (DN_W + DGAP_X), y: DPAD + rowN * (DN_H + DGAP_Y), layer: layer };
    laneIdx[n.number] = perLayer[layer] || 0;
    perLayer[layer] = (perLayer[layer] || 0) + 1;
    if (layer > maxLayer) maxLayer = layer;
    if (rowN > maxRow) maxRow = rowN;
  }
  // running 合并：依赖面板自己从不产出 running（forge 列不出「运行中」的票），用快照的在跑交付（issue 是
  // 字符串）把节点改画成 running。 / The running merge: the deps panel never produces running itself (the forge
  // can't list running issues), so the snapshot's running deliveries (issue is a string) repaint nodes running.
  var runningNums = Object.create(null);
  var rl = snap !== null && typeof snap === "object" ? snap.running : null;
  if (Array.isArray(rl)) {
    for (i = 0; i < rl.length; i++) {
      var rr = rl[i];
      if (rr !== null && typeof rr === "object" && typeof rr.issue === "string") runningNums[rr.issue] = true;
    }
  }
  var gutter = false;
  for (i = 0; i < edges.length; i++) {
    var ge = edges[i];
    if (ge === null || typeof ge !== "object") continue;
    var ga = pos[ge.from], gb = pos[ge.to];
    if (ga !== undefined && gb !== undefined && gb.layer <= ga.layer && ga.layer === maxLayer) gutter = true;
  }
  var W = depsCanvasW(maxLayer, gutter);
  var H = DPAD * 2 + (maxRow + 1) * (DN_H + DGAP_Y) - DGAP_Y;
  var svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("class", "ddeps");
  svg.setAttribute("width", String(W));
  svg.setAttribute("height", String(H));
  svg.setAttribute("viewBox", "0 0 " + W + " " + H);
  // 箭头 marker：Blocked by 的实线端点用（fill 走 token）。 / The arrow marker, for the solid Blocked by ends
  // (the fill rides a token).
  var defs = document.createElementNS(SVGNS, "defs");
  var mk = document.createElementNS(SVGNS, "marker");
  mk.setAttribute("id", "dp-arr");
  mk.setAttribute("viewBox", "0 0 10 10");
  mk.setAttribute("refX", "8");
  mk.setAttribute("refY", "5");
  mk.setAttribute("markerWidth", "7");
  mk.setAttribute("markerHeight", "7");
  mk.setAttribute("orient", "auto");
  var mp = document.createElementNS(SVGNS, "path");
  mp.setAttribute("d", "M0 0 10 5 0 10z");
  mp.setAttribute("fill", "var(--muted)");
  mk.appendChild(mp);
  defs.appendChild(mk);
  svg.appendChild(defs);
  // 边先画（压在节点下面）：Blocked by 实线带箭头（blocker → 被挡者），Parent 虚线不带箭头；跨多层
  // （to.layer - from.layer > 1）的走目标行上方的走廊（目标行顶 − 12），不穿中间节点（§5）。 / Edges first
  // (under the nodes): Blocked by solid with the arrow (blocker → blocked), Parent dashed without one;
  // cross-multi-layer ones (to.layer - from.layer > 1) take the corridor above the target row (its top − 12),
  // never through intermediate nodes (§5).
  var drawn = 0, edgeDrawn = 0;
  // 进同一目标的序号（inn）与走同一行走廊的序号（cor）：见 depsEdgePath。 / The index among edges into one
  // target (inn) and among edges sharing a row's corridor (cor): see depsEdgePath.
  var innC = Object.create(null), corC = Object.create(null);
  for (i = 0; i < edges.length; i++) {
    var e = edges[i];
    if (e === null || typeof e !== "object") continue;
    var a = pos[e.from], b = pos[e.to];
    if (a === undefined || b === undefined) continue;
    var isParent = e.kind === "parent";
    var inn = innC[e.to] || 0;
    innC[e.to] = inn + 1;
    var cor = 0;
    if (b.layer <= a.layer || b.layer - a.layer > 1) {
      cor = corC[b.y] || 0;
      corC[b.y] = cor + 1;
    }
    var dd = depsEdgePath(a, b, isParent, laneIdx[e.from] || 0, inn, cor);
    var p = document.createElementNS(SVGNS, "path");
    p.setAttribute("class", isParent ? "dedge parent" : "dedge");
    p.setAttribute("d", dd);
    if (!isParent) p.setAttribute("marker-end", "url(#dp-arr)");
    svg.appendChild(p);
    edgeDrawn++;
  }
  var fitPairs = [];
  for (i = 0; i < nodes.length; i++) {
    var nd = nodes[i];
    if (nd === null || typeof nd !== "object" || !isIssueNum(nd.number)) continue;
    var pt = pos[nd.number];
    var stName = runningNums[String(nd.number)] === true ? "running" : typeof nd.state === "string" ? nd.state : "queued";
    var st = DEPS_STATE[stName] || DEPS_STATE.queued;
    var stText = L.state[stName] || L.state.queued;
    var title = typeof nd.title === "string" ? nd.title : "";
    var g = document.createElementNS(SVGNS, "g");
    g.setAttribute("class", "dnode");
    g.setAttribute("transform", "translate(" + pt.x + "," + pt.y + ")");
    g.setAttribute("role", "link");
    g.setAttribute("aria-label", "#" + nd.number + " " + title + " · " + stText);
    var full = document.createElementNS(SVGNS, "title");
    full.textContent = "#" + nd.number + " " + title;
    g.appendChild(full);
    var box = document.createElementNS(SVGNS, "rect");
    box.setAttribute("class", "dbox" + (nd.cycle === true ? " cycle" : ""));
    box.setAttribute("width", String(DN_W));
    box.setAttribute("height", String(DN_H));
    box.setAttribute("rx", "6");
    g.appendChild(box);
    var bar = document.createElementNS(SVGNS, "rect");
    bar.setAttribute("class", "dbar " + st.cls);
    bar.setAttribute("width", "4");
    bar.setAttribute("height", String(DN_H));
    bar.setAttribute("rx", "2");
    g.appendChild(bar);
    var ic = document.createElementNS(SVGNS, "svg");
    ic.setAttribute("class", "dicon " + st.cls);
    ic.setAttribute("x", "12");
    ic.setAttribute("y", "9");
    ic.setAttribute("width", "14");
    ic.setAttribute("height", "14");
    ic.setAttribute("viewBox", "0 0 24 24");
    ic.setAttribute("aria-hidden", "true");
    var use = document.createElementNS(SVGNS, "use");
    use.setAttribute("href", "#" + st.icon);
    ic.appendChild(use);
    g.appendChild(ic);
    var idt = document.createElementNS(SVGNS, "text");
    idt.setAttribute("class", "did");
    idt.setAttribute("x", "32");
    idt.setAttribute("y", "21");
    idt.textContent = "#" + nd.number;
    g.appendChild(idt);
    var stx = document.createElementNS(SVGNS, "text");
    stx.setAttribute("class", "dst " + st.cls);
    stx.setAttribute("x", String(DN_W - 10));
    stx.setAttribute("y", "21");
    stx.setAttribute("text-anchor", "end");
    stx.textContent = stText;
    g.appendChild(stx);
    fitPairs.push([idt, stx]);
    // 第二行截断标题：带角标时缩到 7 字（右下角要放 ↖ #n），其余 12 字；全称在 <title> 与 aria-label 里。
    // / The second line's truncated title: 7 chars with the badge (↖ #n sits bottom right), 12 otherwise; the
    // full one lives in <title> and the aria-label.
    var lim = nd.badge !== undefined && isIssueNum(nd.badge) ? 7 : 12;
    var tt = document.createElementNS(SVGNS, "text");
    tt.setAttribute("class", "dtitle");
    tt.setAttribute("x", "12");
    tt.setAttribute("y", "43");
    tt.textContent = title.length > lim ? title.slice(0, lim) + "…" : title;
    g.appendChild(tt);
    if (nd.badge !== undefined && isIssueNum(nd.badge)) {
      var bd = document.createElementNS(SVGNS, "text");
      bd.setAttribute("class", "dbadge");
      bd.setAttribute("x", String(DN_W - 10));
      bd.setAttribute("y", "43");
      bd.setAttribute("text-anchor", "end");
      bd.textContent = "↖ #" + nd.badge;
      g.appendChild(bd);
    }
    var open = function (num) {
      return function () {
        // isIssueNum 再拦一次：键盘与点击两个入口都只放行 1–9 位数字。 / isIssueNum gates once more: both the
        // keyboard and click entries only pass 1–9 digits.
        if (isIssueNum(num)) location.hash = "#/issue/" + num;
      };
    }(nd.number);
    focusRow(g, open, "deps:" + nd.number);
    g.onclick = open;
    svg.appendChild(g);
    drawn++;
  }
  // 整图 aria 三个片段拼成一句，n 与 m 各自判英文单复数（pickCount，#1208）。 / The whole-figure aria joins
  // three fragments into one sentence, n and m each judging their own English plural (pickCount, #1208).
  svg.setAttribute("aria-label",
    L.ariaPre + pickCount(L.ariaNOne, L.ariaN, drawn).replace("{n}", String(drawn)) +
    pickCount(L.ariaMOne, L.ariaM, edgeDrawn).replace("{m}", String(edgeDrawn)));
  wrap.appendChild(svg);
  // 下拉：第一项「全部」，其余按整图（views[0]）的 parents 填，选中值写回；parents 名单没变就不清空重建
  // （评审 #1084：show() 每帧跑 renderDeps，重建会把展开中的原生下拉收起来）。 / The dropdown: "all" first, then
  // the whole graph's (views[0]'s) parents, with the selection written back; an unchanged parents list skips the
  // clear-and-rebuild (review #1084: show() runs renderDeps every frame, and rebuilding collapses an open native
  // dropdown).
  var whole = d.views.length > 0 && depsViewOk(d.views[0]) && d.views[0].parent === null ? d.views[0].layout : null;
  var parents = whole !== null && Array.isArray(whole.parents) ? whole.parents : [];
  var plist = [];
  for (i = 0; i < parents.length; i++) if (isIssueNum(parents[i])) plist.push(String(parents[i]));
  var pk = plist.join(",");
  if (pk !== depsParentsKey) {
    depsParentsKey = pk;
    sel.textContent = "";
    var opt = document.createElement("option");
    opt.value = "";
    opt.textContent = L.all;
    sel.appendChild(opt);
    for (i = 0; i < plist.length; i++) {
      var o = document.createElement("option");
      o.value = plist[i];
      o.textContent = "#" + plist[i];
      sel.appendChild(o);
    }
  }
  sel.value = depsSel;
  wrap.hidden = false;
  sel.hidden = false;
  det.hidden = false;
  legend.hidden = false;
  depsFetched(fetched, d.fetchedAt, false, L);
  top.hidden = false;
  empty.hidden = true;
  // 挂进页面、取消 hidden 后才量得出文字宽度：状态文字放不下就压到议题号右边（depsStateFit）；视图没显示时
  // 量出 0、不动，下一帧 show() 重画再量。 / Text widths are measurable only once attached and unhidden: a state
  // text that doesn't fit squeezes right of the issue number (depsStateFit); a hidden view measures 0 and is left
  // alone until show() redraws on a later frame.
  for (i = 0; i < fitPairs.length; i++) {
    var fp = fitPairs[i];
    if (typeof fp[0].getComputedTextLength !== "function") continue;
    var room = depsStateFit(32 + fp[0].getComputedTextLength(), fp[1].getComputedTextLength());
    if (room > 0) {
      stx = fp[1];
      stx.setAttribute("textLength", room.toFixed(1));
      stx.setAttribute("lengthAdjust", "spacingAndGlyphs");
    }
  }
  // 表格与图同一份 view：被挡 / 父议题从边收（筛选后表格跟着只剩子图），跨层父议题从 badge 收。 / The table
  // shares the view with the figure: blockers and parents fold off the edges (after a filter the table keeps only
  // the subgraph too), a cross-layer parent comes off the badge.
  head(tbody, ["dp-h-issue", "dp-h-state", "dp-h-blocked", "dp-h-parent"]);
  var blockOf = Object.create(null), parOf = Object.create(null);
  for (i = 0; i < edges.length; i++) {
    var e2 = edges[i];
    if (e2 === null || typeof e2 !== "object" || !isIssueNum(e2.from) || !isIssueNum(e2.to)) continue;
    if (e2.kind === "parent") parOf[e2.to] = e2.from;
    else {
      if (blockOf[e2.to] === undefined) blockOf[e2.to] = [];
      blockOf[e2.to].push(e2.from);
    }
  }
  for (i = 0; i < nodes.length; i++) {
    var nr = nodes[i];
    if (nr === null || typeof nr !== "object" || !isIssueNum(nr.number)) continue;
    var bs = blockOf[nr.number] || [];
    var pn = nr.badge !== undefined && isIssueNum(nr.badge) ? nr.badge : parOf[nr.number];
    var stName2 = runningNums[String(nr.number)] === true ? "running" : typeof nr.state === "string" ? nr.state : "queued";
    row(tbody, [
      { text: "#" + nr.number + " " + (typeof nr.title === "string" ? nr.title : "") },
      { text: L.state[stName2] || L.state.queued },
      { text: bs.length > 0 ? bs.map(function (b) { return "#" + b; }).join(" ") : L.none },
      { text: pn !== undefined ? "#" + pn : L.none },
    ]);
  }
}
// 下拉换选中：改模块变量、只重画依赖图（不整页 show，别的面板没必要跟着动）。 / Switching the dropdown: set the
// module variable and redraw only the deps graph (no whole-page show — the other panels need not follow).
document.getElementById("deps-filter").onchange = function () {
  depsSel = this.value;
  if (last !== null) renderDeps(last);
};
// 趋势页（#1034，§5「趋势指标卡 / 每日折线 / 失败原因」）：进 #/trends 或切 7 / 30 / 90 档时 GET
// /api/trends?days= 取数（服务端按请求现算、整串脱敏），画五张指标卡、每日折线与按周的失败原因堆叠条。
// 递增序号守卫：响应回来时已离开趋势页或 days 已切走就丢弃。fetch 前后 performance.now() 计时，SVG 插入
// 完成后把耗时写进趋势区块的 data-render-ms——「90 天 1 秒内出图」（原 #973 验收标准 3）的页面侧测量，
// 服务端侧的同款测量在 test/console-trends-perf.test.ts。SVG 全程 createElementNS + setAttribute /
// textContent，不拼 HTML；颜色只写 token，不写 hex（§2：图表不用 --action / --warn）。
// The trends page (#1034, §5's metric cards / daily polyline / failure causes): entering #/trends or switching
// the 7 / 30 / 90 range fetches GET /api/trends?days= (computed fresh per request server-side, the whole string
// redacted) and draws the five metric cards, the daily polyline and the weekly failure-cause bars. A rising
// sequence guards the fetch: a response arriving after leaving the route or after the range changed is dropped.
// performance.now() around the fetch, and once the SVG is inserted the elapsed time lands in the trends
// section's data-render-ms — the page-side measurement of "90 days drawn within 1s" (was acceptance 3 on
// #973); the server-side twin lives in test/console-trends-perf.test.ts. The SVG goes through createElementNS
// + setAttribute / textContent throughout, never spliced HTML; colors are tokens, never hex (§2: charts never
// touch --action / --warn).
var trendsDays = 30;
var trendsSeq = 0;
// 工厂页（#1322）的拉取序号：离开 #/factory 后到的响应凭它丢弃。 / The factory page's (#1322) fetch sequence:
// a response arriving after leaving #/factory is dropped by it.
var factorySeq = 0;
var TR = null;
function trLabels() {
  if (TR === null) {
    TR = {
      ctx: label("tr-ctx"), pct: label("tr-u-pct"), count: label("tr-u-count"), issues: label("tr-u-issues"), pt: label("tr-u-pt"),
      cats: { gate: label("tr-cat-gate"), review: label("tr-cat-review"), limit: label("tr-cat-limit"), transient: label("tr-cat-transient"), other: label("tr-cat-other") },
      dailyAria: label("tr-daily-aria"), failAria: label("tr-fail-aria"),
      verdict: label("tr-verdict"), emptyNone: label("tr-empty-none"), emptyFail: label("tr-empty-fail"),
      partial: label("tr-partial"),
      titleNone: label("tr-title-none"), titleFail: label("tr-title-fail"),
      better: label("tr-better"), worse: label("tr-worse"), noprev: label("tr-noprev"), loading: label("tr-loading"),
      dirUp: label("tr-dir-up"), dirDown: label("tr-dir-down"), dirFlat: label("tr-dir-flat"),
      full: label("tr-full"), fullVerdict: label("tr-full-verdict"),
    };
  }
  return TR;
}
// YYYY-MM-DD 写成 M/D（轴刻度与数据表共用；原型同款）。 / YYYY-MM-DD renders as M/D (shared by the axis ticks
// and the tables; the prototype's same shape).
function trMd(s) {
  var p = String(s).split("-");
  if (p.length !== 3) return s;
  var m = parseInt(p[1], 10);
  var d = parseInt(p[2], 10);
  if (!isFinite(m) || !isFinite(d)) return s;
  return m + "/" + d;
}
function trIsDate(s) {
  return typeof s === "string" && /^\\d{4}-\\d{2}-\\d{2}$/.test(s);
}
// 响应形状校验（fail-closed）：响应虽来自本机服务端，源头是本地文件，仍按不可信校验——days 是认得出的三档、
// cards 恰五张且键序固定、spark 逐项 null 或有限数、daily / failures 每行日期是 YYYY-MM-DD、计数都是有限数。
// 形状不对整页进空状态的失败原因，不给画一半的图。 / The response shape check (fail-closed): the response comes
// from the local server but its source is local files, so it is validated as untrusted — days among the three
// recognized ranges, exactly five cards with keys in the fixed order, each spark entry null or a finite number,
// and every daily / failures row carrying a YYYY-MM-DD date and finite counts. A broken shape lands whole in the
// empty state's failure reason, never as a half-drawn figure.
function trOk(data) {
  if (data === null || typeof data !== "object") return false;
  if (data.days !== 7 && data.days !== 30 && data.days !== 90) return false;
  var keys = ["merged", "cycle", "firstPass", "interventions", "revert"];
  if (!Array.isArray(data.cards) || data.cards.length !== keys.length) return false;
  var i, j, k;
  for (i = 0; i < keys.length; i++) {
    var c = data.cards[i];
    if (c === null || typeof c !== "object" || c.key !== keys[i]) return false;
    if (!Array.isArray(c.spark)) return false;
    for (j = 0; j < c.spark.length; j++) {
      var sv = c.spark[j];
      if (sv !== null && (typeof sv !== "number" || !isFinite(sv))) return false;
    }
  }
  if (!Array.isArray(data.daily)) return false;
  for (i = 0; i < data.daily.length; i++) {
    var d = data.daily[i];
    if (d === null || typeof d !== "object" || !trIsDate(d.date)) return false;
    if (typeof d.merged !== "number" || !isFinite(d.merged) || typeof d.failures !== "number" || !isFinite(d.failures)) return false;
  }
  if (!Array.isArray(data.failures)) return false;
  var cats = ["gate", "review", "limit", "transient", "other"];
  for (i = 0; i < data.failures.length; i++) {
    var w = data.failures[i];
    if (w === null || typeof w !== "object" || !trIsDate(w.week)) return false;
    for (k = 0; k < cats.length; k++) {
      var cv = w[cats[k]];
      if (typeof cv !== "number" || !isFinite(cv)) return false;
    }
  }
  return true;
}
// 有没有数据不能看 cards 的值（没数据时也是 0 或 null）：每日折线全为 0 或 daily 为空（兜底返回）都算没有。
// / Whether there is data can't read the cards' values (with no data they still read 0 or null): an all-zero
// polyline or an empty daily (the fallback response) both count as none.
function trHasData(data) {
  if (!Array.isArray(data.daily) || data.daily.length === 0) return false;
  for (var i = 0; i < data.daily.length; i++) {
    var d = data.daily[i];
    if (d !== null && typeof d === "object") {
      if ((typeof d.merged === "number" && d.merged > 0) || (typeof d.failures === "number" && d.failures > 0)) return true;
    }
  }
  return false;
}
// 值与单位按卡片键格式化：cycle 页面格式化成时长（毫秒进、小时 / 分 / 秒出，§7）、firstPass 与 revert 转
// 百分比、两个计数各带语言的单位；null 或非有限数一律「—」。 / Value and unit format per card key: cycle becomes
// a duration on the page (ms in, hours / minutes / seconds out, §7), firstPass and revert percentages, the two
// counts carry each language's unit; null or a non-finite number always reads "—".
function trValue(L, key, v) {
  if (typeof v !== "number" || !isFinite(v)) return { text: "—", unit: "" };
  if (key === "cycle") {
    if (v >= 3600000) return { text: String(Math.round((v / 3600000) * 10) / 10), unit: UNITS.h };
    if (v >= 60000) return { text: String(Math.round(v / 60000)), unit: UNITS.m };
    return { text: String(Math.round(v / 1000)), unit: UNITS.s };
  }
  if (key === "firstPass" || key === "revert") return { text: String(Math.round(v * 100)), unit: L.pct };
  if (key === "interventions") return { text: String(Math.round(v)), unit: L.issues };
  return { text: String(Math.round(v)), unit: L.count };
}
// 差值的绝对值按卡片自己的单位格式化（计数差 / 比率百分点差 / 时长差），不带符号——完整句的 {v} 也用它。
// / A diff's absolute value formatted in the card's own unit (a count / percentage-point / duration diff),
// unsigned — the full sentence's {v} reuses it.
function trAmount(L, key, d) {
  var f = trValue(L, key, Math.abs(d));
  // 两个比率相减是百分点差，不套「%」（「+5 %」读着像相对涨了 5%）。 / Two ratios subtracted give a
  // percentage-point diff, never "%" ("+5 %" reads like a relative 5% rise).
  if (key === "firstPass" || key === "revert") f.unit = L.pt;
  if (f.unit === "") return f.text;
  return f.text + " " + f.unit;
}
// 环比数值 = 当前窗口 − 前一窗口，带符号（+ 涨 / − 跌，#1112：箭头跟这个正负走）；任一侧取不到返回 null，
// 持平返回「—」由 trCard 写（完整句里是「持平」）。 / The delta reads current window minus previous with its
// sign (+ up / − down, #1112: the arrow follows this sign); either side unknown returns null, a tie returns
// "—" for trCard to write (the full sentence reads it as "unchanged").
function trDeltaText(L, key, v, prev) {
  if (typeof v !== "number" || !isFinite(v) || typeof prev !== "number" || !isFinite(prev)) return null;
  var d = v - prev;
  if (d === 0) return "—";
  return (d > 0 ? "+" : "−") + trAmount(L, key, d);
}
// 环比的完整句：较前 N 天 方向 数值，再接好坏（如「较前 7 天减少 347 个，变好」）；持平无数值（模板里的
// 尾空格剪掉），好坏取不到就只说到方向。 / The delta's full sentence: vs previous N days direction amount,
// then the verdict (e.g. "down 347, better"); tied carries no amount (the template's trailing space is cut),
// and with no verdict the sentence stops at the direction.
function trSentence(L, days, dir, amount, verdict) {
  var s = L.full.split("{n}").join(String(days)).split("{dir}").join(dir).split("{v}").join(amount);
  if (s.charAt(s.length - 1) === " ") s = s.slice(0, -1);
  if (verdict) s += L.fullVerdict.split("{verdict}").join(verdict);
  return s;
}
// 96×32 迷你走势线（§5，无坐标轴、装饰性 aria-hidden）：非空值按 min/max 归一，null 断开不画，值全取不到
// 就只有空 svg。 / The 96×32 sparkline (§5, no axes, decorative aria-hidden): non-null values normalized by
// min/max, nulls break the line, all values unusable leaves just the empty svg.
function trSpark(vals) {
  var W = 96, H = 32;
  var svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", "spark");
  svg.setAttribute("viewBox", "0 0 96 32");
  svg.setAttribute("width", "96");
  svg.setAttribute("height", "32");
  svg.setAttribute("aria-hidden", "true");
  var ys = [], min = Infinity, max = -Infinity;
  var i;
  for (i = 0; i < vals.length; i++) {
    var v = typeof vals[i] === "number" && isFinite(vals[i]) ? vals[i] : null;
    ys.push(v);
    if (v !== null) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  var n = ys.length;
  if (n === 0) return svg;
  var span = max - min;
  if (!(span > 0)) {
    min -= 1;
    max += 1;
    span = max - min;
  }
  var X = function (ix) { return n === 1 ? W / 2 : 2 + (ix / (n - 1)) * (W - 4); };
  var Y = function (v2) { return H - 4 - ((v2 - min) / span) * (H - 8); };
  var cur = null;
  // 一段只有孤立单点（两侧都是 null 断开）时画 r=1.5 的小圆点，不把点丢掉；两点以上照旧折线。
  // / A run holding a lone isolated point (null breaks on both sides) draws a small dot at r=1.5 instead of
  // dropping it; two points or more still go through the polyline.
  var flush = function () {
    if (cur !== null && cur.length === 1) {
      var xy = cur[0].split(",");
      var dot = document.createElementNS(SVGNS, "circle");
      dot.setAttribute("cx", xy[0]);
      dot.setAttribute("cy", xy[1]);
      dot.setAttribute("r", "1.5");
      svg.appendChild(dot);
    } else if (cur !== null && cur.length > 1) {
      var pl = document.createElementNS(SVGNS, "polyline");
      pl.setAttribute("points", cur.join(" "));
      svg.appendChild(pl);
    }
    cur = null;
  };
  for (i = 0; i < n; i++) {
    if (ys[i] === null) flush();
    else {
      if (cur === null) cur = [];
      cur.push(X(i).toFixed(1) + "," + Y(ys[i]).toFixed(1));
    }
  }
  flush();
  return svg;
}
// 一张指标卡：值与单位（null 写「—」）、环比（#1112：箭头跟数值的正负——涨 i-up、跌 i-down、持平写「—」；
// 颜色才看好坏——变好 trend-up 绿、变差 trend-down 红、持平或取不到 trend-flat 中性；完整句进 title 与
// aria-label，好坏不只靠颜色传达；前窗没有可比数据时只写「无前期数据」，#1156）、迷你走势线。
// / One metric card: value and unit (null reads "—"), the delta
// (#1112: the arrow follows the amount's sign — up i-up, down i-down, tied reads "—"; the color reads good/bad —
// better in green trend-up, worse in red trend-down, tied or unknown in neutral trend-flat; the full sentence
// goes into title and aria-label, so good/bad never rides on color alone; with nothing comparable in the
// previous window it reads only "no prior data", #1156), the sparkline.
function trCard(L, c, days) {
  var key = c.key;
  var val = trValue(L, key, c.value);
  document.getElementById("tr-val-" + key).textContent = val.text;
  document.getElementById("tr-unit-" + key).textContent = val.unit;
  var de = document.getElementById("tr-delta-" + key);
  de.textContent = "";
  de.className = "kpi-delta";
  de.removeAttribute("title");
  de.removeAttribute("aria-label");
  var dtext = trDeltaText(L, key, c.value, c.prev);
  if (dtext !== null) {
    var d = c.value - c.prev;
    // 箭头跟着正负走（同一行只说一个意思），持平没有图标 symbol、直接写文本。 / The arrow follows the sign
    // (one meaning per line); tied has no icon symbol, the text stands in.
    if (d > 0) de.appendChild(icon("i-up"));
    else if (d < 0) de.appendChild(icon("i-down"));
    else de.appendChild(document.createTextNode(dtext));
    var cls = "kpi-delta trend-flat";
    if (c.better === true) cls = "kpi-delta trend-up";
    else if (c.better === false) cls = "kpi-delta trend-down";
    de.className = cls;
    if (c.better === true || c.better === false) {
      // 颜色读屏听不到：sr-only 的「变好 / 变差」保留；持平或取不到没有好坏可说，就不加。
      // / Color is silent to screen readers: the sr-only "better / worse" word stays; tied or unknown has no
      // verdict to speak, so none is added.
      var sr = document.createElement("span");
      sr.className = "sr-only";
      sr.textContent = c.better ? L.better : L.worse;
      de.appendChild(sr);
    }
    var tail = " " + L.ctx.split("{n}").join(String(days));
    if (d !== 0) tail = " " + dtext + tail;
    de.appendChild(document.createTextNode(tail));
    // 完整句（方向 + 数值 + 好坏）写进 title 与 aria-label。 / The full sentence (direction + amount +
    // verdict) goes into title and aria-label.
    var dir = L.dirFlat;
    var amount = "";
    if (d > 0) {
      dir = L.dirUp;
      amount = trAmount(L, key, d);
    } else if (d < 0) {
      dir = L.dirDown;
      amount = trAmount(L, key, d);
    }
    var verdict = "";
    if (c.better === true) verdict = L.better;
    else if (c.better === false) verdict = L.worse;
    var sentence = trSentence(L, days, dir, amount, verdict);
    de.setAttribute("title", sentence);
    de.setAttribute("aria-label", sentence);
  } else if (typeof c.value === "number" && isFinite(c.value) && !(typeof c.prev === "number" && isFinite(c.prev))) {
    // 前窗没有可比数据（#1156）：环比行只写「无前期数据」——class 保持中性 kpi-delta，不带箭头、
    // 不带好坏色与 sr-only 方向，这句话也进 title 与 aria-label；value 也取不到时整行照旧留空。
    // / Nothing comparable in the previous window (#1156): the delta row reads only "no prior data" — the
    // class stays the neutral kpi-delta, no arrow, no good/bad color or sr-only direction, and the same words
    // go into title and aria-label; with the value unknown too the row still empties as before.
    de.textContent = L.noprev;
    de.setAttribute("title", L.noprev);
    de.setAttribute("aria-label", L.noprev);
  }
  var host = document.getElementById("tr-spark-" + key);
  host.textContent = "";
  host.appendChild(trSpark(c.spark));
}
// 每日折线（§5）：第一条合并的 PR 实线（--chart-1）、第二条异常事件虚线（--chart-4），末端各加圆点；纵轴
// 5 条网格线（含 0 与最大刻度）、左侧刻度值；横轴约 6 个日期刻度，间隔按图内可用宽取，与右侧离得太近的
// 刻度往左丢、最后一天保留且不与前一标签重叠（#1294）。整图 role="img" + aria-label，数据表在下。
// 宽按容器实际宽出图（#1046 的同一口径：藏着时 clientWidth 0 退 760，显示后 ResizeObserver 按真宽补画）。
// / The daily polyline (§5): merged PRs solid in --chart-1, anomalies dashed in --chart-4, a dot at each line's
// end; five horizontal gridlines (0 through the max tick) with their values at the left; about six date ticks
// across, spaced by the chart's inner width — ticks too close to the one on their right drop leftward, the last
// day stays and never overlaps the label before it (#1294). The whole figure carries role="img" + an aria-label,
// its data table sits below. Width draws at the container's real width (#1046's same rule: a hidden host has
// clientWidth 0 and falls back to 760, with the ResizeObserver catching up at the real width once shown).
// 纵轴 5 个刻度（#1034 浏览器验收第 7 项）：步长取整数 ceil(max/4)（至少 1），刻度 0、s、2s、3s、4s 两两不同，
// 最大值小（2、3）时也不会取整后重复成两条叠在一起的线；顶刻度 4s 不小于数据最大值。 / The five y ticks (#1034
// browser check item 7): an integer step ceil(max/4) (at least 1) gives 0, s, 2s, 3s, 4s, all distinct — a small
// max (2, 3) no longer rounds two ticks onto the same line — and the top tick 4s is never below the data max.
// 图内可用宽（chartW）夹下限 0（#1291）：容器不到 56px 时横轴坐标也不反向。 / The chart's inner width
// (chartW) is floored at 0 (#1291): even with the container under 56px the x axis never flips.
function trTicks(max) {
  var s = Math.max(1, Math.ceil(max / 4));
  return [0, s, 2 * s, 3 * s, 4 * s];
}
function trDailyChart(L, days, daily, W) {
  if (!(W > 0)) W = 760;
  var H = 220, PL = 42, PR = 14, PT = 12, PB = 26;
  var svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", "trend-chart");
  svg.setAttribute("viewBox", "0 0 " + String(W) + " " + String(H));
  svg.setAttribute("width", String(W));
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", L.dailyAria.split("{n}").join(String(days)));
  var n = daily.length;
  if (n === 0) return svg;
  var max = 0;
  var i;
  for (i = 0; i < n; i++) {
    if (daily[i].merged > max) max = daily[i].merged;
    if (daily[i].failures > max) max = daily[i].failures;
  }
  var ticks = trTicks(max);
  max = ticks[4];
  var chartW = Math.max(0, W - PL - PR);
  var chartH = H - PT - PB;
  var X = function (ix) { return PL + (n === 1 ? chartW / 2 : (ix / (n - 1)) * chartW); };
  var Y = function (v) { return PT + (1 - v / max) * chartH; };
  for (i = 0; i < ticks.length; i++) {
    var v = ticks[i];
    var ln = document.createElementNS(SVGNS, "line");
    ln.setAttribute("x1", String(PL));
    ln.setAttribute("x2", String(W - PR));
    ln.setAttribute("y1", Y(v).toFixed(1));
    ln.setAttribute("y2", Y(v).toFixed(1));
    ln.setAttribute("class", "chart-grid");
    svg.appendChild(ln);
    var tv = document.createElementNS(SVGNS, "text");
    tv.setAttribute("x", String(PL - 6));
    tv.setAttribute("y", (Y(v) + 4).toFixed(1));
    tv.setAttribute("text-anchor", "end");
    tv.setAttribute("class", "chart-axis");
    tv.textContent = String(v);
    svg.appendChild(tv);
  }
  // x 轴刻度（#1294）：间隔按图内可用宽取——相邻刻度中点至少差 MINGAP；末标签 anchor=end 朝左伸一个标签
  // 宽、前一个中点标签朝左伸半宽，两标签中点至少要差 52.5px，MINGAP 取 56 留余量。最后一天强制保留，
  // 从右往左把与右侧已留标签离得太近的刻度丢掉；宽屏时按天数的间隔起作用、序列不变。
  // / X ticks (#1294): the interval follows the chart's inner width — adjacent tick centers differ by at least
  // MINGAP; the end-anchored last label extends a full label width left and the previous middle label half of
  // one, so the centers need 52.5px apart and MINGAP takes 56 for margin. The last day always stays; ticks too
  // close to the kept label on their right are dropped scanning right to left; on wide screens the per-day
  // count still sets the step and the sequence is unchanged.
  var MINGAP = 56;
  var byWidth = chartW > 0 ? Math.ceil((MINGAP * (n - 1)) / chartW) : 1;
  var step = Math.max(1, Math.ceil(n / 6), byWidth);
  var sel = [];
  for (i = 0; i < n; i++) {
    if (i % step === 0 || i === n - 1) sel.push(i);
  }
  var keep = [];
  var lastX = null;
  for (i = sel.length - 1; i >= 0; i--) {
    var sx = X(sel[i]);
    if (lastX !== null && lastX - sx < MINGAP) continue;
    lastX = sx;
    keep.push(sel[i]);
  }
  for (i = keep.length - 1; i >= 0; i--) {
    var idx = keep[i];
    var xl = document.createElementNS(SVGNS, "text");
    xl.setAttribute("x", X(idx).toFixed(1));
    xl.setAttribute("y", String(H - 8));
    var anchor;
    if (idx === 0) anchor = "start";
    else if (idx === n - 1) anchor = "end";
    else anchor = "middle";
    xl.setAttribute("text-anchor", anchor);
    xl.setAttribute("class", "chart-axis");
    xl.textContent = trMd(daily[idx].date);
    svg.appendChild(xl);
  }
  var lines = [["merged", null], ["failures", "5 3"]];
  for (i = 0; i < lines.length; i++) {
    var dstr = "";
    for (var j = 0; j < n; j++) dstr += (j === 0 ? "M" : " L") + X(j).toFixed(1) + " " + Y(daily[j][lines[i][0]]).toFixed(1);
    var p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", dstr);
    p.setAttribute("class", "chart-line");
    p.setAttribute("stroke", i === 0 ? "var(--chart-1)" : "var(--chart-4)");
    if (lines[i][1] !== null) p.setAttribute("stroke-dasharray", lines[i][1]);
    svg.appendChild(p);
    var dot = document.createElementNS(SVGNS, "circle");
    dot.setAttribute("cx", X(n - 1).toFixed(1));
    dot.setAttribute("cy", Y(daily[n - 1][lines[i][0]]).toFixed(1));
    dot.setAttribute("r", "3.5");
    dot.setAttribute("fill", i === 0 ? "var(--chart-1)" : "var(--chart-4)");
    svg.appendChild(dot);
  }
  return svg;
}
// 图下一句结论（§5）：全窗口各类合计里占比最高的类别写进句子，并列取固定顺序里靠前的；整个窗口没有任何
// 失败就不写。 / The verdict under the figure (§5): the category with the largest share of the window's totals
// fills the sentence, ties go to the earlier one in the fixed order; no failure anywhere in the window, no
// sentence.
function trVerdict(L, weeks) {
  var note = document.getElementById("tr-fail-note");
  var cats = ["gate", "review", "limit", "transient", "other"];
  var totals = [0, 0, 0, 0, 0];
  var all = 0;
  var i, k;
  for (i = 0; i < weeks.length; i++) {
    for (k = 0; k < cats.length; k++) {
      var v = weeks[i][cats[k]];
      if (typeof v === "number" && isFinite(v) && v > 0) {
        totals[k] += v;
        all += v;
      }
    }
  }
  if (!(all > 0)) {
    note.hidden = true;
    note.textContent = "";
    return;
  }
  var best = 0;
  for (i = 1; i < cats.length; i++) {
    if (totals[i] > totals[best]) best = i;
  }
  note.textContent = L.verdict.split("{c}").join(L.cats[cats[best]]).split("{p}").join(String(Math.round((totals[best] / all) * 100)));
  note.hidden = false;
}
// 失败原因（§5）：按周一行横向堆叠条，分类固定顺序 门槛 / 审查 / 限额 / 断连 / 其他，颜色 --chart-1…5；
// 条长按各行的总数与全图最大总数等比，行尾写总数；不满一周的行在周标签后注明。整图 role="img" +
// aria-label，数据表在下。宽与每日折线同口径：容器实际宽，拿不到退 760（#1046）。图内可用宽（chartW）
// 夹下限 0（#1291）：容器不到 182px（还没布局完是 0、超窄屏）时不减成负数，条画不下就画不下。
// / Failure causes (§5): one stacked horizontal bar per week, categories in the fixed order gate / review /
// limit / transient / other in --chart-1…5; segment widths scale by the row's total against the figure's
// largest total, the row's total at its end, and a partial week is noted after its label. The whole figure
// carries role="img" + an aria-label, its data table sits below. Width follows the daily polyline's rule: the
// container's real width, falling back to 760 when unavailable (#1046). The chart's inner width (chartW) is
// floored at 0 (#1291): with the container under 182px (still 0 mid-layout, or a very narrow screen) it never
// goes negative — a segment that doesn't fit just doesn't draw.
function trFailChart(L, weeks, W) {
  if (!(W > 0)) W = 760;
  var ROW = 30, LW = 130, TW = 52;
  var svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", "stack-bar");
  svg.setAttribute("width", String(W));
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", L.failAria);
  if (weeks.length === 0) {
    svg.setAttribute("viewBox", "0 0 " + String(W) + " 6");
    return svg;
  }
  svg.setAttribute("viewBox", "0 0 " + String(W) + " " + String(weeks.length * ROW + 6));
  var cats = ["gate", "review", "limit", "transient", "other"];
  var maxTotal = 1;
  var totals = [];
  var i, k;
  for (i = 0; i < weeks.length; i++) {
    var t = 0;
    for (k = 0; k < cats.length; k++) t += weeks[i][cats[k]];
    totals.push(t);
    if (t > maxTotal) maxTotal = t;
  }
  var chartW = Math.max(0, W - LW - TW);
  for (i = 0; i < weeks.length; i++) {
    var y = i * ROW + 6;
    var lab = document.createElementNS(SVGNS, "text");
    lab.setAttribute("x", "0");
    lab.setAttribute("y", String(y + 14));
    lab.setAttribute("class", "chart-axis");
    lab.textContent = trMd(weeks[i].week) + (weeks[i].partial === true ? L.partial : "");
    svg.appendChild(lab);
    var x = LW;
    for (k = 0; k < cats.length; k++) {
      var v = weeks[i][cats[k]];
      if (!(v > 0)) continue;
      var w = (v / maxTotal) * chartW;
      var r = document.createElementNS(SVGNS, "rect");
      r.setAttribute("x", x.toFixed(1));
      r.setAttribute("y", String(y));
      r.setAttribute("width", w.toFixed(1));
      r.setAttribute("height", "18");
      r.setAttribute("fill", "var(--chart-" + String(k + 1) + ")");
      var title = document.createElementNS(SVGNS, "title");
      title.textContent = L.cats[cats[k]] + " " + String(v);
      r.appendChild(title);
      svg.appendChild(r);
      x += w;
    }
    var tot = document.createElementNS(SVGNS, "text");
    tot.setAttribute("x", String(W));
    tot.setAttribute("y", String(y + 14));
    tot.setAttribute("text-anchor", "end");
    tot.setAttribute("class", "chart-axis");
    tot.textContent = String(totals[i]);
    svg.appendChild(tot);
  }
  return svg;
}
// 空状态两种进法：接口失败或形状不对（数据拿不到）与真没数据（原因带窗口天数）。 / The empty state's two
// entries: the endpoint failing or a broken shape (data unavailable) versus genuinely no data (the reason
// carries the window's days).
// 每日卡的卡头（含 7 / 30 / 90 分段控件）留着、只藏图表主体：没数据或拉取失败时还能换个范围再看（#1034 浏览器
// 验收第 12 项）。 / The daily card's head (with the 7 / 30 / 90 control) stays and only its body hides: with no data
// or a failed fetch another range can still be picked (#1034 browser check item 12).
function trEmpty(L, fail, days) {
  document.getElementById("tr-kpis").hidden = true;
  document.getElementById("tr-daily-card").hidden = false;
  document.getElementById("tr-daily-body").hidden = true;
  document.getElementById("tr-fail-card").hidden = true;
  document.getElementById("tr-empty").hidden = false;
  document.getElementById("tr-empty-title").textContent = fail ? L.titleFail : L.titleNone;
  document.getElementById("tr-empty-why").textContent = fail ? L.emptyFail : L.emptyNone.split("{n}").join(String(days));
}
// 加载态（#1095）：两张图的 card-body 标 aria-busy 并加降透明度类，role=status 的「加载中…」提示从隐藏
// span 取文案；on=false 全部还原（旧图在被顶掉时也绝不提前清，见 loadTrends 的序号守卫）。
// / The loading state (#1095): both figures' card-body get aria-busy and the dimming class, and the
// role=status "loading" note reads its copy from a hidden span; on=false restores everything (a displaced
// response never clears early — see loadTrends's sequence guard).
function trBusy(on) {
  var bodies = document.querySelectorAll("#tr-daily-body, #tr-fail-card .card-body");
  for (var i = 0; i < bodies.length; i++) {
    bodies[i].setAttribute("aria-busy", on ? "true" : "false");
    bodies[i].setAttribute("class", on ? "card-body tr-busy" : "card-body");
  }
  var note = document.getElementById("tr-loading-note");
  if (on) {
    note.textContent = trLabels().loading;
    note.hidden = false;
  } else {
    note.hidden = true;
    note.textContent = "";
  }
}
function loadTrends(days) {
  if (days !== 7 && days !== 30 && days !== 90) return;
  trendsDays = days;
  var btns = document.querySelectorAll("#tr-range button");
  for (var i = 0; i < btns.length; i++) {
    var on = btns[i].getAttribute("data-days") === String(days) ? "true" : "false";
    btns[i].setAttribute("aria-checked", on);
    btns[i].setAttribute("tabindex", on === "true" ? "0" : "-1");
  }
  // 递增序号 + 可见路由双守卫：离开趋势页后到的响应、切档后被顶掉的响应都不画。 / The rising sequence plus the
  // visible-route guard together: a response arriving after leaving the page, or one displaced by a range
  // switch, never draws.
  var seq = ++trendsSeq;
  trBusy(true);
  var t0 = performance.now();
  fetch("/api/trends?days=" + String(days)).then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (data) {
    if (seq !== trendsSeq || visibleRoute !== "route-trends") return;
    if (data === null || typeof data !== "object" || !trOk(data) || data.days !== days) {
      trEmpty(trLabels(), true, days);
      return;
    }
    renderTrends(data, days, t0);
  }).then(function () {
    // 加载态在本请求仍持有序号时清（守卫因离开路由而 return 的也算自己的响应）；被顶掉的旧响应不清，
    // 不然会把新请求刚点亮的加载态灭掉。 / The loading state clears while this request still owns the
    // sequence (a guard return because the route was left is still its own response); a displaced response
    // never clears, or it would snuff out the loading state the newer request just lit.
    if (seq === trendsSeq) trBusy(false);
  }).catch(function () {
    if (seq !== trendsSeq || visibleRoute !== "route-trends") return;
    trEmpty(trLabels(), true, days);
    trBusy(false);
  });
}
// 工厂页（#1322，§5）：进 #/factory 拉一次 GET /api/factory（数据层 factoryFor 在服务端算好，#1321，本页只画
// 不判，ADR 0018 / 0020）。null 与非有限数画 —（0 是合法值画 0）；比率四舍五入到百分比；错误卡只画错误说明；
// 待审 / 卡住两格与卡住票列表来自工厂快照 board-forge.json（#1380）——新鲜才画数，缺失 / 损坏 / 过期时数据层给
// null、页面画 —（不冒充 0），过期的卡另标数据时间；页面不判新鲜，只照数据层给的画。递增序号 + 可见路由双守卫：
// 离开 #/factory 后到的响应不画，fetch 失败进失败行、不抛。 / The factory page (#1322, §5): entering #/factory
// fetches GET /api/factory once (the data layer factoryFor computes it server-side, #1321, and this page only
// draws, never judges — ADR 0018 / 0020). null and non-finite draw — (0 is a legal value drawing 0); rates
// round to a percentage; an error card draws only its error note; the in-review / stuck cells and the stuck list
// come from the factory snapshot board-forge.json (#1380) — only a fresh snapshot yields numbers, and a missing /
// corrupt / stale one reads null in the data layer and draws — here (never posing as 0), a stale card adding its
// data time; the page never judges freshness, it draws what the data layer hands over. A rising sequence plus
// the visible-route guard: a response arriving after leaving #/factory never draws, and a fetch failure lands in
// the failure line without throwing.
function fcIsNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}
function fcNum(v) {
  return fcIsNum(v) ? String(v) : "—";
}
function fcPct(v) {
  return fcIsNum(v) ? Math.round(v * 100) + "%" : "—";
}
function fcOk(d) {
  // 形状判不过就整页进失败行，不给画一半：totals 三格（running / mergedToday 必须是有限数，revertRate 还可以
  // 是 null）加 projects 数组，每张卡至少要有字符串 name / path。待审 / 卡住的数、forgeIncomplete、stuckCards
  // 与 forgeAt（#1380）判得宽松——缺字段或类型不对只是画 — / 不画列表，不让整页进失败行。
  // / A shape that fails goes into the failure line wholesale, never half-drawn: the three totals cells
  // (running / mergedToday must be finite numbers, revertRate may also be null) plus the projects array, and
  // every card at least a string name / path. The review / stuck numbers, forgeIncomplete, stuckCards and
  // forgeAt (#1380) are judged loosely — a missing field or a wrong type only draws — / no list and never sends
  // the whole page into the failure line.
  if (!d || typeof d !== "object" || Array.isArray(d)) return false;
  if (!d.totals || typeof d.totals !== "object" || Array.isArray(d.totals)) return false;
  if (!Array.isArray(d.projects)) return false;
  if (!fcIsNum(d.totals.running) || !fcIsNum(d.totals.mergedToday)) return false;
  if (!fcIsNum(d.totals.revertRate) && d.totals.revertRate !== null) return false;
  var i;
  for (i = 0; i < d.projects.length; i++) {
    var p = d.projects[i];
    if (!p || typeof p !== "object" || typeof p.name !== "string" || typeof p.path !== "string") return false;
  }
  return true;
}
function fcCard(p) {
  var card = document.createElement("div");
  card.className = p.error ? "fc-card fc-card-err" : "fc-card";
  var nm = document.createElement("b");
  nm.className = "fc-card-name";
  nm.textContent = p.name;
  card.appendChild(nm);
  var ph = document.createElement("span");
  ph.className = "fc-card-path";
  ph.textContent = p.path;
  card.appendChild(ph);
  // 「当前项目 · 未登记」标记（#1408 / #1409）：数据层在当前项目（控制台所在仓库）没登记时给那张卡带 unregistered:true，
  // 这里只认严格的 true——缺键、字符串、数字都什么都不画（已登记的卡没有这个键）。标记画在路径下面，错误卡也画
  // （页面如实反映数据，ADR 0018 只画不判），只走 textContent（ADR 0020）。
  // / The "current project · not registered" tag (#1408 / #1409): the data layer flags the current project's card
  // (the console's own repository) with unregistered:true while it is not registered, and only a strict true
  // counts here — a missing key, a string or a number draws nothing (a registered card has no such key). The tag
  // sits under the path, on an error card too (the page mirrors the data, ADR 0018: it only draws), riding
  // textContent only (ADR 0020).
  if (p.unregistered === true) {
    var unreg = document.createElement("span");
    unreg.className = "fc-unreg";
    unreg.textContent = FC.unreg;
    card.appendChild(unreg);
  }
  if (p.error) {
    // 错误卡：只画错误说明（认识的码走隐藏 span 的映射，认不出的原样写——服务端文本，textContent 兜住）。
    // / An error card draws only its error note (a known code rides the hidden spans' mapping, an unknown
    // one written raw — server text, held by textContent).
    var en = document.createElement("span");
    en.className = "fc-card-errnote";
    en.textContent = FC.err[p.error] || String(p.error);
    card.appendChild(en);
    return card;
  }
  // 认不出的控制器状态退回「未在跑」（关着比开着保守）。 / An unknown controller state falls back to "not
  // running" (off is the conservative read).
  var ctl, ctlText;
  switch (p.controller) {
    case "online":
      ctl = CTRL.online;
      ctlText = FC.on;
      break;
    case "otherHost":
      ctl = CTRL.otherHost;
      ctlText = FC.other;
      break;
    default:
      ctl = CTRL.offline;
      ctlText = FC.off;
  }
  var badge = document.createElement("span");
  badge.className = "fc-ctl " + ctl.cls;
  badge.appendChild(icon(ctl.icon));
  var bt = document.createElement("span");
  bt.textContent = ctlText;
  badge.appendChild(bt);
  card.appendChild(badge);
  var grid = document.createElement("div");
  grid.className = "fc-grid";
  var cell = function (n, l) {
    var c = document.createElement("span");
    c.className = "fc-cell";
    var nEl = document.createElement("span");
    nEl.className = "fc-cell-n";
    nEl.textContent = n;
    var lEl = document.createElement("span");
    lEl.className = "fc-cell-l";
    lEl.textContent = l;
    c.appendChild(nEl);
    c.appendChild(lEl);
    return c;
  };
  grid.appendChild(cell(fcNum(p.counts && p.counts.running), FC.c.running));
  grid.appendChild(cell(fcNum(p.counts && p.counts.mergedToday), FC.c.merged));
  grid.appendChild(cell(fcNum(p.counts && p.counts.review), FC.c.review));
  grid.appendChild(cell(fcNum(p.counts && p.counts.stuck), FC.c.stuck));
  grid.appendChild(cell(fcPct(p.revertRate), FC.c.revert));
  card.appendChild(grid);
  // 过期（#1380）：快照文件读得出、只是过了新鲜窗——数据层把两项数收回 null、forgeAt 留着，这里说清这份 — 有多
  // 旧（同一天只出 HH:MM，跨天补 MM/DD，完整 ISO 放 title 悬停）。文件缺失或损坏时 forgeAt 是 null，没有时间可
  // 标，两格只画 —。 / Stale (#1380): the snapshot file reads but sits past the freshness window — the data layer
  // hands both numbers back as null and keeps forgeAt, so this line says how old that — is (HH:MM on the same
  // day, an MM/DD prefix across days, the full ISO on the hover title). With the file missing or corrupt forgeAt
  // is null: there is no instant to show and both cells draw — only.
  if (p.counts && p.counts.review === null && typeof p.forgeAt === "string" && p.forgeAt !== "") {
    var stale = document.createElement("span");
    stale.className = "fc-stale";
    stale.textContent = FC.asOf + " " + fmtShort(Date.parse(p.forgeAt), Date.now());
    stale.title = p.forgeAt;
    card.appendChild(stale);
  }
  // 卡住票（#1380）：数据层已经截到前 5 张、剥了控制字符、脱了敏、按码点截了长度，页面不再截、不再判，只用
  // textContent 画「#号 标题 · 原因」，没有原因写「原因未知」（ADR 0020）；三段之间的空格写在文字里、不靠外边距，
  // 复制出来和读屏念出来的都是同一句。stuckCards 是 null 表示没有数据（不能当成没卡住）、空数组表示真没有卡住，
  // 两种都不画列表；条目不是对象、议题号不是正整数、标题不是字符串的跳过。
  // / Stuck tickets (#1380): the data layer already capped the list at 5, stripped control characters, redacted
  // and clipped by code points — the page neither truncates nor judges again, only drawing "#no title · reason"
  // through textContent, "reason unknown" when there is none (ADR 0020); the spaces between the three parts sit
  // in the text itself, not in margins, so a copy and a screen reader get the same sentence. stuckCards null
  // means no data (it must never read as nothing stuck) and an empty array means nothing stuck; neither draws a
  // list. An entry that is not an object, lacks a positive-integer issue number or lacks a string title skips.
  if (Array.isArray(p.stuckCards) && p.stuckCards.length > 0) {
    var ul = document.createElement("ul");
    ul.className = "fc-stuck-list";
    var rows = 0;
    var i;
    for (i = 0; i < p.stuckCards.length; i++) {
      var row = p.stuckCards[i];
      if (!row || typeof row !== "object" || !Number.isSafeInteger(row.issue) || row.issue < 1 || typeof row.title !== "string") continue;
      var li = document.createElement("li");
      li.className = "fc-stuck-row";
      var noEl = document.createElement("span");
      noEl.className = "fc-stuck-no";
      noEl.textContent = "#" + String(row.issue) + " ";
      li.appendChild(noEl);
      var titleEl = document.createElement("span");
      titleEl.className = "fc-stuck-title";
      titleEl.textContent = row.title;
      li.appendChild(titleEl);
      var reasonEl = document.createElement("span");
      reasonEl.className = "fc-stuck-reason";
      reasonEl.textContent = " · " + (typeof row.reason === "string" && row.reason !== "" ? row.reason : FC.noReason);
      li.appendChild(reasonEl);
      ul.appendChild(li);
      rows++;
    }
    // 条目全是坏的就不留一个光杆标题。 / All-bad entries leave no bare heading behind.
    if (rows > 0) {
      var box = document.createElement("div");
      box.className = "fc-stuck";
      var head = document.createElement("span");
      head.className = "fc-stuck-h";
      head.textContent = FC.stuckList;
      box.appendChild(head);
      box.appendChild(ul);
      // 「还有 N 张」（#1382 追加）：卡住数是有限正整数、且大于实际画出的行数（跳过的坏条目不算）时，列表后补一行
      // muted 小字，不然「卡住 6」配 5 行看不出还有没列出来的；相等、null 或不是数时不加。只走 textContent。
      // / "N more" (#1382 follow-up): when the stuck count is a finite positive integer above the rows actually
      // drawn (skipped bad entries not counted), a muted line follows the list — otherwise "stuck 6" over 5 rows
      // hides the unlisted one; equal, null or non-numeric counts add nothing. textContent only.
      var stuckN = p.counts && p.counts.stuck;
      if (Number.isSafeInteger(stuckN) && stuckN > rows) {
        var more = document.createElement("span");
        more.className = "fc-stuck-more";
        more.textContent = FC.more.split("{n}").join(String(stuckN - rows));
        box.appendChild(more);
      }
      card.appendChild(box);
    }
  }
  // 「打开控制台」（#1382）：数据层在该项目的控制台在跑时给 consoleUrl（#1381），页面不信任这个服务端字符串，只认
  // 形状 ^http://127\.0\.0\.1:\d{1,5}/$（控制台只监听本机，ADR 0018）——其余一律不画链接、卡上别的照常。地址里没有
  // token，所以旁边提示用那个控制台终端里打印的链接登录；启动命令照旧保留在下面（链接打开的是没登录的页面，命令
  // 是另一条路）。href 只做属性赋值、文字只走 textContent（ADR 0020）；新标签页带 noopener noreferrer。
  // / "Open console" (#1382): the data layer hands over consoleUrl while that project's own console runs (#1381),
  // and the page never trusts that server string — only the shape ^http://127\.0\.0\.1:\d{1,5}/$ counts (the
  // console listens on loopback only, ADR 0018); anything else draws no link and the rest of the card stays as
  // is. The address carries no token, so the hint beside it says to sign in with the link printed in that
  // console's terminal; the launch command stays below (the link opens an unsigned-in page, the command is the
  // other way in). href is a plain property assignment and text rides textContent only (ADR 0020); the new tab
  // carries noopener noreferrer.
  if (typeof p.consoleUrl === "string" && /^http:\\/\\/127\\.0\\.0\\.1:\\d{1,5}\\/$/.test(p.consoleUrl)) {
    var open = document.createElement("a");
    open.className = "fc-card-open";
    open.href = p.consoleUrl;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    open.textContent = FC.open;
    card.appendChild(open);
    var openHint = document.createElement("span");
    openHint.className = "fc-card-open-hint";
    openHint.textContent = FC.openHint;
    card.appendChild(openHint);
  }
  var cmd = document.createElement("code");
  cmd.className = "fc-card-cmd";
  cmd.textContent = FC.cmd.split("{p}").join(p.path);
  card.appendChild(cmd);
  // 登记命令（#1409）：带标记的正常卡在启动命令下面再画一行可复制的 sandpipe projects add <卡的 path>。路径就是卡上的
  // path——数据层给的真实路径，已剥控制字符、按码点截到 200，整串响应也过了控制台脱敏，和上面启动命令同一口径；
  // 照 {p} 占位替换、只走 textContent，路径里的 < & 之类的字符只会是文字。错误卡在上面已经 return，登记一个不是
  // sandpipe 项目的目录没有意义，不给命令。
  // / The registration command (#1409): a flagged normal card draws one more copyable line under its launch
  // command, sandpipe projects add <the card's path>. The path is the card's own path — the real path from the
  // data layer, already stripped of control characters and clipped to 200 code points, with the whole response
  // passing the console's redaction too, the same terms as the launch command above; the {p} placeholder is
  // replaced and text rides textContent only, so a < or & inside a path is nothing but text. An error card has
  // already returned above — registering a non-sandpipe directory is pointless, so it gets no command.
  if (p.unregistered === true) {
    var reg = document.createElement("code");
    reg.className = "fc-reg-cmd";
    reg.textContent = FC.regCmd.split("{p}").join(p.path);
    card.appendChild(reg);
  }
  return card;
}
// 整页进失败行（形状判不过与 fetch 失败共用）：清掉上一次画的卡片与合计五格、藏起说明块与「不全」小标，只留
// 失败提示——不让旧数和失败提示同屏被当成新数（不画一半）。 / The whole page lands in the failure line (shared
// by a failed shape check and a failed fetch): the last render's cards and five totals clear, the note and the
// "incomplete" tag hide, leaving only the failure note — stale numbers never share the screen with it to be read
// as fresh (never half-drawn).
function fcFail() {
  document.getElementById("fc-cards").textContent = "";
  document.getElementById("fc-n-running").textContent = "—";
  document.getElementById("fc-n-merged").textContent = "—";
  document.getElementById("fc-n-revert").textContent = "—";
  document.getElementById("fc-n-review").textContent = "—";
  document.getElementById("fc-n-stuck").textContent = "—";
  document.getElementById("fc-incomplete").hidden = true;
  document.getElementById("fc-empty").hidden = true;
  var f = document.getElementById("fc-fail");
  f.hidden = false;
  f.textContent = FC.fail;
}
function renderFactory(data) {
  if (!fcOk(data)) {
    fcFail();
    return;
  }
  document.getElementById("fc-n-running").textContent = fcNum(data.totals.running);
  document.getElementById("fc-n-merged").textContent = fcNum(data.totals.mergedToday);
  document.getElementById("fc-n-revert").textContent = fcPct(data.totals.revertRate);
  // 合计的待审 / 卡住（#1380）：各好卡快照里数之和；没有一张好卡有数据时数据层给 null，画 — 不冒充 0。
  // 「不全」小标只在「有好卡缺数据（forgeIncomplete）且至少一格有数」时显——两格都是 — 就是所有好卡都没有文件，
  // 没有半个数可标。小标是骨架里的静态文字，这里只切显隐。
  // / The totals' in-review / stuck (#1380): the sum of the good cards' snapshot numbers; when no good card
  // carries data the data layer hands null and they draw —, never posing as 0. The "incomplete" tag shows only
  // when some good card lacks the data (forgeIncomplete) and at least one cell holds a number — both cells at —
  // means no good card has a file, so there is no partial number to flag. The tag is static text in the skeleton;
  // only its visibility toggles here.
  document.getElementById("fc-n-review").textContent = fcNum(data.totals.review);
  document.getElementById("fc-n-stuck").textContent = fcNum(data.totals.stuck);
  document.getElementById("fc-incomplete").hidden = !(data.totals.forgeIncomplete === true && (fcIsNum(data.totals.review) || fcIsNum(data.totals.stuck)));
  var wrap = document.getElementById("fc-cards");
  wrap.textContent = "";
  var i;
  for (i = 0; i < data.projects.length; i++) wrap.appendChild(fcCard(data.projects[i]));
  // 空登记与登记文件读不了共用说明块。空登记（#1409 起说明块和当前项目卡同屏）：标题一句、正文是一段说明——要加别的
  // 项目运行登记命令，只有一个项目不用登记、登记与否不影响流水线、登记信息只保存在本机；登记文件读不了：标题换文案、
  // 原因行放服务端给的可打印错误。两行都只走 textContent。
  // / An empty registry and an unreadable registry share the note block. Empty registry (since #1409 the note and
  // the current project's card share the screen): a one-line title and an explanatory body — run the
  // registration command to add another project, a single project needs no registration, registering never
  // affects the pipeline, the registry stays on this machine. Unreadable registry: the title swaps copy and the
  // reason line holds the server's printable error. Both lines ride textContent only.
  var empty = document.getElementById("fc-empty");
  empty.hidden = !(data.empty || data.error);
  document.getElementById("fc-empty-title").textContent = data.error ? FC.regfail : FC.emptyGuide;
  document.getElementById("fc-empty-why").textContent = data.error ? String(data.error) : FC.emptyNote;
  document.getElementById("fc-fail").hidden = true;
}
function loadFactory() {
  // 先清失败行与说明块（gone 响应被守卫丢弃时页面也停在干净状态）；序号在 fetch 前递增。 / The failure line
  // and the note clear first (a response the guard drops still leaves a clean page); the sequence rises before
  // the fetch.
  var seq = ++factorySeq;
  document.getElementById("fc-fail").hidden = true;
  document.getElementById("fc-empty").hidden = true;
  fetch("/api/factory").then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (data) {
    if (seq !== factorySeq || visibleRoute !== "route-factory") return;
    // 形状判不过（含 null——HTTP 非 200 也归到这）由 renderFactory 整页进失败行。 / A shape that fails the
    // check (including null — a non-200 lands here too) goes into the failure line wholesale via renderFactory.
    renderFactory(data);
  }).catch(function () {
    if (seq !== factorySeq || visibleRoute !== "route-factory") return;
    fcFail();
  });
}
// 分段控件的方向键（#1095）：radiogroup 声明了却没配键盘，左右键在三档间循环，焦点跟到新档（roving
// tabindex，非选中档 tabindex=-1）并按新档重拉；其余键不拦。 / The segmented control's arrow keys (#1095):
// the radiogroup was declared without any keyboard support — left / right cycle across the three ranges,
// focus follows the new segment (roving tabindex, unselected ones at -1) and the new range refetches; other
// keys pass through untouched.
function trRangeKey(e) {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
  e.preventDefault();
  var btns = document.querySelectorAll("#tr-range button");
  var cur = -1;
  for (var i = 0; i < btns.length; i++) {
    if (btns[i].getAttribute("aria-checked") === "true") {
      cur = i;
      break;
    }
  }
  if (cur < 0) return;
  var nb = btns[(cur + (e.key === "ArrowRight" ? 1 : btns.length - 1)) % btns.length];
  nb.focus();
  loadTrends(parseInt(nb.getAttribute("data-days"), 10));
}
// t0 是 loadTrends 在 fetch 前取的 performance.now()：空状态填完或两图与数据表都插入之后才算耗时写进
// data-render-ms（页面侧「1 秒出图」测量，从请求到出图）。ResizeObserver 重画传 null，不覆盖首帧测量值。
// / t0 is the performance.now() loadTrends took before the fetch: the elapsed time is taken and written to
// data-render-ms only once the empty state is filled or both figures and tables are inserted (the page-side
// "drawn within 1s" measurement, request to drawn). The ResizeObserver redraw passes null and never overwrites
// the first frame's measurement.
function renderTrends(data, days, t0) {
  var L = trLabels();
  var has = trHasData(data);
  document.getElementById("tr-kpis").hidden = !has;
  document.getElementById("tr-daily-card").hidden = false;
  document.getElementById("tr-daily-body").hidden = !has;
  document.getElementById("tr-fail-card").hidden = !has;
  document.getElementById("tr-empty").hidden = has;
  if (!has) {
    // 空状态标题与 trEmpty 共用一个元素，两条路径都必须写（失败分支会把标题写成「暂不可用」）。
    // / The empty state's title shares one element with trEmpty, so both paths must write it (the failure
    // branch flips it to "unavailable").
    document.getElementById("tr-empty-title").textContent = L.titleNone;
    document.getElementById("tr-empty-why").textContent = L.emptyNone.split("{n}").join(String(days));
    if (typeof t0 === "number") document.getElementById("route-trends").setAttribute("data-render-ms", String(Math.round(performance.now() - t0)));
    return;
  }
  var i;
  for (i = 0; i < data.cards.length; i++) trCard(L, data.cards[i], days);
  // 两图按容器实际宽出图（#1046 同口径），数据留底给 ResizeObserver 按新宽重画。 / Both figures draw at the
  // container's real width (#1046's same rule), and the data is kept so the ResizeObserver can redraw at the
  // new width.
  trCache = data;
  trCacheDays = days;
  // 每日折线 + 数据表（新在前）。 / The daily polyline + its table (newest first).
  var dh = document.getElementById("tr-daily-chart");
  dh.textContent = "";
  dh.appendChild(trDailyChart(L, days, data.daily, dh.clientWidth));
  var tb = document.getElementById("tr-daily-tbody");
  tb.textContent = "";
  head(tb, ["tr-h-date", "tr-h-merged", "tr-h-failures"]);
  for (i = data.daily.length - 1; i >= 0; i--) {
    row(tb, [{ text: trMd(data.daily[i].date) }, { text: String(data.daily[i].merged) }, { text: String(data.daily[i].failures) }]);
  }
  // 失败原因堆叠条、结论句与数据表。 / The failure-cause bars, the verdict sentence and the table.
  var fh = document.getElementById("tr-fail-chart");
  fh.textContent = "";
  fh.appendChild(trFailChart(L, data.failures, fh.clientWidth));
  trLastW = dh.clientWidth;
  trVerdict(L, data.failures);
  var ftb = document.getElementById("tr-fail-tbody");
  ftb.textContent = "";
  head(ftb, ["tr-h-week", "tr-cat-gate", "tr-cat-review", "tr-cat-limit", "tr-cat-transient", "tr-cat-other"]);
  var cats = ["gate", "review", "limit", "transient", "other"];
  for (i = 0; i < data.failures.length; i++) {
    var w = data.failures[i];
    var cs = [{ text: trMd(w.week) + (w.partial === true ? L.partial : "") }];
    for (var kk = 0; kk < cats.length; kk++) cs.push({ text: String(w[cats[kk]]) });
    row(ftb, cs);
  }
  if (typeof t0 === "number") document.getElementById("route-trends").setAttribute("data-render-ms", String(Math.round(performance.now() - t0)));
}
// 宽变窄变时按新宽重画两图（#1046 的同一套做法）：宽度没变（高度变化不算）或拿不到（趋势页还藏着，clientWidth
// 0）不动；没数据或不在趋势页也不动；没这个 API 的环境退回不重画——首帧已按当时宽画过。trLastW 由 renderTrends
// 维护，观察器自己的重画不再触发重画。
// Redraws both figures at the new width when it changes (#1046's same mechanism): an unchanged width (height-only
// changes don't count) or an unavailable one (the trends page still hidden, clientWidth 0) does nothing, and so do
// no-data or off-page states; without the API the fallback is no redraw — the first frame already drew at the
// width it had. trLastW is maintained by renderTrends so the observer's own redraws don't retrigger.
var trRO = null;
var trLastW = -1;
var trCache = null;
var trCacheDays = 30;
function trRedrawOnResize() {
  var host = document.getElementById("tr-daily-chart");
  if (host === null) return;
  var w = host.clientWidth;
  if (w === trLastW || !(w > 0)) return;
  if (visibleRoute !== "route-trends" || trCache === null) return;
  renderTrends(trCache, trCacheDays, null);
}
if (typeof ResizeObserver !== "undefined" && trRO === null) {
  trRO = new ResizeObserver(trRedrawOnResize);
  var trHost = document.getElementById("tr-daily-chart");
  if (trHost !== null) trRO.observe(trHost);
}
// 趋势页 7 / 30 / 90 分段控件：点哪档拉哪档（loadTrends 的序号守卫丢掉被顶掉的旧响应）。 / The trends page's
// 7 / 30 / 90 segmented control: clicking a range fetches it (loadTrends's sequence guard drops the displaced
// response).
(function () {
  var btns = document.querySelectorAll("#tr-range button");
  for (var i = 0; i < btns.length; i++) {
    btns[i].addEventListener("click", function () {
      loadTrends(parseInt(this.getAttribute("data-days"), 10));
    });
  }
  document.getElementById("tr-range").addEventListener("keydown", trRangeKey);
})();
// 建一个 16px 图标：use 的 href 全是页面里写死的 #i-* 常量，不拼任何数据。 / Builds a 16px icon: the use's href
// is always one of the page's own #i-* constants, no data is ever concatenated in.
function icon(name) {
  var NS = "http://www.w3.org/2000/svg";
  var svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "i");
  svg.setAttribute("aria-hidden", "true");
  var use = document.createElementNS(NS, "use");
  use.setAttribute("href", "#" + name);
  svg.appendChild(use);
  return svg;
}
// hash 路由：#/overview 等八个认得出的路由切主区并高亮导航；认不出的 hash 显示总览（不回写 URL，刷新后仍按
// 原 hash 判）。初始就调一次，刷新后停在原处。 / Hash routing: the eight recognized routes switch the main area
// and highlight the nav; an unknown hash shows the overview without rewriting the URL, so a refresh still judges
// by the original hash. Called once up front, which is what keeps a refresh on the same route.
function route() {
  // hash 为空（sandpipe ui 的链接 302 跳回 / 后）时补写 #/overview；用 replaceState 不多一条历史记录。 / With an
  // empty hash (after the sandpipe ui link's 302 back to /) fill in #/overview; replaceState adds no history entry.
  if (location.hash === "" || location.hash === "#") history.replaceState(null, "", "#/overview");
  var h = location.hash.replace(/^#\\/?/, "");
  // #/issue/<n>：issue/ 开头的 hash 都进议题页，1–9 位纯数字才当议题号，其余显示空状态；导航高亮挂「议题」。
  // #/issue/<n>: any issue/-prefixed hash enters the issue page — only 1–9 pure digits count as the number, the
  // rest shows the empty state; the nav highlights Issues.
  var seg = h.indexOf("issue/") === 0 ? h.slice(6) : null;
  var num = seg !== null && isIssueNum(seg) ? seg : "";
  var key = ROUTES.indexOf(h) >= 0 ? h : "overview";
  if (seg !== null) key = "issue";
  routedIssue = seg !== null && num !== "" ? num : null;
  visibleRoute = seg !== null ? "route-issue" : "route-" + key;
  ROUTES.forEach(function (r) {
    // 显隐和高亮是两个变量：#/issue/<n> 的 key 是 "issue"，不在 ROUTES 里，八个区块全隐藏、只剩议题区块
    // （#1023 验收：列表不再和详情一起显示）；导航仍按父路由高亮「议题」。 / Visibility and highlighting are
    // two variables: a #/issue/<n> hash has the key "issue", which is not in ROUTES, so all eight sections hide
    // and only the issue section shows (acceptance on #1023: the list no longer renders under the detail);
    // the nav still highlights Issues, the deep link's parent route.
    document.getElementById("route-" + r).hidden = r !== key;
    var hl = seg !== null ? r === "issues" : r === key;
    var a = document.querySelector(".nav a[data-route=\\"" + r + "\\"]");
    if (hl) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  // 进设置页拉一次名单数据（#1058）：离开再进会重拉，勾选与过期提示跟着最新状态走。 / Entering the settings
  // route fetches the list data once (#1058): leaving and returning refetches, so the ticks and the stale note
  // follow the latest state.
  if (key === "settings") loadSettings();
  // 进趋势页按当前档位拉一次（#1034）：离开再进重拉，图形与环比跟着最新数据走；档位留在 trendsDays。
  // Entering the trends route fetches once at the current range (#1034): leaving and returning refetches, so the
  // figures and deltas follow the latest data; the range stays in trendsDays.
  if (key === "trends") loadTrends(trendsDays);
  // 进工厂页按需拉一次全厂合计与登记项目卡（#1322）：照趋势页的按需拉取，序号 + 可见路由双守卫，离开再进重拉。
  // Entering the factory route fetches the factory totals and the registered-project cards once on demand
  // (#1322): the trends page's on-demand fetch with the sequence-plus-visible-route guard, refetching on
  // leave-and-return.
  if (key === "factory") loadFactory();
  // 进运行环境页按需拉一次沙箱与服务的容器清单（#1121）：不进 2 秒 SSE、服务端缓存 10 秒，离开再进重拉。
  // Entering the infra route fetches the sandbox / service container list once on demand (#1121): it never rides
  // the 2-second SSE, the server caches it for 10 seconds, and leaving and returning refetches.
  if (key === "infra") loadInfra();
  // 进运行环境页也拉一次 CI 卡（#1126）：同样按需、不进 2 秒 SSE（服务端缓存 60 秒），离开再进重拉；刷新按钮
  // 自己带 ?refresh=1。 / The infra route also fetches the CI card once (#1126): likewise on demand and never in
  // the 2-second SSE (the server caches 60 seconds), refetching on leave-and-return; the refresh button carries
  // its own ?refresh=1.
  if (key === "infra") loadInfraCi(false);
  // 进看板路由也拉一次 CI（#1305，验收标准 3）：与运行环境页同款按需拉取（服务端缓存 60 秒、不进 2 秒
  // SSE）。先把上一帧快照的待审 PR 集合 key 预记进 boardCiKey，紧接着的首帧 renderBoard 看到 key 没变就不
  // 双拉；冷进页面（还没有快照）boardCiKey 仍是 null，首帧会补一次拉取——服务端有 60 秒缓存，多这一次
  // 只是省不掉的缓存命中。 / The board route also fetches CI once (#1305, acceptance 3): the same on-demand
  // fetch as the infra page (60-second server cache, never the 2-second SSE). The last snapshot's review PR set
  // key pre-records into boardCiKey first, so the immediately following frame's renderBoard sees no change and
  // doesn't double-fetch; on a cold entry (no snapshot yet) boardCiKey stays null and the first frame adds one
  // fetch — the 60-second server cache makes that extra hit unavoidable, not wasteful.
  if (key === "board") {
    if (last !== null) boardCiKey = boardReviewKey(last.board && typeof last.board === "object" ? last.board.columns : {});
    loadBoardCi();
    // 规则卡（#1342）：进路由也拉一次（loadBoardRules 自己有守卫），刷新页面（重进路由）后配置变化跟着变。
    // / The rules card (#1342): fetched once on entering the route too (loadBoardRules guards itself), so a
    // config change follows on refreshing the page (re-entering the route).
    loadBoardRules();
  }
  // 进依赖图页用上一帧快照重画一次（#1157）：区块隐藏时画的节点量不出文字宽度（depsStateFit 不动），显出来后
  // 立刻重画才能把放不下的状态文字压到议题号右边，不用等下一帧 SSE。 / Entering the deps route redraws once off
  // the last snapshot (#1157): nodes drawn while the section was hidden can't measure text (depsStateFit leaves
  // them alone), so redrawing once visible squeezes an overlong state text right of the issue number without
  // waiting for the next SSE frame.
  if (key === "deps" && last !== null) renderDeps(last);
  document.getElementById("route-issue").hidden = seg === null;
  if (seg !== null) {
    renderIssue(num);
    // 进页面取一次时间线（fetchTimeline 内部有 routedIssue 守卫：离开路由后到的响应不写缓存、不画）。
    // Fetching the timeline once on entering (fetchTimeline guards on routedIssue: a response arriving after
    // leaving the route neither fills the cache nor draws).
    fetchTimeline(num);
  } else {
    // 离开议题页收起日志区、清掉轮询定时器（#1031）：留在后台的定时器每 2 秒白拉一次接口。
    // Leaving the issue page collapses the log area and clears the poll timer (#1031): a timer left behind
    // would hit the endpoint every 2 seconds for nothing.
    closeLog();
  }
}
window.addEventListener("hashchange", route);
// 首次加载 10 秒没收到快照：骨架换成错误说明；show() 里清掉。 / Ten seconds into the first load without a
// snapshot: the skeleton swaps to the error note; show() clears the timer.
var loadTimer = setTimeout(function () {
  document.getElementById("skeleton").hidden = true;
  document.getElementById("load-error").hidden = false;
}, 10000);
// 重绘前记下焦点行的键（焦点不在带键的行上就是 null）。 / Note the focused row's key before the redraw (null
// when the focus isn't on a keyed row).
function focusedRowKey() {
  var a = document.activeElement;
  return a && a.getAttribute ? a.getAttribute("data-row-key") : null;
}
// 重绘后在当前可见路由里按键相等找回那一行再 focus；找不到就不动。遍历 + getAttribute 比较，键（含不可信的
// 议题 / 交付号）不进 querySelector。选择器排除 [role=radio]：趋势页分段控件 roving 之后选中档也带
// tabindex=0，不是「行」。 / After the redraw, find the row with an equal key in the visible route and
// refocus it; leave things be if it's gone. Walk + getAttribute comparison: the key (untrusted numbers included)
// never enters querySelector. The selector skips [role=radio]: once the trends segmented control went roving,
// its selected segment carries tabindex=0 too and is not a "row".
function restoreRowFocus(key) {
  if (key === null) return;
  var root = document.getElementById(visibleRoute);
  if (!root) return;
  var rows = root.querySelectorAll("[tabindex=\\"0\\"]:not([role=radio])");
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].getAttribute("data-row-key") === key) {
      if (document.activeElement !== rows[i]) rows[i].focus();
      return;
    }
  }
}
// 按码点截断（代理对不劈开），超长补省略号；gateTail 尾行服务端已截到 2000，页面上再截到 120。 / Clips by
// code point (surrogate pairs never split), an ellipsis when truncated; gateTail's tail lines are clipped at
// 2000 server-side and again at 120 here.
function clipCp(s, n) {
  var cps = Array.from(String(s));
  return cps.length > n ? cps.slice(0, n).join("") + "…" : String(s);
}
// 运行环境页（#1113）的一个占用格子：状态行（图标 + 「运行中」，文字不只靠颜色）、议题号 + 标题（issueIndex
// 取，不可信文本只走 textContent，取不到显示 —）、阶段与已跑时长（elapsed）、gateTail 最后一行（clipCp 截
// 120）。可聚焦（focusRow），点击 / Enter 跳该议题的时间线（#/issue/<n>，议题号先过 isIssueNum，拼不出就不
// 绑跳转）。行键 infra:<议题号>，2 秒重绘后焦点按它找回同一格。
// / One occupied cell on the infra page (#1113): a state line (icon + "running" — text, never color alone), the
// issue number + title (via issueIndex, untrusted text only ever through textContent, "—" when unavailable), the
// phase and elapsed, and gateTail's last line (clipCp at 120). Focusable (focusRow); click / Enter jumps to that
// issue's timeline (#/issue/<n>, the number passing isIssueNum first — no jump bound when it doesn't). The row
// key infra:<issue> hands the focus back to the same cell after each 2-second redraw.
function infraBusyCell(r, snap, title) {
  var li = document.createElement("li");
  li.className = "slot slot-busy";
  var state = document.createElement("div");
  state.className = "slot-state";
  state.appendChild(icon("i-running"));
  state.appendChild(document.createTextNode(" " + INFRA.busy));
  li.appendChild(state);
  var head = document.createElement("div");
  head.className = "slot-head";
  var num = document.createElement("b");
  num.textContent = "#" + r.issue;
  head.appendChild(num);
  var ttl = document.createElement("span");
  ttl.className = "slot-title";
  ttl.textContent = title || "—";
  head.appendChild(ttl);
  li.appendChild(head);
  var meta = document.createElement("div");
  meta.className = "slot-meta";
  var phase = document.createElement("span");
  // 阶段名走泳道名映射（#1230）：不出原始键名，认不出的键归「其他阶段」。 / The phase name rides the
  // lane-name mapping (#1230): no raw key name, an unmapped key falls to "another stage".
  phase.textContent = INFRA.phase + " " + tlLaneName(tlLabels(), r.phase);
  meta.appendChild(phase);
  var el = document.createElement("span");
  el.textContent = INFRA.elapsed + " " + elapsed(r.startedAt, snap.at);
  // 已跑时长从交付开工算（startedAt 是交付开工时刻，#1158）：悬停说明口径，与沙箱表「从沙箱启动算」区分。
  // / The elapsed counts since the delivery started (startedAt is the delivery's start, #1158): the wording
  // rides the hover note, distinct from the sandbox table's "since the sandbox started".
  el.title = INFRA.busySince;
  meta.appendChild(el);
  li.appendChild(meta);
  var lines = r.gateTail || [];
  if (lines.length > 0) {
    var tail = document.createElement("p");
    tail.className = "slot-tail";
    tail.textContent = clipCp(lines[lines.length - 1], 120);
    li.appendChild(tail);
  }
  if (isIssueNum(r.issue)) {
    var jump = function () {
      location.hash = "#/issue/" + r.issue;
    };
    li.onclick = jump;
    focusRow(li, jump, "infra:" + r.issue);
  }
  return li;
}
// 运行环境页（#1155 评审决定）的一个非在跑格子：排队等门槛（占槽位、画在占用格之后）或等 CI（不占槽位，
// 画在最后）——判定在服务端（快照 infra.ciWaiting 与 slotState 字段，控制器写的槽位状态照读，页面不判）。
// 灰字（样式复用 slot-stale），状态行写 stateText（「排队等门槛」/「等 CI（不占空位）」）不写「运行中」；
// 议题号 + 标题与阶段、已跑时长照画，门槛日志尾不画——排队 / 等 CI 都还没在跑，摆尾行会看着像在跑。
// 可聚焦（focusRow），点击 / Enter 跳该议题的时间线，行键与占用格子同款。
// / A not-running cell on the infra page (#1155's review decision): queued for the gate (holds a slot, drawn right
// after the occupied cells) or waiting for CI (holds none, drawn last) — judged server-side (the snapshot's
// infra.ciWaiting and the slotState field, the controller-written slot states read verbatim; the page never
// judges). Muted gray (the slot-stale style reused), the state line reads stateText ("queued for the gate" /
// "waiting for CI (no slot)"), never "running"; the issue number + title and the phase / elapsed still draw, while
// the gate log's tail does not — neither one is running, and a tail would look like running. Focusable (focusRow);
// click / Enter jumps to that issue's timeline, the row key matching a busy cell's.
function infraHoldCell(r, snap, title, stateText) {
  var li = document.createElement("li");
  li.className = "slot slot-stale";
  var state = document.createElement("div");
  state.className = "slot-state";
  state.appendChild(icon("i-idle"));
  state.appendChild(document.createTextNode(" " + stateText));
  li.appendChild(state);
  var head = document.createElement("div");
  head.className = "slot-head";
  var num = document.createElement("b");
  num.textContent = "#" + r.issue;
  head.appendChild(num);
  var ttl = document.createElement("span");
  ttl.className = "slot-title";
  ttl.textContent = title || "—";
  head.appendChild(ttl);
  li.appendChild(head);
  var meta = document.createElement("div");
  meta.className = "slot-meta";
  var phase = document.createElement("span");
  // 阶段名走泳道名映射（#1230）：同占用格。 / The phase name rides the lane-name mapping (#1230), as in a busy
  // cell.
  phase.textContent = INFRA.phase + " " + tlLaneName(tlLabels(), r.phase);
  meta.appendChild(phase);
  var el = document.createElement("span");
  el.textContent = INFRA.elapsed + " " + elapsed(r.startedAt, snap.at);
  meta.appendChild(el);
  li.appendChild(meta);
  if (isIssueNum(r.issue)) {
    var jump = function () {
      location.hash = "#/issue/" + r.issue;
    };
    li.onclick = jump;
    focusRow(li, jump, "infra:" + r.issue);
  }
  return li;
}
// 运行环境页（#1138 加 #1161）的一个遗留记录格子：owner 记着已失效控制器的（staleReason restarted）与控制器
// 不在线且开始时间超过 24 小时的（old）交付记录——判定在服务端（快照的 stale 字段，isStaleRecord），页面不算
// 24 小时、不比对 owner。灰字一行按 staleReason 二选一：restarted 是「遗留 #n（控制器已重启）」，其余照旧
// 「上次记录 #n · 控制器不在线」（{n} 换成议题号，不可信文本只走 textContent），可聚焦（focusRow），点击 /
// Enter 跳该议题的时间线，行键与占用格子同款。
// / A leftover-record cell on the infra page (#1138 plus #1161): a delivery record whose owner names a defunct
// controller (staleReason "restarted") or one with the controller down and a start time over 24 hours old ("old")
// — the judgment is server-side (the snapshot's stale field, isStaleRecord), the page never computes the 24 hours
// or compares owners. One muted-gray line picked by staleReason: "restarted" reads "leftover #n (controller
// restarted)", anything else keeps "last record #n · controller offline" ({n} replaced with the issue number,
// untrusted text only ever through textContent). Focusable (focusRow); click / Enter jumps to that issue's
// timeline, the row key matching a busy cell's.
function infraStaleCell(r) {
  var li = document.createElement("li");
  li.className = "slot slot-stale";
  var state = document.createElement("div");
  state.className = "slot-state";
  state.appendChild(icon("i-idle"));
  var staleText = (r.staleReason === "restarted" ? INFRA.staleRestarted : INFRA.stale).split("{n}").join(String(r.issue));
  state.appendChild(document.createTextNode(" " + staleText));
  li.appendChild(state);
  if (isIssueNum(r.issue)) {
    var jump = function () {
      location.hash = "#/issue/" + r.issue;
    };
    li.onclick = jump;
    focusRow(li, jump, "infra:" + r.issue);
  }
  return li;
}
// 交付阶段键到固定六步的映射（#1303）：prep→1；implement / revise / fix→2；verify→3；review / re-review→4；
// gate / accept / pr→5；land / merge / rebase→6。认不出的键回 0，卡片显示「其他阶段」、不显示进度。自包含：
// 不碰 DOM、不调 label()，测试把函数源码抠出去执行；键查在普通对象字面上做，原型链上的键（constructor 等）
// 不是数字，一样回 0。 / The delivery phase key to the fixed six steps (#1303): prep→1; implement / revise /
// fix→2; verify→3; review / re-review→4; gate / accept / pr→5; land / merge / rebase→6. An unknown key returns
// 0 — the card shows the other-phase wording, no progress. Self-contained: no DOM, no label(); tests lift the
// source out and run it. The lookup runs on a plain object literal, so prototype-chain keys (constructor and
// friends) aren't numbers and return 0 all the same.
function boardStep(phase) {
  var s = { prep: 1, implement: 2, revise: 2, fix: 2, verify: 3, review: 4, "re-review": 4, gate: 5, accept: 5, pr: 5, land: 6, merge: 6, rebase: 6 };
  return typeof s[phase] === "number" ? s[phase] : 0;
}
// 步号到步名（BD.steps 下标 0–5），认不出的阶段归「其他阶段」。 / The step number to its name (BD.steps index
// 0–5), an unrecognized phase reading as the other-phase wording.
function boardStepName(phase) {
  var step = boardStep(phase);
  return step > 0 ? BD.steps[step - 1] : BD.other;
}
// 统计数字只认 ≥0 的数（快照 JSON 来的，读不到当 0，不给 undefined 拼进页面）。 / A counter reads only a ≥0
// number (it arrives via snapshot JSON; unreadable counts as 0, never stringifying undefined onto the page).
function boardCount(v) {
  return typeof v === "number" && v >= 0 ? String(Math.floor(v)) : "0";
}
// CI 档位（#1305，验收标准 1）：failed > 0 → fail；running + queued > 0 → run；passed > 0 → pass；全 0 →
// none。行缺失、带 unknown、或任何计数不是非负整数都回 unknown——fail-closed，绝不默认通过。自包含、不读
// 全局，测试把源码抠出去执行。 / The CI tier (#1305, acceptance 1): failed > 0 → fail; running + queued > 0 →
// run; passed > 0 → pass; all zero → none. A missing row, an unknown one, or any count that isn't a non-negative
// integer reads unknown — fail-closed, never a default pass. Self-contained, reads no globals; tests lift the
// source out and run it.
function boardCiTier(row) {
  if (!row || typeof row !== "object" || row.unknown) return "unknown";
  var keys = ["failed", "running", "queued", "passed"];
  for (var i = 0; i < keys.length; i++) {
    var v = row[keys[i]];
    if (typeof v !== "number" || !isFinite(v) || v < 0 || Math.floor(v) !== v) return "unknown";
  }
  if (row.failed > 0) return "fail";
  if (row.running + row.queued > 0) return "run";
  if (row.passed > 0) return "pass";
  return "none";
}
// 卡片类型（#1344）：把原始标签名映射成 bug|feature|design|perf|other——enhancement 与 feature 都算
// feature、performance 算 perf，不区分大小写，取第一个命中的，都没命中回 other。类型名来自 forge 返回的
// 标签，不可信，只做小写比较、绝不拼进 HTML（ADR 0020）。自包含，测试把源码抠出去执行。 / A card's type
// (#1344): map original label names to bug|feature|design|perf|other — enhancement and feature both count as
// feature, performance as perf, case-insensitive, the first hit wins, none hits reads other. Type names come
// from forge-returned labels, untrusted — only lowercased comparisons, never concatenated into HTML
// (ADR 0020). Self-contained; tests lift the source out and run it.
function boardType(labels) {
  var arr = Array.isArray(labels) ? labels : [];
  for (var i = 0; i < arr.length; i++) {
    var n = typeof arr[i] === "string" ? arr[i].toLowerCase() : "";
    if (n === "bug") return "bug";
    if (n === "enhancement" || n === "feature") return "feature";
    if (n === "design") return "design";
    if (n === "performance") return "perf";
  }
  return "other";
}
// 卡片类型名（#1344）：第一个命中已知类型名的原始标签（保留原样大小写），都没命中回空串——圆点照画（灰色
// 档）但不写名字（没有可写的已知类型名；decided 评论）。 / A card's type name (#1344): the first original
// label whose name hits a known type (original casing kept), none hits reads the empty string — the dot still
// draws (the gray tier) but carries no name (no known type name to write; the decided comment).
function boardTypeName(labels) {
  var arr = Array.isArray(labels) ? labels : [];
  for (var i = 0; i < arr.length; i++) {
    if (typeof arr[i] !== "string") continue;
    var n = arr[i].toLowerCase();
    if (n === "bug" || n === "enhancement" || n === "feature" || n === "design" || n === "performance") return arr[i];
  }
  return "";
}
// 外链平台（#1305，验收标准 1）：href 先过 safeUrl（只认 https:// 开头），路径以 /pull/<数字> 结尾回
// github、以 /-/merge_requests/<数字> 结尾回 gitlab（leave-action 的 prLink 固定形状），都不像回 null、
// 不画外链。平台从 prHref 的路径形状判断、不看 /api/infra/ci 的 kind——CI 关掉时 kind 是 off，但外链仍应
// 画出来（decided 评论）。自包含，测试把源码抠出去执行。数字逐位 charCodeAt 判（48–57）：整段脚本在模板
// 串里，反斜杠会被吃掉（\/ 变 /、\d 变 d），正则字面量在这里写不得。 / The external link's platform (#1305,
// acceptance 1): the href passes safeUrl first (https:// prefixes only); a path ending /pull/<number> reads
// github, one ending /-/merge_requests/<number> reads gitlab (leave-action's prLink fixed shape), anything else
// null and no link draws. The platform comes from the prHref path shape, never /api/infra/ci's kind — with CI
// off the kind is off yet the link should still draw (the decided comment). Self-contained; tests lift the
// source out and run it. Digits check one charCodeAt at a time (48–57): the whole script lives in a template
// literal that eats backslashes (\/ collapses to /, \d to d), so a regex literal cannot be written here.
function boardPrHost(href) {
  var u = safeUrl(href);
  if (u === null) return null;
  var marks = ["/pull/", "/-/merge_requests/"];
  var outs = ["github", "gitlab"];
  for (var i = 0; i < marks.length; i++) {
    var at = u.lastIndexOf(marks[i]);
    if (at < 0) continue;
    var rest = u.slice(at + marks[i].length);
    var digits = rest !== "";
    for (var j = 0; j < rest.length; j++) {
      var c = rest.charCodeAt(j);
      if (c < 48 || c > 57) digits = false;
    }
    if (digits) return outs[i];
  }
  return null;
}
// PR 的 +/− 行数（#1305，验收标准 2）：两个都是非负整数才画「+a −d」（减号用 U+2212），缺一、或类型不是
// 非负整数回「—」（服务端两个都合格才带上字段，这里只是再挡一道，不算失败）。 / A PR's +/- counts (#1305,
// acceptance 2): only two non-negative integers draw "+a −d" (a U+2212 minus); one missing or a non-integer
// type reads "—" (the server carries the fields only when both validate, this is just one more gate, not a
// failure).
function boardLines(row) {
  if (!row || typeof row !== "object") return "—";
  var a = row.additions;
  var d = row.deletions;
  if (typeof a !== "number" || !isFinite(a) || a < 0 || Math.floor(a) !== a) return "—";
  if (typeof d !== "number" || !isFinite(d) || d < 0 || Math.floor(d) !== d) return "—";
  return "+" + String(a) + " −" + String(d);
}
// 留 PR 原因按界面语言只显示一种（#1349）：带认得的原因码（服务端从 prAwaitingMerge 事件派生的
// autoMergeOff）直接用映射文案——码由服务端按事件类型定，页面不猜；映射文案丢掉控制器出口可能附加的
// rebase 附注（父票 #1336 的 decided 评论，接受）。没有码时，原因里恰好一个「 / 」（老快照与手写事件的
// 双语句）按界面语言拆开取一半——两半先 trim，任一半空了不拆（原样显示，避免把半句当完整原因）；没有分隔符、
// 多于一个（含路径或多段的单语原因）也原样。只用 split 的字面量，不写带反斜杠的正则（整页脚本在模板串里，
// 反斜杠会被吃）。reason 非字符串回空串（fail-closed；调用处只在字符串非空时画这一行）。
// The left-PR reason shows only one form per the interface language (#1349): with a recognized reason code (the
// autoMergeOff the server derives from a prAwaitingMerge event) the mapped text wins — the code is the server's
// call off the event kind, the page never guesses it; the mapped text drops the rebase note the controller exit
// may append (the parent #1336's decided comment, accepted). Without a code, a reason holding exactly one " / "
// (the dual sentence in older snapshots and hand-written events) splits per the interface language — both halves
// trimmed first, either half empty means no split (shown as-is, a half sentence never stands in for a whole
// reason); no separator or more than one (a monolingual reason with paths or several segments) also stays as-is.
// Only a split literal, never a regex with backslashes (the whole page script lives in a template string and
// backslashes get eaten). A non-string reason reads "" (fail-closed; the caller only draws this row for a
// non-empty string).
function boardLeftText(reason, code, lang, map) {
  if (typeof code === "string" && code !== "" && map && typeof map[code] === "string" && map[code] !== "") return map[code];
  if (typeof reason !== "string") return "";
  var halves = reason.split(" / ");
  if (halves.length === 2) {
    var zh = halves[0].trim();
    var en = halves[1].trim();
    if (zh !== "" && en !== "") return lang === "en" ? en : zh;
  }
  return reason;
}
// 看板的一张基础卡（#1303）：议题号、类型标签（#1350 起全名进悬停 title）、标题，加上有才画的 meta 行
// （阶段与「第 n/6 步」进度、已用时长、PR 号；#1305 起 PR 号旁再接 +/− 行数；#1350 起值缺失的段直接省略
// ——已用时长取不到、行数不合格都不再画「—」占位）。标题取不到时显示「（标题未取到）」回退文案（title 同
// 文案），照常可点；最多 3 行截断，全文进悬停 title（浏览器验收打回）。#1348 起整卡是 div.board-card 容器
// （边框、背景、padding、hover 都挂它），里面依次放整卡链接 <a class="board-card-link" href="#/issue/N">（头部
// 标签、标题、meta 都在 a 里——详情 div 要跟它做兄弟，a 里不能嵌 a）与排在 a 后面的详情 div（boardDetail
// 产出，renderBoard 追加）；议题号先过 isIssueNum，不合法就没有 href、卡不可点（fail-closed）；标题与标签来自
// forge（不可信）只走 textContent，区块里没有按钮。#1344 起 col 是卡的列键（renderBoard 传）：卡住列的卡根
// 节点带 board-card-stuck（红色左边框）；头部在议题号后加类型圆点与类型名（boardType / boardTypeName 把标签名
// 映射成 bug|feature|design|perf|other，取第一个命中的；#1370 起都没命中但有标签时写第一个标签名、圆点仍是灰色，
// 完全没标签只画灰点不建名字节点——右上角的名字一张卡只出现这一次，标签条跳过它；其余原始标签的 .board-tag 再按
// 自己的名字带 board-type-<类> class，类型色只给圆点用）；整卡链接末尾加状态行 board-status，按列区分——在做
// 画阶段名加进度条（board-prog > board-prog-fill，宽度 = boardStep(phase)/6，认不出的阶段不画条）；待审只在有
// PR 时画（CI 档位短文案 ✓/✗/◌，unknown 仍写「CI 未知」、none 整段省略，boardLines 的「+a −d」按空格拆成
// board-add / board-del 两个 span、回「—」整段省略）；已合并画绿色对勾加合并时间（fmtShort 回「—」时时间省略、
// 对勾照画）；卡住画原因摘要（归类文案、空串按 mode 兜底，没有 stuck 字段不画；#1370 起这是原因文字在卡上唯一的
// 一处，细节块只写「卡在 <阶段>」）。 / One basic
// board card (#1303): the issue number, type labels
// (from #1350 the full name rides the hover title) and title, plus the meta line drawn only when present (the
// phase with its "step n/6" progress, the elapsed time, the PR number; from #1305 the +/- counts follow the PR
// number; from #1350 a segment whose value is missing drops out — an unavailable elapsed time or failing counts
// never draws a "—" placeholder). An unavailable title shows the "(title unavailable)" fallback (the hover title
// carries it too) and the card stays clickable; the title clamps to 3 lines with its full text on hover (browser
// verify bounce). From #1348 the whole card is a div.board-card container (border, background, padding and hover all
// hang on it) holding, in order, the whole-card link <a class="board-card-link" href="#/issue/N"> (head, title and
// meta all inside the a — the detail div must be its sibling, an a can't nest an a) and then the detail div
// (boardDetail's output, appended by renderBoard); the number passes isIssueNum first, an invalid one earns no href
// and an unclickable card (fail-closed); title and labels come from the forge (untrusted) and ride textContent only,
// no buttons in the section. From #1344 col is the card's column key (passed by renderBoard): a stuck-column
// card's root carries board-card-stuck (the red left border); the head gains a type dot plus the type name right
// after the issue number (boardType / boardTypeName map label names to bug|feature|design|perf|other, first hit
// wins; from #1370 no hit with some labels writes the first label name over the still-gray dot, and no label at
// all draws the gray dot with no name node — the top-right name appears once per card and the tag strip skips
// it; every remaining original label's .board-tag also carries a
// board-type-<类> class by its own name — type colors are dots-only); and the whole-card link ends with the
// board-status row, per column — running draws the phase name plus a progress bar (board-prog >
// board-prog-fill, width = boardStep(phase)/6, an unknown phase draws no bar); review draws only with a PR (the
// CI tier's short text ✓/✗/◌, unknown still writing "CI unknown" and none omitting the whole segment, with
// boardLines' "+a −d" split on the space into board-add / board-del spans, a "—" omitting that too); merged
// draws a green check plus the merge time (an fmtShort "—" drops the time, the check stays); stuck draws the
// reason summary (the category copy, an empty one falling back by mode, nothing when the stuck field is absent;
// from #1370 this is the reason text's only spot on the card — the detail block says "stuck at <phase>" alone).
function boardCard(c, at, col) {
  var card = document.createElement("div");
  // #1344：卡住列的卡根节点带 board-card-stuck（红色左边框挂在样式上）。 / #1344: a stuck-column card's root
  // carries board-card-stuck (the red left border lives in the stylesheet).
  card.className = "board-card" + (col === "stuck" ? " board-card-stuck" : "");
  var a = document.createElement("a");
  a.className = "board-card-link";
  if (isIssueNum(c.issue)) a.href = "#/issue/" + c.issue;
  var head = document.createElement("div");
  head.className = "board-card-head";
  // #1344（评审打回）：卡头分两段——左段 board-card-head-main 装议题号与标签、窄列在里面换行，右段类型容器
  // 排最后、钉在右上角。 / #1344 (review bounce): the head splits in two — the left board-card-head-main holds
  // the issue number and tags and wraps inside itself in a narrow column, the type container comes last and
  // stays pinned top-right.
  var hm = document.createElement("span");
  hm.className = "board-card-head-main";
  var num = document.createElement("b");
  num.textContent = "#" + c.issue;
  hm.appendChild(num);
  var labels = Array.isArray(c.labels) ? c.labels : [];
  // #1370：右上角的名字先于标签条算——已知类型取命中的原始标签（boardTypeName）；没有已知类型但有标签时取第一个
  // 非空字符串标签、按灰色写（圆点照旧由 boardType 定，没命中就是 other 灰点）；完全没有标签时回空串，下面
  // 不建名字节点。标签来自 forge 返回，不可信，只走 textContent（ADR 0020）。 / #1370: the top-right name is
  // computed before the tag strip — a known type takes the matching original label (boardTypeName); with no known
  // type but some labels the first non-empty string label, written gray (the dot still comes from boardType, no
  // hit meaning the gray other); with no label at all it reads the empty string and no name node is built below.
  // Labels come from the forge, untrusted — textContent only (ADR 0020).
  var tn = boardTypeName(labels);
  for (var j = 0; tn === "" && j < labels.length; j++) {
    if (typeof labels[j] === "string" && labels[j] !== "") tn = labels[j];
  }
  // 每个原始标签的 .board-tag 按自己的名字带 board-type-<类> class（类型色只给圆点用，标签上的 class 只是
  // 样式钩子）。#1370 起已经作为右上角名字显示的标签、以及前面画过的同名标签不再进标签条——同一个标签名一张卡
  // 只出现一次，1440 宽五列的标签条不再被挤成省略号。 / Every original label's .board-tag carries a
  // board-type-<类> class by its own name (type colors are dots-only, the class on a tag is just a stylesheet
  // hook). From #1370 a label already shown as the top-right name, or sharing a name with an earlier tag, skips
  // the tag strip — each label name appears once per card, and the strip at 1440 wide five columns no longer
  // squeezes to an ellipsis.
  var shown = [];
  for (var i = 0; i < labels.length; i++) {
    if (labels[i] === tn || shown.indexOf(labels[i]) >= 0) continue;
    shown.push(labels[i]);
    var tag = document.createElement("span");
    tag.className = "board-tag board-type-" + boardType([labels[i]]);
    tag.textContent = labels[i];
    // #1350：标签在卡上单行省略号截断，完整名字进悬停 title。 / #1350: the tag truncates on one line with an
    // ellipsis on the card, the full name rides the hover title.
    tag.title = labels[i];
    hm.appendChild(tag);
  }
  head.appendChild(hm);
  // #1344：类型圆点 + 类型名包进 span.board-type 排卡头最后（样式 margin-left:auto 让它在 flex 卡头里靠右上角，
  // 议题号与其余标签在左段）；名字为空（完全没有标签）时只画圆点，不建空的文字节点。 / #1344: the type dot plus
  // type name wrap into a span.board-type placed last in the head (its margin-left:auto pins it top-right in the
  // flex head, the issue number and the remaining tags on the left); an empty name (no label at all) draws the
  // dot alone and builds no empty text node.
  var typ = document.createElement("span");
  typ.className = "board-type";
  var dot = document.createElement("span");
  dot.className = "board-type-dot board-type-" + boardType(labels);
  typ.appendChild(dot);
  if (tn !== "") {
    var tne = document.createElement("span");
    tne.className = "board-type-name";
    tne.textContent = tn;
    // 容器 max-width:60% 会截断长名字，标签条里又不再有这个名字——完整原文进悬停 title。 / The container's
    // max-width:60% truncates a long name and the tag strip no longer repeats it — the full text rides the hover
    // title.
    tne.title = tn;
    typ.appendChild(tne);
  }
  head.appendChild(typ);
  a.appendChild(head);
  var ttl = document.createElement("span");
  ttl.className = "board-card-title";
  // #1350：标题取不到时显示回退文案（title 也带回退文案），不再显示「—」；整卡链接不受影响照常可点。
  // / #1350: an unavailable title shows the fallback copy (the hover title carries it too), never "—"; the
  // whole-card link is untouched and stays clickable.
  ttl.textContent = c.title || BD.noTitle;
  ttl.title = ttl.textContent;
  a.appendChild(ttl);
  var bits = [];
  if (c.phase) {
    bits.push(boardStepName(c.phase));
    var step = boardStep(c.phase);
    if (step > 0) bits.push(BD.progress.split("{n}").join(String(step)));
    // #1350：已用时长取不到（startedAt 缺 / 时刻非法，elapsed 回「—」）时段省略，meta 不出现孤立的「—」。
    // / #1350: an unavailable elapsed time (a missing startedAt or a bad instant, elapsed reading "—") drops
    // the segment, no lone "—" in the meta.
    var used = elapsed(c.startedAt, at);
    if (used !== "—") bits.push(INFRA.elapsed + " " + used);
  }
  if (typeof c.pr === "string" && c.pr !== "") {
    bits.push(BD.pr.split("{n}").join(c.pr));
    // #1305：PR 号旁接 +/− 行数（对不上行或行数不合格时 boardLines 回「—」）；#1350 起取不到时该段省略。
    // / #1305: the +/- counts follow the PR number (boardLines reads "—" when no row matches or the counts
    // fail the check); from #1350 an unavailable slot drops the segment.
    var lines = boardLines(boardCiRow(boardCiData, c.pr));
    if (lines !== "—") bits.push(lines);
  }
  if (bits.length) {
    var meta = document.createElement("span");
    meta.className = "board-card-meta";
    meta.textContent = bits.join(" · ");
    a.appendChild(meta);
  }
  // #1344：卡片底部的状态行，画进整卡链接 a 的末尾、按列区分；一行里什么都没画出来时整行不画（st 不进
  // DOM）。 / #1344: the card's bottom status row, appended to the whole-card link's end and told apart by
  // column; when nothing draws into the row, the row itself never draws (st stays out of the DOM).
  var st = document.createElement("span");
  st.className = "board-status";
  var stHas = false;
  if (col === "running" && c.phase) {
    // 阶段名 + 进度条：宽度 = boardStep(phase)/6，认不出的阶段（step 0）不画条。 / The phase name plus a
    // progress bar: width = boardStep(phase)/6, an unknown phase (step 0) draws no bar.
    var ph = document.createElement("span");
    ph.textContent = boardStepName(c.phase);
    st.appendChild(ph);
    stHas = true;
    var step2 = boardStep(c.phase);
    if (step2 > 0) {
      var prog = document.createElement("span");
      prog.className = "board-prog";
      var fill = document.createElement("span");
      fill.className = "board-prog-fill";
      fill.style.width = String(Math.round((step2 / 6) * 100)) + "%";
      prog.appendChild(fill);
      st.appendChild(prog);
    }
  }
  if (col === "review" && typeof c.pr === "string" && c.pr !== "") {
    var row = boardCiRow(boardCiData, c.pr);
    var tier = boardCiTier(row);
    var mark = document.createElement("span");
    if (tier === "pass" || tier === "fail" || tier === "run") {
      // 三档短文案带图标字符（✓ / ✗ / ◌），按档位上色。 / The three short texts carry their mark characters
      // (✓ / ✗ / ◌), colored by tier.
      mark.className = "board-st-ci board-st-ci-" + tier;
      mark.textContent = BD.ciS[tier];
      st.appendChild(mark);
      stHas = true;
    } else if (tier === "unknown") {
      // 查不了 / 拉取失败绝不默认算通过（#1305 口径沿用）。 / An unqueryable PR or a failed fetch never reads
      // as a default pass (#1305's rule carried over).
      mark.className = "board-st-ci board-st-ci-unknown";
      mark.textContent = BD.ci.unknown;
      st.appendChild(mark);
      stHas = true;
    }
    var lines = boardLines(row);
    if (lines !== "—") {
      var parts = lines.split(" ");
      if (parts.length === 2) {
        // 增绿删红：+a 与 −d 各一个 span。 / Green adds, red dels: one span each for +a and −d.
        var ad = document.createElement("span");
        ad.className = "board-add";
        ad.textContent = parts[0];
        var del = document.createElement("span");
        del.className = "board-del";
        del.textContent = parts[1];
        st.appendChild(ad);
        st.appendChild(del);
        stHas = true;
      }
    }
  }
  if (col === "merged") {
    // 绿色对勾 + 合并时间：fmtShort 回「—」（mergedAt 缺 / 时刻非法）时时间省略、对勾照画——卡已在已合并
    // 列。对勾是图标字符不属文案，时间走 fmtShort。 / A green check plus the merge time: an fmtShort "—" (a
    // missing mergedAt or a bad instant) drops the time and the check stays — the card is already in the merged
    // column. The check is a mark character, not copy; the time rides fmtShort.
    var ck = document.createElement("span");
    ck.className = "board-st-merged";
    var mt = fmtShort(c.mergedAt, at);
    ck.textContent = "✓" + (mt !== "—" ? " " + mt : "");
    st.appendChild(ck);
    stHas = true;
  }
  if (col === "stuck") {
    var sm = c.stuck && typeof c.stuck === "object" ? c.stuck : null;
    if (sm) {
      // 原因摘要：归类文案（空串按 mode 兜底：待拍板落「等人拍板」、其余落「出错停下」）；#1370 起它是卡上原因
      // 文字的唯一一处（细节块只写「卡在 <阶段>」）；没有 stuck 字段（依赖图来的卡）不画。 / The reason summary:
      // the category copy (an empty one falls back by mode — a decide card to "awaiting a decision", anything
      // else to "stopped on error"); from #1370 it is the reason text's only spot on the card (the detail block
      // says "stuck at <phase>" alone); nothing when the stuck field is absent (a deps-graph card).
      var cat2 = typeof sm.category === "string" && sm.category !== "" ? sm.category : (sm.mode === "decide" ? BD.decide : IB.stError);
      var why = document.createElement("span");
      why.className = "board-st-stuck";
      why.textContent = cat2;
      st.appendChild(why);
      stHas = true;
    }
  }
  if (stHas) a.appendChild(st);
  card.appendChild(a);
  return card;
}
// 看板卡的细节块（#1304）：#1348 起细节 div 由 renderBoard 追加进卡片容器 div.board-card 里、排在整卡链接
// <a> 后面（容器内的兄弟；a 里不能嵌 a）。col 是卡的列键（renderBoard 传）。卡住卡带阶段时先画「卡在 <泳道名>」
// 一行（bd-why 模板，泳道名走 tlLaneName、认不出落「其他阶段」；#1370 起归类原因只在卡片状态行的红字里，这里不再
// 重复，没有阶段整行不画）——正文一行：有问题原文用问题（前缀「问题：」），没有退停下评论摘录（前缀「摘录：」），
// 都按码点截 120——#1344 起不再在 JS 里截断：前缀照旧、正文整段放进 .board-q 子 span（CSS pre-line 保留
// 换行、line-clamp 收起），全文一律进该 span 的悬停 title（收起按版面、不足 120 码点也可能被收；服务端已按固定顺序清洗截 600，这里只管
// 版面）——末行「到议题上回答」链接（与「等 #n」同样是 meta 行里不带类的 <a>；议题号先过
// isIssueNum，不合法不拼 href、只留文本，fail-closed）。待开工卡画「等 #n」一行（blockers 每项剥掉 # 再过
// isIssueNum，合法才有链接；多项用分隔符隔开）与队列快照的没开工原因原句（服务端已本地化，原样画、不另加
// 前缀）。#1305 待审卡画四样：①留 PR 原因（「留 PR：泳道名 · 原因」，泳道名走 tlLaneName，缺原因此行省略）；
// ②评审摘要（前缀「评审：」，缺省略）；③CI 徽标（有 PR 才画——档位文字取自 BD.ci、class 按档位，查不了或
// 拉取失败显示「CI 未知」，绝不默认通过）；④「在 GitHub / GitLab 打开」外链（href 只回传 c.prHref 原文、
// 先过 boardPrHost 的 safeUrl + 路径形状判断才画；挂在细节块里——卡片容器 div.board-card 内、整卡链接
// <a> 的兄弟 div，绝不嵌进整卡链接——嵌套 a 非法 HTML；rel / target 固定）。文本全部 textContent（ADR 0020），链接 href 只由校验过的号码拼；没有任何可画的行时回 null，
// renderBoard 不追加。 / A board card's detail block (#1304): from #1348 the detail div is appended by renderBoard
// into the card's div.board-card container, after the whole-card
// link <a> (a sibling inside the container; an a can't nest an a). col is the card's column key (passed by renderBoard). A stuck card draws
// the "stuck at <lane name>" row when it carries a stage (the bd-why template, the lane through tlLaneName, unknown falling to "other phase";
// from #1370 the category reason lives on the card's red status row alone and is never repeated here — a card without a stage draws no such row)
// — then one body line: the question verbatim with
// the question prefix when present, the stop comment's excerpt with the excerpt prefix otherwise, both clipped at
// 120 code points — from #1344 no JS-side clipping anymore: the prefix stays and the whole verbatim body moves
// into a .board-q child span (CSS pre-line keeps the newlines, line-clamp collapses it), with the full text on
// that span's hover title always (the clamp goes by layout, so even under 120 code points lines can hide; the server cleaned and capped at 600 in the fixed order; this
// side only handles layout) — and a
// trailing answer-on-the-issue link (a class-less <a> in a meta row like the waiting-on line; the number passes isIssueNum first; an invalid one earns no href, text only,
// fail-closed). A to-do card draws a "waiting on #n" line (each blockers item loses its # then passes isIssueNum,
// only valid ones earning a link; several items joined by the separator) plus the queue snapshot's not-started
// reason verbatim (localized server-side, drawn as-is with no extra prefix). From #1305 a review card draws four
// things: (1) the left-PR reason ("left PR: lane · reason", the lane through tlLaneName, the row omitted when the
// reason is missing); (2) the review summary (the "review:" prefix, omitted when missing); (3) the CI badge (only
// with a PR — its wording from BD.ci by tier, the class by tier too; an unqueryable PR or a failed fetch reads "CI
// unknown", never a default pass); (4) the "open on GitHub / GitLab" link (the href passes boardPrHost's safeUrl
// plus path-shape check before it draws and only ever echoes c.prHref verbatim; it lives in this detail div, a
// sibling outside the card's <a> — never nested inside, nested a is illegal HTML; rel / target fixed). All text
// rides textContent
// (ADR 0020), link hrefs only ever built from validated numbers; null when there is nothing to draw and renderBoard
// appends nothing.
// 卡住卡的摘录正文（#1376 验收打回，#1377 补跨语言）：停评论的归类本就按正文开头认（「沙箱出错：…」），摘录于是以
// 红字行已写过的归类开头——卡上剥掉「归类 + 中英冒号」这段前缀，原因整卡只出现一次；剥完为空或后面不是冒号就照原文
// 写。归类标签按控制台页面的语言翻译，停评论却按控制器的语言写，两边语言不同时这个前缀是归类的另一种语言写法——按
// BD.stuckCats 的中英两列找出另一种写法，两种各比对一次（整串、区分大小写）。归类认不出（空串）时不剥：红字行写的是
// 兜底文案，摘录是原因唯一出处。弹窗的摘录不走这里。 / A stuck card's excerpt body (#1376 verify bounce, #1377
// adds the cross-language case): the stop comment's category is read off the body's opening ("sandbox error:
// …"), so the excerpt opens with the category the red row already wrote — the card drops that "category +
// colon" prefix (either-width colon) so the reason shows once per card; when nothing would remain or no colon
// follows, the text stays verbatim. The label is translated into the console page's language while the stop
// comment is written in the controller's — when the two differ the prefix is the category's other-language
// spelling, found through the zh and en columns of BD.stuckCats and tried too (whole-string, case-sensitive).
// An unrecognized category (empty) strips nothing: the red row wrote the fallback and the excerpt is the
// reason's only spot. The dialog's excerpt never comes through here.
function stuckExcerpt(body, cat) {
  var cands = [cat];
  var zh = BD.stuckCats.zh;
  var en = BD.stuckCats.en;
  for (var i = 0; i < zh.length && i < en.length; i++) {
    if (zh[i] === cat) cands.push(en[i]);
    else if (en[i] === cat) cands.push(zh[i]);
  }
  for (var k = 0; k < cands.length; k++) {
    var c = cands[k];
    if (c === "" || body.slice(0, c.length) !== c) continue;
    var rest = body.slice(c.length);
    if (rest.charAt(0) !== "：" && rest.charAt(0) !== ":") continue;
    rest = rest.slice(1);
    while (rest.charAt(0) === " " || rest.charAt(0) === "\\u3000") rest = rest.slice(1);
    if (rest !== "") return rest;
  }
  return body;
}
function boardDetail(c, col) {
  var rows = [];
  var s = c && c.stuck && typeof c.stuck === "object" ? c.stuck : null;
  if (s) {
    // #1370：归类原因（空串按 mode 兜底）只由卡片状态行的红字写（boardCard），这里不再重复一遍——有阶段时只写
    // 「卡在 <泳道名>」（bd-why 模板，泳道名走 tlLaneName、认不出落「其他阶段」），没有阶段时整行不画。 /
    // #1370: the category reason (an empty one falling back by mode) is written once by the card's red status row
    // (boardCard) and never repeated here — with a stage this row only says "stuck at <lane>" (the bd-why
    // template, the lane through tlLaneName, unknown falling to "other phase"); without a stage the row doesn't
    // draw.
    var lane = typeof s.stage === "string" && s.stage !== "" ? tlLaneName(tlLabels(), s.stage) : null;
    if (lane !== null) {
      var why = document.createElement("div");
      why.className = "board-card-meta";
      why.textContent = BD.why.split("{s}").join(lane);
      rows.push(why);
    }
    var body = null;
    var prefix = "";
    if (typeof s.question === "string" && s.question !== "") {
      body = s.question;
      prefix = BD.question;
    } else if (typeof s.excerpt === "string" && s.excerpt !== "") {
      // #1376 验收打回、#1377 补跨语言：剥掉摘录开头与红字行重复的归类前缀（stuckExcerpt）；弹窗的摘录不动。 /
      // #1376 verify bounce, #1377 adds the cross-language case: the excerpt drops the category prefix the red
      // row already wrote (stuckExcerpt); the dialog's excerpt is untouched.
      body = stuckExcerpt(s.excerpt, typeof s.category === "string" ? s.category : "");
      prefix = BD.excerpt;
    }
    if (body !== null) {
      var line = document.createElement("div");
      line.className = "board-card-meta";
      // #1344：前缀照旧在行上，正文放进 .board-q 子 span——textContent 写整段原文（CSS 的 pre-line 保留换行、
      // line-clamp 收起，JS 不再截断）；全文一律进这个 span 的悬停 title——line-clamp 按版面收起，窄列里不足
      // 120 码点的多行原文也会被收掉后几行，JS 量不到（浏览器验收打回）。正文仍只走 textContent，不解析 HTML、
      // 不解析 markdown，span 里没有任何子元素。 / #1344: the prefix stays on the line while the body moves into
      // a .board-q child span — its textContent carries the whole verbatim text (CSS's pre-line keeps the
      // newlines and line-clamp collapses it, no JS-side clipping anymore); the full text always rides this
      // span's hover title — line-clamp collapses by layout, so a narrow column hides the last lines of a
      // multi-line body under 120 code points too, which JS can't measure (browser verify bounce). The body
      // still rides textContent only, no HTML or markdown parsing, and the span never gains child elements.
      line.textContent = prefix;
      var q = document.createElement("span");
      q.className = "board-q";
      q.textContent = body;
      q.title = body;
      line.appendChild(q);
      rows.push(line);
    }
    if (isIssueNum(c.issue)) {
      // 与「等 #n」同一写法：meta 行 div 里放不带类的 <a>，拿普通链接色、看得出能点（浏览器验收打回，不改样式表）。
      // / Same shape as the waiting-on line: a class-less <a> inside a meta div, earning the regular link colour so
      // it reads as clickable (browser verify bounce, no stylesheet change).
      var ansRow = document.createElement("div");
      ansRow.className = "board-card-meta";
      var ans = document.createElement("a");
      ans.href = "#/issue/" + c.issue;
      ans.textContent = BD.answer;
      ansRow.appendChild(ans);
      rows.push(ansRow);
    }
  }
  // #1305（验收标准 1）：待审列卡的四样细节，行序固定为原因 → 摘要 → CI 徽标 → 外链；缺数据的行省略（写
  // 「—」会让空档显得像数据坏了），徽标行一定有文字、不只靠颜色。 / #1305 (acceptance 1): a review-column
  // card's four details, the rows fixed as reason → summary → CI badge → link; a row with missing data is
  // omitted (a "—" would make an empty slot read as broken data), and the badge row always carries text — never
  // colour alone.
  if (col === "review") {
    if (typeof c.leftReason === "string" && c.leftReason !== "") {
      var left = document.createElement("div");
      left.className = "board-card-meta board-left";
      // 原因按界面语言只显示一种（#1349）：leftCode 的映射文案优先，双语句退化为取一半（boardLeftText）。
      // / The reason shows one form per the interface language (#1349): the leftCode's mapped text wins, the dual
      // sentence degrades to one half (boardLeftText).
      left.textContent = BD.left + tlLaneName(tlLabels(), c.leftPhase) + " · " + boardLeftText(c.leftReason, c.leftCode, LANG, { autoMergeOff: BD.leftAutoMerge });
      rows.push(left);
    }
    if (typeof c.reviewSummary === "string" && c.reviewSummary !== "") {
      var sum = document.createElement("div");
      sum.className = "board-card-meta board-review-sum";
      sum.textContent = BD.reviewSum + c.reviewSummary;
      rows.push(sum);
    }
    // CI 徽标只配着 PR 号画：没 PR 的依赖图卡连「CI 未知」都不画——那会让人以为有 PR 只是查不了。徽标是
    // span（在 div 里），档位 class 五选一，文字由 BD.ci 按同一档位取。 / The CI badge draws only alongside a
    // PR number: a deps-graph card with no PR draws not even "CI unknown" — that would read as having a PR we
    // merely failed to query. The badge is a span (inside the div), the tier class one of five, the wording from
    // BD.ci by the same tier.
    var pr = typeof c.pr === "string" && c.pr !== "" ? c.pr : "";
    if (pr !== "") {
      var ciRow = document.createElement("div");
      ciRow.className = "board-card-meta";
      var badge = document.createElement("span");
      var tier = boardCiTier(boardCiRow(boardCiData, pr));
      badge.className = "board-ci board-ci-" + tier;
      badge.textContent = BD.ci[tier];
      ciRow.appendChild(badge);
      rows.push(ciRow);
    }
    // 外链：平台照 prHref 路径形状判断（CI 关掉时也画），href 只回传 safeUrl + 形状检查都过了的 c.prHref
    // 原文，新开标签、noopener——细节块在卡片容器里、是整卡链接的兄弟，不产生嵌套 a。 / The link: the platform
    // judged from the prHref path shape (drawn even with CI off), the href only ever echoing c.prHref verbatim
    // after both the safeUrl and shape checks pass, a new tab with noopener — the detail block lives inside the
    // card container, a sibling of the whole-card link, so no nested a ever appears.
    if (boardPrHost(c.prHref) !== null) {
      var linkRow = document.createElement("div");
      linkRow.className = "board-card-meta";
      var open = document.createElement("a");
      open.href = c.prHref;
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      open.className = "board-open";
      open.textContent = boardPrHost(c.prHref) === "gitlab" ? BD.openGitlab : BD.openGithub;
      linkRow.appendChild(open);
      rows.push(linkRow);
    }
  }
  var blockers = Array.isArray(c && c.blockers) ? c.blockers : [];
  if (blockers.length > 0) {
    var wait = document.createElement("div");
    wait.className = "board-card-meta";
    for (var i = 0; i < blockers.length; i++) {
      if (i > 0) {
        var sep = document.createElement("span");
        sep.textContent = BD.sep;
        wait.appendChild(sep);
      }
      var n = String(blockers[i]).replace(/^#/, "");
      if (isIssueNum(n)) {
        var b = document.createElement("a");
        b.href = "#/issue/" + n;
        b.textContent = BD.blocker.split("{n}").join(n);
        wait.appendChild(b);
      } else {
        // 不合法的号码没有链接，但同样用剥完 # 的值套同一模板（# 由文案带）——畸形数据照显，不加 href。 /
        // An invalid number earns no link but rides the same template with the stripped value (the # lives in the
        // copy) — malformed data still shows, just without an href.
        var t = document.createElement("span");
        t.textContent = BD.blocker.split("{n}").join(n);
        wait.appendChild(t);
      }
    }
    rows.push(wait);
  }
  if (typeof c.queueReason === "string" && c.queueReason !== "") {
    var qr = document.createElement("div");
    qr.className = "board-card-meta";
    qr.textContent = c.queueReason;
    rows.push(qr);
  }
  if (rows.length === 0) return null;
  var out = document.createElement("div");
  for (var r = 0; r < rows.length; r++) out.appendChild(rows[r]);
  return out;
}
// CI 数据里找这张卡的 PR 行（#1305）：只比数字 String(row.number) === pr，PR 号绝不拼进 URL（不可信数据
// 不进任何 URL）。数据没到（null / { failed: true }）、kind 不是 github、prs 缺或没有对得上的行都回 null。
// 自包含，数据从参数进，测试把源码抠出去执行。 / Finding this card's PR row in the CI data (#1305): numbers
// only, String(row.number) === pr — a PR number never builds a URL (untrusted data enters no URL). Data not
// arrived (null / { failed: true }), a non-github kind, a missing prs array or no matching row all read null.
// Self-contained, the data rides a parameter; tests lift the source out and run it.
function boardCiRow(data, pr) {
  if (!data || typeof data !== "object" || data.kind !== "github" || !Array.isArray(data.prs)) return null;
  for (var i = 0; i < data.prs.length; i++) {
    var row = data.prs[i];
    if (row && typeof row.number === "number" && String(row.number) === pr) return row;
  }
  return null;
}
// 待审 PR 号集合的 key（#1305，验收标准 3）：排序后用逗号拼——集合没变就不重新拉 CI。没有 PR 的卡不进
// key；空集合拼成空串，一样参与比较（清空待审列也要把集合记成空，回来时才拉得到）。 / The review PR-number
// set's key (#1305, acceptance 3): sorted then comma-joined — an unchanged set never refetches CI. Cards without
// a PR stay out of the key; an empty set joins to the empty string and compares all the same (clearing the
// review column must still record the empty set, or the return trip could never fetch).
function boardReviewKey(cols) {
  var review = cols && typeof cols === "object" && Array.isArray(cols.review) ? cols.review : [];
  var nums = [];
  for (var i = 0; i < review.length; i++) {
    var c = review[i];
    if (c && typeof c.pr === "string" && c.pr !== "") nums.push(c.pr);
  }
  return nums.sort().join(",");
}
// #1345：看板卡片动效（换列 FLIP、进出场淡入淡出）的模块级状态。boardPool / boardHome 记上一帧每张卡的
// li 与所在列（按议题号 key，号过 isIssueNum 才记账）；boardSeen 记上一帧画过的议题号集合（null = 首帧或
// 上一帧没带动效——这两种都不做进场淡入）；boardAnim 收进行中的动画档案，新帧一到先全部跳终态。
// / #1345: module state for the board card motion (column-change FLIP, enter / leave fades). boardPool /
// boardHome track each card's li and its column from the last frame (keyed by issue number, recorded only
// once the number passes isIssueNum); boardSeen is the set of issue numbers the last frame drew (null = the
// first frame or the last one without motion — neither plays an enter fade); boardAnim collects the in-flight
// animation records, and a new frame settles them all to their end states first.
var boardPool = {};
var boardHome = {};
var boardSeen = null;
var boardAnim = [];
// 动效开关：只在看板路由、浏览器给了 requestAnimationFrame、且系统没开「减少动态效果」时才动。全局 CSS
// 管不住 JS 写的内联样式（reduced-motion 块只停 transition / animation），所以 JS 必须自己判断、一动不动。
// / The motion switch: only on the board route, with requestAnimationFrame available and the system's
// "reduce motion" off. Global CSS cannot reach inline styles written by JS (the reduced-motion block only
// stops transitions / animations), so JS decides on its own and never animates otherwise.
function boardMotion() {
  return visibleRoute === "route-board" &&
    typeof requestAnimationFrame === "function" &&
    typeof window !== "undefined" && window.matchMedia != null &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
// 唯一的属性写入口（ADR 0020 口径：值先在调用方过校验，再用 setAttribute 写，不拼 HTML）。旧测试替身没有
// setAttribute，有才写——真浏览器里元素都有。 / The single attribute writer (ADR 0020: the caller checks the
// value first, then it goes through setAttribute, never spliced HTML). The older test double lacks
// setAttribute, so write only when present — every real element has it.
function boardAttr(el, name, value) {
  if (typeof el.setAttribute === "function") el.setAttribute(name, value);
}
// 挂 class：旧测试替身没有 classList 就退回拼 className（trim 免得累积空格）。 / Adding a class: older test
// doubles lack classList, fall back to appending the className (trimmed so spaces never pile up).
function boardClassAdd(el, c) {
  if (el.classList && typeof el.classList.add === "function") el.classList.add(c);
  else el.className = (el.className + " " + c).trim();
}
// 量旧位置：DOM 更新前对上一帧每张卡取 getBoundingClientRect（视口坐标）。 / Measuring old spots: before the
// DOM changes, take each last-frame card's getBoundingClientRect (viewport coordinates).
function boardMeasure() {
  var out = {};
  var nums = Object.keys(boardPool);
  for (var i = 0; i < nums.length; i++) out[nums[i]] = boardPool[nums[i]].getBoundingClientRect();
  return out;
}
// #1372：量列高——同样在 DOM 更新之前，五列的 ul（bd-list-<键>）各取一次高度，离场淡出期间由 boardFadeOut
// 写进 ul 的 min-height。ul 是 overflow-y:auto 的滚动容器，一列最后一张卡转成绝对定位、流里没有别的卡时列
// 塌到 0 高，淡出中的卡被整个裁掉（#1345 验收发现）。必须在改动 DOM 之前量：卡摘掉再量已经是 0。
// / #1372: measuring column heights — also before the DOM changes, each of the five uls (bd-list-<key>) gets
// one height reading, which boardFadeOut writes into the ul's min-height for the leave fade. The ul is an
// overflow-y:auto scroll container: when a column's last card turns absolute with no other card left in flow,
// the column collapses to height 0 and clips the whole fading card (found in #1345's acceptance). It must be
// measured before the DOM changes — read after the card is detached, it is already 0.
// 验收补修：连同 ul 的视口 rect 与列内 scrollTop 一起记下——离场卡的位移按离场前同一时刻量的卡与 ul 算，
// 与之后的页面滚动无关（390 宽滚到页底时，摘节点让页面变矮、浏览器夹小 scrollY，拿「此刻 ul 的 rect」算会把
// 被夹的那段算进去，卡跑到 ul 上沿外）。 / Acceptance fix: the ul's viewport rect and in-column scrollTop are
// recorded too — the leaving card's offset comes from the card and ul read at the same pre-leave moment,
// independent of any later page scroll (at 390 wide scrolled to the bottom, detaching a node shortens the page
// and the browser clamps scrollY; computing from "the ul's rect now" takes the clamped stretch in and parks the
// card outside the ul's top edge).
function boardHeights() {
  var out = {};
  for (var i = 0; i < BD_COL_KEYS.length; i++) {
    var ul = document.getElementById("bd-list-" + BD_COL_KEYS[i]);
    if (!ul) continue;
    var r = ul.getBoundingClientRect();
    out[BD_COL_KEYS[i]] = { left: r.left, top: r.top, height: r.height, scroll: typeof ul.scrollTop === "number" ? ul.scrollTop : 0 };
  }
  return out;
}
// 验收补修：摘节点之前先给这一帧要离场的卡所在的列挂上离场前的 min-height——等到 boardFadeOut 再挂已经晚了：
// 尾部清理摘掉节点、FLIP 量 rect 强制排版的那一刻列已塌、页面变矮，滚到页底时浏览器当场把 scrollY 夹小，整页
// 跳一下。shown 是这一帧数据里所有过校验的议题号；与 renderBoard 末尾离场循环的条件一致，挂上的都会由
// boardFadeOut 记进离场档案、收尾时清掉。 / Acceptance fix: before any node is detached, the columns holding
// this frame's leaving cards get their pre-leave min-height — boardFadeOut is too late: by then the tail cleanup
// detached the node and the FLIP rect read forced a layout with the column collapsed, the page shorter, and when
// scrolled to the bottom the browser clamps scrollY on the spot, jolting the page. shown holds every checked issue
// number in this frame's data; the condition matches renderBoard's closing leave loop, so every hold set here is
// recorded by boardFadeOut on a leave record and cleared at the finish.
function boardHold(cols, prev, heights) {
  var shown = {};
  for (var i = 0; i < BD_COL_KEYS.length; i++) {
    var cards = Array.isArray(cols[BD_COL_KEYS[i]]) ? cols[BD_COL_KEYS[i]] : [];
    for (var m = 0; m < cards.length; m++) if (isIssueNum(cards[m].issue)) shown[String(cards[m].issue)] = true;
  }
  for (var num in boardPool) {
    if (!Object.prototype.hasOwnProperty.call(boardPool, num) || shown[num]) continue;
    var ul = boardHome[num];
    if (!prev[num] || !ul || ul.style.minHeight) continue;
    var h = heights[boardKeyOf(ul)];
    if (h && h.height > 0) ul.style.minHeight = h.height + "px";
  }
}
// ul → 列键（看板的列 ul，id 形如 bd-list-<键>）；不是看板的 ul（旧测试替身没有 id）回空串。
// / ul → column key (a board column ul, ids look like bd-list-<key>); anything else (older test doubles carry
// no id) yields an empty string.
function boardKeyOf(ul) {
  return ul && typeof ul.id === "string" && ul.id.indexOf("bd-list-") === 0 ? ul.id.slice(8) : "";
}
// #1372：离场收尾时的列侧释放。同一个 ul 上还有没收尾的离场档案（一帧里多张卡离场，别的还在淡）就先不动；
// 最后一张收尾才清 min-height，并按这一列此刻还有没有卡决定空态露不露——空态平时照数据画（cards.length），
// 离场那一帧被 boardFadeOut 藏了起来，节点摘掉后在这里补判，数据与画面始终对得上。
// / #1372: the column-side release when a leave finishes. While the same ul still holds an unfinished leave
// record (several cards leave in one frame, others still fading) nothing happens; only the last one to finish
// clears the min-height and decides the empty state by whether the column holds any card right now — the empty
// state normally follows the data (cards.length) and boardFadeOut hid it on the leaving frame, so it is
// re-judged here once the node is gone, keeping data and picture in step.
function boardRelease(a) {
  if (!a.ul) return;
  for (var i = 0; i < boardAnim.length; i++) {
    if (boardAnim[i].leaving && boardAnim[i].ul === a.ul && !boardAnim[i].done) return;
  }
  a.ul.style.minHeight = "";
  var key = boardKeyOf(a.ul);
  var empty = key !== "" ? document.getElementById("bd-e-" + key) : null;
  if (empty) empty.hidden = a.ul.children != null && a.ul.children.length > 0;
}
// 把一张卡直接跳到终态：清内联 transform / transition / opacity、摘 enter / leave class（#1347 的 fx 档案
// 再摘 board-just-merged / board-just-stuck 与延迟用的 board-fx-delay）、正在淡出的节点从 DOM 移除、兜底计时
// 器一并清。结束事件与计时器共用这一个收尾（done 幂等，不重复跑）。 / Jumping one card straight to its end
// state: clear the inline transform / transition / opacity, strip the enter / leave classes (an #1347 fx
// record also strips board-just-merged / board-just-stuck and the delay-carrying board-fx-delay), drop a
// fading node from the DOM, and clear the fallback timer too. The end event and the timer share this one
// finisher (idempotent through done, never runs twice).
function boardFinish(a) {
  if (a.done) return;
  a.done = true;
  if (a.timer !== null) {
    clearTimeout(a.timer);
    a.timer = null;
  }
  a.el.style.transition = "";
  a.el.style.transform = "";
  a.el.style.opacity = "";
  if (a.el.classList && typeof a.el.classList.remove === "function") {
    a.el.classList.remove("board-enter-active");
    a.el.classList.remove("board-enter");
    a.el.classList.remove("board-leave");
    if (a.fx) {
      a.el.classList.remove("board-just-merged");
      a.el.classList.remove("board-just-stuck");
      a.el.classList.remove("board-fx-delay");
    }
  }
  // 离场节点摘掉之后才轮到列侧释放（#1372：清 min-height、空态露面），档案自己已标 done，不算「还没收尾」。
  // / The column-side release comes only after the leaving node is gone (#1372: clear the min-height, show the
  // empty state); this record is already marked done, so it never counts as unfinished.
  if (a.leaving) {
    if (a.el.parentNode) a.el.parentNode.removeChild(a.el);
    boardRelease(a);
  }
  var i = boardAnim.indexOf(a);
  if (i >= 0) boardAnim.splice(i, 1);
}
// 打断：renderBoard 每帧先到这里，把上一帧还在进行的动画全部跳到终态（含移除正在淡出的节点），动画不叠加。
// / Interrupting: renderBoard opens here every frame, jumping every in-flight animation from the last frame
// to its end state (a fading node removed too) — animations never stack.
// 真浏览器里只清内联 transition 会退回默认的 transition: all 0s——all 仍含 transform / opacity，按规范正在
// 跑的过渡不会取消，下一帧量到的是半路位置。所以先设 transition:none 并强制一次排版（量 rect）把过渡真正
// 取消在终态，再清回空（此刻值已不变，不会起新过渡）。 / In a real browser clearing only the inline
// transition falls back to the default transition: all 0s — all still covers transform / opacity, so per spec
// a running transition is not cancelled and the next frame would measure a half-way spot. So set
// transition:none and force one layout (a rect read) to truly cancel at the end state, then clear back to
// empty (the values no longer change, so no new transition starts).
function boardSettle() {
  var cut = [];
  while (boardAnim.length > 0) {
    var a = boardAnim[boardAnim.length - 1];
    boardFinish(a);
    if (!a.leaving) {
      a.el.style.transition = "none";
      cut.push(a.el);
    }
  }
  if (cut.length === 0) return;
  cut[0].getBoundingClientRect();
  for (var i = 0; i < cut.length; i++) cut[i].style.transition = "";
}
// soft 帧（#1347 评审打回）：CI 拉回与展开日志的回包会拿同一帧数据（last）整帧重画。这一拍常落在刚到的
// 动画开始后十几毫秒，开头若照常 boardSettle，整帧的 FLIP 与状态动效全被跳到终态（评审实测：卡进卡住列
// 3ms 时 class 与 transform 还在、14ms 全没）。soft 帧跳过收尾，让在途动画按自己的事件 / 计时器走完；
// 数据没变，量到的旧位置等于带 transform 的当前位置，位移为零，也不会重起 FLIP。
// / Soft frames (#1347 review bounce): the CI refetch and the log-expansion response redraw the whole board
// from the same frame data (last). That lands a dozen milliseconds into animations that just started, and a
// regular boardSettle there jumps the whole frame's FLIP and state motion to their end states (the review
// measured the class and transform alive at 3ms, all gone at 14ms). A soft frame skips the settle and lets
// in-flight animations finish on their own events / timers; the data is unchanged, so the measured old spot
// equals the transformed current spot, the offset is zero, and no FLIP restarts either. A leave fade in flight
// stays in its column the same way (#1372: the tail cleanup in renderBoard skips nodes still fading).
// 挂收尾：结束事件或兜底计时器——transitionend 配 450ms（#1345 的过渡），animationend 配时长最长的动画加
// 200ms（#1347：抖动 .6s 先结束，光 1.2s 后结束，只有 board-glow 的 animationend 摘得到 class）。reduced-motion
// 的全局 transition:none / animation:none 会让这两个事件都不触发，计时器必须有。only 是可选的 animationName
// 过滤：抖动的 animationend 先到，不能让它提前收尾。
// / Hanging the finishers: an end event or a fallback timer — transitionend with 450ms (#1345's transitions),
// animationend with the longest animation plus 200ms (#1347: the shake lasts .6s and ends first, the glow 1.2s,
// so only board-glow's animationend may strip the class). reduced-motion's global transition:none /
// animation:none keeps both events from firing, so the timers are required. only is an optional animationName
// filter: the shake's animationend arrives first and must not finish early.
function boardWait(a, ev, ms, only) {
  var fin = function () {
    boardFinish(a);
  };
  // only 只过滤事件路径：计时器回调没有事件参，照原样直通收尾（reduced-motion 全靠它）。
  // / only filters the event path alone: the timer callback carries no event and finishes unfiltered
  // (reduced-motion relies on it).
  var evt = only
    ? function (e) {
      if (!e || e.animationName !== only) return;
      fin();
    }
    : fin;
  a.el.addEventListener(ev || "transitionend", evt);
  a.timer = setTimeout(fin, ms || 450);
}
// 换列 FLIP（单卡）：新位置已排版，transform 先把卡放回旧位置（无过渡），下一帧挂过渡并清 transform，卡
// 就从旧位置滑到新位置；transform 只写在 li 上，内层 .board-card 的 hover translateY 不受影响。
// / Column-change FLIP (one card): the new spot is already laid out, so transform first puts the card back at
// its old one (no transition), the next frame adds the transition and clears the transform, and the card
// slides across; the transform rides the li alone, never touching the inner .board-card's hover translateY.
function boardFly(el, dx, dy) {
  var a = { el: el, timer: null, done: false, leaving: false };
  el.style.transform = "translate(" + dx + "px," + dy + "px)";
  boardAnim.push(a);
  requestAnimationFrame(function () {
    if (a.done) return;
    a.el.style.transition = "transform 400ms ease-out";
    a.el.style.transform = "";
  });
  boardWait(a);
}
// 进场淡入（单卡）：起点 opacity 0 + scale .96（.board-enter），下一帧摘掉起点 class，过渡回原样。
// / Entering fade (one card): the start is opacity 0 + scale .96 (.board-enter), the next frame strips the
// start class and it transitions back to normal.
function boardEnterLi(el) {
  el.className = "board-enter board-enter-active";
  var a = { el: el, timer: null, done: false, leaving: false };
  boardAnim.push(a);
  requestAnimationFrame(function () {
    if (a.done) return;
    a.el.classList.remove("board-enter");
  });
  boardWait(a);
}
// 离场淡出（单卡）：放回原来的列，position:absolute 停在旧 rect 上（淡出期间不占列内位置，列高不跳），
// 下一帧挂 .board-leave 过渡到 opacity 0；aria-hidden 与卡内链接 tabIndex=-1（href 不动）立刻设，淡出期间
// 没有什么还能被聚焦。 / Leaving fade (one card): back into its old column, position:absolute at the old rect
// (no flow slot while it fades, the column height never jumps), the next frame adds .board-leave and it
// transitions to opacity 0; aria-hidden and tabIndex=-1 on the card's links (href untouched) go on at once, so
// nothing inside stays focusable during the fade.
// #1372：列侧（heights 是 renderBoard 改动 DOM 前量的列高）。这一列的空态这一帧按数据已经露出，先藏回去——
// 露着时 ul 整体下移一行字高，绝对定位的卡会被顶出 ul 上沿裁掉卡头；再给 ul 挂离场前量到的 min-height
// （同一个 ul 已经有就不覆盖，一帧里多张卡离场用第一次量的值），ul 是 overflow-y:auto 的滚动容器，最后
// 一张卡一转绝对定位列就塌到 0 高、把淡出中的卡整个裁掉。两样都记在档案上，boardFinish 摘掉节点后经
// boardRelease 清回来；打断与 reduced-motion 不走这里，照旧立即移除、空态立即出现。
// / #1372: the column side (heights holds the column heights renderBoard measured before touching the DOM).
// This column's empty state already came out with this frame's data — hide it first: with it showing the ul
// sits a text line lower and the absolute card is pushed past the ul's top edge, its header clipped; then hang
// the pre-leave min-height on the ul (never overwriting one already there — several cards leaving in one frame
// share the first reading), because the ul is an overflow-y:auto scroll container and collapses to height 0 once
// its last card turns absolute, clipping the whole fading card. Both ride on the record, and boardFinish clears
// them through boardRelease once the node is removed; interrupts and reduced-motion never come here and still
// drop the node at once with the empty state shown immediately.
function boardFadeOut(el, ul, rect, heights) {
  var key = boardKeyOf(ul);
  var empty = key !== "" ? document.getElementById("bd-e-" + key) : null;
  if (empty && !empty.hidden) empty.hidden = true;
  var h = heights !== null && key !== "" ? heights[key] : null;
  if (!ul.style.minHeight && h && h.height > 0) ul.style.minHeight = h.height + "px";
  ul.appendChild(el);
  // 位移 = 离场前卡与 ul 的差（同一时刻量，与页面滚动无关）+ 当时的列内 scrollTop（绝对定位的卡随列内容滚动）；
  // 量不到列（旧测试替身没有 id）才退回此刻的 ul rect。 / Offset = the pre-leave card-to-ul difference (read at
  // the same moment, independent of page scroll) + the in-column scrollTop back then (an absolute card scrolls
  // with the column's content); only when the column wasn't measured (older doubles lack ids) fall back to the
  // ul's rect now.
  var u = h ? h : ul.getBoundingClientRect();
  var sy = h ? h.scroll : 0;
  el.style.position = "absolute";
  el.style.left = "0px";
  el.style.top = "0px";
  el.style.width = rect.width + "px";
  el.style.transform = "translate(" + (rect.left - u.left) + "px," + (rect.top - u.top + sy) + "px)";
  boardAttr(el, "aria-hidden", "true");
  if (typeof el.querySelectorAll === "function") {
    var as = el.querySelectorAll("a");
    for (var i = 0; i < as.length; i++) as[i].tabIndex = -1;
  }
  var a = { el: el, timer: null, done: false, leaving: true, ul: ul };
  boardAnim.push(a);
  requestAnimationFrame(function () {
    if (a.done) return;
    a.el.classList.add("board-leave");
  });
  boardWait(a);
}
// 这张卡还有没收尾的离场档案吗（#1372）：renderBoard 的尾部清理靠它认出软帧里还在淡出的节点，那些不摘。
// / Does this card still hold an unfinished leave record (#1372)? renderBoard's tail cleanup uses it to tell the
// nodes still fading on a soft frame apart — those are not dropped.
function boardLeavingLive(el) {
  for (var i = 0; i < boardAnim.length; i++) {
    if (boardAnim[i].leaving && boardAnim[i].el === el && !boardAnim[i].done) return boardAnim[i];
  }
  return null;
}
// #1347 状态动效（单卡）：刚合并 / 刚卡住的收尾档案。fx 标记让 boardFinish 顺手摘掉状态 class；动画画在
// 内层 .board-card 与它的伪元素上，收尾等最长的光（1.2s）：animationend 从内层冒泡到 li，但抖动 .6s 先结束，
// 只有 board-glow 名字对上才收（boardWait 的 only 过滤），兜底计时器由调用方按「延迟 + 光时长 + 200ms」传入
// （滑动卡 400 + 1200 + 200 = 1800ms，原地 1400ms）。reduced-motion 下 animationend 不会来，计时器必须撑住。
// / #1347 state motion (one card): the finisher record for just-merged / just-stuck. The fx mark makes
// boardFinish strip the state class too; the animation paints the inner .board-card and its pseudo-element,
// and the finisher waits for the longest animation, the glow (1.2s): animationend bubbles from the inner
// element up to the li, but the shake ends first at .6s, so only a matching board-glow name finishes
// (boardWait's only filter), and the caller passes the fallback timer as delay + glow duration + 200ms
// (1800ms for a sliding card, 1400ms in place). Under reduced-motion animationend never arrives, so the
// timer has to carry it.
// 这张卡还有没收尾的 #1347 状态动效档案吗（renderBoard 据此决定保住内层 .board-card 节点）。 / Does this
// card still hold an unfinished #1347 state-motion record (renderBoard keeps the inner .board-card node if so)?
function boardFxLive(el) {
  for (var i = 0; i < boardAnim.length; i++) {
    if (boardAnim[i].el === el && boardAnim[i].fx && !boardAnim[i].done) return true;
  }
  return false;
}
function boardFx(el, ms) {
  var a = { el: el, timer: null, done: false, leaving: false, fx: true };
  boardAnim.push(a);
  boardWait(a, "animationend", ms || 1400, "board-glow");
}
// #1347 滚动计数：顶部四个统计数字从上一个目标值滚到新目标值（约 400ms，rAF 时间戳线性插值，Math.round 落
// 整），textContent 写入（ADR 0020）。boardTickFrom 记每个数字 id 的「上一个目标值」——新帧打断时先跳回旧
// 目标值再重新滚，数字不从半路起跳；boardTickGen 是每个 id 的代次号，新帧 +1，旧帧还在排队的回调一看代次
// 不符就退出（cancelAnimationFrame 旧浏览器可能没有，代次兜底）。motion 为假（reduced-motion、别的路由、
// 首帧）直接写终值，一帧都不滚。 / #1347 rolling counters: the top four stats roll from the previous target
// to the new one (~400ms, linear interpolation over the rAF timestamp, Math.round to land), written through
// textContent (ADR 0020). boardTickFrom remembers each counter id's previous target — a new frame first jumps
// back to that old target and rolls again, so the number never starts from a half-way spot; boardTickGen is a
// per-id generation: a new frame bumps it and a stale queued callback bails out once the generation no longer
// matches (cancelAnimationFrame may not exist in older browsers, the generation backs it up). With motion
// false (reduced-motion, another route, the first frame) the terminal value is written directly, no rolling.
var boardTickFrom = {};
var boardTickGen = {};
var boardTickRaf = {};
function boardTick(el, to, motion) {
  var v = typeof to === "number" && isFinite(to) && to >= 0 ? Math.floor(to) : 0;
  var id = typeof el.id === "string" && el.id !== "" ? el.id : "?";
  // 软帧（CI 回包 / 日志展开，同一帧数据）目标值没变、正朝它滚着：直接返回，不加代次、不取消 rAF、不写字，
  // 在途的滚动照常走完。 / A soft frame (CI reply / log expand, same frame data) with the target unchanged and a
  // roll already heading there: return outright — no generation bump, no rAF cancel, no write — so the
  // in-flight roll runs to its end.
  if (motion && boardTickFrom[id] === v && boardTickRaf[id] !== null && boardTickRaf[id] !== undefined) return;
  var gen = (boardTickGen[id] || 0) + 1;
  boardTickGen[id] = gen;
  var write = function (n) {
    el.textContent = boardCount(n);
  };
  var stop = function () {
    if (boardTickRaf[id] !== null && boardTickRaf[id] !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(boardTickRaf[id]);
    }
    boardTickRaf[id] = null;
  };
  if (!motion) {
    stop();
    boardTickFrom[id] = v;
    write(v);
    return;
  }
  var from = typeof boardTickFrom[id] === "number" && isFinite(boardTickFrom[id]) && boardTickFrom[id] >= 0 ? boardTickFrom[id] : v;
  if (from === v) {
    stop();
    boardTickFrom[id] = v;
    write(v);
    return;
  }
  stop();
  // 开滚前就把这次的终值记成「上一个目标值」：滚到半路（或后台标签页 rAF 停着）来新帧，跳回的是它而不是
  // 上上次落定的值。 / Record this target as the "previous target" before rolling starts: a new frame arriving
  // mid-roll (or while a background tab has rAF paused) jumps back to it, not to the value settled before it.
  boardTickFrom[id] = v;
  write(from);
  var start = null;
  var step = function (ts) {
    if (boardTickGen[id] !== gen) return;
    var now = typeof ts === "number" && isFinite(ts) ? ts : Date.now();
    if (start === null) start = now;
    var k = (now - start) / 400;
    if (k >= 1) {
      boardTickRaf[id] = null;
      boardTickFrom[id] = v;
      write(v);
      return;
    }
    write(Math.round(from + (v - from) * k));
    boardTickRaf[id] = requestAnimationFrame(step);
  };
  boardTickRaf[id] = requestAnimationFrame(step);
}
// 看板页（#1303，show 每帧调，跟随 2 秒 SSE 快照）：只读地画顶部四个统计、并发位置条与五列。列归类与计数
// 用服务端算好的 board，页面不重算（ADR 0018 只画不判）；snap.board 缺席（老服务端）当全空看板，不抛错。
// 位置条格数照 snap.infra.max（≥1 才认，读不到只画占用格），占用格是 running 里 slotState !== "ci-waiting"
// 的交付（等 CI 的不占位置），busy 多于格数时格子跟着加——越界在跑的交付宁可可见也不藏。 / The board page
// (#1303, called by show every frame riding the 2-second SSE snapshot): read-only drawing of the top four
// counters, the parallel slot bar and the five columns. Classification and counts ride the server's board, never
// recomputed here (ADR 0018 draws, never judges); a missing snap.board (an older server) reads as an empty board
// without throwing. The slot bar's cell count follows snap.infra.max (only ≥1 counts; without it only occupied
// cells draw); occupied cells are running deliveries with slotState !== "ci-waiting" (a CI wait holds no slot),
// and busy beyond max grows the bar — an over-capacity running delivery stays visible instead of hidden.
function renderBoard(snap, soft) {
  var board = snap.board || {};
  var counts = board.counts || {};
  var cols = board.columns || {};
  // #1347：顶部四个统计改走滚动计数（boardTick）。motion 先在这里取一次（后面的 FLIP 复用同一个值）；
  // cm = 动效开且上一帧真画过看板——首帧与动效关着都直接落终值，不滚。 / #1347: the top four counters now
  // roll through boardTick. motion is read once here (the FLIP below reuses the same value); cm = motion on
  // AND the last frame really drew the board — the first frame and motion-off land straight on the terminal
  // value without rolling.
  var motion = boardMotion();
  var cm = motion && boardSeen !== null;
  boardTick(document.getElementById("bd-n-merged"), counts.mergedToday, cm);
  boardTick(document.getElementById("bd-n-running"), counts.running, cm);
  boardTick(document.getElementById("bd-n-review"), counts.review, cm);
  boardTick(document.getElementById("bd-n-stuck"), counts.stuck, cm);
  // 静态标签每帧照文案包回填（幂等，页面语言不变）。 / Static labels refill from the copy bundle every frame
  // (idempotent — the page language never changes).
  document.getElementById("bd-l-merged").textContent = BD.c.merged;
  document.getElementById("bd-l-running").textContent = BD.c.running;
  document.getElementById("bd-l-review").textContent = BD.c.review;
  document.getElementById("bd-l-stuck").textContent = BD.c.stuck;
  var busy = (snap.running || []).filter(function (r) {
    return r && r.slotState !== "ci-waiting";
  });
  var max = snap.infra && typeof snap.infra.max === "number" && snap.infra.max >= 1 ? snap.infra.max : null;
  var bar = document.getElementById("board-slots");
  bar.textContent = "";
  var n = max === null ? busy.length : Math.max(max, busy.length);
  for (var i = 0; i < n; i++) {
    var r = busy[i];
    // #1343：带日志名且议题号合法的忙碌格画成可展开的 <details>（slotCell，内容自带），空闲格与不带日志 /
    // 坏议题号的忙碌格照旧是 span（fail-closed：坏号不给展开控件）。 / #1343: a busy cell with a log name and a
    // valid issue number draws as an expandable <details> (slotCell, content included); idle cells and busy ones
    // without a log / with a bad number stay spans (fail-closed: a bad number earns no expansion control).
    if (r && typeof r.sessionLog === "string" && r.sessionLog !== "" && isIssueNum(r.issue)) {
      bar.appendChild(slotCell(r));
      continue;
    }
    var cell = document.createElement("span");
    if (r) {
      cell.className = "board-slot board-slot-busy";
      cell.appendChild(slotRing(r, false));
    } else {
      cell.className = "board-slot board-slot-idle";
      cell.appendChild(slotRing(r, true));
    }
    bar.appendChild(cell);
  }
  // #1345：先打断——上一帧还在进行的动画全部跳到终态、正在淡出的卡摘掉，再量旧位置（soft 帧例外，见
  // boardSettle 注释）。motion 关着（别的路由 / reduced-motion）就不量、不画，离开的卡直接消失。
  // / #1345: interrupt first — every in-flight animation from the last frame jumps to its end state and
  // fading cards drop, then old spots get measured (soft frames skip this, see boardSettle's comment). With
  // motion off (another route / reduced-motion) nothing is measured or animated, and a leaving card is
  // simply gone.
  if (!soft) boardSettle();
  var prev = motion ? boardMeasure() : null;
  // #1372：同一时刻（也在改动 DOM 之前）量五列的列高，离场淡出期间撑住列。 / #1372: the five column heights
  // measured at the same moment (also before the DOM changes) hold the columns up during a leave fade.
  var heights = motion ? boardHeights() : null;
  if (motion) boardHold(cols, prev, heights);
  var present = {};
  var nextPool = {};
  var nextHome = {};
  var lists = [];
  var flips = [];
  // #1347 状态动效的候选先收集、FLIP 之后才挂 class——同一帧这张卡做不做滑动（flew）要等位移算完才知道，
  // 延迟 class 与兜底计时时长都由它定。 / The #1347 state-motion candidates are collected first and their
  // classes hang only after the FLIP — whether the same card also slides this frame (flew) is known only
  // once the offsets are computed, and both the delay class and the fallback duration hang off it.
  var fxLater = [];
  var flew = {};
  for (var j = 0; j < BD_COL_KEYS.length; j++) {
    var k = BD_COL_KEYS[j];
    document.getElementById("bd-h-" + k).textContent = BD.cols[k];
    var cards = Array.isArray(cols[k]) ? cols[k] : [];
    // #1344：列头数量徽章填该列卡片数。 / #1344: the column head's count badge takes that column's card count.
    document.getElementById("bd-cnt-" + k).textContent = String(cards.length);
    var empty = document.getElementById("bd-e-" + k);
    empty.textContent = BD.empty[k];
    var list = document.getElementById("bd-list-" + k);
    // 验收补修：列上挂着离场 min-height（boardHold 刚挂的，或软帧里还在淡出的）就先藏着空态，等离场节点移除后由
    // boardRelease 补判——不让后面 FLIP 量 rect 的强制排版在空态露着时进行。 / Acceptance fix: while the
    // column carries a leave min-height (just hung by boardHold, or a fade still running in a soft frame) the empty
    // state stays hidden, re-judged by boardRelease once the leaving node is gone — the forced layout of the FLIP
    // rect reads below never runs with it showing.
    empty.hidden = cards.length > 0 || (motion && !!list.style.minHeight);
    // #1345 验收补修：列不再先清空再挂回——清空会让节点每帧被摘下（MutationObserver 每帧见全部 li 移除再加回），
    // 也让清空后的强制排版把列内 scrollTop 截到 0。真浏览器就地对齐（insertBefore），只有缺 insertBefore 的旧
    // 测试替身才退回清空重挂。 / #1345 acceptance fix: a column no longer empties then re-mounts — emptying
    // detached every node each frame (a MutationObserver saw every li removed and re-added) and let a forced
    // layout on the emptied column clamp its scrollTop to 0. Real browsers reconcile in place (insertBefore);
    // only the older test double lacking insertBefore falls back to empty-and-remount.
    var inPlace = typeof list.insertBefore === "function" && list.children != null;
    if (!inPlace) list.textContent = "";
    lists.push({ ul: list, n: cards.length });
    for (var m = 0; m < cards.length; m++) {
      var c = cards[m];
      // #1345：按议题号复用上一帧的同一个 li（跨列也一样——append 已在 DOM 里的节点就是移动），内容照新
      // 数据重画；号不过 isIssueNum 的卡不记账、每帧新建（data-issue 只写验过的号，ADR 0020）。
      // / #1345: reuse the same li as the last frame by issue number (across columns too — appending a node
      // already in the DOM moves it), redrawing the content from the new data; a card whose number fails
      // isIssueNum stays untracked and rebuilds every frame (data-issue only ever carries checked numbers,
      // ADR 0020).
      var num = isIssueNum(c.issue) ? String(c.issue) : "";
      var li = num !== "" && boardPool[num] && !nextPool[num] ? boardPool[num] : null;
      // 复用的 li 不在这里清空：要不要保住内层 .board-card 节点见下方 keep。 / A reused li is not emptied
      // here: whether the inner .board-card node is kept is decided by keep below.
      if (li === null) {
        li = document.createElement("li");
        if (num !== "") boardAttr(li, "data-issue", num);
      }
      // #1348：li 只挂外层 div.board-card，详情 div 追加进容器、排在整卡链接后面。 / #1348: the li mounts the
      // outer div.board-card alone; the detail div appends into the container, after the whole-card link.
      var card = boardCard(c, snap.at, k);
      var d = boardDetail(c, k);
      if (d) card.appendChild(d);
      // #1347 二次评审打回：li 还有在途的状态动效（只有软帧会留下，常规帧开头 boardSettle 已收尾）时，内层
      // .board-card 不换节点——发光伪元素与抖动都画在它上面，换节点会让 CSS 动画从头重跑（抖两次、光被兜底
      // 计时器半路摘掉）。改把新卡的 className 与子节点移进旧节点。 / #1347 second review bounce: while the li
      // still has an in-flight state animation (only soft frames leave one; a regular frame's opening
      // boardSettle already finished it), the inner .board-card keeps its node — the glow pseudo-element and the
      // shake paint on it, and swapping the node restarts the CSS animations (a second shake, a glow cut
      // mid-way by the fallback timer). Instead the new card's className and children move into the old node.
      var keep = li.children != null && li.children.length === 1 && boardFxLive(li) ? li.children[0] : null;
      if (keep !== null && typeof keep.className === "string" && keep.className.split(" ").indexOf("board-card") >= 0) {
        keep.className = card.className;
        keep.textContent = "";
        var src = card.childNodes != null ? card.childNodes : card.children;
        while (src.length > 0) keep.appendChild(src[0]);
      } else {
        li.textContent = "";
        li.appendChild(card);
      }
      // 已在第 m 位就不动（节点不摘不挂）；否则插到第 m 位前面（跨列也是移动）。 / Already at slot m means
      // untouched (never detached nor re-mounted); otherwise it inserts before slot m (a move, across columns too).
      if (!inPlace) list.appendChild(li);
      else if (list.children[m] !== li) list.insertBefore(li, list.children[m] || null);
      if (num !== "") {
        present[num] = true;
        nextPool[num] = li;
        nextHome[num] = list;
        // FLIP 的新位置等五列全部落定后再统一量（见循环后），不在挂卡途中读 rect——途中读会强制排版半截列。
        // / FLIP's new spots get measured together once all five columns settle (after the loop), never
        // mid-mount — a read there forces a layout of a half-built column.
        if (motion && prev !== null && prev[num]) flips.push({ li: li, num: num });
        // 进场淡入只给动效开启、且上一帧确实画过看板时的新卡（首帧与「上一帧不可见」都不淡入）。
        // / The enter fade goes only to new cards while motion is on and the last frame really drew the
        // board (neither the first frame nor one after an invisible frame fades in).
        if (motion && boardSeen !== null && !boardSeen[num]) boardEnterLi(li);
        // #1347 状态动效：上一帧在别的列、这一帧进「已合并」（绿光）或「卡住」（一次抖动加红光）的卡记进
        // 候选（class 等五列落定、FLIP 位移算完后统一挂，见 fxLater）。首帧（boardSeen 为 null）与动效关着
        // 都不挂。列键从 boardHome 的 ul id 取（bd-list-<键>），取不到（旧测试替身没有 id）就当作没换列，
        // 宁可不动。 / #1347 state motion: a card that sat in a different column last frame and lands in
        // "merged" (green glow) or "stuck" (one shake plus red glow) joins the candidates (classes hang
        // together once all five columns settle and the FLIP offsets are computed, see fxLater). Neither the
        // first frame (boardSeen null) nor motion-off hangs one. The column key comes off boardHome's ul id
        // (bd-list-<key>); when unreadable (older test doubles lack ids) treat it as no column change —
        // better still than sorry.
        if (motion && boardSeen !== null && boardSeen[num] && (k === "merged" || k === "stuck") && boardHome[num]) {
          var wasKey = boardKeyOf(boardHome[num]);
          if (wasKey !== "" && wasKey !== k) fxLater.push({ li: li, num: num, merged: k === "merged" });
        }
      }
    }
  }
  // #1345：每列第 n 位之后剩下的是本帧不再出现的旧节点（换列的早被 insertBefore 挪走了），摘掉；随后才统一
  // 量新位置做 FLIP（先写后读，只排版一次）。 / #1345: whatever sits past slot n in each column is an old node
  // this frame no longer shows (column changers were already moved off by insertBefore), so drop it; only then
  // read every new spot for the FLIP (all writes before reads, a single layout).
  // #1372 验收打回：还在淡出的离场节点不在这里摘，交给它自己的 transitionend / 450ms 兜底收尾。它们只会出现在
  // 软帧里（常规帧开头的 boardSettle 已经收尾），而软帧（CI 回包 / 日志展开）画的就是上一帧的同一份数据，在途
  // 动画本该走完；原先在这里摘掉，待审列的 PR 集合一变就重拉 CI，回包只要落在 400ms 淡出结束之前，那一列的
  // 离场淡出就整段看不见（演示与验收实测回包只要几十毫秒，列当场塌成空态）。第 n 位之后从尾部往前摘、只跳过
  // 这些淡出中的：别处的多余节点（号没过校验、每帧新建的旧卡）照摘，第 n 位之前是本帧的卡，不碰。
  // / #1372 acceptance bounce: a node still fading out is not dropped here — it is left to its own transitionend /
  // 450ms fallback. Such nodes only exist on a soft frame (a regular frame's opening boardSettle already finished
  // them), and a soft frame (CI reply / log expansion) paints the very same data as the last frame, where in-flight
  // motion is meant to run its course; dropping them here meant any change to the review column's PR set refetched
  // CI, and a reply landing before the 400ms fade ended hid that column's whole leave fade (the demo and the
  // acceptance measured the reply within tens of milliseconds — the column collapsed into its empty state at
  // once). Past slot n the walk goes from the tail and skips only the fading ones: every other leftover (an
  // unchecked number's per-frame rebuild) still drops, and slots before n are this frame's own cards, never
  // touched.
  for (var q = 0; q < lists.length; q++) {
    var ul = lists[q].ul;
    if (ul.children == null) continue;
    for (var t = ul.children.length - 1; t >= lists[q].n; t--) {
      var tail = ul.children[t];
      if (boardLeavingLive(tail)) continue;
      ul.removeChild(tail);
    }
  }
  // FLIP 的 L-I-P：Last 量新 rect，Invert 按旧 rect 算位移把 transform 摆回起点，Play 交给 boardFly 的下一帧。
  // 先把所有 rect 读完再写 transform，读写不交错。只动位置变了的卡。 / FLIP's L-I-P: Last reads the new rect,
  // Invert parks transform at the offset from the old rect, Play rides boardFly's next frame. Every rect is
  // read before any transform is written, so reads and writes never interleave. Only moved cards animate.
  var rects = [];
  for (var f = 0; f < flips.length; f++) rects.push(flips[f].li.getBoundingClientRect());
  for (var g = 0; g < flips.length; g++) {
    var dx = prev[flips[g].num].left - rects[g].left;
    var dy = prev[flips[g].num].top - rects[g].top;
    if (dx !== 0 || dy !== 0) {
      boardFly(flips[g].li, dx, dy);
      flew[flips[g].num] = true;
    }
  }
  // #1347 状态动效（评审打回后的时机）：class 到这里才挂——同一帧还做了滑动的卡加 board-fx-delay，让发光与
  // 抖动延到滑动落定（400ms，与 FLIP 时长一致）再开始，光不再被滑动吃掉半程；没有滑动的（两列坐标相同等）
  // 不加延迟。兜底计时器按「延迟 + 光 1.2s + 200ms」给：滑动卡 1800ms、原地 1400ms。class 挂在 li 上，动画
  // 画在内层 .board-card 与它的伪元素，不碰 li 的 FLIP 内联 transform。
  // / #1347 state motion (timing after the review bounce): classes hang here — a card that also slides this
  // frame takes board-fx-delay so the glow and shake start only once the slide lands (400ms, matching the
  // FLIP duration), the light no longer half-spent inside the slide; without a slide (equal column
  // coordinates and such) no delay. The fallback timer is given as delay + glow 1.2s + 200ms: 1800ms for a
  // sliding card, 1400ms in place. The class rides the li while the animation paints the inner .board-card
  // and its pseudo-element, never the li's FLIP inline transform.
  for (var fxi = 0; fxi < fxLater.length; fxi++) {
    var fc = fxLater[fxi];
    boardClassAdd(fc.li, fc.merged ? "board-just-merged" : "board-just-stuck");
    var fxWait = 1400;
    if (flew[fc.num]) {
      boardClassAdd(fc.li, "board-fx-delay");
      fxWait = 1800;
    }
    boardFx(fc.li, fxWait);
  }
  // #1345：离板淡出：上一帧有、这一帧没有的议题号。motion 开着就放回原列、绝对定位在旧 rect 上淡出（列高
  // 不跳），450ms 后 boardFinish 把节点摘掉；motion 关着时上面的尾部清理已把节点摘走。#1372：淡出期间那一列
  // 挂离场前量到的 min-height、空态藏着，节点摘掉后才清、才露（见 boardFadeOut）。
  // / #1345: the leaving fade: numbers the last frame had and this one hasn't. With motion on the li returns
  // to its old column, absolutely positioned at the old rect while it fades (the column height never jumps),
  // and boardFinish drops the node after 450ms; with motion off the tail cleanup above already detached it.
  // #1372: for the fade that column carries the pre-leave min-height with its empty state hidden, both released
  // only once the node is gone (see boardFadeOut).
  if (motion) {
    for (var num2 in boardPool) {
      if (!Object.prototype.hasOwnProperty.call(boardPool, num2) || present[num2]) continue;
      if (prev !== null && prev[num2] && boardHome[num2]) boardFadeOut(boardPool[num2], boardHome[num2], prev[num2], heights);
    }
  }
  boardPool = nextPool;
  boardHome = nextHome;
  boardSeen = motion ? present : null;
  // #1305（验收标准 3）：待审 PR 号集合变化、且当前就在看板页，才重新拉 CI——show 每 2 秒调一次本函数，
  // fetch 不能无条件放进去。key 先记下再拉：进路由时 route() 也按同一 key 预记，首帧看到没变就不双拉。
  // / #1305 (acceptance 3): only a changed review PR-number set, while actually on the board page, refetches CI —
  // show calls this every 2 seconds, a fetch can't sit here unconditionally. The key records before fetching:
  // route() pre-records the same key on entering, so the first frame sees no change and doesn't double-fetch.
  if (visibleRoute === "route-board") {
    var rk = boardReviewKey(cols);
    if (rk !== boardCiKey) {
      boardCiKey = rk;
      loadBoardCi();
    }
  }
  // #1331：看板路由区块里还有项目经验规则区块（#1332 起住在规则卡的 board-rules-lessons 子容器里），每帧跟着
  // 画（renderLessons 自己兜坏形状）。 / #1331: the board route also carries the project-lessons section (since
  // #1332 living in the rules card's board-rules-lessons sub-container), drawn along every frame (renderLessons
  // guards its own shapes).
  renderLessons(snap);
}
// 项目经验规则区块（#1331，show 每帧经 renderBoard 调，跟随 2 秒 SSE 快照）：照快照 lessons 画候选与已生效
// 规则两组。文本、议题号、次数来自 agent 输出或手写文件，一律不可信、只用 textContent，议题号不做成链接、
// 也从不拼进 HTML 标记（ADR 0018）；id 进 URL 前先过 /^[0-9a-f]{12}$/（与服务端同口径，fail-closed——候选文件
// 是本地文件但快照是服务端序列化再经网络来的，形状判不过就不画操作）。规则里 id 为 null 的是手写行，没有
// 删除入口（删手写规则请直接编辑 lessons.md，ADR 0021 的口径是接口只管带标记的采纳行）。overLimit 为真亮
// 超长提示（快照字段叫 overLimit，不是议题正文写的 lessons.truncated）；error 非空亮读失败提示、绝不当成
// 空列表静默（fail-closed）——corrupt 是结构坏、unreadable 是整个读不了，各用自己的文案。每组空了亮空态；
// 列表每帧重建（按钮跟表格同款，busy 查 actBusy），结果提示 actNote 落在静态的规则卡（section.board-rules，
// #1332 起教训区块住在里面）。弹窗开着时
// 区块照常重画不影响弹窗（弹窗是原生 <dialog>，独立于本节）。 / The project-lessons section (#1331, called
// by renderBoard every frame riding the 2-second SSE snapshot): draws the candidates and effective rules groups
// from the snapshot's lessons. Text, issue numbers and counts come from agent output or a hand-written file —
// all untrusted, textContent only, issue numbers never become links and nothing is ever spliced into markup (ADR 0018);
// an id passes /^[0-9a-f]{12}$/ before entering a URL (the server's own gate, fail-closed — the candidates file
// is local but the snapshot was serialized server-side and traveled the network, so a shape failing its check
// draws no operations). A rule with a null id is a hand-written line and gets no delete entry (delete a
// hand-written rule by editing lessons.md — ADR 0021 scopes the routes to the marker-carrying adopted lines).
// A true overLimit lights the over-limit note (the snapshot field is overLimit, not the issue body's
// lessons.truncated); a non-empty error lights the read-failure note and is never read as a quiet empty list
// (fail-closed) — corrupt is a broken structure, unreadable can't be read at all, each with its own copy. An
// empty group lights its empty state; the lists rebuild every frame (buttons ride the tables' pattern, busy
// consults actBusy) while actNote lands the result in the static rules card (a section.board-rules, hosting the
// lessons section since #1332). An open dialog doesn't mind the
// section redrawing (a native <dialog>, independent of it).
function renderLessons(snap) {
  var box = snap.lessons && typeof snap.lessons === "object" ? snap.lessons : {};
  var cands = Array.isArray(box.candidates) ? box.candidates : [];
  var rules = Array.isArray(box.rules) ? box.rules : [];
  document.getElementById("lx-heading").textContent = LX.title;
  document.getElementById("lx-pending-h").textContent = LX.pendingH;
  document.getElementById("lx-rules-h").textContent = LX.rulesH;
  var over = document.getElementById("lx-over");
  over.hidden = box.overLimit !== true;
  over.textContent = LX.over;
  var err = document.getElementById("lx-error");
  var errText = "";
  if (box.error === "corrupt") errText = LX.errCorrupt;
  else if (box.error === "unreadable") errText = LX.errUnreadable;
  err.hidden = errText === "";
  err.textContent = errText;
  var cList = document.getElementById("lx-cand-list");
  cList.textContent = "";
  var cEmpty = document.getElementById("lx-cand-empty");
  cEmpty.textContent = LX.pendingEmpty;
  cEmpty.hidden = cands.length > 0;
  for (var i = 0; i < cands.length; i++) cList.appendChild(lessonCandItem(cands[i]));
  var rList = document.getElementById("lx-rule-list");
  rList.textContent = "";
  var rEmpty = document.getElementById("lx-rule-empty");
  rEmpty.textContent = LX.rulesEmpty;
  rEmpty.hidden = rules.length > 0;
  for (var j = 0; j < rules.length; j++) rList.appendChild(lessonRuleItem(rules[j]));
}
// 一条待批准候选的行（每行一个函数，闭包只捕获本行的局部值——列表循环里直接写回调会全捕获到最后一行的
// var）。文本与 meta（议题号 #n、次数）只走 textContent；meta 下面、操作钮上面固定一行浅色提示（#1399：候选文本出自
// agent 输出——采纳会把这段文字原样写进 lessons.md、注入以后的提示词，提醒维护者先改写）。提示无条件出现：文本总是
// 来自 agent 输出，meta 整段省略时它照样在；单独用 lx-hint 一个 class，不复用 lx-meta。id 合法才有三个操作钮，
// 采纳走 lessonPost 空体 + confirm，修改后采纳开弹窗（不预订 busy——开弹窗本身不发请求，弹窗提交才发）。行上写
// data-lx-id（照 focusRow 的 data-row-key，只用 setAttribute 写、getAttribute 比，不拼选择器），弹窗关闭后靠它
// 把焦点还回本行第一个未禁用的按钮。 / One pending-candidate row (a function per row so the closures capture
// only that row's locals — callbacks written inline in the list loop would all capture the var of the last row).
// Text and meta (issue numbers #n, the count) go through textContent only; between the meta and the action
// buttons sits a fixed muted hint (#1399: the text comes from agent output — adopting writes it verbatim into
// lessons.md and so into later prompts, so the maintainer is told to rewrite it first). The hint is
// unconditional: the text always comes from agent output, so it stays even when the meta is omitted whole; it
// takes the single class lx-hint and never reuses lx-meta. The three action buttons exist only for a valid id,
// adopt riding lessonPost with an empty body plus a confirm, and adopt-as-edited opening the dialog (no busy
// booking — opening sends nothing, the dialog's submit does). The row carries data-lx-id (like focusRow's
// data-row-key, written with setAttribute and compared with getAttribute, never spliced into a selector) so the
// dialog's close can hand focus back to this row's first enabled button.
function lessonCandItem(c) {
  var li = document.createElement("li");
  li.className = "lx-item";
  var txt = document.createElement("p");
  txt.className = "lx-text";
  txt.textContent = typeof c.text === "string" ? c.text : "";
  li.appendChild(txt);
  var issues = Array.isArray(c.issues) ? c.issues : [];
  var parts = [];
  for (var i = 0; i < issues.length; i++) {
    if (typeof issues[i] === "string" && issues[i] !== "") parts.push("#" + issues[i]);
  }
  if (typeof c.count === "number" && isFinite(c.count) && c.count >= 0) parts.push(c.count === 1 ? LX.countOne : LX.count.split("{n}").join(String(c.count)));
  if (parts.length > 0) {
    var meta = document.createElement("p");
    meta.className = "lx-meta";
    meta.textContent = parts.join(BD.sep);
    li.appendChild(meta);
  }
  var hint = document.createElement("p");
  hint.className = "lx-hint";
  hint.textContent = LX.agentText;
  li.appendChild(hint);
  var id = typeof c.id === "string" && /^[0-9a-f]{12}$/.test(c.id) ? c.id : null;
  if (id !== null) {
    li.setAttribute("data-lx-id", id);
    var adoptPath = "/api/lessons/adopt/" + id;
    var rejectPath = "/api/lessons/reject/" + id;
    var ops = document.createElement("p");
    ops.className = "lx-ops";
    ops.appendChild(opButton(LX.adopt, function (b) { lessonPost(adoptPath, "", LX.confirmAdopt, b); }, adoptPath));
    ops.appendChild(opButton(LX.adoptEdit, function () { openLessonsEdit(id, c.text); }, null));
    ops.appendChild(opButton(LX.reject, function (b) { lessonPost(rejectPath, "", LX.confirmReject, b); }, rejectPath));
    li.appendChild(ops);
  }
  return li;
}
// 一条已生效规则的行：文本只走 textContent；id 合法（采纳行带标记）才有删除钮（lessonPost 空体 + confirm），
// 手写行 id 为 null 不画操作。 / One effective-rule row: text through textContent only; the delete button
// (lessonPost with an empty body plus a confirm) exists only for a valid id (an adopted line carries the
// marker), while a hand-written line's null id draws no operations.
function lessonRuleItem(r) {
  var li = document.createElement("li");
  li.className = "lx-item";
  var txt = document.createElement("p");
  txt.className = "lx-text";
  txt.textContent = typeof r.text === "string" ? r.text : "";
  li.appendChild(txt);
  var id = typeof r.id === "string" && /^[0-9a-f]{12}$/.test(r.id) ? r.id : null;
  if (id !== null) {
    var delPath = "/api/lessons/delete/" + id;
    var ops = document.createElement("p");
    ops.className = "lx-ops";
    ops.appendChild(opButton(LX.del, function (b) { lessonPost(delPath, "", LX.confirmDelete, b); }, delPath));
    li.appendChild(ops);
  }
  return li;
}
// 修改后采纳弹窗的状态：当前候选 id（已过 12 位 hex 校验）、提交锁与请求序号（照 pause 弹窗——慢的旧响应
// 回来序号对不上就整份丢弃）。 / The adopt-as-edited dialog's state: the current candidate id (already past the
// 12-hex check), the submit lock and the request sequence (like the pause dialog — a slow stale response whose
// number no longer matches is dropped whole).
var lxId = null;
var lxBusy = false;
var lxSeq = 0;
// 提交进行中的锁：置位后保存、取消两钮禁用——nonce 往返的窗口里改文本改不了发出去的表单（点下那一刻已
// 捕获）。 / The submitting lock: once set, Save and Cancel both disable — no edit inside the nonce round-trip
// can change the posted form (captured at the click).
function setLessonsBusy(busy) {
  document.getElementById("lx-dlg-save").disabled = busy;
  document.getElementById("lx-dlg-cancel").disabled = busy;
}
// 打开修改后采纳弹窗：id 不过 12 位 hex 不开（fail-closed），文本框预填候选原文、说明与标题回填、错误行清掉
// 再 showModal。 / Opening the adopt-as-edited dialog: an id failing the 12-hex check never opens; the textbox
// prefills the candidate's original text, title and explanation refill, the error line clears, then showModal.
function openLessonsEdit(id, text) {
  if (typeof id !== "string" || !/^[0-9a-f]{12}$/.test(id)) return;
  lxSeq++;
  lxId = id;
  lxBusy = false;
  setLessonsBusy(false);
  document.getElementById("lx-text").value = typeof text === "string" ? text : "";
  document.getElementById("lx-dlg-h").textContent = LX.dlgTitle;
  document.getElementById("lx-dlg-cons").textContent = LX.dlgCons;
  document.getElementById("lx-dlg-save").textContent = LX.dlgSave;
  var err = document.getElementById("lx-dlg-error");
  err.textContent = "";
  err.hidden = true;
  document.getElementById("lessons-dlg").showModal();
}
// 失败收尾（照 pauseBack）：解锁；弹窗已关错误走 toast；开着才写错误行并把焦点放回「取消」按钮。
// / The failure wrap-up (like pauseBack): unlock; a closed dialog sends the error to the toast; only when open
// does the error line fill, with focus back on "Cancel".
function lessonsBack(msg) {
  lxBusy = false;
  setLessonsBusy(false);
  var dlg = document.getElementById("lessons-dlg");
  if (!dlg.open) { toast(msg); return; }
  var err = document.getElementById("lx-dlg-error");
  err.textContent = msg;
  err.hidden = false;
  document.getElementById("lx-dlg-cancel").focus();
}
// 提交修改后采纳（#1331）：先 GET /api/nonce 取一次性 nonce，再 POST /api/lessons/adopt/<id>（nonce 放
// x-sandpipe-nonce 头，表单体 text=<encodeURIComponent 过的文本>， lessonPost 的形状在这里拼而不是先 confirm
// ——弹窗本身就是确认）。点下这一刻定格：subId / subText 先捕获，busy 置位锁死两钮，nonce 回来后拼请求只用
// 捕获值。成功：关弹窗、立即重绘（候选从「待批准」消失、规则进「已生效」）；失败：弹窗里显示服务端的原因
//（照 decide 的 r.text() → JSON.parse 模式，服务端在路由之前拒掉的请求回的是 text/plain），busy 清掉；网络
// 错误显示「操作失败」。 / Submitting the adopt-as-edit (#1331): a one-time nonce from GET /api/nonce first,
// then POST /api/lessons/adopt/<id> (the nonce in the x-sandpipe-nonce header, the form body
// text=<an encodeURIComponent'd text> — the shape is built here rather than going through lessonPost's confirm,
// the dialog itself being the confirmation). Everything freezes at the click: subId / subText captured up front,
// busy set locking both buttons, and the request built only from the captured values once the nonce returns. On
// success: the dialog closes and the view redraws at once (the candidate leaves "pending", the rule joins
// "effective"); on failure the dialog shows the server's reason (decide's r.text() → JSON.parse pattern —
// requests the server turns away before the route answer text/plain), with busy cleared; a network error shows
// "action failed".
function submitLessonsEdit() {
  if (lxId === null || lxBusy) return;
  var subId = lxId;
  var subText = document.getElementById("lx-text").value;
  var seq = lxSeq;
  lxBusy = true;
  setLessonsBusy(true);
  // 照 decide 的 decideFail：非 ok 响应转成带 shown 的拒绝，让后面的 then 全跳过、直达 catch。 / Like decide's
  // decideFail: a non-ok response becomes a rejection carrying shown, skipping every later then straight to
  // catch.
  function lessonsFail(r) {
    return r.text().then(function (b) {
      var msg = b;
      try {
        var j = JSON.parse(b);
        if (j && typeof j.message === "string") msg = j.message;
      } catch (e) {}
      throw { shown: msg || ACT.failed };
    });
  }
  fetch("/api/nonce").then(function (r) {
    if (!r.ok) return lessonsFail(r);
    return r.json();
  }).then(function (n) {
    // 请求行与请求体只用点下时刻捕获的 subId / subText。 / The request line and body only ever use the
    // click-time subId / subText.
    return fetch("/api/lessons/adopt/" + subId, {
      method: "POST",
      headers: { "x-sandpipe-nonce": n.nonce, "content-type": "application/x-www-form-urlencoded" },
      body: "text=" + encodeURIComponent(subText)
    });
  }).then(function (r) {
    if (!r.ok) return lessonsFail(r);
    return r.json();
  }).then(function (out) {
    if (seq !== lxSeq) return;
    if (out.ok) {
      lxSeq++;
      lxBusy = false;
      setLessonsBusy(false);
      document.getElementById("lessons-dlg").close();
      // 被更新的成功也要重绘：候选照样换组。 / A superseded success still redraws: the candidate moves groups
      // all the same.
      if (last) show(last);
    } else {
      lessonsBack(typeof out.message === "string" ? out.message : ACT.failed);
    }
  }).catch(function (err) {
    if (seq !== lxSeq) return;
    lessonsBack(err && typeof err.shown === "string" ? err.shown : ACT.failed);
  });
}
// 弹窗的三个事件：取消钮关弹窗；提交中 Esc 的 cancel 事件拦下（照 pause-dlg）；关闭把焦点还回区块——列表
// 每帧重建、原按钮已脱离 DOM，按行上的 data-lx-id 现查那一行第一个未禁用的按钮（照 decide 的
// inboxPrimaryBack，行被重绘换掉也能找回来），找不到就停在原地。 / The dialog's three events: the cancel
// button closes it; Esc's cancel event is refused mid-submit (like pause-dlg's); closing hands focus back into
// the section — the lists rebuild every frame and the original button is detached, so the row is looked up
// fresh by its data-lx-id attribute for the first enabled button (like decide's inboxPrimaryBack, surviving
// redraws), with nothing found leaving focus alone.
document.getElementById("lx-dlg-cancel").onclick = function () {
  document.getElementById("lessons-dlg").close();
};
document.getElementById("lx-dlg-save").onclick = function () {
  submitLessonsEdit();
};
document.getElementById("lessons-dlg").addEventListener("cancel", function (e) {
  if (lxBusy) e.preventDefault();
});
document.getElementById("lessons-dlg").addEventListener("close", function () {
  if (lxId === null) return;
  var rows = document.getElementById("lx-cand-list").children;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].getAttribute("data-lx-id") !== lxId) continue;
    var btns = rows[i].querySelectorAll("button");
    for (var j = 0; j < btns.length; j++) {
      if (!btns[j].disabled) {
        if (document.activeElement !== btns[j]) btns[j].focus();
        return;
      }
    }
  }
});
// 运行环境页（#1113）的执行槽位：格子数照 infra.max（#1155 起不再与在跑数取大；null 只画在跑的格子并在列表
// 下注明最大并行数未知）。空格子只写「空闲」（虚线边框由样式给）。#1138 起在跑格子之后画遗留记录格子（快照
// 的 stale，判定在服务端）；#1155 评审决定起格子按控制器写的 slotState 分三类画——working（含旧快照缺字段的，
// fail-closed 到「占着」）画占用格，gate-queued 占槽位、画灰字「排队等门槛」紧跟占用格之后，ci-waiting 不占
// 槽位、画灰字「等 CI（不占空位）」排在遗留与空闲格子之后、整页最后（判定都在服务端，页面只按字段分类）；空格子数只扣占用与
// 遗留（ci-waiting 不扣）。占槽位数真的超过 max 时显示 infra-over 提示（#1155：服务端 infra.over 算好，不再
// 取较大值掩盖超额）。空槽的原因整页共用一条（服务端 infra-slots.ts 按优先级算好），只在有空槽或一张在跑的
// 都没有时显示；waiting 的那条带去议题页的链接；limit 的恢复时刻走 fmtShort（#1130：当天 HH:MM、跨天
// MM/DD HH:MM，与顶部状态条一致）。每次重画先清空列表和原因行。
// / The infra page's (#1113) execution slots: the cell count follows infra.max verbatim (never the larger of it
// and the running count since #1155; null draws only the running cells plus an unknown-max note under the list).
// An empty cell just says "idle" (its dashed border comes from the styles). Since #1138 the running cells are
// followed by the leftover-record cells (the snapshot's stale, judged server-side); since #1155's review decision
// the cells split three ways by the controller-written slotState — working (old snapshots without the field
// included, fail-closed toward "occupied") draws an occupied cell, gate-queued holds a slot and draws a gray
// "queued for the gate" right after the occupied ones, and ci-waiting holds no slot and draws a gray "waiting for
// CI (no slot)" after the leftover and idle ones, at the very end (all judged server-side — the page only sorts by the field); the empty-cell
// count subtracts the occupied and the leftover only (ci-waiting never subtracts). When the slot-holders really
// exceed max the infra-over note shows (#1155: computed server-side as infra.over — no more masking the overshoot
// under a larger max). The empty slots' reason is one line for the whole page (computed server-side by
// infra-slots.ts's priority), shown only while an empty cell exists or nothing runs at all; the waiting one
// carries a link to the issues page; a limit's reset time rides fmtShort (#1130: HH:MM the same day, MM/DD HH:MM
// across days, matching the status strip). The list and the reason line both clear before every redraw.
function renderInfra(snap) {
  var list = document.getElementById("infra-slots");
  var reasonEl = document.getElementById("infra-reason");
  var noteEl = document.getElementById("infra-max-note");
  var overEl = document.getElementById("infra-over");
  var infra = snap.infra || { max: null, busy: (snap.running || []).length, ciWaiting: [], over: false, reason: { kind: "idle" } };
  var running = snap.running || [];
  var stale = snap.stale || [];
  var ciWaiting = infra.ciWaiting || [];
  var max = infra.max;
  noteEl.hidden = max !== null;
  if (max === null) noteEl.textContent = INFRA.maxUnknown;
  // 超额提示（#1155）照服务端算好的 infra.over / infra.busy 画（{n} / {max} 整串换，页面不重算）。 / The
  // over-max note (#1155) draws straight from the server's infra.over / infra.busy ({n} / {max} swapped whole,
  // never recomputed here).
  if (infra.over) {
    overEl.textContent = INFRA.over.split("{n}").join(String(infra.busy)).split("{max}").join(String(max));
    overEl.hidden = false;
  } else {
    overEl.hidden = true;
  }
  // 标题从议题索引取一次（待办 → 队列行 → 依赖图，服务端已清洗）；键用无原型对象防 __proto__ 这类键。
  // / Titles come off the issue index once (to-do → queue row → deps graph, cleaned server-side); the lookup is
  // a prototype-less object keeping __proto__-like keys out.
  var titles = Object.create(null);
  issueIndex(snap).forEach(function (s) {
    titles[s.num] = s.title;
  });
  list.textContent = "";
  // 按 slotState 分三类（#1155 评审决定）：working / 缺字段（旧快照）画占用格；gate-queued 占槽位、灰字紧跟
  // 占用格；ci-waiting 不占槽位、灰字排最后。busy 是占槽位的个数（working + gate-queued，也是空格子与空槽
  // 判断的扣减基数）。 / Three ways by slotState (#1155's review decision): working / missing field (old
  // snapshots) draw occupied cells; gate-queued holds a slot and draws gray right after them; ci-waiting holds none
  // and draws last. busy is the slot-holding count (working + gate-queued — also what the empty-cell and why-empty
  // judgments subtract).
  var live = [];
  var queued = [];
  for (var i = 0; i < running.length; i++) {
    if (ciWaiting.indexOf(String(running[i].delivery)) >= 0) continue;
    if (running[i].slotState === "gate-queued") queued.push(running[i]);
    else live.push(running[i]);
  }
  var busy = live.length + queued.length;
  // 格子数照 max（null 时照旧只按占用的画——没有空格子，原因行只在一张在跑的都没有时出现）。
  // / The cell count follows max (null keeps drawing by the occupied ones only — no empty cells, and the reason
  // line shows only when nothing runs at all).
  var count = max === null ? busy : max;
  for (var i2 = 0; i2 < live.length; i2++) {
    list.appendChild(infraBusyCell(live[i2], snap, titles[String(live[i2].issue)]));
  }
  // 排队等门槛的格子（#1155 评审决定）：占着槽位、灰字，紧跟占用格后面。 / Queued-for-the-gate cells (#1155's
  // review decision): they hold a slot, gray, right behind the occupied cells.
  for (var q = 0; q < queued.length; q++) {
    list.appendChild(infraHoldCell(queued[q], snap, titles[String(queued[q].issue)], INFRA.gateQueued));
  }
  // 遗留记录格子（#1138）：跟在占用格子后面。 / Leftover-record cells (#1138): they follow the occupied cells.
  for (var j = 0; j < stale.length; j++) list.appendChild(infraStaleCell(stale[j]));
  // 空格子扣掉占用与遗留的个数（不小于 0；等 CI 的不扣——不占实现槽位）：只剩还空着的槽位画「空闲」。
  // / Empty cells subtract the occupied and leftover ones (never below zero; the CI-waiting ones don't subtract —
  // they occupy no implementation slot): only the slots still open draw idle.
  var empties = Math.max(0, count - busy - stale.length);
  for (var k = 0; k < empties; k++) {
    var empty = document.createElement("li");
    empty.className = "slot slot-empty";
    var st = document.createElement("div");
    st.className = "slot-state";
    st.appendChild(icon("i-idle"));
    st.appendChild(document.createTextNode(" " + INFRA.idle));
    empty.appendChild(st);
    list.appendChild(empty);
  }
  // 等 CI 的格子（#1155 评审决定）：排在空闲格子后面、整页最后（槽位格子连成一片，不占槽位的另列在后），按
  // running 的顺序画，不占任何槽位。 / CI-waiting cells (#1155's review decision): after the idle cells at the
  // very end of the page (the slot cells stay together, the slotless ones come after), drawn in running's order,
  // occupying no slot.
  for (var w = 0; w < running.length; w++) {
    if (ciWaiting.indexOf(String(running[w].delivery)) >= 0) list.appendChild(infraHoldCell(running[w], snap, titles[String(running[w].issue)], INFRA.ciWait));
  }
  var hasEmpty = count === 0 || count > busy + stale.length;
  reasonEl.hidden = !hasEmpty;
  if (!hasEmpty) return;
  var reason = infra.reason || { kind: "idle" };
  reasonEl.textContent = "";
  if (reason.kind === "offline") {
    reasonEl.textContent = INFRA.rOffline;
  } else if (reason.kind === "limit") {
    reasonEl.textContent = INFRA.rLimit.split("{t}").join(fmtShort(reason.until, Date.now()));
  } else if (reason.kind === "waiting") {
    var n = typeof reason.n === "number" ? reason.n : 0;
    reasonEl.textContent = pickCount(INFRA.rWaitingOne, INFRA.rWaiting, n).split("{n}").join(String(n));
    reasonEl.appendChild(document.createTextNode(" "));
    var a = document.createElement("a");
    a.href = "#/issues";
    a.textContent = INFRA.rWaitingLink;
    reasonEl.appendChild(a);
  } else {
    reasonEl.textContent = INFRA.rIdle;
  }
}
// 「沙箱与服务」（#1121）的数据：进路由才按需拉 /api/infra——不进 2 秒 SSE、服务端缓存 10 秒；序号 +
// 可见路由双守卫，离开页面后到的响应不画。拉不到（非 200 / 断连）画「未知：加载失败」整块，不静默留白。
// The sandboxes-and-services (#1121) data: fetched on demand only when entering the route via /api/infra — it
// never rides the 2-second SSE and the server caches it for 10 seconds; the sequence plus the visible-route
// guard keeps a response arriving after leaving the page from drawing. An unreachable fetch (non-200 / dropped
// connection) draws the "unknown: failed to load" block, never a silent blank.
var infraEnvSeq = 0;
function loadInfra() {
  var seq = ++infraEnvSeq;
  // 首帧加载提示（#1158）：拉取前状态行先写「加载中…」并藏起两张表（组标题跟表走），拉到数据或失败后由
  // renderInfraEnv 的原有绘制覆盖。遗留 worktree 组也一起藏（#1174）：重进本页时上次画的组还挂着，留在
  // 「加载中…」下面会被当成当前状态。 / The first-frame loading hint (#1158): before the fetch the status line
  // reads "Loading…" with both tables hidden (their group titles follow), overwritten by renderInfraEnv's
  // usual drawing once data arrives or fails. The leftover-worktrees group hides too (#1174): re-entering the
  // page leaves the last draw's group hanging, and under "Loading…" it reads as the current state.
  document.getElementById("infra-env-status").textContent = INFRA.loading;
  document.getElementById("infra-sbx-table").hidden = true;
  document.getElementById("infra-svc-table").hidden = true;
  document.getElementById("infra-sbx-title").hidden = true;
  document.getElementById("infra-svc-title").hidden = true;
  document.getElementById("infra-wt-title").hidden = true;
  document.getElementById("infra-wt-error").hidden = true;
  document.getElementById("infra-stale-wt").hidden = true;
  fetch("/api/infra").then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (data) {
    if (seq !== infraEnvSeq || visibleRoute !== "route-infra") return;
    renderInfraEnv(data && typeof data === "object" ? data : null);
  }).catch(function () {
    if (seq !== infraEnvSeq || visibleRoute !== "route-infra") return;
    renderInfraEnv(null);
  });
}
// 后端显示名：podman / ECS / Daytona 照写产品名，custom 与读不出走文案。 / The backend's display name: podman /
// ECS / Daytona print the product name as-is; custom and unreadable go through the copy.
function infraBackendName(b) {
  if (b === "podman") return "Podman";
  if (b === "ecs") return "ECS";
  if (b === "daytona") return "Daytona";
  if (b === "custom") return INFRA.envCustom;
  return INFRA.envBUnknown;
}
// 沙箱 / 服务的状态照 podman State.Status 的取值翻成文案（只是文案映射，不算判断逻辑，ADR 0018）；没见过
// 的原始值写「未知」（#1230，原始键名不出现在页面上），空值仍写 —。共享服务的状态来自 podman ps 的 State，
// 取值同一族，同一张表共用。
// / A sandbox / service's status translates podman's State.Status values into words (a copy mapping only, no
// judgment logic — ADR 0018); an unrecognized raw value reads "unknown" (#1230, a raw key name never shows on
// the page), an empty one still reads —. A shared service's status comes from podman ps's State, the same
// value family, so one table serves both.
function sbxStatus(s) {
  if (typeof s !== "string" || s === "") return "—";
  // 无原型对象：状态来自 podman 输出（服务端清洗过仍是外部文本），__proto__ / constructor 这类键撞不上
  // 原型链。 / A prototype-less map: the status comes from podman's output (cleaned server-side, still
  // outside text), so __proto__ / constructor-like keys never hit the prototype chain.
  var map = Object.create(null);
  map.created = INFRA.sbxCreated;
  map.running = INFRA.sbxRunning;
  map.paused = INFRA.sbxPaused;
  map.exited = INFRA.sbxExited;
  map.stopped = INFRA.sbxStopped;
  map.stopping = INFRA.sbxStopping;
  map.removing = INFRA.sbxRemoving;
  map.configured = INFRA.sbxConfigured;
  map.initialized = INFRA.sbxInitialized;
  map.dead = INFRA.sbxDead;
  map.unknown = INFRA.sbxUnknown;
  return map[s] || INFRA.sbxUnknown;
}
// 服务健康照 podman ps Health.Status 的取值翻成文案（#1230，做法照 sbxStatus：只是文案映射，ADR 0018）；
// 没配健康检查（空值 / 非字符串）写「未配置健康检查」，没见过的原始值写「未知」，原始键名不出现在页面上。
// / A service's health translates podman ps's Health.Status values into words (#1230, sbxStatus's pattern: a
// copy mapping only, ADR 0018); no health check (an empty or non-string value) reads "no health check
// configured", an unrecognized raw value reads "unknown", and a raw key name never shows on the page.
function svcHealth(s) {
  if (typeof s !== "string" || s === "") return INFRA.envNoHealth;
  // 无原型对象：健康值来自 podman 输出（服务端清洗过仍是外部文本），__proto__ / constructor 这类键撞不上
  // 原型链。 / A prototype-less map: the health value comes from podman's output (cleaned server-side, still
  // outside text), so __proto__ / constructor-like keys never hit the prototype chain.
  var map = Object.create(null);
  map.healthy = INFRA.healthHealthy;
  map.starting = INFRA.healthStarting;
  map.unhealthy = INFRA.healthUnhealthy;
  return map[s] || INFRA.sbxUnknown;
}
// 画「沙箱与服务」：状态行先给结论——未知（podman 报错、拉取失败）带原因整块露出，fail-visible 不留白；
// 正常是「后端 X · 在跑交付 n」。Podman 下两张表照数据画（状态照 podman State.Status 走 sbxStatus 翻译、
// 沙箱议题取不到写「非议题沙箱」、时长用 elapsed 且悬停注明「从沙箱启动算」（#1158），服务健康取不到写
// 「未配置健康检查」），stale 的行在状态格后带「⚠ 遗留」小标（#1122，图标加文字），空表
// 隐藏，两组全空露空状态；表后再画「遗留 worktree」组（读出错显「未知：<原因>」，正常列
// sandcastle-issue-<n>，没有整组藏，只提醒没有删除按钮）；非 Podman（ECS / Daytona / 自定义 / 未知，#1114
// 第三片）只报后端名与在跑数，状态行下加「远端沙箱详情暂不显示」的提示——不调 podman、不调远端 API。每次
// 重画先清两张表与遗留 worktree 组。拉取前的「加载中…」由 loadInfra 写。
// Draws sandboxes-and-services: the status line states the verdict first — unknown (podman errors, fetch
// failures) surfaces as a block with its reason, fail-visible, never blank; normally "Backend X · n deliveries
// running". Under Podman both tables draw from the data (statuses go through sbxStatus's podman
// State.Status translation, a sandbox without an issue prints "not an issue sandbox", runtime via elapsed
// with the hover note "since the sandbox started" (#1158), a service without a health check prints "no health
// check configured"), stale rows carry the "⚠ leftover" mark after their status cell (#1122, icon plus text),
// empty tables hide, both empty shows the empty state; after the tables the leftover-worktrees group draws (a
// read error shows "unknown: <reason>", normally it lists sandcastle-issue-<n>, nothing hides the whole
// group — a reminder with no delete button); a non-Podman backend (ECS / Daytona / custom / unknown, #1114's
// third slice) reports only its name and running count, under the status line a "remote sandbox details are
// not shown yet" note — no podman calls, no remote API calls. Both tables and the leftover-worktrees group
// clear before every redraw. loadInfra writes the pre-fetch "Loading…".
function renderInfraEnv(data) {
  var statusEl = document.getElementById("infra-env-status");
  var noneEl = document.getElementById("infra-env-none");
  var remoteEl = document.getElementById("infra-env-remote");
  var sbxEl = document.getElementById("infra-sbx-table");
  var svcEl = document.getElementById("infra-svc-table");
  var sbxTitle = document.getElementById("infra-sbx-title");
  var svcTitle = document.getElementById("infra-svc-title");
  var wtTitle = document.getElementById("infra-wt-title");
  var wtErr = document.getElementById("infra-wt-error");
  var wtEl = document.getElementById("infra-stale-wt");
  sbxEl.textContent = "";
  svcEl.textContent = "";
  wtTitle.textContent = "";
  wtErr.textContent = "";
  wtEl.textContent = "";
  // 遗留 worktree（#1122）：读出错显「未知：<原因>」（fail-visible，不吞成空列表）；正常列
  // sandcastle-issue-<n>——服务端只发数字，名字由这里拼回；没有就整组藏。 / Leftover worktrees (#1122): a
  // read error shows "unknown: <reason>" (fail-visible, never swallowed into an empty list); normally it lists
  // sandcastle-issue-<n> — the server only sends numbers, the names are rebuilt here; nothing hides the whole
  // group.
  var drawWt = function (d) {
    var err = d && typeof d.staleWorktreesError === "string" && d.staleWorktreesError !== "" ? d.staleWorktreesError : null;
    var wts = d && Array.isArray(d.staleWorktrees) ? d.staleWorktrees : [];
    wtTitle.textContent = INFRA.envStaleWt;
    if (err !== null) {
      wtErr.textContent = INFRA.envWtUnknown.split("{r}").join(err);
      wtTitle.hidden = false;
      wtErr.hidden = false;
      wtEl.hidden = true;
      return;
    }
    wts.forEach(function (n) {
      var li = document.createElement("li");
      li.textContent = "sandcastle-issue-" + String(n);
      wtEl.appendChild(li);
    });
    wtTitle.hidden = wts.length === 0;
    wtErr.hidden = true;
    wtEl.hidden = wts.length === 0;
  };
  var bad = !data || typeof data !== "object" || !!data.unknown;
  if (bad) {
    var reason = data && data.unknown && typeof data.unknown.reason === "string" && data.unknown.reason !== "" ? data.unknown.reason : INFRA.envLoadFail;
    statusEl.textContent = INFRA.envUnknown.split("{r}").join(reason);
    sbxEl.hidden = true;
    svcEl.hidden = true;
    sbxTitle.hidden = sbxEl.hidden;
    svcTitle.hidden = svcEl.hidden;
    wtTitle.hidden = true;
    wtErr.hidden = true;
    wtEl.hidden = true;
    noneEl.hidden = true;
    remoteEl.hidden = true;
    return;
  }
  // 在跑交付数英文 n 为 1 用单数（pickCount，#1208）；取不到数字按 0（复数）。 / The running-delivery count
  // picks the singular English sentence at n = 1 (pickCount, #1208); an unreadable number counts as 0 (plural).
  var rn = typeof data.running === "number" ? data.running : 0;
  statusEl.textContent = INFRA.envBackend.split("{b}").join(infraBackendName(data.backend)) + " · " + pickCount(INFRA.envRunningOne, INFRA.envRunning, rn).split("{n}").join(String(rn));
  if (data.backend !== "podman") {
    // 非 Podman（#1123）：只留状态行，下加一行远端提示，其余全藏。 / Non-Podman (#1123): keep only the status
    // line, add the remote note beneath it, hide everything else.
    remoteEl.textContent = INFRA.envRemote;
    remoteEl.hidden = false;
    sbxEl.hidden = true;
    svcEl.hidden = true;
    sbxTitle.hidden = sbxEl.hidden;
    svcTitle.hidden = svcEl.hidden;
    wtTitle.hidden = true;
    wtErr.hidden = true;
    wtEl.hidden = true;
    noneEl.hidden = true;
    return;
  }
  remoteEl.hidden = true;
  drawWt(data);
  var boxes = Array.isArray(data.sandboxes) ? data.sandboxes : [];
  var svcs = Array.isArray(data.services) ? data.services : [];
  sbxEl.hidden = boxes.length === 0;
  svcEl.hidden = svcs.length === 0;
  sbxTitle.hidden = sbxEl.hidden;
  svcTitle.hidden = svcEl.hidden;
  if (boxes.length === 0 && svcs.length === 0) {
    noneEl.textContent = INFRA.envNone;
    noneEl.hidden = false;
    return;
  }
  noneEl.hidden = true;
  if (boxes.length > 0) {
    head(sbxEl, ["h-ie-issue", "h-ie-status", "h-ie-dur"]);
    boxes.forEach(function (r) {
      // 非议题沙箱带上容器名（已在服务端截短），遗留与否能对到具体容器。 / A non-issue sandbox carries its
      // container name (clipped server-side) so the leftover mark maps to a concrete container.
      var issueText = INFRA.envNonIssue;
      if (typeof r.issue === "number") issueText = "#" + String(r.issue);
      else if (r.name) issueText = INFRA.envNonIssue + " · " + r.name;
      row(sbxEl, [
        { text: issueText },
        { text: sbxStatus(r.status), tag: r.stale === true ? "⚠ " + INFRA.envStale : "" },
        // 运行时长从沙箱启动算（podman State.StartedAt，#1158）：悬停说明口径，槽位卡是「从交付开工算」。
        // / The runtime counts since the sandbox started (podman State.StartedAt, #1158): the wording rides
        // the hover note, the slot card's is "since the delivery started".
        { text: elapsed(r.startedAt, new Date().toISOString()), title: INFRA.envSinceStart }
      ]);
    });
  }
  if (svcs.length > 0) {
    head(svcEl, ["h-ie-name", "h-ie-status", "h-ie-health"]);
    svcs.forEach(function (r) {
      row(svcEl, [
        { text: r.name || "—" },
        { text: sbxStatus(r.status), tag: r.stale === true ? "⚠ " + INFRA.envStale : "" },
        { text: svcHealth(r.health) }
      ]);
    });
  }
}
// CI 卡片（#1126）的数据：进路由才按需拉 /api/infra/ci——不进 2 秒 SSE、服务端缓存 60 秒；序号 + 可见路由双
// 守卫照 loadTrends：离开页面后到的响应、点刷新后被顶掉的响应都不画，也都不恢复按钮。「刷新」带 ?refresh=1
// 重拉、点击即禁用，只有仍持有序号的那个请求回来才恢复可点。拉不到（非 200 / 断连）画「未知：加载失败」，
// 不静默留白。 / The CI card's (#1126) data: fetched on demand only when entering the route via /api/infra/ci —
// never the 2-second SSE, the server caches it for 60 seconds; the sequence plus the visible-route guard follow
// loadTrends: a response arriving after leaving the page, or one displaced by a refresh, neither draws nor
// re-enables the button. "Refresh" re-pulls with ?refresh=1 and is disabled on click; only the response still
// owning the sequence re-enables it. An unreachable fetch (non-200 / dropped connection) draws "unknown: failed
// to load", never a silent blank.
var infraCiSeq = 0;
function loadInfraCi(refresh) {
  var seq = ++infraCiSeq;
  var btn = document.getElementById("infra-ci-refresh");
  btn.disabled = true;
  // 首帧加载提示（#1158）：拉取前状态行先显「加载中…」，拉到数据或失败后由 renderInfraCi 的显隐逻辑覆盖
  // （它开头就把状态行藏回）。上一次画的 CI 表与三行文案也一起藏（#1174）：重新拉取时旧表还挂着，会被
  // 当成本次结果。 / The first-frame loading hint (#1158): before the fetch the status line reads "Loading…",
  // overwritten by renderInfraCi's show / hide once data arrives or fails (it hides the line again at the
  // top). The last draw's CI table and its three copy lines hide too (#1174): on a re-pull the old table
  // still hanging reads as this round's result.
  var statusEl = document.getElementById("infra-ci-status");
  statusEl.textContent = INFRA.loading;
  statusEl.hidden = false;
  document.getElementById("infra-ci-off").hidden = true;
  document.getElementById("infra-ci-table").hidden = true;
  document.getElementById("infra-ci-pending").hidden = true;
  document.getElementById("infra-ci-note").hidden = true;
  fetch("/api/infra/ci" + (refresh === true ? "?refresh=1" : "")).then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (data) {
    if (seq !== infraCiSeq || visibleRoute !== "route-infra") return;
    btn.disabled = false;
    renderInfraCi(data && typeof data === "object" ? data : null);
  }).catch(function () {
    if (seq !== infraCiSeq || visibleRoute !== "route-infra") return;
    btn.disabled = false;
    renderInfraCi(null);
  });
}
// 「刷新」按钮：点一下带 ?refresh=1 重拉（跳过服务端 60 秒缓存），按钮的禁用 / 恢复由上面的加载函数管。
// / The "refresh" button: one click re-pulls with ?refresh=1 (skipping the server's 60-second cache);
// the loader above owns disabling / re-enabling the button.
document.getElementById("infra-ci-refresh").addEventListener("click", function () { loadInfraCi(true); });
// 看板页的 CI 数据（#1305，验收标准 3）：进路由拉一次（route() 里），之后只有 renderBoard 看到待审 PR 号
// 集合的 key 变了才再拉——不进 2 秒 SSE、不新增轮询（ADR 0018）。不复用运行环境页那个加载函数：它会动
// infra 页的 DOM、碰刷新按钮。序号 + 可见路由双守卫也照它：离开页面后才到的响应丢弃不画。成功存响应；失败
// （网络、非 2xx、非 JSON）存 { failed: true }——boardCiTier 对它回 unknown，所有卡的 CI 显示「CI 未知」，
// 卡片照画、不清空。拿到新数据后用上一帧快照重画一次，徽标不用等下个 SSE 帧。 / The board page's CI data
// (#1305, acceptance 3): one fetch on entering the route (in route()), then again only when renderBoard sees the
// review PR-number set's key change — never the 2-second SSE, no new polling (ADR 0018). The infra page's loader
// is not reused: it touches the infra DOM and the refresh button. The sequence-plus-visible-route double guard
// follows it all the same: a response arriving after leaving the page is dropped without drawing. Success stores
// the response; failure (network, non-2xx, non-JSON) stores { failed: true } — boardCiTier reads unknown off it,
// so every card's CI shows "CI unknown" while the cards stay drawn, never cleared. Fresh data redraws once off
// the last snapshot so badges don't wait for the next SSE frame.
var boardCiSeq = 0;
var boardCiData = null;
var boardCiKey = null;
function loadBoardCi() {
  var seq = ++boardCiSeq;
  fetch("/api/infra/ci").then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (data) {
    if (seq !== boardCiSeq || visibleRoute !== "route-board") return;
    boardCiData = data && typeof data === "object" ? data : { failed: true };
    if (last !== null) renderBoard(last, true);
  }).catch(function () {
    if (seq !== boardCiSeq || visibleRoute !== "route-board") return;
    boardCiData = { failed: true };
    if (last !== null) renderBoard(last, true);
  });
}
// 看板规则卡的数据（#1342，验收标准 1）：进路由拉一次（route() 里调），之后不跟 SSE、不轮询（ADR 0018）——
// 服务端每次请求都重读配置，刷新页面（重进路由）配置变化就跟着变。序号 + 可见路由双守卫照 loadBoardCi：离开
// 页面后才到的响应丢弃不画。非 2xx（401 / 405 / 503 / 502）、非 JSON 与网络失败都拿 null 交 renderRules——
// 按失败画，绝不冒充「没有规则」。
// The board rules card's data (#1342, acceptance 1): one fetch on entering the route (called from route()),
// then never the SSE, no polling (ADR 0018) — the server re-reads the config per request, so a config change
// follows on refreshing the page (re-entering the route). The sequence-plus-visible-route double guard follows
// loadBoardCi: a response arriving after leaving the page is dropped without drawing. Non-2xx (401 / 405 / 503 /
// 502), non-JSON and network failures all hand null to renderRules — drawn as failed, never posing as "no rules".
var boardRulesSeq = 0;
function loadBoardRules() {
  var seq = ++boardRulesSeq;
  fetch("/api/rules").then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (data) {
    if (seq !== boardRulesSeq || visibleRoute !== "route-board") return;
    renderRules(data);
  }).catch(function () {
    if (seq !== boardRulesSeq || visibleRoute !== "route-board") return;
    renderRules(null);
  });
}
// 并发位置展开最近日志（#1343，父票 #1307）：忙碌格带 sessionLog 时画成 <details>，展开显示该议题最新一份
// 会话日志的最近 5 行（复用 /api/log 的服务端逐行脱敏，ADR 0018 只画不判、不加路由不加轮询）。展开集合
// boardSlotOpen 是唯一事实，按议题号记——renderBoard 每 2 秒重画位置条，open 与缓存照它恢复，pre 直接用
// 缓存画、不闪空。boardSlotCache 缓存回包（键是议题号，值里记 file——位置换了日志名就按没拉过画）；
// boardSlotBusy 记在途（同一格不并发）；boardSlotSeq 照 loadBoardCi 的序号守卫丢弃收起后 / 离页后的迟到
// 回包；boardSlotAt 记上次拉取时刻，5 秒节流（展开中每次 SSE 帧最多补拉一次）。日志行来自会话日志与 forge
// 返回，不可信，只进 textContent（ADR 0020）。
// The running slots' log expansion (#1343, parent #1307): a busy cell carrying sessionLog draws as a
// <details>, the expansion showing the issue's newest session log's last 5 lines (reusing /api/log's
// server-side per-line redaction; ADR 0018 draws, never judges — no new route, no polling). The open set
// boardSlotOpen is the single source of truth, keyed by issue number — renderBoard redraws the bar every 2
// seconds and restores open plus the cache from it, the pre drawn straight from the cache without flashing
// empty. boardSlotCache caches responses (keyed by issue, the value carries the file — a cell whose log name
// changed draws as never-fetched); boardSlotBusy marks in-flight (one cell never fetches concurrently);
// boardSlotSeq follows loadBoardCi's sequence guard, dropping responses that arrive after a collapse or after
// leaving the page; boardSlotAt remembers the last fetch instant, throttled to 5 seconds (an expanded cell
// refetches at most once per SSE frame). Log lines come from session logs and forge returns, untrusted —
// textContent only (ADR 0020).
var boardSlotOpen = {};
var boardSlotCache = {};
var boardSlotBusy = {};
var boardSlotSeq = {};
var boardSlotAt = {};
// 展开的格补拉一份日志：入口依次——收起的格绝不拉（第一道守卫）、不在看板页不拉、同一格在途不再发、5 秒
// 节流；发前记序号，回包守卫照 openLog / pollLog：序号变了（收起）、已收起、已离页都丢弃不画。回包不是
// 对象或 lines 不是数组画失败态（fail-closed，绝不冒充空日志），行只留字符串取最后 5 行存缓存；404（日志
// 名脱敏后对不上、被清理）与非 2xx / 非 JSON / 网络失败一样画失败态，行空画空态。
// An expanded cell's refill: at the entrance, in order — a collapsed cell never fetches (the first guard), no
// fetch off the board page, no concurrent fetch for one cell, the 5-second throttle; the sequence records before
// the fetch, and the response guard follows openLog / pollLog: a changed sequence (collapsed), a collapsed cell
// or a left page drops the response without drawing. A non-object response or a non-array lines draws the
// failure state (fail-closed, never posing as an empty log), the lines kept to strings and the last 5 cached;
// a 404 (a name redacted into a mismatch, pruned) draws the failure state like non-2xx / non-JSON / network
// failures, an empty lines the empty state.
function slotLogFetch(issue, file) {
  if (boardSlotOpen[issue] !== true || visibleRoute !== "route-board") return;
  if (boardSlotBusy[issue] === true) return;
  var nowMs = Date.now();
  if (nowMs - (boardSlotAt[issue] || 0) < 5000) return;
  boardSlotAt[issue] = nowMs;
  boardSlotBusy[issue] = true;
  // 序号从 0 起步：按议题号记的键不存在时 ++undefined 是 NaN，NaN !== NaN 会把每个回包丢给自己。
  // / The sequence starts from 0: with the per-issue key absent, ++undefined is NaN, and NaN !== NaN would drop
  // every response to itself.
  boardSlotSeq[issue] = (boardSlotSeq[issue] || 0) + 1;
  var seq = boardSlotSeq[issue];
  fetch("/api/log/" + issue + "?file=" + encodeURIComponent(file)).then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (out) {
    boardSlotBusy[issue] = false;
    if (seq !== boardSlotSeq[issue] || boardSlotOpen[issue] !== true || visibleRoute !== "route-board") return;
    // 非对象 / 非数组先按失败画；行只留字符串再取最后 5 行（timeline 重画与新行都走同一条缓存路径）。
    // / A non-object / non-array draws the failure first; the lines keep to strings and the last 5 (a redrawn
    // timeline and fresh lines both ride the same cache path).
    if (out === null || typeof out !== "object" || !Array.isArray(out.lines)) {
      boardSlotCache[issue] = { file: file, fail: true };
    } else {
      var lines = out.lines.filter(function (l) { return typeof l === "string"; }).slice(-5);
      boardSlotCache[issue] = lines.length === 0 ? { file: file, empty: true } : { file: file, lines: lines };
    }
    if (last !== null) renderBoard(last, true);
  }).catch(function () {
    boardSlotBusy[issue] = false;
    if (seq !== boardSlotSeq[issue] || boardSlotOpen[issue] !== true || visibleRoute !== "route-board") return;
    boardSlotCache[issue] = { file: file, fail: true };
    if (last !== null) renderBoard(last, true);
  });
}
// 展开格里那份日志的 pre：照缓存画（缓存的 file 对不上按还没拉过、留空等回包重画）；失败 / 空 / 行三态各用
// 自己的文案，文字只走 textContent。 / The expanded cell's log pre: drawn from the cache (a mismatching cached
// file counts as never-fetched, left blank until the response redraws it); failure / empty / lines each take
// their own copy, text only through textContent.
function slotPre(issue, file) {
  var pre = document.createElement("pre");
  pre.className = "board-slot-log";
  var c = boardSlotCache[issue];
  if (c && c.file === file) {
    if (c.fail === true) pre.textContent = BD.slot.fail;
    else if (c.empty === true) pre.textContent = BD.slot.empty;
    else pre.textContent = c.lines.join("\\n");
  }
  return pre;
}
// 圆环弧长的纯函数（#1346）：周长 2πr，弧长 = 周长 × step/6。step 不是 0..6 的整数（非整数、NaN、字符串、
// 负数）一律按 0（画不出进度弧），大于 6 的整数夹到 6；比例 c*(s/6) 让 s=0 的 len 与 s=6 的 gap 精确为 0
// （(c*s)/6 会差一个浮点尾数）。自包含：不碰 DOM、不调 label()，测试把源码抠出去执行。
// / The ring arc's pure function (#1346): the circumference 2πr, the arc length = circumference × step/6. A step
// failing to be an integer in 0..6 (non-integers, NaN, strings, negatives) reads as 0 (no progress arc to draw);
// an integer above 6 clamps to 6; the ratio c*(s/6) keeps len exact 0 at s=0 and gap exact 0 at s=6 ((c*s)/6
// would be off by one float ulp). Self-contained: no DOM, no label(); tests lift the source out and run it.
function boardRingDash(step, r) {
  var c = 2 * Math.PI * r;
  var s = 0;
  if (typeof step === "number" && step >= 0 && step === Math.floor(step)) s = Math.min(step, 6);
  return { len: c * (s / 6), gap: c - c * (s / 6) };
}
// 并发位置的圆环（#1346）：span.board-ring 里装一层 span.board-ring-disc（忙碌格先放真实的光晕层
// span.board-ring-glow——伪元素动画 reduced-motion 的 * 规则停不掉，真元素才停得掉——再放 48×48 的内联 SVG，
// #1374 起放大）与环下文字 span.board-ring-phase。SVG 两个 circle：底环 .board-ring-track 与进度弧
// .board-ring-arc，颜色全走语义色变量；弧长由 boardRingDash 给出，step 为 0（认不出的阶段）不建弧，rotate(-90)
// 让弧从 12 点起画。环里只写议题号的数字（不带 #、12px、不用 textLength 压缩，#1374）：议题号过 isIssueNum 时
// 四位以内原样写、环下写阶段名；超过四位按字符串取后四位写进环（isIssueNum 放行前导 0，不能转数字再切），
// 环下写「#完整议题号 · 阶段名」；过不了 isIssueNum 时环里不建文字节点，环下写「#原文 · 阶段名」（收紧，
// #1374 拍板的选项 A）。空闲格环里同样不建文字，环下写 BD.idle。环里与环下的文字都只走 textContent
// （ADR 0020，快照内容不可信），svg 带 role="img" 与 aria-label（拼已有文案，不新增句子）。
// / A parallel slot's ring (#1346): span.board-ring holds a span.board-ring-disc (a busy cell puts the real glow
// layer span.board-ring-glow first — a pseudo-element's animation survives reduced-motion's * rule, a real
// element's does not — then the 48×48 inline SVG, grown by #1374) plus the wording span.board-ring-phase under
// the ring. The SVG carries two circles: the track .board-ring-track and the progress arc .board-ring-arc,
// colors all from the semantic variables; the arc length comes from boardRingDash, no arc at step 0 (an
// unrecognized phase), and rotate(-90) starts the arc at 12 o'clock. The ring holds only the issue number's
// digits (no #, 12px, no textLength squeeze — #1374): a number passing isIssueNum writes up to four digits as
// is with the phase under it; from five digits on the string's last four go in the ring (isIssueNum admits
// leading zeros, so never slice a parsed number) and "#full number · phase" goes under; a number failing
// isIssueNum builds no text node in the ring and "#raw · phase" goes under (fail closed, #1374's decided
// option A). An idle ring builds no text either and reads BD.idle under it. The text in and under the ring
// rides textContent only (ADR 0020 — snapshot content is untrusted), the svg carries role="img" plus an
// aria-label (assembled from existing copy, no new sentences).
function slotRing(r, idle) {
  var ring = document.createElement("span");
  ring.className = "board-ring";
  var disc = document.createElement("span");
  disc.className = "board-ring-disc";
  var issue = idle ? "" : String(r.issue);
  // 环里的数字只在忙碌格、且议题号过 isIssueNum 时才有；超过四位按字符串取后四位（前导 0 原样保留）。环下文字
  // 缺省是阶段名（空闲格是 BD.idle），两种情况前补完整议题号：议题号过不了 isIssueNum（环里没字，原文只能在
  // 环下看到），或超过四位（环里只有后四位）。 / The digits in the ring exist only for a busy cell whose issue
  // number passes isIssueNum; from five digits the string's last four go in (leading zeros kept). The wording
  // under the ring defaults to the phase (BD.idle when idle) and gains the whole number in two cases: the number
  // fails isIssueNum (the ring stays blank, the raw text shows only under it), or it runs past four digits
  // (the ring holds just the last four).
  var ok = !idle && isIssueNum(issue);
  var inRing = "";
  if (ok) inRing = issue.length > 4 ? issue.slice(-4) : issue;
  var phase = idle ? BD.idle : boardStepName(r.phase);
  var under = phase;
  if (!idle && (!ok || issue.length > 4)) under = "#" + issue + " · " + phase;
  if (!idle) {
    var glow = document.createElement("span");
    glow.className = "board-ring-glow";
    disc.appendChild(glow);
  }
  var svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("viewBox", "0 0 48 48");
  svg.setAttribute("width", "48");
  svg.setAttribute("height", "48");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", idle ? BD.idle : "#" + issue + " " + phase);
  var track = document.createElementNS(SVGNS, "circle");
  track.setAttribute("class", "board-ring-track");
  track.setAttribute("cx", "24");
  track.setAttribute("cy", "24");
  track.setAttribute("r", "20");
  track.setAttribute("stroke-width", "4");
  track.setAttribute("fill", "none");
  svg.appendChild(track);
  var step = idle ? 0 : boardStep(r.phase);
  if (step > 0) {
    var dash = boardRingDash(step, 20);
    var arc = document.createElementNS(SVGNS, "circle");
    arc.setAttribute("class", "board-ring-arc");
    arc.setAttribute("cx", "24");
    arc.setAttribute("cy", "24");
    arc.setAttribute("r", "20");
    arc.setAttribute("stroke-width", "4");
    arc.setAttribute("fill", "none");
    arc.setAttribute("stroke-dasharray", dash.len + " " + dash.gap);
    arc.setAttribute("transform", "rotate(-90 24 24)");
    svg.appendChild(arc);
  }
  // 环里的数字：x / y 都落在圆心 24，text-anchor 与 dominant-baseline 横竖居中；字号 12px 由样式给。四位数字
  // 在 12px / 600 下约 28px 宽，落在 r=20、描边 4 的内径 36 里，不写 textLength。 / The digits in the ring: x
  // and y both sit on the centre 24, centred across and down by text-anchor and dominant-baseline; the 12px
  // size comes from the style. Four digits run ~28px wide at 12px / 600, inside the 36 inner diameter of r=20
  // with a 4px stroke — no textLength.
  if (inRing !== "") {
    var txt = document.createElementNS(SVGNS, "text");
    txt.setAttribute("x", "24");
    txt.setAttribute("y", "24");
    txt.setAttribute("text-anchor", "middle");
    txt.setAttribute("dominant-baseline", "central");
    txt.setAttribute("class", "board-ring-text");
    txt.textContent = inRing;
    svg.appendChild(txt);
  }
  disc.appendChild(svg);
  ring.appendChild(disc);
  var ph = document.createElement("span");
  ph.className = "board-ring-phase";
  ph.textContent = under;
  ring.appendChild(ph);
  return ring;
}
// 一个忙碌位置的格：带合法议题号与日志名时是 <details>（空闲格与不带日志的忙碌格仍由 renderBoard 画 span）。
// summary 是圆环（slotRing）加展开 / 收起提示 span；toggle 处理器先比对展开集合——代码设 open（重画、恢复）
// 也会异步触发 toggle，不比对就每帧重拉。展开：写集合、补 pre、立即拉一份（节流 / 在途守卫在 slotLogFetch
// 入口）；收起：写集合、序号 +1（迟到的回包丢弃）、清在途、把 pre 从这格上摘掉。sync / toggle 只改提示 span
// 的 textContent，绝不能整段清空 summary（那会把 SVG 一起清掉）。议题号不合法不给展开控件（fail-closed，
// 也挡住 __proto__ 之类对象键）。
// One busy slot's cell: with a valid issue number and log name it is a <details> (idle cells and busy ones
// without a log still draw as spans in renderBoard). The summary is the ring (slotRing) plus an expand / collapse
// hint span; the toggle handler compares the open set first — a programmatic open (a redraw, a restore) also
// fires toggle asynchronously, and without the comparison every frame would refetch. Expanding: write the set,
// append the pre, fetch once right away (the throttle / in-flight guards live at slotLogFetch's entrance);
// collapsing: write the set, bump the sequence (late responses dropped), clear in-flight, unmount the pre from
// this cell. sync / toggle rewrite the hint span's textContent only and never clear the whole summary (that
// would wipe the SVG with it). A number failing isIssueNum earns no expansion control (fail-closed, and it
// blocks __proto__-style keys too).
function slotCell(r) {
  var issue = String(r.issue);
  var file = r.sessionLog;
  var cell = document.createElement("details");
  cell.className = "board-slot board-slot-busy";
  var sum = document.createElement("summary");
  sum.appendChild(slotRing(r, false));
  var hint = document.createElement("span");
  hint.className = "board-slot-hint";
  sum.appendChild(hint);
  cell.appendChild(sum);
  var pre = null;
  // 展开集合是唯一事实：提示词与 open 都照它写。 / The open set is the single source of truth: the hint copy
  // and open both write from it.
  var sync = function () {
    var open = boardSlotOpen[issue] === true;
    hint.textContent = open ? BD.slot.collapse : BD.slot.expand;
    cell.open = open;
  };
  sync();
  if (boardSlotOpen[issue] === true) {
    pre = slotPre(issue, file);
    cell.appendChild(pre);
  }
  cell.addEventListener("toggle", function () {
    var now = cell.open === true;
    if ((boardSlotOpen[issue] === true) === now) return;
    boardSlotOpen[issue] = now;
    hint.textContent = now ? BD.slot.collapse : BD.slot.expand;
    if (now) {
      pre = slotPre(issue, file);
      cell.appendChild(pre);
    } else {
      boardSlotSeq[issue] = (boardSlotSeq[issue] || 0) + 1;
      boardSlotBusy[issue] = false;
      if (pre !== null) {
        cell.removeChild(pre);
        pre = null;
      }
    }
    slotLogFetch(issue, file);
  });
  // 展开着的格重画时补拉一次（5 秒节流内只在 toggle 那次发过，这里续上），收起的格在 slotLogFetch 入口被挡。
  // / An expanded cell refills on a redraw (within the 5-second throttle only the toggle's fetch went out, this
  // continues from it); collapsed cells are stopped at slotLogFetch's entrance.
  slotLogFetch(issue, file);
  return cell;
}
// 规则卡只画（纯函数：DOM 照入参重建，不碰网络）：标题与说明小字每次都写（失败也保持卡框可见），列表清空后
// 逐条交给 ruleLi；一条都没画出来（响应不是数组，或认不出的条目跳完后一条不剩）就按失败画——亮失败提示、
// 列表为空，绝不画成空卡冒充「没有规则」（fail-closed，#1342 的 decided 评论选 A：服务端正常时至少有
// humanMerge / parallel / onePr 三条，一条不剩只可能是响应异常）。条目里的正则 source / 标签名来自项目配置
// 与 forge 返回，不可信，只用 textContent（ADR 0020）。失败提示与列表互斥：画成功收起提示。
// The card only draws (a pure function: the DOM rebuilt from the argument, no network): title and small print
// write every time (failure keeps the card's frame visible), the list empties and each entry hands to ruleLi;
// when nothing was drawn (the response isn't an array, or every entry skipped as unrecognized) the card draws as
// failed — the failure note lights and the list stays empty, never an empty card posing as "no rules"
// (fail-closed; #1342's decided comment, option A: a healthy server always carries the humanMerge / parallel /
// onePr three, so nothing surviving can only mean a broken response). The entries' regex sources / label names
// come from the project config and forge returns, untrusted — textContent only (ADR 0020). Note and list are
// mutually exclusive: a successful draw tucks the note away.
function renderRules(rules) {
  var list = document.getElementById("bd-rules-list");
  var fail = document.getElementById("bd-rules-fail");
  var title = document.getElementById("bd-rules-title");
  var note = document.getElementById("bd-rules-note");
  title.textContent = BD.rules.h;
  note.textContent = BD.rules.note;
  list.textContent = "";
  var drawn = 0;
  if (Array.isArray(rules)) {
    for (var i = 0; i < rules.length; i++) {
      var li = ruleLi(rules[i]);
      if (li !== null) {
        list.appendChild(li);
        drawn++;
      }
    }
  }
  if (drawn === 0) {
    fail.textContent = BD.rules.fail;
    fail.hidden = false;
  } else {
    fail.hidden = true;
  }
}
// 受保护路径的正则 source 转成路径写法（#1366，纯函数，只影响显示）：逐字符扫描——首部 ^、尾部 $ 去掉，\\. 与 \\/
// 还原成 . 与 /，成对、不嵌套、不以 ? 开头的 (a|b) 分组原样保留（组内同样转换）。扫完还剩任一正则元字符（[ ] * + ? { }、
// 分组之外的 | ( )、未转义的 .、中间的 ^ $、其他反斜杠转义与孤立的 \\）就判为正则（re 为真）：文字仍是转换后的文本，
// 条目旁另画「正则」标记，原文只进 title。必须逐字符扫：先全局替换会把转义点与未转义点混为一谈。服务端截断补的
// 「…」不是元字符；截出的半分组括号不成对，判为正则（安全方向）。只有定位符的 source 转换后没字可显示，退回
// 原文并判为正则，不画空条目。 / Turns a protected path's regex source into path notation (#1366, a pure
// function, display only): a character-by-character scan — the leading ^ and the trailing $ drop, \\. and \\/
// restore to . and /, a paired, unnested (a|b) group not opening with ? stays (converted inside just the same).
// Any regex metacharacter left over after the scan ([ ] * + ? { }, a | ( ) outside a group, an unescaped ., a
// ^ $ in the middle, another backslash escape or a lone \\) marks the entry as a regex (re true): the text is
// still the converted one, the entry wears the extra "regex" mark, and the source goes only into title. The scan
// has to go character by character: a global replace first would run escaped and unescaped dots together. The
// server's clipping mark "…" is no metacharacter; a clipped half group's parens don't pair and it counts as a
// regex (the safe direction). A source of anchors alone converts to nothing to show, so it comes back as the
// original, counts as a regex and never draws an empty bullet.
function rulePath(src) {
  var text = "";
  var re = false;
  var depth = 0;
  var i = src.charAt(0) === "^" ? 1 : 0;
  var end = src.length;
  if (end > i && src.charAt(end - 1) === "$") end--;
  for (; i < end; i++) {
    var ch = src.charAt(i);
    var nx = src.charAt(i + 1);
    if (ch === "\\\\") {
      i++;
      if (nx === "." || nx === "/") {
        text += nx;
      } else {
        re = true;
        text += ch;
        if (nx !== "") text += nx;
      }
    } else if (ch === "(") {
      if (depth > 0 || nx === "?") re = true;
      depth++;
      text += ch;
    } else if (ch === ")") {
      if (depth === 0) re = true;
      else depth--;
      text += ch;
    } else if (ch === "|") {
      if (depth === 0) re = true;
      text += ch;
    } else if ("[]*+?{}.^$".indexOf(ch) >= 0) {
      re = true;
      text += ch;
    } else {
      text += ch;
    }
  }
  if (depth !== 0) re = true;
  if (text === "" && src !== "") return { text: src, re: true };
  return { text: text, re: re };
}
// 单条规则画成一个 li：kind 或字段形状判不过回 null（跳过那一条，#1342 的 decided 评论），合法的句子照
// BD.rules.* 拼——humanMerge 的 {label} 用函数形式的 replace 回填（字符串形式的替换会把标签里的 $& 这类
// 序列当特殊记号展开），parallel 的 {n} 是数字没有这个问题；protected 的句子不带路径，路径逐条进 li 里的
// 子列表（正则 source 没有空格、可达 200 码点，列表样式用 overflow-wrap:anywhere 逐字符换行）：子条目写
// rulePath 转出的路径写法，正则原文进 title（悬停可看），判为正则的条目在文字后挂一个「正则」小标记
// （#1366）。文字只用 textContent。
// One rule draws as one li: an unrecognized kind or a bad field shape returns null (that entry skips alone,
// #1342's decided comment); a legal sentence composes off BD.rules.* — humanMerge's {label} fills back through
// the function form of replace (the string form would expand sequences like $& in the label as special marks),
// while parallel's {n} is a number and carries no such problem; protected's sentence carries no paths — they go
// one per item into the li's sub-list (a regex source has no spaces and reaches 200 code points, the list style
// wraps per character on overflow-wrap:anywhere): a sub-item shows the path notation rulePath turned out, the
// regex source goes into title (the hover shows it), and an entry judged a regex hangs a small "regex" mark
// after its text (#1366). Text only ever goes through textContent.
function ruleLi(e) {
  if (!e || typeof e !== "object") return null;
  var text = null;
  var paths = null;
  if (e.kind === "protected") {
    if (!Array.isArray(e.paths) || e.paths.length === 0) return null;
    for (var i = 0; i < e.paths.length; i++) {
      if (typeof e.paths[i] !== "string" || e.paths[i] === "") return null;
    }
    paths = e.paths;
    text = BD.rules.protected;
  } else if (e.kind === "humanMerge") {
    if (typeof e.label !== "string" || e.label === "") return null;
    var v = e.label;
    text = BD.rules.humanMerge.replace("{label}", function () { return v; });
  } else if (e.kind === "browser") {
    text = BD.rules.browser;
  } else if (e.kind === "parallel") {
    if (typeof e.n !== "number" || !Number.isInteger(e.n) || e.n < 1) return null;
    text = BD.rules.parallel.replace("{n}", String(e.n));
  } else if (e.kind === "onePr") {
    text = BD.rules.onePr;
  } else {
    return null;
  }
  var li = document.createElement("li");
  li.textContent = text;
  if (paths !== null) {
    var sub = document.createElement("ul");
    for (var j = 0; j < paths.length; j++) {
      var p = document.createElement("li");
      var shown = rulePath(paths[j]);
      p.textContent = shown.text;
      p.title = paths[j];
      if (shown.re) {
        var mark = document.createElement("span");
        mark.className = "board-rules-re";
        mark.textContent = BD.rules.regex;
        p.appendChild(mark);
      }
      sub.appendChild(p);
    }
    li.appendChild(sub);
  }
  return li;
}
// 排队等待的秒数照 §7 写成人话，统一走 dur（#1145）：「11 分 0 秒」/「11m 0s」（1 小时以上 dur 会丢秒）；
// 取不到（服务端给 null）写「等待时长未知」。不走 elapsed（它吃 ISO 串）。 / The queue wait's seconds read
// like words per §7 through the shared dur (#1145): "11 分 0 秒" / "11m 0s" (dur drops the seconds past an
// hour); unreadable (the server answered null) reads "wait unknown". Not elapsed (it eats ISO strings).
function ciWait(sec) {
  if (typeof sec !== "number" || !(sec >= 0)) return INFRA.ciWaitUnknown;
  return dur(sec * 1000);
}
// 计数格：数字照写，取不到写 —（fail-visible，不装成 0）。 / A count cell: numbers print as-is, unreadable
// reads — (fail-visible, never dressed up as 0).
function ciNum(v) {
  return typeof v === "number" ? String(v) : "—";
}
// Runner 类型照服务端给的值挑文案；认不出写「未知」（阈值与类型都是服务端算好带来的，页面不重算，ADR 0018）。
// The runner type's copy picks by the server-given value; unrecognized reads unknown (thresholds and types all
// arrive computed from the server, the page never recomputes — ADR 0018).
function ciRunnerType(v) {
  if (v === "project") return INFRA.ciTProject;
  if (v === "group") return INFRA.ciTGroup;
  if (v === "instance") return INFRA.ciTInstance;
  return INFRA.envBUnknown;
}
// Runner 状态三选一，都有文字不只靠颜色：暂停优先（在线但暂停也报暂停），其次在线 / 离线。 / The runner's
// state picks one of three, each carried by text and never color alone: paused first (online yet paused still
// reads paused), then online / offline.
function ciRunnerState(rn) {
  if (!rn || typeof rn !== "object") return INFRA.envBUnknown;
  if (rn.paused === true) return INFRA.ciPaused;
  if (rn.online === true) return INFRA.ciOnline;
  return INFRA.ciOffline;
}
// 画 CI 卡片（#1126）：先按 kind 分流——off 一行结论、unknown（与认不出的形状，fail-visible）一行「查 CI
// 状态失败」；GitHub 表每条 PR 一行（排队 / 运行中 / 失败 / 通过计数加最早排队检查的等待时长，warn 行整行
// 标黄、等待格带「⚠」小标——文字不只靠颜色；单条 PR 查不了整行「查检查失败」，绝不默认算通过），表下提示
// 行写列表可能不完整；GitLab 表每台 Runner 一行（类型 / 状态 / sandpipe 标签，runners 半块 unknown 或空各占
// 一行），表下排队 job 行写条数或「至少 N」（pending 半块独立 fail-closed）。四处查不了都只写本地化说明，
// 原因（含 gh / glab 原始报错，#1230 评审）只进悬停 title。每次重画先清表与三行文案。
// Draws the CI card (#1126): branch on kind first — off is one verdict line, unknown (and an unrecognized shape,
// fail-visible) one line reading "CI status lookup failed"; the GitHub table carries one row per PR (queued /
// running / failed / passed counts plus the oldest queued check's wait, a warn row flagged whole with a ⚠ mark
// on the wait cell — text, never color alone; a PR that can't be queried reads the localized "check lookup
// failed" whole, never defaulting to a pass), with a note line under the table for a possibly incomplete list;
// the GitLab table carries one row per runner (type / state / sandpipe tag, the runners half's unknown or empty
// each taking one row), with the pending-jobs line under it carrying the count or "at least N" (the pending half
// fails closed on its own). All four look-up failures read only the localized wording, the reason (raw gh / glab
// error included, #1230's review) living in the hover title. Every redraw clears the table and the three copy
// lines first.
function renderInfraCi(data) {
  var offEl = document.getElementById("infra-ci-off");
  var statusEl = document.getElementById("infra-ci-status");
  var tbl = document.getElementById("infra-ci-table");
  var pendEl = document.getElementById("infra-ci-pending");
  var noteEl = document.getElementById("infra-ci-note");
  tbl.textContent = "";
  offEl.hidden = true;
  statusEl.hidden = true;
  pendEl.hidden = true;
  noteEl.hidden = true;
  // title 跟着一起复位（#1230 评审）：上一轮 unknown / pending 查不了挂上的原因（含 gh / glab 原始报错），
  // 下一轮走「无 PR」或 pending 成功时不残留在悬停提示上。 / The titles reset alongside (#1230's review): a
  // reason the previous unknown / failed pending round hung up (raw gh / glab error included) doesn't linger
  // in the hover tip when the next round takes "no PR" or a successful pending.
  statusEl.title = "";
  pendEl.title = "";
  noteEl.title = "";
  var kind = data && typeof data === "object" ? data.kind : null;
  if (kind === "off") {
    offEl.textContent = INFRA.ciOff;
    offEl.hidden = false;
    tbl.hidden = true;
    return;
  }
  if (kind !== "github" && kind !== "gitlab") {
    // unknown（整块查不了）与认不出的 kind 都走这里：正文只写「查 CI 状态失败」（#1230 评审，原始报错不上
    // 正文），原因（含 gh 原始输出）只进 title 悬停可见；reason 缺失就没有 title。 / Both an unknown (the
    // whole block unqueryable) and an unrecognized kind land here: the body reads only the localized "CI status
    // lookup failed" (#1230's review, the raw error never on the body), the reason (raw gh output included)
    // living only in the hover title; a missing reason leaves no title.
    var r = kind === "unknown" && typeof data.reason === "string" && data.reason !== "" ? data.reason : "";
    statusEl.textContent = INFRA.ciFetchFail;
    // title 每次重画都重写（上一轮的原因不残留）。 / The title is rewritten each redraw (no reason left over
    // from the previous round).
    statusEl.title = r;
    statusEl.hidden = false;
    tbl.hidden = true;
    return;
  }
  tbl.hidden = false;
  if (kind === "github") {
    var prs = Array.isArray(data.prs) ? data.prs : [];
    if (prs.length === 0) {
      tbl.hidden = true;
      statusEl.textContent = INFRA.ciNoPr;
      statusEl.hidden = false;
    } else {
      head(tbl, ["h-ic-pr", "h-ic-branch", "h-ic-queued", "h-ic-running", "h-ic-failed", "h-ic-passed", "h-ic-wait"], ["", "", "num", "num", "num", "num", "num"]);
      prs.forEach(function (p) {
        // 行元素先归一（数组里混进 null / 非对象按整行「—」画，fail-visible 不静默跳过）。 / Each row element
        // normalizes first (a null / non-object smuggled into the array draws a whole "—" row, fail-visible,
        // never silently skipped).
        var o = p && typeof p === "object" ? p : null;
        var num = o && typeof o.number === "number" ? "#" + String(o.number) : "—";
        var br = o && typeof o.branch === "string" && o.branch !== "" ? o.branch : "—";
        var un = o && o.unknown && typeof o.unknown.reason === "string" && o.unknown.reason !== "" ? o.unknown.reason : null;
        if (un !== null) {
          // 单条 PR 查不了：号与分支照写、整行「查检查失败」跨五列（fail-visible，绝不默认算通过），原因
          // （含 gh 原始报错，#1230 评审）只进 title 悬停可见。 / This PR can't be queried: the number and
          // branch stay, the whole row reads the localized "check lookup failed" across five (fail-visible,
          // never defaulting to a pass), the reason (raw gh error included, #1230's review) living only in the
          // hover title.
          row(tbl, [{ text: num }, { text: br }, { text: INFRA.ciCheckFail, span: 5, title: un }]);
          return;
        }
        if (o === null) {
          row(tbl, [{ text: "—" }, { text: "—", span: 6 }]);
          return;
        }
        // 没有排队也没有运行中的检查（queued 为 0 且 running 不为正数）时等待格写「—」（没有可等的）；有
        // 排队或运行中的照写时长，时长取不到（服务端给 null，常见于只有运行中的检查，#1158）写「等待时长
        // 未知」，不写 —。 / With neither a queued nor a running check (queued 0 and running not positive) the
        // wait cell reads "—" (nothing waiting); with either, the wait shows — unreadable there (the server
        // answers null, usually when only running checks exist, #1158) reading "wait unknown", never "—".
        row(tbl, [
          { text: num },
          { text: br },
          { text: ciNum(o.queued), cls: "num" },
          { text: ciNum(o.running), cls: "num" },
          { text: ciNum(o.failed), cls: "num" },
          { text: ciNum(o.passed), cls: "num" },
          { text: o.queued === 0 && !(o.running > 0) ? "—" : ciWait(o.oldestQueuedSec), cls: "num", tag: o.warn === true ? "⚠ " + INFRA.ciWarn : "" }
        ]);
        if (o.warn === true) tbl.lastChild.className = "ci-warn";
      });
    }
    if (data.truncated === true) {
      noteEl.textContent = INFRA.ciTruncated;
      noteEl.hidden = false;
    }
    return;
  }
  // GitLab：Runner 表（runners 半块 unknown 或空各占一行，不静默），排队 job 行独立 fail-closed。 / GitLab: the
  // runner table (the runners half's unknown or empty each taking a row, never a silent blank), the
  // pending-jobs line failing closed on its own.
  var half = data.runners && data.runners.ok === true && Array.isArray(data.runners.runners) ? data.runners.runners : null;
  head(tbl, ["h-ic-runner", "h-ic-type", "h-ic-state", "h-ic-tag"]);
  if (half === null) {
    // runners 半块查不了：整行「查 Runner 失败」跨四列，原因（含 glab 原始输出，#1230 评审）只进 title
    // 悬停可见。 / An unqueryable runners half: the whole row reads the localized "runner lookup failed"
    // across four, the reason (raw glab output included, #1230's review) living only in the hover title.
    var rr = data.runners && typeof data.runners.reason === "string" && data.runners.reason !== "" ? data.runners.reason : "";
    row(tbl, [{ text: INFRA.ciRunnerFail, span: 4, title: rr }]);
  } else if (half.length === 0) {
    row(tbl, [{ text: INFRA.ciNoRunner, span: 4 }]);
  } else {
    half.forEach(function (rn) {
      row(tbl, [
        { text: rn && rn.id !== null && typeof rn.id === "number" ? "#" + String(rn.id) : "—" },
        { text: ciRunnerType(rn && rn.type) },
        { text: ciRunnerState(rn) },
        { text: rn && rn.sandpipe === true ? INFRA.ciTagYes : INFRA.ciTagNo }
      ]);
    });
  }
  if (data.pending && data.pending.ok === true) {
    var n = typeof data.pending.jobs === "number" ? String(data.pending.jobs) : "0";
    var v = data.pending.atLeast === true ? INFRA.ciAtLeast.split("{n}").join(n) : n;
    pendEl.textContent = INFRA.ciPending.split("{n}").join(v);
  } else {
    // pending 半块查不了：行写「查排队 job 失败」，原因（含 glab 原始输出，#1230 评审）只进 title 悬停可见。
    // / An unqueryable pending half: the line reads the localized "pending-jobs lookup failed", the reason
    // (raw glab output included, #1230's review) living only in the hover title.
    var pr = data.pending && typeof data.pending.reason === "string" && data.pending.reason !== "" ? data.pending.reason : "";
    pendEl.textContent = INFRA.ciPendingFail;
    pendEl.title = pr;
  }
  pendEl.hidden = false;
}
function show(snap) {
  var focusKey = focusedRowKey();
  if (loadTimer !== null) {
    clearTimeout(loadTimer);
    loadTimer = null;
  }
  document.getElementById("skeleton").hidden = true;
  document.getElementById("load-error").hidden = true;
  document.getElementById("overview-grid").hidden = false;
  last = snap;
  // 派活卡片随帧的 dispatch 开关显示（#1310）：帧里没有或不是 true 一律藏（fail-closed），与服务端接口的
  // 判定同源。 / The dispatch card follows the frame's dispatch switch (#1310): absent from the frame or not
  // true, it always hides (fail-closed), one source with the endpoint's own verdict.
  document.getElementById("dispatch-card").hidden = snap.dispatch !== true;
  renderStrip(snap);
  renderRunning(snap);
  showTables(snap);
  renderTodo(snap);
  renderInbox(snap);
  renderQueue(snap);
  renderIssues(snap);
  renderInfra(snap);
  renderBoard(snap);
  renderBanners(snap);
  renderDeps(snap);
  if (routedIssue !== null) renderIssue(routedIssue);
  restoreRowFocus(focusKey);
  notifyAlerts(snap);
}
// 清除全部限额的按钮（弹窗确认，#685）：文案也是服务端下发的隐藏 span；按钮传进 action，结果就近写进限额
// 卡片（#1241）。这颗按钮不在 show 的重画范围里（只重画表格），忙碌禁用与解禁都由 action 直接设。 / The
// clear-all-limits button (with a confirm dialog, #685): its copy comes from a server-supplied hidden span too;
// the button rides into action so the result lands inside the limits card (#1241). This one sits outside show's
// redraw (tables only), so action sets and clears its busy disable itself.
document.getElementById("clear-all").textContent = ACT.clearAll;
document.getElementById("clear-all").onclick = function () { action("/api/limits/clear", ACT.confirmClearAll, document.getElementById("clear-all")); };
// j / k 在当前可见路由的行间移动焦点（§6）：没有焦点时 j 到第一行、k 到最后一行，到头停住。选择器排除
// [role=radio]（#1095）：趋势页分段控件 roving 之后选中档也带 tabindex=0，j / k 只在行间走、分段控件靠
// Tab 与方向键。 / j / k move the focus across the visible route's rows (§6): with nothing focused j lands on
// the first row and k on the last; they stop at the ends. The selector skips [role=radio] (#1095): after the
// trends segmented control went roving its selected segment also carries tabindex=0 — j / k walk rows only,
// the segmented control is driven by Tab and the arrow keys.
function moveFocus(dir) {
  var root = document.getElementById(visibleRoute);
  if (!root) return;
  var rows = root.querySelectorAll("[tabindex=\\"0\\"]:not([role=radio])");
  if (rows.length === 0) return;
  var cur = -1;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i] === document.activeElement) {
      cur = i;
      break;
    }
  }
  var next = cur < 0 ? (dir > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, cur + dir));
  rows[next].focus();
}
// 命令面板（⌘K / Ctrl+K）：页面 + 快照里的议题，按子串 / 子序列模糊匹配（不拿输入拼正则），↑↓ 选择、
// Enter 跳转；打开时焦点在输入框（§8 第一项），Esc 原生关闭并把焦点还给触发元素。
// The command palette (⌘K / Ctrl+K): pages plus the snapshot's issues, matched fuzzily by substring /
// subsequence (the input never becomes a regex), ↑↓ to pick and Enter to jump; on open the focus sits in the
// input (§8's first item), and Esc closes natively, handing focus back to the trigger.
var cmdk = document.getElementById("cmdk");
var cmdkInput = document.getElementById("cmdk-input");
var cmdkList = document.getElementById("cmdk-list");
var cmdkEmpty = document.getElementById("cmdk-empty");
var cmdkAll = [];
var cmdkShown = [];
var cmdkActive = 0;
function fuzzy(q, text) {
  if (text.indexOf(q) >= 0) return true;
  var i = 0;
  for (var j = 0; j < text.length && i < q.length; j++) {
    if (text.charAt(j) === q.charAt(i)) i++;
  }
  return i === q.length;
}
function paletteItems() {
  var items = [];
  ROUTES.forEach(function (r) {
    var a = document.querySelector(".nav a[data-route=\\"" + r + "\\"]");
    items.push({ text: a.textContent, search: r + " " + a.textContent, href: "#/" + r });
  });
  if (last) {
    issueIndex(last).forEach(function (s) {
      if (!isIssueNum(s.num)) return;
      items.push({ text: "#" + s.num + " " + s.title, search: "#" + s.num + " " + s.num + " " + s.title + " " + (s.state ? s.state.text : ""), href: "#/issue/" + s.num });
    });
  }
  return items;
}
function renderCmdk() {
  var q = cmdkInput.value.toLowerCase();
  cmdkShown = [];
  cmdkAll.forEach(function (it) {
    if (fuzzy(q, it.search.toLowerCase())) cmdkShown.push(it);
  });
  cmdkActive = 0;
  cmdkList.textContent = "";
  cmdkShown.forEach(function (it, i) {
    var li = document.createElement("li");
    li.textContent = it.text;
    if (i === 0) li.className = "active";
    li.onclick = function () { jumpCmdk(i); };
    cmdkList.appendChild(li);
  });
  cmdkList.hidden = cmdkShown.length === 0;
  cmdkEmpty.hidden = cmdkShown.length !== 0;
}
function moveCmdk(d) {
  if (cmdkShown.length === 0) return;
  cmdkActive = Math.min(cmdkShown.length - 1, Math.max(0, cmdkActive + d));
  for (var i = 0; i < cmdkList.children.length; i++) {
    cmdkList.children[i].className = i === cmdkActive ? "active" : "";
  }
  if (cmdkList.children[cmdkActive]) cmdkList.children[cmdkActive].scrollIntoView({ block: "nearest" });
}
function jumpCmdk(i) {
  var it = cmdkShown[i];
  cmdk.close();
  if (it) location.hash = it.href;
}
function openCmdk() {
  cmdkAll = paletteItems();
  cmdkInput.value = "";
  renderCmdk();
  cmdk.showModal();
  cmdkInput.focus();
}
document.getElementById("cmdk-btn").onclick = openCmdk;
cmdkInput.addEventListener("input", renderCmdk);
cmdkInput.addEventListener("keydown", function (e) {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    moveCmdk(1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    moveCmdk(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    jumpCmdk(cmdkActive);
  }
});
// 键盘（§6）：⌘K / Ctrl+K 命令面板、? 帮助、g + o/i/d/b/t/f/e/s 跳页、j / k 移动行焦点；焦点在输入框或弹窗里时
// 单键一律不响应（Esc 关弹窗是 <dialog> 的原生行为，关闭后焦点也由原生回到触发元素）。g 等第二键，期间按
// 别的键就取消；跳页映射用无原型对象避免 __proto__ 这类键。 / Keyboard (§6): ⌘K / Ctrl+K the palette, ? help,
// g + o/i/d/b/t/f/e/s jumps and j / k row focus; while the focus sits in an input or a dialog single keys never respond
// (Esc closing a dialog is the <dialog>'s native behavior, which also returns focus to the trigger). g waits for
// its second key and any other key in between cancels; the jump map is a prototype-less object to keep
// __proto__-like keys out.
var GOTO = Object.create(null);
GOTO.o = "overview";
GOTO.i = "issues";
GOTO.d = "deps";
GOTO.b = "board";
GOTO.t = "trends";
GOTO.f = "factory";
GOTO.e = "infra";
GOTO.s = "settings";
var pendingG = false;
function inTextTarget(tg) {
  var tag = tg && tg.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!(tg && tg.isContentEditable);
}
document.addEventListener("keydown", function (e) {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
    e.preventDefault();
    openCmdk();
    return;
  }
  // 其余带修饰键的组合（Ctrl+J 下载、Alt+G 等）留给浏览器，不当单键处理。 / Any other modifier combo (Ctrl+J
  // downloads, Alt+G, ...) is the browser's, not a single-key shortcut.
  if (e.ctrlKey || e.metaKey || e.altKey) {
    pendingG = false;
    return;
  }
  var tgt = e.target;
  // Esc 先关收件箱的 ⋯ 菜单（§6：Esc 关菜单、焦点回到触发按钮）；菜单没开时是空操作，下面的分支照旧。
  // Esc first closes the inbox's ⋯ menu (§6: Esc closes a menu, focus back to its trigger); a no-op with no
  // menu open, and the branch below proceeds as usual.
  if (e.key === "Escape") closeInboxMenu(true);
  if (e.key === "Escape" || inTextTarget(tgt) || (tgt && tgt.closest && tgt.closest("dialog"))) {
    pendingG = false;
    return;
  }
  if (pendingG) {
    pendingG = false;
    var dest = GOTO[e.key];
    if (dest) location.hash = "#/" + dest;
    return;
  }
  if (e.key === "g") {
    pendingG = true;
    return;
  }
  if (e.key === "?") {
    document.getElementById("help-dlg").showModal();
    return;
  }
  if (e.key === "j" || e.key === "k") {
    moveFocus(e.key === "j" ? 1 : -1);
  }
});
applyTheme();
route();
var es = new EventSource("/events");
es.onopen = function () {
  connected = true;
  sseDownAt = null;
  sseState(true);
};
es.onerror = function () {
  // 记下断开时刻；已在等就不动（重连失败不刷新计时）。 / Note the disconnect moment; while already waiting leave
  // it (a failed reconnect doesn't restart the clock).
  if (sseDownAt === null) sseDownAt = Date.now();
  connected = false;
  sseState(false);
  // 马上重算一次：断开立刻露出「刷新于 N 秒前」，不等下一秒的定时器。 / Recompute right away: "refreshed N
  // seconds ago" shows the moment we drop, without waiting for the next 1s tick.
  tickAgo();
};
es.onmessage = function (m) {
  // 解析成功并画完才记「刚收到」（写法见 recvAt 的声明）。 / Mark "just received" only after the frame parses and
  // renders (see recvAt's declaration for why not inside show).
  try { show(JSON.parse(m.data)); recvAt = Date.now(); } catch (e) { /* 坏帧丢掉 / drop a bad frame */ }
};
sseState(false);
</script>
</body>
</html>
`;
}
