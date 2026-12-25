// 控制台脱敏认全部通知目标的键（#1043）：consoleRedactor 平时按 knownNotifySecrets 现汇已知值，键来自
// setConsoleNotifyKeys 注入的 notifyEnvKeys(project.notify)——ui() 起服务时注入一次，读不到项目配置保留默认键
// SANDPIPE_NOTIFY_WEBHOOK；这里直接测注入、默认键兜底和没注入的对照。
// The console's redaction recognizes every push target's key (#1043): consoleRedactor normally gathers the known
// values via knownNotifySecrets, with the keys coming from the notifyEnvKeys(project.notify) injected through
// setConsoleNotifyKeys — ui() injects once at startup and the default key SANDPIPE_NOTIFY_WEBHOOK stays when no
// project config is readable; these cases cover the injection, the default-key fallback and the no-injection contrast.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clipText, consoleRedactor, sanitizeText, setConsoleNotifyKeys } from "../src/console/redact.ts";

/** 假凭据（只作为测试值出现，从不是真凭据）；长于 8 个字符才会被认。 / A fake credential (a test value only, never real); longer than 8 characters so it's recognized. */
const FAKE = "https://hooks.example.com/CoNsOleFaKe123456";

const dirs: string[] = [];
afterEach(() => {
  // 键是模块级全局状态：用例改了就恢复默认，免得串到别的用例。 / The keys are module-level global state: restore the default after each case so nothing leaks into others.
  setConsoleNotifyKeys(["SANDPIPE_NOTIFY_WEBHOOK"]);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

/** 造一个项目根，.sandcastle/.env 写一行。 / Make a project root with one line in .sandcastle/.env. */
const rootWithEnv = (line: string) => {
  const root = mkdtempSync(join(tmpdir(), "console-redact-"));
  dirs.push(root);
  mkdirSync(join(root, ".sandcastle"), { recursive: true });
  writeFileSync(join(root, ".sandcastle", ".env"), line);
  return root;
};

describe("consoleRedactor 的通知键（#1043）", () => {
  it("setConsoleNotifyKeys 注入自定义目标键后：.env 里该键的值被抹掉（验收标准 1）", () => {
    const root = rootWithEnv(`MY_HOOK=${FAKE}\n`);
    setConsoleNotifyKeys(["MY_HOOK"]);
    expect(consoleRedactor(root)(`pushed ${FAKE}`)).toBe("pushed ***");
  });

  it("没注入（默认键）时自定义键的值不抹：对照证明注入是必要的", () => {
    const root = rootWithEnv(`MY_HOOK=${FAKE}\n`);
    expect(consoleRedactor(root)(`pushed ${FAKE}`)).toBe(`pushed ${FAKE}`);
  });

  it("默认键 SANDPIPE_NOTIFY_WEBHOOK 照常认：读不到项目配置时兜底不变（验收标准 1）", () => {
    const root = rootWithEnv(`SANDPIPE_NOTIFY_WEBHOOK=${FAKE}\n`);
    expect(consoleRedactor(root)(`pushed ${FAKE}`)).toBe("pushed ***");
  });
});

describe("sanitizeText / clipText（#1086）", () => {
  it("控制字符、DEL、双向控制符被剥掉，ANSI 序列整段消失，\\n \\t 保留（验收标准 1）", () => {
    expect(sanitizeText("a\u0001b\u001B[31mred\u007Fc\u202Ed\u2066e\u200Ff")).toBe("abredcdef");
    expect(sanitizeText("行一\n行二\t缩进")).toBe("行一\n行二\t缩进");
  });

  it("\\r 一并剥掉；普通文本与空串原样返回", () => {
    expect(sanitizeText("一\r二")).toBe("一二");
    expect(sanitizeText("普通文本")).toBe("普通文本");
    expect(sanitizeText("")).toBe("");
  });

  it("clipText 按码点数截断：不超长原样返回，超长取前 max 个码点", () => {
    expect(clipText("中文中文中文", 4)).toBe("中文中文");
    expect(clipText("abc", 10)).toBe("abc");
    expect(clipText("", 5)).toBe("");
  });

  it("emoji 跨在截断边界上不被切半（验收标准 1）", () => {
    // 3 个 ASCII + 一个 4 字节字符（2 个码元）+ 1 个 ASCII：按 UTF-16 码元截 4 会劈开 😀，按码点截保持完整。
    // / 3 ASCII plus one astral char (2 code units) plus 1 ASCII: a UTF-16 unit cut at 4 would split the emoji,
    // / code-point clipping keeps it whole.
    const out = clipText(`yyy😀x`, 4);
    expect(out).toBe("yyy😀");
    expect(Array.from(out).length).toBe(4);
    expect(out).not.toMatch(/[\ud800-\udbff]$/);
  });
});
