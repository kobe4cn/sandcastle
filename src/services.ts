// 测试服务的声明配置与每议题租户的纯逻辑（S07a、#210 之一；ADR 0011）：resolveServices 校验 isolation.services 并填默认值，
// tenantName / parseTenantName 生成和反解租户名，pg* / redis* 渲染租户的 SQL 与 ACL 文本，tenantEnv 渲染进沙箱的环境变量。
// 本模块只有纯函数（newPassword 除外），不调 podman、不 import src/sandbox/——起容器、健康检查在 S07b 的 src/sandbox/services.ts（受保护）。
// 密码只出现在 SQL / ACL 文本里：文本由调用方经 stdin 送进容器，不进命令行参数，进程列表里看不到。
//
// Declaration config for test services plus the per-ticket tenant pure logic (S07a, part of #210; ADR 0011): resolveServices validates
// isolation.services and fills defaults, tenantName / parseTenantName generate and parse tenant names, pg* / redis* render the tenant SQL
// and ACL texts, and tenantEnv renders the env passed into the sandbox. Pure functions only (except newPassword); no podman calls and no
// src/sandbox/ imports — starting containers and health checks live in S07b's src/sandbox/services.ts (protected). Passwords appear only
// inside the SQL / ACL texts: the caller feeds those texts to the container via stdin, never as command-line arguments, so nothing shows in ps.

import { createHash, randomBytes } from "node:crypto";
import { CONFIG_FILE } from "./profile.ts";
import { t } from "./term.ts";

/** 服务种类：S07 只内置 PostgreSQL 和 Redis。 / Service kinds: S07 ships only PostgreSQL and Redis. */
export type ServiceKind = "postgres" | "redis";

/** 实例模式：shared 全项目一个容器、按租户隔离（本议题生效）；perTicket 每个议题独立实例（只解析，行为在 S07e）。 / Instance mode: shared is one container per project isolated by tenant (what this ticket wires); perTicket is one instance per ticket (parsed only, landing in S07e). */
export type ServiceMode = "shared" | "perTicket";

/**
 * 配置里 `isolation.services` 的形状（S07a、#210 之一）：全部可选，声明了哪项 sandpipe 就起哪个服务容器（S07b 起生效，本议题只解析）。
 * The shape of `isolation.services` as written in the config (S07a, part of #210): everything optional; each declared entry gets its service
 * container started by sandpipe (in effect from S07b; this ticket only parses).
 */
export type ServicesConfig = {
  /** PostgreSQL：image 默认 docker.io/library/postgres:17-alpine（完整名：Ubuntu 自带的 Podman 没配 unqualified-search-registries，短名起不来，#451），envKey 默认 DATABASE_URL。 / PostgreSQL: image defaults to docker.io/library/postgres:17-alpine (fully qualified: Ubuntu's stock Podman has no unqualified-search-registries, where short names fail, #451), envKey to DATABASE_URL. */
  postgres?: { image?: string; mode?: ServiceMode; envKey?: string };
  /** Redis：image 默认 docker.io/library/redis:7-alpine（完整名，同 postgres），envKey 默认 REDIS_URL，prefixKey 默认 REDIS_PREFIX。 / Redis: image defaults to docker.io/library/redis:7-alpine (fully qualified, same as postgres), envKey to REDIS_URL, prefixKey to REDIS_PREFIX. */
  redis?: { image?: string; mode?: ServiceMode; envKey?: string; prefixKey?: string };
};

/**
 * 解析后的服务配置：声明的项都填好默认值（postgres：image docker.io/library/postgres:17-alpine、envKey DATABASE_URL；redis：
 * image docker.io/library/redis:7-alpine、envKey REDIS_URL、prefixKey REDIS_PREFIX；mode 两边都默认 shared）。没声明的项键不存在。
 * The resolved services: every declared entry has its defaults filled in (postgres: image docker.io/library/postgres:17-alpine, envKey
 * DATABASE_URL; redis: image docker.io/library/redis:7-alpine, envKey REDIS_URL, prefixKey REDIS_PREFIX; mode defaults to shared for
 * both). Undeclared entries have no key.
 */
export type ResolvedServices = {
  postgres?: { image: string; mode: ServiceMode; envKey: string };
  redis?: { image: string; mode: ServiceMode; envKey: string; prefixKey: string };
};

/** 租户名的输入：repo 是宿主机上的仓库路径，issue 是议题号（main 上的兜底检查记 "main"），now / rand 注入以便测试。 / Tenant-name inputs: repo is the repo path on the host, issue the ticket number ("main" for the fallback check on main), now / rand injected for tests. */
export type TenantNameInput = { repo: string; issue: string; now: Date; rand: string };

/**
 * 校验并解析 isolation.services：填默认值；未知字段、非法 mode、空 image / envKey / prefixKey 报带字段路径的配置错误
 * （写法照 profile.ts 的 resolveAgentApp）。配了自定义 sandbox 又声明服务也报错：服务要用仓库内的 provider（ADR 0011）；
 * 带 ECS 标记的自定义沙箱例外（#543，ADR 0011 的 ECS 例外）——服务改为同任务辅助容器，照常解析。
 * 没声明（undefined）时返回空对象，resolveProject 不往 isolation 上加 services 键。
 * Validates and resolves isolation.services: fills defaults; unknown fields, a bad mode, empty image / envKey / prefixKey throw config
 * errors naming the field path (mirroring resolveAgentApp in profile.ts). Declaring services together with a custom sandbox also throws:
 * services require the in-repo provider (ADR 0011) — except a custom sandbox carrying the ECS marker (#543, ADR 0011's ECS
 * exception), where services become same-task sidecars and resolve as usual. When unset, returns an empty object and
 * resolveProject adds no services key.
 */
export function resolveServices(raw: unknown, sandbox: { custom: boolean; ecs: boolean }): ResolvedServices {
  if (raw === undefined) return {};
  const bad = (message: string): never => {
    throw new Error(`${CONFIG_FILE}${t("：", ": ")}${message}`);
  };
  if (sandbox.custom && !sandbox.ecs) {
    bad(t("isolation.services 声明了服务，但配置了自己的 sandbox：服务要用仓库内的 provider（ADR 0011）", "isolation.services declares services while a custom sandbox is configured: services require the in-repo provider (ADR 0011)"));
  }
  // 未知键检查照 resolveRunPolicy（sandbox/policy.ts）的 onlyKeys 抄写，不 import 它：本模块不依赖 src/sandbox/。
  // The unknown-key check is transcribed from onlyKeys in resolveRunPolicy (sandbox/policy.ts), not imported: this module doesn't depend on src/sandbox/.
  const onlyKeys = (at: string, value: unknown, allowed: readonly string[]): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return bad(t(`${at} 要是对象`, `${at} must be an object`));
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) return bad(t(`${at}.${key} 是未知字段`, `${at}.${key} is an unknown field`));
    }
    return value as Record<string, unknown>;
  };
  const str = (at: string, value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim() === "") return bad(t(`${at} 要是非空字符串`, `${at} must be a non-empty string`));
    return value;
  };
  const mode = (at: string, value: unknown): ServiceMode => {
    if (value === undefined) return "shared";
    if (value !== "shared" && value !== "perTicket") return bad(t(`${at} 要是 "shared" 或 "perTicket"`, `${at} must be "shared" or "perTicket"`));
    return value;
  };
  const root = onlyKeys("isolation.services", raw, ["postgres", "redis"]);
  const resolved: ResolvedServices = {};
  if (root.postgres !== undefined) {
    const at = "isolation.services.postgres";
    const pg = onlyKeys(at, root.postgres, ["image", "mode", "envKey"]);
    resolved.postgres = {
      image: str(`${at}.image`, pg.image) ?? "docker.io/library/postgres:17-alpine",
      mode: mode(`${at}.mode`, pg.mode),
      envKey: str(`${at}.envKey`, pg.envKey) ?? "DATABASE_URL",
    };
  }
  if (root.redis !== undefined) {
    const at = "isolation.services.redis";
    const rd = onlyKeys(at, root.redis, ["image", "mode", "envKey", "prefixKey"]);
    resolved.redis = {
      image: str(`${at}.image`, rd.image) ?? "docker.io/library/redis:7-alpine",
      mode: mode(`${at}.mode`, rd.mode),
      envKey: str(`${at}.envKey`, rd.envKey) ?? "REDIS_URL",
      prefixKey: str(`${at}.prefixKey`, rd.prefixKey) ?? "REDIS_PREFIX",
    };
  }
  return resolved;
}

/** 完整租户名：sp_<仓库哈希>_<议题号>_<14 位时间戳>_<4 位 hex>；截断名（超 63 字节时）结尾换成 _<原文哈希 8 位>。 / A full tenant name: sp_<repo hash>_<issue>_<14-digit timestamp>_<4 hex>; a truncated one (over 63 bytes) ends in _<8-hex hash of the original>. */
const FULL_NAME = /^sp_([a-f0-9]{6})_([a-z0-9]+)_(\d{14})_([a-f0-9]{4})$/;
/** 截断租户名：长度一定正好 63（parseTenantName 先查长度），中段可能被截掉一截（仍含 _），结尾是原文哈希 8 位。 / A truncated tenant name: always exactly 63 long (parseTenantName checks that first); the middle may be cut short (still has _) and the tail is the 8-hex original hash. */
const CUT_NAME = /^sp_([a-f0-9]{6})_([a-z0-9_]+)_([a-f0-9]{8})$/;

/**
 * 每议题租户的名字（ADR 0011）：`sp_<仓库路径 sha256 前 6 位>_<议题号>_<UTC yyyymmddHHMMss>_<rand 4 位 hex>`，同一个议题两次调用只要
 * 时间戳或 rand 不同就不同。rand 不是 4 位 hex、议题号清洗后为空时抛错。议题号只留小写字母数字（runId 是议题号或 "main"），名字整体只含 [a-z0-9_]；超过 63 字节（PG 角色名上限）
 * 时截断再接 `_` 加名字原文的 sha256 前 8 位，最终仍不超过 63、不同的长名字仍然不同。
 * The per-ticket tenant's name (ADR 0011): `sp_<first 6 hex of the repo path's sha256>_<issue>_<UTC yyyymmddHHMMss>_<4-hex rand>`; two calls
 * for one ticket differ whenever the timestamp or rand differs; it throws if rand isn't 4 hex digits or the issue cleans to empty. The issue keeps lowercase alphanumerics only (runId is the ticket number or
 * "main"), so the whole name stays [a-z0-9_]; over 63 bytes (PostgreSQL's role-name limit) it's truncated and suffixed with `_` plus the first
 * 8 hex of the original name's sha256, staying within 63 and keeping distinct long names distinct.
 */
export function tenantName({ repo, issue, now, rand }: TenantNameInput): string {
  const hash = createHash("sha256").update(repo).digest("hex").slice(0, 6);
  const id = issue.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!/^[0-9a-f]{4}$/i.test(rand)) throw new Error(t(`租户名的 rand 必须是 4 位 hex，收到 ${JSON.stringify(rand)}`, `a tenant name's rand must be 4 hex digits, got ${JSON.stringify(rand)}`));
  if (id === "") throw new Error(t(`租户名的议题号去掉非字母数字后为空：${JSON.stringify(issue)}`, `a tenant name's issue is empty after dropping non-alphanumerics: ${JSON.stringify(issue)}`));
  const p2 = (n: number) => String(n).padStart(2, "0");
  const ts = `${now.getUTCFullYear()}${p2(now.getUTCMonth() + 1)}${p2(now.getUTCDate())}${p2(now.getUTCHours())}${p2(now.getUTCMinutes())}${p2(now.getUTCSeconds())}`;
  let name = `sp_${hash}_${id}_${ts}_${rand.toLowerCase()}`;
  if (name.length > 63) name = `${name.slice(0, 63 - 9)}_${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
  return name;
}

/**
 * 反解租户名：能认出的返回仓库哈希和议题号（截断名的议题号可能被截掉一截，仓库哈希仍可反解，回收只靠它）；不是本工具起的名字返回 undefined。
 * Parse a tenant name: a recognized one yields the repo hash and issue (a truncated name's issue may be cut short — the repo hash still
 * parses, which is all recovery needs); a name this tool didn't generate yields undefined.
 */
export function parseTenantName(name: string): { repoHash: string; issue: string } | undefined {
  const full = FULL_NAME.exec(name);
  if (full) return { repoHash: full[1]!, issue: full[2]! };
  const cut = name.length === 63 ? CUT_NAME.exec(name) : null;
  if (cut) return { repoHash: cut[1]!, issue: cut[2]! };
  return undefined;
}

// PG 标识符一律双引号、字符串字面量里的单引号双写：租户名本身只含 [a-z0-9_]，引号是防御（议题的 watch out）。
// PG identifiers are always double-quoted and single quotes in literals doubled: tenant names themselves are [a-z0-9_] only, the quoting is defensive (the ticket's watch out).
const pgIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;
const pgLit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * 建一个租户的 SQL（整段经 stdin 送进容器）：建同名 LOGIN 角色、建同名库并把 owner 设为该角色，再 `REVOKE ALL ON DATABASE …
 * FROM PUBLIC`——别的角色（含 PUBLIC）连不上这个库，账号只能进自己议题的库（#210 原验收 2）。
 * The SQL that creates one tenant (fed to the container via stdin as a whole): create the same-named LOGIN role, create the same-named
 * database with the role as owner, then `REVOKE ALL ON DATABASE … FROM PUBLIC` — no other role (PUBLIC included) connects to it, so an
 * account only reaches its own ticket's database (#210's original acceptance 2). Ends with `\q` (#917): exiting doesn't rely on stdin's
 * EOF — macOS's `podman exec -i` occasionally fails to pass the EOF into the container, and psql without it stalls on the unterminated
 * last line.
 */
export function pgTenantSql(name: string, password: string): string {
  const id = pgIdent(name);
  return [
    `CREATE ROLE ${id} LOGIN PASSWORD ${pgLit(password)};`,
    `CREATE DATABASE ${id} OWNER ${id};`,
    `REVOKE ALL ON DATABASE ${id} FROM PUBLIC;`,
  ].join("\n") + "\n\\q\n";
}

/**
 * 服务容器启动后执行一次的 SQL：对 `postgres` 和 `template1` 两个库 `REVOKE CONNECT … FROM PUBLIC`——没认证的会话连默认库都进不来，
 * 新库默认继承 template1 的 PUBLIC 权限，收掉后即使漏建租户的 REVOKE 也不放行。
 * The SQL run once after the service container starts: `REVOKE CONNECT … FROM PUBLIC` on both `postgres` and `template1` — unauthenticated
 * sessions can't even reach the default databases, and new databases inherit template1's PUBLIC privileges, so a missing per-tenant REVOKE
 * still grants nothing. Ends with `\q` (#917): exiting doesn't rely on stdin's EOF (macOS's `podman exec -i` occasionally drops it).
 */
export function pgInitSql(): string {
  return ["postgres", "template1"].map((db) => `REVOKE CONNECT ON DATABASE ${pgIdent(db)} FROM PUBLIC;`).join("\n") + "\n\\q\n";
}

/**
 * 删一个租户的 SQL：先 `DROP DATABASE IF EXISTS … WITH (FORCE)`（踢掉残留连接，库不删角色也删不掉），再 `DROP ROLE IF EXISTS`。
 * 交付结束和创建中途逆序回收都用它，幂等。
 * The SQL that drops one tenant: `DROP DATABASE IF EXISTS … WITH (FORCE)` first (kicks lingering connections; the role can't drop while
 * its database exists), then `DROP ROLE IF EXISTS`. Used both at delivery end and in reverse-order rollback mid-creation; idempotent.
 * Ends with `\q` (#917): exiting doesn't rely on stdin's EOF (macOS's `podman exec -i` occasionally drops it).
 */
export function pgDropSql(name: string): string {
  const id = pgIdent(name);
  return [`DROP DATABASE IF EXISTS ${id} WITH (FORCE);`, `DROP ROLE IF EXISTS ${id};`].join("\n") + "\n\\q\n";
}

/**
 * 建一个租户的 Redis ACL 规则：`reset` 打头保证重复执行收敛到同一定义；只放行 `~<name>:*` 和 `&<name>:*`（不带 allkeys /
 * allchannels，键和频道都只到本租户的前缀），命令权限 `+@all -@admin -@dangerous`。密码以 `>` 规则出现，只在文本里。
 * The Redis ACL rule that creates one tenant: leading `reset` so reruns converge; only `~<name>:*` and `&<name>:*` are permitted (no
 * allkeys / allchannels — keys and channels stay within the tenant's prefix), with command permissions `+@all -@admin -@dangerous`.
 * The password appears as a `>` rule, inside the text only. Ends with `QUIT` (#917): exiting doesn't rely on stdin's EOF (macOS's
 * `podman exec -i` occasionally drops it), and callers already compose `AUTH …` ahead of this text.
 */
export function redisTenantAcl(name: string, password: string): string {
  return `ACL SETUSER ${name} reset on >${password} ~${name}:* &${name}:* +@all -@admin -@dangerous\nQUIT\n`;
}

/**
 * 服务容器启动后执行一次的 ACL：建 `sp_admin` 管理用户（全权限，后续建删租户都走它），再把 `default` 用户关掉——Redis 不允许删
 * default，只能 off；关掉后没有账号能匿名连上。
 * The ACL run once after the service container starts: create the `sp_admin` management user (full permissions; later tenant create/drop
 * goes through it), then turn the `default` user off — Redis refuses to delete default, so off is the only option; once off, no anonymous
 * connections remain. Ends with `QUIT` (#917): exiting doesn't rely on stdin's EOF (macOS's `podman exec -i` occasionally drops it).
 */
export function redisInitAcl(adminPassword: string): string {
  return [`ACL SETUSER sp_admin reset on >${adminPassword} ~* &* +@all`, "ACL SETUSER default off"].join("\n") + "\nQUIT\n";
}

/** 删一个租户的 ACL：删掉该用户（键随交付清理，不在 ACL 层回收）；末尾补 `QUIT`，不依赖 stdin 的 EOF 退出（#917）。 / The ACL that drops one tenant: delete the user (keys are reclaimed with the delivery, not at the ACL layer); ends with `QUIT` so exiting doesn't rely on stdin's EOF (#917). */
export function redisDropAcl(name: string): string {
  return `ACL DELUSER ${name}\nQUIT\n`;
}

/** tenantEnv 的第三参：host 是服务在沙箱网络里的 DNS 名，name / password 是租户的。 / tenantEnv's third argument: host is the service's DNS name on the sandbox network; name / password belong to the tenant. */
export type TenantEnvOpts = { host: string; name: string; password: string };

/**
 * 租户进沙箱的环境变量：postgres 一项 `<envKey>` = `postgres://<name>:<urlencoded 密码>@<host>:5432/<name>`；redis 两项
 * `<envKey>` = `redis://…@<host>:6379` 和 `<prefixKey>` = `<name>:`（键前缀）。密码 URL 编码进连接串。
 * The tenant's env for the sandbox: postgres is one entry, `<envKey>` = `postgres://<name>:<urlencoded password>@<host>:5432/<name>`;
 * redis is two, `<envKey>` = `redis://…@<host>:6379` and `<prefixKey>` = `<name>:` (the key prefix). The password is URL-encoded into the URL.
 */
export function tenantEnv(kind: "postgres", cfg: NonNullable<ResolvedServices["postgres"]>, opts: TenantEnvOpts): Record<string, string>;
export function tenantEnv(kind: "redis", cfg: NonNullable<ResolvedServices["redis"]>, opts: TenantEnvOpts): Record<string, string>;
// 实现签名放宽 prefixKey 为可选（对外两个重载仍要求填好）；kind 判成 postgres 后只剩 redis 一条路。
// The implementation signature loosens prefixKey to optional (the two public overloads still require it filled in); after the postgres check only the redis path remains.
export function tenantEnv(kind: ServiceKind, cfg: { envKey: string; prefixKey?: string }, opts: TenantEnvOpts): Record<string, string> {
  const { host, name, password } = opts;
  const pw = encodeURIComponent(password);
  if (kind === "postgres") return { [cfg.envKey]: `postgres://${name}:${pw}@${host}:${SERVICE_PORTS.postgres}/${name}` };
  return { [cfg.envKey]: `redis://${name}:${pw}@${host}:${SERVICE_PORTS.redis}`, [cfg.prefixKey ?? "REDIS_PREFIX"]: `${name}:` };
}

/** 服务在沙箱网络里的端口：连接串（tenantEnv）和可达检查（reachScript）用同一个值，写死不进配置。 / Each service's port on the sandbox network: connection strings (tenantEnv) and the reachability check (reachScript) share one value; hardcoded, not configurable. */
export const SERVICE_PORTS: Record<ServiceKind, number> = { postgres: 5432, redis: 6379 };

/**
 * ECS 沙箱下声明服务时进沙箱的环境变量（#543，ADR 0011 的 ECS 例外）：服务是同一任务里的辅助容器，和执行容器共享
 * localhost（Fargate 同任务的容器共用一个网络命名空间），端口用 SERVICE_PORTS。postgres 按 #500 决定 2A 走 trust 认证、
 * 无密码——只覆盖同任务 localhost，不产生凭据；redis 无 ACL，键前缀固定 `sp:`（同一任务一套，不按议题区分）。没声明的服务
 * 不出键，一个都没声明返回空对象。
 * The env passed into the sandbox when services are declared under the ECS sandbox (#543, ADR 0011's ECS exception): the services
 * are sidecar containers in the same task, sharing localhost with the exec container (containers of one Fargate task share a
 * network namespace), ports from SERVICE_PORTS. postgres follows #500 decision 2A with trust auth and no password — it covers
 * same-task localhost only, so no credentials exist; redis has no ACL, and the key prefix is the fixed `sp:` (one set per task,
 * not per ticket). Undeclared services contribute no keys; with none declared this returns an empty object.
 */
export function ecsServiceEnv(services: ResolvedServices): Record<string, string> {
  const env: Record<string, string> = {};
  if (services.postgres) env[services.postgres.envKey] = `postgres://postgres@localhost:${SERVICE_PORTS.postgres}/postgres`;
  if (services.redis) {
    env[services.redis.envKey] = `redis://localhost:${SERVICE_PORTS.redis}`;
    env[services.redis.prefixKey] = "sp:";
  }
  return env;
}

/** 租户 / 管理员密码：18 字节 base64url，24 个 URL 安全字符（ADR 0011：只在内存里，不落盘）。 / Tenant / admin password: 18 bytes as base64url — 24 URL-safe characters (ADR 0011: memory only, never on disk). */
export function newPassword(): string {
  return randomBytes(18).toString("base64url");
}

/** reachScript 的输入：host 是服务在沙箱网络里的 DNS 名，port 是服务端口。 / reachScript's input: host is the service's DNS name on the sandbox network, port the service port. */
export type ReachTarget = { host: string; port: number };

/**
 * 沙箱内可达检查的脚本（S07c、ADR 0011；给 `node -e` 用）：对每个 target 做 TCP 连接（timeoutMs 超时，各自并行），连不上或超时的把
 * `host:port` 和 ECONNREFUSED 字样写进 stderr——ECONNREFUSED 是门槛环境类错误（GATE_ENV_DEFAULT）的既有标记，超时也带上，让
 * 「容器没就绪」和「检查超时」走同一条不进 fix 会话的重跑路径。有失败 exit 1，全部连通 exit 0。只依赖 node:net，字符串一律双引号，
 * 不出现单引号（调用方按 shell 单引号包进命令行，不用再转义）。
 * The script for the in-sandbox reachability check (S07c, ADR 0011; run via `node -e`): TCP-connects to each target (timeoutMs each, in
 * parallel); a failure or timeout writes `host:port` plus the literal ECONNREFUSED to stderr — ECONNREFUSED is the existing marker for
 * gate environment errors (GATE_ENV_DEFAULT), kept for timeouts too so "container not ready" and "check timed out" take the same rerun
 * path that never opens a fix session. Any failure exits 1, all reachable exits 0. Depends only on node:net, every string uses double
 * quotes and no single quote appears (the caller wraps it in shell single quotes without further escaping).
 */
export function reachScript(targets: readonly ReachTarget[], timeoutMs = 5000): string {
  return [
    `const net = require("node:net");`,
    `const targets = ${JSON.stringify(targets)};`,
    `const probe = ({ host, port }) => new Promise((resolve) => {`,
    `  const s = net.connect({ host, port, timeout: ${Number(timeoutMs)} });`,
    `  const stop = (why) => { s.destroy(); resolve(why); };`,
    `  s.on("error", (e) => stop(e.code || String(e)));`,
    `  s.on("timeout", () => stop("ETIMEDOUT"));`,
    `  s.on("connect", () => stop(null));`,
    `});`,
    `(async () => {`,
    `  const bad = (await Promise.all(targets.map(async (t) => ({ t, why: await probe(t) }))))`,
    `    .filter((x) => x.why !== null).map((x) => x.t.host + ":" + x.t.port + " ECONNREFUSED (" + x.why + ")");`,
    `  if (bad.length) { for (const l of bad) console.error(l); process.exit(1); }`,
    `  process.exit(0);`,
    `})();`,
  ].join("\n");
}
