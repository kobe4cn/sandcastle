// 失败事件（S09a，#273，父议题 #212 的 S09）：统一失败出口的 JSON 行事件流，追加写 <root>/.sandcastle/logs/events.jsonl。
// 只追加、不轮转（pruneLogs 只清一层的 .log，.jsonl 同 usage.jsonl 一样保留，见 #212 的 decided 评论）；写失败只警告、
// 不影响流水线——事件是观测数据不是门槛，回滚时停写这个文件即可。本片先接两个最主要的失败出口：落地时的 build 失败
// （landTicket 的 rejected 分支）和门槛失败（gateAndCollect 的 exitCode !== 0），后续片再接中断退出等出口。
// 分类是纯函数 classifyFailure：按错误类型、错误文本和 stderr 信号判断，退出码只作为附加字段记录、不单独决定类别；
// 判断不了的归 unknown，evidence 保留脱敏后的错误首行或 stderr 末尾几行。
// Failure events (S09a, #273, child of #212's S09): one JSON-lines stream for every failure exit, appended to
// <root>/.sandcastle/logs/events.jsonl. Append-only, never rotated (pruneLogs removes only one level of .log files and leaves
// .jsonl alone like usage.jsonl, per #212's decided comment); a write failure only warns and never affects the pipeline —
// events are observational data, not a gate, and rolling back means stopping writing this file. This slice wires the two main
// failure exits first: the build failure at landing (landTicket's rejected branch) and the gate failure (gateAndCollect's
// exitCode !== 0); later slices add the interrupt exit and others.
// Classification is the pure function classifyFailure: it decides by error type, error text and stderr signals, with the exit
// code recorded as an extra field that never decides the class alone; anything undecidable becomes unknown, and evidence keeps
// the redacted first line of the error or the tail of stderr.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { checkReasonText } from "./artifacts.ts";
import { BudgetExceeded } from "./budget.ts";
import { deliveryTimestamp } from "./delivery-state.ts";
import type { Forge } from "./forge.ts";
import { agentAuthReason, errorLine, sandboxGoneLine, serviceDownContainer, spotReclaimedLine, TRANSIENT } from "./lifecycle.ts";
import type { NotifyEvent } from "./notify.ts";
import { redactKnown } from "./redact.ts";
import { RunTimeout } from "./sandbox/deadline.ts";
import { t } from "./term.ts";

/** 失败事件日志，在 .sandcastle/logs/ 下（已被 .sandcastle/.gitignore 忽略，不轮转）。 / The failure-event log, under .sandcastle/logs/ (git-ignored there, never rotated). */
export const EVENTS_FILE = ".sandcastle/logs/events.jsonl";

/**
 * 失败的八类（#273）：code 代码或断言失败、transient 网络或服务暂时不可用、credential 凭据失效、
 * resource 内存 / PID / 总时长（及预算）超限、policy 策略阻断、cancelled 人工取消、
 * incomplete 状态或产物不完整、unknown 无法确定。
 * The eight failure classes (#273): code (code or assertion failures), transient (network or a service briefly down),
 * credential (invalid credentials), resource (memory / PID / total-time limits, and the budget), policy (a policy block),
 * cancelled (a human cancelled), incomplete (state or artifacts incomplete), unknown (undecidable).
 */
export const FAILURE_CLASSES = ["code", "transient", "credential", "resource", "policy", "cancelled", "incomplete", "unknown"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/**
 * 一条失败事件。策略阻断发生在模块顶层，那时还没有议题，所以 issue / delivery 允许为空；
 * artifacts 引用交付状态里的清单（ADR 0009：只引用，不另存）。
 * One failure event. A policy block happens at module top level, before any ticket exists, so issue / delivery may be
 * absent; artifacts reference the delivery state's manifests (ADR 0009: referenced, never duplicated).
 */
export type FailureEvent = {
  at: string;
  issue?: string;
  delivery?: string;
  attempt?: number;
  phase: string;
  class: FailureClass;
  reason: string;
  evidence?: string;
  exitCode?: number;
  retry?: number;
  durationMs?: number;
  artifacts?: { manifestPath: string; sha: string }[];
  /** 对应的主动通知事件（notify.ts）；不发通知的出口（重试、取消、认证失效）不带。 / The matching proactive-notification event (notify.ts); absent on exits that don't notify (retries, cancels, auth failures). */
  notify?: NotifyEvent;
  /** 真撞用量限额的档案名（#636）：只限额事件带，按 limits.json 记录跳过不记事件。 / The profile that really hit its usage limit (#636): limit events only — a skip by limits.json records no event. */
  profile?: string;
  /** 限额的恢复时间（ISO，#636）；认不出重置时间时是估算，不写。 / The limit's recovery time (ISO, #636); an estimate when the reset time was unreadable, absent then. */
  until?: string;
  /**
   * 检查失败留 PR 时失败的检查名（#1411；rebase 补救路径 #1413 起同样带）：只有 merge 阶段（等完检查有失败）和 rebase
   * 阶段（rebase 补救 force-push 之后等检查有失败）的检查失败事件带。名字来自 forge、不可信，写端已清洗——
   * 剥控制字符、脱敏、每个截到 100 字、最多 10 个；读端只校验是字符串数组。超时、main-broken / human-merge 挡下、
   * 冲突等非检查失败的留 PR 不带；失败描述命中外部额度（CI 额度）的也不带。
   * Names of the checks that failed when a failed check leaves the PR (#1411; carried on the rebase rescue path too since
   * #1413): only the merge-phase (a failure after waiting for checks) and the rebase-phase (a failure after waiting for
   * checks post force-push in rebase recovery) check-failure events carry it. The names come from the forge and are
   * untrusted, sanitized on the way in — control characters stripped, redacted, each cut to 100 chars, at most 10; the
   * read side only checks for an array of strings. A leave from a timeout, a main-broken / human-merge hold, a conflict
   * or any other non-check failure carries none; neither does a failure whose description hits the external quota (CI billing).
   */
  checks?: string[];
};

// 人工取消：Ctrl-C / SIGTERM 走进程退出，但取消传播途中信号名或 abort 原因可能落进错误文本或 stderr。
// 导出给沙箱超时文案的测试用（#1254）：AbortSignal 的默认报错命中它，所以要换文案。
// A human cancelling: Ctrl-C / SIGTERM goes through process exit, but mid-propagation the signal name or abort reason can land in the error text or stderr.
// Exported for the sandbox timeout-copy tests (#1254): AbortSignal's default error matches it, hence the rewritten copy.
export const INTERRUPT = /SIGINT|SIGTERM|AbortError|operation was aborted/i;
// 策略阻断（main.ts 顶层的 formatBlocking，S01b #230）：首行必带 runPolicy 为 enforce / runPolicy is enforce（中英）。
// A policy block (formatBlocking at main.ts's top level, S01b #230): the first line always carries "runPolicy 为 enforce" / "runPolicy is enforce" (zh / en).
const POLICY = /runPolicy 为 enforce|runPolicy is enforce/;
// 资源超限：内存 / PID 只有 podman.ts 往 stderr 追加的 [sandpipe] 一行，文案经 t() 本地化，只认前缀加 runPolicy.resources.；
// runPolicy.timeouts. / ticket budget 是 RunTimeout / BudgetExceeded 的 message 特征（instanceof 之外的兜底）。
// A resource limit: memory / PID only surface as the [sandpipe] line podman.ts appends to stderr, localized by t(), so match
// the prefix plus runPolicy.resources.; runPolicy.timeouts. / ticket budget are the message signatures of RunTimeout / BudgetExceeded (a fallback besides instanceof).
const RESOURCE = /\[sandpipe\][^\n]*runPolicy\.resources\.|runPolicy\.timeouts\.|ticket budget: used/;
// 外部额度（#391，#373 子议题 3）：GitHub Actions 额度 / 付款问题或 forge（GitHub API）限流的原文特征。要窄：Claude 自己的
// 用量限额（models.ts 的 CLAUDE_LIMIT_PATTERN，"hit your …limit"）走换档案重试，不能被这里截走，所以只认 GitHub 的原文，
// 不单独匹配光秃秃的 rate limit、429 或 billing（见议题里的 watch out）。限流文案含 exceeded 和 already exceeded 两种
//（#482：GraphQL 短时限流实际返回 API rate limit already exceeded for user ID …）。GraphQL 错误的 type（#868）也认：
// graphql_rate_limit 和单独出现的 RATE_LIMIT（\b 遇下划线不成立，Anthropic 的 rate_limit_error 不会被认进来）。
// External quota (#391, #373's sub-ticket 3): the verbatim marks of GitHub Actions quota / payment problems or a forge
// (GitHub API) rate limit. Kept narrow: Claude's own usage limit (CLAUDE_LIMIT_PATTERN in models.ts, "hit your …limit")
// goes to profile switching and must not be captured here, so only GitHub's exact wording counts — never a bare rate limit,
// 429 or billing alone (the ticket's watch out). The rate-limit wording covers both exceeded and already exceeded (#482:
// a short-lived GraphQL limit actually returns "API rate limit already exceeded for user ID …"). The GraphQL error types
// count too (#868): graphql_rate_limit and a bare RATE_LIMIT (\b fails across underscores, so Anthropic's rate_limit_error stays out).
export const EXTERNAL_QUOTA = /API rate limit (already )?exceeded|secondary rate limit|graphql_rate_limit|\bRATE_LIMIT\b|spending limit|account payments have failed/i;
/** 外部额度的固定 reason（#391）：inspect 据此在事件行下给下一步，类别沿用 resource、不改事件格式。 / The fixed reason for external quota (#391): inspect keys its next-step line on it; the class stays resource and the event shape is unchanged. */
export const EXTERNAL_QUOTA_REASON = "external quota (CI billing / forge rate limit)";
// 状态或产物不完整：artifacts.ts 的 verifyManifest 用稳定的英文 reason（进日志，不面向终端排版）。
// Incomplete state or artifacts: verifyManifest in artifacts.ts uses stable English reasons (for logs, not terminal copy).
const INCOMPLETE = /manifest missing or unreadable|file missing: |sha256 mismatch: /;
// 代码或断言失败：测试框架与 JS 运行时在错误文本 / stderr 里最常留下的特征。
// Code or assertion failures: the marks test frameworks and the JS runtime most often leave in the error text / stderr.
const CODE = /AssertionError|Assertion failed|expect\(|Test Files[^\n]*failed|Tests[^\n]*failed|SyntaxError|TypeError|ReferenceError|Cannot find module/i;

/**
 * 错误全文：message 优先，exec 类结果只有 stderr 时补上（errorLine 同款读法）。Effect 的 `(FiberFailure) ` 前缀不剥——
 * 信号全按子串匹配，包不包都一样。
 * The whole error text: the message first, plus stderr when an exec-style result only has one (the same read as errorLine).
 * Effect's `(FiberFailure) ` prefix isn't stripped — every signal matches by substring, wrapped or not.
 */
function errText(e: unknown): string {
  const raw = e as { message?: unknown; stderr?: unknown } | undefined;
  const message = typeof raw?.message === "string" ? raw.message : "";
  const stderr = typeof raw?.stderr === "string" ? raw.stderr : "";
  return message === "" && stderr === "" ? String(e ?? "") : `${message}\n${stderr}`;
}

/** evidence 里 stderr 保留的末尾行数（对齐 installError 的末 5 行）。 / How many trailing stderr lines evidence keeps (matching installError's last 5). */
const EVIDENCE_TAIL_LINES = 5;

/**
 * 脱敏证据：错误首行优先（errorLine 已脱敏、截到 500 字，#236）；没有错误或首行为空时用 stderr 末尾几行，
 * 整段先过 redactKnown 再截，免得截断劈开一个值露出残段。
 * The redacted evidence: the error's first line first (errorLine already redacts and cuts to 500 chars, #236); with no
 * error or an empty first line, the last few stderr lines — redacted whole before the cut so truncation can't split a value open.
 */
function evidenceOf(e: unknown, stderr?: string): string | undefined {
  if (e !== undefined && e !== null) {
    const line = errorLine(e);
    if (line !== "" && line !== "undefined") return line;
  }
  const tail = (stderr ?? "").trim().split("\n").slice(-EVIDENCE_TAIL_LINES).join("\n").trim();
  return tail === "" ? undefined : redactKnown(tail).slice(0, 500);
}

/** 门槛输出里不算失败标记的行：sandpipe 自己的 GATE_TIER / GATE_TIME 行、门槛步骤的 `$ ` 命令行。 / Lines of gate output that never count as a failure marker: sandpipe's own GATE_TIER / GATE_TIME lines and the gate step's `$ ` command line. */
const gateMarkerNoise = (line: string): boolean => /^GATE_(TIER|TIME):/.test(line) || line.startsWith("$ ");

/**
 * 门槛真失败的证据（#923）：门槛脚本把测试输出打在 stdout（runGate 用 sh -c … 2>&1，stderr 基本为空），
 * 分类不能只看 stderr。取第一条失败标记行（`FAIL `、`×`、`✗`、`Error:`；小写 error 和 GATE_TIER / GATE_TIME、
 * `$ ` 命令行不算）——第一条 FAIL 常在输出前面，不要只取末尾；找不到标记再退回末尾几行（先去掉
 * GATE_TIER / GATE_TIME 行和空行，`$ ` 命令行留着——它说明挂的是哪一步）；都为空返回 undefined。
 * 整段先过 redactKnown 再截到 500 字，写法照 evidenceOf。
 * Evidence for a real gate failure (#923): a gate script prints test output on stdout (runGate runs sh -c … 2>&1,
 * stderr is mostly empty), so classification can't read stderr alone. Take the first line with a failure marker
 * (`FAIL `, `×`, `✗`, `Error:`; lowercase error, GATE_TIER / GATE_TIME and `$ ` command lines don't count) — the
 * first FAIL usually sits near the top, so don't just take the tail; with no marker, fall back to the last few
 * lines (GATE_TIER / GATE_TIME lines and blanks stripped first, `$ ` command lines kept — they say which step
 * failed); all empty returns undefined. Redacted whole before the cut to 500 chars, written like evidenceOf.
 */
export function gateFailureEvidence(stdout: string, stderr?: string): string | undefined {
  const lines = `${stdout}\n${stderr ?? ""}`.split("\n");
  const marked = lines.map((raw) => raw.trim()).find((line) => line !== "" && !gateMarkerNoise(line)
    && (line.startsWith("FAIL ") || line.startsWith("×") || line.startsWith("✗") || line.includes("Error:")));
  if (marked !== undefined) return redactKnown(marked).slice(0, 500);
  const tail = lines.filter((raw) => !/^GATE_(TIER|TIME):/.test(raw.trim())).join("\n").trim()
    .split("\n").slice(-EVIDENCE_TAIL_LINES).join("\n").trim();
  return tail === "" ? undefined : redactKnown(tail).slice(0, 500);
}

/**
 * 失败分类（纯函数）：按错误类型、错误文本和 stderr 信号判断，退出码只作为附加字段由调用方记录，不进判定。
 * 顺序上人工取消最先、unknown 兜底；instanceof 只用于本进程内创建、不会跨沙箱的 RunTimeout / BudgetExceeded
 * （见 lifecycle.ts agentAuthReason 的注释），其余错误可能被 Effect 包成 `(FiberFailure) …` 文本，一律按文本匹配。
 * Classify a failure (pure): decided by error type, error text and stderr signals; the exit code is recorded by the caller
 * as an extra field and never enters the decision. A human cancel comes first and unknown catches the rest; instanceof is
 * used only for RunTimeout / BudgetExceeded, which are created inside this process and never cross the sandbox (see the
 * agentAuthReason comment in lifecycle.ts) — every other error may arrive Effect-wrapped as `(FiberFailure) …` text, so it's text matching all the way.
 */
export function classifyFailure(
  e: unknown,
  ctx: { phase: string; stderr?: string; exitCode?: number },
): { class: FailureClass; reason: string; evidence?: string } {
  const evidence = evidenceOf(e, ctx.stderr);
  const hay = `${errText(e)}\n${ctx.stderr ?? ""}`;
  // 人工取消最先：取消传播途中带出的其他错误（podman rm 失败等）都只是噪音。
  // A human cancel first: other errors dragged along mid-propagation (a failed podman rm etc.) are noise.
  if (INTERRUPT.test(hay)) return { class: "cancelled", reason: REASON.interruptSignal, evidence };
  const auth = agentAuthReason(e);
  if (auth !== null) return { class: "credential", reason: REASON.agentAuth, evidence };
  if (POLICY.test(hay)) return { class: "policy", reason: REASON.policyEnforce, evidence };
  if (e instanceof RunTimeout) return { class: "resource", reason: REASON.runTimeout, evidence };
  if (e instanceof BudgetExceeded) return { class: "resource", reason: REASON.ticketBudget, evidence };
  if (RESOURCE.test(hay)) return { class: "resource", reason: REASON.resourcesLine, evidence };
  // 外部额度（#391）排在 TRANSIENT 之前：限流文字里常夹着 timed out / HTTP 5xx 一类词，得先归外部额度；
  // 额度用完也仍然不合并（ADR 0002），这里只改分类和 inspect 的提示。
  // External quota (#391) sits before TRANSIENT: rate-limit wording often wraps timed out / HTTP 5xx words, and the
  // quota verdict must win; a spent quota still never merges (ADR 0002) — this only changes the class and inspect's hint.
  if (EXTERNAL_QUOTA.test(hay)) return { class: "resource", reason: EXTERNAL_QUOTA_REASON, evidence };
  // 沙箱容器被外部停掉（podman kill / rm、虚拟机重启）：环境中断，不是代码问题；证据用那一行，免得只剩「exit 137」（整体验收 D4）。
  // The sandbox container was stopped outside (podman kill / rm, a VM restart): an environment interruption, not a code problem; the evidence is that line so it isn't just "exit 137" (acceptance D4).
  // Fargate Spot 回收（E4，#501）同一性质，排在 CODE 之前——exec 断开时首行常是 TypeError: fetch failed，晚判会被误归 code 类。
  // A Fargate Spot reclaim (E4, #501) is the same kind and sits before CODE — a severed exec's first line is usually
  // TypeError: fetch failed, which a later check would misclassify as code.
  const spot = spotReclaimedLine(e) ?? spotReclaimedLine({ stderr: ctx.stderr });
  if (spot !== null) return { class: "transient", reason: REASON.spotReclaimed, evidence: redactKnown(spot).slice(0, 500) };
  const gone = sandboxGoneLine(e) ?? sandboxGoneLine({ stderr: ctx.stderr });
  if (gone !== null) return { class: "transient", reason: REASON.sandboxGone, evidence: redactKnown(gone).slice(0, 500) };
  // 测试服务容器没在运行（整体验收 D5）：服务的问题，不是代码问题。 / A test service container isn't running (acceptance D5): a service problem, not a code one.
  if (serviceDownContainer(e) !== null || serviceDownContainer({ stderr: ctx.stderr }) !== null) return { class: "transient", reason: REASON.serviceDown, evidence };
  if (TRANSIENT.test(hay)) return { class: "transient", reason: REASON.transient, evidence };
  if (INCOMPLETE.test(hay)) return { class: "incomplete", reason: REASON.incomplete, evidence };
  if (CODE.test(hay)) return { class: "code", reason: REASON.testFailure, evidence };
  return { class: "unknown", reason: REASON.noSignal, evidence };
}

/**
 * 原因码表（#394）：这些英文短码就是 events.jsonl 的存储值（ADR 0009 存储分层——只读不改，旧文件天然兼容），
 * 分类器、main.ts 各失败出口和 reasonText 的中文表都以这里为唯一来源；外部额度的固定码单独见 EXTERNAL_QUOTA_REASON。
 * The reason-code table (#394): these short English codes are exactly what events.jsonl stores (ADR 0009's storage
 * layering — read, never rewritten, so old files stay compatible); the classifier, main.ts's failure exits and
 * reasonText's Chinese table all take them from this one source; the fixed external-quota code stays separate in EXTERNAL_QUOTA_REASON.
 */
export const REASON = {
  interruptSignal: "interrupt signal",
  controllerExited: "controller exited",
  agentAuth: "credential failure (agent auth)",
  policyEnforce: "policy blocking (runPolicy enforce)",
  runTimeout: "RunTimeout",
  ticketBudget: "ticket budget exceeded",
  resourcesLine: "resources limit line",
  sandboxGone: "sandbox container gone",
  spotReclaimed: "sandbox task reclaimed by Fargate Spot",
  serviceDown: "service container not running",
  transient: "transient error",
  incomplete: "incomplete state or artifacts",
  testFailure: "test or assertion failure",
  noSignal: "no signal",
  cancelCommand: "cancel command",
  usageLimit: "usage limit",
  reviewedMismatch: "reviewed marker mismatch with HEAD",
  reviewerHold: "reviewer hold",
} as const;

// 原因码 → 中文显示：按界面语言二选一（t() 在调用时取语言，不能提到模块顶层）；#374 定的范围只翻 sandpipe
// 自己生成的原因，外部命令的原始错误输出走 evidence、原样透传。
// Reason code → Chinese display: picked per interface language (t() reads the language at call time, so this can't
// hoist to module top level); #374 scoped this to sandpipe's own reasons only — external commands' raw error output
// goes through evidence and passes through verbatim.
const REASON_TEXT: Readonly<Record<string, string>> = {
  [REASON.interruptSignal]: "中断信号",
  [REASON.controllerExited]: "控制器退出（被新控制器接管）",
  [REASON.agentAuth]: "凭据失效（agent 认证）",
  [REASON.policyEnforce]: "策略阻断（runPolicy enforce）",
  [REASON.runTimeout]: "总时长超限",
  [REASON.ticketBudget]: "单个议题预算超限",
  [REASON.resourcesLine]: "内存或 PID 资源超限",
  [EXTERNAL_QUOTA_REASON]: "外部额度（CI 账单 / forge 限流）",
  [REASON.sandboxGone]: "沙箱容器被外部停掉",
  [REASON.spotReclaimed]: "沙箱任务被 Fargate Spot 回收",
  [REASON.serviceDown]: "测试服务容器没在运行",
  [REASON.transient]: "暂时性错误",
  [REASON.incomplete]: "状态或产物不完整",
  [REASON.testFailure]: "测试或断言失败",
  [REASON.noSignal]: "无线索",
  [REASON.cancelCommand]: "取消命令",
  [REASON.usageLimit]: "用量限额",
  [REASON.reviewedMismatch]: "reviewed 标记与 HEAD 不一致",
  [REASON.reviewerHold]: "reviewer 要求人审",
};

// 类别码 → 中文显示（口径照 FAILURE_CLASSES 的注释）；英文界面照旧显示英文码。
// Class code → Chinese display (worded after the FAILURE_CLASSES comment); an English interface shows the English code as before.
const CLASS_TEXT: Readonly<Record<FailureClass, string>> = {
  code: "代码或断言失败",
  transient: "网络或服务暂时不可用",
  credential: "凭据失效",
  resource: "资源超限",
  policy: "策略阻断",
  cancelled: "人工取消",
  incomplete: "状态或产物不完整",
  unknown: "无法确定",
};

/**
 * 失败原因的显示文案（#394，#374 子议题 1）：存储值保持英文码，中文界面翻成中文、英文界面照旧；认不出的原样返回
 * （外部命令写进 reason 的原文、后续版本新增的码）。带路径的清单校验原因复用 artifacts.ts 的 checkReasonText
 * 按前缀翻译（artifacts.ts 不 import events.ts，无循环 import）。
 * The display text of a failure reason (#394, #374's sub-ticket 1): the stored value stays an English code — Chinese
 * on a Chinese interface, the code as before on English; anything unrecognized returns as-is (verbatim reasons written
 * by external commands, codes added by later versions). Path-carrying manifest-check reasons reuse artifacts.ts's
 * checkReasonText for their prefix (artifacts.ts never imports events.ts, so no import cycle).
 */
export function reasonText(reason: string): string {
  const zh = REASON_TEXT[reason];
  return zh === undefined ? checkReasonText(reason) : t(zh, reason);
}

/**
 * 失败类别的显示文案（#394）：中文界面翻成中文、英文界面照旧显示英文码；#374 的后续子议题在 status 里显示类别分布也用它。
 * The display text of a failure class (#394): Chinese on a Chinese interface, the English code as before on English;
 * #374's later sub-ticket reuses it for the class distribution in status.
 */
export function classText(c: FailureClass): string {
  return t(CLASS_TEXT[c], c);
}

/**
 * 往 <root>/.sandcastle/logs/events.jsonl 追加一条事件（一行 JSON，整行过 redactKnown）；写不进只打警告、不挡运行。
 * deps 让测试和第二片的 onInterrupt 注入同步写函数。
 * Append one event (a JSON line, the whole line through redactKnown) to <root>/.sandcastle/logs/events.jsonl;
 * write failures only warn and never block the run. deps lets tests and the next slice's onInterrupt inject the sync write.
 */
export function appendEvent(ev: FailureEvent, root = process.cwd(), deps: { appendFile?: (path: string, text: string) => void } = {}): void {
  const { appendFile = appendFileSync } = deps;
  try {
    const file = join(root, EVENTS_FILE);
    mkdirSync(dirname(file), { recursive: true });
    appendFile(file, `${redactKnown(JSON.stringify(ev))}\n`);
  } catch (e) {
    console.warn(t(`  ⚠ 失败事件没写进 ${EVENTS_FILE}：`, `  ⚠ The failure event wasn't written to ${EVENTS_FILE}: `) + String(e));
  }
}

const isStr = (v: unknown): v is string => typeof v === "string";
const fields = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);

/**
 * 事件行的校验：对象、at / phase / reason 是字符串、class 是 FAILURE_CLASSES 之一；可选的 evidence / profile / until 是字符串、
 * exitCode 是有限数字、artifacts 是每项 manifestPath / sha 都是字符串的数组、checks 是字符串数组（外部输入先校验再用，
 * 不合格整行跳过；#1411 之前的旧行没有 checks，照常读——ADR 0013）。
 * An event line's check: an object, string at / phase / reason, and one of FAILURE_CLASSES; the optional evidence / profile /
 * until a string, exitCode a finite number, artifacts an array whose items all carry string manifestPath / sha, checks an
 * array of strings (validate external input before use; a failing line is skipped whole; lines from before #1411 have no
 * checks and read as before — ADR 0013).
 */
function isFailureEvent(v: unknown): v is FailureEvent {
  const s = fields(v);
  if (s === null || !isStr(s.at) || !isStr(s.phase) || !isStr(s.reason)) return false;
  if (!(FAILURE_CLASSES as readonly unknown[]).includes(s.class)) return false;
  if (s.checks !== undefined && !(Array.isArray(s.checks) && s.checks.every(isStr))) return false;
  if (s.evidence !== undefined && !isStr(s.evidence)) return false;
  if (s.profile !== undefined && !isStr(s.profile)) return false;
  if (s.until !== undefined && !isStr(s.until)) return false;
  if (s.exitCode !== undefined && !(typeof s.exitCode === "number" && Number.isFinite(s.exitCode))) return false;
  if (s.artifacts !== undefined && !Array.isArray(s.artifacts)) return false;
  if (Array.isArray(s.artifacts) && !s.artifacts.every((a) => {
    const x = fields(a);
    return x !== null && isStr(x.manifestPath) && isStr(x.sha);
  })) return false;
  return true;
}

/**
 * 同一条交付的同一种失败记过没有（#868 验收打回第 3 条）：落地撞 forge 限流后从头重跑 land，rejected 分支每轮都会
 * 再记一条同样的失败。issue、交付、尝试、阶段、类别、原因都相同就算记过（at、durationMs 等随时间变的不看）；
 * 没有交付号认不出是不是同一条交付，返回 false 照记。
 * Whether this delivery's same failure was already recorded (#868 review item 3): after a forge rate limit land reruns
 * from the top, and the rejected branch would record the same failure again every round. Same issue, delivery, attempt,
 * phase, class and reason counts as recorded (at, durationMs and the like drift with time and are ignored); without a
 * delivery there's no telling whether it's the same delivery, so it returns false and the event is recorded.
 */
export function failureRecorded(events: readonly FailureEvent[], ev: FailureEvent): boolean {
  if (ev.delivery === undefined) return false;
  return events.some((x) =>
    x.issue === ev.issue && x.delivery === ev.delivery && x.attempt === ev.attempt && x.phase === ev.phase && x.class === ev.class && x.reason === ev.reason);
}

/** events.jsonl / usage.jsonl 这类 JSON 行观测文件单次读取的字节上限（与控制台时间线的同一口径）。 / The per-read byte cap for JSON-lines observation files like events.jsonl / usage.jsonl (the same rule as the console's timeline). */
export const MAX_BYTES = 8 * 1024 * 1024;

/**
 * 只读文件末尾的 `maxBytes` 字节（不足就读整份）。没读到文件开头时第一行多半是半行，由调用方丢——
 * 这里只按字节切，text 与「是否从头」一起返回。读失败抛错，由调用方按各自的兜底口径处理。
 * Reads only the last `maxBytes` bytes of a file (the whole file when smaller). When the read didn't reach the
 * file's start the first line is likely a half one — dropping it is the caller's job: this only cuts by bytes
 * and returns the text along with whether it started at the file's beginning. A failed read throws, and each
 * caller applies its own fallback rule.
 */
function readTailText(path: string, maxBytes: number): { text: string; fromStart: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    return { text: buf.toString("utf8"), fromStart: start === 0 };
  } finally {
    closeSync(fd);
  }
}

/** 超过上限的文本先丢半行再按行拆（没读到文件开头时第一行是半行；整段连一个换行都没有时全丢）。
 * Over-cap text drops the half line before splitting into lines (the first line is a half one when the read didn't reach the file's start; with no newline at all the whole read is one half line and all is dropped). */
function tailLines(text: string, fromStart: boolean): string[] {
  if (!fromStart) {
    const nl = text.indexOf("\n");
    if (nl < 0) return [];
    text = text.slice(nl + 1);
  }
  return text.split("\n");
}

/**
 * 按行读 JSON 行观测文件：不超过 `maxBytes` 整读再按换行拆；超过时只读末尾、丢首行半行（`readTailText` +
 * `tailLines`）。文件缺失或读不了照旧抛错，由调用方 catch 后走各自的空结果。readEvents 与控制台时间线的
 * readJsonl 共用（#1046）。
 * Reads a JSON-lines observation file as lines: at most `maxBytes` it reads the whole file and splits on
 * newlines; over that it reads only the tail with the first half line dropped (`readTailText` + `tailLines`).
 * A missing or unreadable file still throws — callers catch it and fall back to their own empty result. Shared
 * by readEvents and the console timeline's readJsonl (#1046).
 */
export function readLinesCapped(path: string, maxBytes: number): string[] {
  if (statSync(path).size > maxBytes) {
    const { text, fromStart } = readTailText(path, maxBytes);
    return tailLines(text, fromStart);
  }
  return readFileSync(path, "utf8").split("\n");
}

/**
 * 读全部失败事件：逐行 JSON.parse，坏行跳过，文件不在（或读不了）返回空数组。行序即写入序（追加写）。
 * 不传 `maxBytes` 时整读、不设上限（去重、趋势、指标等其余调用方行为不变）；控制台时间线传 8MB 上限
 * （`MAX_BYTES`），文件超过上限时只读末尾、丢半行，而不是当作没有——失败事件只追加写，最新的在文件尾部，
 * 时间线最关心的正是它们（#1046）。
 * 原在 ops.ts（#279），#395 挪到这里：metrics.ts 也要读事件，而 ops.ts 将来会 import metrics.ts（status 用
 * collectMetrics），留在 ops 会循环 import；ops.ts 再导出，老 import 不变。
 * Read every failure event: JSON.parse line by line, skipping broken ones; a missing (or unreadable) file gives an
 * empty array. Line order is write order (append-only). Without `maxBytes` it reads the whole file with no cap (the
 * other callers — dedup, trends, metrics — behave as before); the console timeline passes the 8MB cap (`MAX_BYTES`),
 * and when the file exceeds it only the tail is read with the half line dropped, instead of treating it as
 * absent — failure events are append-only so the newest live at the tail, exactly what the timeline cares
 * about (#1046). Originally in ops.ts (#279), moved here by #395: metrics.ts
 * reads events too while ops.ts will import metrics.ts (status using collectMetrics), so keeping it there would cycle;
 * ops.ts re-exports it, leaving older imports unchanged.
 */
export function readEvents(root: string, maxBytes?: number): FailureEvent[] {
  const path = join(root, EVENTS_FILE);
  let lines: string[];
  try {
    lines = maxBytes === undefined ? readFileSync(path, "utf8").split("\n") : readLinesCapped(path, maxBytes);
  } catch {
    return [];
  }
  const out: FailureEvent[] = [];
  for (const line of lines) {
    const s = line.trim();
    if (s === "") continue;
    try {
      const v: unknown = JSON.parse(s);
      if (isFailureEvent(v)) out.push(v);
    } catch {
      // 坏行跳过：事件是观测数据，丢一行不影响别的。 / Skip a broken line: events are observational data and one loss doesn't affect the rest.
    }
  }
  return out;
}

/**
 * 交付到现在的毫秒：开始时刻编码在交付 ID 尾部（<议题号>-yyyymmddHHMMss UTC，newDeliveryId），解析不了（空、老格式、
 * 数字越界）返回 undefined；不晚于开始时刻（时钟回拨）取 0。DeliveryState 没有起始时间字段，从这里推就不改状态结构。
 * The delivery's age in milliseconds: the start is encoded in the delivery id's tail (<issue>-yyyymmddHHMMss UTC,
 * newDeliveryId); when it doesn't parse (absent, an old format, out-of-range digits) the result is undefined, and a clock
 * reading at or before the start (an NTP step) gives 0. DeliveryState has no start-time field, so deriving it here leaves the state's shape alone.
 */
export function deliveryAgeMs(delivery: string | undefined, now = Date.now()): number | undefined {
  const s = deliveryTimestamp(delivery);
  if (s === undefined) return undefined;
  const part = (i: number, len: number) => +s.slice(i, i + len);
  const year = part(0, 4);
  const month = part(4, 2);
  const day = part(6, 2);
  const hour = part(8, 2);
  const minute = part(10, 2);
  const second = part(12, 2);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined;
  return Math.max(0, now - Date.UTC(year, month - 1, day, hour, minute, second));
}

/**
 * 把一次失败组装成一条事件（S09b，#274 各出口共用的纯函数）：类别调用方给了就用它（策略阻断、人工取消这类
 * 比文本更清楚），否则交给 classifyFailure；reason / evidence 照 classifyFailure 的处理（evidence 从错误文本取、
 * reason 是分类器的短标签，调用方带显式 reason 就覆盖——如 verifyManifest 返回的稳定英文 reason）。读交付状态等
 * 副作用留在调用方（main.ts），这里不做；undefined 的字段 JSON 序列化时自然丢掉。
 * Assemble one failure into an event (the pure function every exit shares, S09b #274): a class the caller supplies wins
 * (policy blocks and human cancels are clearer than any text), otherwise classifyFailure decides; reason / evidence follow
 * classifyFailure's handling (evidence from the error text, reason the classifier's short label, overridable by an explicit
 * one — e.g. verifyManifest's stable English reason). Side effects like reading the delivery state stay with the caller
 * (main.ts); undefined fields simply drop out of the JSON line.
 */
export function failureEventFor(
  e: unknown,
  ctx: {
    phase: string;
    issue?: string;
    delivery?: string;
    attempt?: number;
    stderr?: string;
    exitCode?: number;
    notify?: NotifyEvent;
    class?: FailureClass;
    reason?: string;
    retry?: number;
    durationMs?: number;
    artifacts?: FailureEvent["artifacts"];
    profile?: string;
    until?: string;
    evidence?: string;
    /** 失败检查名（#1411）：检查失败留 PR 的出口传，其余出口不给。 / Failed check names (#1411): passed by the check-failure leave-PR exit, absent everywhere else. */
    checks?: string[];
  },
): FailureEvent {
  const cls = classifyFailure(e, { phase: ctx.phase, stderr: ctx.stderr, exitCode: ctx.exitCode });
  return {
    at: new Date().toISOString(),
    issue: ctx.issue,
    delivery: ctx.delivery,
    attempt: ctx.attempt,
    phase: ctx.phase,
    class: ctx.class ?? cls.class,
    reason: ctx.reason ?? cls.reason,
    // evidence 可覆盖（#636）：默认取错误首行、最多 500 字，限额事件要的是先脱敏再截的末尾约 200 字。
    // evidence can be overridden (#636): the default takes the error's first line cut to 500 chars; a limit event wants the redacted tail of about 200.
    evidence: ctx.evidence ?? cls.evidence,
    exitCode: ctx.exitCode,
    retry: ctx.retry,
    durationMs: ctx.durationMs,
    artifacts: ctx.artifacts,
    notify: ctx.notify,
    profile: ctx.profile,
    until: ctx.until,
    checks: ctx.checks,
  };
}

/**
 * rebase / merge 失败（MergeResult 的 ok:false）归哪一类：held 是被 main-broken 议题挡下（ADR 0007，流水线主动
 * 挡住，本议题 decided 评论选 policy），其余按 reason 文本走 classifyFailure。
 * Which class a rebase / merge failure (MergeResult's ok:false) takes: held means held by a main-broken ticket (ADR 0007,
 * the pipeline actively holding it — policy per this ticket's decided comment); the rest classify by the reason text via classifyFailure.
 */
export function mergeFailureClass(r: { reason: string; held?: unknown }): FailureClass {
  if (r.held) return "policy";
  return classifyFailure(r.reason, { phase: "merge" }).class;
}

/**
 * 落地留 PR（landTicket 的 verdict !== "merge"）的事件参数（#864）：reviewer 明确要求人审（verdict "pr"）是流水线
 * 按设计做出的正常决定，和受保护路径 / human-merge 同归 policy、reason 固定英文码 reviewer hold（人已决定 A）；
 * revise 用满和 reviewer 没给 verdict（多半是会话输出异常）不带 class / reason，仍交给分类器兜底成 unknown / no signal。
 * gateOk 为 false（门槛失败，#879）时返回 null：门槛失败的事件 gateAndCollect 已记过（#274 一条失败只记一条），
 * verdict pr 会在留 PR 时再记一条 policy——门槛失败是更根本的原因，保留前者、丢掉后者。gateOk 缺省 true，
 * 其他调用点不变。
 * Event fields for a land leave-PR (landTicket's verdict !== "merge", #864): an explicit human-review request from the
 * reviewer (verdict "pr") is a decision the pipeline makes by design — same as protected paths / human-merge it lands in
 * policy with the fixed English reason "reviewer hold" (decision A); revise-maxed and a missing reviewer verdict (usually
 * an abnormal session output) carry no class / reason and still fall through the classifier to unknown / no signal. With
 * gateOk false (a failed gate, #879) it returns null: the gate failure's event was already recorded in gateAndCollect
 * (#274, one failure one event), and a verdict of "pr" would append a second policy event — the gate failure is the more
 * fundamental cause, so it's kept and this one dropped. gateOk defaults to true; other call sites are unchanged.
 * 返回类型用重载表达：缺省 / 字面量 true 是非 null、false 是 null、运行时算出的 boolean 是 union（老调用点不用改）。
 * The return type is expressed with overloads: omitted / literal true is non-null, false is null, a runtime-computed
 * boolean is the union (existing call sites need no change).
 */
export function landLeaveEvent(verdict: string | undefined, gateOk?: true): { phase: string; class?: FailureClass; reason?: string };
export function landLeaveEvent(verdict: string | undefined, gateOk: false): null;
export function landLeaveEvent(verdict: string | undefined, gateOk: boolean): { phase: string; class?: FailureClass; reason?: string } | null;
export function landLeaveEvent(verdict: string | undefined, gateOk = true): { phase: string; class?: FailureClass; reason?: string } | null {
  if (!gateOk) return null;
  if (verdict === "pr") return { phase: "land", class: "policy", reason: REASON.reviewerHold };
  return { phase: "land" };
}

/** 事件里最多带几个失败检查名（#1411）。 / At most how many failed check names an event carries (#1411). */
const CHECK_NAMES_MAX = 10;
/** 单个检查名最多留几个字，按码点算（#1411）。 / The most characters, counted by code points, kept per check name (#1411). */
const CHECK_NAME_MAX_CHARS = 100;
/**
 * 检查名里要剥掉的字符：控制字符（C0 / C1 / DEL，制表、换行也在内——事件的这个字段是单行的）、行段分隔符，以及全部
 * 格式字符——双向与隔离控制符之外，零宽字符、BOM、软连字符也都看不见，留着既能藏东西，也能夹进一个登记过的秘密
 * 里把它拆散、躲过脱敏。比 console/redact.ts 的 CONTROL_RE 多剥零宽那一段，是有意的；不引那边：那个模块带着看板的重依赖。
 * The characters stripped from a check name: control characters (C0 / C1 / DEL, tab and newlines included — this event
 * field is single-line), line / paragraph separators, and every format character — besides the bidi and isolating
 * controls, zero-width characters, the BOM and the soft hyphen are all invisible too, and left in they can hide things or
 * be slipped inside a registered secret to split it and dodge redaction. Stripping the zero-width range goes beyond
 * CONTROL_RE in console/redact.ts on purpose; that module isn't imported: it carries the board's heavy dependencies.
 */
const CHECK_NAME_CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * 从一轮检查里挑出失败检查名，清洗到能写进事件（#1411）。只看 state 为 fail 的项——同 merge-checks 的 checksVerdict
 * 「有 fail 就算 fail」，但不引那个函数：merge-checks 值依赖本文件的 EXTERNAL_QUOTA，反过来引值会成环（#1200）。
 * 失败项的 description 命中外部额度（EXTERNAL_QUOTA）时一个都不带——口径同 merge-flow 的 quotaChecks，它读的是
 * checksVerdict 的失败项（通过或还在跑的项带额度字样不算），那种留 PR 是额度问题、不是检查没过。名字来自 forge、不可信：先剥 ANSI 转义和上面这些字符，再脱敏，最后按码点截到
 * CHECK_NAME_MAX_CHARS——先剥再脱敏，夹着转义或不可见字符的秘密拼回整段才会被换掉；先脱敏再截，跨在截断点上的秘密
 * 不会剩半截；清洗后为空的跳过，最多 CHECK_NAMES_MAX 个、按 forge 给的顺序、不去重。forge 的返回畸形（不是数组、项不是对象、名字不是字符串）时回空，返回值本身原样交给 merge-checks。
 * Pick the failed check names out of one round of checks, sanitized for the event (#1411). Only state "fail" items count — the
 * same "any fail means fail" rule as checksVerdict in merge-checks, without importing it: merge-checks value-imports
 * EXTERNAL_QUOTA from this file, so importing back would form a cycle (#1200). A failed item's description hitting the
 * external quota (EXTERNAL_QUOTA) means none are carried — the same rule as merge-flow's quotaChecks, which reads
 * checksVerdict's failed items (quota wording on a passing or pending item does not count), since that leave is a quota
 * problem rather than a failing check. Names come from the forge and are untrusted:
 * ANSI escapes and the characters above are stripped first, then the name is redacted, then clipped to CHECK_NAME_MAX_CHARS
 * code points — strip before redacting so a secret split by escapes or invisible characters is whole again when it is
 * replaced, and redact before clipping so a secret straddling the cut leaves no half behind; names that come out empty are skipped, at most
 * CHECK_NAMES_MAX, in the forge's order, not de-duplicated. A malformed forge return (not an array, non-object items, a
 * non-string name) yields none; the return value itself goes back to merge-checks untouched.
 */
function failedCheckNames(checks: unknown): string[] {
  const items: (Record<string, unknown> | null)[] = Array.isArray(checks) ? checks.map(fields) : [];
  const failed = items.filter((c): c is Record<string, unknown> => c !== null && c.state === "fail");
  if (failed.some((c) => typeof c.description === "string" && EXTERNAL_QUOTA.test(c.description))) return [];
  return failed.flatMap((c): string[] => {
    if (typeof c.name !== "string") return [];
    const clean = redactKnown(stripVTControlCharacters(c.name).replace(CHECK_NAME_CONTROL, ""));
    const name = Array.from(clean).slice(0, CHECK_NAME_MAX_CHARS).join("");
    return name === "" ? [] : [name];
  }).slice(0, CHECK_NAMES_MAX);
}

/**
 * 给 forge 记下「最近一轮失败的检查名」（#1413 从 withMergeEvents 里抽出，rebase 补救路径复用）：forge.prChecks 有实现时回一层
 * Proxy——原函数照原 forge 为 this 调用、参数和返回值原样，只是每调一次先清空、再按这一轮的返回值重算（见 failedCheckNames；先清空，
 * 所以原函数抛错的这一轮算空——抛出的错照旧交给 merge-checks 的 waitForChecks 去重试，这层包装自己不抛、也不改返回值）；没有实现时
 * 原样回同一个 forge（可选方法靠「存在与否」判断）。failed() 取最近一轮的快照：waitForChecks 的轮询里有 fail 的那一轮当场判定返回，
 * 所以留 PR 后取到的就是判定的那一轮——超时（还在跑或报错）、空列表（冲突）都是空。每次调用是一份独立的记录，多次进入
 * （untilAfterLimit 重跑）各记各的。
 * Remembers "the latest round's failed check names" for a forge (extracted from withMergeEvents by #1413, reused by the rebase
 * rescue path): when forge.prChecks is implemented it returns a Proxy layer — the original still runs with the original forge
 * as this, arguments and return value untouched — that only clears the record before each call and recomputes it from that
 * round's return (see failedCheckNames; cleared first, so a round whose original throws counts as none — the throw still
 * goes to merge-checks's waitForChecks to be retried, and this layer neither throws on its own nor changes the return value);
 * without one it returns the very same forge (optional methods are judged by presence). failed() is a snapshot of the latest
 * round: a polling round with a fail decides and returns at once, so what is read after the PR is left is the deciding round
 * — a timeout (still running or erroring) or an empty list (a conflict) reads empty. Each call is its own record, so
 * re-entering (an untilAfterLimit rerun) starts fresh.
 */
export function recordFailedChecks<F extends Pick<Forge, "prChecks">>(forge: F): { forge: F; failed(): string[] } {
  let failed: string[] = [];
  const recording = (orig: NonNullable<F["prChecks"]>): F => {
    const prChecks: NonNullable<F["prChecks"]> = (id, requiredOnly) => {
      failed = [];
      const checks = orig.call(forge, id, requiredOnly);
      failed = failedCheckNames(checks);
      return checks;
    };
    // Proxy 上 prChecks 以外的属性原样读。 / Every property on the Proxy but prChecks reads through unchanged.
    return new Proxy(forge, { get: (target, prop) => (prop === "prChecks" ? prChecks : Reflect.get(target, prop)) });
  };
  return { forge: forge.prChecks ? recording(forge.prChecks) : forge, failed: () => [...failed] };
}

/**
 * 给 finishMerge 传给 mergeWhenReady 的 deps 包上事件（S09b，#274；merge-flow.ts 不能改，ADR 0003）：mainBrokenHold /
 * humanMergeHold 返回非空（有 main-broken 议题、议题带 human-merge 标签，或列议题 / 读标签出错的 fail-closed）时记下 held，
 * 随后的 leaveForHuman 记 merge / policy（ADR 0007，和 rebase 补救里 held 经 mergeFailureClass 归 policy 一致，
 * human-merge 同口径 #641）；rebase 闭包已记过事件（rebaseRecorded）时传 null，一次失败一条事件；其余留 PR 记 merge
 * 阶段、类别交给分类器。检查失败留 PR 的那条事件带失败检查名（#1411）：forge 经 recordFailedChecks 包一层，记下最近一轮
 * 失败的检查名（rebase 补救路径自己建 mergeDeps、捕获不到这里包的 forge，rebase 阶段的事件由 main.ts 的 rebaseAndMerge 用
 * 同一个函数另包）。上面两条分支优先、都不带名字；其余留 PR 时最近一轮有失败的检查就带上 checks，没有（超时、检查已通过后
 * 因别的缘故留 PR、mergeRequires.checks 为 none 或 forge 没实现 prChecks）就不带。
 * Wrap the deps finishMerge hands mergeWhenReady with events (S09b, #274; merge-flow.ts can't change, ADR 0003): a non-empty
 * mainBrokenHold / humanMergeHold (an open main-broken ticket, the ticket's human-merge label, or the fail-closed listing /
 * label-read error) marks it held, and the following leaveForHuman records merge / policy (ADR 0007, matching held → policy
 * via mergeFailureClass on the rebase path; human-merge takes the same route, #641); when the rebase closure already
 * recorded one (rebaseRecorded) it passes null — one failure, one event; other leave-PR exits record the merge phase
 * with the class left to the classifier. The event for a failed check leaving the PR carries the failed check names (#1411):
 * the forge goes through recordFailedChecks, which remembers the latest round's failed names (the rebase rescue path
 * builds its own mergeDeps and can't capture the forge wrapped here, so main.ts's rebaseAndMerge wraps for the rebase-phase
 * event with the same function separately). The two branches above come first and carry no names; on the other leave-PR
 * exits the latest round's failed
 * checks go out as checks, and without any (a timeout, a leave for another reason after the checks passed, mergeRequires.checks
 * "none" or a forge without prChecks) the field is absent.
 */
export function withMergeEvents<D extends { forge: Pick<Forge, "prChecks">; leaveForHuman(reason: string): void; mainBrokenHold?(): unknown; humanMergeHold?(): unknown }>(
  d: D,
  leave: (reason: string, event: { phase: string; class?: FailureClass; checks?: string[] } | null) => void,
  rebaseRecorded: () => boolean,
): D {
  let held = false;
  // 最近一轮检查里失败的检查名，和包过的 forge 都从 recordFailedChecks 来（#1413 抽出）。 / The latest round's failed check names and the wrapped forge both come from recordFailedChecks (extracted by #1413).
  const { forge, failed } = recordFailedChecks(d.forge);
  const hold = d.mainBrokenHold;
  const humanHold = d.humanMergeHold;
  return {
    ...d,
    forge,
    mainBrokenHold:
      hold &&
      (() => {
        const h = hold.call(d);
        if (h) held = true;
        return h;
      }),
    humanMergeHold:
      humanHold &&
      (() => {
        const h = humanHold.call(d);
        if (h) held = true;
        return h;
      }),
    leaveForHuman: (reason: string) => {
      const checks = failed();
      if (rebaseRecorded()) leave(reason, null);
      else if (held) leave(reason, { phase: "merge", class: "policy" });
      else if (checks.length > 0) leave(reason, { phase: "merge", checks });
      else leave(reason, { phase: "merge" });
    },
  };
}
