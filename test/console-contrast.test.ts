// 控制台 token 对比度（#1029 深色、#1077 浅色）：从 page-style.ts 源码解析两份深色 token 块和浅色 :root 块，
// 锁三件事——深色两份完全一致（没有预处理，深色要写两遍）；深色按 §9：非文字 token 对 --surface / --bg
// ≥ 3:1（WCAG 1.4.11）、文字 token ≥ 4.5:1；浅色文字 token（含表头的 --muted 对 --surface-2）≥ 4.5:1，
// 而 --border 是纯装饰分隔线（§8/§9 口径），浅色不按非文字 3:1 锁。#1344 起另有两条：type-* 五个类型圆点
// 底色进非文字清单；--action / --warn / --running / --ok 四个语义色被看板统计与状态行当文字用，浅深两套都
// 加按文字 4.5:1 的锁。#1423 再加两条：琥珀横幅（数据过期、项目警告）的正文画在它自己的淡琥珀底上（--warn
// 混 --surface 的 color-mix），浅色文字 token --warn-text 对这块底 ≥ 4.5:1，深色两份块都把 --warn-text 指回
// --warn、配色不变。#1428 的收件箱「提醒」徽章和写操作确认弹窗的后果说明同理（文字同样用 --warn-text），各对自己
// 规则里的淡琥珀底算。比值按 WCAG 相对亮度公式算，失败时在断言消息里写 token 名和比值。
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
// is --warn-text too), each computed against the pale amber ground in its own rule. Ratios follow the WCAG
// relative-luminance formula; assertion messages name the token and the ratio.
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

/** 浅色 --warn-text 的实际色值：它是 color-mix 混出来的，两个 token 名和比例都从浅色块里取，不在测试里写死；不是
 * 这个写法就报错。 / The light --warn-text's real color: it is a color-mix, and both token names and the ratio
 * are read from the light block rather than hard-coded; an error when it isn't written that way. */
const lightWarnText = (): string => {
  const text = colorMix(lightBlock.match(/--warn-text:\s*([^;]+);/)?.[1] ?? "");
  if (!text) throw new Error("浅色 --warn-text 不是 color-mix(in srgb,var(--x) N%,var(--y)) 的写法 / light --warn-text isn't written as color-mix(in srgb,var(--x) N%,var(--y))");
  expect(light[text.from], `缺 token / missing token: --${text.from}`).toBeTruthy();
  expect(light[text.to], `缺 token / missing token: --${text.to}`).toBeTruthy();
  return mix(light[text.from], text.pct, light[text.to]);
};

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
    const textColor = lightWarnText();
    const bg = ruleBackground(AMBER_RULE, light);
    expect(contrast(textColor, bg), `--warn-text ${textColor} 对 / vs banner background ${bg}: ${contrast(textColor, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(textColor, light["surface-2"]), `--warn-text ${textColor} 对 / vs --surface-2 ${light["surface-2"]}: ${contrast(textColor, light["surface-2"]).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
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
    const textColor = lightWarnText();
    for (const [name, rule] of AMBER_TEXT_RULES) {
      expect(rule, name).toContain("color:var(--warn-text);");
      const bg = ruleBackground(rule, light);
      expect(contrast(textColor, bg), `${name}: --warn-text ${textColor} 对 / vs background ${bg}: ${contrast(textColor, bg).toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
