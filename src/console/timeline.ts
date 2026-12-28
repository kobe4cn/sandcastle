/**
 * 议题详情时间线（#1030，#973 拆出）：把本地运行记录（交付状态、失败事件、usage.jsonl、merges.jsonl、
 * 日志文件）现算成七条泳道（prep → 实现 → 审查 → 门槛 → 开 PR → PR 验收 → 合并）的段，纯函数
 * `timelineFor` 可测，`readTimelineInput` 只读盘不改任何状态。不新增存储、不新增依赖。
 * 口径按票下 decided 评论代拍板的结论（2026-12-25）：
 * - 实现 / 审查 / prep 段：终点取 usage 记录的 `at`（会话结束时刻），没有 usage 的会话取日志 mtime；
 *   起点取同一议题里这段终点之前最近一段的终点，第一段取交付开工时间（交付 ID 尾部时间戳），且不早于
 *   本段所属交付（开工时间不晚于段终点的最晚交付）的开工时间——交付开工前的排队等待不算进实现（#1150）；
 *   钳制只在交付开工早于段终点时发生，段终点恰好等于交付开工时照旧链、不压成 0 时长的点（#1168）；
 *   都取不到画成点；这类段一律标 `approx`。实现 / 验收 / 修改（#1150）与修复（#1211）四种 run 带 kind 与
 *   seq，seq 按 kind + 会话计：同一会话（run 名 / 日志）拆出的各段同号、恢复不 +1（#1178），不同会话按终点
 *   从旧到新从 1 起，页面据此写「实现 #1 / 验收 #2 / 修改 #1」，其余泳道写「泳道名 #N」（不再有「第 N 次」，
 *   #1178）。修复 run 的名字恒为 fix-<id>（不带会话号，按 run 名合并会把每次修复都撞成同一个号），seq 改按
 *   泳道内时间顺序各自编号：同一议题每次修复都写进同一个 fix-<id> 日志、第二次起是同一 run 里多出来的开工头
 *   （拆段时标 resumed，resumed 判不出恢复），只有前一个修复段被中断（interrupted）后接着做的段才沿用它的号，
 *   前一段是 done / unknown 的开工头都算新的一次修复、号加 1（去掉 resumed、不拼「（恢复）」），页面写「修复 #1 / 修复 #2」（#1211
 *   代拍板选项 A，评审改口径）。被中断会话里的子步骤互相封顶（#1211，labors #3044）：events 只按议题筛、没按会话筛，
 *   多个会话的认领窗能同时罩住同一条 interrupt / cancelled、几个子步骤的终点都被拉到中断时刻——每个带起点
 *   的会话段终点取「自己的终点」与「别的会话在同泳道里落进自己区间的最早开工时刻」中较早的那个，中断时刻
 *   只留给真正被打断的最后一个子步骤（被封掉中断时刻的段去掉 interrupted、改标 unknown）；泳道合计按区间并集计（重叠只计一次、不按段相加），不再超过整条时间
 *   线的跨度。
 *   带 `--- Run started:` 头的会话段（#1149 立拆段、只拆 log-only；#1178 起有 usage 收尾的也拆——
 *   labors #3032 的实现被 SIGTERM 中断几小时后恢复、恢复后写了 usage，以前整段起点链到交付开工，
 *   中断到恢复的空档全被算进实现）按头拆段：
 *   每段起点直接取各自的开工时刻（排队等待不进任何泳道），中断的尝试以认领窗内 interrupt / cancelled
 *   事件的时刻收尾、标 failed + interrupted（认领窗：非末段 [本次开工, 下一次开工]，末段 [最后一个开工头,
 *   段终点 + 90 秒]——#1199 起末段之后没再开工的中断也认领，认领到末段就标 failed + interrupted、终点取
 *   事件时刻、不进「进行中」候选；上界必须有：events 只按议题筛过、没按会话筛，窗口外的中断事件不认领）；
 *   认领不上中断事件的非末次尝试标 unknown（已结束、结果未知
 *   ——多个头也可能是撞限额换档案或原地重试，前一次未必正常完成）；非首段标 resumed（同一会话恢复 / 重开，
 *   页面在段名后拼「（恢复）」，#1178）；usage 收尾的末段终点取 usage 的 `at`、不进「进行中」候选（已
 *   结束），log-only 的末段终点取 mtime（还在被写 = 会话还活着）、进候选；usage 终点之后的开工头（#1199：
 *   写 usage 时收过尾、之后又开工——以前照整组作废口径把在跑的恢复段也吞掉）另起恢复段按 log-only 的规则
 *   处理——在跑，或按 #1149 判「结果未知」（交付不在该泳道时末段判「结果未知」而不是「完成」，绝不硬标
 *   在跑），各段标 resumed、seq 同号；只有开工头整组校验不过（不严格递增、晚于 mtime + 90 秒）才整组
 *   作废、退回单段起点链（不画倒挂段，fail-closed，#1178）；没有这种头的老日志照旧一段、
 *   走起点链。
 * - 门槛段：起点取门槛日志文件名里的本地时间，终点取 mtime，精确不标 `approx`；在跑的门槛段（交付停在
 *   门槛泳道、最新一段）终点改取当前时刻（#1216）——mtime 只在门槛命令输出时更新，tsc、vitest 这类长
 *   时间无输出的阶段停着，耗时不再显示 0 秒级；失败 / awaiting 的段终点不延长。门槛失败事件若
 *   `at` 落在某个门槛段的时间窗附近则给那段标 failed（不另立段、多条只标一次），否则独立画
 *   `at - durationMs` 到 `at`。等人类事件（isAwaitingHuman：prAwaitingMerge，或 land / policy 类
 *   leftForHuman，#1187，与趋势页同一份口径）是中性的等人、不算失败：命中的段标 awaiting 而不是
 *   failed，已经是 failed 的段不被 awaiting 降级。
 * - 非 gate 失败（#1046）：`FailureEvent.durationMs` 默认是整个交付的已跑时长（src/main.ts），只有
 *   gate 失败才是它自己的时长，所以失败不猜长度。`at` 落在某次会话时间窗 `[start, end + 90s]` 内的认领那次
 *   会话、把它标 failed——失败计入包含它的那次运行、不另立段、次数不重复；几段窗口都包含时取终点最早的
 *   那段（起点链让相邻两段的窗口在前一段终点后的 90s 里重叠，会话结束几秒后写入的失败归刚结束的那次）；
 *   认领不上的才画成 `at` 处的点段，标 `approx`。失败点不当起点链的 anchor。等人类事件
 *   （isAwaitingHuman，#1187）画成中性的 awaiting（认领或点段都一样），真失败照旧覆盖 awaiting。
 * - 开 PR：最后一次门槛结束的时刻，点段标 `approx`；PR 验收从开 PR 到 merges.jsonl 的 `at`（已合并、
 *   done）或到 now（没合并且交付还在、running）；交付结束了但没合并不画（不猜）。
 * - 合并：merges.jsonl 的 `at`，点段，精确。
 * - schedule / start / resume / interrupt 等不落日志的阶段不画。
 * The issue-detail timeline (#1030, split out of #973): computes local run records (delivery state, failure
 * events, usage.jsonl, merges.jsonl, log files) into segments across seven swimlanes (prep → implement →
 * review → gate → open PR → PR acceptance → merge). The pure `timelineFor` is testable; `readTimelineInput`
 * only reads the disk and never mutates state. No new storage, no new dependencies. The rules follow the
 * delegated decisions in the ticket's decided comment (2026-12-25):
 * - Implement / review / prep segments: the end takes the usage record's `at` (session end), or the log's
 *   mtime for sessions without usage; the start takes the nearest earlier segment end within the issue, the
 *   first one takes the delivery's start (the timestamp at the delivery id's tail), and never lands earlier
 *   than the owning delivery's start (the latest delivery whose start is no later than the segment's end) —
 *   queueing before the delivery started is not billed to the lane (#1150); clamping only fires when the
 *   delivery started strictly before the segment's end, so a segment ending right at it keeps the chain's
 *   result instead of collapsing into a 0-duration point (#1168); when nothing is available it
 *   draws as a point — such segments always carry `approx`. Implement / verify / revise (#1150) and fix (#1211)
 *   runs carry a kind and a seq counted per kind + session: segments split from one session (run name / log)
 *   share the number and resuming never increments it (#1178), distinct sessions count from 1 oldest to newest
 *   by end, the page reads them as "Implement #1 / Verify #2 / Revise #1" while other lanes read "lane name #N"
 *   ("attempt N" is gone, #1178). A fix run's name is always fix-<id> (no session serial — merging by run name
 *   would stamp every fix with the same number), so its seq numbers per segment within the lane instead: every fix of
 *   an issue writes the same fix-<id> log and each later fix is one more start header in that run (split off as
 *   resumed, which cannot tell a resume apart), so only a segment picking up after an interrupted fix segment
 *   inherits its number, and a header after a done / unknown fix segment is a new fix, number + 1 (resumed dropped, no " (resumed)"); the page
 *   reads "fix #1 / fix #2" (#1211's delegated option A, rule revised in review). Sub-steps inside an interrupted session cap each other (#1211, labors #3044): events
 *   are filtered by issue only, never by session, so several sessions' claim windows can swallow the same
 *   interrupt / cancelled and several sub-steps' ends all get pulled to the interrupt moment — every session
 *   segment with a start takes the earlier of its own end and the earliest other session's start inside its own
 *   span within the same lane, and the interrupt moment stays with the last sub-step it truly broke (a segment capped past its interrupt
 *   moment drops interrupted and reads unknown); a lane's
 *   total is the interval union of its spans (an overlap bills once, no plain addition) and no longer outgrows
 *   the whole timeline's span. Session segments carrying `--- Run started:` headers split per header
 *   (#1149 introduced the split for log-only sessions; #1178 extends it to usage-closed ones — labors #3032's
 *   implement run was SIGTERM-interrupted for hours before resuming and writing usage, and the whole span
 *   used to chain to the delivery's start, billing the interrupt-to-resume gap to the lane):
 *   each segment starts at its own start time (queueing enters no
 *   lane), an interrupted attempt ends at an interrupt / cancelled event inside its claim window (a non-final
 *   attempt claims [this start, the next start], the final one [the last start, the segment end + 90s] — since
 *   #1199 an interrupt after the tail with no restart is claimed too: the tail then reads failed + interrupted,
 *   ends at the event and joins no running candidate; the upper bound is a must: events are filtered by issue
 *   only, not by session, so an interrupt outside the window stays unclaimed), marked
 *   failed + interrupted; a non-final attempt that claims no interrupt event is `unknown` ("ended, result
 *   unknown" — several headers can also come from quota profile switches or in-place retries, where the
 *   earlier attempt never finished normally); every non-first segment carries `resumed` (the same session
 *   resumed / reopened, the page appends " (resumed)", #1178); a usage-closed tail ends at usage's `at` and
 *   never joins the running candidates (the session has ended), a log-only tail ends at the mtime (still
 *   being written = alive) and joins them; starts after the usage end (#1199: the session had closed when
 *   usage was written, then started again — the old whole-group voiding swallowed the running resumed span
 *   too) form a separate resumed group under the log-only rules — running, or #1149's "result unknown" (with
 *   the delivery outside the lane the tail reads unknown, not done, never a forced running mark), every
 *   segment marked resumed with the shared seq; only headers failing the whole-group validation (not strictly
 *   increasing, later than mtime + 90s) void the whole group
 *   back to one chain segment (never a start-after-end segment, fail-closed, #1178); old logs without the
 *   headers keep one segment on the start chain.
 * - Gate segments: the start is the local time inside the gate log's file name, the end its mtime, exact with
 *   no `approx`; a running gate segment (the delivery sitting in the gate lane, the lane's newest one) moves its
 *   end to the current moment (#1216) — the mtime only moves when the gate command prints and long quiet stages
 *   (tsc, vitest) leave it stale, so the duration no longer reads 0-second level; failed / awaiting segments
 *   keep their end. A gate failure whose `at` falls near a gate segment's window marks that segment failed (no
 *   extra segment, many failures still mark it once), otherwise it draws standalone from `at - durationMs` to
 *   `at`. An awaiting-a-human event (isAwaitingHuman: prAwaitingMerge, or a land / policy leftForHuman, #1187,
 *   the same rule as the trends page) is a neutral wait, not a failure: the segment it hits is marked awaiting
 *   rather than failed, and an already failed segment is never downgraded to awaiting.
 * - Non-gate failures (#1046): `FailureEvent.durationMs` defaults to the whole delivery's age (src/main.ts)
 *   and only gate failures carry the gate's own duration, so no length is guessed. A failure whose `at` falls
 *   inside a session's window `[start, end + 90s]` claims that session and marks it failed — the failure
 *   belongs to the run that contains it, no extra segment, no double counting; when several windows contain
 *   it the earliest end wins (the start chain makes adjacent windows overlap for 90s after the earlier end, so
 *   a failure written seconds after a session ends goes to the one that just ended); only unclaimed ones draw
 *   as a point at `at`, marked `approx`. Failure points never anchor the start chain. An awaiting-a-human
 *   event (isAwaitingHuman, #1187) draws as a neutral awaiting instead — claimed or standalone
 *   alike — and a real failure still overrides awaiting.
 * - Open PR: the moment the last gate ended, a point marked `approx`; PR acceptance runs from the PR opening
 *   to merges.jsonl's `at` (merged, done) or to now (unmerged with the delivery alive, running); an ended
 *   delivery that never merged draws nothing (no guessing).
 * - Merge: merges.jsonl's `at`, a point, exact.
 * - Phases that leave no log (schedule / start / resume / interrupt) draw nothing.
 */

import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { deliveryTimestamp, listDeliveryHistory } from "../delivery-state.ts";
import { MAX_BYTES, readEvents, readLinesCapped, type FailureEvent } from "../events.ts";
import { MERGES_FILE, type MergeRecord } from "../metrics.ts";
import { clipText, sanitizeText } from "./redact.ts";

/** 泳道顺序（从左到右 / 画图按这个数组）。 / Lane order (left to right; drawing follows this array). */
export const LANES = ["prep", "implement", "review", "gate", "pr", "accept", "merge"] as const;
export type Lane = (typeof LANES)[number];

/** 一段：start 缺 = 点段（画在 end 处）；approx = 起点是推出来的近似值；log = 对应日志文件名（#1031 点击看日志用）；interrupted = 这次尝试被 SIGTERM 打断（#1149，样式沿用 failed、文案用「已中断」）；status 的 unknown = 这次尝试结束了但没有认领到中断事件、结果未知（#1149 评审：撞限额换档案 / 原地重试追加的开工头，前一次未必正常完成，不标 done、样式独立）；status 的 awaiting = 等人类事件（isAwaitingHuman：prAwaitingMerge，或 land / policy 类 leftForHuman）的中性等人（#1187，不算失败，页面画灰色暂停标记，失败优先于它）；resumed = 同一会话拆出的非首段（中断 / 重开后恢复，#1178，页面在段名后拼「（恢复）」）；kind = 会话 run 名的前缀（usage 行或日志文件名来的）；seq = 同泳道同 kind 里同一会话（run 名 / 日志）的序号，不同会话按终点从旧到新从 1 起、同一会话拆出的各段同号（恢复不 +1，#1178；implement / verify / revise 按「同 run 同号」带，#1150；fix 的 run 名恒为 fix-<id>、按泳道内时间顺序各自编号、只有前一个修复段被中断后接着做的段沿用它的号，#1211——页面据此写「实现 #1 / 验收 #2 / 修改 #1 / 修复 #3」，不取 run 名里的数字：revise-<id>-v1 和 revise-<id>-1 会撞号）。 / One segment: start absent = a point (drawn at end); approx = the start is a derived approximation; log = the log file behind it (for #1031's click-to-log); interrupted = the attempt was SIGTERM-interrupted (#1149, failed's styling with the "Interrupted" copy); status "unknown" = the attempt ended without a claimable interrupt event, its result unknown (#1149 review: headers appended by quota profile switches / in-place retries mean the earlier attempt never finished normally — not done, its own styling); status "awaiting" = an awaiting-a-human event's neutral wait (isAwaitingHuman: prAwaitingMerge, or a land / policy leftForHuman, #1187, not a failure, drawn as a grey pause mark, a real failure outranks it); resumed = a non-first segment split from one session (recovered after an interrupt / reopen, #1178, the page appends " (resumed)"); kind = the session run name's prefix (from the usage row or the log file name); seq = the ordinal of one session (run name / log) within one lane and kind, distinct sessions count from 1 oldest to newest by end while segments split from one session share the number (resuming never increments, #1178; implement / verify / revise carry it per "one run, one seq", #1150, while fix's run name is always fix-<id> so it numbers per segment within the lane, only a segment picking up after an interrupted fix inheriting its number, #1211 — the page reads it as "Implement #1 / Verify #2 / Revise #1 / Fix #3", never the digits inside the run name: revise-<id>-v1 and revise-<id>-1 would collide). */
export type Segment = {
  lane: Lane;
  attempt: number;
  start?: number;
  end?: number;
  status: "done" | "running" | "failed" | "unknown" | "awaiting";
  approx?: boolean;
  log?: string;
  interrupted?: true;
  resumed?: true;
  kind?: string;
  seq?: number;
};

/** 一条泳道：段按最新在前排（attempt 从旧到新 1 起数），totalMs 按有起止段的区间并集合计——重叠只计一次，不按段相加（#1211，相加会把互相重叠的子步骤重复计时、合计超过整条时间线的跨度），count 是段数。 / One lane: segments newest first (attempts count from 1, oldest to newest), totalMs sums the interval union of the spans — an overlap bills once, never plain per-segment addition (#1211: addition double-bills overlapping sub-steps and the total outgrew the whole timeline's span), count is the segment count. */
export type TimelineLane = { lane: Lane; segments: Segment[]; totalMs: number; count: number };
export type Timeline = { lanes: TimelineLane[] };

/** 交付的窄形状：timelineFor 只需要这三样，测试不用构造完整 DeliveryState。 / The narrow delivery shape: timelineFor needs only these three, tests skip building a full DeliveryState. */
export type TimelineDelivery = { delivery: string; phase: string; pr: boolean };
/** usage 行的窄形状。 / The narrow usage shape. */
export type TimelineUsageRow = { at: string; phase: string; run: string };

/** timelineFor 的输入：全是已经按议题筛过的观测数据（events 的 reason 等不进输出）。runStarts 是日志里各个 `--- Run started:` 头的时刻（UTC 毫秒、从旧到新；readIssueLogs 抽出，#1149）。 / timelineFor's input: observational data already filtered to the issue (events' reason and friends never reach the output). runStarts holds each `--- Run started:` header's moment in the log (UTC ms, oldest to newest; extracted by readIssueLogs, #1149). */
export type TimelineInput = {
  deliveries: TimelineDelivery[];
  events: FailureEvent[];
  usage: TimelineUsageRow[];
  merges: MergeRecord[];
  logs: { name: string; mtimeMs: number; runStarts?: number[] }[];
};

/** phase → 泳道（含只出现在失败事件里的 build / browser / land 等；Map 防原型链键）。 / phase → lane (including build / browser / land and friends that only appear in failure events; a Map to dodge prototype-chain keys). */
const LANE_OF_PHASE = new Map<string, Lane>(
  Object.entries({
    prep: "prep",
    build: "implement", implement: "implement", verify: "implement", revise: "implement", fix: "implement",
    review: "review", "re-review": "review",
    gate: "gate", rebase: "gate",
    accept: "accept", browser: "accept",
    land: "merge", merge: "merge",
  } satisfies Record<string, Lane>),
);

/** 会话泳道（prep / 实现 / 审查）里 usage phase → 泳道；rebase / accept 的 usage 不画会话段。 / usage phase → lane within the session lanes (prep / implement / review); rebase / accept usage draws no session segment. */
const SESSION_PHASE_LANE = new Map<string, Lane>(
  Object.entries({
    prep: "prep",
    implement: "implement", verify: "implement", revise: "implement", fix: "implement",
    review: "review", "re-review": "review",
  } satisfies Record<string, Lane>),
);

/** 纯函数：等人类事件（#1156）——等人合并（prAwaitingMerge），或留给人审（leftForHuman）且 phase 是 land
 * 或 class 是 policy（落地留 PR、受保护路径 / 浏览器验收 / reviewer hold 等 policy 阻断）——是中性的「等人」、
 * 不是失败。时间线（#1187）与趋势页（trends.ts）共用这一份口径：时间线把这样的段画成灰色暂停标记而不是 ✕，
 * 趋势页不把它计进每日失败数与失败原因。同一 leaveForHuman 出口里 rebase / merge 阶段的非 policy 失败
 * （rebase 补救失败、CI 失败、合并失败）是真失败，不在内（#1156 评审，人的决定）。
 * Pure: an awaiting-a-human event (#1156) — awaiting merge (prAwaitingMerge), or left for human review
 * (leftForHuman) with phase land or class policy (the PR left at landing, or a policy block such as protected
 * paths / browser acceptance / reviewer hold) — is a neutral "awaiting a human", not a failure. The timeline
 * (#1187) and the trends page (trends.ts) share this one rule: the timeline draws such segments as a grey pause
 * mark instead of the ✕, the trends page keeps them out of the daily failure counts and the failure causes. A
 * non-policy rebase / merge failure through the same leaveForHuman exit (a failed rebase rescue, CI failure,
 * merge failure) is a real failure and stays out (#1156 review, a human's decision). */
export const isAwaitingHuman = (e: FailureEvent): boolean =>
  e.notify === "prAwaitingMerge" || (e.notify === "leftForHuman" && (e.phase === "land" || e.class === "policy"));

/** 会话日志 run 名前缀 → 泳道（usage 缺席时用来给 log-only 的会话定泳道；prep 的日志名剥掉 sandcastle-prep-base- 后同形）。verify / build 归实现泳道（#1150：验收会话也是交付真实干活的段；build 目前没有 build-* 的 run，只是对齐 LANE_OF_PHASE 的口径）。 / Session-log run-name prefix → lane (assigns a lane to log-only sessions when usage is absent; prep's log name is the same shape once sandcastle-prep-base- is stripped). verify / build land in implement (#1150: a verify session is a segment of real work the delivery did; no build-* run exists yet, build only aligns with LANE_OF_PHASE's rules). */
const RUN_PREFIX_LANE = new Map<string, Lane>(
  Object.entries({
    implement: "implement", verify: "implement", revise: "implement", fix: "implement", build: "implement",
    review: "review", "re-review": "review",
    prep: "prep",
  } satisfies Record<string, Lane>),
);

/** run 名的前缀：re-review 整词优先（split("-")[0] 会把它截成 re、查不到泳道），其余取首段，匹配不上返回 null。 / A run name's prefix: the re-review whole word wins (split("-")[0] would cut it to "re" and find no lane), otherwise the first dash part, null when nothing matches. */
const runPrefix = (run: string): string | null => {
  const m = /^(re-review|[a-z]+)-/.exec(run);
  return m === null ? null : m[1];
};

/** 带按前缀序号的 run 前缀（#1150：实现 / 验收 / 修改各自从 1 编号，页面写「实现 #1 / 验收 #2 / 修改 #1」；#1211 起修复也带——run 名恒为 fix-<id>、不带会话号，改按泳道内时间顺序各自编号、只有前一个修复段被中断后接着做的段沿用它的号）；review / prep 等照旧「第 N 次」。 / Run prefixes carrying a per-prefix ordinal (#1150: implement / verify / revise each count from 1, the page writes "Implement #1 / Verify #2 / Revise #1"; since #1211 fix carries one too — its run name is always fix-<id> with no session serial, so it numbers per segment within the lane instead, only a segment picking up after an interrupted fix segment inheriting its number); review / prep and friends keep "attempt N". */
const KIND_SEQ = new Set(["implement", "verify", "revise", "fix"]);

/** 门槛失败事件认领门槛段的窗口：事件 at 比日志 mtime 晚几秒很正常（日志写完才记事件），再大就会误认下一轮。 / Window for a gate failure to claim a gate segment: the event's at lands a few seconds after the log's mtime (the log closes before the event is written), much wider would swallow the next round. */
const GATE_MATCH_SLACK_MS = 90_000;

/** 会话日志里的开工头（sandcastle 写的整行，同一 run 重启后往同一文件追加）。捕获组只收 UTC ISO（…Z 结尾，
 * toISOString 的形状）——不带 Z 的整行不认：Date.parse 会把没有时区的串按宿主时区解析，开工时刻就漂了。
 * The run-start header inside a session log (a whole line written by sandcastle, appended to the same file on
 * restarts of one run). The capture only takes a UTC ISO (ending in Z, toISOString's shape) — a line without Z
 * never counts: Date.parse would read a zone-less string in the host's zone and drift the start moment. */
const RUN_STARTED_RE = /^--- Run started: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) ---$/;

/**
 * runStarts 整组校验：非空、全为有限正数、严格递增、最后一个不晚于日志 mtime + 90 秒（日志写完才停，
 * 同门槛容差）。会话日志是 agent 输出、能伪造 `Run started` 行，任何一条不满足都整组作废、退回起点链
 * ——fail-closed 不放行。
 * Whole-group validation for runStarts: non-empty, all finite positive numbers, strictly increasing, the last
 * one no later than the log's mtime + 90s (the log stops being written after the run, gate slack again). Session
 * logs are agent output and can forge `Run started` lines, so any violation voids the whole group back to the
 * start chain — fail-closed, never a pass-through.
 */
const validRunStarts = (starts: readonly number[], mtimeMs: number): boolean =>
  starts.length > 0 &&
  starts.every((t, i) => typeof t === "number" && Number.isFinite(t) && t > 0 && (i === 0 || t > starts[i - 1])) &&
  starts[starts.length - 1] <= mtimeMs + GATE_MATCH_SLACK_MS;

/** 会话 / prep 日志名里的 run 名（gate 前缀在上面单独处理，别的不认）。 / The run name inside a session / prep log name (gate prefixes are handled separately above, nothing else is recognized). */
const RUN_LOG_RE = /^(?:sandcastle-issue-[0-9]+-(.+)|sandcastle-prep-base-(.+))\.log$/;
/** 门槛日志名：gate-<议题>-yyyymmdd-HHMMss[-N].log，同秒重名带 -N（gateTail 同一套）。 / Gate log name: gate-<issue>-yyyymmdd-HHMMss[-N].log, same-second collisions carry -N (gateTail's same scheme). */
const GATE_LOG_RE = /^gate-[0-9]+-([0-9]{8})-([0-9]{6})(?:-[0-9]+)?\.log$/;
/** 议题日志名匹配：门槛、prep、会话三类；议题号夹在连字符里所以 42 不会误中 420。 / The issue's log-name matcher: gate, prep and session kinds; the issue number sits between hyphens so 42 never matches 420. */
const issueLogRe = (issue: string): RegExp =>
  new RegExp(`^(?:gate-${issue}-[0-9]{8}-[0-9]{6}(?:-[0-9]+)?|sandcastle-prep-base-prep-${issue}|sandcastle-issue-${issue}-.+)\\.log$`);

/** ISO 字符串 → 毫秒，解析不出返回 null（观测数据，坏值按没有；trends.ts 复用）。 / ISO string → ms, null when unparseable (observational data, a bad value counts as absent; reused by trends.ts). */
export const parseIso = (at: string): number | null => {
  const t = Date.parse(at);
  return Number.isFinite(t) ? t : null;
};

/** yyyymmdd-HHMMSS → 本地时间毫秒（文件名写的是本地时间，gateTail 的 isoAt 同一解析）。 / yyyymmdd-HHMMSS → local-time ms (the file name carries local time, the same parse as gateTail's isoAt). */
const localStampMs = (day: string, time: string): number | null => {
  const y = Number(day.slice(0, 4)), mo = Number(day.slice(4, 6)), d = Number(day.slice(6, 8));
  const h = Number(time.slice(0, 2)), mi = Number(time.slice(2, 4)), s = Number(time.slice(4, 6));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  return new Date(y, mo - 1, d, h, mi, s).getTime();
};

/** 交付 ID 尾部 UTC 时间戳 → 毫秒（deliveryAgeMs 同一套切片与越界校验；trends.ts 复用）。 / A delivery id's trailing UTC timestamp → ms (deliveryAgeMs's same slicing and range checks; reused by trends.ts). */
export const deliveryStartMs = (delivery: string): number | null => {
  const ts = deliveryTimestamp(delivery);
  if (ts === undefined) return null;
  const part = (i: number, len: number): number => Number(ts.slice(i, i + len));
  const mo = part(4, 2), d = part(6, 2), h = part(8, 2), mi = part(10, 2), s = part(12, 2);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  return Date.UTC(part(0, 4), mo - 1, d, h, mi, s);
};

/** 装配前的段：run 只做 seq 同号的锚点（同一 run / 日志拆出的各段同号，#1178），装配时剥掉、不进响应。 / A segment before assembly: run only anchors the shared seq (segments split from one run / log share the number, #1178), stripped at assembly and never in the response. */
type RawSeg = Omit<Segment, "attempt"> & { run?: string };

/** 拆段（#1178 从 #1149 的 log-only 循环抽出，usage 收尾与 log-only 的会话共用）：按开工头逐次建段，起点
 * 各取开工时刻（有起点的段天然跳过起点链、不再被钳回交付开工）、终点到下一次开工；每段都在自己的认领窗里
 * 认领 interrupt / cancelled 事件——非末段的窗是 [本次开工, 下一次开工]，末段的窗是 [最后一个开工头,
 * 段终点 + 90 秒]（#1199：末段之后没再开工的中断以前被吞成在跑 / 完成）——找到就以事件 at 收尾、标
 * failed + interrupted（终点不取 durationMs——那是整个交付已跑时长，也不取下一次开工——那会把重启空档算进
 * 前一次），认领不上时非末段标 unknown（已结束、结果未知——多个头也可能是撞限额换档案或原地重试，前一次
 * 未必正常完成）、末段照旧 done。末段认领不上才取 tailEnd 终点；live 时进「进行中」候选（仅 log-only——
 * usage 收尾的会话已结束）；非首段标 resumed（同一会话恢复 / 重开）。
 * / Splits one session into attempts (#1178, extracted from #1149's log-only loop; shared by usage-closed and
 * log-only sessions): one segment per start header, each starting at its own start moment (a segment with a
 * start skips the start chain by itself and is never clamped back to the delivery's start), ending at the next
 * start; every attempt claims an interrupt / cancelled event inside its own window — a non-final attempt's
 * window is [this start, the next start], the final one's is [the last start, the segment end + 90s] (#1199:
 * an interrupt after the tail with no restart used to be swallowed into running / done) — found, the event's
 * at ends it, marked failed + interrupted (the end is not durationMs — that is the whole delivery's age — and
 * not the next start, which would bill the restart gap to the earlier attempt); unclaimed, a non-final attempt
 * reads unknown ("ended, result unknown" — several headers can also come from quota profile switches / in-place
 * retries, where the earlier attempt never finished normally) while the tail stays done. An unclaimed tail ends
 * at tailEnd and joins the running candidates when live (log-only only — a usage-closed session has ended);
 * every non-first segment is marked resumed (the same session resumed / reopened). */
type SplitSpec = {
  lane: Lane;
  run: string;
  starts: readonly number[];
  tailEnd: number;
  live: boolean;
  kind?: string;
  log?: string;
};
const splitAttempts = (segs: RawSeg[], liveCandidates: RawSeg[], events: FailureEvent[], spec: SplitSpec): void => {
  for (let i = 0; i < spec.starts.length; i++) {
    const start = spec.starts[i];
    const last = i === spec.starts.length - 1;
    const next = last ? spec.tailEnd : spec.starts[i + 1];
    const seg: RawSeg = {
      lane: spec.lane,
      start,
      end: next,
      status: last ? "done" : "unknown",
      approx: true,
      ...(spec.kind !== undefined ? { kind: spec.kind } : {}),
      ...(spec.log !== undefined ? { log: spec.log } : {}),
      run: spec.run,
      ...(i > 0 ? { resumed: true } : {}),
    };
    // 认领 interrupt / cancelled 事件的窗：非末段 [本次开工, 下一次开工]；末段 [最后一个开工头, 段终点 +
    // 90 秒]（#1199——末段之后没再开工的中断以前被吞成在跑 / 完成）。上界必须有：events 只按议题筛过、
    // 没按会话筛，不收紧会把之后别的会话的中断认领过来（fail-open 成已中断）。多条取最早的一条。
    // The window claiming an interrupt / cancelled event: a non-final attempt claims inside [this start,
    // the next start]; the final one inside [the last start, the segment end + 90s] (#1199 — an interrupt
    // after the tail with no restart used to be swallowed into running / done). The upper bound is a must:
    // events are filtered by issue only, not by session, and an unbounded window would claim a later
    // session's interrupt (fail-opening into "interrupted"). Several take the earliest.
    const claimEnd = last ? spec.tailEnd + GATE_MATCH_SLACK_MS : next;
    let end = next;
    let interrupted = false;
    for (const ev of events) {
      if (ev.phase !== "interrupt" || ev.class !== "cancelled") continue;
      const at = parseIso(ev.at);
      if (at === null || at < start || at > claimEnd) continue;
      if (!interrupted || at < end) {
        end = at;
        interrupted = true;
      }
    }
    if (interrupted) {
      seg.end = end;
      seg.status = "failed";
      seg.interrupted = true;
    } else if (last && spec.live) {
      liveCandidates.push(seg);
    }
    segs.push(seg);
  }
};

/**
 * 跨会话封顶（#1211，labors #3044）：events 只按议题筛过、没按会话筛，多个会话的认领窗可能同时罩住同一条
 * interrupt / cancelled——几个子步骤的终点都被拉到中断时刻、互相重叠（「实现 #1 显示 55 分、验收 #1 显示
 * 46 分」，泳道合计按段相加比整条时间线的跨度还长）。封顶：每个带起点的会话段（prep / 实现 / 审查，认领到
 * 中断的 failed 段和没认领到的 unknown 段都要封），终点取「自己的终点」与「别的会话在同泳道里落在
 * (自己起点, 自己终点) 开区间内最早的开工时刻」中较早的那个——中断时刻只留给真正被打断的最后一个子步骤。
 * 被封顶的段若原先认领了中断（终点即中断时刻），封完中断时刻已落在新区间之外，就去掉 interrupted、改标
 * unknown（结果未知，与没认领到中断的非末段同口径），不再画成「已中断」（#1211 评审）。
 * 只收严不放大：起点不动，严格不等号保证封完终点仍晚于起点，不会出现零长段或终点早于起点的倒挂段；每段
 * 独立取最小 qualifying 起点（条件只读别人的起点、自己的起止），单遍即收敛、与段序无关。同 run（同一会话）
 * 的起点不封自己——拆段窗口本就首尾相接；run 缺席（点段等，此处本就没有带起点的）不封——认不出会话就
 * 不动手，fail-closed。必须在「进行中」判定与起点链之前跑：候选排序与 anchors 用的才是封过的终点；链段
 * （无起点）不参与封顶，链出的起点又只取各段（已封的）终点，链完不会产生新的重叠。
 * Cross-session capping (#1211, labors #3044): events are filtered by issue only, never by session, so several
 * sessions' claim windows can swallow the same interrupt / cancelled — several sub-steps' ends all get pulled to
 * the interrupt moment and overlap ("implement #1 shows 55 minutes, verify #1 shows 46", and the lane's
 * per-segment sum outgrows the whole timeline's span). Capping: every session segment with a start (prep /
 * implement / review — both interrupt-claimed failed ones and unclaimed unknown ones) takes the earlier of its
 * own end and the earliest other session's start inside its own open interval (own start, own end) within the
 * same lane — the interrupt moment stays with the last sub-step the interrupt truly broke. A capped segment that
 * had claimed an interrupt (its end was the interrupt moment) now has that moment outside its new span, so it
 * drops interrupted and reads unknown (result unknown, like an unclaimed non-final attempt) instead of drawing
 * as "interrupted" (#1211 review). Shrinking only:
 * starts never move, and the strict inequalities guarantee a capped end stays later than its start — no
 * zero-length span and no end-before-start inversion; each segment independently takes its smallest qualifying
 * start (the condition reads only others' starts and its own span), so one pass converges regardless of order.
 * Starts of the same run (one session) never cap their own — split windows already meet end to start; segments
 * without a run (point segments and friends, none with a start here) never cap — an unrecognized session stays
 * untouched, fail-closed. It must run before the running marks and the start chain: candidate sorting and the
 * anchors then read the capped ends; chain segments (no start) take no part, and the chain only reuses segment
 * ends (already capped), so chaining cannot produce a fresh overlap.
 */
const capOverlaps = (segs: RawSeg[]): void => {
  const starts: { lane: Lane; run: string | undefined; at: number }[] = [];
  for (const s of segs) if (s.start !== undefined) starts.push({ lane: s.lane, run: s.run, at: s.start });
  for (const s of segs) {
    if (s.start === undefined || s.end === undefined) continue;
    // 认领到中断的段终点就是中断事件的时刻（splitAttempts 以事件时刻收尾），先记下来。 / An
    // interrupt-claimed segment ends exactly at the interrupt event's moment (splitAttempts ends it there), so
    // note it first.
    const claimedAt = s.end;
    for (const o of starts) {
      if (o.lane !== s.lane || o.run === s.run) continue;
      if (o.at > s.start && o.at < s.end) s.end = o.at;
    }
    // 封顶改了终点、原先认领的中断时刻已落在新区间 [start, end] 之外：中断不属于这段，去掉 interrupted、改标
    // unknown（结果未知，与没认领到中断的非末段同口径）——中断时刻只封最后一个子步骤（议题决定 1）。 / The cap
    // moved the end and the claimed interrupt moment now lies outside the new span [start, end]: the interrupt
    // is not this segment's, so interrupted is dropped and it reads unknown (result unknown, like an unclaimed
    // non-final attempt) — the interrupt moment only caps the last sub-step (the issue's decision 1).
    if (s.interrupted === true && claimedAt > s.end) {
      delete s.interrupted;
      s.status = "unknown";
    }
  }
};

/** 区间并集总时长（#1211）：按起点排序、合并重叠、求长度和——重叠只计一次。按段相加会把互相重叠的子步骤
 * 重复计时，泳道合计就超过整条时间线的跨度（labors #3044 的「实现合计 4 小时 44 分 > 总跨度 3 小时 21 分」）。
 * Total of the intervals' union (#1211): sorted by start, overlaps merged, lengths summed — an overlap bills
 * once. Per-segment addition double-bills overlapping sub-steps, so a lane's total outgrew the whole timeline's
 * span (labors #3044's "implement total 4h44m > the 3h21m span"). */
const unionMs = (spans: readonly (readonly [number, number])[]): number => {
  let total = 0;
  let lo = 0;
  let hi = 0;
  let open = false;
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    if (open && a <= hi) {
      if (b > hi) hi = b;
    } else {
      if (open) total += hi - lo;
      lo = a;
      hi = b;
      open = true;
    }
  }
  return open ? total + (hi - lo) : total;
};

/**
 * 纯函数：把观测数据划分成七条泳道的段（见模块头注释的口径）。
 * Pure function: partitions the observational data into the seven lanes' segments (rules in the module header).
 */
export function timelineFor(input: TimelineInput, now: number): Timeline {
  const segs: RawSeg[] = [];

  // 交付侧：各交付的开工时间（升序，#1150 起点钳制要按段找所属交付）、是否开过 PR（或已合并）、还没结束的
  // 交付落在哪些泳道。
  // The delivery side: each delivery's start (ascending; the #1150 start clamp looks up a segment's owning
  // delivery), whether a PR ever opened (or a merge landed), and which lanes the not-yet-ended deliveries sit in.
  const deliveryStarts: number[] = [];
  for (const d of input.deliveries) {
    const t = deliveryStartMs(d.delivery);
    if (t !== null) deliveryStarts.push(t);
  }
  deliveryStarts.sort((a, b) => a - b);
  const opened = input.deliveries.some((d) => d.pr) || input.merges.length > 0;
  const liveLanes = new Set<Lane>();
  for (const d of input.deliveries) {
    if (d.phase === "ended") continue;
    const lane = LANE_OF_PHASE.get(d.phase);
    if (lane !== undefined) liveLanes.add(lane);
  }

  // usage 按会话名分组：终点取同一会话最大的 at（run 字段就是日志文件名里的会话名）。解析不出的 at、
  // 不落会话泳道的 phase 跳过。
  // Usage grouped by session name: the end is the largest at within one session (the run field is the session
  // name inside the log file name). Unparseable ats and phases outside the session lanes are skipped.
  const runs = new Map<string, { lane: Lane; end: number; kind?: string }>();
  for (const u of input.usage) {
    const lane = SESSION_PHASE_LANE.get(u.phase);
    if (lane === undefined) continue;
    const end = parseIso(u.at);
    if (end === null) continue;
    const prev = runs.get(u.run);
    if (prev === undefined || end >= prev.end) runs.set(u.run, { lane, end, kind: runPrefix(u.run) ?? undefined });
  }

  // 日志侧：每个会话 / prep 日志认一个 run 名（gate 日志单独按文件名解析出起止）；run 名对上 usage 就用
  // usage 的终点（准），没有才取 mtime——mtime 还在被写 = 会话还活着。
  // The log side: every session / prep log claims a run name (gate logs parse their span from the file name
  // alone); a run matched in usage takes usage's end (exact), otherwise its mtime — an mtime still being
  // written means the session is alive.
  type GateAgg = { start: number; end: number; log: string };
  const gateAggs: GateAgg[] = [];
  const logRuns = new Map<string, { mtimeMs: number; log: string; runStarts?: number[] }>();
  for (const f of input.logs) {
    const gm = GATE_LOG_RE.exec(f.name);
    if (gm !== null) {
      const start = localStampMs(gm[1], gm[2]);
      if (start !== null) gateAggs.push({ start, end: Math.max(start, f.mtimeMs), log: f.name });
      continue;
    }
    const rm = RUN_LOG_RE.exec(f.name);
    if (rm !== null && !logRuns.has(rm[1] ?? rm[2])) logRuns.set(rm[1] ?? rm[2], { mtimeMs: f.mtimeMs, log: f.name, runStarts: f.runStarts });
  }

  // 会话段（一律 approx）：日志带合法开工头时也按次拆段（#1178——usage 只观测「终点」，拆段靠日志里的
  // 开工头与中断事件；#3032 一次实现中断几小时后恢复、恢复后写了 usage，以前整段起点链到交付开工，空档
  // 全被算进实现）。开工头按 usage 终点分成前后两组（#1199）：之前的照旧切段、末段终点取 usage 的 at
  // （不是 mtime）、不进「进行中」候选（会话已结束）；之后的说明会话在 usage 之后又开了工（写 usage 时
  // 收过尾、之后被中断或换控制器重开、还没写新的 usage）——另起恢复段按 log-only 的规则处理：在跑，或
  // 按 #1149 判「结果未知」（交付不在这个泳道时末段判「结果未知」而不是「完成」——恢复段的结局没有
  // usage 背书），绝不硬标在跑；各段标 resumed，同一 run 所以 seq 与前面相同。只有开工头整组校验不过
  // （不严格递增、晚于 mtime + 90 秒）才整组作废、退回单段起点链（不画倒挂段）。没有头的照旧一段、走
  // 起点链。
  // Session segments (always approx): logs with valid start headers split per attempt too (#1178 — usage only
  // observes the end, splitting leans on the log's headers and interrupt events; #3032's implement run was
  // interrupted for hours before resuming and writing usage, and the whole span used to chain to the delivery's
  // start, billing the gap to the lane). The start headers split into a before and an after group around the
  // usage end (#1199): the before group keeps splitting as before, its tail ending at usage's at (not the
  // mtime) and never joining the running candidates (the session has ended); starts after it mean the session
  // started again past its usage row (it had closed when usage was written, was interrupted or reopened under a
  // new controller, and no new usage row exists yet) — a separate resumed group follows the log-only rules:
  // running, or #1149's "result unknown" (with the delivery outside the lane the tail reads unknown, not done —
  // the resumed attempt's outcome has no usage behind it), never a forced running mark; every segment of the
  // group is marked resumed and shares the earlier seq (one run). Only headers failing the whole-group
  // validation (not strictly increasing, later than mtime + 90s) void the whole group back to one chain segment
  // (never a start-after-end one). Without headers, one chain segment as before.
  const liveCandidates: RawSeg[] = [];
  for (const [run, agg] of runs) {
    const lr = logRuns.get(run);
    const starts = lr?.runStarts;
    if (lr !== undefined && starts !== undefined && validRunStarts(starts, lr.mtimeMs)) {
      const before = starts.filter((t) => t <= agg.end);
      const after = starts.filter((t) => t > agg.end);
      if (before.length > 0) {
        splitAttempts(segs, liveCandidates, input.events, {
          lane: agg.lane,
          run,
          starts: before,
          tailEnd: agg.end,
          live: false,
          ...(agg.kind !== undefined ? { kind: agg.kind } : {}),
          log: lr.log,
        });
      }
      if (after.length > 0) {
        // usage 之后再开工的恢复段：每一段都标 resumed（splitAttempts 只给非首段标，这里的每段都是恢复）。
        // / The resumed group starting after usage: every segment is marked resumed (splitAttempts only
        // marks non-first ones, but here every one is a resume).
        const from = segs.length;
        splitAttempts(segs, liveCandidates, input.events, {
          lane: agg.lane,
          run,
          starts: after,
          tailEnd: lr.mtimeMs,
          live: true,
          ...(agg.kind !== undefined ? { kind: agg.kind } : {}),
          log: lr.log,
        });
        for (let i = from; i < segs.length; i++) segs[i].resumed = true;
        // 交付不在这个泳道时末段不许留「完成」：恢复段的结局没有 usage 背书，判「结果未知」（#1149）。
        // 在跑由后面「进行中」收尾给，它只动 done 的段，这里不能抢先改。
        // / With the delivery outside the lane the tail must not keep "done": the resumed attempt's outcome
        // has no usage behind it, so it reads "result unknown" (#1149). Running comes from the later
        // "in progress" wrap-up, which only touches done segments — it must not be pre-empted here.
        if (!liveLanes.has(agg.lane)) {
          const tail = segs[segs.length - 1];
          if (tail.status === "done") tail.status = "unknown";
        }
      }
      if (before.length > 0) continue;
    }
    segs.push({ lane: agg.lane, end: agg.end, status: "done", approx: true, ...(lr?.log !== undefined ? { log: lr.log } : {}), ...(agg.kind !== undefined ? { kind: agg.kind } : {}), run });
  }
  // log-only 的会话段：泳道从 run 名前缀认。日志带合法的 `Run started` 头时按次拆段（#1149，#1178 起拆段
  // 循环抽成 splitAttempts 与 usage 收尾的会话共用）：每段起点直接取各自的开工时刻——上一段终点到第一次开工
  // 之间的排队等待不进任何泳道、时间线留白（设了 start 的段天然跳过起点链）；中断的尝试认领 interrupt /
  // cancelled 事件、末段终点照旧 mtime（还在被写 = 会话还活着）、只有它进「进行中」候选。没有头的老日志照旧
  // 一段、不设起点、走起点链。
  // Log-only session segments: the lane comes from the run-name prefix. With valid `Run started` headers the
  // log splits per attempt (#1149; #1178 extracts the loop into splitAttempts, shared with usage-closed
  // sessions): each segment starting at its own start time — queueing between the previous
  // segment's end and the first start enters no lane and stays blank on the timeline (a segment with a start
  // skips the start chain by itself); interrupted attempts claim an interrupt / cancelled event, and the last
  // segment keeps the mtime end (still being written = alive) as the only running candidate. Old logs without
  // headers keep one segment with no start on the start chain.
  for (const [run, agg] of logRuns) {
    if (runs.has(run)) continue;
    const prefix = runPrefix(run);
    const lane = prefix === null ? undefined : RUN_PREFIX_LANE.get(prefix);
    if (prefix === null || lane === undefined) continue;
    const kind = prefix;
    const starts = agg.runStarts !== undefined && validRunStarts(agg.runStarts, agg.mtimeMs) ? agg.runStarts : undefined;
    if (starts === undefined) {
      const seg: RawSeg = { lane, end: agg.mtimeMs, status: "done", approx: true, log: agg.log, kind, run };
      segs.push(seg);
      liveCandidates.push(seg);
      continue;
    }
    splitAttempts(segs, liveCandidates, input.events, { lane, run, starts, tailEnd: agg.mtimeMs, live: true, kind, log: agg.log });
  }

  // 跨会话封顶（#1211）：usage 收尾拆出的与 log-only 拆出的会话段到这里都齐了，带起点的互相封——别的会话
  // 在同泳道里落进自己区间的最早开工时刻收早段，中断时刻只留给最后一个子步骤。放在「进行中」判定与起点链
  // 之前：候选排序与 anchors 用的才是封过的终点（详见 capOverlaps 的注释）。
  // / Cross-session capping (#1211): the usage-closed splits and the log-only ones are all in by here, and
  // started segments cap each other — the earliest other session's start inside one's own span ends it earlier,
  // and the interrupt moment stays with the last sub-step. It runs before the running marks and the start chain so
  // candidate sorting and the anchors read the capped ends (details on capOverlaps).
  capOverlaps(segs);

  // 门槛段（精确，log-only）：全部先按 done 画，gate 失败认领时间窗内最近的门槛段把它标 failed（不另立段，
  // 同一段被多条失败认领也只标一次——旧版 push 两段等于重复计次），没认领上的才独立画（gate 失败的
  // durationMs 是门槛自己的时长，decided 评论定案）。等人类事件（isAwaitingHuman）认领或独立画都标
  // awaiting 而不是 failed（#1187，见下）。
  // Gate segments (exact, log-only): all drawn done first, then a gate failure claims the nearest gate segment
  // inside its window and marks it failed (no extra segment; many failures on one segment still mark it once —
  // the old code pushed two segments and counted twice), only unclaimed ones draw standalone (a gate failure's
  // durationMs is the gate's own duration, per the decided comment). An awaiting-a-human event (isAwaitingHuman)
  // marks awaiting rather than failed, claimed or standalone (#1187, see below).
  const gateSegOf = new Map<GateAgg, RawSeg>();
  for (const g of gateAggs) {
    const seg: RawSeg = { lane: "gate", start: g.start, end: g.end, status: "done", log: g.log };
    gateSegOf.set(g, seg);
    segs.push(seg);
    liveCandidates.push(seg);
  }
  for (const ev of input.events) {
    if (ev.phase !== "gate") continue;
    const at = parseIso(ev.at);
    if (at === null) continue;
    // 等人类事件（isAwaitingHuman，#1187）是中性的等人：标 awaiting 而不是 failed；已经是 failed 的段
    // 不被 awaiting 降级，后面的真失败照旧覆盖 awaiting。 / An awaiting-a-human event (isAwaitingHuman) is a neutral
    // wait (#1187): marked awaiting rather than failed; an already failed segment is never downgraded to awaiting,
    // and a later real failure still overrides awaiting.
    const st = isAwaitingHuman(ev) ? "awaiting" : "failed";
    const hit = gateAggs
      .filter((g) => at >= g.start - GATE_MATCH_SLACK_MS && at <= g.end + GATE_MATCH_SLACK_MS)
      .sort((a, b) => b.end - a.end)[0];
    if (hit === undefined) {
      const dur = ev.durationMs;
      const start = typeof dur === "number" && Number.isFinite(dur) && dur > 0 ? at - dur : undefined;
      segs.push({ lane: "gate", start: start !== undefined && start < at ? start : undefined, end: at, status: st });
    } else {
      const seg = gateSegOf.get(hit);
      if (seg !== undefined && seg.status !== "failed") seg.status = st;
    }
  }

  // 开 PR = 最后一次门槛结束（点，近似）；有 PR 开过才画。PR 验收从开 PR 到合并（done）或到 now
  // （没合并且交付还在 = running）；结束了但没合并不画（不猜）。
  // Open PR = the last gate's end (a point, approximate); drawn only once a PR opened. PR acceptance runs from
  // the PR opening to the merge (done) or to now (unmerged with the delivery alive = running); ended without a
  // merge draws nothing (no guessing).
  let prOpen: number | null = null;
  for (const g of gateAggs) if (prOpen === null || g.end > prOpen) prOpen = g.end;
  if (opened && prOpen !== null) {
    segs.push({ lane: "pr", end: prOpen, status: "done", approx: true });
    const mergeAt = lastMergeAt(input.merges);
    if (mergeAt !== null && mergeAt >= prOpen) {
      segs.push({ lane: "accept", start: prOpen, end: mergeAt, status: "done", approx: true });
    } else if (mergeAt === null && liveLanes.has("accept")) {
      segs.push({ lane: "accept", start: prOpen, end: now, status: "running", approx: true });
    }
  }

  // 合并：merges.jsonl 的 at，点段，精确（多条取最后一次）。
  // Merge: merges.jsonl's at, a point, exact (the last one of many).
  for (const t of mergeAts(input.merges)) segs.push({ lane: "merge", end: t, status: "done" });

  // 「进行中」：交付还停在该泳道时，该泳道最新一段标 running（失败标记优先，所以只动 done 的段）。
  // 只考虑 log-only 的段——usage 收尾的会话已经结束（#1199 起的例外：usage 之后又开工的恢复段按 log-only
  // 规则处理、也进候选），哪怕交付正要重进这一泳道也不该把 usage 收尾的段标成在跑。
  // 门槛泳道被标 running 的段终点改取当前时刻（#1216）：门槛日志 mtime 只在门槛命令输出时更新，
  // tsc、vitest 这类长时间无输出的阶段 mtime 停着，在跑段照旧画成停在 mtime、耗时显示 0 秒级别；
  // 失败 / awaiting 的门槛段不延长（终点是事件时刻，真实）。开 PR 点在前面按门槛聚合的终点取最大值，
  // 已经算完，这里的延长不影响它（已开 PR 的交付不会把开 PR 点拖到 now）。
  // "Running": with the delivery still sitting in the lane, that lane's newest segment is running (a failure
  // mark wins, so only done segments move). Only log-only segments qualify — a usage-closed session has ended
  // (the #1199 exception: a resumed group starting after usage follows the log-only rules and joins the
  // candidates too), and even if the delivery is about to re-enter this lane its usage-closed segment never
  // reads running. A gate-lane segment marked running moves its end to the current moment (#1216): a gate log's
  // mtime only moves when the gate command prints, and long quiet stages (tsc, vitest) leave it stale — the
  // running segment used to stop at the mtime with a 0-second duration. Failed / awaiting gate segments don't
  // extend (their end is the event's moment, real). The PR-open point took its maximum over the gate
  // aggregations' ends earlier, so this extension never reaches it (an opened-PR delivery doesn't drag the
  // PR-open point to now).
  for (const s of liveCandidates) {
    if (s.status !== "done" || !liveLanes.has(s.lane)) continue;
    const newest = segs
      .filter((x) => x.lane === s.lane && x.status !== "failed" && x.status !== "awaiting")
      .sort((a, b) => (b.end ?? 0) - (a.end ?? 0))[0];
    if (newest === s) {
      s.status = "running";
      if (s.lane === "gate") s.end = Math.max(s.end ?? 0, now);
    }
  }

  // 起点链：会话段的起点 = 全部段终点里严格早于自己终点最近的那个，第一段退到所属交付开工时间，再取不到
  // 就画成点。所属交付是开工时间不晚于这段终点的最晚交付（#1150）：链出的起点早于它时钳到交付开工——
  // 交付开工前的排队等待不算进实现（#3073 的实现第 1 段曾被算进 2 小时 44 分排队）；钳制只在交付开工早于
  // 段终点时发生，段终点恰好等于交付开工时照旧链、不压成 0 时长的点（#1168）；链不出起点时退到所属
  // 交付开工（同样要求早于段终点）。段终点早于所有交付开工时没有所属交付，照旧链、不钳。失败点不当
  // anchor（否则后一段会链到失败时刻而不是真实会话边界）：标了 failed 且没有起点的段不进 anchors；
  // awaiting 的点段（#1187）同样不当 anchor、不链起点。
  // 链在标记 running 之后、失败认领之前做，终点已经齐了。
  // The start chain: a session segment's start = the nearest segment end strictly before its own end, the first
  // falls back to its owning delivery's start, and with neither it draws as a point. The owning delivery is the
  // latest one whose start is no later than the segment's end (#1150): a chained start earlier than it clamps to
  // the delivery's start — queueing before the delivery started is not billed to the lane (#3073's first
  // implement segment used to swallow 2h44m of queueing); clamping only happens when the delivery started
  // strictly before the segment's end — a segment ending right at the delivery's start keeps the chain's result
  // instead of collapsing into a 0-duration point (#1168); without a chained start the owning delivery's start is
  // the fallback (again only when earlier than the segment's end). A segment ending before every delivery started
  // has no owning delivery, keeps the chain's result and never clamps. Failure points don't anchor (the next
  // segment would chain to the failure moment instead of a real session boundary): segments marked failed with no
  // start stay out of the anchors, and so do awaiting points (#1187), which never take a chained start either.
  // The chain runs after the running marks and before failure claiming, when
  // every end is in place.
  const anchors = segs
    .filter((s) => !((s.status === "failed" || s.status === "awaiting") && s.start === undefined))
    .map((s) => s.end)
    .filter((t): t is number => t !== undefined);
  for (const s of segs) {
    if (s.lane === "gate" || s.lane === "pr" || s.lane === "accept" || s.lane === "merge") continue;
    if (s.start !== undefined || s.status === "failed" || s.status === "awaiting") continue;
    let start: number | null = null;
    for (const a of anchors) if (a < (s.end ?? 0) && (start === null || a > start)) start = a;
    let own: number | null = null;
    for (const t of deliveryStarts) {
      if (t > (s.end ?? 0)) break;
      own = t;
    }
    if (own !== null) {
      // 钳制只在交付开工早于段终点时发生：终点恰好等于交付开工的段照旧链、不压成 0 时长的点（#1168）。
      // / Clamping only fires when the delivery started strictly before the segment's end: a segment ending
      // right at the delivery's start keeps the chain's result instead of collapsing into a 0-duration point
      // (#1168).
      if (start !== null && start < own && own < (s.end ?? 0)) start = own;
      if (start === null && own < (s.end ?? 0)) start = own;
    }
    if (start !== null) s.start = start;
  }

  // 其余失败（#1046 验收标准 1）：落在某次会话时间窗内（终点容差同门槛）的认领那段、把它标 failed——
  // 不另立段、不重复计次，同一段被多条失败认领也只标一次；认领不上的才独立画成 at 处的点段（不猜长度；
  // 不落泳道的 phase——schedule / start / resume / interrupt——不画）。链之后认领：会话段已有起点，窗口完整。
  // 多段候选取终点最早的：起点链让后一段的 start 等于前一段的 end，两窗在 [前段.end, 前段.end + 容差] 重叠，
  // 失败一般在会话结束几秒后才写入，正落在这截里，应归刚结束的那次会话而不是下一次。等人类事件
  // （isAwaitingHuman）认领或点段都标 awaiting（#1187）；认领已有段时只有不是 failed 才改（failed 优先，running /
  // done 被覆盖成 awaiting），后面来的真失败照旧覆盖成 failed。
  // Other failures (#1046 acceptance 1): one landing inside a session's window (the same end slack as gates)
  // claims that segment and marks it failed — no extra segment, no double counting, many failures on one
  // segment still mark it once; only unclaimed ones draw standalone as a point at at (no length guessing;
  // phases without a lane — schedule / start / resume / interrupt — draw nothing). An awaiting-a-human event
  // (isAwaitingHuman) marks awaiting, claimed or standalone (#1187); an existing segment is only overwritten while not failed
  // (failed wins, running / done yield to awaiting), and a later real failure still overrides to failed.
  // Claiming runs after the
  // chain: session segments have their starts by then, so their windows are complete. Among several candidates
  // the earliest end wins: the chain makes a later segment's start equal the earlier one's end, so the windows
  // overlap on [earlier.end, earlier.end + slack], and a failure written seconds after a session ends lands
  // there — it belongs to the session that just ended, not the next one.
  for (const ev of input.events) {
    if (ev.phase === "gate") continue;
    const lane = LANE_OF_PHASE.get(ev.phase);
    if (lane === undefined) continue;
    const at = parseIso(ev.at);
    if (at === null) continue;
    const st = isAwaitingHuman(ev) ? "awaiting" : "failed";
    const hit = segs
      .filter((s) => s.lane === lane && s.start !== undefined && s.end !== undefined && at >= s.start && at <= s.end + GATE_MATCH_SLACK_MS)
      .sort((a, b) => (a.end ?? 0) - (b.end ?? 0))[0];
    if (hit === undefined) segs.push({ lane, end: at, status: st, approx: true });
    else if (hit.status !== "failed") hit.status = st;
  }

  // 装配：段按终点从旧到新排、attempt 从 1 起、最新在前；totalMs 按有起止段的区间并集合计——重叠只计
  // 一次，不再按段相加（#1211，相加会把互相重叠的子步骤重复计时、合计超过总跨度）。实现 / 验收 / 修改三种
  // kind 在泳道内按「同一种类 + 同一会话」从终点从旧到新从 1 编号写进 seq（#1150 编号、#1178 改按会话）：
  // 同一 run / 日志拆出的各段同号——恢复不 +1，不同会话才 +1；修复（fix）的 run 名恒为 fix-<id>、不带
  // 会话号，按 run 名合并会把每次修复都撞成同一个号——改按泳道内时间顺序各自编号，只有前一个修复段
  // 被中断（interrupted）后接着做的段沿用它的号，其余开工头都是新的一次修复（#1211 代拍板选项 A，评审改口径：
  // 同一 fix-<id> 日志里第二次起的修复也标 resumed，resumed 判不出恢复）。attempt 照旧按泳道递增（日志
  // 展开按 lane+attempt 找段）。不取 run 名里的数字：revise-<id>-v1（验收后修改）和 revise-<id>-1（审查后
  // 修改）会撞号。run 只做编号锚点，装配时剥掉、不进响应。
  // Assembly: segments sorted oldest to newest by end, attempts from 1, newest first; totalMs sums the interval
  // union of the spans — an overlap bills once, no longer plain addition (#1211: addition double-bills
  // overlapping sub-steps and the total outgrew the span). The implement / verify / revise kinds number from 1
  // per "kind + session", oldest to newest by end, into seq (#1150 numbering, #1178 re-keys it to the session):
  // segments split from one run / log share the number — resuming never +1, only a different session does; fix's
  // run name is always fix-<id> with no session serial, so merging by run name would stamp every fix with the
  // same number — it numbers per segment within the lane instead, and only a segment picking up after an
  // interrupted fix segment inherits its number, every other header being a new fix (#1211's delegated option A,
  // rule revised in review: later fixes in the one fix-<id> log are marked resumed too, so resumed cannot tell). attempt stays per-lane
  // as before (log expansion finds a segment by lane+attempt). Never the digits inside the run name:
  // revise-<id>-v1 (post-acceptance revise) and revise-<id>-1 (post-review revise) would collide. run only
  // anchors the numbering and is stripped here, never in the response.
  return {
    lanes: LANES.map((lane) => {
      const inLane = segs
        .filter((s) => s.lane === lane)
        .sort((a, b) => (a.end ?? 0) - (b.end ?? 0) || (a.start ?? 0) - (b.start ?? 0));
      const seqs = new Map<string, number>();
      const runSeq = new Map<string, number>();
      let fixSeq = 0;
      let fixRun: string | undefined;
      let fixPrevInterrupted = false;
      const withAttempt = inLane.map((s, i) => {
        const kind = s.kind;
        let seq: number | undefined;
        let freshFix = false;
        if (kind !== undefined && KIND_SEQ.has(kind)) {
          if (kind === "fix") {
            // 修复段：按段各自编号（run 名恒为 fix-<id>，同一议题每次修复都写进同一个日志、第二次起都是同一
            // run 里多出来的开工头、拆段时标 resumed——resumed 判不出「是不是恢复」）；只有前一个修复段被中断
            // （interrupted）、本段又是同一会话拆出的后续段时才算恢复、沿用它的号，前一段是 done / unknown 的
            // 开工头都是新的一次修复、号加 1。 / Fix segments: one number per segment (the run name is always
            // fix-<id>, so every fix of an issue writes the same log and each later fix is one more start header
            // in that run, split off as resumed — resumed cannot tell a resume apart); only when the previous fix
            // segment was interrupted and this one is a later split of the same session does it count as a resume
            // and inherit that number; a header after a done / unknown fix segment is a new fix, number + 1.
            const resume = s.resumed === true && fixSeq > 0 && s.run === fixRun && fixPrevInterrupted;
            if (resume) seq = fixSeq;
            else {
              fixSeq += 1;
              seq = fixSeq;
              fixRun = s.run;
            }
            fixPrevInterrupted = s.interrupted === true;
            // 新的一次修复不是恢复：同一 fix-<id> 日志拆段时标上的 resumed 去掉，页面不再拼「（恢复）」。 /
            // A new fix is not a resume: the resumed mark from splitting the one fix-<id> log is dropped, so the
            // page no longer appends " (resumed)".
            if (!resume) freshFix = true;
          } else {
            const key = s.run ?? `#${i}`;
            const known = runSeq.get(key);
            if (known !== undefined) seq = known;
            else {
              seq = (seqs.get(kind) ?? 0) + 1;
              seqs.set(kind, seq);
              runSeq.set(key, seq);
            }
          }
        }
        const { run: _run, ...rest } = s;
        const base = freshFix ? (({ resumed: _resumed, ...r }) => r)(rest) : rest;
        return { ...base, lane, attempt: i + 1, ...(seq !== undefined ? { seq } : {}) };
      });
      // 并集合计（#1211）：终点早于起点的段按零长处理（不该出现，防御钳一次），不进负数。 / Union total
      // (#1211): a segment ending before its start counts as zero length (shouldn't exist; clamped defensively,
      // never a negative).
      const spans: (readonly [number, number])[] = [];
      for (const s of withAttempt) if (s.start !== undefined && s.end !== undefined) spans.push([s.start, Math.max(s.start, s.end)]);
      const totalMs = unionMs(spans);
      return { lane, segments: withAttempt.reverse(), totalMs, count: withAttempt.length };
    }),
  };
}

/** merges.jsonl 里能解析的 at 升序排列。 / The parseable ats from merges.jsonl, ascending. */
const mergeAts = (merges: MergeRecord[]): number[] =>
  merges.map((m) => parseIso(m.at)).filter((t): t is number => t !== null).sort((a, b) => a - b);
/** 最后一次合并的时刻，没有返回 null。 / The last merge's moment, null when none. */
const lastMergeAt = (merges: MergeRecord[]): number | null => {
  const ts = mergeAts(merges);
  return ts.length > 0 ? ts[ts.length - 1] : null;
};

/** 七条全空的泳道（读盘意外、接口兜底回 200 用）。 / Seven all-empty lanes (for the 200 fallback when disk reads throw). */
export function emptyTimeline(): Timeline {
  return { lanes: LANES.map((lane) => ({ lane, segments: [], totalMs: 0, count: 0 })) };
}

const isStr = (v: unknown): v is string => typeof v === "string";

/** usage.jsonl 本行校验：at / issue / phase / run 都是字符串才算（观测数据，坏行按没有）。 / Per-line validation for usage.jsonl: at / issue / phase / run must all be strings (observational data, a broken line counts as absent). */
const isUsageRow = (v: unknown): v is TimelineUsageRow & { issue: string } => {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return isStr(r.at) && isStr(r.issue) && isStr(r.phase) && isStr(r.run);
};

/** merges.jsonl 本行校验（readMerges 的本地抄写，metrics.ts 不导出它）。 / Per-line validation for merges.jsonl (a local copy of readMerges; metrics.ts keeps it unexported). */
const isMergeRow = (v: unknown): v is MergeRecord => {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return isStr(r.issue) && isStr(r.pr) && isStr(r.at);
};

/** 逐行读 JSONL：文件缺失、读不了都返回空；超过 `maxBytes` 时只读末尾、丢半行（#1046，events.jsonl 同一口径），不再按「没有」——追加写的观测文件最新的在尾部，超限丢头部也不该丢时间线要的最新行。守卫通过才收，泛型把窄类型带给调用方。trends.ts 读 console-actions.jsonl（#1033）也用它，不另抄一份。 / Line-by-line JSONL reader: a missing or unreadable file gives an empty list; over `maxBytes` only the tail is read with the half line dropped (#1046, the same rule as events.jsonl) instead of counting as "none" — append-only observation files keep their newest lines at the tail, and hitting the cap must not throw those away with the head. Rows pass the guard before joining; the generic hands the narrowed type to the caller. trends.ts reuses it for console-actions.jsonl (#1033) instead of copying. */
export const readJsonl = <T>(path: string, check: (v: unknown) => v is T, maxBytes: number = MAX_BYTES): T[] => {
  let lines: string[];
  try {
    lines = readLinesCapped(path, maxBytes);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of lines) {
    const s = line.trim();
    if (s === "") continue;
    try {
      const v: unknown = JSON.parse(s);
      if (check(v)) out.push(v);
    } catch {
      // 坏行跳过。 / Skip a broken line.
    }
  }
  return out;
};

/**
 * 从 run 日志内容抽各次 `Run started` 的时刻（UTC 毫秒、从旧到新；#1149）：只认整行锚定的头（行内伪造的
 * 不认），坏 ISO 的丢掉；剩下的必须通过整组校验（严格递增、不晚于 mtime + 90 秒），任一不满足整组不给
 * （退回起点链，不 fail-open）。超限只读尾部——尾部里最后一个头仍然正确，早期尝试丢掉可以接受。符号链接
 * 等非普通文件不读内容（只留名字和 mtime）。
 * Extracts each `Run started` moment from a run log's content (UTC ms, oldest to newest; #1149): only whole-line
 * anchored headers count (inline forgeries never match), bad ISOs drop; the survivors must pass the whole-group
 * validation (strictly increasing, no later than mtime + 90s) or the whole group is withheld (back to the start
 * chain, no fail-open). Over the cap only the tail is read — the last header in the tail stays correct, dropping
 * early attempts is acceptable. Non-regular files like symlinks never get their content read (name and mtime only).
 */
const readRunStarts = (path: string, mtimeMs: number, maxBytes: number): number[] | undefined => {
  let lines: string[];
  try {
    if (!lstatSync(path).isFile()) return undefined;
    lines = readLinesCapped(path, maxBytes);
  } catch {
    return undefined;
  }
  const starts: number[] = [];
  for (const line of lines) {
    const m = RUN_STARTED_RE.exec(line);
    if (m === null) continue;
    const at = parseIso(m[1]);
    if (at === null) continue;
    starts.push(at);
  }
  return starts.length > 0 && validRunStarts(starts, mtimeMs) ? starts : undefined;
};

/**
 * 本议题的日志文件名（名字里带议题号才认；stat 不了的跳过），log 名先剥控制字符、再脱敏、最后按码点截断到
 * 120（固定顺序见 redact.ts 的 sanitizeText，和 gateTail 同序：先截再脱敏时，跨在截断处的半截秘密值匹配
 * 不上、会漏出去）。run 日志（会话 / prep，不是门槛）再读一次内容抽 `Run started` 时刻（#1149，读失败不给）。
 * This issue's log file names (only names carrying the issue number; ones that can't be statted are skipped), each
 * name stripped of control characters first, redacted second, clipped by code point to 120 last (the fixed order in
 * redact.ts's sanitizeText, gateTail's order: clipping first would leave half a secret straddling the cut, which no
 * longer matches and leaks). Run logs (session / prep, not gates) get a second content read for their `Run
 * started` moments (#1149, withheld on read failure).
 */
const readIssueLogs = (root: string, issue: string, redact: (s: string) => string, maxBytes: number): { name: string; mtimeMs: number; runStarts?: number[] }[] => {
  let names: string[];
  try {
    names = readdirSync(join(root, ".sandcastle/logs")).filter((n) => issueLogRe(issue).test(n));
  } catch {
    return [];
  }
  const out: { name: string; mtimeMs: number; runStarts?: number[] }[] = [];
  for (const name of names) {
    try {
      const path = join(root, ".sandcastle/logs", name);
      const mtimeMs = statSync(path).mtimeMs;
      const runStarts = RUN_LOG_RE.test(name) ? readRunStarts(path, mtimeMs, maxBytes) : undefined;
      out.push({ name: clipText(redact(sanitizeText(name)), 120), mtimeMs, ...(runStarts !== undefined ? { runStarts } : {}) });
    } catch {
      // stat 不了（刚被清掉）跳过。 / Skip one that can't be statted (pruned just now).
    }
  }
  return out;
};

/**
 * 从盘上收时间线的输入：交付历史、本议题失败事件、本议题 usage 行、本议题合并记录、本议题日志。
 * 议题号不合规（只该是 1–9 位数字）直接回空：上游 decodeIssueNumber 会拦，这里防御再拦一道。
 * redact（可选，server 传控制台脱敏）在序列化前逐个处理日志名；序列化后整串再过一遍兜底由调用方做。
 * maxBytes 是 events.jsonl / usage.jsonl 与 run 日志内容的单次读取上限（缺省 8MB，同一口径；测试注入小值，
 * 免得真写 8MB 文件）。
 * Gathers the timeline's input from disk: the delivery history, this issue's failure events, its usage rows,
 * its merge records and its logs. A malformed issue number (only 1–9 digits should arrive) answers empty:
 * decodeIssueNumber guards upstream, and this defends once more. redact (optional, the server passes the console's
 * redaction) handles each log name before serialization; the whole-string pass after serialization stays with the
 * caller as the backstop. maxBytes is the per-read cap for events.jsonl / usage.jsonl and run-log content (8MB by
 * default, one rule for all; tests inject a small value so they never have to write real 8MB files).
 */
export function readTimelineInput(root: string, issue: string, redact: (s: string) => string = (s) => s, maxBytes: number = MAX_BYTES): TimelineInput {
  if (!/^[0-9]{1,9}$/.test(issue)) return { deliveries: [], events: [], usage: [], merges: [], logs: [] };
  const logsDir = join(root, ".sandcastle/logs");
  const deliveries = listDeliveryHistory(root, issue).map((d) => ({ delivery: d.delivery, phase: d.phase, pr: d.pr !== undefined }));
  const events = readEvents(root, maxBytes).filter((e) => e.issue === issue);
  const usage = readJsonl(join(logsDir, "usage.jsonl"), isUsageRow, maxBytes)
    .filter((u) => u.issue === issue)
    .map((u) => ({ at: u.at, phase: u.phase, run: u.run }));
  const merges = readJsonl(join(root, MERGES_FILE), isMergeRow).filter((m) => m.issue === issue);
  return { deliveries, events, usage, merges, logs: readIssueLogs(root, issue, redact, maxBytes) };
}
