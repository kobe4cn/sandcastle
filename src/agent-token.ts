// agent 的 GitHub 凭据（#185 之一，#188）：宿主机用 GitHub App 的私钥签 RS256 JWT，向 GitHub 换只限当前仓库的
// 安装 token，按会话交给沙箱里的 agent（main.ts 的 runAgent → agentFor 的 stdin 凭据行），替代 .sandcastle/.env 里的 GH_TOKEN。
// 私钥只在宿主机内存里（profile.ts 读文件、展开 ~），签出的 token 不进容器 env（sandboxFor 清空 GH_TOKEN）、不进任何命令行（ADR 0004）。
// token 缓存在内存里，离过期不到 10 分钟就重新签；单个会话超过 token 的 1 小时寿命时 token 仍会过期，这一点议题里接受。
//
// The agent's GitHub credential (#185 part 1, #188): the host signs an RS256 JWT with the GitHub App's private key and
// exchanges it for an installation token scoped to this repository only, handed to the sandboxed agent per session
// (main.ts's runAgent → agentFor's stdin credential lines), replacing GH_TOKEN in .sandcastle/.env.
// The private key lives only in host memory (profile.ts reads the file and expands ~); the minted token never reaches
// the container env (sandboxFor blanks GH_TOKEN) or any command line (ADR 0004).
// The token is cached in memory and re-minted when less than 10 minutes remain; a session outliving the token's
// 1-hour lifetime still sees it expire, which the ticket accepts.

import { createSign } from "node:crypto";
import { t } from "./term.ts";

/** createAgentTokenSource 的入参：appId / installationId / privateKey 来自配置（profile.ts 已校验），repo 是 owner/name。 */
export type AgentTokenOptions = {
  appId: number;
  installationId: number;
  /** PEM 私钥的内容（宿主机上读好再传进来；路径不进本模块）。 / The PEM private key's content (read on the host first; the path never enters this module). */
  privateKey: string;
  /** owner/name；GitHub 的 repositories 只认名字，不带 owner。 / owner/name; GitHub's repositories takes the name only, without the owner. */
  repo: string;
  /** 测试注入假的 fetch 和可控时钟；不给用全局的。 / Tests inject a fake fetch and a controllable clock; the globals otherwise. */
  fetch?: typeof fetch;
  now?: () => number;
};

/**
 * 签好的安装 token 的来源：get 返回未过期的 token，同一个进程里共用缓存。
 * The source of minted installation tokens: get() returns an unexpired token; one process shares one cache.
 */
export type AgentTokenSource = { get(): Promise<string> };

const API_ROOT = "https://api.github.com";
/** 离过期不到这么久就重新签。 / Re-mint when less than this remains. */
const RENEW_BEFORE_MS = 10 * 60_000;
/**
 * JWT 的寿命：9 分钟。GitHub 的上限是 10 分钟，留 1 分钟余量给时钟偏差（iat 再往前拨 60 秒也是同理）。
 * The JWT lives 9 minutes; GitHub caps it at 10, leaving a minute for clock skew (iat is set 60 s back for the same reason).
 */
const JWT_LIFETIME_S = 9 * 60;
const JWT_IAT_BACK_S = 60;

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * 用私钥签 RS256 JWT。createSign("RSA-SHA256") 就是 JWT 的 RS256（对 header.payload 签名，输出 base64url）。
 * Signs an RS256 JWT with the private key. createSign("RSA-SHA256") is JWT's RS256 (signing header.payload, base64url output).
 */
function mintJwt(opts: { appId: number; privateKey: string; nowMs: number }): string {
  const header = b64url({ alg: "RS256", typ: "JWT" });
  const sec = Math.floor(opts.nowMs / 1000);
  const payload = b64url({ iss: opts.appId, iat: sec - JWT_IAT_BACK_S, exp: sec + JWT_LIFETIME_S });
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(opts.privateKey, "base64url");
  return `${header}.${payload}.${signature}`;
}

/**
 * 签 GitHub App 安装 token 的来源。并发的 get 共用同一次签名（不重复请求）；缓存按 expires_at 判断，
 * 离过期不到 10 分钟就重新签。非 2xx、返回体里没有 token / expires_at 都抛错——报错只带状态码和
 * GitHub 回的 message，不带 JWT（凭据不进日志），token 更不会出现在错误里。
 * The source of GitHub App installation tokens. Concurrent get() calls share one minting (no duplicate requests);
 * the cache follows expires_at, re-minting when less than 10 minutes remain. A non-2xx response, or a body without
 * token / expires_at, throws — the error carries only the status and GitHub's message, never the JWT (credentials
 * stay out of logs), let alone the token.
 */
export function createAgentTokenSource(opts: AgentTokenOptions): AgentTokenSource {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | undefined;
  let inFlight: Promise<string> | undefined;

  const mint = async (): Promise<string> => {
    const jwt = mintJwt({ appId: opts.appId, privateKey: opts.privateKey, nowMs: now() });
    // App 装在账号下的所有仓库：repositories 必须限定到当前仓库（只带名字，不带 owner）。
    // The App is installed on every repository of the account: repositories must scope it to this one (name only, no owner).
    const res = await doFetch(`${API_ROOT}/app/installations/${opts.installationId}/access_tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      body: JSON.stringify({ repositories: [opts.repo.split("/").pop()] }),
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = body !== null && typeof body === "object" && typeof (body as { message?: unknown }).message === "string"
        ? (body as { message: string }).message
        : "";
      throw new Error(
        t(
          `签 agent 的 GitHub App 安装 token 失败（HTTP ${res.status}${message ? `：${message}` : ""}）`,
          `minting the agent's GitHub App installation token failed (HTTP ${res.status}${message ? `: ${message}` : ""})`,
        ),
      );
    }
    const { token, expires_at: expiresAt } = (body ?? {}) as { token?: unknown; expires_at?: unknown };
    if (typeof token !== "string" || !token || typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) {
      throw new Error(t("签 agent 的 GitHub App 安装 token 失败：返回体里没有 token / expires_at", "minting the agent's GitHub App installation token failed: the body has no token / expires_at"));
    }
    cached = { token, expiresAt: Date.parse(expiresAt) };
    return token;
  };

  return {
    async get(): Promise<string> {
      if (cached && cached.expiresAt - now() > RENEW_BEFORE_MS) return cached.token;
      // 同一时刻只签一次：并行的议题各自开会话时共用这一个来源（模块级创建）。 / Mint once at a time: parallel tickets' sessions share this one source (created at module level).
      if (!inFlight) inFlight = mint().finally(() => { inFlight = undefined; });
      return inFlight;
    },
  };
}
