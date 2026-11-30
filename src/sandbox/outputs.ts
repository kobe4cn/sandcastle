// 取回沙箱里没提交的产出（S13，#216）：implementer 把验收说明写在 worktree 的 `.pr-notes/`、浏览器验收产物写在
// `.browser-check/`，都不提交。bind-mount provider（默认的 Podman）下 worktree 就是宿主机目录，编排脚本直接读；
// isolated provider（Daytona 等远程沙箱）的 worktree 在远端，宿主机上没有这些文件，所以先在沙箱里打成 tar、
// 经 base64 从 stdout 取回，解到宿主机的临时目录再照常读。只取这两个目录，取不到（没有、命令失败）就当没有。
//
// Fetch the sandbox's uncommitted outputs (S13, #216): the implementer writes acceptance notes to `.pr-notes/` and
// browser-check output to `.browser-check/` in the worktree, neither committed. Under a bind-mount provider (the
// default Podman) the worktree is a host directory the orchestrator reads directly; under an isolated provider
// (Daytona and other remote sandboxes) the worktree is remote and the host has none of these files, so they are
// tarred inside the sandbox, fetched as base64 over stdout and unpacked into a host temp dir to be read as usual.
// Only these two directories are fetched; anything unavailable (absent, command failed) counts as absent.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 要取回的目录（相对 worktree）。 / The directories to fetch (relative to the worktree). */
export const OUTPUT_DIRS = [".pr-notes", ".browser-check"] as const;

/** 在沙箱里跑的取回命令：存在的目录打成 tgz 再 base64（不换行）；一个都没有时什么也不输出。 / The fetch command run in the sandbox: existing directories as a base64 tgz (no line wraps); prints nothing when none exist. */
export const PULL_CMD =
  `d=""; for x in ${OUTPUT_DIRS.join(" ")}; do [ -d "$x" ] && d="$d $x"; done; ` +
  `[ -n "$d" ] && tar czf - $d | base64 | tr -d '\\n'; true`;

type Exec = (command: string) => Promise<{ stdout: string; exitCode: number }>;

/**
 * 把沙箱里的 OUTPUT_DIRS 取回宿主机的新临时目录，返回该目录（里面的布局和 worktree 一致）。取不到时目录是空的。
 * Fetches the sandbox's OUTPUT_DIRS into a fresh host temp dir and returns it (laid out like the worktree). Empty
 * when nothing could be fetched.
 */
export async function pullOutputs(exec: Exec, dest = mkdtempSync(join(tmpdir(), "sandpipe-outputs-"))): Promise<string> {
  mkdirSync(dest, { recursive: true });
  const r = await exec(PULL_CMD).catch(() => ({ stdout: "", exitCode: 1 }));
  const b64 = r.stdout.trim();
  if (r.exitCode !== 0 || b64 === "") return dest;
  const tgz = join(dest, ".outputs.tgz");
  try {
    writeFileSync(tgz, Buffer.from(b64, "base64"));
    execFileSync("tar", ["xzf", tgz, "-C", dest], { stdio: "ignore" });
    dropLinks(dest);
  } catch {
    // 解不开就当没有：调用方按「没有验收说明 / 没有浏览器产物」处理。 / Unpackable counts as absent: callers treat it as no notes / no browser output.
  }
  rmSync(tgz, { force: true });
  return dest;
}

/**
 * 删掉解出来的符号链接：归档内容由沙箱里的 agent 控制，链接可能指向宿主机上的任意文件，之后被读进 PR 正文。
 * Removes unpacked symlinks: the archive is controlled by the agent in the sandbox, and a link could point at any host
 * file that would later be read into the PR body.
 */
function dropLinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) rmSync(p, { force: true });
    else if (st.isDirectory()) dropLinks(p);
  }
}
