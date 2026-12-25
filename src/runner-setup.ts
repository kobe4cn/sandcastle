// runner setup 命令（#1098，#995 拆出）：只在 GitLab 项目上可用，围绕 Podman 在跑控制器的机器上起常驻
// gitlab-runner 容器、用 glab 建项目级 Runner 并非交互注册（docker executor 指向 Podman socket）。决定见 #995
// 「决定」一节：macOS 上容器跑在 podman machine 虚拟机里、挂虚拟机内的 socket（inspect 的 Rootful 选
// /run/podman/podman.sock 或 /run/user/<uid>/podman/podman.sock，uid 用 podman machine ssh id -u 现取）；Linux 上
// systemctl --user enable --now podman.socket 加 loginctl enable-linger（rootless），socket 用 $XDG_RUNTIME_DIR。
// 只建 runner_type=project_type、不开 privileged、标签 sandpipe；令牌只写进容器内 config.toml（600，chmod 在容器里
// 做），注册时经 podman exec 的 env 参数传（`-e CI_SERVER_TOKEN` 只写名字、值从 podman 进程环境取，不进 argv——
// execFileSync 的错误信息带完整命令行）。幂等：确认之前先查带 sandpipe 标签且 online 的项目级 Runner，有就只报
// 状态；没在线但同名容器的 config.toml 已有注册记录（上次轮询超时、容器停了）就复用、只 start / verify / 等在线，
// 不再建新 Runner。确认门槛卡在全部只读检查之后、一切系统改动之前；非 TTY 又没给 --yes 拒绝执行（fail-closed，ADR 0002）。
// 外部命令一律参数数组，glab / podman 的返回解析失败或形状不对时明确报错退出（不新增 fail-open）。
// The runner setup command (#1098, split from #995): GitLab projects only — starts a persistent gitlab-runner
// container with Podman on the controller's machine, creates a project-level runner with glab and registers it
// non-interactively (docker executor pointed at the Podman socket). The decisions live in #995: on macOS the
// container runs inside the podman machine VM, mounting the VM's socket (inspect's Rootful picks
// /run/podman/podman.sock or /run/user/<uid>/podman/podman.sock, the uid fetched live via podman machine ssh id -u);
// on Linux systemctl --user enable --now podman.socket plus loginctl enable-linger (rootless), socket from
// $XDG_RUNTIME_DIR. Only runner_type=project_type, never privileged, tag sandpipe; the token only lands in the
// in-container config.toml (600, chmoded inside the container), and travels through podman exec's env parameter at
// registration (`-e CI_SERVER_TOKEN` names the variable, the value comes from the podman process's environment,
// never argv — execFileSync errors carry the full command line). Idempotent: before confirmation, project-level
// runners tagged sandpipe that are online are looked up first and only reported. The confirmation gate sits after
// every read-only check and before any system change; a non-TTY run without --yes refuses (fail-closed, ADR 0002).
// External commands all use argument arrays, and glab / podman returns that fail to parse or carry unexpected shapes
// error out clearly (no new fail-open).
import { createInterface } from "node:readline/promises";
import { loadProject, type Project } from "./profile.ts";
import { redactKnown, registerSecret } from "./redact.ts";
import { sh, trySh, type TryResult } from "./shell.ts";
import { t } from "./term.ts";

/** 常驻容器名（同名容器已存在时复用）。 / The persistent container's name (an existing one is reused). */
const CONTAINER = "sandpipe-gitlab-runner";
/** 配置持久化的命名卷：挂进容器的 /etc/gitlab-runner，macOS 上不依赖宿主机共享目录。 / The named volume persisting the config, mounted at /etc/gitlab-runner in the container; on macOS it never relies on a host shared directory. */
const VOLUME = "sandpipe-gitlab-runner-config";
const IMAGE = "docker.io/gitlab/gitlab-runner:latest";
/** Runner 标签与幂等判定的锚点。 / The runner tag, also the anchor of the idempotency check. */
const TAG = "sandpipe";
const CONFIG_TOML = "/etc/gitlab-runner/config.toml";
/** 注册后等 Runner 在线的轮询：verify 已过，GitLab 侧状态很快跟上；超时按失败处理，不当作成功。 / How long to poll for the runner coming online after registration: verify has passed, GitLab's status catches up quickly; a timeout fails instead of passing. */
const ONLINE_POLLS = 10;
const ONLINE_POLL_MS = 1000;
/** 失败路径的错误里可能带着令牌（glab / gitlab-runner 的原文输出），先按这个形状抠出来登记再脱敏。 / A failure path's error can carry the token (glab / gitlab-runner raw output); matches of this shape are registered first so redaction masks them. */
const GLRT_RE = /glrt-[A-Za-z0-9_-]+/g;

/** 外部命令执行器：失败抛错（照 shell.ts 的 sh）。 / An external command runner: throws on failure (like shell.ts's sh). */
export type Exec = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => string;
/** 同 exec 但失败不抛（照 shell.ts 的 trySh）。 / Like exec but returns instead of throwing (like shell.ts's trySh). */
export type TryExec = (cmd: string, args: string[]) => TryResult;

/** setupRunner 的可注入依赖：测试全部换假件，默认接宿主机真实命令。 / setupRunner's injectable deps: tests swap in fakes, the defaults run the host's real commands. */
export type RunnerSetupDeps = {
  exec: Exec;
  tryExec: TryExec;
  /** 宿主平台，只认 darwin / linux。 / The host platform; only darwin / linux are handled. */
  platform: string;
  /** 进程环境，只读 XDG_RUNTIME_DIR，注册时叠上 CI_SERVER_TOKEN。 / The process env: read for XDG_RUNTIME_DIR, extended with CI_SERVER_TOKEN at registration. */
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  confirm: (message: string) => Promise<boolean>;
  /** 进度输出（默认过 redactKnown 再打）。 / Progress output (redactKnown applied by the default). */
  log: (msg: string) => void;
  loadProject: () => Promise<Project>;
  sleep: (ms: number) => Promise<void>;
};

/**
 * 默认确认：readline 在终端问「确认继续？[y/N]」，只认 y / yes（不分大小写）；输入结束（Ctrl+D）或出错按未确认，
 * 非交互终端直接未确认（门槛那边还有自己的拒绝文案）。
 * The default confirmation: readline asks "Continue? [y/N]" on the terminal, accepting only y / yes (case
 * insensitive); input ending (Ctrl+D) or an error counts as not confirmed, and so does a non-interactive terminal
 * (the gate itself carries the refusal copy).
 */
async function confirmOnStdin(message: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const raw = await rl.question(message).catch(() => undefined);
    return raw !== undefined && /^y(es)?$/i.test(raw.trim());
  } finally {
    rl.close();
  }
}

const defaultDeps = (): RunnerSetupDeps => ({
  exec: (cmd, args, env) => sh(cmd, args, undefined, env),
  tryExec: (cmd, args) => trySh(cmd, args),
  platform: process.platform,
  env: process.env,
  isTTY: process.stdin.isTTY === true,
  confirm: confirmOnStdin,
  log: (msg) => console.log(redactKnown(msg)),
  loadProject,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/** 错误的文字：Error 只取 message，不带「Error: 」前缀。 / An error's text: just an Error's message, without the "Error: " prefix. */
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** id 字段的文字：数字转字符串、字符串原样，别的算空（调用方再校验纯数字）。 / An id field's text: numbers stringified, strings as-is, anything else empty (callers check for digits). */
function idText(v: unknown): string {
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return v;
  return "";
}
/** 单行截断：多行输出压成一行再截。 / One-line truncation: multi-line output flattened then cut. */
const oneLine = (s: string, n = 200) => s.replace(/\s+/g, " ").trim().slice(0, n);

/**
 * `sandpipe runner setup [--yes]`：二级子命令只认 setup，别的参数报用法、退出码 1（照 limits-cmd）。
 * 流程的报错统一在这层收口：脱敏后打一行 ✗ 并置退出码 1。
 * `sandpipe runner setup [--yes]`: the only second-level subcommand is setup; anything else prints the usage with
 * exit code 1 (like limits-cmd). Flow errors are all caught at this level: redacted, printed as one ✗ line, exit 1.
 */
export async function runner(args: readonly string[], deps?: Partial<RunnerSetupDeps>): Promise<void> {
  const [sub, ...rest] = args;
  const usage = t(`用法：sandpipe runner setup [--yes]`, `usage: sandpipe runner setup [--yes]`);
  if (sub !== "setup" || rest.some((a) => a !== "--yes")) {
    console.error(`${t("不认识的参数：", "Unknown arguments: ")}${args.join(" ")}（${usage}）`);
    process.exitCode = 1;
    return;
  }
  try {
    await setupRunner({ yes: rest.includes("--yes") }, { ...defaultDeps(), ...deps });
  } catch (e) {
    console.error(`✗ ${redactKnown(errText(e))}`);
    process.exitCode = 1;
  }
}

/** 建好并注册完的项目信息。 / The project info, fetched and validated. */
type GitLabProject = { id: string; path: string; instanceUrl: string };
/** 幂等查询命中的在线 Runner。 / The online runner an idempotency lookup hit. */
type OnlineRunner = { id: string; description: string };

/**
 * runner setup 的完整流程，依赖可注入：判 GitLab → 拿项目（校验 id / path / web_url）→ 幂等查在线 Runner →
 * 前置只读检查（podman info、macOS 的 machine inspect 与虚拟机内 socket 文件 / Linux 的 socket 路径）→ 容器状态与注册记录（只读）→
 * 确认（--yes 跳过、非 TTY 拒绝）→ Linux 起 rootless socket 并核对 socket 文件 → 起 / 复用容器 → 没注册过才 glab 建 Runner（令牌先登记脱敏）
 * 并非交互注册 → chmod 600 →
 * verify → 轮询在线。任何一步失败即抛错退出，不做半截的补救。
 * The full runner setup flow with injectable deps: GitLab check → project fetch (id / path / web_url validated) →
 * idempotent online-runner lookup → read-only preflight (podman info, macOS machine inspect plus the VM socket file / Linux socket path) →
 * container state and registration record (read-only) → confirmation (--yes skips, non-TTY refuses) → Linux rootless socket, its
 * file checked → start or reuse the container → only when not yet registered, glab creates the runner (the token registered for redaction first) → non-interactive registration → chmod 600 → verify →
 * poll for online. Any failing step throws and the flow exits; no partial recovery.
 */
export async function setupRunner(opts: { yes: boolean }, deps: RunnerSetupDeps = defaultDeps()): Promise<void> {
  const project = await deps.loadProject();
  if (project.forge.name !== "gitlab") {
    throw new Error(
      t(
        `sandpipe runner setup 只适用于 GitLab 项目（当前项目的托管平台是 ${project.forge.name}）。`,
        `sandpipe runner setup only applies to GitLab projects (this project's forge is ${project.forge.name}).`,
      ),
    );
  }

  const proj = fetchProject(deps);
  const online = findOnlineRunner(deps);
  if (online !== undefined) {
    deps.log(
      t(
        `Runner 已在线，什么都不用做：#${online.id}${online.description === "" ? "" : `（${online.description}）`}（${proj.path}，标签 ${TAG}）。`,
        `The runner is already online; nothing to do: #${online.id}${online.description === "" ? "" : ` (${online.description})`} (${proj.path}, tag ${TAG}).`,
      ),
    );
    return;
  }

  const socket = resolveSocket(deps);
  // 幂等的第二层（只读、确认之前）：上次已建好并注册、只是还没在线（轮询超时、容器停了）时，容器里 config.toml
  // 已有注册记录，这次只拉起容器、verify、等在线，不再 POST 新 Runner、不往同一个 config.toml 里再注册一段。
  // The second idempotency layer (read-only, before confirmation): when a previous run created and registered the
  // runner but it isn't online yet (poll timeout, container stopped), config.toml already holds the registration,
  // so this run only starts the container, verifies and waits — no new POST, no second section in the same config.
  const container = inspectContainer(deps);
  const registered = container === "absent" ? false : isRegistered(deps, container);

  const actions = [
    ...(deps.platform === "linux"
      ? [t("  - systemctl --user enable --now podman.socket 和 loginctl enable-linger（rootless socket）", "  - systemctl --user enable --now podman.socket and loginctl enable-linger (rootless socket)")]
      : []),
    container === "absent"
      ? t(`  - 起常驻容器 ${CONTAINER}（--restart always，配置存命名卷 ${VOLUME}）`, `  - start the persistent container ${CONTAINER} (--restart always, config in named volume ${VOLUME})`)
      : t(`  - 复用已有容器 ${CONTAINER}（podman start）`, `  - reuse the existing container ${CONTAINER} (podman start)`),
    ...(registered
      ? [
          t(
            `  - 复用已注册的 Runner（容器内 ${CONFIG_TOML} 已有注册记录）：GitLab 上不再另建，只 verify 并等它在线`,
            `  - reuse the registered runner (the in-container ${CONFIG_TOML} already holds it): nothing new on GitLab, just verify and wait for it to come online`,
          ),
        ]
      : [
          t(`  - 在 GitLab 项目 ${proj.path} 上新建项目级 Runner（标签 ${TAG}，不开 privileged）`, `  - create a new project-level runner on the GitLab project ${proj.path} (tag ${TAG}, no privileged)`),
          t(`  - 令牌只写进容器内 ${CONFIG_TOML}（权限 600），不打印、不写日志或 .env`, `  - the token only goes into the in-container ${CONFIG_TOML} (mode 600); never printed, logged or written to .env`),
        ]),
  ].join("\n");

  if (!opts.yes) {
    if (!deps.isTTY) {
      throw new Error(
        t(
          "非交互终端不执行：本命令会起常驻容器、在 GitLab 上建 Runner 并把令牌落盘。确认无误后加 --yes 再跑。",
          "Refusing on a non-interactive terminal: this command starts a persistent container, creates a GitLab runner and stores a token on disk. Re-run with --yes once you're sure.",
        ),
      );
    }
    const ok = await deps.confirm(`${t("将要做的事：", "This command will:")}\n${actions}\n${t("确认继续？[y/N] ", "Continue? [y/N] ")}`);
    if (!ok) {
      deps.log(t("没有确认，什么都没做。", "Not confirmed; nothing was done."));
      return;
    }
  }

  if (deps.platform === "linux") {
    try {
      deps.exec("systemctl", ["--user", "enable", "--now", "podman.socket"]);
      deps.exec("loginctl", ["enable-linger"]);
    } catch (e) {
      throw new Error(
        t(
          `起 rootless Podman socket 失败（systemctl --user enable --now podman.socket、loginctl enable-linger）：${oneLine(errText(e))}`,
          `enabling the rootless Podman socket failed (systemctl --user enable --now podman.socket, loginctl enable-linger): ${oneLine(errText(e))}`,
        ),
      );
    }
    // enable 成功不等于 socket 已就位：起容器之前确认 socket 文件确实存在，否则容器挂进去的是个空路径，
    // gitlab-runner verify 只核对令牌、不碰 docker host，流程会报成功、跑任务时才失败。
    // A successful enable doesn't mean the socket is there: confirm the socket file exists before the container
    // starts, or it mounts an empty path — gitlab-runner verify only checks the token, never the docker host, so
    // the flow would report success and fail only when a job runs.
    const sock = deps.tryExec("test", ["-S", socket]);
    if (!sock.ok) {
      throw new Error(
        t(
          `Podman socket ${socket} 不存在或不是 socket（systemctl --user enable --now podman.socket 之后仍没就位）。先查 systemctl --user status podman.socket。`,
          `The Podman socket ${socket} is missing or not a socket (still absent after systemctl --user enable --now podman.socket). Check systemctl --user status podman.socket first.`,
        ),
      );
    }
  }

  // 已存在同名容器就复用：start 对在跑的容器是无害的 no-op，停了的顺势拉起。
  // An existing container is reused: start is a harmless no-op on a running one, and brings a stopped one up.
  if (container !== "absent") {
    deps.exec("podman", ["start", CONTAINER]);
    deps.log(t(`容器 ${CONTAINER} 已存在，复用（已确认在跑）。`, `Container ${CONTAINER} exists; reusing it (confirmed running).`));
  } else {
    deps.exec("podman", [
      "run", "-d", "--name", CONTAINER, "--restart", "always",
      "-v", `${VOLUME}:/etc/gitlab-runner`,
      "-v", `${socket}:/var/run/docker.sock`,
      "--security-opt", "label=disable", IMAGE,
    ]);
    deps.log(t(`容器 ${CONTAINER} 已起（${IMAGE}，挂 ${socket}）。`, `Container ${CONTAINER} started (${IMAGE}, mounting ${socket}).`));
  }

  if (registered) {
    deps.log(t(`容器内已有注册记录，复用已注册的 Runner，不新建。`, `The container already holds a registration; reusing that runner instead of creating one.`));
  } else {
    registerNewRunner(deps, proj);
  }

  // config.toml 由容器写出，chmod 也要在容器里做；做完读回来核对权限，不是 600 按失败处理。
  // The container writes config.toml, so the chmod happens inside it too; the mode is read back afterwards and
  // anything but 600 fails.
  deps.exec("podman", ["exec", CONTAINER, "chmod", "600", CONFIG_TOML]);
  const mode = deps.exec("podman", ["exec", CONTAINER, "stat", "-c", "%a", CONFIG_TOML]).trim();
  if (mode !== "600") {
    throw new Error(t(`config.toml 的权限是 ${oneLine(mode, 20)}，不是 600。`, `config.toml's mode is ${oneLine(mode, 20)}, not 600.`));
  }

  try {
    deps.exec("podman", ["exec", CONTAINER, "gitlab-runner", "verify"]);
  } catch (e) {
    throw new Error(t(`gitlab-runner verify 失败：`, `gitlab-runner verify failed: `) + oneLine(redactKnown(registerGlTokens(errText(e))), 500));
  }

  for (let i = 0; ; i++) {
    const found = findOnlineRunner(deps);
    if (found !== undefined) {
      deps.log(
        t(
          `完成：Runner #${found.id} 在线（${proj.path}，标签 ${TAG}）。令牌只存在容器内的 ${CONFIG_TOML}。`,
          `Done: runner #${found.id} is online (${proj.path}, tag ${TAG}). The token lives only in the in-container ${CONFIG_TOML}.`,
        ),
      );
      return;
    }
    if (i + 1 >= ONLINE_POLLS) break;
    await deps.sleep(ONLINE_POLL_MS);
  }
  throw new Error(
    t(
      `Runner 已注册，但 ${ONLINE_POLLS} 秒后仍未在线；稍后重跑本命令再查（已在线时只报状态）。`,
      `The runner registered but is still not online after ${ONLINE_POLLS}s; re-run this command later to check (an online runner is only reported).`,
    ),
  );
}

/** 建新 Runner 并非交互注册：令牌拿到立刻登记脱敏，只经 env 进 podman。 / Creates a new runner and registers it non-interactively: the token is registered for redaction at once and reaches podman only via env. */
function registerNewRunner(deps: RunnerSetupDeps, proj: GitLabProject): void {
  const token = createRunner(deps, proj);

  // 注册：令牌只经 env 参数进 podman 进程（podman exec 的 -e 只写名字时从自己的环境取值转发进容器），argv 里没有值。
  // Registration: the token reaches the podman process only via the env parameter (podman exec -e with a bare name
  // takes the value from podman's own environment and forwards it into the container), so argv never carries it.
  try {
    deps.exec(
      "podman",
      [
        "exec", "-e", "CI_SERVER_TOKEN", CONTAINER, "gitlab-runner", "register", "--non-interactive",
        "--url", proj.instanceUrl, "--executor", "docker", "--docker-image", "alpine:latest",
        "--docker-host", "unix:///var/run/docker.sock",
      ],
      { ...deps.env, CI_SERVER_TOKEN: token },
    );
  } catch (e) {
    throw new Error(t(`gitlab-runner register 失败：`, `gitlab-runner register failed: `) + oneLine(redactKnown(registerGlTokens(errText(e))), 500));
  }
  deps.log(t("Runner 已非交互注册（docker executor，令牌没进命令行）。", "The runner registered non-interactively (docker executor; the token never entered the command line)."));
}

/** 同名容器的状态：不存在 / 在跑 / 停着。 / The named container's state: absent / running / stopped. */
type ContainerState = "absent" | "running" | "stopped";

/**
 * 读同名容器在不在、在不在跑（只读）。inspect 失败按不存在处理（真存在的话后面 podman run 会因重名报错，不会
 * 静默成功）；inspect 成功但状态读不懂明确报错。
 * Reads whether the named container exists and runs (read-only). A failed inspect counts as absent (if it does
 * exist, the later podman run fails on the name clash rather than passing silently); a successful inspect with an
 * unreadable state errors out.
 */
function inspectContainer(deps: RunnerSetupDeps): ContainerState {
  const r = deps.tryExec("podman", ["container", "inspect", "--format", "{{.State.Running}}", CONTAINER]);
  if (!r.ok) return "absent";
  const v = r.out.trim();
  if (v === "true") return "running";
  if (v === "false") return "stopped";
  throw new Error(t(`读不懂容器 ${CONTAINER} 的运行状态（${oneLine(v, 40)}），按失败处理。`, `can't read container ${CONTAINER}'s running state (${oneLine(v, 40)}); failing.`));
}

/**
 * 数 config.toml 里的 [[runners]] 段（只数段头、不读令牌；文件不存在算 0）。脚本是常量、文件路径走位置参数。
 * The count of [[runners]] sections in config.toml (section headers only, never the token; a missing file is 0). The
 * script is a constant and the file path a positional argument.
 */
const COUNT_RUNNERS_SH = `test -e "$1" || { echo 0; exit 0; }; awk '/^\\[\\[runners\\]\\]/{n++} END{print n+0}' "$1"`;

/**
 * 容器里 config.toml 有没有注册记录（只读，确认之前）：在跑的容器 podman exec 里数；停着的容器 exec 不了，就用
 * 一次性容器只读挂同一个命名卷来数（--pull never 不拉镜像、--network none、--rm 用完即删）。命令失败或输出不是
 * 数字一律报错——绝不当成「没注册过」去新建。
 * Whether the in-container config.toml holds a registration (read-only, before confirmation): a running container
 * is counted via podman exec; a stopped one can't be exec'd, so a throwaway container mounts the same named volume
 * read-only to count (--pull never, --network none, --rm). A failing command or non-numeric output errors out —
 * never read as "not registered" to go create one.
 */
function isRegistered(deps: RunnerSetupDeps, state: "running" | "stopped"): boolean {
  const args =
    state === "running"
      ? ["exec", CONTAINER, "sh", "-c", COUNT_RUNNERS_SH, "sh", CONFIG_TOML]
      : [
          "run", "--rm", "--pull", "never", "--network", "none", "--entrypoint", "sh",
          "-v", `${VOLUME}:/etc/gitlab-runner:ro`, IMAGE, "-c", COUNT_RUNNERS_SH, "sh", CONFIG_TOML,
        ];
  const r = deps.tryExec("podman", args);
  const out = r.out.trim();
  if (!r.ok || !/^\d+$/.test(out)) {
    throw new Error(
      t(
        `判断不了容器 ${CONTAINER} 里是否已注册 Runner（${oneLine(redactKnown(registerGlTokens(out)))}），按失败处理，不新建以免重复。`,
        `can't tell whether container ${CONTAINER} already holds a registered runner (${oneLine(redactKnown(registerGlTokens(out)))}); failing rather than creating a duplicate.`,
      ),
    );
  }
  return Number(out) > 0;
}

/**
 * glab 的原始错误文本里抠出 glrt- 令牌登记进脱敏表（先登记、调用方再 redactKnown）——失败路径打印的
 * 命令行 / 返回原文才不会带出令牌。
 * Registers every glrt- token found in glab's raw error text with the redaction table (register first, callers
 * redactKnown after), so the command lines / raw output a failure path prints never carry the token.
 */
function registerGlTokens(text: string): string {
  for (const m of text.matchAll(GLRT_RE)) registerSecret(m[0]);
  return text;
}

/** 拉项目信息并校验：id 必须纯数字、path_with_namespace 非空、web_url 必须是 http(s) 地址（注册用的实例 URL 取 origin）；任一不对明确报错。 / Fetches the project and validates it: the id must be digits, path_with_namespace non-empty and web_url an http(s) URL (the instance URL for registration is its origin); anything else errors out clearly. */
function fetchProject(deps: RunnerSetupDeps): GitLabProject {
  let out: string;
  try {
    out = deps.exec("glab", ["api", "projects/:id"]);
  } catch (e) {
    throw new Error(t(`读 GitLab 项目信息失败（glab api projects/:id）：`, `reading the GitLab project failed (glab api projects/:id): `) + oneLine(errText(e)));
  }
  let raw: unknown;
  try {
    raw = JSON.parse(out);
  } catch {
    throw new Error(t("读 GitLab 项目信息失败：glab 的返回不是 JSON。", "reading the GitLab project failed: glab's output isn't JSON."));
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error(t("GitLab 项目信息的形状不对（不是对象）。", "the GitLab project's shape is unexpected (not an object)."));
  }
  const p = raw as Record<string, unknown>;
  const id = idText(p.id);
  if (!/^\d+$/.test(id)) {
    throw new Error(t("GitLab 项目 id 不是纯数字，按失败处理。", "the GitLab project id isn't digits; failing."));
  }
  const path = p.path_with_namespace;
  if (typeof path !== "string" || path.trim() === "") {
    throw new Error(t("GitLab 项目信息缺 path_with_namespace。", "the GitLab project has no path_with_namespace."));
  }
  const web = typeof p.web_url === "string" ? p.web_url : "";
  let instanceUrl = "";
  try {
    const url = new URL(web);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocol");
    instanceUrl = url.origin;
  } catch {
    throw new Error(t("GitLab 项目信息里的 web_url 不是 http(s) 地址，拿不到实例 URL。", "the project's web_url isn't an http(s) URL, so the instance URL is unknown."));
  }
  return { id, path, instanceUrl };
}

/**
 * 查项目级 Runner 里带 sandpipe 标签且 status === "online" 的那一个；返回列表必须是对象数组、每个元素有字符串
 * status，标签字段只认字符串数组——形状不对明确报错（fail-closed，不当成「没有在线的」继续往下建）。
 * Finds the project-level runner tagged sandpipe whose status === "online"; the list must be an array of objects
 * each carrying a string status, and the tag fields only string arrays — any other shape errors out (fail-closed,
 * never read as "none online" to keep building).
 */
function findOnlineRunner(deps: RunnerSetupDeps): OnlineRunner | undefined {
  let out: string;
  try {
    out = deps.exec("glab", ["api", "projects/:id/runners?type=project_type"]);
  } catch (e) {
    throw new Error(t("查项目级 Runner 列表失败：", "listing the project's runners failed: ") + oneLine(errText(e)));
  }
  let raw: unknown;
  try {
    raw = JSON.parse(out);
  } catch {
    throw new Error(t("查项目级 Runner 失败：glab 的返回不是 JSON。", "listing the project's runners failed: glab's output isn't JSON."));
  }
  if (!Array.isArray(raw)) {
    throw new Error(t("项目级 Runner 列表的形状不对（不是数组）。", "the project runners list's shape is unexpected (not an array)."));
  }
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      throw new Error(t("项目级 Runner 列表的元素不是对象。", "an element of the project runners list isn't an object."));
    }
    const r = item as Record<string, unknown>;
    if (typeof r.status !== "string") {
      throw new Error(t("项目级 Runner 列表里有元素缺字符串 status。", "a runner in the project runners list lacks a string status."));
    }
    const tags = tagsOf(r);
    if (!tags.includes(TAG) || r.status !== "online") continue;
    const id = idText(r.id);
    if (!/^\d+$/.test(id)) {
      throw new Error(t("在线 Runner 的 id 不是纯数字，按失败处理。", "the online runner's id isn't digits; failing."));
    }
    const description = typeof r.description === "string" ? r.description : "";
    return { id, description };
  }
  return undefined;
}

/** 标签字段：REST 的 tag_list（旧）或 tags（新），只认字符串数组；字段缺失算没有标签，形状不对报错。 / The tag field: REST's tag_list (older) or tags (newer), only a string array; a missing field counts as untagged, an unexpected shape errors. */
function tagsOf(r: Record<string, unknown>): string[] {
  const raw = r.tag_list ?? r.tags;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
    throw new Error(t("Runner 列表里的标签字段不是字符串数组。", "a runner's tag field isn't a string array."));
  }
  return raw as string[];
}

/**
 * 解析挂进容器的 Podman socket，只做只读检查（Linux 的 enable 在确认之后）：podman info 只证 Podman 可用——
 * Linux rootless 下它不经过 podman.socket，答不了 socket 通不通，所以 socket 另外核对：macOS 看 podman machine
 * inspect——State 必须 running，Rootful 真 → /run/podman/podman.sock，假 → podman machine ssh id -u 现取 uid 拼出
 * /run/user/<uid>/podman/podman.sock，再用 podman machine ssh test -S 核对虚拟机里的 socket 文件；Linux 用
 * $XDG_RUNTIME_DIR/podman/podman.sock，socket 文件要等确认后 enable 了才有，由 setupRunner 在 enable 之后、起容器
 * 之前用 test -S 核对；别的平台不支持，明确报错。
 * Resolves the Podman socket mounted into the container, with read-only checks only (Linux's enable runs after
 * confirmation): podman info only proves Podman works — under Linux rootless it doesn't go through podman.socket,
 * so it can't tell whether the socket is reachable, and the socket is checked separately: on macOS podman machine
 * inspect must report State running, Rootful true → /run/podman/podman.sock, false → the uid fetched live via
 * podman machine ssh id -u builds /run/user/<uid>/podman/podman.sock, then podman machine ssh test -S checks the
 * socket file inside the VM; on Linux $XDG_RUNTIME_DIR/podman/podman.sock, whose file only appears once enable runs
 * after confirmation, so setupRunner checks it with test -S after enable and before the container starts; any other
 * platform is unsupported and errors out clearly.
 */
function resolveSocket(deps: RunnerSetupDeps): string {
  const info = deps.tryExec("podman", ["info"]);
  if (!info.ok) {
    throw new Error(
      t(
        `Podman 不可用（${oneLine(info.out)}）。装好 Podman 再跑；macOS 上先 podman machine start。`,
        `Podman is unavailable (${oneLine(info.out)}). Install Podman first; on macOS run podman machine start first.`,
      ),
    );
  }
  if (deps.platform === "darwin") return machineSocket(deps);
  if (deps.platform === "linux") {
    const xdg = deps.env.XDG_RUNTIME_DIR ?? "";
    if (xdg.trim() === "") {
      throw new Error(t("读不到 XDG_RUNTIME_DIR：rootless Podman socket 的路径拿不到。", "XDG_RUNTIME_DIR is unset: the rootless Podman socket path is unknown."));
    }
    return `${xdg.replace(/\/+$/, "")}/podman/podman.sock`;
  }
  throw new Error(t(`这个平台（${oneLine(deps.platform, 40)}）还不支持：runner setup 目前支持 macOS 和 Linux。`, `This platform (${oneLine(deps.platform, 40)}) isn't supported yet: runner setup supports macOS and Linux.`));
}

/** macOS 的 machine inspect：返回要是非空对象数组，State === "running"，Rootful 必须是布尔，rootless 的 uid 从虚拟机里现取。 / macOS's machine inspect: the output must be a non-empty array of objects with State === "running", Rootful a boolean, and the rootless uid fetched live from the VM. */
function machineSocket(deps: RunnerSetupDeps): string {
  let raw: unknown;
  try {
    raw = JSON.parse(deps.exec("podman", ["machine", "inspect"]));
  } catch {
    throw new Error(t("podman machine inspect 的返回不是 JSON。", "podman machine inspect's output isn't JSON."));
  }
  if (!Array.isArray(raw) || raw.length === 0 || typeof raw[0] !== "object" || raw[0] === null) {
    throw new Error(t("podman machine inspect 的返回不是非空对象数组。", "podman machine inspect's output isn't a non-empty array of objects."));
  }
  const m = raw[0] as Record<string, unknown>;
  if (m.State !== "running") {
    throw new Error(
      t(
        `podman machine 没在跑（State=${typeof m.State === "string" ? m.State : "未知"}），先 podman machine start。`,
        `the podman machine isn't running (State=${typeof m.State === "string" ? m.State : "unknown"}); run podman machine start first.`,
      ),
    );
  }
  if (m.Rootful !== true && m.Rootful !== false) {
    throw new Error(t("podman machine inspect 没给布尔 Rootful，选不出 socket 路径。", "podman machine inspect gave no boolean Rootful, so the socket path is unknown."));
  }
  let socket = "/run/podman/podman.sock";
  if (m.Rootful === false) {
    const uid = deps.exec("podman", ["machine", "ssh", "id", "-u"]).trim();
    if (!/^\d+$/.test(uid)) {
      throw new Error(t("podman machine ssh id -u 的返回不是纯数字，拿不到虚拟机内的 uid。", "podman machine ssh id -u didn't return digits, so the VM's uid is unknown."));
    }
    socket = `/run/user/${uid}/podman/podman.sock`;
  }
  // 虚拟机里的 socket 文件必须在（只读，确认之前）：路径是挂给容器的那个，不在就别往下走。
  // The socket file inside the VM must exist (read-only, before confirmation): it's the path mounted into the
  // container, so a missing one stops the flow here.
  const sock = deps.tryExec("podman", ["machine", "ssh", "test", "-S", socket]);
  if (!sock.ok) {
    throw new Error(
      t(
        `podman machine 里的 socket ${socket} 不存在或不是 socket。先 podman machine stop && podman machine start 再跑。`,
        `The socket ${socket} inside the podman machine is missing or not a socket. Run podman machine stop && podman machine start first.`,
      ),
    );
  }
  return socket;
}

/**
 * glab 建项目级 Runner（POST user/runners）并返回令牌：必须 glrt- 开头，拿到就立刻 registerSecret；失败路径
 * 把原文里的令牌先登记再脱敏后抛，绝不打印原始返回。
 * glab creates the project-level runner (POST user/runners) and returns the token: it must start with glrt- and is
 * registered with registerSecret the moment it's in hand; failure paths register any tokens in the raw text before
 * redacting and throwing — the raw response is never printed.
 */
function createRunner(deps: RunnerSetupDeps, proj: GitLabProject): string {
  let out: string;
  try {
    out = deps.exec("glab", [
      "api", "--method", "POST", "user/runners",
      "-f", "runner_type=project_type", "-f", `project_id=${proj.id}`, "-f", `tag_list=${TAG}`,
    ]);
  } catch (e) {
    throw new Error(t("在 GitLab 上建项目级 Runner 失败：", "creating the project-level runner on GitLab failed: ") + oneLine(redactKnown(registerGlTokens(errText(e))), 500));
  }
  let created: unknown;
  try {
    created = JSON.parse(out);
  } catch {
    throw new Error(t("建 Runner 的返回不是 JSON（返回原文没打印，避免带出令牌）。", "the create-runner response isn't JSON (its raw text isn't printed, keeping any token back)."));
  }
  const token = typeof created === "object" && created !== null ? (created as Record<string, unknown>).token : undefined;
  if (typeof token !== "string" || !token.startsWith("glrt-")) {
    throw new Error(t("建 Runner 的返回里没有 glrt- 开头的令牌，按失败处理（返回原文没打印）。", "the create-runner response carries no glrt- token; failing (its raw text isn't printed)."));
  }
  registerSecret(token);
  return token;
}
