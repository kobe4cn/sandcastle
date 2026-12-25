// 控制台第二期外壳的样式（docs/design/console.md §2–§4、§6，样板 prototype/console-v2：照版面不照抄代码）：
// 语义色 token 深浅两套——默认跟随 prefers-color-scheme，页面用 <html> 的 data-theme 手动覆盖（auto = 不设
// 属性、light / dark = 设同名属性，所以深色要写两份：手动 dark、媒体查询里的「跟随且没被手动钉成 light」）；
// 系统字体栈；左导航 + 顶部状态条 + 主区的布局；动效只在状态变化上，prefers-reduced-motion 时全部降为瞬时。
// 单独一个模块：page.ts 只管骨架和脚本，样式集中在这里对齐设计规范。组件里不写 hex，只用 token；不引外部
// 字体或 CDN（页面只在本机，ADR 0018）。
// The phase-2 console shell's styles (docs/design/console.md §2–§4 and §6, prototype console-v2: follow the
// layout, not the code): the semantic color tokens in light and dark — following prefers-color-scheme by
// default, overridden on the page by <html>'s data-theme (auto = no attribute, light / dark = the same-named
// attribute, so dark tokens exist twice: the manual one, and the media-query one for "following but not pinned
// to light"); the system font stack; the left-nav + top status strip + main-area layout; animations only on
// state changes, all reduced to instant under prefers-reduced-motion. A separate module so page.ts sticks to
// the skeleton and script while the styles stay aligned with the design spec here. Components never name a hex,
// tokens only; no external fonts or CDNs (the page is local-only, ADR 0018).

/** 控制台页面的完整样式（内联进 <style>）。 / The console page's full stylesheet (inlined into <style>). */
export function consoleStyle(): string {
  return `
/* token：浅色是默认，深色两份内容相同（不用预处理就得写两遍）。深色非文字 token 按 §9 对 --surface / --bg
   ≥ 3:1，分隔线因此比常见深色主题亮一档，是有意的。 / Tokens: light is the default; the two dark blocks are
   identical (written twice for want of preprocessing). Dark non-text tokens meet §9's ≥ 3:1 against
   --surface / --bg, so dividers sit a notch brighter than typical dark themes — intentional. */
:root {
  --bg:#F8FAFC; --surface:#FFFFFF; --surface-2:#F1F5F9; --fg:#0F172A; --muted:#64748B; --border:#E2E8F0; --border-strong:#CBD5E1;
  --action:#DC2626; --warn:#B45309; --running:#2563EB; --ok:#15803D; --idle:#64748B;
  --on-action:#FFFFFF; --focus:#2563EB;
  --chart-1:#2563EB; --chart-2:#0891B2; --chart-3:#7C3AED; --chart-4:#475569; --chart-5:#94A3B8;
  --font:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --mono:ui-monospace,"SF Mono",Menlo,monospace;
  --r:6px;
  color-scheme:light;
}
:root[data-theme="dark"] {
  --bg:#0B1220; --surface:#111A2B; --surface-2:#172235; --fg:#E2E8F0; --muted:#94A3B8; --border:#64748B; --border-strong:#74839C;
  --action:#F87171; --warn:#FBBF24; --running:#60A5FA; --ok:#4ADE80; --idle:#94A3B8;
  --on-action:#0B1220; --focus:#60A5FA;
  --chart-1:#60A5FA; --chart-2:#22D3EE; --chart-3:#A78BFA; --chart-4:#94A3B8; --chart-5:#64748B;
  color-scheme:dark;
}
@media (prefers-color-scheme: dark) {
  /* 跟随系统时的深色：手动钉成 light 的不覆盖。 / Dark while following the system: a manual light pin wins. */
  :root:not([data-theme="light"]) {
    --bg:#0B1220; --surface:#111A2B; --surface-2:#172235; --fg:#E2E8F0; --muted:#94A3B8; --border:#64748B; --border-strong:#74839C;
    --action:#F87171; --warn:#FBBF24; --running:#60A5FA; --ok:#4ADE80; --idle:#94A3B8;
    --on-action:#0B1220; --focus:#60A5FA;
    --chart-1:#60A5FA; --chart-2:#22D3EE; --chart-3:#A78BFA; --chart-4:#94A3B8; --chart-5:#64748B;
    color-scheme:dark;
  }
}
* { box-sizing:border-box; }
/* 脚本用 hidden 属性切换显隐；下面带 display 的类（.grid-2、.banner、#skeleton…）会盖掉 UA 的 [hidden]，
   这里统一压回（作者样式永远赢 UA 样式，不看优先级）。 / The script toggles visibility with the hidden
   attribute; the display-bearing classes below (.grid-2, .banner, #skeleton…) would override the UA's [hidden],
   so push it back uniformly (author styles always beat UA styles, whatever the specificity). */
[hidden] { display:none !important; }
html, body { margin:0; }
/* 字体栈与 tabular-nums 照 §3：数字列、计时右对齐时不抖。 / Font stack and tabular-nums per §3: number columns
   and timers don't wobble when right-aligned. */
body { font:14px/1.5 var(--font); background:var(--bg); color:var(--fg); font-variant-numeric:tabular-nums; }
a { color:var(--running); text-decoration:none; }
a:hover { text-decoration:underline; }
button { font:inherit; color:inherit; cursor:pointer; }
:focus-visible { outline:2px solid var(--focus); outline-offset:2px; }
svg.i { width:16px; height:16px; flex:none; fill:none; stroke:currentColor; stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round; }

/* ---------- 布局：左导航 184px + 顶状态条 44px + 主区 / Layout: 184px left nav + 44px top strip + main ---------- */
.app { display:grid; grid-template-columns:184px 1fr; grid-template-rows:44px 1fr; min-height:100vh; }
.topbar { grid-column:1/-1; display:flex; align-items:center; gap:16px; padding:0 16px; background:var(--surface); border-bottom:1px solid var(--border); position:sticky; top:0; z-index:20; }
.brand { display:flex; align-items:center; gap:8px; font-weight:600; width:152px; }
.brand-mark { width:20px; height:20px; border-radius:5px; background:var(--fg); color:var(--bg); display:grid; place-items:center; font-size:12px; font-weight:700; }
.status-strip { display:flex; align-items:center; gap:4px; flex:1; min-width:0; overflow:hidden; font-size:13px; }
.stat { display:flex; align-items:center; gap:6px; padding:4px 8px; white-space:nowrap; color:var(--muted); }
.stat b { font-weight:600; color:var(--fg); }
.stat + .stat { border-left:1px solid var(--border); }
.top-actions { display:flex; gap:4px; align-items:center; }
.btn-ghost { display:inline-flex; align-items:center; gap:6px; height:28px; padding:0 8px; border:1px solid var(--border-strong); border-radius:var(--r); background:var(--surface); font-size:12px; color:var(--muted); white-space:nowrap; }
.btn-ghost:hover { background:var(--surface-2); color:var(--fg); }

.nav { background:var(--surface); border-right:1px solid var(--border); padding:12px 8px; display:flex; flex-direction:column; gap:2px; }
.nav a { display:flex; align-items:center; gap:8px; padding:6px 8px; border-radius:var(--r); color:var(--muted); font-size:14px; }
.nav a:hover { background:var(--surface-2); color:var(--fg); text-decoration:none; }
.nav a[aria-current="page"] { background:var(--surface-2); color:var(--fg); font-weight:600; box-shadow:inset 2px 0 0 var(--fg); }

main { padding:24px; min-width:0; max-width:1320px; }
h1 { font-size:20px; font-weight:600; margin:0 0 16px; }
h2 { font-size:16px; font-weight:600; margin:0; }

/* ---------- 卡片与两栏 / Cards and the two columns ---------- */
.card { background:var(--surface); border:1px solid var(--border); border-radius:8px; min-width:0; }
.card-head { display:flex; align-items:center; gap:8px; padding:12px 16px; border-bottom:1px solid var(--border); }
.card-body { padding:12px 16px; }
.grid-2 { display:grid; grid-template-columns:minmax(0,3fr) minmax(0,2fr); gap:16px; align-items:start; }
.stack { display:flex; flex-direction:column; gap:16px; }
.card ul { margin:8px 0; padding-left:18px; }
.card p.lease { margin:8px 0 0; }
/* 卡片里一行的空状态统一留白（上 0、左右 16、下 12）：.card p.lease 的优先级更高，外边距仍是 8px 0 0，
   这里只写 padding。 / The uniform padding (top 0, 16 on the sides, 12 below) for the card's one-line empty
   states: .card p.lease outranks it, so the margin stays 8px 0 0 and only the padding is set here. */
.card-empty { padding:0 16px 12px; }
.card-foot { padding:12px 16px 0; }

/* ---------- 表格（§3：行高约 36px、字号 13） / Tables (§3: ~36px rows, 13px type) ---------- */
table { width:100%; border-collapse:collapse; font-size:13px; }
th { text-align:left; font-weight:500; color:var(--muted); font-size:12px; padding:6px 12px; border-bottom:1px solid var(--border); background:var(--surface-2); white-space:nowrap; }
td { padding:6px 12px; border-bottom:1px solid var(--border); vertical-align:top; }
tr:last-child td { border-bottom:0; }
tbody tr.run-row { cursor:pointer; }
tbody tr.run-row:hover td { background:var(--surface-2); }
td pre { background:var(--surface-2); border:1px solid var(--border); border-radius:var(--r); padding:8px; overflow:auto; max-height:16rem; font:12px/1.5 var(--mono); margin:0; white-space:pre-wrap; }
td.expired { color:var(--action); }

/* 主区里的操作按钮（行内取消 / 重试 / 恢复、清除限额）。 / Action buttons in the main area (the inline
   cancel / retry / resume and the limits clear). */
main button { height:26px; padding:0 10px; border-radius:var(--r); border:1px solid var(--border-strong); background:var(--surface); font-size:13px; white-space:nowrap; }
main button:hover { background:var(--surface-2); }

/* ---------- 状态色与提示行 / Status colors and note lines ---------- */
.t-action { color:var(--action); }
.t-warn { color:var(--warn); }
.t-running { color:var(--running); }
.t-ok { color:var(--ok); }
.t-idle { color:var(--idle); }
.lease, .at { color:var(--muted); font-size:13px; }
/* 队列面板的说明行（快照过期 / 损坏 / 缺失）用琥珀提醒。 / The queue panel's note line (a stale / corrupt /
   missing snapshot) warns in amber. */
#queue-note { color:var(--warn); }

/* ---------- 空状态（§6：现状 + 为什么 + 可以做什么，配状态图标） / Empty states (§6: situation + why + what
   to do, with a status icon) ---------- */
.empty { padding:32px 16px; color:var(--muted); display:flex; flex-direction:column; align-items:flex-start; gap:8px; font-size:13px; max-width:640px; }
.empty svg.i { width:28px; height:28px; color:var(--idle); }
.empty b { color:var(--fg); font-size:14px; }
.empty p { margin:0; line-height:1.6; }

/* ---------- 横幅（§6：离线红、数据过期琥珀） / Banners (§6: offline in red, stale data in amber) ---------- */
.banner { display:flex; flex-direction:column; gap:2px; padding:12px 16px; margin:0 0 16px; border:1px solid; border-radius:8px; font-size:13px; }
.banner b { font-size:14px; }
.banner p { margin:0; }
.banner code { font:12px var(--mono); background:var(--surface-2); border:1px solid var(--border); border-radius:4px; padding:1px 6px; }
.banner-offline { color:var(--action); border-color:color-mix(in srgb,var(--action) 40%,transparent); background:color-mix(in srgb,var(--action) 10%,var(--surface)); }
.banner-offline b { color:var(--action); }
.banner-stale { color:var(--warn); border-color:color-mix(in srgb,var(--warn) 40%,transparent); background:color-mix(in srgb,var(--warn) 10%,var(--surface)); }
.banner-stale b { color:var(--warn); }

/* 骨架屏：六条占位行上一道微光扫过（§6 首次加载；reduced-motion 时静止）。 / The skeleton: a shimmer sweeping
   over six placeholder rows (§6's first load; static under reduced-motion). */
#skeleton { display:flex; flex-direction:column; gap:12px; }
.sk-row { position:relative; height:56px; border-radius:8px; background:var(--surface-2); overflow:hidden; }
.sk-row::after { content:""; position:absolute; inset:0; transform:translateX(-100%); background:linear-gradient(90deg, transparent, color-mix(in srgb,var(--fg) 7%,transparent), transparent); animation:sk 1.6s infinite; }
@keyframes sk { to { transform:translateX(100%); } }

/* ---------- 弹窗与命令面板（§8：原生 <dialog> + showModal，Esc 原生关并还焦点） / Dialogs and the palette
   (§8: native <dialog> + showModal; Esc closes natively and returns focus) ---------- */
.dlg { border:1px solid var(--border-strong); border-radius:8px; background:var(--surface); color:var(--fg); padding:12px; width:min(560px, calc(100vw - 32px)); }
.dlg::backdrop { background:rgba(0,0,0,.4); }
.dlg h2 { margin:0 0 8px; }
#cmdk-input { width:100%; height:32px; padding:0 10px; border:1px solid var(--border-strong); border-radius:var(--r); background:var(--surface-2); color:var(--fg); font:inherit; }
#cmdk-list { list-style:none; margin:8px 0 0; padding:0; max-height:320px; overflow:auto; }
#cmdk-list li { padding:6px 10px; border-radius:var(--r); font-size:13px; cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
#cmdk-list li.active { background:var(--surface-2); box-shadow:inset 2px 0 0 var(--focus); }
#cmdk-empty { margin:8px 0 0; }
#help-keys { margin-top:8px; }
#help-keys td { vertical-align:middle; }
kbd { font:12px var(--mono); border:1px solid var(--border-strong); border-bottom-width:2px; border-radius:4px; padding:0 5px; background:var(--surface-2); color:var(--fg); }

/* 可聚焦行（§8：j / k 移动、Enter 执行主动作）：焦点圈用全局 :focus-visible（2px --focus），这里补同 hover
   的行内底色，键盘用户也能看出落在哪一行。 / Focusable rows (§8: j / k move the focus, Enter runs the primary
   action): the focus ring is the global :focus-visible (2px --focus); this adds the same background as hover so
   keyboard users can also see which row they're on. */
tbody tr[tabindex="0"]:focus-visible td, li[tabindex="0"]:focus-visible { background:var(--surface-2); }

/* ---------- 议题时间线（§5：手绘 SVG；颜色只写 token，不写 hex） / Issue timeline (§5: hand-drawn SVG; colors
   are tokens only, never hex) ---------- */
/* viewBox 缩放到容器宽（§8 无横向滚动），文字 12px 与正文小字一致。 / The viewBox scales to the container
   width (§8: no horizontal scroll); text is 12px, matching the body's small text. */
.tl { width:100%; height:auto; display:block; }
.tl text { font-size:12px; }
.tl-lane-name { fill:var(--fg); font-weight:500; }
.tl-tick, .tl-muted, .tl-total { fill:var(--muted); }
.tl-sep { stroke:var(--border); stroke-dasharray:3 3; }
.seg { stroke-width:1; }
/* 段底色：状态色按 16% 冲进 --surface（浅深两套都够看）；描边用纯状态色。 / Segment grounds: the status color
   mixed 16% into --surface (reads on both themes); the stroke uses the pure status color. */
.seg.done { fill:color-mix(in srgb,var(--ok) 16%,var(--surface)); stroke:var(--ok); }
.seg.running { fill:color-mix(in srgb,var(--running) 16%,var(--surface)); stroke:var(--running); }
/* 失败：红斜纹（pattern 在客户端脚本里，底 --surface、纹 --action）。 / Failures: the red hatch (the pattern
   lives in the client script, --surface ground, --action stripes). */
.seg.fail { fill:url(#tl-hatch); stroke:var(--action); }
/* 还没轮到的泳道段：虚线空框（§5）。 / A lane's not-yet segment: a dashed empty box (§5). */
.seg.todo { fill:none; stroke:var(--border); stroke-dasharray:3 3; }
/* 重试叠放里旧的更淡（§5）。 / Older rows in a retry stack are fainter (§5). */
.seg.retry-old { opacity:.75; }
.tl-x { fill:var(--action); font-size:11px; font-weight:600; }
.tl-att-num { fill:var(--fg); font-size:11px; }
.tl-att-old { font-size:10px; }
.tl-live { stroke:var(--running); stroke-dasharray:3 2; stroke-width:1.5; }
#tl-details { margin-top:10px; }
#tl-details summary { cursor:pointer; color:var(--muted); }
#tl-table { margin-top:8px; }

/* ---------- 动效（§6：只在状态变化上；reduced-motion 全部瞬时） / Motion (§6: only on state changes; all
   instant under reduced-motion) ---------- */
.pulse { animation:pulse 2s infinite; }
@keyframes pulse {
  0% { box-shadow:0 0 0 0 color-mix(in srgb,currentColor 50%,transparent); }
  70% { box-shadow:0 0 0 6px transparent; }
  100% { box-shadow:0 0 0 0 transparent; }
}
@media (prefers-reduced-motion: reduce) {
  * { animation:none !important; transition:none !important; }
  /* * 匹配不到伪元素，骨架的微光要单独停（停在 -100% 时扫光在行外，等于静止）。 / * never matches pseudo
     elements, so the skeleton's shimmer stops separately (at -100% the sweep sits outside the row — visually
     static). */
  .sk-row::after { animation:none; }
}

/* ---------- 窄屏（§6：≤900px 退化为单列，导航变顶部横向滚动） / Narrow screens (§6: single column at ≤900px,
   the nav becomes a horizontal scroller) ---------- */
@media (max-width: 900px) {
  .app { grid-template-columns:1fr; grid-template-rows:auto auto 1fr; }
  .topbar { flex-wrap:wrap; height:auto; padding:8px 12px; gap:8px; }
  .status-strip { order:3; flex-basis:100%; flex-wrap:wrap; overflow:visible; }
  .brand { width:auto; }
  .nav { flex-direction:row; overflow-x:auto; padding:6px 8px; border-right:0; border-bottom:1px solid var(--border); }
  .nav a { white-space:nowrap; }
  .nav a[aria-current="page"] { box-shadow:inset 0 -2px 0 var(--fg); }
  main { padding:12px; }
  .grid-2 { grid-template-columns:1fr; }
}
`;
}
