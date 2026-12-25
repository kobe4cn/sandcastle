// 控制台人工决定（#1004）的纯函数：latestStuck 只采信宿主机 / agent 身份写的评论（陌生作者带 needs-human 标记
// 或 `## 选项` 的也不采信）、取最新一条、reason 去掉标记行后过脱敏再截 4000（代理对不劈开）；stripCommentMarkers
// 循环去定界符，`<!<!---->--` 这类拼接残留也不留。畸形输入不抛错。
// The manual decision's (#1004) pure functions: latestStuck honours only comments by the host / agent identities
// (a stranger's comment is refused even when it carries the needs-human marker or `## 选项`), takes the latest one,
// and its reason drops the marker lines, goes through redaction and is capped at 4000 (no surrogate split down the
// middle); stripCommentMarkers loops the delimiters away, leaving no residue from spliced constructs like
// `<!<!---->--`. Malformed input never throws.
import { describe, expect, it } from "vitest";
import { isDecisionBody, latestStuck, stripCommentMarkers, stuckLogins, STUCK_REASON_MAX } from "../src/console/stuck.ts";
import type { ForgeComment } from "../src/forge.ts";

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

  it("没有卡住评论返回空 reason 和空选项，不抛错", () => {
    expect(latestStuck([], ["host-user"], identity)).toEqual({ reason: "", options: [], found: false, decided: false });
    expect(latestStuck([comment("host-user", "普通讨论，没有标记")], ["host-user"], identity)).toEqual({ reason: "", options: [], found: false, decided: false });
    expect(latestStuck([comment("stranger", stuckBody)], ["host-user"], identity)).toEqual({ reason: "", options: [], found: false, decided: false });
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
