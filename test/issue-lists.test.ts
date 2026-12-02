// issue-lists：列票结果的本地分组与筛选（#524）。
// 按标签的 issue 列表接口有延迟（GitHub 的 label 索引不是严格实时），两次列票会看到同一张票的不同标签状态：
// plan 先后取 candidates（排除 pr-open）和 waiting（带 pr-open）时，一张刚打上 / 去掉 pr-open 的票可能同时
// 出现在两边，于是「被自己挡住」；带 pr-open 的票也可能整张从列表里消失，PR 上的 /sandcastle 打回没人接。
// 修法是一次列出 picked 的票、在这里按标签分组（两边视图一致），打回候选再从开着的 PR 列表补一条路径。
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
  it("同一张票带 pr-open 时只进 waiting、不进 candidates，不会被自己挡住（AC1）", () => {
    const { candidates, waiting } = splitPicked([issue(509, [L.picked, L.prepped, L.prOpen])], L);
    expect(candidates.map((i) => i.number)).toEqual([]);
    expect(waiting.map((i) => i.number)).toEqual([509]);
  });

  it("不带 pr-open、带 prepped 的只进 candidates；两张票改同一个文件也不再互相来自两次列表（AC1）", () => {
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
  it("标签列表漏掉的 pr-open 票，靠开着的 sandcastle/issue-<n> PR 也能成为候选（AC2）", () => {
    // #510 身上有 sandcastle:pr-open，但标签列表持续不返回它（#524 的表现之一）
    expect(reopenCandidates([], [issue(510, [L.picked, L.prepped, L.prOpen])], [{ id: "522", branch: "sandcastle/issue-510" }], L)).toEqual([510]);
  });

  it("PR 路径找到的票不在 picked 列表里、或不带 pr-open、或带 stuck 时不返回", () => {
    const prs = [
      { id: "1", branch: "sandcastle/issue-501" },
      { id: "2", branch: "sandcastle/issue-502" },
      { id: "3", branch: "sandcastle/issue-503" },
    ];
    // 501 不在 picked（scope 外，ADR 0014）；502 已回流、去掉了 pr-open；503 带 stuck
    const picked = [issue(502, [L.picked, L.prepped]), issue(503, [L.picked, L.prepped, L.prOpen, L.stuck])];
    expect(reopenCandidates([], picked, prs, L)).toEqual([]);
  });

  it("别的分支名忽略；两路重复的票号去重并升序", () => {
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
});
