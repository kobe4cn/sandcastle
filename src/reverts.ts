// 回滚记录（#1319，工厂总览二）：控制器每轮扫默认分支的提交信息，找出被 revert 的 PR，原子写进
// `.sandcastle/logs/reverts.json`；回滚率是纯函数 `revertRate`，按时间窗在控制器合并记录上算。趋势与
// 总览子议题经 `readReverts` / `revertRate` / `RevertRecord` 复用。提交信息是不可信输入：只用正则抽
// PR 号（1–7 位数字）和 40 位十六进制 sha，原文不落盘；git 失败只报给调用方、沿用旧文件，不挡调度
// （ADR 0018：控制台只读控制进程写下的文件，跑 git 放在控制器）。
// Revert records (#1319, factory-overview part 2): each pass the controller scans the default branch's commit
// messages for reverted PRs and atomically writes `.sandcastle/logs/reverts.json`; the revert rate is the pure
// function `revertRate`, computed over the controller's merge records within a time window. The trends and
// overview sub-issues reuse `readReverts` / `revertRate` / `RevertRecord`. Commit messages are untrusted input:
// only regex-extracted PR numbers (1-7 digits) and 40-hex shas ever land in the file, never raw text; git failures
// go back to the caller and keep the old file, never blocking scheduling (ADR 0018: the console only reads files
// the control process wrote, so running git lives in the controller).
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./delivery-state.ts";
import type { MergeRecord } from "./metrics.ts";
import { trySh } from "./shell.ts";

/** 回滚记录文件（控制器原子写，控制台只读）。 / The revert-records file (the controller writes it atomically; the console only reads). */
export const REVERTS_FILE = ".sandcastle/logs/reverts.json";

/** 一条回滚记录：被 revert 的 PR 号、revert 提交时间（ISO）、revert 提交自己的 sha。 / One revert record: the reverted PR number, the revert commit's time (ISO), and the revert commit's own sha. */
export type RevertRecord = { pr: string; at: string; sha: string };

/** 扫 git 的超时：比 shell.ts 的默认 10 分钟短——回滚扫描不值得挂住调度。 / The git-scan timeout: shorter than shell.ts's 10-minute default — a revert scan must never hold up scheduling. */
export const REVERT_SCAN_TIMEOUT_MS = 30_000;

/** 扫 git 的输出上限 64 MiB（#1400）：shell.ts 默认只有 1 MiB，提交正文很长的仓库 100 天的 git log 就有 1.6 MB，每轮都 ENOBUFS、回滚记录停在旧数（同 main.ts readDiff 的先例）；超过它照旧算 git 失败、沿用旧文件。 / The output cap for the git scan, 64 MiB (#1400): shell.ts defaults to 1 MiB, and in a repo with long commit bodies 100 days of git log came to 1.6 MB — every pass hit ENOBUFS and the revert records stayed stale (the same precedent as main.ts's readDiff); going over it still counts as a git failure and keeps the old file. */
export const REVERT_SCAN_MAX_BUFFER = 64 * 1024 * 1024;

/** 扫描窗口 100 天：覆盖趋势页最长的 90 天窗口。 / The scan window of 100 days covers the trends page's longest window, 90 days. */
const SCAN_WINDOW_DAYS = 100;

/** 单条提交信息只匹配前 8 KB，超长信息不吃匹配时间。 / Only the first 8 KB of a commit message is matched, so oversized messages cost no matching time. */
const BODY_MAX = 8192;

/** git log 的分段符与字段符（`--format=%H%x00%cI%x00%B%x1e`）。 / The git-log record and field separators (`--format=%H%x00%cI%x00%B%x1e`). */
const ENTRY_SEP = "\x1e";
const FIELD_SEP = "\x00";

/** PR 号：1–7 位数字（外面来的号一律过它，进文件前定死格式）。 / A PR number: 1-7 digits (every inbound number passes it, pinning the on-disk format). */
const PR_RE = /^\d{1,7}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;

// revert 的四种格式与一处排除，全部大小写不敏感（提交信息是人写的，大小写不作数）。
// The four revert formats plus one exclusion, all case-insensitive (messages are human-written; case means nothing).
/** revert 的 revert：标题以 `Revert "Revert` 开头的整条忽略。 / A revert of a revert: a title starting `Revert "Revert` skips the whole commit. */
const RE_REVERT_RE = /^revert\s*"\s*revert/i;
/** 标题 `Revert "<原标题>"`：取引号里的原标题。 / Title `Revert "<original>"`: the quoted original title. */
const QUOTE_RE = /^revert\s+"(.*)"/i;
/** 引号内容里的 `(#n)`：取最后一个（原标题按惯例以它结尾）。 / `(#n)` inside the quotes: the last one (original titles conventionally end with it). */
const QUOTED_PR_RE = /\(#(\d{1,7})\)/g;
/** 标题 `Revert #123`。 / Title `Revert #123`. */
const REVERT_SHORT_RE = /^revert\s+#(\d{1,7})\b/i;
/** 正文 `Reverts owner/repo#123`（owner/repo 可省，如 `Reverts #123`）。 / Body `Reverts owner/repo#123` (owner/repo optional, as in `Reverts #123`). */
const REVERTS_LINE_RE = /^\s*reverts\s+(?:[^\s#]+\/[^\s#]+)?#(\d{1,7})\b/im;
/** 正文 `This reverts commit <40 位 sha>`。 / Body `This reverts commit <40-hex sha>`. */
const REVERTS_COMMIT_RE = /this reverts commit\s+([0-9a-f]{40})/i;
/** sha→PR 映射：标题结尾的 `(#n)`（squash 合并惯例）。 / The sha→PR map: a trailing `(#n)` in the title (the squash-merge convention). */
const TAIL_PR_RE = /\(#(\d{1,7})\)\s*$/;
/** sha→PR 映射：正文行首的 `Merge pull request #n`（真合并提交）。 / The sha→PR map: a line-leading `Merge pull request #n` (a real merge commit). */
const MERGE_PR_RE = /^merge pull request #(\d{1,7})/im;

/** log 里的一段拆成一条提交；sha 或时间不合法的整段丢（提交信息是不可信输入）。 / One log chunk becomes one commit; a bad sha or time drops the whole chunk (commit messages are untrusted input). */
function commitOf(rawChunk: string): { sha: string; at: string; title: string; body: string } | undefined {
  // git 在 %x1e 之后还会补一个换行，所以除第一条外的段都以换行开头，先整段 trim 再分字段。 / git appends a newline after %x1e, so every chunk but the first starts with one — trim the whole chunk before splitting fields.
  const chunk = rawChunk.trim();
  const i = chunk.indexOf(FIELD_SEP);
  const j = i < 0 ? -1 : chunk.indexOf(FIELD_SEP, i + 1);
  if (j < 0) return undefined;
  const sha = chunk.slice(0, i).toLowerCase();
  const at = chunk.slice(i + 1, j);
  // 时间要能比较（revertRate 的窗口与先后都靠它），解析不了的按坏段丢。 / The time has to be comparable (revertRate's window and ordering depend on it); unparseable ones drop as broken chunks.
  if (!SHA_RE.test(sha) || !Number.isFinite(Date.parse(at))) return undefined;
  const body = chunk.slice(j + 1).slice(0, BODY_MAX);
  const nl = body.indexOf("\n");
  return { sha, at, title: (nl < 0 ? body : body.slice(0, nl)).trim(), body };
}

/**
 * 从提交信息认 revert 的是哪个 PR：按标题引号里的 `(#n)` → 标题 `Revert #n` → 正文 `Reverts` → 正文
 * `This reverts commit`（经 sha→PR 映射）的顺序取第一个认出的；认不出（sha 不在映射里）返回 undefined，
 * 不猜。
 * Recognize which PR a commit message reverts: first recognized of the quoted title's `(#n)`, the title's
 * `Revert #n`, the body's `Reverts`, and the body's `This reverts commit` (via the sha→PR map); unknown (sha not
 * in the map) returns undefined — never guessed.
 */
function revertTargetOf(title: string, body: string, prOfSha: Map<string, string>): string | undefined {
  const quoted = QUOTE_RE.exec(title);
  if (quoted) {
    // 引号内容里可能不止一个 (#n)（原标题本身带多个），按惯例取最后一个。 / The quoted content may hold several (#n) (the original title itself could); the convention takes the last.
    let last: string | undefined;
    for (const m of quoted[1].matchAll(QUOTED_PR_RE)) last = m[1];
    if (last !== undefined) return last;
  }
  const short = REVERT_SHORT_RE.exec(title);
  if (short) return short[1];
  const line = REVERTS_LINE_RE.exec(body);
  if (line) return line[1];
  const viaSha = REVERTS_COMMIT_RE.exec(body);
  if (viaSha) return prOfSha.get(viaSha[1].toLowerCase());
  return undefined;
}

/**
 * 从拼好的 git log（`%H\0%cI\0%B\x1e` 分条）认出所有被 revert 的 PR：先全量建 sha→PR 映射再识别 revert
 * （`This reverts commit` 指到的 sha 可能在日志任何位置）；同一 PR 多次 revert 只留最早一条；输出按 revert
 * 时间升序（merges.jsonl 同向，趋势读起来自然，并列保持日志原序）。
 * Recognize every reverted PR in a composed git log (entries of `%H\0%cI\0%B\x1e`): the full sha→PR map is built
 * before identifying reverts (`This reverts commit` can point anywhere in the log); several reverts of one PR keep
 * only the earliest; the output is ordered by revert time ascending (same direction as merges.jsonl, natural for
 * trends, with ties keeping log order).
 */
export function parseReverts(log: string): RevertRecord[] {
  const commits = log
    .split(ENTRY_SEP)
    .filter((chunk) => chunk.trim() !== "")
    .map(commitOf)
    .filter((c): c is NonNullable<ReturnType<typeof commitOf>> => c !== undefined);
  const prOfSha = new Map<string, string>();
  for (const c of commits) {
    // squash 合并的标题结尾 (#n) 优先，其次真合并提交的 Merge pull request #n。 / A squash merge's trailing title (#n) wins, then a real merge commit's Merge pull request #n.
    const m = TAIL_PR_RE.exec(c.title) ?? MERGE_PR_RE.exec(c.body);
    if (m) prOfSha.set(c.sha, m[1]);
  }
  const earliest = new Map<string, RevertRecord>();
  for (const c of commits) {
    if (RE_REVERT_RE.test(c.title)) continue;
    const pr = revertTargetOf(c.title, c.body, prOfSha);
    if (pr === undefined) continue;
    const prev = earliest.get(pr);
    if (!prev || Date.parse(c.at) < Date.parse(prev.at)) earliest.set(pr, { pr, at: c.at, sha: c.sha });
  }
  return [...earliest.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/**
 * 时间窗内的合并与被回滚计数（回滚率的分子与分母，#1321 工厂总览四要跨项目把分子分母相加后再除，比率
 * 不能先除后加）：分母是 `at` 落在 `[start, now]` 的控制器合并记录（时间解析不了的按不在窗内），分子是
 * 其中 PR 号出现在 reverts 里、且 revert 时间不早于合并时间的。
 * The merged and reverted counts inside a time window (the revert rate's numerator and denominator — #1321,
 * factory-overview part 4, must sum numerators and denominators across projects before dividing, and a rate
 * cannot be divided first and summed after): the denominator counts controller merge records whose `at` falls
 * in `[start, now]` (unparseable times count as outside), the numerator those whose PR appears in the reverts
 * with a revert time no earlier than the merge.
 */
export function revertCounts(merges: MergeRecord[], reverts: RevertRecord[], start: number, now: number): { merged: number; reverted: number } {
  // PR 号比较前都去掉 #（MergeRecord.pr 历史上带不带都有）。 / Strip a leading # before comparing (MergeRecord.pr has historically come both ways).
  const norm = (pr: string): string => (pr.startsWith("#") ? pr.slice(1) : pr);
  const revertTimes = new Map<string, number[]>();
  for (const r of reverts) {
    const t = Date.parse(r.at);
    if (!Number.isFinite(t)) continue;
    const key = norm(r.pr);
    const list = revertTimes.get(key);
    if (list) list.push(t);
    else revertTimes.set(key, [t]);
  }
  let merged = 0;
  let reverted = 0;
  for (const m of merges) {
    const at = Date.parse(m.at);
    if (!Number.isFinite(at) || at < start || at > now) continue;
    merged += 1;
    const times = revertTimes.get(norm(m.pr));
    if (times?.some((t) => t >= at)) reverted += 1;
  }
  return { merged, reverted };
}

/**
 * 时间窗内的回滚率：`revertCounts` 的 reverted / merged；窗内零合并没法算，返回 null；返回 0–1 小数。
 * The revert rate over a time window: `revertCounts`' reverted / merged; zero in-window merges can't produce a
 * rate and return null; the return is a 0-1 fraction.
 */
export function revertRate(merges: MergeRecord[], reverts: RevertRecord[], start: number, now: number): number | null {
  const c = revertCounts(merges, reverts, start, now);
  return c.merged === 0 ? null : c.reverted / c.merged;
}

/**
 * 读回回滚记录：文件缺失 / 读不了 / 坏 JSON / 顶层不是数组 / 项字段不是字符串或 PR 号不是 1–7 位数字，
 * 都按「没有」回空数组或跳过该项，不抛（观测数据，ADR 0009）。`maxBytes` 超上限整份回空——文件是控制器
 * 原子重写的整份 JSON，超大即是损坏，不给半份。
 * Read the revert records back: a missing / unreadable file, broken JSON, a non-array top level, items whose fields
 * aren't strings or whose PR isn't 1-7 digits — all count as "none" (empty array) or skip the item, never a throw
 * (observational data, ADR 0009). Over the `maxBytes` cap the whole file reads as empty — the controller atomically
 * rewrites it as one JSON document, so oversized means corrupt, and half a document isn't served.
 */
export function readReverts(root: string, maxBytes?: number): RevertRecord[] {
  let text: string;
  try {
    const file = join(root, REVERTS_FILE);
    if (maxBytes !== undefined && statSync(file).size > maxBytes) return [];
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: RevertRecord[] = [];
  for (const item of v) {
    const s = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
    if (s === null || typeof s.pr !== "string" || typeof s.at !== "string" || typeof s.sha !== "string" || !PR_RE.test(s.pr)) continue;
    out.push({ pr: s.pr, at: s.at, sha: s.sha });
  }
  return out;
}

/**
 * 原子写回滚记录（经 `writeJsonAtomic`，先临时文件再改名）：抛错由调用方处理（控制器只警告、沿用旧文件）。
 * Atomically write the revert records (via `writeJsonAtomic`, temp file then rename): errors are the caller's (the
 * controller only warns and keeps the old file).
 */
export function writeRevertsFile(root: string, list: RevertRecord[]): void {
  writeJsonAtomic(join(root, REVERTS_FILE), list);
}

/** 一轮回滚扫描的结果：成功带回头 sha 与是否跳过，失败带可打印的错误文本。 / One revert-scan pass's result: success carries the head sha and a skipped flag, failure a printable error text. */
export type RevertScan = { ok: true; head: string; skipped: boolean } | { ok: false; out: string };

/**
 * 扫一轮回滚记录：先 `rev-parse` 基线分支拿头 sha，与调用方记下的 `lastHead` 相同就跳过（git log 不便宜）；
 * 头变了才 `git log` 扫描窗口内的提交、交给 `parseReverts`、原子写 `reverts.json`。git 失败原样返回
 * `ok:false`（调用方只警告、旧文件不动、`lastHead` 不更新，下一轮自然重试）。
 * Scan one pass of revert records: `rev-parse` the base branch's head first, and a head equal to the caller's
 * `lastHead` skips the pass (git log isn't cheap); only a moved head runs `git log` over the scan window, hands the
 * result to `parseReverts`, and atomically writes `reverts.json`. A git failure returns `ok:false` as-is (the caller
 * only warns, the old file stays, `lastHead` isn't updated, so the next pass retries naturally).
 */
export function scanReverts(root: string, baseRef: string, lastHead: string | undefined): RevertScan {
  const head = trySh("git", ["-C", root, "rev-parse", baseRef], REVERT_SCAN_TIMEOUT_MS);
  if (!head.ok) return head;
  if (head.out === lastHead) return { ok: true, head: head.out, skipped: true };
  const log = trySh("git", ["-C", root, "log", baseRef, `--since=${SCAN_WINDOW_DAYS} days ago`, "--format=%H%x00%cI%x00%B%x1e"], REVERT_SCAN_TIMEOUT_MS, REVERT_SCAN_MAX_BUFFER);
  if (!log.ok) return log;
  writeRevertsFile(root, parseReverts(log.out));
  return { ok: true, head: head.out, skipped: false };
}
