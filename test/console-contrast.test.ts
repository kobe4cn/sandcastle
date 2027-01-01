// 控制台 token 对比度（#1029 深色、#1077 浅色）：从 page-style.ts 源码解析两份深色 token 块和浅色 :root 块，
// 锁三件事——深色两份完全一致（没有预处理，深色要写两遍）；深色按 §9：非文字 token 对 --surface / --bg
// ≥ 3:1（WCAG 1.4.11）、文字 token ≥ 4.5:1；浅色文字 token（含表头的 --muted 对 --surface-2）≥ 4.5:1，
// 而 --border 是纯装饰分隔线（§8/§9 口径），浅色不按非文字 3:1 锁。#1344 起另有两条：type-* 五个类型圆点
// 底色进非文字清单；--action / --warn / --running / --ok 四个语义色被看板统计与状态行当文字用，浅深两套都
// 加按文字 4.5:1 的锁。#1423 再加两条：琥珀横幅（数据过期、项目警告）的正文画在它自己的淡琥珀底上（--warn
// 混 --surface 的 color-mix），浅色文字 token --warn-text 对这块底 ≥ 4.5:1，深色两份块都把 --warn-text 指回
// --warn、配色不变。#1428 的收件箱「提醒」徽章和写操作确认弹窗的后果说明同理（文字同样用 --warn-text），各对自己
// 规则里的淡琥珀底算。#1431 起不再一处一处补：文件末尾的扫描把 page-style.ts 里所有「状态色文字 + 同色淡底」的规则
// （外加一张显式组合表——淡底在外层元素、文字在内层元素的两组）找出来，浅色、两份深色都按 4.5:1 锁，带状态色淡底的
// 规则新增时没管到文字就红。比值按 WCAG 相对亮度公式算，失败时在断言消息里写 token 名和比值。
// The console's token contrast (#1029 dark, #1077 light): parse the two dark token blocks and the light :root
// block out of the page-style.ts source and lock three things — the two dark blocks are identical (no
// preprocessing, so dark is written twice); dark per §9: non-text tokens ≥ 3:1 against --surface / --bg
// (WCAG 1.4.11) and text tokens ≥ 4.5:1; light text tokens (including the table header's --muted against
// --surface-2) ≥ 4.5:1, while --border is a purely decorative separator (§8/§9 wording) so light locks no
// non-text 3:1. Since #1344 two more locks apply: the five type-* dot backgrounds join the non-text list, and
// --action / --warn / --running / --ok — used as text by the board counters and status lines — get a text-ratio
// 4.5:1 lock in both themes. #1423 adds two more: the amber banners (stale data, project warnings) draw their
// text on their own pale amber background (a color-mix of --warn into --surface) — in light the text token
// --warn-text must reach 4.5:1 against it, and in dark both blocks point --warn-text back at --warn so the
// colors stay. #1428's inbox "reminder" badge and the write dialogs' consequence note follow suit (their text
// is --warn-text too), each computed against the pale amber ground in its own rule. Since #1431 the patching stops
// being one spot at a time: the scan at the end of this file finds every "status-color text on a pale ground of
// the same color" rule in page-style.ts (plus an explicit table for the two pairs where the ground is on an outer
// element and the text on an inner one) and locks them at 4.5:1 in light and both darks, going red whenever a
// status-tinted ground is added without its text being seen to. Ratios follow the WCAG relative-luminance
// formula; assertion messages name the token and the ratio.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = readFileSync(new URL("../src/console/page-style.ts", import.meta.url), "utf8");

/** 从一段 CSS 里抽 `--name:#RRGGBB` 成表（hex 归一成大写）。 / Pull `--name:#RRGGBB` pairs from a CSS chunk
    into a table (hex normalized to upper case). */
function tokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*#([0-9A-Fa-f]{6})\b/g)) out[m[1]] = m[2].toUpperCase();
  return out;
}

const manualBlock = SRC.match(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "";
const mediaBlock = SRC.match(/:root:not\(\[data-theme="light"\]\)\s*\{([^}]*)\}/)?.[1] ?? "";
const manual = tokens(manualBlock);
const media = tokens(mediaBlock);

/** sRGB 通道转线性值。 / An sRGB channel to its linear value. */
const linear = (v: number): number => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

/** hex 的 WCAG 相对亮度。 / A hex color's WCAG relative luminance. */
const luminance = (hex: string): number => {
  const n = hex.replace("#", "");
  return (
    0.2126 * linear(parseInt(n.slice(0, 2), 16)) +
    0.7152 * linear(parseInt(n.slice(2, 4), 16)) +
    0.0722 * linear(parseInt(n.slice(4, 6), 16))
  );
};

/** WCAG 对比度：亮者作分子。 / WCAG contrast ratio: the lighter one on top. */
const contrast = (a: string, b: string): number => {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

/** hex 的三个通道（带不带前导 # 都行：tokens() 存的值不带）。 / A hex color's three channels (with or without
 * the leading # — tokens() stores them without). */
const channels = (hex: string): number[] => {
  const n = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16));
};

/** `color-mix(in srgb, A p%, B)` 的结果（#1423）：两边都不透明时就是 gamma 编码的通道值逐个线性插值，和浏览器
 * 同口径；这里四舍五入回整数通道，误差不到半个通道，远小于 4.5 这条线上留的余量。 / The result of
 * `color-mix(in srgb, A p%, B)` (#1423): with both sides opaque it's a per-channel linear interpolation of the
 * gamma-encoded channels, the same arithmetic the browser does; rounding back to whole channels here is under
 * half a channel of error, far below the margin kept above 4.5.
 */
function mix(a: string, pct: number, b: string): string {
  const [ca, cb] = [channels(a), channels(b)];
  return `#${ca.map((v, i) => Math.round(v * pct + cb[i] * (1 - pct)).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}

/** `color-mix(in srgb,var(--x) N%,var(--y))` 里的两个 token 名和比例（小数）；不是这个写法回 undefined。 /
 * The two token names and the ratio (a fraction) in `color-mix(in srgb,var(--x) N%,var(--y))`; undefined when
 * it isn't written that way. */
function colorMix(decl: string): { from: string; pct: number; to: string } | undefined {
  const m = decl.match(/color-mix\(in srgb,\s*var\(--([a-z0-9-]+)\)\s+([\d.]+)%,\s*var\(--([a-z0-9-]+)\)\s*\)/);
  return m ? { from: m[1], pct: Number(m[2]) / 100, to: m[3] } : undefined;
}

/** 琥珀横幅（数据过期、项目警告）共用的那条配色规则（#1423）：正文画在规则自己的淡琥珀底上，底色的两个 token
 * 和比例从这里取，不在测试里写死。 / The amber banners' (stale data, project warnings) one shared color rule
 * (#1423): the text sits on the rule's own pale amber background, and the background's two tokens and ratio are
 * read from here rather than hard-coded in a test. */
const AMBER_RULE = SRC.match(/\.banner-stale, \.banner-warn \{([^}]*)\}/)?.[1] ?? "";
/** 收件箱「提醒」徽章的规则（#1428）。 / The inbox "reminder" badge's rule (#1428). */
const BADGE_REM_RULE = SRC.match(/\.ib-badge-rem \{([^}]*)\}/)?.[1] ?? "";
/** 写操作确认弹窗里后果说明的规则（#1428）。 / The write dialogs' consequence note rule (#1428). */
const DC_CONS_RULE = SRC.match(/\.dc-cons \{([^}]*)\}/)?.[1] ?? "";
/** #1428 的两条规则：和琥珀横幅同病——文字画在淡琥珀底上，文字色改用 --warn-text。 / #1428's two rules: they
    share the amber banners' condition — text on a pale amber ground — and move their text color to --warn-text. */
const AMBER_TEXT_RULES = [
  ["收件箱「提醒」徽章 / the inbox reminder badge .ib-badge-rem", BADGE_REM_RULE],
  ["写操作确认弹窗的后果说明 / the write dialogs' consequence note .dc-cons", DC_CONS_RULE],
] as const;

/** 某一套主题的 token 表下，一条规则的底色：底色的 color-mix 从规则自己身上取，取不到就报错——算的必须就是页面上
 * 画的那块底。 / A rule's background under one theme's token table: the background's color-mix is read from the
 * rule itself and is an error when it can't be — what gets computed must be the background actually painted. */
const ruleBackground = (rule: string, theme: Record<string, string>): string => {
  const bg = colorMix(rule.match(/background:\s*([^;]+);/)?.[1] ?? "");
  if (!bg) throw new Error("规则的背景不是 color-mix(in srgb,var(--x) N%,var(--y)) 的写法 / the rule's background isn't written as color-mix(in srgb,var(--x) N%,var(--y))");
  return mix(theme[bg.from], bg.pct, theme[bg.to]);
};

/** §9 的非文字 / 文字 token 清单。type-* 是 #1344 的看板类型圆点底色（非文字）。 / §9's non-text and text
    token lists. type-* are #1344's board type-dot backgrounds (non-text). */
const NON_TEXT = ["border", "border-strong", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "action", "warn", "running", "ok", "idle", "focus", "type-bug", "type-feature", "type-design", "type-perf", "type-other"] as const;
const TEXT = ["fg", "muted"] as const;
/** #1344 把这四个语义色同时当文字用（顶部统计数字、CI 与增删行），要按文字 4.5:1 锁。 / #1344 also uses
    these four semantic colors as text (the top counters, the CI and +/− lines), so they lock at 4.5:1 as text. */
const SEM_TEXT = ["action", "warn", "running", "ok"] as const;

describe("consoleStyle 深色 token 对比度", () => {
  it("两份深色 token 块完全一致 / the two dark token blocks are identical", () => {
    expect(Object.keys(manual).length).toBeGreaterThan(10);
    expect(Object.keys(media).length).toBeGreaterThan(10);
    expect(media).toEqual(manual);
  });

  it("深色非文字 token 对 --surface 和 --bg 的对比度 ≥ 3:1 / dark non-text tokens contrast ≥ 3:1 against --surface and --bg", () => {
    const surface = manual["surface"];
    const bg = manual["bg"];
    expect(surface).toBeTruthy();
    expect(bg).toBeTruthy();
    for (const name of NON_TEXT) {
      const hex = manual[name];
      expect(hex, `缺 token / missing token: --${name}`).toBeTruthy();
      expect(contrast(hex, surface), `--${name} ${hex} 对 / vs --surface ${surface}: ${contrast(hex, surface).toFixed(2)}:1`).toBeGreaterThanOrEqual(3);
      expect(contrast(hex, bg), `--${name} ${hex} 对 / vs --bg ${bg}: ${contrast(hex, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(3);
    }
  });

  it("深色文字 token 对 --surface 和 --bg 的对比度 ≥ 4.5:1 / dark text tokens contrast ≥ 4.5:1 against --surface and --bg", () => {
    const surface = manual["surface"];
    const bg = manual["bg"];
    for (const name of TEXT) {
      const hex = manual[name];
      expect(hex, `缺 token / missing token: --${name}`).toBeTruthy();
      expect(contrast(hex, surface), `--${name} ${hex} 对 / vs --surface ${surface}: ${contrast(hex, surface).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(hex, bg), `--${name} ${hex} 对 / vs --bg ${bg}: ${contrast(hex, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });

  // #1344：统计数字（.board-stat-* 画在页面 --bg 上）与状态行（.board-st-* / .board-add / .board-del 画在
  // 卡片 --surface 上）把 --action / --warn / --running / --ok 四个语义色当文字用，深色按 §9 的文字口径锁。
  // #1344: the counters (.board-stat-* on the page's --bg) and status lines (.board-st-* / .board-add /
  // .board-del on the card's --surface) use --action / --warn / --running / --ok as text, so dark locks them
  // under §9's text ratio.
  it("深色语义色当文字时对 --surface 和 --bg 的对比度 ≥ 4.5:1 / dark semantic colors as text contrast ≥ 4.5:1 against --surface and --bg", () => {
    const surface = manual["surface"];
    const bg = manual["bg"];
    for (const name of SEM_TEXT) {
      const hex = manual[name];
      expect(hex, `缺 token / missing token: --${name}`).toBeTruthy();
      expect(contrast(hex, surface), `--${name} ${hex} 对 / vs --surface ${surface}: ${contrast(hex, surface).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(hex, bg), `--${name} ${hex} 对 / vs --bg ${bg}: ${contrast(hex, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });

  // 危险按钮的文字画在 --action 上，表头 / kbd / 输入框等文字画在 --surface-2 上（page-style.ts 的 th、kbd、
  // #cmdk-input），这两组底色是 --surface / --bg 之外的文字底，§9 的 4.5:1 也要对它们成立。
  // The danger button draws its text on --action, and table headers / kbd / inputs draw text on --surface-2 (th,
  // kbd, #cmdk-input in page-style.ts); these two are text backgrounds besides --surface / --bg, so §9's 4.5:1
  // must hold against them too.
  it("深色按钮文字 --on-action 对 --action 的对比度 ≥ 4.5:1 / dark button text --on-action contrasts ≥ 4.5:1 against --action", () => {
    const onAction = manual["on-action"];
    const action = manual["action"];
    expect(onAction, "缺 token / missing token: --on-action").toBeTruthy();
    expect(action, "缺 token / missing token: --action").toBeTruthy();
    expect(
      contrast(onAction, action),
      `--on-action ${onAction} 对 / vs --action ${action}: ${contrast(onAction, action).toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("深色文字 token 对 --surface-2 的对比度 ≥ 4.5:1 / dark text tokens contrast ≥ 4.5:1 against --surface-2", () => {
    const surface2 = manual["surface-2"];
    expect(surface2, "缺 token / missing token: --surface-2").toBeTruthy();
    for (const name of TEXT) {
      const hex = manual[name];
      expect(hex, `缺 token / missing token: --${name}`).toBeTruthy();
      expect(
        contrast(hex, surface2),
        `--${name} ${hex} 对 / vs --surface-2 ${surface2}: ${contrast(hex, surface2).toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  // #1423：深色横幅配色不变。两份深色块都把 --warn-text 直接指回 --warn——不写这一行会继承浅色块的混色值，深色
  // 就跟着变；--warn 对同一块淡琥珀底本来就够。tokens() 只收 hex，所以这条按原文查。
  // #1423: the dark banner colors stay. Both dark blocks point --warn-text straight back at --warn — left out,
  // they would inherit the light block's mixed value and dark would change with it; --warn already clears the
  // bar on the same pale amber background. tokens() only collects hex, so this one checks the raw text.
  it("深色琥珀横幅配色不变：两份深色块的 --warn-text 都是 --warn，对横幅混色底的对比度 ≥ 4.5:1 / dark amber banner colors are unchanged: both dark blocks set --warn-text to --warn, which contrasts ≥ 4.5:1 against the banner's mixed background", () => {
    for (const [name, block] of [["手动钉成深色的块 / the manual dark block", manualBlock], ["跟随系统的深色块 / the system-following dark block", mediaBlock]] as const) {
      expect(block, name).toContain("--warn-text:var(--warn);");
    }
    const bg = ruleBackground(AMBER_RULE, manual);
    expect(contrast(manual["warn"], bg), `--warn ${manual["warn"]} 对 / vs banner background ${bg}: ${contrast(manual["warn"], bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(manual["warn"], manual["surface-2"]), `--warn ${manual["warn"]} 对 / vs --surface-2 ${manual["surface-2"]}: ${contrast(manual["warn"], manual["surface-2"]).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  });

  // #1428：收件箱「提醒」徽章和写操作确认弹窗的后果说明深色外观不变——文字从 --warn 换成 --warn-text，而两份深色块
  // 都把 --warn-text 指回 --warn，画出来的还是原来那个 --warn；底色、边框没动，--warn 对各自的淡琥珀底本来就够。
  // 底色从各条规则自己身上取，不在测试里并成一份。
  // #1428: in dark the inbox "reminder" badge and the write dialogs' consequence note look the same as before —
  // the text goes from --warn to --warn-text, and both dark blocks point --warn-text straight back at --warn, so
  // what gets painted is still the old --warn; the ground and the border are untouched, and --warn already
  // clears the bar on each pale amber ground. Each ground is read from its own rule, not merged into one here.
  it("深色收件箱「提醒」徽章与写操作后果说明配色不变：文字仍画成 --warn，对各自淡琥珀底的对比度 ≥ 4.5:1 / dark inbox reminder badge and consequence note are unchanged: the text still paints as --warn, contrasting ≥ 4.5:1 against their own pale amber grounds", () => {
    for (const [name, block] of [["手动钉成深色的块 / the manual dark block", manualBlock], ["跟随系统的深色块 / the system-following dark block", mediaBlock]] as const) {
      expect(block, name).toContain("--warn-text:var(--warn);");
    }
    for (const [name, rule] of AMBER_TEXT_RULES) {
      expect(rule, name).toContain("color:var(--warn-text);");
      const bg = ruleBackground(rule, manual);
      expect(contrast(manual["warn"], bg), `${name}: --warn ${manual["warn"]} 对 / vs background ${bg}: ${contrast(manual["warn"], bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// 浅色只有一份 :root 块：正则要求 :root 后紧跟空白和花括号，:root[data-theme="dark"] 与
// :root:not([data-theme="light"]) 这两个深色块匹配不上。浅色不锁非文字 3:1——--border 对 --surface
// 1.23:1、对 --surface-2 1.13:1，是纯装饰分隔线（docs/design/console.md §8/§9 的口径），锁了就和
// 「浅色边框不改」的决定冲突。
// Light has a single :root block: the regex requires ":root" followed by whitespace and a brace, so the two
// dark blocks (:root[data-theme="dark"] and :root:not([data-theme="light"])) don't match. Light locks no
// non-text 3:1 — --border is 1.23:1 against --surface and 1.13:1 against --surface-2, a purely decorative
// separator (docs/design/console.md §8/§9 wording); locking it would contradict the "light borders stay" decision.
const lightBlock = SRC.match(/:root\s*\{([^}]*)\}/)?.[1] ?? "";
const light = tokens(lightBlock);

/** 某一套主题下一个文字 token 画出来的色值：hex 的 token 查表（tokens() 只收 hex）；派生的 -text token 只看它在这一块
 * 里的写法——color-mix 就按比例混出来（两个 token 名和比例都从块里取，不在测试里写死），var(--y) 就跟着指过去；别的写法、
 * 或者这一块根本没定义（深色两份块不写自己的 -text 行会继承浅色块的混色值，深色外观跟着变）都报错。 / The color a
 * text token paints under one theme: a hex token comes off the table (tokens() only collects hex); a derived -text
 * token is read from its own block alone — a color-mix is mixed at its own ratio (both token names and the ratio come
 * from the block, never hard-coded here), a var(--y) is followed; anything else, or no definition in this block at
 * all (a dark block that omits its own -text line inherits the light block's mixed value and dark changes with
 * it), is an error. */
function textColor(block: string, theme: Record<string, string>, token: string): string {
  const hex = theme[token];
  if (hex) return hex;
  const value = block.match(new RegExp(`--${token}:\\s*([^;]+);`))?.[1] ?? "";
  const mixed = colorMix(value);
  if (mixed) return mix(textColor(block, theme, mixed.from), mixed.pct, textColor(block, theme, mixed.to));
  const ref = value.match(/^var\(--([a-z0-9-]+)\)$/);
  if (ref) return textColor(block, theme, ref[1]);
  throw new Error(`--${token} 在这一块里没有能算出色值的定义（只认 hex、color-mix、var(--y)；深色两份块都要写自己的 -text 行） / --${token} has no color-resolving definition in this block (hex, color-mix or var(--y) only; each dark block needs its own -text line)`);
}

describe("consoleStyle 浅色 token 对比度", () => {
  it("浅色文字 token 对 --surface 和 --bg 的对比度 ≥ 4.5:1 / light text tokens contrast ≥ 4.5:1 against --surface and --bg", () => {
    const surface = light["surface"];
    const bg = light["bg"];
    expect(surface).toBeTruthy();
    expect(bg).toBeTruthy();
    for (const name of TEXT) {
      const hex = light[name];
      expect(hex, `缺 token / missing token: --${name}`).toBeTruthy();
      expect(contrast(hex, surface), `--${name} ${hex} 对 / vs --surface ${surface}: ${contrast(hex, surface).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(hex, bg), `--${name} ${hex} 对 / vs --bg ${bg}: ${contrast(hex, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });

  // 危险按钮的文字浅色同样画在 --action 上，口径与深色那条一致。 / Light danger buttons likewise draw
  // their text on --action; same wording as the dark case.
  it("浅色按钮文字 --on-action 对 --action 的对比度 ≥ 4.5:1 / light button text --on-action contrasts ≥ 4.5:1 against --action", () => {
    const onAction = light["on-action"];
    const action = light["action"];
    expect(onAction, "缺 token / missing token: --on-action").toBeTruthy();
    expect(action, "缺 token / missing token: --action").toBeTruthy();
    expect(
      contrast(onAction, action),
      `--on-action ${onAction} 对 / vs --action ${action}: ${contrast(onAction, action).toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(4.5);
  });

  // #1344：浅色统计数字画在页面 --bg 上、状态行画在卡片 --surface 上，四个语义色当文字用，按文字 4.5:1
  // 锁（最紧的是 --action 对 --bg 4.62:1）。 / #1344: light counters draw on the page's --bg and status lines
  // on the card's --surface; the four semantic colors act as text here, locked at 4.5:1 (tightest is --action
  // against --bg at 4.62:1).
  it("浅色语义色当文字时对 --surface 和 --bg 的对比度 ≥ 4.5:1 / light semantic colors as text contrast ≥ 4.5:1 against --surface and --bg", () => {
    const surface = light["surface"];
    const bg = light["bg"];
    for (const name of SEM_TEXT) {
      const hex = light[name];
      expect(hex, `缺 token / missing token: --${name}`).toBeTruthy();
      expect(contrast(hex, surface), `--${name} ${hex} 对 / vs --surface ${surface}: ${contrast(hex, surface).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(hex, bg), `--${name} ${hex} 对 / vs --bg ${bg}: ${contrast(hex, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });

  // 表头 / kbd / 输入框浅色的文字底也是 --surface-2（page-style.ts 的 th、kbd、#cmdk-input），#1077
  // 修的就是表头 --muted 对 --surface-2 只有 4.34:1 这一处。
  // Table headers / kbd / inputs draw light text on --surface-2 too (th, kbd, #cmdk-input in page-style.ts);
  // #1077 fixes exactly the table header's --muted at 4.34:1 against --surface-2.
  it("浅色文字 token 对 --surface-2 的对比度 ≥ 4.5:1 / light text tokens contrast ≥ 4.5:1 against --surface-2", () => {
    const surface2 = light["surface-2"];
    expect(surface2, "缺 token / missing token: --surface-2").toBeTruthy();
    for (const name of TEXT) {
      const hex = light[name];
      expect(hex, `缺 token / missing token: --${name}`).toBeTruthy();
      expect(
        contrast(hex, surface2),
        `--${name} ${hex} 对 / vs --surface-2 ${surface2}: ${contrast(hex, surface2).toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  // #1423：琥珀横幅（数据过期、项目警告）的正文画在「--warn 混 --surface」的淡琥珀底上，浅色 --warn 直接当文字
  // 只有 4.39:1，所以文字改用 --warn-text（--warn 往 --fg 调深）。两边的 token 名和比例都从源码里取：改了
  // 混色比例这条测试跟着重算，掉到 4.5 以下就红。横幅里的 code 继承文字色、画在 --surface-2 上，一并锁。
  // #1423: the amber banners (stale data, project warnings) draw their text on a pale amber background (--warn
  // mixed into --surface); light --warn as text is only 4.39:1 there, so the text moves to --warn-text (--warn
  // darkened toward --fg). Both token names and ratios come from the source: change a ratio and this test
  // recomputes, going red under 4.5. The banner's code inherits the text color on --surface-2 and is locked too.
  it("浅色琥珀横幅正文 --warn-text 对横幅混色底的对比度 ≥ 4.5:1 / light amber banner text --warn-text contrasts ≥ 4.5:1 against the banner's mixed background", () => {
    // 算的得是规则实际画的颜色：正文用 --warn-text，底色是规则自己的 color-mix。 / What gets computed must be
    // what the rule paints: the text is --warn-text, the background the rule's own color-mix.
    expect(AMBER_RULE).toContain("color:var(--warn-text);");
    const text = textColor(lightBlock, light, "warn-text");
    const bg = ruleBackground(AMBER_RULE, light);
    expect(contrast(text, bg), `--warn-text ${text} 对 / vs banner background ${bg}: ${contrast(text, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(text, light["surface-2"]), `--warn-text ${text} 对 / vs --surface-2 ${light["surface-2"]}: ${contrast(text, light["surface-2"]).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
  });

  // #1428：收件箱「提醒」徽章（.ib-badge-rem）和写操作确认弹窗的后果说明（.dc-cons）与琥珀横幅同病——文字画在
  // 「--warn 混 --surface」的淡琥珀底上，浅色 --warn 直接当文字只有 4.39:1，所以文字同样改用 --warn-text。底色的
  // token 名和比例从各条规则自己身上取（两处写法一样也不在测试里并成一份）：改了混色比例这条测试跟着重算，掉到
  // 4.5 以下就红。两处里面没有画在 --surface-2 上的 code，不像横幅那样另锁 --surface-2。
  // #1428: the inbox "reminder" badge (.ib-badge-rem) and the write dialogs' consequence note (.dc-cons) share
  // the amber banners' condition — text on a pale amber ground (--warn mixed into --surface) where light --warn
  // as text is only 4.39:1, so the text likewise moves to --warn-text. Each ground's token names and ratio are
  // read from its own rule (the two are written alike but are not merged into one in the test): change a ratio
  // and this test recomputes, going red under 4.5. Neither holds code on --surface-2, so unlike the banner there
  // is no extra --surface-2 lock.
  it("浅色收件箱「提醒」徽章与写操作后果说明的文字是 --warn-text，对各自淡琥珀底的对比度 ≥ 4.5:1 / light inbox reminder badge and write-dialog consequence note draw their text in --warn-text, contrasting ≥ 4.5:1 against their own pale amber grounds", () => {
    const text = textColor(lightBlock, light, "warn-text");
    for (const [name, rule] of AMBER_TEXT_RULES) {
      expect(rule, name).toContain("color:var(--warn-text);");
      const bg = ruleBackground(rule, light);
      expect(contrast(text, bg), `${name}: --warn-text ${text} 对 / vs background ${bg}: ${contrast(text, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// #1431：状态色文字 + 同色淡底的扫描。#1423、#1428 各修各的那几处琥珀文字，后面又冒出工厂页的 .fc-unreg / .fc-part——
// 不再一处一处补：把 page-style.ts 的单行规则全扫一遍，文字色是状态色（或它的 -text 派生）、底是同一状态色按百分比混
// --surface / --bg 的，连同「淡底在外层元素、文字在内层元素」的那两组（显式组合表，不从 DOM 推断），浅色、两份深色都
// 按 4.5:1 算一遍；12px 的小字（徽章、小标）同样按 4.5:1，不用大字的 3:1。浅色状态色直接当文字画在同色淡底上都不到
// 4.5:1（红 4.13、琥珀 4.39、绿 4.38），所以浅色用往 --fg 调深的 -text token，深色把它原样指回状态色、配色不变。
// 比例（-text 的 85%、底的 10% / 14%）都从源码里取，不写死在测试里。
// #1431: the "status-color text on a pale ground of the same color" scan. #1423 and #1428 each fixed their own
// amber spots, and then the factory page's .fc-unreg / .fc-part turned up — so the patching stops: every
// single-line rule in page-style.ts is scanned, and those whose text color is a status color (or its derived -text
// token) sitting on a ground of the same status color mixed by a percentage into --surface / --bg — together with
// the two pairs whose ground is on an outer element and the text on an inner one (an explicit table, nothing
// inferred from the DOM) — are computed at 4.5:1 in light and both darks; 12px small text (badges, tags) is held
// to the same 4.5:1 with no large-text 3:1. In light a status color used directly as text on its own pale ground
// always falls short (red 4.13, amber 4.39, green 4.38), so light uses the -text tokens darkened toward --fg and
// dark points them straight back at the status colors, colors unchanged. The ratios (85% for -text, 10% / 14% for
// the grounds) are read from the source, never hard-coded in the test.

/** page-style.ts 里的状态色：文字和淡底都从这五个里取（样式表里没有 --err / --accent）。 / The status colors in
 * page-style.ts: both text and pale grounds come from these five (the sheet has no --err / --accent). */
const STATUS: readonly string[] = ["action", "warn", "running", "ok", "idle"];
/** 带状态色淡底、但上面不直接画状态色文字的规则（扫描只看规则自己的文字色，跨元素的继承靠组合表）：看板的卡住列、
 * 已合并列——列头是前景色的列名和画在 --surface-2 小圆片上的 muted 数字，卡片自带 --surface 底。再添这样的淡底规则
 * 要在这里登记，否则「都有着落」那条会红。 / Rules with a pale status ground but no status-color text painted
 * directly on them (the scan reads only a rule's own text color; inheritance across elements goes through the combo
 * table): the board's stuck and merged columns — the column head is an --fg name and a --muted count on a
 * --surface-2 pill, and the cards carry their own --surface ground. Register any new ground of this kind here or the
 * "every ground is accounted for" case goes red. */
const TINTED_NO_STATUS_TEXT = [".board-col-stuck", ".board-col-merged"];

interface Rule {
  selector: string;
  decls: string;
}

/** 去掉注释的样式源码里的全部单行规则 `选择器 { 声明 }`：行首缩进（媒体查询里嵌套的规则）不算进选择器；跨行的只有
 * token 块、媒体查询和关键帧。 / Every single-line rule `selector { declarations }` in the comment-stripped
 * stylesheet: leading indentation (rules nested in a media query) stays out of the selector; the only multi-line
 * blocks are token blocks, media queries and keyframes. */
function lineRules(): Rule[] {
  const css = SRC.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...css.matchAll(/^[ \t]*([^\s{};@/][^{}\n]*?)[ \t]*\{([^{}\n]*)\}[ \t]*$/gm)].map((m) => ({ selector: m[1], decls: m[2] }));
}

/** 一条规则里某个属性的值：按分号拆声明，`border-color` 不会被当成 `color`。 / One property's value in a rule:
 * declarations are split on semicolons, so `border-color` never passes for `color`. */
const prop = (rule: Rule, name: string): string | undefined =>
  rule.decls.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name}:`))?.slice(name.length + 1);

/** 某一套主题里一个 token 的 hex；表里没有就报错。 / A token's hex under one theme; an error when the table lacks it. */
const hexOf = (theme: Record<string, string>, name: string): string => {
  const hex = theme[name];
  if (!hex) throw new Error(`缺 token / missing token: --${name}`);
  return hex;
};

/** 规则里当文字用的状态色 token：`color:var(--x)` 或派生的 `color:var(--x-text)`，x 是五个状态色之一；其他文字色
 * （--fg、--muted…）和图标的 fill / stroke 不算。 / The status-color token a rule uses as text: `color:var(--x)` or
 * the derived `color:var(--x-text)` with x one of the five status colors; other text colors (--fg, --muted…) and
 * icon fills / strokes don't count. */
function statusText(rule: Rule): string | undefined {
  const token = prop(rule, "color")?.match(/^var\(--([a-z0-9-]+)\)$/)?.[1] ?? "";
  return STATUS.includes(token.replace(/-text$/, "")) ? token : undefined;
}

/** 规则的「状态色淡底」：background 写成 color-mix(in srgb,var(--x) N%,var(--surface | --bg))，x 是五个状态色之一；状态色
 * 混别的底色（--surface-2、transparent…）是扫描不会算的写法，直接报错，不当成「没有淡底」放过去。 / A rule's "pale
 * status ground": a background written color-mix(in srgb,var(--x) N%,var(--surface | --bg)) with x one of the five
 * status colors; a status color mixed into anything else (--surface-2, transparent…) is a form this scan can't
 * compute, so it errors out instead of passing as "no ground". */
function tint(rule: Rule): { status: string; from: string; pct: number; to: string } | undefined {
  const bg = colorMix(prop(rule, "background") ?? "");
  if (!bg || !STATUS.includes(bg.from)) return undefined;
  if (!["surface", "bg"].includes(bg.to)) {
    throw new Error(`${rule.selector} 的淡底混的不是 --surface / --bg，扫描没算它 / ${rule.selector}'s ground mixes into neither --surface nor --bg and is left unscanned`);
  }
  return { status: bg.from, ...bg };
}

describe("consoleStyle 状态色文字 + 同色淡底扫描（#1431）", () => {
  /** 一条被扫到的配对：是哪里的文字、用哪个文字 token、画在哪块淡底上。 / One scanned pair: whose text, which text
   * token, and on which ground. */
  interface Pair {
    label: string;
    text: string;
    ground: NonNullable<ReturnType<typeof tint>>;
  }

  const rules = lineRules();
  const ruleOf = (selector: string): Rule => {
    const rule = rules.find((r) => r.selector === selector);
    if (!rule) throw new Error(`找不到规则 / rule not found: ${selector}`);
    return rule;
  };

  /** 单条规则里配成对的：文字色是状态色或它的 -text 派生，底是同一状态色的淡底。 / The pairs inside single rules:
   * the text color is a status color or its derived -text token, the ground a pale mix of that same status color. */
  const scanned = (): Pair[] =>
    rules.flatMap((rule) => {
      const text = statusText(rule);
      const ground = tint(rule);
      return text && ground && text.replace(/-text$/, "") === ground.status ? [{ label: rule.selector, text, ground }] : [];
    });

  /** 「淡底在外层元素、状态色文字在内层元素」的组合表：单条规则的扫描看不到跨元素的继承，这里显式列——[淡底所在的规则,
   * 内层元素平时得色的规则, 在淡底上给它换成同色 -text token 的组合规则]，文字色从组合规则身上取。不从 DOM 推断：再添
   * 这样的组合就加一行。 / The combos whose ground sits on an outer element and the status-color text on an inner
   * one: a single rule's scan can't see inheritance across elements, so they are listed explicitly — [the rule with
   * the ground, the rule that normally colors the inner element, the combo rule that swaps in the same color's -text
   * token on that ground], the text color read off the combo rule. Nothing is inferred from the DOM: add a row for
   * each new combo of this kind. */
  const COMBOS = [
    ["收件箱新事项行里的「已超时」 / the overdue mark on a new inbox row", ".inbox-row.ib-new", ".ib-overdue", ".inbox-row.ib-new .ib-overdue"],
    ["排队超 10 分钟的 CI 行里的「⚠」小标 / the ⚠ mark on a CI row queued past 10 minutes", ".ci-warn", ".stale-tag", ".ci-warn .stale-tag"],
  ] as const;
  const combos = (): Pair[] =>
    COMBOS.map(([name, ground, inner, combo]) => {
      const g = tint(ruleOf(ground));
      const innerText = statusText(ruleOf(inner));
      const text = statusText(ruleOf(combo));
      if (!g || !innerText || !text || new Set([g.status, innerText.replace(/-text$/, ""), text.replace(/-text$/, "")]).size !== 1) {
        throw new Error(`${name}：${ground} 的淡底、${inner} 的文字色、${combo} 的文字色得是同一个状态色 / ${name}: the ground on ${ground}, the text on ${inner} and the text on ${combo} must be the same status color`);
      }
      return { label: `${name}（${combo}）`, text, ground: g };
    });
  const items = (): Pair[] => [...scanned(), ...combos()];

  /** 三套主题：浅色、手动钉成深色、跟随系统的深色。 / The three themes: light, the manual dark, the system-following dark. */
  const THEMES = [
    ["浅色 / light", lightBlock, light],
    ["手动钉成深色 / the manual dark block", manualBlock, manual],
    ["跟随系统的深色 / the system-following dark block", mediaBlock, media],
  ] as const;

  it("单条规则里配成对的至少 8 条，点名的五条都在、各用自己的 -text token / at least 8 pairs inside single rules, the five named rules each on their own -text token", () => {
    const found = scanned();
    expect(found.length).toBeGreaterThanOrEqual(8);
    for (const [selector, token] of [
      [".ib-badge-act", "action-text"],
      [".banner-offline", "action-text"],
      [".dispatch-result", "ok-text"],
      [".fc-unreg", "warn-text"],
      [".fc-part", "warn-text"],
    ] as const) {
      expect(found.find((pair) => pair.label === selector)?.text, selector).toBe(token);
    }
  });

  // 防空扫的第二道：新添一条只有淡底的规则（文字色靠继承或内层元素）时，单条规则的扫描看不见它，这里逼着作者表态。
  // / The second guard against an empty sweep: a new ground-only rule (text color inherited or on an inner element)
  // is invisible to the single-rule scan, so this makes its author say where its text stands.
  it("带状态色淡底的规则都有着落：自己和文字配成对、当了组合表的淡底，或登记为上面不画状态色文字 / every rule with a pale status ground is accounted for: paired with its own text, a combo's ground, or registered as carrying no status text", () => {
    const grounded = rules.filter((rule) => tint(rule)).map((rule) => rule.selector);
    const found = scanned();
    expect(grounded.length).toBeGreaterThanOrEqual(found.length);
    for (const selector of grounded) {
      const settled = found.some((pair) => pair.label === selector) || COMBOS.some(([, ground]) => ground === selector) || TINTED_NO_STATUS_TEXT.includes(selector);
      expect(settled, `${selector} 带状态色淡底，但扫描没管到它上面的文字：把文字换成同色的 -text token、加进组合表，或登记进 TINTED_NO_STATUS_TEXT / ${selector} paints a pale status ground but the scan never sees its text: move the text to the same color's -text token, add it to the combo table, or register it in TINTED_NO_STATUS_TEXT`).toBe(true);
    }
    for (const selector of TINTED_NO_STATUS_TEXT) {
      expect(tint(ruleOf(selector)), `${selector} 不再是带状态色淡底的规则，从 TINTED_NO_STATUS_TEXT 里删掉 / ${selector} is no longer a rule with a pale status ground; drop it from TINTED_NO_STATUS_TEXT`).toBeTruthy();
    }
  });

  it("状态色文字对同色淡底的对比度浅色、两份深色都 ≥ 4.5:1（12px 的小字同样按 4.5:1），对淡底里 code 的 --surface-2 也 ≥ 4.5:1 / status-color text contrasts ≥ 4.5:1 against its pale ground in light and both darks (12px small text held to 4.5:1 too), and against --surface-2 for code inside the ground", () => {
    for (const [themeName, block, theme] of THEMES) {
      for (const { label, text, ground } of items()) {
        const fg = textColor(block, theme, text);
        const backs = [["淡底 / ground", mix(hexOf(theme, ground.from), ground.pct, hexOf(theme, ground.to))], ["--surface-2", hexOf(theme, "surface-2")]] as const;
        for (const [what, back] of backs) {
          const ratio = contrast(fg, back);
          expect(ratio, `${label}（${themeName}）：--${text} ${fg} 对 / vs ${what} ${back}: ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  // 深色配色不变：-text token 在深色两份块里都直接指回状态色。只在浅色块里定义、深色不写的话，深色会继承浅色那行的
  // color-mix、拿深色 token 再混一遍——比值多半还是够的，所以上面那条算比值的红不了，得按原文锁。
  // / Dark colors stay: in both dark blocks every -text token points straight back at its status color. Defined in
  // the light block alone, dark would inherit that color-mix line and re-mix with the dark tokens — the ratio would
  // most likely still clear, so the ratio case above couldn't go red; this one locks the raw text.
  it("深色配色不变：扫描用到的每个派生文字 token，两份深色块都原样指回状态色 / dark colors are unchanged: every derived text token the scan uses is pointed straight back at its status color in both dark blocks", () => {
    const derived = [...new Set(items().map((item) => item.text))].filter((token) => token.endsWith("-text")).sort();
    expect(derived).toEqual(expect.arrayContaining(["action-text", "ok-text", "warn-text"]));
    for (const token of derived) {
      for (const [name, block] of [["手动钉成深色的块 / the manual dark block", manualBlock], ["跟随系统的深色块 / the system-following dark block", mediaBlock]] as const) {
        expect(block, `${name}: --${token}`).toContain(`--${token}:var(--${token.replace(/-text$/, "")});`);
      }
    }
  });
});
