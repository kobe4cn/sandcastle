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
import { appendEvent, classText, classifyFailure, deliveryAgeMs, EVENTS_FILE, EXTERNAL_QUOTA, EXTERNAL_QUOTA_REASON, failureEventFor, type FailureClass, type FailureEvent, gateFailureEvidence, landLeaveEvent, MAX_BYTES, mergeFailureClass, readEvents, REASON, failureRecorded, reasonText, withMergeEvents } from "../src/events.ts";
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
    const base = { leaveForHuman: (_: string) => {}, mainBrokenHold: () => holdResult, other: 1 };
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
    const base = { leaveForHuman: (_: string) => {}, mainBrokenHold: () => undefined, humanMergeHold: () => humanResult };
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
