// promote（#586、ADR 0016）：为集成分支对 baseBranch 开 PR——只开不合、不打任何标签，合并永远由人决定。
// git 部分照 test/ticket-branch.test.ts 用本地 bare 远端 + clone 跑真 git（work 扮演宿主机仓库、当前目录）；
// forge 照 test/merge-checks.test.ts 的 fakeForge 用记录调用的假实现；每条用例都断言 mergePr / addLabel 没被调。
// promote（#586, ADR 0016）: promote opens a PR from an integration branch to baseBranch — opened only, never merged,
// never labelled; merging always stays with a human. Git runs for real against a local bare remote + clone (as in
// test/ticket-branch.test.ts, with `work` playing the host repo and current directory); the forge is a call-recording
// fake (as test/merge-checks.test.ts's fakeForge); every case asserts mergePr / addLabel were never called.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Forge } from "../src/forge.ts";
import { messages } from "../src/i18n.ts";
import type { Project } from "../src/profile.ts";
import { promote, promoteBody, ticketRefs } from "../src/promote.ts";
import { setTermLanguage } from "../src/term.ts";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
const commitMsg = (cwd: string, file: string, msg: string) => {
  writeFileSync(join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", msg);
};

let root: string;
let work: string;
const startCwd = process.cwd();
const B = "feat/team-a";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "promote-"));
  const bare = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  work = join(root, "work");
  git(root, "clone", "-q", bare, work);
  commitMsg(work, "a", "init");
  git(work, "push", "-q", "origin", "main");
  process.chdir(work);
  setTermLanguage("zh", {});
});

afterEach(() => {
  process.chdir(startCwd);
  rmSync(root, { recursive: true, force: true });
  process.exitCode = undefined;
});

/** 集成分支：从 origin/main 切出、两条带议题号的提交、推回远端（work 回到 main）。 / An integration branch: cut from origin/main, two commits carrying ticket refs, pushed back (work returns to main). */
const integration = () => {
  git(work, "checkout", "-qb", B, "origin/main");
  commitMsg(work, "f1", "实现 A（#12）");
  commitMsg(work, "f2", "实现 B（#13、顺带 #99）");
  git(work, "push", "-q", "origin", B);
  git(work, "checkout", "-q", "main");
};

/** 假项目配置：promote 只读 language / remote / baseBranch（forge 走注入）。 / A fake project config: promote reads only language / remote / baseBranch (the forge comes injected). */
const fakeLoad = (p: Partial<Pick<Project, "language" | "remote" | "baseBranch">>) =>
  async () => ({ language: "zh", remote: "origin", baseBranch: "main", ...p }) as unknown as Project;

type Setup = {
  merged?: Record<string, string | undefined>;
  open?: Record<string, string | undefined>;
  prs?: Record<string, { base?: string }>;
  issues?: Record<string, { title: string; body: string }>;
};

/** 记录写调用的假 forge：mergePr / addLabel 也记录——用例断言它们从不被调（本议题红线）。 / A fake forge recording write calls: mergePr / addLabel are recorded too — cases assert they are never called (this ticket's red line). */
function fakeForge(setup: Setup = {}) {
  const calls = {
    createPr: [] as { base: string; head: string; title: string; body: string }[],
    editPrBody: [] as [string, string][],
    mergePr: [] as unknown[][],
    addLabel: [] as unknown[][],
  };
  return {
    calls,
    findPr(branch: string, state: "open" | "merged") {
      return state === "merged" ? setup.merged?.[branch] : setup.open?.[branch];
    },
    viewPr(ref: string) {
      const pr = setup.prs?.[ref];
      return pr === undefined ? null : { id: ref, open: true, branch: ref, fromFork: false, reviews: [], comments: [], lastCommitAt: "", base: pr.base };
    },
    issue(id: string) {
      const it = setup.issues?.[id];
      if (it === undefined) throw new Error(`no such issue ${id}`);
      return it;
    },
    createPr(pr: { base: string; head: string; title: string; body: string }) {
      calls.createPr.push(pr);
      return "901";
    },
    editPrBody(id: string, body: string) {
      calls.editPrBody.push([id, body]);
    },
    mergePr(...a: unknown[]) {
      calls.mergePr.push(a);
    },
    addLabel(...a: unknown[]) {
      calls.addLabel.push(a);
    },
  } as unknown as Forge & { calls: typeof calls };
}

/** 三条红线断言：没合并、没打标签、（错误路径下）没写 PR。 / The three red-line assertions: no merge, no label, and (on error paths) no PR write. */
const noWrites = (forge: ReturnType<typeof fakeForge>, errorPath = false) => {
  expect(forge.calls.mergePr).toEqual([]);
  expect(forge.calls.addLabel).toEqual([]);
  if (errorPath) {
    expect(forge.calls.createPr).toEqual([]);
    expect(forge.calls.editPrBody).toEqual([]);
  }
};

// ---- 纯函数 ---- / ---- Pure functions ----

describe("ticketRefs", () => {
  it("从提交信息里抽 #n 候选议题号、去重、按首次出现排序", () => {
    const log = "修复 A（closes #12）\n\n正文提到 #13 和 #12\n实现 B（#13）\n";
    expect(ticketRefs(log)).toEqual(["12", "13"]);
  });

  it("没有 #n 时返回空数组", () => {
    expect(ticketRefs("普通提交\n另一条\n")).toEqual([]);
  });
});

describe("promoteBody", () => {
  const m = messages("zh");
  const tickets = [
    { id: "12", title: "议题十二", pr: "34" },
    { id: "13", title: "议题十三", pr: "35" },
  ];

  it("正文有小节标题、议题行（议题号、标题、各自的 PR）和相对 baseBranch 的提交数", () => {
    const body = promoteBody(tickets, 3, "main", m);
    expect(body).toContain("## 本分支合入的议题");
    expect(body).toContain("- #12 议题十二（PR #34）");
    expect(body).toContain("- #13 议题十三（PR #35）");
    expect(body).toContain("`main`");
    expect(body).toContain("3");
  });

  it("正文只写 #n，不写 Closes #n（这些议题已由 Sandcastle 关掉）", () => {
    expect(promoteBody(tickets, 2, "main", m)).not.toMatch(/closes/i);
  });

  it("没识别到议题时写明，提交数仍在", () => {
    const body = promoteBody([], 2, "main", m);
    expect(body).toContain("没识别到");
    expect(body).toContain("2");
  });
});

// ---- 编排 ---- / ---- Orchestration ----

describe("promote", () => {
  it("首次：开 PR，base 是 baseBranch、head 是集成分支，正文含核实过的议题列表与提交数（AC1）", async () => {
    integration();
    const forge = fakeForge({
      // #14 的已合并 PR base 是 main：不是从这个集成分支合进来的，不算；#99 没有 merged PR，也不算。
      // #14's merged PR has base main: not merged in from this integration branch, so it doesn't count; #99 has no merged PR either.
      merged: { "sandcastle/issue-12": "34", "sandcastle/issue-13": "35", "sandcastle/issue-14": "36" },
      prs: { "34": { base: B }, "35": { base: B }, "36": { base: "main" } },
      issues: {
        "12": { title: "议题十二", body: "" },
        "13": { title: "议题十三", body: "" },
        "14": { title: "议题十四", body: "" },
      },
    });
    const r = await promote([B], { forge, loadProject: fakeLoad({}) });
    expect(r).toEqual({ ok: true, pr: "901", updated: false });
    expect(forge.calls.createPr).toHaveLength(1);
    expect(forge.calls.createPr[0].base).toBe("main");
    expect(forge.calls.createPr[0].head).toBe(B);
    expect(forge.calls.createPr[0].title).toContain(B);
    expect(forge.calls.createPr[0].body).toContain("- #12 议题十二（PR #34）");
    expect(forge.calls.createPr[0].body).toContain("- #13 议题十三（PR #35）");
    expect(forge.calls.createPr[0].body).toContain("2");
    expect(forge.calls.createPr[0].body).not.toContain("#14");
    expect(forge.calls.editPrBody).toEqual([]);
    noWrites(forge);
  });

  // #1400：集成分支会攒很多长提交正文，读提交列表的 git log 会超过 shell.ts 默认的 1 MiB 输出上限。
  // #1400: an integration branch accumulates many long commit bodies, and the git log reading the commit list can exceed shell.ts's default 1 MiB output cap.
  it("集成分支的提交正文合计超过 1 MiB：读提交列表不撞 1 MiB 上限，照常开 PR", async () => {
    // 三条各约 400 KB 的提交（正文写进文件、`-F` 提交）加一条带议题号的提交，推回远端。
    // Three commits of about 400 KB each (body via a file with `-F`) plus one carrying ticket refs, pushed back.
    git(work, "checkout", "-qb", B, "origin/main");
    const bodyFile = join(root, "body.txt");
    for (let n = 1; n <= 3; n++) {
      writeFileSync(bodyFile, `长提交 ${n}\n\n${`${"x".repeat(99)}\n`.repeat(4100)}`, "utf8");
      git(work, "commit", "-q", "--allow-empty", "-F", bodyFile);
    }
    commitMsg(work, "f1", "实现 A（#12）");
    git(work, "push", "-q", "origin", B);
    git(work, "checkout", "-q", "main");
    // 夹具前提：promote 要读的这段 git log 不设上限读出来确实超过 1 MiB。
    // Fixture precondition: read without a cap, the git log promote reads really is over 1 MiB.
    const raw = execFileSync("git", ["log", "--format=%s%n%b", `origin/main..origin/${B}`], { cwd: work, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    expect(Buffer.byteLength(raw)).toBeGreaterThan(1024 * 1024);
    const forge = fakeForge({ merged: { "sandcastle/issue-12": "34" }, prs: { "34": { base: B } }, issues: { "12": { title: "议题十二", body: "" } } });
    const r = await promote([B], { forge, loadProject: fakeLoad({}) });
    expect(r).toEqual({ ok: true, pr: "901", updated: false });
    expect(forge.calls.createPr[0].body).toContain("- #12 议题十二（PR #34）");
    noWrites(forge);
  }, 30_000);

  it("已有同一分支的 open PR（base 是 baseBranch）：只更新正文，不新开（AC1）", async () => {
    integration();
    const forge = fakeForge({
      merged: { "sandcastle/issue-12": "34" },
      prs: { "34": { base: B }, "901": { base: "main" } },
      issues: { "12": { title: "议题十二", body: "" } },
      open: { [B]: "901" },
    });
    const r = await promote([B], { forge, loadProject: fakeLoad({}) });
    expect(r).toEqual({ ok: true, pr: "901", updated: true });
    expect(forge.calls.createPr).toEqual([]);
    expect(forge.calls.editPrBody).toHaveLength(1);
    expect(forge.calls.editPrBody[0]).toEqual(["901", expect.stringContaining("- #12 议题十二（PR #34）")]);
    noWrites(forge);
  });

  it("已有 open PR 但 base 不是 baseBranch：报错、不动它（AC1）", async () => {
    integration();
    const forge = fakeForge({ open: { [B]: "901" }, prs: { "901": { base: "other" } } });
    const r = await promote([B], { forge, loadProject: fakeLoad({}) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("901");
    noWrites(forge, true);
  });

  it("英文项目：PR 标题与正文都是英文（AC1）", async () => {
    integration();
    const forge = fakeForge({
      merged: { "sandcastle/issue-12": "34" },
      prs: { "34": { base: B } },
      issues: { "12": { title: "Ticket twelve", body: "" } },
    });
    const r = await promote([B], { forge, loadProject: fakeLoad({ language: "en" }) });
    expect(r.ok).toBe(true);
    const pr = forge.calls.createPr[0];
    expect(pr.title).toContain("Merge integration branch");
    expect(pr.body).toContain("Tickets merged into this branch");
    expect(pr.body).toContain("- #12 Ticket twelve (PR #34)");
    expect(pr.body).not.toMatch(/[一-鿿]/);
    noWrites(forge);
  });

  it("分支就是 baseBranch：清楚报错、退出码 1、不碰 forge（AC2）", async () => {
    const forge = fakeForge();
    const r = await promote(["main"], { forge, loadProject: fakeLoad({}) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("baseBranch");
    expect(process.exitCode).toBe(1);
    noWrites(forge, true);
  });

  it("分支不存在：清楚报错、退出码 1、不碰 forge（AC2）", async () => {
    const forge = fakeForge();
    const r = await promote(["nope"], { forge, loadProject: fakeLoad({}) });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("nope");
      expect(r.error).toContain("不存在");
    }
    expect(process.exitCode).toBe(1);
    noWrites(forge, true);
  });

  it("相对 baseBranch 没有新提交：清楚报错、退出码 1、不碰 forge（AC2）", async () => {
    git(work, "branch", "same", "origin/main");
    git(work, "push", "-q", "origin", "same");
    const forge = fakeForge();
    const r = await promote(["same"], { forge, loadProject: fakeLoad({}) });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("same");
      expect(r.error).toContain("没有新提交");
    }
    expect(process.exitCode).toBe(1);
    noWrites(forge, true);
  });

  it("没给分支参数：报错、退出码 1（照 ops 的用法提示）", async () => {
    const forge = fakeForge();
    const r = await promote([], { forge, loadProject: fakeLoad({}) });
    expect(r.ok).toBe(false);
    expect(process.exitCode).toBe(1);
    noWrites(forge, true);
  });
});
