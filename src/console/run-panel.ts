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
import { leaseValid, ownerStale, type Lease, type LeaseDeps } from "../lease.ts";
import { clipText, sanitizeText } from "./redact.ts";

/** 遗留的原因（#1161）：restarted 是 owner 记着已失效的控制器（ADR 0014），old 是 #1138 的 24 小时规则（控制器不在线且开始时间太久）。 / Why a record counts as leftover (#1161): "restarted" is an owner recorded under a defunct controller (ADR 0014), "old" is #1138's 24-hour rule (the controller down and the start time too far back). */
export type StaleReason = "restarted" | "old";

/** 一条在跑的交付：议题号、交付 ID、阶段、开始时间（交付 ID 推不出为 null）、最新门槛日志尾部（没有为空）、控制器写的槽位状态（#1155 评审决定；缺失或不是三个合法值之一为 null——旧快照 / 坏记录照旧算占槽位，不推断），遗留的记录再多一个 staleReason（#1161，服务端判好）。 / One running delivery: the issue, delivery id, phase, start time (null when the id gives none), the latest gate log's tail (empty when there is none), the controller-written slot state (#1155 review decision; null when missing or not one of the three legal values — old snapshots and broken records still count as occupying a slot, no inference); leftover records add a staleReason on top (#1161, judged server-side). */
export type RunningDelivery = {
  issue: string;
  delivery: string;
  phase: string;
  startedAt: string | null;
  gateTail: string[];
  /** 最新一份会话 / prep / 门槛日志的文件名（#1343，看板位置条展开最近日志用；只在找到时才写这个键——输出形状被测试的 toEqual 字面量锁死）。 / The latest session / prep / gate log's file name (#1343, for the board slot bar's log expansion; the key is written only when one is found — the output shape is locked by the tests' toEqual literals). */
  sessionLog?: string;
  slotState: SlotState | null;
  /** 为什么算遗留（#1161，服务端判）：restarted 是 owner 记着已失效的控制器、old 是 24 小时规则；在跑的记录没有这个键。 / Why it counts as leftover (#1161, judged server-side): "restarted" is an owner under a defunct controller, "old" the 24-hour rule; running records carry no key. */
  staleReason?: StaleReason;
};

/** 服务端判遗留用的在跑交付（#1161）：RunningDelivery 加交付记录里的 resource.owner（租约标识整串）。只活在服务端判定，组装快照 / API 响应前经 stripOwner 剥掉——owner 原串不进页面（snapshot.ts 的约定）。 / A running delivery for the server-side leftover judgment (#1161): RunningDelivery plus the delivery record's resource.owner (the whole lease-identity string). Server-side only — stripOwner drops it before a snapshot / API response is assembled, so the raw owner never reaches the page (snapshot.ts's rule). */
export type OwnedRunningDelivery = RunningDelivery & { owner?: string };

/** 剥掉服务端判定用的 owner 字段，得到进快照 / API 的 RunningDelivery。 / Drops the server-side owner field, leaving the RunningDelivery a snapshot / API response carries. */
export function stripOwner(r: OwnedRunningDelivery): RunningDelivery {
  const { owner, ...rest } = r;
  return rest;
}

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
export function runningDeliveries(root: string, redact?: (s: string) => string): OwnedRunningDelivery[] {
  return listCurrentDeliveries(root)
    .filter((d) => d.phase !== "ended" && d.pr?.state !== "merged")
    .map((d) => {
      const stamp = deliveryTimestamp(d.delivery);
      const latest = latestGateLog(root, d.issue);
      const session = latestIssueLog(root, d.issue);
      return {
        issue: d.issue,
        delivery: d.delivery,
        phase: d.phase,
        startedAt: isoAt(stamp),
        gateTail: gateTail(root, d.issue, redact, latest),
        // #1343：位置条展开用的最新会话 / prep / 门槛日志名。只在找到时才写键（没有日志的记录多一个键就改了
        // 输出形状，测试的 toEqual 字面量会红）。 / #1343: the latest session / prep / gate log name for the slot
        // bar's expansion. The key is written only when one is found (one extra key on a log-less record would
        // change the output shape and trip the tests' toEqual literals).
        ...(session === null ? {} : { sessionLog: session }),
        // 控制器写的槽位状态照带；不是三个合法值之一（旧快照没有这个键、坏记录乱写）记 null，由上层按占槽位算
        // （#1155 评审决定：不推断）。 / The controller-written slot state rides as is; anything outside the three
        // legal values (old snapshots without the key, broken records) reads null, and upper layers count it as
        // slot-holding (#1155 review decision: no inference).
        slotState: d.slotState ?? null,
        // 服务端判遗留用的 owner（#1161）：resource 里的租约标识整串（isDeliveryState 已验过是字符串）；老记录
        // 没有 resource 字段、键整个不写——ownerStale 在租约有效时把缺失也判成失效（ADR 0014）。
        // / The owner for the server-side leftover judgment (#1161): the whole lease identity from resource
        // (isDeliveryState already validated it as a string); old records lack the resource field and write no key
        // at all — ownerStale judges the absence stale too while the lease is valid (ADR 0014).
        ...(d.resource === undefined ? {} : { owner: d.resource.owner }),
      };
    });
}

/** 判遗留的门槛：交付记录的开始时间距今超过这么久才判（24 小时，#1136 决定 2）。 / The leftover threshold: a delivery record counts as leftover only once its start time is past this far back (24 hours, #1136's decision 2). */
const STALE_AFTER_MS = 24 * 3600_000;

/**
 * 遗留的交付记录（#1136 决定 2，#1138，#1161 加 restarted）：先判 owner（ownerStale）——租约有效时 owner 不是
 * 当前租约持有者（记着别的控制器，或老记录没有 resource 字段）即遗留 restarted，拿锁后一个目录只有一个控制器
 * （ADR 0014）；owner 判不上再走 #1138 的 24 小时规则——控制器不在线（lease 为 null 或 leaseValid 判失效）、
 * 开始时间能解析出（老格式交付 ID 得 null 的不判）且距今超过 24 小时才算 old。两条判定不合并：没有有效租约时
 * ownerStale 恒为假，绝不能把「没有租约」当成「owner 失效」。控制器在线且 owner 对得上时以记录为准照旧算在跑
 * （null），收尾由控制器自己负责（#1137）。startedAt 是 isoAt 给的合法 ISO，Date.parse 解析不出时比较得 NaN、
 * 按「不超时」落回不判遗留。
 * A leftover delivery record (#1136's decision 2, #1138, plus "restarted" since #1161): the owner is judged first
 * (ownerStale) — while the lease is valid, an owner other than the current lease holder (one recorded under another
 * controller, or an old record without a resource field) is leftover "restarted", since holding run.lock means one
 * controller per directory (ADR 0014). When the owner doesn't judge, #1138's 24-hour rule follows: the controller
 * down (lease null or leaseValid says invalid), a parseable start time (an old-format delivery id giving null never
 * judges) and over 24 hours old makes it "old". The two judgments never merge: without a valid lease ownerStale is
 * always false, and "no lease" must never read as "the owner is stale". With the controller up and the owner
 * matching, the record rules and still counts as running (null); wrapping it up is the controller's own job
 * (#1137). startedAt is the valid ISO isoAt returns — an unparseable one makes the comparison NaN, which falls
 * back to not judging.
 */
export function isStaleRecord(r: RunningDelivery, owner: string | undefined, lease: Lease | null, nowMs: number, deps: LeaseDeps = {}): StaleReason | null {
  if (ownerStale(owner, lease, deps)) return "restarted";
  const leaseOk = lease !== null && leaseValid(lease, deps);
  if (leaseOk || r.startedAt === null) return null;
  return nowMs - Date.parse(r.startedAt) > STALE_AFTER_MS ? "old" : null;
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
 * 这个议题最新一份会话 / prep / 门槛日志的文件名（#1343，看板位置条展开最近 5 行日志用）：在 `.sandcastle/logs`
 * 里按议题日志名正则过滤、按 mtime 取最新（不是文件名字典序，latestGateLog 同口径）。议题号先验形状再拼正则
 * ——名字正则把议题号拼进 `new RegExp`，坏议题号（空、带非数字）会造出怪正则甚至抛错；latestGateLog 的前缀
 * 匹配没这问题，照抄时要补。与 latestGateLog 各扫一次目录，不合并扫描（成本可忽略）。目录不在 / 没候选 /
 * 全部 stat 失败返回 null。
 * This ticket's newest session / prep / gate log's file name (#1343, for the board slot bar's last-5-lines log
 * expansion): filtered in `.sandcastle/logs` by the issue log-name regex, newest by mtime (not the names'
 * lexicographic order, latestGateLog's same terms). The issue number's shape is checked before the regex is built —
 * the name regex splices the issue number into a `new RegExp`, and a malformed one (empty, non-digits) would build a
 * strange regex or even throw; latestGateLog's prefix matching has no such problem, so the copy adds the check. The
 * two helpers each scan the directory once, never merged (the cost is negligible). A missing directory, no candidate
 * or every stat failing gives null.
 */
export function latestIssueLog(root: string, issue: string): string | null {
  // 1–9 位纯数字、从 1 起（看板卡议题号的同一形状）：拼正则前的门槛。 / 1–9 pure digits from 1 on (the board
  // card's issue-number shape): the gate before the regex is built.
  if (!/^[1-9][0-9]{0,8}$/.test(issue)) return null;
  const dir = join(root, ".sandcastle/logs");
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  // 名字正则逐字照抄 timeline.ts / log-tail.ts 的 issueLogRe（门槛、prep、会话三类；议题号夹在连字符里所以
  // 42 不会误中 420）——timeline / log-tail / run-panel 三处要一起改。 / The name regex copies timeline.ts /
  // log-tail.ts's issueLogRe verbatim (gate, prep and session kinds; the number sits between hyphens so 42 never
  // matches 420) — timeline / log-tail / run-panel must change together.
  const re = new RegExp(`^(?:gate-${issue}-[0-9]{8}-[0-9]{6}(?:-[0-9]+)?|sandcastle-prep-base-prep-${issue}|sandcastle-issue-${issue}-.+)\\.log$`);
  const candidates = entries.filter((e) => e.isFile() && re.test(e.name));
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
