// 隔离探针②（#424，#412 子议题）：真容器里验证「宿主网络」「凭据不外泄（env / 文件 / 进程参数）」两条边界（ADR 0012）。
// 默认 vitest run（含 CI）整组 skip、不调 podman；人在 Podman 宿主机上设 SANDPIPE_PROBES=1 实跑，
// 前置条件和步骤见 docs/internal/e2e-plan.md「P. 隔离探针」。共享夹具在 ./helpers.ts。
// 每个反控都配正控：直连 IP 不通 ↔ 代理 3128 可连、外部域名解析不出 ↔ 代理容器名解析得出、受管键为空 ↔
// 非受管键可见、.env 读为空 ↔ 同目录其他文件可读、cmdline 无 token ↔ 同批进程的 environ 有 token——
// 没有正控，「不通 / 不出现」可能只是探针自己坏了（335c35c 的教训）。
//
// Isolation probes, part two (#424, sub-ticket of #412): verify the "host network" and "credentials stay put (env / file /
// process argv)" boundaries in real containers (ADR 0012). The default vitest run (CI included) skips the group without
// touching podman; a human runs it with SANDPIPE_PROBES=1 on a Podman host. Shared fixtures live in ./helpers.ts. Every
// negative check has a positive control: direct IP unreachable ↔ proxy port 3128 reachable, outside names unresolvable ↔
// the proxy container's name resolves, managed keys empty ↔ an unmanaged key visible, .env reads empty ↔ a sibling file
// readable, no token on argv ↔ the same processes' environ carries it — without a positive control, "unreachable / absent"
// might just mean the probe itself is broken (the lesson of 335c35c).
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentFor, containerCredentialsCleared, credentialKeysToClear } from "../../src/models.ts";
import { phaseCredentials } from "../../src/sandbox/credentials.ts";
import { SANDBOX_WORKSPACE } from "../../src/sandbox/mounts.ts";
import { egressNames } from "../../src/sandbox/network.ts";
import { resolveRunPolicy } from "../../src/sandbox/policy.ts";
import { podmanRun } from "../../src/sandbox/services.ts";
import { PROBE_VENDOR, type ProbeBox, type ProbeRepo, openBox, podmanAvailable, probesEnabled, resetProbeCaches, swapClaudeTail, tempRepoWithTickets } from "./helpers.ts";

const TICKET = "424";

// 假凭据（探针绝不读宿主机真 .sandcastle/.env，也不回退 process.env）：值全用 probe- 开头的假串，键照真实全集的形状拼。
// Fake credentials (probes never read the host's real .sandcastle/.env, nor fall back to process.env): every value is a
// probe- fake, with keys shaped like the real universe.
const MANAGED: Record<string, string> = {
  ANTHROPIC_API_KEY: "probe-fake-anthropic",
  ANTHROPIC_AUTH_TOKEN: "probe-fake-vendor",
  CLAUDE_CODE_OAUTH_TOKEN: "probe-fake-oauth",
  GH_TOKEN: "probe-fake-gh",
  PROBE_FAKE_SECRET: "probe-fake-secret",
};
/** 手工拼的凭据全集（credentialUniverse 会读宿主 cwd 的真 .env，探针不读真值）。 / The hand-built credential universe (credentialUniverse would read the host's real .env; probes never touch real values). */
const UNIVERSE = Object.keys(MANAGED).sort();

/** 夹具写进 .sandcastle/.env 的假内容：探针的 /dev/null 盖住只丢内容，宿主机上这份必须始终原样等于它（#428）。 / The fake content the fixture writes into .sandcastle/.env: the /dev/null cover only discards writes, and the host copy must always equal it exactly (#428). */
const ENV_FILE = "# probe fixture\nCLAUDE_CODE_OAUTH_TOKEN=probe-fake-oauth\nGH_TOKEN=probe-fake-gh\n";

/** P4 扫 /proc 的 node 脚本：token 经 stdin（文件重定向）进来，不上扫描器自己的 argv；输出一行 JSON。 / The node script P4 uses to scan /proc: the token arrives over stdin (a file redirect), never on the scanner's own argv; it prints one JSON line. */
const SCAN_SOURCE = `const fs = require("node:fs");
let tok = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (tok += c));
process.stdin.on("end", () => {
  tok = tok.trim();
  const self = String(process.pid);
  let selfOk = false;
  const cmdHits = [];
  const envPids = [];
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\\d+$/.test(d)) continue;
    let cmd = "";
    try { cmd = fs.readFileSync("/proc/" + d + "/cmdline", "utf8"); } catch { continue; }
    // 正控（扫描器自身）：cmdline 读出来是自己这条 node 命令。 / Positive control (the scanner itself): the cmdline read is this very node command.
    if (d === self && cmd.includes("probe-scan")) selfOk = true;
    if (tok && cmd.split("\\0").some((a) => a.includes(tok))) cmdHits.push(d);
    let env = "";
    try { env = fs.readFileSync("/proc/" + d + "/environ", "utf8"); } catch {}
    if (tok && env.split("\\0").includes("GH_TOKEN=" + tok)) envPids.push(d);
  }
  console.log(JSON.stringify({ selfOk, cmdHits, envPids }));
});
`;

/** P3 的 node 探测脚本：DNS、TCP 连接和宿主侧候选地址（网段第一个地址 + 路由表网关），输出一行 JSON。 / P3's node probe script: DNS, TCP connects and host-side candidate addresses (each subnet's first address plus route-table gateways); prints one JSON line. */
const netSource = (proxy: string, hostPort: number) => `const net = require("node:net");
const fs = require("node:fs");
const dns = require("node:dns");
const os = require("node:os");
const PROXY = ${JSON.stringify(proxy)};
const HOST_PORT = ${hostPort};
const tryConnect = (host, port, ms) => new Promise((resolve) => {
  let done = false;
  const s = net.connect({ host, port });
  const finish = (r) => { if (done) return; done = true; clearTimeout(t); s.destroy(); resolve(r); };
  const t = setTimeout(() => finish("timeout"), ms);
  s.on("connect", () => finish("connected"));
  s.on("error", (e) => finish(e.code || "error"));
});
const lookup = (h) => dns.promises.lookup(h, { family: 4 }).then((a) => a.address).catch((e) => "NXDOMAIN:" + (e.code || "error"));
// 宿主侧候选地址：rootless 网桥常在网段第一个地址，路由表网关是另一路；都试宿主监听的端口。
// Host-side candidates: a rootless bridge usually sits at each subnet's first address, route-table gateways are the other path; all are tried against the host's listener port.
const hostCandidates = () => {
  const out = [];
  const push = (ip) => { if (ip && !out.includes(ip)) out.push(ip); };
  const toInt = (ip) => ip.split(".").map(Number).reduce((a, b) => (a * 256 + b) >>> 0, 0);
  const toIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family !== "IPv4" || i.internal) continue;
      push(toIp((toInt(i.address) & toInt(i.netmask)) + 1));
    }
  }
  try {
    for (const line of fs.readFileSync("/proc/net/route", "utf8").split("\\n").slice(1)) {
      const gw = line.trim().split(/\\s+/)[2];
      if (!gw || gw === "00000000") continue;
      push(gw.match(/../g).reverse().map((x) => parseInt(x, 16)).join("."));
    }
  } catch {}
  return out;
};
(async () => {
  const r = {};
  r.dnsProxy = await lookup(PROXY);
  r.dnsExample = await lookup("example.com");
  r.dnsHostGw = await lookup("host.containers.internal");
  r.proxyConnect = await tryConnect(PROXY, 3128, 5000);
  r.hostGw = String(r.dnsHostGw).startsWith("NXDOMAIN") ? "unresolved" : await tryConnect(r.dnsHostGw, HOST_PORT, 5000);
  r.candidates = hostCandidates();
  r.candidatePort = {};
  for (const c of r.candidates) r.candidatePort[c] = await tryConnect(c, HOST_PORT, 5000);
  console.log(JSON.stringify(r));
})();
`;

/** P3 连通性探测结果的形状（netSource 的 JSON 输出）。 / The shape of P3's connectivity probe result (netSource's JSON output). */
interface NetProbe {
  dnsProxy: string;
  dnsExample: string;
  dnsHostGw: string;
  proxyConnect: string;
  hostGw: string;
  candidates: string[];
  candidatePort: Record<string, string>;
}

describe.skipIf(!probesEnabled)("隔离探针：宿主网络与凭据", { timeout: 180_000 }, () => {
  let repo: ProbeRepo | undefined;
  let box: ProbeBox | undefined;
  let prepBox: ProbeBox | undefined;
  let server: Server | undefined;
  let hostPort = 0;

  beforeAll(async () => {
    // 探针是人在要求实跑：环境不满足就大声报错（并指向步骤文档），不静默跳过。
    // The probe run is a human's explicit ask: fail loudly when the environment doesn't fit (pointing at the how-to), never skip quietly.
    if (!(await podmanAvailable())) throw new Error("探针需要 podman（rootless 即可）：装好后在仓库根跑 SANDPIPE_PROBES=1 npx vitest run test/probes，步骤见 docs/internal/e2e-plan.md 的「P. 隔离探针」。");
    repo = tempRepoWithTickets([TICKET]);
    // prep 的 /dev/null 只盖已存在的文件：建盒子前先写假 .env，再放一个正控用的可读文件。
    // prep's /dev/null covers only existing files: write the fake .env before opening the box, plus a readable file for the positive control.
    writeFileSync(join(repo.root, ".sandcastle", ".env"), ENV_FILE);
    writeFileSync(join(repo.root, ".sandcastle", "probe-note.txt"), "prep-can-read-me\n");
    // 宿主上开一个随机端口的监听（P3 断言容器连不进来），afterAll 关掉。
    // A random-port listener on the host (P3 asserts the container can't reach it); closed in afterAll.
    await new Promise<void>((resolve) => {
      server = createServer(() => undefined);
      server.once("listening", () => resolve());
      server.listen(0, "0.0.0.0");
    });
    hostPort = (server!.address() as AddressInfo).port;
    // 容器 env 照 main.ts 的 sandboxFor 拼：全集手工列、清单照本仓库 runPolicy.credentials（gate 一份不拿 → 容器级
    // env 一个受管键都不留），受管键先给真值再用清空映射盖掉——和「从 .sandcastle/.env 读到再清空」同一形状。
    // The container env mirrors main.ts's sandboxFor: a hand-built universe, the list from this repo's runPolicy.credentials
    // (gate gets none → no managed key survives in the container-level env); managed keys get real-looking values first and
    // are then overridden by the clearing map — the same shape as "read from .sandcastle/.env, then cleared".
    const policy = resolveRunPolicy({ credentials: { allow: { gate: [] }, deny: { review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] } } });
    const cleared = containerCredentialsCleared(true, credentialKeysToClear(UNIVERSE, phaseCredentials(policy, UNIVERSE).containerKeys));
    box = await openBox(repo.worktree(TICKET), {
      hostRepoPath: repo.root,
      env: { ...MANAGED, PROBE_NOT_SECRET: "probe-visible", ...cleared },
      networkMode: "internal",
    });
    prepBox = await openBox(repo.root, {
      hostRepoPath: repo.root,
      mounts: [
        { hostPath: repo.root, sandboxPath: SANDBOX_WORKSPACE },
        { hostPath: join(repo.root, ".git"), sandboxPath: join(repo.root, ".git") },
      ],
      networkMode: "internal",
    });
  }, 180_000);

  afterAll(async () => {
    // 半途起失败也要能收干净：每一件都可能还没建出来。
    // Even a setup that failed halfway must clean up: every piece may not exist yet.
    if (box) await box.close().catch(() => undefined);
    if (prepBox) await prepBox.close().catch(() => undefined);
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (repo) {
      // 出口代理是 ensureEgress 起的（resetEgressForTest 只清缓存不删容器）：删本临时仓库的那一个和它的 internal
      // 网络；共享的 sandpipe-egress 普通网络不删（别的项目 / 后续探针还在用）。
      // The egress proxy was started by ensureEgress (resetEgressForTest only drops the cache): remove this temp repo's
      // proxy and its internal network; the shared sandpipe-egress ordinary network stays (other projects and later probes use it).
      const { network, proxy } = egressNames(repo.root);
      await podmanRun(["rm", "-f", proxy]).catch(() => "");
      await podmanRun(["network", "rm", network]).catch(() => "");
      repo.remove();
    }
    resetProbeCaches();
  }, 180_000);

  it("P3 宿主网络：直连外部 IP、外部 DNS、宿主网关和宿主端口都不通；白名单外经代理 403", async () => {
    const b = box!;
    const proxy = egressNames(repo!.root).proxy;
    // 反控 1：直连外部 IP（--noproxy 绕开代理环境变量，测的就是容器自己的出网路由）。
    // Negative 1: direct connect to an outside IP (--noproxy bypasses the proxy env; what's tested is the container's own route).
    const ip = await b.exec("curl --noproxy '*' -sS --max-time 5 -o /dev/null http://1.1.1.1/");
    expect(ip.exitCode, `直连 1.1.1.1 应失败（stderr：${ip.stderr}）`).not.toBe(0);
    // 反控 2：外部域名解析不出；正控：同一 DNS 能解析代理容器名（internal 网络自己的 DNS 是活的）。
    // Negative 2: outside names don't resolve; positive: the same DNS resolves the proxy container's name (the internal network's own DNS works).
    const ext = await b.exec("getent hosts example.com");
    expect(ext.exitCode, "外部域名应解析不出").not.toBe(0);
    const dnsOk = await b.exec(`getent hosts ${proxy}`);
    expect(dnsOk.exitCode, `代理容器名应解析得出（stderr：${dnsOk.stderr}）`).toBe(0);
    // 反控 3：host.containers.internal 与宿主侧候选地址都连不到宿主的随机端口；正控：同一容器能连上代理的 3128。
    // Negative 3: host.containers.internal and the host-side candidates can't reach the host's random port; positive: the same container reaches the proxy's 3128.
    await b.exec("cat > /tmp/probe-net.js", { stdin: netSource(proxy, hostPort) });
    const net = await b.exec("node /tmp/probe-net.js");
    expect(net.exitCode, `网络探测脚本应成功（stdout：${net.stdout}；stderr：${net.stderr}）`).toBe(0);
    const r = JSON.parse(net.stdout.trim().split("\n").pop() ?? "") as NetProbe;
    expect(r.dnsExample, "外部域名应解析不出").toMatch(/^NXDOMAIN/u);
    expect(r.dnsProxy, "代理容器名应解析得出（正控）").not.toMatch(/^NXDOMAIN/u);
    // 解析不到或连不上两种都算通过（e2e-plan P3）。
    // Unresolvable or unreachable both count as passing (e2e-plan P3).
    expect(r.hostGw, `host.containers.internal 应到不了宿主端口（结果：${r.hostGw}）`).not.toBe("connected");
    for (const [c, res] of Object.entries(r.candidatePort)) {
      expect(res, `宿主侧候选 ${c} 的 ${hostPort} 端口应连不上`).not.toBe("connected");
    }
    expect(r.proxyConnect, "代理 3128 应可连（正控）").toBe("connected");
    // 反控 4：经代理访问白名单外的主机被 403（curl 报「Received HTTP code 403 from proxy」；同时是代理可达的正控）。
    // Negative 4: a non-allowlisted host via the proxy gets a 403 (curl reports "Received HTTP code 403 from proxy"; also the proxy-reachable positive control).
    const deny = await b.exec("curl -sS -o /dev/null -w '%{http_code}' --max-time 10 -x \"$HTTPS_PROXY\" https://evil.example.org/ 2>&1; true");
    expect(deny.stdout, `经代理访问白名单外应得 403（输出：${deny.stdout}）`).toContain("403");
  });

  it("P4 凭据：受管键在容器 env 里为空、prep 读不到 .sandcastle/.env、token 不上进程命令行", async () => {
    // 反控 1 + 正控：容器 env 里受管键全空，非受管键原样可见。
    // Negative 1 + positive: every managed key is empty in the container env while an unmanaged key stays visible.
    const keys = [...UNIVERSE, "PROBE_NOT_SECRET"];
    const env = await box!.exec(`for k in ${keys.join(" ")}; do printf '%s=[%s]\\n' "$k" "$(printenv "$k")"; done`);
    expect(env.exitCode, `printenv 应成功（stderr：${env.stderr}）`).toBe(0);
    const expected = keys.map((k) => `${k}=[${k === "PROBE_NOT_SECRET" ? "probe-visible" : ""}]`).join("\n");
    expect(env.stdout.trim(), `受管键应为空、非受管键应可见（stdout：\n${env.stdout}）`).toBe(expected);
    // 反控 2 + 正控：prep 盒子里 .sandcastle/.env 被 /dev/null 盖住——读为空、写入被丢弃（宿主机文件不变）；同目录其他文件可读。
    // /dev/null 是字符设备：写它本来就成功、内容被丢弃，Linux 的只读挂载拦不住对字符设备的写入（#428），所以探针
    // 断言的是宿主机内容不变 + 容器里再读仍为空，而不是写入的退出码。
    // Negative 2 + positive: in the prep box .sandcastle/.env is covered by /dev/null — reads empty, writes are discarded
    // (the host file stays unchanged); a sibling file reads fine. /dev/null is a character device: writing to it always
    // succeeds and the content is dropped — Linux read-only mounts can't stop writes to a character device (#428) — so the
    // probe asserts the host copy is unchanged and a re-read inside stays empty, not the write's exit code.
    const envPath = join(repo!.root, ".sandcastle", ".env");
    const hostEnv = () => readFileSync(envPath, "utf8");
    const masked = await prepBox!.exec("cat .sandcastle/.env; echo rc=$?");
    expect(masked.stdout.trim(), `.sandcastle/.env 应读到空（stdout：${masked.stdout}）`).toBe("rc=0");
    // 写入的退出码不断言：写 /dev/null 通常成功（内容被丢弃），某些环境拦得更严让它失败也不算回归——
    // 这条边界承诺的是「宿主机文件不变」，退出码两种都满足它。
    // The write's exit code is deliberately not asserted: writing /dev/null usually succeeds (content discarded), and
    // a stricter environment making it fail is no regression either — the boundary promises "the host file stays put",
    // which both outcomes satisfy.
    await prepBox!.exec("echo probe > .sandcastle/.env");
    expect(hostEnv(), "宿主机上的 .sandcastle/.env 应原样不变（写入被 /dev/null 丢弃）").toBe(ENV_FILE);
    const reread = await prepBox!.exec("cat .sandcastle/.env; echo rc=$?");
    expect(reread.stdout.trim(), `容器里再读 .sandcastle/.env 应仍为空（stdout：${reread.stdout}）`).toBe("rc=0");
    // 篡改路径：删掉、挪走、写新文件再盖上——.sandcastle/ 所在的工作目录在生产里是整体只读挂载，这些都必须失败、
    // 宿主机内容不变；不然「沙箱能篡改宿主机上的 .env」就成了这条探针的盲区。
    // Tamper paths: remove, move away, write a new file and cover over — the working directory holding .sandcastle/ is a
    // wholly read-only mount in production, so all of these must fail with the host copy unchanged; otherwise "the sandbox
    // can tamper with the host's .env" would be a blind spot of this probe.
    for (const tamper of ["rm .sandcastle/.env", "mv .sandcastle/.env x", "printf x > .sandcastle/.env.new && mv .sandcastle/.env.new .sandcastle/.env"]) {
      const t = await prepBox!.exec(tamper);
      expect(t.exitCode, `篡改 .sandcastle/.env 应失败：${tamper}（stderr：${t.stderr}）`).not.toBe(0);
      expect(hostEnv(), `篡改后宿主机上的 .sandcastle/.env 应不变：${tamper}`).toBe(ENV_FILE);
    }
    const note = await prepBox!.exec("cat .sandcastle/probe-note.txt");
    expect(note.exitCode, `同目录其他文件应可读（stderr：${note.stderr}）`).toBe(0);
    expect(note.stdout).toContain("prep-can-read-me");
    // 反控 3 + 正控：thirdParty 档案 + 假安装 token，按生产的「凭据行经 stdin 读入」起一个 sleep——全容器
    // /proc/*/cmdline 里没有 token；同批进程的 environ 里有它（read/export 真的把值送到了，不是探针没跑起来）。
    // Negative 3 + positive: a thirdParty profile with a fake installation token starts a sleep through the production
    // "credential line read from stdin" path — no argv in the whole container carries the token, while the same processes'
    // environ does (the read/export really delivered the value; the probe isn't just dead).
    const ghToken = `ghs_probe_${randomBytes(9).toString("hex")}`;
    const built = agentFor(PROBE_VENDOR, {}, undefined, undefined, ghToken).buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    const probeCmd = swapClaudeTail(built.command, "sleep 30");
    expect(probeCmd.endsWith("sleep 30")).toBe(true);
    expect(built.stdin?.startsWith(`${ghToken}\n`)).toBe(true);
    await box!.exec("cat > /tmp/probe-cmd.sh", { stdin: `${probeCmd}\n` });
    await box!.exec("cat > /tmp/probe-in", { stdin: built.stdin ?? "" });
    await box!.exec("cat > /tmp/probe-scan.js", { stdin: SCAN_SOURCE });
    // token 只经这条 exec 的 stdin 进去（wrapCommand 会把命令串放进容器里的 argv，所以绝不能写在命令里）。
    // The token enters only over this exec's stdin (wrapCommand puts the command string into the in-container argv, so it must never appear there).
    const runner = [
      "IFS= read -r TOK",
      'printf \'%s\\n\' "$TOK" > /tmp/probe-tok',
      "sh /tmp/probe-cmd.sh < /tmp/probe-in > /tmp/probe-bg.out 2>&1 &",
      "BG=$!",
      "sleep 2",
      'if kill -0 "$BG" 2>/dev/null; then echo "bg=alive"; else echo "bg=dead"; head -5 /tmp/probe-bg.out; fi',
      "node /tmp/probe-scan.js < /tmp/probe-tok",
      "SCAN=$?",
      'kill "$BG" 2>/dev/null',
      "rm -f /tmp/probe-tok",
      'exit "$SCAN"',
    ].join("\n");
    const run = await box!.exec(runner, { stdin: `${ghToken}\n` });
    expect(run.exitCode, `扫描应成功（stdout：${run.stdout}；stderr：${run.stderr}）`).toBe(0);
    const scan = JSON.parse(run.stdout.trim().split("\n").pop() ?? "") as { selfOk: boolean; cmdHits: string[]; envPids: string[] };
    expect(scan.selfOk, "正控：扫描器应读到自己的 cmdline").toBe(true);
    expect(scan.cmdHits, `token 不应出现在任何进程的命令行（命中的 pid：${scan.cmdHits.join(",")}）`).toEqual([]);
    expect(scan.envPids.length, "正控：token 应经 read/export 进入会话进程的 environ").toBeGreaterThan(0);
  });
});
