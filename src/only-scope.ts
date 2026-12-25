// 范围热更新（#874）的纯函数：only.txt 名单的解析、文件对环境变量的替换、重读后范围的重建。
// 这里不读名单内容、不调 forge：main.ts 的 reloadOnly / refreshOnly 只做编排，本模块保证合并规则可单测；
// #1058 起另有控制台设置页保存用的 renderOnly（排版）与 writeOnlyAtomic（唯一的写文件函数：临时文件独占创建、
// 先 .tmp 再 rename、失败清理）。
// Pure functions for the hot-reloaded scope (#874): parsing the only.txt list, the file replacing the
// environment variable, and rebuilding the scope after a re-read. No list contents are read and the forge is
// never called here: main.ts's reloadOnly / refreshOnly do the orchestration, and this module keeps the merge
// rules unit-testable; since #1058 it also carries renderOnly (the layout) and writeOnlyAtomic (the one file-writing
// function: exclusive temp creation, tmp first then rename, cleaned up on failure) behind the console settings
// page's save.
import { closeSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { parentMentions, type OnlyExpansion } from "./guide.ts";

/**
 * 解析范围名单（#874）：逗号或换行分隔，去空白后 `#` 开头的行整行当注释、空行跳过；逗号后带 `#` 的议题引用
 * （如 `12, #13`）照 lifecycle.ts 的 onlyTicketNumbers 去掉开头的一个 `#`。重复的议题只留一次，按第一次出现的
 * 顺序。返回空数组表示不限范围。
 * Parses the scope list (#874): comma or newline separated; a line whose trimmed form starts with `#` is a whole-line
 * comment, blank lines are skipped; a ticket reference with a leading `#` after a comma (e.g. `12, #13`) loses that
 * `#`, matching lifecycle.ts's onlyTicketNumbers. A repeated ticket keeps its first occurrence and order. An empty
 * return means no scope limit.
 */
export const parseOnly = (text: string): string[] => {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    splitNames(line, out);
  }
  return out;
};

/**
 * 一段逗号分隔的名单并进 out（#874）：按逗号切、去两端空白、空串跳过、去掉开头的一个 `#`、已有的不重复加。
 * 不认注释——环境变量 SANDCASTLE_ONLY 一直是这个写法，`#12` 是议题引用；注释规则只在 parseOnly（only.txt）里。
 * Appends a comma-separated list to out (#874): split on commas, trim, skip empties, drop one leading `#`, skip
 * names already present. No comments — SANDCASTLE_ONLY has always parsed this way and `#12` is a ticket reference;
 * the comment rule lives only in parseOnly (only.txt).
 */
const splitNames = (text: string, out: string[]): string[] => {
  for (const token of text.split(",")) {
    const name = token.trim().replace(/^#/, "");
    if (name !== "" && !out.includes(name)) out.push(name);
  }
  return out;
};

/**
 * 本轮生效的名单（#874）：文件存在（fileText 非 undefined）时以文件为准、整体替换环境变量——取并集的话，从
 * 文件里删掉的议题只要还在环境变量里就会继续被领取；文件不存在时用环境变量；文件为空（只有注释或空行）表示
 * 不限范围，环境变量还设着也一样。注释规则只用在文件上：环境变量照旧按逗号切，`#12` 是议题引用而不是注释
 *（否则 SANDCASTLE_ONLY=#12 会解析成空名单、放开成不限范围）。
 * The list in effect this pass (#874): a present file (fileText not undefined) wins and replaces the environment
 * variable wholesale — with a union, a ticket removed from the file would keep being picked up while still listed in
 * the variable; a missing file falls back to the variable; an empty file (comments and blank lines included) means no
 * scope limit, even with the variable still set. The comment rule applies to the file only: the variable keeps its
 * plain comma split, so `#12` is a ticket reference, not a comment (otherwise SANDCASTLE_ONLY=#12 would parse empty
 * and open up to no limit).
 */
export const resolveOnlyRoots = (fileText: string | undefined, env: string | undefined): string[] =>
  fileText !== undefined ? parseOnly(fileText) : splitNames(env ?? "", []);

/**
 * 控制台保存时重写 only.txt 的正文（#1058）：旧文本里 `#` 开头的整行注释按原顺序放最前面、原样保留（注释是
 * 人写的备忘，不是指令，一行不动）；之后每行一个议题号——去重、升序、行首不带 `#`（parseOnly 直接认）。合法
 * 性（正整数、安全整数、必须在当前开着的议题里）由调用方（actions.ts 的 handleScope）保证，本函数只管排版。
 * Renders the only.txt body for the console's save (#1058): whole-line `#` comments from the old text keep their
 * order at the top, verbatim (comments are a human's notes, never instructions — not a line touched); then one
 * issue number per line — deduped, ascending, no leading `#` (parseOnly reads it straight back). Legality (a safe
 * positive integer that is also a currently open issue) is the caller's job (actions.ts's handleScope); this
 * function only lays the text out.
 */
export const renderOnly = (oldText: string, numbers: number[]): string => {
  const comments = oldText.split(/\r?\n/).filter((line) => line.trim().startsWith("#"));
  const nums = [...new Set(numbers)].sort((a, b) => a - b);
  return `${[...comments, ...nums.map(String)].join("\n")}\n`;
};

/**
 * only.txt 的原子写（#1058）：先写同目录的临时文件再 renameSync（照 delivery-state.ts 的 writeJsonAtomic），
 * 半截写的文件不会顶掉旧份——某轮调度正好读到截断瞬间的空内容会被当成「不限范围」。临时文件用 openSync 的
 * `"wx"` 独占创建（#1058 评审意见 1）：临时名带 pid 和随机后缀仍可能被猜到，普通写入会跟着预先放好的符号
 * 链接写进链接指向的文件，`"wx"` 遇到已存在的路径（含链接本身）直接报错、不跟随；写或 rename 失败都清掉
 * 临时文件，目录里不留 `.tmp-` 残留。目录不存在时先建（recursive，首次保存时 .sandcastle/ 缺了也能写）。
 * tmpSuffix 只给测试注入固定后缀用（让临时路径可预测），生产调用不传。写失败抛给调用方。
 * only.txt's atomic write (#1058): a temp file in the same directory first, then renameSync (following
 * delivery-state.ts's writeJsonAtomic), so a half-written file never replaces the old one — a pass reading the
 * truncated instant would take an empty file as "no limit". The temp file is created exclusively with openSync's
 * `"wx"` (review note 1): a temp name with the pid and a random suffix is still guessable, and a plain write
 * would follow a planted symlink into whatever it points at — `"wx"` fails on any existing path (the link itself
 * included) without following it; a failed write or rename cleans the temp file up, leaving no `.tmp-` residue.
 * The directory is created first when missing (recursive, so a first save still works without .sandcastle/).
 * tmpSuffix exists for tests to pin the temp path; production calls leave it out. Write errors throw to the caller.
 */
export function writeOnlyAtomic(path: string, text: string, tmpSuffix?: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${tmpSuffix ?? randomBytes(6).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o644);
  try {
    writeFileSync(fd, text);
    closeSync(fd);
    renameSync(tmp, path);
  } catch (e) {
    // 写或提交失败都清掉临时文件；这里的 close / unlink 失败忽略，不掩盖上面的原错误。
    // A failed write or rename cleans the temp file up; a failing close or unlink here is ignored so it never
    // masks the original error above.
    try {
      closeSync(fd);
    } catch {}
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

/** nextScope 的结果：scope 是 allowed 查的字符串议题号集合，byRoot 是各根议题累计的后代。 / nextScope's result: scope is the string-number set allowed looks at, byRoot holds the descendants accumulated per root. */
export interface NextScope {
  /** 根议题加上全部后代（字符串议题号，供 allowed 查）。 / The roots plus every descendant (string numbers, for allowed's lookups). */
  scope: Set<string>;
  /** 根议题 → 累计的后代；只含本次的根议题，移出的根议题连同后代一起消失。 / Root → accumulated descendants; current roots only, a removed root's descendants go with it. */
  byRoot: Map<number, Set<number>>;
}

/**
 * 重读名单后重建范围（#874）：每个在名单里的根议题，后代取上一轮累计的（prevByRoot）并上本轮展开的
 * （expansion）——根议题还在名单里时，重读不清掉已展开的后代，展开失败（forge.issue 出错，descendants 为空或
 * expansion 缺省）时保留上一轮的；根议题被移出时它的后代一起丢掉，byRoot 里不再保留（重新加进来时重新展开）。
 * scope 是全部根议题加上 byRoot 里的全部后代。
 * Rebuilds the scope after a re-read (#874): every root still in the list keeps its descendants from the previous
 * pass (prevByRoot) unioned with this pass's expansion — a re-read never drops expanded descendants while the root
 * stays named, and they survive a failed expansion (a forge.issue error: empty descendants or a missing expansion);
 * a removed root's descendants go with it and leave byRoot (re-expanded if it comes back). scope is every root plus
 * every descendant in byRoot.
 */
export const nextScope = (
  roots: number[],
  prevByRoot: Map<number, Set<number>>,
  expansion: OnlyExpansion | undefined,
): NextScope => {
  const byRoot = new Map<number, Set<number>>();
  for (const root of roots) {
    const set = new Set<number>(prevByRoot.get(root) ?? []);
    for (const n of expansion?.descendants.get(root) ?? []) set.add(n);
    byRoot.set(root, set);
  }
  const scope = new Set<string>();
  for (const root of roots) scope.add(String(root));
  for (const set of byRoot.values()) for (const n of set) scope.add(String(n));
  return { scope, byRoot };
};

/**
 * reloadOnly 本轮的动作（#874）：replace 用新根议题整体替换（空数组表示不限范围）；keep 沿用上一轮；pause 本轮
 * 不领新议题（allowed 一律 false，在跑的议题照常）；stillPaused 是 pause 之后的下一轮仍未解析出（#891）：状态同
 * pause（已经是暂停、没有要变的），只是警告文案不同——写「继续暂停、不领新议题」，不说成沿用上一轮的范围。
 * The action reloadOnly takes this pass (#874): replace swaps in the new roots (empty means no limit); keep retains
 * the previous scope; pause takes no new tickets (allowed is always false; running tickets carry on); stillPaused is
 * the next unparsable pass after a pause (#891): the state matches pause (already paused, nothing to change), only
 * the warning's wording differs — "still paused, no new tickets" instead of calling it keeping the previous scope.
 */
export type OnlyReloadAction =
  | { kind: "replace"; roots: number[] }
  | { kind: "keep" }
  | { kind: "pause" }
  | { kind: "stillPaused" };

/**
 * 重读名单后怎么处理范围（#874）：roots 是本轮解析出的根议题号（onlyTicketNumbers 的结果；名单写了却解析不出、或
 * 文件存在却读不了时为 undefined），prevScoped 是上一轮是否只做指定议题，prevPaused 是上一轮是否已因名单坏而暂停
 * （#891）。解析得出就整体替换（空文件得到空数组，表示不限范围；已暂停时替换同时解除暂停）；解析不出时，
 * 已暂停的继续暂停（stillPaused，文案和首次 pause 分开）；没暂停的，上一轮有范围就沿用，上一轮不限范围就暂停
 * 领取——人写了名单说明想收窄范围，沿用「不限范围」等于把写坏的名单当成放开（fail-open）。
 * How to treat the scope after a re-read (#874): roots are this pass's parsed root numbers (onlyTicketNumbers's
 * result; undefined when a written list can't be parsed or a present file can't be read), prevScoped says whether the
 * previous pass was limited, prevPaused whether it is already paused over a broken list (#891). Parsable means a
 * wholesale replace (an empty file gives an empty list: no limit; replacing while paused also un-pauses);
 * unparsable keeps an existing pause (stillPaused, worded apart from a first pause), otherwise keeps a limited
 * previous scope and pauses pickup after an unlimited one — a human writing the list means to narrow, and keeping
 * "no limit" would treat a broken list as opening up (fail-open).
 */
export const onlyReloadAction = (roots: number[] | undefined, prevScoped: boolean, prevPaused = false): OnlyReloadAction => {
  if (roots !== undefined) return { kind: "replace", roots };
  if (prevPaused) return { kind: "stillPaused" };
  if (prevScoped) return { kind: "keep" };
  return { kind: "pause" };
};

/**
 * 一个议题算不算在指定范围里（#961，#958 的决定 2、3）：议题号本身在名单里，或正文 `## Parent` 指向的父议题在名单里。
 * Parent 只认一层、不递归——roots 要传 only.txt 的原始名单（onlyRoots），不是展开后的 scope；孙议题的 Parent 指向
 * 名单里议题的子议题不算，得靠 prep 把它写进那个子议题的 Split into 才进范围。Parent 解析严格、fail-closed：
 * `parentMentions` 去重后不是恰好一个号（孙议题写的 `#祖父（由 #父议题 拆出）` 是两个号）、或号不是安全正整数
 *（`#0`、超长数字），都不认 Parent，只看议题号本身。`## Parent` 任何人都能写，范围扩大由调用方的可信作者过滤
 *（holdUntrusted / sandcastle:trusted）兜底（ADR 0006），本函数不放宽它。
 * Whether a ticket counts as in scope (#961, decisions 2 and 3 of #958): its own number is in the list, or the parent
 * its body's `## Parent` points to is. Parent counts one level only, no recursion — pass roots as the raw only.txt
 * list (onlyRoots), never the expanded scope; a grandchild whose Parent names a listed ticket's child doesn't count,
 * it enters the scope through that child's Split into instead. The Parent parse is strict and fail-closed: when
 * parentMentions dedupes to anything other than exactly one number (a grandchild's `#grandparent (split from
 * #parent)` holds two), or the number isn't a safe positive integer (`#0`, an overlong digit run), Parent doesn't
 * count and only the ticket's own number decides. Anyone can write `## Parent`, so the widened scope still goes
 * through the caller's trusted-author filter (holdUntrusted / sandcastle:trusted, ADR 0006); this function never
 * bypasses it.
 */
export const inOnlyScope = (number: number, body: string, roots: readonly number[]): boolean => {
  if (roots.includes(number)) return true;
  const parents = parentMentions(body);
  if (parents.length !== 1) return false;
  const parent = parents[0];
  return Number.isSafeInteger(parent) && parent > 0 && roots.includes(parent);
};
