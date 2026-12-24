// 受保护路径作为自动合并的关卡：议题的最终 diff 改到 protectedPaths 命中的文件就不自动合并，留 PR 给人看。
// 纯函数，main.ts 的 land() 和 rebaseAndMerge() 按 protectedBlock 的结论决定（见 docs/adr/0003-protected-paths.md）。
// Protected paths as an auto-merge gate: if a ticket's final diff touches a file matched by protectedPaths, it isn't auto-merged and the PR is left for a human.
// Pure functions; land() and rebaseAndMerge() in main.ts act on protectedBlock (see docs/adr/0003-protected-paths.md).

import { section } from "./guide.ts";
import type { Messages } from "./i18n.ts";

/** 一个命中：文件（相对仓库根）和它命中的规则源码。 / One hit: the file (relative to the repo root) and the source of the rule it matched. */
export type ProtectedHit = { file: string; rule: string };

/**
 * 改动的文件里命中 protectedPaths 的那些，按 diff 顺序；每个文件只报第一条命中的规则（String(re)）。
 * The changed files that match protectedPaths, in diff order; each file reports only the first rule it matches (String(re)).
 */
export function protectedHits(changed: string[], rules: RegExp[]): ProtectedHit[] {
  const hits: ProtectedHit[] = [];
  for (const file of changed) {
    const rule = rules.find((r) => {
      // 带 g / y 标志的正则 test 会记住 lastIndex，反复用会漏判。 / Regexes with g / y remember lastIndex across test calls and would miss matches.
      r.lastIndex = 0;
      return r.test(file);
    });
    if (rule) hits.push({ file, rule: String(rule) });
  }
  return hits;
}

/**
 * 议题的实现指引（`## Implementation guide` 一节）里 `- **Protected**` 列表项允许改的路径：取项里每个反引号的内容（相对仓库根，`/` 结尾表示目录）。
 * 内容可以带空格；开头的 `./`、`/` 去掉（diff 里的路径不带它们），去掉后为空的（如 `/`）丢弃，免得空前缀放行所有文件。
 * 只认这一项，不认正文其它地方的说法，免得 agent 或外部内容随口放行（docs/adr/0003-protected-paths.md）。
 * Paths the ticket's implementation guide (the `## Implementation guide` section) allows via the `- **Protected**` list item: the content of each backtick span in it (relative to the repo root; a trailing `/` means a directory).
 * Spaces are allowed; a leading `./` or `/` is stripped (diff paths don't have them), and entries left empty (like `/`) are dropped so an empty prefix can't allow every file.
 * Only that item counts, not wording elsewhere in the body, so an agent or outside content can't wave changes through (docs/adr/0003-protected-paths.md).
 */
export function allowedProtected(body: string): string[] {
  const guide = section(body, "Implementation guide");
  return guide
    .split("\n")
    .filter((line) => /^\s*[-*]\s*\*\*Protected\*\*/.test(line))
    .flatMap((line) => [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim().replace(/^(\.?\/)+/, "")))
    .filter((p) => p !== "");
}

/** 文件是否被某条允许项覆盖：`/` 结尾按目录前缀，否则全等。 / Whether an allowed entry covers the file: a trailing `/` is a directory prefix, otherwise exact match. */
const covers = (a: string, file: string) => (a.endsWith("/") ? file.startsWith(a) : file === a);
const isAllowed = (file: string, allowed: string[]) => allowed.some((a) => covers(a, file));

/**
 * 指引里的 `- **Protected**` 项只是声明；要有人确认（议题带 allow-protected 标签，且标签是有写权限的人、不是 agent 打的）才真正放行（验收 H2）。
 * 没确认时返回 pending（声明了但没生效的项），留 PR 时提示人可以怎么做。actorOk 只在带标签时才调用（省一次 timeline），出错由调用方按没确认处理。
 * The guide's `- **Protected**` entries are only a declaration; they take effect once a human confirms them (the ticket carries the allow-protected label,
 * applied by someone with write access rather than the agent) (acceptance H2). Unconfirmed entries come back as pending so the leave-for-human reason
 * can say what to do. actorOk is called only when the label is present (saving a timeline call); callers treat its errors as unconfirmed.
 */
export function grantedProtected(body: string, labelled: boolean, actorOk: () => boolean): { allowed: string[]; pending: string[] } {
  const listed = allowedProtected(body);
  if (listed.length === 0) return { allowed: [], pending: [] };
  return labelled && actorOk() ? { allowed: listed, pending: [] } : { allowed: [], pending: listed };
}

/**
 * 把命中分成议题允许的和仍要挡的，各自保持原顺序。
 * Split hits into those the ticket allows and those still blocked, each in the original order.
 */
export function splitAllowed(hits: ProtectedHit[], allowed: string[]): { blocked: ProtectedHit[]; allowed: ProtectedHit[] } {
  return {
    blocked: hits.filter((h) => !isAllowed(h.file, allowed)),
    allowed: hits.filter((h) => isAllowed(h.file, allowed)),
  };
}

/**
 * 受保护路径挡不挡自动合并：没配规则 → undefined（不挡）；配了规则但 changed 为 undefined（取不到 diff）→ 按命中处理（fail-closed）；
 * 去掉议题允许的（allowed，见 allowedProtected）后还有命中 → 逐条列出的原因，有放行项一个命中都没覆盖时附上提示（多半是路径写错）；都没命中 → undefined。
 * Whether protected paths block auto-merge: no rules → undefined (no block); rules configured but changed is undefined (diff unreadable) → treated as a hit (fail-closed);
 * hits left after dropping the ones the ticket allows (allowed, see allowedProtected) → the reason listing each one, plus a hint when some allowed entries cover no hit (most likely a mistyped path); nothing left → undefined.
 */
export function protectedBlock(changed: string[] | undefined, rules: RegExp[], m: Messages, allowed: string[] = []): string | undefined {
  if (rules.length === 0) return undefined;
  if (changed === undefined) return m.reasonProtectedUnknown;
  const hits = protectedHits(changed, rules);
  const { blocked } = splitAllowed(hits, allowed);
  if (blocked.length === 0) return undefined;
  const unmatched = allowed.filter((a) => !hits.some((h) => covers(a, h.file)));
  return m.reasonProtected(blocked) + (unmatched.length > 0 ? m.protectedAllowedUnmatched(unmatched) : "");
}

/**
 * PR 正文 `## Protected paths` 一节的内容：议题允许的命中逐条「文件 — 规则（ticket allowed）」；没有（含没配规则、取不到 diff）时 undefined，不放这一节。
 * except 里的文件不列：rebase 解冲突后只补报 rebase 前没有的那些（rebase 前的已在 PR 里标过）。
 * Content of the PR body's `## Protected paths` section: each ticket-allowed hit as "file — rule (ticket allowed)"; undefined when there are none (including no rules or an unreadable diff), so the section is omitted.
 * Files in except are left out: after rebase conflict resolution only the ones not there before the rebase are reported (the earlier ones are already flagged in the PR).
 */
export function allowedSection(changed: string[] | undefined, rules: RegExp[], allowed: string[], m: Messages, except: string[] = []): string | undefined {
  if (changed === undefined) return undefined;
  const hits = splitAllowed(protectedHits(changed, rules), allowed).allowed.filter((h) => !except.includes(h.file));
  return hits.length > 0 ? m.protectedAllowed(hits) : undefined;
}
