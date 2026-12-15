// 阶段凭据清单（S05d1、#253；deny 是 S05d5a、#308）：phaseCredentials 的纯函数行为——allow 写了的阶段只拿
// 列出的键、没写的阶段拿全集，deny 写了的阶段从本该拿到的键里再去掉列出的键（deny 优先于 allow）、
// 容器级 env 只留所有阶段都允许的键。
import { describe, expect, it } from "vitest";
import { acceptCredentials, blankedTokenEnv, CREDENTIAL_PHASES, gateCredentialKeys, phaseCredentials, PLATFORM_TOKEN_KEYS } from "../src/sandbox/credentials.ts";
import { gateCredentialCommand } from "../src/shell.ts";
import { resolveRunPolicy } from "../src/sandbox/policy.ts";

// 凭据全集按字母序写好，省得每个断言都重排一遍（phaseCredentials 的输出都是排序、去重过的）。
// The full credential set written alphabetically, sparing every assertion a re-sort (phaseCredentials outputs are sorted and deduped).
const ALL = ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"];

describe("CREDENTIAL_PHASES", () => {
  it("是 models.ts 的 PHASES 加 gate（gate 不进 PHASES，免得 models.json 要配 phases.gate）", () => {
    expect([...CREDENTIAL_PHASES]).toEqual(["prep", "implement", "verify", "review", "revise", "fix", "rebase", "re-review", "accept", "gate"]);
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

  it("配了 accept：accept 出现在 byPhase 里，只拿列出的键（#706）", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { accept: ["GH_TOKEN", "ANTHROPIC_AUTH_TOKEN"] } } }), ALL);
    expect(r.byPhase.accept).toEqual(["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN"]);
    for (const phase of CREDENTIAL_PHASES) {
      if (phase !== "accept") expect(r.byPhase[phase], phase).toEqual(ALL);
    }
    // accept 收窄了容器级可留的键：只剩 accept 也允许的键
    expect(r.containerKeys).toEqual(["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN"]);
  });

  it("verify 没写时继承 implement 的 allow / deny（ADR 0019，与模型档案的回退同口径）", () => {
    const allow = phaseCredentials(resolveRunPolicy({ credentials: { allow: { implement: ["GH_TOKEN"] } } }), ALL);
    expect(allow.byPhase.verify).toEqual(["GH_TOKEN"]);
    expect(allow.byPhase.review).toEqual(ALL);
    const deny = phaseCredentials(resolveRunPolicy({ credentials: { allow: { implement: ["GH_TOKEN", "ANTHROPIC_AUTH_TOKEN"] }, deny: { implement: ["GH_TOKEN"] } } }), ALL);
    expect(deny.byPhase.verify).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    expect(deny.byPhase.prep).toEqual(ALL);
  });

  it("verify 写了自己的清单（含空数组）就不继承 implement", () => {
    const r = phaseCredentials(resolveRunPolicy({ credentials: { allow: { implement: ["GH_TOKEN"], verify: ["CLAUDE_CODE_OAUTH_TOKEN"] } } }), ALL);
    expect(r.byPhase.verify).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(phaseCredentials(resolveRunPolicy({ credentials: { allow: { implement: ["GH_TOKEN"], verify: [] } } }), ALL).byPhase.verify).toEqual([]);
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

describe("acceptCredentials", () => {
  // accept 阶段的清单无论配没配 runPolicy.credentials 都给（#706、ADR 0017）：键取全集或 byPhase.accept，再去掉 forge 的
  // token 键和所有已知平台 token 键（#713）。
  // The accept phase always gets a list, with or without runPolicy.credentials (#706, ADR 0017): the full set or
  // byPhase.accept, minus the forge's token key and every known platform token key (#713).
  it("去掉 tokenEnv、其余键按 fresh 现读组装；没有值的键是空串（agentFor 只 env -u 不注入）", () => {
    expect(acceptCredentials(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"], { GH_TOKEN: "tok", ANTHROPIC_AUTH_TOKEN: "key" }, "GH_TOKEN"))
      .toEqual({ ANTHROPIC_AUTH_TOKEN: "key", CLAUDE_CODE_OAUTH_TOKEN: "" });
  });

  it("配了清单时喂 byPhase.accept：同样去掉 tokenEnv，清单里的其他键都保留", () => {
    const byPhase = phaseCredentials(resolveRunPolicy({ credentials: { allow: { accept: ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN"] } } }), ALL).byPhase;
    expect(acceptCredentials(byPhase.accept, { ANTHROPIC_AUTH_TOKEN: "key", GH_TOKEN: "tok" }, "GH_TOKEN")).toEqual({ ANTHROPIC_AUTH_TOKEN: "key" });
  });

  it("tokenEnv 是 undefined 时固定清单里的键仍被去掉，其他键保留（GitLab 没有 agentApp 时也照常收窄，#713）", () => {
    expect(acceptCredentials(["GH_TOKEN", "GITLAB_TOKEN", "ZZ"], { GH_TOKEN: "tok" }, undefined)).toEqual({ ZZ: "" });
  });

  it("PLATFORM_TOKEN_KEYS 是七键固定清单（#713，导出给 main 的容器级清空复用）", () => {
    expect([...PLATFORM_TOKEN_KEYS]).toEqual(["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITLAB_TOKEN", "GL_TOKEN", "CI_JOB_TOKEN"]);
  });

  it("去掉所有已知平台 token 键（#713）：fresh 同时有 GH_TOKEN 和 GITLAB_TOKEN 时 accept 两者都没有，非 token 键照常保留", () => {
    expect(acceptCredentials(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "GITLAB_TOKEN"], { ANTHROPIC_AUTH_TOKEN: "key", GH_TOKEN: "gh", GITLAB_TOKEN: "gl" }, "GH_TOKEN"))
      .toEqual({ ANTHROPIC_AUTH_TOKEN: "key", CLAUDE_CODE_OAUTH_TOKEN: "" });
  });

  it("allow.accept 列了平台 token 键也加不回来（#713：固定清单的收窄不因 allow 放宽）", () => {
    const byPhase = phaseCredentials(resolveRunPolicy({ credentials: { allow: { accept: ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "GITLAB_TOKEN"] } } }), ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "GITLAB_TOKEN"]).byPhase;
    expect(acceptCredentials(byPhase.accept, { ANTHROPIC_AUTH_TOKEN: "key", GH_TOKEN: "gh", GITLAB_TOKEN: "gl" }, "GH_TOKEN")).toEqual({ ANTHROPIC_AUTH_TOKEN: "key" });
  });

  it("其他阶段不变（#713 只收 accept）：同一策略下 implement 照旧含这些键", () => {
    const byPhase = phaseCredentials(resolveRunPolicy({ credentials: { allow: { accept: ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "GITLAB_TOKEN"] } } }), ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "GITLAB_TOKEN"]).byPhase;
    expect(byPhase.implement).toEqual(["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "GITLAB_TOKEN"]);
  });
});

describe("gateCredentialKeys", () => {
  // PR 验收门槛的凭据键（#720 验收意见 1）：配了 runPolicy.credentials 后凭据从容器级 env 收进按阶段注入，
  // gate 没写 allow 时 byPhase.gate 是全集、含 token 键——只清容器级挡不住 stdin 注入那层。
  // The PR-acceptance gate's credential keys (#720 acceptance review item 1): with runPolicy.credentials configured,
  // credentials move out of the container env into per-phase injection, and gate absent from allow makes byPhase.gate
  // the full set including the token key — blanking the container level alone doesn't stop the stdin-injection layer.
  it("blankToken：gate 没写 allow（默认全集含 token 键）也去掉 tokenEnv，其余键保留（#658）", () => {
    const policy = resolveRunPolicy({ credentials: { allow: { review: ["GH_TOKEN"] } } });
    expect(gateCredentialKeys(policy, ALL, "GH_TOKEN", true)).toEqual(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("不传 blankToken：键逐字不变（实现 / rebase / main 兜底的门槛行为不变）", () => {
    const policy = resolveRunPolicy({ credentials: { allow: { review: ["GH_TOKEN"] } } });
    expect(gateCredentialKeys(policy, ALL, "GH_TOKEN", false)).toEqual(ALL);
  });

  it("gate 的 allow 里写了 token 键：blankToken 也去掉——收窄不因清单列了它而放宽（照 acceptCredentials 的口径）", () => {
    const policy = resolveRunPolicy({ credentials: { allow: { gate: ["GH_TOKEN", "ANTHROPIC_AUTH_TOKEN"] } } });
    expect(gateCredentialKeys(policy, ALL, "GH_TOKEN", true)).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    expect(gateCredentialKeys(policy, ALL, "GH_TOKEN", false)).toEqual(["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN"]);
  });

  it("tokenEnv 是 undefined 时固定清单里的键仍被去掉、其他键保留（#726）", () => {
    expect(gateCredentialKeys(resolveRunPolicy({ credentials: {} }), ALL, undefined, true)).toEqual(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("blankToken：全部已知平台 token 键都去掉——allow 列了 GITHUB_TOKEN / GITLAB_TOKEN 也一样，非 blankToken 原样保留（#726）", () => {
    // GitHub 项目常见形状：allow 清单把别的平台 token 键也列了进来（ALL 只有三键，这里自带一份含 GITHUB_TOKEN / GITLAB_TOKEN 的全集）。
    // The common GitHub-project shape: the allow list names other platforms' token keys too (ALL has only three keys,
    // so this carries its own full set with GITHUB_TOKEN / GITLAB_TOKEN).
    const keys = ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN"];
    const policy = resolveRunPolicy({ credentials: { allow: { gate: [...keys] } } });
    expect(gateCredentialKeys(policy, keys, "GH_TOKEN", true)).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    expect(gateCredentialKeys(policy, keys, "GH_TOKEN", false)).toEqual(["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN"]);
  });

  it("拼进 gateCredentialCommand：验收门槛的 head 里 token 键落在 env -u、不进 stdin（值不出现）", () => {
    const policy = resolveRunPolicy({ credentials: { allow: { review: ["GH_TOKEN"] } } });
    const allowed = gateCredentialKeys(policy, ALL, "GH_TOKEN", true);
    const cred = gateCredentialCommand({ GH_TOKEN: "容器级残留" }, ALL, allowed, { GH_TOKEN: "secret-token", ANTHROPIC_AUTH_TOKEN: "key" }, []);
    expect(cred.stdin).not.toContain("secret-token");
    expect(cred.stdin).not.toContain("容器级残留");
    expect(cred.head).toContain("-u GH_TOKEN");
    expect(cred.stdin).toContain("key\n");
  });

  it("拼进 gateCredentialCommand：全部平台 token 键的值都不进 stdin、head 各有自己的 -u（#726）", () => {
    const keys = ["ANTHROPIC_AUTH_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN"];
    const policy = resolveRunPolicy({ credentials: { allow: { gate: [...keys] } } });
    const allowed = gateCredentialKeys(policy, keys, "GH_TOKEN", true);
    const cred = gateCredentialCommand({ GITHUB_TOKEN: "容器级残留" }, keys, allowed, { ANTHROPIC_AUTH_TOKEN: "key", GH_TOKEN: "gh-secret", GITHUB_TOKEN: "github-secret", GITLAB_TOKEN: "gitlab-secret" }, []);
    expect(cred.stdin).not.toContain("gh-secret");
    expect(cred.stdin).not.toContain("github-secret");
    expect(cred.stdin).not.toContain("gitlab-secret");
    expect(cred.stdin).not.toContain("容器级残留");
    expect(cred.head).toContain("-u GH_TOKEN");
    expect(cred.head).toContain("-u GITHUB_TOKEN");
    expect(cred.head).toContain("-u GITLAB_TOKEN");
    expect(cred.stdin).toContain("key\n");
  });
});

describe("blankedTokenEnv", () => {
  it("tokenEnv 在固定清单里：只有七键、各是空串（#726，与验收会话同一口径）", () => {
    expect(blankedTokenEnv("GH_TOKEN")).toEqual(Object.fromEntries(PLATFORM_TOKEN_KEYS.map((k) => [k, ""])));
  });

  it("自定义 tokenEnv 不在固定清单里：八键去重、各是空串", () => {
    expect(blankedTokenEnv("MY_FORGE_TOKEN")).toEqual({ MY_FORGE_TOKEN: "", ...Object.fromEntries(PLATFORM_TOKEN_KEYS.map((k) => [k, ""])) });
  });

  it("tokenEnv 是 undefined：仍得七键（undefined 不进结果）", () => {
    expect(blankedTokenEnv(undefined)).toEqual(Object.fromEntries(PLATFORM_TOKEN_KEYS.map((k) => [k, ""])));
  });
});
