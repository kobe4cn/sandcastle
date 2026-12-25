// 依赖只认同一目标分支或 baseBranch 上的合并（#601、ADR 0016）：blockerLanded 纯函数按注入的 isAncestor
// 判断被依赖议题的合并提交是不是 <remote>/<目标> 或 <remote>/<base> 的祖先；gitIsAncestor 用真 git 和本地
// bare 仓库（work 扮演宿主机仓库、当前目录），不连网络。
// A dependency counts only when merged onto the same target branch or the baseBranch (#601, ADR 0016): the pure
// blockerLanded judges whether the dependency's merge commit is an ancestor of <remote>/<target> or <remote>/<base>
// through an injected isAncestor; gitIsAncestor uses real git and a local bare repo (work plays the host repository
// and the current directory), no network.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { blockerLanded, gitIsAncestor, pickBlockerPr } from "../src/blocker-branch.ts";
import { messages } from "../src/i18n.ts";

const BASE = "main";
const T = "feat/team-a";

/** 只认写明的 (sha, ref) 组合的假祖先判断，其余一律不是。 / A fake ancestry check satisfied only by the exact (sha, ref) pairs listed. */
const fakeAnc = (pairs: [string, string][]) => {
  const hit = new Set(pairs.map(([sha, ref]) => `${sha} ${ref}`));
  return (sha: string, ref: string) => hit.has(`${sha} ${ref}`);
};

describe("blockerLanded", () => {
  it("依赖合在同一集成分支：合并提交是 origin/<目标> 的祖先 → ok（验收标准 1）", () => {
    expect(blockerLanded({ mergeCommit: "s1", base: T }, T, BASE, fakeAnc([["s1", `origin/${T}`]]), "origin")).toEqual({ ok: true });
  });

  it("依赖合在 baseBranch：合并提交是 origin/<base> 的祖先 → ok（验收标准 1）", () => {
    expect(blockerLanded({ mergeCommit: "s1", base: "feat/other" }, T, BASE, fakeAnc([["s1", `origin/${BASE}`]]), "origin")).toEqual({ ok: true });
  });

  it("依赖合在另一个集成分支：两边祖先都不是 → 不满足，mergedOn 是它合进去的分支（验收标准 1）", () => {
    expect(blockerLanded({ mergeCommit: "s1", base: "feat/other" }, T, BASE, fakeAnc([]), "origin")).toEqual({ ok: false, mergedOn: "feat/other" });
  });

  it("目标就是 baseBranch：直接 ok，一次 git 都不跑（老场景零变化、不增加调用）", () => {
    const boom = (sha: string, ref: string): boolean => {
      throw new Error(`must not run git (${sha} ${ref})`);
    };
    expect(blockerLanded({ mergeCommit: "s1", base: "feat/other" }, BASE, BASE, boom, "origin")).toEqual({ ok: true });
  });

  it("查不到已合并的 PR（手动关闭、没有代码）→ ok，与老行为一致", () => {
    expect(blockerLanded(null, T, BASE, fakeAnc([]), "origin")).toEqual({ ok: true });
  });

  it("没有 mergeCommit 时退回比较 PR 的 base：等于目标或 base 都 ok，别的分支不满足、读不到时 mergedOn 为 \"?\"", () => {
    expect(blockerLanded({ base: T }, T, BASE, fakeAnc([]), "origin")).toEqual({ ok: true });
    expect(blockerLanded({ base: BASE }, T, BASE, fakeAnc([]), "origin")).toEqual({ ok: true });
    expect(blockerLanded({ base: "feat/other" }, T, BASE, fakeAnc([]), "origin")).toEqual({ ok: false, mergedOn: "feat/other" });
    expect(blockerLanded({}, T, BASE, fakeAnc([]), "origin")).toEqual({ ok: false, mergedOn: "?" });
  });

  it("有 mergeCommit 但两边祖先都不是时不退回比较 base：合在别的分支就是看不见", () => {
    expect(blockerLanded({ mergeCommit: "s1", base: T }, T, BASE, fakeAnc([]), "origin")).toEqual({ ok: false, mergedOn: T });
  });
});

describe("pickBlockerPr", () => {
  const merged = (id: string, extra: Partial<{ open: boolean; fromFork: boolean; mergeCommit?: string }> = {}) => ({
    id,
    open: false,
    fromFork: false,
    mergeCommit: `m${id}`,
    ...extra,
  });

  it("自己分支有已合并 PR、viewPr 读到 → 用它", () => {
    const pr = merged("7");
    expect(pickBlockerPr("7", pr, [])).toEqual({ ok: true, pr });
  });

  it("有号但 viewPr 为 null（forge 出错）→ { ok: false }，不退回查关联 PR", () => {
    expect(pickBlockerPr("7", null, [merged("8")])).toEqual({ ok: false });
  });

  it("关联 PR 里有 null（forge 出错）→ { ok: false }", () => {
    expect(pickBlockerPr(undefined, null, [merged("8", { open: true }), null])).toEqual({ ok: false });
  });

  it("关联 PR 都读成功：取第一个已合并、非 fork、带合并提交的", () => {
    const want = merged("10");
    const linked = [merged("8", { open: true }), merged("9", { fromFork: true }), merged("11", { mergeCommit: undefined }), want, merged("12")];
    expect(pickBlockerPr(undefined, null, linked)).toEqual({ ok: true, pr: want });
  });

  it("都读成功且没有已合并的 → { ok: true, pr: null }", () => {
    expect(pickBlockerPr(undefined, null, [merged("8", { open: true })])).toEqual({ ok: true, pr: null });
    expect(pickBlockerPr(undefined, null, [])).toEqual({ ok: true, pr: null });
  });
});

describe("gitIsAncestor", () => {
  let root: string;
  let work: string;
  const startCwd = process.cwd();
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), file);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", file);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "blocker-branch-"));
    const bare = join(root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    work = join(root, "work");
    git(root, "clone", "-q", bare, work);
    commit(work, "a");
    git(work, "push", "-q", "origin", "main");
    // 集成分支从 main 切出、带一个自己的提交并推到远端，work 回到 main：合并提交就在集成分支上。
    // The integration branch is cut from main, carries one commit of its own, is pushed, and work is back on main:
    // that commit is exactly "merged onto the integration branch".
    git(work, "checkout", "-qb", T, "origin/main");
    commit(work, "t1");
    git(work, "push", "-q", "origin", T);
    git(work, "checkout", "-q", "main");
    process.chdir(work);
  });

  afterEach(() => {
    process.chdir(startCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it("集成分支上的提交是 origin/<集成分支> 的祖先、不是 origin/main 的祖先", () => {
    const isAncestor = gitIsAncestor();
    const sha = git(work, "rev-parse", T).trim();
    expect(isAncestor(sha, `origin/${T}`)).toBe(true);
    expect(isAncestor(sha, `origin/${BASE}`)).toBe(false);
  });

  it("不存在的 sha 和不存在的 ref 都返回 false（退出码 128 按「不是祖先」处理）", () => {
    const isAncestor = gitIsAncestor();
    expect(isAncestor("0".repeat(40), `origin/${T}`)).toBe(false);
    expect(isAncestor(git(work, "rev-parse", T).trim(), "origin/nope")).toBe(false);
  });
});

describe("blockerOnOtherBranch 文案", () => {
  it("中英文案都带议题号、合入分支、目标分支、promote 命令和 stuck 标签", () => {
    const zh = messages("zh").blockerOnOtherBranch("#123", "feat/other", T, "sandcastle:stuck");
    expect(zh).toContain("#123");
    expect(zh).toContain("feat/other");
    expect(zh).toContain(T);
    expect(zh).toContain("sandpipe promote feat/other");
    expect(zh).toContain("sandcastle:stuck");
    const en = messages("en").blockerOnOtherBranch("#123", "feat/other", T, "sandcastle:stuck");
    expect(en).toContain("#123");
    expect(en).toContain("feat/other");
    expect(en).toContain(T);
    expect(en).toContain("sandpipe promote feat/other");
    expect(en).toContain("sandcastle:stuck");
  });
});
