import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { daytonaSandbox, orphansOf, readApiKey, repoLabel, runIdForTest } from "../src/sandbox/daytona.ts";
import { setTermLanguage } from "../src/term.ts";

beforeEach(() => {
  setTermLanguage("zh", {});
});

// 假 SDK（#216 起用，#1255 的失败路径用例共用）：list 是异步生成器，id === "boom" 时 delete 抛错。
// The fake SDK (since #216, shared by the #1255 failure-path cases): list is an async generator, and delete throws when id === "boom".
const fakeSdk = (items: { id: string; labels?: Record<string, string> }[], deleted: string[], queries: unknown[]) => ({
  Image: { fromDockerfile: (p: string) => ({ dockerfile: p }) },
  Daytona: class {
    list(query?: unknown) {
      queries.push(query);
      return (async function* () {
        yield* items;
      })();
    }
    async delete(s: { id: string }) {
      if (s.id === "boom") throw new Error("gone");
      deleted.push(s.id);
    }
  },
});

describe("readApiKey（S13，#216）", () => {
  it("环境变量优先，其次密钥文件（支持引号）；都没有时报错且不含任何值", () => {
    const dir = mkdtempSync(join(tmpdir(), "dt-"));
    const file = join(dir, "daytona.env");
    writeFileSync(file, '# x\nDAYTONA_API_KEY="from-file"\n');
    expect(readApiKey({ DAYTONA_API_KEY: "from-env" }, file)).toBe("from-env");
    expect(readApiKey({}, file)).toBe("from-file");
    expect(() => readApiKey({}, join(dir, "missing.env"))).toThrow("找不到 Daytona 密钥");
  });
});

describe("孤儿判定", () => {
  it("只挑本仓库、不是本次运行的沙箱", () => {
    const items = [
      { id: "a", labels: { "sandpipe.repo": "r1", "sandpipe.run": "old" } },
      { id: "b", labels: { "sandpipe.repo": "r1", "sandpipe.run": "now" } },
      { id: "c", labels: { "sandpipe.repo": "r2", "sandpipe.run": "old" } },
      { id: "d" },
    ];
    expect(orphansOf(items, "r1", "now").map((s) => s.id)).toEqual(["a"]);
  });
  it("仓库标签按路径哈希，同一路径稳定、不同路径不同", () => {
    expect(repoLabel("/r/a")).toBe(repoLabel("/r/a/"));
    expect(repoLabel("/r/a")).not.toBe(repoLabel("/r/b"));
    expect(repoLabel("/r/a")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("daytonaSandbox", () => {
  it("工厂给出上游的 isolated daytona provider；回收只删本仓库其他运行的沙箱，删失败的不计数", async () => {
    process.env.DAYTONA_API_KEY = "k";
    try {
      const root = "/r/repo";
      const repo = repoLabel(root);
      const deleted: string[] = [];
      const queries: unknown[] = [];
      const items = [
        { id: "old", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
        { id: "boom", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
        { id: "mine", labels: { "sandpipe.repo": repo, "sandpipe.run": runIdForTest() } },
        { id: "other", labels: { "sandpipe.repo": "someone-else", "sandpipe.run": "previous" } },
      ];
      const factory = await daytonaSandbox({}, { sdk: fakeSdk(items, deleted, queries), root });
      const provider = factory({ A: "1" }) as unknown as { tag: string; name: string };
      expect(provider.tag).toBe("isolated");
      expect(provider.name).toBe("daytona");
      expect(await factory.reapOrphans()).toBe(1);
      expect(deleted).toEqual(["old"]);
      expect(queries).toEqual([{ labels: { "sandpipe.repo": repo } }]);
    } finally {
      delete process.env.DAYTONA_API_KEY;
    }
  });
});

// 记录创建参数的假 provider：labels 断言只需要截下传进来的参数，不用实现 create。
// A fake provider recording its create params: the label assertions only need to capture what comes in, no create implementation.
const recordingProvider = (created: unknown[]) => (options?: unknown) => {
  created.push(options);
  return { tag: "isolated", name: "daytona", env: {} };
};

describe("Daytona 工厂的 issue 标签与回收口（#1257）", () => {
  // 用例都要给 deps.sdk，密钥照已有用例设假值、结束还原。 / Every case passes deps.sdk; the key is a fake value per the existing cases and restored after.
  const withApiKey = async (run: () => Promise<void>) => {
    process.env.DAYTONA_API_KEY = "k";
    try {
      await run();
    } finally {
      delete process.env.DAYTONA_API_KEY;
    }
  };

  it("工厂第二参数给了 issue 时 create 的 labels 带 sandpipe.issue，没给时不带（验收标准 1）", async () => {
    await withApiKey(async () => {
      const repo = repoLabel("/r/repo");
      const created: unknown[] = [];
      const factory = await daytonaSandbox({}, { sdk: fakeSdk([], [], []), provider: recordingProvider(created), root: "/r/repo" });
      factory({ A: "1" });
      factory({ A: "1" }, { issue: "7" });
      const labels = (i: number) => (created[i] as { create: { labels: Record<string, string> } }).create.labels;
      // sandpipe.create 是每次实例化的随机 ID（#1267），这里只断言稳定标签；create 标签本身在下面的 #1267 用例里验。
      // sandpipe.create is a per-instance random id (#1267); only the stable labels are asserted here — the create label
      // itself is covered by the #1267 cases below.
      expect(labels(0)).toMatchObject({ "sandpipe.repo": repo, "sandpipe.run": runIdForTest() });
      expect(labels(1)).toMatchObject({ "sandpipe.repo": repo, "sandpipe.run": runIdForTest(), "sandpipe.issue": "7" });
    });
  });

  it("listOwned 只回本仓库的沙箱（id 形状不全的不列），查询按仓库标签过滤；reclaim 按 id 删：正常返回 true、找不到或删失败返回 false（验收标准 2）", async () => {
    await withApiKey(async () => {
      const repo = repoLabel("/r/repo");
      const deleted: string[] = [];
      const queries: unknown[] = [];
      // 故意混进形状不对的条目（裸字符串），真实 SDK 的 list 什么都可能回，listOwned 要防住。
      // Deliberately ill-shaped entries mixed in (a bare string): the real SDK's list can return anything, listOwned must defend.
      const items = [
        { id: "mine", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
        { id: "boom", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
        { id: "other", labels: { "sandpipe.repo": "zzzzzz", "sandpipe.run": "previous" } },
        { id: "nolabels" },
        "garbage",
      ] as unknown as { id: string; labels?: Record<string, string> }[];
      const factory = await daytonaSandbox({}, { sdk: fakeSdk(items, deleted, queries), root: "/r/repo" });
      expect(await factory.listOwned()).toEqual([
        { id: "mine", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
        { id: "boom", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
      ]);
      expect(queries).toEqual([{ labels: { "sandpipe.repo": repo } }]);
      expect(await factory.reclaim("mine")).toBe(true);
      expect(deleted).toEqual(["mine"]);
      expect(await factory.reclaim("missing")).toBe(false);
      expect(await factory.reclaim("boom")).toBe(false);
      expect(deleted).toEqual(["mine"]);
    });
  });

  it("reclaim：list 抛错返回 false，不删任何沙箱（验收标准 2）", async () => {
    await withApiKey(async () => {
      const deleted: string[] = [];
      const sdk = {
        Image: { fromDockerfile: (p: string) => ({ dockerfile: p }) },
        Daytona: class {
          list() {
            return Promise.reject(new Error("api down"));
          }
          async delete(s: { id: string }) {
            deleted.push(s.id);
          }
        },
      };
      const factory = await daytonaSandbox({ image: "ready:1" }, { sdk, root: "/r/repo" });
      expect(await factory.reclaim("x")).toBe(false);
      expect(deleted).toEqual([]);
    });
  });
});

describe("daytonaSandbox 失败路径（#1255）", () => {
  // 假 provider 底层 client 的形状照上游 @daytona/sdk 用到的部分：create 返回带 process 的沙箱，delete 删沙箱。
  // The fake provider's underlying client shape mirrors the parts the upstream @daytona/sdk uses: create returns a sandbox with process, delete removes one.
  type FakeSandbox = { id: string; process: { executeCommand: (c: string) => Promise<{ result: string; exitCode: number }> } };
  type FakeClient = { create: (p: unknown) => Promise<FakeSandbox>; delete: (s: { id: string }) => Promise<void> };
  type FakeHandle = {
    exec(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
    close(): Promise<void>;
  };

  // 假 provider 形状照上游 isolated provider 写：create 返回的 handle 带 exec 和 close，exec/close 到 client 的映射也照上游实现。
  // The fake provider is shaped like the upstream isolated provider: create returns a handle with exec and close, and their mapping onto the client follows the upstream implementation.
  const fakeProvider = (client: FakeClient) =>
    (options?: unknown) => ({
      tag: "isolated",
      name: "daytona",
      env: {},
      create: async () => {
        const sandbox = await client.create(options);
        return {
          worktreePath: "/workspace",
          sandboxId: sandbox.id,
          exec: async (command: string) => {
            const r = await sandbox.process.executeCommand(command);
            return { stdout: r.result, stderr: r.exitCode === 0 ? "" : r.result, exitCode: r.exitCode };
          },
          copyIn: async () => {},
          copyFileOut: async () => {},
          close: () => client.delete(sandbox),
        };
      },
    });

  // 用例都要给 deps.sdk（不然 daytonaSandbox 去动态 import 真 SDK），密钥照已有用例设假值、结束还原。
  // Every case must pass deps.sdk (otherwise daytonaSandbox dynamically imports the real SDK); the key is set to a fake value per the existing cases and restored afterwards.
  const withApiKey = async (run: () => Promise<void>) => {
    process.env.DAYTONA_API_KEY = "k";
    try {
      await run();
    } finally {
      delete process.env.DAYTONA_API_KEY;
    }
  };

  // 已知缺口（#1255）的兜底在 #1267 落地：上游 provider 的 create 在 client.create 成功之后还要建 workspace 文件夹，
  // 那一步失败时上游不删沙箱（泄漏）。daytonaSandbox 现在给 create 包了一层：失败时按本次全部标签（含一次性的
  // sandpipe.create）当场删掉这次建出的沙箱再抛原错误，见本节后面的 #1267 用例；根治仍要上游在 create 里失败即删，
  // 升级 @ai-hero/sandcastle 时复查（src/sandbox/daytona.ts 的 reclaimCreated）。
  // The known gap (#1255) got its backstop in #1267: the upstream provider's create builds the workspace folder after client.create
  // succeeds, and when that step fails upstream never deletes the sandbox (a leak). daytonaSandbox now wraps create: on failure it
  // deletes the sandboxes this create made, matched by this create's full labels (including the one-off sandpipe.create), before
  // rethrowing the original error — see the #1267 cases later in this describe. A real fix still belongs upstream (delete on failure
  // inside create); re-check when upgrading @ai-hero/sandcastle (reclaimCreated in src/sandbox/daytona.ts).
  it("创建失败：底层 client.create 抛出的原错误原样冒出，不被吞掉", async () => {
    await withApiKey(async () => {
      const root = "/r/repo";
      const repo = repoLabel(root);
      const created: unknown[] = [];
      const client: FakeClient = {
        create: (p) => {
          created.push(p);
          return Promise.reject(new Error("quota exceeded"));
        },
        delete: async () => {},
      };
      const factory = await daytonaSandbox({}, { sdk: fakeSdk([], [], []), provider: fakeProvider(client), root });
      const p = factory({ A: "1" }) as unknown as { create: () => Promise<unknown> };
      await expect(p.create()).rejects.toThrow("quota exceeded");
      // 注入点照常把我们组的创建参数传给 provider：归属标签（仓库哈希 + 本次运行 ID）在 create 参数里；sandpipe.create
      // 是随机 ID，在 #1267 的用例里验。
      // The injection point still hands the provider the create params we assemble: the ownership labels (repo hash + this run's id)
      // are in them; sandpipe.create is a random id, covered by the #1267 cases.
      expect((created[0] as { create: { labels: Record<string, string> } }).create.labels).toMatchObject({
        "sandpipe.repo": repo,
        "sandpipe.run": runIdForTest(),
      });
    });
  });

  it("执行失败：底层报错原样抛给调用方", async () => {
    await withApiKey(async () => {
      const client: FakeClient = {
        create: async () => ({
          id: "s1",
          process: {
            executeCommand: async () => {
              throw new Error("network down");
            },
          },
        }),
        delete: async () => {},
      };
      const factory = await daytonaSandbox({}, { sdk: fakeSdk([], [], []), provider: fakeProvider(client), root: "/r/repo" });
      const p = factory({ A: "1" }) as unknown as { create: () => Promise<FakeHandle> };
      const handle = await p.create();
      await expect(handle.exec("true")).rejects.toThrow("network down");
    });
  });

  it("执行失败：命令非 0 退出按上游约定返回 exitCode，不抛错", async () => {
    await withApiKey(async () => {
      const client: FakeClient = {
        create: async () => ({ id: "s1", process: { executeCommand: async () => ({ result: "boom output", exitCode: 2 }) } }),
        delete: async () => {},
      };
      const factory = await daytonaSandbox({}, { sdk: fakeSdk([], [], []), provider: fakeProvider(client), root: "/r/repo" });
      const p = factory({ A: "1" }) as unknown as { create: () => Promise<FakeHandle> };
      const handle = await p.create();
      expect(await handle.exec("false")).toEqual({ stdout: "boom output", stderr: "boom output", exitCode: 2 });
    });
  });

  it("删除失败：close 抛出的原错误照常抛出", async () => {
    await withApiKey(async () => {
      const client: FakeClient = {
        create: async () => ({ id: "s1", process: { executeCommand: async () => ({ result: "", exitCode: 0 }) } }),
        delete: async () => {
          throw new Error("delete failed");
        },
      };
      const factory = await daytonaSandbox({}, { sdk: fakeSdk([], [], []), provider: fakeProvider(client), root: "/r/repo" });
      const p = factory({ A: "1" }) as unknown as { create: () => Promise<FakeHandle> };
      const handle = await p.create();
      await expect(handle.close()).rejects.toThrow("delete failed");
    });
  });

  it("回收：client.delete 失败的不计数，其余照删", async () => {
    await withApiKey(async () => {
      const root = "/r/repo";
      const repo = repoLabel(root);
      const deleted: string[] = [];
      const queries: unknown[] = [];
      const items = [
        { id: "boom", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
        { id: "good1", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
        { id: "good2", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous" } },
      ];
      const factory = await daytonaSandbox({}, { sdk: fakeSdk(items, deleted, queries), root });
      expect(await factory.reapOrphans()).toBe(2);
      expect([...deleted].sort()).toEqual(["good1", "good2"]);
    });
  });

  it("回收：client.list 失败时整体失败，不删任何沙箱", async () => {
    await withApiKey(async () => {
      const deleted: string[] = [];
      const sdk = {
        Image: { fromDockerfile: (p: string) => ({ dockerfile: p }) },
        Daytona: class {
          list() {
            return Promise.reject(new Error("api down"));
          }
          async delete(s: { id: string }) {
            deleted.push(s.id);
          }
        },
      };
      const factory = await daytonaSandbox({ image: "ready:1" }, { sdk, root: "/r/repo" });
      await expect(factory.reapOrphans()).rejects.toThrow("api down");
      expect(deleted).toEqual([]);
    });
  });

  // ===== #1267：create 半路失败的当场回收 =====
  // ===== #1267: reclaiming on the spot when create fails halfway =====

  // 模拟上游缺口的假 provider（#1267）：client.create 成功——带本次标签的沙箱进远端列表（items），接着
  // createWorkspaceFolder 抛错（err）——上游不删，由被测的包装层去回收。
  // A fake provider mimicking the upstream gap (#1267): client.create succeeds — the sandbox with this create's labels
  // enters the remote list (items) — then createWorkspaceFolder throws (err). Upstream never deletes; the wrapper under
  // test does the reclaiming.
  const leakyProvider = (items: { id: string; labels?: Record<string, string> }[], id: string, err: Error) =>
    (options?: unknown) => ({
      tag: "isolated",
      name: "daytona",
      env: {},
      create: async () => {
        items.push({ id, labels: (options as { create: { labels: Record<string, string> } }).create.labels });
        throw err;
      },
    });

  // create 真的成功了的假 provider：把创建参数截下来给 labels 断言用。
  // A fake provider whose create really succeeds: captures the create params for the label assertions.
  const okProvider = (created: unknown[]) =>
    (options?: unknown) => ({
      tag: "isolated",
      name: "daytona",
      env: {},
      create: async () => {
        created.push(options);
        return { worktreePath: "/workspace", sandboxId: "s1" };
      },
    });

  it("create 失败（带 issue）：当场按本次全部标签删掉已建好的沙箱，同 run 其他 create / 其他 run / 无标签的都不动，原错误对象原样抛出（验收标准 1）", async () => {
    await withApiKey(async () => {
      const root = "/r/repo";
      const repo = repoLabel(root);
      const err = new Error("folder failed");
      const items: { id: string; labels?: Record<string, string> }[] = [
        { id: "prep", labels: { "sandpipe.repo": repo, "sandpipe.run": runIdForTest(), "sandpipe.create": "prep-create" } },
        { id: "gate", labels: { "sandpipe.repo": repo, "sandpipe.run": runIdForTest(), "sandpipe.create": "gate-create", "sandpipe.issue": "9" } },
        { id: "old", labels: { "sandpipe.repo": repo, "sandpipe.run": "previous", "sandpipe.create": "old-create" } },
        { id: "nolabels" },
      ];
      const deleted: string[] = [];
      const queries: unknown[] = [];
      const factory = await daytonaSandbox({}, { sdk: fakeSdk(items, deleted, queries), provider: leakyProvider(items, "leak", err), root });
      const p = factory({ A: "1" }, { issue: "9" }) as unknown as { create: () => Promise<unknown> };
      await expect(p.create()).rejects.toBe(err);
      expect(deleted).toEqual(["leak"]);
      // 清理查询用的就是本次 create 的全部标签（沙箱进列表时带的那份）。
      // The cleanup query uses exactly this create's full labels (the set the sandbox entered the list with).
      expect(queries).toEqual([{ labels: items.find((s) => s.id === "leak")?.labels }]);
    });
  });

  it("create 失败（无 issue，prep / 门槛沙箱同 run 并存）：只删本次的，同 run 的 prep 与门槛沙箱不误删（验收标准 1）", async () => {
    await withApiKey(async () => {
      const root = "/r/repo";
      const repo = repoLabel(root);
      const err = new Error("folder failed");
      const items: { id: string; labels?: Record<string, string> }[] = [
        { id: "prep", labels: { "sandpipe.repo": repo, "sandpipe.run": runIdForTest(), "sandpipe.create": "prep-create" } },
        { id: "gate", labels: { "sandpipe.repo": repo, "sandpipe.run": runIdForTest(), "sandpipe.create": "gate-create", "sandpipe.issue": "9" } },
      ];
      const deleted: string[] = [];
      const queries: unknown[] = [];
      const factory = await daytonaSandbox({}, { sdk: fakeSdk(items, deleted, queries), provider: leakyProvider(items, "leak", err), root });
      const p = factory({ A: "1" }) as unknown as { create: () => Promise<unknown> };
      await expect(p.create()).rejects.toBe(err);
      expect(deleted).toEqual(["leak"]);
      expect(queries).toEqual([{ labels: items.find((s) => s.id === "leak")?.labels }]);
    });
  });

  it("create 失败且回收的 delete 抛错：只 warn 一行，调用方拿到的仍是 create 的原错误对象（验收标准 2）", async () => {
    await withApiKey(async () => {
      const err = new Error("folder failed");
      const items: { id: string; labels?: Record<string, string> }[] = [];
      const deleted: string[] = [];
      const queries: unknown[] = [];
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const factory = await daytonaSandbox({}, { sdk: fakeSdk(items, deleted, queries), provider: leakyProvider(items, "boom", err), root: "/r/repo" });
        const p = factory({ A: "1" }) as unknown as { create: () => Promise<unknown> };
        await expect(p.create()).rejects.toBe(err);
        expect(deleted).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain("gone");
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("create 失败且回收的 list 抛错：只 warn 一行，不删任何沙箱，调用方拿到的仍是 create 的原错误对象（验收标准 2）", async () => {
    await withApiKey(async () => {
      const err = new Error("folder failed");
      const items: { id: string; labels?: Record<string, string> }[] = [];
      const deleted: string[] = [];
      const sdk = {
        Image: { fromDockerfile: (p: string) => ({ dockerfile: p }) },
        Daytona: class {
          list() {
            return Promise.reject(new Error("api down"));
          }
          async delete(s: { id: string }) {
            deleted.push(s.id);
          }
        },
      };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const factory = await daytonaSandbox({}, { sdk, provider: leakyProvider(items, "leak", err), root: "/r/repo" });
        const p = factory({ A: "1" }) as unknown as { create: () => Promise<unknown> };
        await expect(p.create()).rejects.toBe(err);
        expect(deleted).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain("api down");
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("create 成功：不触发 list / delete，labels 带一次性的 sandpipe.create 且两个 provider 实例互不相同（验收标准 1）", async () => {
    await withApiKey(async () => {
      const items: { id: string; labels?: Record<string, string> }[] = [];
      const deleted: string[] = [];
      const queries: unknown[] = [];
      const created: unknown[] = [];
      const factory = await daytonaSandbox({}, { sdk: fakeSdk(items, deleted, queries), provider: okProvider(created), root: "/r/repo" });
      const p1 = factory({ A: "1" }) as unknown as { create: () => Promise<unknown> };
      const p2 = factory({ A: "1" }, { issue: "9" }) as unknown as { create: () => Promise<unknown> };
      await p1.create();
      await p2.create();
      expect(queries).toEqual([]);
      expect(deleted).toEqual([]);
      const labels = (i: number) => (created[i] as { create: { labels: Record<string, string> } }).create.labels;
      expect(labels(0)["sandpipe.create"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(labels(1)["sandpipe.create"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(labels(0)["sandpipe.create"]).not.toBe(labels(1)["sandpipe.create"]);
      expect(labels(1)["sandpipe.issue"]).toBe("9");
    });
  });
});
