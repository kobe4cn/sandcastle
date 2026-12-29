// Daytona 托管沙箱（S13，#216）：把上游的 isolated provider `@ai-hero/sandcastle/sandboxes/daytona` 包一层，补上本工具需要的三件事：
// - 镜像：默认用项目的 `.sandcastle/Containerfile` 在 Daytona 上构建（Daytona 按内容缓存，第二次起秒开），也可以给现成镜像名。
// - 密钥：DAYTONA_API_KEY 只在宿主机读（环境变量，或 `~/.config/sandpipe/daytona.env`），不进 `.sandcastle/.env`、不进沙箱 env。
// - 归属与孤儿回收：每个沙箱打上 `sandpipe.repo`（仓库路径哈希）和 `sandpipe.run`（本次运行 ID）标签。宿主机进程崩溃或断网时远端
//   沙箱可能还在跑 agent，下一次 run 拿到运行锁后（同一仓库此刻只有它一个）先删掉本仓库其他运行留下的沙箱，旧会话不会和新会话并行
//   （#216 验收标准 3：远程断连不导致重复运行）。另设 autoStopInterval 兜底：宿主机再也不回来时，闲置的沙箱也会被 Daytona 停掉。
// 配置里这样用：`sandbox: await daytonaSandbox()`。需要在项目里装 `@daytona/sdk`（可选 peer 依赖，不用 Daytona 的项目不用装）。
//
// Daytona hosted sandboxes (S13, #216): wraps upstream's isolated provider `@ai-hero/sandcastle/sandboxes/daytona` with the three things
// this tool needs:
// - Image: by default the project's `.sandcastle/Containerfile` built on Daytona (cached by content, instant from the second time), or a
//   ready image name.
// - Key: DAYTONA_API_KEY is only read on the host (the environment, or `~/.config/sandpipe/daytona.env`), never in `.sandcastle/.env` or
//   the sandbox env.
// - Ownership and orphan reclaim: every sandbox is labelled `sandpipe.repo` (repo path hash) and `sandpipe.run` (this run's id). When the
//   host process crashes or loses the network the remote sandbox may still be running the agent; the next run, once it holds the run lock
//   (it's the only run of the repo then), first deletes this repo's sandboxes left by other runs, so an old session never runs alongside a
//   new one (#216 acceptance 3: a remote disconnect causes no duplicate run). autoStopInterval is the backstop: when the host never comes
//   back, an idle sandbox is stopped by Daytona.
// Use it in the config as `sandbox: await daytonaSandbox()`. The project needs `@daytona/sdk` installed (an optional peer dependency;
// projects not using Daytona don't need it).
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SandboxProvider } from "@ai-hero/sandcastle";
import { daytona } from "@ai-hero/sandcastle/sandboxes/daytona";
import { t } from "../term.ts";

export type DaytonaSandboxOptions = {
  /** 在 Daytona 上构建的 Containerfile，默认 `.sandcastle/Containerfile`（相对当前目录）。 / The Containerfile built on Daytona, default `.sandcastle/Containerfile` (relative to cwd). */
  containerfile?: string;
  /** 直接用现成镜像（给了就不构建 Containerfile）。 / Use a ready image instead (no Containerfile build when given). */
  image?: string;
  /** 密钥文件，默认 `~/.config/sandpipe/daytona.env`（里面一行 `DAYTONA_API_KEY=…`）。 / The key file, default `~/.config/sandpipe/daytona.env` (one `DAYTONA_API_KEY=…` line). */
  apiKeyFile?: string;
  /** Daytona 区域。 / Daytona region. */
  target?: string;
  /** 闲置多少分钟后由 Daytona 停掉沙箱（兜底），默认 30。 / Minutes of idleness after which Daytona stops the sandbox (a backstop), default 30. */
  autoStopMinutes?: number;
};

/** 带孤儿回收与远端回收口的 provider 工厂。 / A provider factory carrying orphan reclaim and the remote-reclaim port. */
export type ReapingSandboxFactory = ((env: Record<string, string>, extra?: { issue?: string }) => SandboxProvider) & {
  /** 删掉本仓库其他运行留下的沙箱，返回删掉的数量。只能在持有运行锁时调。 / Deletes this repo's sandboxes left by other runs; returns how many. Call only while holding the run lock. */
  reapOrphans(): Promise<number>;
  /** 列出本仓库的远端沙箱（gc 的回收口，#1256）。 / Lists this repo's remote sandboxes (gc's reclaim port, #1256). */
  listOwned(): Promise<{ id: string; labels: Record<string, string> }[]>;
  /** 回收一个远端沙箱（gc 的回收口，#1257）：按 id 删掉，返回值表示删没删成。 / Reclaims one remote sandbox (gc's reclaim port, #1257): deletes it by id, returning whether the delete succeeded. */
  reclaim(id: string): Promise<boolean>;
};

/** 本进程的运行 ID（标签用）。 / This process's run id (for labels). */
const RUN_ID = randomUUID();

/** 仓库归属标签的值：仓库路径哈希（同机不同仓库互不干扰）。 / The repo ownership label value: a hash of the repo path (repos on one machine stay apart). */
export function repoLabel(root: string): string {
  return createHash("sha256").update(resolve(root)).digest("hex").slice(0, 16);
}

/**
 * 读 Daytona 密钥：环境变量优先，其次密钥文件。都没有就报错（不打印任何值）。
 * Reads the Daytona key: the environment first, then the key file. Errors when neither has it (printing no value).
 */
export function readApiKey(env: NodeJS.ProcessEnv = process.env, file = join(homedir(), ".config", "sandpipe", "daytona.env")): string {
  const fromEnv = env.DAYTONA_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const fromFile = existsSync(file) ? readFileSync(file, "utf8").match(/^\s*DAYTONA_API_KEY\s*=\s*(.+?)\s*$/m)?.[1]?.replace(/^["']|["']$/g, "") : undefined;
  if (fromFile) return fromFile;
  throw new Error(t(`找不到 Daytona 密钥：设 DAYTONA_API_KEY，或写进 ${file}`, `No Daytona key found: set DAYTONA_API_KEY or put it in ${file}`));
}

/** 从 list 的结果里挑出要删的：本仓库、不是本次运行。 / Picks what to delete from list results: this repo's, not this run's. */
export function orphansOf<T extends { labels?: Record<string, string> }>(items: readonly T[], repo: string, run: string): T[] {
  return items.filter((s) => s.labels?.["sandpipe.repo"] === repo && s.labels?.["sandpipe.run"] !== run);
}

type DaytonaClient = {
  list(query?: { labels?: Record<string, string> }): AsyncIterable<{ id: string; labels?: Record<string, string> }> | Promise<unknown>;
  delete(sandbox: unknown, timeout?: number): Promise<void>;
};

/** 把 list 的返回统一成数组（SDK 版本不同，可能是异步迭代器、数组或带 items 的分页对象）。 / Normalizes list's result to an array (by SDK version an async iterator, an array, or a paged object with items). */
async function listAll<T>(r: AsyncIterable<T> | Promise<unknown>): Promise<T[]> {
  if (Symbol.asyncIterator in (r as object)) {
    const out: T[] = [];
    for await (const s of r as AsyncIterable<T>) out.push(s);
    return out;
  }
  const v = (await r) as T[] | { items?: T[] };
  return Array.isArray(v) ? v : (v.items ?? []);
}

/**
 * 建 Daytona provider 工厂（配置里 `sandbox: await daytonaSandbox()`）。async 是因为要先加载 `@daytona/sdk` 构造镜像。
 * Builds the Daytona provider factory (`sandbox: await daytonaSandbox()` in the config). Async because `@daytona/sdk` is loaded first to
 * build the image.
 *
 * `deps.provider` 是测试注入点（#1255），类型同上游 `daytona` 工厂；不传时照旧用上游的。
 * `deps.provider` is a test injection point (#1255), typed like the upstream `daytona` factory; when omitted the upstream one is used as before.
 */
export async function daytonaSandbox(o: DaytonaSandboxOptions = {}, deps: { sdk?: { Image: { fromDockerfile(p: string): unknown }; Daytona: new (c: { apiKey: string; target?: string }) => DaytonaClient }; root?: string; provider?: typeof daytona } = {}): Promise<ReapingSandboxFactory> {
  // 模块名放变量里：可选依赖，类型检查和打包都不去解析它。 / The module name sits in a variable: an optional dependency that neither the type check nor the bundle resolves.
  const sdkName = "@daytona/sdk";
  const sdk = deps.sdk ?? ((await import(sdkName).catch(() => {
    // SDK 从 sandpipe 自己所在的位置解析（上游 provider 也一样），所以要和 sandpipe 装在一起，只装在项目里而用 pnpm dlx 跑是找不到的；上游的 peer 范围是 0.x。
    // The SDK resolves from where sandpipe itself lives (so does the upstream provider), so it must sit next to sandpipe: installing it in the project but running via pnpm dlx won't find it. The upstream peer range is 0.x.
    throw new Error(
      t(
        "用 Daytona 要把 @daytona/sdk（0.x）和 sandpipe 装在一起：pnpm dlx --package sandpipe --package @daytona/sdk@^0.234 sandpipe run；或在项目里 pnpm add -D sandpipe @daytona/sdk@^0.234 后用 pnpm exec sandpipe run",
        "Daytona needs @daytona/sdk (0.x) installed next to sandpipe: pnpm dlx --package sandpipe --package @daytona/sdk@^0.234 sandpipe run, or pnpm add -D sandpipe @daytona/sdk@^0.234 in the project and use pnpm exec sandpipe run",
      ),
    );
  })) as unknown as NonNullable<typeof deps.sdk>);
  const root = deps.root ?? process.cwd();
  const apiKey = readApiKey(process.env, o.apiKeyFile);
  const image = o.image ?? sdk.Image.fromDockerfile(resolve(root, o.containerfile ?? ".sandcastle/Containerfile"));
  const repo = repoLabel(root);
  const factory = ((env: Record<string, string>, extra?: { issue?: string }) =>
    (deps.provider ?? daytona)({
      apiKey,
      target: o.target,
      env,
      create: {
        image,
        // 议题号（#1257）：implement 会话传议题号，accept / PR 复审传 pr-<n>，都进 sandpipe.issue 标签（gc 判回收用）。
        // pr-<n> 在本地没有对应的交付状态，gc 读不到就不回收，是安全的（fail-closed）。
        // The issue number (#1257): implement sessions pass the issue number and accept / PR re-review pass pr-<n>;
        // both land in the sandpipe.issue tag (gc judges reclaiming by it). A pr-<n> has no local delivery state, so gc
        // leaves it alone when that state is unreadable — safe (fail-closed).
        labels:
          extra?.issue === undefined
            ? { "sandpipe.repo": repo, "sandpipe.run": RUN_ID }
            : { "sandpipe.repo": repo, "sandpipe.run": RUN_ID, "sandpipe.issue": extra.issue },
        autoStopInterval: o.autoStopMinutes ?? 30,
      } as never,
    })) as ReapingSandboxFactory;
  const client = () => new sdk.Daytona({ apiKey, ...(o.target ? { target: o.target } : {}) });
  const listRepo = (c: DaytonaClient): Promise<{ id?: string; labels?: Record<string, string> }[]> =>
    listAll(c.list({ labels: { "sandpipe.repo": repo } }));
  factory.reapOrphans = async () => {
    const c = client();
    const items = await listRepo(c);
    let n = 0;
    for (const s of orphansOf(items, repo, RUN_ID)) {
      await c.delete(s).then(() => n++, () => undefined);
    }
    return n;
  };
  // gc 的远端回收口（#1256 / #1257）：listOwned 只回本仓库的（查询已按仓库标签过滤，这里再核一遍——和 ECS 的 listOwned
  // 一样多做一层防御）；id 形状不全的条目不列，reclaim 也没法按 id 删。reclaim 先重新 list、按 id 找到那个对象再删
  // （delete 的参数是 list 返回的对象本身，传 { id } 在真 SDK 上大概率失败），找不到、list 抛错、delete 抛错都返回
  // false，成功返回 true。
  // gc's remote-reclaim port (#1256 / #1257): listOwned returns only this repo's sandboxes (the query filters by the
  // repo label already; re-checked here — one extra defensive layer like ECS's listOwned). Entries without a
  // well-shaped id stay out, since reclaim couldn't delete them by id anyway. reclaim re-lists first, finds the object
  // by id, then deletes it (delete takes the very object list returned; a bare { id } would most likely fail on the
  // real SDK) — false when it's missing, the list throws, or the delete throws, true on success.
  factory.listOwned = async () => {
    const c = client();
    return (await listRepo(c)).flatMap((s) => (typeof s?.id === "string" && s.labels?.["sandpipe.repo"] === repo ? [{ id: s.id, labels: s.labels ?? {} }] : []));
  };
  factory.reclaim = async (id: string) => {
    const c = client();
    let items: { id?: string; labels?: Record<string, string> }[];
    try {
      items = await listRepo(c);
    } catch {
      return false;
    }
    const s = items.find((x) => x?.id === id);
    if (s === undefined) return false;
    try {
      await c.delete(s);
      return true;
    } catch {
      return false;
    }
  };
  return factory;
}

/** 测试用：本进程的运行 ID。 / For tests: this process's run id. */
export const runIdForTest = (): string => RUN_ID;
