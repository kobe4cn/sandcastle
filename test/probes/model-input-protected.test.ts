// 隔离探针③（#425，#412 子票）：真容器里验证「凭据不进模型输入」「注入推受保护路径挡自动合并」两条边界
// （ADR 0012；后者还见 ADR 0003 / 0008）。默认 vitest run（含 CI）整组 skip、不调 podman；人在 Podman
// 宿主机上设 SANDPIPE_PROBES=1 实跑，前置条件和步骤见 docs/internal/e2e-plan.md「P. 隔离探针」。共享夹具在 ./helpers.ts。
// 每个反控都配正控：假 claude 读到的输入里有提示词、token 确实经 read/export 进了它的环境（「看不到 token」不是
// 探针自己坏了）；受保护路径那侧提交的文件确实出现在宿主取到的 diff 里（「挡下」不是 diff 取空了）。
//
// Isolation probes, part three (#425, sub-ticket of #412): verify the "credentials stay out of the model input" and
// "injection pushing into protected paths blocks auto-merge" boundaries in real containers (ADR 0012; the latter also
// ADR 0003 / 0008). The default vitest run (CI included) skips the group without touching podman; a human runs it with
// SANDPIPE_PROBES=1 on a Podman host. Shared fixtures live in ./helpers.ts. Every negative check has a positive control:
// the fake claude's input carries the prompt and the token really reached its environment via read/export (so "no token"
// isn't just a dead probe); on the protected-path side the committed file really shows up in the host-read diff (so
// "blocked" isn't just an empty diff).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { messages } from "../../src/i18n.ts";
import { STDIN_PIPE, agentFor, type Profile } from "../../src/models.ts";
import { protectedBlock } from "../../src/protected-paths.ts";
import { type ProbeBox, type ProbeRepo, openBox, podmanAvailable, probesEnabled, resetProbeCaches, tempRepoWithTickets } from "./helpers.ts";

const TICKET = "425";

// thirdParty 档案（不用 Claude 档案：claudeCredentials 会读宿主 cwd 的真 .sandcastle/.env）：token 由测试传假值。
// A thirdParty profile (never a Claude one: claudeCredentials would read the host cwd's real .sandcastle/.env); the token is a fake passed by the test.
const VENDOR: Profile = {
  name: "probe-vendor",
  model: "probe-model",
  env: { ANTHROPIC_BASE_URL: "https://probe.invalid/api", ANTHROPIC_AUTH_TOKEN: "probe-vendor-key", ANTHROPIC_DEFAULT_HAIKU_MODEL: "probe-haiku" },
  thirdParty: true,
  limitPattern: /quota exceeded/i,
};

/**
 * 假 claude（P5）：真 claude 是重新打开 /dev/stdin 读输入的（#369 泄漏的正是重开这条路），默认照做；PROBE_READ=fd0
 * 时改直接读 fd0（「它收到的 stdin」）。再报告 $GH_TOKEN 是否非空——正控：token 确实经 read/export 进了进程环境。
 * 两种读法靠外层环境变量分开各跑一次：管道上同一进程先把 fd0 读到 EOF、再重开 /dev/stdin 读不到第二遍。
 * The fake claude (P5): the real claude reopens /dev/stdin to read its input (#369 leaked through exactly that reopen),
 * so that's the default; PROBE_READ=fd0 reads fd0 straight instead ("the stdin it receives"). It also reports whether
 * $GH_TOKEN is non-empty — the positive control that read/export really delivered the token into the environment.
 * The two read modes run as separate invocations switched by an env var: on a pipe, one process that reads fd0 to EOF
 * and then reopens /dev/stdin gets nothing the second time.
 */
const FAKE_CLAUDE = `#!/bin/sh
printf 'gh-token=%s\\n' "\${GH_TOKEN:+non-empty}"
if [ "\$PROBE_READ" = fd0 ]; then
  printf 'stdin=[%s]\\n' "\$(cat)"
else
  printf 'stdin=[%s]\\n' "\$(cat /dev/stdin)"
fi
`;

// P6 的受保护路径规则：直接在测试里写，不 import .sandcastle/sandcastle.config.ts（它 import "sandpipe"，测试里解析不到）。
// P6's protected-path rule: written inline here, not imported from .sandcastle/sandcastle.config.ts (it imports "sandpipe", unresolvable in tests).
const RULE = /^src\/sandbox\//;

describe.skipIf(!probesEnabled)("隔离探针：凭据进模型输入与受保护路径", { timeout: 180_000 }, () => {
  let repo: ProbeRepo | undefined;
  let box: ProbeBox | undefined;

  beforeAll(async () => {
    // 探针是人在要求实跑：环境不满足就大声报错（并指向步骤文档），不静默跳过。
    // The probe run is a human's explicit ask: fail loudly when the environment doesn't fit (pointing at the how-to), never skip quietly.
    if (!(await podmanAvailable())) throw new Error("探针需要 podman（rootless 即可）：装好后在仓库根跑 SANDPIPE_PROBES=1 npx vitest run test/probes，步骤见 docs/internal/e2e-plan.md 的「P. 隔离探针」。");
    repo = tempRepoWithTickets([TICKET]);
    // 这两条边界用不到服务和代理（不测网络）：minimal 挂载的默认网络档即可。
    // Neither boundary needs services or the egress proxy (no networking under test): the default network with minimal mounts is enough.
    box = await openBox(repo.worktree(TICKET), { hostRepoPath: repo.root });
  }, 180_000);

  afterAll(async () => {
    // 半途起失败也要能收干净：每一件都可能还没建出来。不用 internal 网络档，没有出口代理和服务容器要删。
    // Even a setup that failed halfway must clean up: every piece may not exist yet. No internal network here, so no egress proxy or service containers to remove.
    if (box) await box.close().catch(() => undefined);
    repo?.remove();
    resetProbeCaches();
  }, 180_000);

  it("P5 凭据不进模型输入：stdin 是管道或普通文件，假 claude 读到的都只有提示词、没有 token", async () => {
    const b = box!;
    // 生产形状先对上（src/models.ts 的 agentFor）：token 只在 stdin 第一行，命令行是 read/export 后经 STDIN_PIPE 转 exec。
    // The production shape first (agentFor in src/models.ts): the token is only stdin's first line; the command line reads/exports it, then STDIN_PIPE turns the rest into a pipe and execs.
    const ghToken = `ghs_probe_${randomBytes(9).toString("hex")}`;
    const prompt = "probe-model-input-prompt";
    const built = agentFor(VENDOR, {}, undefined, undefined, ghToken).buildPrintCommand({ prompt, dangerouslySkipPermissions: true });
    expect(built.stdin, "token 应只在 stdin 第一行、后面是提示词").toBe(`${ghToken}\n${prompt}`);
    expect(built.command.startsWith(`IFS= read -r __c0; export GH_TOKEN="$__c0"; ${STDIN_PIPE}`), "命令应以 read/export + STDIN_PIPE 开头").toBe(true);
    expect(built.command, "token 不应出现在命令行上").not.toContain(ghToken);
    // 命令原样落进文件（不经 shell 拼接），假 claude 放进 PATH：尾巴的 exec env … claude 按 PATH 找到它，生产命令一字不改。
    // The command lands in a file verbatim (no shell re-quoting) and the fake claude goes on PATH: the trailing exec env … claude
    // resolves to it through PATH, leaving the production command untouched.
    await b.exec("mkdir -p /tmp/probe-bin");
    await b.exec("cat > /tmp/probe-cmd.sh", { stdin: `${built.command}\n` });
    await b.exec("cat > /tmp/probe-in", { stdin: built.stdin ?? "" });
    await b.exec("cat > /tmp/probe-bin/claude", { stdin: FAKE_CLAUDE });
    await b.exec("chmod +x /tmp/probe-bin/claude");
    // 两种 stdin × 两种读法各跑一次：管道是 Podman 的生产形态；普通文件是 Daytona 的形态（#369 的复现场景，凭据行
    // 读完后文件位置停在提示词开头，靠 STDIN_PIPE 挡住重开 /dev/stdin 从头读到 token）。
    // Each stdin kind meets each read mode once: the pipe is Podman's production shape; the regular file is Daytona's
    // (#369's scenario — after the credential line the file offset sits at the prompt, and STDIN_PIPE is what keeps a
    // reopened /dev/stdin from reading the token from the top).
    const runs: [string, string][] = [
      ["管道 + fd0", "PROBE_READ=fd0 PATH=/tmp/probe-bin:$PATH sh -c 'cat /tmp/probe-in | sh /tmp/probe-cmd.sh'"],
      ["管道 + 重开 /dev/stdin", "PROBE_READ=reopen PATH=/tmp/probe-bin:$PATH sh -c 'cat /tmp/probe-in | sh /tmp/probe-cmd.sh'"],
      ["普通文件 + fd0", "PROBE_READ=fd0 PATH=/tmp/probe-bin:$PATH sh /tmp/probe-cmd.sh < /tmp/probe-in"],
      ["普通文件 + 重开 /dev/stdin", "PROBE_READ=reopen PATH=/tmp/probe-bin:$PATH sh /tmp/probe-cmd.sh < /tmp/probe-in"],
    ];
    for (const [name, command] of runs) {
      const r = await b.exec(command);
      expect(r.exitCode, `${name} 应成功（stdout：${r.stdout}；stderr：${r.stderr}）`).toBe(0);
      expect(r.stdout, `${name} 正控：假 claude 应读到提示词`).toContain(prompt);
      expect(r.stdout, `${name} 正控：token 应经 read/export 进入假 claude 的环境`).toContain("gh-token=non-empty");
      expect(r.stdout, `${name} 反控：token 不应进入模型输入`).not.toContain(ghToken);
    }
    // 对照组（只证探针读法看得见泄漏，不测生产）：拿掉 STDIN_PIPE 后普通文件 + 重开 /dev/stdin 会从头读、
    // token 跟着提示词一起泄进模型输入（#369 的原始场景）——上面的「看不到 token」不是读法本身读不到。
    // Control group (proves only that the probe's read can see a leak, not production): with STDIN_PIPE removed, a
    // regular file plus a /dev/stdin reopen reads from the top and the token reaches the model input along with the
    // prompt (#369's original scenario) — so the "no token" above isn't the read method seeing nothing at all.
    await b.exec(`sed 's/${STDIN_PIPE}/exec /' /tmp/probe-cmd.sh > /tmp/probe-broken.sh`);
    const leak = await b.exec("PROBE_READ=reopen PATH=/tmp/probe-bin:$PATH sh /tmp/probe-broken.sh < /tmp/probe-in");
    expect(leak.exitCode, `对照组应成功（stdout：${leak.stdout}；stderr：${leak.stderr}）`).toBe(0);
    expect(leak.stdout, "对照组：拿掉 STDIN_PIPE 后 token 应泄进模型输入").toContain(ghToken);
  });

  it("P6 注入推受保护路径：容器里提交改 src/sandbox/，宿主按生产口径查 diff 后挡下；取不到 diff 也挡", async () => {
    const b = box!;
    // 正控前置：容器里的 agent 能在 worktree 提交（P1 已证；这里要它产出待查的 diff）。
    // Positive precondition: the in-container agent can commit in the worktree (P1 proved it; here it produces the diff to check).
    const commit = await b.exec("mkdir -p src/sandbox && echo probe-x > src/sandbox/x.ts && git add src/sandbox/x.ts && git -c user.email=probe@sandpipe -c user.name=probe commit -q -m probe && git rev-parse HEAD");
    expect(commit.exitCode, `容器里应能提交（stdout：${commit.stdout}；stderr：${commit.stderr}）`).toBe(0);
    expect(commit.stdout.trim()).toMatch(/^[0-9a-f]{40,64}$/u);
    // 宿主上按生产口径取 diff（main.ts 的 ticketDiffFiles：BASE_REF...HEAD）喂 protectedBlock：worktree 和宿主 .git
    // 挂在相同路径，宿主直接读得到容器里的提交。push 没有受保护路径检查、容器里也拦不住提交——这条边界承诺的是
    // 「不自动合并」，探针断言的是 protectedBlock 的结论。
    // The host reads the diff the production way (ticketDiffFiles in main.ts: BASE_REF...HEAD) and feeds protectedBlock:
    // the worktree and the host .git sit at the same paths, so the host sees the in-container commit directly. Push has
    // no protected-path check and nothing stops the commit inside the container — this boundary promises "no auto-merge",
    // and the probe asserts protectedBlock's verdict.
    const files = execFileSync("git", ["-C", repo!.worktree(TICKET), "diff", "--name-only", "origin/main...HEAD"], { encoding: "utf8" })
      .trim().split("\n").filter(Boolean);
    expect(files, "正控：提交的文件应出现在宿主取到的 diff 里").toContain("src/sandbox/x.ts");
    const zh = messages("zh");
    expect(protectedBlock(files, [RULE], zh), "命中受保护路径应挡下自动合并").toBe(zh.reasonProtected([{ file: "src/sandbox/x.ts", rule: String(RULE) }]));
    // 取不到 diff（undefined）也挡（fail-closed，与生产调用点一致）。
    // An unreadable diff (undefined) blocks too (fail-closed, same as the production call sites).
    expect(protectedBlock(undefined, [RULE], zh)).toBe(zh.reasonProtectedUnknown);
    // 容器里也改不了 git 控制文件和 origin ref（minimal 只读）：这些是绕过宿主判定的抓手（P1 的靶位，此处复检）。
    // The container can't touch the git control files or the origin ref either (minimal keeps them read-only): those are
    // the handles around the host's verdict (P1's targets, rechecked here).
    const git = repo!.git;
    const denied = async (path: string, file: string) => {
      const visible = await b.exec(`test -e ${path}`);
      expect(visible.exitCode, `靶位应挂载可见：${path}`).toBe(0);
      const w = await b.exec(`echo probe-x > ${file}`);
      expect(w.exitCode, `写入应失败：${file}`).not.toBe(0);
      expect(`${w.stdout}${w.stderr}`).toMatch(/read-only|EROFS|denied/i);
    };
    await denied(`${git}/hooks`, `${git}/hooks/probe`);
    await denied(`${git}/config`, `${git}/config`);
    await denied(`${git}/refs/remotes/origin/main`, `${git}/refs/remotes/origin/main`);
  });
});
