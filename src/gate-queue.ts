// 门槛队列：同一时间只跑一个门槛；PR 验收的门槛最优先，其次议题的门槛，main 兜底完整测试只在前两档都没在等时才开跑。
// Gate queue: one gate at a time; PR acceptance gates come first, then tickets' gates, and the main fallback full run starts only when neither of those tiers is waiting.
// 同档内先来先得；已经开跑的不中断（沙箱 exec 没有中断接口）。没有 "accept" 入队时行为与两档时逐字相同。
// First come first served within a tier; a gate already running is not interrupted (sandbox exec has no interrupt). With no "accept" ever enqueued, behavior is byte-for-byte the two-tier one.

export type GatePriority = "accept" | "ticket" | "fallback";

type Waiter = { start: () => void; yielded: boolean };

export type GateQueue = { run<T>(fn: () => Promise<T>, prio: GatePriority): Promise<T> };

/**
 * 建一个门槛队列。onYield：有兜底在等、却先放行了 PR 验收或议题时调用（同一次等待只调一次），参数是放行前在等的 PR 验收 + 议题总数。
 * Create a gate queue. onYield: called when a fallback is waiting but a PR acceptance or a ticket is released first (once per wait), with the total number of acceptances and tickets waiting before the release.
 */
export function createGateQueue(opts: { onYield?: (waitingAhead: number) => void } = {}): GateQueue {
  let running = false;
  const accepts: Waiter[] = [];
  const tickets: Waiter[] = [];
  const fallbacks: Waiter[] = [];

  const pump = () => {
    if (running) return;
    const waitingAhead = accepts.length + tickets.length;
    const next = accepts.shift() ?? tickets.shift() ?? fallbacks.shift();
    if (!next) return;
    if (waitingAhead > 0 && fallbacks.length > 0 && !fallbacks[0].yielded) {
      // 放行的是 PR 验收或议题、兜底还在等：提示一次让位。 / A PR acceptance or ticket was released while the fallback waits: report the yield once.
      fallbacks[0].yielded = true;
      opts.onYield?.(waitingAhead);
    }
    running = true;
    next.start();
  };

  const queueFor = (prio: GatePriority): Waiter[] => {
    switch (prio) {
      case "accept":
        return accepts;
      case "ticket":
        return tickets;
      default:
        return fallbacks;
    }
  };

  return {
    run<T>(fn: () => Promise<T>, prio: GatePriority): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const waiter: Waiter = {
          yielded: false,
          start: () => {
            void (async () => {
              try {
                resolve(await fn());
              } catch (e) {
                reject(e);
              } finally {
                // 成功失败都释放，失败的门槛不能卡住队列。 / Release on success and failure alike, so a failed gate never blocks the queue.
                running = false;
                pump();
              }
            })();
          },
        };
        queueFor(prio).push(waiter);
        pump();
      });
    },
  };
}
