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
</style>
</head>
<body>
<h1>sandpipe</h1>
<p>${t("控制进程", "Control process")}</p>
<p class="state" id="controller">…</p>
<p class="lease" id="lease"></p>
<p class="at" id="at"></p>
<span id="l-online" hidden>${label("在线", "online")}</span>
<span id="l-offline" hidden>${label("离线", "offline")}</span>
<span id="l-otherHost" hidden>${label("在其他机器", "on another machine")}</span>
<h2>${t("运行状态", "Runs")}</h2>
<table id="running">
<thead><tr><th>${label("票号", "Issue")}</th><th>${label("交付 ID", "Delivery")}</th><th>${label("阶段", "Phase")}</th><th>${label("已用时长", "Elapsed")}</th></tr></thead>
<tbody id="running-body"></tbody>
</table>
<p class="lease" id="running-empty" hidden>${label("没有在跑的交付", "No running deliveries")}</p>
<script>
"use strict";
var LABEL = {
  online: document.getElementById("l-online").textContent,
  offline: document.getElementById("l-offline").textContent,
  otherHost: document.getElementById("l-otherHost").textContent
};
// 展开着的门槛日志尾部按票号记住，SSE 刷新后保持；用无原型对象避免 __proto__ 这类键。 / Gate-log tails stay open by issue across SSE refreshes; a prototype-less object keeps __proto__-like keys out.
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
  td.colSpan = 4;
  var pre = document.createElement("pre");
  pre.id = "tail-" + r.issue;
  pre.textContent = (r.gateTail || []).join("\\n");
  td.appendChild(pre);
  tr.appendChild(td);
  return tr;
}
function runRow(r, snap) {
  var tr = document.createElement("tr");
  var cells = [r.issue, r.delivery, r.phase, elapsed(r.startedAt, snap.at)];
  for (var i = 0; i < cells.length; i++) {
    var td = document.createElement("td");
    td.textContent = cells[i];
    tr.appendChild(td);
  }
  tr.className = "run-row";
  // 点一行展开 / 收起这张票的门槛日志尾部。 / Clicking a row toggles this ticket's gate-log tail.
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
function show(snap) {
  var el = document.getElementById("controller");
  el.textContent = LABEL[snap.controller] || snap.controller;
  el.className = "state " + snap.controller;
  var lease = snap.lease;
  document.getElementById("lease").textContent = lease ? "pid " + lease.pid + " @ " + (lease.host || "-") : "";
  document.getElementById("at").textContent = snap.at;
  last = snap;
  renderRunning(snap);
}
var es = new EventSource("/events");
es.onmessage = function (m) {
  try { show(JSON.parse(m.data)); } catch (e) { /* 坏帧丢掉 / drop a bad frame */ }
};
</script>
</body>
</html>
`;
}
