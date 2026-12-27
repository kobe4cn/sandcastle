// 控制台（sandpipe ui，ADR 0018）的运行状态面板：从交付状态文件列出在跑的交付、读最新一份门槛日志的末尾。
// 轻量口径：只读 deliveries/*.json（listCurrentDeliveries 已跳过坏文件）和一份日志的末尾，不读 events.jsonl
// ——每个 SSE 客户端每 2 秒推一次快照，走 summarize 那一套太重。日志落盘时只过了 redactKnown，.env 的值可能
// 仍是明文，所以这里在序列化之前每行再过一次控制台的清洗——先剥控制字符、再对整行脱敏、最后按码点截断
// （固定顺序见 redact.ts 的 sanitizeText），免得秘密值跨在截断点上只剩认不出的半段、或秘密中间夹着控制
// 字符或双向控制符时脱敏按原值匹配不上。
// The console's (sandpipe ui, ADR 0018) run panel: lists the running deliveries from the delivery state files and
// reads the tail of the latest gate log. A lightweight pass: only deliveries/*.json (listCurrentDeliveries already
// skips broken files) and one log's tail, never events.jsonl — every SSE client gets a push every 2 seconds, so the
// summarize route is too heavy. Log lines only passed redactKnown when written, so .env values may still be
// plaintext; each line goes through the console's cleaning again here, before serialization — control characters
// stripped first, redacted whole second, truncated by code point last (the fixed order in redact.ts's
// sanitizeText), so a secret straddling the cut never survives as an unrecognizable half and a secret with control
// or bidi characters inside still matches.
import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { deliveryTimestamp, listCurrentDeliveries, type SlotState } from "../delivery-state.ts";
import { clipText, sanitizeText } from "./redact.ts";

/** 一条在跑的交付：议题号、交付 ID、阶段、开始时间（交付 ID 推不出为 null）、最新门槛日志尾部（没有为空）和控制器写的槽位状态（#1155 评审决定；缺失或不是三个合法值之一为 null——旧快照 / 坏记录照旧算占槽位，不推断）。 / One running delivery: the issue, delivery id, phase, start time (null when the id gives none), the latest gate log's tail (empty when there is none) and the controller-written slot state (#1155 review decision; null when missing or not one of the three legal values — old snapshots and broken records still count as occupying a slot, no inference). */
export type RunningDelivery = {
  issue: string;
  delivery: string;
  phase: string;
  startedAt: string | null;
  gateTail: string[];
  slotState: SlotState | null;
};

/** 日志尾部保留的行数。 / How many lines the log tail keeps. */
const TAIL_LINES = 200;
/** 单行截断上限（超出截到这么多再加省略号）。 / The per-line cap (truncated to this plus an ellipsis). */
const LINE_LIMIT = 2000;
/** 一次读日志末尾的最大字节数（只读尾部，不整读）。 / Max bytes read from a log's end at once (tail only, never the whole file). */
const TAIL_BYTES = 256 * 1024;

/**
 * 在跑的交付（照 metrics.ts 的口径：phase 不是 ended 且 PR 没合并；不读 merges.jsonl，崩溃留下的非 ended
 * 状态照旧显示为在跑）。startedAt 由交付 ID 尾部的 UTC 时间戳转 ISO，解析不出（老格式）为 null。
 * The running deliveries (metrics.ts's rules: the phase isn't ended and the PR isn't merged; merges.jsonl is never
 * read, and a non-ended state left by a crash still shows as running). startedAt converts the delivery id's tail
 * UTC timestamp to ISO; null when it doesn't parse (an old format).
 */
export function runningDeliveries(root: string, redact?: (s: string) => string): RunningDelivery[] {
  return listCurrentDeliveries(root)
    .filter((d) => d.phase !== "ended" && d.pr?.state !== "merged")
    .map((d) => {
      const stamp = deliveryTimestamp(d.delivery);
      const latest = latestGateLog(root, d.issue);
      return {
        issue: d.issue,
        delivery: d.delivery,
        phase: d.phase,
        startedAt: isoAt(stamp),
        gateTail: gateTail(root, d.issue, redact, latest),
        // 控制器写的槽位状态照带；不是三个合法值之一（旧快照没有这个键、坏记录乱写）记 null，由上层按占槽位算
        // （#1155 评审决定：不推断）。 / The controller-written slot state rides as is; anything outside the three
        // legal values (old snapshots without the key, broken records) reads null, and upper layers count it as
        // slot-holding (#1155 review decision: no inference).
        slotState: d.slotState ?? null,
      };
    });
}

/** 判遗留的门槛：交付记录的开始时间距今超过这么久才判（24 小时，#1136 决定 2）。 / The leftover threshold: a delivery record counts as leftover only once its start time is past this far back (24 hours, #1136's decision 2). */
const STALE_AFTER_MS = 24 * 3600_000;

/**
 * 遗留的交付记录（#1136 决定 2，#1138）：控制器不在线（leaseOk 为假——offline，或没有租约）、开始时间能解析出
 * （老格式交付 ID 得 null 的不判）且距今超过 24 小时。控制器在线（含其他机器上的有效租约）时以记录为准照旧
 * 算在跑，收尾由控制器自己负责（#1137）。startedAt 是 isoAt 给的合法 ISO，Date.parse 解析不出时比较得 NaN、
 * 按「不超时」落回不判遗留。
 * A leftover delivery record (#1136's decision 2, #1138): the controller is down (leaseOk false — offline, or no
 * lease), the start time parses (an old-format delivery id giving null never judges) and it is over 24 hours old.
 * While the controller is up (a valid lease on another machine included) the record rules and still counts as
 * running; wrapping it up is the controller's own job (#1137). startedAt is the valid ISO isoAt returns — an
 * unparseable one makes the comparison NaN, which falls back to not judging.
 */
export function isStaleRecord(r: RunningDelivery, nowMs: number, leaseOk: boolean): boolean {
  if (leaseOk || r.startedAt === null) return false;
  return nowMs - Date.parse(r.startedAt) > STALE_AFTER_MS;
}

/**
 * 14 位 UTC `yyyymmddHHMMss` 转 ISO；缺、位数不对或日期不存在（如 13 月）返回 null。
 * Turns a 14-digit UTC `yyyymmddHHMMss` into ISO; null when missing, the wrong shape, or not a real date (month 13).
 */
function isoAt(stamp: string | undefined): string | null {
  const m = stamp === undefined ? undefined : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * 这个议题最新一份 `gate-<议题号>-<时间戳>.log` 的文件名（按 mtime 挑最新，不是文件名字典序；#1170 起不再随返回值
 * 带 mtime——早先按日志修改时间推断槽位状态的方案需要它，现在没人用）：运行状态面板取门槛日志尾（gateTail）
 * 用它。目录不在 / 没有候选 / 全部 stat 失败返回 null。一轮里 gateTail 共用这一次扫描（runningDeliveries 先调
 * 这里，再把结果透传给 gateTail）。
 * The name of this ticket's latest `gate-<issue>-<timestamp>.log` (newest by mtime, not the names' lexicographic
 * order; no mtime in the return since #1170 — the old scheme that inferred the slot state from a log's mtime needed
 * it, nobody does now): the run panel's gate-log tail (gateTail) needs it. A missing directory, no candidate or
 * every stat failing gives null. One pass of the run panel shares this scan with gateTail (runningDeliveries calls
 * this first and hands the result to gateTail).
 */
export function latestGateLog(root: string, issue: string): string | null {
  const dir = join(root, ".sandcastle/logs");
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  // 前缀 gate-<议题号>- 后必须接时间戳（startGateProgress 的命名：yyyymmdd-HHMMss，同秒重名再加 -N）：
  // gate-12- 不会误中 gate-123-（剩 23-… 过不了 8 位日期开头）。
  // The prefix gate-<issue>- must be followed by a timestamp (startGateProgress's naming: yyyymmdd-HHMMss, -N added
  // on a same-second clash): gate-12- never matches gate-123- (the leftover 23-… fails the 8-digit date lead).
  const prefix = `gate-${issue}-`;
  const candidates = entries
    .filter((e) => e.isFile() && e.name.startsWith(prefix))
    .filter((e) => /^\d{8}-\d{6}(?:-\d+)?\.log$/.test(e.name.slice(prefix.length)));
  // 按文件 mtime 取最新：文件名的字典序不可靠（同秒重名的 -2.log 排在 .log 前，时间戳是本地时间）。
  // The newest by file mtime: the name's lexicographic order lies (-2.log from a same-second clash sorts before
  // .log, and the stamp is local time).
  let latest: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const e of candidates) {
    try {
      const ms = statSync(join(dir, e.name)).mtimeMs;
      if (latest === null || ms > latestMs) {
        latest = e.name;
        latestMs = ms;
      }
    } catch {
      // stat 不出的就当没有这一份。 / An unstatable one counts as absent.
    }
  }
  return latest;
}

/**
 * 这个议题最新一份 `gate-<议题号>-<时间戳>.log` 的末尾（最多 200 行、单行按码点 2000 字加省略号），逐行先剥
 * 控制字符、再脱敏、最后截断——没传 redact 时剥和截照做（先截断的话跨在截断点上的秘密值只剩残片，redact
 * 认不出；秘密中间夹控制字符或双向控制符同样认不出，固定顺序见 redact.ts 的 sanitizeText）。只读文件末尾
 * 最多 256 KB；没读到文件开头时丢掉第一行（半行）。目录 / 文件不在或读失败返回空数组。latest 是
 * latestGateLog 已扫好的文件名（同一轮扫描复用，#1155），不传时自己扫。
 * The tail of this ticket's latest `gate-<issue>-<timestamp>.log` (200 lines at most, each capped at 2000 code points
 * plus an ellipsis), each line stripped of control characters first, redacted second, clipped last — sanitize and clip
 * run even without a redact (truncating first would leave a secret straddling the cut as a fragment redact can't
 * recognize, and control or bidi characters inside a secret hide it too; the fixed order in redact.ts's
 * sanitizeText). Reads at most 256 KB off the end; the first line (a half one) is dropped when the read didn't reach
 * the file's start. A missing directory / file or a failed read gives []. `latest` is a name already scanned by
 * latestGateLog (one scan reused, #1155); when omitted the scan runs here.
 */
export function gateTail(root: string, issue: string, redact?: (s: string) => string, latest?: string | null): string[] {
  const found = latest === undefined ? latestGateLog(root, issue) : latest;
  if (found === null) return [];
  const dir = join(root, ".sandcastle/logs");
  let text: string;
  let fromStart: boolean;
  try {
    const fd = openSync(join(dir, found), "r");
    try {
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      let read = 0;
      while (read < buf.length) {
        const n = readSync(fd, buf, read, buf.length - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      text = buf.toString("utf8");
      fromStart = start === 0;
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  if (!fromStart) {
    const nl = text.indexOf("\n");
    // 没读到文件开头：第一行多半被截成半行，丢掉；整段连一个换行都没有时只剩半行，全丢。
    // The read didn't reach the file's start: the first line is likely a half one, dropped; with no newline at all
    // the whole read is one half line, all dropped.
    if (nl < 0) return [];
    text = text.slice(nl + 1);
  }
  const lines = stripVTControlCharacters(text).split("\n");
  // 末尾换行产生的空串不算一行。 / The trailing empty piece a final newline leaves isn't a line.
  if (lines[lines.length - 1] === "") lines.pop();
  return lines
    .slice(-TAIL_LINES)
    .map((line) => {
      const s = sanitizeText(line);
      return redact ? redact(s) : s;
    })
    .map((line) => (Array.from(line).length > LINE_LIMIT ? `${clipText(line, LINE_LIMIT)}…` : line));
}
