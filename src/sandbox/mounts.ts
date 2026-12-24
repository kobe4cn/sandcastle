// 挂载审计与最小挂载（S04a，#218，ADR 0008）。上游 @ai-hero/sandcastle 0.12 的 bind mount 沙箱每个阶段挂两样东西（2026-11-29 podman inspect 实测）：
// - 工作区：议题的 worktree（implement / review / revise / fix / re-review / 门槛 / rebase、main 兜底检查都在这里）；prep 挂从 origin/main 新建的专用 worktree（#844）；
//   工作区就是宿主机工作目录本身（head 模式）是流水线已不再使用、保留兼容的路径；
// - 宿主仓库的整个 .git，可写、路径与宿主机相同（worktree 的提交要写 objects、refs 和 worktrees/<名字>）。
// 两个风险：.git 可写时 agent 能改 hooks / config（core.hooksPath、core.fsmonitor），宿主机下次跑 git 就在宿主机上执行它的代码，
// 也能改 refs/remotes/origin/main 让宿主机算错改动范围；工作区是宿主机工作目录本身时（head 模式，兼容路径），里面的 .sandcastle/.env（Claude token、GH_TOKEN、通知 webhook……）容器里直接读得到。
// mounts.mode "minimal"（限制模式）收窄：.git 整体只读，只把提交要写的 objects、logs、本议题分支所在的 refs 目录和本 worktree 的 gitdir 叠成可写；
// head 兼容路径下宿主机工作目录整体只读、凭据文件用 /dev/null 盖住。"default"（兼容模式）挂载照旧，只报告风险。
// planMounts 是纯函数：provider（podman.ts）按它生成 -v 参数，doctor 按它列每阶段的访问清单，所以两边与 podman inspect 一致。
//
// Mount audit and minimal mounts (S04a, #218, ADR 0008). Upstream @ai-hero/sandcastle 0.12's bind-mount sandbox mounts two things per stage (podman inspect, 2026-11-29):
// - the workspace: the ticket's worktree (implement / review / revise / fix / re-review / gate / rebase and the main fallback check all live here); prep mounts a dedicated worktree freshly created from origin/main (#844);
//   a workspace that is the host checkout itself (head mode) is the compat path the pipeline no longer uses;
// - the host repo's whole .git, writable, at the same path as on the host (worktree commits write objects, refs and worktrees/<name>).
// Two risks: with .git writable the agent can rewrite hooks / config (core.hooksPath, core.fsmonitor) and the host runs its code the next time it runs git,
// or move refs/remotes/origin/main so the host computes the wrong change range; and when the workspace is the host checkout itself (head mode, compat path), its .sandcastle/.env (Claude token, GH_TOKEN, the notification webhook…) is readable inside the container.
// mounts.mode "minimal" (restricted) narrows this: .git becomes read-only as a whole, with only what commits write — objects, logs, the refs directory holding this ticket's
// branch and this worktree's gitdir — layered back as writable; in the head compat path the host checkout is read-only as a whole and credential files are covered with /dev/null. "default" (compat) keeps today's mounts and only reports the risks.
// planMounts is pure: the provider (podman.ts) builds its -v arguments from it and doctor lists each stage's access from it, so both agree with podman inspect.
import { dirname, join } from "node:path";
import { PREP_BRANCH } from "../prep-base.ts";
import { t } from "../term.ts";

/** 挂载模式：default 照旧（兼容），minimal 收窄（限制）。 / Mount mode: default keeps today's mounts (compat), minimal narrows them (restricted). */
export type MountsMode = "default" | "minimal";

/** 上游传给 provider 的一条挂载。 / One mount as upstream hands it to the provider. */
export interface MountSpec {
  hostPath: string;
  sandboxPath: string;
  readonly?: boolean;
}

/** 挂载的用途，访问清单按它分类。 / What a mount is for; the access list groups by it. */
export type MountKind = "worktree" | "host-checkout" | "git-dir" | "git-writable" | "credential-mask" | "other";

/** 访问清单的一条：实际挂进容器的样子。 / One access-list entry: what actually gets mounted. */
export interface PlannedMount extends MountSpec {
  readonly: boolean;
  kind: MountKind;
}

/**
 * head 兼容路径（prep 挂宿主机工作目录本身）要盖住的凭据文件（相对仓库根；存在才盖）。
 * Credential files covered on the head compat path (prep mounting the host checkout itself) (relative to the repo root; only covered when present).
 */
export const CREDENTIAL_FILES = [".sandcastle/.env", ".env", ".env.local"] as const;

/** planMounts 要的上下文；exists 由调用方注入（provider 查文件系统，doctor 也查，测试用假的）。 / planMounts context; exists is injected (the provider and doctor check the filesystem, tests fake it). */
export interface MountContext {
  mode: MountsMode;
  hostRepoPath: string;
  worktreePath: string;
  /** 本 worktree 检出的分支（议题阶段如 sandcastle/issue-218，prep 是 sandcastle/prep-base）。 / The branch this worktree has checked out (sandcastle/issue-218 for ticket stages, sandcastle/prep-base for prep). */
  branch?: string;
  /** 本 worktree 在宿主 .git 里的 gitdir（.git/worktrees/<名字>）。 / This worktree's gitdir inside the host .git (.git/worktrees/<name>). */
  gitWorktreeDir?: string;
  exists: (path: string) => boolean;
}

/**
 * 按模式给出实际挂载：default 原样（只标用途），minimal 收窄（见文件头）。返回的顺序就是 -v 的顺序，父目录在前、叠上去的子目录在后。
 * The actual mounts for the mode: default unchanged (only classified), minimal narrowed (see the file header). The order is the -v order: parents first, layered children after.
 */
export function planMounts(mounts: readonly MountSpec[], ctx: MountContext): PlannedMount[] {
  const gitDir = join(ctx.hostRepoPath, ".git");
  const headMode = ctx.worktreePath === ctx.hostRepoPath;
  const kindOf = (m: MountSpec): MountKind => {
    if (m.hostPath === ctx.worktreePath) return headMode ? "host-checkout" : "worktree";
    if (m.hostPath === gitDir) return "git-dir";
    return "other";
  };
  const classified = mounts.map((m): PlannedMount => ({ ...m, readonly: m.readonly ?? false, kind: kindOf(m) }));
  if (ctx.mode === "default") return classified;

  const out: PlannedMount[] = [];
  for (const m of classified) {
    if (m.kind === "host-checkout") {
      out.push({ ...m, readonly: true });
      for (const f of CREDENTIAL_FILES) {
        if (ctx.exists(join(ctx.hostRepoPath, f))) out.push({ hostPath: "/dev/null", sandboxPath: join(m.sandboxPath, f), readonly: true, kind: "credential-mask" });
      }
    } else if (m.kind === "git-dir") {
      out.push({ ...m, readonly: true });
      // head 兼容路径不提交，.git 整体只读即可。 / The head compat path doesn't commit; a fully read-only .git is enough.
      if (headMode) continue;
      for (const p of writableGitPaths(gitDir, ctx)) out.push({ hostPath: p, sandboxPath: join(m.sandboxPath, p.slice(gitDir.length)), readonly: false, kind: "git-writable" });
    } else if (!m.readonly && m.hostPath.startsWith(`${gitDir}/`)) {
      // 上游保护 git 控制文件时为叠只读层挂进来的可写锚点（.git/worktrees、.git/worktrees/<各议题>，#359）：.git 已整体只读，
      // 本议题要写的已在上面叠好，其余一律去掉，免得别的议题的 gitdir 可写、或盖住本议题的可写 gitdir。只读的保护挂载照样保留。
      // Writable anchors upstream mounts to layer its read-only git control files (.git/worktrees, .git/worktrees/<each ticket>, #359):
      // .git is already read-only and this ticket's writes are layered above, so the rest are dropped — otherwise other tickets' gitdirs
      // stay writable or this ticket's writable gitdir gets covered. Read-only protections are kept.
      continue;
    } else out.push(m);
  }
  return out;
}

/**
 * worktree 提交要写的 .git 子目录：objects、logs、本议题分支 ref 所在目录（refs/heads/sandcastle 之类）、本 worktree 的 gitdir。
 * 分支没有斜杠时 ref 目录就是 refs/heads 本身（main 等本地分支随之可写，记为残留风险）。
 * The .git subdirectories a worktree commit writes: objects, logs, the directory holding this ticket's branch ref (refs/heads/sandcastle and the like), and this worktree's gitdir.
 * A branch without a slash puts its ref directly in refs/heads (making main and other local branches writable — recorded as a residual risk).
 */
export function writableGitPaths(gitDir: string, ctx: Pick<MountContext, "branch" | "gitWorktreeDir">): string[] {
  const paths = [join(gitDir, "objects"), join(gitDir, "logs")];
  if (ctx.branch) paths.push(dirname(join(gitDir, "refs", "heads", ctx.branch)));
  if (ctx.gitWorktreeDir) paths.push(ctx.gitWorktreeDir);
  return paths;
}

/** 一条残留风险。 / One residual risk. */
export interface MountRisk {
  /** high：能逃出沙箱或拿到凭据；low：只影响同机其他议题（ADR 0008 不防）。 / high: can escape the sandbox or reach credentials; low: only affects other tickets on the machine (not defended by ADR 0008). */
  level: "high" | "low";
  text: string;
}

/**
 * 访问清单的风险：default 下列出现有挂载的两个高风险，minimal 下列出收窄后剩下的低风险。
 * Risks of an access list: under default the two high risks of today's mounts, under minimal what remains after narrowing.
 */
export function mountRisks(planned: readonly PlannedMount[]): MountRisk[] {
  const risks: MountRisk[] = [];
  const git = planned.find((m) => m.kind === "git-dir");
  const checkout = planned.find((m) => m.kind === "host-checkout");
  if (git && !git.readonly) risks.push({ level: "high", text: t("宿主 .git 可写：hooks、config 可被改写，宿主机下次跑 git 时执行；origin/main 等 refs 也能改", "host .git is writable: hooks and config can be rewritten and run the next time the host runs git; refs such as origin/main can be moved too") });
  if (checkout && !checkout.readonly) risks.push({ level: "high", text: t("宿主机工作目录可写挂载，git 忽略的凭据文件（.sandcastle/.env 等）可读", "the host checkout is mounted writable, and git-ignored credential files (.sandcastle/.env and others) are readable") });
  if (git?.readonly && planned.some((m) => m.kind === "git-writable")) {
    risks.push({ level: "low", text: t("objects、logs 和同一 refs 目录下其他议题的分支仍可写（同机跨议题不防，ADR 0008）", "objects, logs and other tickets' branches in the same refs directory stay writable (cross-ticket attacks on one machine aren't defended, ADR 0008)") });
  }
  if (checkout?.readonly) risks.push({ level: "low", text: t("只盖住了已知的凭据文件，git 忽略的其他文件仍可读", "only known credential files are covered and other git-ignored files stay readable") });
  return risks;
}

/**
 * 一条挂载的展示文字：宿主路径 → 容器路径（读写 / 只读），doctor 和 PR 证据共用。
 * One mount as text: host path → container path (rw / ro), shared by doctor and the PR evidence.
 */
export function formatMount(m: PlannedMount): string {
  const access = m.readonly ? t("只读", "ro") : t("读写", "rw");
  return `${m.hostPath} → ${m.sandboxPath}${t(`（${access}）`, ` (${access})`)}`;
}

/** 上游 bind mount 沙箱里工作区的容器路径。 / The workspace's container path in upstream's bind-mount sandbox. */
export const SANDBOX_WORKSPACE = "/home/agent/workspace";

/** 访问清单里的一个阶段：名字和它实际的挂载。 / One stage in the access list: its name and actual mounts. */
export interface StageMounts {
  stage: string;
  mounts: PlannedMount[];
  risks: MountRisk[];
}

/**
 * 每阶段的访问清单（doctor 用）：prep 挂从 origin/main 新建的专用 worktree（分支 sandcastle/prep-base，目录 .sandcastle/worktrees/sandcastle-prep-base）；
 * 议题的各阶段（implement / review / revise / fix / re-review / 门槛 / rebase）共用议题的 worktree；main 兜底检查用自己的 worktree。
 * worktree 路径和分支按流水线的命名（.sandcastle/worktrees/sandcastle-issue-<n>、sandcastle/issue-<n>）给出示例。
 * The per-stage access list (for doctor): prep mounts a dedicated worktree freshly created from origin/main (branch sandcastle/prep-base, directory .sandcastle/worktrees/sandcastle-prep-base);
 * a ticket's stages (implement / review / revise / fix / re-review / gate / rebase) share the ticket's worktree; the main fallback check has its own.
 * Worktree paths and branches follow the pipeline's naming (.sandcastle/worktrees/sandcastle-issue-<n>, sandcastle/issue-<n>) as examples.
 */
export function stageMounts(hostRepoPath: string, mode: MountsMode, exists: (path: string) => boolean): StageMounts[] {
  const gitDir = join(hostRepoPath, ".git");
  const stage = (name: string, worktreePath: string, branch?: string, worktreeName?: string): StageMounts => {
    const mounts = planMounts(
      [{ hostPath: worktreePath, sandboxPath: SANDBOX_WORKSPACE }, { hostPath: gitDir, sandboxPath: gitDir }],
      { mode, hostRepoPath, worktreePath, branch, gitWorktreeDir: worktreeName && join(gitDir, "worktrees", worktreeName), exists },
    );
    return { stage: name, mounts, risks: mountRisks(mounts) };
  };
  return [
    stage("prep", join(hostRepoPath, ".sandcastle", "worktrees", "sandcastle-prep-base"), PREP_BRANCH, "sandcastle-prep-base"),
    stage(t("议题（implement / review / revise / fix / re-review / 门槛 / rebase）", "ticket (implement / review / revise / fix / re-review / gate / rebase)"), join(hostRepoPath, ".sandcastle", "worktrees", "sandcastle-issue-<n>"), "sandcastle/issue-<n>", "sandcastle-issue-<n>"),
    stage(t("main 兜底检查", "main fallback check"), join(hostRepoPath, ".sandcastle", "worktrees", "sandcastle-main-check-<sha>"), "sandcastle/main-check-<sha>", "sandcastle-main-check-<sha>"),
  ];
}
