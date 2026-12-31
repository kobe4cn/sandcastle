// 工厂快照 board-forge.json（#1378，工厂总览六-1，父议题 #1323）：控制进程每轮（含空位全满、不调 plan 的轮次）在
// writeMetricsPass 里把本项目「卡住」「待审」写进 `.sandcastle/logs/board-forge.json`，工厂总览和 boardForDir 只读它
// （ADR 0018：控制台只读控制进程写下的文件，自己不连 forge；events.jsonl 只记「卡住」、不记「解卡」，读端从事件
// 推不出当前还卡着哪些票）。本模块是这个文件格式的唯一出处：类型、构造、原子写、读都在这里；总览数据层（#1379）
// 和页面（#1380）只调用。
// 口径：只看带 picked 标签的议题列表——带 stuck 标签的算卡住（`stuck` = 卡片数），带 pr-open 标签的算待审
// （`review`），同一张票两边都算。ready-for-human 不算卡住；控制台看板的依赖图把带 ready-for-human 的票也算进
// 「卡住」（见 console/deps-panel.ts），两边数字可以不同，各按各的口径。原因和阶段取 events.jsonl 里该议题最后
// 一条 `notify:"stuck"` 事件的 `reason` / `phase`（文件顺序靠后的算新）；agent 自己打的 stuck 标签没有事件，就不带
// 原因（页面显示「原因未知」）；事件里的 reason / phase 是空串也不写键。
// `pollIntervalMs` 是控制器当前的轮询间隔：读端据此判过期（阈值 max(10 分钟, 2 × pollIntervalMs)，#1323 已拍板，
// 算法在 #1379）。控制进程没在跑、文件过期或读不出来，读端显示「—」，不拿旧数字冒充。
// 标题截 200 码点、原因截 300 码点（照控制台 clipText 的规则，不截断代理对）。标题进列表前已经过
// redactingForge 脱敏、事件原因落盘前已经脱敏，这里只截断、不重复脱敏；控制字符的清洗是读端的事（ADR 0020：
// 页面一律走 textContent）。
// 写：先临时文件再改名（`writeJsonAtomic`），失败只警告——快照是观测数据（ADR 0009），不能因为它写不进去拖累
// 本轮其他动作。读：文件缺失 / 读不了 / 坏 JSON / 顶层字段类型不对 / 数字不是有限非负整数，一律回 `undefined`
// （不冒充 0）；卡住列表里单张字段不对就丢掉那张，其余照读。
// The factory snapshot board-forge.json (#1378, factory overview part 6-1, parent #1323): every pass (including passes
// whose slots are all full and that never call plan) the control process writes this project's "stuck" and "review"
// tickets into `.sandcastle/logs/board-forge.json` from writeMetricsPass, and the factory overview and boardForDir only
// read it (ADR 0018: the console only reads files the control process wrote and never calls the forge itself;
// events.jsonl records "stuck" but never "unstuck", so a reader can't derive which tickets are still stuck). This
// module is the single source of the file format: type, build, atomic write, and read all live here; the overview data
// layer (#1379) and the page (#1380) only call it.
// What it counts: only the listing of issues carrying the picked label — the stuck label counts as stuck (`stuck` is
// the card count), the pr-open label as review (`review`), and one ticket can count on both sides. ready-for-human
// doesn't count as stuck; the console board's dependency graph also counts ready-for-human tickets as "stuck" (see
// console/deps-panel.ts), so the two numbers may differ, each by its own rule. The reason and phase come from the
// ticket's last `notify:"stuck"` event in events.jsonl (later in the file means newer); a stuck label an agent applied
// itself has no event, so no reason is written (the page shows "reason unknown"), and an empty reason / phase in the
// event leaves the key out too.
// `pollIntervalMs` is the controller's current poll interval: readers use it to judge staleness (threshold
// max(10 min, 2 × pollIntervalMs), decided in #1323; the arithmetic lives in #1379). When the control process isn't
// running, the file is stale, or it can't be read, the reader shows "—" and never poses old numbers as current.
// Titles clip to 200 code points and reasons to 300 (the console clipText rule; surrogate pairs stay intact). Titles
// were redacted by redactingForge before reaching the listing and event reasons were redacted before being written,
// so this module only clips and never redacts again; cleaning control characters is the reader's job (ADR 0020: the
// page always goes through textContent).
// Write: temp file then rename (`writeJsonAtomic`), failures only warn — the snapshot is observational data (ADR 0009)
// and must not hold up the rest of the pass. Read: a missing / unreadable file, broken JSON, mistyped top-level
// fields, or a number that isn't a finite non-negative integer all return `undefined` (never posing as 0); a stuck
// card with a mistyped field is dropped and the rest still read.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { clipText } from "./console/redact.ts";
import { writeJsonAtomic } from "./delivery-state.ts";
import type { FailureEvent } from "./events.ts";
import type { ForgeIssue } from "./forge.ts";
import { t } from "./term.ts";

/** 快照文件在项目根下的相对路径。 / The snapshot file's path relative to the project root. */
export const BOARD_FORGE_JSON = ".sandcastle/logs/board-forge.json";
// 标题截 200 码点、原因截 300 码点。 / Titles clip to 200 code points and reasons to 300.
const TITLE_MAX = 200;
const REASON_MAX = 300;

/** 一张卡住票：`reason` / `phase` 没有就不带键。 / One stuck ticket: `reason` / `phase` are left out when unknown. */
export type BoardForgeCard = { issue: number; title: string; reason?: string; phase?: string };

/**
 * 快照内容。`stuckCards` 存全部卡住票、按议题号升序，页面取前 5；`at` 是本轮写入的时刻（ISO）。
 * The snapshot content. `stuckCards` holds every stuck ticket in ascending issue order and the page takes the first
 * 5; `at` is the moment this pass wrote it (ISO).
 */
export type BoardForge = { at: string; pollIntervalMs: number; review: number; stuck: number; stuckCards: BoardForgeCard[] };

/** 构造快照用到的议题字段（forge 列表项的子集）。 / The issue fields the build needs (a subset of a forge listing item). */
export type BoardForgeIssue = Pick<ForgeIssue, "number" | "title" | "labels">;

/**
 * 从带 picked 标签的议题列表和失败事件构造快照（纯函数，不读盘、不连 forge）。带 pr-open 标签的算待审，带
 * stuck 标签的算卡住；原因和阶段取该议题最后一条 `notify:"stuck"` 事件。字段不是预期类型的条目、议题号不是
 * 正整数的条目跳过。
 * Build the snapshot from the picked issue listing and the failure events (pure: no disk, no forge). The pr-open
 * label counts as review and the stuck label as stuck; the reason and phase come from the ticket's last
 * `notify:"stuck"` event. Entries with mistyped fields or an issue number that isn't a positive integer are skipped.
 */
export function buildBoardForge(
  listed: readonly BoardForgeIssue[],
  events: readonly FailureEvent[],
  now: number,
  pollIntervalMs: number,
  labels: { stuck: string; prOpen: string },
): BoardForge {
  const lastStuck = new Map<string, FailureEvent>();
  for (const event of events) {
    // 文件顺序靠后的算新：同一个议题后面的 stuck 事件盖掉前面的。
    // Later in the file means newer: a ticket's later stuck event replaces its earlier ones.
    if (event.notify === "stuck" && event.issue !== undefined) lastStuck.set(event.issue, event);
  }
  let review = 0;
  const stuckCards: BoardForgeCard[] = [];
  for (const issue of listed) {
    // forge 的返回值没有运行时校验：字段不对的条目、议题号不是正整数的条目跳过（成不了链接，也对不上事件）。
    // Forge values aren't validated at runtime: skip entries with mistyped fields or an issue number that isn't a
    // positive integer (no link can be formed and no event can match).
    if (!Number.isInteger(issue.number) || issue.number < 1 || typeof issue.title !== "string" || !Array.isArray(issue.labels)) continue;
    if (issue.labels.includes(labels.prOpen)) review++;
    if (!issue.labels.includes(labels.stuck)) continue;
    const card: BoardForgeCard = { issue: issue.number, title: clipText(issue.title, TITLE_MAX) };
    const event = lastStuck.get(String(issue.number));
    if (event !== undefined) {
      if (event.reason !== "") card.reason = clipText(event.reason, REASON_MAX);
      if (event.phase !== "") card.phase = event.phase;
    }
    stuckCards.push(card);
  }
  stuckCards.sort((a, b) => a.issue - b.issue);
  return { at: new Date(now).toISOString(), pollIntervalMs, review, stuck: stuckCards.length, stuckCards };
}

/**
 * 原子写一份快照（临时文件 + 改名）：写失败只警告、不抛、不挡本轮其他动作。
 * Write one snapshot atomically (temp file + rename): a write failure only warns, never throws, and never holds up
 * the rest of the pass.
 */
export function writeBoardForge(root: string, snap: BoardForge): void {
  try {
    writeJsonAtomic(join(root, BOARD_FORGE_JSON), snap);
  } catch (e) {
    console.warn(t(`  ⚠ 工厂快照没写进 ${BOARD_FORGE_JSON}：`, `  ⚠ The factory snapshot wasn't written to ${BOARD_FORGE_JSON}: `) + String(e).slice(0, 300));
  }
}

// 有限非负整数（Number.isInteger 对 NaN / Infinity 都是 false）。
// A finite non-negative integer (Number.isInteger is false for NaN and Infinity).
function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/** 读回一张卡住票：字段不对回 `undefined`（调用方丢掉这张）。 / Read one stuck card back: mistyped fields return `undefined` (the caller drops it). */
function readCard(v: unknown): BoardForgeCard | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const c = v as Record<string, unknown>;
  if (typeof c.issue !== "number" || !Number.isInteger(c.issue) || c.issue < 1 || typeof c.title !== "string") return undefined;
  if ((c.reason !== undefined && typeof c.reason !== "string") || (c.phase !== undefined && typeof c.phase !== "string")) return undefined;
  const card: BoardForgeCard = { issue: c.issue, title: c.title };
  if (typeof c.reason === "string") card.reason = c.reason;
  if (typeof c.phase === "string") card.phase = c.phase;
  return card;
}

/**
 * 读回工厂快照：文件缺失 / 读不了 / 坏 JSON / 顶层字段类型不对（含 `at` 解析不出时刻）/ 数字不是有限非负整数，
 * 一律回 `undefined`——读端据此显示「—」，不冒充 0。卡住列表里单张字段不对就丢掉那张，其余照读（顺序照文件）；
 * 多余字段不管。`maxBytes` 超上限整份回 `undefined`：文件是控制器原子重写的整份 JSON，超大即是损坏。
 * Read the factory snapshot back: a missing / unreadable file, broken JSON, mistyped top-level fields (including an
 * `at` that doesn't parse), or a number that isn't a finite non-negative integer all return `undefined` — the reader
 * shows "—" for that, never posing as 0. A stuck card with a mistyped field is dropped and the rest still read (in file
 * order); extra fields are ignored. Over the `maxBytes` cap the whole file reads as `undefined`: the controller
 * atomically rewrites it as one JSON document, so oversized means corrupt.
 */
export function readBoardForge(root: string, maxBytes?: number): BoardForge | undefined {
  let text: string;
  try {
    const file = join(root, BOARD_FORGE_JSON);
    if (maxBytes !== undefined && statSync(file).size > maxBytes) return undefined;
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v !== "object" || v === null) return undefined;
    const s = v as Record<string, unknown>;
    // at 还得解析得出时刻：读端拿它算数据有多旧，解析不出就判不了新旧。
    // `at` must also parse into a moment: readers use it to age the data, and an unparseable one can't be judged.
    if (typeof s.at !== "string" || Number.isNaN(Date.parse(s.at))) return undefined;
    if (!isCount(s.pollIntervalMs) || !isCount(s.review) || !isCount(s.stuck) || !Array.isArray(s.stuckCards)) return undefined;
    const stuckCards: BoardForgeCard[] = [];
    for (const raw of s.stuckCards) {
      const card = readCard(raw);
      if (card !== undefined) stuckCards.push(card);
    }
    return { at: s.at, pollIntervalMs: s.pollIntervalMs, review: s.review, stuck: s.stuck, stuckCards };
  } catch {
    return undefined;
  }
}

/** 一轮写入用到的外部依赖（控制器传真实实现，测试传假的）。 / The outside dependencies of one pass's write (the controller passes real ones, tests pass fakes). */
export type BoardForgePassDeps = {
  /** 列带 picked 标签的议题。 / List the issues carrying the picked label. */
  listPicked: () => readonly BoardForgeIssue[];
  /** 读本项目的事件。 / Read this project's events. */
  events: () => readonly FailureEvent[];
  root: string;
  now: () => number;
  pollIntervalMs: () => number;
  labels: { stuck: string; prOpen: string };
  /** 列议题 / 读事件 / 构造失败时调用（只警告）。 / Called when listing, reading events, or building fails (warning only). */
  warn: (e: unknown) => void;
};

/**
 * 控制器一轮的写入步骤：列议题 → 读事件 → 构造 → 写盘。列议题、读事件、构造抛错只经 `warn` 警告、不写盘（沿用
 * 旧文件）、不抛——本轮排在后面的动作照常走；写盘失败由 `writeBoardForge` 自己警告。
 * The controller's write step for one pass: list issues → read events → build → write. A throw from listing, reading
 * events, or building only goes through `warn`, writes nothing (the old file stays), and never rethrows — the steps
 * after it in the pass still run; a write failure is warned about by `writeBoardForge` itself.
 */
export function writeBoardForgePass(deps: BoardForgePassDeps): void {
  let snap: BoardForge;
  try {
    snap = buildBoardForge(deps.listPicked(), deps.events(), deps.now(), deps.pollIntervalMs(), deps.labels);
  } catch (e) {
    deps.warn(e);
    return;
  }
  writeBoardForge(deps.root, snap);
}
