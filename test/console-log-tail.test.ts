// 议题日志尾部（#1031）：按议题号 + 文件名读日志末尾 200 行（先脱敏再截断），名字不合规 / 不在目录列表
// 里回 null（404），在列表里但读不了回 pruned——file 是不可信输入，绝不拼进路径。
// The issue log tail (#1031): reads a log's last 200 lines by issue number plus file name (redact first,
// truncate after); a malformed name or one absent from the directory listing returns null (404), one present
// but unreadable returns pruned — `file` is untrusted input and is never spliced into a path.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  it("在列表里但打不开（同名的目录占位）回 { lines: [], pruned: true }——文件已被清理的口径", () => {
    const root = tempDir();
    // 用同名目录制造「列表里有、openSync 打不开」（EISDIR），等价于 readdir 之后文件被清理。
    // A same-named directory fakes "present in the listing, openSync fails" (EISDIR), standing in for a file
    // pruned right after the readdir.
    mkdirSync(join(root, ".sandcastle/logs", "gate-42-20260115-120000.log"), { recursive: true });
    const out = logTail(root, "42", "gate-42-20260115-120000.log", (s) => s);
    expect(out).toEqual({ lines: [], pruned: true });
  });

  it("空文件回空行数组、pruned 为 false", () => {
    const root = tempDir();
    writeLog(root, "gate-42-20260115-120000.log", "");
    expect(logTail(root, "42", "gate-42-20260115-120000.log", (s) => s)).toEqual({ lines: [], pruned: false });
  });
});
