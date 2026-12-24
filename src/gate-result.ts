// 门槛结果落盘（#922 之一）：podman exec 偶发返回 125 / 255——那是 podman 自己的退出码，不是门槛的。
// 把门槛命令包进一层 sh：跑之前删掉旧结果文件，跑完把真实退出码写进 worktree 下的结果文件，再按原码退出。
// exec 返回 125 / 255 时宿主机读这个文件：读到非 0 按真失败处理；读到 0 只算「通过但来自结果文件」（unverifiedPass），
// 调用方据此不自动合并、留给人；读不到（文件缺失、nonce 不符、坏内容、符号链接、超大）一律回到原有的基础设施
// 故障路径（fail-closed）。
// 结果文件防不住伪造：门槛跑的是 agent 写的代码，同一容器里的进程看得到 cmdline 里的 nonce，而 podman exec 只等
// 主进程退出，门槛里起的后台进程（setsid 也能逃出进程组）在包装层写完、退出之后还能继续覆盖结果文件（#928 评审）。
// 所以「读到 0」从不直接当成可以自动合并的通过；nonce 只防旧文件。伪造出来的失败是 fail-closed，无害。
//
// Gate result file (part of #922): podman exec occasionally returns 125 / 255 — podman's own exit code, not the
// gate's. The gate command is wrapped in one more sh: before running it deletes any stale result file, after
// running it writes the real exit code into a result file under the worktree, then exits with the original code.
// When exec returns 125 / 255 the host reads the file: non-zero counts as a real failure; 0 only counts as "passed,
// but per the result file" (unverifiedPass), so callers don't auto-merge and leave it for a human; unreadable
// (missing, nonce mismatch, bad content, symlink, oversized) falls back to the existing infrastructure-failure path
// (fail-closed).
// The result file can't be protected from forgery: the gate runs agent-written code, a process in the same container
// sees the nonce on the cmdline, and podman exec only waits for the main process, so a background process the gate
// started (setsid escapes the process group too) can keep overwriting the result file after the wrapper wrote it and
// exited (#928 review). Hence a 0 read from the file is never treated as an auto-mergeable pass; the nonce only
// guards against stale files. A forged failure is fail-closed and harmless.

import { lstatSync, readFileSync, rmSync, type Stats } from "node:fs";
import { type Messages } from "./i18n.ts";
import { GateInfraError } from "./lifecycle.ts";
import { shellQuote } from "./shell.ts";
import { t } from "./term.ts";

/** 结果文件大小上限：合法内容只有一行 `sandpipe-gate <nonce> exit=<0-255>`，几十字节足够，超了当坏内容拒掉。 / Cap for the result file: valid content is one line `sandpipe-gate <nonce> exit=<0-255>`, tens of bytes; anything bigger is rejected as bad content. */
export const GATE_RESULT_MAX_BYTES = 256;

/** 文件缺失时隔多久再读一次（macOS virtiofs 可能有写入延迟）。 / How long to wait before rereading a missing file (macOS virtiofs may lag behind writes). */
export const GATE_RESULT_RETRY_MS = 500;

// 议题号是外来的（forge 的议题号、MAIN_CHECK_ID、pr<id>），文件名只留安全字符，不逃出 logs 目录。
// The issue id comes from outside (forge issue numbers, MAIN_CHECK_ID, pr<id>); the file name keeps safe characters only and can't escape the logs directory.
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "-");

/**
 * 结果文件的相对路径（容器内是 POSIX 的 worktree 相对路径）：`.sandcastle/logs/gate-result-<议题号>-<nonce>`。
 * `.sandcastle/logs/` 在目标项目的 `.sandcastle/.gitignore` 里（onboard 的 SANDCASTLE_IGNORES），不会进 diff。
 * The result file's relative path (a POSIX worktree-relative path inside the container): `.sandcastle/logs/gate-result-<issue>-<nonce>`.
 * `.sandcastle/logs/` is in the target project's `.sandcastle/.gitignore` (onboard's SANDCASTLE_IGNORES), so it never enters the diff.
 */
export const gateResultRel = (issueId: string, nonce: string): string =>
  `.sandcastle/logs/gate-result-${safeName(issueId)}-${safeName(nonce)}`;

/**
 * 把裸门槛命令包成单条 `sh -c`：先删旧结果文件、建日志目录，跑 bare，把真实退出码写进 `<rel>.tmp` 再原子改名，
 * 最后按原码退出。整条仍是单个命令，接在凭据头（以 `exec env …` 结尾）后面不会被拆开；bare 里的引号
 * （`sh -c '<GATE_SCRIPT>' 2>&1`）经嵌套 shellQuote 转义，nonce 只出现在 printf 的格式串里。
 * 包装层的写文件失败（`.sandcastle/logs` 被占成普通文件等）不挡退出码：`exit $rc` 在 `;` 之后照跑。
 * Wrap the bare gate command into a single `sh -c`: delete the stale result file and create the log directory, run
 * bare, write the real exit code into `<rel>.tmp` and rename it into place, then exit with the original code. The
 * whole thing is still one command, so it can follow the credential head (which ends in `exec env …`) without being
 * taken apart; quotes inside bare (`sh -c '<GATE_SCRIPT>' 2>&1`) are escaped by the nested shellQuote, and the nonce
 * appears only in printf's format string. A failed write (say `.sandcastle/logs` occupied by a regular file) doesn't
 * block the exit code: `exit $rc` still runs after the `;`.
 */
export function wrapGate(bare: string, rel: string, nonce: string): string {
  const inner = [
    `rm -f ${shellQuote(rel)}`,
    "mkdir -p .sandcastle/logs",
    bare,
    // 格式串里的 \n 是两个字符（printf 在运行时才解释成换行），不能是模板串里的真换行。 / The \n in the format string is two characters (printf turns it into a newline at runtime), not a real newline from the template.
    `rc=$?; printf ${shellQuote(`sandpipe-gate ${safeName(nonce)} exit=%d\\n`)} "$rc" > ${shellQuote(`${rel}.tmp`)} && mv ${shellQuote(`${rel}.tmp`)} ${shellQuote(rel)}`,
    "exit $rc",
  ].join("; ");
  return `sh -c ${shellQuote(inner)}`;
}

/**
 * 严格解析结果文件全文：必须正好一行 `sandpipe-gate <nonce> exit=<0-255>`（允许一个结尾换行）。nonce 不符、
 * 多行、夹带其他文字、退出码越界或缺失都返回 undefined（fail-closed）。
 * Strictly parse the whole result file: it must be exactly one line `sandpipe-gate <nonce> exit=<0-255>` (a single
 * trailing newline allowed). A nonce mismatch, extra lines or text, an out-of-range or missing exit code all return
 * undefined (fail-closed).
 */
export function parseGateResult(text: string, nonce: string): number | undefined {
  const m = /^sandpipe-gate (.+) exit=(\d{1,3})\n?$/.exec(text);
  if (m === null || m[1] !== nonce) return undefined;
  const code = Number(m[2]);
  return code <= 255 ? code : undefined;
}

/**
 * 宿主机读结果文件：lstat 拒绝符号链接和非普通文件，超过 256 字节拒掉，读完即删（包装层下次会覆盖，不靠它防旧文件）。
 * 文件缺失时隔 GATE_RESULT_RETRY_MS 再读一次（macOS virtiofs 的写入延迟），仍读不到返回 undefined。
 * Read the result file on the host: lstat rejects symlinks and non-regular files, over 256 bytes is rejected, and
 * the file is deleted right after reading (the wrapper overwrites it next run; deletion isn't what guards against
 * stale files). A missing file is reread once after GATE_RESULT_RETRY_MS (macOS virtiofs write lag); undefined if
 * still unreadable.
 */
export async function readGateResult(
  path: string,
  nonce: string,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<number | undefined> {
  for (let attempt = 0; ; attempt++) {
    const code = readGateResultOnce(path, nonce);
    if (code !== undefined || attempt >= 1) return code;
    await sleep(GATE_RESULT_RETRY_MS);
  }
}

/** 读一次：任何读不到的情况都返回 undefined，不做第二次尝试（重试在外层）。 / One read: anything unreadable returns undefined with no second try (the retry lives in the outer layer). */
function readGateResultOnce(path: string, nonce: string): number | undefined {
  let st: Stats;
  try {
    // lstat 不跟随符号链接：链接、目录、fifo 都不是普通文件，一律拒。 / lstat doesn't follow symlinks: links, directories and fifos are all non-regular and rejected.
    st = lstatSync(path);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size > GATE_RESULT_MAX_BYTES) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const code = parseGateResult(text, nonce);
  try {
    rmSync(path, { force: true });
  } catch {
    // 删不掉不挡判定：下次包装层的 rm -f 会再清一次。 / A failed delete doesn't block the verdict; the wrapper's rm -f cleans it up next run.
  }
  return code;
}

/**
 * 结果文件改判后的结论：exitCode 是文件里的真实退出码；unverifiedPass 为真表示「通过但来自结果文件」——文件可被
 * 门槛派生的后台进程伪造（见文件头），调用方不能据此自动合并，必须留给人。
 * The verdict revised from the result file: exitCode is the real exit code from the file; unverifiedPass means
 * "passed, but per the result file" — the file can be forged by a background process the gate started (see the file
 * header), so callers must not auto-merge on it and have to leave it for a human.
 */
export type GateFileVerdict = { exitCode: number; unverifiedPass: boolean };

/**
 * 门槛退出码改判的唯一入口（runGate 只调这一处，不自己判退出码）：exec 返回 125 / 255、是 podman 后端、并且有
 * read（调用方拿得到 worktree 的宿主机路径）时，才读结果文件改判：读到非 0 按真失败；读到 0 返回 unverifiedPass
 * 的通过（不自动合并）；读不到返回 "infra"。其他退出码（podman 被杀是 137 / 143、普通门槛失败是 1 等）不读文件、
 * 直接 "infra"，走原有的基础设施故障路径；自定义 sandbox（podmanBacked=false）或 read 为 undefined 时完全不读。
 * The single entry point for revising the gate's exit code (runGate calls only this and judges no exit code itself):
 * only when exec returned 125 / 255 on a podman backend and a read is given (the caller knows the worktree's host
 * path) does the result file get read: non-zero is a real failure; 0 is a pass flagged unverifiedPass (no
 * auto-merge); unreadable returns "infra". Any other exit code (podman killed is 137 / 143, an ordinary gate failure
 * is 1, etc.) skips the read and returns "infra" for the existing infrastructure-failure path; a custom sandbox
 * (podmanBacked=false) or an undefined read never reads.
 */
export async function resolveGateExit(
  exitCode: number,
  podmanBacked: boolean,
  read: (() => Promise<number | undefined>) | undefined,
): Promise<GateFileVerdict | "infra"> {
  if (!podmanBacked || read === undefined || (exitCode !== 125 && exitCode !== 255)) return "infra";
  const code = await read();
  return code === undefined ? "infra" : { exitCode: code, unverifiedPass: code === 0 };
}

/**
 * 门槛「通过」只来自结果文件（#928 评审）：podman 返回 125 / 255、结果文件显示 0。文件可被门槛派生的后台进程伪造，
 * 带这个标记的通过不自动合并——标记挂在结果对象上随 r 流动：gateAndCollect 留 PR 并评论原因（unverifiedHold），
 * rebaseAndMerge 返回 ok:false 留 PR（同 unverifiedHold），fullGateAt 当基础设施故障（strictGatePass）。
 * The gate's "pass" comes only from the result file (#928 review): podman returned 125 / 255 and the file shows 0. A
 * background process the gate started can forge the file, so a pass carrying this flag is never auto-merged — the
 * flag rides on the result object: gateAndCollect leaves the PR with a comment (unverifiedHold), rebaseAndMerge
 * returns ok:false and leaves the PR (same unverifiedHold), fullGateAt treats it as an infrastructure failure (strictGatePass).
 */
export type GateUnverifiedPass = { podmanCode: number };

/**
 * runGate 的改判入口（isGateInfraFailure 命中后调它，main.ts 只按返回值打日志 / 抛 GateInfraError）：内部走
 * resolveGateExit，读到结果文件时返回改判后的整个结果——exitCode 换成文件里的真实退出码，「通过但来自结果文件」
 * 带 unverifiedPass 标记（podmanCode 记 podman 原来的退出码）。标记长在结果对象上而不是调用方的局部变量里，
 * 判定抽在纯函数里锁进单测（#928 打回：这几处接线一删就是 fail-open）。读不到返回 "infra"。
 * runGate's revision entry (call it after isGateInfraFailure hits; main.ts only logs / throws GateInfraError by the
 * return value): resolveGateExit underneath, and once the result file is read the whole result comes back revised —
 * exitCode replaced with the file's real exit code, and a pass only from the result file flagged unverifiedPass
 * (podmanCode keeps podman's original exit code). The flag lives on the result object instead of a caller-local
 * variable, and the decision sits in a pure function locked by unit tests (#928 review round: deleting one of these
 * wiring spots is fail-open). Unreadable returns "infra".
 */
export async function reviseGateExit<R extends { exitCode: number }>(
  r: R,
  podmanBacked: boolean,
  read: (() => Promise<number | undefined>) | undefined,
): Promise<(R & { unverifiedPass?: GateUnverifiedPass }) | "infra"> {
  const verdict = await resolveGateExit(r.exitCode, podmanBacked, read);
  if (verdict === "infra") return "infra";
  return {
    ...r,
    exitCode: verdict.exitCode,
    ...(verdict.unverifiedPass ? { unverifiedPass: { podmanCode: r.exitCode } } : {}),
  };
}

/**
 * 门槛「通过」只来自结果文件时的留 PR 原因（landTicket 和 rebaseAndMerge 共用）：没有标记返回 null，正常往下走。
 * 「标记 → 不自动合并、留 PR」的判定在纯函数里锁进单测，M 由调用方注入（项目语言，跟其他 reason 文案一致）。
 * The reason to leave the PR when the gate's "pass" came only from the result file (shared by landTicket and
 * rebaseAndMerge): null without the flag, so the normal flow continues. The "flag → no auto-merge, leave the PR"
 * decision sits in a pure function locked by unit tests; M is injected by the caller (project language, like the
 * other reason texts).
 */
export function unverifiedHold(gate: { unverifiedPass?: GateUnverifiedPass } | undefined, M: Messages): string | null {
  return gate?.unverifiedPass ? M.reasonGateUnverifiedPass(gate.unverifiedPass.podmanCode) : null;
}

/**
 * 兜底 / 基线 / PR 验收的完整门槛（fullGateAt）用：「只来自结果文件的通过」不算数，照改动前的口径抛
 * GateInfraError 当基础设施故障——这三处没有 PR 可留，只能当没跑成（fail-closed）。
 * For the full gate of the fallback, baseline and PR acceptance (fullGateAt): a pass only from the result file does
 * not count; thrown as a GateInfraError and treated as an infrastructure failure, as before this change — these
 * three paths have no PR to leave behind, so it counts as "didn't run" (fail-closed).
 */
export function strictGatePass(gate: { unverifiedPass?: GateUnverifiedPass }): void {
  if (gate.unverifiedPass) {
    throw new GateInfraError(t(`podman 退出码 ${gate.unverifiedPass.podmanCode}，门槛通过只来自结果文件，没法确认`, `podman exited with ${gate.unverifiedPass.podmanCode} and the gate pass came only from the result file, which can't be confirmed`));
  }
}
