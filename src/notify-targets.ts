// 多目标推送（#1013，ADR 0020）：notify.targets 的一组目标，每个目标有自己的格式（generic / slack / feishu）、URL 变量、
// 可选的飞书签名密钥变量和最低推送级别。这里放纯的数据与格式函数（签名、payload、级别过滤）和多目标发送器——发送、
// 重试、超时、警告都复用 notify.ts 的 createNotifier，单个目标失败只警告、不影响其他目标、也从不 reject。
// URL 和签名密钥都是凭据：只在 main.ts 里读（readNotifyUrl）、逐个 registerSecret 并进沙箱凭据清空列表
// （notifyEnvKeys 的输出），不进日志、错误信息和沙箱 env。
// Multiple push targets (#1013, ADR 0020): a group of notify.targets entries, each with its own format (generic / slack /
// feishu), URL variable, optional Feishu signing-secret variable and minimum push level. This module holds the pure data
// and formatting helpers (signing, payloads, level filtering) and the multi-target sender — sending, retries, timeouts and
// warnings all reuse notify.ts's createNotifier; one target failing only warns, never blocks the others and never rejects.
// Target URLs and signing secrets are credentials: read only in main.ts (readNotifyUrl), each registered via
// registerSecret and fed into the sandbox credential-clear list (notifyEnvKeys' output) — never into logs, error output
// or the sandbox env.

import { createHmac } from "node:crypto";
import type { Language } from "./i18n.ts";
import { createNotifier, type Notification, type Notifier, type NotifyEvent } from "./notify.ts";
import { levelOf, type NotifyLevel } from "./notify-policy.ts";

/** 一个推送目标的配置（ProjectProfile.notify.targets 的一项）；minLevel 解析时补默认值。 / One push target's config (an entry of ProjectProfile.notify.targets); minLevel gets its default filled in at resolve time. */
export interface NotifyTarget {
  /** 消息体格式：generic 原样 JSON（自建接收端）、Slack incoming webhook、飞书群机器人。 / The message-body format: generic verbatim JSON (self-built receivers), a Slack incoming webhook, or a Feishu group bot. */
  format: "generic" | "slack" | "feishu";
  /** URL 所在的 .sandcastle/.env 变量名。 / The .sandcastle/.env variable holding the URL. */
  env: string;
  /** 可选，飞书签名密钥所在的变量名。 / Optional: the variable holding the Feishu signing secret. */
  secretEnv?: string;
  /** 最低推送级别；不写由 profile 解析补 "remind"。 / The minimum push level; profile resolution fills "remind" when unset. */
  minLevel?: NotifyLevel;
}

/** 解析后的目标：minLevel 已补默认值。 / A resolved target: minLevel has its default filled in. */
export type ResolvedNotifyTarget = NotifyTarget & { minLevel: NotifyLevel };

/**
 * 凭据清空列表（#1013）：notify.env 的变量名加全部目标的 env / secretEnv，按出现顺序去重——写进
 * containerCredentialsCleared（沙箱 env 置空串）和 credentialUniverse 的 exclude（任何阶段都不注入）。
 * 写了 targets 时 notify.env 不再合成目标，但它的变量名照样进这份列表。
 * The credential-clear list (#1013): notify.env's variable name plus every target's env / secretEnv, deduped in order of
 * appearance — fed into containerCredentialsCleared (blanked in the sandbox env) and credentialUniverse's exclude
 * (injected for no phase). With targets written, notify.env no longer synthesizes a target, but its variable still
 * joins this list.
 */
export function notifyEnvKeys(notify: { env: string; targets: NotifyTarget[] }): string[] {
  const out: string[] = [];
  for (const key of [notify.env, ...notify.targets.flatMap((t) => (t.secretEnv ? [t.env, t.secretEnv] : [t.env]))]) {
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * 飞书群机器人的签名（自定义机器人的「签名校验」）：HMAC-SHA256，key 为 `${timestamp}\n${secret}`、消息为空串，
 * 结果 base64；时间戳单位是秒（飞书允许正负 1 小时，重试用同一个 payload 也在窗口内）。
 * The Feishu group bot's signature (custom bots' signature verification): HMAC-SHA256 with key `${timestamp}\n${secret}`,
 * an empty message and base64 output; the timestamp is in seconds (Feishu allows ±1 hour, so a retry reusing the same
 * payload stays inside the window).
 */
export function feishuSign(timestampSec: number, secret: string): string {
  return createHmac("sha256", `${timestampSec}\n${secret}`).update("").digest("base64");
}

/**
 * 飞书 text 消息的 payload；配了签名密钥时带 timestamp（字符串、秒）和 sign，没配时两个键都不带。
 * The payload of a Feishu text message; with a signing secret it carries timestamp (a string, in seconds) and sign,
 * without one it carries neither key.
 */
type FeishuPayload = { timestamp?: string; sign?: string; msg_type: "text"; content: { text: string } };
// 两个重载：要么只给 text，要么 timestamp 与 sign 一起给——不会出现有 timestamp、没有 sign 的组合（#1013 review）。
// Two overloads: text alone, or timestamp and sign together — never a timestamp without a sign (#1013 review).
export function feishuPayload(text: string): FeishuPayload;
export function feishuPayload(text: string, timestampSec: number, sign: string): FeishuPayload;
export function feishuPayload(text: string, timestampSec?: number, sign?: string): FeishuPayload {
  return timestampSec === undefined || sign === undefined
    ? { msg_type: "text", content: { text } }
    : { timestamp: String(timestampSec), sign, msg_type: "text", content: { text } };
}

/** Slack incoming webhook 的 payload：就是 { text }。 / A Slack incoming webhook's payload: just { text }. */
export function slackPayload(text: string): { text: string } {
  return { text };
}

/**
 * 事件的级别过不过目标的 minLevel：test 事件恒放行（#1014 的 notify --test 要能发到缺省目标），其余按
 * levelOf 的级别比——action 最高，minLevel 是 action 的目标只收 action 级，info 的目标全收。
 * Whether an event's level clears a target's minLevel: test events always pass (#1014's notify --test must reach
 * default-configured targets), everything else compares by levelOf's ranking — action is highest, so a target with
 * minLevel action only takes action-level events and one with info takes them all.
 */
export function passesMinLevel(event: NotifyEvent, minLevel: NotifyLevel): boolean {
  if (event === "test") return true;
  const rank: Record<NotifyLevel, number> = { action: 2, remind: 1, info: 0 };
  return rank[levelOf(event)] >= rank[minLevel];
}

/**
 * 多目标发送器（#1013）：先按每个目标的 minLevel 过滤，再对剩下的每个目标用一个 createNotifier 发
 * （format / 签名密钥 / 注入项逐个带过去），Promise.allSettled 汇合——createNotifier 从不 reject，这里只是兜底
 * 「单个目标失败只 warn、不影响其他目标、也从不 reject」。没有 URL 的目标是空操作（createNotifier 自己处理）。
 * The multi-target sender (#1013): filter by each target's minLevel first, then send through one createNotifier per
 * remaining target (format, signing secret and injections carried over one by one), joined with Promise.allSettled —
 * createNotifier never rejects, and this is the backstop keeping "one target failing only warns, never blocks the
 * others and never rejects". A target without a URL is a no-op (createNotifier handles that itself).
 */
export function createMultiNotifier(
  targets: { target: NotifyTarget; url?: string; secret?: string }[],
  opts: { language: Language; fetcher?: typeof fetch; warn?: (line: string) => void; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Notifier {
  const senders = targets.map(({ target, url, secret }) => ({
    minLevel: target.minLevel ?? "remind",
    send: createNotifier({ url, language: opts.language, format: target.format, secret, now: opts.now, fetcher: opts.fetcher, warn: opts.warn, sleep: opts.sleep }),
  }));
  return async (e: Notification) => {
    await Promise.allSettled(senders.filter((s) => passesMinLevel(e.event, s.minLevel)).map((s) => s.send(e)));
  };
}
