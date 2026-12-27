// 交付标记与本地交付状态（S08a，#258，ADR 0009「交付状态分层」）：业务进度以 forge 为准——交付的开始 / 结束
// 标记评论写在议题上（走现有 commentIssue / issueComments，只认宿主机写的，#189），控制进程重启后读标记判断
// 续跑还是开新交付；运行时状态（执行身份、进度、代码 SHA、环境、资源、产物引用、外部副作用）放本地
// `.sandcastle/logs/deliveries/<议题号>.json`，原子写、只记录：文件缺失、损坏、字段不全或 SHA 对不上时一律
// 当作没有状态（fail-closed），恢复决策照旧走 resume-state.ts 的老逻辑，本地状态不产生任何「已通过」结论。
// 建 PR 前的对账决策（S08b，#259）也在这里：prDecision 只认 forge 上这个分支的 open / merged PR，本地记的 PR 号不改变决定。
// 强制中断点（S08d，#261）也在这里：SANDCASTLE_CRASH_AT 命中的点直接 process.exit(70)，供 e2e 按步骤核对恢复（docs/internal/e2e-plan.md）。
// Delivery marks and the local delivery state (S08a, #258, ADR 0009 "delivery state layering"): business progress lives
// on the forge — the delivery's start / end marker comments go on the ticket (through the existing commentIssue /
// issueComments, honouring only comments the host wrote, #189), and a restarted control process reads them to decide
// whether to continue the delivery or open a new one. Runtime state (execution identity, progress, code SHAs,
// environment, resources, artifact references, external side effects) lives in the local
// `.sandcastle/logs/deliveries/<issue>.json`, written atomically and recorded only: a missing, corrupt or incomplete
// file, or a SHA mismatch, all count as no state (fail-closed); the resume decision stays on the old logic in
// resume-state.ts, and the local state never produces any "passed" conclusion. The pre-PR reconciliation decision
// (S08b, #259) lives here too: prDecision honours only the branch's open / merged PRs on the forge; a locally recorded
// PR number never changes it. The forced crash points (S08d, #261) live here as well: a point hit by
// SANDCASTLE_CRASH_AT calls process.exit(70) outright, for the e2e to verify the resume step by step (docs/internal/e2e-plan.md).
// retry / resume 的状态变换（S10d，#281）也在这里：applyRequest 是纯函数，控制进程消费请求只动本地尝试层，不碰 forge。
// The retry / resume state transform (S10d, #281) lives here too: applyRequest is pure, and consuming a request touches
// only the local attempt layer, never the forge.
// 接管中断时刻（#1200）也在这里：controllerExitAt 是纯函数、只算时刻，读日志和写事件都在 main.ts。
// The takeover interrupt moment (#1200) lives here too: controllerExitAt is a pure function that only picks the
// moment — reading the logs and writing the event both stay in main.ts.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, type Dirent } from "node:fs";
import { dirname, join } from "node:path";
import { byCodePoint } from "./artifacts.ts";
// 只能 import type：events.ts 在运行时反过来导入本文件的 deliveryTimestamp，导值会成环（#1200）。
// Type-only import only: events.ts imports this file's deliveryTimestamp at runtime, so a value import would cycle (#1200).
import type { FailureEvent } from "./events.ts";
import type { EnvRecord } from "./env-fingerprint.ts";
import type { Messages } from "./i18n.ts";
import { t } from "./term.ts";

export const DELIVERY_MARK_PREFIX = "<!-- sandcastle:delivery@";

/** 日志目录已被 git 忽略，pruneLogs 只清一层的 `.log`，不会动这里的 `.json`。 / The log dir is git-ignored and pruneLogs only removes one level of `.log`, leaving the `.json` here alone. */
export const DELIVERIES_DIR = ".sandcastle/logs/deliveries";

/**
 * 一次交付的最小状态模型（#211）：执行身份、进度、代码 SHA、环境、资源、产物引用、外部副作用。
 * 只记录、不拦截：读不回或对不上时当没有（ADR 0009：本地状态可丢，丢了只能触发重新验证）。
 * The minimal state model of one delivery (#211): execution identity, progress, code SHAs, environment, resources,
 * artifact references, external side effects. Recorded, never enforced: unreadable or mismatched counts as none
 * (ADR 0009: local state may be lost, and losing it may only trigger revalidation).
 */
export type DeliveryState = {
  /** 执行身份：仓库根、议题号、交付 ID、本次尝试的序号（第几次尝试）。 / Execution identity: repo root, issue id, delivery id, this attempt's number. */
  repo: string;
  issue: string;
  delivery: string;
  attempt: number;
  /** 进度：当前阶段（implement / verify / review / gate / ended）、阶段结果（running / ok / failed / cancelled / abandoned）。 / Progress: the current phase (implement / verify / review / gate / ended) and its result (running / ok / failed / cancelled / abandoned). */
  phase: string;
  phaseResult: string;
  /** 进度：这条交付到目前累计的尝试次数（本地状态丢过会少计，只影响记录）。 / Progress: attempts counted for this delivery so far (undercounted if the local state was lost; a record only). */
  attempts: number;
  /** 代码：开工时的 base、当前 head、评审通过时的 sha（没评审过就不带）。 / Code: the base at start, the current head, and the sha at the passed review (absent before one). */
  baseSha: string;
  headSha: string;
  reviewedSha?: string;
  /** 环境（S06a 的指纹字段）。 / Environment (S06a's fingerprint fields). */
  env?: Pick<EnvRecord, "imageId" | "arch" | "toolchain" | "config" | "lockHash">;
  /** 资源：沙箱 provider、所有者、最近心跳（重连与回收用；S08a 只记录）。 / Resources: the sandbox provider, owner and latest heartbeat (for reconnect and reclaim; recorded only in S08a). */
  resource?: { providerId: string; owner: string; heartbeatAt: string };
  /**
   * 产物引用：清单路径、校验值和清单签名（S08c 起填；sig / publicKey 是 #410（#375 决定 1A）起的可选字段，
   * 旧记录没有，读旧记录照样能用）。公钥是 SPKI PEM，私钥绝不在记录里（见 src/signing.ts）。
   * / Artifact references: the manifest path, checksum and manifest signature (filled from S08c on; sig / publicKey
   * are optional from #410 / #375's decision 1A on — old records lack them and still read fine). The public key is an
   * SPKI PEM; the private key never enters a record (see src/signing.ts).
   */
  artifacts?: { manifestPath: string; sha: string; sig?: string; publicKey?: string }[];
  /** 外部副作用：已开的 PR（S08b 起恢复时和 forge 对账）。 / External side effects: the opened PR (reconciled against the forge from S08b on). */
  pr?: { id: string; state: string };
  /**
   * 本议题建过的每个议题租户名（S07c，ADR 0011），只记录——由交付和尝试追溯到租户；main 兜底检查没有自己的交付状态，不写。
   * / The per-ticket tenants this ticket created (S07c, ADR 0011), recorded only — the delivery and attempt trace back to the tenants;
   * the main fallback check has no delivery state of its own and doesn't write it.
   */
  services?: string[];
  /**
   * 本议题的目标分支（ADR 0016）：目标不是 base 时才写这个键（和 services 同一约定——目标是 base 就不写，状态文件
   * 内容与以前一致），报告和「已合并」日志用它显示合并去向；只记录。
   * / This ticket's target branch (ADR 0016): the key is written only when the target isn't base (same convention
   * as services — a base target leaves the key out so the state file stays exactly as before); the report and the
   * "merged" log use it to show where the ticket lands; recorded only.
   */
  targetBranch?: string;
  /**
   * retry / resume 请求已被控制进程消费、还没开工（S10d，#281）：startDelivery 认领时沿用它的尝试号并去掉这个字段。
   * / A retry / resume request has been consumed by the control process but not started yet (S10d, #281): startDelivery
   * claims its attempt number and drops the field.
   */
  pending?: "retry" | "resume";
  /**
   * 此刻的槽位占用（#1155 评审决定）：working 会话或门槛在跑、gate-queued 排门槛队（都占一个执行槽位）、
   * ci-waiting 等 CI（PR 已开、等 forge 检查，不占槽位）。控制器在状态变化时写，控制台读它算执行槽位占用；
   * 结束的记录不带（endedLocal 去掉），旧记录没有这个键，读旧记录照样能用。只记录、不拦截（ADR 0009）。
   * / The current slot occupancy (#1155 review decision): working = session or gate running, gate-queued = waiting in
   * the gate queue (both hold one execution slot), ci-waiting = waiting for CI (PR opened, forge checks pending — no
   * slot). The controller writes it as the state changes, the console reads it to compute slot occupancy; ended
   * records don't carry it (endedLocal strips it), old records lack the key and still read fine. Recorded, never
   * enforced (ADR 0009).
   */
  slotState?: SlotState;
};

/** 在跑交付此刻的槽位占用（#1155 评审决定）。 / A running delivery's current slot occupancy (#1155 review decision). */
export type SlotState = "working" | "gate-queued" | "ci-waiting";

/** 交付结束标记的结果：走完落地（合并或留给人审）为 ok，失败或退回为 failed。 / The end marker's outcome: ok when landing ran through (merged or left for a human), failed otherwise. */
export type DeliveryOutcome = "ok" | "failed";

/**
 * 交付 ID：`<议题号>-<UTC 时间 yyyymmddHHMMss>`，可读、可排序、不用额外依赖（议题里的 decided 评论）。
 * The delivery id: `<issue>-<UTC yyyymmddHHMMss>`, readable and sortable with no extra dependency (the ticket's decided comment).
 */
export function newDeliveryId(issueId: string, now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${issueId}-${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
}

/**
 * 交付 ID 尾部的 UTC 时间戳（14 位 yyyymmddHHMMss，newDeliveryId 写的），没有（空、老格式）返回 undefined。
 * 时间序排序（listDeliveryHistory）和交付耗时（events.ts 的 deliveryAgeMs）共用这一个解析。
 * The UTC timestamp at a delivery id's tail (14 digits yyyymmddHHMMss, as newDeliveryId writes it); undefined when
 * absent (empty, an old format). Shared by chronological sorting (listDeliveryHistory) and the delivery's age (deliveryAgeMs in events.ts).
 */
export function deliveryTimestamp(delivery: string | undefined): string | undefined {
  return delivery === undefined ? undefined : /\d{14}$/.exec(delivery)?.[0];
}

/**
 * 开始标记评论：首行 `<!-- sandcastle:delivery@<id> start -->`，下面一行给人看的说明（中英按 Messages）。
 * The start marker comment: first line `<!-- sandcastle:delivery@<id> start -->`, then a note for humans (Chinese / English via Messages).
 */
export function deliveryStartComment(id: string, m: Messages): string {
  return `${DELIVERY_MARK_PREFIX}${id} start -->\n${m.deliveryStartNote(id)}`;
}

/**
 * 结束标记评论：首行 `<!-- sandcastle:delivery@<id> end <outcome> -->`，下面一行说明。
 * The end marker comment: first line `<!-- sandcastle:delivery@<id> end <outcome> -->`, then a note.
 */
export function deliveryEndComment(id: string, outcome: DeliveryOutcome, m: Messages): string {
  return `${DELIVERY_MARK_PREFIX}${id} end ${outcome} -->\n${m.deliveryEndNote(id, outcome)}`;
}

/**
 * 取最后一条交付标记；没有、或最后一条首行解析不了时返回 null（宁可开新交付，不拿不确定的数据续跑）。
 * The last delivery mark; null when there's none or its first line can't be parsed (better a new delivery than continuing on uncertain data).
 */
export function parseDeliveries(comments: readonly string[]): { id: string; ended: boolean } | null {
  const body = comments.findLast((c) => c.startsWith(DELIVERY_MARK_PREFIX));
  if (body === undefined) return null;
  const line = /^<!-- sandcastle:delivery@(\S+) (start|end)(?: (ok|failed))? -->/.exec(body.split("\n")[0] ?? "");
  return line ? { id: line[1], ended: line[2] === "end" } : null;
}

/**
 * 交付结束后的本地状态补写（#851，纯函数）：议题上的标记和本地状态都在、交付 ID 对得上且本地还没标 ended 时，
 * 返回 phase=ended、phaseResult=outcome 的新状态；结束标记已在议题上（重启前写过、resume 路径没经过 land）而本地
 * 状态停在半路时，同样用这个结果补——`endDeliveryMark` 的幂等补写。唯一的例外是已 ended 但 phaseResult 是
 * interrupted（#1159 启动收尾标的「中断」）的记录：带 merging 标签的议题重启后由 resumeMerging / resumeLand 接着
 * 做完，endDeliveryMark 拿最终结果（ok / failed）来补，就该以最终结果为准，不再停在「中断」上。其余（无标记、
 * 无本地状态、ID 不符、其他已 ended 的记录）返回 null，调用方不写盘（ADR 0009：本地状态只记录，缺了就当没有）。
 * The local-state patch after a delivery ends (#851, pure): when both the ticket's mark and the local state exist, the
 * delivery ids match and the local phase isn't ended yet, a new state with phase=ended and phaseResult=outcome is
 * returned; an end mark already on the ticket (written before a restart, on a resume path that never goes through
 * land) with a local state stuck halfway is patched with the same result — `endDeliveryMark`'s idempotent rewrite.
 * The one exception is a record already ended with phaseResult interrupted (the "interrupted" mark left by #1159's
 * startup close-out): a merging-labelled ticket resumes through resumeMerging / resumeLand after a restart, and
 * endDeliveryMark patches it with the final result (ok / failed) — the final outcome wins over "interrupted".
 * Everything else (no marks, no local state, a mismatched id, any other already-ended record) returns null and the
 * caller writes nothing (ADR 0009: the local state is a record only, a missing one counts as none).
 */
export function endedLocal(marks: { id: string; ended: boolean } | null, local: DeliveryState | null, outcome: DeliveryOutcome): DeliveryState | null {
  if (marks === null || local === null) return null;
  if (local.delivery !== marks.id) return null;
  if (local.phase === "ended" && local.phaseResult !== "interrupted") return null;
  // 结束的交付不占槽位：顺手去掉 slotState，免得残留字段让控制台把已结束的交付算成在占（#1155）。
  // An ended delivery holds no slot: drop slotState along the way, so a stale field can't make the console count an
  // ended delivery as occupying (#1155).
  return { ...local, phase: "ended", phaseResult: outcome, slotState: undefined };
}

/**
 * 把在跑交付此刻的槽位占用写进它已有的状态快照（#1155 评审决定）：working / gate-queued / ci-waiting 三选一。
 * 没有状态文件、已结束的记录直接跳过；写不进 saveDeliveryState 自己只警告（ADR 0009，本地状态可丢）。
 * Write a running delivery's current slot occupancy into the delivery-state snapshot it already keeps (#1155 review
 * decision): one of working / gate-queued / ci-waiting. A missing file or an already-ended record is skipped; write
 * failures only warn inside saveDeliveryState (ADR 0009, local state may be lost).
 */
export function markSlotState(root: string, issueId: string, slotState: SlotState): void {
  const local = readDeliveryState(root, issueId);
  if (local === null || local.phase === "ended") return;
  saveDeliveryState(root, { ...local, slotState });
}

/**
 * 本地已取消的判定（S10c，#280；#1159 评审抽成纯函数）：phaseResult 为 cancelled 就算取消，phase 不再看——#1159
 * 起启动收尾会把遗留记录标成 ended / interrupted，之后恢复合并途中被取消时，取消路径只改 phaseResult
 * （src/main.ts 的 land 取消分支），记录落在 {ended, cancelled}，一样要被跳过（用户取消的交付不自动重跑；没有结束
 * 的记录照旧由 retry / resume 换掉状态后重新排上，ended 的记录按 consumeRequests 的既有规则不认请求、保持跳过）；
 * 交付正常走完的记录 phaseResult 是 ok / failed / interrupted，不会命中。本地状态读不回（null）按没取消——本地
 * 状态可丢，丢了只会导向多跑、不会导向放行合并（ADR 0009）。
 * Whether a local state is cancelled (S10c, #280; extracted as a pure function in the #1159 review): phaseResult
 * cancelled counts, regardless of phase — since #1159 the startup close-out marks leftover records ended /
 * interrupted, and a cancel during the resumed merge only rewrites phaseResult (the land cancel branch in
 * src/main.ts), leaving the record {ended, cancelled}, which must still be skipped (a cancelled delivery is never
 * rerun automatically; unfinished records get rescheduled as before once retry / resume replaces the state, while an
 * ended record takes no requests under consumeRequests's existing rule and stays skipped); a delivery that ran to its
 * end has phaseResult ok / failed / interrupted and never matches. An unreadable local state (null)
 * counts as not cancelled — local state is disposable, and losing it can only lead to an extra run, never to a
 * merged gate bypass (ADR 0009).
 */
export function cancelledLocal(local: Pick<DeliveryState, "phaseResult"> | null): boolean {
  return local !== null && local.phaseResult === "cancelled";
}

/**
 * 恢复时续跑还是开新交付：最后一条交付标记有开始没结束 → 续用同一交付 ID；已结束或没有标记 → 开新交付。
 * 本地状态只在交付 ID 和 headSha 都对得上时才跟着续用（作为 local 返回）；对不上就忽略——本地状态可丢（ADR 0009），
 * 它只影响尝试号这类记录，不改变任何门槛、评审或浏览器验收的判定。
 * Whether a restart continues or opens a new delivery: the last delivery mark started but hasn't ended → continue with
 * the same id; ended or no marks → a new delivery. The local state is carried over (returned as local) only when both
 * its delivery id and headSha match, and dropped otherwise — local state may be lost (ADR 0009); it only affects records
 * like the attempt number and never changes any gate, review or browser-check decision.
 */
export function deliveryDecision(
  marks: { id: string; ended: boolean } | null,
  local: DeliveryState | null,
  headSha: string,
): { kind: "continue"; id: string; local?: DeliveryState } | { kind: "new" } {
  if (marks === null || marks.ended) return { kind: "new" };
  if (local !== null && local.delivery === marks.id && local.headSha === headSha) return { kind: "continue", id: marks.id, local };
  return { kind: "continue", id: marks.id };
}

/**
 * 建 PR 前的对账决策（S08b，#259，ADR 0009「forge 为准」）：查 forge 上这个分支的 open / merged PR，
 * 加上本地交付状态里记的 PR 号，决定沿用（reuse）、按已合并处理（merged，不 push、不新建）还是新建（create）。
 * forge 有 open 就沿用（open 优先于 merged——老 PR 合过后分支上又开了新 PR 时，活着的是 open 那个）；没有 open
 * 但有 merged 就按已合并；都没有就新建。本地的 PR 号永远不改变决定（本地状态可丢），只在 forge 上查不到时
 * 作为 stale 带出来打一行日志，新建后把新号写回本地。
 * The pre-PR reconciliation decision (S08b, #259, ADR 0009 "the forge wins"): given the branch's open / merged PRs on
 * the forge plus the PR number recorded in the local delivery state, decide whether to reuse, to treat as already
 * merged (no push, no new PR), or to create. An open forge PR means reuse (open beats merged — when an old PR was
 * merged and a new one was later opened on the branch, the open one is the live one); no open but a merged one means
 * merged; neither means create. The local PR number never changes the decision (local state may be lost); when the
 * forge has neither it comes out as stale for a log line, and the new number is written back after creating.
 */
export type PrDecision =
  | { kind: "reuse"; id: string }
  | { kind: "merged"; id: string }
  | { kind: "create"; stale?: string };

export function prDecision(open: string | undefined, merged: string | undefined, local: DeliveryState | null): PrDecision {
  if (open !== undefined) return { kind: "reuse", id: open };
  if (merged !== undefined) return { kind: "merged", id: merged };
  const stale = local?.pr?.id;
  return stale === undefined ? { kind: "create" } : { kind: "create", stale };
}

/**
 * 强制中断点（S08d，#261）：`SANDCASTLE_CRASH_AT=implement|review|gate|pr` 是内部调试开关，只在
 * docs/internal/e2e-plan.md 说明，不进 docs/config*.md、不进 CHANGELOG。命中时直接 `process.exit(70)` 而不是抛错：
 * build 和 land 外面都套着 retryTransient，抛错会被当成临时错误重跑，测不到恢复；exit 则跳过 land 的 catch 和
 * endDeliveryMark，议题上不写交付结束标记，重启后续用同一交付——这正是要核对的行为。
 * The forced crash points (S08d, #261): `SANDCASTLE_CRASH_AT=implement|review|gate|pr` is an internal debug switch,
 * documented only in docs/internal/e2e-plan.md, never in docs/config*.md or the CHANGELOG. A hit calls
 * `process.exit(70)` instead of throwing: build and land both sit inside retryTransient, which would rerun a throw as
 * a transient error and never exercise the resume; exit instead skips land's catch and endDeliveryMark, so no delivery
 * end marker lands on the ticket and a restart continues the same delivery — exactly the behaviour to verify.
 */
export type CrashPoint = "implement" | "review" | "gate" | "pr";

/** 允许恢复的检查点（S10d，#281 的 resume 按它判）：crashIf 的四个中断点同一张表。 / The resumable checkpoints (what S10d #281's resume accepts): the same table as crashIf's four crash points. */
export const CRASH_POINTS: readonly CrashPoint[] = ["implement", "review", "gate", "pr"];

/**
 * 消费 retry / resume 请求后的状态变换（S10d，#281，纯函数）：retry 开一次新尝试——attempt、attempts 各 +1，
 * 阶段回到起点 implement、结果 running；resume 尝试号不变、阶段保持原值，只有本地已取消（phaseResult cancelled）
 * 时改回 running，好让 plan 的 cancelledLocally 跳过解除。两路都带上 pending 等 startDelivery 认领（认领时沿用
 * 尝试号、去掉字段）。只动本地记录：不写 forge、不改标签，saveDeliveryState 另存新尝试的历史、旧尝试的文件不动。
 * The state transform after consuming a retry / resume request (S10d, #281, pure): a retry opens a new attempt —
 * attempt and attempts each +1, the phase back to the implement start, the result running; a resume keeps the attempt
 * number and phase, only turning a locally cancelled phaseResult (cancelled) back to running so plan's cancelledLocally
 * skip lifts. Both carry pending for startDelivery to claim (it adopts the attempt number and drops the field). Local
 * records only: no forge writes, no labels; saveDeliveryState files the new attempt's history separately and the old
 * attempt's file stays untouched.
 */
export function applyRequest(kind: "retry" | "resume", s: DeliveryState): DeliveryState {
  if (kind === "retry")
    return { ...s, attempt: s.attempt + 1, attempts: s.attempts + 1, phase: "implement", phaseResult: "running", pending: "retry" };
  return { ...s, phaseResult: s.phaseResult === "cancelled" ? "running" : s.phaseResult, pending: "resume" };
}

/**
 * 从环境变量读中断点：只认四个值；其他非空值返回 undefined 并警告一次（空串当没设，不警告）。
 * Read the crash point from the environment: only the four values count; any other non-empty value returns undefined
 * with one warning (an empty string counts as unset and doesn't warn).
 */
export function crashPointFrom(env: NodeJS.ProcessEnv): CrashPoint | undefined {
  const value = env.SANDCASTLE_CRASH_AT;
  if (value === undefined || value === "") return undefined;
  const point = CRASH_POINTS.find((p) => p === value);
  if (point === undefined)
    console.warn(
      t(
        `  ⚠ SANDCASTLE_CRASH_AT=${value} 不是有效的中断点（implement / review / gate / pr），忽略`,
        `  ⚠ SANDCASTLE_CRASH_AT=${value} isn't a valid crash point (implement / review / gate / pr); ignoring it`,
      ),
    );
  return point;
}

/**
 * 传给四个接线点（main.ts）：环境变量命中的点与当前点相同时先打一行日志再 exit(70)（默认 process.exit，测试注入）。
 * Handed to the four wiring points (main.ts): when the point from the environment matches this one, log a line first,
 * then exit(70) (process.exit by default; injectable for tests).
 */
export function crashIf(
  point: CrashPoint,
  env: NodeJS.ProcessEnv = process.env,
  exit: (code: number) => void = process.exit,
): void {
  if (crashPointFrom(env) !== point) return;
  console.log(
    t(
      `  ⏚ SANDCASTLE_CRASH_AT=${point} 命中，故意崩溃以验证恢复（退出码 70，不写交付结束标记）`,
      `  ⏚ SANDCASTLE_CRASH_AT=${point} hit; crashing on purpose to verify the resume (exit code 70, no delivery end marker)`,
    ),
  );
  exit(70);
}

/**
 * 整份 JSON 原子写：先写 `<path>.tmp-<pid>` 再 `renameSync`（照 models.ts `saveLimits` 的写法），半截写的文件不会顶掉旧份。抛错由调用方处理。
 * Atomically write whole-file JSON: `<path>.tmp-<pid>` first, then `renameSync` (following `saveLimits` in models.ts), so a half-written file never replaces the old one. Errors are the caller's.
 */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`);
  renameSync(tmp, path);
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const fields = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);

/** 必填字段齐全、可选字段类型对、issue 和文件名的议题号一致才算一份能用的状态。 / Usable only with every required field present, optional fields well-typed, and issue matching the file name. */
function isDeliveryState(d: unknown, issueId: string): d is DeliveryState {
  const s = fields(d);
  if (s === null) return false;
  if (!isStr(s.repo) || !isStr(s.issue) || s.issue !== issueId || !isStr(s.delivery)) return false;
  if (!isNum(s.attempt) || !isNum(s.attempts) || !isStr(s.phase) || !isStr(s.phaseResult)) return false;
  if (!isStr(s.baseSha) || !isStr(s.headSha) || !(s.reviewedSha === undefined || isStr(s.reviewedSha))) return false;
  const env = s.env === undefined ? {} : fields(s.env);
  if (env === null) return false;
  if (!["imageId", "arch", "toolchain", "config", "lockHash"].every((k) => env[k] === undefined || isStr(env[k]))) return false;
  const resource = fields(s.resource);
  if (s.resource !== undefined && (resource === null || !isStr(resource.providerId) || !isStr(resource.owner) || !isStr(resource.heartbeatAt))) return false;
  if (s.artifacts !== undefined && !Array.isArray(s.artifacts)) return false;
  // sig / publicKey 可缺省（#410 之前的旧记录），带的时候必须是字符串，其他类型判坏。 / sig / publicKey may be
  // absent (records predate #410); when present they must be strings — anything else is malformed.
  if (Array.isArray(s.artifacts) && !s.artifacts.every((a) => {
    const x = fields(a);
    return x !== null && isStr(x.manifestPath) && isStr(x.sha)
      && (x.sig === undefined || isStr(x.sig)) && (x.publicKey === undefined || isStr(x.publicKey));
  })) return false;
  const pr = fields(s.pr);
  if (s.pr !== undefined && (pr === null || !isStr(pr.id) || !isStr(pr.state))) return false;
  if (s.services !== undefined && (!Array.isArray(s.services) || !s.services.every((x) => isStr(x)))) return false;
  if (s.targetBranch !== undefined && !isStr(s.targetBranch)) return false;
  if (s.pending !== undefined && s.pending !== "retry" && s.pending !== "resume") return false;
  if (s.slotState !== undefined && s.slotState !== "working" && s.slotState !== "gate-queued" && s.slotState !== "ci-waiting") return false;
  return true;
}

/**
 * 读一个议题的本地交付状态：文件不存在、JSON 解析失败、必填字段缺失或类型不对、议题号对不上都返回 null（不抛）。
 * Read a ticket's local delivery state: a missing file, a JSON parse failure, missing or mistyped required fields, or a
 * mismatched issue all return null (never throws).
 */
export function readDeliveryState(root: string, issueId: string): DeliveryState | null {
  try {
    const d: unknown = JSON.parse(readFileSync(join(root, DELIVERIES_DIR, `${issueId}.json`), "utf8"));
    return isDeliveryState(d, issueId) ? d : null;
  } catch {
    return null;
  }
}

/**
 * 本地交付状态写盘（原子）；写不进只警告、不挡运行——本地状态可丢（ADR 0009）。
 * 同一份状态同时另存到 `deliveries/<议题>/<交付>-<尝试>.json`（S10b，#279）：同一尝试重复写覆盖这一份，
 * 不同尝试各一份，retry 不覆盖旧记录、`runs` / `inspect` 才看得到历史。两份写都在同一个 try 里，失败只警告一次。
 * Persist the local delivery state (atomically); write failures only warn and never block the run — local state may
 * be lost (ADR 0009). The same state also goes to `deliveries/<issue>/<delivery>-<attempt>.json` (S10b, #279):
 * rewriting the same attempt overwrites that one file, a new attempt gets its own, so a retry never clobbers the old
 * record and `runs` / `inspect` can see the history. Both writes sit in one try and a failure warns once.
 */
export function saveDeliveryState(root: string, s: DeliveryState): void {
  const file = join(root, DELIVERIES_DIR, `${s.issue}.json`);
  const history = join(root, DELIVERIES_DIR, s.issue, `${s.delivery}-${s.attempt}.json`);
  try {
    writeJsonAtomic(file, s);
    writeJsonAtomic(history, s);
  } catch (e) {
    console.warn(t(`  ⚠ 本地交付状态没写进 ${file}（历史另存 ${history}）：`, `  ⚠ Couldn't write the local delivery state to ${file} (history copy ${history}): `) + String(e));
  }
}

/**
 * 一个目录下所有能用的历史状态：只收 `.json`（`.tmp-` 残留不是成品），坏 JSON、字段不全、议题号和目录名对不上
 * 的文件跳过（isDeliveryState，fail-closed）。读不了（目录不在等）返回空数组，不抛。
 * Every usable history state under one directory: `.json` only (`.tmp-` leftovers aren't finished writes); a bad JSON,
 * an incomplete record or an issue mismatching the directory is skipped (isDeliveryState, fail-closed). Unreadable
 * (a missing directory etc.) gives an empty array, never a throw.
 */
function historyIn(root: string, issueId: string): DeliveryState[] {
  const out: DeliveryState[] = [];
  let files: string[];
  try {
    files = readdirSync(join(root, DELIVERIES_DIR, issueId));
  } catch {
    return out;
  }
  for (const f of files) {
    if (!f.endsWith(".json") || f.includes(".tmp-")) continue;
    try {
      const d: unknown = JSON.parse(readFileSync(join(root, DELIVERIES_DIR, issueId, f), "utf8"));
      if (isDeliveryState(d, issueId)) out.push(d);
    } catch {
      // 坏文件跳过：历史是观测数据，缺一份不影响别的。 / Skip a broken file: history is observational data and one loss doesn't affect the rest.
    }
  }
  return out;
}

/**
 * 尝试历史（S10b，#279，只读）：不给 issueId 时遍历 `deliveries/` 下所有 `<议题>/` 子目录，给了只看那一个议题；
 * 结果按时间序：先比交付 ID 尾部的 UTC 时间戳（deliveryTimestamp，不按议题号字面序——`9-2025…` 排在 `10-2026…` 前），
 * 时间戳相同（或都没有）再比整个交付 ID（码点序），最后比 attempt。本地文件缺失或损坏一律按「没有」。
 * The attempt history (S10b, #279, read-only): without an issueId every `<issue>/` subdirectory under `deliveries/`
 * is walked, with one only that issue's. The result is chronological: first by the UTC timestamp at the delivery id's
 * tail (deliveryTimestamp, never the issue number's text order — `9-2025…` comes before `10-2026…`), then on a tie (or
 * when both lack one) by the whole delivery id (code point order), finally by attempt. Missing or corrupt local files all count as "none".
 */
export function listDeliveryHistory(root: string, issueId?: string): DeliveryState[] {
  let issues: string[];
  if (issueId !== undefined) issues = [issueId];
  else {
    try {
      issues = readdirSync(join(root, DELIVERIES_DIR), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  }
  return issues
    .flatMap((issue) => historyIn(root, issue))
    .sort(
      (a, b) =>
        byCodePoint(deliveryTimestamp(a.delivery) ?? "", deliveryTimestamp(b.delivery) ?? "") || byCodePoint(a.delivery, b.delivery) || a.attempt - b.attempt,
    );
}

/**
 * 每个议题当前的交付状态（S10b，#279，`status` 用，只读）：只取 `deliveries/*.json`，跳过历史子目录和坏文件，
 * 按议题号排序。`readDeliveryState` 是单个议题读，这里是整仓一览。
 * Every ticket's current delivery state (S10b, #279, for `status`, read-only): `deliveries/*.json` only, skipping the
 * history subdirectories and broken files, sorted by issue. `readDeliveryState` reads one ticket; this is the whole-repo view.
 */
export function listCurrentDeliveries(root: string): DeliveryState[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(join(root, DELIVERIES_DIR), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: DeliveryState[] = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".json")) continue;
    const issue = e.name.slice(0, -".json".length);
    try {
      const d: unknown = JSON.parse(readFileSync(join(root, DELIVERIES_DIR, e.name), "utf8"));
      if (isDeliveryState(d, issue)) out.push(d);
    } catch {
      // 同 historyIn：坏文件跳过。 / As in historyIn: skip a broken file.
    }
  }
  return out.sort((a, b) => byCodePoint(a.issue, b.issue));
}

/**
 * 收尾已关闭议题的遗留交付记录（#1136 决定 1、3）：议题已关闭、phase 不是 ended、也不在本进程的 running 表里的
 * 记录改成 ended / abandoned，其他字段保留、用 saveDeliveryState 照常另存历史副本（ADR 0009：本地状态可丢，只改
 * JSON 里两个字段；ADR 0014：只收尾已关闭议题，与别的控制器无冲突）。不删文件、不写 events。返回被收尾的议题号
 * （按 listCurrentDeliveries 的排序）；读不了目录返回空数组，不抛。
 * Close out leftover delivery records of closed tickets (#1136's decisions 1 and 3): a record whose ticket is closed,
 * whose phase isn't ended, and which isn't in this process's running table becomes ended / abandoned with every other
 * field kept and the history copy saved as usual via saveDeliveryState (ADR 0009: local state may be lost, so only two
 * JSON fields change; ADR 0014: only closed tickets are closed out, so other controllers never conflict). No files
 * deleted, no events written. Returns the closed-out issue numbers (in listCurrentDeliveries's order); an unreadable
 * directory gives an empty array, never a throw.
 */
export function abandonClosedDeliveries(root: string, running: ReadonlySet<string>, isClosed: (issue: string) => boolean): string[] {
  const closedOut: string[] = [];
  for (const s of listCurrentDeliveries(root)) {
    if (s.phase === "ended" || running.has(s.issue) || !isClosed(s.issue)) continue;
    saveDeliveryState(root, { ...s, phase: "ended", phaseResult: "abandoned" });
    closedOut.push(s.issue);
  }
  return closedOut;
}

/**
 * 收尾旧控制器名下未结束的交付记录（#1159，#1154 之一）：启动拿到运行锁后调用一次，owner 不是本控制器（含没有
 * resource 字段的老记录）、phase 不是 ended、phaseResult 是 running、也不在本进程 running 表里的记录改成 ended /
 * interrupted。本地已取消（phaseResult 为 cancelled，sandpipe cancel）的记录不收尾，留给 retry / resume：收尾成
 * ended 会让 cancelledLocally 不再跳过、议题被自动重新排上，consumeRequests 也不再认 resume / retry 请求。结果不用
 * cancelled：cancelledLocally 会把议题一直跳过、回不了队列。其他字段保留、saveDeliveryState 照常另存历史副本
 * （ADR 0009：本地状态可丢，只改 JSON 里两个字段；ADR 0014：拿到锁后一个目录只有一个控制器，owner ≠ 自己即失效，
 * 不与别的控制器冲突）。不删文件、不在这里写 events——由调用方按 controllerExitAt 补中断事件（#1200）。返回被收尾的
 * 交付记录（收尾前的原样，含 issue / delivery / attempt；按 listCurrentDeliveries 的排序）；读不了目录返回空数组，
 * 不抛。
 * Close out unfinished delivery records left under an old controller's name (#1159, one of #1154): called once at
 * startup after taking the run lock, a record whose owner isn't this controller (including old records without a
 * resource field), whose phase isn't ended, whose phaseResult is running and which isn't in this process's running
 * table becomes ended / interrupted. Locally cancelled records (phaseResult cancelled, sandpipe cancel) are not closed
 * out and are left for retry / resume: ending them would stop cancelledLocally from skipping the ticket so it gets
 * rescheduled automatically, and consumeRequests would no longer accept resume / retry requests. The result is never
 * cancelled: cancelledLocally would keep the ticket skipped, never back into the
 * queue. Every other field is kept and saveDeliveryState saves the history copy as usual (ADR 0009: local state may
 * be lost, so only two JSON fields change; ADR 0014: with the lock held one directory has one controller, so an
 * owner ≠ self is stale and no other controller conflicts). No files deleted, no events written here — the caller
 * backfills the interrupt event from controllerExitAt. Returns the closed-out records as they were before closing
 * (issue / delivery / attempt included, #1200), in listCurrentDeliveries's order; an unreadable directory gives an
 * empty array, never a throw.
 */
export function interruptForeignDeliveries(root: string, selfOwner: string, running: ReadonlySet<string>): DeliveryState[] {
  const closedOut: DeliveryState[] = [];
  for (const s of listCurrentDeliveries(root)) {
    if (s.phase === "ended" || s.phaseResult !== "running" || running.has(s.issue) || s.resource?.owner === selfOwner) continue;
    saveDeliveryState(root, { ...s, phase: "ended", phaseResult: "interrupted" });
    closedOut.push(s);
  }
  return closedOut;
}

/**
 * 接管中断事件去重的认领窗（毫秒）：与控制台时间线认领失败事件的容差同一口径（console/timeline.ts 的
 * GATE_MATCH_SLACK_MS——事件 at 比日志 mtime 晚几秒很正常，再大就会把更早的记录也当成刚记过）。
 * The claim window for deduping the takeover interrupt (ms): the same rule as the console timeline's failure-event
 * slack (console/timeline.ts's GATE_MATCH_SLACK_MS — an event's at lands a few seconds after the log's mtime, and
 * much wider would count older records as just-recorded too).
 */
const CONTROLLER_EXIT_SLACK_MS = 90_000;

/**
 * 控制器没写 SIGTERM 事件就消失（kill -9、断电、容器被收走）被新控制器接管时的中断时刻（#1200，#1198 之二）：
 * 取本议题会话日志 mtime 的最大值——旧控制器最后一次确定还活着的时刻。收尾在恢复之前跑，这个时刻一定早于
 * 恢复的开工头，正好落进时间线（#1178 / #1199）前一次会话的认领窗，时间线据此把前一段标「已中断」。
 * 拿不到可靠时刻返回 null（fail-closed，不猜；调用方不写事件，时间线照旧标「已结束（结果未知）」）：
 * 日志 mtime 全不是有限数字（日志不存在或已被清理）；开工时刻取不出或晚于该时刻（不是这次交付的存活时刻）；
 * 该时刻晚于当前时刻（时钟问题）；同一 issue + delivery 已有 at ≥ 时刻 − 90 秒的 interrupt / cancelled 事件
 * （正常 SIGTERM 退出已经记过，不重复写）。at 解析不出的旧事件不参与去重，也不会让函数返回 M 以外的值。
 * mtime 与事件 at 都是本机文件来的观测数据，坏值一律按没有处理。
 * The interrupt moment when a controller vanished without writing its SIGTERM event (kill -9, power loss, a
 * reaped container) and a new controller took over (#1200, one of #1198): the largest mtime among the issue's
 * session logs — the last moment the old controller was certainly alive. Closeout runs before the resume, so this
 * moment always predates the resumed run's start header and falls right into the previous session's claim window
 * on the timeline (#1178 / #1199), which marks that segment "interrupted". Without a reliable moment it answers
 * null (fail-closed, never guessed; the caller writes no event and the timeline keeps "ended, result unknown"):
 * no finite mtime at all (logs missing or pruned); no parseable delivery start, or the start later than that
 * moment (not this delivery's alive moment); the moment later than now (clock skew); an existing interrupt /
 * cancelled event for the same issue + delivery with at ≥ moment − 90s (a normal SIGTERM exit already recorded
 * it, never written twice). An old event whose at doesn't parse stays out of the dedup and never makes this answer
 * anything but M. Both mtimes and event at are observational data from local files — a bad value always counts as
 * absent.
 */
export function controllerExitAt(
  logMtimes: readonly number[],
  deliveryStart: number | null,
  now: number,
  events: readonly FailureEvent[],
  issue: string,
  delivery: string,
): number | null {
  let m = NaN;
  for (const t of logMtimes) if (typeof t === "number" && Number.isFinite(t) && (!Number.isFinite(m) || t > m)) m = t;
  if (!Number.isFinite(m)) return null;
  if (deliveryStart === null || !Number.isFinite(deliveryStart) || deliveryStart > m) return null;
  if (m > now) return null;
  for (const ev of events) {
    if (ev.issue !== issue || ev.delivery !== delivery) continue;
    if (ev.phase !== "interrupt" || ev.class !== "cancelled") continue;
    const at = Date.parse(ev.at);
    if (Number.isFinite(at) && at >= m - CONTROLLER_EXIT_SLACK_MS) return null;
  }
  return m;
}
