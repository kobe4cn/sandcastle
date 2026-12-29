// 共享服务容器（S07b、#210 之二、ADR 0011）：网络选择、容器名 / label / run 参数的纯函数，以及 ensureServices 的编排
//（建网络、先删后建容器、就绪轮询、经 stdin 的管理员初始化、每进程一次）。podman / execStdin / sleep 全部注入，不真跑 podman。
//
// Shared service containers (S07b, part of #210, ADR 0011): pure functions for network choice, container name / labels / run arguments,
// and the ensureServices orchestration (create the network, remove-then-run the containers, readiness polling, admin init via stdin,
// once per process). podman / execStdin / sleep are all injected; no real podman runs.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { beforeEach, describe, expect, it } from "vitest";
import { egressNames } from "../src/sandbox/network.ts";
import { createTenants, dropTenants, ensureServices, EXEC_STDIN_TIMEOUT_MS, foreignServiceContainers, foreignServiceError, listServiceContainers, perTicketContainerName, perTicketLabels, repoHash6, resetServicesForTest, serviceContainerName, serviceLabels, serviceNetwork, serviceRunArgs, staleServiceContainers, type ExecStdin, type RunningServices, type ServiceContainer, type Tenant } from "../src/sandbox/services.ts";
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

  it("serviceLabels：传 machine 时多打 sandpipe.machine，传 undefined（或缺省）不打（#628）", () => {
    const hash6 = createHash("sha256").update(REPO).digest("hex").slice(0, 6);
    expect(serviceLabels(hash6, "redis", 1234, "m-abc")).toEqual({
      "sandpipe.repo": hash6,
      "sandpipe.owner": `1234@${hostname()}`,
      "sandpipe.service": "redis",
      "sandpipe.machine": "m-abc",
    });
    expect(serviceLabels(hash6, "redis", 1234, undefined)["sandpipe.machine"]).toBeUndefined();
    expect(serviceLabels(hash6, "redis", 1234)["sandpipe.machine"]).toBeUndefined();
  });
});

describe("serviceRunArgs", () => {
  const hash6 = createHash("sha256").update(REPO).digest("hex").slice(0, 6);
  const labels = serviceLabels(hash6, "postgres", 1234);

  it("postgres：-d、--name、--network、--network-alias、三个 label、--env-file，镜像在最后", () => {
    const args = serviceRunArgs({ name: "c1", kind: "postgres", image: "postgres:17-alpine", network: "net1", labels, envFile: "/tmp/e/env" });
    expect(args.slice(0, 7)).toEqual(["run", "-d", "--name", "c1", "--network", "net1", "--network-alias"]);
    expect(args[7]).toBe("postgres");
    expect(args).toEqual([
      "run", "-d", "--name", "c1", "--network", "net1", "--network-alias", "postgres",
      "--label", `sandpipe.repo=${hash6}`, "--label", `sandpipe.owner=1234@${hostname()}`, "--label", "sandpipe.service=postgres",
      "--env-file", "/tmp/e/env", "postgres:17-alpine",
    ]);
  });

  it("redis：命令是 redis-server --save \"\" --appendonly no，没有 -e", () => {
    const args = serviceRunArgs({ name: "c2", kind: "redis", image: "redis:7-alpine", network: "net1", labels: serviceLabels(hash6, "redis", 1234), envFile: "/tmp/e/env" });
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
    // run 时的 env 文件（#1247）：路径、0600 模式与内容都在调用现场读——文件只在 run 调用期间存在，返回前就删了。
    // The run call's env file (#1247): path, 0600 mode and body are read at the call site — the file exists only during the run call and is gone by the time it returns.
    const envFiles: { file: string; mode: number; body: string }[] = [];
    const podman = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === "network" && args[1] === "exists") throw new Error("missing");
      if (args[0] === "run") {
        events.push(`run ${args[3]}`);
        const f = args[args.indexOf("--env-file") + 1]!;
        envFiles.push({ file: f, mode: statSync(f).mode & 0o777, body: readFileSync(f, "utf8") });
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
    return { calls, events, execCalls, envFiles, podman, exec, sleep: async () => {} };
  };

  it("default：建项目自建网络（不带 --internal），容器名 / --network-alias / 三个 label 都打上，先 rm -f -v 再 run", async () => {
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
    // 删同名旧容器是完整 argv `rm -f -v <名字>`（连匿名卷一起删，#465），且在 run 之前。 / Removing the same-named old container is the full argv `rm -f -v <name>` (anonymous volumes go too, #465) and precedes the run.
    const rmIdx = r.calls.findIndex((c) => c.join(" ") === `rm -f -v ${pgName}`);
    expect(rmIdx).toBeGreaterThanOrEqual(0);
    expect(rmIdx).toBeLessThan(r.calls.findIndex((c) => c[0] === "run" && c.includes(pgName)));
  });

  it("internal：容器接 egress 的 internal 网络，网络缺了建 --internal 的", async () => {
    const r = rig();
    const rs = await ensureServices(r.podman, { hostRepoPath: REPO, services: { redis: BOTH.redis! }, networkMode: "internal", exec: r.exec, sleep: r.sleep });
    expect(rs.network).toBe(egressNames(REPO).network);
    expect(r.calls).toContainEqual(["network", "create", "--internal", egressNames(REPO).network]);
    expect(r.calls.find((c) => c[0] === "run")!.join(" ")).toContain(`--network ${egressNames(REPO).network}`);
  });

  it("就绪后经 stdin 初始化：psql 带 ON_ERROR_STOP 跑 pgInitSql、redis-cli 跑 redisInitAcl；密码只在 stdin 和 0600 的 env 文件里（#1247）", async () => {
    const r = rig();
    const rs = await ensureServices(r.podman, { hostRepoPath: REPO, services: BOTH, networkMode: "default", exec: r.exec, sleep: r.sleep });
    const psql = r.execCalls.find((c) => c.argv[0] === "psql")!;
    expect(psql.argv).toEqual(["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"]);
    expect(psql.input).toBe(pgInitSql());
    const cli = r.execCalls.find((c) => c.argv[0] === "redis-cli")!;
    expect(cli.input).toBe(redisInitAcl(rs.containers.redis!.adminPassword));
    // 命令行上不再有密码（#1247）：-e 没了，POSTGRES_PASSWORD 落在 run 现场读到的 0600 env 文件里，run 返回后文件已删。
    // No password on the command line anymore (#1247): -e is gone, POSTGRES_PASSWORD lives in the 0600 env file read at the run call, removed once run returns.
    const pgRun = r.calls.find((c) => c[0] === "run" && c.includes("postgres:17-alpine"))!;
    expect(pgRun).not.toContain("-e");
    expect(pgRun.join(" ")).not.toContain(rs.containers.postgres!.adminPassword);
    const pgEnv = r.envFiles.find((e) => e.body.includes("POSTGRES_PASSWORD"))!;
    expect(pgEnv.mode).toBe(0o600);
    expect(pgEnv.body).toContain(`POSTGRES_PASSWORD=${rs.containers.postgres!.adminPassword}`);
    expect(existsSync(pgEnv.file)).toBe(false);
    // redis 的 env 是空的：也走一遍 withEnvFile（空文件），里面没有密码。 / redis's env is empty: it still goes through withEnvFile (an empty file) with no password inside.
    const rdEnv = r.envFiles.find((e) => e.body.includes("REDIS")) ?? r.envFiles[1]!;
    expect(rdEnv.body).toBe("");
    for (const args of r.calls) {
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

  it("podman run 失败的错误信息里可能带整条命令行：拒绝时已脱敏；失败路径的 env 文件也删掉（#1247）", async () => {
    const r = rig();
    let pw = "";
    let envFile = "";
    const failing: typeof r.podman = async (args) => {
      if (args[0] === "run") {
        envFile = args[args.indexOf("--env-file") + 1]!;
        pw = readFileSync(envFile, "utf8").match(/^POSTGRES_PASSWORD=(.+)$/m)![1]!;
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
    expect(existsSync(envFile)).toBe(false);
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
  // 共享路径不该碰 podman（起容器是 perTicket 的事）：守门的假实现，被调就抛。
  // The shared path must not touch podman (starting containers is perTicket's job): a guard fake that throws when called.
  const noPodman = async (): Promise<string> => {
    throw new Error("podman 不该被调");
  };

  it("两个议题并行建租户：名字 / 库 / 角色 / 前缀两两不同，env 键名一致（假 podman 下的逻辑层断言）", async () => {
    const a = execRig();
    const b = execRig();
    const [ta, tb] = await Promise.all([
      createTenants(a.exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "00aa", podman: noPodman }),
      createTenants(b.exec, RUNNING, BOTH, { repo: REPO, issue: "317", now: T0, rand: "00aa", podman: noPodman }),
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
    const tenants = await createTenants(r.exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "beef", podman: noPodman });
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
    const tenants = await createTenants(r.exec, RUNNING, { redis: BOTH.redis! }, { repo: REPO, issue: "316", now: T0, rand: "00aa", podman: noPodman });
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
    await expect(createTenants(exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "00aa", podman: noPodman })).rejects.toThrow("exec rd-c failed");
    // 先建 pg，失败后删 pg（DROP DATABASE WITH (FORCE) 打头）。 / Postgres first, dropped after the redis failure (DROP DATABASE WITH (FORCE) leads).
    expect(seen[0]).toContain("pg-c CREATE ROLE");
    expect(seen[1]).toContain("rd-c AUTH");
    expect(seen[2]).toContain("pg-c DROP DATABASE");
    expect(seen[2]).toContain("WITH (FORCE)");
  });

  it("pg 建租户失败时，这个还没建完的租户也回收（角色可能已建好，DROP 带 IF EXISTS 兜底），redis 不碰", async () => {
    const r = execRig({ container: "pg-c", nth: 1 });
    const name = tenantName({ repo: REPO, issue: "317", now: T0, rand: "00aa" });
    await expect(createTenants(r.exec, RUNNING, BOTH, { repo: REPO, issue: "317", now: T0, rand: "00aa", podman: noPodman })).rejects.toThrow("exec pg-c failed");
    // 第二次调用是回滚：同一个租户名跑 pgDropSql（DROP DATABASE IF EXISTS … WITH (FORCE) + DROP ROLE IF EXISTS）。
    // The second call is the rollback: the same tenant name through pgDropSql (DROP DATABASE IF EXISTS … WITH (FORCE) + DROP ROLE IF EXISTS).
    expect(r.calls.map((c) => c.container)).toEqual(["pg-c", "pg-c"]);
    expect(r.calls[1]!.input).toBe(pgDropSql(name));
    expect(r.calls.some((c) => c.container === "rd-c")).toBe(false);
  });

  it("失败抛的错写明哪个服务、哪一步（建租户），原文附在后面", async () => {
    const r = execRig({ container: "rd-c", nth: 1 });
    const err = await createTenants(r.exec, RUNNING, BOTH, { repo: REPO, issue: "317", now: T0, rand: "00aa", podman: noPodman })
      .then(() => undefined, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("redis");
    expect(err!.message).toContain("建租户");
    expect(err!.message).toContain("exec rd-c failed");
    const pg = execRig({ container: "pg-c", nth: 1 });
    const err2 = await createTenants(pg.exec, RUNNING, BOTH, { repo: REPO, issue: "317", now: T0, rand: "00aa", podman: noPodman })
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
      await dropTenants(noPodman, exec, RUNNING, [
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
    await dropTenants(noPodman, async (c, argv, input) => { calls.push({ container: c, argv, input }); return ""; }, RUNNING, [{ kind: "postgres", name: "sp_a", password: "p1", env: {} }]);
    expect(calls[0]!.argv).toEqual(["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"]);
    expect(calls[0]!.input).toBe(pgDropSql("sp_a"));
  });

  it("建租户账号一步超时：先回滚（同一租户名的删租户文本）再用同一密码重试一次，重试成功照常返回（#917）", async () => {
    const calls: { container: string; argv: string[]; input: string }[] = [];
    const exec = async (container: string, argv: string[], input: string) => {
      calls.push({ container, argv, input });
      // 第一次给 pg 建账号的调用永不 resolve：模拟 macOS 的 podman exec -i 丢 stdin 的 EOF、psql 停在未结束的最后一行。
      // The first pg account-creation call never resolves: macOS's podman exec -i dropping stdin's EOF, psql stuck on the unterminated last line.
      if (container === "pg-c" && calls.length === 1) return new Promise<string>(() => {});
      return "";
    };
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m?: unknown) => warns.push(String(m));
    let tenants: Tenant[];
    try {
      tenants = await createTenants(exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "00aa", podman: noPodman, execTimeoutMs: 30 });
    } finally {
      console.warn = orig;
    }
    const name = tenantName({ repo: REPO, issue: "316", now: T0, rand: "00aa" });
    expect(calls.map((c) => c.container)).toEqual(["pg-c", "pg-c", "pg-c", "rd-c"]);
    expect(calls[1]!.argv).toEqual(["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"]);
    expect(calls[1]!.input).toBe(pgDropSql(name));
    // 同一个密码重试：两次的 stdin 完全一致。 / Same password on the retry: the two stdins are identical.
    expect(calls[2]!.input).toBe(calls[0]!.input);
    expect(calls[2]!.input).toContain(tenants[0]!.password);
    expect(calls[3]!.input).toBe(`AUTH sp_admin ${RUNNING.containers.redis!.adminPassword}\n${redisTenantAcl(name, tenants[1]!.password)}`);
    expect(warns.some((w) => w.includes("已回滚，重试一次"))).toBe(true);
  });

  it("建租户账号两次都超时：抛「建租户超时（podman exec 未退出），已回滚」，文案不带 stdin 内容（#917）", async () => {
    const calls: { container: string; input: string }[] = [];
    const exec = async (container: string, argv: string[], input: string) => {
      calls.push({ container, input });
      return new Promise<string>(() => {}); // 永不 resolve / never resolves
    };
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m?: unknown) => warns.push(String(m));
    const err = await createTenants(exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "00aa", podman: noPodman, execTimeoutMs: 30 })
      .then(() => undefined, (e: unknown) => e as Error)
      .finally(() => { console.warn = orig; });
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("postgres");
    expect(err!.message).toContain("建租户超时");
    expect(err!.message).toContain("podman exec 未退出");
    expect(err!.message).toContain("已回滚");
    // stdin 里有密码，报错只带容器名和 argv。 / The stdin carries the password; the error carries the container and argv only.
    expect(err!.message).not.toContain(calls[0]!.input);
    // 抛错前的逆序回滚也跑过（同一个挂死的 exec，超时后只警告）。 / The reverse-order rollback before the throw ran too (the same hanging exec, warning only after its timeout).
    expect(calls.map((c) => c.container)).toEqual(["pg-c", "pg-c", "pg-c", "pg-c"]);
    expect(calls[3]!.input).toBe(pgDropSql(tenantName({ repo: REPO, issue: "316", now: T0, rand: "00aa" })));
    expect(warns.some((w) => w.includes("删租户"))).toBe(true);
  });

  it("dropTenants：exec 永不 resolve（超时）也只警告、继续删下一个，不抛错（#917）", async () => {
    const exec = async (container: string, argv: string[], input: string) => new Promise<string>(() => {});
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m?: unknown) => warns.push(String(m));
    try {
      await dropTenants(noPodman, exec, RUNNING, [
        { kind: "postgres", name: "sp_a", password: "p1", env: {} },
        { kind: "redis", name: "sp_b", password: "p2", env: {} },
      ], 30);
    } finally {
      console.warn = orig;
    }
    expect(warns.length).toBe(2);
    expect(warns[0]).toContain("sp_a");
    expect(warns[1]).toContain("sp_b");
    // 警告只带容器名 / argv，不带 stdin（DROP SQL、AUTH）。 / The warning carries the container / argv, never the stdin (the DROP SQL, the AUTH).
    expect(warns.join("\n")).not.toContain("DROP DATABASE");
    expect(warns.join("\n")).not.toContain("AUTH");
  });

  it("execStdin 的默认超时是 30 秒（#917 的决定）", () => {
    expect(EXEC_STDIN_TIMEOUT_MS).toBe(30_000);
  });

  it("英文文案：超时措辞避开 lifecycle 的 TRANSIENT（timed out / 命令超时），不触发整议题重跑（#917）", async () => {
    setTermLanguage("en", {});
    const calls: { container: string; input: string }[] = [];
    const exec = async (container: string, argv: string[], input: string) => {
      calls.push({ container, input });
      if (calls.length === 1) return new Promise<string>(() => {});
      return "";
    };
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m?: unknown) => warns.push(String(m));
    let tenants: Tenant[] | undefined;
    let err: Error | undefined;
    try {
      tenants = await createTenants(exec, RUNNING, BOTH, { repo: REPO, issue: "316", now: T0, rand: "00aa", podman: noPodman, execTimeoutMs: 30 });
      // 第二次：全部挂死，看抛出路径的英文文案。 / A second run with everything hanging, for the thrown path's English copy.
      const hang = async (container: string, argv: string[], input: string) => new Promise<string>(() => {});
      err = await createTenants(hang, RUNNING, { postgres: BOTH.postgres! }, { repo: REPO, issue: "317", now: T0, rand: "00aa", podman: noPodman, execTimeoutMs: 30 })
        .then(() => undefined, (e: unknown) => e as Error);
    } finally {
      console.warn = orig;
      setTermLanguage("zh", {});
    }
    expect(warns.some((w) => w.includes("rolled back, retrying once"))).toBe(true);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("hit the exec limit (podman exec didn't exit)");
    expect(tenants).toBeDefined();
    // TRANSIENT 不命中：文案不带 timed out / 命令超时 / early EOF。 / TRANSIENT must not hit: no "timed out" / 命令超时 / early EOF anywhere.
    expect(warns.join("\n") + err!.message).not.toContain("timed out");
    expect(warns.join("\n") + err!.message).not.toContain("命令超时");
    expect(warns.join("\n") + err!.message).not.toContain("early EOF");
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

  // #628 的 foreign 判定输入：手写容器，owner 的 host 和 machine 标签随意组合。 / Inputs for #628's foreign
  // judgment: hand-written containers mixing owner hosts and machine labels freely.
  it("foreignServiceContainers：同 machine、host 变了不算 foreign（验收标准 1）；host 相同也不算", () => {
    const cs: ServiceContainer[] = [
      { name: "same-machine", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@old-host", "sandpipe.machine": "m-1" } },
      { name: "same-host", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@new-host", "sandpipe.machine": "m-1" } },
    ];
    expect(foreignServiceContainers(cs, { host: "new-host", machine: "m-1" })).toEqual([]);
  });

  it("foreignServiceContainers：不同 machine、或没有 machine 标签且 host 不同 → foreign（验收标准 2）", () => {
    const cs: ServiceContainer[] = [
      { name: "other-machine", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@old-host", "sandpipe.machine": "m-2" } },
      { name: "no-machine-label", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@old-host" } },
      { name: "no-machine-same-host", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@new-host" } },
    ];
    expect(foreignServiceContainers(cs, { host: "new-host", machine: "m-1" }).map((c) => c.name)).toEqual(["other-machine", "no-machine-label"]);
  });

  it("foreignServiceContainers：本机取不到 machine → 退回比 host，容器的 machine 标签不参与（验收标准 2）", () => {
    const cs: ServiceContainer[] = [
      { name: "host-match", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@new-host", "sandpipe.machine": "m-9" } },
      { name: "host-differs", labels: { "sandpipe.repo": h, "sandpipe.owner": "999@old-host", "sandpipe.machine": "m-9" } },
    ];
    expect(foreignServiceContainers(cs, { host: "new-host" }).map((c) => c.name)).toEqual(["host-differs"]);
  });

  it("foreignServiceError：含每个容器的旧 owner、当前主机名和可放心删除的条件（验收标准 2）", () => {
    const err = foreignServiceError([
      { name: "c1", labels: { "sandpipe.owner": "999@old-host" } },
      { name: "c2", labels: { "sandpipe.owner": "998@old-host" } },
    ], "new-host");
    expect(err).toContain("c1");
    expect(err).toContain("999@old-host");
    expect(err).toContain("998@old-host");
    expect(err).toContain("new-host");
    expect(err).toContain("podman rm -f");
    expect(err).toContain("主机名");
  });

  it("英文文案：foreign 报错是英文", () => {
    setTermLanguage("en", {});
    try {
      const err = foreignServiceError([{ name: "c1", labels: { "sandpipe.owner": "999@old-host" } }], "new-host");
      expect(err).toContain("999@old-host");
      expect(err).toContain("new-host");
      expect(err).toContain("podman rm -f");
      expect(err).toContain("hostname");
      expect(err).not.toContain("主机");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("perTicket 服务实例（S07e、#318、ADR 0011）", () => {
  setTermLanguage("zh");
  beforeEach(() => resetServicesForTest());
  // 固定时间点（UTC 2026-11-29 12:34:56），租户名和 expires 可预期。 / A fixed moment (UTC 2026-11-29 12:34:56) so tenant names and expiry are predictable.
  const T0 = new Date(Date.UTC(2026, 10, 29, 12, 34, 56));
  const hash6 = createHash("sha256").update(REPO).digest("hex").slice(0, 6);
  const PG_PER: ResolvedServices = { postgres: { image: "postgres:17-alpine", mode: "perTicket", envKey: "DATABASE_URL" } };
  const RD_PER: ResolvedServices = { redis: { image: "redis:7-alpine", mode: "perTicket", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" } };
  const RD_SHARED = { image: "redis:7-alpine", mode: "shared" as const, envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" };

  // perTicket 的组合假件：podman 管 run / rm / 就绪轮询 / logs，exec 管 stdin（管理员初始化、建删租户）；
  // fail 让某个容器第 n 次 stdin 失败（容器名里带 kind，按 contains 匹配）。
  // Combined fakes for perTicket: podman answers run / rm / readiness polls / logs, exec answers stdin (admin init,
  // tenant create/drop); fail makes one container's nth stdin call throw (container names carry the kind, matched by contains).
  const rig = (fail?: { contains: string; nth: number }) => {
    const calls: string[][] = [];
    const execCalls: { container: string; argv: string[]; input: string }[] = [];
    const events: string[] = [];
    // run 时的 env 文件（#1247）：路径、0600 模式与内容都在调用现场读——文件只在 run 调用期间存在，返回前就删了。
    // The run call's env file (#1247): path, 0600 mode and body are read at the call site — the file exists only during the run call and is gone by the time it returns.
    const envFiles: { file: string; mode: number; body: string }[] = [];
    const podman = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === "network" && args[1] === "exists") throw new Error("missing");
      if (args[0] === "run") {
        events.push(`run ${args[3]}`);
        const f = args[args.indexOf("--env-file") + 1]!;
        envFiles.push({ file: f, mode: statSync(f).mode & 0o777, body: readFileSync(f, "utf8") });
        return "cid";
      }
      if (args[0] === "rm") {
        // 容器名在最后一位（rm -f -v <名字>），别按固定下标取，否则 -v 一插就取错。 / The container name is last (rm -f -v <name>); don't index it, or the inserted -v breaks it.
        events.push(`rm ${args.at(-1)}`);
        return "";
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
      events.push(`stdin ${container} ${argv[0]}`);
      if (fail && container.includes(fail.contains) && execCalls.filter((c) => c.container.includes(fail.contains)).length >= fail.nth) {
        throw new Error(`exec ${container} failed`);
      }
      return "";
    };
    return { calls, execCalls, events, envFiles, podman, exec, sleep: async () => {} };
  };

  it("perTicketContainerName / perTicketLabels：名字带租户名，label 是共享三个加 issue / tenant / expires（ticketS 缺省按 6 小时 + 1 小时余量）", () => {
    const name = tenantName({ repo: REPO, issue: "318", now: T0, rand: "00aa" });
    expect(perTicketContainerName(hash6, "postgres", name)).toBe(`sandpipe-svc-${hash6}-postgres-${name}`);
    expect(perTicketLabels(hash6, "postgres", 4321, { issue: "318", tenant: name, now: T0 })).toEqual({
      "sandpipe.repo": hash6,
      "sandpipe.owner": `4321@${hostname()}`,
      "sandpipe.service": "postgres",
      "sandpipe.issue": "318",
      "sandpipe.tenant": name,
      "sandpipe.expires": "2026-11-29T19:34:56.000Z",
    });
    // 配了 ticketS 就用它：1 小时 + 1 小时余量。 / With ticketS set it's used: 1 hour plus the 1-hour grace.
    expect(perTicketLabels(hash6, "redis", 4321, { issue: "318", tenant: name, now: T0, ticketS: 3600 })["sandpipe.expires"]).toBe("2026-11-29T14:34:56.000Z");
    // 选项里的 machine 透传给 serviceLabels（#628）。 / The machine option passes through to serviceLabels (#628).
    expect(perTicketLabels(hash6, "redis", 4321, { issue: "318", tenant: name, now: T0, machine: "m-abc" })["sandpipe.machine"]).toBe("m-abc");
  });

  it("容器名长度：4 位议题号和 main 正好 63 字节（DNS 单段上限），不超", () => {
    for (const issue of ["1234", "main"]) {
      const name = tenantName({ repo: REPO, issue, now: T0, rand: "00aa" });
      const cname = perTicketContainerName(hash6, "postgres", name);
      expect(cname.length).toBeLessThanOrEqual(63);
      expect(cname.length).toBe(63);
    }
  });

  it("ensureServices 混用时只起 shared 的容器，perTicket 的跳过但网络照建", async () => {
    const r = rig();
    const rs = await ensureServices(r.podman, { hostRepoPath: REPO, services: { postgres: PG_PER.postgres!, redis: RD_SHARED }, networkMode: "default", exec: r.exec, sleep: r.sleep });
    expect(rs.network).toBe(serviceNetwork(REPO, "default"));
    expect(Object.keys(rs.containers)).toEqual(["redis"]);
    expect(r.calls.some((c) => c[0] === "run" && c.includes("postgres:17-alpine"))).toBe(false);
  });

  it("ensureServices 全是 perTicket 时只建网络、containers 为空但返回值有值（main 靠它决定建不建租户）", async () => {
    const r = rig();
    const rs = await ensureServices(r.podman, { hostRepoPath: REPO, services: PG_PER, networkMode: "default", exec: r.exec, sleep: r.sleep });
    expect(rs).toEqual({ network: serviceNetwork(REPO, "default"), containers: {} });
    expect(r.calls).toContainEqual(["network", "create", serviceNetwork(REPO, "default")]);
    expect(r.calls.some((c) => c[0] === "run")).toBe(false);
  });

  it("混用：只为 perTicket 的服务起容器（名字、六个 label、expires、无 --network-alias、onCreated 在轮询之前），shared 的照旧走共享容器", async () => {
    const name = tenantName({ repo: REPO, issue: "316", now: T0, rand: "beef" });
    const cname = perTicketContainerName(hash6, "postgres", name);
    const r = rig();
    const tenants = await createTenants(r.exec, { network: "n1", containers: { redis: { name: "rd-c", host: "redis", adminPassword: "rd-admin-pw" } } }, { postgres: PG_PER.postgres!, redis: RD_SHARED }, {
      repo: REPO, issue: "316", now: T0, rand: "beef", podman: r.podman, sleep: r.sleep, onCreated: (n) => r.events.push(`created ${n}`),
    });
    const pg = tenants.find((t) => t.kind === "postgres")!;
    const rd = tenants.find((t) => t.kind === "redis")!;
    expect(pg.container).toBe(cname);
    // env 的 host 是容器名（不用别名）；shared 的 redis 租户没有 container、host 还是别名。 / The env's host is the container name (no alias); the shared redis tenant has no container and keeps the alias.
    expect(pg.env.DATABASE_URL).toContain(`@${cname}:5432/${name}`);
    expect(rd.container).toBeUndefined();
    expect(rd.env.REDIS_URL).toContain("@redis:6379");
    // run 参数：名字、网络、不打 --network-alias、六个 label（expires 用固定 now 算）、镜像最后。
    // Run arguments: name, network, no --network-alias, the six labels (expires computed from the fixed now), image last.
    const pgRun = r.calls.find((c) => c[0] === "run")!;
    expect(pgRun.slice(0, 6)).toEqual(["run", "-d", "--name", cname, "--network", "n1"]);
    expect(pgRun.join(" ")).not.toContain("--network-alias");
    expect(pgRun).toContain(`sandpipe.repo=${hash6}`);
    expect(pgRun).toContain(`sandpipe.owner=${process.pid}@${hostname()}`);
    expect(pgRun).toContain("sandpipe.service=postgres");
    expect(pgRun).toContain("sandpipe.issue=316");
    expect(pgRun).toContain(`sandpipe.tenant=${name}`);
    expect(pgRun).toContain("sandpipe.expires=2026-11-29T19:34:56.000Z");
    expect(pgRun.at(-1)).toBe("postgres:17-alpine");
    // onCreated 在 run 之后、就绪轮询之前（退出时统一删，没就绪也会被清）。 / onCreated runs after run and before the readiness poll.
    expect(r.events.indexOf(`created ${cname}`)).toBeGreaterThan(r.events.indexOf(`run ${cname}`));
    expect(r.events.indexOf(`created ${cname}`)).toBeLessThan(r.events.indexOf(`poll ${cname} pg_isready`));
    // 管理员初始化和建租户都在这个容器里做：先 pgInitSql 再 pgTenantSql。 / Admin init and tenant creation both happen in this container: pgInitSql first, then pgTenantSql.
    const inits = r.execCalls.filter((c) => c.container === cname);
    expect(inits).toHaveLength(2);
    expect(inits[0]!.argv).toEqual(["psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres"]);
    expect(inits[0]!.input).toBe(pgInitSql());
    expect(inits[1]!.input).toBe(pgTenantSql(name, pg.password));
    // shared 的 redis 照旧：AUTH 用共享容器的管理员密码，租户 ACL 送到 rd-c。 / Shared redis as before: AUTH with the shared container's admin password, tenant ACL to rd-c.
    const rdCall = r.execCalls.find((c) => c.container === "rd-c")!;
    expect(rdCall.input.split("\n")[0]).toBe("AUTH sp_admin rd-admin-pw");
    expect(rdCall.input.split("\n").slice(1).join("\n")).toBe(redisTenantAcl(name, rd.password));
    // 管理员密码登记脱敏、租户密码不进任何 argv（#1247：密码在 run 现场的 0600 env 文件里，不在命令行上）。
    // The admin password is registered for redaction and tenant passwords never hit argv (#1247: it lives in the 0600 env file read at the run call, not on the command line).
    const adminPw = r.envFiles.find((e) => e.body.includes("POSTGRES_PASSWORD"))!.body.match(/^POSTGRES_PASSWORD=(.+)$/m)![1]!;
    expect(redactKnown(adminPw)).not.toBe(adminPw);
    expect(pgRun).not.toContain("-e");
    // perTicket 的 env 文件同样 0600、run 返回后已删（#1247）。 / The perTicket env file is 0600 too and gone once run returns (#1247).
    const pgEnv = r.envFiles.find((e) => e.body.includes("POSTGRES_PASSWORD"))!;
    expect(pgEnv.mode).toBe(0o600);
    expect(existsSync(pgEnv.file)).toBe(false);
    for (const t of tenants) {
      for (const c of r.calls) expect(c.join(" ")).not.toContain(t.password);
      for (const c of r.execCalls) expect(c.argv.join(" ")).not.toContain(t.password);
      expect(redactKnown(t.password)).not.toBe(t.password);
    }
  });

  it("全是 perTicket：running.containers 为空也照建（tenant 的 env host 是各自的容器名，redis 的 AUTH 用这个容器自己的管理员密码）", async () => {
    const name = tenantName({ repo: REPO, issue: "318", now: T0, rand: "00aa" });
    const pgC = perTicketContainerName(hash6, "postgres", name);
    const rdC = perTicketContainerName(hash6, "redis", name);
    const r = rig();
    const tenants = await createTenants(r.exec, { network: "n1", containers: {} }, { ...PG_PER, ...RD_PER }, {
      repo: REPO, issue: "318", now: T0, rand: "00aa", podman: r.podman, sleep: r.sleep,
    });
    expect(tenants.map((t) => t.container)).toEqual([pgC, rdC]);
    expect(tenants[0]!.env.DATABASE_URL).toContain(`@${pgC}:5432/`);
    expect(tenants[1]!.env.REDIS_URL).toContain(`@${rdC}:6379`);
    // 两个容器各跑一次 run，名字互不相同。 / One run per container, names all distinct.
    expect(r.calls.filter((c) => c[0] === "run").map((c) => c[3])).toEqual([pgC, rdC]);
    // redis 的管理员初始化（redisInitAcl）和租户 AUTH 用同一个密码——这个容器自己的 sp_admin。 / Redis's admin init (redisInitAcl) and the tenant AUTH share one password — this container's own sp_admin.
    const redisStdin = r.execCalls.filter((c) => c.container === rdC);
    expect(redisStdin).toHaveLength(2);
    const initPw = redisStdin[0]!.input.split("\n")[0]!.split(" >")[1]!.split(" ")[0]!;
    expect(redisStdin[0]!.input).toBe(redisInitAcl(initPw));
    expect(redisStdin[1]!.input).toBe(`AUTH sp_admin ${initPw}\n${redisTenantAcl(name, tenants[1]!.password)}`);
    expect(redactKnown(initPw)).not.toBe(initPw);
  });

  it("dropTenants：perTicket 租户直接 rm -f -v 容器（连匿名卷，不走 DROP），shared 的照旧走 stdin；rm 失败只警告、继续删下一个", async () => {
    const r = rig();
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m?: unknown) => warns.push(String(m));
    try {
      await dropTenants(r.podman, r.exec, { network: "n1", containers: { postgres: { name: "pg-c", host: "postgres", adminPassword: "pg-admin-pw" } } }, [
        { kind: "postgres", name: "sp_per", password: "p1", env: {}, container: "per-c" },
        { kind: "postgres", name: "sp_shared", password: "p2", env: {} },
      ]);
    } finally {
      console.warn = orig;
    }
    expect(r.calls).toContainEqual(["rm", "-f", "-v", "per-c"]);
    expect(r.execCalls.map((c) => c.container)).toEqual(["pg-c"]);
    expect(r.execCalls[0]!.input).toBe(pgDropSql("sp_shared"));
    // rm -f 失败：警告一次，清理走到底。 / An rm -f failure warns once and cleanup still runs to the end.
    const r2 = rig();
    const failing: typeof r2.podman = async (args) => {
      if (args[0] === "rm") throw new Error("no such container");
      return r2.podman(args);
    };
    const warns2: string[] = [];
    console.warn = (m?: unknown) => warns2.push(String(m));
    try {
      await dropTenants(failing, r2.exec, { network: "n1", containers: {} }, [{ kind: "redis", name: "sp_per2", password: "p3", env: {}, container: "per-c2" }]);
    } finally {
      console.warn = orig;
    }
    expect(warns2.length).toBe(1);
    expect(warns2[0]).toContain("sp_per2");
  });

  it("回滚：第二个服务（perTicket）建租户失败时，先删正在起的容器、已建好的按逆序删（都是 rm -f -v，不走 DROP），并抛错", async () => {
    const name = tenantName({ repo: REPO, issue: "317", now: T0, rand: "00aa" });
    const pgC = perTicketContainerName(hash6, "postgres", name);
    const rdC = perTicketContainerName(hash6, "redis", name);
    const r = rig({ contains: "redis", nth: 2 });
    await expect(createTenants(r.exec, { network: "n1", containers: {} }, { ...PG_PER, ...RD_PER }, {
      repo: REPO, issue: "317", now: T0, rand: "00aa", podman: r.podman, sleep: r.sleep,
    })).rejects.toThrow("建租户");
    // 逆序：redis 的容器最先删（最新），pg 的随后；回收是整容器 rm -f，没有 DROP 语句。 / Reverse: redis's container first (the newest), then pg's; recovery removes whole containers, no DROP statements.
    expect(r.events.filter((e) => e.startsWith("rm "))).toEqual([`rm ${rdC}`, `rm ${pgC}`]);
    // 两处 rm 都是完整 argv `rm -f -v <名字>`（连匿名卷，#465）。 / Both rms are the full argv `rm -f -v <name>` (anonymous volumes too, #465).
    expect(r.calls).toContainEqual(["rm", "-f", "-v", rdC]);
    expect(r.calls).toContainEqual(["rm", "-f", "-v", pgC]);
    expect(r.execCalls.some((c) => c.input.includes("DROP"))).toBe(false);
  });

  it("回滚：perTicket 容器没就绪（60 秒超时）时也删掉，错误带日志尾部", async () => {
    const name = tenantName({ repo: REPO, issue: "317", now: T0, rand: "00aa" });
    const pgC = perTicketContainerName(hash6, "postgres", name);
    const r = rig();
    const never: typeof r.podman = async (args) => {
      if (args[0] === "exec") throw new Error("not ready");
      return r.podman(args);
    };
    await expect(createTenants(r.exec, { network: "n1", containers: {} }, PG_PER, {
      repo: REPO, issue: "317", now: T0, rand: "00aa", podman: never, sleep: r.sleep,
    })).rejects.toThrow(/60 秒[\s\S]*BOOT FAIL/);
    expect(r.events).toContain(`rm ${pgC}`);
    expect(r.calls).toContainEqual(["rm", "-f", "-v", pgC]);
  });

  it("staleServiceContainers：perTicket 容器到期后被列进回收（验收标准 3），没到期的不算", () => {
    const now = Date.parse("2026-11-30T00:00:00Z");
    const mine = `${process.pid}@${hostname()}`;
    // now - 8h 建的容器，expires 是 now - 1h：已过期。 / Built at now - 8h with expires at now - 1h: already past.
    const expired = perTicketLabels(hash6, "postgres", process.pid, { issue: "318", tenant: "sp_x", now: new Date(now - 8 * 3600_000) });
    const live = perTicketLabels(hash6, "redis", process.pid, { issue: "318", tenant: "sp_y", now: new Date(now - 1000) });
    expect(staleServiceContainers(
      [{ name: "expired-per", labels: expired }, { name: "live-per", labels: live }],
      { repoHash: hash6, self: mine, now, leaseValid: true },
    ).map((c) => c.name)).toEqual(["expired-per"]);
  });
});
