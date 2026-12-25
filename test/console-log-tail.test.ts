// 议题日志尾部（#1031）：按议题号 + 文件名读日志末尾 200 行（先剥控制字符再脱敏、最后按码点截断），名字
// 不合规 / 不在目录列表里回 null（404），在列表里但读不了回 pruned——file 是不可信输入，绝不拼进路径。
// The issue log tail (#1031): reads a log's last 200 lines by issue number plus file name (control characters
// stripped first, redact second, clip by code point last); a malformed name or one absent from the directory
// listing returns null (404), one present but unreadable returns pruned — `file` is untrusted input and is never
// spliced into a path.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { logTail } from "../src/console/log-tail.ts";
import { consoleRedactor } from "../src/console/redact.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-console-logtail-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  resetSecretsForTest();
});

/**
 * 平台支不支持 mkfifo（Linux / macOS 支持，Windows 没有这个命令）：用例加载时探测一次。
 * Whether the platform has mkfifo (Linux / macOS yes, Windows lacks the command): probed once at load.
 */
const mkfifoOk = (): boolean => {
  const probe = mkdtempSync(join(tmpdir(), "sandpipe-mkfifo-probe-"));
  const r = spawnSync("mkfifo", [join(probe, "probe.fifo")]);
  rmSync(probe, { recursive: true, force: true });
  return r.status === 0;
};

/** 造 .sandcastle/logs 并写一份本议题的会话日志。 / Builds .sandcastle/logs and writes one session log for the issue. */
const writeLog = (root: string, name: string, body: string): void => {
  mkdirSync(join(root, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(root, ".sandcastle/logs", name), body);
};

describe("logTail", () => {
  it("取末尾 200 行：超过 200 行只留最后 200、顺序不变", () => {
    const root = tempDir();
    writeLog(root, "sandcastle-issue-42-implement-42-1.log", ["head"].concat(Array.from({ length: 250 }, (_, i) => `line-${i}`)).join("\n"));
    const out = logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", (s) => s);
    expect(out).not.toBeNull();
    expect(out?.pruned).toBe(false);
    expect(out?.lines).toHaveLength(200);
    expect(out?.lines[0]).toBe("line-50");
    expect(out?.lines[199]).toBe("line-249");
    expect(out?.lines.join("\n")).not.toContain("head");
  });

  it("超长行截到 2000 字符再加省略号", () => {
    const root = tempDir();
    writeLog(root, "sandcastle-issue-42-implement-42-1.log", `${"x".repeat(2100)}\nshort`);
    const out = logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", (s) => s);
    expect(out?.lines).toHaveLength(2);
    expect(out?.lines[0]).toBe(`${"x".repeat(2000)}…`);
    expect(out?.lines[1]).toBe("short");
  });

  it("先脱敏再截断：秘密值跨在第 2000 个字符上时，前半段残片也不会明文出现", () => {
    const root = tempDir();
    const secret = "SECRETVAL1abcdefghij";
    writeLog(root, "sandcastle-issue-42-implement-42-1.log", `${"x".repeat(1990)}${secret} tail`);
    const redact = consoleRedactor(root, [{ key: "MY_TOKEN", value: secret }]);
    const out = logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", redact);
    const [line] = out?.lines ?? [];
    // 先截断的话第 2000 字符处只剩秘密值前 10 个字符，脱敏认不出残片。 / Truncating first would leave only the
    // secret's first 10 chars at char 2000, a fragment redaction can't recognize.
    expect(line).not.toContain(secret.slice(0, 10));
    expect(line?.endsWith("…") || line?.includes("***")).toBe(true);
  });

  it("控制字符与双向控制符剥掉、\\t 保留：a\\tb‮c\\u0007d\\r 清洗后是 a\\tbcd", () => {
    const root = tempDir();
    writeLog(root, "sandcastle-issue-42-implement-42-1.log", "a\tb‮c\u0007d\r");
    const out = logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", (s) => s);
    expect(out?.lines).toEqual(["a\tbcd"]);
  });

  it("超长行按码点截断：emoji 在截断边界上不被切半", () => {
    const root = tempDir();
    // 1999 个 x + 😀 = 2000 个码点，"tail" 挤出界；旧实现按 UTF-16 长度数、按 UTF-16 切，会把 emoji 劈成半截代理项。
    // 1999 x's + 😀 = 2000 code points, "tail" lands past the cut; the old code counted and cut by UTF-16 units,
    // splitting the emoji into a lone surrogate.
    writeLog(root, "sandcastle-issue-42-implement-42-1.log", `${"x".repeat(1999)}😀tail`);
    const out = logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", (s) => s);
    expect(out?.lines).toEqual([`${"x".repeat(1999)}😀…`]);
  });

  it("超长与否按码点数判断：码点不超 2000 的宽字符行不加省略号", () => {
    const root = tempDir();
    // 1001 个 emoji：按码点数是 1001（不超长、原样返回），按 UTF-16 长度数是 2002——旧判断会误加省略号。
    // 1001 emoji: 1001 code points (within the cap, returned as-is) but 2002 UTF-16 units — the old length
    // check would wrongly append the ellipsis.
    writeLog(root, "sandcastle-issue-42-implement-42-1.log", "😀".repeat(1001));
    const out = logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", (s) => s);
    expect(out?.lines).toEqual(["😀".repeat(1001)]);
  });

  it("秘密中间夹控制字符也被脱敏：先剥字符 redact 才能按干净文本匹配", () => {
    const root = tempDir();
    writeLog(root, "sandcastle-issue-42-implement-42-1.log", "SEC‎RET plain");
    const out = logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", (s) => s.replaceAll("SECRET", "***"));
    expect(out?.lines).toEqual(["*** plain"]);
  });

  it("运行期登记的秘密值也脱敏（redactKnown 叠在已知值之上）", () => {
    const root = tempDir();
    writeLog(root, "sandcastle-issue-42-implement-42-1.log", "token leaked-value-99 here");
    registerSecret("leaked-value-99");
    const out = logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", consoleRedactor(root, []));
    expect(out?.lines).toEqual(["token *** here"]);
  });

  it.each([["../x.log"], ["a/b.log"], ["a\\b.log"], [".."], ["a/../gate-42-20260115-120000.log"], [""], ["sandcastle-issue-42-../../x.log"]])(
    "名字不合规回 null：%j",
    (file) => {
      const root = tempDir();
      writeLog(root, "gate-42-20260115-120000.log", "gate\n");
      expect(logTail(root, "42", file, (s) => s)).toBeNull();
    },
  );

  it("不过议题日志名正则回 null：别的议题的文件（42 不中 420）、不存在的名字", () => {
    const root = tempDir();
    writeLog(root, "gate-420-20260115-130000.log", "别的议题\n");
    writeLog(root, "usage.jsonl", "{}\n");
    expect(logTail(root, "42", "gate-420-20260115-130000.log", (s) => s)).toBeNull();
    expect(logTail(root, "42", "usage.jsonl", (s) => s)).toBeNull();
    expect(logTail(root, "42", "sandcastle-issue-42-implement-42-1.log", (s) => s)).toBeNull();
  });

  it("日志目录读不了（不存在）回 null，不区分名字合不合规", () => {
    const root = tempDir();
    expect(logTail(root, "42", "gate-42-20260115-120000.log", (s) => s)).toBeNull();
  });

  it("名字超 200 字回 null", () => {
    const root = tempDir();
    writeLog(root, "gate-42-20260115-120000.log", "gate\n");
    expect(logTail(root, "42", `gate-42-20260115-120000-${"x".repeat(200)}.log`, (s) => s)).toBeNull();
  });

  it("同名的目录占位不是日志：列表只认 isFile()，回 null 不再算「已被清理」（#1053 评审）", () => {
    const root = tempDir();
    mkdirSync(join(root, ".sandcastle/logs", "gate-42-20260115-120000.log"), { recursive: true });
    expect(logTail(root, "42", "gate-42-20260115-120000.log", (s) => s)).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)(
    "在列表里但打不开（无读权限）回 { lines: [], pruned: true }——文件已被清理的口径",
    () => {
      const root = tempDir();
      writeLog(root, "gate-42-20260115-120000.log", "gate\n");
      // chmod 000 制造「列表里是普通文件、openSync EACCES」：等价于 readdir 之后文件刚被清理（ENOENT 同路）。
      // chmod 000 fakes "a regular file in the listing, openSync EACCES": the same route as a file pruned
      // right after the readdir (ENOENT rides along).
      chmodSync(join(root, ".sandcastle/logs", "gate-42-20260115-120000.log"), 0o000);
      const out = logTail(root, "42", "gate-42-20260115-120000.log", (s) => s);
      expect(out).toEqual({ lines: [], pruned: true });
    },
  );

  it("空文件回空行数组、pruned 为 false", () => {
    const root = tempDir();
    writeLog(root, "gate-42-20260115-120000.log", "");
    expect(logTail(root, "42", "gate-42-20260115-120000.log", (s) => s)).toEqual({ lines: [], pruned: false });
  });

  it("同名的符号链接不跟着读：列表只认 isFile()，回 null 不回目标文件内容（#1053 评审）", () => {
    const root = tempDir();
    const logs = join(root, ".sandcastle/logs");
    mkdirSync(logs, { recursive: true });
    // 符号链接指向带哨兵内容的文件：类型检查失守时会把它当日志读出去。 / The symlink targets a file with
    // sentinel content: with a broken type check it would be read out as the log.
    writeFileSync(join(logs, "outside.txt"), "SENTINEL-not-a-log");
    symlinkSync(join(logs, "outside.txt"), join(logs, "gate-42-20260115-120000.log"));
    const out = logTail(root, "42", "gate-42-20260115-120000.log", (s) => s);
    expect(out).toBeNull();
  });

  it.skipIf(!mkfifoOk())(
    "同名的 FIFO 不读也不挂死：立即回 null（#1053 评审）",
    () => {
      const root = tempDir();
      const logs = join(root, ".sandcastle/logs");
      mkdirSync(logs, { recursive: true });
      spawnSync("mkfifo", [join(logs, "gate-42-20260115-120000.log")]);
      // 没有 O_NONBLOCK 的同步 openSync 会在这里永远卡住（无写端），用例整体超时即挂死复现。
      // A synchronous openSync without O_NONBLOCK hangs here forever (no writer); a whole-test timeout means
      // the hang is back.
      expect(logTail(root, "42", "gate-42-20260115-120000.log", (s) => s)).toBeNull();
    },
  );
});
