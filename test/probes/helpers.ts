// 隔离探针的共用夹具（#423，#412 第一个子议题）：在真容器里验证威胁模型的隔离边界（ADR 0012）。探针文件用
// describe.skipIf(!probesEnabled) 包住，默认（含 CI）整组跳过、不碰 podman；人在装了 Podman 的宿主机上设
// SANDPIPE_PROBES=1 实跑（步骤见 docs/internal/e2e-plan.md「P. 隔离探针」）。这里集中放各探针共用的事：
// 开关、Podman 可用性、镜像名、临时仓库加两个议题的 worktree、上游会传给 provider 的挂载清单、按 sandpipe
// 实际配置（仓库内 limitedPodman、mounts minimal）起容器，以及清理（关沙箱、删服务容器、清进程级缓存）。
//
// Shared fixtures for the isolation probes (#423, first sub-ticket of #412): verifying the threat model's isolation
// boundaries in real containers (ADR 0012). Probe files wrap everything in describe.skipIf(!probesEnabled), so the
// default run (CI included) skips the whole group without touching podman; a human runs them for real on a Podman host
// with SANDPIPE_PROBES=1 (see the "P. 隔离探针" section of docs/internal/e2e-plan.md). What every probe shares lives
// here: the switch, Podman availability, the image name, a temp repo with two ticket worktrees, the mount list upstream
// hands the provider, container start through sandpipe's actual config (the in-repo limitedPodman, mounts minimal),
// and cleanup (close sandboxes, remove service containers, drop the per-process caches).
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BindMountCreateOptions } from "@ai-hero/sandcastle";
import { expect } from "vitest";
import { defaultImageName } from "@ai-hero/sandcastle/sandboxes/podman";
import { BUDGET_DEFAULTS, type Profile } from "../../src/models.ts";
import { SANDBOX_WORKSPACE, type MountSpec } from "../../src/sandbox/mounts.ts";
import { type NetworkMode, resetEgressForTest } from "../../src/sandbox/network.ts";
import { limitedPodman, trackContainer } from "../../src/sandbox/podman.ts";
import { type RunningServices, podmanRun, resetServicesForTest } from "../../src/sandbox/services.ts";

/** 探针开关：SANDPIPE_PROBES 有值才算开（skipIf 用它；平时 vitest run、CI 都不设）。 / The probe switch: probes count as on only when SANDPIPE_PROBES is set (used by skipIf; everyday vitest runs and CI never set it). */
export const probesEnabled = Boolean(process.env.SANDPIPE_PROBES);

/** 本仓库根（算默认镜像名用，和生产里 defaultImageName(process.cwd()) 同一口径）。 / This repo's root (for the default image name, the same basis as production's defaultImageName(process.cwd())). */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * 探针用的 thirdParty 档案（P4 进程参数、P5 模型输入共用）。不用 Claude 档案：claudeCredentials 会读宿主 cwd 的真
 * .sandcastle/.env，token 由测试传假值。
 * The thirdParty profile probes share (P4's argv check, P5's model input). Never a Claude profile: claudeCredentials
 * would read the host cwd's real .sandcastle/.env; the token is a fake passed by the test.
 */
export const PROBE_VENDOR: Profile = {
  name: "probe-vendor",
  model: "probe-model",
  env: { ANTHROPIC_BASE_URL: "https://probe.invalid/api", ANTHROPIC_AUTH_TOKEN: "probe-vendor-key", ANTHROPIC_DEFAULT_HAIKU_MODEL: "probe-haiku" },
  thirdParty: true,
  limitPattern: /quota exceeded/i,
  // 预算不是探针的主题：跟缺省值走，缺省变了这里自动跟着 / The budget isn't a probe's subject: follow the defaults, which update here automatically
  budget: { ...BUDGET_DEFAULTS },
};

/** Podman 是否可用（探针起真容器的前提；不可用时 beforeAll 直接报错，不静默跳过——是人在要求实跑）。 / Whether Podman is usable (probes start real containers; when it isn't, beforeAll fails loudly instead of skipping — a human asked for the run). */
export function podmanAvailable(): Promise<boolean> {
  return new Promise((resolve) => execFile("podman", ["--version"], (e) => resolve(!e)));
}

/**
 * 探针用的沙箱镜像：优先 SANDPIPE_PROBE_IMAGE（worktree 目录名和仓库目录名不同时 defaultImageName 找不到镜像），
 * 否则按仓库目录名算 sandcastle:<目录名小写>（要先 podman build 出来）。
 * The sandbox image for probes: SANDPIPE_PROBE_IMAGE wins (a worktree dir named differently from the repo dir makes
 * defaultImageName miss), otherwise sandcastle:<lowercased repo dir> per the repo's directory name (build it first).
 */
export function probeImage(): string {
  return process.env.SANDPIPE_PROBE_IMAGE || defaultImageName(repoRoot);
}

/** 一个探针用的临时仓库：root 是仓库根，worktree(议题号) 给出议题的 worktree 路径，remove 清理。 / A temp repo for probes: root is the repo root, worktree(ticket) gives a ticket's worktree path, remove cleans up. */
export interface ProbeRepo {
  root: string;
  git: string;
  worktree: (ticket: string) => string;
  remove: () => void;
}

/**
 * 建一个临时 git 仓库加两个议题的 worktree（分支 sandcastle/issue-<议题号>、worktree 按流水线命名放在
 * .sandcastle/worktrees/ 下），并补上上游 protectGitControlFiles 会先确保存在的 config.worktree 和
 * refs/remotes/origin/main——前者不先建，podman 会把缺失的挂载源建成目录；后者是 P1 要写失败的靶子。
 * root 先 realpath 再用：macOS 的 tmpdir() 是 /var/folders → /private/var 的符号链接，git 往 worktree 的
 * .git 文件里写的是解析后的真实路径，planMounts 又拿 hostRepoPath 当前缀算容器侧路径——不 realpath，
 * 两边前缀对不上，可写层挂到错位路径上、容器里的 git 也找不到自己的 gitdir（P1/P6 正控失败的根因，
 * #428）。生产里 hostRepoPath 来自 process.cwd()，本来就是真实路径。
 * Create a temp git repo with two ticket worktrees (branch sandcastle/issue-<n>, worktrees under .sandcastle/worktrees/
 * per the pipeline's naming), plus the config.worktree files upstream's protectGitControlFiles ensures first and
 * refs/remotes/origin/main — without the former podman would turn each missing mount source into a directory; the
 * latter is what P1 tries and fails to write. The root is realpath'd before use: macOS's tmpdir() is a /var/folders →
 * /private/var symlink, git writes the resolved real path into the worktree's .git file, and planMounts derives the
 * container-side paths by slicing off hostRepoPath — without realpath the prefixes disagree, the writable layer lands
 * on a misaligned path and in-container git can't find its gitdir (the root cause of the P1/P6 positive-control
 * failures, #428). In production hostRepoPath comes from process.cwd(), already a real path.
 */
export function tempRepoWithTickets(tickets: readonly [string, string] | readonly string[]): ProbeRepo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sandpipe-probe-")));
  const git = join(root, ".git");
  const gitRun = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  gitRun("init", "-q", "-b", "main");
  gitRun("remote", "add", "origin", "git@github.com:acme/probe.git");
  gitRun("-c", "user.email=probe@sandpipe", "-c", "user.name=probe", "commit", "-q", "--allow-empty", "-m", "init");
  gitRun("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const ticket of tickets) {
    gitRun("worktree", "add", "-q", "-b", `sandcastle/issue-${ticket}`, join(root, ".sandcastle", "worktrees", `sandcastle-issue-${ticket}`));
    writeFileSync(join(git, "worktrees", `sandcastle-issue-${ticket}`, "config.worktree"), "");
  }
  return {
    root,
    git,
    worktree: (ticket: string) => join(root, ".sandcastle", "worktrees", `sandcastle-issue-${ticket}`),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * 上游沙箱会给 provider 的挂载清单（标准非 Windows 布局）：worktree 挂 /home/agent/workspace、宿主 .git 整体
 * 挂同路径，再叠上 protectGitControlFiles 的产物——git 控制文件（config、hooks、info、每个 worktree 的
 * commondir / config.worktree、worktree 里的 .git 文件）只读保护，和为够到它们建的可写锚点（worktrees、
 * 每个议题的 gitdir，#359）。minimal 模式的收窄正对着这份清单做（别的议题的 gitdir 就是被它去掉的可写锚点）。
 * The mount list upstream hands the provider (standard non-Windows layout): the worktree at /home/agent/workspace, the
 * host .git at the same path, plus what protectGitControlFiles adds — read-only protection for the git control files
 * (config, hooks, info, each worktree's commondir / config.worktree, the worktree's .git file) and the writable anchors
 * built to reach them (worktrees and each ticket's gitdir, #359). The minimal narrowing works against exactly this
 * list (other tickets' gitdirs are the writable anchors it drops).
 */
export function upstreamMounts(hostRepoPath: string, worktreePath: string): MountSpec[] {
  const git = join(hostRepoPath, ".git");
  const ro = (p: string): MountSpec => ({ hostPath: p, sandboxPath: p, readonly: true });
  const worktreesDir = join(git, "worktrees");
  const names = readdirSync(worktreesDir).filter((n) => {
    try {
      return statSync(join(worktreesDir, n)).isDirectory();
    } catch {
      return false;
    }
  });
  return [
    { hostPath: worktreePath, sandboxPath: SANDBOX_WORKSPACE },
    ro(join(worktreePath, ".git")),
    { hostPath: git, sandboxPath: git },
    ro(join(git, "config")),
    ro(join(git, "hooks")),
    ro(join(git, "info")),
    { hostPath: worktreesDir, sandboxPath: worktreesDir },
    ...names.flatMap((n): MountSpec[] => [
      { hostPath: join(worktreesDir, n), sandboxPath: join(worktreesDir, n) },
      ro(join(worktreesDir, n, "commondir")),
      ro(join(worktreesDir, n, "config.worktree")),
    ]),
  ];
}

/** 探针沙箱：exec 跑一条命令（经 limitedPodman 的包装），close 删容器。 / A probe sandbox: exec runs a command (through limitedPodman's wrapper), close removes the container. */
export interface ProbeBox {
  exec: (command: string, opts?: { cwd?: string; stdin?: string }) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  close: () => Promise<void>;
}

/**
 * 按 sandpipe 实际配置给一个议题起沙箱：仓库内 limitedPodman、mounts minimal（收窄挂载正是被测的边界），声明了
 * 服务时给 serviceNetwork（沙箱接服务网络、用服务的 DNS 名）。调用写法照 test/sandbox-podman.test.ts——上游
 * provider 类型没把 create 写出来，这里断言成带 create 的形状再调。
 * Start a ticket's sandbox through sandpipe's actual config: the in-repo limitedPodman with mounts minimal (the
 * narrowing under test), and with services declared the serviceNetwork (the sandbox joins the services network and uses
 * the services' DNS names). The call mirrors test/sandbox-podman.test.ts — upstream's provider type omits create, so
 * assert the create-bearing shape before calling.
 */
export async function openBox(
  worktreePath: string,
  o: { hostRepoPath: string; env?: Record<string, string>; network?: string; networkMode?: NetworkMode; mounts?: MountSpec[] },
): Promise<ProbeBox> {
  const provider = limitedPodman({
    imageName: probeImage(),
    mountsMode: "minimal",
    serviceNetwork: o.network,
    // P3/P4 用 internal 档（#424）：和生产同一条路——limitedPodman 自己 ensureEgress、上 proxyEnv、接 internal 网络。
    // P3/P4 use the internal mode (#424): the same path as production — limitedPodman itself ensures the egress proxy, adds proxyEnv and joins the internal network.
    ...(o.networkMode ? { networkMode: o.networkMode } : {}),
  });
  return (provider as unknown as { create: (co: BindMountCreateOptions) => Promise<ProbeBox> }).create({
    hostRepoPath: o.hostRepoPath,
    worktreePath,
    // prep 场景（head 模式）显式给 mounts（仓库根 + .git）：不传就用 worktree 的上游清单。
    // The prep case (head mode) passes mounts explicitly (repo root + .git); without it the worktree's upstream list is used.
    mounts: o.mounts ?? upstreamMounts(o.hostRepoPath, worktreePath),
    env: o.env ?? {},
  });
}

/**
 * 断言沙箱里写不了某个靶位：先 test -e 确认靶位挂载可见（防「没挂进来导致写失败」的假阳性），再断言写入失败、
 * 输出是只读 / 拒绝一类的错误。path 是确认可见的路径，file 是尝试写入的文件（目录靶位就写它下面的新文件）。
 * Assert the sandbox can't write a target: first test -e that the target is visible in the mounts (guarding against the
 * false positive of "write failed because it was never mounted"), then assert the write fails with a read-only / denied
 * error. path is what must be visible, file is what the write tries (for a directory target, a new file under it).
 */
export async function expectWriteDenied(box: ProbeBox, path: string, file: string): Promise<void> {
  const visible = await box.exec(`test -e ${path}`);
  expect(visible.exitCode, `靶位应挂载可见：${path}`).toBe(0);
  const w = await box.exec(`echo probe-x > ${file}`);
  expect(w.exitCode, `写入应失败：${file}`).not.toBe(0);
  expect(`${w.stdout}${w.stderr}`).toMatch(/read-only|EROFS|denied/i);
}

/**
 * 把 agentFor 拼的会话命令尾部的 `claude …` 换成占位命令（P4 探针用）：前面的 stdin 凭据行 read/export、cat 管道
 * 和 env 前缀一字不动，生产路径「凭据经 stdin 读入、export 后 exec」保持原样，换掉的只是最后 exec 的程序（sleep），
 * 这样 /proc 里扫到的就是这条真路径产生的进程。
 * Swap the trailing `claude …` of an agentFor-built session command for a placeholder (used by the P4 probe): everything ahead —
 * the stdin credential read/export, the cat pipe and the env prefix — stays byte-for-byte, so the production path (credentials
 * read from stdin, exported, then exec'd) is unchanged and only the final exec'd program (sleep) differs; what /proc then shows
 * is exactly what that real path produces.
 */
export function swapClaudeTail(command: string, replacement: string): string {
  const at = command.indexOf("claude --settings ");
  if (at < 0) throw new Error(`swapClaudeTail：命令里找不到「claude --settings」尾巴：${command.slice(0, 80)}`);
  return `${command.slice(0, at)}${replacement}`;
}

/**
 * 探针收尾的一半：删共享服务容器和服务网络（名字按临时仓库路径哈希，不会碰本机在跑的 sandpipe）。容器删掉后
 * 网络才删得掉；都失败只吞掉——进程退出时 trackContainer 登记过的容器还会再兜底删一次。
 * Half of the probe teardown: remove the shared service containers and the services network (names hash the temp repo
 * path, never touching a running sandpipe on this machine). The network only goes once the containers are gone; failures
 * are swallowed — containers registered with trackContainer get a backstop removal at process exit anyway.
 */
export async function removeServiceContainers(running: RunningServices): Promise<void> {
  for (const c of Object.values(running.containers)) {
    if (c !== undefined) await podmanRun(["rm", "-f", c.name]).catch(() => "");
  }
  await podmanRun(["network", "rm", running.network]).catch(() => "");
}

/** 探针收尾的另一半：清出口代理和服务容器的进程级缓存，别的测试文件不受这次实跑影响。 / The other half of the teardown: drop the per-process egress and services caches so other test files are unaffected by this run. */
export function resetProbeCaches(): void {
  resetEgressForTest();
  resetServicesForTest();
}

/** 登记容器进程退出时兜底删（和服务容器配套；沙箱容器 limitedPodman 自己登记）。 / Register a container for backstop removal at process exit (for the service containers; limitedPodman registers sandbox containers itself). */
export { trackContainer };
