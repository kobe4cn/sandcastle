// 合并前的复审（#70）：门槛失败后 fix 会话改了代码（有新提交）且门槛重跑通过时，起一次 re-review 会话只看 fix 新加的提交，
// 结论不是 merge 就留 PR；rebase 补救里 agent 解冲突后同样复审（#71）。这里只放纯函数，起会话和留 PR 在 main.ts（它加载时就跑主循环，没法单测）。
// Re-review before merging (#70): when the fix session after a failed gate changed code (new commits) and the gate rerun passed, a re-review session looks only at the fix's new commits,
// and anything other than merge leaves the PR open. The rebase fallback does the same after an agent resolved conflicts (#71). Only pure functions here; starting the session and leaving the PR live in main.ts (it runs the main loop on load, so it can't be unit-tested).

import type { Messages } from "./i18n.ts";
import { scanText, type Secret } from "./report-scan.ts";
import { redactSecrets } from "./redact.ts";
import { fenced } from "./review-context.ts";

/** agent 输出里 `<tag>…</tag>` 的内容（去掉首尾空白），没有时 undefined。 / The trimmed content of `<tag>…</tag>` in agent output, or undefined. */
export const tagged = (stdout: string, tag: string) =>
  new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(stdout)?.[1]?.trim();

/**
 * fix 前后的 HEAD 不同（fix 有新提交）时 review，相同时 skip。任一取不到（空串）时 unknown：没法确定 fix 改了什么，
 * 不再静默跳过复审，由调用方留 PR（#73）。
 * "review" when the HEADs before / after the fix differ (the fix committed), "skip" when equal. "unknown" when either is unreadable (empty):
 * what the fix changed can't be determined, so the re-review is no longer silently skipped; the caller leaves the PR open (#73).
 */
export function needsReReview(before: string, after: string): "skip" | "review" | "unknown" {
  if (before === "" || after === "") return "unknown";
  return before === after ? "skip" : "review";
}

/** 复审看的 diff：fix 前 HEAD 之后的提交和改动。 / The diff the re-review looks at: commits and changes after the pre-fix HEAD. */
export function fixDiffCmd(before: string): string {
  return `git log --oneline ${before}..HEAD && git diff ${before}..HEAD`;
}

/**
 * rebase 补救里要不要复审（#71）：要自动合并（merge）且起了解冲突 agent（文本冲突或完整性链断）才复审。
 * rebase 改写 sha，没法用「旧 HEAD..新 HEAD」判断有没有新改动，所以按是否起了 agent 判断；干净 rebase 和只 typecheck 留给人审的不复审。
 * Whether the rebase fallback needs a re-review (#71): only when auto-merging (merge) and a conflict-resolving agent ran (text conflict or broken integrity chain).
 * A rebase rewrites shas, so "old HEAD..new HEAD" can't tell whether anything changed; whether the agent ran decides instead. Clean rebases and typecheck-only PRs left for review get none.
 */
export function rebaseNeedsReReview({ conflicted, chainBroken, merge }: { conflicted: boolean; chainBroken: boolean; merge: boolean }): boolean {
  return merge && (conflicted || chainBroken);
}

/** rebase 复审看的 diff：rebase 前后分支提交的 range-diff（只看 rebase 带来的变化）。 / The rebase re-review's diff: a range-diff of the branch's commits before / after the rebase (only what the rebase changed). */
export function rebaseDiffCmd(oldBase: string, oldHead: string, newBase: string): string {
  return `git range-diff ${oldBase}..${oldHead} ${newBase}..HEAD`;
}

export type ReReview = { pass: boolean; summary: string };

/**
 * 只有 `<verdict>merge</verdict>` 算通过；没输出结论按不通过（fail-closed），摘要换成「复审没有输出结论」。
 * Only `<verdict>merge</verdict>` passes; no verdict counts as a fail (fail-closed) and the summary becomes "the re-review gave no verdict".
 */
export function reReviewVerdict(stdout: string, m: Messages): ReReview {
  const verdict = tagged(stdout, "verdict");
  if (verdict === undefined) return { pass: false, summary: m.reReviewNoVerdict };
  return { pass: verdict === "merge", summary: tagged(stdout, "review-summary") || m.noReviewSummary };
}

/**
 * 复审只评不改：复审前后 HEAD 不同（复审会话提交了改动）就按不通过处理，不看它给的结论，否则这些没经过门槛和评审的提交会跟着自动合并。
 * 复审前或复审后取不到 HEAD（空串）时同样不通过（fail-closed）。HEAD 相同时原样返回结论（#72）。
 * The re-review only reviews, never edits: if HEAD differs before / after it (the session committed), it fails regardless of its verdict,
 * otherwise those commits, which passed neither gate nor review, would be auto-merged. An unreadable HEAD (empty) before or after fails too (fail-closed).
 * When the HEADs match, the verdict is returned unchanged (#72).
 */
export function reReviewWithHeads(verdict: ReReview, before: string, after: string, m: Messages): ReReview {
  if (before === "" || after === "" || before !== after) return { pass: false, summary: m.reReviewCommitted(before, after) };
  return verdict;
}

/**
 * 验收结论。`humanMerge`（#718）是「需人合并」的原因（目前是依赖清单 / lockfile 变化的文件路径，以及 audit
 * 未通过时的 `"audit"`（#719））：clean 会话的
 * 结论由 withDependencyChanges 总是带上（没变化是空数组）；缺字段只表示旧记录或没检查过，自动合并判定要当需人
 * 合并处理。它不改 verdict 本身。
 * An acceptance verdict. `humanMerge` (#718) holds the "needs a human merge" reasons (currently the paths of changed
 * dependency manifests / lockfiles, plus `"audit"` when the audit failed (#719)): a clean session's verdict always
 * carries it via withDependencyChanges (an empty
 * array when nothing changed); a missing field only means an old record or no check, and the auto-merge decision must
 * treat it as needing a human merge. It never alters the verdict itself.
 */
export type AcceptVerdict = { verdict: "merge" | "revise" | "human"; report: string; humanMerge?: string[] };

/**
 * PR 验收会话（ADR 0017、#705）的结论：`<accept-verdict>merge</accept-verdict>` 是合并、`revise` 是打回；其余——
 * 标签缺失、值认不出——一律当 `human` 留给人（fail-closed，绝不当 merge）。出现多个结论标签且值不一致时当
 * `human`（防 PR 正文伪造的标签被当成结论，#712）。结论以后会被自动合并判定读
 * （#661 一带），判合并的解析不能落在不受保护的文件里，所以放在这里而不是验收会话的新模块。
 * 报告取 `<accept-report>`，没有时空串（由控制进程落盘 / 发 review，缺报告怎么补是它的事）。
 * The PR-acceptance session's verdict (ADR 0017, #705): `<accept-verdict>merge</accept-verdict>` merges and
 * `revise` sends it back; everything else — a missing tag or an unrecognized value — becomes `human` (fail-closed,
 * never merge). Multiple verdict tags with inconsistent values also become `human` (so a forged tag quoted from the
 * PR body can't pose as the verdict, #712). The verdict will feed the auto-merge decision (around #661), and parsing
 * for merge decisions may not live in an unprotected file, hence here rather than the acceptance session's new module.
 * The report comes from `<accept-report>`, empty when absent (the control process writes it out / posts the review;
 * making up for a missing report is its business).
 */
export function acceptVerdict(stdout: string): AcceptVerdict {
  // 取全部结论标签单独去重（tagged 只取第一个）：值不一致说明输出里有伪造或重复的标签，判 human（#712）。
  // 只 trim 不转小写：按原样比较，merge 和 Merge 算不一致（只会更严），单个 Merge 仍走下面认不出的分支。
  // Collect all verdict tags separately (tagged takes only the first): inconsistent values mean a forged or
  // duplicated tag in the output, so human (#712). Trim only, no lowercasing: compared as-is, merge and Merge count
  // as inconsistent (only stricter), and a lone Merge still falls into the unrecognized branch below.
  const values = new Set([...stdout.matchAll(/<accept-verdict>([\s\S]*?)<\/accept-verdict>/g)].map((m) => m[1].trim()));
  const raw = values.size === 1 ? [...values][0] : undefined;
  const verdict = raw === "merge" || raw === "revise" ? raw : "human";
  return { verdict, report: tagged(stdout, "accept-report") ?? "" };
}

/**
 * 把验收门槛的结果并进验收会话的结论（#658，ADR 0017：门槛对临时合并结果跑，失败用例由项目门槛脚本按
 * rerunMax 重跑一次后仍失败才退出非 0）。门槛失败（exitCode 非 0）强制 revise：会话给的不管是 merge 还是
 * human 都盖成 revise，绝不因门槛升级成 merge（fail-closed，与 acceptVerdict 同向）。门槛通过时结论原样——
 * 门槛通过不加分，结论仍由会话判。报告末尾追加「门槛」一节：通过 / 通过（有偶发失败，未新建议题——验收来源
 * 不开偶发失败议题，#720 验收意见 2：门槛输出来自不可信的 PR 代码，伪造的 GATE_FLAKY 不能让宿主机拿自己的
 * token 新建议题，只列重跑才过的文件，空清单不带尾巴）/ 失败（重跑后仍失败，打回，输出末尾约 3000 字进围栏块，
 * fenced 自适应正文里的反引号）。报告是落盘文件内容（不发平台），小节文案照 accept-session 的先例只用中文。
 * 像 acceptVerdict 一样放受保护文件里：门槛覆盖结论属判合并。
 * Merges the acceptance gate's result into the session's verdict (#658, ADR 0017: the gate runs on the temp merge,
 * and the project's gate script reruns the failing cases once per rerunMax — still failing after that is what exits
 * non-zero). A failed gate (non-zero exitCode) forces revise: whatever the session said, merge or human, becomes
 * revise — the gate never upgrades anything to merge (fail-closed, same direction as acceptVerdict). A passed gate
 * leaves the verdict as-is — a pass earns no verdict bonus. The report gains a "gate" section at its end: passed /
 * passed (with flaky failures, no ticket — the acceptance source opens no flaky tickets, #720 acceptance review
 * item 2: the gate output is untrusted PR code, and a forged GATE_FLAKY must not make the host open tickets with its
 * own token; only the rerun-passed files are listed, an empty list leaves no tail) / failed (still failing after the
 * rerun, sent back; the last ~3000 characters of the output inside a fenced block whose fence adapts to backticks
 * in the body). The report is on-disk content (never posted), so the section wording is Chinese-only, following the
 * accept-session precedent. Living in a protected file like acceptVerdict: a gate overriding the verdict is a merge
 * decision.
 */
export function withGate(v: AcceptVerdict, gate: { exitCode: number; output: string; flaky?: string[] }): AcceptVerdict {
  const verdict = gate.exitCode === 0 ? v.verdict : "revise";
  let body: string;
  if (gate.exitCode !== 0) {
    body = `失败（重跑后仍失败，打回）：\n\n${fenced(gate.output.trim().slice(-3000))}`;
  } else if (gate.flaky) {
    // 清单为空（输出带 GATE_FLAKY 但按项目正则没匹配到文件，多半是伪造的行）时不带空尾巴，仍标明「有偶发失败」。
    // An empty list (GATE_FLAKY in the output but the project's regex matched no files, most likely a forged line)
    // leaves no dangling clause, still marked "with flaky failures".
    body = gate.flaky.length
      ? `通过（有偶发失败，未新建议题）：重跑才过的文件：${gate.flaky.map((f) => `\`${f}\``).join("、")}`
      : "通过（有偶发失败，未新建议题）";
  } else {
    body = "通过";
  }
  const section = `### 门槛\n\n${body}`;
  return { verdict, report: v.report ? `${v.report}\n\n${section}` : section };
}

/** 一条 diff 新增行：文件（带引号的先解开、再去 b/ 前缀）、新文件里的行号（从 1 起）和行内容（去掉开头的 +）。 / One added diff line: the file (a quoted path is unwrapped first, then the b/ prefix stripped), its 1-based line in the new file and the text (leading + removed). */
export type AddedLine = { file: string; line: number; text: string };

/** C 风格转义 `\x` → 字节值：git 对控制字符的写法。 / C-style escape `\x` → byte value: git's spelling of control characters. */
const GIT_ESCAPES = new Map<string, number>([
  ["a", 7],
  ["b", 8],
  ["f", 12],
  ["n", 10],
  ["r", 13],
  ["t", 9],
  ["v", 11],
]);

/**
 * 解开 git 对特殊路径的 C 风格引号（`"b/\346\226\207.ts"` → `文.ts`，core.quotePath=true 的默认输出，#729）：
 * 去首尾引号后按字节收集——普通字符 UTF-8 编码进字节数组，`\"` `\\`、`\a` `\b` `\f` `\n` `\r` `\t` `\v` 和
 * `\ooo` 八进制各解出一个字节——最后按 UTF-8 解回字符串。git 不会输出别的转义；万一出现，`\x` 按字面 x 算
 * （fail-soft，不丢内容）。`/dev/null` 从不带引号，不经过这里。
 * Unwraps git's C-style quoting of special paths (`"b/\346\226\207.ts"` → `文.ts`, what core.quotePath=true prints
 * by default, #729): strips the surrounding quotes and collects byte-wise — plain characters are UTF-8 encoded into
 * the byte array, `\"` `\\`, `\a` `\b` `\f` `\n` `\r` `\t` `\v` and `\ooo` octal each resolve to one byte — then
 * decodes back as UTF-8. Git never emits other escapes; should one appear, `\x` counts as a literal x (fail-soft,
 * nothing dropped). `/dev/null` never comes quoted and doesn't pass through here.
 */
function unquoteGitPath(s: string): string {
  const body = s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c !== "\\") {
      // 按码点收：代理对（emoji 之类的文件名）拆成两半各编码一次会变成替换字符。
      // Collect by code point: encoding each half of a surrogate pair (an emoji file name, say) separately would
      // produce replacement characters.
      const ch = String.fromCodePoint(body.codePointAt(i) ?? c.charCodeAt(0));
      bytes.push(...Buffer.from(ch, "utf8"));
      i += ch.length - 1;
      continue;
    }
    // 结尾落单的反斜杠按字面算。 / A lone trailing backslash counts as a literal one.
    const esc = body[i + 1];
    if (esc === undefined) {
      bytes.push(0x5c);
      continue;
    }
    i++;
    if (esc === '"' || esc === "\\") {
      bytes.push(esc.charCodeAt(0));
      continue;
    }
    const control = GIT_ESCAPES.get(esc);
    if (control !== undefined) {
      bytes.push(control);
      continue;
    }
    const oct = /^[0-7]{1,3}/.exec(body.slice(i));
    // git 不会输出别的转义；万一出现，\x 按字面 x 算（fail-soft，不丢内容）。
    // Git never emits other escapes; should one appear, \x counts as a literal x (fail-soft, nothing dropped).
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += oct[0].length - 1;
    } else {
      bytes.push(esc.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * 解析 `git diff -U0` 输出、取出所有新增行（#717，纯函数）。按状态解析：`diff --git` 头（以及补丁开头）进
 * 「段头」状态，只有在段头状态下 `+++ ` / `--- ` 才当文件头——文件取自 `+++ b/<path>`（git 对含空格的路径
 * 会在行末追加一个 TAB、先去掉），路径含特殊字符时
 * git 输出成 C 风格带引号的 `"b/…"`（core.quotePath=true 时中文文件名是八进制转义），先 `unquoteGitPath`
 * 解引号再去 `b/`；遇到 `+++ /dev/null`（文件被删，只有删除行）整个文件跳过；`@@ -a,b +c,d @@` 头进
 * 「hunk」状态，新文件行号从 `c` 起、每收一条 `+` 行加一。hunk 状态里所有 `+` 开头的行都是新增行，包括
 * 内容以 `++ ` 开头、在 diff 里显示成 `+++ …` 的行——不能当成文件头，否则扫描被绕过、密钥还会被当成文件名
 * 写进报告（fail-closed）。`Binary files … differ` 的段没有 `+++` 头，自然一段都跳过。`diff --git` 头重置
 * 当前文件，防止上一段的残留误挂到下一段。
 * Parses `git diff -U0` output into every added line (#717, pure), as a state machine: a `diff --git` header (and
 * the start of the patch) enters the "section header" state, and only there are `+++ ` / `--- ` read as file
 * headers — the file comes from `+++ b/<path>` (the TAB git appends at the end of the line for a path
 * containing spaces is stripped first); a path with special characters is printed by git as a C-style-quoted
 * `"b/…"` (Chinese file names octal-escaped under core.quotePath=true), unwrapped with `unquoteGitPath` before the
 * `b/` strip; a `+++ /dev/null` (a deleted file, removals only) skips the whole file; an `@@ -a,b +c,d @@` header
 * enters the "hunk" state, the new-file line number starting at `c` and advancing by one per collected `+` line.
 * Inside a hunk every line starting with `+` is an added line, including one whose content starts with `++ ` and so
 * shows as `+++ …` in the diff — taking it for a file header would bypass the scan and even write the secret into
 * the report as a file name (fail-closed). A `Binary files … differ` section has no `+++` header and is skipped
 * whole. The `diff --git` header resets the current file so leftovers from one section can't attach themselves
 * to the next.
 */
export function addedLines(patch: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file = "";
  let line = 0;
  let inHunk = false;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = "";
      inHunk = false;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      // 段头状态：只有这里才认 +++ 文件头。 / Section-header state: the only place a +++ file header is recognised.
      if (raw.startsWith("+++ ")) {
        const path = raw.slice(4);
        // git 对含空格的路径会在 +++ 行末追加一个 TAB（带引号、不带引号都会加）：先去掉这一个 TAB，带引号的
        // 路径才以 " 结尾、解引号才对，不带引号的路径末尾也不带 TAB。路径本身可能以空格结尾，所以只去这一
        // 个 TAB、不 trim。 / git appends a TAB at the end of the +++ line for a path containing spaces (quoted
        // or not): strip that single TAB first — only then does a quoted path end with " for unquoting, and an
        // unquoted path carry no trailing TAB. A path may itself end in a space, so strip this one TAB only, never trim.
        const pathNoTab = path.endsWith("\t") ? path.slice(0, -1) : path;
        if (pathNoTab === "/dev/null") {
          // /dev/null 是删除文件：没有新增行，清空当前文件、整个文件跳过（连 --- 头都不看）。 / /dev/null is a
          // deletion: no added lines; the current file is cleared and the whole file skipped (the --- header isn't looked at).
          file = "";
        } else {
          // 特殊字符路径带引号：先解引号再去 b/（不去引号会把 "b/… 整段当路径写进报告）。 / A special-character
          // path comes quoted: unwrap the quotes before stripping b/ (skipping that would carry the whole "b/… into
          // the report as the path).
          const plain = pathNoTab.startsWith('"') ? unquoteGitPath(pathNoTab) : pathNoTab;
          file = plain.startsWith("b/") ? plain.slice(2) : plain;
        }
      }
      continue;
    }
    if (file === "" || !raw.startsWith("+")) continue;
    out.push({ file, line, text: raw.slice(1) });
    line++;
  }
  return out;
}

/** 一处 diff 密钥命中：位置和规则名进报告，value 只用来遮盖、绝不进任何输出。 / One diff secret hit: the position and rule name go into the report; the value only serves redaction and never reaches any output. */
export type DiffSecretHit = { file: string; line: number; rule: string; value: string };

/**
 * 固定的常见密钥格式规则（#717）：规则名 → 正则。没有现成的发版前模式扫描规则，这组照父议题 #660 的决定
 * 列常见平台凭据格式；匹配只做格式判断、不验证有效性。`private-key` 只匹配 PEM 头一行，不读钥体。
 * The fixed common secret-format rules (#717): rule name → regex. There is no pre-existing pre-release pattern-scan
 * rule set, so this list follows parent #660's decision on common platform credential formats; a match judges the
 * format only, never validity. `private-key` matches the PEM header line only, not the key body.
 */
const SECRET_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["github-token", /gh[pousr]_[A-Za-z0-9]{36,}/g],
  ["github-pat", /github_pat_[A-Za-z0-9_]{22,}/g],
  ["gitlab-token", /glpat-[A-Za-z0-9_-]{20,}/g],
  ["aws-access-key", /AKIA[0-9A-Z]{16}/g],
  ["anthropic-key", /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ["slack-token", /xox[baprs]-[A-Za-z0-9-]{10,}/g],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
];

/**
 * 对 diff 的新增行扫密钥（#717，纯函数）：每行先过 `scanText` 的已知凭据值扫描（规则名取键名），再逐条
 * 固定格式规则匹配（同行多处命中各报一条）。命中按解析顺序返回（文件、行）。`value` 只用来事后遮盖
 * （withSecretScan），不进报告、日志或异常消息。agentApp 现签的 token 不在已知值里，靠 `github-token`
 * 格式规则兜底。
 * Scans the diff's added lines for secrets (#717, pure): each line first goes through `scanText`'s known-credential
 * values (the rule name being the key name), then through each fixed format rule (several matches on one line each
 * report one hit). Hits return in parse order (file, line). The `value` serves only the later redaction
 * (withSecretScan) and never reaches the report, logs or error messages. agentApp's freshly minted tokens aren't
 * among the known values; the `github-token` format rule is the backstop there.
 */
export function scanDiffSecrets(patch: string, known: readonly Secret[]): DiffSecretHit[] {
  const byKey = new Map(known.map((s) => [s.key, s.value]));
  const hits: DiffSecretHit[] = [];
  for (const { file, line, text } of addedLines(patch)) {
    for (const hit of scanText(text, known)) hits.push({ file, line, rule: hit.key, value: byKey.get(hit.key) ?? "" });
    for (const [rule, re] of SECRET_PATTERNS) {
      for (const m of text.matchAll(re)) hits.push({ file, line, rule, value: m[0] });
    }
  }
  return hits;
}

/**
 * 报告里的路径：反引号换成单引号、换行转义成 \n / \r，免得破坏行内代码或把一条列表项拆成多行。
 * A path in the report: backticks become single quotes and newlines are escaped as \n / \r, so the inline code
 * isn't broken and one list item never spans several lines.
 */
const safe = (p: string): string => p.replace(/`/g, "'").replace(/\r/g, "\\r").replace(/\n/g, "\\n");

/**
 * 把 diff 密钥扫描的结果并进验收结论（#717，ADR 0017：在会话结论之上加确定性的密钥扫描）：有命中时结论
 * 强制 `revise`（会话给的 merge 或 human 都盖掉，只往严里改、与 withGate 同向，fail-closed），报告先过
 * `redactSecrets` 遮掉 agent 报告里可能引用的命中值、再追加「密钥扫描」一节——每条命中只写 `文件:行` 和
 * 规则名，绝不写命中内容。无命中时结论不变、报告不遮，同一节写「未发现」。文案照 withGate 只用中文
 * （报告是落盘内容，不走 t() / Messages）。放受保护文件里：覆盖结论属判合并逻辑（ADR 0004）。
 * Merges the diff secret scan's result into the acceptance verdict (#717, ADR 0017: a deterministic secret scan on
 * top of the session's verdict): any hit forces `revise` (a session's merge or human is overridden — only ever
 * stricter, same direction as withGate, fail-closed), and the report first passes `redactSecrets` so hit values the
 * agent's report may quote are masked, then gains a "secret scan" section — each hit states only `file:line` and the
 * rule name, never the matched content. No hits leave the verdict unchanged and the report unredacted, the same
 * section saying "none found". Like withGate the wording is Chinese-only (the report is on-disk content and skips
 * t() / Messages). Protected file, like withGate: overriding the verdict is a merge decision (ADR 0004).
 */
export function withSecretScan(v: AcceptVerdict, hits: readonly DiffSecretHit[]): AcceptVerdict {
  const values = hits.map((h) => h.value);
  const body = hits.length
    ? `发现 ${hits.length} 处（只写文件和行，不回显命中内容）：\n${hits.map((h) => `- \`${safe(h.file)}:${h.line}\` ${h.rule}`).join("\n")}`
    : "未发现";
  // 整节再过一遍 redactSecrets 兜底：万一解析把命中值带进了路径，也不会写进报告。
  // The whole section also passes redactSecrets as a backstop: should parsing ever carry a hit value into a path, it
  // still never reaches the report.
  const section = redactSecrets(`### 密钥扫描\n\n${body}`, values);
  const redacted = redactSecrets(v.report, values);
  return { verdict: hits.length ? "revise" : v.verdict, report: redacted ? `${redacted}\n\n${section}` : section };
}

/** lockfile 的文件名（按 basename 认，任意子目录都算）。 / Lockfile names (matched by basename, any subdirectory). */
const LOCKFILE_NAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
]);

/**
 * 依赖清单的文件名（按 basename 认）；`requirements*.txt` 另用正则。npm / yarn / pnpm 的 registry 与安装钩子
 * 配置（`.npmrc`、`.yarnrc`、`.yarnrc.yml`、`pnpm-workspace.yaml`、`.pnpmfile.cjs`）也算清单（#736，#743）——
 * 它们能改安装来源、装钩子，和升级依赖一个量级。
 * Dependency manifest names (by basename); `requirements*.txt` goes through a regex. The npm / yarn / pnpm registry
 * and install-hook configs (`.npmrc`, `.yarnrc`, `.yarnrc.yml`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`) count as
 * manifests too (#736, #743) — they can change where packages come from or hook installs, on par with upgrading a
 * dependency.
 */
const MANIFEST_NAMES = new Set([
  "package.json",
  "pyproject.toml",
  "Pipfile",
  "Cargo.toml",
  "go.mod",
  "Gemfile",
  "composer.json",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "pnpm-workspace.yaml",
  ".pnpmfile.cjs",
]);

/** 一个依赖清单或 lockfile 的变化：路径、种类，清单的 hunk 内增删行（带 + / - 前缀；lockfile 为空）。 / One dependency manifest or lockfile change: path, kind, and for a manifest the hunk's added / removed lines (with their + / - prefix; empty for a lockfile). */
export type DependencyChange = { file: string; kind: "manifest" | "lockfile"; lines: string[] };

/** 按 basename 判断路径是不是 lockfile / 依赖清单，都不是时 undefined。 / Classifies a path by basename as lockfile / manifest, or undefined. */
function dependencyKind(path: string): DependencyChange["kind"] | undefined {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (LOCKFILE_NAMES.has(base)) return "lockfile";
  if (MANIFEST_NAMES.has(base) || /^requirements.*\.txt$/.test(base)) return "manifest";
  return undefined;
}

/**
 * 从 `diff --git a/x b/x` 头取路径（去 b/ 前缀）。带引号时两边各是一个 C 风格引号串，取第二个解开；不带引号时
 * `--no-renames` 下两边路径相同，按长度对半切（路径带空格也切得对）。
 * Takes the path from a `diff --git a/x b/x` header (b/ prefix stripped). Quoted, each side is one C-style quoted
 * string and the second is unwrapped; unquoted, both sides are equal under `--no-renames`, so the header is split in
 * half by length (correct even for paths with spaces).
 */
function diffHeaderPath(rest: string): string {
  let b: string;
  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length && rest[i] !== '"') i += rest[i] === "\\" ? 2 : 1;
    b = rest.slice(i + 2);
  } else {
    b = rest.slice(Math.ceil(rest.length / 2));
  }
  const plain = b.startsWith('"') ? unquoteGitPath(b) : b;
  return plain.startsWith("b/") ? plain.slice(2) : plain;
}

/**
 * 找出 diff（`git diff --no-renames -U0`）里改到的依赖清单与 lockfile（#718，纯函数，ADR 0017：新增或升级依赖、
 * 含 lockfile 改动的留给人）。照 addedLines 的段头 / hunk 状态机解析：路径从 `diff --git` 头取（Binary 段和
 * 删除文件也有这个头，所以都认得出），段头状态里的 `+++ ` / `--- ` 文件头（非 /dev/null）更明确、有就以它为准；
 * 带引号的路径先解引号再取 basename——认不出等于放行。新增、修改、删除都算；清单的 lines 收 hunk 内所有 `+` /
 * `-` 行（内容以 `++` / `--` 开头的也算），跳过 `\ No newline at end of file`；lockfile 的 lines 为空。改了
 * 清单里非依赖部分（如 scripts）也算——宁严勿松。按 diff 里的顺序返回，同一文件只出现一次。
 * Finds the dependency manifests and lockfiles a diff (`git diff --no-renames -U0`) touches (#718, pure, ADR 0017:
 * added or upgraded dependencies, lockfile changes included, are left to a human). Parsed with addedLines' section
 * header / hunk state machine: the path comes from the `diff --git` header (binary sections and deletions have it
 * too, so they're recognised), and a `+++ ` / `--- ` file header (not /dev/null) in the section-header state is more
 * explicit and wins when present; quoted paths are unwrapped before taking the basename — failing to recognise one
 * would let it through. Additions, modifications and deletions all count; a manifest's lines collect every `+` / `-`
 * line inside hunks (including content starting with `++` / `--`), skipping `\ No newline at end of file`; a
 * lockfile's lines are empty. Touching a manifest's non-dependency parts (scripts, say) counts too — strict over
 * lenient. Returned in diff order, each file once.
 */
export function dependencyChanges(patch: string): DependencyChange[] {
  const out: DependencyChange[] = [];
  let current: DependencyChange | undefined;
  let inHunk = false;
  // 段结束（下一个 diff --git 或补丁末尾）时才登记，免得文件头改写路径前就先按 diff --git 头记下。
  // Register only when a section ends (the next diff --git or the end of the patch), so the path isn't recorded from
  // the diff --git header before a file header refines it.
  const flush = () => {
    if (current && !out.some((c) => c.file === current?.file)) out.push(current);
    current = undefined;
  };
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      flush();
      inHunk = false;
      const file = diffHeaderPath(raw.slice("diff --git ".length));
      const kind = dependencyKind(file);
      current = kind ? { file, kind, lines: [] } : undefined;
      continue;
    }
    if (/^@@ -\d+(?:,\d+)? \+\d+/.test(raw)) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      // 段头状态：+++ / --- 文件头给出明确路径。 / Section-header state: a +++ / --- file header gives an explicit path.
      const header = /^(?:\+\+\+|---) (.*)$/.exec(raw);
      if (header && header[1] !== "/dev/null") {
        const plain = header[1].startsWith('"') ? unquoteGitPath(header[1]) : header[1];
        const file = /^[ab]\//.test(plain) ? plain.slice(2) : plain;
        const kind = dependencyKind(file);
        // 只在认得出时改写：两处路径有一处认出依赖文件就算（宁严勿松）。
        // Only overwrite when recognised: either path naming a dependency file is enough (strict over lenient).
        if (kind) current = { file, kind, lines: current?.lines ?? [] };
      }
      continue;
    }
    if (current?.kind === "manifest" && (raw.startsWith("+") || raw.startsWith("-"))) current.lines.push(raw);
  }
  flush();
  return out;
}

/** 依赖变化节里每个清单最多列的增删行数。 / The most added / removed lines listed per manifest in the dependency section. */
const DEPENDENCY_LINES_MAX = 50;

/**
 * 值是凭据的配置文件（按 basename 认，#736，#743）：`.npmrc`（npm）、`.yarnrc.yml`（yarn berry）与 `.yarnrc`
 * （yarn v1）。这三个文件的增删行原样列出会把令牌贴进 PR 评论，行级遮盖（`maskAuthValues` /
 * `maskYarnrcAuthValues`）只对它们生效。
 * Config files whose values carry credentials (by basename, #736, #743): `.npmrc` (npm), `.yarnrc.yml` (yarn
 * berry) and `.yarnrc` (yarn v1). Listing their lines verbatim would paste tokens into the PR comment; the
 * line-level masking (`maskAuthValues` / `maskYarnrcAuthValues`) applies to these only.
 */
const AUTH_CONFIG_NAMES = new Set([".npmrc", ".yarnrc.yml", ".yarnrc"]);

/**
 * 把一行 `.npmrc` / `.yarnrc.yml` 里认证键的值换成 `***`（#736，纯函数）：npmrc 的 `key=value` 认 `_auth`、
 * `_authToken`、`_password`（键名可带 `//registry/:` 作用域前缀），yarnrc.yml 的 `key: value` 认 `npmAuthToken`、
 * `npmAuthIdent`（base64 的 `用户名:令牌`）。下划线一族的分隔符 `=` 和 `:` 都认（#795，PR #758 打回的 must-fix）：
 * `:` 是 yarnrc.yml 的 YAML 键值形式，#758 放过引号键行后，`"//registry/:_authToken":` 这类引号作用域认证键
 * 只剩按键名遮这一道；npmrc 里 `:` 分隔的下划线键不是合法 ini，多遮无妨（fail-closed）。键名可带引号（YAML 合法、
 * npm 的 ini 解析会去掉引号，都照认；开引号由前导边界吃下，闭引号在分隔符前可选）。键名大小写不敏感、值遮到行尾
 * （含 CR——`.` 不匹配 `\r`，CRLF 文件的行尾 CR 会挡住 `.`；用 `[\s\S]*` 到行尾）——不猜值的形状，宁可多遮；
 * diff 的 `+` / `-` 前缀和键名保留。密钥扫描的固定规则不认识 npm token，这里按键名遮，令牌值不是已知凭据也遮得住。
 * Masks the value of the auth keys on a `.npmrc` / `.yarnrc.yml` line with `***` (#736, pure): npmrc's `key=value`
 * covers `_auth`, `_authToken`, `_password` (the key may carry a `//registry/:` scope prefix), yarnrc.yml's
 * `key: value` covers `npmAuthToken` and `npmAuthIdent` (a base64 `username:token`). The underscore family takes
 * both `=` and `:` as its separator (#795, the must-fix from PR #758's review): `:` is yarnrc.yml's YAML key/value
 * form — after #758 let quoted key lines through, a quoted scope auth key like `"//registry/:_authToken":` has only
 * key-name masking left to hide its value; a `:`-separated underscore key in npmrc is no valid ini, over-masking is
 * fine (fail-closed). The key may be quoted (valid
 * YAML, and npm's ini parser strips the quotes — both honour it; the opening quote is taken by the leading boundary,
 * a closing quote before the separator is optional). Key names match case-insensitively and the value is masked
 * to end of line (CR included — `.` doesn't match `\r`, so a CRLF file's trailing CR would stop a `.`; `[\s\S]*`
 * runs to the end) — no guessing at the value's shape, strict over lenient; the diff's `+` / `-` prefix and the key
 * stay. The secret scan's fixed rules don't know npm tokens, so this masks by key name — a token that is no known
 * credential still gets masked.
 */
function maskAuthValues(line: string): string {
  return line
    .replace(/(^|[^A-Za-z0-9_])(_authToken|_auth|_password)(["']?\s*[:=]\s*)[\s\S]*$/i, "$1$2$3***")
    .replace(/(^|[^A-Za-z0-9_])(npmAuthToken|npmAuthIdent)(["']?\s*:\s*)[\s\S]*$/i, "$1$2$3***");
}

/**
 * 把一行 `.yarnrc`（yarn v1）里认证键的值换成 `***`（#743，纯函数）：v1 的 ini 变体里键和值可以用空格分开
 * （`_authToken xxx`），也可以用 `:` / `=`；键名认 `_authToken`、`_auth`、`_password`、`npmAuthToken`、
 * `npmAuthIdent`（大小写不敏感、可带引号，可带 `//registry/:` 作用域前缀——前缀由键名的前导边界吃下，与
 * `.npmrc` 同一口径）。从分隔符后遮到行尾（含 CR）。空格分隔的规则不能并进 `maskAuthValues` 的 `.npmrc`
 * 分支——npm 不认空格分隔，放宽会动 #736 的既有断言。v1 没有多行值，不做块遮盖。
 * Masks the value of the auth keys on a `.yarnrc` (yarn v1) line with `***` (#743, pure): v1's ini variant lets a
 * key and value be separated by whitespace (`_authToken xxx`) as well as by `:` / `=`; the keys covered are
 * `_authToken`, `_auth`, `_password`, `npmAuthToken`, `npmAuthIdent` (case-insensitive, optionally quoted, with an
 * optional `//registry/:` scope prefix — the prefix is taken by the key's leading boundary, same as `.npmrc`).
 * Masked from the separator to end of line (CR included). The whitespace rule must not be merged into
 * maskAuthValues' `.npmrc` branch — npm knows no space-separated form, and loosening it would break #736's
 * existing assertions. v1 has no multi-line values, so no block masking.
 */
function maskYarnrcAuthValues(line: string): string {
  return line.replace(/(^|[^A-Za-z0-9_])(_authToken|_auth|_password|npmAuthToken|npmAuthIdent)(["']?(?:\s*[:=]\s*|\s+))[\s\S]*$/i, "$1$2$3***");
}

/**
 * 遮 `.yarnrc.yml` 认证键多行值的续行（#736，纯函数）：`npmAuthToken` / `npmAuthIdent` 行（键名可带引号、大小写不
 * 敏感）后面的续行，不管键行的值是什么形状——块标记（`|` / `>`）、空值、跨行的引号标量（`"abc\` 换行）或普通
 * 标量都可能跨行，而块映射里键的值是标量时，下一行缩进比键更深只可能是这个值的续行。把紧跟其后、同一 `+` / `-`
 * 前缀、缩进比键更深的连续行换成 `<前缀><缩进>***`；只有空白的行（块标量里合法的空行）原样跳过不打断，遇到缩进不
 * 深于键的行或换了前缀就停。键行本身的值交给 maskAuthValues。要在截断之前做（续行可能跨第 50 行）。
 * Masks the continuation lines of a multi-line `.yarnrc.yml` auth value (#736, pure): after an `npmAuthToken` /
 * `npmAuthIdent` line (key optionally quoted, case-insensitive), whatever shape its value has — a block indicator
 * (`|` / `>`), an empty value, a quoted scalar broken across lines (`"abc\` then a newline) or a plain scalar can all
 * continue, and in a block mapping a line indented deeper than a key whose value is a scalar can only continue that
 * value — the run of lines right after it with
 * the same `+` / `-` prefix and deeper indentation than the key becomes `<prefix><indent>***`; whitespace-only lines
 * (legal blank lines inside a block scalar) are kept and don't break the run, and it stops at a line indented no
 * deeper than the key or with another prefix. The key line's own value is left to maskAuthValues. Must run before the
 * cap (the continuation may cross line 50).
 *
 * 补一道 fail-closed（#743）：`-U0` diff 里没改动的键行不出现（dependencyChanges 不收上下文行），只改续行时
 * 上面那段认不出归属，新旧令牌会原样进评论。所以有缩进的非空 `+` / `-` 行，只要不属于已认出的认证键块、行
 * 本身既不是映射键行也不是序列项，一律遮成 `<前缀><缩进>***`——没有 hunk 边界可依，只能按「行本身长什么样」
 * 判，宁可多遮（多遮的只是跨行的普通非认证标量）。键行的值仍留给 maskAuthValues。引号键行（引号里允许 `:`，
 * `npmRegistries` 的 URL 键、`packageExtensions` 的 `foo@npm:1.0.0` 键）与 `#` 注释行例外、原样列出（#758，
 * 认不出归属的续行仍一律遮）。
 *
 * Plus a fail-closed pass (#743): an unchanged key line is absent from a `-U0` diff (dependencyChanges keeps no
 * context lines), so a continuation-only change has no owner above and its old / new tokens would reach the comment
 * verbatim. An indented non-blank `+` / `-` line therefore masks to `<prefix><indent>***` unless it belongs to a
 * recognised auth-key block or is itself a mapping key line or a sequence item — there is no hunk boundary to lean
 * on, so the test is what the line itself looks like, strict over lenient (the over-masked are only ordinary
 * non-auth scalars broken across lines). A key line's value is still left to maskAuthValues. Quoted key lines (the
 * quotes may hold a `:`, so `npmRegistries` URL keys and `packageExtensions` `foo@npm:1.0.0` keys) and `#` comment
 * lines are the exception and stay verbatim (#758; an ownerless continuation still always masks).
 */
function maskYamlBlockAuthValues(lines: readonly string[]): string[] {
  const out = [...lines];
  for (let i = 0; i < out.length; i++) {
    const key = /^([+-])([ \t]*)["']?(?:npmAuthToken|npmAuthIdent)["']?\s*:/i.exec(out[i]);
    if (!key) continue;
    const [, prefix, keyIndent] = key;
    for (let j = i + 1; j < out.length && out[j].startsWith(prefix); j++) {
      const body = out[j].slice(1);
      if (!body.trim()) continue;
      const indent = /^[ \t]*/.exec(body)![0];
      if (indent.length <= keyIndent.length) break;
      out[j] = `${prefix}${indent}***`;
      i = j;
    }
  }
  // 第二遍按「行本身长什么样」判（#743）；已遮成 `<前缀><缩进>***` 的行再遮一遍是幂等的。
  // The second pass tests what the line itself looks like (#743); masking an already-masked
  // `<prefix><indent>***` line again is idempotent.
  for (let i = 0; i < out.length; i++) {
    const m = /^([+-])([ \t]+)\S/.exec(out[i]);
    if (!m) continue;
    if (/^[+-]\s+["']?[^\s:"']+["']?\s*:(\s|$)/.test(out[i])) continue;
    // 引号键行（#758）：引号里允许 `:`，`npmRegistries` 的 URL 键、`packageExtensions` 的 `foo@npm:1.0.0` 键
    // 认得出来、原样（registry 地址变化正是审查要看的内容）；引号作用域认证键（`"//registry/:_authToken":`）
    // 同样放行，值交给 maskAuthValues 遮（下划线一族也认 `:` 分隔，#795）；带转义引号的键认不出、仍遮，
    // fail-closed。
    // A quoted key line (#758): the quotes may hold a `:`, so a `npmRegistries` URL key or a `packageExtensions`
    // `foo@npm:1.0.0` key is recognised and kept verbatim (a registry address change is exactly what review should
    // see); a quoted scope auth key (`"//registry/:_authToken":`) passes too, its value left to maskAuthValues
    // (which takes `:` as a separator for the underscore family too, #795); a key with escaped quotes isn't
    // recognised and still masks, fail-closed.
    if (/^[+-]\s+(?:"[^"]*"|'[^']*')\s*:(\s|$)/.test(out[i])) continue;
    // 注释行（#758）：缩进后 `#` 跟空白或行尾——注释里出现的认证键值仍由 maskAuthValues 遮。
    // A comment line (#758): a `#` after the indent followed by whitespace or end of line — an auth key named
    // inside a comment still has its value masked by maskAuthValues.
    if (/^[+-]\s+#(\s|$)/.test(out[i])) continue;
    if (/^[+-]\s+- /.test(out[i])) continue;
    out[i] = `${m[1]}${m[2]}***`;
  }
  return out;
}

/**
 * 把依赖变化并进验收结论（#718）：有变化时报告最前面放「依赖变化」一节——lockfile 只列文件名，清单列文件名和
 * 增删行。增删行先过 redactSecrets 遮掉密钥扫描命中值和已知凭据值（清单的 - 行没被密钥扫描扫过），`.yarnrc.yml`
 * 认证键多行值的续行遮掉（键行不在 `-U0` diff 里时续行也 fail-closed 一律遮，#743），`.npmrc` / `.yarnrc.yml` 的行再按
 * 键名遮认证键的值（#736），`.yarnrc`（yarn v1）的行走空格分隔的专用遮法（#743），最后才按每文件最多 50 行截断（超出写「省略 N 行」，按遮后
 * 行数算——整段 PEM 遮盖会塌成一行，先截会留下跨第 50 行的多行密钥的后半截）。节放最前而不是末尾（#736）：
 * `acceptPublishBody` 超长截的是尾部，依赖一节在前才保得住（门槛 / 密钥扫描节仍在末尾，超长被截不在本议题范围）。
 * 路径照 withSecretScan 转义；没变化不加节。总是返回 `humanMerge` = 变化文件路径去重排序（没变化为 []），
 * verdict 原样保留。withGate / withSecretScan 都新建对象、会丢 humanMerge，所以这个要套在最外层。文案照
 * withGate 只用中文（落盘内容）。放受保护文件里：需人合并标记会被自动合并判定读（ADR 0004）。
 * Merges dependency changes into the acceptance verdict (#718): with changes, a "dependency changes" section goes
 * at the very front of the report — lockfiles listed by name only, manifests with their name and added / removed
 * lines. The lines first pass redactSecrets for the secret-scan hits and known credential values (a manifest's -
 * lines were never secret-scanned), then the continuation lines of a multi-line `.yarnrc.yml` auth value (fail-closed
 * even when the key line is absent from the `-U0` diff, #743) and the
 * auth-key values on `.npmrc` / `.yarnrc.yml` lines get masked by key name (#736), while `.yarnrc` (yarn v1) lines go
 * through the whitespace-separated dedicated mask (#743), and only then are they capped at 50 lines per file (the rest noted as "N lines omitted", counted on
 * the masked lines — whole-block PEM masking collapses into one line, and capping first would leave the tail of a
 * multi-line secret crossing line 50). The section is front rather than last (#736): `acceptPublishBody` truncates
 * the tail on overflow, so only a front section survives (the gate / secret-scan sections stay last and may be cut;
 * out of scope here). Paths are escaped as in withSecretScan; no changes add no section. Always returns `humanMerge`
 * = the changed paths, deduplicated and sorted ([] when none), leaving the verdict as-is. withGate / withSecretScan
 * both build fresh objects that drop humanMerge, so this one must wrap outermost. Chinese-only wording like withGate
 * (on-disk content). Protected file: the human-merge marker is read by the auto-merge decision (ADR 0004).
 */
export function withDependencyChanges(v: AcceptVerdict, changes: readonly DependencyChange[], secrets: readonly string[]): AcceptVerdict {
  const humanMerge = [...new Set(changes.map((c) => c.file))].sort();
  if (!changes.length) return { ...v, humanMerge };
  const items = changes.map((c) => {
    if (c.kind === "lockfile") return `- \`${safe(c.file)}\`（lockfile）`;
    // 先遮后截（#736）：整段 PEM 遮盖会塌成一行 ***，先截会把跨第 50 行的多行密钥的后半截留在报告里；
    // 「省略 N 行」按遮后的行数算。`.npmrc` / `.yarnrc.yml` 的行另按键名遮认证值（`.yarnrc.yml` 多行值的续行也遮，
    // 键行不在 diff 里时续行 fail-closed 一律遮，#743）；`.yarnrc`（v1）键值可用空格分开，走专用遮法（#743）。
    // Mask before capping (#736): whole-block PEM masking collapses into one *** line, so capping first would leave
    // the tail of a multi-line secret that crosses line 50 in the report; the omitted count uses the masked lines.
    // `.npmrc` / `.yarnrc.yml` lines also get their auth values masked by key name (with the continuation lines of a
    // multi-line `.yarnrc.yml` value, fail-closed when the key line is absent from the diff, #743); `.yarnrc` (v1)
    // allows a space between key and value and gets its own mask (#743).
    const redacted = redactSecrets(c.lines.join("\n"), secrets).split("\n");
    const base = c.file.slice(c.file.lastIndexOf("/") + 1);
    const blockMasked = base === ".yarnrc.yml" ? maskYamlBlockAuthValues(redacted) : redacted;
    const lineMask = base === ".yarnrc" ? maskYarnrcAuthValues : maskAuthValues;
    const masked = AUTH_CONFIG_NAMES.has(base) ? blockMasked.map(lineMask) : blockMasked;
    const shown = masked.slice(0, DEPENDENCY_LINES_MAX);
    const omitted = masked.length - shown.length;
    const tail = omitted > 0 ? `\n\n（省略 ${omitted} 行）` : "";
    return `- \`${safe(c.file)}\`：\n\n${fenced(shown.join("\n"))}${tail}\n`;
  });
  const section = `### 依赖变化\n\n以下依赖清单 / lockfile 有改动，需人合并：\n\n${items.join("\n")}`;
  // 节放最前（#736）：acceptPublishBody 超长截的是尾部。 / The section goes first (#736): acceptPublishBody truncates the tail.
  return { verdict: v.verdict, report: v.report ? `${section}\n\n${v.report}` : section, humanMerge };
}

/**
 * 把配置的 audit（`prAcceptance.audit`，#719）的结果并进验收结论：报告末尾追加「audit」一节——未配置 / 通过 /
 * 未通过（退出码 N，输出先过 redactSecrets 遮掉密钥扫描命中值和已知凭据值、再只留末尾约 3000 字进围栏块；执行
 * 本身出错由接线记成退出码 -1，同样算未通过）。未通过只在 `humanMerge` 里加 `"audit"`、绝不改 verdict：audit
 * 跑的是 PR 合进 base 的结果，base 上已有的漏洞也会被算进去，打回不公平（fail-closed 体现在不自动合并，ADR
 * 0017 第 14 行），已有的 humanMerge 去重合并保留。输出来自不可信的 PR 代码（PR 能改 `.npmrc` / pnpmfile），
 * 所以必须遮盖、进围栏块，且永远不能因此把结论升级。必须套在 withDependencyChanges 外面：它要保住
 * withDependencyChanges 写好的 humanMerge，而 withGate / withSecretScan 都新建对象、会把它丢掉。文案照 withGate
 * 只用中文（落盘内容）。放受保护文件里：需人合并标记会被自动合并判定读（ADR 0004）。
 * Merges the configured audit's (`prAcceptance.audit`, #719) result into the acceptance verdict: an "audit" section
 * goes at the report's end — not configured / passed / failed (exit code N, the output first passing redactSecrets
 * for the secret-scan hits and known credential values, then capped at its last ~3000 characters inside a fenced
 * block; an execution error is recorded as exit code -1 by the wiring and also counts as failed). A failure only
 * adds `"audit"` to `humanMerge`, never altering the verdict: the audit runs on the PR merged into base, so
 * vulnerabilities already on the base would be counted too, and a send-back wouldn't be fair (the fail-closed part
 * is not auto-merging, ADR 0017 line 14); an existing humanMerge is merged in deduplicated. The output comes from
 * untrusted PR code (a PR can change `.npmrc` / a pnpmfile), so it must be redacted, fenced, and can never upgrade
 * the verdict. It must wrap outside withDependencyChanges: it keeps the humanMerge withDependencyChanges wrote,
 * while withGate / withSecretScan build fresh objects that drop it. Chinese-only wording like withGate (on-disk
 * content). Protected file: the human-merge marker is read by the auto-merge decision (ADR 0004).
 */
export function withAudit(v: AcceptVerdict, audit: { exitCode: number; output: string } | undefined, secrets: readonly string[]): AcceptVerdict {
  let body: string;
  let humanMerge = v.humanMerge;
  if (audit === undefined) {
    body = "未配置";
  } else if (audit.exitCode === 0) {
    body = "通过";
  } else {
    // 先遮后截：截掉的可能是密钥的后半截，但遮盖在前，剩下的末尾里不会再有整段密钥（与 #736 先遮后截同理，
    // slice 只做长度上限）。 / Redact before capping: the cut may drop a secret's tail half, but redaction runs
    // first, so no whole secret remains in what survives (same redact-before-cap reasoning as #736; slice is only a
    // length cap).
    body = `未通过（退出码 ${audit.exitCode}）：\n\n${fenced(redactSecrets(audit.output.trim(), secrets).slice(-3000))}`;
    humanMerge = [...new Set([...(v.humanMerge ?? []), "audit"])];
  }
  const section = `### audit\n\n${body}`;
  return { verdict: v.verdict, report: v.report ? `${v.report}\n\n${section}` : section, humanMerge };
}
