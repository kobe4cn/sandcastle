// 教训沉淀（#1328，父议题 #1311）的数据层：控制器在门槛失败、验证不通过、评审打回三处各记一条失败观测，
// 同一个归类键累计 ≥2 次就生成一条候选规则（status: pending），供维护者在控制台（#1330 / #1331）修改后采纳
// 或驳回。候选文本由固定模板生成——不调模型、不读评审会话给出的规则文本（#1311 decided 第 1、2 条）——
// 而且候选永不自动生效（父议题的「决定（安全）」）；采纳 / 驳回 / 删除的写入也在这层（#1330，接口在
// src/console/actions.ts、页面在 #1331），采纳的规则按行进 lessons.md，LESSONS_MAX 上限的注入在 #1329。
// 候选文件是宿主机本地的 .sandcastle/lessons-candidates.json
// （ADR 0004 自举隔离：不进仓库），控制器和 sandpipe ui 两个进程会同时写它，所以写之前马上重读再合并，
// 只追加观测、只更新自己生成的候选的 count / issues，绝不覆盖维护者改过的 status 和文本。
// 本模块只放纯函数与读写；main.ts 的三处接线包在 try/catch 里，失败只打一行警告、不影响主流程。
// The lesson-learning data layer (#1328, parent #1311): the controller records one failure observation at each of
// three spots (gate failure, verify failures, review send-back); once the same classification key accumulates two
// or more, a candidate rule (status: pending) is proposed for a maintainer to edit and then adopt or reject in the
// console (#1330 / #1331). Candidate text comes from a fixed template — no model calls, no rule text read out of
// review sessions (#1311 decided notes 1 and 2) — and candidates never take effect automatically (the parent
// issue's security decision); the adopt / reject / delete writes live in this layer too (#1330 — endpoints in
// src/console/actions.ts, the page in #1331), with adopted rules landing in lessons.md line by line; the
// LESSONS_MAX-capped injection is #1329. The candidates file is the host-local
// .sandcastle/lessons-candidates.json (ADR 0004 bootstrapping isolation: never committed); the controller and
// sandpipe ui are two processes writing the same file, so each write rereads and merges immediately before it,
// only appending observations and only updating count / issues of candidates this process proposed — a
// maintainer-edited status or text is never overwritten. Pure functions and the read/write live here; main.ts's
// three call sites wrap recordLesson in try/catch so a failure only warns and never touches the main flow.

import { createHash } from "node:crypto";
import { readFileSync, statSync, type Stats } from "node:fs";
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

/** statLessonsFile 的三种结果：路径不存在、超过 LESSONS_FILE_MAX_BYTES、可以读。 / statLessonsFile's three outcomes: the path is missing, it is over LESSONS_FILE_MAX_BYTES, or it can be read. */
export type LessonsFileSize = "missing" | "oversized" | "ok";

/**
 * 读之前先 stat（#1399）：路径不存在回 "missing"（调用方按没有文件处理），超过 LESSONS_FILE_MAX_BYTES 回
 * "oversized"（调用方当 corrupt、不读——不再把超限的文件整份读进内存才判超限）；stat 的其他错误（权限、路径上
 * 某段不是目录等）照抛，口径与原来的读错误相同。不用 statSync 的 throwIfNoEntry: false：Node 22 上它把 ENOTDIR
 * 也压成 undefined，「路径上某段不是目录」会被当成没有文件悄悄放过去，要到写的时候才报错。用 statSync 不用
 * lstatSync：和 readFileSync 一样跟随符号链接，符号链接的行为不变；目录的 size 不到上限，照旧交给后面的
 * readFileSync 报 EISDIR。上限按字节算，与 LESSONS_MAX（注入字符上限）不是一回事。
 * Stats before reading (#1399): a missing path returns "missing" (callers treat it as no file), a size over
 * LESSONS_FILE_MAX_BYTES returns "oversized" (callers treat it as corrupt and never read — an over-limit file is no
 * longer loaded whole before being judged), and any other stat error (permissions, a path component that isn't a
 * directory…) throws exactly like the read error used to. Not statSync's throwIfNoEntry: false — on Node 22 it also
 * flattens ENOTDIR into undefined, so "a path component isn't a directory" would quietly pass as no file and only
 * blow up at write time. statSync rather than lstatSync: like readFileSync it follows symlinks, so symlink behaviour
 * is unchanged; a directory's size stays under the cap and still reaches readFileSync's EISDIR. The cap counts bytes,
 * which is a different thing from LESSONS_MAX (the injected-character cap).
 */
export function statLessonsFile(path: string): LessonsFileSize {
  let st: Stats;
  try {
    st = statSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw e;
  }
  return st.size > LESSONS_FILE_MAX_BYTES ? "oversized" : "ok";
}

/**
 * 读候选文件：先 stat 再读——没有文件回 null；坏 JSON、版本不对、observations / candidates 缺失或任何一项字段
 * 不对、超过 LESSONS_FILE_MAX_BYTES 都回 "corrupt"（调用方不覆盖、不生成候选，fail-closed），超限的文件不读；
 * 其他读错误（权限等）照抛，只有 ENOENT 算没有（照 readOnlyFile 的口径）。
 * Reads the candidates file after a stat: no file returns null; bad JSON, a wrong version, missing observations /
 * candidates or any malformed entry, or a file over LESSONS_FILE_MAX_BYTES all return "corrupt" (the caller must not
 * overwrite it or propose candidates — fail-closed), and an over-limit file is never read; any other read error
 * (permissions…) throws — only ENOENT counts as missing, following readOnlyFile.
 */
export function readLessonsFile(root: string): LessonsFile | null | "corrupt" {
  const path = join(configDir(root), LESSONS_CANDIDATES_FILE);
  let raw: string;
  try {
    const size = statLessonsFile(path);
    if (size === "missing") return null;
    if (size === "oversized") return "corrupt";
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  // stat 时还在上限内、读之前文件变大才走到这里。 / Only reached when the file grew after stat (it was within the cap then).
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
 * 样本洗完是空、或议题号为空时直接跳过——没有信息的观测不值得写盘。然后马上重读候选文件再归并、
 * 原子写（控制器与 sandpipe ui 并发写的窗口压到最小）；文件损坏时打一行警告、原文件不动、本轮不记
 * （fail-closed）。读写抛出的错误交给调用方的 try/catch——主流程不受影响。
 * Records one failure observation: sample and key both come from agent output (untrusted), so they go through the
 * injected redact (redactKnown in production) before truncation; an empty key or sample after redaction, or an
 * empty issue, skips the write — an information-free observation isn't worth a disk write. Then the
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

/** lessons.md（采纳后的规则，一行一条）在 .sandcastle/ 下的文件名。 / The lessons.md file name (one rule per line) under .sandcastle/. */
export const LESSONS_MD_FILE = "lessons.md";
/** 单条规则文本的码点上限：采纳时截到这里，快照展示也按它截。 / A rule text's code-point cap: adopted text is cut to this, and so is the snapshot's display copy. */
export const LESSON_RULE_MAX = 500;

/** lessons.md 里的一条规则：控制台采纳的带稳定 id；手写的行没有 marker（id 为 null，原样保留、不能按 id 删）。 / One rule in lessons.md: console-adopted ones carry a stable id; hand-written lines have no marker (id null — kept verbatim, not addressable by id). */
export interface LessonRule {
  id: string | null;
  text: string;
}

/** readLessonsMd 的返回：规则列表、整份原文（只供写回用，空行与手写行都在里面）和原文码点数（快照的 overLimit 用）。 / readLessonsMd's return: the rules, the whole raw text (write-back only — blank and hand-written lines live there), and the raw text's code-point count (for the snapshot's overLimit flag). */
export interface LessonsMd {
  rules: LessonRule[];
  raw: string;
  chars: number;
}

/** 采纳 / 驳回 / 删除的结果：corrupt 是任一份文件读不出结构（一个字节都不写），not-found 是 id 没找到，conflict 是候选已处理过，empty 是文本清洗后为空。 / The adopt / reject / delete result: corrupt means one file is unreadable (nothing written), not-found a missing id, conflict an already-handled candidate, empty a text that cleans to nothing. */
export type LessonWriteResult = { ok: true } | { ok: false; reason: "corrupt" | "not-found" | "conflict" | "empty" };

/** 控制台采纳行的固定形状：`- 文本 <!-- lesson:id -->`；没有 id 的手写行原样返回。 / The fixed shape of a console-adopted line: `- text <!-- lesson:id -->`; a hand-written line without an id comes back verbatim. */
export const renderRuleLine = (id: string | null, text: string): string =>
  id === null ? text : `- ${text} <!-- lesson:${id} -->`;

const RULE_LINE_RE = /^- (.+) <!-- lesson:([0-9a-f]{12}) -->$/;

/**
 * 读 lessons.md（root 是项目根，路径在本层内部拼）：先 stat 再读——没有文件回 null；超过 LESSONS_FILE_MAX_BYTES
 * 回 "corrupt"（照 readLessonsFile 的口径，超限的文件不读）；其他读错误（权限等）照抛。解析按行：去首尾空白后匹配
 * `- 文本 <!-- lesson:12位hex -->` 的算控制台采纳的规则，其余当手写行原样保留（id null），空行不进 rules；
 * 整份原文放 raw（含空行与手写行），写回时除采纳 / 删除的那一行外原样保留（#1360）。规则文本里可能出现伪造的
 * marker（采纳时已中和成零宽空格版），且正则的贪婪匹配取最后一处 marker——真 id 总是赢。
 * Reads lessons.md (root is the project root; the path is joined inside this layer) after a stat: no file returns
 * null; over LESSONS_FILE_MAX_BYTES returns "corrupt" (readLessonsFile's rule — an over-limit file is never read);
 * any other read error throws. Parsed line by line: after trimming, a line matching `- text <!-- lesson:12-hex -->` counts as
 * a console-adopted rule, anything else is a hand-written line kept verbatim (id null), and blank lines don't enter
 * rules — the whole raw text goes into raw (blank and hand-written lines included), which write-back keeps verbatim
 * except the one line adopt / delete touch (#1360). A forged marker inside a rule text (neutralized into its
 * zero-width-space form at adopt time) can't win — and the regex is greedy, taking the last marker, which is always the real one.
 */
export function readLessonsMd(root: string): LessonsMd | null | "corrupt" {
  const path = join(configDir(root), LESSONS_MD_FILE);
  let raw: string;
  try {
    const size = statLessonsFile(path);
    if (size === "missing") return null;
    if (size === "oversized") return "corrupt";
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  // stat 时还在上限内、读之前文件变大才走到这里。 / Only reached when the file grew after stat (it was within the cap then).
  if (raw.length > LESSONS_FILE_MAX_BYTES) return "corrupt";
  const rules: LessonRule[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    const m = RULE_LINE_RE.exec(line.trim());
    rules.push(m ? { id: m[2]!, text: m[1]! } : { id: null, text: line });
  }
  return { rules, raw, chars: [...raw].length };
}

/** 零宽空格：中和 marker 用。 / The zero-width space, for marker neutralization. */
const ZWSP = "\u200B";
/** marker 中和：`<!--` / `-->` 里插零宽空格——只做插入造不出新的 marker，规则文本里的假 marker 就地失效。 / Marker neutralization: a zero-width space inside `<!--` and `-->` — insertion alone can't create a new marker, so a forged one inside rule text dies in place. */
const neutralizeMarkers = (text: string): string =>
  text.replaceAll("<!--", `<!${ZWSP}--`).replaceAll("-->", `--${ZWSP}>`);

/**
 * 采纳文本的清洗（顺序照 #1089 的口径：先控制字符、再脱敏、再截断）：lessons.md 按行存，所以换行、制表符和
 * 其他控制字符（含 U+2028/2029）先换空格并压空白，再过传入的 redact、中和 marker，最后按码点截到
 * LESSON_RULE_MAX 并去首尾空白——中和放在截断前面，最终文本才硬性不超过上限，而截断只会删字，拼不出活的
 * marker。洗完是空串由调用方按 empty 拒掉。
 * Cleaning for adopted text (order per #1089: control characters first, then redact, then clip): lessons.md is
 * line-based, so newlines, tabs and other control characters (U+2028/2029 included) become spaces and whitespace
 * collapses first; then the injected redact and marker neutralization, and only then the code-point clip to
 * LESSON_RULE_MAX plus a trim — neutralizing before the clip keeps the final text hard-capped, and since clipping
 * only removes characters it can never reassemble a live marker. A text that cleans to "" is rejected as empty by
 * the caller.
 */
const cleanRuleText = (text: string, redact: (s: string) => string): string => {
  const flat = text.replace(ANSI_CSI, " ").replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();
  const clipped = [...neutralizeMarkers(redact(flat))].slice(0, LESSON_RULE_MAX).join("");
  return clipped.trim();
};

/** 原子写 lessons.md（writeOnlyAtomic：临时文件独占创建后改名，半截写不顶掉旧份）：接收整份文本原样写入，空行与手写行不动；全删空时正好写空文件。 / Atomic lessons.md write (writeOnlyAtomic: a temp file created exclusively, then renamed — a half-write never replaces the old one): takes the whole text and writes it verbatim, blank and hand-written lines untouched; deleting every rule lands exactly an empty file. */
const writeLessonsMd = (root: string, body: string): void => {
  writeOnlyAtomic(join(configDir(root), LESSONS_MD_FILE), body);
};

/** 采纳 / 删除共用的前置读：两份文件都重读一遍，任一份 corrupt 就整体作废（一个字节都不写）。 / The shared pre-read for adopt and delete: both files reread; if either is corrupt the whole operation bails (nothing gets written). */
const readLessonsState = (root: string): { file: LessonsFile; md: LessonsMd } | "corrupt" => {
  const read = readLessonsFile(root);
  if (read === "corrupt") return "corrupt";
  const md = readLessonsMd(root);
  if (md === "corrupt") return "corrupt";
  return {
    file: read ?? { version: 1, observations: [], candidates: [] },
    md: md ?? { rules: [], raw: "", chars: 0 },
  };
};

/** 把处理结果并回候选文件（两次读之间被并发改过也不丢）：这条 id 不见了就补回去，status 只翻自己这一个。 / Merges the new status back into the candidates file (nothing lost even when it changed between the two reads): a vanished entry is re-added, and only this one candidate's status flips. */
const withStatus = (file: LessonsFile, id: string, status: LessonStatus, entry: LessonCandidate): LessonsFile => {
  const candidates = file.candidates.some((c) => c.id === id)
    ? file.candidates.map((c) => (c.id === id ? { ...c, status } : c))
    : [...file.candidates, { ...entry, status }];
  return { ...file, candidates };
};

/**
 * 采纳候选（root 是项目根）：先重读两份文件，候选必须在且还是 pending——已处理过回 conflict、没找到回
 * not-found、任一份 corrupt 就一个字节都不写。规则文本取表单改过的 text，没有就用候选草稿；清洗后是空回
 * empty。lessons.md 已有这个 id 的行时不再追加（崩溃窗口里重试是安全的），否则在原文末尾追加一行——原文不以换
 * 行结尾先补一个，其余各行（含空行与手写行）原样保留（#1360）；lessons.md 先写，
 * 然后马上重读候选文件并合并（并发观测不丢）、把候选改成 adopted。写失败照抛给调用方（接口层回 500）。
 * Adopts a candidate (root is the project root): both files are reread first, and the candidate must exist and
 * still be pending — already handled returns conflict, a missing id not-found, a corrupt file on either side means
 * nothing is written. The rule text is the form-edited text or, absent that, the candidate draft; a text that
 * cleans to nothing returns empty. When lessons.md already carries this id the append is skipped (a crash-window
 * retry stays safe), otherwise one line is appended after the raw text — padded with a newline first when it
 * doesn't end in one, every other line (blank and hand-written included) kept verbatim (#1360); lessons.md goes
 * first, then the candidates file is reread
 * immediately and merged (concurrent observations survive) with the candidate marked adopted. Write errors throw to
 * the caller (the endpoint answers 500).
 */
export function adoptCandidate(root: string, id: string, text: string | undefined, redact: (s: string) => string): LessonWriteResult {
  const state = readLessonsState(root);
  if (state === "corrupt") return { ok: false, reason: "corrupt" };
  const target = state.file.candidates.find((c) => c.id === id);
  if (target === undefined) return { ok: false, reason: "not-found" };
  if (target.status !== "pending") return { ok: false, reason: "conflict" };
  const rule = cleanRuleText(text ?? target.text, redact);
  if (rule === "") return { ok: false, reason: "empty" };
  if (!state.md.rules.some((r) => r.id === id)) {
    const base = state.md.raw === "" || state.md.raw.endsWith("\n") ? state.md.raw : `${state.md.raw}\n`;
    writeLessonsMd(root, `${base}${renderRuleLine(id, rule)}\n`);
  }
  const reread = readLessonsFile(root);
  if (reread === "corrupt") return { ok: false, reason: "corrupt" };
  writeLessonsFile(root, withStatus(reread ?? { version: 1, observations: [], candidates: [] }, id, "adopted", target));
  return { ok: true };
}

/**
 * 驳回候选：还是 pending 的改成 rejected，同一类失败以后不再提出新候选（mergeCandidates 对 rejected 只加
 * count）。lessons.md 不动；两份文件照旧先重读，corrupt 就一个字节都不写。
 * Rejects a candidate: a pending one flips to rejected, and this failure class never proposes again
 * (mergeCandidates only counts rejected ones). lessons.md is untouched; both files are reread first all the same —
 * a corrupt one means nothing is written.
 */
export function rejectCandidate(root: string, id: string): LessonWriteResult {
  const state = readLessonsState(root);
  if (state === "corrupt") return { ok: false, reason: "corrupt" };
  const target = state.file.candidates.find((c) => c.id === id);
  if (target === undefined) return { ok: false, reason: "not-found" };
  if (target.status !== "pending") return { ok: false, reason: "conflict" };
  writeLessonsFile(root, withStatus(state.file, id, "rejected", target));
  return { ok: true };
}

/**
 * 删除已采纳的规则：lessons.md 里带这个 id 的行全删掉（在原文按行过滤：trim 后形状是规则行且 id 相同的都删，
 * 手写行里形状不对的假 marker 不会被误删）——没有这样的行（文件不存在也算）回 not-found，其余行（含空行与
 * 手写行）原样保留——候选改成 rejected（没有候选条目就只删行）。lessons.md 先写，然后马上重读候选文件再合并；
 * 那一步 corrupt 时行已删、候选仍是 adopted：重试 delete 会 not-found，驳回接口只认 pending 也回 conflict；
 * adopted 同样不会被重新提出，规则不会复活，只是状态标签没跟上（ADR 0021）。
 * Deletes an adopted rule: every lessons.md line carrying the id goes (filtered out of the raw text line by line —
 * anything that trims to a well-shaped rule line with this id, so a badly shaped forged marker in a hand-written
 * line is never deleted) — no such line (a missing file included) returns not-found, every other line (blank and
 * hand-written included) stays verbatim — and the candidate flips to rejected (with no
 * candidate entry, just the line goes). lessons.md is written first, then the candidates file is reread and merged
 * immediately; if that reread is corrupt the line is already gone but the candidate still adopted — a delete retry lands
 * not-found and the reject endpoint (pending only) answers conflict; an adopted candidate is never re-proposed
 * either, so the rule can't come back — only the status label lags (ADR 0021).
 */
export function deleteRule(root: string, id: string): LessonWriteResult {
  const state = readLessonsState(root);
  if (state === "corrupt") return { ok: false, reason: "corrupt" };
  if (!state.md.rules.some((r) => r.id === id)) return { ok: false, reason: "not-found" };
  const kept = state.md.raw.split("\n").filter((line) => {
    const m = RULE_LINE_RE.exec(line.trim());
    return m === null || m[2] !== id;
  });
  writeLessonsMd(root, kept.join("\n"));
  const target = state.file.candidates.find((c) => c.id === id);
  if (target === undefined) return { ok: true };
  const reread = readLessonsFile(root);
  if (reread === "corrupt") return { ok: false, reason: "corrupt" };
  writeLessonsFile(root, withStatus(reread ?? { version: 1, observations: [], candidates: [] }, id, "rejected", target));
  return { ok: true };
}
