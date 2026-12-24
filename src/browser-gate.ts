// 浏览器验收作为自动合并的硬条件：改了页面的议题，脚本自己核对 .browser-check/ 的产物和 review 的 <browser-check> 标签，
// 不满足就留 PR，原因逐条写缺什么。纯函数，main.ts 的 land() 按 browserVerdict 的结论决定。
// Browser checks as a hard condition for auto-merge: for tickets that change pages, the script itself checks the .browser-check/ output
// and the review's <browser-check> tag; if anything is missing the PR is left open, with each missing item spelled out. Pure functions; land() in main.ts acts on browserVerdict.

import type { AcceptVerdict } from "./re-review.ts";
import type { Messages } from "./i18n.ts";
import { ARTIFACTS_DIR } from "./artifacts.ts";
import { t } from "./term.ts";

/** .browser-check/ 拷到宿主机后的内容（main.ts 的 collectBrowserCheck）。 / The .browser-check/ contents copied to the host (collectBrowserCheck in main.ts). */
export type BrowserCheck = { result?: string; shots: string[] };

/**
 * 验收会话交回的浏览器验收产物（runSession 返回值的 browser 字段；#753 已接上，没碰到页面或会话中断时没有产物，字段仍可选）。
 * The browser-check artifacts an acceptance session hands back (the browser field of runSession's return; wired by #753, absent
 * when no pages were touched or the session was interrupted, so the field stays optional).
 */
export type AcceptBrowser = {
  check?: BrowserCheck; // .browser-check/ 的内容 / the .browser-check/ contents
  tags?: string[]; // review 里 <browser-check> 标签的全部取值 / every value of the review's <browser-check> tag
  verdict?: string; // review 里 <browser-verdict> 的逐条结论 / the review's per-step <browser-verdict>
  stale?: string[] | "unknown"; // 验收之后改到的页面（browserAt..HEAD） / pages changed after the check (browserAt..HEAD)
  envError?: string; // 浏览器环境起不来的报错 / the error when the browser environment wouldn't start
};

/**
 * 改动的文件里命中 browser.pagePaths 的那些。
 * The changed files that match browser.pagePaths.
 */
export const pageFiles = (changed: string[], pagePaths: RegExp[]): string[] =>
  changed.filter((f) =>
    pagePaths.some((r) => {
      // 带 g / y 标志的正则 test 会记住 lastIndex，反复用会漏判。 / Regexes with g / y remember lastIndex across test calls and would miss matches.
      r.lastIndex = 0;
      return r.test(f);
    }),
  );

// 只看列表行和表格行：图例（「✅ 通过 ❌ 没过」）不算。 / Only list and table rows: a legend line ("✅ pass ❌ fail") doesn't count.
const ITEM_LINE = /^\s*([-*]|\d+\.|\|)/;
// 不带 U+FE0F：「⚠️」里也有「⚠」；「未验」也算没过（#775，ADR 0019）：verify 用完轮数仍剩「未验」行时由这里挡住自动合并。
// Without U+FE0F: "⚠️" contains "⚠" too; an "unverified" row counts as failing too (#775, ADR 0019): when verify runs out
// of rounds with "unverified" rows left, this is what blocks the auto-merge.
const FAILED = /❌|⚠|未验/;
// 文件名认 Unicode 字母 / 数字（中文等非 ASCII 不截断，#763）和组合字符（NFD 的变音符不把名字截断）。 / Filenames take Unicode letters / digits (non-ASCII like Chinese isn't truncated, #763) and combining marks (an NFD diacritic doesn't cut the name).
const SHOT_REF = /[\p{L}\p{M}\p{N}_.-]+\.(png|jpe?g)/giu;
const basename = (p: string) => p.split(/[\\/]/).at(-1) ?? p;
// 评审逐条结论里没通过的行：行首（去掉 `-` / `*` / `1.` 列表符号后）是 ❌ 或 ❓。 / Failing rows in the reviewer's per-step verdict: ❌ or ❓ at the start of the line (after any `-` / `*` / `1.` list marker).
const VERDICT_FAILED = /^([-*]|\d+\.)?\s*(❌|❓)/;

/**
 * 验收之后（browserAt..HEAD）的改动里命中页面的文件；取不到 diff 时为 "unknown"，按过期处理（fail-closed，#58）。
 * Page files among the changes since the check (browserAt..HEAD); "unknown" when the diff is unavailable, treated as stale (fail-closed, #58).
 */
export const browserStale = (changedSince: string[] | undefined, pagePaths: RegExp[]): string[] | "unknown" =>
  changedSince === undefined ? "unknown" : pageFiles(changedSince, pagePaths);

/**
 * rebase 解冲突改到的页面：冲突文件，加上 rebase 后新出现在议题 diff 里的文件（rebase 前已有的不算，sha 变了不能用两点 diff，#58）。
 * before 或 after 取不到时为 "unknown"。
 * Pages touched by resolving rebase conflicts: the conflicting files plus files newly appearing in the ticket diff after the rebase
 * (ones already there before don't count; the sha changed so a two-dot diff won't do, #58). "unknown" when before or after is unavailable.
 */
export function rebasePageHits(
  conflictFiles: string[], before: string[] | undefined, after: string[] | undefined, pagePaths: RegExp[],
): string[] | "unknown" {
  if (before === undefined || after === undefined) return "unknown";
  const had = new Set(before);
  return pageFiles([...new Set([...conflictFiles, ...after.filter((f) => !had.has(f))])], pagePaths);
}

// RESULT.md 里没通过的行：列表 / 表格行且带 ❌ / ⚠ / 「未验」。 / Failing rows in RESULT.md: list / table rows carrying ❌ / ⚠ / "unverified".
const failedResultRows = (result: string): string[] =>
  result.split("\n").filter((l) => ITEM_LINE.test(l) && FAILED.test(l)).map((l) => l.trim());

// 评审逐条结论里没通过的行：行首（去掉列表符号后）是 ❌ 或 ❓。 / Failing rows in the reviewer's per-step verdict: ❌ or ❓ at the line start (after any list marker).
const failedVerdictRows = (verdict: string): string[] =>
  verdict.split("\n").map((l) => l.trim()).filter((l) => VERDICT_FAILED.test(l));

// 真截图：主名为空（整个文件名就是 .png 这类）的不是真截图——扩展名过滤会把它们收进 shots（main.ts 的 collectBrowserCheck），
// 但它们能把任何以中文结尾的引用当成后缀命中；目录里只剩它们时按没有截图处理（#798，只收紧）。
// Real screenshots: an empty main name (the whole filename being ".png" etc.) isn't one — the extension filter collects it into shots
// (collectBrowserCheck in main.ts), yet it suffix-matches any Chinese-ending reference; a directory holding only those counts as
// no shots (#798, tightening only).
const realShots = (b: BrowserCheck): string[] => b.shots.filter((s) => !/^\.(png|jpe?g)$/i.test(basename(s)));

// RESULT.md 引用而截图目录里没有的文件名。 / Filenames referenced by RESULT.md but missing from the shot directory.
const missingShots = (b: BrowserCheck, shots: string[]): string[] => {
  // 两边都 NFC 再比：正文与文件名的正规化形式不一致时不误报（#763）。 / Compare after NFC on both sides: mismatched normalization forms between text and filenames are no false miss (#763).
  const have = new Set(shots.map((s) => basename(s).normalize("NFC")));
  // \p{L} 会把正文里紧贴文件名的文字吞进 token（「截图见03-完工.png」整串被取出），token 以某个已有截图名结尾也算存在；
  // 报缺仍用完整 token，不截断（#763）。 / \p{L} absorbs text glued to a filename into the token ("截图见03-完工.png" comes out whole), so a token ending with an
  // existing shot name counts as present; misses are still reported by the full, untruncated token (#763).
  // 后缀只在旧 ASCII 正则本来就会截断的位置才认：已有名的首字符是 [\w]（ASCII 主名，中文主名必须全名相等——列表.png 在
  // 不放行 02-客户列表.png，#798），且紧挨在已有名前面的字符不是 [\w.-]（按码点取，代理对不拆开），否则 a.png 在时
  // home-a.png 也会被放行。 / A suffix only counts where the old ASCII regex would have cut anyway: the existing name starts with [\w]
  // (an ASCII main name; a Chinese main name must match in full — 列表.png present doesn't pass 02-客户列表.png, #798) and the character
  // right before it isn't [\w.-] (taken by code point, so surrogate pairs stay whole), otherwise home-a.png would pass whenever a.png exists.
  const cutAt = (f: string, n: string) =>
    f.length > n.length && /^[A-Za-z0-9_]/.test(n) && f.endsWith(n) &&
    !/[\w.-]/.test([...f.slice(0, -n.length)].at(-1) ?? "");
  return [...new Set(b.result?.match(SHOT_REF) ?? [])]
    .map((f) => f.normalize("NFC"))
    .filter((f) => !have.has(f) && ![...have].some((n) => cutAt(f, n)));
};

/**
 * 浏览器验收缺什么（空数组就是都满足）：至少一张截图；RESULT.md 存在、列表行没有 ❌ / ⚠ / 「未验」、引用的截图都在；review 标签是 done；
 * 验收之后没再改页面（stale 为空或不传）；标签是 done 时，评审有逐条的 browser-verdict 且没有 ❌ / ❓ 行（#84）。
 * What the browser check is missing (empty means all satisfied): at least one screenshot; RESULT.md exists, its list rows have no ❌ / ⚠ /
 * "unverified", and the screenshots it references exist; the review tag is done; no page changed after the check (stale empty or omitted);
 * when the tag is done, the reviewer gave a per-step browser-verdict with no ❌ / ❓ rows (#84).
 */
export function browserProblems(
  b: BrowserCheck | undefined, tag: string | undefined, m: Messages, stale?: string[] | "unknown", verdict?: string,
): string[] {
  if (!b) return [m.browserNotDone];
  const problems: string[] = [];
  // 验收之后又改了页面，截图对应的不是最终代码（#58）。 / Pages changed after the check, so the screenshots don't show the final code (#58).
  if (stale === "unknown") problems.push(m.browserStaleUnknown);
  else if (stale?.length) problems.push(m.browserStale(m.list(stale)));
  const shots = realShots(b);
  if (shots.length === 0) problems.push(m.browserNoShots);
  if (b.result === undefined) problems.push(m.browserNoResultFile);
  else {
    const failed = failedResultRows(b.result);
    if (failed.length) problems.push(m.browserFailedItems(failed));
    const missing = missingShots(b, shots);
    if (missing.length) problems.push(m.browserMissingShots(m.list(missing)));
  }
  const value = tag?.trim();
  if (value !== "done") problems.push(value ? m.browserTagNotDone(value) : m.browserNoTag);
  // done 必须基于评审自己看截图的结论（#84）；不比对 RESULT.md 的步骤，那交给评审。
  // done must rest on the reviewer's own look at the screenshots (#84); RESULT.md's steps aren't compared here, that's the reviewer's job.
  else if (!verdict?.trim()) problems.push(m.browserNoVerdict);
  else {
    const failed = failedVerdictRows(verdict);
    if (failed.length) problems.push(m.browserVerdictFailed(failed));
  }
  return problems;
}

/**
 * 合并前的结论：没改页面不挡；改了页面但项目没配浏览器验收、或验收有缺，给出留 PR 的原因 block。
 * The pre-merge verdict: no page changes, no block; pages changed but the project has no browser check configured, or the check falls short, gives a reason `block` for leaving the PR.
 */
export function browserVerdict(
  x: { pages: boolean; hasBrowser: boolean; browser?: BrowserCheck; tag?: string; stale?: string[] | "unknown"; verdict?: string },
  m: Messages,
): { block?: string } {
  if (!x.pages) return {};
  if (!x.hasBrowser) return { block: m.reasonNoBrowserConfig };
  const problems = browserProblems(x.browser, x.tag, m, x.stale, x.verdict);
  return problems.length ? { block: m.reasonBrowser(problems.join(m.sep)) } : {};
}

// review 标签的多个取值去掉首尾空白、去重后只剩一个才算有值：多个值不一致等于没给（acceptVerdict 的多值规则同款）。
// The review tag counts only when its values, trimmed and deduped, leave exactly one: disagreeing values count as none given
// (the same multi-value rule acceptVerdict applies).
const uniqueTag = (tags: string[] | undefined): string | undefined => {
  const values = new Set((tags ?? []).map((s) => s.trim()));
  return values.size === 1 ? [...values][0] : undefined;
};

// 验收会话的浏览器判定分三档（ADR 0017；取打回还是留给人按议题里 decided 的第 3 条）：clean 产物齐全且全过、
// revise 查出来没过、human 没法判定。打回优先于留给人：能确认没过就打回，不把明确的失败混进「留给人」。
// The acceptance session's browser verdict has three grades (ADR 0017; revise-vs-human per the ticket's decided item 3):
// clean (complete artifacts, all pass), revise (checked and failed), human (can't be judged). Revise outranks human: a
// confirmed failure goes back rather than being mixed into "left for a human".
type BrowserKind = "clean" | "revise" | "human";

const browserSessionVerdict = (
  x: { hasBrowser: boolean; browser?: AcceptBrowser }, m: Messages,
): { kind: BrowserKind; entries: string[] } => {
  const b = x.browser;
  if (!x.hasBrowser) return { kind: "human", entries: [m.acceptBrowserNoConfig] };
  // 会话没交产物：按没做浏览器验收报（fail-closed）。 / No artifacts handed back: reported as no check done (fail-closed).
  if (!b) return { kind: "human", entries: [m.browserNotDone] };
  // 环境起不来没法验收，条目只放报错（截到 200 字，别把报告刷爆）。 / A broken environment can't be checked; the entry carries just the error (capped at 200 chars so the report stays readable).
  if (b.envError) return { kind: "human", entries: [m.acceptBrowserEnvError(b.envError.slice(0, 200))] };
  const tag = uniqueTag(b.tags);
  // 打回项：RESULT.md 有没过的行、截图过期、评审逐条结论有 ❌ / ❓。 / Revise items: failing RESULT.md rows, stale screenshots, ❌ / ❓ verdict rows.
  const reviseEntries: string[] = [];
  if (b.check?.result !== undefined) {
    const failed = failedResultRows(b.check.result);
    if (failed.length) reviseEntries.push(m.browserFailedItems(failed));
  }
  if (b.stale === "unknown") reviseEntries.push(m.browserStaleUnknown);
  else if (b.stale?.length) reviseEntries.push(m.browserStale(m.list(b.stale)));
  // 逐条结论只在标签是 done 时看：标签本身不对先按产物不全处理。 / The per-step verdict counts only when the tag is done: a wrong tag is handled as incomplete artifacts first.
  if (tag === "done" && b.verdict?.trim()) {
    const failed = failedVerdictRows(b.verdict);
    if (failed.length) reviseEntries.push(m.browserVerdictFailed(failed));
  }
  if (reviseEntries.length) return { kind: "revise", entries: reviseEntries };
  // 没打到打回项再查产物全不全：缺哪项报哪项，按留给人处理。 / Without revise items, check the artifacts for completeness: each missing item reported, handled as human.
  const entries = browserProblems(b.check, tag, m, b.stale, b.verdict);
  if (entries.length) return { kind: "human", entries };
  return { kind: "clean", entries: [] };
};

// 截图路径由 agent 控制（文件名不可信）：只列能落到 .sandcastle/artifacts/ 下、文件名干净的，防绝对路径前缀（可能含用户名）和
// 破坏报告 markdown 的字符进 PR。宿主机 cwd 本身也可能含 artifacts 段，按最后一次出现定位。与 browser-copy.ts 的 SHOT_NAME
// （只看扩展名、不分大小写）不同，这里是全名白名单、区分大小写（#943）。 / Shot paths come from the agent (file names are untrusted):
// list only ones landing under .sandcastle/artifacts/ with clean names, keeping the absolute host prefix (it may carry a username) and
// report-breaking markdown characters out of the PR. The host's cwd itself may contain the artifacts segment, so anchor on its last
// occurrence. Unlike browser-copy.ts's SHOT_NAME (extension only, case-insensitive), this is a full-name allowlist, case-sensitive (#943).
const REPORT_SHOT_NAME = /^[\p{L}\p{N}_.-]+\.(png|jpe?g)$/u;
const shotLines = (shots: string[], m: Messages): string => {
  const lines: string[] = [];
  for (const raw of shots) {
    const p = raw.replaceAll("\\", "/");
    const at = p.lastIndexOf(`${ARTIFACTS_DIR}/`);
    if (at < 0) continue;
    const rel = p.slice(at);
    if (rel.includes("`") || /[\n\r]/.test(rel)) continue;
    if (!REPORT_SHOT_NAME.test(basename(rel))) continue;
    lines.push(`- \`${rel}\``);
  }
  return lines.length ? `\n\n${m.acceptBrowserShots}\n${lines.join("\n")}` : "";
};

/**
 * 验收结论接浏览器验收判定（#752，ADR 0017）：没碰到页面原样返回；碰到页面则按验收会话交回的产物判——
 * 打回（RESULT ❌ / 截图过期 / 评审逐条 ❌）或留给人（没配、环境起不来、产物不全），结论句与条目追加成报告的「浏览器验收」节，
 * 打回 / 留给人时节内再附「截图」小段列出落盘的截图路径（#943），人看报告就能找到截图；全过不加节、也不列截图。
 * 会话自己的 revise / human 不抬成 merge。
 * The acceptance verdict goes through the browser-check verdict (#752, ADR 0017): no page changes, returned as-is; pages changed,
 * judged from the artifacts the acceptance session handed back — revise (RESULT ❌ / stale screenshots / failing verdict rows) or
 * human (no config, broken environment, incomplete artifacts), the conclusion and entries appended as the report's browser-check section,
 * with a screenshots subsection (#943) listing the on-disk shot paths on revise / human so people can find them from the report;
 * everything passing gets neither the section nor the listing. The session's own revise / human never upgrades to merge.
 */
export function withBrowser(
  v: AcceptVerdict, x: { pages: boolean; hasBrowser: boolean; browser?: AcceptBrowser }, m: Messages,
): AcceptVerdict {
  if (!x.pages) return v;
  const { kind, entries } = browserSessionVerdict(x, m);
  // 全过不动结论也不加节：报告只写有事的结论，不刷存在感。 / All passing: no verdict change, no section — the report carries conclusions that matter, not noise.
  if (kind === "clean") return v;
  let verdict: AcceptVerdict["verdict"];
  if (kind === "revise") verdict = "revise";
  else if (v.verdict === "merge") verdict = "human";
  else verdict = v.verdict;
  const body = [kind === "revise" ? m.acceptBrowserRevise : m.acceptBrowserHuman, ...entries.map((e) => `- ${e}`)].join("\n");
  const section = `### 浏览器验收\n\n${body}${shotLines(x.browser?.check?.shots ?? [], m)}`;
  return { ...v, verdict, report: v.report ? `${v.report}\n\n${section}` : section };
}

/**
 * 议题正文里有没有 Browser check：实现指引里的列表项 `- **Browser check**`（prompts/ticket-sizing.md），不是 `##` 节。
 * Whether the ticket body has a Browser check: the `- **Browser check**` list item of the implementation guide (prompts/ticket-sizing.md), not a `##` section.
 */
export const ticketHasBrowserCheck = (body: string): boolean => /\*\*Browser check\*\*/.test(body);

/**
 * 项目有页面（探测到网页界面或配了 browser.pagePaths）却没配浏览器验收时的提醒：run 启动时和 doctor 共用这段文案。
 * 只打在终端，按终端语言（term.ts 的 t）。docPath 是 config 文档路径（onboard.ts 的 manual）。
 * The reminder when the project has pages (a detected web UI or browser.pagePaths set) but no browser check configured: shared by run's startup and doctor.
 * Terminal only, in the terminal language (t in term.ts). docPath is the config manual path (manual in onboard.ts).
 */
export const browserSetupWarning = (docPath: string): string =>
  t(
    `探测到网页界面（或配了 browser.pagePaths），但 PROJECT.md 没有「浏览器验收」：改页面的议题会留给人看、不会自动合并。补法：重跑 onboard 让它写这一节；或在 .sandcastle/PROJECT.md 里手动加 \`## 浏览器验收\`（怎么准备数据、在后台起 dev server、登录、查日志），写法见 ${docPath} 的「浏览器验收」一节。`,
    `A web UI was detected (or browser.pagePaths is set), but PROJECT.md has no Browser check section: tickets that change pages are left for a human and won't auto-merge. To fix: rerun onboard so it writes the section; or add \`## Browser check\` to .sandcastle/PROJECT.md by hand (preparing data, starting the dev server in the background, logging in, checking logs), following the Browser check section of ${docPath}.`,
  );
