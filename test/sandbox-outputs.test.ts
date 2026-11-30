import { execSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PULL_CMD, pullOutputs } from "../src/sandbox/outputs.ts";

/** 在一个假 worktree 里真跑 PULL_CMD（sh + tar + base64），模拟远程沙箱的 exec。 / Runs PULL_CMD for real (sh + tar + base64) in a fake worktree, standing in for a remote sandbox's exec. */
const execIn = (cwd: string) => async (command: string) => ({ stdout: execSync(command, { cwd, shell: "/bin/sh" }).toString(), exitCode: 0 });

describe("pullOutputs（S13，#216）", () => {
  it("取回 .pr-notes 和 .browser-check，布局和 worktree 一致；别的文件不取", async () => {
    const wt = mkdtempSync(join(tmpdir(), "wt-"));
    mkdirSync(join(wt, ".pr-notes"));
    writeFileSync(join(wt, ".pr-notes", "验收说明.md"), "notes\n");
    mkdirSync(join(wt, ".browser-check"));
    writeFileSync(join(wt, ".browser-check", "01-home.png"), Buffer.from([137, 80, 78, 71]));
    writeFileSync(join(wt, "secret.txt"), "x");
    const dir = await pullOutputs(execIn(wt));
    expect(readFileSync(join(dir, ".pr-notes", "验收说明.md"), "utf8")).toBe("notes\n");
    expect(readFileSync(join(dir, ".browser-check", "01-home.png"))).toEqual(Buffer.from([137, 80, 78, 71]));
    expect(existsSync(join(dir, "secret.txt"))).toBe(false);
    expect(existsSync(join(dir, ".outputs.tgz"))).toBe(false);
  });

  it("没有产出、命令失败、输出不是归档：返回空目录，不抛", async () => {
    const empty = mkdtempSync(join(tmpdir(), "wt-"));
    expect(execSync(PULL_CMD, { cwd: empty, shell: "/bin/sh" }).toString()).toBe("");
    const a = await pullOutputs(execIn(empty));
    expect(existsSync(join(a, ".pr-notes"))).toBe(false);
    const b = await pullOutputs(async () => ({ stdout: "", exitCode: 1 }));
    expect(existsSync(join(b, ".pr-notes"))).toBe(false);
    const c = await pullOutputs(async () => {
      throw new Error("gone");
    });
    expect(existsSync(join(c, ".pr-notes"))).toBe(false);
    const d = await pullOutputs(async () => ({ stdout: "bm90IGEgdGFy", exitCode: 0 }));
    expect(existsSync(join(d, ".pr-notes"))).toBe(false);
  });

  it("归档里的符号链接被删掉（不能借它读宿主机文件）", async () => {
    const wt = mkdtempSync(join(tmpdir(), "wt-"));
    mkdirSync(join(wt, ".browser-check"));
    symlinkSync("/etc/hosts", join(wt, ".browser-check", "RESULT.md"));
    writeFileSync(join(wt, ".browser-check", "ok.txt"), "ok");
    const dir = await pullOutputs(execIn(wt));
    expect(existsSync(join(dir, ".browser-check", "ok.txt"))).toBe(true);
    expect(() => lstatSync(join(dir, ".browser-check", "RESULT.md"))).toThrow();
  });
});
