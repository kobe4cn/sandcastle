// 「需要人管」的运行级告警（#397）：去重纯函数——磁盘问题文本的出现 / 变化 / 消失、当天上限的进出、
// 连续调度失败的计数到阈值；再加一条六类事件各触发一次的整合用例（stuck / mainBroken 已有渠道直接用
// 真 notifier 发，三类新事件由 alerts 的判断结果决定，exited 由 main.ts 接线时发，假 fetch 收到对应的 event）。
import { describe, expect, it } from "vitest";
import { dayCapAlert, diskAlert, diskAlertText, scheduleFailAlert } from "../src/alerts.ts";
import { SCHEDULE_FAIL_MAX } from "../src/lifecycle.ts";
import type { DiskResult } from "../src/preflight.ts";
import { createNotifier } from "../src/notify.ts";
import { messages } from "../src/i18n.ts";

const low = (path: string, freeBytes: number): DiskResult => ({ path, status: "low", freeBytes });
const unknown = (path: string, error: string): DiskResult => ({ path, status: "unknown", error });
const enough = (path: string, freeBytes: number): DiskResult => ({ path, status: "enough", freeBytes });

describe("diskAlertText", () => {
  it("全是 enough 时返回 undefined", () => {
    expect(diskAlertText([enough("/w", 100), enough("/store", 200)])).toBeUndefined();
    expect(diskAlertText([])).toBeUndefined();
  });

  it("low / unknown 的项拼成文本：只放路径和状态，unknown 带 error；enough 不进文本", () => {
    expect(diskAlertText([enough("/w", 1), low("/w", 2), unknown("/store", "no such file")])).toBe(
      "/w: low; /store: unknown (no such file)",
    );
  });

  it("freeBytes 变了文本不变：去重文本不放会变的数字", () => {
    expect(diskAlertText([low("/w", 1)])).toBe(diskAlertText([low("/w", 2)]));
  });
});

describe("diskAlert", () => {
  it("问题出现（prev undefined、cur 有值）返回 cur 作为要发的原因", () => {
    expect(diskAlert(undefined, "/w: low")).toBe("/w: low");
  });

  it("问题文本变了返回 cur", () => {
    expect(diskAlert("/w: low", "/w: low; /store: low")).toBe("/w: low; /store: low");
  });

  it("问题文本没变返回 undefined，不重发", () => {
    expect(diskAlert("/w: low", "/w: low")).toBeUndefined();
  });

  it("问题消失（cur undefined）不发；上一轮文本置回 undefined 后再出现会再发", () => {
    expect(diskAlert("/w: low", undefined)).toBeUndefined();
    expect(diskAlert(undefined, "/w: low")).toBe("/w: low");
  });
});

describe("dayCapAlert", () => {
  it("从没到上限变成到上限才发；一直在上限以下、或一直在上限都不发", () => {
    expect(dayCapAlert(false, false)).toBe(false);
    expect(dayCapAlert(false, true)).toBe(true);
    expect(dayCapAlert(true, true)).toBe(false);
    expect(dayCapAlert(true, false)).toBe(false);
  });

  it("序列：没到→到→仍在上限→回到上限以下→再到，只在两次「到」的那轮发", () => {
    let prev = false;
    const sends: boolean[] = [];
    for (const hit of [false, true, true, false, true]) {
      sends.push(dayCapAlert(prev, hit));
      prev = hit;
    }
    expect(sends).toEqual([false, true, false, false, true]);
  });
});

describe("scheduleFailAlert", () => {
  it("连续第 max - 1 轮才发：第 1 轮不发，第 2 轮（= SCHEDULE_FAIL_MAX - 1）发，到 max 不发（crashed 已覆盖）", () => {
    expect(scheduleFailAlert(1, SCHEDULE_FAIL_MAX)).toBe(false);
    expect(scheduleFailAlert(2, SCHEDULE_FAIL_MAX)).toBe(true);
    expect(scheduleFailAlert(3, SCHEDULE_FAIL_MAX)).toBe(false);
  });
});

describe("六类「需要人管」的事件各触发一次", () => {
  /** 记下每次 POST 的假 fetch（照 notify.test.ts 的 capture）。 / A fake fetch recording each POST (capture from notify.test.ts). */
  const capture = () => {
    const calls: { url: string; init: RequestInit }[] = [];
    return {
      calls,
      fetcher: (async (url: string | RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response("{}");
      }) as typeof fetch,
    };
  };

  it("stuck / mainBroken 已有渠道直接发；diskLow / budget / scheduleFailing 由 alerts 的判断决定，exited 由 main.ts 的中断 / 结束接线发，假 notifier 收到对应 event 各一次", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
    // stuck / mainBroken 已有渠道（markStuck / runMainFullCheck），这里直接发，表示这两类发得出去。
    // stuck / mainBroken already have channels (markStuck / runMainFullCheck); sent directly to show those two go out.
    await notify({ event: "stuck", issue: "12", url: "https://github.com/o/r/issues/12", reason: "实现没做完" });
    await notify({ event: "mainBroken", issue: "40", url: "https://github.com/o/r/issues/40", reason: "main 兜底完整测试失败" });
    // diskLow：问题出现那一轮发一次；freeBytes 变了但文本没变的下一轮不发，问题消失那一轮也不发。
    // diskLow: sent on the pass where the problem appears; the next pass (freeBytes changed, text identical) doesn't send, nor does the one where it's gone.
    let lastDisk: string | undefined;
    for (const text of [diskAlertText([low("/w", 1)]), diskAlertText([low("/w", 2)]), undefined]) {
      const reason = diskAlert(lastDisk, text);
      if (reason !== undefined) await notify({ event: "diskLow", reason });
      lastDisk = text;
    }
    // budget：进入上限那一轮发一次，仍在上限的下一轮不发。
    // budget: sent on the pass entering the cap; the next pass still on it doesn't send.
    let lastHit = false;
    for (const hit of [false, true, true]) {
      if (dayCapAlert(lastHit, hit)) await notify({ event: "budget", reason: messages("zh").notifyDayCap });
      lastHit = hit;
    }
    // scheduleFailing：连续第 2 轮（max - 1）发一次，第 1 轮不发。
    // scheduleFailing: sent once at pass 2 in a row (max - 1); not on the first.
    for (const next of [1, 2]) {
      if (scheduleFailAlert(next, SCHEDULE_FAIL_MAX))
        await notify({ event: "scheduleFailing", reason: messages("zh").notifyScheduleFailing(next, SCHEDULE_FAIL_MAX) });
    }
    // exited（#398）：main.ts 在 Ctrl-C / SIGTERM 和正常结束时发（onInterrupt 的 beforeExit / 收尾 await），
    // 这里照接线的方式发一条信号版，凑齐六类。
    // exited (#398): main.ts sends it on Ctrl-C / SIGTERM and at the normal end (onInterrupt's beforeExit / the final await);
    // one signal-worded send here, matching the wiring, completes the six.
    await notify({ event: "exited", reason: messages("zh").notifyExitedSignal("SIGINT", ["47"]) });
    const events = calls.map((c) => JSON.parse(String(c.init.body)).event);
    expect(events).toEqual(["stuck", "mainBroken", "diskLow", "budget", "scheduleFailing", "exited"]);
    // 不属于某张票的事件（三类新事件加 exited）：body 不带 issue / url 字段。 / Events tied to no ticket (the
    // three new ones plus exited): no issue / url field in the body.
    for (const body of calls.slice(2).map((c) => JSON.parse(String(c.init.body)))) {
      expect("issue" in body).toBe(false);
      expect("url" in body).toBe(false);
    }
  });
});
