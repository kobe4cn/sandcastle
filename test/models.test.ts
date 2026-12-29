// src/models.ts 的纯逻辑：按阶段挑档案、撞限额换档案、重置时间解析、别家档案的环境变量、热重载、用量记录（e2e 计划 N1a–N1f）。
// 不起容器、不调真实 claude：runWithProfile 传假的 fn，agentFor 只看拼出的命令行。
// models.ts 的配置和「跳过到何时」是模块级状态，每个用例重新 import 一份；路径是相对当前目录的，用例在临时目录里 chdir。
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "../src/i18n.ts";
// @ts-expect-error 钩子是 .mjs，没有类型声明
import { HARD, SOFT, TOTAL } from "../claude/hooks/sandcastle-context.mjs";
import { acceptCredentials } from "../src/sandbox/credentials.ts";
import type { AgentRun, Profile } from "../src/models.ts";

type Models = typeof import("../src/models.ts");

const PHASES = ["prep", "implement", "verify", "review", "revise", "fix", "rebase", "re-review", "accept"] as const;
const startCwd = process.cwd();
let m: Models;
let log: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;

/** 每个阶段都用 list，再按 overrides 改个别阶段。 */
const phasesAll = (list: string[], overrides: Record<string, unknown> = {}) => ({ ...Object.fromEntries(PHASES.map((p) => [p, list])), ...overrides });

/** 在临时目录里写 .sandcastle/models.json（字符串原样写，对象转 JSON）和可选的 .sandcastle/.env，并 chdir 过去。 */
function project(models: unknown, env?: string) {
  const root = mkdtempSync(join(tmpdir(), "sc-models-"));
  mkdirSync(join(root, ".sandcastle"), { recursive: true });
  writeModels(models, root);
  if (env !== undefined) writeFileSync(join(root, ".sandcastle/.env"), env);
  process.chdir(root);
  return root;
}
function writeModels(models: unknown, root = process.cwd()) {
  writeFileSync(join(root, ".sandcastle/models.json"), typeof models === "string" ? models : JSON.stringify(models));
}

const claude = (model = "claude-opus-4-5", extra: Record<string, unknown> = {}) => ({ model, ...extra });
const done = (stdout = "ok"): AgentRun => ({ iterations: [], stdout, completionSignal: "<promise>COMPLETE</promise>" });
const LIMIT = "You've hit your 5-hour limit · resets 6:20am (UTC)";

beforeEach(async () => {
  vi.resetModules();
  m = await import("../src/models.ts");
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  process.chdir(startCwd);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
describe("N1a 按阶段挑档案", () => {
  it("每个阶段取列表里第一个档案", async () => {
    project({
      profiles: { opus: claude("claude-opus-4-5", { effort: "high" }), sonnet: claude("claude-sonnet-4-5") },
      phases: phasesAll(["opus", "sonnet"], { review: ["sonnet", "opus"] }),
    });
    m.reloadModels();
    const used: string[] = [];
    for (const phase of PHASES) {
      const { profile } = await m.runWithProfile(phase, "#1", async (p) => (used.push(p.name), done()));
      expect(profile.name).toBe(phase === "review" ? "sonnet" : "opus");
    }
    expect(used).toEqual(["opus", "opus", "opus", "sonnet", "opus", "opus", "opus", "opus", "opus"]);
    const { phases, used: profiles } = m.inspectModels();
    expect(phases.review).toEqual(["sonnet", "opus"]);
    expect(profiles.map((p) => p.name).sort()).toEqual(["opus", "sonnet"]);
    expect(profiles.find((p) => p.name === "opus")).toMatchObject({ model: "claude-opus-4-5", effort: "high", thirdParty: false, limitPattern: m.CLAUDE_LIMIT_PATTERN });
  });

  it("没调 reloadModels 就 runWithProfile：报错", async () => {
    await expect(m.runWithProfile("implement", "#1", async () => done())).rejects.toThrow("reloadModels");
  });

  const bad: [string, unknown, string][] = [
    ["未知阶段", { profiles: { a: claude() }, phases: phasesAll(["a"], { deploy: ["a"] }) }, "phases 里的 deploy 不是阶段"],
    ["未知档案", { profiles: { a: claude() }, phases: phasesAll(["a"], { implement: ["a", "ghost"] }) }, "phases.implement 里的档案 ghost 不在 profiles 里"],
    ["空列表", { profiles: { a: claude() }, phases: phasesAll(["a"], { review: [] }) }, "phases.review 要是非空的档案名列表"],
    ["列表里不是字符串", { profiles: { a: claude() }, phases: phasesAll(["a"], { fix: [1] }) }, "phases.fix 要是非空的档案名列表"],
    ["缺阶段", { profiles: { a: claude() }, phases: Object.fromEntries(PHASES.filter((p) => p !== "rebase").map((p) => [p, ["a"]])) }, "phases.rebase 要是非空的档案名列表"],
    ["re-review 空列表", { profiles: { a: claude() }, phases: phasesAll(["a"], { "re-review": [] }) }, "phases.re-review 要是非空的档案名列表"],
    ["re-review 未知档案", { profiles: { a: claude() }, phases: phasesAll(["a"], { "re-review": ["ghost"] }) }, "phases.re-review 里的档案 ghost 不在 profiles 里"],
    ["缺 phases", { profiles: { a: claude() } }, "要有 profiles 和 phases 两个对象"],
    ["缺 profiles", { phases: phasesAll(["a"]) }, "要有 profiles 和 phases 两个对象"],
    ["档案缺 model", { profiles: { a: { effort: "high" } }, phases: phasesAll(["a"]) }, "profiles.a.model 要是非空字符串"],
    ["档案不是对象", { profiles: { a: "opus" }, phases: phasesAll(["a"]) }, "profiles.a 要是对象"],
    ["effort 不认识", { profiles: { a: claude("x", { effort: "turbo" }) }, phases: phasesAll(["a"]) }, "profiles.a.effort 只能是"],
    ["harness 是 codex", { profiles: { a: claude("x", { harness: "codex" }) }, phases: phasesAll(["a"]) }, "profiles.a.harness 是 codex"],
    ["limitPattern 不是合法正则", { profiles: { a: claude("x", { limitPattern: "(" }) }, phases: phasesAll(["a"]) }, "profiles.a.limitPattern 不是合法的正则"],
    ["resetTimeZone 不合法", { profiles: { a: claude("x", { resetTimeZone: "Mars/Base" }) }, phases: phasesAll(["a"]) }, "profiles.a.resetTimeZone 不是合法的时区"],
    ["不是 JSON", "{ profiles: ", "不是合法的 JSON"],
  ];
  it.each(bad)("%s：报错并指明位置", (_name, models, message) => {
    project(models);
    expect(() => m.inspectModels()).toThrow(`.sandcastle/models.json：`);
    expect(() => m.inspectModels()).toThrow(message);
    expect(() => m.reloadModels()).toThrow(message);
  });

  it("没写 re-review：不报错，沿用 review 的档案列表", async () => {
    project({
      profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") },
      phases: Object.fromEntries(PHASES.filter((p) => p !== "re-review").map((p) => [p, p === "review" ? ["sonnet", "opus"] : ["opus"]])),
    });
    m.reloadModels();
    expect(m.inspectModels().phases["re-review"]).toEqual(["sonnet", "opus"]);
    // 没写的阶段记进 fallbacks：doctor 的「沿用」说明只认它（#905）
    expect(m.inspectModels().fallbacks).toEqual([{ phase: "re-review", from: "review" }]);
    const { profile } = await m.runWithProfile("re-review", "#1", async () => done());
    expect(profile.name).toBe("sonnet");
  });

  it("写了 re-review：按它选档案", async () => {
    project({ profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["opus"], { "re-review": ["sonnet"] }) });
    m.reloadModels();
    expect(m.inspectModels().fallbacks).toEqual([]);
    const { profile } = await m.runWithProfile("re-review", "#1", async () => done());
    expect(profile.name).toBe("sonnet");
  });

  it("没写 accept：不报错，沿用 review 的档案列表（#706）", async () => {
    project({
      profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") },
      phases: Object.fromEntries(PHASES.filter((p) => p !== "accept").map((p) => [p, p === "review" ? ["sonnet", "opus"] : ["opus"]])),
    });
    m.reloadModels();
    expect(m.inspectModels().phases.accept).toEqual(["sonnet", "opus"]);
    expect(m.inspectModels().fallbacks).toEqual([{ phase: "accept", from: "review" }]);
    const { profile } = await m.runWithProfile("accept", "#1", async () => done());
    expect(profile.name).toBe("sonnet");
  });

  it("写了 accept：按它选档案", async () => {
    project({ profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["opus"], { accept: ["sonnet"] }) });
    m.reloadModels();
    expect(m.inspectModels().phases.accept).toEqual(["sonnet"]);
    expect(m.inspectModels().fallbacks).toEqual([]);
    const { profile } = await m.runWithProfile("accept", "#1", async () => done());
    expect(profile.name).toBe("sonnet");
  });

  it("没写 verify：不报错，沿用 implement 的档案列表（ADR 0019）", async () => {
    project({
      profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") },
      phases: Object.fromEntries(PHASES.filter((p) => p !== "verify").map((p) => [p, p === "implement" ? ["sonnet", "opus"] : ["opus"]])),
    });
    m.reloadModels();
    expect(m.inspectModels().phases.verify).toEqual(["sonnet", "opus"]);
    expect(m.inspectModels().fallbacks).toEqual([{ phase: "verify", from: "implement" }]);
    const { profile } = await m.runWithProfile("verify", "#1", async () => done());
    expect(profile.name).toBe("sonnet");
  });

  it("写了 verify：按它选档案", async () => {
    project({ profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["opus"], { verify: ["sonnet"] }) });
    m.reloadModels();
    expect(m.inspectModels().phases.verify).toEqual(["sonnet"]);
    expect(m.inspectModels().fallbacks).toEqual([]);
    const { profile } = await m.runWithProfile("verify", "#1", async () => done());
    expect(profile.name).toBe("sonnet");
  });
});

// ---------------------------------------------------------------------------
describe("N1b 撞限额换档案", () => {
  const NOW = Date.UTC(2026, 10, 26, 0, 0); // 2026-11-26 00:00Z
  const SLACK = 2 * 60_000;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    project({
      profiles: {
        opus: claude(),
        glm: { model: "glm-4.6", env: { ANTHROPIC_BASE_URL: "https://glm.example", ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air" }, limitPattern: "quota exceeded", resetTimeZone: "UTC" },
        sonnet: claude("claude-sonnet-4-5"),
      },
      phases: phasesAll(["opus", "glm"], { review: ["sonnet", "opus"] }),
    });
    m.reloadModels();
  });

  it("时长超限（RunTimeout，S03 #206）即使消息命中 limitPattern 也不换档案，原样抛出", async () => {
    const tried: string[] = [];
    const e = Object.assign(new Error(LIMIT), { name: "RunTimeout" });
    await expect(m.runWithProfile("implement", "#7", async (p) => {
      tried.push(p.name);
      throw e;
    })).rejects.toBe(e);
    expect(tried).toEqual(["opus"]);
  });

  // #921 / #957：exec 断连的报错里夹着能命中 limitPattern / 模型端限额体的文字，也不能判成限额——包成
  // ExecDisconnectError 抛出、不换档案、不写 limits.json、不调 onLimited，交给上层 retryTransient 用同一个档案重跑。
  // #921 / #957: an exec-disconnect error carrying text that matches limitPattern / the model-side limit body must not
  // count as a limit — wrapped in an ExecDisconnectError and thrown, no profile switch, no limits.json write, no
  // onLimited; the caller's retryTransient reruns on the same profile.
  it("exec 会话丢失报错夹着 limitPattern 认得的文字：不当限额，包成 ExecDisconnectError、不写 limits.json（#921 #957）", async () => {
    const onLimited = vi.fn();
    // 锚定首行加紧跟行的 isExecSessionLost 和全文匹配的 EXEC_SESSION_LOST 各认一种包装：(FiberFailure) 前缀只有后者认得出。
    // The first-line-anchored isExecSessionLost and the whole-text EXEC_SESSION_LOST each recognise one wrapping: only the latter sees through a (FiberFailure) prefix.
    for (const prefix of ["", "(FiberFailure) "]) {
      const lost = new Error(
        `${prefix}claude-code exited with code 125:\nError: no exec session with ID abc123 found: no such exec session\n${LIMIT}\n    at file:///x/node_modules/@ai-hero/sandcastle/dist/index.js:359:21`,
      );
      const tried: string[] = [];
      const err = await m.runWithProfile("implement", "#921", async (p) => {
        tried.push(p.name);
        throw lost;
      }, onLimited).catch((e: unknown) => e);
      // vi.resetModules 后 lifecycle 是另一个实例，instanceof 不可靠：认 name 和消息前缀（照 AgentAuthError 用例的口径）。
      // After vi.resetModules lifecycle is another instance, so instanceof is unreliable: check the name and message prefix (as the AgentAuthError cases do).
      expect((err as Error).name).toBe("ExecDisconnectError");
      expect((err as Error).message).toMatch(/^exec disconnected: /);
      // message 只留首行：夹在报错里的限额文字不进 message，也不会当成限额写进 limits.json。 / The message keeps only the
      // first line: the limit text carried in the error reaches neither the message nor limits.json as a limit.
      expect((err as Error).message).not.toContain(LIMIT);
      expect(tried).toEqual(["opus"]);
    }
    expect(onLimited).not.toHaveBeenCalled();
    expect(existsSync(".sandcastle/logs/limits.json")).toBe(false);
  });

  it("第三方档案的 exec 会话丢失报错夹着 unrecognized_model：不当限额，包成 ExecDisconnectError（#921 #957）", async () => {
    suspectedProject();
    const lost = new Error(`claude-code exited with code 125:\nError: no exec session with ID abc found: no such exec session\n${UNRECOGNIZED}`);
    const onLimited = vi.fn();
    const tried: string[] = [];
    const err = await m.runWithProfile("implement", "#921", async (p) => {
      tried.push(p.name);
      if (p.name === "glm") throw lost;
      return done();
    }, onLimited).catch((e: unknown) => e);
    expect((err as Error).name).toBe("ExecDisconnectError");
    expect(String(err)).toContain("exec disconnected:");
    expect(tried).toEqual(["glm"]);
    expect(onLimited).not.toHaveBeenCalled();
    expect(existsSync(".sandcastle/logs/limits.json")).toBe(false);
  });

  it("看门狗强制结束的报错（中英文案）夹着 limitPattern 认得的文字：不当限额，包成 ExecDisconnectError（#921 #957）", async () => {
    const onLimited = vi.fn();
    for (const note of [
      "agent 进程已退出但 podman exec 没有返回，会话 timed out，已强制结束",
      "the agent process exited but podman exec never returned; the session timed out and was force-ended",
    ]) {
      const lost = new Error(`claude-code exited with code 137:\n[sandpipe] ${note}\n${LIMIT}`);
      const tried: string[] = [];
      const err = await m.runWithProfile("implement", "#921", async (p) => {
        tried.push(p.name);
        throw lost;
      }, onLimited).catch((e: unknown) => e);
      expect((err as Error).name).toBe("ExecDisconnectError");
      expect(String(err)).toContain("exec disconnected:");
      expect(String(err)).not.toContain(LIMIT);
      expect(tried).toEqual(["opus"]);
    }
    expect(onLimited).not.toHaveBeenCalled();
    expect(existsSync(".sandcastle/logs/limits.json")).toBe(false);
  });

  // #957：podman exec 断连（退出码 125 / 137、no exec session）是基础设施抖动，不是限额——包成 ExecDisconnectError
  // 抛出，不换档案、不写 limits.json、不调 onLimited，交给上层 retryTransient 用同一个档案重跑。
  // #957: a podman exec disconnect (exit codes 125 / 137, "no exec session") is an infrastructure flake, not a limit —
  // wrapped in an ExecDisconnectError and thrown, no profile switch, no limits.json write, no onLimited; the caller's
  // retryTransient reruns on the same profile.
  it("会话以退出码 137 加 unrecognized_model 告警失败：包成 ExecDisconnectError，不换档案、不写 limits.json（#957）", async () => {
    const onLimited = vi.fn();
    const tried: string[] = [];
    const err = await m.runWithProfile("implement", "#957", async (p) => {
      tried.push(p.name);
      throw new Error(`claude-code exited with code 137:\n[claude-code:unrecognized_model] {"model":"GLM-5.3-Flash","id":"x"}`);
    }, onLimited).catch((e: unknown) => e);
    expect((err as Error).name).toBe("ExecDisconnectError");
    expect((err as Error).message).toMatch(/^exec disconnected: /);
    expect(tried).toEqual(["opus"]);
    expect(onLimited).not.toHaveBeenCalled();
    expect(existsSync(".sandcastle/logs/limits.json")).toBe(false);
  });

  it("会话以普通退出码 125 失败：也包成 ExecDisconnectError，message 只留首行（#957）", async () => {
    const tried: string[] = [];
    const err = await m.runWithProfile("implement", "#957", async (p) => {
      tried.push(p.name);
      throw new Error("claude-code exited with code 125:\nError: something else entirely");
    }).catch((e: unknown) => e);
    expect((err as Error).name).toBe("ExecDisconnectError");
    expect((err as Error).message).toBe("exec disconnected: Error: claude-code exited with code 125:");
    expect(tried).toEqual(["opus"]);
  });

  it("no exec session 带别的前缀：也包成 ExecDisconnectError，原错误留在 cause 里（#957）", async () => {
    const boom = new Error("dispatch failed: no exec session with ID xyz found");
    const err = await m.runWithProfile("implement", "#957", async () => {
      throw boom;
    }).catch((e: unknown) => e);
    expect((err as Error).name).toBe("ExecDisconnectError");
    expect((err as Error).message).toBe("exec disconnected: Error: dispatch failed: no exec session with ID xyz found");
    expect((err as { cause?: unknown }).cause).toBe(boom);
  });

  it("第一个档案抛出的报错命中 limitPattern：换下一个，并记下重置时间", async () => {
    const tried: string[] = [];
    const { profile, run } = await m.runWithProfile("implement", "#7", async (p) => {
      tried.push(p.name);
      if (p.name === "opus") throw new Error(LIMIT);
      return done("glm 干完了");
    });
    expect(tried).toEqual(["opus", "glm"]);
    expect(profile.name).toBe("glm");
    expect(run.stdout).toBe("glm 干完了");
    expect(log.mock.calls.flat().join("\n")).toContain("档案 opus 撞上用量限额");
    // opus 在别的阶段（所有议题共用）也被跳过，直到 06:22Z
    const again: string[] = [];
    await m.runWithProfile("review", "#8", async (p) => (again.push(p.name), done()));
    expect(again).toEqual(["sonnet"]);
    vi.setSystemTime(Date.UTC(2026, 10, 26, 6, 21));
    const later: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (later.push(p.name), done()));
    expect(later).toEqual(["glm"]);
    vi.setSystemTime(Date.UTC(2026, 10, 26, 6, 22));
    const after: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (after.push(p.name), done()));
    expect(after).toEqual(["opus"]);
  });

  it("撞限额时调 onLimited：抛错的不带 run，作为输出返回的带 run；没撞不调；第三参带脱敏截断后的片段、until 和 resetAt（#636）", async () => {
    const limited: [string, AgentRun | undefined, { message: string; until: number; resetAt: number | null } | undefined][] = [];
    const onLimited = (p: Profile, r: AgentRun | undefined, hit: { message: string; until: number; resetAt: number | null } | undefined) =>
      limited.push([p.name, r, hit]);
    await m.runWithProfile("review", "#7", async (p) => {
      if (p.name === "sonnet") throw new Error(LIMIT);
      return done();
    }, onLimited);
    // 抛错那条路的 message 是 String(e) 上的命中证据（#921）：带「Error: 」前缀、以 [limitPattern] 开头；作为输出返回的不带前缀。
    // The thrown path's message is the hit evidence over String(e) (#921): prefixed "Error: " and starting with [limitPattern]; returned-as-output isn't prefixed.
    expect(limited).toEqual([["sonnet", undefined, { message: `[limitPattern] Error: ${LIMIT}`, until: Date.UTC(2026, 10, 26, 6, 20) + SLACK, resetAt: Date.UTC(2026, 10, 26, 6, 20) }]]);

    limited.length = 0;
    const quota: AgentRun = { iterations: [{}], stdout: LIMIT };
    await m.runWithProfile("implement", "#8", async (p) => (p.name === "opus" ? quota : done()), onLimited);
    expect(limited).toEqual([["opus", quota, { message: LIMIT, until: Date.UTC(2026, 10, 26, 6, 20) + SLACK, resetAt: Date.UTC(2026, 10, 26, 6, 20) }]]);

    limited.length = 0;
    await m.runWithProfile("implement", "#9", async () => done(), onLimited);
    expect(limited).toEqual([]);
  });

  it("onLimited 第三参的 message 先整段脱敏再取命中片段（#636、#921）：带 [limitPattern]、敏感值被替换、长度 ≤ 200", async () => {
    // vi.resetModules() 之后 import 的 redact.ts 和 models.ts 持有的是同一份（同一个 Set），和 #237 那条用例同一写法。
    // The redact.ts imported after vi.resetModules() is the same instance models.ts holds (the same Set), matching the #237 case.
    const redact = await import("../src/redact.ts");
    redact.registerSecret("sk-test-FAKE-0123456789");
    const hits: { message: string }[] = [];
    await m
      .runWithProfile(
        "implement",
        "#7",
        async () => {
          throw new Error(`${"x".repeat(400)} token sk-test-FAKE-0123456789 ${LIMIT}`);
        },
        (_p, _r, hit) => {
          if (hit !== undefined) hits.push(hit);
        },
      )
      .catch(() => {});
    // opus 撞限额换了档案，glm 不认这句报错照原样抛出：onLimited 只被 opus 调了一次。
    // Opus hit the limit and switched; glm doesn't know this error text and rethrows it as is: onLimited ran once, for opus.
    expect(hits).toHaveLength(1);
    expect(hits[0].message.startsWith("[limitPattern]")).toBe(true);
    expect(hits[0].message).not.toContain("sk-test-FAKE-0123456789");
    expect(hits[0].message).toContain("***");
    expect(hits[0].message.length).toBeLessThanOrEqual(200);
    expect(hits[0].message.endsWith(LIMIT)).toBe(true);
  });

  it("已登记的敏感值跨在证据窗口边界上：先整段脱敏再取片段，evidence 不漏出它的任何 ≥8 字残片（#921 评审）", async () => {
    // 评审打回的场景：旧口径先按命中处截 ±80 再 redactKnown，值跨在窗口边界上时片段里只剩残段、认不出整值，
    // 残段原样漏进 evidence。这里值的结尾离命中处 60 字，旧口径会把窗口切进值里。
    // The scenario the review bounced: the old order sliced ±80 around the hit first and redactKnown ran after, so a
    // value straddling the window boundary survived in the snippet only as a fragment it can't match, and the fragment
    // leaked into the evidence as is. Here the value's end sits 60 characters from the hit — the old window cuts into it.
    const redact = await import("../src/redact.ts");
    const secret = "sk-ant-api03-FAKE-token-0123456789abcdef";
    redact.registerSecret(secret);
    const hits: { message: string }[] = [];
    const error = new Error(`${"x".repeat(100)}${secret}${"y".repeat(60)}${LIMIT}`);
    await m
      .runWithProfile(
        "implement",
        "#921",
        async () => {
          throw error;
        },
        (_p, _r, hit) => {
          if (hit !== undefined) hits.push(hit);
        },
      )
      .catch(() => {});
    expect(hits).toHaveLength(1);
    expect(hits[0].message.startsWith("[limitPattern]")).toBe(true);
    // 脱敏发生在截窗口之前：整值换成 ***，片段里只剩 *** 和命中处周围的无关文字。
    // Redaction happens before the window is sliced: the whole value becomes ***, the snippet keeps only *** around the hit.
    expect(hits[0].message).toContain("***");
    expect(hits[0].message).toContain(LIMIT);
    for (let i = 0; i + 8 <= secret.length; i++) expect(hits[0].message).not.toContain(secret.slice(i, i + 8));
  });

  it("PEM 头落在证据窗口外时钥体也不漏：整块在整段脱敏时已遮掉（#921 评审）", async () => {
    // 评审打回的另一个场景：登记的值带 PEM 头时 redactKnown 靠头一行遮整段块；旧口径的窗口把头行截在片段外，
    // 块遮盖没触发，钥体残段漏出。
    // The review's other scenario: when the registered value carries a PEM header, redactKnown masks the whole block by
    // that header line; the old order's window cut the header out of the snippet, the block masking never fired and
    // fragments of the key body leaked.
    const redact = await import("../src/redact.ts");
    redact.registerSecret("-----BEGIN RSA PRIVATE KEY-----");
    const body = "MIIEow0123456789AbCdEfGhIjKlMnOpQrStUvWxYz".repeat(5);
    const hits: { message: string }[] = [];
    const error = new Error(
      `${"x".repeat(100)}-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\n${"y".repeat(30)}${LIMIT}`,
    );
    await m
      .runWithProfile(
        "implement",
        "#921",
        async () => {
          throw error;
        },
        (_p, _r, hit) => {
          if (hit !== undefined) hits.push(hit);
        },
      )
      .catch(() => {});
    expect(hits).toHaveLength(1);
    expect(hits[0].message.startsWith("[limitPattern]")).toBe(true);
    expect(hits[0].message).toContain("***");
    expect(hits[0].message).toContain(LIMIT);
    for (let i = 0; i + 8 <= body.length; i++) expect(hits[0].message).not.toContain(body.slice(i, i + 8));
  });

  it("命中文字正好被脱敏换掉：证据退回脱敏后文本的末尾 200 字（#921 评审）", async () => {
    // 评审决定的兜底路径：整段脱敏把命中文字本身也换掉（这里把 limitPattern 认得的句子登记成敏感值）时，脱敏后
    // 的文本上按规则匹配不上，不再取窗口、退回末尾 200 字。限额判定仍看原文，所以照样判成限额。
    // The fallback the review decided: when whole-text redaction replaces the hit text itself (here the sentence the
    // limitPattern knows is registered as a secret), the rule no longer matches on the redacted text and the evidence
    // falls back to its last 200 characters instead of a window. The limit judgement still reads the original text, so
    // it still counts as a limit.
    const redact = await import("../src/redact.ts");
    redact.registerSecret("hit your 5-hour limit");
    const hits: { message: string }[] = [];
    const error = new Error(`${"x".repeat(200)}hit your 5-hour limit${"y".repeat(100)}`);
    await m
      .runWithProfile(
        "implement",
        "#921",
        async () => {
          throw error;
        },
        (_p, _r, hit) => {
          if (hit !== undefined) hits.push(hit);
        },
      )
      .catch(() => {});
    expect(hits).toHaveLength(1);
    expect(hits[0].message.startsWith("[limitPattern]")).toBe(true);
    expect(hits[0].message).not.toContain("hit your");
    expect(hits[0].message).toContain("***");
    expect(hits[0].message.endsWith("y".repeat(100))).toBe(true);
    expect(hits[0].message.length).toBeLessThanOrEqual(215);
  });

  it("真判成限额时 onLimited 的 message 带 [limitPattern] 和命中处前后的片段，不是报错末尾（#921）", async () => {
    const hits: { message: string }[] = [];
    // 命中处在报错中间：旧口径（末尾 200 字）只剩 LIMIT 之后的 200 个 b，看不到命中处前后的文字。
    // The hit sits mid-error: under the old wording (the last 200 characters) only the 200 b's after LIMIT survive, with nothing around the hit.
    const error = new Error(`${"a".repeat(120)}${LIMIT}${"b".repeat(200)}`);
    await m
      .runWithProfile(
        "implement",
        "#921",
        async () => {
          throw error;
        },
        (_p, _r, hit) => {
          if (hit !== undefined) hits.push(hit);
        },
      )
      .catch(() => {});
    // opus 撞限额换到 glm，glm 不认这句报错照原样抛出：onLimited 只被 opus 调了一次。
    // Opus hits the limit and switches; glm doesn't know this error text and rethrows it as is: onLimited ran once, for opus.
    expect(hits).toHaveLength(1);
    expect(hits[0].message.startsWith("[limitPattern]")).toBe(true);
    expect(hits[0].message).toContain(LIMIT);
    expect(hits[0].message).toContain("a".repeat(40));
    expect(hits[0].message).not.toContain("b".repeat(100));
    expect(hits[0].message.length).toBeLessThanOrEqual(200);
  });

  it("按 limits.json 的记录跳过时不调 onLimited（#636）：真撞才记事件", async () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({
      opus: { until: NOW + 60 * 60_000, at: NOW - 60_000 },
      glm: { until: NOW + 90 * 60_000, at: NOW - 30_000 },
    }));
    const onLimited = vi.fn();
    await expect(m.runWithProfile("implement", "#7", async () => done(), onLimited)).rejects.toBeInstanceOf(m.AllProfilesLimited);
    expect(onLimited).not.toHaveBeenCalled();
  });

  it("限额文本作为最后的输出、不带完成信号返回：也换档案；带完成信号的不算", async () => {
    const tried: string[] = [];
    const { profile } = await m.runWithProfile("implement", "#7", async (p) => {
      tried.push(p.name);
      return p.name === "opus" ? { iterations: [], stdout: `...\n${LIMIT}\n` } : done();
    });
    expect(tried).toEqual(["opus", "glm"]);
    expect(profile.name).toBe("glm");

    // 完成了但输出里恰好提到限额文本：照常返回
    const r = await m.runWithProfile("review", "#9", async () => done(`讨论 "${LIMIT}" 这句报错`));
    expect(r.profile.name).toBe("sonnet");
  });

  it("不是限额的报错照抛，不换档案", async () => {
    const tried: string[] = [];
    await expect(
      m.runWithProfile("implement", "#7", async (p) => {
        tried.push(p.name);
        throw new Error("container exited 137");
      }),
    ).rejects.toThrow("container exited 137");
    expect(tried).toEqual(["opus"]);
  });

  // #734：第三方端点撞上周 / 月限额时 claude-code 报的是 unrecognized_model，limitPattern 匹配不上——当可疑限额处理。
  // #734: when a third-party endpoint hits its weekly/monthly cap claude-code reports unrecognized_model, which limitPattern can't match — treat it as a suspected limit.
  const UNRECOGNIZED = '[claude-code:unrecognized_model] {"model":"glm-5.3[1m]"}';
  /** 第一个档案是第三方（ANTHROPIC_BASE_URL）、limitPattern 是议题里那句真实配置。 / First profile is third-party (ANTHROPIC_BASE_URL) with the real limitPattern from the ticket. */
  const suspectedProject = () => {
    project({
      profiles: {
        glm: { model: "glm-5.3", env: { ANTHROPIC_BASE_URL: "https://open.bigmodel.cn", ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air" }, limitPattern: '使用上限|Usage limit reached|"code":\\s*"?13(08|10)\\b' },
        opus: claude(),
      },
      phases: phasesAll(["glm", "opus"]),
    });
    m.reloadModels();
  };

  // #957 修订过的决定（2026-12-23）：保留 #734 的「可疑限额」——只有 unrecognized_model、来自第三方档案时仍按可疑
  // 限额换档案；exec 断连（125 / 137、no exec session）优先于它，见上面 ExecDisconnectError 的用例。
  // #957's revised decision (2026-12-23): #734's "suspected limit" stays — a lone unrecognized_model from a third-party
  // profile still goes down the suspected-limit path; the exec disconnect (125 / 137, "no exec session") runs before it,
  // see the ExecDisconnectError cases above.
  it("第三方档案抛出 unrecognized_model：当可疑限额换下一个，until 是 now+1h，onLimited 的 message 带 ANTHROPIC_DEFAULT_ 提示；第二个议题不再碰它（#734）", async () => {
    suspectedProject();
    const tried: string[] = [];
    const hits: { message: string; until: number; resetAt: number | null }[] = [];
    const { profile } = await m.runWithProfile(
      "implement",
      "#7",
      async (p) => {
        tried.push(p.name);
        if (p.name === "glm") throw new Error(UNRECOGNIZED);
        return done();
      },
      (_p, _r, hit) => {
        if (hit !== undefined) hits.push(hit);
      },
    );
    expect(tried).toEqual(["glm", "opus"]);
    expect(profile.name).toBe("opus");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.message).toContain("unrecognized_model");
    expect(hits[0]!.message).toContain("疑似限额");
    expect(hits[0]!.message).toContain("ANTHROPIC_DEFAULT_");
    expect(hits[0]!.until).toBe(NOW + 60 * 60_000);
    expect(hits[0]!.resetAt).toBeNull();
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({ glm: { until: NOW + 60 * 60_000, at: NOW } });
    expect(log.mock.calls.flat().join("\n")).toContain("疑似限额");
    expect(log.mock.calls.flat().join("\n")).toContain("ANTHROPIC_DEFAULT_");

    // 第二个议题（同一阶段再调一次）：glm 按 limits.json 的记录跳过，fn 只见到 opus——档案故障只记一次、不逐个议题 stuck
    // A second ticket (another call for the same phase): glm is skipped by its limits.json record and fn only sees opus — the profile failure is recorded once, no per-ticket stuck
    const again: string[] = [];
    await m.runWithProfile("implement", "#8", async (p) => (again.push(p.name), done()));
    expect(again).toEqual(["opus"]);
  });

  it("同样的文本作为不带完成信号的输出返回：也当可疑限额换档案；带完成信号的不算（#734）", async () => {
    suspectedProject();
    // 带完成信号：正常完成，输出里引用这句报错不算
    // With the completion signal: a normal finish; quoting the error in the output doesn't count
    const fine = await m.runWithProfile("implement", "#7", async (p) => (p.name === "glm" ? done(`讨论 "${UNRECOGNIZED}"`) : done()));
    expect(fine.profile.name).toBe("glm");
    const tried: string[] = [];
    const { profile } = await m.runWithProfile("implement", "#8", async (p) => {
      tried.push(p.name);
      return p.name === "glm" ? { iterations: [], stdout: `前置输出\n${UNRECOGNIZED}` } : done();
    });
    expect(tried).toEqual(["glm", "opus"]);
    expect(profile.name).toBe("opus");
  });

  it("全部档案都报 unrecognized_model：抛 AllProfilesLimited，不是原错误（#734）", async () => {
    project({
      profiles: {
        glm: { model: "glm-5.3", env: { ANTHROPIC_BASE_URL: "https://open.bigmodel.cn", ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air" } },
        kimi: { model: "kimi-k2", env: { ANTHROPIC_BASE_URL: "https://api.moonshot.cn", ANTHROPIC_DEFAULT_HAIKU_MODEL: "kimi-flash" } },
      },
      phases: phasesAll(["glm", "kimi"]),
    });
    m.reloadModels();
    const tried: string[] = [];
    const err = await m
      .runWithProfile("implement", "#7", async (p) => {
        tried.push(p.name);
        throw new Error(UNRECOGNIZED);
      })
      .catch((e: unknown) => e);
    expect(tried).toEqual(["glm", "kimi"]);
    expect(err).toBeInstanceOf(m.AllProfilesLimited);
    expect((err as InstanceType<Models["AllProfilesLimited"]>).until).toBe(NOW + 60 * 60_000);
  });

  it("档案没配 ANTHROPIC_BASE_URL 时报 unrecognized_model：不是限额，照抛原错误、不换档案（#734）", async () => {
    const tried: string[] = [];
    await expect(
      m.runWithProfile("implement", "#7", async (p) => {
        tried.push(p.name);
        throw new Error(UNRECOGNIZED);
      }),
    ).rejects.toThrow("unrecognized_model");
    expect(tried).toEqual(["opus"]);
    // 纯函数本身：只对第三方档案、只认 unrecognized_model 这一种文本
    // The pure function itself: only third-party profiles, and only this unrecognized_model text
    const profiles = m.inspectModels().used;
    expect(m.suspectedLimit(UNRECOGNIZED, profiles.find((p) => p.name === "glm")!)).toBe(true);
    expect(m.suspectedLimit(UNRECOGNIZED, profiles.find((p) => p.name === "opus")!)).toBe(false);
    expect(m.suspectedLimit("container exited 137", profiles.find((p) => p.name === "glm")!)).toBe(false);
  });

  it("真判成可疑限额时 onLimited 的 message 以 [suspectedLimit] 开头、带命中片段（#921）", async () => {
    suspectedProject();
    const hits: string[] = [];
    await m.runWithProfile(
      "implement",
      "#7",
      async (p) => {
        if (p.name === "glm") throw new Error(UNRECOGNIZED);
        return done();
      },
      (_p, _r, hit) => {
        if (hit !== undefined) hits.push(hit.message);
      },
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].startsWith("[suspectedLimit]")).toBe(true);
    expect(hits[0]).toContain(UNRECOGNIZED);
    expect(hits[0]).toContain("疑似限额");
  });

  it("英文下可疑限额：终端提示和 onLimited 的 message 都是英文（#734）", async () => {
    (await import("../src/term.ts")).setTermLanguage("en", {});
    suspectedProject();
    // 切语言之前 beforeEach / reloadModels 打的行还是中文，清掉只看这条日志
    // Lines printed by beforeEach / reloadModels before the switch are still Chinese; clear them to look at this line only
    log.mockClear();
    const hits: string[] = [];
    await m.runWithProfile(
      "implement",
      "#7",
      async (p) => {
        if (p.name === "glm") throw new Error(UNRECOGNIZED);
        return done();
      },
      (_p, _r, hit) => {
        if (hit !== undefined) hits.push(hit.message);
      },
    );
    const text = log.mock.calls.flat().join("\n");
    expect(text).toContain("suspected usage limit: the third-party endpoint reported unrecognized_model");
    expect(text).toContain("check ANTHROPIC_DEFAULT_*_MODEL");
    expect(hits).toHaveLength(1);
    expect(hits[0].startsWith("[suspectedLimit]")).toBe(true);
    expect(hits[0]).toContain("suspected usage limit");
    expect(hits[0]).toContain("ANTHROPIC_DEFAULT_");
    expect(text).not.toContain("疑似限额");
    expect(hits[0]).not.toContain("疑似限额");
    expect(text).not.toContain("：");
  });

  // #756：同一档案连续 3 次可疑限额、期间一次成功都没有，就在第 3 次的 hit 上带 checkConfig，请人检查档案配置；
  // 第 4、5 次不重复带，中间成功一次清零后重新数。
  // #756: when the same profile is a suspected limit 3 times in a row with no success in between, the 3rd hit carries
  // checkConfig asking a human to check the profile's config; the 4th and 5th don't repeat it, and one success resets the count.
  type Hit = { message: string; until: number; resetAt: number | null; checkConfig?: true };
  /** 跳过窗口是 1 小时：两次调用之间把时钟推过它，glm 才不会被 limits.json 跳过、才真的再调用 fn。 / The skip window is 1 hour: push the clock past it between calls or limits.json skips glm and fn never runs again. */
  const tick = (k: number) => vi.setSystemTime(NOW + k * 61 * 60_000);
  /** 每次调用：glm 报 unrecognized_model（可疑限额）、回退 opus 成功。 / One call: glm reports unrecognized_model (a suspected limit) and the run falls back to opus succeeding. */
  const glmSuspectFn = (tried: string[]) => async (p: Profile): Promise<AgentRun> => {
    tried.push(p.name);
    if (p.name === "glm") throw new Error(UNRECOGNIZED);
    return done();
  };

  it("连续 5 次 glm 可疑限额：只有第 3 次的 hit 带 checkConfig（#756）", async () => {
    suspectedProject();
    const hits: Hit[] = [];
    const tried: string[] = [];
    for (let k = 0; k < 5; k++) {
      tick(k);
      await m.runWithProfile("implement", "#7", glmSuspectFn(tried), (_p, _r, hit) => {
        if (hit !== undefined) hits.push(hit);
      });
    }
    expect(tried.filter((n) => n === "glm")).toHaveLength(5);
    expect(hits).toHaveLength(5);
    expect(hits.map((h) => h.checkConfig === true)).toEqual([false, false, true, false, false]);
  });

  it("中间 glm 成功一次清零：再连续 3 次可疑时第 6 次重新带 checkConfig（#756）", async () => {
    suspectedProject();
    const hits: Hit[] = [];
    const onLimited = (_p: Profile, _r: AgentRun | undefined, hit?: Hit) => {
      if (hit !== undefined) hits.push(hit);
    };
    for (let k = 0; k < 3; k++) {
      tick(k);
      await m.runWithProfile("implement", "#7", glmSuspectFn([]), onLimited);
    }
    // 成功一次：计数清零
    // One success: the count resets
    tick(3);
    await m.runWithProfile("implement", "#7", async () => done(), onLimited);
    for (let k = 4; k < 7; k++) {
      tick(k);
      await m.runWithProfile("implement", "#7", glmSuspectFn([]), onLimited);
    }
    expect(hits.map((h) => h.checkConfig === true)).toEqual([false, false, true, false, false, true]);
  });

  it("可疑后回退到 opus 成功不清 glm 的计数：第 3 次仍带 checkConfig（#756）", async () => {
    suspectedProject();
    const hits: Hit[] = [];
    const tried: string[] = [];
    for (let k = 0; k < 3; k++) {
      tick(k);
      await m.runWithProfile("implement", "#7", glmSuspectFn(tried), (_p, _r, hit) => {
        if (hit !== undefined) hits.push(hit);
      });
    }
    expect(tried).toEqual(["glm", "opus", "glm", "opus", "glm", "opus"]);
    expect(hits.map((h) => h.checkConfig === true)).toEqual([false, false, true]);
  });

  // #957 的纯函数口径：限额判定三条规则——项目 limitPattern、内置的模型端 429 / rate_limit_error 体（所有档案）、
  // 第三方档案的 unrecognized_model 可疑限额；退出码 125 / 137 和 no exec session 不算（它们在会话路径上赶在限额
  // 判定之前就被包成 ExecDisconnectError），光秃秃的 rate limit / quota 也不认（EXTERNAL_QUOTA 和 agent 输出里
  // 引用的文字会撞上）。
  // #957's pure-function shape: the limit judgement has three rules — the project's limitPattern, the built-in
  // model-side 429 / rate_limit_error body (every profile), and the third-party unrecognized_model suspected limit;
  // exit codes 125 / 137 and "no exec session" never count (on the session path they are wrapped in an
  // ExecDisconnectError before the limit judgement runs), and a bare "rate limit" / "quota" isn't recognized either
  // (EXTERNAL_QUOTA and text quoted in agent output would collide).
  it("limitHit：429 / rate_limit_error 体算限额、quota 体走 limitPattern、第三方档案的 unrecognized_model 走 suspectedLimit；断连文本不算（#957）", () => {
    suspectedProject();
    const profiles = m.inspectModels().used;
    const glm = profiles.find((p) => p.name === "glm")!;
    expect(m.limitHit('API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request exceeds your usage limit."}}', glm)?.rule).toBe("modelLimit");
    expect(m.limitHit("API Error: 429 · the request was rejected", glm)?.rule).toBe("modelLimit");
    expect(m.limitHit('{"error":{"code":1310,"message":"您的额度已用尽"}}', glm)?.rule).toBe("limitPattern");
    expect(m.limitHit("the forge reported a rate limit for this repository", glm)).toBeUndefined();
    expect(m.limitHit("claude-code exited with code 125: whatever happened", glm)).toBeUndefined();
    expect(m.limitHit("claude-code exited with code 137: whatever happened", glm)).toBeUndefined();
    expect(m.limitHit("dispatch failed: no exec session with ID xyz found", glm)).toBeUndefined();
    expect(m.limitHit(UNRECOGNIZED, glm)?.rule).toBe("suspectedLimit");
    // Claude 档案（没配 limitPattern）也认内置的模型端限额体；unrecognized_model 只对第三方档案算
    // the Claude profile (no limitPattern) still sees the built-in model-side body; unrecognized_model counts only for third-party profiles
    const opus = profiles.find((p) => p.name === "opus")!;
    expect(m.limitHit('API Error: 429 {"error":{"type":"rate_limit_error"}}', opus)?.rule).toBe("modelLimit");
    expect(m.limitHit(UNRECOGNIZED, opus)).toBeUndefined();
  });

  // #957：模型端明确的限额体走完整的限额路径——抛错换档案、输出返回也换；认不出重置时间跳 1 小时，事件证据带
  // [modelLimit] 和命中片段。
  // #957: an explicit model-side limit body goes down the whole limit path — profile switch on both the thrown and the
  // output paths; an unreadable reset time skips 1 hour, and the event evidence carries [modelLimit] and the hit fragment.
  it("模型端明确的 429 体算限额：抛错换档案、onLimited 的 message 带 [modelLimit]（#957）", async () => {
    const tried: string[] = [];
    const hits: { message: string; until: number; resetAt: number | null }[] = [];
    const { profile } = await m.runWithProfile("implement", "#957", async (p) => {
      tried.push(p.name);
      // 内置的模型端限额体对每个档案都生效：glm 抛同样的 429 也会撞，这里让它成功，只测换档案这一步。
      // the built-in model-side body applies to every profile: the same 429 would block glm too, so it succeeds here
      // and the test isolates the switch itself.
      if (p.name === "opus") throw new Error('API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"quota"}}');
      return done();
    }, (_p, _r, hit) => {
      if (hit !== undefined) hits.push(hit);
    });
    expect(tried).toEqual(["opus", "glm"]);
    expect(profile.name).toBe("glm");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.message.startsWith("[modelLimit]")).toBe(true);
    expect(hits[0]!.message).toContain("rate_limit_error");
    expect(hits[0]!.until).toBe(NOW + 60 * 60_000);
    expect(hits[0]!.resetAt).toBeNull();
  });

  it("模型端明确的 429 体：作为不带完成信号的输出返回也算限额、输出路径也换档案（#957）", async () => {
    const outTried: string[] = [];
    const { profile } = await m.runWithProfile("review", "#957", async (p) => {
      outTried.push(p.name);
      return p.name === "sonnet" ? { iterations: [], stdout: "前置\nAPI Error: 429 usage limit" } : done();
    });
    expect(outTried).toEqual(["sonnet", "opus"]);
    expect(profile.name).toBe("opus");
  });


  it("全部撞限额：抛 AllProfilesLimited，until 是最早的恢复时间（含 2 分钟余量）", async () => {
    const tried: string[] = [];
    const err = await m
      .runWithProfile("implement", "#7", async (p) => {
        tried.push(p.name);
        throw new Error(p.name === "opus" ? LIMIT : "429 quota exceeded, resets at 2026-11-26 03:00:00");
      })
      .catch((e: unknown) => e);
    expect(tried).toEqual(["opus", "glm"]);
    expect(err).toBeInstanceOf(m.AllProfilesLimited);
    const limited = err as InstanceType<Models["AllProfilesLimited"]>;
    expect(limited.phase).toBe("implement");
    expect(limited.profiles).toEqual(["opus", "glm"]);
    expect(limited.until).toBe(Date.UTC(2026, 10, 26, 3, 0) + SLACK);
    expect(limited.message).toContain("阶段 implement 的档案都撞上了用量限额");

    // 再跑：不调用 fn，直接抛
    const fn = vi.fn(async () => done());
    await expect(m.runWithProfile("implement", "#7", fn)).rejects.toBeInstanceOf(m.AllProfilesLimited);
    expect(fn).not.toHaveBeenCalled();
  });

  it("真撞与按记录跳过区分开（#635）：真撞（fn 抛限额）fromRecord 是 false；下一次不进 fn 抛出是 true，records 带档案名和 at", async () => {
    // 同一次调用里两个档案都真撞了限额：抛出的那一刻 fn 调过，是「真撞」
    const err1 = await m
      .runWithProfile("implement", "#7", async (p) => {
        throw new Error(p.name === "opus" ? LIMIT : "429 quota exceeded, resets at 2026-11-26 03:00:00");
      })
      .catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(m.AllProfilesLimited);
    expect((err1 as InstanceType<Models["AllProfilesLimited"]>).fromRecord).toBe(false);

    // 第二次调用：一个请求都没发，纯粹按 limits.json 的记录跳过
    const fn = vi.fn(async () => done());
    const err2 = await m.runWithProfile("implement", "#7", fn).catch((e: unknown) => e);
    expect(fn).not.toHaveBeenCalled();
    expect(err2).toBeInstanceOf(m.AllProfilesLimited);
    const skipped = err2 as InstanceType<Models["AllProfilesLimited"]>;
    expect(skipped.fromRecord).toBe(true);
    expect(skipped.records).toEqual([
      { name: "opus", until: Date.UTC(2026, 10, 26, 6, 20) + SLACK, at: NOW },
      { name: "glm", until: Date.UTC(2026, 10, 26, 3, 0) + SLACK, at: NOW },
    ]);
  });

  it("预写 limits.json（{ until, at }）：不进 fn 直接抛出，fromRecord 是 true、records 来自文件（#635）", async () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({
      opus: { until: NOW + 60 * 60_000, at: NOW - 60_000 },
      glm: { until: NOW + 90 * 60_000, at: NOW - 30_000 },
    }));
    const fn = vi.fn(async () => done());
    const err = await m.runWithProfile("implement", "#7", fn).catch((e: unknown) => e);
    expect(fn).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(m.AllProfilesLimited);
    const limited = err as InstanceType<Models["AllProfilesLimited"]>;
    expect(limited.fromRecord).toBe(true);
    expect(limited.records).toEqual([
      { name: "opus", until: NOW + 60 * 60_000, at: NOW - 60_000 },
      { name: "glm", until: NOW + 90 * 60_000, at: NOW - 30_000 },
    ]);
  });

  it("旧数字格式的记录（ADR 0013）：fromRecord 是 true，records 的 at 是 undefined（#635）", async () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ opus: NOW + 60 * 60_000, glm: NOW + 90 * 60_000 }));
    const fn = vi.fn(async () => done());
    const err = await m.runWithProfile("implement", "#7", fn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(m.AllProfilesLimited);
    const limited = err as InstanceType<Models["AllProfilesLimited"]>;
    expect(limited.fromRecord).toBe(true);
    expect(limited.records.map((r) => r.at)).toEqual([undefined, undefined]);
  });

  it("恢复时间写进 .sandcastle/logs/limits.json：重启后照样跳过，过了 until 又会试它、条目被清掉（#46）", async () => {
    await m.runWithProfile("implement", "#7", async (p) => {
      if (p.name === "opus") throw new Error(LIMIT);
      return done();
    });
    const until = Date.UTC(2026, 10, 26, 6, 20) + SLACK;
    // 新格式（#634）：值是 { until, at }，at 是撞限额那一刻（这里假时间是 NOW）
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({ opus: { until, at: NOW } });

    // 模拟重启：重新加载模块
    vi.resetModules();
    m = await import("../src/models.ts");
    m.reloadModels();
    const tried: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (tried.push(p.name), done()));
    expect(tried).toEqual(["glm"]);

    // 都在等：until 来自文件
    const err = await m
      .runWithProfile("implement", "#7", async () => {
        throw new Error("429 quota exceeded, resets at 2026-11-26 08:00:00");
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(m.AllProfilesLimited);
    expect((err as InstanceType<Models["AllProfilesLimited"]>).until).toBe(until);

    // 过了 opus 的 until：重启后又会试 opus，写文件时丢掉过期条目
    vi.setSystemTime(until);
    vi.resetModules();
    m = await import("../src/models.ts");
    m.reloadModels();
    const later: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (later.push(p.name), done()));
    expect(later).toEqual(["opus"]);
  });

  it("limits.json 写不进去（.sandcastle/logs 是个普通文件）：本进程仍跳过刚撞限额的档案，不死循环（#634）", async () => {
    writeFileSync(".sandcastle/logs", "not a dir");
    const tried: string[] = [];
    const err = await m
      .runWithProfile("implement", "#7", async (p) => {
        tried.push(p.name);
        // 防止回归时真的死循环把测试挂住 / Guard so a regression fails fast instead of hanging
        if (tried.length > 4) throw new Error("looping");
        throw new Error(p.name === "opus" ? LIMIT : "429 quota exceeded, resets at 2026-11-26 03:00:00");
      })
      .catch((e: unknown) => e);
    expect(tried).toEqual(["opus", "glm"]);
    expect(err).toBeInstanceOf(m.AllProfilesLimited);
    expect((err as InstanceType<Models["AllProfilesLimited"]>).until).toBe(Date.UTC(2026, 10, 26, 3, 0) + SLACK);
    expect(m.phaseLimitedUntil("implement")).toBe(Date.UTC(2026, 10, 26, 3, 0) + SLACK);
    expect(warn).toHaveBeenCalled();

    // 再跑不进 fn，但记录只在 unsavedLimits 里（文件写不进去，`sandpipe limits clear` 清不掉）：
    // 算真撞、不算按记录跳过（#635），免得让人去清一条文件里没有的记录
    const again = await m.runWithProfile("implement", "#7", vi.fn(async () => done())).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(m.AllProfilesLimited);
    expect((again as InstanceType<Models["AllProfilesLimited"]>).fromRecord).toBe(false);
  });

  it("limits.json 里过期的条目：读入时丢掉，内存里过期的写入时也丢掉（#46）", async () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ old: NOW - 1, glm: NOW + 60_000 }));
    await m
      .runWithProfile("implement", "#7", async () => {
        throw new Error(LIMIT);
      })
      .catch(() => {});
    const opusUntil = Date.UTC(2026, 10, 26, 6, 20) + SLACK;
    // 读入时丢掉 old；glm 是旧数字格式（ADR 0013），读进来不带 at、写回去也不添
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({ glm: { until: NOW + 60_000 }, opus: { until: opusUntil, at: NOW } });

    // 不重启，glm 过期；review 的 sonnet 撞限额时读-改-写，glm 不再出现（#634）
    vi.setSystemTime(NOW + 60_000);
    await m
      .runWithProfile("review", "#8", async () => {
        throw new Error(LIMIT);
      })
      .catch(() => {});
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({
      opus: { until: opusUntil, at: NOW },
      sonnet: { until: opusUntil, at: NOW + 60_000 },
    });
  });

  it("旧数字格式能读（ADR 0013）：readLimits 返回不带 at 的条目，runWithProfile 照样跳过（#634）", async () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ opus: NOW + 60_000 }));
    expect([...m.readLimits()]).toEqual([["opus", { until: NOW + 60_000 }]]);
    const tried: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (tried.push(p.name), done()));
    expect(tried).toEqual(["glm"]);
  });

  it("clearLimits 清掉的条目：同一进程里的 runWithProfile 立刻会试它，不用重启（#634）", async () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ opus: NOW + 60_000 }));
    const first: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (first.push(p.name), done()));
    expect(first).toEqual(["glm"]);
    expect(m.clearLimits("opus")).toEqual(["opus"]);
    // 不 resetModules、不重启：下一次选档案前重读文件，opus 已经能用了
    const second: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (second.push(p.name), done()));
    expect(second).toEqual(["opus"]);
    // 全部清掉：返回剩下的一条，文件变空表
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ opus: NOW + 60_000, glm: NOW + 60_000 }));
    expect(m.clearLimits()).toEqual(["opus", "glm"]);
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({});
    // 清不存在的档案：什么都不动
    expect(m.clearLimits("ghost")).toEqual([]);
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({});
    // 已到期的条目也清得掉（#1285：clearLimits 走不过滤的读法，readLimits 的过滤语义不动）——限额面板把到期
    // 条目标「已到期」，清除后文件里不再有它。
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ opus: NOW - 1_000, glm: NOW + 60_000 }));
    expect(m.clearLimits("opus")).toEqual(["opus"]);
    // 写回把旧数字格式归一成 { until }（ADR 0013）。 / The write-back normalizes the old numeric format to { until } (ADR 0013).
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({ glm: { until: NOW + 60_000 } });
    expect(m.clearLimits()).toEqual(["glm"]);
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({});
  });

  it("控制进程写别的档案时不会把已清掉的条目写回（#634）", async () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ opus: NOW + 60_000, glm: NOW + 60_000 }));
    expect(m.clearLimits("opus")).toEqual(["opus"]);
    // review 的 sonnet 撞限额：saveLimits 读-改-写只写 sonnet，被清掉的 opus 不复活
    const tried: string[] = [];
    await m.runWithProfile("review", "#8", async (p) => {
      tried.push(p.name);
      if (p.name === "sonnet") throw new Error(LIMIT);
      return done();
    });
    expect(tried).toEqual(["sonnet", "opus"]);
    const sonnetUntil = Date.UTC(2026, 10, 26, 6, 20) + SLACK;
    expect(JSON.parse(readFileSync(".sandcastle/logs/limits.json", "utf8"))).toEqual({
      glm: { until: NOW + 60_000 },
      sonnet: { until: sonnetUntil, at: NOW },
    });
  });

  it("phaseLimitedUntil：重读后该阶段最早的 until；有档案可用时返回 ≤ now（#634）", () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ opus: NOW + 60_000, sonnet: NOW + 120_000 }));
    // implement 是 [opus, glm]：glm 没在等 → 可用 → now
    expect(m.phaseLimitedUntil("implement")).toBe(NOW);
    // review 是 [sonnet, opus]：都在等 → 最早的那个
    expect(m.phaseLimitedUntil("review")).toBe(NOW + 60_000);
    // 清掉 sonnet 后 review 有档案可用
    m.clearLimits("sonnet");
    expect(m.phaseLimitedUntil("review")).toBe(NOW);
  });

  it("limits.json 是坏 JSON 或不是对象：当作空，不抛", async () => {
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(".sandcastle/logs/limits.json", "{not json");
    const tried: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (tried.push(p.name), done()));
    expect(tried).toEqual(["opus"]);

    vi.resetModules();
    m = await import("../src/models.ts");
    m.reloadModels();
    writeFileSync(".sandcastle/logs/limits.json", JSON.stringify({ opus: "soon", glm: [1] }));
    const again: string[] = [];
    await m.runWithProfile("implement", "#7", async (p) => (again.push(p.name), done()));
    expect(again).toEqual(["opus"]);
  });

  it("只配一个档案、撞限额后等待期间配置补上新档案：reloadModels 后重跑用新档案（#43）", async () => {
    writeModels({ profiles: { fake: claude("fake-model") }, phases: phasesAll(["fake"]) });
    m.reloadModels();
    const err = await m
      .runWithProfile("implement", "#104", async () => {
        throw new Error(LIMIT);
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(m.AllProfilesLimited);
    writeModels({ profiles: { fake: claude("fake-model"), sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["fake", "sonnet"]) });
    m.reloadModels();
    const tried: string[] = [];
    const { profile } = await m.runWithProfile("implement", "#104", async (p) => (tried.push(p.name), done()));
    // fake 还在跳过期内，直接用 sonnet
    expect(tried).toEqual(["sonnet"]);
    expect(profile.name).toBe("sonnet");
  });

  it("认不出重置时间：跳过 1 小时", async () => {
    const err = await m
      .runWithProfile("implement", "#7", async () => {
        throw new Error("You've hit your limit, try later");
      })
      .catch((e: unknown) => e);
    // opus 认不出 → now+1h；glm 抛的也是这句，但 glm 的 limitPattern 是 quota exceeded，不认 → 照抛原错误
    expect(err).not.toBeInstanceOf(m.AllProfilesLimited);
    expect(String(err)).toContain("try later");
    const tried: string[] = [];
    const err2 = await m
      .runWithProfile("implement", "#7", async (p) => {
        tried.push(p.name);
        throw new Error("quota exceeded");
      })
      .catch((e: unknown) => e);
    expect(tried).toEqual(["glm"]);
    expect((err2 as InstanceType<Models["AllProfilesLimited"]>).until).toBe(NOW + 60 * 60_000);
    expect(log.mock.calls.flat().join("\n")).toContain("认不出重置时间");
  });

  it("认不出重置时间的报错片段先脱敏再截（#237）", async () => {
    const redact = await import("../src/redact.ts");
    redact.registerSecret("sk-test-FAKE-0123456789");
    await m
      .runWithProfile("implement", "#7", async () => {
        throw new Error(`You've hit your limit, token sk-test-FAKE-0123456789, try later`);
      })
      .catch(() => {});
    const out = log.mock.calls.flat().join("\n");
    expect(out).toContain("认不出重置时间");
    expect(out).not.toContain("sk-test-FAKE-0123456789");
    expect(out).toContain("***");
  });
});

// ---------------------------------------------------------------------------
describe("会话日志脱敏（#237）", () => {
  const TOKEN = "sk-test-FAKE-0123456789";
  // vi.resetModules() 之后要再 import 一次，拿到的才是和 models.ts 同一份 redact.ts（同一个 Set）。
  // After vi.resetModules() import it again: that's the same redact.ts instance models.ts holds (the same Set).
  let redact: typeof import("../src/redact.ts");
  beforeEach(async () => {
    redact = await import("../src/redact.ts");
    redact.resetSecretsForTest();
  });
  afterEach(() => redact.resetSecretsForTest());

  const setUp = () => {
    project({ profiles: { p1: claude() }, phases: phasesAll(["p1"]) });
    m.reloadModels();
  };

  it("run 返回后按 logFilePath 把会话日志读出、脱敏、写回", async () => {
    setUp();
    redact.registerSecret(TOKEN);
    const file = join(mkdtempSync(join(tmpdir(), "sc-session-")), "agent.log");
    writeFileSync(file, `stdout 里带 token ${TOKEN}\n`);
    const { run } = await m.runWithProfile("implement", "#7", async () => ({ ...done(), logFilePath: file }));
    expect(run.logFilePath).toBe(file);
    expect(readFileSync(file, "utf8")).toBe("stdout 里带 token ***\n");
  });

  it("撞限额换档案的那次 run 也改写", async () => {
    setUp();
    redact.registerSecret(TOKEN);
    const file = join(mkdtempSync(join(tmpdir(), "sc-session-")), "agent.log");
    writeFileSync(file, `token ${TOKEN}\n`);
    const err = await m
      .runWithProfile("implement", "#7", async () => ({ stdout: LIMIT, iterations: [], logFilePath: file }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(m.AllProfilesLimited);
    expect(readFileSync(file, "utf8")).toBe("token ***\n");
  });

  it("logFilePath 指向不存在的文件：跳过，不抛错", async () => {
    setUp();
    const { profile } = await m.runWithProfile("implement", "#7", async () => ({ ...done(), logFilePath: "/nonexistent/agent.log" }));
    expect(profile.name).toBe("p1");
  });

  it("logFilePath 是个目录（读不了）：只警告，会话结果照常返回", async () => {
    setUp();
    const dir = mkdtempSync(join(tmpdir(), "sc-session-"));
    const { run } = await m.runWithProfile("implement", "#7", async () => ({ ...done(), logFilePath: dir }));
    expect(run.stdout).toBe("ok");
    expect(warn.mock.calls.flat().join("\n")).toContain("会话日志");
  });
});

// ---------------------------------------------------------------------------
describe("N1c 重置时间解析 limitResetAt", () => {
  const at = (iso: string) => Date.parse(iso);

  it("Claude 的写法：resets 6:20am (UTC)，取下一次到这个钟点的时刻", () => {
    expect(m.limitResetAt(LIMIT, undefined, at("2026-11-26T05:00:00Z"))).toBe(at("2026-11-26T06:20:00Z"));
    expect(m.limitResetAt(LIMIT, undefined, at("2026-11-26T07:00:00Z"))).toBe(at("2026-11-27T06:20:00Z"));
  });

  it("Claude 的写法带别的时区、不带分钟、12am / 12pm", () => {
    const now = at("2026-11-26T00:00:00Z");
    expect(m.limitResetAt("You've hit your limit · resets 7pm (Asia/Shanghai)", undefined, now)).toBe(at("2026-11-26T11:00:00Z"));
    expect(m.limitResetAt("hit your weekly limit · resets 12am (UTC)", undefined, at("2026-11-26T08:00:00Z"))).toBe(at("2026-11-27T00:00:00Z"));
    expect(m.limitResetAt("hit your limit · resets 12pm (UTC)", undefined, now)).toBe(at("2026-11-26T12:00:00Z"));
    // 冬令时的纽约 UTC-5
    expect(m.limitResetAt("hit your limit · resets 9:30am (America/New_York)", undefined, now)).toBe(at("2026-11-26T14:30:00Z"));
    // 消息里的时区优先于 resetTimeZone
    expect(m.limitResetAt(LIMIT, "Asia/Shanghai", at("2026-11-26T05:00:00Z"))).toBe(at("2026-11-26T06:20:00Z"));
  });

  it("Claude 的写法带不认识的时区：null", () => {
    expect(m.limitResetAt("hit your limit · resets 6am (Mars/Base)", undefined, at("2026-11-26T00:00:00Z"))).toBeNull();
  });

  it("别家不带时区的时间戳按 resetTimeZone 解析", () => {
    const now = at("2026-11-26T00:00:00Z");
    expect(m.limitResetAt("quota exceeded, reset at 2026-11-26 15:30:00", "Asia/Shanghai", now)).toBe(at("2026-11-26T07:30:00Z"));
    expect(m.limitResetAt("quota exceeded, reset at 2026-11-26 15:30:00", "UTC", now)).toBe(at("2026-11-26T15:30:00Z"));
    expect(m.limitResetAt("reset 2026-11-26T15:30", "America/New_York", now)).toBe(at("2026-11-26T20:30:00Z"));
  });

  it("别家时间戳不给 resetTimeZone：按宿主机时区", () => {
    expect(m.limitResetAt("reset at 2026-12-01 08:15:00", undefined, at("2026-11-26T00:00:00Z"))).toBe(new Date(2026, 11, 1, 8, 15, 0).getTime());
  });

  it("时间已过或认不出：null", () => {
    expect(m.limitResetAt("reset at 2026-11-25 15:30:00", "UTC", at("2026-11-26T00:00:00Z"))).toBeNull();
    expect(m.limitResetAt("rate limited, try again later", "UTC", at("2026-11-26T00:00:00Z"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("N1d 别家档案的环境变量", () => {
  const VAR = "SC_MODELS_TEST_GLM_KEY";
  const glm = (env: Record<string, unknown> = {}) => ({
    model: "glm-4.6",
    limitPattern: "quota",
    env: { ANTHROPIC_BASE_URL: "https://glm.example/api", ANTHROPIC_AUTH_TOKEN: `\${${VAR}}`, ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air", ...env },
  });
  const print = (p: Profile, phase?: (typeof PHASES)[number]) =>
    m.agentFor(p, { GH_TOKEN: "x" }, phase).buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
  const command = (p: Profile, phase?: (typeof PHASES)[number]) => print(p, phase).command;
  // 宿主机上的 Claude 凭据会被当成 .env 空值的来源，用例里先拿掉，结束时还原。
  let savedCreds: Record<string, string | undefined> = {};
  beforeEach(() => {
    delete process.env[VAR];
    savedCreds = Object.fromEntries(m.CLAUDE_CREDENTIALS.map((k) => [k, process.env[k]]));
    for (const k of m.CLAUDE_CREDENTIALS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of m.CLAUDE_CREDENTIALS) {
      if (savedCreds[k] === undefined) delete process.env[k];
      else process.env[k] = savedCreds[k];
    }
  });

  it("设了 ANTHROPIC_BASE_URL：命令前清掉 Claude 凭据，${VAR} 写成容器里的 \"$VAR\"", () => {
    project({ profiles: { glm: glm(), opus: claude() }, phases: phasesAll(["glm", "opus"]) }, `${VAR}=secret-value\nGH_TOKEN=x\n`);
    const { used, warnings } = m.inspectModels();
    expect(warnings).toEqual([]);
    const p = used.find((x) => x.name === "glm")!;
    expect(p.thirdParty).toBe(true);
    const cmd = command(p, "implement");
    expect(cmd.startsWith("env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY ")).toBe(true);
    expect(cmd).toContain(`ANTHROPIC_AUTH_TOKEN="$${VAR}"`);
    expect(cmd).toContain("ANTHROPIC_BASE_URL='https://glm.example/api'");
    expect(cmd).toContain("SANDCASTLE_PROFILE='glm'");
    expect(cmd).toContain("SANDCASTLE_PHASE='implement'");
    expect(cmd).not.toContain("secret-value");
    expect(cmd).toContain("glm-4.6");

    const opus = used.find((x) => x.name === "opus")!;
    expect(opus.thirdParty).toBe(false);
    // .env 没列凭据：Claude 档案也清掉容器里的空凭据，不加 read 前缀
    const c2 = command(opus);
    expect(c2).not.toContain("SANDCASTLE_PHASE");
    expect(c2.startsWith("env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY SANDCASTLE_PROFILE='opus' ")).toBe(true);
    expect(print(opus).stdin).toBe("hi");
  });

  it("容器级 env 清空凭据：CLAUDE_CREDENTIALS_CLEARED 两个键都是空串", () => {
    expect(m.CLAUDE_CREDENTIALS_CLEARED).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "" });
  });

  it("容器级 env 清空凭据：配了 agentApp 时再清空 GH_TOKEN（盖掉 .env 残留），没配时跟 CLAUDE_CREDENTIALS_CLEARED 一样", () => {
    expect(m.containerCredentialsCleared(true)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "", GH_TOKEN: "" });
    expect(m.containerCredentialsCleared(false)).toEqual(m.CLAUDE_CREDENTIALS_CLEARED);
  });

  it("命令带 --settings：关掉 Claude Code 自带的提交 / PR 署名，别家档案不留 Anthropic 模型名", () => {
    project({ profiles: { glm: glm() }, phases: phasesAll(["glm"]) }, `${VAR}=k\nGH_TOKEN=x\n`);
    const cmd = command(m.inspectModels().used[0]!);
    const json = JSON.stringify(m.NO_ATTRIBUTION_SETTINGS);
    expect(cmd).toContain(`claude --settings '${json}' `);
    // 新旧两种署名开关都写上，命令里不出现 Anthropic 的模型名
    expect(json).toContain(`"includeCoAuthoredBy":false`);
    expect(json).toContain(`"attribution":{"commit":"","pr":""}`);
    expect(cmd).not.toContain("Co-Authored");
    expect(cmd).not.toContain("Opus");
  });

  it("Claude 档案的凭据分支和 resume 会话也带同样的 --settings", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, "CLAUDE_CODE_OAUTH_TOKEN=tok\n");
    const p = m.inspectModels().used[0]!;
    const flag = `claude --settings '${JSON.stringify(m.NO_ATTRIBUTION_SETTINGS)}' `;
    expect(command(p)).toContain(flag);
    const r = m.agentFor(p, {}, "revise").buildPrintCommand({ prompt: "go", dangerouslySkipPermissions: true, resumeSession: "sess-1" });
    expect(r.command).toContain(flag);
    expect(r.command).toContain("--resume 'sess-1'");
  });

  it("Claude 档案 + .env 有 token：token 从 stdin 第一行送进 claude，命令行里没有值", () => {
    project({ profiles: { glm: glm(), opus: claude() }, phases: phasesAll(["opus", "glm"]) }, `CLAUDE_CODE_OAUTH_TOKEN=tok-secret\nANTHROPIC_API_KEY=\n${VAR}=k\n`);
    const used = m.inspectModels().used;
    const { command: cmd, stdin } = print(used.find((x) => x.name === "opus")!);
    expect(stdin).toBe("tok-secret\nhi");
    expect(cmd).not.toContain("tok-secret");
    expect(cmd.startsWith(`IFS= read -r __c0; export CLAUDE_CODE_OAUTH_TOKEN="$__c0"; cat | exec env -u ANTHROPIC_API_KEY SANDCASTLE_PROFILE='opus' SANDCASTLE_BUDGET_SOFT='120000' SANDCASTLE_BUDGET_HARD='140000' SANDCASTLE_BUDGET_TOTAL='150000' claude `)).toBe(true);

    // stdin 是普通文件（Daytona 的 `{ …; } < 文件`）时，claude 重新打开 /dev/stdin 也只读到提示词：Linux 上重新打开普通文件会从头读，
    // 不经 cat 转成管道 token 就进了提示词（CI 在 Linux 上跑，这里能复现；macOS 上 /dev/stdin 是 dup，本来就不会）。
    // With stdin a regular file (Daytona's `{ …; } < file`), claude reopening /dev/stdin still reads only the prompt: on Linux a reopened
    // regular file starts from the top, so without cat turning it into a pipe the token reached the prompt (CI runs on Linux and reproduces it; on macOS /dev/stdin is a dup and never did).
    const bin = mkdtempSync(join(tmpdir(), "fake-claude-"));
    writeFileSync(join(bin, "claude"), '#!/bin/sh\necho "tok=$CLAUDE_CODE_OAUTH_TOKEN"\necho "in=$(cat /dev/stdin)"\n', { mode: 0o755 });
    const stdinFile = join(bin, "stdin");
    writeFileSync(stdinFile, stdin ?? "");
    const out = execFileSync("sh", ["-c", `{ ${cmd}\n} < '${stdinFile}'`], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
    expect(out).toBe("tok=tok-secret\nin=hi\n");

    // 第三方档案：stdin 和命令都没有 token
    const g = print(used.find((x) => x.name === "glm")!);
    expect(g.stdin).toBe("hi");
    expect(g.command).not.toContain("tok-secret");
    expect(g.command).not.toContain("read -r");
    expect(g.command.startsWith("env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY ")).toBe(true);
    // provider env 也进容器级 env：两种档案都不放凭据
    for (const p of used) for (const k of m.CLAUDE_CREDENTIALS) expect(m.agentFor(p, { GH_TOKEN: "x" }).env).not.toHaveProperty(k);
  });

  it("两个凭据都有值（空的取宿主机）：按顺序各读一行，resume 会话同样处理", () => {
    process.env.ANTHROPIC_API_KEY = "key-from-host";
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, "ANTHROPIC_API_KEY=\nCLAUDE_CODE_OAUTH_TOKEN=tok\n");
    const p = m.inspectModels().used[0]!;
    const r = m.agentFor(p, {}, "revise").buildPrintCommand({ prompt: "go", dangerouslySkipPermissions: true, resumeSession: "sess-1" });
    expect(r.stdin).toBe("tok\nkey-from-host\ngo");
    expect(r.command).toContain(`IFS= read -r __c0; IFS= read -r __c1; export CLAUDE_CODE_OAUTH_TOKEN="$__c0" ANTHROPIC_API_KEY="$__c1"; cat | exec env SANDCASTLE_PROFILE='opus' `);
    expect(r.command).not.toContain("-u ");
    expect(r.command).toContain("--resume 'sess-1'");
    expect(r.command).not.toContain("key-from-host");
  });

  it("值里的单引号被转义", () => {
    project({ profiles: { a: claude("x", { env: { NOTE: "it's" } }) }, phases: phasesAll(["a"]) });
    expect(command(m.inspectModels().used[0]!)).toContain(`NOTE='it'\\''s'`);
  });

  it("ghToken（App 安装 token）：Claude 和第三方档案都从 stdin 第一行拿 GH_TOKEN，命令行里没有值", () => {
    project({ profiles: { glm: glm(), opus: claude() }, phases: phasesAll(["opus", "glm"]) }, `${VAR}=k\n`);
    const used = m.inspectModels().used;
    // Claude 档案（.env 没有 Claude 凭据）：token 是 stdin 第一行，read 进变量、export 后 exec
    const r = m.agentFor(used.find((x) => x.name === "opus")!, {}, undefined, undefined, "ghs_install_tok")
      .buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    expect(r.stdin).toBe("ghs_install_tok\nhi");
    expect(r.command).not.toContain("ghs_install_tok");
    expect(r.command.startsWith(`IFS= read -r __c0; export GH_TOKEN="$__c0"; cat | exec env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY `)).toBe(true);

    // 第三方档案：原来 creds 为空直接走 envPrefix，有 ghToken 时也改成走 read/export，照旧 env -u 掉 Claude 凭据
    const g = m.agentFor(used.find((x) => x.name === "glm")!, {}, undefined, undefined, "ghs_install_tok")
      .buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    expect(g.stdin).toBe("ghs_install_tok\nhi");
    expect(g.command).not.toContain("ghs_install_tok");
    expect(g.command.startsWith(`IFS= read -r __c0; export GH_TOKEN="$__c0"; cat | exec env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY `)).toBe(true);
  });

  it("ghToken 和 .env 的 Claude 凭据同时给：token 排在凭据行最后，各读一行、一起 export", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, "CLAUDE_CODE_OAUTH_TOKEN=tok\n");
    const p = m.inspectModels().used[0]!;
    const r = m.agentFor(p, {}, undefined, undefined, "ghs_x").buildPrintCommand({ prompt: "go", dangerouslySkipPermissions: true });
    expect(r.stdin).toBe("tok\nghs_x\ngo");
    expect(r.command).toContain(`IFS= read -r __c0; IFS= read -r __c1; export CLAUDE_CODE_OAUTH_TOKEN="$__c0" GH_TOKEN="$__c1"; cat | exec env `);
    expect(r.command).not.toContain("ghs_x");
    // ANTHROPIC_API_KEY 没从 stdin 给：照旧 env -u 掉（容器里是空串）
    expect(r.command).toContain(`exec env -u ANTHROPIC_API_KEY `);
  });

  it("${VAR} 不在 .sandcastle/.env 里、或值为空且宿主机也没有：报错", () => {
    const root = project({ profiles: { glm: glm() }, phases: phasesAll(["glm"]) }, "GH_TOKEN=x\n");
    // 路径改跟 configDir 走（#1258）：报错里写解析出的完整路径
    // The path follows configDir now (#1258): the error names the resolved full path
    // macOS 的 /var 是指向 /private/var 的软链接，报错里是解析后的真实路径，所以先 realpath。
    // On macOS /var symlinks to /private/var and the error names the resolved real path, so realpath first.
    expect(() => m.inspectModels()).toThrow(`profiles.glm.env.ANTHROPIC_AUTH_TOKEN 引用的 ${VAR} 不在 ${join(realpathSync(root), ".sandcastle/.env")} 里`);
    writeFileSync(".sandcastle/.env", `${VAR}=\n`);
    expect(() => m.inspectModels()).toThrow(`引用的 ${VAR} 不在`);
    // 值为空但宿主机有：sandcastle 会从宿主机取
    process.env[VAR] = "from-host";
    try {
      expect(() => m.inspectModels()).not.toThrow();
    } finally {
      delete process.env[VAR];
    }
  });

  it("没有 .sandcastle/.env：引用变量报错；没被阶段用到的档案不查", () => {
    project({ profiles: { glm: glm(), opus: claude() }, phases: phasesAll(["glm"]) });
    expect(() => m.inspectModels()).toThrow(`引用的 ${VAR} 不在`);
    writeModels({ profiles: { glm: glm(), opus: claude() }, phases: phasesAll(["opus"]) });
    expect(() => m.inspectModels()).not.toThrow();
  });

  it("${VAR} 不是整个值：报错", () => {
    project({ profiles: { a: claude("x", { env: { URL: "https://${HOST}/v1" } }) }, phases: phasesAll(["a"]) });
    expect(() => m.inspectModels()).toThrow("profiles.a.env.URL：${VAR} 只能单独作为整个值");
  });

  it("档案不能覆盖 CLAUDE_CODE_AUTO_COMPACT_WINDOW：忽略并警告", () => {
    project({ profiles: { a: claude("x", { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "500000", FOO: 1 } }) }, phases: phasesAll(["a"]) });
    const { used, warnings } = m.inspectModels();
    expect(used[0]!.env).toEqual({ FOO: "1" });
    expect(warnings.join("\n")).toContain("profiles.a.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW 忽略");
    expect(command(used[0]!)).not.toContain("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  });

  it.each(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"])("档案 env 不能设 %s", (key) => {
    project({ profiles: { a: claude("x", { env: { [key]: "x" } }) }, phases: phasesAll(["a"]) });
    expect(() => m.inspectModels()).toThrow(`profiles.a.env 不能设 ${key}`);
  });

  it("别家档案没设 ANTHROPIC_DEFAULT_HAIKU_MODEL / limitPattern：警告", () => {
    project({ profiles: { other: { model: "x", env: { ANTHROPIC_BASE_URL: "https://example.com" } } }, phases: phasesAll(["other"]) });
    const { warnings } = m.inspectModels();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("profiles.other 发到别家但没设 ANTHROPIC_DEFAULT_HAIKU_MODEL");
    expect(warnings[1]).toContain("没设 limitPattern");
    // reloadModels 把警告打到 stderr
    m.reloadModels();
    expect(warn.mock.calls.flat().join("\n")).toContain("ANTHROPIC_DEFAULT_HAIKU_MODEL");
  });
});

// ---------------------------------------------------------------------------
describe("budget 上下文预算（#824）", () => {
  // 钩子是兜底值，命令行三个环境变量给容器里的会话（hook 读环境变量留给后一个议题）
  // The hook holds fallback values; the three command-line env vars go to the session in the container (hook reads env in a later ticket)
  const print = (p: Profile, phase?: (typeof PHASES)[number]) => m.agentFor(p, { GH_TOKEN: "x" }, phase).buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true }).command;

  it("缺省：档案的 budget 等于缺省对象 150000 / 120000 / 140000", () => {
    project({ profiles: { a: claude("x") }, phases: phasesAll(["a"]) });
    expect(m.inspectModels().used[0]!.budget).toEqual({ total: 150_000, soft: 120_000, hard: 140_000 });
  });

  it("部分覆盖：省掉的项取缺省", () => {
    project({ profiles: { a: claude("x", { budget: { soft: 60_000, hard: 70_000 } }) }, phases: phasesAll(["a"]) });
    expect(m.inspectModels().used[0]!.budget).toEqual({ total: 150_000, soft: 60_000, hard: 70_000 });
    project({ profiles: { a: claude("x", { budget: { total: 200_000 } }) }, phases: phasesAll(["a"]) });
    expect(m.inspectModels().used[0]!.budget).toEqual({ total: 200_000, soft: 120_000, hard: 140_000 });
  });

  it.each([
    ["soft ≥ hard", { soft: 140_000, hard: 140_000 }, "profiles.a.budget.soft 要小于 hard"],
    ["hard > total", { hard: 160_000 }, "profiles.a.budget.hard 不能大于 total"],
    ["部分覆盖后撞线", { total: 130_000 }, "profiles.a.budget.hard 不能大于 total"],
    ["非整数", { soft: 1.5 }, "profiles.a.budget.soft 要是正整数"],
    ["非正数", { total: 0 }, "profiles.a.budget.total 要是正整数"],
    ["字符串", { soft: "120000" }, "profiles.a.budget.soft 要是正整数"],
  ])("不合法（%s）：首次加载就抛", (_name, budget, message) => {
    project({ profiles: { a: claude("x", { budget }) }, phases: phasesAll(["a"]) });
    expect(() => m.inspectModels()).toThrow(message);
  });

  it("budget 不是对象：报错", () => {
    project({ profiles: { a: claude("x", { budget: 120_000 }) }, phases: phasesAll(["a"]) });
    expect(() => m.inspectModels()).toThrow("profiles.a.budget 要是对象");
  });

  it("英文文案：budget 报错带英文明细", async () => {
    (await import("../src/term.ts")).setTermLanguage("en", {});
    project({ profiles: { a: claude("x", { budget: { soft: 140_000, hard: 140_000 } }) }, phases: phasesAll(["a"]) });
    expect(() => m.inspectModels()).toThrow("profiles.a.budget.soft must be less than hard");
  });

  it("首次加载合法、之后热加载改坏了：不抛，提示并沿用上一份", async () => {
    project({ profiles: { a: claude("x") }, phases: phasesAll(["a"]) });
    m.reloadModels();
    writeModels({ profiles: { a: claude("x", { budget: { soft: 140_000, hard: 120_000 } }) }, phases: phasesAll(["a"]) });
    expect(() => m.reloadModels()).not.toThrow();
    expect(warn.mock.calls.flat().join("\n")).toContain("profiles.a.budget.soft 要小于 hard");
    expect(warn.mock.calls.flat().join("\n")).toContain("沿用上一次读到的配置");
    expect((await m.runWithProfile("implement", "#1", async () => done())).profile.budget).toEqual({ total: 150_000, soft: 120_000, hard: 140_000 });
  });

  it("agentFor 在 SANDCASTLE_PROFILE 旁给三个预算环境变量，值取档案合并缺省后的结果", () => {
    project({ profiles: { a: claude("x", { budget: { soft: 60_000 } }) }, phases: phasesAll(["a"]) });
    const [p] = m.inspectModels().used;
    expect(print(p!, "implement")).toContain("SANDCASTLE_PROFILE='a' SANDCASTLE_BUDGET_SOFT='60000' SANDCASTLE_BUDGET_HARD='140000' SANDCASTLE_BUDGET_TOTAL='150000'");
    // 缺省档案用缺省值
    project({ profiles: { a: claude("x") }, phases: phasesAll(["a"]) });
    const cmd = print(m.inspectModels().used[0]!, "implement");
    expect(cmd).toContain("SANDCASTLE_BUDGET_SOFT='120000'");
    expect(cmd).toContain("SANDCASTLE_BUDGET_HARD='140000'");
    expect(cmd).toContain("SANDCASTLE_BUDGET_TOTAL='150000'");
  });

  it("agentFor 的三个预算环境变量在档案同时自定义 soft / hard / total 时都按档案值", () => {
    project({ profiles: { a: claude("x", { budget: { soft: 50_000, hard: 90_000, total: 100_000 } }) }, phases: phasesAll(["a"]) });
    expect(print(m.inspectModels().used[0]!, "implement")).toContain(
      "SANDCASTLE_PROFILE='a' SANDCASTLE_BUDGET_SOFT='50000' SANDCASTLE_BUDGET_HARD='90000' SANDCASTLE_BUDGET_TOTAL='100000'",
    );
  });

  it("recordUsage 的 soft / budgetWrap 用这次会话档案的 soft：档案自定义时按它判", () => {
    project({ profiles: { p1: claude("claude-opus-4-5", { budget: { soft: 50_000, hard: 60_000 } }) }, phases: phasesAll(["p1"]) });
    const p = m.inspectModels().used[0]!;
    const est = { change: 1, criteria: 1, lines: 100, fallback: false };
    const run = (peak: number): AgentRun => ({ stdout: "", iterations: [{ usage: { inputTokens: peak, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 3 } }] });
    expect(m.recordUsage("#9", "implement", run(50_000), "implement", p, false, undefined, { estimate: est })).toMatchObject({ soft: 50_000, budgetWrap: true, peak: 50_000 });
    expect(m.recordUsage("#9", "implement", run(49_999), "implement", p, false, undefined, { estimate: est }).budgetWrap).toBe(false);
  });

  it("hook 的 SOFT / HARD / TOTAL 等于 src 缺省对象的对应项（hook 是兜底值，两处各一份、测试钉住不漂移）", () => {
    expect(SOFT).toBe(m.BUDGET_DEFAULTS.soft);
    expect(HARD).toBe(m.BUDGET_DEFAULTS.hard);
    expect(TOTAL).toBe(m.BUDGET_DEFAULTS.total);
  });
});

// ---------------------------------------------------------------------------
describe("S05d2 按阶段注入凭据（#254）", () => {
  const VAR = "SC_MODELS_TEST_PHASE_KEY";
  const glm = () => ({
    model: "glm-4.6",
    limitPattern: "quota",
    env: { ANTHROPIC_BASE_URL: "https://glm.example/api", ANTHROPIC_AUTH_TOKEN: `\${${VAR}}` },
  });
  const run = (p: Profile, ghToken?: string, allowed?: Record<string, string>) =>
    m.agentFor(p, {}, "review", undefined, ghToken, allowed).buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
  let savedCreds: Record<string, string | undefined> = {};
  beforeEach(() => {
    delete process.env[VAR];
    savedCreds = Object.fromEntries(m.CLAUDE_CREDENTIALS.map((k) => [k, process.env[k]]));
    for (const k of m.CLAUDE_CREDENTIALS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of m.CLAUDE_CREDENTIALS) {
      if (savedCreds[k] === undefined) delete process.env[k];
      else process.env[k] = savedCreds[k]!;
    }
  });

  it("credentialUniverse：.env 的键 ∪ Claude 两个键 ∪ tokenEnv，排序去重；不传 tokenEnv 时不加", () => {
    project({ profiles: { a: claude() }, phases: phasesAll(["a"]) }, `CLAUDE_CODE_OAUTH_TOKEN=tok\n${VAR}=k\nGH_TOKEN=envtok\n`);
    expect(m.credentialUniverse("GITLAB_TOKEN")).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "GITLAB_TOKEN", VAR]);
    expect(m.credentialUniverse()).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", VAR]);
    project({ profiles: { a: claude() }, phases: phasesAll(["a"]) });
    expect(m.credentialUniverse("GH_TOKEN")).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"]);
  });

  it("credentialKeysToClear：全集减容器级可留的键；全部可留时为空", () => {
    expect(m.credentialKeysToClear(["A", "B", "C"], ["B"])).toEqual(["A", "C"]);
    expect(m.credentialKeysToClear(["A", "B"], ["A", "B"])).toEqual([]);
    expect(m.credentialKeysToClear([], [])).toEqual([]);
  });

  it("containerCredentialsCleared 另外接收要清空的键：不传时输出不变，传了叠加成空串", () => {
    expect(m.containerCredentialsCleared(false)).toEqual(m.CLAUDE_CREDENTIALS_CLEARED);
    expect(m.containerCredentialsCleared(true, [])).toEqual({ ...m.CLAUDE_CREDENTIALS_CLEARED, GH_TOKEN: "" });
    expect(m.containerCredentialsCleared(false, ["A", "GH_TOKEN"])).toEqual({ ...m.CLAUDE_CREDENTIALS_CLEARED, A: "", GH_TOKEN: "" });
  });

  it("ghRepoEnv：只有 ECS + github 且宿主机解析出仓库时注入 GH_REPO，企业版主机再加 GH_HOST", () => {
    // ECS + github：有 GH_REPO、无 GH_HOST（github.com 不用指主机）
    expect(m.ghRepoEnv(true, "github", { nameWithOwner: "o/r" })).toEqual({ GH_REPO: "o/r" });
    // 企业版（url 主机不是 github.com）多一个 GH_HOST
    expect(m.ghRepoEnv(true, "github", { nameWithOwner: "o/r", host: "ghe.example.com" })).toEqual({ GH_REPO: "o/r", GH_HOST: "ghe.example.com" });
    // 非 ECS（Podman bind-mount 真仓库，行为不变）、forge 不是 github、没解析出仓库：都不注入
    expect(m.ghRepoEnv(false, "github", { nameWithOwner: "o/r" })).toEqual({});
    expect(m.ghRepoEnv(true, "gitlab", { nameWithOwner: "o/r" })).toEqual({});
    expect(m.ghRepoEnv(true, "github", undefined)).toEqual({});
  });

  it("配了清单：会话 stdin 只有本阶段允许的凭据，命令行里没有值，env -u 掉其余受管键", () => {
    project({ profiles: { glm: glm(), opus: claude() }, phases: phasesAll(["opus", "glm"]) }, `CLAUDE_CODE_OAUTH_TOKEN=tok-secret\nANTHROPIC_API_KEY=key-secret\n${VAR}=k-secret\n`);
    const used = m.inspectModels().used;
    const allowed = { CLAUDE_CODE_OAUTH_TOKEN: "tok-secret", [VAR]: "k-secret" };
    const r = run(used.find((x) => x.name === "opus")!, undefined, allowed);
    expect(r.stdin).toBe("tok-secret\nk-secret\nhi");
    expect(r.command).not.toContain("tok-secret");
    expect(r.command).not.toContain("k-secret");
    expect(r.command).not.toContain("key-secret");
    expect(r.command).toContain(`IFS= read -r __s0; IFS= read -r __s1; export CLAUDE_CODE_OAUTH_TOKEN="$__s0" ${VAR}="$__s1"; `);
    // 本阶段不允许的 ANTHROPIC_API_KEY 与允许了但没有值的 GH_TOKEN 都 env -u
    expect(r.command).toContain(`exec env -u ANTHROPIC_API_KEY -u GH_TOKEN SANDCASTLE_PROFILE='opus' SANDCASTLE_BUDGET_SOFT='120000' SANDCASTLE_BUDGET_HARD='140000' SANDCASTLE_BUDGET_TOTAL='150000' SANDCASTLE_PHASE='review' claude `);

    // 第三方档案：清单里的 Claude 键照样不给，其余允许的键照给
    const g = run(used.find((x) => x.name === "glm")!, undefined, { ...allowed, ANTHROPIC_API_KEY: "key-secret" });
    expect(g.stdin).toBe("k-secret\nhi");
    expect(g.command).not.toContain("key-secret");
    expect(g.command.startsWith(`IFS= read -r __s0; export ${VAR}="$__s0"; cat | exec env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u GH_TOKEN ANTHROPIC_BASE_URL='https://glm.example/api' `)).toBe(true);
  });

  it("ghToken 按清单过滤：被排除时不进 stdin、被 env -u；被允许时并入（值盖掉 .env 残留）", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, `CLAUDE_CODE_OAUTH_TOKEN=tok\nGH_TOKEN=stale-env-token\n`);
    const p = m.inspectModels().used[0]!;
    // review 阶段不允许 GH_TOKEN：token 不进 stdin，命令行里也没有
    const out = run(p, "ghs_install_tok", { CLAUDE_CODE_OAUTH_TOKEN: "tok" });
    expect(out.stdin).toBe("tok\nhi");
    expect(out.command).not.toContain("ghs_install_tok");
    expect(out.command).not.toContain("stale-env-token");
    expect(out.command).toContain(`exec env -u ANTHROPIC_API_KEY -u GH_TOKEN SANDCASTLE_PROFILE='opus' SANDCASTLE_BUDGET_SOFT='120000' SANDCASTLE_BUDGET_HARD='140000' SANDCASTLE_BUDGET_TOTAL='150000' SANDCASTLE_PHASE='review' claude `);

    // 允许 GH_TOKEN：agentApp 现签的 token 盖掉 .env 里的残留值
    const inToken = run(p, "ghs_install_tok", { CLAUDE_CODE_OAUTH_TOKEN: "tok", GH_TOKEN: "stale-env-token" });
    expect(inToken.stdin).toBe("tok\nghs_install_tok\nhi");
    expect(inToken.command).toContain(`IFS= read -r __s0; IFS= read -r __s1; export CLAUDE_CODE_OAUTH_TOKEN="$__s0" GH_TOKEN="$__s1"; `);
    expect(inToken.command).not.toContain("ghs_install_tok");
    expect(inToken.command).toContain(`exec env -u ANTHROPIC_API_KEY SANDCASTLE_PROFILE='opus' SANDCASTLE_BUDGET_SOFT='120000' SANDCASTLE_BUDGET_HARD='140000' SANDCASTLE_BUDGET_TOTAL='150000' SANDCASTLE_PHASE='review' claude `);
  });

  it("通知 webhook 键 fail-closed：exclude 里的键不进全集；即使 allowed 带了它，agentFor 也不注入、照样 env -u", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, `CLAUDE_CODE_OAUTH_TOKEN=tok\nSANDPIPE_NOTIFY_WEBHOOK=https://hook-secret\n`);
    expect(m.credentialUniverse("GH_TOKEN")).toContain("SANDPIPE_NOTIFY_WEBHOOK");
    expect(m.credentialUniverse("GH_TOKEN", ["SANDPIPE_NOTIFY_WEBHOOK"])).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"]);
    const p = m.inspectModels().used[0]!;
    const r = m.agentFor(p, {}, "implement", undefined, undefined, { CLAUDE_CODE_OAUTH_TOKEN: "tok", SANDPIPE_NOTIFY_WEBHOOK: "https://hook-secret" }, ["SANDPIPE_NOTIFY_WEBHOOK"])
      .buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    expect(r.stdin).toBe("tok\nhi");
    expect(r.stdin).not.toContain("hook-secret");
    expect(r.command).not.toContain("hook-secret");
    expect(r.command).toContain("-u SANDPIPE_NOTIFY_WEBHOOK");
    // exclude 的键 .env 里没有时也照样 env -u
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, `CLAUDE_CODE_OAUTH_TOKEN=tok\n`);
    const q = m.agentFor(m.inspectModels().used[0]!, {}, "implement", undefined, undefined, { CLAUDE_CODE_OAUTH_TOKEN: "tok" }, ["SANDPIPE_NOTIFY_WEBHOOK"])
      .buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    expect(q.command).toContain("-u SANDPIPE_NOTIFY_WEBHOOK");
  });

  it("清单允许的键没有值：不注入也不 read，只 env -u（容器级是空串）", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, `${VAR}=k\n`);
    const p = m.inspectModels().used[0]!;
    const r = run(p, undefined, { ANTHROPIC_API_KEY: "", [VAR]: "k" });
    expect(r.stdin).toBe("k\nhi");
    expect(r.command).toContain(`IFS= read -r __s0; export ${VAR}="$__s0"; `);
    expect(r.command).toContain(`exec env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u GH_TOKEN SANDCASTLE_PROFILE='opus' `);
  });

  it("accept 会话不拿平台 token（#706、ADR 0017）：没配清单也走清单路径，GH_TOKEN env -u、.env 残留值不给，安装 token 不签", () => {
    // main 的接线：没配 runPolicy.credentials 时 allowedCredentials 对 accept 也给清单——acceptCredentials(全集, 现读值, tokenEnv)，
    // runAgent 对 accept 不签 agentApp 的安装 token（ghToken 恒 undefined），这里按同样的参数组合 agentFor。
    // main's wiring: without runPolicy.credentials, allowedCredentials still returns a list for accept —
    // acceptCredentials(universe, fresh, tokenEnv) — and runAgent mints no agentApp installation token for accept
    // (ghToken always undefined); agentFor is composed here with the same arguments.
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, `CLAUDE_CODE_OAUTH_TOKEN=tok\nGH_TOKEN=stale-env-token\n`);
    const p = m.inspectModels().used[0]!;
    const allowed = acceptCredentials(m.credentialUniverse("GH_TOKEN"), m.sandcastleEnv(), "GH_TOKEN");
    const r = m.agentFor(p, {}, "accept", undefined, undefined, allowed, ["SANDPIPE_NOTIFY_WEBHOOK"])
      .buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    expect(r.stdin).toBe("tok\nhi");
    expect(r.command).not.toContain("stale-env-token");
    expect(r.command).toContain(`IFS= read -r __s0; export CLAUDE_CODE_OAUTH_TOKEN="$__s0"; `);
    expect(r.command).toContain(`exec env -u ANTHROPIC_API_KEY -u GH_TOKEN -u SANDPIPE_NOTIFY_WEBHOOK SANDCASTLE_PROFILE='opus' SANDCASTLE_BUDGET_SOFT='120000' SANDCASTLE_BUDGET_HARD='140000' SANDCASTLE_BUDGET_TOTAL='150000' SANDCASTLE_PHASE='accept' claude `);
  });

  it("accept 会话不拿任何已知平台 token 键（#713、ADR 0017）：.env 里有 GITLAB_TOKEN 时命令行 -u GITLAB_TOKEN、值不进 stdin", () => {
    // #706 那条的推广：.env 同时放 forge 键以外的平台 token（GitHub 项目里常见的 GITHUB_TOKEN / GITLAB_TOKEN）时，
    // acceptCredentials 靠固定清单（PLATFORM_TOKEN_KEYS）把它也去掉，agentFor 的受管集合让残留值只落 env -u。
    // A generalization of the #706 case: with another platform's token in .env besides the forge key (GITHUB_TOKEN /
    // GITLAB_TOKEN are common in GitHub projects), acceptCredentials drops it too via the fixed list
    // (PLATFORM_TOKEN_KEYS), and agentFor's managed set leaves the leftover value only on env -u.
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, `CLAUDE_CODE_OAUTH_TOKEN=tok\nGH_TOKEN=stale-env-token\nGITLAB_TOKEN=gl-env-token\n`);
    const p = m.inspectModels().used[0]!;
    const allowed = acceptCredentials(m.credentialUniverse("GH_TOKEN"), m.sandcastleEnv(), "GH_TOKEN");
    const r = m.agentFor(p, {}, "accept", undefined, undefined, allowed, ["SANDPIPE_NOTIFY_WEBHOOK"])
      .buildPrintCommand({ prompt: "hi", dangerouslySkipPermissions: true });
    expect(r.stdin).toBe("tok\nhi");
    expect(r.command).not.toContain("gl-env-token");
    expect(r.command).toContain(`exec env -u ANTHROPIC_API_KEY -u GH_TOKEN -u GITLAB_TOKEN -u SANDPIPE_NOTIFY_WEBHOOK SANDCASTLE_PROFILE='opus' SANDCASTLE_BUDGET_SOFT='120000' SANDCASTLE_BUDGET_HARD='140000' SANDCASTLE_BUDGET_TOTAL='150000' SANDCASTLE_PHASE='accept' claude `);
  });
});

// ---------------------------------------------------------------------------
describe("missingCredentials（run 每轮预检用的凭据检查，#62）", () => {
  const VAR = "SC_MODELS_TEST_GLM_KEY";
  const glm = () => ({
    model: "glm-4.6",
    limitPattern: "quota",
    env: { ANTHROPIC_BASE_URL: "https://glm.example/api", ANTHROPIC_AUTH_TOKEN: `\${${VAR}}`, ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air" },
  });
  // 宿主机上的 Claude 凭据会被当成 .env 空值的来源，用例里先拿掉，结束时还原。
  let savedCreds: Record<string, string | undefined> = {};
  beforeEach(() => {
    delete process.env[VAR];
    savedCreds = Object.fromEntries(m.CLAUDE_CREDENTIALS.map((k) => [k, process.env[k]]));
    for (const k of m.CLAUDE_CREDENTIALS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of m.CLAUDE_CREDENTIALS) {
      if (savedCreds[k] === undefined) delete process.env[k];
      else process.env[k] = savedCreds[k];
    }
  });

  it("没调 reloadModels（config 还没读）或只有别家档案：不算缺失，返回空", () => {
    expect(m.missingCredentials()).toEqual([]);
    project({ profiles: { glm: glm() }, phases: phasesAll(["glm"]) }, `${VAR}=k\nGH_TOKEN=x\n`);
    m.reloadModels();
    expect(m.missingCredentials()).toEqual([]);
  });

  it("被用到的档案里有 Claude 的、.env 没有任何 Claude 凭据：返回变量名；补上 token 后恢复为空", () => {
    project({ profiles: { glm: glm(), opus: claude() }, phases: phasesAll(["opus"]) }, `${VAR}=k\nGH_TOKEN=x\n`);
    m.reloadModels();
    expect(m.missingCredentials()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN / ANTHROPIC_API_KEY"]);
    writeFileSync(".sandcastle/.env", `CLAUDE_CODE_OAUTH_TOKEN=tok\n${VAR}=k\nGH_TOKEN=x\n`);
    m.reloadModels();
    expect(m.missingCredentials()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe("会话认证失效（#62 之三）", () => {
  beforeEach(() => {
    project({
      profiles: { opus: claude(), glm: { model: "glm-4.6", env: { ANTHROPIC_BASE_URL: "https://glm.example" } } },
      phases: phasesAll(["opus", "glm"]),
    });
    m.reloadModels();
  });

  it("认证文本作为最后的输出、不带完成信号返回：抛 AgentAuthError，不换档案、不记限额、不调 onLimited", async () => {
    const tried: string[] = [];
    const limited = vi.fn();
    const err = await m
      .runWithProfile("implement", "#7", async (p) => {
        tried.push(p.name);
        return p.name === "opus" ? { iterations: [], stdout: "...\nOAuth token has expired\n" } : done();
      }, limited)
      .catch((e: unknown) => e);
    // vi.resetModules 后 lifecycle 是另一个实例，instanceof 不可靠：认 name 和消息前缀。
    // After vi.resetModules lifecycle is another instance, so instanceof is unreliable: check the name and message prefix.
    expect((err as Error).name).toBe("AgentAuthError");
    expect((err as Error).message).toBe("agent auth: OAuth token has expired");
    expect(tried).toEqual(["opus"]);
    expect(limited).not.toHaveBeenCalled();
    expect(existsSync(".sandcastle/logs/limits.json")).toBe(false);
  });

  it("认证报错抛出来也认（AGENT_AUTH_PATTERN 对所有档案生效）：抛 AgentAuthError，不换档案、不记限额", async () => {
    const tried: string[] = [];
    const err = await m
      .runWithProfile("implement", "#7", async (p) => {
        tried.push(p.name);
        throw new Error("API Error: 401 · Invalid API key · Please run /login");
      })
      .catch((e: unknown) => e);
    expect((err as Error).name).toBe("AgentAuthError");
    expect((err as Error).message).toBe("agent auth: API Error: 401 · Invalid API key · Please run /login");
    expect(tried).toEqual(["opus"]);
    expect(existsSync(".sandcastle/logs/limits.json")).toBe(false);
  });

  it("带完成信号、输出里提到 401 的不算：照常返回", async () => {
    const { profile, run } = await m.runWithProfile("implement", "#9", async () => done(`讨论 API Error: 401 这个报错`));
    expect(profile.name).toBe("opus");
    expect(run.stdout).toContain("401");
  });

  // 两条收窄（#142 打回后定的）：review / prep 会话正常结束也没有完成信号，
  // 结论里引用到的认证关键词不能当成认证失效，否则整条运行会卡在 30 分钟一次的重跑上。
  // Two narrowings (decided after #142's review): review / prep sessions end normally without a
  // completion signal either, and a quoted auth keyword in their conclusions must not count as an
  // auth failure, or the whole run would hang on the once-every-30-minutes rerun loop.
  it("不带完成信号但输出很长（trim 后超过 500 字）、句子中间引用到关键词：不算，照常返回", async () => {
    const stdout = `结论：本次讨论了认证报错的写法，会话里出现过 "authentication_error" 与 \`please run /login\` 两种文本。${"x".repeat(600)}综上：不构成失败。`;
    const { profile, run } = await m.runWithProfile("implement", "#9", async () => ({ iterations: [], stdout }));
    expect(profile.name).toBe("opus");
    expect(run.stdout).toContain("authentication_error");
  });

  it("不带完成信号、输出很短，但关键词只在句子中间或反引号里：不算，照常返回", async () => {
    const stdout = "结论：那个会话报的是 authentication_error 的一种，处理见 `please run /login` 一节。\n";
    const { run } = await m.runWithProfile("implement", "#9", async () => ({ iterations: [], stdout }));
    expect(run.stdout).toContain("authentication_error");
  });

  it("输出很短、某一行以报错开头（允许 Error: 一类前缀）：抛 AgentAuthError", async () => {
    const err = await m
      .runWithProfile("implement", "#7", async () => ({ iterations: [], stdout: "\n  Error: invalid API key\n" }))
      .catch((e: unknown) => e);
    expect((err as Error).name).toBe("AgentAuthError");
    expect((err as Error).message).toBe("agent auth: Error: invalid API key");
  });

  it("credentialsFingerprint：.env 的值改了指纹就变，键换序不变，改回去还原", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, "ANTHROPIC_API_KEY=one\n");
    m.reloadModels();
    const first = m.credentialsFingerprint();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(".sandcastle/.env", "ANTHROPIC_API_KEY=two\n");
    expect(m.credentialsFingerprint()).not.toBe(first);
    writeFileSync(".sandcastle/.env", "ANTHROPIC_API_KEY=one\n");
    expect(m.credentialsFingerprint()).toBe(first);
    // 键的顺序不影响：指纹只用来比较「换过没有」 / Key order doesn't matter: the fingerprint only compares "has it changed"
    writeFileSync(".sandcastle/.env", "ANTHROPIC_API_KEY=one\nCLAUDE_CODE_OAUTH_TOKEN=tok\n");
    const two = m.credentialsFingerprint();
    writeFileSync(".sandcastle/.env", "CLAUDE_CODE_OAUTH_TOKEN=tok\nANTHROPIC_API_KEY=one\n");
    expect(m.credentialsFingerprint()).toBe(two);
  });
});

// ---------------------------------------------------------------------------
describe("N1e 热重载 reloadModels", () => {
  it("改 models.json 后再 reloadModels 生效", async () => {
    project({ profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["opus"]) });
    m.reloadModels();
    expect(log.mock.calls.flat().join("\n")).toContain("implement=opus");
    expect((await m.runWithProfile("implement", "#1", async () => done())).profile.name).toBe("opus");

    writeModels({ profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["sonnet", "opus"]) });
    // 没 reload 之前还是旧配置
    expect((await m.runWithProfile("implement", "#1", async () => done())).profile.name).toBe("opus");
    m.reloadModels();
    expect(log.mock.calls.flat().join("\n")).toContain("implement=sonnet→opus");
    expect((await m.runWithProfile("implement", "#1", async () => done())).profile.name).toBe("sonnet");
  });

  it("之后改坏了：不抛，提示并沿用上一份", async () => {
    project({ profiles: { sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["sonnet"]) });
    m.reloadModels();
    writeModels("{ not json");
    expect(() => m.reloadModels()).not.toThrow();
    expect(warn.mock.calls.flat().join("\n")).toMatch(/不是合法的 JSON.*沿用上一次读到的配置/);
    expect(warn.mock.calls.flat().join("\n")).toContain(".sandcastle/models.json：");
    expect(warn.mock.calls.flat().join("\n")).not.toContain("Error: ");
    writeModels({ profiles: { sonnet: claude() }, phases: phasesAll(["ghost"]) });
    expect(() => m.reloadModels()).not.toThrow();
    expect(warn.mock.calls.flat().join("\n")).toContain("档案 ghost 不在 profiles 里");
    expect((await m.runWithProfile("implement", "#1", async () => done())).profile).toMatchObject({ name: "sonnet", model: "claude-sonnet-4-5" });
  });

  it("英文下改坏了：提示用半角冒号，不带「Error: 」前缀", async () => {
    (await import("../src/term.ts")).setTermLanguage("en", {});
    project({ profiles: { sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["sonnet"]) });
    m.reloadModels();
    writeModels("{ not json");
    m.reloadModels();
    const text = warn.mock.calls.flat().join("\n");
    expect(text).toMatch(/⚠ .*\/\.sandcastle\/models\.json: invalid JSON: .*; keeping the previously loaded config/);
    expect(text).not.toContain("Error: ");
    expect(text).not.toContain("：");
  });

  it("同一份配置 reload 两次：Models 行只打一次", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) });
    m.reloadModels();
    m.reloadModels();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toMatch(/^模型：prep=opus/);
  });

  it("只是格式变了（空白不同）：不算变化", () => {
    const models = { profiles: { opus: claude() }, phases: phasesAll(["opus"]) };
    project(models);
    m.reloadModels();
    writeModels(JSON.stringify(models, null, 2));
    m.reloadModels();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("改了 phases 再 reload：多打一行「模型配置已更新」", () => {
    project({ profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["opus"]) });
    m.reloadModels();
    writeModels({ profiles: { opus: claude(), sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["opus"], { implement: ["sonnet"] }) });
    m.reloadModels();
    m.reloadModels();
    expect(log).toHaveBeenCalledTimes(2);
    expect(String(log.mock.calls[1]![0])).toContain("模型配置已更新");
    expect(String(log.mock.calls[1]![0])).toContain("implement=sonnet");
  });

  it("只改档案的 model：也打「模型配置已更新」", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) });
    m.reloadModels();
    writeModels({ profiles: { opus: claude("claude-opus-4-6") }, phases: phasesAll(["opus"]) });
    m.reloadModels();
    expect(log).toHaveBeenCalledTimes(2);
    expect(String(log.mock.calls[1]![0])).toContain("模型配置已更新");
  });

  it("带警告的配置 reload 两次：警告只打一次", () => {
    project({ profiles: { other: { model: "x", env: { ANTHROPIC_BASE_URL: "https://example.com" } } }, phases: phasesAll(["other"]) });
    m.reloadModels();
    const once = warn.mock.calls.length;
    expect(once).toBeGreaterThan(0);
    m.reloadModels();
    expect(warn).toHaveBeenCalledTimes(once);
  });

  it("配置变了但警告文本没变：只打「已更新」，警告不重打", () => {
    const other = (model: string) => ({ profiles: { other: { model, env: { ANTHROPIC_BASE_URL: "https://example.com" } } }, phases: phasesAll(["other"]) });
    project(other("x"));
    m.reloadModels();
    const once = warn.mock.calls.length;
    writeModels(other("y"));
    m.reloadModels();
    expect(warn).toHaveBeenCalledTimes(once);
    expect(String(log.mock.calls[1]![0])).toContain("模型配置已更新");
  });

  it("改坏后又改回原样：每轮提示沿用，改回后不打「已更新」", () => {
    const models = { profiles: { sonnet: claude("claude-sonnet-4-5") }, phases: phasesAll(["sonnet"]) };
    project(models);
    m.reloadModels();
    writeModels("{ not json");
    m.reloadModels();
    m.reloadModels();
    expect(warn.mock.calls.flat().filter((s: unknown) => String(s).includes("沿用上一次读到的配置"))).toHaveLength(2);
    writeModels(models);
    m.reloadModels();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("第一次就读不成：直接抛", () => {
    project("{ not json");
    expect(() => m.reloadModels()).toThrow("不是合法的 JSON");
  });

  it("models.json 不存在：第一次抛", () => {
    process.chdir(mkdtempSync(join(tmpdir(), "sc-models-empty-")));
    expect(() => m.reloadModels()).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("N1f 用量记录", () => {
  const profile = (): Profile => {
    project({ profiles: { p1: claude("claude-opus-4-5") }, phases: phasesAll(["p1"]) });
    return m.inspectModels().used[0]!;
  };
  const sessionFile = () => {
    const file = join(mkdtempSync(join(tmpdir(), "sc-session-")), "s.jsonl");
    const a = (id: string, u: [number, number, number, number]) =>
      JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: u[0], cache_creation_input_tokens: u[1], cache_read_input_tokens: u[2], output_tokens: u[3] } } });
    writeFileSync(
      file,
      [
        a("m1", [10, 100, 0, 5]),
        a("m1", [10, 100, 0, 20]), // 同一条消息分多行写：按 id 去重取最后一行
        JSON.stringify({ type: "user", message: { content: "x" } }),
        a("m2", [4, 50, 3000, 40]),
        "{broken",
        "",
      ].join("\n"),
    );
    return file;
  };

  it("agentFor 带 onModelUsage：result 行的 modelUsage 原样回调，其余行、坏 JSON、没有 modelUsage 的 result 行不回调；返回值与不传时相同", () => {
    const p = profile();
    const got: unknown[] = [];
    const wrapped = m.agentFor(p, {}, "implement", (mu) => got.push(mu));
    const usage = { "claude-opus-4-5": { inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4, costUSD: 0.01 } };
    const resultLine = JSON.stringify({ type: "result", result: "x", modelUsage: usage });
    expect(wrapped.parseStreamLine(resultLine)).toEqual(m.agentFor(p, {}).parseStreamLine(resultLine));
    expect(got).toEqual([usage]);
    wrapped.parseStreamLine('{"type":"assistant","message":{"content":"hi"}}');
    wrapped.parseStreamLine("{broken");
    wrapped.parseStreamLine('{"type":"result","result":"y"}');
    expect(got).toHaveLength(1);
  });

  it("recordUsage 按会话汇总并追加到 usage.jsonl，每条带 issue / phase / profile / model / peak", () => {
    const p = profile();
    const run: AgentRun = {
      stdout: "",
      iterations: [
        { sessionFilePath: sessionFile() },
        { usage: { inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 1000, outputTokens: 7 } },
        {},
      ],
    };
    const rec = m.recordUsage("#12", "implement", run, "implement", p);
    expect(rec).toMatchObject({
      issue: "#12", phase: "implement", run: "implement", profile: "p1", model: "claude-opus-4-5",
      sessions: 3, input: 15, cacheCreation: 152, cacheRead: 4000, output: 67, peak: 3054,
    });
    expect(Number.isNaN(Date.parse(rec.at))).toBe(false);
    m.recordUsage("#12", "review", { stdout: "", iterations: [{ sessionFilePath: "/nonexistent/x.jsonl" }] }, "review", p);
    m.recordUsage("#12", "re-review", { stdout: "", iterations: [] }, "re-review", p);

    const lines = readFileSync(".sandcastle/logs/usage.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual(rec);
    expect(lines[1]).toMatchObject({ issue: "#12", phase: "review", profile: "p1", model: "claude-opus-4-5", sessions: 1, peak: 0 });
    expect(lines[2]).toMatchObject({ issue: "#12", phase: "re-review", run: "re-review", sessions: 0 });
    for (const l of lines) expect(Object.keys(l)).toEqual(expect.arrayContaining(["issue", "phase", "profile", "model", "peak"]));
  });

  it("recordUsage 解析会话 JSONL 得出 warmup：按原始行顺序第一条动手的 assistant 行取 input + 缓存写 + 缓存读（不含 output）；Read 与只读 Bash 不算、同 id 多行不去重；多 run 取第一个有 warmup 的会话", () => {
    const p = profile();
    const file = (lines: string[]) => {
      const f = join(mkdtempSync(join(tmpdir(), "sc-warmup-")), "s.jsonl");
      writeFileSync(f, lines.join("\n"));
      return f;
    };
    // content 可传 tool_use 块数组（也保留字符串形态，JSONL 里两种都有）。 / content takes a tool_use block array (the string form stays too; the JSONL has both).
    const a = (id: string, u: [number, number, number, number], content: unknown = "text") =>
      JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: u[0], cache_creation_input_tokens: u[1], cache_read_input_tokens: u[2], output_tokens: u[3] }, content } });
    const tool = (name: string) => [{ type: "tool_use", id: "t1", name, input: {} }];
    const bash = (cmd: string) => [{ type: "tool_use", id: "t1", name: "Bash", input: { command: cmd } }];
    const rec = (lines: string[]) => m.recordUsage("#7", "implement", { stdout: "", iterations: [{ sessionFilePath: file(lines) }] }, "implement", p);
    // Edit 之前有 Read：warmup 是 Edit 那行（200 + 30 + 700 = 930），不是 Read 那行
    expect(rec([a("r1", [100, 10, 500, 5], tool("Read")), a("e1", [200, 30, 700, 8], tool("Edit"))]).warmup).toBe(930);
    // Write / MultiEdit 同样算
    expect(rec([a("w1", [1, 2, 3, 4], tool("Write"))]).warmup).toBe(6);
    expect(rec([a("mm", [10, 20, 30, 40], tool("MultiEdit"))]).warmup).toBe(60);
    // 同一条消息分两行写：warmup 按原始行序取第一条（930），不像 token 合计那样按 id 去重取最后一行
    expect(rec([a("e1", [200, 30, 700, 8], tool("Edit")), a("e1", [300, 40, 800, 20], tool("Edit"))]).warmup).toBe(930);
    // 没有 Edit 类调用（只有 Read、只读 Bash、content 是字符串）：不写 warmup；没有会话文件（退回 usage 快照）也不写
    expect("warmup" in rec([a("r1", [100, 10, 500, 5], tool("Read"))])).toBe(false);
    expect("warmup" in rec([a("s1", [7, 0, 0, 1], "just text")])).toBe(false);
    // 只读 Bash（grep、cat）不算动手：会话里只有它们时不写 warmup
    expect("warmup" in rec([a("g1", [100, 10, 500, 5], bash("grep -n x src/a.ts")), a("c1", [50, 5, 200, 3], bash("cat src/a.ts"))])).toBe(false);
    expect("warmup" in m.recordUsage("#7", "implement", { stdout: "", iterations: [{ usage: { inputTokens: 9, cacheCreationInputTokens: 9, cacheReadInputTokens: 9, outputTokens: 9 } }] }, "implement", p)).toBe(false);
    // 多 run：第一个会话没有 Edit、第二个有 → 取第一个有 warmup 的会话（reduce 初值不带 warmup，不会写出 0）
    const multi = m.recordUsage("#7", "implement", {
      stdout: "",
      iterations: [{ sessionFilePath: file([a("r1", [100, 10, 500, 5], tool("Read"))]) }, { sessionFilePath: file([a("e1", [200, 30, 700, 8], tool("Edit"))]) }],
    }, "implement", p);
    expect(multi.warmup).toBe(930);
    expect(multi).toMatchObject({ sessions: 2, peak: 930 });
  });

  it("recordUsage 的 warmup 口径（#831）：先用 Bash 只读再 heredoc 写文件，warmup 取写文件那一行的上下文（#805 之外的第三种动手）", () => {
    const p = profile();
    const file = (lines: string[]) => {
      const f = join(mkdtempSync(join(tmpdir(), "sc-warmup-")), "s.jsonl");
      writeFileSync(f, lines.join("\n"));
      return f;
    };
    const a = (id: string, u: [number, number, number, number], content: unknown = "text") =>
      JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: u[0], cache_creation_input_tokens: u[1], cache_read_input_tokens: u[2], output_tokens: u[3] }, content } });
    const bash = (cmd: string) => [{ type: "tool_use", id: "t1", name: "Bash", input: { command: cmd } }];
    const rec = (lines: string[]) => m.recordUsage("#7", "implement", { stdout: "", iterations: [{ sessionFilePath: file(lines) }] }, "implement", p);
    // grep 只读不算动手：warmup 是 heredoc 写文件那行（200 + 30 + 700 = 930），不是 grep 那行
    expect(rec([a("b1", [100, 10, 500, 5], bash("grep -n x src/a.ts")), a("b2", [200, 30, 700, 8], bash("cat > f.ts <<'EOF'\nconst a = 1;\nEOF"))]).warmup).toBe(930);
    // 只有只读 Bash（grep、sed -n）：照旧不写 warmup
    expect("warmup" in rec([a("b1", [100, 10, 500, 5], bash("grep -n x src/a.ts")), a("b2", [50, 5, 200, 3], bash("sed -n '1,5p' src/a.ts"))])).toBe(false);
  });

  it("recordUsage 数 Stop hook 拦截（#847）：只认白名单形态（type=user、isMeta=true、rowSource=\"hook\"、字符串 content）且原始行含 sandcastle:stop-blocked 才计一次；api-request-blob、attachment、queue-operation、system 摘要、首条 prompt 带标记一律不算；多会话相加；没有拦截不写字段", () => {
    const p = profile();
    const file = (lines: string[]) => {
      const f = join(mkdtempSync(join(tmpdir(), "sc-stop-")), "s.jsonl");
      writeFileSync(f, lines.join("\n"));
      return f;
    };
    const a = (id: string, u: [number, number, number, number], content: unknown = "text") =>
      JSON.stringify({ type: "assistant", message: { id, usage: { input_tokens: u[0], cache_creation_input_tokens: u[1], cache_read_input_tokens: u[2], output_tokens: u[3] }, content } });
    const MARK = "sandcastle:stop-blocked";
    const REASON = `后台任务：现在就前台等结果再收尾（${MARK}）`;
    // 反馈条目按真实会话核对过的形态（#849 验收打回后改白名单）：Claude Code 在拦下一次后写入 type=user、
    // isMeta=true、rowSource="hook" 的行，message.content 是整段 reason 字符串。其余是同一次拦截里也会带标记的
    // 真实干扰形态：请求 blob、system 的 stop_hook_summary（stopReason 原文）、attachment、queue-operation、
    // 首条任务 prompt（字符串 content 但 rowSource="local"）、模型读 hook 源码的 tool_result、assistant 复述。
    // The feedback entry follows the shape verified in a real session (whitelist after the #849 rejection): Claude Code
    // writes one type=user line with isMeta=true and rowSource="hook" after blocking, message.content the whole reason
    // as a string. The rest are real noise shapes carrying the same block's marker: the request blob, the system
    // stop_hook_summary (stopReason verbatim), attachments, queue-operations, the first task prompt (string content but
    // rowSource="local"), the tool_result of the model reading the hook's source, and assistant restatement.
    const feedback = () => JSON.stringify({ type: "user", isMeta: true, rowSource: "hook", uuid: "fb1", message: { role: "user", content: `Stop hook feedback:\n${REASON}` } });
    const blob = () => JSON.stringify({ type: "api-request-blob", hash: "h1", sessionId: "s1", message: { role: "user", content: [{ type: "text", text: REASON }] } });
    const stopSummary = () => JSON.stringify({ type: "system", subtype: "stop_hook_summary", stopReason: REASON });
    const attachment = () => JSON.stringify({ type: "attachment", attachment: { type: "session_context", content: MARK } });
    const queueOp = () => JSON.stringify({ type: "queue-operation", operation: { prompt: `继续（${MARK}）` } });
    const firstPrompt = () => JSON.stringify({ type: "user", rowSource: "local", message: { role: "user", content: `议题正文：数一下 ${MARK}` } });
    const toolResult = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: text }] } });
    const rec = (lines: string[]) => m.recordUsage("#7", "implement", { stdout: "", iterations: [{ sessionFilePath: file(lines) }] }, "implement", p);
    expect(rec([feedback()]).stopBlocked).toBe(1);
    expect(rec([feedback(), feedback()]).stopBlocked).toBe(2);
    // 同一次拦截的 reason 原样出现在请求 blob、system 摘要里也只算那一条反馈。 / The same block's reason reappearing verbatim in the request blob and system summary still counts just that one feedback entry.
    expect(rec([feedback(), blob(), stopSummary()]).stopBlocked).toBe(1);
    // 其余类型即使带标记也一律不计（宁可少算不多算）。 / Every other kind never counts even with the marker (prefer undercounting).
    expect("stopBlocked" in rec([blob()])).toBe(false);
    expect("stopBlocked" in rec([stopSummary()])).toBe(false);
    expect("stopBlocked" in rec([attachment()])).toBe(false);
    expect("stopBlocked" in rec([queueOp()])).toBe(false);
    expect("stopBlocked" in rec([firstPrompt()])).toBe(false);
    expect("stopBlocked" in rec([a("x1", [1, 2, 3, 4], `收尾原因（${MARK}）`)])).toBe(false);
    expect("stopBlocked" in rec([toolResult(`read claude/hooks/sandcastle-context.mjs: ${MARK}`)])).toBe(false);
    // 反馈条目缺 isMeta / rowSource、content 不是字符串都不认。 / A feedback entry missing isMeta / rowSource, or with non-string content, isn't recognized either.
    expect("stopBlocked" in rec([JSON.stringify({ type: "user", rowSource: "hook", message: { role: "user", content: REASON } })])).toBe(false);
    // 多会话相加：两个会话各拦一次。 / Summed across sessions: one block each.
    expect(m.recordUsage("#7", "implement", { stdout: "", iterations: [{ sessionFilePath: file([feedback()]) }, { sessionFilePath: file([feedback()]) }] }, "implement", p).stopBlocked).toBe(2);
    // 不限阶段：review 的会话同样计数。 / Not phase-restricted: a review session counts too.
    expect(m.recordUsage("#7", "review", { stdout: "", iterations: [{ sessionFilePath: file([feedback()]) }] }, "review", p).stopBlocked).toBe(1);
    // 没有标记不写字段；没有会话文件、退回 usage 快照的分支也不计数
    expect("stopBlocked" in rec([JSON.stringify({ type: "user", isMeta: true, rowSource: "hook", message: { role: "user", content: "正常收尾" } }), a("x1", [1, 2, 3, 4])])).toBe(false);
    expect("stopBlocked" in m.recordUsage("#7", "implement", { stdout: "", iterations: [{ usage: { inputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0 } }] }, "implement", p)).toBe(false);
  });

  it("recordUsage 只在 implement 阶段写 warmup（#805）：review / revise 的会话里同样有 Edit 类调用也不写（review / revise 用过 Edit 也会带的问题，#778 收尾）", () => {
    const p = profile();
    const f = join(mkdtempSync(join(tmpdir(), "sc-warmup-")), "s.jsonl");
    // 与上一条用例同款：第一条是 Read（不算动手）、第二条是 Edit（200 + 30 + 700 = 930）
    writeFileSync(f, [
      JSON.stringify({ type: "assistant", message: { id: "r1", usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 500, output_tokens: 5 }, content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } }),
      JSON.stringify({ type: "assistant", message: { id: "e1", usage: { input_tokens: 200, cache_creation_input_tokens: 30, cache_read_input_tokens: 700, output_tokens: 8 }, content: [{ type: "tool_use", id: "t2", name: "Edit", input: {} }] } }),
    ].join("\n"));
    const run: AgentRun = { stdout: "", iterations: [{ sessionFilePath: f }] };
    expect("warmup" in m.recordUsage("#7", "review", run, "review", p)).toBe(false);
    expect("warmup" in m.recordUsage("#7", "revise", run, "revise", p)).toBe(false);
    // implement 阶段同一条会话照常写（上面用例已断言取值，这里补一条同输入的对照）
    expect(m.recordUsage("#7", "implement", run, "implement", p).warmup).toBe(930);
  });

  it("recordUsage 的 meta：handoff 原样写入（true / false 都写）、不传不写；#782 的 estimate 并进同一个 meta 对象", () => {
    const p = profile();
    const withEdit: AgentRun = { stdout: "", iterations: [{ sessionFilePath: sessionFile() }] };
    expect(m.recordUsage("#7", "implement", withEdit, "implement", p, false, undefined, { handoff: true }).handoff).toBe(true);
    expect(m.recordUsage("#7", "implement", withEdit, "implement", p, false, undefined, { handoff: false }).handoff).toBe(false);
    expect("handoff" in m.recordUsage("#7", "implement", withEdit, "implement", p)).toBe(false);
    // estimate 走 meta（不再单独占位置参数），handoff 可以同一条记录一起写
    const est = { change: 1, criteria: 1, fallback: true };
    expect(m.recordUsage("#7", "implement", { stdout: "", iterations: [] }, "implement", p, false, undefined, { estimate: est, handoff: true }))
      .toMatchObject({ estimate: est, handoff: true });
  });

  it("usageMeta（#805）：estimate 只在 implement 阶段带、handoff 原样透传（true / false 都写、未传不写成 false）；main.ts 的 run 闭包改用它组装 meta", () => {
    const est = { change: 2, criteria: 3, lines: 40, fallback: false };
    // implement 带 estimate；其他阶段传了也不带（闭包对所有阶段共用，过滤收进纯函数）
    expect(m.usageMeta("implement", est)).toEqual({ estimate: est });
    expect("estimate" in m.usageMeta("implement", undefined)).toBe(false);
    for (const phase of ["prep", "verify", "review", "revise", "re-review", "accept"] as const) {
      expect("estimate" in m.usageMeta(phase, est)).toBe(false);
    }
    // handoff 原样透传：true / false 都写，未传不写成 false（recordUsage 靠 undefined 判断「不写」）
    expect(m.usageMeta("implement", est, { handoff: true })).toEqual({ estimate: est, handoff: true });
    expect(m.usageMeta("review", est, { handoff: false })).toEqual({ handoff: false });
    expect("handoff" in m.usageMeta("review", est)).toBe(false);
    expect("handoff" in m.usageMeta("review", est, {})).toBe(false);
  });

  it("usage 记录整行过脱敏（#237）；redactOutput 关掉时原样", async () => {
    const redact = await import("../src/redact.ts");
    redact.registerSecret("sk-test-FAKE-0123456789");
    const p = profile();
    m.recordUsage("#12", "implement", { stdout: "", iterations: [] }, "implement sk-test-FAKE-0123456789", p);
    redact.setRedaction(false);
    m.recordUsage("#12", "review", { stdout: "", iterations: [] }, "review sk-test-FAKE-0123456789", p);
    redact.resetSecretsForTest();
    const lines = readFileSync(".sandcastle/logs/usage.jsonl", "utf8").trim().split("\n");
    expect(lines[0]).not.toContain("sk-test-FAKE-0123456789");
    expect(lines[0]).toContain("***");
    expect(JSON.parse(lines[0]).run).toBe("implement ***");
    expect(lines[1]).toContain("sk-test-FAKE-0123456789");
  });

  it("第三方档案的 model 是别名、env 里有对应的 ANTHROPIC_DEFAULT_*_MODEL：记成「别名→实际名」", () => {
    const empty: AgentRun = { stdout: "", iterations: [] };
    const used = (model: string, env: Record<string, string>) => {
      project({ profiles: { p1: { model, env } }, phases: phasesAll(["p1"]) }, "GLM_MODEL=glm-5.3\n");
      return m.recordUsage("#1", "implement", empty, "implement", m.inspectModels().used[0]!).model;
    };
    const glm = { ANTHROPIC_BASE_URL: "https://glm.example", ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air" };
    expect(used("opus", { ...glm, ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.3[1m]" })).toBe("opus→glm-5.3[1m]");
    expect(used("sonnet[1m]", { ...glm, ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.3" })).toBe("sonnet[1m]→glm-5.3");
    expect(used("haiku", glm)).toBe("haiku→glm-4.5-air");
    // 值只在容器里（${VAR}）、没设对应变量、不是别名：原样记
    expect(used("opus", { ...glm, ANTHROPIC_DEFAULT_OPUS_MODEL: "${GLM_MODEL}" })).toBe("opus");
    expect(used("opus", glm)).toBe("opus");
    expect(used("opusplan", { ...glm, ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.3" })).toBe("opusplan");
    // Claude 档案：别名原样记
    expect(used("opus", { ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-4-5" })).toBe("opus");
  });

  it("sessionPeak：会话文件里单条消息的最大上下文；没有文件退回最后一条的快照", () => {
    expect(m.sessionPeak({ sessionFilePath: sessionFile() })).toBe(3054);
    expect(m.sessionPeak({ usage: { inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 99 } })).toBe(6);
    expect(m.sessionPeak({})).toBe(0);
  });

  it("usage.jsonl 写不进去：只警告，照样返回记录", () => {
    const p = profile();
    writeFileSync(".sandcastle/logs", "不是目录");
    const rec = m.recordUsage("#1", "prep", { stdout: "", iterations: [] }, "prep", p);
    expect(rec).toMatchObject({ issue: "#1", sessions: 0, peak: 0 });
    expect(warn.mock.calls.flat().join("\n")).toContain("用量没写进 .sandcastle/logs/usage.jsonl");
  });

  it("readUsage：只返回这个议题指定 phase 的记录，按文件顺序；坏行和写了一半的末行跳过", () => {
    const p = profile();
    const empty = { stdout: "", iterations: [] };
    m.recordUsage("41", "prep", empty, "prep-41", p);
    m.recordUsage("42", "prep", empty, "prep-42", p);
    m.recordUsage("41", "implement", empty, "implement", p);
    m.recordUsage("41", "prep", empty, "reprep-41", p);
    appendFileSync(".sandcastle/logs/usage.jsonl", `{broken\n"str"\nnull\n{"issue":41,"phase":"prep"}\n{"issue":"41","phase":"pr`);
    expect(m.readUsage("41", "prep").map((r) => r.run)).toEqual(["prep-41", "reprep-41"]);
    expect(m.readUsage("41").map((r) => r.run)).toEqual(["prep-41", "implement", "reprep-41"]);
    expect(m.readUsage("99", "prep")).toEqual([]);
  });

  it("readUsage：usage.jsonl 不存在时返回空数组", () => {
    profile();
    expect(m.readUsage("41", "prep")).toEqual([]);
  });

  it("readAllUsage：返回全部议题的全部记录，按文件顺序；坏行和写了一半的末行跳过", () => {
    const p = profile();
    const empty = { stdout: "", iterations: [] };
    m.recordUsage("41", "prep", empty, "prep-41", p);
    m.recordUsage("42", "implement", empty, "implement-42", p);
    m.recordUsage("41", "review", empty, "review-41", p);
    appendFileSync(".sandcastle/logs/usage.jsonl", `{broken\n"str"\nnull\n{"issue":41,"phase":"prep"}\n{"issue":"41","phase":"pr`);
    expect(m.readAllUsage().map((r) => `${r.issue}/${r.run}`)).toEqual(["41/prep-41", "42/implement-42", "41/review-41"]);
  });

  it("readAllUsage：usage.jsonl 不存在时返回空数组", () => {
    profile();
    expect(m.readAllUsage()).toEqual([]);
  });

  it("usageTable：每次 run 一行，token 以 k 计；没有记录时给提示；英文表头", () => {
    const rec = (run: string, peak: number) => ({
      at: "", issue: "#1", phase: "implement" as const, run, profile: "p1", model: "claude-opus-4-5",
      sessions: 3, input: 15, cacheCreation: 152, cacheRead: 4000, output: 67, peak,
    });
    const zh = m.usageTable([rec("implement", 3054), rec("review", 120_000)]);
    const lines = zh.split("\n");
    expect(lines[0]).toBe(messages("zh").usageHeader);
    expect(lines[1]).toBe("|---|---|---|---|---|---|---|---|");
    expect(lines[2]).toBe("| implement | p1（claude-opus-4-5） | 3 | 0.0k | 0.2k | 4.0k | 0.1k | 3.1k |");
    expect(lines[3]).toContain("| review |");
    expect(lines[3]).toContain("| 120.0k |");
    expect(lines).toHaveLength(4);
    expect(m.usageTable([])).toBe(messages("zh").usageNone);
    const en = m.usageTable([rec("implement", 3054)], messages("en"));
    expect(en).toContain("| Session | Profile |");
    expect(en).toContain("p1 (claude-opus-4-5)");
    expect(m.usageTable([], messages("en"))).toBe("(no usage recorded)");
  });

  it("recordUsage 带 modelUsage：按模型累加写进 models；Claude 档案带 costUSD，第三方不带且键等于 ANTHROPIC_DEFAULT_*_MODEL 的值时记成「别名→实际名」；不传或空数组时不写 models", () => {
    const p = profile();
    const empty: AgentRun = { stdout: "", iterations: [] };
    const mu = (model: string, n: [number, number, number, number], costUSD = 0) =>
      ({ [model]: { inputTokens: n[0], cacheCreationInputTokens: n[1], cacheReadInputTokens: n[2], outputTokens: n[3], costUSD } });
    const rec = m.recordUsage("#5", "implement", empty, "implement", p, false, [
      mu("claude-opus-4-5", [10, 100, 0, 5], 0.1),
      mu("claude-haiku-4-5", [1, 2, 3, 4], 0.01),
      mu("claude-opus-4-5", [7, 70, 0, 2], 0.2),
    ]);
    expect(rec.models).toEqual([
      { model: "claude-opus-4-5", input: 17, cacheCreation: 170, cacheRead: 0, output: 7, costUSD: 0.1 + 0.2 },
      { model: "claude-haiku-4-5", input: 1, cacheCreation: 2, cacheRead: 3, output: 4, costUSD: 0.01 },
    ]);
    const used = (model: string, env: Record<string, string>, modelUsage: ReturnType<typeof mu>[], envFile?: string) => {
      project({ profiles: { p1: { model, env } }, phases: phasesAll(["p1"]) }, envFile);
      return m.recordUsage("#1", "implement", empty, "implement", m.inspectModels().used[0]!, false, modelUsage);
    };
    const glmEnv = { ANTHROPIC_BASE_URL: "https://glm.example/api", ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air" };
    // glm 档案：不写 costUSD；modelUsage 的键是映射后的真实名，等于 ANTHROPIC_DEFAULT_HAIKU_MODEL 的值 → haiku→glm-4.5-air；查不到别名的原样
    expect(used("glm-4.6", glmEnv, [mu("glm-4.6", [10, 0, 0, 5], 0.1), mu("glm-4.5-air", [2, 0, 0, 1], 0.02)]).models).toEqual([
      { model: "glm-4.6", input: 10, cacheCreation: 0, cacheRead: 0, output: 5 },
      { model: "haiku→glm-4.5-air", input: 2, cacheCreation: 0, cacheRead: 0, output: 1 },
    ]);
    expect(used("glm-4.6", glmEnv, [mu("glm-5.3", [1, 0, 0, 1])]).models).toEqual([{ model: "glm-5.3", input: 1, cacheCreation: 0, cacheRead: 0, output: 1 }]);
    // 值是 ${VAR}（真实值只在容器里）：反查不到，原样记
    expect(used("opus", { ...glmEnv, ANTHROPIC_DEFAULT_OPUS_MODEL: "${GLM_MODEL}" }, [mu("glm-5.3[1m]", [1, 0, 0, 1])], "GLM_MODEL=glm-5.3\n").models).toEqual([{ model: "glm-5.3[1m]", input: 1, cacheCreation: 0, cacheRead: 0, output: 1 }]);
    // 不传 / 空数组：不写 models 字段（老记录、没拿到 result 行的都这样）
    expect("models" in m.recordUsage("#5", "review", empty, "review", p)).toBe(false);
    expect("models" in m.recordUsage("#5", "review", empty, "review", p, false, [])).toBe(false);
  });

  it("recordUsage 撞限额的记录：带 limited: true，没有 run 时 token 0、sessions 0；没撞的不写 limited", () => {
    const p = profile();
    const rec = m.recordUsage("#3", "implement", undefined, "implement", p, true);
    expect(rec).toMatchObject({
      issue: "#3", phase: "implement", run: "implement", profile: "p1", model: "claude-opus-4-5",
      sessions: 0, input: 0, cacheCreation: 0, cacheRead: 0, output: 0, peak: 0, limited: true,
    });
    const withRun = m.recordUsage("#3", "implement", { stdout: "", iterations: [{ usage: { inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4 } }] }, "implement", p, true);
    expect(withRun).toMatchObject({ sessions: 1, input: 1, output: 4, limited: true });
    m.recordUsage("#3", "implement", { stdout: "", iterations: [] }, "implement", p);
    const lines = readFileSync(".sandcastle/logs/usage.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.limited)).toEqual([true, true, undefined]);
    expect("limited" in lines[2]).toBe(false);
    expect(m.readUsage("#3").map((r) => r.limited)).toEqual([true, true, undefined]);
  });

  it("recordUsage 带 estimate（implement）：没撞限额、没有完成信号且峰值 ≥ 软线时 budgetWrap true、写 soft；有完成信号、峰值不足都 false；撞限额 false 但 estimate 照写；estimate 原样进 jsonl 并能读回", () => {
    const p = profile();
    const est = { change: 2, criteria: 2, lines: 150, fallback: false };
    // 峰值由 iteration 的 usage 快照控制（input + 缓存写 + 缓存读）
    const run = (peak: number, completionSignal?: string): AgentRun => ({
      stdout: "", completionSignal, iterations: [{ usage: { inputTokens: peak, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 3 } }],
    });
    // 峰值恰好软线（缺省 120k）、没有完成信号：被上下文预算收尾
    const rec = m.recordUsage("#9", "implement", run(120_000), "implement", p, false, undefined, { estimate: est });
    expect(rec).toMatchObject({ estimate: est, budgetWrap: true, soft: 120_000, peak: 120_000 });
    // 输出了完成信号：正常结束，不算被预算收尾
    expect(m.recordUsage("#9", "implement", run(120_000, "COMPLETE"), "implement", p, false, undefined, { estimate: est }).budgetWrap).toBe(false);
    // 峰值差 1 没到软线
    expect(m.recordUsage("#9", "implement", run(119_999), "implement", p, false, undefined, { estimate: est }).budgetWrap).toBe(false);
    // 撞限额：峰值过软线、没有完成信号也 budgetWrap false（!limited 条件），estimate / soft 仍写
    expect(m.recordUsage("#9", "implement", run(120_000), "implement", p, true, undefined, { estimate: est })).toMatchObject({ estimate: est, soft: 120_000, budgetWrap: false, limited: true });
    // estimate 原样写进 jsonl，readAllUsage 读回
    const lines = readFileSync(".sandcastle/logs/usage.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toEqual(rec);
    expect(m.readAllUsage().filter((r) => r.issue === "#9")).toEqual(lines);
  });

  it("estimate 只进 implement 的记录：review / verify 传了 estimate 也没有 estimate / budgetWrap / soft；implement 不传也没有", () => {
    const p = profile();
    const est = { change: 1, criteria: 1, fallback: true };
    const empty = { stdout: "", iterations: [] };
    for (const phase of ["review", "verify"] as const) {
      const rec = m.recordUsage("#9", phase, empty, phase, p, false, undefined, { estimate: est });
      expect("estimate" in rec).toBe(false);
      expect("budgetWrap" in rec).toBe(false);
      expect("soft" in rec).toBe(false);
    }
    expect("estimate" in m.recordUsage("#9", "implement", empty, "implement", p)).toBe(false);
  });

  it("usageTable：models 有 2 个及以上模型时行下面每个模型一行「↳」，次数和上下文峰值格 —，列数不变；只有 1 个或没有时不加行", () => {
    const rec = { at: "", issue: "#1", phase: "implement" as const, run: "implement", profile: "glm", model: "glm-4.6", sessions: 3, input: 15, cacheCreation: 152, cacheRead: 4000, output: 67, peak: 3054 };
    const models = [
      { model: "glm-4.6", input: 1000, cacheCreation: 20, cacheRead: 300, output: 500 },
      { model: "haiku→glm-4.5-air", input: 200, cacheCreation: 0, cacheRead: 0, output: 100 },
    ];
    const zh = m.usageTable([{ ...rec, models }]).split("\n");
    expect(zh).toHaveLength(5);
    expect(zh[3]).toBe("| | ↳ glm-4.6 | — | 1.0k | 0.0k | 0.3k | 0.5k | — |");
    expect(zh[4]).toBe("| | ↳ haiku→glm-4.5-air | — | 0.2k | 0.0k | 0.0k | 0.1k | — |");
    const cols = (line: string) => line.split("|").length;
    expect(cols(zh[3]!)).toBe(cols(zh[2]!));
    expect(cols(zh[3]!)).toBe(cols(zh[0]!));
    // 只有 1 个模型、没有 models（老记录）：输出与现在完全一样
    const one = m.usageTable([{ ...rec, models: models.slice(0, 1) }]);
    expect(one).toBe(m.usageTable([rec]));
  });

  it("usageTable：limited 的行次数格写「撞限额，换下一个档案」，数值格 —，列数不变；老记录不变", () => {
    const rec = { at: "", issue: "#1", phase: "implement" as const, run: "implement", profile: "p1", model: "claude-opus-4-5", sessions: 3, input: 15, cacheCreation: 152, cacheRead: 4000, output: 67, peak: 3054 };
    const cols = (line: string) => line.split("|").length;
    const zh = m.usageTable([{ ...rec, limited: true }, rec]).split("\n");
    expect(zh[2]).toBe("| implement | p1（claude-opus-4-5） | 撞限额，换下一个档案 | — | — | — | — | — |");
    expect(zh[3]).toBe("| implement | p1（claude-opus-4-5） | 3 | 0.0k | 0.2k | 4.0k | 0.1k | 3.1k |");
    expect(cols(zh[2]!)).toBe(cols(zh[3]!));
    expect(cols(zh[2]!)).toBe(cols(zh[0]!));
    const en = m.usageTable([{ ...rec, limited: true }], messages("en")).split("\n");
    expect(en[2]).toBe("| implement | p1 (claude-opus-4-5) | hit usage limit, switched to next profile | — | — | — | — | — |");
  });
});

// ---------------------------------------------------------------------------
describe("bashWrites（#831）", () => {
  it("shell 层写文件算动手：输出重定向到文件（heredoc 前的 >、>> 追加）、sed / perl 的 -i 系列、tee 写文件、命令开头 mv / cp / rm / touch / mkdir / git apply / patch", () => {
    expect(m.bashWrites("cat > f.ts <<'EOF'\nconst a = 1;\nEOF")).toBe(true);
    expect(m.bashWrites("echo x >> f")).toBe(true);
    expect(m.bashWrites("echo ok > out.log 2>&1")).toBe(true);
    expect(m.bashWrites("sed -i 's/a/b/' f")).toBe(true);
    expect(m.bashWrites("sed -i.bak 's/a/b/' f")).toBe(true);
    expect(m.bashWrites("perl -pi -e 's/a/b/' f")).toBe(true);
    expect(m.bashWrites("tee f")).toBe(true);
    expect(m.bashWrites("tee -a f")).toBe(true);
    expect(m.bashWrites("mv a b")).toBe(true);
    expect(m.bashWrites("cp a b")).toBe(true);
    expect(m.bashWrites("touch f; mkdir d")).toBe(true);
    expect(m.bashWrites("git status && rm f")).toBe(true);
    expect(m.bashWrites("git apply p.diff")).toBe(true);
    expect(m.bashWrites("patch -p1 < p.diff")).toBe(true);
  });

  it("python / node 内联脚本写文件算动手：heredoc 正文与 -c / -e 参数里的 open 写模式、write_text / write_bytes、writeFile* / appendFileSync；引号参数里的 ; 不切段（#839）", () => {
    expect(m.bashWrites("python3 - <<'EOF'\nopen(p, \"w\").write(s)\nEOF")).toBe(true);
    expect(m.bashWrites("python -c 'pathlib.Path(p).write_text(s)'")).toBe(true);
    expect(m.bashWrites("node -e \"require('fs').writeFileSync(p, s)\"")).toBe(true);
    expect(m.bashWrites("node <<'JS'\nfs.appendFileSync(p, s);\nJS")).toBe(true);
    // #839：-c / -e 的成对引号里有 ; 时不再被切段截断，写文件调用照样读得出来。 / #839: a ; inside the paired quotes of -c / -e no longer cuts the segment, so the write call still reads out.
    expect(m.bashWrites("python3 -c \"import pathlib; pathlib.Path('f').write_text('x')\"")).toBe(true);
    expect(m.bashWrites("python3 -c 'import os; open(\"f\", \"w\").write(\"x\")'")).toBe(true);
    expect(m.bashWrites("node -e \"const fs = require('fs'); fs.writeFileSync('f', 'x')\"")).toBe(true);
  });

  it("只读不算动手：cat / grep / sed -n / ls / git 只读三件套、测试命令、目标只有 /dev/null 与 fd 复制的重定向、tee 无文件、rmdir 与 git rm 不是 rm、--check / --dry-run 只预览、python heredoc 只读", () => {
    for (const cmd of [
      "", "cat f", "grep -n \"a>b\" f", "sed -n '1,5p' f", "ls", "echo \\> f", "git diff", "git log", "git status",
      "pnpm test 2>&1 | tail -20", "cmd >/dev/null 2>&1", "tee /dev/null", "echo hi | tee", "rmdir d",
      "git rm f", "git apply --check p.diff", "patch --dry-run -p1 < p.diff",
      "python3 - <<'EOF'\nprint(open(p).read())\nEOF",
      "python3 - <<'EOF'\nprint(1 > 0)\nEOF",
      // #839：写到设备与临时目录的日志不算动手（重定向与 tee 两面）。 / #839: logs into devices and temp dirs don't count (redirect and tee both).
      "pnpm test > /tmp/t.log 2>&1", "pnpm test >> /tmp/t.log", "cmd | tee /var/tmp/x.log",
      "cmd | tee $TMPDIR/x.log", "cmd > ${TMPDIR}/x.log",
      // #839：perl 的 -M / -I 带的是参数不是 -i。 / #839: perl's -M / -I carry arguments, they are no -i.
      "perl -Mstrict -e 'print 1'", "perl -MList::Util -e 1", "perl -Ilib -e 1",
      // #839：$(( … )) 里的比较不是重定向（嵌套括号也剥干净）。 / #839: comparisons inside $(( … )) are no redirects (nested parens stripped too).
      "echo $((1 > 0))", "echo $(( (1 > 0) && (2 < 3) ))",
      // #839：未加引号的注释不参与判定。 / #839: unquoted comments take no part in the judgement.
      "sed -n 1p f # -i", "echo hi # > f",
      // #839：perl 只扫 - 开头的选项簇，脚本名、代码、文件名里的 i 不算。 / #839: perl scans only clusters starting with -, an i in script names, code or file names doesn't count.
      "perl script.pl", "perl -ne 'print if /x/' main.ts", "perl -lne 1 file.txt",
    ]) expect(m.bashWrites(cmd)).toBe(false);
  });

  it("工作区内的重定向与 perl 就地改写照旧算动手（#839）：临时目录前缀要带斜杠才算放过，/tmpx 不是临时目录", () => {
    expect(m.bashWrites("echo x > src/x.ts")).toBe(true);
    expect(m.bashWrites("echo x > f")).toBe(true);
    expect(m.bashWrites("echo x > /tmpx")).toBe(true);
    expect(m.bashWrites("cmd | tee out.log")).toBe(true);
    expect(m.bashWrites("perl -pi -e 's/a/b/' f")).toBe(true);
    expect(m.bashWrites("perl -i.bak 's/a/b/' f")).toBe(true);
    expect(m.bashWrites("perl -pie 1 f")).toBe(true);
    expect(m.bashWrites("sed -i 's/a/b/' f")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #1258：models.json / .env 跟 SANDCASTLE_PROJECT_DIR（configDir）走，缺失时中英文提示。
// #1258: models.json / .env follow SANDCASTLE_PROJECT_DIR (configDir); a bilingual message when missing.
// ---------------------------------------------------------------------------
describe("#1258 models.json / .env 跟 configDir 走", () => {
  const VAR = "SC_MODELS_TEST_EXT_KEY";
  const glm = () => ({ model: "glm-4.6", env: { ANTHROPIC_AUTH_TOKEN: `\${${VAR}}` }, limitPattern: "quota" });
  const extRoot = () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-ext-"));
    mkdirSync(join(dir, ".sandcastle"), { recursive: true });
    return dir;
  };
  const migrationWarns = () => warn.mock.calls.flat().filter((l: unknown) => String(l).includes("请挪到")).length;

  afterEach(() => {
    delete process.env.SANDCASTLE_PROJECT_DIR;
  });

  it("设了 SANDCASTLE_PROJECT_DIR：models.json 和 .env 从那个目录读（PROJECT_DIR 本身就是配置目录，不带 .sandcastle 一层）", () => {
    const ext = extRoot();
    // SANDCASTLE_PROJECT_DIR 指的就是配置目录：models.json / .env 直接放它下面
    // SANDCASTLE_PROJECT_DIR is the config directory itself: models.json / .env sit right under it
    writeFileSync(join(ext, "models.json"), JSON.stringify({ profiles: { ext: glm() }, phases: phasesAll(["ext"]) }));
    writeFileSync(join(ext, ".env"), `${VAR}=from-ext\n`);
    // 目标项目里也放一份不同的配置：不读它，才说明跟 PROJECT_DIR 走
    // The target project holds a different config on purpose: not reading it proves PROJECT_DIR wins
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) });
    process.env.SANDCASTLE_PROJECT_DIR = ext;
    m.reloadModels();
    expect(m.inspectModels().used.map((p) => p.name)).toEqual(["ext"]);
    expect(m.sandcastleEnv()).toEqual({ [VAR]: "from-ext" });
    expect(migrationWarns()).toBe(0);
  });

  it("PROJECT_DIR 下没有、旧路径 <cwd>/.sandcastle 下有：沿用旧路径并 warn 一次", () => {
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) }, "SC_EXT_PLAIN=1\n");
    const ext = extRoot();
    process.env.SANDCASTLE_PROJECT_DIR = ext;
    m.reloadModels();
    expect(m.inspectModels().used.map((p) => p.name)).toEqual(["opus"]);
    expect(m.sandcastleEnv()).toEqual({ SC_EXT_PLAIN: "1" });
    const text = warn.mock.calls.flat().join("\n");
    expect(text).toContain(`请挪到 ${join(ext, "models.json")}`);
    expect(text).toContain(`请挪到 ${join(ext, ".env")}`);
    expect(migrationWarns()).toBe(2);
    // 再读不重复 warn（按新路径去重）
    // Reading again doesn't warn again (deduped per new path)
    m.inspectModels();
    m.reloadModels();
    expect(migrationWarns()).toBe(2);
  });

  it("models.json 缺失：中文提示含期望路径和 sandpipe onboard，不出现 ENOENT", () => {
    process.chdir(mkdtempSync(join(tmpdir(), "sc-models-empty-")));
    const path = join(process.cwd(), ".sandcastle/models.json");
    expect(() => m.reloadModels()).toThrow(`找不到 ${path}：运行 sandpipe onboard 生成`);
    expect(() => m.inspectModels()).toThrow(`找不到 ${path}：运行 sandpipe onboard 生成`);
    try {
      m.inspectModels();
    } catch (e) {
      expect((e as Error).message).not.toContain("ENOENT");
    }
  });

  it("外置 .env 的键由 sandboxProviderEnv 显式进容器（上游只读 <repo>/.sandcastle/.env），凭据与通知键照样清空", () => {
    // 项目自己的 .sandcastle/ 下没有 .env：上游 resolveEnv 读不到任何键，只能靠 provider env 带进去
    // The project's own .sandcastle/ has no .env: upstream resolveEnv reads nothing, so only the provider env carries it in
    project({ profiles: { opus: claude() }, phases: phasesAll(["opus"]) });
    const ext = extRoot();
    writeFileSync(join(ext, ".env"), "GH_TOKEN=x\nCLAUDE_CODE_OAUTH_TOKEN=secret\nSANDPIPE_NOTIFY_WEBHOOK=https://hook\n");
    process.env.SANDCASTLE_PROJECT_DIR = ext;
    const merged = m.sandboxProviderEnv({ base: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1" }, env: { EXTRA: "1" }, agentApp: false, notifyKeys: ["SANDPIPE_NOTIFY_WEBHOOK"] });
    expect(merged).toMatchObject({ GH_TOKEN: "x", CLAUDE_CODE_OAUTH_TOKEN: "", SANDPIPE_NOTIFY_WEBHOOK: "", EXTRA: "1", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1" });
    // 配了 agentApp：GH_TOKEN 也清空；调用方 env 盖过 .env；clear 里的键清空；after（GH_REPO）排在清空之后
    // With agentApp: GH_TOKEN is blanked too; the caller env overrides .env; keys in clear are blanked; after (GH_REPO) lands after clearing
    const app = m.sandboxProviderEnv({ base: {}, env: { CLAUDE_CODE_OAUTH_TOKEN: "x" }, agentApp: true, clear: ["EXTRA"], after: { GH_REPO: "o/r" }, notifyKeys: [] });
    expect(app).toMatchObject({ GH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "", EXTRA: "", GH_REPO: "o/r" });
  });

  it("英文下 models.json 缺失：英文提示", async () => {
    (await import("../src/term.ts")).setTermLanguage("en", {});
    process.chdir(mkdtempSync(join(tmpdir(), "sc-models-empty-")));
    const path = join(process.cwd(), ".sandcastle/models.json");
    expect(() => m.reloadModels()).toThrow(`${path} not found: run sandpipe onboard to generate it`);
    expect(() => m.inspectModels()).toThrow(`${path} not found: run sandpipe onboard to generate it`);
  });
});
