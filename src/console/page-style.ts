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
   ≥ 3:1，分隔线因此比常见深色主题亮一档，是有意的；浅色文字 token 按 §8/§9 对五种底（--surface / --bg /
   --surface-2 / 两种混色底）都 ≥ 4.5:1（#1077 把 --muted 从 #64748B 调到 #586579，表头对 --surface-2 从
   4.34 提到 5.40），--border 属纯装饰分隔线、不按非文字 3:1 要求。琥珀横幅的正文另有一个派生 token
   --warn-text（#1423）：它画在 --warn 10% 混 --surface 的淡琥珀底上，浅色 --warn 直接当文字只有 4.39:1，所以
   往 --fg 调深（85% --warn）；收件箱「提醒」徽章和写操作确认弹窗的后果说明（#1428）是同一种淡琥珀底、同样
   不到 4.5:1，文字也用它，底和描边照旧混 --warn；深色 --warn 对这块底本来就有 8.6:1，两份深色块把它原样指回
   --warn——不写会继承浅色那行的混色值。#1431 把同病的红、绿一次清掉：--action-text（「需要动作」徽章、离线横幅、
   新事项行里的「已超时」）和 --ok-text（派活结果行）照同样的做法派生，底和描边照旧混状态色；
   test/console-contrast.test.ts 的扫描把「状态色文字 + 同色淡底」的规则全锁在 4.5:1。 / Tokens: light is the default; the
   two dark blocks are identical (written twice for want of preprocessing). Dark non-text tokens meet §9's ≥ 3:1
   against --surface / --bg, so dividers sit a notch brighter than typical dark themes — intentional; light
   text tokens meet §8/§9's ≥ 4.5:1 against all five backgrounds (--surface / --bg / --surface-2 / the two
   color-mixed ones — #1077 moves --muted from #64748B to #586579, lifting the table header against
   --surface-2 from 4.34 to 5.40), while --border is a purely decorative separator outside the non-text 3:1
   requirement. --warn-text is a derived token for the amber banners' text (#1423): it sits on a pale amber
   background (--warn mixed 10% into --surface) where light --warn as text is only 4.39:1, so light darkens it
   toward --fg (85% --warn); the inbox "reminder" badge and the write dialogs' consequence note (#1428) sit on
   the same pale amber ground, fall short of 4.5:1 the same way and take --warn-text for their text too, their
   ground and border still mixing --warn; dark --warn already clears 8.6:1 there, and both dark blocks point it
   straight back at --warn — left out, they would inherit the light block's mixed value. #1431 sweeps the red and
   green cases the same way: --action-text (the "action" badge, the offline banner, the overdue mark on a new
   inbox row) and --ok-text (the dispatch result line) are derived alike, their grounds and borders still mixing
   the status color; the scan in test/console-contrast.test.ts locks every "status-color text on a pale ground of
   the same color" rule at 4.5:1. */
:root {
  --bg:#F8FAFC; --surface:#FFFFFF; --surface-2:#F1F5F9; --fg:#0F172A; --muted:#586579; --border:#E2E8F0; --border-strong:#CBD5E1;
  --action:#DC2626; --warn:#B45309; --running:#2563EB; --ok:#15803D; --idle:#64748B;
  --warn-text:color-mix(in srgb,var(--warn) 85%,var(--fg));
  --action-text:color-mix(in srgb,var(--action) 85%,var(--fg)); --ok-text:color-mix(in srgb,var(--ok) 85%,var(--fg));
  --on-action:#FFFFFF; --focus:#2563EB;
  --chart-1:#2563EB; --chart-2:#0891B2; --chart-3:#7C3AED; --chart-4:#475569; --chart-5:#94A3B8;
  --type-bug:#DC2626; --type-feature:#2563EB; --type-design:#DB2777; --type-perf:#D97706; --type-other:#64748B;
  --font:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --mono:ui-monospace,"SF Mono",Menlo,monospace;
  --r:6px;
  color-scheme:light;
}
:root[data-theme="dark"] {
  --bg:#0B1220; --surface:#111A2B; --surface-2:#172235; --fg:#E2E8F0; --muted:#94A3B8; --border:#64748B; --border-strong:#74839C;
  --action:#F87171; --warn:#FBBF24; --running:#60A5FA; --ok:#4ADE80; --idle:#94A3B8;
  --warn-text:var(--warn);
  --action-text:var(--action); --ok-text:var(--ok);
  --on-action:#0B1220; --focus:#60A5FA;
  --chart-1:#60A5FA; --chart-2:#22D3EE; --chart-3:#A78BFA; --chart-4:#94A3B8; --chart-5:#64748B;
  --type-bug:#F87171; --type-feature:#60A5FA; --type-design:#F472B6; --type-perf:#FBBF24; --type-other:#94A3B8;
  color-scheme:dark;
}
@media (prefers-color-scheme: dark) {
  /* 跟随系统时的深色：手动钉成 light 的不覆盖。 / Dark while following the system: a manual light pin wins. */
  :root:not([data-theme="light"]) {
    --bg:#0B1220; --surface:#111A2B; --surface-2:#172235; --fg:#E2E8F0; --muted:#94A3B8; --border:#64748B; --border-strong:#74839C;
    --action:#F87171; --warn:#FBBF24; --running:#60A5FA; --ok:#4ADE80; --idle:#94A3B8;
    --warn-text:var(--warn);
    --action-text:var(--action); --ok-text:var(--ok);
    --on-action:#0B1220; --focus:#60A5FA;
    --chart-1:#60A5FA; --chart-2:#22D3EE; --chart-3:#A78BFA; --chart-4:#94A3B8; --chart-5:#64748B;
    --type-bug:#F87171; --type-feature:#60A5FA; --type-design:#F472B6; --type-perf:#FBBF24; --type-other:#94A3B8;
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

/* ---------- 布局：左导航 184px + 顶状态条 44px（≤1100px 顶栏换行、行高放开）+ 主区 / Layout: 184px left nav +
   44px top strip (the top bar wraps and its height is freed at ≤1100px) + main ---------- */
.app { display:grid; grid-template-columns:184px 1fr; grid-template-rows:44px 1fr; min-height:100vh; }
.topbar { grid-column:1/-1; display:flex; align-items:center; gap:16px; padding:0 16px; background:var(--surface); border-bottom:1px solid var(--border); position:sticky; top:0; z-index:20; }
.brand { display:flex; align-items:center; gap:8px; font-weight:600; width:152px; }
.brand-mark { width:20px; height:20px; border-radius:5px; background:var(--fg); color:var(--bg); display:grid; place-items:center; font-size:12px; font-weight:700; }
/* 状态条不收缩（#1298）：被拒的长提示改在 .top-actions 里省略号截断，这排徽章不再让位被裁（旧写法
   flex:1 + min-width:0 + overflow:hidden 会把 Live 和限额徽章整块裁掉）。
   The status strip stops shrinking (#1298): the long denied note now truncates with an ellipsis inside
   .top-actions, so this row of badges no longer gives way and gets clipped (the old flex:1 + min-width:0 +
   overflow:hidden clipped the Live and limits badges outright). */
.status-strip { display:flex; align-items:center; gap:4px; flex:1 0 auto; font-size:13px; }
.stat { display:flex; align-items:center; gap:6px; padding:4px 8px; white-space:nowrap; color:var(--muted); }
.stat b { font-weight:600; color:var(--fg); }
.stat + .stat { border-left:1px solid var(--border); }
.top-actions { display:flex; gap:4px; align-items:center; min-width:0; }
/* 通知拒绝说明（#1049）：颜色和字号来自 .lease 的 --muted。宽屏单行放不下整段提示（#1298）：说明是
   .top-actions 的 flex 子项，min-width:0 才收缩得动，nowrap + overflow:hidden + ellipsis 把它截成一行省略号，
   全文进 renderNotify 写的 title；单行只属于 >1100px 的宽屏，≤1100px（#1284 窄屏，#1298 评审打回把中间宽度
   901～1100 一并纳入）在下面的中间宽度媒体查询里放开换行、抵消截断，不再把顶栏和整页撑宽。
   The notification-denied note (#1049): color and size come from .lease's --muted. On wide screens the single
   line can't hold the whole note (#1298): the note is a flex item of .top-actions, min-width:0 is what lets it
   shrink, and nowrap + overflow:hidden + ellipsis cut it to one line with an ellipsis while the full text goes
   into the title renderNotify writes; the single line is for screens wider than 1100px only — screens at
   ≤1100px (#1284's narrow range, with mid widths 901–1100 folded in by #1298's review rejection) get wrapping
   back and the truncation undone in the mid-width media query below instead of stretching the top bar and the
   page. */
#notify-denied { white-space:nowrap; min-width:0; overflow:hidden; text-overflow:ellipsis; }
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
/* 状态格不折行（#1216）：议题列表的列窄，「待分诊」「等审 PR」折成两行把行撑高；nowrap 让状态标签
   保持一行，挤了也不折（列宽由自动布局让出）。 / The state cell doesn't wrap (#1216): the issues list's
   narrow column folded 待分诊 / 等审 PR onto two lines and grew the rows; nowrap keeps the state label on
   one line even when tight (auto layout gives the column its width). */
td.st { white-space:nowrap; }
tr:last-child td { border-bottom:0; }
/* 右栏窄卡片（用量 / 限额）的表格包一层横向滚动容器：表头 nowrap，五列放不进 2fr 的右栏时在容器里滚动，
   不让表头底色条撑出卡片右边框（#1077 验收发现）。 / The narrow right-column cards' tables (usage / limits) sit
   in a horizontal scroll wrapper: with nowrap headers, columns that don't fit the 2fr column scroll inside it
   instead of pushing the header band past the card's right border (found in #1077's check). */
.table-scroll { overflow-x:auto; }
tbody tr.run-row { cursor:pointer; }
tbody tr.run-row:hover td { background:var(--surface-2); }
/* 运行卡片的门槛日志尾部：单行最长 2000 字，无空格长串按字符折行（overflow-wrap:anywhere 算进最小内容宽），
   不把自动布局的表格撑出卡片（#1087 验收发现）。 / The run card's gate-log tail: lines run up to 2000 chars, and
   unbroken runs break per character (overflow-wrap:anywhere counts toward min-content), so the auto-layout table
   doesn't spill past the card (found in #1087's check). */
td pre { background:var(--surface-2); border:1px solid var(--border); border-radius:var(--r); padding:8px; overflow:auto; max-height:16rem; font:12px/1.5 var(--mono); margin:0; white-space:pre-wrap; overflow-wrap:anywhere; }
/* 展开行没有日志尾巴时的占位文案（#1285）：同一个 pre 用灰字，看着是提示不是空框。 / Placeholder copy for an
   expanded row without a log tail (#1285): the same pre in muted gray, reading as a note rather than an empty box. */
td pre.tail-nolog { color:var(--muted); }
td.expired { color:var(--action); }
/* 用量表的数字列（#1116）：表头与单元格右对齐；等宽数字不用另设，body 已全局 tabular-nums。 / The usage
   table's numeric columns (#1116): header and cells align right; no extra tabular-nums rule needed, body has it
   globally. */
th.num, td.num { text-align:right; }

/* 主区里的操作按钮（行内取消 / 重试 / 恢复、清除限额）。 / Action buttons in the main area (the inline
   cancel / retry / resume and the limits clear). */
main button { height:26px; padding:0 10px; border-radius:var(--r); border:1px solid var(--border-strong); background:var(--surface); font-size:13px; white-space:nowrap; }
main button:hover { background:var(--surface-2); }

/* ---------- 状态色与提示行 / Status colors and note lines ---------- */
/* 写操作的就近结果（#1241）：一条 p.act-note 写在被点按钮所在卡片里（表格之外），成功 / 失败分色复用
   t-ok / t-action；opacity 过渡淡出照 toast（reduced-motion 时全局禁过渡、落为瞬切），淡出完成后由页面脚本
   整行藏起（hidden），不留空占位。 / A write's card-local result (#1241): a p.act-note inside the clicked
   button's card (outside the table), success / failure colors reusing t-ok / t-action; the opacity fade rides
   toast's transition (reduced-motion kills transitions globally — a snap), and the page script hides the line
   (hidden) once the fade is done so no placeholder space stays behind. */
.act-note { margin:8px 16px 0; font-size:13px; opacity:0; transition:opacity 200ms ease-out; }
.act-note.act-show { opacity:1; }
.t-action { color:var(--action); }
.t-warn { color:var(--warn); }
.t-running { color:var(--running); }
.t-ok { color:var(--ok); }
.t-idle { color:var(--idle); }
.lease, .at { color:var(--muted); font-size:13px; }
/* 队列面板的说明行（快照过期 / 损坏 / 缺失）用琥珀提醒。 / The queue panel's note line (a stale / corrupt /
   missing snapshot) warns in amber. */
#queue-note { color:var(--warn); }
/* 队列快照过期时整块降灰（#1182）：总览队列表与行容器、议题页队列卡加 q-dim，文字退到 --muted——这份
   快照已不可信，读之前先看出它旧了；说明行的琥珀警告不降，提醒还得在。只用现有 token，对比度照 §9 过。
   The queue block dims wholesale while the snapshot is stale (#1182): the overview queue table and its row
   container, and the issue page's queue card, take q-dim and drop their text to --muted — that snapshot is no
   longer trustworthy, and the reader sees it's old before reading; the note line's amber warning stays undimmed.
   Existing tokens only, so the §9 contrast still passes. */
.q-dim { color:var(--muted); }
/* 议题页队列卡本来就是 .lease（--muted），只改文字色看不出降灰（#1182 浏览器验收）：stale 时整张卡换 --surface-2
   底（--muted 对它照 §9 ≥ 4.5:1），链接也退到 --muted、加下划线仍认得出是链接；不用 opacity，那会把对比度压到
   4.5:1 以下。总览表里的链接同样退色。 / The issue page's queue card is already .lease (--muted), so recoloring
   the text alone shows no dimming (#1182 browser check): while stale the card takes a --surface-2 background
   (--muted against it meets §9's ≥ 4.5:1), and links drop to --muted, underlined so they still read as links; no
   opacity, which would push contrast below 4.5:1. Links in the overview table fade the same way. */
#issue-queue.q-dim { background:var(--surface-2); padding:4px 8px; border-radius:var(--r); }
.q-dim a { color:var(--muted); text-decoration:underline; }
/* 执行槽位的超额提示（#1155）：同样琥珀提醒；.lease 排在 .t-warn 之后、同优先级会把它压回 --muted，用 id 选择器盖过。
   The execution slots' over-limit note (#1155) warns in amber too; .lease follows .t-warn at equal specificity and
   would pull it back to --muted, so the id selector out-ranks it. */
#infra-over { color:var(--warn); }

/* ---------- 空状态（§6：现状 + 为什么 + 可以做什么，配状态图标） / Empty states (§6: situation + why + what
   to do, with a status icon) ---------- */
.empty { padding:32px 16px; color:var(--muted); display:flex; flex-direction:column; align-items:flex-start; gap:8px; font-size:13px; max-width:640px; }
.empty svg.i { width:28px; height:28px; color:var(--idle); }
.empty b { color:var(--fg); font-size:14px; }
.empty p { margin:0; line-height:1.6; }

/* ---------- 收件箱（#1007，§1：总览首屏「需要你处理」卡片） / The inbox (#1007, §1: the overview's
   first-screen "needs your attention" card) ---------- */
/* 卡片与下面的两栏网格之间留出和其他卡片一样的间距：16px 对齐 .grid-2 / .stack 的 gap、横幅的下外边距，
   项目没有间距变量。 / The card keeps the same gap to the two-column grid below as any other card: 16px
   matches .grid-2 / .stack's gap and the banner's bottom margin (the project has no spacing variable). */
#inbox { margin:0 0 16px; }
/* 议题页暂停 / 恢复按钮（#1057）与下面的卡片之间同样留 16px。 / The issue page's pause / resume button (#1057)
   keeps the same 16px gap to the card below. */
#issue-pause { margin:0 0 16px; }
#inbox-list { margin:0; padding:0; list-style:none; }
/* 行（§3 约 60px）：未读点、徽章、一句话、等待、主按钮、⋯ 六列网格，一句话一列撑满、超长省略；新事项的
   红淡底要盖过 hover，所以 ib-new 写在 hover 规则之后。 / Rows (§3, ~60px): the unread dot, badge, sentence,
   wait, primary button and ⋯ as a six-column grid, the sentence stretching and ellipsizing when long; the new
   item's faint red ground must win over hover, so ib-new sits after the hover rule. */
.inbox-row { position:relative; display:grid; grid-template-columns:8px auto minmax(0,1fr) auto auto auto; align-items:center; gap:12px; padding:10px 16px; border-bottom:1px solid var(--border); transition:background 200ms ease-out; }
.inbox-row:last-child { border-bottom:0; }
.inbox-row:hover { background:var(--surface-2); }
.inbox-row.ib-new { background:color-mix(in srgb,var(--action) 14%,var(--surface)); }
.inbox-row.unread .ib-main { font-weight:600; }
/* 未读点（§1）：已读就藏掉；「已读 / 未读」的文字还由菜单项承担（§8 不只靠颜色）。 / The unread dot (§1):
   hidden once read; the menu item's "mark read / unread" wording carries the state in text too (§8: never color
   alone). */
.ib-dot { width:8px; height:8px; border-radius:50%; background:var(--running); }
.inbox-row:not(.unread) .ib-dot { visibility:hidden; }
.ib-main { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.ib-wait { display:flex; align-items:center; gap:8px; color:var(--muted); font-size:13px; white-space:nowrap; }
/* 超时（§1）：红字加时钟图标。新事项行的底是 --action 14% 混 --surface（上面的 .ib-new），红字直接画上去浅色只有
   3.89:1，所以在这块淡底上换成调深的 --action-text（#1431）；不在新事项行里的照旧用 --action。 / Overdue (§1): red
   text with the clock icon. A new item's row carries a --action 14% mix into --surface (the .ib-new rule above),
   where the red text as-is is only 3.89:1 in light, so on that pale ground it takes the darkened --action-text
   (#1431); anywhere outside a new row it stays --action. */
.ib-overdue { display:inline-flex; align-items:center; gap:4px; color:var(--action); font-weight:600; }
.inbox-row.ib-new .ib-overdue { color:var(--action-text); }
/* 级别徽章（§2：底 10%、描边 30%）：文字都用往 --fg 调深的派生 token——需要动作红用 --action-text（浅色 --action 对这块
   淡红底只有 4.13:1），提醒琥珀用 --warn-text（浅色 --warn 只有 4.39:1，#1428）；图标走 currentColor、跟着文字一起变，
   底和描边照旧混各自的状态色。 / Level badges (§2: a 10% ground, a 30% border): the text takes the token darkened
   toward --fg in both colors — action red in --action-text (light --action is only 4.13:1 on this pale red ground),
   reminders amber in --warn-text (light --warn is only 4.39:1, #1428); the icon follows the text through
   currentColor, and the ground and border still mix their own status color. */
.ib-badge { display:inline-flex; align-items:center; gap:4px; height:22px; padding:0 10px; border-radius:999px; border:1px solid; font-size:12px; white-space:nowrap; justify-self:start; }
.ib-badge-act { color:var(--action-text); border-color:color-mix(in srgb,var(--action) 30%,transparent); background:color-mix(in srgb,var(--action) 10%,var(--surface)); }
.ib-badge-rem { color:var(--warn-text); border-color:color-mix(in srgb,var(--warn) 30%,transparent); background:color-mix(in srgb,var(--warn) 10%,var(--surface)); }
/* 主按钮（§1：需要动作实心——底 --fg、字 --bg；提醒描边沿用 main button 的外观）。 / The primary button (§1:
   solid at the action level — a --fg ground with --bg text; reminders keep the main button's outlined look). */
.ib-primary-act { background:var(--fg); color:var(--bg); border-color:var(--fg); }
.ib-primary-act:hover { background:var(--fg); color:var(--bg); }
main button:disabled { opacity:.5; cursor:not-allowed; }
/* ⋯ 按钮与菜单（§8：role="menu"，行内右上弹出；阴影用 token 冲透明，不写 rgba）。 / The ⋯ button and its
   menu (§8: role="menu", popping up inside the row's top right; the shadow mixes a token toward transparency
   instead of naming an rgba). */
.ib-more { display:inline-flex; align-items:center; justify-content:center; width:28px; padding:0; }
.ib-menu { position:absolute; right:12px; top:40px; z-index:10; min-width:180px; padding:4px; background:var(--surface); border:1px solid var(--border-strong); border-radius:8px; box-shadow:0 8px 24px color-mix(in srgb,var(--fg) 18%,transparent); display:flex; flex-direction:column; gap:2px; }
.ib-menu button { height:30px; padding:0 10px; border:0; border-radius:var(--r); background:transparent; text-align:left; font-size:13px; white-space:nowrap; }
.ib-menu button:hover { background:var(--surface-2); }
.ib-menu button:disabled { color:var(--muted); cursor:not-allowed; background:transparent; opacity:.5; }
/* aria-live 播报区视觉上藏掉但保留给读屏（display:none 会让部分读屏不播）。 / The aria-live region stays
   invisible to the eye but present for screen readers (display:none keeps some of them from announcing). */
.sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }

/* ---------- 横幅（§6：离线红、数据过期与项目警告琥珀） / Banners (§6: offline in red, stale data and project warnings in amber) ---------- */
.banner { display:flex; flex-direction:column; gap:2px; padding:12px 16px; margin:0 0 16px; border:1px solid; border-radius:8px; font-size:13px; }
.banner b { font-size:14px; }
.banner p { margin:0; }
.banner code { font:12px var(--mono); background:var(--surface-2); border:1px solid var(--border); border-radius:4px; padding:1px 6px; }
/* 离线横幅（#1431）：正文和加粗标题用调深的 --action-text——浅色 --action 直接画在这块淡红底上只有 4.13:1，里面的 code
   继承文字色、画在 --surface-2 上只有 4.41:1；底和描边照旧混 --action。 / The offline banner (#1431): the text and
   the bold title take the darkened --action-text — light --action painted straight on this pale red ground is only
   4.13:1, and the code inside, inheriting it over --surface-2, is only 4.41:1; the ground and border still mix
   --action. */
.banner-offline { color:var(--action-text); border-color:color-mix(in srgb,var(--action) 40%,transparent); background:color-mix(in srgb,var(--action) 10%,var(--surface)); }
.banner-offline b { color:var(--action-text); }
.banner-stale, .banner-warn { color:var(--warn-text); border-color:color-mix(in srgb,var(--warn) 40%,transparent); background:color-mix(in srgb,var(--warn) 10%,var(--surface)); }
.banner-stale b { color:var(--warn-text); }
/* 项目警告横幅（#1419）横排：图标在左、和首行文字上对齐（13px 正文的行高是 19.5px，16px 的图标下移 2px），文字区占满剩余宽度、
   放不下的长词就地折行，多条警告每条一段。只给这一条改：.banner、离线与数据过期横幅照旧纵排（图标单独一行）。 / The
   project warning banner (#1419) lays out as a row: the icon sits left, top-aligned with the first line (the 13px
   text's line box is 19.5px, so the 16px icon drops 2px), the text box fills the rest and long words break in place,
   and each warning is its own paragraph. Only this banner changes: .banner, the offline and the stale banners keep
   stacking (the icon on its own line). */
.banner-warn { flex-direction:row; align-items:flex-start; gap:8px; }
.banner-warn > svg { margin-top:2px; color:var(--warn); }
.banner-warn > div { flex:1; min-width:0; overflow-wrap:anywhere; }
#banner-warnings-body p + p { margin-top:4px; }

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

/* ---------- 人工决定弹窗（#1008）：卡片式 radio 选项、后果预览、轻提示 / The decide dialog (#1008): card-style
   radio options, the consequence preview, the toast ---------- */
/* 原因块（agent 评论原样展示）：等宽、pre-wrap、超高滚动；长串按字符断行。 / The reason block (the agent's
   comment verbatim): monospace, pre-wrap, scrolls past a cap; long unbroken runs break per character. */
.dc-reason { margin:0 0 12px; padding:8px 10px; background:var(--surface-2); border:1px solid var(--border); border-radius:var(--r); font:12px/1.5 var(--mono); white-space:pre-wrap; overflow-wrap:anywhere; max-height:12rem; overflow:auto; }
/* 卡在行（#1220：卡在：<阶段>，已等 <时长>）与原因下的 GitHub 链接（只摘录档才亮）。 / The stuck-at line
   (#1220: stuck at <stage>, waited <duration>) and the GitHub link under the reason (shown on the excerpt tier
   only). */
.dc-stage { margin:0 0 12px; color:var(--muted); font-size:13px; overflow-wrap:anywhere; }
.dc-stage + .dc-reason { margin-top:0; }
#dc-reason-link-wrap { margin:-4px 0 12px; }
#dc-reason-link-wrap a { color:var(--running); text-decoration:underline; overflow-wrap:anywhere; }
/* radio 卡竖排（弹窗在 main 外，main button 的样式够不着，这里显式写全）；选中态 --focus 描边加 16% 底再
   铺一个 ✓ 徽（打回意见 5：深色主题里 6% 底加描边几乎看不出选中，勾选标记 + 更厚的淡底才一眼可辨；token
   只用已有的 --focus，不加新 token）。键盘焦点圈另有全局 :focus-visible。 / Radio cards stack vertically (the
   dialog sits outside main, so main button's styles never reach — everything is written out here); selected
   gets a --focus border over a 16% ground plus a ✓ badge (review note 5: in the dark theme a 6% ground and a
   border barely read as selected — the check mark over a thicker tint is unmistakable; only the existing
   --focus token serves, no new token). The keyboard focus ring stays the global :focus-visible. */
#dc-options { display:flex; flex-direction:column; gap:8px; margin:0 0 12px; }
.dc-opt { display:flex; align-items:baseline; gap:8px; width:100%; text-align:left; height:auto; min-height:34px; padding:7px 10px; border-radius:var(--r); border:1px solid var(--border-strong); background:var(--surface); font-size:13px; }
.dc-opt:hover { background:var(--surface-2); }
.dc-opt[aria-checked="true"] { border-color:var(--focus); background:color-mix(in srgb,var(--focus) 16%,var(--surface)); }
.dc-opt[aria-checked="true"]::before { content:"✓"; flex:none; font:700 13px/1 var(--mono); color:var(--focus); }
.dc-opt-key { flex:none; font:12px/1.5 var(--mono); font-weight:700; color:var(--fg); }
.dc-opt-title { color:var(--fg); font-weight:600; overflow-wrap:anywhere; }
.dc-opt-note { flex:1; min-width:0; color:var(--muted); overflow-wrap:anywhere; }
/* 自己写文本框（2000 字上限与 decide 路由的 TEXT_MAX 一致）。 / The write-my-own textbox (the 2000-char cap
   matches the decide route's TEXT_MAX). */
#dc-text { width:100%; margin:0 0 12px; padding:8px 10px; border:1px solid var(--border-strong); border-radius:var(--r); background:var(--surface-2); color:var(--fg); font:inherit; resize:vertical; }
/* 放行弹窗的 PR 号输入框（#1059）：照 #dc-text 的底、边框与字号。 / The allow dialog's PR number input (#1059):
   #dc-text's surface, border and type. */
#ap-pr { width:100%; box-sizing:border-box; margin:0 0 12px; padding:8px 10px; border:1px solid var(--border-strong); border-radius:var(--r); background:var(--surface-2); color:var(--fg); font:inherit; }
#ap-pr-wrap { display:block; font-size:13px; color:var(--muted); }
/* 放行弹窗的 Protected 路径列表（#1059 评审意见 2）：收紧默认外边距、每行 can break，条目照列表缩进。
   / The allow dialog's Protected path list (#1059 review note 2): the default margins pulled in, rows can
   break, entries indented as a list. */
.ap-paths { margin:0 0 12px; padding-left:20px; font-size:13px; overflow-wrap:anywhere; }
/* 后果预览：琥珀提醒（将要发生的写操作）；错误行红、已决定提示灰。文字用 --warn-text 而不是 --warn：浅色 --warn 对
   这块淡琥珀底不到 4.5:1（#1428），边框和底照旧混 --warn。 / The consequence preview: an amber note (the write
   about to happen); the error line red, the already-decided note muted. The text is --warn-text, not --warn: light
   --warn falls short of 4.5:1 on this pale amber ground (#1428); the border and ground still mix --warn. */
.dc-cons { margin:0 0 12px; padding:8px 10px; border:1px solid color-mix(in srgb,var(--warn) 40%,transparent); border-radius:var(--r); background:color-mix(in srgb,var(--warn) 10%,var(--surface)); color:var(--warn-text); font-size:13px; overflow-wrap:anywhere; }
.dc-error { margin:0 0 12px; color:var(--action); font-size:13px; overflow-wrap:anywhere; }
.dc-decided { margin:0 0 12px; color:var(--muted); font-size:13px; }
.dc-btns { display:flex; justify-content:flex-end; gap:8px; }
.dc-btns button { height:30px; padding:0 12px; border-radius:var(--r); border:1px solid var(--border-strong); background:var(--surface); font-size:13px; }
.dc-btns button:hover { background:var(--surface-2); }
/* 弹窗不在 main 里，吃不到 main button:disabled：弹窗按钮的禁用态（放行弹窗号码没输对、提交中）自己淡化、
   禁止光标、悬停不变底（#1059）。 / Dialogs sit outside main, so main button:disabled never reaches them: a
   disabled dialog button (the allow dialog's number not matching yet, a submit in flight) fades itself, shows
   not-allowed and keeps its ground on hover (#1059). */
.dc-btns button:disabled { opacity:.5; cursor:not-allowed; }
.dc-btns button:disabled:hover { background:var(--surface); }
/* 提交是实心主动作（与收件箱需要动作的主按钮同一套：底 --fg、字 --bg）。 / Submit is the solid primary (the
   same set as the inbox's action-level primary: a --fg ground with --bg text). */
#dc-submit { background:var(--fg); color:var(--bg); border-color:var(--fg); }
#dc-submit:hover { background:var(--fg); color:var(--bg); }
#dc-submit:disabled { opacity:.5; cursor:not-allowed; }

/* ---------- 一句话派活（#1310）：总览输入卡与预览弹窗 / One-line dispatch (#1310): the overview input card and
   the preview dialog ---------- */
/* 输入卡：文本框满宽不溢出（box-sizing 抵掉内边距）、错误行红、按钮靠右。 / The input card: a full-width
   textarea that never overflows (box-sizing cancels the padding), a red error line, buttons right-aligned. */
/* 表单照 .card-body 的 12px 16px 内边距，输入框、错误行与按钮不贴卡片边框（#1327 浏览器验收）。 / The form
   takes .card-body's 12px 16px padding so the textarea, error line and button never touch the card border
   (#1327 browser check). */
#dispatch-form { padding:12px 16px; }
/* 卡底照 #inbox 留 16px，和下方收件箱卡不贴成双线边框（#1327 浏览器验收）。 / The card keeps #inbox's 16px
   bottom gap so it never fuses with the inbox card below into a double border (#1327 browser check). */
#dispatch-card { margin:0 0 16px; }
#dispatch-text { width:100%; box-sizing:border-box; padding:8px 10px; border:1px solid var(--border-strong); border-radius:var(--r); background:var(--surface-2); color:var(--fg); font:inherit; resize:vertical; }
.dispatch-btns { display:flex; justify-content:flex-end; gap:8px; margin-top:8px; }
.dispatch-btns button { height:30px; padding:0 12px; border-radius:var(--r); border:1px solid var(--border-strong); background:var(--surface); font-size:13px; }
.dispatch-btns button:hover { background:var(--surface-2); }
/* 预览弹窗：标题加粗、正文照 .dc-reason 的等宽 pre-wrap 逐字符断行、标签一枚一枚可换行（inline-block 自然
   折行）、提交中提示与不限范围附注灰字。 / The preview dialog: a bold title, the body on .dc-reason's mono
   pre-wrap breaking per character, labels as chips wrapping naturally (inline-block), the in-flight hint and
   the unrestricted note in muted gray. */
.dispatch-title { margin:0 0 12px; font-size:14px; font-weight:600; overflow-wrap:anywhere; }
.dispatch-body { margin:0 0 12px; padding:8px 10px; background:var(--surface-2); border:1px solid var(--border); border-radius:var(--r); font:12px/1.5 var(--mono); white-space:pre-wrap; overflow-wrap:anywhere; max-height:12rem; overflow:auto; }
.dispatch-labels { margin:0 0 12px; font-size:13px; color:var(--muted); }
.dispatch-label { display:inline-block; margin:0 6px 4px 0; padding:1px 8px; border:1px solid var(--border-strong); border-radius:10px; font-size:12px; color:var(--fg); overflow-wrap:anywhere; }
/* 成功结果行用绿色，不借琥珀色 .dc-cons——那是警告的颜色（#1327 浏览器验收）。文字是调深的 --ok-text：它画在 --ok
   10% 混 --surface 的淡绿底上，浅色 --ok 直接当文字只有 4.38:1（#1431）；底和描边照旧混 --ok。 / The success line
   is green rather than borrowing the amber .dc-cons, which is the warning colour (#1327 browser check). Its text is
   the darkened --ok-text: it sits on a --ok 10% mix into --surface where light --ok as text is only 4.38:1 (#1431);
   the ground and border still mix --ok. */
.dispatch-result { margin:0 0 12px; padding:8px 10px; border:1px solid color-mix(in srgb,var(--ok) 40%,transparent); border-radius:var(--r); background:color-mix(in srgb,var(--ok) 10%,var(--surface)); color:var(--ok-text); font-size:13px; overflow-wrap:anywhere; }
.dispatch-note { margin:0 0 12px; color:var(--muted); font-size:13px; overflow-wrap:anywhere; }
/* 窄屏：按钮换行不挤压（确认派活 / 取消两颗并列放不下时各占一行）。 / Narrow screens: the buttons wrap
   instead of squeezing (when "confirm" and "cancel" no longer fit side by side, each takes its own row). */
@media (max-width: 600px) { .dispatch-btns { flex-wrap:wrap; } .dispatch-btns button { flex:1 1 auto; } }
/* 轻提示：固定底部居中，show 类切透明度（reduced-motion 时全局禁过渡、落为瞬切）；弹窗开着时它在顶层之下，
   本来也只在弹窗关闭后的快照确认时弹。 / The toast: fixed at the bottom center, the show class switches opacity
   (reduced-motion kills the transition globally — a snap); while the dialog is open it sits under the top layer,
   and it only ever pops on a snapshot confirmation after the dialog has closed. */
#toast { position:fixed; left:50%; bottom:24px; transform:translateX(-50%); z-index:50; max-width:min(560px, calc(100vw - 32px)); padding:8px 14px; border-radius:8px; background:var(--fg); color:var(--bg); font-size:13px; opacity:0; pointer-events:none; transition:opacity 200ms ease-out; }
#toast.show { opacity:1; }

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
/* 已结束（结果未知）（#1149 评审）：多次开工里认领不上中断事件的前几次不是完成，灰装与 done 区分。
   "Ended, result unknown" (#1149 review): earlier attempts without a claimable interrupt event are not done,
   greyed out to stay apart from done. */
.seg.unknown { fill:color-mix(in srgb,var(--idle) 16%,var(--surface)); stroke:var(--idle); }
/* 「等人」（#1187）：等人类事件（prAwaitingMerge，或 land / policy 类 leftForHuman）是中性的等人、不算失败，
   idle 淡底 + idle 描边，与 done 的绿、failed 的红都区分开。
   "Awaiting a human" (#1187): an awaiting-a-human event (prAwaitingMerge, or a land / policy leftForHuman) is a
   neutral wait, not a failure — idle ground plus idle stroke, apart from done's green and failed's red alike. */
.seg.awaiting { fill:color-mix(in srgb,var(--idle) 16%,var(--surface)); stroke:var(--idle); }
/* 失败：红斜纹（pattern 在客户端脚本里，底 --surface、纹 --action）。 / Failures: the red hatch (the pattern
   lives in the client script, --surface ground, --action stripes). */
.seg.fail { fill:url(#tl-hatch); stroke:var(--action); }
/* 点段菱形：空心（surface 底）、细描边——状态色由 .seg.done / .running / .fail / .awaiting 的 stroke 给
   （#1046：无时长的段不占 48 实心块）。 / A point diamond: hollow (surface ground) with a thin stroke — the
   status color comes from .seg.done / .running / .fail / .awaiting's stroke (#1046: a duration-less segment
   never takes a 48px solid block). */
.seg.seg-point { fill:var(--surface); stroke-width:1.5; }
/* 还没轮到的泳道段：虚线空框（§5）。 / A lane's not-yet segment: a dashed empty box (§5). */
.seg.todo { fill:none; stroke:var(--border); stroke-dasharray:3 3; }
/* 重试叠放里旧的更淡（§5）。 / Older rows in a retry stack are fainter (§5). */
.seg.retry-old { opacity:.75; }
/* SVG 字号一律 12（§3 字号表的最小档，#1046 清掉了 10/11px）。 / SVG type is 12 across the board (the
   smallest step in §3's font table, #1046 removed the 10/11px). */
.tl-x { fill:var(--action); font-size:12px; font-weight:600; }
/* 「等人」暂停标记（#1187）：两根细 rect，灰装（暂停 emoji 字符会被有些系统渲染成彩色 emoji，不用）。
   The "awaiting a human" pause mark (#1187): two thin rects in grey (never a pause emoji character — some
   systems render it as a colour emoji). */
.tl-pause { fill:var(--idle); }
.tl-att-num { fill:var(--fg); font-size:12px; }
.tl-att-old { font-size:12px; }
.tl-live { stroke:var(--running); stroke-dasharray:3 2; stroke-width:1.5; }
#tl-details { margin-top:10px; }
#tl-details summary { cursor:pointer; color:var(--muted); }
#tl-table { margin-top:8px; }

/* ---------- 日志尾部（#1031：点色块展开的最后 200 行；跟随 / 暂停 / 浮条） / Log tail (#1031: the last 200
   lines a segment expands on click; following / paused / the floating bar) ---------- */
#log-area { margin-top:12px; }
.log-head { display:flex; align-items:baseline; gap:8px; margin-bottom:6px; }
.log-head b { font-size:13px; }
#log-state { color:var(--muted); font-size:12px; }
#log-wrap { position:relative; }
pre.log { background:var(--surface-2); border:1px solid var(--border); border-radius:var(--r); padding:8px; overflow:auto; max-height:24rem; font:12px/1.5 var(--mono); margin:0; white-space:pre-wrap; word-break:break-all; }
/* 脱敏值：带底框的 ***（颜色全走 token，底框画法同横幅的 code）。 / Redacted values: boxed *** (token colors
   only, the banner code's same boxing). */
pre.log mark { background:var(--surface); border:1px solid var(--border-strong); border-radius:4px; padding:0 4px; color:var(--muted); }
/* 新行浮条：浮在日志底部中间（不占布局，跟随暂停时才出现）。 / The new-lines bar floats mid-bottom over the
   log (out of the layout flow; it only shows while following is paused). */
.log-more { position:absolute; bottom:12px; left:50%; transform:translateX(-50%); height:26px; padding:0 12px; border-radius:999px; border:1px solid var(--border-strong); background:var(--surface); color:var(--fg); font-size:12px; box-shadow:0 4px 12px color-mix(in srgb,var(--fg) 14%,transparent); cursor:pointer; }
.log-more:hover { background:var(--surface-2); }
/* 可点的色块（§8）：光标提示可点；焦点圈全局 :focus-visible 已有，SVG rect 的 outline 支持参差，显式补
   一条 2px --focus。 / A clickable segment (§8): the cursor hints clickability; the global :focus-visible
   already rings focus, but outline on SVG rects is unevenly supported, so an explicit 2px --focus rule. */
.seg.clickable { cursor:pointer; }
.seg:focus-visible { outline:2px solid var(--focus); outline-offset:2px; }
/* 展开着的色块（aria-expanded="true"）：2px --focus 描边常驻（--focus 就是本页的强调蓝，两个主题都有），
   焦点移走也能认出哪个段开着日志。 / The expanded segment (aria-expanded="true"): a persistent 2px --focus
   stroke (--focus is this page's accent blue, defined in both themes), so the segment with the log open stays
   recognizable once focus moves away. */
.seg[aria-expanded="true"] { stroke:var(--focus); stroke-width:2; }

/* ---------- 依赖图（#1067，§5 分层依赖图；§8：唯一允许横向滚动的图，颜色只用 token） / The dependency graph
   (#1067, §5's layered graph; §8: the only figure allowed horizontal scroll, colors through tokens only) ---------- */
/* 限高 70vh、纵横双向滚（评审 #1084：不限高时大图的横向滚动条要先滚到页面底部才看得到；限高后滚动条留在
   视口内，§8 依赖图仍是唯一允许出滚动条的图）。 / Capped at 70vh scrolling both ways (review #1084: uncapped, a
   wide graph's horizontal scrollbar only showed after scrolling to the page bottom; capped, it stays in the
   viewport — §8's rule stands, the deps graph is still the only figure allowed scrollbars). */
#deps-wrap { overflow-x:auto; overflow-y:auto; max-height:70vh; }
/* 「按父议题筛选」下拉按主题 token 着色：原生样式在深色主题下是浅色亮块（浏览器验收）。 / The "filter by
   parent" dropdown is colored through theme tokens: the native look is a light block under the dark theme
   (browser check). */
#deps-filter { background:var(--surface); color:var(--fg); border:1px solid var(--border-strong); border-radius:var(--r); padding:4px 8px; font:inherit; }
/* 图上方一行（评审 #1084，§5「图例写在图上方右侧」）：左边下拉与拉取时刻、右边图例，窄屏折行；图例 12px
   muted（§3 辅助说明字号），色条 / 图标 / 样线吃各自的 token。 / The row above the figure (review #1084, §5 "the
   legend sits top right of the figure"): dropdown and fetch moment on the left, legend on the right, wrapping on
   narrow screens; the legend is 12px muted (§3's auxiliary size), and the bar / icon / sample lines drink their
   own tokens. */
.deps-top { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
.deps-side { flex:0 0 auto; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.deps-legend { flex:1 1 280px; min-width:0; display:flex; justify-content:flex-end; align-items:center; gap:4px 12px; flex-wrap:wrap; font-size:12px; color:var(--muted); }
.dl-item { display:inline-flex; align-items:center; gap:4px; }
.dl-item svg.i { width:12px; height:12px; }
.dl-bar { width:4px; height:12px; border-radius:2px; background:currentColor; }
.dl-line { width:40px; height:10px; }
.dl-solid { stroke:var(--muted); stroke-width:1.5; }
.dl-arrow { fill:var(--muted); }
.dl-dash { stroke:var(--muted); stroke-width:1.5; stroke-dasharray:4 3; }
.dl-cycle { width:14px; height:10px; border:1.5px dashed var(--warn); border-radius:3px; }
.ddeps { display:block; }
.ddeps text { font-size:12px; }
.dnode { cursor:pointer; }
.dnode:focus-visible { outline:2px solid var(--focus); outline-offset:2px; }
.dnode .dbox { fill:var(--surface); stroke:var(--border); }
/* 环上的节点（cycle）描边改 --warn 虚线：这是个提醒级异常，不是错误。 / A node on a cycle (cycle) switches to a
   --warn dashed stroke: a reminder-level anomaly, not an error. */
.dnode .dbox.cycle { stroke:var(--warn); stroke-dasharray:4 3; }
/* 色条 / 图标 / 状态文字都吃 t-* 的 color（currentColor 落到 fill / stroke）：两种主题各取各的 token。
   / The status bar, the icon and the state text all drink the t-* color (currentColor lands in fill / stroke):
   each theme picks its own tokens. */
.dnode .dbar { fill:currentColor; }
.dnode .dicon { fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }
.dnode .dst { fill:currentColor; }
.did { fill:var(--fg); }
.dtitle { fill:var(--fg); }
.dedge { fill:none; stroke:var(--muted); stroke-width:1.5; }
.dedge.parent { stroke-dasharray:4 3; }
.dbadge { fill:var(--muted); }

/* ---------- 趋势页（#1034；§8 颜色只吃 token，§2 图表不碰 --action / --warn——环比文字例外，#1112 变差用
   --action） / Trends page (#1034; §8 colors only from tokens, §2 charts never touch --action / --warn — the
   delta text excepted, #1112 puts worse in --action) ---------- */
/* 五张指标卡一行（中间宽度退三列、窄屏退单列）：大数字 20px、单位 14px 灰、96×32 迷你走势线、环比一行。
   minmax(0,1fr) 而不是 1fr：裸 1fr 的最小值是内容宽，英文的长卡题会把列连同整页撑宽。 / Five metric cards to
   a row (three columns at mid widths, single column on narrow screens): the big number at 20px, a 14px gray
   unit, a 96×32 sparkline, the delta on its own line. minmax(0,1fr) rather than 1fr: a bare 1fr's minimum is
   its content width, and the longer English card labels would widen the column and the page with it. */
.kpis { display:grid; grid-template-columns:repeat(5, minmax(0, 1fr)); gap:12px; margin-bottom:16px; }
.kpi { display:flex; flex-direction:column; gap:6px; padding:14px 16px; }
.kpi-label { color:var(--muted); font-size:13px; }
/* 「?」口径提示（#1112）：muted 小圆框跟在标签旁，悬停 / 聚焦出 title 里的完整口径句；焦点圈走全局
   :focus-visible。 / The "?" definition hint (#1112): a small muted round chip beside the label, the full
   definition in title on hover / focus; the focus ring stays the global :focus-visible. */
.kpi-help { display:inline-block; margin-left:5px; padding:0 5px; border:1px solid var(--border-strong); border-radius:8px; color:var(--muted); font-size:12px; line-height:14px; cursor:help; }
.kpi-value { display:flex; align-items:baseline; gap:4px; }
.kpi-value b { font-size:20px; font-weight:600; color:var(--fg); }
.kpi-unit { color:var(--muted); font-size:14px; }
.kpi-delta { display:inline-flex; align-items:center; gap:2px; font-size:12px; color:var(--muted); min-height:16px; }
.kpi-delta svg.i { width:12px; height:12px; }
/* 环比（#1112）：箭头跟数值的正负，颜色才看好坏——变好 ok 绿、变差 --action 红（议题「决定」，是本节
   「图表不碰 --action」的唯一例外：环比是页面文字不是图表）、持平或取不到 muted 中性。 / The delta (#1112):
   the arrow follows the amount's sign while the color reads good/bad — better in ok green, worse in --action
   red (the issue's decision, the one exception to this section's "charts never touch --action": the delta is
   page text, not a chart), tied or unknown in muted neutral. */
.trend-up { color:var(--ok); }
.trend-down { color:var(--action); }
.trend-flat { color:var(--muted); }
.spark { display:block; color:var(--chart-1); }
.spark polyline { fill:none; stroke:currentColor; stroke-width:1.5; stroke-linecap:round; stroke-linejoin:round; }
/* 孤立单点画成小圆点（#1095：两侧 null 断开时的 lone point 不丢）。 / An isolated lone point (null breaks on
   both sides, #1095) draws as a small dot instead of being dropped. */
.spark circle { fill:currentColor; }
/* 7 / 30 / 90 分段控件：一段边框里三枚按钮，选中的那段 fg 加重。 / The 7 / 30 / 90 segmented control: three
   buttons inside one border, the selected segment heavy in fg. */
.seg-ctl { display:inline-flex; border:1px solid var(--border-strong); border-radius:var(--r); overflow:hidden; }
.seg-ctl button { height:24px; padding:0 10px; border:0; border-left:1px solid var(--border); border-radius:0; background:var(--surface); color:var(--muted); font-size:12px; }
.card-head .seg-ctl { margin-left:auto; }
.seg-ctl button:first-child { border-left:0; }
.seg-ctl button[aria-checked="true"] { background:var(--surface-2); color:var(--fg); font-weight:600; }
.seg-ctl button:focus-visible { outline:2px solid var(--focus); outline-offset:-2px; }
/* 图例与折线 / 堆叠条本体：网格线 --border、刻度字 --muted，线色画的时候逐条写 token。 / The legend and the
   polyline / stacked-bar bodies: gridlines --border, tick text --muted, line colors written per line as tokens
   at draw time. */
.tr-legend { display:flex; gap:16px; align-items:center; color:var(--muted); font-size:12px; }
/* 图例靠右（§5 通用规则：图例写在图上方右侧），失败原因卡的五类图例用。 / Right-aligned legends (§5's
   general rule: legends sit above the figure at the right), for the failure causes' five-item legend. */
.tr-legend-end { justify-content:flex-end; }
.tr-leg { display:inline-flex; align-items:center; gap:6px; }
.tr-sw { width:16px; border-top:2px solid var(--chart-1); }
.tr-sw-dash { border-top:2px dashed var(--chart-4); }
/* 实心色块变体：失败原因图例的五类，颜色按 --chart-1…5 的固定顺序逐类写 token。 / The solid-swatch variant:
   the failure legend's five classes, each color written per class in the fixed --chart-1…5 order. */
.tr-sw-solid { width:10px; height:10px; border:0; border-radius:2px; }
.tr-sw-1 { background:var(--chart-1); }
.tr-sw-2 { background:var(--chart-2); }
.tr-sw-3 { background:var(--chart-3); }
.tr-sw-4 { background:var(--chart-4); }
.tr-sw-5 { background:var(--chart-5); }
.trend-chart, .stack-bar { display:block; }
.chart-grid { stroke:var(--border); stroke-width:1; }
/* 加载态（#1095）：两张图的主体降透明度、上方一行 muted 的「加载中…」提示（role=status）。 / The loading
   state (#1095): both figures' bodies dim and a muted "loading" line shows above them (role=status). */
.card-body.tr-busy { opacity:.5; }
.tr-loading { margin:0 0 12px; color:var(--muted); font-size:13px; }
/* 刻度字 12px（#1046：字号只许 12/13/14/16/20）。 / Tick text at 12px (#1046: font sizes stay 12/13/14/16/20). */
.chart-axis { fill:var(--muted); font-size:12px; }
.chart-line { fill:none; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }

/* ---------- 运行环境页（#1113）的执行槽位：格子网格（≤900px 退单列），外框复用 .card。 / The infra page's
   (#1113) execution slots: a grid of cells (single column at ≤900px), framed by the shared .card. ---------- */
/* 选择器带 .card ul：卡片里 <ul> 的缩进列表样式（.card ul，0,1,1）不适用于格子，这里要盖过它。 / The selector
   carries .card ul: the card's indented-list look for <ul> (.card ul, 0,1,1) doesn't fit the cells and must be
   out-ranked here. */
/* 原因行在格子上方：去掉 .card p.lease 的上外边距、下面留 12px，文字不贴格子顶边（id 选择器压过 .card p.lease）。
   The reason line sits above the cells: drop .card p.lease's top margin and leave 12px below so the text doesn't
   touch the cells' top edge (the id selector out-ranks .card p.lease). */
.card p#infra-reason { margin:0 0 12px; }
/* 「沙箱与服务」（#1121）：状态行同样去掉上外边距、下留 12px，上下留白一致；两张表上方各有组标题，第二组上方
   留 16px 把两张表分开。 / Sandboxes and services (#1121): the status line likewise drops its top margin and keeps
   12px below so the space above and below match; each table carries a group title, the second spaced 16px from
   the first table. */
.card p#infra-env-status { margin:0 0 12px; }
.infra-group { font-size:13px; font-weight:600; margin:0 0 6px; }
.table-scroll + .infra-group { margin-top:16px; }
/* 「⚠ 遗留」小标（#1122）：警告色加粗，不只靠颜色——图标加文字在状态格后面。 / The "⚠ leftover" mark
   (#1122): warning color and bold, never color alone — icon plus text after the status cell. */
.stale-tag { color:var(--warn); font-weight:600; margin-left:8px; }
/* 「遗留 worktree」列表（#1122）：小字号缩进列表，行距紧凑。 / The leftover-worktrees list (#1122): a small
   indented list with tight line spacing. */
.infra-wt { margin:0; padding:0 0 0 18px; font-size:13px; }
.infra-wt li { margin:2px 0; }
.card ul.slots { display:grid; grid-template-columns:repeat(auto-fill, minmax(230px, 1fr)); gap:12px; margin:0; padding:0; list-style:none; }
.slot { display:flex; flex-direction:column; gap:6px; min-width:0; padding:10px 12px; border:1px solid var(--border); border-radius:8px; font-size:13px; }
.slot-busy { background:var(--surface-2); }
/* 遗留记录格子（#1138）灰字，不加 surface-2 底色——不是在跑，只是上次的记录。 / A leftover-record cell (#1138)
   in muted gray, no surface-2 fill — not running, only the last record. */
.slot-stale { color:var(--muted); }
/* 空格子：虚线边框加 muted——和「空闲」文字一起，状态不只靠颜色传达。 / An empty cell: a dashed border plus
   muted — alongside the "idle" text, the state never rides color alone. */
.slot-empty { border-style:dashed; color:var(--muted); }
.slot-state { display:flex; align-items:center; gap:4px; font-weight:600; }
.slot-head { display:flex; align-items:baseline; gap:8px; min-width:0; }
.slot-title { color:var(--muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.slot-meta { display:flex; flex-wrap:wrap; gap:4px 12px; color:var(--muted); font-size:12px; }
/* 门槛日志尾行：单行省略；完整尾行在议题页看。 / The gate-log tail line: one line with an ellipsis; the full
   tail lives on the issue page. */
.slot-tail { margin:0; color:var(--muted); font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

/* ---------- 看板页（#1303，窄屏收尾在 #1306）：顶部四统计、并发位置条与五列卡片。宽屏五列均分（minmax(0,1fr)
   防长标题把列撑宽、整页横向溢出，#1284 的教训）；≤900px 退单列、四统计退两列、类型标签放开换行（见下面
   媒体查询块）。 / The board page (#1303, narrow screens finished in #1306): the top four counters, the parallel
   slot bar and the five card columns. At desktop width the five columns share the row evenly (minmax(0,1fr) keeps
   a long title from widening a column and the whole page — the #1284 lesson); at ≤900px one column, two counter
   columns and wrapping type tags (see the media-query block below). ---------- */
.board-stats { display:grid; grid-template-columns:repeat(4, minmax(0,1fr)); gap:12px; margin:0 0 12px; }
.board-stat { display:flex; flex-direction:column; gap:2px; padding:10px 12px; border:1px solid var(--border); border-radius:8px; min-width:0; }
/* #1344：顶部统计放大成大数字并按语义上色——今日合并绿、在做蓝、待审琥珀、卡住红；四档都是当文字用的既有
   token，两套主题对 --surface 的对比度由对比度测试按 ≥4.5:1 锁住。 / #1344: the top stats grow into large
   numbers with semantic colors — merged-today green, running blue, review amber, stuck red; all four are
   existing tokens used as text, and the contrast test locks them ≥4.5:1 against --surface in both themes. */
.board-stat-n { font-size:28px; font-weight:600; line-height:1.2; }
.board-stat-merged { color:var(--ok); }
.board-stat-running { color:var(--running); }
.board-stat-review { color:var(--warn); }
.board-stat-stuck { color:var(--action); }
.board-stat-l { color:var(--muted); font-size:12px; }
/* 位置条（#1346）：每格一个圆环（不再胶囊格）——忙碌环带 --running 进度弧、外圈真实光晕层呼吸（@keyframes
   只动 opacity / transform，样式锁），空闲格灰色空环；占用与否不只靠颜色（环里有数字、环下写阶段名的是忙碌格，
   环里没字、环下写「空闲」的是空闲格）。#1374 起环 48×48：环里只写议题号的数字、12px、不用 textLength 压缩
   （四位数字约 28px，落在内径 36 里）；环下文字放宽到 96px 并逐字符折行——装得下「#12345 · 门槛」，坏议题号
   的原文不丢也不撑破位置条。底环走 --border、空闲底环由 .board-slot-idle 压到 --idle；进度弧不设
   stroke-dashoffset 过渡（弧长跟 2 秒快照瞬时变化，过渡会被样式锁拦）。 / The slot bar (#1346): every cell is
   one ring (no more pill cells) — a busy ring carries the --running progress arc with a real glow layer
   breathing around it (the @keyframes touch opacity / transform only, the style lock), an idle cell a gray
   empty ring; occupied or not never rides color alone (a busy cell has digits in the ring and the phase under
   it, an idle cell a blank ring and "空闲" under it). Since #1374 the ring is 48×48: it holds only the issue
   number's digits, 12px, with no textLength squeeze (four digits run ~28px, inside the 36 inner diameter); the
   wording under it widens to 96px and folds character by character — room for "#12345 · 门槛", and a bad issue
   number's raw text is neither lost nor bursting the bar. The track strokes --border, an idle cell's track
   drops to --idle via .board-slot-idle; the arc gets no stroke-dashoffset transition (the arc length jumps
   with each 2-second snapshot, and a transition would trip the style lock). */
.board-slots { display:flex; flex-wrap:wrap; gap:10px; margin:0 0 16px; }
.board-slot { display:inline-block; font-size:12px; min-width:0; }
.board-ring { display:inline-flex; flex-direction:column; align-items:center; gap:2px; }
.board-ring-disc { position:relative; display:inline-block; line-height:0; }
.board-ring-disc svg { display:block; position:relative; }
.board-ring-glow { position:absolute; inset:-4px; border-radius:999px; background:var(--running); opacity:.3; pointer-events:none; animation:board-breathe 2.4s ease-in-out infinite; }
@keyframes board-breathe {
  0%, 100% { opacity:.3; transform:scale(1); }
  50% { opacity:.08; transform:scale(1.18); }
}
.board-ring-track { stroke:var(--border); fill:none; }
.board-ring-arc { stroke:var(--running); fill:none; }
.board-ring-text { fill:var(--fg); font-size:12px; font-weight:600; }
.board-slot-idle .board-ring-track { stroke:var(--idle); }
.board-ring-phase { color:var(--muted); font-size:12px; line-height:1.2; max-width:96px; text-align:center; white-space:normal; overflow-wrap:anywhere; }
/* #1343：忙碌位置展开日志（<details>）：summary 去原生三角、加指针、环与提示词横排（提示词行高对齐环的
   48px，#1374 放大）；展开态收圆角、加内边距与 surface-2 底，日志 pre 与环拉开；日志 pre 的 pre-wrap / anywhere /
   max-width 放基础样式不进媒体查询——日志行没有空格、可达 2000 码点，任何宽度都要逐字符折行不撑破。 /
   #1343: a busy slot's log expansion (<details>): the summary loses its native marker and gains the pointer,
   the ring and the hint laid out in a row (the hint's line height matching the ring's 48px, grown by #1374); the open state
   rounds the corners and pads over a surface-2 fill so the log pre clears the ring; the log pre's pre-wrap /
   anywhere / max-width live in the base styles, not the media query — log lines carry no spaces and reach 2000
   code points, every width must fold character by character instead of bursting. */
.board-slot summary { list-style:none; cursor:pointer; display:flex; align-items:flex-start; gap:6px; }
.board-slot summary::-webkit-details-marker { display:none; }
.board-slot-hint { color:var(--muted); line-height:48px; }
.board-slot[open] { border-radius:8px; padding:2px 6px 6px; background:var(--surface-2); }
.board-slot-log { margin:6px 0 0; padding:8px; border:1px dashed var(--border); border-radius:6px; color:var(--muted); font-size:12px; white-space:pre-wrap; overflow-wrap:anywhere; max-width:100%; }
/* #1350：宽屏五列各最小 200px（minmax 的下限），列区装进横向滚动容器——放不下时在容器里滚、页面本身不出
   横向滚动条（main 已 min-width:0 能收窄）；列总宽小于可用宽度时 minmax(…,1fr) 照常平分。≤900px 媒体查询里
   的单列规则不动，窄屏用不到滚动容器。 / #1350: at wide widths each of the five columns bottoms out at 200px
   (the minmax floor) and the column area sits in a horizontally scrolling wrapper — overflow scrolls inside it,
   the page itself never grows a horizontal scrollbar (main already min-width:0 and can shrink); when the
   columns' total width is smaller than the available one minmax(…,1fr) still splits evenly. The ≤900px
   single-column rule in the media query stays untouched, narrow screens never reach the wrapper. */
.board-scroll { overflow-x:auto; min-width:0; }
.board-cols { display:grid; grid-template-columns:repeat(5, minmax(200px,1fr)); gap:12px; align-items:start; }
.board-col { min-width:0; padding:10px 12px; border:1px solid var(--border); border-radius:8px; }
/* #1344：列头一行（彩色圆点 + 列名 + 数量徽章），圆点颜色按列复用语义 token（在做蓝、卡住红、待审琥珀、
   已合并绿、待开工灰），徽章是 surface-2 底的小圆片、muted 数字；卡住列偏红底、已合并列偏绿底，用 color-mix
   往 --surface 里混 6% 语义色（不另加 token），卡内文字仍落在卡自己的 --surface 上。 / #1344: the column
   head is one row (colored dot + column name + count badge), the dots reusing the semantic tokens per column
   (running blue, stuck red, review amber, merged green, to-do gray), the badge a small surface-2 pill with a
   muted number; the stuck column tints red and the merged column tints green, mixing 6% of the semantic color
   into --surface with color-mix (no new tokens), while text inside cards still lands on the card's own
   --surface. */
.board-col-head { display:flex; align-items:center; gap:6px; margin:0 0 8px; min-width:0; }
.board-col-dot { width:8px; height:8px; border-radius:999px; flex:none; }
.board-col-dot-todo { background:var(--idle); }
.board-col-dot-running { background:var(--running); }
.board-col-dot-stuck { background:var(--action); }
.board-col-dot-review { background:var(--warn); }
.board-col-dot-merged { background:var(--ok); }
.board-col-h { font-size:13px; margin:0; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.board-col-count { flex:none; margin-left:auto; font-size:12px; color:var(--muted); background:var(--surface-2); border-radius:999px; padding:0 7px; line-height:16px; }
.board-col-stuck { background:color-mix(in srgb, var(--action) 6%, var(--surface)); }
.board-col-merged { background:color-mix(in srgb, var(--ok) 6%, var(--surface)); }
.board-empty { margin:0; color:var(--muted); font-size:12px; }
/* #1376（#1347 验收发现）：列表 ul 加 4px 6px 内边距——合并绿光 / 卡住红光画在卡片 ::after 的 box-shadow 上，
   而列表是滚动容器、按内边距盒裁切（见下一条 max-height / overflow-y），内边距为 0 时首尾卡的上下边、所有卡
   的左右边一点余量都没有，光晕被裁平；等量的负外边距把多出来的地方收回去，卡片与列高都不挪位。overflow
   本身不去掉（列内滚动照旧）。 / #1376 (found verifying #1347): the list ul gains 4px 6px of padding — the
   merged green / stuck red glow paints the card ::after's box-shadow, and the list is a scroll container
   clipping at its padding box (the max-height / overflow-y rule below); with zero padding the first and last
   cards' top / bottom edges and every card's left / right edges had no room, slicing the glow flat. An equal
   negative margin hands the extra back, so neither the cards nor the column height move; overflow itself stays
   (the in-column scroll is unchanged). */
.board-cards { display:flex; flex-direction:column; gap:8px; margin:-4px -6px; padding:4px 6px; list-style:none; }
.board-cards li { min-width:0; }
/* #1344：宽屏列内卡片区纵向滚动、列高与视口对齐——上限留出页面顶部（顶栏、标题、规则卡、统计、位置条、
   列头）的大致高度，max() 保证矮视口下至少还有 240px 可看；≤900px 媒体查询里取消限高、列改纵向堆叠。 /
   #1344: at wide widths a column's card area scrolls vertically and the column height aligns with the viewport —
   the cap reserves roughly the page top's height (top bar, heading, rules card, stats, slot bar, column head),
   and max() keeps at least 240px visible on short viewports; the ≤900px media query lifts the cap and stacks
   the columns. */
.board-cards { max-height:max(240px, calc(100vh - 420px)); overflow-y:auto; }
/* #1345：卡片动效——换列 FLIP 的 transform 由 JS 内联设在 li 上（不设到 .board-card，hover 的 translateY
   在内层 div 上互不打架）；进出场走 class：.board-enter 是淡入起点（opacity 0 + scale .96），
   .board-enter-active / .board-leave 挂过渡，只碰 transform / opacity（样式锁：看板样式块的 transition /
   @keyframes 只许这两个属性，进度条的 width 过渡是唯一点名例外，斜纹 keyframes 只动 translateX 本身合规）。
   .board-cards 加 position:relative，离场卡由 JS 设 position:absolute 放回旧 rect——淡出期间不占列内位置、
   列高不跳；aria-hidden 与卡内链接 tabIndex=-1 也由 JS 加。reduced-motion 时 JS 一面就不动画，这几条
   class 根本不挂；文件尾部的全局 transition:none 另让 transitionend 不触发，收尾靠 JS 的 450ms 兜底计时器。
   / #1345: card motion — the FLIP's transform for a column change is set inline on the li by JS (never on
   .board-card, so hover's translateY on the inner div never fights it); enter / leave ride classes:
   .board-enter is the fade-in start (opacity 0 + scale .96), .board-enter-active / .board-leave carry the
   transitions, touching only transform / opacity (the style lock: the board style block's transition /
   @keyframes may only involve those two, the progress bar's width transition being the sole named exception,
   and the stripes keyframes only moving translateX, compliant on its own). .board-cards gains
   position:relative so a leaving card, set position:absolute at its old rect by JS, holds no flow slot while
   fading and never jumps the column height; JS adds aria-hidden and the links' tabIndex=-1 too. Under
   reduced-motion JS never animates and these classes never go on at all; the global transition:none near the
   file's tail also keeps transitionend from firing, so the finish rides JS's 450ms fallback timer. */
.board-cards { position:relative; }
.board-enter { opacity:0; transform:scale(.96); }
.board-enter-active { transition:opacity 400ms ease-out, transform 400ms ease-out; }
.board-leave { opacity:0; transition:opacity 400ms ease-out, transform 400ms ease-out; }
/* #1348 起卡片是两层：外层 div.board-card 出边框、背景、padding 与 hover（只描边不加底，区别于可点行的按钮
   样式），里面的整卡链接 a.board-card-link 继承正文色、去掉下划线，自己排头部 / 标题 / meta；详情 div 是它在
   容器里的兄弟。 / From #1348 a card is two layers: the outer div.board-card carries the border, background, padding
   and hover (outline only, no fill — distinct from the clickable-row button look), and the whole-card link
   a.board-card-link inside inherits the body color, drops the underline and lays out head / title / meta itself;
   the detail div is its sibling inside the container. */
/* #1344：卡片升级——12px 圆角、轻阴影（阴影色从 --fg 用 color-mix 调 8% 透明，不写死颜色），hover 只动
   transform: translateY 微微抬起（不动布局属性）；卡住卡左侧 3px 红边框（--action）。 / #1344: the card
   upgrade — a 12px radius and a light shadow (the shadow color mixes --fg down to 8% via color-mix, no
   hardcoded colors), hover lifts the card slightly via transform: translateY alone (no layout properties); a
   stuck card gains a 3px red left border (--action). 卡片自带 --surface 底（卡住 / 已合并列的偏色底只染列的
   空白处），深浅两套主题里卡内文字都落在 --surface 上。 / The card carries its own --surface fill (the stuck /
   merged columns' tint only colors the column's gaps), so card text lands on --surface in both themes. */
.board-card { position:relative; display:flex; flex-direction:column; gap:4px; padding:8px 10px; border:1px solid var(--border); border-radius:12px; background:var(--surface); box-shadow:0 1px 3px color-mix(in srgb, var(--fg) 8%, transparent); font-size:13px; min-width:0; }
.board-card-link { display:flex; flex-direction:column; gap:4px; min-width:0; color:inherit; text-decoration:none; }
.board-card:hover { border-color:var(--muted); transform:translateY(-2px); box-shadow:0 2px 6px color-mix(in srgb, var(--fg) 12%, transparent); }
.board-card-stuck { border-left:3px solid var(--action); }
/* #1347 状态动效：刚合并的卡亮一圈绿光、刚卡住的卡抖一下加红光。class 挂在 li 上，光画在 .board-card 的
   ::after 伪元素上（box-shadow 定格、只动画 opacity——看板动效样式锁只放行 transform / opacity），抖动画在
   .board-card 本体的 transform 上（不碰 li 的 FLIP 内联 transform）。光 1.2s（前一半满光再渐隐）、抖动 .6s，
   抖动的 animationend 先到也不收尾，页面脚本只认 board-glow 的（另挂「延迟 + 1.2s + 200ms」兜底计时器）。
   / #1347 state motion: a just-merged card flashes a green ring and a just-stuck one shakes once with a red
   ring. The class rides the li while the glow paints .board-card's ::after (a frozen box-shadow animated
   through opacity alone — the board motion style lock only admits transform / opacity), and the shake
   animates transform on the .board-card body (never the li's FLIP inline transform). The glow lasts 1.2s (full
   through the first half, then fading) and the shake .6s — the shake's animationend arrives first but does not
   finish; the page script only takes board-glow's (with a delay + 1.2s + 200ms fallback timer of its own). */
.board-just-merged .board-card::after { content:""; position:absolute; inset:0; border-radius:inherit; box-shadow:0 0 0 2px var(--ok), 0 0 14px 4px color-mix(in srgb, var(--ok) 75%, transparent); opacity:0; pointer-events:none; animation:board-glow 1.2s ease-out 1; }
.board-just-stuck .board-card::after { content:""; position:absolute; inset:0; border-radius:inherit; box-shadow:0 0 0 2px var(--action), 0 0 14px 4px color-mix(in srgb, var(--action) 75%, transparent); opacity:0; pointer-events:none; animation:board-glow 1.2s ease-out 1; }
.board-just-stuck .board-card { animation:board-shake .6s ease-in-out 1; }
/* #1347 评审打回：同一帧还做 FLIP 滑动的卡，发光与抖动延到滑动落定（400ms，与 FLIP 时长一致）再开始——
   两个动画与滑动同起的话，卡片约 400ms 落定时光已淡到三分之一，截图里肉眼看不出。必须放在两条基础规则之后：
   animation 简写会把 animation-delay 归零，同优先级后写的赢。没有滑动的卡不加这个 class，零延迟直接演。
   / #1347 review bounce: a card that also FLIP-slides this frame starts its glow and shake only once the
   slide lands (400ms, matching the FLIP duration) — starting together meant the light was already down to a
   third when the card landed at ~400ms, invisible in screenshots. These rules must sit after the two base
   ones: the animation shorthand resets animation-delay to zero, and the later rule wins at equal specificity.
   A card without a slide never gets this class and plays at zero delay. */
.board-fx-delay .board-card { animation-delay:400ms; }
.board-fx-delay .board-card::after { animation-delay:400ms; }
@keyframes board-glow {
  0%, 50% { opacity:1; }
  100% { opacity:0; }
}
@keyframes board-shake {
  0%, 100% { transform:translateX(0); }
  20% { transform:translateX(-4px); }
  40% { transform:translateX(4px); }
  60% { transform:translateX(-3px); }
  80% { transform:translateX(2px); }
}
/* #1344（评审打回）：卡头本身不换行，左段 .board-card-head-main（议题号 + 标签）占剩余宽度、自己换行，右段
   .board-type 因此总在第一行右上角。 / #1344 (review bounce): the head itself never wraps; the left
   .board-card-head-main (issue number + tags) takes the remaining width and wraps on its own, so the right
   .board-type always sits top-right on the first row. */
.board-card-head { display:flex; flex-wrap:nowrap; align-items:flex-start; gap:8px; min-width:0; }
.board-card-head-main { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 8px; flex:1 1 auto; min-width:0; }
/* #1350：类型标签单行省略号截断（完整名字进悬停 title）——max-width:100% 封顶、overflow:hidden 放开弹性
   项目的自动最小尺寸让它真能缩到容器宽以内；≤900px 媒体查询里放开换行（white-space:normal 让省略号失效，
   预期）。 / #1350: a type tag truncates on one line with an ellipsis (the full name rides the hover title) —
   max-width:100% caps it and overflow:hidden lifts the flex item's automatic minimum size so it truly shrinks
   inside its container; the ≤900px media query unwraps again (white-space:normal disables the ellipsis,
   expected). */
.board-tag { color:var(--muted); font-size:12px; border:1px solid var(--border); border-radius:999px; padding:0 8px; white-space:nowrap; max-width:100%; overflow:hidden; text-overflow:ellipsis; }
/* #1344：卡头类型圆点 + 类型名——包在 .board-type 里排卡头最后，margin-left:auto 在 flex 卡头里靠右上角
   （卡头不换行，标签在左段里换行），flex:none 不被标签挤缩、max-width:60% 让超长类型名在容器里省略；五个 --type-* token 只给圆点当底色（文字一律 --fg /
   --muted，标签上的 board-type-<类> class 只是样式钩子）；圆点在容器里 align-items:center 居中。 / #1344: the
   card head's type dot plus type name — wrapped in .board-type placed last in the head, margin-left:auto pins it
   top-right in the flex head (the head never wraps, tags wrap inside the left part), flex:none keeps tags from
   squeezing it and max-width:60% lets an overlong type name ellipsize inside it; the five --type-* tokens color the dot's background only (text stays --fg / --muted everywhere;
   the board-type-<类> class on a tag is just a stylesheet hook); the dot centers via align-items:center. */
.board-type { display:inline-flex; align-items:center; gap:4px; margin-left:auto; flex:none; max-width:60%; }
.board-type-dot { width:8px; height:8px; border-radius:999px; flex:none; }
.board-type-dot.board-type-bug { background:var(--type-bug); }
.board-type-dot.board-type-feature { background:var(--type-feature); }
.board-type-dot.board-type-design { background:var(--type-design); }
.board-type-dot.board-type-perf { background:var(--type-perf); }
.board-type-dot.board-type-other { background:var(--type-other); }
.board-type-name { color:var(--muted); font-size:12px; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
/* 卡片标题最多 3 行截断、逐词换行：1024 宽五列每列约 149px，单行省略号只露 5 个汉字、悬停也看不到全文（浏览器验收打回），全文进卡上的悬停 title——中文 ≤20 字、英文 ≤40 字符的常规标题在 1024 / 1440 都完整显示。 /
   The card title clamps to 3 lines and wraps word by word: at 1024 each of the five columns is ~149px and the
   one-line ellipsis showed ~5 Chinese characters with no full text on hover (browser verify bounce); the full text
   rides the card's hover title — a normal title (≤20 Chinese characters, ≤40 latin ones) fits whole at 1024 / 1440. */
.board-card-title { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:3; overflow:hidden; overflow-wrap:anywhere; font-weight:600; }
/* meta 行（阶段 · 第 n/6 步 · 已跑时长 · PR 号）整句换行不截断：中文 1440 五列下单行省略号会吃掉已用时长（浏览器验收打回）。 /
   The meta line (step · Step n/6 · elapsed · PR) wraps whole, never clipped: a one-line ellipsis ate the elapsed
   time in the Chinese 1440 five-column layout (browser verify bounce). */
.board-card-meta { color:var(--muted); font-size:12px; white-space:normal; overflow-wrap:anywhere; }
/* #1344 卡片底部的状态行：默认 muted 小字（在做卡的阶段名落在这），其余按段上色——CI 三档绿 / 红 / 蓝、
   未知琥珀（照 .board-ci-* 的用色），增绿删红，已合并对勾与时间绿、卡住摘要红；都是当文字用的既有 token，
   对 --surface 的对比度由对比度测试锁。 / #1344's card-bottom status row: muted small text by default (the
   running card's phase name lands here), with colored segments — the three CI tiers green / red / blue and
   unknown amber (the .board-ci-* palette), green adds and red dels, the merged check plus time green and the
   stuck summary red; all existing tokens used as text, contrast locked by the contrast test. */
.board-status { display:flex; flex-wrap:wrap; align-items:center; gap:4px 8px; color:var(--muted); font-size:12px; min-width:0; }
.board-st-ci-pass { color:var(--ok); }
.board-st-ci-fail { color:var(--action); }
.board-st-ci-run { color:var(--running); }
.board-st-ci-unknown { color:var(--warn); }
.board-add { color:var(--ok); }
.board-del { color:var(--action); }
.board-st-merged { color:var(--ok); }
.board-st-stuck { color:var(--action); }
/* 进度条：4px 高、surface-2 底的槽，填充用 --running；宽度变化走 transition 平滑过渡（卡片每 2 秒重建、实际
   看到的平滑主要来自重建前的过渡帧，属预期），进行中带缓慢流动的条纹——条纹画在 ::after 上、动画只动
   transform: translateX（45deg 条纹横向一个周期 = 8px / cos45° ≈ 11.32px，位移取整周期才能无缝循环），
   不动 background-position；prefers-reduced-motion 时按文件头部口径降为瞬时。 / The progress bar: a 4px
   surface-2 track whose fill takes --running; width changes transition smoothly (cards rebuild every 2 seconds,
   so what a user actually sees smooth comes from the frames before a rebuild — expected), and while running a
   slow stripe flow rides along — the stripes live on ::after and the animation only moves transform:
   translateX (one horizontal period of 45deg stripes = 8px / cos45° ≈ 11.32px; the shift takes the whole period
   so the loop is seamless), never background-position; under prefers-reduced-motion it drops to instant per the
   file header's rule. */
.board-prog { flex:1 1 48px; height:4px; min-width:48px; border-radius:2px; background:var(--surface-2); overflow:hidden; }
.board-prog-fill { display:block; height:100%; background:var(--running); position:relative; transition:width .4s; }
.board-prog-fill::after { content:""; position:absolute; top:0; bottom:0; left:-12px; right:-12px; background-image:repeating-linear-gradient(45deg, color-mix(in srgb, var(--surface) 40%, transparent) 0 4px, transparent 4px 8px); animation:board-prog-stripes 1.6s linear infinite; }
@keyframes board-prog-stripes {
  from { transform:translateX(0); }
  to { transform:translateX(11.32px); }
}
/* #1344 卡住卡的问题 / 摘录正文：pre-line 保留原文换行（标题、列表这类简单 markdown 结构按原文多行显示），
   line-clamp 收起为 4 行，逐字符可换行（长 token 不撑破卡）；全文一律进悬停 title（page.ts 侧写，收起按版面、不按码点）。
   / #1344's stuck-card question / excerpt body: pre-line keeps the original newlines (simple markdown shapes
   like headings and lists show as-is, multi-line), line-clamp collapses it to 4 lines, and anything wraps per
   character (a long token never breaks the card); the full text always rides the hover title (page.ts writes it;
   the clamp goes by layout, not code points). */
.board-q { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:4; overflow:hidden; white-space:pre-line; overflow-wrap:anywhere; }
/* #1305 待审卡细节：CI 徽标细边框描一圈，五档各复用一个既有颜色令牌（--action / --running / --ok / --muted /
   --warn，明暗两套都过对比度），徽标里一定有文字、不只靠颜色区分档位；外链加粗以别于 meta 行的普通链接。 /
   #1305 review-card details: the CI badge gets a thin border, each of the five tiers reusing one existing colour
   token (--action / --running / --ok / --muted / --warn, both themes already contrast-checked), the badge always
   carrying text so tier never rides colour alone; the external link is bolded apart from the meta rows' plain
   links. */
.board-ci { display:inline-block; border:1px solid var(--border); border-radius:4px; padding:0 6px; }
.board-ci-fail { color:var(--action); }
.board-ci-run { color:var(--running); }
.board-ci-pass { color:var(--ok); }
.board-ci-none { color:var(--muted); }
.board-ci-unknown { color:var(--warn); }
.board-left, .board-review-sum { color:var(--muted); }
.board-open { font-weight:600; }
/* ---------- 看板规则卡（#1342，父票 #1307）：页顶只读卡，标题与句子竖排（条目照 ul/li 的原样列表），路径
   子列表逐字符可换行——正则 source 没有空格、可达 200 码点，任何宽度都放不下一行，overflow-wrap:anywhere
   放在基础样式而不是窄屏媒体查询里；说明小字 muted，失败提示用 warn 色——绝不画成空卡冒充「没有规则」。
   / The board rules card (#1342, parent #1307): a read-only card at the top of the page, the title and the
   sentences stacked (entries as a plain ul/li list), the path sub-list wrapping per character — a regex source
   carries no spaces and reaches 200 code points, no width fits it on one line, so overflow-wrap:anywhere sits in
   the base styles rather than the narrow-screen media query; the small print is muted and the failure note takes
   the warn colour — never an empty card posing as "no rules". ---------- */
.board-rules { margin:0 0 16px; padding:10px 12px; border:1px solid var(--border); border-radius:8px; }
.board-rules-h { font-size:13px; margin:0 0 8px; }
.board-rules-list { margin:0; padding:0; list-style:none; display:flex; flex-direction:column; gap:4px; }
.board-rules-list li { min-width:0; overflow-wrap:anywhere; }
.board-rules-list ul { margin:4px 0 0; padding-left:16px; list-style:disc; color:var(--muted); }
.board-rules-fail { margin:4px 0 0; color:var(--warn); font-size:12px; }
.board-rules-note { margin:8px 0 0; color:var(--muted); font-size:12px; }
/* #1366：「正则」小标记挂在受保护路径条目的文字后面——小号字、muted、细描边、左边留空隙、不折行（路径本身逐字符
   换行，标记始终是一个整块）。 / #1366: the small "regex" mark hangs after a protected-path entry's text — small
   type, muted, a thin border, a gap on the left, never wrapping (the path itself wraps per character, the mark
   stays one piece). */
.board-rules-re { margin-left:6px; padding:0 5px; border:1px solid var(--border); border-radius:999px; color:var(--muted); font-size:12px; line-height:16px; white-space:nowrap; }

/* ---------- #1331 项目经验规则区块（#1332 起住在看板规则卡里，放在放行规则下面）：两组列表竖排、行是描边卡
   （照 .board-card 的做法）；规则文本逐字符可换行并保留换行（手写的多行规则按原样显示，长行不撑破卡片）；
   meta、候选行下的提示（#1399）与空态 muted；超长与读失败提示用 warn 色；操作钮一行排不下就换行（不挤压、
   不溢出）。
   / The #1331 project-lessons section (living inside the board rules card since #1332, under the merge rules):
   the two groups' lists stack and a row is an outlined card (the .board-card approach); rule text wraps per
   character and keeps newlines (a hand-written multi-line rule shows as written and a long line never bursts its
   card); meta, the hint under a candidate row (#1399) and the empty states are muted; the over-limit /
   read-failure notes take the warn colour; a row's action buttons wrap when one line runs out (never squeezed or
   overflowing). ---------- */
/* 子容器与放行规则那段之间一条分隔线：规则卡已有内边距（.board-rules 的 10px 12px），子容器不再叠一层
   内边距，只给上间距加一条上分隔线把两组和放行规则分开。 / A separator between the sub-container and the merge
   rules: the rules card already has padding (.board-rules' 10px 12px) and the sub-container stacks none on top,
   just a top margin plus a top border line parting the two groups from the merge rules. */
.board-rules-lessons { margin-top:12px; padding-top:10px; border-top:1px solid var(--border); }
.lx-list { display:flex; flex-direction:column; gap:8px; margin:0; padding:0; list-style:none; }
.lx-item { display:flex; flex-direction:column; gap:4px; padding:8px 10px; border:1px solid var(--border); border-radius:8px; font-size:13px; min-width:0; }
.lx-text { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; }
.lx-meta { margin:0; color:var(--muted); font-size:12px; }
/* 候选行下的提示（#1399：候选文本出自 agent 输出）：和 meta 一样是 muted 小字，但单独一个 class——按 class 取 meta 的
   地方不该取到两个。 / The hint under a candidate row (#1399: the text comes from agent output): muted small text
   like the meta, under its own class — nothing fetching the meta by class should pick up two. */
.lx-hint { margin:0; color:var(--muted); font-size:12px; }
.lx-ops { margin:0; display:flex; gap:8px; flex-wrap:wrap; }
.lx-note { margin:0 0 8px; color:var(--warn); font-size:12px; }
.lx-empty { margin:0; color:var(--muted); font-size:12px; }
.lx-group-h { font-size:13px; margin:12px 0 8px; }

/* ---------- 工厂页（#1322）：合计一行五格（统计格照 .board-stat 的做法）；卡片网格自适应、卡内路径与命令
   逐字符可换行（长路径在 390 宽的单列卡里也不能把卡撑破，#1284 的教训）。待审 / 卡住两格来自工厂快照（#1380）：
   缺数据画 —，过期卡在计数格下标一行小字「数据时间」；合计行「卡住」标签后跟「不全」小标（.fc-part，默认隐藏，
   有的项目缺数据时才显）。 / The factory page (#1322): one five-cell totals row (the stat cells follow
   .board-stat's approach); the card grid auto-fills and paths / commands inside a card break anywhere (a long
   path must not burst its card even in a 390-wide single column — the #1284 lesson). The in-review / stuck
   cells come from the factory snapshot (#1380): no data draws —, a stale card marks a small "data as of" line
   under its count cells; the totals row's "stuck" label is followed by the "incomplete" tag (.fc-part, hidden
   by default, shown only when some project lacks the data). ---------- */
.fc-stats { display:grid; grid-template-columns:repeat(5, minmax(0,1fr)); gap:12px; margin:0 0 12px; }
.fc-stat { display:flex; flex-direction:column; gap:2px; padding:10px 12px; border:1px solid var(--border); border-radius:8px; min-width:0; }
.fc-stat-n { font-size:20px; font-weight:600; }
.fc-stat-l { color:var(--muted); font-size:12px; cursor:help; }
.fc-cards { display:grid; grid-template-columns:repeat(auto-fill, minmax(260px, 1fr)); gap:12px; }
.fc-card { display:flex; flex-direction:column; gap:6px; padding:10px 12px; border:1px solid var(--border); border-radius:8px; font-size:13px; min-width:0; }
/* 错误卡：虚线边框加 muted——没数据，只有一句错误说明（.slot-empty 同款做法）。 / An error card: a dashed
   border plus muted — no data, only an error note (the .slot-empty cells' own trick). */
.fc-card-err { border-style:dashed; color:var(--muted); }
.fc-card-name { overflow-wrap:anywhere; }
.fc-card-path { color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
.fc-ctl { display:inline-flex; align-items:center; gap:4px; align-self:flex-start; border:1px solid var(--border); border-radius:999px; padding:0 8px; font-size:12px; }
.fc-grid { display:grid; grid-template-columns:repeat(5, minmax(0,1fr)); gap:4px; }
.fc-cell { display:flex; flex-direction:column; gap:1px; min-width:0; }
.fc-cell-n { font-size:14px; font-weight:600; }
.fc-cell-l { color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
.fc-card-cmd { color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
/* 「当前项目 · 未登记」小标与登记命令（#1408 / #1409）：小标照 .fc-part 的琥珀做法（warn 变量：描边 40%、底 10% 混
   surface、字用调深的 --warn-text——浅色 --warn 直接画在这块淡琥珀底上只有 4.39:1，#1431；深色 --warn-text 就是 --warn，
   配色不变），深色主题跟着变量走；它是卡片这个 flex 列的直接子项，align-self:flex-start 让它只占文字那么宽、不被拉成
   整行。小标与登记命令都逐字符可换行——英文小标「Current project · not registered」和长路径在 390 宽的单列卡里也要
   折行、不能把卡撑破（所以不像 .fc-part 那样 nowrap）。登记命令和启动命令同为 code 元素（等宽来自元素默认），颜色
   字号照 .fc-card-cmd。 / The "current project · not registered" tag and the registration command (#1408 /
   #1409): the tag follows .fc-part's amber approach (the warn variable: a 40% border, a ground 10% into
   surface, the darkened --warn-text as text — light --warn painted straight on this pale amber ground is only
   4.39:1, #1431; in dark --warn-text is --warn, so the colors stay), so the dark theme tracks the variables;
   it is a direct child of the card's flex column, and align-self:flex-start keeps it as wide as its text
   instead of stretching it into a full row. Both the tag and the registration command break anywhere — the
   English tag "Current project · not registered" and a long path must wrap inside a 390-wide single-column
   card instead of bursting it (hence no nowrap, unlike .fc-part). The registration command is a code element
   like the launch command (monospace by the element's default), colored and sized after .fc-card-cmd. */
.fc-unreg { align-self:flex-start; padding:0 6px; border:1px solid color-mix(in srgb,var(--warn) 40%,transparent); border-radius:8px; background:color-mix(in srgb,var(--warn) 10%,var(--surface)); color:var(--warn-text); font-size:12px; line-height:16px; overflow-wrap:anywhere; }
.fc-reg-cmd { color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
/* 「打开控制台」链接与登录提示（#1382）：链接用链接色并带下划线——卡片整页只读、周围都是纯文字，光靠颜色认不出
   这是能点的；链接与提示都逐字符可换行——英文提示一句较长，在 390 宽的单列卡里要折行、不能把卡撑破。两行都是卡片
   这个 flex 列的直接子项，宽度跟着卡走（卡自己 min-width:0），窄屏不需要另加 max-width。
   / The "open console" link and its sign-in hint (#1382): the link takes the link color and is underlined — the
   whole page is read-only and everything around it is plain text, so color alone would not read as clickable;
   both the link and the hint break anywhere — the English hint is a long sentence and must wrap inside a
   390-wide single-column card instead of bursting it. Both lines are direct children of the card's flex column,
   so their width follows the card (which carries min-width:0 itself) and narrow screens need no extra max-width. */
.fc-card-open { color:var(--running); text-decoration:underline; overflow-wrap:anywhere; }
.fc-card-open-hint { color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
/* 卡住票列表与数据时间（#1380）：列表去掉符号；整块逐字符可换行、最小宽 0——200 码点的标题、300 码点的原因在
   390 宽的单列卡里也要折行，不能把卡撑破；议题号与原因用 muted，和标题分得开；「不全」小标照 .ib-badge-rem 的
   琥珀做法，不换行（劈成两行就认不出是一个标记）——描边和底相同，文字同样用调深的 --warn-text（#1431）。 / The
   stuck list and the data time (#1380): the list drops its markers; the whole block breaks anywhere at a zero
   minimum width — a 200-code-point title or 300-code-point reason must wrap even in a 390-wide single-column
   card instead of bursting it; the issue number and the reason read muted to stand apart from the title; the
   "incomplete" tag follows .ib-badge-rem's amber approach and never wraps (split over two lines it stops reading
   as one tag) — same border and ground, the darkened --warn-text as its text too (#1431). */
.fc-stuck { display:flex; flex-direction:column; gap:2px; min-width:0; overflow-wrap:anywhere; }
.fc-stuck-h { color:var(--muted); font-size:12px; }
.fc-stuck-list { margin:0; padding:0; list-style:none; display:flex; flex-direction:column; gap:2px; min-width:0; }
.fc-stuck-no { color:var(--muted); }
.fc-stuck-reason { color:var(--muted); }
.fc-stale { color:var(--muted); font-size:12px; overflow-wrap:anywhere; }
.fc-stuck-more { color:var(--muted); font-size:12px; }
.fc-part { display:inline-block; margin-left:6px; padding:0 6px; border:1px solid color-mix(in srgb,var(--warn) 40%,transparent); border-radius:8px; background:color-mix(in srgb,var(--warn) 10%,var(--surface)); color:var(--warn-text); font-size:12px; line-height:16px; white-space:nowrap; cursor:help; }

/* ---------- 运行环境页 CI 卡片（#1126）：刷新按钮推到卡头右侧（卡头是 flex，seg-ctl 同款做法）；排队超
   10 分钟的 PR 行整行标黄。 / The infra page's CI card (#1126): the refresh button pushes to the card head's
   right (the head is flex, the seg-ctl's own trick); a PR row queued past 10 minutes flags amber whole. ---------- */
/* 排队超 10 分钟的行（服务端 warn 给的，ADR 0018）：--warn 的淡底整行标黄，行内等待格的「⚠」小标沿用
   .stale-tag 的警告色——文字不只靠颜色。这块淡琥珀底上的小标换成调深的 --warn-text（浅色 --warn 直接画上去只有
   4.39:1，#1431）；.stale-tag 自己那条规则不动，别处的「⚠ 遗留」小标照旧。 / A row queued past 10 minutes
   (warned by the server, ADR 0018): a pale --warn fill flags the whole row, the wait cell's ⚠ mark rides
   .stale-tag's warning color — text, never color alone. On this pale amber ground the mark takes the darkened
   --warn-text (light --warn painted straight on it is only 4.39:1, #1431); the .stale-tag rule itself is
   untouched, and the "⚠ leftover" marks elsewhere stay as they were. */
.ci-warn { background:color-mix(in srgb,var(--warn) 10%,var(--surface)); }
.ci-warn .stale-tag { color:var(--warn-text); }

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
  /* #1344 看板进度条的流动条纹同属伪元素动画，* 停不掉、要单独关。 / #1344's board progress stripes are a
     pseudo-element animation too — * can't stop it, so it turns off separately. */
  .board-prog-fill::after { animation:none; }
  /* #1346 的呼吸光晕是真实元素、全局 * 本就停得掉，这里单独点名给读者与样式锁一个明确锚点；停后光晕按
     基础 opacity:.3 静止亮着（不闪、仍区分忙碌）。 / #1346's breathing glow is a real element the global *
     already stops; naming it separately gives readers and the style lock a clear anchor. Stopped, the glow sits
     still at its base opacity:.3 (no pulsing, busy still distinguishable). */
  .board-ring-glow { animation:none; }
  /* #1347 的状态动效：绿 / 红光画在 .board-card::after 伪元素上、抖动画在 .board-card 本体上——* 停不掉
     伪元素，三个都单独点名关掉；关掉后光停在基础 opacity:0（不可见）、抖动停在起点。 / #1347's state motion:
     the glows paint .board-card::after and the shake paints the .board-card body — * can't stop a
     pseudo-element, so all three turn off by name; stopped, the glow rests at its base opacity:0 (invisible)
     and the shake at its start. */
  .board-just-merged .board-card::after { animation:none; }
  .board-just-stuck .board-card::after { animation:none; }
  .board-just-stuck .board-card { animation:none; }
}

/* ---------- 中间宽度（≤1100px）：顶栏换行，页面主体照旧 / Mid widths (≤1100px): the top bar wraps, the page
   body stays desktop ---------- */
/* #1298 评审打回：状态条 flex:1 0 auto 不收缩后，901～1000px 一行放不下状态条加按钮组，说明文字压到 0 也
   不够，按钮把整页撑宽（960px 溢出 4px、901px 溢出 63px）。把 ≤900px 那套顶栏换行策略往上延伸到 ≤1100px：
   顶栏改成多行、行高放开（.app 的顶栏行从 44px 改 auto），状态条独立成行、内部仍可换行，徽章永远完整不被
   裁；#notify-denied 放开换行、抵消宽屏的省略号截断（单行只属于 >1100px）。断点取 1100 而不是单行恰好放得
   下的 ~964px：徽章文字随数据变长（限额徽章里的用户名、lifts 到点时间），余量要吃得下。页面主体（左导航、
   双列网格）仍到 ≤900px 才退化（下面的窄屏查询）；两条查询 ≤900px 都生效，窄屏的 .app 列数行数盖住这里的。
   / Rejected in #1298's review: once the strip stopped shrinking at flex:1 0 auto, 901–1000px couldn't fit the
   strip plus the action group on one line — squeezing the note to 0 wasn't enough and the buttons widened the
   whole page (4px of overflow at 960px, 63px at 901px). The ≤900px top-bar wrap strategy extends up to
   ≤1100px: the top bar goes multi-line with its height freed (.app's top-bar row drops the 44px for auto), the
   strip gets its own row and can still wrap inside it, so the badges always stay whole and unclipped;
   #notify-denied wraps again and undoes the wide-screen ellipsis truncation (the single line belongs to screens
   wider than 1100px). The breakpoint sits at 1100 rather than the ~964px where one line barely fits: badge
   text grows with the data (usernames and lift times inside the limits badge) and the margin has to absorb
   that. The page body (left nav, two-column grids) still only degrades at ≤900px (the narrow query below);
   both queries apply at ≤900px, where the narrow one overrides .app's column and row counts. */
@media (max-width: 1100px) {
  .app { grid-template-rows:auto 1fr; }
  .topbar { flex-wrap:wrap; height:auto; padding:8px 12px; gap:8px; }
  .status-strip { order:3; flex-basis:100%; flex-wrap:wrap; overflow:visible; }
  .brand { width:auto; }
  /* 顶栏按钮组放不下能换行：英文三个按钮合起来比 390px 宽，不换行会把整页撑到 394px（#1289 验收发现）。
     / The top bar's action group wraps when out of room: the three English buttons together are wider than
     390px and would otherwise push the page to 394px (found in #1289's check). */
  .top-actions { flex-wrap:wrap; min-width:0; }
  #notify-denied { white-space:normal; overflow:visible; text-overflow:clip; }
  /* 趋势页五张指标卡在 901–1100px 退三列（#1320）：五列每列约 130px，英文卡题「Issues needing a human」
     与环比「vs previous 30 days」都要折三四行、卡被撑得高低不齐；三列两行排得开也读得清。≤900px 的单列
     在下面的窄屏查询里。 / The trends page's five metric cards drop to three columns at 901–1100px (#1320):
     five columns give each about 130px, where the English labels ("Issues needing a human") and deltas ("vs
     previous 30 days") wrap three or four lines deep and the cards end up unevenly tall; three columns in two
     rows fit and read fine. The single column at ≤900px lives in the narrow query below. */
  .kpis { grid-template-columns:repeat(3, minmax(0, 1fr)); }
}

/* ---------- 窄屏（§6：≤900px 退化为单列，导航变顶部横向滚动） / Narrow screens (§6: single column at ≤900px,
   the nav becomes a horizontal scroller) ---------- */
/* 顶栏的换行规则在上面 ≤1100px 的查询里（≤900px 也生效）；这里只管页面主体：单列、行数三段（导航条插在
   顶栏和主区之间），.app 的列数与行数盖住中间宽度查询的。
   / The top bar's wrap rules live in the ≤1100px query above (they apply at ≤900px too); this block only covers
   the page body: single column with three row bands (the nav bar between the top bar and the main area), .app's
   column and row counts overriding the mid-width query's. */
@media (max-width: 900px) {
  .app { grid-template-columns:1fr; grid-template-rows:auto auto 1fr; }
  .nav { flex-direction:row; overflow-x:auto; padding:6px 8px; border-right:0; border-bottom:1px solid var(--border); }
  .nav a { white-space:nowrap; }
  .nav a[aria-current="page"] { box-shadow:inset 0 -2px 0 var(--fg); }
  main { padding:12px; }
  /* minmax(0,1fr) 而不是 1fr：裸 1fr 的最小值是内容宽，总览运行表会把这一列连同整页撑宽，.table-scroll
     反而不滚（#1284 验收发现）。 / minmax(0,1fr) rather than 1fr: a bare 1fr's minimum is its content width, so
     the overview's runs table widened the column and the page while .table-scroll never scrolled (found in
     #1284's check). */
  .grid-2 { grid-template-columns:minmax(0,1fr); }
  /* 趋势页五张指标卡窄屏退单列（§6）。 / The trends page's five metric cards fall back to a single column on
     narrow screens (§6). */
  .kpis { grid-template-columns:1fr; }
  /* 运行环境页的槽位格子窄屏退单列（§6，#1113）。 / The infra page's slot cells fall back to a single column on
     narrow screens (§6, #1113). */
  .card ul.slots { grid-template-columns:1fr; }
  /* 看板页窄屏（#1303 粗适配、#1306 收尾）：五列退单列、四统计退两列；类型标签（.board-tag）放开换行——
     宽屏的 nowrap 在 390 宽下会让长标签撑破卡片。 / The board page on narrow screens (#1303 coarse, #1306
     finished): the five columns fall back to one and the four counters to two; the type tags (.board-tag) wrap
     again — the wide-screen nowrap would let a long tag burst its card at 390. */
  .board-cols { grid-template-columns:1fr; }
  .board-stats { grid-template-columns:repeat(2, minmax(0,1fr)); }
  .board-tag { white-space:normal; overflow-wrap:anywhere; }
  /* #1343：展开的忙碌位置窄屏占满一行（位置条是可换行的 flex，flex-basis:100% 独占一行），日志 pre 拿得到
     容器宽。 / #1343: an expanded busy slot takes the whole row on narrow screens (the bar is a wrapping flex,
     flex-basis:100% claims one), giving the log pre the container's width. */
  .board-slots .board-slot[open] { flex-basis:100%; }
  /* #1346 / #1374：窄屏环只缩到 44px（CSS width 盖过 SVG 的 width 属性，viewBox 不变、整环按 44/48 等比缩、弧长
     比例不变），提示词行高跟着对齐；viewBox 的缩放会连带把环里的字缩到 11px，所以字号按同一比例补回
     （12px × 48 / 44），屏幕上仍是 12px。 / #1346 / #1374: narrow screens shrink the ring only to 44px (the
     CSS width overrides the SVG width attribute, the viewBox holds and the whole ring scales by 44/48, the arc
     ratio unchanged), the hint's line height follows; the viewBox scaling would drag the in-ring text down to
     11px, so the font scales back up by the same ratio (12px × 48 / 44) — still 12px on screen. */
  .board-slots .board-ring-disc svg { width:44px; height:44px; }
  .board-slots .board-slot-hint { line-height:44px; }
  .board-slots .board-ring-text { font-size:calc(12px * 48 / 44); }
  /* #1344：窄屏取消列内卡片区限高——列改纵向堆叠后每列全额展开，页面自然滚。 / #1344: narrow screens lift
     the card-area height cap — columns stack vertically and each expands in full, the page scrolls naturally. */
  .board-cards { max-height:none; overflow:visible; }
  /* 工厂页窄屏（#1322）：五合计退两列、卡片退单列（260px 最小宽在 390 宽下只放一列，卡内路径与命令靠
     overflow-wrap:anywhere 逐字符换行，不再撑破）。 / The factory page on narrow screens (#1322): the five
     totals drop to two columns and the cards to a single one (a 260px minimum fits only one column at 390, and
     paths / commands wrap character by character on overflow-wrap:anywhere instead of bursting). */
  .fc-stats { grid-template-columns:repeat(2, minmax(0,1fr)); }
  .fc-cards { grid-template-columns:1fr; }
  /* 收件箱行退化为四段（§6：徽章 / 一句话 / 等待与超时 / 整宽主按钮），⋯ 按钮浮在右上角。 / Inbox rows fall
     back to four stacks (§6: badge / sentence / wait and overdue / a full-width primary button), the ⋯ button
     floating at the top right. */
  .inbox-row { grid-template-columns:8px minmax(0,1fr) 28px; grid-template-areas:"dot what more" "dot badge badge" "dot wait wait" "dot act act"; row-gap:6px; }
  .ib-dot { grid-area:dot; align-self:start; margin-top:6px; }
  .ib-badge { grid-area:badge; }
  .ib-main { grid-area:what; white-space:normal; }
  .ib-wait { grid-area:wait; }
  .ib-act { grid-area:act; }
  .ib-act .ib-primary { width:100%; justify-content:center; }
  .ib-more { grid-area:more; }
  /* 窄屏不横向溢出（#1284）：趋势页两张 SVG 图随容器宽度缩放（width 属性保留，CSS max-width 盖过它、
     height:auto 按 viewBox 等比缩）；运行表的阶段 / 已用时长格不折行；运行表、议题运行表、推送目标表由各自
     的 .table-scroll 容器横向滚动，整页不再撑宽（#notify-denied 的放开换行在上面 ≤1100px 的查询里）。
     / No horizontal overflow on narrow screens (#1284): the trends page's two SVG figures scale with their
     container (the width attribute stays, CSS max-width overrides it and height:auto keeps the viewBox's
     ratio); the runs table's phase / elapsed cells never fold onto two lines; the running, issue-runs and
     notify tables scroll inside their own .table-scroll wrappers instead of widening the page (#notify-denied
     returns to wrapping in the ≤1100px query above). */
  .trend-chart, .stack-bar { max-width:100%; height:auto; }
  td.cell-nowrap { white-space:nowrap; }
}
`;
}
