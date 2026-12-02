import { createServer, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import { checkServices, containerStorePath, DEFAULT_MIN_FREE_GB, diskProblems, machineAwareStatfs, preflightProblems, probeTcp, servicesProblem, type DiskResult } from "../src/preflight.ts";
import { setTermLanguage } from "../src/term.ts";

const listen = () =>
  new Promise<{ server: Server; port: number }>((done) => {
    const server = createServer((s) => s.end());
    server.listen(0, "127.0.0.1", () => done({ server, port: (server.address() as { port: number }).port }));
  });
const close = (s: Server) => new Promise<void>((done) => s.close(() => done()));

/** execFileSync 风格的 gh 报错（照 test/schedule-quota.test.ts 的构造）：message 以 Command failed: 开头、限流原文在 stderr。 / An execFileSync-style gh error (built like test/schedule-quota.test.ts): the message starts with "Command failed:" and the rate-limit text sits in stderr. */
function ghLimitError(): Error & { stderr: string } {
  const e = new Error("Command failed: gh repo view --json nameWithOwner,viewerPermission -q '.nameWithOwner + \" \" + .viewerPermission'") as Error & { stderr: string };
  e.stderr = "GraphQL: API rate limit already exceeded for user ID 1.";
  return e;
}

describe("probeTcp", () => {
  it("连得上返回 null", async () => {
    const { server, port } = await listen();
    try {
      expect(await probeTcp("127.0.0.1", port)).toBeNull();
    } finally {
      await close(server);
    }
  });

  it("server 关掉后再连同一个端口：返回错误文本", async () => {
    const { server, port } = await listen();
    await close(server);
    expect(await probeTcp("127.0.0.1", port)).toMatch(/ECONNREFUSED/);
  });

  it("localhost 连不上（::1 和 127.0.0.1 都拒绝，Node 抛 AggregateError）：错误文本不为空", async () => {
    const { server, port } = await listen();
    await close(server);
    expect(await probeTcp("localhost", port)).toMatch(/ECONNREFUSED/);
  });
});

describe("checkServices", () => {
  it("只返回连不上的服务，带 host:port 和错误", async () => {
    const seen: string[] = [];
    const failed = await checkServices(
      [
        { name: "db", host: "localhost", port: 5432 },
        { name: "redis", host: "127.0.0.1", port: 6379 },
      ],
      async (host, port) => {
        seen.push(`${host}:${port}`);
        return port === 6379 ? "connect ECONNREFUSED" : null;
      },
    );
    expect(seen).toEqual(["localhost:5432", "127.0.0.1:6379"]);
    expect(failed).toEqual([{ name: "redis", addr: "127.0.0.1:6379", error: "connect ECONNREFUSED" }]);
  });

  it("没有声明服务：空数组", async () => {
    expect(await checkServices([], async () => "never")).toEqual([]);
  });
});

describe("servicesProblem（sandpipe run 启动时的报错）", () => {
  const services = [
    { name: "postgres", host: "localhost", port: 5432 },
    { name: "redis", host: "127.0.0.1", port: 6379 },
    { name: "mongo", host: "localhost", port: 27017 },
  ];
  const down = (...ports: number[]) => async (_host: string, port: number) => (ports.includes(port) ? "connect ECONNREFUSED" : null);

  it("都连得上 / 没声明：null（照常启动）", async () => {
    expect(await servicesProblem(services, down())).toBeNull();
    expect(await servicesProblem([], down(5432))).toBeNull();
  });

  it("中文：列出每一个连不上的服务（名字、host:port、错误），提示先把服务起来", async () => {
    setTermLanguage("zh", {});
    expect(await servicesProblem(services, down(5432, 27017))).toBe(
      "门槛依赖的服务连不上：postgres（localhost:5432）：connect ECONNREFUSED；mongo（localhost:27017）：connect ECONNREFUSED。先把服务起来，然后重试（sandpipe doctor 可以检查）",
    );
  });

  it("英文", async () => {
    setTermLanguage("en", {});
    try {
      expect(await servicesProblem(services, down(6379))).toBe(
        "Services the gate depends on are unreachable: redis (127.0.0.1:6379): connect ECONNREFUSED. Start them first, then retry (sandpipe doctor can check)",
      );
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

const GB = 1024 ** 3;

/** 按路径返回剩余字节数的假 statfs（bsize 固定 4096）；值是 Error 就抛，路径不在表里抛 ENOENT。 */
const fakeStatfs = (free: Record<string, number | Error>) =>
  (path: string): { bavail: number; bsize: number } => {
    const v = free[path];
    if (v === undefined) throw new Error(`ENOENT: no such file or directory, statfs '${path}'`);
    if (v instanceof Error) throw v;
    return { bavail: v / 4096, bsize: 4096 };
  };

describe("diskProblems（磁盘剩余空间）", () => {
  it("每个路径一项：够 / 不够 / 量不到，剩余空间是 bavail * bsize", () => {
    const results = diskProblems(["/a", "/b", "/c"], 5 * GB, fakeStatfs({ "/a": 6 * GB, "/b": 4 * GB, "/c": new Error("boom") }));
    expect(results).toEqual([
      { path: "/a", status: "enough", freeBytes: 6 * GB },
      { path: "/b", status: "low", freeBytes: 4 * GB },
      { path: "/c", status: "unknown", error: "boom" },
    ]);
  });

  it("量不到时带上 statfs 错误的那一句", () => {
    const [r] = diskProblems(["/gone"], 5 * GB, fakeStatfs({}));
    expect(r).toEqual({ path: "/gone", status: "unknown", error: expect.stringContaining("ENOENT") });
  });

  it("bavail / bsize 是 bigint 也算得出；剩余正好等于阈值算够", () => {
    const [r] = diskProblems(["/a"], 5 * GB, () => ({ bavail: BigInt((5 * GB) / 4096), bsize: 4096n }));
    expect(r).toEqual({ path: "/a", status: "enough", freeBytes: 5 * GB });
  });

  it("默认阈值是 5 GB", () => {
    expect(DEFAULT_MIN_FREE_GB).toBe(5);
  });
});

describe("preflightProblems（run 每轮的预检）", () => {
  // 依赖全部注入；不传的那项用「通过」的默认值（checkAccess 不抛、凭据齐全、没有要量的路径）
  const deps = (over: { checkAccess?: () => string; missingCredentials?: () => string[]; disk?: () => DiskResult[] } = {}) => ({
    checkAccess: (): string => "gh logged in",
    missingCredentials: () => [],
    disk: (): DiskResult[] => [],
    ...over,
  });

  it("全部通过（登录有效、凭据齐全、磁盘够或量不到）：空数组", () => {
    expect(
      preflightProblems(
        deps({ disk: () => [{ path: "/a", status: "enough", freeBytes: 6 * GB }, { path: "/b", status: "unknown", error: "boom" }] }),
      ),
    ).toEqual([]);
  });

  it("checkAccess 抛错：一条，原因带错误文本，处理方法提 gh auth", () => {
    const problems = preflightProblems(deps({ checkAccess: (): string => { throw new Error("gh 没登录（先 gh auth login）：not logged in"); } }));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reason).toBe("平台访问检查没过：gh 没登录（先 gh auth login）：not logged in");
    expect(problems[0]!.fix).toContain("gh auth login");
    expect(problems[0]!.fix).toContain("gh auth refresh");
  });

  it("checkAccess 抛限流错误（already exceeded）：一条 quota，原因写 GitHub 限流和命中的那一行，处理方法不提 gh auth login（#488）", () => {
    const problems = preflightProblems(deps({ checkAccess: (): string => { throw ghLimitError(); } }));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.quota).toBe(true);
    expect(problems[0]!.reason).toBe("GitHub 限流：GraphQL: API rate limit already exceeded for user ID 1.");
    expect(problems[0]!.fix).toBe("等限流恢复，不用重新登录");
    expect(problems[0]!.reason + problems[0]!.fix).not.toContain("gh auth login");
  });

  it("checkAccess 的错误带「先 gh auth login」前缀、限流原文在 stderr：原因只放命中的那一行，不带前缀（#488）", () => {
    const e = new Error("gh 没登录（先 gh auth login）：Command failed: gh auth status --active") as Error & { stderr: string };
    e.stderr = "GraphQL: API rate limit already exceeded for user ID 1.";
    const problems = preflightProblems(deps({ checkAccess: (): string => { throw e; } }));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.quota).toBe(true);
    expect(problems[0]!.reason).toBe("GitHub 限流：GraphQL: API rate limit already exceeded for user ID 1.");
    expect(problems[0]!.reason + problems[0]!.fix).not.toContain("gh auth login");
  });

  it("英文文案：限流时原因是 GitHub rate limit 加命中的那一行、处理方法不提 gh auth login（#488）", () => {
    setTermLanguage("en", {});
    try {
      const problems = preflightProblems(deps({ checkAccess: (): string => { throw ghLimitError(); } }));
      expect(problems).toHaveLength(1);
      expect(problems[0]!.quota).toBe(true);
      expect(problems[0]!.reason).toBe("GitHub rate limit: GraphQL: API rate limit already exceeded for user ID 1.");
      expect(problems[0]!.fix).toBe("Wait for the rate limit to clear; no need to log in again");
      expect(problems[0]!.reason + problems[0]!.fix).not.toContain("gh auth login");
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("缺 Claude 凭据：一条，原因带变量名（不带值），处理方法提 claude setup-token 和 .sandcastle/.env", () => {
    const problems = preflightProblems(deps({ missingCredentials: () => ["CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY"] }));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reason).toBe("Claude 档案的凭据缺失：CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY 都没有值");
    expect(problems[0]!.fix).toContain("claude setup-token");
    expect(problems[0]!.fix).toContain(".sandcastle/.env");
  });

  it("磁盘不够：一条，原因带路径和剩余 GB（按 1024^3 换算），处理方法给清理命令", () => {
    const problems = preflightProblems(deps({ disk: () => [{ path: "/var/lib/containers", status: "low", freeBytes: 4 * GB }] }));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.reason).toBe("/var/lib/containers 剩余 4.0 GB，少于 preflight.minFreeGb 的阈值");
    expect(problems[0]!.fix).toContain("podman image prune");
    expect(problems[0]!.fix).toContain("git worktree prune");
  });

  it("磁盘量不到（unknown）：不算问题（量不到只在启动时警告一次）", () => {
    expect(preflightProblems(deps({ disk: () => [{ path: "/vm", status: "unknown", error: "ENOENT" }] }))).toEqual([]);
  });

  it("英文文案：三项都失败时按 平台 → 凭据 → 磁盘 的顺序各一条", () => {
    setTermLanguage("en", {});
    try {
      const problems = preflightProblems(
        deps({
          checkAccess: (): string => { throw new Error("gh isn't logged in"); },
          missingCredentials: () => ["CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY"],
          disk: () => [{ path: "/work", status: "low", freeBytes: 4 * GB }],
        }),
      );
      expect(problems.map((p) => p.reason)).toEqual([
        "Forge access check failed: gh isn't logged in",
        "Claude profiles' credentials are missing: none of CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY has a value",
        "/work: 4.0 GB free, below the preflight.minFreeGb threshold",
      ]);
      expect(problems.every((p) => p.fix.length > 0)).toBe(true);
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("containerStorePath（podman 的 GraphRoot）", () => {
  it("podman info 给出路径：记下命令、去掉首尾空白返回", () => {
    const seen: string[][] = [];
    const path = containerStorePath((cmd, args, _timeout?) => (seen.push([cmd, ...args]), { ok: true, out: "/var/lib/containers/storage\n" }));
    expect(path).toBe("/var/lib/containers/storage");
    expect(seen).toEqual([["podman", "info", "--format", "{{.Store.GraphRoot}}"]]);
  });

  it("podman info 失败或输出为空：null", () => {
    expect(containerStorePath(() => ({ ok: false, out: "Cannot connect to Podman" }))).toBeNull();
    expect(containerStorePath(() => ({ ok: true, out: "  \n" }))).toBeNull();
  });
});

describe("machineAwareStatfs (#381)", () => {
  const enoent = () => { throw new Error("ENOENT: no such file or directory, statfs '/var/lib/containers/storage'"); };
  const df = "Filesystem     1024-blocks     Used Available Capacity Mounted on\n/dev/vda4         96581836 24005332  72576504      25% /var\n";
  it("宿主机量得到就用宿主机的 / uses the host's result when it can measure", () => {
    const s = machineAwareStatfs(() => { throw new Error("should not run"); }, () => ({ bavail: 10, bsize: 4096 }), "darwin");
    expect(s("/x")).toEqual({ bavail: 10, bsize: 4096 });
  });
  it("macOS 上量不到就进 podman machine 里量 / on macOS falls back to the podman machine", () => {
    const calls: string[][] = [];
    const s = machineAwareStatfs((_c, args) => { calls.push(args); return { ok: true, out: df }; }, enoent, "darwin");
    expect(s("/var/lib/containers/storage")).toEqual({ bavail: 72576504, bsize: 1024 });
    expect(calls[0]).toEqual(["machine", "ssh", "df", "-Pk", "/var/lib/containers/storage"]);
  });
  it("Linux 上或虚拟机里也量不到就抛宿主机的错 / throws the host's error on Linux or when the VM fails too", () => {
    expect(() => machineAwareStatfs(() => ({ ok: true, out: df }), enoent, "linux")("/p")).toThrow(/ENOENT/);
    expect(() => machineAwareStatfs(() => ({ ok: false, out: "" }), enoent, "darwin")("/p")).toThrow(/ENOENT/);
  });
});
