/**
 * 解析 issue 正文与门槛失败摘要的纯函数：plan() 靠它们判断 blocker 和「两个议题改同一个文件」，
 * reportFlaky() 靠 flakyFailures 按报错签名去重开偶发失败的议题，主循环空转退出时用 idleSummary 说明原因。单独放出来是为了能测。
 * 指引的写法见 prompts/ticket-sizing.md 的 `## Implementation guide` 模板。
 * Pure functions parsing issue bodies and gate failure summaries: plan() uses them to find blockers and "two tickets changing the same file",
 * reportFlaky() uses flakyFailures to dedupe flaky tickets by error signature, and the main loop uses idleSummary to explain an idle exit. Kept separate so they can be tested.
 * How guides are written: the `## Implementation guide` template in prompts/ticket-sizing.md.
 */

import { bodiesBy, type ForgeComment, type IssueState } from "./forge.ts";
import { messages, type Messages } from "./i18n.ts";
import { t } from "./term.ts";
import { isAgentLogin, type Author } from "./trust.ts";

/**
 * 正文里 `## <title>` 一节的内容（到下一个 `## ` 为止），没有这一节时为空串。
 * Content of the `## <title>` section in a body (up to the next `## `); empty string when absent.
 */
export const section = (body: string, title: string) => {
  const m = body.match(new RegExp(`^##\\s*${title}[^\\n]*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, "mi"));
  return m?.[1] ?? "";
};

/**
 * 正文里的 `## ` 二级标题文本（去掉 `\r` 后逐行匹配 `^##\s+(.+?)\s*$`）：`### ` 不算（`##` 后必须紧跟空白），
 * 没空格的 `##What` 也不算，标题两侧空白 trim 掉。给 prepBrokeBody / lostHeadings 按标题比对正文用（#883）。
 * Texts of the `## ` headings in a body (`\r` stripped, per-line `^##\s+(.+?)\s*$`): `### ` doesn't count
 * (`##` must be followed by whitespace), nor does a spaceless `##What`; whitespace on both sides is trimmed.
 * For prepBrokeBody / lostHeadings comparing bodies by heading (#883).
 */
export const headings = (body: string): string[] =>
  body
    .replaceAll("\r", "")
    .split("\n")
    .flatMap((line) => {
      const m = line.match(/^##\s+(.+?)\s*$/);
      return m ? [m[1]!.trim()] : [];
    });

/** 标题 → 出现次数，重复标题按次数比（#883）。 / Heading → occurrence count; duplicated headings compare by count (#883). */
const headingCounts = (body: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const h of headings(body)) counts.set(h, (counts.get(h) ?? 0) + 1);
  return counts;
};

/**
 * 快照里有、prep 后变少的 `## ` 标题（#883）：重复标题丢一个也算（按次数比）。返回值按标题在快照里
 * 首次出现的顺序排列，去重；给恢复评论「丢了哪些」用。
 * `## ` headings present in the snapshot but fewer after prep (#883): losing one of a duplicated pair counts
 * (compared by count). Returns deduped titles in first-appearance order, for the restore comment's "what went missing".
 */
export const lostHeadings = (before: string, after: string): string[] => {
  const now = headingCounts(after);
  return [...headingCounts(before)].filter(([h, n]) => (now.get(h) ?? 0) < n).map(([h]) => h);
};

/**
 * prep 是否把正文写坏了（#883）：prep 后为空或只有空白判坏；快照里任一标题的出现次数变少也判坏。
 * 快照本身就是空的（空串或只有空白）判好——没有可恢复的内容，「恢复」只会原样写回空串，判坏会让只写了
 * 标题、正文为空的议题每轮重跑 prep、每轮发一条恢复评论，永远 prep 不上。追加新标题（Implementation guide、
 * Split into）、只改标题下面的正文都判好——prep 正常要做的就是这些。
 * Whether prep broke the body (#883): empty or blank-only afterwards is broken, and so is any snapshot heading's
 * occurrence count dropping. An already-empty snapshot (empty or blank-only) is intact — there is nothing to
 * restore ("restoring" would write the same empty string back), and calling it broken would re-prep a
 * headings-only empty-bodied ticket every pass, stacking a restore comment each time, forever. Appending new
 * headings (Implementation guide, Split into) or editing text under a heading is intact — that's exactly what
 * a normal prep does.
 */
export const prepBrokeBody = (before: string, after: string): boolean => {
  if (before.trim() === "") return false;
  return after.trim() === "" || lostHeadings(before, after).length > 0;
};

/**
 * 写回的正文（#883，代拍板选 B）：恢复成快照原样；prep 正好在拆议题时写坏了正文、after 已有快照里没有的
 * `## Split into` 时，把这一节（section(after, "Split into") 取，不含标题行）以 `\n\n## Split into\n…` 接到
 * 快照末尾——丢了它 endorseSplitChildren 读不到子议题、子议题没人背书、父议题也不会自动关。快照里本来就有这一节时
 * 照原样恢复，不叠加 after 的版本。
 * The body to write back (#883, decided option B): the snapshot verbatim; when prep broke the body while splitting
 * and after already carries a `## Split into` the snapshot lacks, that section (via section(after, "Split into"),
 * heading line excluded) is appended to the snapshot as `\n\n## Split into\n…` — losing it would leave
 * endorseSplitChildren without children to endorse and the parent never auto-closes. A snapshot that already has
 * the section is restored verbatim, without stacking after's version.
 */
export const restoredBody = (before: string, after: string): string => {
  const split = section(after, "Split into");
  return split === "" || section(before, "Split into") !== "" ? before : `${before}\n\n## Split into\n${split}`;
};

const BULLET = /^(\s*)[-*]\s+(.*)$/;
const CHANGE = /^\*\*Change\*\*/;
/**
 * 反引号里的第一个文件路径（`a/b.ts:12-30` → `a/b.ts`）；不像路径的（函数名、SQL）不算。
 * First file path in backticks (`a/b.ts:12-30` → `a/b.ts`); things that don't look like paths (function names, SQL) don't count.
 */
const firstPath = (text: string) => {
  for (const m of text.matchAll(/`([^`\s]+)`/g)) {
    const p = m[1]!.split(":")[0]!;
    if (/^[\w.@-]+(\/[\w.@-]+)*\.\w+$/.test(p) && (p.includes("/") || /^[\w-]+(\.[\w-]+)*\.(ts|tsx|js|mjs|json|md|sql|ya?ml|sh)$/.test(p))) return p;
  }
  return undefined;
};

/**
 * 只追加的索引文件（项目配置 appendOnlyFiles）：几个议题同时往末尾追加行也不会真冲突（prompts/rebase.md 与 PROJECT.md「合并冲突」已写明两边都保留），
 * 不拿来判断「两个议题改同一个文件」。比如测试目录索引几乎每个加测试的议题都改，
 * 不排除的话这类议题只能一个接一个做，两个空位经常只用上一个（duckdb_crm 2026-11 #732）。
 * Append-only index files (project config appendOnlyFiles): several tickets appending lines at the end don't really conflict (prompts/rebase.md and PROJECT.md's merge conflicts section say to keep both sides),
 * so they don't count for "two tickets changing the same file". A test index, for example, is touched by almost every ticket that adds tests;
 * without excluding it those tickets run one at a time and often only one of two slots is used (duckdb_crm 2026-11 #732).
 */
const NO_APPEND_ONLY: ReadonlySet<string> = new Set();

/**
 * 指引里要改的已有文件（去掉 `:行号`），两种写法都认：
 * - `- **Change**: \`path:行\` …`，一行一个文件（括号说明、全角冒号也行）；
 * - `- **Change**（说明）：` 下面缩进的子条目，每条开头一个 \`path:行\`。
 * `fallback` 是指引里一条 Change 都没有时的兜底：取除 New / Reuse / ADRs / Tests / E2E 之外各条里的 \`path:行号\` 引用
 * （E2E 子条目里的 `e2e/x.spec.ts:10` 是要跑的场景，不是要改的文件，#835）。
 * 只追加的索引文件（appendOnly）不算：有 Change 行就不走兜底（哪怕全是索引文件），返回的数组里也过滤掉。
 * 宁可多认（多排队）也不漏认（两个并行的议题改同一个文件，到合并才冲突）。
 * Existing files the guide changes (`:line` removed); both forms are recognized:
 * - `- **Change**: \`path:line\` …`, one file per line (parenthetical notes and full-width colons are fine);
 * - indented sub-items under `- **Change** (note):`, each starting with a \`path:line\`.
 * `fallback` applies when the guide has no Change at all: take the \`path:line\` references from items other than New / Reuse / ADRs / Tests / E2E
 * (paths like `e2e/x.spec.ts:10` inside E2E sub-items are scenarios to run, not files to change, #835).
 * Append-only index files (appendOnly) don't count: any Change line disables the fallback (even if all are index files), and they are filtered from the result.
 * Better to over-match (more queueing) than miss (two parallel tickets changing one file only conflict at merge time).
 */
export const changedFiles = (body: string, appendOnly: ReadonlySet<string> = NO_APPEND_ONLY): { files: string[]; fallback: boolean } => {
  const lines = section(body, "Implementation guide").split("\n");
  const files = new Set<string>();
  let changeIndent: number | undefined;
  for (const line of lines) {
    const b = line.match(BULLET);
    if (!b) continue;
    const indent = b[1]!.replace(/\t/g, "  ").length;
    const text = b[2]!;
    if (CHANGE.test(text)) {
      changeIndent = indent;
      const p = firstPath(text);
      if (p) files.add(p);
    } else if (changeIndent !== undefined && indent > changeIndent) {
      const p = firstPath(text);
      if (p) files.add(p);
    } else changeIndent = undefined;
  }
  if (files.size > 0) return { files: [...files].filter((p) => !appendOnly.has(p)), fallback: false };

  let skip = false;
  for (const line of lines) {
    const b = line.match(BULLET);
    if (b && b[1]!.length === 0) skip = /^\*\*(New|Reuse|ADRs|Tests|E2E)\*\*/.test(b[2]!);
    if (skip) continue;
    for (const m of line.matchAll(/`([^`\s]+?):\d+[^`]*`/g)) {
      const p = firstPath(`\`${m[1]}\``);
      if (p) files.add(p);
    }
  }
  const claimed = [...files].filter((p) => !appendOnly.has(p));
  return { files: claimed, fallback: claimed.length > 0 };
};

/**
 * 拆议题校准的预估大小（#768 第一个）：change 是 changedFiles 认出的要改文件数（appendOnly 已过滤），
 * criteria 是 `## Acceptance criteria` 里的复选框条数，lines 是 Implementation guide 一节里预估标记的
 * 预估新增行数（含测试，prep 写指引时按 prompts/ticket-sizing.md 的模板带上），fallback 照抄
 * changedFiles（true 表示走了兜底，正文没有 Change 行）。kind 是议题类型（#833 决定 1：code 写代码 / verify
 * 以验证为主，从预估标记的 kind= 读，值认不出、标记缺失或格式不对都按 code）、checks 是验证工作量
 * （#835：Browser check 与 E2E 的子条目数）。两个字段可选是因为老的 usage.jsonl 记录没有它们（类型经
 * models.ts 的 UsageRecord.estimate 复用）；ticketEstimate 返回值总带这两个字段，读老记录时按 code / 0 处理。
 * 后面 #768 的子议题把它写进 usage.jsonl、出报告。
 * The size estimate for split calibration (first ticket of #768): change is the number of existing files
 * changedFiles recognizes (append-only files already filtered out), criteria the checkbox items under
 * `## Acceptance criteria`, and lines the predicted added line count from the size marker in the
 * Implementation guide section (tests included; prep writes it with the guide, per the template in
 * prompts/ticket-sizing.md); fallback copies changedFiles (true means the fallback branch ran, no Change
 * lines in the guide). kind is the ticket type (#833 decision 1: code writes code / verify is
 * verification-heavy, read from the marker's kind=; an unrecognized value, a missing marker or a malformed
 * one all count as code) and checks the verification effort (#835: Browser check and E2E sub-items).
 * Both fields are optional because old usage.jsonl records lack them (the type is reused via models.ts'
 * UsageRecord.estimate); ticketEstimate always fills them, and old records read as code / 0.
 * Later #768 tickets write it into usage.jsonl and report it.
 */
export interface TicketEstimate {
  change: number;
  criteria: number;
  lines?: number;
  kind?: "code" | "verify";
  checks?: number;
  fallback: boolean;
}

/**
 * 预估标记 `<!-- sandcastle:size lines=<N> kind=<K> -->`：N 只认纯数字——负数、非数字、小数都算格式不对，
 * 取不到时 lines 为 undefined（调用方按「没有预估」处理，不猜）。`kind=<K>` 可省（#833 决定 1：老标记照读，
 * lines 不受影响），K 非贪婪取 `-->` 前的第一个非空白串（`kind=verify-->` 也认），值是不是 verify 由调用方认。
 * `<!--` 内侧的空白可有可无。
 * The size marker `<!-- sandcastle:size lines=<N> kind=<K> -->`: N must be plain digits — negative, non-numeric
 * and fractional values are all malformed, and an unparsable marker leaves lines undefined (the caller
 * treats that as "no estimate" rather than guessing). `kind=<K>` is optional (#833 decision 1: old markers
 * still parse, lines unaffected); K is matched non-greedily as the first non-whitespace run before `-->`
 * (`kind=verify-->` parses too), and whether the value means verify is the caller's call.
 * Whitespace inside `<!--` is optional.
 */
const SIZE_MARK = /<!--\s*sandcastle:size\s+lines=(\d+)(?:\s+kind=(\S+?))?\s*-->/;

/**
 * `## Acceptance criteria` 里的复选框条目（`- [ ]` / `- [x]`，勾没勾都算；`*` / `+` 与缩进也认，
 * 与 LIST_ITEM 同口径）。只在 match() 里用：g 标志的 lastIndex 由 match 自己归零，常量可复用。
 * Checkbox items under `## Acceptance criteria` (`- [ ]` / `- [x]`, checked or not; `*` / `+` and
 * indentation count too, same as LIST_ITEM). Only used with match(), which resets a g-flag lastIndex
 * itself, so the constant is safely reusable.
 */
const CHECKBOX = /^\s*[-*+]\s+\[[ xX]\]/gm;

/**
 * 数指引里顶层 `**label**` 列表项下的缩进子条目数（验证量 checks 的数法，#835 决定 2）：该列表项存在
 * 但下面没有子条目（步骤全写在同一行）时算 1，列表项不存在时为 0。缩进判断照 changedFiles 的
 * changeIndent 写法：制表符按两个空格算，回到不比它深的缩进就不再算它的子条目；只认缩进为 0、以 `**label**`
 * 开头的列表项，Browser check 与 E2E 用同一数法。
 * Counts the indented sub-items under the guide's top-level `**label**` list item (the checks counting
 * rule, #835 decision 2): 1 when the item exists but has no sub-items (all steps on one line), 0 when
 * the item is absent. Indentation follows changedFiles' changeIndent: tabs count as two spaces, and an
 * indent no deeper than the item's ends its sub-items; only zero-indent items starting with `**label**` count, and
 * Browser check and E2E share the same rule.
 */
const countSubItems = (guide: string, label: string): number => {
  let items = 0;
  let found = false;
  let labelIndent: number | undefined;
  for (const line of guide.split("\n")) {
    const b = line.match(BULLET);
    if (!b) continue;
    const indent = b[1]!.replace(/\t/g, "  ").length;
    const text = b[2]!;
    if (labelIndent === undefined) {
      if (b[1]!.length === 0 && text.startsWith(`**${label}**`)) {
        found = true;
        labelIndent = indent;
      }
    } else if (indent > labelIndent) items++;
    else labelIndent = undefined;
  }
  return found && items === 0 ? 1 : items;
};

/**
 * 从议题正文算拆议题校准要的预估大小：change / fallback 复用 changedFiles，criteria 数验收标准节的
 * 复选框条数，lines 只认 Implementation guide 一节里的预估标记——没写或格式不对时为 undefined。
 * kind 按标记里的 kind= 值（严格等于 verify 才是 verify，否则 code），checks 数 Implementation guide
 * 一节里 Browser check 与 E2E 的验证步数（#835）。尺寸从正文结构算（Change 行、复选框、验证步数），
 * 不另写一份，避免和正文不一致。
 * Compute the size estimate for split calibration from a ticket body: change / fallback reuse
 * changedFiles, criteria counts the checkbox items of the acceptance-criteria section, and lines reads
 * the size marker in the Implementation guide section only — absent or malformed it is undefined.
 * kind follows the marker's kind= value (strictly verify means verify, anything else code), and checks
 * counts the Browser check and E2E verification steps of the Implementation guide section (#835).
 * Sizes come from the body's own structure (Change lines, checkboxes, verification steps) rather than a
 * separate list, so they can't drift out of sync with the body.
 */
export const ticketEstimate = (body: string, appendOnly?: ReadonlySet<string>): TicketEstimate => {
  const { files, fallback } = changedFiles(body, appendOnly);
  const guide = section(body, "Implementation guide");
  const criteria = (section(body, "Acceptance criteria").match(CHECKBOX) ?? []).length;
  const mark = guide.match(SIZE_MARK);
  const lines = mark?.[1];
  return {
    change: files.length,
    criteria,
    kind: mark?.[2] === "verify" ? "verify" : "code",
    checks: countSubItems(guide, "Browser check") + countSubItems(guide, "E2E"),
    ...(lines === undefined ? {} : { lines: Number(lines) }),
    fallback,
  };
};

/**
 * 去掉括号（全角、半角）里的说明，比如「（原为 #472，已拆议题）」「(#267 已拆分)」。
 * Remove notes in parentheses (full- or half-width), e.g. "（原为 #472，已拆议题）" or "(#267 已拆分)".
 */
const stripParens = (line: string) => {
  let prev;
  do {
    prev = line;
    line = line.replace(/[（(][^（）()]*[）)]/g, "");
  } while (line !== prev);
  return line;
};

/**
 * `## Blocked by` 里列表项的标记与正文：认 `- `、`* `、`+ `、`- [ ] `/`- [x] `、`1. `/`1) `，
 * 取标记（含可选的复选框）后面的部分。`* ` 后面必须有空白，`**加粗**` 才不会被误认成列表项。
 * 只给 blockersOf 用；上面的 BULLET 是给 changedFiles 用的，不认序号和复选框。
 * List-item marker and text in `## Blocked by`: `- `, `* `, `+ `, `- [ ] `/`- [x] `, `1. `/`1) `,
 * capturing what follows the marker (with an optional checkbox). `* ` requires whitespace after it so `**bold**` isn't a list item.
 * Only for blockersOf; BULLET above is for changedFiles and knows no ordinals or checkboxes.
 */
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.*)$/;

/**
 * `## Blocked by` 里的 blocker 议题号：只认列表项（`- #68 …`、`1. #93`、`- [ ] #92`）里的，列表后面的说明段落、
 * 续行和单独一行的议题号都不算——曾经把列表后面一段「属于 #77（自举）。」里的议题也当成 blocker，
 * 长期开着的 epic 让那个议题一直排不上（2026-11 #93）。列表项内括号里的议题号仍是说明
 * （「#487（原为 #472，已拆议题）」「无（#275 已关闭）」）不算，括号外的都算，一行写几个（「#275、#276」「#305, #306」）也认。
 * 曾经把括号里拆过的父议题也算成 blocker，父议题拆完一直 open，这些议题就永远排不上（2026-11-09 #473–#476）。
 * Blocker numbers in `## Blocked by`: only those inside list items (`- #68 …`, `1. #93`, `- [ ] #92`); prose after the list,
 * continuation lines and a bare `#12` line don't count — a trailing paragraph "属于 #77（自举）。" used to count as a blocker
 * and a long-open epic kept that ticket unschedulable (2026-11 #93). Inside a list item, numbers in parentheses are still notes
 * ("#487（原为 #472，已拆议题）", "无（#275 已关闭）") and don't count; everything outside does, so several per line ("#275、#276", "#305, #306") work too.
 * Split parents in parentheses used to count as blockers, and since a split parent stays open those tickets never got scheduled (2026-11-09 #473–#476).
 */
export const blockersOf = (body: string): number[] => {
  const refs = section(body, "Blocked by")
    .split("\n")
    .map((line) => line.match(LIST_ITEM)?.[1] ?? "")
    .flatMap((text) => [...stripParens(text).matchAll(/#(\d+)/g)].map((m) => Number(m[1])));
  return [...new Set(refs)];
};

/**
 * `## Split into` 里的子议题：只认列表项开头的议题号（`- [ ] #496 …`、`- #68 …`），同一行后面提到的议题、
 * 不以议题号开头的列表项（「- 删除 … 挪到 #500，排在 #468 之后」）和说明段落都不算。曾经把这些也算成子议题，
 * 其中有一个 open，父议题就一直不自动关（2026-11-09 #464 被 #500 挡住，#500 又被 #464 挡住）。
 * Children in `## Split into`: only numbers at the start of a list item (`- [ ] #496 …`, `- #68 …`); tickets mentioned later on the line,
 * list items not starting with a number ("- 删除 … 挪到 #500，排在 #468 之后") and prose don't count. They used to count as children,
 * and with one of them open the parent never auto-closed (2026-11-09 #464 blocked by #500, which was blocked by #464).
 */
export const splitChildren = (body: string): number[] => {
  const refs = section(body, "Split into")
    .split("\n")
    .map((line) => line.match(/^\s*[-*+]\s+(?:\[[ xX]\]\s*)?#(\d+)/)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  return [...new Set(refs)];
};

/**
 * 父议题暂时不能关的一条原因（parentCloseVerdict 的返回）：`## Scenario` 里没有 E2E 行 / E2E 子议题不在
 * `## Split into` 里 / E2E 子议题没关闭（`missing` 也算）/ 一条未接手的待办（line 是原文行，截到 200 字）。纯函数只出结构，文案在 i18n。
 * One reason a parent ticket can't close yet (returned by parentCloseVerdict): no E2E line in `## Scenario` / the E2E
 * child isn't in `## Split into` / the E2E child isn't closed (`missing` included) / a not-yet-handed-off todo (line is
 * the raw line, truncated to 200 chars). The pure function returns structure only; wording lives in i18n.
 */
export type ParentHoldReason =
  | { kind: "noE2E" }
  | { kind: "e2eNotInSplit"; n: number }
  | { kind: "e2eNotClosed"; n: number }
  | { kind: "todo"; line: string };

/** 找正文里的待办行：`- [ ]` 开头的列表项（含全行原文）。 / Todo lines in a text: list items starting with `- [ ]` (raw line kept). */
const todoLines = (text: string): string[] =>
  text
    .split("\n")
    .filter((line) => /^\s*[-*+]\s+\[ \]/.test(line))
    .map((line) => line.trim());

/** 去掉正文里某个 `## ` 一节（含标题行，到下一个 `## ` 为止）：parentCloseVerdict 找待办前去掉排除的两节用。 / Remove a `## ` section (heading included, up to the next `## `) from a body: parentCloseVerdict strips the two excluded sections before looking for todos. */
const stripSection = (body: string, title: string) =>
  body.replace(new RegExp(`^##\\s*${title}[^\\n]*\\n[\\s\\S]*?(?=^##\\s|(?![\\s\\S]))`, "gmi"), "");

/**
 * 关父议题前核对场景与遗留待办（#766，#764 之二）：`## Scenario` 为空 → 拆议题规则改版前的旧父议题不做任何核对、
 * 照旧关（legacy，ADR 0013），被它 block 的议题不能因为新规则永远排不上；写了「无用户场景」→ 只核对遗留待办；
 * 否则 E2E 行指向的场景子议题必须在 `## Split into` 里且已关闭（`missing` 不算关闭）。
 * 待办 = 未勾选的 `- [ ]` 行（正文去掉 `## Split into`、`## Acceptance criteria` 两节后，加上 commentBodies）；
 * 行里带 `→ #n`（prep 写全角括号 `（→ #n）`，半角也认）且每个 #n 都已不是 open 的算已接手（`missing` 算接手——
 * 议题已删除、没有东西可等；和 E2E 那条语义相反）。commentBodies 由调用方先过滤成可信作者的正文（ADR 0006），
 * 不可信作者的待办拖不住父议题。不满足时逐条给原因，全部满足才可关。
 * Check the scenario and leftover todos before closing a parent (#766, #764 part 2): an empty `## Scenario` means a
 * legacy parent split before the rule change — it skips every check and closes as before (legacy, ADR 0013), so tickets
 * it block aren't stuck behind the new rules; "no user scenario" in the section means only the todos are checked;
 * otherwise the child the E2E line points at must be in `## Split into` and closed (`missing` doesn't count as closed).
 * Todos are unchecked `- [ ]` lines (the body minus the `## Split into` and `## Acceptance criteria` sections, plus
 * commentBodies); a line carrying `→ #n` (prep writes full-width parens, half-width recognized too) where every #n is
 * no longer open counts as handed off (`missing` counts as handed off — the ticket is gone, nothing to wait for; the
 * opposite of the E2E rule). The caller filters commentBodies down to trusted authors' bodies first (ADR 0006); an
 * untrusted author's todos don't hold the parent. Returns each reason when the checks don't pass; closeable only when
 * all pass.
 */
export const parentCloseVerdict = (
  body: string,
  commentBodies: readonly string[],
  stateOf: (n: number) => IssueState,
): { close: true; legacy: boolean } | { close: false; reasons: ParentHoldReason[] } => {
  const scenario = section(body, "Scenario");
  // 没有 ## Scenario 的旧父议题不做任何核对，照旧关（ADR 0013）：被它 block 的议题不能因为新规则永远排不上。
  // Legacy parents without ## Scenario skip every check and close as before (ADR 0013): tickets they block must not
  // be stuck forever behind the new rules.
  if (scenario === "") return { close: true, legacy: true };
  const reasons: ParentHoldReason[] = [];
  if (!scenario.includes("无用户场景")) {
    // E2E 行：列表项以 `**E2E**` 开头，行内第一个议题号指向场景子议题；有几行核对几行。
    // E2E lines: list items starting with `**E2E**`, the first number on the line points at the scenario child;
    // every line is checked.
    const e2e = scenario
      .split("\n")
      .filter((line) => /^\s*[-*+]\s+\*\*E2E\*\*/.test(line))
      .map((line) => line.match(/#(\d+)/)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number);
    if (e2e.length === 0) reasons.push({ kind: "noE2E" });
    const children = splitChildren(body);
    for (const n of e2e) {
      if (!children.includes(n)) reasons.push({ kind: "e2eNotInSplit", n });
      else if (stateOf(n) !== "closed") reasons.push({ kind: "e2eNotClosed", n });
    }
  }
  // 待办：正文去掉两节排除清单后，加上评论一起找；行里的每个 → #n 都不再是 open 才算接手（fail-closed）。
  // Todos: search the body minus the two excluded sections plus the comments; a line counts as handed off only when
  // every → #n on it is no longer open (fail-closed).
  const todos = [...todoLines(stripSection(stripSection(body, "Split into"), "Acceptance criteria")), ...commentBodies.flatMap(todoLines)];
  for (const line of todos) {
    const refs = [...line.matchAll(/→\s*#(\d+)/g)].map((m) => Number(m[1]));
    if (refs.length > 0 && refs.every((n) => stateOf(n) !== "open")) continue;
    // line 是不可信原文（正文 / 评论），要进 issue 评论，截断到 200 字（与 forge 错误输出的截断一致）。
    // line is untrusted raw text (body / comment) that lands in an issue comment; truncate to 200 chars
    // (same as forge error output truncation).
    reasons.push({ kind: "todo", line: line.slice(0, 200) });
  }
  if (reasons.length > 0) return { close: false, reasons };
  return { close: true, legacy: false };
};

/**
 * `## Parent` 一节的原文（含标题行，到下一个 `## ` 为止）：同一行的 `## Parent #12` 和下一行的 `#12`
 * 两种写法都要认，所以用独立的正则而不是 section()——它的捕获组从标题行的换行开始，会把 `## Parent #12`
 * 里的议题号丢掉。没有这一节时为空串。
 * The raw `## Parent` section (heading line included, up to the next `## `): both `## Parent #12` on the heading line
 * and `#12` on the next line count, hence a dedicated regex rather than section() — its capture group starts after the
 * heading line's newline and would drop the number in `## Parent #12`. Empty string when the section is absent.
 */
const parentSection = (body: string): string =>
  body.match(/^##\s*Parent[^\n]*(?:\n[\s\S]*?(?=^##\s|(?![\s\S])))?/mi)?.[0] ?? "";

/**
 * 子议题正文 `## Parent` 指回的父议题号（一节里第一个 `#n`）。没有这一节、或一节里没有议题号时返回 undefined。
 * The parent ticket a child's `## Parent` points back to (the first `#n` in the section).
 * Returns undefined when the section is absent or holds no ticket number.
 */
export const parentOf = (body: string): number | undefined => {
  const n = parentSection(body).match(/#(\d+)/);
  return n ? Number(n[1]) : undefined;
};

/**
 * 子议题正文 `## Parent` 段里出现的所有议题号（去重）：prep 给孙议题写的 Parent 段是 `#494（由 #500 拆出）`——
 * 第一个是祖父、第二个才是拆出它的父议题，背书判定看「段里任何一个 `#n`」（#548），与 parentOf 的「只取第一个」
 * 分工。没有这一节、或一节里没有议题号时返回空数组。
 * All ticket numbers (deduped) appearing in a child's `## Parent` section: prep writes a grandchild's Parent as
 * `#494 (split from #500)` — the first is the grandparent, the second the parent that split it, so the endorsement
 * check looks for "any `#n` in the section" (#548), while parentOf keeps taking the first.
 * Returns an empty array when the section is absent or holds no ticket number.
 */
export const parentMentions = (body: string): number[] => {
  const mentions = [...parentSection(body).matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  return [...new Set(mentions)];
};

/**
 * prep 拆议题后宿主机要背书（打 sandcastle:trusted）的子议题（#198）：子议题是 agent 在沙箱里用 gh issue create 开的，
 * 配了 agentLogin 后作者是 agent 身份，会被可信判定挡住。返回同时满足三条的子议题号：列在 parentBody 的
 * `## Split into` 里、作者是 agent 身份（isAgentLogin）、正文 `## Parent` 段里任一 `#n` 等于 parent（孙议题的
 * Parent 段先写祖父议题号也算，#548）。
 * agentLogin 没配时子议题作者就是宿主机身份、本来就可信，返回空列表。
 * Children the host should endorse (label sandcastle:trusted) after prep split a ticket (#198): they are opened in the
 * sandbox by the agent with `gh issue create`, so with agentLogin configured their author is the agent identity and the
 * trust check would hold them. Returns the numbers of children that are listed in parentBody's `## Split into`, authored
 * by the agent identity (isAgentLogin) and whose `## Parent` section mentions parent (a grandchild whose Parent names
 * the grandparent first still counts, #548).
 * Without an agentLogin the children are authored by the host identity and trusted already; returns an empty list.
 */
export const childrenToEndorse = (
  parent: number,
  parentBody: string,
  children: { number: number; body: string; author: Author }[],
  agentLogin?: string,
): number[] => {
  if (agentLogin === undefined) return [];
  const listed = splitChildren(parentBody);
  return children
    .filter((c) => listed.includes(c.number) && isAgentLogin(c.author.login, agentLogin) && parentMentions(c.body).includes(parent))
    .map((c) => c.number);
};

/**
 * 列在父议题 `## Split into` 里、作者是 agent 身份、但 `## Parent` 段里没有父议题号的子议题（#548）：这些议题
 * childrenToEndorse 不会选中、背书静默漏掉，下一轮被打 needs-triage 空转。endorseSplitChildren 对返回的
 * 议题号逐个打警告，漏背书能在宿主机日志里直接看到。条件与 childrenToEndorse 的前两条相同，第三条取反；
 * agentLogin 没配时本来就不用背书，返回空。
 * Children listed in the parent's `## Split into`, authored by the agent identity, whose `## Parent` section doesn't
 * mention the parent (#548): childrenToEndorse skips them silently, the endorsement is missed and the next pass holds
 * them with needs-triage. endorseSplitChildren warns for each returned number so a missed endorsement is visible in
 * the host log. Same first two conditions as childrenToEndorse with the third negated; without an agentLogin there is
 * nothing to endorse and this returns an empty list.
 */
export const childrenParentMismatch = (
  parent: number,
  parentBody: string,
  children: { number: number; body: string; author: Author }[],
  agentLogin?: string,
): number[] => {
  if (agentLogin === undefined) return [];
  const listed = splitChildren(parentBody);
  return children
    .filter((c) => listed.includes(c.number) && isAgentLogin(c.author.login, agentLogin) && !parentMentions(c.body).includes(parent))
    .map((c) => c.number);
};

/**
 * 这次 prep 新拆出的子议题：不在 prepped（这轮已进过 prep 列表的议题号）里、也不带 held 中任何标签的议题号（保持输入顺序）。
 * 带 needs-triage 的议题（作者没写权限，等维护者确认）进不了 toPrep，也不算新拆出的子议题：否则调度每一轮都把它当成
 * 「刚拆出」，立即重排、不再按 POLL_INTERVAL 等待，30 秒空转一轮（#329）。held 由调用方传 LABEL.needsTriage（可配置）。
 * Children newly split off by this prep: numbers not in prepped (tickets already in this pass's prep list) and carrying
 * none of the held labels, in input order. Tickets with needs-triage (author lacks write access; waiting for a maintainer)
 * never enter toPrep and don't count as newly split either: otherwise every pass would take them for "just split off",
 * reschedule immediately instead of waiting POLL_INTERVAL, and idle-spin once per 30 seconds (#329). The caller passes
 * LABEL.needsTriage (configurable) as held.
 */
export const newlySplit = (
  issues: { number: number; labels: string[] }[],
  prepped: ReadonlySet<number>,
  held: readonly string[],
): number[] =>
  issues.filter((issue) => !prepped.has(issue.number) && !held.some((label) => issue.labels.includes(label))).map((issue) => issue.number);

/**
 * prep「要人拍板 / 缺意图信息」评论的机器可读标记（#672）：prep 提示词的结果 3 / 4 要求这类 stuck 评论第一行固定是它，
 * 宿主机发通知时靠它认出该评论（见 prepStuckQuestion）。与代拍板标记 DECIDED_MARK（main.ts）是两回事：那是 agent
 * 已经替人拍了板的标记，这是 prep 留给人回答的问题的标记。
 * Machine-readable marker for prep's "needs a human / missing intent" comment (#672): the prep prompt pins it as the
 * fixed first line of that kind of stuck comment for outcomes 3 / 4, and the host uses it to spot the comment when
 * notifying (see prepStuckQuestion). Distinct from the decision marker DECIDED_MARK (main.ts): that one marks what
 * the agent already decided on the human's behalf, this one marks the question prep left for the human.
 */
export const NEEDS_HUMAN_MARK = "<!-- sandcastle:needs-human -->";

/**
 * 去掉开头的 needs-human 标记再 trim：正文必须以标记开头（正文中间出现的不算），去掉后为空也算不适用。
 * 返回 undefined 表示这段正文不是「带标记的问题」。
 * Strip a leading needs-human marker and trim: the body must start with the marker (one appearing mid-body doesn't
 * count), and stripping to empty counts as not applicable either. undefined means this body isn't a marked question.
 */
const markedQuestion = (body: string): string | undefined => {
  const trimmed = body.trim();
  if (!trimmed.startsWith(NEEDS_HUMAN_MARK)) return undefined;
  const question = trimmed.slice(NEEDS_HUMAN_MARK.length).trim();
  return question === "" ? undefined : question;
};

/**
 * prep 卡住时要人拍板的问题原文（#671）：before 是 prep 开工前拍的评论快照（读失败时为 undefined——没有快照就没法区分
 * 「新留的评论」，直接当作没找到），after 是结束后另读的一份，`after.slice(before.length)` 即本次 prep 新留的评论；
 * 其中只认 logins（宿主机 / agent 身份，比较照 bodiesBy 不分大小写）的正文，trim 后为空也算没找到。
 * 带 needs-human 标记的优先（#672）：从后往前找最后一条以标记开头、去掉标记后还有正文的评论，返回去标记的正文——
 * notify / redact 不处理 HTML 注释，标记不能出现在返回值里；退回「最后一条 trim」时若那条只剩标记，也把标记去掉，
 * 去完为空按没找到（否则通知里会出现一条光秃秃的 HTML 注释）。#672 之前留的评论没有标记，照旧走退回分支、行为不变。
 * ForgeComment 没有时间字段（给 forge 实现加字段要动受保护路径，#671 的代拍板评论选了条数快照）：两次读取之间有
 * 评论被删会错位——最坏多认一条无关评论或退回固定文案，可接受。
 * The question prep left for a human to decide (#671): before is the comment snapshot taken before prep started
 * (undefined when that read failed — without a snapshot the newly left comments can't be told apart, so nothing
 * counts as found), after is a fresh read once prep ended, and `after.slice(before.length)` is what this prep newly
 * left behind; among those, only bodies written by logins (the host / agent identity, compared case-insensitively
 * as bodiesBy does) count, and one that trims to empty counts as not found.
 * A body carrying the needs-human marker wins (#672): scanning backwards, the last body that starts with the marker
 * and still has text once it's stripped is returned marker-free — notify / redact don't handle HTML comments, so the
 * marker must not appear in the return value; when falling back to "the last trimmed body", a marker-only one has its
 * marker stripped too, and empty-after-strip counts as not found (otherwise the notification would carry a bare HTML
 * comment). Comments left before #672 carry no marker and keep taking the fallback branch unchanged.
 * ForgeComment carries no timestamp (adding one to the forge implementations would touch protected paths; #671's
 * decision comment picked the count snapshot): a comment deleted between the two reads shifts the indexes — at worst
 * one unrelated comment counts, or the fixed wording is used; acceptable.
 */
export const prepStuckQuestion = (
  before: readonly ForgeComment[] | undefined,
  after: readonly ForgeComment[],
  logins: readonly (string | undefined)[],
): string | undefined => {
  if (before === undefined) return undefined;
  const bodies = bodiesBy(after.slice(before.length), logins);
  for (let i = bodies.length - 1; i >= 0; i--) {
    const question = markedQuestion(bodies[i]);
    if (question !== undefined) return question;
  }
  const body = bodies.at(-1)?.trim();
  if (body === undefined || body === "") return undefined;
  return body.startsWith(NEEDS_HUMAN_MARK) ? markedQuestion(body) : body;
};

/** 默认的测试文件路径（项目配置 gate.testFile）。 / Default test file path pattern (project config gate.testFile). */
export const DEFAULT_TEST_FILE = /test\/\S+\.test\.tsx?/;
/**
 * 门槛失败摘要里的 FAIL 行：` FAIL  test/….test.ts > 用例名`（与门槛脚本 `failures()` 的输出格式一致）。
 * FAIL lines in a gate failure summary: ` FAIL  test/….test.ts > test name` (matches the output of the gate script's `failures()`).
 */
const failLine = (testFile: RegExp) => new RegExp(`^ FAIL +(${testFile.source})`);
/**
 * 报错行之后不该当成报错的行：下一条 FAIL、分隔线（⎯ / = 等）、结尾的统计行、缩进的堆栈上下文。
 * Lines after an error line that aren't part of the error: the next FAIL, separators (⎯ / = etc.), the closing stats, indented stack context.
 */
const NOT_ERROR = /^(?: FAIL |[\s⎯━─=*]{3,}| *(?:Test Files|Tests) )/;

/**
 * 报错行的归一化签名：去掉首尾空白，把 `host.containers.internal`、IP、UUID 这类易变值换成占位，
 * 数字串（端口、行号、随机数）换成 `N`，截到 160 字。同一根因只有 IP / 端口 / 行号不同的报错
 * 得到同一个签名，reportFlaky 靠它认出「又出现一次」，不再一个文件开一个议题（#607）。
 * Normalized signature of an error line: trim, replace volatile values like `host.containers.internal`, IPs and UUIDs with placeholders,
 * digit runs (ports, line numbers, random numbers) with `N`, cut to 160 characters. Errors with the same root cause that differ only in IP / port / line
 * get the same signature, so reportFlaky recognizes "it happened again" instead of opening a ticket per file (#607).
 */
export const flakySignature = (errorLine: string): string =>
  errorLine
    .trim()
    .replace(/host\.containers\.internal/g, "<host>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/\d+/g, "N")
    .slice(0, 160);

/**
 * 门槛失败摘要里每个失败文件的报错签名：对每个 FAIL 行取它后面第一条非空行当报错（NOT_ERROR 的行跳过并停），
 * 归一化后作为签名；同一个文件只取第一条报错。摘要可能被门槛脚本的 `head -80` 截断，最后一个文件
 * 只剩 FAIL 行、没有报错时签名为空串，reportFlaky 让它退回只按标题去重的老逻辑。
 * Error signature of each failing file in a gate failure summary: for each FAIL line, the first non-empty line after it is the error (NOT_ERROR lines stop the search),
 * normalized into the signature; only the first error per file. The summary may be cut by the gate script's `head -80`, so the last file
 * may have only its FAIL line; its signature is then empty, and reportFlaky falls back to the old dedupe-by-title logic.
 */
export const flakyFailures = (summary: string, testFile: RegExp = DEFAULT_TEST_FILE): { file: string; signature: string }[] => {
  const lines = summary.split("\n");
  const FAIL_LINE = failLine(testFile);
  const firsts = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const file = lines[i]!.match(FAIL_LINE)?.[1];
    if (!file || firsts.has(file)) continue;
    let error: string | undefined;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!;
      if (!line.trim()) continue;
      if (!NOT_ERROR.test(line)) error = line;
      break;
    }
    firsts.set(file, error === undefined ? "" : flakySignature(error));
  }
  return [...firsts].map(([file, signature]) => ({ file, signature }));
};

/**
 * 门槛输出里重跑才过的测试文件（#658）：每个 GATE_FLAKY 之前列出的文件按项目 testFile 正则整行匹配、去重
 * （单元测试和后面一段各可能重跑通过一次，两个 GATE_FLAKY 前的文件都算）。reportFlaky 用它新建议题；PR 验收的
 * 门槛也用它，但只把文件名写进验收报告、不新建议题（#720 验收意见 2）——门槛输出来自不可信的 PR 代码，伪造的
 * GATE_FLAKY 行拿不出整行匹配的文件就得不到清单，也不能让宿主机拿自己的 token 新建议题。
 * The test files that passed only on a gate rerun (#658): the files listed before each GATE_FLAKY, matched whole-line
 * against the project's testFile regex and deduped (the unit tests and a later stage may each pass on one rerun; the
 * files before both GATE_FLAKY markers count). reportFlaky opens tickets with it; the PR-acceptance gate uses it too,
 * but only writes the file names into the acceptance report, opening no ticket (#720 acceptance review item 2) — the
 * gate output is untrusted PR code, and a forged GATE_FLAKY line that produces no whole-line file match yields no
 * list, and must not make the host open tickets with its own token.
 */
export const rerunPassedFiles = (gateOutput: string, testFile: RegExp = DEFAULT_TEST_FILE): string[] => {
  const before = gateOutput.split("GATE_FLAKY").slice(0, -1).join("\n");
  return [...new Set(before.match(new RegExp(`^${testFile.source}$`, "gm")) ?? [])];
};

/**
 * reportFlaky 的分组与匹配（#607）：门槛里重跑才通过的文件按 flakyFailures 的签名分组，同签名共用一个议题；
 * 解析不到报错（摘要被截断）的文件签名为空串，各自一组、没有标记，只按标题去重。每组生成新议题标题
 * （组里第一个文件，多文件加「等 N 个文件」）和正文末尾的隐藏标记 `<!-- flaky-sig: … -->`（签名里的 `-->`
 * 换成 `--›`，免得提前收掉注释），再在已开的 flaky 议题里按 ①正文含标记 → ②标题 `偶发失败：<文件>` 找 existing。
 * Grouping and matching for reportFlaky (#607): files that passed only on a gate rerun are grouped by flakyFailures signature, one ticket per signature;
 * files with no parsable error (truncated summary) get an empty signature, each in its own group without a marker, deduped by title only. Each group gets a new ticket title
 * (its first file, plus "and N files" for several) and a hidden marker at the end of the body `<!-- flaky-sig: … -->` (`-->` in the signature
 * becomes `--›` so the comment doesn't close early); existing is looked up among open flaky tickets by ① body contains the marker → ② title `偶发失败：<file>`.
 */
export const flakyTickets = (
  files: string[],
  after: string,
  open: { number: number; title: string; body: string }[],
  testFile: RegExp = DEFAULT_TEST_FILE,
  m: Messages = messages(),
): { files: string[]; signature: string; marker?: string; title: string; existing?: number }[] => {
  const signatures = new Map(flakyFailures(after, testFile).map((f) => [f.file, f.signature]));
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const key = signatures.get(file) || `按标题：${file}`;
    const group = groups.get(key);
    if (group) group.push(file);
    else groups.set(key, [file]);
  }
  return [...groups.values()].map((groupFiles) => {
    const signature = signatures.get(groupFiles[0]!) ?? "";
    const marker = signature ? `<!-- flaky-sig: ${signature.replaceAll("-->", "--›")} -->` : undefined;
    const title = m.flakyTitle(groupFiles[0]!, groupFiles.length);
    const existing = (marker ? open.find((i) => i.body.includes(marker)) : undefined)
      ?? open.find((i) => groupFiles.some((f) => i.title === m.flakyTitle(f, 1)));
    return { files: groupFiles, signature, marker, title, existing: existing?.number };
  });
};

/**
 * 偶发失败的一次出现，记在 .sandcastle/logs/flaky.json，flakyTriage 按它判断「同一文件 7 天内第二次」。
 * One occurrence of a flaky failure, stored in .sandcastle/logs/flaky.json; flakyTriage uses it for "the same file a second time within 7 days".
 */
export type FlakySighting = { file: string; signature: string; at: string; issue: string };
export const FLAKY_WINDOW_DAYS = 7;

/**
 * 报错只是超时或连不上（负载、并发抢 PG 这类环境症状）：签名含 timeout / timed out / ETIMEDOUT / ECONN* / connect / 超时 / 连接。
 * 签名为空（摘要截断、日志被冲掉）也算：没有报错可查，新建议题只会是一个没法修的空议题（#1236）。
 * The error is just a timeout or connection failure (environmental symptoms like load or contention for PG): the signature contains timeout / timed out / ETIMEDOUT / ECONN* / connect / 超时 / 连接.
 * An empty signature (truncated summary, log overwritten) counts too: with no error to investigate, a ticket would be empty and unfixable (#1236).
 */
export const flakyEnvironmental = (signature: string): boolean =>
  signature === "" || /time(?:d)? ?out|ETIMEDOUT|ECONN|EPIPE|connect|超时|连接/i.test(signature);

/**
 * 偶发失败开不新建议题（2026-11-24）：过去 40 多个偶发失败议题七成是负载下超时、并发抢资源，修完产品代码不变，
 * 单次负载抖动就新建议题会把真 bug（#563、#1141）淹掉。规则：
 * - 已有同签名 / 同标题的议题：照旧在老议题上追加一次出现记录；
 * - 报错是断言失败这类（flakyEnvironmental 为假）：马上新建议题，可能是真 bug；
 * - 只是超时 / 连不上：同一文件在 FLAKY_WINDOW_DAYS 天内已经出现过才新建议题，否则只记一次出现、不新建议题。
 * 返回要新建议题（或追加）的组、只记录的组，以及去掉窗口外旧记录、加上这次出现后的新历史。
 * Whether a flaky failure opens a ticket (2026-11-24): of 40-odd past flaky tickets, 70% were timeouts under load or resource contention, fixed without product code changes;
 * opening a ticket for every load blip buried the real bugs (#563, #1141). Rules:
 * - an existing ticket with the same signature / title: append an occurrence to it as before;
 * - errors like assertion failures (flakyEnvironmental is false): open a ticket right away, it may be a real bug;
 * - only a timeout / connection failure: open a ticket only if the same file already occurred within FLAKY_WINDOW_DAYS days, otherwise just record it.
 * Returns the groups to open (or append to), the groups only recorded, and the new history with out-of-window records dropped and this occurrence added.
 */
export const flakyTriage = <G extends { files: string[]; signature: string; existing?: number }>(
  groups: G[],
  history: FlakySighting[],
  issue: string,
  now: Date,
): { ticket: G[]; deferred: G[]; history: FlakySighting[] } => {
  const since = now.getTime() - FLAKY_WINDOW_DAYS * 86_400_000;
  const recent = history.filter((h) => Date.parse(h.at) >= since);
  const ticket: G[] = [];
  const deferred: G[] = [];
  for (const g of groups) {
    const seenBefore = recent.some((h) => g.files.includes(h.file));
    (g.existing !== undefined || !flakyEnvironmental(g.signature) || seenBefore ? ticket : deferred).push(g);
  }
  const at = now.toISOString();
  const sightings = groups.flatMap((g) => g.files.map((file) => ({ file, signature: g.signature, at, issue })));
  return { ticket, deferred, history: [...recent, ...sightings] };
};

/**
 * 一个议题都没开工就空转退出时打印的原因。`waiting` 是最后一次调度里被还开着的 blocker 挡住的议题（议题号 → blocker 议题号），
 * 按议题号升序逐行写出「#n 等 #m、#k」；为空时说明没有可以开工的议题（没有带 picked 标签、还没开工的议题，或者都在等人审 PR / 带 stuck）。
 * 不存在的 blocker 会被打 stuck，不在 `waiting` 里，所以通用原因里要提到 stuck。
 * Reason printed when the run idles out without starting any ticket. `waiting` holds the tickets blocked by still-open blockers in the last pass (ticket → blocker numbers),
 * written one per line in ascending ticket order as "#n waiting on #m, #k"; when empty, explains that no ticket can start (no un-started ticket with the picked label, or all waiting on PR review / labelled stuck).
 * Missing blockers get labelled stuck and aren't in `waiting`, so the generic reason mentions stuck.
 */
export const idleSummary = (waiting: ReadonlyMap<number, number[]>, labels: { picked: string; stuck: string }): string => {
  if (waiting.size === 0)
    return t(
      `没有可以开工的议题：没有带 ${labels.picked} 标签、还没开工的议题，或者都在等人审 PR / 带 ${labels.stuck} 等人处理`,
      `No ticket can start: no un-started ticket labelled ${labels.picked}, or all are waiting on PR review / labelled ${labels.stuck} for a human`,
    );
  const lines = [...waiting]
    .sort(([a], [b]) => a - b)
    .map(([n, blockers]) => {
      const refs = blockers.map((b) => `#${b}`);
      return t(`  #${n} 等 ${refs.join("、")}`, `  #${n} waiting on ${refs.join(", ")}`);
    });
  return [t("一个议题都没开工就结束了，原因：", "Stopped without starting any ticket:"), ...lines].join("\n");
};

/**
 * 运行结束时还有范围内的议题因 prep 出错被跳过时打印的说明（#471）：这些议题没 stuck、没 blocker，空转退出照旧打
 * 「全部完成」会让人以为都做完了（S2 压测里 30 个只合并 6 个）。`nums` 按议题号升序列出，提示详情在错误日志、下次运行会重试。
 * 不说「全部完成」，也不写 All done。
 * Printed when the run ends with in-scope tickets skipped by prep errors (#471): those tickets are neither stuck nor
 * blocked, so an idle exit claiming "All done" would read as everything finished (the S2 load run merged only 6 of 30).
 * `nums` is listed in ascending ticket order, pointing at the error log and the next run's retry.
 * Never says "全部完成" or "All done".
 */
export const prepErrorSummary = (nums: readonly number[]): string => {
  const sorted = [...nums].sort((a, b) => a - b);
  return t(
    `这次运行有 ${sorted.length} 个范围内的议题 prep 出错被跳过：${sorted.map((n) => `#${n}`).join("、")}，详情见错误日志；下次运行会重试`,
    `${sorted.length} in-scope ticket${sorted.length === 1 ? "" : "s"} were skipped by prep errors this run: ${sorted.map((n) => `#${n}`).join(", ")}; details are in the error log, and the next run will retry them`,
  );
};

/** 展开的深度上限（被选议题往下数几层）。 / The depth cap of the expansion (how many levels below a selected ticket). */
const ONLY_EXPAND_DEPTH = 3;
/** 展开收进来的后代总数上限（所有被选议题共用），封住环和超长清单带来的查询量。 / The total cap on collected descendants (shared by all selected tickets), bounding the lookups a cycle or a long list could cause. */
const ONLY_EXPAND_MAX = 100;

/**
 * expandOnly 的结果（#623）：descendants 是每个被选议题展开出的全部后代（没拆分的是空列表，范围用它）；split 是
 * 展开树里「自己已拆分」的议题——正文取到了、`## Split into` 非空、而且子议题全收进来了（没被总数上限截掉）。
 * 退出判定只遍历不在 split 里的议题（叶子）：拆过的议题会一直 open、按它算永远是 waiting。正文取不到的议题、到了
 * 深度上限没往下展开的议题、子议题被上限截掉的议题都不在 split 里，照旧留在遍历里（fail-closed：按自己的状态算）。
 * The result of expandOnly (#623): descendants is every selected ticket's full descendant list (empty when it hasn't
 * split; the scope uses it); split holds the tickets in the expansion tree that have split themselves — body
 * fetched, a non-empty `## Split into`, and every child collected (none cut by the total cap). The exit decision
 * walks only tickets outside split (the leaves): a split ticket stays open and would count as waiting forever. A
 * ticket whose body is unavailable, one at the depth cap never expanded, and one whose children were cut by the cap
 * are all outside split and stay in the walk (fail-closed: judged by their own state).
 */
export interface OnlyExpansion {
  descendants: Map<number, number[]>;
  split: Set<number>;
}

/**
 * 展开 SANDCASTLE_ONLY 的选中范围（#623）：被选议题正文 `## Split into` 清单里的子议题自动算进范围，子议题再拆出的
 * 孙议题递归也算（BFS，visited 防环，深度上限 3、总数上限 100）。展开本身仍只认 Split into 清单；`## Parent`
 * 指回名单内父议题的议题由 only-scope.ts 的 `inOnlyScope` 另行算进范围（#958 的决定，#961），可信作者过滤照旧兜底。
 * `bodyOf` 返回 undefined（查不到正文）时这个议题不展开：fail-closed，宁可范围
 * 不变也不按猜的扩大。返回每个被选议题展开出的全部后代和已拆分的议题（OnlyExpansion）；一个议题的正文在一次展开里只取一次。
 * Expand the SANDCASTLE_ONLY selection (#623): children listed in a selected ticket's `## Split into` count as in
 * scope automatically, and grandchildren recursively (BFS, visited against cycles, depth cap 3, total cap 100).
 * The expansion itself still counts only the Split into list; a ticket whose `## Parent` names a listed parent
 * enters the scope through only-scope.ts's `inOnlyScope` instead (the #958 decision, #961), with the trusted-author
 * filter still as the backstop. A bodyOf returning undefined (body unavailable) leaves that ticket unexpanded:
 * fail-closed — the scope stays put rather than widening on a guess. Returns every selected ticket's full descendant
 * list and the tickets that have split (OnlyExpansion); a ticket's body is fetched once per expansion.
 */
export const expandOnly = (roots: number[], bodyOf: (n: number) => string | undefined): OnlyExpansion => {
  // 备忘 bodyOf：同一个议题（多个被选议题共用的后代）只取一次正文。 / Memoize bodyOf: a ticket shared by several roots has its body fetched once.
  const bodies = new Map<number, string | undefined>();
  const body = (n: number): string | undefined => {
    if (!bodies.has(n)) bodies.set(n, bodyOf(n));
    return bodies.get(n);
  };
  const out = new Map<number, number[]>();
  const split = new Set<number>();
  let total = 0;
  for (const root of roots) {
    const seen = new Set<number>([root]); // 每个被选议题自己的 visited：含 root，指回自己也不重复收。 / Each root's own visited set: it includes the root, so a list pointing back at it collects nothing twice.
    const queue: { n: number; depth: number }[] = [{ n: root, depth: 0 }];
    const found: number[] = [];
    while (queue.length > 0) {
      const { n, depth } = queue.shift()!;
      const text = body(n);
      if (text === undefined) continue;
      const children = splitChildren(text);
      // 子议题有被总数上限截掉的就不算已拆分（fail-closed：留在退出判定里）。 / Children cut by the total cap mean it doesn't count as split (fail-closed: it stays in the exit decision).
      let complete = true;
      for (const child of children) {
        if (seen.has(child)) continue;
        if (total >= ONLY_EXPAND_MAX) {
          complete = false;
          continue;
        }
        seen.add(child);
        found.push(child);
        total += 1;
        // 到了深度上限的后代收进范围但不再展开（也就不再取它的正文）。 / A descendant at the depth cap is collected but never expanded (its body is never fetched either).
        if (depth + 1 < ONLY_EXPAND_DEPTH) queue.push({ n: child, depth: depth + 1 });
      }
      if (children.length > 0 && complete) split.add(n);
    }
    out.set(root, found);
  }
  return { descendants: out, split };
};

/**
 * SANDCASTLE_ONLY 退出判定要遍历的议题（#623）：已拆分的被选议题（展开结果非空）换成它的后代，后代里自己又拆过的
 * （在 split 里的中间层）也去掉、只留没再拆分的叶子——拆过的议题会一直 open（子议题没全关就不自动关），按它算会
 * 永远是 waiting、空转到 maxIdlePolls；没拆分的保持原样。正文取不到或到了深度上限的后代不在 split 里，照旧
 * 留下（fail-closed）。一个被选议题的后代全被去掉（只剩环）时保留它本身。同一个议题被多个被选议题列到时去重，按议题号升序。
 * The tickets the SANDCASTLE_ONLY exit decision walks (#623): a selected ticket that has split (a non-empty
 * expansion) is replaced by its descendants, minus those that split again themselves (mid-level tickets in split),
 * leaving only leaves — a split ticket stays open (auto-closing waits for every child to close) and would count as
 * waiting forever, idling to maxIdlePolls; an unsplit one stays as is. Descendants whose body is unavailable or that
 * sit at the depth cap aren't in split and stay (fail-closed). A selected ticket whose descendants are all removed
 * (only a cycle left) keeps itself. A ticket listed by several selected tickets is deduped, in ascending number order.
 */
export const onlyTargets = (roots: number[], expansion: OnlyExpansion): number[] => {
  const out = new Set<number>();
  for (const root of roots) {
    const leaves = (expansion.descendants.get(root) ?? []).filter((n) => !expansion.split.has(n));
    if (leaves.length > 0) for (const n of leaves) out.add(n);
    else out.add(root);
  }
  return [...out].sort((a, b) => a - b);
};
