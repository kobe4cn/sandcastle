// 仓库内 Podman provider 的纯函数（S02，#205；S03，#206）：podman run 参数、cgroup 计数解析、超限说明、命令包装与超时收割。真实容器验证见 PR 里的 inspect 和压力测试记录。
// S07b（#315）补一条 limitedPodman 的网络选择：mock node:child_process 的 execFile 记下参数，不真跑 podman。
// #416 补 packed-refs-only 分支的 minimal 挂载用例：分支只在 packed-refs 里时 refs/heads/<分支>/ 不存在，create 要先建目录再挂，否则可写层落空、会话没法提交。
// #812 再补 minimal 的 fail fast 用例：分支 ref 目录那层可写挂载缺失（分支读不到、计划缺层、目录建不出来）时 create 直接拒绝、容器不起。
// #823 补 actualMounts 的三条分支：ref 路径不是目录（注入不报错的 mkdir 才走得到）、计划缺分支 ref 层（注入 plan 过滤）、其余可写层建不出来。
// #1278 打回意见补被信号杀掉的用例：close(null) 的 podman exec 客户端按上游口径返回 1，exec 与 interactiveExec 都不再当成成功。
// #823 adds three actualMounts branches: the ref path isn't a directory (only reachable with an injected silent mkdir), the plan lacks the branch ref layer (injected plan filter), and another writable layer can't be created.
// Pure functions of the in-repo Podman provider (S02, #205; S03, #206): podman run args, cgroup counter parsing, limit-hit descriptions, command wrapping and timeout reaping. Real-container evidence is in the PR's inspect and stress-test records.
// S07b (#315) adds one for limitedPodman's network choice: node:child_process's execFile is mocked to record arguments; no real podman runs.
// #416 adds the minimal-mount case for a packed-refs-only branch: when the branch lives only in packed-refs, refs/heads/<branch>/ is gone, so create must mkdir before mounting or the writable layer silently goes missing and the session can't commit.
// #812 adds the fail-fast cases for minimal: when the branch ref directory's writable layer is missing (branch unreadable, the layer absent from the plan, or the directory can't be created), create refuses outright and no container starts.
// The #1278 review follow-up adds signal-kill cases: a podman exec client closed with a null code returns 1 per upstream's convention, in exec and interactiveExec alike.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { dirname, join } from "node:path";
import { type BindMountCreateOptions } from "@ai-hero/sandcastle";
import { defaultImageName } from "@ai-hero/sandcastle/sandboxes/podman";
import { describe, expect, it, vi } from "vitest";
import { actualMounts, ALIVE_SCRIPT, describeLimitHit, describePidsAtLimit, EXIT_GRACE_MS, keepWarning, limitedPodman, parseAlive, parseCounters, parseReap, PROBE_MS, REAP_SCRIPT, RUN_TIMEOUT_MS, runArgs, wrapCommand } from "../src/sandbox/podman.ts";
import { planMounts } from "../src/sandbox/mounts.ts";
import { setTermLanguage } from "../src/term.ts";
import { sandboxGoneLine } from "../src/lifecycle.ts";

// 换 execFile（provider 内部 run 走它）：默认成功回 "ok"，`execReply` 可按参数改回复或报错；execFileSync（只有退出清理用）只记参数不真跑；
// spawn 换成假进程（EventEmitter + PassThrough 管道 + kill spy），测试自己发 exit / close（#340）。
// execFile is replaced (the provider's internal run goes through it): it succeeds with "ok" by default, and `execReply` can change the reply or
// fail by arguments; execFileSync (used only by exit cleanup) just records its arguments; spawn becomes a fake process (EventEmitter +
// PassThrough pipes + a kill spy) and tests emit exit / close themselves (#340).
const podmanCalls = vi.hoisted(() => [] as string[][]);
const syncCalls = vi.hoisted(() => [] as string[][]);
const runOpts = vi.hoisted(() => [] as unknown[]);
const execReply = vi.hoisted(() => ({ fn: undefined as ((args: string[]) => string | Error) | undefined }));
const spawned = vi.hoisted(() => [] as { proc: import("node:events").EventEmitter & { stdout: import("node:stream").PassThrough; stderr: import("node:stream").PassThrough; kill: (s?: string) => boolean }; kills: string[] }[]);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const fake = (_cmd: string, args: string[], opts: unknown, callback: (error: Error | null, stdout: string) => void) => {
    podmanCalls.push(args);
    runOpts.push(opts);
    const r = execReply.fn?.(args) ?? "ok";
    if (r instanceof Error) callback(r, "");
    else callback(null, r);
  };
  const fakeSpawn = () => {
    const kills: string[] = [];
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: (s?: string) => (kills.push(s ?? "SIGTERM"), true) });
    spawned.push({ proc, kills });
    return proc;
  };
  const fakeSync = (_cmd: string, args: string[]) => {
    syncCalls.push(args);
    return "";
  };
  return { ...actual, execFile: fake as unknown as typeof actual.execFile, execFileSync: fakeSync as unknown as typeof actual.execFileSync, spawn: fakeSpawn as unknown as typeof actual.spawn };
});


const base = { name: "sandcastle-x", image: "sandcastle:repo", workdir: "/home/agent/workspace", envFile: "/tmp/sandpipe-env-x/env", mounts: [{ hostPath: "/h/w", sandboxPath: "/home/agent/workspace" }, { hostPath: "/h/g", sandboxPath: "/g", readonly: true }] };

describe("runArgs", () => {
  it("带 --init、内存（swap 同值）和 PID 限额", () => {
    const args = runArgs({ ...base, cpus: 2, memoryMb: 4096, pids: 512 });
    expect(args.slice(0, 5)).toEqual(["run", "-d", "--init", "--name", "sandcastle-x"]);
    expect(args.join(" ")).toContain("--cpus 2 --memory 4096m --memory-swap 4096m --pids-limit 512");
    expect(args.join(" ")).toContain("--userns=keep-id:uid=1000,gid=1000");
    // env 改走 --env-file（#1236）：参数里不再出现 -e K=V。 / Env goes through --env-file (#1236): no more -e K=V in the args.
    expect(args).not.toContain("-e");
    expect(args[args.indexOf("--env-file") + 1]).toBe("/tmp/sandpipe-env-x/env");
    expect(args).toContain("/h/w:/home/agent/workspace:z");
    expect(args).toContain("/h/g:/g:ro,z");
    expect(args.slice(-4)).toEqual(["--entrypoint", "sleep", "sandcastle:repo", "infinity"]);
  });

  it("没配的限额不出现", () => {
    const args = runArgs({ ...base, pids: 64 });
    expect(args).not.toContain("--memory");
    expect(args).not.toContain("--cpus");
    expect(args).toContain("--pids-limit");
  });
});

describe("parseCounters", () => {
  it("读 memory.events 的 oom_kill 和 pids.events 的 max", () => {
    expect(parseCounters("low 0\nhigh 0\nmax 3\noom 1\noom_kill 1\nmax 7\n")).toEqual({ oom: 1, pids: 3 });
  });
  it("读不到返回 undefined", () => {
    expect(parseCounters("")).toBeUndefined();
  });
});

describe("describeLimitHit", () => {
  setTermLanguage("zh", {});
  const limits = { memoryMb: 256, pids: 64 };
  it("oom_kill 增加：内存超限", () => {
    expect(describeLimitHit({ oom: 0, pids: 0 }, { oom: 1, pids: 0 }, limits)).toBe("资源超限：内存超过上限 256 MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）");
  });
  it("pids max 增加：进程数超限", () => {
    expect(describeLimitHit({ oom: 0, pids: 2 }, { oom: 0, pids: 5 }, limits)).toContain("进程数到了上限 64");
  });
  it("计数没变：不算超限", () => {
    expect(describeLimitHit({ oom: 1, pids: 1 }, { oom: 1, pids: 1 }, limits)).toBeUndefined();
  });
  it("之后读不到且配了 PID 限额：报可能是进程数超限；没配不报", () => {
    expect(describeLimitHit({ oom: 0, pids: 0 }, undefined, limits)).toContain("可能是进程数到了上限 64");
    expect(describeLimitHit({ oom: 0, pids: 0 }, undefined, { memoryMb: 256 })).toBeUndefined();
  });
  it("宿主机看到的进程数离上限不超过 3 个（上限的 2%，至少 3）：算进程数打满；远低于上限或读不懂不报（整体验收 B2）", () => {
    expect(describePidsAtLimit("63\n", 64)).toBe("资源超限：进程数到了上限 64（现有 63 个），新进程起不来（runPolicy.resources.pids）");
    expect(describePidsAtLimit("61", 64)).toContain("runPolicy.resources.pids");
    expect(describePidsAtLimit("60", 64)).toBeUndefined();
    expect(describePidsAtLimit("501", 512)).toContain("上限 512");
    expect(describePidsAtLimit("10\n", 64)).toBeUndefined();
    expect(describePidsAtLimit("ok", 64)).toBeUndefined();
    expect(describePidsAtLimit("", 64)).toBeUndefined();
  });
  it("容器已关闭（或正在关闭）时读不到计数不报；读得到时真实超限照报（#331）", () => {
    expect(describeLimitHit({ oom: 0, pids: 0 }, undefined, limits, true)).toBeUndefined();
    expect(describeLimitHit({ oom: 0, pids: 0 }, undefined, limits, false)).toContain("可能是进程数到了上限 64");
    expect(describeLimitHit({ oom: 0, pids: 0 }, { oom: 1, pids: 0 }, limits, true)).toContain("内存超过上限 256 MiB");
  });
  it("英文文案", () => {
    setTermLanguage("en", {});
    expect(describeLimitHit(undefined, { oom: 1, pids: 0 }, limits)).toBe("resource limit hit: memory exceeded its 256 MiB limit and a process was OOM-killed (runPolicy.resources.memoryMb)");
    setTermLanguage("zh", {});
  });
});

describe("wrapCommand / REAP_SCRIPT / parseReap（S03，#206）", () => {
  it("包装命令先记下自己的 pid（= 进程组号）再 exec 成原命令，原命令作为 $1 原样传入", () => {
    const cmd = `echo "a'b" && sleep 1`;
    const args = wrapCommand("abc123", cmd);
    expect(args.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(args[2]).toBe('mkdir -p /tmp/.sandpipe 2>/dev/null; echo $$ > /tmp/.sandpipe/abc123.pid 2>/dev/null; exec sh -c "$1"');
    expect(args.slice(3)).toEqual(["sandpipe", cmd]);
  });

  it("收割脚本认进程组、SANDPIPE_EXEC 标记，扫全容器时跳过 PID 1 和 sleep infinity；TERM、宽限、KILL、查残留", () => {
    expect(REAP_SCRIPT).toContain("${d#/proc/}");
    expect(REAP_SCRIPT).toContain('grep -qx "SANDPIPE_EXEC=$id"');
    expect(REAP_SCRIPT).toContain('"sleep infinity "');
    expect(REAP_SCRIPT).toMatch(/kill -TERM[\s\S]*kill -KILL[\s\S]*LEFT/);
  });

  it("parseReap：REAPED n 是收掉的数量；LEFT 或读不懂的输出按有残留算", () => {
    expect(parseReap("REAPED 7\n")).toEqual({ killed: 7, left: false });
    expect(parseReap("LEFT 12 13")).toEqual({ killed: 0, left: true });
    expect(parseReap("podman exec failed: no such container")).toEqual({ killed: 0, left: true });
  });
});

describe("limitedPodman 的网络选择（S07b，#315）", () => {
  const co: BindMountCreateOptions = { hostRepoPath: "/h/repo", worktreePath: "/h/wt", mounts: [{ hostPath: "/h/wt", sandboxPath: "/home/agent/workspace" }], env: {} };
  // 上游的 provider 类型没把 create 写出来（运行时有、结构上鸭子类型），这里断言成带 create 的形状再调。 / Upstream's provider type omits create (present at runtime; the shape is duck-typed), so assert the create-bearing shape before calling.
  const create = (options: Parameters<typeof limitedPodman>[0]) => (limitedPodman(options) as unknown as { create: (o: BindMountCreateOptions) => Promise<{ close: () => Promise<void> }> }).create(co);
  const runCall = () => podmanCalls.find((c) => c[0] === "run")!;
  // 把 --network <net> 两个参数剥掉、容器名（随机 UUID）归一化再比，其余应逐字一致。 / Strip the --network <net> pair and normalize the random-UUID container name before comparing; everything else must match verbatim.
  const stripNetwork = (args: string[]) => args.filter((a, i) => a !== "--network" && args[i - 1] !== "--network").map((a) => /^sandcastle-/.test(a) ? "sandcastle-x" : a);
  // --env-file 后面是 mkdtemp 随机目录里的 env 文件路径（#1236），归一化成占位符再逐字比。 / The --env-file value is an env file path inside a random mkdtemp dir (#1236); normalize it to a placeholder before comparing.
  const normEnvFile = (args: string[]) => args.map((a, i) => (args[i - 1] === "--env-file" ? "<envfile>" : a));
  const norm = (args: string[]) => stripNetwork(normEnvFile(args));

  it("不给 serviceNetwork 时 run 参数和现在逐字一致，没有 --network", async () => {
    podmanCalls.length = 0;
    const box = await create({});
    const args = runCall();
    const name = args[4]!;
    expect(name).toMatch(/^sandcastle-/);
    expect(normEnvFile(args)).toEqual([
      "run", "-d", "--init", "--name", name, "--user", "1000:1000", "--userns=keep-id:uid=1000,gid=1000",
      "-w", "/home/agent/workspace", "--env-file", "<envfile>", "-v", "/h/wt:/home/agent/workspace:z",
      "--entrypoint", "sleep", defaultImageName("/h/repo"), "infinity",
    ]);
    await box.close();
  });

  it("给了 serviceNetwork 且不是 internal 时加 --network <serviceNetwork>，其余逐字一致", async () => {
    podmanCalls.length = 0;
    const box = await create({ serviceNetwork: "sandpipe-svc-abc1234567" });
    const withNet = runCall();
    expect(withNet.join(" ")).toContain("--network sandpipe-svc-abc1234567");
    podmanCalls.length = 0;
    const plain = await create({});
    const withoutNet = runCall();
    expect(withoutNet).not.toContain("--network");
    expect(norm(withNet)).toEqual(norm(withoutNet));
    await box.close();
    await plain.close();
  });
});

describe("limitedPodman 的 env 文件（#1236）", () => {
  setTermLanguage("zh", {});
  const co: BindMountCreateOptions = { hostRepoPath: "/h/repo", worktreePath: "/h/wt", mounts: [{ hostPath: "/h/wt", sandboxPath: "/home/agent/workspace" }], env: { A: "1" } };
  const create = (env: Record<string, string>) =>
    (limitedPodman({}) as unknown as { create: (o: BindMountCreateOptions) => Promise<{ close: () => Promise<void> }> }).create({ ...co, env });
  const envFileOf = (args: string[]) => args[args.indexOf("--env-file") + 1]!;

  it("run 改用 --env-file：文件 0600、每行 K=V，create 正常返回后连目录一起删掉", async () => {
    podmanCalls.length = 0;
    // 文件只在 run 调用期间存在（finally 先于 create 返回执行），模式和内容在 execReply 里读出。 / The file exists only during the run call (the finally runs before create returns), so its mode and content are read inside execReply.
    let file = "";
    let mode = 0;
    let body = "";
    execReply.fn = (args) => {
      if (args[0] !== "run") return "ok";
      file = envFileOf(args);
      mode = statSync(file).mode & 0o777;
      body = readFileSync(file, "utf8");
      return "ok";
    };
    const box = await create({ A: "1", HOST_TOKEN: "s3cret" });
    execReply.fn = undefined;
    const args = podmanCalls.find((c) => c[0] === "run")!;
    expect(args).not.toContain("-e");
    expect(mode).toBe(0o600);
    expect(body).toContain("A=1");
    expect(body).toContain("HOST_TOKEN=s3cret");
    expect(body).toContain("HOME=/home/agent");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(dirname(file))).toBe(false);
    await box.close();
  });

  it("不给任何限额时 run 参数不带 -e、不带限额 flag，env 值只进 --env-file（#1278 默认路径）", async () => {
    podmanCalls.length = 0;
    const box = await create({ SECRET_X: "v4lue-abc" });
    const args = podmanCalls.find((c) => c[0] === "run")!;
    expect(args).not.toContain("-e");
    expect(args.join(" ")).not.toContain("v4lue-abc");
    expect(args).not.toContain("--memory");
    expect(args).not.toContain("--cpus");
    expect(args).not.toContain("--pids-limit");
    expect(args).toContain("--env-file");
    await box.close();
  });

  it("值含换行的变量进不了 env 文件：create 拒绝，报错只写键名、不含值，容器没起", async () => {
    podmanCalls.length = 0;
    const err = await create({ SECRET: "line1\nline2" }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toContain("SECRET");
    expect(err?.message).not.toContain("line1");
    expect(podmanCalls.some((c) => c[0] === "run")).toBe(false);
  });

  it.each([["A=B"], ["#C"], ["BAD KEY"], ["BA\nD"], ["BAD\0K"], [""]])("键非法（%j）：create 拒绝、容器不起", async (k) => {
    podmanCalls.length = 0;
    await expect(create({ [k]: "1" })).rejects.toThrow("podman");
    expect(podmanCalls.some((c) => c[0] === "run")).toBe(false);
  });
});

describe("limitedPodman 的 minimal 挂载：packed-refs-only 分支（#416）", () => {
  // 分支只存在于 packed-refs（git pack-refs --all 收走松散 ref，git 2.39 实测连空的 refs/heads/sandcastle/ 一起删）时，
  // refs/heads/<分支>/ 在宿主机上不存在：minimal 的 git-writable 挂载必须先建目录再挂，否则可写层落空、会话没法提交。
  // 本文件把 node:child_process 换成了假的（execFileSync 只记参数），跑 git 要用 vi.importActual 拿真的，probes 的 helpers 不能直接用。
  // When a branch lives only in packed-refs (git pack-refs --all takes the loose refs away — on git 2.39 it removes the
  // now-empty refs/heads/sandcastle/ too), refs/heads/<branch>/ is gone on the host: the minimal git-writable mounts must
  // mkdir before mounting, or the writable layer silently goes missing and the session can't commit. This file swaps
  // node:child_process for fakes (execFileSync only records), so running git needs the real one via vi.importActual; the probes helpers can't be used directly.
  const makePackedRefsRepo = async () => {
    const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    // 临时目录先 realpath：git 往 worktree 的 .git 文件里写的是解析后的真实路径，不 realpath 会和 hostRepoPath 前缀对不上（#428）。
    // realpath the temp dir first: git writes the resolved real path into the worktree's .git file; without it the prefix disagrees with hostRepoPath (#428).
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sandpipe-416-")));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@sandpipe", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", "-b", "sandcastle/issue-7", join(root, ".sandcastle", "worktrees", "sandcastle-issue-7"));
    git("pack-refs", "--all");
    return { root, wt: join(root, ".sandcastle", "worktrees", "sandcastle-issue-7") };
  };
  // 上游的 provider 类型没把 create 写出来（运行时有、结构上鸭子类型），这里断言成带 create 的形状再调。 / Upstream's provider type omits create (present at runtime; the shape is duck-typed), so assert the create-bearing shape before calling.
  const create = (options: Parameters<typeof limitedPodman>[0], co: BindMountCreateOptions) => (limitedPodman(options) as unknown as { create: (o: BindMountCreateOptions) => Promise<{ close: () => Promise<void> }> }).create(co);
  // podman run 的 -v 值列表。 / The list of -v values of the podman run call.
  const volumes = () => (podmanCalls.find((c) => c[0] === "run")!).flatMap((a, i, args) => (args[i - 1] === "-v" ? [a] : []));
  // minimal 用例的 create 参数：worktree + 整个 .git，同上面两条。 / create args for the minimal cases: the worktree plus the whole .git, as in the two cases above.
  const minimalCo = (root: string, wt: string): BindMountCreateOptions => ({ hostRepoPath: root, worktreePath: wt, mounts: [{ hostPath: wt, sandboxPath: "/home/agent/workspace" }, { hostPath: join(root, ".git"), sandboxPath: join(root, ".git") }], env: {} });
  // gitdir/HEAD 写成裸 sha（detached）：worktreeGit 读得到 gitdir、读不到分支，挂载计划就没有分支 ref 目录那层（#812）。
  // gitdir/HEAD holds a bare sha (detached): worktreeGit finds the gitdir but not the branch, so the plan lacks the branch ref directory's layer (#812).
  const detachHead = async (root: string) => {
    const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const sha = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    writeFileSync(join(root, ".git", "worktrees", "sandcastle-issue-7", "HEAD"), `${sha}\n`);
  };

  it("minimal：create 把 refs/heads/sandcastle 建出来并叠 rw 挂载，.git 整体只读", async () => {
    const { root, wt } = await makePackedRefsRepo();
    try {
      const git = join(root, ".git");
      const heads = join(git, "refs", "heads", "sandcastle");
      expect(existsSync(heads)).toBe(false);
      podmanCalls.length = 0;
      const box = await create({ mountsMode: "minimal" }, { hostRepoPath: root, worktreePath: wt, mounts: [{ hostPath: wt, sandboxPath: "/home/agent/workspace" }, { hostPath: git, sandboxPath: git }], env: {} });
      expect(existsSync(heads)).toBe(true);
      const vs = volumes();
      expect(vs).toContain(`${heads}:${heads}:z`);
      expect(vs).toContain(`${git}:${git}:ro,z`);
      expect(vs).toContain(`${git}/objects:${git}/objects:z`);
      expect(vs).toContain(`${git}/logs:${git}/logs:z`);
      expect(vs).toContain(`${git}/worktrees/sandcastle-issue-7:${git}/worktrees/sandcastle-issue-7:z`);
      await box.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：create 在分支 ref 前缀目录放 .keep 占位目录，删空最后一个散 ref 并 pack-refs 后目录还在、inode 不变（#697）", async () => {
    const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      podmanCalls.length = 0;
      const box = await create({ mountsMode: "minimal" }, minimalCo(root, wt));
      expect(statSync(join(heads, ".keep")).isDirectory()).toBe(true);
      const ino = statSync(heads).ino;
      // 复现 #697 的宿主机操作：issue-7 被 worktree 检出删不了，先建一个散 ref 再删，git 删完顺手清空目录（有 .keep 就清不掉），再 pack-refs 修剪一遍。
      // Reproduce the host-side operations of #697: issue-7 is checked out in a worktree and can't be deleted, so create another loose ref, delete it
      // (git prunes the emptied directory — .keep keeps it alive), then pack refs with prune on top.
      const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
      git("branch", "sandcastle/tmp");
      git("branch", "-D", "sandcastle/tmp");
      git("pack-refs", "--all", "--prune");
      expect(existsSync(heads)).toBe(true);
      expect(statSync(heads).ino).toBe(ino);
      // .keep 是目录不是文件，for-each-ref 不列出它，fsck 也不报坏 ref（放文件会被报 badRefName）。
      // .keep is a directory, not a file: for-each-ref doesn't list it and fsck stays clean (a file would be reported as badRefName).
      expect(git("for-each-ref", "--format=%(refname)")).not.toContain(".keep");
      expect(() => execFileSync("git", ["-C", root, "fsck"], { stdio: "ignore" })).not.toThrow();
      await box.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：放 .keep 失败只打一行警告，不抛错、挂载计划照常返回（#697）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        // 只让 .keep 那次 mkdir 报错：其余可写层照常建，走得到放占位目录这一步。
        // Only the .keep mkdir fails: the other writable layers are created as usual, so the placeholder step is reached.
        const planned = actualMounts(minimalCo(root, wt), "minimal", {
          mkdir: (p, o) => (String(p).endsWith(".keep") ? (() => { throw new Error("boom"); })() : mkdirSync(p, o)),
        });
        expect(planned.some((m) => m.kind === "git-writable" && m.hostPath === heads)).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toContain(heads);
        expect(warn.mock.calls[0]?.[0]).toContain("boom");
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：放 .keep 时目录已存在（注入 EEXIST）不警告，静默当成功（#924）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      const keep = join(heads, ".keep");
      mkdirSync(keep, { recursive: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        // Node 的递归 mkdir 对已存在的目录不报错，EEXIST 只有注入才造得出来；磁盘上 .keep 已是目录，lstat 认出目录后应静默。
        // Node's recursive mkdir doesn't error on an existing directory, so EEXIST only comes from injection; with .keep already a directory on disk, lstat sees one and the placement goes silent.
        const eexist = Object.assign(new Error(`EEXIST: file already exists, mkdir '${keep}'`), { code: "EEXIST" });
        const planned = actualMounts(minimalCo(root, wt), "minimal", {
          mkdir: (p, o) => (String(p).endsWith(".keep") ? (() => { throw eexist; })() : mkdirSync(p, o)),
        });
        expect(planned.some((m) => m.kind === "git-writable" && m.hostPath === heads)).toBe(true);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：.keep 的位置被文件占用（真实 fs 的 EEXIST）时警告恰好一行，写明类型和处理建议（#924）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      const keep = join(heads, ".keep");
      mkdirSync(heads, { recursive: true });
      writeFileSync(keep, "");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        actualMounts(minimalCo(root, wt), "minimal");
        expect(warn).toHaveBeenCalledTimes(1);
        const line = String(warn.mock.calls[0]?.[0]);
        expect(line).toContain("⚠");
        expect(line).toContain(keep);
        expect(line).toContain("普通文件");
        expect(line).toContain("badRefName");
        expect(line).toContain(`rm ${keep}`);
        expect(line).toContain("下次启动会自动建成目录");
        expect(line).not.toContain("（EEXIST");
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：放 .keep 失败且错误带 EACCES 时照旧打原来的警告（#924）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      const keep = join(heads, ".keep");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const eacces = Object.assign(new Error(`EACCES: permission denied, mkdir '${keep}'`), { code: "EACCES" });
        actualMounts(minimalCo(root, wt), "minimal", {
          mkdir: (p, o) => (String(p).endsWith(".keep") ? (() => { throw eacces; })() : mkdirSync(p, o)),
        });
        expect(warn).toHaveBeenCalledTimes(1);
        const line = String(warn.mock.calls[0]?.[0]);
        expect(line).toContain("建不出来");
        expect(line).toContain("EACCES");
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 前缀目录去掉 x 权限：statSync(refDir) 还能过，但 mkdir 和 lstat .keep 都报 EACCES；root 不受权限位限制，跳过。
  // Prefix directory without the x bit: statSync(refDir) still passes, but mkdir and lstat on .keep both fail with EACCES; root ignores permission bits, so skip.
  it.skipIf(process.getuid?.() === 0)("minimal：放 .keep 失败后查类型也失败时仍只警告一行、不抛错（#924）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    const heads = join(root, ".git", "refs", "heads", "sandcastle");
    try {
      mkdirSync(heads, { recursive: true });
      chmodSync(heads, 0o600);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const planned = actualMounts(minimalCo(root, wt), "minimal");
        expect(planned.some((m) => m.kind === "git-writable" && m.hostPath === heads)).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain("EACCES");
      } finally {
        warn.mockRestore();
      }
    } finally {
      chmodSync(heads, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)("minimal：注入 EEXIST 后 lstat 也失败时按「别的东西」警告一行、不抛错（#924）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    const heads = join(root, ".git", "refs", "heads", "sandcastle");
    try {
      mkdirSync(heads, { recursive: true });
      chmodSync(heads, 0o600);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const eexist = Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
        const planned = actualMounts(minimalCo(root, wt), "minimal", {
          mkdir: (p, o) => (String(p).endsWith(".keep") ? (() => { throw eexist; })() : mkdirSync(p, o)),
        });
        expect(planned.some((m) => m.kind === "git-writable" && m.hostPath === heads)).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain("别的东西");
      } finally {
        warn.mockRestore();
      }
    } finally {
      chmodSync(heads, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("英文文案：.keep 的位置被文件占用时警告是英文（#924）", async () => {
    setTermLanguage("en", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      mkdirSync(heads, { recursive: true });
      writeFileSync(join(heads, ".keep"), "");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        actualMounts(minimalCo(root, wt), "minimal");
        expect(warn).toHaveBeenCalledTimes(1);
        const line = String(warn.mock.calls[0]?.[0]);
        expect(line).toContain("a regular file");
        expect(line).toContain("badRefName");
        expect(line).toContain("the sandbox still starts");
        expect(line).not.toContain("普通文件");
      } finally {
        warn.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      setTermLanguage("zh", {});
    }
  });

  it("minimal：分支名不带斜杠时不放 .keep（refDir 就是 refs/heads，git 不会删它）（#697）", async () => {
    const { root, wt } = await makePackedRefsRepo();
    try {
      // 照 detachHead 的写法把 gitdir/HEAD 指到无斜杠分支：worktreeGit 读得到分支，refDir 算出来是 refs/heads 本身。
      // Point the gitdir/HEAD at a slash-free branch like detachHead does: worktreeGit finds the branch and refDir comes out as refs/heads itself.
      writeFileSync(join(root, ".git", "worktrees", "sandcastle-issue-7", "HEAD"), "ref: refs/heads/issue7\n");
      actualMounts(minimalCo(root, wt), "minimal");
      expect(existsSync(join(root, ".git", "refs", "heads", ".keep"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("default：不建 refs/heads/sandcastle，-v 只有原样的整仓挂载、没有 refs 子目录", async () => {
    const { root, wt } = await makePackedRefsRepo();
    try {
      const git = join(root, ".git");
      const heads = join(git, "refs", "heads", "sandcastle");
      expect(existsSync(heads)).toBe(false);
      podmanCalls.length = 0;
      const box = await create({}, { hostRepoPath: root, worktreePath: wt, mounts: [{ hostPath: wt, sandboxPath: "/home/agent/workspace" }, { hostPath: git, sandboxPath: git }], env: {} });
      expect(existsSync(heads)).toBe(false);
      expect(volumes()).toEqual([`${wt}:/home/agent/workspace:z`, `${git}:${git}:z`]);
      await box.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：分支读不到（detached HEAD）时 create 拒绝、文案写明 refs 可写层缺失，不起容器（#812）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      await detachHead(root);
      podmanCalls.length = 0;
      // fail fast 要发生在起容器之前：镜像 inspect 在检查之前跑，podman run 一次都不能有。
      // Fail fast must happen before the container starts: the image inspect runs before the check, so there must not be a single podman run.
      await expect(create({ mountsMode: "minimal" }, minimalCo(root, wt))).rejects.toThrow("refs 可写层缺失");
      await expect(create({ mountsMode: "minimal" }, minimalCo(root, wt))).rejects.toThrow(wt);
      expect(podmanCalls.some((c) => c[0] === "run")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：分支 ref 目录被同名文件占位建不出来时 create 拒绝（#812）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      writeFileSync(heads, "occupied");
      podmanCalls.length = 0;
      // 断言新文案（含「refs 可写层缺失」和占位路径）：改前的裸 mkdir 错误虽带路径但不说明原因，这样删掉检查就变红。
      // Assert the new message ("refs writable layer missing" plus the occupied path): the old raw mkdir error carried the path but no explanation, so removing the check turns this red.
      await expect(create({ mountsMode: "minimal" }, minimalCo(root, wt))).rejects.toThrow("refs 可写层缺失");
      await expect(create({ mountsMode: "minimal" }, minimalCo(root, wt))).rejects.toThrow(heads);
      expect(podmanCalls.some((c) => c[0] === "run")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("英文文案：refs 可写层缺失时报英文（#812）", async () => {
    setTermLanguage("en", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      await detachHead(root);
      await expect(create({ mountsMode: "minimal" }, minimalCo(root, wt))).rejects.toThrow("refs writable layer missing");
    } finally {
      rmSync(root, { recursive: true, force: true });
      setTermLanguage("zh", {});
    }
  });

  it("minimal：ref 路径不是目录（mkdir 没报错）时 actualMounts 拒绝，文案写明不是目录（#823）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      writeFileSync(heads, "occupied");
      // 真实 mkdirSync 碰到同名文件报 EEXIST、走不到「没报错但不是目录」这支，注入不报错的 mkdir 才能到（#823 给 actualMounts 加 deps 的原因）。
      // A real mkdirSync hits EEXIST on a same-named file and never reaches the "no error but not a directory" branch; an injected silent mkdir gets there (why #823 gives actualMounts deps).
      expect(() => actualMounts(minimalCo(root, wt), "minimal", { mkdir: () => undefined })).toThrow("不是目录");
      expect(() => actualMounts(minimalCo(root, wt), "minimal", { mkdir: () => undefined })).toThrow(heads);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：挂载计划里缺分支 ref 目录那层时 actualMounts 拒绝（#823）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const heads = join(root, ".git", "refs", "heads", "sandcastle");
      // planMounts 和 writableGitPaths 同一算法、正常流程计划里不会缺层，只能注入 plan 过滤掉该层触发（#823）。
      // planMounts and writableGitPaths share one algorithm, so the plan never misses the layer in a normal flow; only an injected plan that filters it out triggers this (#823).
      expect(() => actualMounts(minimalCo(root, wt), "minimal", { plan: (...a) => planMounts(...a).filter((m) => m.hostPath !== heads) })).toThrow("挂载计划里没有");
      expect(() => actualMounts(minimalCo(root, wt), "minimal", { plan: (...a) => planMounts(...a).filter((m) => m.hostPath !== heads) })).toThrow(heads);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("minimal：分支 ref 层没问题但其余可写层（logs）建不出来时 create 拒绝、不起容器（#823）", async () => {
    setTermLanguage("zh", {});
    const { root, wt } = await makePackedRefsRepo();
    try {
      const logs = join(root, ".git", "logs");
      rmSync(logs, { recursive: true, force: true });
      writeFileSync(logs, "occupied");
      podmanCalls.length = 0;
      await expect(create({ mountsMode: "minimal" }, minimalCo(root, wt))).rejects.toThrow("建不出来");
      expect(podmanCalls.some((c) => c[0] === "run")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("limitedPodman 的 close（S11d，#285）", () => {
  it("关沙箱时先删它的预览网关（--ignore，没开过预览也不报错），再删沙箱（带 -v 连匿名卷）", async () => {
    const co: BindMountCreateOptions = { hostRepoPath: "/h/repo", worktreePath: "/h/wt", mounts: [{ hostPath: "/h/wt", sandboxPath: "/home/agent/workspace" }], env: {} };
    const box = await (limitedPodman({}) as unknown as { create: (o: BindMountCreateOptions) => Promise<{ close: () => Promise<void> }> }).create(co);
    const name = podmanCalls.findLast((c) => c[0] === "run")![4]!;
    podmanCalls.length = 0;
    await box.close();
    // 预览网关 --rm 起、没有卷，不带 -v；沙箱容器带 -v（#465）。 / The preview gateway runs --rm and has no volumes, so no -v; the sandbox itself goes with -v (#465).
    expect(podmanCalls).toEqual([["rm", "-f", "--ignore", `sandpipe-preview-${name.replace(/^sandcastle-/, "")}`], ["rm", "-f", "-v", name]]);
  });
});

describe("limitedPodman 的容器回收（#1236）", () => {
  setTermLanguage("zh", {});
  // 照 trackContainer 用例（#465）的做法：resetModules 拿新模块实例（open 和 hooked 都是模块级的），spy process.once 抓住这次挂的退出处理器。
  // Like the trackContainer case (#465): resetModules for a fresh module instance (open and hooked are module-level) and spy process.once to catch the exit handler this instance hooks.
  const freshModule = async () => {
    vi.resetModules();
    const mod = await import("../src/sandbox/podman.ts");
    const handlers: (() => void)[] = [];
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      if (event === "exit") handlers.push(fn);
      return process;
    }) as typeof process.once);
    return { mod, handlers, restore: () => once.mockRestore() };
  };
  const createBox = (limited: typeof limitedPodman) =>
    (limited({}) as unknown as { create: (o: BindMountCreateOptions) => Promise<{ close: () => Promise<void> }> })
      .create({ hostRepoPath: "/h/repo", worktreePath: "/h/wt", mounts: [{ hostPath: "/h/wt", sandboxPath: "/home/agent/workspace" }], env: {} });
  const previewOf = (name: string) => `sandpipe-preview-${name.replace(/^sandcastle-/, "")}`;

  it("run 失败（超时被杀同路）时补删容器，登记保留给退出清理，env 文件也删掉", async () => {
    const { mod, handlers, restore } = await freshModule();
    let envFile = "";
    execReply.fn = (args) => {
      if (args[0] !== "run") return "ok";
      envFile = args[args.indexOf("--env-file") + 1]!;
      return new Error("podman run failed: Command was killed by timeout");
    };
    try {
      await expect(createBox(mod.limitedPodman)).rejects.toThrow("podman run failed");
      execReply.fn = undefined;
      const name = podmanCalls.find((c) => c[0] === "run")![4]!;
      // 补删：--ignore 容忍容器还没建出来的情况。 / The removal carries --ignore to tolerate a container that never got created.
      expect(podmanCalls).toContainEqual(["rm", "-f", "--ignore", "-v", name]);
      expect(existsSync(envFile)).toBe(false);
      // 登记仍在：退出清理还会再删一次（补删失败时的兜底）。 / Still registered: the exit cleanup removes it again (the fallback when the removal fails too).
      expect(handlers).toHaveLength(1);
      syncCalls.length = 0;
      handlers[0]!();
      expect(syncCalls).toContainEqual(["rm", "-f", "-v", "--ignore", previewOf(name), name]);
    } finally {
      restore();
      execReply.fn = undefined;
    }
  });

  it("close 的 rm 失败时照常抛错、登记保留：退出清理还会删这个容器", async () => {
    const { mod, handlers, restore } = await freshModule();
    try {
      const box = await createBox(mod.limitedPodman);
      const name = podmanCalls.findLast((c) => c[0] === "run")![4]!;
      execReply.fn = (args) => (args[0] === "rm" && args.includes("-v") ? new Error("podman rm failed: boom") : "ok");
      await expect(box.close()).rejects.toThrow("podman rm failed");
      execReply.fn = undefined;
      syncCalls.length = 0;
      handlers[0]!();
      expect(syncCalls).toContainEqual(["rm", "-f", "-v", "--ignore", previewOf(name), name]);
    } finally {
      restore();
      execReply.fn = undefined;
    }
  });

  it("close 的 rm 成功后注销登记，退出清理不再删它", async () => {
    const { mod, handlers, restore } = await freshModule();
    try {
      const box = await createBox(mod.limitedPodman);
      await box.close();
      syncCalls.length = 0;
      handlers[0]!();
      expect(syncCalls).toEqual([]);
    } finally {
      restore();
      execReply.fn = undefined;
    }
  });
});

describe("trackContainer", () => {
  it("登记的容器在进程 exit 时用 podman rm -f -v 删掉（连匿名卷，#465）", async () => {
    // hookExit 的「已挂过」标记是模块级的：重新加载模块，保证这次的 process.once 被 spy 抓到。
    // hookExit's "already hooked" flag is module-level: reload the module so this process.once is the one the spy catches.
    vi.resetModules();
    const { trackContainer } = await import("../src/sandbox/podman.ts");
    const handlers: (() => void)[] = [];
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      if (event === "exit") handlers.push(fn);
      return process;
    }) as typeof process.once);
    try {
      trackContainer("sandpipe-svc-x");
      expect(handlers).toHaveLength(1);
      syncCalls.length = 0;
      handlers[0]!();
      expect(syncCalls).toContainEqual(["rm", "-f", "-v", "sandpipe-svc-x"]);
      // 沙箱容器连同预览网关一起删（S11d，#285）。 / A sandbox container goes with its preview gateway (S11d, #285).
      trackContainer("sandcastle-abc");
      syncCalls.length = 0;
      handlers[0]!();
      expect(syncCalls).toContainEqual(["rm", "-f", "-v", "--ignore", "sandpipe-preview-abc", "sandcastle-abc"]);
    } finally {
      once.mockRestore();
    }
  });
});

// exec 收尾（#340）：假 spawn + 假计时器，测宽限期、看门狗和只 settle 一次；#331 的 closing 走 handle 的 exec。
// Exec teardown (#340): fake spawn + fake timers test the grace, the watchdog and settling once; #331's closing goes through the handle's exec.
describe("limitedPodman 的 exec 收尾（#331、#340）", () => {
  type Box = { exec: (c: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>; close: () => Promise<void> };
  const co: BindMountCreateOptions = { hostRepoPath: "/h/repo", worktreePath: "/h/wt", mounts: [{ hostPath: "/h/wt", sandboxPath: "/home/agent/workspace" }], env: {} };
  const make = async (o: { pids?: number } = {}) => {
    const box = await (limitedPodman(o) as unknown as { create: (o: BindMountCreateOptions) => Promise<Box> }).create(co);
    spawned.length = 0;
    return box;
  };
  const isAlive = (args: string[]) => args.includes(ALIVE_SCRIPT);

  it("ALIVE_SCRIPT 跳过僵尸和 PID 1，按 pid 文件的进程组或 SANDPIPE_EXEC 认；parseAlive 读不懂返回 undefined", () => {
    expect(ALIVE_SCRIPT).toContain('[ "$1" = Z ] && continue');
    expect(ALIVE_SCRIPT).toContain('[ "$p" = 1 ] && continue');
    expect(ALIVE_SCRIPT).toContain("/tmp/.sandpipe/$id.pid");
    expect(ALIVE_SCRIPT).toContain('grep -qx "SANDPIPE_EXEC=$id"');
    expect(parseAlive("ALIVE 0\n")).toBe(0);
    expect(parseAlive("x\nALIVE 3")).toBe(3);
    expect(parseAlive("podman exec failed")).toBeUndefined();
  });

  it("宿主机 podman 辅助调用都带超时，超时用 SIGKILL", async () => {
    runOpts.length = 0;
    await make();
    expect(runOpts.length).toBeGreaterThan(0);
    for (const o of runOpts) expect(o).toEqual({ timeout: RUN_TIMEOUT_MS, killSignal: "SIGKILL" });
  });

  it("只发 exit 不发 close：宽限期后按退出码返回", async () => {
    vi.useFakeTimers();
    try {
      const box = await make();
      const p = box.exec("true");
      await vi.advanceTimersByTimeAsync(0);
      spawned[0]!.proc.stdout.write("hi");
      spawned[0]!.proc.emit("exit", 3);
      await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS - 1);
      let done = false;
      void p.then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await p).toEqual({ stdout: "hi", stderr: "", exitCode: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("close 先到：只返回一次，之后的宽限期和看门狗不再动它", async () => {
    vi.useFakeTimers();
    try {
      const box = await make();
      const p = box.exec("true");
      await vi.advanceTimersByTimeAsync(0);
      spawned[0]!.proc.emit("exit", 0);
      spawned[0]!.proc.emit("close", 0);
      expect(await p).toEqual({ stdout: "", stderr: "", exitCode: 0 });
      podmanCalls.length = 0;
      await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS + PROBE_MS * 3);
      expect(podmanCalls.filter(isAlive)).toHaveLength(0);
      expect(spawned[0]!.kills).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("podman exec 客户端被信号杀掉（code 为 null）时 exec 与 interactiveExec 都返回 1，不当成成功（#1278 打回意见）", async () => {
    vi.useFakeTimers();
    try {
      const box = await make();
      // close(null, "SIGKILL")：上游 podman() 对被信号杀掉的客户端返回 1，这里对齐。 / close(null, "SIGKILL"): upstream podman() returns 1 for a signal-killed client; align with that.
      const p = box.exec("true");
      await vi.advanceTimersByTimeAsync(0);
      spawned[0]!.proc.emit("close", null, "SIGKILL");
      expect((await p).exitCode).toBe(1);

      // 只发 exit(null) 不发 close：宽限期后的那条收尾路同样返回 1。 / Only exit(null) without close: the grace-path finish returns 1 too.
      spawned.length = 0;
      const q = box.exec("true");
      await vi.advanceTimersByTimeAsync(0);
      spawned[0]!.proc.emit("exit", null, "SIGKILL");
      await vi.advanceTimersByTimeAsync(EXIT_GRACE_MS);
      expect((await q).exitCode).toBe(1);

      // interactiveExec 同口径。 / interactiveExec follows the same convention.
      spawned.length = 0;
      const streams = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
      const i = (box as Box & { interactiveExec: (a: string[], o: typeof streams) => Promise<{ exitCode: number }> }).interactiveExec(["bash"], streams);
      await vi.advanceTimersByTimeAsync(0);
      spawned[0]!.proc.emit("close", null, "SIGKILL");
      expect((await i).exitCode).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("看门狗：连续两次探测为 0 就 SIGKILL 掉 podman exec，返回非零并在 stderr 写 timed out；探测一次 0 不判死", async () => {
    vi.useFakeTimers();
    execReply.fn = (args) => (isAlive(args) ? "ALIVE 0" : "ok");
    try {
      const box = await make();
      const p = box.exec("claude");
      await vi.advanceTimersByTimeAsync(PROBE_MS);
      expect(spawned[0]!.kills).toEqual([]);
      await vi.advanceTimersByTimeAsync(PROBE_MS);
      const r = await p;
      expect(spawned[0]!.kills).toEqual(["SIGKILL"]);
      expect(r.exitCode).toBe(137);
      expect(r.stderr).toMatch(/\[sandpipe\] .*timed out/);
      expect(r.stderr).not.toMatch(/SIGTERM|SIGINT|runPolicy\./);
    } finally {
      execReply.fn = undefined;
      vi.useRealTimers();
    }
  });

  it("看门狗：探测失败（podman 卡死或报错）只算未知，不判死", async () => {
    vi.useFakeTimers();
    execReply.fn = (args) => (isAlive(args) ? new Error("timed out") : "ok");
    try {
      const box = await make();
      const p = box.exec("claude");
      await vi.advanceTimersByTimeAsync(PROBE_MS * 5);
      expect(spawned[0]!.kills).toEqual([]);
      spawned[0]!.proc.emit("close", 0);
      expect((await p).exitCode).toBe(0);
    } finally {
      execReply.fn = undefined;
      vi.useRealTimers();
    }
  });

  it("close() 之后结束的 exec 读不到计数不报 PID 超限；没关闭时照旧报（#331）", async () => {
    execReply.fn = (args) => (args.includes("sh") && args.some((a) => a.includes("pids.events")) ? new Error("no such container") : args[0] === "inspect" ? "true\n" : "ok");
    try {
      let box = await make({ pids: 64 });
      let p = box.exec("x");
      await new Promise((r) => setTimeout(r, 0));
      await box.close();
      spawned[0]!.proc.emit("close", 1);
      expect((await p).stderr).not.toContain("[sandpipe]");

      box = await make({ pids: 64 });
      p = box.exec("x");
      await new Promise((r) => setTimeout(r, 0));
      spawned[0]!.proc.emit("close", 1);
      expect((await p).stderr).toContain("可能是进程数到了上限 64");

      // 计数读得到但没涨（pids.events 滞后），宿主机 podman stats 看到进程数已满：照样报 PID 超限（整体验收 B2）。
      // Counters readable but unchanged (pids.events lags) while podman stats on the host shows the PID quota full: still a PID-limit hit (acceptance B2).
      const unreadable = execReply.fn;
      execReply.fn = (args) => (args[0] === "stats" ? "63\n" : args.some((a) => a.includes("pids.events")) ? "oom_kill 0\nmax 0\n" : unreadable!(args));
      box = await make({ pids: 64 });
      p = box.exec("x");
      await new Promise((r) => setTimeout(r, 0));
      spawned[spawned.length - 1]!.proc.emit("close", 2);
      expect((await p).stderr).toContain("[sandpipe] 资源超限：进程数到了上限 64（现有 63 个）");
      execReply.fn = unreadable;

      // 容器被外部杀掉（inspect 显示没在跑）：说明容器不在了，不报 PID 超限（S14 演练 D2）。
      // The container was killed outside (inspect shows it isn't running): say it's gone, no PID-limit report (S14 drill D2).
      const counters = execReply.fn;
      execReply.fn = (args) => (args[0] === "inspect" ? "false\n" : counters!(args));
      box = await make({ pids: 64 });
      p = box.exec("x");
      await new Promise((r) => setTimeout(r, 0));
      spawned[0]!.proc.emit("close", 137);
      const r = await p;
      expect(r.stderr).toContain("沙箱容器已经不在了");
      expect(sandboxGoneLine({ stderr: r.stderr })).not.toBeNull();
      expect(r.stderr).not.toContain("进程数");
    } finally {
      execReply.fn = undefined;
    }
  });
});

describe("keepWarning：放 .keep 失败的警告文案（#924）", () => {
  setTermLanguage("zh", {});
  // 伪造的 Stats：只有 keepWarning 用到的三个判定。 / A fake Stats with just the three checks keepWarning uses.
  const stats = (kind: "dir" | "file" | "symlink" | "other"): Stats =>
    ({ isDirectory: () => kind === "dir", isFile: () => kind === "file", isSymbolicLink: () => kind === "symlink" }) as Stats;
  const eexist = (keep: string) => Object.assign(new Error(`EEXIST: file already exists, mkdir '${keep}'`), { code: "EEXIST" });
  const keep = "/repo/.git/refs/heads/sandcastle/.keep";

  it("EEXIST 且路径已是目录：返回 undefined，静默当成功", () => {
    expect(keepWarning(keep, eexist(keep), stats("dir"))).toBeUndefined();
  });

  it("EEXIST 且是普通文件：写明类型、fsck 会报 badRefName、建议 rm", () => {
    const line = keepWarning(keep, eexist(keep), stats("file"));
    expect(line).toContain("普通文件");
    expect(line).toContain(keep);
    expect(line).toContain("badRefName");
    expect(line).toContain(`rm ${keep}`);
    expect(line).toContain("下次启动会自动建成目录");
  });

  it("EEXIST 且是符号链接 / 查不到类型：写明符号链接或别的东西", () => {
    expect(keepWarning(keep, eexist(keep), stats("symlink"))).toContain("符号链接");
    expect(keepWarning(keep, eexist(keep), undefined)).toContain("别的东西");
    expect(keepWarning(keep, eexist(keep), stats("other"))).toContain("别的东西");
  });

  it("非 EEXIST 或不带 code 的错误照旧给「建不出来（原文）」，不提 badRefName", () => {
    expect(keepWarning(keep, new Error("boom"), stats("dir"))).toBe(`占位目录 ${keep} 建不出来（boom），沙箱照常启动`);
    expect(keepWarning(keep, Object.assign(new Error("denied"), { code: "EACCES" }), stats("dir"))).toContain("建不出来（denied）");
    expect(keepWarning(keep, "raw string", undefined)).toContain("建不出来（raw string）");
    expect(keepWarning(keep, new Error("boom"), stats("dir"))).not.toContain("badRefName");
  });

  it("英文文案：文件占用报英文，其他错误也是英文", () => {
    setTermLanguage("en", {});
    try {
      const file = keepWarning(keep, eexist(keep), stats("file"));
      expect(file).toContain("a regular file");
      expect(file).toContain("the sandbox still starts");
      expect(file).not.toContain("普通文件");
      expect(keepWarning(keep, new Error("boom"), undefined)).toBe(`cannot create the placeholder directory ${keep} (boom); the sandbox still starts`);
    } finally {
      setTermLanguage("zh", {});
    }
  });
});
