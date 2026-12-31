// 集成测试：正常路径（#1244）、gate 失败一次后修复再通过（#1245）与「与 main 冲突 → rebase → 合并」（#1246）
// ——假 forge、假沙箱、假会话，议题从 prep 走到合并。
// 只装接缝（src/main-deps.ts），main.ts 原样跑：不 mock 它的任何内部函数，git、worktree、门槛都是真的。
// 不真调 gh / podman / 网络：forge 是内存对象（test/integration-fixtures.ts），沙箱是宿主机 git worktree，
// 门槛脚本、安装命令默认都是 `true`（gate 用例换成真 sh 脚本）。夹具输入全是假值，没有任何真实令牌、邮箱或 IP。
// Integration tests: the happy path (#1244), "gate fails once, fix, then merge" (#1245) and "conflict with main →
// rebase → merge" (#1246) — a fake forge, a fake sandbox and fake sessions carry a ticket from prep all the way to a
// merge. Only the seam (src/main-deps.ts) is swapped in and main.ts runs as written: none of its internals are
// mocked; git, worktrees and the gate are real. Nothing calls gh / podman / the network for real: the forge is an
// in-memory object (test/integration-fixtures.ts), the sandbox is a host git worktree, and the gate / install
// commands default to `true` (the gate case swaps in a real sh script). Every fixture value is fake — no real tokens,
// emails or IPs anywhere.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readBoardForge } from "../src/board-forge.ts";
import { readEvents } from "../src/events.ts";
import { createTicketPipeline, git, type MemoryForge, type TicketPipeline } from "./integration-fixtures.ts";

// vitest 没有全局的慢用例预算（默认 5 秒），用例真跑 git 与整条流水线，显式给 30 秒（验收标准 1）。
// Vitest has no global slow-case budget (the default is 5s) and the cases really run git plus the whole
// pipeline, so they get an explicit 30s (acceptance criterion 1).
const TIMEOUT = 30_000;

/** 用例级恢复动作，afterEach 统一执行。 / Per-case restore steps, run together in afterEach. */
const restores: (() => void)[] = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()!();
  vi.restoreAllMocks();
});

/** 建临时 HOME 并隔离：启动时 ensureSafeDirectory 写 ~/.gitconfig，不能碰真 home。 / Create and isolate a temp HOME: startup's ensureSafeDirectory writes ~/.gitconfig, which must not touch the real home. */
function isolateHome(): void {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-it-home-"));
  restores.push(() => rmSync(root, { recursive: true, force: true }));
  const prevHome = process.env.HOME;
  process.env.HOME = root;
  restores.push(() => {
    process.env.HOME = prevHome;
  });
}

/** 隔离 cwd 到流水线的 work clone、限定 SANDCASTLE_ONLY：都要在动态 import main.ts 之前做好。 / Isolate cwd into the pipeline's work clone and pin SANDCASTLE_ONLY: both before dynamically importing main.ts. */
function isolateRunEnv(pipeline: TicketPipeline, only: string): void {
  // chdir 写法与 test/blocker-branch.test.ts 相同。 / The chdir pattern matches test/blocker-branch.test.ts.
  const prevCwd = process.cwd();
  process.chdir(pipeline.work);
  restores.push(() => process.chdir(prevCwd));
  const prevOnly = process.env.SANDCASTLE_ONLY;
  process.env.SANDCASTLE_ONLY = only;
  restores.push(() => {
    if (prevOnly === undefined) delete process.env.SANDCASTLE_ONLY;
    else process.env.SANDCASTLE_ONLY = prevOnly;
  });
}

/** 拦下 exitWhenDone 结束时的 process.exit 记退出码，测试进程自己不退。 / Intercept the process.exit exitWhenDone calls at the end, recording the code; the test process lives on. */
function interceptExit(): { code: () => number | undefined } {
  let exitCode: number | undefined;
  vi.spyOn(process, "exit").mockImplementation(((code: number | undefined) => {
    // lifecycle.ts 的 exitWhenDone 是无参调 process.exit()：undefined 记成 0。 / lifecycle.ts's exitWhenDone calls process.exit() with no argument: record undefined as 0.
    exitCode = code ?? 0;
    return undefined as never;
  }) as typeof process.exit);
  return { code: () => exitCode };
}

/** 动态 import 让 main.ts 跑完主循环（它是带顶层 await 的脚本模块，加载即跑完）；失败时把假 forge 收到的调用打出来，红-绿调试时能直接看到流水线走到了哪一步。 / Dynamically import so main.ts runs its whole loop (a script module with top-level await: loading it runs it); on failure dump what the fake forge received, so a red run shows straight away how far the pipeline got. */
async function runMain(specifier: string, forge: MemoryForge): Promise<void> {
  try {
    await import(specifier);
  } catch (e) {
    throw new Error(`main.ts 抛错了（forge 记录：${forge.log()}）`, { cause: e });
  }
}

/** 等 exitWhenDone 的 2 秒宽限定时器触发完并确认退出码是 0（import 返回时还没到点）。 / Wait out exitWhenDone's 2-second grace timer and confirm the exit code is 0 (the point hasn't arrived when the import resolves). */
async function awaitExit(code: () => number | undefined): Promise<void> {
  await vi.waitFor(
    () => {
      expect(code()).toBe(0);
    },
    { timeout: 5_000, interval: 100 },
  );
}

it(
  "正常路径：议题从 prep 走到合并，最后议题关闭、状态标签清掉、合并被记录",
  async () => {
    isolateHome();
    const pipeline: TicketPipeline = createTicketPipeline({ issue: { number: 7, title: "夹具议题：加一个假功能", body: "正常路径用例的议题，不需要真的实现什么。" } });
    restores.push(() => pipeline.cleanup());
    isolateRunEnv(pipeline, "7");
    const exit = interceptExit();

    pipeline.install();
    // 不能 vi.resetModules()：main.ts 要和夹具共享同一个 main-deps 模块实例，重置注册表会把注入断开。
    // No vi.resetModules() here: main.ts must share the one main-deps module instance with the fixtures —
    // resetting the registry would sever the injection.
    await runMain("../src/main.ts", pipeline.forge);
    await awaitExit(exit.code);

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
    // 控制器每轮写工厂快照（#1378）：main.ts 原样跑过后，项目目录下留有读得回的 board-forge.json——议题 7 已合并
    // 关闭、不在 picked 列表里，卡住和待审都是 0（两份清单都空）；轮询间隔是夹具档案里配的 50 毫秒（不是默认的 10 分钟）。
    // The controller writes the factory snapshot every pass (#1378): after main.ts ran as written, the project directory
    // holds a board-forge.json that reads back — ticket 7 is merged and closed and out of the picked listing, so stuck
    // and review are both 0 (both lists empty); the poll interval is the 50 ms the fixture profile configures (not the
    // default 10 minutes).
    expect(readBoardForge(pipeline.work)).toMatchObject({ pollIntervalMs: 50, review: 0, stuck: 0, stuckCards: [], reviewCards: [] });
  },
  TIMEOUT,
);

it(
  "gate 失败一次后修复再通过：fix 会话恰好修一次、复审通过，最后合并、议题关闭",
  async () => {
    isolateHome();
    // 门槛用临时仓库里的真 sh 脚本（不 mock runGate）：implement 不生成 fix-applied.md，第一次失败；
    // fix 会话提交它之后重跑通过。gate-runs 写在流水线根目录（worktree 之外，不进 diff），数行数就是 gate 次数；
    // {ROOT} 占位符由夹具替换成 shellQuote 过的根目录。
    // The gate is a real sh script in the temp repo (runGate is not mocked): implement never creates
    // fix-applied.md, so the first run fails; after the fix session commits it, the rerun passes. gate-runs is
    // written into the pipeline root (outside the worktree, out of the diff), so its line count is the gate count;
    // the fixture replaces the {ROOT} placeholder with the shell-quoted root.
    const pipeline = createTicketPipeline({
      issue: { number: 8, title: "夹具议题二：gate 失败后修复", body: "gate 失败一次、fix 会话修复后再合并的用例，不需要真的实现什么。" },
      gateScript: "echo run >> {ROOT}/gate-runs && test -f fix-applied.md",
    });
    restores.push(() => pipeline.cleanup());
    isolateRunEnv(pipeline, "8");
    const exit = interceptExit();

    pipeline.install();
    // main.ts 每个模块限定符只执行一次：换带查询串的导入让它重新执行，而它 import 的 src/main-deps.ts
    // 不带查询串、仍是同一实例（注入不断开）；不能用 vi.resetModules()（会断开注入）。
    // main.ts executes once per module specifier: a query-stringed import makes it re-run, while its plain
    // src/main-deps.ts import stays the same instance (the injection stays connected); vi.resetModules() is not
    // an option (it would sever the injection).
    const mainUrl = "../src/main.ts?case=gate-fix";
    await runMain(mainUrl, pipeline.forge);
    await awaitExit(exit.code);

    // gate 跑了恰好 2 次：第一次失败（没有 fix-applied.md）、fix 之后重跑通过。
    // The gate ran exactly twice: the first failed (no fix-applied.md), the rerun after the fix passed.
    const gateRuns = readFileSync(join(pipeline.root, "gate-runs"), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
    expect(gateRuns).toHaveLength(2);

    // fix 会话恰好一次；会话顺序全程就是 prep → implement → review → fix → re-review
    // （复审是 fix 有新提交且第二次 gate 通过后必起的会话，多余或缺失的阶段都会在这里红）。
    // The fix session ran exactly once; the session order across the run is prep → implement → review → fix →
    // re-review (a re-review is mandatory once the fix committed and the second gate passed — any extra or
    // missing phase turns this red).
    expect(pipeline.sessions.filter((phase) => phase === "fix")).toHaveLength(1);
    expect(pipeline.sessions).toEqual(["prep", "implement", "review", "fix", "re-review"]);

    // 门槛失败只记一条 phase "gate" 的失败事件（不打标签、不留评论、不发通知）。
    // The gate failure records exactly one failure event with phase "gate" (no labels, no comments, no notification).
    const events = readEvents(pipeline.work);
    expect(events.filter((ev) => ev.phase === "gate")).toHaveLength(1);

    // 一次 rebase 合并；议题 8 由合并正文里的 Closes #8 关掉。
    // One rebase merge; issue 8 was closed by the merge's Closes #8.
    expect(pipeline.forge.merges).toEqual([{ id: "1", method: "rebase" }]);
    expect(pipeline.forge.issueState("8")).toBe("closed");

    // PR 正文带关闭引用、implement 的提交主题和 fix 的提交主题（Commits 节列分支上全部提交）。
    // The PR body carries the closing reference plus both the implement and the fix commit subjects (the Commits
    // section lists every commit on the branch).
    const pr = pipeline.forge.pulls.get("1");
    expect(pr?.body).toContain("Closes #8");
    expect(pr?.body).toContain("feat: 夹具议题二：gate 失败后修复");
    expect(pr?.body).toContain("fix: 修复门槛失败");

    // 合并尾段删远端分支；标签终态同正常路径：节流清不掉 prepped/reviewed，merging / pr-open 不残留。
    // The merge tail deleted the remote branch; the labels' final state matches the happy path: the throttle keeps
    // prepped/reviewed, while neither merging nor pr-open may linger.
    expect(pipeline.git("ls-remote", "--heads", "origin").stdout).not.toContain("sandcastle/issue-8");
    const finalLabels = pipeline.forge.issueRecord("8")?.labels ?? [];
    expect(finalLabels).toContain("Sandcastle");
    expect(finalLabels).not.toContain("sandcastle:merging");
    expect(finalLabels).not.toContain("sandcastle:pr-open");
  },
  TIMEOUT,
);

/** 在 bare origin 的 main 上推一个与议题分支冲突的提交：另 clone 一份 bare origin，给 fake-change.md 写不同内容（与 implement 会话的提交成 add/add 冲突）。 / Push a commit onto the bare origin's main that conflicts with the ticket branch: clone the bare origin afresh and give fake-change.md different content (an add/add conflict against the implement session's commit). */
function pushConflictingMainCommit(origin: string, root: string): void {
  const clone = join(root, "conflict-clone");
  git(root, ["clone", origin, clone]);
  git(clone, ["config", "user.email", "fixture@example.invalid"]);
  git(clone, ["config", "user.name", "fixture-author"]);
  writeFileSync(join(clone, "fake-change.md"), "# main 上的冲突版本（集成测试，全部假数据）\n\n与议题分支改同一文件。\n");
  git(clone, ["add", "fake-change.md"]);
  git(clone, ["commit", "-m", "chore: main 上的冲突提交（夹具）"]);
  git(clone, ["push", "origin", "main"]);
}

it(
  "与 main 冲突 → rebase → 合并：冲突提交触发 rebase 补救，解冲突后合并、议题关闭",
  async () => {
    isolateHome();
    // 冲突提交挂在 onCreatePr：PR 一开，bare origin 的 main 上就有改同一文件的提交（add/add 冲突）。
    // prMergeable 恒 clean（waitForChecks 的冲突判定要连续两轮、间隔 30 秒，快测里靠不上），所以夹具的 mergePr
    // 按「分支没包含 main 就抛错」来触发 rebase 补救——这正是生产路径撞冲突时的入口（merge-flow.ts）。
    // The conflicting commit hangs off onCreatePr: the moment the PR opens, the bare origin's main carries a commit
    // touching the same file (an add/add conflict). prMergeable is always clean (waitForChecks' conflict verdict needs
    // two consecutive rounds 30s apart — unusable in a fast test), so the fixture's mergePr throws when the branch
    // doesn't contain main, which is exactly the entry the production path hits on a conflict (merge-flow.ts).
    const pipeline = createTicketPipeline({
      issue: { number: 9, title: "夹具议题三：与 main 冲突后 rebase 合并", body: "开 PR 后 main 出现冲突提交、走 rebase 补救的用例，不需要真的实现什么。" },
      onCreatePr: () => pushConflictingMainCommit(pipeline.origin, pipeline.root),
    });
    restores.push(() => pipeline.cleanup());
    isolateRunEnv(pipeline, "9");
    const exit = interceptExit();

    pipeline.install();
    // 同前两个用例：换带查询串的导入让 main.ts 重新执行，而 src/main-deps.ts 不带查询串、注入不断开。
    // Same as the other two cases: a query-stringed import re-runs main.ts, while the plain src/main-deps.ts import
    // keeps the injection connected.
    await runMain("../src/main.ts?case=conflict-rebase", pipeline.forge);
    await awaitExit(exit.code);

    // rebase 解冲突恰好一次：会话顺序全程就是 prep → implement → review → rebase → re-review
    // （冲突会话之后复审是必经阶段，多出或漏掉的阶段都会在这里红）。
    // Conflict resolution ran exactly once: the session order across the run is prep → implement → review → rebase →
    // re-review (a re-review always follows the conflict session — any extra or missing phase turns this red).
    expect(pipeline.sessions).toEqual(["prep", "implement", "review", "rebase", "re-review"]);

    // 恰好一条合并记录：mergePr 第一次抛错（分支没包含 main）不进 merges，rebase 后的合并才成功。
    // Exactly one merge record: mergePr's first throw (branch without main) never lands in merges; the merge after
    // the rebase did.
    expect(pipeline.forge.merges).toEqual([{ id: "1", method: "rebase" }]);
    expect(pipeline.forge.issueState("9")).toBe("closed");

    // bare origin 的 main 同时装着 main 上的冲突提交和议题分支的提交，fake-change.md 是解决后的内容。
    // The bare origin's main carries both the conflict commit from main and the ticket branch's commit, and
    // fake-change.md holds the resolved content.
    const subjects = git(pipeline.origin, ["log", "--format=%s", "main"]);
    expect(subjects).toContain("chore: main 上的冲突提交（夹具）");
    expect(subjects).toContain("feat: 夹具议题三：与 main 冲突后 rebase 合并");
    expect(git(pipeline.origin, ["show", "main:fake-change.md"])).toContain("冲突已解决");

    // push 前发的 rebase-from 标记评论在 PR 上（#914 的 fail-closed 标记，force-push 之前发）。 / The rebase-from
    // marker posted before the push is on the PR (the #914 fail-closed marker, posted before the force-push).
    const pr = pipeline.forge.pulls.get("1");
    expect(pr?.comments.some((c) => c.body.startsWith("<!-- sandcastle:rebase-from last="))).toBe(true);

    // 合并尾段删远端分支；标签终态同前两个用例：节流清不掉 prepped/reviewed，merging / pr-open 不残留。
    // The merge tail deleted the remote branch; the labels' final state matches the other two cases: the throttle
    // keeps prepped/reviewed, while neither merging nor pr-open may linger.
    expect(pipeline.git("ls-remote", "--heads", "origin").stdout).not.toContain("sandcastle/issue-9");
    const finalLabels = pipeline.forge.issueRecord("9")?.labels ?? [];
    expect(finalLabels).toContain("Sandcastle");
    expect(finalLabels).not.toContain("sandcastle:merging");
    expect(finalLabels).not.toContain("sandcastle:pr-open");
  },
  TIMEOUT,
);
