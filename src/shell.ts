// 宿主机命令：一律带超时，连远端的 git 遇到临时错误时等一会儿重试。main.ts 与各 Forge 共用。
// Host commands: always with a timeout; remote git retries after a wait on transient errors. Shared by main.ts and the forges.

import { t } from "./term.ts";
import { execFileSync } from "node:child_process";

// 宿主机命令一律带超时：2026-11-07 机器睡眠醒来后一个 git fetch 挂了一个多小时不返回，整个运行停在那里。
// 超时抛的错带 TIMEOUT_TEXT，被 TRANSIENT 认作临时错误。
// Host commands always time out: on 2026-11-07, after the machine woke from sleep, a git fetch hung for over an hour and stalled the whole run.
// Timeout errors carry TIMEOUT_TEXT, which TRANSIENT treats as transient.
export const SH_TIMEOUT_MS = 10 * 60_000;
export const GIT_REMOTE_TIMEOUT_MS = 5 * 60_000;
/** 超时报错的开头，中英两种都算（被 REMOTE_TRANSIENT 认作临时错误）。 / Start of a timeout error in either language (REMOTE_TRANSIENT treats it as transient). */
export const TIMEOUT_TEXT = "命令超时|command timed out";

// 输出上限（#1400）：不传 maxBuffer 就是 Node 默认的 1 MiB（超过报 ENOBUFS）。这个键只在有值时才带——显式传 undefined
// （或 0）在 Node 22 上是「不限」（实测），写死 `maxBuffer: maxBuffer` 会让所有不传的调用都失去上限。
// Output cap (#1400): with no maxBuffer it is Node's default 1 MiB (going over fails with ENOBUFS). The key is added
// only when a value is given — an explicit undefined (or 0) means "unlimited" on Node 22 (measured), so a literal
// `maxBuffer: maxBuffer` would lift the cap for every call that passes none.
export const sh = (cmd: string, args: string[], timeout = SH_TIMEOUT_MS, env?: NodeJS.ProcessEnv, maxBuffer?: number) => {
  try {
    // stderr 不透传到终端：trySh 探测时的预期失败（如 `gh pr view` 的 no pull requests found）每轮会刷屏；
    // 失败时 stderr 仍在抛出的错误里（e.stderr / message），调用方照常拿得到。
    return execFileSync(cmd, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"], env, ...(maxBuffer ? { maxBuffer } : {}) }).trim();
  } catch (e) {
    if ((e as { code?: unknown }).code === "ETIMEDOUT") throw new Error(`${t(`命令超时（${timeout / 1000} 秒）：`, `command timed out (${timeout / 1000}s): `)}${cmd} ${args.join(" ").slice(0, 200)}`);
    throw e;
  }
};

export type TryResult = { ok: true; out: string } | { ok: false; out: string };

const errorText = (e: unknown) => String((e as { stderr?: unknown }).stderr || e);

/** 同 sh、不抛错；maxBuffer 与 sh 的第 5 个参数同一个意思，没传时行为不变。 / Same as sh without throwing; maxBuffer means what sh's 5th parameter means, and passing none keeps the behavior unchanged. */
export const trySh = (cmd: string, args: string[], timeout?: number, maxBuffer?: number): TryResult => {
  try {
    return { ok: true as const, out: sh(cmd, args, timeout, undefined, maxBuffer) };
  } catch (e) {
    return { ok: false as const, out: errorText(e) };
  }
};

/**
 * 把会抛错的调用（比如 Forge 的方法）包成 trySh 那样的结果：成功带返回值，失败时 out 是错误文本。
 * Wrap a throwing call (such as a Forge method) into a trySh-style result: success carries the value, failure puts the error text in out.
 */
export const attempt = <T>(fn: () => T): { ok: true; value: T } | { ok: false; out: string } => {
  try {
    return { ok: true as const, value: fn() };
  } catch (e) {
    return { ok: false as const, out: errorText(e) };
  }
};

// 连远端的 git（fetch / push）偶尔撞上 SSH、DNS、网络抖动（2026-11-04 一次
// `Permission denied (publickey)` 让 #390 落地失败、下次开头的 fetch 直接让进程崩了）。
// 同一仓库里并发的 fetch 会抢同一个 ref 的锁，撞上的报错是暂时的（2026-12-05，调度开头的 fetch 因此让进程退出了）。
// 这类错误等一会儿重试，最多等约半小时；被拒（non-fast-forward、lease 过期）之类的照常立即失败。
// Remote git (fetch / push) occasionally hits SSH, DNS or network blips (on 2026-11-04 a
// `Permission denied (publickey)` failed #390's landing, and the next pass's fetch crashed the process).
// Concurrent fetches in the same repo race for the same ref's lock, and the errors they hit are transient
// (on 2026-12-05 the fetch at the start of scheduling took the process down this way).
// Such errors retry after a wait, up to about half an hour; rejections (non-fast-forward, stale lease) still fail immediately.
export const REMOTE_TRANSIENT = new RegExp(
  [
    "Permission denied \\(publickey\\)", "Could not read from remote repository", "Could not resolve host",
    "Connection (timed out|reset|refused|closed)", "Operation timed out", "Network is unreachable", "early EOF",
    "unexpected disconnect", "kex_exchange_identification", "ssh_exchange_identification", "unable to access",
    "RPC failed", "HTTP 5\\d\\d", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN", "TLS handshake timeout", TIMEOUT_TEXT,
    "cannot lock ref", "unable to update local ref", "Unable to create '[^']*\\.lock': File exists",
  ].join("|"),
  "i",
);
const REMOTE_RETRY_WAITS_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000];

export async function gitRemote(args: string[]) {
  for (let attempt = 0; ; attempt++) {
    const result = trySh("git", args, GIT_REMOTE_TIMEOUT_MS);
    const wait = REMOTE_RETRY_WAITS_MS[attempt];
    if (result.ok || wait === undefined || !REMOTE_TRANSIENT.test(result.out)) return result;
    const first = result.out.split("\n")[0].slice(0, 160);
    const n = `${attempt + 1}/${REMOTE_RETRY_WAITS_MS.length}`;
    console.warn(
      t(`  ⚠ git ${args.join(" ")} 连不上远端（${first}），${wait / 1000} 秒后重试（第 ${n} 次）`, `  ⚠ git ${args.join(" ")} can't reach the remote (${first}); retrying in ${wait / 1000}s (attempt ${n})`),
    );
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** 同 gitRemote，重试用完仍失败就抛错（原来直接用 sh 的地方）。 / Like gitRemote, but throws once retries run out (for places that used sh directly). */
export async function gitRemoteOrThrow(args: string[]) {
  const result = await gitRemote(args);
  if (!result.ok) throw new Error(`git ${args.join(" ")} ${t("失败：", "failed: ")}${result.out.slice(0, 500)}`);
  return result.out;
}

/**
 * force-with-lease 推分支。被拒成 `(stale info)` 且远端已经没有这个分支（人关 PR 时删了分支）时，
 * 删掉本地过期的远端跟踪 ref 再推一次；远端分支还在就照旧返回被拒，lease 防覆盖别人提交的作用不变。
 * Push a branch with force-with-lease. When it's rejected as `(stale info)` and the remote no longer has the branch
 * (someone deleted it when closing the PR), drop the stale local remote-tracking ref and push once more; if the remote
 * branch still exists the rejection is returned as before, so the lease still guards against overwriting others' commits.
 */
export async function pushWithLease(remote: string, branch: string, extra: string[] = []) {
  const args = ["push", "--force-with-lease", ...extra, remote, branch];
  const first = await gitRemote(args);
  if (first.ok || !first.out.includes("(stale info)")) return first;
  const heads = await gitRemote(["ls-remote", "--heads", remote, `refs/heads/${branch}`]);
  if (!heads.ok || heads.out.trim() !== "") return first;
  if (!trySh("git", ["update-ref", "-d", `refs/remotes/${remote}/${branch}`]).ok) return first;
  console.log(
    t(
      `  ↻ 远端已没有分支 ${branch}（PR 关闭时删了？），清掉本地过期的跟踪 ref 后重推`,
      `  ↻ the remote no longer has branch ${branch} (deleted when the PR was closed?); dropped the stale tracking ref and pushing again`,
    ),
  );
  return gitRemote(args);
}

/**
 * git 远端命令失败时的说明：把关键一行（`! [rejected] …`、`error:`、`fatal:`、`remote:`）提到最前，后面跟原文。
 * 失败只显示第一行的地方（终端、inspect）就不会只剩一行 `To github.com:…`。
 * The description of a failed remote git command: the key line (`! [rejected] …`, `error:`, `fatal:`, `remote:`) first, then the original text,
 * so places that show only the first line (terminal, inspect) aren't left with a bare `To github.com:…`.
 */
export function gitFailureText(out: string): string {
  const key = out.split("\n").map((l) => l.trim()).find((l) => /^(! \[|error:|fatal:|remote: error)/.test(l));
  return (key ? `${key}\n${out}` : out).slice(0, 500);
}

/** 同 pushWithLease，失败就抛错。 / Like pushWithLease, but throws on failure. */
export async function pushWithLeaseOrThrow(remote: string, branch: string) {
  const result = await pushWithLease(remote, branch);
  if (!result.ok) throw new Error(`git push --force-with-lease ${remote} ${branch} ${t("失败：", "failed: ")}${gitFailureText(result.out)}`);
  return result.out;
}

export const shellQuote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
export const envPrefix = (env: Record<string, string>) =>
  `env ${Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ")}`;

/**
 * 值不进命令行的 env 注入（S05d2，#254，#239 维护者决定：凭据值不得出现在 podman exec 命令行）：
 * 前缀只有 `IFS= read -r` / `export` 和键名，值全部放在 stdin 里（按键的顺序每行一个）。
 * 和 models.ts agentFor 的 read/export 同一骨架：sh 把每行读进未导出的变量、export 后接后面的命令。
 * 值含换行时与 agentFor 的处理一致——read 只读到第一行、多出来的行流进命令的 stdin——所以调用方只放单行的凭据值。
 * 空表返回空前缀和空 stdin，调用方据此不给 exec 传 stdin（把 stdin 从 ignore 变成已读完的管道会改行为）。
 *
 * Env injection that keeps values off the command line (S05d2, #254, decided in #239: no credential value on a
 * podman exec command line): the prefix holds only the `IFS= read -r` / `export` lines and key names, with every
 * value in stdin (one per line, in key order). Same skeleton as agentFor's read/export in models.ts: sh reads each
 * line into an unexported variable, exports it and goes on to the command that follows. A value containing newlines
 * behaves as in agentFor — read takes only the first line and the rest flows into the command's stdin — so callers
 * pass only single-line credential values. An empty table yields an empty prefix and empty stdin, by which the caller
 * leaves exec's stdin unset (switching stdin from ignore to a drained pipe would change behavior).
 */
export const stdinEnv = (env: Record<string, string>): { prefix: string; stdin: string } => {
  const entries = Object.entries(env);
  const reads = entries.map((_, i) => `IFS= read -r __s${i}; `).join("");
  const exports = entries.length > 0 ? `export ${entries.map(([k], i) => `${k}="$__s${i}"`).join(" ")}; ` : "";
  return { prefix: `${reads}${exports}`, stdin: entries.map(([, v]) => `${v}\n`).join("") };
};

/**
 * 门槛命令的凭据头（S05d2，#254，纯函数；main.ts 的 gateCredentialHead 取 runPolicy 与现读值后调它）：
 * 受管键 = universe ∪ exclude。plain（gateEnv 的结果）里的受管键剔出 env 赋值：gate 允许且不在 exclude 的带着 plain 的值
 * 进 stdin（保住 gate.env / isolation 的显式覆盖），其余丢掉；非受管变量照旧 `K='v'`。plain 没有、gate 允许的受管键用
 * fresh（现读 sandcastleEnv()）里有的值。注入的键走 stdinEnv（值只在 stdin），其余受管键全部 `env -u`——容器级是空串覆盖，
 * env -u 才是真没有。exclude（main 传 notifyEnvKeys(project.notify)）的键永远不注入（fail-closed，ADR 0004）。
 * 没有可注入的键时 stdin 为空、head 里没有 exec，调用方仍可把空 stdin 传给 exec。
 * The credential head for gate commands (S05d2, #254, pure; main.ts's gateCredentialHead reads runPolicy and fresh values
 * and calls it): managed keys = universe ∪ exclude. Managed keys inside plain (gateEnv's result) leave the env assignments:
 * one the gate allows and not in exclude goes over stdin with plain's value (keeping an explicit gate.env / isolation
 * override), the rest are dropped; unmanaged variables stay `K='v'`. A managed key the gate allows that plain lacks uses
 * fresh's value (freshly read sandcastleEnv()) when it has one. Injected keys go through stdinEnv (values only in stdin)
 * and every other managed key is `env -u`'d — the container level carries an empty-string override, and only env -u truly
 * unsets it. Keys in exclude (main passes notifyEnvKeys(project.notify)) are never injected (fail-closed, ADR 0004). With nothing
 * to inject, stdin is empty and the head has no exec.
 */
export function gateCredentialCommand(
  plain: Record<string, string>,
  universe: readonly string[],
  allowedGate: readonly string[],
  fresh: Record<string, string>,
  exclude: readonly string[] = [],
): { head: string; stdin: string } {
  const managed = [...new Set([...universe, ...exclude])].sort();
  const isManaged = new Set(managed);
  const blocked = new Set(exclude);
  const allowed = new Set(allowedGate.filter((k) => !blocked.has(k)));
  const inject: Record<string, string> = {};
  const keep: Record<string, string> = {};
  for (const [k, v] of Object.entries(plain)) {
    if (!isManaged.has(k)) keep[k] = v;
    else if (allowed.has(k)) inject[k] = v;
  }
  for (const k of managed) {
    if (allowed.has(k) && inject[k] === undefined && fresh[k]) inject[k] = fresh[k];
  }
  const se = stdinEnv(inject);
  const envLine = [...managed.filter((k) => !(k in inject)).map((k) => `-u ${k}`), ...Object.entries(keep).map(([k, v]) => `${k}=${shellQuote(v)}`)].join(" ");
  // 凭据行读完就把 stdin 换成 /dev/null：远端沙箱的 stdin 是普通文件，门槛里谁重新打开 /dev/stdin 都会从头读到凭据（见 models.ts 的 STDIN_PIPE）。
  // Once the credential lines are read, stdin becomes /dev/null: a remote sandbox's stdin is a regular file, and anything in the gate reopening /dev/stdin would read the credentials from the top (see STDIN_PIPE in models.ts).
  return { head: `${se.prefix}${se.stdin ? "exec 0</dev/null; exec " : ""}env ${envLine}`, stdin: se.stdin };
}

/**
 * 门槛凭据头 + 裸命令（S05d2，#254，纯函数）：cred 为 undefined（不配清单）时命令逐字不变；配了清单时整条命令包进
 * `sh -c '<命令>'` 接在 head 后面。命令自带重定向、`||`、`&&`（例如 rebase 后的 typecheck）时必须这样：head 里的 `exec`
 * 会把 shell 换成 env，裸接时 `|| { tail …; exit 1; }` 不执行、`&&` 之后不跑；`env -u` 也只管第一个简单命令。
 * Gate credential head + bare command (S05d2, #254, pure): with cred undefined (no list configured) the command is
 * byte-for-byte unchanged; with the list configured the whole command is wrapped in `sh -c '<command>'` after the head.
 * Needed when the command carries redirects, `||` or `&&` (e.g. the post-rebase typecheck): the head's `exec` replaces
 * the shell with env, so appended bare the `|| { tail …; exit 1; }` never runs and nothing after `&&` runs; `env -u`
 * would also cover only the first simple command.
 */
export const gatedShellCommand = (cred: { head: string } | undefined, command: string): string =>
  cred ? `${cred.head} sh -c ${shellQuote(command)}` : command;
