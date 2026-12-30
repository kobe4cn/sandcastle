// 教训沉淀（#1328，父议题 #1311）的数据层：控制器在门槛失败、验证不通过、评审打回三处各记一条失败观测，
// 同一个归类键累计 ≥2 次就生成一条候选规则（status: pending），供维护者在控制台（#1330 / #1331）修改后采纳
// 或驳回。候选文本由固定模板生成——不调模型、不读评审会话给出的规则文本（#1311 decided 第 1、2 条）——
// 而且候选永不自动生效（父议题的「决定（安全）」），采纳后的规则进 lessons.md（本议题只留 LESSONS_MAX
// 上限常量，写入与注入在 #1329 / #1330）。候选文件是宿主机本地的 .sandcastle/lessons-candidates.json
// （ADR 0004 自举隔离：不进仓库），控制器和 sandpipe ui 两个进程会同时写它，所以写之前马上重读再合并，
// 只追加观测、只更新自己生成的候选的 count / issues，绝不覆盖维护者改过的 status 和文本。
// 本模块只放纯函数与读写；main.ts 的三处接线包在 try/catch 里，失败只打一行警告、不影响主流程。
// The lesson-learning data layer (#1328, parent #1311): the controller records one failure observation at each of
// three spots (gate failure, verify failures, review send-back); once the same classification key accumulates two
// or more, a candidate rule (status: pending) is proposed for a maintainer to edit and then adopt or reject in the
// console (#1330 / #1331). Candidate text comes from a fixed template — no model calls, no rule text read out of
// review sessions (#1311 decided notes 1 and 2) — and candidates never take effect automatically (the parent
// issue's security decision); adopted rules land in lessons.md (this issue only provides the LESSONS_MAX cap
// constant; writing and injection happen in #1329 / #1330). The candidates file is the host-local
// .sandcastle/lessons-candidates.json (ADR 0004 bootstrapping isolation: never committed); the controller and
// sandpipe ui are two processes writing the same file, so each write rereads and merges immediately before it,
// only appending observations and only updating count / issues of candidates this process proposed — a
// maintainer-edited status or text is never overwritten. Pure functions and the read/write live here; main.ts's
// three call sites wrap recordLesson in try/catch so a failure only warns and never touches the main flow.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeOnlyAtomic } from "./only-scope.ts";
import { configDir } from "./profile.ts";
import { t } from "./term.ts";

/** 失败来源：门槛失败 / 验证不通过 / 评审打回。 / Where the failure came from: gate, verify, or review send-back. */
export type LessonKind = "gate" | "verify" | "review";
/** 候选规则的状态：待维护者处理 / 已采纳 / 已驳回。 / A candidate's state: awaiting the maintainer, adopted, or rejected. */
export type LessonStatus = "pending" | "adopted" | "rejected";

/** 一条失败观测。 / One failure observation. */
export interface LessonObservation {
  /** 归类键（lessonKey 的产物；门槛键含原始步骤命令）。 / The classification key (from lessonKey; the gate key carries the raw step command). */
  key: string;
  kind: LessonKind;
  /** 失败样本（已脱敏截断的 agent 输出，以后也只能按纯文本展示）。 / The failure sample (redacted, truncated agent output — plain text only, forever). */
  sample: string;
  /** 观测到失败的议题号（字符串，照 events / merges 的记录口径）。 / The issue the failure was observed on (a string, matching how events / merges record it). */
  issue: string;
  /** 观测时间（ISO）。 / When it was observed (ISO). */
  at: string;
}

/** recordLesson 的入参：at 由 recordLesson 盖当前时间。 / recordLesson's input; at is stamped with the current time there. */
export type LessonObservationInput = Omit<LessonObservation, "at">;

/** 一条候选规则。 / One candidate rule. */
export interface LessonCandidate {
  /** 稳定短 id（键的 sha256 前 12 位 hex），控制台的采纳 / 驳回接口按它寻址。 / A stable short id (first 12 hex of the key's sha256); the console's adopt / reject calls address candidates by it. */
  id: string;
  /** 归类键，唯一；同 key 不出第二条候选。 / The classification key, unique; one candidate per key. */
  key: string;
  /** 固定模板生成的一句白话，维护者修改后才采纳。 / A plain sentence from the fixed template; the maintainer edits it before adopting. */
  text: string;
  /** 观测到这条候选的议题号（去重，照观测顺序）。 / Issues where it was observed (deduped, in observation order). */
  issues: string[];
  /** 累计出现次数（含已采纳 / 已驳回之后的——驳回的规律也值得看见）。 / Total occurrences (including after adoption / rejection — a rejected rule still recurring is worth seeing). */
  count: number;
  status: LessonStatus;
}

/** 候选文件的整体形状。 / The whole candidates file. */
export interface LessonsFile {
  version: 1;
  /** 失败观测流水，最多 LESSONS_OBS_MAX 条，超出从最旧的开始丢。 / The observation log, at most LESSONS_OBS_MAX entries, oldest dropped first. */
  observations: LessonObservation[];
  candidates: LessonCandidate[];
}

/** lessons.md（采纳后的规则）注入提示词的总长上限（#1311 决定 6），#1329 注入与 #1330 控制台共用。 / Cap for the total length of lessons.md (adopted rules) injected into a prompt (#1311 decision 6), shared by #1329 injection and #1330 console. */
export const LESSONS_MAX = 4000;
/** .sandcastle/ 下的候选文件名。 / The candidates file name under .sandcastle/. */
export const LESSONS_CANDIDATES_FILE = "lessons-candidates.json";
/** 观测流水上限：够归类用，又不让文件无限变大。 / Observation-log cap: enough to classify, without the file growing forever. */
export const LESSONS_OBS_MAX = 200;
/** 读取上限（字节）：超过当损坏处理——不整份读进内存，也不覆盖（fail-closed）。 / Read cap in bytes; over it counts as corrupt — the file isn't loaded whole nor overwritten (fail-closed). */
export const LESSONS_FILE_MAX_BYTES = 1_000_000;
/** 样本截断长度：先脱敏再截到这里。 / Sample truncation length; redact first, then cut to this. */
const LESSON_SAMPLE_MAX = 200;
/** 归类文本长度（码点）：够认出「同一类失败」，又不被样本尾部噪声带偏。 / Normalized-key length in code points: enough to recognize a recurring class, without tail noise steering it. */
const LESSON_KEY_MAX = 60;
/** 生成候选的最少出现次数。 / Minimum occurrences before a candidate is proposed. */
const LESSON_CANDIDATE_MIN = 2;
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** ANSI CSI 序列（彩色输出）：键取自 agent 输出，序列整段去掉，免得留下 m 这样的尾字母。 / An ANSI CSI sequence (colored output): keys come from agent output, so sequences go whole — no trailing "m" fragments left behind. */
const ANSI_CSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

/**
 * 门槛输出里最后一条 `$ ` 行的步骤名（照 gateFailedItems 的解析，但不套文案、不找失败行）：门槛是一整条
 * `&&` 串起来的命令，pnpm 每跑一步先打一行 `$ <命令>`，第一个失败终止整条链，所以最后一条 `$ ` 就是失败的
 * 那步。没有 `$ ` 行（不是 pnpm 的项目）或后面没有命令文本时回空串，调用方按「认不出失败类别」跳过。
 * The step name of the last `$ ` line in gate output (parsing like gateFailedItems, without the message wrapper or
 * failure-line hunt): the gate is one command chained with `&&`, pnpm echoes a `$ <command>` line before each step,
 * and the first failure terminates the chain, so the last `$ ` line is the failed step. Returns "" with no `$ ` line
 * (not a pnpm project) or no command text after it, for the caller to skip as an unclassifiable failure.
 */
export function gateStepKey(stdout: string): string {
  const lines = stdout.split("\n");
  let stepAt = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.startsWith("$ ")) {
      stepAt = i;
      break;
    }
  }
  if (stepAt < 0) return "";
  const step = lines[stepAt]!.slice(2).trim();
  if (step === "") return "";
  return [...step].slice(0, LESSON_SAMPLE_MAX).join("");
}

/**
 * 验证 / 评审样本的规范化文本：ANSI 彩色序列整段去掉，路径形 token（含 URL）整段去掉，数字、标点、符号、
 * 控制字符都换成空格，转小写、压空白，取前 LESSON_KEY_MAX 个码点。确定性归类（#1311 decided 第 2 条：
 * 不调模型），数字和路径不同、措辞相同的两次失败会落到同一个键。
 * The normalized text for verify / review samples: ANSI color sequences and path-like tokens (URLs included) are
 * removed whole; digits, punctuation, symbols and control characters become spaces; then lowercase, whitespace
 * collapsed, first LESSON_KEY_MAX code points. Deterministic classification (#1311 decided note 2: no model
 * calls) — two failures differing only in numbers and paths land on the same key.
 */
export function normalizeLessonText(sample: string): string {
  const collapsed = sample
    .replace(ANSI_CSI, " ")
    .replace(/[^\s]*[\\/][^\s]*/g, " ")
    .replace(/[^\p{L}\s]/gu, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return [...collapsed].slice(0, LESSON_KEY_MAX).join("");
}

/**
 * 归类键：门槛是 `gate:<失败步骤>`（认不出步骤回空串）；验证 / 评审是 `verify:` / `review:` 加规范化文本。
 * 空串表示「认不出失败类别」，recordLesson 会跳过，不让没有信息的观测挤进候选。
 * The classification key: `gate:<failed step>` for gates ("" when no step is identifiable); `verify:` / `review:`
 * plus the normalized text otherwise. "" means "unclassifiable", which recordLesson skips so an information-free
 * observation never crowds the candidates.
 */
export function lessonKey(kind: LessonKind, sample: string): string {
  if (kind === "gate") {
    const step = gateStepKey(sample);
    return step === "" ? "" : `gate:${step}`;
  }
  const norm = normalizeLessonText(sample);
  return norm === "" ? "" : `${kind}:${norm}`;
}

/** 候选的稳定短 id：键的 sha256 前 12 位 hex（URL 安全，跨进程一致）。 / A candidate's stable short id: the key's sha256, first 12 hex chars (URL-safe, identical across processes). */
export const lessonId = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 12);

/** 候选文本的固定模板（#1311 decided 第 1 条：控制器生成白话，维护者改后再采纳）。 / The fixed candidate-text template (#1311 decided note 1: the controller drafts plain wording; the maintainer edits before adopting). */
const candidateText = (key: string, sample: string): string =>
  key.startsWith("gate:")
    ? `提交前先跑通 \`${key.slice("gate:".length)}\``
    : `避免重复出现：${sample.replace(/\s+/g, " ").trim()}`;

/**
 * 归并（纯函数，不改传入的 file）：观测追加进流水并裁到 LESSONS_OBS_MAX；已有同 key 候选时 pending 的继续
 * 累积议题证据（去重），rejected / adopted 的只累加 count——不再重新提出，status 与维护者文本都不动；还没有
 * 候选且同 key 观测 ≥ LESSON_CANDIDATE_MIN 次时，按固定模板生成一条 pending 候选，issues 取观测里的去重议题号。
 * Merge (pure, the input file untouched): the observation joins the log, trimmed to LESSONS_OBS_MAX; with an
 * existing candidate of the same key, a pending one keeps collecting issue evidence (deduped) while rejected /
 * adopted ones only add to count — never re-proposed, status and maintainer text untouched; with no candidate yet
 * and at least LESSON_CANDIDATE_MIN observations of the key, a pending candidate is proposed from the fixed
 * template, its issues the deduped set from those observations.
 */
export function mergeCandidates(file: LessonsFile, obs: LessonObservation): LessonsFile {
  const observations = [...file.observations, obs].slice(-LESSONS_OBS_MAX);
  const at = file.candidates.findIndex((c) => c.key === obs.key);
  let candidates = file.candidates;
  if (at >= 0) {
    candidates = file.candidates.map((c, i) => {
      if (i !== at) return c;
      const issues = c.status === "pending" && !c.issues.includes(obs.issue) ? [...c.issues, obs.issue] : c.issues;
      return { ...c, count: c.count + 1, issues };
    });
  } else {
    const seen = observations.filter((o) => o.key === obs.key);
    if (seen.length >= LESSON_CANDIDATE_MIN) {
      candidates = [...file.candidates, {
        id: lessonId(obs.key),
        key: obs.key,
        text: candidateText(obs.key, obs.sample),
        issues: [...new Set(seen.map((o) => o.issue))],
        count: seen.length,
        status: "pending",
      }];
    }
  }
  return { version: 1, observations, candidates };
}

const isObservation = (v: unknown): v is LessonObservation =>
  isPlainObject(v) && typeof v.key === "string" && v.key !== ""
  && (v.kind === "gate" || v.kind === "verify" || v.kind === "review")
  && typeof v.sample === "string"
  && typeof v.issue === "string" && v.issue !== ""
  && typeof v.at === "string" && v.at !== "";

const isCandidate = (v: unknown): v is LessonCandidate =>
  isPlainObject(v) && typeof v.id === "string" && v.id !== ""
  && typeof v.key === "string" && v.key !== ""
  && typeof v.text === "string"
  && Array.isArray(v.issues) && v.issues.every((n) => typeof n === "string" && n !== "")
  && typeof v.count === "number" && Number.isSafeInteger(v.count) && v.count >= 0
  && (v.status === "pending" || v.status === "adopted" || v.status === "rejected");

/**
 * 读候选文件：没有文件回 null；坏 JSON、版本不对、observations / candidates 缺失或任何一项字段不对、超过
 * LESSONS_FILE_MAX_BYTES 都回 "corrupt"（调用方不覆盖、不生成候选，fail-closed）；其他读错误（权限等）照抛，
 * 只有 ENOENT 算没有（照 readOnlyFile 的口径）。
 * Reads the candidates file: no file returns null; bad JSON, a wrong version, missing observations / candidates or
 * any malformed entry, or a file over LESSONS_FILE_MAX_BYTES all return "corrupt" (the caller must not overwrite it
 * or propose candidates — fail-closed); any other read error (permissions…) throws — only ENOENT counts as missing,
 * following readOnlyFile.
 */
export function readLessonsFile(root: string): LessonsFile | null | "corrupt" {
  let raw: string;
  try {
    raw = readFileSync(join(configDir(root), LESSONS_CANDIDATES_FILE), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  if (raw.length > LESSONS_FILE_MAX_BYTES) return "corrupt";
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return "corrupt";
  }
  if (!isPlainObject(data)) return "corrupt";
  const { version, observations, candidates } = data;
  if (version !== 1 || !Array.isArray(observations) || !Array.isArray(candidates)) return "corrupt";
  if (!observations.every(isObservation) || !candidates.every(isCandidate)) return "corrupt";
  return { version: 1, observations, candidates };
}

/** 原子写候选文件（writeOnlyAtomic：临时文件独占创建后改名，半截写不顶掉旧份）。 / Atomic write of the candidates file (writeOnlyAtomic: a temp file created exclusively, then renamed — a half-write never replaces the old one). */
export function writeLessonsFile(root: string, file: LessonsFile): void {
  writeOnlyAtomic(join(configDir(root), LESSONS_CANDIDATES_FILE), `${JSON.stringify(file, null, 2)}\n`);
}

/**
 * 记一条失败观测：样本与键都来自 agent 输出（不可信），先过传入的 redact（生产传 redactKnown）再截断；键或
 * 样本洗完是空、或议题号不是安全整数时直接跳过——没有信息的观测不值得写盘。然后马上重读候选文件再归并、
 * 原子写（控制器与 sandpipe ui 并发写的窗口压到最小）；文件损坏时打一行警告、原文件不动、本轮不记
 * （fail-closed）。读写抛出的错误交给调用方的 try/catch——主流程不受影响。
 * Records one failure observation: sample and key both come from agent output (untrusted), so they go through the
 * injected redact (redactKnown in production) before truncation; an empty key or sample after redaction, or a
 * non-safe-integer issue, skips the write — an information-free observation isn't worth a disk write. Then the
 * candidates file is reread immediately, merged and atomically written (keeping the concurrent-writer window with
 * sandpipe ui as small as possible); a corrupt file warns once, stays untouched and skips this round's record
 * (fail-closed). Errors thrown by the read or write go to the caller's try/catch — the main flow is unaffected.
 */
export function recordLesson(root: string, obs: LessonObservationInput, redact: (s: string) => string): void {
  const sample = redact(obs.sample).slice(0, LESSON_SAMPLE_MAX).trim();
  const key = redact(obs.key).slice(0, LESSON_SAMPLE_MAX).trim();
  if (key === "" || sample === "" || obs.issue === "") return;
  const read = readLessonsFile(root);
  if (read === "corrupt") {
    console.warn(t(
      `  ⚠ ${LESSONS_CANDIDATES_FILE} 结构不对，这条教训没记、原文件没动；修好或删掉它后记录会继续`,
      `  ⚠ ${LESSONS_CANDIDATES_FILE} is malformed; this lesson wasn't recorded and the file was left untouched — fix or delete it and recording resumes`,
    ));
    return;
  }
  const observation: LessonObservation = { ...obs, key, sample, at: new Date().toISOString() };
  writeLessonsFile(root, mergeCandidates(read ?? { version: 1, observations: [], candidates: [] }, observation));
}
