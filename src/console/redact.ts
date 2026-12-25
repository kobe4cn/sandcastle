// 控制台（sandpipe ui，ADR 0018）的脱敏 helper：另起的进程没登记过运行期秘密（redactKnown 的集合在一个进程内），
// 所以把已知值现汇一遍——.sandcastle/.env、凭据全集和通知目标的键（knownNotifySecrets，#1043：键来自
// setConsoleNotifyKeys 注入的 notifyEnvKeys(project.notify)，ui() 起服务时注入、读不到项目配置保留默认键
// SANDPIPE_NOTIFY_WEBHOOK），再叠 redactKnown。每个要进页面的字符串都过它。
// The console's (sandpipe ui, ADR 0018) redaction helper: a process spun up on its own has never registered the
// runtime secrets (redactKnown's set lives inside one process), so the known values are gathered fresh — from
// .sandcastle/.env, the credential universe and the push targets' keys (knownNotifySecrets, #1043: the keys come from
// the notifyEnvKeys(project.notify) injected through setConsoleNotifyKeys; ui() injects at startup and the default key
// SANDPIPE_NOTIFY_WEBHOOK stays when no project config is readable) — with redactKnown layered on top. Every string
// bound for the page goes through it.
import { type Secret, knownNotifySecrets } from "../report-scan.ts";
import { redactKnown, redactSecrets } from "../redact.ts";

/**
 * 控制台扫描的通知键（#1043）：默认只有 SANDPIPE_NOTIFY_WEBHOOK，ui() 读到项目配置后换成全部目标的键
 * （notifyEnvKeys(project.notify)）。模块级状态（不是每调用一份）：consoleRedactor 在 server.ts / actions.ts 的
 * 多个调用点各自组装，注入一处全部生效；测试改了要用例里恢复默认，免得串到别的用例。
 * The console's scanned notify keys (#1043): by default only SANDPIPE_NOTIFY_WEBHOOK; once ui() reads the project
 * config it swaps in every target's key (notifyEnvKeys(project.notify)). Module-level state (not one copy per call):
 * consoleRedactor is assembled separately at several call sites in server.ts / actions.ts, so one injection covers
 * them all; tests that change it must restore the default inside the test, so nothing leaks into other cases.
 */
let notifyKeys: readonly string[] = ["SANDPIPE_NOTIFY_WEBHOOK"];

/**
 * 注入控制台扫描的通知键（见 notifyKeys 的说明）。
 * Injects the console's scanned notify keys (see notifyKeys's note).
 */
export function setConsoleNotifyKeys(keys: readonly string[]): void {
  notifyKeys = keys;
}

/**
 * 组装控制台的脱敏函数（secrets 注入已知值，测试用）；先按已知值逐个替换，再过运行期登记的 redactKnown。
 * Assembles the console's redaction function (secrets injects the known values, for tests); per-value replacement
 * over the known values first, then the runtime-registered redactKnown on top.
 */
export function consoleRedactor(root: string, secrets?: readonly Secret[]): (s: string) => string {
  const values = (secrets ?? knownNotifySecrets(root, notifyKeys)).map((s) => s.value);
  return (s: string): string => redactKnown(redactSecrets(s, values));
}
