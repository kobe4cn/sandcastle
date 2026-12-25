// 调度轮碰到 GitHub 限流的整轮跳过（#482）：schedulePassQuota 只认 EXTERNAL_QUOTA 的错误（含 already exceeded），
// 计数照「一次限流 next+1、到上限 stop」步进，非限流错误返回 undefined 交回 TRANSIENT 逻辑。
// The scheduling pass skipping a whole pass on a GitHub rate limit (#482): schedulePassQuota only claims errors
// EXTERNAL_QUOTA matches (already exceeded included), stepping the count one per limit hit with a stop at the cap,
// while non-quota errors return undefined and fall back to the TRANSIENT logic.
import { describe, expect, it } from "vitest";
import { CLOSED_SWEEP_INTERVAL_MS, isForgeQuota, QUOTA_BACKOFF_CAP_MS, quotaBackoffMs, quotaStep, SCHEDULE_QUOTA_FAIL_MAX, schedulePassQuota, sweepDue, untilForgeQuota } from "../src/schedule-quota.ts";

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

describe("已关闭议题清扫的节流（#867）", () => {
  it("首次（lastAt 为 undefined）为 true：进程启动后的第一轮照跑", () => {
    expect(sweepDue(undefined, 0)).toBe(true);
    expect(sweepDue(undefined, Date.now())).toBe(true);
    expect(CLOSED_SWEEP_INTERVAL_MS).toBe(30 * 60_000);
  });

  it("间隔内为 false：不足 30 分钟不重查已关闭议题", () => {
    expect(sweepDue(1_000, 1_000 + CLOSED_SWEEP_INTERVAL_MS - 1)).toBe(false);
    expect(sweepDue(1_000, 1_000 + 1)).toBe(false);
  });

  it("到点为 true：隔满 30 分钟再查一次", () => {
    expect(sweepDue(1_000, 1_000 + CLOSED_SWEEP_INTERVAL_MS)).toBe(true);
    expect(sweepDue(1_000, 1_000 + CLOSED_SWEEP_INTERVAL_MS + 60_000)).toBe(true);
  });

  it("时钟回拨为 true：now 在 lastAt 之前（回拨）也算到点，否则回拨后长时间不清扫（#876）", () => {
    const now = 10_000;
    expect(sweepDue(now + 60_000, now)).toBe(true);
    // 恰好相等不算回拨，仍按间隔判断。 / Exactly equal isn't a rollback, still judged by the interval.
    expect(sweepDue(now, now)).toBe(false);
  });

  it("自定义间隔生效", () => {
    expect(sweepDue(1_000, 1_000 + 100, 100)).toBe(true);
    expect(sweepDue(1_000, 1_000 + 99, 100)).toBe(false);
    expect(sweepDue(undefined, 5_000, 100)).toBe(true);
  });
});

describe("落地等 forge 额度（#868）", () => {
  const base = 10 * 60_000;

  /** 记下收到的等待时长、立即 resolve 的假 sleep。 / A fake sleep recording the waits it receives and resolving immediately. */
  const fakeSleep = () => {
    const waits: number[] = [];
    return { waits, sleep: async (ms: number) => void waits.push(ms) };
  };

  it("限流一次后成功：返回结果、只等一次，等待时长是 quotaBackoffMs(1, baseMs)，onWait 带上次数、时长和错误", async () => {
    const { waits, sleep } = fakeSleep();
    const limit = new Error("GraphQL: API rate limit already exceeded for user ID 1.");
    const seen: { n: number; ms: number; e: unknown }[] = [];
    let calls = 0;
    const result = await untilForgeQuota("落地 #1", async () => {
      calls += 1;
      if (calls === 1) throw limit;
      return "done";
    }, { sleep, baseMs: base, onWait: (n, ms, e) => void seen.push({ n, ms, e }) });
    expect(result).toBe("done");
    expect(calls).toBe(2);
    expect(waits).toEqual([quotaBackoffMs(1, base)]);
    expect(seen).toEqual([{ n: 1, ms: quotaBackoffMs(1, base), e: limit }]);
  });

  it("非限流错误不等待、原样抛出（同一对象，不重新包一层）", async () => {
    const { waits, sleep } = fakeSleep();
    const boom = new Error("fatal: not a git repository");
    let calls = 0;
    await expect(untilForgeQuota("落地 #1", async () => {
      calls += 1;
      throw boom;
    }, { sleep, baseMs: base })).rejects.toBe(boom);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it("开跑前 cancelled 已为 true：不再等待、抛出最后一次的限流错误", async () => {
    const { waits, sleep } = fakeSleep();
    const limit = new Error("API rate limit exceeded for 140.82.115.6");
    let calls = 0;
    await expect(untilForgeQuota("落地 #1", async () => {
      calls += 1;
      throw limit;
    }, { sleep, baseMs: base, cancelled: () => true })).rejects.toBe(limit);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it("睡醒后发现已取消：不再重跑，抛出最后一次的限流错误", async () => {
    const limit = new Error("API rate limit exceeded for 140.82.115.6");
    let cancelled = false;
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
      cancelled = true; // 模拟等待期间取消命令 abort / simulating a cancel command aborting during the wait
    };
    let calls = 0;
    await expect(untilForgeQuota("落地 #1", async () => {
      calls += 1;
      throw limit;
    }, { sleep, baseMs: base, cancelled: () => cancelled })).rejects.toBe(limit);
    expect(calls).toBe(1);
    expect(waits).toEqual([quotaBackoffMs(1, base)]);
  });

  it("连续限流按 quotaBackoffMs 翻倍等下去（不设次数上限），恢复后返回结果", async () => {
    const { waits, sleep } = fakeSleep();
    let calls = 0;
    const result = await untilForgeQuota("落地 #1", async () => {
      calls += 1;
      if (calls <= 3) throw new Error("You have exceeded a secondary rate limit and must wait before trying again.");
      return 42;
    }, { sleep, baseMs: base });
    expect(result).toBe(42);
    expect(waits).toEqual([1, 2, 3].map((n) => quotaBackoffMs(n, base)));
    expect(calls).toBe(4);
  });

  it("isForgeQuota 认得 stderr 里的 graphql_rate_limit（exec 类报错）和 GraphQL type RATE_LIMIT，普通报错不算；schedulePassQuota 走同一个判断", () => {
    const e = new Error("Command failed: gh api graphql") as Error & { stderr: string };
    e.stderr = 'errors: [{"type":"graphql_rate_limit","message":"quota exhausted"}]';
    expect(isForgeQuota(e)).toBe(true);
    expect(isForgeQuota(new Error('errors: [{"type":"RATE_LIMIT"}]'))).toBe(true);
    expect(isForgeQuota(new Error("fatal: not a git repository"))).toBe(false);
    expect(isForgeQuota(new Error("rate_limit_error"))).toBe(false);
    expect(schedulePassQuota(e, 0)).toEqual({ next: 1, stop: false });
  });

  it("命令行里的限流字样不算限流：Command failed: 首行、shell.ts 超时报错里的命令部分都不进匹配；schedulePassQuota 同一判断", () => {
    const cmdFailed = new Error('Command failed: gh pr create --base main --head x --title t --body "修了 API rate limit exceeded 的报错"\nHTTP 422: Validation Failed');
    expect(isForgeQuota(cmdFailed)).toBe(false);
    expect(schedulePassQuota(cmdFailed, 0)).toBeUndefined();
    // stderr 是空串（命令失败但没往 stderr 写东西）：message 里只剩命令行，不能回落去匹配它。
    // An empty stderr (the command failed without writing to stderr): the message is nothing but the command line, which must not be matched as a fallback.
    const emptyStderr = new Error('Command failed: gh pr create --body "API rate limit exceeded"') as Error & { stderr: string };
    emptyStderr.stderr = "";
    expect(isForgeQuota(emptyStderr)).toBe(false);
    expect(isForgeQuota(new Error('命令超时（600 秒）：gh pr create --title t --body 处理 API rate limit exceeded 与 RATE_LIMIT\n下一行'))).toBe(false);
    expect(isForgeQuota(new Error("command timed out (600s): gh pr create --body API rate limit exceeded"))).toBe(false);
    expect(schedulePassQuota(new Error("command timed out (600s): gh pr create --body API rate limit exceeded"), 0)).toBeUndefined();
    // 命令行之后真的是限流报错照样认得：stderr 优先、只看 stderr；没有 stderr 时首行之后的部分照常匹配。
    // A real rate-limit error after the command line is still recognised: stderr first and only stderr; without stderr the part after the first line matches as usual.
    expect(isForgeQuota(new Error("Command failed: gh api graphql\nGraphQL: API rate limit already exceeded for user ID 1."))).toBe(true);
    const withStderr = new Error('Command failed: gh pr create --body "API rate limit exceeded"\nHTTP 422') as Error & { stderr: string };
    withStderr.stderr = "HTTP 422: Validation Failed";
    expect(isForgeQuota(withStderr)).toBe(false);
  });

  // 上面用例里的空串 stderr 的 message 只有一行 Command failed:，变异后回落到 message 也会被 COMMAND_FAILED_LINE
  // 删光、结果照样 false，变异存活；这条的 message 在首行之后带限流原文——stderr !== undefined && stderr !== null
  // 改成 if (stderr) 时空串会回落去匹配 message，这条必须变红。
  // In the case above the empty stderr's message is a single Command failed: line, so after the mutation the fallback
  // to the message still gets wiped by COMMAND_FAILED_LINE and returns false — the mutation survives. Here the message
  // carries the rate-limit text past the first line: swap the null/undefined check for a truthiness one and the empty
  // string falls through to the message, turning this red.
  it("空串 stderr 不回落到 message：首行之后带限流原文、stderr 为 \"\" 也不算限流", () => {
    const e = new Error("Command failed: gh issue list --state open --limit 200 --label sandcastle:pr-open\nGraphQL: API rate limit already exceeded for user ID 1.") as Error & { stderr: string };
    e.stderr = "";
    expect(isForgeQuota(e)).toBe(false);
  });

  it("命令参数里带限流字样的错误：untilForgeQuota 不调 sleep、原样抛出", async () => {
    const { waits, sleep } = fakeSleep();
    const boom = new Error('Command failed: gh pr create --body "API rate limit exceeded"\nHTTP 422: Validation Failed');
    const timeout = new Error("command timed out (600s): gh pr create --body API rate limit exceeded");
    for (const err of [boom, timeout]) {
      let calls = 0;
      await expect(untilForgeQuota("落地 #1", async () => {
        calls += 1;
        throw err;
      }, { sleep, baseMs: base })).rejects.toBe(err);
      expect(calls).toBe(1);
    }
    expect(waits).toEqual([]);
  });
});
