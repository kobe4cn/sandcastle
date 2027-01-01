// doctor：跑流水线之前把能在宿主机上查的都查一遍，每项给出结论和修法。
// 查：仓库根目录、配置能加载、宿主机依赖与 env 文件、PROJECT.md 与提示词能渲染、浏览器验收、合并条件（有 CI workflow 却不等检查时警告）、GitLab Runner（有 .gitlab-ci.yml 却没有项目可用的在线 Runner——项目、群组、共享都算，暂停的不算——时警告）、受保护路径、花费上限、运行策略、每阶段挂载、凭据读取路径、项目知识（缺口清单）、models.json、.env 的 token、通知目标（逐个目标查 URL 和密钥变量有没有值；--notify-test 时逐目标各发一条测试消息）、平台登录与权限、
// agent 的 token（配了 agentApp 时现签一个试权限）与 agent 身份（和宿主机不是同一个账号；token 查到的登录名没被 agentLogin 认下时警告并给出要填的值）、
// 标签、镜像（--fix 时补建 / 直接建，与 Containerfile 不一致时报过期、--fix 重建）、Sandcastle 议题的 Blocked by 引用、开着的 main-broken 议题、分议题范围、其他控制进程的活跃认领、远端基础分支、沙箱镜像、ECS 沙箱（配了 ecsSandbox 时查栈、权限、配额、本机容器工具）、门槛依赖的服务、磁盘剩余空间（工作目录、容器存储）、机器资源（CPU / 内存 vs maxParallel，估算）、上下文预算 hook、.gitignore 里的工作目录、.claude/ 里本工具的文件、是否有新版本。
// 有一项 ✗ 退出码就是 1。
// doctor: before running the pipeline, check everything that can be checked on the host, giving a verdict and a fix for each.
// Checks: repository root, config loads, host dependencies and env files, PROJECT.md and prompts render, browser check, merge requirements (warns when there are CI workflows but checks aren't awaited), the GitLab Runner (warns when there's a .gitlab-ci.yml but no online runner available to the project — project, group and shared runners all count, paused ones don't), protected paths, spend limits, run policy, per-stage mounts, credential read paths, project knowledge (open questions list), models.json, .env tokens, the notify targets (per target, whether each URL and secret variable has a value; one test message per target with --notify-test), forge login and permissions,
// the agent's token (minted on the spot to probe when agentApp is set) and the agent identity (a different account from the host; warns with the login to fill in when the token's login isn't recognized by agentLogin),
// labels and the image (created / built with --fix, reported stale and rebuilt with --fix when it doesn't match the Containerfile), Blocked by references in Sandcastle tickets, open main-broken tickets, the work scope, live claims by other controllers, remote base branch, sandbox image, the ECS sandbox (stack, permissions, quota and local container tooling when ecsSandbox is configured), gate services, free disk space (working directory, container storage), machine resources (CPU / memory vs maxParallel, estimated), context budget hook, working directories in .gitignore, this tool's files in .claude/, newer versions.
// Exit code 1 if any check is ✗.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { defaultImageName } from "@ai-hero/sandcastle/sandboxes/podman";
import { createAgentTokenSource } from "./agent-token.ts";
import { browserSetupWarning } from "./browser-gate.ts";
import { noisyTestCommands } from "./test-commands.ts";
import { daySpend } from "./budget.ts";
import { claimDecision, claimTtlMs, claimant } from "./claim.ts";
import { detectProject, type ProjectFacts } from "./detect.ts";
import type { Forge, IssueState } from "./forge.ts";
import { listRunnerPages, parseRunnerItems } from "./gitlab-runners.ts";
import { blockersOf } from "./guide.ts";
import { messages } from "./i18n.ts";
import { buildImageArgs, containerfileHash, findContainerfile, imageLabel } from "./lifecycle.ts";
import { credentialUniverse, formatK, inspectModels, readAllUsage, sandcastleFile } from "./models.ts";
import { sendTestToTargets } from "./notify-cmd.ts";
import { notifyEnvKeys, type ResolvedNotifyTarget } from "./notify-targets.ts";
import { setTermLanguage, t, termLanguage } from "./term.ts";
import { CLAUDE_FILES, fillDocsHint, internalNetworkHint, manual, HOOK_FILE, hasGlobalSkill, staleGlobalSkillFiles, TODO_MARK, mergeGitignore, mergeSandcastleIgnore, toolFile, typesTsconfig } from "./onboard.ts";
import { OPEN_QUESTIONS, readOpenQuestions } from "./open-questions.ts";
import { CONFIG_FILE, configDir, loadProject, type Labels, type Project } from "./profile.ts";
import { containerStorePath, DEFAULT_MIN_FREE_GB, diskProblems, errText, machineAwareStatfs, probeTcp, type Probe, type Statfs } from "./preflight.ts";
import { loadProjectDoc, renderPrompts } from "./project-doc.ts";
import { checkCapabilities, statusWord } from "./sandbox/capabilities.ts";
import { ecsInfoOf } from "./sandbox/ecs.ts";
import { CREDENTIAL_PHASES, phaseCredentials } from "./sandbox/credentials.ts";
import { formatMount, stageMounts } from "./sandbox/mounts.ts";
import { allowList, extraHosts, networkScope } from "./sandbox/network.ts";
import { checkScope, rawScope, resolveScope, scopeLine } from "./scope.ts";
import { trySh, type TryResult } from "./shell.ts";
import { createTrust, isAgentLogin } from "./trust.ts";
import { latestVersion, newer, VERSION } from "./version.ts";

export type Level = "ok" | "warn" | "fail";
export type Check = { name: string; level: Level; detail: string; fix?: string };
export type Runner = (cmd: string, args: string[]) => TryResult;

const CLAUDE_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];

/**
 * --fix 补建标签用的颜色和说明（中文、英文）；说明写到平台上，按项目的 language 选。
 * Colors and descriptions (Chinese, English) for labels created by --fix; descriptions go to the forge, so they follow the project's language.
 */
const LABEL_META: Record<keyof Labels, [color: string, zh: string, en: string]> = {
  picked: ["5319e7", "交给 Sandcastle 无人值守地做", "Hand to Sandcastle to work unattended"],
  prepped: ["c5def5", "Sandcastle prep 已确认可实现", "Sandcastle prep confirmed it can be implemented"],
  prOpen: ["0e8a16", "Sandcastle 已开 PR，等人审", "Sandcastle opened a PR, waiting for review"],
  merging: ["bfdadc", "Sandcastle 已开 PR、门槛已过，在等检查 / 合并", "Sandcastle opened the PR and the gate passed; waiting for checks / merging"],
  reviewed: ["c2e0c6", "Sandcastle 评审已通过、正在跑门槛", "Review passed; Sandcastle is running the gate"],
  stuck: ["d93f0b", "Sandcastle 做不下去，需要人介入（见评论）", "Sandcastle is stuck and needs a human (see comments)"],
  decided: ["fef2c0", "agent 代拍板过设计决定，等人事后确认", "The agent made a design decision; confirm it afterwards"],
  flaky: ["fbca04", "偶发失败的测试（Sandcastle 门槛自动新建议题）", "Flaky test (opened automatically by the Sandcastle gate)"],
  mainBroken: ["d73a4a", "main 上的兜底完整测试失败（Sandcastle 自动新建议题）", "Fallback full test run on main failed (opened automatically by Sandcastle)"],
  waitingMain: ["d4c5f9", "被 main-broken 挡住留 PR 的议题；main 修好后自动 rebase 重跑门槛再合并", "Held as a PR by a main-broken ticket; auto-rebased and re-gated once main is fixed"],
  syncConflict: ["e11d21", "集成分支同步 baseBranch 冲突，需人工合并解决（Sandcastle 自动新建议题）", "Integration branch sync conflicts with the base; a human resolves it (opened automatically)"],
  readyForAgent: ["0075ca", "可以交给 agent 做", "Ready for an agent"],
  readyForHuman: ["e4e669", "需要人来做", "Needs a human"],
  needsTriage: ["d876e3", "议题的作者没有写权限，等有写权限的人确认", "Ticket author lacks write access; waiting for a maintainer"],
  trusted: ["0e8a16", "有写权限的人确认过这个议题可以交给 Sandcastle", "A maintainer confirmed this ticket can go to Sandcastle"],
  allowProtected: ["b60205", "有写权限的人确认指引里列的受保护路径可以自动合并", "A maintainer confirmed the protected paths listed in the guide may auto-merge"],
  humanMerge: ["8b0000", "带这个标签的议题全部通过后也不自动合并，留给人合并", "A ticket with this label is never auto-merged after passing everything; a human merges it"],
  noAccept: ["e99695", "人打的：带这个标签的 PR 跳过 PR 验收", "Applied by a human: a PR with this label skips PR acceptance"],
  acceptFailed: ["b60205", "PR 验收没通过（打回），重验通过后去掉", "PR acceptance failed (sent back); removed once it passes again"],
};

/**
 * 流水线第一次用到时自己建（main.ts 里 ensureLabel），缺了不算问题。
 * Created by the pipeline when first needed (ensureLabel in main.ts), so missing ones aren't a problem.
 */
const AUTO_LABELS: (keyof Labels)[] = ["flaky", "mainBroken", "waitingMain", "merging", "reviewed", "needsTriage", "trusted", "allowProtected", "syncConflict", "acceptFailed"];

const firstLine = (s: string) => s.trim().split("\n")[0] ?? "";

/**
 * 没声明 hostEnvFiles 时的启发式：取 config 源码里引号包着的 .env 或 .env.<后缀> 路径（.envrc 这类不算），去掉 .sandcastle/ 下的和示例文件；读不了源码就当没有。
 * Heuristic used when hostEnvFiles isn't declared: take quoted .env or .env.<suffix> paths from the config source (not .envrc and the like), dropping ones under .sandcastle/ and example files; an unreadable source counts as none.
 */
function scanEnvFiles(configFile: string): string[] {
  let source: string;
  try {
    source = readFileSync(configFile, "utf8");
  } catch {
    return [];
  }
  const found = [...source.matchAll(/["'`](\.env(?:\.[\w.-]+)?)["'`]/g)].map((m) => m[1]!);
  return [...new Set(found)].filter((p) => !p.startsWith(".sandcastle/") && !p.endsWith(".example") && !p.endsWith(".sample"));
}

/** 读配置源码文本，读不了当空串（同 scanEnvFiles 的容错）。 / Reads the config's source text, an unreadable file counting as empty (the same fallback as scanEnvFiles). */
function readConfigText(configFile: string): string {
  try {
    return readFileSync(configFile, "utf8");
  } catch {
    return "";
  }
}

/**
 * 门槛脚本是否跑了浏览器 e2e：文本里出现 playwright，或包含探测到的 e2e 命令（onboard 会把它接在 gate.script 末尾，但用户也可以换一种写法跑）。
 * 「项目有没有页面」（探测到 webUi 或配了 browser.pagePaths）由调用方判断。
 * Whether the gate script runs browser e2e: playwright appears in its text, or it contains the detected e2e command (onboard appends it to gate.script, but the user may run it another way).
 * Whether the project "has pages" (a detected web UI or browser.pagePaths set) is the caller's call.
 */
export function gateRunsE2e(script: string, e2e?: string): boolean {
  if (/playwright/.test(script)) return true;
  return !!e2e && script.includes(e2e);
}

/** 项目有没有页面：配了 browser.pagePaths，或探测到网页界面。 / Whether the project has pages: browser.pagePaths is set, or a web UI was detected. */
function projectHasPages(project: Pick<Project, "browser"> | undefined, facts: Pick<ProjectFacts, "webUi">): boolean {
  return (project?.browser.pagePaths.length ?? 0) > 0 || facts.webUi;
}

/**
 * e2eGateWarning 的结论：warn 是有页面且门槛没跑浏览器 e2e（text 是提示怎么接的那句话），ok 是有页面且门槛跑了，skip 是没有页面或取不到门槛文本。
 * What e2eGateWarning concluded: warn is pages without browser e2e in the gate (text says how to wire it up), ok is pages with e2e in the gate, skip is no pages or no gate text.
 */
type E2eGateWarning = { kind: "warn"; text: string } | { kind: "ok" } | { kind: "skip" };

/**
 * 项目有页面、门槛却没跑浏览器 e2e 时的提示（#1410）：doctor 的「浏览器 e2e」一项、sandpipe run 的启动警告、控制台总览页的横幅
 * 共用这一个函数，判定和文案只写这一份。只提醒，不是 enforce 模式的确认项或豁免项。
 * gate.script 是用户代码：抛错、或回的不是字符串，算 skip（这一项跳过，不算不通过）；project 读不到、没有页面时也是 skip。
 * The hint for pages without browser e2e in the gate (#1410): doctor's "Browser e2e" row, sandpipe run's startup warning and the console overview's banner
 * share this one function, so the judgement and text are written once. A reminder only, not an enforce-mode confirmation or exemption.
 * gate.script is user code: a throw, or a return that isn't a string, is a skip (the row is skipped, not failed); an unreadable project or no pages is a skip too.
 */
export function e2eGateWarning(
  project: (Pick<Project, "browser"> & { gate: Pick<Project["gate"], "script"> }) | undefined,
  facts: Pick<ProjectFacts, "webUi" | "commands">,
): E2eGateWarning {
  if (!project || !projectHasPages(project, facts)) return { kind: "skip" };
  let script: string;
  try {
    script = project.gate.script({ baseRef: "origin/main" });
  } catch {
    return { kind: "skip" };
  }
  // 类型上声明回字符串、运行时未必是：不是字符串算取不到门槛文本，跳过（不拿它去匹配，也不往外抛）。
  // The declared string return isn't guaranteed at runtime: anything but a string counts as no gate text and skips (no matching on it, no throw).
  if (typeof script !== "string") return { kind: "skip" };
  if (gateRunsE2e(script, facts.commands.e2e)) return { kind: "ok" };
  return {
    kind: "warn",
    text: t(
      `项目有页面，但门槛没跑浏览器 e2e：改坏页面时拦不住。把 e2e 命令接进 gate.script（装 @playwright/test，用 Playwright 的 webServer 在门槛里起 dev server），依赖的服务写进 gate.services（沙箱访问用 isolation.env 配合 toContainerHost），接法见 ${manual("config", termLanguage())} 的「浏览器验收」一节`,
      `The project has pages but the gate runs no browser e2e: broken pages slip through. Add the e2e command to gate.script (install @playwright/test and start the dev server inside the gate with Playwright's webServer), put the services it depends on into gate.services (the sandbox reaches them through isolation.env with toContainerHost), following the Browser check section of ${manual("config", termLanguage())}`,
    ),
  };
}

/**
 * GitLab Runner 检查（#1099，#1102 放宽）：项目有 .gitlab-ci.yml、合并又等检查（checks 不是 "none"）时，没有项目
 * 可用的在线 Runner 会让 CI 一直排队到超时——warn 并指路 sandpipe runner setup 或 mergeRequires.checks: "none"。
 * glab 查 projects/:id/runners（不带 type）：GitLab 返回项目能用的全部 Runner，含项目级、继承自祖先群组的和开了
 * 共享的；#1252 起经 src/gitlab-runners.ts 的 listRunnerPages 按 per_page=100 翻页读完（原来只读第一页 20 条，
 * Runner 多时会误报「没有 Runner」），解析和「每台可不可用」的判定在 parseRunnerItems（#1124 抽出，控制台的
 * 「运行环境」页共用同一口径），这里只做 forge / checks 模式 / .gitlab-ci.yml 的前置判断和查询，再把失败映射回
 * 原来的 warn 文案，ok = 有一台 available。查询失败或返回解析不了也 warn、不报 ok（fail-closed，#1098 同一
 * 写法）；forge 不是 gitlab、没有 .gitlab-ci.yml 或 checks 是 "none" 时返回 undefined（不出这一项）。判在线
 * 不过滤 sandpipe 标签（#1099 的 sandcastle:decided 评论）：用户自己注册的 Runner 同样能跑 CI。gitlab.com 有
 * 共享 Runner，所以只警告、不判失败。
 * The GitLab runner check (#1099, widened by #1102): with a .gitlab-ci.yml present and merging waiting for checks
 * (checks not "none"), no online runner available to the project leaves CI queued until the timeout — warn and point
 * at sandpipe runner setup or mergeRequires.checks: "none". glab queries projects/:id/runners (without a type
 * filter): GitLab returns every runner the project can use — the project's own, ones inherited from ancestor groups,
 * and shared runners it has enabled; since #1252 the query goes through src/gitlab-runners.ts's listRunnerPages,
 * reading to the end with per_page=100 (it used to read only the first page of 20 and misreported "no runners" when
 * the project had more), while parsing and judging each runner's availability live in parseRunnerItems (extracted in
 * #1124, shared with the console's infra page so both use the same rules); this function only handles the forge /
 * checks-mode / .gitlab-ci.yml preconditions and the query, then maps a failure back to the original warn texts,
 * with ok meaning at least one available runner. A failing query or an unrecognizable return also warns instead of
 * ok (fail-closed, same shape as #1098); returns undefined (no such row) when the forge isn't gitlab, there's no
 * .gitlab-ci.yml, or checks is "none". Online is judged without filtering by the sandpipe tag (the
 * sandcastle:decided comment on #1099): a user-registered runner also runs CI. gitlab.com has shared runners, so
 * this only warns and never fails.
 */
export function gitlabRunnerCheck(run: Runner, cwd: string, checksMode: string | undefined, forgeName: string | undefined): Check | undefined {
  if (forgeName !== "gitlab" || checksMode === "none" || !existsSync(join(cwd, ".gitlab-ci.yml"))) return undefined;
  const name = t("GitLab Runner", "GitLab Runner");
  const pages = listRunnerPages(run, "projects/:id/runners");
  if (!pages.ok)
    return { name, level: "warn", detail: t(`查项目可用的 Runner 失败：${pages.reason}`, `Listing the runners available to the project failed: ${pages.reason}`) };
  // 解析与判可用在 parseRunnerItems（src/gitlab-runners.ts，#1124 抽出、#1252 加数组入口）：翻页已保证数组，
  // 只剩元素形状不对这一种失败，沿用原来的 warn 文案
  // Parsing and availability live in parseRunnerItems (src/gitlab-runners.ts, extracted in #1124, array entry added
  // in #1252): pagination already guarantees an array, so the only failure left is an element's shape, keeping the
  // original warn text
  const parsed = parseRunnerItems(pages.items);
  if (!parsed.ok) {
    return {
      name,
      level: "warn",
      detail: t(
        "项目可用的 Runner 列表里有元素不是对象、缺字符串 status，或 paused / active 不是布尔值。",
        "An element of the runners list isn't an object, lacks a string status, or has a non-boolean paused / active.",
      ),
    };
  }
  if (parsed.runners.some((r) => r.available)) return { name, level: "ok", detail: t("有可用的在线 Runner", "An available runner is online") };
  return {
    name,
    level: "warn",
    detail: t("没有可用的在线 Runner（项目、群组、共享 Runner 都算），PR 上的检查会一直排队到超时", "No online runner available to the project (project, group and shared runners all count), so checks on the PR queue until the timeout"),
    fix: t(
      `运行 sandpipe runner setup（围绕 Podman 起一个项目级 Runner）；不想要 CI 就设 mergeRequires.checks: "none"`,
      `Run sandpipe runner setup (it starts a project runner around Podman); set mergeRequires.checks: "none" if you don't want CI`,
    ),
  };
}

export async function diagnose(opts: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  run?: Runner;
  /** 测试里换成假实现；默认用配置里的 forge / A fake in tests; defaults to the config's forge */
  forge?: Forge;
  /** 缺的标签和镜像直接建上 / Create missing labels and the image */
  fix?: boolean;
  /**
   * --fix 建镜像用的函数（out 是构建的 stderr）；测试里换成假实现。
   * 默认直接 spawnSync podman（不走 run：那有 60s 超时，构建常常更久），stdout / stderr 原样进终端，不设超时。
   * Used by --fix to build the image (out is the build's stderr); a fake in tests.
   * By default spawns podman directly (not via run: its 60s timeout is often too short for builds), with stdout / stderr going to the terminal as is and no timeout.
   */
  build?: (args: string[]) => { ok: boolean; out: string };
  /** 查最新发布的版本；不给就不查（测试里不连网） / Looks up the latest release; not checked when absent (no network in tests) */
  latest?: () => Promise<string | undefined>;
  /** 连门槛依赖的服务；测试里换成假实现，默认 probeTcp / Connects to the gate's services; a fake in tests, probeTcp by default */
  probe?: Probe;
  /** 量磁盘剩余空间；不给就跳过「磁盘」一节（测试里不碰真实磁盘） / Measures free disk space; the Disk section is skipped when absent (no real disk in tests) */
  statfs?: Statfs;
  /** 检查通知 webhook；不给就跳过「通知」一节（测试里不连网） / Checks the notify webhook; the Notify section is skipped when absent (no network in tests) */
  notifyFetch?: typeof fetch;
  /** 配了 agentApp 时签安装 token 用的 fetch；测试里换成假实现，不连网 / The fetch used to mint installation tokens when agentApp is set; a fake in tests, no network */
  agentFetch?: typeof fetch;
  /** --notify-test：发一条测试消息（--fix 时不发，只做连通检查） / --notify-test: send a test message (not with --fix, which only checks reachability) */
  notifyTest?: boolean;
}): Promise<Check[]> {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const run: Runner = opts.run ?? ((cmd, args) => trySh(cmd, args, 60_000));
  // 构建不能走 run（60s 超时），trySh 的 stdio 是 pipe、构建输出也显示不出来，所以单独 spawnSync。
  // The build can't go through run (its 60s timeout is often too short), and trySh's stdio is pipe so the build output wouldn't show; hence a separate spawnSync.
  const build = opts.build ?? ((args: string[]) => {
    const r = spawnSync("podman", args, { stdio: ["inherit", "inherit", "pipe"] });
    const out = r.stderr?.toString() ?? "";
    if (out) process.stderr.write(out);
    return { ok: r.status === 0, out };
  });
  const checks: Check[] = [];
  const add = (name: string, level: Level, detail: string, fix?: string) => checks.push({ name, level, detail, fix });
  const rel = (p: string) => relative(cwd, p) || ".";

  // 先读配置：之后所有检查项的输出都跟项目语言。
  // Load the config first so every check's output follows the project's language.
  const dir = configDir(cwd, env);
  let project: Project | undefined;
  let configError: unknown;
  try {
    project = await loadProject(dir);
    setTermLanguage(project.language, env);
  } catch (e) {
    configError = e;
  }

  // ---- 仓库 ---- / Repository
  const top = run("git", ["-C", cwd, "rev-parse", "--show-toplevel"]);
  if (!top.ok) add(t("仓库", "Repository"), "fail", t("当前目录不是 git 仓库", "The current directory isn't a git repository"), t("在目标项目的根目录运行", "Run it in the target project's root"));
  else if (realpathSync(top.out.trim()) !== realpathSync(cwd))
    add(t("仓库", "Repository"), "fail", t(`不在仓库根目录（根目录是 ${top.out.trim()}）`, `Not in the repository root (the root is ${top.out.trim()})`), t("cd 到仓库根目录再运行", "cd to the repository root and run again"));
  else add(t("仓库", "Repository"), "ok", cwd);

  // ---- 配置 ---- / Config
  if (project) add(t("配置", "Config"), "ok", rel(join(dir, "sandcastle.config.ts")));
  else add(t("配置", "Config"), "fail", errText(configError), t("没有配置先跑 sandpipe onboard", "No config yet: run sandpipe onboard first"));

  // ---- 宿主机依赖 ---- / Host dependencies
  // copyToWorktree 从宿主机拷，cleanup 也在宿主机跑：刚 clone 的仓库没装依赖，沙箱拿不到 node_modules，回收脚本也起不来。
  // copyToWorktree copies from the host and cleanup runs on the host: a fresh clone without dependencies gives the sandbox no node_modules and the cleanup script can't start.
  if (project?.install.copyToWorktree?.length) {
    const paths = project.install.copyToWorktree;
    const missing = paths.filter((p) => !existsSync(join(cwd, p)));
    if (missing.length)
      add(
        t("宿主机依赖", "Host dependencies"),
        "warn",
        t(`copyToWorktree 里的 ${missing.join("、")} 在宿主机上不存在`, `${missing.join(", ")} from copyToWorktree don't exist on the host`),
        t("先在宿主机装一次依赖（比如 pnpm install）", "Install dependencies on the host first (e.g. pnpm install)"),
      );
    else add(t("宿主机依赖", "Host dependencies"), "ok", paths.join(t("、", ", ")));
  }

  // ---- 产物 S3 镜像 ---- / Artifact S3 mirror
  // 配了 artifacts.s3（#326）才有这一行：镜像靠宿主机的 aws 命令（凭据不进容器，ADR 0004），aws 得在、桶得列得出，
  // 上传 / 下载才工作。列桶带上配了的 region。
  // This row appears only with artifacts.s3 configured (#326): the mirror relies on the host's aws command (no
  // credentials inside the container, ADR 0004), so aws must exist and the bucket must be listable for uploads and
  // downloads to work. The listing carries the configured region.
  if (project?.artifacts?.s3) {
    const s3 = project.artifacts.s3;
    const name = t("产物 S3 镜像", "Artifact S3 mirror");
    const version = run("aws", ["--version"]);
    if (!version.ok)
      add(name, "fail", t("aws 用不了：", "aws isn't usable: ") + firstLine(version.out), t("装 AWS CLI（aws）并配好它的凭据", "Install the AWS CLI (aws) and set up its credentials"));
    else {
      const ls = run("aws", ["s3", "ls", `s3://${s3.bucket}`, ...(s3.region ? ["--region", s3.region] : [])]);
      if (!ls.ok)
        add(name, "fail", t(`列不出桶 ${s3.bucket}：`, `can't list the bucket ${s3.bucket}: `) + firstLine(ls.out), t("核对桶名、区域和 aws 凭据", "Check the bucket name, the region and the aws credentials"));
      else add(name, "ok", `s3://${s3.bucket}`);
    }
  }

  // ---- ECS 沙箱 ---- / ECS sandbox
  // 配了带 ecs 标记的沙箱（ecsSandbox，#511）才有这一组：栈、权限、配额、本机容器工具都经 run 调宿主机的 aws CLI
  //（不加 SDK 依赖，#499 决定 5）。aws 用不了时整组只出一行 fail，不再逐项跑；region 一律用标记里的
  //（未配时不带 --region，走 aws 自己的默认）。
  // This group appears only with a sandbox carrying the ecs marker (ecsSandbox, #511): the stack, permissions, quota and
  // local container tooling are all probed via the host's aws CLI through run (no SDK dependency, #499 decision 5). When
  // aws itself is unusable the group emits a single fail row instead of running each item; the region always comes from
  // the marker (omitted when unset, so aws's own default applies).
  const ecs = project ? ecsInfoOf(project.sandbox) : undefined;
  if (ecs && project) {
    const groupName = t("ECS 沙箱", "ECS sandbox");
    const region = ecs.region ? ["--region", ecs.region] : [];
    const version = run("aws", ["--version"]);
    if (!version.ok)
      add(groupName, "fail", t("aws 用不了：", "aws isn't usable: ") + firstLine(version.out), t("装 AWS CLI（aws）并配好它的凭据", "Install the AWS CLI (aws) and set up its credentials"));
    else {
      // 栈：Outputs 缺 ClusterArn / TaskSecurityGroupId / SubnetIds 任一个沙箱都起不来（src/sandbox/ecs.ts 同款判定），
      // detail 列出缺的键名、修法指向部署文档。
      // Stack: the sandbox can't start when any of ClusterArn / TaskSecurityGroupId / SubnetIds is missing from the
      // Outputs (the same judgement as src/sandbox/ecs.ts); the detail names the missing keys and the fix points at the deployment docs.
      const stackName = `${groupName} ${t("栈", "stack")}`;
      const deployFix = t(`按 docs/config 的「ECS sandbox (deployment)」一节部署栈 ${ecs.stack}`, `Deploy the stack ${ecs.stack} per the "ECS sandbox (deployment)" section of docs/config`);
      const stack = run("aws", ["cloudformation", "describe-stacks", "--stack-name", ecs.stack, ...region, "--output", "json"]);
      let cluster: string | undefined;
      if (!stack.ok) {
        const gone = /does not exist/.test(stack.out);
        add(
          stackName,
          "fail",
          gone ? t(`栈 ${ecs.stack} 不存在`, `stack ${ecs.stack} does not exist`) : t(`查不到栈 ${ecs.stack}：`, `can't describe the stack ${ecs.stack}: `) + firstLine(stack.out),
          gone ? deployFix : t("核对栈名、区域和 aws 凭据", "Check the stack name, the region and the aws credentials"),
        );
      } else {
        const outputs = new Map<string, string>();
        let parsed = true;
        try {
          const described = JSON.parse(stack.out) as { Stacks?: { Outputs?: { OutputKey?: unknown; OutputValue?: unknown }[] }[] };
          for (const o of described.Stacks?.[0]?.Outputs ?? [])
            if (typeof o.OutputKey === "string" && typeof o.OutputValue === "string") outputs.set(o.OutputKey, o.OutputValue);
        } catch {
          parsed = false;
        }
        const missing = ["ClusterArn", "TaskSecurityGroupId", "SubnetIds"].filter((key) => !outputs.get(key));
        if (!parsed)
          add(stackName, "fail", t("describe-stacks 的输出解析不了：", "can't parse describe-stacks's output: ") + firstLine(stack.out), deployFix);
        else if (missing.length)
          add(stackName, "fail", t(`栈 ${ecs.stack} 的 Outputs 缺 ${missing.join(" / ")}`, `Stack ${ecs.stack}'s Outputs lack ${missing.join(" / ")}`), deployFix);
        else {
          cluster = outputs.get("ClusterArn");
          add(stackName, "ok", t(`Outputs 完整（集群 ${cluster}）`, `outputs complete (cluster ${cluster})`));
        }
      }
      // 权限：DescribeTasks 用假任务 ARN 探——有权限时 AWS 对不存在的任务返回 failures、命令本身成功；AccessDenied
      // 才是权限不足。ARN 从 ClusterArn 派生（:cluster/ → :task/ 再接 32 个 0）：ControllerPolicy 把 DescribeTasks
      // 限定在 task/<集群>/* 资源并带 ecs:cluster 条件，随手写的 ARN 会误报 AccessDenied。
      // Permissions: probe DescribeTasks with a fake task ARN — with permission, AWS answers failures for a nonexistent
      // task and the command itself succeeds; only AccessDenied means missing permission. The ARN derives from the
      // ClusterArn (:cluster/ → :task/ plus 32 zeros): the ControllerPolicy scopes DescribeTasks to task/<cluster>/*
      // resources with an ecs:cluster condition, so a made-up ARN would falsely read as AccessDenied.
      if (cluster) {
        const permName = `${groupName} ${t("权限", "permissions")}`;
        const fakeTask = `${cluster.replace(":cluster/", ":task/")}/${"0".repeat(32)}`;
        const tasks = run("aws", ["ecs", "describe-tasks", "--cluster", cluster, "--tasks", fakeTask, ...region]);
        if (!tasks.ok && /AccessDenied|not authorized/.test(tasks.out))
          add(
            permName,
            "fail",
            t("控制进程没有 ecs:DescribeTasks 权限：", "the control process lacks ecs:DescribeTasks permission: ") + firstLine(tasks.out),
            t("把栈输出 ControllerPolicyArn 指向的策略挂到控制进程的角色（或用户）上", "Attach the policy the stack's ControllerPolicyArn output points at to the control process's role (or user)"),
          );
        else if (!tasks.ok) add(permName, "fail", t("ecs describe-tasks 失败：", "ecs describe-tasks failed: ") + firstLine(tasks.out), t("核对集群和区域", "Check the cluster and the region"));
        else add(permName, "ok", t("ecs:DescribeTasks 有权限", "ecs:DescribeTasks allowed"));
      }
      // 配额：按需 Fargate vCPU（L-3032A538）要装得下 maxParallel 个任务，需要 vCPU = maxParallel × cpuUnits / 1024
      //（1 vCPU = 1024 单位；cpuUnits 取自任务定义，缺了算不出需要值只警告）。查不了配额也只警告：AccessDenied 单拆一个分支
      // 点名缺的权限、指向更新栈（模板的 ControllerPolicy 已带上该权限，#587），其余失败走通用文案。
      // Quota: on-demand Fargate vCPUs (L-3032A538) must fit maxParallel tasks; needed vCPUs = maxParallel × cpuUnits /
      // 1024 (1 vCPU = 1024 units; cpuUnits comes from the task definition, and without it the needed value can't be
      // computed — warn only). An unreadable quota also just warns: AccessDenied gets its own branch naming the missing
      // permission and pointing at updating the stack (the ControllerPolicy ships it since #587); other failures keep the generic wording.
      const quotaName = `${groupName} ${t("配额", "quota")}`;
      if (ecs.cpuUnits === undefined)
        add(quotaName, "warn", t("任务定义没有 CPU 值，算不出需要的 vCPU", "the task definition has no CPU value, so the needed vCPUs can't be computed"));
      else {
        const need = (project.maxParallel * ecs.cpuUnits) / 1024;
        const quota = run("aws", ["service-quotas", "get-service-quota", "--service-code", "fargate", "--quota-code", "L-3032A538", "--query", "Quota.Value", "--output", "text", ...region]);
        // Quota.Value 是浮点文本（如 6.0）；解析不出按查不了处理。 / Quota.Value is float text (e.g. 6.0); unparseable counts as unreadable.
        const value = Number(quota.out.trim());
        // AccessDenied 是旧版栈的策略缺权限（模板已补，#587）：更新栈即可，不用手动改策略 / AccessDenied means an
        // older stack's policy lacks the permission (the template ships it since #587): updating the stack is enough,
        // no manual policy edit
        if (!quota.ok && /AccessDenied|not authorized/.test(quota.out))
          add(
            quotaName,
            "warn",
            t("控制进程没有 servicequotas:GetServiceQuota 权限：", "the control process lacks servicequotas:GetServiceQuota permission: ") + firstLine(quota.out),
            t("用最新的 deploy/aws/ecs-sandbox.yaml 更新栈（aws cloudformation deploy …），权限随 ControllerPolicyArn 生效", "Update the stack with the latest deploy/aws/ecs-sandbox.yaml (aws cloudformation deploy …); the permission takes effect via ControllerPolicyArn"),
          );
        else if (!quota.ok || !Number.isFinite(value))
          add(
            quotaName,
            "warn",
            t("查不了 Fargate vCPU 配额：", "couldn't read the Fargate vCPU quota: ") + firstLine(quota.out),
            t("到 Service Quotas 控制台手动核对，或给控制进程加 servicequotas:GetServiceQuota 权限", "Check it by hand in the Service Quotas console, or grant the control process servicequotas:GetServiceQuota"),
          );
        else if (value < need)
          add(
            quotaName,
            "fail",
            t(`配额 ${value} vCPU，不够 ${project.maxParallel} 个任务要的 ${need} vCPU`, `the quota is ${value} vCPUs, short of the ${need} vCPUs ${project.maxParallel} tasks need`),
            `aws service-quotas request-service-quota-increase --service-code fargate --quota-code L-3032A538 --desired-value ${Math.ceil(need)}`,
          );
        else add(quotaName, "ok", t(`配额 ${value} vCPU，够 ${project.maxParallel} 个任务要的 ${need} vCPU`, `quota ${value} vCPUs, enough for the ${need} vCPUs ${project.maxParallel} tasks need`));
      }
      // 本机容器工具：自动构建 / 推送镜像用宿主机的 podman（没有再 docker，src/sandbox/ecs-image.ts）。配了 ECS 时
      // customSandbox 为 true，后面的 Podman 相关检查都跳过，所以这里自己查。
      // Local container tooling: the auto build / push path uses the host's podman, falling back to docker
      // (src/sandbox/ecs-image.ts). With ECS configured customSandbox is true, so the Podman checks below are skipped — probe here.
      const toolName = `${groupName} ${t("容器工具", "container tooling")}`;
      const podmanV = run("podman", ["--version"]);
      const dockerV = podmanV.ok ? undefined : run("docker", ["--version"]);
      if (!podmanV.ok && !dockerV?.ok)
        add(toolName, "fail", t("宿主机上 podman 和 docker 都用不了", "neither podman nor docker works on the host"), t("装 podman（或 docker）：自动构建 / 推送镜像要用", "Install podman (or docker): the automatic build / push needs it"));
      else add(toolName, "ok", firstLine((dockerV ?? podmanV).out));
    }
  }

  // ---- 宿主机 env 文件 ---- / Host env files
  // isolation.env 常在宿主机读项目根的 .env / .env.test；新克隆的仓库没有它们（被 gitignore），config 不报错，只是悄悄少注入变量。
  // isolation.env often reads .env / .env.test from the project root on the host; a fresh clone lacks them (gitignored), and the config doesn't fail, it just silently injects fewer variables.
  if (project) {
    const envFiles = project.isolation.hostEnvFiles ?? scanEnvFiles(join(dir, CONFIG_FILE));
    const missing = envFiles.filter((p) => !existsSync(join(cwd, p)));
    if (missing.length)
      add(
        t("宿主机 env 文件", "Host env files"),
        "warn",
        t(
          `config 读取的 ${missing.join("、")} 在宿主机上不存在，进沙箱的环境变量会悄悄变少`,
          `${missing.join(", ")} read by the config don't exist on the host, so the sandbox silently gets fewer environment variables`,
        ),
        t("从 .env.example 复制一份或向同事要，再重跑 doctor", "Copy them from .env.example or ask a teammate, then run doctor again"),
      );
    else if (envFiles.length) add(t("宿主机 env 文件", "Host env files"), "ok", envFiles.join(t("、", ", ")));
  }
  const forge = opts.forge ?? project?.forge;

  // ---- PROJECT.md 与提示词 ---- / PROJECT.md and prompts
  // 解析失败时 doc 留空，后面的浏览器验收检查跳过。
  // doc stays undefined when parsing fails, and the browser check below is skipped.
  let doc: ReturnType<typeof loadProjectDoc> | undefined;
  try {
    doc = loadProjectDoc(dir);
    if (project && forge)
      rmSync(dirname(Object.values(renderPrompts({ doc, forgeGuide: forge.agentGuide(), labels: project.labels, dir, language: project.language }))[0]!), {
        recursive: true,
      });
    const source = readFileSync(join(dir, "PROJECT.md"), "utf8");
    const todo = source.match(TODO_MARK)?.length ?? 0;
    if (todo)
      add(
        "PROJECT.md",
        "warn",
        t(`还有 ${todo} 处「待补」，是没写完的草稿`, `${todo} TODO marker(s) left, the draft isn't finished`),
        t("跑 onboard 让 agent 补全，或手工写完", "Run onboard to let the agent finish it, or finish it by hand"),
      );
    else add("PROJECT.md", "ok", t("能渲染进提示词", "renders into the prompts"));
  } catch (e) {
    add("PROJECT.md", "fail", errText(e));
  }

  // ---- 浏览器验收 ---- / Browser check
  // 启发式检查，只警告：探测到网页界面或配了 browser.pagePaths，但 PROJECT.md 没写怎么在沙箱里起 dev server，改页面的议题只能留给人看；
  // 文案和 run 启动时的警告共用 browserSetupWarning。PROJECT.md 解析失败上面已经报过，这里跳过。
  // A heuristic check that only warns: a web UI was detected or browser.pagePaths is set, but PROJECT.md doesn't say how to start the dev server in the sandbox, so tickets that change pages are left for a human;
  // the text is shared with run's startup warning via browserSetupWarning. A PROJECT.md parse failure was already reported above, so skip it here.
  // 下面「浏览器 e2e」一项也用探测结果，detectProject 只跑一次。
  // The Browser e2e check below uses the same detection, so detectProject runs once.
  const facts = detectProject(cwd);
  const hasPages = projectHasPages(project, facts);
  if (doc && hasPages) {
    const name = t("浏览器验收", "Browser check");
    if (doc.hasBrowser) add(name, "ok", t("PROJECT.md 写了浏览器验收", "PROJECT.md has a browser check"));
    else add(name, "warn", browserSetupWarning(manual("config", termLanguage())));
  }

  // ---- 测试命令输出 ---- / Test command output
  // 「开发命令」一节里的测试命令不是安静写法时只告警（#771 决定 4：不进退出码）：成批测试的完整输出是 implement 上下文峰值的一大块，
  // onboard 草稿默认就是安静写法，人手写或老项目漏掉的在这里提醒改。
  // Warn only when test commands in the Commands section lack quiet flags (#771 decision 4: not part of the exit code):
  // full batch-test output is a big chunk of implement's context peak; onboard drafts are quiet by default, so remind about hand-written or older ones here.
  if (doc) {
    const noisy = noisyTestCommands(doc.commands);
    const name = t("测试命令输出", "Test command output");
    if (noisy.length)
      add(
        name,
        "warn",
        t(`这些命令会把每个用例都打进上下文：${noisy.join(t("、", ", "))}`, `These commands print every case into the context: ${noisy.join(", ")}`),
        t(
          "改成只输出失败用例的写法：vitest 加 --reporter=dot、jest 加 --silent、pytest 加 -q --tb=line、playwright test 加 --reporter=line（npm run 的 script 先写 -- 再接）",
          "Switch to failure-only output: append --reporter=dot for vitest, --silent for jest, -q --tb=line for pytest, --reporter=line for playwright test (write -- first for npm run scripts)",
        ),
      );
    else add(name, "ok", t("测试命令都是安静写法，或认不出 runner", "test commands are quiet, or the runner isn't recognized"));
  }

  // ---- 浏览器 e2e ---- / Browser e2e
  // 有页面但门槛没跑浏览器 e2e：改坏页面时门槛拦不住，提示怎么接（#66 期望 4）。判定和文案在 e2eGateWarning——run 的启动警告、
  // 控制台总览页也用它（#1410），这里只把结论落成一项。不依赖 PROJECT.md；配置加载失败、没有页面或取不到门槛文本时不出现这一项。
  // Pages but no browser e2e in the gate: broken pages slip past the gate, so hint how to wire it up (#66, item 4). The judgement and text live in e2eGateWarning —
  // run's startup warning and the console overview use it too (#1410) — and this only turns the outcome into a row. No dependency on PROJECT.md; the row is absent
  // when the config fails to load, there are no pages, or the gate text can't be read.
  if (project) {
    const name = t("浏览器 e2e", "Browser e2e");
    const gate = e2eGateWarning(project, facts);
    if (gate.kind === "warn") add(name, "warn", gate.text);
    else if (gate.kind === "ok") add(name, "ok", t("门槛跑了浏览器 e2e", "The gate runs browser e2e"));
  }

  // ---- 合并条件 ---- / Merge requirements
  // 只看本地 .github/workflows，不查分支保护（读规则要 admin 权限）；只警告，--fix 不处理。配置加载失败时没有这一项。
  // Only looks at the local .github/workflows, not branch protection (reading the rules needs admin); only warns, --fix leaves it alone. Absent when the config fails to load.
  if (project) {
    const name = t("合并条件", "Merge requirements");
    const mode = project.mergeRequires.checks;
    const workflows = join(cwd, ".github/workflows");
    const hasWorkflow = existsSync(workflows) && readdirSync(workflows).some((f) => /\.ya?ml$/.test(f));
    if (!project.autoMerge) add(name, "ok", t("不自动合并（autoMerge: false），PR 留给人合并", "No auto-merge (autoMerge: false): PRs are left for a human to merge"));
    else if (mode === "none" && hasWorkflow)
      add(
        name,
        "warn",
        t(
          "仓库有 CI workflow，但 mergeRequires.checks 是 none：合并只看门槛、不等 CI",
          "The repository has CI workflows but mergeRequires.checks is none: merging only looks at the gate and doesn't wait for CI",
        ),
        t(
          `CI 覆盖了门槛没覆盖的东西时，要么加进 gate.script，要么把 checks 改回 "all" / "required"（见 ${manual("config", "zh")}）`,
          `If CI covers things the gate doesn't, either add them to gate.script or set checks back to "all" / "required" (see ${manual("config", "en")})`,
        ),
      );
    else
      add(
        name,
        "ok",
        mode === "all"
          ? t("门槛 + PR 上所有检查", "Gate + all checks on the PR")
          : mode === "required"
            ? t("门槛 + PR 上的必需检查", "Gate + required checks on the PR")
            : t("只看门槛（没有 CI workflow）", "Gate only (no CI workflows)"),
      );
  }

  // ---- GitLab Runner ---- / GitLab Runner
  // 项目有 .gitlab-ci.yml、又等检查（checks 不是 none）却没有项目可用的在线 Runner（项目、群组、共享都算，
  // 暂停的不算）时，CI 会一直排队到超时（#1099、#1102）；gitlab.com 有共享 Runner，所以只警告，--fix 不处理。
  // 配置加载失败时没有这一项。
  // With a .gitlab-ci.yml and checks awaited (not "none") but no online runner available to the project (project,
  // group and shared all count, paused ones don't), CI queues until the timeout (#1099, #1102); gitlab.com has
  // shared runners, so this only warns and --fix leaves it alone. Absent when the config fails to load.
  const runnerCheck = gitlabRunnerCheck(run, cwd, project?.mergeRequires.checks, forge?.name);
  if (runnerCheck) add(runnerCheck.name, runnerCheck.level, runnerCheck.detail, runnerCheck.fix);

  // ---- 受保护路径 ---- / Protected paths
  // 只列出来给人看，状态总是 ok。配置加载失败时没有这一项。
  // Only listed for a human to see; always ok. Absent when the config fails to load.
  if (project)
    add(
      t("受保护路径", "Protected paths"),
      "ok",
      project.protectedPaths.length ? project.protectedPaths.map(String).join(t("、", ", ")) : t("未配置", "not configured"),
    );

  // ---- 花费上限 ---- / Spend limits
  // 只展示不检查：超没超由开新会话前的预检拦，doctor 是否通过不随当天用量变。今日已用按本地日期算，读仓库根的 usage.jsonl（同项目知识一项：读 cwd 不读 dir）。配置加载失败时没有这一项。
  // Display only, no verdict: going over is caught before a new session opens, so doctor's pass/fail doesn't move with the day's spend. Used-today is by local date, read from the usage.jsonl at the repo root (like the project knowledge check: read cwd, not dir). Absent when the config fails to load.
  if (project) {
    const cap = (n: number | undefined) => (n === undefined ? t("不限", "unlimited") : formatK(n));
    const ticket = cap(project.spendLimit.ticketTokens);
    const day = cap(project.spendLimit.dayTokens);
    const used = formatK(withCwd(cwd, () => daySpend(readAllUsage(), new Date())));
    add(
      t("花费上限", "Spend limits"),
      "ok",
      t(`单个议题 ${ticket}；当天 ${day}；今日已用 ${used}`, `Per ticket ${ticket}; per day ${day}; used today ${used}`),
    );
  }

  // ---- 运行策略 ---- / Run policy
  // 只展示当前模式和每项的三态（#231），doctor 不施加限制——S02–S04 才施加。已实施通过；未验证、不支持在
  // compat 下只警告（可以不带走修复步骤），enforce 下不通过并给删项或改回 compat 的修复步骤（run 在同一
  // 判定下直接拒绝启动，见 main.ts）。每阶段另列允许的凭据键名，不列值（S05d3）。配置加载失败时没有这一节。
  // Display only: the current mode and each field's tri-state (#231); doctor imposes nothing — S02–S04 do that.
  // Implemented passes; unverified and unsupported only warn under compat (no fix needed), and fail under enforce
  // with a fix to drop the field or switch back to compat (run refuses to start on the same verdict, see main.ts).
  // One line per phase also lists that phase's allowed credential key names, without values (S05d3). Absent when
  // the config fails to load.
  if (project) {
    const policyName = t("运行策略", "Run policy");
    add(policyName, "ok", project.runPolicy.mode);
    // #510：带 ecs 标记的沙箱（ECS）按任务定义判 cpus / memoryMb；声明的服务名进 isolation.services 一项。
    // #510: a sandbox carrying the ecs marker (ECS) judges cpus / memoryMb against the task definition; declared service names go into the isolation.services row.
    for (const r of checkCapabilities(project.runPolicy, {
      customSandbox: project.customSandbox,
      agentIdleTimeoutS: project.agentIdleTimeoutS,
      ecs: ecsInfoOf(project.sandbox),
      services: Object.keys(project.isolation.services ?? {}),
    })) {
      // 状态 → 等级：已实施 ok；未验证、不支持 compat 下 warn、enforce 下 fail（不写嵌套三元）。
      // Status → level: implemented ok; unverified and unsupported warn under compat, fail under enforce (no nested ternary).
      let level: Level = "ok";
      if (r.status !== "implemented") level = project.runPolicy.mode === "enforce" ? "fail" : "warn";
      add(
        `${policyName} ${r.key}`,
        level,
        t(
          `生效值 ${r.value}；${statusWord(r.status)}；${project.runPolicy.mode}`,
          `effective value ${r.value}; ${statusWord(r.status)}; ${project.runPolicy.mode}`,
        ),
        level === "fail"
          ? t(`删掉 ${r.key}，或把 runPolicy.mode 改成 "compat"`, `Remove ${r.key}, or set runPolicy.mode to "compat"`)
          : undefined,
      );
    }
    // 每阶段允许的凭据键名（S05d3，#255）：与注入共用同一份全集和 phaseCredentials（main.ts 同款调用，排除通知
    // webhook 键），不另拼。只列键名、不读值，空清单写「无」——列出的是该阶段允许的键，不保证容器里真有值（不配
    // 清单时 Claude 两键、配 agentApp 时的 GH_TOKEN 在容器级 env 里是空串，见 docs/internal/sandcastle.md）。
    // The allowed credential key names per phase (S05d3, #255): the same universe and phaseCredentials as the
    // injection (main.ts's call, the notify webhook key excluded), not a second copy. Key names only, no values
    // read, an empty list prints "none" — what's listed is what the phase is allowed, not a guarantee the container
    // holds a value (with no list the two Claude keys and agentApp's GH_TOKEN are empty strings in the container
    // env, see docs/internal/sandcastle.md).
    const tokenEnv = project.forge.tokenEnv;
    const universe = withCwd(cwd, () => credentialUniverse(tokenEnv, notifyEnvKeys(project.notify)));
    const { byPhase } = phaseCredentials(project.runPolicy, universe);
    const credentialWord = t("凭据", "credentials");
    for (const phase of CREDENTIAL_PHASES) {
      add(`${policyName} ${credentialWord} ${phase}`, "ok", byPhase[phase].join(",") || t("无", "none"));
    }
  }

  // ---- 挂载 ---- / Mounts
  // 每阶段的访问清单（S04a，#218）：和 provider 用同一个 planMounts，所以与 podman inspect 的 Mounts 一致。只报告、都按通过：detail 列挂载和风险（高风险带 ⚠，
  // 配 mounts: { mode: "minimal" } 可收窄；新 onboard 生成的配置默认就带，#408）。自定义 sandbox 的挂载由它自己决定，不列。
  // The per-stage access list (S04a, #218): built by the same planMounts the provider uses, so it matches podman inspect's Mounts. Report only, always passing: the detail lists mounts and risks (high ones marked ⚠,
  // narrowed by mounts: { mode: "minimal" }, which newly onboarded configs now carry by default, #408). A custom sandbox decides its own mounts and isn't listed.
  if (project && !project.customSandbox) {
    const mode = project.runPolicy.mounts?.mode ?? "default";
    for (const s of stageMounts(cwd, mode, existsSync)) {
      const detail = [...s.mounts.map(formatMount), ...s.risks.map((r) => `${r.level === "high" ? "⚠ " : ""}${r.text}`)].join(t("；", "; "));
      add(`${t("挂载", "Mounts")} ${s.stage}`, "ok", detail);
    }
    // 网络范围（S04b，#219）：所有阶段用同一个 provider，网络相同，列一行；白名单和 provider 用同一个 allowList / extraHosts。只报告、按通过，default 下带 ⚠。
    // #413（决定 B）：网络 default、配置还在用 toContainerHost 连宿主机服务、也没声明 isolation.services 时，fix 给出和
    // onboard 摘要一样的下一步（internalNetworkHint）；level 仍 ok，配置读不出来（同 scanEnvFiles）时不提示。
    // Network scope (S04b, #219): every stage uses the same provider and so the same network, listed once; the allow-list comes from the same allowList / extraHosts the provider uses. Report only, passing; ⚠ under default.
    // #413 (decision B): with the network default, the config still reaching host services through toContainerHost and
    // no isolation.services declared, the fix carries the same next step as onboard's summary (internalNetworkHint); the
    // level stays ok, and an unreadable config (same fallback as scanEnvFiles) means no hint.
    const networkMode = project.runPolicy.network?.mode ?? "default";
    const remotes = run("git", ["-C", cwd, "remote", "-v"]);
    const modelsPath = sandcastleFile("models.json", cwd, env);
    const models = existsSync(modelsPath) ? readFileSync(modelsPath, "utf8") : undefined;
    const scope = networkScope(networkMode, allowList(extraHosts(models, remotes.ok ? remotes.out : "")));
    const svc = project.isolation.services ?? {};
    const internalFix =
      networkMode === "default" && !svc.postgres && !svc.redis && readConfigText(join(dir, CONFIG_FILE)).includes("toContainerHost")
        ? internalNetworkHint(facts).join("\n      ")
        : undefined;
    add(t("网络（所有阶段）", "Network (all stages)"), "ok", `${scope.high ? "⚠ " : ""}${scope.text}`, internalFix);
    // 测试服务（S07，#210；验收 C1）：声明了 isolation.services 的每项列一行，写明镜像、实例模式、注入的环境变量和每个议题账号能碰到的范围。只报告、按通过；没声明不列。
    // Test services (S07, #210; acceptance C1): one line per declared isolation.services entry, naming the image, instance mode, injected env vars, and what each ticket's account can reach. Report only, passing; nothing listed when none are declared.
    const sep2 = t("；", "; ");
    const created = t("run 启动时创建", "created at run start");
    if (svc.postgres) {
      const p = svc.postgres;
      const reach = p.mode === "perTicket"
        ? t("每个议题一个独立实例", "one instance per ticket")
        : t("共享实例，每个议题一个同名库和角色，其他角色（含 PUBLIC）连不上该库", "shared instance; each ticket gets its own database and role, and no other role (PUBLIC included) can connect to it");
      add(`${t("测试服务", "Test service")} postgres`, "ok", [p.image, reach, `${t("注入", "injects")} ${p.envKey}`, created].join(sep2));
    }
    if (svc.redis) {
      const r = svc.redis;
      const reach = r.mode === "perTicket"
        ? t("每个议题一个独立实例", "one instance per ticket")
        : t("共享实例，每个议题一个 ACL 用户，只能读写自己前缀的键和频道，admin / dangerous 命令禁用，default 用户关闭", "shared instance; each ticket gets its own ACL user limited to keys and channels under its prefix, admin / dangerous commands denied, default user off");
      add(`${t("测试服务", "Test service")} redis`, "ok", [r.image, reach, `${t("注入", "injects")} ${r.envKey}, ${r.prefixKey}`, created].join(sep2));
    }
  }

  // ---- 凭据读取路径 ---- / Credential read paths
  // ADR 0008 的前提是沙箱里的进程够不到宿主机凭据，两种配置会把凭据放进容器读得到的位置，各警告一条：
  // agentApp 的私钥放在仓库目录里（prep 会话 bind-mount 宿主机仓库，容器能读到）、remote URL 里带用户信息 /
  // token（每个跑 git 的阶段都读得到）。detail 和 fix 只说「带凭据」，不回显 URL、用户名或 token（脱敏，见
  // GLOSSARY）。git remote get-url 失败（没有该 remote）时不报这一条：远端是否可达由下面的「远端分支」一项查。
  // ADR 0008 assumes sandboxed processes can't reach host credentials; two config shapes drop credentials where the
  // container can read them, each getting a warning: the agentApp private key inside the repository (prep sessions
  // bind-mount the host repo, readable from the container), and userinfo/token in the remote URL (readable by every
  // stage that runs git). The detail and fix only say "carries credentials" — the URL, username, and token are never
  // echoed (redacted, see GLOSSARY). A failing git remote get-url (no such remote) adds no check: reachability is the
  // remote-branch check's job below.
  if (project) {
    const credName = t("凭据读取路径", "Credential read paths");
    const keyPath = project.agentApp?.privateKeyPath;
    const keyRel = keyPath === undefined ? undefined : rel(keyPath);
    if (keyRel !== undefined && keyRel !== ".." && !keyRel.startsWith(`..${sep}`) && !isAbsolute(keyRel))
      add(
        `${credName} ${t("私钥", "private key")}`,
        "warn",
        t("agentApp 的私钥在仓库目录里，prep 会话挂着宿主机仓库，容器读得到", "the agentApp private key sits inside the repository; prep sessions mount the host repo, which the container can read"),
        t("把私钥挪到仓库外（如 ~/.sandcastle/），并把它从 git 历史里清掉", "Move the key outside the repository (e.g. ~/.sandcastle/) and purge it from git history"),
      );
    else
      add(
        `${credName} ${t("私钥", "private key")}`,
        "ok",
        keyPath === undefined
          ? t("没配 agentApp，没有私钥", "agentApp isn't configured; no private key")
          : t("agentApp 的私钥在仓库目录外", "the agentApp private key is outside the repository"),
      );
    const url = run("git", ["-C", cwd, "remote", "get-url", project.remote]);
    if (url.ok) {
      // http(s)://<x>@… 和 http(s)://<x>:<y>@… 两种写法都算带凭据（协议名不分大小写）：[^\s/@]+ 不含斜杠，匹配不到第一个斜杠之后。
      // Both http(s)://<x>@… and http(s)://<x>:<y>@… count as carrying credentials (scheme case-insensitive): [^\s/@]+ excludes slashes, so it can't match past the first one.
      if (/^https?:\/\/[^\s/@]+@/i.test(url.out.trim()))
        add(
          `${credName} remote URL`,
          "warn",
          t("remote 的 URL 里带凭据（用户信息段）", "the remote's URL carries credentials (userinfo)"),
          t("改用不带凭据的 URL，token 放 .sandcastle/.env（GH_TOKEN）或 git 凭据助手", "Use a URL without credentials; put the token in .sandcastle/.env (GH_TOKEN) or a git credential helper"),
        );
      else add(`${credName} remote URL`, "ok", t("remote 的 URL 里没有凭据", "the remote's URL carries no credentials"));
    }
  }

  // ---- 项目知识 ---- / Project knowledge
  // 没有 PROJECT.md 时不查：上面已经提示先跑 onboard，这里再提示 --questions-only 会误导；清单路径相对仓库根，所以读 cwd 不读 dir。
  // Skipped without PROJECT.md: the checks above already say to run onboard, and suggesting --questions-only here would mislead; the list's path is relative to the repo root, so read cwd, not dir.
  if (existsSync(join(dir, "PROJECT.md"))) {
    const name = t("项目知识", "Project knowledge");
    try {
      const questions = readOpenQuestions(cwd);
      if (questions === null)
        add(
          name,
          "warn",
          t(`没有缺口清单 ${OPEN_QUESTIONS}`, `No open questions list ${OPEN_QUESTIONS}`),
          t("运行 sandpipe onboard --questions-only 生成", "Run sandpipe onboard --questions-only to generate it"),
        );
      else if (questions.length) add(name, "warn", fillDocsHint(questions.length));
      else add(name, "ok", t("缺口清单已经补完", "Open questions list is cleared"));
    } catch (e) {
      add(name, "warn", errText(e), t(`改好 ${OPEN_QUESTIONS} 里报错的那一行`, `Fix the reported line in ${OPEN_QUESTIONS}`));
    }
  }

  // ---- models.json ----
  let models: ReturnType<typeof inspectModels> | undefined;
  // .env 的解析路径在 models.json 一节就要用：失败时的修复文案写它（#1258），不写死 .sandcastle/.env。
  // The resolved .env path is needed as early as the models.json section: its failure fix names it (#1258) instead of a hard-coded .sandcastle/.env.
  const envPath = sandcastleFile(".env", cwd, env);
  try {
    models = withCwd(cwd, inspectModels);
    // 靠回退得到档案的阶段在行尾标一句（级别不变）：没写的阶段悄悄借了回退阶段的档案，配置的人得看得出来（#905）。
    // Phases running on a borrowed fallback get a trailing note (level unchanged): a phase that wasn't listed quietly borrowed its fallback's profiles, and whoever edits the config should see it (#905).
    const fallbackNotes = models.fallbacks.map((f) => t(`（${f.phase} 未配置，沿用 ${f.from}）`, `(${f.phase} not set, using ${f.from}'s)`));
    const summary = [...Object.entries(models.phases).map(([p, list]) => `${p}=${list.join("→")}`), ...fallbackNotes].join(" ");
    if (models.warnings.length) add("models.json", "warn", [summary, ...models.warnings].join(t("；", "; ")));
    else add("models.json", "ok", summary);
  } catch (e) {
    add(
      "models.json",
      "fail",
      errText(e),
      t(`照 templates/.sandcastle/models.json 改；引用的 \${VAR} 要在 ${envPath} 里列出`, `Follow templates/.sandcastle/models.json; every \${VAR} it references must be listed in ${envPath}`),
    );
  }

  // ---- .env ----
  let agentToken: string | undefined;
  // .env 不存在时 vars 当空对象：下面的「通知」一节也读它（变量不存在就当没配 webhook）。
  // An absent .env leaves vars empty: the Notify section below reads it too (a missing variable means no webhook).
  const vars = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  if (!existsSync(envPath)) {
    add(".env", "fail", t(`没有 ${envPath}`, `No ${envPath}`), t(`cp ${envPath}.example ${envPath}，填 token`, `cp ${envPath}.example ${envPath} and fill in the tokens`));
  } else {
    const has = (k: string) => k in vars && Boolean(vars[k] || env[k]);
    const missing: string[] = [];
    // 有阶段用 Claude 自家的档案（没设 ANTHROPIC_BASE_URL）才要 Claude 凭据
    // Claude credentials are only needed when some phase uses a Claude profile (no ANTHROPIC_BASE_URL)
    if ((!models || models.used.some((p) => !p.thirdParty)) && !CLAUDE_KEYS.some(has)) missing.push(CLAUDE_KEYS.join(t(" 或 ", " or ")));
    // 配了 agentApp 时沙箱改用现签的安装 token，.env 的 GH_TOKEN 不再需要（#188、#191）
    // With agentApp configured the sandbox uses freshly minted installation tokens, so .env's GH_TOKEN is no longer needed (#188, #191)
    if (forge && !project?.agentApp && !has(forge.tokenEnv)) missing.push(forge.tokenEnv);
    // git 忽略检查只对仓库内的路径有意义：.env 在仓库外（SANDCASTLE_PROJECT_DIR 指到别处）时 check-ignore 会报
    // outside repository，跳过不查、按通过（#1258）。
    // The git-ignore check only makes sense for paths inside the repository: when .env lives outside (SANDCASTLE_PROJECT_DIR
    // points elsewhere) check-ignore reports "outside repository", so skip it and pass (#1258).
    const relEnv = relative(cwd, envPath);
    const inRepo = !relEnv.startsWith("..");
    const ignored = inRepo && run("git", ["-C", cwd, "check-ignore", "-q", relEnv]).ok;
    if (inRepo && !ignored) add(
        ".env",
        "fail",
        t(`${envPath} 没被 git 忽略，token 会被提交`, `${envPath} isn't ignored by git; tokens would be committed`),
        t(`把 ${relEnv} 加进仓库根的 .gitignore`, `Add ${relEnv} to the repository root's .gitignore`),
      );
    else if (missing.length)
      add(
        ".env",
        "fail",
        t(
          `缺 ${missing.join("、")} 的值：${envPath} 里没填，宿主机也没有同名环境变量（键要列在文件里，值空着时取宿主机的环境变量）`,
          `No value for ${missing.join(", ")}: empty in ${envPath} and not set in the host environment (the key must be listed in the file; an empty value falls back to the host's variable of the same name)`,
        ),
        // 新用户常拿自己账号的 token 填 GH_TOKEN，下一项身份检查就报同账号（#380），这里先说清楚。
        // New users often fill GH_TOKEN with their own account's token and the identity check right after flags it as the same account (#380), so say it here first.
        t(
          "Claude 订阅的 token 用 claude setup-token 生成；平台 token 用给 agent 的另一个账号生成（或配 agentApp），见 docs/config.zh-CN.md 的 agentApp",
          "Generate a Claude subscription token with claude setup-token; generate the forge token from a separate account for the agent (or configure agentApp), see agentApp in docs/config.md",
        ),
      );
    else add(".env", "ok", inRepo ? t("token 齐全，已被 git 忽略", "tokens present, ignored by git") : t("token 齐全；.env 在仓库外，不查 git 忽略", "tokens present; .env is outside the repository, git-ignore not checked"));
    // 配了 agentApp 时不能拿 .env 残留的旧 GH_TOKEN 去测（#191）：平台段会现签一个安装 token。
    // With agentApp configured, a stale GH_TOKEN left in .env must not be tested (#191): the forge section mints an installation token instead.
    agentToken = forge && !project?.agentApp ? vars[forge.tokenEnv] || env[forge.tokenEnv] : undefined;
  }

  // ---- 分议题范围 ---- / Work scope
  // 本进程的范围（#370、ADR 0014）：与 main.ts 启动时同一条路——两个来源（命令行写进的环境变量、.sandcastle/.env）
  // 合并出原文再解析。scope.required 打开而没设时报错（main.ts 会拒绝启动），设了但写错也报错；
  // 没设也不要求是单人口径，处理所有 Sandcastle 议题。
  // This process's scope (#370, ADR 0014): the same path main.ts takes at startup — the two sources (the environment
  // variable the command line wrote, and .sandcastle/.env) merge into the raw text, then parse. required without a
  // scope fails (main.ts refuses to start), and so does a malformed one; unset and not required is the single-user
  // case, handling every Sandcastle ticket.
  if (project) {
    const name = t("分议题范围", "Work scope");
    const raw = rawScope(env.SANDCASTLE_SCOPE, vars.SANDCASTLE_SCOPE);
    const missing = checkScope(raw, project.scope.required);
    if (missing) add(name, "fail", t("没设范围", "No scope set"), missing);
    else {
      try {
        // me 是本机宿主机登录账号，给 assignee:@me 解析用（ADR 0010）；viewerLogin 出错也算解析失败。
        // me is this machine's host login, used to resolve assignee:@me (ADR 0010); a viewerLogin failure counts as a parse failure.
        const scope = resolveScope(raw, () => forge?.viewerLogin() ?? "");
        add(name, "ok", scope ? scopeLine(scope) : t("未设范围，处理所有 Sandcastle 议题", "No scope set; handling all Sandcastle tickets"));
      } catch (e) {
        add(name, "fail", errText(e));
      }
    }
  }

  // ---- 通知 ---- / Notify
  // 可选功能：连不上 / 发不出去只 warn，不挡运行。URL 和飞书签名密钥都是凭据，绝不能进 detail / fix（错误消息里带
  // 出来时先抹掉）；检查只说变量有没有值，不回显值。多目标推送（#1013）后逐个目标各出一条检查，名字带 format 和
  // env 变量名。
  // Optional: an unreachable webhook or a failed send only warns and doesn't block the run. The URL and the Feishu
  // signing secret are both credentials and must never reach detail / fix (scrub them from error messages); the check
  // only reports whether a variable has a value, never the value. Since multi-target push (#1013) each target gets its
  // own check, named after its format and env variable.
  if (project && opts.notifyFetch) {
    const doFetch = opts.notifyFetch;
    const label = t("通知", "Notify");
    const checkName = (tg: ResolvedNotifyTarget) => `${label} ${tg.format} ${tg.env}`;
    // 不用 readNotifyUrl：它读全局 process.env，会忽略 diagnose 收到的 env（测试会被宿主机变量污染）。
    // Not readNotifyUrl: it reads the global process.env, ignoring the env diagnose received (host variables would pollute tests).
    const targetUrl = (tg: ResolvedNotifyTarget) => vars[tg.env] || env[tg.env] || undefined;
    const targetSecret = (tg: ResolvedNotifyTarget) => (tg.secretEnv ? vars[tg.secretEnv] || env[tg.secretEnv] || undefined : undefined);
    if (opts.notifyTest && !opts.fix) {
      // --notify-test（不带 --fix）逐目标各发一条 test 消息（sendTestToTargets，feishu 目标带签名密钥），逐目标出结果；
      // detail 的脱敏（含手动兜底）在 sendTestToTargets 里做。这条不重试：交互命令要马上出结论，不多等 5 秒。
      // --notify-test (without --fix) sends one test message per target (sendTestToTargets, the Feishu signing secret
      // included) and reports per target; detail redaction (with the manual backstop) lives in sendTestToTargets. No
      // retry: an interactive command should conclude right away, not wait another 5 s.
      // 逐目标取值（口径同上面 targetUrl / targetSecret：.env 值非空才用，否则取注入的 env）——展开 { ...env, ...vars }
      // 会让 .env 里的空串盖掉宿主机变量，报「未配置」。
      // Per-target resolution (same rules as targetUrl / targetSecret above: a non-empty .env value wins, otherwise the
      // injected env) — spreading { ...env, ...vars } would let an empty string in .env override the host variable and
      // report "not configured".
      const testVars: Record<string, string | undefined> = {};
      for (const tg of project.notify.targets) {
        testVars[tg.env] = targetUrl(tg);
        if (tg.secretEnv) testVars[tg.secretEnv] = targetSecret(tg);
      }
      const results = await sendTestToTargets({
        targets: project.notify.targets,
        vars: testVars,
        language: termLanguage(),
        fetcher: doFetch,
        reason: messages(project.language).notifyTest,
      });
      for (const r of results) add(checkName(r.target), r.ok ? "ok" : "warn", r.detail);
    } else {
      // 只做连通检查：收到任何 HTTP 响应（哪怕 405）都算连得上；网络错误 / 超时是 warn；声明了密钥变量却没值也 warn。
      // Reachability only: any HTTP response (even 405) counts as reachable; a network error or timeout warns, and so
      // does a declared secret variable with no value.
      for (const tg of project.notify.targets) {
        const url = targetUrl(tg);
        const secret = targetSecret(tg);
        // scrub 同时抹 URL 和密钥：错误消息可能把两者都带出来。
        // scrub wipes both the URL and the secret: an error message may carry either.
        const scrub = (text: string) => {
          let wiped = text;
          if (url) wiped = wiped.replaceAll(url, "…");
          if (secret) wiped = wiped.replaceAll(secret, "…");
          return wiped;
        };
        if (!url) {
          add(checkName(tg), "ok", t("未配置，不发通知", "not configured, no notifications"));
          continue;
        }
        const parts: string[] = [];
        let level: Level = "ok";
        try {
          await doFetch(url, { method: "HEAD", signal: AbortSignal.timeout(10_000) });
          parts.push(t("连得上", "reachable"));
        } catch (e) {
          parts.push(scrub(errText(e)));
          level = "warn";
        }
        if (tg.secretEnv && !secret) {
          parts.push(t(`密钥变量 ${tg.secretEnv} 没设值`, `secret variable ${tg.secretEnv} has no value`));
          level = "warn";
        }
        add(checkName(tg), level, parts.join(t("；", "; ")));
      }
    }
  }

  // ---- 平台与标签 ---- / Forge and labels
  if (forge && project) {
    let reachable = false;
    try {
      add(t(`平台（${forge.name}）`, `Forge (${forge.name})`), "ok", forge.checkAccess());
      reachable = true;
    } catch (e) {
      add(t(`平台（${forge.name}）`, `Forge (${forge.name})`), "fail", errText(e));
    }
    // ---- agent 的 token ---- / The agent's token
    // 配了 agentApp 时宿主机现签一个安装 token 来测（.env 里可能残留旧的 GH_TOKEN，不能用，#191）；没配时测 .env 的 token。
    // 仓库名照 main.ts 的写法经 run 取一次（签 token 要用 repositories 限定到本仓库）；私钥在宿主机读，不进容器、不进输出（ADR 0004）。
    // With agentApp configured the host mints an installation token to test (.env may hold a stale GH_TOKEN that must not
    // be used, #191); without it the .env token is tested. The repository name is fetched once via run, as in main.ts
    // (minting scopes repositories to this one); the key is read on the host and reaches neither the container nor the output (ADR 0004).
    let agentProbe: string | undefined = agentToken;
    if (reachable && project.agentApp) {
      try {
        const repo = run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
        if (!repo.ok || !repo.out.trim())
          throw new Error(t(`取仓库名失败（gh repo view）：${firstLine(repo.out)}`, `couldn't get the repository name (gh repo view): ${firstLine(repo.out)}`));
        agentProbe = await createAgentTokenSource({
          appId: project.agentApp.appId,
          installationId: project.agentApp.installationId,
          privateKey: readFileSync(project.agentApp.privateKeyPath, "utf8"),
          repo: repo.out.trim(),
          fetch: opts.agentFetch,
        }).get();
      } catch (e) {
        add(`${forge.tokenEnv}`, "fail", errText(e), t(
          `确认私钥 ${rel(project.agentApp.privateKeyPath)} 可读，且 GitHub App 已安装到本仓库、有 Issues 读写和 Pull requests 读权限`,
          `Make sure the private key ${rel(project.agentApp.privateKeyPath)} is readable and the GitHub App is installed on this repository with Issues read/write and Pull requests read`,
        ));
      }
    }
    if (reachable && agentProbe) {
      try {
        add(`${forge.tokenEnv}`, "ok", forge.checkAgentToken(agentProbe));
      } catch (e) {
        // GitHub 上 404 多半是 fine-grained token 选不到个人账号下的仓库（#460）：非 App、平台是 GitHub、错误带 404 三个条件
        // 都满足时，fix 才追加换 classic token 的指引；其他错误（403 等）保持原 fix。
        // A 404 on GitHub usually means a fine-grained token can't select a repository under a personal account (#460): the
        // classic-token guidance is appended only when all three hold — no App, the forge is GitHub, and the error says 404;
        // other errors (403 …) keep the original fix.
        const classicHint =
          !project.agentApp && forge.tokenEnv === "GH_TOKEN" && errText(e).includes("404")
            ? t(
                "；仓库在个人账号下、bot 只是协作者时，fine-grained token 选不到这个仓库，要换 classic token（repo 范围）或把仓库放进组织",
                "; when the repository lives under a personal account and the bot is only a collaborator, a fine-grained token can't select it — switch to a classic token (repo scope) or move the repository into an organization",
              )
            : "";
        add(
          `${forge.tokenEnv}`,
          "fail",
          errText(e),
          project.agentApp
            ? t("检查 GitHub App 的安装和仓库权限（Issues 读写、Pull requests 读）", "Check the GitHub App's installation and repository permissions (Issues read/write, Pull requests read)")
            : t(`重新生成 token，填进 ${envPath}`, `Generate a new token and put it in ${envPath}`) + classicHint,
        );
      }
    }

    // ---- agent 身份 ---- / Agent identity
    // agent 和宿主机必须不是同一个账号（#185、#191）：评论标记（viewerLogin）和 trusted 标签都靠两边身份分得开（ADR 0010）。
    // agent 登录名：配了 agentApp 时只用配置里的——安装 token 调 /user 会 403，不能现查；没配时用 .env 的 token 现查（tokenLogin）。
    // 取不到登录名只 warn 不 fail：拿不到信息不等于配错；平台没有 tokenLogin（没实现的自定义 forge）时按「无法核对」报 ok。
    // 查到的登录名和宿主机不同、但 project.agentLogin 没认它（没配或配错）时也只 warn（#202）：修复步骤直接给出要填的值。
    // The agent and the host must not be the same account (#185, #191): comment markers (viewerLogin) and the trusted
    // label only stay separate while the two identities differ (ADR 0010). Agent login: from the config when agentApp is
    // set — an installation token gets 403 from /user, so it can't be probed; otherwise probed with the .env token (tokenLogin).
    // A lookup that fails only warns: missing information isn't a misconfiguration; without tokenLogin (an unimplemented custom forge) this reports ok as "not verified".
    // A login that differs from the host but isn't recognized by project.agentLogin (unset or mismatched) also only warns (#202): the fix hands over the value to fill in.
    if (reachable) {
      const name = t("agent 身份", "Agent identity");
      let agentLogin: string | undefined;
      let hostLogin: string | undefined;
      const errors: string[] = [];
      try {
        if (project.agentApp) agentLogin = project.agentLogin;
        else if (agentToken) agentLogin = forge.tokenLogin?.(agentToken);
      } catch (e) {
        errors.push(errText(e));
      }
      try {
        hostLogin = forge.viewerLogin();
      } catch (e) {
        errors.push(errText(e));
      }
      // 比较复用 isAgentLogin（转小写、剥 app/ 前缀和 [bot] 后缀）：宿主机和 agent 的写法可能一边带后缀一边不带
      // The comparison reuses isAgentLogin (lowercase, strip the app/ prefix and [bot] suffix): the host's and the agent's spellings may differ in the suffix
      if (errors.length) add(name, "warn", errors.join(t("；", "; ")));
      else if (agentLogin === undefined) {
        // 配了 agentApp 时登录名一定有值（botLogin 必填）；到这里是没配 agentApp：.env 缺 token（那一项已报）或平台查不了
        // With agentApp the login is always set (botLogin is required); reaching here means no agentApp: .env lacks the token (reported there) or the forge can't look it up
        if (forge.tokenLogin) add(name, "ok", t("没有 agent token 可查（.env 缺 token 时那一项已报）", "no agent token to check (a missing .env token is reported by that check)"));
        else add(name, "ok", t("平台查不了 token 的登录名，无法核对", "the forge can't look up a token's login; not verified"));
      } else if (hostLogin !== undefined && isAgentLogin(hostLogin, agentLogin)) {
        // 修复步骤按平台分（#192）：GitHub 建 App 或换机器人 token；GitLab 没有 App，用另一个用户或 project access token 的 token
        // The fix branches by host (#192): GitHub sets up an App or another bot's token; GitLab has no Apps, so a project access token or another user's token
        let fix: string;
        if (project.agentApp)
          fix = t("agentLogin / agentApp.botLogin 配成了宿主机账号，改成 App 的 bot 登录名", "agentLogin / agentApp.botLogin is set to the host's account; change it to the App's bot login");
        else if (forge.name === "gitlab")
          fix = t(
            `建一个 project access token（或换成另一个用户的 token），填进 ${envPath} 的 ${forge.tokenEnv}`,
            `Create a project access token (or switch to another user's token) and put it in ${envPath} as ${forge.tokenEnv}`,
          );
        else
          fix = t("建一个 GitHub App 并在 sandcastle.config.ts 里配 agentApp（见 docs/config.md），或换成另一个机器人账号的 token", "Create a GitHub App and configure agentApp in sandcastle.config.ts (see docs/config.md), or switch to another bot account's token");
        add(
          name,
          "fail",
          t(`agent（${agentLogin}）和宿主机（${hostLogin}）是同一个账号：评论标记、trusted 标签都分不开两边`, `The agent (${agentLogin}) and the host (${hostLogin}) are the same account: comment markers and the trusted label can't tell them apart`),
          fix,
        );
      }
      // 不同账号、但配置没认这个身份（没配 agentApp 时 project.agentLogin 没参与上面的比较，#202）：agent 打的
      // sandcastle:trusted、开的议题、写的 /sandcastle 仍按有写权限算可信，warn 并直接给出要填的值。配了 agentApp 时
      // agentLogin 就取自 project.agentLogin，进不了这里。
      // Different accounts, but the config doesn't recognize the identity (project.agentLogin takes no part in the
      // comparison above when agentApp is unset, #202): the agent's sandcastle:trusted labels, tickets and /sandcastle
      // comments still count as write-access trusted; warn and hand over the value to fill in. With agentApp set,
      // agentLogin comes from project.agentLogin, so this branch is unreachable.
      else if (!project.agentApp && !isAgentLogin(agentLogin, project.agentLogin)) {
        if (project.agentLogin === undefined)
          add(
            name,
            "warn",
            t(
              `agent（${agentLogin}）和宿主机（${hostLogin}）不是同一个账号，但没配 agentLogin：agent 打的 sandcastle:trusted 标签、开的议题、写的 /sandcastle 仍按有写权限算可信`,
              `The agent (${agentLogin}) and the host (${hostLogin}) are different accounts, but agentLogin isn't configured: the agent's sandcastle:trusted labels, tickets and /sandcastle comments still count as write-access trusted`,
            ),
            t(
              `在 sandcastle.config.ts 里配 agentLogin: "${agentLogin}"，否则 agent 打的 trusted 标签、开的议题按有写权限算可信`,
              `Set agentLogin: "${agentLogin}" in sandcastle.config.ts, otherwise the agent's trusted labels and tickets count as write-access trusted`,
            ),
          );
        else
          add(
            name,
            "warn",
            t(
              `agentLogin 配的是 ${project.agentLogin}，token 查到的登录名是 ${agentLogin}：agent 的身份没被认出来，打的 trusted 标签、开的议题按有写权限算可信`,
              `agentLogin is set to ${project.agentLogin} but the token's login is ${agentLogin}: the agent isn't recognized, so its trusted labels and tickets count as write-access trusted`,
            ),
            t(`把 sandcastle.config.ts 的 agentLogin 改成 "${agentLogin}"`, `Change agentLogin to "${agentLogin}" in sandcastle.config.ts`),
          );
      }
      else add(name, "ok", t(`agent ${agentLogin}，宿主机 ${hostLogin}，不是同一个账号`, `agent ${agentLogin}, host ${hostLogin}: different accounts`));
    }
    if (reachable) {
      try {
        const existing = new Set(forge.listLabels());
        const missing = (Object.keys(project.labels) as (keyof Labels)[]).filter((k) => !existing.has(project.labels[k]));
        const names = (keys: (keyof Labels)[]) => keys.map((k) => project.labels[k]).join(t("、", ", "));
        const required = missing.filter((k) => !AUTO_LABELS.includes(k));
        const auto = names(missing.filter((k) => AUTO_LABELS.includes(k)));
        const later = missing.length > required.length ? t(`；${auto} 用到时自动建`, `; ${auto} are created when first needed`) : "";
        const L = t("标签", "Labels");
        if (!missing.length) add(L, "ok", t(`${Object.keys(project.labels).length} 个都在`, `all ${Object.keys(project.labels).length} present`));
        else if (opts.fix) {
          for (const k of missing) {
            const [color, zh, en] = LABEL_META[k];
            forge.ensureLabel(project.labels[k], color, project.language === "en" ? en : zh);
          }
          add(L, "ok", t(`补建了 ${names(missing)}`, `created ${names(missing)}`));
        } else if (required.length) {
          add(
            L,
            "fail",
            t(`缺 ${names(required)}：给议题打标签会失败${later}`, `Missing ${names(required)}: labelling tickets will fail${later}`),
            t("sandpipe doctor --fix 补建", "sandpipe doctor --fix creates them"),
          );
        } else add(L, "ok", t(`都在${later}`, `present${later}`));
      } catch (e) {
        add(t("标签", "Labels"), "fail", errText(e));
      }
    }

    // ---- Blocked by ---- / Blocked by
    // 只警告：open 的 Sandcastle 议题在 ## Blocked by 里引用了本仓库不存在的议题，调度会把它打成 stuck，接入时就提示。单个 blocker 查询出错（不是 missing）记成 open，即跳过它。名字是议题里的节名，中英相同。
    // Warn only: an open Sandcastle ticket whose ## Blocked by references a ticket that doesn't exist in this repo gets marked stuck by the scheduler, so flag it at onboarding. A blocker whose lookup errors (other than missing) counts as open, i.e. is skipped. The name is the ticket's section name, the same in both languages.
    if (reachable) {
      const name = "Blocked by";
      try {
        const issues = forge.listOpenIssues([project.labels.picked]);
        const states = new Map<number, IssueState>();
        const stateOf = (m: number) => {
          if (!states.has(m)) {
            try {
              states.set(m, forge.issueState(String(m)));
            } catch {
              states.set(m, "open");
            }
          }
          return states.get(m);
        };
        const bad = issues.flatMap((i) => blockersOf(i.body).filter((m) => stateOf(m) === "missing").map((m) => `#${i.number} → #${m}`));
        if (!issues.length) add(name, "ok", t(`没有带 ${project.labels.picked} 标签的 open 议题`, `No open tickets labelled ${project.labels.picked}`));
        else if (!bad.length) add(name, "ok", t(`查了 ${issues.length} 个议题，引用都存在`, `checked ${issues.length} ticket(s), all references exist`));
        else
          add(
            name,
            "warn",
            t(`引用了不存在的议题：${bad.join("、")}`, `References to tickets that don't exist: ${bad.join(", ")}`),
            t("改正议题里的 ## Blocked by，或删掉这一行", "Fix the ticket's ## Blocked by, or remove the line"),
          );
      } catch (e) {
        add(name, "warn", errText(e));
      }
    }

    // ---- main 兜底测试 ---- / Main fallback test
    // 只警告：开着的 main-broken 议题表示 main 上的兜底完整测试失败，期间其他议题做完只留 PR、不自动合并（ADR 0007）；修复议题由流水线排最前，不妨碍启动。
    // Warn only: an open main-broken ticket means the fallback full test run on main failed; while one is open, other tickets only get PRs and aren't merged automatically (ADR 0007). The pipeline schedules the fix ticket first, so this doesn't block startup.
    if (reachable) {
      const name = t("main 兜底测试", "Main fallback test");
      try {
        const broken = forge.listOpenIssues([project.labels.mainBroken]);
        if (broken.length) {
          const nums = broken.map((i) => `#${i.number}`).join(t("、", ", "));
          add(
            name,
            "warn",
            t(`开着的 main-broken 议题：${nums}`, `Open main-broken ticket(s): ${nums}`),
            t("先修好这些议题；期间其他议题做完只开 PR、不自动合并", "Fix these tickets first; until then other tickets only get PRs and aren't merged automatically"),
          );
        } else add(name, "ok", t("没有开着的 main-broken 议题", "No open main-broken tickets"));
      } catch (e) {
        add(name, "warn", errText(e));
      }
    }

    // ---- 其他控制进程 ---- / Other controllers
    // 多人分议题（#370、ADR 0014）：开着的 Sandcastle 议题上有别的机器的有效认领时提醒——那些议题正被范围重叠的机器做，
    // 本机开工前会自己放弃（main.ts 的 claimTicket），这里只是让 doctor 一眼看得见。口径与控制进程完全一致：
    // 评论先经可信作者过滤（ADR 0006，agent 身份写的不算），认领者按本机的主机名 + 仓库路径算，TTL 同 claimTtlMs。
    // 只警告、不挡运行；doctor 只读，不发评论、不加减标签。
    // Other controllers (#370, ADR 0014): warn when an open Sandcastle ticket carries another machine's live claim —
    // machines with overlapping scopes are working on those tickets, and this machine gives them up on its own before
    // starting (claimTicket in main.ts); this check only makes that visible to doctor. The judgement is exactly the
    // controller's: comments pass the trusted-author filter first (ADR 0006; a claim by the agent identity never counts),
    // the claimant is this machine's hostname + repo path, and the TTL is the same claimTtlMs. Warn only, never blocking;
    // doctor is read-only — no comments, no label changes.
    if (reachable) {
      const name = t("其他控制进程", "Other controllers");
      try {
        const isTrustedComment = createTrust({ permission: (l) => forge.repoPermission(l), trustedAuthors: project.trustedAuthors, agentLogin: project.agentLogin });
        const me = claimant(hostname(), resolve(cwd));
        const ttlMs = claimTtlMs(project.runPolicy.timeouts?.ticketS);
        const taken = forge
          .listOpenIssues([project.labels.picked])
          .flatMap((issue) => {
            const bodies = forge.issueComments(String(issue.number)).filter((c) => isTrustedComment(c.author)).map((c) => c.body);
            const decision = claimDecision(bodies, me, Date.now(), ttlMs);
            return decision.kind === "taken" ? [t(`#${issue.number}（${decision.by}）`, `#${issue.number} (${decision.by})`)] : [];
          });
        if (taken.length)
          add(
            name,
            "warn",
            t(`其他机器认领中的议题：${taken.join(t("、", ", "))}`, `Tickets claimed by other machines: ${taken.join(t("、", ", "))}`),
            t(
              "那些议题开工前会自动让给认领的机器；要与它们并行，调整各自的 SANDCASTLE_SCOPE 不重叠",
              "Those tickets are yielded to the claiming machines before starting; to work in parallel, adjust the scopes so they don't overlap",
            ),
          );
        else add(name, "ok", t("没有其他机器认领中的议题", "No tickets claimed by other machines"));
      } catch (e) {
        add(name, "warn", errText(e));
      }
    }

    const ref = `refs/heads/${project.baseBranch}`;
    const remote = run("git", ["-C", cwd, "ls-remote", "--exit-code", project.remote, ref]);
    if (remote.ok) add(t("远端分支", "Remote branch"), "ok", `${project.remote}/${project.baseBranch}`);
    else
      add(
        t("远端分支", "Remote branch"),
        "fail",
        t(`${project.remote} 上没有 ${project.baseBranch}：`, `${project.baseBranch} doesn't exist on ${project.remote}: `) + firstLine(remote.out),
        t("检查配置里的 remote / baseBranch", "Check remote / baseBranch in the config"),
      );
  }

  // ---- 沙箱镜像 ---- / Sandbox image
  if (project?.customSandbox) {
    add(t("沙箱镜像", "Sandbox image"), "ok", t("配置里自定义了 sandbox，不查 podman", "the config sets its own sandbox; podman not checked"));
  } else if (project) {
    const image = defaultImageName(cwd);
    const containerfile = findContainerfile(cwd, dir);
    // 手动命令与 --fix 跑的同一条（带内容哈希 label，供后续判断镜像是否过期），路径换成相对仓库根的写法。
    // The manual command is the same one --fix runs (with the content hash label, to later tell whether the image is stale), paths made relative to the repo root.
    const buildCommand = containerfile
      ? ["podman", ...buildImageArgs(image, containerfile).map((a) => (isAbsolute(a) ? rel(a) : a))].join(" ")
      : t("先跑 onboard 生成 Containerfile", "Run onboard first to generate the Containerfile");
    const info = run("podman", ["info", "--format", "{{.Host.Arch}}"]);
    const S = t("沙箱镜像", "Sandbox image");
    // --fix 时按当前 Containerfile 建镜像（缺失时）或重建（过期时，和补建标签一样），构建输出原样进终端；失败不吞，detail 给 stderr 前几行。没带 --fix（或没有 Containerfile）时返回 undefined，由调用方报自己的说法。
    // With --fix, build the image from the current Containerfile (when missing) or rebuild it (when stale, like creating missing labels), the build output going to the terminal as is; a failure isn't swallowed, the detail carries the first few stderr lines. Without --fix (or with no Containerfile) it returns undefined and the caller reports its own message.
    const fixBuild = (okText: string) => {
      const built = opts.fix && containerfile ? build(buildImageArgs(image, containerfile)) : undefined;
      if (built?.ok) add(S, "ok", okText);
      else if (built)
        add(
          S,
          "fail",
          t("构建失败：", "build failed: ") + built.out.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 5).join(t("；", "; ")),
          buildCommand,
        );
      return built;
    };
    if (!info.ok) add(S, "fail", t("podman 用不了：", "podman isn't usable: ") + firstLine(info.out), t("装 podman；macOS 上 podman machine start", "Install podman; on macOS, podman machine start"));
    else if (!run("podman", ["image", "exists", image]).ok) {
      if (!fixBuild(t(`建好了镜像 ${image}`, `built the image ${image}`))) add(S, "fail", t(`没有镜像 ${image}`, `No image ${image}`), buildCommand);
    } else if (containerfile && imageLabel(image, run) !== containerfileHash(containerfile)) {
      // 镜像在，但 label 记的哈希和当前 Containerfile 对不上（或没 label，老镜像）：过期了；--fix 重建，否则 warn 提示。
      // The image exists but its label's hash doesn't match the current Containerfile (or there's no label, an old image): stale; --fix rebuilds it, otherwise a warn with the hint.
      if (!fixBuild(t(`重建了镜像 ${image}`, `rebuilt the image ${image}`)))
        add(S, "warn", t("Containerfile 改过，镜像过期", "The Containerfile changed; the image is stale"), t("sandpipe doctor --fix 重建", "sandpipe doctor --fix rebuilds it"));
    } else add(S, "ok", t(`${image}（改了 Containerfile 要重建：${buildCommand}）`, `${image} (rebuild after changing the Containerfile: ${buildCommand})`));
  }

  // ---- 门槛依赖的服务 ---- / Gate services
  // 每个声明的服务一行；地址是宿主机上的（sandpipe run 启动时也这样连）。 / One line per declared service; the address is the host's (sandpipe run connects the same way at startup).
  const probe = opts.probe ?? probeTcp;
  for (const s of project?.gate.services ?? []) {
    const addr = `${s.host}:${s.port}`;
    const error = await probe(s.host, s.port);
    const name = t(`门槛服务 ${s.name}`, `Gate service ${s.name}`);
    if (error === null) add(name, "ok", addr);
    else
      add(
        name,
        "fail",
        t(`${addr} 连不上：${error}`, `${addr} is unreachable: ${error}`),
        t("先把服务起来（sandpipe run 启动时也会检查）；地址不对就改配置里的 gate.services", "Start the service first (sandpipe run checks it at startup too); if the address is wrong, fix gate.services in the config"),
      );
  }

  // ---- 磁盘 ---- / Disk
  // 没给 statfs 就整节跳过（同 notifyFetch 的做法）：已有的 doctor 用例不碰真实磁盘，CI 上的剩余空间不确定。
  // The whole section is skipped without a statfs (like notifyFetch): existing doctor cases don't touch the real disk, and free space on CI isn't deterministic.
  if (opts.statfs) {
    const statfs = opts.statfs;
    const minFreeGb = project?.preflight.minFreeGb ?? DEFAULT_MIN_FREE_GB;
    const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
    const diskRow = (name: string, path: string, unmeasurableFix?: string, via: Statfs = statfs) => {
      const r = diskProblems([path], minFreeGb * 1024 ** 3, via)[0]!;
      if (r.status === "enough") add(name, "ok", t(`剩余 ${gb(r.freeBytes)} GB`, `${gb(r.freeBytes)} GB free`));
      else if (r.status === "low")
        add(
          name,
          "fail",
          t(`剩余 ${gb(r.freeBytes)} GB，少于阈值 ${minFreeGb} GB`, `${gb(r.freeBytes)} GB free, below the ${minFreeGb} GB threshold`),
          t("腾出空间：podman image prune、podman system prune、git worktree prune", "Free up space: podman image prune, podman system prune, git worktree prune"),
        );
      else add(name, "warn", t(`量不到：${r.error}`, `couldn't measure: ${r.error}`), unmeasurableFix);
    };
    diskRow(t("磁盘（工作目录）", "Disk (working dir)"), cwd);
    // 自定义了 sandbox 就没有 podman 的容器存储可量（同上面「沙箱镜像」一节的判断）
    // A custom sandbox means there's no podman container storage to measure (same judgement as the Sandbox image section above)
    if (!project?.customSandbox) {
      const name = t("磁盘（容器存储）", "Disk (container storage)");
      const store = containerStorePath(run);
      if (store === null) add(name, "warn", t("取不到容器存储路径（podman info 失败）", "couldn't get the container storage path (podman info failed)"));
      else
        diskRow(
          name,
          store,
          t("macOS 的 podman machine 下 GraphRoot 在虚拟机里：podman machine ssh df -h 查看", "under macOS's podman machine the GraphRoot is inside the VM: check with podman machine ssh df -h"),
          // macOS 下宿主机量不到就进 podman machine 里量（#381）。 / On macOS, measure inside the podman machine when the host can't (#381).
          machineAwareStatfs(run, statfs),
        );
    }
  }

  // ---- 机器资源 ---- / Machine resources
  // 估算的常量（#472）：每个并行槽 2 CPU、4 GiB，槽数 = maxParallel + 1（门槛单独排队、同时只跑一个，见 src/main.ts 的调度），另留 1 CPU、2 GiB 给控制进程和虚拟机本身。
  // 这组数按 S2 的现象估的保守值（12 CPU / 24 GiB 同时跑约 6 个沙箱和服务容器就打满），#475 会按宿主机实测校准；配了 runPolicy.resources 时每槽的量按它算。
  // macOS 上 podman info 量的是 Podman 虚拟机（建议就按虚拟机配），Linux 上量的是宿主机。
  // Estimate constants (#472): 2 CPUs and 4 GiB per parallel slot, slots = maxParallel + 1 (the gate queues on its own and runs one at a time; see the scheduling in src/main.ts), plus 1 CPU and 2 GiB reserved for the control process and the VM itself.
  // These are conservative numbers estimated from what S2 saw (12 CPUs / 24 GiB maxed out with about 6 sandboxes and service containers); #475 will calibrate them against measurements. With runPolicy.resources set, the per-slot amounts come from it.
  // On macOS podman info measures the Podman VM (size it accordingly); on Linux, the host.
  const SLOT_CPUS = 2;
  const SLOT_MEM_MB = 4096;
  const RESERVED_CPUS = 1;
  const RESERVED_MEM_GIB = 2;
  // 自定义了 sandbox 的项目沙箱不在本机（daytona 等），本机 CPU / 内存说明不了什么（同「沙箱镜像」「磁盘」的判断）。
  // With a custom sandbox the sandboxes aren't on this machine (daytona etc.), so local CPU / memory say nothing (same judgement as Sandbox image and Disk).
  if (project && !project.customSandbox) {
    const info = run("podman", ["info", "--format", "{{.Host.CPUs}} {{.Host.MemTotal}}"]);
    const nums = info.ok ? info.out.trim().split(/\s+/) : [];
    const hostCpus = Number(nums[0]);
    const hostMemGiB = Number(nums[1]) / 1024 ** 3; // MemTotal 是字节 / MemTotal is in bytes
    // 解析不出两个正数（podman 没装好、输出格式变了）就整节不出行：「沙箱镜像」一行已经报过 podman 的问题，这里不再重复。
    // Without two positive numbers (podman broken or its output format changed) the whole section stays silent: the Sandbox image row already reports podman problems.
    if (hostCpus > 0 && hostMemGiB > 0) {
      const perSlotCpus = project.runPolicy.resources?.cpus ?? SLOT_CPUS;
      const perSlotMemGiB = (project.runPolicy.resources?.memoryMb ?? SLOT_MEM_MB) / 1024;
      // 机器能塞下的槽数，再少留一个空位当余量（估算本身是粗的），但至少建议 1。
      // How many slots the machine fits, minus one slot of headroom (the estimate is rough), never suggesting below 1.
      const byCpu = Math.floor((hostCpus - RESERVED_CPUS) / perSlotCpus);
      const byMem = Math.floor((hostMemGiB - RESERVED_MEM_GIB) / perSlotMemGiB);
      const suggested = Math.max(1, Math.min(byCpu, byMem) - 1);
      const name = t("机器资源", "Machine resources");
      const giB = hostMemGiB.toFixed(1);
      if (project.maxParallel <= suggested)
        add(
          name,
          "ok",
          t(
            `${hostCpus} CPU、${giB} GiB 内存，够 maxParallel ${project.maxParallel}（估算，建议 ≤ ${suggested}）`,
            `${hostCpus} CPUs, ${giB} GiB memory: enough for maxParallel ${project.maxParallel} (estimated; suggested ≤ ${suggested})`,
          ),
        );
      else {
        let short: string;
        if (byCpu < byMem) short = t("CPU 不够", "not enough CPU");
        else if (byMem < byCpu) short = t("内存不够", "not enough memory");
        else short = t("CPU 和内存都不够", "not enough CPU or memory");
        add(
          name,
          "warn",
          t(
            `${hostCpus} CPU、${giB} GiB 内存按每槽 ${perSlotCpus} CPU / ${perSlotMemGiB} GiB（估算）不够 maxParallel ${project.maxParallel}：${short}`,
            `${hostCpus} CPUs, ${giB} GiB memory at ${perSlotCpus} CPUs / ${perSlotMemGiB} GiB per slot (estimated) isn't enough for maxParallel ${project.maxParallel}: ${short}`,
          ),
          t(
            `把 maxParallel 降到 ${suggested}；同一台机器上的其他控制进程和项目要算进总数`,
            `Lower maxParallel to ${suggested}; other controllers and projects on the same machine count toward the total`,
          ),
        );
      }
    }
  }

  // ---- 上下文预算 hook ---- / Context budget hook
  const settingsPath = join(cwd, ".claude/settings.json");
  const registered = existsSync(settingsPath) && readFileSync(settingsPath, "utf8").includes(HOOK_FILE);
  const present = existsSync(join(cwd, ".claude/hooks", HOOK_FILE));
  if (registered && present) add(t("上下文 hook", "Context hook"), "ok", `.claude/hooks/${HOOK_FILE}`);
  else
    add(
      t("上下文 hook", "Context hook"),
      "warn",
      t(
        `${present ? "" : "没有 hook 文件；"}${registered ? "" : "settings.json 里没登记；"}会话到预算时不会提醒收尾`,
        `${present ? "" : "no hook file; "}${registered ? "" : "not registered in settings.json; "}sessions won't be told to wrap up at the budget`,
      ),
      t("跑 onboard 补上（不覆盖已有文件）", "Run onboard to add it (existing files aren't overwritten)"),
    );

  // ---- .gitignore ----
  const ignorePath = join(cwd, ".gitignore");
  if (mergeGitignore(existsSync(ignorePath) ? readFileSync(ignorePath, "utf8") : "") === undefined)
    add(".gitignore", "ok", t("流水线的工作目录和文件都已忽略", "the pipeline's working directories and files are ignored"));
  else
    add(
      ".gitignore",
      "warn",
      t(
        "缺 .browser-check/ 等工作目录或文件：implementer 的 git add -A 会把截图和验收说明提交进去",
        "Missing .browser-check/ and other working directories or files: the implementer's git add -A would commit screenshots and acceptance notes",
      ),
      t("跑 onboard 补上", "Run onboard to add them"),
    );

  // ---- 编辑器类型：.sandcastle/tsconfig.json 指向这份工具的声明文件，且不提交 ----
  // Editor types: .sandcastle/tsconfig.json points at this tool's declarations and isn't committed
  const read = (f: string) => (existsSync(join(cwd, f)) ? readFileSync(join(cwd, f), "utf8") : "");
  const typesIssues = [
    read(".sandcastle/tsconfig.json") !== typesTsconfig() && t("tsconfig.json 缺失或指向别的版本", "tsconfig.json is missing or points at another version"),
    mergeSandcastleIgnore(read(".sandcastle/.gitignore")) !== undefined && t(".sandcastle/.gitignore 缺条目", ".sandcastle/.gitignore is missing entries"),
  ].filter(Boolean);
  const E = t("编辑器类型", "Editor types");
  if (!typesIssues.length) add(E, "ok", t(".sandcastle/tsconfig.json 指向当前版本的声明文件", ".sandcastle/tsconfig.json points at the current version's declarations"));
  else add(E, "warn", typesIssues.join(t("；", "; ")) + t('：编辑器里 import "sandpipe" 没有类型', ': import "sandpipe" has no types in the editor'), "sandpipe update");

  // ---- .claude/ 里本工具的文件是否是当前版本 ---- / Whether this tool's files in .claude/ are the current version
  const stale = Object.entries(CLAUDE_FILES)
    .filter(([file, src]) => {
      const path = join(cwd, file);
      return !existsSync(path) || readFileSync(path, "utf8") !== toolFile(src);
    })
    .map(([file]) => file);
  const C = t("Claude 文件", "Claude files");
  if (!stale.length) add(C, "ok", t("hook、子代理、skills 都是当前版本", "hook, subagent and skills are current"));
  else add(C, "warn", t("和当前版本不一致或缺失：", "Outdated or missing: ") + stale.join(t("、", ", ")), "sandpipe update");
  // 全局 skill 盖过项目里的同名 skill：装过的话它也得是当前版本
  // The global skill shadows the project's copy: if installed, it must be current too
  // 按 env.HOME 找（测试传的 env 没有 HOME，就不看本机的 ~/.claude）
  // Located via env.HOME (tests pass an env without HOME, so the machine's ~/.claude is not read)
  const claudeDir = env.HOME ? join(env.HOME, ".claude") : undefined;
  const staleGlobal = claudeDir && hasGlobalSkill(claudeDir) ? staleGlobalSkillFiles(claudeDir) : [];
  if (staleGlobal.length) add(C, "warn", t("全局 skill 不是当前版本（会盖过项目里的）：", "Global skill is outdated (it shadows the project's copy): ") + staleGlobal.join(t("、", ", ")), "sandpipe update");

  // ---- 沙箱里的 worktree 从远端基础分支建：hook、.gitignore 要已经推上去才生效 ----
  // The sandbox worktree is created from the remote base branch: the hook and .gitignore only apply once pushed
  if (project) {
    const base = `${project.remote}/${project.baseBranch}`;
    const needed = [".claude/settings.json", `.claude/hooks/${HOOK_FILE}`, ".gitignore"].filter((f) => existsSync(join(cwd, f)));
    const unpushed = needed.filter((f) => {
      const r = run("git", ["-C", cwd, "show", `${base}:${f}`]);
      return !r.ok || r.out.trim() !== readFileSync(join(cwd, f), "utf8").trim();
    });
    const P = t("已推送", "Pushed");
    if (!unpushed.length) add(P, "ok", t(`沙箱用到的 .claude/、.gitignore 和 ${base} 一致`, `.claude/ and .gitignore used by the sandbox match ${base}`));
    else
      add(
        P,
        "warn",
        t(
          `${unpushed.join("、")} 和 ${base} 不一致（按本地的远端分支比较）：沙箱从 ${base} 建分支，上下文 hook 和忽略规则在沙箱里不生效`,
          `${unpushed.join(", ")} differ from ${base} (compared with the local remote-tracking branch): the sandbox branches from ${base}, so the context hook and ignore rules won't apply there`,
        ),
        t("提交并推送 .claude/、.gitignore（.sandcastle/ 里除 .env、logs 外也建议提交）", "Commit and push .claude/ and .gitignore (committing .sandcastle/ apart from .env and logs is recommended too)"),
      );
  }

  // ---- 版本 ---- / Version
  if (opts.latest) {
    const latest = await opts.latest();
    const V = t("版本", "Version");
    if (!latest) add(V, "warn", t(`${VERSION}；查不到最新版本（网络或还没发版）`, `${VERSION}; couldn't look up the latest version (network, or not released yet)`));
    else if (newer(latest, VERSION)) add(V, "warn", t(`${VERSION}，最新是 ${latest}`, `${VERSION}, latest is ${latest}`), t("sandpipe upgrade，然后 sandpipe update", "sandpipe upgrade, then sandpipe update"));
    else add(V, "ok", t(`${VERSION} 是最新`, `${VERSION} is the latest`));
  }

  return checks;
}

/** models.ts 按 configDir 读 models.json 与 .env（SANDCASTLE_PROJECT_DIR，默认 `<cwd>/.sandcastle/`），cwd 只用于解析相对路径与旧路径回退。 / models.ts reads models.json and .env via configDir (SANDCASTLE_PROJECT_DIR, default `<cwd>/.sandcastle/`); cwd only resolves relative paths and the old-path fallback. */
function withCwd<T>(cwd: string, fn: () => T): T {
  const before = process.cwd();
  if (resolve(before) === resolve(cwd)) return fn();
  process.chdir(cwd);
  try {
    return fn();
  } finally {
    process.chdir(before);
  }
}

const MARK: Record<Level, string> = { ok: "✓", warn: "⚠", fail: "✗" };

export function formatChecks(checks: Check[]): string {
  return checks
    // fix 有就打：#413 起个别 ok 的行也带 fix（网络一行给改 internal 的下一步），不再按 level 收掉
    // Print the fix whenever present: since #413 a few ok rows carry one too (the network row's switch-to-internal step), no longer folded away by level
    .flatMap((c) => [`${MARK[c.level]} ${c.name}${t("：", ": ")}${c.detail}`, ...(c.fix ? [`    → ${c.fix}`] : [])])
    .join("\n");
}

export async function doctor(argv: string[]) {
  const checks = await diagnose({ agentFetch: fetch, fix: argv.includes("--fix"), latest: () => latestVersion(), notifyFetch: fetch, notifyTest: argv.includes("--notify-test"), statfs: statfsSync });
  console.log(formatChecks(checks));
  const failed = checks.filter((c) => c.level === "fail").length;
  const warned = checks.filter((c) => c.level === "warn").length;
  console.log(
    failed
      ? t(`\n${failed} 项不通过${warned ? `，${warned} 项警告` : ""}。`, `\n${failed} failed${warned ? `, ${warned} warning(s)` : ""}.`)
      : t(`\n可以跑了${warned ? `（${warned} 项警告）` : ""}。`, `\nReady to run${warned ? ` (${warned} warning(s))` : ""}.`),
  );
  if (failed) process.exitCode = 1;
}
