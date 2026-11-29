// 仓库内 Podman provider 的纯函数（S02，#205）：podman run 参数、cgroup 计数解析、超限说明。真实容器验证见 PR 里的 inspect 和压力测试记录。
// Pure functions of the in-repo Podman provider (S02, #205): podman run args, cgroup counter parsing, limit-hit descriptions. Real-container evidence is in the PR's inspect and stress-test records.
import { describe, expect, it } from "vitest";
import { describeLimitHit, parseCounters, runArgs } from "../src/sandbox/podman.ts";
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
