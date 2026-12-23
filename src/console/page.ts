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
.state { font-size: 1.5rem; font-weight: 600; }
.state.online { color: #166534; }
.state.offline { color: #991b1b; }
.state.otherHost { color: #92400e; }
.lease, .at { color: #555; }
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
<script>
"use strict";
var LABEL = {
  online: document.getElementById("l-online").textContent,
  offline: document.getElementById("l-offline").textContent,
  otherHost: document.getElementById("l-otherHost").textContent
};
function show(snap) {
  var el = document.getElementById("controller");
  el.textContent = LABEL[snap.controller] || snap.controller;
  el.className = "state " + snap.controller;
  var lease = snap.lease;
  document.getElementById("lease").textContent = lease ? "pid " + lease.pid + " @ " + (lease.host || "-") : "";
  document.getElementById("at").textContent = snap.at;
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
