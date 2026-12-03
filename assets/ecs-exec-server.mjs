#!/usr/bin/env node
// ECS 任务里的执行服务（ADR 0015「执行通道」）：镜像 ENTRYPOINT、零依赖，只用 node: 内置模块，随 npm 包发布。
// The exec service inside an ECS task (ADR 0015 "exec channel"): the image ENTRYPOINT, zero-dependency, node: builtins only, shipped with the npm package.
// 鉴权：所有路由（含 /health）都要 Bearer 令牌，对令牌取 sha256 与环境变量 SANDPIPE_EXEC_TOKEN_SHA256 恒时比较——明文令牌只在控制进程内存里，不进任务环境（ADR 0015「令牌」）。
// Auth: every route (including /health) requires the bearer token, sha256-hashed and compared constant-time against SANDPIPE_EXEC_TOKEN_SHA256 — the plaintext token lives only in the control process's memory, never in task env (ADR 0015 "token").
// 路由：GET /health → {"ok":true}；POST /exec {cmd,cwd?,stdin?,sudo?,env?} → NDJSON：stdout、stderr 逐行 {"line":…}（末尾不完整的行也发），命令运行期间每 SANDPIPE_EXEC_HEARTBEAT_MS 毫秒（默认 30000）发一行 {"hb":1} 心跳，最后 {"exit":n}；PUT /file?path= 写文件；GET /file?path= 读文件；PUT /tar?path= 把请求体解到目录。
// Routes: GET /health → {"ok":true}; POST /exec {cmd,cwd?,stdin?,sudo?,env?} → NDJSON: {"line":…} per line of stdout and stderr (a trailing partial line is flushed too), a {"hb":1} heartbeat every SANDPIPE_EXEC_HEARTBEAT_MS ms (default 30000) while the command runs, then {"exit":n}; PUT /file?path= writes a file; GET /file?path= reads one; PUT /tar?path= extracts the request body into a directory.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, mkdir, stat } from "node:fs";
import { dirname } from "node:path";
import os from "node:os";

// 令牌哈希缺失时启动即失败：不带「人人可调」的执行服务跑（fail-closed）。
// A missing token hash fails startup: never run an exec service that accepts everyone (fail-closed).
const TOKEN_SHA256 = process.env.SANDPIPE_EXEC_TOKEN_SHA256;
if (!TOKEN_SHA256) {
  process.stderr.write("SANDPIPE_EXEC_TOKEN_SHA256 not set\n");
  process.exit(1);
}
const expected = Buffer.from(TOKEN_SHA256, "utf8");

// 拿到的令牌取 sha256 hex 与环境变量恒时比较（先比长度：timingSafeEqual 不等长会抛）。
// Compare the presented token's sha256 hex against the env var constant-time (length first: timingSafeEqual throws on mismatched lengths).
function authorized(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const presented = Buffer.from(createHash("sha256").update(header.slice(7)).digest("hex"), "utf8");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

// 一路输出流一个缓冲区：按 \n 切行发 {"line":…}，剩下半行留给 close 时补发。两路共用一个缓冲会把交错的半行拼坏。
// One buffer per output stream: split on \n into {"line":…}, keep the trailing partial line for the close flush. Sharing one buffer across the two streams would splice interleaved partial lines together.
function lineSplitter(onLine) {
  let buf = "";
  return {
    data: (d) => {
      buf += d;
      const parts = buf.split("\n");
      buf = parts.pop();
      for (const l of parts) onLine(l);
    },
    flush: () => {
      if (buf) onLine(buf);
      buf = "";
    },
  };
}

// 请求体 env（可选）：沙箱的环境变量随每次 /exec 走这条带令牌的通道，不进任务环境（RunTask 请求会被 CloudTrail 原样记录）；
// 必须是值全为字符串的对象。子进程环境 = 服务自己的环境叠加它。
// The request-body env (optional): the sandbox's environment rides each /exec over this tokened channel instead of the task environment (CloudTrail
// records RunTask requests verbatim); it must be an object whose values are all strings. The child's env is the service's own plus it.
function validEnv(env) {
  if (env === undefined) return true;
  if (typeof env !== "object" || env === null || Array.isArray(env)) return false;
  return Object.values(env).every((v) => typeof v === "string");
}

// POST /exec：bash -lc 执行、独立进程组；sudo 为真时 sudo -n bash -lc。客户端断开（响应没写完）就杀整个进程组。
// POST /exec: run via bash -lc in its own process group; with sudo true, sudo -n bash -lc. If the client disconnects (response unfinished), kill the whole group.
function handleExec(req, res) {
  let body = "";
  req.on("data", (c) => (body += c)).on("end", () => {
    let job;
    try {
      job = JSON.parse(body);
    } catch {
      return res.writeHead(400).end();
    }
    const { cmd, cwd, stdin, sudo, env } = job ?? {};
    // 外部输入先校验再用；类型不对按坏请求处理。 / Validate external input first; a wrong type is a bad request.
    if (
      typeof cmd !== "string" ||
      (cwd !== undefined && typeof cwd !== "string") ||
      (stdin !== undefined && typeof stdin !== "string") ||
      (sudo !== undefined && typeof sudo !== "boolean") ||
      !validEnv(env)
    ) {
      return res.writeHead(400).end();
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    // 响应头立刻发出去：Node 会攒到第一行输出才发，静默命令跑 5 分钟没输出时客户端 undici 的 headersTimeout 就把连接断了。
    // Flush the headers right away: Node holds them until the first output line, and a silent command would let undici's headersTimeout sever the connection at 5 minutes.
    res.flushHeaders();
    const write = (obj) => {
      if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(obj) + "\n");
    };
    const child = spawn(sudo ? "sudo" : "bash", sudo ? ["-n", "bash", "-lc", cmd] : ["-lc", cmd], {
      cwd,
      detached: true,
      // env 是控制进程随请求带来的沙箱变量（不进任务环境，见文件头），叠在服务自己的环境上。 / env is the sandbox vars the control process
      // sends per request (kept out of the task env — see the header), layered over the service's own environment.
      env: { ...process.env, ...env },
    });
    // 心跳：命令静默期间每隔 heartbeatMs 发一行 {"hb":1}，客户端 undici 的 bodyTimeout 才不会断流（#538）；unref 让它不挡进程退出。
    // Heartbeat: a {"hb":1} line every heartbeatMs while the command is silent keeps undici's bodyTimeout from severing the stream (#538); unref'd so it never holds the process open.
    const hb = setInterval(() => write({ hb: 1 }), heartbeatMs);
    hb.unref();
    // 命令不读 stdin 就退出时，写它的 stdin 会 EPIPE，吞掉（close 事件照样带退出码）。 / A command that exits without reading stdin EPIPEs the write; swallow it (close still reports the exit code).
    child.stdin.on("error", () => {});
    const out = lineSplitter((l) => write({ line: l }));
    const err = lineSplitter((l) => write({ line: l }));
    child.stdout.on("data", out.data);
    child.stderr.on("data", err.data);
    if (stdin !== undefined) child.stdin.write(stdin);
    child.stdin.end();
    let done = false;
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearInterval(hb);
      write({ line: `exec spawn failed: ${e.message}` });
      write({ exit: 127 });
      res.end();
    });
    // 用 close 不用 exit：要等 stdout、stderr 都读完，末尾不完整的行才齐；被信号杀掉时 code 是 null，按 128+信号号换算。
    // close, not exit: stdout and stderr must be fully drained so the trailing partial lines arrive; when killed by a signal code is null and becomes 128 + signal number.
    child.on("close", (code, signal) => {
      if (done) return;
      done = true;
      clearInterval(hb);
      out.flush();
      err.flush();
      write({ exit: code != null ? code : 128 + (os.constants.signals[signal] ?? 0) });
      res.end();
    });
    res.on("close", () => {
      // 客户端已断，心跳只会在已关的响应上空转：先停掉。 / The client is gone; the heartbeat would only spin on a closed response — stop it first.
      clearInterval(hb);
      // 负 pid 杀整个进程组（detached 起的）；响应已写完的断开不用杀。 / A negative pid kills the whole group (spawned detached); a disconnect after the response finished needs no kill.
      if (!res.writableFinished) {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // 进程组已不在，close 事件自己会来。 / The group is already gone; the close event still arrives.
        }
      }
    });
  });
}

// PUT /file?path=：自动建父目录，请求体 pipe 进写流。
// PUT /file?path=: create parent directories, then pipe the request body into a write stream.
function handlePutFile(req, res, p) {
  mkdir(dirname(p), { recursive: true }, (err) => {
    if (err) return res.writeHead(500).end(String(err));
    const ws = createWriteStream(p);
    let done = false;
    const fail = (e) => {
      if (done) return;
      done = true;
      res.writeHead(500).end(String(e));
    };
    ws.on("error", fail);
    req.on("error", fail);
    ws.on("finish", () => {
      if (done) return;
      done = true;
      res.writeHead(200).end("ok");
    });
    req.pipe(ws);
  });
}

// GET /file?path=：先 stat 再读——读流出错才回 404 的话响应头已发、改不了状态码。
// GET /file?path=: stat before reading — answering 404 from a read-stream error would come after the headers are already sent.
function handleGetFile(res, p) {
  stat(p, (err) => {
    if (err) return res.writeHead(404).end();
    createReadStream(p).on("error", () => res.destroy()).pipe(res);
  });
}

// PUT /tar?path=：请求体（tar 流）经 tar -x -C 解到目录，给 copyIn 拷目录用。
// PUT /tar?path=: extract the request body (a tar stream) via tar -x -C into the directory, used by copyIn for directories.
function handlePutTar(req, res, p) {
  mkdir(p, { recursive: true }, (err) => {
    if (err) return res.writeHead(500).end(String(err));
    const tar = spawn("tar", ["-x", "-C", p]);
    let errText = "";
    tar.stderr.on("data", (d) => (errText += d));
    // tar 提前退出时继续往里灌会 EPIPE，吞掉，成败由退出码报告。 / EPIPE from writing after tar exits early is swallowed; the exit code reports the outcome.
    tar.stdin.on("error", () => {});
    let done = false;
    const settle = (ok, msg) => {
      if (done) return;
      done = true;
      if (ok) res.writeHead(200).end("ok");
      else res.writeHead(500).end(msg || "tar failed");
    };
    // error 和 close 都会来（起不来时 close 也发），只回一次。 / Both error and close fire (close too when spawn fails); answer once.
    tar.on("error", (e) => settle(false, String(e)));
    tar.on("close", (code) => settle(code === 0, errText));
    req.pipe(tar.stdin);
  });
}

const rawPort = process.env.SANDPIPE_EXEC_PORT;
const port = rawPort === undefined || rawPort === "" ? 7000 : Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write(`invalid SANDPIPE_EXEC_PORT: ${rawPort}\n`);
  process.exit(1);
}

// 心跳间隔（#538）：空 / 未设用默认 30000，不是正整数就拒绝启动（和端口同一读法）。
// The heartbeat interval (#538): empty / unset falls back to the 30000 default; anything but a positive integer refuses to start (read the same way as the port).
const rawHeartbeat = process.env.SANDPIPE_EXEC_HEARTBEAT_MS;
const heartbeatMs = rawHeartbeat === undefined || rawHeartbeat === "" ? 30000 : Number(rawHeartbeat);
if (!Number.isInteger(heartbeatMs) || heartbeatMs <= 0) {
  process.stderr.write(`invalid SANDPIPE_EXEC_HEARTBEAT_MS: ${rawHeartbeat}\n`);
  process.exit(1);
}

// 空闲兜底寿命（#570）：空 / 未设用默认 3600000（一小时，控制进程按 runPolicy.timeouts.ticketS 传入），不是正整数就拒绝启动
//（和端口、心跳同一读法）。
// The idle fallback lifetime (#570): empty / unset falls back to the 3600000 default (one hour; the control process sends
// runPolicy.timeouts.ticketS here); anything but a positive integer refuses to start (read the same way as the port and heartbeat).
const rawIdle = process.env.SANDPIPE_EXEC_IDLE_MS;
const idleMs = rawIdle === undefined || rawIdle === "" ? 3600000 : Number(rawIdle);
if (!Number.isInteger(idleMs) || idleMs <= 0) {
  process.stderr.write(`invalid SANDPIPE_EXEC_IDLE_MS: ${rawIdle}\n`);
  process.exit(1);
}

// 空闲计数：inflight 是进行中的请求数，lastAt 是最近一次请求活动（到达或 close）的时间。流式 exec 的响应到命令结束才
// close，所以 agent 长会话、心跳流天然算进行中；健康检查也刷新 lastAt，无妨。
// Idle bookkeeping: inflight counts in-flight requests and lastAt marks the latest request activity (arrival or close).
// A streaming exec's response closes only when its command ends, so agent sessions and heartbeat streams count as in
// flight by construction; health checks refresh lastAt too — harmless.
let inflight = 0;
let lastAt = Date.now();

const server = createServer((req, res) => {
  // 每个到达的请求都算活动（含未鉴权的）：控制进程还活着就不会让兜底寿命触发。 / Every arriving request counts as
  // activity (unauthorized ones too): a live control process never trips the fallback lifetime.
  inflight++;
  lastAt = Date.now();
  res.on("close", () => {
    inflight--;
    lastAt = Date.now();
  });
  // 客户端断开后两个流还会冒错（EPIPE、write-after-end），不让它们把服务带死。 / After the client is gone both streams can still error (EPIPE, write-after-end); don't let that kill the service.
  req.on("error", () => {});
  res.on("error", () => {});
  if (!authorized(req)) return res.writeHead(401).end();
  const url = new URL(req.url, "http://exec-server");
  if (url.pathname === "/health" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname === "/exec" && req.method === "POST") return handleExec(req, res);
  if (url.pathname === "/file") {
    const p = url.searchParams.get("path");
    if (p) {
      if (req.method === "PUT") return handlePutFile(req, res, p);
      if (req.method === "GET") return handleGetFile(res, p);
    }
    return res.writeHead(400).end();
  }
  if (url.pathname === "/tar" && req.method === "PUT") {
    const p = url.searchParams.get("path");
    return p ? handlePutTar(req, res, p) : res.writeHead(400).end();
  }
  res.writeHead(404).end();
});

server.listen(port, () => {
  // 就绪行：控制进程靠它拿实际端口（SANDPIPE_EXEC_PORT=0 时是随机端口）。 / Readiness line: the control process reads the actual port from it (random when SANDPIPE_EXEC_PORT=0).
  const addr = server.address();
  process.stdout.write(JSON.stringify({ listening: typeof addr === "object" && addr ? addr.port : port }) + "\n");
});

// PID 1 下 SIGTERM 的默认处理不生效（ECS 停任务要等满 30 秒超时），必须显式注册；顺带 SIGINT。
// As PID 1 the default SIGTERM handling does nothing (ECS would wait out the full 30 s stop timeout), so register it explicitly; SIGINT too.
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

// 空闲兜底寿命的定时器（#570）：没有进行中的请求且 idleMs 内没有请求活动就退出（退出即任务结束，孤儿任务不再一直计费）。
// 周期取 idleMs 与 60 秒的较小者——阈值小（测试注入）时按阈值查，默认一小时时每分钟查一次。unref：不挡进程正常退出。
// The idle-lifetime timer (#570): with no request in flight and no activity for idleMs, exit (the task ends with it, so an
// orphaned task stops billing). The period is the smaller of idleMs and 60 s — a small injected threshold is checked at
// its own scale, the one-hour default once a minute. unref'd: it never holds the process open.
setInterval(() => {
  if (inflight === 0 && Date.now() - lastAt >= idleMs) process.exit(0);
}, Math.min(idleMs, 60_000)).unref();
