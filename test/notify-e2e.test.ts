// 通知整条链路的场景 e2e（#1017，ADR 0020）：照 src/main.ts 的组装顺序把 redactingNotifier → policyNotifier →
// createMultiNotifier 串起来（策略层的时钟和飞书签名的时间戳共用一个 let now，root 用临时目录——催办状态真落盘），
// 走一遍真实场景：stuck 一小时内发两次只推一次、正文四行（带议题链接和 sandpipe ui 提示、不带控制台地址和凭据）、
// 飞书带签名、信息级 exited 不推、4 小时后催办一次且两个目标各再收到一条。
// A full-scenario e2e of the notification pipeline (#1017, ADR 0020): redactingNotifier → policyNotifier →
// createMultiNotifier chained in src/main.ts's order (the policy clock and the Feishu signing timestamp share one
// `let now`, root is a temp dir — reminder state really persists), walking a real scenario: two stuck sends within an
// hour push once, a four-line body (ticket link and the sandpipe ui hint, no console URL or credentials), Feishu
// signed, info-level exited not pushed, and one reminder four hours later reaching both targets again.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import type { Notification, Notifier } from "../src/notify.ts";
import { DEFAULT_NOTIFY_THRESHOLDS, dueReminders, policyNotifier, readNotifyState, writeNotifyState } from "../src/notify-policy.ts";
import { createMultiNotifier, feishuSign } from "../src/notify-targets.ts";
import { redactKnown, redactingNotifier, registerSecret, resetSecretsForTest } from "../src/redact.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = new Date(2026, 11, 1, 9, 0).getTime();

const ISSUE_URL = "https://github.com/acme/app/issues/7";
const SLACK_URL = "https://hooks.example/slack/T0000000/B0000000/X0000000";
const FEISHU_URL = "https://hooks.example/feishu/hook-00000000";
const FEISHU_SECRET = "feishu-sign-secret-0000";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  resetSecretsForTest();
});

/** 整条链路的试验台：两个目标（slack + 带签名的 feishu）的 capture fetcher、共享时钟和临时 root。 / The rig for the whole chain: a capture fetcher over two targets (slack + a signed feishu), a shared clock and a temp root. */
const rig = () => {
  const dir = mkdtempSync(join(tmpdir(), "sandpipe-notify-e2e-"));
  dirs.push(dir);
  const calls: { url: string; body: string }[] = [];
  const fetcher = (async (url: string | URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body) });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  let now = T0;
  // 组装顺序与 main.ts 相同；sleep 传空实现，免得失败重试真的等 5 秒。 / Same assembly order as main.ts; sleep is a
  // no-op so a failed send's retry doesn't really wait 5 s.
  const notifier: Notifier = policyNotifier(
    redactingNotifier(
      createMultiNotifier(
        [
          { target: { format: "slack", env: "SLACK_WEBHOOK_URL" }, url: SLACK_URL },
          { target: { format: "feishu", env: "FEISHU_WEBHOOK_URL", secretEnv: "FEISHU_SIGN_SECRET" }, url: FEISHU_URL, secret: FEISHU_SECRET },
        ],
        { language: "zh", fetcher, now: () => now, sleep: async () => {}, warn: () => {} },
      ),
      redactKnown,
    ),
    { now: () => now, root: dir, cfg: DEFAULT_NOTIFY_THRESHOLDS, limitNames: () => new Set(), redact: redactKnown },
  );
  return { notifier, calls, dir, time: () => now, setNow: (t: number) => (now = t) };
};

// stuck 通知带 action：真实调用方（main.ts 的 leaveStuck）传通用重来办法（notifyActionUnstuck，stuck-action.ts），
// 这里照抄，让「下一步」一行走和真实流水线相同的路径。
// A stuck notification carries an action: the real caller (main.ts's leaveStuck) passes the generic rerun note
// (notifyActionUnstuck, stuck-action.ts) — mirrored here so the "next step" line takes the same path as the real pipeline.
const stuck = (reason: string): Notification => ({ event: "stuck", issue: "7", url: ISSUE_URL, reason, action: messages("zh").notifyActionUnstuck("sandcastle:stuck") });

describe("通知整条链路 e2e", () => {
  it("stuck 一小时内发两次每个目标只收到一条，正文四行带议题链接与 sandpipe ui 提示、不含控制台地址和凭据，飞书带签名；exited 不推；4 小时后催办一次", async () => {
    // 凭据登记进脱敏表：之后能断言它们不出现在任何消息正文里。 / Register the credentials for redaction so the
    // assertions below can hold that they never appear in a message body.
    registerSecret(SLACK_URL);
    registerSecret(FEISHU_URL);
    registerSecret(FEISHU_SECRET);
    const { notifier, calls, dir, time, setNow } = rig();

    // —— 1 小时内 stuck 发两次：去重窗内第二个不发，每个目标恰一条（验收标准：stuck 发两次只推一次） ——
    // —— Two stuck sends within an hour: the second is inside the dedup window, exactly one per target —
    await notifier(stuck("连续 3 次没过测试门槛"));
    setNow(T0 + 30 * MIN);
    await notifier(stuck("连续 4 次没过测试门槛"));
    expect(calls).toHaveLength(2);
    expect(calls.filter((c) => c.url === SLACK_URL)).toHaveLength(1);
    expect(calls.filter((c) => c.url === FEISHU_URL)).toHaveLength(1);

    // 正文四行、带议题链接和 sandpipe ui 提示，不带控制台地址（token / 端口随机，ADR 0020），也不带凭据。
    // Four lines, with the ticket link and the sandpipe ui hint, no console URL (random token / port, ADR 0020) and no credentials.
    const slack = JSON.parse(calls.find((c) => c.url === SLACK_URL)!.body) as { text: string };
    const lines = slack.text.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`Sandcastle：#7 ${ISSUE_URL} — 议题卡住了`);
    expect(lines[1]).toBe("为什么：连续 3 次没过测试门槛");
    expect(lines[2]).toBe("下一步：去掉 `sandcastle:stuck`，下一轮会重新调度。");
    expect(lines[3]).toBe(`链接：${ISSUE_URL} — 在本机运行 \`sandpipe ui\` 查看`);
    expect(slack.text).toContain(ISSUE_URL);
    expect(slack.text).toContain("`sandpipe ui`");
    expect(slack.text).not.toContain("127.0.0.1");
    expect(slack.text).not.toContain("token=");
    for (const body of calls.map((c) => c.body)) {
      expect(body).not.toContain(SLACK_URL);
      expect(body).not.toContain(FEISHU_SECRET);
    }

    // 飞书带签名：timestamp 是共享时钟的秒值，sign 与 feishuSign 一致，消息正文和 slack 同一份四行。
    // Feishu signed: timestamp is the shared clock in seconds, sign matches feishuSign, and the body is the same four lines as slack's.
    const feishu = JSON.parse(calls.find((c) => c.url === FEISHU_URL)!.body) as { timestamp: string; sign: string; msg_type: string; content: { text: string } };
    expect(feishu.msg_type).toBe("text");
    expect(feishu.timestamp).toBe(String(Math.floor(T0 / 1000)));
    expect(feishu.sign).toBe(feishuSign(Math.floor(T0 / 1000), FEISHU_SECRET));
    expect(feishu.content.text).toBe(slack.text);

    // —— exited 是信息级：策略层挡下，两个目标都没有新请求（验收标准：exited 不推） ——
    // —— exited is info: the policy layer drops it, no new request to either target —
    await notifier({ event: "exited", reason: "Ctrl-C" });
    expect(calls).toHaveLength(2);

    // —— 4 小时后 stuck 仍未处理：催办一次，两个目标各再收到一条（验收标准：过了 4 小时催一次） ——
    // —— Four hours later the stuck is still unhandled: one reminder, reaching both targets again —
    setNow(T0 + 4 * HOUR);
    const scan = dueReminders(readNotifyState(dir), time(), DEFAULT_NOTIFY_THRESHOLDS, () => true);
    expect(scan.due).toHaveLength(1);
    expect(scan.due[0]).toMatchObject({ event: "stuck", issue: "7", url: ISSUE_URL });
    writeNotifyState(dir, scan.state);
    for (const d of scan.due) await notifier(d);
    expect(calls).toHaveLength(4);
    expect(calls.filter((c) => c.url === SLACK_URL)).toHaveLength(2);
    expect(calls.filter((c) => c.url === FEISHU_URL)).toHaveLength(2);
    // 催办也是同一份四行正文：链接行照样带议题链接（不是只有首条消息才带）。 / The reminder carries the same four-line
    // body: the link line has the ticket link too, not just the first message.
    const remind = JSON.parse(calls.filter((c) => c.url === SLACK_URL)[1].body) as { text: string };
    expect(remind.text.split("\n")).toHaveLength(4);
    expect(remind.text).toContain(ISSUE_URL);
    expect(remind.text).toContain("`sandpipe ui`");
    // 催办的飞书签名用催办时刻的时间戳。 / The reminder's Feishu signature uses the reminder time.
    const remindFeishu = JSON.parse(calls.filter((c) => c.url === FEISHU_URL)[1].body) as { timestamp: string; sign: string };
    expect(remindFeishu.timestamp).toBe(String(Math.floor((T0 + 4 * HOUR) / 1000)));
    expect(remindFeishu.sign).toBe(feishuSign(Math.floor((T0 + 4 * HOUR) / 1000), FEISHU_SECRET));
  });
});
