// 教训沉淀（#1328，父议题 #1311）的测试：归类键（门槛取失败步骤、验证 / 评审取规范化文本前 60 个码点）、
// mergeCandidates 的同类合并 / 不同类不合并 / 已驳回已采纳只累加 count、observations 上限、读写的缺失与
// 损坏兜底（坏文件不覆盖、终端警告）、recordLesson 的脱敏截断与「写前重读合并」。
// Lesson-learning tests (#1328, parent #1311): classification keys (gate takes the failed step, verify / review
// take the normalized text's first 60 code points), mergeCandidates' same-key merging / different-key separation /
// rejected-and-adopted counting only, the observations cap, read/write fallbacks for missing and broken files
// (never overwritten, one terminal warning), and recordLesson's redact-truncate plus reread-merge-before-write.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { configDir } from "../src/profile.ts";
import {
  gateStepKey,
  LESSONS_CANDIDATES_FILE,
  LESSONS_FILE_MAX_BYTES,
  LESSONS_MAX,
  LESSONS_OBS_MAX,
  lessonId,
  lessonKey,
  mergeCandidates,
  normalizeLessonText,
  readLessonsFile,
  recordLesson,
  writeLessonsFile,
  type LessonCandidate,
  type LessonKind,
  type LessonObservation,
  type LessonsFile,
} from "../src/lessons.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-lessons-"));
  dirs.push(d);
  return d;
};
/** 候选文件在临时项目里的路径。 / The candidates file's path inside a temp project. */
const filePath = (root: string): string => join(configDir(root), LESSONS_CANDIDATES_FILE);
/** 恒等脱敏：测键与样本的流转，不掺脱敏规则本身。 / Identity redaction: tests key and sample flow without mixing in rules. */
const idRedact = (s: string): string => s;
/** 一条观测（议题号是字符串，照 events / merges 的记录口径）。 / One observation (the issue id a string, matching how events / merges record it). */
const obs = (key: string, kind: LessonKind, sample: string, issue: string, at = "2026-12-30T10:00:00.000Z"): LessonObservation =>
  ({ key, kind, sample, issue, at });
const empty = (): LessonsFile => ({ version: 1, observations: [], candidates: [] });
/** 一条门槛输出：每步一行 `$ `，最后一步失败。 / Gate output: one `$ ` per step, the last one failing. */
const gateOut = (...steps: string[]): string => `${steps.map((s) => `$ ${s}`).join("\n")}\nFAIL x\n`;
/** 一条候选（测试造数据用，字段取最小集）。 / One candidate (test fixture, minimal fields). */
const cand = (key: string, status: LessonCandidate["status"], count = 2, issues = ["1"]): LessonCandidate => ({
  id: lessonId(key),
  key,
  text: "维护者改过的文本",
  issues,
  count,
  status,
});

describe("gateStepKey", () => {
  it("取最后一条 `$ ` 行的步骤（门槛是 && 串，最后一步就是失败的那步）", () => {
    expect(gateStepKey(gateOut("pnpm lint", "pnpm typecheck", "pnpm test"))).toBe("pnpm test");
  });
  it("`$ ` 后面没有命令文本、整段没有 `$ ` 行，都回空串（fail-closed）", () => {
    expect(gateStepKey("out\n$ \nmore\n")).toBe("");
    expect(gateStepKey("no step lines at all\nFAIL y\n")).toBe("");
    expect(gateStepKey("")).toBe("");
  });
  it("步骤首尾空白剥掉；超长步骤按码点截到 200", () => {
    expect(gateStepKey("$   pnpm check:comments   \nFAIL\n")).toBe("pnpm check:comments");
    expect([...gateStepKey(`$ ${"长".repeat(250)}\nFAIL\n`)]).toHaveLength(200);
  });
});

describe("normalizeLessonText / lessonKey", () => {
  it("路径、数字、标点去掉，转小写，压空白，取前 60 个码点", () => {
    expect(normalizeLessonText("FAILED test/foo.test.ts > Case 1 (2 ms)")).toBe("failed case ms");
    expect(normalizeLessonText("Error: TS2345: Property 'x' is missing")).toBe("error ts property x is missing");
    const long = normalizeLessonText("错".repeat(80));
    expect([...long]).toHaveLength(60);
    expect(normalizeLessonText("很长的失败说明 ".repeat(30)).length).toBeLessThanOrEqual(60);
  });
  it("控制字符与 emoji 不进键", () => {
    expect(normalizeLessonText("失败\u001b[31m red 🚀")).toBe("失败 red");
  });
  it("同类失败规范化后同键，数字与路径不同不挡归类", () => {
    expect(lessonKey("verify", "FAILED Case 1 in /a/x.test.ts: expected 2 to be 3")).toBe(
      lessonKey("verify", "FAILED Case 9 in /b/y.test.ts: expected 5 to be 6"),
    );
  });
  it("前缀按 kind 分：verify: / review: 不会混到一起", () => {
    expect(lessonKey("verify", "failed case")).toBe("verify:failed case");
    expect(lessonKey("review", "failed case")).toBe("review:failed case");
  });
  it("门槛键是 gate:<步骤>，认不出步骤回空串；洗不出字的样本也回空串", () => {
    expect(lessonKey("gate", gateOut("pnpm check:comments"))).toBe("gate:pnpm check:comments");
    expect(lessonKey("gate", "not pnpm output")).toBe("");
    expect(lessonKey("verify", "!!! ###")).toBe("");
    expect(lessonKey("verify", "")).toBe("");
  });
});

describe("lessonId", () => {
  it("同一键稳定、不同键不同，且是 URL 安全的短十六进制", () => {
    expect(lessonId("gate:pnpm lint")).toBe(lessonId("gate:pnpm lint"));
    expect(lessonId("gate:pnpm lint")).not.toBe(lessonId("gate:pnpm test"));
    expect(lessonId("verify:失败 case")).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("mergeCandidates", () => {
  it("同类合并：同一 key 第 2 次出现生成 pending 候选，issues 去重累积，门槛文本是固定模板", () => {
    let f = empty();
    f = mergeCandidates(f, obs("gate:pnpm lint", "gate", "lint failed", "1"));
    expect(f.candidates).toEqual([]);
    expect(f.observations).toHaveLength(1);
    f = mergeCandidates(f, obs("gate:pnpm lint", "gate", "lint failed again", "2"));
    expect(f.candidates).toHaveLength(1);
    expect(f.candidates[0]).toEqual({
      id: lessonId("gate:pnpm lint"),
      key: "gate:pnpm lint",
      text: "提交前先跑通 `pnpm lint`",
      issues:["1", "2"],
      count: 2,
      status: "pending",
    });
  });
  it("不同类不合并：两个 key 各出现一次都不出候选，各到两次才各出一条", () => {
    let f = empty();
    f = mergeCandidates(f, obs("verify:failed case", "verify", "failed case", "1"));
    f = mergeCandidates(f, obs("review:bad ux", "review", "bad ux", "2"));
    expect(f.candidates).toEqual([]);
    f = mergeCandidates(f, obs("verify:failed case", "verify", "failed case", "3"));
    f = mergeCandidates(f, obs("review:bad ux", "review", "bad ux", "4"));
    expect(f.candidates).toHaveLength(2);
    expect(f.candidates.map((c) => c.key).sort()).toEqual(["review:bad ux", "verify:failed case"]);
  });
  it("已驳回（以及已采纳）的不再重新提出：只累加 count，status 与 issues 不动", () => {
    const seeded: LessonsFile = {
      version: 1,
      observations: [],
      candidates: [cand("verify:dup", "rejected", 5, ["1"]), cand("gate:pnpm lint", "adopted", 7, ["2", "3"])],
    };
    let f = mergeCandidates(seeded, obs("verify:dup", "verify", "dup again", "9"));
    expect(f.candidates[0]).toEqual({ ...cand("verify:dup", "rejected", 5, ["1"]), count: 6 });
    f = mergeCandidates(f, obs("gate:pnpm lint", "gate", "x", "10"));
    expect(f.candidates[1]).toEqual({ ...cand("gate:pnpm lint", "adopted", 7, ["2", "3"]), count: 8 });
    expect(f.candidates.every((c) => c.status !== "pending")).toBe(true);
  });
  it("pending 候选继续累积：同一议题重复出现不重复进 issues，新议题才加", () => {
    const seeded: LessonsFile = { version: 1, observations: [], candidates: [cand("verify:dup", "pending", 2, ["1"])] };
    let f = mergeCandidates(seeded, obs("verify:dup", "verify", "dup", "1"));
    expect(f.candidates[0]).toEqual({ ...cand("verify:dup", "pending", 2, ["1"]), count: 3 });
    f = mergeCandidates(f, obs("verify:dup", "verify", "dup", "4"));
    expect(f.candidates[0]).toEqual({ ...cand("verify:dup", "pending", 2, ["1", "4"]), count: 4 });
  });
  it("非门槛候选文本是「避免重复出现：<样本摘要>」，样本空白压成一段", () => {
    const f = mergeCandidates(empty(), obs("verify:dup", "verify", "dup", "1"));
    const grown = mergeCandidates(f, obs("verify:dup", "verify", "dup\n  again\t with spaces", "2"));
    expect(grown.candidates[0]!.text).toBe("避免重复出现：dup again with spaces");
  });
  it("observations 最多 200 条，超出从最旧的开始丢；已有候选的 count 照加、不数流水里的剩余条数", () => {
    const many = Array.from({ length: LESSONS_OBS_MAX }, (_, i) => obs(`k${i}`, "verify", `s${i}`, String(i)));
    const f = mergeCandidates({ version: 1, observations: many, candidates: [] }, obs("new", "verify", "n", "999"));
    expect(f.observations).toHaveLength(LESSONS_OBS_MAX);
    expect(f.observations[0]!.key).toBe("k1");
    expect(f.observations.at(-1)!.key).toBe("new");
    expect(f.candidates).toEqual([]);
    const seeded: LessonsFile = { version: 1, observations: [obs("dup", "verify", "d", "1")], candidates: [cand("dup", "pending", 40, ["1"])] };
    const g = mergeCandidates(seeded, obs("dup", "verify", "d", "2"));
    expect(g.candidates[0]).toMatchObject({ key: "dup", count: 41, status: "pending" });
    expect(g.observations).toHaveLength(2);
  });
  it("纯函数：不改传入的 file", () => {
    const input = empty();
    mergeCandidates(input, obs("k", "verify", "s", "1"));
    expect(input).toEqual(empty());
  });
});

describe("readLessonsFile / writeLessonsFile", () => {
  it("写入（.sandcastle/ 不存在也建）后读回一致，缺文件回 null", () => {
    const root = tempDir();
    expect(readLessonsFile(root)).toBeNull();
    const f: LessonsFile = { version: 1, observations: [obs("gate:x", "gate", "s", "1")], candidates: [cand("gate:x", "pending")] };
    writeLessonsFile(root, f);
    expect(readLessonsFile(root)).toEqual(f);
  });
  it("坏 JSON、非对象、版本不对、observations / candidates 不是数组，都回 corrupt", () => {
    for (const text of ["{ not json", "[]", "{}", JSON.stringify({ version: 2, observations: [], candidates: [] }),
      JSON.stringify({ version: 1, observations: "x", candidates: [] }),
      JSON.stringify({ version: 1, observations: [], candidates: 3 })]) {
      const root = tempDir();
      mkdirSync(configDir(root), { recursive: true });
      writeFileSync(filePath(root), text);
      expect(readLessonsFile(root)).toBe("corrupt");
    }
  });
  it("observation / candidate 字段缺、类型不对、kind / status 认不出，都回 corrupt（整份不覆盖）", () => {
    const badObs: unknown[] = [
      { key: "k", kind: "gate", sample: "s", issue: "1" }, // 缺 at
      { key: "k", kind: "other", sample: "s", issue: "1", at: "2026-12-30T10:00:00.000Z" },
      { key: "", kind: "gate", sample: "s", issue: "1", at: "2026-12-30T10:00:00.000Z" },
      { key: "k", kind: "gate", sample: 3, issue: "1", at: "2026-12-30T10:00:00.000Z" },
      { key: "k", kind: "gate", sample: "s", issue: 1, at: "2026-12-30T10:00:00.000Z" }, // issue 非字符串
    ];
    const badCand: unknown[] = [
      { id: "a", key: "k", text: "t", issues: [], count: 1, status: "maybe" },
      { id: "a", key: "k", text: "t", issues: [1], count: 1, status: "pending" }, // issues 里有非字符串
      { id: "", key: "k", text: "t", issues: [], count: 1, status: "pending" },
      { id: "a", key: "k", text: "t", issues: [], count: -1, status: "pending" },
    ];
    const cases: [unknown[], unknown[]][] = [
      ...badObs.map((o) => [[o], []] as [unknown[], unknown[]]),
      ...badCand.map((c) => [[], [c]] as [unknown[], unknown[]]),
    ];
    for (const [observations, candidates] of cases) {
      const root = tempDir();
      mkdirSync(configDir(root), { recursive: true });
      writeFileSync(filePath(root), JSON.stringify({ version: 1, observations, candidates }));
      expect(readLessonsFile(root)).toBe("corrupt");
    }
  });
  it("超过大小上限的文件回 corrupt（不读进内存再炸）", () => {
    const root = tempDir();
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(filePath(root), JSON.stringify({ version: 1, observations: [], candidates: [] }) + "x".repeat(LESSONS_FILE_MAX_BYTES));
    expect(readLessonsFile(root)).toBe("corrupt");
  });
  it("只有 ENOENT 回 null：路径是目录等其他读错误照抛（fail-closed）", () => {
    const root = tempDir();
    mkdirSync(filePath(root), { recursive: true });
    expect(() => readLessonsFile(root)).toThrow();
  });
});

describe("recordLesson", () => {
  it("样本先脱敏再截到 200 字，键也过脱敏，at 补上当前时间", () => {
    const root = tempDir();
    const redact = (s: string): string => s.replaceAll("TOPSECRET", "[已脱敏]");
    recordLesson(root, { key: "verify:TOPSECRET k", kind: "verify", sample: `a TOPSECRET ${"长".repeat(250)}`, issue: "1" }, redact);
    const f = readLessonsFile(root) as LessonsFile;
    expect(f.observations).toHaveLength(1);
    expect(f.observations[0]!.key).toBe("verify:[已脱敏] k");
    expect(f.observations[0]!.sample).not.toContain("TOPSECRET");
    expect(f.observations[0]!.sample).toContain("[已脱敏]");
    expect([...f.observations[0]!.sample].length).toBeLessThanOrEqual(200);
    expect(f.observations[0]!.at).not.toBe("");
    expect(f.observations[0]!.issue).toBe("1");
    expect(f.observations[0]!.kind).toBe("verify");
  });
  it("两次同类失败：第一次只记观测，第二次生成 pending 候选（count 2）", () => {
    const root = tempDir();
    recordLesson(root, { key: "gate:pnpm lint", kind: "gate", sample: "FAIL", issue: "1" }, idRedact);
    expect(readLessonsFile(root) as LessonsFile).toMatchObject({ candidates: [] });
    recordLesson(root, { key: "gate:pnpm lint", kind: "gate", sample: "FAIL again", issue: "2" }, idRedact);
    const f = readLessonsFile(root) as LessonsFile;
    expect(f.candidates).toHaveLength(1);
    expect(f.candidates[0]).toMatchObject({ key: "gate:pnpm lint", count: 2, status: "pending", text: "提交前先跑通 `pnpm lint`" });
  });
  it("root 是项目根：文件落在 <root>/.sandcastle/ 下，不套两层 .sandcastle", () => {
    const root = tempDir();
    recordLesson(root, { key: "gate:pnpm lint", kind: "gate", sample: "FAIL", issue: "1" }, idRedact);
    expect(existsSync(join(root, ".sandcastle", LESSONS_CANDIDATES_FILE))).toBe(true);
    expect(existsSync(join(root, ".sandcastle", ".sandcastle"))).toBe(false);
  });
  it("键或样本洗完是空（认不出失败类别）就不写文件", () => {
    const root = tempDir();
    recordLesson(root, { key: "", kind: "gate", sample: "s", issue: "1" }, idRedact);
    recordLesson(root, { key: "verify:k", kind: "verify", sample: "", issue: "1" }, idRedact);
    expect(readLessonsFile(root)).toBeNull();
  });
  it("候选文件损坏：不覆盖、不生成候选，终端打一行警告", () => {
    const root = tempDir();
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(filePath(root), "{ not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      recordLesson(root, { key: "verify:dup", kind: "verify", sample: "dup", issue: "1" }, idRedact);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0])).toContain("lessons-candidates");
    } finally {
      warn.mockRestore();
    }
    expect(readFileSync(filePath(root), "utf8")).toBe("{ not json");
    expect(readLessonsFile(root)).toBe("corrupt");
  });
  it("两次写之间被别的进程改过（控制台采纳）：重读后合并，status 与维护者文本不被覆盖，count 照加", () => {
    const root = tempDir();
    recordLesson(root, { key: "verify:dup", kind: "verify", sample: "dup", issue: "1" }, idRedact);
    const f1 = readLessonsFile(root) as LessonsFile;
    // 模拟控制台进程先把这条 key 采纳了 / Simulate the console process adopting this key first.
    writeLessonsFile(root, {
      version: 1,
      observations: f1.observations,
      candidates: [cand("verify:dup", "adopted", 2)],
    });
    recordLesson(root, { key: "verify:dup", kind: "verify", sample: "dup again", issue: "2" }, idRedact);
    const f2 = readLessonsFile(root) as LessonsFile;
    expect(f2.observations).toHaveLength(2);
    expect(f2.candidates).toHaveLength(1);
    expect(f2.candidates[0]).toMatchObject({ key: "verify:dup", status: "adopted", text: "维护者改过的文本", count: 3, issues:["1"] });
  });
});

describe("常量与接线", () => {
  it("LESSONS_MAX 是 4000（注入 #1329 与控制台 #1330 共用，#1311 决定 6）", () => {
    expect(LESSONS_MAX).toBe(4000);
  });
  it("main.ts 在门槛失败、验证不通过、评审打回三处各接一行记录（#1328）", () => {
    const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(src).toContain('recordLessonSafe({ key: lessonKey("gate", gateResult.stdout), kind: "gate"');
    expect(src).toContain('recordLessonSafe({ key: lessonKey("verify", failures.join("\\n")), kind: "verify"');
    expect(src).toContain('recordLessonSafe({ key: lessonKey("review", items), kind: "review"');
    // root 是项目根，recordLesson 内部自己拼配置目录——传 configDir() 会套两层 .sandcastle
    // root is the project root; recordLesson joins the config directory itself — passing configDir() nests .sandcastle twice.
    expect(src).toContain("recordLesson(process.cwd(), obs, redactKnown)");
    expect(src).not.toContain("recordLesson(configDir()");
  });
});
