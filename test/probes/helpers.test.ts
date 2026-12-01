// helpers.ts 纯逻辑的单元测试：只在宿主机上跑字符串拼装和临时仓库，不碰 podman，也不吃 SANDPIPE_PROBES 开关
//（整组跳过的是探针本体——cross-ticket / network-credentials / model-input-protected 三个真容器文件）。
// Unit tests for the pure logic in helpers.ts: host-side string assembly and temp repos only, no podman and no
// SANDPIPE_PROBES switch (what skips as a group are the probes proper — the three real-container files).
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentFor } from "../../src/models.ts";
import { worktreeGit } from "../../src/sandbox/podman.ts";
import { PROBE_VENDOR, swapClaudeTail, tempRepoWithTickets } from "./helpers.ts";

describe("swapClaudeTail", () => {
  it("保留 read/export、cat 管道和 env 前缀，只换掉尾部的 claude 命令", () => {
    const built = agentFor(PROBE_VENDOR, {}, undefined, undefined, "tok-probe").buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    const swapped = swapClaudeTail(built.command, "sleep 30");
    // 凭据注入路径必须一字不动：stdin 凭据行 → read → export → cat 管道 → env 前缀，之后才是被换上的占位程序。
    // The credential path must stay byte-for-byte: stdin credential line → read → export → cat pipe → env prefix, then the placeholder.
    expect(swapped.startsWith('IFS= read -r __c0; export GH_TOKEN="$__c0"; cat | exec ')).toBe(true);
    expect(swapped.endsWith("sleep 30")).toBe(true);
    expect(swapped).not.toContain("claude --settings");
    expect(swapped).toContain("env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY");
    // token 只走 stdin（第一行），整条命令行里不出现。
    // The token travels only over stdin (the first line) and never appears in the command line.
    expect(built.stdin?.startsWith("tok-probe\n")).toBe(true);
    expect(swapped).not.toContain("tok-probe");
  });

  it("找不到 claude 尾巴时报错，不悄悄返回原命令", () => {
    expect(() => swapClaudeTail("env FOO=1 claude -p hi", "sleep 1")).toThrow(/claude --settings/u);
  });
});

describe("tempRepoWithTickets", () => {
  it("root 是真实路径，worktreeGit 读出的 gitdir 与 .git/worktrees 下的命名对齐", () => {
    // 不需要 podman（CI 可跑）。Linux 的 tmpdir() 不是符号链接，两条断言在这里本就通过；它防的是 macOS 上
    // /var/folders 符号链接让 root 和 git 写进 .git 文件的真实路径错位（P1/P6 正控失败的根因，#428），
    // 以及以后又有人手拼 gitdir 路径、绕开生产的 worktreeGit。
    // No podman needed (CI can run it). Linux's tmpdir() isn't a symlink, so both assertions pass here anyway; what
    // it guards against is macOS's /var/folders symlink misaligning root from the real path git writes into the .git
    // file (the root cause of the P1/P6 positive-control failures, #428), and anyone hand-assembling the gitdir path
    // again instead of the production worktreeGit.
    const repo = tempRepoWithTickets(["7"]);
    try {
      expect(realpathSync(repo.root)).toBe(repo.root);
      expect(worktreeGit(repo.worktree("7")).gitWorktreeDir).toBe(join(repo.git, "worktrees", "sandcastle-issue-7"));
    } finally {
      repo.remove();
    }
  });
});
