import { describe, expect, it } from "vitest";
import { isAfterMainFix, keepWaitingMainOnQuota, labelsToRemoveOnLeave, labelsToRemoveOnQuotaCancel, removeWaitingMainAfterResume, resumableWaitingMain, shouldRemovePrOpenOnResume } from "../src/waiting-main.ts";
import { mainBrokenHolding } from "../src/target-branch.ts";
import { DEFAULT_LABELS } from "../src/profile.ts";

/** main-broken 修好后的恢复（#86）：waiting-main 候选里哪些议题这一轮可以回到合并流程。 */
describe("resumableWaitingMain", () => {
  const issue = (number: number, body = "") => ({ number, body });

  it("没有开着的 main-broken 议题 → 全部可恢复", () => {
    expect(resumableWaitingMain([issue(7), issue(8)], [])).toEqual([7, 8]);
  });

  it("别的 main-broken 议题还开着 → 不可恢复", () => {
    expect(resumableWaitingMain([issue(7), issue(8)], [issue(31, "")])).toEqual([]);
  });

  it("本议题是开着的 main-broken 议题 ## Split into 的子议题 → 可恢复，别的议题照旧被挡", () => {
    expect(resumableWaitingMain([issue(7), issue(33)], [issue(31, "## Split into\n\n- [ ] #32\n- #33")])).toEqual([33]);
  });

  it("开着的 main-broken 议题带 branch:A 时，目标 B 的候选照常恢复（mainBrokenHolding 组合，AC1）", () => {
    // 调用方（resumeWaitingMain）先按候选的目标分支筛开着的 main-broken 议题，再判挡不挡
    const broken = { number: 31, body: "", labels: ["branch:A"] };
    const candidate = issue(7);
    expect(resumableWaitingMain([candidate], mainBrokenHolding([broken], "B", "main"))).toEqual([7]);
    // 目标是 A 的候选仍被挡；不带标签（base 坏了）的照旧挡所有目标
    expect(resumableWaitingMain([candidate], mainBrokenHolding([broken], "A", "main"))).toEqual([]);
    expect(resumableWaitingMain([candidate], mainBrokenHolding([{ number: 32, body: "", labels: [] }], "B", "main"))).toEqual([]);
  });
});

/** 议题离开 pr-open / merging（打回、没 PR 交回调度）时一并去掉 waiting-main，免得别的原因留下的 PR 被自动恢复合并。 */
describe("labelsToRemoveOnLeave", () => {
  it("打回（离开 pr-open）→ 去掉 pr-open 和 waiting-main", () => {
    expect(labelsToRemoveOnLeave(DEFAULT_LABELS, "prOpen")).toEqual(["sandcastle:pr-open", "sandcastle:waiting-main"]);
  });

  it("没有开着的 PR 交回调度（离开 merging）→ 去掉 merging 和 waiting-main", () => {
    expect(labelsToRemoveOnLeave(DEFAULT_LABELS, "merging")).toEqual(["sandcastle:merging", "sandcastle:waiting-main"]);
  });
});

/** 恢复时先打 merging 再去 pr-open：打 merging 失败就不去 pr-open，免得议题只剩 picked 被 plan 重新实现。 */
describe("shouldRemovePrOpenOnResume", () => {
  it("打 merging 成功 → 去 pr-open", () => {
    expect(shouldRemovePrOpenOnResume(true)).toBe(true);
  });

  it("打 merging 失败 → 不去 pr-open，下一轮再试", () => {
    expect(shouldRemovePrOpenOnResume(false)).toBe(false);
  });
});

/** afterMainFix 恢复留到结果出来再去 waiting-main（#119）：只有又被 main-broken 挡住保留，其余都去掉。 */
describe("removeWaitingMainAfterResume", () => {
  it("合并了、或因别的原因留 PR（受保护路径、复审、检查失败等）→ 去掉 waiting-main", () => {
    expect(removeWaitingMainAfterResume("merged")).toBe(true);
    expect(removeWaitingMainAfterResume("left")).toBe(true);
  });

  it("autoMerge 关着留 PR → 去掉 waiting-main", () => {
    expect(removeWaitingMainAfterResume("autoMergeOff")).toBe(true);
  });

  it("rebase 后又被新开的 main-broken 议题挡住 → 保留 waiting-main（#86 行为不变）", () => {
    expect(removeWaitingMainAfterResume("held")).toBe(false);
  });

  it("恢复中途抛错（mergeWhenReady 的 finally 已去掉 merging）→ 去掉 waiting-main，残留会被人重新实现后的 resumeWaitingMain 误自动合并", () => {
    expect(removeWaitingMainAfterResume("threw")).toBe(true);
  });
});

/**
 * afterMainFix 恢复撞 forge 限流（#871）：等待不是以重跑成功结束（取消、进程被杀）时，议题上不能留下
 * 「有 waiting-main、没有 merging」——那样重新实现后别的原因留下的 PR 会被 resumeWaitingMain 自动合并（fail-closed）。
 */
describe("afterMainFix 恢复撞限流时的标签（#871）", () => {
  const { merging, waitingMain } = DEFAULT_LABELS;
  // 模拟：resumeMerging 限流分支后议题上的标签（finally 已摘掉 merging，pr-open 早被摘），再按是否取消收尾。
  function labelsAfterWait(mergingRelabelled: boolean, ended: "cancelled" | "killed"): string[] {
    let labels = [DEFAULT_LABELS.picked, waitingMain];
    if (mergingRelabelled) labels.push(merging);
    if (!keepWaitingMainOnQuota(mergingRelabelled)) labels = labels.filter((l) => l !== waitingMain);
    if (ended === "cancelled") {
      const drop = labelsToRemoveOnQuotaCancel(DEFAULT_LABELS, true);
      labels = labels.filter((l) => !drop.includes(l));
    }
    return labels;
  }

  it("重新打上 merging → 保留 waiting-main（进程被杀时下一轮按 merging + waiting-main 走 afterMainFix）", () => {
    expect(keepWaitingMainOnQuota(true)).toBe(true);
  });

  it("merging 打不上 → 摘掉 waiting-main，宁可下次不按 afterMainFix 恢复", () => {
    expect(keepWaitingMainOnQuota(false)).toBe(false);
  });

  it("等待期间取消且是 afterMainFix → 摘掉 merging 和 waiting-main；不是 afterMainFix → 不动", () => {
    expect(labelsToRemoveOnQuotaCancel(DEFAULT_LABELS, true)).toEqual([merging, waitingMain]);
    expect(labelsToRemoveOnQuotaCancel(DEFAULT_LABELS, false)).toEqual([]);
  });

  it.each([
    [true, "cancelled"],
    [true, "killed"],
    [false, "cancelled"],
    [false, "killed"],
  ] as const)("merging 重打=%s、等待以 %s 结束 → 不会出现有 waiting-main 却没有 merging", (relabelled, ended) => {
    const labels = labelsAfterWait(relabelled, ended);
    expect(labels.includes(waitingMain) && !labels.includes(merging)).toBe(false);
  });

  it("进程被杀且 merging 重打成功 → 下一轮仍是 afterMainFix（#119 语义）", () => {
    expect(isAfterMainFix(labelsAfterWait(true, "killed"), waitingMain)).toBe(true);
  });
});

/** 去标签前中断的议题下一轮仍带 waiting-main、仍是 afterMainFix（#119），不退化成普通的中断恢复。 */
describe("isAfterMainFix", () => {
  it("去标签前中断（还带 merging + waiting-main）→ 下一轮仍是 afterMainFix，走强制 rebase", () => {
    expect(isAfterMainFix([DEFAULT_LABELS.picked, DEFAULT_LABELS.merging, DEFAULT_LABELS.waitingMain], DEFAULT_LABELS.waitingMain)).toBe(true);
  });

  it("只带 merging（普通的中断恢复）→ 不是 afterMainFix", () => {
    expect(isAfterMainFix([DEFAULT_LABELS.picked, DEFAULT_LABELS.merging], DEFAULT_LABELS.waitingMain)).toBe(false);
  });

  it("waiting-main 用项目配置的标签名判断，别的同名前缀不算", () => {
    expect(isAfterMainFix([DEFAULT_LABELS.picked, "sandcastle:waiting-main-old"], DEFAULT_LABELS.waitingMain)).toBe(false);
  });
});
