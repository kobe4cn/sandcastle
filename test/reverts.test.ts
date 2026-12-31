// 回滚记录（#1319，工厂总览二）的测试：parseReverts 认四种 revert 格式（大小写不敏感、re-revert 忽略、
// squash 后缀不误取、多次 revert 留最早、正文截 8 KB）、revertRate 的时间窗与边界、readReverts /
// writeRevertsFile 的缺失坏文件兜底、scanReverts 在真 git 仓库里的扫描 / 跳过 / 失败保留旧文件。
// Revert-record tests (#1319, factory-overview part 2): parseReverts recognizes the four revert formats
// (case-insensitive, re-reverts ignored, squash suffix not mistaken, earliest revert kept per PR, bodies
// truncated to 8 KB), revertRate's time window and boundaries, readReverts / writeRevertsFile's missing-and-
// broken-file fallbacks, and scanReverts's scan / skip / keep-old-file-on-failure in a real git repo.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { MergeRecord } from "../src/metrics.ts";
import { parseReverts, readReverts, REVERTS_FILE, revertCounts, revertRate, scanReverts, writeRevertsFile, type RevertRecord } from "../src/reverts.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-reverts-"));
  dirs.push(d);
  return d;
};

/** 一段 git log（`--format=%H%x00%cI%x00%B%x1e` 的一条提交）。 / One git-log chunk (one commit of `--format=%H%x00%cI%x00%B%x1e`). */
const entry = (sha: string, at: string, body: string): string => `${sha}\0${at}\0${body}\x1e`;
/** 整段日志：各条直接相接（每条自带结尾分隔符）。 / A whole log: chunks joined directly (each ends with its own separator). */
const log = (...entries: string[]): string => entries.join("");
/** 40 位十六进制 sha：序号转十六进制补零。 / A 40-hex sha: the ordinal in hex, zero-padded. */
const sha = (n: number): string => n.toString(16).padStart(40, "0");
const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-02T10:00:00.000Z";
const T3 = "2026-12-03T10:00:00.000Z";
/** 一条控制器合并记录。 / One controller merge record. */
const merge = (pr: string, at: string): MergeRecord => ({ issue: "1", pr, at });
const prs = (list: RevertRecord[]): string[] => list.map((r) => r.pr);

describe("parseReverts", () => {
  it("标题 Revert \"<原标题> (#123)\"：取引号里的 123", () => {
    const list = parseReverts(entry(sha(1), T1, 'Revert "加购物车 (#123)"\n\n说明'));
    expect(prs(list)).toEqual(["123"]);
    expect(list[0]).toEqual({ pr: "123", at: T1, sha: sha(1) });
  });

  it("带 squash 后缀 Revert \"foo (#123)\" (#456)：取引号里的 123，不取后缀 456", () => {
    expect(prs(parseReverts(entry(sha(1), T1, 'Revert "foo (#123)" (#456)\n\n说明')))).toEqual(["123"]);
  });

  it("标题 Revert #123", () => {
    expect(prs(parseReverts(entry(sha(1), T1, "Revert #123\n\n说明")))).toEqual(["123"]);
  });

  it("正文 Reverts owner/repo#123（owner/repo 可省）", () => {
    expect(prs(parseReverts(entry(sha(1), T1, "Revert \"foo\"\n\nReverts acme/shop#123")))).toEqual(["123"]);
    expect(prs(parseReverts(entry(sha(2), T1, "Revert \"foo\"\n\nReverts #124")))).toEqual(["124"]);
  });

  it("正文 This reverts commit <sha>：映射来自另一条提交标题的 (#n)", () => {
    const list = parseReverts(
      log(
        entry(sha(1), T1, "修复登录 (#123)\n\n详情"),
        entry(sha(2), T2, `Revert "修复登录 (#123)"\n\nThis reverts commit ${sha(1)}.`),
      ),
    );
    expect(list).toEqual([{ pr: "123", at: T2, sha: sha(2) }]);
  });

  it("正文 This reverts commit <sha>：映射也认 Merge pull request #n", () => {
    const list = parseReverts(
      log(
        entry(sha(1), T1, "Merge pull request #77 from acme/feature\n\n描述"),
        entry(sha(2), T2, `Revert "Merge pull request #77 from acme/feature"\n\nThis reverts commit ${sha(1)}.`),
      ),
    );
    expect(prs(list)).toEqual(["77"]);
  });

  it("This reverts commit 指到的 sha 不在日志里：跳过，不猜", () => {
    const list = parseReverts(entry(sha(2), T2, `Revert "foo"\n\nThis reverts commit ${sha(99)}.`));
    expect(list).toEqual([]);
  });

  it("sha→PR 映射：标题结尾 (#n) 优先于正文里的 Merge pull request", () => {
    const list = parseReverts(
      log(
        entry(sha(1), T1, "foo (#10)\n\nMerge pull request #20 was mentioned here"),
        entry(sha(2), T2, `Revert "foo (#10)"\n\nThis reverts commit ${sha(1)}.`),
      ),
    );
    expect(prs(list)).toEqual(["10"]);
  });

  it("大小写不敏感", () => {
    const list = parseReverts(
      log(
        entry(sha(1), T1, 'revert "foo (#11)"'),
        entry(sha(2), T1, "REVERT #12"),
        entry(sha(3), T1, 'Revert "foo"\n\nreverts acme/shop#13'),
        entry(sha(4), T1, "foo (#14)"),
        entry(sha(5), T1, `Revert "foo"\n\nthis reverts commit ${sha(4)}`),
      ),
    );
    expect(prs(list)).toEqual(["11", "12", "13", "14"]);
  });

  it("revert 的 revert（标题以 Revert \"Revert 开头）忽略", () => {
    const list = parseReverts(entry(sha(1), T1, 'Revert "Revert "foo (#123)" (#456)" (#789)'));
    expect(list).toEqual([]);
  });

  it("普通提交不产生记录（但喂 sha→PR 映射）", () => {
    expect(parseReverts(entry(sha(1), T1, "foo (#123)\n\n说明"))).toEqual([]);
  });

  it("同一 PR 多次 revert 只留最早一条", () => {
    const list = parseReverts(
      log(
        entry(sha(1), T2, 'Revert "foo (#9)"'),
        entry(sha(2), T1, 'Revert "foo (#9)"'),
      ),
    );
    expect(list).toEqual([{ pr: "9", at: T1, sha: sha(2) }]);
  });

  it("输出按 revert 时间升序（并列保持日志原序）", () => {
    const list = parseReverts(
      log(
        entry(sha(1), T2, 'Revert "foo (#9)"'),
        entry(sha(2), T1, "Revert #8"),
        entry(sha(3), T3, 'Revert "baz (#10)"'),
      ),
    );
    expect(list.map((r) => r.pr)).toEqual(["8", "9", "10"]);
    expect(list.map((r) => r.at)).toEqual([T1, T2, T3]);
  });

  it("PR 号最多 7 位：8 位不认", () => {
    expect(parseReverts(entry(sha(1), T1, "Revert #12345678"))).toEqual([]);
  });

  it("正文截到 8 KB：标记在 8 KB 之外不认", () => {
    const log = entry(sha(1), T1, "foo (#5)") + entry(sha(2), T2, `x`.repeat(8193) + `\nthis reverts commit ${sha(1)}`);
    expect(parseReverts(log)).toEqual([]);
  });

  it("正文截到 8 KB：标记在 8 KB 之内照认", () => {
    const log = entry(sha(1), T1, "foo (#5)") + entry(sha(2), T2, `x`.repeat(100) + `\nthis reverts commit ${sha(1)}`);
    expect(prs(parseReverts(log))).toEqual(["5"]);
  });

  it("sha / 时间不合法的提交整段跳过，不抛", () => {
    const bad = ["zzzz\0" + T1 + "\0Revert #1\x1e", sha(1) + "\0" + T1, sha(2) + "\0not-a-time\0Revert #2\x1e", ""].join("");
    expect(parseReverts(bad)).toEqual([]);
    expect(parseReverts("")).toEqual([]);
  });
});

describe("revertRate", () => {
  const R = (pr: string, at: string): RevertRecord => ({ pr, at, sha: sha(1) });
  const START = Date.parse("2026-12-02T00:00:00.000Z");
  const NOW = Date.parse("2026-12-03T00:00:00.000Z");
  /** 窗内两个合并时刻与一个 revert 时刻；窗前一个时刻。 / Two in-window merge instants, one revert instant, and one before the window. */
  const M1 = "2026-12-02T10:00:00.000Z";
  const M2 = "2026-12-02T12:00:00.000Z";
  const RV = "2026-12-02T14:00:00.000Z";
  const BEFORE = "2026-12-01T00:00:00.000Z";

  it("窗内零合并返回 null；有合并无 revert 是 0 不是 null", () => {
    expect(revertRate([], [R("1", RV)], START, NOW)).toBeNull();
    expect(revertRate([merge("1", M1)], [], START, NOW)).toBe(0);
  });

  it("两个合并一个被 revert：0.5", () => {
    expect(revertRate([merge("10", M1), merge("11", M2)], [R("10", RV)], START, NOW)).toBe(0.5);
  });

  it("窗口边界：恰好 start 和恰好 now 都算，早 1 毫秒晚 1 毫秒不算", () => {
    const merges = [merge("1", new Date(START).toISOString()), merge("2", new Date(NOW).toISOString()), merge("3", new Date(START - 1).toISOString()), merge("4", new Date(NOW + 1).toISOString())];
    // 只有 1、2 进窗；都不在 reverts 里 → 0 而不是 null。
    // Only 1 and 2 are inside the window; none is in the reverts → 0 rather than null.
    expect(revertRate(merges, [], START, NOW)).toBe(0);
    expect(revertRate(merges, [R("3", RV), R("4", RV)], START, NOW)).toBe(0);
  });

  it("revert 早于合并不算，恰好等于合并时刻算（「不早于」含等于）", () => {
    const merges = [merge("1", M1), merge("2", M1)];
    const reverts = [R("1", BEFORE), R("2", M1)];
    expect(revertRate(merges, reverts, START, NOW)).toBe(0.5);
  });

  it("合并后在窗外发生的 revert 照算（规格只要求不早于合并）", () => {
    expect(revertRate([merge("1", M1)], [R("1", new Date(NOW + 1000).toISOString())], START, NOW)).toBe(1);
  });

  it("PR 号比较前去掉 #", () => {
    expect(revertRate([merge("#10", M1)], [R("10", RV)], START, NOW)).toBe(1);
    expect(revertRate([merge("10", M1)], [R("#10", RV)], START, NOW)).toBe(1);
  });

  it("时间解析不了的合并不进分母（全解析不了回 null）", () => {
    expect(revertRate([merge("1", "garbage")], [R("1", RV)], START, NOW)).toBeNull();
    expect(revertRate([merge("1", "garbage"), merge("2", M1)], [R("2", RV)], START, NOW)).toBe(1);
  });

  it("revert 的时间解析不了的不算", () => {
    expect(revertRate([merge("1", M1)], [R("1", "garbage")], START, NOW)).toBe(0);
  });
});

describe("revertCounts（工厂总览四 #1321 的分子分母导出）", () => {
  const R = (pr: string, at: string): RevertRecord => ({ pr, at, sha: sha(1) });
  const START = Date.parse("2026-12-02T00:00:00.000Z");
  const NOW = Date.parse("2026-12-03T00:00:00.000Z");
  const M1 = "2026-12-02T10:00:00.000Z";
  const M2 = "2026-12-02T12:00:00.000Z";
  const RV = "2026-12-02T14:00:00.000Z";

  it("与 revertRate 同输入的分子分母：两个合并一个被 revert 是 { merged: 2, reverted: 1 }，零合并 { merged: 0, reverted: 0 }", () => {
    expect(revertCounts([merge("10", M1), merge("11", M2)], [R("10", RV)], START, NOW)).toEqual({ merged: 2, reverted: 1 });
    expect(revertCounts([], [R("10", RV)], START, NOW)).toEqual({ merged: 0, reverted: 0 });
  });

  it("口径与 revertRate 一致：窗外合并不进分母、revert 早于合并不进分子、PR 号 # 归一", () => {
    expect(revertCounts([merge("10", M1), merge("12", new Date(START - 1).toISOString())], [R("10", RV)], START, NOW)).toEqual({ merged: 1, reverted: 1 });
    expect(revertCounts([merge("10", M1)], [R("10", new Date(Date.parse(M1) - 1).toISOString())], START, NOW)).toEqual({ merged: 1, reverted: 0 });
    expect(revertCounts([merge("#10", M1)], [R("10", RV)], START, NOW)).toEqual({ merged: 1, reverted: 1 });
  });

  it("revertRate 复用它：有合并时等于 reverted / merged，零合并回 null", () => {
    const merges = [merge("10", M1), merge("11", M2)];
    const reverts = [R("10", RV)];
    expect(revertRate(merges, reverts, START, NOW)).toBe(revertCounts(merges, reverts, START, NOW).reverted / revertCounts(merges, reverts, START, NOW).merged);
  });
});

describe("readReverts / writeRevertsFile", () => {
  const REC: RevertRecord = { pr: "9", at: T1, sha: sha(9) };

  it("写读往返，原子写不留 .tmp，重写顶掉旧份", () => {
    const root = tempDir();
    writeRevertsFile(root, [REC]);
    expect(readReverts(root)).toEqual([REC]);
    expect(readdirSync(root).filter((f) => f.includes(".tmp"))).toEqual([]);
    writeRevertsFile(root, []);
    expect(readReverts(root)).toEqual([]);
  });

  it("缺文件回空数组", () => {
    expect(readReverts(tempDir())).toEqual([]);
  });

  it("坏 JSON / 非数组 / 项字段不对都按「没有」或跳过", () => {
    const root = tempDir();
    const file = join(root, REVERTS_FILE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{ 坏的 JSON", "utf8");
    expect(readReverts(root)).toEqual([]);
    writeFileSync(file, '{"pr":"9"}', "utf8");
    expect(readReverts(root)).toEqual([]);
    writeFileSync(
      file,
      JSON.stringify([REC, "字符串项", { pr: 9, at: T1, sha: sha(9) }, { pr: "9", at: T1 }, { pr: "abc", at: T1, sha: sha(9) }, { pr: "8", at: T2, sha: sha(8) }]),
      "utf8",
    );
    expect(readReverts(root)).toEqual([REC, { pr: "8", at: T2, sha: sha(8) }]);
  });

  it("maxBytes：文件超上限回空数组，没超照读", () => {
    const root = tempDir();
    writeRevertsFile(root, [REC]);
    expect(readReverts(root, 1)).toEqual([]);
    expect(readReverts(root, 1024)).toEqual([REC]);
  });
});

describe("scanReverts", () => {
  /** 建一个带一条合并和一条 revert 的真 git 仓库；提交时刻显式指定（git 的时间只有秒粒度，不指定时并列会按日志序排）。 / Build a real git repo with one merge and one revert; commit times are set explicitly (git's times have 1s granularity, unset ones tie and keep log order). */
  const gitRepo = (): string => {
    const root = tempDir();
    const env = (iso: string): NodeJS.ProcessEnv => ({ ...process.env, GIT_COMMITTER_DATE: iso, GIT_AUTHOR_DATE: iso });
    const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "加购物车 (#123)"], { stdio: "ignore", env: env("2026-12-01T10:00:00Z") });
    execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", 'Revert "加购物车 (#123)"'], { stdio: "ignore", env: env("2026-12-01T11:00:00Z") });
    return root;
  };

  it("扫一轮写 reverts.json；头没变跳过不重写；新提交后重扫", () => {
    const root = gitRepo();
    const first = scanReverts(root, "main", undefined);
    if (!first.ok) throw new Error(first.out);
    expect(first.skipped).toBe(false);
    expect(first.head).toBe(execFileSync("git", ["-C", root, "rev-parse", "main"], { encoding: "utf8" }).trim());
    expect(readReverts(root).map((r) => r.pr)).toEqual(["123"]);
    // 头相同：跳过，文件不被顶掉（塞垃圾验证）。 / Same head: skipped, the file survives (verified by planting junk).
    writeFileSync(join(root, REVERTS_FILE), "kept", "utf8");
    const again = scanReverts(root, "main", first.head);
    if (!again.ok) throw new Error(again.out);
    expect(again.skipped).toBe(true);
    expect(readFileSync(join(root, REVERTS_FILE), "utf8")).toBe("kept");
    // 新提交（更晚的提交时刻）：重扫，两条记录按时间升序。 / A new commit (a later time): rescan, two records in time order.
    execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "Revert #124"], { stdio: "ignore", env: { ...process.env, GIT_COMMITTER_DATE: "2026-12-02T10:00:00Z", GIT_AUTHOR_DATE: "2026-12-02T10:00:00Z" } });
    const third = scanReverts(root, "main", first.head);
    if (!third.ok) throw new Error(third.out);
    expect(third.skipped).toBe(false);
    expect(readReverts(root).map((r) => r.pr)).toEqual(["123", "124"]);
  });

  // #1400：shell.ts 默认的输出上限只有 1 MiB，提交正文很长的仓库每轮扫描都 ENOBUFS、回滚记录停在旧数。
  // #1400: shell.ts's default output cap is 1 MiB; in a repo with very long commit bodies every scan hit ENOBUFS and the revert records stayed stale.
  it("提交正文合计超过 1 MiB（shell.ts 默认的输出上限）也扫得出来，认出最新的 revert", () => {
    const root = gitRepo();
    // 三条各约 400 KB 的提交：正文写进文件、`-F` 提交（不放命令行参数），提交时刻用当前时间（落在 100 天扫描窗内）。
    // Three commits of about 400 KB each: the body goes through a file with `-F` (not a command-line argument), committed at the current time (inside the 100-day scan window).
    const bodyFile = join(tempDir(), "body.txt");
    for (let n = 1; n <= 3; n++) {
      writeFileSync(bodyFile, `长提交 ${n}\n\n${`${"x".repeat(99)}\n`.repeat(4100)}`, "utf8");
      execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-F", bodyFile], { stdio: "ignore" });
    }
    execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", 'Revert "下线购物车 (#456)"'], { stdio: "ignore" });
    // 夹具前提：这段 git log 不设上限读出来确实超过 1 MiB（不够大就测不到上限）。
    // Fixture precondition: read without a cap, this git log really is over 1 MiB (any smaller and the cap wouldn't be exercised).
    const raw = execFileSync("git", ["-C", root, "log", "main", "--format=%H%x00%cI%x00%B%x1e"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    expect(Buffer.byteLength(raw)).toBeGreaterThan(1024 * 1024);
    const scan = scanReverts(root, "main", undefined);
    expect(scan).toEqual({ ok: true, head: execFileSync("git", ["-C", root, "rev-parse", "main"], { encoding: "utf8" }).trim(), skipped: false });
    expect(readReverts(root).map((r) => r.pr)).toContain("456");
  }, 30_000);

  it("git 失败回 ok:false、保留旧文件", () => {
    const root = gitRepo();
    const first = scanReverts(root, "main", undefined);
    if (!first.ok) throw new Error(first.out);
    const before = readFileSync(join(root, REVERTS_FILE), "utf8");
    const bad = scanReverts(root, "origin/nope", first.head);
    expect(bad.ok).toBe(false);
    expect(readFileSync(join(root, REVERTS_FILE), "utf8")).toBe(before);
  });
});
