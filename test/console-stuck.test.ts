// 控制台人工决定（#1004）与卡住分类（#1220）的纯函数：latestStuck 只采信宿主机 / agent 身份写的评论（陌生作者
// 带 needs-human 标记或 `## 选项` 的也不采信）、取最新一条、reason 去掉标记行后过脱敏再截 4000（代理对不劈开）；
// 并把卡住分成两种——有可信的 needs-human 问题且未决定、之后没有出错停下评论的是 decide（做决定），其余（沙箱
// / 门槛 / 落地出错这类宿主机停下评论）是 error，归类短标签与摘录都取自最新一条停下评论；stopCategory 只认中英
// 两种停下文案的前缀，认不出返回空串。stripCommentMarkers 循环去定界符，`<!<!---->--` 这类拼接残留也不留。
// 畸形输入不抛错。
// The manual decision's (#1004) and the stuck classification's (#1220) pure functions: latestStuck honours only
// comments by the host / agent identities (a stranger's comment is refused even when it carries the needs-human
// marker or `## 选项`), takes the latest one, and its reason drops the marker lines, goes through redaction and is
// capped at 4000 (no surrogate split down the middle); stuck tickets come in two kinds — decide (do decide) when a
// trusted needs-human question is undecided and no error stop comment follows it, error (stopped on error) for the
// rest (sandbox / gate / landing stops), with the category label and excerpt taken from the latest stop comment;
// stopCategory only honours the stop-copy prefixes in either language and returns "" when nothing matches.
// stripCommentMarkers loops the delimiters away, leaving no residue from spliced constructs like `<!<!---->--`.
// Malformed input never throws.
import { describe, expect, it } from "vitest";
import {
  isDecisionBody,
  latestStuck,
  STUCK_EXCERPT_MAX,
  stopCategory,
  stripCommentMarkers,
  stuckCategoryLabels,
  stuckLogins,
  stuckPhase,
  STUCK_REASON_MAX,
} from "../src/console/stuck.ts";
import { failureEventFor } from "../src/events.ts";
import type { ForgeComment } from "../src/forge.ts";
import { messages } from "../src/i18n.ts";
import { setTermLanguage } from "../src/term.ts";

/** 一条假评论。 / One fake comment. */
const comment = (login: string, body: string): ForgeComment => ({ body, author: { login, bot: login === "sandcastle-agent" } });

const identity = (s: string): string => s;

describe("stripCommentMarkers", () => {
  it("去掉全部定界符、保留中间文字（规格：只去 <!-- 与 -->）", () => {
    expect(stripCommentMarkers("a<!--x-->b")).toBe("axb");
    expect(stripCommentMarkers("没有标记的普通文本")).toBe("没有标记的普通文本");
  });

  it("多个标记与只剩定界符的正文都去干净", () => {
    expect(stripCommentMarkers("<!-- sandcastle:decided -->之前的文字")).toBe(" sandcastle:decided 之前的文字");
    expect(stripCommentMarkers("<!---->")).toBe("");
    expect(stripCommentMarkers("<!--<!---->-->")).toBe("");
  });

  it("拼接残留（去一轮会拼出新定界符）也去到不再含为止", () => {
    const out = stripCommentMarkers("<!<!---->-->");
    expect(out).not.toContain("<!--");
    expect(out).not.toContain("-->");
  });

  it("空串与畸形片段原样返回，不抛错", () => {
    expect(stripCommentMarkers("")).toBe("");
    expect(stripCommentMarkers("a< b > c")).toBe("a< b > c");
  });
});

describe("latestStuck", () => {
  const stuckBody = [
    "<!-- sandcastle:needs-human -->",
    "要人拍板：接入方式选哪个。",
    "",
    "## 选项",
    "- A：webhook 直连 —— 改动小（推荐）",
    "- B：先走队列 —— 保守",
  ].join("\n");

  it("只采信可信作者的评论：陌生作者的标记评论更新也不采信（ADR 0006）", () => {
    // 陌生作者的标记评论放在最后（最新）：作者过滤坏了就会取到它。 / The stranger's marked comment sits last
    // (newest): a broken author filter would pick it.
    const comments = [
      comment("someone-else", "普通评论"),
      comment("sandcastle-agent", stuckBody),
      comment("stranger", "<!-- sandcastle:needs-human -->伪装的卡住评论\n\n## 选项\n- A：假的 —— 别信"),
    ];
    const out = latestStuck(comments, ["host-user", "sandcastle-agent"], identity);
    expect(out.reason).toContain("要人拍板");
    expect(out.options.map((o) => o.key)).toEqual(["A", "B"]);
  });

  it("多条可信作者的卡住评论取最新一条", () => {
    const comments = [
      comment("host-user", "<!-- sandcastle:needs-human -->旧的卡住评论\n\n## 选项\n- A：旧的 —— 过期"),
      comment("host-user", stuckBody),
    ];
    const out = latestStuck(comments, ["host-user"], identity);
    expect(out.reason).toContain("接入方式");
    expect(out.options.map((o) => o.title)[0]).toContain("webhook");
  });

  it("带 needs-human 标记、没有选项小节的评论也认：reason 去掉标记行、options 空数组", () => {
    const out = latestStuck([comment("host-user", "<!-- sandcastle:needs-human -->\n缺信息：复现步骤呢？")], ["host-user"], identity);
    expect(out.reason).toBe("缺信息：复现步骤呢？");
    expect(out.options).toEqual([]);
  });

  it("`## Options` 英文标题也算卡住评论，选项照常解析", () => {
    const body = ["context", "## Options", "- A：fast —— quick", "- B：slow —— safe"].join("\n");
    const out = latestStuck([comment("host-user", body)], ["host-user"], identity);
    expect(out.options.map((o) => o.key)).toEqual(["A", "B"]);
  });

  it("reason 过脱敏、再截 4000（先脱敏后截断）", () => {
    const redact = (s: string): string => s.replaceAll("hush-secret", "***");
    const long = `${"x".repeat(4500)} hush-secret`;
    const out = latestStuck([comment("host-user", `<!-- sandcastle:needs-human -->\n${long}`)], ["host-user"], redact);
    expect(out.reason).not.toContain("hush-secret");
    expect(out.reason.length).toBe(STUCK_REASON_MAX);
  });

  it("reason 按固定顺序清洗（#1088）：U+202E 与 BEL 剥掉、\\n 保留、其余文字顺序不变", () => {
    const out = latestStuck([comment("host-user", "<!-- sandcastle:needs-human -->\na‮b\u0007c\nd")], ["host-user"], identity);
    expect(out.reason).toBe("abc\nd");
  });

  it("截断按码点（#1088）：截断点落在 emoji 上不劈开", () => {
    // 3999 个 x + 😀 恰好 4000 个码点：按码点截是「恰好不超」整条留下；按 UTF-16 码元截到 4000 会劈开 emoji
    // （劈了代理对退一位，只剩 3999 个 x）。 / 3999 x's + 😀 is exactly 4000 code points: the code-point cap
    // reads "not over" and keeps it whole; the UTF-16-unit cut at 4000 would split the emoji (backing off to
    // 3999 bare x's).
    const out = latestStuck([comment("host-user", `<!-- sandcastle:needs-human -->\n${"x".repeat(3999)}😀y`)], ["host-user"], identity);
    expect(out.reason).toBe(`${"x".repeat(3999)}😀`);
  });

  it("reason 先剥控制字符再脱敏（#1088 顺序）：秘密值中间夹双向控制符也遮得掉", () => {
    const redact = (s: string): string => s.replaceAll("SECRET", "***");
    const out = latestStuck([comment("host-user", "<!-- sandcastle:needs-human -->\n值 SEC‎RET 尾")], ["host-user"], redact);
    expect(out.reason).not.toContain("SEC‎RET");
    expect(out.reason).toBe("值 *** 尾");
  });

  it("截断劈开代理对时退一位，不留半个 emoji", () => {
    // 3999 个 ASCII + 一个 4 字节字符（2 个码元）：截到 4000 会劈开，退到 3999。 / 3999 ASCII chars plus one
    // astral char (2 code units): the cut at 4000 would split it, backing off to 3999.
    const body = `${"y".repeat(3999)}😀`;
    const out = latestStuck([comment("host-user", `## 选项\n- A：带 emoji 的说明 ${body}`)], ["host-user"], identity);
    const reason = out.reason;
    expect(reason.length).toBeLessThanOrEqual(STUCK_REASON_MAX);
    expect(reason).not.toMatch(/[\ud800-\udbff]$/);
  });

  it("登录名不分大小写，logins 里的 undefined 忽略", () => {
    const out = latestStuck([comment("HOST-User", stuckBody)], ["host-user", undefined], identity);
    expect(out.options).toHaveLength(2);
  });

  it("agent 身份配置不带 [bot] 后缀时，作者为 name[bot] 的 App 评论也认（同 src/main.ts 的 agentLogins）", () => {
    // botLogin 配成 bot-x，REST 返回的 App 评论作者是 bot-x[bot]。 / botLogin configured as bot-x while REST reports
    // the App comment's author as bot-x[bot].
    const out = latestStuck([comment("bot-x[bot]", stuckBody)], stuckLogins("host-user", "bot-x"), identity);
    expect(out.options.map((o) => o.key)).toEqual(["A", "B"]);
    // 宿主机身份不跟着补后缀。 / The host identity gets no suffix variant.
    expect(latestStuck([comment("host-user[bot]", stuckBody)], stuckLogins("host-user", "bot-x"), identity).options).toEqual([]);
  });

  it("没有卡住评论返回空 reason 和空选项，不抛错（#1220 起没有停下评论也归不了类，mode=error）", () => {
    const empty = { reason: "", options: [], found: false, decided: false, mode: "error", category: "", excerpt: "" };
    expect(latestStuck([], ["host-user"], identity)).toEqual(empty);
    expect(latestStuck([comment("host-user", "普通讨论，没有标记")], ["host-user"], identity)).toEqual(empty);
    expect(latestStuck([comment("stranger", stuckBody)], ["host-user"], identity)).toEqual(empty);
  });
});

describe("stopCategory 与卡住分类（#1220）", () => {
  /** 宿主机的托管停下评论（needsDecision 文案原文）。 / The host's companion stop comment (verbatim needsDecision copy). */
  const companion =
    "Sandcastle 停下了：implementer 遇到必须由人拍板的设计决定（见上面 implementer 的评论）。拍板后在议题上回复，去掉 sandcastle:stuck 即可接着跑。";
  /** agent 的 needs-human 问题评论。 / The agent's needs-human question comment. */
  const question = [
    "<!-- sandcastle:needs-human -->",
    "要人拍板：接入方式选哪个。",
    "",
    "## 选项",
    "- A：webhook 直连 —— 改动小（推荐）",
    "- B：先走队列 —— 保守",
  ].join("\n");

  it("宿主机停下评论按开头归类：沙箱、podman、门槛、落地、要人拍板", () => {
    expect(stopCategory("Sandcastle 停下了：沙箱出错：WorktreeError: Provider 'podman' create failed")).toBe("沙箱出错");
    expect(stopCategory("Sandcastle 停下了：podman 连不上（重试多次仍失败）：EOF")).toBe("podman 连不上");
    expect(stopCategory("Sandcastle 停下了：门槛依赖的服务连不上（`vitest`），重试用完仍未恢复。")).toBe("门槛服务连不上");
    expect(stopCategory("Sandcastle 停下了：落地（push / 开 PR / 合并）出错，本地分支 `sandcastle/x` 保留。\n\ngit push 被拒。")).toBe("落地出错");
    expect(stopCategory(companion)).toBe("要人拍板");
  });

  it("英文停下评论也归类，归类标签跟随当前语言（SANDPIPE_LANG=en 时出英文）", () => {
    try {
      setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
      expect(stopCategory("Sandcastle stopped: sandbox error: WorktreeError: Provider 'podman' create failed")).toBe("sandbox error");
      expect(stopCategory("Sandcastle stopped: A service the gate depends on is unreachable (`vitest`) and still wasn't back after the retries.")).toBe("gate service down");
      expect(stopCategory("Sandcastle stopped: landing (push / open PR / merge) failed; the local branch `x` is kept.")).toBe("landing error");
      // 中文正文在英文界面下也认（前缀两种语言都认），标签出英文。 / The Chinese body still classifies (prefixes
      // match either language); the label comes out in English.
      expect(stopCategory("Sandcastle 停下了：沙箱出错：boom")).toBe("sandbox error");
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("stuckCategoryLabels：13 个归类短标签按固定顺序排成一列，中英同序、各自不重复——页面按它在两种语言的写法间对上（#1377）", () => {
    const zh = stuckCategoryLabels("zh");
    const en = stuckCategoryLabels("en");
    expect(zh).toEqual(["沙箱出错", "podman 连不上", "门槛服务连不上", "落地出错", "要人拍板", "服务容器停了", "服务不可达", "认证失效", "agent 空闲超时", "花费超限", "依赖没就绪", "没跑完", "没有改动"]);
    expect(en).toEqual(["sandbox error", "podman unreachable", "gate service down", "landing error", "needs a decision", "service container down", "service unreachable", "auth failure", "agent idle timeout", "spend cap reached", "dependency not ready", "incomplete run", "no changes"]);
    // 两列都不带换行（页面按行拼、按行拆）、各自不重复（按下标配对不出歧义）。 / Neither column carries a
    // newline (the page joins and splits by line) and each holds no repeats (index pairing stays unambiguous).
    for (const col of [zh, en]) {
      expect(col).toHaveLength(13);
      expect(col.some((s) => s === "" || s.includes("\n"))).toBe(false);
      expect(new Set(col).size).toBe(13);
    }
    // 同一条停下评论在两种语言下归出的标签落在两列的同一个位置——停评论按控制器的语言写、页面按另一种语言显示
    // 时，页面据此认出摘录开头的前缀。 / One stop comment classifies to labels sitting at the same index of both
    // columns — how the page recognizes an excerpt's opening prefix when the comment is written in the
    // controller's language and the page shows the other one.
    const bodies = [
      "Sandcastle 停下了：沙箱出错：WorktreeError: Provider 'podman' create failed",
      "Sandcastle 停下了：podman 连不上（重试多次仍失败）：EOF",
      "Sandcastle 停下了：门槛依赖的服务连不上（`vitest`），重试用完仍未恢复。",
      "Sandcastle 停下了：落地（push / 开 PR / 合并）出错，本地分支 `sandcastle/x` 保留。\n\ngit push 被拒。",
      companion,
    ];
    const zhAt = bodies.map((b) => zh.indexOf(stopCategory(b)));
    expect(zhAt.every((i) => i >= 0)).toBe(true);
    try {
      setTermLanguage(undefined, { SANDPIPE_LANG: "en" });
      expect(bodies.map((b) => en.indexOf(stopCategory(b)))).toEqual(zhAt);
    } finally {
      setTermLanguage(undefined, { SANDPIPE_LANG: "zh" });
    }
  });

  it("认不出的正文返回空串：普通评论、没见过的机器话、needs-human 问题评论都不归类", () => {
    expect(stopCategory("普通讨论，没有标记")).toBe("");
    expect(stopCategory("Sandcastle 停下了：完全没见过的机器话")).toBe("");
    expect(stopCategory("<!-- sandcastle:needs-human -->\n要人拍板：接入方式选哪个。")).toBe("");
    expect(stopCategory("")).toBe("");
  });

  it("出错停下的卡住：没有 needs-human 标记时 mode=error，category 与 excerpt 取最后一条宿主机停下评论", () => {
    const out = latestStuck(
      [comment("host-user", "Sandcastle 停下了：沙箱出错：WorktreeError: Provider 'podman' create failed")],
      ["host-user"],
      identity,
    );
    expect(out).toEqual({
      reason: "",
      options: [],
      found: false,
      decided: false,
      mode: "error",
      category: "沙箱出错",
      excerpt: "沙箱出错：WorktreeError: Provider 'podman' create failed",
    });
  });

  it("有可信的 needs-human 问题、没决定、之后没有别的停下：mode=decide，category 与 excerpt 都空", () => {
    const out = latestStuck([comment("host-user", question)], ["host-user"], identity);
    expect(out).toMatchObject({ found: true, decided: false, mode: "decide", category: "", excerpt: "" });
    expect(out.options.map((o) => o.key)).toEqual(["A", "B"]);
  });

  it("托管停下（要人拍板）的宿主机评论跟在问题后面：仍算 decide，category 归「要人拍板」（excerpt 照算，页面在 decide 模式不用它）", () => {
    const out = latestStuck([comment("host-user", question), comment("host-user", companion)], ["host-user"], identity);
    expect(out).toMatchObject({ found: true, decided: false, mode: "decide", category: "要人拍板" });
    expect(out.excerpt).toContain("拍板后在议题上回复");
  });

  it("问题之后宿主机又发了出错停下的评论：mode=error（弹窗原因改用 excerpt，不再拿旧问题）", () => {
    const out = latestStuck([comment("host-user", question), comment("host-user", "Sandcastle 停下了：podman 连不上（重试多次仍失败）：EOF")], ["host-user"], identity);
    expect(out).toMatchObject({ mode: "error", category: "podman 连不上", decided: false });
    expect(out.excerpt).toBe("podman 连不上（重试多次仍失败）：EOF");
  });

  it("已有决定评论的仍是 error：行按钮不再回到做决定", () => {
    const out = latestStuck([comment("host-user", question), comment("host-user", companion), comment("host-user", "决定：A（经控制台）")], ["host-user"], identity);
    expect(out).toMatchObject({ decided: true, mode: "error" });
  });

  it("excerpt 脱敏并按码点截 600，先脱敏后截断、剥掉停下前缀", () => {
    const redact = (s: string): string => s.replaceAll("hush-secret", "***");
    const out = latestStuck([comment("host-user", `Sandcastle 停下了：沙箱出错：${"x".repeat(650)} hush-secret`)], ["host-user"], redact);
    expect(out.excerpt).not.toContain("hush-secret");
    expect(out.excerpt).toHaveLength(STUCK_EXCERPT_MAX);
    expect(out.excerpt.startsWith("沙箱出错：")).toBe(true);
  });

  it("excerpt 按固定顺序清洗（#1088）：U+202E 与 BEL 剥掉、其余顺序不变", () => {
    const out = latestStuck([comment("host-user", "Sandcastle 停下了：沙箱出错：a‮b\u0007c")], ["host-user"], identity);
    expect(out.excerpt).toBe("沙箱出错：abc");
  });
});

describe("stuckPhase（#1224：卡在哪个阶段，按 needs-human 事件 → 本次交付 stuck → 非 land 失败的优先级）", () => {
  /**
   * 一条失败事件（真实形状：reason 是分类器给的短原因，停评文本在 evidence——markStuck 不传 ctx.reason，见
   * failureEventFor）。 / One failure event (real shape: reason is the classifier's short reason and the stop text
   * sits in evidence — markStuck passes no ctx.reason; see failureEventFor).
   */
  const fev = (issue: string, phase: string, o: { delivery?: string; notify?: "stuck"; reason?: string; evidence?: string } = {}): Record<string, unknown> => ({
    at: "2026-12-29T03:00:00.000Z",
    issue,
    phase,
    class: "code",
    reason: o.reason ?? "no signal",
    evidence: o.evidence,
    delivery: o.delivery,
    notify: o.notify,
  });
  // needsDecision 停评文本（markStuck 经 failureEventFor 写进事件 evidence 字段，isDecisionStop 认中英两种）。 / The
  // needsDecision stop text (markStuck writes it into the event's evidence via failureEventFor; isDecisionStop honours both languages).
  const M = messages("zh");
  // 事件里存的是原始 needsDecision 文本，不带「Sandcastle 停下了：」前缀（前缀只进评论）。 / The event stores the raw
  // needsDecision text without the "Sandcastle stopped:" prefix (that prefix only goes into the comment).
  const decisionReason = M.needsDecision("峰值 120k/200k，4 次会话。", "已推到分支 sandcastle/issue-7。", "sandcastle:stuck");

  it("最新事件是 land 的 needsDecision 停下、实际卡在 implement：读作 implement（验收 1）", () => {
    const events = [fev("7", "implement"), fev("7", "land", { notify: "stuck", evidence: decisionReason })];
    expect(stuckPhase(events, "7")).toBe("implement");
  });

  it("真实 failureEventFor 写出的 needsDecision 事件（reason 是分类器短原因、停评在 evidence）读作 implement，中英都认（验收 1）", () => {
    for (const lang of ["zh", "en"] as const) {
      const L = messages(lang);
      const real = failureEventFor(L.needsDecision("峰值 120k/200k，4 次会话。", "已推到分支 sandcastle/issue-7。", "sandcastle:stuck"), {
        issue: "7",
        phase: "land",
        notify: "stuck",
        delivery: "d1",
      });
      // 锁住真实形状：reason 不是停评文本，停评在 evidence。 / Lock the real shape: reason isn't the stop text; evidence is.
      expect(typeof real.reason).toBe("string");
      expect(real.evidence).toBeTruthy();
      const events = [fev("7", "implement", { delivery: "d1" }), fev("7", "gate", { delivery: "d1" }), real as unknown as Record<string, unknown>];
      expect(stuckPhase(events, "7")).toBe("implement");
    }
  });

  it("needsDecision 的停评中英都认，事件按写入序取最新一条", () => {
    const MEN = messages("en");
    expect(stuckPhase([fev("7", "land", { notify: "stuck", evidence: MEN.needsDecision("a", "b", "sandcastle:stuck") })], "7")).toBe("implement");
    // 事件在前、之后的 implement 失败不算——优先级 ① 不看后面还有没有别的失败。 / The decision event comes
    // first and a later implement failure doesn't win — priority ① ignores later failures.
    const events = [fev("7", "land", { notify: "stuck", evidence: decisionReason }), fev("7", "implement")];
    expect(stuckPhase(events, "7")).toBe("implement");
  });

  it("优先级 ① 高于 ②：needsDecision 事件在前、普通 stuck 事件在后，仍取 implement", () => {
    const events = [fev("7", "land", { notify: "stuck", evidence: decisionReason }), fev("7", "gate", { notify: "stuck", delivery: "d1" })];
    expect(stuckPhase(events, "7")).toBe("implement");
  });

  it("优先级 ②：本次交付里 stuck 事件的 phase 赢过更晚的非 stuck 失败", () => {
    const events = [fev("7", "implement", { delivery: "d1" }), fev("7", "implement", { delivery: "d1", notify: "stuck" }), fev("7", "gate", { delivery: "d1" })];
    expect(stuckPhase(events, "7")).toBe("implement");
  });

  it("别的 delivery 的 stuck 事件不算，落到非 land 失败兜底", () => {
    const events = [fev("7", "implement", { delivery: "old", notify: "stuck" }), fev("7", "gate", { delivery: "new" })];
    expect(stuckPhase(events, "7")).toBe("gate");
  });

  it("旧交付的 needsDecision 事件不算（#1226）：本次交付的 stuck 事件落到第②档，取 gate", () => {
    const events = [fev("7", "implement", { delivery: "old", notify: "stuck", evidence: decisionReason }), fev("7", "gate", { delivery: "new", notify: "stuck" })];
    expect(stuckPhase(events, "7")).toBe("gate");
  });

  it("不带 delivery 的 needsDecision 事件算在本次交付里（#1226，规则同第②档）：后跟带 delivery 的 stuck gate 仍取 implement", () => {
    const events = [fev("7", "land", { notify: "stuck", evidence: decisionReason }), fev("7", "gate", { delivery: "d1", notify: "stuck" })];
    expect(stuckPhase(events, "7")).toBe("implement");
  });

  it("不带 delivery 的 stuck 事件算在本次交付里（953 演示形状：交付状态读不到时事件没有 delivery）", () => {
    const events = [fev("7", "implement", { notify: "stuck" }), fev("7", "gate", { delivery: "d1" })];
    expect(stuckPhase(events, "7")).toBe("implement");
  });

  it("优先级 ③：只有 land 的非 stuck 事件时不取（没有非 land 失败就 undefined）", () => {
    expect(stuckPhase([fev("7", "land")], "7")).toBeUndefined();
    expect(stuckPhase([fev("7", "land"), fev("7", "gate")], "7")).toBe("gate");
  });

  it("别的议题的事件跳过", () => {
    expect(stuckPhase([fev("8", "gate", { notify: "stuck" })], "7")).toBeUndefined();
    expect(stuckPhase([fev("8", "land"), fev("7", "prep")], "7")).toBe("prep");
  });

  it("phase 缺失 / 非字符串 / 空串的事件跳过，空事件流返回 undefined，不抛错", () => {
    expect(stuckPhase([], "7")).toBeUndefined();
    expect(stuckPhase([{ at: "", issue: "7", phase: 42, class: "code", reason: "" }, { at: "", issue: "7", class: "code", reason: "" }, { at: "", issue: "7", phase: "", class: "code", reason: "" }], "7")).toBeUndefined();
  });
});

describe("isDecisionBody 与 decided（#1004 评审：卡住之后已有决定）", () => {
  it("中英两种决定文案都认，普通评论与只有前缀的不算", () => {
    expect(isDecisionBody("决定：B（经控制台）")).toBe(true);
    expect(isDecisionBody("决定：先补测试再改（经控制台）\n")).toBe(true);
    expect(isDecisionBody("Decision: A (via console)")).toBe(true);
    expect(isDecisionBody("决定：（经控制台）")).toBe(false);
    expect(isDecisionBody("决定：B")).toBe(false);
    expect(isDecisionBody("我觉得决定：B（经控制台）")).toBe(false);
  });

  it("只看卡住评论之后的可信作者决定：之后有就 decided，之前的、陌生作者的都不算", () => {
    const stuck = "<!-- sandcastle:needs-human -->\n卡住了";
    const logins = ["host-user"];
    expect(latestStuck([comment("host-user", stuck), comment("host-user", "决定：A（经控制台）")], logins, identity)).toMatchObject({ found: true, decided: true });
    expect(latestStuck([comment("host-user", "决定：A（经控制台）"), comment("host-user", stuck)], logins, identity)).toMatchObject({ found: true, decided: false });
    expect(latestStuck([comment("host-user", stuck), comment("stranger", "决定：A（经控制台）")], logins, identity)).toMatchObject({ found: true, decided: false });
  });
});
