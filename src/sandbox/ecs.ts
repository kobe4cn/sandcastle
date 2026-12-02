// ECS Fargate 沙箱（E1c，#497，ADR 0015）：第三种隔离型 provider，每张票一个 Fargate 任务，票结束 StopTask。
// - 资源：CloudFormation 栈（deploy/aws/ecs-sandbox.yaml 部署）的 Outputs 给集群、子网、任务安全组；镜像已推好（opts.image，还要能在任务定义的
//   containerDefinitions 里对上号，用来定 containerOverrides 的容器名，对不上就报错）；任务定义也由调用方给（本票不自动注册）。
// - 执行通道：任务里的执行服务（assets/ecs-exec-server.mjs，#496），控制进程和任务同 VPC、只按 privateIPv4Address 访问，不用 ECS Exec。
// - 令牌：每个任务一个 32 字节随机令牌，任务环境变量里只放它的 sha256（SANDPIPE_EXEC_TOKEN_SHA256），明文只在控制进程内存里、只进
//   Authorization 头；AWS 凭据走宿主机默认凭据链（EC2 实例角色），从不进任务环境。
// - 环境：沙箱的环境变量不进 RunTask（请求会被 CloudTrail 原样记录、ecs:DescribeTasks 也读得到），留在控制进程闭包里、随每次 /exec
//   请求体走带令牌的通道发给执行服务。
// - 归属与孤儿回收：任务打 sandpipe.repo（仓库路径哈希）/ sandpipe.run（本次运行 ID）标签，reapOrphans 停掉本仓库其他运行的任务。
// 配置里这样用：`sandbox: await ecsSandbox(opts)`。要把 @aws-sdk/client-ecs 和 @aws-sdk/client-cloudformation 和 sandpipe 装在一起（可选依赖，
// 还没声明进 package.json，见 #507）。
//
// The ECS Fargate sandbox (E1c, #497, ADR 0015): the third isolated provider — one Fargate task per ticket, StopTask when the ticket ends.
// - Resources: a CloudFormation stack (deployed from deploy/aws/ecs-sandbox.yaml) exports the cluster, subnets and task security group; the image is already
//   pushed (opts.image, and it must match a container in the task definition, which picks the containerOverrides name — a mismatch errors out); the task
//   definition is caller-supplied too (not auto-registered in this ticket).
// - Exec channel: the in-task exec service (assets/ecs-exec-server.mjs, #496); the control process sits in the same VPC and only uses the
//   privateIPv4Address, never ECS Exec.
// - Token: a fresh 32-byte random token per task; only its sha256 (SANDPIPE_EXEC_TOKEN_SHA256) enters the task environment — the plaintext stays in
//   control-process memory and only ever goes into the Authorization header; AWS credentials use the host's default credential chain (the EC2 instance
//   role) and never enter the task.
// - Environment: the sandbox's env never enters RunTask (CloudTrail records the request verbatim and ecs:DescribeTasks can read it); it stays in the
//   control process's closure and rides each /exec request body over the tokened channel to the exec service.
// - Ownership and orphan reclaim: tasks carry sandpipe.repo (repo path hash) / sandpipe.run (this run's id) labels; reapOrphans stops this repo's tasks
//   left by other runs.
// Use it in the config as `sandbox: await ecsSandbox(opts)`. @aws-sdk/client-ecs and @aws-sdk/client-cloudformation must be installed next to sandpipe
// (optional dependencies, not yet declared in package.json — see #507).
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { createIsolatedSandboxProvider } from "@ai-hero/sandcastle";
import { sleepUntil } from "../limit-wait.ts";
import { t } from "../term.ts";
import { orphansOf, repoLabel, type ReapingSandboxFactory } from "./daytona.ts";

/** 任务里的工作目录（.sandcastle/Containerfile 的 WORKDIR 是 /home/agent）。 / The work directory inside the task (the Containerfile's WORKDIR is /home/agent). */
const WORKTREE = "/home/agent/workspace";
/** 执行服务端口（任务安全组只放行 7000）。 / The exec service port (the task security group only admits 7000). */
const EXEC_PORT = 7000;

/** 本进程的运行 ID（标签用）。 / This process's run id (for labels). */
const RUN_ID = randomUUID();

export type EcsSandboxOptions = {
  /** CloudFormation 栈名（deploy/aws/ecs-sandbox.yaml 部署），Outputs 给集群、子网、任务安全组。 / The CloudFormation stack name (deployed from deploy/aws/ecs-sandbox.yaml); its Outputs carry the cluster, subnets and task security group. */
  stack: string;
  /** AWS 区域，默认环境变量 AWS_REGION。 / The AWS region, default the AWS_REGION env var. */
  region?: string;
  /** 已推好的镜像；必须和任务定义里某个容器的 image 一致（用来定 containerOverrides 的容器名，对不上就报错）。 / The already-pushed image; it must equal some container's image in the task definition (that picks the containerOverrides name — a mismatch errors out). */
  image: string;
  /** 任务定义（族名或完整 ARN；控制进程的策略只允许族名 sandpipe / sandpipe-*）。 / The task definition (family or full ARN; the control-process policy only admits the sandpipe / sandpipe-* families). */
  taskDefinition: string;
  /** 任务要不要公有 IP，默认 true（ADR 0015 第一版：公有子网、出站不限）。 / Whether the task gets a public IP, default true (ADR 0015 first cut: public subnet, unrestricted egress). */
  assignPublicIp?: boolean;
  /** 从 RunTask 到执行服务 /health 通的总超时（秒），默认 300。 / The total timeout (seconds) from RunTask to the exec service answering /health, default 300. */
  readyTimeoutS?: number;
};

// 真 SDK 的类型没装（可选依赖），本地只声明用到的最小形状。
// The real SDK's types aren't installed (optional dependency), so only the minimal shapes in use are declared locally.

export type RunTaskInput = {
  cluster?: string;
  taskDefinition?: string;
  launchType?: string;
  count?: number;
  networkConfiguration?: { awsvpcConfiguration?: { subnets?: string[]; securityGroups?: string[]; assignPublicIp?: string } };
  overrides?: { containerOverrides?: { name?: string; environment?: { name: string; value: string }[] }[] };
  tags?: { key: string; value: string }[];
};
export type DescribeTasksInput = { cluster?: string; tasks?: string[]; include?: string[] };
export type ListTasksInput = { cluster?: string; desiredStatus?: string; nextToken?: string };
export type StopTaskInput = { cluster?: string; task?: string; reason?: string };

/** AWS 命令对象的最小形状。 / The minimal shape of an AWS command object. */
type AwsCommand = { readonly input?: unknown };
/** AWS 客户端的最小形状：只用 send(command)。 / The minimal shape of an AWS client: only send(command). */
type AwsClient = { send(command: AwsCommand): Promise<unknown> };
type EcsModule = {
  ECSClient: new (config: { region?: string }) => AwsClient;
  RunTaskCommand: new (input: RunTaskInput) => AwsCommand;
  DescribeTasksCommand: new (input: DescribeTasksInput) => AwsCommand;
  StopTaskCommand: new (input: StopTaskInput) => AwsCommand;
  ListTasksCommand: new (input: ListTasksInput) => AwsCommand;
  DescribeTaskDefinitionCommand: new (input: { taskDefinition?: string }) => AwsCommand;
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
  /** 仓库根（仓库标签用），默认当前目录。 / The repo root (for the repo label), default cwd. */
  root?: string;
  /** 执行服务地址；只在拿到任务 IP 之后才调（测试里服务要等 RunTask 送出令牌 sha256 后才起、那时才知道端口）。 / The exec service's base URL; called only after the task IP is known (the test service starts once RunTask hands over the token sha256 — only then is its port known). */
  endpoint?: (ip: string) => string;
  /** 轮询间隔毫秒，默认 1000。 / The poll interval in milliseconds, default 1000. */
  pollMs?: number;
  /** 任务里的工作目录，只给测试用（指到临时目录，免得在宿主机上真去建它），默认 /home/agent/workspace。 / The workdir inside the task, for tests only (points at a temp dir so the host never actually creates it), default /home/agent/workspace. */
  workdir?: string;
};

type StackSummary = { Outputs?: { OutputKey?: string; OutputValue?: string }[] };
type TaskSummary = {
  taskArn?: string;
  lastStatus?: string;
  stoppedReason?: string;
  containers?: { reason?: string }[];
  attachments?: { details?: { name?: string; value?: string }[] }[];
  tags?: { key?: string; value?: string }[];
};

/**
 * 建 ECS 沙箱 provider 工厂（配置里 `sandbox: await ecsSandbox(opts)`）。async 是因为要先加载两个 AWS SDK 模块、读栈 Outputs、
 * 查任务定义里的容器名。凭据走宿主机默认凭据链（EC2 实例角色），代码里不碰。
 * Builds the ECS sandbox provider factory (`sandbox: await ecsSandbox(opts)` in the config). Async because the two AWS SDK modules load first, then the
 * stack Outputs are read and the task definition's container name resolved. Credentials use the host's default credential chain (the EC2 instance role);
 * this code never touches them.
 */
export async function ecsSandbox(o: EcsSandboxOptions, deps: EcsSandboxDeps = {}): Promise<ReapingSandboxFactory> {
  // 模块名放变量里：可选依赖（#507 才声明进 package.json），类型检查和打包都不去解析它；SDK 从 sandpipe 自己所在的位置解析，
  // 所以要和 sandpipe 装在一起，只装在项目里而用 pnpm dlx 跑是找不到的。
  // The module names sit in variables: optional dependencies (declared in package.json only by #507) that neither the type check nor the bundle resolves.
  // The SDK resolves from where sandpipe itself lives, so it must sit next to sandpipe: installing it in the project but running via pnpm dlx won't find it.
  const ecsName = "@aws-sdk/client-ecs";
  const cfnName = "@aws-sdk/client-cloudformation";
  const hint = () =>
    t(
      "用 ECS 沙箱要把 @aws-sdk/client-ecs 和 @aws-sdk/client-cloudformation 和 sandpipe 装在一起：pnpm dlx --package sandpipe --package @aws-sdk/client-ecs --package @aws-sdk/client-cloudformation sandpipe run；或在项目里 pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-cloudformation 后用 pnpm exec sandpipe run",
      "The ECS sandbox needs @aws-sdk/client-ecs and @aws-sdk/client-cloudformation installed next to sandpipe: pnpm dlx --package sandpipe --package @aws-sdk/client-ecs --package @aws-sdk/client-cloudformation sandpipe run, or pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-cloudformation in the project and use pnpm exec sandpipe run",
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
  const workdir = deps.workdir ?? WORKTREE;
  const repo = repoLabel(deps.root ?? process.cwd());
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

  // 任务定义里找 opts.image 对应的容器，定 containerOverrides 的名字（RunTask 覆盖不了镜像，只能按名字传环境变量）。
  // Find the container whose image is opts.image to name the override (RunTask can't swap the image; env rides on the container's name).
  const td = (await ecs.send(new ecsMod.DescribeTaskDefinitionCommand({ taskDefinition: o.taskDefinition }))) as {
    taskDefinition?: { containerDefinitions?: { name?: string; image?: string }[] };
  };
  const containerDefinitions = td.taskDefinition?.containerDefinitions ?? [];
  const containerName = containerDefinitions.find((c) => c.image === o.image)?.name;
  if (!containerName) {
    const images = containerDefinitions.map((c) => c.image ?? "?").join(", ") || t("无", "none");
    throw new Error(
      t(
        `任务定义 ${o.taskDefinition} 里没有镜像 ${o.image} 的容器（现有：${images}），RunTask 没法给这个镜像传环境变量`,
        `Task definition ${o.taskDefinition} has no container with image ${o.image} (has: ${images}); RunTask cannot pass env to that image`,
      ),
    );
  }

  const provider = ((env: Record<string, string>) =>
    createIsolatedSandboxProvider({
      name: "ecs",
      env,
      create: async ({ env: taskEnv }) => {
        // 每个任务一个随机令牌；任务环境只放它的 sha256，明文只在下面的 auth 头里（ADR 0015「令牌」）。
        // 上游的 taskEnv 不进 RunTask（CloudTrail 会原样记录请求，ecs:DescribeTasks 也读得到），留在闭包里随每次 /exec 请求体发给执行服务。
        // A fresh random token per task; the task env only gets its sha256 — the plaintext lives only in the auth header below (ADR 0015 "token").
        // The upstream taskEnv never enters RunTask (CloudTrail records the request verbatim and ecs:DescribeTasks can read it); it stays in this
        // closure and rides each /exec request body to the exec service instead.
        const token = randomBytes(32).toString("hex");
        const environment = [{ name: "SANDPIPE_EXEC_TOKEN_SHA256", value: createHash("sha256").update(token).digest("hex") }];
        const run = (await ecs.send(
          new ecsMod.RunTaskCommand({
            cluster,
            taskDefinition: o.taskDefinition,
            launchType: "FARGATE",
            count: 1,
            networkConfiguration: {
              awsvpcConfiguration: { subnets, securityGroups: [securityGroup], assignPublicIp: o.assignPublicIp === false ? "DISABLED" : "ENABLED" },
            },
            overrides: { containerOverrides: [{ name: containerName, environment }] },
            tags: [
              { key: "sandpipe.repo", value: repo },
              { key: "sandpipe.run", value: RUN_ID },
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

        // NDJSON 流式读 /exec：自己按 \n 切行（分块会断在行中间），{"line":…} 回调 onLine 并攒进 stdout，{"exit":…} 收尾。
        // Stream /exec's NDJSON: split on \n ourselves (chunks break mid-line); {"line":…} feeds onLine and accumulates stdout, {"exit":…} closes.
        const execOnServer = async (
          command: string,
          execOpts: { onLine?: (line: string) => void; cwd?: string; sudo?: boolean; stdin?: string } = {},
        ): Promise<{ stdout: string; exitCode: number }> => {
          const res = await fetch(`${base}/exec`, {
            method: "POST",
            headers: { ...auth, "content-type": "application/json" },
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
              throw new Error(
                t(
                  `ECS 任务 STOPPED：${task.stoppedReason ?? "没给原因"}${containers ? `（容器：${containers}）` : ""}`,
                  `The ECS task STOPPED: ${task.stoppedReason ?? "no reason"}${containers ? ` (containers: ${containers})` : ""}`,
                ),
              );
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
          for (;;) {
            try {
              const res = await fetch(`${base}/health`, { headers: auth });
              if (res.status === 200) break;
              why = t(`/health 返回 ${res.status}`, `/health answered ${res.status}`);
            } catch (e) {
              why = t(`/health 连不上（${String(e)}）`, `/health unreachable (${String(e)})`);
            }
            if (Date.now() >= deadline) overdue(why);
            await sleepUntil(Date.now() + pollMs);
          }
          // cwd 显式给 /：工作目录这时还不存在，默认的工作目录会让执行服务的 spawn 直接 ENOENT（真实 AWS 实测）。
          // cwd is explicitly /: the workdir doesn't exist yet, and the default workdir makes the exec service's spawn fail with ENOENT (seen on real AWS).
          const made = await execOnServer(`mkdir -p ${workdir}`, { cwd: "/" });
          if (made.exitCode !== 0) {
            throw new Error(
              t(
                `在 ECS 任务里建工作目录 ${workdir} 失败（退出码 ${made.exitCode}）：${made.stdout}`,
                `Creating the workdir ${workdir} in the ECS task failed (exit code ${made.exitCode}): ${made.stdout}`,
              ),
            );
          }
        } catch (e) {
          await ecs.send(new ecsMod.StopTaskCommand({ cluster, task: taskArn, reason: "sandpipe: not ready" })).then(
            () => undefined,
            () => undefined,
          );
          throw e;
        }
        return {
          worktreePath: workdir,
          sandboxId: taskArn,
          // 执行服务不分流，stdout 放全部输出、stderr 空串。 / The exec service doesn't split streams: stdout carries everything, stderr stays empty.
          exec: (command: string, execOpts: { onLine?: (line: string) => void; cwd?: string; sudo?: boolean; stdin?: string } = {}) =>
            execOnServer(command, execOpts).then((r) => ({ ...r, stderr: "" })),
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
            const res = await fetch(`${base}/file?path=${encodeURIComponent(sandboxPath)}`, { headers: auth });
            if (!res.ok) {
              const text = await res.text();
              throw new Error(t(`拷出 ${sandboxPath} 失败（/file ${res.status}）：${text}`, `Copying out ${sandboxPath} failed (/file ${res.status}): ${text}`));
            }
            mkdirSync(dirname(hostPath), { recursive: true });
            writeFileSync(hostPath, Buffer.from(await res.arrayBuffer()));
          },
          close: async () => {
            // 不等 STOPPED：票已结束，任务自己收尾。 / No waiting for STOPPED: the ticket is done; the task winds down on its own.
            await ecs.send(new ecsMod.StopTaskCommand({ cluster, task: taskArn, reason: "sandpipe: ticket finished" }));
          },
        };
      },
    })) as ReapingSandboxFactory;

  provider.reapOrphans = async () => {
    // 翻页列全集群里 RUNNING 的任务，再带 TAGS 查详情（100 个一批，DescribeTasks 的上限）。
    // Page through the cluster's RUNNING tasks, then describe them with TAGS (batches of 100, DescribeTasks' limit).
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
    let stopped = 0;
    for (let i = 0; i < arns.length; i += 100) {
      const d = (await ecs.send(
        new ecsMod.DescribeTasksCommand({ cluster, tasks: arns.slice(i, i + 100), include: ["TAGS"] }),
      )) as { tasks?: TaskSummary[] };
      const items = (d.tasks ?? []).map((task) => ({
        arn: task.taskArn ?? "",
        labels: Object.fromEntries((task.tags ?? []).flatMap((x) => (x.key != null ? ([[x.key, x.value ?? ""]] as const) : []))),
      }));
      for (const orphan of orphansOf(items, repo, RUN_ID)) {
        await ecs.send(new ecsMod.StopTaskCommand({ cluster, task: orphan.arn, reason: "sandpipe: orphan reclaim" })).then(
          () => stopped++,
          () => undefined, // 停失败的不计数，照 daytona。 / Failed stops don't count, as in daytona.
        );
      }
    }
    return stopped;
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
