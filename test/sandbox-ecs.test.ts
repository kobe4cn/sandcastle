// src/sandbox/ecs.ts（ECS Fargate 沙箱 provider，E1c，#497）的测试：假 ECS / CloudFormation 客户端按命令类名分派、记录收到的参数，
// 执行服务用 #496 的真实子进程，「私有 IP」指到 127.0.0.1、端口经 deps.endpoint 注入（服务要等 RunTask 送出令牌 sha256 后才起）。
// Tests for src/sandbox/ecs.ts (the ECS Fargate sandbox provider, E1c, #497): fake ECS / CloudFormation clients dispatch by command class name and
// record what they get; the exec service is #496's real child process; the "private IP" is 127.0.0.1 with the port injected via deps.endpoint
// (the service starts only after RunTask hands over the token sha256).
import { execFileSync, execSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ecsInfoOf,
  ecsSandbox,
  previewFinderOf,
  runIdForTest,
  type AwsClient,
  type DescribeTasksInput,
  type EcsSandboxFactory,
  type EcsSandboxDeps,
  type EcsSandboxOptions,
  type ListTasksInput,
  type RunTaskInput,
  type StopTaskInput,
} from "../src/sandbox/ecs.ts";
import { derivedContainerfile, imageTag, internalServices, servicesHash8, type Exec } from "../src/sandbox/ecs-image.ts";
import type { ResolvedServices } from "../src/services.ts";
import { repoLabel } from "../src/sandbox/daytona.ts";
import { NEVER_RETRY_TEXT, resourceLimitLine, spotReclaimedLine, TRANSIENT } from "../src/lifecycle.ts";
import { INTERRUPT } from "../src/events.ts";
import { adoptCheckpoint } from "../src/ticket-branch.ts";
import { trySh } from "../src/shell.ts";
import { setTermLanguage } from "../src/term.ts";

const SCRIPT = fileURLToPath(new URL("../assets/ecs-exec-server.mjs", import.meta.url));
const ASSETS = fileURLToPath(new URL("../assets/", import.meta.url));
const ARN = "arn:aws:ecs:ap-southeast-2:123:task/sandpipe/abc";
const CLUSTER = "arn:aws:ecs:ap-southeast-2:123:cluster/sandpipe";

beforeEach(() => {
  setTermLanguage("zh", {});
});

// ---- 执行服务子进程（照 test/ecs-exec-server.test.ts 的起法）。 / The exec-service child (spawned as in test/ecs-exec-server.test.ts). ----

const children: ChildProcessWithoutNullStreams[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await killAndWait(child);
});

// 等子进程 stdout 打出就绪行 {"listening":<port>}，返回实际端口。 / Wait for the child's readiness line {"listening":<port>} and return the real port.
function waitListening(child: ChildProcessWithoutNullStreams): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("exec server never reported listening")), 15_000);
    child.stdout.on("data", (d: Buffer) => {
      const m = /"listening":(\d+)/.exec(String(d));
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`exec server exited before listening: ${code}`));
    });
  });
}

// 收掉子进程并等它退出，别留孤儿拖住 vitest。 / Kill the child and wait for its exit so no orphan keeps vitest alive.
function killAndWait(child: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done();
    }, 5_000);
    child.on("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill();
  });
}

// 假 RunTask 的配套：从环境变量里取令牌 sha256 起服务子进程（SANDPIPE_EXEC_PORT=0 随机端口），返回实际端口。
// The fake RunTask's companion: takes the token sha256 from the env, starts the service child (SANDPIPE_EXEC_PORT=0 → random port) and returns the real port.
async function startServer(environment: { name: string; value: string }[]): Promise<number> {
  const sha = environment.find((e) => e.name === "SANDPIPE_EXEC_TOKEN_SHA256")?.value ?? "";
  const child = spawn(process.execPath, [SCRIPT], {
    env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), SANDPIPE_EXEC_PORT: "0", SANDPIPE_EXEC_TOKEN_SHA256: sha },
  });
  children.push(child);
  return waitListening(child);
}

// ---- 假 SDK 模块与客户端。 / The fake SDK modules and clients. ----

// 命令类只存 input，类名和生产代码用的真 SDK 类名一致，客户端按 constructor.name 分派。
// The command classes only store input; their names match the real SDK classes production builds, and the client dispatches on constructor.name.
class RunTaskCommand {
  constructor(public input: RunTaskInput) {}
}
class DescribeTasksCommand {
  constructor(public input: DescribeTasksInput) {}
}
class StopTaskCommand {
  constructor(public input: StopTaskInput) {}
}
class ListTasksCommand {
  constructor(public input: ListTasksInput) {}
}
class DescribeTaskDefinitionCommand {
  constructor(public input: { taskDefinition?: string }) {}
}
class RegisterTaskDefinitionCommand {
  constructor(public input: Record<string, unknown>) {}
}
class DescribeStacksCommand {
  constructor(public input: { StackName?: string }) {}
}

const ecsSdk = {
  // 客户端不会被构造（测试注入 deps.ecs），构造了就说明接线错了。 / The client is never constructed (tests inject deps.ecs); being constructed means the wiring is wrong.
  ECSClient: class {
    constructor(_config: { region?: string }) {}
    async send(_command: unknown): Promise<unknown> {
      throw new Error("tests inject deps.ecs");
    }
  },
  RunTaskCommand,
  DescribeTasksCommand,
  StopTaskCommand,
  ListTasksCommand,
  DescribeTaskDefinitionCommand,
  RegisterTaskDefinitionCommand,
};
const cfnSdk = {
  CloudFormationClient: class {
    constructor(_config: { region?: string }) {}
    async send(_command: unknown): Promise<unknown> {
      throw new Error("tests inject deps.cfn");
    }
  },
  DescribeStacksCommand,
};

// ECR 的假命令类（E1d 自动构建路径用），ECRClient 只是凑 EcrModule 的形状、不会被构造。 / The fake ECR command classes (for the
// E1d automatic-build path); ECRClient merely fills EcrModule's shape and never constructs.
class BatchGetImageCommand {
  constructor(public input: { repositoryName?: string; imageIds?: { imageTag?: string }[] }) {}
}
class GetAuthorizationTokenCommand {
  constructor(public input?: { registryIds?: string[] }) {}
}
const ecrSdk = {
  ECRClient: class {
    constructor(_config: { region?: string }) {}
    async send(_command: unknown): Promise<unknown> {
      throw new Error("tests inject deps.ecr");
    }
  },
  BatchGetImageCommand,
  GetAuthorizationTokenCommand,
};

// 自动构建用例的假 ECR：BatchGetImage 按 hasImage 答，GetAuthorizationToken 回 base64 的 AWS:<密码>。 / The auto-build cases'
// fake ECR: BatchGetImage answers per hasImage, GetAuthorizationToken returns the base64 of AWS:<password>.
const ECR_PASSWORD = "topsecret-ecr-password-123";
const REPO_URI = "123456.dkr.ecr.ap-southeast-2.amazonaws.com/sandpipe/some-repo";
function fakeEcrClient(calls: Call[], hasImage: boolean): AwsClient {
  return {
    async send(command: object): Promise<unknown> {
      const name = command.constructor.name;
      const input = (command as { input?: unknown }).input;
      calls.push({ name, input });
      if (name === "BatchGetImageCommand") return hasImage ? { images: [{}] } : { images: [] };
      if (name === "GetAuthorizationTokenCommand")
        return { authorizationData: [{ authorizationToken: Buffer.from(`AWS:${ECR_PASSWORD}`).toString("base64") }] };
      throw new Error(`unexpected command ${name}`);
    },
  };
}

// 记录型命令执行器（podman 的 --version / login / build / push 全按成功回）。 / A recording command runner (podman's
// --version / login / build / push all answer success).
type ExecCall = { cmd: string; args: string[]; stdin?: string };
const recordingExec = (log: ExecCall[]): Exec => async (cmd, args, callOpts = {}) => {
  log.push({ cmd, args, stdin: callOpts.stdin });
  return { code: 0, out: "" };
};

type Call = { name: string; input: unknown };

// 记录调用的假客户端。 / A recording fake client.
function fakeClient(calls: Call[], dispatch: (name: string, input: unknown) => unknown) {
  return {
    async send(command: object): Promise<unknown> {
      const name = command.constructor.name;
      const input = (command as { input?: unknown }).input;
      calls.push({ name, input });
      return dispatch(name, input);
    },
  };
}

// 测试里拿到的沙箱句柄。 / The sandbox handle as seen in tests.
type Handle = {
  worktreePath: string;
  sandboxId?: string;
  exec(command: string, options?: { onLine?: (line: string) => void; cwd?: string; sudo?: boolean; stdin?: string }): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  copyIn(hostPath: string, sandboxPath: string): Promise<void>;
  copyFileOut(sandboxPath: string, hostPath: string): Promise<void>;
  close(): Promise<void>;
};
type Factory = (env: Record<string, string>, limits?: { commandS?: number; ticketS?: number; services?: ResolvedServices; issue?: string; networkMode?: "default" | "internal" }) => { tag: string; name: string; create(options: { env: Record<string, string> }): Promise<Handle> };

// 挑某条命令的入参，没调过就报错。 / Picks a command's input; errors when it was never called.
function inputOf<T>(calls: Call[], name: string): T {
  const hit = calls.find((c) => c.name === name);
  if (!hit) throw new Error(`no ${name} call recorded`);
  return hit.input as T;
}

// 从 RunTask 覆盖的容器环境变量里取一个值。 / Picks one overridden container env value out of RunTask.
function environmentOf(run: RunTaskInput, name: string): string | undefined {
  return run.overrides?.containerOverrides?.[0]?.environment?.find((e) => e.name === name)?.value;
}

// DescribeTasks 的默认序列：第一次 PROVISIONING，之后 RUNNING 且带私有 IP。
// DescribeTasks' default sequence: PROVISIONING first, then RUNNING with the private IP.
function defaultTask(call: number) {
  return {
    tasks: [
      call === 1
        ? { taskArn: ARN, lastStatus: "PROVISIONING" }
        : {
            taskArn: ARN,
            lastStatus: "RUNNING",
            attachments: [{ details: [{ name: "networkInterfaceId", value: "eni-1" }, { name: "privateIPv4Address", value: "127.0.0.1" }] }],
          },
    ],
  };
}

// 常用假后端：栈 Outputs、任务定义、RunTask 起服务、DescribeTasks 走默认序列，其余由用例覆盖。
// The usual fake backend: stack Outputs, task definition, RunTask starting the service, DescribeTasks on the default sequence; cases override the rest.
async function makeFactory(
  overrides: {
    runTask?: (input: RunTaskInput) => unknown;
    describeTasks?: (input: DescribeTasksInput, call: number) => unknown;
    stopTask?: (input: StopTaskInput) => unknown;
    listTasks?: (input: ListTasksInput) => unknown;
    describeTaskDefinition?: () => unknown;
  } = {},
  opts: {
    readyTimeoutS?: number;
    endpoint?: (ip: string) => string;
    workdir?: string | null;
    /** 覆盖沙箱选项（自动路径用例置 image / taskDefinition 为 undefined）。 / Overrides sandbox options (auto-path cases set image / taskDefinition to undefined). */
    sandbox?: Partial<EcsSandboxOptions>;
    /** 仓库根（默认 /r/repo；自动路径用例指到放了 Containerfile 的临时目录）。 / The repo root (/r/repo by default; auto-path cases point it at a temp dir holding a Containerfile). */
    root?: string;
    /** assets 目录（自动路径用例指到仓库的 assets/）。 / The assets dir (auto-path cases point it at the repo's assets/). */
    assetsDir?: string;
    /** 命令执行器（不给就用记录型的）。 / The command runner (a recording one by default). */
    exec?: Exec;
    /** 假 ECR 客户端（不给就没有镜像、走构建）。 / The fake ECR client (no image by default, so the build runs). */
    ecr?: AwsClient;
    /** 用 Fargate Spot（E4，#501）。 / Use Fargate Spot (E4, #501). */
    spot?: boolean;
    /** checkpoint 定时器间隔毫秒（E4b，#516；不传走 checkpointS 默认 300 秒的换算，测试里才等得到）。 / The checkpoint timer interval in ms (E4b, #516; the default is checkpointS's 300 s — only the injection is waitable in tests). */
    checkpointMs?: number;
    /** close 等在跑 checkpoint tick 的上限毫秒（#532；真默认 30 秒，等不起才注入小值）。 / The cap on close's wait for the in-flight checkpoint tick, in ms (#532; the real default is 30 s — tests inject less to not wait it out). */
    ckptCloseWaitMs?: number;
    /** 栈输出带不带 #555 的 InternalTaskSecurityGroupId / PrivateSubnetIds（默认带；internal 缺失用例置 false 模拟旧栈）。 / Whether the stack outputs carry #555's InternalTaskSecurityGroupId / PrivateSubnetIds (default yes; a missing-internal case sets false to mimic an old stack). */
    internalOutputs?: boolean;
    /** 栈输出带不带 RepositoryUri（默认带；#557 缺输出用例置 false 模拟只给 image、栈却没导它的配置）。 / Whether the stack outputs carry RepositoryUri (default yes; a #557 case sets false to mimic an image-only config whose stack lacks it). */
    repositoryUri?: boolean;
    /** internal 模式注入的假代理启动（不真起宿主机子进程）。 / The fake proxy starter injected for internal (no real host child). */
    startProxy?: EcsSandboxDeps["startProxy"];
    /** internal 模式注入的假控制进程地址（不访问 169.254.169.254）。 / The fake controller address injected for internal (no 169.254.169.254 access). */
    controllerIp?: EcsSandboxDeps["controllerIp"];
    /** 令牌文件的环境（#553）；不注入也会给一个临时 XDG_STATE_HOME，别写进真实的 ~/.local/state。 / The token-file env (#553); even unset a temp XDG_STATE_HOME goes in — never the real ~/.local/state. */
    stateEnv?: NodeJS.ProcessEnv;
  } = {},
) {
  const calls: Call[] = [];
  const execCalls: ExecCall[] = [];
  // 令牌文件默认指到临时目录（#553）：stateEnv 缺省是 process.env，不注入就会写进真实的 ~/.local/state。
  // The token files default into a temp dir (#553): stateEnv defaults to process.env, so without injection they'd land in the real ~/.local/state.
  const stateHome = mkdtempSync(join(tmpdir(), "ecs-token-state-"));
  // 工作目录放在临时目录下一个还不存在的子目录：mkdir 照样要从无到有建它，又不碰 /home/agent（CI 用户没写权限）；null 表示不传、走默认。
  // The workdir is a not-yet-existing subdirectory of a temp dir: mkdir still has to create it from scratch without touching /home/agent (the CI user can't write there); null means leave it out and use the default.
  const workdir = opts.workdir === undefined ? join(mkdtempSync(join(tmpdir(), "ecs-workdir-")), "ws") : opts.workdir;
  let port = 0;
  let describeCalls = 0;
  const ecs = fakeClient(calls, (name, input) => {
    switch (name) {
      case "DescribeTaskDefinitionCommand":
        return overrides.describeTaskDefinition?.() ?? { taskDefinition: { containerDefinitions: [{ name: "agent", image: "ecr/agent:1" }], cpu: "2048", memory: "4096" } };
      case "RegisterTaskDefinitionCommand":
        return {};
      case "RunTaskCommand": {
        const overridden = overrides.runTask?.(input as RunTaskInput);
        if (overridden) return overridden;
        // 记下端口：endpoint 闭包要等 RunTask 之后才知道它。 / Record the port: the endpoint closure only learns it after RunTask.
        return startServer((input as RunTaskInput).overrides?.containerOverrides?.[0]?.environment ?? []).then((p) => {
          port = p;
          return { tasks: [{ taskArn: ARN }] };
        });
      }
      case "DescribeTasksCommand":
        describeCalls++;
        return overrides.describeTasks?.(input as DescribeTasksInput, describeCalls) ?? defaultTask(describeCalls);
      case "StopTaskCommand":
        return overrides.stopTask?.(input as StopTaskInput) ?? {};
      case "ListTasksCommand":
        return overrides.listTasks?.(input as ListTasksInput) ?? { taskArns: [] };
      default:
        throw new Error(`unexpected command ${name}`);
    }
  });
  const cfn = fakeClient(calls, () => ({
    Stacks: [
      {
        Outputs: [
          { OutputKey: "ClusterArn", OutputValue: CLUSTER },
          { OutputKey: "TaskSecurityGroupId", OutputValue: "sg-task" },
          { OutputKey: "SubnetIds", OutputValue: "subnet-a,subnet-b" },
          // E1d 自动路径还要的三个输出。 / The three outputs the E1d automatic path also needs.
          ...(opts.repositoryUri === false ? [] : [{ OutputKey: "RepositoryUri", OutputValue: REPO_URI }]),
          { OutputKey: "ExecutionRoleArn", OutputValue: "arn:aws:iam::123456:role/sandpipe-execution" },
          { OutputKey: "LogGroupName", OutputValue: "/aws/ecs/sandpipe-test" },
          // #555 的两个新输出（#556 internal 模式用）；置 false 可模拟没升级的旧栈。 / #555's two new outputs (for
          // #556's internal mode); false mimics a stack not yet upgraded.
          ...(opts.internalOutputs === false
            ? []
            : [
                { OutputKey: "InternalTaskSecurityGroupId", OutputValue: "sg-internal" },
                { OutputKey: "PrivateSubnetIds", OutputValue: "subnet-priv-a,subnet-priv-b" },
              ]),
        ],
      },
    ],
  }));
  const factory = await ecsSandbox(
    {
      stack: "sandpipe-ecs-sandbox",
      image: "ecr/agent:1",
      taskDefinition: "sandpipe-agent",
      ...(opts.readyTimeoutS !== undefined ? { readyTimeoutS: opts.readyTimeoutS } : {}),
      ...(opts.spot !== undefined ? { spot: opts.spot } : {}),
      ...opts.sandbox,
    },
    {
      ecs,
      cfn,
      ecsSdk,
      cfnSdk,
      ecr: opts.ecr ?? fakeEcrClient(calls, false),
      ecrSdk,
      exec: opts.exec ?? recordingExec(execCalls),
      root: opts.root ?? "/r/repo",
      pollMs: 5,
      // Spot 回收确认的轮询也走可注入参数（默认 2 秒 / 30 秒），测试里别真等。 / The Spot-reclaim confirmation poll is
      // injectable too (defaults 2 s / 30 s); tests must not actually wait.
      spotPollMs: 5,
      spotPollBudgetMs: 100,
      ...(opts.checkpointMs !== undefined ? { checkpointMs: opts.checkpointMs } : {}),
      ...(opts.ckptCloseWaitMs !== undefined ? { ckptCloseWaitMs: opts.ckptCloseWaitMs } : {}),
      ...(opts.startProxy !== undefined ? { startProxy: opts.startProxy } : {}),
      ...(opts.controllerIp !== undefined ? { controllerIp: opts.controllerIp } : {}),
      stateEnv: opts.stateEnv ?? { XDG_STATE_HOME: stateHome },
      endpoint: opts.endpoint ?? ((ip) => `http://${ip}:${port}`),
      ...(opts.assetsDir !== undefined ? { assetsDir: opts.assetsDir } : {}),
      ...(workdir === null ? {} : { workdir }),
    },
  );
  return { factory: factory as unknown as Factory, calls, execCalls, workdir, stateEnv: { XDG_STATE_HOME: stateHome } };
}

// checkpoint 用例的四个仓库：bare（origin）→ seed（推出 main 与议题分支）→ host（宿主机，建好议题分支）→ task（任务里，检出议题分支）。
// The four repos of the checkpoint cases: bare (origin) → seed (pushes main and the ticket branch) → host (the host, with the
// ticket branch created) → task (inside the task, the ticket branch checked out).
function setupCkptRepos(prefix: string, branch: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
  const commitIn = (cwd: string, name: string) => {
    writeFileSync(join(cwd, name), name);
    gitIn(cwd, "add", name);
    gitIn(cwd, "commit", "-qm", name);
    return gitIn(cwd, "rev-parse", "HEAD").trim();
  };
  const bare = join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  const seed = join(dir, "seed");
  gitIn(dir, "clone", "-q", bare, seed);
  commitIn(seed, "a.txt");
  gitIn(seed, "push", "-q", "origin", "main", `main:refs/heads/${branch}`);
  const host = join(dir, "host");
  gitIn(dir, "clone", "-q", bare, host);
  gitIn(host, "branch", branch, `origin/${branch}`);
  const task = join(dir, "task");
  gitIn(dir, "clone", "-q", bare, task);
  gitIn(task, "checkout", "-qb", branch, `origin/${branch}`);
  return { dir, host, task, gitIn, commitIn };
}

// 假执行服务：真在任务仓库里用 bash 跑 /exec 的命令、逐行回 JSON；holdFile 为真时 /file 请求压进 held 不作答（等用例放开），
// 否则照常回文件内容；afterExec 在命令跑完、回响应之前调用。
// A fake exec service that really runs /exec commands with bash in the task repo, answering line by line in JSON; with holdFile,
// /file requests are pushed onto held unanswered (until the case releases them), otherwise answered with the file; afterExec
// runs after the command and before the response.
async function startTaskExecServer(task: string, opts: { holdFile?: boolean; afterExec?: (cmd: string) => void } = {}) {
  const held: { res: ServerResponse; path: string }[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/health") {
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/file") {
      const path = url.searchParams.get("path") ?? "";
      if (opts.holdFile) held.push({ res, path });
      else res.end(readFileSync(path));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { cmd?: string };
      const cmd = body.cmd ?? "";
      let out = "";
      let exit = 0;
      try {
        out = execFileSync("bash", ["-c", cmd], { cwd: task, encoding: "utf8", stdio: "pipe" });
      } catch (e) {
        exit = (e as { status?: number }).status ?? 1;
        out = String((e as { stdout?: string }).stdout ?? "");
      }
      opts.afterExec?.(cmd);
      const lines = out.split("\n").filter((l) => l !== "").map((line) => JSON.stringify({ line }));
      res.end([...lines, JSON.stringify({ exit })].join("\n") + "\n");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { server, port, held };
}

describe("ecsSandbox（E1c，#497）", () => {
  it("工厂给出 isolated 的 ecs provider；RunTask 参数齐全、环境变量只有令牌 sha256（env 随 exec 请求走）；exec 逐行、拷入拷出往返、close 调 StopTask", async () => {
    const { factory, calls, workdir, stateEnv } = await makeFactory();
    const provider = factory({ A: "1" });
    expect(provider.tag).toBe("isolated");
    expect(provider.name).toBe("ecs");
    const handle = await provider.create({ env: { B: "2" } });
    expect(handle.worktreePath).toBe(workdir);
    expect(existsSync(workdir as string)).toBe(true);
    expect(handle.sandboxId).toBe(ARN);

    const run = inputOf<RunTaskInput>(calls, "RunTaskCommand");
    expect(run.cluster).toBe(CLUSTER);
    expect(run.taskDefinition).toBe("sandpipe-agent");
    expect(run.launchType).toBe("FARGATE");
    expect(run.networkConfiguration).toEqual({
      awsvpcConfiguration: { subnets: ["subnet-a", "subnet-b"], securityGroups: ["sg-task"], assignPublicIp: "ENABLED" },
    });
    expect(run.tags).toEqual([
      { key: "sandpipe.repo", value: repoLabel("/r/repo") },
      { key: "sandpipe.run", value: runIdForTest() },
    ]);
    expect(run.overrides?.containerOverrides?.[0]?.name).toBe("agent");
    const environment = run.overrides?.containerOverrides?.[0]?.environment ?? [];
    // RunTask 的环境只有令牌 sha256 和空闲兜底寿命（#570），别无其他：RunTask 请求会被 CloudTrail 原样记录，上游 env（B）不能进去。
    // The RunTask environment holds only the token sha256 and the idle fallback lifetime (#570), nothing else: CloudTrail records RunTask requests verbatim, so the upstream env (B) stays out.
    expect(environment.map((e) => e.name)).toEqual(["SANDPIPE_EXEC_TOKEN_SHA256", "SANDPIPE_EXEC_IDLE_MS"]);
    expect(environment.find((e) => e.name === "SANDPIPE_EXEC_TOKEN_SHA256")?.value ?? "").toMatch(/^[0-9a-f]{64}$/);
    // create 就绪后令牌落盘（#553）：任务 ID abc 的文件 0600、内容是明文令牌（sha256 与 RunTask 环境变量里的相等）。
    // After create turns ready the token hits the disk (#553): the file of task ID abc is 0600 and holds the plaintext
    // token (its sha256 equals the one in RunTask's environment).
    const tokenFile = join(stateEnv.XDG_STATE_HOME as string, "sandpipe", "ecs-tokens", "abc");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    const token = readFileSync(tokenFile, "utf8");
    expect(createHash("sha256").update(token).digest("hex")).toBe(environmentOf(run, "SANDPIPE_EXEC_TOKEN_SHA256"));
    // 明文令牌不进任务环境：服务只认 sha256（拿任务 env 里的值当期望值起的服务），下面的 exec 全靠 Authorization 头里的明文才通得过。
    // The plaintext token never enters the task env: the service was started with the env's value as the expected sha256, so the exec calls below pass
    // only because the plaintext rides in the Authorization header.

    const lines: string[] = [];
    const r = await handle.exec("echo one; echo two; exit 5", { onLine: (l) => lines.push(l) });
    expect(lines).toEqual(["one", "two"]);
    expect(r.exitCode).toBe(5);
    expect(r.stdout).toBe("one\ntwo\n");
    expect(r.stderr).toBe("");
    // 上游 env 随每次 /exec 请求体发给执行服务（任务环境里没有 B，见上），命令里看得到。 / The upstream env rides each /exec request body to
    // the exec service (B is absent from the task env, see above) and is visible to the command.
    const withEnv = await handle.exec('printf "%s" "$B"');
    expect(withEnv.stdout).toBe("2\n");
    expect(withEnv.exitCode).toBe(0);

    const src = mkdtempSync(join(tmpdir(), "ecs-copyin-src-"));
    mkdirSync(join(src, "nested"));
    writeFileSync(join(src, "top.txt"), "top");
    writeFileSync(join(src, "nested", "inner.txt"), "inner");
    const dest = mkdtempSync(join(tmpdir(), "ecs-copyin-dest-"));
    await handle.copyIn(src, dest); // 目录走 /tar。 / A directory goes through /tar.
    expect(readFileSync(join(dest, "top.txt"), "utf8")).toBe("top");
    expect(readFileSync(join(dest, "nested", "inner.txt"), "utf8")).toBe("inner");
    const single = join(mkdtempSync(join(tmpdir(), "ecs-copyin-file-")), "single.txt");
    writeFileSync(single, "single");
    const singleDest = join(mkdtempSync(join(tmpdir(), "ecs-copyin-filedest-")), "single.txt");
    await handle.copyIn(single, singleDest); // 文件走 /file。 / A file goes through /file.
    expect(readFileSync(singleDest, "utf8")).toBe("single");

    const out = join(mkdtempSync(join(tmpdir(), "ecs-copyout-")), "sub", "out.txt");
    await handle.copyFileOut(join(dest, "nested", "inner.txt"), out);
    expect(readFileSync(out, "utf8")).toBe("inner");

    await handle.close();
    const stop = inputOf<StopTaskInput>(calls, "StopTaskCommand");
    expect(stop.cluster).toBe(CLUSTER);
    expect(stop.task).toBe(ARN);
    // close 之后令牌文件删掉了（#553）。 / After close the token file is gone (#553).
    expect(existsSync(tokenFile)).toBe(false);
  });

  it("limits.issue 进 RunTask 的 sandpipe.issue 标签、repo / run 照旧；不进任务定义和容器环境变量（#545）", async () => {
    const { factory, calls } = await makeFactory();
    const provider = factory({}, { issue: "545" });
    const handle = await provider.create({ env: {} });
    const run = inputOf<RunTaskInput>(calls, "RunTaskCommand");
    // 传了议题号 tags 三条（没传时两条，上面的总览用例已覆盖）。
    // With the issue number the tags count three (without it two, covered by the overview case above).
    expect(run.tags).toEqual([
      { key: "sandpipe.repo", value: repoLabel("/r/repo") },
      { key: "sandpipe.run", value: runIdForTest() },
      { key: "sandpipe.issue", value: "545" },
    ]);
    // 议题号只进 tags：容器环境变量仍是令牌 sha256 加空闲兜底寿命（任务定义的注册不读 limits，族名只哈希服务、与议题号无关）。
    // The issue number only enters the tags: the container env still holds the token sha256 plus the idle fallback
    // lifetime (the task-definition registration reads no limits — the family hashes services, not the issue).
    const environment = run.overrides?.containerOverrides?.[0]?.environment ?? [];
    expect(environment.map((e) => e.name)).toEqual(["SANDPIPE_EXEC_TOKEN_SHA256", "SANDPIPE_EXEC_IDLE_MS"]);
    await handle.close();
  });

  // ---- internal 模式（E3b-2，#556）：私有子网、internal 安全组、宿主机代理。 ----
  // ---- Internal mode (E3b-2, #556): private subnets, the internal security group, the host proxy. ----

  it("internal 模式：RunTask 用私有子网和 internal 安全组、不配公网 IP（忽略 assignPublicIp），环境变量加代理；令牌 sha256 照旧（#556）", async () => {
    const proxyStarts: string[] = [];
    const proxyHosts: string[] = [];
    const { factory, calls } = await makeFactory(
      {},
      {
        sandbox: { proxyHost: "10.0.0.9", assignPublicIp: true },
        startProxy: async (o) => {
          proxyStarts.push(o.hostRepoPath);
          proxyHosts.push(o.host);
          return { port: 3128 };
        },
      },
    );
    const provider = factory({}, { networkMode: "internal" });
    const handle = await provider.create({ env: {} });
    // 代理在宿主机仓库根上起（root 默认 /r/repo），只绑 proxyHost 给的地址（#560）。 / The proxy starts on the
    // host repo root (default /r/repo), bound only to the address proxyHost gave (#560).
    expect(proxyStarts).toEqual(["/r/repo"]);
    expect(proxyHosts).toEqual(["10.0.0.9"]);
    const run = inputOf<RunTaskInput>(calls, "RunTaskCommand");
    expect(run.networkConfiguration).toEqual({
      awsvpcConfiguration: { subnets: ["subnet-priv-a", "subnet-priv-b"], securityGroups: ["sg-internal"], assignPublicIp: "DISABLED" },
    });
    const environment = run.overrides?.containerOverrides?.[0]?.environment ?? [];
    // 代理地址不是秘密（internal 安全组只放行任务连它），可以进 RunTask 的覆盖；大小写两套加 NO_PROXY 都在。
    // The proxy address is no secret (the internal security group admits only the task to it), so it may enter RunTask's
    // overrides; both cases plus NO_PROXY are present.
    expect(environment).toContainEqual({ name: "HTTPS_PROXY", value: "http://10.0.0.9:3128" });
    expect(environment).toContainEqual({ name: "https_proxy", value: "http://10.0.0.9:3128" });
    expect(environment).toContainEqual({ name: "NO_PROXY", value: "localhost,127.0.0.1,::1" });
    expect(environment.find((e) => e.name === "SANDPIPE_EXEC_TOKEN_SHA256")?.value ?? "").toMatch(/^[0-9a-f]{64}$/);
    await handle.close();
  });

  it("internal 模式不配 proxyHost 时经 controllerIp 取地址（默认 IMDSv2，测试注入假的）（#556）", async () => {
    const ips: string[] = [];
    const proxyHosts: string[] = [];
    const { factory, calls } = await makeFactory(
      {},
      {
        startProxy: async (o) => {
          proxyHosts.push(o.host);
          return { port: 3128 };
        },
        controllerIp: async () => {
          ips.push("called");
          return "10.0.0.9";
        },
      },
    );
    const provider = factory({}, { networkMode: "internal" });
    const handle = await provider.create({ env: {} });
    const run = inputOf<RunTaskInput>(calls, "RunTaskCommand");
    expect(environmentOf(run, "HTTPS_PROXY")).toBe("http://10.0.0.9:3128");
    // 代理绑的地址就是 controllerIp 取到的那个（#560）。 / The proxy binds exactly the address controllerIp returned (#560).
    expect(proxyHosts).toEqual(["10.0.0.9"]);
    expect(ips).toEqual(["called"]);
    await handle.close();
  });

  it("internal 模式栈缺 PrivateSubnetIds（旧栈或参数留空）时报错：不起代理、不发 RunTask（#556）", async () => {
    setTermLanguage("zh");
    let proxyStarts = 0;
    const { factory, calls } = await makeFactory(
      {},
      {
        internalOutputs: false,
        startProxy: async () => {
          proxyStarts++;
          return { port: 3128 };
        },
      },
    );
    const provider = factory({}, { networkMode: "internal" });
    await expect(provider.create({ env: {} })).rejects.toThrow("PrivateSubnetIds");
    expect(proxyStarts).toBe(0);
    expect(calls.some((c) => c.name === "RunTaskCommand")).toBe(false);
  });

  it("英文文案：internal 模式栈缺输出时报英文提示（#556）", async () => {
    setTermLanguage("en", {});
    try {
      const { factory } = await makeFactory(
        {},
        {
          internalOutputs: false,
          startProxy: async () => ({ port: 3128 }),
        },
      );
      const provider = factory({}, { networkMode: "internal" });
      await expect(provider.create({ env: {} })).rejects.toThrow("fill the PrivateSubnetIds parameter");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  // 轮询等 pid 消失（或成僵尸）：≤2 秒内每 100 毫秒查一次 ps（ps 对不存在的 pid 退出非 0）。
  // Poll until the pid is gone (or a zombie): ps every 100 ms for up to 2 s (ps exits non-zero for a missing pid).
  async function pollGone(pid: string): Promise<boolean> {
    for (let i = 0; i < 20; i++) {
      const stat = (() => {
        try {
          return execFileSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" }).trim();
        } catch {
          return "";
        }
      })();
      if (stat === "" || stat.startsWith("Z")) return true;
      await new Promise((done) => setTimeout(done, 100));
    }
    return false;
  }

  it("exec 超过 limits.commandS 返回 124 加超时说明行、stdout 保留已到的行，执行服务 SIGKILL 掉整个进程组（#515）", async () => {
    const { factory } = await makeFactory();
    const provider = factory({}, { commandS: 1 });
    const handle = await provider.create({ env: {} });
    const started = Date.now();
    let pid = "";
    // sleep 30 放后台并 echo 它的 pid：onLine 拿到 pid，wait 挂住命令；1 秒超时中断后 sleep 要被执行服务杀掉。
    // sleep 30 in the background with its pid echoed: onLine captures the pid and wait hangs the command; after the 1 s
    // timeout aborts, the exec service must kill the sleep.
    const r = await handle.exec("sleep 30 & echo $!; wait", { onLine: (l) => { if (!pid) pid = l.trim(); } });
    // 远小于 30 秒：超时 1 秒加收尾，命令本身跑不完。 / Far under 30 s: a 1 s timeout plus the wind-down; the command itself can't finish.
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(r.exitCode).toBe(124);
    // [sandpipe] 前缀和 runPolicy.timeouts. 字样不能丢：lifecycle / events 靠它们认超时行。 / The [sandpipe] prefix
    // and the runPolicy.timeouts. wording must stay: lifecycle / events recognize the timeout line by them.
    expect(r.stderr).toMatch(/\[sandpipe\].*runPolicy\.timeouts\.commandS/);
    expect(r.stderr).toContain("执行服务已 SIGKILL 进程组");
    // 中断前已到的行保留在 stdout 里（echo $! 的那一行）。 / Lines that arrived before the abort stay in stdout (the echo $! line).
    expect(pid).toMatch(/^\d+$/);
    expect(r.stdout).toContain(pid);
    // 执行服务在客户端断开时对整个进程组 SIGKILL：sleep（bash 的子进程、同组）≤2 秒内消失或成僵尸。
    // The exec service SIGKILLs the whole group on the client's disconnect: sleep (bash's child, same group) is gone or a zombie within 2 s.
    expect(await pollGone(pid)).toBe(true);
    await handle.close();
  });

  it("没配 limits.commandS 时 exec 不设超时，长命令照常跑完（#515）", async () => {
    const { factory } = await makeFactory();
    const provider = factory({});
    const handle = await provider.create({ env: {} });
    // 2 秒的命令在没有任何超时下要自然结束：不传 limits 时行为与 #497 一致，不引入默认超时。
    // A 2 s command must finish naturally with no timeout at all: without limits the behavior matches #497 — no default limit sneaks in.
    const r = await handle.exec("sleep 2; echo done");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("done\n");
    expect(r.stderr).toBe("");
    await handle.close();
  });

  it("Spot 下 exec 超时也直接返回 124，不落进回收轮询（#515）", async () => {
    const { factory, calls } = await makeFactory({}, { spot: true });
    const provider = factory({}, { commandS: 1 });
    const handle = await provider.create({ env: {} });
    const describeCount = () => calls.filter((c) => c.name === "DescribeTasksCommand").length;
    const afterCreate = describeCount();
    const r = await handle.exec("sleep 30 & wait");
    // 超时中断要是落进 Spot 轮询的 catch，DescribeTasks 会被轮询、最终抛回收 / 断开错误而不是 124。
    // Had the timeout abort fallen into the Spot-polling catch, DescribeTasks would be polled and a reclaim / severed
    // error thrown instead of 124.
    expect(r.exitCode).toBe(124);
    expect(r.stderr).toMatch(/\[sandpipe\].*runPolicy\.timeouts\.commandS/);
    expect(describeCount()).toBe(afterCreate);
    await handle.close();
  });

  it("exec 超时说明行的英文文案（#515）", async () => {
    setTermLanguage("en", {});
    const { factory } = await makeFactory();
    const handle = await factory({}, { commandS: 1 }).create({ env: {} });
    const r = await handle.exec("sleep 30 & wait");
    expect(r.exitCode).toBe(124);
    expect(r.stderr).toContain(
      "[sandpipe] command ran past 1s (runPolicy.timeouts.commandS); its process group was killed (exec service SIGKILLed the process group)",
    );
    await handle.close();
  });

  it("spot 为真时 RunTask 带 FARGATE_SPOT 容量提供者策略、不放 launchType 键；为假时照旧 launchType FARGATE、无策略", async () => {
    const on = await makeFactory({}, { spot: true });
    await on.factory({}).create({ env: {} });
    const spotRun = inputOf<RunTaskInput>(on.calls, "RunTaskCommand");
    expect(spotRun.capacityProviderStrategy).toEqual([{ capacityProvider: "FARGATE_SPOT", weight: 1 }]);
    // launchType 和 capacityProviderStrategy 互斥：键本身不能在（undefined 也会被 SDK 当成传了）。
    // launchType and capacityProviderStrategy are mutually exclusive: the key itself must be absent (undefined would still count as sent).
    expect("launchType" in spotRun).toBe(false);

    const off = await makeFactory();
    await off.factory({}).create({ env: {} });
    const plainRun = inputOf<RunTaskInput>(off.calls, "RunTaskCommand");
    expect(plainRun.launchType).toBe("FARGATE");
    expect("capacityProviderStrategy" in plainRun).toBe(false);
  });

  it("任务 STOPPED 时 create 抛出带 stoppedReason 与容器 reason 的错误", async () => {
    const { factory } = await makeFactory({
      runTask: () => ({ tasks: [{ taskArn: ARN }] }),
      describeTasks: () => ({
        tasks: [{ taskArn: ARN, lastStatus: "STOPPED", stoppedReason: "Essential container exited", containers: [{ reason: "CrashLoopBackOff" }] }],
      }),
    });
    const err = await factory({}).create({ env: {} }).then(
      () => {
        throw new Error("should have thrown");
      },
      (e: unknown) => String(e),
    );
    expect(err).toContain("Essential container exited");
    expect(err).toContain("CrashLoopBackOff");
  });

  it("create 就绪阶段任务因 Spot 回收 STOPPED：错误里另起一行带回收标记行（#501）", async () => {
    const { factory } = await makeFactory({
      runTask: () => ({ tasks: [{ taskArn: ARN }] }),
      describeTasks: () => ({
        tasks: [
          {
            taskArn: ARN,
            lastStatus: "STOPPED",
            stopCode: "SpotInterruption",
            stoppedReason: "Spot Task was interrupted",
            containers: [{ reason: "Task interrupted by EC2" }],
          },
        ],
      }),
    });
    const err = await factory({}).create({ env: {} }).then(
      () => {
        throw new Error("should have thrown");
      },
      (e: unknown) => e,
    );
    expect(String(err)).toContain("Spot Task was interrupted");
    expect(spotReclaimedLine(err)).toBe("[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）");
  });

  it("exec 中途任务被 Spot 回收：连接断开后短暂轮询 DescribeTasks，stopCode 出现 SpotInterruption 就判回收（不要求 lastStatus 已 STOPPED）；desiredStatus 已 STOPPED 却非 Spot、轮询到上限没等到 stopCode、DescribeTasks 失败都原样抛原错误（#501）", async () => {
    // 假执行服务：/health 通、create 的 mkdir（/exec）正常回 exit 0，之后的 /exec 回一行就掐断连接（Spot 回收时任务直接消失）。
    // A fake exec service: /health fine, create's mkdir (/exec) answers exit 0; every later /exec writes one line and destroys
    // the socket (a reclaimed task just vanishes).
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") {
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { cmd?: unknown };
        if (typeof body.cmd === "string" && body.cmd.includes("mkdir")) {
          res.end('{"exit":0}\n');
          return;
        }
        res.write('{"line":"partial"}\n');
        res.destroy();
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      // create 期间 DescribeTasks 走默认序列（第 1、2 次），之后的调用来自 exec 的 catch 轮询，按用例给的状态回。
      // During create DescribeTasks follows the default sequence (calls 1 and 2); later calls come from exec's catch poll
      // and return whatever state the case hands over.
      const handleWith = (describeTasks: (input: DescribeTasksInput, call: number) => unknown) =>
        makeFactory({ runTask: () => ({ tasks: [{ taskArn: ARN }] }), describeTasks }, { endpoint: (ip) => `http://${ip}:${port}`, spot: true })
          .then((m) => m.factory({}).create({ env: {} }));
      const execErr = (h: Handle) =>
        h.exec("echo boom").then(
          () => {
            throw new Error("should have thrown");
          },
          (e: unknown) => e,
        );

      // 第一次轮询还查不到 stopCode，下一次 DEPROVISIONING 带 SpotInterruption：就认作回收。 / The first poll sees no
      // stopCode yet; the next one carries SpotInterruption on DEPROVISIONING: that already counts as a reclaim.
      const spotErr = await execErr(
        await handleWith((_input, call) => {
          if (call <= 2) return defaultTask(call);
          if (call === 3) return { tasks: [{ taskArn: ARN, lastStatus: "RUNNING" }] };
          return { tasks: [{ taskArn: ARN, lastStatus: "DEPROVISIONING", stopCode: "SpotInterruption" }] };
        }),
      );
      expect(spotReclaimedLine(spotErr)).toBe("[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）");
      // 首行保留原错误（连接断开），标记行另起一行。 / The first line keeps the original error (the severed connection); the marker rides its own line.
      expect(String(spotErr).split("\n")).toHaveLength(2);

      // 被别的原因停掉（desiredStatus 已 STOPPED、stopCode 不是 Spot）：不再等，原样抛原错误。 / Stopped by another
      // cause (desiredStatus STOPPED, stopCode not Spot): stop waiting and rethrow the original error.
      const plainErr = await execErr(
        await handleWith((_input, call) =>
          call <= 2 ? defaultTask(call) : { tasks: [{ taskArn: ARN, lastStatus: "STOPPED", desiredStatus: "STOPPED", stopCode: "UserInitiated", stoppedReason: "User initiated" }] },
        ),
      );
      expect(spotReclaimedLine(plainErr)).toBeNull();

      // 一直 RUNNING：轮询到上限也没等到 stopCode，按原错误抛出（fail-safe）。 / RUNNING forever: the budget runs out
      // with no stopCode, so the original error is thrown (fail-safe).
      const running = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }), describeTasks: (_input: DescribeTasksInput, call: number) => (call <= 2 ? defaultTask(call) : { tasks: [{ taskArn: ARN, lastStatus: "RUNNING" }] }) },
        { endpoint: (ip) => `http://${ip}:${port}`, spot: true },
      );
      const runningHandle = await running.factory({}).create({ env: {} });
      const describeCalls = () => running.calls.filter((c) => c.name === "DescribeTasksCommand").length;
      const before = describeCalls();
      const timeoutErr = await execErr(runningHandle);
      expect(spotReclaimedLine(timeoutErr)).toBeNull();
      // 轮询真发生了不止一次（上限 100ms、间隔 5ms 注入）。 / The poll really ran more than once (budget 100 ms, interval 5 ms injected).
      expect(describeCalls() - before).toBeGreaterThanOrEqual(3);

      const describeErr = await execErr(
        await handleWith((_input, call) => {
          if (call > 2) throw new Error("Throttling");
          return defaultTask(call);
        }),
      );
      expect(spotReclaimedLine(describeErr)).toBeNull();

      // 不开 spot（按需任务不会被回收）：exec 断开立刻抛原错误，create 之后不再调 DescribeTasks。 / Without spot (an
      // on-demand task is never reclaimed): a severed exec rethrows the original error at once, with no DescribeTasks after create.
      const onDemand = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }), describeTasks: (_input: DescribeTasksInput, call: number) => (call <= 2 ? defaultTask(call) : { tasks: [{ taskArn: ARN, lastStatus: "RUNNING" }] }) },
        { endpoint: (ip) => `http://${ip}:${port}` },
      );
      const onDemandHandle = await onDemand.factory({}).create({ env: {} });
      const onDemandDescribes = () => onDemand.calls.filter((c) => c.name === "DescribeTasksCommand").length;
      const afterCreate = onDemandDescribes();
      const onDemandErr = await execErr(onDemandHandle);
      expect(spotReclaimedLine(onDemandErr)).toBeNull();
      expect(onDemandDescribes()).toBe(afterCreate);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  // ---- exec 非零退出时的内存超限识别（#535）。 / Recognizing an OOM kill on a non-zero exec exit (#535). ----

  // 假执行服务跑一条门槛命令：mkdir 回 exit 0，计数命令（含 v1 的 memory.oom_control，见 ECS_COUNTERS_CMD）按 counters
  // 回（第 n 次读），其余命令回 exit 1。任务内存走 makeFactory 默认的任务定义（memory 4096）。默认 makeFactory 起的服务
  // 在宿主机上真执行，读到的是宿主机的 cgroup，造不出「计数涨了」，所以要自建服务（同上面 mkdir cwd 用例的做法）。
  // A fake exec service running one gate command: mkdir answers exit 0, the counters command (containing the v1
  // memory.oom_control — see ECS_COUNTERS_CMD) answers per counters (the n-th read), every other command gets exit 1. The
  // task memory comes from makeFactory's default task definition (memory 4096). The default makeFactory runs commands for
  // real on the host, reading the host's cgroup — a rise can't be staged there — so this builds its own service (as the
  // mkdir-cwd case above does).
  async function gateExec(counters: (n: number) => string) {
    let reads = 0;
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") {
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { cmd?: unknown };
        const cmd = typeof body.cmd === "string" ? body.cmd : "";
        if (cmd.includes("mkdir")) res.end('{"exit":0}\n');
        else if (cmd.includes("memory.oom_control")) res.end(counters(++reads));
        else res.end('{"exit":1}\n');
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory } = await makeFactory({ runTask: () => ({ tasks: [{ taskArn: ARN }] }) }, { endpoint: (ip) => `http://${ip}:${port}` });
      const handle = await factory({}).create({ env: {} });
      const r = await handle.exec("gate");
      await handle.close();
      return r;
    } finally {
      await new Promise((done) => server.close(done));
    }
  }

  it("exec 非零退出且 oom_kill 计数上涨：stderr 带 [sandpipe] 资源超限行，内存写任务的 4096（验收标准 1）", async () => {
    const r = await gateExec((n) => (n === 1 ? '{"line":"oom_kill 0"}\n{"exit":0}\n' : '{"line":"oom_kill 1"}\n{"exit":0}\n'));
    expect(r.exitCode).toBe(1);
    const line = resourceLimitLine(r.stderr);
    expect(line).not.toBeNull();
    expect(line).toContain("4096");
    expect(line).toContain("runPolicy.resources.memoryMb");
  });

  it("v1 形状的计数输出（Fargate 的 memory.oom_control）：oom_kill 上涨也认，其余两行不误匹配（验收标准 1）", async () => {
    // Fargate（platform 1.4）是 cgroup v1：容器里没有 memory.events，只读得到 memory.oom_control 的三行（真机验证，
    // 见 PR 上的打回评论）；parseCounters 的 ^oom_kill (\d+)$ 不吃 oom_kill_disable / under_oom。
    // Fargate (platform 1.4) is cgroup v1: the container has no memory.events and only memory.oom_control's three lines are
    // readable (verified on a real task — see the send-back review on the PR); parseCounters's ^oom_kill (\d+)$ leaves
    // oom_kill_disable / under_oom alone.
    const v1 = (oom: number) => `{"line":"oom_kill_disable 0"}\n{"line":"under_oom 0"}\n{"line":"oom_kill ${oom}"}\n{"exit":0}\n`;
    const r = await gateExec((n) => (n === 1 ? v1(0) : v1(1)));
    expect(r.exitCode).toBe(1);
    const line = resourceLimitLine(r.stderr);
    expect(line).not.toBeNull();
    expect(line).toContain("4096");
    expect(line).toContain("runPolicy.resources.memoryMb");
  });

  it("计数没涨：stderr 仍是空串、退出码不变（验收标准 1）", async () => {
    const r = await gateExec(() => '{"line":"oom_kill 0"}\n{"exit":0}\n');
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toBe("");
  });

  it("计数读不到（空输出）：stderr 仍是空串、退出码不变（验收标准 1）", async () => {
    const r = await gateExec(() => '{"exit":0}\n');
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toBe("");
  });

  it("资源超限说明行的英文文案（#535）", async () => {
    setTermLanguage("en", {});
    const r = await gateExec((n) => (n === 1 ? '{"line":"oom_kill 0"}\n{"exit":0}\n' : '{"line":"oom_kill 1"}\n{"exit":0}\n'));
    expect(r.stderr).toContain(
      "[sandpipe] resource limit hit: memory exceeded its 4096 MiB limit and a process was OOM-killed (runPolicy.resources.memoryMb)",
    );
  });

  // ---- Spot 回收前的 checkpoint（E4b，#516）。 / The pre-reclaim checkpoint (E4b, #516). ----

  it("任务里有新提交：checkpoint 拉回宿主机旁路 ref；任务被 Spot 回收后重跑 adoptCheckpoint 快进进议题分支（验收标准 1）", async () => {
    // 现场：bare origin 推 main 和议题分支；host（deps.root）是它的 clone、建了本地议题分支（重跑开工前的宿主机）；
    // task（workdir）也是 clone、检出议题分支后做一个还没同步回宿主机的提交。
    // The scene: a bare origin pushed main and the ticket branch; host (deps.root) is a clone with the local ticket
    // branch (the host just before the rerun starts); task (workdir) is a clone too, checked out on the ticket
    // branch with one commit not yet synced back.
    const branch = "sandcastle/issue-516";
    const dir = mkdtempSync(join(tmpdir(), "ecs-ckpt-"));
    const gitIn = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" });
    const bare = join(dir, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const seed = join(dir, "seed");
    gitIn(dir, "clone", "-q", bare, seed);
    writeFileSync(join(seed, "a.txt"), "a");
    gitIn(seed, "add", "a.txt");
    gitIn(seed, "commit", "-qm", "a");
    gitIn(seed, "push", "-q", "origin", "main", `main:refs/heads/${branch}`);
    const host = join(dir, "host");
    gitIn(dir, "clone", "-q", bare, host);
    gitIn(host, "branch", branch, `origin/${branch}`);
    const task = join(dir, "task");
    gitIn(dir, "clone", "-q", bare, task);
    gitIn(task, "checkout", "-qb", branch, `origin/${branch}`);
    writeFileSync(join(task, "task-only.txt"), "task");
    gitIn(task, "add", "task-only.txt");
    gitIn(task, "commit", "-qm", "task only");
    const taskHead = gitIn(task, "rev-parse", "HEAD").trim();
    try {
      // 默认 runTask 起真实执行服务；exec 断开后的 DescribeTasks（第 3 次起）回 SpotInterruption——杀掉服务子进程后 exec 应判回收。
      // The default runTask starts the real exec service; DescribeTasks from call 3 on carries SpotInterruption —
      // after the service child is killed, exec should read as reclaimed.
      const { factory } = await makeFactory(
        { describeTasks: (_input: DescribeTasksInput, call: number) => (call <= 2 ? defaultTask(call) : { tasks: [{ taskArn: ARN, lastStatus: "DEPROVISIONING", stopCode: "SpotInterruption" }] }) },
        { spot: true, workdir: task, root: host, checkpointMs: 100 },
      );
      const handle = await factory({}).create({ env: {} });
      // checkpoint 定时器把旁路 ref 拉到任务 HEAD（最多等 10 秒）。 / The checkpoint timer pulls the sidecar ref up to the task HEAD (10 s cap).
      const ckptRef = `refs/sandpipe/checkpoint/${branch}`;
      const until = Date.now() + 10_000;
      for (;;) {
        const r = trySh("git", ["-C", host, "rev-parse", "--verify", "--quiet", ckptRef]);
        if (r.ok && r.out.trim() === taskHead) break;
        if (Date.now() > until) throw new Error(`checkpoint ref never reached the task HEAD (${r.out})`);
        await new Promise((done) => setTimeout(done, 100));
      }
      // 杀掉执行服务子进程模拟回收时任务消失（先从 children 取出，afterEach 不再对已退出的进程白等 5 秒）。
      // Kill the exec-service child to mimic the task vanishing on a reclaim (splice it out of children first so
      // afterEach doesn't wait 5 s on an already-exited process).
      const child = children.shift();
      if (!child) throw new Error("no exec service child");
      await new Promise<void>((done) => {
        if (child.exitCode !== null) return done();
        child.on("exit", () => done());
        child.kill();
      });
      const err = await handle.exec("true").then(
        () => {
          throw new Error("should have thrown");
        },
        (e: unknown) => e,
      );
      expect(spotReclaimedLine(err)).toBe("[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）");
      // 重跑开工（build 在 resetStaleBranch 之前做的事）：旁路 ref 只快进地进议题分支，宿主机议题分支带上任务的提交。
      // The rerun's start (what build does before resetStaleBranch): the sidecar ref fast-forwards into the ticket
      // branch, which now carries the task's commits.
      const run = (cmd: string, args: string[], timeout?: number) => trySh(cmd, ["-C", host, ...args], timeout);
      expect(adoptCheckpoint(branch, run)).toBe("adopted");
      expect(gitIn(host, "rev-parse", `refs/heads/${branch}`).trim()).toBe(taskHead);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("任务里没有新提交：不打 bundle、不发 /file 请求（验收标准 2）", async () => {
    const branch = "sandcastle/issue-516";
    const bodies: { cmd?: unknown }[] = [];
    const fileGets: string[] = [];
    // 假执行服务：按命令内容答——分支名、origin 基点、rev-list --count 是 0，其余 exit 0；数 /file 的 GET。
    // A fake exec service answering by command content — the branch name, the origin base, rev-list --count of 0,
    // exit 0 otherwise; the GETs of /file are counted.
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") {
        res.end();
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/file")) {
        fileGets.push(req.url);
        res.end("x");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { cmd?: unknown };
        bodies.push(body);
        const cmd = typeof body.cmd === "string" ? body.cmd : "";
        if (cmd.includes("mkdir")) res.end('{"exit":0}\n');
        else if (cmd.includes("rev-parse --abbrev-ref HEAD")) res.end(`{"line":"${branch}"}\n{"exit":0}\n`);
        else if (cmd.includes("rev-parse --verify")) res.end(`{"line":"${"a".repeat(40)}"}\n{"exit":0}\n`);
        else if (cmd.includes("rev-list --count")) res.end('{"line":"0"}\n{"exit":0}\n');
        else res.end('{"exit":0}\n');
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { endpoint: (ip) => `http://${ip}:${port}`, spot: true, checkpointMs: 50 },
      );
      const handle = await factory({}).create({ env: {} });
      // 等到 tick 真的跑过 rev-list --count，再等几拍确认它一直跳过（不打 bundle、不发 /file）。
      // Wait until a tick really ran rev-list --count, then a few more beats to confirm it keeps skipping (no
      // bundle, no /file).
      const until = Date.now() + 10_000;
      while (!bodies.some((b) => typeof b.cmd === "string" && b.cmd.includes("rev-list --count"))) {
        if (Date.now() > until) throw new Error("checkpoint tick never ran");
        await new Promise((done) => setTimeout(done, 50));
      }
      await new Promise((done) => setTimeout(done, 200));
      expect(fileGets).toHaveLength(0);
      expect(bodies.some((b) => typeof b.cmd === "string" && b.cmd.includes("bundle"))).toBe(false);
      await handle.close();
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("bundle 打完到 fetch 之间任务又提交：基点取宿主机旁路 ref 实际拿到的提交，下一拍照样 fetch 成功；同一沙箱两轮新提交后旁路 ref 都跟上任务 HEAD（#516 review）", async () => {
    const branch = "sandcastle/issue-516";
    const { dir, host, task, commitIn } = setupCkptRepos("ecs-ckpt-race-", branch);
    commitIn(task, "c1.txt");
    // 假执行服务：真在任务仓库里跑命令；第一次 git bundle create 跑完后立刻在任务里再提交一次（模拟 agent 在
    // bundle 与下一条命令之间提交）。 / A fake exec service that really runs commands in the task repo; right after
    // the first git bundle create it commits once more in the task (the agent committing between the bundle and
    // the next command).
    let raced = false;
    let c2 = "";
    const { server, port } = await startTaskExecServer(task, {
      afterExec: (cmd) => {
        if (cmd.includes("git bundle create") && !raced) {
          raced = true;
          c2 = commitIn(task, "c2.txt");
        }
      },
    });
    const ckptRef = `refs/sandpipe/checkpoint/${branch}`;
    const waitRef = async (want: () => string) => {
      const until = Date.now() + 4_000;
      for (;;) {
        const r = trySh("git", ["-C", host, "rev-parse", "--verify", "--quiet", ckptRef]);
        if (want() !== "" && r.ok && r.out.trim() === want()) return;
        if (Date.now() > until) throw new Error(`checkpoint ref ${r.out.trim()} never reached ${want()}`);
        await new Promise((done) => setTimeout(done, 50));
      }
    };
    // close 放 finally（#542）：waitRef 超时抛错时 close 若不执行，checkpoint 定时器还在跑，finally 的
    // rmSync 撞上 ENOTEMPTY 会盖掉真正的错误。 / close lives in finally (#542): were it skipped when waitRef
    // times out, the checkpoint timer would still run and finally's rmSync would hit ENOTEMPTY, masking the real
    // error.
    let handle: Handle | undefined;
    try {
      const { factory } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { endpoint: (ip) => `http://${ip}:${port}`, spot: true, workdir: task, root: host, checkpointMs: 50 },
      );
      handle = await factory({}).create({ env: {} });
      // 竞态那一拍拉回的是 c1，之后几拍要把 c2 补上。 / The racing beat pulls c1; later beats must catch c2 up.
      await waitRef(() => c2);
      // 同一沙箱再来两轮新提交，旁路 ref 每轮都跟上任务 HEAD。 / Two more rounds in the same sandbox; the sidecar ref follows the task HEAD each time.
      const c3 = commitIn(task, "c3.txt");
      await waitRef(() => c3);
      commitIn(task, "c4.txt");
      const c5 = commitIn(task, "c5.txt");
      await waitRef(() => c5);
    } finally {
      await handle?.close();
      await new Promise((done) => server.close(done));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  // 上面 race 用例的偶发 ENOTEMPTY（#531 的 CI）：close 只停定时器不等在跑的那一拍，收尾 rmSync
  // 撞上还在写的 host/.git。下面两条用例把「一拍还在跑」钉死成「挂在 /file 上」，必现地测 close 的等待。
  // The sporadic ENOTEMPTY in the race case above (#531's CI): close cleared the timer but never waited for the
  // in-flight beat, so teardown's rmSync raced writes into host/.git. The two cases below pin "a beat still running"
  // to "stuck on /file" to test close's wait deterministically.

  it("close 停任务前等在跑的 checkpoint tick 结束；close 之后宿主机仓库不再被写（#532，验收标准 1）", async () => {
    const branch = "sandcastle/issue-532";
    const { dir, host, task, commitIn } = setupCkptRepos("ecs-ckpt-close-", branch);
    const c1 = commitIn(task, "c1.txt");
    // 假执行服务：真在任务仓库里跑命令；/file 收到请求不答、攒着等测试放开——在跑的那一拍就此挂在 /file 上。
    // A fake exec service that really runs commands in the task repo; a /file request is held instead of answered
    // until the test releases it — the in-flight beat now hangs on /file.
    const { server, port, held } = await startTaskExecServer(task, { holdFile: true });
    const ckptRef = `refs/sandpipe/checkpoint/${branch}`;
    try {
      const { factory, calls } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { endpoint: (ip) => `http://${ip}:${port}`, spot: true, workdir: task, root: host, checkpointMs: 50 },
      );
      const handle = await factory({}).create({ env: {} });
      // 等那一拍卡进 /file（10 秒上限）。 / Wait until the beat is stuck inside /file (10 s cap).
      const until = Date.now() + 10_000;
      while (held.length === 0) {
        if (Date.now() > until) throw new Error("checkpoint tick never reached /file");
        await new Promise((done) => setTimeout(done, 50));
      }
      // close 要等在跑的 tick：/file 放开之前 close 不 resolve、StopTask 也不发出去。
      // close must wait for the in-flight beat: until /file is released, close doesn't resolve and StopTask isn't sent.
      let settled = false;
      const closing = handle.close().then(() => {
        settled = true;
      });
      await new Promise((done) => setTimeout(done, 300));
      expect(settled).toBe(false);
      expect(calls.filter((c) => c.name === "StopTaskCommand")).toHaveLength(0);
      // 放开 /file：那一拍走完（fetch 进旁路 ref、清掉临时文件），close 才停任务。
      // Release /file: the beat finishes (fetch into the sidecar ref, temp files cleaned), and only then close stops the task.
      for (const h of held) h.res.end(readFileSync(h.path));
      await closing;
      expect(settled).toBe(true);
      expect(inputOf<StopTaskInput>(calls, "StopTaskCommand").task).toBe(ARN);
      // close 返回前那一拍已写完：旁路 ref 就是任务 HEAD。 / The beat finished before close returned: the sidecar ref is the task HEAD.
      expect(trySh("git", ["-C", host, "rev-parse", "--verify", "--quiet", ckptRef]).out.trim()).toBe(c1);
      // close 之后宿主机仓库不再被写：任务里再提交一个、等过两拍的时长，旁路 ref 原地不动。
      // After close the host's repo is never written again: one more commit in the task, a couple of beats' wait,
      // and the sidecar ref stays put.
      commitIn(task, "c2.txt");
      await new Promise((done) => setTimeout(done, 200));
      expect(trySh("git", ["-C", host, "rev-parse", "--verify", "--quiet", ckptRef]).out.trim()).toBe(c1);
    } finally {
      for (const h of held) h.res.destroy();
      await new Promise((done) => server.close(done));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("挂在 /file 上的一拍放不开时：close 等满上限照样停任务，不永远卡住（#532）", async () => {
    const branch = "sandcastle/issue-532";
    const { dir, host, task, commitIn } = setupCkptRepos("ecs-ckpt-cap-", branch);
    commitIn(task, "c1.txt");
    // /file 挂住不答——那一拍永远放不开，close 只能靠等待上限脱身。
    // /file is held with no answer — the beat never finishes, so close gets out only via its wait cap.
    const { server, port, held } = await startTaskExecServer(task, { holdFile: true });
    try {
      // 上限注入成 150 毫秒：close 最多等这么久就停任务（真上限 30 秒，等不起才注入）。 / The cap is
      // injected as 150 ms: close waits at most that long before stopping the task (the real cap is 30 s — far too
      // slow to wait out here).
      const { factory, calls } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { endpoint: (ip) => `http://${ip}:${port}`, spot: true, workdir: task, root: host, checkpointMs: 50, ckptCloseWaitMs: 150 },
      );
      const handle = await factory({}).create({ env: {} });
      const until = Date.now() + 10_000;
      while (held.length === 0) {
        if (Date.now() > until) throw new Error("checkpoint tick never reached /file");
        await new Promise((done) => setTimeout(done, 50));
      }
      // close 在上限内返回（5 秒用例超时里绰绰有余），StopTask 照发。 / close returns within the cap
      // (comfortably inside the case's 5 s), and StopTask still goes out.
      const started = Date.now();
      await handle.close();
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(inputOf<StopTaskInput>(calls, "StopTaskCommand").task).toBe(ARN);
    } finally {
      for (const h of held) h.res.destroy();
      await new Promise((done) => server.close(done));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #532 等的是「在跑的那一拍」，但 fetch 自己结束时还会自动起 `git maintenance run --auto`，新 git（2.47 起
  // maintenance.autoDetach 默认 true）把它 detach 到后台：那一拍结束、close 也返回后它还活着，还在写宿主机
  // .git/objects，收尾 rmSync 就撞 ENOTEMPTY（#542，#532 之后 CI 又出现）。下面用 GIT_TRACE2_EVENT 把每个 git
  // 子进程的 argv 记进一个文件（git 2.39 也看得到 fetch 是否起了 maintenance），断言整场没有任何 maintenance
  // 子命令——修复参数里的 maintenance.auto=false / --no-auto-maintenance 不是独立的 argv token，不会误伤。
  // What #532 waits out is "the beat still running", but the fetch itself auto-starts `git maintenance run --auto`
  // as it ends, detached to the background by newer git (maintenance.autoDetach defaults true since 2.47): the beat
  // is over, close has returned, yet it is alive and still writing the host's .git/objects, and teardown's rmSync
  // hits ENOTEMPTY (#542 — it reappeared in CI after #532). Below, GIT_TRACE2_EVENT records every git child's argv
  // into one file (git 2.39 also shows whether fetch started maintenance), asserting no maintenance subcommand ran
  // at all — the fix's own maintenance.auto=false / --no-auto-maintenance are not standalone argv tokens and cannot
  // false-positive.
  it("checkpoint 的宿主机 fetch 不起自动 maintenance：close 之后没有后台 git 再写宿主机仓库（#542，验收标准 1）", async () => {
    const branch = "sandcastle/issue-542";
    const { dir, host, task, commitIn } = setupCkptRepos("ecs-ckpt-maint-", branch);
    const c1 = commitIn(task, "c1.txt");
    const { server, port } = await startTaskExecServer(task);
    const ckptRef = `refs/sandpipe/checkpoint/${branch}`;
    // 事件文件放在 dir 外面：finally 会删 dir，断言要在 close 之后做。 / The event file lives outside dir:
    // finally removes dir, and the assertions happen after close.
    const evDir = mkdtempSync(join(tmpdir(), "ecs-ckpt-maint-ev-"));
    const evPath = join(evDir, "trace2.jsonl");
    let handle: Handle | undefined;
    process.env.GIT_TRACE2_EVENT = evPath;
    try {
      const { factory } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { endpoint: (ip) => `http://${ip}:${port}`, spot: true, workdir: task, root: host, checkpointMs: 50 },
      );
      handle = await factory({}).create({ env: {} });
      // 等一拍 fetch 落进旁路 ref（10 秒上限）。 / Wait until a beat's fetch lands in the sidecar ref (10 s cap).
      const until = Date.now() + 10_000;
      for (;;) {
        const r = trySh("git", ["-C", host, "rev-parse", "--verify", "--quiet", ckptRef]);
        if (r.ok && r.out.trim() === c1) break;
        if (Date.now() > until) throw new Error(`checkpoint ref ${r.out.trim()} never reached ${c1}`);
        await new Promise((done) => setTimeout(done, 50));
      }
    } finally {
      // close 在删目录之前：等待轮超时时报的是真错误，不被 ENOTEMPTY 盖掉（#542）。 / close before removing
      // the dirs: on a wait-loop timeout the real error is reported, not masked by ENOTEMPTY (#542).
      await handle?.close();
      delete process.env.GIT_TRACE2_EVENT;
      await new Promise((done) => server.close(done));
      rmSync(dir, { recursive: true, force: true });
    }
    // 走到这里 close 已返回、宿主机目录也删掉了：fetch 若 spawn 过 maintenance，事件一定已落盘。
    // Reaching here means close has returned and the host's dirs are gone: had the fetch spawned maintenance, its
    // events are surely on disk by now.
    const maintenanceArgv = readFileSync(evPath, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { argv?: unknown })
      .filter((e) => Array.isArray(e.argv) && (e.argv as string[]).includes("maintenance"))
      .map((e) => (e.argv as string[]).join(" "));
    expect(maintenanceArgv).toEqual([]);
    rmSync(evDir, { recursive: true, force: true });
  }, 20_000);

  it("/health 一直不通时超时抛错，并停掉没就绪的任务", async () => {
    const { factory, calls } = await makeFactory(
      { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
      { readyTimeoutS: 0.3, endpoint: (ip) => `http://${ip}:1` }, // 端口 1 没人监听。 / Nothing listens on port 1.
    );
    const provider = factory({});
    await expect(provider.create({ env: {} })).rejects.toThrow("没就绪");
    expect(inputOf<StopTaskInput>(calls, "StopTaskCommand").task).toBe(ARN);
    // 超时只停一次。 / A timeout stops the task exactly once.
    expect(calls.filter((c) => c.name === "StopTaskCommand")).toHaveLength(1);
  });

  it("/health 收到请求后一直不回时按截止时间超时拒绝，why 记「请求超时」不带 abort 痕迹，任务只停一次（#1254）", async () => {
    // 本地 http 服务：收到 /health 后不回任何字节，模拟执行服务挂起；fetch 靠截止超时信号自己断。 / A local http server: it
    // takes /health and never answers a byte, mimicking a hung exec service; fetch breaks on the deadline signal alone.
    let healthReqs = 0;
    const server: Server = createServer(() => {
      healthReqs++;
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory, calls } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { readyTimeoutS: 0.5, endpoint: (ip) => `http://${ip}:${port}` },
      );
      const started = Date.now();
      const err = await factory({}).create({ env: {} }).then(
        () => {
          throw new Error("should have thrown");
        },
        (e: unknown) => String(e),
      );
      // 请求确实到了服务端（挂在服务端、不是连不上）。 / The request did reach the server (it hung there, not on a failed connect).
      expect(healthReqs).toBeGreaterThanOrEqual(1);
      expect(err).toContain("没就绪");
      // why 是明确的超时文案，不是 AbortSignal 默认报错（里面带 operation was aborted，会被当成人工取消）。
      // The why is the explicit timeout copy, not AbortSignal's default error (it carries "operation was aborted" and would read as a human cancel).
      expect(err).toContain("请求超时");
      expect(err).toContain("timed out");
      expect(err.toLowerCase()).not.toContain("aborted");
      // create 在截止时间附近被拒，不是一直挂着。 / create rejects near the deadline instead of hanging forever.
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(inputOf<StopTaskInput>(calls, "StopTaskCommand").task).toBe(ARN);
      // 超时只停一次。 / A timeout stops the task exactly once.
      expect(calls.filter((c) => c.name === "StopTaskCommand")).toHaveLength(1);
    } finally {
      // 挂起的连接不销毁，close 会一直等，vitest 退不出去。 / close would wait forever on the hung connections; destroy them first.
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }, 20_000);

  it("RunTask 之后 DescribeTasks 抛异常时 create 带原错误拒绝，并停掉已启动的任务", async () => {
    const { factory, calls } = await makeFactory({
      runTask: () => ({ tasks: [{ taskArn: ARN }] }),
      describeTasks: () => {
        throw new Error("Throttling");
      },
    });
    await expect(factory({}).create({ env: {} })).rejects.toThrow("Throttling");
    expect(inputOf<StopTaskInput>(calls, "StopTaskCommand").task).toBe(ARN);
  });

  it("建工作目录的 mkdir 退出码非 0 时 create 拒绝、错误带退出码与输出，并停掉任务", async () => {
    // 假执行服务：/health 通，/exec 回一行输出加 {"exit":1}。 / A fake exec service: /health is fine, /exec answers one line plus {"exit":1}.
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") res.end('{"ok":true}');
      else res.end('{"line":"mkdir: Permission denied"}\n{"exit":1}\n');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory, calls } = await makeFactory({ runTask: () => ({ tasks: [{ taskArn: ARN }] }) }, { endpoint: (ip) => `http://${ip}:${port}` });
      const err = await factory({}).create({ env: {} }).then(
        () => {
          throw new Error("should have thrown");
        },
        (e: unknown) => String(e),
      );
      expect(err).toContain("退出码 1");
      expect(err).toContain("Permission denied");
      expect(inputOf<StopTaskInput>(calls, "StopTaskCommand").task).toBe(ARN);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("建工作目录的 mkdir 收到请求后一直不回时按截止时间超时拒绝，错误按临时错误可重试，任务只停一次（#1254）", async () => {
    // 假执行服务：/health 通，/exec 收到后不回任何字节——mkdir 挂起，靠截止超时信号自己断。 / A fake exec service: /health is
    // fine, /exec is taken and never answered — the mkdir hangs and breaks on the deadline signal alone.
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") res.end('{"ok":true}');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory, calls } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { readyTimeoutS: 0.5, endpoint: (ip) => `http://${ip}:${port}` },
      );
      const err = await factory({}).create({ env: {} }).then(
        () => {
          throw new Error("should have thrown");
        },
        (e: unknown) => String(e),
      );
      expect(err).toContain("建工作目录");
      // 超时按临时错误：文案带 timed out（TRANSIENT 认得），不带 AbortSignal 默认报错的 operation was aborted
      //（会被 NEVER_RETRY_TEXT / INTERRUPT 当成人工取消、永远不重试）。 / A timeout counts as transient: the copy carries
      // "timed out" (TRANSIENT knows it) and not AbortSignal's default "operation was aborted" (which NEVER_RETRY_TEXT /
      // INTERRUPT would read as a human cancel, never retried).
      const msg = err.replace(/^Error:\s*/, "");
      expect(msg).toContain("timed out");
      expect(TRANSIENT.test(msg)).toBe(true);
      expect(NEVER_RETRY_TEXT.test(msg)).toBe(false);
      expect(INTERRUPT.test(msg)).toBe(false);
      expect(inputOf<StopTaskInput>(calls, "StopTaskCommand").task).toBe(ARN);
      // 超时只停一次。 / A timeout stops the task exactly once.
      expect(calls.filter((c) => c.name === "StopTaskCommand")).toHaveLength(1);
    } finally {
      // 挂起的连接不销毁，close 会一直等，vitest 退不出去。 / close would wait forever on the hung connections; destroy them first.
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }, 20_000);

  it("英文文案：mkdir 超时报 creating the workdir … timed out（#1254）", async () => {
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") res.end('{"ok":true}');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    setTermLanguage("en", {});
    try {
      const { factory } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { readyTimeoutS: 0.5, endpoint: (ip) => `http://${ip}:${port}` },
      );
      // 英文文案里也要带 timed out 这个词。 / The English copy carries "timed out" too.
      await expect(factory({}).create({ env: {} })).rejects.toThrow("timed out");
    } finally {
      setTermLanguage("zh", {});
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }, 20_000);

  it("建工作目录的 mkdir 显式用 / 做 cwd（工作目录那时还不存在，默认 cwd 会让执行服务的 spawn ENOENT）", async () => {
    // 真实 AWS 实测（#508 打回）：mkdir 走默认 cwd 即尚不存在的 WORKTREE，执行服务 spawn bash 直接 ENOENT（exit 127）。
    // 单测里的服务跑在宿主机上、WORKTREE 恰好存在发现不了，所以直接断言请求体的 cwd 是 /。
    // Real-AWS finding (#508 review): mkdir ran with the default cwd — the not-yet-existing WORKTREE — so the exec service's
    // spawn hit ENOENT (exit 127). In unit tests the service runs on the host where WORKTREE happens to exist, so this asserts
    // the request body's cwd is / directly.
    const bodies: { cmd?: unknown; cwd?: unknown }[] = [];
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") {
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as { cmd?: unknown; cwd?: unknown });
        res.end('{"exit":0}\n');
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory, workdir } = await makeFactory({ runTask: () => ({ tasks: [{ taskArn: ARN }] }) }, { endpoint: (ip) => `http://${ip}:${port}` });
      await factory({}).create({ env: {} });
      const mkdir = bodies.find((b) => typeof b.cmd === "string" && b.cmd.includes("mkdir"));
      expect(mkdir).toBeTruthy();
      expect(mkdir?.cwd).toBe("/");
      expect(mkdir?.cmd).toBe(`mkdir -p ${workdir as string}`);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("执行服务的心跳行 {\"hb\":1} 不进 stdout 也不回调 onLine（#538）", async () => {
    // 新执行服务在命令静默期间发 {"hb":1} 保住连接（#538）：客户端的 take 必须认出它，否则当成不认识的行整个 exec 报错。
    // The newer exec service sends {"hb":1} while a command is silent to keep the connection (#538): the client's take must
    // recognize it, or the whole exec errors out as an unrecognized line.
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") {
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { cmd?: unknown };
        // mkdir（create 的就绪步骤）回干净的 exit 0，其余 /exec 回带心跳行的流。 / mkdir (create's readiness
        // step) gets a bare exit 0; every other /exec gets a stream with heartbeat lines in it.
        if (typeof body.cmd === "string" && body.cmd.includes("mkdir")) {
          res.end('{"exit":0}\n');
          return;
        }
        res.end('{"hb":1}\n{"line":"x"}\n{"hb":1}\n{"exit":0}\n');
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory } = await makeFactory({ runTask: () => ({ tasks: [{ taskArn: ARN }] }) }, { endpoint: (ip) => `http://${ip}:${port}` });
      const handle = await factory({}).create({ env: {} });
      const seen: string[] = [];
      const r = await handle.exec("silent-long", { onLine: (l) => seen.push(l) });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("x\n");
      expect(seen).toEqual(["x"]);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("不传 deps.workdir 时 worktreePath 仍是 /home/agent/workspace（假执行服务只回 exit 0，不真去建）", async () => {
    const bodies: { cmd?: unknown; cwd?: unknown }[] = [];
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") {
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as { cmd?: unknown; cwd?: unknown });
        res.end('{"exit":0}\n');
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { endpoint: (ip) => `http://${ip}:${port}`, workdir: null },
      );
      const handle = await factory({}).create({ env: {} });
      expect(handle.worktreePath).toBe("/home/agent/workspace");
      expect(bodies.find((b) => typeof b.cmd === "string" && b.cmd.includes("mkdir"))?.cmd).toBe("mkdir -p /home/agent/workspace");
      // exec 不传 cwd 时默认用工作目录。 / exec without cwd defaults to the workdir.
      await handle.exec("true");
      expect(bodies.at(-1)?.cwd).toBe("/home/agent/workspace");
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("copyIn 目录时给 tar 子进程的 env 带 COPYFILE_DISABLE=1（macOS 的 bsdtar 会把 AppleDouble 文件打进包）", async () => {
    const { factory } = await makeFactory();
    const handle = await factory({}).create({ env: {} });
    // PATH 前面插一个 tar 垫片：把自己看到的 COPYFILE_DISABLE 写进 marker，再 exec 真 tar，拷入照常完成。
    // Prepend a tar shim to PATH: it records the COPYFILE_DISABLE it sees into a marker, then execs the real tar so the copy-in still completes.
    const realTar = execSync("command -v tar").toString().trim();
    const bin = mkdtempSync(join(tmpdir(), "ecs-tar-shim-"));
    const marker = join(bin, "marker");
    writeFileSync(join(bin, "tar"), `#!/bin/sh\nprintf '%s' "\${COPYFILE_DISABLE-}" > '${marker}'\nexec '${realTar}' "$@"\n`, { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try {
      const src = mkdtempSync(join(tmpdir(), "ecs-tar-src-"));
      writeFileSync(join(src, "a.txt"), "a");
      const dest = mkdtempSync(join(tmpdir(), "ecs-tar-dest-"));
      await handle.copyIn(src, dest);
      expect(readFileSync(marker, "utf8")).toBe("1");
      expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("a");
    } finally {
      process.env.PATH = oldPath;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("reapOrphans 翻页列 RUNNING 任务，只停本仓库其他运行的，停失败的不计数；孤儿任务的令牌文件也删掉（#553，停失败也删）", async () => {
    const repo = repoLabel("/r/repo");
    const arnOf = (id: string) => `arn:aws:ecs:ap-southeast-2:123:task/sandpipe/${id}`;
    const tagged = (arn: string, run: string, repoValue = repo) => ({
      taskArn: arn,
      tags: [
        { key: "sandpipe.repo", value: repoValue },
        { key: "sandpipe.run", value: run },
      ],
    });
    const stopped: string[] = [];
    const listCalls: ListTasksInput[] = [];
    let listN = 0;
    const { factory, stateEnv } = await makeFactory({
      runTask: () => ({ tasks: [{ taskArn: ARN }] }),
      listTasks: (input) => {
        listCalls.push(input);
        listN++;
        return listN === 1 ? { taskArns: [arnOf("old")], nextToken: "page-2" } : { taskArns: [arnOf("boom"), arnOf("mine"), arnOf("other")] };
      },
      describeTasks: () => ({
        tasks: [tagged(arnOf("old"), "previous"), tagged(arnOf("boom"), "previous"), tagged(arnOf("mine"), runIdForTest()), tagged(arnOf("other"), "previous", "someone-else")],
      }),
      stopTask: (input) => {
        if (input.task === arnOf("boom")) throw new Error("denied");
        stopped.push(input.task ?? "");
        return {};
      },
    });
    // 假装两个孤儿任务留了令牌文件（boom 的停任务会被拒，文件也该删，#553「不论成败」）。
    // Pretend the two orphans left token files behind (boom's stop gets denied — its file goes too, #553's "either way").
    const tokens = join(stateEnv.XDG_STATE_HOME as string, "sandpipe", "ecs-tokens");
    mkdirSync(tokens, { recursive: true });
    writeFileSync(join(tokens, "old"), "tok-old");
    writeFileSync(join(tokens, "boom"), "tok-boom");
    expect(await (factory as unknown as { reapOrphans(): Promise<number> }).reapOrphans()).toBe(1);
    expect(stopped).toEqual([arnOf("old")]);
    expect(listCalls).toEqual([
      { cluster: CLUSTER, desiredStatus: "RUNNING", nextToken: undefined },
      { cluster: CLUSTER, desiredStatus: "RUNNING", nextToken: "page-2" },
    ]);
    expect(existsSync(join(tokens, "old"))).toBe(false);
    expect(existsSync(join(tokens, "boom"))).toBe(false);
  });

  it("gc 入口（#1256）：listOwned 翻页列 RUNNING 任务、只回本仓库的（别的 run 也在内、id 形状不全的不列），id 是 taskArn、labels 是标签表；reclaim 停任务删令牌文件，停失败回 false 且文件照删", async () => {
    const repo = repoLabel("/r/repo");
    const arnOf = (id: string) => `arn:aws:ecs:ap-southeast-2:123:task/sandpipe/${id}`;
    const stopped: string[] = [];
    let listN = 0;
    const { factory, calls, stateEnv } = await makeFactory({
      runTask: () => ({ tasks: [{ taskArn: ARN }] }),
      listTasks: (input) => {
        listN++;
        return input.nextToken === undefined
          ? { taskArns: [arnOf("a")], nextToken: "p2" }
          : { taskArns: [arnOf("b"), arnOf("zzz"), arnOf("noarn")] };
      },
      describeTasks: () => ({
        tasks: [
          { taskArn: arnOf("a"), tags: [{ key: "sandpipe.repo", value: repo }, { key: "sandpipe.issue", value: "259" }] },
          { taskArn: arnOf("b"), tags: [{ key: "sandpipe.repo", value: repo }, { key: "sandpipe.run", value: runIdForTest() }] },
          { taskArn: arnOf("zzz"), tags: [{ key: "sandpipe.repo", value: "someone-else" }] },
          { tags: [{ key: "sandpipe.repo", value: repo }] },
        ],
      }),
      stopTask: (input) => {
        if (input.task === arnOf("boom")) throw new Error("denied");
        stopped.push(input.task ?? "");
        return {};
      },
    });
    const f = factory as unknown as {
      listOwned(): Promise<{ id: string; labels: Record<string, string> }[]>;
      reclaim(id: string): Promise<boolean>;
    };
    const owned = await f.listOwned();
    expect(owned.map((o) => o.id)).toEqual([arnOf("a"), arnOf("b")]);
    expect(owned[0]?.labels).toEqual({ "sandpipe.repo": repo, "sandpipe.issue": "259" });
    expect(owned[1]?.labels).toEqual({ "sandpipe.repo": repo, "sandpipe.run": runIdForTest() });
    // reclaim 复用 stopTaskAndDropToken：停任务并删令牌文件，停的成败由返回值报告（停失败的文件照删，#553）。
    // reclaim reuses stopTaskAndDropToken: stop plus drop the token file, the stop's outcome riding the return value
    // (a failed stop's file goes too, #553).
    const tokens = join(stateEnv.XDG_STATE_HOME as string, "sandpipe", "ecs-tokens");
    mkdirSync(tokens, { recursive: true });
    writeFileSync(join(tokens, "a"), "tok-a");
    writeFileSync(join(tokens, "boom"), "tok-boom");
    expect(await f.reclaim(arnOf("a"))).toBe(true);
    expect(await f.reclaim(arnOf("boom"))).toBe(false);
    expect(stopped).toEqual([arnOf("a")]);
    expect(existsSync(join(tokens, "a"))).toBe(false);
    expect(existsSync(join(tokens, "boom"))).toBe(false);
    const stops = calls.filter((c) => c.name === "StopTaskCommand");
    expect(stops.map((c) => (c.input as StopTaskInput).cluster)).toEqual([CLUSTER, CLUSTER]);
    expect(stops.map((c) => (c.input as StopTaskInput).reason)).toEqual(["sandpipe: gc reclaim", "sandpipe: gc reclaim"]);
  });

  it("stopRunTasks 停掉本次运行本仓库的任务（含创建中的），别的运行 / 别的仓库不动；单个停失败只告警（#570）", async () => {
    const repo = repoLabel("/r/repo");
    const arnOf = (id: string) => `arn:aws:ecs:ap-southeast-2:123:task/sandpipe/${id}`;
    const creatingArn = arnOf("creating");
    const tagged = (arn: string, run: string, repoValue = repo) => ({
      taskArn: arn,
      tags: [
        { key: "sandpipe.repo", value: repoValue },
        { key: "sandpipe.run", value: run },
      ],
    });
    const stopped: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { factory, calls, stateEnv } = await makeFactory(
        {
          // 创建中的任务：RunTask 已返回（live 里记下了），DescribeTasks 一直 PROVISIONING、create 悬着不 await。
          // The in-creation task: RunTask has returned (live noted it) while DescribeTasks keeps answering
          // PROVISIONING — create dangles, un-awaited.
          runTask: () => ({ tasks: [{ taskArn: creatingArn }] }),
          describeTasks: (input) =>
            (input.tasks ?? []).includes(creatingArn)
              ? { tasks: [{ taskArn: creatingArn, lastStatus: "PROVISIONING" }] }
              : {
                  // 列表三件：本 run 本仓库、同仓库别的 run、别的仓库——只有第一个该停。
                  // The listing's three: this run this repo, same repo another run, another repo — only the first stops.
                  tasks: [tagged(arnOf("mine"), runIdForTest()), tagged(arnOf("other-run"), "previous"), tagged(arnOf("other-repo"), "previous", "someone-else")],
                },
          listTasks: () => ({ taskArns: [arnOf("mine"), arnOf("other-run"), arnOf("other-repo")] }),
          stopTask: (input) => {
            stopped.push(input.task ?? "");
            if (input.task === arnOf("mine")) throw new Error("denied");
            return {};
          },
        },
        { readyTimeoutS: 0.5 },
      );
      const creating = factory({}).create({ env: {} });
      creating.catch(() => undefined);
      // 等 RunTask 发出、live 记下创建中的任务再收尾。 / Let RunTask go out and live note the in-creation task before the cleanup.
      await new Promise((r) => setTimeout(r, 50));
      const tokens = join(stateEnv.XDG_STATE_HOME as string, "sandpipe", "ecs-tokens");
      mkdirSync(tokens, { recursive: true });
      writeFileSync(join(tokens, "mine"), "tok-mine");
      writeFileSync(join(tokens, "creating"), "tok-creating");
      await (factory as unknown as { stopRunTasks(): Promise<void> }).stopRunTasks();
      // 退出原因的 StopTask 只发给本 run 本仓库的和创建中的（并行发、顺序不定）；mine 停失败不影响 creating。
      // The exit-reason StopTask goes only to this run's this-repo task and the in-creation one (sent in parallel, order
      // undecided); mine's failed stop doesn't affect creating.
      const exitStops = calls
        .filter((c) => c.name === "StopTaskCommand" && (c.input as StopTaskInput).reason === "sandpipe: control process exit")
        .map((c) => (c.input as StopTaskInput).task ?? "");
      expect(exitStops.slice().sort()).toEqual([arnOf("creating"), arnOf("mine")].sort());
      expect(stopped).not.toContain(arnOf("other-run"));
      expect(stopped).not.toContain(arnOf("other-repo"));
      // 单个停失败只告警一行、不抛。 / One failed stop only warns — never throws.
      expect(warn.mock.calls.some((c) => String(c[0]).includes(arnOf("mine")))).toBe(true);
      // 令牌文件删了（停失败的也删，与 reapOrphans 同一规则）。 / The token files go (the failed stop's too —
      // reapOrphans' same rule).
      expect(existsSync(join(tokens, "mine"))).toBe(false);
      expect(existsSync(join(tokens, "creating"))).toBe(false);
      // 悬着的 create 稍后自己超时拒绝（那条 not-ready 的 StopTask 无害），别留未处理的拒绝。
      // The dangling create rejects on its own timeout shortly (its not-ready StopTask is harmless); leave no unhandled rejection.
      await expect(creating).rejects.toThrow("没就绪");
    } finally {
      warn.mockRestore();
    }
  }, 20_000);

  it("RunTask 环境带 SANDPIPE_EXEC_IDLE_MS：不配 ticketS 默认 3600000，配了用它的毫秒（#570）", async () => {
    const { factory, calls } = await makeFactory();
    const handle = await factory({}).create({ env: {} });
    expect(environmentOf(inputOf<RunTaskInput>(calls, "RunTaskCommand"), "SANDPIPE_EXEC_IDLE_MS")).toBe("3600000");
    await handle.close();
    const withTicket = await factory({}, { ticketS: 120 }).create({ env: {} });
    const runs = calls.filter((c) => c.name === "RunTaskCommand");
    expect(environmentOf(runs[runs.length - 1].input as RunTaskInput, "SANDPIPE_EXEC_IDLE_MS")).toBe("120000");
    await withTicket.close();
  });

  it("findPreviewTask 按 sandpipe.repo + sandpipe.issue 选中任务取私有 IP 和任务 ID；没有匹配返回 undefined（#546，#553 带 ID）", async () => {
    const repo = repoLabel("/r/repo");
    const arnOf = (id: string) => `arn:aws:ecs:ap-southeast-2:123:task/sandpipe/${id}`;
    const task = (arn: string, tags: { key: string; value: string }[], ip: string) => ({
      taskArn: arn,
      tags,
      attachments: [{ details: [{ name: "networkInterfaceId", value: `eni-${arn}` }, { name: "privateIPv4Address", value: ip }] }],
    });
    const { factory, calls } = await makeFactory({
      runTask: () => ({ tasks: [{ taskArn: ARN }] }),
      listTasks: () => ({ taskArns: [arnOf("mine"), arnOf("other-issue"), arnOf("other-repo")] }),
      describeTasks: () => ({
        tasks: [
          // 同仓库同议题（命中）、同仓库别的议题、别的仓库同号议题——只有第一个算。
          // Same repo same issue (the hit), same repo another issue, another repo the same issue — only the first counts.
          task(arnOf("mine"), [
            { key: "sandpipe.repo", value: repo },
            { key: "sandpipe.issue", value: "546" },
          ], "10.0.1.5"),
          task(arnOf("other-issue"), [
            { key: "sandpipe.repo", value: repo },
            { key: "sandpipe.issue", value: "999" },
          ], "10.0.1.6"),
          task(arnOf("other-repo"), [
            { key: "sandpipe.repo", value: "someone-else" },
            { key: "sandpipe.issue", value: "546" },
          ], "10.0.1.7"),
        ],
      }),
    });
    const find = previewFinderOf(factory);
    expect(find).toBeTypeOf("function");
    // 任务 ID 一起带出（#553）：preview 拿它拼令牌文件的路径。
    // The task ID rides along (#553): preview builds the token file's path from it.
    await expect(find!("546")).resolves.toEqual({ ip: "10.0.1.5", taskId: "mine" });
    await expect(find!("547")).resolves.toBeUndefined();
    // 查询与 reapOrphans 同一套：ListTasks 只要 RUNNING，DescribeTasks 带 TAGS。
    // The query shares reapOrphans' shape: ListTasks asks for RUNNING only, DescribeTasks carries TAGS.
    expect(inputOf<ListTasksInput>(calls, "ListTasksCommand")).toEqual({ cluster: CLUSTER, desiredStatus: "RUNNING", nextToken: undefined });
    expect(inputOf<DescribeTasksInput>(calls, "DescribeTasksCommand").include).toEqual(["TAGS"]);
  });

  it("任务定义里没有 opts.image 的容器时报错并列出现有镜像", async () => {
    await expect(
      makeFactory({ describeTaskDefinition: () => ({ taskDefinition: { containerDefinitions: [{ name: "other", image: "ecr/other:9" }] } }) }),
    ).rejects.toThrow("ecr/other:9");
  });

  it("缺 AWS SDK 时给出英文安装提示", async () => {
    // SDK 声明成可选 peer 依赖后（#509）pnpm 会把它装进 node_modules，这里用 doMock 让模块加载失败来模拟没装。
    // Once the SDK is an optional peer dependency (#509) pnpm installs it into node_modules, so doMock makes the module load fail to simulate it missing.
    vi.doMock("@aws-sdk/client-ecs", () => {
      throw new Error("Cannot find module '@aws-sdk/client-ecs'");
    });
    setTermLanguage("en", {});
    try {
      await ecsSandbox({ stack: "s", image: "i", taskDefinition: "sandpipe-agent" });
      throw new Error("should have thrown");
    } catch (e) {
      expect(String(e)).toContain("pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-ecr @aws-sdk/client-cloudformation");
    } finally {
      setTermLanguage("zh", {});
      vi.doUnmock("@aws-sdk/client-ecs");
    }
  });
});

// ---- E2a（#510）：工厂上的 ecs 标记（能力档位用，capabilities.ts 的 checkCapabilities 读它）。 ----
// ---- E2a (#510): the ecs marker on the factory (for the capability tiers; capabilities.ts's checkCapabilities reads it). ----

describe("ecs 标记与能力档位（E2a，#510）", () => {
  it("工厂带 ecs 标记：stack、region、cpuUnits / memoryMiB 取自 DescribeTaskDefinition（字符串转数字）", async () => {
    const { factory } = await makeFactory({}, { sandbox: { region: "ap-southeast-2" } });
    expect((factory as unknown as EcsSandboxFactory).ecs).toEqual({
      stack: "sandpipe-ecs-sandbox",
      region: "ap-southeast-2",
      cpuUnits: 2048,
      memoryMiB: 4096,
      customTaskDefinition: true, // #544：makeFactory 默认给了 taskDefinition。 / makeFactory passes taskDefinition by default.
    });
  });

  it("region 没显式给时取 AWS_REGION，两者都没有就 undefined", async () => {
    const saved = process.env.AWS_REGION;
    try {
      delete process.env.AWS_REGION;
      const bare = await makeFactory();
      expect((bare.factory as unknown as EcsSandboxFactory).ecs.region).toBeUndefined();
      process.env.AWS_REGION = "eu-central-1";
      const fromEnv = await makeFactory();
      expect((fromEnv.factory as unknown as EcsSandboxFactory).ecs.region).toBe("eu-central-1");
    } finally {
      if (saved === undefined) delete process.env.AWS_REGION;
      else process.env.AWS_REGION = saved;
    }
  });

  it("任务定义缺 cpu / memory 字符串时标记的 cpuUnits / memoryMiB 留 undefined", async () => {
    const { factory } = await makeFactory({
      describeTaskDefinition: () => ({ taskDefinition: { containerDefinitions: [{ name: "agent", image: "ecr/agent:1" }] } }),
    });
    expect((factory as unknown as EcsSandboxFactory).ecs).toEqual({ stack: "sandpipe-ecs-sandbox", cpuUnits: undefined, memoryMiB: undefined, customTaskDefinition: true });
  });

  it("自动注册路径的 cpuUnits / memoryMiB 取换算出的 Fargate 组合（默认 2 vCPU / 4096 MB）", async () => {
    const { factory } = await makeFactory({}, { sandbox: { image: "ecr/agent:1", taskDefinition: undefined, region: "ap-southeast-2" } });
    expect((factory as unknown as EcsSandboxFactory).ecs).toMatchObject({ cpuUnits: 2048, memoryMiB: 4096 });
  });

  it("ecsInfoOf：鸭子类型读 .ecs，不是带它的对象就 undefined", async () => {
    const { factory } = await makeFactory();
    expect(ecsInfoOf(factory)).toEqual({ stack: "sandpipe-ecs-sandbox", cpuUnits: 2048, memoryMiB: 4096, customTaskDefinition: true });
    expect(ecsInfoOf(() => ({}))).toBeUndefined();
    expect(ecsInfoOf(undefined)).toBeUndefined();
    expect(ecsInfoOf("ecs")).toBeUndefined();
  });
});

// ---- E1d（#498）：不给 image / taskDefinition 时的自动构建与自动注册。 ----
// ---- E1d (#498): the automatic build and registration when image / taskDefinition are absent. ----

describe("ecsSandbox 自动构建与自动注册（E1d，#498）", () => {
  // 自动路径用例的仓库根：.sandcastle/Containerfile 写进临时目录。 / The auto-path cases' repo root: a .sandcastle/Containerfile in a temp dir.
  function autoRoot(containerfile = "FROM node:22\n") {
    const root = mkdtempSync(join(tmpdir(), "ecs-auto-root-"));
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, ".sandcastle", "Containerfile"), containerfile);
    return root;
  }
  // 触发自动路径的选项（都不给 image / taskDefinition，区域必须显式给）。 / The options that trigger the automatic path (neither
  // image nor taskDefinition; the region must be explicit).
  const auto = (region = "ap-southeast-2"): Partial<EcsSandboxOptions> => ({ image: undefined, taskDefinition: undefined, region });

  it("全链路：查 ECR、取令牌、login（密码只在 stdin）/build/push、注册任务定义，RunTask 用族名、容器名 sandbox，exec 照常工作", async () => {
    const root = autoRoot();
    const { factory, calls, execCalls } = await makeFactory({}, { sandbox: auto(), root, assetsDir: ASSETS });
    const provider = factory({});
    const handle = await provider.create({ env: {} });
    expect(handle.sandboxId).toBe(ARN);
    const r = await handle.exec("echo auto-ok");
    expect(r.stdout).toBe("auto-ok\n");
    await handle.close();

    // ECR → 引擎 → 注册的顺序。 / The ECR → engine → registration order.
    expect(calls.map((c) => c.name).slice(0, 5)).toEqual([
      "DescribeStacksCommand",
      "BatchGetImageCommand",
      "GetAuthorizationTokenCommand",
      "DescribeTaskDefinitionCommand",
      "RegisterTaskDefinitionCommand",
    ]);
    expect(execCalls.map((c) => `${c.cmd} ${c.args[0]}`)).toEqual(["podman --version", "podman login", "podman build", "podman push"]);
    const login = execCalls[1];
    expect(login.args).toEqual(["login", "--username", "AWS", "--password-stdin", "123456.dkr.ecr.ap-southeast-2.amazonaws.com"]);
    // 密码只在 stdin，argv 里不能有。 / The password rides only in stdin, never in argv.
    expect(login.stdin).toBe(ECR_PASSWORD);
    expect(login.args.join(" ")).not.toContain(ECR_PASSWORD);

    // 标签按派生内容 + 脚本 + 架构的哈希，构建上下文是 Containerfile 所在目录。 / The tag is the hash of the derived content +
    // the script + the arch, and the build context is the Containerfile's directory.
    const tag = imageTag(derivedContainerfile("FROM node:22\n"), readFileSync(join(ASSETS, "ecs-exec-server.mjs"), "utf8"), "arm64");
    const build = execCalls[2];
    expect(build.args[build.args.indexOf("-t") + 1]).toBe(`${REPO_URI}:${tag}`);
    expect(build.args).toContain("--platform");
    expect(build.args[build.args.indexOf("--platform") + 1]).toBe("linux/arm64");
    expect(build.args.at(-1)).toBe(join(root, ".sandcastle"));
    expect(execCalls[3].args).toEqual(["push", `${REPO_URI}:${tag}`]);

    // 注册的任务定义形状与 RunTask 的接线。 / The registered task definition's shape and the RunTask wiring.
    const reg = inputOf<Record<string, unknown>>(calls, "RegisterTaskDefinitionCommand");
    const family = `sandpipe-${repoLabel(root).slice(0, 8)}`;
    expect(reg).toMatchObject({
      family,
      requiresCompatibilities: ["FARGATE"],
      networkMode: "awsvpc",
      cpu: "2048",
      memory: "4096",
      executionRoleArn: "arn:aws:iam::123456:role/sandpipe-execution",
      runtimePlatform: { cpuArchitecture: "ARM64", operatingSystemFamily: "LINUX" },
    });
    expect(reg.containerDefinitions).toEqual([
      {
        name: "sandbox",
        image: `${REPO_URI}:${tag}`,
        essential: true,
        portMappings: [{ containerPort: 7000 }],
        logConfiguration: {
          logDriver: "awslogs",
          options: { "awslogs-group": "/aws/ecs/sandpipe-test", "awslogs-region": "ap-southeast-2", "awslogs-stream-prefix": "sandpipe" },
        },
      },
    ]);
    const run = inputOf<RunTaskInput>(calls, "RunTaskCommand");
    expect(run.taskDefinition).toBe(family);
    expect(run.overrides?.containerOverrides?.[0]?.name).toBe("sandbox");
  });

  it("limits 声明服务时 create 才注册带哈希的族、两次 create 只注册一次（memo 工厂级共享）、RunTask 都用带哈希族（#544）", async () => {
    const root = autoRoot();
    // 声明两个服务（镜像用 resolveServices 的默认值），期望的族名带服务哈希后缀。
    // Two services declared (resolveServices's default images); the expected family carries the services-hash suffix.
    const svcs: ResolvedServices = {
      postgres: { image: "docker.io/library/postgres:17-alpine", mode: "shared", envKey: "DATABASE_URL" },
      redis: { image: "docker.io/library/redis:7-alpine", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" },
    };
    const base = `sandpipe-${repoLabel(root).slice(0, 8)}`;
    const withSidecars = `${base}-${servicesHash8(svcs)}`;
    // 不起真实执行服务子进程，用进程内假 http server（#615）：这条只验 memo 与族名，而真实子进程会让用例的 5 秒预算
    // 挂在两次 node 冷启动上——整文件 / 完整门槛跑、机器有负载时冷启动偶发超过 5 秒（waitListening 的上限是 15 秒，
    // 所以表现为测试超时而不是「never reported listening」）。/health 回 200，其余请求（mkdir 的 /exec）回 {"exit":0} 的
    // NDJSON。 / No real exec-service child; an in-process fake http server instead (#615): this case checks the memo and
    // family names only, and the real child left the case's 5 s budget riding on two node cold starts — under whole-file /
    // full-gate runs with machine load a cold start occasionally blew past 5 s (waitListening's cap is 15 s, so it surfaced
    // as the test timeout rather than "never reported listening"). /health answers 200; every other request (mkdir's /exec)
    // gets the {"exit":0} NDJSON.
    const server: Server = createServer((req, res) => {
      if (req.url === "/health") res.end('{"ok":true}');
      else res.end('{"exit":0}\n');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    try {
      const { factory, calls } = await makeFactory(
        { runTask: () => ({ tasks: [{ taskArn: ARN }] }) },
        { sandbox: auto(), root, assetsDir: ASSETS, endpoint: (ip) => `http://${ip}:${port}` },
      );
      // 工厂期照旧只注册 / 复用一次不带哈希的基础族（decided 评论 1 选项 A），带哈希的族此时还不存在。
      // The factory still registers / reuses just the hashless base family (decided comment 1, option A); no hashed family exists yet.
      expect(calls.filter((c) => c.name === "RegisterTaskDefinitionCommand")).toHaveLength(1);
      expect(inputOf<Record<string, unknown>>(calls, "RegisterTaskDefinitionCommand").family).toBe(base);

      const first = await factory({}, { services: svcs }).create({ env: {} });
      await first.close();
      const second = await factory({}, { services: svcs }).create({ env: {} });
      await second.close();

      // 基础族 + 带哈希的族各注册一次：第二个 provider（另一个议题）命中工厂级 memo，不再注册。
      // The base and the sidecar family register once each: the second provider (another ticket) hits the factory-level memo.
      const registrations = calls.filter((c) => c.name === "RegisterTaskDefinitionCommand");
      expect(registrations).toHaveLength(2);
      expect((registrations[1]!.input as Record<string, unknown>).family).toBe(withSidecars);
      const runs = calls.filter((c) => c.name === "RunTaskCommand");
      expect(runs).toHaveLength(2);
      for (const r of runs) expect((r.input as RunTaskInput).taskDefinition).toBe(withSidecars);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  // ---- #557（E3b-3）：internal 模式下服务镜像改写到栈 ECR 的 pull-through cache 前缀。 ----
  // ---- #557 (E3b-3): under internal the service images rewrite into the stack ECR's pull-through-cache prefix. ----

  it("internal + services：辅助容器镜像改写到 ecr-public 前缀、族名用改写后的哈希，RunTask 用带哈希族（#557）", async () => {
    const root = autoRoot();
    const svcs: ResolvedServices = {
      postgres: { image: "docker.io/library/postgres:17-alpine", mode: "shared", envKey: "DATABASE_URL" },
      redis: { image: "docker.io/library/redis:7-alpine", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" },
    };
    // 期望值全部按改写后的 services 独立算：镜像换成 <ECR 主机>/ecr-public/docker/library/…，族名哈希也吃改写后的镜像。
    // The expectations recompute from the rewritten services: the images become <ECR host>/ecr-public/docker/library/… and the
    // family hash feeds on the rewritten images too.
    const host = REPO_URI.slice(0, REPO_URI.indexOf("/"));
    const rewritten = internalServices(svcs, host);
    const withSidecars = `sandpipe-${repoLabel(root).slice(0, 8)}-${servicesHash8(rewritten)}`;
    const proxyHosts: string[] = [];
    const { factory, calls } = await makeFactory(
      {},
      {
        sandbox: { ...auto(), proxyHost: "10.0.0.9" },
        root,
        assetsDir: ASSETS,
        startProxy: async (o) => {
          proxyHosts.push(o.host);
          return { port: 3128 };
        },
      },
    );
    const handle = await factory({}, { networkMode: "internal", services: svcs }).create({ env: {} });
    const sidecarReg = calls
      .filter((c) => c.name === "RegisterTaskDefinitionCommand")
      .find((c) => (c.input as Record<string, unknown>).family === withSidecars);
    expect(sidecarReg, `family ${withSidecars} registered`).toBeDefined();
    const containers = (sidecarReg!.input as { containerDefinitions: { name?: string; image?: string }[] }).containerDefinitions;
    expect(containers.filter((c) => c.name !== "sandbox").map((c) => c.image)).toEqual([
      `${host}/ecr-public/docker/library/postgres:17-alpine`,
      `${host}/ecr-public/docker/library/redis:7-alpine`,
    ]);
    expect(inputOf<RunTaskInput>(calls, "RunTaskCommand").taskDefinition).toBe(withSidecars);
    // 代理绑的地址就是 proxyHost 给的（#560）。 / The proxy binds exactly the address proxyHost gave (#560).
    expect(proxyHosts).toEqual(["10.0.0.9"]);
    await handle.close();
  });

  it("internal + services 且镜像来自其他来源（带命名空间的 Docker Hub）时：不起代理、不注册带辅助容器的族、不发 RunTask（#557）", async () => {
    setTermLanguage("zh");
    let proxyStarts = 0;
    const svcs: ResolvedServices = { postgres: { image: "bitnami/postgresql:16", mode: "shared", envKey: "DATABASE_URL" } };
    const root = autoRoot();
    const { factory, calls } = await makeFactory(
      {},
      {
        sandbox: auto(),
        root,
        assetsDir: ASSETS,
        startProxy: async () => {
          proxyStarts++;
          return { port: 3128 };
        },
      },
    );
    await expect(factory({}, { networkMode: "internal", services: svcs }).create({ env: {} })).rejects.toThrow("docker push");
    expect(proxyStarts).toBe(0);
    // 工厂期的基础族注册照旧（那是 #544 的既有行为），但带辅助容器的族一条都不注册。 / The factory-time base
    // registration stands (that's #544's standing behavior), but no sidecar family registers.
    expect(calls.filter((c) => c.name === "RegisterTaskDefinitionCommand")).toHaveLength(1);
    expect(calls.some((c) => c.name === "RunTaskCommand")).toBe(false);
  });

  it("internal + services 但栈缺 RepositoryUri（只给 image 的配置）时报中英文错：不起代理、不发 RunTask（#557）", async () => {
    setTermLanguage("zh");
    let proxyStarts = 0;
    const svcs: ResolvedServices = { redis: { image: "docker.io/library/redis:7-alpine", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" } };
    const { factory, calls } = await makeFactory(
      {},
      {
        sandbox: { image: "ecr/agent:1", taskDefinition: undefined, region: "ap-southeast-2" },
        repositoryUri: false,
        startProxy: async () => {
          proxyStarts++;
          return { port: 3128 };
        },
      },
    );
    await expect(factory({}, { networkMode: "internal", services: svcs }).create({ env: {} })).rejects.toThrow("RepositoryUri");
    expect(proxyStarts).toBe(0);
    expect(calls.some((c) => c.name === "RunTaskCommand")).toBe(false);
    setTermLanguage("en", {});
    try {
      const en = await makeFactory(
        {},
        {
          sandbox: { image: "ecr/agent:1", taskDefinition: undefined, region: "ap-southeast-2" },
          repositoryUri: false,
          startProxy: async () => ({ port: 3128 }),
        },
      );
      await expect(en.factory({}, { networkMode: "internal", services: svcs }).create({ env: {} })).rejects.toThrow("rewriting the service images");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("ECR 已有这个标签：不取令牌也不碰引擎，但任务定义照常确保", async () => {
    const root = autoRoot();
    const ecrCalls: Call[] = [];
    const { calls, execCalls } = await makeFactory({}, { sandbox: auto(), root, assetsDir: ASSETS, ecr: fakeEcrClient(ecrCalls, true) });
    expect(ecrCalls.map((c) => c.name)).toEqual(["BatchGetImageCommand"]);
    expect(execCalls).toEqual([]);
    expect(calls.filter((c) => c.name === "GetAuthorizationTokenCommand")).toHaveLength(0);
    expect(calls.filter((c) => c.name === "RegisterTaskDefinitionCommand")).toHaveLength(1);
  });

  it("配了 resources 时 cpu / 内存换算成 Fargate 合法组合（1 vCPU + 512 MB → 1024 / 2048）", async () => {
    const root = autoRoot();
    const { calls } = await makeFactory({}, { sandbox: { ...auto(), resources: { cpus: 1, memoryMb: 512 } }, root, assetsDir: ASSETS });
    const reg = inputOf<Record<string, unknown>>(calls, "RegisterTaskDefinitionCommand");
    expect(reg.cpu).toBe("1024");
    expect(reg.memory).toBe("2048");
  });

  it("opts.containerfile 指到别的文件时以它为基础，构建上下文取它所在目录", async () => {
    const root = mkdtempSync(join(tmpdir(), "ecs-auto-alt-"));
    mkdirSync(join(root, "docker"), { recursive: true });
    writeFileSync(join(root, "docker", "Containerfile"), "FROM node:22-alpine\n");
    const { execCalls } = await makeFactory({}, { sandbox: { ...auto(), containerfile: "docker/Containerfile" }, root, assetsDir: ASSETS });
    const build = execCalls[2];
    expect(build.args.at(-1)).toBe(join(root, "docker"));
    const tag = imageTag(derivedContainerfile("FROM node:22-alpine\n"), readFileSync(join(ASSETS, "ecs-exec-server.mjs"), "utf8"), "arm64");
    expect(build.args[build.args.indexOf("-t") + 1]).toBe(`${REPO_URI}:${tag}`);
  });

  it("opts.containerfile 指到不存在的文件时报错，带解析后的绝对路径与默认位置（中文）", async () => {
    const root = autoRoot();
    const err = await makeFactory({}, { sandbox: { ...auto(), containerfile: "no-such/Containerfile" }, root, assetsDir: ASSETS }).then(
      () => {
        throw new Error("should have thrown");
      },
      (e: unknown) => String(e),
    );
    expect(err).toContain(join(root, "no-such", "Containerfile"));
    expect(err).toContain(join(root, ".sandcastle", "Containerfile"));
  });

  it("opts.containerfile 指到不存在的文件时报错（英文）", async () => {
    setTermLanguage("en", {});
    try {
      const root = autoRoot();
      const err = await makeFactory({}, { sandbox: { ...auto(), containerfile: "no-such/Containerfile" }, root, assetsDir: ASSETS }).then(
        () => {
          throw new Error("should have thrown");
        },
        (e: unknown) => String(e),
      );
      expect(err).toContain(join(root, "no-such", "Containerfile"));
      expect(err).toContain("the default location is");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("只给 image 不给 taskDefinition：不查 ECR 不构建，用这个镜像自动注册任务定义，RunTask 用族名、容器名 sandbox", async () => {
    const image = `${REPO_URI}:mytag`;
    const { factory, calls, execCalls } = await makeFactory({}, { sandbox: { image, taskDefinition: undefined, region: "ap-southeast-2" } });
    const handle = await factory({}).create({ env: {} });
    await handle.close();
    expect(calls.filter((c) => c.name === "BatchGetImageCommand")).toHaveLength(0);
    expect(execCalls.filter((c) => c.args[0] === "build" || c.args[0] === "push")).toEqual([]);
    const reg = inputOf<{ containerDefinitions: { name: string; image: string }[] }>(calls, "RegisterTaskDefinitionCommand");
    expect(reg.containerDefinitions[0].image).toBe(image);
    const family = `sandpipe-${repoLabel("/r/repo").slice(0, 8)}`;
    expect(reg).toMatchObject({ family });
    const run = inputOf<RunTaskInput>(calls, "RunTaskCommand");
    expect(run.taskDefinition).toBe(family);
    expect(run.overrides?.containerOverrides?.[0]?.name).toBe("sandbox");
  });

  it("只给 taskDefinition 不给 image 报错（中文）", async () => {
    await expect(makeFactory({}, { sandbox: { image: undefined, taskDefinition: "sandpipe-x", region: "ap-southeast-2" } })).rejects.toThrow(
      "只给 image 自动注册任务定义",
    );
  });

  it("只给 taskDefinition 不给 image 报错（英文）", async () => {
    setTermLanguage("en", {});
    try {
      await expect(
        makeFactory({}, { sandbox: { image: undefined, taskDefinition: "sandpipe-x", region: "ap-southeast-2" } }),
      ).rejects.toThrow("image alone to auto-register");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("自动构建但找不到 Containerfile 时报错并指明默认位置", async () => {
    // 空的仓库根（没有 .sandcastle/Containerfile）；SANDCASTLE_PROJECT_DIR 会改写查找位置，先摘掉再还原。 / An empty repo root
    // (no .sandcastle/Containerfile); SANDCASTLE_PROJECT_DIR redirects the lookup, so drop and restore it around the case.
    const root = mkdtempSync(join(tmpdir(), "ecs-auto-empty-"));
    const saved = process.env.SANDCASTLE_PROJECT_DIR;
    delete process.env.SANDCASTLE_PROJECT_DIR;
    try {
      await expect(makeFactory({}, { sandbox: auto(), root, assetsDir: ASSETS })).rejects.toThrow("Containerfile");
    } finally {
      if (saved !== undefined) process.env.SANDCASTLE_PROJECT_DIR = saved;
    }
  });
});
