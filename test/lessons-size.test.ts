// 「先查大小再读」（#1399）：readLessonsFile / readLessonsMd（src/lessons.ts）与 lessonsPrompt（src/lessons-prompt.ts）
// 都先 statSync 看字节数，超过 LESSONS_FILE_MAX_BYTES 就不 readFileSync，各按自己的失败口径处理——前两者回
// "corrupt"（调用方不覆盖写回）、后者不注入并告警一行（fail-closed）；对照组恰好等于上限的文件照常读。
// node:fs 的部分 mock 包一层 readFileSync 计数器（只在路径以 lessons.md / lessons-candidates.json 结尾时记，其余
// 透传）；vi.mock 作用于整个文件，所以单独开一个测试文件（照 test/console-snapshot.test.ts 的写法）。
// "Stat before read" (#1399): readLessonsFile / readLessonsMd (src/lessons.ts) and lessonsPrompt
// (src/lessons-prompt.ts) all statSync for the byte size first and never call readFileSync over
// LESSONS_FILE_MAX_BYTES, each following its own failure rule — the first two return "corrupt" (callers never
// overwrite), the last one injects nothing and warns once (fail-closed); the control group, files exactly at the
// cap, is read as usual. The partial node:fs mock wraps readFileSync in a counter (only paths ending in
// lessons.md / lessons-candidates.json are recorded; everything else passes straight through); vi.mock applies to
// the whole file, hence a separate test file (following test/console-snapshot.test.ts).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configDir } from "../src/profile.ts";
import { LESSONS_CANDIDATES_FILE, LESSONS_FILE_MAX_BYTES, LESSONS_MD_FILE, readLessonsFile, readLessonsMd } from "../src/lessons.ts";
import { LESSONS_FILE, lessonsPrompt } from "../src/lessons-prompt.ts";

// readFileSync 计数器：只有两份经验规则文件计入，测试自己写临时文件的那次不计。growsOnRead 里的后缀模拟「stat 之后、
// 读之前文件变大」——真文件系统上造不稳：读到真内容后接一截凑过上限，stat 看到的仍是小文件。
// The readFileSync counter: only the two lessons files count, never the test's own temp-file writes. The growsOnRead
// suffixes simulate "the file grew between stat and read" — not reproducible reliably on a real filesystem: the
// real content is read, then padded past the cap, while stat still sees a small file.
const reads: string[] = [];
const growsOnRead = new Set<string>();
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: Parameters<typeof real.readFileSync>[0], ...rest: unknown[]) => {
    const p = String(path);
    if (/lessons(-candidates\.json|\.md)$/.test(p)) {
      reads.push(p);
      for (const suffix of growsOnRead) {
        if (!p.endsWith(suffix)) continue;
        const raw = (real.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
        return (raw as string) + "x".repeat(LESSONS_FILE_MAX_BYTES);
      }
    }
    return (real.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.readFileSync;
  return { ...real, default: { ...real, readFileSync }, readFileSync };
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  reads.length = 0;
  growsOnRead.clear();
});
/** 建一个空的项目根（不建 .sandcastle）。 / Make a bare project root (no .sandcastle). */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-lessons-size-"));
  dirs.push(d);
  return d;
};
/** 在临时项目根的 .sandcastle 下写一份文件（内容按 UTF-8 算字节数），回项目根。 / Write a file under a temp project root's .sandcastle (byte length counted as UTF-8) and return the root. */
const withFile = (name: string, content: string): string => {
  const root = tempDir();
  mkdirSync(configDir(root), { recursive: true });
  writeFileSync(join(configDir(root), name), content);
  return root;
};
// 头部文本加换行填充，整份恰好 max 字节（空行不进规则、原文里保留）。 / A head text padded with blank lines to
// exactly max bytes (blank lines stay out of the rules but remain in the raw text).
const mdAtCap = (head: string): string => head + "\n".repeat(LESSONS_FILE_MAX_BYTES - Buffer.byteLength(head, "utf8"));
// readLessonsMd 读回的规则列表：没读出结构（null / corrupt）直接抛错让用例失败，不做类型断言。 / The rules
// readLessonsMd returns: nothing read (null / corrupt) throws and fails the case — no type assertion.
const mdRules = (root: string) => {
  const md = readLessonsMd(root);
  if (md === null || md === "corrupt") throw new Error(`lessons.md 没读出来 / lessons.md was not read: ${md}`);
  return md.rules;
};

describe("先查大小再读（#1399）", () => {
  it("候选文件超过 LESSONS_FILE_MAX_BYTES：readLessonsFile 回 corrupt，文件没有被读进来", () => {
    const root = withFile(LESSONS_CANDIDATES_FILE, "x".repeat(LESSONS_FILE_MAX_BYTES + 1));
    expect(readLessonsFile(root)).toBe("corrupt");
    expect(reads).toEqual([]);
  });

  it("lessons.md 超过上限：readLessonsMd 回 corrupt，文件没有被读进来", () => {
    const root = withFile(LESSONS_MD_FILE, "x".repeat(LESSONS_FILE_MAX_BYTES + 1));
    expect(readLessonsMd(root)).toBe("corrupt");
    expect(reads).toEqual([]);
  });

  it("lessons.md 超过上限：lessonsPrompt 回空串、warn 一行带上限说明，文件没有被读进来", () => {
    const root = withFile(LESSONS_FILE, "x".repeat(LESSONS_FILE_MAX_BYTES + 1));
    const warn = vi.fn();
    expect(lessonsPrompt(root, warn)).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(LESSONS_FILE);
    expect(warn.mock.calls[0]![0]).toContain(String(LESSONS_FILE_MAX_BYTES));
    expect(reads).toEqual([]);
  });

  it("上限按字节算：多字节字符的文件 UTF-16 长度不到上限、字节数超了，三处照样不读", () => {
    const text = "多".repeat(Math.floor(LESSONS_FILE_MAX_BYTES / 3) + 1);
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(LESSONS_FILE_MAX_BYTES);
    expect(text.length).toBeLessThanOrEqual(LESSONS_FILE_MAX_BYTES);
    const warn = vi.fn();
    expect(readLessonsFile(withFile(LESSONS_CANDIDATES_FILE, text))).toBe("corrupt");
    expect(readLessonsMd(withFile(LESSONS_MD_FILE, text))).toBe("corrupt");
    expect(lessonsPrompt(withFile(LESSONS_FILE, text), warn)).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(reads).toEqual([]);
  });

  it("对照组：恰好等于上限的文件照常读进来（候选解析成结构、规则一行、提示词带上规则）", () => {
    const json = JSON.stringify({ version: 1, observations: [], candidates: [] });
    expect(readLessonsFile(withFile(LESSONS_CANDIDATES_FILE, json + " ".repeat(LESSONS_FILE_MAX_BYTES - json.length))))
      .toEqual({ version: 1, observations: [], candidates: [] });
    const root = withFile(LESSONS_MD_FILE, mdAtCap("- 手写的规则"));
    expect(mdRules(root)).toEqual([{ id: null, text: "- 手写的规则" }]);
    const warn = vi.fn();
    expect(lessonsPrompt(root, warn)).toContain("## 项目经验规则 / Project lessons");
    expect(reads).toHaveLength(3);
  });

  it("文件不存在：照旧回 null / 空串、不警告，也不去读", () => {
    const root = tempDir();
    expect(readLessonsFile(root)).toBeNull();
    expect(readLessonsMd(root)).toBeNull();
    const warn = vi.fn();
    expect(lessonsPrompt(root, warn)).toBe("");
    expect(warn).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
  });

  it("stat 之后文件变大：读回来再超上限，两个读函数仍回 corrupt（读完的大小检查保留）", () => {
    growsOnRead.add(LESSONS_CANDIDATES_FILE);
    growsOnRead.add(LESSONS_MD_FILE);
    expect(readLessonsFile(withFile(LESSONS_CANDIDATES_FILE, JSON.stringify({ version: 1, observations: [], candidates: [] })))).toBe("corrupt");
    expect(readLessonsMd(withFile(LESSONS_MD_FILE, "- 手写的规则"))).toBe("corrupt");
    // 两份都真的读了（stat 时都还在上限内），是读完后的检查挡下的。 / Both were really read (within the cap at
    // stat time); the post-read check is what stops them.
    expect(reads).toHaveLength(2);
  });

  it("符号链接跟着走：指到超上限的大文件按大文件算（不读），指到小文件照常读", () => {
    // 链接本身只有几十字节：stat 若不跟随链接（lstat），大文件会被读进来、再按 UTF-16 长度放过。
    // The link itself is a few dozen bytes: a stat that didn't follow it (lstat) would read the big file in and let
    // it pass on the UTF-16 length.
    const target = tempDir();
    const big = join(target, "big.txt");
    const small = join(target, "small.txt");
    writeFileSync(big, "多".repeat(Math.floor(LESSONS_FILE_MAX_BYTES / 3) + 1));
    writeFileSync(small, "- 链接指过来的规则");
    const linkTo = (name: string, to: string): string => {
      const root = tempDir();
      mkdirSync(configDir(root), { recursive: true });
      symlinkSync(to, join(configDir(root), name));
      return root;
    };
    expect(readLessonsMd(linkTo(LESSONS_MD_FILE, big))).toBe("corrupt");
    expect(readLessonsFile(linkTo(LESSONS_CANDIDATES_FILE, big))).toBe("corrupt");
    const warn = vi.fn();
    expect(lessonsPrompt(linkTo(LESSONS_FILE, big), warn)).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(reads).toEqual([]);
    expect(mdRules(linkTo(LESSONS_MD_FILE, small))).toEqual([{ id: null, text: "- 链接指过来的规则" }]);
    expect(reads).toHaveLength(1);
  });
});
