// 通知四行正文（ADR 0020）第 3 行「下一步」的固定建议：按事件类型写好一条带具体命令的建议，调用方没传 action
// （自己算好的处理办法，如 PR 链接、受保护路径清单）时兜底。文案在 i18n 的 notifyNextSteps（中英各一份），这里只做
// 查表和给测试遍历用的事件清单。
// The fixed "next step" suggestion for line 3 of the notification's four-line body (ADR 0020): one suggestion with a
// concrete command per event type, the fallback when the caller passes no action (its own worked-out next move, like a
// PR link or a protected-path list). The wording lives in i18n's notifyNextSteps (zh and en); this module only looks it
// up and holds the event list tests iterate over.

import type { Messages } from "./i18n.ts";
import type { NotifyEvent } from "./notify.ts";

/**
 * 全部通知事件，按 NotifyEvent 的定义顺序排列；测试遍历用，保证每种事件都有下一步建议。
 * Every notify event, in NotifyEvent's declaration order; for tests to iterate, making sure each event has a next-step suggestion.
 */
export const NOTIFY_EVENTS: readonly NotifyEvent[] = ["stuck", "leftForHuman", "mainBroken", "limited", "crashed", "test", "budget", "scheduleFailing", "diskLow", "exited", "digest", "prAwaitingMerge", "controllerIdle", "transientRepeated", "needsTriage"];

/**
 * 取一个事件的下一步建议：带具体命令，有议题号时代入（文案见 i18n 的 notifyNextSteps）。
 * Picks an event's next-step suggestion: a concrete command, with the ticket number filled in when present (wording in i18n's notifyNextSteps).
 */
export function nextStep(event: NotifyEvent, issue: string | undefined, M: Messages): string {
  return M.notifyNextSteps[event](issue);
}
