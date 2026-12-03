// src/sandbox/ecs-image.ts（ECS 沙箱 E1d，#498）的测试：镜像按内容哈希构建推送、任务定义按 (镜像, cpu, 内存, 架构) 自动注册。
// 假 ECR / ECS 客户端按命令类名分派并记录入参；假命令执行器记录 (cmd, args, stdin) 并在 build 时当场读走 -f 指的派生文件
// （ensureImage 构建完就删临时目录，事后读不到）。
// Tests for src/sandbox/ecs-image.ts (the ECS sandbox's E1d, #498): the image is built and pushed by content hash, and the task
// definition registers by (image, cpu, memory, arch). Fake ECR / ECS clients dispatch by command class name and record their inputs;
// the fake command runner records (cmd, args, stdin) and reads the -f derived file right at build time (ensureImage deletes the temp
// directory once built, so reading it afterwards is impossible).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultAssetsDir,
  derivedContainerfile,
  ensureImage,
  ensureTaskDefinition,
  fargateSize,
  imageTag,
  internalServiceImage,
  internalServices,
  spawnExec,
  type Arch,
  type Exec,
} from "../src/sandbox/ecs-image.ts";
import type { ResolvedServices } from "../src/services.ts";
import { resetSecretsForTest } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";

const URI = "123456.dkr.ecr.ap-southeast-2.amazonaws.com/sandpipe/some-repo";
const REGISTRY = "123456.dkr.ecr.ap-southeast-2.amazonaws.com";
const PASSWORD = "topsecret-ecr-password-123";
const ASSETS = fileURLToPath(new URL("../assets/", import.meta.url));

beforeEach(() => {
  setTermLanguage("zh", {});
  // 密码登记是全局只增的：清掉上一个用例的，免得串进别的断言。 / The secret registry is global and grow-only: clear the previous
  // case's so it doesn't bleed into other assertions.
  resetSecretsForTest();
});

// ---- 假 SDK 模块与客户端（类名和生产代码用的真 SDK 一致，按 constructor.name 分派）。 ----
// ---- The fake SDK modules and clients (class names match the real SDK classes; dispatch on constructor.name). ----

class BatchGetImageCommand {
  constructor(public input: { repositoryName?: string; imageIds?: { imageTag?: string }[] }) {}
}
class GetAuthorizationTokenCommand {
  constructor(public input?: { registryIds?: string[] }) {}
}
// ECRClient / 那些用不到的 ECS 命令类只是凑 EcrModule / EcsModule 的形状：测试注入的是假客户端，它们不会被构造。 / ECRClient
// and the unused ECS command classes merely fill out EcrModule / EcsModule's shape: tests inject fake clients, so these never construct.
class UnusedClient {
  constructor(_config: { region?: string }) {}
  async send(_command: never): Promise<never> {
    throw new Error("tests inject fake clients");
  }
}
class UnusedCommand {
  constructor(public input: unknown) {}
}
const ecrSdk = {
  ECRClient: UnusedClient,
  BatchGetImageCommand,
  GetAuthorizationTokenCommand,
};

class DescribeTaskDefinitionCommand {
  constructor(public input: { taskDefinition?: string }) {}
}
class RegisterTaskDefinitionCommand {
  constructor(public input: Record<string, unknown>) {}
}
const ecsSdk = {
  ECSClient: UnusedClient,
  RunTaskCommand: UnusedCommand,
  DescribeTasksCommand: UnusedCommand,
  StopTaskCommand: UnusedCommand,
  ListTasksCommand: UnusedCommand,
  DescribeTaskDefinitionCommand,
  RegisterTaskDefinitionCommand,
};

type Call = { name: string; input: unknown };
type ExecCall = { cmd: string; args: string[]; stdin?: string };

// 记录型假客户端：BatchGetImage 按 hasImage 决定有没有镜像，GetAuthorizationToken 回 base64 的 AWS:<密码>。 / A recording fake
// client: BatchGetImage answers by hasImage, GetAuthorizationToken returns the base64 of AWS:<password>.
function fakeEcr(calls: Call[], hasImage: boolean) {
  return {
    async send(command: object): Promise<unknown> {
      const name = command.constructor.name;
      const input = (command as { input?: unknown }).input;
      calls.push({ name, input });
      if (name === "BatchGetImageCommand") return hasImage ? { images: [{}] } : { images: [] };
      if (name === "GetAuthorizationTokenCommand")
        return { authorizationData: [{ authorizationToken: Buffer.from(`AWS:${PASSWORD}`).toString("base64") }] };
      throw new Error(`unexpected command ${name}`);
    },
  };
}

// 记录型假命令执行器：--version 按 engines 成不成，build 当场读走 -f 文件（可注入失败输出），其余一律成功。 / A recording fake
// runner: --version succeeds per engines, build reads the -f file right away (with an injectable failure output), everything else just succeeds.
function fakeExec(log: ExecCall[], opts: { engines?: string[] } = {}) {
  const engines = opts.engines ?? ["podman"];
  const derivedFiles: string[] = [];
  const exec: Exec = async (cmd, args, callOpts = {}) => {
    log.push({ cmd, args, stdin: callOpts.stdin });
    if (args[0] === "--version") return { code: engines.includes(cmd) ? 0 : 1, out: "" };
    if (args[0] === "build") {
      const f = args[args.indexOf("-f") + 1];
      if (typeof f === "string") derivedFiles.push(readFileSync(f, "utf8"));
      return { code: 0, out: "" };
    }
    return { code: 0, out: "" };
  };
  return { exec, derivedFiles };
}

// 挑某条命令的入参，没调过就报错。 / Picks a command's input; errors when it was never called.
function inputOf<T>(calls: Call[], name: string): T {
  const hit = calls.find((c) => c.name === name);
  if (!hit) throw new Error(`no ${name} call recorded`);
  return hit.input as T;
}

// ensureImage 的常用入参。 / ensureImage's usual inputs.
async function runEnsureImage(exec: Exec, hasImage: boolean, tag = "abc123def4567890") {
  const calls: Call[] = [];
  await ensureImage({
    ecr: fakeEcr(calls, hasImage),
    ecrSdk,
    exec,
    repositoryUri: URI,
    tag,
    derived: derivedContainerfile("FROM node:22\n"),
    contextDir: "/w/repo/.sandcastle",
    arch: "arm64",
    assetsDir: ASSETS,
  });
  return calls;
}

// ---- fargateSize（AC2）：runPolicy.resources 向上取到 Fargate 合法组合。 ----
// ---- fargateSize (AC2): runPolicy.resources rounds up into a legal Fargate combination. ----

describe("fargateSize", () => {
  const rows: [string, { cpus?: number; memoryMb?: number }, { cpu: number; memory: number }][] = [
    ["1.5 vCPU 向上取 2048 档", { cpus: 1.5 }, { cpu: 2048, memory: 4096 }],
    ["1 vCPU + 512 MB：内存在该档向上取 2048", { cpus: 1, memoryMb: 512 }, { cpu: 1024, memory: 2048 }],
    ["都不配默认 2 vCPU / 4096 MB", {}, { cpu: 2048, memory: 4096 }],
    ["0.25 vCPU 档只有 512/1024/2048：1500 取 2048（不是 1536）", { cpus: 0.25, memoryMb: 1500 }, { cpu: 256, memory: 2048 }],
    ["内存超过该档上限时升 CPU 档（decided 评论 4）", { cpus: 1, memoryMb: 16384 }, { cpu: 2048, memory: 16384 }],
    ["0.5 vCPU 档按 1024 步长枚举到 4096", { cpus: 0.5 }, { cpu: 512, memory: 4096 }],
  ];
  for (const [name, resources, expected] of rows) {
    it(name, () => {
      expect(fargateSize(resources.cpus, resources.memoryMb)).toEqual(expected);
    });
  }

  it("CPU 超过 16 vCPU 报错（中文）", () => {
    expect(() => fargateSize(17)).toThrow("16 vCPU");
  });

  it("CPU 超过 16 vCPU 报错（英文）", () => {
    setTermLanguage("en", {});
    try {
      expect(() => fargateSize(17)).toThrow("tops out at 16 vCPU");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("内存超过最大组合 122880 MB 报错", () => {
    expect(() => fargateSize(16, 130000)).toThrow("122880");
  });
});

// ---- 纯函数：派生 Containerfile 与标签。 / Pure functions: the derived Containerfile and the tag. ----

describe("derivedContainerfile / imageTag", () => {
  it("在项目 Containerfile 后追加执行服务的 COPY 和 ENTRYPOINT（去掉尾部空行）", () => {
    expect(derivedContainerfile("FROM node:22\n\n\n")).toBe(
      'FROM node:22\nCOPY --from=sandpipe ecs-exec-server.mjs /opt/sandpipe/ecs-exec-server.mjs\nENTRYPOINT ["node","/opt/sandpipe/ecs-exec-server.mjs"]\n',
    );
  });

  it("标签是 16 位小写 hex，同输入同输出", () => {
    const a = imageTag("FROM a\n", "script", "arm64");
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(imageTag("FROM a\n", "script", "arm64")).toBe(a);
  });

  it("派生内容、脚本内容、架构任一变了标签就变", () => {
    const base = imageTag(derivedContainerfile("FROM node:22\n"), readFileSync(join(ASSETS, "ecs-exec-server.mjs"), "utf8"), "arm64");
    expect(imageTag(derivedContainerfile("FROM node:23\n"), readFileSync(join(ASSETS, "ecs-exec-server.mjs"), "utf8"), "arm64")).not.toBe(base);
    expect(imageTag(derivedContainerfile("FROM node:22\n"), "changed script", "arm64")).not.toBe(base);
    expect(imageTag(derivedContainerfile("FROM node:22\n"), readFileSync(join(ASSETS, "ecs-exec-server.mjs"), "utf8"), "x86_64")).not.toBe(base);
  });

  it("默认 assets 目录里有执行服务脚本", () => {
    expect(existsSync(join(defaultAssetsDir(), "ecs-exec-server.mjs"))).toBe(true);
  });
});

// ---- spawnExec 的契约（引擎探测靠它）。 / spawnExec's contract (engine detection relies on it). ----

describe("spawnExec", () => {
  it("命令不存在按 127 返回带消息，而不是 reject", async () => {
    const r = await spawnExec("no-such-engine-xyz", ["--version"]);
    expect(r.code).toBe(127);
    expect(r.out).toBeTruthy();
  });

  it("stdout 和 stderr 合并进 out", async () => {
    const r = await spawnExec("sh", ["-c", "echo out; echo err 1>&2"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("out");
    expect(r.out).toContain("err");
  });
});

// ---- ensureImage（AC1）。 ----

describe("ensureImage", () => {
  it("ECR 已有这个标签：不碰引擎也不取令牌，只查一次 BatchGetImage", async () => {
    const log: ExecCall[] = [];
    const { exec } = fakeExec(log);
    const calls = await runEnsureImage(exec, true);
    expect(calls.map((c) => c.name)).toEqual(["BatchGetImageCommand"]);
    expect(inputOf<{ repositoryName?: string; imageIds?: { imageTag?: string }[] }>(calls, "BatchGetImageCommand")).toEqual({
      repositoryName: "sandpipe/some-repo",
      imageIds: [{ imageTag: "abc123def4567890" }],
    });
    expect(log).toEqual([]);
  });

  it("ECR 没有标签：podman 探测、login（密码只走 stdin）、build（--platform / --build-context / -f 派生文件 / 上下文）、push 依次执行", async () => {
    const log: ExecCall[] = [];
    const { exec, derivedFiles } = fakeExec(log);
    const calls = await runEnsureImage(exec, false);
    expect(calls.map((c) => c.name)).toEqual(["BatchGetImageCommand", "GetAuthorizationTokenCommand"]);

    expect(log.map((c) => `${c.cmd} ${c.args[0]}`)).toEqual(["podman --version", "podman login", "podman build", "podman push"]);
    const login = log[1];
    expect(login.args).toEqual(["login", "--username", "AWS", "--password-stdin", REGISTRY]);
    // 密码只在 stdin 里，argv 里不能有。 / The password rides only in stdin, never in argv.
    expect(login.stdin).toBe(PASSWORD);
    expect(login.args.join(" ")).not.toContain(PASSWORD);
    const build = log[2];
    expect(build.args[0]).toBe("build");
    expect(build.args).toContain("--platform");
    expect(build.args[build.args.indexOf("--platform") + 1]).toBe("linux/arm64");
    expect(build.args).toContain("--build-context");
    expect(build.args[build.args.indexOf("--build-context") + 1]).toBe(`sandpipe=${ASSETS}`);
    expect(build.args).toContain("-t");
    expect(build.args[build.args.indexOf("-t") + 1]).toBe(`${URI}:abc123def4567890`);
    // -f 指的派生文件内容等于 derivedContainerfile 的结果，构建上下文是项目 Containerfile 所在目录。 / The -f file's content
    // equals derivedContainerfile's result, and the build context is the project Containerfile's directory.
    expect(derivedFiles).toEqual([derivedContainerfile("FROM node:22\n")]);
    expect(build.args.at(-1)).toBe("/w/repo/.sandcastle");
    expect(log[3].args).toEqual(["push", `${URI}:abc123def4567890`]);
  });

  it("podman 不可用时回落 docker", async () => {
    const log: ExecCall[] = [];
    const { exec } = fakeExec(log, { engines: ["docker"] });
    await runEnsureImage(exec, false);
    expect(new Set(log.map((c) => c.cmd))).toEqual(new Set(["podman", "docker"]));
    expect(log.filter((c) => c.cmd === "docker" && c.args[0] !== "--version")).toHaveLength(3);
  });

  it("podman 和 docker 都没有时报错，写明宿主机要装其一（中文）", async () => {
    const log: ExecCall[] = [];
    const { exec } = fakeExec(log, { engines: [] });
    await expect(runEnsureImage(exec, false)).rejects.toThrow("没有 podman 也没有 docker");
  });

  it("podman 和 docker 都没有时报错（英文）", async () => {
    setTermLanguage("en", {});
    try {
      const log: ExecCall[] = [];
      const { exec } = fakeExec(log, { engines: [] });
      await expect(runEnsureImage(exec, false)).rejects.toThrow("neither podman nor docker");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("RepositoryUri 没有 / 时报错带原值与应有形状，且不碰 ECR 与引擎（中文）", async () => {
    const log: ExecCall[] = [];
    const { exec } = fakeExec(log);
    const calls: Call[] = [];
    const err = await ensureImage({
      ecr: fakeEcr(calls, false),
      ecrSdk,
      exec,
      repositoryUri: "no-slash-uri",
      tag: "abc123def4567890",
      derived: derivedContainerfile("FROM node:22\n"),
      contextDir: "/w/repo/.sandcastle",
      arch: "arm64",
      assetsDir: ASSETS,
    }).then(
      () => {
        throw new Error("should have thrown");
      },
      (e: unknown) => String(e),
    );
    expect(err).toContain("no-slash-uri");
    expect(err).toContain("<registry 主机>/<仓库名>");
    // 校验在 BatchGetImage 之前：ECR 与引擎都没被碰。 / The check sits before BatchGetImage: neither ECR nor the engine was touched.
    expect(calls).toEqual([]);
    expect(log).toEqual([]);
  });

  it("RepositoryUri 没有 / 时报错带原值与应有形状（英文）", async () => {
    setTermLanguage("en", {});
    try {
      const log: ExecCall[] = [];
      const { exec } = fakeExec(log);
      const err = await ensureImage({
        ecr: fakeEcr([], false),
        ecrSdk,
        exec,
        repositoryUri: "no-slash-uri",
        tag: "abc123def4567890",
        derived: derivedContainerfile("FROM node:22\n"),
        contextDir: "/w/repo/.sandcastle",
        arch: "arm64",
        assetsDir: ASSETS,
      }).then(
        () => {
          throw new Error("should have thrown");
        },
        (e: unknown) => String(e),
      );
      expect(err).toContain("no-slash-uri");
      expect(err).toContain("<registry host>/<repository name>");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("构建失败的报错带退出码与输出，且先过 redactKnown（输出里的密码换成 ***）", async () => {
    const log: ExecCall[] = [];
    // login 后的 build 失败，输出里被塞了密码（模拟引擎把 stdin 回显进日志）。 / The build after login fails, its output
    // stuffed with the password (simulating the engine echoing its stdin into the log).
    const exec: Exec = async (cmd, args, callOpts = {}) => {
      log.push({ cmd, args, stdin: callOpts.stdin });
      if (args[0] === "build") return { code: 1, out: `build boom, got ${PASSWORD} rejected` };
      return { code: 0, out: "" };
    };
    const err = await runEnsureImage(exec, false).then(
      () => {
        throw new Error("should have thrown");
      },
      (e: unknown) => String(e),
    );
    expect(err).toContain("podman build 失败");
    expect(err).toContain("退出码 1");
    expect(err).toContain("***");
    expect(err).not.toContain(PASSWORD);
    // 失败发生在 push 之前。 / The failure lands before the push.
    expect(log.filter((c) => c.args[0] === "push")).toHaveLength(0);
  });

  it("构建和推送各打一行耗时日志（中文）", async () => {
    const log: ExecCall[] = [];
    const { exec } = fakeExec(log);
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runEnsureImage(exec, false);
      const lines = spy.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.includes("镜像构建完成"))).toHaveLength(1);
      expect(lines.filter((l) => l.includes("镜像推送完成"))).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("构建和推送各打一行耗时日志（英文）", async () => {
    setTermLanguage("en", {});
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const log: ExecCall[] = [];
      const { exec } = fakeExec(log);
      await runEnsureImage(exec, false);
      const lines = spy.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.includes("Image built"))).toHaveLength(1);
      expect(lines.filter((l) => l.includes("Image pushed"))).toHaveLength(1);
    } finally {
      spy.mockRestore();
      setTermLanguage("zh", {});
    }
  });
});

// ---- ensureTaskDefinition（AC2）。 ----

// 两个 describe 共用的服务样本与哈希重算（#544 起 ensureTaskDefinition 用，#557 的改写用例也用）。
// The services sample and the hash recomputation shared by both describes (used by ensureTaskDefinition since #544 and by
// #557's rewrite cases too).
// ---- #544：按 isolation.services 加辅助容器（postgres + redis 都声明，镜像用 resolveServices 的默认值）。 ----
// ---- #544: sidecar containers per isolation.services (both postgres and redis declared, resolveServices's default images). ----
const SVCS: ResolvedServices = {
  postgres: { image: "docker.io/library/postgres:17-alpine", mode: "shared", envKey: "DATABASE_URL" },
  redis: { image: "docker.io/library/redis:7-alpine", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" },
};
// 指南定死的哈希公式（这里独立重算，钉住契约）：按种类排序后的 [{kind, image}] JSON 的 sha256 前 8 位。
// The guide's fixed hash formula (recomputed independently here to pin the contract): the first 8 hex of the sha256 over the kind-sorted [{kind, image}] JSON.
const hashOf = (services: ResolvedServices): string =>
  createHash("sha256")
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

describe("ensureTaskDefinition", () => {
  const TD = {
    repo: "abcdef1234567890",
    image: `${URI}:abc123def4567890`,
    cpu: "2048",
    memory: "4096",
    arch: "arm64" as Arch,
    executionRoleArn: "arn:aws:iam::123456:role/sandpipe-ecs-execution",
    logGroupName: "/aws/ecs/sandpipe-sandbox",
    region: "ap-southeast-2",
  };

  // 建假 ECS 客户端：DescribeTaskDefinition 按 describe 分派（默认族不存在），over 覆盖入参。 / Builds the fake ECS client:
  // DescribeTaskDefinition dispatches per describe (a missing family by default); over patches the inputs.
  function run(
    describe: () => unknown = () => {
      throw Object.assign(new Error("family not found"), { name: "ClientException" });
    },
    over: Partial<typeof TD> & { services?: ResolvedServices } = {},
  ) {
    const calls: Call[] = [];
    const ecs = {
      async send(command: object): Promise<unknown> {
        const name = command.constructor.name;
        const input = (command as { input?: unknown }).input;
        calls.push({ name, input });
        if (name === "DescribeTaskDefinitionCommand") return describe();
        if (name === "RegisterTaskDefinitionCommand") return {};
        throw new Error(`unexpected command ${name}`);
      },
    };
    return { calls, promise: ensureTaskDefinition({ ecs, ecsSdk, ...TD, ...over }) };
  }

  // 按声明的服务展开期望的辅助容器定义（与实现对照的期望值，健康检查 / 日志配置都写全）。 / The expected sidecar
  // definitions for the declared services (the expectation the implementation is checked against, health checks and log config in full).
  const expectedSidecars = (services: ResolvedServices) => {
    const log = (prefix: string) => ({
      logDriver: "awslogs",
      options: { "awslogs-group": TD.logGroupName, "awslogs-region": TD.region, "awslogs-stream-prefix": prefix },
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
              logConfiguration: log("postgres"),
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
              logConfiguration: log("redis"),
            },
          ]
        : []),
    ];
  };
  const expectedDependsOn = (services: ResolvedServices) =>
    expectedSidecars(services).map((s) => ({ containerName: s.name, condition: "HEALTHY" }));

  const registered = () => ({
    taskDefinition: {
      containerDefinitions: [{ name: "sandbox", image: TD.image }],
      cpu: TD.cpu,
      memory: TD.memory,
      runtimePlatform: { cpuArchitecture: "ARM64" },
    },
  });

  it("族里最新版本四样都对上时复用：不调 RegisterTaskDefinition，返回族名和容器名", async () => {
    const { calls, promise } = run(registered);
    expect(await promise).toEqual({ taskDefinition: "sandpipe-abcdef12", containerName: "sandbox" });
    expect(calls.map((c) => c.name)).toEqual(["DescribeTaskDefinitionCommand"]);
    expect(inputOf<{ taskDefinition?: string }>(calls, "DescribeTaskDefinitionCommand")).toEqual({ taskDefinition: "sandpipe-abcdef12" });
  });

  it.each([
    ["镜像不同", { containerDefinitions: [{ name: "sandbox", image: `${URI}:other` }] }],
    ["cpu 不同", { cpu: "1024" }],
    ["内存不同", { memory: "8192" }],
    ["架构不同", { runtimePlatform: { cpuArchitecture: "X86_64" } }],
  ])("%s 时重新注册", async (_name, patch) => {
    const base = registered().taskDefinition;
    const { calls, promise } = run(() => ({ taskDefinition: { ...base, ...patch } }));
    expect(await promise).toEqual({ taskDefinition: "sandpipe-abcdef12", containerName: "sandbox" });
    expect(calls.map((c) => c.name)).toEqual(["DescribeTaskDefinitionCommand", "RegisterTaskDefinitionCommand"]);
  });

  it("族不存在（ClientException 当作没有）时注册，入参形状齐全", async () => {
    const { calls, promise } = run();
    expect(await promise).toEqual({ taskDefinition: "sandpipe-abcdef12", containerName: "sandbox" });
    expect(inputOf<Record<string, unknown>>(calls, "RegisterTaskDefinitionCommand")).toEqual({
      family: "sandpipe-abcdef12",
      requiresCompatibilities: ["FARGATE"],
      networkMode: "awsvpc",
      cpu: "2048",
      memory: "4096",
      executionRoleArn: TD.executionRoleArn,
      runtimePlatform: { cpuArchitecture: "ARM64", operatingSystemFamily: "LINUX" },
      containerDefinitions: [
        {
          name: "sandbox",
          image: TD.image,
          essential: true,
          portMappings: [{ containerPort: 7000 }],
          logConfiguration: {
            logDriver: "awslogs",
            options: { "awslogs-group": TD.logGroupName, "awslogs-region": TD.region, "awslogs-stream-prefix": "sandpipe" },
          },
        },
      ],
    });
  });

  it("架构 x86_64 时注册成 X86_64（--platform 对应 linux/amd64 由 ensureImage 管两端一致）", async () => {
    const { calls, promise } = run(undefined, { arch: "x86_64" });
    expect(await promise).toEqual({ taskDefinition: "sandpipe-abcdef12", containerName: "sandbox" });
    expect(inputOf<Record<string, unknown>>(calls, "RegisterTaskDefinitionCommand")).toMatchObject({
      runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
    });
  });

  it("DescribeTaskDefinition 的其他错误照抛（不当族不存在）", async () => {
    const { promise } = run(() => {
      throw new Error("AccessDeniedException");
    });
    await expect(promise).rejects.toThrow("AccessDeniedException");
  });

  // ---- #544：声明了服务时族名带服务哈希、注册辅助容器并给主容器 dependsOn。 ----
  // ---- #544: with services declared the family carries the services hash, sidecars register and the main container gets dependsOn. ----

  it("带 postgres + redis 时族名带 8 位服务哈希，辅助容器形状齐全、主容器 dependsOn 各项 HEALTHY（#544）", async () => {
    const { calls, promise } = run(undefined, { services: SVCS });
    expect(await promise).toEqual({ taskDefinition: `sandpipe-abcdef12-${hashOf(SVCS)}`, containerName: "sandbox" });
    const input = inputOf<Record<string, unknown>>(calls, "RegisterTaskDefinitionCommand");
    expect(input.family).toBe(`sandpipe-abcdef12-${hashOf(SVCS)}`);
    expect(input.containerDefinitions).toEqual([
      {
        name: "sandbox",
        image: TD.image,
        essential: true,
        portMappings: [{ containerPort: 7000 }],
        logConfiguration: {
          logDriver: "awslogs",
          options: { "awslogs-group": TD.logGroupName, "awslogs-region": TD.region, "awslogs-stream-prefix": "sandpipe" },
        },
        dependsOn: expectedDependsOn(SVCS),
      },
      ...expectedSidecars(SVCS),
    ]);
  });

  it("防调参越界：辅助容器健康检查各项落在 ECS 允许范围内（retries 1–10、interval 5–300、timeout 2–120、startPeriod 0–300），否则 RegisterTaskDefinition 直接拒绝（#544）", async () => {
    const { calls, promise } = run(undefined, { services: SVCS });
    await promise;
    const sidecars = (inputOf<Record<string, unknown>>(calls, "RegisterTaskDefinitionCommand").containerDefinitions as Record<
      string,
      unknown
    >[]).filter((c) => c.name !== "sandbox");
    expect(sidecars.map((c) => c.name)).toEqual(["postgres", "redis"]);
    for (const c of sidecars) {
      const hc = c.healthCheck as { retries: number; interval: number; timeout: number; startPeriod: number };
      expect(hc.retries, `${c.name} retries`).toBeGreaterThanOrEqual(1);
      expect(hc.retries, `${c.name} retries`).toBeLessThanOrEqual(10);
      expect(hc.interval, `${c.name} interval`).toBeGreaterThanOrEqual(5);
      expect(hc.interval, `${c.name} interval`).toBeLessThanOrEqual(300);
      expect(hc.timeout, `${c.name} timeout`).toBeGreaterThanOrEqual(2);
      expect(hc.timeout, `${c.name} timeout`).toBeLessThanOrEqual(120);
      expect(hc.startPeriod, `${c.name} startPeriod`).toBeGreaterThanOrEqual(0);
      expect(hc.startPeriod, `${c.name} startPeriod`).toBeLessThanOrEqual(300);
    }
  });

  it("只声明 redis 时哈希只算 redis，族名和辅助容器都跟着变（#544）", async () => {
    const onlyRedis: ResolvedServices = { redis: SVCS.redis };
    expect(hashOf(onlyRedis)).not.toBe(hashOf(SVCS));
    const { calls, promise } = run(undefined, { services: onlyRedis });
    expect(await promise).toEqual({ taskDefinition: `sandpipe-abcdef12-${hashOf(onlyRedis)}`, containerName: "sandbox" });
    const input = inputOf<Record<string, unknown>>(calls, "RegisterTaskDefinitionCommand");
    expect(input.family).toBe(`sandpipe-abcdef12-${hashOf(onlyRedis)}`);
    expect(input.containerDefinitions).toHaveLength(2);
    expect((input.containerDefinitions as Record<string, unknown>[]).at(-1)).toEqual(expectedSidecars(onlyRedis)[0]);
  });

  it("服务镜像变了哈希就变：族名不同（#544）", async () => {
    const changed: ResolvedServices = { ...SVCS, postgres: { ...SVCS.postgres!, image: "docker.io/library/postgres:16-alpine" } };
    expect(hashOf(changed)).not.toBe(hashOf(SVCS));
    const { calls, promise } = run(undefined, { services: changed });
    await promise;
    expect(inputOf<{ family?: string }>(calls, "RegisterTaskDefinitionCommand").family).toBe(`sandpipe-abcdef12-${hashOf(changed)}`);
  });

  it("services: {}（没声明服务）时族名和注册入参与不带服务逐字一致（#544）", async () => {
    const bare = run();
    await bare.promise;
    const empty = run(undefined, { services: {} });
    await empty.promise;
    expect(inputOf<Record<string, unknown>>(empty.calls, "RegisterTaskDefinitionCommand")).toEqual(
      inputOf<Record<string, unknown>>(bare.calls, "RegisterTaskDefinitionCommand"),
    );
  });

  // 有服务时的复用比对（#544）：四样之外还要每个辅助容器的 name + image 和主容器的 dependsOn（HEALTHY）都对上。
  // The reuse comparison with services (#544): beyond the four, every sidecar's name + image and the main container's dependsOn (HEALTHY) must match.
  const registeredWithSidecars = (
    mutate?: (td: { containerDefinitions: Record<string, unknown>[]; cpu: string; memory: string; runtimePlatform: { cpuArchitecture: string } }) => void,
  ) => {
    const td = {
      containerDefinitions: [{ name: "sandbox", image: TD.image, dependsOn: expectedDependsOn(SVCS) }, ...expectedSidecars(SVCS)] as Record<string, unknown>[],
      cpu: TD.cpu,
      memory: TD.memory,
      runtimePlatform: { cpuArchitecture: "ARM64" },
    };
    mutate?.(td);
    return { taskDefinition: td };
  };

  it("有服务时四样 + 每个辅助容器 name/image + 主容器 dependsOn（HEALTHY）都对上就复用：不重新注册（#544）", async () => {
    const { calls, promise } = run(() => registeredWithSidecars(), { services: SVCS });
    expect(await promise).toEqual({ taskDefinition: `sandpipe-abcdef12-${hashOf(SVCS)}`, containerName: "sandbox" });
    expect(calls.map((c) => c.name)).toEqual(["DescribeTaskDefinitionCommand"]);
  });

  it.each([
    [
      "辅助容器的镜像不同",
      (td: { containerDefinitions: Record<string, unknown>[] }) => {
        td.containerDefinitions[1] = { ...td.containerDefinitions[1]!, image: "docker.io/library/postgres:16-alpine" };
      },
    ],
    [
      "主容器缺 dependsOn",
      (td: { containerDefinitions: Record<string, unknown>[] }) => {
        td.containerDefinitions[0] = { name: "sandbox", image: TD.image };
      },
    ],
    [
      "少了 redis 辅助容器",
      (td: { containerDefinitions: Record<string, unknown>[] }) => {
        td.containerDefinitions = [td.containerDefinitions[0]!];
      },
    ],
    [
      "dependsOn 条件不是 HEALTHY",
      (td: { containerDefinitions: Record<string, unknown>[] }) => {
        td.containerDefinitions[0] = { ...td.containerDefinitions[0]!, dependsOn: [{ containerName: "postgres", condition: "START" }, ...expectedDependsOn(SVCS).slice(1)] };
      },
    ],
  ])("有服务时%s时重新注册（#544）", async (_name, mutate) => {
    const { calls, promise } = run(() => registeredWithSidecars(mutate), { services: SVCS });
    expect(await promise).toEqual({ taskDefinition: `sandpipe-abcdef12-${hashOf(SVCS)}`, containerName: "sandbox" });
    expect(calls.map((c) => c.name)).toEqual(["DescribeTaskDefinitionCommand", "RegisterTaskDefinitionCommand"]);
  });
});

// ---- #557（E3b-3）：internal 模式下服务镜像改写到栈 ECR 的 pull-through cache 前缀。 ----
// ---- #557 (E3b-3): under internal mode the service images rewrite into the stack ECR's pull-through-cache prefix. ----
describe("internalServiceImage / internalServices", () => {
  const PTC = `${REGISTRY}/ecr-public/docker/library`;

  // 官方镜像的各种写法都改写：去 docker.io 系前缀与 library/、无 tag 补 latest、digest 原样保留。
  // Every official-image spelling rewrites: the docker.io-family prefixes and library/ drop, a missing tag gains latest, the digest rides along.
  it.each([
    ["postgres:16", `${PTC}/postgres:16`],
    ["postgres", `${PTC}/postgres:latest`],
    ["library/postgres", `${PTC}/postgres:latest`],
    ["docker.io/library/redis:7-alpine", `${PTC}/redis:7-alpine`],
    ["docker.io/postgres:17-alpine", `${PTC}/postgres:17-alpine`],
    ["index.docker.io/library/postgres:16", `${PTC}/postgres:16`],
    ["registry-1.docker.io/library/redis:7", `${PTC}/redis:7`],
    ["postgres@sha256:abc123", `${PTC}/postgres@sha256:abc123`],
    ["docker.io/library/postgres:16@sha256:abc123", `${PTC}/postgres:16@sha256:abc123`],
  ])("官方镜像 %s 改写成 %s（#557）", (image, expected) => {
    expect(internalServiceImage(image, REGISTRY)).toBe(expected);
  });

  it.each([
    [`${REGISTRY}/sandpipe/some-repo:abc123`, "自动构建的栈镜像"],
    [`${REGISTRY}/ecr-public/docker/library/postgres:17-alpine`, "已改写过的缓存镜像"],
    ["123456.dkr.ecr.us-east-1.amazonaws.com/team/pg:16", "别的区域的 ECR"],
  ])("ECR 地址 %s 原样放行（%s，#557）", (image) => {
    expect(internalServiceImage(image, REGISTRY)).toBe(image);
  });

  it.each([
    ["bitnami/redis:7"],
    ["docker.io/bitnami/redis:7"],
    ["ghcr.io/owner/image:1"],
    ["public.ecr.aws/docker/library/postgres:17"],
    ["quay.io/some/app:2"],
  ])("%s 不是官方镜像也不是 ECR：报错并给推送示例（#557）", (image) => {
    expect(() => internalServiceImage(image, REGISTRY)).toThrow("docker push");
    expect(() => internalServiceImage(image, REGISTRY)).toThrow(image);
  });

  it("报错文案（中文）含 pull / tag / push 三条示例和改填位置（#557）", () => {
    setTermLanguage("zh", {});
    const message = (() => {
      try {
        internalServiceImage("bitnami/redis:7", REGISTRY);
      } catch (e) {
        return String(e);
      }
      return "";
    })();
    expect(message).toContain(`docker pull bitnami/redis:7`);
    expect(message).toContain(`docker tag bitnami/redis:7 ${REGISTRY}/bitnami/redis:7`);
    expect(message).toContain(`docker push ${REGISTRY}/bitnami/redis:7`);
    expect(message).toContain("isolation.services");
  });

  it("英文文案：报错给英文提示（#557）", () => {
    setTermLanguage("en", {});
    try {
      expect(() => internalServiceImage("ghcr.io/x/y:1", REGISTRY)).toThrow("Push it to ECR first");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("internalServices 只改镜像、其他字段不动，没声明的键不出现（#557）", () => {
    const rewritten = internalServices(SVCS, REGISTRY);
    expect(rewritten).toEqual({
      postgres: { image: `${PTC}/postgres:17-alpine`, mode: "shared", envKey: "DATABASE_URL" },
      redis: { image: `${PTC}/redis:7-alpine`, mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" },
    });
    expect(internalServices({}, REGISTRY)).toEqual({});
  });

  it("改写后 servicesHash8 变：internal 的族名与 default 不同；改写幂等（#557）", () => {
    expect(hashOf(internalServices(SVCS, REGISTRY))).not.toBe(hashOf(SVCS));
    // 改写结果是 ECR 地址、再次改写原样放行，所以幂等——同一个 services 不会因为走两遍而换族名。
    // The rewritten images are already ECR addresses that pass through unchanged, so the rewrite is idempotent — the same
    // services never change family by going through it twice.
    const once = internalServices(SVCS, REGISTRY);
    expect(internalServices(once, REGISTRY)).toEqual(once);
  });
});
