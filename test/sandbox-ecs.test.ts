// src/sandbox/ecs.ts（ECS Fargate 沙箱 provider，E1c，#497）的测试：假 ECS / CloudFormation 客户端按命令类名分派、记录收到的参数，
// 执行服务用 #496 的真实子进程，「私有 IP」指到 127.0.0.1、端口经 deps.endpoint 注入（服务要等 RunTask 送出令牌 sha256 后才起）。
// Tests for src/sandbox/ecs.ts (the ECS Fargate sandbox provider, E1c, #497): fake ECS / CloudFormation clients dispatch by command class name and
// record what they get; the exec service is #496's real child process; the "private IP" is 127.0.0.1 with the port injected via deps.endpoint
// (the service starts only after RunTask hands over the token sha256).
import { execSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ecsSandbox,
  runIdForTest,
  type DescribeTasksInput,
  type ListTasksInput,
  type RunTaskInput,
  type StopTaskInput,
} from "../src/sandbox/ecs.ts";
import { repoLabel } from "../src/sandbox/daytona.ts";
import { setTermLanguage } from "../src/term.ts";

const SCRIPT = fileURLToPath(new URL("../assets/ecs-exec-server.mjs", import.meta.url));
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
type Factory = (env: Record<string, string>) => { tag: string; name: string; create(options: { env: Record<string, string> }): Promise<Handle> };

// 挑某条命令的入参，没调过就报错。 / Picks a command's input; errors when it was never called.
function inputOf<T>(calls: Call[], name: string): T {
  const hit = calls.find((c) => c.name === name);
  if (!hit) throw new Error(`no ${name} call recorded`);
  return hit.input as T;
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
  opts: { readyTimeoutS?: number; endpoint?: (ip: string) => string; workdir?: string | null } = {},
) {
  const calls: Call[] = [];
  // 工作目录放在临时目录下一个还不存在的子目录：mkdir 照样要从无到有建它，又不碰 /home/agent（CI 用户没写权限）；null 表示不传、走默认。
  // The workdir is a not-yet-existing subdirectory of a temp dir: mkdir still has to create it from scratch without touching /home/agent (the CI user can't write there); null means leave it out and use the default.
  const workdir = opts.workdir === undefined ? join(mkdtempSync(join(tmpdir(), "ecs-workdir-")), "ws") : opts.workdir;
  let port = 0;
  let describeCalls = 0;
  const ecs = fakeClient(calls, (name, input) => {
    switch (name) {
      case "DescribeTaskDefinitionCommand":
        return overrides.describeTaskDefinition?.() ?? { taskDefinition: { containerDefinitions: [{ name: "agent", image: "ecr/agent:1" }] } };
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
        ],
      },
    ],
  }));
  const factory = await ecsSandbox(
    { stack: "sandpipe-ecs-sandbox", image: "ecr/agent:1", taskDefinition: "sandpipe-agent", ...opts },
    {
      ecs,
      cfn,
      ecsSdk,
      cfnSdk,
      root: "/r/repo",
      pollMs: 5,
      endpoint: opts.endpoint ?? ((ip) => `http://${ip}:${port}`),
      ...(workdir === null ? {} : { workdir }),
    },
  );
  return { factory: factory as unknown as Factory, calls, workdir };
}

describe("ecsSandbox（E1c，#497）", () => {
  it("工厂给出 isolated 的 ecs provider；RunTask 参数齐全、环境变量只有令牌 sha256（env 随 exec 请求走）；exec 逐行、拷入拷出往返、close 调 StopTask", async () => {
    const { factory, calls, workdir } = await makeFactory();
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
    // RunTask 的环境只有令牌 sha256，别无其他：RunTask 请求会被 CloudTrail 原样记录，上游 env（B）不能进去。
    // The RunTask environment holds only the token sha256, nothing else: CloudTrail records RunTask requests verbatim, so the upstream env (B) stays out.
    expect(environment.map((e) => e.name)).toEqual(["SANDPIPE_EXEC_TOKEN_SHA256"]);
    expect(environment.find((e) => e.name === "SANDPIPE_EXEC_TOKEN_SHA256")?.value ?? "").toMatch(/^[0-9a-f]{64}$/);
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

  it("reapOrphans 翻页列 RUNNING 任务，只停本仓库其他运行的，停失败的不计数", async () => {
    const repo = repoLabel("/r/repo");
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
    const { factory } = await makeFactory({
      runTask: () => ({ tasks: [{ taskArn: ARN }] }),
      listTasks: (input) => {
        listCalls.push(input);
        listN++;
        return listN === 1 ? { taskArns: ["arn:old"], nextToken: "page-2" } : { taskArns: ["arn:boom", "arn:mine", "arn:other"] };
      },
      describeTasks: () => ({
        tasks: [tagged("arn:old", "previous"), tagged("arn:boom", "previous"), tagged("arn:mine", runIdForTest()), tagged("arn:other", "previous", "someone-else")],
      }),
      stopTask: (input) => {
        if (input.task === "arn:boom") throw new Error("denied");
        stopped.push(input.task ?? "");
        return {};
      },
    });
    expect(await (factory as unknown as { reapOrphans(): Promise<number> }).reapOrphans()).toBe(1);
    expect(stopped).toEqual(["arn:old"]);
    expect(listCalls).toEqual([
      { cluster: CLUSTER, desiredStatus: "RUNNING", nextToken: undefined },
      { cluster: CLUSTER, desiredStatus: "RUNNING", nextToken: "page-2" },
    ]);
  });

  it("任务定义里没有 opts.image 的容器时报错并列出现有镜像", async () => {
    await expect(
      makeFactory({ describeTaskDefinition: () => ({ taskDefinition: { containerDefinitions: [{ name: "other", image: "ecr/other:9" }] } }) }),
    ).rejects.toThrow("ecr/other:9");
  });

  it("缺 AWS SDK 时给出英文安装提示", async () => {
    setTermLanguage("en", {});
    try {
      await ecsSandbox({ stack: "s", image: "i", taskDefinition: "sandpipe-agent" });
      throw new Error("should have thrown");
    } catch (e) {
      expect(String(e)).toContain("pnpm add -D sandpipe @aws-sdk/client-ecs @aws-sdk/client-ecr @aws-sdk/client-cloudformation");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});
