// 控制台深色 token 对比度（#1029）：从 page-style.ts 源码解析两份深色 token 块，锁两件事——两份完全一致
// （没有预处理，深色要写两遍），以及 §9 的对比度要求：非文字 token 对深色 --surface / --bg ≥ 3:1
// （WCAG 1.4.11），文字 token ≥ 4.5:1。比值按 WCAG 相对亮度公式算，失败时在断言消息里写 token 名和比值。
// The console's dark token contrast (#1029): parse the two dark token blocks out of the page-style.ts source and
// lock two things — the two blocks are identical (no preprocessing, so dark is written twice), and §9's contrast
// requirements: non-text tokens ≥ 3:1 against the dark --surface / --bg (WCAG 1.4.11), text tokens ≥ 4.5:1.
// Ratios follow the WCAG relative-luminance formula; assertion messages name the token and the ratio.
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

/** §9 的非文字 / 文字 token 清单。 / §9's non-text and text token lists. */
const NON_TEXT = ["border", "border-strong", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "action", "warn", "running", "ok", "idle", "focus"] as const;
const TEXT = ["fg", "muted"] as const;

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
