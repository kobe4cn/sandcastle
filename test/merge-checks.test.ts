// merge-checks：检查结果的归类与 waitForChecks 的轮询（假时钟，不真等）。
import { describe, expect, it } from "vitest";
import type { PrCheck } from "../src/forge.ts";
import { messages } from "../src/i18n.ts";
import { checksVerdict, isBranchProtectionError, pendingRequired, prAutoMergeBlock, prHumanMergeHold, waitForChecks } from "../src/merge-checks.ts";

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

  // #1426：被分支保护挡回后回去等检查时传第一次等待算下的截止时间，不从回去等的那一刻重新计时。
  // #1426: going back to waiting after a branch-protection block passes the first wait's deadline instead of restarting the clock.
  it("给了 deadlineAt：截止时间用它，不从开始等的时间重新算 timeoutMinutes（#1426）", async () => {
    const c = clock();
    // 第一次等待在 20 分钟前开始（timeoutMinutes 30）：从现在重新算 30 分钟不会超时，按共用的截止时间只剩 10 分钟。
    // The first wait began 20 minutes ago (timeoutMinutes 30): 30 fresh minutes wouldn't time out, the shared deadline leaves 10.
    await c.sleep(20 * 60_000);
    const forge = fakeForge([pending("b")]);
    const r = await waitForChecks(forge, "13", { checks: "all", timeoutMinutes: 30 }, { ...c, deadlineAt: 30 * 60_000 });
    expect(r).toEqual({ ok: false, why: "timeout", checks: [pending("b")] });
    expect(c.now()).toBe(30 * 60_000);
    // 推进时钟那一次不算：之后每 30 秒一轮，正好 20 轮。 / The clock-advance call aside: one round every 30 seconds, exactly 20.
    expect(c.slept.filter((ms) => ms === 30_000)).toHaveLength(20);
  });

  it("deadlineAt 已经过去：第一轮就按超时返回，不再等；空列表也不再当作没有 CI（#1426）", async () => {
    const c = clock();
    await c.sleep(31 * 60_000);
    const pendingForge = fakeForge([pending("b")]);
    expect(await waitForChecks(pendingForge, "13", { checks: "all", timeoutMinutes: 30 }, { ...c, deadlineAt: 30 * 60_000 })).toEqual({ ok: false, why: "timeout", checks: [pending("b")] });
    expect(await waitForChecks(fakeForge([]), "13", { checks: "all", timeoutMinutes: 30 }, { ...c, deadlineAt: 30 * 60_000 })).toEqual({ ok: true, noChecks: true });
    expect(c.now()).toBe(31 * 60_000);
    expect(c.slept).toEqual([31 * 60_000]);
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

/** required 模式的配置。 / The config of the required mode. */
const required = { checks: "required" as const, timeoutMinutes: 30 };

describe("waitForChecks：required 模式按分支保护名单等还没出现的必需检查（#1425）", () => {
  /** 假的名单读法：记下每次调用，按顺序回放，回放完后重复最后一个；Error 会被抛出。 / A fake list reader: records every call, replays in order and repeats the last; Errors throw. */
  function namesStub(...rounds: (string[] | null | Error)[]) {
    let n = 0;
    const read = () => {
      n++;
      const r = rounds.length > 1 ? rounds.shift()! : rounds[0];
      if (r instanceof Error) throw r;
      return r;
    };
    return { read, count: () => n };
  }

  it("名单里在 PR 上还没出现的检查按 pending 计入：PR 列表先空、再 pending、再 pass → ok，不触发「没有检查」", async () => {
    const c = clock();
    // 可合并状态照旧只在 PR 原始列表为空的那一轮查（冲突判断按 PR 上实际的检查列表来）；不冲突时补出的 pending 让它接着等。
    // Mergeability is still queried only on the round whose raw PR list is empty (the conflict check follows the PR's actual checks); with no conflict the added pending keeps it waiting.
    const forge = withMergeable(fakeForge([], [pending("ci")], [pass("ci")]), "clean");
    const opts = { ...c, requiredNames: () => ["ci"] };
    expect(await waitForChecks(forge, "7", required, opts)).toEqual({ ok: true });
    expect(c.slept).toEqual([30_000, 30_000]);
    expect(forge.mergeableCalls).toEqual(["7"]);
    expect(forge.calls).toEqual([["7", true], ["7", true], ["7", true]]);
  });

  it("名单非空、PR 上一个检查都没有且和目标分支冲突：连续两轮冲突照旧返回 conflict，不等到超时", async () => {
    const c = clock();
    const forge = withMergeable(fakeForge([]), "conflicting");
    const r = await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 45 }, { ...c, requiredNames: () => ["ci"] });
    expect(r).toEqual({ ok: false, why: "conflict" });
    expect(c.slept).toEqual([30_000]);
    expect(forge.mergeableCalls).toEqual(["7", "7"]);
  });

  it("名单非空、PR 上一个检查都没有且不冲突：过了宽限期也不当作没有 CI，一直等到超时", async () => {
    const c = clock();
    const forge = withMergeable(fakeForge([]), "clean");
    const r = await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 5 }, { ...c, requiredNames: () => ["ci"] });
    expect(r).toEqual({ ok: false, why: "timeout", checks: [pending("ci")] });
    expect(c.now()).toBe(5 * 60_000);
    expect(forge.mergeableCalls.length).toBeGreaterThan(2);
  });

  it("名单里的检查一直没出现：等到超时，未完成列表里含还没出现的那几个（按名单顺序、去重）", async () => {
    const c = clock();
    const forge = fakeForge([]);
    const r = await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 2 }, { ...c, requiredNames: () => ["ci", "lint", "ci"] });
    expect(r).toEqual({ ok: false, why: "timeout", checks: [pending("ci"), pending("lint")] });
    expect(c.now()).toBe(2 * 60_000);
  });

  it("名单里的检查出现了但失败：照常返回失败", async () => {
    const c = clock();
    const forge = fakeForge([pass("lint")], [pass("lint"), fail("ci")]);
    expect(await waitForChecks(forge, "7", required, { ...c, requiredNames: () => ["ci"] })).toEqual({ ok: false, why: "fail", checks: [fail("ci")] });
    expect(c.slept).toEqual([30_000]);
  });

  it("PR 上已有的检查原样保留、不重复补：名单里已通过的 lint 不补，不在名单里的 build 照样等", async () => {
    const c = clock();
    const forge = fakeForge([pass("lint"), pending("build")]);
    // 第一轮 PR 上缺 ci，补成 pending（接在 PR 自己的检查后面）；lint 已在 PR 上，名单里重复出现也不补。
    // Round one: ci is missing on the PR and is added as pending (after the PR's own checks); lint is already there, so its repeat on the list adds nothing.
    expect(await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 1 }, { ...c, requiredNames: () => ["ci", "lint", "ci"] })).toEqual({
      ok: false,
      why: "timeout",
      checks: [pending("build"), pending("ci")],
    });
  });

  it("读名单抛错（网络、畸形返回）：这一轮按还在跑、下一轮重读，不当成放行", async () => {
    const c = clock();
    const forge = fakeForge([fail("ci")], [pass("ci")]);
    const names = namesStub(new Error("network"), ["ci"]);
    const r = await waitForChecks(forge, "7", required, { ...c, requiredNames: names.read });
    // 第一轮 PR 上 ci 是失败的，但名单没读到：不当成「没有名单」照旧判失败，先等一轮；下一轮名单读到、ci 通过才 ok。
    // Round one has ci failing on the PR, but the list didn't load: it isn't judged a failure as if there were no list, and waits a round; the next round reads the list and ci passes.
    expect(r).toEqual({ ok: true });
    expect(names.count()).toBe(2);
    expect(forge.calls).toHaveLength(2);
  });

  it("读名单一直抛错到超时：timeout、不带 quota（不是外部额度）；抛的是 forge 限流时带 quota", async () => {
    const c = clock();
    const forge = fakeForge([pass("ci")]);
    const always = () => {
      throw new Error("network");
    };
    expect(await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 1 }, { ...c, requiredNames: always })).toEqual({ ok: false, why: "timeout", checks: [] });
    const rate = Object.assign(new Error("gh failed"), { stderr: "API rate limit exceeded" });
    expect(await waitForChecks(fakeForge([pass("ci")]), "7", { checks: "required", timeoutMinutes: 1 }, { ...clock(), requiredNames: () => { throw rate; } })).toEqual({
      ok: false,
      why: "timeout",
      checks: [],
      quota: "API rate limit exceeded",
    });
  });

  it("读不到保护规则（null）：不补，PR 上为空时宽限期后当作没有 CI（原行为）", async () => {
    const c = clock();
    const forge = fakeForge([]);
    expect(await waitForChecks(forge, "7", required, { ...c, requiredNames: () => null })).toEqual({ ok: true, noChecks: true });
    expect(c.now()).toBe(60_000);
  });

  it("受保护但没要求检查（空名单）：PR 上为空时同样宽限期后当作没有 CI", async () => {
    const c = clock();
    expect(await waitForChecks(fakeForge([]), "7", required, { ...c, requiredNames: () => [] })).toEqual({ ok: true, noChecks: true });
    expect(c.now()).toBe(60_000);
  });

  it("名字按原文严格比较：大小写、首尾空白不同都算还没出现", async () => {
    const c = clock();
    const forge = fakeForge([pass("CI"), pass(" lint")]);
    expect(await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 1 }, { ...c, requiredNames: () => ["ci", "lint"] })).toEqual({ ok: false, why: "timeout", checks: [pending("ci"), pending("lint")] });
  });

  it("名单畸形（不是数组、元素不是字符串或是空白串）：当这一轮读失败，不算「没有必需检查」", async () => {
    for (const bad of ["ci", ["ci", 1], [null], {}, [""], [" ", "\t\n"]] as unknown as string[][]) {
      const c = clock();
      const forge = fakeForge([]);
      const read = () => bad;
      expect(await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 1 }, { ...c, requiredNames: read })).toEqual({ ok: false, why: "timeout", checks: [] });
    }
  });

  it("checks 为 all / none 或 forge 没有 prChecks 时不读名单", async () => {
    const calls: number[] = [];
    const read = (): string[] | null => {
      calls.push(1);
      return ["ci"];
    };
    const forge = fakeForge([fail("ci")]);
    expect(await waitForChecks(forge, "7", all, { requiredNames: read })).toEqual({ ok: false, why: "fail", checks: [fail("ci")] });
    expect(await waitForChecks(forge, "7", { checks: "none", timeoutMinutes: 30 }, { requiredNames: read })).toEqual({ ok: true });
    expect(await waitForChecks({}, "7", required, { requiredNames: read })).toEqual({ ok: true });
    expect(calls).toEqual([]);
  });

  it("名单名字里的控制字符、反斜杠、近形字符、孤立代理项、超长串都原样留着：按原文补成 pending、按原文匹配，不抛错、不改写", async () => {
    const tab = "ci\tjob";
    const ansi = "ci\u001b[31m\u001b[0m";
    const lf = "a\rb\nc\u0085d";
    const lone = "a\ud800b";
    const long = "x".repeat(5_000);
    const names = [tab, ansi, lf, "ci\\job", "сi", lone, long];
    // 超时结果里原样带出这些名字（和 PrCheck.name 同口径，清洗在写入评论的那一层）。
    // The timeout result carries these names as they are (the same rule as PrCheck.name; cleaning happens where the comment is written).
    const c = clock();
    const r = await waitForChecks(fakeForge([]), "7", { checks: "required", timeoutMinutes: 1 }, { ...c, requiredNames: () => names });
    expect(r).toEqual({ ok: false, why: "timeout", checks: names.map((name) => ({ name, state: "pending" })) });
    // PR 上有同名（原文相等）的检查才算出现；清洗过的名字对不上。 / A check counts as present only under the verbatim name; a cleaned name never matches.
    const forge = fakeForge([pass(tab), pass("сi"), pass("ci job"), pass(ansi.replace(/\u001b\[\d+m/g, "")), pass(lf.replace(/[\r\n\u0085]/g, ""))]);
    const still = await waitForChecks(forge, "7", { checks: "required", timeoutMinutes: 1 }, { ...clock(), requiredNames: () => [tab, ansi, lf, "сi", lone, long] });
    expect(still).toEqual({ ok: false, why: "timeout", checks: [pending(ansi), pending(lf), pending(lone), pending(long)] });
  });

  it("名单每轮重读：等 CI 期间保护规则变了也跟得上", async () => {
    const c = clock();
    const forge = fakeForge([pending("ci")], [pass("ci")], [pass("ci"), pass("lint")]);
    // 第二轮 PR 上没有 lint 而名单多了它：补成 pending 接着等，第三轮 lint 出现并结束才 ok。
    // Round two: the PR has no lint while the list gained it; it's added as pending and the wait goes on, ok only once lint shows up and finishes in round three.
    const names = namesStub(["ci"], ["ci", "lint"]);
    expect(await waitForChecks(forge, "7", required, { ...c, requiredNames: names.read })).toEqual({ ok: true });
    expect(names.count()).toBe(3);
    expect(c.slept).toEqual([30_000, 30_000]);
  });
});

describe("pendingRequired：被分支保护挡回后的单轮判断（#1426）", () => {
  /** 按顺序回放的 prChecks 假实现，记下每次调用的 PR 号和 requiredOnly。 / A prChecks fake replaying rounds, recording each call's PR and requiredOnly. */
  const forgeWith = (...rounds: (PrCheck[] | Error)[]) => {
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
  };

  it("PR 上有还在跑的必需检查 → 回还在跑的那些；只读一轮，按 required 模式查（requiredOnly 为 true）", () => {
    const forge = forgeWith([pass("lint"), pending("check")]);
    expect(pendingRequired(forge, "42", null)).toEqual([pending("check")]);
    expect(forge.calls).toEqual([["42", true]]);
  });

  it("有名单时名单里还没在 PR 上出现的也补成 pending：PR 上一个检查都没有也回「还在跑」", () => {
    expect(pendingRequired(forgeWith([]), "42", ["check"])).toEqual([{ name: "check", state: "pending" }]);
    expect(pendingRequired(forgeWith([pass("unit")]), "42", ["unit", "check"])).toEqual([{ name: "check", state: "pending" }]);
  });

  it("名单名字里的控制字符、反斜杠、近形字符、孤立代理项、超长串都按原文留着：补成 pending、按原文相等才算出现，不改写；空串 / 纯空白抛错", () => {
    const tab = "ci\tjob";
    const ansi = "ci\u001b[31m\u001b[0m";
    const lf = "a\rb\nc\u0085d";
    const lone = "a\ud800b";
    const long = "x".repeat(5_000);
    const names = [tab, ansi, lf, "ci\\job", "сi", lone, long];
    // 结果只拿来判断还有没有没结束的检查，名字原样带出、不写进任何地方（同 PrCheck.name 的口径）。
    // The result only tells whether some check is unfinished; the names come out as they are and are written nowhere (the PrCheck.name rule).
    expect(pendingRequired(forgeWith([]), "42", names)).toEqual(names.map((name) => ({ name, state: "pending" })));
    // PR 上有同名（原文相等）的才算出现：清洗过的名字、ASCII 的 ci 都对不上，照旧算还在跑。
    // A check counts as present only under the verbatim name: cleaned names and the ASCII ci never match, so those still count as running.
    const onPr = [pass(tab), pass("ci job"), pass(ansi.replace(/\u001b\[\d+m/g, "")), pass(lf.replace(/[\r\n\u0085]/g, "")), pass("ci")];
    expect(pendingRequired(forgeWith(onPr), "42", names)).toEqual([ansi, lf, "ci\\job", "сi", lone, long].map((name) => ({ name, state: "pending" })));
    for (const bad of [["check", ""], ["check", " ", "\t\n"]]) {
      expect(() => pendingRequired(forgeWith([pass("check")]), "42", bad)).toThrow("non-blank string");
    }
  });

  it("必需检查都结束了（全通过，或只有失败的）→ 空数组：挡的是审批等别的规则，调用方照旧按分支保护留 PR", () => {
    expect(pendingRequired(forgeWith([pass("check")]), "42", ["check"])).toEqual([]);
    expect(pendingRequired(forgeWith([fail("check")]), "42", ["check"])).toEqual([]);
    expect(pendingRequired(forgeWith([]), "42", null)).toEqual([]);
  });

  it("有失败也还有没结束的 → 照回还在跑的：回去等的第一轮按失败判定，不会写成「被分支保护挡住」", () => {
    expect(pendingRequired(forgeWith([fail("unit"), pending("check")]), "42", ["unit", "check"])).toEqual([pending("check")]);
    expect(pendingRequired(forgeWith([fail("unit")]), "42", ["unit", "check"])).toEqual([{ name: "check", state: "pending" }]);
  });

  it("读检查抛错、返回不是检查列表、名单畸形（不是数组 / 有空白串或非字符串项）→ 原样抛出，不当成「没有没结束的检查」", () => {
    const err = new Error("gh failed");
    expect(() => pendingRequired(forgeWith(err), "42", null)).toThrow(err);
    expect(() => pendingRequired(forgeWith([pass("check")]), "42", ["check", " "])).toThrow("non-blank string");
    expect(() => pendingRequired(forgeWith([pass("check")]), "42", "not a list" as unknown as string[])).toThrow("not an array");
    // 畸形返回靠双重断言模拟（forge 的类型不允许）；forge 没实现 prChecks 也抛错。
    // Malformed returns are simulated with the double cast (the forge type forbids them); a forge without prChecks throws too.
    const bad = { prChecks: () => undefined as unknown as PrCheck[] };
    expect(() => pendingRequired(bad, "42", null)).toThrow("not an array");
    expect(() => pendingRequired(bad, "42", ["check"])).toThrow("not an array");
    const badItems = { prChecks: () => [null] as unknown as PrCheck[] };
    expect(() => pendingRequired(badItems, "42", null)).toThrow(TypeError);
    expect(() => pendingRequired({}, "42", null)).toThrow(TypeError);
    // 读的时候 this 还是 forge 自己。
    // The read keeps the forge as its this.
    const bound = { prChecks(this: unknown) {
      expect(this).toBe(bound);
      return [pass("check")];
    } };
    expect(pendingRequired(bound, "42", null)).toEqual([]);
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
