// 命令行入口：在项目外运行时只打一行提示，不打源码行和堆栈。
// CLI entry: outside a project it prints a one-line message, not the source line and stack.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const runCli = (args: string[], env: Record<string, string> = {}, cwd = dir) =>
  spawnSync(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SANDPIPE_LANG: "en", ...env },
  });

/** 新临时目录，可带一份 .sandcastle/.env（notify 的 URL 只从这里或宿主机同名变量读）。 / A fresh temp directory, optionally with a .sandcastle/.env (notify's URL is read only from there or the host's same-named variable). */
const withEnvFile = (value: string): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-cli-"));
  mkdirSync(join(d, ".sandcastle"), { recursive: true });
  writeFileSync(join(d, ".sandcastle", ".env"), `SANDPIPE_NOTIFY_WEBHOOK=${value}\n`);
  return d;
};

describe("在项目外运行", () => {
  it("run 只打找不到配置的提示，退出码 1，不带堆栈", () => {
    const r = runCli(["run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts not found: run in the project root/m);
    expect(r.stderr).toContain("SANDPIPE_DEBUG=1");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);

  it("SANDPIPE_DEBUG=1 时打完整堆栈", () => {
    const r = runCli(["run"], { SANDPIPE_DEBUG: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/\n\s+at /);
  }, 30_000);

  it("run 出错时项目外没有 .sandcastle/.env、环境里没配 webhook：不发 crashed 通知，退出码 1、输出不变", () => {
    const r = runCli(["run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts not found: run in the project root/m);
    expect(r.stderr).toContain("SANDPIPE_DEBUG=1");
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(r.stderr).not.toContain("Notify webhook");
  }, 30_000);

  it("run 出错时发 crashed 通知：.env 里配了坏 URL 时发不出去，只多一行警告，照常退出码 1、错误输出不变", () => {
    // 坏 URL 在 fetch 解析就失败，不连网；这条警告只有 crashed 通知真的去发了才会出现。
    // A broken URL fails at fetch's URL parsing, no network; this warning appears only when the crashed notification was actually attempted.
    const r = runCli(["run"], {}, withEnvFile("not a url"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Notify webhook failed");
    expect(r.stderr).toMatch(/^✗ .*sandcastle\.config\.ts not found: run in the project root/m);
    expect(r.stderr).toContain("SANDPIPE_DEBUG=1");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);
});

// 只读运维命令（S10b，#279）：在空临时目录（runCli 的默认 cwd）也要能跑——不连 forge、不加载项目配置，
// 本地文件全缺按「没有」；退出码 status / runs 是 0，inspect 找不到交付是 1。
// The read-only ops commands (S10b, #279) must run in an empty temp directory (runCli's default cwd) — no forge,
// no project config; missing local files count as "none"; status / runs exit 0, an unknown delivery exits 1.
describe("只读运维命令", () => {
  it("status 在本地文件全缺的目录里退出码 0、不报堆栈，输出按「没有」显示（验收标准 2）", () => {
    const r = runCli(["status"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("Local view");
    expect(r.stdout).toContain("No lease");
    expect(r.stdout).toContain("(no local state)");
  }, 30_000);

  it("runs 在本地文件全缺的目录里退出码 0、不报堆栈（验收标准 2）", () => {
    const r = runCli(["runs"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("(no history)");
  }, 30_000);

  it("inspect 不存在的交付 ID：退出码 1、提示不带堆栈（验收标准 2）", () => {
    const r = runCli(["inspect", "258-20990101000000"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("No local record of delivery 258-20990101000000");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);

  it("--help 中英两份都列出 status / runs / inspect / report / cancel / retry / resume / gc（验收标准 3）", () => {
    const en = runCli(["--help"]);
    for (const cmd of ["sandpipe status", "sandpipe runs", "sandpipe inspect", "sandpipe report", "sandpipe cancel <delivery id>", "sandpipe retry <delivery id>", "sandpipe resume <delivery id>", "sandpipe gc [--dry-run]", "sandpipe promote <branch>", "sandpipe todo"]) expect(en.stdout).toContain(cmd);
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    for (const cmd of ["sandpipe status", "sandpipe runs", "sandpipe inspect <交付 ID>", "sandpipe report [<议题号>]", "sandpipe cancel <交付 ID>", "sandpipe retry <交付 ID>", "sandpipe resume <交付 ID>", "sandpipe gc [--dry-run]", "sandpipe promote <分支>", "sandpipe todo"]) expect(zh.stdout).toContain(cmd);
    expect(zh.stdout).toContain("只读汇总");
  }, 30_000);

  it("--help 中英两份都列出 limits，子命令接得通：空目录列出「没有限额记录」退出码 0（#634 验收标准 1）", () => {
    const en = runCli(["--help"]);
    expect(en.stdout).toContain("sandpipe limits [clear [<profile>]]");
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    expect(zh.stdout).toContain("sandpipe limits [clear [<档案>]]");
    const r = runCli(["limits"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("No limit records");
  }, 30_000);

  it("--help 中英两份都列出 sandpipe ui（#682 验收标准 1）", () => {
    const en = runCli(["--help"]);
    expect(en.stdout).toContain("sandpipe ui [--port <port>]");
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    expect(zh.stdout).toContain("sandpipe ui [--port <端口>]");
  }, 30_000);

  it("--help 的 --scope 说明中英两份都列出 label / assignee 写法、逗号「且」和没指派人也接（验收标准 1、2）", () => {
    const en = runCli(["--help"]);
    for (const part of ["label:<name>", "assignee:<login>", "assignee:@me", "unassigned"]) expect(en.stdout).toContain(part);
    const zh = runCli(["--help"], { SANDPIPE_LANG: "zh" });
    for (const part of ["label:<标签名>", "assignee:<登录名>", "assignee:@me", "没指派人", "且"]) expect(zh.stdout).toContain(part);
  }, 30_000);

  it("cancel 不存在的交付 ID：退出码 1、提示不带堆栈、不写任何文件（验收标准 1）", () => {
    const r = runCli(["cancel", "258-20990101000000"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("No local record of delivery 258-20990101000000");
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);

  // retry / resume（S10d，#281）：和 cancel 同一条 CLI 接线——找不到交付退出码 1、不写任何文件。
  // retry / resume (S10d, #281): wired through the CLI the same way as cancel — an unknown delivery exits 1 and writes nothing.
  it("retry / resume 不存在的交付 ID：退出码 1、提示不带堆栈、不写任何文件（验收标准 2）", () => {
    for (const cmd of ["retry", "resume"]) {
      const r = runCli([cmd, "258-20990101000000"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("No local record of delivery 258-20990101000000");
      expect(r.stderr).not.toMatch(/\n\s+at /);
      expect(readdirSync(dir)).toEqual([]);
    }
  }, 60_000);

  it("report 非数字议题号退出码 1，空目录退出码 0 并提示没有数据（验收标准 1）", () => {
    const bad = runCli(["report", "abc"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("must be digits");
    expect(bad.stderr).not.toMatch(/\n\s+at /);
    const empty = runCli(["report"]);
    expect(empty.status).toBe(0);
    expect(empty.stderr).toBe("");
    expect(empty.stdout).toContain("No local data to report");
  }, 30_000);

  it("gc --dry-run 在本地文件全缺的目录里退出码 0、不报堆栈、不写任何文件（验收标准 2）", () => {
    const r = runCli(["gc", "--dry-run"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    // 空目录读不到项目配置，容器这一类打一行跳过（stdout），其余按「没有」处理。
    // An empty directory's unreadable project config skips the container kind with one stdout line; the rest counts as "none".
    expect(r.stdout).toContain("Skipping containers");
    expect(r.stdout).toContain("Nothing to reclaim");
    expect(readdirSync(dir)).toEqual([]);
  }, 30_000);
});
