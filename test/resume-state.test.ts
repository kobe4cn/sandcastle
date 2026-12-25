// 评审通过的状态落盘（#49）：评论往返、取最后一条、坏评论、恢复判定。
// Persisting the passed review (#49): comment round trip, last one wins, broken comments, the resume decision.
// hostHead（#536）：标记与恢复比较读宿主机 worktree 的 HEAD，用真 git 和临时仓库覆盖。
// hostHead (#536): the marker and the resume comparison read the host worktree's HEAD, covered with real git and a temp repo.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { hostHead, parseReviewed, REVIEWED_MARK_PREFIX, resumeDecision, reviewedComment } from "../src/resume-state.ts";

const zh = messages("zh");
const en = messages("en");
const data = { summary: "看过了，<b>没问题</b>\n第二行 --> 也没事", revisions: ["改一下 A", "再改 B"], browserTag: "changed", browserVerdict: "- ✅ 列表：<b>三行</b> --> 正常\n- ❌ 删除：报错" };

describe("resume-state", () => {
  it.each([zh, en])("reviewedComment → parseReviewed 往返一致，首行是带 sha 的标记", (m) => {
    const body = reviewedComment("abc123", data, m);
    expect(body.split("\n")[0]).toBe(`${REVIEWED_MARK_PREFIX}abc123 -->`);
    expect(parseReviewed([body])).toEqual({ sha: "abc123", ...data });
  });

  it("browserTag 没有时往返也是 undefined", () => {
    const body = reviewedComment("abc", { summary: "s", revisions: [], browserTag: undefined, browserVerdict: undefined }, zh);
    expect(parseReviewed([body])).toEqual({ sha: "abc", summary: "s", revisions: [], browserTag: undefined, browserVerdict: undefined });
  });

  it("旧评论没有 browserVerdict 字段：照常解析，browserVerdict 为 undefined（门槛按缺失挡）", () => {
    const old = `${REVIEWED_MARK_PREFIX}abc -->\n说明\n\n<!-- sandcastle:reviewed-data {"summary":"s","revisions":[],"browserTag":"done"} -->`;
    expect(parseReviewed([old])).toEqual({ sha: "abc", summary: "s", revisions: [], browserTag: "done", browserVerdict: undefined });
  });

  it("browserVerdict 不是字符串：解析失败", () => {
    const bad = `${REVIEWED_MARK_PREFIX}abc -->\n<!-- sandcastle:reviewed-data {"summary":"s","revisions":[],"browserTag":null,"browserVerdict":1} -->`;
    expect(parseReviewed([bad])).toBeNull();
  });

  it("验收说明随标记往返（重试删了 worktree 后恢复要用）；旧评论没有 notes 时为 undefined", () => {
    const notes = "## 验收说明\n- 打开 <b>列表</b> --> 看到三行";
    expect(parseReviewed([reviewedComment("abc", { ...data, notes }, zh)])).toEqual({ sha: "abc", ...data, notes });
    expect(parseReviewed([reviewedComment("abc", data, zh)])?.notes).toBeUndefined();
  });

  it("verify 的最终结论随标记往返（true / false）；旧评论没有 verifyPassed 字段时为 undefined（页面议题按没通过挡，fail-closed）", () => {
    expect(parseReviewed([reviewedComment("abc", { ...data, verifyPassed: false }, zh)])?.verifyPassed).toBe(false);
    expect(parseReviewed([reviewedComment("abc", { ...data, verifyPassed: true }, zh)])?.verifyPassed).toBe(true);
    const old = `${REVIEWED_MARK_PREFIX}abc -->\n说明\n\n<!-- sandcastle:reviewed-data {"summary":"s","revisions":[],"browserTag":null,"browserVerdict":null} -->`;
    expect(parseReviewed([old])?.verifyPassed).toBeUndefined();
  });

  it("verifyPassed 不是布尔：解析失败", () => {
    const bad = `${REVIEWED_MARK_PREFIX}abc -->\n<!-- sandcastle:reviewed-data {"summary":"s","revisions":[],"browserTag":null,"browserVerdict":null,"verifyPassed":1} -->`;
    expect(parseReviewed([bad])).toBeNull();
  });

  it("notes 不是字符串：解析失败", () => {
    const bad = `${REVIEWED_MARK_PREFIX}abc -->\n<!-- sandcastle:reviewed-data {"summary":"s","revisions":[],"browserTag":null,"notes":1} -->`;
    expect(parseReviewed([bad])).toBeNull();
  });

  it("有多条评论时取最后一条带标记的", () => {
    const first = reviewedComment("old", { ...data, summary: "旧" }, zh);
    const second = reviewedComment("new", { ...data, summary: "新" }, zh);
    expect(parseReviewed([first, "别的评论", second, "之后的普通评论"])).toMatchObject({ sha: "new", summary: "新" });
  });

  it("没有标记评论、或最后一条解析失败时返回 null", () => {
    expect(parseReviewed([])).toBeNull();
    expect(parseReviewed(["普通评论"])).toBeNull();
    const good = reviewedComment("abc", data, zh);
    expect(parseReviewed([good, `${REVIEWED_MARK_PREFIX}def -->\n没有 JSON`])).toBeNull();
    expect(parseReviewed([`${REVIEWED_MARK_PREFIX}def -->\n<!-- sandcastle:reviewed-data {坏的 -->`])).toBeNull();
    expect(parseReviewed([`${REVIEWED_MARK_PREFIX}def -->\n<!-- sandcastle:reviewed-data {"summary":1} -->`])).toBeNull();
  });

  it("resumeDecision：sha 一致 resume，不一致 stale，没有状态 none", () => {
    const state = parseReviewed([reviewedComment("abc", data, zh)]);
    expect(resumeDecision(state, "abc")).toBe("resume");
    expect(resumeDecision(state, "def")).toBe("stale");
    expect(resumeDecision(null, "abc")).toBe("none");
  });
});

// 隔离型沙箱（ECS / Daytona，#536）：提交经上游 syncOut 用 format-patch + git am 重放回宿主机，沙箱里的 SHA
// 和推到 PR 的对不上；评审标记与恢复比较必须用宿主机侧的 SHA。假沙箱让「沙箱 HEAD ≠ 宿主机 HEAD」。
// Isolated sandboxes (ECS / Daytona, #536): commits are replayed to the host by the upstream syncOut via
// format-patch + git am, so the sandbox SHAs don't match the PR's; the review marker and the resume comparison
// must use the host-side sha. The fake sandbox makes "sandbox HEAD ≠ host HEAD".
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

describe("hostHead", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "resume-state-"));
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "a");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "a");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("返回宿主机 worktree 的 HEAD，不是沙箱 exec 读到的 SHA（验收标准 1）", async () => {
    const sandbox = { worktreePath: dir, exec: async (_command: string) => ({ stdout: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n", exitCode: 0 }) };
    expect(hostHead(sandbox.worktreePath)).toBe(git(dir, "rev-parse", "HEAD"));
    expect(hostHead(dir)).not.toBe((await sandbox.exec("git rev-parse HEAD")).stdout.trim());
  });

  it("标记与恢复比较同用 hostHead 时分支没变就命中 resume（验收标准 2）", () => {
    const state = parseReviewed([reviewedComment(hostHead(dir), data, zh)]);
    expect(resumeDecision(state, hostHead(dir))).toBe("resume");
    // 标记里存的要是沙箱 SHA（旧 bug），恢复就永远 stale。
    // A marker holding the sandbox sha (the old bug) never resumes.
    expect(resumeDecision(parseReviewed([reviewedComment("deadbeef", data, zh)]), hostHead(dir))).toBe("stale");
  });

  it("路径不存在或不是 git 仓库时返回空串（空串时不清标记）", () => {
    expect(hostHead(join(dir, "nope"))).toBe("");
    const plain = mkdtempSync(join(tmpdir(), "resume-state-plain-"));
    try {
      expect(hostHead(plain)).toBe("");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
