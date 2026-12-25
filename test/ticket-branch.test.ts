// 重新开工时旧议题分支的重置（#414）：`resetStaleBranch` 只对相对 base 没有自己提交的分支动 `branch -f`，
// 有提交的不动（交给 rebase 流程）、被 worktree 检出的不动（`branch -f` 会失败）。`adoptCheckpoint`（E4b，
// #516）把 ECS 沙箱 Spot 回收前拉回的旁路 ref 只快进地提升进议题分支。`ensureTargetBranch`（#592、ADR 0016）
// 在目标分支（集成分支）远端不存在时从 baseBranch 建出来推上去；`syncTargetBranch`（#604、ADR 0016）把
// 落后于 baseBranch 的集成分支用合并提交同步过去。用真 git 和本地 bare 仓库，不连网络；`work` 扮演宿主机
// 仓库（当前目录），`other` 用来让 main 前进。
// Resetting a stale ticket branch on a rerun (#414): `resetStaleBranch` only force-moves a branch that has no
// commits of its own past the base; one with commits is left alone (the rebase flow handles it), and one checked
// out in a worktree too (`branch -f` would fail). `adoptCheckpoint` (E4b, #516) fast-forwards the sidecar ref
// pulled back before an ECS Spot reclaim into the ticket branch. `ensureTargetBranch` (#592, ADR 0016) creates
// the target (integration) branch from the baseBranch and pushes it when it's missing remotely; `syncTargetBranch`
// (#604, ADR 0016) syncs an integration branch behind the baseBranch over with a merge commit. Uses real git and
// a local bare repo, no network; `work` plays the host repository (the current directory), `other` moves main ahead.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adoptCheckpoint, ensureTargetBranch, resetStaleBranch, syncTargetBranch } from "../src/ticket-branch.ts";
import { trySh } from "../src/shell.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", file);
};

let root: string;
let work: string;
let other: string;
const startCwd = process.cwd();
const B = "sandcastle/issue-414";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ticket-branch-"));
  const bare = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  work = join(root, "work");
  other = join(root, "other");
  git(root, "clone", "-q", bare, work);
  commit(work, "a");
  git(work, "push", "-q", "origin", "main");
  git(root, "clone", "-q", bare, other);
  process.chdir(work);
});

afterEach(() => {
  process.chdir(startCwd);
  rmSync(root, { recursive: true, force: true });
});

/** main 前进一个提交（在另一个 clone 里做并推回 bare），work 里 fetch 到。 / Move main ahead one commit (made in the other clone and pushed), then fetch it in work. */
const mainMoves = () => {
  commit(other, "m2");
  git(other, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");
};

/** 旧 main 上的无提交分支：本地建好、推到远端（第一次开工失败后留下的现场），work 留在 main 上不检出。 / A commit-less branch on old main: created locally and pushed (the scene a failed first attempt leaves); work stays on main, not checked out. */
const oldBranch = () => {
  git(work, "branch", B, "origin/main");
  git(work, "push", "-q", "-u", "origin", B);
};

// ---- ensureTargetBranch（#592、ADR 0016）：目标分支在远端不存在时从 base 建出来推上去。 ----
// ---- ensureTargetBranch (#592, ADR 0016): create the target branch from the base and push it when missing remotely. ----

const T = "feat/team-a";
/** 远端 bare 里 <branch> 的 sha，不存在时空串。 / The sha of <branch> inside the remote bare repo, empty when absent. */
const remoteSha = (branch: string) => {
  try {
    return git(join(root, "remote.git"), "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).trim();
  } catch {
    return "";
  }
};

describe("ensureTargetBranch", () => {
  it("远端没有目标分支：从最新 base 创建并推送，不动本地（验收标准 2）", () => {
    // main 在别的 clone 前进并推回、work 故意不 fetch：创建必须自己先 fetch base，推上去的才是最新 main，
    // 不是宿主机记的旧 origin/main。
    // main moves in the other clone and is pushed while work deliberately doesn't fetch: the creation must fetch
    // the base itself, or what goes up is the stale origin/main the host remembers rather than the latest main.
    commit(other, "m2");
    git(other, "push", "-q", "origin", "main");
    expect(ensureTargetBranch(T, "main", "origin")).toEqual({ created: true });
    expect(remoteSha(T)).toBe(remoteSha("main"));
    expect(remoteSha(T)).not.toBe(git(work, "rev-parse", "main").trim()); // 不是 work 本地的旧 main / not work's stale local main
    expect(() => git(work, "rev-parse", "--verify", `refs/heads/${T}`)).toThrow(); // 本地不建分支 / no local branch is created
  });

  it("远端已有目标分支：不动，sha 不变（验收标准 2）", () => {
    git(work, "checkout", "-qb", T, "origin/main");
    commit(work, "t1");
    git(work, "push", "-q", "origin", T);
    git(work, "checkout", "-q", "main");
    const before = remoteSha(T);
    expect(ensureTargetBranch(T, "main", "origin")).toEqual({ created: false });
    expect(remoteSha(T)).toBe(before);
  });

  it("git 命令失败时不抛错，返回 warn 交给调用方打日志", () => {
    const fail = () => ({ ok: false as const, out: "boom" });
    expect(ensureTargetBranch(T, "main", "origin", fail)).toEqual({ created: false, warn: "boom" });
    expect(remoteSha(T)).toBe("");
  });

  it("推送被拒时不抛错：created:false 带 warn，远端没有建出分支", () => {
    const failPush = (cmd: string, args: string[]) => (args[0] === "push" ? { ok: false as const, out: "push rejected" } : trySh(cmd, args));
    expect(ensureTargetBranch(T, "main", "origin", failPush)).toEqual({ created: false, warn: "push rejected" });
    expect(remoteSha(T)).toBe("");
  });
});

// ---- syncTargetBranch（#604、ADR 0016）：集成分支落后 baseBranch 时用合并提交同步过去（不是 rebase）。 ----
// ---- syncTargetBranch (#604, ADR 0016): sync an integration branch behind the baseBranch over with a merge commit (not a rebase). ----

describe("syncTargetBranch", () => {
  // commit-tree 要 git 身份，测试仓库没有全局配置：默认的 trySh 不带 -c，这里包一层（CI 上没有身份会失败）。
  // commit-tree needs a git identity and the test repo has no global config: the default trySh passes no -c, so wrap
  // it here (on CI the missing identity would fail).
  const idRun = (cmd: string, args: string[]) =>
    cmd === "git" ? trySh("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args]) : trySh(cmd, args);
  /** 集成分支已从 main 切出、带一个自己的提交并推到远端，work 回到 main。 / The integration branch is cut from main, carries one commit of its own, is pushed, and work is back on main. */
  const branchAhead = () => {
    git(work, "checkout", "-qb", T, "origin/main");
    commit(work, "t1");
    git(work, "push", "-q", "origin", T);
    git(work, "checkout", "-q", "main");
  };
  /** base 在别的 clone 前进一个提交（改另一个文件）并推回，work 故意不 fetch：同步必须自己 fetch。 / The base moves one commit ahead in the other clone (touching another file) and is pushed; work deliberately doesn't fetch: the sync must fetch itself. */
  const baseMoves = () => {
    commit(other, "m2");
    git(other, "push", "-q", "origin", "main");
  };

  it("落后且无冲突：推送以集成分支和 base 为两个父提交的合并提交，base 的提交进了远端分支（验收标准 1）", () => {
    branchAhead();
    baseMoves();
    const baseSha = remoteSha("main");
    const before = remoteSha(T);
    expect(syncTargetBranch(T, "main", "origin", idRun)).toEqual({ status: "synced" });
    const after = remoteSha(T);
    expect(after).not.toBe(before);
    // 合并提交的两个父提交：第一父是同步前的分支尖，第二父是 base 尖。 / The merge commit's two parents:
    // the first is the branch tip before the sync, the second the base tip.
    expect(git(join(root, "remote.git"), "rev-list", "--parents", "-n", "1", `refs/heads/${T}`).trim().split(" ")).toEqual([after, before, baseSha]);
    // base 的提交进了远端分支的历史。 / The base's commits are in the remote branch's history.
    expect(() => git(join(root, "remote.git"), "merge-base", "--is-ancestor", "refs/heads/main", `refs/heads/${T}`)).not.toThrow();
  });

  it("已是最新：up-to-date，远端分支不动（验收标准 1）", () => {
    branchAhead();
    const before = remoteSha(T);
    expect(syncTargetBranch(T, "main", "origin", idRun)).toEqual({ status: "up-to-date" });
    expect(remoteSha(T)).toBe(before);
  });

  it("有冲突：conflict 带冲突文件列表，不推送、远端分支 sha 不变（验收标准 1）", () => {
    git(work, "checkout", "-qb", T, "origin/main");
    writeFileSync(join(work, "f.txt"), "target");
    git(work, "add", "f.txt");
    git(work, "commit", "-qm", "t1");
    git(work, "push", "-q", "origin", T);
    git(work, "checkout", "-q", "main");
    // 两边各自加了同名文件、内容不同：add/add 冲突。 / Both sides add the same file with different
    // contents: an add/add conflict.
    writeFileSync(join(other, "f.txt"), "base");
    git(other, "add", "f.txt");
    git(other, "commit", "-qm", "m2");
    git(other, "push", "-q", "origin", "main");
    const before = remoteSha(T);
    expect(syncTargetBranch(T, "main", "origin", idRun)).toEqual({ status: "conflict", files: ["f.txt"] });
    expect(remoteSha(T)).toBe(before);
  });

  it("推送被拒时不抛错：failed 带 warn，远端分支不动（验收标准 1）", () => {
    branchAhead();
    baseMoves();
    const before = remoteSha(T);
    const failPush = (cmd: string, args: string[]) => (args[0] === "push" ? { ok: false as const, out: "push rejected" } : idRun(cmd, args));
    expect(syncTargetBranch(T, "main", "origin", failPush)).toEqual({ status: "failed", warn: "push rejected" });
    expect(remoteSha(T)).toBe(before);
  });

  it("git 命令失败时不抛错，返回 failed 和 warn 交给调用方打日志", () => {
    const fail = () => ({ ok: false as const, out: "boom" });
    expect(syncTargetBranch(T, "main", "origin", fail)).toEqual({ status: "failed", warn: "boom" });
  });
});

describe("resetStaleBranch", () => {
  it("没有自己提交的旧分支：重置到最新 origin/main（验收标准 1）", () => {
    oldBranch();
    mainMoves();
    expect(resetStaleBranch(B, "origin/main", "origin")).toBe("reset");
    expect(git(work, "rev-parse", B).trim()).toBe(git(work, "rev-parse", "origin/main").trim());
  });

  it("有自己提交的分支：不动，SHA 不变（验收标准 2）", () => {
    git(work, "checkout", "-qb", B, "origin/main");
    commit(work, "b");
    git(work, "checkout", "-q", "main");
    mainMoves();
    const before = git(work, "rev-parse", B).trim();
    expect(resetStaleBranch(B, "origin/main", "origin")).toBe("kept");
    expect(git(work, "rev-parse", B).trim()).toBe(before);
  });

  it("被 worktree 检出的分支：不动，SHA 不变", () => {
    oldBranch();
    git(work, "worktree", "add", join(root, "wt"), B);
    mainMoves();
    const before = git(work, "rev-parse", B).trim();
    expect(resetStaleBranch(B, "origin/main", "origin")).toBe("checked-out");
    expect(git(work, "rev-parse", B).trim()).toBe(before);
  });

  it("本地分支已删、只剩无提交的远端同名分支：从最新 origin/main 重建", () => {
    oldBranch();
    mainMoves();
    git(work, "branch", "-D", B);
    expect(resetStaleBranch(B, "origin/main", "origin")).toBe("reset");
    expect(git(work, "rev-parse", "--verify", "--quiet", `refs/heads/${B}`).trim()).toBe(git(work, "rev-parse", "origin/main").trim());
  });

  it("分支哪都不存在：返回 absent，不建分支", () => {
    mainMoves();
    expect(resetStaleBranch(B, "origin/main", "origin")).toBe("absent");
    expect(() => git(work, "rev-parse", "--verify", `refs/heads/${B}`)).toThrow();
  });

  it("git 命令失败时按不重置处理，不抛错打断开工", () => {
    oldBranch();
    const fail = () => ({ ok: false as const, out: "boom" });
    // 连分支在不在都查不出来时无从重置，两个返回值都意味着「没动」，关键是不能抛错。
    // Not even the branch's existence can be checked, so nothing is reset; both returns mean "left alone" — the point is not throwing.
    expect(resetStaleBranch(B, "origin/main", "origin", fail)).toBe("absent");
    expect(resetStaleBranch("sandcastle/issue-999", "origin/main", "origin", fail)).toBe("absent");
    expect(git(work, "rev-parse", B).trim()).toBe(git(work, "rev-parse", "origin/main").trim());
  });
});

// ---- adoptCheckpoint（E4b，#516）：把 Spot 回收前拉回的旁路 ref 只快进地提升进议题分支。 ----
// ---- adoptCheckpoint (E4b, #516): fast-forward the sidecar ref pulled back before a Spot reclaim into the ticket branch. ----

const CKPT = `refs/sandpipe/checkpoint/${B}`;
/** ref 的 sha，不存在时空串（--quiet 也会非零退出，execFileSync 会抛）。 / A ref's sha, empty when absent (--quiet still exits non-zero, which execFileSync turns into a throw). */
const rev = (cwd: string, ref: string) => {
  try {
    return git(cwd, "rev-parse", "--verify", "--quiet", ref).trim();
  } catch {
    return "";
  }
};
const hasRef = (cwd: string, ref: string) => rev(cwd, ref) !== "";

/** 在 <from> 上做一个提交、把旁路 ref 指过去（经临时分支，结束删掉它）：checkpoint 领先议题分支的现场。 / Make one commit on top of <from> and point the sidecar ref at it (via a temp branch, deleted afterwards): the scene of a checkpoint ahead of the ticket branch. */
function ckptAhead(from: string, file: string) {
  git(work, "checkout", "-qb", "ckpt-src", from);
  commit(work, file);
  git(work, "update-ref", CKPT, "ckpt-src");
  git(work, "checkout", "-q", "main");
  git(work, "branch", "-D", "ckpt-src");
}

describe("adoptCheckpoint", () => {
  // 每条用例自己建一个议题分支：base 是 main 上的提交 a（beforeEach 里已做）。 / Each case builds its own ticket branch; the base is commit a on main (made in beforeEach).
  const branchAt = () => git(work, "branch", B, "main");

  it("没有旁路 ref：none，议题分支不动", () => {
    branchAt();
    expect(adoptCheckpoint(B)).toBe("none");
    expect(rev(work, `refs/heads/${B}`)).toBe(rev(work, "main"));
  });

  it("本地议题分支不存在：按 none 处理，旁路 ref 原样留着", () => {
    git(work, "checkout", "-qb", "ckpt-src", "main");
    commit(work, "c1");
    git(work, "update-ref", CKPT, "ckpt-src");
    git(work, "checkout", "-q", "main");
    git(work, "branch", "-D", "ckpt-src");
    expect(adoptCheckpoint(B)).toBe("none");
    expect(hasRef(work, CKPT)).toBe(true);
  });

  it("议题分支没被检出：update-ref 快进，分支指到 checkpoint、旁路 ref 已删（验收标准 2）", () => {
    branchAt();
    ckptAhead("main", "c1");
    const ckpt = rev(work, CKPT);
    expect(adoptCheckpoint(B)).toBe("adopted");
    expect(rev(work, `refs/heads/${B}`)).toBe(ckpt);
    expect(hasRef(work, CKPT)).toBe(false);
  });

  it("被 worktree 检出：在那个 worktree 里 merge --ff-only，工作区跟着更新（验收标准 2）", () => {
    branchAt();
    const wt = join(root, "wt");
    git(work, "worktree", "add", wt, B);
    ckptAhead(`refs/heads/${B}`, "c1");
    const ckpt = rev(work, CKPT);
    expect(adoptCheckpoint(B)).toBe("adopted");
    expect(rev(work, `refs/heads/${B}`)).toBe(ckpt);
    // worktree 的工作区也更新了（update-ref 只挪 ref、会脱节，所以检出时必须走 merge）。 / The worktree's
    // working tree moved too (update-ref only moves the ref and would desync, hence merge when checked out).
    expect(readFileSync(join(wt, "c1"), "utf8")).toBe("c1");
    expect(hasRef(work, CKPT)).toBe(false);
  });

  it("checkpoint 已在议题分支历史里：stale，分支不动、旁路 ref 已删", () => {
    git(work, "checkout", "-qb", B, "main");
    commit(work, "b1");
    git(work, "checkout", "-q", "main");
    git(work, "update-ref", CKPT, "main"); // checkpoint 是议题分支的祖先。 / The checkpoint is an ancestor of the ticket branch.
    const before = rev(work, `refs/heads/${B}`);
    expect(adoptCheckpoint(B)).toBe("stale");
    expect(rev(work, `refs/heads/${B}`)).toBe(before);
    expect(hasRef(work, CKPT)).toBe(false);
  });

  it("两者分叉：diverged，议题分支不动、旁路 ref 已删（不覆盖，验收标准 2）", () => {
    git(work, "checkout", "-qb", B, "main");
    commit(work, "b1");
    git(work, "checkout", "-q", "main");
    ckptAhead("main", "c1");
    const before = rev(work, `refs/heads/${B}`);
    expect(adoptCheckpoint(B)).toBe("diverged");
    expect(rev(work, `refs/heads/${B}`)).toBe(before);
    expect(hasRef(work, CKPT)).toBe(false);
  });

  it("git 命令失败时不动议题分支、不抛错打断开工", () => {
    branchAt();
    const fail = () => ({ ok: false as const, out: "boom" });
    expect(adoptCheckpoint(B, fail)).toBe("none");
    // 旁路 ref 和分支都在、但 merge-base 判断不了：按 diverged 不动议题分支（fail-closed）。 / Both refs exist
    // yet merge-base can't tell: diverged, the ticket branch stays put (fail-closed).
    ckptAhead("main", "c1");
    const failMergeBase = (cmd: string, args: string[]) => (args[0] === "merge-base" ? { ok: false as const, out: "boom" } : trySh(cmd, args));
    expect(adoptCheckpoint(B, failMergeBase)).toBe("diverged");
    expect(rev(work, `refs/heads/${B}`)).toBe(rev(work, "main"));
  });
});
