import { describe, expect, it } from "vitest";
import { resolveRunPolicy } from "../src/sandbox/policy.ts";
import { resolveProject, type ProjectProfile } from "../src/profile.ts";
import { setTermLanguage } from "../src/term.ts";

const minimal: ProjectProfile = {
  install: { onSandboxReady: "npm ci" },
  isolation: { env: (id) => ({ RUN: id }) },
  gate: { script: ({ baseRef }) => `echo ${baseRef}`, testFile: /test\/\S+\.test\.ts/, typecheck: "npm run typecheck" },
};

describe("resolveRunPolicy", () => {
  it("不配 runPolicy 时等于 { mode: \"compat\" }", () => {
    expect(resolveRunPolicy(undefined)).toEqual({ mode: "compat" });
  });

  it("空对象只填默认 mode", () => {
    expect(resolveRunPolicy({})).toEqual({ mode: "compat" });
  });

  it("合法全量：原样保留并填上默认 mode", () => {
    const full = {
      mode: "enforce",
      resources: { cpus: 1.5, memoryMb: 2048, pids: 512 },
      timeouts: { commandS: 60, stageS: 1800, ticketS: 7200 },
      mounts: { mode: "minimal" },
      network: { mode: "internal" },
      credentials: { allow: { review: ["GH_TOKEN"], gate: [] }, deny: { "re-review": ["GH_TOKEN"] } },
    };
    expect(resolveRunPolicy(full)).toEqual(full);
  });

  it("子对象留空也合法", () => {
    expect(resolveRunPolicy({ resources: {}, timeouts: {}, mounts: {}, network: {}, credentials: {} })).toEqual({
      mode: "compat",
      resources: {},
      timeouts: {},
      mounts: {},
      network: {},
      credentials: {},
    });
  });

  it("credentials.allow 的阶段集合含 gate，空数组合法", () => {
    expect(resolveRunPolicy({ credentials: { allow: { gate: [], "re-review": ["GH_TOKEN"] } } })).toEqual({
      mode: "compat",
      credentials: { allow: { gate: [], "re-review": ["GH_TOKEN"] } },
    });
  });

  it("credentials.deny 与 allow 同形状，可与 allow 同时写（S05d5a、#268 决定 3-a）", () => {
    expect(resolveRunPolicy({ credentials: { deny: { review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] } } })).toEqual({
      mode: "compat",
      credentials: { deny: { review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] } },
    });
    expect(resolveRunPolicy({ credentials: { allow: { gate: [] }, deny: { gate: ["GH_TOKEN"] } } })).toEqual({
      mode: "compat",
      credentials: { allow: { gate: [] }, deny: { gate: ["GH_TOKEN"] } },
    });
  });

  // 每类非法值一条：未知键、枚举不认识、数值不是正整数（cpus 不是正数）。
  const bad: [string, unknown, string][] = [
    ["runPolicy 不是对象", "compat", "runPolicy 要是对象"],
    ["顶层未知键", { foo: 1 }, "runPolicy.foo"],
    ["resources 未知键", { resources: { diskGb: 1 } }, "runPolicy.resources.diskGb"],
    ["timeouts 未知键", { timeouts: { idleS: 1 } }, "runPolicy.timeouts.idleS"],
    ["mounts 未知键", { mounts: { writable: true } }, "runPolicy.mounts.writable"],
    ["network 未知键", { network: { proxy: "x" } }, "runPolicy.network.proxy"],
    ["mode 不认识", { mode: "strict" }, "runPolicy.mode"],
    ["mounts.mode 不认识", { mounts: { mode: "ro" } }, "runPolicy.mounts.mode"],
    ["network.mode 不认识", { network: { mode: "open" } }, "runPolicy.network.mode"],
    ["memoryMb 是小数", { resources: { memoryMb: 2048.5 } }, "runPolicy.resources.memoryMb"],
    ["memoryMb 是 0", { resources: { memoryMb: 0 } }, "runPolicy.resources.memoryMb"],
    ["cpus 是 0", { resources: { cpus: 0 } }, "runPolicy.resources.cpus"],
    ["pids 是负数", { resources: { pids: -1 } }, "runPolicy.resources.pids"],
    ["commandS 是 0", { timeouts: { commandS: 0 } }, "runPolicy.timeouts.commandS"],
    ["stageS 是小数", { timeouts: { stageS: 1.5 } }, "runPolicy.timeouts.stageS"],
    ["ticketS 是负数", { timeouts: { ticketS: -60 } }, "runPolicy.timeouts.ticketS"],
    ["resources 不是对象", { resources: 2 }, "runPolicy.resources 要是对象"],
    ["credentials 不是对象", { credentials: [] }, "runPolicy.credentials 要是对象"],
    ["credentials 未知键", { credentials: { blocklist: { review: ["GH_TOKEN"] } } }, "runPolicy.credentials.blocklist"],
    ["credentials.allow 不是对象", { credentials: { allow: ["GH_TOKEN"] } }, "runPolicy.credentials.allow 要是对象"],
    ["credentials.allow 未知阶段", { credentials: { allow: { deploy: ["GH_TOKEN"] } } }, "runPolicy.credentials.allow.deploy"],
    ["credentials.allow.review 不是数组", { credentials: { allow: { review: "GH_TOKEN" } } }, "runPolicy.credentials.allow.review 要是字符串数组"],
    ["credentials.allow.gate 数组里有非字符串", { credentials: { allow: { gate: ["GH_TOKEN", 1] } } }, "runPolicy.credentials.allow.gate 要是字符串数组"],
    ["credentials.deny 不是对象", { credentials: { deny: ["GH_TOKEN"] } }, "runPolicy.credentials.deny 要是对象"],
    ["credentials.deny 未知阶段", { credentials: { deny: { deploy: ["GH_TOKEN"] } } }, "runPolicy.credentials.deny.deploy"],
    ["credentials.deny.review 不是数组", { credentials: { deny: { review: "GH_TOKEN" } } }, "runPolicy.credentials.deny.review 要是字符串数组"],
    ["credentials.deny.gate 数组里有非字符串", { credentials: { deny: { gate: ["GH_TOKEN", 1] } } }, "runPolicy.credentials.deny.gate 要是字符串数组"],
  ];
  it.each(bad)("%s：报带前缀和字段路径的配置错误", (_name, raw, fragment) => {
    expect(() => resolveRunPolicy(raw)).toThrow("sandcastle.config.ts");
    expect(() => resolveRunPolicy(raw)).toThrow(fragment);
  });

  it("英文文案", () => {
    setTermLanguage("en", {});
    try {
      expect(() => resolveRunPolicy({ mode: "strict" })).toThrow('runPolicy.mode must be "compat" or "enforce"');
      expect(() => resolveRunPolicy({ resources: { memoryMb: 0 } })).toThrow("runPolicy.resources.memoryMb must be a positive integer");
      expect(() => resolveRunPolicy({ credentials: { allow: { review: "GH_TOKEN" } } })).toThrow("runPolicy.credentials.allow.review must be an array of strings");
      expect(() => resolveRunPolicy({ credentials: { deny: { deploy: ["GH_TOKEN"] } } })).toThrow("runPolicy.credentials.deny.deploy is an unknown field");
    } finally {
      setTermLanguage("zh", {});
    }
  });
});

describe("resolveProject 的 runPolicy", () => {
  it("不配 runPolicy 时取默认 compat", () => {
    expect(resolveProject(minimal).runPolicy).toEqual({ mode: "compat" });
  });

  it("合法配置原样解析", () => {
    expect(resolveProject({ ...minimal, runPolicy: { mode: "enforce", resources: { cpus: 2 } } }).runPolicy).toEqual({
      mode: "enforce",
      resources: { cpus: 2 },
    });
  });

  it("无效值报带 sandcastle.config.ts 前缀的配置错误", () => {
    expect(() =>
      resolveProject({ ...minimal, runPolicy: { resources: { memoryMb: 0 } } } as unknown as ProjectProfile),
    ).toThrow(/sandcastle\.config\.ts.*runPolicy\.resources\.memoryMb/);
  });
});

describe("resolveProject 的 redactOutput", () => {
  it("不配 redactOutput 时取默认 true", () => {
    expect(resolveProject(minimal).redactOutput).toBe(true);
  });

  it("配 false 时得到 false", () => {
    expect(resolveProject({ ...minimal, redactOutput: false }).redactOutput).toBe(false);
  });
});
