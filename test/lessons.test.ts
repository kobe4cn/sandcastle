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
  adoptCandidate,
  deleteRule,
  gateStepKey,
  LESSONS_CANDIDATES_FILE,
  LESSONS_FILE_MAX_BYTES,
  LESSONS_MD_FILE,
  LESSONS_MAX,
  LESSONS_OBS_MAX,
  LESSON_RULE_MAX,
  lessonId,
  lessonKey,
  mergeCandidates,
  normalizeLessonText,
  readLessonsFile,
  readLessonsMd,
  recordLesson,
  rejectCandidate,
  renderRuleLine,
  writeLessonsFile,
  type LessonCandidate,
  type LessonKind,
  type LessonObservation,
  type LessonsFile,
  type LessonsMd,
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
/** lessons.md 在临时项目里的路径。 / The lessons.md path inside a temp project. */
const mdPath = (root: string): string => join(configDir(root), LESSONS_MD_FILE);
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
  it("路径上某段不是目录（.sandcastle 是个文件，ENOTDIR）：stat 抛的错照旧抛出，不当成没有文件回 null（#1399）", () => {
    const root = tempDir();
    writeFileSync(configDir(root), "不是目录");
    expect(() => readLessonsFile(root)).toThrow("ENOTDIR");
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

describe("lessons.md 的读写（#1330）", () => {
  it("LESSON_RULE_MAX 是 500：采纳文本与快照展示共用的单条规则上限", () => {
    expect(LESSON_RULE_MAX).toBe(500);
  });
  it("readLessonsMd：没有文件回 null；marker 行解析出 id 与文本，手写行 id 为 null 且原文保留，空行跳过", () => {
    const root = tempDir();
    expect(readLessonsMd(root)).toBeNull();
    mkdirSync(configDir(root), { recursive: true });
    const raw = "- 先跑 typecheck <!-- lesson:abc123def456 -->\n手写的：也出现在规则里\n\n  缩进行  \n";
    writeFileSync(mdPath(root), raw);
    const read = readLessonsMd(root) as LessonsMd;
    expect(read.rules).toEqual([
      { id: "abc123def456", text: "先跑 typecheck" },
      { id: null, text: "手写的：也出现在规则里" },
      { id: null, text: "  缩进行  " },
    ]);
    expect(read.chars).toBe([...raw].length);
  });
  it("readLessonsMd：marker 形状不对的行（id 非 12 位 hex、多一位、后面有尾巴）都当手写行；超 LESSONS_FILE_MAX_BYTES 回 corrupt", () => {
    const root = tempDir();
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(mdPath(root), [
      "- x <!-- lesson:zzzz12345678 -->",
      "- y <!-- lesson:abc123def4567 -->",
      "- z <!-- lesson:abc123def456 --> 尾巴",
    ].join("\n"));
    const read = readLessonsMd(root) as LessonsMd;
    expect(read.rules.every((r) => r.id === null)).toBe(true);
    const big = tempDir();
    mkdirSync(configDir(big), { recursive: true });
    writeFileSync(mdPath(big), "x".repeat(LESSONS_FILE_MAX_BYTES + 1));
    expect(readLessonsMd(big)).toBe("corrupt");
  });
  it("readLessonsMd：.sandcastle 是个文件（ENOTDIR）照旧抛出，不当成没有文件回 null（#1399）", () => {
    const root = tempDir();
    writeFileSync(configDir(root), "不是目录");
    expect(() => readLessonsMd(root)).toThrow("ENOTDIR");
  });
  it("renderRuleLine：有 id 渲染成 `- 文本 <!-- lesson:id -->`，没有 id 原样返回（手写行重写时不动）", () => {
    expect(renderRuleLine("abc123def456", "先跑 typecheck")).toBe("- 先跑 typecheck <!-- lesson:abc123def456 -->");
    expect(renderRuleLine(null, "  手写行  ")).toBe("  手写行  ");
  });
});

describe("采纳 / 驳回 / 删除（#1330）", () => {
  /** 造一条 pending 候选写进候选文件，回它的 id。 / Seed one pending candidate into the candidates file, returning its id. */
  const seedPending = (root: string, key = "verify:重复失败"): string => {
    const c = cand(key, "pending");
    writeLessonsFile(root, { ...empty(), candidates: [c] });
    return c.id;
  };

  it("采纳：候选草稿追加成 `- 文本 <!-- lesson:id -->`、候选改 adopted；lessons.md 原先没有也会建", () => {
    const root = tempDir();
    const id = seedPending(root);
    expect(adoptCandidate(root, id, undefined, idRedact)).toEqual({ ok: true });
    expect(readFileSync(mdPath(root), "utf8")).toBe(`- 维护者改过的文本 <!-- lesson:${id} -->\n`);
    expect((readLessonsFile(root) as LessonsFile).candidates[0]).toMatchObject({ id, status: "adopted" });
  });
  it("采纳：lessons.md 有空行和手写段落时原有各行原样保留，只在末尾追加新规则行（#1360）", () => {
    const root = tempDir();
    const id = seedPending(root);
    mkdirSync(configDir(root), { recursive: true });
    const original = [
      "# 教训",
      "",
      "手写段落第一行",
      "  手写段落第二行  ",
      "",
      "",
      "- 旧规则 <!-- lesson:abcdef123456 -->",
    ].join("\n") + "\n";
    writeFileSync(mdPath(root), original);
    expect(adoptCandidate(root, id, undefined, idRedact)).toEqual({ ok: true });
    expect(readFileSync(mdPath(root), "utf8")).toBe(`${original}- 维护者改过的文本 <!-- lesson:${id} -->\n`);
    expect((readLessonsMd(root) as LessonsMd).raw).toBe(`${original}- 维护者改过的文本 <!-- lesson:${id} -->\n`);
    expect((readLessonsFile(root) as LessonsFile).candidates[0]).toMatchObject({ id, status: "adopted" });
  });
  it("采纳：原文末尾没有换行时先补一个，新规则另起一行；原文是空串（文件原先没有）不补（#1360）", () => {
    const root = tempDir();
    const id = seedPending(root);
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(mdPath(root), "# 教训\n手写段落");
    expect(adoptCandidate(root, id, undefined, idRedact)).toEqual({ ok: true });
    expect(readFileSync(mdPath(root), "utf8")).toBe(`# 教训\n手写段落\n- 维护者改过的文本 <!-- lesson:${id} -->\n`);
  });
  it("修改后采纳：文本用表单给的，候选文件里的草稿文本不动；纯空白洗完是空回 empty、什么都不写", () => {
    const root = tempDir();
    const id = seedPending(root);
    expect(adoptCandidate(root, id, "先跑 pnpm typecheck 再提交", idRedact)).toEqual({ ok: true });
    expect(readFileSync(mdPath(root), "utf8")).toContain("先跑 pnpm typecheck 再提交");
    expect((readLessonsFile(root) as LessonsFile).candidates[0]!.text).toBe("维护者改过的文本");
    const root2 = tempDir();
    const id2 = seedPending(root2);
    expect(adoptCandidate(root2, id2, "   ", idRedact)).toEqual({ ok: false, reason: "empty" });
    expect(existsSync(mdPath(root2))).toBe(false);
    expect((readLessonsFile(root2) as LessonsFile).candidates[0]!.status).toBe("pending");
  });
  it("采纳文本清洗：换行与控制字符压成一行、脱敏、按码点截到 LESSON_RULE_MAX；`<!--` / `-->` 中和后仍按真 id 解析", () => {
    const root = tempDir();
    const id = seedPending(root);
    const redact = (s: string): string => s.replaceAll("sk-live-secret", "[REDACTED]");
    const text = "sk-live-secret `<!-- 假 -->` 换\n行\t制表 " + "长".repeat(600);
    expect(adoptCandidate(root, id, text, redact)).toEqual({ ok: true });
    const raw = readFileSync(mdPath(root), "utf8");
    expect(raw).not.toContain("sk-live-secret");
    expect(raw).toContain("[REDACTED]");
    expect(raw).not.toContain("<!-- 假");
    expect(raw).toContain("<!\u200B-- 假 --\u200B>");
    // 整份文件就一行（正文不带换行，末尾一个换行符）：换行与制表符都被压平了
    // The whole file is one line (no newline inside the text, one trailing newline): newline and tab both flattened.
    expect(raw.split("\n")).toHaveLength(2);
    const md = readLessonsMd(root) as LessonsMd;
    expect(md.rules).toHaveLength(1);
    expect(md.rules[0]!.id).toBe(id);
    expect(md.rules[0]!.text).not.toContain("\n");
    expect(md.rules[0]!.text).toContain("换 行 制表");
    expect([...md.rules[0]!.text]).toHaveLength(LESSON_RULE_MAX);
  });
  it("崩溃窗口：lessons.md 已带这一行时再采纳不重复追加，候选照常改成 adopted", () => {
    const root = tempDir();
    const id = seedPending(root);
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(mdPath(root), `- 维护者改过的文本 <!-- lesson:${id} -->\n`);
    expect(adoptCandidate(root, id, undefined, idRedact)).toEqual({ ok: true });
    expect(readFileSync(mdPath(root), "utf8")).toBe(`- 维护者改过的文本 <!-- lesson:${id} -->\n`);
    expect((readLessonsFile(root) as LessonsFile).candidates[0]!.status).toBe("adopted");
  });
  it("重复采纳回 conflict 且不追加第二行；三个接口对不存在的 id 都回 not-found、两份文件不动", () => {
    const root = tempDir();
    const id = seedPending(root);
    expect(adoptCandidate(root, id, undefined, idRedact)).toEqual({ ok: true });
    const mdBefore = readFileSync(mdPath(root), "utf8");
    expect(adoptCandidate(root, id, undefined, idRedact)).toEqual({ ok: false, reason: "conflict" });
    expect(readFileSync(mdPath(root), "utf8")).toBe(mdBefore);
    expect(adoptCandidate(root, "000000000000", undefined, idRedact)).toEqual({ ok: false, reason: "not-found" });
    expect(rejectCandidate(root, "000000000000")).toEqual({ ok: false, reason: "not-found" });
    expect(deleteRule(root, "000000000000")).toEqual({ ok: false, reason: "not-found" });
    expect(readFileSync(mdPath(root), "utf8")).toBe(mdBefore);
  });
  it("任一文件 corrupt：候选坏 JSON 或 lessons.md 超长都回 corrupt，两份字节都不动", () => {
    const root = tempDir();
    const id = seedPending(root);
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(mdPath(root), "- 旧规则 <!-- lesson:abc123def456 -->\n");
    const beforeMd = readFileSync(mdPath(root), "utf8");
    writeFileSync(filePath(root), "{ not json");
    const beforeCand = readFileSync(filePath(root), "utf8");
    expect(adoptCandidate(root, id, undefined, idRedact)).toEqual({ ok: false, reason: "corrupt" });
    expect(readFileSync(mdPath(root), "utf8")).toBe(beforeMd);
    expect(readFileSync(filePath(root), "utf8")).toBe(beforeCand);
    const root2 = tempDir();
    const id2 = seedPending(root2);
    mkdirSync(configDir(root2), { recursive: true });
    writeFileSync(mdPath(root2), "x".repeat(LESSONS_FILE_MAX_BYTES + 1));
    const beforeCand2 = readFileSync(filePath(root2), "utf8");
    expect(deleteRule(root2, id2)).toEqual({ ok: false, reason: "corrupt" });
    expect(readFileSync(filePath(root2), "utf8")).toBe(beforeCand2);
  });
  it("驳回：pending 改 rejected 且 lessons.md 不动；再驳回回 conflict", () => {
    const root = tempDir();
    const id = seedPending(root);
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(mdPath(root), "- 别的规则 <!-- lesson:abcdef123456 -->\n");
    const mdBefore = readFileSync(mdPath(root), "utf8");
    expect(rejectCandidate(root, id)).toEqual({ ok: true });
    expect(readFileSync(mdPath(root), "utf8")).toBe(mdBefore);
    expect((readLessonsFile(root) as LessonsFile).candidates[0]!.status).toBe("rejected");
    expect(rejectCandidate(root, id)).toEqual({ ok: false, reason: "conflict" });
  });
  it("删除：带这个 id 的行全删、其他行（含手写行）原样保留，候选改 rejected；同 id 两行都删", () => {
    const root = tempDir();
    const c = cand("gate:pnpm lint", "adopted");
    const other = cand("gate:pnpm test", "adopted");
    writeLessonsFile(root, { ...empty(), candidates: [c, other] });
    mkdirSync(configDir(root), { recursive: true });
    writeFileSync(mdPath(root), [
      `- 规则A <!-- lesson:${c.id} -->`,
      "手写行原样",
      `- 规则B <!-- lesson:${other.id} -->`,
      `- 规则C <!-- lesson:${c.id} -->`,
    ].join("\n") + "\n");
    expect(deleteRule(root, c.id)).toEqual({ ok: true });
    expect(readFileSync(mdPath(root), "utf8")).toBe(`手写行原样\n- 规则B <!-- lesson:${other.id} -->\n`);
    expect((readLessonsFile(root) as LessonsFile).candidates.map((x) => x.status)).toEqual(["rejected", "adopted"]);
  });
  it("删除：lessons.md 没有这一行（或文件不存在）回 not-found、候选不动；没有候选条目的手造行也照样删", () => {
    const root = tempDir();
    const id = seedPending(root);
    expect(deleteRule(root, id)).toEqual({ ok: false, reason: "not-found" });
    expect((readLessonsFile(root) as LessonsFile).candidates[0]!.status).toBe("pending");
    const root2 = tempDir();
    mkdirSync(configDir(root2), { recursive: true });
    writeFileSync(mdPath(root2), "- 手造的 <!-- lesson:abcdef123456 -->\n");
    expect(deleteRule(root2, "abcdef123456")).toEqual({ ok: true });
    expect(readFileSync(mdPath(root2), "utf8")).toBe("");
    expect(existsSync(filePath(root2))).toBe(false);
  });
  it("删除：lessons.md 有空行和手写段落时只去掉带这个 id 的行，空行与手写行原样保留、末尾换行不补不删（#1360）", () => {
    const root = tempDir();
    const c = cand("gate:pnpm lint", "adopted");
    writeLessonsFile(root, { ...empty(), candidates: [c] });
    mkdirSync(configDir(root), { recursive: true });
    const original = [
      "# 教训",
      "",
      "手写段落第一行",
      "",
      "",
      `- 要删的规则 <!-- lesson:${c.id} -->`,
      "",
      "结尾手写行",
    ].join("\n") + "\n";
    writeFileSync(mdPath(root), original);
    expect(deleteRule(root, c.id)).toEqual({ ok: true });
    expect(readFileSync(mdPath(root), "utf8")).toBe("# 教训\n\n手写段落第一行\n\n\n\n结尾手写行\n");
    expect((readLessonsFile(root) as LessonsFile).candidates[0]).toMatchObject({ id: c.id, status: "rejected" });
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
