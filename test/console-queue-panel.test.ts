// 控制台队列面板：queue.json 各 reason 的说明与链接、排序、过期判断、文件缺失 / 损坏 / 超大、
// repoWebBase 的 remote 解析与校验、英文文案、页面骨架、快照接线。
// The console's queue panel: every reason's line and links from queue.json, sorting, staleness, a missing /
// corrupt / oversized file, repoWebBase's remote parsing and validation, English copy, the page skeleton and the
// snapshot wiring.
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { consolePage } from "../src/console/page.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { queuePanel, repoWebBase } from "../src/console/queue-panel.ts";
import { consoleSnapshot } from "../src/console/snapshot.ts";
import type { TryResult } from "../src/shell.ts";
import { setTermLanguage } from "../src/term.ts";
import { QUEUE_JSON, writeQueueSnapshot, type QueueTicket } from "../src/queue-snapshot.ts";

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-queue-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  setTermLanguage("zh", {});
});

const NOW = new Date("2026-12-23T08:00:00.000Z");
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
/** 写一份快照（默认刚刚写）。 / Writes a snapshot (just now by default). */
const seed = (root: string, tickets: QueueTicket[], msAgo = 0): void => {
  writeQueueSnapshot(root, { at: ago(msAgo), tickets });
};
/** 往 QUEUE_JSON 写一段原始文本（目录不存在先建）。 / Writes raw text into QUEUE_JSON (creating the directory first). */
const raw = (root: string, text: string): void => {
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(root, QUEUE_JSON), text);
};

describe("queuePanel", () => {
  it("每种 reason 都有一句说明（含没人产出的 limit）；blockers 列出全部议题号且每个都进 links", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "skipped", reason: { kind: "blockers", issues: ["#7", "#9"] } },
      { issue: "13", state: "skipped", reason: { kind: "missingBlockers", issues: ["#8"] } },
      { issue: "14", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "review", file: "src/a.ts" } },
      { issue: "15", state: "skipped", reason: { kind: "fileConflict", owner: "13", ownerKind: "running", file: "src/b.ts" } },
      { issue: "16", state: "skipped", reason: { kind: "fileConflict", owner: "14", ownerKind: "picked", file: "src/c.ts" } },
      { issue: "17", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#7", target: "main" } },
      { issue: "18", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#7", mergedOn: "main", target: "release" } },
      { issue: "19", state: "skipped", reason: { kind: "untrusted" } },
      { issue: "20", state: "skipped", reason: { kind: "closed" } },
      { issue: "21", state: "skipped", reason: { kind: "targetBranch" } },
      { issue: "22", state: "skipped", reason: { kind: "cancelledLocally" } },
      { issue: "23", state: "skipped", reason: { kind: "noSlot" } },
      { issue: "24", state: "skipped", reason: { kind: "limit" } },
    ]);
    const panel = queuePanel(root, NOW, "https://github.com/o/r/issues/");
    expect(panel.status).toBe("fresh");
    expect(panel.note).toBeNull();
    const byIssue = new Map(panel.rows.map((r) => [r.issue, r]));
    // blockers 的说明带上全部议题号，links 每个议题一条、指向平台。 / The blockers line carries every number, one link each, to the platform.
    expect(byIssue.get("12")?.reason).toContain("#7");
    expect(byIssue.get("12")?.reason).toContain("#9");
    expect(byIssue.get("12")?.links).toEqual([
      { text: "#7", href: "https://github.com/o/r/issues/7" },
      { text: "#9", href: "https://github.com/o/r/issues/9" },
    ]);
    // 其余每个 kind 都有非空说明。 / Every other kind still has a non-empty line.
    for (const issue of ["13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24"]) {
      expect(byIssue.get(issue)?.reason, issue).not.toBe("");
    }
    // fileConflict 带上 owner 议题号和 file；dependencyBranch 带 blocker、target，有 mergedOn 时也带。
    // fileConflict carries the owner number and the file; dependencyBranch carries blocker and target, plus mergedOn.
    expect(byIssue.get("14")?.reason).toContain("#12");
    expect(byIssue.get("14")?.reason).toContain("src/a.ts");
    // 中文原因里议题号和后文之间有空格（#1158：原来写成「和正在做的 #12都改 src/a.ts」少一个空格）。
    // / The zh reason keeps a space after the issue number (#1158: it used to read "和正在做的 #12都改 src/a.ts").
    expect(byIssue.get("15")?.reason).toBe("和正在做的 #13 都改 src/b.ts");
    expect(byIssue.get("14")?.reason).toBe("和等人审的 #12 都改 src/a.ts");
    expect(byIssue.get("18")?.reason).toContain("main");
    expect(byIssue.get("18")?.reason).toContain("release");
    // 非 blockers / missingBlockers 的 kind 不带链接。 / Kinds other than blockers / missingBlockers carry no links.
    expect(byIssue.get("14")?.links).toEqual([]);
  });

  // #1161：占用方在 staleIssues（快照判成遗留的交付议题号）里的 fileConflict 行改口——不在跑的交付不叫「正在做的」；
  // 集合外的 running 占用方和 review / picked 占用方照旧。
  // / #1161: a fileConflict row whose holder is in staleIssues (the issue numbers the snapshot judged leftover)
  // rewords itself — a no-longer-running delivery isn't "in progress"; running holders outside the set and review /
  // picked holders stay as they were.
  it("占用方是遗留交付的冲突行改口（staleIssues），集合外的照旧「正在做的」，review 占用方不受影响", () => {
    const root = tempDir();
    seed(root, [
      { issue: "15", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/b.ts" } },
      { issue: "16", state: "skipped", reason: { kind: "fileConflict", owner: "13", ownerKind: "running", file: "src/b.ts" } },
      { issue: "17", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "review", file: "src/a.ts" } },
    ]);
    const byIssue = new Map(queuePanel(root, NOW, undefined, undefined, new Set(["12"])).rows.map((r) => [r.issue, r]));
    expect(byIssue.get("15")?.reason).toBe("占用方是遗留交付（控制器已重启），等控制器收尾");
    expect(byIssue.get("16")?.reason).toBe("和正在做的 #13 都改 src/b.ts");
    // 只有 ownerKind === "running" 才改口：review 占用方即使在集合里也照旧。 / Only ownerKind === "running"
    // rewords: a review holder stays as is even in the set.
    expect(byIssue.get("17")?.reason).toBe("和等人审的 #12 都改 src/a.ts");
  });

  it("webBase 为 undefined：href 都是 null，只显示文本；非法议题号不给链接", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "skipped", reason: { kind: "blockers", issues: ["#7"] } },
      { issue: "bad", state: "skipped", reason: { kind: "blockers", issues: ["x9"] } },
    ]);
    const noBase = queuePanel(root, NOW, undefined);
    expect(noBase.rows[0]?.href).toBeNull();
    expect(noBase.rows[0]?.links[0]?.href).toBeNull();
    const withBase = queuePanel(root, NOW, "https://github.com/o/r/issues/");
    expect(withBase.rows[0]?.href).toBe("https://github.com/o/r/issues/12");
    const bad = withBase.rows.find((r) => r.issue === "bad");
    expect(bad?.href).toBeNull();
    expect(bad?.links[0]).toEqual({ text: "x9", href: null });
  });

  it("scheduled、running 在前（同一组，数字升序），skipped 在后", () => {
    const root = tempDir();
    seed(root, [
      { issue: "30", state: "skipped" },
      { issue: "9", state: "running" },
      { issue: "100", state: "scheduled" },
      { issue: "2", state: "skipped" },
      { issue: "8", state: "running" },
      { issue: "11", state: "scheduled" },
    ]);
    expect(queuePanel(root, NOW, undefined).rows.map((r) => r.issue)).toEqual(["8", "9", "11", "100", "2", "30"]);
  });

  it("15 分钟内 fresh（at 晚于 now 也算）、超过 stale（note 带快照时间）、at 解析不出 corrupt", () => {
    const root = tempDir();
    seed(root, [], 14 * 60_000 + 59_000);
    expect(queuePanel(root, NOW, undefined).status).toBe("fresh");
    seed(root, [], -60_000);
    expect(queuePanel(root, NOW, undefined).status).toBe("fresh");
    // 过期快照照样列出行，内容和同一份数据 fresh 时一致；只是 status / note 标明过期。
    // A stale snapshot still lists the rows, identical to the same data when fresh; only status / note flag it.
    const tickets: QueueTicket[] = [
      { issue: "14", state: "skipped", reason: { kind: "blockers", issues: ["#7", "#9"] } },
      { issue: "12", state: "scheduled" },
    ];
    const web = "https://github.com/o/r/issues/";
    seed(root, tickets, 60_000);
    const freshRows = queuePanel(root, NOW, web).rows;
    seed(root, tickets, 15 * 60_000 + 1000);
    const stale = queuePanel(root, NOW, web);
    expect(stale.status).toBe("stale");
    expect(stale.at).toBe(ago(15 * 60_000 + 1000));
    expect(stale.note).toContain(ago(15 * 60_000 + 1000));
    expect(stale.rows.length).toBe(2);
    expect(stale.rows).toEqual(freshRows);
    raw(root, JSON.stringify({ at: "not-a-date", tickets: [{ issue: "12", state: "scheduled" }] }));
    const corrupt = queuePanel(root, NOW, undefined);
    expect(corrupt.status).toBe("corrupt");
    expect(corrupt.note).toBeTruthy();
    expect(corrupt.rows).toEqual([]);
  });

  it("文件不存在 none、坏 JSON corrupt、超过 1 MB corrupt，都不抛错", () => {
    const none = queuePanel(tempDir(), NOW, undefined);
    expect(none.status).toBe("none");
    expect(none.note).toBeTruthy();
    expect(none.rows).toEqual([]);
    const broken = tempDir();
    raw(broken, "{ 坏的 JSON");
    const corrupt = queuePanel(broken, NOW, undefined);
    expect(corrupt.status).toBe("corrupt");
    expect(corrupt.rows).toEqual([]);
    // 合法的 JSON 但超过 1 MB：先按大小挡住，不整读、不 parse。 / Valid JSON but over 1 MB: stopped by size first, never read or parsed whole.
    const huge = tempDir();
    raw(huge, `{"at":"${NOW.toISOString()}","tickets":[],"pad":"${"y".repeat(1024 * 1024)}"}`);
    expect(statSync(join(huge, QUEUE_JSON)).size).toBeGreaterThan(1024 * 1024);
    expect(queuePanel(huge, NOW, undefined).status).toBe("corrupt");
  });

  it("scheduled / running 行没有说明（空串），skipped 行没带 reason 也没有说明", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "scheduled" },
      { issue: "13", state: "running" },
      { issue: "14", state: "skipped" },
    ]);
    const rows = queuePanel(root, NOW, undefined).rows;
    expect(rows.map((r) => [r.issue, r.reason])).toEqual([
      ["12", ""],
      ["13", ""],
      ["14", ""],
    ]);
  });

  // #1109：快照标题是不可信文本（ADR 0020），行标题按固定顺序清洗——先剥控制字符再脱敏（秘密中间夹控制字符时
  // redact 才认得出来），最后按码点截到 200；没带 title 或空串的行是 null。
  // / #1109: the snapshot title is untrusted text (ADR 0020); row titles go through the fixed order — strip control
  // characters first so redact can match a secret with controls inside, then clip by code point at 200; a row with
  // no title or an empty one is null.
  it("带 title 的行按 sanitizeText → redact → clipText 清洗（控制符剥净、假密钥遮掉、按码点截 200），没 title / 空串的行为 null", () => {
    const root = tempDir();
    seed(root, [
      // U+202E 与 BEL 夹在中间、假密钥 sec99ret（经传入的 redact 遮掉），尾部凑满 200+ 码点试截断。
      // / U+202E and BEL in the middle, the fake secret sec99ret (masked by the redact passed in), a tail long
      // enough to push past 200 code points and exercise the clip.
      { issue: "12", state: "running", title: `颠倒\u202e接\u0007入 sec99ret ${"x".repeat(200)}` },
      { issue: "13", state: "scheduled" },
      { issue: "14", state: "skipped", reason: { kind: "limit" }, title: "" },
    ]);
    const rows = queuePanel(root, NOW, undefined, consoleRedactor(root, [{ key: "T", value: "sec99ret" }])).rows;
    expect(rows[0].title).toBe(`颠倒接入 *** ${"x".repeat(191)}`);
    expect(rows[1].title).toBeNull();
    expect(rows[2].title).toBeNull();
    // 不传 redact（函数签名上可选）：控制符照样剥净，只是不遮密钥——真路径里 server 始终传。
    // / Without redact (optional in the signature): control characters are still stripped, only the secret isn't
    // masked — the real path always passes it from the server.
    const bare = queuePanel(root, NOW, undefined).rows;
    expect(bare[0].title).toBe(`颠倒接入 sec99ret ${"x".repeat(186)}`);
  });
});

describe("repoWebBase", () => {
  const fixed = (out: string): ((args: string[]) => TryResult) => () => ({ ok: true as const, out });
  const failed = (out: string): ((args: string[]) => TryResult) => () => ({ ok: false as const, out });

  it("github 拼 /issues/、gitlab 拼 /-/issues/，userinfo 剥掉，.git 去掉", () => {
    expect(repoWebBase("/r", fixed("git@github.com:o/r.git"))).toBe("https://github.com/o/r/issues/");
    expect(repoWebBase("/r", fixed("https://user:pass@gitlab.com/g/sub/repo.git"))).toBe("https://gitlab.com/g/sub/repo/-/issues/");
  });

  it("remote 解析不出（unknown）、命令失败、host 或 path 校验不过都返回 undefined", () => {
    // host 不含 github / gitlab 的自建仓库按 unknown 处理。 / A self-hosted remote without github / gitlab in the host counts as unknown.
    expect(repoWebBase("/r", fixed("https://git.example.com/o/r"))).toBeUndefined();
    expect(repoWebBase("/r", failed("fatal: not a git repository"))).toBeUndefined();
    // path 带分号 / 空格：校验不过，不拼 URL。 / A path with a semicolon or a space fails validation, no URL built.
    expect(repoWebBase("/r", fixed("https://github.com/o/r;rm -rf/x.git"))).toBeUndefined();
    expect(repoWebBase("/r", fixed("https://github.com/o/r and more.git"))).toBeUndefined();
    // host 带下划线之类的怪字符：校验不过。 / A host with odd characters like underscores fails validation.
    expect(repoWebBase("/r", fixed("git@bad_host.example:o/r.git"))).toBeUndefined();
  });

  it("用注入的 run 调 git：参数是数组（-C root remote get-url origin），不跑真 git", () => {
    let got: string[] | undefined;
    const out = repoWebBase("/r", (args) => {
      got = args;
      return { ok: true as const, out: "git@github.com:o/r.git" };
    });
    expect(out).toBe("https://github.com/o/r/issues/");
    expect(got).toEqual(["-C", "/r", "remote", "get-url", "origin"]);
  });
});

describe("consoleSnapshot.queue", () => {
  it("快照带 queue 面板，webBase 从第 4 个参数进来，和 at 用同一个 now", () => {
    const root = tempDir();
    seed(root, [{ issue: "12", state: "scheduled" }]);
    const snap = consoleSnapshot(root, { hostname: () => "here", now: () => NOW }, undefined, "https://github.com/o/r/issues/");
    expect(snap.queue.status).toBe("fresh");
    expect(snap.queue.rows[0]?.href).toBe("https://github.com/o/r/issues/12");
  });

  it("不传 webBase 也没有快照文件：queue 是 none，不抛错", () => {
    const snap = consoleSnapshot(tempDir(), { hostname: () => "here", now: () => NOW });
    expect(snap.queue.status).toBe("none");
    expect(snap.queue.rows).toEqual([]);
  });
});

describe("英文文案", () => {
  it("SANDPIPE_LANG=en：reason 是英文；过期快照的 note 也是英文", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "scheduled" },
      { issue: "13", state: "skipped", reason: { kind: "blockers", issues: ["#7"] } },
    ]);
    const fresh = queuePanel(root, NOW, undefined);
    const blocker = fresh.rows.find((r) => r.issue === "13");
    expect(blocker?.reason).toMatch(/waiting on #7 to close/);
    expect(fresh.rows.find((r) => r.issue === "12")?.reason).toBe("");
    // 过期的那份 note 是英文（快照一小时前）。 / The stale one's note is English (the snapshot an hour old).
    seed(root, [], 60 * 60_000);
    const stale = queuePanel(root, NOW, undefined);
    expect(stale.status).toBe("stale");
    expect(stale.note).toMatch(/control process may not be running/);
  });

  it("SANDPIPE_LANG=en：遗留占用方的冲突行也是英文（#1161）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    seed(root, [{ issue: "15", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/b.ts" } }]);
    const rows = queuePanel(root, NOW, undefined, undefined, new Set(["12"])).rows;
    expect(rows[0]?.reason).toBe("the holder is a leftover delivery (controller restarted), waiting for the controller to wrap it up");
  });
});

describe("consolePage", () => {
  it("页面 HTML 含队列面板的骨架 id（queue、queue-body、queue-empty、queue-note）", () => {
    const html = consolePage();
    expect(html).toContain('id="queue"');
    expect(html).toContain('id="queue-body"');
    expect(html).toContain('id="queue-empty"');
    expect(html).toContain('id="queue-note"');
  });

  it("只有 fresh 且没有行才显示「没有候选议题」：缺失 / 损坏 / 过期快照不显示成空队列", () => {
    const html = consolePage();
    // 空状态的显示条件带上 status === "fresh"（fail-closed）。 / The empty state's condition includes status === "fresh" (fail-closed).
    expect(html).toMatch(/var fresh = !!q && q\.status === "fresh";/);
    expect(html).toContain('document.getElementById("queue-empty").hidden = !(fresh && rows.length === 0);');
    // 过期快照的行照常列在说明行下面。 / A stale snapshot's rows still list under the note.
    expect(html).toMatch(/q\.status === "stale"/);
  });
});
