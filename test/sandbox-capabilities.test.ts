// 沙箱能力三态检查（S01b、#230）：checkCapabilities / blockingCapabilities / formatBlocking 的纯函数行为。
import { describe, expect, it } from "vitest";
import { blockingCapabilities, checkCapabilities, formatBlocking, type CapabilityStatus as CapStatus } from "../src/sandbox/capabilities.ts";
import { resolveRunPolicy } from "../src/sandbox/policy.ts";
import { setTermLanguage } from "../src/term.ts";

const podman = { customSandbox: false, agentIdleTimeoutS: 40 * 60 };
const custom = { customSandbox: true, agentIdleTimeoutS: 40 * 60 };

// 配了测试服务的 ECS ctx（checkCapabilities 只把它们接起来，配置加载那道关在 src/services.ts：ECS 配了服务直接报错）。
// The ECS ctx with test services declared (checkCapabilities only ties them together; the config-time gate lives in src/services.ts:
// services with ECS error out at load time).
const ecs = { customSandbox: true, agentIdleTimeoutS: 40 * 60, ecs: { cpuUnits: 2048, memoryMiB: 4096 }, services: ["postgres"] };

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

  it("ECS 上各项的三态（#510、#515、#556）：cpus / memoryMb 与任务定义一致算 implemented、不一致 unsupported，stageS / ticketS / commandS implemented，network.mode internal implemented（私有子网 + 宿主机代理），pids unsupported，mounts / credentials unverified", () => {
    const policy = resolveRunPolicy({
      mode: "enforce",
      resources: { cpus: 2, memoryMb: 4096, pids: 512 },
      timeouts: { commandS: 600, stageS: 3600, ticketS: 7200 },
      mounts: { mode: "minimal" },
      network: { mode: "internal" },
      credentials: { allow: { review: ["GH_TOKEN"] } },
    });
    // 表驱动：每项一条 key、配的值和期望状态。 / Table-driven: key, the configured value and the expected status per item.
    const expected: [string, string, CapStatus][] = [
      ["resources.cpus", "2", "implemented"], // fargateSize(2, 4096) 的组合与任务定义一致。 / the fargateSize(2, 4096) combination matches the definition.
      ["resources.memoryMb", "4096", "implemented"],
      ["resources.pids", "512", "unsupported"], // ADR 0015：任务里没有 pids 限额。 / ADR 0015: no pid limit inside the task.
      ["timeouts.commandS", "600", "implemented"], // exec 超时中断 /exec、执行服务 SIGKILL 进程组（#515）。 / a timeout aborts /exec and the exec service SIGKILLs the group (#515).
      ["timeouts.stageS", "3600", "implemented"], // deadline 取消 → close → StopTask。 / the deadline cancels → close → StopTask.
      ["timeouts.ticketS", "7200", "implemented"],
      ["mounts.mode", "minimal", "unverified"],
      ["network.mode", "internal", "implemented"], // #556：私有子网、internal 安全组、不配公网 IP、宿主机白名单代理。 / private subnets, the internal group, no public IP, the host allow-list proxy.
      ["credentials.allow", "review", "unverified"],
      ["isolation.services", "postgres", "implemented"], // 同任务辅助容器（#544，ADR 0011 的 ECS 例外）。 / same-task sidecars (#544, ADR 0011's ECS exception).
    ];
    const reports = checkCapabilities(policy, ecs);
    for (const [key, value, status] of expected) {
      expect(reports).toContainEqual({ key, value, status });
    }
    expect(reports).toHaveLength(expected.length + 1); // 加 timeouts.idle。 / plus timeouts.idle.
  });

  it("ECS 上 cpus / memoryMb 与任务定义不一致算 unsupported（enforce 拒绝启动）", () => {
    const policy = resolveRunPolicy({ mode: "enforce", resources: { cpus: 1, memoryMb: 2048 } });
    const reports = checkCapabilities(policy, { ...ecs, services: [] }); // 排除服务条目，聚焦资源比对。 / No services entry; the focus is the resource comparison.
    expect(reports).toContainEqual({ key: "resources.cpus", value: "1", status: "unsupported" });
    expect(reports).toContainEqual({ key: "resources.memoryMb", value: "2048", status: "unsupported" });
    expect(blockingCapabilities(policy, reports).map((r) => r.key)).toEqual(["resources.cpus", "resources.memoryMb"]);
  });

  it("ECS 上 cpus / memoryMb 先经 fargateSize 换算再比对（#510 打回）：被取整的配置与任务定义的合法组合相等算 implemented、比组合小算 unsupported", () => {
    // #498 的自动注册把配置向上取到 Fargate 合法组合（memoryMb 3000 → 3072、cpus 1.5 → 2048 单位）；完全相等比对会把这些配置误判 unsupported。
    // #498's auto-registration rounds the config up to a legal Fargate combination (memoryMb 3000 → 3072, cpus 1.5 → 2048 units); an exact-equality comparison would misjudge them unsupported.
    const rounded = checkCapabilities(resolveRunPolicy({ mode: "enforce", resources: { cpus: 1, memoryMb: 3000 } }), { ...ecs, ecs: { cpuUnits: 1024, memoryMiB: 3072 }, services: [] });
    expect(rounded).toContainEqual({ key: "resources.cpus", value: "1", status: "implemented" });
    expect(rounded).toContainEqual({ key: "resources.memoryMb", value: "3000", status: "implemented" });
    const smaller = checkCapabilities(resolveRunPolicy({ mode: "enforce", resources: { cpus: 2, memoryMb: 4096 } }), { ...ecs, ecs: { cpuUnits: 1024, memoryMiB: 2048 }, services: [] });
    expect(smaller).toContainEqual({ key: "resources.cpus", value: "2", status: "unsupported" });
    expect(smaller).toContainEqual({ key: "resources.memoryMb", value: "4096", status: "unsupported" });
  });

  it("ECS 上只配 cpus 时 memoryMb 按 fargateSize 的默认值（4096）参与组合比对", () => {
    const policy = resolveRunPolicy({ mode: "enforce", resources: { cpus: 1 } });
    const match = checkCapabilities(policy, { ...ecs, ecs: { cpuUnits: 1024, memoryMiB: 4096 }, services: [] });
    expect(match).toContainEqual({ key: "resources.cpus", value: "1", status: "implemented" });
    const mismatch = checkCapabilities(policy, { ...ecs, ecs: { cpuUnits: 1024, memoryMiB: 2048 }, services: [] });
    expect(mismatch).toContainEqual({ key: "resources.cpus", value: "1", status: "unsupported" });
  });

  it("ECS 上配置超出 Fargate 上限时 cpus / memoryMb 算 unsupported（fail-closed，不把报错抛进报告）", () => {
    const reports = checkCapabilities(resolveRunPolicy({ mode: "enforce", resources: { cpus: 20 } }), { ...ecs, services: [] });
    expect(reports).toContainEqual({ key: "resources.cpus", value: "20", status: "unsupported" });
  });

  it("ECS 的标记缺了（cpuUnits / memoryMiB undefined）时 cpus / memoryMb 算 unsupported（fail-closed）", () => {
    const policy = resolveRunPolicy({ mode: "enforce", resources: { cpus: 2, memoryMb: 4096 } });
    const reports = checkCapabilities(policy, { ...ecs, ecs: {} });
    expect(reports).toContainEqual({ key: "resources.cpus", value: "2", status: "unsupported" });
    expect(reports).toContainEqual({ key: "resources.memoryMb", value: "4096", status: "unsupported" });
  });

  it("ECS 下没声明服务不产生 isolation.services 条目（服务项只在 ctx.ecs && ctx.services 有值时追加）", () => {
    const policy = resolveRunPolicy({ mode: "enforce", timeouts: { stageS: 3600 } });
    expect(checkCapabilities(policy, { ...ecs, services: undefined }).map((r) => r.key)).toEqual(["timeouts.idle", "timeouts.stageS"]);
    expect(checkCapabilities(policy, { ...ecs, services: [] }).map((r) => r.key)).toEqual(["timeouts.idle", "timeouts.stageS"]);
  });

  it("没配 ECS 的 provider 不产生 isolation.services 条目：Podman 和自定义 provider 的输出不变", () => {
    const policy = resolveRunPolicy({ mode: "enforce", resources: { cpus: 2 } });
    expect(checkCapabilities(policy, podman).some((r) => r.key === "isolation.services")).toBe(false);
    expect(checkCapabilities(policy, custom).some((r) => r.key === "isolation.services")).toBe(false);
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

  it("ECS 下配了测试服务：isolation.services 算 implemented（#544），enforce 不再阻断它（#510）", () => {
    const policy = resolveRunPolicy({ mode: "enforce" });
    const reports = checkCapabilities(policy, ecs);
    expect(reports).toContainEqual({ key: "isolation.services", value: "postgres", status: "implemented" });
    expect(blockingCapabilities(policy, reports).some((r) => r.key === "isolation.services")).toBe(false);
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
