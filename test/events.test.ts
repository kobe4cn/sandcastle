// 失败事件与分类器（S09a，#273）：classifyFailure 的八类判定（信号在错误文本 / stderr，退出码不单独决定类别）、
// appendEvent 逐行追加与脱敏、deliveryAgeMs 从交付 ID 算耗时。
// Failure events and the classifier (S09a, #273): classifyFailure's eight classes (signals in the error text / stderr,
// an exit code never decides the class alone), appendEvent's line-by-line appends with redaction, deliveryAgeMs reading the age off a delivery id.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetExceeded } from "../src/budget.ts";
import { buildManifest, localArtifactStore, verifyManifest } from "../src/artifacts.ts";
import { appendEvent, classText, classifyFailure, deliveryAgeMs, EVENTS_FILE, EXTERNAL_QUOTA, EXTERNAL_QUOTA_REASON, failureEventFor, type FailureClass, type FailureEvent, gateFailureEvidence, landLeaveEvent, MAX_BYTES, mergeFailureClass, readEvents, REASON, failureRecorded, reasonText, recordFailedChecks, withMergeEvents } from "../src/events.ts";
import type { Forge, PrCheck } from "../src/forge.ts";
import { type MergeFlowDeps, mergeAfterPush, type MergeResult, mergeWhenReady } from "../src/merge-flow.ts";
import { waitForChecks } from "../src/merge-checks.ts";
import { messages } from "../src/i18n.ts";
import { AgentAuthError, ResourceLimitError } from "../src/lifecycle.ts";
import { registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { RunTimeout } from "../src/sandbox/deadline.ts";
import { setTermLanguage } from "../src/term.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** 建临时目录，会话结束时统一清理。 / Make a temp directory, cleaned up together at the end of the session. */
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sandpipe-events-"));
  dirs.push(d);
  return d;
};

beforeEach(() => {
  setTermLanguage("zh", {});
  resetSecretsForTest();
});

describe("classifyFailure", () => {
  it("credential：AgentAuthError 归凭据失效，Effect 包成 (FiberFailure) 的文本也判对", () => {
    expect(classifyFailure(new AgentAuthError("401 token expired"), { phase: "implement" }).class).toBe("credential");
    // 不用 instanceof（错误可能被 Effect 包住），文本里找前缀 / no instanceof (the error may be Effect-wrapped); find the prefix in the text
    const wrapped = classifyFailure("(FiberFailure) Error: agent auth: 401 Unauthorized, run /login", { phase: "review" });
    expect(wrapped.class).toBe("credential");
    expect(wrapped.evidence).toContain("agent auth: 401 Unauthorized");
  });

  it("resource：RunTimeout（instanceof 认得出）和墙钟文案都归资源超限", () => {
    expect(classifyFailure(new RunTimeout("stage", 600, "implement"), { phase: "implement" })).toMatchObject({ class: "resource" });
    // instanceof 之外兜底：同样文案以纯文本出现（Effect 包装、日志回放）也认 / fallback besides instanceof: the same wording in plain text (Effect-wrapped, replayed from a log) counts too
    expect(classifyFailure(new Error("阶段 implement 超过 600 秒（runPolicy.timeouts.stageS），已取消并停掉容器"), { phase: "implement" }).class).toBe("resource");
    expect(classifyFailure(new Error("ticket budget: used 1000 / cap 500"), { phase: "review" }).class).toBe("resource");
    // runGate 抛的 ResourceLimitError（S09c-1，#289）：message 就是那条 [sandpipe] 行，resources / timeouts 两种都判 resource。
    // A ResourceLimitError thrown by runGate (S09c-1, #289): the message is that [sandpipe] line; both the resources and timeouts variants classify as resource.
    expect(classifyFailure(new ResourceLimitError("[sandpipe] 资源超限：内存超过上限 512 MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）"), { phase: "gate" }).class).toBe("resource");
    expect(classifyFailure(new ResourceLimitError("[sandpipe] 命令超过 60 秒（runPolicy.timeouts.commandS），已终止它的进程组（3 个进程）"), { phase: "gate", exitCode: 124 }).class).toBe("resource");
  });

  it("resource：stderr 的 [sandpipe] 行带 runPolicy.resources（中英）判资源超限，evidence 留 stderr 末尾", () => {
    const zh = classifyFailure(undefined, {
      phase: "gate",
      stderr: `npm test\n[sandpipe] 内存超过上限 512 MiB，进程被 OOM 杀掉（runPolicy.resources.memoryMb）\n`,
      exitCode: 137,
    });
    expect(zh.class).toBe("resource");
    expect(zh.evidence).toContain("runPolicy.resources.memoryMb");
    const en = classifyFailure(undefined, {
      phase: "gate",
      stderr: `[sandpipe] the process count hit its limit of 256, new processes couldn't start (runPolicy.resources.pids)`,
      exitCode: 1,
    });
    expect(en.class).toBe("resource");
  });

  it("transient：podman 断连、门槛依赖服务连不上（TRANSIENT 认得的）归临时错误", () => {
    expect(classifyFailure(new Error("Cannot connect to Podman. Is the podman socket running?"), { phase: "implement" }).class).toBe("transient");
    expect(classifyFailure(new Error("gate env: redis:6379 unreachable"), { phase: "gate" }).class).toBe("transient");
    // stderr 里出现也一样 / the same when it's in stderr
    expect(classifyFailure(undefined, { phase: "gate", stderr: "ssh: handshake failed: connection reset by peer" }).class).toBe("transient");
  });

  it("transient：podman exec 会话丢失（exit 125、no such exec session，#863）归临时错误，不再归 unknown", () => {
    expect(classifyFailure(new Error("claude-code exited with code 125:\nError: no exec session with ID abc found: no such exec session"), { phase: "review" }).class).toBe("transient");
  });

  it("transient：起沙箱时其他 worktree 被删掉、podman run 报 statfs（#1221）归临时错误", () => {
    expect(classifyFailure(new Error("podman run failed: Command failed: podman run --rm --name sandcastle-1221 alpine git status\nError: statfs /repo/.git/worktrees/sandcastle-issue-3055/config.worktree: no such file or directory"), { phase: "implement" }).class).toBe("transient");
  });

  it("transient：undici 的 TypeError: fetch failed（网络断开，码在 cause 里拿不到，#1232）归临时错误", () => {
    expect(classifyFailure(new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }), { phase: "implement" }).class).toBe("transient");
    expect(classifyFailure(new Error("fetch failed"), { phase: "merge" }).class).toBe("transient");
  });

  it("transient：会话 exec 断连包成的 ExecDisconnectError（带固定前缀，#957）归临时错误；包了 (FiberFailure) 的也认", () => {
    expect(classifyFailure(new Error("exec disconnected: Error: claude-code exited with code 137:"), { phase: "implement" }).class).toBe("transient");
    expect(classifyFailure(new Error("(FiberFailure) Error: exec disconnected: dispatch failed: no exec session with ID xyz found"), { phase: "review" }).class).toBe("transient");
  });

  it("resource：GitHub 限流 / Actions 额度的原文归外部额度（#391），reason 固定，不归 transient、code 或 unknown", () => {
    const quota = (r: { class: FailureClass; reason: string }) => expect(r).toMatchObject({ class: "resource", reason: EXTERNAL_QUOTA_REASON });
    quota(classifyFailure(new Error("API rate limit exceeded for 140.82.115.6. (But here's the good news: Authenticated requests get a higher rate limit.)"), { phase: "schedule" }));
    quota(classifyFailure(new Error("You have exceeded a secondary rate limit and must wait before trying again."), { phase: "merge" }));
    quota(classifyFailure(new Error("The job was not started because recent account payments have failed or your spending limit needs to be increased."), { phase: "gate" }));
    // stderr 里出现也一样 / the same when it's in stderr
    quota(classifyFailure(undefined, { phase: "gate", stderr: "gh: API rate limit exceeded for 140.82.115.6" }));
    // 限流文字里夹着 TRANSIENT 认得的词（timed out / HTTP 5xx）也先归外部额度：这条判断排在 TRANSIENT 之前。
    // Rate-limit wording wrapping words TRANSIENT knows (timed out / HTTP 5xx) still classifies as external quota first: this check sits before TRANSIENT.
    quota(classifyFailure(new Error("API rate limit exceeded (after 3 retries, request timed out)"), { phase: "merge" }));
    // #482 验收里 GitHub 实际返回的 already exceeded（GraphQL 文案）也认 / the "already exceeded" GraphQL wording GitHub actually returned in #482's acceptance also matches
    quota(classifyFailure(new Error("GraphQL: API rate limit already exceeded for user ID 123."), { phase: "schedule" }));
    expect(EXTERNAL_QUOTA.test("GraphQL: API rate limit already exceeded for user ID 123.")).toBe(true);
    // 反面：Claude 自己的用量限额走 models.ts 的 CLAUDE_LIMIT_PATTERN 换档案重试，不能被这里截走 / the flip side: Claude's own usage limit goes to profile switching via CLAUDE_LIMIT_PATTERN in models.ts and must not be captured here
    expect(classifyFailure(new Error("You've hit your usage limit and your session will be terminated"), { phase: "implement" }).reason).not.toBe(EXTERNAL_QUOTA_REASON);
  });

  it("resource：GraphQL 错误 type（graphql_rate_limit、单独的 RATE_LIMIT，#868）也归外部额度，Anthropic 的 rate_limit_error 不算", () => {
    // GraphQL 报文的 type 字段原样出现在错误文本 / stderr 里 / the GraphQL payload's type field appears verbatim in the error text / stderr
    expect(EXTERNAL_QUOTA.test('GraphQL errors: [{"type":"graphql_rate_limit","message":"quota exhausted"}]')).toBe(true);
    expect(EXTERNAL_QUOTA.test("GraphQL: RATE_LIMIT on queries, try again later")).toBe(true);
    // 反面：\b 遇下划线不成立，Anthropic 的 rate_limit_error 不被认成外部额度（不抢 models.ts 的换档案重试）。
    // The flip side: \b fails across underscores, so Anthropic's rate_limit_error is not external quota (models.ts's profile switch keeps it).
    expect(EXTERNAL_QUOTA.test("rate_limit_error")).toBe(false);
    expect(EXTERNAL_QUOTA.test("rate_limit_errors piled up")).toBe(false);
    // 光秃秃的 rate limit 字样仍不认（要窄，#391 的口径不变） / a bare "rate limit" phrase still doesn't match (kept narrow, #391's rule unchanged)
    expect(EXTERNAL_QUOTA.test("slow down: you hit a rate limit")).toBe(false);
  });

  it("policy：enforce 拒绝启动的文案（formatBlocking，中英）归策略阻断", () => {
    expect(classifyFailure(new Error("runPolicy 为 enforce，但有 2 项运行策略落实不了，拒绝启动"), { phase: "run" }).class).toBe("policy");
    expect(classifyFailure(new Error(`runPolicy is enforce, but 1 run policy item can't be honored — refusing to start`), { phase: "run" }).class).toBe("policy");
  });

  it("cancelled：中断 / abort 的信号归人工取消", () => {
    expect(classifyFailure(new Error("Error: The operation was aborted"), { phase: "implement" }).class).toBe("cancelled");
    expect(classifyFailure(undefined, { phase: "gate", stderr: "terminated by SIGTERM" }).class).toBe("cancelled");
  });

  it("incomplete：产物清单校验失败的英文 reason 归状态或产物不完整", () => {
    expect(classifyFailure(new Error("manifest missing or unreadable: .sandcastle/artifacts/273/d1/1/manifest.json"), { phase: "gate" }).class).toBe("incomplete");
    expect(classifyFailure(new Error("sha256 mismatch: shots/01.png"), { phase: "gate" }).class).toBe("incomplete");
  });

  it("code：断言 / 测试失败的特征归代码失败", () => {
    expect(classifyFailure(new Error("AssertionError: expected 1 to be 2"), { phase: "gate" }).class).toBe("code");
    expect(classifyFailure(undefined, { phase: "gate", stderr: "Test Files  2 failed (3)" }).class).toBe("code");
  });

  it("unknown：判断不了的归 unknown，evidence 保留错误首行", () => {
    const r = classifyFailure(new Error("something odd happened"), { phase: "implement" });
    expect(r).toMatchObject({ class: "unknown" });
    expect(r.evidence).toBe("Error: something odd happened");
  });

  it("unknown：普通退出码 125（不是 exec 会话丢失的形状，#863）仍归 unknown", () => {
    expect(classifyFailure(new Error("claude-code exited with code 125:\nError: something else"), { phase: "review" }).class).toBe("unknown");
  });

  it("退出码 137、stderr 没有 [sandpipe] 资源行时不归 resource（退出码不单独决定类别）", () => {
    // 只有一个退出码、没有任何文本信号：判断不了，归 unknown；137 也不当作 OOM 的证据 / an exit code alone with no
    // textual signal is undecidable, so unknown; 137 by itself isn't taken as evidence of an OOM kill
    expect(classifyFailure(undefined, { phase: "gate", exitCode: 137 }).class).not.toBe("resource");
    expect(classifyFailure(undefined, { phase: "gate", exitCode: 137 }).class).toBe("unknown");
    expect(classifyFailure(new Error("child killed"), { phase: "gate", stderr: "some output\n", exitCode: 137 }).class).toBe("unknown");
  });

  it("evidence 里登记过的敏感值换成 ***", () => {
    registerSecret("hunter2secret");
    const r = classifyFailure(new Error("fetch failed with token=hunter2secret in the header"), { phase: "implement" });
    expect(r.evidence).not.toContain("hunter2secret");
    expect(r.evidence).toContain("***");
  });
});

// 显示层的翻译（#394，#374 子议题 1）：events.jsonl 里的存储值保持英文码（ADR 0009，旧文件天然兼容），reasonText /
// classText 在中文界面给中文、英文界面照旧给英文码；认不出的原样返回（外部命令写进 reason 的原文、后续版本新增的码）。
// The display layer's translation (#394, #374's sub-ticket 1): what events.jsonl stores stays an English code (ADR 0009,
// so old files stay compatible); reasonText / classText give Chinese on a Chinese interface and the English code as before
// on English; anything unrecognized returns as-is (verbatim reasons written by external commands, codes added later).
describe("reasonText / classText", () => {
  /** classifyFailure 每条分支的真实输入，收齐它可能产出的原因码。 / Real inputs for every classifyFailure branch, collecting the reason codes it can produce. */
  const branchCodes = (): string[] => [
    classifyFailure(new Error("terminated by SIGINT"), { phase: "gate" }).reason,
    classifyFailure(new AgentAuthError("401 token expired"), { phase: "implement" }).reason,
    classifyFailure(new Error("runPolicy 为 enforce，拒绝启动"), { phase: "start" }).reason,
    classifyFailure(new RunTimeout("ticket", 3600, "implement"), { phase: "gate" }).reason,
    classifyFailure(new BudgetExceeded(120_000, 100_000), { phase: "prep" }).reason,
    classifyFailure(undefined, { phase: "gate", stderr: "[sandpipe] 内存超限：runPolicy.resources.memory exceeded" }).reason,
    classifyFailure(new Error("API rate limit exceeded"), { phase: "merge" }).reason,
    classifyFailure(new Error("claude-code exited with code 137:\n\n[sandpipe] 沙箱容器已经不在了\n"), { phase: "implement" }).reason,
    classifyFailure(new Error("TypeError: fetch failed\n[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）"), { phase: "build" }).reason,
    classifyFailure(new Error("Error: Exec on sandpipe-svc-pg: container state improper"), { phase: "gate" }).reason,
    classifyFailure(new Error("fetch timed out"), { phase: "gate" }).reason,
    classifyFailure(new Error("manifest missing or unreadable: m.json"), { phase: "gate" }).reason,
    classifyFailure(new Error("AssertionError: expected 1 to be 2"), { phase: "gate" }).reason,
    classifyFailure(new Error("something odd happened"), { phase: "gate" }).reason,
  ];

  it("覆盖：classifyFailure 每条分支产出的原因码、REASON 表里的每个值都有中文（验收标准 1）", () => {
    for (const code of [...branchCodes(), ...Object.values(REASON)]) expect(reasonText(code)).not.toBe(code);
  });

  it("中文：原因码翻成中文（含 cancel 命令、用量限额、reviewed 不一致），认不出的原样返回（验收标准 1）", () => {
    expect(reasonText("interrupt signal")).toBe("中断信号");
    expect(reasonText(REASON.controllerExited)).toBe("控制器退出（被新控制器接管）");
    expect(reasonText("credential failure (agent auth)")).toBe("凭据失效（agent 认证）");
    expect(reasonText("policy blocking (runPolicy enforce)")).toBe("策略阻断（runPolicy enforce）");
    expect(reasonText("RunTimeout")).toBe("总时长超限");
    expect(reasonText("ticket budget exceeded")).toBe("单个议题预算超限");
    expect(reasonText("resources limit line")).toBe("内存或 PID 资源超限");
    expect(reasonText(EXTERNAL_QUOTA_REASON)).toBe("外部额度（CI 账单 / forge 限流）");
    expect(reasonText("sandbox container gone")).toBe("沙箱容器被外部停掉");
    expect(reasonText("sandbox task reclaimed by Fargate Spot")).toBe("沙箱任务被 Fargate Spot 回收");
    expect(reasonText("service container not running")).toBe("测试服务容器没在运行");
    expect(reasonText("transient error")).toBe("暂时性错误");
    expect(reasonText("incomplete state or artifacts")).toBe("状态或产物不完整");
    expect(reasonText("test or assertion failure")).toBe("测试或断言失败");
    expect(reasonText("no signal")).toBe("无线索");
    expect(reasonText("cancel command")).toBe("取消命令");
    expect(reasonText("usage limit")).toBe("用量限额");
    expect(reasonText("reviewed marker mismatch with HEAD")).toBe("reviewed 标记与 HEAD 不一致");
    expect(reasonText(REASON.reviewerHold)).toBe("reviewer 要求人审");
    // 认不出的原样返回：外部命令写进 reason 的原文、后续版本新增的码。 / Unrecognized ones return as-is: verbatim reasons written by external commands, codes added by later versions.
    expect(reasonText("network down")).toBe("network down");
    expect(reasonText("")).toBe("");
  });

  it("带路径的清单校验原因按前缀翻译、路径保留（复用 artifacts.ts 的 checkReasonText，验收标准 1）", () => {
    expect(reasonText("file missing: .sandcastle/artifacts/273/d1/1/RESULT.md")).toBe("文件缺失：.sandcastle/artifacts/273/d1/1/RESULT.md");
    expect(reasonText("sha256 mismatch: shots/01.png")).toBe("sha256 不符（文件被改过）：shots/01.png");
    expect(reasonText("manifest missing or unreadable")).toBe("清单缺失或读不出");
  });

  it("classText：八类各有中文（验收标准 1）", () => {
    expect(classText("code")).toBe("代码或断言失败");
    expect(classText("transient")).toBe("网络或服务暂时不可用");
    expect(classText("credential")).toBe("凭据失效");
    expect(classText("resource")).toBe("资源超限");
    expect(classText("policy")).toBe("策略阻断");
    expect(classText("cancelled")).toBe("人工取消");
    expect(classText("incomplete")).toBe("状态或产物不完整");
    expect(classText("unknown")).toBe("无法确定");
  });

  it("英文文案：reasonText / classText 照旧返回英文码（setTermLanguage(\"en\")，英文界面照旧）", () => {
    setTermLanguage("en", {});
    expect(reasonText("interrupt signal")).toBe("interrupt signal");
    expect(reasonText("controller exited")).toBe("controller exited");
    expect(reasonText(EXTERNAL_QUOTA_REASON)).toBe(EXTERNAL_QUOTA_REASON);
    expect(reasonText("cancel command")).toBe("cancel command");
    expect(reasonText("file missing: shots/01.png")).toBe("file missing: shots/01.png");
    expect(reasonText("network down")).toBe("network down");
    expect(classText("resource")).toBe("resource");
    expect(classText("unknown")).toBe("unknown");
  });
});

describe("appendEvent", () => {
  it("往 events.jsonl 追加一行合法 JSON，整行过脱敏，undefined 字段不出现", () => {
    const root = tempDir();
    registerSecret("hunter2secret");
    appendEvent({
      at: "2026-11-29T00:00:00.000Z", issue: "273", delivery: "273-20261129000000", attempt: 1, phase: "gate",
      class: "code", reason: "test or assertion failure", evidence: "AssertionError: token=hunter2secret",
      exitCode: 1, durationMs: 1200, artifacts: [{ manifestPath: ".sandcastle/artifacts/273/d/1/manifest.json", sha: "abc" }],
    }, root);
    appendEvent({ at: "2026-11-29T00:01:00.000Z", phase: "land", class: "unknown", reason: "no signal" }, root);
    const lines = readFileSync(join(root, EVENTS_FILE), "utf8").split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual({
      at: "2026-11-29T00:00:00.000Z", issue: "273", delivery: "273-20261129000000", attempt: 1, phase: "gate",
      class: "code", reason: "test or assertion failure", evidence: "AssertionError: token=***",
      exitCode: 1, durationMs: 1200, artifacts: [{ manifestPath: ".sandcastle/artifacts/273/d/1/manifest.json", sha: "abc" }],
    });
    expect(lines[0]).not.toContain("hunter2secret");
    expect(JSON.parse(lines[1])).toEqual({ at: "2026-11-29T00:01:00.000Z", phase: "land", class: "unknown", reason: "no signal" });
  });

  it("写入失败（root 指向普通文件）只打一次警告，不抛", () => {
    const file = join(tempDir(), "not-a-dir");
    writeFileSync(file, "x");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() => appendEvent({ at: "x", phase: "gate", class: "code", reason: "r" }, file)).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("events.jsonl");
    } finally {
      warn.mockRestore();
    }
  });

  it("英文文案：写入失败的警告是英文", () => {
    setTermLanguage("en", {});
    const file = join(tempDir(), "not-a-dir");
    writeFileSync(file, "x");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      appendEvent({ at: "x", phase: "gate", class: "code", reason: "r" }, file);
      expect(String(warn.mock.calls[0][0])).toContain("failure event");
    } finally {
      warn.mockRestore();
    }
  });

  it("deps.appendFile 由调用方注入（第二片的 onInterrupt 在退出钩子里同步调它）", () => {
    const root = tempDir();
    const seen: { path: string; text: string }[] = [];
    const ev: FailureEvent = { at: "x", phase: "implement", class: "transient", reason: "transient error" };
    appendEvent(ev, root, { appendFile: (path, text) => void seen.push({ path, text }) });
    expect(seen).toHaveLength(1);
    expect(seen[0].path).toBe(join(root, EVENTS_FILE));
    expect(JSON.parse(seen[0].text)).toEqual(ev);
  });
});

describe("deliveryAgeMs", () => {
  it("从交付 ID 尾部的 UTC yyyymmddHHMMss 算毫秒；解析不了返回 undefined", () => {
    const now = Date.UTC(2026, 10, 29, 0, 1, 30); // 2026-11-29T00:01:30Z / Nov 29 2026, 00:01:30 UTC
    expect(deliveryAgeMs("273-20261129000100", now)).toBe(30_000);
    expect(deliveryAgeMs("273-20261129000130", now)).toBe(0);
    expect(deliveryAgeMs(undefined, now)).toBeUndefined();
    expect(deliveryAgeMs("no-timestamp-here", now)).toBeUndefined();
    expect(deliveryAgeMs("273-20261131999999", now)).toBeUndefined(); // 月 / 日越界 / month / day out of range
    // 不晚于开始时刻（时钟回拨）时取 0，不写负数 / never negative when the clock reads before the start (NTP step)
    expect(deliveryAgeMs("273-20261129000200", now)).toBe(0);
  });
});

describe("failureEventFor / mergeFailureClass（S09b，#274 各出口共用的纯函数）", () => {
  it("调用方给的类别 / reason / retry / notify 覆盖默认，没给的走 classifyFailure", () => {
    // 重试事件：文本本身判 unknown，显式 transient 覆盖（S09b 重试出口固定 transient），不发通知 / a retry event: the text alone is unknown, the explicit transient wins (S09b's retry exit fixes the class), no notify
    const retry = failureEventFor(new Error("something odd happened"), { issue: "274", phase: "implement", class: "transient", retry: 1 });
    expect(retry).toMatchObject({ issue: "274", phase: "implement", class: "transient", reason: "no signal", retry: 1 });
    expect(retry.notify).toBeUndefined();
    // 类别没给时照分类器：预算超限归 resource，带 stuck 通知 / without an explicit class the classifier decides: a budget overrun is resource, with a stuck notify
    const stuck = failureEventFor(new BudgetExceeded(1200, 1000), { issue: "274", phase: "prep", notify: "stuck" });
    expect(stuck).toMatchObject({ class: "resource", reason: "ticket budget exceeded", notify: "stuck" });
    // reason 覆盖：产物清单校验失败用校验返回的稳定英文 reason / a reason override: the manifest check's stable English reason wins
    const manifest = failureEventFor(new Error("sha256 mismatch: shots/01.png"), { phase: "browser", class: "incomplete", reason: "sha256 mismatch: shots/01.png" });
    expect(manifest).toMatchObject({ class: "incomplete", reason: "sha256 mismatch: shots/01.png" });
  });

  it("限额事件的 ctx（#636）：evidence / profile / until 透传，evidence 覆盖默认的错误首行；没给时照旧 cls.evidence、profile / until 不写", () => {
    const fragment = "You've hit your 5-hour limit · resets 6:20am (UTC)\nsecond line of the tail";
    const hit = failureEventFor(new Error(fragment), {
      issue: "636", phase: "implement", class: "resource", reason: REASON.usageLimit,
      profile: "opus", until: new Date(Date.UTC(2026, 10, 26, 6, 22)).toISOString(), evidence: fragment,
    });
    expect(hit).toMatchObject({
      issue: "636", phase: "implement", class: "resource", reason: "usage limit", profile: "opus",
      until: "2026-11-26T06:22:00.000Z", evidence: fragment,
    });
    // 没给 evidence：classifyFailure 的错误首行（单行）——多行的片段只剩第一行，所以限额事件要显式给末尾片段。
    // Without evidence: classifyFailure's first error line (a single line) — a multi-line fragment keeps only its first line, hence the explicit tail for limit events.
    const plain = failureEventFor(new Error(fragment), { phase: "implement" });
    expect(plain.evidence).toBe(`Error: You've hit your 5-hour limit · resets 6:20am (UTC)`);
    expect(plain.profile).toBeUndefined();
    expect(plain.until).toBeUndefined();
  });

  it("readEvents 认得带 profile / until 的事件行，类型不对的整行跳过（#636，ADR 0013）", () => {
    const root = tempDir();
    appendEvent({ at: "2026-11-29T00:00:00.000Z", issue: "636", phase: "implement", class: "resource", reason: REASON.usageLimit, profile: "opus", until: "2026-11-26T06:22:00.000Z" }, root);
    const read = readEvents(root);
    expect(read).toHaveLength(1);
    expect(read[0]).toMatchObject({ profile: "opus", until: "2026-11-26T06:22:00.000Z" });
    // 手写坏行：profile / until 不是字符串，整行不认（isFailureEvent 不导出，经 readEvents 测）。
    // Hand-written bad lines: a non-string profile / until drops the whole line (isFailureEvent isn't exported; tested via readEvents).
    const file = join(root, EVENTS_FILE);
    writeFileSync(
      file,
      `${readFileSync(file, "utf8")}${JSON.stringify({ at: "2026-11-29T00:01:00.000Z", phase: "gate", class: "code", reason: "x", profile: 5 })}\n${JSON.stringify({ at: "2026-11-29T00:02:00.000Z", phase: "gate", class: "code", reason: "x", until: [] })}\n`,
    );
    expect(readEvents(root)).toHaveLength(1);
  });

  it("readEvents 认得带 checks（失败检查名）的事件行；checks 不是字符串数组的整行跳过，旧事件行（没有该字段）照常读（#1411，ADR 0013）", () => {
    const root = tempDir();
    appendEvent({ at: "2026-11-29T00:00:00.000Z", issue: "1411", phase: "merge", class: "unknown", reason: "no signal", checks: ["ci", "e2e"] }, root);
    const read = readEvents(root);
    expect(read).toHaveLength(1);
    expect(read[0].checks).toEqual(["ci", "e2e"]);
    // 手写行：合格的 checks 是字符串数组（空数组也算）；不合格的整行不认（isFailureEvent 不导出，经 readEvents 测）——
    // 不是数组（字符串、对象、null）、数组里有非字符串（数字、null、嵌套数组、对象）；没有这个字段的旧行照读。
    // Hand-written lines: a valid checks is an array of strings (an empty one included); anything else drops the whole
    // line (isFailureEvent isn't exported; tested via readEvents) — not an array (a string, an object, null), or an array
    // holding a non-string (a number, null, a nested array, an object); an old line without the field reads as before.
    const file = join(root, EVENTS_FILE);
    const line = (at: string, checks?: unknown) => JSON.stringify({ at, issue: "1411", phase: "merge", class: "unknown", reason: "no signal", ...(checks === undefined ? {} : { checks }) });
    const bad = ["x", [1], ["ci", null], [["ci"]], [{ name: "ci" }], null, { 0: "ci", length: 1 }, "ci,e2e"];
    writeFileSync(file, `${readFileSync(file, "utf8")}${line("2026-11-29T01:00:00.000Z", [])}\n${line("2026-11-29T02:00:00.000Z")}\n${bad.map((c) => line("2026-11-29T03:00:00.000Z", c)).join("\n")}\n`);
    const again = readEvents(root);
    expect(again.map((e) => e.at)).toEqual(["2026-11-29T00:00:00.000Z", "2026-11-29T01:00:00.000Z", "2026-11-29T02:00:00.000Z"]);
    expect(again.map((e) => e.checks)).toEqual([["ci", "e2e"], [], undefined]);
    // 元素只校验类型：超长字符串、空串、带控制字符的都是合法的字符串（清洗在写端，读端只校验类型）。
    // The elements are only type-checked: an over-long, empty or control-character string is still a string (the write side sanitizes, the read side validates types).
    appendEvent({ at: "2026-11-29T04:00:00.000Z", phase: "merge", class: "unknown", reason: "no signal", checks: ["", "x".repeat(100_000), "\u0000\n", "проверка"] }, root);
    expect(readEvents(root)[3].checks).toEqual(["", "x".repeat(100_000), "\u0000\n", "проверка"]);
  });

  it("failureEventFor 的 ctx 带 checks 时透传，没给时事件序列化后没有这个字段（#1411）", () => {
    const ev = failureEventFor("PR #8 上的检查没通过：- ci", { issue: "1411", phase: "merge", checks: ["ci", "e2e"] });
    expect(ev.checks).toEqual(["ci", "e2e"]);
    const plain = failureEventFor("PR #8 上的检查超时没跑完", { issue: "1411", phase: "merge" });
    expect(plain.checks).toBeUndefined();
    expect(Object.hasOwn(JSON.parse(JSON.stringify(plain)), "checks")).toBe(false);
  });

  it("readEvents 超过 maxBytes 只读末尾：半行丢掉、整行保留，不当作没有（#1046）", () => {
    const root = tempDir();
    const file = join(root, EVENTS_FILE);
    mkdirSync(dirname(file), { recursive: true });
    const filler = `{"filler":"${"x".repeat(200)}"}`;
    const old = JSON.stringify({ at: "2026-11-29T00:00:00.000Z", issue: "42", phase: "implement", class: "transient", reason: "old" });
    const fresh = JSON.stringify({ at: "2026-11-29T00:01:00.000Z", issue: "42", phase: "gate", class: "code", reason: "fresh" });
    writeFileSync(file, `${filler}\n${old}\n${fresh}\n`);
    // 上限卡在垫行中间：没读到文件开头，垫行只剩半行丢掉，后面两行完整保留（旧实现超限直接回空）。
    // / The cap lands inside the filler: the read didn't reach the file's start, so the filler's half line is
    // dropped and the two complete rows stay (the old code returned nothing once over the cap).
    expect(readEvents(root, filler.length)).toEqual([JSON.parse(old), JSON.parse(fresh)]);
    // 上限从 old 行中间开始读：old 只剩半行丢掉，fresh 完整保留。 / A cap starting inside old: only its half
    // survives the cut and is dropped; fresh stays whole.
    expect(readEvents(root, fresh.length + 31)).toEqual([JSON.parse(fresh)]);
  });

  it("readEvents 不传 maxBytes 时整读、不设上限：比尾读用例长、甚至超过 MAX_BYTES 的文件，头一行也读到（#1046）", () => {
    const root = tempDir();
    const file = join(root, EVENTS_FILE);
    mkdirSync(dirname(file), { recursive: true });
    const head = JSON.stringify({ at: "2026-11-29T00:00:00.000Z", issue: "42", phase: "implement", class: "transient", reason: "head" });
    const tail = JSON.stringify({ at: "2026-11-29T00:01:00.000Z", issue: "42", phase: "gate", class: "code", reason: "tail" });
    // 垫行让整份超过时间线的 8MB 上限：其余调用方（去重、趋势、指标）不传 maxBytes，必须照旧整读，不能丢早期事件。
    // / The filler pushes the file past the timeline's 8MB cap: other callers (dedup, trends, metrics) pass no
    // maxBytes and must still read the whole file without losing early events.
    const filler = `{"filler":"${"x".repeat(MAX_BYTES)}"}`;
    writeFileSync(file, `${head}\n${filler}\n${tail}\n`);
    expect(readEvents(root)).toEqual([JSON.parse(head), JSON.parse(tail)]);
  });

  it("mergeFailureClass：held（main-broken 挡下，ADR 0007）归 policy，其余按 reason 文本分类", () => {
    expect(mergeFailureClass({ reason: "#9 main 兜底测试失败，等它修好", held: { line: "  ◐ #10 等 #9 修好" } })).toBe("policy");
    expect(mergeFailureClass({ reason: "PR #8 上的检查没通过：- ci (https://example)" })).toBe("unknown");
    expect(mergeFailureClass({ reason: "ssh: handshake failed: connection reset by peer" })).toBe("transient");
    // merge 失败的 reason 文字撞限流 / 额度也归 resource（外部额度，#391） / a merge failure whose reason text hits a rate limit / quota also takes resource (external quota, #391)
    expect(mergeFailureClass({ reason: "gh: API rate limit exceeded for 140.82.115.6" })).toBe("resource");
  });

  it("withMergeEvents：等完检查直接被 main-broken 挡下（含 fail-closed）时留 PR 记 merge/policy；rebase 已记过时不记；其余留 PR 记 merge、类别交给分类器", () => {
    const leave = (reason: string, event: { phase: string; class?: FailureClass } | null) => {
      if (event !== null) events.push(failureEventFor(reason, { issue: "10", phase: event.phase, class: event.class, notify: "leftForHuman" }));
    };
    let events: FailureEvent[] = [];
    let holdResult: { blocker: number } | { error: string } | undefined = { blocker: 9 };
    const base = { forge: {}, leaveForHuman: (_: string) => {}, mainBrokenHold: () => holdResult, other: 1 };
    let rebaseRecorded = false;
    // merge-flow 的 holdOf：先查 hold，再留 PR / merge-flow's holdOf: look up the hold, then leave the PR
    let d = withMergeEvents(base, leave, () => rebaseRecorded);
    expect(d.mainBrokenHold()).toEqual({ blocker: 9 });
    expect(d.other).toBe(1);
    d.leaveForHuman("#9 main 兜底测试失败，等它修好");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ issue: "10", phase: "merge", class: "policy", notify: "leftForHuman" });
    // fail-closed：列议题出错也是 hold / fail-closed: a listing error is a hold too
    events = [];
    holdResult = { error: "gh: 502" };
    d = withMergeEvents(base, leave, () => rebaseRecorded);
    d.mainBrokenHold();
    d.leaveForHuman("列 main-broken 议题出错");
    expect(events[0]).toMatchObject({ phase: "merge", class: "policy" });
    // 没被挡：其余留 PR 原因交给分类器 / not held: other leave reasons go to the classifier
    events = [];
    holdResult = undefined;
    d = withMergeEvents(base, leave, () => rebaseRecorded);
    d.mainBrokenHold();
    d.leaveForHuman("PR #8 上的检查没通过：- ci (https://example)");
    expect(events[0]).toMatchObject({ phase: "merge", class: "unknown" });
    // rebase 补救已记过事件：不再记 / the rebase recovery already recorded one: nothing more
    events = [];
    holdResult = { blocker: 9 };
    rebaseRecorded = true;
    d = withMergeEvents(base, leave, () => rebaseRecorded);
    d.mainBrokenHold();
    d.leaveForHuman("#9 main 兜底测试失败，等它修好");
    expect(events).toHaveLength(0);
  });

  it("withMergeEvents：human-merge 标签挡下（含 fail-closed）时留 PR 记 merge/policy（#641）；没带标签时不记 held", () => {
    const leave = (reason: string, event: { phase: string; class?: FailureClass } | null) => {
      if (event !== null) events.push(failureEventFor(reason, { issue: "10", phase: event.phase, class: event.class, notify: "leftForHuman" }));
    };
    let events: FailureEvent[] = [];
    let humanResult: { label: string } | { error: string } | undefined = { label: "sandcastle:human-merge" };
    const base = { forge: {}, leaveForHuman: (_: string) => {}, mainBrokenHold: () => undefined, humanMergeHold: () => humanResult };
    // merge-flow 的 holdOf：先查 human-merge，再留 PR / merge-flow's holdOf: the human-merge lookup first, then leave the PR
    let d = withMergeEvents(base, leave, () => false);
    expect(d.humanMergeHold()).toEqual({ label: "sandcastle:human-merge" });
    d.leaveForHuman("议题带 sandcastle:human-merge 标签，需要人合并");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ issue: "10", phase: "merge", class: "policy", notify: "leftForHuman" });
    // fail-closed：读标签出错也是 hold / fail-closed: a read error is a hold too
    events = [];
    humanResult = { error: "gh: 502" };
    d = withMergeEvents(base, leave, () => false);
    d.humanMergeHold();
    d.leaveForHuman("读不到议题的标签");
    expect(events[0]).toMatchObject({ phase: "merge", class: "policy" });
    // 没带标签：其余留 PR 原因交给分类器 / no label: other leave reasons go to the classifier
    events = [];
    humanResult = undefined;
    d = withMergeEvents(base, leave, () => false);
    d.humanMergeHold();
    d.leaveForHuman("PR #8 上的检查没通过：- ci (https://example)");
    expect(events[0]).toMatchObject({ phase: "merge", class: "unknown" });
  });
});

// 检查失败留 PR 的事件带失败检查名（#1411）：名字来自 forge、不可信，withMergeEvents 在包 forge.prChecks 时记下最近一轮失败的
// 检查、清洗后随 merge 事件交给 leave。held / rebase 已记过两条分支原样不变。
// A failed check leaving the PR carries the failed check names (#1411): the names come from the forge and are untrusted;
// withMergeEvents remembers the latest round's failures while wrapping forge.prChecks and hands them, sanitized, to leave
// with the merge event. The held / rebase-already-recorded branches are unchanged.
describe("withMergeEvents：检查失败留 PR 的事件带失败检查名（#1411）", () => {
  type LeaveEvent = { phase: string; class?: FailureClass; checks?: string[] } | null;
  /** 记下 leave 收到的 event，并照 main.ts 的出口经 failureEventFor + appendEvent 写进临时目录：写端清洗、脱敏、读端校验整条链都走到。 */
  // Records the event leave receives and, like main.ts's exit, writes it through failureEventFor + appendEvent into a temp dir: the write-side sanitizing, redaction and read-side validation all run.
  function recorder() {
    const root = tempDir();
    const out = { root, got: [] as LeaveEvent[], lines: [] as FailureEvent[] };
    const leave = (reason: string, event: LeaveEvent) => {
      out.got.push(event);
      if (event !== null) appendEvent(failureEventFor(reason, { issue: "10", phase: event.phase, class: event.class, checks: event.checks, notify: "leftForHuman" }), root);
      out.lines = readEvents(root);
    };
    return { root, out, leave };
  }
  const noop = (_: string) => {};

  it("prChecks 回两条 fail、一条 pass、一条 pending：留 PR 的事件 checks 只有 fail 的两个名字；包装后的 prChecks 里 this 还是原 forge，参数和返回值原样", () => {
    const seen: unknown[] = [];
    const round: PrCheck[] = [
      { name: "ci", state: "fail", link: "https://example.test/ci", description: "AssertionError: expected 1 to be 2" },
      { name: "lint", state: "pass" },
      { name: "e2e", state: "fail" },
      { name: "typecheck", state: "pending" },
    ];
    const forge = {
      owner: "orig",
      prChecks(this: unknown, id: string, requiredOnly: boolean): PrCheck[] {
        seen.push([this === forge, id, requiredOnly]);
        return round;
      },
    };
    const { leave, out } = recorder();
    const d = withMergeEvents({ forge, leaveForHuman: noop, other: 1 }, leave, () => false);
    // merge-checks 的调法：forge.prChecks(id, requiredOnly) / called the way merge-checks calls it: forge.prChecks(id, requiredOnly)
    expect(d.forge.prChecks!("8", true)).toBe(round);
    expect(seen).toEqual([[true, "8", true]]);
    // forge 上的其他字段、deps 上的其他依赖照旧能读到 / the forge's other fields and the deps' other entries still read as before
    expect(d.forge.owner).toBe("orig");
    expect(d.other).toBe(1);
    expect(d.forge.prChecks).toHaveLength(2);
    expect(out.got).toEqual([]);
    d.leaveForHuman("PR #8 上的检查没通过：- ci (https://example.test/ci)\n- e2e");
    expect(out.got).toEqual([{ phase: "merge", checks: ["ci", "e2e"] }]);
    expect(out.lines).toHaveLength(1);
    expect(out.lines[0]).toMatchObject({ issue: "10", phase: "merge", class: "unknown", notify: "leftForHuman", checks: ["ci", "e2e"] });
    // 描述不进事件：只有名字（链接本来就在 reason 文案里）/ the description stays out of the event: names only (links are part of the reason text anyway)
    expect(JSON.stringify(out.lines[0])).not.toContain("AssertionError");
  });

  it("检查名里的控制字符（C0 / C1 / DEL、行段分隔符、双向控制符、零宽字符、ANSI 转义）剥掉；超长的截到 100 字（按码点，不劈 emoji）；20 个失败最多带 10 个", () => {
    const round: PrCheck[] = [
      { name: "ci\u0000\u001b[31m\b\tname\r\n", state: "fail" },
      { name: "\u202Eevil\u2066(job)\u2069 \u0085 x\u2028y\u2029\u200E\u200F", state: "fail" },
      // 零宽字符、BOM、软连字符也看不见：同样剥掉 / zero-width characters, the BOM and the soft hyphen are invisible too: stripped the same way
      { name: "a\u200Bb\u200Cc\u200Dd\u2060e\uFEFFf\u00ADg", state: "fail" },
      { name: "x".repeat(99) + "🧪🧪", state: "fail" },
      { name: "проверка ﬁｃｉ", state: "fail" },
      ...Array.from({ length: 15 }, (_, i): PrCheck => ({ name: `job ${i}`, state: "fail" })),
    ];
    const { leave, out } = recorder();
    const d = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => round }, leaveForHuman: noop }, leave, () => false);
    d.forge.prChecks!("8", false);
    d.leaveForHuman("PR #8 上的检查没通过");
    expect(out.got).toEqual([{
      phase: "merge",
      checks: ["ciname", "evil(job)  xy", "abcdefg", "x".repeat(99) + "🧪", "проверка ﬁｃｉ", "job 0", "job 1", "job 2", "job 3", "job 4"],
    }]);
    expect(out.lines[0].checks).toHaveLength(10);
    // 恰好 100 个码点：原样；101 个的截到 100 / exactly 100 code points: kept whole; 101 are clipped to 100
    const exact = "z".repeat(100);
    // 引号、反斜杠、孤立代理项原样留着（不是控制字符），写盘再读回不走样 / quotes, backslashes and a lone surrogate stay (they aren't control characters) and survive the round trip through the file
    const odd = 'quote"back\\slash\ud800';
    const d2 = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => [{ name: exact, state: "fail" }, { name: "z".repeat(101), state: "fail" }, { name: odd, state: "fail" }] }, leaveForHuman: noop }, leave, () => false);
    out.got.length = 0;
    d2.forge.prChecks!("8", false);
    d2.leaveForHuman("PR #8 上的检查没通过");
    expect(out.got).toEqual([{ phase: "merge", checks: [exact, "z".repeat(100), odd] }]);
    // 同一个 recorder 的第二条事件 / the recorder's second event
    expect(out.lines[1].checks).toEqual([exact, "z".repeat(100), odd]);
  });

  it("夹着 ANSI 转义或零宽字符的秘密先拼回整段再脱敏；清洗后一个字都不剩的检查名不带", () => {
    registerSecret("ansi-hush-value");
    registerSecret("zw-hush-value");
    const round: PrCheck[] = [
      { name: "ansi-\u001b[31mhush-value", state: "fail" },
      { name: "zw-\u200Bhush\u2060-value", state: "fail" },
      { name: "\u0000\t\u200B\uFEFF", state: "fail" },
      { name: "\u001b[0m", state: "fail" },
    ];
    const { leave, out, root } = recorder();
    const d = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => round }, leaveForHuman: noop }, leave, () => false);
    d.forge.prChecks!("8", false);
    d.leaveForHuman("PR #8 上的检查没通过");
    expect(out.got).toEqual([{ phase: "merge", checks: ["***", "***"] }]);
    expect(readFileSync(join(root, EVENTS_FILE), "utf8")).not.toContain("hush");
    // 只剩控制字符的失败检查：没有名字可带，就不带这个字段 / a failed check whose name is nothing but control characters: no name to carry, so the field is absent
    const bare = recorder();
    const d2 = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => [{ name: "\u0000\t\n", state: "fail" }, { name: "\u2028", state: "pending" }] }, leaveForHuman: noop }, bare.leave, () => false);
    d2.forge.prChecks!("8", false);
    d2.leaveForHuman("PR #8 上的检查没通过");
    expect(bare.out.got).toStrictEqual([{ phase: "merge" }]);
  });

  it("登记过的秘密先脱敏再截断：跨在截断点上的秘密不会剩下半截写进 events.jsonl", () => {
    registerSecret("hunter2secret");
    const round: PrCheck[] = [
      { name: "token=hunter2secret", state: "fail" },
      // 92 + 13 = 105 个码点：秘密跨在 100 字的截断点上，先截就会剩下 hunter2s / 92 + 13 = 105 code points: the secret straddles the 100-char cut, so clipping first would leave hunter2s behind
      { name: "y".repeat(92) + "hunter2secret", state: "fail" },
    ];
    const { leave, out, root } = recorder();
    const d = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => round }, leaveForHuman: noop }, leave, () => false);
    d.forge.prChecks!("8", false);
    d.leaveForHuman("PR #8 上的检查没通过：token=hunter2secret");
    expect(out.got).toEqual([{ phase: "merge", checks: ["token=***", "y".repeat(92) + "***"] }]);
    const text = readFileSync(join(root, EVENTS_FILE), "utf8");
    expect(text).not.toContain("hunter2");
    expect(text).toContain('"checks":["token=***","' + "y".repeat(92) + '***"]');
  });

  it("失败检查的 description 命中外部额度（CI 额度，EXTERNAL_QUOTA）时一个都不带；只有名字像额度字样、description 不命中的照带（口径同 merge-flow 的 quotaChecks）", () => {
    for (const description of [
      "The job was not started because recent account payments have failed or your spending limit needs to be increased",
      "API rate limit exceeded for 140.82.115.6. (But here's the good news: Authenticated requests get a higher rate limit.)",
      "secondary rate limit\nplease wait",
      "RATE_LIMIT",
    ]) {
      const { leave, out } = recorder();
      const d = withMergeEvents({
        forge: { prChecks: (_id: string, _requiredOnly: boolean) => [{ name: "build", state: "fail", description }, { name: "test", state: "fail" }, { name: "lint", state: "fail", description: "tests failed" }] },
        leaveForHuman: noop,
      }, leave, () => false);
      d.forge.prChecks!("8", false);
      d.leaveForHuman("检查被 CI 额度挡住");
      expect(out.got, description).toStrictEqual([{ phase: "merge" }]);
      expect(out.lines[0].checks, description).toBeUndefined();
    }
    // 只看失败项的 description，和 merge-flow 的 quotaChecks（r.checks = checksVerdict 的 failed）一致：通过的检查带额度字样不算，照带失败项的名字 / only failed items' descriptions count, matching merge-flow's quotaChecks (r.checks = checksVerdict's failed): a passing check's quota wording does not, and the failed names are carried
    const mixed = recorder();
    const dm = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => [{ name: "build", state: "fail", description: "tests failed" }, { name: "test", state: "pass", description: "spending limit reached" }] }, leaveForHuman: noop }, mixed.leave, () => false);
    dm.forge.prChecks!("8", false);
    dm.leaveForHuman("检查被 CI 额度挡住");
    expect(mixed.out.got).toStrictEqual([{ phase: "merge", checks: ["build"] }]);
    // 没有失败项时额度字样不起作用：本来就不带 / quota wording without a failed item changes nothing: nothing is carried anyway
    const pendingQuota = recorder();
    const dp = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => [{ name: "build", state: "pending", description: "rate limit exceeded" }] }, leaveForHuman: noop }, pendingQuota.leave, () => false);
    dp.forge.prChecks!("8", false);
    dp.leaveForHuman("PR #8 上的检查超时没跑完");
    expect(pendingQuota.out.got).toStrictEqual([{ phase: "merge" }]);
    // description 不是字符串或是 undefined：不算命中 / a non-string or missing description: no quota hit
    const clean = recorder();
    const dc = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => [{ name: "build", state: "fail", description: undefined }, { name: "test", state: "fail" }] }, leaveForHuman: noop }, clean.leave, () => false);
    dc.forge.prChecks!("8", false);
    dc.leaveForHuman("PR #8 上的检查没通过");
    expect(clean.out.got).toStrictEqual([{ phase: "merge", checks: ["build", "test"] }]);
    // 名字像、description 不命中：和 merge-flow 一样只看 description / a quota-like name with a clean description: like merge-flow, only the description is read
    const rec2 = recorder();
    const d2 = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => [{ name: "API rate limit exceeded", state: "fail" }] }, leaveForHuman: noop }, rec2.leave, () => false);
    d2.forge.prChecks!("8", false);
    d2.leaveForHuman("PR #8 上的检查没通过");
    expect(rec2.out.got).toStrictEqual([{ phase: "merge", checks: ["API rate limit exceeded"] }]);
  });

  it("main-broken / human-merge 挡下（held）时不带，哪怕之前有失败的检查；最后一轮是 pass 或 pending（超时留 PR）时不带；rebase 已记过时照旧传 null", () => {
    let round: PrCheck[] = [{ name: "ci", state: "fail" }];
    let hold: { blocker: number } | undefined;
    const { leave, out } = recorder();
    let rebaseRecorded = false;
    const d = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => round }, leaveForHuman: noop, mainBrokenHold: () => hold, humanMergeHold: () => undefined }, leave, () => rebaseRecorded);
    // 同一个实例，先失败一轮、再在跑一轮（超时留 PR）：记下的名字清掉 / same instance: a failed round, then a still-running round (a timeout leave): the remembered names clear
    round = [{ name: "ci", state: "fail" }];
    d.forge.prChecks!("8", false);
    round = [{ name: "ci", state: "pending" }];
    d.forge.prChecks!("8", false);
    d.mainBrokenHold!();
    d.leaveForHuman("PR #8 上的检查超时没跑完");
    expect(out.got).toStrictEqual([{ phase: "merge" }]);
    // 这一轮全过（之后因别的原因留 PR）同样不带 / all green this round (left later for another reason): none either
    round = [{ name: "ci", state: "pass" }];
    d.forge.prChecks!("8", false);
    d.leaveForHuman("PR #8 被分支保护挡住");
    expect(out.got[1]).toStrictEqual({ phase: "merge" });
    // rebase 补救已记过事件：照旧传 null，哪怕这一轮有失败 / the rebase recovery already recorded one: still null, even with a failed round
    round = [{ name: "ci", state: "fail" }];
    rebaseRecorded = true;
    d.forge.prChecks!("8", false);
    d.leaveForHuman("合并失败");
    expect(out.got[2]).toBeNull();
    // 写盘的两条都没有 checks 键 / neither written line has a checks key
    expect(out.lines).toHaveLength(2);
    expect(out.lines.every((e) => !Object.hasOwn(e, "checks"))).toBe(true);
    // 这轮刚失败、随后被 main-broken 挡下：held 优先，不带 checks / a failed round, then a main-broken hold: held wins, no checks
    rebaseRecorded = false;
    hold = { blocker: 9 };
    d.mainBrokenHold!();
    d.leaveForHuman("#9 main 兜底测试失败，等它修好");
    expect(out.got[3]).toStrictEqual({ phase: "merge", class: "policy" });
    // human-merge 挡下同理 / a human-merge hold, same thing
    const human = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => [{ name: "ci", state: "fail" }] }, leaveForHuman: noop, humanMergeHold: () => ({ label: "needs-human-merge" }) }, leave, () => false);
    human.forge.prChecks!("8", false);
    human.humanMergeHold!();
    human.leaveForHuman("PR #8 带着人工合并标签");
    expect(out.got[4]).toStrictEqual({ phase: "merge", class: "policy" });
  });

  it("forge 没有 prChecks 时 forge 原样传下去（可选方法靠「存在与否」判断）、事件不带；prChecks 抛错原样抛、这一轮不留上一轮的检查名；返回畸形列表时原样交回下游、不带", () => {
    const { leave, out } = recorder();
    const inner: Pick<Forge, "prChecks"> = {};
    const noChecks = withMergeEvents({ forge: inner, leaveForHuman: noop }, leave, () => false);
    expect(noChecks.forge).toBe(inner);
    expect("prChecks" in noChecks.forge).toBe(false);
    expect(noChecks.forge.prChecks).toBeUndefined();
    noChecks.leaveForHuman("PR #8 被分支保护挡住");
    expect(out.got).toStrictEqual([{ phase: "merge" }]);
    // 抛错 / a throw
    // 假 forge 故意违反 PrCheck[] 的返回类型（转一下类型只为编译过）：真 forge 走网络，返回什么都有可能
    // The fake forge breaks the PrCheck[] return type on purpose (the cast only makes it compile): a real forge reads off the wire, so anything can come back
    out.got.length = 0;
    let round: unknown = [{ name: "ci", state: "fail" }];
    const d = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => { if (round instanceof Error) throw round; return round as PrCheck[]; } }, leaveForHuman: noop }, leave, () => false);
    d.forge.prChecks!("8", false);
    expect(out.got).toEqual([]);
    round = new Error("gh: 502");
    expect(() => d.forge.prChecks!("8", false)).toThrow("gh: 502");
    d.leaveForHuman("列 main-broken 议题出错");
    expect(out.got).toStrictEqual([{ phase: "merge" }]);
    // 畸形返回：非数组、项不是对象、名字不是字符串、名字是空串——不带，返回值同一个引用交给 merge-checks 照旧处理
    // Malformed returns: a non-array, a non-object item, a non-string name, an empty name — none carried, and the same reference goes back for merge-checks to handle as before
    for (const bad of [undefined, null, "ci", [{ state: "fail" }], [null, { name: 5, state: "fail" }], [{ name: "", state: "fail" }], { length: 1, 0: { name: "ci", state: "fail" } }, [{ name: "ci", state: "FAILED" }]]) {
      out.got.length = 0;
      round = bad;
      const rec = recorder();
      const dd = withMergeEvents({ forge: { prChecks: (_id: string, _requiredOnly: boolean) => { if (round instanceof Error) throw round; return round as PrCheck[]; } }, leaveForHuman: noop }, rec.leave, () => false);
      dd.forge.prChecks!("8", false);
      dd.leaveForHuman("PR #8 上的检查没通过");
      expect(rec.out.got, JSON.stringify(bad)).toStrictEqual([{ phase: "merge" }]);
    }
  });

  // 组合行为用例：真的 mergeWhenReady + 真的 waitForChecks（不注入）+ withMergeEvents——检查失败留 PR时 leave 收到失败检查名；
  // 检查超时、通过后被 main-broken 挡下、rebase 补救失败都不带。
  // A composed behaviour case: the real mergeWhenReady + the real waitForChecks (not injected) + withMergeEvents — a failed check
  // leaves the PR with the failed check names; a timeout, a main-broken hold after a pass and a failed rebase recovery carry none.
  function mergeFlowDeps(prChecks: NonNullable<Forge["prChecks"]>, holds: { mainBrokenHold?: MergeFlowDeps["mainBrokenHold"] }): { d: MergeFlowDeps; merged: string[] } {
    const merged: string[] = [];
    return {
      merged,
      d: {
        forge: { prChecks, mergePr: (pr) => { merged.push(pr); throw new Error("merge failed"); }, commentPr: () => {} },
        mergeMethod: "squash",
        mergeRequires: { checks: "all", timeoutMinutes: 0 },
        M: messages("zh"),
        baseRef: "main",
        host: { release: () => {}, reacquire: async () => {} },
        ciWaiting: new Set<string>(),
        signalSlotFreed: () => {},
        leaveForHuman: noop,
        log: () => {},
        warn: () => {},
        ...(holds.mainBrokenHold ? { mainBrokenHold: holds.mainBrokenHold } : {}),
      },
    };
  }
  const run = (d: MergeFlowDeps, leave: (reason: string, event: LeaveEvent) => void, rebaseOk = false) =>
    mergeWhenReady(
      { issueId: "10", pr: "8", chainOk: true, brokenOut: "迁移链断了。", rebase: async () => (rebaseOk ? { ok: true } : { ok: false as const, reason: "rebase 失败" }) },
      withMergeEvents(d, leave, () => false),
    );

  it("组合：真的 mergeWhenReady + waitForChecks，检查失败留 PR 时 leave 收到失败检查名，不合并、不 rebase", async () => {
    setTermLanguage("zh", {});
    const { leave, out } = recorder();
    const { d, merged } = mergeFlowDeps((_id, requiredOnly) => [{ name: requiredOnly ? "ci (required)" : "ci", state: "fail" }, { name: "lint", state: "pass" }], {});
    expect(await run(d, leave)).toBe("left");
    expect(out.got).toStrictEqual([{ phase: "merge", checks: ["ci"] }]);
    expect(merged).toEqual([]);
  });

  it("组合：失败项没有额度字样、通过项有时，留 PR 的原因是「检查没通过」，事件带失败项的名字（口径同 merge-flow 的 quotaChecks）", async () => {
    setTermLanguage("zh", {});
    const { leave, out } = recorder();
    const M = messages("zh");
    const reasons: string[] = [];
    const { d, merged } = mergeFlowDeps(() => [{ name: "build", state: "fail", description: "tests failed" }, { name: "test", state: "pass", description: "spending limit reached" }], {});
    expect(await run(d, (reason, event) => { reasons.push(reason); leave(reason, event); })).toBe("left");
    expect(reasons).toStrictEqual([M.reasonChecksFailed("- build")]);
    expect(out.got).toStrictEqual([{ phase: "merge", checks: ["build"] }]);
    expect(merged).toEqual([]);
  });

  it("组合：检查超时、通过后被 main-broken 挡下、rebase 补救失败留 PR 时都不带 checks", async () => {
    setTermLanguage("zh", {});
    // 超时（timeoutMinutes 0：第一轮还在跑就到点） / a timeout (timeoutMinutes 0: the first still-running round is past the deadline)
    const timeout = recorder();
    expect(await run(mergeFlowDeps(() => [{ name: "ci", state: "pending" }], {}).d, timeout.leave)).toBe("left");
    expect(timeout.out.got).toStrictEqual([{ phase: "merge" }]);
    // 通过后被 main-broken 挡下 / held by main-broken after a pass
    const held = recorder();
    expect(await run(mergeFlowDeps(() => [{ name: "ci", state: "pass" }], { mainBrokenHold: () => ({ blocker: 9 }) }).d, held.leave)).toBe("left");
    expect(held.out.got).toStrictEqual([{ phase: "merge", class: "policy" }]);
    // 通过、合并失败、rebase 补救失败 / passed, merge failed, rebase recovery failed
    const rebased = recorder();
    expect(await run(mergeFlowDeps(() => [{ name: "ci", state: "pass" }], {}).d, rebased.leave)).toBe("left");
    expect(rebased.out.got).toStrictEqual([{ phase: "merge" }]);
  });
});

// recordFailedChecks（#1413）：withMergeEvents 里「包 forge.prChecks、记最近一轮失败检查名」的那一层抽成导出函数。rebase 补救路径
// （main.ts 的 rebaseAndMerge → mergeAfterPush）自己建 mergeDeps，捕获不到 finishMerge 给 mergeWhenReady 包过的 forge，靠它在 main.ts
// 里包。口径同 #1411：只记 state 为 fail 的项，命中外部额度一个都不记，抛错的这一轮算空，清洗同 failedCheckNames。
// recordFailedChecks (#1413): the "wrap forge.prChecks, remember the latest round's failed names" layer of withMergeEvents, extracted and
// exported. The rebase rescue path (rebaseAndMerge → mergeAfterPush in main.ts) builds its own mergeDeps and can't capture the forge
// finishMerge wrapped for mergeWhenReady, so main.ts wraps there with this. Same rules as #1411: only state "fail" items, nothing on an
// external quota, a throwing round counts as none, sanitized by failedCheckNames.
describe("recordFailedChecks：记最近一轮失败的检查名，给 rebase 补救路径用（#1413）", () => {
  /** 只带 prChecks 的假 forge：显式标上 Forge 的类型，箭头函数的参数和返回值由上下文定型。 / A fake forge with prChecks only: typed as Forge's, so the arrow's parameters and return value are contextually typed. */
  const wired = (prChecks: NonNullable<Forge["prChecks"]>): Pick<Forge, "prChecks"> => ({ prChecks });
  it("有 fail 的一轮记下名字，下一轮没有 fail 就清空；包装后的 prChecks 以原 forge 为 this、参数和返回值原样，forge 上其他属性照旧读；没调过时是空", () => {
    const seen: unknown[] = [];
    let round: PrCheck[] = [
      { name: "ci", state: "fail", link: "https://example.test/ci", description: "AssertionError: expected 1 to be 2" },
      { name: "lint", state: "pass" },
      { name: "e2e", state: "fail" },
      { name: "typecheck", state: "pending" },
    ];
    const forge = {
      owner: "orig",
      prChecks(this: unknown, id: string, requiredOnly: boolean): PrCheck[] {
        seen.push([this === forge, id, requiredOnly]);
        return round;
      },
    };
    const rec = recordFailedChecks(forge);
    expect(rec.failed()).toStrictEqual([]);
    expect(rec.forge).not.toBe(forge);
    expect(rec.forge.prChecks).toHaveLength(2);
    // merge-checks 的调法：forge.prChecks(id, requiredOnly) / called the way merge-checks calls it: forge.prChecks(id, requiredOnly)
    expect(rec.forge.prChecks!("8", true)).toBe(round);
    expect(seen).toEqual([[true, "8", true]]);
    expect(rec.forge.owner).toBe("orig");
    expect(rec.failed()).toStrictEqual(["ci", "e2e"]);
    // 下一轮还在跑、没有失败项 / the next round is still running with nothing failed
    round = [{ name: "ci", state: "pending" }];
    expect(rec.forge.prChecks!("9", false)).toBe(round);
    expect(seen[1]).toEqual([true, "9", false]);
    expect(rec.failed()).toStrictEqual([]);
    // 每次取到的是快照：改它不影响记录 / each call gets a snapshot: changing it doesn't touch the record
    round = [{ name: "ci", state: "fail" }];
    rec.forge.prChecks!("8", false);
    rec.failed().push("forged");
    expect(rec.failed()).toStrictEqual(["ci"]);
  });

  it("prChecks 抛错原样抛，这一轮算空、不留上一轮的检查名；返回畸形列表（非数组、项不是对象、名字不是字符串或为空）时不带，返回值原样交回下游", () => {
    // 假 forge 故意违反 PrCheck[] 的返回类型（转一下类型只为编译过）：真 forge 走网络，返回什么都有可能
    // The fake forge breaks the PrCheck[] return type on purpose (the cast only makes it compile): a real forge reads off the wire, so anything can come back
    let round: unknown = [{ name: "ci", state: "fail" }];
    const rec = recordFailedChecks(wired(() => { if (round instanceof Error) throw round; return round as PrCheck[]; }));
    rec.forge.prChecks!("8", false);
    expect(rec.failed()).toStrictEqual(["ci"]);
    round = new Error("gh: 502");
    expect(() => rec.forge.prChecks!("8", false)).toThrow("gh: 502");
    expect(rec.failed()).toStrictEqual([]);
    for (const bad of [undefined, null, "ci", [{ state: "fail" }], [null, { name: 5, state: "fail" }], [{ name: "", state: "fail" }], { length: 1, 0: { name: "ci", state: "fail" } }, [{ name: "ci", state: "FAILED" }]]) {
      round = bad;
      const r = recordFailedChecks(wired(() => { if (round instanceof Error) throw round; return round as PrCheck[]; }));
      expect(r.forge.prChecks!("8", false)).toBe(bad);
      expect(r.failed(), JSON.stringify(bad)).toStrictEqual([]);
    }
  });

  it("forge 没有 prChecks 时原样回同一个 forge（可选方法靠「存在与否」判断），failed() 一直是空", () => {
    const inner: Pick<Forge, "prChecks"> = {};
    const rec = recordFailedChecks(inner);
    expect(rec.forge).toBe(inner);
    expect("prChecks" in rec.forge).toBe(false);
    expect(rec.forge.prChecks).toBeUndefined();
    expect(rec.failed()).toStrictEqual([]);
  });

  it("清洗与 withMergeEvents 同一套：控制字符、ANSI 转义、双向与零宽等格式字符剥掉，近形字符 / 引号 / 反斜杠 / 孤立代理项原样留着，登记过的秘密脱敏，超长的按码点截到 100 字，最多 10 个；失败项的 description 命中外部额度时一个都不记", () => {
    registerSecret("rebase-path-hush");
    const dirty = recordFailedChecks(
      wired(() => [
        { name: "ci\u0000\u001b[31m\b\tname\r\n", state: "fail" },
        { name: "tok rebase-path-hush end", state: "fail" },
        { name: "x".repeat(99) + "🧪🧪", state: "fail" },
        { name: "", state: "fail" },
        ...Array.from({ length: 12 }, (_, i): PrCheck => ({ name: `job ${i}`, state: "fail" })),
      ]),
    );
    dirty.forge.prChecks!("8", false);
    expect(dirty.failed()).toStrictEqual(["ciname", "tok *** end", "x".repeat(99) + "🧪", "job 0", "job 1", "job 2", "job 3", "job 4", "job 5", "job 6"]);
    const quota = recordFailedChecks(
      wired(() => [
        { name: "build", state: "fail", description: "The job was not started because recent account payments have failed or your spending limit needs to be increased" },
        { name: "ci", state: "fail" },
        { name: "lint", state: "pass", description: "spending limit reached" },
      ]),
    );
    quota.forge.prChecks!("8", false);
    expect(quota.failed()).toStrictEqual([]);
    // 同 #1411 的其余几类：双向、零宽、BOM、软连字符这些格式字符也剥掉；近形字符和西里尔字母原样留着；引号 / 反斜杠 / 孤立代理项
    // 不是控制字符、原样留着；恰好 100 个码点不截、101 个截到 100；夹着 ANSI 转义或零宽字符的秘密拼回整段再脱敏；清洗后一个字
    // 都剩不下的不带。
    // / The remaining classes from #1411: bidi, zero-width, BOM and soft-hyphen format characters are stripped too; look-alikes
    // and Cyrillic letters stay; quotes / backslashes / a lone surrogate aren't control characters and stay; exactly 100 code
    // points go uncut and 101 are clipped to 100; a secret split by an ANSI escape or a zero-width character is whole again
    // before redaction; a name left with nothing is dropped.
    registerSecret("rp-hush-a");
    registerSecret("rp-hush-b");
    const odd = recordFailedChecks(
      wired(() => [
        { name: "\u202Eevil\u2066(job)\u2069 \u0085 x\u2028y\u2029\u200E\u200F", state: "fail" },
        { name: "a\u200Bb\u200Cc\u200Dd\u2060e\uFEFFf\u00ADg", state: "fail" },
        { name: "проверка ﬁｃｉ", state: "fail" },
        { name: "z".repeat(100), state: "fail" },
        { name: "z".repeat(101), state: "fail" },
        { name: 'quote"back\\slash\ud800', state: "fail" },
        { name: "ansi-\u001b[31mrp-hush-a", state: "fail" },
        { name: "zw-\u200Brp\u2060-hush-b", state: "fail" },
        { name: "\u0000\t\u200B\uFEFF", state: "fail" },
        { name: "\u001b[0m", state: "fail" },
      ]),
    );
    odd.forge.prChecks!("8", false);
    expect(odd.failed()).toStrictEqual(["evil(job)  xy", "abcdefg", "проверка ﬁｃｉ", "z".repeat(100), "z".repeat(100), 'quote"back\\slash\ud800', "ansi-***", "zw-***"]);
  });

  it("每次调用新建一份记录：两个实例包同一个 forge，互不影响", () => {
    const shared = wired(() => [{ name: "ci", state: "fail" }]);
    const a = recordFailedChecks(shared);
    const b = recordFailedChecks(shared);
    a.forge.prChecks!("8", false);
    expect(a.failed()).toStrictEqual(["ci"]);
    expect(b.failed()).toStrictEqual([]);
  });

  // 组合行为用例：真的 mergeAfterPush（不注入 waitForChecks，冲突那条除外）配 recordFailedChecks——main.ts 的 rebaseAndMerge 就是这么接的：
  // 没合并且没被挡下、最近一轮有失败检查时，返回值才附 checks。mergeAfterPush 里等检查是一轮轮轮询，判定的那一轮就是「最近一轮」；
  // required 模式下被分支保护挡回后可能再等（#1426），那时以挡回之后读的那几轮为准（见下面 #1426 那条）。
  // A composed behaviour case: the real mergeAfterPush (waitForChecks not injected, except for the conflict case) with recordFailedChecks — how
  // rebaseAndMerge in main.ts wires it: checks are attached only when the PR wasn't merged, nothing held it and the latest round had failures.
  // After that the wait for checks polls round by round, and the round that decided is the "latest round"; in the required mode a merge blocked
  // by branch protection may go back to waiting (#1426), and then the rounds read after the block decide (see the #1426 case below).
  /** 照 main.ts 的接线：包 deps.forge → mergeAfterPush → 在返回值上附 checks。 / The main.ts wiring: wrap deps.forge → mergeAfterPush → attach checks to the result. */
  const PROTECTED = "GraphQL: Base branch policy prohibits the merge";
  async function afterPush(prChecks: NonNullable<Forge["prChecks"]>, opts: { mergeOk?: boolean; branchProtection?: boolean; mainBrokenHold?: MergeFlowDeps["mainBrokenHold"]; mergeable?: MergeFlowDeps["forge"]["prMergeable"]; conflict?: boolean; mergeRequires?: MergeFlowDeps["mergeRequires"] } = {}): Promise<MergeResult & { checks?: string[] }> {
    let now = 0;
    const deps: MergeFlowDeps = {
      forge: {
        prChecks,
        ...(opts.mergeable ? { prMergeable: opts.mergeable } : {}),
        // 合并要么成功、要么抛给定的报错（每轮一次，最多重试 3 次）；照 gh 的失败带上 stderr，attempt 的 out 就是这段原文。
        // Merging either succeeds or throws the given error (once per try, 3 tries at most); like a gh failure it carries stderr, so attempt's out is that verbatim text.
        mergePr: () => {
          if (opts.mergeOk) return;
          const out = opts.branchProtection ? PROTECTED : "merge failed";
          throw Object.assign(new Error(out), { stderr: out });
        },
        commentPr: () => {},
      },
      mergeMethod: "squash",
      // 冲突那条要过完两轮空列表才判定，超时给 10 分钟、时钟由测试拨；其余各条 timeoutMinutes 0：第一轮就到点。 / The conflict case
      // needs two empty rounds to decide, so it gets 10 minutes and a test-driven clock; the rest use 0: the first round is past the deadline.
      mergeRequires: opts.mergeRequires ?? { checks: "all", timeoutMinutes: opts.conflict ? 10 : 0 },
      M: messages("zh"),
      baseRef: "main",
      host: { release: () => {}, reacquire: async () => {} },
      ciWaiting: new Set<string>(),
      signalSlotFreed: () => {},
      leaveForHuman: () => {},
      log: () => {},
      warn: () => {},
      sleep: async () => { now += 1; },
      ...(opts.conflict ? { waitForChecks: (f: Parameters<typeof waitForChecks>[0], pr: string, req: Parameters<typeof waitForChecks>[2]) => waitForChecks(f, pr, req, { now: () => now, pollMs: 0 }) } : {}),
      ...(opts.mainBrokenHold ? { mainBrokenHold: opts.mainBrokenHold } : {}),
    };
    const rec = recordFailedChecks(deps.forge);
    const r = await mergeAfterPush("10", "8", { ...deps, forge: rec.forge });
    if (!r.ok && !r.held && rec.failed().length > 0) return { ...r, checks: rec.failed() };
    return r;
  }
  const M = messages("zh");

  it("组合：必需检查失败时返回值带失败检查名（清洗后、只有 fail 的项，reason 文案里的名字是 forge 给的原文），原因是「检查没通过」", async () => {
    setTermLanguage("zh", {});
    const r = await afterPush(() => [{ name: "ci", state: "fail", link: "https://example.test/ci" }, { name: "lint", state: "pass" }, { name: "e2e\u001b[31m", state: "fail" }, { name: "typecheck", state: "pending" }]);
    expect(r).toStrictEqual({ ok: false, reason: M.reasonChecksFailed(`- ci（https://example.test/ci）\n- e2e\u001b[31m`), checks: ["ci", "e2e"] });
  });

  it("组合：检查超时（prChecks 一直报错也等到超时）、和目标分支冲突、CI 额度——都不带 checks", async () => {
    setTermLanguage("zh", {});
    expect(await afterPush(() => [{ name: "lint", state: "pending" }])).toStrictEqual({ ok: false, reason: M.reasonChecksTimeout("- lint", 0) });
    expect(await afterPush(() => { throw new Error("gh: 502"); })).toStrictEqual({ ok: false, reason: M.reasonChecksTimeout("", 0) });
    expect(await afterPush(() => [], { conflict: true, mergeable: () => "conflicting" })).toStrictEqual({ ok: false, reason: M.rebaseMergeFailed("PR #8 和 main 有冲突") });
    expect(await afterPush(() => [{ name: "ci", state: "fail", description: "spending limit reached" }])).toStrictEqual({ ok: false, reason: M.reasonChecksQuota("- ci：spending limit reached") });
  });

  it("组合：检查通过后留 PR 的都不带——被 main-broken 挡下（held）、合并三次都没成、被分支保护挡下；合并成功是 ok: true", async () => {
    setTermLanguage("zh", {});
    const pass: NonNullable<Forge["prChecks"]> = () => [{ name: "ci", state: "pass" }];
    const held = await afterPush(pass, { mainBrokenHold: () => ({ blocker: 9 }) });
    expect(held).toMatchObject({ ok: false, reason: expect.stringContaining("#9"), held: { line: expect.any(String) } });
    expect(held).not.toHaveProperty("checks");
    expect(await afterPush(pass)).toStrictEqual({ ok: false, reason: M.rebaseMergeFailed("merge failed") });
    expect(await afterPush(pass, { branchProtection: true })).toStrictEqual({ ok: false, reason: M.reasonBranchProtection(PROTECTED) });
    expect(await afterPush(pass, { mergeOk: true })).toStrictEqual({ ok: true });
  });

  // #1426：required 模式下被分支保护挡回后先再读一轮必需检查（经过这层包装）。超时给 1 分钟：第一次等当轮就通过，测试不真等。
  // #1426: in the required mode a merge blocked by branch protection first reads one more round of required checks (through this wrapper).
  // The timeout is 1 minute: the first wait passes on its first round, so nothing really waits.
  it("组合（#1426，required 模式）：被分支保护挡回后回去等、等到失败的带 checks；挡回后那轮只读到失败、没有还在跑的（不回去等，按分支保护留 PR）也带；必需检查都通过的不带", async () => {
    setTermLanguage("zh", {});
    const mergeRequires = { checks: "required", timeoutMinutes: 1 } as const;
    const failed: PrCheck = { name: "ci", state: "fail", link: "https://example.test/ci" };
    // 第一次等通过；挡回后那一轮：ci 失败、lint 还在跑 → 回去等，回去等的第一轮当场判失败。
    // The first wait passes; the round after the block: ci failed, lint still running → a resumed wait, judged failed on its first round.
    let rounds = 0;
    const resumed = await afterPush(
      () => {
        rounds++;
        return rounds === 1 ? [{ name: "ci", state: "pass" }] : [failed, { name: "lint", state: "pending" }];
      },
      { branchProtection: true, mergeRequires },
    );
    expect(resumed).toStrictEqual({ ok: false, reason: M.reasonChecksFailed("- ci（https://example.test/ci）"), checks: ["ci"] });
    expect(rounds).toBeGreaterThanOrEqual(3);
    // 挡回后那一轮只有失败的、没有还在跑的 → 不回去等，照旧按分支保护留 PR，带上那一轮读到的失败检查名。
    // The round after the block has only a failure, nothing running → no resumed wait, the PR is left as branch protection as before, carrying that round's failed check names.
    let n = 0;
    const blocked = await afterPush(() => (++n === 1 ? [{ name: "ci", state: "pass" }] : [failed]), { branchProtection: true, mergeRequires });
    expect(blocked).toStrictEqual({ ok: false, reason: M.reasonBranchProtection(PROTECTED), checks: ["ci"] });
    // 必需检查都通过了（挡的是审批等别的规则）→ 不带。 / Every required check passed (a review or some other rule blocks) → none.
    expect(await afterPush(() => [{ name: "ci", state: "pass" }], { branchProtection: true, mergeRequires })).toStrictEqual({ ok: false, reason: M.reasonBranchProtection(PROTECTED) });
  });
});

// 七类失败各一条，全部经各出口实际调用的 failureEventFor / mergeFailureClass 产生（验收 3）；
// 在真实运行里分别构造这七类的方法写在 PR 正文里，供维护者合并前核对。
// One event per failure class, each produced through failureEventFor / mergeFailureClass exactly as the exits call them
// (acceptance 3); how to construct each of the seven in a real run is listed in the PR body for a maintainer to verify before merging.
describe("接线：七类各一条（S09b，#274 其余失败出口）", () => {
  it("code：门槛失败按 stderr 里的测试框架特征分类，阶段 gate、附退出码", () => {
    const ev = failureEventFor(undefined, { issue: "274", phase: "gate", stderr: "FAIL  test/events.test.ts > appendEvent\nTest Files  1 failed (1)", exitCode: 1 });
    expect(ev).toMatchObject({ phase: "gate", class: "code", reason: "test or assertion failure", exitCode: 1 });
  });

  it("transient：重试出口（onRetry）显式 transient、带 retry 序号、不发通知", () => {
    const ev = failureEventFor(new Error("fatal: unknown error occurred while reading the configuration files"), { issue: "274", phase: "build", class: "transient", retry: 2 });
    expect(ev).toMatchObject({ phase: "build", class: "transient", retry: 2 });
    expect(ev.notify).toBeUndefined();
  });

  it("credential：认证失效出口（onAuthDown 的两个调用点）不发通知（#62）", () => {
    const ev = failureEventFor("invalid API key · Please run /login", { issue: "274", phase: "build", class: "credential", reason: "credential failure (agent auth)" });
    expect(ev).toMatchObject({ phase: "build", class: "credential", reason: "credential failure (agent auth)" });
    expect(ev.notify).toBeUndefined();
  });

  it("resource：prep 的预算超限出口带 stuck 通知", () => {
    const ev = failureEventFor(new BudgetExceeded(1200, 1000), { issue: "274", phase: "prep", notify: "stuck" });
    expect(ev).toMatchObject({ phase: "prep", class: "resource", reason: "ticket budget exceeded", notify: "stuck" });
  });

  it("policy：受保护路径 / 浏览器验收挡合并带 leftForHuman；held（ADR 0007）与 enforce 拒绝启动同归 policy", () => {
    const protectedPath = failureEventFor("改了 src/trust.ts（受保护路径）", { issue: "274", phase: "land", class: "policy", notify: "leftForHuman" });
    expect(protectedPath).toMatchObject({ phase: "land", class: "policy", notify: "leftForHuman" });
    expect(mergeFailureClass({ reason: "#9 main 兜底测试失败，等它修好", held: { line: "  ◐ #10 等 #9 修好" } })).toBe("policy");
    const blocked = failureEventFor(new Error("runPolicy 为 enforce：以下策略落实不了"), { phase: "start", class: "policy", notify: "crashed" });
    expect(blocked).toMatchObject({ phase: "start", class: "policy", notify: "crashed" });
    // 拒绝启动发生在模块顶层，还没有议题。 / The start refusal happens at module top level, before any ticket exists.
    expect(blocked.issue).toBeUndefined();
  });

  it("policy：reviewer 要求人审（verdict pr）留 PR 归 policy、reason reviewer hold（#864）；revise 用满与没给 verdict 仍是 unknown / no signal", () => {
    const M = messages("zh");
    // 照 landTicket 的调用形状：e 是留在 PR 上的原因文案，class / reason 由 landLeaveEvent 从 verdict 算出。 / Shaped as landTicket calls it: e is the leave-PR reason copy, class / reason computed by landLeaveEvent from the verdict.
    const pr = failureEventFor(M.reasonReviewerPr, { issue: "864", ...landLeaveEvent("pr"), notify: "leftForHuman" });
    expect(pr).toMatchObject({ issue: "864", phase: "land", class: "policy", reason: "reviewer hold", notify: "leftForHuman" });
    const en = failureEventFor(messages("en").reasonReviewerPr, landLeaveEvent("pr"));
    expect(en).toMatchObject({ phase: "land", class: "policy", reason: "reviewer hold" });
    // revise 用满走同一个 land 出口但不带 class / reason，仍交给分类器兜底。 / Revise-maxed goes through the same land exit without class / reason, still to the classifier's fallback.
    const revise = failureEventFor(M.reasonReviseMax(3), landLeaveEvent("revise"));
    expect(revise).toMatchObject({ phase: "land", class: "unknown", reason: "no signal" });
    // reviewer 没给 verdict（会话输出异常）正是 unknown 要暴露的（decided 评论选 A）。 / A missing reviewer verdict (an abnormal session output) is exactly what unknown should expose (decided comment picked A).
    const noVerdict = failureEventFor(M.reasonReviewerPr, landLeaveEvent(undefined));
    expect(noVerdict).toMatchObject({ phase: "land", class: "unknown", reason: "no signal" });
  });

  it("门槛失败时为 null：事件 gateAndCollect 已记过，不再重复记 land 事件（#274 一条失败只记一条，#879）", () => {
    expect(landLeaveEvent("pr", false)).toBeNull();
    expect(landLeaveEvent("revise", false)).toBeNull();
    expect(landLeaveEvent(undefined, false)).toBeNull();
    // gateOk 为 true（或缺省）时行为不变。 / With gateOk true (or omitted) the behavior is unchanged.
    expect(landLeaveEvent("pr", true)).toEqual({ phase: "land", class: "policy", reason: REASON.reviewerHold });
    expect(landLeaveEvent("pr")).toEqual({ phase: "land", class: "policy", reason: REASON.reviewerHold });
  });

  it("cancelled：onInterrupt 的退出回调按信号名分类、阶段 interrupt、不发通知", () => {
    const ev = failureEventFor("SIGTERM", { issue: "274", phase: "interrupt", class: "cancelled" });
    expect(ev).toMatchObject({ phase: "interrupt", class: "cancelled", reason: "interrupt signal", evidence: "SIGTERM" });
    expect(ev.notify).toBeUndefined();
  });

  it("cancelled：cancel 命令的中止（S10c，#280）阶段取当前进度、reason 固定英文码「cancel command」（#394，显示时翻译）、不发通知", () => {
    // 照 main.ts 取消分支的调用形状：abort 的 reason（DOMException「This operation was aborted」）作 e，
    // class / reason 显式给，交付 / 尝试从本地状态补。 / Shaped as main.ts's cancel branch calls it: the abort's
    // reason (the DOMException "This operation was aborted") as e, class / reason explicit, delivery / attempt from the local state.
    const ev = failureEventFor(new Error("This operation was aborted"), { issue: "280", delivery: "280-20261129041000", attempt: 1, phase: "gate", class: "cancelled", reason: REASON.cancelCommand });
    expect(ev).toMatchObject({ issue: "280", delivery: "280-20261129041000", attempt: 1, phase: "gate", class: "cancelled", reason: "cancel command" });
    expect(ev.notify).toBeUndefined();
  });

  it("incomplete：清单校验失败用真实 verifyManifest 的 reason、阶段 browser；恢复清评审标记同归 incomplete", () => {
    const root = tempDir();
    const store = localArtifactStore(root);
    const to = store.dir("274", "274-20261129040506", 1);
    mkdirSync(join(to, "shots"), { recursive: true });
    writeFileSync(join(to, "shots", "01.png"), "png1");
    store.writeManifest(to, buildManifest(to, { issue: "274", delivery: "274-20261129040506", attempt: 1, headSha: "head-aaa", createdAt: "2026-11-29T00:00:00.000Z" }));
    // 改一字节：清单记着的 sha256 对不上（照 test/artifacts.test.ts 的写法造真实失败）。 / Flip one byte: the sha256 in the manifest no longer matches (a real failure, made the same way as test/artifacts.test.ts).
    writeFileSync(join(to, "shots", "01.png"), "pngX");
    const check = verifyManifest(to, store.readManifest(to));
    if (check.ok) throw new Error("改一字节后清单校验应该失败 / the flipped byte should fail the manifest check");
    const ev = failureEventFor(undefined, { issue: "274", delivery: "274-20261129040506", attempt: 1, phase: "browser", class: "incomplete", reason: check.reason });
    expect(ev).toMatchObject({ phase: "browser", class: "incomplete" });
    expect(ev.reason).toMatch(/^sha256 mismatch: /);
    const resume = failureEventFor(undefined, { issue: "274", phase: "resume", class: "incomplete", reason: "reviewed marker mismatch with HEAD" });
    expect(resume).toMatchObject({ phase: "resume", class: "incomplete" });
  });
});

// 整体验收 D4：沙箱被 podman kill 后，agent 的报错首行只有 exit 137，容器不在了那行在后面。
// Acceptance D4: after podman kill, the agent error's first line is only exit 137; the container-gone line comes later.
describe("classifyFailure: sandbox container gone", () => {
  const agentError = (line: string) => new Error(`claude-code exited with code 137:\n\n${line}\n`);
  it.each([
    "[sandpipe] the sandbox container is gone (stopped or removed outside this run), so the command was cut off",
    "[sandpipe] 沙箱容器已经不在了（被外部停掉或删掉），这次命令随之中断",
  ])("classifies %s as transient with that line as evidence", (line) => {
    const r = classifyFailure(agentError(line), { phase: "review" });
    expect(r).toEqual({ class: "transient", reason: "sandbox container gone", evidence: line });
  });
  it("reads the line from ctx.stderr too", () => {
    const line = "[sandpipe] the sandbox container is gone (stopped or removed outside this run), so the command was cut off";
    expect(classifyFailure(new Error("exit 137"), { phase: "gate", stderr: `x\n${line}` }).reason).toBe("sandbox container gone");
  });
  it("leaves an unrelated exit 137 as unknown", () => {
    expect(classifyFailure(new Error("claude-code exited with code 137:\n"), { phase: "review" }).class).toBe("unknown");
  });
});

// E4（#501）：Fargate Spot 回收了沙箱任务——环境问题不是代码问题；exec 断开时首行常是 TypeError: fetch failed，
// 判断必须排在 CODE 之前，否则会被误归 code 类。
// E4 (#501): the sandbox task was reclaimed by Fargate Spot — an environment problem, not a code one; the first line of
// a severed exec is usually TypeError: fetch failed, so the check must sit before CODE or it would misclassify as code.
describe("classifyFailure: Fargate Spot reclaim", () => {
  const zh = "[sandpipe] Fargate Spot 回收了沙箱任务（SpotInterruption）";
  const en = "[sandpipe] Fargate Spot reclaimed the sandbox task (SpotInterruption)";
  it.each([zh, en])("classifies %s as transient with that line as evidence, ahead of the TypeError first line", (line) => {
    const r = classifyFailure(new Error(`TypeError: fetch failed\n${line}`), { phase: "build" });
    expect(r).toEqual({ class: "transient", reason: REASON.spotReclaimed, evidence: line });
  });
  it("reads the line from ctx.stderr too", () => {
    expect(classifyFailure(new Error("TypeError: fetch failed"), { phase: "gate", stderr: `x\n${zh}` }).reason).toBe(REASON.spotReclaimed);
  });
  it("leaves a bare TypeError: fetch failed to the ordinary code/unknown paths", () => {
    expect(classifyFailure(new Error("TypeError: fetch failed"), { phase: "gate" }).reason).not.toBe(REASON.spotReclaimed);
  });
});

describe("classifyFailure: service container not running", () => {
  it("classifies the D5 tenant failure as transient", () => {
    const e = new Error("the tenant-creation step for postgres failed (finished tenants rolled back in reverse order): podman exec -i sandpipe-svc-092e02-postgres-59211 psql exited 125: Error: can only create exec sessions on running containers: container state improper");
    expect(classifyFailure(e, { phase: "gate" })).toMatchObject({ class: "transient", reason: "service container not running" });
  });
});

describe("同一条交付的同一种失败只记一次（#868 验收打回第 3 条）", () => {
  const ev = (over: Partial<FailureEvent> = {}): FailureEvent => ({ at: "2026-12-18T00:00:00.000Z", issue: "7", delivery: "d1", attempt: 1, phase: "implement", class: "code", reason: "boom", ...over });

  it("issue、交付、尝试、阶段、类别、原因都相同才算记过（at、durationMs 不看）", () => {
    const events = [ev()];
    expect(failureRecorded(events, ev({ at: "2026-12-18T00:10:00.000Z", durationMs: 600_000 }))).toBe(true);
    expect(failureRecorded(events, ev({ attempt: 2 }))).toBe(false);
    expect(failureRecorded(events, ev({ delivery: "d2" }))).toBe(false);
    expect(failureRecorded(events, ev({ phase: "review" }))).toBe(false);
    expect(failureRecorded(events, ev({ class: "transient" }))).toBe(false);
    expect(failureRecorded(events, ev({ reason: "other" }))).toBe(false);
    expect(failureRecorded(events, ev({ issue: "8" }))).toBe(false);
  });

  it("没有交付号就认不出是不是同一条交付：照记（返回 false）", () => {
    expect(failureRecorded([ev({ delivery: undefined })], ev({ delivery: undefined }))).toBe(false);
  });
});

// 门槛真失败的证据（#923）：门槛脚本把测试输出打在 stdout（runGate 用 sh -c … 2>&1，stderr 基本为空），
// 证据要取门槛输出里的第一条失败标记行，取不到再退回末尾几行；接线靠 failureEventFor 的显式覆盖。
// Evidence for a real gate failure (#923): a gate script prints test output on stdout (runGate runs sh -c … 2>&1,
// stderr is mostly empty), so the evidence takes the gate output's first failure-marker line, falling back to the
// last few lines; the wiring goes through failureEventFor's explicit overrides.
describe("gateFailureEvidence（#923 门槛真失败的证据）", () => {
  it("stderr 为空、stdout 有 FAIL 行时 evidence 就是那一行；failureEventFor 接线 class / reason 正确", () => {
    const stdout = "GATE_TIER: full\n$ pnpm vitest run\nFAIL  app/x.test.ts > user list renders\nAssertionError: expected 2 to be 3\nTest Files  1 failed (1)\nGATE_TIME: full gate took 12s";
    expect(gateFailureEvidence(stdout, "")).toBe("FAIL  app/x.test.ts > user list renders");
    const ev = failureEventFor(undefined, {
      issue: "923", phase: "gate", class: "code", reason: REASON.testFailure,
      evidence: gateFailureEvidence(stdout, ""), exitCode: 1,
    });
    expect(ev).toMatchObject({ phase: "gate", class: "code", reason: REASON.testFailure, exitCode: 1, evidence: "FAIL  app/x.test.ts > user list renders" });
  });

  it("取第一条标记行：GATE_TIER / GATE_TIME 行、$ 命令行不算，小写 error 不算", () => {
    const stdout = "$ pnpm vitest run --reporter=verbose\nsome error lowercased here\n$ pnpm lint\n✗ app/y.test.ts > login fails\n× app/z.test.ts > signup fails";
    expect(gateFailureEvidence(stdout)).toBe("✗ app/y.test.ts > login fails");
    const stdout2 = "GATE_TIER: full\n$ pnpm build\nError: Cannot find module './x'\nmore output";
    expect(gateFailureEvidence(stdout2)).toBe("Error: Cannot find module './x'");
  });

  it("$ 命令行、GATE_TIER 行本身含 Error: 也不算标记，证据是后面真的 FAIL 行", () => {
    const stdout = '$ pnpm test --grep "Error:"\nGATE_TIER: full (Error: retry tier)\nFAIL  app/x.test.ts > parses Error: payload\nmore output';
    expect(gateFailureEvidence(stdout)).toBe("FAIL  app/x.test.ts > parses Error: payload");
  });

  it("没有失败标记时退回末尾 5 行、不含 GATE_TIME 行，$ 命令行留在末尾", () => {
    const stdout = "early\nA\nB\nC\nD\nE\nF\nGATE_TIME: full gate took 2s\n";
    expect(gateFailureEvidence(stdout)).toBe("B\nC\nD\nE\nF");
    expect(gateFailureEvidence("$ pnpm vitest run\nA\nB\nC\nD\nGATE_TIME: full gate took 2s\n")).toBe("$ pnpm vitest run\nA\nB\nC\nD");
    expect(gateFailureEvidence("")).toBeUndefined();
  });

  it("超长行截到 500 字", () => {
    const line = `FAIL  app/x.test.ts > ${"x".repeat(600)}`;
    expect(gateFailureEvidence(line)!.length).toBe(500);
  });

  it("evidence 里登记过的敏感值换成 ***", () => {
    registerSecret("gate-hush-value");
    const ev = gateFailureEvidence("FAIL  app/x.test.ts > leaks gate-hush-value");
    expect(ev).not.toContain("gate-hush-value");
    expect(ev).toContain("***");
  });

  it("没有失败标记、退回末尾几行时，登记过的敏感值也换成 ***", () => {
    registerSecret("gate-tail-hush");
    const ev = gateFailureEvidence("early\nA\nB\nconnecting with token gate-tail-hush\nD\nGATE_TIME: full gate took 2s\n");
    expect(ev).toBeDefined();
    expect(ev).not.toContain("gate-tail-hush");
    expect(ev).toContain("***");
  });
});

describe("main.ts 接线（#1411）", () => {
  const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  /** 取一个顶层函数的源码：从签名那一行到列 0 的右花括号（函数体里的花括号都缩进）。 / One top-level function's source: from its signature line to the column-0 closing brace (braces in the body are indented). */
  const fn = (signature: string): string => {
    const start = src.indexOf(signature);
    if (start < 0) throw new Error(`main.ts 里找不到 ${signature} / not found in main.ts`);
    return src.slice(start, src.indexOf("\n}\n", start));
  };

  it("finishMerge 的留 PR 出口：withMergeEvents 给的 checks 经 leaveForHuman 交给 recordIssueFailure、再进 failureEventFor；接线的调用形状不变", () => {
    const leave = fn("function leaveForHuman(issue: Issue, pr: string, reason: string, event:");
    expect(leave).toMatch(/event: \{ phase: string; class\?: FailureClass; reason\?: string; checks\?: string\[\] \} \| null/);
    expect(leave).toMatch(/if \(event !== null\) recordIssueFailure\(reason, \{[^}]*\bchecks: event\.checks \}\);/);
    const record = fn("function recordIssueFailure(");
    expect(record).toContain("checks?: string[];");
    expect(record).toMatch(/failureEventFor\(e, \{[^}]*\bchecks: ctx\.checks,?\s*\}\);/);
    // main.ts 有顶层副作用、不能 import：接线靠源码盯——mergeDeps 的 forge 交给 withMergeEvents，leave 经 closed.leave 接到 leaveForHuman
    // main.ts has top-level side effects and can't be imported: the wiring is watched through its source — mergeDeps's forge goes to withMergeEvents, leave reaches leaveForHuman through closed.leave
    expect(src).toMatch(/withMergeEvents\(mergeDeps\(issue, pr, host\), closed\.leave\(\(reason, event\) => leaveForHuman\(issue, pr, reason, event, /);
  });

  // rebase 补救路径（#1413）：这条路径自己建 mergeDeps，捕获不到 finishMerge 包过的 forge，所以在这里另包一层（每次进函数新建一份记录，
  // untilAfterLimit 重跑也一样）；merge-flow.ts 不改（ADR 0003），checks 只附在 rebaseAndMerge 的返回值上。
  // The rebase rescue path (#1413): it builds its own mergeDeps and can't capture the forge finishMerge wrapped, so it wraps here instead (a fresh
  // record per call, untilAfterLimit reruns included); merge-flow.ts is untouched (ADR 0003), checks ride only on rebaseAndMerge's return value.
  it("rebaseAndMerge：mergeDeps 的 forge 经 recordFailedChecks 包一层再交给 mergeAfterPush；没合并且没被挡下、最近一轮有失败检查时返回值才附 checks", () => {
    const rebase = fn("async function rebaseAndMerge(");
    expect(rebase).toMatch(/^async function rebaseAndMerge\([^)]*\): Promise<MergeResult & \{ checks\?: string\[\] \}>/);
    expect(rebase).toMatch(/const rec = recordFailedChecks\(deps\.forge\);\n\s*const r = await mergeAfterPush\(issue\.id, pr, \{ \.\.\.deps, forge: rec\.forge \}\);\n\s*if \(!r\.ok && !r\.held && rec\.failed\(\)\.length > 0\) return \{ \.\.\.r, checks: rec\.failed\(\) \};\n\s*return r;/);
    // mergeAfterPush 只调这一次：merge 为 false 的那条（留给人审前的 rebase）在前面就返回了，到不了等检查。 / mergeAfterPush is called
    // exactly once: the merge=false variant (the rebase before leaving for review) returns earlier and never waits for checks.
    expect(rebase.match(/mergeAfterPush\(/g)).toHaveLength(1);
    expect(rebase.indexOf('if (!merge) {')).toBeLessThan(rebase.indexOf("mergeAfterPush("));
  });

  it("rebase 阶段的事件：finishMerge 的 rebase 闭包带 checks: rr.checks（merge 阶段照旧跳过）；rebaseIfConflicting 那条不带", () => {
    const finish = fn("async function finishMerge(");
    expect(finish).toMatch(/recordIssueFailure\(rr\.reason, \{ issue: issue\.id, phase: "rebase", class: mergeFailureClass\(rr\), notify: "leftForHuman", checks: rr\.checks \}\);\n\s*rebaseEvent = true;/);
    expect(finish.match(/phase: "rebase", class: mergeFailureClass/g)).toHaveLength(1);
    // rebaseIfConflicting 走 merge=false，到不了 mergeAfterPush：事件照旧不带 checks。 / rebaseIfConflicting runs with merge=false and
    // never reaches mergeAfterPush: its event carries no checks, as before.
    const conflicting = fn("async function rebaseIfConflicting(");
    expect(conflicting).toMatch(/recordIssueFailure\(r\.reason, \{ issue: issue\.id, phase: "rebase", class: mergeFailureClass\(r\), notify: "leftForHuman" \}\);/);
    expect(conflicting).not.toMatch(/\bchecks\b|recordFailedChecks/);
  });
});
