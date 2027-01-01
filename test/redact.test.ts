// 脱敏纯函数与 forge 包装（#236）：假凭据只作为测试值出现，从不是真凭据。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Forge } from "../src/forge.ts";
import type { Notification } from "../src/notify.ts";
import { redactKnown, redactSecrets, redactingForge, redactingNotifier, registerSecret, resetSecretsForTest, setRedaction } from "../src/redact.ts";

const TOKEN = "sk-test-FAKE-0123456789";
const PREFIX_LONG = "sk-test-FAKE-0123456789abcdef";

beforeEach(resetSecretsForTest);
afterEach(resetSecretsForTest);

describe("redactSecrets", () => {
  it("出现的敏感值替换成 ***，重复登记的去重", () => {
    expect(redactSecrets(`token ${TOKEN} 再次 ${TOKEN}`, [TOKEN, TOKEN])).toBe("token *** 再次 ***");
  });

  it("长的先替换：短值是长值的前缀时不留残段", () => {
    expect(redactSecrets(`token ${PREFIX_LONG}`, [TOKEN, PREFIX_LONG])).toBe("token ***");
  });

  it("少于 8 个字符的值跳过", () => {
    expect(redactSecrets("a 1 true short7 12345678", ["1", "true", "short7", "12345678"])).toBe("a 1 true short7 ***");
  });

  // 假 PEM 一律拼出来（不写字面量），免得别的扫描器把测试文件当真泄露。
  // Fake PEMs are always assembled (never literals), so no other scanner mistakes the test file for a real leak.
  const pemHead = ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("");
  const pemEnd = ["-----END RSA ", "PRIVATE KEY-----"].join("");
  const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKCAg";

  it("值是 PEM 头时整段遮：从头到同类型 END（中间别的类型的 END 不截断），前后文本保留", () => {
    const ecEnd = ["-----END EC ", "PRIVATE KEY-----"].join("");
    const text = `前 ${pemHead}\n${pemBody}\n${ecEnd}\n${pemBody}\n${pemEnd} 后`;
    expect(redactSecrets(text, [pemHead])).toBe("前 *** 后");
  });

  it("值是 PEM 头、文本里没有 END 时从头遮到末尾", () => {
    expect(redactSecrets(`前 ${pemHead}\n${pemBody}`, [pemHead])).toBe("前 ***");
  });
});

describe("redactKnown 与开关", () => {
  it("登记过的值会被替换", () => {
    registerSecret(TOKEN);
    expect(redactKnown(`PR 正文里的 ${TOKEN}`)).toBe("PR 正文里的 ***");
  });

  it("registerSecret 收 undefined 什么都不登记", () => {
    registerSecret(undefined);
    expect(redactKnown(TOKEN)).toBe(TOKEN);
  });

  it("setRedaction(false) 后 redactKnown 原样返回", () => {
    registerSecret(TOKEN);
    setRedaction(false);
    expect(redactKnown(`token ${TOKEN}`)).toBe(`token ${TOKEN}`);
  });

  it("resetSecretsForTest 清空登记并把开关恢复成开", () => {
    registerSecret(TOKEN);
    setRedaction(false);
    resetSecretsForTest();
    expect(redactKnown(TOKEN)).toBe(TOKEN);
    registerSecret(TOKEN);
    expect(redactKnown(TOKEN)).toBe("***");
  });
});

/** 九个写文字的方法之一记下的参数。 / Arguments recorded for one of the nine text-writing methods. */
interface Written {
  method: string;
  title?: string;
  body?: string;
  comment?: string;
}

/**
 * 全量假 forge：createIssue / editIssueBody / commentIssue / closeIssue / createPr / editPrBody / commentPr /
 * commentIssueAs / requestChangesAs 把收到的参数记进 written，其余方法都是占位（redactingForge 只包这九个，
 * 其余原样带过去，测试只断言这两类）。
 * A complete fake forge: createIssue / editIssueBody / commentIssue / closeIssue / createPr / editPrBody / commentPr /
 * commentIssueAs / requestChangesAs record their arguments into written; the rest are placeholders (redactingForge
 * wraps only those nine and passes the rest through, and the tests assert exactly those two groups).
 */
function recordingForge() {
  const written: Written[] = [];
  const forge: Forge = {
    name: "fake",
    tokenEnv: "GH_TOKEN",
    checkAccess: () => "ok",
    viewerLogin: () => "host",
    checkAgentToken: () => "ok",
    listLabels: () => [],
    listOpenIssues: () => [],
    repoPermission: () => "none",
    listClosedIssueNumbers: () => [],
    listSplitParents: () => [],
    issueState: () => "open",
    issueUpdatedAt: () => "",
    issue: () => ({ title: "", body: "" }),
    issueComments: () => [],
    createIssue: (issue) => (written.push({ method: "createIssue", title: issue.title, body: issue.body }), "1"),
    editIssueBody: (id, body) => void written.push({ method: "editIssueBody", body }),
    commentIssue: (id, body) => void written.push({ method: "commentIssue", body }),
    commentIssueAs: (id, body) => void written.push({ method: "commentIssueAs", body }),
    requestChangesAs: (id, body) => void written.push({ method: "requestChangesAs", body }),
    closeIssue: (id, comment) => void written.push({ method: "closeIssue", comment }),
    addLabel: () => {},
    removeLabel: () => {},
    ensureLabel: () => {},
    closingRef: (id) => `Closes #${id}`,
    linkedPrIds: () => [],
    viewPr: () => null,
    prReviewComments: () => [],
    findPr: () => undefined,
    createPr: (pr) => (written.push({ method: "createPr", title: pr.title, body: pr.body }), "1"),
    prBody: () => "",
    editPrBody: (id, body) => void written.push({ method: "editPrBody", body }),
    commentPr: (id, body) => void written.push({ method: "commentPr", body }),
    mergePr: () => {},
    viewIssueCommand: (id) => `fake issue view ${id}`,
    agentGuide: () => "",
  };
  return Object.assign(forge, { written });
}

describe("redactingForge", () => {
  it("九个写文字的方法发出去的文字不含原值、含 ***", () => {
    registerSecret(TOKEN);
    const fake = recordingForge();
    const wrapped = redactingForge(fake, redactKnown);
    wrapped.createIssue({ title: `标题 ${TOKEN}`, body: `正文 ${TOKEN}`, labels: [] });
    wrapped.editIssueBody("7", `正文 ${TOKEN}`);
    wrapped.commentIssue("7", `评论 ${TOKEN}`);
    wrapped.closeIssue("7", `关议题评论 ${TOKEN}`);
    wrapped.createPr({ base: "main", head: "b", title: `标题 ${TOKEN}`, body: `正文 ${TOKEN}`, attachments: [] });
    wrapped.editPrBody("9", `正文 ${TOKEN}`);
    wrapped.commentPr("9", `评论 ${TOKEN}`);
    wrapped.commentIssueAs?.("7", `代发评论 ${TOKEN}`, "agent-token");
    wrapped.requestChangesAs?.("9", `验收打回 ${TOKEN}`, "agent-token");
    expect(fake.written.map((w) => w.method)).toEqual([
      "createIssue", "editIssueBody", "commentIssue", "closeIssue", "createPr", "editPrBody", "commentPr", "commentIssueAs",
      "requestChangesAs",
    ]);
    for (const w of fake.written) {
      const text = [w.title, w.body, w.comment].filter(Boolean).join("|");
      expect(text).not.toContain(TOKEN);
      expect(text).toContain("***");
    }
  });

  it("不到 8 个字符的值不替换", () => {
    registerSecret("short1");
    const fake = recordingForge();
    redactingForge(fake, redactKnown).commentIssue("7", "值 short1 留着");
    expect(fake.written[0].body).toBe("值 short1 留着");
  });

  it("可选方法原来不存在的包装后仍然不存在，配了的照常能用；name / tokenEnv 保留", () => {
    const absent = redactingForge(recordingForge(), redactKnown);
    expect(absent.prChecks).toBeUndefined();
    expect(absent.tokenLogin).toBeUndefined();
    expect(absent.issueUrl).toBeUndefined();
    expect(absent.prMergeable).toBeUndefined();
    expect(absent.requiredCheckNames).toBeUndefined();

    const withChecks = recordingForge();
    const calls: string[] = [];
    withChecks.prChecks = (id) => (calls.push(id), []);
    const wrapped = redactingForge(withChecks, redactKnown);
    expect(wrapped.prChecks?.("9", false)).toEqual([]);
    expect(calls).toEqual(["9"]);
    // requiredCheckNames（#1424 新加的可选方法）靠展开原样带过去，redactingForge 不用改
    // requiredCheckNames (the optional method added in #1424) carries over through the spread, with no redactingForge change
    const withNames = recordingForge();
    withNames.requiredCheckNames = (base) => [base];
    expect(redactingForge(withNames, redactKnown).requiredCheckNames?.("main")).toEqual(["main"]);
    expect(wrapped.name).toBe("fake");
    expect(wrapped.tokenEnv).toBe("GH_TOKEN");

    // commentIssueAs 原来没有的（GitLab），包装后仍然没有，不会变成一个函数
    // A forge without commentIssueAs (GitLab) still lacks it after wrapping — it must not turn into a function
    const gitlabLike = recordingForge();
    delete gitlabLike.commentIssueAs;
    expect(redactingForge(gitlabLike, redactKnown).commentIssueAs).toBeUndefined();

    // requestChangesAs 原来没有的（GitLab），包装后同样仍然没有
    // A forge without requestChangesAs (GitLab) likewise still lacks it after wrapping
    const noRca = recordingForge();
    delete noRca.requestChangesAs;
    expect(redactingForge(noRca, redactKnown).requestChangesAs).toBeUndefined();
  });
});

describe("redactingNotifier", () => {
  it("通知的 reason 先过脱敏，event / issue 原样保留", async () => {
    registerSecret(TOKEN);
    const sent: Notification[] = [];
    const notify = redactingNotifier(async (e) => {
      sent.push(e);
    }, redactKnown);
    await notify({ event: "stuck", issue: "7", reason: `失败 ${TOKEN}` });
    expect(sent).toHaveLength(1);
    expect(sent[0].reason).not.toContain(TOKEN);
    expect(sent[0].reason).toContain("***");
    expect(sent[0].event).toBe("stuck");
    expect(sent[0].issue).toBe("7");
  });

  it("action 同样先过脱敏；不带 action 时结果里没有 action 键", async () => {
    registerSecret(TOKEN);
    const sent: Notification[] = [];
    const notify = redactingNotifier(async (e) => {
      sent.push(e);
    }, redactKnown);
    await notify({ event: "stuck", issue: "7", reason: `失败 ${TOKEN}`, action: `去改 ${TOKEN} 相关的配置` });
    await notify({ event: "stuck", issue: "7", reason: "r" });
    expect(sent[0].action).toBe("去改 *** 相关的配置");
    expect("action" in sent[1]).toBe(false);
  });

  it("setRedaction(false) 后 reason 原样传过去", async () => {
    registerSecret(TOKEN);
    setRedaction(false);
    const sent: Notification[] = [];
    const notify = redactingNotifier(async (e) => {
      sent.push(e);
    }, redactKnown);
    await notify({ event: "stuck", issue: "7", reason: `失败 ${TOKEN}` });
    expect(sent[0].reason).toBe(`失败 ${TOKEN}`);
  });
});
