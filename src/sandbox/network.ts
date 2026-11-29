// 沙箱网络策略（S04b，#219，ADR 0008）：runPolicy.network.mode 为 "internal" 时，容器只接 Podman 的 internal 网络（没有出网路由、
// aardvark-dns 不转发外部域名），同一网络里有一个出口代理容器，按域名白名单转发 HTTPS CONNECT。代理容器另接一张普通网络出网。
// 直接连 IP、IPv6、自己发 DNS、宿主网关（host.containers.internal 和各网关地址）都没有路由，所以只设 HTTPS_PROXY 绕不过去。
// 代理用项目自己的沙箱镜像里的 node 跑（onboard 的模板都带 node），每个进程第一次建沙箱时重建一次，退出时随沙箱一起删。
// "default" 保持现状：上游的 podman 默认网络，能出网、能连宿主机服务。
//
// Sandbox network policy (S04b, #219, ADR 0008): with runPolicy.network.mode "internal" the container joins only a Podman internal
// network (no outbound route; aardvark-dns doesn't forward outside names), and an egress proxy container on that network forwards HTTPS
// CONNECT by a domain allow-list. The proxy also joins an ordinary network to get out. Direct IPs, IPv6, the container's own DNS and the
// host gateway (host.containers.internal and the gateway addresses) have no route, so setting HTTPS_PROXY is not the only barrier.
// The proxy runs on node from the project's own sandbox image (onboard's template always has node), is recreated the first time a
// process builds a sandbox, and is removed with the sandboxes on exit. "default" keeps today's behavior: upstream's default podman
// network, with outbound access and the host's services reachable.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { t } from "../term.ts";

/** runPolicy.network.mode。 / runPolicy.network.mode. */
export type NetworkMode = "default" | "internal";

/** 代理在容器里监听的端口。 / The port the proxy listens on inside its container. */
export const PROXY_PORT = 3128;

/** 出口代理容器接的普通网络（所有项目共用）。 / The ordinary network the egress proxy joins (shared by all projects). */
export const EGRESS_NETWORK = "sandpipe-egress";

/**
 * 固定白名单：模型 API、forge、常见包仓库。以 . 开头的项匹配该域名本身和所有子域名，其余只匹配完全相同的域名。
 * 项目用到的模型 API 地址（models.json 里的 ANTHROPIC_BASE_URL）和 git remote 的主机在 egressHosts 里补上。
 * The fixed allow-list: model APIs, forges and common package registries. An entry starting with . matches the domain itself and every
 * subdomain; the others match only the identical name. The project's model API hosts (ANTHROPIC_BASE_URL in models.json) and git remote
 * hosts are added by egressHosts.
 */
export const BASE_ALLOW: readonly string[] = [
  // 模型 API / Model APIs
  ".anthropic.com", "claude.ai", "claude.com",
  // forge
  ".github.com", ".githubusercontent.com", ".gitlab.com",
  // 包仓库 / Package registries
  "registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "proxy.golang.org", "sum.golang.org",
  "crates.io", "index.crates.io", "static.crates.io", "repo.maven.apache.org", "rubygems.org",
];

/**
 * 从一条 URL 或 git remote 里取主机名（https://host/…、ssh://user@host:22/…、user@host:path 三种），取不到返回 undefined。
 * The host of a URL or git remote (https://host/…, ssh://user@host:22/…, user@host:path); undefined when there is none.
 */
export function hostOf(url: string): string | undefined {
  const s = url.trim();
  const scp = s.match(/^[^/@\s]+@([^:/\s]+):/);
  if (scp && !s.includes("://")) return scp[1]!.toLowerCase();
  try {
    const host = new URL(s).hostname.toLowerCase();
    return host || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 项目额外要放行的主机（纯函数）：models.json 各档案 env 里的 ANTHROPIC_BASE_URL、`git remote -v` 输出里的主机。
 * models.json 读不懂就当没有。
 * Extra hosts the project needs (pure): ANTHROPIC_BASE_URL from each profile's env in models.json and the hosts in `git remote -v` output.
 * An unreadable models.json counts as none.
 */
export function extraHosts(modelsJson: string | undefined, remotes: string): string[] {
  const hosts = new Set<string>();
  try {
    const profiles = (JSON.parse(modelsJson ?? "{}") as { profiles?: Record<string, { env?: Record<string, unknown> }> }).profiles ?? {};
    for (const p of Object.values(profiles)) {
      const url = p?.env?.ANTHROPIC_BASE_URL;
      const host = typeof url === "string" ? hostOf(url) : undefined;
      if (host) hosts.add(host);
    }
  } catch {
    // 读不懂的 models.json 由 doctor 报，这里不加主机。 / doctor reports an unreadable models.json; no hosts added here.
  }
  for (const line of remotes.split("\n")) {
    const url = line.split(/\s+/)[1];
    const host = url ? hostOf(url) : undefined;
    if (host) hosts.add(host);
  }
  return [...hosts].sort();
}

/**
 * 这个项目的完整白名单：BASE_ALLOW 加上 extraHosts，已被 BASE_ALLOW 覆盖的主机不重复列。
 * The project's full allow-list: BASE_ALLOW plus extraHosts, without hosts BASE_ALLOW already covers.
 */
export function allowList(extra: readonly string[]): string[] {
  const covered = (h: string) => BASE_ALLOW.some((d) => (d.startsWith(".") ? h === d.slice(1) || h.endsWith(d) : h === d));
  return [...BASE_ALLOW, ...extra.filter((h) => !covered(h))];
}

/** 读项目的 models.json 和 git remote，算出完整白名单。 / Read the project's models.json and git remotes and compute the full allow-list. */
export async function egressHosts(hostRepoPath: string): Promise<string[]> {
  let models: string | undefined;
  try {
    models = readFileSync(join(hostRepoPath, ".sandcastle", "models.json"), "utf8");
  } catch {
    models = undefined;
  }
  const remotes = await new Promise<string>((resolve) => execFile("git", ["-C", hostRepoPath, "remote", "-v"], (e, out) => resolve(e ? "" : String(out))));
  return allowList(extraHosts(models, remotes));
}

/**
 * 代理容器里跑的 node 脚本（CommonJS，经 node -e 传入）：只接受 CONNECT 到白名单域名的 443 端口，别的请求一律 403。
 * 白名单从环境变量 ALLOW 读（逗号分隔），每次放行 / 拒绝打一行日志（podman logs 能看到）。
 * The node script run in the proxy container (CommonJS, passed via node -e): it accepts only CONNECT to port 443 of an allow-listed
 * domain and answers 403 to everything else. The allow-list comes from the ALLOW env var (comma-separated); every allow / deny prints a log line (visible in podman logs).
 */
export const PROXY_SOURCE = `"use strict";
const http = require("node:http");
const net = require("node:net");
const allow = (process.env.ALLOW || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const ok = (host) => {
  const h = host.toLowerCase().replace(/\\.$/, "");
  if (net.isIP(h) || h.startsWith("[")) return false;
  return allow.some((d) => (d.startsWith(".") ? h === d.slice(1) || h.endsWith(d) : h === d));
};
const server = http.createServer((req, res) => {
  console.log("DENY " + req.method + " " + req.url);
  res.writeHead(403, { "content-type": "text/plain" });
  res.end("sandpipe egress proxy: only HTTPS CONNECT to allow-listed hosts\\n");
});
server.on("connect", (req, sock, head) => {
  const m = /^([^:]+):(\\d+)$/.exec(req.url || "");
  if (!m || m[2] !== "443" || !ok(m[1])) {
    console.log("DENY CONNECT " + req.url);
    sock.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
    return;
  }
  const up = net.connect(443, m[1], () => {
    console.log("ALLOW CONNECT " + req.url);
    sock.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
    if (head && head.length) up.write(head);
    up.pipe(sock);
    sock.pipe(up);
  });
  up.on("error", (e) => { console.log("FAIL CONNECT " + req.url + " " + e.code); sock.destroy(); });
  sock.on("error", () => up.destroy());
});
server.listen(Number(process.env.PORT || ${PROXY_PORT}), () => console.log("listening"));
`;

/** 一个项目的 internal 网络和代理容器名（按仓库路径哈希，同机多个项目互不共用）。 / A project's internal network and proxy container names (hashed by repo path, so projects on one machine don't share). */
export function egressNames(hostRepoPath: string): { network: string; proxy: string } {
  const h = createHash("sha256").update(hostRepoPath).digest("hex").slice(0, 10);
  return { network: `sandpipe-int-${h}`, proxy: `sandpipe-egress-${h}` };
}

/**
 * 沙箱容器要加的代理环境变量：大小写两套都设（curl、git、gh、npm、pnpm、Claude Code 各认一种），本机地址不走代理（dev server、测试服务）。
 * The proxy environment variables for sandbox containers: both cases are set (curl, git, gh, npm, pnpm and Claude Code each read one), and local addresses bypass the proxy (dev servers, test services).
 */
export function proxyEnv(proxy: string): Record<string, string> {
  const url = `http://${proxy}:${PROXY_PORT}`;
  const noProxy = "localhost,127.0.0.1,::1";
  return { HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url, NO_PROXY: noProxy, no_proxy: noProxy };
}

/**
 * podman run 起代理容器的参数（纯函数，测试直接断言）：先接普通网络再接 internal 网络（resolv.conf 两个 aardvark 都在，
 * 普通网络那个转发外部域名）；非 root、去掉所有 capability、根文件系统只读、内存和进程数设上限。
 * The podman run arguments for the proxy container (pure, asserted in tests): the ordinary network first, then the internal one (both
 * aardvark servers land in resolv.conf and the ordinary network's forwards outside names); non-root, all capabilities dropped, a read-only
 * root filesystem, capped memory and process count.
 */
export function proxyRunArgs(o: { proxy: string; network: string; image: string; allow: readonly string[] }): string[] {
  return [
    "run", "-d", "--name", o.proxy,
    "--network", EGRESS_NETWORK, "--network", o.network,
    "--user", "1000:1000", "--cap-drop", "all", "--security-opt", "no-new-privileges", "--read-only",
    "--memory", "256m", "--pids-limit", "256",
    "-e", `ALLOW=${o.allow.join(",")}`, "-e", `PORT=${PROXY_PORT}`,
    "--entrypoint", "node", o.image, "-e", PROXY_SOURCE,
  ];
}

type Podman = (args: string[]) => Promise<string>;

let ready: Promise<{ proxy: string; network: string; allow: string[] }> | undefined;

/**
 * 确保 internal 网络和代理容器就绪，返回代理名和 internal 网络名。每个进程只做一次（并行建沙箱共用一个 Promise）：
 * 网络缺了就建，代理容器先删后建（换了镜像或白名单也能生效），等到它打印 listening 为止。失败时清掉缓存的 Promise，下次重试。
 * Make sure the internal network and proxy container are up; returns the proxy and internal network names. Done once per process
 * (parallel sandbox creation shares one Promise): missing networks are created, the proxy is removed and recreated (so a new image or
 * allow-list takes effect), and we wait until it prints listening. On failure the cached Promise is dropped so the next call retries.
 */
export function ensureEgress(podman: Podman, o: { hostRepoPath: string; image: string; onCreated?: (proxy: string) => void }): Promise<{ proxy: string; network: string; allow: string[] }> {
  ready ??= (async () => {
    const { network, proxy } = egressNames(o.hostRepoPath);
    const allow = await egressHosts(o.hostRepoPath);
    await podman(["network", "exists", EGRESS_NETWORK]).catch(() => podman(["network", "create", EGRESS_NETWORK]));
    await podman(["network", "exists", network]).catch(() => podman(["network", "create", "--internal", network]));
    await podman(["rm", "-f", proxy]).catch(() => "");
    await podman(proxyRunArgs({ proxy, network, image: o.image, allow }));
    o.onCreated?.(proxy);
    for (let i = 0; i < 50; i++) {
      const logs = await podman(["logs", proxy]).catch(() => "");
      if (logs.includes("listening")) return { proxy, network, allow };
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(t(
      `出口代理 ${proxy} 10 秒内没起来（runPolicy.network.mode 为 "internal" 时要镜像里有 node）：podman logs ${proxy} 查原因`,
      `egress proxy ${proxy} didn't come up within 10 seconds (runPolicy.network.mode "internal" needs node in the image): see podman logs ${proxy}`,
    ));
  })().catch((e) => {
    ready = undefined;
    throw e;
  });
  return ready;
}

/** 测试用：清掉进程级的就绪缓存。 / For tests: drop the per-process readiness cache. */
export function resetEgressForTest(): void {
  ready = undefined;
}

/**
 * doctor 访问清单里的网络范围（所有阶段相同）。 / The network scope in doctor's access list (the same for every stage).
 */
export function networkScope(mode: NetworkMode, allow: readonly string[]): { high: boolean; text: string } {
  if (mode === "internal") {
    return {
      high: false,
      text: t(
        `internal 网络，只能经出口代理访问白名单的 HTTPS（${allow.length} 项：${allow.join("、")}）；直接 IP、IPv6、外部 DNS、宿主机服务都不通`,
        `internal network; only HTTPS to the allow-list via the egress proxy (${allow.length} entries: ${allow.join(", ")}); direct IPs, IPv6, outside DNS and host services are unreachable`,
      ),
    };
  }
  return {
    high: true,
    text: t(
      "不限：容器能直接出网，也能连宿主机服务（host.containers.internal）；配 network: { mode: \"internal\" } 可收窄",
      "unrestricted: the container can reach the internet directly and the host's services (host.containers.internal); set network: { mode: \"internal\" } to narrow it",
    ),
  };
}
