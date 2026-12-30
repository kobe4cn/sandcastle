// 控制台 token 对比度（#1029 深色、#1077 浅色）：从 page-style.ts 源码解析两份深色 token 块和浅色 :root 块，
// 锁三件事——深色两份完全一致（没有预处理，深色要写两遍）；深色按 §9：非文字 token 对 --surface / --bg
// ≥ 3:1（WCAG 1.4.11）、文字 token ≥ 4.5:1；浅色文字 token（含表头的 --muted 对 --surface-2）≥ 4.5:1，
// 而 --border 是纯装饰分隔线（§8/§9 口径），浅色不按非文字 3:1 锁。#1344 起另有两条：type-* 五个类型圆点
// 底色进非文字清单；--action / --warn / --running / --ok 四个语义色被看板统计与状态行当文字用，浅深两套都
// 加按文字 4.5:1 的锁。比值按 WCAG 相对亮度公式算，失败时在断言消息里写 token 名和比值。
// The console's token contrast (#1029 dark, #1077 light): parse the two dark token blocks and the light :root
// block out of the page-style.ts source and lock three things — the two dark blocks are identical (no
// preprocessing, so dark is written twice); dark per §9: non-text tokens ≥ 3:1 against --surface / --bg
// (WCAG 1.4.11) and text tokens ≥ 4.5:1; light text tokens (including the table header's --muted against
// --surface-2) ≥ 4.5:1, while --border is a purely decorative separator (§8/§9 wording) so light locks no
// non-text 3:1. Since #1344 two more locks apply: the five type-* dot backgrounds join the non-text list, and
// --action / --warn / --running / --ok — used as text by the board counters and status lines — get a text-ratio
// 4.5:1 lock in both themes. Ratios follow the WCAG relative-luminance formula; assertion messages name the
// token and the ratio.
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

const manual = tokens(SRC.match(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/)?.[1] ?? "");
const media = tokens(SRC.match(/:root:not\(\[data-theme="light"\]\)\s*\{([^}]*)\}/)?.[1] ?? "");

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
});

// 浅色只有一份 :root 块：正则要求 :root 后紧跟空白和花括号，:root[data-theme="dark"] 与
// :root:not([data-theme="light"]) 这两个深色块匹配不上。浅色不锁非文字 3:1——--border 对 --surface
// 1.23:1、对 --surface-2 1.13:1，是纯装饰分隔线（docs/design/console.md §8/§9 的口径），锁了就和
// 「浅色边框不改」的决定冲突。
// Light has a single :root block: the regex requires ":root" followed by whitespace and a brace, so the two
// dark blocks (:root[data-theme="dark"] and :root:not([data-theme="light"])) don't match. Light locks no
// non-text 3:1 — --border is 1.23:1 against --surface and 1.13:1 against --surface-2, a purely decorative
// separator (docs/design/console.md §8/§9 wording); locking it would contradict the "light borders stay" decision.
const light = tokens(SRC.match(/:root\s*\{([^}]*)\}/)?.[1] ?? "");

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
});
