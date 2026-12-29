// ECS Fargate 沙箱（E1c，#497；E1d 的镜像 / 任务定义自动化，#498；ADR 0015）：第三种隔离型 provider，每个议题一个 Fargate 任务，议题结束 StopTask。
// - 资源：CloudFormation 栈（deploy/aws/ecs-sandbox.yaml 部署）的 Outputs 给集群、子网、任务安全组；镜像和任务定义可以由调用方给（opts.image 要能在
//   任务定义的 containerDefinitions 里对上号，用来定 containerOverrides 的容器名，对不上就报错）；不给 image 时走 ecs-image.ts 的自动构建（Containerfile
//   内容哈希做标签、宿主机 podman / docker 构建推送），不给 taskDefinition 时为（给的或构建出的）镜像自动注册（族名 sandpipe-*，cpus / 内存取 Fargate
//   合法组合）；只给 taskDefinition 不给 image 报错。limits 声明了 isolation.services 时（#544）每个服务一个同任务辅助容器（健康检查、主容器
//   dependsOn HEALTHY），RunTask 改用按服务哈希注册的带辅助容器族（第一次 create 才注册、按哈希 memo）；给了 taskDefinition 又配服务在
//   resolveProject 报错（工厂的 ecs.customTaskDefinition 标记）。
// - 执行通道：任务里的执行服务（assets/ecs-exec-server.mjs，#496），控制进程和任务同 VPC、只按 privateIPv4Address 访问，不用 ECS Exec。
// - 令牌：每个任务一个 32 字节随机令牌，任务环境变量里只放它的 sha256（SANDPIPE_EXEC_TOKEN_SHA256），明文只在控制进程内存里、只进
//   Authorization 头，另存一份到仅本用户可读的文件（#553：${XDG_STATE_HOME:-~/.local/state}/sandpipe/ecs-tokens/<任务 ID>，
//   供同机同用户的 `sandpipe preview` 起应用；close 和孤儿回收时删，控制进程崩溃后留下的靠下次 reapOrphans 回收）；
//   AWS 凭据走宿主机默认凭据链（EC2 实例角色），从不进任务环境。
// - 环境：沙箱的环境变量不进 RunTask（请求会被 CloudTrail 原样记录、ecs:DescribeTasks 也读得到），留在控制进程闭包里、随每次 /exec
//   请求体走带令牌的通道发给执行服务。
// - 归属与孤儿回收：任务打 sandpipe.repo（仓库路径哈希）/ sandpipe.run（本次运行 ID）标签，reapOrphans 停掉本仓库其他运行的任务；
//   limits.issue 给了再加一条 sandpipe.issue=<议题号>（#545，供 `sandpipe preview` 按议题号反查任务；议题号只进 tags）。
//   控制进程退出（SIGINT / SIGTERM 的限时收尾，#570）时经工厂的 stopRunTasks 停掉本次运行在本仓库的任务（含创建中的），
//   之后不再启动控制进程也不留一直计费的孤儿。
// - 预览反查（#546，E3a-4）：工厂挂 findPreviewTask（preview.ts 经 previewFinderOf 鸭子读）——按 sandpipe.repo + sandpipe.issue
//   选出本仓库这个议题的 RUNNING 任务、返回它的 privateIPv4Address 和任务 ID，preview（#553）读令牌文件经执行服务后台起
//   preview.command、从控制机直接探测端口、打印 http://<私有IP>:<端口>。
// - Spot 回收前的 checkpoint（E4b，#516）：会话中每 checkpointS 秒在任务里 git bundle 新提交、经 /file 拉回宿主机
//   fetch 进旁路 ref refs/sandpipe/checkpoint/<议题分支>（只走执行通道，凭据不进任务，ADR 0012 / 0015）；重跑开工时
//   ticket-branch.ts 的 adoptCheckpoint 把旁路 ref 只快进地提升进议题分支。close 先停定时器、等在跑的那一拍结束
//   （上限 30 秒）再停任务（#532）。
// - 单条命令时长（#515）：工厂的第二个可选参数 limits.commandS（resolveProject 从 runPolicy.timeouts.commandS 注入，
//   用户不用在 opts 里再配）给 exec 加墙钟超时——超时中断 /exec，执行服务在客户端断开时对进程组直接 SIGKILL，返回
//   124 加 [sandpipe] 超时说明行；没有 podman 的 TERM→宽限→KILL，setsid 逃出进程组的进程收不到。
// - internal 模式（E3b-2，#556）：limits.networkMode 为 "internal" 时 RunTask 改用栈输出的私有子网和 internal 任务
//   安全组（#555 的模板）、不配公网 IP，环境变量加指向宿主机白名单代理的 HTTP(S)_PROXY / NO_PROXY；代理在宿主机上
//   起（network.ts 的 startHostProxy），地址经 opts.proxyHost 或 IMDSv2 取，且只绑这个地址（#560：绑不上走「没起来」
//   报错、不回退全网卡），子进程就绪后意外退出会清缓存、下次建沙箱重起。代理地址不是秘密（internal 安全组只放行
//   任务连它），所以可以进 RunTask 的 environment 覆盖；沙箱的 taskEnv 仍然不进 RunTask。声明了服务时（E3b-3，#557）辅助容器
//   镜像先经 ecs-image.ts 的 internalServices 改写到栈 ECR 的 pull-through cache 前缀（Docker Hub 官方镜像自动取、ECR 地址放行、
//   其他来源起代理前报错），改写结果进族名哈希。
// 配置里这样用：`sandbox: await ecsSandbox(opts)`。要把 @aws-sdk/client-ecs、@aws-sdk/client-ecr 和 @aws-sdk/client-cloudformation 和 sandpipe 装在一起
// （可选依赖，还没声明进 package.json，见 #507）。
//
// The ECS Fargate sandbox (E1c, #497; the image / task-definition automation is E1d, #498; ADR 0015): the third isolated provider — one Fargate task per
// ticket, StopTask when the ticket ends.
// - Resources: a CloudFormation stack (deployed from deploy/aws/ecs-sandbox.yaml) exports the cluster, subnets and task security group; the image and task
//   definition may be caller-supplied (opts.image must match a container in the task definition, which picks the containerOverrides name — a mismatch errors
//   out); without image, ecs-image.ts builds one automatically (content-hash tag, built and pushed by the host's podman / docker), and without
//   taskDefinition it registers one for the (given or built) image (the sandpipe-* family, cpus / memory in a legal Fargate combination); taskDefinition
//   without image is an error. When limits declare isolation.services (#544), each service becomes a same-task sidecar (health check, the main
//   container's dependsOn HEALTHY) and RunTask switches to the sidecar-carrying family registered by the services hash (registered at the first
//   create, memoized by the hash); taskDefinition together with services errors out in resolveProject (the factory's ecs.customTaskDefinition marker).
// - Exec channel: the in-task exec service (assets/ecs-exec-server.mjs, #496); the control process sits in the same VPC and only uses the
//   privateIPv4Address, never ECS Exec.
// - Token: a fresh 32-byte random token per task; only its sha256 (SANDPIPE_EXEC_TOKEN_SHA256) enters the task environment — the plaintext stays in
//   control-process memory and only ever goes into the Authorization header, plus one copy in a file only this user can read (#553:
//   ${XDG_STATE_HOME:-~/.local/state}/sandpipe/ecs-tokens/<task ID>, for a same-machine same-user `sandpipe preview` to start the app; removed on
//   close and orphan reclaim, and files left by a crashed control process are reclaimed by the next reapOrphans); AWS credentials use the host's
//   default credential chain (the EC2 instance role) and never enter the task.
// - Environment: the sandbox's env never enters RunTask (CloudTrail records the request verbatim and ecs:DescribeTasks can read it); it stays in the
//   control process's closure and rides each /exec request body over the tokened channel to the exec service.
// - Ownership and orphan reclaim: tasks carry sandpipe.repo (repo path hash) / sandpipe.run (this run's id) labels; reapOrphans stops this repo's tasks
//   left by other runs; with limits.issue set one more sandpipe.issue=<number> tag rides along (#545, for `sandpipe preview` to look the task up by
//   issue — the number only enters the tags). On the control process's exit (the SIGINT / SIGTERM capped cleanup, #570) the factory's stopRunTasks
//   stops this run's tasks in this repository (in-creation ones included), so no ever-billing orphan survives a control process that never comes back.
// - The preview lookup (#546, E3a-4): the factory carries findPreviewTask (duck-read by preview.ts through previewFinderOf) — it picks the
//   RUNNING task of this repository and issue by sandpipe.repo + sandpipe.issue and returns its privateIPv4Address and task ID; preview (#553)
//   reads the token file, starts preview.command in the background over the exec service, probes the port straight from the control machine
//   and prints http://<private-IP>:<port>.
// - The pre-reclaim checkpoint (E4b, #516): every checkpointS seconds during a session the task's new commits are
//   bundled with git bundle, pulled back over /file and fetched into the host's sidecar ref
//   refs/sandpipe/checkpoint/<ticket branch> (exec channel only — credentials never enter the task, ADR 0012 / 0015);
//   at the rerun's start ticket-branch.ts's adoptCheckpoint fast-forwards the sidecar ref into the ticket branch.
//   close stops the timer, waits the in-flight beat out (capped at 30 s), then stops the task (#532).
// - The per-command limit (#515): the factory's second, optional argument limits.commandS (injected from
//   runPolicy.timeouts.commandS by resolveProject — nothing to configure again in opts) gives exec a wall-clock
//   timeout — on timeout /exec is aborted, the exec service SIGKILLs the process group outright on the client's
//   disconnect, and 124 plus the [sandpipe] timeout line comes back; no podman-style TERM → grace → KILL, and a
//   process that setsid'd out of the group escapes it.
// - Internal mode (E3b-2, #556): with limits.networkMode "internal" RunTask switches to the stack's private subnets
//   and internal task security group (the #555 template) with no public IP, and the env gains HTTP(S)_PROXY / NO_PROXY
//   pointing at the host's allow-list proxy; the proxy runs on the host (startHostProxy in network.ts) and its address
//   comes from opts.proxyHost or IMDSv2 — and it binds only that address (#560: a failed bind errors out as "didn't come
//   up", never falling back to every interface); a child exiting after readiness drops the cache and the next sandbox
//   creation restarts it. The proxy address is no secret (the internal security group admits only the
//   task to it), so it may enter RunTask's environment overrides; the sandbox's taskEnv still never enters RunTask. With services
//   declared (E3b-3, #557) the sidecar images first pass internalServices in ecs-image.ts into the stack ECR's
//   pull-through-cache prefix (Docker Hub official images ride it automatically, ECR addresses pass through, other sources
//   error before the proxy starts), and the rewritten images feed the family hash.
// Use it in the config as `sandbox: await ecsSandbox(opts)`. @aws-sdk/client-ecs, @aws-sdk/client-ecr and @aws-sdk/client-cloudformation must be installed
// next to sandpipe (optional dependencies, not yet declared in package.json — see #507).
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { createIsolatedSandboxProvider, type SandboxProvider } from "@ai-hero/sandcastle";
import { findContainerfile } from "../lifecycle.ts";
import { sleepUntil } from "../limit-wait.ts";
import { configDir } from "../profile.ts";
import { trySh } from "../shell.ts";
import { t } from "../term.ts";
import { describeTimeout } from "./deadline.ts";
import { orphansOf, repoLabel, type ReapingSandboxFactory } from "./daytona.ts";
import { defaultAssetsDir, derivedContainerfile, ensureImage, ensureTaskDefinition, fargateSize, imageTag, internalServices, servicesHash8, type Arch, type Exec } from "./ecs-image.ts";
import { describeLimitHit, parseCounters } from "./podman.ts";
import type { RunPolicy } from "./policy.ts";
// network.ts 只导入 node 内置模块和 ../term.ts，值导入它不会形成循环（startHostProxy / proxyEnv，internal 模式 #556）。
// network.ts imports only node built-ins and ../term.ts, so a value import makes no cycle (startHostProxy / proxyEnv, internal #556).
import { proxyEnv, startHostProxy, type NetworkMode } from "./network.ts";
// hasDeclaredServices 是值导入（create 里判 limits.services）；sandbox/services.ts 不回导本模块，没有循环。
// hasDeclaredServices is a value import (create judges limits.services); sandbox/services.ts imports nothing back here, so no cycle.
import { hasDeclaredServices } from "./services.ts";
// ecs-token-file.ts 只导入 node 内置模块和 ../term.ts，值导入不会成环（令牌落盘，#553）。
// ecs-token-file.ts imports only node built-ins and ../term.ts, so the value import makes no cycle (the token file, #553).
import { removeEcsToken, taskIdOf, writeEcsToken } from "./ecs-token-file.ts";
import type { ResolvedServices } from "../services.ts";

/**
 * ECS 沙箱的纯数据标记（#510，ADR 0015「能力档位」）：挂在工厂的 `ecs` 字段上，`checkCapabilities` 据此识别 ECS 并按
 * 任务定义判 cpus / memoryMb。stack 是配置里的栈名、region 是实际生效的区域；cpuUnits / memoryMiB 取自任务定义
 *（DescribeTaskDefinition 的字符串转数字，缺了留 undefined——比不了算 unsupported）。
 * The ECS sandbox's plain-data marker (#510, ADR 0015 "capability tiers"): it rides the factory's `ecs` field, by which
 * `checkCapabilities` recognizes ECS and judges cpus / memoryMb against the task definition. The stack is the configured
 * stack name and the region the effective one; cpuUnits / memoryMiB come from the task definition (DescribeTaskDefinition's
 * strings converted to numbers; a missing one stays undefined — what can't be compared counts as unsupported).
 */
export type EcsInfo = {
  stack: string;
  region?: string;
  cpuUnits?: number;
  memoryMiB?: number;
  /**
   * 用户自己给了 taskDefinition（#544）：resolveProject 据此判「给了 taskDefinition 又配 isolation.services」的配置错误（辅助容器
   * 注入不进用户自己的任务定义）。没给时不写这个键。
   * The caller supplied their own taskDefinition (#544): resolveProject uses it to flag the "taskDefinition plus isolation.services"
   * config error (sidecars can't be injected into a caller-supplied task definition). Absent when none was given.
   */
  customTaskDefinition?: boolean;
};

/**
 * exec 的时长限制（#515）：resolveProject 包工厂时从 runPolicy.timeouts 注入，用户不用在 `ecsSandbox(opts)` 里再配一遍
 *（本议题 decided 评论选的方案：值只配一处，不动 `EcsSandboxOptions`）。
 * exec's time limits (#515): injected from runPolicy.timeouts when resolveProject wraps the factory, so the user doesn't
 * configure them again in `ecsSandbox(opts)` (this ticket's decided comment's choice: the value is configured once, and
 * `EcsSandboxOptions` stays untouched).
 */
export type EcsExecLimits = {
  commandS?: number;
  /**
   * 单个议题时长（#570，秒）：resolveProject 从 runPolicy.timeouts.ticketS 注入，经任务环境变量 SANDPIPE_EXEC_IDLE_MS 传给
   * 执行服务当空闲兜底寿命——没有进行中的请求且这段时间没收到请求就自行退出（退出即任务结束，防孤儿任务一直计费）；
   * 没配时 3600 秒。
   * The per-ticket duration (#570, seconds): injected from runPolicy.timeouts.ticketS by resolveProject and handed to
   * the exec service as its idle fallback lifetime through the task env SANDPIPE_EXEC_IDLE_MS — with no request in
   * flight and nothing received for this span it exits on its own (the task ends with it, so an orphaned task stops
   * billing); 3600 seconds when unset.
   */
  ticketS?: number;
  /**
   * 声明的服务（#544，resolveServices 解析后的 isolation.services）：有声明时第一次 create 才按服务哈希注册带辅助容器的族
   * （工厂期的注册不知道 limits，仍是不带哈希的基础族，decided 评论 1 选项 A）。辅助容器的值从不进 RunTask 覆盖。
   * The declared services (#544, isolation.services after resolveServices): with any declared, the first create registers the
   * sidecar-carrying family by the services hash (the factory-time registration knows nothing of limits and stays the hashless
   * base family, decided comment 1 option A). Sidecar values never enter the RunTask overrides.
   */
  services?: ResolvedServices;
  /**
   * 议题号（#545，E3a-3）：只进 RunTask 的 tags（sandpipe.issue=<议题号>，供 `sandpipe preview` 按议题号反查任务），不进任务定义、
   * 不进容器环境变量。没有就是不打这条标签。
   * The issue number (#545, E3a-3): only enters RunTask's tags (sandpipe.issue=<number>, for `sandpipe preview` to look the
   * task up by issue), never the task definition or the container env. Without it no such tag.
   */
  issue?: string;
  /**
   * 网络模式（#556，E3b-2）：resolveProject 从 runPolicy.network.mode 注入（#515 时长的同一先例——值只在 runPolicy
   * 配一处）。为 "internal" 时 RunTask 用栈输出的私有子网和 internal 任务安全组、不配公网 IP，环境变量加指向宿主机
   * 白名单代理的 HTTP(S)_PROXY；没配或 "default" 时 RunTask 与原来完全相同。
   * The network mode (#556, E3b-2): injected from runPolicy.network.mode by resolveProject (the same #515 precedent —
   * the value is configured once, in runPolicy). With "internal" RunTask uses the stack's private subnets and internal
   * task security group with no public IP, and the env gains HTTP(S)_PROXY pointing at the host allow-list proxy;
   * unset or "default" leaves RunTask exactly as before.
   */
  networkMode?: NetworkMode;
};

/**
 * 带 ECS 标记的工厂：`ecsSandbox` 的返回类型，只加字段、向后兼容。第二个可选参数是时长限制（#515）——
 * resolveProject 传 `runPolicy.timeouts.commandS`；不传（或 commandS 没配）时 exec 没有单条命令超时。
 * The factory with the ECS marker: `ecsSandbox`'s return type, additive and backward compatible. The second, optional
 * parameter is the time limits (#515) — resolveProject passes `runPolicy.timeouts.commandS`; without it (or with
 * commandS unset) exec carries no per-command timeout.
 */
export type EcsSandboxFactory = ((env: Record<string, string>, limits?: EcsExecLimits) => SandboxProvider) &
  Pick<ReapingSandboxFactory, "reapOrphans"> & {
    ecs: EcsInfo;
    /**
     * 按议题号反查本仓库正在跑的任务（#546，E3a-4）：`sandpipe preview` 在 ECS 下用它拿任务私有 IP 和任务 ID（#553，拼令牌
     * 文件的路径），不命中返回 undefined。
     * Looks this repository's running task up by issue (#546, E3a-4): `sandpipe preview` uses it under ECS for the task's
     * private IP and task ID (#553, for the token file's path); undefined when nothing matches.
     */
    findPreviewTask: (issue: string) => Promise<{ ip: string; taskId: string } | undefined>;
    /**
     * 退出收尾（#570）：控制进程收到 SIGINT / SIGTERM 时由 main 的 beforeExit 调用，停掉本次运行在本仓库建的任务
     * （含创建中、尚未交还给调用方的）。本模块不自己注册信号——那会绕过 onInterrupt 的退出桩，await 跑不完。
     * The exit cleanup (#570): called from main's beforeExit when the control process gets SIGINT / SIGTERM, stopping
     * this run's tasks created in this repository (in-creation, not-yet-handed-over ones included). This module
     * registers no signal of its own — that would bypass onInterrupt's exit stub and the await would never finish.
     */
    stopRunTasks: () => Promise<void>;
    /**
     * 列本仓库 RUNNING 的任务（#1256，gc 的远端沙箱候选）：id 是 taskArn、labels 是任务标签表，只列 sandpipe.repo
     * 等于本仓库的（别的 run 的也在内，交不交付由 gc 按本地交付状态判）。
     * Lists this repo's RUNNING tasks (#1256, gc's remote-sandbox candidates): id is the taskArn, labels the task's
     * label table; only sandpipe.repo-matching ones (other runs' included — delivered or not is gc's call, by the
     * local delivery state).
     */
    listOwned: () => Promise<{ id: string; labels: Record<string, string> }[]>;
    /**
     * 回收一个任务（#1256，gc 用）：停任务并删令牌文件，返回值表示停没停成。
     * Reclaims one task (#1256, gc's entry): stops it and drops its token file, returning whether the stop succeeded.
     */
    reclaim: (id: string) => Promise<boolean>;
  };

/**
 * 鸭子类型读工厂上的 `ecs` 标记：不是对象、没带标记就 undefined（Podman / 其他自定义 provider）。
 * main.ts 和 doctor.ts 用它把 ECS 的信息传给 checkCapabilities，不必 instanceof 任何类。
 * Duck-reads the factory's `ecs` marker: undefined when the value isn't an object carrying it (Podman / other custom
 * providers). main.ts and doctor.ts pass the ECS info into checkCapabilities through it, without instanceof on any class.
 */
export function ecsInfoOf(factory: unknown): EcsInfo | undefined {
  // 工厂是函数（typeof "function"），对象只是另一种可能；两种之外都不是标记的载体。
  // The factory is a function (typeof "function"); an object is the other possibility — anything else can't carry the marker.
  if (typeof factory !== "function" && (typeof factory !== "object" || factory === null)) return undefined;
  const ecs = (factory as { ecs?: unknown }).ecs;
  if (typeof ecs !== "object" || ecs === null) return undefined;
  return ecs as EcsInfo;
}

/**
 * 鸭子类型读工厂上的 `findPreviewTask`（`sandpipe preview` 在 ECS 下按议题号反查任务，#546）：不是带这个方法的函数 /
 * 对象就 undefined（Podman / 其他自定义 provider）。preview.ts 不能静态值导入本模块（会和 profile.ts 成环），经动态
 * import 取这个函数。
 * Duck-reads the factory's `findPreviewTask` (how `sandpipe preview` looks a task up by issue under ECS, #546): undefined
 * unless the value is a function / object carrying the method (Podman / other custom providers). preview.ts can't
 * statically value-import this module (it would cycle with profile.ts), so it takes this function via a dynamic import.
 */
export function previewFinderOf(factory: unknown): ((issue: string) => Promise<{ ip: string; taskId: string } | undefined>) | undefined {
  // 与 ecsInfoOf 同一种载体判断：函数或对象都可能是工厂，其余不可能是。 / The same carrier check as ecsInfoOf: a
  // function or an object may be the factory; anything else can't be.
  if (typeof factory !== "function" && (typeof factory !== "object" || factory === null)) return undefined;
  const find = (factory as { findPreviewTask?: unknown }).findPreviewTask;
  return typeof find === "function" ? (find as (issue: string) => Promise<{ ip: string; taskId: string } | undefined>) : undefined;
}

/** ECS API 的字符串数字（"2048"）转 number；空 / 非有限值留 undefined。 / An ECS API string number ("2048") to number; empty / non-finite stays undefined. */
function asNumber(value: string | undefined): number | undefined {
  // Number("") 是 0，空串要先挡掉。 / Number("") is 0, so the empty string is ruled out first.
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** 任务里的工作目录（.sandcastle/Containerfile 的 WORKDIR 是 /home/agent）。 / The work directory inside the task (the Containerfile's WORKDIR is /home/agent). */
const WORKTREE = "/home/agent/workspace";
/** 执行服务端口（任务安全组只放行 7000）。 / The exec service port (the task security group only admits 7000). */
const EXEC_PORT = 7000;
/**
 * exec 用的 cgroup 计数命令（#535）：两个文件都 cat、stderr 丢弃——缺的那个只会让 cat 非零退出，输出照样解析（不看
 * 退出码）。Fargate（platform 1.4）是 cgroup v1，容器里没有 /sys/fs/cgroup/memory.events，oom_kill 计数在
 * /sys/fs/cgroup/memory/memory.oom_control（真机验证，见 PR #537 的打回评论）；该文件里的 oom_kill_disable / under_oom
 * 行不会被 parseCounters 的 ^oom_kill (\d+)$ 误匹配。ECS 不配 pids，不读 pids.events——所以不和 podman 的 COUNTERS_CMD
 * 共用一条命令，parseCounters / describeLimitHit 仍然复用。
 * The cgroup counters command for exec (#535): both files are cat'ed with stderr dropped — a missing one only makes cat exit
 * non-zero; the output is parsed regardless (the exit code isn't consulted). Fargate (platform 1.4) is cgroup v1: the container
 * has no /sys/fs/cgroup/memory.events; the oom_kill counter lives in /sys/fs/cgroup/memory/memory.oom_control (verified on a
 * real task — see the send-back review on PR #537). That file's oom_kill_disable / under_oom lines can't be mis-matched by
 * parseCounters's ^oom_kill (\d+)$. ECS configures no pids, so pids.events isn't read — hence no shared command with podman's
 * COUNTERS_CMD, while parseCounters / describeLimitHit stay shared.
 */
const ECS_COUNTERS_CMD = "cat /sys/fs/cgroup/memory.events /sys/fs/cgroup/memory/memory.oom_control 2>/dev/null";

/** 本进程的运行 ID（标签用）。 / This process's run id (for labels). */
const RUN_ID = randomUUID();

export type EcsSandboxOptions = {
  /** CloudFormation 栈名（deploy/aws/ecs-sandbox.yaml 部署），Outputs 给集群、子网、任务安全组。 / The CloudFormation stack name (deployed from deploy/aws/ecs-sandbox.yaml); its Outputs carry the cluster, subnets and task security group. */
  stack: string;
  /** AWS 区域，默认环境变量 AWS_REGION。 / The AWS region, default the AWS_REGION env var. */
  region?: string;
  /** 已推好的镜像；必须和任务定义里某个容器的 image 一致（用来定 containerOverrides 的容器名，对不上就报错）。不给时按 Containerfile 内容哈希自动构建推送（ecs-image.ts，需要宿主机有 podman 或 docker）。 / The already-pushed image; it must equal some container's image in the task definition (that picks the containerOverrides name — a mismatch errors out). When absent the image is built and pushed automatically by content hash (ecs-image.ts; the host needs podman or docker). */
  image?: string;
  /** 任务定义（族名或完整 ARN；控制进程的策略只允许族名 sandpipe / sandpipe-*）。不给时按镜像和大小自动注册（族名 sandpipe-<仓库哈希前 8 位>）。 / The task definition (family or full ARN; the control-process policy only admits the sandpipe / sandpipe-* families). When absent one is registered automatically from the image and sizes (the family sandpipe-<first 8 of the repo hash>). */
  taskDefinition?: string;
  /** 自动构建用的 Containerfile，默认 `.sandcastle/Containerfile`（相对当前目录）。 / The Containerfile for the automatic build, default `.sandcastle/Containerfile` (relative to cwd). */
  containerfile?: string;
  /** 镜像 / 任务架构，默认 arm64（ADR 0015）。 / The image / task architecture, arm64 by default (ADR 0015). */
  arch?: Arch;
  /** 任务定义的 cpu / 内存（配了 runPolicy.resources 就传它），向上取到 Fargate 合法组合，默认 2 vCPU / 4096 MB。 / The task definition's cpu / memory (pass runPolicy.resources when configured), rounded up to a legal Fargate combination; default 2 vCPU / 4096 MB. */
  resources?: RunPolicy["resources"];
  /** 任务要不要公有 IP，默认 true（ADR 0015 第一版：公有子网、出站不限）。 / Whether the task gets a public IP, default true (ADR 0015 first cut: public subnet, unrestricted egress). */
  assignPublicIp?: boolean;
  /** 从 RunTask 到执行服务 /health 通的总超时（秒），默认 300。 / The total timeout (seconds) from RunTask to the exec service answering /health, default 300. */
  readyTimeoutS?: number;
  /** 用 Fargate Spot 容量，默认 false（按需 FARGATE，ADR 0015「计费方式」）：为真时 RunTask 改走 FARGATE_SPOT 容量提供者策略、不发 launchType；任务被 Spot 回收时按「沙箱被外部终止」处理——不算 agent 失败、不占普通临时错误的重试次数（lifecycle.ts 单独最多重跑 SPOT_RERUN_LIMIT 次）。回收前任务里的提交由 checkpointS 的 checkpoint 拉回保住（E4b，#516）。 / Run on Fargate Spot capacity, default false (on-demand FARGATE, ADR 0015 "billing"): when true, RunTask uses a FARGATE_SPOT capacity-provider strategy and sends no launchType; a Spot reclaim is treated as the sandbox being terminated from outside — not an agent failure, and it never eats the ordinary transient retries (lifecycle.ts reruns at most SPOT_RERUN_LIMIT times on its own count). Commits still sitting in the task before a reclaim are saved by the checkpointS checkpoint (E4b, #516). */
  spot?: boolean;
  /** 会话中每隔这么久把任务里的新提交经执行通道拉回宿主机（任务里 `git bundle`，宿主机 fetch 进旁路 ref `refs/sandpipe/checkpoint/<议题分支>`，只快进、不碰议题分支），Spot 回收后的整步重跑由 `adoptCheckpoint` 从议题分支续跑；默认 300 秒，0 关闭。上游 syncOut 用 format-patch 重放同步回宿主机，第一个会话之后提交 SHA 会变，那时的 checkpoint 不能快进、只记警告不覆盖。 / Every this many seconds during a session the task's new commits are pulled back to the host over the exec channel (`git bundle` in the task, fetched on the host into the sidecar ref `refs/sandpipe/checkpoint/<ticket branch>` — fast-forward only, the ticket branch untouched); after a Spot reclaim the whole-step rerun resumes from the ticket branch via `adoptCheckpoint`. Default 300 seconds; 0 disables. Upstream syncOut replays sync-backs as format patches, so commit SHAs change after the first session — checkpoints from then on can't fast-forward and only warn, never overwrite. */
  checkpointS?: number;
  /**
   * internal 模式（#556）下任务访问代理用的控制进程地址（HTTP(S)_PROXY 里的主机）；不填时从 EC2 实例元数据
   * （IMDSv2）取 local-ipv4。在容器里跑控制进程时 IMDS 的 hop limit 够不到，要显式给。代理也绑在这个地址上
   * （#560）：必须是本机绑得上的地址，控制进程在容器里跑时要用 host 网络，绑不上时报「宿主机白名单代理没起来」。
   * 这是公开类型上的可选新增，老配置不填照常跑。 / The control process's address tasks use to reach the proxy under
   * internal (#556, the host in HTTP(S)_PROXY); absent means the EC2 instance metadata (IMDSv2) supplies local-ipv4. With
   * the control process running in a container IMDS's hop limit can't reach it — pass it explicitly. The proxy also binds
   * to this address (#560): it must be locally bindable (host networking when the control process runs in a container —
   * a failed bind surfaces as "the host allow-list proxy didn't come up"). An optional addition to a public type;
   * older configs run unchanged without it.
   */
  proxyHost?: string;
};

// 真 SDK 的类型没装（可选依赖），本地只声明用到的最小形状。
// The real SDK's types aren't installed (optional dependency), so only the minimal shapes in use are declared locally.

export type RunTaskInput = {
  cluster?: string;
  taskDefinition?: string;
  launchType?: string;
  capacityProviderStrategy?: { capacityProvider: string; weight?: number }[];
  count?: number;
  networkConfiguration?: { awsvpcConfiguration?: { subnets?: string[]; securityGroups?: string[]; assignPublicIp?: string } };
  overrides?: { containerOverrides?: { name?: string; environment?: { name: string; value: string }[] }[] };
  tags?: { key: string; value: string }[];
};
export type DescribeTasksInput = { cluster?: string; tasks?: string[]; include?: string[] };
export type ListTasksInput = { cluster?: string; desiredStatus?: string; nextToken?: string };
export type StopTaskInput = { cluster?: string; task?: string; reason?: string };
export type RegisterTaskDefinitionInput = {
  family?: string;
  requiresCompatibilities?: string[];
  networkMode?: string;
  cpu?: string;
  memory?: string;
  executionRoleArn?: string;
  runtimePlatform?: { cpuArchitecture?: string; operatingSystemFamily?: string };
  containerDefinitions?: TaskContainerDefinition[];
};

/**
 * RegisterTaskDefinition 的一个容器定义：#544 前只用到主容器的字段（name / image / essential / portMappings / logConfiguration），
 * 辅助容器（#544）还要健康检查（healthCheck）、启动依赖（dependsOn）、环境变量（environment，postgres 的 trust 认证）和自定义
 * command（redis 关持久化）。
 * One of RegisterTaskDefinition's container definitions: before #544 only the main container's fields were used (name / image /
 * essential / portMappings / logConfiguration); the sidecars (#544) also need the health check (healthCheck), the startup dependency
 * (dependsOn), environment variables (environment, postgres's trust auth) and a custom command (redis with persistence off).
 */
export type TaskContainerDefinition = {
  name?: string;
  image?: string;
  essential?: boolean;
  portMappings?: { containerPort?: number }[];
  logConfiguration?: { logDriver?: string; options?: Record<string, string> };
  healthCheck?: { command?: string[]; interval?: number; timeout?: number; retries?: number; startPeriod?: number };
  dependsOn?: { containerName?: string; condition?: string }[];
  environment?: { name?: string; value?: string }[];
  command?: string[];
};

/** AWS 命令对象的最小形状。 / The minimal shape of an AWS command object. */
export type AwsCommand = { readonly input?: unknown };
/** AWS 客户端的最小形状：只用 send(command)。 / The minimal shape of an AWS client: only send(command). */
export type AwsClient = { send(command: AwsCommand): Promise<unknown> };
export type EcsModule = {
  ECSClient: new (config: { region?: string }) => AwsClient;
  RunTaskCommand: new (input: RunTaskInput) => AwsCommand;
  DescribeTasksCommand: new (input: DescribeTasksInput) => AwsCommand;
  StopTaskCommand: new (input: StopTaskInput) => AwsCommand;
  ListTasksCommand: new (input: ListTasksInput) => AwsCommand;
  DescribeTaskDefinitionCommand: new (input: { taskDefinition?: string }) => AwsCommand;
  RegisterTaskDefinitionCommand: new (input: RegisterTaskDefinitionInput) => AwsCommand;
};
export type BatchGetImageInput = { repositoryName?: string; imageIds?: { imageTag?: string }[] };
export type EcrModule = {
  ECRClient: new (config: { region?: string }) => AwsClient;
  BatchGetImageCommand: new (input: BatchGetImageInput) => AwsCommand;
  GetAuthorizationTokenCommand: new (input?: { registryIds?: string[] }) => AwsCommand;
};
type CfnModule = {
  CloudFormationClient: new (config: { region?: string }) => AwsClient;
  DescribeStacksCommand: new (input: { StackName?: string }) => AwsCommand;
};

/** 测试注入：假客户端 / 命令类、仓库根、执行服务地址、轮询间隔。 / Test injection: fake clients / command classes, repo root, exec-service endpoint, poll interval. */
export type EcsSandboxDeps = {
  /** 建好的 ECS 客户端（不给就用 ecsSdk 构造）。 / A ready ECS client (built from ecsSdk when absent). */
  ecs?: AwsClient;
  /** @aws-sdk/client-ecs 的替代（命令类）。 / A stand-in for @aws-sdk/client-ecs (command classes). */
  ecsSdk?: EcsModule;
  /** 建好的 CloudFormation 客户端。 / A ready CloudFormation client. */
  cfn?: AwsClient;
  /** @aws-sdk/client-cloudformation 的替代（命令类）。 / A stand-in for @aws-sdk/client-cloudformation (command classes). */
  cfnSdk?: CfnModule;
  /** 建好的 ECR 客户端（自动构建镜像时用）。 / A ready ECR client (for the automatic image build). */
  ecr?: AwsClient;
  /** @aws-sdk/client-ecr 的替代（命令类）。 / A stand-in for @aws-sdk/client-ecr (command classes). */
  ecrSdk?: EcrModule;
  /** 命令执行器（podman / docker 的 login / build / push），默认 ecs-image.ts 的 spawnExec。 / The command runner (podman / docker's login / build / push); default ecs-image.ts's spawnExec. */
  exec?: Exec;
  /** assets 目录（执行服务脚本所在），默认按本模块位置推；测试指到仓库的 assets/。 / The assets dir (holding the exec-service script), derived from this module's location by default; tests point it at the repo's assets/. */
  assetsDir?: string;
  /** 仓库根（仓库标签用），默认当前目录。 / The repo root (for the repo label), default cwd. */
  root?: string;
  /** 执行服务地址；只在拿到任务 IP 之后才调（测试里服务要等 RunTask 送出令牌 sha256 后才起、那时才知道端口）。 / The exec service's base URL; called only after the task IP is known (the test service starts once RunTask hands over the token sha256 — only then is its port known). */
  endpoint?: (ip: string) => string;
  /** 轮询间隔毫秒，默认 1000。 / The poll interval in milliseconds, default 1000. */
  pollMs?: number;
  /** Spot 回收确认（exec 断开后的 DescribeTasks 轮询）的间隔毫秒，默认 2000。 / The interval of the Spot-reclaim confirmation (the DescribeTasks poll after /exec severs), in milliseconds, default 2000. */
  spotPollMs?: number;
  /** Spot 回收确认的轮询总时长毫秒，默认 30000；到上限还没等到 stopCode 就按原错误抛出。 / The total budget of the Spot-reclaim confirmation poll, in milliseconds, default 30000; past it with no stopCode the original error is thrown. */
  spotPollBudgetMs?: number;
  /** checkpoint 定时器间隔毫秒（E4b，#516），默认 checkpointS（300 秒）×1000；测试注入用。 / The checkpoint timer interval in milliseconds (E4b, #516), default checkpointS (300 s) ×1000; for test injection. */
  checkpointMs?: number;
  /** close 等在跑 checkpoint tick 的上限毫秒（#532），默认 30000；tick 挂在死任务上时 close 也要能回来。测试注入用。 / The cap, in milliseconds, on close's wait for the in-flight checkpoint tick (#532), default 30000; a beat stuck on a dead task must not wedge close. For test injection. */
  ckptCloseWaitMs?: number;
  /** 任务里的工作目录，只给测试用（指到临时目录，免得在宿主机上真去建它），默认 /home/agent/workspace。 / The workdir inside the task, for tests only (points at a temp dir so the host never actually creates it), default /home/agent/workspace. */
  workdir?: string;
  /**
   * internal 模式（#556）起宿主机白名单代理，默认 network.ts 的 startHostProxy；o.host 是代理要绑的控制进程地址（#560，
   * 见 proxyHost）。测试注入假的，不起真实子进程。
   * Starts the host allow-list proxy for internal (#556), default network.ts's startHostProxy; o.host is the control-process
   * address the proxy binds to (#560, see proxyHost). Tests inject a fake so no real child spawns.
   */
  startProxy?: (o: { hostRepoPath: string; host: string }) => Promise<{ port: number }>;
  /**
   * internal 模式（#556）取控制进程地址，默认走 IMDSv2 读 local-ipv4（imdsLocalIpv4）；测试注入假的，不访问 169.254.169.254。
   * The control process's address for internal (#556), default local-ipv4 read over IMDSv2 (imdsLocalIpv4); tests inject a fake so 169.254.169.254 is never touched.
   */
  controllerIp?: () => Promise<string>;
  /**
   * 令牌文件的环境（#553）：`XDG_STATE_HOME` 从这里读，缺省 process.env；测试指到临时目录，免得写进真实的
   * `~/.local/state`。
   * The token-file env (#553): `XDG_STATE_HOME` reads from here, defaulting to process.env; tests point it at a temp
   * dir so the real `~/.local/state` is never written.
   */
  stateEnv?: NodeJS.ProcessEnv;
};

type StackSummary = { Outputs?: { OutputKey?: string; OutputValue?: string }[] };

/**
 * internal 模式（#556）取控制进程的私有地址：IMDSv2 先 PUT 换令牌、再 GET local-ipv4，两步各带约 2 秒超时
 * （IMDS 不可达时不挂住建沙箱）。取不到时抛中英错误并提示改配 proxyHost——在容器里跑控制进程时 IMDS 的
 * hop limit 为 1，够不到实例元数据。
 * The control process's private address for internal (#556): IMDSv2 PUTs for a token, then GETs local-ipv4, both
 * steps with a ~2 s timeout (an unreachable IMDS never wedges sandbox creation). A failure throws a bilingual error
 * hinting proxyHost — with the control process in a container IMDS's hop limit of 1 can't reach the instance metadata.
 */
async function imdsLocalIpv4(): Promise<string> {
  const base = "http://169.254.169.254";
  const fail = (e: unknown): Error =>
    new Error(
      t(
        `从 EC2 实例元数据（IMDSv2）取 local-ipv4 失败（${String(e)}）：internal 模式的任务要经控制进程的私有 IP 连代理；在容器里跑控制进程时 IMDS 取不到，给 ecsSandbox({ proxyHost: "<控制进程地址>" })`,
        `Reading local-ipv4 from the EC2 instance metadata (IMDSv2) failed (${String(e)}): an internal-mode task reaches the proxy via the control process's private IP; inside a container the IMDS is unreachable — pass ecsSandbox({ proxyHost: "<control-process address>" })`,
      ),
    );
  let text: string;
  try {
    // IMDSv2：不放令牌的请求被实例元数据服务拒绝（可配置成强制）。 / IMDSv2: the instance metadata service
    // rejects token-less requests (and can be set to require them).
    const tokenRes = await fetch(`${base}/latest/api/token`, {
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
      signal: AbortSignal.timeout(2000),
    });
    const token = await tokenRes.text();
    const ipRes = await fetch(`${base}/latest/meta-data/local-ipv4`, {
      headers: { "X-aws-ec2-metadata-token": token },
      signal: AbortSignal.timeout(2000),
    });
    if (!ipRes.ok) throw new Error(`HTTP ${ipRes.status}`);
    text = (await ipRes.text()).trim();
  } catch (e: unknown) {
    throw fail(e);
  }
  if (text === "") throw fail(new Error("empty local-ipv4"));
  return text;
}
type TaskSummary = {
  taskArn?: string;
  lastStatus?: string;
  desiredStatus?: string;
  stoppedReason?: string;
  stopCode?: string;
  containers?: { reason?: string }[];
  attachments?: { details?: { name?: string; value?: string }[] }[];
  tags?: { key?: string; value?: string }[];
};

/** Spot 回收停止的文案特征（stoppedReason 里，AWS 的说法不止一种）。 / The wording marks of a Spot-reclaim stop (in stoppedReason; AWS phrases it more than one way). */
const SPOT_STOPPED_REASON = /SpotInterruption|Spot Task was interrupted/i;
/** 任务是不是因 Fargate Spot 回收停止（E4，#501）：stopCode 是 SpotInterruption，或 stoppedReason 带 Spot 中断文案。 / Whether the task stopped because Fargate Spot reclaimed it (E4, #501): stopCode SpotInterruption, or a stoppedReason carrying the Spot-interruption wording. */
const spotStopped = (task: TaskSummary): boolean =>
  task.stopCode === "SpotInterruption" || SPOT_STOPPED_REASON.test(task.stoppedReason ?? "");
/**
 * 回收标记行：lifecycle.ts 的 spotReclaimedLine 按这段文案认（那边另留一份正则，标记文案是两个模块间的稳定契约）。
 * The reclaim marker line: lifecycle.ts's spotReclaimedLine matches this wording (it keeps its own copy of the regex; the
 * marker wording is a stable contract between the two modules).
 */
const spotReclaimedMark = () =>
  t("[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）", "[sandpipe] Fargate Spot reclaimed the sandbox task (SpotInterruption)");

/**
 * 建 ECS 沙箱 provider 工厂（配置里 `sandbox: await ecsSandbox(opts)`）。async 是因为要先加载两个 AWS SDK 模块、读栈 Outputs、
 * 查任务定义里的容器名。凭据走宿主机默认凭据链（EC2 实例角色），代码里不碰。
 * Builds the ECS sandbox provider factory (`sandbox: await ecsSandbox(opts)` in the config). Async because the two AWS SDK modules load first, then the
 * stack Outputs are read and the task definition's container name resolved. Credentials use the host's default credential chain (the EC2 instance role);
 * this code never touches them.
 */
export async function ecsSandbox(o: EcsSandboxOptions, deps: EcsSandboxDeps = {}): Promise<EcsSandboxFactory> {
  // 模块名放变量里：可选依赖（#507 才声明进 package.json），类型检查和打包都不去解析它；SDK 从 sandpipe 自己所在的位置解析，
  // 所以要和 sandpipe 装在一起，只装在项目里而用 pnpm dlx 跑是找不到的。
  // The module names sit in variables: optional dependencies (declared in package.json only by #507) that neither the type check nor the bundle resolves.
  // The SDK resolves from where sandpipe itself lives, so it must sit next to sandpipe: installing it in the project but running via pnpm dlx won't find it.
  const ecsName = "@aws-sdk/client-ecs";
  const ecrName = "@aws-sdk/client-ecr";
  const cfnName = "@aws-sdk/client-cloudformation";
  const hint = () =>
    t(
      "用 ECS 沙箱要把 @aws-sdk/client-ecs、@aws-sdk/client-ecr 和 @aws-sdk/client-cloudformation 和 sandpipe 装在一起：pnpm dlx --package sandpipe --package @aws-sdk/client-ecs --package @aws-sdk/client-ecr --package @aws-sdk/client-cloudformation sandpipe run；或在项目里 pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-ecr @aws-sdk/client-cloudformation 后用 pnpm exec sandpipe run",
      "The ECS sandbox needs @aws-sdk/client-ecs, @aws-sdk/client-ecr and @aws-sdk/client-cloudformation installed next to sandpipe: pnpm dlx --package sandpipe --package @aws-sdk/client-ecs --package @aws-sdk/client-ecr --package @aws-sdk/client-cloudformation sandpipe run, or pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-ecr @aws-sdk/client-cloudformation in the project and use pnpm exec sandpipe run",
    );
  const ecsMod = (deps.ecsSdk ?? (await import(ecsName).catch(() => {
    throw new Error(hint());
  }))) as EcsModule;
  const cfnMod = (deps.cfnSdk ?? (await import(cfnName).catch(() => {
    throw new Error(hint());
  }))) as CfnModule;
  const region = o.region ?? process.env.AWS_REGION;
  const ecs = deps.ecs ?? new ecsMod.ECSClient(region ? { region } : {});
  const cfn = deps.cfn ?? new cfnMod.CloudFormationClient(region ? { region } : {});
  const pollMs = deps.pollMs ?? 1000;
  const spotPollMs = deps.spotPollMs ?? 2000;
  const spotPollBudgetMs = deps.spotPollBudgetMs ?? 30_000;
  const checkpointMs = deps.checkpointMs ?? (o.checkpointS ?? 300) * 1000;
  const ckptCloseWaitMs = deps.ckptCloseWaitMs ?? 30_000;
  const workdir = deps.workdir ?? WORKTREE;
  const stateEnv = deps.stateEnv ?? process.env;
  const root = deps.root ?? process.cwd();
  const repo = repoLabel(root);
  // 本次运行建了还没收尾的任务 ARN（#570 退出收尾用）：RunTask 一返回就加、就绪失败与 close 删。ListTasks 可能还看不到
  // 刚建的任务，所以退出收尾取它与标签筛选结果的并集。shuttingDown 置位后新 RunTask 拿到 taskArn 就地停、抛错。
  // This run's created-but-not-yet-wound-down task ARNs (for #570's exit cleanup): added as soon as RunTask returns,
  // removed on ready-failure and close. ListTasks may not see a just-created task yet, so the exit cleanup unions these
  // with the label-filtered listing. Once shuttingDown is set, a fresh RunTask stops its task in place and throws.
  const live = new Set<string>();
  let shuttingDown = false;
  // 地址在拿到任务 IP 之后才解析（见 deps.endpoint）。 / The address resolves only after the task IP (see deps.endpoint).
  const endpointOf = deps.endpoint ?? ((ip: string) => `http://${ip}:${EXEC_PORT}`);

  // 栈 Outputs → 集群、子网、任务安全组。 / Stack Outputs → cluster, subnets, task security group.
  const stacks = (await cfn.send(new cfnMod.DescribeStacksCommand({ StackName: o.stack }))) as { Stacks?: StackSummary[] };
  const outputs = new Map(
    (stacks.Stacks?.[0]?.Outputs ?? []).flatMap((x) => (x.OutputKey != null && x.OutputValue != null ? ([[x.OutputKey, x.OutputValue]] as const) : [])),
  );
  const cluster = outputs.get("ClusterArn");
  const securityGroup = outputs.get("TaskSecurityGroupId");
  const subnets = (outputs.get("SubnetIds") ?? "").split(",").filter(Boolean);
  if (!cluster || !securityGroup || subnets.length === 0) {
    throw new Error(
      t(
        `栈 ${o.stack} 的 Outputs 缺 ClusterArn / TaskSecurityGroupId / SubnetIds，先按 docs/config 的「ECS sandbox (deployment)」一节部署`,
        `Stack ${o.stack}'s Outputs lack ClusterArn / TaskSecurityGroupId / SubnetIds; deploy it per the "ECS sandbox (deployment)" section of docs/config first`,
      ),
    );
  }
  const repositoryUri = outputs.get("RepositoryUri");
  const executionRoleArn = outputs.get("ExecutionRoleArn");
  const logGroupName = outputs.get("LogGroupName");
  // internal 模式（#556）要的另两个输出：#555 之前的旧栈没有它们，default 模式照常工作，所以不进上面的必填检查
  //（否则没升级模板的旧栈连 default 也会报错）。参数留空时 PrivateSubnetIds 的输出是空串，split + trim + filter
  // 之后是空数组——当作缺失。
  // The two outputs internal mode (#556) also needs: stacks older than #555 lack them while default keeps working, so
  // they stay out of the required check above (otherwise an un-upgraded old stack would fail even on default). With the
  // parameter left empty PrivateSubnetIds exports the empty string; after split + trim + filter that's an empty array —
  // treated as missing.
  const internalSecurityGroup = outputs.get("InternalTaskSecurityGroupId");
  const privateSubnets = (outputs.get("PrivateSubnetIds") ?? "").split(",").map((s) => s.trim()).filter(Boolean);

  // 镜像与任务定义的解析（E1d，#498）：都不给时走自动构建 + 自动注册；只给 image 时为它自动注册；只给 taskDefinition 不给 image 是配置错误。
  // Resolving the image and task definition (E1d, #498): neither given means the automatic build + registration; image alone
  // auto-registers for it; taskDefinition without image is a config error.
  let image = o.image;
  let taskDefinition = o.taskDefinition;
  let containerName: string | undefined;
  // 任务定义的 CPU / 内存（能力档位用，#510）：自动注册路径取刚换算的组合，用户给的任务定义从 DescribeTaskDefinition 读。
  // The task definition's cpu / memory (for the capability tiers, #510): the automatic path takes the just-computed
  // combination; a caller-supplied task definition is described.
  let cpuUnits: number | undefined;
  let memoryMiB: number | undefined;
  if (taskDefinition !== undefined && image === undefined) {
    throw new Error(
      t(
        `给了 taskDefinition（${taskDefinition}）但没给 image：两者一起给；或只给 image 自动注册任务定义；或都不给走自动构建和自动注册`,
        `taskDefinition (${taskDefinition}) was given without image: give both; or image alone to auto-register the task definition; or neither for the automatic build and registration`,
      ),
    );
  }
  if (image === undefined) {
    if (!repositoryUri) {
      throw new Error(
        t(`栈 ${o.stack} 的 Outputs 缺 RepositoryUri（自动构建镜像需要它）`, `Stack ${o.stack}'s Outputs lack RepositoryUri (the automatic image build needs it)`),
      );
    }
    // ECR 的 SDK 只在自动构建时才加载：给了 image 的配置不必装它。
    // The ECR SDK loads only for the automatic build: a config giving image doesn't need it installed.
    const ecrMod = (deps.ecrSdk ?? (await import(ecrName).catch(() => {
      throw new Error(hint());
    }))) as EcrModule;
    const ecr = deps.ecr ?? new ecrMod.ECRClient(region ? { region } : {});
    const base = o.containerfile !== undefined ? resolve(root, o.containerfile) : findContainerfile(root, configDir(root));
    if (base === undefined) {
      throw new Error(
        t(
          `自动构建镜像需要 Containerfile：${join(root, ".sandcastle", "Containerfile")} 不存在（或用 opts.containerfile 指定）`,
          `The automatic image build needs a Containerfile: ${join(root, ".sandcastle", "Containerfile")} is missing (or point opts.containerfile at one)`,
        ),
      );
    }
    // 先查存在再读：readFileSync 的裸 ENOENT 不带默认位置，containerfile 配错路径时不好懂。 / Existence is checked before
    // reading: readFileSync's bare ENOENT lacks the default location, which makes a mistyped containerfile hard to follow.
    if (!existsSync(base)) {
      throw new Error(
        t(
          `自动构建镜像的 opts.containerfile 指到的 Containerfile 不存在：${base}（默认位置是 ${join(root, ".sandcastle", "Containerfile")}）`,
          `The automatic image build's opts.containerfile points at a missing Containerfile: ${base} (the default location is ${join(root, ".sandcastle", "Containerfile")})`,
        ),
      );
    }
    const arch = o.arch ?? "arm64";
    const assetsDir = deps.assetsDir ?? defaultAssetsDir();
    const derived = derivedContainerfile(readFileSync(base, "utf8"));
    // 脚本内容进标签：执行服务脚本变了（比如 #496 升级）标签也变，不会拿旧脚本接着用。
    // The script's content feeds the tag: a changed exec-service script (a #496 upgrade, say) changes the tag, so the old one never lingers.
    const script = readFileSync(join(assetsDir, "ecs-exec-server.mjs"), "utf8");
    const tag = imageTag(derived, script, arch);
    image = `${repositoryUri}:${tag}`;
    await ensureImage({ ecr, ecrSdk: ecrMod, exec: deps.exec, repositoryUri, tag, derived, contextDir: dirname(base), arch, assetsDir });
  }

  // 没给 taskDefinition 时（镜像不论是用户给的还是上面构建的）按镜像与大小自动注册或复用；limits 声明了服务时（#544）create
  // 再按服务哈希注册带辅助容器的族——工厂期注册不知道 limits（limits 在 provider 调用时才来）。
  // Without a taskDefinition (whether the image was given or built above), register or reuse one for the image and size; when
  // limits declare services (#544), create registers the sidecar-carrying family by the services hash — the factory-time
  // registration knows nothing of limits (they only arrive when the provider is invoked).
  let sidecarFamily: ((services: ResolvedServices) => Promise<{ taskDefinition: string; containerName: string }>) | undefined;
  if (taskDefinition === undefined) {
    if (!region) {
      throw new Error(
        t("自动注册任务定义需要 AWS 区域：给 opts.region 或设 AWS_REGION", "The automatic task-definition registration needs an AWS region: pass opts.region or set AWS_REGION"),
      );
    }
    if (!executionRoleArn || !logGroupName) {
      throw new Error(
        t(
          `栈 ${o.stack} 的 Outputs 缺 ExecutionRoleArn / LogGroupName（自动注册任务定义需要它们）`,
          `Stack ${o.stack}'s Outputs lack ExecutionRoleArn / LogGroupName (the automatic task-definition registration needs them)`,
        ),
      );
    }
    const size = fargateSize(o.resources?.cpus, o.resources?.memoryMb);
    // 自动注册路径的 cpu / memory 就是刚换算出的组合（注册时传的就是它，复用时比对也要求它相等——
    // ecs-image.ts 的 ensureTaskDefinition），不必再 DescribeTaskDefinition 一次。
    // The automatic path's cpu / memory are exactly the combination just computed (registration passes them verbatim, and
    // reuse requires them equal — ensureTaskDefinition in ecs-image.ts); no second DescribeTaskDefinition needed.
    cpuUnits = size.cpu;
    memoryMiB = size.memory;
    const registerInputs = {
      ecs,
      ecsSdk: ecsMod,
      repo,
      image,
      cpu: String(size.cpu),
      memory: String(size.memory),
      arch: o.arch ?? "arm64",
      executionRoleArn,
      logGroupName,
      region,
    };
    // #544（decided 评论 1 选项 A）：没配服务时保持工厂期注册的时序和入参不动；配了服务时工厂仍注册 / 复用一次不带哈希的基础族
    //（不影响运行），带辅助容器的族推迟到第一次 create 按服务哈希注册。
    // #544 (decided comment 1, option A): without services the factory-time registration's timing and inputs stay untouched;
    // with services the factory still registers / reuses the hashless base family once (harmless at run time), and the
    // sidecar-carrying family defers to the first create's per-hash registration.
    const registered = await ensureTaskDefinition(registerInputs);
    taskDefinition = registered.taskDefinition;
    containerName = registered.containerName;
    // 按服务哈希 memo（写法照 services.ts 的 ensureServices）：同一服务配置整个进程只注册一次，失败清掉缓存下次重试；键是哈希，
    // 换了服务镜像就是另一个键，不会撞旧值。工厂级共享——同一次运行里每个 provider（每个议题）都命中同一个 Promise。
    // Memoized by the services hash (mirroring ensureServices in services.ts): one registration per services config per process,
    // a failure clears the cache for the next retry; the key is the hash, so a changed service image is another key and never
    // collides. Shared at the factory level — every provider (every ticket) of this run hits the same Promise.
    const sidecarFamilies = new Map<string, Promise<{ taskDefinition: string; containerName: string }>>();
    sidecarFamily = (services: ResolvedServices): Promise<{ taskDefinition: string; containerName: string }> => {
      const key = servicesHash8(services);
      let p = sidecarFamilies.get(key);
      if (p === undefined) {
        p = ensureTaskDefinition({ ...registerInputs, services }).catch((e: unknown) => {
          sidecarFamilies.delete(key);
          throw e;
        });
        sidecarFamilies.set(key, p);
      }
      return p;
    };
  }

  // 任务定义由调用方给时：在里面找 opts.image 对应的容器，定 containerOverrides 的名字（RunTask 覆盖不了镜像，只能按名字传环境变量）。
  // 顺带取任务级的 cpu / memory 做能力档位（#510）：ECS API 里是字符串，转数字；Fargate 任务定义一定有这两个值，
  // 缺了就留 undefined——capabilities.ts 比不了会判 unsupported（fail-closed）。
  // With a caller-supplied task definition: find the container whose image is opts.image to name the override (RunTask can't swap the
  // image; env rides on the container's name). The task-level cpu / memory ride along for the capability tiers (#510): the
  // ECS API returns them as strings, converted to numbers; a Fargate task definition always has both, and a missing one stays
  // undefined — capabilities.ts classifies what it can't compare as unsupported (fail-closed).
  if (taskDefinition !== undefined && containerName === undefined) {
    const td = (await ecs.send(new ecsMod.DescribeTaskDefinitionCommand({ taskDefinition }))) as {
      taskDefinition?: { containerDefinitions?: { name?: string; image?: string }[]; cpu?: string; memory?: string };
    };
    cpuUnits = asNumber(td.taskDefinition?.cpu);
    memoryMiB = asNumber(td.taskDefinition?.memory);
    const containerDefinitions = td.taskDefinition?.containerDefinitions ?? [];
    containerName = containerDefinitions.find((c) => c.image === image)?.name;
    if (!containerName) {
      const images = containerDefinitions.map((c) => c.image ?? "?").join(", ") || t("无", "none");
      throw new Error(
        t(
          `任务定义 ${taskDefinition} 里没有镜像 ${image} 的容器（现有：${images}），RunTask 没法给这个镜像传环境变量`,
          `Task definition ${taskDefinition} has no container with image ${image} (has: ${images}); RunTask cannot pass env to that image`,
        ),
      );
    }
  }

  const provider = ((env: Record<string, string>, limits?: EcsExecLimits) =>
    createIsolatedSandboxProvider({
      name: "ecs",
      env,
      create: async ({ env: taskEnv }) => {
        // 每个任务一个随机令牌；任务环境只放它的 sha256，明文只在下面的 auth 头里，另存一份到仅本用户可读的文件（#553，ADR 0015「令牌」）。
        // 上游的 taskEnv 不进 RunTask（CloudTrail 会原样记录请求，ecs:DescribeTasks 也读得到），留在闭包里随每次 /exec 请求体发给执行服务。
        // A fresh random token per task; the task env only gets its sha256 — the plaintext lives only in the auth header below plus one copy in a
        // file only this user can read (#553, ADR 0015 "token").
        // The upstream taskEnv never enters RunTask (CloudTrail records the request verbatim and ecs:DescribeTasks can read it); it stays in this
        // closure and rides each /exec request body to the exec service instead.
        const token = randomBytes(32).toString("hex");
        const environment = [
          { name: "SANDPIPE_EXEC_TOKEN_SHA256", value: createHash("sha256").update(token).digest("hex") },
          // 空闲兜底寿命（#570）：执行服务在没有进行中的请求且这段时间没收到请求时自行退出，之后不再启动控制进程也不留
          // 一直计费的孤儿。值是 limits.ticketS 的毫秒、没配默认一小时，只在任务创建时定一次（不是秘密，可以进 RunTask）。
          // The idle fallback lifetime (#570): the exec service exits on its own with no request in flight and nothing
          // received for this span, so a control process that never comes back leaves no ever-billing orphan. The value
          // is limits.ticketS in milliseconds (one hour by default), fixed once at task creation (no secret — may enter RunTask).
          { name: "SANDPIPE_EXEC_IDLE_MS", value: String((limits?.ticketS ?? 3600) * 1000) },
        ];
        // internal 模式（#556，E3b-2）：任务进私有子网和 internal 任务安全组、不配公网 IP（忽略 opts.assignPublicIp），
        // 环境变量加指向宿主机代理的 HTTP(S)_PROXY / NO_PROXY。代理地址不是秘密——internal 安全组只放行任务连它——
        // 所以可以进 RunTask 的 environment 覆盖，taskEnv 仍不进（上面的约定不变）。栈输出缺任一个（旧栈没升级 #555、
        // 或 PrivateSubnetIds 参数留空）就先抛错，不起代理也不发 RunTask。default 模式不走这里，RunTask 逐字节不变。
        // Internal mode (#556, E3b-2): the task goes into the private subnets and the internal task security group with
        // no public IP (opts.assignPublicIp ignored), and the env gains HTTP(S)_PROXY / NO_PROXY pointing at the host
        // proxy. The proxy address is no secret — the internal security group admits only the task to it — so it may
        // enter RunTask's environment overrides while taskEnv still doesn't (the rule above unchanged). A missing stack
        // output (a stack not upgraded by #555, or an empty PrivateSubnetIds parameter) throws first: no proxy started,
        // no RunTask sent. Default mode never gets here; its RunTask stays byte-for-byte identical.
        let internalAwsvpc: NonNullable<RunTaskInput["networkConfiguration"]>["awsvpcConfiguration"];
        // internal + 服务（#557，E3b-3）改写后的服务：Fargate 在私有子网里经任务自己的网卡拉镜像（宿主机代理帮不上），Docker Hub
        // 官方镜像要先改写到栈 ECR 的 pull-through cache 前缀、别的来源直接报错——都发生在起代理和注册带辅助容器的族之前。
        // The rewritten services under internal + services (#557, E3b-3): Fargate pulls over the task's own ENI in the private
        // subnets (the host proxy can't help), so Docker Hub official images rewrite into the stack ECR's pull-through-cache
        // prefix and other sources error straight out — all before the proxy starts or the sidecar family registers.
        let servicesForSidecars: ResolvedServices | undefined;
        if (limits?.networkMode === "internal") {
          if (internalSecurityGroup === undefined || privateSubnets.length === 0) {
            throw new Error(
              t(
                `internal 模式要栈 ${o.stack} 的 Outputs 给 InternalTaskSecurityGroupId 和 PrivateSubnetIds：按 docs/config 的「ECS sandbox (deployment)」一节填 PrivateSubnetIds 参数并更新栈（模板 #555 起才有这两个输出）`,
                `internal mode needs stack ${o.stack}'s Outputs to carry InternalTaskSecurityGroupId and PrivateSubnetIds: fill the PrivateSubnetIds parameter per the "ECS sandbox (deployment)" section of docs/config and update the stack (the template exports both only since #555)`,
              ),
            );
          }
          if (sidecarFamily !== undefined && hasDeclaredServices(limits.services)) {
            // RegistryUri 平时只在自动构建时必填（image 自给的配置不查它），internal + services 的改写也要它；照 ensureImage 的
            // indexOf("/") 拆主机，格式不对同样报错——拿拆错的主机改写会指到不存在的 registry。/ RepositoryUri is otherwise
            // required only for the automatic build (an image-giving config never checks it), and the internal + services rewrite
            // needs it too; the host splits at the indexOf("/") like ensureImage, with a malformed value erroring the same way —
            // rewriting against a mis-split host would point at a nonexistent registry.
            const uri = repositoryUri ?? "";
            const slash = uri.indexOf("/");
            if (slash <= 0 || slash === uri.length - 1) {
              throw new Error(
                t(
                  `internal 模式声明了服务时要栈 ${o.stack} 的 Outputs 给 RepositoryUri（把服务镜像改写到栈 ECR 需要）：按 docs/config 的「ECS sandbox (deployment)」一节部署或更新栈`,
                  `internal mode with services declared needs stack ${o.stack}'s Outputs to carry RepositoryUri (rewriting the service images into the stack ECR requires it): deploy or update the stack per the "ECS sandbox (deployment)" section of docs/config`,
                ),
              );
            }
            servicesForSidecars = internalServices(limits.services, uri.slice(0, slash));
          }
          const host = o.proxyHost ?? (await (deps.controllerIp ?? imdsLocalIpv4)());
          await (deps.startProxy ?? startHostProxy)({ hostRepoPath: root, host });
          for (const [name, value] of Object.entries(proxyEnv(host))) environment.push({ name, value });
          internalAwsvpc = { subnets: privateSubnets, securityGroups: [internalSecurityGroup], assignPublicIp: "DISABLED" };
        }
        // #544：limits 声明了服务、且任务定义不是用户给的时，RunTask 用按服务哈希注册的带辅助容器族（同一服务配置整个进程只
        // 注册一次）；辅助容器的值从不进下面的覆盖（postgres 不设密码、服务相关值不进 RunTask 的现有约定）。internal 模式（#557）
        // 传上面改写过的 services（改写结果进哈希，internal 与 default 的族名不同）；default 传 limits.services 原值，逐字节不变。
        // #544: when limits declare services and the task definition isn't caller-supplied, RunTask uses the sidecar-carrying
        // family registered by the services hash (registered once per services config per process); sidecar values never enter
        // the overrides below (the standing rule of no postgres password and no service values in RunTask). Internal mode (#557)
        // passes the rewritten services from above (the rewrite feeds the hash, so internal and default families differ);
        // default passes limits.services verbatim, byte for byte unchanged.
        const withSidecars =
          sidecarFamily !== undefined && hasDeclaredServices(limits?.services) ? await sidecarFamily(servicesForSidecars ?? limits.services) : undefined;
        const run = (await ecs.send(
          new ecsMod.RunTaskCommand({
            cluster,
            taskDefinition: withSidecars?.taskDefinition ?? taskDefinition,
            // Spot 为真时不放 launchType 键（与 capacityProviderStrategy 互斥，undefined 也会被 SDK 当成传了），改走 FARGATE_SPOT 容量提供者策略；
            // 为假时完全不变（launchType FARGATE，无策略）。/ With spot true the launchType key is absent (mutually
            // exclusive with capacityProviderStrategy, and undefined would still count as sent) and a FARGATE_SPOT
            // capacity-provider strategy rides instead; with spot false nothing changes (launchType FARGATE, no strategy).
            ...(o.spot
              ? { capacityProviderStrategy: [{ capacityProvider: "FARGATE_SPOT", weight: 1 }] }
              : { launchType: "FARGATE" }),
            count: 1,
            networkConfiguration: {
              // internal 时用上面的私有子网 / internal 安全组 / 不配公网 IP；default 分支的表达式原样不动。 / With
              // internal the private subnets / internal group / no public IP from above; the default branch's expression is untouched.
              awsvpcConfiguration: internalAwsvpc ?? { subnets, securityGroups: [securityGroup], assignPublicIp: o.assignPublicIp === false ? "DISABLED" : "ENABLED" },
            },
            overrides: { containerOverrides: [{ name: withSidecars?.containerName ?? containerName, environment }] },
            tags: [
              { key: "sandpipe.repo", value: repo },
              { key: "sandpipe.run", value: RUN_ID },
              // 议题号标签（#545）：limits.issue 给了才有，没给时 tags 与原来完全相同。
              // The issue tag (#545): present only when limits.issue is; without it the tags stay exactly as before.
              ...(limits?.issue ? [{ key: "sandpipe.issue", value: limits.issue }] : []),
            ],
          }),
        )) as { tasks?: { taskArn?: string }[]; failures?: { arn?: string; reason?: string }[] };
        if (run.failures?.length) {
          throw new Error(
            t(
              `RunTask 失败：${run.failures.map((f) => `${f.arn ?? ""}${f.reason ?? ""}`).join("; ")}`,
              `RunTask failed: ${run.failures.map((f) => `${f.arn ?? ""}${f.reason ?? ""}`).join("; ")}`,
            ),
          );
        }
        const taskArn = run.tasks?.[0]?.taskArn;
        if (!taskArn) throw new Error(t("RunTask 没返回任务", "RunTask returned no task"));
        live.add(taskArn);
        // 信号在 RunTask 飞行中到达（#570）：退出收尾已经跑过、看不到这个任务，就地停掉再抛错，别把它留给计费。
        // A signal arrived while RunTask was in flight (#570): the exit cleanup has already run and can't see this task —
        // stop it right here, then throw rather than leave it billing.
        if (shuttingDown) {
          await stopTaskAndDropToken(taskArn, "sandpipe: control process exit");
          throw new Error(t("控制进程正在退出，新建的 ECS 任务已就地停止", "the control process is exiting; the freshly created ECS task was stopped in place"));
        }
        const auth = { authorization: `Bearer ${token}` };
        const deadline = Date.now() + (o.readyTimeoutS ?? 300) * 1000;
        const overdue = (why: string): never => {
          throw new Error(
            t(
              `ECS 任务 ${taskArn} 在 ${o.readyTimeoutS ?? 300} 秒内没就绪（${why}），已停止`,
              `ECS task ${taskArn} wasn't ready within ${o.readyTimeoutS ?? 300}s (${why}); stopped`,
            ),
          );
        };
        let base = "";

        // NDJSON 流式读 /exec：自己按 \n 切行（分块会断在行中间），{"line":…} 回调 onLine 并攒进 stdout，{"exit":…} 收尾，{"hb":…} 心跳行忽略。
        // Stream /exec's NDJSON: split on \n ourselves (chunks break mid-line); {"line":…} feeds onLine and accumulates stdout, {"exit":…} closes, {"hb":…} heartbeat lines are ignored.
        const execOnServer = async (
          command: string,
          execOpts: { onLine?: (line: string) => void; cwd?: string; sudo?: boolean; stdin?: string; signal?: AbortSignal } = {},
        ): Promise<{ stdout: string; exitCode: number }> => {
          const res = await fetch(`${base}/exec`, {
            method: "POST",
            headers: { ...auth, "content-type": "application/json" },
            signal: execOpts.signal,
            // 字段名是 cmd（执行服务的约定），不是 command；taskEnv 随请求走（见 create 里的说明）。 / The field is cmd (the exec service's
            // contract), not command; taskEnv rides the request (see the note in create).
            body: JSON.stringify({ cmd: command, cwd: execOpts.cwd ?? workdir, sudo: execOpts.sudo, stdin: execOpts.stdin, env: taskEnv }),
          });
          const text = res.ok ? "" : await res.text();
          if (!res.ok || !res.body) throw new Error(t(`执行服务 /exec 返回 ${res.status}：${text}`, `Exec service /exec answered ${res.status}: ${text}`));
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffered = "";
          let stdout = "";
          let exitCode: number | undefined;
          const take = (raw: string) => {
            if (!raw) return;
            const obj: unknown = JSON.parse(raw);
            if (typeof obj !== "object" || obj === null) throw new Error(t(`执行服务发了不认识的行：${raw}`, `The exec service sent an unrecognized line: ${raw}`));
            // 心跳行 {"hb":1}（#538）：执行服务在命令静默期间发它保住连接，只喂 undici 的超时，不进输出。 / The {"hb":1}
            // heartbeat (#538): the exec service sends it while a command is silent to keep the connection alive — it feeds
            // undici's timeout only, never the output.
            if ("hb" in obj) return;
            if ("exit" in obj && typeof (obj as { exit?: unknown }).exit === "number") exitCode = (obj as { exit: number }).exit;
            else if ("line" in obj && typeof (obj as { line?: unknown }).line === "string") {
              const line = (obj as { line: string }).line;
              stdout += `${line}\n`;
              execOpts.onLine?.(line);
            } else throw new Error(t(`执行服务发了不认识的行：${raw}`, `The exec service sent an unrecognized line: ${raw}`));
          };
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffered += decoder.decode(value, { stream: true });
            const lines = buffered.split("\n");
            buffered = lines.pop() ?? "";
            for (const line of lines) take(line);
          }
          for (const line of `${buffered}${decoder.decode()}`.split("\n")) take(line);
          if (exitCode === undefined) throw new Error(t("执行服务没发退出码就断了", "The exec service ended without an exit code"));
          return { stdout, exitCode };
        };

        // GET /file 拉回一个任务文件（copyFileOut 与下面的 checkpoint 共用）。 / GET /file pulls back one task file (shared by copyFileOut and the checkpoint below).
        const fileOut = async (sandboxPath: string): Promise<Buffer> => {
          const res = await fetch(`${base}/file?path=${encodeURIComponent(sandboxPath)}`, { headers: auth });
          if (!res.ok) {
            const text = await res.text();
            throw new Error(t(`拷出 ${sandboxPath} 失败（/file ${res.status}）：${text}`, `Copying out ${sandboxPath} failed (/file ${res.status}): ${text}`));
          }
          return Buffer.from(await res.arrayBuffer());
        };

        // RunTask 之后任务已在计费：就绪流程（轮询 RUNNING、/health、建工作目录）任何一步失败都先停任务再抛原错误，不留僵尸。
        // The task bills from RunTask on: if any readiness step (polling RUNNING, /health, the workdir) fails, stop it and rethrow; no zombie left behind.
        try {
          // 等任务 RUNNING、拿私有 IP（控制进程和任务同 VPC，只走私有地址，ADR 0015「网络位置」）。
          // Wait for RUNNING and the private IP (control process and task share the VPC; private address only, ADR 0015 "network position").
          let ip: string | undefined;
          let why = "";
          for (;;) {
            const d = (await ecs.send(new ecsMod.DescribeTasksCommand({ cluster, tasks: [taskArn] }))) as { tasks?: TaskSummary[] };
            const task = d.tasks?.[0];
            if (task?.lastStatus === "STOPPED") {
              const containers = (task.containers ?? []).map((c) => c.reason).filter(Boolean).join("; ");
              const head = t(
                `ECS 任务 STOPPED：${task.stoppedReason ?? "没给原因"}${containers ? `（容器：${containers}）` : ""}`,
                `The ECS task STOPPED: ${task.stoppedReason ?? "no reason"}${containers ? ` (containers: ${containers})` : ""}`,
              );
              // Spot 回收（E4，#501）在错误里另起一行加标记行：lifecycle 的 spotReclaimedLine 认它、整步重跑。
              // A Spot reclaim (E4, #501) appends the marker on its own line for lifecycle's spotReclaimedLine to read and rerun the step.
              throw new Error(spotStopped(task) ? `${head}\n${spotReclaimedMark()}` : head);
            }
            if (task?.lastStatus === "RUNNING") {
              ip = task.attachments?.flatMap((a) => a.details ?? []).find((x) => x.name === "privateIPv4Address")?.value;
              if (ip) break;
              why = t("RUNNING 但还没有 privateIPv4Address", "RUNNING but no privateIPv4Address yet");
            } else {
              why = `lastStatus=${task?.lastStatus ?? "?"}`;
            }
            if (Date.now() >= deadline) overdue(why);
            await sleepUntil(Date.now() + pollMs);
          }
          base = endpointOf(ip);
          // 就绪阶段单个请求的截止超时（离截止还剩多少和 30 秒取小，#1254）：执行服务收到请求却不回时，fetch 别一直
          // 挂在这里；AbortSignal.timeout 收到非正数抛 RangeError，夹住下限 1。默认报错带 operation was aborted，会被
          // 当成人工取消（NEVER_RETRY_TEXT / INTERRUPT），超时要改写成明确的临时错误文案、能被 retryTransient 重跑。
          // The per-request deadline signal of the readiness stage (the smaller of the time left and 30 s, #1254): when
          // the exec service takes a request and never answers, fetch must not hang here. AbortSignal.timeout throws
          // RangeError on a non-positive delay, so clamp to 1. Its default error says "operation was aborted", read as a
          // human cancel (NEVER_RETRY_TEXT / INTERRUPT) — a timeout must be rewritten into explicit transient copy that
          // retryTransient reruns.
          const readySignal = (): AbortSignal => AbortSignal.timeout(Math.max(1, Math.min(deadline - Date.now(), 30_000)));
          for (;;) {
            try {
              const res = await fetch(`${base}/health`, { headers: auth, signal: readySignal() });
              if (res.status === 200) break;
              why = t(`/health 返回 ${res.status}`, `/health answered ${res.status}`);
            } catch (e) {
              if (e instanceof Error && e.name === "TimeoutError") {
                why = t("/health 请求超时（timed out）", "/health request timed out");
              } else {
                why = t(`/health 连不上（${String(e)}）`, `/health unreachable (${String(e)})`);
              }
            }
            if (Date.now() >= deadline) overdue(why);
            await sleepUntil(Date.now() + pollMs);
          }
          // cwd 显式给 /：工作目录这时还不存在，默认的工作目录会让执行服务的 spawn 直接 ENOENT（真实 AWS 实测）。
          // mkdir 同样带截止超时（#1254）：超时按临时错误文案抛（带 timed out，TRANSIENT 认得、不含 abort 痕迹），
          // 别的错误原样往上抛，由外层就绪流程停任务再抛。
          // cwd is explicitly /: the workdir doesn't exist yet, and the default workdir makes the exec service's spawn
          // fail with ENOENT (seen on real AWS). mkdir carries the deadline signal too (#1254): a timeout surfaces as
          // transient copy (carrying "timed out", known to TRANSIENT, no abort mark); any other error goes up as-is for
          // the readiness flow to stop the task and rethrow.
          let made: { stdout: string; exitCode: number };
          try {
            made = await execOnServer(`mkdir -p ${workdir}`, { cwd: "/", signal: readySignal() });
          } catch (e) {
            if (e instanceof Error && e.name === "TimeoutError") {
              throw new Error(t(`在 ECS 任务里建工作目录 ${workdir} 超时（timed out）`, `creating the workdir ${workdir} in the ECS task timed out`));
            }
            throw e;
          }
          if (made.exitCode !== 0) {
            throw new Error(
              t(
                `在 ECS 任务里建工作目录 ${workdir} 失败（退出码 ${made.exitCode}）：${made.stdout}`,
                `Creating the workdir ${workdir} in the ECS task failed (exit code ${made.exitCode}): ${made.stdout}`,
              ),
            );
          }
        } catch (e) {
          live.delete(taskArn);
          await ecs.send(new ecsMod.StopTaskCommand({ cluster, task: taskArn, reason: "sandpipe: not ready" })).then(
            () => undefined,
            () => undefined,
          );
          throw e;
        }

        // 令牌落盘（#553，方案 A）：就绪之后才写，失败的任务不留文件；close / reapOrphans 删。写失败只打一行中英警告、
        // 不让 create 失败（decided 评论：令牌文件只给 `sandpipe preview` 用，是辅助功能；preview 那头会报明确的错）。
        // The token hits the disk (#553, option A): written only after readiness so a failed task leaves no file; close /
        // reapOrphans remove it. A failed write only logs one zh/en warning — create still succeeds (the decided comment:
        // the file serves `sandpipe preview` only, an auxiliary, and preview's side reports a clear error).
        try {
          writeEcsToken(taskIdOf(taskArn), token, stateEnv);
        } catch (e) {
          console.warn(
            t(
              `ECS 令牌文件写不进（任务 ${taskArn}，${String(e).split("\n")[0]}）：sandpipe preview 将起不了 preview.command`,
              `the ECS token file couldn't be written (task ${taskArn}, ${String(e).split("\n")[0]}): sandpipe preview won't be able to run preview.command`,
            ),
          );
        }

        // Spot 回收前的 checkpoint（E4b，#516）：会话中每隔 checkpointMs 在任务里取分支名和基点（首次取
        // refs/remotes/origin/<分支>——沙箱里的仓库由上游 syncIn 从宿主机 bundle 进来再 clone，这个基点一定在），
        // 有新提交就 `git bundle` 经 /file 拉回宿主机、fetch 进旁路 ref（带 + 强制更新这条旁路 ref；议题分支被上游
        // worktree 检出着，在这里动会和 syncOut 的 `git am` 互相踩，所以会话中只写旁路 ref，等沙箱关掉、重跑进
        // build 时由 ticket-branch.ts 的 adoptCheckpoint 只快进地提升）。全程只用执行通道，不往任务推远端、不注入
        // forge 凭据（ADR 0012 / 0015）。bundle 是任务里的不可信数据：分支名先校验字符集，只写进固定格式的旁路
        // ref，临时文件用完就删。tick 绝不抛（定时器回调里是未处理的 rejection）、上一次还在跑就跳过、同一种
        // 警告每个沙箱只记一次（免得每 300 秒刷一行）。在跑的那一拍由 ckptRunning 存下（#532）：close 停定时
        // 器后等它结束再停任务——不等的话它还在往宿主机仓库写旁路 ref、往临时目录写 bundle，收尾删目录会撞上
        //（#516 用例的 ENOTEMPTY 偶发失败）。宿主机那侧 fetch 还要显式关掉自动 maintenance（#542）：新 git 把它
        // detach 到后台，close 之后仍在写宿主机 .git/objects，#532 的等待接不住。
        // The pre-reclaim checkpoint (E4b, #516): every checkpointMs during a session the branch name and base are
        // read in the task (the base once, from refs/remotes/origin/<branch> — upstream syncIn bundles the host's
        // repo into the task and clones it, so the base is always there); with new commits a `git bundle` rides /file
        // back to the host and is fetched into a sidecar ref (with + to force that one ref; the ticket branch sits
        // checked out in the upstream worktree, where touching it would trample syncOut's `git am`, so a session
        // only writes the sidecar ref and ticket-branch.ts's adoptCheckpoint fast-forwards it once the sandbox is
        // closed and a rerun enters build). Everything rides the exec channel — no remote pushed into the task, no
        // forge credentials injected (ADR 0012 / 0015). The bundle is untrusted data from the task: the branch name
        // is charset-checked and only ever lands in the fixed sidecar-ref pattern, and the temp files are deleted
        // after use. A tick never throws (in a timer callback that would be an unhandled rejection), a still-running
        // previous tick is skipped, and each warning logs once per sandbox (not every 300 seconds). The in-flight
        // beat is kept in ckptRunning (#532): close stops the timer, waits that beat out, then stops the task —
        // without the wait the beat still writes the sidecar ref into the host's repo and the temp bundle, and
        // teardown's rmSync races it (the sporadic ENOTEMPTY in #516's case). The host-side fetch must also
        // explicitly disable auto maintenance (#542): newer git detaches it to the background, where it keeps
        // writing the host's .git/objects after close — beyond what #532's wait can catch.
        const CHECKPOINT_BUNDLE = "/tmp/sandpipe-ckpt.bundle";
        let ckptBase: string | undefined;
        let ckptDisabled = false;
        // 当前在跑的那一拍（#532）：闭包里唯一的「在跑」账本——下一拍看它跳过、close 看它等待。 / The beat
        // currently running (#532): the closure's only ledger of "in flight" — the next beat skips on it, close waits on it.
        let ckptRunning: Promise<void> | undefined;
        const ckptWarned = new Set<string>();
        const warnOnce = (key: string, message: string) => {
          if (ckptWarned.has(key)) return;
          ckptWarned.add(key);
          console.warn(message);
        };
        // 不是 async：要在同步段就把 ckptRunning 赋上（setInterval 的下一拍看它跳过、close 看它等），async 函数
        // 会把赋值拖到 await 之后。重复调用返回同一次在跑的 promise，tick 绝不抛由调用方的 catch 兜住。
        // Not async: ckptRunning must be assigned in the synchronous section (the timer's next beat skips on it,
        // close waits on it); an async function would defer the assignment past an await. A repeat call returns the
        // same in-flight promise; "never throws" is held by the caller's catch.
        const checkpointTick = (): Promise<void> => {
          if (ckptRunning !== undefined) return ckptRunning;
          if (ckptDisabled) return Promise.resolve();
          const run = (async () => {
            try {
              const branchRun = await execOnServer("git rev-parse --abbrev-ref HEAD");
              const branch = branchRun.exitCode === 0 ? branchRun.stdout.trim() : "";
              // 分支名来自任务里的不可信输出：只放行安全字符集（也排除裸 HEAD 的分离检出），否则这一拍跳过。
              // The branch name is untrusted output from the task: only the safe charset passes (a bare detached HEAD
              // excluded too); otherwise this beat is skipped.
              if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch === "HEAD") return;
              if (ckptBase === undefined) {
                const baseRun = await execOnServer(`git rev-parse --verify refs/remotes/origin/${branch}`);
                if (baseRun.exitCode !== 0) {
                  ckptDisabled = true;
                  warnOnce(
                    "base",
                    t(
                      `ECS 任务里的仓库没有 refs/remotes/origin/${branch}，本沙箱不做回收前 checkpoint`,
                      `The repo in the ECS task lacks refs/remotes/origin/${branch}; no pre-reclaim checkpoint for this sandbox`,
                    ),
                  );
                  return;
                }
                ckptBase = baseRun.stdout.trim();
              }
              const countRun = await execOnServer(`git rev-list --count ${ckptBase}..HEAD`);
              const ahead = countRun.exitCode === 0 ? Number.parseInt(countRun.stdout, 10) : Number.NaN;
              if (!Number.isFinite(ahead) || ahead === 0) return; // 没有新提交：不打 bundle、不发 /file。 / No new commits: no bundle, no /file.
              const bundleRun = await execOnServer(`git bundle create ${CHECKPOINT_BUNDLE} ${ckptBase}..HEAD`);
              if (bundleRun.exitCode !== 0) {
                warnOnce(
                  "bundle",
                  t(
                    `在 ECS 任务里打 checkpoint bundle 失败（退出码 ${bundleRun.exitCode}）：${bundleRun.stdout}`,
                    `Creating the checkpoint bundle in the ECS task failed (exit ${bundleRun.exitCode}): ${bundleRun.stdout}`,
                  ),
                );
                return;
              }
              const hostDir = mkdtempSync(join(tmpdir(), "sandpipe-ckpt-"));
              try {
                const hostBundle = join(hostDir, "ckpt.bundle");
                writeFileSync(hostBundle, await fileOut(CHECKPOINT_BUNDLE));
                // fetch 关掉自动 maintenance（#542）：fetch 结束会自动起 `git maintenance run --auto`，新 git
                //（2.47 起 maintenance.autoDetach 默认 true）把它 detach 到后台——那一拍结束、close 也返回后它
                // 还在写宿主机 .git/objects，收尾 rmSync 撞 ENOTEMPTY。--no-auto-maintenance 与 -c 双保险，后者
                // 兜住不认旗标的旧版本（-c 必须在 fetch 之前）。 / The fetch disables auto maintenance (#542): a
                // finished fetch auto-starts `git maintenance run --auto`, detached to the background by newer git
                // (maintenance.autoDetach defaults true since 2.47) — the beat is over, close has returned, yet it
                // still writes the host's .git/objects and teardown's rmSync hits ENOTEMPTY. --no-auto-maintenance
                // plus the -c flags as belt-and-braces, the latter covering older gits without the flag (-c must
                // precede fetch).
                const fetched = trySh("git", [
                  "-C",
                  root,
                  "-c",
                  "maintenance.auto=false",
                  "-c",
                  "gc.auto=0",
                  "fetch",
                  "--no-auto-maintenance",
                  hostBundle,
                  `+HEAD:refs/sandpipe/checkpoint/${branch}`,
                ]);
                if (!fetched.ok) {
                  warnOnce(
                    "fetch",
                    t(`把 checkpoint fetch 进宿主机旁路 ref 失败：${fetched.out}`, `Fetching the checkpoint into the host's sidecar ref failed: ${fetched.out}`),
                  );
                  return;
                }
                // 基点推进到宿主机旁路 ref 实际拿到的提交（这次 bundle 的顶端），而不是事后在任务里再问一次 HEAD：
                // bundle 打完后 agent 可能又提交了，拿那个当基点，下一个 bundle 的前置提交宿主机上没有，fetch 会一直失败。
                // 读不到就不动基点（下一拍从旧基点重打，宿主机上有）。 / The base advances to the commit the host's
                // sidecar ref actually received (this bundle's tip), not a fresh HEAD asked of the task afterwards: the
                // agent may have committed after the bundle, and using that as the base leaves the next bundle with a
                // prerequisite the host lacks, so every later fetch would fail. If the read fails the base stays put
                // (the next beat rebuilds from the old base, which the host has).
                const tip = trySh("git", ["-C", root, "rev-parse", "--verify", `refs/sandpipe/checkpoint/${branch}`]);
                if (tip.ok && tip.out.trim() !== "") ckptBase = tip.out.trim();
              } finally {
                rmSync(hostDir, { recursive: true, force: true });
                await execOnServer(`rm -f ${CHECKPOINT_BUNDLE}`).catch(() => undefined);
              }
            } finally {
              ckptRunning = undefined;
            }
          })();
          ckptRunning = run;
          return run;
        };
        // 0（或负数）关闭；unref：只剩这个定时器时不拖住进程退出。 / 0 (or negative) disables; unref: a lone
        // timer never keeps the process alive.
        const ckptTimer = checkpointMs > 0 ? setInterval(() => void checkpointTick().catch(() => undefined), checkpointMs) : undefined;
        ckptTimer?.unref();

        // 单条命令的超时武装（#515）：limitS 秒后 abort（中断 /exec），armed.isTimedOut() 是「这次失败是不是超时引起」
        // 的唯一判据（不靠错误类型——AbortError 进 Spot 轮询会被当回收）；timer unref，正常收尾 cancel。
        // The per-command timeout arming (#515): aborts after limitS seconds (severing /exec); armed.isTimedOut() is the
        // only test for "was this failure caused by the timeout" (not the error type — an AbortError reaching the Spot
        // poll would read as a reclaim); the timer is unref'd and cancelled on a normal end.
        const armTimeout = (limitS: number) => {
          const controller = new AbortController();
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, limitS * 1000);
          timer.unref();
          return {
            limitS,
            signal: controller.signal,
            isTimedOut: () => timedOut,
            cancel: () => clearTimeout(timer),
          };
        };
        return {
          worktreePath: workdir,
          sandboxId: taskArn,
          // 单条命令时长（#515，对齐 podman 的 limitedPodman）：limits.commandS 给了才施加（resolveProject 从
          // runPolicy.timeouts.commandS 注入）。超时中断对 /exec 的请求：执行服务在客户端断开时对整个进程组直接
          // SIGKILL（没有 podman 的 TERM→宽限→KILL，setsid 逃出进程组的进程也收不到），返回 124 加 [sandpipe] 超时
          // 说明行——前缀和 runPolicy.timeouts. 字样是 lifecycle / events 认超时行的契约，不能丢。stdout 保留中断前
          // 已到的行（自己攒一份：execOnServer 的 stdout 只在正常收尾返回）；中断后不等执行服务的 exit 行。中断可能
          // 打在 fetch 拿到响应头之前，也可能打在读流中间，两处都会以 rejection 冒上来，由同一个 timedOut 判据接住。
          // 超时结果必须在下面的 Spot 轮询 catch 之前转成 124：AbortError 落进那个 catch，Spot 下会被当回收、按需下
          // 直接抛。create 里建工作目录的 mkdir 和 checkpoint 都直连 execOnServer，不受这条超时约束。
          // The per-command limit (#515, aligned with podman's limitedPodman): applied only when limits.commandS is set
          // (injected from runPolicy.timeouts.commandS by resolveProject). On timeout the /exec request is aborted: the
          // exec service SIGKILLs the whole process group outright on the client's disconnect (no podman-style TERM →
          // grace → KILL, and a process that setsid'd out of the group escapes), and 124 plus the [sandpipe] timeout line
          // comes back — the prefix and the runPolicy.timeouts. wording are lifecycle's / events' contract for recognizing
          // the line and must stay. stdout keeps the lines that arrived before the abort (kept in our own copy:
          // execOnServer's stdout is only returned on a normal end); the exec service's exit line isn't waited for. The
          // abort can land before fetch has the response headers or mid-stream — both surface as rejections caught by the
          // same timedOut test. The timeout result must turn into 124 before the Spot-polling catch below: an AbortError
          // reaching that catch reads as a reclaim under Spot and throws outright on demand. The workdir mkdir in create
          // and the checkpoint call execOnServer directly, outside this limit.
          exec: async (command: string, execOpts: { onLine?: (line: string) => void; cwd?: string; sudo?: boolean; stdin?: string } = {}) => {
            // 内存超限识别（#535，对齐 podman 的 limitedPodman）：跑命令前先读一次容器 cgroup 计数，不传 signal——
            // 这一步不占 commandS 时长。读不到（cgroup 文件不在、断连）就整个跳过：describeLimitHit 会把 undefined
            // 的 before 当 0 计，任务里以前积累的 oom_kill 会被误报成这次超限。任务内存未知（用户给的任务定义缺
            // memory）时没有可写的上限值，也直接不读（省一次 /exec 往返）。
            // Memory-limit recognition (#535, aligned with podman's limitedPodman): read the container's cgroup counters once
            // before the command, without a signal — this read doesn't eat into commandS. Unreadable (no cgroup files, a
            // severed connection) skips the whole check: describeLimitHit would count an undefined before as 0, so an
            // oom_kill accumulated earlier in the task would be misreported as this run's hit. With the task memory unknown
            // (a caller-supplied task definition lacking memory) there's no limit to name, so we don't read at all (one
            // /exec round trip saved).
            const before = memoryMiB === undefined ? undefined : await execOnServer(ECS_COUNTERS_CMD).then((r) => parseCounters(r.stdout), () => undefined);
            const armed = limits?.commandS === undefined ? undefined : armTimeout(limits.commandS);
            const lines: string[] = [];
            return execOnServer(command, {
              ...execOpts,
              signal: armed?.signal,
              onLine: (line) => {
                lines.push(line);
                execOpts.onLine?.(line);
              },
            })
              .then(async (r) => {
                armed?.cancel();
                // 非零退出、且 before 读到了：再读一次计数比对（同样吞掉读取错误）。涨了就在 stderr 追加 [sandpipe]
                // 资源超限行——lifecycle 的 resourceLimitLine 认它，门槛因此走 ResourceLimitError、议题标 stuck 并写明
                // memoryMb，而不是当成普通门槛失败。after 读不到时 describeLimitHit 返回 undefined（ECS 不配 pids），
                // 不会误报。超时转 124 的 catch 和 Spot 回收轮询都不经过这里，保持原样。
                // A non-zero exit with a readable before: read the counters again and compare (read errors swallowed the
                // same way). A rise appends the [sandpipe] resource-limit line to stderr — lifecycle's resourceLimitLine
                // recognizes it, so a gate fails as a ResourceLimitError and the ticket gets stuck naming memoryMb instead
                // of reading as an ordinary gate failure. An unreadable after makes describeLimitHit return undefined (ECS
                // configures no pids) — no false report. The timeout-to-124 catch and the Spot-reclaim poll don't pass
                // through here and stay as they were.
                if (r.exitCode !== 0 && before !== undefined) {
                  const after = await execOnServer(ECS_COUNTERS_CMD).then((a) => parseCounters(a.stdout), () => undefined);
                  const hit = describeLimitHit(before, after, { memoryMb: memoryMiB });
                  if (hit) {
                    console.warn(`  ⚠ ${hit}`);
                    return { ...r, stderr: `\n[sandpipe] ${hit}\n` };
                  }
                }
                // 执行服务不分流，stdout 放全部输出、stderr 空串。 / The exec service doesn't split streams: stdout carries everything, stderr stays empty.
                return { ...r, stderr: "" };
              })
              .catch((err: unknown) => {
                armed?.cancel();
                // 不是超时引起的失败留给下面的 Spot 轮询。 / A failure the timeout didn't cause is left for the Spot polling below.
                if (armed === undefined || !armed.isTimedOut()) throw err;
                const note = describeTimeout("command", armed.limitS, t("执行服务已 SIGKILL 进程组", "exec service SIGKILLed the process group"));
                return { stdout: lines.map((l) => `${l}\n`).join(""), exitCode: 124, stderr: `\n[sandpipe] ${note}\n` };
              })
              // Spot 回收（E4，#501）时任务直接消失：/exec 断开或没等到退出码。stopCode 在 DescribeTasks 里要过几秒才
              // 出现（任务先走 DEPROVISIONING），所以短暂轮询而不是只问一次：只要 stopCode 是 SpotInterruption 就判回收
              // （不要求 lastStatus 已是 STOPPED）；desiredStatus 已是 STOPPED 却不是 Spot 停的、轮询到上限也没等到
              // stopCode、或 DescribeTasks 自己失败，都原样抛原错误（fail-safe）。是回收就换成「原错误首行 + 回收标记行」
              // 的新错误（retryTransient / classifyFailure 认标记行）。
              // On a Spot reclaim (E4, #501) the task just vanishes: /exec severs or never sends the exit code. stopCode
              // takes a few seconds to show up in DescribeTasks (the task passes through DEPROVISIONING first), so poll
              // briefly instead of asking once: stopCode SpotInterruption alone counts as a reclaim (lastStatus need not be
              // STOPPED yet); a desiredStatus of STOPPED without a Spot stop, the budget running out with no stopCode, or a
              // failed DescribeTasks all rethrow the original error (fail-safe). A reclaim swaps in a new error (original
              // first line + the reclaim marker line) that retryTransient / classifyFailure recognize.
              .catch(async (err: unknown) => {
                // 只有 Spot 任务会被回收，按需任务出错立刻抛原错误。 / Only Spot tasks get reclaimed; an on-demand task's error is rethrown at once.
                if (!o.spot) throw err;
                const until = Date.now() + spotPollBudgetMs;
                for (;;) {
                  let task: TaskSummary | undefined;
                  try {
                    const d = (await ecs.send(new ecsMod.DescribeTasksCommand({ cluster, tasks: [taskArn] }))) as { tasks?: TaskSummary[] };
                    task = d.tasks?.[0];
                  } catch {
                    throw err;
                  }
                  if (task?.stopCode === "SpotInterruption") throw new Error(`${String(err).split("\n")[0]}\n${spotReclaimedMark()}`);
                  if (task?.desiredStatus === "STOPPED") throw err;
                  if (Date.now() >= until) throw err;
                  await sleepUntil(Date.now() + spotPollMs);
                }
              });
          },
          copyIn: async (hostPath: string, sandboxPath: string) => {
            const route = statSync(hostPath).isDirectory() ? "tar" : "file";
            const init: RequestInit = { method: "PUT", headers: auth };
            // Buffer 的底层 ArrayBufferLike 不合 BodyInit 的类型，复制成普通 Uint8Array。 / A Buffer's ArrayBufferLike backing doesn't fit BodyInit's type; copy into a plain Uint8Array.
            if (route === "tar") init.body = new Uint8Array(await tarOf(hostPath));
            else {
              // fetch 发流式请求体要加 duplex: "half"。 / A streaming fetch body needs duplex: "half".
              init.body = Readable.toWeb(createReadStream(hostPath)) as ReadableStream<Uint8Array>;
              (init as RequestInit & { duplex?: "half" }).duplex = "half";
            }
            const res = await fetch(`${base}/${route}?path=${encodeURIComponent(sandboxPath)}`, init);
            if (!res.ok) {
              const text = await res.text();
              throw new Error(t(`拷入 ${hostPath} 失败（/${route} ${res.status}）：${text}`, `Copying in ${hostPath} failed (/${route} ${res.status}): ${text}`));
            }
          },
          copyFileOut: async (sandboxPath: string, hostPath: string) => {
            const buf = await fileOut(sandboxPath);
            mkdirSync(dirname(hostPath), { recursive: true });
            writeFileSync(hostPath, buf);
          },
          close: async () => {
            // 先停 checkpoint 定时器，再等在跑的那一拍结束，才停任务（#532）：那一拍还在往宿主机仓库写旁路
            // ref、往临时目录写 bundle，不等它就停任务，上游收尾删目录会撞上还在写的文件（#516 用例的
            // ENOTEMPTY 偶发失败）。等待有 ckptCloseWaitMs 的上限：tick 挂在死任务上时（/file 的 fetch 由
            // undici 自己的超时断开）close 也要能回来，别永远卡住；上限一到不再等、照常停任务。
            // Stop the checkpoint timer first, wait the in-flight beat out, then stop the task (#532): that beat is
            // still writing the sidecar ref into the host's repo and the bundle into a temp dir, and stopping the
            // task without waiting lets upstream teardown's rmSync race those writes (the sporadic ENOTEMPTY in
            // #516's case). The wait is capped at ckptCloseWaitMs: even with the beat stuck on a dead task (/file's
            // fetch gets severed by undici's own timeout) close must come back rather than hang forever; past the
            // cap it stops waiting and stops the task anyway.
            if (ckptTimer !== undefined) clearInterval(ckptTimer);
            if (ckptRunning !== undefined) {
              // tick 绝不抛由这里的 catch 兜住（close 不因一拍失败而砸）；上限定时器 unref + 收尾清掉。 / A
              // never-throwing beat is held here by this catch (one failed beat must not break close); the cap timer
              // is unref'd and cleared up afterwards.
              let cap: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  ckptRunning.catch(() => undefined),
                  new Promise<void>((resolve) => {
                    cap = setTimeout(() => resolve(), ckptCloseWaitMs);
                    cap.unref();
                  }),
                ]);
              } finally {
                if (cap !== undefined) clearTimeout(cap);
              }
            }
            // 不等 STOPPED：议题已结束，任务自己收尾。令牌文件在 finally 里删：StopTask 抛错也删（#553），删不掉只警告。
            // No waiting for STOPPED: the ticket is done; the task winds down on its own. The token file goes in a finally:
            // it's removed even when StopTask throws (#553); a failed removal only warns.
            try {
              await ecs.send(new ecsMod.StopTaskCommand({ cluster, task: taskArn, reason: "sandpipe: ticket finished" }));
            } finally {
              removeEcsToken(taskIdOf(taskArn), stateEnv);
              live.delete(taskArn);
            }
          },
        };
      },
    // as 断言到 EcsSandboxFactory：createIsolatedSandboxProvider 的返回不带 ecs / reapOrphans / listOwned / reclaim 字段，都在下面挂上。
    // The assertion lands on EcsSandboxFactory: createIsolatedSandboxProvider's return carries none of ecs / reapOrphans / listOwned / reclaim; all are attached below.
    })) as EcsSandboxFactory;

  // ECS 标记（#510）：能力档位的纯数据，checkCapabilities 经 ecsInfoOf 鸭子类型读它；region 用实际生效的值。customTaskDefinition
  //（#544）只在用户给了 taskDefinition 时写——resolveProject 拿它判「给了 taskDefinition 又配服务」的配置错误，没给时不写这个键。
  // The ECS marker (#510): plain data for the capability tiers, duck-read by checkCapabilities through ecsInfoOf; the region is the
  // effective one. customTaskDefinition (#544) is written only when the caller supplied a taskDefinition — resolveProject uses it to
  // flag the "taskDefinition plus services" config error; the key stays absent otherwise.
  provider.ecs = { stack: o.stack, region, cpuUnits, memoryMiB, ...(o.taskDefinition !== undefined ? { customTaskDefinition: true } : {}) };

  // 翻页列全集群里 RUNNING 的任务，再带 TAGS 查详情（100 个一批，DescribeTasks 的上限）；reapOrphans 和
  // findPreviewTask 共用这一套查询。
  // Page through the cluster's RUNNING tasks, then describe them with TAGS (batches of 100, DescribeTasks' limit);
  // reapOrphans and findPreviewTask share this one query.
  const describeRunningTasks = async (): Promise<TaskSummary[]> => {
    const arns: string[] = [];
    let nextToken: string | undefined;
    do {
      const page = (await ecs.send(new ecsMod.ListTasksCommand({ cluster, desiredStatus: "RUNNING", nextToken }))) as {
        taskArns?: string[];
        nextToken?: string;
      };
      arns.push(...(page.taskArns ?? []));
      nextToken = page.nextToken;
    } while (nextToken);
    const tasks: TaskSummary[] = [];
    for (let i = 0; i < arns.length; i += 100) {
      const d = (await ecs.send(
        new ecsMod.DescribeTasksCommand({ cluster, tasks: arns.slice(i, i + 100), include: ["TAGS"] }),
      )) as { tasks?: TaskSummary[] };
      tasks.push(...(d.tasks ?? []));
    }
    return tasks;
  };
  const labelsOf = (task: TaskSummary): Record<string, string> =>
    Object.fromEntries((task.tags ?? []).flatMap((x) => (x.key != null ? ([[x.key, x.value ?? ""]] as const) : [])));

  // 停一个任务并删它的令牌文件（reapOrphans 与退出收尾共用，#570 抽出）：停的成败由返回值报告（reapOrphans 据此计数、
  // 退出收尾据此告警），令牌文件不论停成败都删（#553，控制进程崩溃后留下的文件靠这里回收）；ARN 形状不对清不了文件，只吞掉。
  // Stop one task and drop its token file (shared by reapOrphans and the exit cleanup, factored out for #570): the stop's
  // outcome rides the return value (reapOrphans counts on it, the exit cleanup warns on it); the token file goes whether
  // the stop worked or not (#553 — files left by a crashed control process are reclaimed here); an ill-shaped ARN can't
  // have its file cleared — swallowed.
  const stopTaskAndDropToken = async (task: string, reason: string): Promise<boolean> => {
    const ok = await ecs.send(new ecsMod.StopTaskCommand({ cluster, task, reason })).then(
      () => true,
      () => false, // 停失败的不计数，照 daytona。 / Failed stops don't count, as in daytona.
    );
    try {
      removeEcsToken(taskIdOf(task), stateEnv);
    } catch {
      // 形状不对的 ARN 清不了文件，不影响回收。 / An ill-shaped ARN can't have its file cleared; the reclaim goes on.
    }
    return ok;
  };

  provider.reapOrphans = async () => {
    let stopped = 0;
    const items = (await describeRunningTasks()).map((task) => ({ arn: task.taskArn ?? "", labels: labelsOf(task) }));
    for (const orphan of orphansOf(items, repo, RUN_ID)) {
      if (await stopTaskAndDropToken(orphan.arn, "sandpipe: orphan reclaim")) stopped++;
    }
    return stopped;
  };

  // gc 的远端沙箱回收口（#1256）：listOwned 翻页列 RUNNING 任务、只回本仓库的（别的 run 的也在内；taskArn 形状不全
  // 的不列—— reclaim 也没法停）；reclaim 直接复用 stopTaskAndDropToken，停的成败由返回值报告。gc 侧再按本地交付
  // 状态判交付结束与否，这里不管交付。
  // gc's remote-sandbox reclaim port (#1256): listOwned pages through the RUNNING tasks and returns only this repo's
  // (other runs' included; an ill-shaped taskArn stays out — reclaim couldn't stop it anyway); reclaim reuses
  // stopTaskAndDropToken, the stop's outcome riding the return value. Whether the delivery has ended is gc's call by
  // the local delivery state; this side doesn't judge it.
  provider.listOwned = async () =>
    (await describeRunningTasks()).flatMap((task) => {
      const labels = labelsOf(task);
      return task.taskArn && labels["sandpipe.repo"] === repo ? [{ id: task.taskArn, labels }] : [];
    });
  provider.reclaim = (id: string) => stopTaskAndDropToken(id, "sandpipe: gc reclaim");

  // 退出收尾（#570）：控制进程收到 SIGINT / SIGTERM 时由 main 的 beforeExit 调用（本模块不自己注册信号——会绕过 onInterrupt
  // 的退出桩，await 跑不完）。停掉本次运行在本仓库的任务：live（创建中、还没交还给调用方的也在内）并上按标签筛出的 RUNNING
  // 任务（ListTasks 可能还看不到刚建的任务，所以取并集；列任务失败时仍停 live 里的），并行逐个 StopTask——与 exited 通知共用
  // onInterrupt 的 10 秒封顶，串行发会把收尾挤掉。过滤不能用 orphansOf：那个取的是「其他运行」的任务。
  // The exit cleanup (#570): called from main's beforeExit when the control process gets SIGINT / SIGTERM (this module
  // registers no signal of its own — that would bypass onInterrupt's exit stub and the await would never finish). It
  // stops this run's tasks in this repository: live (in-creation, not-yet-handed-over ones included) unioned with the
  // label-filtered RUNNING tasks (ListTasks may not see a just-created task yet, hence the union; a failed listing still
  // stops the live ones), one StopTask each, in parallel — the cleanup shares onInterrupt's 10 s cap with the exited
  // notification, and serializing would crowd it out. Not orphansOf as the filter: that one picks *other* runs' tasks.
  provider.stopRunTasks = async () => {
    shuttingDown = true;
    const targets = new Set(live);
    try {
      for (const task of await describeRunningTasks()) {
        const labels = labelsOf(task);
        if (task.taskArn && labels["sandpipe.repo"] === repo && labels["sandpipe.run"] === RUN_ID) targets.add(task.taskArn);
      }
    } catch (e) {
      // 列任务失败只告警：live 里的照停，退出不能被一次列表失败卡住。 / A failed listing only warns: the live ones
      // still stop — the exit must not hang on one failed list.
      console.warn(
        t(
          `  ⚠ 退出收尾列任务失败，只停本次运行新建的（${String(e).split("\n")[0]}）`,
          `  ⚠ listing tasks for the exit cleanup failed; stopping only this run's newly created ones (${String(e).split("\n")[0]})`,
        ),
      );
    }
    await Promise.all(
      [...targets].map(async (task) => {
        // 单个失败只告警，不影响其余任务的收尾。 / One failure only warns; the rest of the cleanup goes on.
        if (!(await stopTaskAndDropToken(task, "sandpipe: control process exit"))) {
          console.warn(t(`  ⚠ 退出收尾停任务 ${task} 失败`, `  ⚠ stopping task ${task} for the exit cleanup failed`));
        }
      }),
    );
  };

  // `sandpipe preview` 在 ECS 下按议题号反查任务（#546，E3a-4，#500 决定 3A、4）：sandpipe.repo 是本仓库且 sandpipe.issue
  // 是这个议题的 RUNNING 任务，取它的 privateIPv4Address；多个命中取第一个有 IP 的，不必比 startedAt。任务 ID（ARN 最后
  // 一段）一起带出（#553）：preview 拿它拼令牌文件的路径。没有返回 undefined，preview 那头报中英错误。不用 endpointOf——
  // 它拼的是执行服务的 7000 端口。
  // How `sandpipe preview` looks the task up by issue under ECS (#546, E3a-4, #500 decisions 3A and 4): the RUNNING task
  // whose sandpipe.repo is this repository and whose sandpipe.issue is the ticket; its privateIPv4Address is the answer,
  // the first hit carrying an IP winning among several — no startedAt comparison needed. The task ID (the ARN's last
  // segment) rides along (#553): preview builds the token file's path from it. None found returns undefined and preview's
  // side throws the zh/en error. Not endpointOf — that one builds the exec service's port 7000.
  provider.findPreviewTask = async (issue: string) => {
    for (const task of await describeRunningTasks()) {
      const labels = labelsOf(task);
      if (labels["sandpipe.repo"] !== repo || labels["sandpipe.issue"] !== issue) continue;
      const ip = task.attachments?.flatMap((a) => a.details ?? []).find((x) => x.name === "privateIPv4Address")?.value;
      if (ip && task.taskArn) return { ip, taskId: taskIdOf(task.taskArn) };
    }
    return undefined;
  };
  return provider;
}

/** 把目录打成 tar 流（解到 sandboxPath 后就是目录内容）。 / Tars a directory (its contents land in sandboxPath). */
function tarOf(dir: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // COPYFILE_DISABLE=1：macOS 的 bsdtar 会把 ._ 开头的 AppleDouble 文件打进包，这个变量关掉它；GNU tar 忽略该变量。
    // COPYFILE_DISABLE=1: macOS's bsdtar stuffs ._ AppleDouble files into the archive and this variable turns that off; GNU tar ignores it.
    const child = spawn("tar", ["-c", "-C", dir, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => {
      stderr += String(c);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(t(`tar 打包 ${dir} 失败（退出码 ${code}）：${stderr}`, `tar of ${dir} failed (exit ${code}): ${stderr}`)));
      else resolve(Buffer.concat(chunks));
    });
  });
}

/** 测试用：本进程的运行 ID。 / For tests: this process's run id. */
export const runIdForTest = (): string => RUN_ID;
