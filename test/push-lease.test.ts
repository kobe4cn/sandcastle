// pushWithLease（整体验收 A7）：PR 关闭时远端分支被删、本地还留着跟踪 ref，force-with-lease 被拒成 stale info；
// 远端确实没有该分支时清掉跟踪 ref 重推，远端分支还在（别人推过）时照旧被拒。用真 git 和本地 bare 仓库。
// pushWithLease (acceptance A7): the remote branch was deleted when the PR was closed but the local tracking ref remains,
// so force-with-lease is rejected as stale info; when the remote really lacks the branch the ref is dropped and the push retried,
// and when the remote branch still exists (someone else pushed) it's rejected as before. Uses real git and a local bare repo.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitFailureText, pushWithLease } from "../src/shell.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", file);
};

let root: string;
let work: string;
let other: string;
const startCwd = process.cwd();
const B = "sandcastle/issue-8";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  root = mkdtempSync(join(tmpdir(), "push-lease-"));
  const bare = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  work = join(root, "work");
  other = join(root, "other");
  git(root, "clone", "-q", bare, work);
  commit(work, "a");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-qb", B);
  commit(work, "b");
  git(work, "push", "-q", "-u", "origin", B);
  git(root, "clone", "-q", bare, other);
  process.chdir(work);
});

afterEach(() => {
  process.chdir(startCwd);
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("pushWithLease", () => {
  it("远端分支被删、本地跟踪 ref 过期：清掉跟踪 ref 重推成功，远端有新提交", async () => {
    git(other, "push", "-q", "origin", "--delete", B);
    git(work, "commit", "-q", "--amend", "-m", "b2");
    // 直接 force-with-lease 就是验收里看到的 stale info。 / A bare force-with-lease gives the stale info seen in acceptance.
    expect(() => git(work, "push", "--force-with-lease", "--dry-run", "origin", B)).toThrow(/stale info/);
    const r = await pushWithLease("origin", B, ["-u"]);
    expect(r.ok).toBe(true);
    expect(git(work, "ls-remote", "--heads", "origin", B)).toContain(git(work, "rev-parse", "HEAD").trim());
  });

  it("远端分支还在但被别人推过：照旧被拒，不覆盖", async () => {
    git(other, "fetch", "-q", "origin", B);
    git(other, "checkout", "-qb", B, `origin/${B}`);
    commit(other, "c");
    git(other, "push", "-q", "origin", B);
    git(work, "commit", "-q", "--amend", "-m", "b2");
    const before = git(work, "ls-remote", "--heads", "origin", B);
    const r = await pushWithLease("origin", B);
    expect(r.ok).toBe(false);
    expect(git(work, "ls-remote", "--heads", "origin", B)).toBe(before);
  });
});

describe("gitFailureText", () => {
  it("被拒那一行提到最前，原文跟在后面", () => {
    const out = "To github.com:o/r.git\n ! [rejected]        b -> b (stale info)\nerror: failed to push some refs to 'github.com:o/r.git'";
    expect(gitFailureText(out).split("\n")[0]).toBe("! [rejected]        b -> b (stale info)");
    expect(gitFailureText(out)).toContain(out);
  });

  it("没有关键行时原样返回", () => {
    expect(gitFailureText("something odd")).toBe("something odd");
  });
});
