// 沙箱能力三态检查（S01b、#230）：checkCapabilities / blockingCapabilities / formatBlocking 的纯函数行为。
import { describe, expect, it } from "vitest";
import { blockingCapabilities, checkCapabilities, formatBlocking } from "../src/sandbox/capabilities.ts";
import { resolveRunPolicy } from "../src/sandbox/policy.ts";
import { setTermLanguage } from "../src/term.ts";

const podman = { customSandbox: false, agentIdleTimeoutS: 40 * 60 };
const custom = { customSandbox: true, agentIdleTimeoutS: 40 * 60 };

describe("checkCapabilities", () => {
  it("timeouts.idle 总是 implemented，值取 agentIdleTimeoutS", () => {
    expect(checkCapabilities(resolveRunPolicy({}), podman)).toEqual([
      { key: "timeouts.idle", value: "2400", status: "implemented" },
    ]);
    expect(checkCapabilities(resolveRunPolicy({ mode: "enforce", resources: { memoryMb: 2048 } }), { ...podman, agentIdleTimeoutS: 600 })).toContainEqual(
      { key: "timeouts.idle", value: "600", status: "implemented" },
    );
  });

  it("Podman 上资源三项（S02）、时长三项（S03）和网络（S04b）算 implemented", () => {
    const reports = checkCapabilities(resolveRunPolicy({ mode: "enforce", resources: { cpus: 2, memoryMb: 2048, pids: 512 }, timeouts: { commandS: 600, stageS: 3600, ticketS: 7200 }, network: { mode: "internal" } }), podman);
    expect(reports).toContainEqual({ key: "resources.cpus", value: "2", status: "implemented" });
    expect(reports).toContainEqual({ key: "resources.memoryMb", value: "2048", status: "implemented" });
    expect(reports).toContainEqual({ key: "resources.pids", value: "512", status: "implemented" });
    expect(reports).toContainEqual({ key: "timeouts.commandS", value: "600", status: "implemented" });
    expect(reports).toContainEqual({ key: "timeouts.stageS", value: "3600", status: "implemented" });
    expect(reports).toContainEqual({ key: "timeouts.ticketS", value: "7200", status: "implemented" });
    expect(reports).toContainEqual({ key: "network.mode", value: "internal", status: "implemented" });
  });

  it("resources: {} 不产生条目（解析后子对象带着键、值是 undefined）", () => {
    const reports = checkCapabilities(resolveRunPolicy({ mode: "enforce", resources: {} }), podman);
    expect(reports.map((r) => r.key)).toEqual(["timeouts.idle"]);
  });

  it('mounts / network 为 "default" 时等于没配，两种 provider 都一样', () => {
    const policy = resolveRunPolicy({ mode: "enforce", mounts: { mode: "default" }, network: { mode: "default" } });
    expect(checkCapabilities(policy, podman).map((r) => r.key)).toEqual(["timeouts.idle"]);
    expect(checkCapabilities(policy, custom).map((r) => r.key)).toEqual(["timeouts.idle"]);
  });

  it("自定义 provider 上配了任一项算 unverified", () => {
    const policy = resolveRunPolicy({ mode: "enforce", resources: { cpus: 1.5 }, network: { mode: "internal" } });
    const reports = checkCapabilities(policy, custom);
    expect(reports).toContainEqual({ key: "resources.cpus", value: "1.5", status: "unverified" });
    expect(reports).toContainEqual({ key: "network.mode", value: "internal", status: "unverified" });
  });

  it("配了 credentials.allow 在默认 Podman 上 implemented（S05d2、#254 接线），enforce 不拦；自定义 sandbox 仍 unverified", () => {
    const policy = resolveRunPolicy({ mode: "enforce", credentials: { allow: { review: ["GH_TOKEN"], gate: [] } } });
    expect(checkCapabilities(policy, podman)).toContainEqual({ key: "credentials.allow", value: "review,gate", status: "implemented" });
    expect(checkCapabilities(policy, custom)).toContainEqual({ key: "credentials.allow", value: "review,gate", status: "unverified" });
    expect(blockingCapabilities(policy, checkCapabilities(policy, podman))).toEqual([]);
    expect(blockingCapabilities(policy, checkCapabilities(policy, custom)).map((r) => r.key)).toContain("credentials.allow");
  });

  it("allow 留空等于没配，不产生条目", () => {
    const policy = resolveRunPolicy({ mode: "enforce", credentials: { allow: {} } });
    expect(checkCapabilities(policy, podman).map((r) => r.key)).toEqual(["timeouts.idle"]);
  });

  it("配了 credentials.deny 与 allow 同条待遇（S05d5a、#308）：默认 Podman 上 implemented、enforce 不拦，自定义 sandbox 仍 unverified", () => {
    const policy = resolveRunPolicy({ mode: "enforce", credentials: { deny: { review: ["GH_TOKEN"], gate: [] } } });
    expect(checkCapabilities(policy, podman)).toContainEqual({ key: "credentials.deny", value: "review,gate", status: "implemented" });
    expect(checkCapabilities(policy, custom)).toContainEqual({ key: "credentials.deny", value: "review,gate", status: "unverified" });
    expect(blockingCapabilities(policy, checkCapabilities(policy, podman))).toEqual([]);
  });

  it("deny 留空等于没配，不产生条目；与 allow 同配时各一条", () => {
    const empty = resolveRunPolicy({ mode: "enforce", credentials: { deny: {} } });
    expect(checkCapabilities(empty, podman).map((r) => r.key)).toEqual(["timeouts.idle"]);
    const both = resolveRunPolicy({ mode: "enforce", credentials: { allow: { gate: [] }, deny: { review: ["GH_TOKEN"] } } });
    expect(checkCapabilities(both, podman).map((r) => r.key)).toEqual(["timeouts.idle", "credentials.allow", "credentials.deny"]);
  });
});

describe("blockingCapabilities", () => {
  it("Podman 上资源限额、时长、网络和 credentials.allow 都不阻断；自定义 provider 上 credentials.allow：enforce 阻断、compat 不阻断", () => {
    const limits = resolveRunPolicy({ mode: "enforce", resources: { memoryMb: 2048 }, timeouts: { commandS: 600 }, network: { mode: "internal" }, credentials: { allow: { review: [] } } });
    expect(blockingCapabilities(limits, checkCapabilities(limits, podman))).toEqual([]);
    const enforce = resolveRunPolicy({ mode: "enforce", credentials: { allow: { review: [] } } });
    expect(blockingCapabilities(enforce, checkCapabilities(enforce, custom))).toEqual([
      { key: "credentials.allow", value: "review", status: "unverified" },
    ]);
    const compat = resolveRunPolicy({ mode: "compat", credentials: { allow: { review: [] } } });
    expect(blockingCapabilities(compat, checkCapabilities(compat, custom))).toEqual([]);
  });

  it("不配 runPolicy 不阻断", () => {
    const policy = resolveRunPolicy(undefined);
    expect(blockingCapabilities(policy, checkCapabilities(policy, podman))).toEqual([]);
  });

  it("自定义 provider 上任一项 unverified，enforce 阻断", () => {
    const policy = resolveRunPolicy({ mode: "enforce", timeouts: { commandS: 60 } });
    expect(blockingCapabilities(policy, checkCapabilities(policy, custom))).toEqual([
      { key: "timeouts.commandS", value: "60", status: "unverified" },
    ]);
  });

  it("enforce 什么都不配不阻断（timeouts.idle 是 implemented）", () => {
    const policy = resolveRunPolicy({ mode: "enforce" });
    expect(blockingCapabilities(policy, checkCapabilities(policy, podman))).toEqual([]);
    expect(blockingCapabilities(policy, checkCapabilities(policy, custom))).toEqual([]);
  });
});

describe("formatBlocking", () => {
  it("中文文案：第一行总述、每项一行、最后一行提示", () => {
    const lines = formatBlocking([
      { key: "resources.memoryMb", value: "2048", status: "unsupported" },
      { key: "network.mode", value: "internal", status: "unverified" },
    ]).split("\n");
    expect(lines[0]).toBe("runPolicy 为 enforce，但有 2 项运行策略落实不了，拒绝启动");
    expect(lines[1]).toBe("resources.memoryMb = 2048：不支持");
    expect(lines[2]).toBe("network.mode = internal：未验证");
    expect(lines.at(-1)).toBe('把 runPolicy.mode 改成 "compat"，或删掉上面这些配置项再启动');
  });

  it("英文文案", () => {
    setTermLanguage("en", {});
    try {
      const lines = formatBlocking([{ key: "resources.memoryMb", value: "2048", status: "unsupported" }]).split("\n");
      expect(lines[0]).toBe("runPolicy is enforce, but 1 run policy item can't be honored — refusing to start");
      expect(lines[1]).toBe("resources.memoryMb = 2048: unsupported");
      expect(lines.at(-1)).toBe('Set runPolicy.mode to "compat", or remove the fields above before starting');
    } finally {
      setTermLanguage("zh", {});
    }
  });
});
