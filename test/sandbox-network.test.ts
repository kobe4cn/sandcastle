// 沙箱网络策略（S04b，#219）：白名单组成、代理容器参数、代理脚本的放行与拒绝、出口就绪流程。四类绕过与真实小议题的证据见 PR。
// Sandbox network policy (S04b, #219): allow-list composition, proxy container args, the proxy script's allow / deny, the egress setup flow. Evidence for the four bypasses and a real small ticket is in the PR.
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { allowList, BASE_ALLOW, egressNames, EGRESS_NETWORK, ensureEgress, extraHosts, hostOf, networkScope, PROXY_PORT, PROXY_SOURCE, proxyEnv, proxyRunArgs, resetEgressForTest, startHostProxy } from "../src/sandbox/network.ts";
import { runArgs } from "../src/sandbox/podman.ts";
import { setTermLanguage } from "../src/term.ts";

describe("hostOf", () => {
  it("认 https、ssh:// 和 scp 三种写法，主机名转小写", () => {
    expect(hostOf("https://open.BigModel.cn/api/anthropic")).toBe("open.bigmodel.cn");
    expect(hostOf("ssh://git@gitlab.example.com:2222/a/b.git")).toBe("gitlab.example.com");
    expect(hostOf("git@github.com:kobe4cn/sandcastle.git")).toBe("github.com");
    expect(hostOf("https://user:tok@git.corp.io/x.git")).toBe("git.corp.io");
  });

  it("不是 URL 返回 undefined", () => {
    expect(hostOf("not a url")).toBeUndefined();
    expect(hostOf("")).toBeUndefined();
  });
});

describe("extraHosts / allowList", () => {
  const models = JSON.stringify({ profiles: { a: { env: { ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic" } }, b: {}, c: { env: { ANTHROPIC_BASE_URL: 3 } } } });
  const remotes = "origin\tgit@github.com:o/r.git (fetch)\norigin\tgit@github.com:o/r.git (push)\nmirror\thttps://git.corp.io/o/r.git (fetch)\n";

  it("取 models.json 的 ANTHROPIC_BASE_URL 和 remote 主机，去重排序", () => {
    expect(extraHosts(models, remotes)).toEqual(["git.corp.io", "github.com", "open.bigmodel.cn"]);
  });

  it("models.json 缺失或读不懂只看 remote", () => {
    expect(extraHosts(undefined, remotes)).toEqual(["git.corp.io", "github.com"]);
    expect(extraHosts("{", "")).toEqual([]);
  });

  it("allowList：固定白名单在前，已覆盖的主机不重复", () => {
    const list = allowList(["github.com", "api.anthropic.com", "open.bigmodel.cn"]);
    expect(list.slice(0, BASE_ALLOW.length)).toEqual([...BASE_ALLOW]);
    expect(list.slice(BASE_ALLOW.length)).toEqual(["open.bigmodel.cn"]);
  });
});

describe("代理容器参数", () => {
  it("proxyRunArgs：先普通网络后 internal，非 root、无 capability、只读根、有限额，ALLOW/PORT 走 --env-file，脚本经 node -e 传入", () => {
    const args = proxyRunArgs({ proxy: "sandpipe-egress-x", network: "sandpipe-int-x", image: "sandcastle:repo", allow: ["a.com", ".b.com"], envFile: "/tmp/e/env" });
    expect(args.join(" ")).toContain(`--network ${EGRESS_NETWORK} --network sandpipe-int-x`);
    expect(args.join(" ")).toContain("--user 1000:1000 --cap-drop all --security-opt no-new-privileges --read-only");
    // 白名单和端口不再以 -e K=V 出现在命令行上（#1247）；结尾的 -e 是 node 的脚本参数，不动。 / The allow-list and port no longer
    // appear as -e K=V on the command line (#1247); the trailing -e is node's script flag and stays.
    expect(args.slice(-7)).toEqual(["--env-file", "/tmp/e/env", "--entrypoint", "node", "sandcastle:repo", "-e", PROXY_SOURCE]);
    expect(args).not.toContain("ALLOW=a.com,.b.com");
    expect(args).not.toContain(`PORT=${PROXY_PORT}`);
    // 容器版代理不传 HOST（仍监听容器里的全部网卡，#560 只收窄宿主机版）。 / The container proxy passes no HOST
    // (it still listens on every interface inside its container; #560 narrows only the host version).
    expect(args.some((a) => a.startsWith("HOST="))).toBe(false);
  });

  it("proxyEnv：大小写两套，本机地址不走代理", () => {
    const env = proxyEnv("p");
    expect(env.HTTPS_PROXY).toBe("http://p:3128");
    expect(env.https_proxy).toBe("http://p:3128");
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
  });

  it("沙箱容器的 runArgs 只接给定的网络；不给就不加 --network", () => {
    const base = { name: "sandcastle-x", image: "img", workdir: "/w", envFile: "/tmp/sandpipe-env-x/env", mounts: [] };
    expect(runArgs({ ...base, network: "sandpipe-int-x" }).join(" ")).toContain("--network sandpipe-int-x");
    expect(runArgs(base)).not.toContain("--network");
  });

  it("egressNames 按仓库路径区分项目", () => {
    expect(egressNames("/a").proxy).not.toBe(egressNames("/b").proxy);
    expect(egressNames("/a")).toEqual(egressNames("/a"));
  });
});

describe("PROXY_SOURCE（本机起一份）", () => {
  let proc: ChildProcess;
  const port = 39000 + Math.floor(Math.random() * 1000);
  beforeAll(async () => {
    proc = spawn(process.execPath, ["-e", PROXY_SOURCE], { env: { ...process.env, ALLOW: "api.example.com,.allowed.test", PORT: String(port), HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => proc.stdout!.on("data", (d: Buffer) => d.toString().includes("listening") && resolve()));
  });
  afterAll(() => proc.kill());

  const connect = (target: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "CONNECT", path: target });
      req.on("connect", (res, sock) => {
        sock.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });

  it.each([
    ["不在白名单的域名", "evil.example.org:443"],
    ["白名单域名的非 443 端口", "api.example.com:22"],
    ["直接 IPv4", "1.1.1.1:443"],
    ["直接 IPv6", "[2606:4700::1111]:443"],
    ["后缀相似但不是子域名", "notallowed.test:443"],
  ])("拒绝 CONNECT：%s", async (_label, target) => {
    expect(await connect(target)).toBe(403);
  });

  it("普通 HTTP 请求一律 403", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "http://api.example.com/" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });
});

describe("ensureEgress", () => {
  beforeEach(() => resetEgressForTest());
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), "egress-"));
    mkdirSync(join(root, ".sandcastle"));
    writeFileSync(join(root, ".sandcastle", "models.json"), JSON.stringify({ profiles: { g: { env: { ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/x" } } } }));
    return root;
  };

  it("缺网络就建，先删后建代理，等到 listening；同一进程只做一次；ALLOW/PORT 在 0600 的 env 文件里（#1247）", async () => {
    const calls: string[] = [];
    // run 现场读 env 文件：文件只在 run 调用期间存在。 / The env file is read at the run call: it exists only during the call.
    let envFile: { file: string; mode: number; body: string } | undefined;
    const podman = async (args: string[]) => {
      calls.push(args.slice(0, 3).join(" "));
      if (args[0] === "run") {
        const f = args[args.indexOf("--env-file") + 1]!;
        envFile = { file: f, mode: statSync(f).mode & 0o777, body: readFileSync(f, "utf8") };
        return "";
      }
      if (args[0] === "network" && args[1] === "exists") throw new Error("no");
      return args[0] === "logs" ? "listening\n" : "";
    };
    const root = repo();
    const created: string[] = [];
    const [a, b] = await Promise.all([
      ensureEgress(podman, { hostRepoPath: root, image: "img", onCreated: (p) => created.push(p) }),
      ensureEgress(podman, { hostRepoPath: root, image: "img" }),
    ]);
    expect(a).toBe(b);
    expect(a.allow).toContain("open.bigmodel.cn");
    const { network, proxy } = egressNames(root);
    expect(calls).toEqual([
      `network exists ${EGRESS_NETWORK}`, `network create ${EGRESS_NETWORK}`,
      `network exists ${network}`, "network create --internal",
      `rm -f ${proxy}`, `run -d --name`, `logs ${proxy}`,
    ]);
    expect(created).toEqual([proxy]);
    // 白名单和端口落在 run 现场的 0600 env 文件里，run 返回后已删（#1247）。 / The allow-list and port land in the 0600 env file read at the run call, removed once it returns (#1247).
    expect(envFile!.mode).toBe(0o600);
    expect(envFile!.body).toContain(`ALLOW=${a.allow.join(",")}`);
    expect(envFile!.body).toContain(`PORT=${PROXY_PORT}`);
    expect(existsSync(envFile!.file)).toBe(false);
  });

  it("代理起不来时报错并清掉缓存，下次重试；失败路径的 env 文件也删掉（#1247）", async () => {
    setTermLanguage("zh");
    let runs = 0;
    let envFile = "";
    const podman = async (args: string[]) => {
      if (args[0] === "run") {
        runs++;
        envFile = args[args.indexOf("--env-file") + 1]!;
        throw new Error("podman run failed");
      }
      return "";
    };
    const root = repo();
    await expect(ensureEgress(podman, { hostRepoPath: root, image: "img" })).rejects.toThrow("podman run failed");
    await expect(ensureEgress(podman, { hostRepoPath: root, image: "img" })).rejects.toThrow("podman run failed");
    expect(runs).toBe(2);
    expect(existsSync(envFile)).toBe(false);
  });
});

// ---- startHostProxy（ECS 宿主机代理，#556）：用假 spawn 测，不起真实子进程。 ----
// ---- startHostProxy (the ECS host proxy, #556): tested with a fake spawn, never a real child. ----

// 假子进程：EventEmitter 加 stdout / stderr，可选地在下一拍打 listening 或退出。 / A fake child: an EventEmitter with
// stdout / stderr that optionally prints listening or exits on the next microtask tick.
function fakeChild(opts: { listen?: boolean; exit?: number; stderr?: string } = {}) {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
  queueMicrotask(() => {
    if (opts.stderr) child.stderr.emit("data", Buffer.from(opts.stderr));
    if (opts.exit !== undefined) child.emit("exit", opts.exit);
    if (opts.listen) child.stdout.emit("data", Buffer.from("listening\n"));
  });
  return child;
}

describe("startHostProxy（#556）", () => {
  beforeEach(() => resetEgressForTest());
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), "hostproxy-"));
    mkdirSync(join(root, ".sandcastle"));
    writeFileSync(join(root, ".sandcastle", "models.json"), JSON.stringify({ profiles: { g: { env: { ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/x" } } } }));
    return root;
  };
  // 记录型假 spawn。 / A recording fake spawn.
  const spawner = (child: () => ReturnType<typeof fakeChild>) => {
    const calls: { file: string; args: string[]; env: Record<string, string | undefined> }[] = [];
    const fn = (file: string, args: string[], opts: { env?: Record<string, string | undefined> }) => {
      calls.push({ file, args, env: opts.env ?? {} });
      return child();
    };
    return { calls, fn: fn as unknown as typeof import("node:child_process").spawn };
  };

  it("等 stdout 打出 listening 才返回；ALLOW 是项目白名单、PORT 是 PROXY_PORT、HOST 是传入的地址（#560 只绑它），脚本经 node -e 传入", async () => {
    setTermLanguage("zh");
    const { calls, fn } = spawner(() => fakeChild({ listen: true }));
    const r = await startHostProxy({ hostRepoPath: repo(), host: "10.0.0.9", spawn: fn });
    expect(r).toEqual({ port: 3128 });
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe(process.execPath);
    expect(calls[0].args).toEqual(["-e", PROXY_SOURCE]);
    expect(calls[0].env.PORT).toBe(String(PROXY_PORT));
    // HOST 进子进程环境变量，PROXY_SOURCE 的 listen 只绑这个地址（#560）。 / HOST rides into the child env and
    // PROXY_SOURCE's listen binds only that address (#560).
    expect(calls[0].env.HOST).toBe("10.0.0.9");
    expect(calls[0].env.ALLOW).toContain(".anthropic.com"); // BASE_ALLOW 照进白名单。 / BASE_ALLOW rides along.
    expect(calls[0].env.ALLOW).toContain("open.bigmodel.cn"); // models.json 的额外主机。 / the extra host from models.json.
  });

  it("同一进程只起一次；失败清掉缓存，下次重试", async () => {
    const first = spawner(() => fakeChild({ listen: true }));
    const root = repo();
    const a = await startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: first.fn });
    // 第二次给了会在被调时抛错的 spawn 也不该走到 spawn：命中缓存。 / The second call hands in a spawn that would
    // throw when called and still must not get there: the cache answers.
    const second = spawner(() => {
      throw new Error("second spawn must not happen");
    });
    const b = await startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: second.fn });
    expect(a).toBe(b);
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    // 失败清缓存要换个干净的缓存起点。 / The cache-clear-on-failure part needs a fresh cache.
    resetEgressForTest();
    const failing = spawner(() => fakeChild({ exit: 1, stderr: "EADDRINUSE: 3128 被占用\n" }));
    await expect(startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: failing.fn })).rejects.toThrow("EADDRINUSE");
    await expect(startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: failing.fn })).rejects.toThrow("EADDRINUSE");
    expect(failing.calls).toHaveLength(2);
  });

  it("提前退出时报错带 stderr 末尾（中英）；error 事件同样报错", async () => {
    setTermLanguage("zh");
    const zh = spawner(() => fakeChild({ exit: 1, stderr: "x".repeat(500) + "EADDRINUSE\n" }));
    await expect(startHostProxy({ hostRepoPath: repo(), host: "10.0.0.9", spawn: zh.fn })).rejects.toThrow(/EADDRINUSE/);
    setTermLanguage("en", {});
    const en = spawner(() => fakeChild({ exit: 1, stderr: "boom\n" }));
    await expect(startHostProxy({ hostRepoPath: repo(), host: "10.0.0.9", spawn: en.fn })).rejects.toThrow(/boom/);
    setTermLanguage("zh", {});
  });

  // ---- 就绪后子进程退出（#560）：清缓存、打中英告警，下次建沙箱重起。 ----
  // ---- The child exiting after readiness (#560): the cache drops, a bilingual warning prints, the next creation restarts it. ----

  it("就绪后子进程退出：清缓存、打告警，下次 startHostProxy 重新 spawn（中英告警带退出码）（#560）", async () => {
    // spawner 每次返回新子进程并留引用，供手动 emit exit。 / The spawner hands out a fresh child each time and
    // keeps the reference for a manual exit.
    const children: ReturnType<typeof fakeChild>[] = [];
    const { calls, fn } = spawner(() => {
      const c = fakeChild({ listen: true });
      children.push(c);
      return c;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const root = repo();
      setTermLanguage("zh");
      await startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: fn });
      children[0]!.emit("exit", 1);
      await startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: fn });
      expect(calls).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("宿主机白名单代理子进程退出");
      expect(String(warn.mock.calls[0]?.[0])).toContain("退出码 1");
      expect(String(warn.mock.calls[0]?.[0])).toContain("下次建沙箱会重起代理");
      // 英文告警。 / The English warning.
      setTermLanguage("en", {});
      children[1]!.emit("exit", 3);
      await startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: fn });
      expect(calls).toHaveLength(3);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(String(warn.mock.calls[1]?.[0])).toContain("the host allow-list proxy child exited");
      expect(String(warn.mock.calls[1]?.[0])).toContain("code 3");
      expect(String(warn.mock.calls[1]?.[0])).toContain("restarts the proxy");
    } finally {
      warn.mockRestore();
      setTermLanguage("zh", {});
    }
  });

  it("旧子进程在新子进程就绪后才退出：不清新一轮的缓存，第三次调用不再 spawn（#560）", async () => {
    const children: ReturnType<typeof fakeChild>[] = [];
    const { calls, fn } = spawner(() => {
      const c = fakeChild({ listen: true });
      children.push(c);
      return c;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const root = repo();
      await startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: fn });
      // 第一轮退出清缓存，第二轮重起并就绪。 / The first round's exit drops the cache; the second starts and turns ready.
      children[0]!.emit("exit", 1);
      await startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: fn });
      // 此时当前子进程是 children[1]，旧子进程 children[0] 的迟到退出不能清掉它。 / The current child is now
      // children[1]; the old child's (children[0]) late exit must not clear it.
      children[0]!.emit("exit", 1);
      await startHostProxy({ hostRepoPath: root, host: "10.0.0.9", spawn: fn });
      expect(calls).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("networkScope", () => {
  it("default 带高风险，internal 列白名单", () => {
    setTermLanguage("zh");
    expect(networkScope("default", [])).toMatchObject({ high: true, text: expect.stringContaining("host.containers.internal") });
    const s = networkScope("internal", ["a.com", ".b.com"]);
    expect(s.high).toBe(false);
    expect(s.text).toContain("2 项：a.com、.b.com");
  });
});
