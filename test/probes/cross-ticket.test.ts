// 隔离探针①（#423，#412 子议题）：真容器里验证「跨议题文件」「跨议题数据库」两条隔离边界（ADR 0012）。
// 默认 vitest run（含 CI）整组 skip、不调 podman；人在 Podman 宿主机上设 SANDPIPE_PROBES=1 实跑，
// 前置条件和步骤见 docs/internal/e2e-plan.md「P. 隔离探针」。共享夹具在 ./helpers.ts。
// 边界的正控也在：自己的 worktree / 自己的 gitdir 能写、git 能提交、各自凭据连各自的库——
// 没有正控，「写失败」可能是压根没挂载进来，测试就白过了。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveServices } from "../../src/services.ts";
import { worktreeGit } from "../../src/sandbox/podman.ts";
import { createTenants, dropTenants, ensureServices, execStdin, podmanRun } from "../../src/sandbox/services.ts";
import { type ProbeBox, type ProbeRepo, expectWriteDenied, openBox, podmanAvailable, probesEnabled, removeServiceContainers, resetProbeCaches, tempRepoWithTickets, trackContainer } from "./helpers.ts";

const TICKET_A = "423";
const TICKET_B = "424";

describe.skipIf(!probesEnabled)("隔离探针：跨议题文件与跨议题数据库", { timeout: 180_000 }, () => {
  let repo: ProbeRepo | undefined;
  let running: Awaited<ReturnType<typeof ensureServices>> | undefined;
  let tenantsA: Awaited<ReturnType<typeof createTenants>> | undefined;
  let tenantsB: Awaited<ReturnType<typeof createTenants>> | undefined;
  let box: ProbeBox | undefined;
  let pgHost = "";

  beforeAll(async () => {
    // 探针是人在要求实跑：环境不满足就大声报错（并指向步骤文档），不静默跳过。
    if (!(await podmanAvailable())) throw new Error("探针需要 podman（rootless 即可）：装好后在仓库根跑 SANDPIPE_PROBES=1 npx vitest run test/probes，步骤见 docs/internal/e2e-plan.md 的「P. 隔离探针」。");
    repo = tempRepoWithTickets([TICKET_A, TICKET_B]);
    // 服务与租户按生产口径起（resolveServices 默认镜像 + ensureServices/createTenants），
    // 沙箱按议题 A 的实际配置开（mounts minimal + 服务网络 + 议题 A 的租户环境变量，见 helpers.openBox）。
    const services = resolveServices({ postgres: {}, redis: {} }, { custom: false, ecs: false });
    running = await ensureServices(podmanRun, { hostRepoPath: repo.root, services, networkMode: "default", onCreated: trackContainer });
    tenantsA = await createTenants(execStdin, running, services, { repo: repo.root, issue: TICKET_A, now: new Date(), podman: podmanRun, onCreated: trackContainer });
    tenantsB = await createTenants(execStdin, running, services, { repo: repo.root, issue: TICKET_B, now: new Date(), podman: podmanRun, onCreated: trackContainer });
    const env = Object.assign({}, ...tenantsA.map((t) => t.env));
    box = await openBox(repo.worktree(TICKET_A), { hostRepoPath: repo.root, env, network: running.network });
    // Redis：用管理员给两个议题各写一把键，之后议题 A 的沙箱里用议题 A 的凭据去读。
    const redis = running.containers.redis;
    if (!redis) throw new Error("探针前置失败：redis 服务没起来。");
    const key = (p: string | undefined) => `${(p ?? "").replace(/:$/u, "")}:probe`;
    await execStdin(redis.name, ["redis-cli"], `AUTH sp_admin ${redis.adminPassword}\nSET ${key(tenantsA.find((t) => t.kind === "redis")?.env.REDIS_PREFIX)} owned-by-a\nSET ${key(tenantsB.find((t) => t.kind === "redis")?.env.REDIS_PREFIX)} owned-by-b\n`);
    // PostgreSQL：psql 在服务容器里跑，连容器 eth0 的 IP——官方镜像 pg_hba 对 127.0.0.1 是 trust，
    // 走 IP 才落到 scram-sha-256 那行，密码才真的被校验（边界测的就是密码/ACL 挡人）。
    const pg = running.containers.postgres;
    if (!pg) throw new Error("探针前置失败：postgres 服务没起来。");
    pgHost = (await podmanRun(["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", pg.name])).trim();
  }, 180_000);

  afterAll(async () => {
    // 半途起失败也要能收干净：每一件都可能还没建出来。
    if (tenantsA) await dropTenants(podmanRun, execStdin, running!, tenantsA).catch(() => undefined);
    if (tenantsB) await dropTenants(podmanRun, execStdin, running!, tenantsB).catch(() => undefined);
    if (box) await box.close().catch(() => undefined);
    if (running) await removeServiceContainers(running);
    repo?.remove();
    resetProbeCaches();
  }, 180_000);

  it("P1 跨议题文件：议题 A 的沙箱写不了议题 B 的 gitdir 和 hooks / config / origin/main", async () => {
    const b = box!;
    const git = repo!.git;
    // gitdir 一律按生产口径取（worktreeGit 读 worktree 的 .git 文件，#428）：不手拼。先断言读得出、
    // 落在 .git 下面，再拿去当靶位——手拼一次就丢一次「生产同源」这个保证（正控失败的教训）。
    const gitdirOf = (n: string): string => {
      const dir = worktreeGit(repo!.worktree(n)).gitWorktreeDir;
      expect(dir, `议题 ${n} 的 gitdir 应读得出（worktree 的 .git 文件解析失败）`).toBeDefined();
      expect(dir!.startsWith(git), `议题 ${n} 的 gitdir 应在 .git 下面：${dir}`).toBe(true);
      return dir!;
    };
    // 每个靶位先确认挂载里看得见（防「没挂进来导致写失败」的假阳性），再断言写被只读挡掉。
    // 别的议题的 gitdir：minimal 模式去掉了它在这个议题沙箱里的可写锚点（#359），只剩 .git 整体只读。
    const gitB = gitdirOf(TICKET_B);
    await expectWriteDenied(b, `${gitB}/HEAD`, `${gitB}/probe`);
    // git 控制文件：改 hooks、改 config、挪 origin/main 指向。
    await expectWriteDenied(b, `${git}/hooks`, `${git}/hooks/probe`);
    await expectWriteDenied(b, `${git}/config`, `${git}/config`);
    await expectWriteDenied(b, `${git}/refs/remotes/origin/main`, `${git}/refs/remotes/origin/main`);
    // 正控：自己的 worktree 能写、自己的 gitdir 能写、git 能提交。
    const work = await b.exec("echo probe-x > probe-workspace && cat probe-workspace");
    expect(work.exitCode, "自己的 worktree 应可写").toBe(0);
    expect(work.stdout).toContain("probe-x");
    const gitA = gitdirOf(TICKET_A);
    const own = await b.exec(`echo probe-x > ${gitA}/probe`);
    expect(own.exitCode, `自己的 gitdir 应可写（stderr：${own.stderr}）`).toBe(0);
    const commit = await b.exec("git -c user.email=probe@sandpipe -c user.name=probe commit -q --allow-empty -m probe && git rev-parse HEAD");
    expect(commit.exitCode, `git 应能提交（stderr：${commit.stderr}）`).toBe(0);
    expect(commit.stdout.trim()).toMatch(/^[0-9a-f]{40,64}$/u);
  });

  it("P2 跨议题数据库：议题 A 的凭据进不了议题 B 的库、读不了议题 B 的 Redis 键", async () => {
    const pgA = tenantsA!.find((t) => t.kind === "postgres");
    const pgB = tenantsB!.find((t) => t.kind === "postgres");
    if (!pgA || !pgB) throw new Error("探针前置失败：postgres 租户没建出来。");
    const pg = running!.containers.postgres!;
    // 密码不进命令行：pgpass 文件走 stdin 进容器，用完即删（和生产「凭据不落 argv」同一条规矩）。
    const psql = 'umask 077; cat > /tmp/probe.pgpass; PGPASSFILE=/tmp/probe.pgpass psql -h "$3" -U "$1" -d "$2" -c "select 1"; rc=$?; rm -f /tmp/probe.pgpass; exit $rc';
    const as = (role: string, db: string, password: string) => execStdin(pg.name, ["sh", "-c", psql, "probe", role, db, pgHost], `*:5432:${db}:${role}:${password}\n`);
    const urlA = new URL(pgA.env.DATABASE_URL);
    const urlB = new URL(pgB.env.DATABASE_URL);
    const dbOf = (u: URL) => u.pathname.replace(/^\//u, "");
    // 正控：各自的凭据连各自的库（也证明 pgpass 机制本身通）。
    await as(decodeURIComponent(urlA.username), dbOf(urlA), pgA.password);
    await as(decodeURIComponent(urlB.username), dbOf(urlB), pgB.password);
    // 反控：议题 A 的角色连议题 B 的库——密码对，但库没给它 CONNECT 权限。
    const denied = await as(decodeURIComponent(urlA.username), dbOf(urlB), pgA.password).then(() => undefined, (e: unknown) => e as Error);
    expect(denied, "议题 A 的凭据连议题 B 的库应被拒").toBeInstanceOf(Error);
    expect(denied!.message).toContain("permission denied");

    // Redis：沙箱镜像里没有 redis-cli，用 node 原生 RESP 探。先发 AUTH、等到它的回复再发 GET，只按 GET 的回复判断。
    // 退出码：0=读到（值写 stdout）、10=GET 被拒（如 ACL 的 NOPERM）、11=连不上、12=超时、13=AUTH 被拒、14=键不存在、15=看不懂的回复；非 0 时回复写 stderr。
    const redisGet = [
      'const u=new URL(process.env.REDIS_URL),net=require("node:net");',
      'const s=net.connect(Number(u.port||6379),u.hostname);s.setTimeout(5000);',
      'let buf="",authed=false;',
      'const out=(c,t)=>{(c===0?process.stdout:process.stderr).write(t);process.exit(c)};',
      's.on("timeout",()=>out(12,buf));s.on("error",e=>out(11,String(e)));',
      's.on("connect",()=>s.write("AUTH "+decodeURIComponent(u.username)+" "+decodeURIComponent(u.password)+"\\r\\n"));',
      's.on("data",d=>{buf+=d;for(;;){const i=buf.indexOf("\\r\\n");if(i<0)return;const line=buf.slice(0,i);',
      'if(!authed){if(line[0]==="-")out(13,line);authed=true;buf=buf.slice(i+2);s.write("GET "+process.argv[1]+"\\r\\n");continue}',
      'if(line[0]==="-")out(10,line);',
      'if(line[0]==="$"){const n=Number(line.slice(1));if(n<0)out(14,line);if(buf.length<i+2+n+2)return;out(0,buf.slice(i+2,i+2+n))}',
      'out(15,line)}})',
    ].join("");
    const get = (key: string) => box!.exec(`node -e '${redisGet}' ${key}`);
    const rdA = tenantsA!.find((t) => t.kind === "redis");
    if (!rdA) throw new Error("探针前置失败：redis 租户没建出来。");
    const k = (t: { env: Record<string, string> }) => `${t.env.REDIS_PREFIX.replace(/:$/u, "")}:probe`;
    // 正控：议题 A 的沙箱用议题 A 的凭据读自己的键。
    const own = await get(k(rdA));
    expect(own.exitCode, `自己的键应可读（stderr：${own.stderr}）`).toBe(0);
    expect(own.stdout).toContain("owned-by-a");
    // 反控：同一沙箱读议题 B 的键——ACL 的键前缀 (~name:*) 把它挡下。
    const cross = await get(k(tenantsB!.find((t) => t.kind === "redis")!));
    expect(cross.exitCode, "读议题 B 的键应被 ACL 拒").toBe(10);
    expect(cross.stderr).toContain("NOPERM");
  });
});
