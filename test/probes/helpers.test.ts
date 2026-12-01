// helpers.ts 纯逻辑的单元测试：只在宿主机上跑字符串拼装，不碰 podman，也不吃 SANDPIPE_PROBES 开关
//（整组跳过的是探针本体——cross-ticket / network-credentials 两个真容器文件）。
// Unit tests for the pure logic in helpers.ts: host-side string assembly only, no podman and no SANDPIPE_PROBES
// switch (what skips as a group are the probes proper — the two real-container files).
import { describe, expect, it } from "vitest";
import { agentFor, type Profile } from "../../src/models.ts";
import { swapClaudeTail } from "./helpers.ts";

// P4 用的 thirdParty 档案：agentFor 在这条分支不读宿主机的真 .sandcastle/.env（探针绝不读真凭据）。
// The thirdParty profile P4 uses: on this branch agentFor never reads the host's real .sandcastle/.env (probes never touch real credentials).
const vendor: Profile = {
  name: "probe-vendor",
  model: "probe-model",
  env: { ANTHROPIC_BASE_URL: "https://probe.invalid/api", ANTHROPIC_AUTH_TOKEN: "probe-vendor-key", ANTHROPIC_DEFAULT_HAIKU_MODEL: "probe-haiku" },
  thirdParty: true,
  limitPattern: /quota exceeded/i,
};

describe("swapClaudeTail", () => {
  it("保留 read/export、cat 管道和 env 前缀，只换掉尾部的 claude 命令", () => {
    const built = agentFor(vendor, {}, undefined, undefined, "tok-probe").buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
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
