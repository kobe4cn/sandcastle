// src/sandbox/ecs-token-file.ts（#553，方案 A）的测试：目录认 XDG_STATE_HOME、没设回退 ~/.local/state、目录 0700
// 文件 0600（先写临时文件再 rename）、读不存在的文件返回 undefined、删不存在的文件只打一行中英警告、
// taskIdOf 拒绝带 .. 或 / 的值（路径穿越）。
// Tests for src/sandbox/ecs-token-file.ts (#553, option A): the directory honors XDG_STATE_HOME and falls back to
// ~/.local/state; directory 0700, file 0600 (temp file then rename); reading an absent file returns undefined; removing
// an absent file only logs one zh/en warning; taskIdOf rejects values carrying .. or / (path traversal).
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readEcsToken, removeEcsToken, taskIdOf, tokenDir, writeEcsToken } from "../src/sandbox/ecs-token-file.ts";
import { setTermLanguage } from "../src/term.ts";

beforeEach(() => {
  setTermLanguage("zh", {});
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 每条用例一个空的 XDG_STATE_HOME。 / A fresh empty XDG_STATE_HOME per case. */
function stateEnv(): NodeJS.ProcessEnv {
  const d = mkdtempSync(join(tmpdir(), "ecs-token-state-"));
  dirs.push(d);
  return { XDG_STATE_HOME: d };
}

describe("tokenDir", () => {
  it("认 XDG_STATE_HOME；没设或空串回退 ~/.local/state；指向 sandpipe/ecs-tokens", () => {
    expect(tokenDir({ XDG_STATE_HOME: "/xdg" })).toBe(join("/xdg", "sandpipe", "ecs-tokens"));
    expect(tokenDir({ XDG_STATE_HOME: "" }).startsWith(join(homedir(), ".local", "state", "sandpipe", "ecs-tokens"))).toBe(true);
    expect(tokenDir({}).startsWith(join(homedir(), ".local", "state", "sandpipe", "ecs-tokens"))).toBe(true);
  });
});

describe("taskIdOf", () => {
  it("取任务 ARN 的最后一段", () => {
    expect(taskIdOf("arn:aws:ecs:ap-southeast-2:123:task/sandpipe/abc")).toBe("abc");
  });
  it("拒绝带 .. 或 / 的值：没有斜段的 ARN、空串、以 .. 结尾的 ARN 都抛错", () => {
    expect(() => taskIdOf("arn:old")).toThrow("取不出任务 ID");
    expect(() => taskIdOf("")).toThrow();
    expect(() => taskIdOf("arn:aws:ecs:1:2:task/sandpipe/..")).toThrow();
    expect(() => taskIdOf("arn:aws:ecs:1:2:task/sandpipe/a.b")).toThrow();
  });
});

describe("writeEcsToken / readEcsToken / removeEcsToken", () => {
  it("写入后目录 0700、文件 0600，内容就是令牌；读回相同；删除后文件不在", () => {
    const env = stateEnv();
    writeEcsToken("abc", "sekret", env);
    const dir = tokenDir(env);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const file = join(dir, "abc");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("sekret");
    expect(readEcsToken("abc", env)).toBe("sekret");
    // 临时文件已经 rename 走了，目录里只有任务 ID 一个文件。 / The temp file was renamed away; the directory holds exactly the task-ID file.
    expect(readdirSync(dir)).toEqual(["abc"]);
    removeEcsToken("abc", env);
    expect(readEcsToken("abc", env)).toBeUndefined();
  });

  it("读不存在的文件返回 undefined（不抛）", () => {
    expect(readEcsToken("nope", stateEnv())).toBeUndefined();
  });

  it("删不存在的文件只打一行中文警告，不抛", () => {
    const env = stateEnv();
    const warns: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((m: string) => void warns.push(m));
    try {
      removeEcsToken("nope", env);
    } finally {
      spy.mockRestore();
    }
    expect(warns.join("\n")).toContain(join(env.XDG_STATE_HOME as string, "sandpipe", "ecs-tokens", "nope"));
    expect(warns.join("\n")).toContain("删不掉");
  });

  it("英文文案：删不存在的文件警告是英文", () => {
    setTermLanguage("en", {});
    try {
      const warns: string[] = [];
      const spy = vi.spyOn(console, "warn").mockImplementation((m: string) => void warns.push(m));
      try {
        removeEcsToken("nope", stateEnv());
      } finally {
        spy.mockRestore();
      }
      expect(warns.join("\n")).toContain("couldn't be removed");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});
