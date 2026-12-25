// 「需要人管」的运行级告警（#397）：去重纯函数——磁盘问题文本的出现 / 变化 / 消失、当天上限的进出、
// 连续调度失败的计数到阈值；再加一条六类事件各触发一次的整合用例（stuck / mainBroken 已有渠道直接用
// 真 notifier 发，三类新事件由 alerts 的判断结果决定，exited 由 main.ts 接线时发，假 fetch 收到对应的 event）。
import { describe, expect, it } from "vitest";
import { clockHHMM, dayCapAlert, diskAlert, diskAlertText, earliestReset, idleAlert, quotaAlert, quotaLow, quotaLowAfterReadFail, scheduleFailAlert, transientAlert, IDLE_ALERT_N, TRANSIENT_ALERT_N } from "../src/alerts.ts";
import type { ForgeQuota } from "../src/forge.ts";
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

describe("idleAlert（#1015：控制器空转）", () => {
  it("范围内有可开工议题（ready > 0）、连续没开工，第 n 轮发一次、之后不再发", () => {
    expect(IDLE_ALERT_N).toBe(3);
    let prev = 0;
    const fires: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      const r = idleAlert(prev, 2, 0);
      prev = r.count;
      fires.push(r.fire);
    }
    expect(fires).toEqual([false, false, true, false, false]);
  });

  it("开工（started > 0）清零：中途开工后重新数", () => {
    // 第 2 轮没开工后第 3 轮开工：计数清零，再连续两轮没开工也还不到 n。 / After two idle passes a third one
    // starts work: the count clears, and two more idle passes still fall short of n.
    let prev = 0;
    prev = idleAlert(prev, 2, 0).count;
    prev = idleAlert(prev, 2, 0).count;
    expect(prev).toBe(2);
    const started = idleAlert(prev, 2, 1);
    expect(started).toEqual({ count: 0, fire: false });
    const c1 = idleAlert(started.count, 2, 0);
    const c2 = idleAlert(c1.count, 2, 0);
    const c3 = idleAlert(c2.count, 2, 0);
    expect(c1.fire).toBe(false);
    expect(c2.fire).toBe(false);
    expect(c3.fire).toBe(true);
  });

  it("ready = 0（没活或空位全满）不算空转，清零", () => {
    let prev = 0;
    prev = idleAlert(prev, 2, 0).count;
    expect(prev).toBe(1);
    expect(idleAlert(prev, 0, 0)).toEqual({ count: 0, fire: false });
    expect(idleAlert(prev, 0, 1)).toEqual({ count: 0, fire: false });
  });

  it("认领失败（ready > 0、started = 0）计入空转", () => {
    let prev = 0;
    for (let i = 0; i < 2; i++) prev = idleAlert(prev, 1, 0).count;
    expect(idleAlert(prev, 1, 0).fire).toBe(true);
  });
});

describe("transientAlert（#1015：同类临时错误连续出现）", () => {
  const fresh = { count: 0 };

  it("同一类连续第 n 次发一次、之后不再发", () => {
    expect(TRANSIENT_ALERT_N).toBe(3);
    let prev = fresh;
    const fires: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      const r = transientAlert(prev, "transient");
      prev = r.state;
      fires.push(r.fire);
    }
    expect(fires).toEqual([false, false, true, false]);
    expect(prev).toEqual({ kind: "transient", count: 4 });
  });

  it("类别变了从 1 重新数", () => {
    let prev = fresh;
    prev = transientAlert(prev, "serviceDown").state;
    prev = transientAlert(prev, "serviceDown").state;
    const switched = transientAlert(prev, "sandboxGone");
    expect(switched).toEqual({ state: { kind: "sandboxGone", count: 1 }, fire: false });
    expect(transientAlert(switched.state, "sandboxGone").fire).toBe(false);
    expect(transientAlert(transientAlert(switched.state, "sandboxGone").state, "sandboxGone").fire).toBe(true);
  });

  it("成功（kind = null）清零，之后再数从 1 起", () => {
    let prev = fresh;
    prev = transientAlert(prev, "transient").state;
    prev = transientAlert(prev, "transient").state;
    const ok = transientAlert(prev, null);
    expect(ok).toEqual({ state: { count: 0 }, fire: false });
    expect(transientAlert(ok.state, "transient").fire).toBe(false);
  });
});

describe("quotaLow", () => {
  /** 一项额度，reset 统一给一个固定值（本函数不关心重置时刻）。 / One quota entry, reset fixed (irrelevant here). */
  const q = (resource: string, remaining: number, limit: number): ForgeQuota => ({ resource, remaining, limit, reset: 1790000000 });

  it("返回低于阈值的 resource 名：search 2/30 命中（阈值 3），core 4950/5000、graphql 3162/5000 不命中", () => {
    expect(quotaLow([q("core", 4950, 5000), q("graphql", 3162, 5000), q("search", 2, 30)])).toEqual(["search"]);
  });

  it("恰好等于阈值（remaining == limit * ratio）不算低", () => {
    expect(quotaLow([q("core", 500, 5000)])).toEqual([]);
  });

  it("limit 为 0 不算低：比例没法算，remaining 再小也不算", () => {
    expect(quotaLow([q("search", 0, 0)])).toEqual([]);
    expect(quotaLow([q("search", -1, 0)])).toEqual([]);
  });

  it("quota 缺省（forge 没实现 rateLimit 或读失败）或空数组返回空", () => {
    expect(quotaLow(undefined)).toEqual([]);
    expect(quotaLow([])).toEqual([]);
  });

  it("自定义 ratio 生效（默认 0.1）", () => {
    expect(quotaLow([q("core", 900, 5000)])).toEqual([]);
    expect(quotaLow([q("core", 900, 5000)], 0.2)).toEqual(["core"]);
  });
});

describe("quotaAlert", () => {
  it("从不低变成低才发；一直低、低→恢复、一直不低都不发", () => {
    expect(quotaAlert(false, ["search"])).toBe(true);
    expect(quotaAlert(true, ["search"])).toBe(false);
    expect(quotaAlert(true, [])).toBe(false);
    expect(quotaAlert(false, [])).toBe(false);
  });

  it("序列：不低→低→仍低→恢复→再低，只在两次进入低的那轮发", () => {
    let prev = false;
    const sends: boolean[] = [];
    for (const low of [[], ["search"], ["search"], [], ["search"]]) {
      sends.push(quotaAlert(prev, low));
      prev = low.length > 0;
    }
    expect(sends).toEqual([false, true, false, false, true]);
  });
});

describe("quotaLowAfterReadFail（#891：低额度后读额度失败，按 reset 判断是否恢复）", () => {
  // reset 是 Unix 秒、nowMs 是毫秒：恰好到 reset 也算恢复（Date.now() 只会更大）。 / The reset is Unix seconds and
  // nowMs is milliseconds: the exact reset moment already counts as recovered (Date.now() only grows past it).
  const resetSec = 1790000000;

  it("没过 reset：保持低额度状态（轮询维持加倍）", () => {
    expect(quotaLowAfterReadFail(true, resetSec, (resetSec - 60) * 1000)).toBe(true);
    expect(quotaLowAfterReadFail(true, resetSec, (resetSec - 1) * 1000)).toBe(true);
  });

  it("恰好到 / 已过 reset：清成 false（轮询恢复原间隔）", () => {
    expect(quotaLowAfterReadFail(true, resetSec, resetSec * 1000)).toBe(false);
    expect(quotaLowAfterReadFail(true, resetSec, (resetSec + 60) * 1000)).toBe(false);
  });

  it("reset 未知（undefined）：保持原状", () => {
    expect(quotaLowAfterReadFail(true, undefined, Date.now())).toBe(true);
    expect(quotaLowAfterReadFail(false, undefined, Date.now())).toBe(false);
  });

  it("prevLow 为 false：无论 reset 与 now 都保持 false", () => {
    expect(quotaLowAfterReadFail(false, resetSec, 0)).toBe(false);
  });
});

describe("earliestReset（#902：低额度项里最早的 reset，非有限数不参与）", () => {
  const quota = (resource: string, reset: number): ForgeQuota => ({ resource, remaining: 1, limit: 100, reset });

  it("正常取最小值", () => {
    expect(earliestReset([quota("core", 1790003600), quota("graphql", 1790001800), quota("search", 1790009000)])).toBe(1790001800);
  });

  it("混入 NaN / Infinity 等非有限数仍取合法项的最小值", () => {
    expect(earliestReset([quota("core", Number.NaN), quota("graphql", 1790001800), quota("search", Number.POSITIVE_INFINITY)])).toBe(1790001800);
  });

  it("全部非有限数 / 空数组：返回 undefined（reset 未知，读失败后按未知保持原状）", () => {
    expect(earliestReset([quota("core", Number.NaN), quota("graphql", Number.POSITIVE_INFINITY)])).toBeUndefined();
    expect(earliestReset([])).toBeUndefined();
  });
});

describe("clockHHMM", () => {
  it("Unix 秒转本地 HH:MM，两位补零", () => {
    // 用本地时间构造时刻再反推 Unix 秒：vitest 没固定 TZ，期望值不写死时区。 / Build the moment in local time and
    // derive the Unix seconds back: vitest pins no TZ, so the expectation must not hard-code a zone.
    const local = new Date(2026, 11, 18, 3, 5, 0);
    expect(clockHHMM(Math.floor(local.getTime() / 1000))).toBe("03:05");
    const reset = 1790000000;
    const e = new Date(reset * 1000);
    expect(clockHHMM(reset)).toBe(`${String(e.getHours()).padStart(2, "0")}:${String(e.getMinutes()).padStart(2, "0")}`);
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
    // 不属于某个议题的事件（三类新事件加 exited）：body 不带 issue / url 字段。 / Events tied to no ticket (the
    // three new ones plus exited): no issue / url field in the body.
    for (const body of calls.slice(2).map((c) => JSON.parse(String(c.init.body)))) {
      expect("issue" in body).toBe(false);
      expect("url" in body).toBe(false);
    }
  });
});

describe("英文文案（#1015：三条新通知原因）", () => {
  it("controllerIdle / transientRepeated / needsTriage 的英文各成一句，写明数字和类别", () => {
    const en = messages("en");
    expect(en.notifyControllerIdle(2, IDLE_ALERT_N))
      .toBe("2 startable tickets in scope, but nothing has started for 3 passes in a row.");
    expect(en.notifyTransientRepeated("serviceDown", TRANSIENT_ALERT_N))
      .toBe("The scheduling pass hit the same transient error (serviceDown) 3 times in a row; every retry hits it again.");
    expect(en.notifyNeedsTriage("someone"))
      .toBe("ticket author @someone lacks write access; the ticket is labelled needs-triage and waits for someone with write access to confirm.");
  });
});
