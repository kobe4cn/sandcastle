// 主动通知：webhook URL 的读取、四行正文（发生了什么 / 为什么 / 下一步 / 链接，ADR 0020）与消息发送（不连网，fetch 换成假的）。
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createNotifier, readNotifyUrl } from "../src/notify.ts";
import { NOTIFY_EVENTS, nextStep } from "../src/notify-next.ts";
import { messages } from "../src/i18n.ts";
import { redactKnown, redactingNotifier, registerSecret, resetSecretsForTest } from "../src/redact.ts";
import { setTermLanguage } from "../src/term.ts";

/** 临时目录，带空的 .sandcastle/。 / Temp directory with an empty .sandcastle/. */
const withSandcastle = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "notify-"));
  mkdirSync(join(dir, ".sandcastle"), { recursive: true });
  return dir;
};

describe("nextStep", () => {
  it("每个事件都有非空建议（遍历 NOTIFY_EVENTS）；带议题号时代入命令，没带时留占位符", () => {
    const M = messages("zh");
    expect(nextStep("stuck", "12", M)).toContain("gh issue edit 12 --remove-label sandcastle:stuck");
    expect(nextStep("stuck", undefined, M)).toContain("<议题号>");
    for (const event of NOTIFY_EVENTS) expect(nextStep(event, undefined, M)).not.toBe("");
  });

  it("下一步建议英文单独一版（遍历 NOTIFY_EVENTS）", () => {
    const M = messages("en");
    expect(nextStep("stuck", "12", M)).toContain("gh issue edit 12 --remove-label sandcastle:stuck");
    expect(nextStep("mainBroken", undefined, M)).toContain("sandpipe run");
    for (const event of NOTIFY_EVENTS) expect(nextStep(event, undefined, M)).not.toBe("");
  });
});

describe("readNotifyUrl", () => {
  it("读 .sandcastle/.env 里的值；值为空时取宿主机同名环境变量；文件不存在返回 undefined", () => {
    const file = withSandcastle();
    writeFileSync(join(file, ".sandcastle", ".env"), "OTHER=1\nSANDPIPE_NOTIFY_WEBHOOK=https://hooks.example/from-file\n");
    expect(readNotifyUrl("SANDPIPE_NOTIFY_WEBHOOK", file)).toBe("https://hooks.example/from-file");
    expect(readNotifyUrl("OTHER_VAR", file)).toBeUndefined();

    const blank = withSandcastle();
    writeFileSync(join(blank, ".sandcastle", ".env"), "SANDPIPE_NOTIFY_WEBHOOK=\n");
    process.env.SANDPIPE_NOTIFY_WEBHOOK = "https://hooks.example/from-host";
    try {
      expect(readNotifyUrl("SANDPIPE_NOTIFY_WEBHOOK", blank)).toBe("https://hooks.example/from-host");
    } finally {
      delete process.env.SANDPIPE_NOTIFY_WEBHOOK;
    }

    expect(readNotifyUrl("SANDPIPE_NOTIFY_WEBHOOK", withSandcastle())).toBeUndefined();
  });

  // #1258：.env 跟 SANDCASTLE_PROJECT_DIR（configDir）走，新路径缺时回退旧的 <cwd>/.sandcastle/.env 并告警一次。
  // #1258: .env follows SANDCASTLE_PROJECT_DIR (configDir), falling back to the old <cwd>/.sandcastle/.env with a
  // one-time warning when the new path is missing.
  it("设了 SANDCASTLE_PROJECT_DIR：.env 从那个目录读；旧路径还在时回退并 warn 一次", () => {
    const ext = mkdtempSync(join(tmpdir(), "notify-ext-"));
    writeFileSync(join(ext, ".env"), "SANDPIPE_NOTIFY_WEBHOOK=https://hooks.example/from-project-dir\n");
    const root = withSandcastle();
    const warns: unknown[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.env.SANDCASTLE_PROJECT_DIR = ext;
      expect(readNotifyUrl("SANDPIPE_NOTIFY_WEBHOOK", root)).toBe("https://hooks.example/from-project-dir");

      delete process.env.SANDCASTLE_PROJECT_DIR;
      writeFileSync(join(root, ".sandcastle/.env"), "SANDPIPE_NOTIFY_WEBHOOK=https://hooks.example/from-old\n");
      // 新路径（PROJECT_DIR 下）得真的不存在才回退：换一个空目录
      // The new path (under PROJECT_DIR) must genuinely be missing for the fallback: use an empty directory
      const empty = mkdtempSync(join(tmpdir(), "notify-ext-"));
      process.env.SANDCASTLE_PROJECT_DIR = empty;
      expect(readNotifyUrl("SANDPIPE_NOTIFY_WEBHOOK", root)).toBe("https://hooks.example/from-old");
      expect(warn.mock.calls.flat().join("\n")).toContain(`请挪到 ${join(empty, ".env")}`);
      expect(warn.mock.calls.filter((c) => String(c.flat()).includes("请挪到"))).toHaveLength(1);
    } finally {
      delete process.env.SANDCASTLE_PROJECT_DIR;
      warn.mockRestore();
    }
  });
});

describe("createNotifier", () => {
  const capture = () => {
    const calls: { url: string; init: RequestInit }[] = [];
    return {
      calls,
      fetcher: (async (url: string | RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response("{}");
      }) as typeof fetch,
    };
  };

  it("POST JSON：body 带 text / event / issue / url / reason，中文文案含事件、议题号、链接、原因", async () => {
    const { calls, fetcher } = capture();
    const warns: string[] = [];
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher, warn: (l) => warns.push(l) });
    await notify({ event: "stuck", issue: "132", url: "https://github.com/o/r/issues/132", reason: "实现没做完" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://hooks.example/z");
    expect(calls[0].init.method).toBe("POST");
    expect((calls[0].init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.event).toBe("stuck");
    expect(body.issue).toBe("132");
    expect(body.url).toBe("https://github.com/o/r/issues/132");
    expect(body.reason).toBe("实现没做完");
    expect(body.text).toContain("#132");
    expect(body.text).toContain("https://github.com/o/r/issues/132");
    expect(body.text).toContain("议题卡住了");
    expect(body.text).toContain("实现没做完");
    expect(warns).toEqual([]);
  });

  it("带 action：text 是四行——发生了什么 / 为什么 / 下一步（action 多行原样）/ 链接，body 另带 action 原文", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
    const action = "去 #132 的评论看评审意见\n按指引改完再跑测试";
    const link = "https://github.com/o/r/issues/132";
    await notify({ event: "stuck", issue: "132", url: link, reason: "实现没做完", action });
    const body = JSON.parse(String(calls[0].init.body));
    const M = messages("zh");
    expect(body.text).toBe(
      [M.notifyText("stuck", "132", link), `${M.notifyWhy}实现没做完`, `${M.notifyNext}${action}`, `${M.notifyLink}${link} — ${M.notifyUiHint}`].join("\n"),
    );
    expect(body.action).toBe(action);
  });

  it("不带 action（含空串）时 text 仍是四行、下一步用固定建议，body 无 action 键", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
    await notify({ event: "stuck", issue: "1", reason: "r" });
    await notify({ event: "stuck", issue: "1", reason: "r", action: "" });
    const M = messages("zh");
    for (const call of calls) {
      const body = JSON.parse(String(call.init.body));
      expect(body.text.split("\n")).toEqual([
        M.notifyText("stuck", "1", undefined),
        `${M.notifyWhy}r`,
        `${M.notifyNext}${M.notifyNextSteps.stuck("1")}`,
        M.notifyUiHint,
      ]);
      expect("action" in body).toBe(false);
    }
  });

  it("没传 action 时固定建议也过 mrkdwn 转义：没带议题号时的占位符 <议题号> 变 &lt;议题号&gt;", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
    await notify({ event: "stuck", reason: "r" });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.text.split("\n")[2]).toContain("&lt;议题号&gt;");
    expect(body.text.split("\n")[2]).not.toContain("<议题号>");
  });

  it("下一步段转义 mrkdwn 的 < > &（& 先转，< > 转出的 &lt; &gt; 不被再转；原文里的字面 &amp; 照常转成 &amp;amp;），payload.action 保持原文不转义", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
    await notify({ event: "stuck", issue: "1", reason: "r", action: "a<b>&c" });
    await notify({ event: "stuck", issue: "1", reason: "r", action: "已有实体 &amp; 不加码" });
    const next = messages("zh").notifyNext;
    const bodies = calls.map((c) => JSON.parse(String(c.init.body)));
    expect(bodies[0].text.split("\n")[2]).toBe(`${next}a&lt;b&gt;&amp;c`);
    expect(bodies[1].text.split("\n")[2]).toBe(`${next}已有实体 &amp;amp; 不加码`);
    expect(bodies[0].action).toBe("a<b>&c");
    expect(bodies[1].action).toBe("已有实体 &amp; 不加码");
  });

  it("action 超过 1500 码点时截断并注明：按码点数（不是 UTF-16 单元）、payload.action 不截断，四行里链接行不被切掉", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
    // 😀 是代理对（2 个 UTF-16 单元、1 个码点）：1501 个码点按码点截到 1500，按 UTF-16 截会劈开代理对
    // 😀 is a surrogate pair (2 UTF-16 units, 1 code point): 1501 code points clip to 1500 by code point; UTF-16 slicing would split a pair
    const action = "😀".repeat(1501);
    const link = "https://github.com/o/r/issues/1";
    await notify({ event: "stuck", issue: "1", url: link, reason: "r", action });
    const body = JSON.parse(String(calls[0].init.body));
    const M = messages("zh");
    const lines = body.text.split("\n");
    expect(lines[2]).toBe(`${M.notifyNext}${"😀".repeat(1500)}${M.notifyActionTruncated}`);
    expect(lines).toHaveLength(4);
    expect(lines[3]).toBe(`${M.notifyLink}${link} — ${M.notifyUiHint}`);
    expect(body.action).toBe(action);
  });

  it("英文版四行正文单独一版：Why: / Next: / Link: 与 Run `sandpipe ui` locally to view（没有链接时第 4 行只留提示）", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "en", fetcher });
    await notify({ event: "leftForHuman", issue: "7", reason: "not merged", action: "merge the PR by hand" });
    const body = JSON.parse(String(calls[0].init.body));
    const M = messages("en");
    expect(body.text).toBe([M.notifyText("leftForHuman", "7", undefined), `${M.notifyWhy}not merged`, `${M.notifyNext}merge the PR by hand`, M.notifyUiHint].join("\n"));
    expect(body.action).toBe("merge the PR by hand");
  });

  it("没有链接时 body 不带 url 字段；英文文案单独一版", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "en", fetcher });
    await notify({ event: "leftForHuman", issue: "7", reason: "not merged" });
    const body = JSON.parse(String(calls[0].init.body));
    expect("url" in body).toBe(false);
    expect(body.text).toContain("#7");
    expect(body.text).toContain("left for a human");
    expect(body.text).toContain("not merged");
  });

  it("新事件 diskLow / budget / scheduleFailing / exited / digest：不带议题号也能发，body 无 issue / url 字段，中文文案含事件说法和原因", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
    await notify({ event: "diskLow", reason: "/var/lib/containers/storage: low" });
    await notify({ event: "budget", reason: "当天 token 合计已到上限" });
    await notify({ event: "scheduleFailing", reason: "连续第 2 轮撞上临时错误" });
    await notify({ event: "exited", reason: "运行结束" });
    await notify({ event: "digest", reason: "今天有 2 件事等你处理。" });
    const bodies = calls.map((c) => JSON.parse(String(c.init.body)));
    expect(bodies.map((b) => b.event)).toEqual(["diskLow", "budget", "scheduleFailing", "exited", "digest"]);
    for (const b of bodies) {
      expect("issue" in b).toBe(false);
      expect("url" in b).toBe(false);
    }
    expect(bodies[0].reason).toBe("/var/lib/containers/storage: low");
    expect(bodies[0].text).toContain("磁盘剩余不足");
    expect(bodies[1].text).toContain("当天预算到上限");
    expect(bodies[2].text).toContain("调度连续失败");
    expect(bodies[3].text).toContain("控制进程退出了");
    expect(bodies[4].text).toContain("每日待办汇总");
    expect(bodies[4].text).toContain("2 件事等你处理");
  });

  it("新事件的英文文案单独一版：event 名是代码，text 用英文事件说法和原因", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "en", fetcher });
    await notify({ event: "diskLow", reason: "/var/lib/containers/storage: low" });
    await notify({ event: "budget", reason: "today's token total is over the cap" });
    await notify({ event: "scheduleFailing", reason: "2 failed passes in a row" });
    await notify({ event: "exited", reason: "the run finished" });
    await notify({ event: "digest", reason: "2 to-dos waiting today." });
    const bodies = calls.map((c) => JSON.parse(String(c.init.body)));
    expect(bodies[0].text).toContain("disk space low");
    expect(bodies[1].text).toContain("day budget cap reached");
    expect(bodies[2].text).toContain("scheduling failing in a row");
    expect(bodies[3].text).toContain("the control process exited");
    expect(bodies[4].text).toContain("daily to-do digest");
    expect(bodies[0].text).toContain("/var/lib/containers/storage: low");
  });

  it("遍历全部事件（中文）：text 恰好四行，第 3 行有反引号命令，第 4 行含 sandpipe ui，全文没有控制台地址", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
    for (const event of NOTIFY_EVENTS) await notify({ event, issue: "12", reason: "r" });
    const M = messages("zh");
    const bodies = calls.map((c) => JSON.parse(String(c.init.body)));
    expect(bodies).toHaveLength(NOTIFY_EVENTS.length);
    for (const body of bodies) {
      const lines = body.text.split("\n");
      expect(lines).toHaveLength(4);
      expect(lines[0]).toContain("#12");
      expect(lines[1]).toBe(`${M.notifyWhy}r`);
      expect(lines[2].startsWith(M.notifyNext)).toBe(true);
      expect(lines[2].slice(M.notifyNext.length)).not.toBe("");
      expect(lines[2]).toMatch(/`[^`]+`/);
      expect(lines[3]).toBe(M.notifyUiHint);
      expect(body.text).not.toContain("127.0.0.1");
      expect(body.text).not.toContain("localhost");
      expect(body.text).not.toContain("token=");
    }
    // 带议题号时 stuck 的建议把号代进命令里。 / With a ticket number, stuck's suggestion carries it into the command.
    expect(bodies[NOTIFY_EVENTS.indexOf("stuck")].text.split("\n")[2]).toContain("edit 12");
  });

  it("遍历全部事件（英文）：四行格式、下一步有反引号命令、第 4 行含 sandpipe ui，全文没有控制台地址", async () => {
    const { calls, fetcher } = capture();
    const notify = createNotifier({ url: "https://hooks.example/z", language: "en", fetcher });
    for (const event of NOTIFY_EVENTS) await notify({ event, url: "https://github.com/o/r/issues/12", reason: "r" });
    const M = messages("en");
    expect(calls).toHaveLength(NOTIFY_EVENTS.length);
    for (const call of calls) {
      const body = JSON.parse(String(call.init.body));
      const lines = body.text.split("\n");
      expect(lines).toHaveLength(4);
      expect(lines[1]).toBe(`${M.notifyWhy}r`);
      expect(lines[2].startsWith(M.notifyNext)).toBe(true);
      expect(lines[2]).toMatch(/`[^`]+`/);
      expect(lines[3]).toBe(`${M.notifyLink}https://github.com/o/r/issues/12 — ${M.notifyUiHint}`);
      expect(body.text).not.toContain("127.0.0.1");
      expect(body.text).not.toContain("localhost");
      expect(body.text).not.toContain("token=");
    }
  });

  it("controllerIdle 的第 3 行是排查方向（中英）：不说「属正常」/ normal，带 `sandpipe doctor`", async () => {
    for (const language of ["zh", "en"] as const) {
      const { calls, fetcher } = capture();
      const notify = createNotifier({ url: "https://hooks.example/z", language, fetcher });
      await notify({ event: "controllerIdle", reason: "r" });
      const line = JSON.parse(String(calls[0].init.body)).text.split("\n")[2];
      expect(line).not.toContain("属正常");
      expect(line).not.toMatch(/normal/i);
      expect(line).toContain("`sandpipe doctor`");
    }
  });

  it("prAwaitingMerge 带 issue 时按议题号找 PR（中英）：第 3 行不把议题号当 PR 号拼 gh pr merge", async () => {
    for (const language of ["zh", "en"] as const) {
      const { calls, fetcher } = capture();
      const notify = createNotifier({ url: "https://hooks.example/z", language, fetcher });
      await notify({ event: "prAwaitingMerge", issue: "42", reason: "r" });
      const line = JSON.parse(String(calls[0].init.body)).text.split("\n")[2];
      expect(line).not.toContain("gh pr merge 42");
      expect(line).toContain('`gh pr list --search "42"`');
    }
  });

  it("reason 里有登记过的敏感值时，「为什么」行在 text 里替换成 ***（createNotifier 兜底；payload.reason 按调用方传入原样）", async () => {
    resetSecretsForTest();
    registerSecret("supersecrettoken99");
    try {
      const { calls, fetcher } = capture();
      const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher });
      await notify({ event: "stuck", issue: "1", reason: "令牌 supersecrettoken99 已泄漏" });
      const body = JSON.parse(String(calls[0].init.body));
      expect(body.text.split("\n")[1]).toBe(`${messages("zh").notifyWhy}令牌 *** 已泄漏`);
      expect(body.text).not.toContain("supersecrettoken99");
      expect(body.reason).toBe("令牌 supersecrettoken99 已泄漏");
    } finally {
      resetSecretsForTest();
    }
  });

  it("套 redactingNotifier 后 payload.reason 也脱敏（照 redact.test.ts 的包装用例）", async () => {
    resetSecretsForTest();
    registerSecret("supersecrettoken99");
    try {
      const { calls, fetcher } = capture();
      const notify = redactingNotifier(createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher }), redactKnown);
      await notify({ event: "stuck", issue: "1", reason: "令牌 supersecrettoken99 已泄漏" });
      const body = JSON.parse(String(calls[0].init.body));
      expect(body.text.split("\n")[1]).toBe(`${messages("zh").notifyWhy}令牌 *** 已泄漏`);
      expect(body.reason).toBe("令牌 *** 已泄漏");
      expect(body.text).not.toContain("supersecrettoken99");
    } finally {
      resetSecretsForTest();
    }
  });

  it("exited 的原因文案（#398）：信号版写明信号和进行中的议题（空时写明），结束版分全部完成 / 空转 / 指定议题交给人", () => {
    expect(messages("zh").notifyExitedSignal("SIGINT", ["47", "48"])).toContain("SIGINT");
    expect(messages("zh").notifyExitedSignal("SIGINT", ["47", "48"])).toContain("#47、#48");
    expect(messages("zh").notifyExitedSignal("SIGTERM", [])).toContain("没有进行中的议题");
    expect(messages("zh").notifyExitedEnd("done")).toContain("全部完成");
    expect(messages("zh").notifyExitedEnd("idle")).toContain("空转");
    expect(messages("zh").notifyExitedEnd("only")).toContain("交给人");
  });

  it("exited 的原因文案英文单独一版", () => {
    expect(messages("en").notifyExitedSignal("SIGTERM", ["47"])).toContain("SIGTERM");
    expect(messages("en").notifyExitedSignal("SIGTERM", ["47"])).toContain("#47");
    expect(messages("en").notifyExitedSignal("SIGINT", [])).toContain("no ticket was in progress");
    expect(messages("en").notifyExitedEnd("done")).toContain("all done");
    expect(messages("en").notifyExitedEnd("idle")).toContain("idle");
    expect(messages("en").notifyExitedEnd("only")).toContain("with a human");
  });

  it("fetch 抛错或非 2xx 时只 warn 一行、不 reject，警告里没有 webhook URL", async () => {
    const warns: string[] = [];
    const throwing = createNotifier({
      url: "https://hooks.example/secret",
      language: "zh",
      fetcher: (async () => {
        throw new Error("network down");
      }) as typeof fetch,
      warn: (l) => warns.push(l),
      sleep: async () => {},
    });
    await expect(throwing({ event: "stuck", issue: "1", reason: "r" })).resolves.toBeUndefined();
    const failing = createNotifier({
      url: "https://hooks.example/secret",
      language: "zh",
      fetcher: (async () => new Response("nope", { status: 500 })) as typeof fetch,
      warn: (l) => warns.push(l),
      sleep: async () => {},
    });
    await expect(failing({ event: "stuck", issue: "1", reason: "r" })).resolves.toBeUndefined();
    expect(warns).toHaveLength(2);
    for (const line of warns) {
      expect(line).not.toContain("hooks.example");
      expect(line).not.toContain("secret");
    }
  });

  it("飞书带签名密钥：fetch 抛错时警告里没有 URL 也没有密钥（错误文本先逐个抹掉，#1013）", async () => {
    const warns: string[] = [];
    const calls: { url: string; init: RequestInit }[] = [];
    const notify = createNotifier({
      url: "https://hooks.example/feishu-url",
      language: "zh",
      format: "feishu",
      secret: "sk-feishu-secret",
      now: () => 1700000000000,
      fetcher: (async (url: string | RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        throw new Error(`dial ${String(url)} with sk-feishu-secret failed`);
      }) as typeof fetch,
      warn: (l) => warns.push(l),
      sleep: async () => {},
    });
    await expect(notify({ event: "stuck", issue: "1", reason: "r" })).resolves.toBeUndefined();
    // 发出去的 body 是飞书 text 消息、带秒级 timestamp 和签名（签名算法的已知答案在 notify-targets.test.ts）。
    // The body that goes out is a Feishu text message with a second-based timestamp and the sign (the signing
    // algorithm's known answers live in notify-targets.test.ts).
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.msg_type).toBe("text");
    expect(body.timestamp).toBe("1700000000");
    expect(typeof body.sign).toBe("string");
    expect(body.sign).not.toBe("");
    expect(warns).toHaveLength(1);
    expect(warns[0]).not.toContain("hooks.example");
    expect(warns[0]).not.toContain("sk-feishu-secret");
    expect(warns[0]).toContain("dial");
  });

  it("旧配置兼容：只给 url（format 缺省）与显式 format generic 的 payload 逐字一致——text / event / issue / url / reason / action 键完全相同", async () => {
    const legacy: { init: RequestInit }[] = [];
    const explicit: { init: RequestInit }[] = [];
    const mk = (sink: { init: RequestInit }[], format?: "generic") =>
      createNotifier({
        url: "https://hooks.example/z",
        language: "zh",
        ...(format ? { format } : {}),
        fetcher: (async (_url: string | RequestInfo | URL, init?: RequestInit) => {
          sink.push({ init: init ?? {} });
          return new Response("{}");
        }) as typeof fetch,
      });
    const e = { event: "stuck" as const, issue: "132", url: "https://github.com/o/r/issues/132", reason: "实现没做完", action: "去 #132 看评审意见 & 改完再跑" };
    await mk(legacy)(e);
    await mk(explicit, "generic")(e);
    expect(explicit[0].init.body).toBe(legacy[0].init.body);
    const body = JSON.parse(String(legacy[0].init.body));
    expect(Object.keys(body).sort()).toEqual(["action", "event", "issue", "reason", "text", "url"]);
    expect(body.text.split("\n")).toHaveLength(4);
  });

  it("fetch 抛错时警告写明错误类型：超时（AbortSignal.timeout 的 reason，name 为 TimeoutError）", async () => {
    const warns: string[] = [];
    const notify = createNotifier({
      url: "https://hooks.example/z",
      language: "zh",
      fetcher: (async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }) as typeof fetch,
      warn: (l) => warns.push(l),
      sleep: async () => {},
    });
    await notify({ event: "stuck", issue: "1", reason: "r" });
    expect(warns).toEqual(["  ⚠ 通知发送失败（TimeoutError），不影响运行"]);
  });

  it("fetch 抛错时警告写明错误类型：cause 的 code（ECONNRESET）；cause 是 AggregateError 时取 errors[0].code", async () => {
    const warns: string[] = [];
    const reset = createNotifier({
      url: "https://hooks.example/z",
      language: "zh",
      fetcher: (async () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
      }) as typeof fetch,
      warn: (l) => warns.push(l),
      sleep: async () => {},
    });
    await reset({ event: "stuck", issue: "1", reason: "r" });
    const aggregate = createNotifier({
      url: "https://hooks.example/z",
      language: "zh",
      fetcher: (async () => {
        throw new TypeError("fetch failed", {
          cause: new AggregateError([Object.assign(new Error("dns"), { code: "ENOTFOUND" })], "all failed"),
        });
      }) as typeof fetch,
      warn: (l) => warns.push(l),
      sleep: async () => {},
    });
    await aggregate({ event: "stuck", issue: "1", reason: "r" });
    expect(warns).toEqual(["  ⚠ 通知发送失败（ECONNRESET），不影响运行", "  ⚠ 通知发送失败（ENOTFOUND），不影响运行"]);
  });

  it("取不到类型时退回错误文本，message 里带 webhook URL 时先抹掉", async () => {
    const warns: string[] = [];
    const notify = createNotifier({
      url: "https://hooks.example/secret",
      language: "zh",
      fetcher: (async () => {
        throw new Error("Failed to parse URL from https://hooks.example/secret");
      }) as typeof fetch,
      warn: (l) => warns.push(l),
      sleep: async () => {},
    });
    await notify({ event: "stuck", issue: "1", reason: "r" });
    expect(warns).toEqual(["  ⚠ 通知发送失败（Failed to parse URL from …），不影响运行"]);
  });

  it("英文文案写明错误类型（保留 Notify webhook failed 子串）", async () => {
    setTermLanguage("en", {});
    try {
      const warns: string[] = [];
      const notify = createNotifier({
        url: "https://hooks.example/z",
        language: "en",
        fetcher: (async () => {
          throw new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) });
        }) as typeof fetch,
        warn: (l) => warns.push(l),
        sleep: async () => {},
      });
      await notify({ event: "stuck", issue: "1", reason: "r" });
      expect(warns).toEqual(["  ⚠ Notify webhook failed (ECONNRESET); the run continues"]);
    } finally {
      setTermLanguage("zh", {});
    }
  });

  /** 按调用次数返回不同结果（抛错或 Response）的 fetcher；越界时重复最后一步。 / A fetcher returning a different result per call (throwing or a Response); past the end it repeats the last step. */
  const sequence = (steps: (() => Response)[]) => {
    const calls: { url: string; init: RequestInit }[] = [];
    let i = 0;
    return {
      calls,
      fetcher: (async (url: string | RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return steps[Math.min(i++, steps.length - 1)]();
      }) as typeof fetch,
    };
  };

  /** 记录 ms 的假 sleep。 / A fake sleep recording the waited ms. */
  const sleepLog = () => {
    const sleeps: number[] = [];
    return { sleeps, sleep: async (ms: number) => void sleeps.push(ms) };
  };

  it("抛错后等 5 秒重试一次：重试成功就不警告", async () => {
    const { calls, fetcher } = sequence([
      () => {
        throw new Error("network down");
      },
      () => new Response("{}"),
    ]);
    const { sleeps, sleep } = sleepLog();
    const warns: string[] = [];
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher, warn: (l) => warns.push(l), sleep });
    await notify({ event: "stuck", issue: "1", reason: "r" });
    expect(calls).toHaveLength(2);
    expect(warns).toEqual([]);
    expect(sleeps).toEqual([5000]);
  });

  it("重试也抛错：只 warn 一行，带错误类型、不含 webhook URL", async () => {
    const warns: string[] = [];
    const notify = createNotifier({
      url: "https://hooks.example/secret",
      language: "zh",
      fetcher: (async () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) });
      }) as typeof fetch,
      warn: (l) => warns.push(l),
      sleep: async () => {},
    });
    await notify({ event: "stuck", issue: "1", reason: "r" });
    expect(warns).toEqual(["  ⚠ 通知发送失败（ECONNRESET），不影响运行"]);
    expect(warns[0]).not.toContain("hooks.example");
  });

  it("4xx（除 429）不重试：404 只发一次、不睡，警告带状态码", async () => {
    const { calls, fetcher } = sequence([() => new Response("nope", { status: 404 })]);
    const { sleeps, sleep } = sleepLog();
    const warns: string[] = [];
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher, warn: (l) => warns.push(l), sleep });
    await notify({ event: "stuck", issue: "1", reason: "r" });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(warns).toEqual(["  ⚠ 通知发送失败（HTTP 404），不影响运行"]);
  });

  it("5xx 和 429 重试一次：重试后仍失败按最后一次的结果警告", async () => {
    for (const status of [500, 429]) {
      const { calls, fetcher } = sequence([
        () => new Response("nope", { status }),
        () => new Response("still no", { status: 503 }),
      ]);
      const { sleeps, sleep } = sleepLog();
      const warns: string[] = [];
      const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher, warn: (l) => warns.push(l), sleep });
      await notify({ event: "stuck", issue: "1", reason: "r" });
      expect(calls).toHaveLength(2);
      expect(sleeps).toEqual([5000]);
      expect(warns).toEqual(["  ⚠ 通知发送失败（HTTP 503），不影响运行"]);
    }
  });

  it("retry: false：抛错只发一次、不睡，仍只 warn 一行", async () => {
    const { calls, fetcher } = sequence([
      () => {
        throw new Error("network down");
      },
      () => new Response("{}"),
    ]);
    const { sleeps, sleep } = sleepLog();
    const warns: string[] = [];
    const notify = createNotifier({ url: "https://hooks.example/z", language: "zh", fetcher, warn: (l) => warns.push(l), sleep, retry: false });
    await notify({ event: "crashed", reason: "r" });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(warns).toEqual(["  ⚠ 通知发送失败（network down），不影响运行"]);
  });

  it("没配 URL 时是空操作，不发起请求", async () => {
    let called = 0;
    const fetcher = (async () => {
      called++;
      return new Response("{}");
    }) as typeof fetch;
    const notify = createNotifier({ language: "zh", fetcher });
    await notify({ event: "leftForHuman", issue: "9", reason: "r" });
    expect(called).toBe(0);
  });
});
