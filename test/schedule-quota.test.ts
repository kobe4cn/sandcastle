// 调度轮碰到 GitHub 限流的整轮跳过（#482）：schedulePassQuota 只认 EXTERNAL_QUOTA 的错误（含 already exceeded），
// 计数照「一次限流 next+1、到上限 stop」步进，非限流错误返回 undefined 交回 TRANSIENT 逻辑。
// The scheduling pass skipping a whole pass on a GitHub rate limit (#482): schedulePassQuota only claims errors
// EXTERNAL_QUOTA matches (already exceeded included), stepping the count one per limit hit with a stop at the cap,
// while non-quota errors return undefined and fall back to the TRANSIENT logic.
import { describe, expect, it } from "vitest";
import { QUOTA_BACKOFF_CAP_MS, quotaBackoffMs, quotaStep, SCHEDULE_QUOTA_FAIL_MAX, schedulePassQuota } from "../src/schedule-quota.ts";

/** execFileSync 风格的 gh 报错：message 以 Command failed: 开头、限流原文在 stderr。 / An execFileSync-style gh error: the message starts with "Command failed:" and the rate-limit text sits in stderr. */
function ghLimitError(): Error & { stderr: string } {
  const e = new Error("Command failed: gh issue list --state open --limit 200 --label sandcastle:pr-open --json number,title,body,labels,updatedAt,author,assignees") as Error & { stderr: string };
  e.stderr = "GraphQL: API rate limit already exceeded for user ID 1.";
  return e;
}

describe("调度轮限流的跳过与退出（#482）", () => {
  it("限流一次 → {next:1, stop:false}；成功一轮把计数清零后，再遇限流仍从 1 数起（限流一次后恢复、继续调度）", () => {
    expect(schedulePassQuota(ghLimitError(), 0)).toEqual({ next: 1, stop: false });
    let failures = schedulePassQuota(ghLimitError(), 0)!.next; // main.ts 打 ⚠ 跳过、等一个调度间隔
    failures = 0; // 下一轮调度成功（main.ts 在 try 成功后置 0），控制进程继续开工
    expect(schedulePassQuota(ghLimitError(), failures)).toEqual({ next: 1, stop: false });
    expect(SCHEDULE_QUOTA_FAIL_MAX).toBe(10);
  });

  it("连续 10 轮都跳过，第 11 次限流才 stop: true（连续调用模拟）", () => {
    let failures = 0;
    const stops: boolean[] = [];
    for (let pass = 0; pass < 11; pass++) {
      const step = schedulePassQuota(ghLimitError(), failures)!;
      stops.push(step.stop);
      failures = step.next;
    }
    expect(stops.slice(0, 10)).toEqual(new Array(10).fill(false));
    expect(stops[10]).toBe(true);
    expect(failures).toBe(11);
  });

  it("非限流错误返回 undefined：HTTP 504、普通报错、Claude 自身用量限额都交回 TRANSIENT 逻辑", () => {
    const e504 = new Error("Command failed: gh api graphql") as Error & { stderr: string };
    e504.stderr = "HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)";
    expect(schedulePassQuota(e504, 0)).toBeUndefined();
    expect(schedulePassQuota(new Error("fatal: not a git repository"), 3)).toBeUndefined();
    expect(schedulePassQuota(new Error("You've hit your usage limit and your session will be terminated"), 0)).toBeUndefined();
  });

  it("只有 .message 没有 .stderr 的限流错误也认得出", () => {
    expect(schedulePassQuota(new Error("GraphQL: API rate limit already exceeded for user ID 1."), 0)).toEqual({ next: 1, stop: false });
    expect(schedulePassQuota(new Error("API rate limit exceeded for 140.82.115.6"), 9)).toEqual({ next: 10, stop: false });
  });

  it("schedulePassQuota 的步进就是 quotaStep（同一份计数逻辑）", () => {
    expect(quotaStep(0)).toEqual({ next: 1, stop: false });
    expect(quotaStep(9)).toEqual({ next: 10, stop: false });
    expect(quotaStep(10)).toEqual({ next: 11, stop: true });
    expect(schedulePassQuota(ghLimitError(), 4, 6)).toEqual(quotaStep(4, 6));
  });
});

describe("限流退避（#488）", () => {
  it("基数 1 分钟：第 1..10 次依次等 1、2、4、8、10…10 分钟（随连续次数翻倍、封顶 10 分钟），10 次合计不少于 60 分钟", () => {
    expect(QUOTA_BACKOFF_CAP_MS).toBe(10 * 60_000);
    const waits = Array.from({ length: 10 }, (_, i) => quotaBackoffMs(i + 1, 60_000));
    expect(waits.map((ms) => ms / 60_000)).toEqual([1, 2, 4, 8, 10, 10, 10, 10, 10, 10]);
    expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(60 * 60_000);
  });

  it("基数不小于封顶（默认配置 pollIntervalMs 10 分钟）：每一轮都等 10 分钟", () => {
    for (let n = 1; n <= 10; n++) expect(quotaBackoffMs(n, 10 * 60_000)).toBe(10 * 60_000);
  });

  it("成功一轮清零后（连续次数回到 1）：等待回到 1 分钟", () => {
    let failures = schedulePassQuota(ghLimitError(), 0)!.next; // 第 1 次限流 → 等 1 分钟
    expect(quotaBackoffMs(failures, 60_000)).toBe(60_000);
    failures = 0; // 下一轮成功（main.ts 在 try 成功后置 0），之后再遇限流仍从 1 数起
    expect(schedulePassQuota(ghLimitError(), failures)).toEqual({ next: 1, stop: false });
    expect(quotaBackoffMs(schedulePassQuota(ghLimitError(), failures)!.next, 60_000)).toBe(60_000);
  });
});
