// Sandcastle 每个阶段用哪个模型：读 .sandcastle/models.json，按阶段挑档案、撞限额时换下一个，记录每次会话的 token 用量。
// 格式与规则见 docs/internal/sandcastle.md「模型配置」。
// Which model each Sandcastle phase uses: reads .sandcastle/models.json, picks a profile per phase, moves to the next one on a usage limit, and records each session's token usage.
// Format and rules: "模型配置" in docs/internal/sandcastle.md.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import * as sandcastle from "@ai-hero/sandcastle";
import { isExecSessionLost } from "./git-setup-retry.ts";
import type { TicketEstimate } from "./guide.ts";
import { messages, type Messages } from "./i18n.ts";
import { AgentAuthError, EXEC_DISCONNECT, EXEC_SESSION_LOST, ExecDisconnectError } from "./lifecycle.ts";
import { redactKnown } from "./redact.ts";
import { stdinEnv } from "./shell.ts";
import { t } from "./term.ts";
// configDir 在 profile.ts（那边不导入本模块，sandbox/ecs.ts 只是类型导入，没有循环）。
// configDir lives in profile.ts (which doesn't import this module; sandbox/ecs.ts only type-imports, so no cycle).
import { configDir } from "./profile.ts";

export const PHASES = ["prep", "implement", "verify", "review", "revise", "fix", "rebase", "re-review", "accept"] as const;
export type Phase = (typeof PHASES)[number];

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];

/** sandbox.run 与 sandcastle.run 的结果都满足它。 / Results of both sandbox.run and sandcastle.run satisfy it. */
export interface AgentRun {
  readonly iterations: readonly sandcastle.IterationResult[];
  readonly completionSignal?: string;
  readonly stdout: string;
  /** 会话日志的路径（库的 RunResult / SandboxRunResult / WorktreeRunResult 都带）：run 返回后整读、脱敏、写回。 / Path of the session log (present on the library's RunResult / SandboxRunResult / WorktreeRunResult): read whole, redact and write back once the run returns. */
  readonly logFilePath?: string;
}

/**
 * stream-json 的 result 行里 modelUsage 的一项：一个模型的用量（Claude Code 统计，含子代理）。
 * 其余字段（webSearchRequests、contextWindow…）忽略；缺的字段按 0。
 * One entry of modelUsage in a stream-json result line: one model's usage (counted by Claude Code, subagents included).
 * Other fields (webSearchRequests, contextWindow, …) are ignored; missing ones count as 0.
 */
export interface ModelUsageEntry {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly costUSD?: number;
}

/**
 * usage.jsonl 里 models 字段的一项：一个模型在这次 run 的 token（从各 result 行的 modelUsage 累加）；
 * costUSD 只给 Claude 档案记（别家档案的费用是 Claude Code 按 Claude 单价算的，没有意义，#53 决定 C）。
 * One entry of usage.jsonl's models field: one model's tokens in this run (accumulated from the modelUsage of the result lines);
 * costUSD is recorded for Claude profiles only (another vendor's cost is computed at Claude prices and means nothing, #53 decision C).
 */
export interface ModelTokens {
  readonly model: string;
  readonly input: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
  readonly output: number;
  readonly costUSD?: number;
}

export interface Profile {
  readonly name: string;
  readonly model: string;
  readonly effort?: Effort;
  /**
   * 只在这次会话的 claude 进程上生效；值是 `${VAR}` 的，在容器里从同名环境变量取（来自 .sandcastle/.env）。
   * Applies only to this session's claude process; `${VAR}` values come from the same-named environment variable in the container (from .sandcastle/.env).
   */
  readonly env: Readonly<Record<string, string>>;
  /** 设了 ANTHROPIC_BASE_URL：请求发到别家，不走 Claude 订阅。 / ANTHROPIC_BASE_URL set: requests go to another vendor, not the Claude subscription. */
  readonly thirdParty: boolean;
  readonly limitPattern: RegExp;
  /** 别家报错里不带时区的重置时间按这个时区解析。 / Reset times without a time zone in another vendor's errors are parsed in this zone. */
  readonly resetTimeZone?: string;
  /**
   * 上下文预算（token，#824）：已合并缺省（`BUDGET_DEFAULTS`）、必有。soft 判「被预算收尾」，hook 兜底与用量记录都按它。
   * Context budget in tokens (#824), merged with `BUDGET_DEFAULTS` and always present. `soft` decides "wrapped up by the budget"; the hook's fallback and the usage record both follow it.
   */
  readonly budget: { total: number; soft: number; hard: number };
}

interface ModelsConfig {
  readonly profiles: ReadonlyMap<string, Profile>;
  readonly phases: Readonly<Record<Phase, readonly string[]>>;
  /** 靠回退得到档案的阶段（配置没写、借了回退阶段的列表），按 PHASES 顺序；doctor 的说明只认这里，不自己读原始 JSON 对比。 / Phases that got their profiles by fallback (not listed, borrowed from the fallback phase), in PHASES order; doctor's note reads only this, it doesn't re-compare against the raw JSON. */
  readonly fallbacks: readonly { phase: Phase; from: Phase }[];
}

const USAGE_LOG = ".sandcastle/logs/usage.jsonl";
/** 档案名 → { until, at }（恢复时间含余量、撞限额那一刻）；旧版本写的是纯数字，读取也认（ADR 0013）。 / Profile name → { until, at } (reset time with slack, and the moment the limit was hit); older versions wrote plain numbers, which reads still accept (ADR 0013). */
const LIMITS_FILE = ".sandcastle/logs/limits.json";

/** 只认这两份配置文件的路径。 / Only these two config files' paths are recognized. */
export type SandcastleFileName = "models.json" | ".env";

/** 已 warn 过的旧路径回退（按新路径去重），warn 只打一次。 / Old-path fallbacks already warned about (deduped per new path), so the warning prints once. */
const migrationWarned = new Set<string>();

/**
 * models.json / .env 的路径：跟 configDir 走（默认 `<cwd>/.sandcastle/`，设了 SANDCASTLE_PROJECT_DIR 就是那个目录）。
 * 新路径不存在、而旧路径 `<cwd>/.sandcastle/<name>` 存在且两者不同时，沿用旧路径（ADR 0013：onboard 仍写在旧路径）并 warn 一次请人挪过去。
 * Path of models.json / .env: follows configDir (default `<cwd>/.sandcastle/`; with SANDCASTLE_PROJECT_DIR set, that directory).
 * When the new path is missing but the old `<cwd>/.sandcastle/<name>` exists and the two differ, the old path is kept (ADR 0013: onboard still writes the old path) and a warning asking to move it prints once.
 */
export function sandcastleFile(name: SandcastleFileName, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  const newPath = join(configDir(cwd, env), name);
  const oldPath = join(cwd, ".sandcastle", name);
  if (resolve(newPath) !== resolve(oldPath) && !existsSync(newPath) && existsSync(oldPath)) {
    if (!migrationWarned.has(newPath)) {
      migrationWarned.add(newPath);
      console.warn(
        t(
          `还在用旧路径 ${oldPath}：models.json / .env 已改跟 SANDCASTLE_PROJECT_DIR 走，请挪到 ${newPath}`,
          `still using the old path ${oldPath}: models.json / .env now follow SANDCASTLE_PROJECT_DIR; move it to ${newPath}`,
        ),
      );
    }
    return oldPath;
  }
  return newPath;
}

const SECRET_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * 脚本统一给容器设的上下文预算（CLAUDE.md「Context budget」），档案不能改。
 * Context budget the pipeline sets for every container (CLAUDE.md "Context budget"); profiles can't change it.
 */
const RESERVED_ENV = ["CLAUDE_CODE_AUTO_COMPACT_WINDOW"];
/**
 * Claude 凭据：不能跟着请求发到别家的接口。容器级 env 里清空（CLAUDE_CREDENTIALS_CLEARED），只有 Claude 档案的会话从 stdin 拿到（agentFor）。
 * Claude credentials: they must not be sent to another vendor's API. Cleared in the container-level env (CLAUDE_CREDENTIALS_CLEARED); only Claude profiles' sessions receive them, over stdin (agentFor).
 */
export const CLAUDE_CREDENTIALS: readonly string[] = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
/**
 * 合进 sandbox env，覆盖 sandcastle 从 .sandcastle/.env 读到的凭据：容器的 env 在 podman run 时定死，同一个容器会先后跑 Claude 和别家的会话，凭据只能按会话给。
 * Merged into the sandbox env to override the credentials sandcastle reads from .sandcastle/.env: the container's env is fixed at podman run and one container may run both Claude and other vendors' sessions, so credentials can only be given per session.
 */
export const CLAUDE_CREDENTIALS_CLEARED: Readonly<Record<string, string>> = Object.fromEntries(CLAUDE_CREDENTIALS.map((k) => [k, ""]));
/**
 * 容器级 env 里要清空的凭据，sandboxProviderEnv（main.ts 的 sandboxFor 和 prep 的 sandbox 都经它）展开它：总有 Claude 凭据；配了 agentApp（#188）时
 * 再加 GH_TOKEN（provider env 优先，盖掉 .sandcastle/.env 里残留的旧 token），会话里的 token 由 agentFor 按会话从 stdin 给。
 * 没配 agentApp 时就是 CLAUDE_CREDENTIALS_CLEARED，容器 env 不变。
 * extra（S05d2，#254）是按阶段清单额外要清空的键（credentialKeysToClear 的结果）：配了清单时被任一阶段排除的键也覆盖成空串；
 * 不传或为空时输出不变。
 * Credentials to blank in the container-level env; sandboxProviderEnv (used by main.ts's sandboxFor and prep's sandbox) spreads it: always the Claude
 * credentials, plus GH_TOKEN when agentApp is configured (#188) (provider env wins, overriding an old token left in
 * .sandcastle/.env); the session's token comes from agentFor over stdin. Without agentApp it is exactly
 * CLAUDE_CREDENTIALS_CLEARED, so the container env is unchanged.
 * extra (S05d2, #254) lists further keys to blank per the phase allow-list (credentialKeysToClear's output): with the list
 * configured, keys excluded by any phase are also overridden with empty strings; without it the output is unchanged.
 */
export function containerCredentialsCleared(agentApp: boolean, extra?: readonly string[]): Record<string, string> {
  const base = agentApp ? { ...CLAUDE_CREDENTIALS_CLEARED, GH_TOKEN: "" } : { ...CLAUDE_CREDENTIALS_CLEARED };
  return extra && extra.length > 0 ? { ...base, ...Object.fromEntries(extra.map((k) => [k, ""])) } : base;
}

/**
 * 沙箱会话里 gh 定位本仓库用的 env（#573）：ECS 沙箱的仓库由 syncIn 从 bundle clone 进来，origin 不是 GitHub 地址，
 * `gh issue view` / `gh api` 报「none of the git remotes … point to a known GitHub host」。非 ECS（Podman bind-mount 的是
 * 真仓库）、forge 不是 github、或宿主机没解析出仓库（repo 缺失）时返回空对象——Podman 的行为不变；否则注入
 * `GH_REPO=<owner>/<repo>`，主机不是 github.com（企业版）时再加 `GH_HOST=<host>`，让 gh 在沙箱里也认得出企业版主机。
 * 两个键不是凭据（ADR 0015），照 claudeEnv 的方式进容器级 env、不走 stdin；用户在 .sandcastle/.env 里自己写了
 * GH_REPO 时被它覆盖，可以接受。
 * The env for gh to locate this repository inside the sandbox session (#573): the ECS sandbox's repository is cloned by
 * syncIn from a bundle, so origin isn't a GitHub address and `gh issue view` / `gh api` report "none of the git remotes …
 * point to a known GitHub host". Returns an empty object when it's not ECS (Podman bind-mounts the real repository), the
 * forge isn't github, or the host resolved no repository (repo missing) — Podman behaves as before; otherwise injects
 * `GH_REPO=<owner>/<repo>`, plus `GH_HOST=<host>` when the host isn't github.com (an enterprise install), so gh recognizes
 * the enterprise host inside the sandbox too. Neither key is a credential (ADR 0015): it goes into the container-level env
 * the claudeEnv way, not over stdin; a GH_REPO the user wrote in .sandcastle/.env is overridden by it, which is accepted.
 */
export function ghRepoEnv(isEcs: boolean, forgeName: string, repo: { nameWithOwner: string; host?: string } | undefined): Record<string, string> {
  if (!isEcs || forgeName !== "github" || repo === undefined) return {};
  // github.com 是 gh 的默认主机，不用 GH_REPO 之外再指；企业版主机才需要（gh 的 GH_HOST）。
  // github.com is gh's default host, nothing beyond GH_REPO is needed; an enterprise host is (gh's GH_HOST).
  return repo.host !== undefined && repo.host !== "github.com" ? { GH_REPO: repo.nameWithOwner, GH_HOST: repo.host } : { GH_REPO: repo.nameWithOwner };
}

/**
 * 凭据全集（S05d2，#254）：.sandcastle/.env 里有值的键 ∪ Claude 的两个凭据键（容器级 env 总要清空它们，无论 .env 列没列）
 * ∪ forge 的 token 键（agentApp 现签的安装 token 用它，#188）。排序去重。main.ts 用它喂 phaseCredentials 算各阶段允许的键。
 * The full credential set (S05d2, #254): the valued keys of .sandcastle/.env ∪ Claude's two credential keys (always blanked in
 * the container-level env whether or not .env lists them) ∪ the forge's token key (for the installation token agentApp mints,
 * #188). Sorted and deduped. main.ts feeds it to phaseCredentials to compute each phase's allowed keys.
 * exclude 里的键（main.ts 传 [project.notify.env]）不进全集：宿主机用的凭据（ADR 0004）永远清空、不注入，任何阶段都不允许（fail-closed）。
 * Keys in exclude (main.ts passes [project.notify.env]) stay out of the universe: host-side credentials (ADR 0004) are
 * always blanked and never injected, allowed for no phase (fail-closed).
 */
export function credentialUniverse(tokenEnv?: string, exclude: readonly string[] = []): string[] {
  const out = new Set([...Object.keys(sandcastleEnv()), ...CLAUDE_CREDENTIALS, ...(tokenEnv ? [tokenEnv] : [])]);
  for (const k of exclude) out.delete(k);
  return [...out].sort();
}

/**
 * 容器级 env 要额外清空的键（S05d2，#254）：全集里不在 containerKeys（所有阶段都允许的键）里的每一个——库里没法让 .env 的键
 * 不进 `podman run -e`，只能空串覆盖，所以会话和门槛里还要 env -u（拿到的是空串而不是没有变量）。
 * Keys to blank additionally in the container-level env (S05d2, #254): every universe key not among containerKeys (the keys
 * every phase allows) — the library can't keep an .env key out of `podman run -e`, only override it with an empty string, so
 * sessions and gates still env -u it (an empty string rather than a missing variable).
 */
export function credentialKeysToClear(universe: readonly string[], containerKeys: readonly string[]): string[] {
  const keep = new Set(containerKeys);
  return universe.filter((k) => !keep.has(k));
}

/** claude-code 撞订阅限额的报错，如「You've hit your 5-hour limit · resets 6:20am (UTC)」。 */
export const CLAUDE_LIMIT_PATTERN = /hit your .*?limit/i;
/**
 * 会话中途的认证失效（401、token 过期、要 /login、authentication_error）：对所有档案生效，不新增 models.json 配置项（#62 之三）。
 * review 和 prep 会话没有 completionSignal，命中只能从输出文本里认，所以不能只匹配 401。
 * A mid-session authentication failure (401, expired token, /login required, authentication_error): applies to every profile, no new models.json option (#62 part 3).
 * Review and prep sessions have no completionSignal, so a hit can only be spotted in the output text — matching bare 401s isn't enough.
 */
export const AGENT_AUTH_PATTERN = /invalid api key|please run \/login|oauth token (?:has )?expired|authentication_error|API Error: 401/i;
/**
 * 输出那条路只认「以这些报错开头」的行（允许行首空白或 Error: 一类前缀），句子中间、反引号里引用到的不算（#142 打回后收窄）。
 * 前缀组靠回溯也能认「API Error: 401」这一类本身就是报错开头的行。抛出来的错误不走这里，照旧整段匹配（authLine）。
 * The output path only counts lines *starting* with one of these errors (leading whitespace or an Error:-style prefix allowed); quotes mid-sentence or inside backticks don't count (narrowed after #142's review).
 * Via backtracking the prefix group also admits lines that themselves start with the error, like "API Error: 401". Thrown errors don't go through here; they keep the whole-text match (authLine).
 */
const AGENT_AUTH_LINE = new RegExp(`^\\s*(?:[\\w ]{0,24}error:\\s*)?(?:${AGENT_AUTH_PATTERN.source})`, "i");
/** 输出那条路只查很短的输出：更长的多半是正常会话，结论里引用到关键词不算（#142 打回后收窄）。 / The output path only checks very short output: anything longer is most likely a normal session, and a keyword quoted in its conclusions doesn't count (narrowed after #142's review). */
const AUTH_OUTPUT_MAX_CHARS = 500;
/** 文本里第一条命中认证失效的行（截到 200 个字符），没有返回 undefined。 / The first line matching an auth failure (truncated to 200 characters); undefined when none. */
const authLine = (text: string): string | undefined =>
  text.split("\n").map((l) => l.trim()).find((l) => AGENT_AUTH_PATTERN.test(l))?.slice(0, 200);
/** 输出那条路的行首锚定匹配（AGENT_AUTH_LINE）：第一条以报错开头的行，没有返回 undefined。 / The output path's line-anchored match (AGENT_AUTH_LINE): the first line starting with an error; undefined when none. */
const authStartLine = (text: string): string | undefined =>
  text.split("\n").find((l) => AGENT_AUTH_LINE.test(l))?.trim().slice(0, 200);
/** 认不出重置时间时跳过这个档案多久。 / How long to skip a profile when the reset time can't be read. */
const UNKNOWN_RESET_SKIP_MS = 60 * 60_000;
const RESET_SLACK_MS = 2 * 60_000;

// ---------------------------------------------------------------------------
// 读配置
// Reading the config
// ---------------------------------------------------------------------------

/** 报错的文字：Error 只取 message，不带「Error: 」前缀。 / An error's text: just the message for an Error, without the "Error: " prefix. */
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const fail = (message: string): never => {
  throw new Error(`${sandcastleFile("models.json")}${t("：", ": ")}${message}`);
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * .env（sandcastleFile 解析的那份）里列出且有值的键（值取文件里的，空的取宿主机环境变量），两边都没值的不带。
 * 进容器靠 sandpipe 显式传：sandboxProviderEnv 把它并进沙箱 provider env（#1258）——上游 sandcastle 只读写死的
 * <repo>/.sandcastle/.env，SANDCASTLE_PROJECT_DIR 指到别处时读不到。导出给 main.ts：把有值的各项登记成脱敏的敏感值（#236）。
 * The keys listed with a value in .env (the one sandcastleFile resolves) (values from the file; empty ones from the host
 * environment); keys with no value either way are dropped. sandpipe passes them into the container explicitly:
 * sandboxProviderEnv merges them into the sandbox provider env (#1258) — upstream sandcastle only reads the hard-coded
 * <repo>/.sandcastle/.env and misses it when SANDCASTLE_PROJECT_DIR points elsewhere. Exported for main.ts, which registers
 * the valued entries as redaction secrets (#236).
 */
export function sandcastleEnv(): Record<string, string> {
  return sandcastleEnvAt(process.cwd());
}

/**
 * sandcastleEnv 的按项目根版本：读 `<cwd>`（传的是项目根）下 sandcastleFile(".env", cwd, env) 解析的那份，键与
 * 取值口径完全一致（文件里的值优先、空的退宿主机同名变量）。env 只决定找哪份文件（经 configDir 读其中的
 * SANDCASTLE_PROJECT_DIR），缺省 process.env，行为不变；工厂总览（#1321）给每个登记项目建自己的脱敏集合时传
 * `{}`，直接读 `<root>/.sandcastle/.env`，不让控制台进程自己的 SANDCASTLE_PROJECT_DIR 把每个项目都指到同一份。
 * 单项目控制台与报告仍走进程 cwd 的 sandcastleEnv()，行为不变。
 * The per-project-root version of sandcastleEnv: reads the file sandcastleFile(".env", cwd, env) resolves under
 * `<cwd>` (pass the project root), with the exact same keys and value rules (the file's value first, empty ones
 * falling back to the same-named host variable). env only decides which file is found (configDir reads its
 * SANDCASTLE_PROJECT_DIR) and defaults to process.env, unchanged; the factory overview (#1321) passes `{}` when
 * building each registered project's own redaction set, reading `<root>/.sandcastle/.env` directly so the console
 * process's own SANDCASTLE_PROJECT_DIR can't point every project at the same file. The single-project console and
 * the report keep using the process-cwd sandcastleEnv(), unchanged.
 */
export function sandcastleEnvAt(cwd: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const path = sandcastleFile(".env", cwd, env);
  if (!existsSync(path)) return {};
  const vars = parseEnv(readFileSync(path, "utf8"));
  const resolved: Record<string, string> = {};
  for (const k of Object.keys(vars)) {
    const value = vars[k] || process.env[k];
    if (value) resolved[k] = value;
  }
  return resolved;
}
const sandcastleEnvKeys = () => new Set(Object.keys(sandcastleEnv()));

/**
 * 沙箱 provider env 的合并（#1258，main.ts 的 sandboxFor 与 prep 沙箱都经它）：base（claudeEnv）→ sandcastleEnv()（解析出的
 * .env，上游读不到外置的那份，这里显式带进去；上游 mergeProviderEnv 里 provider env 盖过它自己读的）→ 调用方 env →
 * containerCredentialsCleared(agentApp, clear) → after（ghRepoEnv）→ notifyKeys 置空串。清空排在 .env 之后，该清的照样清空。
 * Merging the sandbox provider env (#1258; main.ts's sandboxFor and the prep sandbox both go through it): base (claudeEnv) →
 * sandcastleEnv() (the resolved .env, which upstream can't see when it's external, so it's carried in explicitly; in
 * upstream's mergeProviderEnv the provider env overrides what upstream read itself) → the caller env →
 * containerCredentialsCleared(agentApp, clear) → after (ghRepoEnv) → notifyKeys blanked. Clearing comes after .env, so
 * whatever must be blanked still is.
 */
export function sandboxProviderEnv(o: {
  base: Record<string, string>;
  env: Record<string, string>;
  agentApp: boolean;
  clear?: readonly string[];
  after?: Record<string, string>;
  notifyKeys: readonly string[];
}): Record<string, string> {
  return {
    ...o.base, ...sandcastleEnv(), ...o.env, ...containerCredentialsCleared(o.agentApp, o.clear), ...o.after, ...Object.fromEntries(o.notifyKeys.map((k) => [k, ""])),
  };
}

/**
 * .sandcastle/.env 里有值的 Claude 凭据，按 CLAUDE_CREDENTIALS 的顺序。
 * Claude credentials with a value in .sandcastle/.env, in CLAUDE_CREDENTIALS order.
 */
function claudeCredentials(): [string, string][] {
  const env = sandcastleEnv();
  return CLAUDE_CREDENTIALS.flatMap((k): [string, string][] => (env[k] ? [[k, env[k]]] : []));
}

/**
 * 凭据指纹：对 sandcastleEnv()（.sandcastle/.env 列出的键）按键排序后的 JSON 求 sha256。
 * 只用来比较「凭据换过没有」（#62 之三）；不打印、不写日志——它概括了全部凭据的值。没有挂载 ~/.claude 一类的凭据文件，算这一份就够。
 * Credentials fingerprint: sha256 of sandcastleEnv()'s JSON (.sandcastle/.env's keys) with keys sorted.
 * Only used to compare "have the credentials changed" (#62 part 3); never printed or logged — it summarizes every credential's value. No ~/.claude-style credential files are mounted, so this one source is enough.
 */
export function credentialsFingerprint(): string {
  const env = sandcastleEnv();
  const sorted = Object.fromEntries(Object.keys(env).sort().map((k) => [k, env[k]]));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function parseProfile(name: string, raw: unknown, warn: (m: string) => void): Profile & { readonly refs: readonly { where: string; variable: string }[] } {
  const at = `profiles.${name}`;
  if (!isRecord(raw)) return fail(t(`${at} 要是对象`, `${at} must be an object`));
  const harness = raw.harness ?? "claude-code";
  if (harness === "codex") fail(t(`${at}.harness 是 codex：还没实现，目前只支持 claude-code`, `${at}.harness is codex: not implemented yet, only claude-code is supported`));
  if (harness !== "claude-code") fail(t(`${at}.harness 只能是 claude-code`, `${at}.harness must be claude-code`));
  if (typeof raw.model !== "string" || !raw.model) fail(t(`${at}.model 要是非空字符串`, `${at}.model must be a non-empty string`));
  if (raw.effort !== undefined && !EFFORTS.includes(raw.effort as Effort)) fail(t(`${at}.effort 只能是 ${EFFORTS.join(" / ")}`, `${at}.effort must be one of ${EFFORTS.join(" / ")}`));
  if (raw.env !== undefined && !isRecord(raw.env)) fail(t(`${at}.env 要是对象`, `${at}.env must be an object`));

  const env: Record<string, string> = {};
  const refs: { where: string; variable: string }[] = [];
  for (const [key, value] of Object.entries(raw.env ?? {})) {
    if (!ENV_KEY.test(key)) fail(t(`${at}.env 的键 ${key} 不是合法的环境变量名`, `${at}.env key ${key} isn't a valid environment variable name`));
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") fail(t(`${at}.env.${key} 要是字符串或数字`, `${at}.env.${key} must be a string or number`));
    if (RESERVED_ENV.includes(key)) {
      warn(t(`${at}.env.${key} 忽略：上下文预算由脚本统一设置`, `${at}.env.${key} ignored: the context budget is set by the pipeline`));
      continue;
    }
    if (CLAUDE_CREDENTIALS.includes(key)) fail(t(`${at}.env 不能设 ${key}`, `${at}.env can't set ${key}`));
    const text = String(value);
    const ref = SECRET_REF.exec(text);
    if (ref) {
      refs.push({ where: `${at}.env.${key}`, variable: ref[1]! });
    } else if (text.includes("${")) {
      fail(t(`${at}.env.${key}：\${VAR} 只能单独作为整个值`, `${at}.env.${key}: \${VAR} must be the whole value on its own`));
    }
    env[key] = text;
  }

  const thirdParty = "ANTHROPIC_BASE_URL" in env;
  if (thirdParty && !env.ANTHROPIC_DEFAULT_HAIKU_MODEL) {
    warn(
      t(
        `${at} 发到别家但没设 ANTHROPIC_DEFAULT_HAIKU_MODEL：Claude Code 的后台小任务和子 agent 会拿 Claude 的模型名去请求别家接口`,
        `${at} goes to another vendor but doesn't set ANTHROPIC_DEFAULT_HAIKU_MODEL: Claude Code's background tasks and subagents would request Claude model names from that vendor`,
      ),
    );
  }
  if (raw.limitPattern !== undefined && typeof raw.limitPattern !== "string") fail(t(`${at}.limitPattern 要是正则字符串`, `${at}.limitPattern must be a regex string`));
  let limitPattern = CLAUDE_LIMIT_PATTERN;
  if (typeof raw.limitPattern === "string") {
    try {
      limitPattern = new RegExp(raw.limitPattern, "i");
    } catch (e) {
      fail(t(`${at}.limitPattern 不是合法的正则：`, `${at}.limitPattern isn't a valid regex: `) + errorText(e));
    }
  } else if (thirdParty) {
    warn(
      t(
        `${at} 发到别家但没设 limitPattern：撞了它的限额认不出来，只会当成普通报错`,
        `${at} goes to another vendor but doesn't set limitPattern: hitting its limit won't be recognized and counts as an ordinary error`,
      ),
    );
  }
  if (raw.resetTimeZone !== undefined) {
    if (typeof raw.resetTimeZone !== "string") fail(t(`${at}.resetTimeZone 要是时区名，如 Asia/Shanghai`, `${at}.resetTimeZone must be a time zone name, e.g. Asia/Shanghai`));
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: raw.resetTimeZone as string });
    } catch {
      fail(t(`${at}.resetTimeZone 不是合法的时区：`, `${at}.resetTimeZone isn't a valid time zone: `) + String(raw.resetTimeZone));
    }
  }
  // 上下文预算（#824）：三项都可省、省掉的取缺省（BUDGET_DEFAULTS）；都要是正整数，合并后要满足 soft < hard ≤ total。
  // Context budget (#824): every entry optional (missing ones take BUDGET_DEFAULTS); all positive integers, and merged values must satisfy soft < hard ≤ total.
  const maybeBudget: unknown = raw.budget;
  if (maybeBudget !== undefined && !isRecord(maybeBudget)) fail(t(`${at}.budget 要是对象`, `${at}.budget must be an object`));
  const rawBudget: Record<string, unknown> = isRecord(maybeBudget) ? maybeBudget : {};
  const budgetNumber = (key: "total" | "soft" | "hard"): number => {
    const v = rawBudget[key];
    if (v === undefined) return BUDGET_DEFAULTS[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) fail(t(`${at}.budget.${key} 要是正整数`, `${at}.budget.${key} must be a positive integer`));
    // TS 的控制流在「取反守卫 + fail」后丢掉 typeof 收窄，这里按本文件惯例在守卫后断言（校验已做）。
    // TS's control flow drops the typeof narrowing after a negated guard plus fail; assert after the guard like this file does (validation done).
    return v as number;
  };
  const budget = { total: budgetNumber("total"), soft: budgetNumber("soft"), hard: budgetNumber("hard") };
  if (budget.soft >= budget.hard) fail(t(`${at}.budget.soft 要小于 hard`, `${at}.budget.soft must be less than hard`));
  if (budget.hard > budget.total) fail(t(`${at}.budget.hard 不能大于 total`, `${at}.budget.hard must not exceed total`));
  return {
    name,
    model: raw.model as string,
    effort: raw.effort as Effort | undefined,
    env,
    thirdParty,
    limitPattern,
    resetTimeZone: raw.resetTimeZone as string | undefined,
    budget,
    refs,
  };
}

function parseConfig(text: string, envKeys: Set<string>, warn: (m: string) => void): ModelsConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return fail(t("不是合法的 JSON：", "invalid JSON: ") + errorText(e));
  }
  if (!isRecord(raw) || !isRecord(raw.profiles) || !isRecord(raw.phases)) return fail(t("要有 profiles 和 phases 两个对象", "must have two objects, profiles and phases"));
  const profiles = new Map(Object.entries(raw.profiles).map(([name, p]) => [name, parseProfile(name, p, warn)]));
  for (const key of Object.keys(raw.phases)) {
    if (!PHASES.includes(key as Phase)) fail(t(`phases 里的 ${key} 不是阶段；阶段是 ${PHASES.join(" / ")}`, `${key} in phases isn't a phase; phases are ${PHASES.join(" / ")}`));
  }
  const phases = {} as Record<Phase, string[]>;
  const fallbacks: { phase: Phase; from: Phase }[] = [];
  for (const phase of PHASES) {
    // re-review、accept、verify 是后加的阶段：老项目没写时沿用回退阶段的档案（re-review / accept → review，verify → implement，ADR 0019），不用改配置；写了就照常校验。
    // re-review, accept and verify were added later: old projects that don't list them reuse the fallback phase's profiles (re-review / accept → review, verify → implement, ADR 0019) without a config change; if listed, they're validated as usual.
    let fallback: Phase | undefined;
    if (phase === "verify") fallback = "implement";
    else if (phase === "re-review" || phase === "accept") fallback = "review";
    let list: unknown = raw.phases[phase];
    if (list === undefined && fallback !== undefined) {
      // 借回退阶段的档案：记下来（循环按 PHASES 走，fallbacks 天然有序），doctor 靠它标注「这个阶段没写、是借来的」。
      // Profiles borrowed from the fallback phase: record it (the loop walks PHASES, so fallbacks is naturally ordered); doctor uses it to flag "this phase wasn't listed, it's borrowed".
      fallbacks.push({ phase, from: fallback });
      list = raw.phases[fallback];
    }
    if (!Array.isArray(list) || list.length === 0 || !list.every((p) => typeof p === "string")) {
      fail(t(`phases.${phase} 要是非空的档案名列表`, `phases.${phase} must be a non-empty list of profile names`));
    }
    for (const name of list as string[]) if (!profiles.has(name)) fail(t(`phases.${phase} 里的档案 ${name} 不在 profiles 里`, `profile ${name} in phases.${phase} isn't in profiles`));
    phases[phase] = list as string[];
  }
  // 只查阶段用到的档案：没启用的档案（比如还没填密钥的别家）不挡运行。
  // Only check profiles that phases use: unused profiles (e.g. another vendor without a key yet) don't block the run.
  for (const name of new Set(Object.values(phases).flat())) {
    for (const { where, variable } of profiles.get(name)!.refs) {
      if (!envKeys.has(variable)) fail(
          t(
            `${where} 引用的 ${variable} 不在 ${sandcastleFile(".env")} 里（或值为空）：sandpipe 只把那里列出的变量显式传进容器`,
            `${variable} referenced by ${where} isn't in ${sandcastleFile(".env")} (or is empty): sandpipe only passes the variables listed there into the container`,
          ),
        );
    }
  }
  return { profiles, phases, fallbacks };
}

let config: ModelsConfig | undefined;
/**
 * 上次读成功的 models.json 内容（去掉格式差异）和警告：没变就不重复打印。
 * Content of the last successfully read models.json (formatting stripped) and its warning text (joined by newlines): unchanged means not printed again.
 */
let lastConfigJson: string | undefined;
let lastWarningText: string | undefined;

/**
 * 读 models.json 的原文；文件不在时报中英文提示（含期望路径和 sandpipe onboard），不把 ENOENT 原样抛出去。
 * Reads models.json's raw text; when the file is missing it throws a bilingual message (with the expected path and
 * sandpipe onboard) instead of the bare ENOENT.
 */
const readConfigOrThrow = (): string => {
  const path = sandcastleFile("models.json");
  if (!existsSync(path)) throw new Error(t(`找不到 ${path}：运行 sandpipe onboard 生成`, `${path} not found: run sandpipe onboard to generate it`));
  return readFileSync(path, "utf8");
};

/**
 * doctor 用：读一遍 models.json，返回各阶段用到的档案、警告，以及靠回退得到档案的阶段；读不成直接抛。
 * For doctor: read models.json once and return the profiles each phase uses, warnings, and the phases running on a borrowed fallback; throws if it can't be read.
 */
export function inspectModels(): { phases: Record<Phase, readonly string[]>; used: Profile[]; warnings: string[]; fallbacks: readonly { phase: Phase; from: Phase }[] } {
  const warnings: string[] = [];
  const c = parseConfig(readConfigOrThrow(), sandcastleEnvKeys(), (m) => warnings.push(m));
  const used = [...new Set(Object.values(c.phases).flat())].map((name) => c.profiles.get(name)!);
  return { phases: c.phases, used, warnings, fallbacks: c.fallbacks };
}

/**
 * 被阶段用到的档案里有 Claude（非别家）的、而 .sandcastle/.env 里一个 Claude 凭据都没有：返回 [变量名]（join 成一句）；其他情况返回空。
 * run 每轮预检用（#62）。config 还没读过（没调 reloadModels）时不算缺失。别家档案缺 ${VAR} 的警告 reloadModels 已经在打。
 * A Claude (non-third-party) profile is used but .sandcastle/.env has none of the Claude credentials: returns [the variable names] (joined into one); empty otherwise.
 * Used by run's per-pass preflight (#62). An unread config (reloadModels not called yet) doesn't count as missing. Warnings about another vendor's missing ${VAR} are already printed by reloadModels.
 */
export function missingCredentials(): string[] {
  const c = config;
  if (!c) return [];
  const used = [...new Set(Object.values(c.phases).flat())].map((name) => c.profiles.get(name)!);
  return used.some((p) => !p.thirdParty) && claudeCredentials().length === 0 ? [CLAUDE_CREDENTIALS.join(" / ")] : [];
}

/**
 * 每轮开头调用。第一次读不成直接抛（运行起不来）；之后读不成就警告并沿用上一份，不打断正在跑的运行（这个提示每轮都打，要人去修）。
 * 模型行启动时打印一次，之后只在 models.json 内容变化时打「模型配置已更新」；警告只在警告文本变化时重打。
 * 内容按 JSON 解析后再序列化来比：空白和缩进不算变化，键的顺序变了算；改坏后又改回原样不算变化。
 * Called at the start of each pass. The first failed read throws (the run can't start); later failures warn and keep the previous config without interrupting the run (that warning repeats every pass, since someone needs to fix it).
 * The models line is printed once at startup, then only as "Models updated" when models.json's content changes; warnings are reprinted only when their text changes.
 * Content is compared after parsing and re-serializing the JSON: whitespace and indentation don't count, key order does; breaking the file and then restoring it doesn't count.
 */
export function reloadModels() {
  const warnings: string[] = [];
  try {
    const text = readConfigOrThrow();
    const next = parseConfig(text, sandcastleEnvKeys(), (m) => warnings.push(m));
    const key = JSON.stringify(JSON.parse(text));
    const warningKey = warnings.join("\n");
    if (warningKey !== lastWarningText) for (const w of warnings) console.warn(`  ⚠ ${sandcastleFile("models.json")}${t("：", ": ")}${w}`);
    config = next;
    const list = PHASES.map((p) => `${p}=${next.phases[p].join("→")}`).join("  ");
    if (lastConfigJson === undefined) console.log(`${t("模型：", "Models: ")}${list}`);
    else if (key !== lastConfigJson) console.log(`${t("模型配置已更新：", "Models updated: ")}${list}`);
    lastConfigJson = key;
    lastWarningText = warningKey;
  } catch (e) {
    if (!config) throw e;
    console.warn(`  ⚠ ${errorText(e)}${t("；沿用上一次读到的配置", "; keeping the previously loaded config")}`);
  }
}

// ---------------------------------------------------------------------------
// 档案 → agent provider
// Profile → agent provider
// ---------------------------------------------------------------------------

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * --settings 传给沙箱里每个 claude 进程的设置：关掉 Claude Code 自带的提交 / PR 署名。
 * 别家档案只改环境变量，Claude Code 不知道实际模型，会把提交署名成 Anthropic 的（如 Claude Opus 5.5）；
 * 统一不署模型名，各阶段实际用的档案看 PR 正文的 Usage 表。includeCoAuthoredBy 和 attribution 是新旧两代开关，都写上。
 * Settings passed as --settings to every claude process in the sandbox: Claude Code's built-in commit / PR attribution is off.
 * Third-party profiles only change environment variables, so Claude Code doesn't know the real model and would attribute commits to an Anthropic one (e.g. Claude Opus 5.5);
 * no model name anywhere, and the profile each phase actually used is in the PR body's Usage table. includeCoAuthoredBy and attribution are the two generations of the switch; both are set.
 */
export const NO_ATTRIBUTION_SETTINGS = { includeCoAuthoredBy: false, attribution: { commit: "", pr: "" } } as const;

/**
 * 凭据行读完后接在 claude 前面：`cat |` 把 stdin 里剩下的提示词转成管道再 exec claude。Daytona 等远端沙箱把 stdin 落成
 * 普通文件（`{ …; } < 文件`），read 读完凭据行后文件位置停在提示词开头；但 claude 是重新打开 `/dev/stdin` 读输入的，
 * Linux 上重新打开普通文件会从头读，凭据行就跟着提示词进了模型的输入（整体验收发现、Daytona 上实测复现）。管道没有
 * 「从头读」，重新打开也只拿到剩下的提示词；Podman 本来就是管道，多一层 cat 行为不变。
 * Goes in front of claude once the credential lines are read: `cat |` turns the prompt left on stdin into a pipe, then
 * exec's claude. Remote sandboxes such as Daytona put stdin in a regular file (`{ …; } < file`); after read takes the
 * credential lines the file offset sits at the prompt, but claude reopens `/dev/stdin` to read its input, and on Linux
 * reopening a regular file starts from the top, so the credential lines reached the model's input along with the prompt
 * (found in the full acceptance run, reproduced on Daytona). A pipe can't be reread from the top, so a reopen sees only
 * the remaining prompt; Podman already uses a pipe, where the extra cat changes nothing.
 */
export const STDIN_PIPE = "cat | exec ";

/**
 * createSandbox 里的 sandbox.run 不用 agent provider 的 env（只用容器启动时的），所以档案的 env 加在命令前面：
 * `env -u … K=V claude --settings … …`，另加 SANDCASTLE_PROFILE（implementer 在进度评论里写明用的档案）。命令在容器里由 sh -c 执行，`${VAR}` 写成 "$VAR"，密钥不出现在宿主机的命令行里。
 * `--settings` 带 NO_ATTRIBUTION_SETTINGS：claude 的自带署名关掉（所有档案、resume 会话都一样）。
 *
 * Claude 凭据不在容器级 env 里（main.ts 用 containerCredentialsCleared 清空），按会话给：
 * - Claude 档案：.env 里有值的凭据每个一行放在 prompt 前面从 stdin 送进去，sh 用 read 读进没导出的变量、export 后 exec 成 claude，
 *   值不进任何命令行，sh 被替换掉；没值的凭据 `env -u`（容器里是空串）。
 * - 别家档案：`env -u` 两个凭据，stdin 只有 prompt，这次会话起的进程都没有凭据（之前 Claude 会话留在后台的进程除外）。
 * ghToken（#188，配了 agentApp 时 runAgent 传入的 GitHub App 安装 token）：两种档案都加进 stdin 凭据行（排在 Claude 凭据后面），
 * 别家档案原来 creds 为空、直接走 envPrefix 的分支也因此走 read/export，照旧 `env -u` 掉 Claude 凭据。
 *
 * allowed（S05d2，#254，配了 runPolicy.credentials（allow / deny 任一）时 runAgent 传入的本阶段允许凭据，键→现读的值，允许了但当前没有值的键值是 ""）：
 * 受管键（credentialUniverse）里本阶段允许且有值的每个都走同样的 read/export 从 stdin 注入，其余受管键全部 `env -u`；
 * ghToken 的键不在 allowed 里时不并入（token 不进这次会话）。第三方档案仍不给 Claude 的两个键，和清单无关。
 * exclude（main.ts 传 [project.notify.env]）里的键算受管、总被 `env -u`，即使 allowed 里带了也不注入（fail-closed，ADR 0004）。
 * 参数不传（没配清单）时命令行和 stdin 与原来逐字相同。
 *
 * Profile env goes in front of the command because sandbox.run in createSandbox ignores the agent provider's env: `env -u … K=V claude --settings … …`,
 * plus SANDCASTLE_PROFILE. The command runs under sh -c in the container; `${VAR}` becomes "$VAR", so secrets never appear on the host's command line.
 * `--settings` carries NO_ATTRIBUTION_SETTINGS: Claude's built-in attribution is off (the same for every profile and for resumed sessions).
 * Claude credentials aren't in the container-level env (main.ts clears them with containerCredentialsCleared); they're given per session:
 * - Claude profiles: each credential with a value goes as one stdin line ahead of the prompt; sh reads it into an unexported variable, exports it and execs claude,
 *   so the value is on no command line and sh is replaced; credentials without a value are `env -u`'d (they're empty strings in the container).
 * - Other vendors' profiles: both credentials are `env -u`'d and stdin is just the prompt, so no process the session starts has them (except background processes an earlier Claude session left running).
 * ghToken (#188, the GitHub App installation token runAgent passes when agentApp is configured): added to the stdin credential lines for both kinds of
 * profiles (after the Claude credentials); other vendors' profiles, whose creds used to be empty so the command went straight through envPrefix, take the
 * read/export path too, still `env -u`ing the Claude credentials.
 *
 * allowed (S05d2, #254, the phase's allowed credentials runAgent passes when runPolicy.credentials (allow or deny — either) is configured, key → freshly read value, ""
 * for a key allowed but currently without one): every managed key (credentialUniverse) allowed for this phase with a value goes over stdin through the
 * same read/export, and every other managed key is `env -u`'d; when ghToken's key isn't in allowed the token stays out of this session. Third-party
 * profiles still never get Claude's two keys, list or not. Keys in exclude (main.ts passes [project.notify.env]) count as managed and are always
 * `env -u`'d, never injected even when allowed carries them (fail-closed, ADR 0004). Without the parameter (no list configured) the command line and stdin are byte-for-byte as before.
 */
export function agentFor(
  profile: Profile,
  env: Record<string, string>,
  phase?: Phase,
  onModelUsage?: (mu: Record<string, ModelUsageEntry>) => void,
  ghToken?: string,
  allowed?: Record<string, string>,
  exclude: readonly string[] = [],
): sandcastle.AgentProvider {
  const base = sandcastle.claudeCode(profile.model, { env, ...(profile.effort ? { effort: profile.effort } : {}) });
  // SANDCASTLE_PHASE 给 .claude/hooks/sandcastle-context.mjs：上下文到预算时按阶段给出不同的收尾要求。
  // SANDCASTLE_PHASE is for .claude/hooks/sandcastle-context.mjs: at the budget it gives a different wrap-up request per phase.
  // 三个预算变量（#824）同给 hook：值取档案合并缺省后的结果，hook 读环境变量之前先随命令行进容器。
  // The three budget vars (#824) go to the hook too, with the profile's defaults-merged values, riding the command line into the container until the hook reads env.
  const assignments = Object.entries({
    ...profile.env,
    SANDCASTLE_PROFILE: profile.name,
    SANDCASTLE_BUDGET_SOFT: String(profile.budget.soft),
    SANDCASTLE_BUDGET_HARD: String(profile.budget.hard),
    SANDCASTLE_BUDGET_TOTAL: String(profile.budget.total),
    ...(phase ? { SANDCASTLE_PHASE: phase } : {}),
  }).map(([k, v]) => {
    const ref = SECRET_REF.exec(v);
    return `${k}=${ref ? `"$${ref[1]}"` : shellQuote(v)}`;
  });
  const envPrefix = (unset: readonly string[]) => `env ${[...unset.map((k) => `-u ${k}`), ...assignments].join(" ")} `;
  return {
    ...base,
    // 每行都会调 parseStreamLine：result 行的 modelUsage（按模型分的用量，含子代理）先回调再交给 base，供用量记录（#53）。
    // 解析失败、不是 result 行、没有 modelUsage 都不回调；回调抛错会让 sandcastle 把这行当坏行，这里只收集、不做别的。
    // parseStreamLine is called for every line: a result line's modelUsage (per-model usage, subagents included) is handed to the callback
    // before base sees the line, feeding the usage record (#53). Parse failures, non-result lines, and lines without modelUsage don't call back;
    // a throwing callback would make sandcastle treat the line as broken, so it only collects.
    ...(onModelUsage ? {
      parseStreamLine: (line: string) => {
        try {
          const obj = JSON.parse(line);
          if (obj?.type === "result" && typeof obj.modelUsage === "object" && obj.modelUsage !== null) onModelUsage(obj.modelUsage);
        } catch {
          // 坏 JSON 吞掉，照旧交给 base / Bad JSON is swallowed; base sees the line as usual
        }
        return base.parseStreamLine(line);
      },
    } : {}),
    // resume 会话也走这里（resumeSession 是 options 的一项）。 / Resumed sessions come through here too (resumeSession is one of the options).
    buildPrintCommand: (options) => {
      const cmd = base.buildPrintCommand(options);
      // claude 后面插 --settings（NO_ATTRIBUTION_SETTINGS）：关掉自带署名，所有档案一视同仁。--settings 的优先级高于项目
      // 的 .claude/settings.json，盖不掉；sandcastle 改了命令格式、命令不再以 claude 开头时抛错，不悄悄丢掉设置。
      // --settings (NO_ATTRIBUTION_SETTINGS) goes right after claude: built-in attribution off, the same for every profile.
      // --settings outranks the project's .claude/settings.json, which can't override it; if sandcastle changes the command
      // format so it no longer starts with claude, throw rather than silently drop the settings.
      if (!cmd.command.startsWith("claude ")) {
        throw new Error(t(`agentFor 只认 claude 开头的命令，拿到的是「${cmd.command.slice(0, 40)}」`, `agentFor only knows commands starting with claude, got "${cmd.command.slice(0, 40)}"`));
      }
      const bare = `claude --settings ${shellQuote(JSON.stringify(NO_ATTRIBUTION_SETTINGS))} ${cmd.command.slice("claude ".length)}`;
      // 配了清单（S05d2，#254）：本阶段允许且有值的受管键从 stdin 注入、其余受管键 env -u，ghToken 的键不在清单里就不给。
      // 受管键并上 allowed 的键：main 的全集按 forge.tokenEnv 算，GH_TOKEN 无条件算受管（GitHub 的 token 键；GitLab 没有 agentApp，
      // env -u 一个容器里没有的键是无操作），保证被排除的键在会话里是 unset 而不是容器级的空串。
      // With the list configured (S05d2, #254): the managed keys allowed for this phase with a value go over stdin and the rest are
      // env -u'd; ghToken stays out when its key isn't in the list. The managed set is unioned with allowed's keys: main's universe
      // uses forge.tokenEnv, while GH_TOKEN always counts as managed (GitHub's token key; GitLab has no agentApp, and env -u on a key
      // absent from the container is a no-op), so an excluded key is unset in the session rather than the container's empty string.
      if (allowed !== undefined) {
        // exclude（main 传 notifyEnvKeys(project.notify)，#1013 起含全部推送目标的 URL 和飞书密钥变量）的键算受管、总被 env -u，无论 allowed 里有没有都不注入（fail-closed，ADR 0004）。
        // Keys in exclude (main passes notifyEnvKeys(project.notify), carrying every target's URL and Feishu-secret variable since #1013) count as managed and are always env -u'd, never injected
        // whether or not allowed carries them (fail-closed, ADR 0004).
        const managed = [...new Set([...credentialUniverse("GH_TOKEN"), ...Object.keys(allowed), ...exclude])].sort();
        const given = new Map<string, string>();
        for (const k of managed) {
          if (!allowed[k] || exclude.includes(k) || (profile.thirdParty && (CLAUDE_CREDENTIALS as readonly string[]).includes(k))) continue;
          given.set(k, allowed[k]);
        }
        if (ghToken && allowed.GH_TOKEN !== undefined && !exclude.includes("GH_TOKEN")) given.set("GH_TOKEN", ghToken);
        const se = stdinEnv(Object.fromEntries(given));
        return {
          ...cmd,
          // 读完凭据行后经 cat 把剩下的提示词转成管道再交给 claude（STDIN_PIPE 的注释）。 / After the credential lines, cat turns the remaining prompt into a pipe for claude (see STDIN_PIPE).
          command: `${se.prefix}${given.size > 0 ? STDIN_PIPE : ""}${envPrefix(managed.filter((k) => !given.has(k)))}${bare}`,
          stdin: se.stdin + (cmd.stdin ?? ""),
        };
      }
      // ghToken 是 #188 的 GitHub App 安装 token：两种档案都要（agent 在沙箱里读写 issue / PR 全靠它）。
      // ghToken is #188's GitHub App installation token: both kinds of profiles need it (the agent reads and writes issues / PRs with it).
      const creds: [string, string][] = [
        ...(profile.thirdParty ? [] : claudeCredentials()),
        ...(ghToken ? [["GH_TOKEN", ghToken] as [string, string]] : []),
      ];
      if (creds.length === 0) return { ...cmd, command: envPrefix(CLAUDE_CREDENTIALS) + bare };
      const given = new Set(creds.map(([k]) => k));
      const reads = creds.map((_, i) => `IFS= read -r __c${i}; `).join("");
      const exports = `export ${creds.map(([k], i) => `${k}="$__c${i}"`).join(" ")}; `;
      return {
        ...cmd,
        command: `${reads}${exports}${STDIN_PIPE}${envPrefix(CLAUDE_CREDENTIALS.filter((k) => !given.has(k)))}${bare}`,
        stdin: creds.map(([, v]) => `${v}\n`).join("") + (cmd.stdin ?? ""),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 按阶段挑档案；撞限额换下一个
// Pick a profile per phase; move to the next on a usage limit
// ---------------------------------------------------------------------------

/** 一条限额记录。 / One limit record. */
export interface LimitEntry {
  /** 在这个时刻之前跳过这个档案（epoch 毫秒，含余量）。 / Skip this profile until this time (epoch ms, slack included). */
  readonly until: number;
  /** 撞限额那一刻（epoch 毫秒）；旧数字格式读进来的条目没有。 / The moment the limit was hit (epoch ms); entries read from the old numeric format lack it. */
  readonly at?: number;
}

/**
 * 每次都从文件读限额表（#634：文件是真相源，运行中的进程靠重读感知 CLI 的清除；并行的议题在同一进程里也
 * 经文件共享——一个议题撞了 opus 的限额，写进文件后别的议题重读也一样跳过）：文件不存在或损坏当作空；
 * 值同时认旧数字（ADR 0013，at 缺省）和 { until, at } 对象，已过期和认不出的条目丢掉。
 * Read the limits table from the file every time (#634: the file is the truth and running processes notice the CLI's
 * clears by rereading; parallel tickets share through the file too — once one ticket hits opus's limit and it lands
 * in the file, the others' rereads skip it as well): a missing or corrupt file counts as empty; values are accepted
 * both as old numbers (ADR 0013, at absent) and as { until, at } objects; expired or unrecognized entries are dropped.
 */
export function readLimits(root = process.cwd()): Map<string, LimitEntry> {
  const now = Date.now();
  const out = new Map<string, LimitEntry>();
  for (const [name, entry] of readLimitsRaw(root)) {
    if (entry.until > now) out.set(name, entry);
  }
  return out;
}

/**
 * 照 readLimits 读整份限额表但不按时间过滤（#1285）：clearLimits 用它，已到期的条目也清得掉——面板把到期条目
 * 列出来标「已到期」，用户点清除就该删掉它，而不是回一句「没有生效中的记录」。readLimits 的过滤语义被调度和
 * 等限额的循环依赖，不动。文件不存在或损坏当作空；值同时认旧数字（ADR 0013，at 缺省）和 { until, at } 对象，
 * 认不出的条目丢掉。
 * Reads the whole limits table like readLimits but without the time filter (#1285): clearLimits uses it so expired
 * entries are clearable too — the panel lists expired entries marked "expired", and clearing one should delete it,
 * not answer "no active record". readLimits' filtering semantics are what scheduling and the limit-wait loops depend
 * on and stay untouched. A missing or corrupt file counts as empty; values are accepted both as old numbers (ADR
 * 0013, at absent) and as { until, at } objects; unrecognized entries are dropped.
 */
function readLimitsRaw(root: string): Map<string, LimitEntry> {
  const out = new Map<string, LimitEntry>();
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(join(root, LIMITS_FILE), "utf8"));
  } catch {
    return out;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return out;
  for (const [name, value] of Object.entries(data)) {
    const entry = parseLimitEntry(value);
    if (entry !== null) out.set(name, entry);
  }
  return out;
}

/** 一条记录的值：旧数字当 { until }（ADR 0013）；对象要 until 是数字，at 可选但得是数字；认不出返回 null。 / One record's value: an old number reads as { until } (ADR 0013); an object needs a numeric until, with an optional but numeric at; null when unrecognized. */
function parseLimitEntry(value: unknown): LimitEntry | null {
  if (typeof value === "number") return { until: value };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { until, at } = value as Record<string, unknown>;
  if (typeof until !== "number") return null;
  return typeof at === "number" ? { until, at } : { until };
}

/**
 * 原子写整份限额表（先写带 pid 的临时文件再 rename，#634：CLI 和控制进程同时清 / 记也不互相顶掉对方的临时文件）；写失败警告并返回 false。
 * Atomically write the whole limits table (a pid-suffixed temp file first, then rename, #634: the CLI clearing and the control process recording at once never clobber each other's temp files); a failed write warns and returns false.
 */
function writeLimits(root: string, all: Map<string, LimitEntry>): boolean {
  const file = join(root, LIMITS_FILE);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(all))}\n`);
    renameSync(tmp, file);
    return true;
  } catch (e) {
    console.warn(t(`  ⚠ 限额恢复时间没写进 ${LIMITS_FILE}：${errorText(e)}`, `  ⚠ Couldn't write limit reset times to ${LIMITS_FILE}: ${errorText(e)}`));
    return false;
  }
}

/**
 * 没写进文件的限额记录（#634 打回）：文件写不进去（目录只读、磁盘满……）时，只靠重读文件的话下一轮又会选中刚撞
 * 限额的档案，反复开会话、反复撞限额，死循环。这里兜底记住本进程写失败的条目；写成功时删掉同名条目，文件仍是唯一真相源。
 * Limit records that never made it into the file (#634 review): when the file can't be written (read-only dir, full
 * disk…), rereading the file alone would pick the just-limited profile again next round — reopening sessions and
 * hitting the limit forever. This keeps the entries this process failed to write; a successful write removes the
 * same-named entry, so the file stays the only source of truth.
 */
const unsavedLimits = new Map<string, LimitEntry>();

/**
 * 重读文件后并入 unsavedLimits（#634 打回）：同名取较晚的 until，过期的丢掉。写得进文件时这张表是空的，
 * 结果就是文件本身，CLI 的清除照样生效；写不进去时本进程仍跳过刚撞限额的档案，不死循环。
 * Reread the file and merge in unsavedLimits (#634 review): for the same name take the later until, drop expired ones.
 * When the file is writable the table is empty and the result is just the file, so CLI clears still work; when it
 * isn't, this process still skips the just-limited profile instead of looping forever.
 */
function effectiveLimits(): Map<string, LimitEntry> {
  const all = readLimits();
  const now = Date.now();
  for (const [name, entry] of unsavedLimits) {
    if (entry.until <= now) {
      unsavedLimits.delete(name);
      continue;
    }
    const cur = all.get(name);
    if (cur === undefined || cur.until < entry.until) all.set(name, entry);
  }
  return all;
}

/**
 * 记一条限额（读-改-写，#634）：先重读文件、只写/覆盖本次撞限额的那一个档案——整表写回会把 CLI 清掉的条目复活。
 * at 记撞限额那一刻，下一个子议题用它写「来自 <时间> 的报错」。
 * Record one limit (read-modify-write, #634): reread the file first and write/overwrite only the profile that just hit
 * the limit — writing the whole table back would resurrect entries the CLI cleared. at keeps the moment of the hit,
 * which the next sub-ticket uses to print "the error from <time>".
 */
function saveLimits(name: string, entry: LimitEntry): void {
  const all = readLimits();
  all.set(name, entry);
  // 写失败记进 unsavedLimits，本进程照样跳过它（#634 打回）。 / A failed write goes into unsavedLimits so this process still skips it (#634 review).
  if (writeLimits(process.cwd(), all)) unsavedLimits.delete(name);
  else unsavedLimits.set(name, entry);
}

/**
 * 清掉限额记录（#634 的 `sandpipe limits clear`）：不带名字清全部，带名字清那一条，返回清掉的档案名。已到期的
 * 条目也清（#1285：走 readLimitsRaw，不过滤时间）——限额面板把它们列出来标「已到期」，清掉之后行才真的消失，
 * 提示与表格一致。只改文件；等限额的循环每轮重读（sleepUntil 的 recheck、runWithProfile 选档案前），一分钟内
 * 感知、不用重启。
 * Clear limit records (#634's `sandpipe limits clear`): without a name clears everything, with a name clears that one;
 * returns the cleared profile names. Expired entries clear too (#1285: it reads through readLimitsRaw, no time
 * filter) — the limits panel lists them marked "expired", and only a real delete makes the row disappear, keeping the
 * note consistent with the table. Only the file changes; limit-waiting loops reread it every round (sleepUntil's
 * recheck, runWithProfile before picking a profile), noticing within a minute — no restart needed.
 */
export function clearLimits(name?: string, root = process.cwd()): string[] {
  const all = readLimitsRaw(root);
  if (name === undefined) {
    const cleared = [...all.keys()];
    if (cleared.length > 0) writeLimits(root, new Map());
    return cleared;
  }
  if (!all.has(name)) return [];
  all.delete(name);
  writeLimits(root, all);
  return [name];
}

/**
 * 重读 limits.json 后这个阶段档案里最早的恢复时间（#634）：有档案可用时返回不晚于 now 的值，等待循环
 * （sleepUntil 的 recheck）据此提前结束。和 runWithProfile 一样要求先 reloadModels()。
 * The earliest reset time among this phase's profiles after rereading limits.json (#634): a value no later than now
 * when some profile is usable, which the wait loop (sleepUntil's recheck) uses to end early. Like runWithProfile it
 * requires reloadModels() first.
 */
export function phaseLimitedUntil(phase: Phase): number {
  if (!config) throw new Error(t("先调用 reloadModels()", "call reloadModels() first"));
  // 并入没写进文件的记录（#634 打回），见 effectiveLimits。 / Merge in records that never reached the file (#634 review); see effectiveLimits.
  const blocked = effectiveLimits();
  const now = Date.now();
  return Math.min(...config.phases[phase].map((n) => blocked.get(n)?.until ?? now));
}

/**
 * 这个阶段的档案全都在等限额重置；untilAfterLimit 认它，等到 until 再从头跑。
 * Every profile for this phase is waiting for a limit reset; untilAfterLimit recognizes it and reruns from the start after until.
 */
export class AllProfilesLimited extends Error {
  /**
   * profiles：这个阶段在等的档案名（按配置顺序）。
   * fromRecord（#635）：本次调用一个请求都没发、纯粹按 limits.json 的记录跳过——措辞和真撞限额区分开；
   * records：该阶段每个档案的记录（at 是撞限额那一刻，旧数字格式的条目没有，ADR 0013）。
   * profiles: the names of this phase's waiting profiles (in config order).
   * fromRecord (#635): not a single request went out in this call — the profiles were skipped purely by their
   * limits.json records, worded apart from a fresh limit hit; records: one entry per profile of this phase (at is the
   * moment of the hit, absent for old-numeric entries, ADR 0013).
   */
  constructor(
    readonly phase: Phase,
    readonly until: number,
    readonly profiles: readonly string[],
    readonly fromRecord = false,
    readonly records: readonly { name: string; until: number; at?: number }[] = [],
  ) {
    super(t(`阶段 ${phase} 的档案都撞上了用量限额，最早 ${new Date(until).toLocaleString()} 恢复`, `every profile for phase ${phase} hit its usage limit; the earliest resets at ${new Date(until).toLocaleString()}`));
  }
}

/**
 * 某时刻在 timeZone 里比 UTC 快多少毫秒；timeZone 不合法时抛 RangeError。
 * How many milliseconds timeZone is ahead of UTC at a given moment; throws RangeError for an invalid timeZone.
 */
function tzOffsetMs(at: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    }).formatToParts(at).map((p) => [p.type, Number(p.value)]),
  );
  const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
  return Math.round((wall - at) / 60_000) * 60_000;
}

/**
 * 报错里的重置时间；认不出返回 null。认两种：
 * - claude-code 的「resets 6:20am (UTC)」：下一次到这个钟点的时刻。只认钟点，带日期的（每周限额）可能算早，
 *   醒来再撞上会重新等，代价是多一次失败的调用。
 * - 别家常见的「2026-11-07 15:30:00」：按 timeZone 解析（不给就按宿主机时区）。
 * Reset time in an error; null if unrecognized. Two forms:
 * - claude-code's "resets 6:20am (UTC)": the next time that clock time comes round. Only the clock time is read, so dated (weekly) limits may resolve early;
 *   hitting the limit again after waking just waits again, at the cost of one more failed call.
 * - the common "2026-11-07 15:30:00" from other vendors: parsed in timeZone (the host's zone if not given).
 */
export function limitResetAt(message: string, timeZone?: string, now = Date.now()): number | null {
  const clock = /resets\b.*?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i.exec(message);
  if (clock) {
    const hour = (Number(clock[1]) % 12) + (clock[3]!.toLowerCase() === "pm" ? 12 : 0);
    const minute = Number(clock[2] ?? 0);
    const zone = clock[4]!.trim();
    try {
      const today = new Date(now + tzOffsetMs(now, zone));
      for (let day = 0; day <= 1; day++) {
        const wall = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day, hour, minute);
        const at = wall - tzOffsetMs(wall, zone);
        if (at > now) return at;
      }
    } catch {
      return null;
    }
    return null;
  }
  const stamp = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(message);
  if (stamp) {
    const [y, mo, d, h, mi, s] = stamp.slice(1).map((v) => Number(v ?? 0));
    const wall = Date.UTC(y!, mo! - 1, d!, h!, mi!, s!);
    const at = timeZone ? wall - tzOffsetMs(wall, timeZone) : new Date(y!, mo! - 1, d!, h!, mi!, s!).getTime();
    return at > now ? at : null;
  }
  return null;
}

/** 有的报错不抛出来，而是作为最后的输出、不带完成信号返回。 / Some errors aren't thrown but returned as the final output without the completion signal. */
const limitText = (run: AgentRun, p: Profile) => {
  if (run.completionSignal !== undefined) return undefined;
  const tail = run.stdout.slice(-2000);
  return p.limitPattern.test(tail) || MODEL_LIMIT_BODY.test(tail) ? tail : undefined;
};

/**
 * 看门狗强制结束的文案（#921，原文在 src/sandbox/podman.ts 的 watchdog；不 import——src/sandbox/ 是受保护路径，ADR 0008）：
 * exec 没有返回时进程被 SIGKILL、退出码 137，库把带 [sandpipe] 前缀的这句 stderr 拼进报错；中英两份都认。
 * 导出给 session-complete.ts（#929）：completedDespiteLoss 与下面撞限额前的守卫用完全相同的判定。
 * The watchdog's force-ended wording (#921; the original lives in src/sandbox/podman.ts's watchdog, not imported — src/sandbox/
 * is a protected path, ADR 0008): when exec never returns the process is SIGKILLed with exit code 137 and the library splices
 * the stderr carrying this sentence with a [sandpipe] prefix into the error. Both the Chinese and English copies count.
 * Exported for session-complete.ts (#929): completedDespiteLoss shares this exact predicate with the limit guard below.
 */
export const WATCHDOG_EXEC_LOST = /agent 进程已退出但 podman exec 没有返回|the agent process exited but podman exec never returned/i;

/** claude-code 认不出模型时的报错标记（#734）。 / The marker claude-code reports when it can't recognize the model (#734). */
const UNRECOGNIZED_MODEL = /unrecognized_model/;

/**
 * 可疑限额（#734）：第三方端点档案的会话以 unrecognized_model 失败。上游真撞每周 / 月用量上限时，claude-code 会在
 * 回退路径里把带 [1m] 后缀的模型名原样发出、拿到「模型不存在」（1211），再报成 unrecognized_model——真正的限额报错
 * （1310）被吞掉，limitPattern 匹配不上。这类失败照限额路径走（认不出重置时间，跳 1 小时）。只认配了
 * ANTHROPIC_BASE_URL 的档案；Anthropic 自己报这个就是模型名配错，照旧按普通失败抛出。#957 修订过的决定（2026-12-23，
 * 「保留 #734 的 unrecognized_model 可疑限额」）：这条规则照 #734 原样保留，exec 断连的判定赶在它之前——报错里同时
 * 有退出码 125 / 137 或 no exec session 和 unrecognized_model 时，先按 ExecDisconnectError 走临时错误重试，不进限额。
 * A suspected limit (#734): a third-party-endpoint profile's session fails with unrecognized_model. When the upstream
 * has really hit its weekly/monthly usage cap, claude-code sends the [1m]-suffixed model name as is on a fallback path,
 * gets "model not found" (1211) back and reports unrecognized_model — swallowing the real limit error (1310) so
 * limitPattern can't match. Such a failure goes down the limit path (no readable reset time, skip 1 hour). Only
 * profiles with ANTHROPIC_BASE_URL count; from Anthropic itself this error just means a misconfigured model name and
 * is still thrown as an ordinary failure. #957's revised decision (2026-12-23, "keep #734's unrecognized_model
 * suspected limit") keeps this rule as is, with the exec-disconnect check running before it — an error carrying both
 * exit code 125 / 137 or "no exec session" and unrecognized_model goes down the ExecDisconnectError transient-retry
 * path first and never reaches the limit judgement.
 */
export const suspectedLimit = (text: string, p: Profile): boolean => p.thirdParty && UNRECOGNIZED_MODEL.test(text);

/**
 * 模型端明确报限额的形状（#957）：claude-code 的 `API Error: 429` 一行，或 Anthropic 错误体里的
 * `"type":"rate_limit_error"` 字段。作为限额判定的一条额外信号（#957 修订决定 3），配没配 limitPattern 的档案都认；
 * 只锚定这两种报错形状，不认光秃秃的 rate limit / quota——那会撞上 events.ts 的 EXTERNAL_QUOTA（forge / CI 限流）
 * 和 agent 输出里引用到的文字；quota / usage limit 一类错误体由各档案的 limitPattern 认。
 * The shape of a model-side limit report (#957): claude-code's `API Error: 429` line, or the `"type":"rate_limit_error"`
 * field in an Anthropic error body. It joins the limit judgement as one extra signal (#957 revised decision 3), for
 * profiles with or without limitPattern alike; anchored on those two error shapes only — a bare "rate limit" / "quota"
 * isn't recognized, which would collide with events.ts's EXTERNAL_QUOTA (forge / CI rate limits) and text quoted in
 * agent output; quota / usage-limit bodies are each profile's limitPattern's job.
 */
const MODEL_LIMIT_BODY = /API Error:\s*429\b|"type"\s*:\s*"rate_limit_error"/i;

/** 限额判定命中了哪条规则、命中在哪（#921）。 / Which rule the limit judgement hit and where (#921). */
export type LimitHit = { rule: "limitPattern" | "modelLimit" | "suspectedLimit"; index: number; match: string };

/** 用去掉 g 标志的正则副本 exec：正则可能带 g，共享的 lastIndex 状态会让同一段文本漏命中。 / exec runs on a copy of the regex with the g flag stripped: it may carry g and its shared lastIndex state would miss matches in the same text. */
const execNoG = (re: RegExp, text: string): RegExpExecArray | null =>
  new RegExp(re.source, re.flags.replace("g", "")).exec(text);

/**
 * 限额判定的命中详情（#921）：先 limitPattern，再内置的模型端 429 / rate_limit_error（#957，对所有档案生效），
 * 第三方档案最后认 unrecognized_model——和 suspectedLimit 的口径一致；exec 断连（退出码 125 / 137、no exec session）
 * 不在这里判，会话路径上赶在限额判定之前就包成 ExecDisconnectError 了（#957）。
 * The limit judgement's hit detail (#921): limitPattern first, then the built-in model-side 429 / rate_limit_error
 * (#957, for every profile), then unrecognized_model for third-party profiles — the same criteria as suspectedLimit;
 * an exec disconnect (exit codes 125 / 137, "no exec session") isn't judged here — on the session path it is wrapped in
 * an ExecDisconnectError before the limit judgement runs (#957).
 */
export function limitHit(text: string, p: Profile): LimitHit | undefined {
  const first = execNoG(p.limitPattern, text);
  if (first !== null) return { rule: "limitPattern", index: first.index, match: first[0] };
  const second = execNoG(MODEL_LIMIT_BODY, text);
  if (second !== null) return { rule: "modelLimit", index: second.index, match: second[0] };
  if (!p.thirdParty) return undefined;
  const third = execNoG(UNRECOGNIZED_MODEL, text);
  return third === null ? undefined : { rule: "suspectedLimit", index: third.index, match: third[0] };
}

/**
 * 限额证据（#921）：`[规则名] 命中片段`。先对整段文字 redactKnown，再在脱敏后的文本上按同一条规则重新定位命中处、
 * 取前后各约 80 字符——顺序反过来（先按原文取片段再脱敏）时，跨在窗口边界上的敏感值只剩残片、redactKnown 认不出
 * 整值，残片就原样漏进终端和 events.jsonl（#237：截断不能劈开一个值）；脱敏后规则匹配不上（命中文字正好被脱敏换
 * 掉）就退回脱敏后文本的末尾 200 字。超 200 保留前 200：命中处距片段开头不到 80 字符，保头必保命中处。
 * The limit evidence (#921): `[rule] hit fragment`. redactKnown runs over the whole text first, then the same rule is
 * re-matched on the redacted text and ~80 characters either side of the match are taken — the reverse order (snippet
 * off the original first, redact after) leaves a value straddling the window boundary as a fragment redactKnown can't
 * recognize the whole value in, and the fragment leaks as is into the terminal and events.jsonl (#237: a slice must
 * never split a value in half); when the rule no longer matches after redaction (the hit text itself got redacted
 * away), fall back to the last 200 characters of the redacted text. Past 200 the first 200 stay: the hit sits fewer
 * than 80 characters from the fragment's start, so keeping the head always keeps the hit.
 */
const limitEvidence = (text: string, hit: LimitHit, p: Profile): string => {
  const redacted = redactKnown(text);
  const rules: Record<LimitHit["rule"], RegExp> = { limitPattern: p.limitPattern, modelLimit: MODEL_LIMIT_BODY, suspectedLimit: UNRECOGNIZED_MODEL };
  const again = execNoG(rules[hit.rule], redacted);
  const snippet = again === null
    ? redacted.slice(-200)
    : redacted.slice(Math.max(0, again.index - 80), again.index + again[0].length + 80);
  return `[${hit.rule}] ${(snippet.length > 200 ? snippet.slice(0, 200) : snippet).trim()}`;
};

/** 连续这么多次可疑限额（中间没有成功）就请人检查档案配置（#756）。 / After this many suspected limits in a row (no success in between), a human is asked to check the profile's config (#756). */
const SUSPECTED_NOTIFY_AFTER = 3;
/**
 * 按档案名数连续可疑限额的次数（#756）。放模块级、不放局部：跳过窗口 1 小时让「连续 3 次」至少跨约 2 小时、多次
 * runWithProfile 调用、可能跨多个议题。进程内存，重启清零可接受——通知只是提醒，漏一次下次凑满还会发。
 * Counts consecutive suspected limits per profile name (#756). Module-level, not local: the 1-hour skip window makes
 * "3 in a row" span at least ~2 hours, several runWithProfile calls and possibly several tickets. Process memory,
 * reset on restart, is fine — the notice is only a reminder, and a missed one re-fires on the next streak.
 */
const suspectedStreak = new Map<string, number>();

/**
 * 把会话日志整读、过 redactKnown 后写回（#237，S05b）：日志由 sandcastle 库写、拿不到写入时机，只能在 run 返回后补一道。
 * 文件名不带时间戳、同名会话追加到同一文件，整读整写幂等。文件不存在跳过；改写失败只警告、不打断会话结果。
 * Reads the session log whole, passes it through redactKnown and writes it back (#237, S05b): the library writes the log and offers no write hook, so this catches up after the run returns.
 * The file name carries no timestamp and same-named sessions append to one file, so read-all write-all is idempotent. A missing file is skipped; a failed rewrite only warns and never disturbs the run's result.
 */
function redactSessionLog(logFilePath: string | undefined): void {
  if (logFilePath === undefined || !existsSync(logFilePath)) return;
  try {
    writeFileSync(logFilePath, redactKnown(readFileSync(logFilePath, "utf8")));
  } catch (e) {
    console.warn(t(`  ⚠ 会话日志脱敏写回 ${logFilePath} 失败：`, `  ⚠ Couldn't rewrite the session log ${logFilePath} for redaction: `) + String(e));
  }
}

/**
 * 用这个阶段第一个没在等限额的档案跑一次会话。撞上限额就记下重置时间（认不出跳过 1 小时）、换下一个；
 * 都在等时抛 AllProfilesLimited。其他错误照抛。撞限额时先调 onLimited（限额文本作为输出返回的带上那次 run，抛错的不带；第三参是脱敏截断后的报错片段、恢复时间和解析出的重置时刻，#636，按 limits.json 记录跳过时不会调）。
 * 限额表每次选档案前从 limits.json 重读（#634），CLI 清掉的记录立即生效。
 * 会话撞上认证失效（AGENT_AUTH_PATTERN，不管是抛出来的还是作为最后输出、不带完成信号返回的）改抛 AgentAuthError：
 * 不换档案、不记限额、不调 onLimited，由调用方（untilAuthRecovered）等凭据更换后重跑（#62 之三）。输出那条路收窄过（#142 打回后定的）：
 * 只查整段 trim 后不超过 500 字的输出，且只认以报错开头的行——见 AGENT_AUTH_LINE 和 AUTH_OUTPUT_MAX_CHARS。
 * 限额判定三条规则（#957）：项目 limitPattern，或模型端明确报限额（MODEL_LIMIT_BODY 的 `API Error: 429` /
 * rate_limit_error 形状，#957 修订决定 3 保留为新信号），第三方档案再认 unrecognized_model 当「可疑限额」
 * （#734，#957 修订决定恢复原样——exec 断连优先于它）。
 * Run one session with this phase's first profile that isn't waiting on a limit. On a limit, record the reset time (skip 1 hour if unreadable) and try the next;
 * throw AllProfilesLimited when all are waiting. Other errors are rethrown. On a limit, onLimited is called first (with the run when the limit text came back as output, without when it was thrown; a third argument carries the redacted, sliced error fragment, the recovery time and the parsed reset moment, #636 — never called for a skip by limits.json records).
 * The limits table is reread from limits.json before every profile pick (#634), so records cleared by the CLI apply at once.
 * A session hitting an authentication failure (AGENT_AUTH_PATTERN, whether thrown or returned as the final output without the completion signal) throws AgentAuthError instead:
 * no profile switch, no limit record, no onLimited; the caller (untilAuthRecovered) waits for new credentials and reruns (#62 part 3). The output path is narrowed (decided after #142's review):
 * only output whose trimmed whole is at most 500 characters is checked, and only lines starting with an error count — see AGENT_AUTH_LINE and AUTH_OUTPUT_MAX_CHARS.
 * The limit judgement has three rules (#957): the project's limitPattern, an explicit model-side limit (MODEL_LIMIT_BODY's
 * `API Error: 429` / rate_limit_error shapes, kept as one extra signal by #957's revised decision 3), and — for
 * third-party profiles — unrecognized_model as a "suspected limit" (#734, restored as is by #957's revised decision —
 * the exec disconnect still runs before it).
 * 第三方端点（配了 ANTHROPIC_BASE_URL）的会话以 unrecognized_model 失败时当「可疑限额」（#734）：照限额路径记 limits.json、
 * 换下一个档案；认不出重置时间，跳 1 小时，message 与终端日志都带检查 ANTHROPIC_DEFAULT_*_MODEL 的提示——见 suspectedLimit。
 * 同一档案连续 SUSPECTED_NOTIFY_AFTER（3）次可疑限额且期间没有成功过时（#756），那次 hit 带 checkConfig——调用方借此
 * 发一次提醒；成功一次清零，其他结局（普通报错、真撞 limitPattern / modelLimit）既不加也不清。
 * When a profile has been a suspected limit SUSPECTED_NOTIFY_AFTER (3) times in a row with no success in between (#756),
 * that hit carries checkConfig — the caller uses it to send one reminder. One success resets the count; other outcomes
 * (ordinary errors, a real limitPattern / modelLimit hit) neither increment nor reset it.
 * A session of a third-party-endpoint profile (ANTHROPIC_BASE_URL set) failing with unrecognized_model counts as a "suspected limit" (#734):
 * it goes down the limit path — a limits.json record and the next profile; no reset time to read, so it skips 1 hour, and both the message and the
 * terminal log carry the hint to check ANTHROPIC_DEFAULT_*_MODEL — see suspectedLimit.
 * exec 会话断连（#957，退出码 125 / 137、no exec session，#921 的会话丢失判定也并入）不是限额：抛错那条路在限额判定之前
 * 认出 EXEC_SESSION_LOST / isExecSessionLost / 看门狗文案 / EXEC_DISCONNECT 时包成 ExecDisconnectError 抛出——不换档案、
 * 不写 limits.json、不调 onLimited，message 只留首行并带固定前缀，上层 retryTransient（TRANSIENT 认前缀）等一等就用
 * 同一个档案重跑，3 次用完照旧 stuck。原样抛出的普通 125 / 137（门槛等会话之外）不进 TRANSIENT。真判成限额时，抛错那条路
 * 的第三参 message 以 [limitPattern] / [modelLimit] / [suspectedLimit] 开头、带命中处前后的片段（#921）；输出那条路仍是脱敏截断后的末尾 200 字。
 * An exec disconnect (#957; exit codes 125 / 137, "no exec session", the #921 lost-session predicates folded in) isn't a
 * limit: on the thrown path, an error matching EXEC_SESSION_LOST / isExecSessionLost / the watchdog wording /
 * EXEC_DISCONNECT — judged before the limit — is wrapped in an ExecDisconnectError and thrown — no profile switch, no
 * limits.json write, no onLimited; the message keeps only the first line with a fixed prefix, and the caller's
 * retryTransient (TRANSIENT knows the prefix) waits and reruns on the same profile, still getting stuck after the 3
 * attempts run out. An ordinary 125 / 137 outside sessions (gates etc.) rethrown as is doesn't enter TRANSIENT. On a real
 * limit, the thrown path's third argument starts with [limitPattern] / [modelLimit] / [suspectedLimit] and carries the
 * fragment around the hit (#921); the output path keeps the redacted, sliced last 200 characters.
 */
export async function runWithProfile<T extends AgentRun>(
  phase: Phase,
  what: string,
  fn: (profile: Profile) => Promise<T>,
  onLimited?: (profile: Profile, run?: T, hit?: { message: string; until: number; resetAt: number | null; checkConfig?: true }) => void,
): Promise<{ run: T; profile: Profile }> {
  if (!config) throw new Error(t("先调用 reloadModels()", "call reloadModels() first"));
  // tried（#635）：fn 调用过没有——同一个调用里真撞了最后一个可用档案后，下一轮也会在这里抛出，那是真撞。
  // tried (#635): whether fn was ever called — after the last usable profile really hits a limit within the same
  // call, the next round throws here too, and that one counts as a fresh hit.
  let tried = false;
  for (;;) {
    // 每次选档案前从文件重读（#634）：CLI 清掉的记录不用重启就生效；再并入没写进文件的记录，写失败时不死循环（见 effectiveLimits）。
    // Reread from the file before every profile pick (#634): records cleared by the CLI take effect without a restart; then merge in records that never reached the file so a failed write can't loop forever (see effectiveLimits).
    const blocked = effectiveLimits();
    const now = Date.now();
    const names = config.phases[phase];
    const name = names.find((n) => (blocked.get(n)?.until ?? 0) <= now);
    if (name === undefined) {
      // fromRecord（#635）：fn 一个都没调过、且每个档案的记录都在文件里（readLimits()，CLI 清得掉）——按 limits.json
      // 的记录跳过。只在 unsavedLimits 里的记录（写文件失败，`sandpipe limits clear` 清不掉）算真撞、沿用原措辞，
      // 免得让人去清一条文件里没有的记录。
      // fromRecord (#635): fn was never called and every profile's record is in the file (readLimits(), clearable by
      // the CLI) — skipped by the limits.json records. A record only in unsavedLimits (a failed write, not clearable
      // by `sandpipe limits clear`) counts as a fresh hit and keeps the old message, so nobody is told to clear a
      // record that isn't in the file.
      let fromRecord = false;
      if (!tried) {
        const inFile = readLimits();
        fromRecord = names.every((n) => inFile.has(n));
      }
      const records = names.map((n) => ({ name: n, ...blocked.get(n)! }));
      throw new AllProfilesLimited(phase, Math.min(...names.map((n) => blocked.get(n)!.until)), [...names], fromRecord, records);
    }
    const profile = config.profiles.get(name)!;
    let message: string | undefined;
    let limitedRun: T | undefined;
    // 可疑限额（#734）：unrecognized_model 那条路认不出重置时间，与 limitPattern 命中区分开。
    // A suspected limit (#734): the unrecognized_model path has no readable reset time; kept apart from a limitPattern hit.
    let suspected = false;
    // 抛错路径的命中详情（#921）：拼证据用。输出那条路的证据维持原样（末尾 200 字），不带规则名。
    // The thrown path's hit detail (#921), for building the evidence. The output path's evidence stays as is (the last
    // 200 characters), without the rule name.
    let thrownHit: LimitHit | undefined;
    tried = true;
    try {
      const run = await fn(profile);
      redactSessionLog(run.logFilePath);
      // 认证失效要赶在限额之前认：401 一类不是限额，换了档案也一样失败。输出那条路收窄过（#142 打回后定的）：
      // 没有完成信号的会话只有整段输出很短时才查，且只认以报错开头的行——review / prep 的结论里引用到关键词不算。
      // An auth failure must be caught before a limit: a 401 isn't a limit, and switching profiles would fail the same way. The output path is narrowed (decided after #142's review):
      // a session without the completion signal is only checked when its whole output is very short, and only lines starting with an error count — a keyword quoted in review / prep conclusions doesn't.
      const auth = run.completionSignal === undefined && run.stdout.trim().length <= AUTH_OUTPUT_MAX_CHARS ? authStartLine(run.stdout) : undefined;
      if (auth !== undefined) throw new AgentAuthError(auth);
      message = limitText(run, profile);
      // 输出那条路的可疑限额（#734）：limitPattern / 模型端限额体没命中、没有完成信号、末尾 2000 字里是 unrecognized_model
      // 时照限额走。exec 断连不走输出这条路：会话断连时 fn 抛错（#929 有完成信号的情况由 completedDespiteLoss 收尾）。
      // The output path of a suspected limit (#734): limitPattern / the model-side body didn't match, no completion
      // signal and unrecognized_model in the last 2000 characters — goes down the limit path. An exec disconnect never
      // takes this output path: a disconnecting session throws (#929's with-completion-signal case is finished by
      // completedDespiteLoss).
      if (message === undefined && run.completionSignal === undefined && suspectedLimit(run.stdout.slice(-2000), profile)) {
        message = run.stdout.slice(-2000);
        suspected = true;
      }
      if (message === undefined) {
        // 唯一的成功出口（#756）：这个档案成功一次，可疑限额的连续计数清零。 / The only success exit (#756): the profile succeeded once, its consecutive-suspected-limit count resets.
        suspectedStreak.delete(profile.name);
        return { run, profile };
      }
      limitedRun = run;
    } catch (e) {
      // 上面输出那条路抛的 AgentAuthError 直接照抛，不再包一层前缀。 / An AgentAuthError thrown on the output path above is rethrown as is, without another prefix.
      if (e instanceof AgentAuthError) throw e;
      // 时长超限（S03，#206）不是限额，换档案也一样会超：照抛，不让项目自定义的 limitPattern 误认。按 name 认，免得引入 sandbox/ 的依赖。
      // A time-limit hit (S03, #206) isn't a usage limit and another profile would run out the same way: rethrow so a project's custom limitPattern can't mistake it. Matched by name to avoid depending on sandbox/.
      if (e instanceof Error && e.name === "RunTimeout") throw e;
      message = String(e);
      // 认证那一行不带「Error: 」前缀，reason 打出来干净。 / The auth line drops the "Error: " prefix so the printed reason stays clean.
      const auth = authLine(errorText(e));
      if (auth !== undefined) throw new AgentAuthError(auth);
      // exec 会话断连（#957，#921 的会话丢失判定并入）不是限额，判定赶在限额之前：podman 抖动的报错里可能夹着项目
      // limitPattern 认得的文字（甚至只是看门狗文案里的 timed out），先判限额就会误写 limits.json、把这一阶段推给
      // 下一个（往往更贵的）档案。四种判定用「或」：EXEC_SESSION_LOST 全文匹配；isExecSessionLost 锚定首行加紧跟行，
      // 对 (FiberFailure) 前缀会漏判；看门狗文案是另一条（WATCHDOG_EXEC_LOST）；EXEC_DISCONNECT 认退出码 125 / 137 和
      // no exec session 本身。命中包成 ExecDisconnectError 抛出——不换档案、不写 limits.json、不调 onLimited，原错误留
      // 在 cause 里，message 只留首行（原文可能夹着多行 stderr）并带固定前缀，上层 retryTransient（TRANSIENT 认前缀）
      // 等一等就用同一个档案重跑，3 次用完照旧 stuck。不原样抛：TRANSIENT 只认前缀、不认这个正则本身，门槛等会话之外
      // 的普通 125 / 137 不会被卷进临时错误重跑（#863 的约束）。
      // An exec disconnect (#957, the #921 lost-session predicates folded in) isn't a limit and is judged before the
      // limit: podman's flake errors can carry text a project's limitPattern knows (even just timed out inside the
      // watchdog wording), judging the limit first would write a bogus limits.json record and hand this phase to the next
      // (often pricier) profile. The four predicates combine with "or": EXEC_SESSION_LOST matches the whole text;
      // isExecSessionLost anchors on the first line plus the next one and misses (FiberFailure)-prefixed errors; the
      // watchdog wording gets its own (WATCHDOG_EXEC_LOST); EXEC_DISCONNECT recognises exit codes 125 / 137 and "no exec
      // session" itself. On a hit the error is wrapped in an ExecDisconnectError and thrown — no profile switch, no
      // limits.json write, no onLimited; the original stays in cause and the message keeps only the first line (the raw
      // text can carry multi-line stderr) with the fixed prefix, so the caller's retryTransient (TRANSIENT knows the
      // prefix) waits and reruns on the same profile, still getting stuck after the 3 attempts run out. Not rethrown as
      // is: TRANSIENT only matches the prefix, not this regex, so an ordinary 125 / 137 outside sessions (gates etc.)
      // can't get swept into the transient rerun (#863's constraint).
      if (EXEC_SESSION_LOST.test(message) || isExecSessionLost(e) || WATCHDOG_EXEC_LOST.test(message) || EXEC_DISCONNECT.test(message)) {
        throw new ExecDisconnectError(message, { cause: e });
      }
      // limitPattern、模型端明确的限额体（#957）或可疑限额（#734）任一命中才当限额，否则照抛；命中详情留给证据（#921）。
      // Only a limitPattern hit, an explicit model-side limit body (#957) or a suspected limit (#734) counts as a limit; anything else is rethrown. The hit detail feeds the evidence (#921).
      const hit = limitHit(message, profile);
      if (hit === undefined) throw e;
      suspected = hit.rule === "suspectedLimit";
      thrownHit = hit;
    }
    // 可疑限额认不出重置时间（#734）：不去解析报错文本，强制按 UNKNOWN_RESET_SKIP_MS 跳过。
    // A suspected limit has no reset time to read (#734): the error text isn't parsed and the skip is forced to UNKNOWN_RESET_SKIP_MS.
    const resetAt = suspected ? null : limitResetAt(message, profile.resetTimeZone);
    const until = resetAt === null ? now + UNKNOWN_RESET_SKIP_MS : resetAt + RESET_SLACK_MS;
    // 抛错那条路的证据带规则名和命中片段（#921）：`[limitPattern] …片段…`，先整段脱敏、再在脱敏后的文本上重新
    // 取片段——先取片段再脱敏会让跨在窗口边界上的敏感值漏出残片（#237：截断不能劈开一个值）。输出那条路维持
    // 原样：整段脱敏后取末尾 200 字。limitResetAt 拿到的都是原文。onLimited 的 message 传的就是这段（#636）：
    // 调用方直接写进 events.jsonl，证据不走第二个口径。
    // The thrown path's evidence carries the rule name and the hit fragment (#921): `[limitPattern] …fragment…` — the
    // whole text is redacted first, then the fragment is taken again on the redacted text; snippet-first would leak a
    // fragment of a value straddling the window boundary (#237: a slice must never split a value in half). The output
    // path stays as is: redact the whole text and keep the last 200 characters. limitResetAt gets the original text
    // either way. onLimited's message is exactly this (#636): the caller writes it straight into events.jsonl, so the
    // evidence never goes through a second policy.
    const tail = thrownHit === undefined
      ? redactKnown(message).slice(-200).trim()
      : limitEvidence(message, thrownHit, profile);
    // 连续计数（#756）：只有可疑限额才 +1，真撞 limitPattern / modelLimit 不动它；连续第 SUSPECTED_NOTIFY_AFTER 次
    //（===，不是 >=，第 4、5 次不重复带）在 hit 上带 checkConfig，请人检查档案的模型名和端点配置。
    // The streak count (#756): only a suspected limit increments it, a real limitPattern / modelLimit hit leaves it
    // alone; on the SUSPECTED_NOTIFY_AFTER-th in a row (===, not >=, so the 4th and 5th don't repeat it) the hit
    // carries checkConfig, asking a human to check the profile's model name and endpoint config.
    let checkConfig: true | undefined;
    if (suspected) {
      const streak = (suspectedStreak.get(profile.name) ?? 0) + 1;
      suspectedStreak.set(profile.name, streak);
      if (streak === SUSPECTED_NOTIFY_AFTER) checkConfig = true;
    }
    // 可疑限额的提示（#734）：进 onLimited 的 message 和终端日志——持续出现多半是模型名不被端点认可。
    // The suspected-limit hint (#734): into onLimited's message and the terminal log — if it persists, the endpoint most likely doesn't accept the model name.
    const hint = suspected
      ? t(
          "疑似限额：第三方端点报 unrecognized_model；若持续出现，可能是模型名不被端点认可，检查 ANTHROPIC_DEFAULT_*_MODEL",
          "suspected usage limit: the third-party endpoint reported unrecognized_model; if it persists, the model name may not be accepted by the endpoint — check ANTHROPIC_DEFAULT_*_MODEL",
        )
      : "";
    onLimited?.(profile, limitedRun, { message: suspected ? `${tail}${t("；", "; ")}${hint}` : tail, until, resetAt, checkConfig });
    saveLimits(name, { until, at: Date.now() });
    const why = resetAt === null ? t(`认不出重置时间（${tail}），`, `couldn't read the reset time (${tail}); `) : "";
    const at = new Date(until).toLocaleString();
    console.log(
      t(
        `  ⏸ ${what} 的档案 ${name} 撞上用量限额${suspected ? `——${hint}` : ""}，${why}${at} 前跳过它`,
        `  ⏸ ${what}: profile ${name} hit its usage limit${suspected ? ` — ${hint}` : ""}; ${why}skipping it until ${at}`,
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 用量记录
// Usage records
// ---------------------------------------------------------------------------

/**
 * 上下文预算的缺省值（token，#769 定下的 150k / 120k / 140k）：档案的 `budget` 三项都可省、省掉的取这里；
 * `claude/hooks/sandcastle-context.mjs` 的 `SOFT` / `HARD` / `TOTAL` 是 hook 拿不到环境变量时的兜底，必须与这三个数相等（测试钉住两边不漂移）。
 * 校准（#769 正文「决定（2026-12-16）」）：带预估的 6 个议题 5 个一次做完、implement 峰值 41–61k，唯一超的 #793 是 commit 失败重试造成的；
 * soft 到 hard 之间留 20k，用来提交和写交接评论。
 * The context budget's defaults in tokens (#769's 150k / 120k / 140k): a profile's `budget` entries are optional and missing ones take these;
 * `SOFT` / `HARD` / `TOTAL` in `claude/hooks/sandcastle-context.mjs` are the hook's fallback when it can't read the env vars and must equal these three
 * (a test pins the two together). Calibration (#769 body, "决定（2026-12-16）"): of 6 tickets with estimates 5 finished in one session with implement
 * peaks of 41–61k, and the only over-budget one (#793) came from a commit-failure retry; 20k between soft and hard covers committing and the handoff comment.
 */
export const BUDGET_DEFAULTS = { total: 150_000, soft: 120_000, hard: 140_000 };

export interface UsageRecord {
  readonly at: string;
  readonly issue: string;
  readonly phase: Phase;
  readonly run: string;
  readonly profile: string;
  readonly model: string;
  readonly sessions: number;
  readonly input: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
  readonly output: number;
  /**
   * 这次 run 里单条消息的最大上下文（输入 + 缓存写 + 缓存读），预算看的就是它；会话中途压缩过时比结束时的大得多。
   * Largest context of a single message in this run (input + cache write + cache read), which is what the budget measures; much larger than the final size when the session was compacted midway.
   */
  readonly peak: number;
  /**
   * 这次会话撞上了用量限额、换了下一个档案；没撞限额的记录（包括老记录）没有这个字段。
   * This session hit a usage limit and switched to the next profile; records that didn't (including older ones) lack this field.
   */
  readonly limited?: boolean;
  /**
   * 这个议题的预估大小（#781 的 ticketEstimate，plan 时从议题正文算），只有 implement 阶段的记录写；拆议题校准（#768）拿它对照实际用量。
   * The ticket's size estimate (#781's ticketEstimate, computed from the body by plan), written only on implement-phase records; split calibration (#768) compares it with actual usage.
   */
  readonly estimate?: TicketEstimate;
  /**
   * implement 会话是不是被上下文预算收尾：没撞限额、没输出完成信号（run.completionSignal 为空）、峰值 ≥ soft。撞限额或正常结束都 false。
   * Whether the implement session was wrapped up by the context budget: no limit hit, no completion signal (run.completionSignal empty), peak ≥ soft. Limit hits and clean finishes are both false.
   */
  readonly budgetWrap?: boolean;
  /**
   * budgetWrap 判定用的软线（#782 / #768）：这次会话档案的 budget.soft（#824），记录当时的值，#769 换阈值后老记录仍按写下的线判。
   * The soft line the budgetWrap judgement used (#782 / #768): the session profile's budget.soft (#824), the value at record time, so after #769 changes the threshold, older records stay judged by the line they carry.
   */
  readonly soft?: number;
  /**
   * 这次 run 各模型的 token（含子代理），从 stream-json result 行的 modelUsage 按模型累加；没拿到 result 行（idle 超时、报错、撞限额拿不到 run）时不写，老记录也没有。
   * Per-model tokens of this run (subagents included), accumulated per model from stream-json result lines' modelUsage; absent when no result line was seen (idle timeout, error, limit hit with no run), nor in older records.
   */
  readonly models?: readonly ModelTokens[];
  /**
   * 这次会话拿到了有效交接（#778 交接系列）：implement 会话开工前拿到有效交接时为 true（#807，writeHandoff 注入），默认不写该字段。
   * Whether this session received an effective handoff (#778's handoff series): true when an effective handoff was picked up before the implement session started (#807, injected by writeHandoff); the field stays absent by default.
   */
  readonly handoff?: boolean;
  /**
   * 会话里第一次动手调用那一刻的上下文（input + cache_creation + cache_read，与 peak 同口径不含 output），即动手前读了多少——动手是第一次 Edit / Write / MultiEdit，或判定为写文件的 Bash（#831，判不准偏向不算）；只在 implement 阶段写（#805：review / revise 也会 Edit，别处带上就把动手前的读记错了阶段），没有这类调用或没有会话文件时也不写。
   * The context at the session's first act of editing (input + cache_creation + cache_read, peak's basis without output) — how much had been read before starting to change things; the act is a first Edit / Write / MultiEdit, or a Bash judged to write files (#831, unsure shapes err toward not counting); written in the implement phase only (#805: review / revise edit too, carrying it elsewhere logs the pre-edit reads under the wrong phase), also absent with no such call or no session file.
   */
  readonly warmup?: number;
  /**
   * Stop hook 拦截次数（#847）：会话 JSONL 里按 `isStopFeedback` 的白名单形态认出的 Stop hook 反馈条数（原始行带 `sandcastle:stop-blocked` 标记）；0 不写，老记录按 0，不限阶段（hook 只在 implement / verify 生效）。
   * Stop-hook block count (#847): the number of Stop-hook feedback entries recognized by the `isStopFeedback` whitelist shape in the session JSONL (raw line carrying the `sandcastle:stop-blocked` marker); 0 is not written, older records count as 0, not phase-restricted (the hook only runs in implement / verify).
   */
  readonly stopBlocked?: number;
}

/** 算「动手」的工具名（warmup 找的就是第一次调用它们的时刻）。 / The tool names that count as "starting to edit" (warmup is the moment of their first call). */
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);

/** Stop hook 拦截 reason 末尾的固定标记（hook 只在 implement / verify 生效，#846）。 / The fixed marker at a Stop-hook block reason's end (the hook only runs in implement / verify, #846). */
const STOP_BLOCKED_MARK = "sandcastle:stop-blocked";

/**
 * Stop hook 反馈条目的白名单判定（#847）：Claude Code 把 Stop hook 拦下的 reason 写成一条 `type=user` 的行——
 * `message.content` 是整段 reason 字符串、行上带 `isMeta: true` 与 `rowSource: "hook"`（真实会话里被拦一次后核对过；
 * 首条任务 prompt 同样是字符串 content，但 `rowSource` 是 "local"、没有 isMeta，靠这两个字段区分）。其余任何形态
 * ——attachment、api-request-blob、queue-operation、system 的 stop_hook_summary、assistant 行——即使原始行带标记
 * 也一律不算：reason 的文本会原样出现在请求 blob、system 摘要里，同一次拦截会在那里再出现一次，按黑名单排除会
 * 重复计；宁可少算不多算（版本演进少了一个字段就计 0，不会多计）。
 * The whitelist test for a Stop-hook feedback entry (#847): Claude Code writes a blocked Stop-hook reason as one
 * `type=user` line — `message.content` is the whole reason as a string, with `isMeta: true` and `rowSource: "hook"`
 * on the line (verified against a real session blocked once; the first task prompt is also string content but has
 * `rowSource` "local" and no isMeta — those two fields tell them apart). Every other shape — attachment,
 * api-request-blob, queue-operation, the system stop_hook_summary, assistant lines — never counts even when the raw
 * line carries the marker: the reason text reappears verbatim in request blobs and the system summary, so a blacklist
 * would count one block several times; prefer undercounting (a field dropped by a version change yields 0, never extra).
 */
const isStopFeedback = (obj: Record<string, unknown>): boolean =>
  obj.type === "user" &&
  obj.isMeta === true &&
  obj.rowSource === "hook" &&
  typeof (obj.message as { content?: unknown } | undefined)?.content === "string";

/** heredoc 操作符：`<<` 或 `<<-`，结束标记可带引号。 / A heredoc operator: `<<` or `<<-`, its delimiter may be quoted. */
const HEREDOC_OP = /<<(-)?\s*(["']?)([A-Za-z_][\w.]*)\2/g;

/** 命令分段：`&&` / `||` / `;` / `|` / 换行（String.split 按全部出现切）。 / Command segmentation: `&&` / `||` / `;` / `|` / newline (String.split cuts at every occurrence). */
const SEGMENT_SPLIT = /&&|\|\||;|\||\n/;

/** 内联脚本的宿主命令首词：python（任意主版本）与 node。 / First words of commands hosting inline scripts: python (any major) and node. */
const SCRIPT_HOST = /^(?:python\d*|node)$/;

/** python / node 的写文件调用：pathlib 的 write_text / write_bytes、node 的 writeFile* / appendFileSync。 / Python / node file-writing calls: pathlib's write_text / write_bytes, node's writeFile* / appendFileSync. */
const SCRIPT_WRITES = /\.write_text\s*\(|\.write_bytes\s*\(|\bwriteFile|\bappendFileSync/;

/**
 * 写进这些前缀的重定向 / tee 目标不算动手：设备与临时目录里的日志不改工作区（warmup 关心的是改工作区）。
 * 一定要带斜杠，`/tmpx`、`$TMPDIRX` 这类同名开头仍算写。
 * Redirect / tee targets under these prefixes don't count as writing: logs in devices and temp dirs change no
 * workspace file (warmup is about touching the workspace). Always with the trailing slash, so look-alikes like
 * `/tmpx` and `$TMPDIRX` still count.
 */
const TEMP_TARGETS = ["/dev/", "/tmp/", "/var/tmp/", "$TMPDIR/", "${TMPDIR}/"];

/** 开头算动手的命令词（只整词匹配首词，`rmdir`、`git rm` 这类不算 `rm`）。 / Command words whose leading position counts as writing (whole-word match on the first word only; `rmdir`, `git rm` and the like are not `rm`). */
const WRITE_COMMANDS = new Set(["mv", "cp", "rm", "touch", "mkdir", "patch"]);

/**
 * 抽出命令里的 heredoc：返回内联脚本正文（宿主是 python / node 的那些）与剥掉全部正文后的命令。
 * 逐行走，进入 heredoc 后正文行丢掉、结束标记行原样保留；同一行的多个操作符按顺序排进待结束队列。
 * Extracts heredocs from a command: returns the inline-script bodies (those hosted by python / node) and the command
 * with every body stripped. Walked line by line — body lines are dropped inside a heredoc while the delimiter line
 * stays; several operators on one line queue up in order.
 */
function splitHeredocs(command: string): { scripts: string[]; rest: string } {
  const rest: string[] = [];
  const scripts: string[] = [];
  let pending: { dash: boolean; delim: string; owner: string; body: string[] }[] = [];
  for (const line of command.split("\n")) {
    if (pending.length > 0) {
      const head = pending[0]!;
      const t = head.dash ? line.replace(/^\t+/, "") : line;
      if (t === head.delim) {
        if (SCRIPT_HOST.test(head.owner)) scripts.push(head.body.join("\n"));
        pending.shift();
      } else {
        // 正文行不进 rest，正文里的 > 不是 shell 层的重定向。 / Body lines never reach rest: a > in them is no shell-level redirect.
        head.body.push(line);
        continue;
      }
    }
    rest.push(line);
    // 所属命令取每个操作符之前最后一段的首词。 / Each operator's owner is the first word of the last segment before it.
    for (const op of line.matchAll(HEREDOC_OP)) {
      const owner = line.slice(0, op.index ?? 0).split(SEGMENT_SPLIT).pop()?.trim().split(/\s+/)[0] ?? "";
      pending.push({ dash: !!op[1], delim: op[3]!, owner, body: [] });
    }
  }
  return { scripts, rest: rest.join("\n") };
}

/**
 * python / node 的内联脚本正文里有没有写文件的调用：open 带写模式（'w' / 'a' / 'x' 及 b / + 变体、mode= 形参）也算。
 * Whether a python / node inline script body calls into writing a file: open with a write mode ('w' / 'a' / 'x' plus b / + variants, or a mode= keyword) counts too.
 */
function scriptWritesFile(body: string): boolean {
  if (SCRIPT_WRITES.test(body)) return true;
  for (const m of body.matchAll(/open\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
    if (/["'][wax][b+]*["']|mode\s*=\s*["'][wax][b+]*/.test(m[1]!)) return true;
  }
  return false;
}

/**
 * 按 SEGMENT_SPLIT 的分隔符分段，但配对引号（单 / 双 / 反引号）里的分隔符不切：`-c "a; b"` 是一个参数，
 * 盲切会把引号参数拦腰截断、闭合引号就配对不上。
 * Splits into segments on SEGMENT_SPLIT's separators, but separators inside paired quotes (single / double /
 * backtick) don't cut: a `-c "a; b"` is one argument — blind cutting would split the quoted argument in half
 * and its closing quote would never pair up.
 */
function splitSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || (ch === "&" && command[i + 1] === "&")) {
      out.push(cur);
      cur = "";
      if (ch === "&") i++; // && 两个字符一起消费，单个 &（后台）不切段。 / && consumes both characters; a single & (background) cuts nothing.
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * 抽出 python / node 的 -c / -e 内联脚本参数（只取带引号的，判不准偏向不算）。
 * Extracts python / node's -c / -e inline script arguments (quoted ones only; unsure shapes err toward not counting).
 */
function inlineScriptArgs(command: string): string[] {
  const out: string[] = [];
  for (const seg of splitSegments(command)) {
    if (!SCRIPT_HOST.test(seg.trim().split(/\s+/)[0] ?? "")) continue;
    for (const m of seg.matchAll(/(?:^|\s)-[ce]\s*(["'])([\s\S]*?)\1/g)) out.push(m[2]!);
  }
  return out;
}

/** 剥掉引号里的内容（配对可跨行）与反引号里的命令替换，剩下的才是 shell 层形态。 / Strips quoted content (pairs may span lines) and backtick substitutions; only the shell-level shapes are left. */
function stripQuoted(text: string): string {
  return text.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "");
}

/**
 * 剥掉 `$(( … ))` 算术展开：里面的 `>` / `<` 是比较不是重定向。按括号深度吃掉整个展开（开头的 `((` 算两层），
 * 嵌套括号也剥干净；不闭合时剩余部分一并丢掉（判不准偏向不算）。
 * Strips `$(( … ))` arithmetic expansions: their `>` / `<` are comparisons, not redirects. Eats the whole expansion
 * by paren depth (the opening `((` counts as two), nested parens included; an unclosed one drops the rest too
 * (unsure shapes err toward not counting).
 */
function stripArith(text: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (depth > 0) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      continue;
    }
    if (text[i] === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
      depth = 2;
      i += 2;
      continue;
    }
    out += text[i];
  }
  return out;
}

/**
 * 删掉未加引号的注释（`#` 到行尾）：`#` 在行首、空白或 `; & | (` 之一后面才算注释，`$#`、`${#x}`、`a#b`、
 * `http://h/#x` 都不是。逐行处理，注释后面的行照常保留。
 * Drops unquoted comments (`#` to end of line): a `#` counts only at line start or after whitespace or one of
 * `; & | (`; `$#`, `${#x}`, `a#b` and `http://h/#x` are none of them. Handled line by line, so lines after the
 * comment survive untouched.
 */
function stripComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] !== "#") continue;
        const prev = line[i - 1];
        if (prev === undefined || /\s/.test(prev) || ";&|(".includes(prev)) return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

/** 找输出重定向到文件的 `>` / `>>`：写到设备与临时目录（TEMP_TARGETS）与 `>&1` / `>&2` 这类 fd 复制不算，`=>` / `>=` 不是重定向。 / Finds a `>` / `>>` redirecting output into a file: writes into devices and temp dirs (TEMP_TARGETS) and fd duplications like `>&1` / `>&2` don't count, `=>` / `>=` are no redirects. */
function hasFileRedirect(text: string): boolean {
  for (let i = text.indexOf(">"); i !== -1; i = text.indexOf(">", i + 1)) {
    const prev = text[i - 1];
    // => 箭头、<> 读写流、\> 转义出来的字面量都不是重定向。 / => arrow, <> rw stream and the \> literal escaping are no redirects.
    if (prev === "=" || prev === "<" || prev === "\\") continue;
    if (text[i + 1] === "=") continue; // >= 比较符。 / >= comparison.
    let j = i + 1;
    if (text[j] === ">") j++; // >> 追加。 / >> appends.
    while (text[j] === " " || text[j] === "\t") j++;
    if (text[j] === "&" || TEMP_TARGETS.some((p) => text.startsWith(p, j))) continue; // >&1 / >&2、写到设备 / 临时目录。 / >&1 / >&2, writes into devices / temp dirs.
    return true;
  }
  return false;
}

/** 一段命令的开头会不会动手：写文件的命令词、git apply、sed / perl 的就地改写、tee 写文件；--check / --dry-run 只预览不算，写到设备与临时目录（TEMP_TARGETS）的目标不算。 / Whether a segment starts with an act of writing: the writing command words, git apply, sed / perl in-place, tee into a file; --check / --dry-run only preview, and targets under devices and temp dirs (TEMP_TARGETS) don't count. */
function startsWriting(segment: string): boolean {
  const words = segment.trim().split(/\s+/);
  const w0 = words[0] ?? "";
  // 只预览不改文件的开关（patch --dry-run、git apply --check）。 / Preview-only switches that change nothing (patch --dry-run, git apply --check).
  const preview = /(^|\s)--dry-run(\s|$)/.test(segment) || /(^|\s)--check(\s|$)/.test(segment);
  if (WRITE_COMMANDS.has(w0) || (w0 === "git" && words[1] === "apply")) return !preview;
  if (w0 === "sed") {
    // -i / -i.bak / -Ei 这类合并写法都算就地改写。 / -i / -i.bak / -Ei and other merged spellings all mean in-place.
    return words.slice(1).some((w) => /^-[A-Za-z]*i/.test(w) || w.startsWith("--in-place"));
  }
  if (w0 === "perl") {
    // 只逐字符扫单个 - 开头的选项簇（脚本名、文件名不扫）：簇里出现 i 才算就地改写；M、I、e、E 后面跟的是参数或代码，出现即停（perl -Mstrict、-Ilib 不算 -i）。 / Char-scan only clusters starting with a single - (script and file names are skipped): only an i inside one means in-place; M, I, e, E take an argument or code after them and stop the scan (perl -Mstrict, -Ilib are no -i).
    return words.slice(1).some((w) => {
      if (w.startsWith("--")) return w.startsWith("--in-place");
      if (!w.startsWith("-")) return false;
      for (let k = 1; k < w.length; k++) {
        const c = w[k];
        if (c === "i") return true;
        if (c === "M" || c === "I" || c === "e" || c === "E") break;
      }
      return false;
    });
  }
  if (w0 === "tee") return words.slice(1).some((w) => !w.startsWith("-") && !TEMP_TARGETS.some((p) => w.startsWith(p)));
  return false;
}

/**
 * 判定一条 Bash 命令会不会改动工作区文件（warmup 的动手判定，#831，#839 收紧）：输出重定向到文件（`>` / `>>`；
 * `>&1` / `>&2` 这类 fd 复制与写到设备 / 临时目录（/dev、/tmp、/var/tmp、$TMPDIR）的日志不算）、sed / perl 就地
 * 改写（perl 只认选项簇里的 i，-M / -I 的参数不算）、tee 写工作区文件、命令开头 mv / cp / rm / touch / mkdir /
 * git apply / patch、python / node 内联脚本（引号里的 `;` 不切段）里的写文件调用都算；判定前先剥掉 heredoc 正文、
 * 引号内容、`$(( … ))` 算术展开与未加引号的注释；判不准的一律不算——宁可漏判也不误判，warmup 是 #770 续接开销
 * 与后续压缩校准的依据，偏大的数比缺失更难排查。
 * Whether a Bash command modifies workspace files (warmup's editing judgement, #831, tightened by #839): an output
 * redirect into a file (`>` / `>>`; fd duplications like `>&1` / `>&2` and logs into devices / temp dirs
 * (/dev, /tmp, /var/tmp, $TMPDIR) don't count), sed / perl in-place (perl counts only an i inside an option
 * cluster, not the arguments of -M / -I), tee into a workspace file, a leading mv / cp / rm / touch / mkdir /
 * git apply / patch, and file-writing calls inside python / node inline scripts (a `;` inside quotes cuts no
 * segment) all count; heredoc bodies, quoted content, `$(( … ))` arithmetic and unquoted comments are stripped
 * before the judgement; anything unsure counts as no — a missed write beats a misjudged one, since warmup backs
 * #770's resume overhead and later compression calibration, and an inflated number is harder to debug than a
 * missing one.
 */
export function bashWrites(command: string): boolean {
  const { scripts, rest } = splitHeredocs(command);
  // 内联脚本（heredoc 正文与 -c / -e 参数）先查再丢：脚本里的写文件调用算动手。 / Inline scripts (heredoc bodies and -c / -e arguments) are scanned before being dropped: write calls in them count as writing.
  if (scripts.some(scriptWritesFile) || inlineScriptArgs(rest).some(scriptWritesFile)) return true;
  // 剥掉引号内容、$(( … )) 算术展开与注释再查 shell 层形态，防 "a>b"、echo $((1 > 0))、`sed -n 1p f # -i` 这类误判。 / Strip quoted content, $(( … )) arithmetic and comments before the shell-level shapes, so "a>b", echo $((1 > 0)) and `sed -n 1p f # -i` don't mislead.
  const shell = stripComments(stripArith(stripQuoted(rest)));
  return hasFileRedirect(shell) || shell.split(SEGMENT_SPLIT).some(startsWriting);
}

/**
 * assistant 消息的 content 里有没有「动手」的 tool_use 块：Edit / Write / MultiEdit，或判定为写文件的 Bash（#831，
 * bashWrites 判不准偏向不算）；content 是字符串（纯文本回复）时没有。JSONL 是外部文件，块结构先逐字段校验再用。
 * Whether an assistant message's content holds a "starting to edit" tool_use block: Edit / Write / MultiEdit, or a Bash
 * judged to write files (#831, bashWrites errs toward not counting); a string content (a plain-text reply) has none.
 * The JSONL is an external file, so the block shape is field-checked before use.
 */
function hasEditToolUse(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some((c) => {
      if (typeof c !== "object" || c === null) return false;
      const b = c as { type?: unknown; name?: unknown; input?: unknown };
      if (b.type !== "tool_use" || typeof b.name !== "string") return false;
      if (EDIT_TOOLS.has(b.name)) return true;
      // Bash 块按命令判定，input 形状不对（不是对象、command 不是字符串）时不算动手。 / A Bash block is judged by its command; a misshapen input (no object, no string command) counts as not writing.
      if (b.name !== "Bash" || typeof b.input !== "object" || b.input === null) return false;
      const cmd = (b.input as { command?: unknown }).command;
      return typeof cmd === "string" && bashWrites(cmd);
    })
  );
}

/**
 * 一次会话的 token 总数：把会话 JSONL 里每条 assistant 消息的 usage 加起来（同一条消息分多行写、usage 重复，按 id 去重取最后一行）。
 * IterationResult.usage 只是最后一条消息的快照，不能当总数用；没有会话文件时退回用它。
 */
function sessionTotals(it: sandcastle.IterationResult): { input: number; cacheCreation: number; cacheRead: number; output: number; peak: number; warmup?: number; stopBlocked?: number } {
  const zero = { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, peak: 0 };
  if (it.sessionFilePath && existsSync(it.sessionFilePath)) {
    const byId = new Map<string, Record<string, number>>();
    let warmup: number | undefined;
    let stopBlocked = 0;
    for (const line of readFileSync(it.sessionFilePath, "utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const obj = JSON.parse(line);
        // Stop hook 拦截计数（#847）：只认白名单形态（isStopFeedback）且原始行含标记的行算一次（一行最多一次）；
        // 标记还会原样出现在 api-request-blob、system 摘要、attachment 里，那些不是反馈条目、一律不计。
        // Stop-hook block counting (#847): a line counting once (at most once per line) only in the whitelist shape
        // (isStopFeedback) whose raw line carries the marker; the marker also appears verbatim in api-request-blob,
        // the system summary and attachments — none of those are feedback entries, so none of them count.
        if (isStopFeedback(obj) && line.includes(STOP_BLOCKED_MARK)) stopBlocked += 1;
        if (obj.type === "assistant" && obj.message?.usage) {
          byId.set(obj.message.id ?? `#${byId.size}`, obj.message.usage);
          // warmup（#778）：按原始行顺序找第一条动手（Edit / Write / MultiEdit，或判定为写文件的 Bash，#831）的 assistant
          // 行——不去 byId 里取，同一条消息分多行写时那里只剩最后一行；content 可能是字符串，先判数组。Read 等只读工具
          // 与只读 Bash 不算动手（bashWrites 判不准偏向不算）。
          // warmup (#778): by raw line order, the first assistant line that starts editing (Edit / Write / MultiEdit, or a Bash
          // judged to write files, #831) — never from byId, which keeps only the last line of a message split across several;
          // content may be a string, checked for array first. Read and other read-only tools, and read-only Bash, don't count
          // as starting (bashWrites errs toward not counting).
          if (warmup === undefined && hasEditToolUse(obj.message.content)) {
            const u: Record<string, number> = obj.message.usage;
            warmup = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
          }
        }
      } catch {
        // 半行或损坏的行跳过 / Skip half-written or broken lines
      }
    }
    const sum = { ...zero };
    for (const u of byId.values()) {
      sum.input += u.input_tokens ?? 0;
      sum.cacheCreation += u.cache_creation_input_tokens ?? 0;
      sum.cacheRead += u.cache_read_input_tokens ?? 0;
      sum.output += u.output_tokens ?? 0;
      sum.peak = Math.max(sum.peak, (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0));
    }
    return { ...sum, ...(warmup !== undefined ? { warmup } : {}), ...(stopBlocked > 0 ? { stopBlocked } : {}) };
  }
  const u = it.usage;
  return u
    ? {
        input: u.inputTokens, cacheCreation: u.cacheCreationInputTokens, cacheRead: u.cacheReadInputTokens, output: u.outputTokens,
        peak: u.inputTokens + u.cacheCreationInputTokens + u.cacheReadInputTokens,
      }
    : zero;
}

/**
 * 一次会话的上下文峰值：会话文件里单条 assistant 消息的最大上下文；没有会话文件时退回最后一条消息（只是结束时的大小）。
 * A session's peak context: the largest single assistant message context in the session file; without a session file, falls back to the last message (only the final size).
 */
export const sessionPeak = (it: sandcastle.IterationResult) => sessionTotals(it).peak;

const MODEL_ALIAS = /^(opus|sonnet|haiku)(\[1m\])?$/;

/**
 * usage 里记的模型名。第三方档案的 model 是 opus/sonnet/haiku（可带 [1m]）、env 里对应的 ANTHROPIC_DEFAULT_*_MODEL 有值时，
 * 记成「别名→实际名」（如 opus→glm-5.3[1m]），免得看起来像用了 Claude；值是 `${VAR}`（真实值只在容器里）或其余情况原样记。
 * The model name recorded in usage. For a third-party profile whose model is opus/sonnet/haiku (optionally [1m]) with the matching ANTHROPIC_DEFAULT_*_MODEL set in env,
 * record "alias→actual" (e.g. opus→glm-5.3[1m]) so it doesn't look like Claude was used; a `${VAR}` value (real value only in the container) or anything else is recorded as is.
 */
function usageModel(p: Profile): string {
  const alias = p.thirdParty ? MODEL_ALIAS.exec(p.model) : null;
  const actual = alias ? p.env[`ANTHROPIC_DEFAULT_${alias[1]!.toUpperCase()}_MODEL`] : undefined;
  return actual && !SECRET_REF.test(actual) ? `${p.model}→${actual}` : p.model;
}

/**
 * models 里记的模型名。modelUsage 的键是 Claude Code 实际请求的模型 ID——第三方档案下就是映射后的真实名（如 glm-4.5-air），
 * 所以第三方档案的 env 某个 ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL 的明文值等于它时，记成「别名→实际名」（与 usageModel 同一写法），
 * 让宿主日志能对上截图这类子代理用的是哪档模型；查不到（值是 ${VAR}、真实值只在容器里，或没设）原样记。
 * The model name recorded in models. A modelUsage key is the model ID Claude Code actually requested — under a third-party profile, the mapped
 * real name (e.g. glm-4.5-air) — so when it equals the plain value of some ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL in that profile's env,
 * it's recorded as "alias→actual" (the same form as usageModel), letting host logs tell which tier a subagent (screenshot reading, say) used;
 * otherwise (a `${VAR}` value whose real value exists only in the container, or unset) it's recorded as is.
 */
function modelName(key: string, p: Profile): string {
  if (!p.thirdParty) return key;
  for (const alias of ["opus", "sonnet", "haiku"]) {
    const value = p.env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`];
    if (value === key && !SECRET_REF.test(value)) return `${alias}→${key}`;
  }
  return key;
}

/**
 * 把各 result 行的 modelUsage 按模型累加成 models 字段（键先过 modelName）；第三方档案不写 costUSD（#53 决定 C）。
 * 没传或数组为空时返回 undefined，recordUsage 就不写这个字段。
 * Accumulate the result lines' modelUsage per model into the models field (keys through modelName first); third-party profiles get no costUSD (#53 decision C).
 * When nothing is passed or the array is empty, returns undefined and recordUsage omits the field.
 */
function mergeModelUsage(modelUsage: readonly Record<string, ModelUsageEntry>[] | undefined, p: Profile): ModelTokens[] | undefined {
  if (!modelUsage || modelUsage.length === 0) return undefined;
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  const acc = new Map<string, { input: number; cacheCreation: number; cacheRead: number; output: number; costUSD: number }>();
  for (const mu of modelUsage) {
    for (const [key, entry] of Object.entries(mu)) {
      if (typeof entry !== "object" || entry === null) continue;
      const model = modelName(key, p);
      const sum = acc.get(model) ?? { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, costUSD: 0 };
      sum.input += num(entry.inputTokens);
      sum.cacheCreation += num(entry.cacheCreationInputTokens);
      sum.cacheRead += num(entry.cacheReadInputTokens);
      sum.output += num(entry.outputTokens);
      sum.costUSD += num(entry.costUSD);
      acc.set(model, sum);
    }
  }
  return [...acc].map(([model, s]) => ({
    model, input: s.input, cacheCreation: s.cacheCreation, cacheRead: s.cacheRead, output: s.output,
    ...(p.thirdParty ? {} : { costUSD: s.costUSD }),
  }));
}

/**
 * run 闭包给 recordUsage 组装的 meta（#805，#782 的 estimate 并进来、#778 的 handoff）：estimate 只在 implement 阶段带，
 * handoff 原样透传（true / false 都写、未传不写成 false——recordUsage 靠 undefined 判断「不写该字段」）。
 * main.ts 顶层有副作用不能被测试 import，所以这段逻辑抽成纯函数放在本文件。
 * The meta a run closure assembles for recordUsage (#805; #782's estimate folded in, #778's handoff): estimate rides along
 * in the implement phase only, handoff passes through as is (both true / false written, absent never rewritten to false —
 * recordUsage keys "omit the field" off undefined). main.ts has top-level side effects and can't be imported by tests,
 * so this logic is a pure function here.
 */
export function usageMeta(
  phase: string,
  estimate: TicketEstimate | undefined,
  meta?: { handoff?: boolean },
): { estimate?: TicketEstimate; handoff?: boolean } {
  const { handoff } = meta ?? {};
  return {
    ...(phase === "implement" && estimate ? { estimate } : {}),
    ...(handoff !== undefined ? { handoff } : {}),
  };
}

/**
 * 记一次 run 的用量：追加到 .sandcastle/logs/usage.jsonl 并返回；build 收集返回值写进 PR，prep 的落地时用 readUsage 读回。写不进只警告。
 * modelUsage 是这次 run 各会话 stream-json result 行的 modelUsage（agentFor 的 onModelUsage 收到的），按模型累加进 models；没传就不写这个字段。
 * meta（#782 的 estimate 并进来，#778）：estimate 只在 phase 是 implement 时写进记录（连带 budgetWrap / soft），其他阶段传了也不写；
 * handoff 是本次会话的属性（拿到了有效交接），原样写入、撞限额的那条也带；warmup 从会话 JSONL 解析、只在 implement 阶段写（#805），不走 meta。
 * stopBlocked（#847）同样从会话 JSONL 解析、不限阶段，>0 才写。
 * stopBlocked (#847) is likewise parsed from the session JSONL, not phase-restricted, written only when > 0.
 * Record one run's usage: append to .sandcastle/logs/usage.jsonl and return it; build collects the result for the PR, prep's is read back with readUsage on landing. Write failures only warn.
 * modelUsage is this run's per-session stream-json result modelUsage (what agentFor's onModelUsage collected), accumulated per model into models; without it the field is omitted.
 * meta (#782's estimate folded in, #778): estimate reaches the record only when phase is implement (along with budgetWrap / soft), other phases
 * dropping it even when passed; handoff is a property of this session (an effective handoff received), written as is and carried by the limit-hit
 * record too; warmup is parsed from the session JSONL and written for the implement phase only (#805), not through meta.
 */
export function recordUsage(
  issue: string,
  phase: Phase,
  run: AgentRun | undefined,
  name: string,
  profile: Profile,
  limited = false,
  modelUsage?: readonly Record<string, ModelUsageEntry>[],
  meta?: { estimate?: TicketEstimate; handoff?: boolean },
): UsageRecord {
  const { estimate, handoff } = meta ?? {};
  const iterations = run?.iterations ?? [];
  const perSession = iterations.map(sessionTotals);
  // Stop hook 拦截次数（#847）：各会话的计数相加（别放进下面 reduce 的初值，否则没有拦截的 run 会写出 0）。
  // Stop-hook block count (#847): summed across sessions (never in the reduce's seed below, or a run without blocks would write 0).
  const stopBlocked = perSession.reduce((a, s) => a + (s.stopBlocked ?? 0), 0);
  const totals = perSession.reduce(
    (a, b) => ({
      input: a.input + b.input, cacheCreation: a.cacheCreation + b.cacheCreation, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output,
      peak: Math.max(a.peak, b.peak),
    }),
    { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, peak: 0 },
  );
  // 多 run 合并时 warmup 单独取第一个有它的会话（reduce 初值里不能带，否则没 Edit 的 run 会写出 0）。
  // Across runs warmup is taken separately from the first session that has one (never in the reduce's seed, or a run without an Edit would write 0).
  const warmup = perSession.find((s) => s.warmup !== undefined)?.warmup;
  const models = mergeModelUsage(modelUsage, profile);
  // 软线用这次会话档案的 budget.soft（#824）：缺省档案等于 BUDGET_DEFAULTS.soft，档案覆盖了就按它的判。
  // The soft line is this session profile's budget.soft (#824): equal to BUDGET_DEFAULTS.soft for a default profile, judged by the profile's own value when it overrides.
  const soft = profile.budget.soft;
  const record: UsageRecord = {
    at: new Date().toISOString(), issue, phase, run: name, profile: profile.name, model: usageModel(profile),
    sessions: iterations.length, ...totals, ...(limited ? { limited: true } : {}),
    // 预估大小与预算收尾（#782，#768 拆议题校准）：只有 implement 阶段且 plan 算出了预估才写；撞限额的那条也带 estimate、budgetWrap 为 false。
    // Estimate and budget wrap-up (#782, #768's split calibration): written only for the implement phase when plan computed an estimate; the limit-hit record still carries estimate with budgetWrap false.
    ...(phase === "implement" && estimate
      ? { estimate, soft, budgetWrap: !limited && run?.completionSignal === undefined && totals.peak >= soft }
      : {}),
    // warmup（#778，#805 收尾）只在 implement 阶段有值才写——review / revise 也会 Edit，带上会把动手前的上下文记错阶段；handoff 原样（true / false 都写），不传不写。
    // warmup (#778, #805's wrap-up) written only in the implement phase when present — review / revise edit too, and carrying it there would log the pre-edit context under the wrong phase; handoff as is (both true / false written), absent when not passed.
    ...(phase === "implement" && warmup !== undefined ? { warmup } : {}), ...(stopBlocked > 0 ? { stopBlocked } : {}), ...(handoff !== undefined ? { handoff } : {}), ...(models ? { models } : {}),
  };
  try {
    mkdirSync(".sandcastle/logs", { recursive: true });
    // 整行 JSON 过脱敏（#237）：哪个字段带出敏感值都盖住；值里含 " 或 \ 时 JSON 转义后匹配不上，作为已知限制接受。
    // The whole JSON line passes redaction (#237): whichever field leaks a secret gets covered; a value with " or \ escapes past the match, an accepted limitation.
    appendFileSync(USAGE_LOG, `${redactKnown(JSON.stringify(record))}\n`);
  } catch (e) {
    console.warn(t(`  ⚠ 用量没写进 ${USAGE_LOG}：`, `  ⚠ Usage wasn't written to ${USAGE_LOG}: `) + String(e));
  }
  return record;
}

/**
 * 从 .sandcastle/logs/usage.jsonl 读回全部议题的全部用量记录，按文件顺序即时间顺序（当天合计 #152 在它上面筛）。
 * 文件不存在返回空数组；坏行和并发写入时写了一半的末行跳过。传 root 时读它下面的同名文件（usage 命令用，#390）。
 * Read every ticket's usage records back from .sandcastle/logs/usage.jsonl, in file order, i.e. time order (the day total #152 filters on this).
 * A missing file gives an empty array; broken lines and a half-written last line from concurrent writers are skipped.
 * With root the same file under it is read instead (for the usage command, #390).
 */
export function readAllUsage(root?: string): UsageRecord[] {
  // 传 root 时读它下面的 usage.jsonl（usage 命令在任意目录跑，root 默认是 process.cwd）；不传时行为不变。
  // With root the log is read under it (the usage command runs from any directory, root defaulting to process.cwd); without it nothing changes.
  const log = root === undefined ? USAGE_LOG : join(root, USAGE_LOG);
  if (!existsSync(log)) return [];
  let text: string;
  try {
    text = readFileSync(log, "utf8");
  } catch {
    return [];
  }
  const records: UsageRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const r = JSON.parse(line);
      if (typeof r?.issue !== "string" || typeof r.phase !== "string") continue;
      records.push(r);
    } catch {
      // 半行或损坏的行跳过 / Skip half-written or broken lines
    }
  }
  return records;
}

/**
 * 从 readAllUsage 的结果里筛出这个议题的用量记录（可只要某个阶段）。
 * The records of one ticket filtered out of readAllUsage's result (optionally for one phase).
 */
export function readUsage(issue: string, phase?: Phase): UsageRecord[] {
  return readAllUsage().filter((r) => r.issue === issue && (phase === undefined || r.phase === phase));
}

/** token 数格式化成「123.4k」，PR 用量表和花费上限的评论共用这个写法。 / Formats a token count as "123.4k", shared by the PR usage table and the spend-cap comment. */
export const formatK = (n: number) => `${(n / 1000).toFixed(1)}k`;

/**
 * PR 正文里的用量表：每次 run 一行，表里不显示费用（usage.jsonl 的 models 只给 Claude 档案记 costUSD）；
 * models 记了 2 个及以上模型时在这行下面每个模型一行「↳ 模型名」（会话格留空、次数和上下文峰值格 —），把子代理用的模型也列出来——
 * modelUsage 的键是完整模型 ID、和档案的 model 别名对不上，没法可靠挑出「主模型」，所以只要有 2 个就全列（#53 决定 B）；更少时不加行，老记录输出不变。
 * Usage table in the PR body: one row per run, no costs in the table (usage.jsonl's models records costUSD for Claude profiles only);
 * when models has 2 or more models, one "↳ model" row per model follows the run's row (empty session cell, — for runs and peak context),
 * listing the models subagents used — a modelUsage key is a full model ID that doesn't match the profile's model alias, so the "main model"
 * can't be picked reliably and all are listed from 2 up (#53 decision B); fewer adds no row, and older records render unchanged.
 */
export function usageTable(records: readonly UsageRecord[], m: Messages = messages()): string {
  if (records.length === 0) return m.usageNone;
  const rows: string[] = [];
  for (const r of records) {
    const cells = r.limited
      ? [m.usageLimited, "—", "—", "—", "—", "—"]
      : [r.sessions, formatK(r.input), formatK(r.cacheCreation), formatK(r.cacheRead), formatK(r.output), formatK(r.peak)];
    rows.push(`| ${[r.run, m.usageProfile(r.profile, r.model), ...cells].join(" | ")} |`);
    const models = r.models ?? [];
    if (models.length >= 2) {
      for (const mu of models) rows.push(`| | ↳ ${mu.model} | — | ${formatK(mu.input)} | ${formatK(mu.cacheCreation)} | ${formatK(mu.cacheRead)} | ${formatK(mu.output)} | — |`);
    }
  }
  return [m.usageHeader, "|---|---|---|---|---|---|---|---|", ...rows].join("\n");
}
