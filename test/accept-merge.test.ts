// PR 验收的本地临时合并（#707，ADR 0017）：tempMerge 用 test/fixtures.ts 的 nodeRepo() 建真仓库，把
// origin 换成本地 bare（nodeRepo 自带的 origin 是假地址，set-url 换掉后「origin 上没有新 ref」才断言得了），
// 造一个干净分支（只加自己的文件）和一个与 base 冲突的分支（modify/modify），断言 clean 时临时分支的两个
// 父提交（base 在前、head 在后）与合并树、conflict 时列出文件且没有任何 sandcastle/accept-* 分支、远端
// head 不等于给定 headSha 时 stale（含 PR 又推了新提交的场景）、全程 origin 上没有新 ref（不推送），
// dropTempMerge 删掉临时分支。restoreClaudeFromBase（#753，验收会话开会前把 .claude/ 覆盖回 base 版本）先断言
// 命令字符串的引号，再在真仓库里跑 base 有 / 没有 .claude/ 两种情况。
// The local temp merge for PR acceptance (#707, ADR 0017): tempMerge runs against a real repository from
// test/fixtures.ts's nodeRepo(), with origin swapped to a local bare (nodeRepo's own origin is a fake address;
// after set-url "no new refs on origin" becomes assertable). One clean branch (only its own file added) and one
// conflicting with the base (modify/modify) are set up; the tests assert, for clean, the temp branch's two
// parents (base first, head second) and its tree, for conflict, the listed files with no sandcastle/accept-*
// branch left behind, for a remote head differing from the given headSha (including the PR being pushed to
// again), stale, that origin never gains a ref (nothing is pushed) throughout, and that dropTempMerge removes
// the temp branch. restoreClaudeFromBase (#753, overwriting .claude/ back to the base version before the
// acceptance session opens) is asserted on the command string's quoting first, then run against real
// repositories with and without a base .claude/.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dropTempMerge, restoreClaudeFromBase, tempMerge } from "../src/accept-merge.ts";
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

/** 在 root 里跑 git 拿 stdout（trim 后；branch --list 空时得到空串）。 / Run git inside root capturing stdout (trimmed; an empty branch --list yields ""). */
const gitOut = (root: string, ...a: string[]): string => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();

/** 带仓库内身份的提交（测试环境的 git 可能没配 user）。 / Commit with an in-repo identity (the test env's git may have no user configured). */
const commit = (root: string, msg: string): void => git(root, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", msg);

/** tempMerge 的 run 注入：cwd 在仓库里的 execFileSync，非零退出转 { ok: false }（失败路径不读 stdout）。 / The run injection for tempMerge: execFileSync with cwd in the repository; a non-zero exit becomes { ok: false } (no failure path reads stdout). */
const runIn = (root: string) => (cmd: string, args: string[]): { ok: boolean; stdout: string } => {
  try {
    return { ok: true, stdout: execFileSync(cmd, args, { cwd: root, encoding: "utf8" }) };
  } catch {
    return { ok: false, stdout: "" };
  }
};

/** origin 里全部 ref 的快照（名字 + sha），断言「不推送」用。 / A snapshot of every ref in origin (name + sha), for asserting "nothing is pushed". */
const originRefs = (origin: string): string => execFileSync("git", ["-C", origin, "for-each-ref", "--format=%(refname) %(objectname)"], { encoding: "utf8" }).trim();

/**
 * 建带本地 bare origin 的仓库：main 上有 accept-conflict.txt（"base"）；feature/clean 从那里分出、只加
 * accept-clean.txt；feature/conflict 把 accept-conflict.txt 改成 "branch"、main 也把它改成 "main"，造
 * modify/modify 冲突。全部推上 origin。
 * Sets up a repository with a local bare origin: main carries accept-conflict.txt ("base"); feature/clean
 * branches from there and only adds accept-clean.txt; feature/conflict changes accept-conflict.txt to "branch"
 * while main also changes it to "main", a modify/modify conflict. Everything is pushed to origin.
 */
const setup = (): { root: string; origin: string; cleanHead: string; conflictHead: string; mainHead: string } => {
  const root = nodeRepo();
  const origin = mkdtempSync(join(tmpdir(), "sandpipe-accept-origin-"));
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

describe("tempMerge：本地临时合并 / tempMerge: the local temp merge", () => {
  it("干净的 PR：临时分支指向合并提交，父提交 base 在前、head 在后，树与 merge-tree 一致（验收标准 1）", () => {
    const s = setup();
    const refsBefore = originRefs(s.origin);
    const res = tempMerge({ run: runIn(s.root) }, { remote: "origin", base: "main", branch: "feature/clean", headSha: s.cleanHead, id: "901" });
    if (res.kind !== "clean") throw new Error(`expected clean, got ${res.kind}`);
    const branch = `sandcastle/accept-901-${s.cleanHead.slice(0, 8)}`;
    expect(res.branch).toBe(branch);
    expect(res.sha).toBe(gitOut(s.root, "rev-parse", branch));
    // 父提交顺序：^1 是远端 base 的 head、^2 是 PR 的 head。
    // Parent order: ^1 is the remote base's head, ^2 the PR's head.
    expect(gitOut(s.root, "rev-parse", `${branch}^1`)).toBe(s.mainHead);
    expect(gitOut(s.root, "rev-parse", `${branch}^2`)).toBe(s.cleanHead);
    const tree = gitOut(s.root, "merge-tree", "--write-tree", "origin/main", "feature/clean").split("\n")[0];
    expect(gitOut(s.root, "rev-parse", `${branch}^{tree}`)).toBe(tree);
    // 不推送：origin 的 ref 前后一字不差。
    // Nothing pushed: origin's refs are identical before and after.
    expect(originRefs(s.origin)).toBe(refsBefore);
  });

  it("与 base 冲突：列出冲突文件、不建任何临时分支、origin 不变（验收标准 1）", () => {
    const s = setup();
    const refsBefore = originRefs(s.origin);
    const res = tempMerge({ run: runIn(s.root) }, { remote: "origin", base: "main", branch: "feature/conflict", headSha: s.conflictHead, id: "902" });
    // baseSha 一起带回：main 用 id@headSha@baseSha 做本次运行的挡板键（base 或 head 变了才重试）。
    // baseSha comes back too: main uses id@headSha@baseSha as this run's blocking key (retried only when base or head changed).
    expect(res).toEqual({ kind: "conflict", files: ["accept-conflict.txt"], baseSha: s.mainHead });
    expect(gitOut(s.root, "branch", "--list", "sandcastle/accept-*")).toBe("");
    expect(originRefs(s.origin)).toBe(refsBefore);
  });

  it("远端 head 不等于给定 headSha：stale、不建分支（验收标准 1）", () => {
    const s = setup();
    const res = tempMerge({ run: runIn(s.root) }, { remote: "origin", base: "main", branch: "feature/clean", headSha: "0".repeat(40), id: "903" });
    expect(res).toEqual({ kind: "stale", baseSha: "" });
    expect(gitOut(s.root, "branch", "--list", "sandcastle/accept-*")).toBe("");
  });

  it("PR 在给定 headSha 之后又推了：stale（验的会必须是看到的会）（验收标准 1）", () => {
    const s = setup();
    git(s.root, "checkout", "-q", "feature/clean");
    writeFileSync(join(s.root, "accept-clean.txt"), "clean2\n");
    git(s.root, "add", "accept-clean.txt");
    commit(s.root, "再推一版");
    git(s.root, "push", "-q", "origin", "feature/clean");
    const res = tempMerge({ run: runIn(s.root) }, { remote: "origin", base: "main", branch: "feature/clean", headSha: s.cleanHead, id: "904" });
    expect(res).toEqual({ kind: "stale", baseSha: "" });
    expect(gitOut(s.root, "branch", "--list", "sandcastle/accept-*")).toBe("");
  });

  it("并发 fetch 在 fetch base 与读 base 之间覆盖 FETCH_HEAD：base 仍是 origin 上 main 的 head（review #707）", () => {
    const s = setup();
    const run = runIn(s.root);
    let pending = false;
    // 拦到 fetch origin main 之后、下一条 rev-parse 之前，插一次别的分支的 fetch（模拟 main.ts 别的工作流）。
    // After fetch origin main and before the next rev-parse, slip in another branch's fetch (as main.ts's other workflows would).
    const racy = (cmd: string, args: string[]): { ok: boolean; stdout: string } => {
      if (pending && cmd === "git" && args[0] === "rev-parse") {
        pending = false;
        git(s.root, "fetch", "-q", "origin", "feature/conflict");
      }
      const r = run(cmd, args);
      if (cmd === "git" && args.join(" ") === "fetch origin main") pending = true;
      return r;
    };
    const res = tempMerge({ run: racy }, { remote: "origin", base: "main", branch: "feature/clean", headSha: s.cleanHead, id: "906" });
    if (res.kind !== "clean") throw new Error(`expected clean, got ${res.kind}`);
    expect(gitOut(s.root, "rev-parse", `${res.branch}^1`)).toBe(gitOut(s.origin, "rev-parse", "main"));
  });

  it("base 已解析后才失败的 stale（merge-tree 跑不下来）：带回解析到的 baseSha（review #708：挡板键要它）", () => {
    const s = setup();
    const run = runIn(s.root);
    // head 和 base 都核对过了、probe 本身跑不下来：这时 base 是已知的，stale 要把它带回给挡板键。
    // Both head and base verified, the probe itself fails to run: the base is known here and stale carries it back for the blocking key.
    const probeDown = (cmd: string, args: string[]): { ok: boolean; stdout: string } =>
      cmd === "sh" ? { ok: false, stdout: "" } : run(cmd, args);
    const res = tempMerge({ run: probeDown }, { remote: "origin", base: "main", branch: "feature/clean", headSha: s.cleanHead, id: "907" });
    expect(res).toEqual({ kind: "stale", baseSha: s.mainHead });
  });

  it("dropTempMerge 删掉临时分支（验收标准 1）", () => {
    const s = setup();
    const res = tempMerge({ run: runIn(s.root) }, { remote: "origin", base: "main", branch: "feature/clean", headSha: s.cleanHead, id: "905" });
    if (res.kind !== "clean") throw new Error(`expected clean, got ${res.kind}`);
    dropTempMerge({ run: runIn(s.root) }, res.branch);
    expect(gitOut(s.root, "branch", "--list", res.branch)).toBe("");
  });
});

/**
 * 建带 .claude/ 分歧的仓库：main 上有 .claude/agents/a.md（withClaude 时内容 base，否则没有 .claude），
 * feature/pr 上改成 PR 的版本（withClaude 为假时是 PR 新增整个目录）。仓库停在 feature/pr，restoreClaudeFromBase
 * 就在工作区上跑（和验收沙箱的 worktree 同款）。
 * Builds a repository with a .claude/ divergence: main carries .claude/agents/a.md (withClaude: base content,
 * otherwise no .claude at all), feature/pr rewrites it to the PR's version (a whole new directory when withClaude
 * is false). The repo is left on feature/pr so restoreClaudeFromBase runs on the working tree, like the acceptance
 * sandbox's worktree.
 */
const claudeRepo = (withClaude: boolean): { root: string; baseSha: string } => {
  const root = nodeRepo();
  dirs.push(root);
  if (withClaude) {
    mkdirSync(join(root, ".claude", "agents"), { recursive: true });
    writeFileSync(join(root, ".claude", "agents", "a.md"), "base 版本\n");
    git(root, "add", ".claude");
    commit(root, "base 的 .claude");
  }
  git(root, "checkout", "-q", "-b", "feature/pr");
  mkdirSync(join(root, ".claude", "agents"), { recursive: true });
  writeFileSync(join(root, ".claude", "agents", "a.md"), withClaude ? "PR 改过的版本\n" : "PR 新增的版本\n");
  git(root, "add", ".claude");
  commit(root, withClaude ? "PR 改 .claude" : "PR 新增 .claude");
  return { root, baseSha: gitOut(root, "rev-parse", "main") };
};

describe("restoreClaudeFromBase：会话前把 .claude/ 覆盖回 base 的版本（#753）", () => {
  it("命令字符串：rm 在前，baseRef 经 shellQuote 带引号，cat-file 判断通过才 checkout（验收标准 1）", () => {
    const cmd = restoreClaudeFromBase("abc123^1");
    expect(cmd).toContain("rm -rf .claude");
    expect(cmd).toContain("git cat-file -e 'abc123^1':.claude");
    expect(cmd).toContain("git checkout 'abc123^1' -- .claude");
    // baseRef 里的单引号要被转义成 '\''，注入文本留在引号对里跑不出来 / Single quotes in baseRef must be escaped to '\'': the injected text stays inside the quoting
    const evil = restoreClaudeFromBase("x'; rm -rf ~; echo '");
    expect(evil).toContain("'x'\\''; rm -rf ~; echo '\\'''");
  });

  it("真仓库：base 有 .claude/ 时跑完等于 base 的版本（PR 改过的内容被换掉），退出码 0（验收标准 3）", () => {
    const { root, baseSha } = claudeRepo(true);
    // execFileSync 非零退出会抛：不抛即退出码 0。 / execFileSync throws on a non-zero exit: not throwing means exit 0.
    execFileSync("sh", ["-c", restoreClaudeFromBase(baseSha)], { cwd: root, stdio: "ignore" });
    expect(readFileSync(join(root, ".claude", "agents", "a.md"), "utf8")).toBe("base 版本\n");
  });

  it("真仓库：base 没有 .claude/ 时目录被删掉、退出码 0（不当失败，验收标准 1）", () => {
    const { root, baseSha } = claudeRepo(false);
    execFileSync("sh", ["-c", restoreClaudeFromBase(baseSha)], { cwd: root, stdio: "ignore" });
    expect(existsSync(join(root, ".claude"))).toBe(false);
  });
});
