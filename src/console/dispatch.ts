// 一句话派活（#1325，父议题 #1310）的纯函数：一句话 → 议题草稿（标题、正文、标签）、把新议题追加进指定范围
// （only.txt / 环境变量）、按控制台实际绑定的 host 判定派活是否启用。参数全部显式传入（范围文本、环境变量、
// host、开关），不读文件、不读 profile、不调 forge：写盘、创建议题与监听地址的接线在 #1326，本模块只保证
// 判定可单测。范围判定的语义来自父议题 #1310 的 decided 评论：only.txt 有议题号才追加，不限范围不写文件，
// 范围只来自环境变量或解析不出时在创建议题之前拒绝（fail-closed，不把环境变量范围整体替换成文件）。
// Pure functions behind one-line dispatch (#1325, parent #1310): one sentence → an issue draft (title, body,
// labels), appending the new ticket to the active scope (only.txt / the environment variable), and whether dispatch
// is enabled given the host the console actually bound. Every input is explicit (the file text, the env var, the
// host, the opt-in): no file reads, no profile, no forge calls — writing the file, creating the ticket and the
// listen address are wired up in #1326; this module keeps the decisions unit-testable. The scope semantics come
// from parent #1310's decided comment: append only when only.txt names tickets, write nothing when scope is
// unlimited, and reject before the ticket is created when the scope comes from the environment variable alone or
// can't be parsed (fail-closed — never replace the variable's scope with a file wholesale).
import { onlyTicketNumbers } from "../lifecycle.ts";
import { parseOnly, renderOnly, resolveOnlyRoots } from "../only-scope.ts";
import { clipText, sanitizeText } from "./redact.ts";

/** 一句话的输入上限（码点，#1310 的决定 3）。 / The sentence's input cap in code points (decision 3 of #1310). */
export const DISPATCH_MAX = 500;

/** 标题的码点上限，截断时末尾加「…」（#1310 的决定 3）。 / The title's code-point cap; a truncated title gains an ellipsis (decision 3 of #1310). */
export const TITLE_MAX = 80;

/** 正文末尾的固定说明（#1310 的决定 3）。 / The fixed note at the end of the body (decision 3 of #1310). */
export const DISPATCH_NOTE = "由控制台派活创建，待 prep 补全验收标准";

/**
 * 一句话 → 议题草稿（#1325）：空串与全空白拒绝（reason "empty"，洗完控制字符后什么都不剩的也一样——标题没法
 * 建）；超过 DISPATCH_MAX 个码点拒绝（reason "too-long"，按码点数、不按 UTF-16 单元，emoji 不被数成两个）。
 * 标题取原话：先压空白（\s+ 含换行与 TAB，连续的算一段）并去两端空白，再 sanitizeText 剥其余控制字符，最后按
 * 码点截到 TITLE_MAX、截了才加「…」——顺序反了换行不会被当空白压掉。正文是原话原样（纯文本，不解析）加空行
 * 加 DISPATCH_NOTE。标签取传入的项目配置（labels.readyForAgent 与 labels.picked），相同只留一次。
 * One sentence → an issue draft (#1325): the empty string and all-whitespace input are rejected (reason "empty",
 * so is input that strips down to nothing — a titleless ticket can't be created); over DISPATCH_MAX code points is
 * rejected (reason "too-long", counted in code points, not UTF-16 units — an emoji is not two). The title comes
 * from the sentence: whitespace collapsed first (\s+ covers newlines and tabs, a run counts as one) and trimmed,
 * then sanitizeText strips the remaining control characters, then clipped to TITLE_MAX by code point — the ellipsis
 * only on a clip (in the other order newlines are never treated as whitespace). The body is the sentence verbatim
 * (plain text, unparsed) plus a blank line plus DISPATCH_NOTE. Labels come from the project config passed in
 * (labels.readyForAgent and labels.picked), deduped when equal.
 */
export const draftIssue = (
  text: string,
  labels: { readyForAgent: string; picked: string },
): { ok: true; title: string; body: string; labels: string[] } | { ok: false; reason: "empty" | "too-long" } => {
  if (text.trim() === "") return { ok: false, reason: "empty" };
  if (Array.from(text).length > DISPATCH_MAX) return { ok: false, reason: "too-long" };
  const squeezed = sanitizeText(text.replace(/\s+/g, " ").trim());
  const title = clipText(squeezed, TITLE_MAX);
  // 截了才加「…」：clipText 没超上限时原样返回，和压完空白的串相同就是不截。
  // The ellipsis only on a clip: clipText returns its input verbatim within the cap, so equality with the
  // whitespace-squeezed string means no clip happened.
  const titled = title === squeezed ? title : `${title}…`;
  if (titled === "") return { ok: false, reason: "empty" };
  return { ok: true, title: titled, body: `${text}\n\n${DISPATCH_NOTE}`, labels: [...new Set([labels.readyForAgent, labels.picked])] };
};

/**
 * 把新议题号追加进当前范围（#1325，语义出自 #1310 的 decided 评论选 A）：旧 only.txt 的文本（不存在传 null）、
 * 环境变量 SANDCASTLE_ONLY 的值、新议题号。判定顺序：①文件存在且解析出议题号——号解析不出（有非正整数的
 * 条目，如 `foo`）就拒绝（reason "unparsable"），否则写出 renderOnly 的排版（注释原样在前、旧号加新号去重
 * 升序）。②文件不存在或解析为空——环境变量 trim 后为空（含没设）说明本来就不限范围，不写文件（kind
 * "unrestricted"，写了反而把范围缩成只剩新议题）；范围只来自环境变量（reason "env"）或解析不出（reason
 * "envBroken"）都拒绝——写文件会整体取代环境变量，影响面大，调用方在创建议题之前就停下。文件存在但为空（含
 * 只有注释）时环境变量照 resolveOnlyRoots 的口径会被文件取代、按②走：不知道运行中的范围到底取哪份，一样拒绝
 * （fail-closed）。本函数只算文本，不写盘。
 * Appends the new ticket number to the active scope (#1325; semantics from decision A in #1310's decided comment):
 * the old only.txt text (null when absent), the SANDCASTLE_ONLY variable's value, and the new number. In order:
 * ① the file exists and parses to tickets — numbers that don't parse (a non-positive-integer entry like `foo`)
 * reject (reason "unparsable"), otherwise the write is laid out by renderOnly (comments verbatim first, old
 * numbers plus the new one deduped and ascending). ② the file is absent or parses empty — an env var that is
 * empty after trim (unset included) means scope was unlimited, so nothing is written (kind "unrestricted"; writing
 * would shrink the scope to just the new ticket); a scope coming from the variable alone (reason "env") or one
 * that doesn't parse (reason "envBroken") rejects — writing a file would replace the variable wholesale, so the
 * caller stops before the ticket is created. When a file exists but is empty (comments only included) the
 * variable would be replaced by the file per resolveOnlyRoots and ② applies: which text the running pass actually
 * takes is unknowable, so it rejects too (fail-closed). This function only computes text; it never writes.
 */
export const appendScope = (
  fileText: string | null,
  env: string | undefined,
  n: number,
): { kind: "write"; text: string } | { kind: "unrestricted" } | { kind: "reject"; reason: "env" | "envBroken" | "unparsable" } => {
  const current = fileText !== null ? parseOnly(fileText) : [];
  if (fileText !== null && current.length > 0) {
    const nums = onlyTicketNumbers(current);
    if (nums === undefined) return { kind: "reject", reason: "unparsable" };
    return { kind: "write", text: renderOnly(fileText, [...nums, n]) };
  }
  if ((env ?? "").trim() === "") return { kind: "unrestricted" };
  // SANDCASTLE_ONLY 里的 #12 是议题引用不是注释，必须走 resolveOnlyRoots(undefined, env) 的逗号切分，不能走 parseOnly。
  // A `#12` in SANDCASTLE_ONLY is a ticket reference, not a comment: it must go through resolveOnlyRoots(undefined, env)'s
  // comma split, never parseOnly.
  const envNums = onlyTicketNumbers(resolveOnlyRoots(undefined, env));
  return envNums === undefined ? { kind: "reject", reason: "envBroken" } : { kind: "reject", reason: "env" };
};

/**
 * 一个 host 算不算本机地址（#1325）：认 127.0.0.0/8（每段 0–255 才算数）、::1、IPv4 映射的 ::ffff:127.x.x.x、
 * localhost（大小写不敏感）和带方括号的 [::1]。0.0.0.0 和 :: 是监听全部网卡的写法，不算本机；认不出的 host
 * （其他域名、其他 IPv6、空串、超范围的段）一律当非本机（fail-closed）。
 * Whether a host counts as loopback (#1325): 127.0.0.0/8 (each octet 0–255 or it doesn't count), ::1, the IPv4-mapped
 * ::ffff:127.x.x.x, localhost (case-insensitive) and a bracketed [::1]. 0.0.0.0 and :: listen on every interface and
 * are not loopback; an unrecognized host (other names, other IPv6, the empty string, out-of-range octets) is always
 * treated as non-loopback (fail-closed).
 */
export const isLoopback = (host: string): boolean => {
  const h = host.trim().toLowerCase();
  if (h === "localhost") return true;
  const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  const v4 = bare.startsWith("::ffff:") ? bare.slice("::ffff:".length) : bare;
  if (v4 === "::1") return true;
  if (v4.includes(":")) return false;
  const parts = v4.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.slice(1).every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
};

/**
 * 一句话派活启不启用（#1325）：host 是本机地址就启用；非本机时只认显式开启（console.dispatchOnRemote ===
 * true，默认关）——开关是防御性的，控制台现在仍只绑 127.0.0.1（ADR 0018），接线在 #1326。
 * Whether one-line dispatch is enabled (#1325): a loopback host always enables it; on any other host only an explicit
 * opt-in counts (console.dispatchOnRemote === true, off by default) — the switch is defensive since the console still
 * binds 127.0.0.1 only (ADR 0018); the wiring lands with #1326.
 */
export const dispatchEnabled = (host: string, optIn: boolean | undefined): boolean => isLoopback(host) || optIn === true;
