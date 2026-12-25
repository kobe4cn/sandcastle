/**
 * 议题日志尾部（#1031，#973 拆出）：按议题号 + 文件名读 `.sandcastle/logs/` 里一份日志的末尾 200 行，
 * 每行先剥控制字符、再脱敏、最后按码点截断到 2000 字（gateTail 同一口径，见 src/console/run-panel.ts）。
 * `file` 是不可信输入（来自请求的 query 参数）：它永远不拼进路径去 stat / resolve，只拿来和
 * `readdirSync` 的目录列表逐项比对——名字不合规（空、超 200 字、含 `/`、`\`、`..`、NUL）、不过议题日志
 * 名正则、或不在列表里都回 null（HTTP 404，和「不在列表」同一个 404，不回显差别、不给探测目录结构的
 * 回声）；在列表里但打开或读取失败（刚被清理、无读权限等，ENOENT / EACCES 都算）回
 * `{ lines: [], pruned: true }`。
 * 列表只认 `isFile()` 的目录项、打开带 `O_NOFOLLOW | O_NONBLOCK`、打开后 `fstatSync` 再确认一次是普通
 * 文件：prep / 实现会话把宿主机仓库 bind-mount 进容器，agent 能往这个目录写东西——同名符号链接不能跟着
 * 读出去，同名 FIFO 不能让同步的 openSync 挂死整个控制台（#1053 评审打回）。
 * 已知缺口（fail-closed，可以接受）：时间线段里的 `log` 名是 `clipText(redact(sanitizeText(name)), 120)`
 * （timeline.ts 的 readIssueLogs），文件名本身含秘密值、控制字符或超 120 字时页面上带的版本对不上原文件
 * 名、回 404——宁可不展开也不放宽比对。
 * The issue log tail (#1031, split out of #973): reads the last 200 lines of one log under `.sandcastle/logs/`
 * by issue number plus file name, each line stripped of control characters first, redacted second, then clipped by
 * code point to 2000 (gateTail's same rules, see src/console/run-panel.ts). `file` is untrusted input (a request
 * query parameter): it is never spliced
 * into a path for stat / resolve, only compared item by item against the `readdirSync` listing — a malformed
 * name (empty, over 200 chars, containing `/`, `\`, `..`, NUL), one failing the issue log-name regex, or one
 * absent from the listing all return null (HTTP 404, the same 404 as "absent from the listing", with no echo
 * of the difference and nothing to probe the directory layout with); one present in the listing but failing to
 * open or read (just pruned, no read permission and the like — ENOENT / EACCES alike) returns
 * `{ lines: [], pruned: true }`.
 * The listing only counts `isFile()` dirents, the open carries `O_NOFOLLOW | O_NONBLOCK`, and a `fstatSync`
 * after the open re-confirms a regular file: prep / implement sessions bind-mount the host repo into the
 * container and the agent can write into this directory — a same-named symlink must not be followed and read
 * out, a same-named FIFO must not wedge the whole console on the synchronous openSync (PR #1053 review).
 * Known gap (fail-closed, acceptable): the `log` name on a timeline segment is
 * `clipText(redact(sanitizeText(name)), 120)` (timeline.ts's readIssueLogs), so a file name carrying a secret,
 * control characters or over 120 chars never matches its original on the page and answers 404 — refusing to
 * expand beats loosening the comparison.
 */

import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { clipText, sanitizeText } from "./redact.ts";

/** 日志尾部保留的行数（同 run-panel 的 TAIL_LINES）。 / How many lines the log tail keeps (run-panel's TAIL_LINES). */
const TAIL_LINES = 200;
/** 单行截断上限（超出截到这么多再加省略号，同 run-panel 的 LINE_LIMIT）。 / The per-line cap (truncated to this plus an ellipsis, run-panel's LINE_LIMIT). */
const LINE_LIMIT = 2000;
/** 一次读日志末尾的最大字节数（只读尾部，不整读，同 run-panel 的 TAIL_BYTES）。 / Max bytes read from a log's end at once (tail only, never the whole file, run-panel's TAIL_BYTES). */
const TAIL_BYTES = 256 * 1024;
/** 文件名本身的长度上限（请求参数，超了直接拒）。 / The file name's own length cap (a request parameter; over it is refused outright). */
const NAME_LIMIT = 200;
/**
 * 打开标志：O_NOFOLLOW 拒绝符号链接（列表比对和 open 之间有 TOCTOU 窗口，这里兜底）、O_NONBLOCK 让
 * FIFO 立即返回不挂死控制台；某平台没有这些常量时按 0 参与，退化为 O_RDONLY。
 * The open flags: O_NOFOLLOW refuses symlinks (the listing comparison and the open have a TOCTOU window, this
 * is the backstop), O_NONBLOCK makes a FIFO return at once instead of wedging the console; on a platform
 * without a constant it participates as 0 and degrades to O_RDONLY.
 */
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * 议题日志名正则：逐字照抄 src/console/timeline.ts 的 `issueLogRe`（门槛、prep、会话三类；议题号夹在连
 * 字符里所以 42 不会误中 420）。两处要一起改——为不改第 5 个已有文件，这里不 import 原函数、自行复制。
 * The issue log-name regex: copied verbatim from timeline.ts's `issueLogRe` (gate, prep and session kinds; the
 * issue number sits between hyphens so 42 never matches 420). The two must change together — importing the
 * original would touch a fifth existing file, so this module carries its own copy.
 */
const issueLogRe = (issue: string): RegExp =>
  new RegExp(`^(?:gate-${issue}-[0-9]{8}-[0-9]{6}(?:-[0-9]+)?|sandcastle-prep-base-prep-${issue}|sandcastle-issue-${issue}-.+)\\.log$`);

/** logTail 的返回：pruned = 文件在列表里但读不了（已被清理）。 / logTail's answer: pruned = present in the listing but unreadable (already pruned). */
export type LogTail = { lines: string[]; pruned: boolean };

/**
 * 读议题 `issue` 的一份日志的尾部；名字不合规或不在目录列表里回 null，读失败回 pruned。
 * Reads one of issue `issue`'s logs' tail; a malformed name or one absent from the listing returns null, a
 * failed read returns pruned.
 */
export function logTail(root: string, issue: string, file: string, redact: (s: string) => string): LogTail | null {
  // ① 先做零成本的格式校验：这些名字连列表都进不去。 / ① The zero-cost format checks first: such a name
  // never reaches the listing.
  if (file === "" || file.length > NAME_LIMIT) return null;
  if (file.includes("/") || file.includes("\\") || file.includes("..") || file.includes("\0")) return null;
  if (!issueLogRe(issue).test(file)) return null;
  // ② 只和目录列表逐项比对，file 绝不参与路径构造；目录读不了按没有这份日志。列表只认 isFile() 的目录项
  // （先例 run-panel 的 gateTail）：符号链接、FIFO、目录都进不了这一步。 / ② Compare against the directory
  // listing item by item only — file never takes part in path building; an unreadable directory counts as no
  // such log. The listing only counts isFile() dirents (the run-panel gateTail precedent): symlinks, FIFOs
  // and directories never reach this step.
  let entries: Dirent[];
  try {
    entries = readdirSync(join(root, ".sandcastle/logs"), { withFileTypes: true });
  } catch {
    return null;
  }
  if (!entries.some((e) => e.isFile() && e.name === file)) return null;
  // ③ 到这里 file 确实是列表里的一员，join 读取（尾部逻辑照 run-panel 的 gateTail）。打开或读失败不回退
  // 去读别的文件；O_NOFOLLOW 命中（ELOOP，两次检查之间被换成符号链接）按 404，其余按「已被清理」。
  // ③ By now file really is one of the listing, so join and read (the tail logic copies run-panel's
  // gateTail). A failed open or read never falls back to another file; O_NOFOLLOW firing (ELOOP, the name
  // swapped for a symlink between the two checks) counts as 404, everything else as "pruned".
  let text: string;
  let fromStart: boolean;
  try {
    const fd = openSync(join(root, ".sandcastle/logs", file), OPEN_FLAGS);
    try {
      // 打开后再确认一次是普通文件（TOCTOU 兜底）：不是就关掉 fd 回 404。 / A second regular-file check
      // after the open (the TOCTOU backstop): anything else closes the fd and answers 404.
      const st = fstatSync(fd);
      if (!st.isFile()) return null;
      const size = st.size;
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      let read = 0;
      while (read < buf.length) {
        const n = readSync(fd, buf, read, buf.length - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      text = buf.toString("utf8");
      fromStart = start === 0;
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ELOOP") return null;
    return { lines: [], pruned: true };
  }
  if (!fromStart) {
    const nl = text.indexOf("\n");
    // 没读到文件开头：第一行多半被截成半行，丢掉；整段连一个换行都没有时只剩半行，全丢。
    // The read didn't reach the file's start: the first line is likely a half one, dropped; with no newline at
    // all the whole read is one half line, all dropped.
    if (nl < 0) return { lines: [], pruned: false };
    text = text.slice(nl + 1);
  }
  const lines = stripVTControlCharacters(text).split("\n");
  // 末尾换行产生的空串不算一行。 / The trailing empty piece a final newline leaves isn't a line.
  if (lines[lines.length - 1] === "") lines.pop();
  // 每行先剥控制字符、再脱敏、最后按码点截断：先截断会把秘密值劈成认不出的残片，秘密中间夹着控制字符
  // 或双向控制符时脱敏按原值也匹配不上（固定顺序见 redact.ts 的 sanitizeText，gateTail 同序）。
  // Each line strips control characters first, redacts second, clips by code point last: truncating first would
  // cut a secret into a fragment redaction can't recognize, and a secret with control or bidi characters inside
  // never matches by its raw value either (the fixed order in redact.ts's sanitizeText, gateTail's same order).
  return {
    lines: lines
      .slice(-TAIL_LINES)
      .map((line) => redact(sanitizeText(line)))
      .map((line) => (Array.from(line).length > LINE_LIMIT ? `${clipText(line, LINE_LIMIT)}…` : line)),
    pruned: false,
  };
}
