// 命令行入口：在项目外运行时只打一行提示，不打源码行和堆栈。
// CLI entry: outside a project it prints a one-line message, not the source line and stack.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const runCli = (args: string[], env: Record<string, string> = {}, cwd = dir) =>
  spawnSync(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SANDPIPE_LANG: "en", ...env },
  });

/** 新临时目录，可带一份 .sandcastle/.env（notify 的 URL 只从这里或宿主机同名变量读）。 / A fresh temp directory, optionally with a .sandcastle/.env (notify's URL is read only from there or the host's same-named variable). */
const withEnvFile = (value: string): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
  mkdirSync(join(d, ".sandcastle"), { recursive: true });
  writeFileSync(join(d, ".sandcastle", ".env"), `SANDPIPE_NOTIFY_WEBHOOK=${value}\n`);
  return d;
};

describe("在项目外运行", () => {
  it("run 只打找不到配置的提示，退出码 1，不带堆栈", () => {
    const r = runCli(["run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts not found: run in the project root/m);
    expect(r.stderr).toContain("SANDPIPE_DEBUG=1");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);

  it("SANDPIPE_DEBUG=1 时打完整堆栈", () => {
    const r = runCli(["run"], { SANDPIPE_DEBUG: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/\n\s+at /);
  }, 30_000);

  it("run 出错时项目外没有 .sandcastle/.env、环境里没配 webhook：不发 crashed 通知，退出码 1、输出不变", () => {
    const r = runCli(["run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts not found: run in the project root/m);
    expect(r.stderr).toContain("SANDPIPE_DEBUG=1");
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(r.stderr).not.toContain("Notify webhook");
  }, 30_000);

  it("run 出错时发 crashed 通知：.env 里配了坏 URL 时发不出去，只多一行警告，照常退出码 1、错误输出不变", () => {
    // 坏 URL 在 fetch 解析就失败，不连网；这条警告只有 crashed 通知真的去发了才会出现。
    // A broken URL fails at fetch's URL parsing, no network; this warning appears only when the crashed notification was actually attempted.
    const r = runCli(["run"], {}, withEnvFile("not a url"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Notify webhook failed");
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts not found: run in the project root/m);
    expect(r.stderr).toContain("SANDPIPE_DEBUG=1");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);

  // notify --test（#1044）：配置加载失败直接报错退出，不连网。
  // notify --test (#1044): a config load failure errors out and exits, no network.
  it("notify --test 在项目外：配置加载失败、退出码 1、不带堆栈、不连网（验收标准 1）", () => {
    const r = runCli(["notify", "--test"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts not found: run in the project root/m);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);

  it("notify 不带 --test：打用法、退出码 1", () => {
    const r = runCli(["notify"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Usage: sandpipe notify --test");
  }, 30_000);
});

// 参数严格校验（#1259）：分派前统一校验，未知参数 / 缺值退出码 2、stderr 带该子命令的用法行，动作不执行——
// 空目录里跑，连配置都不加载（stderr 不出现 sandcastle.config.ts not found）、stdout 为空、不写任何文件。
// Strict argument validation (#1259): one unified check before dispatch; unknown flags / missing values exit 2
// with the subcommand's usage line on stderr and run nothing — in an empty directory not even the config is
// loaded (no sandcastle.config.ts not found on stderr), stdout stays empty and no files are written.
describe("参数严格校验（#1259）", () => {
  it("run --scop x：退出码 2、stderr 带用法，不加载配置", () => {
    const r = runCli(["run", "--scop", "x"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("Unknown argument: --scop");
    expect(r.stderr).toContain("(usage: sandpipe run");
    expect(r.stderr).not.toContain("sandcastle.config.ts not found");
    expect(r.stdout).toBe("");
  }, 30_000);

  it("onboard --model（缺值）：退出码 2、stderr 带用法，不执行 onboard、不写任何文件（验收标准 1）", () => {
    const r = runCli(["onboard", "--model"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("Missing value: --model");
    expect(r.stderr).toContain("(usage: sandpipe onboard");
    expect(r.stderr).not.toContain("sandcastle.config.ts not found");
    expect(r.stdout).toBe("");
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);

  it("status --bogus：退出码 2、stderr 带用法，不打印汇总（验收标准 1）", () => {
    const r = runCli(["status", "--bogus"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("Unknown argument: --bogus");
    expect(r.stderr).toContain("(usage: sandpipe status [--json])");
    expect(r.stdout).toBe("");
  }, 30_000);

  it("中文报错带「不认识的参数」和用法（验收标准 1）", () => {
    const r = runCli(["run", "--scop", "x"], { SANDPIPE_LANG: "zh" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("不认识的参数：--scop");
    expect(r.stderr).toContain("用法：sandpipe run [--scope label:<标签名>|assignee:<登录名>]");
  }, 30_000);
});

// 缺 install 的配置（#1283）：加载阶段就报配置错误点名 install，退出码 1，不打 TypeError 堆栈。
// A config missing install (#1283): a config error naming install at load time, exit code 1, no TypeError stack.
describe("缺 install 的配置", () => {
  it("run 报配置错误点名 install，退出码 1，不带 TypeError 堆栈", () => {
    const root = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    // package.json 标 ESM：tsx 对没有它的目录按 CommonJS 转译 .ts 配置，而配置 import 的 src/profile.ts 链到只有
    // import 条件的包；标了 ESM 配置才加载得起来（照 crashed 用例的写法）。
    // package.json marks ESM: tsx transpiles .ts configs in a directory without one as CommonJS, and the config's
    // import of src/profile.ts chains to a package with an import-only exports map; with ESM marked the config loads
    // (following the crashed case).
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      join(root, ".sandcastle", "sandcastle.config.ts"),
      `import { defineProject } from ${JSON.stringify(resolve("src/profile.ts"))};
export default defineProject({ isolation: { env: () => ({}) }, gate: { script: () => "true", testFile: /t/, typecheck: "true" } });`,
    );
    const r = runCli(["run"], {}, root);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts: install must be an object/m);
    expect(r.stderr).not.toContain("TypeError");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);
});

// crashed 通知认全部目标（#1043）：配置读得到就逐目标发；这条用 enforce 阻断（main.ts 顶层、任何 gh 调用之前
// throw）制造一次崩溃，接收端只开本机 loopback，不连外网。配置读不到退回默认键由上面两个用例覆盖。
// The crashed notification recognizes every target (#1043): with the config readable one notification goes out per
// target; this case uses the enforce block (main.ts top level, thrown before any gh call) to stage a crash, and the
// receiver is loopback only, never the outside network. The fallback when the config is unreadable is covered by the
// two cases above.
describe("crashed 通知认多目标", () => {
  it("项目配置写了两个自定义目标：崩溃时每个各收到一条 event=crashed 的 POST，退出码 1（验收标准 2）", async () => {
    const posts: { path: string; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: string) => (body += c));
      req.on("end", () => {
        posts.push({ path: req.url ?? "", body });
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as AddressInfo).port;
    const root = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    // package.json 标 ESM：tsx 对没有它的目录按 CommonJS 转译 .ts 配置，@ai-hero/sandcastle 的 exports 映射只有
    // import 条件，CJS 解析（require 条件）会 ERR_PACKAGE_PATH_NOT_EXPORTED；标了 ESM 配置才加载得起来。
    // package.json marks ESM: tsx transpiles .ts configs in a directory without one as CommonJS, and @ai-hero/sandcastle's
    // exports map only has an import condition, so the CJS route (the require condition) fails ERR_PACKAGE_PATH_NOT_EXPORTED;
    // with ESM marked the config loads.
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
    // 最小可用配置（照 test/profile.test.ts 的写法）+ 自定义沙箱 + enforce 配了落实不了的 resources.cpus：
    // main.ts 顶层阻断策略 throw，cli 的 crashed 出口把两个目标各发一条。
    // A minimal usable config (following test/profile.test.ts) + a custom sandbox + enforce with an unhonorable
    // resources.cpus: main.ts's top-level blocking policy throws and the cli's crashed exit sends one per target.
    writeFileSync(
      join(root, ".sandcastle", "sandcastle.config.ts"),
      `import { defineProject } from ${JSON.stringify(resolve("src/profile.ts"))};
export default defineProject({ sandbox: () => ({}) as never, install: { onSandboxReady: "x" }, isolation: { env: () => ({}) },
  gate: { script: () => "true", testFile: /t/, typecheck: "true" },
  runPolicy: { mode: "enforce", resources: { cpus: 1.5 } },
  notify: { env: "SANDPIPE_NOTIFY_WEBHOOK", targets: [{ env: "CRASH_HOOK_A", format: "generic" }, { env: "CRASH_HOOK_B", format: "generic" }] } });`,
    );
    writeFileSync(join(root, ".sandcastle", ".env"), `CRASH_HOOK_A=http://127.0.0.1:${port}/hook-a\nCRASH_HOOK_B=http://127.0.0.1:${port}/hook-b\n`);
    try {
      // 异步 spawn（runCli 的 spawnSync 会阻塞本进程的事件循环，loopback 服务器没法收发，通知只能超时）。
      // Async spawn (runCli's spawnSync blocks this process's event loop, so the loopback server can't serve and the
      // notifications would only time out).
      const r = await new Promise<{ status: number | null; stderr: string }>((ok) => {
        const child = spawn(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, CLI, "run"], {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, SANDPIPE_LANG: "en" },
        });
        let stderr = "";
        child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
        child.on("exit", (code) => ok({ status: code, stderr }));
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/^✗ /m);
      // 两个路径各一条、事件都是 crashed；URL 不进错误输出。 / One per path, all crashed events; the URLs never reach error output.
      expect(posts.map((p) => p.path).sort()).toEqual(["/hook-a", "/hook-b"]);
      for (const p of posts) expect((JSON.parse(p.body) as { event: string }).event).toBe("crashed");
      expect(r.stderr).not.toContain("hook-a");
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

// notify --test 逐目标发测试消息（#1044）：带配置的临时仓库（照上面 crashed 用例的写法补 package.json 和最小配置）。
// URL 写成「not a url」，fetch 解析 URL 就失败、不连网；错误消息里带出的原值必须先抹掉。
// notify --test sends one test message per target (#1044): a temp repo with a config (package.json and the minimal
// config follow the crashed case above). The URL is "not a url", which fails at fetch's URL parsing, never the network;
// the raw value an error message carries must be scrubbed first.
describe("notify --test 逐目标发测试消息", () => {
  // 三份用例同一套最小配置（generic 目标，URL 变量 SANDPIPE_NOTIFY_WEBHOOK）；package.json 标 ESM，理由同上面的
  // crashed 用例。
  // The three cases share one minimal config (a generic target with URL variable SANDPIPE_NOTIFY_WEBHOOK); package.json
  // marks ESM, same reason as the crashed case above.
  const writeTestRepo = (root: string) => {
    mkdirSync(join(root, ".sandcastle"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      join(root, ".sandcastle", "sandcastle.config.ts"),
      `import { defineProject } from ${JSON.stringify(resolve("src/profile.ts"))};
export default defineProject({ install: { onSandboxReady: "x" }, isolation: { env: () => ({}) },
  gate: { script: () => "true", testFile: /t/, typecheck: "true" },
  notify: { env: "SANDPIPE_NOTIFY_WEBHOOK", targets: [{ env: "SANDPIPE_NOTIFY_WEBHOOK", format: "generic" }] } });`,
    );
  };

  it("配置了一个 generic 目标、URL 是坏值：输出一行该目标失败、退出码 1，输出不含 URL 原值（验收标准 2）", () => {
    const root = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
    writeTestRepo(root);
    writeFileSync(join(root, ".sandcastle", ".env"), "SANDPIPE_NOTIFY_WEBHOOK=not a url\n");
    try {
      const r = runCli(["notify", "--test"], {}, root);
      expect(r.status).toBe(1);
      // 一行该目标的结果：✗ <format> <env 变量名>，detail 的 URL 已抹成 ***。 / One result line: ✗ <format> <env variable>, the URL scrubbed to *** in detail.
      expect(r.stdout).toContain("✗ generic SANDPIPE_NOTIFY_WEBHOOK");
      expect(r.stdout).toContain("Failed to parse URL from ***");
      expect(r.stdout).not.toContain("not a url");
      expect(r.stderr).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  // .env 写空值：readNotifyUrl 的口径是退回宿主机同名变量（#1052），取宿主机的坏 URL 发送、在 URL 解析阶段失败。
  // An empty value in .env falls back to the host's same-named variable (readNotifyUrl's rule, #1052): the host's
  // broken URL is used, failing at URL parsing.
  it(".env 里该键写空值、宿主机有值：取宿主机值发送（不是「未配置」），输出不含原值（验收标准 1）", () => {
    const root = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
    writeTestRepo(root);
    writeFileSync(join(root, ".sandcastle", ".env"), "SANDPIPE_NOTIFY_WEBHOOK=\n");
    try {
      const r = runCli(["notify", "--test"], { SANDPIPE_NOTIFY_WEBHOOK: "not a url" }, root);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("✗ generic SANDPIPE_NOTIFY_WEBHOOK");
      expect(r.stdout).toContain("Failed to parse URL from ***");
      expect(r.stdout).not.toContain("not configured");
      expect(r.stdout).not.toContain("not a url");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("没有 .env 文件、只有宿主机变量：与正式运行一致报「未配置」、不发、退出码 1（验收标准 1）", () => {
    const root = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
    writeTestRepo(root);
    try {
      const r = runCli(["notify", "--test"], { SANDPIPE_NOTIFY_WEBHOOK: "not a url" }, root);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("✗ generic SANDPIPE_NOTIFY_WEBHOOK");
      expect(r.stdout).toContain("not configured, no notifications");
      // 没配置就不发：坏 URL 只在宿主机变量里，解析失败的报错不该出现。 / Nothing is sent when unconfigured: the
      // broken URL lives only in the host variable, so the parse error must not appear.
      expect(r.stdout).not.toContain("Failed to parse URL");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

// 只读运维命令（S10b，#279）：在空临时目录（runCli 的默认 cwd）也要能跑——不连 forge、不加载项目配置，
// 本地文件全缺按「没有」；退出码 status / runs 是 0，inspect 找不到交付是 1。
// The read-only ops commands (S10b, #279) must run in an empty temp directory (runCli's default cwd) — no forge,
// no project config; missing local files count as "none"; status / runs exit 0, an unknown delivery exits 1.
describe("只读运维命令", () => {
  it("status 在本地文件全缺的目录里退出码 0、不报堆栈，输出按「没有」显示（验收标准 2）", () => {
    const r = runCli(["status"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("Local view");
    expect(r.stdout).toContain("No lease");
    expect(r.stdout).toContain("(no local state)");
  }, 30_000);

  it("runs 在本地文件全缺的目录里退出码 0、不报堆栈（验收标准 2）", () => {
    const r = runCli(["runs"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("(no history)");
  }, 30_000);

  it("inspect 不存在的交付 ID：退出码 1、提示不带堆栈（验收标准 2）", () => {
    const r = runCli(["inspect", "258-20990101000000"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("No local record of delivery 258-20990101000000");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);

  it("--help 中英两份都列出 status / runs / inspect / report / cancel / retry / resume / gc（验收标准 3）", () => {
    const en = runCli(["--help"]);
    for (const cmd of ["sandpipe status", "sandpipe runs", "sandpipe inspect", "sandpipe report", "sandpipe cancel <delivery id>", "sandpipe retry <delivery id>", "sandpipe resume <delivery id>", "sandpipe gc [--dry-run]", "sandpipe promote <branch>", "sandpipe todo"]) expect(en.stdout).toContain(cmd);
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    for (const cmd of ["sandpipe status", "sandpipe runs", "sandpipe inspect <交付 ID>", "sandpipe report [<议题号>]", "sandpipe cancel <交付 ID>", "sandpipe retry <交付 ID>", "sandpipe resume <交付 ID>", "sandpipe gc [--dry-run]", "sandpipe promote <分支>", "sandpipe todo"]) expect(zh.stdout).toContain(cmd);
    expect(zh.stdout).toContain("只读汇总");
  }, 30_000);

  it("--help 中英两份都列出 limits，子命令接得通：空目录列出「没有限额记录」退出码 0（#634 验收标准 1）", () => {
    const en = runCli(["--help"]);
    expect(en.stdout).toContain("sandpipe limits [clear [<profile>]]");
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    expect(zh.stdout).toContain("sandpipe limits [clear [<档案>]]");
    const r = runCli(["limits"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("No limit records");
  }, 30_000);

  it("--help 中英两份都列出 sandpipe ui（#682 验收标准 1）", () => {
    const en = runCli(["--help"]);
    expect(en.stdout).toContain("sandpipe ui [--port <port>]");
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    expect(zh.stdout).toContain("sandpipe ui [--port <端口>]");
  }, 30_000);

  it("--help 中英两份都列出 sandpipe notify --test（#1044 验收标准 2）", () => {
    const en = runCli(["--help"]);
    expect(en.stdout).toContain("sandpipe notify --test");
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    expect(zh.stdout).toContain("sandpipe notify --test");
  }, 30_000);

  // runner setup（#1098）：--help 中英各列一行；项目外跑（连 glab / podman 都没碰）只打一行找不到配置的提示，
  // 退出码 1、不带堆栈、不写任何文件——与 run 的项目外行为一致。
  // runner setup (#1098): listed once in each help; outside a project (before glab / podman are ever touched) it
  // prints a one-line config-not-found message, exit 1, no stack, no files written — same as run outside a project.
  it("--help 中英两份都列出 sandpipe runner setup；项目外跑 runner setup 只打一行提示、退出码 1、不带堆栈、不写文件（#1098）", () => {
    const en = runCli(["--help"]);
    expect(en.stdout).toContain("sandpipe runner setup [--yes]");
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    expect(zh.stdout).toContain("sandpipe runner setup [--yes]");
    const r = runCli(["runner", "setup", "--yes"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts not found/m);
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);

  it("--help 的 --scope 说明中英两份都列出 label / assignee 写法、逗号「且」和没指派人也接（验收标准 1、2）", () => {
    const en = runCli(["--help"]);
    for (const part of ["label:<name>", "assignee:<login>", "assignee:@me", "unassigned"]) expect(en.stdout).toContain(part);
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    for (const part of ["label:<标签名>", "assignee:<登录名>", "assignee:@me", "没指派人", "且"]) expect(zh.stdout).toContain(part);
  }, 30_000);

  it("cancel 不存在的交付 ID：退出码 1、提示不带堆栈、不写任何文件（验收标准 1）", () => {
    const r = runCli(["cancel", "258-20990101000000"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("No local record of delivery 258-20990101000000");
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);

  // retry / resume（S10d，#281）：和 cancel 同一条 CLI 接线——找不到交付退出码 1、不写任何文件。
  // retry / resume (S10d, #281): wired through the CLI the same way as cancel — an unknown delivery exits 1 and writes nothing.
  it("retry / resume 不存在的交付 ID：退出码 1、提示不带堆栈、不写任何文件（验收标准 2）", () => {
    for (const cmd of ["retry", "resume"]) {
      const r = runCli([cmd, "258-20990101000000"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("No local record of delivery 258-20990101000000");
      expect(r.stderr).not.toMatch(/\n\s+at /);
      expect(readdirSync(dir)).toEqual([]);
    }
  }, 60_000);

  it("report 非数字议题号退出码 1，空目录退出码 0 并提示没有数据（验收标准 1）", () => {
    const bad = runCli(["report", "abc"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("must be digits");
    expect(bad.stderr).not.toMatch(/\n\s+at /);
    const empty = runCli(["report"]);
    expect(empty.status).toBe(0);
    expect(empty.stderr).toBe("");
    expect(empty.stdout).toContain("No local data to report");
  }, 30_000);

  it("gc --dry-run 在本地文件全缺的目录里退出码 0、不报堆栈、不写任何文件（验收标准 2）", () => {
    const r = runCli(["gc", "--dry-run"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    // 空目录读不到项目配置，容器这一类打一行跳过（stdout），其余按「没有」处理。
    // An empty directory's unreadable project config skips the container kind with one stdout line; the rest counts as "none".
    expect(r.stdout).toContain("Skipping containers");
    expect(r.stdout).toContain("Nothing to reclaim");
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);
});
