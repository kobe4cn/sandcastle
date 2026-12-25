// 测试服务纯函数（S07a、#210 之一）：resolveServices 的默认值与校验、租户名的生成与反解、
// PostgreSQL 的 SQL 和 Redis 的 ACL 文本、tenantEnv 的连接环境变量、ecsServiceEnv 的 ECS 连接环境变量、newPassword。
// Test-services pure functions (S07a, part of #210): resolveServices defaults and validation, tenant-name
// generation and parsing, the PostgreSQL SQL and Redis ACL texts, tenantEnv connection variables, the ECS
// connection variables of ecsServiceEnv, newPassword.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  ecsServiceEnv,
  newPassword,
  parseTenantName,
  pgDropSql,
  pgInitSql,
  pgTenantSql,
  redisDropAcl,
  redisInitAcl,
  reachScript,
  redisTenantAcl,
  resolveServices,
  SERVICE_PORTS,
  tenantEnv,
  tenantName,
} from "../src/services.ts";
import { setTermLanguage } from "../src/term.ts";

// 固定的时间点：UTC 2026-11-29 12:34:56 → 时间戳 20261129123456。
// A fixed moment: UTC 2026-11-29 12:34:56 → timestamp 20261129123456.
const T0 = new Date(Date.UTC(2026, 10, 29, 12, 34, 56));
const repoHash = (repo: string) => createHash("sha256").update(repo).digest("hex").slice(0, 6);

describe("resolveServices", () => {
  it("没声明时是空对象", () => {
    expect(resolveServices(undefined, { custom: false, ecs: false })).toEqual({});
  });

  it("空对象：两项都没声明", () => {
    expect(resolveServices({}, { custom: false, ecs: false })).toEqual({});
  });

  it("postgres 全默认：镜像是带 docker.io/library/ 前缀的完整名（#451）", () => {
    expect(resolveServices({ postgres: {} }, { custom: false, ecs: false })).toEqual({
      postgres: { image: "docker.io/library/postgres:17-alpine", mode: "shared", envKey: "DATABASE_URL" },
    });
  });

  it("redis 全默认（含 prefixKey）：镜像是带 docker.io/library/ 前缀的完整名（#451）", () => {
    expect(resolveServices({ redis: {} }, { custom: false, ecs: false })).toEqual({
      redis: { image: "docker.io/library/redis:7-alpine", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" },
    });
  });

  it("自定义值保留；用户写的短名不改写；perTicket 这个议题只解析", () => {
    expect(
      resolveServices(
        { postgres: { image: "postgres:17-alpine", mode: "perTicket", envKey: "PG_URL" }, redis: { image: "redis:7", envKey: "R_URL" } },
        { custom: false, ecs: false },
      ),
    ).toEqual({
      postgres: { image: "postgres:17-alpine", mode: "perTicket", envKey: "PG_URL" },
      redis: { image: "redis:7", mode: "shared", envKey: "R_URL", prefixKey: "REDIS_PREFIX" },
    });
  });

  it("自定义 sandbox 又声明服务：报配置错误，写明两个字段", () => {
    expect(() => resolveServices({ postgres: {} }, { custom: true, ecs: false })).toThrow("isolation.services");
    expect(() => resolveServices({ postgres: {} }, { custom: true, ecs: false })).toThrow("sandbox");
  });

  it("自定义 sandbox 带 ECS 标记（#543）：放行并照常填默认值", () => {
    expect(resolveServices({ postgres: {}, redis: { envKey: "R_URL" } }, { custom: true, ecs: true })).toEqual({
      postgres: { image: "docker.io/library/postgres:17-alpine", mode: "shared", envKey: "DATABASE_URL" },
      redis: { image: "docker.io/library/redis:7-alpine", mode: "shared", envKey: "R_URL", prefixKey: "REDIS_PREFIX" },
    });
  });

  const bad: [string, unknown, string][] = [
    ["顶层未知字段", { mysql: {} }, "isolation.services.mysql"],
    ["postgres 未知字段", { postgres: { password: "x" } }, "isolation.services.postgres.password"],
    ["redis 未知字段", { redis: { prefix: "x" } }, "isolation.services.redis.prefix"],
    ["非法 mode", { redis: { mode: "per" } }, "isolation.services.redis.mode"],
    ["空 image", { postgres: { image: "" } }, "isolation.services.postgres.image"],
    ["空 envKey", { redis: { envKey: "" } }, "isolation.services.redis.envKey"],
    ["空白 envKey", { postgres: { envKey: "  " } }, "isolation.services.postgres.envKey"],
    ["空 prefixKey", { redis: { prefixKey: "" } }, "isolation.services.redis.prefixKey"],
    ["services 不是对象", "postgres", "isolation.services 要是对象"],
    ["postgres 不是对象", { postgres: "x" }, "isolation.services.postgres 要是对象"],
  ];
  it.each(bad)("%s：报带前缀和字段路径的配置错误", (_name, raw, fragment) => {
    expect(() => resolveServices(raw, { custom: false, ecs: false })).toThrow("sandcastle.config.ts");
    expect(() => resolveServices(raw, { custom: false, ecs: false })).toThrow(fragment);
  });

  it("英文文案", () => {
    setTermLanguage("en", {});
    try {
      expect(() => resolveServices({ redis: { mode: "per" } }, { custom: false, ecs: false })).toThrow('isolation.services.redis.mode must be "shared" or "perTicket"');
      expect(() => resolveServices({ postgres: {} }, { custom: true, ecs: false })).toThrow("isolation.services declares services while a custom sandbox is configured");
      expect(() => resolveServices({ mysql: {} }, { custom: false, ecs: false })).toThrow("isolation.services.mysql is an unknown field");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("ecsServiceEnv", () => {
  it("postgres：localhost 连接串无密码（trust 认证，#500 决定 2A），键用 envKey", () => {
    expect(ecsServiceEnv(resolveServices({ postgres: { envKey: "PG_URL" } }, { custom: true, ecs: true }))).toEqual({
      PG_URL: `postgres://postgres@localhost:${SERVICE_PORTS.postgres}/postgres`,
    });
  });

  it("redis：localhost 连接串加固定前缀 sp:（同一任务一套，不按议题区分），键用 envKey 和 prefixKey", () => {
    expect(ecsServiceEnv(resolveServices({ redis: { envKey: "R_URL", prefixKey: "R_PREFIX" } }, { custom: true, ecs: true }))).toEqual({
      R_URL: `redis://localhost:${SERVICE_PORTS.redis}`,
      R_PREFIX: "sp:",
    });
  });

  it("没声明服务：空对象", () => {
    expect(ecsServiceEnv({})).toEqual({});
  });
});

describe("tenantName", () => {
  it("形状：sp_<仓库哈希 6 位>_<议题号>_<UTC 14 位时间戳>_<4 位 hex>", () => {
    expect(tenantName({ repo: "/repo/x", issue: "314", now: T0, rand: "a1b2" })).toBe(`sp_${repoHash("/repo/x")}_314_20261129123456_a1b2`);
  });

  it("main 兜底检查时议题号记 main", () => {
    expect(tenantName({ repo: "/repo/x", issue: "main", now: T0, rand: "00ff" })).toMatch(/^sp_[a-f0-9]{6}_main_20261129123456_00ff$/);
  });

  it("同一个议题：时间戳或 rand 不同，名字就不同", () => {
    const a = tenantName({ repo: "/r", issue: "314", now: T0, rand: "0000" });
    const b = tenantName({ repo: "/r", issue: "314", now: new Date(T0.getTime() + 1000), rand: "0000" });
    const c = tenantName({ repo: "/r", issue: "314", now: T0, rand: "0001" });
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("只含 [a-z0-9_] 且不超过 63 字节；超长截断后仍然如此，结尾是名字原文哈希的 8 位", () => {
    const plain = tenantName({ repo: "/repo/x", issue: "314", now: T0, rand: "abcd" });
    expect(plain).toMatch(/^[a-z0-9_]+$/);
    expect(plain.length).toBeLessThanOrEqual(63);
    const full = `sp_${repoHash("/repo/x")}_${"i".repeat(60)}_20261129123456_abcd`;
    const cut = tenantName({ repo: "/repo/x", issue: "i".repeat(60), now: T0, rand: "abcd" });
    expect(cut).toBe(`${full.slice(0, 63 - 9)}_${createHash("sha256").update(full).digest("hex").slice(0, 8)}`);
    expect(cut.length).toBe(63);
    expect(cut).toMatch(/^[a-z0-9_]+$/);
  });

  it.each([
    { issue: "314", rand: "ab-!" },
    { issue: "314", rand: "a b" },
    { issue: "314", rand: "12345" },
    { issue: "#", rand: "abcd" },
  ])("rand 不是 4 位 hex、或议题号清洗后为空时抛错：$issue / $rand", ({ issue, rand }) => {
    expect(() => tenantName({ repo: "/repo/x", issue, now: T0, rand })).toThrow(Error);
  });
});

describe("parseTenantName", () => {
  it("反解出仓库哈希和议题号", () => {
    expect(parseTenantName(`sp_${repoHash("/repo/x")}_314_20261129123456_a1b2`)).toEqual({ repoHash: repoHash("/repo/x"), issue: "314" });
    expect(parseTenantName(tenantName({ repo: "/repo/x", issue: "main", now: T0, rand: "00ff" }))).toEqual({ repoHash: repoHash("/repo/x"), issue: "main" });
  });

  it("截断名仍能反解出仓库哈希", () => {
    const name = tenantName({ repo: "/repo/x", issue: "i".repeat(60), now: T0, rand: "abcd" });
    expect(parseTenantName(name)?.repoHash).toBe(repoHash("/repo/x"));
  });

  it("不是本工具起的名字返回 undefined", () => {
    expect(parseTenantName("postgres")).toBeUndefined();
    expect(parseTenantName("")).toBeUndefined();
    expect(parseTenantName("sp_314_20261129123456_a1b2")).toBeUndefined();
    expect(parseTenantName("sp_abc12x_314_20261129123456_a1b2")).toBeUndefined();
    expect(parseTenantName("sp_abc123_my_db_20261129123456_a1b2")).toBeUndefined();
    expect(parseTenantName("sp_abc123_mydb_deadbeef")).toBeUndefined();
  });
});

describe("PostgreSQL 的 SQL", () => {
  const name = "sp_abc123_314_20261129123456_a1b2";

  it("pgTenantSql：建同名 LOGIN 角色、建同名库 owner 设为该角色、再对 PUBLIC 收权", () => {
    const sql = pgTenantSql(name, "s3cret");
    expect(sql).toContain(`CREATE ROLE "${name}" LOGIN PASSWORD 's3cret'`);
    expect(sql).toContain(`CREATE DATABASE "${name}" OWNER "${name}"`);
    expect(sql).toContain(`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC`);
  });

  it("pgTenantSql：标识符带双引号，密码字面量里的单引号双写", () => {
    expect(pgTenantSql(name, "it's")).toContain(`PASSWORD 'it''s'`);
    expect(pgTenantSql(name, "s")).toContain(`CREATE ROLE "${name}"`);
  });

  it("pgInitSql：对 postgres 和 template1 收掉 PUBLIC 的 CONNECT", () => {
    const sql = pgInitSql();
    expect(sql).toContain(`REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC`);
    expect(sql).toContain(`REVOKE CONNECT ON DATABASE "template1" FROM PUBLIC`);
  });

  it("pgDropSql：先 WITH (FORCE) 删库、再删角色", () => {
    const sql = pgDropSql(name);
    expect(sql.indexOf(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)).toBeLessThan(sql.indexOf(`DROP ROLE IF EXISTS "${name}"`));
  });

  it("pg 系 SQL 末尾补 \\q：不依赖 stdin 的 EOF，EOF 丢失时 psql 也执行完并退出（#917）", () => {
    expect(pgTenantSql(name, "s3cret").endsWith("\n\\q\n")).toBe(true);
    expect(pgInitSql().endsWith("\n\\q\n")).toBe(true);
    expect(pgDropSql(name).endsWith("\n\\q\n")).toBe(true);
  });
});

describe("Redis 的 ACL", () => {
  const name = "sp_abc123_314_20261129123456_a1b2";

  it("redisTenantAcl：只放行本租户的键和频道，权限去掉 admin / dangerous，密码在内", () => {
    const acl = redisTenantAcl(name, "s3cret");
    expect(acl).toContain(`~${name}:*`);
    expect(acl).toContain(`&${name}:*`);
    expect(acl).toContain("+@all -@admin -@dangerous");
    expect(acl).toContain(">s3cret");
    expect(acl).not.toContain("~*");
    expect(acl).not.toContain("&*");
    expect(acl).not.toContain("allkeys");
    expect(acl).not.toContain("allchannels");
  });

  it("redisInitAcl：建 sp_admin 管理用户，再把 default 关掉", () => {
    const acl = redisInitAcl("admin-pw");
    expect(acl).toContain("ACL SETUSER sp_admin ");
    expect(acl).toContain(">admin-pw");
    expect(acl).toContain("ACL SETUSER default off");
  });

  it("redisDropAcl：删掉该用户，末尾补 QUIT（#917）", () => {
    expect(redisDropAcl(name)).toBe(`ACL DELUSER ${name}\nQUIT\n`);
  });

  it("redis 系 ACL 末尾补 QUIT：不依赖 stdin 的 EOF，EOF 丢失时 redis-cli 也执行完并退出（#917）", () => {
    expect(redisTenantAcl(name, "s3cret").endsWith("\nQUIT\n")).toBe(true);
    expect(redisInitAcl("admin-pw").endsWith("\nQUIT\n")).toBe(true);
    expect(redisDropAcl(name).endsWith("\nQUIT\n")).toBe(true);
  });
});

describe("tenantEnv", () => {
  it("postgres：envKey 指向本议题的库，密码 URL 编码", () => {
    expect(
      tenantEnv("postgres", { image: "postgres:17-alpine", mode: "shared", envKey: "DATABASE_URL" }, { host: "pgsvc", name: "sp_x", password: "p@ss:w/ord" }),
    ).toEqual({ DATABASE_URL: "postgres://sp_x:p%40ss%3Aw%2Ford@pgsvc:5432/sp_x" });
  });

  it("postgres：自定义 envKey 也认", () => {
    expect(tenantEnv("postgres", { image: "p", mode: "shared", envKey: "PG_URL" }, { host: "h", name: "n", password: "pw" })).toEqual({
      PG_URL: "postgres://n:pw@h:5432/n",
    });
  });

  it("redis：连接 URL 和键前缀各占一个键，自定义都认", () => {
    expect(tenantEnv("redis", { image: "r", mode: "shared", envKey: "R_URL", prefixKey: "R_PREFIX" }, { host: "redsvc", name: "sp_x", password: "ok" })).toEqual({
      R_URL: "redis://sp_x:ok@redsvc:6379",
      R_PREFIX: "sp_x:",
    });
  });

  it("redis：默认键名是 REDIS_URL / REDIS_PREFIX", () => {
    const env = tenantEnv("redis", { image: "r", mode: "shared", envKey: "REDIS_URL", prefixKey: "REDIS_PREFIX" }, { host: "h", name: "n", password: "pw" });
    expect(Object.keys(env).sort()).toEqual(["REDIS_PREFIX", "REDIS_URL"]);
  });
});

describe("newPassword", () => {
  it("24 个 URL 安全字符，两次调用不同", () => {
    const a = newPassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(newPassword()).not.toBe(a);
  });
});


describe("reachScript", () => {
  // 本机临时端口跑真 node -e（只连 127.0.0.1，不出网）：监听中的端口应退出 0；已关闭的端口应退出非 0，
  // stderr 写明 host:port 和 ECONNREFUSED（超时也一样，让走门槛环境错误的同一条路）。
  // Run the generated script with a real node -e against local throwaway ports (loopback only, no outbound network): a listening port
  // exits 0; a closed one exits non-zero with host:port and ECONNREFUSED in stderr (a timeout too, so it takes the gate-env path).
  const runScript = (targets: { host: string; port: number }[]) => {
    try {
      execFileSync(process.execPath, ["-e", reachScript(targets, 2000)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { code: 0, stderr: "" };
    } catch (e) {
      const err = e as { status?: number; stderr?: string };
      return { code: err.status ?? -1, stderr: err.stderr ?? "" };
    }
  };
  const listenOnEphemeral = async (mode: "keep" | "close") => {
    const server = createServer();
    const port: number = await new Promise((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)));
    if (mode === "close") server.close();
    return { server, port };
  };

  it("全部连通时退出 0", async () => {
    const { server, port } = await listenOnEphemeral("keep");
    try {
      expect(runScript([{ host: "127.0.0.1", port }]).code).toBe(0);
    } finally {
      server.close();
    }
  });

  it("连不上时退出非 0，stderr 写明 host:port 和 ECONNREFUSED", async () => {
    const { server, port } = await listenOnEphemeral("close");
    await new Promise((r) => setTimeout(r, 50)); // 等操作系统真正释放端口 / wait for the OS to actually release the port
    try {
      const r = runScript([{ host: "127.0.0.1", port }]);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain("127.0.0.1");
      expect(r.stderr).toContain("ECONNREFUSED");
    } finally {
      server.close();
    }
  });
});
