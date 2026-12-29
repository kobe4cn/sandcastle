// runner setup 命令（#1098，#995 拆出）：只在 GitLab 项目上可用，围绕 Podman 在跑控制器的机器上起常驻
// gitlab-runner 容器、用 glab 建项目级 Runner 并非交互注册（docker executor 指向 Podman socket）。决定见 #995
// 「决定」一节：macOS 上容器跑在 podman machine 虚拟机里、挂虚拟机内的 socket（inspect 的 Rootful 选
// /run/podman/podman.sock 或 /run/user/<uid>/podman/podman.sock，uid 用 podman machine ssh id -u 现取）；Linux 上
// systemctl --user enable --now podman.socket 加 loginctl enable-linger（rootless），socket 用 $XDG_RUNTIME_DIR。
// 只建 runner_type=project_type、不开 privileged、标签 sandpipe；镜像与任务镜像固定到实测过的版本、不追 latest；
// 令牌只写进容器内 config.toml（600，chmod 在容器里做），注册时经 podman exec 的 env 参数传（`-e CI_SERVER_TOKEN`
// 只写名字、值从 podman 进程环境取，不进 argv——execFileSync 的错误信息带完整命令行）。幂等：确认之前先查带
// sandpipe 标签且 online 的项目级 Runner，有就只报状态；没在线但同名容器的 config.toml 已有注册记录（上次轮询
// 超时、容器停了）就先向 GitLab 核实这条注册还在（verify 连不上也退 0，所以认输出文案），还在就复用、只 start /
// verify / 等在线，不再建新 Runner；已失效（Runner 被删、令牌吊销）就报错并指路 --reregister（清掉旧注册重新建）。
// 容器带 sandpipe.runner=1 标签，复用前核对，别人的同名容器不复用也不删除。POST 成功而注册失败时按 POST 返回的
// id 回收刚建的 Runner，不留孤儿。确认门槛卡在全部只读检查之后、一切系统改动之前；非 TTY 又没给 --yes 拒绝执行
// （fail-closed，ADR 0002）。外部命令一律参数数组，glab / podman 的返回解析失败或形状不对时明确报错退出（不新增
// fail-open）。
// The runner setup command (#1098, split from #995): GitLab projects only — starts a persistent gitlab-runner
// container with Podman on the controller's machine, creates a project-level runner with glab and registers it
// non-interactively (docker executor pointed at the Podman socket). The decisions live in #995: on macOS the
// container runs inside the podman machine VM, mounting the VM's socket (inspect's Rootful picks
// /run/podman/podman.sock or /run/user/<uid>/podman/podman.sock, the uid fetched live via podman machine ssh id -u);
// on Linux systemctl --user enable --now podman.socket plus loginctl enable-linger (rootless), socket from
// $XDG_RUNTIME_DIR. Only runner_type=project_type, never privileged, tag sandpipe; the runner and job images are
// pinned to tested versions instead of latest; the token only lands in the in-container config.toml (600, chmoded
// inside the container), and travels through podman exec's env parameter at registration (`-e CI_SERVER_TOKEN` names
// the variable, the value comes from the podman process's environment, never argv — execFileSync errors carry the
// full command line). Idempotent: before confirmation, project-level runners tagged sandpipe that are online are
// looked up first and only reported. When a same-name container holds a registration (poll timed out last run,
// container stopped), the registration is first checked against GitLab (verify exits 0 even unreachable, so the
// output text decides): still there, it's reused — start / verify / wait only, no new runner; stale (runner deleted,
// token revoked), it errors and points at --reregister (wipe the old registration and start over). Containers carry a
// sandpipe.runner=1 label that's checked before reuse — a foreign same-name container is neither reused nor deleted.
// When the POST succeeded but registration failed, the just-created runner is deleted again by the POST-returned id
// instead of leaving an orphan. The confirmation gate sits after every read-only check and before any system change;
// a non-TTY run without --yes refuses (fail-closed, ADR 0002). External commands all use argument arrays, and glab /
// podman returns that fail to parse or carry unexpected shapes error out clearly (no new fail-open).
import { createInterface } from "node:readline/promises";
import { loadProject, type Project } from "./profile.ts";
import { redactKnown, registerSecret } from "./redact.ts";
import { listRunnerPages } from "./gitlab-runners.ts";
import { sh, trySh, type TryResult } from "./shell.ts";
import { t } from "./term.ts";

/** 常驻容器名（同名容器已存在时复用）。 / The persistent container's name (an existing one is reused). */
const CONTAINER = "sandpipe-gitlab-runner";
/** 配置持久化的命名卷：挂进容器的 /etc/gitlab-runner，macOS 上不依赖宿主机共享目录。 / The named volume persisting the config, mounted at /etc/gitlab-runner in the container; on macOS it never relies on a host shared directory. */
const VOLUME = "sandpipe-gitlab-runner-config";
/**
 * gitlab-runner 镜像固定到实测过的 v19.7.0：`-e` 环境转发、verify 的输出文案、--restart 行为都在这个 tag 上核对过；
 * latest 会随上游漂移，出问题无从对答。任务镜像同理固定小版本、不追 latest。
 * The gitlab-runner image is pinned to the tested v19.7.0: the `-e` env forwarding, verify's output wording and the
 * --restart behaviour were all checked against this tag; latest drifts upstream and breaks the earlier findings. The
 * job image is likewise pinned to a minor version instead of latest.
 */
const IMAGE = "docker.io/gitlab/gitlab-runner:v19.7.0";
const ALPINE_IMAGE = "docker.io/library/alpine:3.22";
/** Runner 标签与幂等判定的锚点。 / The runner tag, also the anchor of the idempotency check. */
const TAG = "sandpipe";
/**
 * 容器标签：复用同名容器前核对是不是本工具建的（缺标签的一律不动：不复用、不删除）。
 * The container label: checked before reusing a same-name container (one without it is left alone: never reused,
 * never deleted).
 */
const LABEL_KEY = "sandpipe.runner";
const LABEL_VALUE = "1";
const CONFIG_TOML = "/etc/gitlab-runner/config.toml";
/**
 * 注册后等 Runner 在线的轮询：verify 已过，但 GitLab 侧要约 30～40 秒才显示 online（gitlab.com 实测，#1104），
 * 总共等约 90 秒；超时按失败处理，不当作成功。
 * How long to poll for the runner coming online after registration: verify has passed, but GitLab's side takes
 * roughly 30–40s to show online (measured on gitlab.com, #1104), so wait about 90s in total; a timeout fails
 * instead of passing.
 */
const ONLINE_POLLS = 30;
const ONLINE_POLL_MS = 3000;
/** 等待总秒数：写进超时文案，和轮询参数算出来保持一致。 / Total wait in seconds: written into the timeout copy, kept consistent with the polling constants. */
const ONLINE_WAIT_S = (ONLINE_POLLS * ONLINE_POLL_MS) / 1000;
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
  const usage = t(`用法：sandpipe runner setup [--yes] [--reregister]`, `usage: sandpipe runner setup [--yes] [--reregister]`);
  if (sub !== "setup" || rest.some((a) => a !== "--yes" && a !== "--reregister")) {
    console.error(`${t("不认识的参数：", "Unknown arguments: ")}${args.join(" ")}（${usage}）`);
    process.exitCode = 1;
    return;
  }
  try {
    await setupRunner({ yes: rest.includes("--yes"), reregister: rest.includes("--reregister") }, { ...defaultDeps(), ...deps });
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
 * runner setup 的完整流程，依赖可注入：判 GitLab → 拿项目（校验 id / path / web_url，http 实例打明文警告）→
 * 幂等查在线 Runner → 前置只读检查（podman info、macOS 的 machine inspect 与虚拟机内 socket 文件 / Linux 的
 * socket 路径）→ 容器状态（标签核对）与注册记录（只读）→ 注册记录仍有效（verify 输出核实，失效指路
 * --reregister）→ 确认（--yes 跳过、非 TTY 拒绝）→ Linux 起 rootless socket 并核对 socket 文件 →
 * --reregister 清旧注册 → 起 / 复用容器 → 没注册过才 glab 建 Runner（令牌先登记脱敏；注册失败回收刚建的）
 * 并非交互注册 → chmod 600 → verify → 轮询在线。任何一步失败即抛错退出，不做半截的补救。
 * The full runner setup flow with injectable deps: GitLab check → project fetch (id / path / web_url validated, an
 * http instance gets a plaintext warning) → idempotent online-runner lookup → read-only preflight (podman info,
 * macOS machine inspect plus the VM socket file / Linux socket path) → container state (label checked) and
 * registration record (read-only) → the registration still valid on GitLab's side (verify output, stale points at
 * --reregister) → confirmation (--yes skips, non-TTY refuses) → Linux rootless socket, its file checked →
 * --reregister wipes the old registration → start or reuse the container → only when not yet registered, glab creates
 * the runner (the token registered for redaction first; a failed registration cleans up what the POST created) →
 * non-interactive registration → chmod 600 → verify → poll for online. Any failing step throws and the flow exits;
 * no partial recovery.
 */
export async function setupRunner(
  opts: { yes: boolean; reregister?: boolean },
  deps: RunnerSetupDeps = defaultDeps(),
): Promise<void> {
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
  const regState = container === "absent" ? undefined : container;
  let registered = regState !== undefined ? isRegistered(deps, regState) : false;
  // 注册记录复用前先向 GitLab 核实（只读、确认之前）：config.toml 有 [[runners]] 只说明本地写过注册，GitLab 上的
  // Runner 被删后会一直「复用 → 轮询超时 → 提示重跑」，重跑还是同一个结果。失效时给 --reregister 这条出路。
  // The registration is checked against GitLab before reuse (read-only, before confirmation): a [[runners]] section
  // only means this machine wrote one — once the runner is deleted on GitLab the flow loops on reuse → poll timeout
  // → re-run, and re-running lands in the same place. A stale record gets the --reregister way out.
  let reregistered = false;
  if (registered && regState !== undefined) {
    const { verdict, out } = registrationVerdict(deps, regState);
    if (verdict === "stale") {
      if (opts.reregister !== true) {
        throw new Error(
          t(
            `容器里的注册记录在 GitLab 上已失效（gitlab-runner verify：${oneLine(out)}）——Runner 已被删或令牌已吊销，本次什么都没改。重跑加 --reregister 清掉旧注册配置、重新建一个；或先在容器里跑 gitlab-runner verify --delete 让 gitlab-runner 自己清。`,
            `the registration in the container has gone stale on GitLab's side (gitlab-runner verify: ${oneLine(out)}) — the runner was deleted or its token revoked; nothing was changed this run. Re-run with --reregister to wipe the old registration and create a fresh one, or run gitlab-runner verify --delete in the container first to let it clean up.`,
          ),
        );
      }
      registered = false;
      reregistered = true;
    } else if (verdict === "unknown") {
      throw new Error(
        t(
          `判断不了容器里的注册记录在 GitLab 上是否仍有效（gitlab-runner verify 的输出没有结论：${oneLine(out)}），按失败处理，本次什么都没改；确认能连上 GitLab 再重跑。`,
          `can't tell whether the registration in the container is still valid on GitLab's side (gitlab-runner verify gave no verdict: ${oneLine(out)}); failing and changing nothing this run; make sure GitLab is reachable and re-run.`,
        ),
      );
    } else if (opts.reregister === true) {
      deps.log(
        t(
          "给了 --reregister，但容器里的注册记录在 GitLab 上仍有效：不清配置，照常复用。",
          "--reregister was given, but the registration in the container is still valid on GitLab's side: keeping the config and reusing it.",
        ),
      );
    }
  }

  const actions = [
    ...(deps.platform === "linux"
      ? [t("  - systemctl --user enable --now podman.socket 和 loginctl enable-linger（rootless socket）", "  - systemctl --user enable --now podman.socket and loginctl enable-linger (rootless socket)")]
      : []),
    ...(reregistered
      ? [t(`  - 清掉容器内已失效的注册记录（--reregister）`, `  - wipe the stale registration inside the container (--reregister)`)]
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

  // --reregister 清掉旧注册配置（确认之后才动卷）：GitLab 不再认的记录留在 config.toml 里，只会一直复用失败。
  // --reregister wipes the stale registration (the volume is only touched after confirmation): a record GitLab no
  // longer honours left in config.toml would keep the reuse path failing forever.
  if (reregistered && regState !== undefined) {
    const rm = volumeSh(deps, regState, RM_CONFIG_SH, false);
    if (!rm.ok) {
      throw new Error(
        t(
          `清掉旧注册配置失败（${oneLine(redactKnown(registerGlTokens(rm.out)))}），不往下走。`,
          `wiping the old registration failed (${oneLine(redactKnown(registerGlTokens(rm.out)))}); stopping here.`,
        ),
      );
    }
    deps.log(t("已清掉旧的注册配置，将新建 Runner 并注册。", "The old registration is wiped; a new runner will be created and registered."));
  }

  // 已存在同名容器就复用：start 对在跑的容器是无害的 no-op，停了的顺势拉起。
  // An existing container is reused: start is a harmless no-op on a running one, and brings a stopped one up.
  if (container !== "absent") {
    deps.exec("podman", ["start", CONTAINER]);
    deps.log(t(`容器 ${CONTAINER} 已存在，复用（已确认在跑）。`, `Container ${CONTAINER} exists; reusing it (confirmed running).`));
  } else {
    deps.exec("podman", [
      "run", "-d", "--name", CONTAINER, "--restart", "always", "--label", `${LABEL_KEY}=${LABEL_VALUE}`,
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
      `Runner 已注册，但 ${ONLINE_WAIT_S} 秒后仍未在线；稍后重跑本命令再查（已在线时只报状态）。若 GitLab 上已把这个 Runner 删掉（本地注册记录还在时会一直等不到在线），重跑加 --reregister 清掉旧注册重新建。`,
      `The runner registered but is still not online after ${ONLINE_WAIT_S}s; re-run this command later to check (an online runner is only reported). If the runner was deleted on GitLab's side (a leftover local registration never comes online), re-run with --reregister to wipe it and start over.`,
    ),
  );
}

/**
 * 建新 Runner 并非交互注册：令牌拿到立刻登记脱敏，只经 env 进 podman。POST 已成功而注册失败时，GitLab 上已经多了
 * 一个 Runner——用 POST 返回的 id 把它删掉回收，不留孤儿（不然每重跑一次就多一个）；回收也失败就把 id 和手动
 * 删除路径写进错误。
 * Creates a new runner and registers it non-interactively: the token is registered for redaction at once and reaches
 * podman only via env. When the POST has succeeded but registration fails, GitLab already has one more runner —
 * delete it again by the POST-returned id instead of leaving an orphan (each re-run would otherwise add one); if the
 * cleanup fails too, the error carries the id and the manual deletion path.
 */
function registerNewRunner(deps: RunnerSetupDeps, proj: GitLabProject): void {
  const { id, token } = createRunner(deps, proj);

  // 注册：令牌只经 env 参数进 podman 进程（podman exec 的 -e 只写名字时从自己的环境取值转发进容器），argv 里没有值。
  // Registration: the token reaches the podman process only via the env parameter (podman exec -e with a bare name
  // takes the value from podman's own environment and forwards it into the container), so argv never carries it.
  try {
    deps.exec(
      "podman",
      [
        "exec", "-e", "CI_SERVER_TOKEN", CONTAINER, "gitlab-runner", "register", "--non-interactive",
        "--url", proj.instanceUrl, "--executor", "docker", "--docker-image", ALPINE_IMAGE,
        "--docker-host", "unix:///var/run/docker.sock",
      ],
      { ...deps.env, CI_SERVER_TOKEN: token },
    );
  } catch (e) {
    let cleanup: string;
    try {
      deps.exec("glab", ["api", "--method", "DELETE", `runners/${id}`]);
      cleanup = t(`已回收刚建的 Runner #${id}（GitLab 上没留孤儿）。`, `the just-created runner #${id} was deleted again (no orphan left on GitLab).`);
    } catch (de) {
      cleanup = t(
        `没有回收成功：请手动删除 Runner #${id}（glab api --method DELETE runners/${id}，或项目设置 → CI/CD → Runners 里删），原因：${oneLine(redactKnown(registerGlTokens(errText(de))), 200)}`,
        `the cleanup failed too: delete runner #${id} by hand (glab api --method DELETE runners/${id}, or under the project's Settings → CI/CD → Runners); reason: ${oneLine(redactKnown(registerGlTokens(errText(de))), 200)}`,
      );
    }
    throw new Error(t(`gitlab-runner register 失败：`, `gitlab-runner register failed: `) + oneLine(redactKnown(registerGlTokens(errText(e))), 500) + "；" + cleanup);
  }
  deps.log(t("Runner 已非交互注册（docker executor，令牌没进命令行）。", "The runner registered non-interactively (docker executor; the token never entered the command line)."));
}

/** 同名容器的状态：不存在 / 在跑 / 停着。 / The named container's state: absent / running / stopped. */
type ContainerState = "absent" | "running" | "stopped";

/**
 * 读同名容器在不在、在不在跑、是不是本工具建的（只读）。inspect 失败按不存在处理（真存在的话后面 podman run 会
 * 因重名报错，不会静默成功）；状态读不懂明确报错；缺本工具标签的是别人的容器，报错退出——不复用也不删除。
 * Reads whether the named container exists, runs and was created by this tool (read-only). A failed inspect counts as
 * absent (if it does exist, the later podman run fails on the name clash rather than passing silently); an unreadable
 * state errors out, and a container missing this tool's label isn't ours — error out, never reuse or delete it.
 */
function inspectContainer(deps: RunnerSetupDeps): ContainerState {
  const fmt = `{{.State.Running}}|{{index .Config.Labels "${LABEL_KEY}"}}`;
  const r = deps.tryExec("podman", ["container", "inspect", "--format", fmt, CONTAINER]);
  if (!r.ok) return "absent";
  const v = r.out.trim();
  const parts = v.split("|");
  const running = parts[0];
  const label = parts.slice(1).join("|");
  if (running !== "true" && running !== "false") {
    throw new Error(t(`读不懂容器 ${CONTAINER} 的运行状态（${oneLine(v, 40)}），按失败处理。`, `can't read container ${CONTAINER}'s running state (${oneLine(v, 40)}); failing.`));
  }
  if (label !== LABEL_VALUE) {
    throw new Error(
      t(
        `容器 ${CONTAINER} 不是本工具建的（缺 ${LABEL_KEY}=${LABEL_VALUE} 标签）：不复用也不删除。确认它没有别的用途后自行 podman rm，再重跑本命令。`,
        `container ${CONTAINER} wasn't created by this tool (missing the ${LABEL_KEY}=${LABEL_VALUE} label): it is neither reused nor deleted. Remove it yourself with podman rm once you're sure it has no other purpose, then re-run this command.`,
      ),
    );
  }
  return running === "true" ? "running" : "stopped";
}

/**
 * 在容器（在跑的用 exec）或它的配置卷（停着的用一次性容器挂卷）里跑一段 sh：脚本是常量、config.toml 路径走
 * 位置参数，ro 限只读挂载；一次性容器 --pull never 不拉镜像、--network none、--rm 用完即删。要连 GitLab 的
 * verify 不走这里（那条的一次性容器不带 --network none）。
 * Runs a sh snippet inside the container (exec while running) or its config volume (a throwaway container mounts the
 * volume while stopped): the script is a constant, the config.toml path a positional argument, ro restricts to a
 * read-only mount; the throwaway runs with --pull never (no image pull), --network none and --rm. verify, which needs
 * GitLab, doesn't go through here (its throwaway drops --network none).
 */
function volumeSh(deps: RunnerSetupDeps, state: "running" | "stopped", script: string, ro: boolean): TryResult {
  const args =
    state === "running"
      ? ["exec", CONTAINER, "sh", "-c", script, "sh", CONFIG_TOML]
      : [
          "run", "--rm", "--pull", "never", "--network", "none", "--entrypoint", "sh",
          "-v", `${VOLUME}:/etc/gitlab-runner${ro ? ":ro" : ""}`, IMAGE, "-c", script, "sh", CONFIG_TOML,
        ];
  return deps.tryExec("podman", args);
}

/**
 * 数 config.toml 里的 [[runners]] 段（只数段头、不读令牌；文件不存在算 0）。
 * The count of [[runners]] sections in config.toml (section headers only, never the token; a missing file is 0).
 */
const COUNT_RUNNERS_SH = `test -e "$1" || { echo 0; exit 0; }; awk '/^\\[\\[runners\\]\\]/{n++} END{print n+0}' "$1"`;
/** --reregister 清旧注册配置用。 / Used by --reregister to wipe the stale registration. */
const RM_CONFIG_SH = `rm -f "$1"`;

/**
 * 容器里 config.toml 有没有注册记录（只读，确认之前）。命令失败或输出不是数字一律报错——绝不当成「没注册过」
 * 去新建。
 * Whether the in-container config.toml holds a registration (read-only, before confirmation). A failing command or
 * non-numeric output errors out — never read as "not registered" to go create one.
 */
function isRegistered(deps: RunnerSetupDeps, state: "running" | "stopped"): boolean {
  const r = volumeSh(deps, state, COUNT_RUNNERS_SH, true);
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
 * gitlab-runner 用 logrus 打日志、默认写 stderr：is valid / is removed 这几行都在 stderr 上，而 trySh 成功时只回
 * stdout——不并过来真机上拿到的永远是空串。所以经 sh 常量脚本把 stderr 并进 stdout。又因为 Runner 失效时 verify
 * 本体退出 1（末尾 FATAL: Failed to verify runners），trySh 失败时只带 stderr、会把并好的 stdout 丢掉——加
 * || true 把退出码兜成 0，文案才能稳定从 stdout 拿到；连不上 GitLab 时两组文案都匹配不上，照旧判 unknown。
 * gitlab-runner logs via logrus to stderr by default: the is valid / is removed lines live there, while trySh returns
 * only stdout on success — without merging, a real machine always yields an empty string. Hence a constant sh script
 * folding stderr into stdout. A stale runner also makes verify itself exit 1 (trailing FATAL: Failed to verify
 * runners), and trySh keeps only stderr on failure, dropping the merged stdout — so || true pins the exit code at 0
 * and the text reliably arrives on stdout; when verify can't reach GitLab neither text matches and the verdict
 * stays unknown.
 */
const VERIFY_SH = "gitlab-runner verify 2>&1 || true";

/** 复用注册记录前向 GitLab 核实的结论。 / The verdict of checking a registration against GitLab before reuse. */
type RegistrationVerdict = "valid" | "stale" | "unknown";

/**
 * 复用注册记录前先问 GitLab 这条注册还在不在：VERIFY_SH 用 || true 把退出码兜成 0，退出码不再携带信息，只能认
 * 输出文案——is removed / is not valid / is invalid 是失效，is valid 是有效，别的输出（含命令本身失败、连不上
 * GitLab）认不出、按失败处理。verify 只读、跑在确认之前；在跑的容器 exec，停着的用一次性容器挂卷跑（verify
 * 要连 GitLab，不挂 --network none）。输出里万一带了令牌也先登记进脱敏表。
 * Before reusing a registration, ask GitLab whether it still exists: VERIFY_SH pins the exit code at 0 with || true,
 * so the exit code carries no signal and the output text decides instead — is removed / is not valid / is invalid is
 * stale, is valid is valid, anything else (including the command itself failing or GitLab being unreachable)
 * unreadable and failing. verify is read-only and runs before confirmation; via exec on a running container, via a
 * throwaway volume-mounted container on a stopped one (verify needs GitLab, so no --network none). Any token in the
 * output is registered for redaction first.
 */
function registrationVerdict(deps: RunnerSetupDeps, state: "running" | "stopped"): { verdict: RegistrationVerdict; out: string } {
  const args =
    state === "running"
      ? ["exec", CONTAINER, "sh", "-c", VERIFY_SH]
      : ["run", "--rm", "--pull", "never", "--entrypoint", "sh", "-v", `${VOLUME}:/etc/gitlab-runner:ro`, IMAGE, "-c", VERIFY_SH];
  const r = deps.tryExec("podman", args);
  const out = registerGlTokens(r.out);
  // 命令本身失败（podman 报错、容器起不来）时 out 是错误文本，不能拿去匹配文案——按认不出处理。
  // When the command itself fails (podman errors, the container won't start) out is error text and must not be
  // matched against the wording — treated as unreadable.
  if (!r.ok) return { verdict: "unknown", out };
  if (/is removed|is not valid|is invalid/i.test(out)) return { verdict: "stale", out };
  if (/is valid/i.test(out)) return { verdict: "valid", out };
  return { verdict: "unknown", out };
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

/**
 * 拉项目信息并校验：id 必须纯数字、path_with_namespace 非空、web_url 必须是 http(s) 地址且以 path_with_namespace
 * 结尾——注册用的实例 URL 取 web_url 去掉这段前缀（origin 会丢掉 self-hosted 常见的子路径）；http 实例打一行明文
 * 警告但不拒绝。任一不对明确报错。
 * Fetches the project and validates it: the id must be digits, path_with_namespace non-empty, and web_url an http(s)
 * URL ending with path_with_namespace — the registration instance URL is web_url minus that suffix (origin would drop
 * the subpath self-hosted installs often live under); an http instance gets a plaintext warning but isn't refused.
 * Anything else errors out clearly.
 */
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
  let insecureHttp = false;
  try {
    const url = new URL(web);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocol");
    if (!web.endsWith(`/${path}`)) throw new Error("path mismatch");
    instanceUrl = web.slice(0, web.length - path.length - 1);
    const check = new URL(instanceUrl);
    if ((check.protocol !== "https:" && check.protocol !== "http:") || check.host === "") throw new Error("bad instance url");
    insecureHttp = url.protocol === "http:";
  } catch {
    throw new Error(t("GitLab 项目信息里的 web_url 和 path_with_namespace 对不上，拿不到 http(s) 实例 URL。", "the project's web_url and path_with_namespace don't line up, so the http(s) instance URL is unknown."));
  }
  if (insecureHttp) {
    deps.log(
      t(
        "⚠ 实例地址是 http://：注册请求会把令牌明文发给这个实例，确认网络可信或改用 https 后再用。",
        "⚠ the instance address is http://: registration sends the token to it in plaintext; make sure the network is trusted or switch to https.",
      ),
    );
  }
  return { id, path, instanceUrl };
}

/**
 * 查项目级 Runner 里 status === "online" 的那一个：标签由服务端按 tag_list=sandpipe 过滤——GitLab 的 Runner
 * 列表接口不返回 tag_list / tags 字段（gitlab.com 实测，#1104），客户端读不到标签，不能再按标签筛；返回列表
 * 必须是对象数组、每个元素有字符串 status——形状不对明确报错（fail-closed，不当成「没有在线的」继续往下建）。
 * #1252 起查询走 listRunnerPages（deps.tryExec）按 per_page=100 翻页读完，项目级 Runner 超过一页（20 台）不再漏；
 * 查询失败沿用原来的失败报错（listRunnerPages 的 reason 已带 glab 报错的第一行），逐条校验不变。
 * Finds the project-level runner whose status === "online": tags are filtered server-side via
 * tag_list=sandpipe — GitLab's runners list endpoint doesn't return tag_list / tags (measured on gitlab.com,
 * #1104), so the client can't read them; the list must be an array of objects each carrying a string status —
 * any other shape errors out (fail-closed, never read as "none online" to keep building). Since #1252 the query
 * rides listRunnerPages (deps.tryExec) and reads to the end with per_page=100, so more than a page (20) of
 * project runners no longer goes unseen; a failed query keeps the original failure error (listRunnerPages's
 * reason already carries glab's first error line), and the per-item checks are unchanged.
 */
function findOnlineRunner(deps: RunnerSetupDeps): OnlineRunner | undefined {
  const pages = listRunnerPages(deps.tryExec, `projects/:id/runners?type=project_type&tag_list=${TAG}`);
  if (!pages.ok) {
    throw new Error(t("查项目级 Runner 列表失败：", "listing the project's runners failed: ") + oneLine(pages.reason));
  }
  // 翻页已保证元素是数组，这里只剩逐条校验（元素是对象、status 是字符串）。
  // Pagination already guarantees an array; what's left here is the per-item checks (an object element, a string status).
  for (const item of pages.items) {
    if (typeof item !== "object" || item === null) {
      throw new Error(t("项目级 Runner 列表的元素不是对象。", "an element of the project runners list isn't an object."));
    }
    const r = item as Record<string, unknown>;
    if (typeof r.status !== "string") {
      throw new Error(t("项目级 Runner 列表里有元素缺字符串 status。", "a runner in the project runners list lacks a string status."));
    }
    if (r.status !== "online") continue;
    const id = idText(r.id);
    if (!/^\d+$/.test(id)) {
      throw new Error(t("在线 Runner 的 id 不是纯数字，按失败处理。", "the online runner's id isn't digits; failing."));
    }
    const description = typeof r.description === "string" ? r.description : "";
    return { id, description };
  }
  return undefined;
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
 * glab 建项目级 Runner（POST user/runners）并返回 id 与令牌：令牌必须 glrt- 开头、id 必须纯数字（注册失败时靠它
 * 回收），令牌拿到就立刻 registerSecret；失败路径把原文里的令牌先登记再脱敏后抛，绝不打印原始返回。
 * glab creates the project-level runner (POST user/runners) and returns the id and token: the token must start with
 * glrt- and the id be digits (the cleanup after a failed registration needs it), and the token is registered with
 * registerSecret the moment it's in hand; failure paths register any tokens in the raw text before redacting and
 * throwing — the raw response is never printed.
 */
function createRunner(deps: RunnerSetupDeps, proj: GitLabProject): { id: string; token: string } {
  let out: string;
  try {
    out = deps.exec("glab", [
      "api", "--method", "POST", "user/runners",
      "-f", "runner_type=project_type", "-f", `project_id=${proj.id}`, "-f", `tag_list=${TAG}`,
    ]);
  } catch (e) {
    const raw = errText(e);
    // 403 几乎都是权限：项目要 Maintainer，令牌要带 create_runner 范围——补一句，别让用户去翻 GitLab 文档。
    // 只认明确的 HTTP 状态：raw 里带着整条命令行，project_id 之类带 403 字样（如 14035）会误中。
    // A 403 is almost always permissions: the project wants a Maintainer and the token the create_runner scope —
    // spell it out instead of sending the user into GitLab's docs. Only an explicit HTTP status counts: raw embeds
    // the whole command line, where a 403 inside something like project_id would false-match.
    const hint = /HTTP 403|403 Forbidden/.test(raw)
      ? t(
          "（403：建项目级 Runner 需要该项目的 Maintainer 角色，且所用令牌要带 create_runner 范围。）",
          " (403: creating a project-level runner needs the project's Maintainer role and a token with the create_runner scope.)",
        )
      : "";
    throw new Error(t("在 GitLab 上建项目级 Runner 失败：", "creating the project-level runner on GitLab failed: ") + oneLine(redactKnown(registerGlTokens(raw)), 500) + hint);
  }
  let created: unknown;
  try {
    created = JSON.parse(out);
  } catch {
    throw new Error(t("建 Runner 的返回不是 JSON（返回原文没打印，避免带出令牌）。", "the create-runner response isn't JSON (its raw text isn't printed, keeping any token back)."));
  }
  const obj = typeof created === "object" && created !== null ? (created as Record<string, unknown>) : undefined;
  const token = obj?.token;
  if (typeof token !== "string" || !token.startsWith("glrt-")) {
    throw new Error(t("建 Runner 的返回里没有 glrt- 开头的令牌，按失败处理（返回原文没打印）。", "the create-runner response carries no glrt- token; failing (its raw text isn't printed)."));
  }
  registerSecret(token);
  const id = idText(obj?.id);
  if (!/^\d+$/.test(id)) {
    // 令牌已拿到、GitLab 上已多出一个 Runner，可没有 id 就没法自动回收：写明怎么手动删，不留孤儿。
    // The token came back, so GitLab now has a new runner, but without an id it can't be cleaned up automatically:
    // spell out how to delete it by hand instead of leaving an orphan.
    throw new Error(
      t(
        `建 Runner 的返回里没有纯数字的 id，按失败处理、不注册（返回原文没打印）。GitLab 上已建出一个 Runner、但拿不到它的 id，请到项目设置 → CI/CD → Runners 里手动删掉标签为 ${TAG} 的新 Runner。`,
        `the create-runner response carries no digits-only id; failing without registering (its raw text isn't printed). GitLab has already created a runner but its id is unavailable — delete the new runner tagged ${TAG} by hand under the project's Settings → CI/CD → Runners.`,
      ),
    );
  }
  return { id, token };
}
