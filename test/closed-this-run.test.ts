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
import { closeAfterMerge, closedGuard, clearClosedLabels, CLOSED_MID_RUN, createClosedThisRun, isClosedNow } from "../src/closed-this-run.ts";
import { messages } from "../src/i18n.ts";
import type { IssueState } from "../src/forge.ts";
import { type MergeFlowDeps, mergeWhenReady } from "../src/merge-flow.ts";
import { withMergeEvents } from "../src/events.ts";
import { setTermLanguage } from "../src/term.ts";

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

// #1232：等 CI / 合并期间人手动合并了 PR 或关了议题的收尾守卫。判断全部抽在这个模块（main.ts 有顶层副作用不能
// import），守卫包在 main.ts 传给 mergeWhenReady 的 rebase / leave 回调外面（merge-flow.ts 的形状不能改，ADR 0003）。
// #1232: the finish guard for a ticket a human merged / closed by hand while CI or the merge ran. All the judgement
// lives in this module (main.ts has top-level side effects and can't be imported); the guard wraps the rebase / leave
// callbacks main.ts hands mergeWhenReady (merge-flow.ts's shape can't change, ADR 0003).
describe("isClosedNow（#1232）", () => {
  it("issueState=closed 才算已关，open 算没关", () => {
    expect(isClosedNow(fakeForge("closed"), "514")).toBe(true);
    expect(isClosedNow(fakeForge("open"), "514")).toBe(false);
  });

  it("missing 和查询抛错都当没关（fail-open 只用在「要不要跳过收尾」这一件事上）", () => {
    expect(isClosedNow(fakeForge("missing"), "514")).toBe(false);
    expect(isClosedNow(fakeForge(new Error("HTTP 504: Gateway Timeout")), "514")).toBe(false);
  });
});

/** clearClosedLabels 用的假 forge：按标签回放列表，removeLabel 记账、可按议题拒绝。 / A fake forge for clearClosedLabels: replays lists per label, records removeLabel and can refuse per ticket. */
function labelForge(labels: Record<string, (string | number)[] | Error>, failRemove?: (id: string, label: string) => boolean) {
  const removes: [string, string][] = [];
  return {
    removes,
    listClosedIssueNumbers(label: string) {
      const r = labels[label];
      if (r instanceof Error) throw r;
      return [...r];
    },
    removeLabel(id: string, label: string) {
      if (failRemove?.(id, label)) throw new Error(`gh: could not remove label from #${id}`);
      removes.push([id, label]);
    },
  };
}

describe("clearClosedLabels（#1232）", () => {
  const six = ["sandcastle:prepped", "sandcastle:pr-open", "sandcastle:merging", "sandcastle:reviewed", "sandcastle:stuck", "sandcastle:waiting-main"];

  it("只摘已关议题的状态标签，decided / flaky 不在查询列表里", () => {
    const forge = labelForge({ "sandcastle:prepped": [514, "520"], "sandcastle:reviewed": [] });
    const r = clearClosedLabels(forge, six);
    expect(r.map((x) => x.label)).toEqual(six);
    expect(r.find((x) => x.label === "sandcastle:prepped")).toEqual({ label: "sandcastle:prepped", cleared: ["#514", "#520"], warns: [] });
    expect(r.find((x) => x.label === "sandcastle:reviewed")).toEqual({ label: "sandcastle:reviewed", cleared: [], warns: [] });
    expect(forge.removes).toEqual([["514", "sandcastle:prepped"], ["520", "sandcastle:prepped"]]);
  });

  it("一个标签查询失败记一条 warn、继续查下一个，不抛出", () => {
    const forge = labelForge({ "sandcastle:merging": new Error("HTTP 504"), "sandcastle:reviewed": [601] });
    const r = clearClosedLabels(forge, ["sandcastle:merging", "sandcastle:reviewed"]);
    expect(r[0]).toEqual({ label: "sandcastle:merging", cleared: [], warns: [{ out: "Error: HTTP 504" }] });
    expect(r[1]).toEqual({ label: "sandcastle:reviewed", cleared: ["#601"], warns: [] });
    expect(forge.removes).toEqual([["601", "sandcastle:reviewed"]]);
  });

  it("removeLabel 失败记 warn（带议题号），同标签的其他议题照常摘", () => {
    const forge = labelForge({ "sandcastle:stuck": [700, 701] }, (id) => id === "700");
    const r = clearClosedLabels(forge, ["sandcastle:stuck"]);
    expect(r[0].cleared).toEqual(["#701"]);
    expect(r[0].warns).toEqual([{ id: "700", out: "Error: gh: could not remove label from #700" }]);
    expect(forge.removes).toEqual([["701", "sandcastle:stuck"]]);
  });
});

describe("closedGuard（#1232）", () => {
  it("已关：rebase 不调 fn、返回 ok:false；leave 不调 fn；onClosed 两次撞上都只调一次", async () => {
    const onClosed: number[] = [];
    const guard = closedGuard(
      () => true,
      () => onClosed.push(1),
    );
    let rebased = 0;
    const rr = await guard.rebase(async () => {
      rebased++;
      return { ok: true };
    })();
    expect(rr).toEqual({ ok: false, reason: CLOSED_MID_RUN });
    expect(rebased).toBe(0);
    let left = 0;
    guard.leave((reason: string, ev: { phase: string } | null) => {
      left++;
      expect(reason).toBe("合并失败");
      expect(ev).toEqual({ phase: "merge" });
    })("合并失败", { phase: "merge" });
    guard.leave(() => left++)();
    expect(left).toBe(0);
    expect(onClosed).toEqual([1]);
  });

  it("没关：rebase、leave 原样透传（返回值和参数原封不动），onClosed 不调", async () => {
    const guard = closedGuard(
      () => false,
      () => {
        throw new Error("不该调 onClosed");
      },
    );
    const rr = await guard.rebase(async () => ({ ok: false, reason: "还是冲突", held: { line: "↻ 挡住了" } }))();
    expect(rr).toEqual({ ok: false, reason: "还是冲突", held: { line: "↻ 挡住了" } });
    const got: string[] = [];
    guard.leave((reason: string, ev: { phase: string } | null) => got.push(`${reason}:${ev?.phase}`))("留 PR", { phase: "merge" });
    guard.leave(() => got.push("无参"))();
    expect(got).toEqual(["留 PR:merge", "无参"]);
  });

  it("查询抛错：当没关照常调用（这一条就是回归用例——等 CI 期间的查询抖动不能拦下合并收尾）", async () => {
    const guard = closedGuard(
      () => {
        throw new Error("gh: HTTP 504");
      },
      () => {
        throw new Error("不该调 onClosed");
      },
    );
    let rebased = 0;
    const rr = await guard.rebase(async () => {
      rebased++;
      return { ok: true };
    })();
    expect(rr).toEqual({ ok: true });
    expect(rebased).toBe(1);
    let left = 0;
    guard.leave(() => left++)();
    expect(left).toBe(1);
  });
});

// 组合行为用例：真的 mergeWhenReady + withMergeEvents，守卫包在 rebase / leave 回调外——等检查期间 PR 被人手动
// 合并时 mergePr 失败，流程原来会接着走 rebase 补救（开沙箱、可能 force-push）再给人已关的议题贴 pr-open、在已
// 合并的 PR 上评论「没合并」；现在 rebase 补救和留 PR 都被守卫拦下。
// A composed behaviour case: the real mergeWhenReady + withMergeEvents with the guard wrapping the rebase / leave
// callbacks — when the PR is merged by hand during the checks wait, mergePr fails and the flow used to go on to rebase
// recovery (opens a sandbox, may force-push), then stick pr-open on the closed ticket and comment "not merged" on the
// merged PR; the guard now stops both the recovery and the leave.
describe("等 CI 期间 PR 被手动合并（#1232）", () => {
  function mergeFlowDeps(events: string[]): MergeFlowDeps {
    const ciWaiting = new Set<string>();
    return {
      forge: {
        prChecks: () => [],
        mergePr: (pr, method) => {
          events.push(`mergePr ${pr} ${method}`);
          throw new Error("Pull request is already merged");
        },
        commentPr: (pr, body) => events.push(`commentPr ${pr}:${body.slice(0, 30)}`),
      },
      mergeMethod: "squash",
      mergeRequires: { checks: "all", timeoutMinutes: 30 },
      M: messages("zh"),
      baseRef: "main",
      host: { release: () => events.push("release"), reacquire: async () => void events.push("reacquire") },
      ciWaiting: {
        add: (id: string) => (events.push(`ciWaiting.add ${id}`), ciWaiting.add(id)),
        delete: (id: string) => (events.push(`ciWaiting.delete ${id}`), ciWaiting.delete(id)),
      } as Set<string>,
      signalSlotFreed: () => events.push("signalSlotFreed"),
      leaveForHuman: (reason) => events.push(`leaveForHuman:${reason.slice(0, 30)}`),
      waitForChecks: async () => {
        events.push("wait");
        return { ok: true };
      },
      sleep: async () => {},
      log: () => {},
      warn: () => {},
    };
  }

  const order = ["ciWaiting.add 514", "signalSlotFreed", "release", "wait", "ciWaiting.delete 514", "reacquire", "mergePr 42 squash"];

  it("议题已关：不走 rebase 补救、不贴 pr-open、不在 PR 上评论，onClosed 只调一次", async () => {
    setTermLanguage("zh", {});
    const events: string[] = [];
    const onClosed: number[] = [];
    const guard = closedGuard(
      () => true,
      () => onClosed.push(1),
    );
    const d = mergeFlowDeps(events);
    let rebased = 0;
    const r = await mergeWhenReady(
      {
        issueId: "514",
        pr: "42",
        chainOk: true,
        brokenOut: "迁移链断了。",
        rebase: guard.rebase(async () => {
          rebased++;
          return { ok: true };
        }),
      },
      withMergeEvents(d, guard.leave((reason) => d.leaveForHuman(reason)), () => false),
    );
    expect(r).toBe("left");
    expect(events).toEqual(order);
    expect(rebased).toBe(0);
    expect(onClosed).toEqual([1]);
  });

  it("议题没关：照常 rebase 补救并合并（守卫不改变正常路径）", async () => {
    setTermLanguage("zh", {});
    const events: string[] = [];
    const guard = closedGuard(
      () => false,
      () => events.push("onClosed"),
    );
    const d = mergeFlowDeps(events);
    let rebased = 0;
    const r = await mergeWhenReady(
      {
        issueId: "514",
        pr: "42",
        chainOk: true,
        brokenOut: "迁移链断了。",
        rebase: guard.rebase(async () => {
          rebased++;
          events.push("rebase");
          return { ok: true };
        }),
      },
      withMergeEvents(d, guard.leave((reason) => d.leaveForHuman(reason)), () => false),
    );
    expect(r).toBe("merged");
    expect(rebased).toBe(1);
    // 这里的 rebase 是假函数（不真的重跑 mergeAfterPush），所以补救后不再有第二次 mergePr。
    // The rebase here is a fake (it doesn't really rerun mergeAfterPush), so no second mergePr after the recovery.
    expect(events).toEqual([...order, "rebase"]);
    expect(events.filter((x) => x === "onClosed")).toEqual([]);
  });
});
