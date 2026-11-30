// 仓库内 Podman provider 的纯函数（S02，#205；S03，#206）：podman run 参数、cgroup 计数解析、超限说明、命令包装与超时收割。真实容器验证见 PR 里的 inspect 和压力测试记录。
// S07b（#315）补一条 limitedPodman 的网络选择：mock node:child_process 的 execFile 记下参数，不真跑 podman。
// Pure functions of the in-repo Podman provider (S02, #205; S03, #206): podman run args, cgroup counter parsing, limit-hit descriptions, command wrapping and timeout reaping. Real-container evidence is in the PR's inspect and stress-test records.
// S07b (#315) adds one for limitedPodman's network choice: node:child_process's execFile is mocked to record arguments; no real podman runs.
import { type BindMountCreateOptions } from "@ai-hero/sandcastle";
import { defaultImageName } from "@ai-hero/sandcastle/sandboxes/podman";
import { describe, expect, it, vi } from "vitest";
import { describeLimitHit, limitedPodman, parseCounters, parseReap, REAP_SCRIPT, runArgs, wrapCommand } from "../src/sandbox/podman.ts";
import { setTermLanguage } from "../src/term.ts";

// 换 execFile（provider 内部 run 走它）：成功一律回 "ok"；execFileSync（只有退出清理用）只记参数不真跑；spawn 留真的（本文件不触发会真跑 podman 的路径）。
// execFile is replaced (the provider's internal run goes through it): every call succeeds with "ok"; execFileSync (used only by exit cleanup)
// just records its arguments without running anything; spawn stays real (this file never reaches a path that would really run podman).
const podmanCalls = vi.hoisted(() => [] as string[][]);
const syncCalls = vi.hoisted(() => [] as string[][]);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const fake = (_cmd: string, args: string[], callback: (error: Error | null, stdout: string) => void) => {
    podmanCalls.push(args);
    callback(null, "ok");
  };
  const fakeSync = (_cmd: string, args: string[]) => {
    syncCalls.push(args);
    return "";
  };
  return { ...actual, execFile: fake as unknown as typeof actual.execFile, execFileSync: fakeSync as unknown as typeof actual.execFileSync };
});


const base = { name: "sandcastle-x", image: "sandcastle:repo", workdir: "/home/agent/workspace", env: { A: "1" }, mounts: [{ hostPath: "/h/w", sandboxPath: "/home/agent/workspace" }, { hostPath: "/h/g", sandboxPath: "/g", readonly: true }] };

describe("runArgs", () => {
  it("带 --init、内存（swap 同值）和 PID 限额", () => {
    const args = runArgs({ ...base, cpus: 2, memoryMb: 4096, pids: 512 });
    expect(args.slice(0, 5)).toEqual(["run", "-d", "--init", "--name", "sandcastle-x"]);
    expect(args.join(" ")).toContain("--cpus 2 --memory 4096m --memory-swap 4096m --pids-limit 512");
    expect(args.join(" ")).toContain("--userns=keep-id:uid=1000,gid=1000");
    expect(args).toContain("A=1");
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

  it("不给 serviceNetwork 时 run 参数和现在逐字一致，没有 --network", async () => {
    podmanCalls.length = 0;
    const box = await create({});
    const args = runCall();
    const name = args[4]!;
    expect(name).toMatch(/^sandcastle-/);
    expect(args).toEqual([
      "run", "-d", "--init", "--name", name, "--user", "1000:1000", "--userns=keep-id:uid=1000,gid=1000",
      "-w", "/home/agent/workspace", "-e", "HOME=/home/agent", "-v", "/h/wt:/home/agent/workspace:z",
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
    expect(stripNetwork(withNet)).toEqual(stripNetwork(withoutNet));
    await box.close();
    await plain.close();
  });
});

describe("limitedPodman 的 close（S11d，#285）", () => {
  it("关沙箱时先删它的预览网关（--ignore，没开过预览也不报错），再删沙箱", async () => {
    const co: BindMountCreateOptions = { hostRepoPath: "/h/repo", worktreePath: "/h/wt", mounts: [{ hostPath: "/h/wt", sandboxPath: "/home/agent/workspace" }], env: {} };
    const box = await (limitedPodman({}) as unknown as { create: (o: BindMountCreateOptions) => Promise<{ close: () => Promise<void> }> }).create(co);
    const name = podmanCalls.findLast((c) => c[0] === "run")![4]!;
    podmanCalls.length = 0;
    await box.close();
    expect(podmanCalls).toEqual([["rm", "-f", "--ignore", `sandpipe-preview-${name.replace(/^sandcastle-/, "")}`], ["rm", "-f", name]]);
  });
});

describe("trackContainer", () => {
  it("登记的容器在进程 exit 时用 podman rm -f 删掉", async () => {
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
      expect(syncCalls).toContainEqual(["rm", "-f", "sandpipe-svc-x"]);
      // 沙箱容器连同预览网关一起删（S11d，#285）。 / A sandbox container goes with its preview gateway (S11d, #285).
      trackContainer("sandcastle-abc");
      syncCalls.length = 0;
      handlers[0]!();
      expect(syncCalls).toContainEqual(["rm", "-f", "--ignore", "sandpipe-preview-abc", "sandcastle-abc"]);
    } finally {
      once.mockRestore();
    }
  });
});
