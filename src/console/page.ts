// 控制台页面（sandpipe ui，ADR 0018）：内联 HTML 加原生 JS（esbuild 入口只有 cli / index，见 scripts/build.mjs，
// 所以不加 assets、不引前端框架）。客户端只经 EventSource 收 /events 的快照、写值只用 textContent；服务端的
// 插值（状态文案）一律过 escapeHtml。快照里的文本在服务端已脱敏。
// The console page (sandpipe ui, ADR 0018): inline HTML with vanilla JS (esbuild's entries are cli / index only, see
// scripts/build.mjs, so no assets and no front-end framework). The client only receives /events snapshots through
// EventSource and only writes via textContent; server-side interpolation (the state labels) always goes through
// escapeHtml. Text inside the snapshot is redacted server-side already.
import { escapeHtml } from "../report.ts";
import { t } from "../term.ts";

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
<style>
body { font-family: system-ui, sans-serif; margin: 2rem; color: #111; background: #fff; }
h1 { font-size: 1.2rem; }
h2 { font-size: 1rem; margin-top: 2rem; }
.state { font-size: 1.5rem; font-weight: 600; }
.state.online { color: #166534; }
.state.offline { color: #991b1b; }
.state.otherHost { color: #92400e; }
.lease, .at { color: #555; }
table { border-collapse: collapse; margin: 0.5rem 0; }
th, td { text-align: left; padding: 0.2rem 1rem 0.2rem 0; vertical-align: top; }
tbody tr.run-row { cursor: pointer; }
pre { background: #f6f6f6; padding: 0.5rem; overflow: auto; max-height: 16rem; font-size: 0.85rem; }
#usage-table th, #usage-table td, #limits-table th, #limits-table td { border: 1px solid #ccc; padding: 0.2rem 0.6rem; font-size: 0.9rem; }
td.expired { color: #991b1b; }
/* 队列面板的说明行（快照过期 / 损坏 / 缺失）用琥珀色提醒。 / The queue panel's note line (stale / corrupt / missing snapshot) warns in amber. */
#queue-note { color: #92400e; }
</style>
</head>
<body>
<h1>sandpipe</h1>
<p>${t("控制进程", "Control process")}</p>
<p class="state" id="controller">…</p>
<p class="lease" id="lease"></p>
<p class="at" id="at"></p>
<p class="lease" id="action-msg"></p>
<h2>${label("用量", "Usage")}</h2>
<table id="usage-table"></table>
<h2>${label("限额", "Limits")}</h2>
<table id="limits-table"></table>
<p><button id="clear-all"></button></p>
<span id="l-online" hidden>${label("在线", "online")}</span>
<span id="l-offline" hidden>${label("离线", "offline")}</span>
<span id="l-otherHost" hidden>${label("在其他机器", "on another machine")}</span>
<h2>${label("队列", "Queue")}</h2>
<p class="lease" id="queue-note" hidden></p>
<table id="queue">
<thead><tr><th>${label("议题号", "Issue")}</th><th>${label("状态", "State")}</th><th>${label("没开工的原因", "Why not started")}</th></tr></thead>
<tbody id="queue-body"></tbody>
</table>
<p class="lease" id="queue-empty" hidden>${label("没有候选议题", "No candidate tickets")}</p>
<h2>${t("运行状态", "Runs")}</h2>
<table id="running">
<thead><tr><th>${label("议题号", "Issue")}</th><th>${label("交付 ID", "Delivery")}</th><th>${label("阶段", "Phase")}</th><th>${label("已用时长", "Elapsed")}</th><th>${label("操作", "Actions")}</th></tr></thead>
<tbody id="running-body"></tbody>
</table>
<p class="lease" id="running-empty" hidden>${label("没有在跑的交付", "No running deliveries")}</p>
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
<h2>${t("待办", "To-dos")}</h2>
<p class="lease" id="todo-meta"></p>
<ul id="todo-list"></ul>
<p class="lease" id="todo-empty" hidden>${label("没有等人处理的事", "Nothing is waiting on you")}</p>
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
// 展开着的门槛日志尾部按议题号记住，SSE 刷新后保持；用无原型对象避免 __proto__ 这类键。 / Gate-log tails stay open by issue across SSE refreshes; a prototype-less object keeps __proto__-like keys out.
var expanded = Object.create(null);
var last = null;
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
function label(id) { return document.getElementById(id).textContent; }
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
function show(snap) {
  var el = document.getElementById("controller");
  el.textContent = LABEL[snap.controller] || snap.controller;
  el.className = "state " + snap.controller;
  var lease = snap.lease;
  document.getElementById("lease").textContent = lease ? "pid " + lease.pid + " @ " + (lease.host || "-") : "";
  document.getElementById("at").textContent = snap.at;
  last = snap;
  renderRunning(snap);
  showTables(snap);
  renderTodo(snap);
  renderQueue(snap);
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
// 清除全部限额的按钮（弹窗确认，#685）：文案也是服务端下发的隐藏 span。 / The clear-all-limits button (with a
// confirm dialog, #685): its copy comes from a server-supplied hidden span too.
document.getElementById("clear-all").textContent = ACT.clearAll;
document.getElementById("clear-all").onclick = function () { action("/api/limits/clear", ACT.confirmClearAll); };
var es = new EventSource("/events");
es.onmessage = function (m) {
  try { show(JSON.parse(m.data)); } catch (e) { /* 坏帧丢掉 / drop a bad frame */ }
};
</script>
</body>
</html>
`;
}
