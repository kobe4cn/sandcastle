// 重新开工时旧票分支的重置（#414）：`resetStaleBranch` 只对相对 base 没有自己提交的分支动 `branch -f`，
// 有提交的不动（交给 rebase 流程）、被 worktree 检出的不动（`branch -f` 会失败）。用真 git 和本地 bare
// 仓库，不连网络；`work` 扮演宿主机仓库（当前目录），`other` 用来让 main 前进。
// Resetting a stale ticket branch on a rerun (#414): `resetStaleBranch` only force-moves a branch that has no
// commits of its own past the base; one with commits is left alone (the rebase flow handles it), and one checked
// out in a worktree too (`branch -f` would fail). Uses real git and a local bare repo, no network; `work` plays
// the host repository (the current directory), `other` moves main ahead.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetStaleBranch } from "../src/ticket-branch.ts";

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
