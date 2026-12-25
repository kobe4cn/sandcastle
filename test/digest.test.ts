// 每日待办汇总 digest（#700）：digestDue 的到点判定（08:59 不发、09:00 发、false 永远不发、lastSent 是今天不发）、
// maybeSendDigest 的整链（连调两次只发一次——内存里也记一份、空清单不发但记已发、gather 抛错只警告不记已发、
// 坏 JSON 当没有、序列跨天只在到点的那轮发）。时间一律 new Date(年, 月, 日, 时, 分) 构造本地时间注入；root 用
// mkdtempSync 临时目录；纯函数用例照 test/alerts.test.ts 的 dayCapAlert「序列：没到→到→…」。模块内存里的已发
// 日期跨用例留存，所以每个用例用不同的日子。
// The daily to-do digest (#700): digestDue's due checks (08:59 no, 09:00 yes, false never, lastSent-today no) and
// maybeSendDigest's whole chain (two calls send once — an in-memory copy too; an empty list sends nothing but
// counts as sent; a throwing gather only warns and records nothing; broken JSON counts as none; the across-days
// sequence sends only on the due passes). Time is always injected as new Date(y, m, d, hh, mm) local; root is a
// mkdtempSync temp dir; the pure cases follow dayCapAlert's "sequence: not due → due → …" in test/alerts.test.ts.
// The in-memory sent date survives across cases, so each case uses its own day.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { digestDue, localDay, maybeSendDigest, parseDigestState, readDigestState, writeDigestState } from "../src/digest.ts";
import type { Notification, Notifier } from "../src/notify.ts";
import type { ForgeIssue } from "../src/forge.ts";
import { setTermLanguage } from "../src/term.ts";

const HOUR = 60 * 60_000;

/** 2026 年 12 月某天某时刻的本地时间戳。 / The local timestamp of a moment on a December 2026 day. */
const at = (day: number, hh: number, mm: number) => new Date(2026, 11, day, hh, mm).getTime();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  setTermLanguage("zh", {});
});

/** 一个临时 root（对应真实运行里的 process.cwd()）。 / A temp root (process.cwd() in a real run). */
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-digest-"));
  dirs.push(d);
  return d;
};

/** 造一个议题，只写 buildTodo 要读的字段（照 test/todo.test.ts 的 issue）。 / Make one ticket, only the fields buildTodo reads (issue from test/todo.test.ts). */
const issue = (number: number, updatedAt: string): ForgeIssue => ({ number, title: `标题 ${number}`, body: "", labels: [], updatedAt, author: { login: "u", bot: false } });

/** gather 的返回：stuck 那么多个（updatedAt 在 2 天前，都超时）、pr-open 那么多个（3 小时前，都不超时）。 / gather's return: that many stuck tickets (updatedAt 2 days ago, all overdue) and pr-open ones (3 hours ago, none overdue). */
const gatherWith = (now: number, stuck: number, prOpen: number) => () => ({
  issues: {
    stuck: Array.from({ length: stuck }, (_, i) => issue(i + 1, new Date(now - 48 * HOUR).toISOString())),
    prOpen: Array.from({ length: prOpen }, (_, i) => issue(100 + i, new Date(now - 3 * HOUR).toISOString())),
    needsTriage: [],
    mainBroken: [],
  },
  prs: [],
  events: [],
  now,
});

/** 记下每条通知和每行警告的假依赖。 / Fake deps recording every notification and warning line. */
const capture = () => {
  const sent: Notification[] = [];
  const warns: string[] = [];
  return {
    sent,
    warns,
    notify: (async (e) => {
      sent.push(e);
    }) as Notifier,
    warn: (s: string) => warns.push(s),
  };
};

describe("localDay / parseDigestState", () => {
  it("localDay 按本地日历字段取日期并补零：不截 ISO 串前 10 位", () => {
    expect(localDay(new Date(2026, 11, 10, 0, 30).getTime())).toBe("2026-12-10");
    expect(localDay(new Date(2026, 0, 2, 23, 59).getTime())).toBe("2026-01-02");
  });

  it("parseDigestState：合法值读回、未知字段忽略；形状或格式不对整体当空", () => {
    expect(parseDigestState({ lastSent: "2026-12-01", extra: 1 })).toEqual({ lastSent: "2026-12-01" });
    expect(parseDigestState("nope")).toEqual({});
    expect(parseDigestState(null)).toEqual({});
    expect(parseDigestState({})).toEqual({});
    expect(parseDigestState({ lastSent: 123 })).toEqual({});
    expect(parseDigestState({ lastSent: "2026-12-1" })).toEqual({});
    expect(parseDigestState({ lastSent: "2026-13-45" })).toEqual({});
  });
});

describe("digestDue", () => {
  it("到点判定：08:59 不发、09:00 发、过了点照样发（补发）、false 永远不发（验收标准 1）", () => {
    expect(digestDue(at(1, 8, 59), "09:00")).toBe(false);
    expect(digestDue(at(1, 9, 0), "09:00")).toBe(true);
    expect(digestDue(at(1, 23, 30), "09:00")).toBe(true);
    expect(digestDue(at(1, 9, 0), false)).toBe(false);
    expect(digestDue(at(1, 23, 30), false)).toBe(false);
  });

  it("当天不重发：lastSent 等于今天不发、等于昨天照发（验收标准 1）", () => {
    expect(digestDue(at(1, 9, 0), "09:00", localDay(at(1, 9, 0)))).toBe(false);
    expect(digestDue(at(1, 9, 0), "09:00", "2026-11-30")).toBe(true);
  });
});

describe("maybeSendDigest", () => {
  it("到点发一条：digest 事件不带议题号、reason 首行带件数和超时件数、action 是 mrkdwn 清单、digest.json 记今天（验收标准 1）", async () => {
    const r = root();
    const cap = capture();
    const now = at(1, 9, 0);
    expect(await maybeSendDigest({ at: "09:00", now, root: r, gather: gatherWith(now, 1, 1), notify: cap.notify, warn: cap.warn })).toBe(true);
    expect(cap.sent).toHaveLength(1);
    expect(cap.sent[0].event).toBe("digest");
    expect(cap.sent[0].issue).toBeUndefined();
    expect(cap.sent[0].reason).toBe("今天有 2 件事等你处理，其中 1 件已等超过 24 小时。");
    expect(cap.sent[0].action).toContain("*卡住 · #1 标题 1 · ");
    expect(cap.sent[0].action).toContain("去掉 sandcastle:stuck");
    expect(cap.sent[0].action).toContain("\n等审 PR · #100 标题 100 · ");
    expect(readDigestState(r)).toEqual({ lastSent: "2026-12-01" });
  });

  it("08:59 不发、at 为 false 永远不发（验收标准 1）", async () => {
    const cap = capture();
    const morning = at(2, 8, 59);
    expect(await maybeSendDigest({ at: "09:00", now: morning, root: root(), gather: gatherWith(morning, 1, 0), notify: cap.notify, warn: cap.warn })).toBe(false);
    const noon = at(2, 12, 0);
    expect(await maybeSendDigest({ at: false, now: noon, root: root(), gather: gatherWith(noon, 1, 0), notify: cap.notify, warn: cap.warn })).toBe(false);
    expect(cap.sent).toHaveLength(0);
  });

  it("连调两次只发一次：第二次换一个全新 root（文件里没记过）也不发——内存里也记了一份（验收标准 1）", async () => {
    const cap = capture();
    const now = at(3, 9, 5);
    expect(await maybeSendDigest({ at: "09:00", now, root: root(), gather: gatherWith(now, 1, 0), notify: cap.notify, warn: cap.warn })).toBe(true);
    expect(await maybeSendDigest({ at: "09:00", now, root: root(), gather: gatherWith(now, 1, 0), notify: cap.notify, warn: cap.warn })).toBe(false);
    expect(cap.sent).toHaveLength(1);
  });

  it("第一次还没发完（notify 在途）时第二次也不发：main.ts 用 void 调、不阻塞循环，下一轮会在 notify 的几秒在途窗口里进来", async () => {
    const cap = capture();
    const now = at(8, 9, 0);
    // 不 await 第一次：它同步走到 await notify 就挂起，此时内存还没记「已发」（main.ts 的循环不等它）。
    // Don't await the first call: it runs synchronously up to the await on notify and suspends there, with "sent"
    // not yet recorded in memory (main.ts's loop doesn't wait for it).
    const first = maybeSendDigest({ at: "09:00", now, root: root(), gather: gatherWith(now, 1, 0), notify: cap.notify, warn: cap.warn });
    expect(await maybeSendDigest({ at: "09:00", now, root: root(), gather: gatherWith(now, 1, 0), notify: cap.notify, warn: cap.warn })).toBe(false);
    expect(await first).toBe(true);
    expect(cap.sent).toHaveLength(1);
  });

  it("文件里记了今天：不发（验收标准 1）", async () => {
    const r = root();
    writeDigestState(r, { lastSent: "2026-12-04" });
    const cap = capture();
    const now = at(4, 10, 0);
    expect(await maybeSendDigest({ at: "09:00", now, root: r, gather: gatherWith(now, 1, 0), notify: cap.notify, warn: cap.warn })).toBe(false);
    expect(cap.sent).toHaveLength(0);
  });

  it("空清单不发，但记为已发（验收标准 1）", async () => {
    const r = root();
    const cap = capture();
    const now = at(5, 9, 0);
    expect(await maybeSendDigest({ at: "09:00", now, root: r, gather: gatherWith(now, 0, 0), notify: cap.notify, warn: cap.warn })).toBe(false);
    expect(cap.sent).toHaveLength(0);
    expect(readDigestState(r)).toEqual({ lastSent: "2026-12-05" });
  });

  it("gather 抛错：只警告一行、不记已发（下一轮到点判定还在、会再试）", async () => {
    const r = root();
    const cap = capture();
    const now = at(6, 9, 0);
    expect(
      await maybeSendDigest({
        at: "09:00",
        now,
        root: r,
        gather: () => {
          throw new Error("rate limited");
        },
        notify: cap.notify,
        warn: cap.warn,
      }),
    ).toBe(false);
    expect(cap.sent).toHaveLength(0);
    expect(cap.warns).toHaveLength(1);
    expect(cap.warns[0]).toContain("收集待办汇总失败");
    expect(readDigestState(r)).toEqual({});
  });

  it("digest.json 是坏 JSON 时当没有：照样发（验收标准 1）", async () => {
    const r = root();
    mkdirSync(join(r, ".sandcastle", "logs"), { recursive: true });
    writeFileSync(join(r, ".sandcastle", "logs", "digest.json"), "not json{");
    const cap = capture();
    const now = at(7, 9, 0);
    expect(await maybeSendDigest({ at: "09:00", now, root: r, gather: gatherWith(now, 1, 0), notify: cap.notify, warn: cap.warn })).toBe(true);
    expect(cap.sent).toHaveLength(1);
  });

  it("序列（同一个 root 跨天）：没到→到→同一天晚些→次日没到→次日到，只在两个「到」的那轮发（验收标准 1、2）", async () => {
    const r = root();
    const cap = capture();
    const sends: boolean[] = [];
    for (const [day, hh, mm] of [[8, 8, 59], [8, 9, 0], [8, 15, 0], [9, 8, 0], [9, 9, 0]] as const) {
      const now = at(day, hh, mm);
      sends.push(await maybeSendDigest({ at: "09:00", now, root: r, gather: gatherWith(now, 1, 0), notify: cap.notify, warn: cap.warn }));
    }
    expect(sends).toEqual([false, true, false, false, true]);
    expect(cap.sent).toHaveLength(2);
  });

  it("英文文案：reason 和 action 都随终端语言", async () => {
    setTermLanguage("en", {});
    const cap = capture();
    const now = at(10, 9, 0);
    expect(await maybeSendDigest({ at: "09:00", now, root: root(), gather: gatherWith(now, 1, 0), notify: cap.notify, warn: cap.warn })).toBe(true);
    expect(cap.sent[0].reason).toBe("1 item waiting on you; 1 of them past 24 hours.");
    // 标题是数据不翻译，固定文案（类别、动作、等待时长）随语言。
    // The title is data and stays; the fixed wording (kind, action, wait) follows the language.
    expect(cap.sent[0].action).toContain("*stuck · #1 标题 1 · ");
    expect(cap.sent[0].action).toContain("waited 2d");
    setTermLanguage("zh", {});
  });
});
