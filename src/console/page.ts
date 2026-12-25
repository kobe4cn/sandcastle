// 控制台页面（sandpipe ui，ADR 0018 / 0020）：第二期外壳——左侧导航（总览 / 议题 / 依赖图 / 趋势 / 设置）、
// 顶部常驻状态条（控制器三态、运行中 N/max、限额、刷新于 N 秒前、SSE 实时 / 重连中）、主区按 URL hash 切换
// （认不出的 hash 回总览）；第一版的运行、待办、队列、用量 / 限额面板原样迁进总览，议题等四页先放空状态占位。
// 仍照 ADR 0018：内联 HTML 加原生 JS（esbuild 入口只有 cli / index，见 scripts/build.mjs，所以不加 assets、
// 不引前端框架），样式在 page-style.ts 的 consoleStyle()。客户端只经 EventSource 收 /events 的快照、写值只用
// textContent / setAttribute（图标 href 全是页面里写死的 #i-* 常量，不拼任何数据）；服务端的插值（状态文案）
// 一律过 escapeHtml，动态文案走隐藏 span，客户端 label(id) 读 textContent。快照里的文本在服务端已脱敏。
// The console page (sandpipe ui, ADR 0018 / 0020): the phase-2 shell — left navigation (overview / issues /
// deps / trends / settings), a persistent top status strip (the controller's three states, running N/max, the
// limits state, refreshed N seconds ago, SSE live / reconnecting), and the main area switched by URL hash (an
// unknown hash falls back to the overview); the v1 runs, to-do, queue and usage / limits panels move into the
// overview unchanged, with the four other pages left as empty-state placeholders. Still ADR 0018: inline HTML
// with vanilla JS (esbuild's entries are cli / index only, see scripts/build.mjs, so no assets and no front-end
// framework), with the styles in page-style.ts's consoleStyle(). The client only receives /events snapshots
// through EventSource and only writes via textContent / setAttribute (icon hrefs are all #i-* constants defined
// in the page itself, no data is ever concatenated in); server-side interpolation (the state labels) always goes
// through escapeHtml, dynamic copy rides the hidden spans, and the client's label(id) reads their textContent.
// Text inside the snapshot is redacted server-side already.
import { escapeHtml } from "../report.ts";
import { t } from "../term.ts";
import { consoleStyle } from "./page-style.ts";

/** 渲染控制台页面（按终端语言；cookie 会随请求自动带上，页面不用碰 token）。 / Renders the console page (in the terminal language; the cookie rides along with requests, the page never touches the token). */
export function consolePage(): string {
  // 三种状态的文案在服务端定好、藏在页面里，客户端按 controller 键取——脚本里就没有服务端插值了。 / The three state labels are decided server-side and hidden in the page; the client picks one by the controller key, leaving no interpolation inside the script.
  const label = (zh: string, en: string): string => escapeHtml(t(zh, en));
  return `<!doctype html>
<html lang="${t("zh", "en")}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sandpipe</title>
<style>${consoleStyle()}</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
<symbol id="i-home" viewBox="0 0 24 24"><path d="M3 11 12 4l9 7"/><path d="M5 10v10h14V10"/></symbol>
<symbol id="i-list" viewBox="0 0 24 24"><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></symbol>
<symbol id="i-graph" viewBox="0 0 24 24"><rect x="2.5" y="4" width="6" height="5" rx="1"/><rect x="15.5" y="4" width="6" height="5" rx="1"/><rect x="15.5" y="15" width="6" height="5" rx="1"/><path d="M8.5 6.5h7M12 6.5v11h3.5"/></symbol>
<symbol id="i-chart" viewBox="0 0 24 24"><path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 6-7"/></symbol>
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
</defs></svg>
<div class="app">
<header class="topbar">
<div class="brand"><span class="brand-mark" aria-hidden="true">s</span>sandpipe</div>
<div class="status-strip" id="strip" aria-label="${label("全局状态", "Global status")}">
<span class="stat" id="stat-controller"><svg class="i" aria-hidden="true"><use id="controller-use" href="#i-ok"/></svg><span id="controller">…</span></span>
<span class="stat" id="stat-running"><svg class="i" aria-hidden="true"><use href="#i-running"/></svg><span>${label("运行中", "Running")} <b id="run-count">0</b>/<span id="run-max">—</span></span></span>
<span class="stat" id="stat-limits"><svg class="i" aria-hidden="true"><use id="limits-use" href="#i-check"/></svg><span id="limits-stat"></span></span>
<span class="stat" id="stat-ago"><svg class="i" aria-hidden="true"><use href="#i-clock"/></svg><span>${label("刷新于", "Refreshed")} <b id="ago">–</b> ${label("秒前", "s ago")}</span></span>
<span class="stat" id="stat-sse"><svg class="i" aria-hidden="true"><use id="sse-use" href="#i-signal"/></svg><span id="sse">…</span></span>
</div>
<div class="top-actions">
<button class="btn-ghost" id="theme-btn" type="button"></button>
</div>
</header>
<nav class="nav" aria-label="${label("主导航", "Main navigation")}">
<a href="#/overview" data-route="overview"><svg class="i" aria-hidden="true"><use href="#i-home"/></svg>${label("总览", "Overview")}</a>
<a href="#/issues" data-route="issues"><svg class="i" aria-hidden="true"><use href="#i-list"/></svg>${label("议题", "Issues")}</a>
<a href="#/deps" data-route="deps"><svg class="i" aria-hidden="true"><use href="#i-graph"/></svg>${label("依赖图", "Dependencies")}</a>
<a href="#/trends" data-route="trends"><svg class="i" aria-hidden="true"><use href="#i-chart"/></svg>${label("趋势", "Trends")}</a>
<a href="#/settings" data-route="settings"><svg class="i" aria-hidden="true"><use href="#i-gear"/></svg>${label("设置", "Settings")}</a>
</nav>
<main id="main">
<section data-route="overview" id="route-overview">
<h1>${label("总览", "Overview")}</h1>
<p class="lease" id="lease"></p>
<p class="lease" id="action-msg" role="status"></p>
<div class="grid-2">
<div class="stack">
<section class="card">
<div class="card-head"><h2>${t("运行状态", "Runs")}</h2></div>
<table id="running">
<thead><tr><th>${label("议题号", "Issue")}</th><th>${label("交付 ID", "Delivery")}</th><th>${label("阶段", "Phase")}</th><th>${label("已用时长", "Elapsed")}</th><th>${label("操作", "Actions")}</th></tr></thead>
<tbody id="running-body"></tbody>
</table>
<p class="lease" id="running-empty" hidden style="padding:0 16px 12px">${label("没有在跑的交付", "No running deliveries")}</p>
</section>
<section class="card">
<div class="card-head"><h2>${label("队列", "Queue")}</h2></div>
<p class="lease" id="queue-note" hidden style="padding:0 16px"></p>
<table id="queue">
<thead><tr><th>${label("议题号", "Issue")}</th><th>${label("状态", "State")}</th><th>${label("没开工的原因", "Why not started")}</th></tr></thead>
<tbody id="queue-body"></tbody>
</table>
<p class="lease" id="queue-empty" hidden style="padding:0 16px 12px">${label("没有候选议题", "No candidate tickets")}</p>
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
<table id="usage-table"></table>
</section>
<section class="card">
<div class="card-head"><h2>${label("限额", "Limits")}</h2></div>
<table id="limits-table"></table>
<p class="card-foot"><button id="clear-all" type="button"></button></p>
</section>
</div>
</div>
</section>
<section data-route="issues" id="route-issues" hidden>
<h1>${label("议题", "Issues")}</h1>
<div class="empty">
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b>${label("议题列表还没接上", "The issue list isn't wired up yet")}</b>
<p>${label("这一页以后按状态浏览范围内的全部议题；第二期先把外壳立起来，列表由后续版本接上。现在可以在总览的「运行状态」和「队列」面板看每个议题进行到哪一步，或直接到 GitHub 看。", "This page will list every issue in scope by state; the shell lands first and the list follows in a later version. For now the overview's Runs and Queue panels show where each issue stands, or read the issues on GitHub directly.")}</p>
</div>
</section>
<section data-route="deps" id="route-deps" hidden>
<h1>${label("依赖图", "Dependencies")}</h1>
<div class="empty">
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b>${label("依赖图还没画出来", "The dependency graph isn't drawn yet")}</b>
<p>${label("依赖图会按 Blocked by / Parent 关系把议题分层摆开。现在队列面板的「没开工的原因」一列写着每个议题被谁挡住。", "The graph will lay the issues out in layers by their Blocked by / Parent relations. For now the Queue panel's why-not-started column already says who blocks each issue.")}</p>
</div>
</section>
<section data-route="trends" id="route-trends" hidden>
<h1>${label("趋势", "Trends")}</h1>
<div class="empty">
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b>${label("趋势还没有视图", "Trends have no charts yet")}</b>
<p>${label("合并周期、首次过门槛率这类指标由后续版本接上。现在「用量」面板能看到今天和最近 7 天的 token 用量。", "Metrics like merge cycle time and the first-pass gate rate follow in a later version. The Usage panel already shows today's and the last 7 days' token usage.")}</p>
</div>
</section>
<section data-route="settings" id="route-settings" hidden>
<h1>${label("设置", "Settings")}</h1>
<div class="empty">
<svg class="i" aria-hidden="true"><use href="#i-idle"/></svg>
<b>${label("设置项还没迁进来", "Settings haven't moved in yet")}</b>
<p>${label("编辑范围、通知目标这些管理操作由后续版本接上。现在范围仍在 .sandcastle/only.txt 里改，下一轮调度生效。", "Management actions like editing the scope and the notification targets follow in a later version. The scope still lives in .sandcastle/only.txt and takes effect on the next scheduling round.")}</p>
</div>
</section>
</main>
</div>
<span id="l-online" hidden>${label("在线", "online")}</span>
<span id="l-offline" hidden>${label("离线", "offline")}</span>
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
<span id="h-ut" hidden>${label("今天", "Today")}</span>
<span id="h-uw" hidden>${label("7 天", "7 days")}</span>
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
<span id="t-stuck" hidden>${label("卡住", "stuck")}</span>
<span id="t-prOpen" hidden>${label("等审 PR", "PR awaiting review")}</span>
<span id="t-needsTriage" hidden>${label("待分诊", "needs triage")}</span>
<span id="t-mainBroken" hidden>${label("main 坏了", "main broken")}</span>
<span id="t-fetched" hidden>${label("拉取于", "fetched at")}</span>
<span id="t-failed" hidden>${label("拉取失败，数据来自", "fetch failed; data from")}</span>
<span id="t-pending" hidden>${label("尚未拉取", "not fetched yet")}</span>
<span id="q-scheduled" hidden>${label("已调度", "scheduled")}</span>
<span id="q-running" hidden>${label("在跑", "running")}</span>
<span id="q-skipped" hidden>${label("跳过", "skipped")}</span>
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
  skipped: label("q-skipped")
};
var ACT = {
  cancel: label("a-cancel"),
  retry: label("a-retry"),
  resume: label("a-resume"),
  clear: label("a-clear"),
  clearAll: label("a-clearall"),
  confirmCancel: label("a-confirm-cancel"),
  confirmClear: label("a-confirm-clear"),
  confirmClearAll: label("a-confirm-clearall"),
  failed: label("a-failed")
};
// 状态条和主题的动态文案也走隐藏 span（服务端 t() 定好）。 / The strip's and the theme's dynamic copy rides the
// hidden spans too (decided server-side by t()).
var STRIP = {
  live: label("l-live"),
  reconnect: label("l-reconnect"),
  noLimit: label("s-nolimit"),
  limited: label("s-limited"),
  reset: label("s-reset")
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
var ROUTES = ["overview", "issues", "deps", "trends", "settings"];
// 展开着的门槛日志尾部按议题号记住，SSE 刷新后保持；用无原型对象避免 __proto__ 这类键。 / Gate-log tails stay open by issue across SSE refreshes; a prototype-less object keeps __proto__-like keys out.
var expanded = Object.create(null);
var last = null;
// 最近一次快照的时刻，「刷新于 N 秒前」从这里起算。 / The latest snapshot's moment; "refreshed N seconds ago" counts from it.
var lastAt = null;
function label(id) { return document.getElementById(id).textContent; }
function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}
// 已用时长在前端按快照时间算；startedAt 缺（老格式交付 ID）或晚于快照时显示 —。 / Elapsed is computed here from the snapshot time; — shows when startedAt is missing (an old delivery id) or later than the snapshot.
function elapsed(startedAt, at) {
  if (!startedAt) return "—";
  var ms = Date.parse(at) - Date.parse(startedAt);
  if (!(ms >= 0)) return "—";
  var s = Math.floor(ms / 1000);
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  if (h > 0) return h + "h" + pad2(m) + "m";
  if (m > 0) return m + "m" + pad2(s % 60) + "s";
  return s + "s";
}
function tailRow(r) {
  var tr = document.createElement("tr");
  var td = document.createElement("td");
  td.colSpan = 5;
  var pre = document.createElement("pre");
  pre.id = "tail-" + r.issue;
  pre.textContent = (r.gateTail || []).join("\\n");
  td.appendChild(pre);
  tr.appendChild(td);
  return tr;
}
// 建一个操作按钮：点击不当成所在行的展开（stopPropagation）。 / Builds an action button: its click must not count
// as the containing row's expand toggle (stopPropagation).
function opButton(text, fn) {
  var b = document.createElement("button");
  b.textContent = text;
  b.onclick = function (e) {
    e.stopPropagation();
    fn();
  };
  return b;
}
// 一次控制台操作（#685）：取消 / 清除先弹窗确认（重试 / 恢复不弹，ask 不传就不问），确认后先 GET /api/nonce
// 取新的一次性 nonce，再 POST（nonce 放 x-sandpipe-nonce 头），结果 message 显示在 action-msg。 / One console
// action (#685): cancel / clear confirm first (retry / resume don't — no ask, no dialog), then a fresh one-time
// nonce comes from GET /api/nonce before the POST (in the x-sandpipe-nonce header), and the result message shows in
// action-msg.
function action(path, ask) {
  if (ask && !confirm(ask)) return;
  var msg = document.getElementById("action-msg");
  fetch("/api/nonce").then(function (r) { return r.json(); }).then(function (n) {
    return fetch(path, { method: "POST", headers: { "x-sandpipe-nonce": n.nonce } });
  }).then(function (r) { return r.json(); }).then(function (out) {
    msg.textContent = out.message;
  }).catch(function () {
    msg.textContent = ACT.failed;
  });
}
function runRow(r, snap) {
  var tr = document.createElement("tr");
  var cells = [r.issue, r.delivery, r.phase, elapsed(r.startedAt, snap.at)];
  for (var i = 0; i < cells.length; i++) {
    var td = document.createElement("td");
    td.textContent = cells[i];
    tr.appendChild(td);
  }
  var ops = document.createElement("td");
  ops.appendChild(opButton(ACT.cancel, function () { action("/api/cancel/" + encodeURIComponent(r.delivery), ACT.confirmCancel); }));
  ops.appendChild(document.createTextNode(" "));
  ops.appendChild(opButton(ACT.retry, function () { action("/api/retry/" + encodeURIComponent(r.delivery)); }));
  ops.appendChild(document.createTextNode(" "));
  ops.appendChild(opButton(ACT.resume, function () { action("/api/resume/" + encodeURIComponent(r.delivery)); }));
  tr.appendChild(ops);
  tr.className = "run-row";
  // 点一行展开 / 收起这个议题的门槛日志尾部。 / Clicking a row toggles this ticket's gate-log tail.
  tr.onclick = function () {
    expanded[r.issue] = !expanded[r.issue];
    if (last) show(last);
  };
  return tr;
}
function renderRunning(snap) {
  var running = snap.running || [];
  document.getElementById("running").hidden = running.length === 0;
  document.getElementById("running-empty").hidden = running.length !== 0;
  var body = document.getElementById("running-body");
  body.textContent = "";
  running.forEach(function (r) {
    body.appendChild(runRow(r, snap));
    if (expanded[r.issue]) body.appendChild(tailRow(r));
  });
}
function head(table, ids) {
  var tr = document.createElement("tr");
  ids.forEach(function (id) {
    var th = document.createElement("th");
    th.textContent = label(id);
    tr.appendChild(th);
  });
  table.appendChild(tr);
}
function row(table, cs) {
  var tr = document.createElement("tr");
  cs.forEach(function (c) {
    var td = document.createElement("td");
    if (c.btn) td.appendChild(opButton(c.btn.text, c.btn.fn));
    else td.textContent = c.text;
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
  var kind = document.createElement("span");
  kind.textContent = (TODO_LABEL[it.kind] || it.kind) + " ";
  li.appendChild(kind);
  var url = safeUrl(it.url);
  var title = document.createElement(url ? "a" : "span");
  // textContent 只写值，不碰 innerHTML：标题里的 <script> 之类永远是文本。 / textContent only ever writes, never
  // innerHTML: a <script> inside a title stays text forever.
  title.textContent = "#" + it.issue + " " + it.title;
  if (url) {
    title.href = url;
    title.target = "_blank";
    title.rel = "noopener";
  }
  li.appendChild(title);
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
  if (todo && todo.error) meta.textContent = TODO_META.failed + " " + (todo.fetchedAt || "—") + " " + todo.error;
  else if (todo && todo.fetchedAt) meta.textContent = TODO_META.fetched + " " + todo.fetchedAt;
  else meta.textContent = TODO_META.pending;
  var list = document.getElementById("todo-list");
  list.textContent = "";
  items.forEach(function (it) {
    list.appendChild(todoItem(it));
  });
  document.getElementById("todo-empty").hidden = items.length !== 0;
}
// 队列面板（控制台 6，#688）：说明和链接都是服务端算好的（议题号校验过才给 href），这里只渲染；链接仍只认
// https:// 开头，值一律 textContent。快照过期时 note 在上、行照常列出；损坏 / 缺失时只有 note。
// The queue panel (console 6, #688): the reasons and links are computed server-side (an href only for validated
// numbers); this only renders, links still take only https:// urls and every value goes through textContent. A
// stale snapshot shows the note above the rows as usual; a corrupt / missing one leaves just the note.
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
    state.textContent = QUEUE_LABEL[r.state] || r.state;
    tr.appendChild(state);
    var why = document.createElement("td");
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
    tr.appendChild(why);
    body.appendChild(tr);
  });
}
/* 档案名来自本机的不可信文件，这里只走 createElement + textContent，不用 innerHTML。 / Profile names come from untrusted local files, so this only uses createElement + textContent, never innerHTML. */
function showTables(snap) {
  var usage = snap.usage || { today: [], week: [] };
  var ut = document.getElementById("usage-table");
  ut.textContent = "";
  head(ut, ["h-up", "h-uph", "h-ut", "h-uw"]);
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
    row(ut, [{ text: r.profile }, { text: r.phase }, { text: String(r.today) }, { text: String(r.week) }]);
  });
  var limits = snap.limits || [];
  var lt = document.getElementById("limits-table");
  lt.textContent = "";
  head(lt, ["h-lp", "h-lu", "h-la", "h-ls", "h-lx"]);
  if (limits.length === 0) row(lt, [{ text: label("l-none"), span: 5 }]);
  else limits.forEach(function (r) {
    row(lt, [
      { text: r.profile },
      { text: r.until },
      { text: r.at || "-" },
      { text: r.expired ? label("l-expired") : label("l-waiting"), cls: r.expired ? "expired" : "" },
      // 每行一个清除按钮（弹窗确认，#685）。 / One clear button per row (with a confirm dialog, #685).
      { text: "", btn: { text: ACT.clear, fn: function () { action("/api/limits/clear/" + encodeURIComponent(r.profile), ACT.confirmClear); } } }
    ]);
  });
}
// 状态条：控制器三态（图标 + 文字 + 色）、运行中 N/max（max 是项目 maxParallel，读不到显示 —）、限额状态
//（有生效中的限额显示最早恢复时间，否则「无限额」）、「刷新于 N 秒前」。租约的 pid / host 放悬停提示和总览
// 的 lease 行，状态条只写状态本身（§7：精确信息放 title）。
// The status strip: the controller's three states (icon + text + color), running N/max (max is the project's
// maxParallel, — when unreadable), the limits state (the earliest reset time while a limit is in force, "no
// limit" otherwise), and "refreshed N seconds ago". The lease's pid / host go into the hover tip and the
// overview's lease line — the strip itself carries just the state (§7: precise details in the title).
function renderStrip(snap) {
  var c = CTRL[snap.controller] || CTRL.otherHost;
  document.getElementById("controller-use").setAttribute("href", "#" + c.icon);
  var el = document.getElementById("controller");
  el.textContent = LABEL[snap.controller] || snap.controller;
  el.className = c.cls;
  var lease = snap.lease;
  var leaseText = lease ? "pid " + lease.pid + " @ " + (lease.host || "-") : "";
  document.getElementById("stat-controller").setAttribute("title", leaseText);
  document.getElementById("lease").textContent = leaseText;
  document.getElementById("run-count").textContent = String((snap.running || []).length);
  document.getElementById("run-max").textContent = snap.maxParallel == null ? "—" : String(snap.maxParallel);
  var active = (snap.limits || []).filter(function (r) { return !r.expired; });
  var ls = document.getElementById("limits-stat");
  if (active.length === 0) {
    document.getElementById("limits-use").setAttribute("href", "#i-check");
    ls.textContent = STRIP.noLimit;
    ls.className = "";
  } else {
    // 快照的限额行已按恢复时间升序（usage-panel 排好），第一个未到期的就是最早恢复的一条。 / The snapshot's
    // limit rows are sorted by reset time ascending (usage-panel does it), so the first unexpired one lifts earliest.
    var first = active[0];
    document.getElementById("limits-use").setAttribute("href", "#i-clock");
    ls.textContent = STRIP.limited + " " + first.profile + " · " + STRIP.reset + " " + first.until;
    ls.className = "t-warn";
  }
  document.getElementById("stat-ago").setAttribute("title", snap.at);
  lastAt = Date.parse(snap.at);
  tickAgo();
}
// 「刷新于 N 秒前」每秒走动：从快照时刻起算，时钟拨回（历史回放等）时停在 0。 / "Refreshed N seconds ago"
// ticks every second from the snapshot's moment, clamped at 0 if the clock moves backwards (a replay and the like).
function tickAgo() {
  if (lastAt === null || isNaN(lastAt)) return;
  var s = Math.max(0, Math.floor((Date.now() - lastAt) / 1000));
  document.getElementById("ago").textContent = String(s);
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
// hash 路由：#/overview 等五个认得出的路由切主区并高亮导航；认不出的 hash 显示总览（不回写 URL，刷新后仍按
// 原 hash 判）。初始就调一次，刷新后停在原处。 / Hash routing: the five recognized routes switch the main area
// and highlight the nav; an unknown hash shows the overview without rewriting the URL, so a refresh still judges
// by the original hash. Called once up front, which is what keeps a refresh on the same route.
function route() {
  // hash 为空（sandpipe ui 的链接 302 跳回 / 后）时补写 #/overview；用 replaceState 不多一条历史记录。 / With an
  // empty hash (after the sandpipe ui link's 302 back to /) fill in #/overview; replaceState adds no history entry.
  if (location.hash === "" || location.hash === "#") history.replaceState(null, "", "#/overview");
  var h = location.hash.replace(/^#\\/?/, "");
  var key = ROUTES.indexOf(h) >= 0 ? h : "overview";
  ROUTES.forEach(function (r) {
    document.getElementById("route-" + r).hidden = r !== key;
    var a = document.querySelector(".nav a[data-route=\\"" + r + "\\"]");
    if (r === key) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
}
window.addEventListener("hashchange", route);
function show(snap) {
  last = snap;
  renderStrip(snap);
  renderRunning(snap);
  showTables(snap);
  renderTodo(snap);
  renderQueue(snap);
}
// 清除全部限额的按钮（弹窗确认，#685）：文案也是服务端下发的隐藏 span。 / The clear-all-limits button (with a
// confirm dialog, #685): its copy comes from a server-supplied hidden span too.
document.getElementById("clear-all").textContent = ACT.clearAll;
document.getElementById("clear-all").onclick = function () { action("/api/limits/clear", ACT.confirmClearAll); };
applyTheme();
route();
var es = new EventSource("/events");
es.onopen = function () { sseState(true); };
es.onerror = function () { sseState(false); };
es.onmessage = function (m) {
  try { show(JSON.parse(m.data)); } catch (e) { /* 坏帧丢掉 / drop a bad frame */ }
};
sseState(false);
</script>
</body>
</html>
`;
}
