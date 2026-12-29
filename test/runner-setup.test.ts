// src/runner-setup.ts（#1098）：sandpipe runner setup 的流程与守卫。glab / podman 全部打桩（按 cmd + args 前缀出
// 预设输出并记录每次调用），loadProject 给假项目，不起子进程、不连网络；终端语言 vitest 固定 zh，英文文案单独一条。
// src/runner-setup.ts (#1098): the runner setup flow and its guards. glab / podman are stubbed (canned outputs by
// cmd + args prefix, every call recorded), loadProject returns a fake project; no subprocess, no network. The
// terminal language is pinned to zh by vitest, with one separate test for the English copy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitlabRunnerCheck } from "../src/doctor.ts";
import type { Project } from "../src/profile.ts";
import { resetSecretsForTest } from "../src/redact.ts";
import { runner, setupRunner, type RunnerSetupDeps } from "../src/runner-setup.ts";
import { setTermLanguage } from "../src/term.ts";

const TOKEN = "glrt-faketoken0123456789abcdef";
const PROJECT_JSON = JSON.stringify({ id: 42, path_with_namespace: "acme/app", web_url: "https://gitlab.com/acme/app" });
const NO_RUNNERS = "[]";
// 真实形状（#1104 实测）：GitLab 的列表接口不返回 tag_list / tags，只有 status 等字段；带标签的要靠查询参数
// tag_list=sandpipe 服务端过滤。
// Real shape (measured, #1104): GitLab's list endpoint doesn't return tag_list / tags, only status and friends;
// tag filtering happens server-side via the tag_list=sandpipe query parameter.
const ONLINE_RUNNER = JSON.stringify([
  { id: 7, description: "sandpipe runner", status: "online", runner_type: "project_type", online: true, paused: false },
]);
const LINUX_SOCKET = "/run/user/1000/podman/podman.sock";
const MACHINE_RUNNING_ROOTLESS = JSON.stringify([{ Name: "podman-machine-default", State: "running", Rootful: false }]);
const MACHINE_RUNNING_ROOTFUL = JSON.stringify([{ Name: "podman-machine-default", State: "running", Rootful: true }]);
const INSPECT = `container inspect --format {{.State.Running}}|{{index .Config.Labels "sandpipe.runner"}} sandpipe-gitlab-runner`;
const REG_CHECK_EXEC = "exec sandpipe-gitlab-runner sh -c";
const REG_CHECK_RUN = "run --rm --pull never --network none --entrypoint sh -v sandpipe-gitlab-runner-config:/etc/gitlab-runner:ro";
// 复用前的有效性核实：gitlab-runner 用 logrus 把 is valid / is removed 写在 stderr 上，所以经 sh -c 常量脚本
// `gitlab-runner verify 2>&1 || true` 并进 stdout 再匹配（trySh 成功时只回 stdout）；真机上失效时 verify 本体退出
// 1（末尾 FATAL: Failed to verify runners），trySh 失败时只带 stderr、会把并好的 stdout 丢掉，|| true 把退出码
// 兜成 0 后文案才稳定落在 stdout。路由要排在 REG_CHECK_EXEC（同为 exec ... sh -c 前缀）之前。
const VERIFY_EXEC = "exec sandpipe-gitlab-runner sh -c gitlab-runner verify 2>&1 || true";
const VERIFY_RUN = "run --rm --pull never --entrypoint sh -v sandpipe-gitlab-runner-config:/etc/gitlab-runner:ro docker.io/gitlab/gitlab-runner:v19.7.0 -c gitlab-runner verify 2>&1 || true";
// 真机实测（v19.7.0）的失效输出：文案加 FATAL 行，verify 本体退出 1、由 || true 兜成 0，所以假件回 ok:true、
// 文案在 stdout。有效时退出 0、只有 is valid；连不上 GitLab 时退出 0 且没有这两组文案。
const STALE_REMOVED = "Verifying runner... is removed\nFATAL: Failed to verify runners";
const STALE_INVALID = "Verifying runner... is not valid\nFATAL: Failed to verify runners";
const MACHINE_STOPPED = JSON.stringify([{ Name: "podman-machine-default", State: "stopped", Rootful: false }]);

type Call = { cmd: string; args: string[]; env?: NodeJS.ProcessEnv };
type Route = { cmd: string; args: string; out?: string[]; error?: string };

const joined = (c: Call) => `${c.cmd} ${c.args.join(" ")}`.replace(/\s+/g, " ");

/**
 * 按路由表出输出的假 exec / tryExec：args 用空格连接做前缀匹配，out 多条时依次消费、最后一条常驻；
 * 带 error 的路由让 exec 抛错、tryExec 报失败；没命中路由时 exec 抛错、tryExec 报失败（容器 inspect 的
 * 「不存在」就靠没命中表达）。每次调用（含 env）都记录进 calls。
 */
function fakeRoutes(routes: Route[]) {
  const calls: Call[] = [];
  const take = (c: Call): { out?: string; error?: string } => {
    const r = routes.find((x) => x.cmd === c.cmd && c.args.join(" ").startsWith(x.args));
    if (!r) return {};
    if (r.error !== undefined) return { error: r.error };
    const out = r.out === undefined ? undefined : r.out.length > 1 ? (r.out.shift() as string) : r.out[0];
    return { out };
  };
  const exec = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => {
    const call: Call = { cmd, args, env };
    calls.push(call);
    const r = take(call);
    if (r.error !== undefined) throw new Error(r.error);
    if (r.out === undefined) throw new Error(`unexpected command: ${joined(call)}`);
    return r.out;
  };
  const tryExec = (cmd: string, args: string[]) => {
    const call: Call = { cmd, args };
    calls.push(call);
    const r = take(call);
    if (r.error !== undefined) return { ok: false as const, out: r.error };
    return r.out === undefined ? { ok: false as const, out: "command failed" } : { ok: true as const, out: r.out };
  };
  return { calls, exec, tryExec };
}

const gitlabProject = () => ({ forge: { name: "gitlab" } }) as unknown as Project;
const githubProject = () => ({ forge: { name: "github" } }) as unknown as Project;

/** 完整流程的路由表（linux）：runners 列表的 out 由调用方给（默认先空后在线，覆盖幂等检查与最后轮询两跳）。 */
function happyRoutes(runners: string[] = [NO_RUNNERS, ONLINE_RUNNER]): Route[] {
  return [
    // 注意顺序：projects/:id/runners 是 projects/:id 的前缀，具体的放前面。
    { cmd: "glab", args: "api projects/:id/runners", out: runners },
    { cmd: "glab", args: "api projects/:id", out: [PROJECT_JSON] },
    { cmd: "glab", args: "api --method POST user/runners", out: [JSON.stringify({ id: 9, token: TOKEN })] },
    { cmd: "podman", args: "info", out: ["ok"] },
    { cmd: "systemctl", args: "--user enable --now podman.socket", out: [""] },
    { cmd: "loginctl", args: "enable-linger", out: [""] },
    { cmd: "test", args: "-S", out: [""] },
    { cmd: "podman", args: "run -d --name sandpipe-gitlab-runner", out: ["abc123"] },
    { cmd: "podman", args: "start sandpipe-gitlab-runner", out: ["abc123"] },
    { cmd: "podman", args: "exec -e CI_SERVER_TOKEN sandpipe-gitlab-runner gitlab-runner register", out: ["Registering runner... succeeded"] },
    { cmd: "podman", args: "exec sandpipe-gitlab-runner chmod 600", out: [""] },
    { cmd: "podman", args: "exec sandpipe-gitlab-runner stat -c %a", out: ["600"] },
    { cmd: "podman", args: "exec sandpipe-gitlab-runner gitlab-runner verify", out: ["Verifying runner... is valid"] },
    { cmd: "podman", args: VERIFY_EXEC, out: ["Verifying runner... is valid"] },
    { cmd: "podman", args: "machine inspect", out: [MACHINE_RUNNING_ROOTLESS] },
    { cmd: "podman", args: "machine ssh id -u", out: ["501"] },
    { cmd: "podman", args: "machine ssh test -S", out: [""] },
  ];
}

function baseDeps(routes: Route[], over: Partial<RunnerSetupDeps> = {}) {
  const logs: string[] = [];
  const confirmMessages: string[] = [];
  const fake = fakeRoutes(routes);
  const deps: RunnerSetupDeps = {
    exec: fake.exec,
    tryExec: fake.tryExec,
    platform: "linux",
    env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    isTTY: true,
    confirm: async (message) => {
      confirmMessages.push(message);
      // 确认也记进 calls，顺序断言里能看到「确认」卡在只读检查之后、一切系统改动之前。
      fake.calls.push({ cmd: "confirm", args: [message] });
      return true;
    },
    log: (msg) => logs.push(msg),
    loadProject: async () => gitlabProject(),
    sleep: async () => {},
    ...over,
  };
  return { deps, logs, confirmMessages, calls: fake.calls };
}

let errorSpy: ReturnType<typeof vi.spyOn>;
const printedError = () => errorSpy.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");

beforeEach(() => {
  setTermLanguage("zh", {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = 0;
  resetSecretsForTest();
  vi.restoreAllMocks();
});

describe("runner setup", () => {
  it("非 GitLab 项目报错退出，不跑任何外部命令", async () => {
    const { deps, calls } = baseDeps([], { loadProject: async () => githubProject() });
    await expect(setupRunner({ yes: true }, deps)).rejects.toThrow("只适用于 GitLab");
    expect(calls).toEqual([]);
  });

  it("完整流程（linux）：只读检查和幂等查询在确认之前，确认之后才起 socket / 容器、建 Runner、注册、验证", async () => {
    const { deps, logs, confirmMessages, calls } = baseDeps(happyRoutes());
    await setupRunner({ yes: false }, deps);
    expect(calls.map(joined)).toEqual([
      "glab api projects/:id",
      "glab api projects/:id/runners?type=project_type&tag_list=sandpipe&per_page=100&page=1",
      "podman info",
      `podman ${INSPECT}`,
      expect.stringMatching(/^confirm /),
      "systemctl --user enable --now podman.socket",
      "loginctl enable-linger",
      `test -S ${LINUX_SOCKET}`,
      expect.stringMatching(/^podman run -d --name sandpipe-gitlab-runner/),
      "glab api --method POST user/runners -f runner_type=project_type -f project_id=42 -f tag_list=sandpipe",
      expect.stringMatching(/^podman exec -e CI_SERVER_TOKEN sandpipe-gitlab-runner gitlab-runner register/),
      "podman exec sandpipe-gitlab-runner chmod 600 /etc/gitlab-runner/config.toml",
      "podman exec sandpipe-gitlab-runner stat -c %a /etc/gitlab-runner/config.toml",
      "podman exec sandpipe-gitlab-runner gitlab-runner verify",
      "glab api projects/:id/runners?type=project_type&tag_list=sandpipe&per_page=100&page=1",
    ]);
    // 确认前列出了将做的事：常驻容器、项目级 Runner、令牌落盘。
    expect(confirmMessages).toHaveLength(1);
    expect(confirmMessages[0]).toContain("sandpipe-gitlab-runner");
    expect(confirmMessages[0]).toContain("项目级 Runner");
    expect(confirmMessages[0]).toContain("config.toml");
    expect(confirmMessages[0]).toContain("新建");
    // 容器参数：命名卷持久化配置、挂 socket、不 privileged、固定镜像。
    const run = calls.find((c) => c.cmd === "podman" && c.args[0] === "run")!;
    expect(run.args).toEqual([
      "run", "-d", "--name", "sandpipe-gitlab-runner", "--restart", "always", "--label", "sandpipe.runner=1",
      "-v", "sandpipe-gitlab-runner-config:/etc/gitlab-runner",
      "-v", `${LINUX_SOCKET}:/var/run/docker.sock`,
      "--security-opt", "label=disable", "docker.io/gitlab/gitlab-runner:v19.7.0",
    ]);
    // 注册：令牌不进 argv，只走 exec 的 env 参数；其余参数照 #995 的决定。
    const reg = calls.find((c) => c.args.includes("register"))!;
    expect(reg.args).toEqual([
      "exec", "-e", "CI_SERVER_TOKEN", "sandpipe-gitlab-runner", "gitlab-runner", "register",
      "--non-interactive", "--url", "https://gitlab.com", "--executor", "docker",
      "--docker-image", "docker.io/library/alpine:3.22", "--docker-host", "unix:///var/run/docker.sock",
    ]);
    expect(reg.env?.CI_SERVER_TOKEN).toBe(TOKEN);
    // 输出里没有令牌，最后报告在线。
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(logs.at(-1)).toContain("在线");
  });

  it("已装且在线时只报状态：不建 Runner、不动容器，podman 都不碰", async () => {
    const { deps, logs, calls } = baseDeps(happyRoutes([ONLINE_RUNNER]));
    await setupRunner({ yes: false }, deps);
    expect(calls.map(joined)).toEqual([
      "glab api projects/:id",
      "glab api projects/:id/runners?type=project_type&tag_list=sandpipe&per_page=100&page=1",
    ]);
    expect(logs.join("\n")).toContain("已在线");
    expect(logs.join("\n")).toContain("#7");
  });

  it("确认拒绝时什么都不改：没有 systemctl / loginctl / 容器 / Runner", async () => {
    const { deps, logs, calls } = baseDeps(happyRoutes(), { confirm: async () => false });
    await setupRunner({ yes: false }, deps);
    const seq = calls.map(joined);
    expect(logs.join("\n")).toContain("没有确认");
    expect(seq.some((s) => s.startsWith("systemctl"))).toBe(false);
    expect(seq.some((s) => s.startsWith("loginctl"))).toBe(false);
    expect(seq.some((s) => s.startsWith("podman run"))).toBe(false);
    expect(seq.some((s) => s.includes("user/runners"))).toBe(false);
    expect(seq.some((s) => s.startsWith("podman exec"))).toBe(false);
  });

  it("项目级 Runner 超过一页：翻页读完，第二页的在线 Runner 也找得到（#1252）", async () => {
    // 第一页 100 台全离线（满页继续翻），第二页一台在线：判「已在线」，不新建
    // Page 1 holds 100 offline runners (a full page keeps paging), page 2 one online: reports "already online", builds nothing.
    const fullPage = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i, status: "offline" })));
    const { deps, logs, calls } = baseDeps(happyRoutes([fullPage, ONLINE_RUNNER]));
    await setupRunner({ yes: false }, deps);
    expect(logs.join("\n")).toContain("已在线");
    const runnerCalls = calls.filter((c) => c.cmd === "glab" && c.args[1]?.includes("runners?type=")).map(joined);
    expect(runnerCalls).toEqual([
      "glab api projects/:id/runners?type=project_type&tag_list=sandpipe&per_page=100&page=1",
      "glab api projects/:id/runners?type=project_type&tag_list=sandpipe&per_page=100&page=2",
    ]);
  });

  it("查询失败时报错不往下建（tryExec 的失败走原来的失败报错，#1252）", async () => {
    const routes = happyRoutes();
    const runners = routes.find((r) => r.args === "api projects/:id/runners")!;
    runners.error = "GET https://gitlab.com/api/v4/projects/:id/runners: 403 Forbidden";
    const { deps } = baseDeps(routes);
    await expect(setupRunner({ yes: true }, deps)).rejects.toThrow("查项目级 Runner 列表失败");
  });

  it("非 TTY 又没给 --yes 拒绝执行：只读检查跑完就停，不做任何系统改动", async () => {
    const { deps, calls } = baseDeps(happyRoutes(), { isTTY: false });
    await expect(setupRunner({ yes: false }, deps)).rejects.toThrow("--yes");
    const seq = calls.map(joined);
    expect(seq).toEqual([
      "glab api projects/:id",
      "glab api projects/:id/runners?type=project_type&tag_list=sandpipe&per_page=100&page=1",
      "podman info",
      `podman ${INSPECT}`,
    ]);
  });

  it("非 TTY 但给了 --yes 照常执行", async () => {
    const { deps, calls } = baseDeps(happyRoutes(), { isTTY: false, confirm: async () => false });
    await setupRunner({ yes: true }, deps);
    expect(calls.map(joined)).toContain("systemctl --user enable --now podman.socket");
    expect(calls.some((c) => c.cmd === "confirm")).toBe(false);
  });

  it("Podman 不可用时报错，不往下走", async () => {
    // 不给 podman info 的路由 = trySh 失败。
    const routes = happyRoutes().filter((r) => r.args !== "info");
    const { deps, calls } = baseDeps(routes);
    await expect(setupRunner({ yes: true }, deps)).rejects.toThrow("Podman");
    expect(calls.some((c) => c.args.includes("user/runners"))).toBe(false);
  });

  it("macOS：rootless machine 挂 /run/user/<uid> 的 socket，不碰 systemctl；Rootful 挂 /run/podman；machine 没启动报错", async () => {
    const rootless = baseDeps(happyRoutes(), { platform: "darwin" });
    await setupRunner({ yes: true }, rootless.deps);
    const run1 = rootless.calls.find((c) => c.cmd === "podman" && c.args[0] === "run")!;
    expect(run1.args).toContain("/run/user/501/podman/podman.sock:/var/run/docker.sock");
    const seq1 = rootless.calls.map(joined);
    expect(seq1.some((s) => s.startsWith("systemctl"))).toBe(false);
    expect(seq1.some((s) => s.startsWith("loginctl"))).toBe(false);
    // 虚拟机里的 socket 在确认之前就核对过（只读）。
    expect(seq1).toContain("podman machine ssh test -S /run/user/501/podman/podman.sock");

    const rootfulRoutes = happyRoutes().map((r) => (r.args === "machine inspect" ? { ...r, out: [MACHINE_RUNNING_ROOTFUL] } : r));
    const rootful = baseDeps(rootfulRoutes, { platform: "darwin" });
    await setupRunner({ yes: true }, rootful.deps);
    const run2 = rootful.calls.find((c) => c.cmd === "podman" && c.args[0] === "run")!;
    expect(run2.args).toContain("/run/podman/podman.sock:/var/run/docker.sock");
    // Rootful 不用现取 uid，但虚拟机里的 socket 照样核对。
    const seq2 = rootful.calls.map(joined);
    expect(seq2.some((s) => s.startsWith("podman machine ssh id"))).toBe(false);
    expect(seq2).toContain("podman machine ssh test -S /run/podman/podman.sock");

    const stopped = baseDeps(happyRoutes().map((r) => (r.args === "machine inspect" ? { ...r, out: [MACHINE_STOPPED] } : r)), {
      platform: "darwin",
    });
    await expect(setupRunner({ yes: true }, stopped.deps)).rejects.toThrow("podman machine start");
    expect(stopped.calls.some((c) => c.args.includes("user/runners"))).toBe(false);
  });

  it("Linux：enable 之后 socket 文件不存在时报错，不起容器、不建 Runner", async () => {
    const routes = happyRoutes().filter((r) => r.cmd !== "test");
    const { deps, calls } = baseDeps(routes);
    await expect(setupRunner({ yes: true }, deps)).rejects.toThrow(LINUX_SOCKET);
    const seq = calls.map(joined);
    expect(seq).toContain(`test -S ${LINUX_SOCKET}`);
    expect(seq.some((s) => s.startsWith("podman run") || s.startsWith("podman start"))).toBe(false);
    expect(seq.some((s) => s.includes("user/runners"))).toBe(false);
  });

  it("macOS：虚拟机里的 socket 不存在时在确认之前报错，不起容器、不建 Runner", async () => {
    const routes = happyRoutes().filter((r) => r.args !== "machine ssh test -S");
    const { deps, calls } = baseDeps(routes, { platform: "darwin" });
    await expect(setupRunner({ yes: false }, deps)).rejects.toThrow("/run/user/501/podman/podman.sock");
    const seq = calls.map(joined);
    expect(seq.some((s) => s.startsWith("confirm"))).toBe(false);
    expect(seq.some((s) => s.startsWith("podman run") || s.startsWith("podman start"))).toBe(false);
    expect(seq.some((s) => s.includes("user/runners"))).toBe(false);
  });

  it("容器已存在但没注册过时复用容器（start 确认在跑），不再 podman run，照常建 Runner 并注册", async () => {
    const routes = happyRoutes();
    routes.push({ cmd: "podman", args: INSPECT, out: ["true|1"] }, { cmd: "podman", args: REG_CHECK_EXEC, out: ["0"] });
    const { deps, logs, calls } = baseDeps(routes);
    await setupRunner({ yes: true }, deps);
    const seq = calls.map(joined);
    expect(seq.some((s) => s.startsWith("podman run"))).toBe(false);
    expect(seq).toContain("podman start sandpipe-gitlab-runner");
    expect(seq.some((s) => s.includes("POST user/runners"))).toBe(true);
    expect(calls.some((c) => c.args.includes("register"))).toBe(true);
    expect(logs.join("\n")).toContain("复用");
  });

  it("容器已存在且已注册、Runner 暂不在线：不调 POST user/runners、不跑 register，start 后轮询到在线就成功", async () => {
    const routes = happyRoutes([NO_RUNNERS, NO_RUNNERS, ONLINE_RUNNER]);
    routes.push({ cmd: "podman", args: INSPECT, out: ["true|1"] }, { cmd: "podman", args: REG_CHECK_EXEC, out: ["1"] });
    const { deps, logs, confirmMessages, calls } = baseDeps(routes);
    await setupRunner({ yes: false }, deps);
    const seq = calls.map(joined);
    // 注册判断与 GitLab 侧有效性核实都是只读的、在确认之前；确认之后只 start、核对权限、verify、轮询。
    expect(seq.slice(0, 7)).toEqual([
      "glab api projects/:id",
      "glab api projects/:id/runners?type=project_type&tag_list=sandpipe&per_page=100&page=1",
      "podman info",
      `podman ${INSPECT}`,
      expect.stringMatching(/^podman exec sandpipe-gitlab-runner sh -c /),
      `podman ${VERIFY_EXEC}`,
      expect.stringMatching(/^confirm /),
    ]);
    expect(seq.some((s) => s.includes("POST user/runners"))).toBe(false);
    expect(calls.some((c) => c.args.includes("register"))).toBe(false);
    expect(seq.some((s) => s.startsWith("podman run"))).toBe(false);
    expect(seq).toContain("podman start sandpipe-gitlab-runner");
    expect(seq).toContain("podman exec sandpipe-gitlab-runner gitlab-runner verify");
    expect(confirmMessages[0]).toContain("复用已注册的 Runner");
    expect(confirmMessages[0]).not.toContain("新建");
    expect(logs.at(-1)).toContain("在线");
  });

  it("容器已存在但停了、已注册：用命名卷只读判断注册记录（不拉镜像），确认后 start 复用，不建新 Runner", async () => {
    const routes = happyRoutes([NO_RUNNERS, ONLINE_RUNNER]);
    routes.push(
      { cmd: "podman", args: INSPECT, out: ["false|1"] },
      { cmd: "podman", args: REG_CHECK_RUN, out: ["1"] },
      // 有效性核实对停着的容器走一次性容器跑 verify（要连 GitLab，不挂 --network none）。
      { cmd: "podman", args: VERIFY_RUN, out: ["Verifying runner... is valid"] },
    );
    const { deps, calls } = baseDeps(routes);
    await setupRunner({ yes: true }, deps);
    const seq = calls.map(joined);
    const check = calls.find((c) => c.cmd === "podman" && c.args.join(" ").startsWith(REG_CHECK_RUN))!;
    expect(check.args).toContain("docker.io/gitlab/gitlab-runner:v19.7.0");
    expect(seq.some((s) => s.startsWith("podman run -d"))).toBe(false);
    expect(seq).toContain("podman start sandpipe-gitlab-runner");
    expect(seq.some((s) => s.includes("POST user/runners"))).toBe(false);
    expect(calls.some((c) => c.args.includes("register"))).toBe(false);
  });

  it("注册记录判断不了（输出不是数字、命令失败、容器状态读不懂）时报错，不当成没注册过去新建，也不进确认", async () => {
    const cases: { name: string; extra: Route[] }[] = [
      { name: "输出不是数字", extra: [{ cmd: "podman", args: INSPECT, out: ["true|1"] }, { cmd: "podman", args: REG_CHECK_EXEC, out: ["garbage"] }] },
      { name: "检查命令失败", extra: [{ cmd: "podman", args: INSPECT, out: ["true|1"] }, { cmd: "podman", args: REG_CHECK_EXEC, error: "boom" }] },
      { name: "容器状态读不懂", extra: [{ cmd: "podman", args: INSPECT, out: ["maybe|1"] }] },
    ];
    for (const c of cases) {
      const { deps, calls } = baseDeps([...happyRoutes(), ...c.extra]);
      await expect(setupRunner({ yes: false }, deps), c.name).rejects.toThrow();
      const seq = calls.map(joined);
      expect(seq.some((s) => s.startsWith("confirm")), c.name).toBe(false);
      expect(seq.some((s) => s.includes("user/runners")), c.name).toBe(false);
      expect(seq.some((s) => s.startsWith("podman run") || s.startsWith("podman start")), c.name).toBe(false);
    }
  });

  it("同名容器缺本工具标签（不是本工具建的）时报错退出：不复用、不删除、不进确认、不建 Runner", async () => {
    for (const out of ["true|", "true|0", "false|whatever"]) {
      const { deps, calls } = baseDeps([...happyRoutes(), { cmd: "podman", args: INSPECT, out: [out] }]);
      await expect(setupRunner({ yes: true }, deps), out).rejects.toThrow("不是本工具建的");
      const seq = calls.map(joined);
      expect(seq.some((s) => s.startsWith("confirm")), out).toBe(false);
      expect(seq.some((s) => s.startsWith("podman run") || s.startsWith("podman start") || s.startsWith("podman rm")), out).toBe(false);
      expect(seq.some((s) => s.includes("user/runners")), out).toBe(false);
    }
  });

  const staleRoutes = (out: string, inspect = "true|1") => {
    const routes = happyRoutes().map((r) => (r.args === VERIFY_EXEC ? { ...r, out: [out] } : r));
    routes.push({ cmd: "podman", args: INSPECT, out: [inspect] }, { cmd: "podman", args: REG_CHECK_EXEC, out: ["1"] });
    return routes;
  };

  it("已注册但 GitLab 上已失效（verify 说 is removed / is not valid）时报错并指路 --reregister，不进确认、不改任何东西", async () => {
    for (const out of [STALE_REMOVED, STALE_INVALID]) {
      const { deps, calls } = baseDeps(staleRoutes(out));
      const err = await setupRunner({ yes: false }, deps).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(err?.message, out).toContain("--reregister");
      const seq = calls.map(joined);
      expect(seq.some((s) => s.startsWith("confirm")), out).toBe(false);
      expect(seq.some((s) => s.includes("POST user/runners")), out).toBe(false);
      expect(seq.some((s) => s.startsWith("podman run") || s.startsWith("podman start")), out).toBe(false);
    }
  });

  it("已注册但 verify 的输出认不出结论时按失败处理，给了 --reregister 也不清配置", async () => {
    const { deps, calls } = baseDeps(staleRoutes("ERROR: could not reach the server"));
    const err = await setupRunner({ yes: false, reregister: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("判断不了");
    const seq = calls.map(joined);
    expect(seq.some((s) => s.includes("rm -f")), err?.message).toBe(false);
    expect(seq.some((s) => s.startsWith("confirm"))).toBe(false);
    expect(seq.some((s) => s.includes("POST user/runners"))).toBe(false);
  });

  it("--reregister + 已失效：确认后清掉容器内旧注册配置（rm -f），再新建 Runner 并注册", async () => {
    // rm 路由要排在注册计数路由之前（两者都是 exec ... sh -c 前缀，find 先命中排前的）。
    const routes: Route[] = [{ cmd: "podman", args: `exec sandpipe-gitlab-runner sh -c rm -f`, out: [""] }, ...staleRoutes(STALE_REMOVED)];
    const { deps, calls, confirmMessages } = baseDeps(routes);
    await setupRunner({ yes: false, reregister: true }, deps);
    const seq = calls.map(joined);
    const rm = calls.find((c) => c.cmd === "podman" && c.args.some((a) => a.startsWith("rm -f")) )!;
    expect(rm.args.slice(0, 4)).toEqual(["exec", "sandpipe-gitlab-runner", "sh", "-c"]);
    expect(seq.filter((s) => s.includes("rm -f"))).toHaveLength(1);
    expect(seq.some((s) => s.includes("POST user/runners"))).toBe(true);
    expect(calls.some((c) => c.args.includes("register"))).toBe(true);
    expect(confirmMessages[0]).toContain("新建");
  });

  it("--reregister + Runner 仍有效：不清配置照常复用，只在输出里说明", async () => {
    const routes = happyRoutes();
    routes.push({ cmd: "podman", args: INSPECT, out: ["true|1"] }, { cmd: "podman", args: REG_CHECK_EXEC, out: ["1"] });
    const { deps, logs, calls } = baseDeps(routes);
    await setupRunner({ yes: true, reregister: true }, deps);
    const seq = calls.map(joined);
    expect(seq.some((s) => s.includes("rm -f"))).toBe(false);
    expect(seq.some((s) => s.includes("POST user/runners"))).toBe(false);
    expect(calls.some((c) => c.args.includes("register"))).toBe(false);
    expect(logs.join("\n")).toContain("--reregister");
    expect(logs.join("\n")).toContain("复用");
  });

  it("停着的已注册容器：有效性用一次性容器跑 verify（不挂 --network none，verify 要连 GitLab），失效同样报错", async () => {
    const routes = happyRoutes().map((r) => (r.args === VERIFY_EXEC ? { ...r, out: [STALE_REMOVED] } : r));
    routes.push(
      { cmd: "podman", args: INSPECT, out: ["false|1"] },
      { cmd: "podman", args: REG_CHECK_RUN, out: ["1"] },
      { cmd: "podman", args: VERIFY_RUN, out: [STALE_REMOVED] },
    );
    const { deps, calls } = baseDeps(routes);
    await expect(setupRunner({ yes: true }, deps)).rejects.toThrow("--reregister");
    const oneoff = calls.find((c) => c.cmd === "podman" && c.args.join(" ").startsWith(VERIFY_RUN))!;
    expect(oneoff.args).not.toContain("--network");
    expect(oneoff.args).toEqual([
      "run", "--rm", "--pull", "never", "--entrypoint", "sh", "-v", "sandpipe-gitlab-runner-config:/etc/gitlab-runner:ro",
      "docker.io/gitlab/gitlab-runner:v19.7.0", "-c", "gitlab-runner verify 2>&1 || true",
    ]);
  });

  it("在跑的已注册容器：有效性核实走 sh -c 'gitlab-runner verify 2>&1 || true'（失效时 verify 本体退出 1，|| true 兜住退出码、文案才留在 stdout）", async () => {
    const { deps, calls } = baseDeps(staleRoutes(STALE_REMOVED));
    await expect(setupRunner({ yes: true }, deps)).rejects.toThrow("--reregister");
    const v = calls.find((c) => c.cmd === "podman" && c.args.join(" ").startsWith(VERIFY_EXEC))!;
    expect(v.args).toEqual(["exec", "sandpipe-gitlab-runner", "sh", "-c", "gitlab-runner verify 2>&1 || true"]);
  });

  it("verify 什么都没输出（比如连不上 GitLab）判为认不出，按失败处理", async () => {
    // 空输出绝不当成有效：文案匹配不到 is valid 就按失败处理，留给用户 --reregister 这条出路。
    const { deps, calls } = baseDeps(staleRoutes(""));
    await expect(setupRunner({ yes: true, reregister: true }, deps)).rejects.toThrow("判断不了");
    const seq = calls.map(joined);
    expect(seq.some((s) => s.includes("rm -f"))).toBe(false);
    expect(seq.some((s) => s.includes("POST user/runners"))).toBe(false);
  });

  it("verify 命令本身失败（tryExec 报 ok:false，比如容器起不来）时按认不出处理，不拿错误文本去匹配文案", async () => {
    // 错误文本里故意带 is valid 字样：没有 ok:false 的守卫就会被当成「仍有效」放行（fail-open），这条用例会变红。
    const routes = happyRoutes().map((r) => (r.args === VERIFY_EXEC ? { ...r, error: "Error: running is valid probe failed: no such container sandpipe-gitlab-runner" } : r));
    routes.push({ cmd: "podman", args: INSPECT, out: ["true|1"] }, { cmd: "podman", args: REG_CHECK_EXEC, out: ["1"] });
    const { deps, calls } = baseDeps(routes);
    await expect(setupRunner({ yes: true, reregister: true }, deps)).rejects.toThrow("判断不了");
    const seq = calls.map(joined);
    expect(seq.some((s) => s.includes("rm -f"))).toBe(false);
    expect(seq.some((s) => s.includes("POST user/runners"))).toBe(false);
  });

  it("轮询超时的报错给出 --reregister 这条出路", async () => {
    const { deps } = baseDeps(happyRoutes([NO_RUNNERS]));
    const err = await setupRunner({ yes: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("--reregister");
  });

  it("建 Runner 的返回不是 glrt- 开头的令牌（缺 token / 形状不对）时报错，不注册", async () => {
    for (const bad of [JSON.stringify({ id: 9 }), JSON.stringify({ id: 9, token: "abc123notglrt" }), "not json"]) {
      const routes = happyRoutes();
      const post = routes.find((r) => r.args === "api --method POST user/runners")!;
      post.out = [bad];
      const { deps, calls } = baseDeps(routes);
      await expect(setupRunner({ yes: true }, deps)).rejects.toThrow();
      expect(calls.some((c) => c.args.includes("register"))).toBe(false);
    }
  });

  it("POST 成功拿到 glrt- 令牌但 id 不是纯数字：错误里指路手动删除 sandpipe 标签的新 Runner，不注册、不带出令牌", async () => {
    const routes = happyRoutes();
    routes.find((r) => r.args === "api --method POST user/runners")!.out = [JSON.stringify({ token: TOKEN, id: "abc" })];
    const { deps, calls, logs } = baseDeps(routes);
    const err = await setupRunner({ yes: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("CI/CD → Runners");
    expect(err?.message).toContain("sandpipe");
    expect(err?.message).toContain("手动");
    expect(err?.message).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(TOKEN);
    expect(calls.some((c) => c.args.includes("register"))).toBe(false);
    expect(calls.some((c) => c.args.includes("DELETE"))).toBe(false);

    setTermLanguage("en", {});
    const routesEn = happyRoutes();
    routesEn.find((r) => r.args === "api --method POST user/runners")!.out = [JSON.stringify({ token: TOKEN, id: "abc" })];
    const en = baseDeps(routesEn);
    const errEn = await setupRunner({ yes: true }, en.deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(errEn?.message).toContain("CI/CD → Runners");
    expect(errEn?.message).toContain("delete");
    expect(errEn?.message).not.toContain(TOKEN);
  });

  it("glab 的返回解析失败或形状不对时明确报错：项目返回坏 JSON、id 非纯数字、列表不是数组、列表元素缺 status", async () => {
    const cases: { name: string; routes: Route[] }[] = [
      { name: "项目返回坏 JSON", routes: happyRoutes().map((r) => (r.args === "api projects/:id" ? { ...r, out: ["not json"] } : r)) },
      {
        name: "id 非纯数字",
        routes: happyRoutes().map((r) =>
          r.args === "api projects/:id" ? { ...r, out: [JSON.stringify({ id: "abc", path_with_namespace: "a/b", web_url: "https://g.com/a/b" })] } : r,
        ),
      },
      { name: "列表不是数组", routes: happyRoutes().map((r) => (r.args.startsWith("api projects/:id/runners") ? { ...r, out: ["{}"] } : r)) },
      {
        name: "列表元素缺 status",
        routes: happyRoutes().map((r) => (r.args.startsWith("api projects/:id/runners") ? { ...r, out: [JSON.stringify([{ id: 7 }])] } : r)),
      },
    ];
    for (const c of cases) {
      const { deps } = baseDeps(c.routes);
      await expect(setupRunner({ yes: true }, deps), c.name).rejects.toThrow();
    }
  });

  it("实例 URL 取 web_url 去掉 path_with_namespace 的前缀（子路径不丢）；http 实例打明文警告但照常", async () => {
    const subpath = baseDeps(
      happyRoutes().map((r) =>
        r.args === "api projects/:id"
          ? { ...r, out: [JSON.stringify({ id: 42, path_with_namespace: "grp/app", web_url: "https://git.example.com/git/grp/app" })] }
          : r,
      ),
    );
    await setupRunner({ yes: true }, subpath.deps);
    const reg = subpath.calls.find((c) => c.args.includes("register"))!;
    expect(reg.args).toContain("https://git.example.com/git");

    const http = baseDeps(
      happyRoutes().map((r) =>
        r.args === "api projects/:id"
          ? { ...r, out: [JSON.stringify({ id: 42, path_with_namespace: "acme/app", web_url: "http://gitlab.local/acme/app" })] }
          : r,
      ),
    );
    await setupRunner({ yes: true }, http.deps);
    expect(http.logs.join("\n")).toContain("明文");
    const regHttp = http.calls.find((c) => c.args.includes("register"))!;
    expect(regHttp.args).toContain("http://gitlab.local");

    // web_url 与 path_with_namespace 对不上（拿不到可靠的实例 URL）时明确报错。
    const mismatch = baseDeps(
      happyRoutes().map((r) =>
        r.args === "api projects/:id"
          ? { ...r, out: [JSON.stringify({ id: 42, path_with_namespace: "acme/app", web_url: "https://gitlab.com/other/app" })] }
          : r,
      ),
    );
    await expect(setupRunner({ yes: true }, mismatch.deps)).rejects.toThrow("实例 URL");
    expect(mismatch.calls.some((c) => c.args.includes("user/runners"))).toBe(false);
  });

  it("POST 建 Runner 返回 403 时提示权限要求（Maintainer + create_runner 令牌）", async () => {
    const routes = happyRoutes();
    const post = routes.find((r) => r.args === "api --method POST user/runners")!;
    post.error = "POST https://gitlab.com/api/v4/user/runners: 403 Forbidden";
    const { deps } = baseDeps(routes);
    const err = await setupRunner({ yes: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("403");
    expect(err?.message).toContain("Maintainer");
    expect(err?.message).toContain("create_runner");
  });

  it("POST 失败文本带 HTTP 403 时同样提示权限要求", async () => {
    const routes = happyRoutes();
    const post = routes.find((r) => r.args === "api --method POST user/runners")!;
    post.error = "POST https://gitlab.com/api/v4/user/runners: HTTP 403";
    const { deps } = baseDeps(routes);
    const err = await setupRunner({ yes: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("Maintainer");
  });

  it("POST 失败文本只是 project_id 里带 403 字样（如 14035）时不误提示权限（只认 HTTP 403 / 403 Forbidden）", async () => {
    // 失败文本带着整条命令行，project_id=14035 里含 403：按整段文本匹配 /403/ 会误出权限提示。
    const routes = happyRoutes();
    const post = routes.find((r) => r.args === "api --method POST user/runners")!;
    post.error =
      'Command failed: glab api --method POST user/runners -f runner_type=project_type -f project_id=14035 -f tag_list=sandpipe\n{"message":"500 Internal Server Error"}';
    const { deps } = baseDeps(routes);
    const err = await setupRunner({ yes: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("14035");
    expect(err?.message).not.toContain("Maintainer");
    expect(err?.message).not.toContain("403：");
  });

  it("注册失败时用 POST 返回的 id 回收刚建的 Runner（DELETE），不留孤儿", async () => {
    const routes = happyRoutes();
    const reg = routes.find((r) => r.args.startsWith("exec -e CI_SERVER_TOKEN"))!;
    reg.error = "gitlab-runner register failed: x509 certificate unknown";
    routes.push({ cmd: "glab", args: "api --method DELETE runners/9", out: [""] });
    const { deps, calls } = baseDeps(routes);
    const err = await setupRunner({ yes: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("gitlab-runner register 失败");
    expect(err?.message).toContain("已回收");
    expect(err?.message).toContain("#9");
    expect(calls.map(joined)).toContain("glab api --method DELETE runners/9");
  });

  it("注册失败且回收也失败时，错误信息写明 Runner id 和手动删除路径", async () => {
    const routes = happyRoutes();
    routes.find((r) => r.args.startsWith("exec -e CI_SERVER_TOKEN"))!.error = "register boom";
    routes.push({ cmd: "glab", args: "api --method DELETE runners/9", error: "500 Internal Server Error" });
    const { deps, calls } = baseDeps(routes);
    const err = await setupRunner({ yes: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("没有回收成功");
    expect(err?.message).toContain("#9");
    expect(err?.message).toContain("glab api --method DELETE runners/9");
  });

  it("令牌不进任何 argv，注册失败的错误信息也脱敏成 ***", async () => {
    const routes = happyRoutes();
    const reg = routes.find((r) => r.args.startsWith("exec -e CI_SERVER_TOKEN"))!;
    reg.error = `Command failed: podman exec sandpipe-gitlab-runner ... ${TOKEN} (exit 1)`;
    const { deps, logs, calls } = baseDeps(routes);
    const err = await setupRunner({ yes: true }, deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeDefined();
    expect(err?.message).toContain("gitlab-runner register 失败");
    expect(err?.message).not.toContain(TOKEN);
    expect(err?.message).toContain("***");
    for (const c of calls) expect(c.args.join(" ")).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("config.toml 权限不是 600 时报错", async () => {
    const routes = happyRoutes().map((r) => (r.args === "exec sandpipe-gitlab-runner stat -c %a" ? { ...r, out: ["644"] } : r));
    const { deps } = baseDeps(routes);
    await expect(setupRunner({ yes: true }, deps)).rejects.toThrow("600");
  });

  it("gitlab-runner verify 失败时报错，不再轮询在线", async () => {
    const routes = happyRoutes().map((r) => (r.args === "exec sandpipe-gitlab-runner gitlab-runner verify" ? { ...r, error: "verify failed" } : r));
    const { deps, calls } = baseDeps(routes);
    await expect(setupRunner({ yes: true }, deps)).rejects.toThrow("verify");
    expect(calls.filter((c) => c.cmd === "glab" && c.args.join(" ").startsWith("api projects/:id/runners"))).toHaveLength(1);
  });

  it("注册成功但 Runner 一直不在线：轮询约 90 秒后超时报错（fail-closed，不当作成功，sleep 注入不真等）", async () => {
    let slept = 0;
    const { deps, calls } = baseDeps(happyRoutes([NO_RUNNERS]), { sleep: async (ms) => { slept += ms; } });
    const err = await setupRunner({ yes: true }, deps).then(() => undefined, (e: unknown) => e as Error);
    // 总时长与超时文案里的秒数一致（约 90 秒）。
    expect(err?.message).toContain("90 秒");
    expect(slept).toBeGreaterThanOrEqual(85000);
    expect(slept).toBeLessThanOrEqual(95000);
    expect(calls.filter((c) => c.cmd === "glab" && c.args.join(" ").startsWith("api projects/:id/runners")).length).toBeGreaterThan(2);
    expect(calls.filter((c) => c.cmd === "glab" && c.args.join(" ").includes("tag_list=sandpipe")).length).toBeGreaterThan(2);
  });

  it("runner 入口：不认识的参数报用法并置退出码 1；setup 的报错经入口置退出码 1", async () => {
    await runner(["bogus"]);
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("sandpipe runner setup [--yes]");
    process.exitCode = 0;

    await runner(["setup", "--bogus"]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;

    const { deps } = baseDeps([], { loadProject: async () => githubProject() });
    await runner(["setup", "--yes"], deps);
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("只适用于 GitLab");
    process.exitCode = 0;

    // --reregister 是合法旗标：走到流程里（这里用非 GitLab 项目的报错证明参数解析过了）。
    await runner(["setup", "--yes", "--reregister"], deps);
    expect(process.exitCode).toBe(1);
    expect(printedError()).toContain("只适用于 GitLab");
  });

  // 场景走通（#1099）：装 Runner 之前 doctor 的 GitLab Runner 一项 warn（fix 指路 setup），跑完 setup 后
  // 同一份假状态下复查变 ok。三条 runners 输出依次给 doctor 首查、setup 的幂等查询、setup 的收尾轮询
  // （最后一条常驻，doctor 复查也用它）。
  // Scenario walkthrough (#1099): before the runner exists, doctor's GitLab Runner row warns (the fix points at
  // setup); after setupRunner, the same fake state answers ok. The three runners outputs serve, in order, doctor's
  // first lookup, setup's idempotent pre-check and setup's final poll (the last one stays resident and answers
  // doctor's recheck too).
  it("场景走通：doctor 的 GitLab Runner 一项先 warn，runner setup 后变 ok（#1099）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-scenario-"));
    writeFileSync(join(dir, ".gitlab-ci.yml"), "test:\n  script: [\"pnpm test\"]\n");
    try {
      const { deps } = baseDeps(happyRoutes([NO_RUNNERS, NO_RUNNERS, ONLINE_RUNNER]));
      const before = gitlabRunnerCheck(deps.tryExec, dir, "all", "gitlab");
      expect(before).toMatchObject({ level: "warn" });
      expect(before?.fix).toContain("sandpipe runner setup");
      await setupRunner({ yes: true }, deps);
      expect(gitlabRunnerCheck(deps.tryExec, dir, "all", "gitlab")).toMatchObject({ level: "ok" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("英文文案：非 GitLab、非 TTY 拒绝、已在线都用英文", async () => {
    setTermLanguage("en", {});
    const github = baseDeps([], { loadProject: async () => githubProject() });
    await expect(setupRunner({ yes: true }, github.deps)).rejects.toThrow("only applies to GitLab projects");

    const refused = baseDeps(happyRoutes(), { isTTY: false });
    await expect(setupRunner({ yes: false }, refused.deps)).rejects.toThrow("--yes");

    const online = baseDeps(happyRoutes([ONLINE_RUNNER]));
    await setupRunner({ yes: false }, online.deps);
    expect(online.logs.join("\n")).toContain("already online");

    // 轮询超时的英文文案：秒数与常量一致（约 90 秒）。
    const timeout = baseDeps(happyRoutes([NO_RUNNERS]));
    const timeoutErr = await setupRunner({ yes: true }, timeout.deps).then(() => undefined, (e: unknown) => e as Error);
    expect(timeoutErr?.message).toContain("90s");

    // 注册记录失效的英文文案：指路 --reregister。
    const stale = baseDeps(staleRoutes(STALE_REMOVED));
    const err = await setupRunner({ yes: false }, stale.deps).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toContain("--reregister");
    expect(err?.message).toContain("stale");
  });
});
