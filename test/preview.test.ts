import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closePreview,
  GATEWAY_SOURCE,
  gatewayRoute,
  gatewayRunArgs,
  newToken,
  openEcsPreview,
  openPreview,
  pickSandbox,
  preview,
  previewName,
  resolvePreview,
  type SandboxInfo,
} from "../src/sandbox/preview.ts";
import { shellQuote } from "../src/shell.ts";
import { writeEcsToken } from "../src/sandbox/ecs-token-file.ts";
import { setTermLanguage } from "../src/term.ts";
import { ecsServiceEnv, resolveServices } from "../src/services.ts";
import { startConsole } from "../src/console/server.ts";

beforeEach(() => {
  setTermLanguage("zh", {});
});

const ROOT = "/r/repo";
const box = (name: string, issue: string, o: { root?: string; created?: string; net?: string; ip?: string } = {}): SandboxInfo => ({
  Name: name,
  Created: o.created ?? "2026-12-01T00:00:00Z",
  Image: "sha",
  ImageName: "localhost/sandcastle:repo",
  Mounts: [{ Source: `${o.root ?? ROOT}/.sandcastle/worktrees/sandcastle-issue-${issue}`, Destination: "/home/agent/workspace" }],
  NetworkSettings: { Networks: { [o.net ?? "sandpipe-int-abc"]: { IPAddress: o.ip ?? "10.89.0.5" } } },
});

describe("resolvePreview", () => {
  it("不配是 undefined；合法配置原样带出", () => {
    expect(resolvePreview(undefined)).toBeUndefined();
    expect(resolvePreview({ port: 5173, command: "pnpm dev --host 0.0.0.0", ttlMinutes: 30 })).toEqual({ port: 5173, command: "pnpm dev --host 0.0.0.0", ttlMinutes: 30 });
    expect(resolvePreview({ port: 3000 })).toEqual({ port: 3000 });
  });
  it("端口、命令、有效期、未知键写错时报出字段路径", () => {
    expect(() => resolvePreview({ port: 0 })).toThrow("preview.port");
    expect(() => resolvePreview({ port: 80, command: " " })).toThrow("preview.command");
    expect(() => resolvePreview({ port: 80, ttlMinutes: 1441 })).toThrow("preview.ttlMinutes");
    expect(() => resolvePreview({ port: 80, host: "x" })).toThrow("host");
    expect(() => resolvePreview([])).toThrow("preview 要是对象");
  });
});

describe("网关参数与路由", () => {
  it("网关名由沙箱名派生", () => {
    expect(previewName("sandcastle-1234-abcd")).toBe("sandpipe-preview-1234-abcd");
  });
  it("token 是 32 字节随机数，哈希是它的 sha256", () => {
    const { token, hash } = newToken();
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(hash).toBe(createHash("sha256").update(token).digest("hex"));
  });
  it("--rm、只映射到 127.0.0.1 的随机端口、加固参数；TOKEN_SHA256 / EXPIRES_AT / TARGET 走 --env-file", () => {
    const { token, hash } = newToken();
    const args = gatewayRunArgs({ name: "sandpipe-preview-x", image: "img", networks: ["sandpipe-egress", "sandpipe-int-abc"], envFile: "/tmp/e/env", issue: "7" });
    const s = args.join(" ");
    expect(args.slice(0, 5)).toEqual(["run", "-d", "--rm", "--name", "sandpipe-preview-x"]);
    expect(s).toContain("--label sandpipe.preview=7");
    expect(s).toContain("--network sandpipe-egress --network sandpipe-int-abc");
    expect(s).toContain("-p 127.0.0.1::8080");
    expect(s).toContain("--cap-drop all --security-opt no-new-privileges --read-only");
    // 三个值落进 --env-file 指到的 0600 文件，不再以 -e K=V 出现在命令行上（#1247）；结尾的 -e 是 node 的脚本参数。
    // The three values land in the 0600 file --env-file points at, no longer as -e K=V on the command line (#1247); the trailing -e is node's script flag.
    expect(args.slice(-7)).toEqual(["--env-file", "/tmp/e/env", "--entrypoint", "node", "img", "-e", GATEWAY_SOURCE]);
    expect(s).not.toContain(`TOKEN_SHA256=${hash}`);
    expect(s).not.toContain("EXPIRES_AT=");
    expect(s).not.toContain("10.0.0.2:5173");
    expect(s).not.toContain(token);
  });
  it("pickSandbox 只认本仓库这个议题的工作区，多个取最新", () => {
    const infos = [
      box("sandcastle-old", "7", { created: "2026-12-01T00:00:00Z" }),
      box("sandcastle-new", "7", { created: "2026-12-01T01:00:00Z" }),
      box("sandcastle-other", "7", { root: "/r/other" }),
      box("sandcastle-70", "70"),
    ];
    expect(pickSandbox(infos, ROOT, "7")?.Name).toBe("sandcastle-new");
    expect(pickSandbox(infos, "/r/other/", "7")?.Name).toBe("sandcastle-other");
    expect(pickSandbox(infos, ROOT, "8")).toBeUndefined();
  });
  it("internal 网络先接 sandpipe-egress；其他网络只接沙箱那张；转发到沙箱 IP", () => {
    expect(gatewayRoute(box("s", "1"), 5173)).toEqual({ networks: ["sandpipe-egress", "sandpipe-int-abc"], target: "10.89.0.5:5173" });
    expect(gatewayRoute(box("s", "1", { net: "podman", ip: "10.88.0.3" }), 80)).toEqual({ networks: ["podman"], target: "10.88.0.3:80" });
    expect(gatewayRoute({ ...box("s", "1"), NetworkSettings: { Networks: {} } }, 80)).toBeUndefined();
  });
});

/** 假 podman：按子命令回放，记下所有调用；run 的 env 文件（#1247）在调用现场读路径、0600 模式和内容。 / A fake podman: answers per subcommand and records every call; a run call's env file (#1247) has its path, 0600 mode and body read at the call site. */
function fakePodman(o: { infos: SandboxInfo[]; probeOk?: boolean; gateways?: string[] }) {
  const calls: string[][] = [];
  const envFiles: { file: string; mode: number; body: string }[] = [];
  const podman = async (args: string[]): Promise<string> => {
    calls.push(args);
    const [cmd] = args;
    if (cmd === "run") {
      const f = args[args.indexOf("--env-file") + 1]!;
      envFiles.push({ file: f, mode: statSync(f).mode & 0o777, body: readFileSync(f, "utf8") });
      return "";
    }
    if (cmd === "ps" && args.includes("-a")) return (o.gateways ?? []).join("\n");
    if (cmd === "ps") return o.infos.map((i) => i.Name).join("\n");
    if (cmd === "inspect") {
      const found = o.infos.filter((i) => args.slice(1).includes(i.Name));
      if (!found.length) throw new Error("no such container");
      return JSON.stringify(found);
    }
    if (cmd === "exec" && args.includes("node")) {
      if (o.probeOk === false) throw new Error("exit 1");
      return "";
    }
    if (cmd === "logs") return "listening\n";
    if (cmd === "port") return "127.0.0.1:41234\n";
    return "";
  };
  return { calls, envFiles, podman };
}

describe("openPreview / closePreview", () => {
  const config = { port: 5173, command: "pnpm dev --host 0.0.0.0" };
  const sleep = async () => {};

  it("起应用、等端口、先删旧网关再起新网关，返回带 token 的本机地址；哈希、到期时间和目标在 0600 的 env 文件里（#1247）", async () => {
    const f = fakePodman({ infos: [box("sandcastle-a1", "7")] });
    const r = await openPreview({ root: ROOT, issue: "7", config, ttlMinutes: 5 }, { podman: f.podman, sleep, now: () => 1_000 });
    expect(r.sandbox).toBe("sandcastle-a1");
    expect(r.gateway).toBe("sandpipe-preview-a1");
    expect(r.expiresAt).toBe(1_000 + 5 * 60_000);
    const token = new URL(r.url).searchParams.get("sandpipe_token")!;
    const hash = createHash("sha256").update(token).digest("hex");
    expect(r.url.startsWith("http://127.0.0.1:41234/?sandpipe_token=")).toBe(true);
    expect(f.calls).toContainEqual(["exec", "-d", "sandcastle-a1", "sh", "-c", "pnpm dev --host 0.0.0.0 > /tmp/sandpipe-preview.log 2>&1"]);
    const rm = f.calls.findIndex((c) => c[0] === "rm" && c.includes("sandpipe-preview-a1"));
    const run = f.calls.findIndex((c) => c[0] === "run");
    expect(rm).toBeGreaterThan(-1);
    expect(run).toBeGreaterThan(rm);
    const runArgs = f.calls[run]!;
    // 命令行上不再有哈希和目标（#1247），三个值都在 run 现场读到的 0600 env 文件里，run 返回后文件已删。
    // Neither the hash nor the target is on the command line anymore (#1247); all three values live in the 0600 env file read at the run call, removed once it returns.
    expect(runArgs).not.toContain(`TOKEN_SHA256=${hash}`);
    expect(runArgs).not.toContain("TARGET=10.89.0.5:5173");
    expect(runArgs.join(" ")).not.toContain(hash);
    expect(runArgs.join(" ")).not.toContain("10.89.0.5:5173");
    expect(runArgs).toContain("localhost/sandcastle:repo");
    expect(f.envFiles).toHaveLength(1);
    expect(f.envFiles[0]!.mode).toBe(0o600);
    expect(f.envFiles[0]!.body).toContain(`TOKEN_SHA256=${hash}`);
    expect(f.envFiles[0]!.body).toContain(`EXPIRES_AT=${1_000 + 5 * 60_000}`);
    expect(f.envFiles[0]!.body).toContain("TARGET=10.89.0.5:5173");
    expect(f.envFiles[0]!.body).not.toContain(token);
    expect(existsSync(f.envFiles[0]!.file)).toBe(false);
  });

  it("网关 run 失败：错误往上抛，env 文件也删掉（#1247）", async () => {
    const f = fakePodman({ infos: [box("sandcastle-a1", "7")] });
    let envFile = "";
    const failing: typeof f.podman = async (args) => {
      if (args[0] === "run") {
        envFile = args[args.indexOf("--env-file") + 1]!;
        throw new Error("podman run failed");
      }
      return f.podman(args);
    };
    await expect(openPreview({ root: ROOT, issue: "7", config }, { podman: failing, sleep })).rejects.toThrow("podman run failed");
    expect(existsSync(envFile)).toBe(false);
  });

  it("没有在跑的沙箱、端口一直不通：报错且不起网关", async () => {
    await expect(openPreview({ root: ROOT, issue: "9", config }, { podman: fakePodman({ infos: [box("sandcastle-a1", "7")] }).podman, sleep })).rejects.toThrow("#9 现在没有在跑的沙箱");
    const f = fakePodman({ infos: [box("sandcastle-a1", "7")], probeOk: false });
    await expect(openPreview({ root: ROOT, issue: "7", config }, { podman: f.podman, sleep })).rejects.toThrow("要监听 0.0.0.0:5173");
    expect(f.calls.some((c) => c[0] === "run")).toBe(false);
  });

  it("撤销只删本仓库这个议题的网关", async () => {
    const f = fakePodman({ infos: [box("sandcastle-a1", "7"), box("sandcastle-b2", "7", { root: "/r/other" })], gateways: ["sandpipe-preview-a1", "sandpipe-preview-b2", "sandpipe-preview-gone"] });
    expect(await closePreview(ROOT, "7", { podman: f.podman })).toBe(1);
    expect(f.calls.filter((c) => c[0] === "rm")).toEqual([["rm", "-f", "sandpipe-preview-a1"]]);
  });

  it("CLI：--ttl=45 等号写法读到 45 分钟，不被静默丢掉按默认 TTL 跑（#1259 评审）", async () => {
    const f = fakePodman({ infos: [box("sandcastle-a1", "7")] });
    const log = console.log;
    console.log = () => {};
    try {
      await preview(["7", "--ttl=45"], { root: ROOT, loadConfig: async () => ({ preview: config }), podman: f.podman, sleep, now: () => 1_000 });
    } finally {
      console.log = log;
    }
    const run = f.calls.find((c) => c[0] === "run")!;
    // EXPIRES_AT 在 run 现场的 env 文件里，不在命令行上（#1247）。 / EXPIRES_AT rides in the env file read at the run call, not on the command line (#1247).
    expect(run).not.toContain(`EXPIRES_AT=${1_000 + 45 * 60_000}`);
    expect(f.envFiles.at(-1)!.body).toContain(`EXPIRES_AT=${1_000 + 45 * 60_000}`);
  });

  it("CLI：--ttl 缺值（末尾或 --ttl=）打用法、退出码 1，不抛错", async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (m: string) => void errs.push(m);
    try {
      await preview(["7", "--ttl"]);
      await preview(["7", "--ttl="]);
      expect(errs.filter((e) => e.includes("用法"))).toHaveLength(2);
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = orig;
      process.exitCode = 0;
    }
  });

  it("CLI：缺议题号或 --ttl 不合法时打用法、退出码 1；没配 preview 时提示", async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (m: string) => void errs.push(m);
    try {
      await preview([]);
      await preview(["7", "--ttl", "0"]);
      expect(errs.filter((e) => e.includes("用法"))).toHaveLength(2);
      await preview(["7"], { loadConfig: async () => undefined });
      expect(errs.at(-1)).toContain("没配 preview");
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = orig;
      process.exitCode = 0;
    }
  });
});

// ---- ECS 沙箱下的预览（E3a-4，#546）：不起网关、不带 token，直接给任务私有 IP 上的地址。 ----
// ---- The preview under the ECS sandbox (E3a-4, #546): no gateway, no token — just the address on the task's private IP. ----
describe("openEcsPreview / ECS 下的 preview（#546）", () => {
  const sleep = async () => {};

  /** 带 findPreviewTask 的假沙箱工厂（previewFinderOf 的鸭子判断只认这个方法）。 / A fake sandbox factory carrying findPreviewTask (previewFinderOf's duck check reads exactly this method). */
  const ecsLike = (ip?: string) => Object.assign(() => ({}), { findPreviewTask: async (_issue: string) => (ip === undefined ? undefined : { ip, taskId: "abc" }) });

  it("找到任务、端口第二次探测才通：返回 http://<私有IP>:<端口>", async () => {
    let n = 0;
    const url = await openEcsPreview({
      issue: "7",
      config: { port: 3000 },
      findTask: async () => ({ ip: "10.0.1.5", taskId: "abc" }),
      probe: async () => ++n === 2,
      sleep,
    });
    expect(url).toBe("http://10.0.1.5:3000");
    expect(n).toBe(2);
  });

  it("配了 command 时经执行服务后台起命令（带令牌头、setsid nohup、shellQuote、cwd），再探测端口（#553）", async () => {
    // 假执行服务：记录 /exec 的头和体，回一行输出加 {exit:0}。 / A fake exec service: records /exec's headers and body, answers one line plus {exit:0}.
    const seen: { auth?: string; cmd?: string; cwd?: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { cmd?: string; cwd?: string };
        seen.push({ auth: req.headers.authorization, cmd: body.cmd, cwd: body.cwd });
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ line: "started" })}\n${JSON.stringify({ hb: 1 })}\n${JSON.stringify({ exit: 0 })}\n`);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    // 令牌写进临时 state 目录；fetch 注入成「任意地址都打到本地假服务」。 / The token goes into a temp state dir; the injected fetch maps any address onto the local fake service.
    const stateEnv = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "preview-state-")) };
    writeEcsToken("abc", "sekret-token", stateEnv);
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const toLocal: typeof fetch = (url, init) => fetch(`${local}${new URL(String(url)).pathname}`, init);
    let probed = 0;
    try {
      const url = await openEcsPreview({
        issue: "7",
        config: { port: 3000, command: "pnpm dev --host 0.0.0.0" },
        findTask: async () => ({ ip: "10.0.1.5", taskId: "abc" }),
        probe: async () => {
          probed++;
          return true;
        },
        sleep,
        stateEnv,
        fetch: toLocal,
      });
      expect(url).toBe("http://10.0.1.5:3000");
      expect(probed).toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0].auth).toBe("Bearer sekret-token");
      expect(seen[0].cwd).toBe("/home/agent/workspace");
      expect(seen[0].cmd).toContain("setsid nohup bash -lc");
      expect(seen[0].cmd).toContain(shellQuote("pnpm dev --host 0.0.0.0"));
      expect(seen[0].cmd).toContain("> /tmp/sandpipe-preview.log 2>&1 < /dev/null &");
    } finally {
      server.close();
      rmSync(stateEnv.XDG_STATE_HOME, { recursive: true, force: true });
    }
  });

  it("配了服务时 CLI 完整路径的 /exec 请求体带上服务连接变量，值与 implement 阶段一致（#565）", async () => {
    // resolveServices 造出 loadProject 校验后的形状（postgres / redis 全默认），ecsServiceEnv 是 implement 阶段 main.ts 用的同一个函数。
    // resolveServices builds the shape loadProject validates into (postgres / redis all defaults); ecsServiceEnv is the very
    // function main.ts uses in the implement phase.
    const services = resolveServices({ postgres: {}, redis: {} }, { custom: false, ecs: true });
    const seen: Record<string, unknown>[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ exit: 0 })}\n`);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const stateEnv = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "preview-state-")) };
    writeEcsToken("abc", "sekret-token", stateEnv);
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const toLocal: typeof fetch = (url, init) => fetch(`${local}${new URL(String(url)).pathname}`, init);
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => void logs.push(m);
    try {
      await preview(["7"], {
        loadConfig: async () => ({ preview: { port: 3000, command: "pnpm dev --host 0.0.0.0" }, sandbox: ecsLike("127.0.0.1"), services }),
        probe: async () => true,
        sleep,
        stateEnv,
        fetch: toLocal,
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].env).toEqual(ecsServiceEnv(services));
      expect(seen[0].env).toEqual({
        DATABASE_URL: "postgres://postgres@localhost:5432/postgres",
        REDIS_URL: "redis://localhost:6379",
        REDIS_PREFIX: "sp:",
      });
      expect(logs.join("\n")).toContain("http://127.0.0.1:3000");
    } finally {
      console.log = orig;
      server.close();
      rmSync(stateEnv.XDG_STATE_HOME, { recursive: true, force: true });
    }
  });

  it("没声明服务（或服务为空）时 /exec 请求体没有 env 键（#565）", async () => {
    const seen: Record<string, unknown>[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ exit: 0 })}\n`);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const stateEnv = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "preview-state-")) };
    writeEcsToken("abc", "sekret-token", stateEnv);
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const toLocal: typeof fetch = (url, init) => fetch(`${local}${new URL(String(url)).pathname}`, init);
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => void logs.push(m);
    try {
      // 不给 services 键（没声明）与给空对象（resolveServices(undefined) 的结果）各跑一遍：请求体都只有 cmd 和 cwd。
      // Run it once without the services key (nothing declared) and once with an empty object (what resolveServices(undefined)
      // yields): both times the body carries cmd and cwd only.
      await preview(["7"], {
        loadConfig: async () => ({ preview: { port: 3000, command: "pnpm dev" }, sandbox: ecsLike("127.0.0.1") }),
        probe: async () => true,
        sleep,
        stateEnv,
        fetch: toLocal,
      });
      await preview(["7"], {
        loadConfig: async () => ({ preview: { port: 3000, command: "pnpm dev" }, sandbox: ecsLike("127.0.0.1"), services: {} }),
        probe: async () => true,
        sleep,
        stateEnv,
        fetch: toLocal,
      });
      expect(seen).toHaveLength(2);
      for (const body of seen) expect(Object.keys(body).sort()).toEqual(["cmd", "cwd"]);
    } finally {
      console.log = orig;
      server.close();
      rmSync(stateEnv.XDG_STATE_HOME, { recursive: true, force: true });
    }
  });

  it("令牌文件缺失时报中文错误、说明原因和路径，错误不含令牌；不执行命令", async () => {
    const stateEnv = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "preview-state-")) };
    let execHit = false;
    const noExec: typeof fetch = () => {
      execHit = true;
      throw new Error("should not be called");
    };
    try {
      await expect(
        openEcsPreview({
          issue: "7",
          config: { port: 3000, command: "pnpm dev" },
          findTask: async () => ({ ip: "10.0.1.5", taskId: "abc" }),
          probe: async () => true,
          sleep,
          stateEnv,
          fetch: noExec,
        }),
      ).rejects.toThrow("令牌文件不存在");
      const err = await openEcsPreview({
        issue: "7",
        config: { port: 3000, command: "pnpm dev" },
        findTask: async () => ({ ip: "10.0.1.5", taskId: "abc" }),
        probe: async () => true,
        sleep,
        stateEnv,
        fetch: noExec,
      }).catch((e: unknown) => String(e));
      expect(err).toContain(join(stateEnv.XDG_STATE_HOME, "sandpipe", "ecs-tokens", "abc"));
      expect(err).toContain("那台机器");
      expect(execHit).toBe(false);
    } finally {
      rmSync(stateEnv.XDG_STATE_HOME, { recursive: true, force: true });
    }
  });

  it("英文文案：令牌文件缺失时错误是英文", async () => {
    setTermLanguage("en", {});
    try {
      const stateEnv = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "preview-state-")) };
      try {
        await expect(
          openEcsPreview({
            issue: "7",
            config: { port: 3000, command: "pnpm dev" },
            findTask: async () => ({ ip: "10.0.1.5", taskId: "abc" }),
            probe: async () => true,
            sleep,
            stateEnv,
          }),
        ).rejects.toThrow(/token file doesn't exist/);
      } finally {
        rmSync(stateEnv.XDG_STATE_HOME, { recursive: true, force: true });
      }
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("/exec 回 401 时报错带状态码、不含令牌", async () => {
    const server = createServer((req, res) => {
      res.writeHead(401).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const stateEnv = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "preview-state-")) };
    writeEcsToken("abc", "sekret-token", stateEnv);
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const toLocal: typeof fetch = (url, init) => fetch(`${local}${new URL(String(url)).pathname}`, init);
    try {
      const err = await openEcsPreview({
        issue: "7",
        config: { port: 3000, command: "pnpm dev" },
        findTask: async () => ({ ip: "10.0.1.5", taskId: "abc" }),
        probe: async () => true,
        sleep,
        stateEnv,
        fetch: toLocal,
      }).catch((e: unknown) => String(e));
      expect(err).toContain("/exec");
      expect(err).toContain("401");
      expect(err).not.toContain("sekret-token");
    } finally {
      server.close();
      rmSync(stateEnv.XDG_STATE_HOME, { recursive: true, force: true });
    }
  });

  it("探测循环有 60 秒总截止：每次探测耗时 2 秒、一直不通时，60 秒内抛错且探测不满 60 次", async () => {
    let clock = 0;
    let probed = 0;
    await expect(
      openEcsPreview({
        issue: "7",
        config: { port: 3000 },
        findTask: async () => ({ ip: "10.0.1.5", taskId: "abc" }),
        probe: async () => {
          probed++;
          return false;
        },
        sleep,
        now: () => (clock += 2000),
      }),
    ).rejects.toThrow("60 秒内连不上");
    expect(probed).toBeLessThan(60);
    expect(probed).toBeGreaterThan(0);
  });

  it("找不到任务时报中文错误", async () => {
    await expect(
      openEcsPreview({ issue: "9", config: { port: 3000 }, findTask: async () => undefined, probe: async () => true, sleep }),
    ).rejects.toThrow("找不到议题 #9 在本仓库正在运行的 ECS 任务");
  });

  it("英文文案：找不到任务时错误是英文", async () => {
    setTermLanguage("en", {});
    try {
      await expect(
        openEcsPreview({ issue: "9", config: { port: 3000 }, findTask: async () => undefined, probe: async () => true, sleep }),
      ).rejects.toThrow(/no running ECS task of this repository for #9/);
    } finally {
      setTermLanguage("zh", {});
    }
  });

  it("CLI：ECS 下 --close 打印说明后正常返回（没有网关可关）", async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => void logs.push(m);
    try {
      await preview(["7", "--close"], { loadConfig: async () => ({ sandbox: ecsLike() }) });
      expect(logs.join("\n")).toContain("ECS 下预览没有网关");
      expect(process.exitCode).toBe(0);
    } finally {
      console.log = orig;
      process.exitCode = 0;
    }
  });

  it("CLI：ECS 下打开预览打印私有 IP 地址，不提 token 和 podman logs", async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (m: string) => void logs.push(m);
    try {
      await preview(["7"], { loadConfig: async () => ({ preview: { port: 3000 }, sandbox: ecsLike("10.0.1.5") }), probe: async () => true, sleep });
      const text = logs.join("\n");
      expect(text).toContain("http://10.0.1.5:3000");
      expect(text).not.toContain("token");
      expect(text).not.toContain("podman");
    } finally {
      console.log = orig;
    }
  });
});

/** 在本机直接跑 GATEWAY_SOURCE，前面放一个回显上游。 / Runs GATEWAY_SOURCE directly on this machine behind an echo upstream. */
describe("网关脚本（真实 node 进程）", () => {
  let upstream: Server;
  let gw: ChildProcess;
  let base = "";
  const { token, hash } = newToken();
  const logs: string[] = [];
  let expireAt = 0;

  // 网关的日志行经 stdout 异步到达，可能晚于响应：轮询等到出现为止（最多 2 秒）。
  // The gateway's log lines arrive asynchronously over stdout, possibly after the response: poll until one shows up (at most 2 seconds).
  const logged = async (needle: string, count = 1): Promise<boolean> => {
    for (let i = 0; i < 100; i++) {
      if (logs.filter((l) => l.includes(needle)).length >= count) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };

  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const req = request(`${base}${path}`, { headers }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });

  // 裸 TCP：把 lines（一行一个请求头，不带结尾的 CRLF）原样发给网关，连接关掉后交回回包的全部字节。http.request 发不出的请求
  // （升级请求、带 TAB 或控制字符的头、同名头出现多行、Latin-1 以外的字节）走这里。
  // Bare TCP: sends lines (one header per line, no trailing CRLF) to the gateway as written and resolves with every response
  // byte once the connection closes. Requests http.request cannot issue (upgrades, headers with TAB or control characters, a header
  // split over several lines, bytes beyond Latin-1) go this way.
  const raw = (lines: string[]) =>
    new Promise<Buffer>((resolve, reject) => {
      const sock = connect({ port: Number(new URL(base).port), host: "127.0.0.1" }, () => {
        sock.write(lines.join("\r\n") + "\r\n\r\n");
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c: Buffer) => chunks.push(c));
      sock.on("close", () => resolve(Buffer.concat(chunks)));
      sock.on("error", reject);
      sock.setTimeout(3_000, () => sock.destroy(new Error("网关没有关连接 / the gateway never closed the connection")));
    });

  // 手写的 WebSocket 升级请求，交回网关转回来的原始文本。 / A hand-written WebSocket upgrade request; resolves with the raw text the gateway relays back.
  const upgrade = (cookie: string) =>
    raw(["GET /ws HTTP/1.1", `Host: ${new URL(base).host}`, "Connection: Upgrade", "Upgrade: websocket", `Cookie: ${cookie}`]).then((b) => b.toString());

  beforeAll(async () => {
    // 上游把网关转过来的 cookie 头回显进正文：<none> 表示没有这个头（和空值分开）。
    // The upstream echoes the cookie header the gateway forwarded into its body: <none> means the header is absent (apart from an empty value).
    const seen = (cookie: string | undefined) => (cookie === undefined ? "<none>" : `[${cookie}]`);
    upstream = createServer((q, r) => r.end(`APP ${q.url} cookie=${seen(q.headers.cookie)}`));
    // 升级请求不进 request 事件：回 101 后在正文里回显，然后关连接。
    // Upgrade requests never reach the request event: answer 101, echo in the body, then close.
    upstream.on("upgrade", (q, sock) => sock.end(`HTTP/1.1 101 Switching Protocols\r\n\r\nUP ${q.url} cookie=${seen(q.headers.cookie)}`));
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const up = (upstream.address() as AddressInfo).port;
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    expireAt = Date.now() + 5_000;
    gw = spawn(process.execPath, ["-e", GATEWAY_SOURCE], { env: { TOKEN_SHA256: hash, EXPIRES_AT: String(expireAt), TARGET: `127.0.0.1:${up}`, PORT: String(port) } });
    gw.stdout!.on("data", (d) => logs.push(...String(d).trim().split("\n")));
    await new Promise<void>((resolve) => {
      const check = () => (logs.some((l) => l.endsWith("listening")) ? resolve() : setTimeout(check, 20));
      check();
    });
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    gw.kill();
    upstream.close();
  });

  it("没 token、错 token 回 401 并记 DENY；对的 token 换 HttpOnly cookie 并跳回去掉 token 的地址", async () => {
    expect((await get("/x")).status).toBe(401);
    expect((await get("/?sandpipe_token=nope")).status).toBe(401);
    const r = await get(`/page?a=1&sandpipe_token=${token}`);
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe("/page?a=1");
    expect(String(r.headers["set-cookie"])).toContain(`sandpipe_preview=${token}; HttpOnly; SameSite=Strict`);
    expect(await logged("DENY GET /x no-token")).toBe(true);
    expect(await logged("DENY GET / bad-token")).toBe(true);
    expect(await logged("AUTH /page")).toBe(true);
  });

  it("带 cookie 转发到应用，转发前去掉预览 cookie、保留应用自己的 cookie", async () => {
    const r = await get("/page?a=1", { cookie: `other=1; sandpipe_preview=${token}` });
    expect(r.status).toBe(200);
    expect(r.body).toBe("APP /page?a=1 cookie=[other=1]");
    expect(await logged("ALLOW GET /page")).toBe(true);
  });

  it("转发前也去掉控制台的会话 cookie sandpipe_ui_*：只看前缀不管端口，应用自己的 cookie 照旧转（HTTP，#1398）", async () => {
    const r = await get("/page?a=1", { cookie: `sandpipe_preview=${token}; sandpipe_ui_4100=a; sandpipe_ui_5200=b; app=1` });
    expect(r.status).toBe(200);
    expect(r.body).toBe("APP /page?a=1 cookie=[app=1]");
  });

  it("除了预览 cookie 只带 sandpipe_ui_* 时，转发给应用的请求不带 cookie 头（HTTP，#1398）", async () => {
    const r = await get("/page", { cookie: `sandpipe_ui_4100=a; sandpipe_preview=${token}; sandpipe_ui_5200=b` });
    expect(r.status).toBe(200);
    expect(r.body).toBe("APP /page cookie=<none>");
  });

  it("WebSocket 升级请求转发前同样去掉 sandpipe_ui_*，上游只收到应用自己的 cookie（#1398）", async () => {
    const res = await upgrade(`sandpipe_preview=${token}; sandpipe_ui_4100=a; app=1; sandpipe_ui_5200=b`);
    expect(res).toBe("HTTP/1.1 101 Switching Protocols\r\n\r\nUP /ws cookie=[app=1]");
  });

  it("WebSocket 升级请求只带预览 cookie 和 sandpipe_ui_* 时，上游收不到 cookie 头（#1398）", async () => {
    const res = await upgrade(`sandpipe_ui_4100=a; sandpipe_preview=${token}; sandpipe_ui_5200=b`);
    expect(res).toBe("HTTP/1.1 101 Switching Protocols\r\n\r\nUP /ws cookie=<none>");
  });

  it("控制台真实发出来的会话 cookie 过网关也被剥掉、不转给应用（#1398）：网关脚本引不到控制台的模块，前缀两边各写一份，哪一边改名漏了另一边这条就红", async () => {
    // 起一个真的控制台，照浏览器第一次打开链接的样子换出会话 cookie，原样带给网关。
    // Start a real console, take the session cookie the way a browser gets it on first opening the link, and hand it to the gateway as is.
    const root = mkdtempSync(join(tmpdir(), "sandpipe-preview-ui-"));
    const c = await startConsole({ root, port: 0 });
    try {
      const consoleToken = new URL(c.url).searchParams.get("token");
      const auth = await fetch(`http://127.0.0.1:${c.port}/?token=${consoleToken}`, { redirect: "manual" });
      const session = (auth.headers.get("set-cookie") ?? "").split(";")[0];
      expect(session).not.toBe("");
      const r = await get("/page", { cookie: `sandpipe_preview=${token}; ${session}` });
      expect(r.status).toBe(200);
      expect(r.body).toBe("APP /page cookie=<none>");
    } finally {
      await c.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("奇形怪状的 Cookie 头也不漏：TAB 和多余空白分隔、空段、反斜杠、近形字符、超长都不影响剥离；前缀带下划线、大小写敏感，不相干的 cookie 不误删（#1398）", async () => {
    // 上游按「一个字节一个字符」读请求头、再按 UTF-8 写回正文：请求里的多字节字符到了回显里就是这副样子。
    // The upstream reads request headers one byte per char and writes the body back as UTF-8: multi-byte chars from the request look like this in the echo.
    // 长得像的名字不是控制台那枚 cookie：浏览器按存下来的名字原样发，一枚 cookie 占一段，所以只认前缀，不认「像」。
    // A look-alike name is not the console's cookie: the browser sends each stored name verbatim, one cookie per segment, so only the
    // exact prefix counts, never a resemblance.
    const echoed = (s: string) => Buffer.from(s, "utf8").toString("latin1");
    const keep = "app=1; sandpipe_uix=2; sandpipe_ui=3; Sandpipe_ui_4100=4; ѕandpipe_ui_4100=5";
    const long = `${Array.from({ length: 200 }, (_, i) => `sandpipe_ui_${i}=${"x".repeat(40)}`).join("; ")}; app=1`;
    const cases: [string, string][] = [
      [`sandpipe_preview=${token};\t sandpipe_ui_4100=a ;\t app=1  ;\tsandpipe_ui_5200=b\t`, "cookie=[app=1]"],
      [`sandpipe_preview=${token}; ; sandpipe_ui_4100=a; `, "cookie=<none>"],
      [`app=a\\b; sandpipe_preview=${token}; sandpipe_ui_4100=\\x`, "cookie=[app=a\\b]"],
      [`sandpipe_preview=${token}; ${keep}`, `cookie=[${echoed(keep)}]`],
      [`sandpipe_preview=${token}; ${long}`, "cookie=[app=1]"],
    ];
    for (const [cookie, want] of cases) {
      const res = (await raw(["GET /page HTTP/1.1", `Host: ${new URL(base).host}`, "Connection: close", `Cookie: ${cookie}`])).toString();
      expect(res.slice(0, 60), cookie.slice(0, 60)).toMatch(/^HTTP\/1\.1 200/);
      expect(res, cookie.slice(0, 60)).toContain(`APP /page ${want}`);
    }
  });

  it("Cookie 头分成两行也剥：控制台 cookie 单独在一行、应用自己的 cookie 在另一行，HTTP 和升级两条路径都只转应用自己的（#1398）", async () => {
    const host = new URL(base).host;
    const http = (
      await raw(["GET /page HTTP/1.1", `Host: ${host}`, "Connection: close", "Cookie: sandpipe_ui_4100=a; sandpipe_ui_5200=b", `Cookie: sandpipe_preview=${token}`, "Cookie: app=1"])
    ).toString();
    expect(http).toContain("APP /page cookie=[app=1]");
    const ws = (
      await raw(["GET /ws HTTP/1.1", `Host: ${host}`, "Connection: Upgrade", "Upgrade: websocket", `Cookie: sandpipe_preview=${token}`, "Cookie: sandpipe_ui_4100=a", "Cookie: app=1"])
    ).toString();
    expect(ws).toBe("HTTP/1.1 101 Switching Protocols\r\n\r\nUP /ws cookie=[app=1]");
  });

  it("Cookie 头里夹控制字符（CRLF 折行、NUL、DEL）、想把 sandpipe_ui_* 藏过去的请求过不了网关：回 400，不转发给应用（#1398）", async () => {
    // TAB 和空格以外的 C0 控制字符、还有 DEL，在解析请求头这一步就被拒了（网关用的是 Node 的 HTTP 解析器，没开宽松选项），
    // 到不了 strip。这条守住的就是这一点——哪天解析放宽，这里先红。
    // C0 control characters other than TAB and SP, plus DEL, are refused while the request headers are parsed (the gateway runs Node's
    // HTTP parser with no lenient option) and never reach strip. This case pins exactly that — if parsing is ever loosened, it goes red first.
    const cases: string[][] = [
      [`Cookie: sandpipe_preview=${token};`, " sandpipe_ui_4100=a; app=1"],
      [`Cookie: sandpipe_preview=${token};\u0000 sandpipe_ui_4100=a; app=1`],
      [`Cookie: sandpipe_preview=${token};\u007f sandpipe_ui_4100=a; app=1`],
    ];
    for (const cookie of cases) {
      const res = (await raw(["GET /page HTTP/1.1", `Host: ${new URL(base).host}`, "Connection: close", ...cookie])).toString();
      expect(res.slice(0, 40)).toMatch(/^HTTP\/1\.1 400/);
      expect(res).not.toContain("APP ");
    }
  });

  it("到期后带 cookie 或 token 都回 410 并记 EXPIRED", async () => {
    await new Promise((r) => setTimeout(r, Math.max(0, expireAt - Date.now()) + 50));
    expect((await get("/page", { cookie: `sandpipe_preview=${token}` })).status).toBe(410);
    expect((await get(`/?sandpipe_token=${token}`)).status).toBe(410);
    expect(await logged("EXPIRED", 2)).toBe(true);
  }, 10_000);
});
