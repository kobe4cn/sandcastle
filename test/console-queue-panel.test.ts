// 控制台队列面板：queue.json 各 reason 的说明与链接、排序、过期判断（阈值按调度周期，#1183）、文件缺失 / 损坏 /
// 超大、repoWebBase 的 remote 解析与校验、英文文案、页面骨架、快照接线。
// The console's queue panel: every reason's line and links from queue.json, sorting, the staleness judgment (the
// threshold rides the poll interval, #1183), a missing / corrupt / oversized file, repoWebBase's remote parsing
// and validation, English copy, the page skeleton and the snapshot wiring.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { consolePage } from "../src/console/page.ts";
import { consoleStyle } from "../src/console/page-style.ts";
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
/** 已结束 map（#1196 之一）：mtime 值取快照时刻之后 1 分钟，晚于 runningSince 缺失时退回的快照时刻。 / The ended map (#1196's part one): the mtime value sits one minute after the snapshot instant, later than the snapshot instant the missing-runningSince baseline falls back to. */
const ended = (...issues: string[]): Map<string, number> => new Map(issues.map((i) => [i, NOW.getTime() + 60_000]));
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

  // #1182：队列快照与交付记录交叉核对——快照里 running 的议题对应交付已结束（endedIssues 集合由调用方从交付
  // 记录算好传入）时，行改成新状态 ended、面板的 running 计数（只数仍是 running 的行）不含它；集合外的 running
  // 行照旧在跑，scheduled / skipped 不动；不传集合（老调用方）时一切照旧。
  // / #1182: the queue snapshot cross-checks the delivery records — a running ticket whose delivery has ended (the
  // endedIssues set, computed by the caller from the delivery records) turns its row into the new "ended" state and
  // drops out of the panel's running count (only rows still running); running rows outside the set stay running,
  // scheduled / skipped rows are untouched; without a set (older callers) everything is as it was.
  it("running 行的议题已结束时改 ended（running 计数不含它），集合外的照旧、scheduled 不动", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "13", state: "running" },
      { issue: "14", state: "scheduled" },
    ]);
    const panel = queuePanel(root, NOW, undefined, undefined, undefined, ended("12", "14"));
    const byIssue = new Map(panel.rows.map((r) => [r.issue, r]));
    expect(byIssue.get("12")?.state).toBe("ended");
    expect(byIssue.get("13")?.state).toBe("running");
    // 只有 running 行改：scheduled 在集合里也不动。 / Only running rows turn: a scheduled ticket in the set stays.
    expect(byIssue.get("14")?.state).toBe("scheduled");
    expect(panel.running).toBe(1);
    // 不传集合：全部照旧，running 计数是 2。 / Without the set: everything as before, the running count is 2.
    const plain = queuePanel(root, NOW, undefined);
    expect(plain.rows.map((r) => r.state)).toEqual(["running", "running", "scheduled"]);
    expect(plain.running).toBe(2);
  });

  // #1196 之一：交叉核对比较时间先后——交付记录文件的 mtime 晚于比较基准才判已结束，早于或等于照旧显示在跑
  // （议题收尾后又重新排上时，旧收尾不冤枉新的在跑行）；基准取该 running 行的 runningSince，缺失或解析不出
  // 退回快照时刻；只在跳过原因里被引用、没有 running 行的议题按快照时刻比（注语照旧缀上）。
  // / #1196's part one: the cross-check compares times — the delivery-record file's mtime only judges ended when
  // later than the baseline, an earlier or equal one keeps the row showing as running (a ticket re-scheduled after
  // its wrap-up is not condemned by the old wrap-up); the baseline is the running row's runningSince, falling back
  // to the snapshot instant when missing or unparseable; a reference-only issue without a running row compares
  // against the snapshot instant (the note still appends).
  it("mtime 晚于 runningSince 才判已结束：早于 / 等于照旧在跑，缺失或坏 runningSince 退回快照时刻，只被引用的按快照时刻比", () => {
    const root = tempDir();
    seed(root, [
      { issue: "40", state: "running", runningSince: ago(30 * 60_000) },
      { issue: "41", state: "running", runningSince: ago(30 * 60_000) },
      { issue: "42", state: "running", runningSince: ago(30 * 60_000) },
      { issue: "43", state: "running" },
      { issue: "44", state: "running", runningSince: "not-a-time" },
      { issue: "45", state: "skipped", reason: { kind: "blockers", issues: ["#46"] } },
      { issue: "47", state: "running" },
    ]);
    // mtime：40 = runningSince 之后（判 ended）；41 = 恰好等于（算没结束）；42 = 之前（照旧在跑）。
    // / mtimes: 40 after runningSince (ended); 41 exactly equal (not ended); 42 before (still running).
    const mtimes = new Map<string, number>([
      ["40", NOW.getTime() - 10 * 60_000],
      ["41", NOW.getTime() - 30 * 60_000],
      ["42", NOW.getTime() - 40 * 60_000],
      // 43 缺 runningSince、44 坏 runningSince：基准退回快照时刻（NOW），NOW − 1 分钟早于它 → 都算没结束。
      // / 43 missing runningSince and 44 a bad one: the baseline falls back to the snapshot instant (NOW), and
      // NOW − 1 min sits earlier → neither ends.
      ["43", NOW.getTime() - 60_000],
      ["44", NOW.getTime() - 60_000],
      // 46 只被 45 的跳过原因引用、没有 running 行：基准按快照时刻（NOW），mtime 晚于它 → 注语缀上。
      // / 46 is only referenced by 45's skip reason, no running row: the baseline is the snapshot instant (NOW),
      // the later mtime appends the note.
      ["46", NOW.getTime() + 60_000],
      // 47 的 mtime 解析不出（NaN）：比较结果恒 false，算没结束（fail-closed，绝不把读不了当已结束）。
      // / 47's mtime is unparseable (NaN): the comparison is always false, not ended (fail-closed, never
      // reading trouble as ended).
      ["47", Number.NaN],
    ]);
    const byIssue = new Map(queuePanel(root, NOW, undefined, undefined, undefined, mtimes).rows.map((r) => [r.issue, r.state]));
    expect(byIssue.get("40")).toBe("ended");
    expect(byIssue.get("41")).toBe("running");
    expect(byIssue.get("42")).toBe("running");
    expect(byIssue.get("43")).toBe("running");
    expect(byIssue.get("44")).toBe("running");
    expect(byIssue.get("47")).toBe("running");
    const reason45 = queuePanel(root, NOW, undefined, undefined, undefined, mtimes).rows.find((r) => r.issue === "45")?.reason;
    expect(reason45).toBe("在等 #46 关闭（该议题已结束）");
  });

  // #1182：跳过原因引用的议题已结束时句尾加「（该议题已结束）」，覆盖四种引用议题号的 kind：blockers /
  // missingBlockers 的 issues（带 #）、fileConflict 的 owner（裸号）、dependencyBranch 的 blocker（带 #，查得出
  // 与查不出合并去向两种都加）。引用没结束的议题不加。 / #1182: a skip reason referencing an ended issue gains
  // the trailing note, covering all four issue-referencing kinds: blockers / missingBlockers' issues (#-prefixed),
  // fileConflict's owner (bare) and dependencyBranch's blocker (#-prefixed, with and without a resolved merge
  // target). References to live issues gain nothing.
  it("跳过原因引用已结束议题时句尾加「（该议题已结束）」，四种 kind 逐个覆盖", () => {
    const root = tempDir();
    seed(root, [
      { issue: "20", state: "skipped", reason: { kind: "blockers", issues: ["#12", "#9"] } },
      { issue: "21", state: "skipped", reason: { kind: "missingBlockers", issues: ["#13"] } },
      { issue: "22", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/a.ts" } },
      { issue: "23", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#12", target: "main" } },
      { issue: "24", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#12", mergedOn: "main", target: "release" } },
      { issue: "25", state: "skipped", reason: { kind: "blockers", issues: ["#9"] } },
    ]);
    const byIssue = new Map(queuePanel(root, NOW, undefined, undefined, undefined, ended("12", "13")).rows.map((r) => [r.issue, r]));
    expect(byIssue.get("20")?.reason).toBe("在等 #12、#9 关闭（该议题已结束）");
    expect(byIssue.get("21")?.reason).toBe("blocker #13 不存在或无权访问（该议题已结束）");
    expect(byIssue.get("22")?.reason).toBe("和 #12 都改 src/a.ts（该议题已结束）");
    expect(byIssue.get("23")?.reason).toBe("查依赖 #12 的合并去向失败，这一轮不动（该议题已结束）");
    expect(byIssue.get("24")?.reason).toBe("依赖 #12 合在 `main`，本议题目标是 `release`（该议题已结束）");
    // 引用没结束的议题：照旧，不加注语。 / A reference to a live issue: unchanged, no note.
    expect(byIssue.get("25")?.reason).toBe("在等 #9 关闭");
  });

  // fileConflict 的 owner 同时在 staleIssues（#1161 的遗留改口）与 endedIssues（#1182 的注语）里：两段都保留，
  // 顺序是改口在前、注语缀在句尾。 / A fileConflict holder in both staleIssues (#1161's leftover rewording) and
  // endedIssues (#1182's note): both pieces kept, the rewording first and the note appended last.
  it("fileConflict 的 owner 同时是遗留与已结束：遗留改口在前、「（该议题已结束）」缀在句尾", () => {
    const root = tempDir();
    seed(root, [{ issue: "15", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/b.ts" } }]);
    const rows = queuePanel(root, NOW, undefined, undefined, new Set(["12"]), ended("12")).rows;
    expect(rows[0]?.reason).toBe("占用方是遗留交付（控制器已重启），等控制器收尾（该议题已结束）");
  });

  // #1183（kobe4cn 决定）：fileConflict 的占用方在已结束集合里时，三种修饰（等人审的 / 正在做的 / 本轮刚排上的）
  // 一起去掉——修饰说的状态已翻篇，写「和 #12 都改 <文件>（该议题已结束）」，裸号前留一个空格；集合外的照旧带
  // 修饰、没有注语。
  // / #1183 (kobe4cn's call): a fileConflict holder in the ended set drops all three qualifiers ("waiting for
  // review" / "in progress" / "picked this pass") — the qualifier's situation is already over — reading "it and
  // #12 both change <file> (that ticket has ended)", one space before the bare number; outside the set the
  // qualifier stays with no note.
  it("fileConflict 占用方已结束：三种 ownerKind 都去掉修饰写「和 #12 都改 …」，集合外的照旧带修饰", () => {
    const root = tempDir();
    seed(root, [
      { issue: "30", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/a.ts" } },
      { issue: "31", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "review", file: "src/b.ts" } },
      { issue: "32", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "picked", file: "src/c.ts" } },
      { issue: "33", state: "skipped", reason: { kind: "fileConflict", owner: "13", ownerKind: "running", file: "src/d.ts" } },
    ]);
    const byIssue = new Map(queuePanel(root, NOW, undefined, undefined, undefined, ended("12")).rows.map((r) => [r.issue, r]));
    expect(byIssue.get("30")?.reason).toBe("和 #12 都改 src/a.ts（该议题已结束）");
    expect(byIssue.get("31")?.reason).toBe("和 #12 都改 src/b.ts（该议题已结束）");
    expect(byIssue.get("32")?.reason).toBe("和 #12 都改 src/c.ts（该议题已结束）");
    expect(byIssue.get("33")?.reason).toBe("和正在做的 #13 都改 src/d.ts");
  });

  // #1182 验收标准 2 的后半：控制台是派生视图，交叉核对只读、绝不写回 queue.json（ADR 0009）——用例断言文件
  // 字节不变。 / The second half of #1182's acceptance 2: the console is a derived view, the cross-check only reads
  // and never writes queue.json back (ADR 0009) — the test asserts the file's bytes are unchanged.
  it("queue.json 字节不变：交叉核对只读、不写回", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "20", state: "skipped", reason: { kind: "blockers", issues: ["#12"] } },
    ]);
    const file = join(root, QUEUE_JSON);
    const before = readFileSync(file);
    queuePanel(root, NOW, undefined, undefined, undefined, ended("12"));
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  // #1184 之二：依赖面板已开列表反推「可能已关闭」——拉取成功（error 为空）且 fetchedAt 晚于快照时刻时，
  // 快照里 running、不在已开列表也不在已结束集合（#1182 已结束优先）的行改画新状态 gone、不算在跑；
  // 在列表里的照旧 running，scheduled 不动。
  // / #1184's part two: the deps panel's open list back-infers "possibly closed" — with a successful pull (empty
  // error) and a fetchedAt later than the snapshot instant, a snapshot-running row absent from the open list and
  // the ended set (#1182, ended first) turns the new "gone" state and stops counting as running; rows in the list
  // stay running, scheduled is untouched.
  it("running 行的议题不在已开列表里判 gone（running 计数不含它），列表里的照旧、scheduled 不动、已结束优先", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "13", state: "running" },
      { issue: "14", state: "scheduled" },
      { issue: "15", state: "running" },
    ]);
    // fetchedAt 比 queue.at（NOW）晚 1 分钟：拉取时刻在快照之后，列表可信。 / fetchedAt a minute after queue.at (NOW): the pull postdates the snapshot, so the list is trusted.
    const panel = queuePanel(root, NOW, undefined, undefined, undefined, ended("15"), undefined, { fetchedAt: ago(-60_000), issues: [{ number: 13 }] });
    const byIssue = new Map(panel.rows.map((r) => [r.issue, r.state]));
    expect(byIssue.get("12")).toBe("gone");
    expect(byIssue.get("13")).toBe("running");
    expect(byIssue.get("14")).toBe("scheduled");
    // 已结束优先（#1182）：在 endedIssues 里的判 ended，不判 gone。 / Ended takes priority (#1182): an issue in endedIssues judges ended, never gone.
    expect(byIssue.get("15")).toBe("ended");
    expect(panel.running).toBe(1);
  });

  // #1184 之二：跳过原因引用的议题被判可能已关闭时句尾加「（该议题可能已关闭）」，覆盖四种引用议题号的 kind；
  // 引用还在已开列表里的议题不加。gone 集合只含快照里 running 的议题，所以引用行之外还要有它的 running 行。
  // / #1184's part two: a skip reason referencing a possibly-closed issue gains the trailing note, covering all
  // four issue-referencing kinds; references to issues still on the open list gain nothing. The gone set only
  // holds the snapshot's running tickets, so the referenced issue needs its running row alongside.
  it("跳过原因引用可能已关闭议题时句尾加「（该议题可能已关闭）」，四种 kind 逐个覆盖", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "20", state: "skipped", reason: { kind: "blockers", issues: ["#12", "#9"] } },
      { issue: "21", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/a.ts" } },
      { issue: "22", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#12", target: "main" } },
      { issue: "23", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#12", mergedOn: "main", target: "release" } },
      { issue: "25", state: "skipped", reason: { kind: "blockers", issues: ["#9"] } },
    ]);
    const panel = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, { fetchedAt: ago(-60_000), issues: [{ number: 9 }] });
    const byIssue = new Map(panel.rows.map((r) => [r.issue, r.reason]));
    expect(byIssue.get("20")).toBe("在等 #12、#9 关闭（该议题可能已关闭）");
    expect(byIssue.get("21")).toBe("和正在做的 #12 都改 src/a.ts（该议题可能已关闭）");
    expect(byIssue.get("22")).toBe("查依赖 #12 的合并去向失败，这一轮不动（该议题可能已关闭）");
    expect(byIssue.get("23")).toBe("依赖 #12 合在 `main`，本议题目标是 `release`（该议题可能已关闭）");
    // 引用还在列表里的议题：照旧，不加注语。 / A reference to an issue still on the list: unchanged, no note.
    expect(byIssue.get("25")).toBe("在等 #9 关闭");
  });

  // #1184 之二验收标准 2：读不到就不判（fail-open 的反面）——没接依赖面板、没拉过（fetchedAt null）、上一次
  // 拉取出错（error 非空）、fetchedAt 不晚于快照时刻（相等也在内）、fetchedAt 解析成 NaN，都照旧显示在跑。
  // / #1184's part two acceptance 2: unreadable never judges (the opposite of fail-open) — no panel wired, never
  // pulled (a null fetchedAt), a failed last pull (non-empty error), fetchedAt not after the snapshot instant
  // (equality included), a fetchedAt parsing to NaN — all keep showing running.
  it("依赖面板没接、没拉过、出错、fetchedAt 不晚于快照（含相等）或解析不出时，照旧显示在跑", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "13", state: "running" },
    ]);
    // 没接面板（deps 缺省）。 / No panel wired (deps omitted).
    const plain = queuePanel(root, NOW, undefined);
    expect(plain.rows.map((r) => r.state)).toEqual(["running", "running"]);
    expect(plain.running).toBe(2);
    // 没拉过：fetchedAt 为 null。 / Never pulled: fetchedAt null.
    const never = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, { fetchedAt: null, issues: [] });
    expect(never.rows.map((r) => r.state)).toEqual(["running", "running"]);
    // 上一次拉取出错：error 非空时列表不可信（issues 被清空是失败路径的常态）。 / A failed last pull: a non-empty error makes the list untrusted (emptied issues are the failure path's norm).
    const errored = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, { fetchedAt: ago(-60_000), error: "拉取失败", issues: [] });
    expect(errored.rows.map((r) => r.state)).toEqual(["running", "running"]);
    // fetchedAt 等于快照时刻：不晚于，不判。 / fetchedAt equal to the snapshot instant: not after, no judgment.
    const equal = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, { fetchedAt: ago(0), issues: [] });
    expect(equal.rows.map((r) => r.state)).toEqual(["running", "running"]);
    // fetchedAt 解析不出（NaN）：不判。 / fetchedAt unparseable (NaN): no judgment.
    const nan = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, { fetchedAt: "not-a-date", issues: [] });
    expect(nan.rows.map((r) => r.state)).toEqual(["running", "running"]);
  });

  // #1184 之二：gone 判定与 ended 一样跑满三个分支——过期与未来时钟的快照行同样反推（refreshRunning 原样
  // 留上一轮的 running 行，旧快照里也有假在跑）；但条件始终是 fetchedAt 晚于 queue.at：未来时钟的快照要拿
  // 更晚拉到的列表才判，拉取早于快照照旧显示在跑（fail-closed）。
  // / #1184's part two: the gone judgment runs all three branches like ended — stale and future-clock snapshots
  // back-infer the same way (refreshRunning carries the previous snapshot's running rows over, so old snapshots
  // hold phantom running rows too); the condition stays "fetchedAt later than queue.at": a future-clock snapshot
  // only judges against a list pulled even later — one pulled before it keeps showing running (fail-closed).
  it("过期与未来时钟的快照同样反推 gone（fetchedAt 仍须晚于 queue.at）", () => {
    const root = tempDir();
    const deps = { fetchedAt: ago(-60_000), issues: [] };
    seed(root, [{ issue: "12", state: "running" }], 60 * 60_000);
    const stale = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, deps);
    expect(stale.status).toBe("stale");
    expect(stale.rows[0]?.state).toBe("gone");
    expect(stale.running).toBe(0);
    seed(root, [{ issue: "12", state: "running" }], -2 * 3600_000);
    // 拉取早于「未来」的快照时刻：条件不成立，不判。 / The pull predates the "future" snapshot instant: the
    // condition fails, no judgment.
    const early = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, deps);
    expect(early.status).toBe("stale");
    expect(early.rows[0]?.state).toBe("running");
    expect(early.running).toBe(1);
    // 拉取晚于快照时刻（时钟不一致的另一侧）：照判。 / The pull postdates the snapshot instant (the other side of
    // the clock mismatch): it judges all the same.
    const late = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, { fetchedAt: ago(-2 * 3600_000 - 60_000), issues: [] });
    expect(late.rows[0]?.state).toBe("gone");
    expect(late.running).toBe(0);
  });

  // #1196 之二：心跳优先——运行状态卡判在跑的议题（liveIssues，consoleSnapshot 从 runningDeliveries 里
  // isStaleRecord 返回 null 的那份算好传入）不判 gone / ended：行照旧显示在跑、计入在跑数，引用它的跳过原因
  // 也不加注语；没传 liveIssues 时照旧判 gone / ended（行为不变），集合外的议题也不受影响。
  // / #1196's part two: heartbeat first — issues the running panel judges in progress (liveIssues, computed by
  // consoleSnapshot from the runningDeliveries that isStaleRecord passes with null) judge neither gone nor ended:
  // the row keeps showing as running, counts in the running count, and skip reasons referencing it gain no note;
  // without liveIssues the gone / ended judgments stand (behavior unchanged), and issues outside the set are
  // unaffected.
  it("心跳优先：在跑集合里的行不判 gone / ended、计入在跑数、引用原因不加注语；不传时照旧判，集合外的照旧", () => {
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "13", state: "running", runningSince: ago(30 * 60_000) },
      { issue: "15", state: "running" },
      { issue: "20", state: "skipped", reason: { kind: "blockers", issues: ["#12", "#15"] } },
    ]);
    // 没有心跳：交付已收尾（13 / 15 的 mtime 晚于基准——13 按 runningSince、15 缺失退回快照时刻）且依赖面板
    // 已开列表是空的 → 12 判 gone、13 / 15 判 ended（已结束优先），在跑数 0，引用 #12 / #15 的原因缀可能已
    // 关闭注语。 / Without a heartbeat: the deliveries have wrapped up (13 / 15's mtimes sit after the baseline —
    // 13 against its runningSince, 15 falling back to the snapshot instant) and the deps open list is empty → 12
    // judges gone, 13 / 15 ended (ended first), a count of 0, and the reason referencing #12 / #15 carries the
    // possibly-closed note.
    const deps = { fetchedAt: ago(-60_000), issues: [] as { number: number }[] };
    const plain = queuePanel(root, NOW, undefined, undefined, undefined, ended("13", "15"), undefined, deps);
    const byPlain = new Map(plain.rows.map((r) => [r.issue, r.state]));
    expect(byPlain.get("12")).toBe("gone");
    expect(byPlain.get("13")).toBe("ended");
    expect(byPlain.get("15")).toBe("ended");
    expect(plain.running).toBe(0);
    // 注语已结束优先：#15 在 ended 集合里，缀「（该议题已结束）」而不是可能已关闭。 / The ended note wins: #15 sits in the ended set, so the note reads "已结束", not possibly-closed.
    expect(plain.rows.find((r) => r.issue === "20")?.reason).toBe("在等 #12、#15 关闭（该议题已结束）");
    // 心跳优先：三行都在运行状态卡的在跑集合里——照旧在跑、在跑数 3，引用 #12 / #15 的原因不加注语。
    // / Heartbeat first: all three rows sit in the running panel's live set — running as before, a count of 3,
    // and the reason referencing #12 / #15 gains no note.
    const panel = queuePanel(root, NOW, undefined, undefined, undefined, ended("13", "15"), undefined, deps, new Set(["12", "13", "15"]));
    const byLive = new Map(panel.rows.map((r) => [r.issue, r.state]));
    expect(byLive.get("12")).toBe("running");
    expect(byLive.get("13")).toBe("running");
    expect(byLive.get("15")).toBe("running");
    expect(panel.running).toBe(3);
    expect(panel.rows.find((r) => r.issue === "20")?.reason).toBe("在等 #12、#15 关闭");
    // 只挡集合里的议题：12 在集合里照旧在跑，集合外的 13 / 15 照旧判 gone。 / Only issues in the set are held
    // back: 12, in the set, stays running, while 13 / 15 outside it still judge gone.
    const partial = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, deps, new Set(["12"]));
    const byPartial = new Map(partial.rows.map((r) => [r.issue, r.state]));
    expect(byPartial.get("12")).toBe("running");
    expect(byPartial.get("13")).toBe("gone");
    expect(byPartial.get("15")).toBe("gone");
    // gone 必须在 ended 去掉 live 之后再减一次：13 有心跳且已收尾时，既不判 ended 也不能被 goneSet 捡走判成
    // gone（过滤后的 ended 不含 13，goneSet 会试图把它收进去）。 / gone must drop live again only after ended
    // has: with a heartbeat and a wrapped-up delivery, 13 judges neither ended nor — picked back up by goneSet,
    // since the filtered ended set no longer holds it — gone.
    const endedLive = queuePanel(root, NOW, undefined, undefined, undefined, ended("13"), undefined, deps, new Set(["13"]));
    expect(endedLive.rows.find((r) => r.issue === "13")?.state).toBe("running");
    expect(endedLive.running).toBe(1);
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

  it("过期阈值缺省 40 分钟：边界相等算新鲜、超过 stale（note 写「N 分钟前」不带 ISO）、传入 staleMs 按它判、3 小时写「180 分钟前」", () => {
    const root = tempDir();
    seed(root, [], 39 * 60_000 + 59_000);
    expect(queuePanel(root, NOW, undefined).status).toBe("fresh");
    // 边界相等（now − at 正好等于阈值）算新鲜：判定仍用 >。 / Exactly at the threshold (now − at equal to it) counts as fresh: the judgment still uses >.
    seed(root, [], 40 * 60_000);
    expect(queuePanel(root, NOW, undefined).status).toBe("fresh");
    seed(root, [], -60_000);
    expect(queuePanel(root, NOW, undefined).status).toBe("fresh");
    // 过期快照照样列出行，内容和同一份数据 fresh 时一致；只是 status / note 标明过期，note 只写「N 分钟前」，
    // 不再带 ISO 原文。
    // A stale snapshot still lists the rows, identical to the same data when fresh; only status / note flag it,
    // and the note only reads "N min ago", no raw ISO any more.
    const tickets: QueueTicket[] = [
      { issue: "14", state: "skipped", reason: { kind: "blockers", issues: ["#7", "#9"] } },
      { issue: "12", state: "scheduled" },
    ];
    const web = "https://github.com/o/r/issues/";
    seed(root, tickets, 60_000);
    const freshRows = queuePanel(root, NOW, web).rows;
    seed(root, tickets, 40 * 60_000 + 1000);
    const stale = queuePanel(root, NOW, web);
    expect(stale.status).toBe("stale");
    expect(stale.at).toBe(ago(40 * 60_000 + 1000));
    expect(stale.note).toContain("40 分钟前");
    expect(stale.note).not.toContain("T");
    expect(stale.rows.length).toBe(2);
    expect(stale.rows).toEqual(freshRows);
    // 传入 staleMs 按它判：阈值 60 分钟时 50 分钟前的快照仍新鲜，45 分钟时过期。
    // / A passed staleMs rules: with a 60-minute threshold a 50-minute-old snapshot stays fresh, at 45 minutes it goes stale.
    seed(root, tickets, 50 * 60_000);
    expect(queuePanel(root, NOW, web, undefined, undefined, undefined, 60 * 60_000).status).toBe("fresh");
    expect(queuePanel(root, NOW, web, undefined, undefined, undefined, 45 * 60_000).status).toBe("stale");
    // 3 小时前：N 向下取整写「180 分钟前」。 / Three hours old: N floors down to "180 min ago".
    seed(root, tickets, 3 * 60 * 60_000);
    const old = queuePanel(root, NOW, web);
    expect(old.status).toBe("stale");
    expect(old.note).toBe("队列快照已过期（180 分钟前）");
    raw(root, JSON.stringify({ at: "not-a-date", tickets: [{ issue: "12", state: "scheduled" }] }));
    const corrupt = queuePanel(root, NOW, undefined);
    expect(corrupt.status).toBe("corrupt");
    expect(corrupt.note).toBeTruthy();
    expect(corrupt.rows).toEqual([]);
  });

  // #1184（kobe4cn 决定）：快照时刻比判定时刻晚 5 分钟以上（时钟不一致）时不判新鲜——快照时刻戳到了未来，
  // 不可信，按过期同一口径处理：status 仍是 stale（页面照 stale 整块降灰）、行照常列出（同过期分支）、
  // note 写「队列快照时刻在未来（时钟不一致）」；恰好 5 分钟（判定用 >）与未来 1 分钟仍算新鲜。
  // / #1184 (kobe4cn's call): a snapshot more than 5 minutes ahead of the judgment instant (a clock mismatch)
  // stops counting as fresh — the instant is stamped in the future, untrusted, so it is handled exactly like
  // the stale branch: status still "stale" (the page dims the block as stale), the rows still list (the stale
  // branch's way) and the note reads "Queue snapshot is timestamped in the future (clock mismatch)"; exactly
  // 5 minutes (judged by >) and one minute ahead still count as fresh.
  it("快照时刻在未来 2 小时判 stale、note 写时钟不一致、行照常列出；未来 5 分钟以内仍新鲜", () => {
    const root = tempDir();
    const tickets: QueueTicket[] = [
      { issue: "12", state: "running" },
      { issue: "14", state: "skipped", reason: { kind: "blockers", issues: ["#7"] } },
    ];
    seed(root, tickets, -2 * 3600_000);
    const future = queuePanel(root, NOW, undefined);
    expect(future.status).toBe("stale");
    expect(future.at).toBe(ago(-2 * 3600_000));
    expect(future.note).toBe("队列快照时刻在未来（时钟不一致）");
    // 行照常列出，running 计数照算。 / The rows still list, the running count computed the same way.
    expect(future.rows.map((r) => r.issue)).toEqual(["12", "14"]);
    expect(future.running).toBe(1);
    // 边界：恰好 5 分钟与未来 1 分钟都算新鲜。 / The boundary: exactly 5 minutes ahead and 1 minute ahead both stay fresh.
    seed(root, tickets, -5 * 60_000);
    expect(queuePanel(root, NOW, undefined).status).toBe("fresh");
    seed(root, tickets, -60_000);
    expect(queuePanel(root, NOW, undefined).status).toBe("fresh");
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

  // #1184：snapshot.ts 的兜底调度周期复用 queue-panel 导出的 FALLBACK_POLL_MS，不再自己写一遍
  // 20 * 60_000；queue-panel.ts 过期分支的注释写「2 个调度周期」。正则锁源码。
  // / #1184: snapshot.ts's fallback poll interval reuses queue-panel's exported FALLBACK_POLL_MS instead of
  // writing 20 * 60_000 again; queue-panel.ts's stale-branch comment reads "2 个调度周期". Locked by regex
  // on the sources.
  it("snapshot.ts 复用 FALLBACK_POLL_MS、queue-panel.ts 注释写「2 个调度周期」（锁源码）", () => {
    const snap = readFileSync(new URL("../src/console/snapshot.ts", import.meta.url), "utf8");
    expect(snap).toMatch(/import \{ FALLBACK_POLL_MS, queuePanel/);
    expect(snap).toMatch(/pollIntervalMs \?\? FALLBACK_POLL_MS/);
    expect(snap).not.toContain("20 * 60_000");
    const panel = readFileSync(new URL("../src/console/queue-panel.ts", import.meta.url), "utf8");
    expect(panel).toContain("2 个调度周期");
    expect(panel).not.toContain("≥ 40 分钟");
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
    // 过期的那份 note 是英文（快照一小时前，写「60 min ago」不带 ISO）。 / The stale one's note is English (the snapshot an hour old, reading "60 min ago" without the ISO).
    seed(root, [], 60 * 60_000);
    const stale = queuePanel(root, NOW, undefined);
    expect(stale.status).toBe("stale");
    expect(stale.note).toBe("Queue snapshot is stale (60 min ago)");
  });

  // #1184：快照时刻在未来的 note 也是英文。 / #1184: the future-instant note is English too.
  it("SANDPIPE_LANG=en：快照时刻在未来的 note 写时钟不一致（英文）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    seed(root, [], -2 * 3600_000);
    const future = queuePanel(root, NOW, undefined);
    expect(future.status).toBe("stale");
    expect(future.note).toBe("Queue snapshot is timestamped in the future (clock mismatch)");
  });

  it("SANDPIPE_LANG=en：遗留占用方的冲突行也是英文（#1161）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    seed(root, [{ issue: "15", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/b.ts" } }]);
    const rows = queuePanel(root, NOW, undefined, undefined, new Set(["12"])).rows;
    expect(rows[0]?.reason).toBe("the holder is a leftover delivery (controller restarted), waiting for the controller to wrap it up");
  });

  // #1182：ended 行文案（页面用，这里锁服务端注语）与四种 kind 的注语都是英文。 / #1182: the ended row's copy
  // (for the page; this locks the server-side note) and the note on all four kinds are English too.
  it("SANDPIPE_LANG=en：跳过原因的已结束注语也是英文（#1182）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "20", state: "skipped", reason: { kind: "blockers", issues: ["#12"] } },
      { issue: "21", state: "skipped", reason: { kind: "missingBlockers", issues: ["#13"] } },
      { issue: "22", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/a.ts" } },
      { issue: "23", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#12", target: "main" } },
      { issue: "24", state: "skipped", reason: { kind: "dependencyBranch", blocker: "#12", mergedOn: "main", target: "release" } },
    ]);
    const panel = queuePanel(root, NOW, undefined, undefined, undefined, ended("12", "13"));
    const byIssue = new Map(panel.rows.map((r) => [r.issue, r]));
    expect(byIssue.get("20")?.reason).toBe("waiting on #12 to close (that ticket has ended)");
    expect(byIssue.get("21")?.reason).toBe("blocker #13 doesn't exist or isn't accessible (that ticket has ended)");
    expect(byIssue.get("22")?.reason).toBe("it and #12 both change src/a.ts (that ticket has ended)");
    expect(byIssue.get("23")?.reason).toBe("couldn't tell where dependency #12 merged; leaving it this pass (that ticket has ended)");
    expect(byIssue.get("24")?.reason).toBe("dependency #12 merged into `main` while this ticket targets `release` (that ticket has ended)");
    // ended 行不算在跑。 / An ended row doesn't count as running.
    expect(panel.running).toBe(0);
  });

  // #1184 之二：可能已关闭的注语也是英文。 / #1184's part two: the possibly-closed note is English too.
  it("SANDPIPE_LANG=en：跳过原因的可能已关闭注语也是英文（#1184 之二）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "20", state: "skipped", reason: { kind: "blockers", issues: ["#12"] } },
      { issue: "22", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/a.ts" } },
    ]);
    const panel = queuePanel(root, NOW, undefined, undefined, undefined, undefined, undefined, { fetchedAt: ago(-60_000), issues: [] });
    const byIssue = new Map(panel.rows.map((r) => [r.issue, r]));
    expect(byIssue.get("20")?.reason).toBe("waiting on #12 to close (that issue may be closed)");
    expect(byIssue.get("22")?.reason).toBe("it and in-progress #12 both change src/a.ts (that issue may be closed)");
    // gone 行不算在跑。 / A gone row doesn't count as running.
    expect(byIssue.get("12")?.state).toBe("gone");
    expect(panel.running).toBe(0);
  });

  // #1216：文件冲突的三种占用方修饰英文读起来通顺——running 修饰在前，review / picked 括号，不再是「号, 修饰」
  // 的插入语（「it and #12, in progress both change …」别扭）；中文照旧。
  // / #1216: the fileConflict holder qualifiers read smoothly in English — running's qualifier first, review /
  // picked in parens, no more the "#12, qualifier" aside ("it and #12, in progress both change …" was awkward);
  // the zh copy stays.
  it("SANDPIPE_LANG=en：文件冲突跳过原因的三种占用方修饰读起来通顺（#1216）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    seed(root, [
      { issue: "30", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "running", file: "src/a.ts" } },
      { issue: "31", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "review", file: "src/a.ts" } },
      { issue: "32", state: "skipped", reason: { kind: "fileConflict", owner: "12", ownerKind: "picked", file: "src/c.ts" } },
    ]);
    const byIssue = new Map(queuePanel(root, NOW, undefined).rows.map((r) => [r.issue, r]));
    expect(byIssue.get("30")?.reason).toBe("it and in-progress #12 both change src/a.ts");
    expect(byIssue.get("31")?.reason).toBe("it and #12 (awaiting review) both change src/a.ts");
    expect(byIssue.get("32")?.reason).toBe("it and #12 (picked this pass) both change src/c.ts");
  });

  // #1196 之二：心跳在跑集合里的行照旧在跑（不判 gone）、引用它的英文原因不加注语。
  // / #1196's part two: a row in the heartbeat live set keeps running (never gone) and its referenced English
  // reason gains no note.
  it("SANDPIPE_LANG=en：心跳优先，在跑集合里的行不判 gone、引用原因不加可能已关闭注语（#1196 之二）", () => {
    setTermLanguage("en", {});
    const root = tempDir();
    seed(root, [
      { issue: "12", state: "running" },
      { issue: "20", state: "skipped", reason: { kind: "blockers", issues: ["#12"] } },
    ]);
    const panel = queuePanel(root, NOW, undefined, undefined, undefined, ended("12"), undefined, { fetchedAt: ago(-60_000), issues: [] }, new Set(["12"]));
    const byIssue = new Map(panel.rows.map((r) => [r.issue, r]));
    expect(byIssue.get("12")?.state).toBe("running");
    expect(byIssue.get("20")?.reason).toBe("waiting on #12 to close");
    expect(panel.running).toBe(1);
  });
});

describe("consolePage", () => {
  it("页面 HTML 含队列面板的骨架 id（queue、queue-body、queue-empty、queue-note、queue-at）", () => {
    const html = consolePage();
    expect(html).toContain('id="queue"');
    expect(html).toContain('id="queue-body"');
    expect(html).toContain('id="queue-empty"');
    expect(html).toContain('id="queue-note"');
    expect(html).toContain('id="queue-at"');
  });

  it("只有 fresh 且没有行才显示「没有候选议题」：缺失 / 损坏 / 过期快照不显示成空队列", () => {
    const html = consolePage();
    // 空状态的显示条件带上 status === "fresh"（fail-closed）。 / The empty state's condition includes status === "fresh" (fail-closed).
    expect(html).toMatch(/var fresh = !!q && q\.status === "fresh";/);
    expect(html).toContain('document.getElementById("queue-empty").hidden = !(fresh && rows.length === 0);');
    // 过期快照的行照常列在说明行下面。 / A stale snapshot's rows still list under the note.
    expect(html).toMatch(/q\.status === "stale"/);
  });

  // #1182：ended 状态的文案与降灰接线藏在页面里——stale 时总览队列块（表与行容器）和议题页队列卡加 q-dim、
  // fresh 不加；在跑数（服务端算好的 q.running）只在 fresh / stale 且是数字时显示。
  // / #1182: the ended state's copy and the dim wiring hide in the page — stale adds q-dim to the overview queue
  // block (the table and the row container) and the issue page's queue card, fresh doesn't; the running count (the
  // server-computed q.running) shows only when fresh / stale and actually a number.
  it("#1182：ended 文案、在跑数与 q-dim 降灰的接线（stale 降、fresh 不降）", () => {
    const html = consolePage();
    expect(html).toContain('id="q-ended"');
    expect(html).toContain('ended: label("q-ended")');
    expect(html).toContain('ended: { icon: "i-check", cls: "t-idle" }');
    expect(html).toContain('id="queue-running"');
    expect(html).toContain('id="q-run-count"');
    // 降灰只认 status === "stale"，表与行容器一起切。 / The dim keys on status === "stale" alone, toggling the table and the row container together.
    expect(html).toMatch(/var dim = !!q && q\.status === "stale";/);
    expect(html).toContain('document.getElementById("queue").classList.toggle("q-dim", dim);');
    expect(html).toContain('document.getElementById("queue-body").classList.toggle("q-dim", dim);');
    // 议题页队列卡同口径。 / The issue page's queue card follows the same rule.
    expect(html).toContain('qEl.className = qp && qp.status === "stale" ? "lease q-dim" : "lease";');
    // 在跑数只认数字、只在 fresh / stale 显示（none / corrupt 没有可信快照）。 / The running count only trusts a number and shows only when fresh / stale (none / corrupt has no trusted snapshot).
    expect(html).toMatch(/typeof q\.running === "number" && listed/);
  });

  // #1182 浏览器验收：议题页队列卡本来就是 .lease（--muted），只改文字色看不出降灰——stale 时整张卡换
  // --surface-2 底、链接也退到 --muted（加下划线仍认得出是链接），不靠 opacity（会把对比度压到 4.5:1 以下）；
  // 总览的在跑数一行带 card-empty，和标题、表格一样留 16px 左右内边距。
  // / #1182 browser check: the issue page's queue card is already .lease (--muted), so recoloring the text alone
  // shows no dimming — while stale the card takes a --surface-2 background and its links drop to --muted
  // (underlined so they still read as links), without opacity (which would push contrast below 4.5:1); the
  // overview's running-count line carries card-empty for the same 16px side padding as the head and table.
  it("#1182：议题页队列卡 stale 时看得出降灰，在跑数一行有卡片内边距", () => {
    const css = consoleStyle();
    expect(css).toContain("#issue-queue.q-dim { background:var(--surface-2); padding:4px 8px; border-radius:var(--r); }");
    expect(css).toContain(".q-dim a { color:var(--muted); text-decoration:underline; }");
    expect(css).not.toMatch(/\.q-dim[^{]*\{[^}]*opacity/);
    expect(consolePage()).toContain('<p class="lease card-empty" id="queue-running" hidden></p>');
  });

  it("#1182：q-ended 与在跑数文案按终端语言出", () => {
    setTermLanguage("zh", {});
    expect(consolePage()).toContain("已结束（快照未更新）");
    expect(consolePage()).toContain("在跑 {n}");
    setTermLanguage("en", {});
    expect(consolePage()).toContain("ended (snapshot not updated)");
    expect(consolePage()).toContain("{n} running");
  });

  // #1184 之二：gone 状态的文案与接线藏在页面里——隐藏 span、QUEUE_LABEL / QUEUE_STATE 查表项（idle 灰 +
  // 圆内问号），总览与议题页共用这两张表。中英文案按终端语言出。
  // / #1184's part two: the gone state's copy and wiring hide in the page — the hidden span and the QUEUE_LABEL /
  // QUEUE_STATE entries (idle gray + a question mark in a circle), shared by the overview and the issue page via
  // the same two tables. Copy follows the terminal language.
  it("#1184 之二：gone 文案、图标与查表接线（中英）", () => {
    const html = consolePage();
    expect(html).toContain('id="q-gone"');
    expect(html).toContain('gone: label("q-gone")');
    expect(html).toContain('gone: { icon: "i-unknown", cls: "t-idle" }');
    expect(html).toContain('id="i-unknown"');
    setTermLanguage("zh", {});
    expect(consolePage()).toContain("可能已关闭（不在已开议题列表里）");
    setTermLanguage("en", {});
    expect(consolePage()).toContain("possibly closed (not in the open issue list)");
  });

  // #1183：队列卡显示快照生成时刻——总览骨架加 #queue-at，renderQueue 在 q.at 有值时写「快照 + fmtShort 短
  // 格式」、完整 ISO 放 title、没值隐藏；议题页队列卡 #issue-queue 末尾拼同一行（textContent，不拼 innerHTML）；
  // 隐藏文案 q-at 中英两份。
  // / #1183: the queue card shows the snapshot's instant — the overview skeleton gains #queue-at, renderQueue
  // writes "Snapshot + fmtShort's short format" when q.at is set with the full ISO on the title and hides without;
  // the issue page's queue card appends the same line at the end (textContent, never spliced innerHTML); the q-at
  // hidden copy in both languages.
  it("#1183：快照生成时刻的骨架与接线（总览 #queue-at、议题页同行、q-at 文案、fmtShort + title）", () => {
    const html = consolePage();
    expect(html).toContain('id="queue-at"');
    expect(html).toContain('<span id="q-at" hidden>');
    // 生成时刻走 fmtShort、完整 ISO 放 title（总览与议题页两处都接）。 / The instant rides fmtShort with the full ISO on the title (wired on both the overview and the issue page).
    expect(html).toMatch(/label\("q-at"\) \+ " " \+ fmtShort\(q\.at, Date\.now\(\)\)/);
    expect(html).toMatch(/label\("q-at"\) \+ " " \+ fmtShort\(qp\.at, Date\.now\(\)\)/);
    expect(html).toMatch(/setAttribute\("title", q\.at\)/);
    expect(html).toMatch(/setAttribute\("title", qp\.at\)/);
    setTermLanguage("zh", {});
    expect(consolePage()).toContain("<span id=\"q-at\" hidden>快照</span>");
    setTermLanguage("en", {});
    expect(consolePage()).toContain('<span id="q-at" hidden>Snapshot</span>');
  });

  // #1184：议题页队列卡在快照 stale 且带 note 时画服务端的说明行（「已过期（N 分钟前）」或时钟不一致，
  // 和总览同一份文案）——textContent、不拼 HTML，样式沿用总览说明行的琥珀（t-warn），画在快照生成时刻
  // 那一行之前；页面只画不判时钟（ADR 0020）。
  // / #1184: the issue page's queue card draws the server's note line while the snapshot is stale with one
  // ("N min ago" or the clock mismatch, the same copy as the overview) — textContent, never spliced HTML,
  // styled amber like the overview's note line (t-warn), placed before the snapshot-instant line; the page
  // draws only and never judges clocks (ADR 0020).
  it("#1184：议题页队列卡画服务端的 stale 说明行（textContent + t-warn、在生成时刻之前）", () => {
    const html = consolePage();
    expect(html).toMatch(/qp && qp\.status === "stale" && qp\.note/);
    expect(html).toMatch(/qNote\.className = "t-warn";/);
    expect(html).toMatch(/qNote\.textContent = qp\.note;/);
    expect(html).not.toMatch(/qNote\.innerHTML/);
    // 说明行接线在生成时刻那一行之前（总览口径：note 在前、快照时刻在后）。 / The note wiring precedes the snapshot-instant line (overview order: note first, instant after).
    const noteAt = html.indexOf('qp && qp.status === "stale" && qp.note');
    const atLine = html.indexOf("if (qp && qp.at)");
    expect(noteAt).toBeGreaterThan(-1);
    expect(atLine).toBeGreaterThan(-1);
    expect(noteAt).toBeLessThan(atLine);
  });
});

// #1241：队列快照的两个显示问题——「没开工的原因」在「在跑」「已调度」这类没有原因也没有链接的行上是空白、
// 状态格「已结束（快照未更新）」折成两行。renderQueue 真跑：原因格空行写「—」，状态格固定带 st 类
//（td.st 的 nowrap 已在样式表里，#1216）；带原因 / 链接的行照旧画，不受影响。
// / #1241, two display problems in the queue snapshot — "why not started" sat blank on running / scheduled
// rows with neither a reason nor links, and the state cell "ended (snapshot not updated)" folded onto two
// lines. renderQueue really runs: reason-less rows read "—" and the state cell always takes the st class
// (td.st's nowrap is already in the stylesheet, #1216); rows with a reason / links draw as before, untouched.
describe("renderQueue 的原因格与状态格（#1241）", () => {
  const page = consolePage();
  const lift = (name: string) => {
    const at = page.indexOf(`function ${name}(`);
    expect(at, name).toBeGreaterThan(0);
    return page.slice(at, page.indexOf("\n}\n", at) + 3);
  };
  class FakeEl {
    kids: FakeEl[] = [];
    #text = "";
    className = "";
    hidden = false;
    href = "";
    target = "";
    rel = "";
    // classList 只记 toggle 用的布尔（renderQueue 切 q-dim），断言不碰它。 / classList only tracks the toggle
    // boolean (renderQueue switches q-dim); the assertions never touch it.
    classList = { add(): void {}, remove(): void {}, toggle(): void {} };
    get textContent(): string {
      return this.#text;
    }
    set textContent(v: string) {
      this.kids = [];
      this.#text = v;
    }
    appendChild(c: FakeEl): void {
      this.kids.push(c);
    }
    setAttribute(): void {}
    addEventListener(): void {}
  }
  const els = new Map<string, FakeEl>();
  const doc = {
    getElementById: (id: string): FakeEl => {
      let e = els.get(id);
      if (!e) {
        e = new FakeEl();
        els.set(id, e);
      }
      return e;
    },
    createElement: (): FakeEl => new FakeEl(),
    createTextNode: (t: string): FakeEl => {
      const n = new FakeEl();
      n.textContent = t;
      return n;
    },
  };
  const QUEUE_LABEL = { scheduled: "已调度", running: "在跑", ended: "已结束（快照未更新）", gone: "可能已关闭", skipped: "跳过" };
  const api = new Function(
    "document", "label", "QUEUE_LABEL", "LBL_UNKNOWN", "fmtShort",
    lift("lblOf") + "\n" + lift("isIssueNum") + "\n" + lift("focusRow") + "\n" + lift("safeUrl") + "\n" +
      lift("pad2") + "\n" + lift("fmtT") + "\n" + lift("fmtShort") + "\n" + lift("renderQueue") +
      "\nreturn renderQueue;",
  )(
    doc,
    (id: string) => ({ "q-run-count": "在跑 {n}", "q-at": "快照" })[id] ?? "",
    QUEUE_LABEL,
    "未知",
    (t: string, now: number): string => String(t),
  ) as (snap: { queue: Record<string, unknown> }) => void;
  const body = (): FakeEl => doc.getElementById("queue-body");

  it("状态格固定带 st 类（不折行），没有原因也没有链接的行原因格写「—」", () => {
    api({ queue: { status: "fresh", at: "2026-12-23T08:00:00.000Z", running: 1, note: null, rows: [
      { issue: 12, href: null, state: "running", reason: "", links: [], title: null, kind: null },
      { issue: 30, href: null, state: "ended", reason: "", links: [], title: null, kind: null },
      { issue: 40, href: null, state: "scheduled", reason: "", links: [], title: null, kind: null },
    ] } });
    const rows = body().kids;
    expect(rows).toHaveLength(3);
    // 状态格：固定 st（样式表 td.st 的 nowrap 生效，「已结束（快照未更新）」不再折行）、文字照 QUEUE_LABEL。
    // / The state cell: fixed st (the stylesheet's td.st nowrap applies, "ended (snapshot not updated)" stops
    // folding) with the text straight from QUEUE_LABEL.
    expect(rows[0].kids[1].className).toBe("st");
    expect(rows[0].kids[1].textContent).toBe("在跑");
    expect(rows[1].kids[1].className).toBe("st");
    expect(rows[1].kids[1].textContent).toBe("已结束（快照未更新）");
    expect(rows[2].kids[1].className).toBe("st");
    expect(rows[2].kids[1].textContent).toBe("已调度");
    // 原因格：在跑 / 已结束 / 已调度没有原因也没有链接，写「—」不空白。 / The reason cell: running / ended /
    // scheduled carry neither a reason nor links, reading "—" instead of blank.
    expect(rows[0].kids[2].textContent).toBe("—");
    expect(rows[1].kids[2].textContent).toBe("—");
    expect(rows[2].kids[2].textContent).toBe("—");
  });

  it("带原因或链接的行照旧画，不写「—」", () => {
    api({ queue: { status: "fresh", at: "2026-12-23T08:00:00.000Z", running: 0, note: null, rows: [
      { issue: 20, href: "https://example.com/20", state: "skipped", reason: "waiting on #12 to close", links: [{ text: "#12", href: "https://example.com/12" }], title: null, kind: null },
    ] } });
    const row = body().kids[0];
    const why = row.kids[2];
    expect(why.textContent).not.toBe("—");
    expect(why.kids.length).toBeGreaterThan(0);
    // 原因文本 + 议题号链接都在。 / Both the reason text and the issue-number link are there.
    expect(why.kids.map((k) => k.textContent).join("")).toContain("waiting on #12 to close");
    expect(why.kids.some((k) => k.href === "https://example.com/12")).toBe(true);
  });

  it("认不出的状态照旧走「未知」兜底，原因格空行仍写「—」", () => {
    api({ queue: { status: "fresh", at: "2026-12-23T08:00:00.000Z", running: 0, note: null, rows: [
      { issue: 50, href: null, state: "wat", reason: "", links: [], title: null, kind: null },
    ] } });
    const row = body().kids[0];
    expect(row.kids[1].textContent).toBe("未知");
    expect(row.kids[2].textContent).toBe("—");
  });
});
