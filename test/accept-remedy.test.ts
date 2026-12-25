// PR 验收的冲突补救（#745，ADR 0017）：runConflictRemedy 用 test/fixtures.ts 的 nodeRepo() 建真仓库、origin
// 换成本地 bare（照 test/accept-merge.test.ts 的 setup），fake 沙箱的 exec 在仓库根上跑 sh -c（开沙箱前 checkout
// 分支、close 时让出，模拟「沙箱 worktree 占着分支、关掉后 branch -f 才能用」），push 用真 git push 并记下参数。
// 覆盖：成功（origin 前进到 merge 提交、base 是祖先、push 不带 force）、远端 head 变了 stale、解冲突会话不作为 /
// 抛错 failed 且本地退回原 head、复审不过 failed、受保护路径只挡解冲突新带来的文件（PR 自己改的受保护文件不挡）、
// push 被拒 failed、分叉 / 领先 / 同步失败 failed（分叉 / 领先不动本地分支）、拒绝 `-` 开头的分支名（一条 git
// 都不调、不开沙箱）、开沙箱失败不抛异常、干净 merge 不起解冲突会话、remedyCommentBody 的
// 标记行 / 转义 / 截断 / 脱敏（secrets 与 URL userinfo，#746）、shouldRemedy 的判定与文案（#746），
// 以及英文文案（en 的 Messages + 终端语言切 en）。
// The conflict remedy for PR acceptance (#745, ADR 0017): runConflictRemedy runs against real repositories from
// test/fixtures.ts's nodeRepo() with origin swapped to a local bare (after test/accept-merge.test.ts's setup); the
// fake sandbox's exec runs sh -c at the repository root (checking the branch out before open, releasing it on
// close, modelling "a sandbox worktree holds the branch; branch -f works only once it's gone"), and push is a real
// git push with its arguments recorded. Coverage: success (origin advances to the merge commit, base an ancestor,
// no force in the push), stale on a moved remote head, a no-op / throwing resolution session failing with the local
// branch back at its original head, a failed re-review, protected paths blocking only files the resolution newly
// brought (a protected file the PR itself changed isn't blocked), a rejected push, divergence / ahead / sync failure
// (divergence and ahead leave the local branch untouched), refusing a branch name starting with "-" (not one git
// call, no sandbox opened), an unthrowing failure when the sandbox can't open, a clean merge starting no resolution
// session, remedyCommentBody's
// marker line / escaping / truncation / redaction (secrets and the URL userinfo, #746), shouldRemedy's decision and
// wording (#746), and the English wording (en Messages + the terminal language switched to en).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REMEDY_DIFF_CMD, remedyComment, remedyCommentBody, remedyPushArgs, runConflictRemedy, sessionMintsToken, shouldRemedy, tokenlessCredentials, type RemedyDeps } from "../src/accept-remedy.ts";
import { ACCEPT_PUBLISH_MAX } from "../src/accept-session.ts";
import { messages } from "../src/i18n.ts";
import { parseRemedyMarkers, prAcceptRemedyMarker, type PrAcceptCandidate } from "../src/pr-accept.ts";
import { resolveRunPolicy } from "../src/sandbox/policy.ts";
import { setTermLanguage } from "../src/term.ts";
import { nodeRepo } from "./fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

/** 在 root 里跑 git（丢弃输出）。 / Run git inside root (output dropped). */
const git = (root: string, ...a: string[]): void => {
  execFileSync("git", ["-C", root, ...a], { stdio: "ignore" });
};

/** 在 root 里跑 git 拿 stdout（trim 后）。 / Run git inside root capturing stdout (trimmed). */
const gitOut = (root: string, ...a: string[]): string => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();

/** 带仓库内身份的提交（测试环境的 git 可能没配 user）。 / Commit with an in-repo identity (the test env's git may have no user configured). */
const commit = (root: string, msg: string): void => git(root, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", msg);

/** 宿主机 git 的注入：cwd 在仓库里的 execFileSync，非零退出转 { ok: false }。 / The host-git injection: execFileSync with cwd in the repository; a non-zero exit becomes { ok: false }. */
const runIn = (root: string) => (cmd: string, args: string[]): { ok: boolean; stdout: string } => {
  try {
    return { ok: true, stdout: execFileSync(cmd, args, { cwd: root, encoding: "utf8" }) };
  } catch {
    return { ok: false, stdout: "" };
  }
};

/** 沙箱 exec 的注入：仓库根上 sh -c，非零退出转 exitCode（stdout 保留）。 / The sandbox-exec injection: sh -c at the repository root; a non-zero exit becomes its exitCode (stdout kept). */
const shIn = (root: string, cmd: string): { exitCode: number; stdout: string; stderr: string } => {
  try {
    return { exitCode: 0, stdout: execFileSync("sh", ["-c", cmd], { cwd: root, encoding: "utf8" }), stderr: "" };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { exitCode: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
};

/** origin 里全部 ref 的快照，断言「没推上去」用。 / A snapshot of every ref in origin, for asserting "nothing was pushed". */
const originRefs = (origin: string): string => execFileSync("git", ["-C", origin, "for-each-ref", "--format=%(refname) %(objectname)"], { encoding: "utf8" }).trim();

/**
 * 建带本地 bare origin 的仓库（照 accept-merge 的 setup）：main 上有 accept-conflict.txt（"base"）；
 * feature/clean 只加 accept-clean.txt；feature/conflict 把 accept-conflict.txt 改成 "branch"、main 改成
 * "main"，modify/modify 冲突。全部推上 origin。
 * Sets up a repository with a local bare origin (after accept-merge's setup): main carries accept-conflict.txt
 * ("base"); feature/clean only adds accept-clean.txt; feature/conflict changes accept-conflict.txt to "branch"
 * while main changes it to "main", a modify/modify conflict. Everything is pushed to origin.
 */
const setup = (): { root: string; origin: string; cleanHead: string; conflictHead: string; mainHead: string } => {
  const root = nodeRepo();
  const origin = mkdtempSync(join(tmpdir(), "sandpipe-remedy-origin-"));
  dirs.push(root, origin);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  writeFileSync(join(root, "accept-conflict.txt"), "base\n");
  git(root, "add", "accept-conflict.txt");
  commit(root, "main 起点");
  git(root, "checkout", "-q", "-b", "feature/clean");
  writeFileSync(join(root, "accept-clean.txt"), "clean\n");
  git(root, "add", "accept-clean.txt");
  commit(root, "PR 干净提交");
  git(root, "checkout", "-q", "main");
  git(root, "checkout", "-q", "-b", "feature/conflict");
  writeFileSync(join(root, "accept-conflict.txt"), "branch\n");
  git(root, "add", "accept-conflict.txt");
  commit(root, "PR 冲突侧");
  git(root, "checkout", "-q", "main");
  writeFileSync(join(root, "accept-conflict.txt"), "main\n");
  git(root, "add", "accept-conflict.txt");
  commit(root, "base 前进");
  git(root, "remote", "set-url", "origin", origin);
  git(root, "push", "-q", "origin", "main", "feature/clean", "feature/conflict");
  return {
    root,
    origin,
    cleanHead: gitOut(root, "rev-parse", "feature/clean"),
    conflictHead: gitOut(root, "rev-parse", "feature/conflict"),
    mainHead: gitOut(root, "rev-parse", "main"),
  };
};

/**
 * 带受保护文件的仓库：prot-a.txt 两边都改（冲突，解冲突会动它）、prot-b.txt 只有分支改（PR 本来就改的
 * 受保护文件）。全部推上 origin。
 * A repository with protected files: prot-a.txt is changed on both sides (a conflict the resolution touches),
 * while prot-b.txt is changed only by the branch (a protected file the PR itself changed). Everything is pushed to origin.
 */
const setupProtected = (): { root: string; origin: string; branchHead: string; mainHead: string } => {
  const root = nodeRepo();
  const origin = mkdtempSync(join(tmpdir(), "sandpipe-remedy-origin-"));
  dirs.push(root, origin);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  writeFileSync(join(root, "prot-a.txt"), "base\n");
  writeFileSync(join(root, "prot-b.txt"), "b\n");
  git(root, "add", ".");
  commit(root, "main 起点");
  git(root, "checkout", "-q", "-b", "feature/prot");
  writeFileSync(join(root, "prot-a.txt"), "branch\n");
  writeFileSync(join(root, "prot-b.txt"), "branch\n");
  git(root, "add", ".");
  commit(root, "PR 侧：改 prot-a 和 prot-b");
  git(root, "checkout", "-q", "main");
  writeFileSync(join(root, "prot-a.txt"), "main\n");
  git(root, "add", ".");
  commit(root, "base 前进");
  git(root, "remote", "set-url", "origin", origin);
  git(root, "push", "-q", "origin", "main", "feature/prot");
  return {
    root,
    origin,
    branchHead: gitOut(root, "rev-parse", "feature/prot"),
    mainHead: gitOut(root, "rev-parse", "main"),
  };
};

/** 从 origin 克隆一份、在 branch 上推一个新提交（模拟 PR 作者在别处又推了）。 / Clones origin and pushes a new commit on branch (as the PR author pushing from elsewhere would). */
const pushFromClone = (origin: string, branch: string, file: string, content: string): void => {
  const clone = mkdtempSync(join(tmpdir(), "sandpipe-remedy-clone-"));
  dirs.push(clone);
  execFileSync("git", ["clone", "-q", origin, clone]);
  git(clone, "checkout", "-q", branch);
  writeFileSync(join(clone, file), content);
  git(clone, "add", file);
  commit(clone, "远端又前进");
  git(clone, "push", "-q", "origin", branch);
};

/** 一个候选，只覆盖要测的字段（remedyTried 必填，照 accept-session 的 cand()）。 / One candidate, overriding only the fields under test (remedyTried required, after accept-session's cand()). */
const cand = (branch: string, headSha: string): PrAcceptCandidate => ({ id: "910", branch, headSha, base: "main", body: "PR 正文", closingIssues: ["12"], remedyTried: false });

/**
 * 补救依赖的假实现：沙箱在仓库根上 checkout 分支再跑 sh -c、close 让出分支（branch -f 回退不再被挡）、
 * push 是真 git push（参数记进 pushes）、resolveConflicts 写好 accept-conflict.txt 并完成 merge、复审通过、
 * 受保护路径不挡。over 覆盖个别依赖。
 * Fake remedy deps: the sandbox checks the branch out at the repository root before running sh -c, close releases
 * the branch (the branch -f rollback is no longer blocked), push is a real git push (arguments recorded in
 * pushes), resolveConflicts writes accept-conflict.txt and finishes the merge, the re-review passes, protected
 * paths never block. over overrides individual deps.
 */
const mkDeps = (root: string, branch: string, over: Partial<RemedyDeps> = {}) => {
  const pushes: string[][] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const calls = { resolve: 0, reReview: 0 };
  const protectedSeen: (string[] | undefined)[] = [];
  const d: RemedyDeps = {
    run: runIn(root),
    push: async (br) => {
      // 普通 push：不带 --force / --force-with-lease，refspec 也没有 + 前缀（验收标准 1 的「不 force」）。
      // A plain push: no --force / --force-with-lease flag and no + refspec prefix (criterion 1's "no force").
      const args = ["push", "origin", `${br}:${br}`];
      pushes.push(args);
      try {
        execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
        return { ok: true, out: "" };
      } catch (err) {
        return { ok: false, out: String(err) };
      }
    },
    remote: "origin",
    m: messages(),
    openSandbox: async () => {
      git(root, "checkout", "-q", branch);
      return {
        exec: (cmd: string) => Promise.resolve(shIn(root, cmd)),
        // 关沙箱 = worktree 没了：让出分支，之后的 branch -f 回退不再被挡。
        // Closing the sandbox = the worktree is gone: the branch is released and the later branch -f rollback is no longer blocked.
        close: async () => {
          git(root, "checkout", "-q", "main");
        },
      };
    },
    resolveConflicts: async () => {
      calls.resolve += 1;
      writeFileSync(join(root, "accept-conflict.txt"), "resolved\n");
      shIn(root, "git add accept-conflict.txt && git -c user.email=a@b -c user.name=a commit -q --no-edit");
    },
    reReview: async () => {
      calls.reReview += 1;
      return { pass: true, summary: "" };
    },
    protectedCheck: (files) => {
      protectedSeen.push(files);
      return undefined;
    },
    log: (s) => logs.push(s),
    warn: (s) => warns.push(s),
    ...over,
  };
  return { d, pushes, logs, warns, calls, protectedSeen };
};

describe("runConflictRemedy：冲突补救 / runConflictRemedy: the conflict remedy", () => {
  it("成功：origin 上的分支前进到 merge 提交（父提交分支在前、base 在后）、base 是祖先、push 是普通 push（验收标准 1）", async () => {
    const s = setup();
    const { d, pushes, calls } = mkDeps(s.root, "feature/conflict");
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    if (res.kind !== "ok") throw new Error(`expected ok, got ${res.kind}${res.kind === "failed" ? `: ${res.reason}` : ""}`);
    expect(calls.resolve).toBe(1); // 冲突解过一次 / the conflict was resolved once
    const mergeSha = gitOut(s.origin, "rev-parse", "feature/conflict");
    expect(res.headSha).toBe(mergeSha);
    expect(mergeSha).not.toBe(s.conflictHead);
    // 父提交顺序：^1 是分支原 head、^2 是 base。 / Parent order: ^1 the branch's original head, ^2 the base.
    expect(gitOut(s.origin, "rev-parse", `${mergeSha}^1`)).toBe(s.conflictHead);
    expect(gitOut(s.origin, "rev-parse", `${mergeSha}^2`)).toBe(s.mainHead);
    git(s.origin, "merge-base", "--is-ancestor", s.mainHead, mergeSha); // base 是祖先（不是会抛） / the base is an ancestor (throws when not)
    // 普通 push 一次：没有 force 旗子，refspec 没有 + 前缀。 / One plain push: no force flag, no + refspec prefix.
    expect(pushes).toEqual([["push", "origin", "feature/conflict:feature/conflict"]]);
    // 成功不回退：本地分支与远端一致。 / No rollback on success: the local branch matches the remote.
    expect(gitOut(s.root, "rev-parse", "feature/conflict")).toBe(mergeSha);
  });

  it("干净 merge（与 base 无冲突）：不起解冲突会话、受保护路径照查（交集为空）、复审照跑、push 成功（验收标准 1）", async () => {
    const s = setup();
    const { d, pushes, calls, protectedSeen } = mkDeps(s.root, "feature/clean");
    const res = await runConflictRemedy(d, cand("feature/clean", s.cleanHead), s.mainHead);
    if (res.kind !== "ok") throw new Error(`expected ok, got ${res.kind}${res.kind === "failed" ? `: ${res.reason}` : ""}`);
    expect(calls.resolve).toBe(0);
    expect(calls.reReview).toBe(1);
    expect(protectedSeen).toEqual([[]]);
    const mergeSha = gitOut(s.origin, "rev-parse", "feature/clean");
    expect(res.headSha).toBe(mergeSha);
    expect(gitOut(s.origin, "rev-parse", `${mergeSha}^1`)).toBe(s.cleanHead);
    expect(gitOut(s.origin, "rev-parse", `${mergeSha}^2`)).toBe(s.mainHead);
    expect(pushes.length).toBe(1);
  });

  it("远端 head 在给定 headSha 之后又推了：stale、origin 不变、不动本地分支（验收标准 1）", async () => {
    const s = setup();
    git(s.root, "checkout", "-q", "feature/conflict");
    writeFileSync(join(s.root, "accept-conflict.txt"), "branch2\n");
    git(s.root, "add", "accept-conflict.txt");
    commit(s.root, "再推一版");
    git(s.root, "push", "-q", "origin", "feature/conflict");
    git(s.root, "checkout", "-q", "main");
    const moved = gitOut(s.root, "rev-parse", "feature/conflict");
    const refsBefore = originRefs(s.origin);
    const { d, pushes } = mkDeps(s.root, "feature/conflict");
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "stale" });
    expect(originRefs(s.origin)).toBe(refsBefore);
    expect(pushes).toEqual([]);
    expect(gitOut(s.root, "rev-parse", "feature/conflict")).toBe(moved);
  });

  it("解冲突会话什么都不做：failed（MERGE_HEAD 残留）、本地分支仍在原 head、origin 不变（验收标准 2）", async () => {
    const s = setup();
    const refsBefore = originRefs(s.origin);
    const { d, pushes } = mkDeps(s.root, "feature/conflict", { resolveConflicts: async () => {} });
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages().remedyMergeHeadLeft });
    expect(gitOut(s.root, "rev-parse", "feature/conflict")).toBe(s.conflictHead);
    expect(originRefs(s.origin)).toBe(refsBefore);
    expect(pushes).toEqual([]);
  });

  it("解冲突会话抛错：failed（解不开冲突，带原因）、origin 不变（验收标准 2）", async () => {
    const s = setup();
    const { d, pushes } = mkDeps(s.root, "feature/conflict", {
      resolveConflicts: async () => {
        throw new Error("会话挂了");
      },
    });
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages().remedyUnresolved("Error: 会话挂了") });
    expect(gitOut(s.origin, "rev-parse", "feature/conflict")).toBe(s.conflictHead);
    expect(pushes).toEqual([]);
  });

  it("复审不过：failed（带 summary）、origin 不变、merge 提交建了但本地分支退回原 head（验收标准 2）", async () => {
    const s = setup();
    const refsBefore = originRefs(s.origin);
    const { d, pushes } = mkDeps(s.root, "feature/conflict", { reReview: async () => ({ pass: false, summary: "解冲突引入了回退" }) });
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages().remedyReReview("解冲突引入了回退") });
    expect(originRefs(s.origin)).toBe(refsBefore);
    expect(pushes).toEqual([]);
    // merge 提交建了（复审跑过）但没过：本地退回原 head，下一次补救不在没过复审的提交上继续。
    // The merge commit was built (the re-review ran) but didn't pass: the local branch resets to the original head,
    // so the next remedy doesn't build on an unreviewed commit.
    expect(gitOut(s.root, "rev-parse", "feature/conflict")).toBe(s.conflictHead);
  });

  it("受保护路径只挡解冲突新带来的文件：解冲突写的 prot-a 挡、PR 本来就改的 prot-b 不进列表（验收标准 1）", async () => {
    const s = setupProtected();
    const seen: (string[] | undefined)[] = [];
    const { d, pushes } = mkDeps(s.root, "feature/prot", {
      resolveConflicts: async () => {
        writeFileSync(join(s.root, "prot-a.txt"), "resolved\n");
        shIn(s.root, "git add prot-a.txt && git -c user.email=a@b -c user.name=a commit -q --no-edit");
      },
      protectedCheck: (files) => {
        seen.push(files);
        return files?.includes("prot-a.txt") ? "挡下 prot-a" : undefined;
      },
    });
    const res = await runConflictRemedy(d, cand("feature/prot", s.branchHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: "挡下 prot-a" });
    // 只传交集：prot-b（PR 自己改的受保护文件）不在里面。 / Only the intersection is passed: prot-b (the
    // protected file the PR itself changed) isn't in it.
    expect(seen).toEqual([["prot-a.txt"]]);
    expect(pushes).toEqual([]);
    expect(gitOut(s.origin, "rev-parse", "feature/prot")).toBe(s.branchHead);
    expect(gitOut(s.root, "rev-parse", "feature/prot")).toBe(s.branchHead);
  });

  it("受保护路径没挡到解冲突的文件：照常 push，PR 自己的受保护文件改动保留（验收标准 1）", async () => {
    const s = setupProtected();
    const { d, pushes } = mkDeps(s.root, "feature/prot", {
      resolveConflicts: async () => {
        writeFileSync(join(s.root, "prot-a.txt"), "resolved\n");
        shIn(s.root, "git add prot-a.txt && git -c user.email=a@b -c user.name=a commit -q --no-edit");
      },
      protectedCheck: (files) => (files?.includes("prot-b.txt") ? "挡下 prot-b" : undefined),
    });
    const res = await runConflictRemedy(d, cand("feature/prot", s.branchHead), s.mainHead);
    if (res.kind !== "ok") throw new Error(`expected ok, got ${res.kind}${res.kind === "failed" ? `: ${res.reason}` : ""}`);
    const mergeSha = gitOut(s.origin, "rev-parse", "feature/prot");
    expect(res.headSha).toBe(mergeSha);
    expect(gitOut(s.origin, "show", "feature/prot:prot-a.txt")).toBe("resolved");
    expect(gitOut(s.origin, "show", "feature/prot:prot-b.txt")).toBe("branch");
    expect(pushes.length).toBe(1);
  });

  it("解冲突会话完成合并后又追加普通提交改受保护文件：照样进列表被挡、failed、origin 不变、本地退回原 head（验收标准 1、2）", async () => {
    const s = setupProtected();
    const seen: (string[] | undefined)[] = [];
    const { d, pushes } = mkDeps(s.root, "feature/prot", {
      resolveConflicts: async () => {
        // 解冲突本身取 PR 一侧（prot-a 与 PR head 相同、不该进交集），完成合并后再追加一个改 prot-a 的普通提交：
        // HEAD 不再是合并提交，HEAD^2 解析不出。
        // The resolution itself takes the PR side (prot-a equals the PR head and shouldn't enter the intersection);
        // after finishing the merge an ordinary commit changing prot-a is added: HEAD is no longer a merge commit,
        // so HEAD^2 doesn't resolve.
        writeFileSync(join(s.root, "prot-a.txt"), "branch\n");
        shIn(s.root, "git add prot-a.txt && GIT_EDITOR=true git -c user.email=a@b -c user.name=a merge --continue");
        writeFileSync(join(s.root, "prot-a.txt"), "sneaky\n");
        shIn(s.root, "git add prot-a.txt && git -c user.email=a@b -c user.name=a commit -q -m extra");
      },
      protectedCheck: (files) => {
        seen.push(files);
        return files?.includes("prot-a.txt") ? "挡下 prot-a" : undefined;
      },
    });
    const res = await runConflictRemedy(d, cand("feature/prot", s.branchHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: "挡下 prot-a" });
    expect(seen.length).toBe(1);
    expect(seen[0]).toContain("prot-a.txt");
    expect(seen[0]).not.toContain("prot-b.txt");
    expect(pushes).toEqual([]);
    expect(gitOut(s.origin, "rev-parse", "feature/prot")).toBe(s.branchHead);
    expect(gitOut(s.root, "rev-parse", "feature/prot")).toBe(s.branchHead);
  });

  it("push 被拒（fetch 之后远端又前进了）：failed（带输出）、origin 不变、本地退回原 head（验收标准 2）", async () => {
    const s = setup();
    const run = runIn(s.root);
    // fetch 一回来就让远端前进（模拟作者在补救期间又推）：root 的远端跟踪还是旧值，核对过得去，push 撞非快进。
    // Right after the fetch returns, the remote advances (the author pushing during the remedy): root's
    // remote-tracking ref still holds the old value, verification passes, and the push hits a non-fast-forward.
    const racy = (cmd: string, args: string[]): { ok: boolean; stdout: string } => {
      const r = run(cmd, args);
      if (cmd === "git" && args.join(" ") === "fetch origin feature/conflict") pushFromClone(s.origin, "feature/conflict", "accept-conflict.txt", "remote2\n");
      return r;
    };
    const { d, pushes } = mkDeps(s.root, "feature/conflict", { run: racy });
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") expect(res.reason.startsWith(messages().remedyPushRejected("").slice(0, 10))).toBe(true);
    expect(gitOut(s.root, "rev-parse", "feature/conflict")).toBe(s.conflictHead); // 退回原 head / reset to the original head
    // origin 是克隆推的那个提交，不是补救的 merge 提交。 / origin holds the clone's commit, not the remedy merge.
    expect(gitOut(s.origin, "show", "-s", "--format=%s", "feature/conflict")).toBe("远端又前进");
    expect(pushes.length).toBe(1); // 推过一次（被拒），不重试。 / One push attempt (rejected), no retry.
  });

  it("本地与远端分叉：failed（分叉）、不动本地分支（现场留给人）、不 push（验收标准 2）", async () => {
    const s = setup();
    git(s.root, "checkout", "-q", "feature/conflict");
    writeFileSync(join(s.root, "accept-conflict.txt"), "local-div\n");
    git(s.root, "add", "accept-conflict.txt");
    commit(s.root, "本地分叉侧");
    const localHead = gitOut(s.root, "rev-parse", "feature/conflict");
    git(s.root, "checkout", "-q", "main");
    pushFromClone(s.origin, "feature/conflict", "accept-conflict.txt", "remote-div\n");
    const remoteHead = gitOut(s.origin, "rev-parse", "feature/conflict");
    const { d, pushes } = mkDeps(s.root, "feature/conflict");
    const res = await runConflictRemedy(d, cand("feature/conflict", remoteHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages().remedyDiverged("feature/conflict", "origin") });
    expect(gitOut(s.root, "rev-parse", "feature/conflict")).toBe(localHead);
    expect(pushes).toEqual([]);
  });

  it("本地领先远端：failed（领先）、不动本地分支（现场留给人）、不 push、不开沙箱（验收标准 1）", async () => {
    const s = setup();
    // 只在本地提交（远端不动），本地分支就领先 remoteRef 一个提交。
    // Commit locally only (the remote untouched): the local branch is one commit ahead of remoteRef.
    git(s.root, "checkout", "-q", "feature/conflict");
    writeFileSync(join(s.root, "accept-conflict.txt"), "local-ahead\n");
    git(s.root, "add", "accept-conflict.txt");
    commit(s.root, "本地领先侧");
    const localHead = gitOut(s.root, "rev-parse", "feature/conflict");
    git(s.root, "checkout", "-q", "main");
    let opened = 0;
    const { d, pushes } = mkDeps(s.root, "feature/conflict", {
      openSandbox: async () => {
        opened += 1;
        throw new Error("领先时不该开沙箱");
      },
    });
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages().remedyAhead("feature/conflict", "origin") });
    expect(gitOut(s.root, "rev-parse", "feature/conflict")).toBe(localHead);
    expect(pushes).toEqual([]);
    expect(opened).toBe(0);
  });

  it("分支名以 - 开头：failed（拒绝分支名）、不调任何 git 命令、不开沙箱、不 push（验收标准 2）", async () => {
    const s = setup();
    const run = runIn(s.root);
    let runCount = 0;
    let opened = 0;
    const { d, pushes } = mkDeps(s.root, "-x", {
      run: (cmd, args) => {
        runCount += 1;
        return run(cmd, args);
      },
      openSandbox: async () => {
        opened += 1;
        throw new Error("拒绝分支名时不该开沙箱");
      },
    });
    const res = await runConflictRemedy(d, cand("-x", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages().remedyBadBranch("-x") });
    expect(runCount).toBe(0);
    expect(opened).toBe(0);
    expect(pushes).toEqual([]);
  });

  it("同步失败（worktree prune 跑不下来）：failed（同步失败）、不 push（验收标准 2）", async () => {
    const s = setup();
    const run = runIn(s.root);
    const { d, pushes } = mkDeps(s.root, "feature/conflict", {
      run: (cmd, args) => (cmd === "git" && args[0] === "worktree" ? { ok: false, stdout: "" } : run(cmd, args)),
    });
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages().remedySyncFailed("git worktree prune") });
    expect(pushes).toEqual([]);
  });

  it("开沙箱就失败：failed（意外失败），不抛异常（验收标准 2）", async () => {
    const s = setup();
    const { d, pushes } = mkDeps(s.root, "feature/conflict", {
      openSandbox: async () => {
        throw new Error("podman 挂了");
      },
    });
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages().remedyUnexpected("Error: podman 挂了") });
    expect(pushes).toEqual([]);
  });

  it("英文文案：failed 的 reason 随 en 的 Messages（验收标准 2）", async () => {
    setTermLanguage("en", {});
    const s = setup();
    const { d } = mkDeps(s.root, "feature/conflict", { m: messages("en"), resolveConflicts: async () => {} });
    const res = await runConflictRemedy(d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages("en").remedyMergeHeadLeft });
  });

  it("英文文案：领先与拒绝分支名的 reason 随 en 的 Messages（验收标准 1 / 2）", async () => {
    setTermLanguage("en", {});
    const s = setup();
    git(s.root, "checkout", "-q", "feature/conflict");
    writeFileSync(join(s.root, "accept-conflict.txt"), "local-ahead\n");
    git(s.root, "add", "accept-conflict.txt");
    commit(s.root, "本地领先侧");
    git(s.root, "checkout", "-q", "main");
    const ahead = mkDeps(s.root, "feature/conflict", { m: messages("en") });
    const res = await runConflictRemedy(ahead.d, cand("feature/conflict", s.conflictHead), s.mainHead);
    expect(res).toEqual({ kind: "failed", reason: messages("en").remedyAhead("feature/conflict", "origin") });
    const bad = mkDeps(s.root, "-x", { m: messages("en") });
    const res2 = await runConflictRemedy(bad.d, cand("-x", s.conflictHead), s.mainHead);
    expect(res2).toEqual({ kind: "failed", reason: messages("en").remedyBadBranch("-x") });
  });
});

describe("remedyCommentBody：补救评论正文 / remedyCommentBody: the remedy comment body", () => {
  afterEach(() => setTermLanguage("zh", {}));

  it("第一行是补救标记、原因里的 `<!--` 转义、正文能被 parseRemedyMarkers 读回（验收标准 3）", () => {
    const body = remedyCommentBody(messages(), "abc123", "失败原因，里面有 <!-- sandcastle:pr-accept@sha --> 标记");
    expect(body.split("\n")[0]).toBe(prAcceptRemedyMarker("abc123"));
    // 首行以外的正文不许再有裸的 `<!--`（首行的标记本身必须是裸的，否则 parseRemedyMarkers 读不回）。
    // No raw `<!--` may remain in the body past the first line (the marker on it must stay raw, or parseRemedyMarkers can't read it back).
    expect(body.split("\n").slice(1).join("\n")).not.toContain("<!--");
    expect(body).toContain("&lt;!-- sandcastle:pr-accept@sha -->");
    expect(parseRemedyMarkers([body])).toEqual(["abc123"]);
  });

  it("超长截断（先转义再截断，总长留出平台上限的余量）、标记行不被截掉；不超长不截（验收标准 3）", () => {
    const long = remedyCommentBody(messages(), "abc", `<!-- ${"长".repeat(ACCEPT_PUBLISH_MAX)} -->`);
    expect(long).toContain("已截断");
    expect(long.length).toBeLessThan(65536);
    expect(long.split("\n")[0]).toBe(prAcceptRemedyMarker("abc"));
    expect(remedyCommentBody(messages(), "abc", "短原因")).not.toContain("已截断");
  });

  it("英文文案：说明与截断注记随 en 的 Messages / 终端语言（验收标准 3）", () => {
    setTermLanguage("en", {});
    const body = remedyCommentBody(messages("en"), "sha9", "boom <!-- x");
    expect(body.split("\n")[0]).toBe(prAcceptRemedyMarker("sha9"));
    expect(body).toContain("This PR conflicts with the latest base");
    expect(body).toContain("&lt;!-- x");
    const truncated = remedyCommentBody(messages("en"), "sha9", "z".repeat(ACCEPT_PUBLISH_MAX + 5));
    expect(truncated).toContain("truncated");
    expect(truncated).not.toContain("已截断");
  });

  it("传 secrets 时原因里的已知凭据值先脱敏再进正文，标记行不受影响（验收标准 3）", () => {
    const body = remedyCommentBody(messages(), "abc123", "推送失败：输出里有 ghp_0123456789abcdef", ["ghp_0123456789abcdef"]);
    expect(body).not.toContain("ghp_0123456789abcdef");
    expect(body).toContain("***");
    expect(body.split("\n")[0]).toBe(prAcceptRemedyMarker("abc123"));
  });

  it("URL 的 userinfo（user:pass@）遮成 //***@，脱敏在截断之前——超长正文里的令牌也露不出来（验收标准 3）", () => {
    // 短于 8 字符阈值的值脱敏层不认（pass 不传也能遮），userinfo 整段兜底。
    // A value under the 8-char threshold is invisible to the value layer, so not passing it also masks; the userinfo mask is the backstop.
    const bare = remedyCommentBody(messages(), "abc123", "推送失败：https://x:t0k@ep1.com/repo.git 被拒", []);
    expect(bare).not.toContain("x:t0k@");
    expect(bare).toContain("https://***@ep1.com");
    // 脱敏在截断之前：令牌放在正文开头、总长超过上限——先截断的话令牌会留在正文里。
    // Redaction precedes truncation: the token sits at the front of an over-limit body — truncating first would keep it.
    const token = "ghp_aabbccdd0011";
    const long = remedyCommentBody(messages(), "abc", `${token} ${"长".repeat(ACCEPT_PUBLISH_MAX)}`, [token]);
    expect(long).not.toContain(token);
    expect(long).toContain("已截断");
    expect(long.split("\n")[0]).toBe(prAcceptRemedyMarker("abc"));
  });

  it("REMEDY_DIFF_CMD 是给下一个子议题复审用的 remerge-diff 命令", () => {
    expect(REMEDY_DIFF_CMD).toBe("git show --remerge-diff HEAD");
  });
});

describe("shouldRemedy：这次 conflict 要不要补救 / shouldRemedy: whether to remedy this conflict", () => {
  afterEach(() => setTermLanguage("zh", {}));

  const cand = (remedyTried = false): PrAcceptCandidate => ({
    id: "910",
    branch: "feature/conflict",
    headSha: "abc12345def",
    base: "main",
    body: "",
    closingIssues: [],
    remedyTried,
  });
  const pass = { branchBusy: false, customSandbox: false, isolated: false };

  it("四个条件各挡一条：补救过、分支被占用、provider 是 isolated、自定义沙箱（验收标准 2）", () => {
    setTermLanguage("zh", {});
    expect(shouldRemedy(cand(true), pass)).toEqual({
      ok: false,
      why: "  ↻ PR #910 的 head abc12345 已补救过一次，不再补救（失败评论在请作者自己解决）",
    });
    expect(shouldRemedy(cand(), { ...pass, branchBusy: true })).toEqual({
      ok: false,
      why: "  ↻ PR #910 的分支 feature/conflict 正被别的交付议题占用，本轮不补救",
    });
    expect(shouldRemedy(cand(), { ...pass, isolated: true })).toEqual({
      ok: false,
      why: "  ↻ PR #910 的沙箱 provider 是 isolated（format-patch 同步会丢 merge 提交），不补救（支持 isolated 另开一个议题）",
    });
    // 自定义 sandbox 的挂载由它自己决定，按会话强制 minimal 也不生效，.git 可能可写——不能 fail-open
    expect(shouldRemedy(cand(), { ...pass, customSandbox: true })).toEqual({
      ok: false,
      why: "  ↻ PR #910 用的是自定义沙箱，挂载不由 runPolicy.mounts 决定（.git 可能可写），不补救（见 #761）",
    });
  });

  it("isolated 与 customSandbox 同时为 true 时给 isolated 的文案（isolated 判断在 customSandbox 之前）", () => {
    // isolated provider 只能经 project.sandbox 配、必然同时是 customSandbox：判断不放在 customSandbox 之前，isolated 的文案永远打不出来。
    // An isolated provider can only arrive via project.sandbox and is always a custom sandbox too: without the isolated check ahead of customSandbox's, its message would never print.
    expect(shouldRemedy(cand(), { ...pass, isolated: true, customSandbox: true })).toEqual({
      ok: false,
      why: "  ↻ PR #910 的沙箱 provider 是 isolated（format-patch 同步会丢 merge 提交），不补救（支持 isolated 另开一个议题）",
    });
  });

  it("mountsMode 不再参与：非 minimal 挂载的默认项目也是 ok（验收标准 1）", () => {
    // #761：补救会话按会话强制 minimal 挂载（remedyMountPolicy），没配 minimal 的项目不再因此跳过；
    // options 已删 mountsMode，想重加这道闸会先编译不过。
    // Since #761 the remedy sessions force minimal mounts per session (remedyMountPolicy), so a project without minimal
    // mounts no longer skips for that; options carries no mountsMode left, and re-adding the gate wouldn't compile first.
    expect(shouldRemedy(cand(), pass)).toEqual({ ok: true });
  });

  it("英文文案随终端语言（验收标准 1、2）", () => {
    setTermLanguage("en", {});
    expect(shouldRemedy(cand(true), pass)).toEqual({
      ok: false,
      why: "  ↻ PR #910's head abc12345 has had one remedy attempt; not remedying again (the failure comment asks the author to resolve it)",
    });
    expect(shouldRemedy(cand(), { ...pass, isolated: true })).toEqual({
      ok: false,
      why: "  ↻ PR #910's sandbox provider is isolated (format-patch sync would drop the merge commit); no remedy (supporting isolated is a separate ticket)",
    });
    expect(shouldRemedy(cand(), { ...pass, customSandbox: true })).toEqual({
      ok: false,
      why: "  ↻ PR #910 uses a custom sandbox, whose mounts runPolicy.mounts doesn't decide (.git may be writable); no remedy (see #761)",
    });
    expect(shouldRemedy(cand(), pass)).toEqual({ ok: true });
  });
});

describe("sessionMintsToken：这个会话签不签平台 token / sessionMintsToken: whether this session mints a platform token", () => {
  // #746 评审意见 1：判定必须锁在纯函数里——runAgent 里删掉 noForgeToken 条件（或不再调它）时这里打红。
  // Review item 1 on #746: the decision must be locked in a pure function — deleting the noForgeToken condition in
  // runAgent (or its call to this) turns these red.
  it("补救的两个会话（解冲突 rebase、复审 re-review）不签 token；accept 也不签，其余阶段照签", () => {
    expect(sessionMintsToken("rebase", true)).toBe(false);
    expect(sessionMintsToken("re-review", true)).toBe(false);
    expect(sessionMintsToken("accept", undefined)).toBe(false);
    expect(sessionMintsToken("rebase", false)).toBe(true);
    expect(sessionMintsToken("implement", undefined)).toBe(true);
  });
});

describe("tokenlessCredentials：tokenless 会话的凭据清单 / tokenlessCredentials: the tokenless session's credential list", () => {
  // #746 评审意见 1：清单怎么算（全集 / 本阶段、去平台 token 键）锁在纯函数里——allowedCredentials 绕开它时这里打红。
  // Review item 1 on #746: how the list is computed (full set / per phase, platform token keys dropped) stays locked in
  // a pure function — allowedCredentials bypassing it turns these red.
  const env = { ANTHROPIC_AUTH_TOKEN: "claude-secret", GH_TOKEN: "gh-secret", MY_KEY: "v1" };

  it("没配清单时键取全集，再无条件去掉 forge 的 tokenEnv 键——.env 里的平台 token 不进会话", () => {
    const list = tokenlessCredentials("rebase", { policy: resolveRunPolicy(undefined), universe: ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "MY_KEY"], tokenEnv: "GH_TOKEN", env });
    expect(Object.keys(list).sort()).toEqual(["ANTHROPIC_AUTH_TOKEN", "MY_KEY"]);
    expect(list["MY_KEY"]).toBe("v1");
    expect(list["GH_TOKEN"]).toBeUndefined();
  });

  it("配了清单时只拿本阶段 allow 列的键，tokenEnv 与已知平台 token 键列了也被去掉", () => {
    const policy = resolveRunPolicy({ credentials: { allow: { rebase: ["GH_TOKEN", "MY_KEY", "GITHUB_TOKEN"] } } });
    const list = tokenlessCredentials("rebase", { policy, universe: ["ANTHROPIC_AUTH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "MY_KEY"], tokenEnv: "GH_TOKEN", env });
    // allow 列表交集后只剩这三个键，GH_TOKEN / GITHUB_TOKEN 都被 acceptCredentials 无条件去掉，列表外的
    // ANTHROPIC_AUTH_TOKEN 不回来。
    // After the allow intersection only those three keys remain; GH_TOKEN / GITHUB_TOKEN are both dropped
    // unconditionally by acceptCredentials, and the off-list ANTHROPIC_AUTH_TOKEN never comes back.
    expect(Object.keys(list)).toEqual(["MY_KEY"]);
  });

  it("accept 阶段同一口径：byPhase.accept 的键再去平台 token 键", () => {
    const policy = resolveRunPolicy({ credentials: { allow: { accept: ["GH_TOKEN", "MY_KEY"] } } });
    const list = tokenlessCredentials("accept", { policy, universe: ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "MY_KEY"], tokenEnv: "GH_TOKEN", env });
    expect(Object.keys(list)).toEqual(["MY_KEY"]);
  });
});

describe("remedyPushArgs：宿主机 push 的参数数组 / remedyPushArgs: the host push argv", () => {
  // #746 评审意见 2：hooksPath 置空与不 force 锁在纯函数里——从这里删掉任一项测试就红。
  // Review item 2 on #746: the blanked hooksPath and no-force stay locked in a pure function — removing either here
  // turns the test red.
  it("普通 push、refspec 带全名、前面挂 -c core.hooksPath=/dev/null，没有 force", () => {
    expect(remedyPushArgs("origin", "pr-910")).toEqual(["-c", "core.hooksPath=/dev/null", "push", "origin", "pr-910:pr-910"]);
    expect(remedyPushArgs("origin", "pr-910").some((a) => a.includes("force"))).toBe(false);
  });
});

describe("remedyComment：补救结果要不要评论 / remedyComment: whether the remedy outcome comments", () => {
  afterEach(() => setTermLanguage("zh", {}));

  // #746 评审意见 3：ok / stale / failed 三种结果的判定锁在纯函数里——stale 也评论时这里打红。
  // Review item 3 on #746: the verdict over all three outcomes stays locked in a pure function — commenting on stale
  // too turns this red.
  it("只有 failed 返回正文（走 remedyCommentBody 的标记与脱敏），ok 和 stale 不评论", () => {
    expect(remedyComment(messages(), "abc123", { kind: "ok", headSha: "def456" })).toBeUndefined();
    expect(remedyComment(messages(), "abc123", { kind: "stale" })).toBeUndefined();
    const body = remedyComment(messages(), "abc123", { kind: "failed", reason: "推送失败 ghp_0123456789abcdef" }, ["ghp_0123456789abcdef"]);
    expect(body).toBeDefined();
    expect(body?.split("\n")[0]).toBe(prAcceptRemedyMarker("abc123"));
    expect(body).not.toContain("ghp_0123456789abcdef");
    expect(body).toContain("***");
  });
});
