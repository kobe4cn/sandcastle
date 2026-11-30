import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { daytonaSandbox, orphansOf, readApiKey, repoLabel, runIdForTest } from "../src/sandbox/daytona.ts";
import { setTermLanguage } from "../src/term.ts";

beforeEach(() => {
  setTermLanguage("zh", {});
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
