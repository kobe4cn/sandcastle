// sync-conflict：集成分支同步 baseBranch 冲突时开 ready-for-human 议题的去重判断（#605、ADR 0016）。
// 纯函数：正文标记怎么拼（与标签配置无关）、同分支已有议题 / 列议题失败时不重复开；文案（标题 / 正文）随分支、
// base、冲突文件与标记的断言也在本文件。新建议题的编排在 main.ts（不可单测），判断都收在这里。
import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { hasOpenSyncConflict, shouldOpenSyncConflict, syncConflictMarker } from "../src/sync-conflict.ts";

const withMarker = (branch: string) => `说明文字\n${syncConflictMarker(branch)}\n后续段落`;
const listed = (bodies: string[]) => ({ ok: true as const, value: bodies.map((body) => ({ body })) });
const failed = { ok: false as const, out: "gh unavailable" };

describe("syncConflictMarker", () => {
  it("标记固定带结尾的 -->，分支名原样嵌入（AC1）", () => {
    expect(syncConflictMarker("develop")).toBe("<!-- sandcastle:sync-conflict branch=develop -->");
  });
});

describe("hasOpenSyncConflict", () => {
  it("同分支有议题时算已有（AC2）", () => {
    expect(hasOpenSyncConflict([{ body: withMarker("develop") }], "develop")).toBe(true);
  });

  it("别的分支的议题不算；没有标记的议题不算（AC2）", () => {
    expect(hasOpenSyncConflict([{ body: withMarker("other") }], "develop")).toBe(false);
    expect(hasOpenSyncConflict([{ body: "普通议题正文" }], "develop")).toBe(false);
    expect(hasOpenSyncConflict([], "develop")).toBe(false);
  });

  it("前缀相近的分支名（a / ab）不误判：标记带结尾的 -->（AC2）", () => {
    expect(hasOpenSyncConflict([{ body: withMarker("ab") }], "a")).toBe(false);
    expect(hasOpenSyncConflict([{ body: withMarker("a") }], "ab")).toBe(false);
    expect(hasOpenSyncConflict([{ body: withMarker("a") }], "a")).toBe(true);
  });
});

describe("shouldOpenSyncConflict", () => {
  it("列议题失败（ok: false）这一轮不开（AC2）", () => {
    expect(shouldOpenSyncConflict(failed, "develop")).toBe(false);
  });

  it("同分支已有开着的议题不再开（AC2）", () => {
    expect(shouldOpenSyncConflict(listed([withMarker("develop")]), "develop")).toBe(false);
    expect(shouldOpenSyncConflict(listed([withMarker("other"), withMarker("develop")]), "develop")).toBe(false);
  });

  it("别的分支的议题不算，照开（AC2）", () => {
    expect(shouldOpenSyncConflict(listed([withMarker("ab")]), "a")).toBe(true);
  });

  it("没有议题时开（AC1）", () => {
    expect(shouldOpenSyncConflict(listed([]), "develop")).toBe(true);
  });
});

describe("同步冲突文案", () => {
  it("中文标题 / 正文写明集成分支、baseBranch、每个冲突文件和标记（AC1）", () => {
    const zh = messages("zh");
    const marker = syncConflictMarker("develop");
    expect(zh.syncConflictTitle("develop", "main")).toContain("集成分支 `develop`");
    expect(zh.syncConflictTitle("develop", "main")).toContain("`main`");
    const body = zh.syncConflictBody("develop", "main", ["src/a.ts", "src/b.ts"], marker);
    expect(body.startsWith(marker)).toBe(true);
    expect(body).toContain("集成分支 `develop`");
    expect(body).toContain("`main`");
    expect(body).toContain("src/a.ts");
    expect(body).toContain("src/b.ts");
    expect(body).toContain("git merge");
  });

  it("英文标题 / 正文同样写明（AC1）", () => {
    const en = messages("en");
    const marker = syncConflictMarker("develop");
    expect(en.syncConflictTitle("develop", "main")).toContain("integration branch `develop`");
    expect(en.syncConflictTitle("develop", "main")).toContain("`main`");
    const body = en.syncConflictBody("develop", "main", ["src/a.ts", "src/b.ts"], marker);
    expect(body.startsWith(marker)).toBe(true);
    expect(body).toContain("integration branch `develop`");
    expect(body).toContain("`main`");
    expect(body).toContain("src/a.ts");
    expect(body).toContain("src/b.ts");
    expect(body).toContain("git merge");
  });
});
