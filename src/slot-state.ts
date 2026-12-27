// 槽位状态的写盘入口（#1155 评审决定，#1170 从 src/main.ts 抽出，本地状态只记录、可丢，ADR 0009）：在跑交付
// 此刻占不占执行槽位写进它已有的状态快照（working / gate-queued / ci-waiting，口径见 src/delivery-state.ts 的
// SlotState）。main.ts 有顶层副作用、测试不能导入，这三个入口抽到这里才可单测——ciWaiting 的自标记集合
// （merge-flow 保护路径照旧 add / delete 就能写快照）、runGate 门槛排队 / 开跑的状态回调、start() 只给续跑补
// working（新开交付由 startDelivery 的 fresh() 自带 slotState: "working" 落盘）。
// The slot-state write entry points (#1155 review decision, extracted from src/main.ts in #1170; local state is
// recorded only and disposable, ADR 0009): a running delivery's current slot occupancy goes into the snapshot it
// already keeps (working / gate-queued / ci-waiting; the rules live in SlotState in src/delivery-state.ts). main.ts
// has top-level side effects and tests can't import it, so the three entries live here to be unit-testable —
// ciWaiting's self-marking Set (merge-flow, a protected path, keeps writing the snapshot through plain add / delete),
// runGate's gate-queue / start callback, and start()'s working write for resumes only (a new delivery gets
// slotState: "working" from startDelivery's fresh() and it hits disk through saveDeliveryState).
import { cancelledLocal, markSlotState, readDeliveryState, type SlotState } from "./delivery-state.ts";
import type { GatePriority, GateQueue } from "./gate-queue.ts";

/**
 * 进出等 CI 集合顺手把槽位状态写进交付状态快照的 Set（#1155 评审决定，#1170 抽出）：add 先标 ci-waiting；
 * delete 真删掉才标回 working。main.ts 的全局 ciWaiting 用它，merge-flow（保护路径）照旧 add / delete。
 * The Set that writes the slot state into the delivery-state snapshot on entering / leaving the CI-wait set (#1155
 * review decision, extracted in #1170): add marks ci-waiting first; delete marks working back only when it really
 * removed something. main.ts's global ciWaiting uses it, and merge-flow (a protected path) keeps calling add / delete.
 */
export class SlotMarkingSet extends Set<string> {
  private readonly root: string;

  constructor(root: string) {
    super();
    this.root = root;
  }

  override add(issueId: string): this {
    markSlotState(this.root, issueId, "ci-waiting");
    return super.add(issueId);
  }

  override delete(issueId: string): boolean {
    const gone = super.delete(issueId);
    // 没进来过的议题没有 ci-waiting 可去（delete 返回 false），不写——避免把别的来源的状态误标成 working。
    // A ticket never added has no ci-waiting to leave (delete returns false) and skips the write — so this can't
    // clobber a state set elsewhere back to working.
    if (gone) markSlotState(this.root, issueId, "working");
    return gone;
  }
}

/**
 * 门槛排队包一层槽位状态回调（#1155 评审决定，#1170 抽出，runGate 用）：排队就算占槽位，入队先标 gate-queued；
 * 真开跑（队列放行）标回 working、然后才跑 go。onSlot 照旧经调用方的 delivery.bump 写盘（与阶段写入同一闭包，
 * 避免旧内存状态覆盖磁盘），不传不打扰。prio / 返回值原样透传 gateQueue.run。
 * The gate-queue wrapper with the slot-state callback (#1155 review decision, extracted in #1170, used by runGate):
 * queueing still occupies the slot, so gate-queued goes out on enqueue; working goes out once the queue releases and
 * only then does go run. onSlot still hits disk through the caller's delivery.bump (the same closure as the phase
 * write, so a stale in-memory state can't overwrite the disk one); absent = untouched. prio and the result pass
 * through to gateQueue.run as is.
 */
export function queueWithSlot<T>(queue: GateQueue, go: () => Promise<T>, prio: GatePriority, onSlot?: (slotState: SlotState) => void): Promise<T> {
  onSlot?.("gate-queued");
  return queue.run(() => {
    onSlot?.("working");
    return go();
  }, prio);
}

/**
 * start() 的开工写入（#1170）：只在 resume 续跑时补一笔 working——这一笔盖住不经 startDelivery 新开路径的续跑；
 * 新开交付由 startDelivery 的 fresh()（自带 slotState: "working"）加 saveDeliveryState 写好，这里再写会盖到上一份
 * 还没收尾的记录（已取消的旧记录和它的历史副本，#1170 的问题）。已取消（cancelledLocal）或已结束的记录不写
 * （ended 由 markSlotState 自己跳过）；没有状态文件时 markSlotState 照样跳过、写不进只警告（ADR 0009）。
 * start()'s on-start write (#1170): the working top-up happens only on a resume — it covers resumed runs, which never
 * go through startDelivery's fresh path; a new delivery gets working written by startDelivery's fresh() (which starts
 * with slotState: "working") plus saveDeliveryState, and writing here too would stamp a leftover record that hasn't
 * wrapped up yet (a cancelled old record and its history copy, #1170's bug). A cancelled (cancelledLocal) or ended
 * record stays untouched (ended is skipped inside markSlotState); a missing state file is likewise skipped there and
 * write failures only warn (ADR 0009).
 */
export function markSlotOnStart(root: string, issueId: string, resume: boolean): void {
  if (!resume) return;
  // resume 时 applyRequest 已把 cancelled 改回 running 并落盘（早于 start()），所以「已取消不写」不挡合法的续跑。
  // On a resume applyRequest has already turned cancelled back into running on disk (before start()), so "cancelled
  // stays untouched" never blocks a legitimate resume.
  if (cancelledLocal(readDeliveryState(root, issueId))) return;
  markSlotState(root, issueId, "working");
}
