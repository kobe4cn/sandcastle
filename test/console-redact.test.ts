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
import { consoleRedactor, setConsoleNotifyKeys } from "../src/console/redact.ts";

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
