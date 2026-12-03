// assets/ecs-exec-server.mjs（ECS 任务里的执行服务，E1b，#496）的本机行为测试：起真实子进程、走 HTTP 断言鉴权、exec 流、文件与 tar 路由，以及缺令牌退出、SIGTERM 快退。
// Local behavior tests for assets/ecs-exec-server.mjs (the in-task exec service, E1b, #496): spawn the real script and assert auth, exec streaming, the file and tar routes over HTTP, plus exit on a missing token and a fast SIGTERM shutdown.
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../assets/ecs-exec-server.mjs", import.meta.url));
const TOKEN = "test-token-496";
const TOKEN_SHA256 = createHash("sha256").update(TOKEN).digest("hex");

// HOME 与 PATH 都指向临时目录：login profile 不打印东西；假 sudo 只在 sudo 用例里被看到。
// HOME and PATH both point into temp dirs: the login profile prints nothing, and the fake sudo is visible only to the sudo case.
const home = mkdtempSync(join(tmpdir(), "ecs-exec-home-"));
const fakeBin = join(home, "bin");
mkdirSync(fakeBin, { recursive: true });
// 假 sudo（本机和门槛镜像都没装真 sudo）：把收到的参数打到 stderr 证明是 -n bash -lc …，去掉 -n 后照常执行。
// Fake sudo (neither this machine nor the gate image ships a real one): prints the received args to stderr proving they are "-n bash -lc …", drops -n, then runs the rest.
const fakeSudo = join(fakeBin, "sudo");
writeFileSync(fakeSudo, '#!/bin/sh\necho "SUDO_ARGS $*" >&2\nshift\nexec "$@"\n');
chmodSync(fakeSudo, 0o755);

// 子进程环境：只给最小变量，避免外面的环境（NODE_OPTIONS 之类）渗进去。
// Child-process env: minimal vars only, so nothing from the outer environment (NODE_OPTIONS and friends) leaks in.
function serverEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: `${fakeBin}:${process.env.PATH ?? ""}`, HOME: home, ...extra };
}

// 等子进程 stdout 打出就绪行 {"listening":<port>}（SANDPIPE_EXEC_PORT=0 时端口随机，免先占后放的竞争），返回实际端口。
// Wait for the child's stdout readiness line {"listening":<port>} (the port is random with SANDPIPE_EXEC_PORT=0, avoiding a grab-then-release race) and return the real port.
function waitListening(child: ChildProcessWithoutNullStreams): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("exec server never reported listening")), 15_000);
    child.stdout.on("data", (d: Buffer) => {
      const m = /"listening":(\d+)/.exec(String(d));
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`exec server exited before listening: ${code}`));
    });
  });
}

// 收掉子进程并等它退出，别留孤儿拖住 vitest。
// Kill the child and wait for its exit so no orphan keeps vitest alive.
function killAndWait(child: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done();
    }, 5_000);
    child.on("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill();
  });
}

let server: ChildProcessWithoutNullStreams;
let base = "";

beforeAll(async () => {
  server = spawn(process.execPath, [SCRIPT], {
    env: serverEnv({ SANDPIPE_EXEC_PORT: "0", SANDPIPE_EXEC_TOKEN_SHA256: TOKEN_SHA256 }),
  });
  base = `http://127.0.0.1:${await waitListening(server)}`;
}, 30_000);

afterAll(async () => {
  await killAndWait(server);
});

const auth = { authorization: `Bearer ${TOKEN}` };

// POST /exec，把 NDJSON 响应折成 {lines, exit}：{"line":…} 进 lines、保序，{"exit":…} 记退出码；格式不对的行直接抛。
// POST /exec and fold the NDJSON response into {lines, exit}: {"line":…} go into lines in order, {"exit":…} records the exit code; a malformed line throws.
async function exec(body: unknown): Promise<{ lines: string[]; exit?: number; status: number }> {
  const res = await fetch(`${base}/exec`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  const text = await res.text();
  const lines: string[] = [];
  let exit: number | undefined;
  for (const raw of text.split("\n")) {
    if (!raw) continue;
    const obj: unknown = JSON.parse(raw);
    if (typeof obj !== "object" || obj === null) throw new Error(`bad NDJSON line: ${raw}`);
    if ("exit" in obj && typeof obj.exit === "number") exit = obj.exit;
    else if ("line" in obj && typeof obj.line === "string") lines.push(obj.line);
    else throw new Error(`bad NDJSON line: ${raw}`);
  }
  return { lines, exit, status: res.status };
}

describe("ECS 任务里的执行服务", () => {
  it("错误令牌与无令牌都 401，/health 也要鉴权", async () => {
    const bad = await fetch(`${base}/health`, { headers: { authorization: "Bearer wrong" } });
    expect(bad.status).toBe(401);
    const none = await fetch(`${base}/health`);
    expect(none.status).toBe(401);
  });

  it("GET /health 用正确令牌返回 {ok:true}", async () => {
    const res = await fetch(`${base}/health`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("exec 把 stdin 喂给命令：cat 原样回显", async () => {
    const r = await exec({ cmd: "cat", stdin: "hello-stdin-496" });
    expect(r.status).toBe(200);
    expect(r.lines).toContain("hello-stdin-496");
    expect(r.exit).toBe(0);
  });

  it("exec 逐行发 stdout、stderr 和末尾不完整的行，最后是退出码", async () => {
    const r = await exec({ cmd: "echo a; echo b >&2; printf c; exit 7" });
    expect(r.exit).toBe(7);
    expect(r.lines).toContain("a");
    expect(r.lines).toContain("b");
    expect(r.lines).toContain("c");
    // stdout 内部顺序 a 在 c 前（b 走另一路，不卡先后）。 / stdout keeps its own order: a before c (b arrives on a different stream, no order asserted).
    expect(r.lines.indexOf("a")).toBeLessThan(r.lines.indexOf("c"));
  });

  it("exec 的 stdout 逐行顺序保持", async () => {
    const r = await exec({ cmd: "printf 'seq-1\\nseq-2\\nseq-3\\n'" });
    expect(r.lines.filter((l) => l.startsWith("seq-"))).toEqual(["seq-1", "seq-2", "seq-3"]);
    expect(r.exit).toBe(0);
  });

  it("exec 的 cwd 生效", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ecs-exec-cwd-"));
    const r = await exec({ cmd: "pwd", cwd: dir });
    expect(r.lines).toContain(realpathSync(dir));
    expect(r.exit).toBe(0);
  });

  it("exec 的 env 随请求生效，并保留服务自己的环境", async () => {
    // 请求 env 里的变量能被命令看到；服务进程自己的变量（HOME）还在，即合并不是替换。
    // A variable from the request env is visible to the command; the service's own (HOME) survives — a merge, not a replace.
    const r = await exec({ cmd: 'printf "%s\\n%s\\n" "$EC_FROM_REQ" "${HOME:-}"', env: { EC_FROM_REQ: "yes-env-496" } });
    expect(r.status).toBe(200);
    expect(r.lines[0]).toBe("yes-env-496");
    expect(r.lines[1]).toBe(home);
    expect(r.exit).toBe(0);
  });

  it("exec 的 env 类型不对回 400", async () => {
    // 不是对象、或值里有非字符串，都按坏请求处理。 / Not an object, or a non-string value in it — both are bad requests.
    const notObject = await exec({ cmd: "true", env: "nope" });
    expect(notObject.status).toBe(400);
    const badValue = await exec({ cmd: "true", env: { A: 1 } });
    expect(badValue.status).toBe(400);
  });

  it("exec 的 sudo 为真时用 sudo -n bash -lc", async () => {
    const r = await exec({ cmd: "echo via-sudo-496", sudo: true });
    expect(r.exit).toBe(0);
    expect(r.lines).toContain("via-sudo-496");
    expect(r.lines.some((l) => /^SUDO_ARGS -n bash -lc /.test(l))).toBe(true);
  });

  it("POST /exec 坏 JSON 回 400，未知路由回 404", async () => {
    const bad = await fetch(`${base}/exec`, { method: "POST", headers: auth, body: "not json" });
    expect(bad.status).toBe(400);
    const unknown = await fetch(`${base}/nope`, { headers: auth });
    expect(unknown.status).toBe(404);
  });

  it("PUT /file 自动建父目录写入，GET 读回一致，不存在 404", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ecs-exec-file-"));
    const p = join(dir, "sub", "dir", "file.txt");
    const body = "hello file\nsecond line\n";
    const put = await fetch(`${base}/file?path=${encodeURIComponent(p)}`, { method: "PUT", headers: auth, body });
    expect(put.status).toBe(200);
    expect(readFileSync(p, "utf8")).toBe(body);
    const got = await fetch(`${base}/file?path=${encodeURIComponent(p)}`, { headers: auth });
    expect(got.status).toBe(200);
    expect(await got.text()).toBe(body);
    const missing = await fetch(`${base}/file?path=${encodeURIComponent(join(dir, "nope.txt"))}`, { headers: auth });
    expect(missing.status).toBe(404);
  });

  it("PUT /tar 把 tar 流解到目录，内容与源一致", async () => {
    const src = mkdtempSync(join(tmpdir(), "ecs-exec-src-"));
    mkdirSync(join(src, "nested"));
    writeFileSync(join(src, "top.txt"), "top");
    writeFileSync(join(src, "nested", "inner.txt"), "inner");
    const dest = mkdtempSync(join(tmpdir(), "ecs-exec-dest-"));
    const put = await fetch(`${base}/tar?path=${encodeURIComponent(dest)}`, {
      method: "PUT",
      headers: auth,
      body: execFileSync("tar", ["-c", "-C", src, "."]),
    });
    expect(put.status).toBe(200);
    expect(readFileSync(join(dest, "top.txt"), "utf8")).toBe("top");
    expect(readFileSync(join(dest, "nested", "inner.txt"), "utf8")).toBe("inner");
  });

  it("缺 SANDPIPE_EXEC_TOKEN_SHA256 时进程非零退出并说明原因", () => {
    const r = spawnSync(process.execPath, [SCRIPT], { env: serverEnv() });
    expect(r.status).not.toBe(0);
    expect(r.status).not.toBeNull();
    expect(String(r.stderr)).toContain("SANDPIPE_EXEC_TOKEN_SHA256");
  });

  it("就绪后收到 SIGTERM 1 秒内退出", async () => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: serverEnv({ SANDPIPE_EXEC_PORT: "0", SANDPIPE_EXEC_TOKEN_SHA256: TOKEN_SHA256 }),
    });
    try {
      await waitListening(child);
    } catch (e) {
      await killAndWait(child);
      throw e;
    }
    const start = Date.now();
    child.kill("SIGTERM");
    await new Promise<void>((done) => child.on("exit", () => done()));
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it("静默命令运行期间每隔心跳间隔发一行 {\"hb\":1}，exit 是最后一行（#538）", async () => {
    // 单独起服务：心跳间隔注入成 100 毫秒，0.5 秒的 sleep 不产生输出，靠心跳行保住连接（客户端 undici 默认 300 秒超时）。
    // A separate service: the heartbeat interval is injected as 100 ms and a 0.5 s sleep prints nothing, so only the
    // heartbeat lines keep the connection alive (undici's client defaults to a 300 s timeout).
    const child = spawn(process.execPath, [SCRIPT], {
      env: serverEnv({ SANDPIPE_EXEC_PORT: "0", SANDPIPE_EXEC_TOKEN_SHA256: TOKEN_SHA256, SANDPIPE_EXEC_HEARTBEAT_MS: "100" }),
    });
    let url: string;
    try {
      url = `http://127.0.0.1:${await waitListening(child)}`;
    } catch (e) {
      await killAndWait(child);
      throw e;
    }
    try {
      // 不走 exec() helper：它对不认识的行直接抛，心跳行由这条用例自己解析。 / Not the exec() helper: it throws
      // on unrecognized lines, so this case parses the heartbeat lines itself.
      const res = await fetch(`${url}/exec`, { method: "POST", headers: auth, body: JSON.stringify({ cmd: "sleep 0.5" }) });
      const raw = (await res.text()).split("\n").filter((l) => l !== "");
      const hbIdx = raw.findIndex((l) => l === '{"hb":1}');
      expect(hbIdx).toBeGreaterThanOrEqual(0);
      // exit 是最后一行，其后不再有心跳。 / exit is the last line, with no heartbeat after it.
      const exitIdx = raw.findIndex((l) => l.startsWith('{"exit"'));
      expect(raw[raw.length - 1]).toBe('{"exit":0}');
      expect(exitIdx).toBe(raw.length - 1);
      expect(hbIdx).toBeLessThan(exitIdx);
    } finally {
      await killAndWait(child);
    }
  }, 20_000);

  it("空闲超过 SANDPIPE_EXEC_IDLE_MS 后自行退出、退出码 0（#570）", async () => {
    // 单独起服务：空闲阈值注入成 200 毫秒，就绪后一个请求都不发，服务该在空闲超时后自己退出（任务随之结束，孤儿任务不再计费）。
    // A separate service: the idle threshold is injected as 200 ms and no request is ever sent, so the service must exit
    // on its own once idle past it (the task ends with it — an orphaned task stops billing).
    const child = spawn(process.execPath, [SCRIPT], {
      env: serverEnv({ SANDPIPE_EXEC_PORT: "0", SANDPIPE_EXEC_TOKEN_SHA256: TOKEN_SHA256, SANDPIPE_EXEC_IDLE_MS: "200" }),
    });
    try {
      await waitListening(child);
    } catch (e) {
      await killAndWait(child);
      throw e;
    }
    const code = await new Promise<number | null>((done) => child.on("exit", (c) => done(c)));
    expect(code).toBe(0);
  }, 20_000);

  it("进行中的 exec 不算空闲：长命令运行期间不退出，结束后空闲才退出（#570）", async () => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: serverEnv({ SANDPIPE_EXEC_PORT: "0", SANDPIPE_EXEC_TOKEN_SHA256: TOKEN_SHA256, SANDPIPE_EXEC_IDLE_MS: "200" }),
    });
    let url: string;
    try {
      url = `http://127.0.0.1:${await waitListening(child)}`;
    } catch (e) {
      await killAndWait(child);
      throw e;
    }
    try {
      // sleep 0.6 远超 200 毫秒的空闲阈值：流式 exec 的响应到命令结束才 close、天然算进行中，服务活着把 {"exit":0} 发完。
      // sleep 0.6 far exceeds the 200 ms threshold: a streaming exec's response closes only when the command ends —
      // in flight by construction — and the service lives to deliver the full {"exit":0}.
      const res = await fetch(`${url}/exec`, { method: "POST", headers: auth, body: JSON.stringify({ cmd: "sleep 0.6" }) });
      const raw = (await res.text()).split("\n").filter((l) => l !== "");
      expect(raw[raw.length - 1]).toBe('{"exit":0}');
      // 命令结束后响应 close、空闲重新起算：再过阈值服务自行退出、退出码 0。 / The response closes when the command
      // ends and idleness restarts; past the threshold the service exits on its own with code 0.
      const code = await new Promise<number | null>((done) => child.on("exit", (c) => done(c)));
      expect(code).toBe(0);
    } finally {
      // 已自行退出就不再等 killAndWait 的兜底定时器。 / Already gone on its own — skip killAndWait's backstop timer.
      if (child.exitCode === null) await killAndWait(child);
    }
  }, 20_000);

  it("SANDPIPE_EXEC_IDLE_MS 不是正整数时进程非零退出并说明原因（#570）", () => {
    const r = spawnSync(process.execPath, [SCRIPT], {
      env: serverEnv({ SANDPIPE_EXEC_TOKEN_SHA256: TOKEN_SHA256, SANDPIPE_EXEC_IDLE_MS: "abc" }),
      timeout: 5_000,
    });
    expect(r.status).toBe(1);
    expect(String(r.stderr)).toContain("SANDPIPE_EXEC_IDLE_MS");
  });

  it("SANDPIPE_EXEC_HEARTBEAT_MS 不是正整数时进程非零退出并说明原因（#538）", () => {
    // 超时兜底：值非法时服务应毫秒级退出，万一没退也别挂住整个用例。 / A timeout backstop: an invalid value must
    // exit within milliseconds; should it ever not, don't hang the whole case.
    const r = spawnSync(process.execPath, [SCRIPT], {
      env: serverEnv({ SANDPIPE_EXEC_TOKEN_SHA256: TOKEN_SHA256, SANDPIPE_EXEC_HEARTBEAT_MS: "abc" }),
      timeout: 5_000,
    });
    expect(r.status).toBe(1);
    expect(String(r.stderr)).toContain("SANDPIPE_EXEC_HEARTBEAT_MS");
  });

  it("assets/ 随 npm 包发布（package.json 的 files）", () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
      files?: unknown;
    };
    if (!Array.isArray(pkg.files)) throw new Error("package.json has no files array");
    expect(pkg.files).toContain("assets");
  });

  it("AWS SDK 声明为可选 peer 依赖（package.json 的 peerDependencies）", () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
      peerDependencies?: Record<string, unknown>;
      peerDependenciesMeta?: Record<string, { optional?: unknown }>;
    };
    for (const name of ["@aws-sdk/client-ecs", "@aws-sdk/client-ecr", "@aws-sdk/client-cloudformation"]) {
      expect(pkg.peerDependencies?.[name]).toBe("^3.0.0");
      expect(pkg.peerDependenciesMeta?.[name]?.optional).toBe(true);
    }
  });
});
