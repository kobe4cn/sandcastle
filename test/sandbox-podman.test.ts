// 仓库内 Podman provider 的纯函数（S02，#205；S03，#206）：podman run 参数、cgroup 计数解析、超限说明、命令包装与超时收割。真实容器验证见 PR 里的 inspect 和压力测试记录。
// Pure functions of the in-repo Podman provider (S02, #205; S03, #206): podman run args, cgroup counter parsing, limit-hit descriptions, command wrapping and timeout reaping. Real-container evidence is in the PR's inspect and stress-test records.
import { describe, expect, it } from "vitest";
import { describeLimitHit, parseCounters, parseReap, REAP_SCRIPT, runArgs, wrapCommand } from "../src/sandbox/podman.ts";
import { setTermLanguage } from "../src/term.ts";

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
