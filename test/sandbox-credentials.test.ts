// 阶段凭据清单（S05d1、#253；deny 是 S05d5a、#308）：phaseCredentials 的纯函数行为——allow 写了的阶段只拿
// 列出的键、没写的阶段拿全集，deny 写了的阶段从本该拿到的键里再去掉列出的键（deny 优先于 allow）、
// 容器级 env 只留所有阶段都允许的键。
import { describe, expect, it } from "vitest";
import { CREDENTIAL_PHASES, phaseCredentials } from "../src/sandbox/credentials.ts";
import { resolveRunPolicy } from "../src/sandbox/policy.ts";

// 凭据全集按字母序写好，省得每个断言都重排一遍（phaseCredentials 的输出都是排序、去重过的）。
// The full credential set written alphabetically, sparing every assertion a re-sort (phaseCredentials outputs are sorted and deduped).
const ALL = ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"];

describe("CREDENTIAL_PHASES", () => {
  it("是 models.ts 的 PHASES 加 gate（gate 不进 PHASES，免得 models.json 要配 phases.gate）", () => {
    expect([...CREDENTIAL_PHASES]).toEqual(["prep", "implement", "review", "revise", "fix", "rebase", "re-review", "gate"]);
  });
});

describe("phaseCredentials", () => {
  it("不配 credentials：每个阶段都是全集，容器级可留的键也是全集（与现在一致）", () => {
    for (const policy of [resolveRunPolicy(undefined), resolveRunPolicy({}), resolveRunPolicy({ credentials: {} }), resolveRunPolicy({ credentials: { allow: {} } }), resolveRunPolicy({ credentials: { deny: {} } })]) {
      const r = phaseCredentials(policy, ALL);
      expect(Object.keys(r.byPhase)).toEqual([...CREDENTIAL_PHASES]);
      for (const phase of CREDENTIAL_PHASES) expect(r.byPhase[phase]).toEqual(ALL);
      expect(r.containerKeys).toEqual(ALL);
    }
  });

  it("只配 review：review 只拿列出的键、其余阶段拿全集，容器级只剩 review 允许的键", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { review: ["GH_TOKEN"] } } }), ALL);
    expect(r.byPhase.review).toEqual(["GH_TOKEN"]);
    for (const phase of CREDENTIAL_PHASES) {
      if (phase !== "review") expect(r.byPhase[phase], phase).toEqual(ALL);
    }
    expect(r.containerKeys).toEqual(["GH_TOKEN"]);
  });

  it("配 gate 为空数组：gate 一个键都拿不到，容器级可留的键是空", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { gate: [] } } }), ALL);
    expect(r.byPhase.gate).toEqual([]);
    expect(r.byPhase.review).toEqual(ALL);
    expect(r.containerKeys).toEqual([]);
  });

  it("多个阶段的交集决定容器级可留的键", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { review: ["GH_TOKEN", "ANTHROPIC_AUTH_TOKEN"], gate: ["GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] } } }), ALL);
    expect(r.containerKeys).toEqual(["GH_TOKEN"]);
    expect(r.byPhase.implement).toEqual(ALL);
  });

  it("清单里列了全集之外的键：忽略、不报错", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { review: ["GH_TOKEN", "NOT_IN_SET"] } } }), ALL);
    expect(r.byPhase.review).toEqual(["GH_TOKEN"]);
    expect(r.containerKeys).toEqual(["GH_TOKEN"]);
  });

  it("键列表排序、去重：全集和清单里的重复键都只出现一次且按字母序", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { review: ["ZZ", "GH_TOKEN", "GH_TOKEN"] } } }), ["GH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "GH_TOKEN"]);
    expect(r.byPhase.prep).toEqual(["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN"]);
    expect(r.byPhase.review).toEqual(["GH_TOKEN"]);
    expect(r.containerKeys).toEqual(["GH_TOKEN"]);
  });

  it("只配 deny：写了的阶段去掉列出的键、其余阶段拿全集，容器级只剩去掉后的交集（S05d5a、#308）", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { deny: { review: ["GH_TOKEN"] } } }), ALL);
    expect(r.byPhase.review).toEqual(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
    for (const phase of CREDENTIAL_PHASES) {
      if (phase !== "review") expect(r.byPhase[phase], phase).toEqual(ALL);
    }
    expect(r.containerKeys).toEqual(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("deny 和 allow 同时写：deny 从 allow 算出的集合里再去掉，deny 优先", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { review: ["GH_TOKEN", "ANTHROPIC_AUTH_TOKEN"] }, deny: { review: ["GH_TOKEN"] } } }), ALL);
    expect(r.byPhase.review).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    expect(r.byPhase.implement).toEqual(ALL);
    expect(r.containerKeys).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
  });

  it("allow 收窄一个阶段、deny 收窄另一个阶段：容器级取两者的交集（可以为空）", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { review: ["GH_TOKEN"] }, deny: { gate: ["GH_TOKEN"] } } }), ALL);
    expect(r.byPhase.review).toEqual(["GH_TOKEN"]);
    expect(r.byPhase.gate).toEqual(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(r.containerKeys).toEqual([]);
  });

  it("deny 列了全集之外的键：忽略、不报错（该阶段照旧拿本该拿到的键）", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { deny: { review: ["NOT_IN_SET"] } } }), ALL);
    expect(r.byPhase.review).toEqual(ALL);
    expect(r.containerKeys).toEqual(ALL);
  });

  it("deny 配成空数组等于没配，该阶段拿全集", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { deny: { gate: [] } } }), ALL);
    expect(r.byPhase.gate).toEqual(ALL);
    expect(r.containerKeys).toEqual(ALL);
  });
});
