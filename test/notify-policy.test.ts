// 通知分级与去重催办（#1011，ADR 0020）：levelOf 的三级归类（15 个事件全表）、decide 的信息级拦截（exited 不推、
// digest / test 照发）与 1 小时去重（同议题同类事件、运行级按事件、limited 按档案且清除后才再推）、催办跟踪的记入、
// dueReminders 的催办窗口（stuck 4 小时、prAwaitingMerge 2 小时、之后每 24 小时、已处理就删）、policyNotifier 整链
// （重启后从 notify-state.json 读回状态仍去重、坏 JSON 当空状态照常推送、recent 落盘、状态写失败不挡通知、入口
// 先脱敏：已登记的密钥不进状态文件也不进内层）。
// 时钟一律注入毫秒时间戳；root 用 mkdtempSync 临时目录；纯函数用例照 test/digest.test.ts 的「连调两次只发一次」
// 与「到点判定」两组的写法。
// Notification grading, dedup and reminders (#1011, ADR 0020): levelOf's three-way classification (all 15 events),
// decide's info gating (exited suppressed, digest / test through) and 1-hour dedup (same event + issue, run-level by
// event, limited per profile with a re-push only after the clear), the reminder tracking decide records, dueReminders'
// windows (stuck 4h, prAwaitingMerge 2h, then every 24h, handled entries dropped), and policyNotifier end to end (a new
// wrapper still dedupes from notify-state.json after a restart, broken JSON counts as empty and pushing continues,
// recent lands in the file, a failed state write never blocks the notification, and the entry redacts first: a
// registered secret reaches neither the state file nor the inner notifier). Clocks are injected millisecond
// timestamps; root is a mkdtempSync temp dir; the pure cases follow the "two calls send once" and "due check" groups
// in test/digest.test.ts.
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_NOTIFY_THRESHOLDS,
  NOTIFY_RECENT_MAX,
  NOTIFY_STATE_FILE,
  decide,
  dueReminders,
  levelOf,
  parseNotifyState,
  policyNotifier,
  readNotifyState,
  writeNotifyState,
} from "../src/notify-policy.ts";
import { redactKnown, registerSecret, resetSecretsForTest } from "../src/redact.ts";
import type { Notification, Notifier, NotifyEvent } from "../src/notify.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = new Date(2026, 11, 1, 9, 0).getTime();
const cfg = DEFAULT_NOTIFY_THRESHOLDS;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

/** 一个临时 root（对应真实运行里的 process.cwd()）。 / A temp root (process.cwd() in a real run). */
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-notify-policy-"));
  dirs.push(d);
  return d;
};

const empty = readNotifyState("/nonexistent-root-for-empty-state");

/** 记下每条发出去的通知的假内层发送器。 / A fake inner notifier recording everything sent. */
const capture = () => {
  const sent: Notification[] = [];
  const inner = (async (e) => {
    sent.push(e);
  }) as Notifier;
  return { sent, inner };
};

/** 常用事件的通知：stuck #12（带催办语义）为默认。 / A common notification: stuck on #12 (reminder semantics) by default. */
const stuck = (at = T0): Notification => ({ event: "stuck", issue: "12", reason: "r", at } as Notification);

describe("levelOf", () => {
  it("三级归类：需要动作 / 提醒 / 信息（验收标准 1，GLOSSARY「通知级别」同一张表）", () => {
    const action: NotifyEvent[] = ["stuck", "mainBroken", "prAwaitingMerge", "crashed", "leftForHuman"];
    const remind: NotifyEvent[] = ["limited", "budget", "scheduleFailing", "diskLow", "transientRepeated", "controllerIdle", "needsTriage"];
    const info: NotifyEvent[] = ["exited", "digest", "test"];
    for (const e of action) expect(levelOf(e)).toBe("action");
    for (const e of remind) expect(levelOf(e)).toBe("remind");
    for (const e of info) expect(levelOf(e)).toBe("info");
  });
});

describe("decide：信息级与去重", () => {
  it("信息级：exited 不再推送，digest 和 test 照常发（验收标准 2）", () => {
    expect(decide(empty, { event: "exited", reason: "done" }, T0, cfg, new Set()).send).toBe(false);
    expect(decide(empty, { event: "digest", reason: "清单" }, T0, cfg, new Set()).send).toBe(true);
    expect(decide(empty, { event: "test", reason: "测试" }, T0, cfg, new Set()).send).toBe(true);
  });

  it("去重：同一议题同一类事件 1 小时内只推一次，整 1 小时后再推；别的议题不受牵连（验收标准 1）", () => {
    const first = decide(empty, stuck(), T0, cfg, new Set());
    expect(first.send).toBe(true);
    const again = decide(first.state, stuck(), T0 + 30 * MIN, cfg, new Set());
    expect(again.send).toBe(false);
    expect(decide(again.state, stuck(), T0 + HOUR, cfg, new Set()).send).toBe(true);
    // 不同议题是不同的去重键。 / A different ticket is a different key.
    expect(decide(again.state, { event: "stuck", issue: "13", reason: "r" }, T0 + 30 * MIN, cfg, new Set()).send).toBe(true);
  });

  it("去重窗按 dedupeMinutes 配置生效（验收标准 2）", () => {
    const fast = { ...cfg, dedupeMinutes: 5 };
    const first = decide(empty, stuck(), T0, fast, new Set());
    expect(decide(first.state, stuck(), T0 + 4 * MIN, fast, new Set()).send).toBe(false);
    expect(decide(first.state, stuck(), T0 + 5 * MIN, fast, new Set()).send).toBe(true);
  });

  it("运行级事件（不带议题）按事件本身去重：同类的 1 小时内只推一次", () => {
    const first = decide(empty, { event: "budget", reason: "到上限" }, T0, cfg, new Set());
    expect(first.send).toBe(true);
    expect(decide(first.state, { event: "budget", reason: "到上限" }, T0 + 30 * MIN, cfg, new Set()).send).toBe(false);
    // 另一类运行级事件是另一个键。 / Another run-level event is another key.
    expect(decide(first.state, { event: "diskLow", reason: "磁盘" }, T0 + 30 * MIN, cfg, new Set()).send).toBe(true);
  });

  it("limited 带 profiles：按档案去重，全都推过且仍在限额表里才不推（验收标准 1，#1011 decided 选 A）", () => {
    const limits = new Set(["opus", "sonnet"]);
    const first = decide(empty, { event: "limited", issue: "12", reason: "r", profiles: ["opus"] }, T0, cfg, limits);
    expect(first.send).toBe(true);
    expect(first.state.limitedProfiles["limited#12"]).toEqual(["opus"]);
    // 同一档案仍在限额表里：不推。 / Same profile still limited: no push.
    expect(decide(first.state, { event: "limited", issue: "12", reason: "r", profiles: ["opus"] }, T0 + 30 * MIN, cfg, limits).send).toBe(false);
    // 又撞了另一个还在限额表里的档案：推，并并进已推名单。 / Another still-limited profile hit: push and merge it in.
    const second = decide(first.state, { event: "limited", issue: "12", reason: "r", profiles: ["opus", "sonnet"] }, T0 + 40 * MIN, cfg, limits);
    expect(second.send).toBe(true);
    expect(second.state.limitedProfiles["limited#12"]).toEqual(["opus", "sonnet"]);
    expect(decide(second.state, { event: "limited", issue: "12", reason: "r", profiles: ["sonnet", "opus"] }, T0 + 50 * MIN, cfg, limits).send).toBe(false);
  });

  it("limited 带 profiles：档案从限额表清除后才再推，清除的档案也从状态删掉（验收标准 1）", () => {
    const limits = new Set(["opus"]);
    const first = decide(empty, { event: "limited", issue: "12", reason: "r", profiles: ["opus"] }, T0, cfg, limits);
    expect(first.send).toBe(true);
    // opus 已清除（限额表里没有它了）：再撞就再推。 / opus has been cleared (absent from the table): the next hit pushes again.
    const second = decide(first.state, { event: "limited", issue: "12", reason: "r", profiles: ["opus"] }, T0 + 10 * MIN, cfg, new Set());
    expect(second.send).toBe(true);
    // 部分清除：老档案还限额着、新档案第一次撞，照样推。 / Partially cleared: the old profile still limited, a new one hit for the first time — still pushes.
    const third = decide(second.state, { event: "limited", issue: "12", reason: "r", profiles: ["opus", "haiku"] }, T0 + 20 * MIN, cfg, new Set(["opus", "haiku"]));
    expect(third.send).toBe(true);
    expect(third.state.limitedProfiles["limited#12"]).toEqual(["opus", "haiku"]);
    // profiles 为空数组按普通去重处理。 / An empty profiles array takes the ordinary branch.
    const plain = decide(third.state, { event: "limited", issue: "12", reason: "r", profiles: [] }, T0 + 25 * MIN, cfg, new Set());
    expect(plain.send).toBe(false); // 上面 20 分钟前刚记过 lastSent。 / lastSent was recorded 20 minutes ago above.
  });

  it("limited 不带 profiles（prep 限额拿不到档案名）：按 event + issue 做 1 小时去重", () => {
    const first = decide(empty, { event: "limited", issue: "12", reason: "prep 撞限额" }, T0, cfg, new Set());
    expect(first.send).toBe(true);
    expect(first.state.limitedProfiles["limited#12"]).toBeUndefined();
    expect(decide(first.state, { event: "limited", issue: "12", reason: "prep 撞限额" }, T0 + 30 * MIN, cfg, new Set()).send).toBe(false);
  });

  it("清除的刷新不靠 limited 事件本身：中间任何通知也会把不在限额表里的档案从推过名单删掉（验收标准 1）", () => {
    // 场景：档案额度自然重置（readLimits 丢掉过期条目）后再次撞限额，两次 limited 之间没有别的 limited 事件，
    // 只有别的通知——推过名单要靠它们刷新，再撞才推得出去。
    // Scenario: the profile's quota reset naturally (readLimits drops the expired entry) and it hit the limit again;
    // between the two limited events there are no other limited events, only other notifications — they must refresh
    // the pushed list, or the second hit would stay silent.
    const limits = new Set(["opus"]);
    const first = decide(empty, { event: "limited", issue: "12", reason: "r", profiles: ["opus"] }, T0, cfg, limits);
    expect(first.send).toBe(true);
    // 中间隔着一条 stuck 通知（此时 opus 已不在限额表里）。 / A stuck notification passes in between (opus no longer in the table).
    const middle = decide(first.state, stuck(T0 + 6 * HOUR), T0 + 6 * HOUR, cfg, new Set());
    expect(middle.send).toBe(true);
    expect(middle.state.limitedProfiles["limited#12"]).toBeUndefined();
    // opus 再次撞限额：推。 / opus hits again: pushes.
    const again = decide(middle.state, { event: "limited", issue: "12", reason: "r", profiles: ["opus"] }, T0 + 7 * HOUR, cfg, limits);
    expect(again.send).toBe(true);
    expect(again.state.limitedProfiles["limited#12"]).toEqual(["opus"]);
  });

  it("发送的 stuck / prAwaitingMerge 记催办跟踪：首次 reminded=false，已有条目的再发送 reminded=true", () => {
    const first = decide(empty, stuck(), T0, cfg, new Set());
    expect(first.state.reminders["stuck#12"]).toMatchObject({ event: "stuck", issue: "12", at: T0, reminded: false, reason: "r" });
    // 催办本身再过 decide：条目还在 → reminded=true，下一窗 24 小时。 / A reminder passes decide again: the entry exists → reminded=true, next window 24h.
    const reminder = decide(first.state, stuck(T0 + 4 * HOUR), T0 + 4 * HOUR, cfg, new Set());
    expect(reminder.state.reminders["stuck#12"]).toMatchObject({ at: T0 + 4 * HOUR, reminded: true });
    // 非 stuck / prAwaitingMerge 的动作级事件不记催办。 / Action events that are not stuck / prAwaitingMerge record no reminder.
    const main = decide(empty, { event: "mainBroken", issue: "20", reason: "r" }, T0, cfg, new Set());
    expect(Object.keys(main.state.reminders)).toEqual([]);
  });

  it("纯函数：不改传入的 state；发送的通知进 recent（新的在前、封顶）、被拦的不进", () => {
    const state = readNotifyState("/nonexistent-root-for-empty-state");
    decide(state, stuck(), T0, cfg, new Set());
    expect(state).toEqual(empty); // 传入的没被改。 / The input was left untouched.
    let s = empty;
    for (let i = 0; i < NOTIFY_RECENT_MAX + 3; i++) s = decide(s, { event: "stuck", issue: String(100 + i), reason: `r${i}` }, T0, cfg, new Set()).state;
    expect(s.recent).toHaveLength(NOTIFY_RECENT_MAX);
    expect(s.recent[0]).toMatchObject({ event: "stuck", issue: String(100 + NOTIFY_RECENT_MAX + 2), reason: `r${NOTIFY_RECENT_MAX + 2}` });
    // 被去重拦下的一条不进 recent（同一议题一小时内第二次）。 / A deduped one stays out of recent (a second time within the hour for the same ticket).
    const deduped = decide(s, { event: "stuck", issue: "100", reason: "r0" }, T0 + MIN, cfg, new Set());
    expect(deduped.send).toBe(false);
    expect(deduped.state.recent).toEqual(s.recent);
  });
});

describe("dueReminders", () => {
  /** 造一个带催办跟踪的状态：stuck #12 与 prAwaitingMerge #13 都在 T0 发出。 / A state with reminder tracking: stuck #12 and prAwaitingMerge #13 both sent at T0. */
  const tracked = (): ReturnType<typeof decide>["state"] => {
    let s = empty;
    s = decide(s, stuck(), T0, cfg, new Set()).state;
    s = decide(s, { event: "prAwaitingMerge", issue: "13", reason: "等合并", action: "去合并" }, T0, cfg, new Set()).state;
    return s;
  };
  const open = () => true;
  const shut = () => false;

  it("窗口：stuck 超 4 小时催一次、prAwaitingMerge 超 2 小时催一次（验收标准 1）", () => {
    // 两个窗口都还没满的时刻（stuck 的 4 小时是较晚的那个）。 / A moment before either window fills (stuck's 4h is the later one).
    expect(dueReminders(tracked(), T0 + 2 * HOUR - 1, cfg, open).due).toEqual([]);
    const due = dueReminders(tracked(), T0 + 4 * HOUR, cfg, open).due;
    expect(due).toHaveLength(2);
    expect(due).toContainEqual({ event: "stuck", issue: "12", url: undefined, reason: "r" });
    expect(due).toContainEqual({ event: "prAwaitingMerge", issue: "13", url: undefined, reason: "等合并", action: "去合并" });
    // prAwaitingMerge 的第一窗是 2 小时。 / prAwaitingMerge's first window is 2 hours.
    expect(dueReminders(tracked(), T0 + 2 * HOUR, cfg, (e) => e === "prAwaitingMerge").due).toEqual([{ event: "prAwaitingMerge", issue: "13", url: undefined, reason: "等合并", action: "去合并" }]);
  });

  it("催办之后每 24 小时一次：reminded=true 的条目下一窗是 24 小时（验收标准 1）", () => {
    // 只留 stuck 一条，避免 prAwaitingMerge 的 2 小时窗把断言搅浑。 / Keep only the stuck entry so prAwaitingMerge's 2h window doesn't muddy the assertions.
    let s = decide(empty, stuck(), T0, cfg, new Set()).state;
    // 4 小时整催第一次，催办经 decide 更新条目（reminded=true、at=催办时刻）。 / The first reminder at 4h exactly; going through decide updates the entry (reminded=true, at=reminder time).
    const first = dueReminders(s, T0 + 4 * HOUR, cfg, open);
    expect(first.due).toHaveLength(1);
    s = decide(first.state, first.due[0]!, T0 + 4 * HOUR, cfg, new Set()).state;
    expect(s.reminders["stuck#12"]).toMatchObject({ at: T0 + 4 * HOUR, reminded: true });
    expect(dueReminders(s, T0 + 4 * HOUR + 23 * HOUR, cfg, open).due).toEqual([]);
    expect(dueReminders(s, T0 + 4 * HOUR + 24 * HOUR, cfg, open).due).toEqual([{ event: "stuck", issue: "12", url: undefined, reason: "r" }]);
  });

  it("仍未处理由 stillOpen 判断：已处理的条目删掉、不再催；拿不到信息（回调返回 true）照常催（验收标准 1）", () => {
    const s = tracked();
    // stuck 已被处理（人摘了标签）、prAwaitingMerge 还等着：只催后者，前者的跟踪也删了。 / stuck handled (a human removed the label), prAwaitingMerge still waiting: only the latter is due and the former's entry goes away.
    const r = dueReminders(s, T0 + 4 * HOUR, cfg, (_e, issue) => issue === "13");
    expect(r.due.map((d) => d.issue)).toEqual(["13"]);
    expect(r.state.reminders["stuck#12"]).toBeUndefined();
    expect(r.state.reminders["prAwaitingMerge#13"]).toBeDefined();
  });

  it("认不出的事件条目丢掉、窗口没到的原样保留；纯函数不改传入的 state", () => {
    const s = tracked();
    const dirty = { ...s, reminders: { ...s.reminders, "broken#1": { event: "nope" as "stuck", issue: "1", at: 0, reminded: false, reason: "x" } } };
    const snapshot = structuredClone(dirty);
    const r = dueReminders(dirty, T0 + MIN, cfg, open);
    expect(r.due).toEqual([]);
    expect(r.state.reminders["broken#1"]).toBeUndefined();
    expect(dirty).toEqual(snapshot);
  });
});

describe("parseNotifyState / readNotifyState / writeNotifyState", () => {
  it("形状不对整体当空、未知字段忽略；坏条目丢掉（照 parseDigestState 的回落写法）", () => {
    expect(parseNotifyState("nope")).toEqual(empty);
    expect(parseNotifyState(null)).toEqual(empty);
    expect(parseNotifyState([])).toEqual(empty);
    expect(parseNotifyState({ lastSent: { a: 1, b: "x" }, extra: true })).toEqual({ ...empty, lastSent: { a: 1 } });
    expect(parseNotifyState({ limitedProfiles: { k: ["opus"], bad: [1] } })).toEqual({ ...empty, limitedProfiles: { k: ["opus"] } });
    expect(parseNotifyState({ reminders: { k: { event: "stuck", issue: "12", at: 1, reminded: false, reason: "r" }, bad: { event: "stuck", issue: "", at: 1, reminded: false, reason: "r" } } }).reminders).toEqual({ k: { event: "stuck", issue: "12", at: 1, reminded: false, reason: "r" } });
    expect(parseNotifyState({ recent: [{ event: "stuck", issue: "12", reason: "r", at: 1 }, "junk", { event: 9, reason: "r", at: 1 }] }).recent).toEqual([{ event: "stuck", issue: "12", reason: "r", at: 1 }]);
  });

  it("写状态 → 读回一致：自动建目录、原子写；缺失或坏 JSON 的文件读回是空状态（验收标准 3）", () => {
    const r = root();
    writeNotifyState(r, { ...empty, lastSent: { "stuck#12": T0 }, recent: [{ event: "stuck", issue: "12", reason: "r", at: T0 }] });
    expect(readNotifyState(r)).toEqual({ ...empty, lastSent: { "stuck#12": T0 }, recent: [{ event: "stuck", issue: "12", reason: "r", at: T0 }] });
    // 坏 JSON 按空状态。 / Broken JSON counts as empty.
    mkdirSync(join(r, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(join(r, NOTIFY_STATE_FILE), "{oops");
    expect(readNotifyState(r)).toEqual(empty);
    expect(readNotifyState(root())).toEqual(empty);
  });
});

describe("policyNotifier", () => {
  /** 建一个记通知的包装器。 / A wrapper recording what it forwards. */
  const wrapped = (r: string, now: () => number, limitNames?: () => ReadonlySet<string>) => {
    const cap = capture();
    policyNotifier(cap.inner, { now, root: r, cfg, limitNames, redact: (s) => s })(stuck());
    return cap;
  };

  it("重启后去重状态不丢：第一个包装器推了 stuck，同 root 新建第二个包装器 1 小时内不再推（验收标准 1）", () => {
    const r = root();
    let now = T0;
    expect(wrapped(r, () => now).sent).toHaveLength(1);
    // 「重启」：全新包装器、只靠文件里的状态。 / The "restart": a brand-new wrapper relying on the file alone.
    now = T0 + 30 * MIN;
    expect(wrapped(r, () => now).sent).toHaveLength(0);
    now = T0 + HOUR;
    expect(wrapped(r, () => now).sent).toHaveLength(1);
  });

  it("信息级 exited 不转发；状态文件照样落盘（验收标准 2、3）", () => {
    const r = root();
    const cap = capture();
    policyNotifier(cap.inner, { now: () => T0, root: r, cfg, redact: (s) => s })({ event: "exited", reason: "结束" });
    expect(cap.sent).toHaveLength(0);
    expect(readNotifyState(r)).toEqual(empty);
  });

  it("状态文件是坏 JSON：按空状态处理、照常推送，不吞需要动作级的通知（验收标准 3）", () => {
    const r = root();
    mkdirSync(join(r, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(join(r, NOTIFY_STATE_FILE), "not json at all");
    expect(wrapped(r, () => T0).sent).toHaveLength(1);
  });

  it("写状态失败只警告、不挡通知（目录建不出来时照发）", () => {
    const r = root();
    // 占住 logs 路径当文件，mkdirSync 建不了目录、rename 也落不了盘。 / Occupy the logs path as a file so mkdirSync can't create the directory and rename can't land.
    mkdirSync(join(r, ".sandcastle"), { recursive: true });
    writeFileSync(join(r, ".sandcastle", "logs"), "occupied");
    const cap = wrapped(r, () => T0);
    expect(cap.sent).toHaveLength(1);
    expect(readNotifyState(r)).toEqual(empty);
  });

  it("recent 落进状态文件（已脱敏文本由调用方保证），供 #1016 的浏览器通知读取（验收标准 3）", () => {
    const r = root();
    wrapped(r, () => T0);
    const s = readNotifyState(r);
    expect(s.recent).toEqual([{ event: "stuck", issue: "12", url: undefined, reason: "r", action: undefined, at: T0 }]);
    expect(s.lastSent["stuck#12"]).toBe(T0);
    expect(s.reminders["stuck#12"]).toMatchObject({ event: "stuck", issue: "12", at: T0, reminded: false });
  });

  it("入口脱敏：reason / action / url 里已登记的密钥不进状态文件、也不进内层（评审 #1021 打回，验收标准 3）", () => {
    resetSecretsForTest();
    const secret = "sk-leaked-token-42";
    registerSecret(secret);
    const r = root();
    const cap = capture();
    void policyNotifier(cap.inner, { now: () => T0, root: r, cfg, redact: redactKnown })({ event: "stuck", issue: "12", url: `https://example.com/o/r/issues/12?t=${secret}`, reason: `gate 失败：${secret}`, action: `重跑：${secret}` });
    // 状态文件（reminders、recent）和转给内层的文本都不含密钥，落盘的是 *** 替换后的文本。
    // Neither the state file (reminders, recent) nor the text handed to the inner notifier carries the secret; what lands is the *** substitution.
    const s = readNotifyState(r);
    expect(JSON.stringify(s)).not.toContain(secret);
    expect(JSON.stringify(cap.sent)).not.toContain(secret);
    expect(s.recent[0]).toMatchObject({ event: "stuck", issue: "12", reason: "gate 失败：***", action: "重跑：***", url: "https://example.com/o/r/issues/12?t=***" });
    expect(s.reminders["stuck#12"]).toMatchObject({ reason: "gate 失败：***", action: "重跑：***" });
  });

  it("limited 按档案去重走同一包装器：limitNames 现读，档案清除后再推（验收标准 1）", () => {
    const r = root();
    let limits = new Set(["opus"]);
    const cap = capture();
    const send = (now: number) => policyNotifier(cap.inner, { now: () => now, root: r, cfg, limitNames: () => limits, redact: (s) => s })({ event: "limited", issue: "12", reason: "r", profiles: ["opus"] });
    void send(T0);
    void send(T0 + MIN);
    expect(cap.sent).toHaveLength(1);
    limits = new Set(); // sandpipe limits clear。 / the limits cleared.
    void send(T0 + 2 * MIN);
    expect(cap.sent).toHaveLength(2);
  });
});
