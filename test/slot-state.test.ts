// 槽位状态的三个写盘入口（#1155 评审决定，#1170 从 main.ts 抽出）：ciWaiting 的自标记集合、门槛排队 / 开跑的
// 状态回调、start() 只给续跑补 working。src/main.ts 有顶层副作用，测试不能导入，所以逻辑先抽进 src/slot-state.ts 再测。
// The three disk-writing entry points of the slot state (#1155 review decision, extracted from main.ts in #1170):
// ciWaiting's self-marking Set, the gate queue / start callback, and start()'s working write for resumes only.
// src/main.ts has top-level side effects and tests can't import it, so the logic lives in src/slot-state.ts first.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listDeliveryHistory, readDeliveryState, saveDeliveryState, type DeliveryState, type SlotState } from "../src/delivery-state.ts";
import { createGateQueue } from "../src/gate-queue.ts";
import { markSlotOnStart, queueWithSlot, SlotMarkingSet } from "../src/slot-state.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "slot-state-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 一份能读回的最小本地状态。 / A minimal local state that reads back. */
const seeded = (overrides: Partial<DeliveryState> = {}): DeliveryState => ({
  repo: dir,
  issue: "258",
  delivery: "258-20261227080000",
  attempt: 1,
  phase: "gate",
  phaseResult: "running",
  attempts: 1,
  baseSha: "b".repeat(40),
  headSha: "a".repeat(40),
  ...overrides,
});

/** 种一条记录并返回它（saveDeliveryState 同时写当前文件和历史副本）。 / Seeds a record and returns it (saveDeliveryState writes the current file and the history copy together). */
const plant = (overrides: Partial<DeliveryState> = {}): DeliveryState => {
  const state = seeded(overrides);
  saveDeliveryState(dir, state);
  return state;
};

describe("SlotMarkingSet", () => {
  it("add 写 ci-waiting、delete 写 working，历史副本同步（同 markSlotState 的约定）", () => {
    plant({ slotState: "working" });
    const set = new SlotMarkingSet(dir);
    set.add("258");
    expect(readDeliveryState(dir, "258")).toMatchObject({ slotState: "ci-waiting" });
    expect(listDeliveryHistory(dir, "258").every((h) => h.slotState === "ci-waiting")).toBe(true);
    set.delete("258");
    expect(readDeliveryState(dir, "258")).toMatchObject({ slotState: "working" });
    expect(listDeliveryHistory(dir, "258").every((h) => h.slotState === "working")).toBe(true);
  });

  it("从没 add 过的议题 delete 不写——不把别的来源的状态误标成 working", () => {
    const kept = plant({ slotState: "gate-queued" });
    const set = new SlotMarkingSet(dir);
    expect(set.delete("258")).toBe(false);
    expect(readDeliveryState(dir, "258")).toEqual(kept);
    expect(listDeliveryHistory(dir, "258").every((h) => h.slotState === "gate-queued")).toBe(true);
  });

  it("没有状态文件的议题 add / delete 不抛、也不新建状态（本地状态可丢，ADR 0009）", () => {
    const set = new SlotMarkingSet(dir);
    expect(() => set.add("258")).not.toThrow();
    expect(() => set.delete("258")).not.toThrow();
    expect(readDeliveryState(dir, "258")).toBeNull();
    expect(listDeliveryHistory(dir, "258")).toHaveLength(0);
  });
});

/** 手动 resolve 的 Promise，用来占住队列。 / A manually resolved Promise to hold the queue. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("queueWithSlot", () => {
  it("排队算占槽位（#1155 评审决定）：入队先标 gate-queued、真开跑标 working，go 在 working 之后才跑", async () => {
    const q = createGateQueue();
    const slots: SlotState[] = [];
    const events: string[] = [];
    const hold = deferred();
    const first = q.run(async () => {
      events.push("first");
      await hold.promise;
    }, "ticket");
    await flush();
    const second = queueWithSlot(q, async () => void events.push("go"), "ticket", (s) => slots.push(s));
    // 第一个任务还占着队列：第二单只标了 gate-queued，go 没跑（events 里的 first 是第一个任务推的）。
    // The first task still holds the queue: the second only got gate-queued, and go hasn't run ("first" in events
    // was pushed by the first task).
    expect(slots).toEqual(["gate-queued"]);
    expect(events).toEqual(["first"]);
    hold.resolve();
    await Promise.all([first, second]);
    expect(slots).toEqual(["gate-queued", "working"]);
    expect(events).toEqual(["first", "go"]);
  });

  it("不传 onSlot 时照常排队开跑（不打扰没接快照的调用方）", async () => {
    const q = createGateQueue();
    await expect(queueWithSlot(q, async () => "done", "ticket")).resolves.toBe("done");
  });
});

describe("markSlotOnStart", () => {
  it("resume 续跑把 working 补写进已有记录，当前文件和历史副本同步", () => {
    plant({ slotState: "gate-queued" });
    markSlotOnStart(dir, "258", true);
    expect(readDeliveryState(dir, "258")).toMatchObject({ slotState: "working" });
    expect(listDeliveryHistory(dir, "258").every((h) => h.slotState === "working")).toBe(true);
  });

  it("上一次记录已取消（phaseResult cancelled，含 ended 后取消）时不写——start() 不碰已结束或已取消的旧记录", () => {
    for (const base of [{ phaseResult: "cancelled" as const, slotState: "ci-waiting" as const }, { phase: "ended" as const, phaseResult: "cancelled" as const, slotState: "ci-waiting" as const }]) {
      const cancelled = plant(base);
      markSlotOnStart(dir, "258", true);
      expect(readDeliveryState(dir, "258")).toEqual(cancelled);
      expect(listDeliveryHistory(dir, "258").every((h) => h.slotState === "ci-waiting")).toBe(true);
    }
  });

  it("不是 resume（新开交付）不写任何记录——working 由 startDelivery 的 fresh() 自带、saveDeliveryState 落盘", () => {
    const kept = plant({ slotState: "gate-queued" });
    markSlotOnStart(dir, "258", false);
    expect(readDeliveryState(dir, "258")).toEqual(kept);
    expect(listDeliveryHistory(dir, "258").every((h) => h.slotState === "gate-queued")).toBe(true);
  });

  it("没有状态文件时不抛、也不新建状态（本地状态可丢，ADR 0009）", () => {
    expect(() => markSlotOnStart(dir, "258", true)).not.toThrow();
    expect(readDeliveryState(dir, "258")).toBeNull();
    expect(() => mkdirSync(dir, { recursive: true })).not.toThrow();
  });
});
