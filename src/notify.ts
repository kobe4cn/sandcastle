// 主动通知（可选）：配了 notify 时，议题 stuck、留 PR 给人等事件向 webhook POST 一条 JSON（text 给人看——首行加可选的
// 「需要你做」段，Slack incoming webhook 直接认，飞书等群机器人要各自的格式、不兼容；event / issue / url / reason / action 给自建接收端）。
// webhook URL 是凭据：只从 .sandcastle/.env（值为空时取宿主机同名环境变量）读，不进日志、警告、评论；
// 发送失败（抛错、5xx、429）等 5 秒重试一次，仍失败才打一行警告（抛错时写明错误类型），从不 reject——通知不影响主流程。
// Proactive notifications (optional): with notify configured, events like a stuck ticket or a PR left for a human POST one JSON
// message to a webhook (text is for humans — a first line plus an optional "what you need to do" section, accepted as-is by a
// Slack incoming webhook; Lark-style bots need their own formats; event / issue / url / reason / action are for self-built receivers).
// The webhook URL is a credential: read only from .sandcastle/.env (falling back to the same-named host environment variable
// when empty there); it never goes into logs, warnings or comments. A failed send (a throw, 5xx or 429) waits 5 s and
// retries once; only when the retry also fails does it warn one line (naming the error kind when fetch throws) — and it
// never rejects, so notifications don't affect the main flow.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { parseEnv } from "node:util";
import { messages, type Language } from "./i18n.ts";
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
  /** 「需要你做」段：多行内容，有值时拼进 text 并另放同名字段；调用方在后续议题接入。 / The "what you need to do" section: multi-line content, appended into text and mirrored as a same-named field when present; callers fill it in later tickets. */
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
 * 通知 webhook 的 URL：.sandcastle/.env 里 envKey 的值，文件里为空时取宿主机同名环境变量；文件不存在返回 undefined。
 * The notification webhook URL: envKey's value in .sandcastle/.env, falling back to the same-named host environment variable
 * when empty there; undefined when the file doesn't exist.
 */
export function readNotifyUrl(envKey: string, cwd = process.cwd()): string | undefined {
  const path = join(cwd, ".sandcastle", ".env");
  if (!existsSync(path)) return undefined;
  const vars = parseEnv(readFileSync(path, "utf8"));
  return vars[envKey] || process.env[envKey] || undefined;
}

/**
 * 认 fetch 抛错的错误类型，写进发送失败的警告：超时（AbortSignal.timeout 的 reason，name 为 TimeoutError，手动 abort 是 AbortError）、
 * cause 上的 code（ECONNRESET、ENOTFOUND、ERR_INVALID_URL…；cause 是 AggregateError 且自己没带 code 时取 errors[0].code），
 * 都取不到退回错误文本——先抹掉 URL 再截到 200 字，凭据不进任何输出。
 * Identifies the kind of a fetch failure for the send-failed warning: timeout (AbortSignal.timeout's reason, named TimeoutError;
 * a manual abort is AbortError), the code on cause (ECONNRESET, ENOTFOUND, ERR_INVALID_URL…; an AggregateError cause without
 * its own code falls back to errors[0].code), or the error message as a last resort — URL scrubbed first and truncated
 * to 200 chars, so the credential never reaches any output.
 */
function failKind(e: unknown, url: string): string {
  // 抹 URL 的写法照 doctor.ts（局部闭包，不为此 import doctor / preflight）。 / URL scrubbing copied from doctor.ts (a local closure; not worth importing doctor / preflight for).
  const scrub = (text: string) => (url ? text.replaceAll(url, "…") : text);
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

/** 「需要你做」段的上限（按转义前的码点数计，#668 决定：先截断后转义，避免把 &amp; 切成半截）。 / The cap for the "what you need to do" section (in code points before escaping; decided in #668: clip first, escape after, so an &amp; never gets cut in half). */
const NOTIFY_ACTION_MAX = 1500;

/**
 * 把「需要你做」段截到上限：按码点（`[...s]`，代理对不劈开），超过时截到上限并追加注明。
 * Clips the "what you need to do" section to the cap: by code points (`[...s]`, never splitting a surrogate pair),
 * truncating to the cap and appending the note when over.
 */
function clipNotifyAction(action: string, note: string): string {
  const chars = [...action];
  return chars.length > NOTIFY_ACTION_MAX ? chars.slice(0, NOTIFY_ACTION_MAX).join("") + note : action;
}

/**
 * mrkdwn 转义：先 `&` 再 `<` `>`（顺序不能反，否则 &amp; 里的 & 会被再转一次）；只作用于 text 里的「需要你做」段，
 * 首行和 payload.reason 不转义（#668 决定：不带 action 的 text 要逐字不变）。
 * mrkdwn escaping: `&` first, then `<` and `>` (the order matters — otherwise the & in &amp; gets escaped again); it applies
 * only to the "what you need to do" section inside text, never to the first line or payload.reason (decided in #668: a
 * text without an action stays byte-for-byte identical).
 */
function escapeMrkdwn(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * 建发送器：POST 一条 JSON，超时 10 秒；抛错、5xx、429 时等 5 秒重试一次（`retry: false` 关掉——crashed 通知不重试，
 * 总等待仍封顶 10 秒），重试也失败（或 4xx 不重试）只 warn 一行且不带 URL、按最后一次的结果选文案，从不 reject。
 * text 是首行加可选的「需要你做」段（有 action 时；该段截断、mrkdwn 转义，payload.action 放脱敏后的原文、不转义不截断）。
 * 写法照 version.ts 的 latestVersion（fetcher / sleep 注入，测试不连网、不真睡）。
 * Builds the sender: POSTs one JSON message with a 10-second timeout; a throw, 5xx or 429 waits 5 s and retries once
 * (`retry: false` turns that off — the crashed notification doesn't retry, so its total wait still caps at 10 s); when the
 * retry also fails (or a 4xx isn't retried) it only warns one line without the URL, worded by the last attempt's result,
 * and never rejects. The text is a first line plus an optional "what you need to do" section (when an action is present;
 * that section is clipped and mrkdwn-escaped, while payload.action carries the redacted original, unescaped and unclipped).
 * Follows latestVersion in version.ts (injected fetcher / sleep; tests stay offline and don't sleep).
 */
export function createNotifier(opts: {
  url?: string;
  language: Language;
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
  return async (e) => {
    const payload: Record<string, string> = { text: M.notifyText(e.event, e.issue, e.url, e.reason), event: e.event, reason: e.reason };
    if (e.issue) payload.issue = e.issue;
    if (e.url) payload.url = e.url;
    // 有 action 才拼「需要你做」段（空串不算），payload 与现在完全相同；顺序：先截断、后转义（上限按转义前的码点数）。
    // The "what you need to do" section is appended only for a non-empty action, so the payload stays exactly as before;
    // order: clip first, escape after (the cap counts code points before escaping).
    if (e.action) {
      payload.text = `${payload.text}\n${M.notifyActionLabel}\n${escapeMrkdwn(clipNotifyAction(e.action, M.notifyActionTruncated))}`;
      payload.action = e.action;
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
      const kind = failKind(last.error, url);
      warn(t(`  ⚠ 通知发送失败（${kind}），不影响运行`, `  ⚠ Notify webhook failed (${kind}); the run continues`));
    }
  };
}
