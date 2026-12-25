// 通知分级与去重催办（#1011，父议题 #971 的 B-1；ADR 0020、GLOSSARY「通知级别」）：main.ts 的 notifier 外面套
// 一层策略包装器（policyNotifier），所有要发的通知先过它再进 webhook：
//   · 分级：需要动作 / 提醒 / 信息三级；信息级不再推送（exited 落在这级），digest / test 例外照发——digest 自带
//     每天一次的判定、test 是 doctor 的手动诊断，都不该被这层挡；
//   · 去重：同一议题同一类事件 1 小时内只推一次（键 event + issue；运行级事件不属于某个议题，只按事件）；
//   · 限额：limited 带 profiles（#1011 的 decided 评论选 A：档案名走 Notification 的可选字段、不解析 reason 文案）
//     时按模型档案去重——档案全都推过且仍留在限额表里才不推，不在限额表里（被 `sandpipe limits clear` 清掉、或
//     额度自然重置后 readLimits 丢掉过期条目）就允许再推；不带 profiles 的 limited 退回普通 1 小时去重；
//   · 催办：stuck 超 remindStuckHours、prAwaitingMerge 超 remindPrHours 仍未处理再催一次，之后每 remindEveryHours
//     催一次；「仍未处理」由 main 传入的 stillOpen 判断（stuck 看 stuckSeen、prAwaitingMerge 看 prOpenSeen——都是
//     plan 顺路记下的、还带对应标签的议题表，#1015），拿不到信息当仍未处理——催办间隔本身就是 24 小时，误判的代价封顶。
// 状态（去重时刻、已推档案、催办跟踪、最近发出的通知）落在 .sandcastle/logs/notify-state.json：包装器每次都从
// 文件重读再写回，控制进程重启后不丢；文件缺失或坏 JSON 按空状态处理，照常推送（不能因此吞掉需要动作级的通知）。
// 包装器在入口先用 deps.redact（main.ts 传 redactKnown）把 reason / action / url 脱敏再判定、再落盘——写进状态
// （催办原文、recent）和转给 webhook 的文本都是已脱敏的。判定全是纯函数，main.ts 只编排。
// Notification grading, dedup and reminders (#1011, parent #971's B-1; ADR 0020, GLOSSARY's "notification levels"): a
// policy wrapper (policyNotifier) sits around main.ts's notifier so every notification passes through it before the webhook:
//   · Grading: three levels — action / remind / info; info-level events are no longer pushed (exited lands here) except
//     digest / test, which go out as before — digest has its own once-a-day check and test is doctor's manual probe,
//     neither should be gated here;
//   · Dedup: the same event on the same ticket pushes at most once per hour (key event + issue; run-level events belong
//     to no ticket and dedupe by event alone);
//   · Limits: a limited event carrying profiles (decided in #1011's comment, option A: profile names ride an optional
//     Notification field, the reason text is never parsed) dedupes per profile — it is suppressed only when every profile
//     was already pushed and still sits in the limits table, and pushes again once a profile is out of the table (removed
//     by `sandpipe limits clear`, or its entry expired and readLimits dropped it); a limited event without profiles falls
//     back to the ordinary 1-hour dedup;
//   · Reminders: a stuck older than remindStuckHours or a prAwaitingMerge older than remindPrHours is pushed once more
//     while still unhandled, then once per remindEveryHours; "still unhandled" is what main's stillOpen callback says
//     (stuck reads stuckSeen and prAwaitingMerge reads prOpenSeen (#1015) — both are the tables of tickets still
//     carrying the matching label, recorded from the listing plan fetches anyway) — unavailable information counts as
//     unhandled, and since reminder spacing is 24 hours a misjudgment is bounded.
// The state (dedup times, pushed profiles, reminder tracking, recently sent notifications) lives in
// .sandcastle/logs/notify-state.json: the wrapper rereads the file and writes it back on every call, so a control-process
// restart loses nothing; a missing file or broken JSON counts as empty and pushing continues (an action-level notification
// must never be swallowed over it). The wrapper redacts reason / action / url at its entry via deps.redact (main.ts passes
// redactKnown) before judging and persisting — everything written into the state (reminder texts, recent) and handed to the
// webhook is already redacted. All decisions are pure functions; main.ts only orchestrates.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { t } from "./term.ts";
import type { Notification, Notifier, NotifyEvent } from "./notify.ts";
import { readLimits } from "./models.ts";

/** 通知级别：需要动作 / 提醒 / 信息（GLOSSARY「通知级别」）。 / The notification level: action / remind / info (GLOSSARY's "notification levels"). */
export type NotifyLevel = "action" | "remind" | "info";

/**
 * 分级（ADR 0020，GLOSSARY 同一张表）：需要动作 = 不处理流水线就停在那里（stuck、main 坏了、PR 等合并、控制进程崩溃、
 * 留 PR 给人）；提醒 = 流水线在降速或空转（限额、预算、连续调度失败、磁盘不足、临时错误反复、控制进程空转、要人分诊）；
 * 信息 = 正常退出、每日摘要、测试消息。
 * The levels (ADR 0020, the same table as GLOSSARY): action = the pipeline stalls right there unless handled (stuck,
 * broken main, a PR awaiting merge, a crash, a PR left for a human); remind = the pipeline is slowing down or idling
 * (limits, budget, failing schedule, low disk, repeating transient errors, an idle controller, needs-triage);
 * info = a normal exit, the daily digest, a test message.
 */
export function levelOf(event: NotifyEvent): NotifyLevel {
  switch (event) {
    case "stuck":
    case "mainBroken":
    case "prAwaitingMerge":
    case "crashed":
    case "leftForHuman":
      return "action";
    case "limited":
    case "budget":
    case "scheduleFailing":
    case "diskLow":
    case "transientRepeated":
    case "controllerIdle":
    case "needsTriage":
      return "remind";
    case "exited":
    case "digest":
    case "test":
      return "info";
  }
}

/** 四个催办 / 去重阈值（ADR 0020：都可配，默认 60 分钟 / 4 小时 / 2 小时 / 24 小时）。 / The four dedup / reminder thresholds (ADR 0020: all configurable, defaulting to 60 minutes / 4 hours / 2 hours / 24 hours). */
export interface NotifyThresholds {
  /** 同一议题同一类事件的去重窗（分钟）。 / The dedup window for one event on one ticket, in minutes. */
  dedupeMinutes: number;
  /** stuck 通知发出后多久仍没处理就催（小时）。 / How long after a stuck notification, unhandled, before the reminder, in hours. */
  remindStuckHours: number;
  /** prAwaitingMerge 通知发出后多久仍没处理就催（小时）。 / How long after a prAwaitingMerge notification, unhandled, before the reminder, in hours. */
  remindPrHours: number;
  /** 第一次催办之后的催办间隔（小时）。 / The reminder spacing after the first reminder, in hours. */
  remindEveryHours: number;
}

/** 阈值默认值（ADR 0020）：60 / 4 / 2 / 24。 / The threshold defaults (ADR 0020): 60 / 4 / 2 / 24. */
export const DEFAULT_NOTIFY_THRESHOLDS: NotifyThresholds = { dedupeMinutes: 60, remindStuckHours: 4, remindPrHours: 2, remindEveryHours: 24 };

/** 状态文件的落盘位置（root 下的相对路径；digest.json 同目录，pruneLogDir 只清第一层 *.log、不碰它）。 / Where the state persists (relative to root; same directory as digest.json, and pruneLogDir only removes first-level *.log, never touching it). */
export const NOTIFY_STATE_FILE = ".sandcastle/logs/notify-state.json";

/** 状态里保留的最近发出通知条数上限（#1016 的控制台要读；50 条封顶，digest 的 action 一条可到 1500 码点，不能不设上限）。 / How many recently sent notifications the state keeps (the #1016 console reads it); capped at 50 — a digest's action can reach 1500 code points, so no unbounded growth. */
export const NOTIFY_RECENT_MAX = 50;

/** 会催办的两类事件：只有这两类有「超时仍未处理」的语义（ADR 0020）。 / The two events that remind: only these carry the "overdue and still unhandled" semantics (ADR 0020). */
const REMINDER_EVENTS = ["stuck", "prAwaitingMerge"] as const;

/** REMINDER_EVENTS 里的成员。 / A member of REMINDER_EVENTS. */
type ReminderEvent = (typeof REMINDER_EVENTS)[number];

const isReminderEvent = (event: string): event is ReminderEvent => (REMINDER_EVENTS as readonly string[]).includes(event);

/** 催办跟踪的一条：原通知的要点（已脱敏）加两次发送的时刻。「reminded」区分第一窗（4h / 2h）和之后的 24 小时窗。 / One reminder entry: the original notification's essentials (redacted) plus the send times. "reminded" tells the first window (4h / 2h) from the later 24-hour ones. */
export interface NotifyReminder {
  event: ReminderEvent;
  issue: string;
  /** 最近一次发送（首次或催办）的时刻。 / When the latest send (first or reminder) happened. */
  at: number;
  /** 已经催办过至少一次。 / At least one reminder has gone out. */
  reminded: boolean;
  reason: string;
  url?: string;
  action?: string;
}

/** 最近发出的一条通知（已脱敏，#1016 的控制台读）。 / One recently sent notification (redacted; read by the #1016 console). */
export interface NotifyRecent {
  event: NotifyEvent;
  issue?: string;
  url?: string;
  reason: string;
  action?: string;
  at: number;
}

/** notify-state.json 的状态。 / The notify-state.json state. */
export interface NotifyState {
  /** 去重键 → 最近一次发送的时刻。 / Dedup key → when it was last sent. */
  lastSent: Record<string, number>;
  /** limited 的去重键 → 已推过的模型档案名（不在限额表里的会在 decide 里删掉）。 / A limited event's dedup key → profile names already pushed (ones no longer in the limits table are dropped by decide). */
  limitedProfiles: Record<string, string[]>;
  /** 催办跟踪，键同去重键。 / Reminder tracking, keyed like the dedup keys. */
  reminders: Record<string, NotifyReminder>;
  /** 最近发出的通知，新的在前，最多 NOTIFY_RECENT_MAX 条。 / Recently sent notifications, newest first, capped at NOTIFY_RECENT_MAX. */
  recent: NotifyRecent[];
}

/** 空状态（文件缺失、坏 JSON、形状不对时的回落）。 / The empty state (the fallback for a missing file, broken JSON or a wrong shape). */
const emptyState = (): NotifyState => ({ lastSent: {}, limitedProfiles: {}, reminders: {}, recent: [] });

/**
 * 读回落盘状态：照 parseDigestState 的回落写法（ADR 0013，未知字段忽略、坏形状整体当空）。recent 只留形状齐全的
 * 条目并封顶；reminders 只留事件认得出、issue 非空、时刻是数字的条目。
 * Reads the persisted state back: parseDigestState's fallback style (ADR 0013, unknown fields ignored, a wrong shape
 * falls back wholesale). recent keeps only well-shaped entries and stays capped; reminders keep only entries whose
 * event is known, whose issue is a non-empty string and whose time is a number.
 */
export function parseNotifyState(raw: unknown): NotifyState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyState();
  const o = raw as Record<string, unknown>;
  const nums: Record<string, number> = {};
  if (typeof o.lastSent === "object" && o.lastSent !== null && !Array.isArray(o.lastSent))
    for (const [key, value] of Object.entries(o.lastSent)) if (typeof value === "number") nums[key] = value;
  const limited: Record<string, string[]> = {};
  if (typeof o.limitedProfiles === "object" && o.limitedProfiles !== null && !Array.isArray(o.limitedProfiles))
    for (const [key, value] of Object.entries(o.limitedProfiles))
      if (Array.isArray(value) && value.every((v) => typeof v === "string")) limited[key] = value;
  const reminders: Record<string, NotifyReminder> = {};
  if (typeof o.reminders === "object" && o.reminders !== null && !Array.isArray(o.reminders))
    for (const [key, value] of Object.entries(o.reminders)) {
      if (typeof value !== "object" || value === null) continue;
      const r = value as Record<string, unknown>;
      const event = r.event;
      if (typeof event !== "string" || !isReminderEvent(event) || typeof r.issue !== "string" || r.issue === "" || typeof r.at !== "number" || typeof r.reason !== "string" || typeof r.reminded !== "boolean") continue;
      reminders[key] = {
        event,
        issue: r.issue,
        at: r.at,
        reminded: r.reminded,
        reason: r.reason,
        ...(typeof r.url === "string" ? { url: r.url } : {}),
        ...(typeof r.action === "string" ? { action: r.action } : {}),
      };
    }
  const recent: NotifyRecent[] = [];
  if (Array.isArray(o.recent))
    for (const item of o.recent) {
      if (typeof item !== "object" || item === null) continue;
      const r = item as Record<string, unknown>;
      if (typeof r.event !== "string" || typeof r.reason !== "string" || typeof r.at !== "number") continue;
      recent.push({
        event: r.event as NotifyEvent,
        reason: r.reason,
        at: r.at,
        ...(typeof r.issue === "string" ? { issue: r.issue } : {}),
        ...(typeof r.url === "string" ? { url: r.url } : {}),
        ...(typeof r.action === "string" ? { action: r.action } : {}),
      });
      if (recent.length >= NOTIFY_RECENT_MAX) break;
    }
  return { lastSent: nums, limitedProfiles: limited, reminders, recent };
}

/** 读状态：文件不在、坏 JSON 或形状不对都当空（try/catch，照 readDigestState）。 / Reads the state: a missing file, broken JSON or a wrong shape all count as empty (try/catch, as readDigestState). */
export function readNotifyState(root: string): NotifyState {
  try {
    return parseNotifyState(JSON.parse(readFileSync(join(root, NOTIFY_STATE_FILE), "utf8")));
  } catch {
    return emptyState();
  }
}

/**
 * 写状态：先建目录（第一次运行还没有 logs/）再原子写（带 pid 的临时文件加 rename，照 models.ts 的 writeLimits——
 * CLI 和控制进程同时写不互相顶掉对方的临时文件）。写失败只警告、不抛：催办 / 去重的状态丢一轮，最坏重启后多发一次
 * 通知，同 digest 的取舍；不能让状态层的问题挡住通知本身或调度循环。
 * Writes the state: mkdir first (a first run has no logs/ yet), then an atomic write (a pid-suffixed temp file plus
 * rename, as writeLimits in models.ts — the CLI and the control process writing at once never clobber each other's temp
 * files). A failed write only warns and never throws: one pass of reminder / dedup state lost, at worst one extra
 * notification after a restart — the same trade as digest's; a broken state layer must never block the notification
 * itself or the scheduling loop.
 */
export function writeNotifyState(root: string, s: NotifyState): void {
  const file = join(root, NOTIFY_STATE_FILE);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(s)}\n`);
    renameSync(tmp, file);
  } catch (e) {
    console.warn(t(`  ⚠ 通知去重状态没写进 ${NOTIFY_STATE_FILE}：${e instanceof Error ? e.message : String(e)}`, `  ⚠ Couldn't write the notification dedup state to ${NOTIFY_STATE_FILE}: ${e instanceof Error ? e.message : String(e)}`));
  }
}

/** 去重键：带议题的事件用「event#issue」，运行级事件（没有议题）只按事件。 / The dedup key: "event#issue" for events with a ticket, the event alone for run-level ones (no ticket). */
const dedupeKey = (e: Pick<Notification, "event" | "issue">): string => (e.issue === undefined ? e.event : `${e.event}#${e.issue}`);

/**
 * 发不发这条通知（纯函数，不改传入的 state）：开头先把已不在限额表里的档案从推过名单里删掉；info 级只放行
 * digest 和 test；limited 带 profiles 时按档案去重（limits 是包装器读 readLimits 后传进来的当前限额里的档案名
 * 集合，decide 自己不做 IO）；其余按 event + issue 做 1 小时去重。发送的 stuck / prAwaitingMerge 记一条催办
 * 跟踪；发送的通知进 recent（已脱敏，封顶）。
 * Whether this notification sends (pure, never mutates the given state): profiles no longer in the limits table are
 * dropped from the pushed lists first; info level lets only digest and test through; a limited event with profiles
 * dedupes per profile (limits is the set of profile names currently in the limits table, read by the wrapper via
 * readLimits and passed in — decide does no IO itself); everything else dedupes by event + issue over one hour.
 * A sent stuck / prAwaitingMerge records a reminder entry; a sent notification enters recent (capped — the text is what
 * the caller passed, and policyNotifier redacts at its entry before calling this).
 */
export function decide(state: NotifyState, e: Notification, now: number, cfg: NotifyThresholds, limits: ReadonlySet<string>): { send: boolean; state: NotifyState } {
  const s: NotifyState = { lastSent: { ...state.lastSent }, limitedProfiles: { ...state.limitedProfiles }, reminders: { ...state.reminders }, recent: [...state.recent] };
  // 每次调用都先把已不在限额表里的档案从推过名单里删掉——不只 limited 分支：`limits clear` 或额度自然重置
  // （readLimits 丢掉过期条目）之后，中间的任何一条通知都会刷新这份名单，档案再次撞限额时照常再推。
  // Every call first drops profiles no longer in the limits table from the pushed lists — not only in the limited
  // branch: after `limits clear` or a natural reset (readLimits drops expired entries) any notification in between
  // refreshes the lists, so a profile that hits its limit again pushes anew.
  for (const [k, pushed] of Object.entries(s.limitedProfiles)) {
    const kept = pushed.filter((p) => limits.has(p));
    if (kept.length === pushed.length) continue;
    if (kept.length === 0) delete s.limitedProfiles[k];
    else s.limitedProfiles[k] = kept;
  }
  if (levelOf(e.event) === "info") {
    // exited 不再推送（ADR 0020：信息级只进摘要）；digest / test 自带节流或属手动诊断，不做去重、不进状态。
    // exited is no longer pushed (ADR 0020: info goes into the digest only); digest / test carry their own throttling
    // or are manual probes — no dedup here and nothing recorded in the state.
    return { send: e.event === "digest" || e.event === "test", state: s };
  }
  const key = dedupeKey(e);
  if (e.event === "limited" && e.profiles !== undefined && e.profiles.length > 0) {
    // 按档案去重：不在限额表里的档案已在开头删掉（清掉或重置后才允许再推），剩下的全都推过才不推；推了就把这次
    // 涉及的档案并进去，同时记普通去重时刻（同一议题不带 profiles 的 limited —— prep 限额 —— 一小时内也不重复推；
    // 档案分支不受它影响，清除后照样立刻再推）。
    // Dedup per profile: profiles no longer in the limits table were already dropped above (only a cleared profile may
    // push again), and the push is held only when every remaining one was already pushed; on a push merge this call's
    // profiles in, and also record the ordinary dedup time so a profiles-less limited for the same ticket (prep's) stays
    // silent within the hour; the profile branch itself never consults it — a cleared profile pushes again right away.
    const pushed = s.limitedProfiles[key] ?? [];
    if (e.profiles.every((p) => pushed.includes(p))) return { send: false, state: s };
    s.limitedProfiles[key] = [...new Set([...pushed, ...e.profiles])];
    s.lastSent[key] = now;
  } else {
    const last = s.lastSent[key];
    if (last !== undefined && now - last < cfg.dedupeMinutes * 60_000) return { send: false, state: s };
    s.lastSent[key] = now;
  }
  if (isReminderEvent(e.event) && e.issue !== undefined) {
    const prior = s.reminders[key];
    // 已有跟踪条目的再发送（催办本身、或人摘掉又打回 stuck 前的重发）按已催过算，下一窗从现在起 24 小时；全新
    // 的一次 stuck / prAwaitingMerge 重新给第一窗（4h / 2h）。人处理过（stillOpen false）的条目在 dueReminders 删掉，
    // 之后的 stuck 是新的一次、重新计时。
    // A resend with an existing entry (a reminder itself, or a re-send before a human re-stuck it) counts as reminded —
    // the next window is 24 hours from now; a brand-new stuck / prAwaitingMerge gets the first window again (4h / 2h).
    // Entries a human handled (stillOpen false) are deleted in dueReminders, so a later stuck is a fresh one and times anew.
    s.reminders[key] = { event: e.event, issue: e.issue, at: now, reminded: prior !== undefined, reason: e.reason, ...(e.url !== undefined ? { url: e.url } : {}), ...(e.action !== undefined ? { action: e.action } : {}) };
  }
  s.recent = [{ event: e.event, issue: e.issue, url: e.url, reason: e.reason, action: e.action, at: now }, ...s.recent].slice(0, NOTIFY_RECENT_MAX);
  return { send: true, state: s };
}

/**
 * 催办扫描（纯函数，不改传入的 state）：到点的（第一窗或 24 小时窗已满）且 stillOpen 说仍未处理的，作为要发的
 * 通知返回——照常经 notifier / decide 发出，decide 会更新跟踪条目，下一个窗口从那时起算；stillOpen 说已处理（人摘了
 * stuck 等）的条目删掉，不再催；事件认不出、窗口没到的条目原样保留。
 * The reminder scan (pure, never mutates the given state): entries whose window has elapsed (the first or a 24-hour one)
 * and that stillOpen calls unhandled come back as notifications to send — they go out through notifier / decide as usual,
 * and decide updates the tracking entry so the next window starts from then; entries stillOpen calls handled (a human
 * removed stuck, say) are deleted and stop reminding; entries with an unknown event or an unelapsed window stay as they are.
 */
export function dueReminders(state: NotifyState, now: number, cfg: NotifyThresholds, stillOpen: (event: NotifyEvent, issue: string) => boolean): { due: Notification[]; state: NotifyState } {
  const s: NotifyState = { lastSent: { ...state.lastSent }, limitedProfiles: { ...state.limitedProfiles }, reminders: { ...state.reminders }, recent: [...state.recent] };
  const due: Notification[] = [];
  for (const [key, r] of Object.entries(state.reminders)) {
    if (!isReminderEvent(r.event)) {
      // 旧版本或手改文件里的认不出的事件：丢掉，别永远留着。 / An event an older version or a hand edit wrote that we
      // can't recognize: drop it instead of keeping it forever.
      delete s.reminders[key];
      continue;
    }
    const hours = r.reminded ? cfg.remindEveryHours : r.event === "stuck" ? cfg.remindStuckHours : cfg.remindPrHours;
    if (now - r.at < hours * 3_600_000) continue;
    if (stillOpen(r.event, r.issue)) {
      due.push({ event: r.event, issue: r.issue, url: r.url, reason: r.reason, ...(r.action !== undefined ? { action: r.action } : {}) });
    } else {
      delete s.reminders[key];
    }
  }
  return { due, state: s };
}

/**
 * 策略包装器：每条通知读一次状态 → decide → 写回状态 → 放行的交给内层发送器。入口先用 deps.redact 把 reason /
 * action / url 脱敏再判定、再落盘（评审 #1021 打回：包装器套在 redactingNotifier 之外，decide 看到的原文会原样
 * 写进状态文件）——状态里的文本和转给内层的文本都是脱敏后的，main.ts 的 redactingNotifier 对后者再脱敏一次是幂
 * 等的。状态读不回（缺文件、坏 JSON）按空状态处理、照常推送；写不进去 writeNotifyState 自己只警告。当前限额里的
 * 档案名集合每次现读 readLimits（#634：文件是真相源，CLI 的 `sandpipe limits clear` 一分钟内被感知）。
 * The policy wrapper: per notification, read the state once → decide → write it back → hand the approved ones to the
 * inner notifier. The entry first redacts reason / action / url via deps.redact before judging and persisting (the
 * #1021 review rejection: with the wrapper outside redactingNotifier, what decide saw landed in the state file
 * verbatim) — the state's text and what goes to the inner notifier are both redacted, and main.ts's redactingNotifier
 * redacting the latter again is idempotent. A state that can't be read (missing file, broken JSON) counts as empty and
 * pushing continues; a state that can't be written only warns (writeNotifyState's own behaviour). The set of profile
 * names currently limited is reread via readLimits on every call (#634: the file is the truth, and the CLI's
 * `sandpipe limits clear` is noticed within a minute).
 */
export function policyNotifier(inner: Notifier, deps: { now: () => number; root: string; cfg: NotifyThresholds; limitNames?: () => ReadonlySet<string>; redact: (s: string) => string }): Notifier {
  const limitNames = deps.limitNames ?? (() => new Set(readLimits(deps.root).keys()));
  const { redact } = deps;
  return async (e) => {
    const clean: Notification = { ...e, reason: redact(e.reason), ...(e.action !== undefined ? { action: redact(e.action) } : {}), ...(e.url !== undefined ? { url: redact(e.url) } : {}) };
    const r = decide(readNotifyState(deps.root), clean, deps.now(), deps.cfg, limitNames());
    writeNotifyState(deps.root, r.state);
    if (r.send) await inner(clean);
  };
}
