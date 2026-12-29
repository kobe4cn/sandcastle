// issue-lists：列议题结果的本地分组与筛选（#524）。
// 按标签的 issue 列表接口有延迟（GitHub 的 label 索引不是严格实时），两次列议题会看到同一个议题的不同标签状态：
// plan 先后取 candidates（排除 pr-open）和 waiting（带 pr-open）时，一个刚打上 / 去掉 pr-open 的议题可能同时
// 出现在两边，于是「被自己挡住」；带 pr-open 的议题也可能整个从列表里消失，PR 上的 /sandcastle 打回没人接。
// 修法是一次列出 picked 的议题、在这里按标签分组（两边视图一致），打回候选再从开着的 PR 列表补一条路径。
// issue-lists: local grouping and filtering of ticket listings (#524).
// The label-based issue listing lags (GitHub's label index isn't strictly real-time), so two listings can see the same
// ticket with different labels: when plan fetches candidates (pr-open excluded) and waiting (pr-open) one after the
// other, a ticket whose pr-open was just added / removed can appear on both sides and block itself; a pr-open ticket can
// also drop out of the listing entirely, leaving the /sandcastle send-back on its PR unhandled. The fix lists the picked
// tickets once and groups them here by label (one consistent view), and send-back candidates additionally come from the
// open-PR listing.
import { describe, expect, it } from "vitest";
import { freshSendBacks, reopenCandidates, splitPicked } from "../src/issue-lists.ts";
import type { ForgeIssue, ForgePr } from "../src/forge.ts";
import { judgeQueue, type QueueCtx, type QueueDeps } from "../src/queue-snapshot.ts";

const L = { picked: "Sandcastle", prepped: "sandcastle:prepped", prOpen: "sandcastle:pr-open", stuck: "sandcastle:stuck", needsTriage: "needs-triage" };

const issue = (number: number, labels: string[]): ForgeIssue => ({ number, title: `t${number}`, body: "", labels, updatedAt: "", author: { login: "alice", bot: false } });

const pr = (over: Partial<ForgePr> = {}): ForgePr => ({
  id: "522",
  open: true,
  branch: "sandcastle/issue-510",
  fromFork: false,
  reviews: [],
  comments: [],
  lastCommitAt: "2026-12-01T00:00:00Z",
  ...over,
});

describe("splitPicked", () => {
  it("同一个议题带 pr-open 时只进 waiting、不进 candidates，不会被自己挡住（AC1）", () => {
    const { candidates, waiting } = splitPicked([issue(509, [L.picked, L.prepped, L.prOpen])], L);
    expect(candidates.map((i) => i.number)).toEqual([]);
    expect(waiting.map((i) => i.number)).toEqual([509]);
  });

  it("不带 pr-open、带 prepped 的只进 candidates；两个议题改同一个文件也不再互相来自两次列表（AC1）", () => {
    const { candidates, waiting } = splitPicked(
      [issue(509, [L.picked, L.prepped]), issue(510, [L.picked, L.prepped, L.prOpen])],
      L,
    );
    expect(candidates.map((i) => i.number)).toEqual([509]);
    expect(waiting.map((i) => i.number)).toEqual([510]);
  });

  it("stuck / needsTriage / 没有 prepped 的不进 candidates，也不进 waiting", () => {
    const { candidates, waiting } = splitPicked(
      [
        issue(1, [L.picked, L.prepped, L.stuck]),
        issue(2, [L.picked, L.prepped, L.needsTriage]),
        issue(3, [L.picked]),
      ],
      L,
    );
    expect(candidates.map((i) => i.number)).toEqual([]);
    expect(waiting.map((i) => i.number)).toEqual([]);
  });
});

describe("reopenCandidates", () => {
  it("标签列表漏掉的 pr-open 议题，靠开着的 sandcastle/issue-<n> PR 也能成为候选（AC2）", () => {
    // #510 身上有 sandcastle:pr-open，但标签列表持续不返回它（#524 的表现之一）
    expect(reopenCandidates([], [issue(510, [L.picked, L.prepped, L.prOpen])], [{ id: "522", branch: "sandcastle/issue-510" }], L)).toEqual([510]);
  });

  it("PR 路径找到的议题不在 picked 列表里、或不带 pr-open、或带 stuck 时不返回", () => {
    const prs = [
      { id: "1", branch: "sandcastle/issue-501" },
      { id: "2", branch: "sandcastle/issue-502" },
      { id: "3", branch: "sandcastle/issue-503" },
    ];
    // 501 不在 picked（scope 外，ADR 0014）；502 已回流、去掉了 pr-open；503 带 stuck
    const picked = [issue(502, [L.picked, L.prepped]), issue(503, [L.picked, L.prepped, L.prOpen, L.stuck])];
    expect(reopenCandidates([], picked, prs, L)).toEqual([]);
  });

  it("别的分支名忽略；两路重复的议题号去重并升序", () => {
    const prs = [
      { id: "9", branch: "feature/other" },
      { id: "10", branch: "sandcastle/issue-524x" },
      { id: "11", branch: "sandcastle/issue-524" },
    ];
    expect(reopenCandidates([issue(520, [L.prOpen])], [issue(524, [L.picked, L.prOpen])], prs, L)).toEqual([520, 524]);
  });
});

describe("freshSendBacks", () => {
  const author = { login: "kobe", bot: false };

  it("/sandcastle 评论晚于分支最新提交时返回这条，早于时不返回（AC2）", () => {
    const fresh = pr({ comments: [{ body: "/sandcastle 打回：文案要改", author, at: "2026-12-02T00:00:00Z" }] });
    expect(freshSendBacks(fresh, "/sandcastle")).toEqual([{ author, at: "2026-12-02T00:00:00Z" }]);
    const stale = pr({ comments: [{ body: "/sandcastle 旧意见", author, at: "2026-11-30T00:00:00Z" }] });
    expect(freshSendBacks(stale, "/sandcastle")).toEqual([]);
  });

  it("Request changes 的 review、以及正文以 command 开头的 review 同样算打回信号；别的评论不算", () => {
    const signals = pr({
      reviews: [
        { changesRequested: true, body: "", at: "2026-12-02T00:00:00Z", author },
        { changesRequested: false, body: "/sandcastle 重做", at: "2026-12-02T00:00:00Z", author },
        { changesRequested: false, body: "LGTM", at: "2026-12-02T00:00:00Z", author },
      ],
      comments: [{ body: "普通评论", author, at: "2026-12-02T00:00:00Z" }],
    });
    expect(freshSendBacks(signals, "/sandcastle").map((s) => s.author.login)).toEqual(["kobe", "kobe"]);
  });

  // rebase 补救 force-push 后 lastCommitAt 变成 rebase 提交的时间，push 前发的打回按旧口径成了旧信号（#914）；
  // 宿主机 push 前发的 rebase-from 标记把截止时间拉回 push 前，等 CI / rebase 期间的打回照样算新。
  // After a rebase rescue force-push, lastCommitAt becomes the rebased commit's time and send-backs posted before
  // the push look stale under the plain rule (#914); a rebase-from marker posted by the host before the push pulls
  // the cutoff back, so send-backs left while CI / the rebase ran still count as fresh.
  it("宿主机在 force-push 前发的 rebase-from 标记让 push 前的打回也算新（AC1）", () => {
    const marked = pr({
      lastCommitAt: "2026-12-02T00:00:00Z", // force-push 后 rebase 提交的时间
      comments: [
        { body: "<!-- sandcastle:rebase-from last=2026-12-01T00:00:00Z -->\nSandcastle 准备 rebase 并 force-push。", author: { login: "host", bot: false }, at: "2026-12-02T00:05:00Z" },
        { body: "/sandcastle 打回：等 CI 期间发的", author, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(freshSendBacks(marked, "/sandcastle", ["host"])).toEqual([{ author, at: "2026-12-01T12:00:00Z" }]);
  });

  it("标记评论早于分支最新提交（revise 已推新提交）时失效，旧打回不复活（AC2）", () => {
    const expired = pr({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [
        { body: "<!-- sandcastle:rebase-from last=2026-12-01T00:00:00Z -->", author: { login: "host", bot: false }, at: "2026-12-01T00:00:00Z" },
        { body: "/sandcastle 旧意见", author, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(freshSendBacks(expired, "/sandcastle", ["host"])).toEqual([]);
  });

  it("非宿主机写的标记被忽略，伪造的标记不能让旧打回复活（AC2）", () => {
    const forged = pr({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [
        { body: "<!-- sandcastle:rebase-from last=2026-12-01T00:00:00Z -->", author, at: "2026-12-02T00:05:00Z" }, // 作者不在 hostLogins 里
        { body: "/sandcastle 旧意见", author, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(freshSendBacks(forged, "/sandcastle", ["host"])).toEqual([]);
  });

  it("宿主机 login 不区分大小写（同 bodiesBy 的口径）", () => {
    const marked = pr({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [
        { body: "<!-- sandcastle:rebase-from last=2026-12-01T00:00:00Z -->", author: { login: "host", bot: false }, at: "2026-12-02T00:05:00Z" },
        { body: "/sandcastle 打回", author, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(freshSendBacks(marked, "/sandcastle", ["HOST"])).toEqual([{ author, at: "2026-12-01T12:00:00Z" }]);
  });

  it("last 不是 ISO 时间格式的标记被忽略，不 fail-open 成全部算新", () => {
    const bad = pr({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [
        // last 少了 Z、不是 freshSendBacks 认的 ISO 写法，但按字符串排序会排到 lastCommitAt 和旧打回之前：
        // 去掉 ISO 校验它就会被选成截止时间、旧打回复活，用例打红（截止时间取 min，排序在后的值选不中）。
        { body: "<!-- sandcastle:rebase-from last=2026-12-01T00:00:00 -->", author: { login: "host", bot: false }, at: "2026-12-02T00:05:00Z" },
        { body: "/sandcastle 旧意见", author, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(freshSendBacks(bad, "/sandcastle", ["host"])).toEqual([]);
  });

  it("多条有效标记取最小的 last，两个标记窗口里的打回也算新", () => {
    const multi = pr({
      lastCommitAt: "2026-12-03T00:00:00Z",
      comments: [
        { body: "<!-- sandcastle:rebase-from last=2026-12-02T00:00:00Z -->", author: { login: "host", bot: false }, at: "2026-12-03T00:05:00Z" },
        { body: "<!-- sandcastle:rebase-from last=2026-12-01T00:00:00Z -->", author: { login: "host", bot: false }, at: "2026-12-03T00:06:00Z" },
        { body: "/sandcastle 打回", author, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(freshSendBacks(multi, "/sandcastle", ["host"]).map((s) => s.at)).toEqual(["2026-12-01T12:00:00Z"]);
  });

  it("不传 hostLogins 时行为不变：PR 上有标记也仍按 lastCommitAt 筛（AC3）", () => {
    const marked = pr({
      lastCommitAt: "2026-12-02T00:00:00Z",
      comments: [
        { body: "<!-- sandcastle:rebase-from last=2026-12-01T00:00:00Z -->", author: { login: "host", bot: false }, at: "2026-12-02T00:05:00Z" },
        { body: "/sandcastle 旧意见", author, at: "2026-12-01T12:00:00Z" },
      ],
    });
    expect(freshSendBacks(marked, "/sandcastle")).toEqual([]);
  });
});

// —— 卡住恢复链（#1231）：沙箱出错卡住的议题，去掉 stuck 标签后下一轮重新调度 ——
// —— The stuck-recovery chain (#1231): a ticket stuck on a sandbox error reschedules once the stuck label comes off ——

/** judgeQueue 的全放行假依赖：按编号排序、议题开着、无冲突——只看 candidates 进来能不能判成 scheduled。 / An all-pass fake deps for judgeQueue: sorted by number, ticket open, no conflicts — only whether a candidate reads as scheduled. */
const queueDeps: QueueDeps<ForgeIssue> = {
  sort: (a, b) => a.number - b.number,
  isCancelled: () => false,
  untrusted: () => false,
  missingBlockers: () => [],
  openBlockers: () => [],
  files: () => [],
  issueState: () => "open",
  resolveTarget: () => "main",
  dependencyCheck: () => undefined,
};

/** judgeQueue 的判定环境：没人占文件、没人等审、没人在跑。 / judgeQueue's context: no file claims, nothing awaiting review, nothing running. */
const queueCtx: QueueCtx = { taken: new Map(), awaitingReview: new Set(), running: new Set(), quiet: false };

describe("卡住恢复链（#1231）", () => {
  it("沙箱出错卡住的议题连续两轮都被排除：没去 stuck 标签，下一轮一直跳过（验收标准 3）", () => {
    // 要人决定与沙箱出错在调度侧是同一条链：控制器只看 stuck 标签，带 prepped + stuck 就进不了 candidates。
    // / The needs-a-decision and sandbox-error paths share one scheduling link: the controller only reads the stuck
    // label, and prepped + stuck never reaches candidates.
    const stuckIssue = issue(1231, [L.picked, L.prepped, L.stuck]);
    for (const round of [1, 2]) {
      const { candidates, waiting } = splitPicked([stuckIssue], L);
      expect(candidates, `第 ${round} 轮`).toEqual([]);
      expect(waiting, `第 ${round} 轮`).toEqual([]);
    }
  });

  it("第三轮去掉 stuck 后进 candidates，judgeQueue 判为 scheduled——下一轮重新调度（验收标准 3）", () => {
    const { candidates, waiting } = splitPicked([issue(1231, [L.picked, L.prepped])], L);
    expect(candidates.map((i) => i.number)).toEqual([1231]);
    expect(waiting).toEqual([]);
    // 进 candidates 只是回到队列：再过一遍调度判定（空位有一个、议题开着）才真的判为 scheduled。
    // / Reaching candidates only re-enters the queue: another scheduling pass (one slot free, ticket open) is what
    // actually reads scheduled.
    const verdicts = judgeQueue(candidates, 1, queueDeps, queueCtx);
    expect(verdicts).toEqual([{ issue: candidates[0], state: "scheduled" }]);
  });
});
