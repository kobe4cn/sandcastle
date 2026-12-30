// 主动通知（可选）：配了 notify 时，议题 stuck、留 PR 给人等事件向 webhook POST 一条 JSON（text 给人看——固定四行：
// 发生了什么 / 为什么（已脱敏）/ 下一步 / 链接（只放议题或 PR 链接，外加「在本机运行 sandpipe ui」；控制台链接带 token、
// 端口随机，不放推送里——ADR 0020，取代 #668 的「不带 action 时 text 逐字不变」），三种消息体格式（#1013，
// notify-targets.ts）：generic 原样 JSON（Slack incoming webhook 也直接认），slack 只有 { text }，飞书群机器人是
// text 消息、可配签名密钥；event / issue / url / reason / action 给自建接收端）。
// webhook URL 和飞书签名密钥是凭据：只从 .sandcastle/.env（值为空时取宿主机同名环境变量）读，不进日志、警告、评论
// （失败警告的错误文本先抹掉 URL 和密钥）；发送失败（抛错、5xx、429）等 5 秒重试一次，仍失败才打一行警告（抛错时
// 写明错误类型），从不 reject——通知不影响主流程。
// Proactive notifications (optional): with notify configured, events like a stuck ticket or a PR left for a human POST one JSON
// message to a webhook (text is for humans — always four lines: what happened / why (redacted) / next step / link (only the
// ticket or PR link plus "run sandpipe ui locally"; the console URL carries a token and a random port, so it stays out of
// pushes — ADR 0020, superseding #668's "a text without an action stays byte-for-byte identical"), in three message-body
// formats (#1013, notify-targets.ts): generic verbatim JSON (also accepted as-is by a Slack incoming webhook), slack just
// { text }, and Feishu group bots a text message with an optional signing secret; event / issue / url / reason / action are
// for self-built receivers).
// The webhook URL and the Feishu signing secret are credentials: read only from .sandcastle/.env (falling back to the
// same-named host environment variable when empty there); they never go into logs, warnings or comments (error text in the
// failed-send warning is scrubbed of the URL and the secret first). A failed send (a throw, 5xx or 429) waits 5 s and
// retries once; only when the retry also fails does it warn one line (naming the error kind when fetch throws) — and it
// never rejects, so notifications don't affect the main flow.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { parseEnv } from "node:util";
import { messages, type Language } from "./i18n.ts";
import { sandcastleFile } from "./models.ts";
import { nextStep } from "./notify-next.ts";
import { feishuPayload, feishuSign, slackPayload } from "./notify-targets.ts";
import { redactKnown } from "./redact.ts";
import { t } from "./term.ts";

/**
 * 通知事件；test 给 doctor 的 --notify-test（发一条测试消息）。budget / scheduleFailing / diskLow / exited 是「需要人管」
 * 的运行级事件（#397 / #398，不带议题号）：exited 由 main.ts 在 Ctrl-C / SIGTERM（onInterrupt 的 beforeExit）和正常结束时发，
 * 异常退出仍走 cli 的 crashed、不重复。digest 是每日待办汇总（#700，digest.ts，不带议题号）。
 * prAwaitingMerge / controllerIdle / transientRepeated / needsTriage 是 #1011 补进类型和说法表的四个事件（级别定在
 * notify-policy.ts 的 levelOf），真正发出它们的接线由 #1015 做。
 * Notify events; test is for doctor's --notify-test (sends a test message). budget / scheduleFailing / diskLow / exited
 * are run-level "needs a human" events (#397 / #398, sent without a ticket): exited is sent by main.ts on Ctrl-C /
 * SIGTERM (onInterrupt's beforeExit) and at the normal end, while an abnormal exit still goes through cli's crashed — never both.
 * digest is the daily to-do digest (#700, digest.ts, sent without a ticket).
 * prAwaitingMerge / controllerIdle / transientRepeated / needsTriage are the four events #1011 added to the type and the
 * wording tables (their levels sit in notify-policy.ts's levelOf); #1015 wires the actual emitters.
 */
export type NotifyEvent = "stuck" | "leftForHuman" | "mainBroken" | "limited" | "crashed" | "test" | "budget" | "scheduleFailing" | "diskLow" | "exited" | "digest" | "prAwaitingMerge" | "controllerIdle" | "transientRepeated" | "needsTriage";

/** 发出的一条通知。 / One notification being sent. */
export interface Notification {
  event: NotifyEvent;
  /** 议题号；不属于某个议题的事件可省。 / Ticket number; optional for events not tied to a ticket. */
  issue?: string;
  /** 议题的链接（forge 实现了 issueUrl 时才有）。 / Ticket link (only when the forge implements issueUrl). */
  url?: string;
  /** 一句原因。 / One-line reason. */
  reason: string;
  /** 四行正文第 3 行「下一步」的内容：调用方自己算好的处理办法（多行，如 PR 链接、受保护路径清单），有值时拼进 text 并另放同名字段；没传时用按事件的固定建议（notify-next.ts）。 / The content of body line 3, the "next step": the caller's own worked-out move (multi-line, like a PR link or a protected-path list), appended into text and mirrored as a same-named field when present; without it the per-event fixed suggestion applies (notify-next.ts). */
  action?: string;
  /**
   * limited 事件涉及的模型档案名，只给通知策略层（notify-policy.ts）按档案去重用，不进 webhook payload（#1011）。
   * The model profile names a limited event concerns, used only by the notification policy layer (notify-policy.ts) for
   * per-profile dedup and never put into the webhook payload (#1011).
   */
  profiles?: string[];
}

/** 发送器；url 为空时是空操作。 / The sender; a no-op when no URL is configured. */
export type Notifier = (e: Notification) => Promise<void>;

/**
 * 通知 webhook 的 URL：.env（sandcastleFile 按 configDir 解析，env 里设了 SANDCASTLE_PROJECT_DIR 就是那个目录）里
 * envKey 的值，文件里为空时取宿主机同名环境变量；文件不存在返回 undefined。env 只决定找哪份文件，缺省
 * process.env；工厂总览（#1321）传 `{}` 按项目根读 `<root>/.sandcastle/.env`。
 * The notification webhook URL: envKey's value in .env (resolved by sandcastleFile through configDir; with
 * SANDCASTLE_PROJECT_DIR set in env, that directory), falling back to the same-named host environment variable when
 * empty there; undefined when the file doesn't exist. env only decides which file is found and defaults to
 * process.env; the factory overview (#1321) passes `{}` to read `<root>/.sandcastle/.env` by project root.
 */
export function readNotifyUrl(envKey: string, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = sandcastleFile(".env", cwd, env);
  if (!existsSync(path)) return undefined;
  const vars = parseEnv(readFileSync(path, "utf8"));
  return vars[envKey] || process.env[envKey] || undefined;
}

/**
 * 认 fetch 抛错的错误类型，写进发送失败的警告：超时（AbortSignal.timeout 的 reason，name 为 TimeoutError，手动 abort 是 AbortError）、
 * cause 上的 code（ECONNRESET、ENOTFOUND、ERR_INVALID_URL…；cause 是 AggregateError 且自己没带 code 时取 errors[0].code），
 * 都取不到退回错误文本——先把要抹掉的值（URL、飞书签名密钥，#1013）逐个抹掉再截到 200 字，凭据不进任何输出。
 * Identifies the kind of a fetch failure for the send-failed warning: timeout (AbortSignal.timeout's reason, named TimeoutError;
 * a manual abort is AbortError), the code on cause (ECONNRESET, ENOTFOUND, ERR_INVALID_URL…; an AggregateError cause without
 * its own code falls back to errors[0].code), or the error message as a last resort — each value on the scrub list (the URL,
 * the Feishu signing secret, #1013) replaced first and truncated to 200 chars, so no credential ever reaches any output.
 */
function failKind(e: unknown, secrets: readonly (string | undefined)[]): string {
  // 抹值的写法照 doctor.ts（局部闭包，不为此 import doctor / preflight）。 / Value scrubbing copied from doctor.ts (a local closure; not worth importing doctor / preflight for).
  const scrub = (text: string) => {
    let out = text;
    for (const s of secrets) if (s) out = out.replaceAll(s, "…");
    return out;
  };
  const prop = (v: unknown, key: string): unknown => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[key] : undefined);
  const name = prop(e, "name");
  if (name === "TimeoutError" || name === "AbortError") return name;
  const cause = prop(e, "cause");
  const causeCode = prop(cause, "code");
  if (typeof causeCode === "string") return causeCode;
  if (cause instanceof AggregateError) {
    const nested = prop(cause.errors[0], "code");
    if (typeof nested === "string") return nested;
  }
  const message = e instanceof Error ? e.message : String(e);
  return scrub(message).slice(0, 200);
}

/** 「下一步」段的上限（按转义前的码点数计，#668 决定：先截断后转义，避免把 &amp; 切成半截）。 / The cap for the "next step" section (in code points before escaping; decided in #668: clip first, escape after, so an &amp; never gets cut in half). */
const NOTIFY_ACTION_MAX = 1500;

/**
 * 把「下一步」段截到上限：按码点（`[...s]`，代理对不劈开），超过时截到上限并追加注明。
 * Clips the "next step" section to the cap: by code points (`[...s]`, never splitting a surrogate pair),
 * truncating to the cap and appending the note when over.
 */
function clipNotifyAction(action: string, note: string): string {
  const chars = [...action];
  return chars.length > NOTIFY_ACTION_MAX ? chars.slice(0, NOTIFY_ACTION_MAX).join("") + note : action;
}

/**
 * mrkdwn 转义：先 `&` 再 `<` `>`（顺序不能反，否则 &amp; 里的 & 会被再转一次）；只作用于 text 的「下一步」段
 * （调用方的 action 或按事件的固定建议），首行、为什么行和链接行不转义（ADR 0020 的四行格式）。
 * mrkdwn escaping: `&` first, then `<` and `>` (the order matters — otherwise the & in &amp; gets escaped again); it applies
 * only to the "next step" section inside text (the caller's action or the per-event fixed suggestion), never to the first
 * line, the why line or the link line (ADR 0020's four-line format).
 */
function escapeMrkdwn(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * 组装四行正文（ADR 0020）：发生了什么（首行）/ 为什么（reason 再过一次 redactKnown——正常接线里 redactingNotifier
 * 已脱敏，这里兜底直调时也不漏；不转义）/ 下一步（有 action 用 action，截断、mrkdwn 转义；没有用按事件的固定建议，
 * 同样转义）/ 链接（只放 e.url，没有就只留「在本机运行 sandpipe ui」的提示；不读控制台端口）。截断只作用「下一步」段，
 * 拼好四行后不再整体截，链接行不会被切掉。generic / slack / feishu 三种格式共用这一份 text。
 * Assembles the four-line body (ADR 0020): what happened (first line) / why (the reason passes redactKnown once more —
 * the normal wiring already redacts via redactingNotifier, this keeps a direct call from leaking; not escaped) / next
 * step (the action when present, clipped and mrkdwn-escaped; otherwise the per-event fixed suggestion, escaped the same) /
 * link (only e.url, or just the "run sandpipe ui locally" hint without one; the console port is never read). The clip only
 * touches the "next step" section and the assembled four lines aren't clipped again, so the link line survives. All three
 * formats — generic / slack / feishu — share this one text.
 */
function formatText(e: Notification, M: ReturnType<typeof messages>): string {
  const next = e.action
    ? escapeMrkdwn(clipNotifyAction(e.action, M.notifyActionTruncated))
    : escapeMrkdwn(nextStep(e.event, e.issue, M));
  const link = e.url ? `${M.notifyLink}${e.url} — ${M.notifyUiHint}` : M.notifyUiHint;
  return [M.notifyText(e.event, e.issue, e.url), `${M.notifyWhy}${redactKnown(e.reason)}`, `${M.notifyNext}${next}`, link].join("\n");
}

/**
 * 建发送器：POST 一条 JSON，超时 10 秒；抛错、5xx、429 时等 5 秒重试一次（`retry: false` 关掉——crashed 通知不重试，
 * 总等待仍封顶 10 秒），重试也失败（或 4xx 不重试）只 warn 一行且不带 URL、按最后一次的结果选文案，从不 reject。
 * `format` 选消息体（#1013，缺省 generic）：generic 是自建接收端的原样 JSON（event / issue / url / reason / action 加
 * text，与多目标之前逐字一致）；slack 只有 { text }（incoming webhook 直接认）；feishu 是 text 消息，配了 `secret`
 * （签名密钥）时带 timestamp（`now` 注入的毫秒换算成秒，缺省系统时间）和 sign（notify-targets.ts 的 feishuSign）。
 * text 固定四行（ADR 0020，取代 #668 的「不带 action 时 text 逐字不变」，见 formatText）。payload.action 放脱敏后的
 * 原文、不转义不截断，仅 generic 且有 action 时带。
 * 写法照 version.ts 的 latestVersion（fetcher / sleep 注入，测试不连网、不真睡）。
 * Builds the sender: POSTs one JSON message with a 10-second timeout; a throw, 5xx or 429 waits 5 s and retries once
 * (`retry: false` turns that off — the crashed notification doesn't retry, so its total wait still caps at 10 s); when the
 * retry also fails (or a 4xx isn't retried) it only warns one line without the URL, worded by the last attempt's result,
 * and never rejects. `format` picks the message body (#1013, generic by default): generic is the verbatim JSON for
 * self-built receivers (event / issue / url / reason / action plus text, byte-for-byte as before multi-targets); slack is
 * just { text } (accepted as-is by an incoming webhook); feishu is a text message that carries timestamp (from the
 * injected `now`, ms to seconds; system time when unset) and sign (notify-targets.ts's feishuSign) when `secret` (the
 * signing secret) is set. The text is always four lines (ADR 0020, superseding #668's "a text without an action stays
 * byte-for-byte identical"; see formatText). payload.action carries the redacted original, unescaped and unclipped, only
 * for generic and only when an action is present.
 * Follows latestVersion in version.ts (injected fetcher / sleep; tests stay offline and don't sleep).
 */
export function createNotifier(opts: {
  url?: string;
  language: Language;
  /** 消息体格式（#1013）；缺省 generic。 / The message-body format (#1013); generic by default. */
  format?: "generic" | "slack" | "feishu";
  /** 飞书签名密钥（format 为 feishu 时用）；凭据，只进签名和警告抹除列表。 / The Feishu signing secret (for feishu format); a credential, used only for signing and the warning scrub list. */
  secret?: string;
  /** 飞书时间戳的时钟（毫秒），缺省 Date.now；注入给测试。 / The clock (in ms) for the Feishu timestamp, Date.now by default; injected for tests. */
  now?: () => number;
  fetcher?: typeof fetch;
  warn?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  retry?: boolean;
}): Notifier {
  const warn = opts.warn ?? (() => {});
  const fetcher = opts.fetcher ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => sleepFor(ms));
  const retry = opts.retry ?? true;
  const M = messages(opts.language);
  if (!opts.url) return async () => {};
  const url = opts.url;
  // 要抹掉的值：URL 和签名密钥（有的话）——失败警告里的错误文本先过一遍，凭据不进任何输出。
  // Values to scrub: the URL and the signing secret when set — error text in the failed-send warning passes through
  // them first, so no credential reaches any output.
  const scrubbed = [url, opts.secret];
  return async (e) => {
    const text = formatText(e, M);
    // 四行正文三种格式共用；payload 按 format 组：generic 与多目标之前逐字一致（text 加自建接收端的字段），
    // slack / 飞书各有自己的消息体结构，不带 generic 的 event / reason 等字段。
    // The four-line body is shared by all three formats; the payload is assembled per format: generic is byte-for-byte
    // as before multi-targets (text plus the self-built receivers' fields), while slack / feishu have their own message
    // shapes and never carry generic's event / reason fields.
    let payload: Record<string, unknown>;
    if (opts.format === "slack") {
      payload = slackPayload(text);
    } else if (opts.format === "feishu") {
      // 飞书时间戳单位是秒；timestamp 和 sign 只在配了密钥时带，没配时两个键都不带。
      // The Feishu timestamp is in seconds; timestamp and sign go only with a secret, and without one neither key does.
      if (opts.secret) {
        const ts = Math.floor((opts.now?.() ?? Date.now()) / 1000);
        payload = feishuPayload(text, ts, feishuSign(ts, opts.secret));
      } else {
        payload = feishuPayload(text);
      }
    } else {
      payload = { event: e.event, reason: e.reason };
      if (e.issue) payload.issue = e.issue;
      if (e.url) payload.url = e.url;
      payload.text = text;
      if (e.action) payload.action = e.action;
    }
    // 单次发送：成功、非 2xx（带状态码）、抛错（带错误）。 / One attempt: ok, non-2xx (with the status), or a throw (with the error).
    const attempt = async (): Promise<{ ok: boolean; status?: number; error?: unknown }> => {
      try {
        const res = await fetcher(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return { ok: true };
        return { ok: false, status: res.status };
      } catch (e) {
        return { ok: false, error: e };
      }
    };
    let last = await attempt();
    // 抛错、5xx、429 才重试（4xx 不重试）；重试也新建 signal，不占第一次的 10 秒额度。 / Only a throw, 5xx or 429
    // retries (a 4xx doesn't); the retry builds its own signal instead of sharing the first attempt's 10-second budget.
    const retryable = !last.ok && (last.error !== undefined || last.status === 429 || (last.status ?? 0) >= 500);
    if (retryable && retry) {
      await sleep(5_000);
      last = await attempt();
    }
    if (last.ok) return;
    if (last.status !== undefined)
      warn(t(`  ⚠ 通知发送失败（HTTP ${last.status}），不影响运行`, `  ⚠ Notify webhook failed (HTTP ${last.status}); the run continues`));
    else {
      const kind = failKind(last.error, scrubbed);
      warn(t(`  ⚠ 通知发送失败（${kind}），不影响运行`, `  ⚠ Notify webhook failed (${kind}); the run continues`));
    }
  };
}
