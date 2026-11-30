// 共享服务容器（S07b、#210 之二、ADR 0011）：网络选择、容器名 / label / run 参数的纯函数，以及 ensureServices 的编排
//（建网络、先删后建容器、就绪轮询、经 stdin 的管理员初始化、每进程一次）。podman / execStdin / sleep 全部注入，不真跑 podman。
//
// Shared service containers (S07b, part of #210, ADR 0011): pure functions for network choice, container name / labels / run arguments,
// and the ensureServices orchestration (create the network, remove-then-run the containers, readiness polling, admin init via stdin,
// once per process). podman / execStdin / sleep are all injected; no real podman runs.
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { beforeEach, describe, expect, it } from "vitest";
import { egressNames } from "../src/sandbox/network.ts";
import { createTenants, dropTenants, ensureServices, listServiceContainers, repoHash6, resetServicesForTest, serviceContainerName, serviceLabels, serviceNetwork, serviceRunArgs, staleServiceContainers, type ExecStdin, type RunningServices, type ServiceContainer, type Tenant } from "../src/sandbox/services.ts";
import { pgDropSql, pgInitSql, pgTenantSql, redisDropAcl, redisInitAcl, redisTenantAcl, tenantName, type ResolvedServices } from "../src/services.ts";
import { redactKnown } from "../src/redact.ts";
import type { Run } from "../src/lifecycle.ts";
import { setTermLanguage } from "../src/term.ts";
import type { TryResult } from "../src/shell.ts";

const REPO = "/home/x/sandcastle";

describe("serviceNetwork / serviceContainerName / serviceLabels", () => {
  it("default 接项目自建 sandpipe-svc-<hash10>，internal 接 egress 的 internal 网络", () => {
    expect(serviceNetwork(REPO, "default")).toBe(`sandpipe-svc-${createHash("sha256").update(REPO).digest("hex").slice(0, 10)}`);
    expect(serviceNetwork(REPO, "internal")).toBe(egressNames(REPO).network);
    expect(serviceNetwork(REPO, "default")).not.toBe(serviceNetwork("/home/x/other", "default"));
  });

  it("容器名是 sandpipe-svc-<仓库哈希6>-<kind>-<pid>，label 打仓库、属主和服务三项", () => {
    const hash6 = createHash("sha256").update(REPO).digest("hex").slice(0, 6);
    expect(serviceContainerName(hash6, "postgres", 1234)).toBe(`sandpipe-svc-${hash6}-postgres-1234`);
    expect(serviceLabels(hash6, "redis", 1234)).toEqual({
      "sandpipe.repo": hash6,
      "sandpipe.owner": `1234@${hostname()}`,
      "sandpipe.service": "redis",
    });
  });
});

describe("serviceRunArgs", () => {
  const hash6 = createHash("sha256").update(REPO).digest("hex").slice(0, 6);
  const labels = serviceLabels(hash6, "postgres", 1234);

  it("postgres：-d、--name、--network、--network-alias、三个 label、-e POSTGRES_PASSWORD，镜像在最后", () => {
    const args = serviceRunArgs({ name: "c1", kind: "postgres", image: "postgres:17-alpine", network: "net1", labels, env: { POSTGRES_PASSWORD: "pw" } });
    expect(args.slice(0, 7)).toEqual(["run", "-d", "--name", "c1", "--network", "net1", "--network-alias"]);
    expect(args[7]).toBe("postgres");
    expect(args).toEqual([
      "run", "-d", "--name", "c1", "--network", "net1", "--network-alias", "postgres",
      "--label", `sandpipe.repo=${hash6}`, "--label", `sandpipe.owner=1234@${hostname()}`, "--label", "sandpipe.service=postgres",
      "-e", "POSTGRES_PASSWORD=pw", "postgres:17-alpine",
    ]);
  });

  it("redis：命令是 redis-server --save \"\" --appendonly no，没有 -e", () => {
    const args = serviceRunArgs({ name: "c2", kind: "redis", image: "redis:7-alpine", network: "net1", labels: serviceLabels(hash6, "redis", 1234), env: {} });
    expect(args.slice(-6)).toEqual(["redis:7-alpine", "redis-server", "--save", "", "--appendonly", "no"]);
    expect(args).not.toContain("-e");
  });
});

describe("ensureServices", () => {
  beforeEach(() => resetServicesForTest());
  setTermLanguage("zh");

  const BOTH: ResolvedServices = {
    postgres: { image: "postgres:17-alpine", mode: "shared", envKey: "DATABASE_URL" },
    redis: { image: "redis:7-alpine", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" },
  };
  const hash6 = createHash("sha256").update(REPO).digest("hex").slice(0, 6);
  const pgName = `sandpipe-svc-${hash6}-postgres-${process.pid}`;
  const rdName = `sandpipe-svc-${hash6}-redis-${process.pid}`;

  // 假 podman：记下参数、按命令给输出；network exists 抛错模拟不存在，redis 的 ping 回 PONG。
  // Fake podman: records arguments and answers per command; network exists throws to simulate absence, redis ping answers PONG.
  const rig = () => {
    const calls: string[][] = [];
    const events: string[] = [];
    const execCalls: { container: string; argv: string[]; input: string }[] = [];
    const podman = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === "network" && args[1] === "exists") throw new Error("missing");
      if (args[0] === "run") {
        events.push(`run ${args[3]}`);
        return "cid";
      }
      if (args[0] === "exec") {
        events.push(`poll ${args[1]} ${args[2]}`);
        if (args[2] === "redis-cli") return "PONG\n";
        return "";
      }
      if (args[0] === "logs") return "BOOT FAIL: bad config line1\nline2\n";
      return "";
    };
    const exec = async (container: string, argv: string[], input: string) => {
      execCalls.push({ container, argv, input });
      events.push(`init ${container} ${argv[0]}`);
      return "";
    };
    return { calls, events, execCalls, podman, exec, sleep: async () => {} };
  };

  it("default：建项目自建网络（不带 --internal），容器名 / --network-alias / 三个 label 都打上，先 rm -f 再 run", async () => {
    const r = rig();
    const rs = await ensureServices(r.podman, { hostRepoPath: REPO, services: BOTH, networkMode: "default", exec: r.exec, sleep: r.sleep, onCreated: (n) => r.events.push(`created ${n}`) });
    expect(rs.network).toBe(serviceNetwork(REPO, "default"));
    expect(Object.keys(rs.containers).sort()).toEqual(["postgres", "redis"]);
    expect(rs.containers.postgres).toMatchObject({ name: pgName, host: "postgres" });
    expect(rs.containers.redis).toMatchObject({ name: rdName, host: "redis" });
    expect(r.calls).toContainEqual(["network", "create", serviceNetwork(REPO, "default")]);
    const pgRun = r.calls.find((c) => c[0] === "run" && c.includes("postgres:17-alpine"))!;
    expect(pgRun.join(" ")).toContain(`--network ${rs.network} --network-alias postgres`);
    expect(pgRun).toContain(`sandpipe.repo=${hash6}`);
    expect(pgRun).toContain(`sandpipe.owner=${process.pid}@${hostname()}`);
    expect(pgRun).toContain("sandpipe.service=postgres");
    expect(r.calls.findIndex((c) => c[0] === "rm" && c[2] === pgName)).toBeLessThan(r.calls.findIndex((c) => c[0] === "run" && c.includes(pgName)));
  });

  it("internal：容器接 egress 的 internal 网络，网络缺了建 --internal 的", async () => {
    const r = rig();
    const rs = await ensureServices(r.podman, { hostRepoPath: REPO, services: { redis: BOTH.redis! }, networkMode: "internal", exec: r.exec, sleep: r.sleep });
    expect(rs.network).toBe(egressNames(REPO).network);
    expect(r.calls).toContainEqual(["network", "create", "--internal", egressNames(REPO).network]);
    expect(r.calls.find((c) => c[0] === "run")!.join(" ")).toContain(`--network ${egressNames(REPO).network}`);
  });

  it("就绪后经 stdin 初始化：psql 带 ON_ERROR_STOP 跑 pgInitSql、redis-cli 跑 redisInitAcl；密码只在 stdin 里（postgres 的 -e 除外）", async () => {
    const r = rig();
    const rs = await ensureServices(r.podman, { hostRepoPath: REPO, services: BOTH, networkMode: "default", exec: r.exec, sleep: r.sleep });
    const psql = r.execCalls.find((c) => c.argv[0] === "psql")!;
    expect(psql.argv).toEqual(["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"]);
    expect(psql.input).toBe(pgInitSql());
    const cli = r.execCalls.find((c) => c.argv[0] === "redis-cli")!;
    expect(cli.input).toBe(redisInitAcl(rs.containers.redis!.adminPassword));
    for (const args of r.calls) {
      if (args[0] === "run" && args.includes("postgres:17-alpine")) {
        expect(args.join(" ")).toContain(`POSTGRES_PASSWORD=${rs.containers.postgres!.adminPassword}`);
        continue;
      }
      expect(args.join(" ")).not.toContain(rs.containers.postgres!.adminPassword);
      expect(args.join(" ")).not.toContain(rs.containers.redis!.adminPassword);
    }
  });

  it("onCreated 在 run 之后、就绪轮询之前调（超时退出也要被清掉）；同一进程只起一次", async () => {
    const r = rig();
    const once = rig();
    await Promise.all([
      ensureServices(r.podman, { hostRepoPath: REPO, services: BOTH, networkMode: "default", exec: r.exec, sleep: r.sleep, onCreated: (n) => r.events.push(`created ${n}`) }),
      ensureServices(once.podman, { hostRepoPath: REPO, services: BOTH, networkMode: "default", exec: once.exec, sleep: once.sleep }),
    ]);
    expect(r.events.indexOf(`created ${pgName}`)).toBeGreaterThan(r.events.indexOf(`run ${pgName}`));
    expect(r.events.indexOf(`created ${pgName}`)).toBeLessThan(r.events.indexOf(`poll ${pgName} pg_isready`));
    // 第二个 promise 共用第一次的结果：它的 podman 一次都没被调。 / The second call shares the first result: its podman is never called.
    expect(once.calls).toEqual([]);
  });

  it("就绪轮询每秒一次、60 次后超时，错误带容器日志尾部；失败清缓存，下次重试", async () => {
    const r = rig();
    const never: typeof r.podman = async (args) => {
      r.calls.push(args);
      if (args[0] === "network" && args[1] === "exists") throw new Error("missing");
      if (args[0] === "run") return "cid";
      if (args[0] === "exec") throw new Error("not ready");
      if (args[0] === "logs") return "BOOT FAIL: bad config line1\nline2\n";
      return "";
    };
    let sleeps = 0;
    await expect(ensureServices(never, { hostRepoPath: REPO, services: { postgres: BOTH.postgres! }, networkMode: "default", exec: r.exec, sleep: async () => { sleeps++; } }))
      .rejects.toThrow(/60 秒[\s\S]*BOOT FAIL: bad config line1/);
    expect(sleeps).toBe(60);
    expect(r.calls).toContainEqual(["logs", "--tail", "20", pgName]);
    // 失败后缓存已清：再来一次（这次能就绪）会重跑。 / The cache was dropped on failure: a retry (ready this time) runs again.
    const ok2 = await ensureServices(r.podman, { hostRepoPath: REPO, services: { postgres: BOTH.postgres! }, networkMode: "default", exec: r.exec, sleep: r.sleep });
    expect(ok2.containers.postgres!.name).toBe(pgName);
  });

  it("podman run 失败的错误信息里带了管理员密码（execFile 的 Command failed: podman run … -e POSTGRES_PASSWORD=…）：拒绝时已脱敏", async () => {
    const r = rig();
    let pw = "";
    const failing: typeof r.podman = async (args) => {
      if (args[0] === "run") {
        pw = args.find((a) => a.startsWith("POSTGRES_PASSWORD="))!.slice("POSTGRES_PASSWORD=".length);
        throw new Error(`Command failed: podman ${args.join(" ")}\nError: image not known`);
      }
      return r.podman(args);
    };
    const err = await ensureServices(failing, { hostRepoPath: REPO, services: { postgres: BOTH.postgres! }, networkMode: "default", exec: r.exec, sleep: r.sleep })
      .then(() => undefined, (e: unknown) => e as Error);
    expect(pw.length).toBeGreaterThan(0);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("image not known");
    expect(err!.message).not.toContain(pw);
  });
});

describe("createTenants / dropTenants", () => {
  setTermLanguage("zh");
  // 固定时间点（UTC 2026-11-29 12:34:56），租户名可预期。 / A fixed moment (UTC 2026-11-29 12:34:56) so tenant names are predictable.
  const T0 = new Date(Date.UTC(2026, 10, 29, 12, 34, 56));
  const BOTH: ResolvedServices = {
    postgres: { image: "postgres:17-alpine", mode: "shared", envKey: "DATABASE_URL" },
    redis: { image: "redis:7-alpine", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" },
  };
  const RUNNING: RunningServices = {
    network: "n1",
    containers: {
      postgres: { name: "pg-c", host: "postgres", adminPassword: "pg-admin-pw" },
      redis: { name: "rd-c", host: "redis", adminPassword: "rd-admin-pw" },
    },
  };

  // 假 exec：记下容器、argv 和 stdin；可指定让哪个容器第几次调用失败。
  // Fake exec: records container, argv and stdin; can be told to fail the nth call of one container.
  const execRig = (fail?: { container: string; nth: number }) => {
    const calls: { container: string; argv: string[]; input: string }[] = [];
    const exec = async (container: string, argv: string[], input: string) => {
      calls.push({ container, argv, input });
      if (fail && container === fail.container && calls.filter((c) => c.container === fail.container).length >= fail.nth) {
        throw new Error(`exec ${container} failed`);
      }
      return "";
    };
    return { calls, exec };
  };

  it("两张票并行建租户：名字 / 库 / 角色 / 前缀两两不同，env 键名一致（假 podman 下的逻辑层断言）", async () => {
    const a = execRig();
    const b = execRig();
    const [ta, tb] = await Promise.all([
      createTenants(a.exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "00aa" }),
      createTenants(b.exec, RUNNING, BOTH, { repo: REPO, issue: "317", now: T0, rand: "00aa" }),
    ]);
    expect(ta.map((t) => t.name)).not.toEqual(tb.map((t) => t.name));
    expect(ta.map((t) => t.name).sort()).toEqual(tb.map((t) => t.name).sort().map((n) => n.replace("317", "316")));
    // 连接串里的库和角色（同名）两两不同，redis 前缀也是。 / Database and role in the URL (same name) all pairwise distinct, the redis prefix too.
    expect(ta[0]!.env.DATABASE_URL).not.toBe(tb[0]!.env.DATABASE_URL);
    expect(ta[1]!.env.REDIS_PREFIX).not.toBe(tb[1]!.env.REDIS_PREFIX);
    expect(ta.map((t) => Object.keys(t.env).sort())).toEqual([["DATABASE_URL"], ["REDIS_PREFIX", "REDIS_URL"]]);
    // 环境变量指向服务容器的 DNS 名。 / The env points at the service containers' DNS names.
    expect(ta[0]!.env.DATABASE_URL).toContain("@postgres:5432/");
    expect(ta[1]!.env.REDIS_URL).toContain("@redis:6379");
  });

  it("SQL 和 ACL 经 stdin 传入：psql 带 ON_ERROR_STOP 跑 pgTenantSql，redis 的 stdin 首行是 AUTH sp_admin …，argv 里不含任何密码", async () => {
    const r = execRig();
    const tenants = await createTenants(r.exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "beef" });
    expect(r.calls).toHaveLength(2);
    const pg = r.calls.find((c) => c.container === "pg-c")!;
    expect(pg.argv).toEqual(["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"]);
    expect(pg.input).toBe(pgTenantSql(tenants[0]!.name, tenants[0]!.password));
    const rd = r.calls.find((c) => c.container === "rd-c")!;
    expect(rd.argv).toEqual(["redis-cli"]);
    expect(rd.input.split("\n")[0]).toBe(`AUTH sp_admin ${RUNNING.containers.redis!.adminPassword}`);
    expect(rd.input.split("\n").slice(1).join("\n")).toBe(redisTenantAcl(tenants[1]!.name, tenants[1]!.password));
    for (const c of r.calls) {
      expect(c.argv.join(" ")).not.toContain(tenants[0]!.password);
      expect(c.argv.join(" ")).not.toContain(tenants[1]!.password);
      expect(c.argv.join(" ")).not.toContain(RUNNING.containers.redis!.adminPassword);
    }
    // 密码都登记脱敏。 / Every password is registered for redaction.
    for (const t of tenants) expect(redactKnown(t.password)).not.toBe(t.password);
  });

  it("只声明 redis 时跳过 postgres", async () => {
    const r = execRig();
    const tenants = await createTenants(r.exec, RUNNING, { redis: BOTH.redis! }, { repo: REPO, issue: "316", now: T0, rand: "00aa" });
    expect(tenants.map((t) => t.kind)).toEqual(["redis"]);
    expect(r.calls.map((c) => c.container)).toEqual(["rd-c"]);
  });

  it("第二个服务失败时，已建好的第一个按逆序删掉并抛错", async () => {
    const r = execRig({ container: "rd-c", nth: 1 });
    const seen: string[] = [];
    const exec = async (c: string, argv: string[], input: string) => {
      seen.push(`${c} ${input.split("\n")[0]}`);
      return r.exec(c, argv, input);
    };
    await expect(createTenants(exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "00aa" })).rejects.toThrow("exec rd-c failed");
    // 先建 pg，失败后删 pg（DROP DATABASE WITH (FORCE) 打头）。 / Postgres first, dropped after the redis failure (DROP DATABASE WITH (FORCE) leads).
    expect(seen[0]).toContain("pg-c CREATE ROLE");
    expect(seen[1]).toContain("rd-c AUTH");
    expect(seen[2]).toContain("pg-c DROP DATABASE");
    expect(seen[2]).toContain("WITH (FORCE)");
  });

  it("pg 建租户失败时，这个还没建完的租户也回收（角色可能已建好，DROP 带 IF EXISTS 兜底），redis 不碰", async () => {
    const r = execRig({ container: "pg-c", nth: 1 });
    const name = tenantName({ repo: REPO, issue: "317", now: T0, rand: "00aa" });
    await expect(createTenants(r.exec, RUNNING, BOTH, { repo: REPO, issue: "317", now: T0, rand: "00aa" })).rejects.toThrow("exec pg-c failed");
    // 第二次调用是回滚：同一个租户名跑 pgDropSql（DROP DATABASE IF EXISTS … WITH (FORCE) + DROP ROLE IF EXISTS）。
    // The second call is the rollback: the same tenant name through pgDropSql (DROP DATABASE IF EXISTS … WITH (FORCE) + DROP ROLE IF EXISTS).
    expect(r.calls.map((c) => c.container)).toEqual(["pg-c", "pg-c"]);
    expect(r.calls[1]!.input).toBe(pgDropSql(name));
    expect(r.calls.some((c) => c.container === "rd-c")).toBe(false);
  });

  it("失败抛的错写明哪个服务、哪一步（建租户），原文附在后面", async () => {
    const r = execRig({ container: "rd-c", nth: 1 });
    const err = await createTenants(r.exec, RUNNING, BOTH, { repo: REPO, issue: "317", now: T0, rand: "00aa" })
      .then(() => undefined, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("redis");
    expect(err!.message).toContain("建租户");
    expect(err!.message).toContain("exec rd-c failed");
    const pg = execRig({ container: "pg-c", nth: 1 });
    const err2 = await createTenants(pg.exec, RUNNING, BOTH, { repo: REPO, issue: "317", now: T0, rand: "00aa" })
      .then(() => undefined, (e: unknown) => e as Error);
    expect(err2!.message).toContain("postgres");
    expect(err2!.message).toContain("建租户");
  });

  it("dropTenants：单个失败只警告、继续删下一个，不抛错", async () => {
    const calls: { container: string; input: string }[] = [];
    const exec = async (container: string, argv: string[], input: string) => {
      calls.push({ container, input });
      if (container === "pg-c") throw new Error("pg down");
      return "";
    };
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m?: unknown) => warns.push(String(m));
    try {
      await dropTenants(exec, RUNNING, [
        { kind: "postgres", name: "sp_a", password: "p1", env: {} },
        { kind: "redis", name: "sp_b", password: "p2", env: {} },
      ]);
    } finally {
      console.warn = orig;
    }
    expect(calls.map((c) => c.container)).toEqual(["pg-c", "rd-c"]);
    expect(calls[1]!.input).toBe(`AUTH sp_admin ${RUNNING.containers.redis!.adminPassword}\n${redisDropAcl("sp_b")}`);
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain("sp_a");
  });

  it("dropTenants：pg 的 DROP SQL 经 stdin 跑 pgDropSql", async () => {
    const calls: { container: string; argv: string[]; input: string }[] = [];
    await dropTenants(async (c, argv, input) => { calls.push({ container: c, argv, input }); return ""; }, RUNNING, [{ kind: "postgres", name: "sp_a", password: "p1", env: {} }]);
    expect(calls[0]!.argv).toEqual(["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"]);
    expect(calls[0]!.input).toBe(pgDropSql("sp_a"));
  });
});

describe("repoHash6 / listServiceContainers / staleServiceContainers（S07d 遗留回收）", () => {
  setTermLanguage("zh");
  const h = repoHash6(REPO);

  // 假 Run（同步，照 lifecycle.ts 的 Run 类型）：记录参数，ps 给指定输出（false = ps 失败）。 / Fake Run (sync, per lifecycle.ts's Run): records args, ps answers with the given output (false = ps fails).
  const runRig = (psOut: string | false) => {
    const calls: string[][] = [];
    const run: Run = (_cmd: string, args: string[]): TryResult => {
      calls.push(args);
      if (args[0] === "ps") return psOut === false ? { ok: false, out: "Cannot connect to Podman" } : { ok: true, out: psOut };
      return { ok: true, out: "" };
    };
    return { calls, run };
  };

  it("repoHash6：仓库路径的 sha256 前 6 位，和容器名 / label 共用一份", () => {
    expect(repoHash6(REPO)).toBe(createHash("sha256").update(REPO).digest("hex").slice(0, 6));
    expect(repoHash6(REPO)).not.toBe(repoHash6("/home/x/other"));
    expect(repoHash6(REPO)).toBe(serviceContainerName(repoHash6(REPO), "redis", 1).split("-")[2]);
  });

  it("listServiceContainers：ps 带 -a、--filter label=sandpipe.repo=<h>、--format json", () => {
    const r = runRig("[]");
    expect(listServiceContainers(r.run, REPO)).toEqual([]);
    expect(r.calls[0]).toEqual(["ps", "-a", "--filter", `label=sandpipe.repo=${h}`, "--format", "json"]);
  });

  it("Names 数组和 Name 字符串都认，Labels 只收 string 值，取不出名字的跳过", () => {
    const out = JSON.stringify([
      { Names: ["c-a", "c-a2"], Labels: { "sandpipe.repo": h, "sandpipe.owner": "1@x", port: 5432 } },
      { Name: "c-b", Labels: { "sandpipe.repo": h } },
      { Id: "no-name-here", Labels: { "sandpipe.repo": h } },
    ]);
    expect(listServiceContainers(runRig(out).run, REPO)).toEqual([
      { name: "c-a", labels: { "sandpipe.repo": h, "sandpipe.owner": "1@x" } },
      { name: "c-b", labels: { "sandpipe.repo": h } },
    ]);
  });

  it("ps 失败、坏 JSON、非数组都返回 null；podman 的空结果打 null 返回 []", () => {
    expect(listServiceContainers(runRig(false).run, REPO)).toBeNull();
    expect(listServiceContainers(runRig("id1\nid2").run, REPO)).toBeNull();
    expect(listServiceContainers(runRig("{ 坏 JSON").run, REPO)).toBeNull();
    expect(listServiceContainers(runRig('{"Names":["x"]}').run, REPO)).toBeNull();
    expect(listServiceContainers(runRig("null").run, REPO)).toEqual([]);
  });

  it("staleServiceContainers：别的 owner、已过期的算遗留；本进程未过期、别的仓库不算（验收标准 2）", () => {
    const now = Date.parse("2026-11-30T00:00:00Z");
    const mine = `${process.pid}@${hostname()}`;
    const cs: ServiceContainer[] = [
      { name: "other-owner", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@other" } },
      { name: "expired", labels: { "sandpipe.repo": h, "sandpipe.owner": mine, "sandpipe.expires": "2026-11-29T00:00:00Z" } },
      { name: "mine-live", labels: { "sandpipe.repo": h, "sandpipe.owner": mine, "sandpipe.expires": "2026-12-31T00:00:00Z" } },
      { name: "mine-no-expiry", labels: { "sandpipe.repo": h, "sandpipe.owner": mine } },
      { name: "no-owner", labels: { "sandpipe.repo": h } },
      { name: "other-repo", labels: { "sandpipe.repo": "zzzzzz", "sandpipe.owner": "999@other" } },
    ];
    // 无有效租约：别的 owner（含没有 owner label 的）和已过期的都算。 / No valid lease: other owners (a missing owner label counts) and the expired one are all stale.
    expect(staleServiceContainers(cs, { repoHash: h, self: mine, now, leaseValid: false }).map((c) => c.name))
      .toEqual(["other-owner", "expired", "no-owner"]);
    // 有效租约：别的 owner 不列（删不得），只剩已过期的。 / With a valid lease other owners stay out (not ours to remove); only the expired one remains.
    expect(staleServiceContainers(cs, { repoHash: h, self: mine, now, leaseValid: true }).map((c) => c.name))
      .toEqual(["expired"]);
    // expires 解析不出按没过期（fail-closed）：自己的留着，别的 owner 仍按 owner 一条判遗留。 / An unparsable expiry counts as not expired (fail-closed): ours stays, another owner's is still stale by the owner rule alone.
    expect(staleServiceContainers(
      [{ name: "bad-date", labels: { "sandpipe.repo": h, "sandpipe.owner": mine, "sandpipe.expires": "下周二" } }],
      { repoHash: h, self: mine, now, leaseValid: false },
    )).toEqual([]);
    expect(staleServiceContainers(
      [{ name: "bad-date-other", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@other", "sandpipe.expires": "下周二" } }],
      { repoHash: h, self: mine, now, leaseValid: false },
    ).map((c) => c.name)).toEqual(["bad-date-other"]);
  });
});
