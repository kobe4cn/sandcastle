// 原型：Fargate 任务里的执行服务，回答「控制进程能不能可靠地在 ECS 任务里执行命令、传文件」。用完即弃，不是产品代码。
// Prototype: an exec server inside the Fargate task, answering "can the controller reliably run commands and move files in an ECS task". Throwaway, not product code.
// POST /exec {cmd,cwd,stdin} → NDJSON：{"line":…}…，最后 {"exit":n}。PUT /file?path=… 写文件；GET /file?path=… 读文件。全部要 Bearer 令牌。
// POST /exec {cmd,cwd,stdin} → NDJSON: {"line":…}…, then {"exit":n}. PUT /file?path=… writes; GET /file?path=… reads. All need the bearer token.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const TOKEN = process.env.EXEC_TOKEN;
if (!TOKEN) throw new Error("EXEC_TOKEN missing");
const t0 = Date.now();

createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/health") return res.end(JSON.stringify({ upMs: Date.now() - t0 }));
  if (url.pathname === "/file") {
    const p = url.searchParams.get("path");
    if (req.method === "PUT") {
      mkdirSync(dirname(p), { recursive: true });
      return req.pipe(createWriteStream(p)).on("finish", () => res.end("ok"));
    }
    return createReadStream(p).on("error", () => res.writeHead(404).end()).pipe(res);
  }
  if (url.pathname === "/exec" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      const { cmd, cwd, stdin } = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const ch = spawn("bash", ["-lc", cmd], { cwd, detached: true });
      let buf = "";
      const out = (d) => {
        buf += d;
        const parts = buf.split("\n");
        buf = parts.pop();
        for (const l of parts) res.write(JSON.stringify({ line: l }) + "\n");
      };
      ch.stdout.on("data", out);
      ch.stderr.on("data", out);
      ch.stdin.end(stdin ?? "");
      ch.on("close", (code) => {
        if (buf) res.write(JSON.stringify({ line: buf }) + "\n");
        res.end(JSON.stringify({ exit: code }) + "\n");
      });
    });
    return;
  }
  res.writeHead(404).end();
}).listen(7000, () => console.log("exec-server up"));
// PID 1 收到 SIGTERM 直接退出，否则 ECS 停任务要等满 30 秒超时。 / Exit on SIGTERM as PID 1, otherwise ECS waits the full 30 s stop timeout.
process.on("SIGTERM", () => process.exit(0));
