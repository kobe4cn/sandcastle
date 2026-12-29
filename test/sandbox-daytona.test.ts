import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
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
      expect(labels(0)).toEqual({ "sandpipe.repo": repo, "sandpipe.run": runIdForTest() });
      expect(labels(1)).toEqual({ "sandpipe.repo": repo, "sandpipe.run": runIdForTest(), "sandpipe.issue": "7" });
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

  // 已知缺口（#1255，上游问题，不在此修）：上游 provider 的 create 在 client.create 成功之后还要建 workspace 文件夹，
  // 那一步失败时已建好的沙箱没人删（泄漏）。兜底在标签上：沙箱带着 sandpipe.repo，下一次 run 的 reapOrphans 会删掉它，
  // autoStopInterval 也会停掉闲置的；根治要上游在 create 里对建文件夹失败补删一次。
  // Known gap (#1255, upstream, not fixed here): the upstream provider's create builds the workspace folder after client.create succeeds;
  // when that step fails the already-created sandbox is never deleted (a leak). The backstop is in the labels: the sandbox carries
  // sandpipe.repo, so the next run's reapOrphans deletes it and autoStopInterval stops an idle one; a real fix needs upstream to delete the
  // sandbox when folder creation fails inside create.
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
      // 注入点照常把我们组的创建参数传给 provider：归属标签（仓库哈希 + 本次运行 ID）在 create 参数里。
      // The injection point still hands the provider the create params we assemble: the ownership labels (repo hash + this run's id) are in them.
      expect((created[0] as { create: { labels: Record<string, string> } }).create.labels).toEqual({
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
});
