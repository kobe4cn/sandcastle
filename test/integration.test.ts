// 集成测试：正常路径（#1244）——假 forge、假沙箱、假 prep 会话，一个议题从 prep 走到合并。
// 只装接缝（src/main-deps.ts），main.ts 原样跑：不 mock 它的任何内部函数，git、worktree、门槛都是真的。
// 不真调 gh / podman / 网络：forge 是内存对象（test/integration-fixtures.ts），沙箱是宿主机 git worktree，
// 门槛脚本、安装命令都是 `true`。夹具输入全是假值，没有任何真实令牌、邮箱或 IP。
// Integration test: the happy path (#1244) — a fake forge, a fake sandbox and a fake prep session carry one
// ticket from prep all the way to a merge. Only the seam (src/main-deps.ts) is swapped in and main.ts runs as
// written: none of its internals are mocked; git, worktrees and the gate are real. Nothing calls gh / podman /
// the network for real: the forge is an in-memory object (test/integration-fixtures.ts), the sandbox is a host
// git worktree, and the gate / install commands are all `true`. Every fixture value is fake — no real tokens,
// emails or IPs anywhere.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTicketPipeline, type TicketPipeline } from "./integration-fixtures.ts";

// vitest 没有全局的慢用例预算（默认 5 秒），本用例真跑 git 与整条流水线，显式给 30 秒（验收标准 1）。
// Vitest has no global slow-case budget (the default is 5s) and this case really runs git plus the whole
// pipeline, so it gets an explicit 30s (acceptance criterion 1).
const TIMEOUT = 30_000;

/** 用例级恢复动作，afterEach 统一执行。 / Per-case restore steps, run together in afterEach. */
const restores: (() => void)[] = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()!();
  vi.restoreAllMocks();
});

it(
  "正常路径：议题从 prep 走到合并，最后议题关闭、状态标签清掉、合并被记录",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "sandcastle-it-home-"));
    restores.push(() => rmSync(root, { recursive: true, force: true }));
    // HOME 也隔离进临时目录：启动时 ensureSafeDirectory 写 ~/.gitconfig，不能碰真 home。
    // HOME is isolated into a temp dir too: startup's ensureSafeDirectory writes ~/.gitconfig, which must not touch the real home.
    const prevHome = process.env.HOME;
    process.env.HOME = root;
    restores.push(() => {
      process.env.HOME = prevHome;
    });

    const pipeline: TicketPipeline = createTicketPipeline({ issue: { number: 7, title: "夹具议题：加一个假功能", body: "正常路径用例的议题，不需要真的实现什么。" } });
    restores.push(() => pipeline.cleanup());

    // 隔离 cwd 与环境，再动态 import main.ts（它是带顶层 await 的脚本模块，加载即跑完主循环）。
    // chdir 写法与 test/blocker-branch.test.ts 相同。
    // Isolate cwd and environment, then dynamically import main.ts (a script module with top-level await: loading it runs the whole loop).
    // The chdir pattern matches test/blocker-branch.test.ts.
    const prevCwd = process.cwd();
    process.chdir(pipeline.work);
    restores.push(() => process.chdir(prevCwd));
    const prevOnly = process.env.SANDCASTLE_ONLY;
    process.env.SANDCASTLE_ONLY = "7";
    restores.push(() => {
      if (prevOnly === undefined) delete process.env.SANDCASTLE_ONLY;
      else process.env.SANDCASTLE_ONLY = prevOnly;
    });

    // exitWhenDone 结束时调 process.exit：拦下来记录调用码，测试进程自己不退。
    // 不能 vi.resetModules()：main.ts 要和夹具共享同一个 main-deps 模块实例，重置注册表会把注入断开。
    // exitWhenDone calls process.exit at the end: intercept it to record the code, and let the test process live on.
    // No vi.resetModules() here: main.ts must share the one main-deps module instance with the fixtures —
    // resetting the registry would sever the injection.
    let exitCode: number | undefined;
    vi.spyOn(process, "exit").mockImplementation(((code: number | undefined) => {
      // lifecycle.ts 的 exitWhenDone 是无参调 process.exit()：undefined 记成 0。 / lifecycle.ts's exitWhenDone calls process.exit() with no argument: record undefined as 0.
      exitCode = code ?? 0;
      return undefined as never;
    }) as typeof process.exit);

    pipeline.install();
    try {
      await import("../src/main.ts");
    } catch (e) {
      // 失败时把假 forge 收到的调用打出来，红-绿调试时能直接看到流水线走到了哪一步。
      // On failure dump what the fake forge received, so a red run shows straight away how far the pipeline got.
      throw new Error(`main.ts 抛错了（forge 记录：${pipeline.forge.log()}）`, { cause: e });
    }

    // 跑完即退出：exitWhenDone 在模块结尾装了一个 2 秒的宽限定时器才调 process.exit，
    // import 返回时还没到点，等它触发（仍在 30 秒预算内）。
    // A finished run exits: exitWhenDone arms a 2-second grace timer before calling process.exit at the end of the
    // module — the point hasn't arrived when the import resolves, so wait for it (still inside the 30s budget).
    await vi.waitFor(
      () => {
        expect(exitCode).toBe(0);
      },
      { timeout: 5_000, interval: 100 },
    );

    // 议题已被合并后关闭。 / The ticket was closed after the merge.
    expect(pipeline.forge.issueState("7")).toBe("closed");
    // 合并调用被记录（验收标准 1）。 / The merge call was recorded (acceptance criterion 1).
    expect(pipeline.forge.merges).toEqual([{ id: "1", method: "rebase" }]);
    // PR 开过、正文带关闭引用。 / A PR was opened whose body carries the closing reference.
    expect(pipeline.forge.pulls.get("1")?.body).toContain("Closes #7");
    // 合并尾段把远端分支删掉了（main.ts 合并完成后 push --delete），远端不再有 sandcastle/issue-7。
    // The merge tail deleted the remote branch (push --delete right after the merge in main.ts): sandcastle/issue-7 is gone from the remote.
    expect(pipeline.git("ls-remote", "--heads", "origin").stdout).not.toContain("sandcastle/issue-7");
    // 状态标签的终态：清扫有 30 分钟节流（CLOSED_SWEEP_INTERVAL_MS），快测里清不掉，所以 prepped/reviewed 还在；
    // 合并进行中的 merging 与给人看的 pr-open 在正常路径上都不应残留。
    // The labels' final state: the sweep is throttled for 30 minutes (CLOSED_SWEEP_INTERVAL_MS) and can't run in a fast
    // test, so prepped/reviewed remain; neither the in-flight merging nor the human-facing pr-open may linger.
    const finalLabels = pipeline.forge.issueRecord("7")?.labels ?? [];
    expect(finalLabels).toContain("Sandcastle");
    expect(finalLabels).not.toContain("sandcastle:merging");
    expect(finalLabels).not.toContain("sandcastle:pr-open");
    // implement 的假会话真提交了改动（PR 正文的 Commits 节里有它的提交主题）。
    // The fake implement session really committed a change (the PR body's Commits section carries its subject).
    expect(pipeline.forge.pulls.get("1")?.body).toContain("feat: 夹具议题：加一个假功能");
  },
  TIMEOUT,
);
