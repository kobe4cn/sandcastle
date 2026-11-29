// 仓库内的 Podman provider（S02，#205，ADR 0008）：上游 @ai-hero/sandcastle 0.12.0 的 podman() 只有 --cpus，没有内存、PID 限额，
// 也不能加 --init。只有配了 runPolicy.resources.memoryMb / pids 时 profile.ts 才换成这里的 limitedPodman，其余情况照旧用上游。
// 行为照上游 podman()（容器名前缀 sandcastle-、keep-id 用户命名空间、bind mount 带 :z、exec 流式输出），只多三件事：
// 1. --memory 与 --memory-swap 设成同一个值（不许用 swap 绕过内存上限）、--pids-limit；
// 2. --init：容器的 PID 1 换成 catatonit，收养并回收孤儿进程。上游的 PID 1 是 sleep infinity，从不回收，
//    后台进程退出后留下的僵尸会一直占着 PID 额度，额度满了以后整个容器都 exec 不进去（2026-11-29 实测 63 个僵尸填满 64 的额度）；
// 3. exec 非零退出时读容器 cgroup 的 memory.events（oom_kill）和 pids.events（max）计数，比开头多了就判定为资源超限，
//    在 stderr 末尾追加一行说明并打到宿主机日志，免得 137 退出被当成普通的测试失败。
// 上游接受限额和 --init 后（#220），这里改成薄包装。
//
// The in-repo Podman provider (S02, #205, ADR 0008): upstream @ai-hero/sandcastle 0.12.0's podman() only has --cpus — no memory or PID
// limits and no way to add --init. profile.ts switches to limitedPodman only when runPolicy.resources.memoryMb / pids is configured;
// otherwise upstream is used as before. Behavior mirrors upstream podman() (sandcastle- container name prefix, keep-id user namespace,
// :z bind mounts, streamed exec output) with three additions:
// 1. --memory with --memory-swap set to the same value (swap can't sidestep the memory cap) and --pids-limit;
// 2. --init: PID 1 becomes catatonit, which adopts and reaps orphans. Upstream's PID 1 is sleep infinity, which never reaps, so zombies
//    left by exited background processes keep holding PID quota until the whole container can't be exec'd into (measured 2026-11-29:
//    63 zombies filled a quota of 64);
// 3. when exec exits non-zero, read the container cgroup's memory.events (oom_kill) and pids.events (max) counters; if they grew, it was
//    a resource limit — append a line to stderr and log it on the host, so a 137 exit isn't mistaken for an ordinary test failure.
// Once upstream accepts limits and --init (#220), this becomes a thin wrapper.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createBindMountSandboxProvider, type BindMountSandboxHandle, type ExecResult, type SandboxProvider } from "@ai-hero/sandcastle";
import { defaultImageName } from "@ai-hero/sandcastle/sandboxes/podman";
import { t } from "../term.ts";

/** limitedPodman 的选项：只有本仓库用到的部分，加上限额。 / limitedPodman options: only what this repo uses, plus limits. */
export interface LimitedPodmanOptions {
  env?: Record<string, string>;
  imageName?: string;
  cpus?: number;
  memoryMb?: number;
  pids?: number;
}

/** cgroup 超限计数：oom 是 memory.events 的 oom_kill，pids 是 pids.events 的 max。 / cgroup limit counters: oom_kill from memory.events, max from pids.events. */
export interface LimitCounters {
  oom: number;
  pids: number;
}

const HOME = "/home/agent";
const UID = 1000;
const GID = 1000;
const TAIL_CHARS = 64 * 1024;
const COUNTERS_CMD = "cat /sys/fs/cgroup/memory.events /sys/fs/cgroup/pids.events 2>/dev/null";

/**
 * podman run 的参数（纯函数，测试直接断言）：限额、--init、用户命名空间、挂载、env，入口 sleep infinity 与上游一致。
 * The podman run arguments (pure, asserted directly in tests): limits, --init, user namespace, mounts, env; the sleep infinity entrypoint matches upstream.
 */
export function runArgs(o: {
  name: string;
  image: string;
  workdir: string;
  env: Record<string, string>;
  mounts: readonly { hostPath: string; sandboxPath: string; readonly?: boolean }[];
  cpus?: number;
  memoryMb?: number;
  pids?: number;
}): string[] {
  const limits = [
    ...(o.cpus !== undefined ? ["--cpus", String(o.cpus)] : []),
    ...(o.memoryMb !== undefined ? ["--memory", `${o.memoryMb}m`, "--memory-swap", `${o.memoryMb}m`] : []),
    ...(o.pids !== undefined ? ["--pids-limit", String(o.pids)] : []),
  ];
  return [
    "run", "-d", "--init", "--name", o.name,
    "--user", `${UID}:${GID}`, `--userns=keep-id:uid=${UID},gid=${GID}`,
    ...limits,
    "-w", o.workdir,
    ...Object.entries(o.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...o.mounts.flatMap((m) => ["-v", `${m.hostPath}:${m.sandboxPath}:${m.readonly ? "ro,z" : "z"}`]),
    "--entrypoint", "sleep", o.image, "infinity",
  ];
}

/**
 * 解析 COUNTERS_CMD 的输出；读不到（cgroup 文件不在、PID 满了 exec 不进去）时返回 undefined。
 * Parse COUNTERS_CMD's output; undefined when unreadable (no cgroup files, or the PID quota is full so exec fails).
 */
export function parseCounters(out: string): LimitCounters | undefined {
  const oom = out.match(/^oom_kill (\d+)$/m);
  const pids = out.match(/^max (\d+)$/m);
  if (!oom && !pids) return undefined;
  return { oom: Number(oom?.[1] ?? 0), pids: Number(pids?.[1] ?? 0) };
}

/**
 * 比较前后计数，返回超限说明（中英按项目语言）；没超限返回 undefined。after 读不到但配了 PID 限额时也报一句
 *（PID 满了 exec 不进去本身就是超限的迹象），不当成没超限。
 * Compare counters and describe the limit hit (in the project language); undefined when none. When after is unreadable and a PID limit is set,
 * that's reported too (being unable to exec in is itself a sign the PID quota is full) rather than treated as no hit.
 */
export function describeLimitHit(before: LimitCounters | undefined, after: LimitCounters | undefined, limits: { memoryMb?: number; pids?: number }): string | undefined {
  if (!after) return limits.pids !== undefined ? t(`读不到容器的 cgroup 计数，可能是进程数到了上限 ${limits.pids}（runPolicy.resources.pids）`, `couldn't read the container's cgroup counters; the process count may have hit its limit of ${limits.pids} (runPolicy.resources.pids)`) : undefined;
  const base = before ?? { oom: 0, pids: 0 };
  const hits: string[] = [];
  if (after.oom > base.oom) hits.push(t(`内存超过上限 ${limits.memoryMb ?? "?"} MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）`, `memory exceeded its ${limits.memoryMb ?? "?"} MiB limit and a process was OOM-killed (runPolicy.resources.memoryMb)`));
  if (after.pids > base.pids) hits.push(t(`进程数到了上限 ${limits.pids ?? "?"}，新进程起不来（runPolicy.resources.pids）`, `the process count hit its limit of ${limits.pids ?? "?"} and new processes couldn't start (runPolicy.resources.pids)`));
  return hits.length ? t("资源超限：", "resource limit hit: ") + hits.join(t("；", "; ")) : undefined;
}

// 进程退出时同步删掉还开着的容器（上游 registerShutdown 的简化版；正常路径由 close 删）。
// Synchronously remove still-open containers on process exit (a simplified upstream registerShutdown; close removes them normally).
const open = new Set<string>();
let hooked = false;
const hookExit = () => {
  if (hooked) return;
  hooked = true;
  process.once("exit", () => {
    for (const name of open) {
      try {
        execFileSync("podman", ["rm", "-f", name], { stdio: "ignore", timeout: 5_000 });
      } catch {
        // 退出时删不掉就留给下次启动的孤儿清理（removeOrphanContainers）。 / Left for the next startup's orphan cleanup (removeOrphanContainers).
      }
    }
  });
};

const run = (args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile("podman", args, (error, stdout) => (error ? reject(new Error(`podman ${args[0]} failed: ${error.message}`)) : resolve(String(stdout))));
  });

/**
 * 带内存 / PID 限额和 --init 的 Podman provider。镜像名默认用上游的 defaultImageName（sandcastle:<目录名小写>）。
 * A Podman provider with memory / PID limits and --init. The image defaults to upstream's defaultImageName (sandcastle:<lowercased dir>).
 */
export function limitedPodman(options: LimitedPodmanOptions): SandboxProvider {
  return createBindMountSandboxProvider({
    name: "podman",
    env: options.env,
    sandboxHomedir: HOME,
    create: async (co): Promise<BindMountSandboxHandle> => {
      const name = `sandcastle-${randomUUID()}`;
      const workdir = co.mounts.find((m) => m.hostPath === co.worktreePath)?.sandboxPath ?? `${HOME}/workspace`;
      const image = options.imageName ?? defaultImageName(co.hostRepoPath);
      await run(["image", "inspect", image]).catch(() => {
        throw new Error(`Image '${image}' not found locally. Build it first with 'podman build -t ${image} .'`);
      });
      await run(runArgs({ name, image, workdir, env: { ...co.env, HOME }, mounts: co.mounts, cpus: options.cpus, memoryMb: options.memoryMb, pids: options.pids }));
      open.add(name);
      hookExit();

      const readCounters = async (): Promise<LimitCounters | undefined> => parseCounters(await run(["exec", name, "sh", "-c", COUNTERS_CMD]).catch(() => ""));

      const execRaw = (command: string, opts?: { onLine?: (line: string) => void; cwd?: string; sudo?: boolean; stdin?: string }): Promise<ExecResult> =>
        new Promise((resolve, reject) => {
          const args = ["exec"];
          if (opts?.stdin !== undefined) args.push("-i");
          if (opts?.cwd) args.push("-w", opts.cwd);
          args.push(name, "sh", "-c", opts?.sudo ? `sudo ${command}` : command);
          const proc = spawn("podman", args, { stdio: [opts?.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
          if (opts?.stdin !== undefined) {
            proc.stdin?.write(opts.stdin);
            proc.stdin?.end();
          }
          proc.on("error", (e) => reject(new Error(`podman exec failed: ${e.message}`)));
          let out = "";
          let err = "";
          const keep = (s: string) => (s.length > TAIL_CHARS ? s.slice(-TAIL_CHARS) : s);
          if (opts?.onLine) {
            const onLine = opts.onLine;
            createInterface({ input: proc.stdout! }).on("line", (line) => {
              out = keep(out ? `${out}\n${line}` : line);
              onLine(line);
            });
          } else proc.stdout?.on("data", (c: Buffer) => (out += c.toString()));
          proc.stderr?.on("data", (c: Buffer) => (err = opts?.onLine ? keep(err + c.toString()) : err + c.toString()));
          proc.on("close", (code) => resolve({ stdout: out, stderr: err, exitCode: code ?? 0 }));
        });

      const limited = options.memoryMb !== undefined || options.pids !== undefined;
      return {
        worktreePath: workdir,
        exec: async (command, opts) => {
          const before = limited ? await readCounters() : undefined;
          const result = await execRaw(command, opts);
          if (!limited || result.exitCode === 0) return result;
          const hit = describeLimitHit(before, await readCounters(), options);
          if (!hit) return result;
          console.warn(`  ⚠ ${name.slice(0, 22)}：${hit}`);
          return { ...result, stderr: `${result.stderr}\n[sandpipe] ${hit}\n` };
        },
        interactiveExec: (args, opts) =>
          new Promise((resolve, reject) => {
            const tty = "isTTY" in opts.stdin && (opts.stdin as { isTTY?: boolean }).isTTY;
            const pargs = ["exec", tty ? "-it" : "-i", ...(opts.cwd ? ["-w", opts.cwd] : []), name, ...args];
            const proc = spawn("podman", pargs, { stdio: [opts.stdin as never, opts.stdout as never, opts.stderr as never] });
            proc.on("error", (e) => reject(new Error(`podman exec failed: ${e.message}`)));
            proc.on("close", (code) => resolve({ exitCode: code ?? 0 }));
          }),
        copyFileIn: async (hostPath, sandboxPath) => void (await run(["cp", hostPath, `${name}:${sandboxPath}`])),
        copyFileOut: async (sandboxPath, hostPath) => void (await run(["cp", `${name}:${sandboxPath}`, hostPath])),
        close: async () => {
          open.delete(name);
          await run(["rm", "-f", name]);
        },
      };
    },
  });
}
