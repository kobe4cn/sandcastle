// 挂载审计与最小挂载（S04a，#218）：planMounts / writableGitPaths / mountRisks / stageMounts / formatMount 的纯函数行为，
// 以及 provider 侧的 runArgs（/dev/null 不加 :z）和 worktreeGit。真实容器的挂载和越权写失败记录见 PR。
// Mount audit and minimal mounts (S04a, #218): pure behaviour of planMounts / writableGitPaths / mountRisks / stageMounts / formatMount,
// plus the provider side's runArgs (/dev/null without :z) and worktreeGit. Real-container mounts and the failed forbidden writes are recorded in the PR.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { blockingCapabilities, checkCapabilities } from "../src/sandbox/capabilities.ts";
import { formatMount, mountRisks, planMounts, SANDBOX_WORKSPACE, stageMounts, writableGitPaths } from "../src/sandbox/mounts.ts";
import { resolveRunPolicy } from "../src/sandbox/policy.ts";
import { runArgs, worktreeGit } from "../src/sandbox/podman.ts";
import { setTermLanguage } from "../src/term.ts";

const repo = "/h/repo";
const git = "/h/repo/.git";
const wt = "/h/repo/.sandcastle/worktrees/sandcastle-issue-7";
const ticketMounts = [{ hostPath: wt, sandboxPath: SANDBOX_WORKSPACE }, { hostPath: git, sandboxPath: git }];
const ticketCtx = { hostRepoPath: repo, worktreePath: wt, branch: "sandcastle/issue-7", gitWorktreeDir: `${git}/worktrees/sandcastle-issue-7`, exists: () => true };
const prepMounts = [{ hostPath: repo, sandboxPath: SANDBOX_WORKSPACE }, { hostPath: git, sandboxPath: git }];

describe("planMounts", () => {
  it("default 原样保留，只标用途", () => {
    expect(planMounts(ticketMounts, { ...ticketCtx, mode: "default" })).toEqual([
      { hostPath: wt, sandboxPath: SANDBOX_WORKSPACE, readonly: false, kind: "worktree" },
      { hostPath: git, sandboxPath: git, readonly: false, kind: "git-dir" },
    ]);
  });

  it("minimal 下议题的 .git 只读，objects / logs / 分支 ref 目录 / gitdir 叠成可写，worktree 仍可写", () => {
    expect(planMounts(ticketMounts, { ...ticketCtx, mode: "minimal" })).toEqual([
      { hostPath: wt, sandboxPath: SANDBOX_WORKSPACE, readonly: false, kind: "worktree" },
      { hostPath: git, sandboxPath: git, readonly: true, kind: "git-dir" },
      { hostPath: `${git}/objects`, sandboxPath: `${git}/objects`, readonly: false, kind: "git-writable" },
      { hostPath: `${git}/logs`, sandboxPath: `${git}/logs`, readonly: false, kind: "git-writable" },
      { hostPath: `${git}/refs/heads/sandcastle`, sandboxPath: `${git}/refs/heads/sandcastle`, readonly: false, kind: "git-writable" },
      { hostPath: `${git}/worktrees/sandcastle-issue-7`, sandboxPath: `${git}/worktrees/sandcastle-issue-7`, readonly: false, kind: "git-writable" },
    ]);
  });

  it("minimal 下 prep（head 模式）工作目录只读、存在的凭据文件用 /dev/null 盖住，.git 整体只读不叠可写层", () => {
    const exists = (p: string) => p === `${repo}/.sandcastle/.env` || p === `${repo}/.env.local`;
    expect(planMounts(prepMounts, { mode: "minimal", hostRepoPath: repo, worktreePath: repo, exists })).toEqual([
      { hostPath: repo, sandboxPath: SANDBOX_WORKSPACE, readonly: true, kind: "host-checkout" },
      { hostPath: "/dev/null", sandboxPath: `${SANDBOX_WORKSPACE}/.sandcastle/.env`, readonly: true, kind: "credential-mask" },
      { hostPath: "/dev/null", sandboxPath: `${SANDBOX_WORKSPACE}/.env.local`, readonly: true, kind: "credential-mask" },
      { hostPath: git, sandboxPath: git, readonly: true, kind: "git-dir" },
    ]);
  });

  it("minimal 下去掉上游挂在 .git 之下的可写锚点（别的议题的 gitdir 不可写），只读保护保留，本议题 gitdir 只挂一次可写（#359）", () => {
    const upstream = [
      ...ticketMounts,
      { hostPath: `${git}/config`, sandboxPath: `${git}/config`, readonly: true },
      { hostPath: `${git}/worktrees`, sandboxPath: `${git}/worktrees` },
      { hostPath: `${git}/worktrees/sandcastle-issue-7`, sandboxPath: `${git}/worktrees/sandcastle-issue-7` },
      { hostPath: `${git}/worktrees/sandcastle-issue-52`, sandboxPath: `${git}/worktrees/sandcastle-issue-52` },
      { hostPath: `${git}/worktrees/sandcastle-issue-7/config.worktree`, sandboxPath: `${git}/worktrees/sandcastle-issue-7/config.worktree`, readonly: true },
      { hostPath: `${git}/worktrees/sandcastle-issue-52/config.worktree`, sandboxPath: `${git}/worktrees/sandcastle-issue-52/config.worktree`, readonly: true },
    ];
    const planned = planMounts(upstream, { ...ticketCtx, mode: "minimal" });
    const writable = planned.filter((m) => !m.readonly).map((m) => m.sandboxPath);
    expect(writable).toEqual([SANDBOX_WORKSPACE, `${git}/objects`, `${git}/logs`, `${git}/refs/heads/sandcastle`, `${git}/worktrees/sandcastle-issue-7`]);
    expect(planned.filter((m) => m.readonly && m.kind === "other").map((m) => m.sandboxPath)).toEqual([
      `${git}/config`,
      `${git}/worktrees/sandcastle-issue-7/config.worktree`,
      `${git}/worktrees/sandcastle-issue-52/config.worktree`,
    ]);
    // 本议题 gitdir 里的只读保护排在它的可写挂载之后，不会被盖住。 / The read-only protection inside this ticket's gitdir comes after its writable mount, so it isn't covered.
    const paths = planned.map((m) => m.sandboxPath);
    expect(paths.indexOf(`${git}/worktrees/sandcastle-issue-7/config.worktree`)).toBeGreaterThan(paths.indexOf(`${git}/worktrees/sandcastle-issue-7`));
  });

  it("default 下上游锚点原样保留（.git 本来就可写）", () => {
    const anchors = [...ticketMounts, { hostPath: `${git}/worktrees`, sandboxPath: `${git}/worktrees` }];
    expect(planMounts(anchors, { ...ticketCtx, mode: "default" }).map((m) => m.readonly)).toEqual([false, false, false]);
  });

  it("不认识的挂载原样带过去", () => {
    const extra = { hostPath: "/h/cache", sandboxPath: "/cache", readonly: true };
    expect(planMounts([...ticketMounts, extra], { ...ticketCtx, mode: "minimal" }).at(-1)).toEqual({ ...extra, kind: "other" });
  });
});

describe("writableGitPaths", () => {
  it("分支没有斜杠时 ref 目录是 refs/heads 本身", () => {
    expect(writableGitPaths(git, { branch: "feature" })).toEqual([`${git}/objects`, `${git}/logs`, `${git}/refs/heads`]);
  });

  it("没有分支和 gitdir 时只有 objects、logs（提交会失败而不是放宽）", () => {
    expect(writableGitPaths(git, {})).toEqual([`${git}/objects`, `${git}/logs`]);
  });
});

describe("mountRisks", () => {
  it("default 下议题阶段报 .git 可写、prep 再报工作目录可写，都是 high", () => {
    const ticket = mountRisks(planMounts(ticketMounts, { ...ticketCtx, mode: "default" }));
    expect(ticket.map((r) => r.level)).toEqual(["high"]);
    expect(ticket[0].text).toContain(".git");
    const prep = mountRisks(planMounts(prepMounts, { mode: "default", hostRepoPath: repo, worktreePath: repo, exists: () => true }));
    expect(prep.map((r) => r.level)).toEqual(["high", "high"]);
    expect(prep[1].text).toContain(".sandcastle/.env");
  });

  it("minimal 下只剩 low：议题阶段是同 refs 目录的其他分支，prep（head 兼容路径）是没盖住的其他忽略文件，不再带整改项提示（#910）", () => {
    expect(mountRisks(planMounts(ticketMounts, { ...ticketCtx, mode: "minimal" })).map((r) => r.level)).toEqual(["low"]);
    const prep = mountRisks(planMounts(prepMounts, { mode: "minimal", hostRepoPath: repo, worktreePath: repo, exists: () => true }));
    expect(prep.map((r) => r.level)).toEqual(["low"]);
    // 流水线已经改成 prep 挂专用 worktree，这条 head 兼容路径的提示不再写整改项。 / The pipeline already mounts prep's dedicated worktree; the head compat path's note no longer names a remediation.
    expect(prep[0].text).toContain("只盖住了已知的凭据文件");
    expect(prep[0].text).not.toContain("整改项");
    expect(prep[0].text).not.toContain("worktree freshly created");
  });
});

describe("stageMounts", () => {
  it("列出 prep、议题、main 兜底检查三个阶段，路径按流水线命名", () => {
    setTermLanguage("zh", {});
    const stages = stageMounts(repo, "minimal", () => false);
    expect(stages.map((s) => s.stage)).toEqual(["prep", "议题（implement / review / revise / fix / re-review / 门槛 / rebase）", "main 兜底检查"]);
    // prep 挂从 origin/main 建的专用 worktree（#910），和议题阶段一样收窄 .git，不再挂宿主机工作目录。
    // Prep mounts the dedicated worktree created from origin/main (#910), narrowing .git like ticket stages — no longer the host checkout.
    expect(stages[0].mounts[0]).toMatchObject({ hostPath: `${repo}/.sandcastle/worktrees/sandcastle-prep-base`, kind: "worktree" });
    expect(stages[0].mounts).toContainEqual(expect.objectContaining({ hostPath: `${git}/worktrees/sandcastle-prep-base`, readonly: false }));
    expect(stages[0].mounts.some((m) => m.kind === "host-checkout")).toBe(false);
    expect(stages[1].mounts[0]).toMatchObject({ hostPath: `${repo}/.sandcastle/worktrees/sandcastle-issue-<n>`, kind: "worktree" });
    expect(stages[1].mounts).toContainEqual(expect.objectContaining({ hostPath: `${git}/refs/heads/sandcastle`, readonly: false }));
    expect(stages[2].mounts).toContainEqual(expect.objectContaining({ hostPath: `${git}/worktrees/sandcastle-main-check-<sha>` }));
    // worktree 只含已提交内容，exists 全假时 prep 不盖任何文件 / a worktree holds only committed content; with exists always false prep covers nothing
    expect(stages[0].mounts.some((m) => m.kind === "credential-mask")).toBe(false);
  });
});

describe("formatMount", () => {
  it("中英文案", () => {
    const m = { hostPath: git, sandboxPath: git, readonly: true, kind: "git-dir" as const };
    setTermLanguage("zh", {});
    expect(formatMount(m)).toBe(`${git} → ${git}（只读）`);
    setTermLanguage("en", {});
    expect(formatMount({ ...m, readonly: false })).toBe(`${git} → ${git} (rw)`);
    expect(mountRisks(planMounts(ticketMounts, { ...ticketCtx, mode: "default" }))[0].text).toContain("host .git is writable");
    // #910：prep（head 兼容路径）的 low 风险英文不再写 remediation。 / #910: prep's (head compat path) low risk no longer names a remediation in English.
    expect(mountRisks(planMounts(prepMounts, { mode: "minimal", hostRepoPath: repo, worktreePath: repo, exists: () => true }))[0].text).toBe(
      "only known credential files are covered and other git-ignored files stay readable",
    );
    setTermLanguage("zh", {});
  });
});

describe("provider 侧", () => {
  it("runArgs：/dev/null 只加 ro、不加 :z，其余照旧", () => {
    const args = runArgs({
      name: "n", image: "i", workdir: SANDBOX_WORKSPACE, envFile: "/tmp/sandpipe-env-x/env",
      mounts: [{ hostPath: wt, sandboxPath: SANDBOX_WORKSPACE }, { hostPath: git, sandboxPath: git, readonly: true }, { hostPath: "/dev/null", sandboxPath: `${SANDBOX_WORKSPACE}/.env`, readonly: true }],
    });
    const vs = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
    expect(vs).toEqual([`${wt}:${SANDBOX_WORKSPACE}:z`, `${git}:${git}:ro,z`, `/dev/null:${SANDBOX_WORKSPACE}/.env:ro`]);
  });

  it("worktreeGit 读出 gitdir 和分支，读不到时返回空对象", () => {
    const root = mkdtempSync(join(tmpdir(), "s04a-"));
    const gitdir = join(root, "repo.git", "worktrees", "w");
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/sandcastle/issue-7\n");
    mkdirSync(join(root, "w"));
    writeFileSync(join(root, "w", ".git"), `gitdir: ${gitdir}\n`);
    expect(worktreeGit(join(root, "w"))).toEqual({ gitWorktreeDir: gitdir, branch: "sandcastle/issue-7" });
    expect(worktreeGit(join(root, "missing"))).toEqual({});
  });

  it("Podman 上 mounts.mode minimal 算 implemented，enforce 不阻断；自定义 sandbox 算 unverified", () => {
    const policy = resolveRunPolicy({ mode: "enforce", mounts: { mode: "minimal" } });
    const reports = checkCapabilities(policy, { customSandbox: false, agentIdleTimeoutS: 2400 });
    expect(reports).toContainEqual({ key: "mounts.mode", value: "minimal", status: "implemented" });
    expect(blockingCapabilities(policy, reports)).toEqual([]);
    expect(checkCapabilities(policy, { customSandbox: true, agentIdleTimeoutS: 2400 })).toContainEqual({ key: "mounts.mode", value: "minimal", status: "unverified" });
  });
});
