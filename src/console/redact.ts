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
import { stripVTControlCharacters } from "node:util";
import { sandcastleEnvAt } from "../models.ts";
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

/**
 * 每个项目自己的控制台脱敏函数（#1321 评审决定，工厂总览用）：通知键与凭据键都直接读该项目 root 自己的
 * `<root>/.sandcastle/.env`（凭据键经 sandcastleEnvAt，键名口径与 credentialUniverse / sandcastleEnv 一致），
 * 把它们的值加进这个项目的脱敏集合——总览把各项目的数据放在一个页面上，只用控制台进程那份 .env 等于
 * 其他项目的凭据完全不脱敏。找文件时传空 env 给 sandcastleFile：控制台进程自己设的 SANDCASTLE_PROJECT_DIR
 * 不参与，否则每个项目都会读到控制台那份 .env（#1321 review 3）。集合的任何一步读不了或解析失败（.env 是目录、没权限）都当作没有额外秘密，绝不
 * 抛：整个额外集合丢弃（consoleRedactor 的进程级来源由服务端整串 redact 兜底），仍回 redactKnown 过一遍的
 * 函数——不报错，也不让整页失败。secrets 注入已知值，测试用。
 * The per-project console redaction function (#1321 review decision, for the factory overview): both the notify
 * keys and the credential keys are read straight from the project root's own `<root>/.sandcastle/.env` (credential
 * keys through sandcastleEnvAt, the same key-name rules as credentialUniverse / sandcastleEnv) and their values join
 * this project's redaction set — the overview puts every project's data on one page, so relying only on the console
 * process's .env leaves the other projects' credentials unredacted entirely. File lookup hands sandcastleFile an
 * empty env: the console process's own SANDCASTLE_PROJECT_DIR takes no part, otherwise every project would read the
 * console's .env (#1321 review 3). Any step of the assembly that
 * cannot be read or parsed (a directory at .env, no permission) counts as no extra secrets and never throws: the
 * whole extra set is dropped (consoleRedactor's process-level sources are covered by the server's whole-body
 * redact) and the function still answers one that runs redactKnown — no error, no whole-page failure. secrets
 * injects the known values, for tests.
 */
export function consoleProjectRedactor(root: string, secrets?: readonly Secret[]): (s: string) => string {
  if (secrets !== undefined) return consoleRedactor(root, secrets);
  let values: readonly string[] = [];
  try {
    values = knownNotifySecrets(root, notifyKeys, sandcastleEnvAt(root, {}), {}).map((s) => s.value);
  } catch {
    // 某份 .env 读不了：额外集合整个当空，redactKnown 与服务端整串 redact 照常兜底。 / An unreadable .env: the
    // whole extra set reads empty, with redactKnown and the server's whole-body redact still covering the text.
    values = [];
  }
  return (s: string): string => redactKnown(redactSecrets(s, values));
}

/**
 * 剥掉不可信文本里的 ANSI 转义、C0 控制字符（\t 与 \n 例外，保留）、DEL 和双向控制符——页面文本按 ADR 0018 只做
 * textContent 渲染，但终端控制符仍能借快照排版错乱，双向控制符能颠倒阅读顺序（特洛伊木马源码）。先过
 * stripVTControlCharacters 再剥单个字符：只剥 ESC 会留下 `[31m` 这类残段。\r 在 U+000B–U+001F 段里一并剥掉。
 * Strips ANSI escapes, C0 control characters (\t and \n are the exceptions and survive), DEL and the bidi controls
 * from untrusted text — page text renders through textContent per ADR 0018, but terminal control codes can still
 * scramble layout through a snapshot, and bidi controls can reverse reading order (the trojan-source trick).
 * stripVTControlCharacters runs before the single-character strip: stripping ESC alone leaves residues like `[31m`.
 * \r goes with the U+000B–U+001F range.
 */
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * 不可信文本进页面的固定顺序是 sanitizeText → redact → clipText：先剥控制字符，再脱敏，最后截断——秘密中间
 * 夹着控制字符或双向控制符时（ANSI 颜色码包住 token 的一段、U+200E、\r），按原值匹配认不出来，先剥掉这些
 * 字符 redact 才能按干净文本匹配（#1089 评审）；截断放最后，跨在截断点上的秘密照样先被脱敏。
 * The fixed order for untrusted text bound for the page is sanitizeText → redact → clipText: strip control
 * characters first, redact second, clip last — when control or bidi characters sit inside a secret (an ANSI color
 * code wrapping part of a token, U+200E, \r), matching on the raw value never recognizes it, so stripping them
 * first is what lets redact match the clean text (the #1089 review); clipping last keeps a secret straddling the
 * cut redacted before it halves.
 */
export function sanitizeText(s: string): string {
  return stripVTControlCharacters(s).replace(CONTROL_RE, "");
}

/**
 * 按码点截断：不超过 max 个码点原样返回，超了取前 max 个码点——emoji 等代理对不会被劈成半截。注意按码点截
 * 仍会拆开 ZWJ 组合 emoji 与国旗（一个字形占多个码点），这里只承诺不切代理对。
 * Clips by code point: returned as-is within max code points, otherwise the first max — surrogate pairs (emoji and
 * the like) never split down the middle. Clipping by code point can still break ZWJ combined emoji and flags (one
 * glyph spans several code points); only surrogate pairs are promised intact.
 */
export function clipText(s: string, max: number): string {
  const points = Array.from(s);
  return points.length <= max ? s : points.slice(0, max).join("");
}
