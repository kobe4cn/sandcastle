// board-forge（#1378，工厂总览六-1）的测试：buildBoardForge 把 picked 列表按标签分成卡住 / 待审、原因取该议题
// 最后一条 notify:stuck 事件、标题截 200 码点原因截 300 码点、stuckCards 按议题号升序；writeBoardForge 原子写 +
// 失败只警告；readBoardForge 对缺失 / 坏 JSON / 顶层字段不对一律 undefined（不冒充 0），卡住列表里单张字段不对
// 丢掉那张，路径不是普通文件（管道 / 目录 / 符号链接）就不读、同样 undefined；writeBoardForgePass 是控制器一轮的
// 写入步骤（列议题 / 读事件 / 写盘，失败只警告不抛）；main.ts 在 writeMetricsPass 里接线、不在 plan 里写。
// #1387（六-2b）起待审票也有清单 reviewCards：构造端同样按议题号升序、review 取清单张数，读端丢坏卡、标题再截
// 一次，旧文件没有这个字段时 review 照文件、清单按空，在但不是数组整份 undefined。
// board-forge tests (#1378, factory overview part 6-1): buildBoardForge splits the picked listing into stuck / review
// by label, takes the reason from the ticket's last notify:stuck event, clips titles to 200 and reasons to 300 code
// points, and orders stuckCards by issue number; writeBoardForge writes atomically and only warns on failure;
// readBoardForge returns undefined for a missing file / broken JSON / mistyped top-level fields (never posing as 0),
// drops a stuck card with a mistyped field, and never reads a path that isn't a regular file (pipe / directory /
// symlink), answering undefined there too; writeBoardForgePass is the controller's per-pass write step (list / read
// events / write, failures only warn and never throw); main.ts wires it into writeMetricsPass, never into plan.
// Since #1387 (part 6-2b) the in-review tickets have a list too, reviewCards: the build orders it the same way and
// takes `review` from its length, the reader drops bad cards and clips titles once more, an old file without the
// field keeps `review` with an empty list, and a present non-array reads the whole file as undefined.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { FailureEvent } from "../src/events.ts";
import { BOARD_FORGE_JSON, buildBoardForge, isBoardForgeFresh, readBoardForge, writeBoardForge, writeBoardForgePass, type BoardForge, type BoardForgeCard, type BoardForgeIssue } from "../src/board-forge.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-board-forge-"));
  dirs.push(d);
  return d;
};

const NOW = Date.parse("2026-12-31T03:00:00.000Z");
const AT = "2026-12-31T03:00:00.000Z";
const MINUTE = 60_000;
const LABELS = { stuck: "sandcastle:stuck", prOpen: "sandcastle:pr-open" };
/** 一条列出的议题（picked 列表里的一项）。 / One listed ticket (an item of the picked listing). */
const listed = (number: number, title: string, labels: string[] = []): BoardForgeIssue => ({ number, title, labels });
/** 一条卡住事件（markStuck 记下的那种）。 / A stuck event (the kind markStuck records). */
const stuckEvent = (issue: number, reason: string, phase = "land", at = "2026-12-30T10:00:00.000Z"): FailureEvent => ({
  at,
  issue: String(issue),
  phase,
  class: "code",
  reason,
  notify: "stuck",
});
const build = (issues: BoardForgeIssue[], events: FailureEvent[] = [], pollIntervalMs = 10 * MINUTE): BoardForge =>
  buildBoardForge(issues, events, NOW, pollIntervalMs, LABELS);
/** 直接往 board-forge.json 写一段文本（造坏文件用）。 / Write raw text to board-forge.json (for planting a bad file). */
const plant = (root: string, text: string): void => {
  mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
  writeFileSync(join(root, BOARD_FORGE_JSON), text);
};
const HAN = /\p{Script=Han}/u;

describe("buildBoardForge", () => {
  it("分类：带 stuck 的算卡住（stuck = 卡片数），带 pr-open 的算待审，两个都不带的哪边都不算（验收标准 1、2）", () => {
    const snap = build([
      listed(31, "卡住的票", [LABELS.stuck]),
      listed(32, "等人审的 PR", [LABELS.prOpen]),
      listed(33, "又卡住又开着 PR", [LABELS.stuck, LABELS.prOpen]),
      listed(34, "只是在排队"),
    ]);
    expect(snap).toEqual({
      at: AT,
      pollIntervalMs: 10 * MINUTE,
      review: 2,
      stuck: 2,
      stuckCards: [{ issue: 31, title: "卡住的票" }, { issue: 33, title: "又卡住又开着 PR" }],
      reviewCards: [{ issue: 32, title: "等人审的 PR" }, { issue: 33, title: "又卡住又开着 PR" }],
    });
  });

  it("待审清单 reviewCards（#1387）：带 pr-open 的议题逐张进清单、只有议题号和标题两个字段，按议题号升序，review 是清单的张数", () => {
    const snap = build([listed(95, "九五的 PR", [LABELS.prOpen]), listed(91, "九一的 PR", [LABELS.prOpen]), listed(93, "只是排队")]);
    expect(snap.reviewCards).toEqual([{ issue: 91, title: "九一的 PR" }, { issue: 95, title: "九五的 PR" }]);
    expect(snap.review).toBe(2);
    // 只有 issue / title 两个键（toEqual 忽略 undefined 值，多出来的键要单独断言）。 / Only the issue / title keys (toEqual ignores undefined values, so extra keys are asserted separately).
    expect(snap.reviewCards.map((c) => Object.keys(c))).toEqual([["issue", "title"], ["issue", "title"]]);
  });

  it("同一张票既卡住又开着 PR：两份清单里都有，口径不变——卡住那张带原因 / 阶段，待审那张不带", () => {
    const snap = build([listed(33, "又卡住又开着 PR", [LABELS.stuck, LABELS.prOpen]), listed(35, "只是待审", [LABELS.prOpen])], [stuckEvent(33, "卡住的原因", "gate")]);
    expect(snap.review).toBe(2);
    expect(snap.stuck).toBe(1);
    expect(snap.stuckCards).toEqual([{ issue: 33, title: "又卡住又开着 PR", reason: "卡住的原因", phase: "gate" }]);
    expect(snap.reviewCards).toEqual([{ issue: 33, title: "又卡住又开着 PR" }, { issue: 35, title: "只是待审" }]);
  });

  it("待审标题截到 200 码点，代理对不劈开；正好 200 码点的原样；空串原样", () => {
    // 201 码点（前 199 个是 emoji）：按码点截留 199 个 emoji 加 1 个字母。 / A 201-code-point title (the first 199 emoji): code-point clipping keeps 199 emoji plus one letter.
    const snap = build([listed(71, `${"😀".repeat(199)}ab`, [LABELS.prOpen]), listed(72, "字".repeat(200), [LABELS.prOpen]), listed(73, "", [LABELS.prOpen])]);
    expect(snap.reviewCards).toEqual([{ issue: 71, title: `${"😀".repeat(199)}a` }, { issue: 72, title: "字".repeat(200) }, { issue: 73, title: "" }]);
    expect(Array.from(snap.reviewCards[0]?.title ?? "")).toHaveLength(200);
  });

  it("真没有卡住 / 待审时是 0 和空列表（写端如实写 0，「不冒充 0」是读端对坏文件的要求）（验收标准 1）", () => {
    expect(build([])).toEqual({ at: AT, pollIntervalMs: 10 * MINUTE, review: 0, stuck: 0, stuckCards: [], reviewCards: [] });
    expect(build([listed(34, "只是在排队")])).toEqual({ at: AT, pollIntervalMs: 10 * MINUTE, review: 0, stuck: 0, stuckCards: [], reviewCards: [] });
  });

  it("原因与阶段：取该议题最后一条 notify:stuck 事件的 reason / phase；没有事件（agent 自己打的 stuck 标签）就不带（验收标准 2）", () => {
    const events = [
      stuckEvent(41, "第一次卡住", "land", "2026-12-28T10:00:00.000Z"),
      stuckEvent(42, "别的议题卡住", "prep"),
      stuckEvent(41, "后来又卡住", "gate", "2026-12-30T10:00:00.000Z"),
    ];
    const snap = build([listed(43, "agent 自己打的 stuck 标签", [LABELS.stuck]), listed(41, "有事件的票", [LABELS.stuck])], events);
    expect(snap.stuckCards).toEqual([
      { issue: 41, title: "有事件的票", reason: "后来又卡住", phase: "gate" },
      { issue: 43, title: "agent 自己打的 stuck 标签" },
    ]);
    // reason / phase 键确实不存在（toEqual 忽略 undefined 值，键存在与否要单独断言）。 / The reason / phase keys are truly absent (toEqual ignores undefined values, so key presence is asserted separately).
    expect(snap.stuckCards[1]).not.toHaveProperty("reason");
    expect(snap.stuckCards[1]).not.toHaveProperty("phase");
  });

  it("只认 notify 为 stuck 的事件：同议题的 leftForHuman 通知、不发通知的失败事件都不当原因（验收标准 2）", () => {
    const events: FailureEvent[] = [
      { ...stuckEvent(51, "卡住的原因"), notify: "stuck" },
      { ...stuckEvent(51, "留给人的原因"), notify: "leftForHuman" },
      { at: "2026-12-30T12:00:00.000Z", issue: "51", phase: "gate", class: "transient", reason: "重试中，没发通知" },
    ];
    const snap = build([listed(51, "票", [LABELS.stuck])], events);
    expect(snap.stuckCards).toEqual([{ issue: 51, title: "票", reason: "卡住的原因", phase: "land" }]);
    // 全是不算的事件就等于没有事件。 / With no event that counts, it is the same as no event.
    const none = build([listed(52, "票", [LABELS.stuck])], [{ ...stuckEvent(52, "留给人的原因"), notify: "leftForHuman" }]);
    expect(none.stuckCards).toEqual([{ issue: 52, title: "票" }]);
  });

  it("原因 / 阶段是空串时不写键（读端按「原因未知」画）；两个各看各的（验收标准 2）", () => {
    const snap = build(
      [listed(61, "都空", [LABELS.stuck]), listed(62, "原因空", [LABELS.stuck]), listed(63, "阶段空", [LABELS.stuck])],
      [stuckEvent(61, "", ""), stuckEvent(62, "", "gate"), stuckEvent(63, "有原因", "")],
    );
    expect(snap.stuckCards).toEqual([{ issue: 61, title: "都空" }, { issue: 62, title: "原因空", phase: "gate" }, { issue: 63, title: "阶段空", reason: "有原因" }]);
  });

  it("截断：标题截到 200 码点、原因截到 300 码点，代理对不劈开；正好 200 / 300 码点的原样（验收标准 1）", () => {
    // 标题 201 码点（前 199 个是 emoji）：按码点截留 199 个 emoji 加 1 个字母；按 UTF-16 单元截会留成 199 个 emoji 加「ab」。
    // A 201-code-point title (the first 199 emoji): code-point clipping keeps 199 emoji plus one letter; UTF-16-unit clipping would keep 199 emoji plus "ab".
    const long = build([listed(71, `${"😀".repeat(199)}ab`, [LABELS.stuck])], [stuckEvent(71, `${"错".repeat(300)}多出来`)]);
    expect(long.stuckCards[0]?.title).toBe(`${"😀".repeat(199)}a`);
    expect(Array.from(long.stuckCards[0]?.title ?? "")).toHaveLength(200);
    expect(long.stuckCards[0]?.reason).toBe("错".repeat(300));
    // 空串原样。 / An empty string stays empty.
    expect(build([listed(73, "", [LABELS.stuck])], [stuckEvent(73, "原因")]).stuckCards).toEqual([{ issue: 73, title: "", reason: "原因", phase: "land" }]);
    const edge = build([listed(72, "字".repeat(200), [LABELS.stuck])], [stuckEvent(72, "因".repeat(300))]);
    expect(edge.stuckCards).toEqual([{ issue: 72, title: "字".repeat(200), reason: "因".repeat(300), phase: "land" }]);
  });

  it("控制字符（TAB / LF / CR）、反斜杠、引号、双向控制符与近形字符原样进快照：这里只截断，脱敏在 forge 包装层已做（验收标准 1）", () => {
    const title = "标\t题\r\n第二行 \"引号\" \\反斜杠 \u202e\u2028 ｉｌ０１";
    const reason = "原\t因\n\\ \" ' \u202e";
    // 标题里转义写的是 U+202E（从右到左覆盖，双向控制符）和 U+2028（行分隔符），原因里是 U+202E。
    // The escapes in the title are U+202E (RIGHT-TO-LEFT OVERRIDE, a bidi control) and U+2028 (LINE SEPARATOR); the reason carries U+202E.
    const snap = build([listed(81, title, [LABELS.stuck]), listed(82, title, [LABELS.prOpen])], [stuckEvent(81, reason)]);
    expect(snap.stuckCards).toEqual([{ issue: 81, title, reason, phase: "land" }]);
    // 待审标题同样只截断、不清洗（控制字符的清洗是读端的事）。 / An in-review title is likewise only clipped, never cleaned (cleaning control characters is the reader's job).
    expect(snap.reviewCards).toEqual([{ issue: 82, title }]);
  });

  it("stuckCards 按议题号升序（读端取前 5 张）；不改入参（验收标准 1）", () => {
    const issues: BoardForgeIssue[] = [listed(95, "九五", [LABELS.stuck]), listed(91, "九一", [LABELS.stuck]), listed(93, "九三", [LABELS.stuck])];
    const events: FailureEvent[] = [stuckEvent(95, "九五的原因"), stuckEvent(91, "九一的原因")];
    const before = JSON.stringify({ issues, events });
    const snap = build(issues, events);
    expect(snap.stuckCards).toEqual([
      { issue: 91, title: "九一", reason: "九一的原因", phase: "land" },
      { issue: 93, title: "九三" },
      { issue: 95, title: "九五", reason: "九五的原因", phase: "land" },
    ]);
    expect(JSON.stringify({ issues, events })).toBe(before);
    expect(issues.map((i) => i.number)).toEqual([95, 91, 93]);
  });

  it("at 是 now 的 ISO 时刻、pollIntervalMs 原样写入：低额度加倍后的间隔也照写，读端据此判过期（验收标准 2）", () => {
    expect(build([], [], 20 * MINUTE)).toEqual({ at: AT, pollIntervalMs: 20 * MINUTE, review: 0, stuck: 0, stuckCards: [], reviewCards: [] });
    expect(buildBoardForge([], [], Date.parse("2026-07-01T00:00:05.000Z"), 1, LABELS)).toEqual({ at: "2026-07-01T00:00:05.000Z", pollIntervalMs: 1, review: 0, stuck: 0, stuckCards: [], reviewCards: [] });
  });

  it("标签名从参数取、模块里不写死：换了标签名就按新的算（验收标准 1、2）", () => {
    const snap = buildBoardForge(
      [listed(21, "老标签名的卡住", [LABELS.stuck]), listed(22, "新标签名的卡住", ["x-stuck"]), listed(23, "新标签名的待审", ["x-pr-open"]), listed(24, "老标签名的待审", [LABELS.prOpen])],
      [],
      NOW,
      10 * MINUTE,
      { stuck: "x-stuck", prOpen: "x-pr-open" },
    );
    expect(snap).toEqual({ at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuck: 1, stuckCards: [{ issue: 22, title: "新标签名的卡住" }], reviewCards: [{ issue: 23, title: "新标签名的待审" }] });
  });

  it("议题号不是正整数、字段不是预期类型的条目跳过：不计数、不进卡片（它成不了链接，也查不到事件）", () => {
    // forge 的列表项没有运行时校验：标题不是字符串、标签不是数组的条目照样会到这里，不能让一条坏数据带塌整份快照。
    // Forge listing items aren't validated at runtime: a non-string title or a non-array label list still gets here,
    // and one bad entry mustn't take the whole snapshot down with it.
    const badTitle = { number: 25, title: 7, labels: [LABELS.stuck, LABELS.prOpen] } as unknown as BoardForgeIssue;
    const badLabels = { number: 26, title: "标签不是数组", labels: LABELS.stuck } as unknown as BoardForgeIssue;
    const snap = build(
      [
        listed(NaN, "坏号", [LABELS.stuck]), listed(1.5, "小数号", [LABELS.prOpen]), listed(0, "零号", [LABELS.stuck]), listed(-7, "负号", [LABELS.stuck]),
        badTitle, badLabels, listed(24, "好号", [LABELS.stuck]),
      ],
      [stuckEvent(24, "好号的原因")],
    );
    expect(snap).toEqual({ at: AT, pollIntervalMs: 10 * MINUTE, review: 0, stuck: 1, stuckCards: [{ issue: 24, title: "好号", reason: "好号的原因", phase: "land" }], reviewCards: [] });
  });
});

describe("writeBoardForge / readBoardForge", () => {
  it("写出 board-forge.json 且读得回，文件在 .sandcastle/logs 下（验收标准 1）", () => {
    const root = tempDir();
    const snap = build([listed(31, "卡住的票", [LABELS.stuck]), listed(32, "等人审的 PR", [LABELS.prOpen])], [stuckEvent(31, "原因")]);
    writeBoardForge(root, snap);
    expect(BOARD_FORGE_JSON).toBe(".sandcastle/logs/board-forge.json");
    expect(JSON.parse(readFileSync(join(root, BOARD_FORGE_JSON), "utf8"))).toEqual(snap);
    expect(readBoardForge(root)).toEqual(snap);
  });

  it("连写两轮：目录里只有 board-forge.json（临时文件已 rename 走），内容是后一轮的（验收标准 1）", () => {
    const root = tempDir();
    writeBoardForge(root, build([listed(31, "旧一轮", [LABELS.stuck])]));
    const fresh = build([listed(31, "后一轮", [LABELS.stuck]), listed(32, "等人审的 PR", [LABELS.prOpen])]);
    writeBoardForge(root, fresh);
    expect(readdirSync(join(root, ".sandcastle", "logs"))).toEqual(["board-forge.json"]);
    expect(readBoardForge(root)).toEqual(fresh);
  });

  it("往返：控制字符（TAB / LF / CR）、反斜杠、引号、U+2028、近形字符、空串标题一字不差地读回（验收标准 1）", () => {
    const root = tempDir();
    // 待审标题（83）同样带着控制字符、反斜杠与 U+2028 往返。 / An in-review title (83) makes the same round trip with control characters, backslashes and U+2028.
    const snap = build(
      [
        listed(81, "标\t题\r\n\"引号\" \\反斜杠 \u2028\u202e ｉｌ０１", [LABELS.stuck]),
        listed(82, "", [LABELS.stuck]),
        listed(83, "待\t审\r\n\"引号\" \\反斜杠 \u2028\u202e ｉｌ０１", [LABELS.prOpen]),
      ],
      [stuckEvent(81, "原\t因\n\\ \" ' \u202e")],
    );
    // U+2028（行分隔符）JSON.stringify 不转义，读回靠 JSON.parse、不把文件当脚本源码。
    // JSON.stringify leaves U+2028 (LINE SEPARATOR) unescaped; reading back relies on JSON.parse, never on treating the file as script source.
    writeBoardForge(root, snap);
    expect(readBoardForge(root)).toEqual(snap);
  });

  it("读不回按 undefined：文件缺失或坏 JSON 都不抛，不冒充成 0（验收标准 1）", () => {
    const root = tempDir();
    expect(readBoardForge(root)).toBeUndefined();
    // 最后一个是合法 JSON：写端那一轮的标题不是字符串时才写得出 null，读端不当成「标题叫 null 的卡」。 / The last is valid JSON: only a pass whose title wasn't a string writes null, and the reader doesn't take it for "a card titled null".
    for (const bad of ["{ 坏的 JSON", "", "\n", "null", "[]", '"x"', "3", '{"at":"2026-12-31T03:00:00.000Z","pollIntervalMs":600000,"review":0,"stuck":0,"stuckCards":[', "undefined"]) {
      plant(root, bad);
      expect(readBoardForge(root), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("顶层字段不对整份 undefined：at、pollIntervalMs、review、stuck、stuckCards 缺失或类型不对，数字不是有限非负整数（验收标准 1）", () => {
    const root = tempDir();
    const good = { at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuck: 1, stuckCards: [{ issue: 31, title: "卡住的票" }], reviewCards: [{ issue: 35, title: "待审的票" }] };
    const text = JSON.stringify(good);
    const bad: [string, string][] = [
      ["顶层不是对象", "[]"],
      ["顶层是 null", "null"],
      ["at 缺", JSON.stringify({ ...good, at: undefined })],
      ["at 是数字", JSON.stringify({ ...good, at: NOW })],
      ["at 是空串", JSON.stringify({ ...good, at: "" })],
      ["at 解析不出时刻", JSON.stringify({ ...good, at: "昨天下午" })],
      ["pollIntervalMs 缺", JSON.stringify({ ...good, pollIntervalMs: undefined })],
      ["pollIntervalMs 是字符串", JSON.stringify({ ...good, pollIntervalMs: "600000" })],
      ["pollIntervalMs 是 null", JSON.stringify({ ...good, pollIntervalMs: null })],
      ["pollIntervalMs 负数", JSON.stringify({ ...good, pollIntervalMs: -1 })],
      ["pollIntervalMs 小数", JSON.stringify({ ...good, pollIntervalMs: 1.5 })],
      ["pollIntervalMs 无穷大", text.replace('"pollIntervalMs":600000', '"pollIntervalMs":1e400')],
      ["review 缺", JSON.stringify({ at: AT, pollIntervalMs: 10 * MINUTE, stuck: 1, stuckCards: [] })],
      ["review 负数", JSON.stringify({ ...good, review: -2 })],
      ["review 小数", JSON.stringify({ ...good, review: 0.5 })],
      ["review 是字符串", JSON.stringify({ ...good, review: "1" })],
      ["review 是 NaN", JSON.stringify({ ...good, review: Number.NaN })],
      ["stuck 缺", JSON.stringify({ at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuckCards: [] })],
      ["stuck 负数", JSON.stringify({ ...good, stuck: -1 })],
      ["stuck 小数", JSON.stringify({ ...good, stuck: 2.5 })],
      ["stuckCards 缺", JSON.stringify({ at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuck: 1 })],
      ["stuckCards 是对象", JSON.stringify({ ...good, stuckCards: {} })],
      ["stuckCards 是 null", JSON.stringify({ ...good, stuckCards: null })],
      ["stuckCards 是字符串", JSON.stringify({ ...good, stuckCards: "none" })],
    ];
    // 对照：没改过的原文读得回，说明每一项变红都出自它改的那个字段。 / Control: the untouched text reads back, so each entry turning red comes from the field it changed.
    plant(root, text);
    expect(readBoardForge(root)).toEqual(good);
    for (const [name, body] of bad) {
      plant(root, body);
      expect(readBoardForge(root), name).toBeUndefined();
    }
  });

  it("卡住列表里单张字段不对就丢掉那张、其余照读；多出来的字段不管（验收标准 1）", () => {
    const root = tempDir();
    const top = { at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuck: 9 };
    // 每种坏卡都试一遍：删掉 readBoardForge 对应的校验项后，坏卡会混进读回结果，用例变红。 / Each bad card is tried once: dropping the matching validation in readBoardForge lets the bad card into the read-back, turning the case red.
    const cards: unknown[] = [
      { issue: 31, title: "好的卡", reason: "原因", phase: "land", extra: "多出来的字段不管" },
      { issue: 32 },
      { issue: 33, title: 7 },
      { issue: 34, title: null },
      { title: "缺议题号" },
      { issue: "35", title: "issue 是字符串" },
      { issue: -1, title: "负号" },
      { issue: 0, title: "零号" },
      { issue: 2.5, title: "小数号" },
      { issue: null, title: "issue 是 null" },
      { issue: 36, title: "reason 是数字", reason: 3 },
      { issue: 37, title: "reason 是 null", reason: null },
      { issue: 38, title: "phase 是数组", phase: [] },
      { issue: 39, title: "phase 是数字", phase: 1 },
      "不是对象",
      42,
      null,
    ];
    plant(root, JSON.stringify({ ...top, stuckCards: cards }));
    // 卡住数以实际读到的张数为准：文件里写的是 9，丢掉坏卡后只剩 1 张，读回就是 1（和卡片张数一致，页面数字才对得上）。
    // The stuck count follows the cards actually read: the file says 9, one card survives the drops, so it reads
    // back as 1 (matching the card list, so the page's number agrees with what it draws).
    // 文件里没有 reviewCards（#1387 之前的写法）：待审数照文件、清单为空。 / The file has no reviewCards (the pre-#1387 shape): the in-review count follows the file and the list reads empty.
    expect(readBoardForge(root)).toEqual({ ...top, stuck: 1, stuckCards: [{ issue: 31, title: "好的卡", reason: "原因", phase: "land" }], reviewCards: [] });
  });

  it("待审列表里单张字段不对就丢掉那张、其余照读；多余字段不管——卡住票才有的 reason / phase 类型不对也不拒卡（验收标准 1）", () => {
    const root = tempDir();
    const top = { at: AT, pollIntervalMs: 10 * MINUTE, stuck: 0, stuckCards: [] };
    // 每种坏卡都试一遍：删掉 readReviewCard 对应的校验项后，坏卡会混进读回结果，用例变红。 / Each bad card is tried once: dropping the matching validation in readReviewCard lets the bad card into the read-back, turning the case red.
    const cards: unknown[] = [
      { issue: 41, title: "好的卡", extra: "多出来的字段不管" },
      { issue: 42 },
      { issue: 43, title: 7 },
      { issue: 44, title: null },
      { issue: 45, title: ["数组"] },
      { title: "缺议题号" },
      { issue: "46", title: "issue 是字符串" },
      { issue: -1, title: "负号" },
      { issue: 0, title: "零号" },
      { issue: 2.5, title: "小数号" },
      { issue: null, title: "issue 是 null" },
      { issue: 47, title: "reason 是数字", reason: 3 },
      { issue: 48, title: "phase 是数组", phase: [] },
      { issue: 49, title: "reason 是 null", reason: null },
      "不是对象",
      42,
      null,
      [],
    ];
    plant(root, JSON.stringify({ ...top, review: 9, reviewCards: cards }));
    // 待审数以实际读到的张数为准：文件里写的是 9，丢掉坏卡后剩 4 张，读回就是 4。
    // The in-review count follows the cards actually read: the file says 9, four cards survive the drops, so it reads back as 4.
    expect(readBoardForge(root)).toEqual({
      ...top,
      review: 4,
      reviewCards: [
        { issue: 41, title: "好的卡" },
        { issue: 47, title: "reason 是数字" },
        { issue: 48, title: "phase 是数组" },
        { issue: 49, title: "reason 是 null" },
      ],
    });
  });

  it("待审数按实际张数（验收标准 1）：文件里的 review 和清单对不上（9 对 2 张、0 对 2 张）都读成 2；清单空读成 0", () => {
    const root = tempDir();
    const cards = [{ issue: 41, title: "甲" }, { issue: 42, title: "乙" }];
    for (const said of [9, 0, 2]) {
      plant(root, JSON.stringify({ at: AT, pollIntervalMs: 10 * MINUTE, review: said, stuck: 0, stuckCards: [], reviewCards: cards }));
      expect(readBoardForge(root)?.review, `文件里写 ${said}`).toBe(2);
      expect(readBoardForge(root)?.reviewCards).toEqual(cards);
    }
    plant(root, JSON.stringify({ at: AT, pollIntervalMs: 10 * MINUTE, review: 5, stuck: 0, stuckCards: [], reviewCards: [{ issue: 43 }, "坏的"] }));
    expect(readBoardForge(root)).toEqual({ at: AT, pollIntervalMs: 10 * MINUTE, review: 0, stuck: 0, stuckCards: [], reviewCards: [] });
  });

  it("读端对待审标题再截一次长度（验收标准 1）：被手改的超长标题截回 200 码点、代理对不劈开；正好 200 的原样", () => {
    const root = tempDir();
    const top = { at: AT, pollIntervalMs: 10 * MINUTE, review: 2, stuck: 0, stuckCards: [] };
    plant(root, JSON.stringify({ ...top, reviewCards: [{ issue: 51, title: `${"字".repeat(199)}😀尾` }, { issue: 52, title: "字".repeat(200) }] }));
    // 第 200 个码点落在代理对上：整个 emoji 留下、后面的丢，不劈成半个。 / The 200th code point lands on a surrogate pair: the whole emoji stays and what follows goes, never half an emoji.
    expect(readBoardForge(root)).toEqual({ ...top, reviewCards: [{ issue: 51, title: `${"字".repeat(199)}😀` }, { issue: 52, title: "字".repeat(200) }] });
  });

  it("旧文件没有 reviewCards（#1387 之前写的）：review 照文件里的数、清单按空处理，不让整份读失败；卡住票照读", () => {
    const root = tempDir();
    const old = { at: AT, pollIntervalMs: 10 * MINUTE, review: 3, stuck: 1, stuckCards: [{ issue: 31, title: "卡住的票", reason: "原因" }] };
    plant(root, JSON.stringify(old));
    expect(readBoardForge(root)).toEqual({ ...old, reviewCards: [] });
    // 待审数是 0 的旧文件同样读得回。 / An old file with 0 in review reads back all the same.
    plant(root, JSON.stringify({ ...old, review: 0, stuck: 0, stuckCards: [] }));
    expect(readBoardForge(root)).toEqual({ at: AT, pollIntervalMs: 10 * MINUTE, review: 0, stuck: 0, stuckCards: [], reviewCards: [] });
  });

  it("reviewCards 在但不是数组（对象 / null / 字符串 / 数字 / 布尔）：照其他顶层字段的规矩整份 undefined，不当成空清单", () => {
    const root = tempDir();
    const good = { at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuck: 0, stuckCards: [], reviewCards: [{ issue: 35, title: "待审的票" }] };
    // 用文本替换造坏值：JSON.stringify 会把 undefined 一类的值吞掉，null / 字符串 / 数字要原样落到文件里。
    // The bad values are planted by text substitution: JSON.stringify swallows values like undefined, while null / string / number must reach the file as is.
    const text = JSON.stringify(good).replace('"reviewCards":[{"issue":35,"title":"待审的票"}]', '"reviewCards":VALUE');
    const bad: [string, string][] = [
      ["对象", "{}"],
      ["单张卡的写法（对象不是数组）", '{"issue":35,"title":"待审的票"}'],
      ["null", "null"],
      ["字符串", '"none"'],
      ["数字", "3"],
      ["布尔", "true"],
    ];
    // 对照：没改过的原文读得回，说明每一项变红都出自它改的那个字段。 / Control: the untouched text reads back, so each entry turning red comes from the field it changed.
    plant(root, text.replace("VALUE", JSON.stringify(good.reviewCards)));
    expect(readBoardForge(root)).toEqual(good);
    for (const [name, value] of bad) {
      plant(root, text.replace("VALUE", value));
      expect(readBoardForge(root), name).toBeUndefined();
    }
  });

  it("卡住数按实际张数：文件里的 stuck 和列表对不上（9 对 2 张、0 对 2 张）都读成 2；列表空读成 0（验收标准 1）", () => {
    const root = tempDir();
    const cards = [{ issue: 41, title: "甲" }, { issue: 42, title: "乙" }];
    for (const said of [9, 0, 2]) {
      plant(root, JSON.stringify({ at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuck: said, stuckCards: cards }));
      expect(readBoardForge(root)?.stuck, `文件里写 ${said}`).toBe(2);
    }
    plant(root, JSON.stringify({ at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuck: 5, stuckCards: [{ issue: 43 }, "坏的"] }));
    expect(readBoardForge(root)).toEqual({ at: AT, pollIntervalMs: 10 * MINUTE, review: 1, stuck: 0, stuckCards: [], reviewCards: [] });
  });

  it("读端再截一次长度：被手改的超长标题截回 200 码点、超长原因截回 300 码点，代理对不劈开；正好 200 / 300 的原样", () => {
    const root = tempDir();
    const top = { at: AT, pollIntervalMs: 10 * MINUTE, review: 0, stuck: 2 };
    plant(
      root,
      JSON.stringify({
        ...top,
        stuckCards: [
          { issue: 51, title: `${"字".repeat(199)}😀尾`, reason: `${"因".repeat(299)}😀尾`, phase: "land" },
          { issue: 52, title: "字".repeat(200), reason: "因".repeat(300) },
        ],
      }),
    );
    // 写端截过，但文件是本机文件、可能被手改：读端按同一上限再截，超长字段带不进页面。第 200 / 300 个码点
    // 落在代理对上：整个 emoji 留下、后面的丢，不劈成半个。
    // The writer already clipped, but the file lives on this machine and can be hand-edited: the reader clips
    // again by the same caps, so an oversized field never reaches the page. The 200th / 300th code point lands on a
    // surrogate pair: the whole emoji stays and what follows goes, never half an emoji.
    expect(readBoardForge(root)).toEqual({
      ...top,
      stuckCards: [
        { issue: 51, title: `${"字".repeat(199)}😀`, reason: `${"因".repeat(299)}😀`, phase: "land" },
        { issue: 52, title: "字".repeat(200), reason: "因".repeat(300) },
      ],
      // 文件里没有 reviewCards（#1387 之前的写法）：清单按空读回。 / The file has no reviewCards (the pre-#1387 shape): the list reads back empty.
      reviewCards: [],
    });
  });

  it("0 就是 0：真没有卡住 / 待审的快照读回是 0，和坏文件的 undefined 分得开（验收标准 1）", () => {
    const root = tempDir();
    const zero: BoardForge = { at: AT, pollIntervalMs: 0, review: 0, stuck: 0, stuckCards: [], reviewCards: [] };
    plant(root, JSON.stringify(zero));
    expect(readBoardForge(root)).toEqual(zero);
    // reason / phase 是可选字段：缺了照读。 / reason / phase are optional: a card without them reads as is.
    plant(root, JSON.stringify({ at: AT, pollIntervalMs: 10 * MINUTE, review: 0, stuck: 1, stuckCards: [{ issue: 44, title: "没有原因的卡" }] }));
    expect(readBoardForge(root)).toEqual({ at: AT, pollIntervalMs: 10 * MINUTE, review: 0, stuck: 1, stuckCards: [{ issue: 44, title: "没有原因的卡" }], reviewCards: [] });
  });

  it("给了 maxBytes 就夹文件大小：超上限整份 undefined，不读半份；不给上限照常读", () => {
    const root = tempDir();
    const snap = build([listed(31, "卡住的票", [LABELS.stuck])], [stuckEvent(31, "原因")]);
    plant(root, JSON.stringify(snap));
    const size = statSync(join(root, BOARD_FORGE_JSON)).size;
    expect(readBoardForge(root, size)).toEqual(snap);
    expect(readBoardForge(root, size - 1)).toBeUndefined();
    expect(readBoardForge(root, 0)).toBeUndefined();
    // 没有文件时上限不改变结论。 / With no file the cap doesn't change the answer.
    expect(readBoardForge(tempDir(), 1)).toBeUndefined();
  });

  it("路径不是普通文件 → undefined、不读：是个目录时不读", () => {
    const root = tempDir();
    mkdirSync(join(root, BOARD_FORGE_JSON), { recursive: true });
    expect(readBoardForge(root)).toBeUndefined();
  });

  it("路径不是普通文件 → undefined、不读：是个管道（FIFO）时立刻回，不卡在同步读上", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle", "logs"), { recursive: true });
    execFileSync("mkfifo", [join(root, BOARD_FORGE_JSON)]);
    expect(readBoardForge(root)).toBeUndefined();
  });

  it("路径不是普通文件 → undefined、不读：是个符号链接时不跟——指过去的是合法快照也不读", () => {
    const snap = build([listed(31, "卡住的票", [LABELS.stuck])]);
    const real = tempDir();
    writeBoardForge(real, snap);
    // 对照：真文件直接读得回，符号链接那一份读不出出自链接本身。 / Control: the real file reads back directly, so the symlinked copy failing comes from the link itself.
    expect(readBoardForge(real)).toEqual(snap);
    const link = tempDir();
    mkdirSync(join(link, ".sandcastle", "logs"), { recursive: true });
    symlinkSync(join(real, BOARD_FORGE_JSON), join(link, BOARD_FORGE_JSON));
    expect(readBoardForge(link)).toBeUndefined();
  });

  it("写失败只警告、不抛（验收标准 1、2）", () => {
    const root = tempDir();
    // .sandcastle 是普通文件时建不出 logs 目录，快照写不进。 / With .sandcastle a regular file the logs directory can't be created, so the snapshot can't be written.
    writeFileSync(join(root, ".sandcastle"), "");
    const warn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    expect(() => writeBoardForge(root, build([]))).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("board-forge.json");
    expect(readBoardForge(root)).toBeUndefined();
  });

  it("英文文案：写失败的警告是英文（验收标准 1）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    writeFileSync(join(root, ".sandcastle"), "");
    const warn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    writeBoardForge(root, build([]));
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain("board-forge.json");
    expect(line).not.toMatch(HAN);
    setTermLanguage("zh", {});
  });
});

describe("isBoardForgeFresh", () => {
  /** 一份只有时刻和间隔要紧的快照。 / A snapshot where only the instant and the interval matter. */
  const snap = (pollIntervalMs: number, at = AT): BoardForge => ({ at, pollIntervalMs, review: 0, stuck: 0, stuckCards: [], reviewCards: [] });
  /** 阈值内外各试一次：恰好等于阈值新鲜，多 1 毫秒过期；过去与未来两个方向都试。 / Probes both sides of the threshold: exactly on it is fresh, 1 ms past is stale, in both the past and future directions. */
  const edge = (at: string, freshMs: number): void => {
    for (const sign of [-1, 1]) {
      expect(isBoardForgeFresh({ ...snap(10 * MINUTE), at }, NOW + sign * freshMs), `${at} ±${freshMs}`).toBe(true);
      expect(isBoardForgeFresh({ ...snap(10 * MINUTE), at }, NOW + sign * (freshMs + 1)), `${at} ±${freshMs + 1}`).toBe(false);
    }
  };

  it("阈值 = max(10 分钟, 2 × pollIntervalMs)：间隔 10 分钟 → 20 分钟；恰好 20 分钟新鲜、多 1 毫秒过期（验收标准 1）", () => {
    expect(isBoardForgeFresh(snap(10 * MINUTE), NOW)).toBe(true);
    edge(AT, 20 * MINUTE);
    // 间隔 30 分钟 → 60 分钟。 / A 30-minute interval → 60 minutes.
    const later = new Date(NOW + 60 * MINUTE).toISOString();
    expect(isBoardForgeFresh(snap(30 * MINUTE), Date.parse(later))).toBe(true);
    expect(isBoardForgeFresh(snap(30 * MINUTE), Date.parse(later) + 1)).toBe(false);
  });

  it("下限 10 分钟：间隔很短（1 分钟、0）时阈值也是 10 分钟——恰好 10 分钟新鲜、多 1 毫秒过期（验收标准 1）", () => {
    for (const poll of [0, 1, 60_000, 4 * MINUTE]) {
      expect(isBoardForgeFresh(snap(poll), NOW + 10 * MINUTE), `间隔 ${poll}`).toBe(true);
      expect(isBoardForgeFresh(snap(poll), NOW - 10 * MINUTE), `间隔 ${poll}`).toBe(true);
      expect(isBoardForgeFresh(snap(poll), NOW + 10 * MINUTE + 1), `间隔 ${poll}`).toBe(false);
    }
  });

  it("pollIntervalMs 夹到 [1 分钟, 24 小时]：超过 24 小时按 24 小时算（阈值 48 小时），再大也不放宽（验收标准 1）", () => {
    for (const poll of [24 * 60 * MINUTE, 25 * 60 * MINUTE, 7 * 24 * 60 * MINUTE, Number.MAX_SAFE_INTEGER]) {
      expect(isBoardForgeFresh(snap(poll), NOW + 48 * 60 * MINUTE), `间隔 ${poll}`).toBe(true);
      expect(isBoardForgeFresh(snap(poll), NOW - 48 * 60 * MINUTE), `间隔 ${poll}`).toBe(true);
      expect(isBoardForgeFresh(snap(poll), NOW + 48 * 60 * MINUTE + 1), `间隔 ${poll}`).toBe(false);
    }
  });

  it("坏值按 10 分钟：pollIntervalMs 是 NaN / Infinity / 负数 / 非数时阈值落回 10 分钟（验收标准 1）", () => {
    const bad = [Number.NaN, Number.POSITIVE_INFINITY, -1, -1e12];
    for (const poll of bad) {
      expect(isBoardForgeFresh(snap(poll), NOW + 10 * MINUTE), `间隔 ${poll}`).toBe(true);
      expect(isBoardForgeFresh(snap(poll), NOW + 10 * MINUTE + 1), `间隔 ${poll}`).toBe(false);
    }
    // 非数：readBoardForge 会整份拒掉，这里是 isBoardForgeFresh 自己的防御。 / A non-number: readBoardForge
    // rejects the whole file, this is isBoardForgeFresh's own defense.
    const raw: BoardForge = JSON.parse(`{"at":"${AT}","pollIntervalMs":"600000","review":0,"stuck":0,"stuckCards":[]}`);
    expect(isBoardForgeFresh(raw, NOW + 10 * MINUTE)).toBe(true);
    expect(isBoardForgeFresh(raw, NOW + 10 * MINUTE + 1)).toBe(false);
  });

  it("at 在未来按绝对差判（时钟偏差）：阈值以内算新鲜，超过就过期——不拿未来的戳一直当新鲜（decided 评论）", () => {
    edge(AT, 20 * MINUTE);
    // 隔了一天以上：不管哪个方向都是旧的。 / More than a day off: old whichever direction.
    const day = new Date(NOW + 26 * 60 * MINUTE).toISOString();
    expect(isBoardForgeFresh(snap(10 * MINUTE, day), NOW)).toBe(false);
    const far = new Date(NOW + 365 * 24 * 60 * MINUTE).toISOString();
    expect(isBoardForgeFresh(snap(10 * MINUTE, far), NOW)).toBe(false);
  });

  it("at 解析不出时刻、now 不是有限数：判不了新旧就按过期（fail-closed，不冒充新鲜）", () => {
    for (const at of ["昨天下午", "", "2026-13-45T99:99:99.000Z"]) {
      expect(isBoardForgeFresh(snap(10 * MINUTE, at), NOW), at).toBe(false);
    }
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isBoardForgeFresh(snap(10 * MINUTE), now), String(now)).toBe(false);
    }
  });
});

describe("writeBoardForgePass", () => {
  it("一轮：列 picked 议题、读事件，写进 root 下的 board-forge.json；时刻和轮询间隔取注入的当前值，每轮写一次（验收标准 2）", () => {
    const root = tempDir();
    let now = NOW;
    let interval = 10 * MINUTE;
    const warn = vi.fn();
    const consoleWarn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    const pass = (): ReturnType<typeof writeBoardForgePass> =>
      writeBoardForgePass({
        listPicked: () => [listed(31, "卡住的票", [LABELS.stuck]), listed(32, "等人审的 PR", [LABELS.prOpen])],
        events: () => [stuckEvent(31, "原因")],
        root,
        now: () => now,
        pollIntervalMs: () => interval,
        labels: LABELS,
        warn,
      });
    pass();
    expect(readBoardForge(root)).toEqual({
      at: AT,
      pollIntervalMs: 10 * MINUTE,
      review: 1,
      stuck: 1,
      stuckCards: [{ issue: 31, title: "卡住的票", reason: "原因", phase: "land" }],
      reviewCards: [{ issue: 32, title: "等人审的 PR" }],
    });
    // 下一轮：额度低了间隔加倍、时间往前走，文件整份换成本轮的。 / Next pass: the interval doubled on low quota and time moved on; the file is replaced whole by this pass's.
    now = NOW + 20 * MINUTE;
    interval = 20 * MINUTE;
    pass();
    expect(readBoardForge(root)).toMatchObject({ at: "2026-12-31T03:20:00.000Z", pollIntervalMs: 20 * MINUTE, review: 1, stuck: 1 });
    expect(warn).not.toHaveBeenCalled();
    // 顺利时终端不出声。 / The terminal stays silent when all goes well.
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("列议题失败：只警告一次、不抛、不写文件（旧文件不动）、不再往下读事件（验收标准 2：写失败不影响本轮其他动作）", () => {
    const root = tempDir();
    const old = build([listed(31, "旧一轮", [LABELS.stuck])]);
    writeBoardForge(root, old);
    const error = new Error("gh 挂了");
    const events = vi.fn((): FailureEvent[] => []);
    const warn = vi.fn();
    const consoleWarn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    // 不抛 = writeMetricsPass 里排在它后面的动作照常走到。 / Not throwing = the steps after it in writeMetricsPass still run.
    expect(() =>
      writeBoardForgePass({
        listPicked: () => {
          throw error;
        },
        events,
        root,
        now: () => NOW,
        pollIntervalMs: () => 10 * MINUTE,
        labels: LABELS,
        warn,
      }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(error);
    expect(events).not.toHaveBeenCalled();
    // 终端不再多打一行 = 失败后没有再去写盘。 / No extra terminal line = it didn't go on to write after failing.
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(readBoardForge(root)).toEqual(old);
  });

  it("读事件失败：同样只警告一次、不抛、旧文件不动（验收标准 2）", () => {
    const root = tempDir();
    const old = build([]);
    writeBoardForge(root, old);
    const warn = vi.fn();
    const consoleWarn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    expect(() =>
      writeBoardForgePass({
        listPicked: () => [listed(31, "卡住的票", [LABELS.stuck])],
        events: () => {
          throw new Error("events.jsonl 读不了");
        },
        root,
        now: () => NOW,
        pollIntervalMs: () => 10 * MINUTE,
        labels: LABELS,
        warn,
      }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(readBoardForge(root)).toEqual(old);
  });

  it("写盘失败：writeBoardForge 自己只警告（终端警告，不走注入的 warn）、不抛（验收标准 2）", () => {
    const root = tempDir();
    writeFileSync(join(root, ".sandcastle"), "");
    const warn = vi.fn();
    const consoleWarn = vi.spyOn(console, "warn").mockClear().mockImplementation(() => {});
    expect(() =>
      writeBoardForgePass({
        listPicked: () => [listed(31, "卡住的票", [LABELS.stuck])],
        events: () => [],
        root,
        now: () => NOW,
        pollIntervalMs: () => 10 * MINUTE,
        labels: LABELS,
        warn,
      }),
    ).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    expect(consoleWarn).toHaveBeenCalledTimes(1);
    expect(String(consoleWarn.mock.calls[0]?.[0])).toContain("board-forge.json");
  });
});

describe("main.ts 接线", () => {
  const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  /** 取一个顶层函数的源码：从签名那一行到列 0 的右花括号（函数体里的花括号都缩进）。 / One top-level function's source: from its signature line to the column-0 closing brace (braces inside the body are indented). */
  const fn = (signature: string): string => {
    const start = src.indexOf(signature);
    if (start < 0) throw new Error(`main.ts 里找不到 ${signature} / not found in main.ts`);
    const end = src.indexOf("\n}\n", start);
    return src.slice(start, end);
  };

  it("writeMetricsPass 里写 board-forge.json：列 picked 议题、读事件、带当前轮询间隔；主循环两个调用点（调度后、空位全满）都经过它（验收标准 2）", () => {
    const body = fn("function writeMetricsPass(): void {");
    expect(body).toContain("writeBoardForgePass({");
    expect(body).toContain("listIssues([LABEL.picked])");
    expect(body).toContain("readEvents(process.cwd())");
    expect(body).toContain("pollIntervalMs,");
    // 调度后的轮次和空位全满、不调 plan 的轮次各调用一次。 / Called once after a scheduling pass and once on the slots-all-taken pass that never calls plan.
    expect(src.split("writeMetricsPass();").length - 1).toBe(2);
  });

  it("不在 plan 里写：quiet 探测一轮跑多次、空位全满的轮次又不调 plan，写在里面会过期或不准；整个 main.ts 只有 writeMetricsPass 这一处写（验收标准 2）", () => {
    const plan = fn("function plan(running: ReadonlySet<string>, slots: number, quiet = false): Issue[] {");
    expect(plan).not.toContain("writeBoardForgePass");
    expect(plan).not.toContain("buildBoardForge");
    expect(src.split("writeBoardForgePass({").length - 1).toBe(1);
  });
});
