// closed-this-run：本次运行里已合并 / 已认定关闭的议题号集合，以及合并后主动关议题的纯逻辑（#519）。
// forge 的列表 / 搜索索引有滞后——PR 正文 `closes #n` 关议题是异步的，下一轮调度仍可能把刚合并的议题列成 OPEN，
// 结果刚合并的议题又占一个空位、白跑一次 implement。控制进程在内存里记住本次运行已合并的议题，唯一的列议题入口
// 统一过滤；合并成功后由控制进程主动关议题，不再只依赖 forge 的 `closes` 关键字（GitLab 的 closeIssue 是先评论
// 再关、已关闭时会多一条评论，所以先查 issueState 再关，不靠吞错误）。
// 集合只在内存、不落盘（ADR 0009，本地状态可丢：丢了最多多问一次 issueState，行为退回现状），也只管本进程
// （ADR 0014，多控制进程时别的进程靠 forge 状态兜底）。
// closed-this-run: the set of ticket numbers merged / confirmed closed during this run, plus the pure logic for closing
// a ticket right after its merge (#519).
// The forge's listing / search index lags — closing via the PR body's `closes #n` is asynchronous, so the next
// scheduling pass can still list a just-merged ticket as OPEN, and the freshly merged ticket then wastes a slot and an
// implement session. The control process keeps them in memory and the single ticket-listing entry point filters them
// out; after a successful merge the control process closes the issue itself instead of relying only on the forge's
// `closes` keyword (GitLab's closeIssue comments before closing and would leave an extra comment on an already-closed
// ticket, so the state is queried first rather than relying on swallowed errors).
// The set is memory-only (ADR 0009, local state is disposable: losing it costs at most one extra issueState query,
// falling back to current behaviour) and per-process (ADR 0014: other control processes fall back to forge state).

import { describe, expect, it } from "vitest";
import { closeAfterMerge, createClosedThisRun } from "../src/closed-this-run.ts";
import { messages } from "../src/i18n.ts";
import type { IssueState } from "../src/forge.ts";

const comment = messages("zh").mergedClosed("#517");

/** 照 test/merge-checks.test.ts 的 fakeForge：按序回放，回放完重复最后一个；Error 抛出。 / Like fakeForge in test/merge-checks.test.ts: replays in order, repeats the last, throws Errors. */
function fakeForge(...rounds: (IssueState | Error)[]) {
  const stateCalls: string[] = [];
  const closeCalls: [string, string][] = [];
  return {
    stateCalls,
    closeCalls,
    issueState(id: string) {
      stateCalls.push(id);
      const r = rounds.length > 1 ? rounds.shift()! : rounds[0];
      if (r instanceof Error) throw r;
      return r;
    },
    closeIssue(id: string, c: string) {
      closeCalls.push([id, c]);
    },
  };
}

describe("note / filterOpen", () => {
  it("forge 仍把已合并的议题列成 OPEN 时，listIssues 的结果经 filterOpen 不含它（AC1）", () => {
    const run = createClosedThisRun();
    run.note("514");
    const listed = [
      { number: 500, title: "a", labels: [] },
      { number: 514, title: "刚合并的议题", labels: [] },
      { number: 520, title: "b", labels: [] },
    ];
    expect(run.has("514")).toBe(true);
    expect(run.filterOpen(listed).map((i) => i.number)).toEqual([500, 520]);
  });

  it("没记过的议题不受影响，集合按字符串编号区分", () => {
    const run = createClosedThisRun();
    run.note("51");
    expect(run.has("51")).toBe(true);
    expect(run.has("514")).toBe(false);
    expect(run.filterOpen([{ number: 514 }]).map((i) => i.number)).toEqual([514]);
  });
});

describe("closeAfterMerge", () => {
  it("关议题评论的中英文案都带上 PR 号", () => {
    expect(messages("zh").mergedClosed("#517")).toContain("#517");
    expect(messages("zh").mergedClosed("#517")).toContain("关闭本议题");
    expect(messages("en").mergedClosed("#517")).toContain("#517");
    expect(messages("en").mergedClosed("#517")).toContain("closed this ticket");
  });

  it("合并到集成分支的关议题评论（mergedTo）中英文案都带分支名、PR 号和 promote 命令（AC1）", () => {
    expect(messages("zh").mergedTo("develop", "#517")).toContain("已合并到");
    expect(messages("zh").mergedTo("develop", "#517")).toContain("develop");
    expect(messages("zh").mergedTo("develop", "#517")).toContain("#517");
    expect(messages("zh").mergedTo("develop", "#517")).toContain("sandpipe promote develop");
    expect(messages("en").mergedTo("develop", "#517")).toContain("develop");
    expect(messages("en").mergedTo("develop", "#517")).toContain("#517");
    expect(messages("en").mergedTo("develop", "#517")).toContain("sandpipe promote develop");
  });

  it("issueState=open：调一次 closeIssue、带关议题评论，返回 closed（AC2）", () => {
    const forge = fakeForge("open");
    const r = closeAfterMerge(forge, "514", comment);
    expect(r).toEqual({ closed: true });
    expect(forge.stateCalls).toEqual(["514"]);
    expect(forge.closeCalls).toEqual([["514", comment]]);
  });

  it("issueState=closed：不调 closeIssue，返回 closed: false（AC2）", () => {
    const forge = fakeForge("closed");
    const r = closeAfterMerge(forge, "514", comment);
    expect(r).toEqual({ closed: false });
    expect(forge.closeCalls).toEqual([]);
  });

  it("issueState=missing 也跳过，不把查不到的议题喂给 closeIssue", () => {
    const forge = fakeForge("missing");
    expect(closeAfterMerge(forge, "514", comment)).toEqual({ closed: false });
    expect(forge.closeCalls).toEqual([]);
  });

  it("issueState 抛错：当作没关，照常关议题（AC2）", () => {
    const forge = fakeForge(new Error("HTTP 504"), "open");
    const r = closeAfterMerge(forge, "514", comment);
    expect(r).toEqual({ closed: true });
    expect(forge.closeCalls).toEqual([["514", comment]]);
  });

  it("closeIssue 抛错不抛出去，返回带 warn 的结果（AC2）", () => {
    const forge = fakeForge("open");
    forge.closeIssue = () => {
      throw new Error("gh failed");
    };
    const r = closeAfterMerge(forge, "514", comment);
    expect(r.closed).toBe(false);
    expect(String(r.warn)).toContain("gh failed");
  });
});
