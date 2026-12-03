// ECS 沙箱的镜像与任务定义自动化（E1d，#498，ADR 0015「镜像」）：`ecsSandbox` 不给 `opts.image` / `opts.taskDefinition` 时走这里。
// - 镜像：派生 Containerfile = 项目的 `.sandcastle/Containerfile` + `COPY` 执行服务脚本 + `ENTRYPOINT` node，标签 = sha256(派生内容 +
//   脚本内容 + 架构) 前 16 位；ECR（BatchGetImage——控制进程策略没有 ecr:DescribeImages，decided 评论 1）已有这个标签就跳过，否则宿主机
//   的 podman（没有再用 docker）`build --platform linux/arm64|amd64 --build-context sandpipe=<assets 目录>`，GetAuthorizationToken 解出的
//   密码 registerSecret 登记、只经 `login --password-stdin` 的标准输入走；登录 / 构建 / 推送失败的报错先过 redactKnown 再抛。
// - 任务定义：族名 `sandpipe-<仓库哈希前 8 位>`，cpu / 内存由 runPolicy.resources 经 fargateSize 换算成 Fargate 合法组合；
//   DescribeTaskDefinition 比对镜像、cpu、内存和架构，一致就复用，否则 RegisterTaskDefinition；旧版本不清理（控制进程策略没有
//   ecs:DeregisterTaskDefinition，见 #495 实测备注、decided 评论 2）。配了 isolation.services 时（#544）族名再带 8 位服务哈希、
//   每个服务一个 essential 辅助容器（健康检查、主容器 dependsOn HEALTHY）；没配时族名和注册入参与上面一字不变。internal 模式（#557）
//   下服务镜像先经 internalServiceImage 改写到栈 ECR 的 pull-through cache 前缀（Docker Hub 官方镜像自动取、ECR 地址放行、其他来源
//   报错），改写结果进哈希——internal 与 default 的族名天然不同。
//
// The ECS sandbox's image and task-definition automation (E1d, #498, ADR 0015 "image"): this is where `ecsSandbox` goes when
// `opts.image` / `opts.taskDefinition` are absent.
// - Image: the derived Containerfile = the project's `.sandcastle/Containerfile` + a `COPY` of the exec-service script + an `ENTRYPOINT`
//   of node; the tag is the first 16 hex of sha256(derived content + script content + arch). When ECR already has the tag (BatchGetImage —
//   the control-process policy lacks ecr:DescribeImages, decided comment 1) skip; otherwise the host's podman (docker when absent) runs
//   `build --platform linux/arm64|amd64 --build-context sandpipe=<assets dir>`; the password decoded from GetAuthorizationToken registers
//   with registerSecret and only ever rides `login --password-stdin`'s standard input. Login / build / push failures pass through
//   redactKnown before being thrown.
// - Task definition: the family `sandpipe-<first 8 of the repo hash>`; cpu / memory come from runPolicy.resources via fargateSize into a
//   legal Fargate combination. DescribeTaskDefinition compares the image, cpu, memory and architecture and reuses on a match, otherwise
//   RegisterTaskDefinition; old revisions are never cleaned up (the control-process policy lacks ecs:DeregisterTaskDefinition — see the
//   #495 field note and decided comment 2). With isolation.services configured (#544) the family additionally carries an 8-hex services
//   hash and one essential sidecar per service (health checks, the main container's dependsOn HEALTHY); without any the family and the
//   registration inputs stay verbatim as above. Under internal mode (#557) the service images first pass internalServiceImage into the
//   stack ECR's pull-through-cache prefix (Docker Hub official images ride it automatically, ECR addresses pass through, other sources
//   error), and the rewritten images feed the hash — internal and default families naturally differ.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { redactKnown, registerSecret } from "../redact.ts";
import type { ResolvedServices } from "../services.ts";
import { t } from "../term.ts";
import { hasDeclaredServices } from "./services.ts";
import type { AwsClient, EcrModule, EcsModule, TaskContainerDefinition } from "./ecs.ts";

/** 镜像 / 任务的架构，默认 arm64（ADR 0015）。 / The image / task architecture, arm64 by default (ADR 0015). */
export type Arch = "arm64" | "x86_64";

/** 执行服务端口：和 ecs.ts 的 EXEC_PORT、任务安全组唯一放行的端口一致。 / The exec service port: matches ecs.ts's EXEC_PORT and the task security group's only admitted port. */
const EXEC_PORT = 7000;

/** 任务定义里唯一容器的名字。 / The name of the task definition's only container. */
const CONTAINER_NAME = "sandbox";

/** Fargate 的一个 CPU 档和它的合法内存集合。 / One Fargate cpu tier and its legal memory set. */
type Tier = { cpu: number; memories: number[] };

/** 枚举 [min, max] 里按 step 的内存值。 / Enumerates the memory values of [min, max] by step. */
const tier = (cpu: number, min: number, max: number, step: number): Tier => {
  const memories: number[] = [];
  for (let m = min; m <= max; m += step) memories.push(m);
  return { cpu, memories };
};

/** Fargate 的合法 CPU / 内存组合（AWS 文档）：256 档只有三个离散值（没有 1536），其余档按步长枚举。 / Fargate's legal cpu / memory combinations (AWS docs): the 256 tier has three discrete values (no 1536); the rest enumerate by step. */
const FARGATE_TIERS: readonly Tier[] = [
  { cpu: 256, memories: [512, 1024, 2048] },
  tier(512, 1024, 4096, 1024),
  tier(1024, 2048, 8192, 1024),
  tier(2048, 4096, 16384, 1024),
  tier(4096, 8192, 30720, 1024),
  tier(8192, 16384, 61440, 4096),
  tier(16384, 32768, 122880, 8192),
];

/**
 * 把 runPolicy.resources 的 cpus / memoryMb 换算成 Fargate 的合法组合（纯函数）：CPU 取 ≥ cpus*1024 的最小档（没配按 2 vCPU），
 * 内存在该档里向上取最小合法值（没配按 4096 MB）；内存超过该档上限时升 CPU 档（decided 评论 4），CPU 超过 16 vCPU 或内存超过
 * 最大组合（16 vCPU / 122880 MB）时报错（中英）。
 * Converts runPolicy.resources' cpus / memoryMb into a legal Fargate combination (pure): the cpu is the smallest tier ≥ cpus*1024
 * (2 vCPU when unset); the memory rounds up to the tier's smallest legal value (4096 MB when unset). A memory beyond the tier's ceiling
 * raises the cpu tier (decided comment 4); a cpu above 16 vCPU or a memory beyond the top combination (16 vCPU / 122880 MB) errors (zh/en).
 */
export function fargateSize(cpus?: number, memoryMb?: number): { cpu: number; memory: number } {
  const wantCpu = (cpus ?? 2) * 1024;
  const start = FARGATE_TIERS.findIndex((x) => x.cpu >= wantCpu);
  if (start < 0) {
    throw new Error(t(`Fargate 最多 16 vCPU，配的 ${cpus} vCPU 超了`, `Fargate tops out at 16 vCPU; the configured ${cpus} vCPU is over`));
  }
  const wantMemory = memoryMb ?? 4096;
  for (let i = start; i < FARGATE_TIERS.length; i++) {
    const memory = FARGATE_TIERS[i].memories.find((m) => m >= wantMemory);
    if (memory !== undefined) return { cpu: FARGATE_TIERS[i].cpu, memory };
  }
  throw new Error(
    t(`Fargate 最多 16 vCPU / 122880 MB，配的 ${memoryMb} MB 内存超了`, `Fargate tops out at 16 vCPU / 122880 MB; the configured ${memoryMb} MB of memory is over`),
  );
}

/**
 * 在项目的 Containerfile 后追加执行服务的 COPY 和 ENTRYPOINT（纯函数）：COPY 从 podman build 的 `--build-context sandpipe=<assets 目录>`
 * 拿脚本，ENTRYPOINT 用 node 跑它——基础镜像里要有 node（≥ 22）和 bash（执行服务用 `bash -lc`）。
 * Appends the exec service's COPY and ENTRYPOINT to the project's Containerfile (pure): COPY pulls the script from the podman build's
 * `--build-context sandpipe=<assets dir>`, and ENTRYPOINT runs it with node — the base image must carry node (≥ 22) and bash (the exec
 * service uses `bash -lc`).
 */
export function derivedContainerfile(base: string): string {
  return `${base.trimEnd()}\nCOPY --from=sandpipe ecs-exec-server.mjs /opt/sandpipe/ecs-exec-server.mjs\nENTRYPOINT ["node","/opt/sandpipe/ecs-exec-server.mjs"]\n`;
}

/** 镜像标签：sha256(派生 Containerfile + 执行服务脚本 + 架构) 前 16 位——内容或架构变了标签就变。 / The image tag: the first 16 hex of sha256(derived Containerfile + exec-service script + arch) — change the content or the arch and the tag changes. */
export function imageTag(derived: string, script: string, arch: Arch): string {
  return createHash("sha256").update(derived).update(script).update(arch).digest("hex").slice(0, 16);
}

/**
 * 命令执行器（podman / docker 的 `--version` / `login` / `build` / `push`）：默认 spawnExec，测试注入假的记录调用。总会 resolve：
 * out 是 stdout 加 stderr（podman 把构建进度打到 stderr），spawn 失败（命令不存在）按 127 带消息返回，引擎探测靠 code === 0 判断。
 * The command runner (podman / docker's `--version` / `login` / `build` / `push`): spawnExec by default, with fakes recording calls in
 * tests. Always resolves: out is stdout plus stderr (podman logs build progress to stderr), a spawn failure (no such command) resolves
 * 127 with the message, and engine detection goes by code === 0.
 */
export type Exec = (cmd: string, args: string[], opts?: { stdin?: string }) => Promise<{ code: number; out: string }>;

/**
 * 默认的命令执行器：异步 spawn（不能用 shell.ts 的 sh / trySh——它们是同步的、stdin 是 ignore）。stdin 的写错（对端提前退出时的
 * EPIPE）吞掉：退出码那条路已经报了原因（照 services.ts 的 execStdin）。
 * The default runner: an async spawn (not shell.ts's sh / trySh — those are synchronous with stdin ignored). Write errors on stdin (EPIPE
 * when the far end exited early) are swallowed: the exit-code path already reports why (as in services.ts's execStdin).
 */
export const spawnExec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args);
    let out = "";
    let settled = false;
    // error 之后 close 可能还来（spawn 失败），只结算一次；命令不存在按 127（shell 的习惯码）。 / After error a close may still
    // arrive (spawn failure); settle once. A missing command maps to 127 (the shell's convention).
    const settle = (code: number, note = ""): void => {
      if (settled) return;
      settled = true;
      resolve({ code, out: out + note });
    };
    child.stdout.on("data", (c: Buffer) => (out += String(c)));
    child.stderr.on("data", (c: Buffer) => (out += String(c)));
    child.on("error", (e) => settle(127, String(e)));
    child.on("close", (code) => settle(code ?? 127));
    child.stdin.on("error", () => {});
    // stdin 总要 EOF（没内容也要关，否则 login 等着读）；密码在这里、只在管道里。 / stdin always gets EOF (close it even with no
    // content, or login waits for input); the password rides here, in the pipe only.
    child.stdin.end(opts.stdin);
  });

/** 挑容器引擎：`podman --version` 成功就用 podman，否则 docker，都没有时报错（中英，写明宿主机要装其一）。 / Picks the container engine: podman when `podman --version` succeeds, else docker, an error (zh/en, naming the host requirement) when neither. */
async function pickEngine(exec: Exec): Promise<string> {
  for (const engine of ["podman", "docker"]) {
    if ((await exec(engine, ["--version"])).code === 0) return engine;
  }
  throw new Error(
    t(
      "宿主机上没有 podman 也没有 docker，自动构建 ECS 镜像需要其中之一：装好再跑，或给 opts.image 用已推好的镜像",
      "The host has neither podman nor docker, and the automatic ECS image build needs one of them: install one and rerun, or pass opts.image to use an already-pushed image",
    ),
  );
}

/** 架构 → 容器构建的 --platform。 / The architecture → the container build's --platform. */
const buildPlatform = (arch: Arch): string => (arch === "arm64" ? "linux/arm64" : "linux/amd64");

/** 架构 → ECS runtimePlatform 的 cpuArchitecture。 / The architecture → ECS runtimePlatform's cpuArchitecture. */
const cpuArchitecture = (arch: Arch): string => (arch === "arm64" ? "ARM64" : "X86_64");

/** ensureImage 的入参。 / ensureImage's inputs. */
export type EnsureImageOptions = {
  /** ECR 客户端与命令类（测试注入假的）。 / The ECR client and command classes (fakes in tests). */
  ecr: AwsClient;
  ecrSdk: EcrModule;
  /** 命令执行器，默认 spawnExec。 / The command runner, spawnExec by default. */
  exec?: Exec;
  /** 栈 Outputs 的 RepositoryUri。 / The stack Outputs' RepositoryUri. */
  repositoryUri: string;
  /** 镜像标签（imageTag 算出）。 / The image tag (from imageTag). */
  tag: string;
  /** 派生 Containerfile 全文。 / The derived Containerfile's full text. */
  derived: string;
  /** 构建上下文：项目 Containerfile 所在目录。 / The build context: the project Containerfile's directory. */
  contextDir: string;
  /** 镜像架构。 / The image architecture. */
  arch: Arch;
  /** assets 目录（--build-context sandpipe 指过去）。 / The assets dir (--build-context sandpipe points here). */
  assetsDir: string;
};

/**
 * 确保 ECR 里有 `<repositoryUri>:<tag>`：BatchGetImage 查标签（控制进程策略没有 ecr:DescribeImages，用有的 BatchGetImage，
 * decided 评论 1），已有就返回、不碰引擎；没有则 GetAuthorizationToken 拿 `AWS:<密码>`（base64），密码 registerSecret 登记、只经
 * `login --password-stdin` 的 stdin 走，派生 Containerfile 写进临时目录后按 `--platform`、`--build-context sandpipe=<assets 目录>`
 * 构建、推送；构建和推送各打一行耗时日志（中英）。失败的报错先过 redactKnown 再抛（密码不跟着出去）。
 * Ensures ECR holds `<repositoryUri>:<tag>`: BatchGetImage looks the tag up (the control-process policy lacks ecr:DescribeImages, so this
 * uses the BatchGetImage it has — decided comment 1) and returns without touching any engine when it's there. Otherwise GetAuthorizationToken
 * yields `AWS:<password>` (base64); the password registers with registerSecret and only ever rides `login --password-stdin`'s stdin. The
 * derived Containerfile lands in a temp directory for the `--platform` / `--build-context sandpipe=<assets dir>` build and the push; build
 * and push each log one line with their duration (zh/en). Failures pass through redactKnown before being thrown (the password stays out).
 */
export async function ensureImage(o: EnsureImageOptions): Promise<void> {
  // RepositoryUri 形如 <registry 主机>/<repositoryName>；没有 /（或 / 在开头 / 结尾）时 registry 和仓库名会拆错，
  // 先带着原值报错，别拿拆错的仓库名去碰 ECR。 / RepositoryUri looks like <registry host>/<repositoryName>; without a /
  // (or with one at the head / tail) the registry and repository name would split wrong, so error out with the original
  // value first instead of hitting ECR with the mangled repository name.
  const slash = o.repositoryUri.indexOf("/");
  if (slash <= 0 || slash === o.repositoryUri.length - 1) {
    throw new Error(
      t(
        `栈 Outputs 的 RepositoryUri 格式不对：${o.repositoryUri}，应形如 <registry 主机>/<仓库名>`,
        `The stack Outputs' RepositoryUri is malformed: ${o.repositoryUri}; it should look like <registry host>/<repository name>`,
      ),
    );
  }
  const registry = o.repositoryUri.slice(0, slash);
  const repositoryName = o.repositoryUri.slice(slash + 1);
  const got = (await o.ecr.send(new o.ecrSdk.BatchGetImageCommand({ repositoryName, imageIds: [{ imageTag: o.tag }] }))) as {
    images?: unknown[];
  };
  if ((got.images?.length ?? 0) > 0) return;
  const token = (await o.ecr.send(new o.ecrSdk.GetAuthorizationTokenCommand({}))) as { authorizationData?: { authorizationToken?: string }[] };
  const authorizationToken = token.authorizationData?.[0]?.authorizationToken;
  if (!authorizationToken) throw new Error(t("ECR 的 GetAuthorizationToken 没返回令牌", "ECR's GetAuthorizationToken returned no token"));
  const decoded = Buffer.from(authorizationToken, "base64").toString();
  const password = decoded.slice(decoded.indexOf(":") + 1);
  registerSecret(password);
  const exec = o.exec ?? spawnExec;
  const engine = await pickEngine(exec);
  // 引擎子命令失败时带退出码和输出报错；输出先过 redactKnown（密码已登记，万一被带出来也换成 ***）。 / A failing engine
  // subcommand errors with its exit code and output; the output passes redactKnown first (the password is registered, so a leak
  // becomes ***).
  const run = async (args: string[], opts?: { stdin?: string }) => {
    const r = await exec(engine, args, opts);
    if (r.code !== 0) {
      throw new Error(redactKnown(t(`${engine} ${args[0]} 失败（退出码 ${r.code}）：${r.out}`, `${engine} ${args[0]} failed (exit ${r.code}): ${r.out}`)));
    }
  };
  await run(["login", "--username", "AWS", "--password-stdin", registry], { stdin: password });
  // 派生文件放临时目录：不能写进项目里（会弄脏 worktree），构建完就删。 / The derived file sits in a temp dir: writing it
  // into the project would dirty the worktree, and it's deleted once built.
  const tmp = mkdtempSync(join(tmpdir(), "sandpipe-ecs-"));
  try {
    const derivedPath = join(tmp, "Containerfile");
    writeFileSync(derivedPath, o.derived);
    const image = `${o.repositoryUri}:${o.tag}`;
    const secs = (from: number) => ((Date.now() - from) / 1000).toFixed(1);
    let started = Date.now();
    await run(["build", "--platform", buildPlatform(o.arch), "--build-context", `sandpipe=${o.assetsDir}`, "-t", image, "-f", derivedPath, o.contextDir]);
    console.log(t(`镜像构建完成：${image} 用了 ${secs(started)} 秒`, `Image built: ${image} in ${secs(started)}s`));
    started = Date.now();
    await run(["push", image]);
    console.log(t(`镜像推送完成：${image} 用了 ${secs(started)} 秒`, `Image pushed: ${image} in ${secs(started)}s`));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** ensureTaskDefinition 的入参。 / ensureTaskDefinition's inputs. */
export type EnsureTaskDefinitionOptions = {
  /** ECS 客户端与命令类（测试注入假的）。 / The ECS client and command classes (fakes in tests). */
  ecs: AwsClient;
  ecsSdk: EcsModule;
  /** 仓库标签（daytona.ts 的 repoLabel），族名取前 8 位。 / The repo label (daytona.ts's repoLabel); the family takes its first 8 chars. */
  repo: string;
  /** 镜像全名（含标签）。 / The full image name (tag included). */
  image: string;
  /** Fargate CPU 单位 / MB（AWS API 要字符串）。 / Fargate cpu units / MB (the AWS API wants strings). */
  cpu: string;
  memory: string;
  /** 任务架构。 / The task architecture. */
  arch: Arch;
  /** 栈 Outputs 的 ExecutionRoleArn。 / The stack Outputs' ExecutionRoleArn. */
  executionRoleArn: string;
  /** 栈 Outputs 的 LogGroupName。 / The stack Outputs' LogGroupName. */
  logGroupName: string;
  /** AWS 区域（awslogs-region 用）。 / The AWS region (for awslogs-region). */
  region: string;
  /**
   * 声明的服务（#544，resolveServices 解析后的 isolation.services）：有声明时族名带 8 位服务哈希、每个服务注册一个辅助容器、
   * 主容器 dependsOn 各项 HEALTHY；`{}`（没声明）时族名和注册入参都不变。
   * The declared services (#544, isolation.services after resolveServices): with any declared the family carries an 8-hex services
   * hash, one sidecar registers per service and the main container depends on each HEALTHY; `{}` (none declared) changes neither
   * the family nor the registration inputs.
   */
  services?: ResolvedServices;
};

/**
 * 服务哈希（#544，纯函数）：按种类排序后的 `[{kind, image}]` JSON 的 sha256 前 8 位——服务集合或任一镜像变了哈希就变，族名跟着变
 *（同一个仓库可以并存多个服务组合的族，互不覆盖）。ecs.ts 的 create memo 也拿它当键。
 * The services hash (#544, pure): the first 8 hex of the sha256 over the kind-sorted `[{kind, image}]` JSON — change the set or any
 * image and the hash, and so the family, changes (one repo can hold families for several service combinations without them
 * overwriting each other). ecs.ts's create memo also keys on it.
 */
export function servicesHash8(services: ResolvedServices): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        (["postgres", "redis"] as const)
          .filter((kind) => services[kind] !== undefined)
          .sort()
          .map((kind) => ({ kind, image: services[kind]!.image })),
      ),
    )
    .digest("hex")
    .slice(0, 8);
}

/**
 * internal 模式下把一个服务镜像改写到栈 ECR 的 pull-through cache 前缀（#557，E3b-3，纯函数）：私有子网里的任务没有公网出口，
 * Fargate 拉镜像又走任务自己的网卡（用不了宿主机代理），所以 Docker Hub 官方镜像（`postgres:16`、`docker.io/library/redis:7`
 * 这类不带命名空间、或写成 `library/...` 的写法）改写成 `<registryHost>/ecr-public/docker/library/<名字>:<tag>`——ECR Public 的
 * `docker/library` 是官方镜像的镜像站，模板的 PullThroughCacheRule（上游 public.ecr.aws、前缀 ecr-public）在首次拉取时自动建
 * 缓存仓库。`docker.io` / `index.docker.io` / `registry-1.docker.io` 前缀与 `library/` 都剥掉；无 tag 补 `latest`、`@sha256:` digest
 * 原样保留。已经是 ECR 地址（`<账号>.dkr.ecr.<区域>.amazonaws.com`）的原样放行。其他来源（带命名空间的 Docker Hub 镜像、ghcr、
 * `public.ecr.aws` 等）抛中英报错并给推送到 ECR 的示例命令——它们没有对应的缓存规则，得先手动推。
 * Rewrites one service image into the stack ECR's pull-through-cache prefix under internal mode (#557, E3b-3, pure): a task in the
 * private subnets has no egress and Fargate pulls over the task's own ENI (the host proxy can't help), so Docker Hub official images
 * (`postgres:16`, `docker.io/library/redis:7` — no namespace, or the `library/...` spelling) become
 * `<registryHost>/ecr-public/docker/library/<name>:<tag>` — ECR Public's `docker/library` mirrors the official images, and the
 * template's PullThroughCacheRule (upstream public.ecr.aws, prefix ecr-public) auto-creates the cache repository on first pull. The
 * `docker.io` / `index.docker.io` / `registry-1.docker.io` prefixes and `library/` all strip; a missing tag gains `latest` and an
 * `@sha256:` digest rides along verbatim. An image already on ECR (`<account>.dkr.ecr.<region>.amazonaws.com`) passes through
 * unchanged. Any other source (a namespaced Docker Hub image, ghcr, `public.ecr.aws`, …) throws a zh/en error carrying example
 * commands for pushing it to ECR — no cache rule covers them, so push by hand first.
 */
export function internalServiceImage(image: string, registryHost: string): string {
  // digest 先剥出来（`名字:tag@sha256:…` 里 tag 可省），改写完再拼回去。 / The digest splits off first (the tag in
  // `name:tag@sha256:…` may be absent) and rides back on at the end.
  const at = image.indexOf("@");
  const digest = at >= 0 ? image.slice(at + 1) : undefined;
  const rest = at >= 0 ? image.slice(0, at) : image;
  const firstSlash = rest.indexOf("/");
  const head = firstSlash < 0 ? rest : rest.slice(0, firstSlash);
  // 第一段是 registry 主机的判据照容器界的惯例（含 . 或 : 或就是 localhost）；Docker Hub 的三个别名等价于「没写主机」。
  // The first segment counts as a registry host by the container-world convention (it has a . or a :, or is localhost); Docker
  // Hub's three aliases mean the same as "no host given".
  const hasHost = firstSlash >= 0 && (head.includes(".") || head.includes(":") || head === "localhost");
  if (hasHost && head.includes(".dkr.ecr.") && head.endsWith(".amazonaws.com")) return image;
  // 两种走不到改写的来源共用一条报错（给出推送示例），只差推送到 ECR 的目标名。 / The two unrewritable sources share one
  // error (with the push example); only the ECR push target differs.
  const unsupported = (pushTarget: string): never => {
    throw new Error(
      t(
        `internal 模式下辅助容器镜像 ${image} 拉不到：私有子网没有公网出口，只有 Docker Hub 官方镜像（不带命名空间，自动经栈 ECR 的 pull-through cache）和 ECR 里的镜像可用。先把镜像推到 ECR：\n` +
          `docker pull ${image}\n` +
          `docker tag ${image} ${registryHost}/${pushTarget}\n` +
          `docker push ${registryHost}/${pushTarget}\n` +
          `然后在 isolation.services 的 image 里改填这个 ECR 地址`,
        `the sidecar image ${image} can't be pulled under internal mode: the private subnets have no internet egress, and only Docker Hub official images (no namespace; they ride the stack ECR's pull-through cache automatically) and images already on ECR work. Push it to ECR first:\n` +
          `docker pull ${image}\n` +
          `docker tag ${image} ${registryHost}/${pushTarget}\n` +
          `docker push ${registryHost}/${pushTarget}\n` +
          `then put that ECR address in isolation.services' image`,
      ),
    );
  };
  if (hasHost && head !== "docker.io" && head !== "index.docker.io" && head !== "registry-1.docker.io") {
    unsupported(rest.slice(firstSlash + 1));
  }
  // 到这里一定是 Docker Hub：剥掉主机别名（或本就没写）后剩下 `名字[:tag]`，名字可能是 `library/<官方名>` 或裸 `<官方名>`。
  // This far it's Docker Hub for sure: after the host alias strips (or was never there) what's left is `name[:tag]`, with the
  // name either `library/<official>` or the bare `<official>`.
  const hub = hasHost ? rest.slice(firstSlash + 1) : rest;
  const colon = hub.lastIndexOf(":");
  const path = colon >= 0 ? hub.slice(0, colon) : hub;
  const tag = colon >= 0 ? hub.slice(colon + 1) : undefined;
  const name = path.startsWith("library/") ? path.slice("library/".length) : path;
  if (name === "" || name.includes("/")) unsupported(`${path}:${tag ?? "latest"}`);
  // digest 和 tag 同时给了就都保留（digest 定内容、tag 只是显示名）；只有 digest 时不补 latest——补了反而指向别的镜像。
  // With both a digest and a tag both stay (the digest pins the content, the tag is a display name); with a digest alone no
  // latest is invented — that would point at a different image.
  const suffix = digest !== undefined ? `${tag !== undefined ? `:${tag}` : ""}@${digest}` : `:${tag ?? "latest"}`;
  return `${registryHost}/ecr-public/docker/library/${name}${suffix}`;
}

/**
 * internal 模式下把声明的服务逐个改写镜像（#557，纯函数）：postgres / redis 两项的 image 过 internalServiceImage，其余字段
 * 原样保留；ecs.ts 的 create 在起代理、注册带辅助容器的族之前调它——改写后的镜像进族名哈希，所以 internal 与 default 的族名
 * 天然不同，互不覆盖。
 * Rewrites the declared services' images for internal mode (#557, pure): the postgres / redis images go through
 * internalServiceImage with every other field kept verbatim; ecs.ts's create calls it before starting the proxy or registering
 * the sidecar-carrying family — the rewritten images feed the family hash, so internal and default families naturally differ
 * and never overwrite each other.
 */
export function internalServices(services: ResolvedServices, registryHost: string): ResolvedServices {
  return {
    ...(services.postgres !== undefined
      ? { postgres: { ...services.postgres, image: internalServiceImage(services.postgres.image, registryHost) } }
      : {}),
    ...(services.redis !== undefined
      ? { redis: { ...services.redis, image: internalServiceImage(services.redis.image, registryHost) } }
      : {}),
  };
}

/**
 * 按声明的服务展开辅助容器定义（#544，纯函数）：每个服务一个 essential 容器，名字用种类、镜像用配置值；健康检查的探测命令与
 * services.ts 的 waitReady 一致（postgres 带 -h 127.0.0.1——镜像初始化先起只听 socket 的临时 server；redis 等 PONG），startPeriod
 * 给镜像初始化留时间（postgres 首次 init 慢给 120 秒、redis 30 秒）；postgres 走 trust 认证不设密码（#500 决定 2A：同任务 localhost
 * 访问），redis 换成关持久化的 command（同 serviceRunArgs——测试数据随任务删掉）；日志配置照主容器，流前缀用种类名。
 * Expands the declared services into sidecar container definitions (#544, pure): one essential container per service, named by the
 * kind with the configured image; the health-check probes match waitReady in services.ts (postgres passes -h 127.0.0.1 — the image's
 * init first starts a socket-only temporary server; redis waits for PONG), and startPeriod leaves room for image init (120 s for
 * postgres's slow first init, 30 s for redis); postgres runs trust auth with no password (#500 decision 2A: same-task localhost
 * access) and redis swaps in the no-persistence command (as serviceRunArgs — test data dies with the task); the log configuration
 * mirrors the main container's with the kind as the stream prefix.
 */
function sidecarDefinitions(services: ResolvedServices, o: { logGroupName: string; region: string }): TaskContainerDefinition[] {
  const logConfiguration = (prefix: string) => ({
    logDriver: "awslogs",
    options: { "awslogs-group": o.logGroupName, "awslogs-region": o.region, "awslogs-stream-prefix": prefix },
  });
  return [
    ...(services.postgres
      ? [
          {
            name: "postgres",
            image: services.postgres.image,
            essential: true,
            environment: [{ name: "POSTGRES_HOST_AUTH_METHOD", value: "trust" }],
            healthCheck: { command: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U postgres"], interval: 10, timeout: 5, retries: 10, startPeriod: 120 },
            logConfiguration: logConfiguration("postgres"),
          },
        ]
      : []),
    ...(services.redis
      ? [
          {
            name: "redis",
            image: services.redis.image,
            essential: true,
            command: ["redis-server", "--save", "", "--appendonly", "no"],
            healthCheck: { command: ["CMD-SHELL", "redis-cli ping"], interval: 10, timeout: 5, retries: 10, startPeriod: 30 },
            logConfiguration: logConfiguration("redis"),
          },
        ]
      : []),
  ];
}

/**
 * 有服务时的复用比对（#544，纯函数）：每个辅助容器都在族里、name + image 对上，主容器的 dependsOn 把它列为 HEALTHY。健康检查
 * 参数、环境等其他字段不比——改了不换族，下次镜像变了才换（与没服务时只比四样同一个颗粒度）。
 * The reuse comparison with services (#544, pure): every sidecar is present in the family with a matching name + image and the main
 * container's dependsOn lists it HEALTHY. Health-check parameters, environment and the other fields stay out — changing them keeps
 * the family until the next image change (the same granularity as the four-way comparison without services).
 */
function sidecarsReused(
  td: { containerDefinitions?: { name?: string; image?: string; dependsOn?: { containerName?: string; condition?: string }[] }[] } | undefined,
  sidecars: TaskContainerDefinition[],
): boolean {
  const main = td?.containerDefinitions?.find((c) => c.name === CONTAINER_NAME);
  return sidecars.every(
    (s) =>
      td?.containerDefinitions?.find((c) => c.name === s.name)?.image === s.image &&
      main?.dependsOn?.some((d) => d.containerName === s.name && d.condition === "HEALTHY") === true,
  );
}

/**
 * 确保任务定义和 (镜像, cpu, memory, 架构) 一致：族名 `sandpipe-<repo 前 8 位>`（控制进程策略放行 sandpipe-*）。先 DescribeTaskDefinition
 * 取最新 ACTIVE 版本，四样都对上就复用；族不存在（ClientException 当作「没有」）或对不上就 RegisterTaskDefinition（FARGATE / awsvpc /
 * ARM64|X86_64 + LINUX、一个 essential 容器映射 7000、awslogs 写进栈的日志组，不写 taskRoleArn——栈没有这个输出）。返回族名和容器名。
 * 声明了服务时（#544）族名再带 `-${servicesHash8}`、注册的 containerDefinitions 追加辅助容器、主容器 dependsOn 各项 HEALTHY，复用
 * 比对还要每个辅助容器的 name + image 和主容器 dependsOn 都对上；没声明时路径与上面一字不变。
 * Ensures a task definition matching (image, cpu, memory, arch): the family `sandpipe-<first 8 of repo>` (the control-process policy
 * admits sandpipe-*). DescribeTaskDefinition first fetches the latest ACTIVE revision and reuses it when all four match; a missing family
 * (ClientException counts as "none") or a mismatch triggers RegisterTaskDefinition (FARGATE / awsvpc / ARM64|X86_64 + LINUX, one essential
 * container mapping 7000, awslogs into the stack's log group, no taskRoleArn — the stack exports none). Returns the family and container name.
 * With services declared (#544) the family additionally carries `-${servicesHash8}`, the registered containerDefinitions gain the sidecars
 * and the main container's dependsOn lists each HEALTHY, and the reuse comparison additionally requires every sidecar's name + image and
 * the main container's dependsOn; without any the path stays verbatim as above.
 */
export async function ensureTaskDefinition(o: EnsureTaskDefinitionOptions): Promise<{ taskDefinition: string; containerName: string }> {
  const services = hasDeclaredServices(o.services) ? o.services : undefined;
  const sidecars = services === undefined ? undefined : sidecarDefinitions(services, o);
  const family = `sandpipe-${o.repo.slice(0, 8)}${services === undefined ? "" : `-${servicesHash8(services)}`}`;
  let reuse = false;
  try {
    const d = (await o.ecs.send(new o.ecsSdk.DescribeTaskDefinitionCommand({ taskDefinition: family }))) as {
      taskDefinition?: {
        containerDefinitions?: { name?: string; image?: string; dependsOn?: { containerName?: string; condition?: string }[] }[];
        cpu?: string;
        memory?: string;
        runtimePlatform?: { cpuArchitecture?: string };
      };
    };
    const td = d.taskDefinition;
    reuse =
      td?.containerDefinitions?.find((c) => c.name === CONTAINER_NAME)?.image === o.image &&
      td.cpu === o.cpu &&
      td.memory === o.memory &&
      td.runtimePlatform?.cpuArchitecture === cpuArchitecture(o.arch) &&
      (sidecars === undefined || sidecarsReused(td, sidecars));
  } catch (e) {
    // 族不存在时 ECS 抛 ClientException，当作「没有」走注册；别的错误照抛。 / A missing family throws ECS's ClientException —
    // that counts as "none" and registers; anything else propagates.
    if (!(e instanceof Error && (e as { name?: string }).name === "ClientException")) throw e;
  }
  if (!reuse) {
    await o.ecs.send(
      new o.ecsSdk.RegisterTaskDefinitionCommand({
        family,
        requiresCompatibilities: ["FARGATE"],
        networkMode: "awsvpc",
        cpu: o.cpu,
        memory: o.memory,
        executionRoleArn: o.executionRoleArn,
        runtimePlatform: { cpuArchitecture: cpuArchitecture(o.arch), operatingSystemFamily: "LINUX" },
        containerDefinitions: [
          {
            name: CONTAINER_NAME,
            image: o.image,
            essential: true,
            portMappings: [{ containerPort: EXEC_PORT }],
            logConfiguration: {
              logDriver: "awslogs",
              options: { "awslogs-group": o.logGroupName, "awslogs-region": o.region, "awslogs-stream-prefix": "sandpipe" },
            },
            // #544：主容器等每个辅助容器 HEALTHY 再起（ADR 0011 的 ECS 例外：同任务、共享 localhost）；没辅助容器时不写这个键。
            // #544: the main container waits for every sidecar HEALTHY first (ADR 0011's ECS exception: same task, shared
            // localhost); without sidecars the key stays absent.
            ...(sidecars === undefined ? {} : { dependsOn: sidecars.map((s) => ({ containerName: s.name, condition: "HEALTHY" })) }),
          },
          ...(sidecars ?? []),
        ],
      }),
    );
  }
  return { taskDefinition: family, containerName: CONTAINER_NAME };
}

/**
 * 默认的 assets 目录：源码时 src/sandbox/ 往上两级到仓库根、打包后 dist/ 平铺往上一级（照 profile.ts 对 INDEX_URL 的推法）。
 * The default assets dir: from src/sandbox/ two levels up to the repo root in source, one level up from the flat dist/ once bundled
 * (mirroring how profile.ts derives INDEX_URL).
 */
export function defaultAssetsDir(): string {
  return fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../assets/" : "../assets/", import.meta.url));
}
