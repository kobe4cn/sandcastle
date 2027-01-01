// merge-flow：合并收尾的编排（等检查、分支保护、rebase 补救、空位与锁的时序），依赖全部用假的。
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { classifyFailure, EXTERNAL_QUOTA_REASON } from "../src/events.ts";
import type { ForgePr, PrCheck } from "../src/forge.ts";
import { messages } from "../src/i18n.ts";
import type { ChecksWait, ChecksWaitOptions } from "../src/merge-checks.ts";
import { pendingRequired } from "../src/merge-checks.ts";
import { prHumanMergeHold, waitForChecks } from "../src/merge-checks.ts";
import { type HumanMergeHold, type MergeFlowDeps, humanMergeGate, humanMergeGateAsHost, mainBrokenBlocker, mergeAfterPush, mergeWhenReady, pushAfterRebaseMark, resetMergeFlowWarnings, sendBackHold, sendBacksAsHost, waitChecksOffSlot } from "../src/merge-flow.ts";
import { isForgeQuota, untilForgeQuota } from "../src/schedule-quota.ts";
import { setTermLanguage } from "../src/term.ts";
import type { Author } from "../src/trust.ts";

const M = messages("zh");
const BASE = "origin/main";
const PROTECTED = "GraphQL: Base branch policy prohibits the merge";
/** 检查前发现 PR 和 main 冲突时留给人的冲突说明。 */
const PR_CONFLICT = `PR #42 和 ${BASE} 有冲突`;
const CONFLICT = "Pull request is not mergeable: the merge commit cannot be cleanly created";

const ci: PrCheck = { name: "ci", state: "fail", link: "https://ci/1" };
const lint: PrCheck = { name: "lint", state: "pending" };
/** Actions 额度 / 付款问题写进 annotation 的原文（classifyFailure 的 EXTERNAL_QUOTA 命中它）。 / The verbatim annotation text of an Actions quota / payment problem (classifyFailure's EXTERNAL_QUOTA matches it). */
const QUOTA_NOTE = "The job was not started because recent account payments have failed or your spending limit needs to be increased";
const quotaCheck: PrCheck = { name: "build", state: "fail", link: "https://ci/9", description: QUOTA_NOTE };
const quotaList = `- build（https://ci/9）：${QUOTA_NOTE}`;
/** gh pr merge 撞 forge（GitHub API）限流时的 stderr 原文（EXTERNAL_QUOTA 命中它）。 / The verbatim stderr of a gh pr merge blocked by a forge (GitHub API) rate limit (EXTERNAL_QUOTA matches it). */
const RATE_LIMIT = "gh: API rate limit exceeded for 172.17.0.1 (limit 5000/hr).";

/** gh 报错的样子：attempt 取 stderr 作为 out。 */
const ghError = (stderr: string) => Object.assign(new Error("gh failed"), { stderr });

type Opts = {
  checks?: "none" | "required" | "all";
  noPrChecks?: boolean;
  wait?: ChecksWait | Error;
  merges?: (true | string)[];
  /** 合并前查 main-broken 议题的假实现（main.ts 里是 forge.listOpenIssues），不给就不配 mainBrokenHold。 */
  hold?: MergeFlowDeps["mainBrokenHold"];
  /** 合并前重读议题标签的假实现（main.ts 里是 forge.listOpenIssues([LABEL.humanMerge])），不给就不配 humanMergeHold。 */
  humanMerge?: MergeFlowDeps["humanMergeHold"];
};

/** 假依赖：所有调用按顺序记进 events。mergePr 按 merges 队列回放：true 成功，字符串当作 gh 报错抛出。 */
function fakeDeps(o: Opts = {}) {
  const events: string[] = [];
  const merges = [...(o.merges ?? [true])];
  const left: string[] = [];
  const comments: string[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const ciWaiting = new Set<string>();
  const forge: MergeFlowDeps["forge"] = {
    mergePr(pr, method) {
      events.push(`mergePr ${pr} ${method}`);
      const r = merges.length > 1 ? merges.shift()! : merges[0];
      if (r !== true) throw ghError(r);
    },
    commentPr(pr, body) {
      events.push(`commentPr ${pr}`);
      comments.push(body);
    },
  };
  if (!o.noPrChecks) forge.prChecks = () => [];
  const d: MergeFlowDeps = {
    forge,
    mergeMethod: "squash",
    mergeRequires: { checks: o.checks ?? "all", timeoutMinutes: 30 },
    M,
    baseRef: BASE,
    host: {
      release: () => void events.push("release"),
      reacquire: async () => void events.push("reacquire"),
    },
    ciWaiting: {
      add: (id: string) => (events.push(`ciWaiting.add ${id}`), ciWaiting.add(id)),
      delete: (id: string) => (events.push(`ciWaiting.delete ${id}`), ciWaiting.delete(id)),
    } as Set<string>,
    signalSlotFreed: () => void events.push("signalSlotFreed"),
    leaveForHuman: (reason) => {
      events.push("leaveForHuman");
      left.push(reason);
    },
    waitForChecks: async () => {
      events.push("wait");
      if (o.wait instanceof Error) throw o.wait;
      return o.wait ?? { ok: true };
    },
    sleep: async (ms) => void events.push(`sleep ${ms}`),
    log: (m) => void logs.push(m),
    warn: (m) => void warns.push(m),
  };
  if (o.hold) d.mainBrokenHold = o.hold;
  if (o.humanMerge) d.humanMergeHold = o.humanMerge;
  return { d, events, left, comments, logs, warns };
}

beforeEach(() => {
  setTermLanguage("zh", {});
  resetMergeFlowWarnings();
});

const ok = { ok: true } as const;
/** waitChecksOffSlot 的事件顺序。 */
const order = ["ciWaiting.add 7", "signalSlotFreed", "release", "wait", "ciWaiting.delete 7", "reacquire"];
const failList = "- ci（https://ci/1）";
const timeoutList = "- lint";
/** 假 mainBrokenHold / humanMergeHold 一次的返回值。 / One return value of the fake mainBrokenHold / humanMergeHold. */
type Broken = ReturnType<NonNullable<MergeFlowDeps["mainBrokenHold"]>>;

/**
 * 合并路径撞 forge 限流时应该抛错（#871）交给 untilForgeQuota 等待：断言确实抛了（resolve 即失败）、
 * 错误被 isForgeQuota 认得（带 stderr）、stderr 是 gh 报错原文。
 * A merge path hitting a forge rate limit must throw (#871) for untilForgeQuota to wait: asserts it really threw
 * (resolving fails), that isForgeQuota recognizes the error (stderr set), and that stderr carries gh's verbatim error.
 */
const quotaThrow = async (p: Promise<unknown>): Promise<void> => {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(Error);
  expect(isForgeQuota(err)).toBe(true);
  expect((err as { stderr?: unknown }).stderr).toBe(RATE_LIMIT);
};

describe("mainBrokenBlocker", () => {
  const issue = (number: number, body: string) => ({ number, body });

  it("没有开着的 main-broken 议题 → 不挡", () => {
    expect(mainBrokenBlocker([], "7")).toBeUndefined();
  });

  it("有开着的 main-broken 议题 → 挡，返回第一个的议题号", () => {
    expect(mainBrokenBlocker([issue(31, "")], "7")).toBe(31);
    expect(mainBrokenBlocker([issue(31, ""), issue(35, "")], "7")).toBe(31);
  });

  it("本议题就是 main-broken 议题 → 不挡", () => {
    expect(mainBrokenBlocker([issue(31, "")], "31")).toBeUndefined();
  });

  it("本议题在某个 main-broken 议题的 Split into 列表项里 → 不挡", () => {
    expect(mainBrokenBlocker([issue(31, "## Split into\n\n- [ ] #32\n- #33")], "33")).toBeUndefined();
  });

  it("两个 main-broken 议题互不挡（免得死锁），别的议题被第一个挡", () => {
    const open = [issue(31, ""), issue(35, "## Split into\n\n- #36")];
    expect(mainBrokenBlocker(open, "31")).toBeUndefined();
    expect(mainBrokenBlocker(open, "35")).toBeUndefined();
    expect(mainBrokenBlocker(open, "36")).toBeUndefined();
    expect(mainBrokenBlocker(open, "7")).toBe(31);
  });

  it("Split into 列表项之外的议题号不算子议题，照挡", () => {
    expect(mainBrokenBlocker([issue(31, "## Split into\n\n- #32\n\n说明：另见 #40")], "40")).toBe(31);
  });
});

// sendBackHold 和 humanMergeGate 共用的打回信号夹具：alice 可信、bob 不可信，prView 默认最新提交在 12-01，
// 12-02 的信号算新的、11-30 的算旧的。
// Send-back fixtures shared by sendBackHold and humanMergeGate: alice is trusted, bob isn't; prView's latest commit
// defaults to 12-01, so a 12-02 signal counts as fresh and an 11-30 one as stale.
const alice: Author = { login: "alice", bot: false };
const bob: Author = { login: "bob", bot: false };
const trusted = (a: Author) => a.login === "alice";
const prView = (over: Partial<ForgePr> = {}): ForgePr => ({
  id: "42",
  open: true,
  branch: "sandcastle/issue-7",
  fromFork: false,
  reviews: [],
  comments: [],
  lastCommitAt: "2026-12-01T00:00:00Z",
  ...over,
});
// 宿主机身份（main.ts 里是 forge.viewerLogin()）和 rebase-from 标记正文（#914，main.ts 的 markRebaseFrom 发）。
// The host identity (forge.viewerLogin() in main.ts) and the rebase-from marker body (#914, posted by markRebaseFrom).
const host: Author = { login: "host", bot: false };
const MARK = (last: string) => `<!-- sandcastle:rebase-from last=${last} -->\nSandcastle 准备 rebase 并 force-push 这个分支。`;
// rebase 补救后的 PR：lastCommitAt 已是 force-push 后 rebase 提交的时间，PR 上有宿主机 push 前发的标记和等
// CI 期间发的打回——只有带上 hostLogins 才挡得住，共享给 humanMergeGateAsHost / sendBacksAsHost。
// A PR after a rebase rescue: lastCommitAt sits on the rebased commit, the PR carries the host's pre-push marker and
// a send-back left while CI ran — only held with hostLogins; shared by humanMergeGateAsHost / sendBacksAsHost.
const markedPr = (): ForgePr => prView({
  lastCommitAt: "2026-12-02T00:00:00Z",
  comments: [
    { body: MARK("2026-12-01T00:00:00Z"), author: host, at: "2026-12-02T00:05:00Z" },
    { body: "/sandcastle 打回：等 CI 期间发的", author: alice, at: "2026-12-01T12:00:00Z" },
  ],
});

describe("sendBackHold", () => {
  it("可信作者晚于分支最新提交的 /sandcastle 评论 → 挡，带作者 login（AC2）", () => {
    const p = prView({ comments: [{ body: "/sandcastle 打回：文案要改", author: alice, at: "2026-12-02T00:00:00Z" }] });
    expect(sendBackHold(p, "/sandcastle", trusted)).toEqual({ sendBack: "alice" });
  });

  it("可信作者的 Request changes review 也算打回信号 → 挡（AC2）", () => {
    const p = prView({ reviews: [{ changesRequested: true, body: "", at: "2026-12-02T00:00:00Z", author: alice }] });
    expect(sendBackHold(p, "/sandcastle", trusted)).toEqual({ sendBack: "alice" });
  });

  it("不可信作者的 /sandcastle → 不挡（AC2）", () => {
    const p = prView({ comments: [{ body: "/sandcastle 恶意打回", author: bob, at: "2026-12-02T00:00:00Z" }] });
    expect(sendBackHold(p, "/sandcastle", trusted)).toBeUndefined();
  });

  it("早于分支最新提交的旧信号 → 不挡（AC2）", () => {
    const p = prView({ comments: [{ body: "/sandcastle 旧意见", author: alice, at: "2026-11-30T00:00:00Z" }] });
    expect(sendBackHold(p, "/sandcastle", trusted)).toBeUndefined();
  });

  it("pr 为 null（viewPr 没读到 PR）→ sendBackError，fail-closed（AC2）", () => {
    expect(sendBackHold(null, "/sandcastle", trusted)).toEqual({ sendBackError: expect.any(String) });
  });

  it("trusted 抛错（查作者权限失败）→ sendBackError 带原文，fail-closed（AC2）", () => {
    const p = prView({ comments: [{ body: "/sandcastle 打回", author: alice, at: "2026-12-02T00:00:00Z" }] });
    expect(sendBackHold(p, "/sandcastle", () => { throw ghError("gh: 403"); })).toEqual({ sendBackError: "gh: 403" });
  });

  // force-push 后 lastCommitAt 变成 rebase 提交的时间，push 前发的打回要靠宿主机发的 rebase-from 标记才算新（#914）。
  // After a force-push lastCommitAt becomes the rebased commit's time; a pre-push send-back only counts as fresh via
  // the rebase-from marker the host posts (#914).
  it("force-push 前可信作者的打回 + 宿主机的 rebase-from 标记 → 挡（AC1）", () => {
    const p = prView({
      lastCommitAt: "2026-12-02T00:00:00Z", // force-push 后 rebase 提交的时间
      comments: [
        { body: MARK("2026-12-01T00:00:00Z"), author: host, at: "2026-12-02T00:05:00Z" },
        { body: "/sandcastle 打回：等 CI 期间发的", author: alice, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(sendBackHold(p, "/sandcastle", trusted, ["host"])).toEqual({ sendBack: "alice" });
  });

  it("不可信作者的打回加了标记也不挡，可信过滤照旧（AC2）", () => {
    const p = prView({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [
        { body: MARK("2026-12-01T00:00:00Z"), author: host, at: "2026-12-02T00:05:00Z" },
        { body: "/sandcastle 恶意打回", author: bob, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(sendBackHold(p, "/sandcastle", trusted, ["host"])).toBeUndefined();
  });

  it("早于标记 last 的旧信号不挡（AC2）", () => {
    const p = prView({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [
        { body: MARK("2026-12-01T00:00:00Z"), author: host, at: "2026-12-02T00:05:00Z" },
        { body: "/sandcastle 旧意见", author: alice, at: "2026-11-30T00:00:00Z" },
      ],
    });
    expect(sendBackHold(p, "/sandcastle", trusted, ["host"])).toBeUndefined();
  });

  it("没有标记时 force-push 前的打回照旧不算新（#913 的口径不变）", () => {
    const p = prView({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [{ body: "/sandcastle 打回：等 CI 期间发的", author: alice, at: "2026-12-01T12:00:00Z" }],
    });
    expect(sendBackHold(p, "/sandcastle", trusted, ["host"])).toBeUndefined();
  });
});

describe("humanMergeGate", () => {
  const HM = "sandcastle:human-merge";
  /** 组一个闸门：读取都是假的，给 Error 就抛；noPrLabels 表示 forge 没实现 prLabels；pr 缺省时 viewPr 返回 null。 */
  const gate = (o: { issues?: { number: number }[] | Error; prLabels?: string[] | Error; noPrLabels?: boolean; pr?: ForgePr | null; hostLogins?: string[] } = {}) =>
    humanMergeGate({
      issueId: "7",
      label: HM,
      listIssues: () => {
        if (o.issues instanceof Error) throw o.issues;
        return o.issues ?? [];
      },
      prLabels: o.noPrLabels
        ? undefined
        : () => {
            if (o.prLabels instanceof Error) throw o.prLabels;
            return o.prLabels ?? [];
          },
      viewPr: () => o.pr ?? null,
      command: "/sandcastle",
      trusted,
      hostLogins: o.hostLogins,
    });

  it("议题带 human-merge → 留，返回议题的 label（AC1）", () => {
    expect(gate({ issues: [{ number: 7 }] })()).toEqual({ label: HM });
  });

  it("议题上没有、PR 上有 → 留，on: \"pr\"（AC1）", () => {
    expect(gate({ prLabels: [HM] })()).toEqual({ label: HM, on: "pr" });
  });

  it("议题标签读不到 → error，fail-closed（AC1）", () => {
    expect(gate({ issues: ghError("gh: 500") })()).toEqual({ error: "gh: 500" });
  });

  it("PR 标签读不到 → error 带 on: \"pr\"，fail-closed（AC1）", () => {
    expect(gate({ prLabels: ghError("gh: 500") })()).toEqual({ error: "gh: 500", on: "pr" });
  });

  it("议题标签优先于 PR 标签：议题命中时不再读 PR（PR 标签读取抛错也不影响）", () => {
    expect(gate({ issues: [{ number: 7 }], prLabels: ghError("gh: 500") })()).toEqual({ label: HM });
  });

  it("forge 没实现 prLabels → 跳过 PR 标签检查，打回信号照查（代拍板）", () => {
    expect(gate({ noPrLabels: true, pr: prView() })()).toBeUndefined();
    const p = prView({ comments: [{ body: "/sandcastle 打回", author: alice, at: "2026-12-02T00:00:00Z" }] });
    expect(gate({ noPrLabels: true, pr: p })()).toEqual({ sendBack: "alice" });
  });

  it("PR 上有可信作者的新 /sandcastle 打回 → 留，sendBack 带 login（AC2）", () => {
    const p = prView({ comments: [{ body: "/sandcastle 打回：文案要改", author: alice, at: "2026-12-02T00:00:00Z" }] });
    expect(gate({ pr: p })()).toEqual({ sendBack: "alice" });
  });

  it("viewPr 返回 null → sendBackError，fail-closed（AC2）", () => {
    expect(gate({ pr: null })()).toEqual({ sendBackError: expect.any(String) });
  });

  it("议题、PR 都没标签，PR 也没有打回信号 → undefined，放行", () => {
    expect(gate({ prLabels: [], pr: prView() })()).toBeUndefined();
  });

  it("hostLogins 透传给 sendBackHold：标记让 force-push 前的打回挡住，不传时照旧（AC1）", () => {
    const p = prView({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [
        { body: MARK("2026-12-01T00:00:00Z"), author: host, at: "2026-12-02T00:05:00Z" },
        { body: "/sandcastle 打回：等 CI 期间发的", author: alice, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(gate({ pr: p, hostLogins: ["host"] })()).toEqual({ sendBack: "alice" });
    expect(gate({ pr: p })()).toBeUndefined();
  });

  it("闸门接进 mergeWhenReady：PR 带 human-merge（议题上没有）时文案写「PR 上有」（AC1）", async () => {
    const f = fakeDeps();
    f.d.humanMergeHold = gate({ prLabels: [HM] });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonHumanMergePr(HM)]);
    expect(f.left[0]).toContain("PR 上有");
    expect(f.logs).toContain("  ◐ #7 PR 上有 sandcastle:human-merge 标签，留 PR #42");
  });
});

// PR 验收（#662）的 human-merge 闸门接进 mergeWhenReady：prHumanMergeHold 的返回值形状和 humanMergeGate 一致，
// holdOf 的文案按 on 区分议题侧 / PR 侧——PR 带标签（关联议题没有）时原因写「PR 上有」，不合并、不发 mergePr。
// Wiring PR acceptance's (#662) human-merge gate into mergeWhenReady: prHumanMergeHold's return shape matches
// humanMergeGate's, and holdOf's copy tells the ticket side and the PR side apart by on — with the label on the PR
// (none on the linked tickets) the reason says "the PR carries it", no merge, no mergePr.
describe("prHumanMergeHold 接进 mergeWhenReady（#662）", () => {
  it("PR 带 human-merge（关联议题没有）时文案写「PR 上有」，不合并（AC2）", async () => {
    const f = fakeDeps();
    f.d.humanMergeHold = prHumanMergeHold({
      label: "sandcastle:human-merge",
      closingIssues: ["42"],
      openWithLabel: () => [],
      issueState: () => "open",
      prLabels: () => ["sandcastle:human-merge"],
      m: M,
    });
    const r = await mergeWhenReady(
      { issueId: "pr-9", pr: "9", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 9 squash");
    expect(f.left).toEqual([M.reasonHumanMergePr("sandcastle:human-merge")]);
    expect(f.logs).toContain("  ◐ #pr-9 PR 上有 sandcastle:human-merge 标签，留 PR #9");
  });

  it("关联议题已关闭时留给人，原因包在 reasonHumanMergeUnknown 里（fail-closed，decided 第 3 条）", async () => {
    const f = fakeDeps();
    f.d.humanMergeHold = prHumanMergeHold({
      label: "sandcastle:human-merge",
      closingIssues: ["42"],
      openWithLabel: () => [],
      issueState: () => "closed",
      prLabels: () => [],
      m: M,
    });
    const r = await mergeWhenReady(
      { issueId: "pr-9", pr: "9", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.left).toEqual([M.reasonHumanMergeUnknown(M.reasonPrLinkedClosed(42))]);
    expect(f.events).not.toContain("mergePr 9 squash");
  });
});

// main.ts 的两处 hostLogins 接线（#914 评审抽出成 merge-flow.ts 的依赖注入函数）：闸门、打回流程的身份读取
// 和 fail-closed 判定在这里锁住，去掉 hostLogins 或身份读不出时放行都会打红。
// main.ts's two hostLogins wirings (#914 review, extracted into merge-flow.ts's DI functions): the gate's and the
// send-back flow's identity reads and fail-closed decisions are locked here — dropping hostLogins or waving things
// through on an unreadable identity both go red.
describe("humanMergeGateAsHost", () => {
  const gateInput = (o: { pr?: ForgePr | null; issues?: { number: number }[] } = {}) => ({
    issueId: "7",
    label: "sandcastle:human-merge",
    listIssues: () => o.issues ?? [],
    prLabels: () => [] as string[],
    viewPr: () => o.pr ?? null,
    command: "/sandcastle",
    trusted,
  });

  it("身份读得出：闸门带 hostLogins，rebase-from 标记让 force-push 前的打回挡住（AC1）", () => {
    expect(humanMergeGateAsHost(gateInput({ pr: markedPr() }), { viewerLogin: () => "host" })()).toEqual({ sendBack: "alice" });
  });

  it("身份读不出：整个闸门按读失败返回 sendBackError（fail-closed），不退回看不到标记的旧口径（AC2）", () => {
    // 同一个 PR 在不带 hostLogins 的旧口径下会被放行（标记看不见、打回成了旧信号），所以这条锁住读失败不放行。
    // The same PR would pass under the old rule without hostLogins (the marker is invisible, the send-back looks
    // stale), so this locks that a read failure never passes.
    expect(humanMergeGateAsHost(gateInput({ pr: markedPr() }), { viewerLogin: () => { throw ghError("gh: 403"); } })()).toEqual({ sendBackError: "gh: 403" });
  });

  it("身份读不出时标签检查一并跳过：议题带 human-merge 也只返回 sendBackError，宁可多留一轮", () => {
    const hold = humanMergeGateAsHost(gateInput({ issues: [{ number: 7 }] }), { viewerLogin: () => { throw ghError("gh: 403"); } });
    expect(hold()).toEqual({ sendBackError: "gh: 403" });
  });
});

describe("sendBacksAsHost", () => {
  it("身份读得出：fresh 按宿主机身份认 rebase-from 标记，push 前的打回也算新（AC2）", () => {
    const back = sendBacksAsHost({ viewerLogin: () => "host" });
    expect(back.ok).toBe(true);
    if (back.ok) expect(back.fresh(markedPr(), "/sandcastle")).toEqual([{ author: alice, at: "2026-12-01T12:00:00Z" }]);
  });

  it("身份读不出：返回 ok: false 让调用方整轮跳过打回检查（fail-closed），不按旧口径回流（AC2）", () => {
    expect(sendBacksAsHost({ viewerLogin: () => { throw ghError("gh: 403"); } })).toEqual({ ok: false, error: "gh: 403" });
  });
});

describe("pushAfterRebaseMark", () => {
  /** 组 push 依赖：events 按顺序记 commentPr / push，bodies 收标记正文；pr 缺省给带 lastCommitAt 的 PR，viewErr / commentErr 给了就抛。 */
  const markDeps = (o: { pr?: ForgePr | null; viewErr?: string; commentErr?: string; pushErr?: string } = {}) => {
    const events: string[] = [];
    const bodies: string[] = [];
    return {
      events,
      bodies,
      deps: {
        viewPr: () => {
          if (o.viewErr) throw ghError(o.viewErr);
          return o.pr === undefined ? prView() : o.pr;
        },
        commentPr: (id: string, body: string) => {
          if (o.commentErr) throw ghError(o.commentErr);
          events.push(`commentPr ${id}`);
          bodies.push(body);
        },
        push: async () => {
          if (o.pushErr) throw ghError(o.pushErr);
          events.push("push");
        },
        M,
      },
    };
  };

  it("push 前以宿主机身份发标记：正文以 rebase-from 前缀开头、last 是 push 前的 lastCommitAt 原值（AC1）", async () => {
    const { deps, events, bodies } = markDeps({ pr: prView({ lastCommitAt: "2026-12-01T00:00:00Z" }) });
    expect(await pushAfterRebaseMark(deps, "42")).toEqual({ ok: true });
    expect(events).toEqual(["commentPr 42", "push"]);
    expect(bodies[0]).toBe(M.rebaseFromMarker("2026-12-01T00:00:00Z"));
    expect(bodies[0]?.startsWith("<!-- sandcastle:rebase-from last=2026-12-01T00:00:00Z -->")).toBe(true);
  });

  it("标记发不出去（commentPr 抛错）→ 返回失败原因、不 push（fail-closed，AC1）", async () => {
    const { deps, events } = markDeps({ commentErr: "gh: 500" });
    expect(await pushAfterRebaseMark(deps, "42")).toEqual({ ok: false, reason: M.reasonRebaseMarkFailed("gh: 500") });
    expect(events).not.toContain("push");
  });

  it("viewPr 抛错 → 不发标记、不 push，返回失败原因带原文", async () => {
    const { deps, events, bodies } = markDeps({ viewErr: "gh: 500" });
    expect(await pushAfterRebaseMark(deps, "42")).toEqual({ ok: false, reason: M.reasonRebaseMarkFailed("gh: 500") });
    expect(events).toEqual([]);
    expect(bodies).toEqual([]);
  });

  it("viewPr 返回 null（没读到 PR）→ 不发标记、不 push，返回失败原因", async () => {
    const { deps, events } = markDeps({ pr: null });
    const r = await pushAfterRebaseMark(deps, "42");
    expect(r.ok).toBe(false);
    expect(events).toEqual([]);
  });

  it("lastCommitAt 为空（分支上没有提交）→ 不发标记、不 push：last 不是 ISO，标记等于没发", async () => {
    const { deps, events } = markDeps({ pr: prView({ lastCommitAt: "" }) });
    const r = await pushAfterRebaseMark(deps, "42");
    expect(r.ok).toBe(false);
    expect(events).toEqual([]);
  });

  it("push 抛错原样上抛，吞掉会漏掉 lease 过期的失败", async () => {
    const { deps } = markDeps({ pushErr: "stale lease" });
    await expect(pushAfterRebaseMark(deps, "42")).rejects.toMatchObject({ stderr: "stale lease" });
  });
});

describe("mergeWhenReady", () => {
  it.each<{
    name: string;
    opts: Opts;
    chainOk?: boolean;
    rebase?: { ok: true } | { ok: false; reason: string };
    result: "merged" | "left";
    merged: boolean;
    rebased: boolean;
    reason?: string;
  }>([
    { name: "检查通过 → 合并", opts: {}, result: "merged", merged: true, rebased: false },
    { name: "检查失败 → 留 PR，原因含检查名和链接", opts: { wait: { ok: false, why: "fail", checks: [ci] } }, result: "left", merged: false, rebased: false, reason: M.reasonChecksFailed(failList) },
    { name: "检查因 CI 额度没跑成 → 留 PR，文案写明外部额度和下一步", opts: { wait: { ok: false, why: "fail", checks: [quotaCheck] } }, result: "left", merged: false, rebased: false, reason: M.reasonChecksQuota(quotaList) },
    { name: "检查超时 → 留 PR", opts: { wait: { ok: false, why: "timeout", checks: [lint] } }, result: "left", merged: false, rebased: false, reason: M.reasonChecksTimeout(timeoutList, 30) },
    { name: "checks: none → 直接合并", opts: { checks: "none", wait: { ok: false, why: "fail", checks: [ci] } }, result: "merged", merged: true, rebased: false },
    { name: "forge 没有 prChecks → 直接合并", opts: { noPrChecks: true, wait: { ok: false, why: "fail", checks: [ci] } }, result: "merged", merged: true, rebased: false },
    { name: "PR 上没有检查 → 直接合并", opts: { wait: ok }, result: "merged", merged: true, rebased: false },
    { name: "分支保护 → 留 PR，不 rebase", opts: { merges: [PROTECTED] }, result: "left", merged: true, rebased: false, reason: M.reasonBranchProtection(PROTECTED) },
    { name: "其他合并失败 → rebase 成功算合并", opts: { merges: [CONFLICT] }, rebase: ok, result: "merged", merged: true, rebased: true },
    { name: "其他合并失败 → rebase 失败留 PR", opts: { merges: [CONFLICT] }, rebase: { ok: false, reason: "门槛没过" }, result: "left", merged: true, rebased: true, reason: M.reasonMergeFailed(CONFLICT, "门槛没过") },
    { name: "一致性检查没过 → 不等检查，rebase 成功算合并", opts: {}, chainOk: false, rebase: ok, result: "merged", merged: false, rebased: true },
    { name: "一致性检查没过 → rebase 失败留 PR", opts: {}, chainOk: false, rebase: { ok: false, reason: "还是坏的" }, result: "left", merged: false, rebased: true, reason: M.reasonMergeFailed("迁移链断了。", "还是坏的") },
    { name: "PR 和 main 冲突 → 不试合并，rebase 成功算合并", opts: { wait: { ok: false, why: "conflict" } }, rebase: ok, result: "merged", merged: false, rebased: true },
    { name: "PR 和 main 冲突 → rebase 失败留 PR", opts: { wait: { ok: false, why: "conflict" } }, rebase: { ok: false, reason: "还是冲突" }, result: "left", merged: false, rebased: true, reason: M.reasonMergeFailed(PR_CONFLICT, "还是冲突") },
  ])("$name", async ({ opts, chainOk = true, rebase, result, merged, rebased, reason }) => {
    const f = fakeDeps(opts);
    let rebaseCalls = 0;
    const r = await mergeWhenReady(
      {
        issueId: "7",
        pr: "42",
        chainOk,
        brokenOut: "迁移链断了。",
        rebase: async () => {
          rebaseCalls++;
          return rebase ?? { ok: false, reason: "不该调" };
        },
      },
      f.d,
    );
    expect(r).toBe(result);
    expect(f.events.includes("mergePr 42 squash")).toBe(merged);
    expect(rebaseCalls).toBe(rebased ? 1 : 0);
    expect(f.left).toEqual(reason === undefined ? [] : [reason]);
    if (!chainOk) expect(f.events).not.toContain("wait");
  });

  // #1232 验收 1：锁住现有行为——CI 失败 / 超时 → 留 PR 给人（leaveForHuman），不重推、不走 rebase 补救、不合并。
  // 修复循环不存在（见 #1240）；这两条把「没有循环」也锁住：rebase 回调、mergePr、PR 评论都不得出现。
  // #1232 acceptance 1: locks the existing behaviour — CI failure / timeout leaves the PR for a human (leaveForHuman),
  // no re-push, no rebase recovery, no merge. The fix loop doesn't exist (#1240); these two also lock its absence:
  // the rebase callback, mergePr and PR comments must not appear.
  it.each<{ name: string; opts: Opts; reason: string }>([
    { name: "CI 失败不重推：不调 rebase、不 mergePr、不在 PR 上评论，leaveForHuman 一次", opts: { wait: { ok: false, why: "fail", checks: [ci] } }, reason: M.reasonChecksFailed(failList) },
    { name: "CI 超时不重推：不调 rebase、不 mergePr、不在 PR 上评论，leaveForHuman 一次", opts: { wait: { ok: false, why: "timeout", checks: [lint] } }, reason: M.reasonChecksTimeout(timeoutList, 30) },
  ])("$name", async ({ opts, reason }) => {
    const f = fakeDeps(opts);
    let rebaseCalls = 0;
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { rebaseCalls++; return { ok: true }; } },
      f.d,
    );
    expect(r).toBe("left");
    expect(rebaseCalls).toBe(0);
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("commentPr"))).toEqual([]);
    expect(f.left).toEqual([reason]);
    // leaveForHuman 就是「留 PR」这一步本身，所以事件比成功路径多出这一条；除此之外一个不多。
    // leaveForHuman is the "leave the PR" step itself, so events gain exactly that one over the success path.
    expect(f.events).toEqual([...order, "leaveForHuman"]);
  });

  it("合并撞 forge 限流 → 抛限流错误交外层等待，不留 PR、不 rebase（#392/#871）", async () => {
    const f = fakeDeps({ merges: [RATE_LIMIT] });
    let rebaseCalls = 0;
    await quotaThrow(mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { rebaseCalls++; return { ok: false, reason: "不该走 rebase" }; } },
      f.d,
    ));
    expect(rebaseCalls).toBe(0);
    expect(f.left).toEqual([]);
    expect(f.events.filter((e) => e.startsWith("mergePr"))).toHaveLength(1);
    expect(f.logs.some((l) => l.includes("外部额度"))).toBe(false);
  });

  it("限流字样排在 300 字之后也认得：stderr 装完整原文、message 截 300 字（#893）", async () => {
    const long = "x".repeat(400) + RATE_LIMIT;
    const f = fakeDeps({ merges: [long] });
    let err: unknown;
    try {
      await mergeWhenReady(
        { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ({ ok: false, reason: "不该走 rebase" }) },
        f.d,
      );
    } catch (e) {
      err = e;
    }
    expect(isForgeQuota(err)).toBe(true);
    expect((err as { stderr?: unknown }).stderr).toBe(long);
    expect((err as Error).message.length).toBeLessThanOrEqual(300);
    expect(f.left).toEqual([]);
    expect(f.events.filter((e) => e.startsWith("mergePr"))).toHaveLength(1);
  });

  it("等检查撞 forge 限流到超时 → 抛限流错误交外层等待，不留 PR、不写外部额度终端行（#393/#871）", async () => {
    const f = fakeDeps({ wait: { ok: false, why: "timeout", checks: [lint], quota: RATE_LIMIT } });
    await quotaThrow(mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } }, f.d));
    expect(f.left).toEqual([]);
    expect(f.logs).toEqual(["  ⧗ #7 等 PR #42 上的检查（最多 30 分钟，不占空位）"]);
  });

  it("合并撞限流：untilForgeQuota 等一次额度后重跑，合并成功，全程没留 PR、没 rebase（#871）", async () => {
    const f = fakeDeps({ merges: [RATE_LIMIT, true] });
    const waits: number[] = [];
    let rebaseCalls = 0;
    const r = await untilForgeQuota(
      "t",
      () => mergeWhenReady(
        { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { rebaseCalls++; return { ok: false, reason: "不该走 rebase" }; } },
        f.d,
      ),
      { sleep: async (ms) => void waits.push(ms), baseMs: 1 },
    );
    expect(r).toBe("merged");
    expect(waits).toEqual([1]);
    expect(rebaseCalls).toBe(0);
    expect(f.left).toEqual([]);
    expect(f.events.filter((e) => e.startsWith("mergePr"))).toHaveLength(2);
  });

  it("等检查撞限流到超时：untilForgeQuota 等一次额度后重新等检查，合并成功（#871）", async () => {
    const f = fakeDeps({});
    let waits = 0;
    f.d.waitForChecks = async () => (waits++ === 0 ? { ok: false, why: "timeout", checks: [lint], quota: RATE_LIMIT } : { ok: true });
    const sleepWaits: number[] = [];
    const r = await untilForgeQuota(
      "t",
      () => mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } }, f.d),
      { sleep: async (ms) => void sleepWaits.push(ms), baseMs: 1 },
    );
    expect(r).toBe("merged");
    expect(sleepWaits).toEqual([1]);
    expect(waits).toBe(2);
    expect(f.left).toEqual([]);
    expect(f.events.filter((e) => e.startsWith("mergePr"))).toHaveLength(1);
  });

  it("一致性检查没过（out 是 brokenOut，不是 gh 的输出）时，限流字样不触发外部额度分支，照走 rebase（#392）", async () => {
    const f = fakeDeps({});
    const r = await mergeWhenReady({ issueId: "7", pr: "42", chainOk: false, brokenOut: RATE_LIMIT, rebase: async () => ok }, f.d);
    expect(r).toBe("merged");
    expect(f.left).toEqual([]);
  });

  it("PR 和 main 冲突时终端写「有冲突，先 rebase」，不写没有 CI、也不写没能直接合并", async () => {
    const f = fakeDeps({ wait: { ok: false, why: "conflict" } });
    await mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok }, f.d);
    expect(f.logs).toEqual(["  ⧗ #7 等 PR #42 上的检查（最多 30 分钟，不占空位）", `  ↻ #7 的 PR #42 和 ${BASE} 有冲突，先 rebase`]);
    expect(f.left).toEqual([]);
  });

  it("forge 没有 prChecks 时只警告一次（跨两次调用）", async () => {
    const args = { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok };
    const a = fakeDeps({ noPrChecks: true });
    await mergeWhenReady(args, a.d);
    const b = fakeDeps({ noPrChecks: true });
    await mergeWhenReady(args, b.d);
    expect(a.warns).toEqual([`  ⚠ forge 不支持查 PR 上的检查，按没有检查合并（mergeRequires.checks: "all"）`]);
    expect(b.warns).toEqual([]);
  });

  it("整个过程议题上带 merging 标记：等检查前打上，合并后去掉（中断时标记留着，重启后接着等，不重新实现）", async () => {
    const f = fakeDeps();
    f.d.markMerging = (on) => void f.events.push(`markMerging ${on}`);
    await mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok }, f.d);
    expect(f.events[0]).toBe("markMerging true");
    expect(f.events.indexOf("markMerging true")).toBeLessThan(f.events.indexOf("wait"));
    expect(f.events.at(-1)).toBe("markMerging false");
  });

  it("出错时也去掉 merging 标记", async () => {
    const f = fakeDeps({ wait: new Error("gh 挂了") });
    f.d.markMerging = (on) => void f.events.push(`markMerging ${on}`);
    await expect(mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok }, f.d)).rejects.toThrow("gh 挂了");
    expect(f.events.filter((e) => e.startsWith("markMerging"))).toEqual(["markMerging true", "markMerging false"]);
  });

  it("checks: none 时不警告", async () => {
    const f = fakeDeps({ noPrChecks: true, checks: "none" });
    await mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok }, f.d);
    expect(f.warns).toEqual([]);
  });

  it("main-broken 议题开着时不合并：留 PR、评论含「等 #n 修好」、终端打那行", async () => {
    const f = fakeDeps({ hold: () => ({ blocker: 31 }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonMainBroken(31)]);
    expect(f.left[0]).toContain("等 #31 修好");
    expect(f.logs).toContain("  ◐ #7 main 兜底测试失败，等 #31 修好，留 PR #42");
  });

  it("main-broken 议题带 branch（集成分支）时：评论和终端行写分支名，不写「main 兜底」（#619）", async () => {
    const f = fakeDeps({ hold: () => ({ blocker: 31, branch: "acc/br-c" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.left).toEqual([M.reasonMainBroken(31, "acc/br-c")]);
    expect(f.left[0]).toContain("集成分支 `acc/br-c`");
    expect(f.logs).toContain("  ◐ #7 acc/br-c 兜底测试失败，等 #31 修好，留 PR #42");
    expect(f.logs.some((l) => l.includes("main 兜底"))).toBe(false);
  });

  it("查不到 main-broken 议题时 fail-closed：留 PR、评论写明查不到、终端打那行", async () => {
    const f = fakeDeps({ hold: () => ({ error: "gh: 500" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonMainBrokenUnknown("gh: 500")]);
    expect(f.logs).toContain("  ◐ #7 查不到开着的 main-broken 议题，留 PR #42");
  });

  it("带 human-merge 标签时不合并：留 PR、评论写实际标签名、终端打那行", async () => {
    const f = fakeDeps({ humanMerge: () => ({ label: "sandcastle:human-merge" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonHumanMerge("sandcastle:human-merge")]);
    expect(f.left[0]).toContain("需要人合并");
    expect(f.left[0]).toContain("sandcastle:human-merge");
    expect(f.logs).toContain("  ◐ #7 议题带 sandcastle:human-merge 标签，留 PR #42");
  });

  it("human-merge 优先于 main-broken：两个都查到时评论写 human-merge 的原因", async () => {
    const f = fakeDeps({ hold: () => ({ blocker: 31 }), humanMerge: () => ({ label: "sandcastle:human-merge" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.left).toEqual([M.reasonHumanMerge("sandcastle:human-merge")]);
  });

  it("查不到议题标签时 fail-closed：留 PR、评论写明读不到、终端打那行", async () => {
    const f = fakeDeps({ humanMerge: () => ({ error: "gh: 500" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonHumanMergeUnknown("gh: 500")]);
    expect(f.logs).toContain("  ◐ #7 读不到议题的标签，留 PR #42");
  });

  it("PR 带 human-merge 标签（议题上没有）时不合并：留 PR、评论写「PR 上有」、终端打那行（AC1）", async () => {
    const f = fakeDeps({ humanMerge: () => ({ label: "sandcastle:human-merge", on: "pr" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonHumanMergePr("sandcastle:human-merge")]);
    expect(f.left[0]).toContain("PR 上有");
    expect(f.left[0]).toContain("sandcastle:human-merge");
    expect(f.logs).toContain("  ◐ #7 PR 上有 sandcastle:human-merge 标签，留 PR #42");
  });

  it("PR 标签读不到时 fail-closed：留 PR、评论写明读不到 PR 的标签、终端打那行（AC1）", async () => {
    const f = fakeDeps({ humanMerge: () => ({ error: "gh: 500", on: "pr" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonHumanMergePrUnknown("gh: 500")]);
    expect(f.logs).toContain("  ◐ #7 读不到 PR 的标签，留 PR #42");
  });

  it("PR 上有可信作者的新 /sandcastle 打回时不合并：留 PR、评论写作者、不以 /sandcastle 开头（AC2）", async () => {
    const f = fakeDeps({ humanMerge: () => ({ sendBack: "alice" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonSendBack("alice")]);
    // 留 PR 的评论由可信的宿主机身份发出、时间又晚于最新提交：开头是 /sandcastle 会被下一轮当成打回、自己触发自己。
    // The leave-PR comment is posted by the trusted host identity after the latest commit: one starting with /sandcastle would be read back as a send-back next pass, triggering itself.
    expect(f.left[0].startsWith("/sandcastle")).toBe(false);
    expect(f.logs).toContain("  ◐ #7 PR 上有可信作者 alice 的 /sandcastle 打回，留 PR #42");
  });

  it("PR 上的打回信号读不到时 fail-closed：留 PR、评论写明读不到、终端打那行（AC2）", async () => {
    const f = fakeDeps({ humanMerge: () => ({ sendBackError: "gh: 500" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonSendBackUnknown("gh: 500")]);
    expect(f.logs).toContain("  ◐ #7 读不到 PR 的打回信号，留 PR #42");
  });

  it("第一次查没有标签、rebase 补救再查有：合并前每次都重读，中途补上的标签也挡得住", async () => {
    let calls = 0;
    const f = fakeDeps({ merges: [CONFLICT], humanMerge: () => (calls++ === 0 ? undefined : { label: "sandcastle:human-merge" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => mergeAfterPush("7", "42", f.d) },
      f.d,
    );
    expect(r).toBe("left");
    expect(calls).toBe(2);
    expect(f.events).toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonHumanMerge("sandcastle:human-merge")]);
    expect(f.logs).toContain("  ◐ #7 议题带 sandcastle:human-merge 标签，留 PR #42");
  });

  it("第一次查没有、rebase 补救再查到 PR 上新来的打回信号：留 PR、不写成「合并失败」（AC2）", async () => {
    let calls = 0;
    const f = fakeDeps({ merges: [CONFLICT], humanMerge: () => (calls++ === 0 ? undefined : { sendBack: "alice" }) });
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => mergeAfterPush("7", "42", f.d) },
      f.d,
    );
    expect(r).toBe("left");
    expect(calls).toBe(2);
    expect(f.events).toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonSendBack("alice")]);
    expect(f.logs).toContain("  ◐ #7 PR 上有可信作者 alice 的 /sandcastle 打回，留 PR #42");
    expect(f.logs.some((l) => l.includes("合并失败"))).toBe(false);
  });

  it("rebase 补救 force-push 前发的打回：force-push 后靠 rebase-from 标记挡住，留 PR、原因写明有打回（AC1/AC2）", async () => {
    let reads = 0;
    // 闸门接的假 viewPr：第一次查（mergeWhenReady）时打回还没来；force-push 之后重查（mergeAfterPush）才看到
    // lastCommitAt 已是 rebase 后提交的时间，PR 上有宿主机 push 前发的标记和等 CI 期间发的打回。
    // The gate's fake viewPr: the first read (mergeWhenReady) predates the send-back; the re-read after the
    // force-push (mergeAfterPush) sees lastCommitAt at the rebased commit's time, the host's pre-push marker and a
    // send-back left while CI ran.
    const gate = humanMergeGate({
      issueId: "7",
      label: "sandcastle:human-merge",
      listIssues: () => [],
      prLabels: () => [],
      viewPr: () =>
        ++reads === 1
          ? prView({ lastCommitAt: "2026-12-01T00:00:00Z" })
          : prView({
              lastCommitAt: "2026-12-02T00:00:00Z",
              comments: [
                { body: MARK("2026-12-01T00:00:00Z"), author: host, at: "2026-12-02T00:05:00Z" },
                { body: "/sandcastle 打回：等 CI 期间发的", author: alice, at: "2026-12-01T12:00:00Z" },
              ],
            }),
      command: "/sandcastle",
      trusted,
      hostLogins: ["host"],
    });
    const f = fakeDeps({ merges: [CONFLICT] });
    f.d.humanMergeHold = gate;
    const r = await mergeWhenReady(
      { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => mergeAfterPush("7", "42", f.d) },
      f.d,
    );
    expect(r).toBe("left");
    expect(reads).toBe(2);
    expect(f.events).toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonSendBack("alice")]);
    expect(f.logs).toContain("  ◐ #7 PR 上有可信作者 alice 的 /sandcastle 打回，留 PR #42");
    expect(f.logs.some((l) => l.includes("合并失败"))).toBe(false);
  });

  it("等检查期间才开出 main-broken 议题：rebase 补救回来也被挡，打带 #n 的那行、不写「合并失败」", async () => {
    let calls = 0;
    const f = fakeDeps({ merges: [CONFLICT], hold: () => (calls++ === 0 ? undefined : { blocker: 31 }) });
    const r = await mergeWhenReady(
      {
        issueId: "7",
        pr: "42",
        chainOk: true,
        brokenOut: "",
        // rebaseAndMerge 尾段（mergeAfterPush）查到 blocker 后带 held 返回的样子
        rebase: async () => ({ ok: false as const, reason: M.reasonMainBroken(31), held: { line: "  ◐ #7 main 兜底测试失败，等 #31 修好，留 PR #42" } }),
      },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonMainBroken(31)]);
    expect(f.logs).toContain("  ◐ #7 main 兜底测试失败，等 #31 修好，留 PR #42");
    expect(f.logs.some((l) => l.includes("合并失败"))).toBe(false);
  });

  it("main 修好后的恢复强制 rebase：rebase 后又遇到新开的 main-broken 议题，照旧留 PR 等下一轮恢复（waiting-main 保留）", async () => {
    const f = fakeDeps();
    f.d.markMerging = (on) => void f.events.push(`markMerging ${on}`);
    const r = await mergeWhenReady(
      {
        issueId: "7",
        pr: "42",
        // resumeMerging 的 afterMainFix：分支不等检查，强制 rebase 重跑门槛（src/main.ts 的 forceRebase）
        chainOk: false,
        brokenOut: M.mainFixedRebase(),
        // rebaseAndMerge 尾段（mergeAfterPush）查到新开的 blocker 后带 held 返回的样子（markWaitingMain 已在那边重新记上）
        rebase: async () => ({ ok: false as const, reason: M.reasonMainBroken(31), held: { line: "  ◐ #7 main 兜底测试失败，等 #31 修好，留 PR #42" } }),
      },
      f.d,
    );
    expect(r).toBe("left");
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.left).toEqual([M.reasonMainBroken(31)]);
    expect(f.events.filter((e) => e.startsWith("markMerging"))).toEqual(["markMerging true", "markMerging false"]);
    expect(f.logs).toContain("  ◐ #7 main 兜底测试失败，等 #31 修好，留 PR #42");
    expect(f.logs.some((l) => l.includes("合并失败"))).toBe(false);
  });
});

describe("waitChecksOffSlot", () => {
  it("按顺序让出空位、放锁、等、移出 ciWaiting、拿回锁", async () => {
    const f = fakeDeps({ wait: { ok: false, why: "fail", checks: [ci] } });
    expect(await waitChecksOffSlot("7", "42", f.d)).toEqual({ ok: false, why: "fail", checks: [ci] });
    expect(f.events).toEqual(order);
    expect(f.logs).toEqual(["  ⧗ #7 等 PR #42 上的检查（最多 30 分钟，不占空位）"]);
  });

  it("没有检查（宽限期后按没有 CI）时多打一行说明只按门槛合并", async () => {
    const f = fakeDeps({ wait: { ok: true, noChecks: true } });
    expect(await waitChecksOffSlot("7", "42", f.d)).toEqual({ ok: true, noChecks: true });
    expect(f.logs).toEqual(["  ⧗ #7 等 PR #42 上的检查（最多 30 分钟，不占空位）", "  · #7 的 PR #42 上没有检查（没有 CI），只按门槛合并"]);
  });

  it("检查通过时不打没有检查的说明", async () => {
    const f = fakeDeps({ wait: { ok: true } });
    await waitChecksOffSlot("7", "42", f.d);
    expect(f.logs).toHaveLength(1);
  });

  it("等的过程抛错时也会 delete 和 reacquire", async () => {
    const f = fakeDeps({ wait: new Error("boom") });
    await expect(waitChecksOffSlot("7", "42", f.d)).rejects.toThrow("boom");
    expect(f.events).toEqual(order);
  });

  it.each<Opts>([{ checks: "none" }, { noPrChecks: true }])("%o 时什么都不做", async (opts) => {
    const f = fakeDeps(opts);
    expect(await waitChecksOffSlot("7", "42", f.d)).toEqual({ ok: true });
    expect(f.events).toEqual([]);
    expect(f.logs).toEqual([]);
  });
});

describe("mergeAfterPush", () => {
  it("检查没过直接返回失败，不合并", async () => {
    const f = fakeDeps({ wait: { ok: false, why: "timeout", checks: [lint] } });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonChecksTimeout(timeoutList, 30) });
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("sleep"))).toEqual([]);
  });

  it("检查因 CI 额度没跑成：返回外部额度文案（列表带原始报错），不合并（#392）", async () => {
    const f = fakeDeps({ wait: { ok: false, why: "fail", checks: [quotaCheck] } });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonChecksQuota(quotaList) });
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("sleep"))).toEqual([]);
  });

  it("等检查撞 forge 限流到超时：抛限流错误交外层等待，不按普通超时返回失败、不合并（#393/#871）", async () => {
    const f = fakeDeps({ wait: { ok: false, why: "timeout", checks: [lint], quota: RATE_LIMIT } });
    await quotaThrow(mergeAfterPush("7", "42", f.d));
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("sleep"))).toEqual([]);
  });

  it("检查普通失败（description 没有额度特征）：文案保持 reasonChecksFailed 不变", async () => {
    const f = fakeDeps({ wait: { ok: false, why: "fail", checks: [ci] } });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonChecksFailed(failList) });
  });

  it("rebase 后 PR 又和 main 冲突：返回 rebaseMergeFailed，不试合并", async () => {
    const f = fakeDeps({ wait: { ok: false, why: "conflict" } });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.rebaseMergeFailed(PR_CONFLICT) });
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("sleep"))).toEqual([]);
  });

  it("中途成功即评论 rebasedMerged 并返回成功", async () => {
    const f = fakeDeps({ merges: [CONFLICT, true] });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: true });
    expect(f.events.slice(order.length)).toEqual(["sleep 10000", "mergePr 42 squash", "sleep 10000", "mergePr 42 squash", "commentPr 42"]);
    expect(f.comments).toEqual([M.rebasedMerged(BASE)]);
  });

  it("3 次都失败返回 rebaseMergeFailed（最后一次的报错）", async () => {
    const f = fakeDeps({ merges: ["e1", "e2", "e3"] });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.rebaseMergeFailed("e3") });
    expect(f.events.slice(order.length)).toEqual(["sleep 10000", "mergePr 42 squash", "sleep 10000", "mergePr 42 squash", "sleep 10000", "mergePr 42 squash"]);
    expect(f.comments).toEqual([]);
  });

  it("分支保护报错立刻返回，不再重试", async () => {
    const f = fakeDeps({ merges: [PROTECTED, true] });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonBranchProtection(PROTECTED) });
    expect(f.events.filter((e) => e.startsWith("mergePr"))).toHaveLength(1);
    expect(f.comments).toEqual([]);
  });

  it("重试合并撞 forge 限流：抛限流错误交外层等待，不再重试、不评论（#392/#871）", async () => {
    const f = fakeDeps({ merges: [RATE_LIMIT, true] });
    await quotaThrow(mergeAfterPush("7", "42", f.d));
    expect(f.events.filter((e) => e.startsWith("mergePr"))).toHaveLength(1);
    expect(f.comments).toEqual([]);
  });

  it("重试合并撞限流：untilForgeQuota 等一次额度后重跑成功，评论 rebasedMerged（#871）", async () => {
    const f = fakeDeps({ merges: [RATE_LIMIT, true] });
    const waits: number[] = [];
    const r = await untilForgeQuota("t", () => mergeAfterPush("7", "42", f.d), { sleep: async (ms) => void waits.push(ms), baseMs: 1 });
    expect(r).toEqual({ ok: true });
    expect(waits).toEqual([1]);
    expect(f.comments).toEqual([M.rebasedMerged(BASE)]);
  });

  it("检查通过后有 main-broken blocker → 不调 mergePr，返回失败并带 held（终端那行）", async () => {
    const f = fakeDeps({ hold: () => ({ blocker: 31 }) });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({
      ok: false,
      reason: M.reasonMainBroken(31),
      held: { line: "  ◐ #7 main 兜底测试失败，等 #31 修好，留 PR #42" },
    });
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("sleep"))).toEqual([]);
  });

  it("查不到 main-broken 议题时 fail-closed，返回失败并带 held", async () => {
    const f = fakeDeps({ hold: () => ({ error: "gh: 500" }) });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({
      ok: false,
      reason: M.reasonMainBrokenUnknown("gh: 500"),
      held: { line: "  ◐ #7 查不到开着的 main-broken 议题，留 PR #42" },
    });
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("sleep"))).toEqual([]);
  });

  it("带 human-merge 标签 → 不调 mergePr，返回失败并带 held（终端那行）", async () => {
    const f = fakeDeps({ humanMerge: () => ({ label: "sandcastle:human-merge" }) });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({
      ok: false,
      reason: M.reasonHumanMerge("sandcastle:human-merge"),
      held: { line: "  ◐ #7 议题带 sandcastle:human-merge 标签，留 PR #42" },
    });
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("sleep"))).toEqual([]);
  });

  it("读不到议题标签时 fail-closed，返回失败并带 held", async () => {
    const f = fakeDeps({ humanMerge: () => ({ error: "gh: 500" }) });
    expect(await mergeAfterPush("7", "42", f.d)).toEqual({
      ok: false,
      reason: M.reasonHumanMergeUnknown("gh: 500"),
      held: { line: "  ◐ #7 读不到议题的标签，留 PR #42" },
    });
    expect(f.events.filter((e) => e.startsWith("mergePr") || e.startsWith("sleep"))).toEqual([]);
  });
});

describe("外部额度（#392）", () => {
  it("reasonChecksQuota 的文案经 classifyFailure 归 resource / external quota（事件分类靠文案里带的原文）", () => {
    expect(classifyFailure(new Error(M.reasonChecksQuota(quotaList)), { phase: "merge" })).toMatchObject({ class: "resource", reason: EXTERNAL_QUOTA_REASON });
  });
});

/** 给假依赖配上名单的读法：目标分支是 main，记下每次调用的 this 和分支名，按 rounds 回放（回放完后重复最后一个，Error 抛出）。 */
// Equips the fake deps with a list reader: the target branch is main, every call's this and branch name are recorded, rounds replay in order (the last repeats, Errors throw).
function withRequiredNames(f: ReturnType<typeof fakeDeps>, ...rounds: (string[] | null | Error)[]) {
  const calls: unknown[][] = [];
  f.d.baseBranch = "main";
  f.d.forge.requiredCheckNames = function (this: unknown, base: string) {
    calls.push([this, base]);
    const r = rounds.length > 1 ? rounds.shift()! : rounds[0];
    if (r instanceof Error) throw r;
    return r;
  };
  return calls;
}

/** 把假 waitForChecks 换成记下第 4 个参数、回 ok 的版本。 / Replaces the fake waitForChecks with one that records its 4th argument and returns ok. */
function recordOpts(f: ReturnType<typeof fakeDeps>) {
  const opts: (ChecksWaitOptions | undefined)[] = [];
  f.d.waitForChecks = async (_forge, _pr, _req, o) => {
    opts.push(o);
    return ok;
  };
  return opts;
}

/**
 * 把假 waitForChecks 换成按顺序回放 rounds 的版本（回放完后重复最后一个），每次照样记一条 wait 事件，返回每次收到的第 4 个参数。
 * Replaces the fake waitForChecks with one replaying rounds in order (the last repeats); each call still records a wait event, and every call's 4th argument is returned.
 */
function waitRounds(f: ReturnType<typeof fakeDeps>, ...rounds: ChecksWait[]) {
  const opts: (ChecksWaitOptions | undefined)[] = [];
  f.d.waitForChecks = async (_forge, _pr, _req, o) => {
    f.events.push("wait");
    opts.push(o);
    const r = rounds.length > 1 ? rounds.shift()! : rounds[0];
    return r;
  };
  return opts;
}

describe("required 模式按分支保护名单等还没出现的必需检查（#1425）", () => {
  const args = { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok };
  /** 读不到保护规则（null）时的提示。 / The hint when the protection rules can't be read (null). */
  const WARN_UNREADABLE = `  ⚠ 读不到目标分支的分支保护规则（没开保护或没有读保护规则的权限），按 PR 上已出现的必需检查判断（mergeRequires.checks: "required"）`;
  /** forge 读不了名单（没实现 requiredCheckNames，或没给目标分支名）时的提示。 / The hint when the forge can't read the list (no requiredCheckNames, or no target branch name). */
  const WARN_UNSUPPORTED = `  ⚠ forge 读不到分支保护的必需检查名单，按 PR 上已出现的必需检查判断（mergeRequires.checks: "required"）`;

  it("forge 能读名单：不提示，waitForChecks 收到的 requiredNames 以 forge 为 this、用裸分支名（不带 origin/）读名单", async () => {
    const f = fakeDeps({ checks: "required" });
    const calls = withRequiredNames(f, ["ci", "lint"]);
    const opts = recordOpts(f);
    await mergeWhenReady(args, f.d);
    expect(f.warns).toEqual([]);
    expect(opts).toHaveLength(1);
    expect(opts[0]?.requiredNames?.()).toEqual(["ci", "lint"]);
    expect(calls).toEqual([[f.d.forge, "main"]]);
    expect(f.d.baseRef).toBe(BASE);
  });

  it("读到 null（没开保护 / 没权限）：每轮照样回 null，提示只在第一次打", async () => {
    const f = fakeDeps({ checks: "required" });
    withRequiredNames(f, null);
    const opts = recordOpts(f);
    await mergeWhenReady(args, f.d);
    expect(f.warns).toEqual([]);
    expect(opts[0]?.requiredNames?.()).toBeNull();
    expect(f.warns).toEqual([WARN_UNREADABLE]);
    expect(opts[0]?.requiredNames?.()).toBeNull();
    // 同一轮里再读一次不重复提示 / A second read in the same wait doesn't hint again
    expect(f.warns).toEqual([WARN_UNREADABLE]);
  });

  it("读到 null 的提示同一次运行只打一次（跨两次调用）", async () => {
    const a = fakeDeps({ checks: "required" });
    withRequiredNames(a, null);
    const b = fakeDeps({ checks: "required" });
    withRequiredNames(b, null);
    const optsA = recordOpts(a);
    const optsB = recordOpts(b);
    await mergeWhenReady(args, a.d);
    expect(optsA[0]?.requiredNames?.()).toBeNull();
    // 第二次调用照样读、照样回 null，但提示不再打。 / The second call still reads and still gets null, but the hint doesn't print again.
    await mergeWhenReady(args, b.d);
    expect(optsB[0]?.requiredNames?.()).toBeNull();
    expect(a.warns).toEqual([WARN_UNREADABLE]);
    expect(b.warns).toEqual([]);
  });

  it("forge 没实现 requiredCheckNames：不传 requiredNames，提示只打一次（跨两次调用）", async () => {
    const a = fakeDeps({ checks: "required" });
    a.d.baseBranch = "main";
    const b = fakeDeps({ checks: "required" });
    b.d.baseBranch = "main";
    const optsA = recordOpts(a);
    const optsB = recordOpts(b);
    await mergeWhenReady(args, a.d);
    await mergeWhenReady(args, b.d);
    expect(optsA[0]?.requiredNames).toBeUndefined();
    expect(optsB[0]?.requiredNames).toBeUndefined();
    expect(a.warns).toEqual([WARN_UNSUPPORTED]);
    expect(b.warns).toEqual([]);
  });

  it("没给目标分支名（旧调用）：不读名单、不传 requiredNames，提示只打一次", async () => {
    const f = fakeDeps({ checks: "required" });
    const calls: unknown[] = [];
    f.d.forge.requiredCheckNames = function (this: unknown) {
      calls.push(this);
      return ["ci"];
    };
    const opts = recordOpts(f);
    await mergeWhenReady(args, f.d);
    await mergeWhenReady(args, f.d);
    expect(calls).toEqual([]);
    expect(opts.map((o) => o?.requiredNames)).toEqual([undefined, undefined]);
    expect(f.warns).toEqual([WARN_UNSUPPORTED]);
  });

  it("读名单抛错（网络、畸形返回）不是「读不到保护规则」：不打提示，交给 waitForChecks 当这一轮还在跑", async () => {
    const f = fakeDeps({ checks: "required" });
    withRequiredNames(f, new Error("network"), ["ci"]);
    const opts = recordOpts(f);
    await mergeWhenReady(args, f.d);
    expect(f.warns).toEqual([]);
    expect(() => opts[0]?.requiredNames?.()).toThrow("network");
    expect(opts[0]?.requiredNames?.()).toEqual(["ci"]);
  });

  it("checks 为 all / none 时不读名单、不提示，waitForChecks 收到的 requiredNames 是 undefined", async () => {
    for (const checks of ["all", "none"] as const) {
      const f = fakeDeps({ checks });
      const calls = withRequiredNames(f, ["ci"]);
      const opts = recordOpts(f);
      await mergeWhenReady(args, f.d);
      expect(calls).toEqual([]);
      expect(f.warns).toEqual([]);
      expect(opts[0]?.requiredNames).toBeUndefined();
    }
  });

  it("forge 没有 prChecks（GitLab）：只有原来那条警告，不重复提示", async () => {
    const f = fakeDeps({ checks: "required", noPrChecks: true });
    const calls = withRequiredNames(f, ["ci"]);
    await mergeWhenReady(args, f.d);
    expect(f.warns).toEqual([`  ⚠ forge 不支持查 PR 上的检查，按没有检查合并（mergeRequires.checks: "required"）`]);
    expect(calls).toEqual([]);
  });

  it("用真的 waitForChecks：名单里还没出现的必需检查补成 pending，超时留给人的原因里列出它", async () => {
    const f = fakeDeps({ checks: "required" });
    f.d.mergeRequires = { checks: "required", timeoutMinutes: 0 };
    // PR 上一个必需检查都还没有：没有名单时会走「没有检查、只按门槛合并」，有名单时等到超时留 PR。
    // Not one required check on the PR yet: without the list this takes "no checks, merge on the gate alone"; with it the wait times out and the PR is left.
    f.d.forge.prChecks = () => [];
    withRequiredNames(f, ["ci", "lint"]);
    f.d.waitForChecks = undefined;
    expect(await mergeWhenReady(args, f.d)).toBe("left");
    expect(f.left).toEqual([M.reasonChecksTimeout("- ci\n- lint", 0)]);
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(f.logs).not.toContain("  · #7 的 PR #42 上没有检查（没有 CI），只按门槛合并");
  });

  it("用真的 waitForChecks：名单非空、PR 上没有检查且和目标分支冲突 → 走 rebase 补救，不等到超时留 PR", async () => {
    const f = fakeDeps({ checks: "required" });
    f.d.mergeRequires = { checks: "required", timeoutMinutes: 45 };
    f.d.forge.prChecks = () => [];
    f.d.forge.prMergeable = () => "conflicting";
    withRequiredNames(f, ["ci"]);
    // 真的 waitForChecks，只换成假时钟（不真等 30 秒）。 / The real waitForChecks, with only a fake clock swapped in (no real 30-second wait).
    let t = 0;
    f.d.waitForChecks = (forge, pr, req, o) => waitForChecks(forge, pr, req, { ...o, now: () => t, sleep: async (ms) => void (t += ms) });
    let rebaseCalls = 0;
    const r = await mergeWhenReady({ ...args, rebase: async () => (rebaseCalls++, ok) }, f.d);
    expect(r).toBe("merged");
    expect(rebaseCalls).toBe(1);
    expect(f.left).toEqual([]);
    expect(f.events).not.toContain("mergePr 42 squash");
    expect(t).toBeLessThan(45 * 60_000);
  });

  it("rebase 补救路径（mergeAfterPush）同样读名单", async () => {
    const f = fakeDeps({ checks: "required" });
    const calls = withRequiredNames(f, ["ci"]);
    const opts = recordOpts(f);
    await mergeAfterPush("7", "42", f.d);
    expect(opts[0]?.requiredNames?.()).toEqual(["ci"]);
    expect(calls).toEqual([[f.d.forge, "main"]]);
    expect(f.warns).toEqual([]);
  });

  // main.ts 有顶层副作用、不能 import：两份 MergeFlowDeps 的接线靠源码盯（照 test/events.test.ts 的源码锁写法）。
  // main.ts has top-level side effects and can't be imported: the two MergeFlowDeps wirings are watched through the source (like the source locks in test/events.test.ts).
  it("main.ts 两份 MergeFlowDeps 都给裸分支名：议题落地用 issue.target（baseRef 是带 origin/ 的 targetRef），PR 验收用 c.base", () => {
    const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    const between = (from: string, to: string) => {
      const start = src.indexOf(from);
      if (start < 0) throw new Error(`main.ts 里找不到 ${from} / not found in main.ts`);
      const end = src.indexOf(to, start);
      if (end < 0) throw new Error(`main.ts 里找不到 ${to} / not found in main.ts`);
      return src.slice(start, end);
    };
    const landing = between("const mergeDeps = (issue: Issue, pr: string, host: HostGap): MergeFlowDeps => ({", "humanMergeHold: humanMergeGateAsHost({");
    // 两行之间隔着注释。 / A comment sits between the two lines.
    expect(landing).toMatch(/\n\s*baseRef: targetRef\(issue\),\n(?:\s*\/\/[^\n]*\n)*\s*baseBranch: issue\.target,\n/);
    const accept = between("const deps: MergeFlowDeps = {", "验收会话没有可放开的宿主机锁语义");
    expect(accept).toMatch(/baseRef: `\$\{REMOTE\}\/\$\{c\.base\}`,\n(?:\s*\/\/[^\n]*\n)*\s*baseBranch: c\.base,\n/);
    // MergeFlowDeps 只在这两处构造：新增一处也要给裸分支名，否则按「forge 读不了名单」提示、不补检查。
    // MergeFlowDeps is built in exactly these two places: a new one must pass the bare branch name too, or it hints "the forge can't read the list" and adds no checks.
    expect(src.match(/MergeFlowDeps => \(\{|: MergeFlowDeps = \{/g)).toHaveLength(2);
  });
});

describe("被分支保护挡回、必需检查还没结束时回去等检查（#1426）", () => {
  const args = { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok };
  const checkPending: PrCheck = { name: "check", state: "pending" };
  const checkPass: PrCheck = { name: "check", state: "pass" };
  const TIMEOUT = M.reasonChecksTimeout("- check", 30);
  /** 一次完整让位的事件：进 ciWaiting → 让空位 → 放锁 → 等 → 移出 ciWaiting → 拿回锁。 / The events of one full off-slot wait. */
  const SLOT = ["ciWaiting.add 7", "signalSlotFreed", "release", "wait", "ciWaiting.delete 7", "reacquire"];
  const merges = (f: ReturnType<typeof fakeDeps>) => f.events.filter((e) => e.startsWith("mergePr"));
  const waitsOf = (f: ReturnType<typeof fakeDeps>) => f.events.filter((e) => e === "wait").length;
  const NO_REBASE = async (): Promise<{ ok: true }> => {
    throw new Error("不该调 rebase / rebase must not be called");
  };

  /**
   * required 模式的假依赖：名单按 names 回放；挡回之后那一次单轮判断时 PR 上的必需检查是 checks（Error 抛出）。
   * Fake deps in the required mode: the list replays names; at the one-round judgment after a block the PR's required checks are checks (an Error throws).
   */
  function required(o: Opts, checks: PrCheck[] | Error, names: (string[] | null | Error)[] = [["check"]]) {
    const f = fakeDeps({ checks: "required", ...o });
    withRequiredNames(f, ...names);
    f.d.forge.prChecks = () => {
      if (checks instanceof Error) throw checks;
      return checks;
    };
    return f;
  }

  /** 「查检查本身出错」的几种情形：挡回后那一次判断的入参。 / The "reading the checks fails" cases: the inputs of the judgment after a block. */
  const broken: { name: string; checks: PrCheck[] | Error; names: (string[] | null | Error)[] }[] = [
    { name: "prChecks 抛错", checks: Object.assign(new Error("gh failed"), { stderr: "gh: 500" }), names: [["check"]] },
    { name: "读名单抛错（网络）", checks: [checkPending], names: [new Error("network"), ["check"]] },
    { name: "名单畸形（空白串）", checks: [checkPending], names: [["check", " "]] },
    { name: "名单读不出来（null）、PR 上也没有检查", checks: [], names: [null] },
  ];

  describe("mergeWhenReady", () => {
    const run = (f: ReturnType<typeof fakeDeps>, rebase = NO_REBASE) => mergeWhenReady({ ...args, rebase }, f.d);

    it("挡回 + 必需检查还在跑 → 回去等（议题照旧不占空位、放开宿主机锁），等到通过后再合并成功", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok);
      expect(await run(f)).toBe("merged");
      expect(f.left).toEqual([]);
      expect(waitsOf(f)).toBe(2);
      expect(merges(f)).toEqual(["mergePr 42 squash", "mergePr 42 squash"]);
      // 两次等待各是一轮完整的让位，进 ciWaiting 的次数和移出的一样多（结束时议题不在里面）。 / Each wait is one full off-slot round, entering ciWaiting as often as leaving it (so the ticket isn't in it at the end).
      expect(f.events.filter((e) => SLOT.includes(e))).toEqual([...SLOT, ...SLOT]);
      expect(f.events.filter((e) => e === "ciWaiting.add 7")).toHaveLength(f.events.filter((e) => e === "ciWaiting.delete 7").length);
      // 没走 rebase 补救，终端也没有「被分支保护挡住，留 PR」。 / No rebase recovery, and no "blocked by branch protection; PR left open" line.
      expect(f.logs).not.toContainEqual(expect.stringContaining("被分支保护挡住，留 PR"));
    });

    it("名单里还没在 PR 上出现的必需检查也算没结束：PR 上一个检查都没有 → 回去等，不按分支保护留 PR", async () => {
      const f = required({ merges: [PROTECTED, true] }, []);
      waitRounds(f, ok);
      expect(await run(f)).toBe("merged");
      expect(waitsOf(f)).toBe(2);
      expect(merges(f)).toHaveLength(2);
      expect(f.left).toEqual([]);
    });

    it("挡回 + 必需检查都结束了（全通过，挡的是审批等别的规则）→ 照旧按分支保护留 PR，不再等、不再合并、不 rebase", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPass]);
      waitRounds(f, ok);
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonBranchProtection(PROTECTED)]);
      expect(waitsOf(f)).toBe(1);
      expect(merges(f)).toHaveLength(1);
      expect(f.logs).toContain("  ◐ #7 被分支保护挡住，留 PR #42");
    });

    it("挡回后回去等，等到截止时间 → 用超时原因留 PR，不再用分支保护原因；两次等待传给 waitForChecks 的 deadlineAt 是同一个", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      const t = 1_000_000;
      f.d.now = () => t;
      const waits = waitRounds(f, ok, { ok: false, why: "timeout", checks: [checkPending] });
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([TIMEOUT]);
      expect(merges(f)).toHaveLength(1);
      expect(waits.map((o) => o?.deadlineAt)).toEqual([t + 30 * 60_000, t + 30 * 60_000]);
      // 截止时间和 waitForChecks 用同一个时钟（d.now 原样传下去）。 / The deadline and waitForChecks share one clock (d.now is passed down as is).
      expect(waits.map((o) => o?.now)).toEqual([f.d.now, f.d.now]);
      expect(f.logs).toContain("  ◐ #7 PR 上的检查超时没跑完，留 PR #42");
      expect(f.logs).not.toContainEqual(expect.stringContaining("被分支保护挡住"));
    });

    it("回去等的过程里检查失败 → 按检查失败留 PR（原因列出失败的检查），不再用分支保护原因", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok, { ok: false, why: "fail", checks: [ci] });
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonChecksFailed(failList)]);
      expect(merges(f)).toHaveLength(1);
      expect(waitsOf(f)).toBe(2);
      expect(f.logs).toContain("  ◐ #7 PR 上的检查没通过，留 PR #42");
    });

    it("回去等的过程里检查因 CI 额度没跑成 → 外部额度文案（#392）", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok, { ok: false, why: "fail", checks: [quotaCheck] });
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonChecksQuota(quotaList)]);
      expect(merges(f)).toHaveLength(1);
      expect(f.logs).toContain("  ◐ #7 检查被 CI 额度挡住（外部额度，不是代码失败），留 PR #42");
    });

    it("回去等撞 forge 限流到超时 → 抛限流错误交外层等待，不留 PR、不 rebase（#393/#871）", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok, { ok: false, why: "timeout", checks: [checkPending], quota: RATE_LIMIT });
      await quotaThrow(run(f));
      expect(f.left).toEqual([]);
      expect(merges(f)).toHaveLength(1);
      expect(waitsOf(f)).toBe(2);
    });

    it("合并被挡回时已经到了截止时间 → 不回去等，照旧按分支保护留 PR", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      let t = 0;
      f.d.now = () => t;
      f.d.waitForChecks = async () => {
        f.events.push("wait");
        // 第一次等待结束时正好到截止时间。 / The first wait ends right at the deadline.
        t = 30 * 60_000;
        return ok;
      };
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonBranchProtection(PROTECTED)]);
      expect(waitsOf(f)).toBe(1);
      expect(merges(f)).toHaveLength(1);
    });

    it("回去等发现 PR 和目标分支冲突 → 走现有的 rebase 补救，不合并、不留 PR", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok, { ok: false, why: "conflict" });
      let rebaseCalls = 0;
      expect(await run(f, async () => (rebaseCalls++, ok))).toBe("merged");
      expect(rebaseCalls).toBe(1);
      expect(merges(f)).toHaveLength(1);
      expect(f.left).toEqual([]);
      expect(f.logs).toContain(`  ↻ #7 的 ${PR_CONFLICT}，先 rebase`);
    });

    it("回去等到通过后先重查 human-merge 标签 / 打回信号：等的过程中补上了标签 → 留 PR，不再合并", async () => {
      const holds: HumanMergeHold[] = [undefined, { label: "sandcastle:human-merge" }];
      const f = required({ merges: [PROTECTED, true], humanMerge: () => holds.shift() }, [checkPending]);
      waitRounds(f, ok);
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonHumanMerge("sandcastle:human-merge")]);
      expect(merges(f)).toHaveLength(1);
      expect(waitsOf(f)).toBe(2);
    });

    it("回去等到通过后先重查 main-broken：等的过程中开出了修复议题 → 留 PR，不再合并", async () => {
      const holds: Broken[] = [undefined, { blocker: 31 }];
      const f = required({ merges: [PROTECTED, true], hold: () => holds.shift() }, [checkPending]);
      waitRounds(f, ok);
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonMainBroken(31)]);
      expect(merges(f)).toHaveLength(1);
    });

    it("回去等最多 3 次：第 4 次被挡回照旧按分支保护留 PR，不会无限循环", async () => {
      const f = required({ merges: [PROTECTED, PROTECTED, PROTECTED, PROTECTED] }, [checkPending]);
      waitRounds(f, ok);
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonBranchProtection(PROTECTED)]);
      expect(waitsOf(f)).toBe(4);
      expect(merges(f)).toHaveLength(4);
      expect(f.logs.filter((l) => l.includes("必需检查还没结束，回去等"))).toHaveLength(3);
    });

    it.each([["all"], ["none"]] as const)("checks 不是 required（%s）→ 照旧按分支保护留 PR，不回去等、不读名单", async (checks) => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      f.d.mergeRequires = { checks, timeoutMinutes: 30 };
      const calls = withRequiredNames(f, ["check"]);
      waitRounds(f, ok);
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonBranchProtection(PROTECTED)]);
      expect(waitsOf(f)).toBe(checks === "none" ? 0 : 1);
      expect(merges(f)).toHaveLength(1);
      expect(calls).toEqual([]);
    });

    it("forge 没有 prChecks（GitLab）→ 照旧按分支保护留 PR，不读名单", async () => {
      const f = fakeDeps({ checks: "required", merges: [PROTECTED], noPrChecks: true });
      const calls = withRequiredNames(f, ["check"]);
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonBranchProtection(PROTECTED)]);
      expect(waitsOf(f)).toBe(0);
      expect(merges(f)).toHaveLength(1);
      expect(calls).toEqual([]);
    });

    it.each(broken)("查检查本身出错时照旧按分支保护留 PR，不当成「还有没结束的」也不回去等：$name", async ({ checks, names }) => {
      const f = required({ merges: [PROTECTED, true] }, checks, names);
      waitRounds(f, ok);
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonBranchProtection(PROTECTED)]);
      expect(waitsOf(f)).toBe(1);
      expect(merges(f)).toHaveLength(1);
    });

    it("名单读不到（null）、PR 上有还在跑的必需检查 → 照样回去等（不靠名单也认得出没结束）", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending], [null]);
      waitRounds(f, ok);
      expect(await run(f)).toBe("merged");
      expect(merges(f)).toHaveLength(2);
      expect(waitsOf(f)).toBe(2);
    });

    it("日志：回去等之前打一行说明，等检查那行写离共用的截止时间还剩几分钟（向上取整），不再写满额的分钟数", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      // 第一次等待从 t = 0 开始（截止 30 分钟），被挡回时已经过去 5 分 01 秒 → 还剩不到 25 分钟，按 25 写。
      // The first wait starts at t = 0 (deadline 30 minutes); 5m01s have passed when the merge is blocked → under 25 minutes left, written as 25.
      let t = 0;
      f.d.now = () => t;
      f.d.waitForChecks = async () => {
        f.events.push("wait");
        return ok;
      };
      const inner = f.d.forge.mergePr.bind(f.d.forge);
      f.d.forge.mergePr = (pr, method) => {
        t = 5 * 60_000 + 1_000;
        return inner(pr, method);
      };
      expect(await run(f)).toBe("merged");
      expect(f.logs).toEqual([
        "  ⧗ #7 等 PR #42 上的检查（最多 30 分钟，不占空位）",
        "  ↻ #7 被分支保护挡回，必需检查还没结束，回去等",
        "  ⧗ #7 等 PR #42 上的检查（最多 25 分钟，不占空位）",
      ]);
    });

    it("挡回 + 有检查失败、同时还有必需检查在跑 → 也回去等；那一轮当场判失败，按检查失败留 PR", async () => {
      const f = required({ merges: [PROTECTED, true] }, [ci, checkPending]);
      waitRounds(f, ok, { ok: false, why: "fail", checks: [ci] });
      expect(await run(f)).toBe("left");
      expect(f.left).toEqual([M.reasonChecksFailed(failList)]);
      expect(waitsOf(f)).toBe(2);
      expect(merges(f)).toHaveLength(1);
    });
  });

  describe("mergeAfterPush", () => {
    it("挡回 + 必需检查还在跑 → 回去等，等到通过后再合并成功并评论 rebasedMerged；被挡的那次不占 3 次合并重试", async () => {
      const f = required({ merges: [PROTECTED, PROTECTED, PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok);
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: true });
      expect(f.comments).toEqual([M.rebasedMerged(BASE)]);
      // 3 次被挡回各回去等一次（用完 3 次上限），之后合并成功。 / Three blocks each go back to waiting once (using up the cap of 3), then the merge succeeds.
      expect(waitsOf(f)).toBe(4);
      expect(merges(f)).toHaveLength(4);
      expect(f.events.filter((e) => e === "sleep 10000")).toHaveLength(4);
      expect(f.events.filter((e) => SLOT.includes(e))).toEqual([...SLOT, ...SLOT, ...SLOT, ...SLOT]);
      expect(f.events.filter((e) => e === "ciWaiting.add 7")).toHaveLength(f.events.filter((e) => e === "ciWaiting.delete 7").length);
    });

    it("挡回 + 必需检查都结束了（全通过）→ 照旧返回分支保护原因，不再等、不评论", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPass]);
      waitRounds(f, ok);
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonBranchProtection(PROTECTED) });
      expect(waitsOf(f)).toBe(1);
      expect(merges(f)).toHaveLength(1);
      expect(f.comments).toEqual([]);
    });

    it("挡回后回去等，等到截止时间 → 超时原因；两次等待的 deadlineAt 是第一次等待算下的那一个", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      let t = 0;
      f.d.now = () => t;
      const waits = waitRounds(f, ok, { ok: false, why: "timeout", checks: [checkPending] });
      f.d.sleep = async (ms) => {
        f.events.push(`sleep ${ms}`);
        t += ms;
      };
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: TIMEOUT });
      expect(merges(f)).toHaveLength(1);
      // 第二次等的截止时间是第一次开始等（t = 0）算下的，不含中间那 10 秒。 / The second wait's deadline was fixed when the first began (t = 0); the 10 seconds in between don't count.
      expect(waits.map((o) => o?.deadlineAt)).toEqual([30 * 60_000, 30 * 60_000]);
      expect(waits.map((o) => o?.now)).toEqual([f.d.now, f.d.now]);
      expect(f.comments).toEqual([]);
    });

    it("回去等的过程里检查失败 → 检查失败原因", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok, { ok: false, why: "fail", checks: [ci] });
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonChecksFailed(failList) });
      expect(merges(f)).toHaveLength(1);
      expect(f.comments).toEqual([]);
    });

    it("回去等撞 forge 限流到超时 → 抛限流错误交外层等待，不按普通超时返回失败（#393/#871）", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok, { ok: false, why: "timeout", checks: [checkPending], quota: RATE_LIMIT });
      await quotaThrow(mergeAfterPush("7", "42", f.d));
      expect(merges(f)).toHaveLength(1);
      expect(f.comments).toEqual([]);
    });

    it("回去等发现 PR 又和目标分支冲突 → rebaseMergeFailed，不再试合并", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      waitRounds(f, ok, { ok: false, why: "conflict" });
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.rebaseMergeFailed(PR_CONFLICT) });
      expect(merges(f)).toHaveLength(1);
    });

    it("回去等到通过后先重查 main-broken：等的过程中开出了修复议题 → 返回失败并带 held，不再合并", async () => {
      const holds: Broken[] = [undefined, { blocker: 31 }];
      const f = required({ merges: [PROTECTED, true], hold: () => holds.shift() }, [checkPending]);
      waitRounds(f, ok);
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonMainBroken(31), held: { line: "  ◐ #7 main 兜底测试失败，等 #31 修好，留 PR #42" } });
      expect(merges(f)).toHaveLength(1);
      expect(f.comments).toEqual([]);
    });

    it("回去等到通过后先重查 human-merge 标签：等的过程中 PR 上补上了标签 → 返回失败并带 held，不再合并", async () => {
      const holds: HumanMergeHold[] = [undefined, { label: "sandcastle:human-merge", on: "pr" }];
      const f = required({ merges: [PROTECTED, true], humanMerge: () => holds.shift() }, [checkPending]);
      waitRounds(f, ok);
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonHumanMergePr("sandcastle:human-merge"), held: { line: "  ◐ #7 PR 上有 sandcastle:human-merge 标签，留 PR #42" } });
      expect(merges(f)).toHaveLength(1);
      expect(f.comments).toEqual([]);
    });

    it("回去等最多 3 次：第 4 次被挡回照旧返回分支保护原因，不写成 rebaseMergeFailed", async () => {
      const f = required({ merges: [PROTECTED, PROTECTED, PROTECTED, PROTECTED] }, [checkPending]);
      waitRounds(f, ok);
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonBranchProtection(PROTECTED) });
      expect(waitsOf(f)).toBe(4);
      expect(merges(f)).toHaveLength(4);
      expect(f.comments).toEqual([]);
    });

    it("checks 不是 required（all）→ 照旧立刻返回分支保护原因，不回去等", async () => {
      const f = required({ merges: [PROTECTED, true] }, [checkPending]);
      f.d.mergeRequires = { checks: "all", timeoutMinutes: 30 };
      waitRounds(f, ok);
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonBranchProtection(PROTECTED) });
      expect(waitsOf(f)).toBe(1);
      expect(merges(f)).toHaveLength(1);
    });

    it.each(broken)("查检查本身出错时照旧返回分支保护原因：$name", async ({ checks, names }) => {
      const f = required({ merges: [PROTECTED, true] }, checks, names);
      waitRounds(f, ok);
      expect(await mergeAfterPush("7", "42", f.d)).toEqual({ ok: false, reason: M.reasonBranchProtection(PROTECTED) });
      expect(waitsOf(f)).toBe(1);
      expect(merges(f)).toHaveLength(1);
      expect(f.comments).toEqual([]);
    });
  });
});

describe("#1415 场景 e2e：必需检查是聚合检查、开 PR 时还没创建", () => {
  const args = { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok };
  /** 一次完整让位的事件（这里等检查用的是真的 waitForChecks，没有 wait 事件）。 / The events of one full off-slot wait (the real waitForChecks does the waiting here, so there's no wait event). */
  const SLOT = ["ciWaiting.add 7", "signalSlotFreed", "release", "ciWaiting.delete 7", "reacquire"];
  const merges = (f: ReturnType<typeof fakeDeps>) => f.events.filter((e) => e.startsWith("mergePr"));
  /** 读不到保护规则（null）时的提示。 / The hint when the protection rules can't be read (null). */
  const WARN_UNREADABLE = `  ⚠ 读不到目标分支的分支保护规则（没开保护或没有读保护规则的权限），按 PR 上已出现的必需检查判断（mergeRequires.checks: "required"）`;
  /** gh 在必需检查还没结束时合并的报错原文（merge-checks.test.ts 同一句）。 / gh's verbatim error when merging while a required check is unfinished (the same sentence as in merge-checks.test.ts). */
  const POLICY = "X Pull request #42 is not mergeable: the base branch policy prohibits the merge.";
  /** CI 的节奏：开 PR 后一分钟内 PR 上一个检查都没有（宽限期过了就当作没有 CI 去合并），聚合检查 check 第 90 秒才出现。 / CI's rhythm: no check at all on the PR for the first minute (after the grace period that reads as no CI and the merge is tried), the aggregate check shows up at 90 seconds. */
  const CHECK_APPEARS = 90_000;

  /**
   * 假时钟 + 真的 waitForChecks：d.now 和 waitForChecks 的 now / sleep 接同一个时钟，不真睡。
   * A fake clock with the real waitForChecks: d.now and waitForChecks's now / sleep share one clock, nothing really sleeps.
   */
  function withClock(f: ReturnType<typeof fakeDeps>) {
    let t = 0;
    const c = {
      now: () => t,
      /** 不经过 Promise 把时钟往前拨（合并要花一点时间）。 / Moves the clock forward without a Promise (merging takes a moment). */
      tick: (ms: number) => void (t += ms),
      sleep: async (ms: number) => void (t += ms),
    };
    f.d.now = c.now;
    f.d.sleep = c.sleep;
    f.d.waitForChecks = (forge, pr, req, o) => waitForChecks(forge, pr, req, { ...o, now: c.now, sleep: c.sleep });
    return c;
  }

  /** 聚合检查 check 在 CI_DONE 时通过：之前要么不存在（appearAt 之前），要么还在跑。 / The aggregate check passes at CI_DONE: before that it doesn't exist yet (until appearAt) or is still running. */
  const check = (now: () => number, ciDone: number, appearAt = 0): PrCheck[] =>
    now() < appearAt ? [] : [{ name: "check", state: now() >= ciDone ? "pass" : "pending" }];

  it("名单只有聚合检查 check、PR 上先没有 check、门槛已过 → 不合并、一直等，check 出现并通过后才合并成功", async () => {
    const f = fakeDeps({ checks: "required" });
    f.d.mergeRequires = { checks: "required", timeoutMinutes: 45 };
    const calls = withRequiredNames(f, ["check"]);
    const c = withClock(f);
    // CI 要 25 分钟左右：聚合检查 check 在那之前根本不存在（它 needs 别的 job）。 / CI takes about 25 minutes: the aggregate check doesn't exist before then (it needs other jobs).
    const CI_DONE = 25 * 60_000;
    f.d.forge.prChecks = () => check(c.now, CI_DONE, CI_DONE);
    let rebaseCalls = 0;
    const r = await mergeWhenReady({ ...args, rebase: async () => (rebaseCalls++, ok) }, f.d);
    expect(r).toBe("merged");
    // 等待期间一次都没试合并；check 出现并正好合并一次。 / Not one merge attempt while waiting; exactly one after check shows up and passes.
    expect(merges(f)).toEqual(["mergePr 42 squash"]);
    expect(f.left).toEqual([]);
    expect(rebaseCalls).toBe(0);
    expect(c.now()).toBe(CI_DONE);
    expect(c.now()).toBeLessThan(45 * 60_000);
    expect(f.logs).toEqual(["  ⧗ #7 等 PR #42 上的检查（最多 45 分钟，不占空位）"]);
    expect(f.warns).toEqual([]);
    expect(calls.length).toBeGreaterThan(1);
  });

  it("名单读不到（null）：第一次合并被挡回（check 还在跑）→ 回去等（议题不占空位）→ 通过后第二次合并成功", async () => {
    const f = fakeDeps({ checks: "required", merges: [POLICY, true] });
    f.d.mergeRequires = { checks: "required", timeoutMinutes: 45 };
    const calls = withRequiredNames(f, null);
    const c = withClock(f);
    const CI_DONE = 25 * 60_000;
    f.d.forge.prChecks = () => check(c.now, CI_DONE, CHECK_APPEARS);
    // 第一次合并：平台想了一下才挡回（期间 check 出现了）。 / The first merge: the host takes a moment before rejecting it (check shows up meanwhile).
    const inner = f.d.forge.mergePr.bind(f.d.forge);
    let blocked = true;
    f.d.forge.mergePr = (pr, method) => {
      if (blocked) {
        blocked = false;
        c.tick(30_000);
      }
      return inner(pr, method);
    };
    expect(await mergeWhenReady(args, f.d)).toBe("merged");
    expect(merges(f)).toEqual(["mergePr 42 squash", "mergePr 42 squash"]);
    expect(f.left).toEqual([]);
    expect(c.now()).toBe(CI_DONE);
    // 回去等的那一轮照样完整让位。 / The resumed wait is one full off-slot round too.
    expect(f.events).toEqual([...SLOT.slice(0, 4), ...SLOT.slice(4), "mergePr 42 squash", ...SLOT, "mergePr 42 squash"]);
    expect(f.warns).toEqual([WARN_UNREADABLE]);
    expect(calls.length).toBeGreaterThan(1);
    // 回去等用的截止时间是第一次开始等（t = 0）算下的：过去 90 秒后还剩 44 分钟（向上取整）。 / The resumed wait keeps the deadline fixed when the first began (t = 0): 44 minutes left after 90 seconds (rounded up).
    expect(f.logs).toEqual([
      "  ⧗ #7 等 PR #42 上的检查（最多 45 分钟，不占空位）",
      "  · #7 的 PR #42 上没有检查（没有 CI），只按门槛合并",
      "  ↻ #7 被分支保护挡回，必需检查还没结束，回去等",
      "  ⧗ #7 等 PR #42 上的检查（最多 44 分钟，不占空位）",
    ]);
  });

  it("名单读不到（null）、回去等之后 CI 超过共用的截止时间 → 按超时留 PR（不再是分支保护原因），不重新计时", async () => {
    const f = fakeDeps({ checks: "required", merges: [POLICY, true] });
    f.d.mergeRequires = { checks: "required", timeoutMinutes: 45 };
    withRequiredNames(f, null);
    const c = withClock(f);
    // CI 在第 46 分钟才好：从回去等那一刻（90 秒）重新算 45 分钟是等得到的，按第一次等待算下的截止时间（45 分钟）等不到。
    // CI is only good at minute 46: reachable if the 45 minutes restarted at the resumed wait (90 seconds), out of reach on the deadline fixed at the first wait (45 minutes).
    const CI_DONE = 46 * 60_000;
    f.d.forge.prChecks = () => check(c.now, CI_DONE, CHECK_APPEARS);
    const inner = f.d.forge.mergePr.bind(f.d.forge);
    f.d.forge.mergePr = (pr, method) => {
      c.tick(30_000);
      return inner(pr, method);
    };
    expect(await mergeWhenReady(args, f.d)).toBe("left");
    expect(merges(f)).toHaveLength(1);
    expect(f.left).toEqual([M.reasonChecksTimeout("- check", 45)]);
    expect(f.logs.slice(-2)).toEqual([
      "  ⧗ #7 等 PR #42 上的检查（最多 44 分钟，不占空位）",
      "  ◐ #7 PR 上的检查超时没跑完，留 PR #42",
    ]);
    expect(f.logs).not.toContainEqual(expect.stringContaining("被分支保护挡住，留 PR"));
    expect(c.now()).toBe(45 * 60_000);
  });
});

describe("英文文案", () => {
  it("main-broken 挡合并：PR 评论的原因和终端那行都是英文", async () => {
    setTermLanguage("en", {});
    const en = messages("en");
    const f = fakeDeps({ hold: () => ({ blocker: 31 }) });
    f.d.M = en;
    const r = await mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } }, f.d);
    expect(r).toBe("left");
    expect(f.left).toEqual([en.reasonMainBroken(31)]);
    expect(f.logs).toEqual([`  ⧗ #7 waiting for checks on PR #42 (up to 30 minutes, not holding a slot)`, "  ◐ #7 the fallback full test on main failed; waiting for #31 to be fixed; PR #42 left open"]);
    expect(en.reasonMainBrokenUnknown("x")).not.toMatch(/[一-鿿]/);
  });

  it("human-merge 挡合并：PR 评论的原因和终端那行都是英文，标签名照写", async () => {
    setTermLanguage("en", {});
    const en = messages("en");
    const f = fakeDeps({ humanMerge: () => ({ label: "sandcastle:human-merge" }) });
    f.d.M = en;
    const r = await mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } }, f.d);
    expect(r).toBe("left");
    expect(f.left).toEqual([en.reasonHumanMerge("sandcastle:human-merge")]);
    expect(f.logs).toEqual([`  ⧗ #7 waiting for checks on PR #42 (up to 30 minutes, not holding a slot)`, "  ◐ #7 the ticket carries the sandcastle:human-merge label; PR #42 left open"]);
    expect(en.reasonHumanMergeUnknown("x")).not.toMatch(/[一-鿿]/);
  });

  it("PR 上的 human-merge 标签和打回信号挡合并（#913）：四条新文案中英齐全、英文不带中文", async () => {
    setTermLanguage("en", {});
    const en = messages("en");
    const f = fakeDeps({ humanMerge: () => ({ label: "sandcastle:human-merge", on: "pr" }) });
    f.d.M = en;
    const r = await mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } }, f.d);
    expect(r).toBe("left");
    expect(f.left).toEqual([en.reasonHumanMergePr("sandcastle:human-merge")]);
    expect(f.logs).toEqual([`  ⧗ #7 waiting for checks on PR #42 (up to 30 minutes, not holding a slot)`, "  ◐ #7 the PR carries the sandcastle:human-merge label; PR #42 left open"]);
    expect(en.reasonHumanMergePrUnknown("x")).not.toMatch(/[一-鿿]/);
    expect(en.reasonSendBack("alice")).not.toMatch(/[一-鿿]/);
    // 留 PR 的评论不能以 /sandcastle 开头，否则会被下一轮当成打回、自己触发自己。
    // The leave-PR comment must not start with /sandcastle, or the next pass reads it back as a send-back, triggering itself.
    expect(en.reasonSendBack("alice").startsWith("/sandcastle")).toBe(false);
    expect(en.reasonSendBackUnknown("x")).not.toMatch(/[一-鿿]/);
  });

  it("外部额度：检查没跑成留给人的原因是英文（#392）", async () => {
    setTermLanguage("en", {});
    const en = messages("en");
    const noRebase = async () => {
      throw new Error("不该走 rebase");
    };
    const f = fakeDeps({ wait: { ok: false, why: "fail", checks: [quotaCheck] } });
    f.d.M = en;
    await mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: noRebase }, f.d);
    expect(f.left).toEqual([en.reasonChecksQuota(`- build (https://ci/9): ${QUOTA_NOTE}`)]);
    expect(en.reasonChecksQuota("- x")).not.toMatch(/[一-鿿]/);
  });

  it("被分支保护挡回、必需检查还没结束时回去等的终端行是英文、不带中文；超时留 PR 的原因也是英文（#1426）", async () => {
    setTermLanguage("en", {});
    const en = messages("en");
    const f = fakeDeps({ checks: "required", merges: [PROTECTED, true] });
    f.d.M = en;
    // 时钟钉在 0：回去等那行写剩几分钟，不受真实时间跨分钟影响。 / The clock is pinned at 0: the resumed-wait line prints the minutes left, unaffected by the real clock crossing a minute.
    f.d.now = () => 0;
    withRequiredNames(f, ["check"]);
    f.d.forge.prChecks = () => [{ name: "check", state: "pending" }];
    waitRounds(f, ok, { ok: false, why: "timeout", checks: [{ name: "check", state: "pending" }] });
    const r = await mergeWhenReady({ issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => { throw new Error("不该走 rebase"); } }, f.d);
    expect(r).toBe("left");
    expect(f.left).toEqual([en.reasonChecksTimeout("- check", 30)]);
    expect(f.logs).toEqual([
      "  ⧗ #7 waiting for checks on PR #42 (up to 30 minutes, not holding a slot)",
      "  ↻ #7 blocked by branch protection while required checks are still running; waiting again",
      "  ⧗ #7 waiting for checks on PR #42 (up to 30 minutes, not holding a slot)",
      "  ◐ #7 checks on the PR still running at the deadline; PR #42 left open",
    ]);
    expect(f.logs.join("\n")).not.toMatch(/[一-鿿]/);
  });

  it("required 模式读不到必需检查名单：两种提示都是英文、不带中文", async () => {
    setTermLanguage("en", {});
    const en = messages("en");
    const args = { issueId: "7", pr: "42", chainOk: true, brokenOut: "", rebase: async () => ok };
    const unreadable = fakeDeps({ checks: "required" });
    unreadable.d.baseBranch = "main";
    unreadable.d.forge.requiredCheckNames = () => null;
    const opts: (ChecksWaitOptions | undefined)[] = [];
    unreadable.d.waitForChecks = async (_forge, _pr, _req, o) => {
      opts.push(o);
      return ok;
    };
    await mergeWhenReady(args, unreadable.d);
    expect(opts[0]?.requiredNames?.()).toBeNull();
    expect(unreadable.warns).toEqual([
      `  ⚠ Can't read the target branch's protection rules (not protected, or no permission to read them); judging by the required checks already on the PR (mergeRequires.checks: "required")`,
    ]);
    resetMergeFlowWarnings();
    const unsupported = fakeDeps({ checks: "required" });
    unsupported.d.baseBranch = "main";
    await mergeWhenReady(args, unsupported.d);
    expect(unsupported.warns).toEqual([
      `  ⚠ The forge can't read the branch protection's required-check list; judging by the required checks already on the PR (mergeRequires.checks: "required")`,
    ]);
  });
});
