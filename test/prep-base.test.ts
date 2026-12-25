// prep / plan 的专用基线分支（#844）：resetPrepBase 每轮调度把 sandcastle/prep-base 硬重置到 origin/main
// ——先移除残留的 prep worktree（带 signal 中断的 run 会把它留下，分支处于检出状态时 branch -f 会失败），
// 再 branch -f。prep 沙箱经 branchStrategy=branch 在它上面建读源 worktree，宿主机在哪个分支、有没有未推送
// 提交、工作区干不干净都不再影响开新议题。用真 git 和本地 bare 仓库，不连网络；work 扮演宿主机仓库（当前
// 目录），other 让 origin/main 前进。
// The dedicated baseline branch for prep / plan (#844): each pass resetPrepBase hard-resets sandcastle/prep-base
// to origin/main — removing any leftover prep worktree first (a signal-interrupted run leaves one behind, and
// `branch -f` fails while the branch is checked out), then `branch -f`. Prep sandboxes build their read source
// worktree on it via branchStrategy=branch, so the host's branch, unpushed commits and dirty tree no longer gate
// new tickets. Uses real git and a local bare repo, no network; `work` plays the host repository (the current
// directory), `other` moves origin/main ahead.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PREP_BRANCH, resetPrepBase } from "../src/prep-base.ts";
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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "prep-base-"));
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

/** origin/main 前进一个提交（在 other 里写文件 b 推回 bare），work 里 fetch 到。 / Move origin/main ahead one commit (write file b in the other clone and push), then fetch it in work. */
const originMoves = () => {
  writeFileSync(join(other, "b"), "from-origin");
  git(other, "add", "b");
  git(other, "commit", "-qm", "b");
  git(other, "push", "-q", "origin", "main");
  git(work, "fetch", "-q", "origin");
};

describe("resetPrepBase (#844)", () => {
  it("宿主机在别的分支、有未推送提交和未提交改动、origin 领先时，prep 分支照样到 origin/main，宿主机原样", () => {
    // 宿主机切到别的分支，本地领先一个未推送提交，工作区留一处未提交改动；本地 main 停在旧提交（origin 领先）。
    // The host switches to another branch with an unpushed commit and a dirty file; local main stays behind origin.
    originMoves();
    git(work, "switch", "-qc", "dev-side");
    commit(work, "local-only");
    writeFileSync(join(work, "a"), "dirty");
    const headBefore = git(work, "rev-parse", "HEAD").trim();
    const mainBefore = git(work, "rev-parse", "main").trim();

    expect(resetPrepBase(PREP_BRANCH, "origin/main")).toEqual({ ok: true });

    expect(git(work, "rev-parse", PREP_BRANCH).trim()).toBe(git(work, "rev-parse", "origin/main").trim());
    expect(execFileSync("git", ["show", `${PREP_BRANCH}:b`], { cwd: work, encoding: "utf8" })).toBe("from-origin");
    // 宿主机一个都没动：HEAD、当前分支、未推送提交、未提交改动、本地 main 全保持。 / The host is untouched: HEAD, branch, unpushed commit, dirty file and local main all stay.
    expect(git(work, "rev-parse", "HEAD").trim()).toBe(headBefore);
    expect(git(work, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("dev-side");
    expect(git(work, "status", "--porcelain")).toBe(" M a\n");
    expect(git(work, "rev-parse", "main").trim()).toBe(mainBefore);
    expect(git(work, "rev-parse", "main").trim()).not.toBe(git(work, "rev-parse", "origin/main").trim());
  });

  it("残留的 prep worktree 先移除再重置，结果成功且 worktree 不再被检出", () => {
    git(work, "worktree", "add", "-q", join(root, "prep-wt"), "-b", PREP_BRANCH);
    originMoves();

    expect(resetPrepBase(PREP_BRANCH, "origin/main")).toEqual({ ok: true });

    expect(git(work, "rev-parse", PREP_BRANCH).trim()).toBe(git(work, "rev-parse", "origin/main").trim());
    expect(git(work, "worktree", "list", "--porcelain")).not.toContain(join(root, "prep-wt"));
  });

  it("baseRef 不存在时返回 ok:false，不创建分支（fail-closed）", () => {
    const r = resetPrepBase(PREP_BRANCH, "origin/missing");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.length).toBeGreaterThan(0);
    // trySh 不抛错：缺失的 ref 返回 ok:false，分支没有被建出来。 / trySh doesn't throw: a missing ref comes back ok:false and no branch is created.
    expect(trySh("git", ["rev-parse", "--verify", "--quiet", PREP_BRANCH]).ok).toBe(false);
  });
});
