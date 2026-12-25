// 每日待办汇总（#700，父议题 #674 / #667 的通知系列）：控制进程每轮都判一次到点没到（main.ts 的主循环里放在
// if (busy() < MAX_PARALLEL) 之前——放进 if 会被预检失败的 continue 跳过，也走不到空位全满的分支），到点且当天
// 没发过时，把 gather 来的输入（todo.ts 的 gatherTodoInput）经 buildTodo 出清单、renderTodoMrkdwn 渲染成 digest
// 事件的「需要你做」段发到 webhook；清单空不发、但记为已发。「今天已发」落在 .sandcastle/logs/digest.json
// （{ "lastSent": "YYYY-MM-DD" }）：读不回当没有，最坏多发一次——控制进程没在跑的那天本来就不发，由
// `sandpipe todo` 补位（父议题 #667 已定的技术决定）。digest 不属于某个议题：通知不带 issue，也不写 events.jsonl
// （那里只记失败，见 src/events.ts 头注释）。判定和落盘的纯函数都在本模块，main.ts 只编排。
// The daily to-do digest (#700, the notification series of parents #674 / #667): every scheduling pass checks
// whether it's due (main.ts's loop calls this before if (busy() < MAX_PARALLEL) — inside the if, the preflight
// failure's continue would skip it, and the fully-busy branch would never reach it); once due and not yet sent
// today, the gathered input (gatherTodoInput in todo.ts) goes through buildTodo and renderTodoMrkdwn into a digest
// event's "what you need to do" section on the webhook; an empty list sends nothing but still counts as sent.
// "Sent today" lives in .sandcastle/logs/digest.json ({ "lastSent": "YYYY-MM-DD" }): unreadable counts as never,
// the worst case being one extra send — a day the control process isn't running sends nothing anyway, and
// `sandpipe todo` fills in (the decided answer on parent #667). The digest belongs to no ticket: the notification
// carries no issue and nothing goes into events.jsonl (failures only, per src/events.ts's header). The decisions
// and the persistence live here as pure functions; main.ts only orchestrates.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { messages } from "./i18n.ts";
import type { Notifier } from "./notify.ts";
import { termLanguage, t } from "./term.ts";
import { buildTodo, renderTodoMrkdwn } from "./todo.ts";

/** 「今天已发」的落盘位置（root 下的相对路径；pruneLogDir 只清第一层 *.log，不会删它）。 / Where "sent today" is persisted (relative to root; pruneLogDir only removes first-level *.log and never touches it). */
export const DIGEST_FILE = ".sandcastle/logs/digest.json";

/** 本地日期 YYYY-MM-DD。不能截 ISO 串前 10 位——本地日期和 UTC 日期常常不是同一天（同 src/usage-report.ts 的 localDay，各自定义、那份不导出）。 / The local date as YYYY-MM-DD. An ISO string's first 10 characters won't do — the local date is often not the UTC date (same as src/usage-report.ts's localDay, defined separately since that one isn't exported). */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 读回落盘状态：形状不对（非对象、lastSent 不是 YYYY-MM-DD）整体当空，未知字段忽略（ADR 0013：旧版本写的、
 * 新版本多写的字段互不挡）。照 parseMainCheck 的回落写法。
 * Reads the persisted state back: a wrong shape (not an object, or lastSent not YYYY-MM-DD) falls back to empty
 * wholesale, unknown fields ignored (ADR 0013: fields written by old and newer versions never block each other).
 * Follows parseMainCheck's fallback style.
 */
export function parseDigestState(raw: unknown): { lastSent?: string } {
  if (typeof raw !== "object" || raw === null) return {};
  const lastSent = (raw as Record<string, unknown>).lastSent;
  // 月份 01–12、日子 01–31；更细的真实日期（2 月 30）不校验：不是我们自己写的坏值顶多让今天判成「没发过」、
  // 多发一次，fail-safe。
  // Months 01–12 and days 01–31; a finer real-date check (Feb 30) isn't done: a bad value we didn't write at worst
  // makes today count as "not sent" and sends once more — fail-safe.
  return typeof lastSent === "string" && /^\d{4}-(0\d|1[0-2])-([0-2]\d|3[01])$/.test(lastSent) ? { lastSent } : {};
}

/** 读状态：文件不在、坏 JSON 或形状不对都当没有（try/catch，照 main.ts 的 readMainCheck）。 / Reads the state: a missing file, broken JSON or a wrong shape all count as none (try/catch, as main.ts's readMainCheck). */
export function readDigestState(root: string): { lastSent?: string } {
  try {
    return parseDigestState(JSON.parse(readFileSync(join(root, DIGEST_FILE), "utf8")));
  } catch {
    return {};
  }
}

/** 写状态：先建目录（第一次运行还没有 logs/）再写文件，照 main.ts 的 writeMainCheck。 / Writes the state: mkdir first (a first run has no logs/ yet), then the file — as main.ts's writeMainCheck. */
export function writeDigestState(root: string, s: { lastSent?: string }): void {
  const path = join(root, DIGEST_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(s)}\n`);
}

/**
 * 到点判定（纯）：`at` 是 false 永远不发；本地时间到了 `at`（含正好等于）且 `lastSent` 不是今天才发。晚于设定
 * 时间才跑到的（进程晚启动、sleepUntil 推迟）当天照样补发。`at` 已由 resolveDigestAt 校验成零填充的 24 小时制
 * HH:MM，两边同格式，字典序比较即时间比较。
 * The due check (pure): a false `at` never sends; it sends only once the local time has reached `at` (equal
 * included) and `lastSent` isn't today. A pass arriving later than the set time (a late-starting process, a
 * delayed sleepUntil) still sends that day. `at` is already validated by resolveDigestAt into zero-padded 24-hour
 * HH:MM; with both sides in the same format, lexicographic order is time order.
 */
export function digestDue(now: number, at: string | false, lastSent?: string): boolean {
  if (at === false) return false;
  const d = new Date(now);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return hhmm >= at && lastSent !== localDay(now);
}

/** 模块内存里的一份「已发日期」：和文件里的值一起看，写文件失败时下一轮不至于重发。 / The in-memory copy of the "sent date": consulted alongside the file's, so a failed write doesn't resend next pass. */
let memoryLastSent: string | undefined;

/**
 * 到点就发一条每日待办汇总：没到点（含 at 为 false、当天已发——文件或内存任一份记着今天都算）返回 false。到点后
 * 先收集（gather 会同步调 forge，可能抛错——只警告一行、不记已发，下一轮再试）；清单空不发但记已发；不空发一条
 * digest 事件——件数写在 reason 首行（action 会在 notify.ts 截到 1500 码点，清单里数不出来），清单在 action。
 * 内存那份「已发」在 notify 之前就置上（调用方用 void 调、不等它，notify 在途的几秒里下一轮就进来了）。发送
 * 失败也算已发（notifier 自己重试一次并警告，从不 reject）；写 digest.json 失败只警告（内存那份已挡住本次
 * 运行内的重发，重启后可能多发一次）。返回是否真的发了一条。
 * Sends one daily to-do digest when due: not due (a false at, or already sent today — either the file or the
 * memory copy recording today counts) returns false. Once due it gathers first (gather calls the forge
 * synchronously and may throw — one warning line, nothing recorded as sent, retried next pass); an empty list
 * sends nothing but is recorded as sent; a non-empty one sends a digest event — the counts go in the reason's
 * first line (the action clips at 1500 code points in notify.ts, so they can't be counted there), the list in
 * the action. The in-memory "sent" is set before notify (the caller invokes this with void, so the next pass
 * arrives within the seconds notify is in flight). A failed send still counts as sent (the notifier retries once,
 * warns and never rejects); a failed digest.json write only warns (the memory copy already blocks resends within
 * this run; a restart might send one extra). Returns whether a digest was actually sent.
 */
export async function maybeSendDigest(deps: {
  at: string | false;
  now: number;
  root: string;
  gather: () => Parameters<typeof buildTodo>[0];
  notify: Notifier;
  warn: (s: string) => void;
}): Promise<boolean> {
  const today = localDay(deps.now);
  if (!digestDue(deps.now, deps.at, readDigestState(deps.root).lastSent) || memoryLastSent === today) return false;
  let input: Parameters<typeof buildTodo>[0];
  try {
    input = deps.gather();
  } catch {
    deps.warn(t("  ⚠ 收集待办汇总失败，这一轮不发，下一轮再试", "  ⚠ Couldn't gather the to-do digest; not sent this pass, retried next pass"));
    return false;
  }
  const items = buildTodo(input);
  // 「已发」在 notify 之前就记进内存：main.ts 用 void 调本函数、不等它，下一轮会在 notify 在途的几秒里进来；
  // 发送失败也算已发（notifier 从不 reject），提前置位语义不变，只挡住同一天重复发。
  // "Sent" goes into memory before notify: main.ts calls this with void and doesn't wait, so the next pass arrives
  // within the seconds notify is in flight; a failed send counts as sent anyway (the notifier never rejects), so
  // recording early keeps the semantics and only blocks a same-day duplicate.
  memoryLastSent = today;
  if (items.length > 0) {
    const overdue = items.filter((x) => x.overdue).length;
    // 语言跟终端（renderTodoMrkdwn 的行也是 term.ts 的 t() 渲染），一条消息里中英不混。
    // The language follows the terminal (renderTodoMrkdwn's lines render through term.ts's t() too), so one
    // message never mixes Chinese and English.
    await deps.notify({
      event: "digest",
      reason: messages(termLanguage()).notifyDigest(items.length, overdue),
      action: renderTodoMrkdwn(items),
    });
  }
  try {
    writeDigestState(deps.root, { lastSent: today });
  } catch {
    deps.warn(t("  ⚠ 写 .sandcastle/logs/digest.json 失败，重启后今天可能多发一次汇总", "  ⚠ Couldn't write .sandcastle/logs/digest.json; a restart might send today's digest twice"));
  }
  return items.length > 0;
}
