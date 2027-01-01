/**
 * src/console/ci-drift.ts 的单测（#1412 验收标准 1、#1413 验收标准 2）：纯函数 ciDrift 把「控制器合并的 PR」（merges.jsonl）与
 * 「merge / rebase 阶段、带 checks 的留 PR 事件」（events.jsonl，#1411、#1413）按时间倒序取最近 20 条，算出「门槛过、CI 挂」的
 * 条数、总数和要不要提示（比例 ≥ 20% 且至少 2 条）——空输入、阈值两侧、只看最近 20 条、事件按 issue + delivery 去重取最新一条
 * （merge、rebase 两个阶段合在一起去重）、缺 delivery 的行不并成一条、不带 checks 的留 PR 与别的阶段不计入、同一 PR 先失败后合并
 * 两份记录各算一条、at 解析不出的丢掉、issue / delivery 带任意字符（控制字符、反斜杠、近形字符、孤立代理项、超长串）不撞键、
 * 不改输入。
 * 全部用直构的窄输入，不读盘、不依赖网络与真实仓库。
 * Unit tests for src/console/ci-drift.ts (#1412 acceptance 1, #1413 acceptance 2): the pure ciDrift takes the controller's
 * merged PRs (merges.jsonl) and the merge- or rebase-phase PR-left events carrying checks (events.jsonl, #1411 and #1413),
 * keeps the latest 20 by time, and counts how many "passed the gate but failed CI" — the count, the total and whether to
 * warn (ratio ≥ 20% and at least 2) — empty input, both sides of each threshold, only the latest 20, events deduplicated by
 * issue + delivery keeping the newest (the merge and rebase phases dedupe together), rows without a delivery never folded
 * together, PRs left without checks and other phases left out, one PR failing first and merging later counting once in
 * each file, unparsable at dropped, no key collision whatever characters issue / delivery carry (control characters,
 * backslashes, look-alikes, lone surrogates, overlong strings), inputs untouched. Everything uses directly constructed
 * narrow inputs — no disk, no network, no real repo.
 */

import { describe, expect, it } from "vitest";
import type { FailureEvent } from "../src/events.ts";
import type { MergeRecord } from "../src/metrics.ts";
import { CI_DRIFT_MIN, CI_DRIFT_RATIO, CI_DRIFT_WINDOW, ciDrift } from "../src/console/ci-drift.ts";

/** 第 n 分钟的 ISO 时刻（n 越大越新）。 / The ISO instant n minutes in (a larger n is newer). */
const at = (n: number): string => new Date(Date.UTC(2026, 0, 20) + n * 60_000).toISOString();
const merge = (issue: string, pr: string, n: number): MergeRecord => ({ issue, pr, at: at(n) });
/** 一条 merge 阶段的留 PR 事件，默认带一个失败的检查名；over 覆盖任意字段。 / A merge-phase PR-left event, one failed check by default; over replaces any field. */
const left = (issue: string, delivery: string | undefined, n: number, over: Partial<FailureEvent> = {}): FailureEvent =>
  ({ at: at(n), issue, ...(delivery === undefined ? {} : { delivery }), phase: "merge", class: "code", reason: "检查失败 / checks failed", checks: ["build"], ...over }) as FailureEvent;
/** 一条 rebase 阶段的留 PR 事件（rebase 补救路径，#1413 起带失败检查名），其余同 left；over 覆盖任意字段。 / A rebase-phase PR-left event (the rebase rescue path, carrying failed check names since #1413), otherwise as left; over replaces any field. */
const rebased = (issue: string, delivery: string | undefined, n: number, over: Partial<FailureEvent> = {}): FailureEvent =>
  ({ ...left(issue, delivery, n), phase: "rebase", ...over }) as FailureEvent;
/** n 条合并记录，时刻 1..n 连续。 / n merge records at minutes 1..n in a row. */
const merges = (n: number, from = 1): MergeRecord[] => Array.from({ length: n }, (_, i) => merge(String(100 + i), String(200 + i), from + i));

describe("ciDrift 纯函数（#1412 验收标准 1）", () => {
  it("常量：窗口 20 条、比例 20%、至少 2 条（#1406 上人的决定）", () => {
    expect(CI_DRIFT_WINDOW).toBe(20);
    expect(CI_DRIFT_RATIO).toBe(0.2);
    expect(CI_DRIFT_MIN).toBe(2);
  });

  it("空输入：{ failed: 0, total: 0, warn: false }，结果只有这三个键", () => {
    expect(ciDrift([], [])).toEqual({ failed: 0, total: 0, warn: false });
    expect(Object.keys(ciDrift([], [])).sort()).toEqual(["failed", "total", "warn"]);
  });

  it("阈值：1 条失败 + 4 条合并不提示（比例到了 20%，但不到 2 条）", () => {
    expect(ciDrift(merges(4), [left("7", "7-1", 5)])).toEqual({ failed: 1, total: 5, warn: false });
  });

  it("阈值：2 条失败 + 8 条合并提示（恰好 20%、恰好 2 条）", () => {
    expect(ciDrift(merges(8), [left("7", "7-1", 9), left("8", "8-1", 10)])).toEqual({ failed: 2, total: 10, warn: true });
  });

  it("阈值：2 条失败 + 9 条合并不提示（11 条里 2 条不到 20%）", () => {
    expect(ciDrift(merges(9), [left("7", "7-1", 10), left("8", "8-1", 11)])).toEqual({ failed: 2, total: 11, warn: false });
  });

  it("阈值：2 条失败 + 3 条合并提示（2/5）", () => {
    expect(ciDrift(merges(3), [left("7", "7-1", 4), left("8", "8-1", 5)])).toEqual({ failed: 2, total: 5, warn: true });
  });

  it("阈值：恰好 20% 且满 2 条就提示——4 条失败 + 16 条合并（4/20）、3 条失败 + 12 条合并（3/15）；差一条就不到 20%——3 条失败 + 13 条合并（3/16）、3 条失败 + 14 条合并（3/17）不提示", () => {
    const failed = (n: number, from: number): FailureEvent[] => Array.from({ length: n }, (_, i) => left(String(300 + i), `${300 + i}-1`, from + i));
    expect(ciDrift(merges(16), failed(4, 20))).toEqual({ failed: 4, total: 20, warn: true });
    expect(ciDrift(merges(12), failed(3, 20))).toEqual({ failed: 3, total: 15, warn: true });
    expect(ciDrift(merges(13), failed(3, 20))).toEqual({ failed: 3, total: 16, warn: false });
    expect(ciDrift(merges(14), failed(3, 20))).toEqual({ failed: 3, total: 17, warn: false });
  });

  it("只有失败、没有合并时按现有样本算：2 条失败提示，1 条失败不提示", () => {
    expect(ciDrift([], [left("7", "7-1", 1), left("8", "8-1", 2)])).toEqual({ failed: 2, total: 2, warn: true });
    expect(ciDrift([], [left("7", "7-1", 1)])).toEqual({ failed: 1, total: 1, warn: false });
  });

  it("只看最近 20 条：窗口外的旧失败不拉高比例，窗口外的旧合并不稀释比例（与文件顺序无关，按时间倒序）", () => {
    // at 0..24 是 25 条合并，at 25..28 四条失败：窗口是 at 9..28（16 条合并 + 4 条失败），4/20 提示——不截断的话是
    // 4/29，窗口外的旧合并会把比例稀释到 20% 以下。 / Minutes 0..24 are 25 merges, minutes 25..28 four failures: the
    // window is minutes 9..28 (16 merges + 4 failures), 4 / 20 warns — uncut it would be 4 / 29, the old merges
    // outside the window diluting the ratio below 20%.
    const m = merges(25, 0);
    const f = [left("7", "7-1", 25), left("8", "8-1", 26), left("9", "9-1", 27), left("10", "10-1", 28)];
    expect(ciDrift(m, f)).toEqual({ failed: 4, total: 20, warn: true });
    // 旧失败在窗口外：at 1..3 的三条失败比 20 条合并都旧，最近 20 条里只有 1 条失败，不提示。
    // / The old failures fall outside: the three at minutes 1..3 are older than all 20 merges, so only one of the
    // latest 20 failed, no warning.
    expect(ciDrift(merges(20, 5), [left("7", "7-1", 1), left("8", "8-1", 2), left("9", "9-1", 3), left("10", "10-1", 26)])).toEqual({ failed: 1, total: 20, warn: false });
    // 同一组数据倒着给（文件最新在前）：结果不变。 / The same data reversed (newest first, as a file might list
    // them): the same result.
    expect(ciDrift([...m].reverse(), [...f].reverse())).toEqual({ failed: 4, total: 20, warn: true });
  });

  it("同一 issue + delivery 的重复事件只算一次：两条同交付的事件 + 3 条合并是 1/4、不提示", () => {
    expect(ciDrift(merges(3), [left("7", "7-1", 4), left("7", "7-1", 5)])).toEqual({ failed: 1, total: 4, warn: false });
  });

  it("去重取最新一条，并按最新那条的时刻排进窗口：旧事件在窗口外、新事件在窗口内时算 1 条", () => {
    // 同一交付先记了一条很早的失败（at 1）、后来又记了一条最新的（at 29）；中间 20 条合并（at 2..21）。 / One
    // delivery recorded a failure long ago (minute 1) and again just now (minute 29); 20 merges sit between (minutes 2..21).
    // 窗口 = 新事件（29）+ 合并 3..21，共 20 条、失败 1 条。 / The window = the new event (29) + merges at minutes
    // 3..21 — 20 rows, 1 failed.
    expect(ciDrift(merges(20, 2), [left("7", "7-1", 1), left("7", "7-1", 29)])).toEqual({ failed: 1, total: 20, warn: false });
    // 反过来：新事件也在窗口外（at 1 的两条同交付 + 20 条更新的合并）→ 0 / 20。 / The other way round: the newest
    // copy is still outside (both copies at minute 1 plus 20 newer merges) — 0 / 20.
    expect(ciDrift(merges(20, 2), [left("7", "7-1", 1), left("7", "7-1", 1)])).toEqual({ failed: 0, total: 20, warn: false });
  });

  it("去重按 issue + delivery：不同议题、不同交付各算各的（即使 delivery 字面相同）", () => {
    expect(ciDrift(merges(3), [left("7", "x", 4), left("8", "x", 5)])).toEqual({ failed: 2, total: 5, warn: true });
    expect(ciDrift(merges(3), [left("7", "7-1", 4), left("7", "7-2", 5)])).toEqual({ failed: 2, total: 5, warn: true });
  });

  it("issue / delivery 带什么字符都不撞键、不往外抛：控制字符（TAB / LF / CR）、反斜杠、引号、逗号、近形字符、空串、孤立代理项、超长串", () => {
    // 朴素拼接会撞的两对：("71", ",x") 与 ("7", "1,x") 拼出来都是 "71,x"，按 issue + at 拼也一样。 / Two pairs a
    // naive join would collide: ("71", ",x") and ("7", "1,x") both join into "71,x", and so does issue + at.
    expect(ciDrift([], [left("71", ",x", 1), left("7", "1,x", 2)])).toEqual({ failed: 2, total: 2, warn: true });
    expect(ciDrift([], [left("71,x", undefined, 1), left("7", undefined, 2)])).toEqual({ failed: 2, total: 2, warn: true });
    // 每个值分别当 issue、当 delivery：值相同才是同一次留 PR，值不同就是两次。 / Each value below takes a turn
    // as the issue and as the delivery: equal values are one left PR, different values two.
    const odd = ["7,1\",x", "7\t", "7\n", "7\r", "7\\", "７", "\ud800", "", "7".repeat(5000)];
    for (const [i, a] of odd.entries()) {
      for (const [j, b] of odd.entries()) {
        const rows = i === j ? 1 : 2;
        expect(ciDrift([], [left(a, "d", 1), left(b, "d", 2)]).failed).toBe(rows);
        // 空串 delivery 按缺失算，上面单测过；这里只比非空的。 / An empty-string delivery counts as absent (its
        // own test above); here only non-empty ones are compared.
        if (a !== "" && b !== "") expect(ciDrift([], [left("7", a, 1), left("7", b, 2)]).failed).toBe(rows);
      }
    }
  });

  it("缺 delivery 的两条不同 at 不并成一条：2 条失败 + 3 条合并照常提示", () => {
    expect(ciDrift(merges(3), [left("7", undefined, 4), left("8", undefined, 5)])).toEqual({ failed: 2, total: 5, warn: true });
    // 同一议题、没有 delivery、at 不同也各算一条。 / The same issue, no delivery, different instants: two rows too.
    expect(ciDrift(merges(3), [left("7", undefined, 4), left("7", undefined, 5)])).toEqual({ failed: 2, total: 5, warn: true });
    // delivery 是空串的同样按缺失算：同一议题两条不会并成一条。 / An empty-string delivery counts as absent too:
    // two rows of one issue never fold into one.
    expect(ciDrift(merges(3), [left("7", "", 4), left("7", "", 5)])).toEqual({ failed: 2, total: 5, warn: true });
  });

  it("缺 delivery 的行不和带 delivery 的行合并：同议题一有一无各算一条", () => {
    expect(ciDrift(merges(3), [left("7", undefined, 4), left("7", "7-1", 5)])).toEqual({ failed: 2, total: 5, warn: true });
  });

  it("不计入：不带 checks 的 merge / rebase 留 PR（超时、rebase 冲突等）、checks: []、别的阶段（gate、implement）带 checks、阶段名只是长得像（大小写、空白、控制字符、近形字符）、checks 不是数组——都不进分子也不进分母", () => {
    const out: FailureEvent[] = [
      left("7", "7-1", 1, { checks: undefined, reason: "等检查超时 / timed out waiting for checks" }),
      rebased("13", "13-1", 7, { checks: undefined, reason: "rebase 和 main 有冲突 / rebase conflicts with main" }),
      left("8", "8-1", 2, { checks: [] }),
      left("9", "9-1", 3, { phase: "gate" }),
      left("10", "10-1", 4, { phase: "implement" }),
      { ...left("11", "11-1", 5), checks: "build" } as unknown as FailureEvent,
    ];
    // 阶段名要严格相等（#1413 放行的是 merge、rebase 两个确切值）：大小写不同、首尾空白、控制字符、近形字符都不认。
    // / The phase must match exactly (#1413 lets through exactly merge and rebase): another case, surrounding whitespace, a
    // control character or a look-alike doesn't count.
    const phased = (issue: string, n: number, phase: string): FailureEvent => ({ ...left(issue, `${issue}-1`, n), phase }) as unknown as FailureEvent;
    out.push(
      phased("14", 8, "Merge"), phased("15", 9, "REBASE"), phased("16", 10, " rebase"), phased("17", 11, "rebase\n"),
      phased("18", 12, "rebase\u0000"), phased("19", 13, "ｍerge"), phased("20", 14, "ｒebase"), phased("21", 15, "rebase "),
    );
    expect(ciDrift(merges(3), [...out, left("12", "12-1", 6)])).toEqual({ failed: 1, total: 4, warn: false });
    // 只有不计入的事件：和空输入一样。 / Only left-out events: the same as empty input.
    expect(ciDrift([], out)).toEqual({ failed: 0, total: 0, warn: false });
  });

  it("同一个 PR 先因检查失败留 PR、后来合并：merges 和 events 各算一条（分母 +2、分子 +1）", () => {
    expect(ciDrift([merge("7", "71", 5)], [left("7", "7-1", 4)])).toEqual({ failed: 1, total: 2, warn: false });
    // 两个这样的 PR 加 1 条别的合并：2/5 提示。 / Two such PRs plus one other merge: 2 / 5, a warning.
    expect(ciDrift([merge("7", "71", 5), merge("8", "81", 6), merge("9", "91", 7)], [left("7", "7-1", 4), left("8", "8-1", 4)])).toEqual({ failed: 2, total: 5, warn: true });
  });

  it("合并记录不去重：同一议题重开后再合并两行算两条（与趋势页「合并的 PR」同口径）", () => {
    expect(ciDrift([merge("7", "71", 5), merge("7", "72", 6)], [left("8", "8-1", 7)])).toEqual({ failed: 1, total: 3, warn: false });
  });

  it("at 解析不出的记录丢掉：两边都不是「有」，也不往外抛", () => {
    const bad = [
      { issue: "7", pr: "71", at: "not-a-date" },
      { issue: "7", pr: "72", at: "" },
      { issue: "7", pr: "73", at: "昨天" },
    ] as MergeRecord[];
    const badEvents = [
      left("7", "7-1", 0, { at: "昨天" }),
      left("8", "8-1", 0, { at: "" }),
    ];
    expect(ciDrift(bad, badEvents)).toEqual({ failed: 0, total: 0, warn: false });
    expect(ciDrift([...bad, ...merges(2)], [...badEvents, left("9", "9-1", 9)])).toEqual({ failed: 1, total: 3, warn: false });
    // 同一交付两条：旧的那条 at 非法只丢它自己，新的一条照常算。 / One delivery, two rows: the old row with a bad
    // at is dropped alone, the new row still counts.
    expect(ciDrift(merges(3), [left("7", "7-1", 0, { at: "nope" }), left("7", "7-1", 5)])).toEqual({ failed: 1, total: 4, warn: false });
  });

  it("字段畸形时不往外抛：issue / delivery 不是字符串按缺失处理，两份记录互相分得开", () => {
    const odd = [
      { ...left("7", "7-1", 4), issue: 7, delivery: 71 },
      { ...left("7", "7-1", 5), issue: 7, delivery: 71 },
      { ...left("7", undefined, 6), issue: null },
    ] as unknown as FailureEvent[];
    // 前两条的 issue / delivery 都不是字符串、都按缺失算，at 又不同：各算一条；第三条同样：3 / 6 提示。
    // / The first two carry a non-string issue / delivery, both count as absent, and their instants differ: one row
    // each; the third likewise: 3 / 6, a warning.
    expect(ciDrift(merges(3), odd)).toEqual({ failed: 3, total: 6, warn: true });
    // delivery 不是字符串的同一议题两条、at 也相同：退到 issue + at，认作同一条。 / The same issue twice with a
    // non-string delivery and the same instant: it falls back to issue + at and reads as one row.
    const same = [{ ...left("7", undefined, 4), delivery: 71 }, { ...left("7", undefined, 4), delivery: 71 }] as unknown as FailureEvent[];
    expect(ciDrift([], same)).toEqual({ failed: 1, total: 1, warn: false });
  });

  it("rebase 补救路径（#1413）：rebase 阶段带 checks 的留 PR 事件同样计入分子与分母", () => {
    // 只有 rebase 阶段的失败：2 条 + 3 条合并是 2/5，提示。 / Rebase-phase failures only: 2 plus 3 merges is 2 / 5, a warning.
    expect(ciDrift(merges(3), [rebased("7", "7-1", 4), rebased("8", "8-1", 5)])).toEqual({ failed: 2, total: 5, warn: true });
    expect(ciDrift([], [rebased("7", "7-1", 1), rebased("8", "8-1", 2)])).toEqual({ failed: 2, total: 2, warn: true });
    // 和 merge 阶段的混在一起：一样算。 / Mixed with merge-phase ones: counted alike.
    expect(ciDrift(merges(3), [left("7", "7-1", 4), rebased("8", "8-1", 5)])).toEqual({ failed: 2, total: 5, warn: true });
    expect(ciDrift(merges(3), [rebased("7", "7-1", 4), left("8", "8-1", 5)])).toEqual({ failed: 2, total: 5, warn: true });
    // 按时刻进窗口、把最旧的合并挤出去：20 条合并（at 1..20）之后一条 rebase 失败（at 25）→ 窗口是 at 2..20 + 25，1 / 20。
    // / It enters the window by instant and pushes the oldest merge out: 20 merges (minutes 1..20) then one rebase
    // failure (minute 25) — the window is minutes 2..20 plus 25, 1 / 20.
    expect(ciDrift(merges(20, 1), [rebased("7", "7-1", 25)])).toEqual({ failed: 1, total: 20, warn: false });
    // rebase 阶段不带 checks 的（rebase 冲突、门槛失败、被挡下等）照旧不计入。 / A rebase-phase row without checks (a
    // rebase conflict, a failed gate, a hold…) still counts toward neither side.
    expect(ciDrift(merges(3), [rebased("7", "7-1", 1, { checks: undefined }), rebased("8", "8-1", 2, { checks: [] }), rebased("9", "9-1", 3)])).toEqual({ failed: 1, total: 4, warn: false });
  });

  it("rebase 补救路径（#1413）：不与 merge 阶段重复计数——去重键不带 phase，同一 issue + delivery 的 merge + rebase 两条只算一次", () => {
    expect(ciDrift(merges(3), [left("7", "7-1", 4), rebased("7", "7-1", 5)])).toEqual({ failed: 1, total: 4, warn: false });
    // 文件顺序、哪条新哪条旧都不影响条数。 / File order and which one is newer don't change the count.
    expect(ciDrift(merges(3), [rebased("7", "7-1", 5), left("7", "7-1", 4)])).toEqual({ failed: 1, total: 4, warn: false });
    expect(ciDrift(merges(3), [rebased("7", "7-1", 4), left("7", "7-1", 5)])).toEqual({ failed: 1, total: 4, warn: false });
    // 一次交付 merge 阶段失败、rebase 阶段又失败，只算 1 条：加另一交付的 rebase 失败和 3 条合并是 2/5。 / One delivery
    // failing in the merge phase and again in the rebase phase is 1 row: with another delivery's rebase failure and 3
    // merges that is 2 / 5.
    expect(ciDrift(merges(3), [left("7", "7-1", 4), rebased("7", "7-1", 5), rebased("8", "8-1", 6)])).toEqual({ failed: 2, total: 5, warn: true });
    // 进窗口的时刻取两条里最新的那条（旧 merge at 1、新 rebase at 29，中间 20 条合并 at 2..21）：1 / 20。 / The instant
    // that enters the window is the newer of the two (an old merge row at minute 1, a new rebase row at minute 29, 20
    // merges between at minutes 2..21): 1 / 20.
    expect(ciDrift(merges(20, 2), [left("7", "7-1", 1), rebased("7", "7-1", 29)])).toEqual({ failed: 1, total: 20, warn: false });
    // 反过来：新的一条也在窗口外（rebase at 1、merge at 1，后面 20 条更新的合并）→ 0 / 20。 / The other way round: the
    // newer one is outside too (rebase at minute 1, merge at minute 1, then 20 newer merges) — 0 / 20.
    expect(ciDrift(merges(20, 2), [rebased("7", "7-1", 1), left("7", "7-1", 1)])).toEqual({ failed: 0, total: 20, warn: false });
    // 同一议题、不同交付、不同阶段：各算一条。 / One issue, different deliveries in different phases: one row each.
    expect(ciDrift(merges(3), [left("7", "7-1", 4), rebased("7", "7-2", 5)])).toEqual({ failed: 2, total: 5, warn: true });
  });

  it("纯函数：不改输入（记录对象冻结）、两个数组的顺序原样", () => {
    const m = merges(3).map((x) => Object.freeze(x));
    const f = [left("7", "7-1", 4), left("8", "8-1", 5)].map((x) => Object.freeze(x));
    expect(ciDrift(m, f)).toEqual({ failed: 2, total: 5, warn: true });
    expect(m.map((x) => x.at)).toEqual([at(1), at(2), at(3)]);
    expect(f.map((x) => x.at)).toEqual([at(4), at(5)]);
  });
});
