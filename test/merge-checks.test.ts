// merge-checks：检查结果的归类与 waitForChecks 的轮询（假时钟，不真等）。
import { describe, expect, it } from "vitest";
import type { PrCheck } from "../src/forge.ts";
import { messages } from "../src/i18n.ts";
import { checksVerdict, isBranchProtectionError, prAutoMergeBlock, prHumanMergeHold, waitForChecks } from "../src/merge-checks.ts";

const pass = (name: string): PrCheck => ({ name, state: "pass" });
const fail = (name: string): PrCheck => ({ name, state: "fail" });
const pending = (name: string): PrCheck => ({ name, state: "pending" });

type Mergeable = "conflicting" | "clean" | "unknown";

/** 给假 forge 加 prMergeable：按顺序回放，回放完后重复最后一个；Error 会被抛出。调用单独记在 mergeableCalls。 */
function withMergeable<F extends object>(forge: F, ...rounds: (Mergeable | Error)[]) {
  const mergeableCalls: string[] = [];
  return Object.assign(forge, {
    mergeableCalls,
    prMergeable(id: string) {
      mergeableCalls.push(id);
      const r = rounds.length > 1 ? rounds.shift()! : rounds[0];
      if (r instanceof Error) throw r;
      return r;
    },
  });
}

/** 可推进的假时钟：sleep 直接把时间往前推。 */
function clock() {
  let t = 0;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      slept.push(ms);
      t += ms;
    },
    slept,
  };
}

/** 按顺序回放结果的假 forge；回放完后重复最后一个。Error 会被抛出。 */
function fakeForge(...rounds: (PrCheck[] | Error)[]) {
  const calls: [string, boolean][] = [];
  return {
    calls,
    prChecks(id: string, requiredOnly: boolean) {
      calls.push([id, requiredOnly]);
      const r = rounds.length > 1 ? rounds.shift()! : rounds[0];
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

const all = { checks: "all" as const, timeoutMinutes: 30 };

describe("checksVerdict", () => {
  it("有失败就是 fail，否则有 pending 就是 pending，否则 pass（空数组也是）", () => {
    expect(checksVerdict([pass("a"), pending("b"), fail("c")])).toEqual({ kind: "fail", failed: [fail("c")] });
    expect(checksVerdict([pass("a"), pending("b")])).toEqual({ kind: "pending", pending: [pending("b")] });
    expect(checksVerdict([pass("a")])).toEqual({ kind: "pass" });
    expect(checksVerdict([])).toEqual({ kind: "pass" });
  });
});

describe("waitForChecks", () => {
  it("轮询到全部通过", async () => {
    const c = clock();
    const forge = fakeForge([pending("ci")], [pending("ci")], [pass("ci")]);
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: true });
    expect(forge.calls).toEqual([["13", false], ["13", false], ["13", false]]);
    expect(c.slept).toEqual([30_000, 30_000]);
  });

  it("有失败立刻返回失败并列出失败的检查", async () => {
    const c = clock();
    const forge = fakeForge([pending("a"), fail("b"), pass("c")]);
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: false, why: "fail", checks: [fail("b")] });
    expect(c.slept).toEqual([]);
  });

  it("一直有 pending 到超时：返回 timeout 并列出还在跑的", async () => {
    const c = clock();
    const forge = fakeForge([pass("a"), pending("b")]);
    expect(await waitForChecks(forge, "13", { checks: "all", timeoutMinutes: 2 }, c)).toEqual({ ok: false, why: "timeout", checks: [pending("b")] });
    expect(c.now()).toBe(2 * 60_000);
  });

  it("等检查时撞 forge 限流到超时：timeout 结果带 quota（最近一次报错的原文）（#393）", async () => {
    const c = clock();
    const forge = fakeForge([pending("ci")], Object.assign(new Error("gh failed"), { stderr: "API rate limit exceeded" }));
    expect(await waitForChecks(forge, "13", { checks: "all", timeoutMinutes: 2 }, c)).toEqual({
      ok: false,
      why: "timeout",
      checks: [pending("ci")],
      quota: "API rate limit exceeded",
    });
  });

  it("超过 300 字的限流报错原样进 quota：等检查超时路径不截断，quotaError 才能带上完整原文（#893）", async () => {
    const c = clock();
    const long = "x".repeat(400) + "API rate limit exceeded";
    const forge = fakeForge([pending("ci")], Object.assign(new Error("gh failed"), { stderr: long }));
    expect(await waitForChecks(forge, "13", { checks: "all", timeoutMinutes: 2 }, c)).toEqual({
      ok: false,
      why: "timeout",
      checks: [pending("ci")],
      quota: long,
    });
  });

  it("限流报错后又有一轮轮询成功：记下的报错被清掉，超时结果不带 quota", async () => {
    const c = clock();
    const forge = fakeForge(Object.assign(new Error("gh failed"), { stderr: "API rate limit exceeded" }), [pending("ci")]);
    expect(await waitForChecks(forge, "13", { checks: "all", timeoutMinutes: 2 }, c)).toEqual({ ok: false, why: "timeout", checks: [pending("ci")] });
  });

  it("非额度报错（网络抖动）到超时：结果不带 quota，和现在一样", async () => {
    const c = clock();
    const forge = fakeForge(Object.assign(new Error("net"), { stderr: "connection reset" }));
    expect(await waitForChecks(forge, "13", { checks: "all", timeoutMinutes: 2 }, c)).toEqual({ ok: false, why: "timeout", checks: [] });
  });

  it("空列表宽限期内继续等，宽限期过了仍为空当作没有 CI", async () => {
    const c = clock();
    const forge = fakeForge([]);
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: true, noChecks: true });
    expect(c.now()).toBe(60_000);
    expect(forge.calls).toHaveLength(3);
  });

  it("空列表且 PR 有冲突：连续两轮都冲突才返回 conflict（刚 push 完平台可能还是旧状态），不等满宽限期", async () => {
    const c = clock();
    const forge = withMergeable(fakeForge([]), "conflicting");
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: false, why: "conflict" });
    expect(c.slept).toEqual([30_000]);
    expect(forge.mergeableCalls).toEqual(["13", "13"]);
  });

  it("空列表、可合并状态先 unknown 后 conflicting：连续两轮冲突后返回 conflict", async () => {
    const c = clock();
    const forge = withMergeable(fakeForge([]), "unknown", "conflicting");
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: false, why: "conflict" });
    expect(c.slept).toEqual([30_000, 30_000]);
    expect(forge.mergeableCalls).toHaveLength(3);
  });

  it("先冲突后不冲突（旧状态）：不算冲突，宽限期后照旧当作没有 CI", async () => {
    const c = clock();
    const forge = withMergeable(fakeForge([]), "conflicting", "clean");
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: true, noChecks: true });
    expect(c.now()).toBe(60_000);
  });

  it("宽限期到时刚第一次看到冲突：多等一轮确认，不当作没有 CI", async () => {
    const c = clock();
    const forge = withMergeable(fakeForge([]), "unknown", "unknown", "conflicting");
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: false, why: "conflict" });
    expect(c.now()).toBe(90_000);
  });

  it("冲突待确认时到了总超时：照旧当作没有 CI（合并失败后再走 rebase）", async () => {
    const c = clock();
    const forge = withMergeable(fakeForge([]), "unknown", "unknown", "conflicting");
    expect(await waitForChecks(forge, "13", { checks: "all", timeoutMinutes: 1 }, c)).toEqual({ ok: true, noChecks: true });
  });

  it("空列表且 PR 没冲突（或查可合并状态抛错）：宽限期后照旧当作没有 CI", async () => {
    for (const m of ["clean", new Error("network")] as const) {
      const c = clock();
      const forge = withMergeable(fakeForge([]), m);
      expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: true, noChecks: true });
      expect(c.now()).toBe(60_000);
      expect(forge.calls).toHaveLength(3);
    }
  });

  it("有检查的轮次不查可合并状态", async () => {
    const forge = withMergeable(fakeForge([pending("ci")], [pass("ci")]), "conflicting");
    expect(await waitForChecks(forge, "13", all, clock())).toEqual({ ok: true });
    expect(forge.mergeableCalls).toEqual([]);
  });

  it("宽限期内检查登记上了就照常等", async () => {
    const c = clock();
    const forge = fakeForge([], [fail("ci")]);
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: false, why: "fail", checks: [fail("ci")] });
  });

  it("prChecks 抛错当作这一轮还在跑", async () => {
    const c = clock();
    const forge = fakeForge(new Error("network"), [pass("ci")]);
    expect(await waitForChecks(forge, "13", all, c)).toEqual({ ok: true });
    expect(forge.calls).toHaveLength(2);
  });

  it("checks 为 required 时只查必需的检查", async () => {
    const forge = fakeForge([pass("ci")]);
    await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 30 }, clock());
    expect(forge.calls).toEqual([["7", true]]);
  });

  it("checks 为 none 或 forge 没有 prChecks 时不调用、直接通过", async () => {
    const forge = fakeForge([fail("ci")]);
    expect(await waitForChecks(forge, "13", { checks: "none", timeoutMinutes: 30 }, clock())).toEqual({ ok: true });
    expect(forge.calls).toEqual([]);
    expect(await waitForChecks({}, "13", all, clock())).toEqual({ ok: true });
  });
});

describe("isBranchProtectionError", () => {
  it.each([
    ["X Pull request #12 is not mergeable: the base branch policy prohibits the merge.", true],
    ["GraphQL: Required status check \"ci\" is expected. (mergePullRequest)", true],
    ["At least 1 approving review is required by reviewers with write access.", true],
    ["Review is required before merging", true],
    ["remote: error: GH006: Protected branch update failed for refs/heads/main.", true],
    ["BASE BRANCH POLICY PROHIBITS THE MERGE", true],
    ["Pull request is not mergeable: the merge commit cannot be cleanly created", false],
    ["Could not resolve host: github.com", false],
    ["", false],
    // glab 被挡时只回状态码；原文见 #180 的实测表。 / glab only returns a status code when blocked; verbatim from the measurements in #180.
    ["{\"message\":\"401 Unauthorized\"}glab: 401 Unauthorized (HTTP 401)", true],
    ["{\"message\":\"405 Method Not Allowed\"}glab: 405 Method Not Allowed (HTTP 405)", true],
    ["glab: 406 Not Acceptable (HTTP 406)", false],
    // 不泛匹配裸状态码：gh 的输出里也可能出现，含义不同。 / No bare status codes: gh output can contain them with a different meaning.
    ["Request failed with HTTP 405", false],
  ])("%j → %s", (out, expected) => {
    expect(isBranchProtectionError(out)).toBe(expected);
  });
});

describe("prAutoMergeBlock", () => {
  const M = messages("zh");
  /** 全部条件满足的输入（返回 undefined），各用例只改一处。 */
  const ok = { autoMerge: true, verdict: "merge" as const, hasTicketCriteria: true, body: "PR 说明", humanMerge: [] as string[] | undefined };

  it("autoMerge 关 → 留给人，原因写 autoMerge: false（AC1）", () => {
    expect(prAutoMergeBlock({ ...ok, autoMerge: false }, M)).toBe(M.reasonPrAutoMergeOff);
  });

  it("结论不是 merge（human）→ 留给人并写原因（AC1）", () => {
    expect(prAutoMergeBlock({ ...ok, verdict: "human" }, M)).toBe(M.reasonPrNotMerge);
    expect(prAutoMergeBlock({ ...ok, verdict: "revise" }, M)).toBe(M.reasonPrNotMerge);
  });

  it("没有关联议题验收标准且正文为空 → 留给人（依据只剩推出的声称，AC1）", () => {
    expect(prAutoMergeBlock({ ...ok, hasTicketCriteria: false, body: "  \n\t" }, M)).toBe(M.reasonPrNoBasis);
  });

  it("没有关联议题验收标准但正文非空 → 放行（AC1 的「或非空 PR 正文」）", () => {
    expect(prAutoMergeBlock({ ...ok, hasTicketCriteria: false }, M)).toBeUndefined();
  });

  it("humanMerge 缺失 = 没检查过 → fail-closed 留给人（#660 的约定）", () => {
    expect(prAutoMergeBlock({ ...ok, humanMerge: undefined }, M)).toBe(M.reasonPrHumanMergeUnchecked);
  });

  it("humanMerge 非空（依赖 / lockfile 路径、audit）→ 留给人，路径逐条列出（AC1）", () => {
    expect(prAutoMergeBlock({ ...ok, humanMerge: ["package-lock.json", "audit"] }, M)).toBe(M.reasonPrHumanMerge(["package-lock.json", "audit"]));
  });

  it("条件全满足 → undefined（可以合并）", () => {
    expect(prAutoMergeBlock(ok, M)).toBeUndefined();
  });
});

describe("prHumanMergeHold", () => {
  const HM = "sandcastle:human-merge";
  const M = messages("zh");
  /** 组一个判定：openWithLabel / issueState / prLabels 给数据或给 Error 抛错；noPrLabels 表示 forge 没实现 prLabels。 */
  const hold = (o: { closing?: string[]; open?: { number: number }[] | Error; states?: Record<string, "open" | "closed" | "missing" | Error>; prLabels?: string[] | Error; noPrLabels?: boolean } = {}) =>
    prHumanMergeHold({
      label: HM,
      closingIssues: o.closing ?? ["42"],
      openWithLabel: () => {
        if (o.open instanceof Error) throw o.open;
        return o.open ?? [];
      },
      issueState: (id) => {
        const s = o.states?.[id];
        if (s instanceof Error) throw s;
        return s ?? "open";
      },
      prLabels: o.noPrLabels
        ? undefined
        : () => {
            if (o.prLabels instanceof Error) throw o.prLabels;
            return o.prLabels ?? [];
          },
      m: M,
    });

  it("关联议题带 human-merge → 留，议题侧 { label }（AC2）", () => {
    expect(hold({ open: [{ number: 42 }] })()).toEqual({ label: HM });
  });

  it("PR 带 human-merge、议题不带 → 留，{ label, on: \"pr\" }（AC2）", () => {
    expect(hold({ prLabels: [HM] })()).toEqual({ label: HM, on: "pr" });
  });

  it("关联议题已关闭（listOpenIssues 看不到它的标签）→ error 带 reasonPrLinkedClosed，fail-closed（decided 第 3 条）", () => {
    expect(hold({ states: { "42": "closed" } })()).toEqual({ error: M.reasonPrLinkedClosed(42) });
    expect(hold({ states: { "42": "missing" } })()).toEqual({ error: M.reasonPrLinkedClosed(42) });
  });

  it("issueState 抛错 → error（议题侧），fail-closed", () => {
    expect(hold({ states: { "42": Object.assign(new Error("gh failed"), { stderr: "gh: 500" }) } })()).toEqual({ error: "gh: 500" });
  });

  it("openWithLabel 抛错 → error（议题侧），不再往下查", () => {
    expect(hold({ open: Object.assign(new Error("gh failed"), { stderr: "gh: 500" }) })()).toEqual({ error: "gh: 500" });
  });

  it("prLabels 抛错 → error 带 on: \"pr\"，fail-closed", () => {
    expect(hold({ prLabels: Object.assign(new Error("gh failed"), { stderr: "gh: 500" }) })()).toEqual({ error: "gh: 500", on: "pr" });
  });

  it("forge 没实现 prLabels → error 带 on: \"pr\"（与 humanMergeGate 的跳过不同，fail-closed）", () => {
    expect(hold({ noPrLabels: true })()).toEqual({ error: M.reasonPrLabelsMissing, on: "pr" });
  });

  it("关联议题都开着、PR 没标签 → undefined，放行", () => {
    expect(hold({})()).toBeUndefined();
    expect(hold({ closing: ["42", "43"], states: { "42": "open", "43": "open" } })()).toBeUndefined();
  });

  it("议题侧命中优先于 PR 侧：议题带标签时不再读 PR（PR 标签抛错也不影响）", () => {
    expect(hold({ open: [{ number: 42 }], prLabels: Object.assign(new Error("gh failed"), { stderr: "gh: 500" }) })()).toEqual({ label: HM });
  });
});

describe("英文文案（#662）", () => {
  it("prAutoMergeBlock / prHumanMergeHold 的九条新文案英文不带中文", () => {
    const en = messages("en");
    expect(prAutoMergeBlock({ autoMerge: false, verdict: "merge", hasTicketCriteria: true, body: "x", humanMerge: [] }, en)).toBe(en.reasonPrAutoMergeOff);
    for (const s of [en.reasonPrAutoMergeOff, en.reasonPrNotMerge, en.reasonPrNoBasis, en.reasonPrHumanMergeUnchecked, en.reasonPrHeadMoved, en.reasonPrNoRebase]) {
      expect(s).not.toMatch(/[一-鿿]/);
    }
    expect(en.reasonPrHumanMerge(["package-lock.json"])).not.toMatch(/[一-鿿]/);
    expect(en.reasonPrLinkedClosed(9)).not.toMatch(/[一-鿿]/);
    expect(en.reasonPrLabelsMissing).not.toMatch(/[一-鿿]/);
  });
});
