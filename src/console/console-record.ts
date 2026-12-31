// 控制台的运行记录（#1381，工厂总览七-1）：startConsole 监听成功后写 <root>/.sandcastle/logs/console.json，内容是
// pid、端口、启动时间三个键，不含 token（ADR 0018：token 只在启动时打印的链接里，不落盘）；close() 时删掉，但只在
// 记录里的 pid 与端口仍是自己时才删——同一个项目开两个控制台时后起的会覆盖记录，先起的退出不能删掉别人的。工厂
// 总览（factory.ts）读它给在跑的项目卡带 consoleUrl。写 / 删失败只告警：控制台照起、照退。
// 记录是不可信的本机文件（谁都能往项目目录里放一份）：读的时候只认不超过上限的普通文件、必须是 JSON 对象、port 是
// 1–65535 的整数、pid 是正整数且进程还活着，任何一条不满足或读盘抛错都当没在跑（fail-closed，照 ADR 0009 坏的观测
// 数据按「没有」读）。不探测端口——工厂总览不访问网络；pid 复用造成的误判已由人接受（#1324 决定 A）。
// The console's run record (#1381, factory overview 7-1): once startConsole's listen succeeds it writes
// <root>/.sandcastle/logs/console.json with exactly three keys — pid, port and start time — never the token (ADR 0018:
// the token lives only in the link printed at startup, never on disk); close() removes it, but only while the record's
// pid and port are still its own — with two consoles on one project the later one overwrites the record, so the earlier
// one's exit must not delete someone else's. The factory overview (factory.ts) reads it to give a running project's
// card its consoleUrl. A failed write or removal only warns: the console still starts and still exits.
// The record is an untrusted local file (anything can drop one into a project directory): a read accepts only a
// regular file under the size cap, holding a JSON object whose port is an integer 1–65535 and whose pid is a positive
// integer with a live process — any miss, or a throw while reading, counts as not running (fail-closed, following ADR
// 0009's "broken observational data reads as none"). The port is never probed — the factory overview makes no network
// access; a misjudgment from pid reuse is accepted (#1324, decision A).
import { readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { errorLine } from "../lifecycle.ts";
import { writeOnlyAtomic } from "../only-scope.ts";
import { t } from "../term.ts";

/** 运行记录的相对路径，在 .sandcastle/logs/ 下（onboard 装的 .sandcastle/.gitignore 忽略整个 logs/）。 / The run record's relative path, under .sandcastle/logs/ (the onboarded .sandcastle/.gitignore ignores all of logs/). */
export const CONSOLE_RECORD_FILE = ".sandcastle/logs/console.json";
/** 读运行记录的大小上限（字节）：记录本身不到 100 字节，超过的就不是控制台写的。 / The size cap in bytes when reading: the record itself is under 100 bytes, so anything past it was not written by a console. */
export const CONSOLE_RECORD_MAX_BYTES = 4096;

/** 运行记录的三个键。 / The record's three keys. */
export type ConsoleRecord = { pid: number; port: number; startedAt: string };

/** 项目根下的运行记录路径。 / The run record's path under a project root. */
export const consoleRecordPath = (root: string): string => join(root, CONSOLE_RECORD_FILE);

/** 正整数（安全整数）。 / A positive safe integer. */
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/**
 * 解析运行记录：必须是 JSON 对象、pid 是正整数、port 是 1–65535 的整数，缺一个都回 null；startedAt 不参与判定
 * （它只是给人看的，consoleUrl 用不到它）。多出来的键不看。
 * Parses the record: it must be a JSON object with a positive-integer pid and an integer port 1–65535 — any miss
 * answers null; startedAt plays no part (it is informational, consoleUrl never uses it). Extra keys are ignored.
 */
function parseConsoleRecord(text: string): { pid: number; port: number } | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const { pid, port } = v as { pid?: unknown; port?: unknown };
  if (!isPosInt(pid) || !isPosInt(port) || port > 65535) return null;
  return { pid, port };
}

/**
 * 读一份运行记录，绝不抛：只认不超过上限的普通文件（目录、管道、设备一概不读——管道会卡在打开上，设备读个没完），
 * 文件不存在、读不了、解析不出都回 null。
 * Reads one run record and never throws: only a regular file under the cap counts (a directory, pipe or device is
 * never read — a pipe blocks on open and a device never ends); a missing, unreadable or unparseable file answers null.
 */
function loadRecord(path: string, maxBytes: number): { pid: number; port: number } | null {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return parseConsoleRecord(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 写运行记录（临时文件 + rename，照 only.txt 的 writeOnlyAtomic；父目录没有就建）。只挑 pid / port / startedAt
 * 三个键落盘：调用方多传的字段不进文件。写失败只告警，不抛——控制台照起。
 * Writes the run record (temp file + rename, following only.txt's writeOnlyAtomic; the parent directory is created
 * when missing). Only the pid / port / startedAt keys land on disk: anything else the caller passes stays out of
 * the file. A failed write only warns, never throws — the console still starts.
 */
export function writeConsoleRecord(root: string, record: ConsoleRecord): void {
  const path = consoleRecordPath(root);
  try {
    writeOnlyAtomic(path, `${JSON.stringify({ pid: record.pid, port: record.port, startedAt: record.startedAt })}\n`);
  } catch (e) {
    console.warn(t(`sandpipe ui：运行记录写不进 ${path}，工厂总览里看不到这个控制台在跑：${errorLine(e)}`, `sandpipe ui: the run record can't be written to ${path}, so the factory overview won't show this console as running: ${errorLine(e)}`));
  }
}

/**
 * 读运行记录，折成该控制台的地址：记录有效（见 parseConsoleRecord）且 pid 还活着才回 `http://127.0.0.1:<端口>/`
 * （不带 token——登录仍要用那个控制台终端里打印的链接），否则回 null。alive 是 pid 存活探测（生产传 pidAlive，
 * 测试注入）；maxBytes 是大小上限，不传用 CONSOLE_RECORD_MAX_BYTES。任何一步抛错都回 null。
 * Reads the run record and folds it into that console's address: only a valid record (see parseConsoleRecord) whose
 * pid is still alive answers `http://127.0.0.1:<port>/` (no token — signing in still takes the link printed in that
 * console's terminal), anything else answers null. alive is the pid probe (pidAlive in production, injected in
 * tests); maxBytes is the size cap, CONSOLE_RECORD_MAX_BYTES when left out. A throw at any step answers null.
 */
export function readConsoleUrl(root: string, alive: (pid: number) => boolean, maxBytes: number = CONSOLE_RECORD_MAX_BYTES): string | null {
  const rec = loadRecord(consoleRecordPath(root), maxBytes);
  if (rec === null) return null;
  try {
    return alive(rec.pid) ? `http://127.0.0.1:${rec.port}/` : null;
  } catch {
    // 探测本身抛了：不知道在不在跑，按没在跑算。 / The probe itself threw: whether it runs is unknown, so not running.
    return null;
  }
}

/**
 * 删运行记录，只删自己的：读回记录，pid 与端口都和自己的一致才 unlink——同项目后起的控制台已经把记录盖成它的，
 * 先起的退出不能删掉别人的。记录读不出（启动时没写成、已被删、坏了、不是普通文件）也不动。删失败只告警，不抛。
 * Removes the run record, only its own: the record is read back and unlinked only when both its pid and port match
 * the caller's — a later console on the same project has already overwritten the record with its own, and the
 * earlier one's exit must not delete that. A record that doesn't read back (never written, already gone, corrupt,
 * not a regular file) is left alone too. A failed removal only warns, never throws.
 */
export function removeConsoleRecord(root: string, own: { pid: number; port: number }): void {
  const path = consoleRecordPath(root);
  const rec = loadRecord(path, CONSOLE_RECORD_MAX_BYTES);
  if (rec === null || rec.pid !== own.pid || rec.port !== own.port) return;
  try {
    unlinkSync(path);
  } catch (e) {
    // 读和删之间文件已经没了（别的进程清掉）：本来要删的就是它，不用告警。 / The file vanished between the read
    // and the unlink (some other process cleaned it): gone is what was wanted, so no warning.
    if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
    console.warn(t(`sandpipe ui：运行记录删不掉 ${path}：${errorLine(e)}`, `sandpipe ui: the run record can't be removed from ${path}: ${errorLine(e)}`));
  }
}
