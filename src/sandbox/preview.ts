// 动态预览（S11d，#285，ADR 0008）：维护者按需用 `sandpipe preview <议题号>` 打开某个议题正在跑的沙箱里的应用。
// 宿主机不直接连沙箱（internal 网络没有宿主路由，podman.ts 也不暴露端口），而是另起一个预览网关容器：它接沙箱所在的网络
// （internal 网络时另接普通网络 sandpipe-egress，端口映射才通），只在宿主机 127.0.0.1 的随机端口上映射出来，
// 校验一次性 token 后把请求转给沙箱里的应用。
// - 鉴权：token 是 32 字节随机数，只打印给运行命令的人一次；网关只拿到它的 sha256（容器 env 里只有哈希）。
//   第一次带 ?sandpipe_token= 访问时换成 HttpOnly cookie，之后每个请求（含 WebSocket 升级）都校验；转给应用前去掉这个 cookie，
//   以及控制台的会话 cookie sandpipe_ui_*（浏览器的 cookie 不分端口，沙箱里的应用不可信，#1398）。
// - 有效期：ttlMinutes（默认 60，最多 1440）。到期后所有请求回 410 并记 EXPIRED，宽限 5 分钟后网关自己退出（--rm，容器随之删除）。
// - 撤销：`sandpipe preview <议题号> --close` 删掉网关，token 立即失效。
// - 任务结束：沙箱关闭时（podman.ts 的 close 和进程退出钩子）连同它的预览网关一起删——应用本来就在沙箱里，沙箱没了预览也就没了。
// - 访问记录：网关每个请求打一行 AUTH / ALLOW / DENY / EXPIRED（podman logs 可查），用作 ADR 0008 的真实容器证据。
//
// ECS 沙箱下（E3a-4，#546，#500 决定 3A、4）没有网关也不带 token：preview 按任务标签（sandpipe.repo + sandpipe.issue，
// ecs.ts 的 findPreviewTask / previewFinderOf）找到本仓库这个议题正在跑的任务，取它的私有 IP 和任务 ID，从控制机按 TCP 等
// 端口通（60 秒）后直接打印 http://<私有IP>:<端口>——地址只在控制进程所在的 VPC 内可达，任务停止后自然失效；--close 无
// 网关可关，只打印一句说明。配了 preview.command 时（E3a-5，#553，方案 A）先读令牌文件（ecs-token-file.ts——执行服务令牌
// 的明文一份、仅本用户可读，只在建任务的那台机器、那个用户下才有），经执行服务在任务里后台起应用（setsid 脱离进程组、
// 输出重定向到 /tmp/sandpipe-preview.log），再照旧探测、打印地址；读不到令牌报中英错误，不退回只打印说明的旧行为。
// 起命令的 /exec 请求带上按 isolation.services 推出的服务连接变量（ecsServiceEnv，与 implement 阶段同值，#565）；
// .env 与 isolation.env(runId) 的变量不带——taskEnv 可能含秘密、不落盘（ADR 0015）。
//
// Dynamic preview (S11d, #285, ADR 0008): the maintainer opens, on demand, the app running in a ticket's live sandbox with
// `sandpipe preview <issue>`. The host never connects to the sandbox directly (internal networks have no host route and
// podman.ts publishes no ports); instead a preview gateway container joins the sandbox's network (plus the ordinary
// sandpipe-egress network when that network is internal, so port publishing works), is published only on a random port of
// the host's 127.0.0.1, and forwards to the app once a one-time token checks out.
// - Auth: the token is 32 random bytes printed once to whoever ran the command; the gateway only gets its sha256 (only the
//   hash is in the container env). The first visit with ?sandpipe_token= swaps it for an HttpOnly cookie, checked on every
//   later request (WebSocket upgrades too); the cookie is stripped before forwarding to the app, and so is the console's session
//   cookie sandpipe_ui_* (browser cookies ignore ports and the app in the sandbox is untrusted, #1398).
// - Lifetime: ttlMinutes (default 60, at most 1440). After expiry every request gets 410 and logs EXPIRED; after a 5-minute
//   grace the gateway exits on its own (--rm removes the container).
// - Revocation: `sandpipe preview <issue> --close` removes the gateway and the token stops working at once.
// - Task end: when a sandbox closes (podman.ts's close and the exit hook) its preview gateway goes with it — the app lives in
//   the sandbox, so without the sandbox there is nothing to preview.
// - Access log: the gateway logs one AUTH / ALLOW / DENY / EXPIRED line per request (see podman logs), the real-container
//   evidence ADR 0008 asks for.
//
// Under the ECS sandbox (E3a-4, #546, #500 decisions 3A and 4) there is no gateway and no token: preview finds this
// repository's running task for the ticket by its tags (sandpipe.repo + sandpipe.issue, ecs.ts's findPreviewTask /
// previewFinderOf), takes the task's private IP and task ID, waits for the port over TCP from the control machine (60
// seconds) and prints http://<private-IP>:<port> — the address is reachable only inside the control process's VPC and
// dies with the task; --close has no gateway to remove and only prints a note. With preview.command configured
// (E3a-5, #553, option A) the token file is read first (ecs-token-file.ts — one copy of the exec service token's
// plaintext, readable only by this user, and present only on the machine and under the user that created the task), the
// app starts in the background over the exec service (setsid out of the process group, output redirected to
// /tmp/sandpipe-preview.log), then the port is probed and the address printed as before; a missing token throws the
// zh/en error — no fallback to the old note-only behavior. The /exec request that starts the command carries the
// service connection variables derived from isolation.services (ecsServiceEnv, the same values as in the implement
// phase, #565); the .env and isolation.env(runId) vars don't ride along — taskEnv may hold secrets and never lands
// anywhere (ADR 0015).
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { connect as netConnect } from "node:net";
import { join } from "node:path";
import { flagValue } from "../cli-args.ts";
import { t } from "../term.ts";
import { withEnvFile } from "./env-file.ts";
import { shellQuote } from "../shell.ts";
import { EGRESS_NETWORK } from "./network.ts";
// ecs-token-file.ts 只导入 node 内置模块和 ../term.ts，值导入不会成环（不能 import ecs.ts / profile.ts，原因见 preview() 里）。
// ecs-token-file.ts imports only node built-ins and ../term.ts, so the value import makes no cycle (importing ecs.ts /
// profile.ts is out — see the note in preview()).
import { readEcsToken, tokenDir } from "./ecs-token-file.ts";
// services.ts 也只能 import type（它值导入 profile.ts、profile.ts 又值导入本文件，静态值导入会成环，同 ecs.ts），值在 preview() 里动态取。
// services.ts is import-type only too (it value-imports profile.ts which value-imports this file — the same cycle as
// ecs.ts); values come in through a dynamic import in preview().
import type { ResolvedServices } from "../services.ts";

/** 配置里的 preview。 / The preview config. */
export type PreviewConfig = {
  /** 应用在沙箱里监听的端口（要监听 0.0.0.0，网关从另一个容器连过来）。 / The port the app listens on in the sandbox (must listen on 0.0.0.0; the gateway connects from another container). */
  port: number;
  /** 可选：在沙箱里后台起应用的命令；不配就要求应用已经在跑。 / Optional: the command that starts the app in the background in the sandbox; unset means the app must already be running. */
  command?: string;
  /** token 有效期（分钟），默认 60，最多 1440。 / Token lifetime in minutes, default 60, at most 1440. */
  ttlMinutes?: number;
};

export const DEFAULT_TTL_MIN = 60;
export const MAX_TTL_MIN = 1440;
/** 网关在容器里监听的端口。 / The port the gateway listens on inside its container. */
export const GATEWAY_PORT = 8080;
/** 到期后网关再留多久（回 410、记 EXPIRED）才退出。 / How long the gateway lingers after expiry (answering 410, logging EXPIRED) before exiting. */
export const GRACE_MS = 5 * 60_000;

/**
 * 校验并带出 preview（不配就是 undefined）。字段路径写进错误信息。
 * Validates and carries preview (undefined when unset). Field paths go into the error messages.
 */
export function resolvePreview(raw: unknown): PreviewConfig | undefined {
  if (raw === undefined) return undefined;
  const bad = (zh: string, en: string): never => {
    throw new Error(t(`配置错误：${zh}`, `Config error: ${en}`));
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) bad("preview 要是对象", "preview must be an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!["port", "command", "ttlMinutes"].includes(k)) bad(`preview 不认识 ${k}（只有 port / command / ttlMinutes）`, `preview has no ${k} (only port / command / ttlMinutes)`);
  if (!Number.isInteger(o.port) || (o.port as number) < 1 || (o.port as number) > 65535) bad("preview.port 要是 1–65535 的整数", "preview.port must be an integer in 1–65535");
  if (o.command !== undefined && (typeof o.command !== "string" || o.command.trim() === "")) bad("preview.command 要是非空字符串", "preview.command must be a non-empty string");
  if (o.ttlMinutes !== undefined && (!Number.isInteger(o.ttlMinutes) || (o.ttlMinutes as number) < 1 || (o.ttlMinutes as number) > MAX_TTL_MIN)) {
    bad(`preview.ttlMinutes 要是 1–${MAX_TTL_MIN} 的整数`, `preview.ttlMinutes must be an integer in 1–${MAX_TTL_MIN}`);
  }
  return { port: o.port as number, ...(o.command !== undefined ? { command: o.command as string } : {}), ...(o.ttlMinutes !== undefined ? { ttlMinutes: o.ttlMinutes as number } : {}) };
}

/** 沙箱容器对应的预览网关名（close 时按名字删）。 / The preview gateway name for a sandbox container (close removes it by name). */
export function previewName(sandbox: string): string {
  return `sandpipe-preview-${sandbox.replace(/^sandcastle-/, "")}`;
}

/** 新 token 和它的 sha256。 / A fresh token and its sha256. */
export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: createHash("sha256").update(token).digest("hex") };
}

export const GATEWAY_SOURCE = `"use strict";
const http = require("node:http");
const net = require("node:net");
const crypto = require("node:crypto");
const HASH = process.env.TOKEN_SHA256 || "";
const EXP = Number(process.env.EXPIRES_AT);
const [TH, TP] = (process.env.TARGET || "").split(":");
const C = "sandpipe_preview";
// 控制台的会话 cookie 叫 sandpipe_ui_<端口>（src/console/server.ts 的 cookieName，#1381）：浏览器的 cookie 不分端口，开过控制台的浏览器会把它一起带到这里；
// 沙箱里的应用不可信，转发前按前缀把这类 cookie 整段剥掉，控制台 token 不交给它（#1398）。这段脚本跑在网关容器里、引不到那个模块，名字在这里写死。
// The console's session cookie is sandpipe_ui_<port> (cookieName in src/console/server.ts, #1381): browser cookies ignore ports, so a browser that
// has opened the console sends it here too. The app in the sandbox is untrusted, so every cookie under that prefix is dropped before forwarding
// and the console token never reaches it (#1398). This script runs inside the gateway container and cannot import that module, hence the literal name.
const UI = "sandpipe_ui_";
const log = (s) => console.log(new Date().toISOString() + " " + s);
const ok = (tok) => {
  if (!tok || !HASH) return false;
  const a = Buffer.from(crypto.createHash("sha256").update(tok).digest("hex"));
  const b = Buffer.from(HASH);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const cookieOf = (h) => { const m = /(?:^|;\\s*)sandpipe_preview=([^;]+)/.exec(h || ""); return m ? m[1] : ""; };
// 转给应用前按「;」拆开、每段去掉首尾空白，再丢掉预览 cookie 和控制台会话 cookie；剩下的拼回去，一个不剩回 undefined（调用方据此不带 cookie 头）。
// Before forwarding to the app: split on ";", trim each piece, drop the preview cookie and the console session cookies; join what is left,
// or return undefined when nothing remains (the callers then send no cookie header).
const strip = (h) => { const v = (h || "").split(";").map((p) => p.trim()).filter((p) => p && !p.startsWith(C + "=") && !p.startsWith(UI)).join("; "); return v || undefined; };
const expired = () => !(Date.now() < EXP);
const pathOf = (url) => (url || "/").split("?")[0];
const server = http.createServer((req, res) => {
  const p = pathOf(req.url);
  if (expired()) { log("EXPIRED " + req.method + " " + p); res.writeHead(410, { "content-type": "text/plain" }); res.end("sandpipe preview: expired\\n"); return; }
  const u = new URL(req.url || "/", "http://x");
  const q = u.searchParams.get("sandpipe_token");
  if (q !== null) {
    if (!ok(q)) { log("DENY " + req.method + " " + p + " bad-token"); res.writeHead(401, { "content-type": "text/plain" }); res.end("sandpipe preview: bad token\\n"); return; }
    u.searchParams.delete("sandpipe_token");
    log("AUTH " + p);
    const age = Math.max(1, Math.floor((EXP - Date.now()) / 1000));
    res.writeHead(302, { "set-cookie": C + "=" + q + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + age, location: u.pathname + u.search });
    res.end();
    return;
  }
  if (!ok(cookieOf(req.headers.cookie))) { log("DENY " + req.method + " " + p + " no-token"); res.writeHead(401, { "content-type": "text/plain" }); res.end("sandpipe preview: open the link with ?sandpipe_token=\\n"); return; }
  log("ALLOW " + req.method + " " + p);
  const headers = { ...req.headers, cookie: strip(req.headers.cookie) };
  if (headers.cookie === undefined) delete headers.cookie;
  const up = http.request({ host: TH, port: Number(TP), method: req.method, path: req.url, headers }, (r) => { res.writeHead(r.statusCode || 502, r.headers); r.pipe(res); });
  up.on("error", (e) => { log("FAIL " + p + " " + e.code); if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }); res.end("sandpipe preview: app not reachable (" + e.code + ")\\n"); });
  req.pipe(up);
});
server.on("upgrade", (req, sock, head) => {
  const p = pathOf(req.url);
  if (expired() || !ok(cookieOf(req.headers.cookie))) { log((expired() ? "EXPIRED" : "DENY") + " UPGRADE " + p); sock.end("HTTP/1.1 401 Unauthorized\\r\\n\\r\\n"); return; }
  log("ALLOW UPGRADE " + p);
  const up = net.connect(Number(TP), TH, () => {
    const lines = [req.method + " " + req.url + " HTTP/1.1"];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      let v = req.rawHeaders[i + 1];
      if (k.toLowerCase() === "cookie") { v = strip(v); if (v === undefined) continue; }
      lines.push(k + ": " + v);
    }
    up.write(lines.join("\\r\\n") + "\\r\\n\\r\\n");
    if (head && head.length) up.write(head);
    up.pipe(sock);
    sock.pipe(up);
  });
  up.on("error", () => sock.destroy());
  sock.on("error", () => up.destroy());
});
setTimeout(() => { log("CLOSED ttl"); process.exit(0); }, Math.max(0, EXP - Date.now()) + ${GRACE_MS});
server.listen(Number(process.env.PORT || ${GATEWAY_PORT}), () => log("listening"));
`;

/**
 * podman run 起网关的参数（纯函数，测试直接断言）：--rm（自己退出就删）、只映射到宿主机 127.0.0.1 的随机端口，
 * 和出口代理一样非 root、去掉所有 capability、根文件系统只读、内存和进程数设上限。token 哈希、到期时间和转发目标
 * 由调用方经 withEnvFile 写进 0600 的 env 文件从 --env-file 传（#1247），结尾的 -e 是 node 的脚本参数、不是环境变量。
 * The podman run arguments for the gateway (pure, asserted in tests): --rm (removed once it exits), published only on a
 * random port of the host's 127.0.0.1, and like the egress proxy non-root, all capabilities dropped, a read-only root
 * filesystem, capped memory and process count. The token hash, expiry and forward target travel via --env-file, written by the
 * caller into a 0600 file through withEnvFile (#1247); the trailing -e is node's script flag, not an env var.
 */
export function gatewayRunArgs(o: { name: string; image: string; networks: readonly string[]; /** 0600 的临时 env 文件（withEnvFile 生成）：TOKEN_SHA256 / EXPIRES_AT / TARGET 不再以 -e K=V 出现在命令行里（#1247）。 / The 0600 temp env file (from withEnvFile): TOKEN_SHA256 / EXPIRES_AT / TARGET no longer appear as -e K=V on the command line (#1247). */ envFile: string; issue: string }): string[] {
  return [
    "run", "-d", "--rm", "--name", o.name, "--label", `sandpipe.preview=${o.issue}`,
    ...o.networks.flatMap((n) => ["--network", n]),
    "-p", `127.0.0.1::${GATEWAY_PORT}`,
    "--user", "1000:1000", "--cap-drop", "all", "--security-opt", "no-new-privileges", "--read-only",
    "--memory", "128m", "--pids-limit", "128",
    "--env-file", o.envFile,
    "--entrypoint", "node", o.image, "-e", GATEWAY_SOURCE,
  ];
}

/** podman inspect 里用到的字段。 / The podman inspect fields used here. */
export type SandboxInfo = {
  Name: string;
  Created: string;
  Image: string;
  ImageName?: string;
  Mounts?: { Source: string; Destination: string }[];
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
};

/**
 * 在 podman inspect 的结果里找这个仓库、这个议题正在跑的沙箱：挂载源是 `<仓库>/.sandcastle/worktrees/sandcastle-issue-<议题号>`
 * 的容器（别的项目同号的议题不算）；有多个取最新建的。
 * Finds this repository's live sandbox for the ticket among podman inspect results: the container whose mount source is
 * `<repo>/.sandcastle/worktrees/sandcastle-issue-<issue>` (same-numbered tickets of other projects don't count); the
 * newest when there are several.
 */
export function pickSandbox(infos: readonly SandboxInfo[], root: string, issue: string): SandboxInfo | undefined {
  const want = `${root.replace(/\/+$/, "")}/.sandcastle/worktrees/sandcastle-issue-${issue}`;
  return infos
    .filter((c) => (c.Mounts ?? []).some((m) => m.Source === want))
    .sort((a, b) => Date.parse(b.Created) - Date.parse(a.Created))[0];
}

/**
 * 网关要接的网络和要转发到的地址：沙箱的第一张网络和它在那张网络上的 IP（默认 podman 网络没有 DNS，只能用 IP）。
 * internal 网络（sandpipe-int-*）没有宿主路由、端口映射不通，前面先接普通网络 sandpipe-egress。
 * The networks the gateway joins and the address it forwards to: the sandbox's first network and its IP there (podman's
 * default network has no DNS, so only an IP works). Internal networks (sandpipe-int-*) have no host route and port
 * publishing doesn't work there, so the ordinary sandpipe-egress network goes first.
 */
export function gatewayRoute(info: SandboxInfo, port: number): { networks: string[]; target: string } | undefined {
  const entry = Object.entries(info.NetworkSettings?.Networks ?? {}).find(([, v]) => v.IPAddress);
  if (!entry) return undefined;
  const [network, { IPAddress }] = entry;
  return { networks: network.startsWith("sandpipe-int-") ? [EGRESS_NETWORK, network] : [network], target: `${IPAddress}:${port}` };
}

type Podman = (args: string[]) => Promise<string>;

const podman: Podman = (args) =>
  new Promise((resolve, reject) => {
    execFile("podman", args, (error, stdout, stderr) => (error ? reject(new Error(`podman ${args[0]} failed: ${String(stderr).trim() || error.message}`)) : resolve(String(stdout))));
  });

/** 在沙箱里探测应用端口：用沙箱自己的 node 连它在网络上的 IP（只监听 127.0.0.1 的应用网关连不到，要当作没起来）。 / Probes the app port from inside the sandbox using its own node against its network IP (an app bound to 127.0.0.1 is unreachable for the gateway, so it counts as down). */
const probeArgs = (sandbox: string, target: string): string[] => {
  const [host, port] = target.split(":");
  return ["exec", sandbox, "node", "-e", `require("net").connect(${Number(port)},${JSON.stringify(host)}).on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))`];
};

export type PreviewDeps = { podman?: Podman; sleep?: (ms: number) => Promise<void>; now?: () => number };

/**
 * 打开预览：找沙箱、按需起应用、等端口通、起网关，返回访问地址（含 token，只给这一次）和到期时间。
 * 同一沙箱已有网关时先删掉旧的（旧 token 随之作废）。
 * Opens a preview: finds the sandbox, starts the app if configured, waits for the port, starts the gateway, and returns the
 * URL (with the token, given only this once) and the expiry. An existing gateway for the same sandbox is removed first (its
 * token dies with it).
 */
export async function openPreview(
  o: { root: string; issue: string; config: PreviewConfig; ttlMinutes?: number },
  deps: PreviewDeps = {},
): Promise<{ url: string; expiresAt: number; gateway: string; sandbox: string }> {
  const pm = deps.podman ?? podman;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const names = (await pm(["ps", "--filter", "name=^sandcastle-", "--format", "{{.Names}}"])).split("\n").map((s) => s.trim()).filter(Boolean);
  const infos: SandboxInfo[] = names.length ? JSON.parse(await pm(["inspect", ...names])) : [];
  const sandbox = pickSandbox(infos, o.root, o.issue);
  if (!sandbox) throw new Error(t(`#${o.issue} 现在没有在跑的沙箱（预览只能开在正在跑的议题上）`, `#${o.issue} has no live sandbox right now (a preview opens only on a running ticket)`));
  const name = sandbox.Name.replace(/^\//, "");
  const route = gatewayRoute(sandbox, o.config.port);
  if (!route) throw new Error(t(`读不到沙箱 ${name} 的网络地址`, `couldn't read sandbox ${name}'s network address`));
  if (o.config.command) await pm(["exec", "-d", name, "sh", "-c", `${o.config.command} > /tmp/sandpipe-preview.log 2>&1`]);
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    up = await pm(probeArgs(name, route.target)).then(() => true, () => false);
    if (!up) await sleep(1000);
  }
  if (!up) {
    throw new Error(t(
      `沙箱里 ${route.target} 60 秒内连不上：应用要监听 0.0.0.0:${o.config.port}${o.config.command ? "（启动输出在沙箱的 /tmp/sandpipe-preview.log）" : "（没配 preview.command，要求应用已经在跑）"}`,
      `${route.target} in the sandbox stayed unreachable for 60 seconds: the app must listen on 0.0.0.0:${o.config.port}${o.config.command ? " (startup output is in the sandbox's /tmp/sandpipe-preview.log)" : " (no preview.command is set, so the app must already be running)"}`,
    ));
  }
  const gateway = previewName(name);
  if (route.networks[0] === EGRESS_NETWORK) await pm(["network", "exists", EGRESS_NETWORK]).catch(() => pm(["network", "create", EGRESS_NETWORK]));
  await pm(["rm", "-f", gateway]).catch(() => "");
  const { token, hash } = newToken();
  const expiresAt = now() + (o.ttlMinutes ?? o.config.ttlMinutes ?? DEFAULT_TTL_MIN) * 60_000;
  const image = sandbox.ImageName ?? sandbox.Image;
  // token 哈希、到期时间和目标地址经 0600 的 env 文件传（#1247，withEnvFile 用完即删）：命令行和 ps 里只有 --env-file 的路径。
  // The token hash, expiry and forward target travel in a 0600 env file (#1247, withEnvFile removes it right after): the command line and ps see only the --env-file path.
  await withEnvFile({ TOKEN_SHA256: hash, EXPIRES_AT: String(expiresAt), TARGET: route.target }, (envFile) =>
    pm(gatewayRunArgs({ name: gateway, image, networks: route.networks, envFile, issue: o.issue })));
  let listening = false;
  for (let i = 0; i < 50 && !listening; i++) {
    listening = (await pm(["logs", gateway]).catch(() => "")).includes("listening");
    if (!listening) await sleep(200);
  }
  if (!listening) {
    await pm(["rm", "-f", gateway]).catch(() => "");
    throw new Error(t(`预览网关 ${gateway} 10 秒内没起来`, `preview gateway ${gateway} didn't come up within 10 seconds`));
  }
  const port = (await pm(["port", gateway, String(GATEWAY_PORT)])).trim().split("\n")[0].split(":").pop();
  return { url: `http://127.0.0.1:${port}/?sandpipe_token=${token}`, expiresAt, gateway, sandbox: name };
}

/** 从控制机直接探测任务私有 IP 上的 TCP 端口（ECS 预览用）。 / Probes a TCP port on the task's private IP straight from the control machine (for the ECS preview). */
export type EcsProbe = (ip: string, port: number) => Promise<boolean>;

/** 执行服务的端口（任务安全组只放行 7000）：ecs.ts 的 EXEC_PORT 是私有常量、又不能值导入（成环），这里照抄一份。 / The exec service's port (the task security group admits 7000 only): ecs.ts's EXEC_PORT is private and can't be value-imported (a cycle), so the literal lives here too. */
const ECS_EXEC_PORT = 7000;

/**
 * 经执行服务在任务里后台起 preview.command（#553，方案 A）：读令牌文件、POST /exec。命令是
 * `setsid nohup bash -lc <shellQuote(command)> > /tmp/sandpipe-preview.log 2>&1 < /dev/null &`——
 * setsid 让应用脱离进程组（客户端断开时执行服务对进程组 SIGKILL，assets/ecs-exec-server.mjs），stdin/stdout/stderr
 * 全部重定向（执行服务要等 stdout 和 stderr 都关掉才回 {exit}，不重定向这个请求会一直挂着）。命令本身立即退出，
 * 之后照旧做 TCP 探测等应用真起来。令牌只进 Authorization 头，不进错误信息。env（#565）是按 isolation.services 推出的
 * 服务连接变量（preview() 里用 ecsServiceEnv 算——implement 阶段 main.ts 用的同一个函数，值一致）；为空或不传时请求体
 * 没有 env 键，和没配服务时一字不差。变量不含秘密，也不进日志。
 * Starts preview.command in the background inside the task over the exec service (#553, option A): reads the token file,
 * POSTs /exec. The command is `setsid nohup bash -lc <shellQuote(command)> > /tmp/sandpipe-preview.log 2>&1 < /dev/null &`
 * — setsid lifts the app out of the process group (on the client's disconnect the exec service SIGKILLs the group,
 * assets/ecs-exec-server.mjs) and stdin/stdout/stderr are all redirected (the exec service waits for stdout and stderr
 * to both close before answering {exit}; without the redirection this request would hang). The command itself returns
 * at once; the TCP probe afterwards waits for the app to really come up. The token goes into the Authorization header
 * only, never into an error message. env (#565) carries the service connection variables derived from
 * isolation.services (computed in preview() with ecsServiceEnv — the very function main.ts uses in the implement phase,
 * so the values match); when empty or absent the request body has no env key, byte-for-byte as with no services
 * declared. Those variables hold no secrets and never go into logs either.
 */
async function startEcsCommand(o: { ip: string; taskId: string; command: string; env?: Record<string, string>; stateEnv?: NodeJS.ProcessEnv; fetch?: typeof fetch }): Promise<void> {
  const env = o.stateEnv ?? process.env;
  const token = readEcsToken(o.taskId, env);
  if (token === undefined) {
    const file = join(tokenDir(env), o.taskId);
    throw new Error(
      t(
        `任务 ${o.taskId} 的令牌文件不存在（${file}）：令牌文件只在建任务的那台机器、那个用户下才有（任务是别的机器或别的用户建的就没有），preview.command 起不了。让应用随任务自启、不配 preview.command 也可以`,
        `task ${o.taskId}'s token file doesn't exist (${file}): it lives only on the machine and under the user that created the task (one created by another machine or user has none here), so preview.command can't run. Letting the app start with the task — leaving preview.command unset — works too`,
      ),
    );
  }
  const cmd = `setsid nohup bash -lc ${shellQuote(o.command)} > /tmp/sandpipe-preview.log 2>&1 < /dev/null &`;
  const res = await (o.fetch ?? fetch)(`http://${o.ip}:${ECS_EXEC_PORT}/exec`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    // env 非空才带键（#565）：没配服务时请求体与之前一字不差。 / The env key rides along only when non-empty
    // (#565): with no services the body stays byte-for-byte as before.
    body: JSON.stringify({ cmd, cwd: "/home/agent/workspace", ...(o.env && Object.keys(o.env).length ? { env: o.env } : {}) }),
  });
  const text = res.ok ? "" : await res.text();
  if (!res.ok) throw new Error(t(`执行服务 /exec 返回 ${res.status}：${text}`, `the exec service /exec answered ${res.status}: ${text}`));
  // NDJSON 读到 {exit}（照 ecs.ts 的 execOnServer，这里只要退出码和错误行）。 / Read the NDJSON to {exit} (like ecs.ts's
  // execOnServer; only the exit code and the lines matter here).
  if (!res.body) throw new Error(t("执行服务没给响应体", "the exec service gave no body"));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let exitCode: number | undefined;
  const lines: string[] = [];
  const take = (raw: string) => {
    if (!raw) return;
    const obj: unknown = JSON.parse(raw);
    if (typeof obj !== "object" || obj === null) throw new Error(t(`执行服务发了不认识的行：${raw}`, `the exec service sent an unrecognized line: ${raw}`));
    if ("hb" in obj) return;
    if ("exit" in obj && typeof (obj as { exit?: unknown }).exit === "number") exitCode = (obj as { exit: number }).exit;
    else if ("line" in obj && typeof (obj as { line?: unknown }).line === "string") lines.push((obj as { line: string }).line);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    const rows = buffered.split("\n");
    buffered = rows.pop() ?? "";
    for (const row of rows) take(row);
  }
  for (const row of `${buffered}${decoder.decode()}`.split("\n")) take(row);
  if (exitCode === undefined) throw new Error(t("执行服务没发退出码就断了", "the exec service ended without an exit code"));
  if (exitCode !== 0) {
    throw new Error(
      t(
        `在任务里起 preview.command 失败（退出码 ${exitCode}）：${lines.join("\n")}（看任务里的 /tmp/sandpipe-preview.log）`,
        `starting preview.command in the task failed (exit code ${exitCode}): ${lines.join("\n")} (see the task's /tmp/sandpipe-preview.log)`,
      ),
    );
  }
}

/**
 * 打开 ECS 沙箱下的预览（E3a-4，#546；起应用是 E3a-5，#553）：按议题号找正在跑的任务，配了 command 先读令牌文件、经执行
 * 服务后台起应用，再从控制机等端口通，返回 `http://<私有IP>:<端口>`。不起网关、不带 token（入站只放行控制进程安全组）。
 * 令牌文件读不到（任务是别的机器或别的用户建的）抛中英错误，不退回只打印说明的旧行为；找不到任务同样抛中英错误。
 * env（#565）把按 isolation.services 推出的服务连接变量加进 /exec 请求（与 implement 阶段沙箱同值；.env 与
 * isolation.env(runId) 的变量仍不带）。
 * Opens the preview under the ECS sandbox (E3a-4, #546; starting the app is E3a-5, #553): finds the running task by
 * issue, with a command configured first reads the token file and starts the app in the background over the exec
 * service, then waits for the port from the control machine and returns `http://<private-IP>:<port>`. No gateway, no
 * token (ingress admits the control process's security group only). An unreadable token file (the task was created by
 * another machine or user) throws the zh/en error — no fallback to the old note-only behavior; no task found throws
 * the zh/en error too. env (#565) adds the service connection variables derived from isolation.services to the /exec
 * request (the same values as in the implement-phase sandbox; .env and isolation.env(runId) vars still don't ride along).
 */
export async function openEcsPreview(o: {
  issue: string;
  config: PreviewConfig;
  findTask: (issue: string) => Promise<{ ip: string; taskId: string } | undefined>;
  /** 按 isolation.services 推出的服务连接变量（#565，preview() 用 ecsServiceEnv 算好传入）；不传或为空时请求体不带 env。 / The service connection variables derived from isolation.services (#565, computed in preview() with ecsServiceEnv); absent or empty means the request body carries no env. */
  env?: Record<string, string>;
  probe?: EcsProbe;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  stateEnv?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}): Promise<string> {
  const task = await o.findTask(o.issue);
  if (!task) {
    throw new Error(
      t(`找不到议题 #${o.issue} 在本仓库正在运行的 ECS 任务`, `no running ECS task of this repository for #${o.issue}`),
    );
  }
  if (o.config.command) await startEcsCommand({ ip: task.ip, taskId: task.taskId, command: o.config.command, env: o.env, stateEnv: o.stateEnv, fetch: o.fetch });
  // 默认探测：直接 TCP 连任务的私有 IP（连接即通，出错即不通），与 openPreview 里沙箱内探测同一种判定。
  // 必须设 1 秒连接超时：私有 IP 不可达时（在 VPC 外跑、控制机没挂 ControllerSecurityGroup）SYN 被直接丢掉而不是被拒绝，
  // 不设超时每次 connect 要等内核 TCP 超时（Linux 约 127 秒），60 次循环会卡近 2 小时。
  // The default probe: a plain TCP connect to the task's private IP (connected means up, an error means down) — the same
  // verdict as the in-sandbox probe in openPreview. The 1-second connect timeout is required: when the private IP is
  // unreachable (run outside the VPC, or the control machine lacks ControllerSecurityGroup) the SYN is silently dropped
  // rather than refused, so without it each connect waits for the kernel's TCP timeout (about 127 s on Linux) and 60
  // rounds would hang for nearly 2 hours.
  const probe = o.probe ?? ((ip: string, port: number) => new Promise<boolean>((resolve) => {
    const sock = netConnect(port, ip);
    sock.setTimeout(1000, () => {
      sock.destroy();
      resolve(false);
    });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => {
      sock.destroy();
      resolve(false);
    });
  }));
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // 60 秒总截止：探测本身也耗时，只数次数会超出议题和文档说的 60 秒。
  // A 60-second overall deadline: probes take time themselves, so counting rounds alone would overrun the documented 60 s.
  const now = o.now ?? Date.now;
  const deadline = now() + 60_000;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    up = await probe(task.ip, o.config.port);
    if (up || now() >= deadline) break;
    await sleep(1000);
  }
  if (!up) {
    throw new Error(
      t(
        `${task.ip}:${o.config.port} 60 秒内连不上：应用要监听 0.0.0.0:${o.config.port}${o.config.command ? "（启动输出看任务里的 /tmp/sandpipe-preview.log）" : "（没配 preview.command，要求应用已经在跑）"}`,
        `${task.ip}:${o.config.port} stayed unreachable for 60 seconds: the app must listen on 0.0.0.0:${o.config.port}${o.config.command ? " (startup output is in the task's /tmp/sandpipe-preview.log)" : " (no preview.command is set, so the app must already be running)"}`,
      ),
    );
  }
  return `http://${task.ip}:${o.config.port}`;
}

/** 撤销：删掉这个议题的预览网关（按 label 找，不需要沙箱还在）。返回删掉了几个。 / Revoke: remove this ticket's preview gateways (found by label, the sandbox needn't exist). Returns how many were removed. */
export async function closePreview(root: string, issue: string, deps: PreviewDeps = {}): Promise<number> {
  const pm = deps.podman ?? podman;
  const names = (await pm(["ps", "-a", "--filter", `label=sandpipe.preview=${issue}`, "--format", "{{.Names}}"])).split("\n").map((s) => s.trim()).filter(Boolean);
  // 只删本仓库的：label 只有议题号，别的项目同号的议题也会匹配，所以还要求网关对应的沙箱挂的是本仓库这个议题的工作区。
  // 沙箱已经没了的网关查不到归属、这里不删，它会在到期后自己退出。
  // Only this repository's: the label carries only the issue number, which other projects' tickets can share, so the
  // gateway's sandbox must also mount this repository's worktree for the ticket. A gateway whose sandbox is gone can't be
  // attributed and is left alone; it exits by itself after expiry.
  let removed = 0;
  for (const g of names) {
    const sandbox = `sandcastle-${g.replace(/^sandpipe-preview-/, "")}`;
    const info: SandboxInfo[] = await pm(["inspect", sandbox]).then((s) => JSON.parse(s) as SandboxInfo[], () => []);
    if (!pickSandbox(info, root, issue)) continue;
    await pm(["rm", "-f", g]);
    removed++;
  }
  return removed;
}

/** preview 命令要的配置加载结果：preview 本体、沙箱工厂（ECS 的鸭子判断读后者）和解析后的 isolation.services（ECS 起命令时算服务连接变量用，#565）。 / What the preview command's config load yields: the preview itself, the sandbox factory (the ECS duck check reads the latter), and the resolved isolation.services (used to derive the service connection variables when ECS starts the command, #565). */
export type PreviewLoaded = { preview?: PreviewConfig; sandbox?: unknown; services?: ResolvedServices };

/**
 * `sandpipe preview <议题号> [--ttl <分钟>] [--close]`：打开预览并打印一次性链接，或带 --close 撤销。
 * ECS 沙箱下（#546）改走 openEcsPreview：打印任务私有 IP 上的地址，--close 只说明没有网关可关。
 * `sandpipe preview <issue> [--ttl <minutes>] [--close]`: opens a preview and prints the one-time link, or revokes it with --close.
 * Under the ECS sandbox (#546) it goes through openEcsPreview instead: the address on the task's private IP is printed,
 * and --close only notes there is no gateway to close.
 */
export async function preview(
  argv: string[],
  deps: PreviewDeps & { loadConfig?: () => Promise<PreviewLoaded | undefined>; root?: string; probe?: EcsProbe; stateEnv?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<void> {
  const issue = argv.find((a) => /^\d+$/.test(a));
  const close = argv.includes("--close");
  const usage = t("用法：sandpipe preview <议题号> [--ttl <分钟>] [--close]", "Usage: sandpipe preview <issue> [--ttl <minutes>] [--close]");
  // --ttl 与 --ttl=<值> 都认（#1259 评审：等号写法原来被静默丢掉按默认 TTL 跑）；缺值按不合法打用法。
  // Both --ttl <value> and --ttl=<value> are read (#1259 review: the = form used to be dropped silently, running the
  // default TTL); a missing value counts as invalid and prints the usage.
  let ttl: number | undefined;
  try {
    const raw = flagValue(argv, "--ttl");
    ttl = raw === undefined ? undefined : Number(raw);
  } catch {
    ttl = Number.NaN;
  }
  if (!issue || (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL_MIN))) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  const root = deps.root ?? process.cwd();
  // --close 也要先知道是不是 ECS（ECS 下没有网关可关），所以配置加载挪到 close 判断之前；代价是 --close 也会执行一次
  // 用户配置里的 ecsSandbox()（DescribeStacks、可能构建镜像），每个进程只此一次。
  // --close also has to know whether this is ECS (under ECS there is no gateway to close), so the config load moves ahead
  // of the close check; the cost is that --close also runs the user's ecsSandbox() once (DescribeStacks, maybe a build) —
  // once per process.
  const loaded = await (deps.loadConfig ?? (async () => {
    const p = await import("../profile.ts");
    const project = await p.loadProject(p.configDir(root));
    return { preview: project.preview, sandbox: project.sandbox, services: project.isolation.services };
  }))();
  // 不能静态值导入 ecs.ts（profile.ts 值导入 preview.ts、ecs.ts 又值导入 profile.ts，会成环），鸭子判断动态取。
  // ecs.ts can't be a static value import (profile.ts value-imports preview.ts and ecs.ts value-imports profile.ts — a
  // cycle), so the duck check comes in through a dynamic import.
  const { previewFinderOf } = await import("./ecs.ts");
  const findTask = previewFinderOf(loaded?.sandbox);
  if (close) {
    if (findTask) {
      console.log(t("ECS 下预览没有网关，不需要关闭；任务停止后地址自然失效", "Under ECS a preview has no gateway to close; the address dies with the task once it stops"));
      return;
    }
    const n = await closePreview(root, issue, deps);
    console.log(n ? t(`✓ #${issue} 的预览已关闭，token 已失效`, `✓ #${issue}'s preview is closed; its token no longer works`) : t(`#${issue} 没有开着的预览`, `#${issue} has no open preview`));
    return;
  }
  const config = loaded?.preview;
  if (!config) {
    console.error(t("没配 preview（sandcastle.config.ts 里加 preview: { port, command?, ttlMinutes? }）", "preview isn't configured (add preview: { port, command?, ttlMinutes? } to sandcastle.config.ts)"));
    process.exitCode = 1;
    return;
  }
  if (findTask) {
    // 服务连接变量（#565）：ecsServiceEnv 是 implement 阶段 main.ts 用的同一个函数，两边值一致；services.ts 只能动态值导入
    // （它值导入 profile.ts、profile.ts 又值导入本文件，同上面的 ecs.ts）。
    // The service connection variables (#565): ecsServiceEnv is the very function main.ts uses in the implement phase, so
    // both sides agree on the values; services.ts is a dynamic value import only (it value-imports profile.ts which
    // value-imports this file — the same cycle as ecs.ts above).
    const { ecsServiceEnv } = await import("../services.ts");
    const env = loaded?.services ? ecsServiceEnv(loaded.services) : undefined;
    const url = await openEcsPreview({ issue, config, findTask, env, probe: deps.probe, sleep: deps.sleep, now: deps.now, stateEnv: deps.stateEnv, fetch: deps.fetch });
    console.log(t(`✓ #${issue} 的预览地址（任务的私有 IP，只在控制进程所在的 VPC 内可达）：`, `✓ #${issue}'s preview address (the task's private IP, reachable only inside the control process's VPC):`));
    console.log(`  ${url}`);
    return;
  }
  const r = await openPreview({ root, issue, config, ttlMinutes: ttl }, deps);
  console.log(t(`✓ #${issue} 的预览已打开（只在本机可访问），到期 ${new Date(r.expiresAt).toLocaleString()}：`, `✓ #${issue}'s preview is open (this machine only), expires ${new Date(r.expiresAt).toLocaleString()}:`));
  console.log(`  ${r.url}`);
  console.log(t(`  链接里的 token 只显示这一次。提前关闭：sandpipe preview ${issue} --close；访问记录：podman logs ${r.gateway}`, `  The token in the link is shown only this once. Close early: sandpipe preview ${issue} --close; access log: podman logs ${r.gateway}`));
}
