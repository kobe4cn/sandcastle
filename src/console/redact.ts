// 控制台（sandpipe ui，ADR 0018）的脱敏 helper：另起的进程没登记过运行期秘密（redactKnown 的集合在一个进程内），
// 所以把已知值从 .sandcastle/.env、凭据全集和通知 webhook 现汇一遍（照 report.ts 组装 knownSecrets 的写法），
// 再叠 redactKnown。每个要进页面的字符串都过它。
// The console's (sandpipe ui, ADR 0018) redaction helper: a process spun up on its own has never registered the
// runtime secrets (redactKnown's set lives inside one process), so the known values are gathered fresh from
// .sandcastle/.env, the credential universe and the notify webhook (following report.ts's knownSecrets assembly),
// with redactKnown layered on top. Every string bound for the page goes through it.
import { credentialUniverse, sandcastleEnv } from "../models.ts";
import { readNotifyUrl } from "../notify.ts";
import { type Secret, knownSecrets } from "../report-scan.ts";
import { redactKnown, redactSecrets } from "../redact.ts";

/**
 * 组装控制台的脱敏函数（secrets 注入已知值，测试用）；先按已知值逐个替换，再过运行期登记的 redactKnown。
 * Assembles the console's redaction function (secrets injects the known values, for tests); per-value replacement
 * over the known values first, then the runtime-registered redactKnown on top.
 */
export function consoleRedactor(root: string, secrets?: readonly Secret[]): (s: string) => string {
  const values = (secrets ?? knownSecrets(sandcastleEnv(), credentialUniverse(), readNotifyUrl("SANDPIPE_NOTIFY_WEBHOOK", root))).map((s) => s.value);
  return (s: string): string => redactKnown(redactSecrets(s, values));
}
