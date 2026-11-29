// bodiesBy（#189）：评论标记只认宿主机身份写的——按登录名过滤评论正文，登录名两边转小写再比。
// #238 再钉一层：agent forge 身份写的评审标记经 hostBodies 式过滤后 parseReviewed 拿不到，
// 代拍板标记只在认下 agentLogin 时留下（decidedBodies 的组合方式照 src/main.ts）。
// bodiesBy (#189): comment markers honour only the host identity — filter comment bodies by login, lowercasing both sides before comparing.
// #238 pins one more layer: a reviewed marker written by the agent forge identity never reaches parseReviewed through a
// hostBodies-style filter, and a decided marker survives only when agentLogin is recognized (composed as in src/main.ts).
import { describe, expect, it } from "vitest";
import { bodiesBy } from "../src/forge.ts";
import { parseReviewed } from "../src/resume-state.ts";

const by = (login: string, bot = false) => ({ login, bot });

describe("bodiesBy", () => {
  const comments = [
    { body: "第一条", author: by("alice") },
    { body: "第二条", author: by("Bob") },
    { body: "第三条", author: by("some-app", true) },
    { body: "第四条", author: by("alice") },
  ];

  it("只留 logins 里的登录名写的评论，保持原顺序", () => {
    expect(bodiesBy(comments, ["alice"])).toEqual(["第一条", "第四条"]);
  });

  it("大小写混用也算同一个人（两边都转小写）", () => {
    expect(bodiesBy(comments, ["ALICE", "bob"])).toEqual(["第一条", "第二条", "第四条"]);
    expect(bodiesBy(comments, ["Some-App"])).toEqual(["第三条"]);
  });

  it("logins 里有 undefined 时被忽略", () => {
    expect(bodiesBy(comments, [undefined, "alice", undefined])).toEqual(["第一条", "第四条"]);
    expect(bodiesBy(comments, [])).toEqual([]);
  });

  it("bot 账号不在 logins 里就不认（bot 字段不起作用）", () => {
    expect(bodiesBy(comments, ["alice", "bob"])).toEqual(["第一条", "第二条", "第四条"]);
    expect(bodiesBy(comments, ["another-app"])).toEqual([]);
  });

  it("空评论列表返回空数组", () => {
    expect(bodiesBy([], ["alice"])).toEqual([]);
  });
});

describe("agent 身份写的标记（#238）", () => {
  const sha = "abc123def";
  /** 一条完整的评审标记评论：首行 sha 标记、给人看的说明、末尾 HTML 注释里的评审结果 JSON。 */
  const reviewedBody =
    `<!-- sandcastle:reviewed@${sha} -->\n评审通过，可以合并\n\n<!-- sandcastle:reviewed-data {"summary":"通过","revisions":[],"browserTag":null,"browserVerdict":"done"} -->`;

  it("agent 写的评审标记经 hostBodies 式过滤后 parseReviewed 拿不到；宿主机写的同一条拿得到", () => {
    const comments = [
      { body: "普通评论", author: by("host") },
      { body: reviewedBody, author: by("agent-bot[bot]", true) },
    ];
    // main.ts 的 hostBodies：只认宿主机登录名（#189），agent 身份写的标记进不了恢复状态
    expect(bodiesBy(comments, ["host"])).toEqual(["普通评论"]);
    expect(parseReviewed(bodiesBy(comments, ["host"]))).toBeNull();
    // 对照：宿主机写的同一条评论能解析出 sha
    expect(parseReviewed(bodiesBy([{ body: reviewedBody, author: by("host") }], ["host"]))?.sha).toBe(sha);
  });

  it("agent 写的代拍板标记：agentLogin 没配（agentLogins 为空）时不被采纳", () => {
    const comments = [
      { body: "宿主机的评论", author: by("host") },
      { body: "<!-- sandcastle:decided --> 选了收窄范围", author: by("agent-bot", true) },
    ];
    // 没配 agentLogin 时 decidedBodies 的 logins 只有宿主机（agentLogins 是空数组）：agent 的代拍板被滤掉
    expect(bodiesBy(comments, ["host"])).toEqual(["宿主机的评论"]);
  });

  it("agent 写的代拍板标记：agentLogin 认下时留下（REST 的 name[bot] 写法也认）", () => {
    const comments = [{ body: "<!-- sandcastle:decided --> 选了收窄范围", author: by("agent-bot[bot]", true) }];
    // main.ts：agentLogin 以 [bot] 结尾时只认一种写法
    expect(bodiesBy(comments, ["host", "agent-bot[bot]"])).toEqual(["<!-- sandcastle:decided --> 选了收窄范围"]);
    // agentLogin 不带后缀时两种写法都认（登录名两边转小写）
    expect(bodiesBy(comments, ["host", "agent-bot", "agent-bot[bot]"])).toHaveLength(1);
  });
});
