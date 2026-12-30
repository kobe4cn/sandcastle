// 看板规则卡的数据层（#1341）：从解析后的项目配置推出「当前生效的放行规则」结构化条目，给只读的
// GET /api/rules 用。服务端只给 kind + 参数，不拼中英文句子——句子由 #1342 的页面文案拼。
// 条目按议题里的固定顺序排：保护路径 → human-merge → 浏览器验收 → 并发 → 一票一 PR；「没配不显示」按
// 生效值判断（父议题 #1307 的 decided 评论）：protectedPaths / browser.pagePaths 是空数组就不出对应条目，
// 其余三条永远在（默认值也在生效）。字符串字段（保护路径的正则 source、human-merge 标签名）按看板的固定
// 顺序逐字段清洗：sanitizeText → 控制台脱敏 → clipText（截断处补「…」）——先剥控制字符脱敏才认得被转义序列劈开的秘密
// （#1089 评审），截断放最后；绝不整串脱敏序列化后的 JSON。正则 source 可能很长，逐条截（每条上限见
// PATH_MAX）、条目绝不因整体超长被丢掉。
// Board rules card's data layer (#1341): derives the currently effective merge rules as structured entries from
// a resolved project config, for the read-only GET /api/rules. The server hands out kind + parameters only,
// never bilingual sentences — the page copy (#1342) writes those. Entries follow the issue's fixed order:
// protected paths → human-merge → browser acceptance → parallelism → one PR per ticket; "unset means hidden"
// reads the effective values (the parent #1307's decided comment): an empty protectedPaths /
// browser.pagePaths leaves the matching entry out, the other three always appear (defaults are effective too).
// String fields (protected-path regex sources, the human-merge label) are cleaned per field in the board's
// fixed order: sanitizeText → console redaction → clipText (a cut ends in "…") — control characters go first so redaction
// recognizes a secret split by escape sequences (#1089 review), truncation last; the serialized JSON is never
// redacted as a whole. A regex source can be long, so each clips alone (per-entry cap in PATH_MAX) and no
// entry is ever dropped for total length.
import type { Project } from "../profile.ts";
import { clipText, sanitizeText } from "./redact.ts";

/**
 * 单条保护路径的截断上限（码点），对齐看板标题的 200：本仓库最长的保护路径 source 有 131 码点（浏览器验收时
 * 120 把它截成了像另一条正则的样子），200 让真实配置整条放下，恶意长的 source 也不会把规则挤掉。
 * Per-path code-point cap, aligned with the board title's 200: this repo's longest protected-path source is 131
 * code points (browser acceptance caught 120 clipping it into what looked like a different regex); 200 keeps the
 * real config whole while a maliciously long source still never crowds the rule out.
 */
const PATH_MAX = 200;

/** human-merge 标签名的截断上限（码点），对齐看板 phase / PR 号的 60。 / Code-point cap for the human-merge label, aligned with the board's 60 for phase / PR numbers. */
const LABEL_MAX = 60;

/** 看板规则卡的一条放行规则：服务端只给 kind + 参数，中英文句子由 #1342 的页面文案拼。 / One merge rule on the board's rules card: the server hands out kind + parameters only, the page copy (#1342) writes the sentences. */
export type BoardRule =
  | { kind: "protected"; paths: string[] }
  | { kind: "humanMerge"; label: string }
  | { kind: "browser" }
  | { kind: "parallel"; n: number }
  | { kind: "onePr" };

/**
 * clipText 加截断标记：超上限时取前 max - 1 个码点再补「…」，总长仍不超 max——截掉的正则 source 末尾没标记会被
 * 看成另一条完整的正则（#1341 浏览器验收）。没超上限原样返回。
 * clipText with a truncation marker: over the cap it keeps the first max - 1 code points plus "…", still within
 * max — a clipped regex source with no marker reads as a different, complete regex (#1341 browser acceptance).
 * Within the cap it returns as-is.
 */
function clipMarked(s: string, max: number): string {
  return Array.from(s).length <= max ? s : clipText(s, max - 1) + "…";
}

/**
 * 从解析后的项目配置推出当前生效的放行规则条目：protectedPaths 非空才出 protected（paths 逐条取 .source），
 * browser.pagePaths 非空才出 browser；humanMerge 取 labels.humanMerge 实际值、parallel 取 maxParallel
 * （照解析后的值原样带，与调度器实际用的一致）、onePr 固定出一条。redact 是控制台脱敏函数（consoleRedactor
 * 的产物，接线见 server.ts 的 ui()），不传按恒等（测试直调）。
 * Derives the currently effective rule entries from a resolved project config: protected only when
 * protectedPaths is non-empty (paths carrying .source one by one), browser only when browser.pagePaths is
 * non-empty; humanMerge carries labels.humanMerge verbatim, parallel carries maxParallel (the resolved value
 * as-is — the same one the scheduler uses), onePr always emits. redact is the console's redaction function
 * (consoleRedactor's product, wired in server.ts's ui()); identity when omitted (direct test calls).
 */
export function boardRules(p: Project, redact?: (s: string) => string): BoardRule[] {
  const clean = (s: string, max: number): string => clipMarked((redact ?? ((x) => x))(sanitizeText(s)), max);
  const rules: BoardRule[] = [];
  if (p.protectedPaths.length > 0) rules.push({ kind: "protected", paths: p.protectedPaths.map((re) => clean(re.source, PATH_MAX)) });
  rules.push({ kind: "humanMerge", label: clean(p.labels.humanMerge, LABEL_MAX) });
  if (p.browser.pagePaths.length > 0) rules.push({ kind: "browser" });
  rules.push({ kind: "parallel", n: p.maxParallel });
  rules.push({ kind: "onePr" });
  return rules;
}
