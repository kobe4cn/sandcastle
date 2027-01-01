// GitLab Forge 的契约：每个方法发给 glab 的 argv（REST 走 glab api，:id 是 glab 的项目占位符），
// 返回值按 forge.ts 的约定归一化（iid→number、updated_at 转 UTC ISO、作者恒为 bot: false）。
// 照 test/forge-github.test.ts 写，不调真的 glab。
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitlabForge } from "../src/forges/gitlab.ts";
import { listedInScope, parseScope } from "../src/scope.ts";
import { createTrust } from "../src/trust.ts";
import { setTermLanguage } from "../src/term.ts";

afterEach(() => {
  setTermLanguage("zh", {});
  vi.unstubAllEnvs();
});

/** 记录 argv（和可选的 env）、按顺序回放输出的假 glab。 / A fake glab recording argv (and optional env), replaying outputs in order. */
function fakeGlab(...outputs: string[]) {
  const calls: string[][] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  const forge = gitlabForge((args, env) => {
    calls.push(args);
    envs.push(env);
    return outputs.shift() ?? "";
  });
  return { forge, calls, envs };
}

/** 抛错的假 glab（带 stderr，像 execFileSync 一样）。 / A failing fake glab with stderr, like execFileSync. */
const failingGlab = (stderr: string) =>
  gitlabForge(() => {
    throw Object.assign(new Error("glab"), { stderr });
  });

describe("gitlabForge 发给 glab 的参数", () => {
  it("listOpenIssues 走实时列表接口：iid→number、正文取 description、updated_at 转 UTC ISO、作者恒为 bot: false、指派人取 username（空值滤掉）", () => {
    const { forge, calls } = fakeGlab(
      [
        JSON.stringify({ iid: 7, title: "t", description: "b", labels: ["Sandcastle", "sandcastle:stuck"], updated_at: "2026-11-27T10:00:00+08:00", author: { username: "alice" }, assignees: [{ username: "alice" }, {}] }),
        JSON.stringify({ iid: 8, title: "t", description: null, labels: [], updated_at: "2026-11-28T00:00:00Z", author: null, assignees: null }),
      ].join("\n"),
    );
    expect(forge.listOpenIssues(["Sandcastle", "sandcastle:prepped"])).toEqual([
      { number: 7, title: "t", body: "b", labels: ["Sandcastle", "sandcastle:stuck"], updatedAt: "2026-11-27T02:00:00.000Z", author: { login: "alice", bot: false }, assignees: ["alice"] },
      { number: 8, title: "t", body: "", labels: [], updatedAt: "2026-11-28T00:00:00.000Z", author: { login: "ghost", bot: false } },
    ]);
    // 逗号分隔符原样保留（编码了服务器就当成一个标签名）；标签名里的 : 编码成 %3A，服务器解码回来
    expect(calls).toEqual([["api", "projects/:id/issues?state=opened&labels=Sandcastle,sandcastle%3Aprepped&per_page=100", "--paginate", "--output", "ndjson"]]);
  });

  it("listOpenIssues 不在服务端按指派人过滤：assignee: 的范围判定在 inScope 里，没指派人的议题也在范围内（#456）", () => {
    const { forge, calls } = fakeGlab(
      [
        JSON.stringify({ iid: 1, title: "t", description: "b", labels: ["Sandcastle"], updated_at: "2026-12-01T00:00:00Z", author: { username: "alice" }, assignees: [{ username: "alice" }] }),
        JSON.stringify({ iid: 2, title: "t", description: "b", labels: ["Sandcastle"], updated_at: "2026-12-01T00:00:00Z", author: { username: "alice" }, assignees: [] }),
        JSON.stringify({ iid: 3, title: "t", description: "b", labels: ["Sandcastle"], updated_at: "2026-12-01T00:00:00Z", author: { username: "alice" }, assignees: null }),
        JSON.stringify({ iid: 4, title: "t", description: "b", labels: ["Sandcastle"], updated_at: "2026-12-01T00:00:00Z", author: { username: "alice" }, assignees: [{ username: "bob" }] }),
      ].join("\n"),
    );
    const scope = parseScope("assignee:alice");
    const listed = forge
      .listOpenIssues(["Sandcastle"])
      .filter((i) => listedInScope(scope, i, ["Sandcastle"], ["sandcastle:main-broken", "flaky"]));
    // 指派给 alice 的和没指派人（空数组、null 都算）的留下，只指派给 bob 的被 inScope 挡掉
    expect(listed.map((i) => i.number)).toEqual([1, 2, 3]);
    expect(calls[0][1]).not.toContain("assignee_username");
    expect(calls[0][1]).not.toContain("assignee_id");
  });

  it("listOpenIssues 没有标签时整段省掉 labels（GitLab 的空 labels= 是「无标签的议题」）", () => {
    const { forge, calls } = fakeGlab();
    expect(forge.listOpenIssues([])).toEqual([]);
    expect(calls).toEqual([["api", "projects/:id/issues?state=opened&per_page=100", "--paginate", "--output", "ndjson"]]);
  });

  it("分页列表带 --output ndjson：两页的对象各占一行、跨页有空行也全部收下（glab 的 --paginate 实际把几页 JSON 首尾相接，整个 parse 会炸）", () => {
    const page = (iid: number) => JSON.stringify({ iid, title: `t${iid}`, description: `b${iid}`, labels: [], updated_at: "2026-11-28T00:00:00Z", author: { username: `u${iid}` } });
    const { forge, calls } = fakeGlab([page(1), page(2), "", page(3)].join("\n"));
    expect(forge.listOpenIssues([]).map((i) => i.number)).toEqual([1, 2, 3]);
    expect(calls).toEqual([["api", "projects/:id/issues?state=opened&per_page=100", "--paginate", "--output", "ndjson"]]);
  });

  it("listClosedIssueNumbers / listSplitParents（搜索是模糊的，回来本地确认正文含 ## Split into）", () => {
    const { forge, calls } = fakeGlab(
      [JSON.stringify({ iid: 3 }), JSON.stringify({ iid: 5 })].join("\n"),
      [
        JSON.stringify({ iid: 1, description: "x\n\n## Split into\n\n- #2" }),
        JSON.stringify({ iid: 2, description: "只有 Split into 字样、不是那个小节" }),
      ].join("\n"),
    );
    expect(forge.listClosedIssueNumbers("sandcastle:stuck")).toEqual([3, 5]);
    expect(forge.listSplitParents("Sandcastle")).toEqual([{ number: 1, body: "x\n\n## Split into\n\n- #2" }]);
    expect(calls).toEqual([
      ["api", "projects/:id/issues?state=closed&labels=sandcastle%3Astuck&per_page=100", "--paginate", "--output", "ndjson"],
      ["api", "projects/:id/issues?state=opened&search=Split%20into&in=description&not[labels]=Sandcastle&per_page=100", "--paginate", "--output", "ndjson"],
    ]);
  });

  it("issueState / issueUpdatedAt 各查一次议题：state 归一成 open / closed，updated_at 转 UTC ISO", () => {
    const { forge, calls } = fakeGlab(
      JSON.stringify({ iid: 9, state: "closed", updated_at: "2026-11-27T10:00:00+08:00" }),
      JSON.stringify({ iid: 9, state: "opened", updated_at: "2026-11-28T00:00:00Z" }),
    );
    expect(forge.issueState("9")).toBe("closed");
    expect(forge.issueUpdatedAt("9")).toBe("2026-11-28T00:00:00.000Z");
    expect(calls).toEqual([
      ["api", "projects/:id/issues/9"],
      ["api", "projects/:id/issues/9"],
    ]);
  });

  it("issueState 在 glab 报 404 时返回 missing，其他错误照旧抛出", () => {
    expect(failingGlab('HTTP 404: {"message":"404 Issue Not Found"}').issueState("99")).toBe("missing");
    expect(() => failingGlab("error connecting to gitlab.example.com").issueState("99")).toThrow();
  });

  it("issueUrl 直接用议题的 web_url（不自己拼链接），同一个议题只查一次", () => {
    const { forge, calls } = fakeGlab(
      JSON.stringify({ iid: 7, state: "opened", updated_at: "u", web_url: "https://gitlab.example.com/acme/shop/-/issues/7" }),
      JSON.stringify({ iid: 8, state: "opened", updated_at: "u", web_url: "https://gitlab.example.com/acme/shop/-/issues/8" }),
    );
    expect(forge.issueUrl!("7")).toBe("https://gitlab.example.com/acme/shop/-/issues/7");
    expect(forge.issueUrl!("7")).toBe("https://gitlab.example.com/acme/shop/-/issues/7");
    expect(forge.issueUrl!("8")).toBe("https://gitlab.example.com/acme/shop/-/issues/8");
    expect(calls).toEqual([
      ["api", "projects/:id/issues/7"],
      ["api", "projects/:id/issues/8"],
    ]);
  });

  it("issueUrl 查不到时返回 undefined 不抛错，失败也缓存、不再重试；没有 web_url 同样 undefined", () => {
    let calls = 0;
    const forge = gitlabForge(() => {
      calls += 1;
      throw new Error("error connecting to gitlab.example.com");
    });
    expect(forge.issueUrl!("7")).toBeUndefined();
    expect(forge.issueUrl!("7")).toBeUndefined();
    expect(calls).toBe(1);
    const { forge: noUrl } = fakeGlab(JSON.stringify({ iid: 8, state: "opened", updated_at: "u" }));
    expect(noUrl.issueUrl!("8")).toBeUndefined();
  });

  it("issueComments 读 notes 并去掉 system note，作者一律 bot: false", () => {
    const { forge, calls } = fakeGlab(
      [
        JSON.stringify({ body: "普通评论", system: false, author: { username: "alice" } }),
        JSON.stringify({ body: "changed the description", system: true, author: { username: "alice" } }),
        JSON.stringify({ body: null, system: false, author: null }),
      ].join("\n"),
    );
    expect(forge.issueComments("4")).toEqual([
      { body: "普通评论", author: { login: "alice", bot: false } },
      { body: "", author: { login: "ghost", bot: false } },
    ]);
    expect(calls).toEqual([["api", "projects/:id/issues/4/notes?sort=asc&per_page=100", "--paginate", "--output", "ndjson"]]);
  });

  it("issue 读一个议题的标题与 description（description 为 null 时是空串）", () => {
    const { forge, calls } = fakeGlab(
      JSON.stringify({ iid: 7, title: "T", description: "B\n\n多行" }),
      JSON.stringify({ iid: 8, title: "T2", description: null }),
    );
    expect(forge.issue("7")).toEqual({ title: "T", body: "B\n\n多行" });
    expect(forge.issue("8")).toEqual({ title: "T2", body: "" });
    expect(calls).toEqual([
      ["api", "projects/:id/issues/7"],
      ["api", "projects/:id/issues/8"],
    ]);
  });

  it("issue：议题不存在时 glab 的错误原样抛出（由调用方捕获）", () => {
    expect(() => failingGlab('HTTP 404: {"message":"404 Issue Not Found"}').issue("99")).toThrow();
  });

  it("labelActor 读 resource_label_events：action 为 add 且标签名匹配的取最后一个（跨页，中间夹着 remove 和别的标签）", () => {
    const event = (action: string, name: string | null, username: string | null) =>
      JSON.stringify({ action, label: name === null ? null : { name }, user: username === null ? null : { username } });
    // list 按行收（页与页之间有空行），「取最后一个 add 匹配」只能在 TS 里做（照 github 版 #190 的教训）
    const { forge, calls } = fakeGlab(
      [
        event("add", "needs-triage", "alice"), // 别的标签，不匹配
        event("add", "sandcastle:trusted", "agent-bot"), // 第一页里最后一个匹配
        event("remove", "sandcastle:trusted", "alice"), // 删标签是 remove，不算「打的」
        "",
        event("add", "sandcastle:trusted", "kobe"), // 第二页的匹配，取这个
      ].join("\n"),
    );
    expect(forge.labelActor!("7", "sandcastle:trusted")).toEqual({ login: "kobe", bot: false });
    expect(calls).toEqual([["api", "projects/:id/issues/7/resource_label_events?per_page=100", "--paginate", "--output", "ndjson"]]);
  });

  it("labelActor：只有别的标签的 add 事件、或标签已删（label 为 null）时返回 undefined", () => {
    const onlyOthers = fakeGlab(JSON.stringify({ action: "add", label: { name: "needs-triage" }, user: { username: "alice" } }));
    expect(onlyOthers.forge.labelActor!("7", "sandcastle:trusted")).toBeUndefined();
    const deleted = fakeGlab(JSON.stringify({ action: "add", label: null, user: { username: "alice" } }));
    expect(deleted.forge.labelActor!("7", "sandcastle:trusted")).toBeUndefined();
  });

  it("labelActor：打标签的账号没了（user 为 null）时归一成 ghost（toAuthor 对 bot 恒 false）", () => {
    const { forge } = fakeGlab(JSON.stringify({ action: "add", label: { name: "sandcastle:trusted" }, user: null }));
    expect(forge.labelActor!("7", "sandcastle:trusted")).toEqual({ login: "ghost", bot: false });
  });

  it("issue 的增改与标签：createIssue 返回 iid、标签增删和改正文走 PUT、closeIssue 先评论再关", () => {
    const { forge, calls } = fakeGlab(JSON.stringify({ iid: 88 }), "", "", "", "", "", "");
    expect(forge.createIssue({ title: "T", body: "B", labels: ["flaky", "Sandcastle"] })).toBe("88");
    forge.editIssueBody("1", "B2");
    forge.commentIssue("1", "C");
    forge.closeIssue("1", "done");
    forge.addLabel("1", "sandcastle:stuck");
    forge.removeLabel("1", "sandcastle:prepped");
    expect(calls).toEqual([
      ["api", "--method", "POST", "projects/:id/issues", "-f", "title=T", "-f", "description=B", "-f", "labels=flaky,Sandcastle"],
      ["api", "--method", "PUT", "projects/:id/issues/1", "-f", "description=B2"],
      ["api", "--method", "POST", "projects/:id/issues/1/notes", "-f", "body=C"],
      ["api", "--method", "POST", "projects/:id/issues/1/notes", "-f", "body=done"],
      ["api", "--method", "PUT", "projects/:id/issues/1", "-f", "state_event=close"],
      ["api", "--method", "PUT", "projects/:id/issues/1", "-f", "add_labels=sandcastle:stuck"],
      ["api", "--method", "PUT", "projects/:id/issues/1", "-f", "remove_labels=sandcastle:prepped"],
    ]);
    expect(forge.closingRef("12")).toBe("Closes #12");
  });

  it("createIssue 标签名含逗号时明确抛错、不发请求：-f labels 的值按逗号拆，不能让一个名字被拆成两个标签（#1251）", () => {
    const { forge, calls } = fakeGlab();
    expect(() => forge.createIssue({ title: "T", body: "B", labels: ["ok", "a,b"] })).toThrow(/标签名含逗号：a,b/);
    expect(calls).toEqual([]);
    // 英文文案 / English copy
    setTermLanguage("en", {});
    expect(() => forge.createIssue({ title: "T", body: "B", labels: ["a,b"] })).toThrow(/label name contains a comma: a,b/);
  });

  it("createIssue 没有标签时省掉 labels 字段；ensureLabel 的颜色补 #，已存在（409）原样抛错", () => {
    const { forge, calls } = fakeGlab(JSON.stringify({ iid: 89 }), "{}");
    expect(forge.createIssue({ title: "T", body: "B", labels: [] })).toBe("89");
    forge.ensureLabel("flaky", "fbca04", "D");
    expect(calls).toEqual([
      ["api", "--method", "POST", "projects/:id/issues", "-f", "title=T", "-f", "description=B"],
      ["api", "--method", "POST", "projects/:id/labels", "-f", "name=flaky", "-f", "color=#fbca04", "-f", "description=D"],
    ]);
    // 已存在的 409 原样抛出（stderr 里带 409，由调用方忽略），不换成别的错误
    let caught: unknown;
    try {
      failingGlab('HTTP 409 Conflict: {"message":"Label already exists"}').ensureLabel("flaky", "fbca04", "D");
    } catch (e) {
      caught = e;
    }
    expect(String((caught as { stderr?: unknown }).stderr)).toMatch(/409/);
  });

  it.each([
    [50, "admin"],
    [40, "write"],
    [30, "write"],
    [20, "read"],
    [10, "read"],
    [5, "read"],
  ])("repoPermission：access level %i → %s（先按用户名拿 id，再查 members/all）", (level, expected) => {
    const { forge, calls } = fakeGlab(JSON.stringify([{ id: 42 }]), JSON.stringify({ access_level: level }));
    expect(forge.repoPermission("alice")).toBe(expected);
    expect(calls).toEqual([
      ["api", "users?username=alice"],
      ["api", "projects/:id/members/all/42"],
    ]);
  });

  it("repoPermission：用户不存在时抛带 HTTP 404 的错（createTrust 认成 none），不是成员（members 404）原样抛出", () => {
    const { forge } = fakeGlab("[]", "[]");
    expect(() => forge.repoPermission("nobody")).toThrow(/HTTP 404/);
    expect(createTrust({ permission: forge.repoPermission, trustedAuthors: [] })({ login: "nobody", bot: false })).toBe(false);

    const notMember = gitlabForge((args) => {
      if (args.includes("users?username=alice")) return JSON.stringify([{ id: 42 }]);
      throw Object.assign(new Error("glab"), { stderr: 'HTTP 404: {"message":"404 Not found"}' });
    });
    let member404: unknown;
    try {
      notMember.repoPermission("alice");
    } catch (e) {
      member404 = e;
    }
    expect(String((member404 as { stderr?: unknown }).stderr)).toMatch(/404/);
    expect(createTrust({ permission: notMember.repoPermission, trustedAuthors: [] })({ login: "alice", bot: false })).toBe(false);
  });

  it("viewerLogin 走 glab api user 取 username：调一次、第二次走缓存，失败不缓存、下次重试（#189）", () => {
    const { forge, calls } = fakeGlab(JSON.stringify({ username: "kobe4cn" }));
    expect(forge.viewerLogin()).toBe("kobe4cn");
    expect(forge.viewerLogin()).toBe("kobe4cn");
    expect(calls).toEqual([["api", "user"]]);
    let fails = true;
    const flaky = gitlabForge(() => {
      if (fails) throw Object.assign(new Error("glab"), { stderr: "HTTP 401" });
      return JSON.stringify({ username: "other" });
    });
    expect(() => flaky.viewerLogin()).toThrow();
    fails = false;
    expect(flaky.viewerLogin()).toBe("other");
  });

  it("viewerLogin 返回的 username 为空或缺字段时抛错（#189）", () => {
    const { forge: empty } = fakeGlab(JSON.stringify({ username: "" }));
    expect(() => empty.viewerLogin()).toThrow();
    const { forge: missing } = fakeGlab("{}");
    expect(() => missing.viewerLogin()).toThrow();
  });

  it("doctor 用的 checkAccess / listLabels：成功文案带仓库和 access level", () => {
    const { forge, calls } = fakeGlab(
      "",
      JSON.stringify({ path_with_namespace: "acme/shop", permissions: { project_access: { access_level: 40 }, group_access: null } }),
      [JSON.stringify({ name: "a" }), JSON.stringify({ name: "b" })].join("\n"),
    );
    expect(forge.checkAccess()).toBe("glab 已登录，仓库 acme/shop（access level 40）");
    expect(forge.listLabels()).toEqual(["a", "b"]);
    expect(calls).toEqual([
      ["auth", "status"],
      ["api", "projects/:id"],
      ["api", "projects/:id/labels?per_page=100", "--paginate", "--output", "ndjson"],
    ]);
    expect(forge.name).toBe("gitlab");
    expect(forge.tokenEnv).toBe("GITLAB_TOKEN");
  });

  it("checkAccess：没登录时抛错并说明", () => {
    const forge = gitlabForge(() => {
      throw new Error("not logged into any host");
    });
    expect(() => forge.checkAccess()).toThrow(/glab 没登录.*glab auth login/);
  });

  it("checkAccess：project 与 group 权限取大的，不到 Developer（30）抛错并说明", () => {
    const groupLifts = fakeGlab("", JSON.stringify({ path_with_namespace: "acme/shop", permissions: { project_access: { access_level: 20 }, group_access: { access_level: 30 } } }));
    expect(groupLifts.forge.checkAccess()).toBe("glab 已登录，仓库 acme/shop（access level 30）");
    const tooLow = fakeGlab("", JSON.stringify({ path_with_namespace: "acme/shop", permissions: { project_access: { access_level: 20 }, group_access: null } }));
    expect(() => tooLow.forge.checkAccess()).toThrow(/至少要 Developer/);
  });

  it("checkAccess：GITLAB_TOKEN 环境变量存在时报错里写明它会盖过钥匙串里的凭据", () => {
    vi.stubEnv("GITLAB_TOKEN", "glpat-wrong");
    const loggedOut = gitlabForge(() => {
      throw new Error("not logged into any host");
    });
    expect(() => loggedOut.checkAccess()).toThrow(/GITLAB_TOKEN 环境变量会盖过.*unset/);
    const tooLow = fakeGlab("", JSON.stringify({ path_with_namespace: "acme/shop", permissions: { project_access: { access_level: 10 } } }));
    expect(() => tooLow.forge.checkAccess()).toThrow(/GITLAB_TOKEN/);
  });

  it("checkAgentToken：用给的 token 覆盖宿主机的 GITLAB_TOKEN，只读探 issue 和 MR", () => {
    vi.stubEnv("GITLAB_TOKEN", "glpat-host");
    const { forge, calls, envs } = fakeGlab(
      JSON.stringify({ path_with_namespace: "acme/shop" }),
      "",
      "",
    );
    expect(forge.checkAgentToken("glpat-agent")).toBe("GITLAB_TOKEN 能读 acme/shop 的 issue 和 MR（写权限要等实际改标签时才知道）");
    expect(calls).toEqual([
      ["api", "projects/:id"],
      ["api", "projects/:id/issues?per_page=1"],
      ["api", "projects/:id/merge_requests?per_page=1"],
    ]);
    expect(envs[0]).toBeUndefined();
    expect(envs[1]).toMatchObject({ GITLAB_TOKEN: "glpat-agent" });
    expect(envs[2]).toMatchObject({ GITLAB_TOKEN: "glpat-agent" });
  });

  it("checkAgentToken：token 读不了时抛错，说明要 api scope 和 Developer 权限", () => {
    const forge = gitlabForge((args, env) => {
      if (env) throw Object.assign(new Error("glab"), { stderr: "HTTP 401: invalid token" });
      return JSON.stringify({ path_with_namespace: "acme/shop" });
    });
    expect(() => forge.checkAgentToken("bad")).toThrow(/api scope/);
    expect(() => forge.checkAgentToken("bad")).toThrow(/Developer/);
  });

  it("tokenLogin 用给的 token 查登录名：env 的 GITLAB_TOKEN 是给的这个、盖过宿主机的（#192）", () => {
    vi.stubEnv("GITLAB_TOKEN", "glpat-host");
    const { forge, calls, envs } = fakeGlab(JSON.stringify({ username: "agent-bot" }));
    expect(forge.tokenLogin!("glpat-agent")).toBe("agent-bot");
    expect(calls).toEqual([["api", "user"]]);
    expect(envs[0]).toMatchObject({ GITLAB_TOKEN: "glpat-agent" });
  });

  it("tokenLogin 返回的 username 为空或缺字段时抛错，不缓存（换 token 再查还是一次调用）（#192）", () => {
    const { forge: empty, calls } = fakeGlab(JSON.stringify({ username: "" }));
    expect(() => empty.tokenLogin!("tok")).toThrow();
    const { forge: missing } = fakeGlab("{}");
    expect(() => missing.tokenLogin!("tok")).toThrow();
    expect(calls).toEqual([["api", "user"]]);
  });

  it("英文文案：checkAccess 的成功与失败说明、checkAgentToken 的失败说明", () => {
    setTermLanguage("en", {});
    const { forge } = fakeGlab("", JSON.stringify({ path_with_namespace: "acme/shop", permissions: { project_access: { access_level: 30 } } }));
    expect(forge.checkAccess()).toMatch(/glab logged in, repository acme\/shop/);
    const loggedOut = gitlabForge(() => {
      throw new Error("not logged into any host");
    });
    expect(() => loggedOut.checkAccess()).toThrow(/glab isn't logged in.*glab auth login/);
    const badToken = gitlabForge((args, env) => {
      if (env) throw Object.assign(new Error("glab"), { stderr: "HTTP 401" });
      return JSON.stringify({ path_with_namespace: "acme/shop" });
    });
    expect(() => badToken.checkAgentToken("bad")).toThrow(/api scope/);
  });

  it("linkedPrIds 走 issue 的 closed_by，关联的 MR 编号取 iid", () => {
    const { forge, calls } = fakeGlab([JSON.stringify({ iid: 31 }), JSON.stringify({ iid: 32 })].join("\n"));
    expect(forge.linkedPrIds("17")).toEqual(["31", "32"]);
    expect(calls).toEqual([["api", "projects/:id/issues/17/closed_by", "--paginate", "--output", "ndjson"]]);
  });

  it("MR 的增改：createPr 返回 iid、正文读写、评论、合并（squash 开、merge / rebase 关，具体方式由项目设置决定）", () => {
    const { forge, calls } = fakeGlab(JSON.stringify({ iid: 33 }), JSON.stringify({ iid: 33, description: "PR 正文" }), "", "", "", "", "");
    expect(forge.createPr({ base: "main", head: "sandcastle/issue-17", title: "T (#17)", body: "B", attachments: [] })).toBe("33");
    expect(forge.prBody("33")).toBe("PR 正文");
    forge.editPrBody("33", "B2");
    forge.commentPr("33", "C");
    forge.mergePr("33", "rebase");
    forge.mergePr("33", "squash");
    forge.mergePr("33", "merge");
    expect(calls).toEqual([
      ["api", "--method", "POST", "projects/:id/merge_requests", "-f", "source_branch=sandcastle/issue-17", "-f", "target_branch=main", "-f", "title=T (#17)", "-f", "description=B"],
      ["api", "projects/:id/merge_requests/33"],
      ["api", "--method", "PUT", "projects/:id/merge_requests/33", "-f", "description=B2"],
      ["api", "--method", "POST", "projects/:id/merge_requests/33/notes", "-f", "body=C"],
      ["api", "--method", "PUT", "projects/:id/merge_requests/33/merge", "-f", "squash=false"],
      ["api", "--method", "PUT", "projects/:id/merge_requests/33/merge", "-f", "squash=true"],
      ["api", "--method", "PUT", "projects/:id/merge_requests/33/merge", "-f", "squash=false"],
    ]);
  });

  it("prBody 读到 null 的 description 当空串", () => {
    const { forge } = fakeGlab(JSON.stringify({ iid: 9, description: null }));
    expect(forge.prBody("9")).toBe("");
  });

  it("带附件的 createPr：每张图经 projects/:id/uploads 上传（--form），正文里引用到的路径换成上传地址、没引用到的 markdown 追加在末尾", () => {
    const { forge, calls } = fakeGlab(
      JSON.stringify({ url: "/uploads/h1/a.png", markdown: "![a.png](/uploads/h1/a.png)" }),
      JSON.stringify({ url: "/uploads/h2/b.png", markdown: "![b.png](/uploads/h2/b.png)" }),
      JSON.stringify({ iid: 9 }),
    );
    expect(
      forge.createPr({ base: "main", head: "b", title: "t", body: "### 自查\n\n![a.png](/tmp/a.png)", attachments: ["/tmp/a.png", "/tmp/b.png"] }),
    ).toBe("9");
    expect(calls).toEqual([
      ["api", "--method", "POST", "projects/:id/uploads", "--form", "file=@/tmp/a.png"],
      ["api", "--method", "POST", "projects/:id/uploads", "--form", "file=@/tmp/b.png"],
      [
        "api", "--method", "POST", "projects/:id/merge_requests",
        "-f", "source_branch=b", "-f", "target_branch=main", "-f", "title=t",
        "-f", "description=### 自查\n\n![a.png](/uploads/h1/a.png)\n\n![b.png](/uploads/h2/b.png)",
      ],
    ]);
  });

  it("editPrBody / commentPr 带附件同样先上传再发送；引用的路径带正则元字符也换得掉（split/join，不走正则）", () => {
    const upload = JSON.stringify({ url: "/uploads/h3/c.png", markdown: "![c.png](/uploads/h3/c.png)" });
    const { forge, calls } = fakeGlab(upload, "", upload, "");
    forge.editPrBody("9", "正文 ![c.png](/tmp/c (1).png)", ["/tmp/c (1).png"]);
    forge.commentPr("9", "结论", ["/tmp/c (1).png"]);
    expect(calls).toEqual([
      ["api", "--method", "POST", "projects/:id/uploads", "--form", "file=@/tmp/c (1).png"],
      ["api", "--method", "PUT", "projects/:id/merge_requests/9", "-f", "description=正文 ![c.png](/uploads/h3/c.png)"],
      ["api", "--method", "POST", "projects/:id/uploads", "--form", "file=@/tmp/c (1).png"],
      ["api", "--method", "POST", "projects/:id/merge_requests/9/notes", "-f", "body=结论\n\n![c.png](/uploads/h3/c.png)"],
    ]);
  });

  it("createPr / editPrBody / commentPr 空附件原样发送、不调上传", () => {
    const { forge, calls } = fakeGlab(JSON.stringify({ iid: 9 }), "", "");
    forge.createPr({ base: "main", head: "b", title: "t", body: "b", attachments: [] });
    forge.editPrBody("9", "x");
    forge.commentPr("9", "x");
    expect(calls).toEqual([
      ["api", "--method", "POST", "projects/:id/merge_requests", "-f", "source_branch=b", "-f", "target_branch=main", "-f", "title=t", "-f", "description=b"],
      ["api", "--method", "PUT", "projects/:id/merge_requests/9", "-f", "description=x"],
      ["api", "--method", "POST", "projects/:id/merge_requests/9/notes", "-f", "body=x"],
    ]);
  });

  it("findPr 按分支和状态查 MR 编号（分支名编码、open→opened），没有时 undefined", () => {
    const { forge, calls } = fakeGlab(JSON.stringify([{ iid: 21 }]), "[]");
    expect(forge.findPr("sandcastle/issue-1", "open")).toBe("21");
    expect(forge.findPr("sandcastle/issue-1", "merged")).toBeUndefined();
    expect(calls).toEqual([
      ["api", "projects/:id/merge_requests?source_branch=sandcastle%2Fissue-1&state=opened&per_page=1"],
      ["api", "projects/:id/merge_requests?source_branch=sandcastle%2Fissue-1&state=merged&per_page=1"],
    ]);
  });

  it("不实现 PR 验收的可选方法：listAllOpenPrs 为 undefined（#655：只支持 GitHub，缺省时 PR 验收不启动）", () => {
    const forge = gitlabForge(() => "");
    expect(forge.listAllOpenPrs).toBeUndefined();
  });

  it("不实现 requiredCheckNames（#1424：读分支保护的必需检查名单只支持 GitHub，GitLab 保持现状）", () => {
    expect(gitlabForge(() => "").requiredCheckNames).toBeUndefined();
  });

  it("prLabels 实时读 MR 的标签：labels 缺失时给空数组；glab 出错时原样往外抛、不吞成空列表（#913）", () => {
    const { forge, calls } = fakeGlab(JSON.stringify({ iid: 5, state: "opened", source_branch: "b", labels: ["Sandcastle", "sandcastle:human-merge"] }));
    expect(forge.prLabels!("5")).toEqual(["Sandcastle", "sandcastle:human-merge"]);
    expect(calls[0]).toEqual(["api", "projects/:id/merge_requests/5"]);
    const noLabels = fakeGlab(JSON.stringify({ iid: 5, state: "opened", source_branch: "b" }));
    expect(noLabels.forge.prLabels!("5")).toEqual([]);
    const failing = failingGlab("HTTP 404");
    expect(() => failing.prLabels!("5")).toThrow("glab");
  });

  it("viewPr 按编号读 MR 并归一化：reviews 恒空（GitLab 没有 Request changes）、comments 去掉 system note、lastCommitAt 取最大的 committed_date、base 取 target_branch、没合并时 mergeCommit 为 undefined", () => {
    const { forge, calls } = fakeGlab(
      JSON.stringify({
        iid: 5, state: "opened", source_branch: "sandcastle/issue-5", source_project_id: 3, target_project_id: 3,
        target_branch: "main", description: "d", created_at: "2026-11-01T00:00:00Z",
      }),
      [
        JSON.stringify({ body: "普通评论", system: false, created_at: "2026-11-02T00:00:00Z", author: { username: "alice" } }),
        JSON.stringify({ body: "approved this merge request", system: true, created_at: "2026-11-02T00:01:00Z", author: { username: "alice" } }),
        JSON.stringify({ body: null, system: false, created_at: "2026-11-02T00:02:00Z", author: null }),
      ].join("\n"),
      [JSON.stringify({ committed_date: "2026-11-01T10:00:00Z" }), JSON.stringify({ committed_date: "2026-11-03T10:00:00+08:00" })].join("\n"),
    );
    expect(forge.viewPr("5")).toEqual({
      id: "5", open: true, branch: "sandcastle/issue-5", fromFork: false, base: "main", mergeCommit: undefined,
      reviews: [],
      comments: [
        { body: "普通评论", at: "2026-11-02T00:00:00.000Z", author: { login: "alice", bot: false } },
        { body: "", at: "2026-11-02T00:02:00.000Z", author: { login: "ghost", bot: false } },
      ],
      lastCommitAt: "2026-11-03T02:00:00.000Z",
    });
    expect(calls).toEqual([
      ["api", "projects/:id/merge_requests/5"],
      ["api", "projects/:id/merge_requests/5/notes?sort=asc&per_page=100", "--paginate", "--output", "ndjson"],
      ["api", "projects/:id/merge_requests/5/commits", "--paginate", "--output", "ndjson"],
    ]);
  });

  it("viewPr 已合并的 MR 依次取 merge_commit_sha → squash_commit_sha → sha（ff / rebase 合并时前两个是 null，落到 base 上的就是头提交）", () => {
    const mergedMr = (extra: Record<string, unknown>) =>
      JSON.stringify({ iid: 8, state: "merged", source_branch: "sandcastle/issue-8", source_project_id: 3, target_project_id: 3, target_branch: "main", sha: "head1", ...extra });
    // merge commit 合并：有 merge_commit_sha
    // Merged with a merge commit: merge_commit_sha present
    const withMerge = fakeGlab(mergedMr({ merge_commit_sha: "mc1", squash_commit_sha: null }), "", "");
    expect(withMerge.forge.viewPr("8")!.mergeCommit).toBe("mc1");
    // squash 合并：merge_commit_sha 是 null，落到 squash_commit_sha
    // Squash merge: merge_commit_sha is null, falls to squash_commit_sha
    const squashed = fakeGlab(mergedMr({ merge_commit_sha: null, squash_commit_sha: "sq1" }), "", "");
    expect(squashed.forge.viewPr("8")!.mergeCommit).toBe("sq1");
    // ff / rebase 合并：两个都是 null，落到 base 上的就是头提交 sha
    // ff / rebase merge: both null; the head commit is what lands on base, so fall to sha
    const fastForwarded = fakeGlab(mergedMr({ merge_commit_sha: null, squash_commit_sha: null }), "", "");
    expect(fastForwarded.forge.viewPr("8")!.mergeCommit).toBe("head1");
  });

  it("prReviewComments 读 MR 的 notes，只取带 position 的行内意见：普通评论和 system note 去掉、行号取 new_line（删掉的行上没有）、时间转 UTC ISO", () => {
    const note = (o: Record<string, unknown>) => JSON.stringify(o);
    const { forge, calls } = fakeGlab(
      [
        note({ body: "普通评论", system: false, created_at: "2026-11-01T00:00:00Z", author: { username: "alice" } }), // 没有 position，不是行内意见
        note({ body: "改成 const", system: false, created_at: "2026-11-02T10:00:00+08:00", author: { username: "kobe" }, position: { new_path: "src/a.ts", new_line: 12 } }),
        "", // 页与页之间的空行 / the blank line between pages
        note({ body: "删掉的行上", system: false, created_at: "2026-11-03T00:00:00Z", author: null, position: { new_path: "src/b.ts", new_line: null } }),
        note({ body: "流水账", system: true, created_at: "2026-11-04T00:00:00Z", author: { username: "kobe" }, position: { new_path: "src/c.ts", new_line: 3 } }),
      ].join("\n"),
    );
    expect(forge.prReviewComments("5")).toEqual([
      { body: "改成 const", author: { login: "kobe", bot: false }, path: "src/a.ts", line: 12, at: "2026-11-02T02:00:00.000Z" },
      { body: "删掉的行上", author: { login: "ghost", bot: false }, path: "src/b.ts", at: "2026-11-03T00:00:00.000Z" },
    ]);
    expect(calls).toEqual([["api", "projects/:id/merge_requests/5/notes?sort=asc&per_page=100", "--paginate", "--output", "ndjson"]]);
  });

  it("prReviewComments：MR 不存在时 glab 的错误原样抛出（不返回空列表）", () => {
    expect(() => failingGlab('HTTP 404: {"message":"404 Merge Request Not Found"}').prReviewComments("99")).toThrow();
  });

  it("commentIssueAs 不实现（undefined）——GitLab 没有 agent App 身份的代发", () => {
    expect(fakeGlab().forge.commentIssueAs).toBeUndefined();
  });

  it("requestChangesAs 不实现（undefined）——GitLab 没有 agent App 身份的 Request changes review（#722）", () => {
    expect(fakeGlab().forge.requestChangesAs).toBeUndefined();
  });

  it("viewPr 按分支名查（分支名带斜杠要编码，state=all 里挑最新的），跨项目的 MR 算 fromFork；查不到或出错返回 null", () => {
    const { forge, calls } = fakeGlab(
      JSON.stringify([{ iid: 7, state: "merged", source_branch: "sandcastle/issue-7", source_project_id: 11, target_project_id: 3, created_at: "u" }]),
      "",
      "",
    );
    const pr = forge.viewPr("sandcastle/issue-7")!;
    expect(pr.id).toBe("7");
    expect(pr.open).toBe(false);
    expect(pr.fromFork).toBe(true);
    expect(pr.lastCommitAt).toBe("");
    expect(calls[0]).toEqual(["api", "projects/:id/merge_requests?source_branch=sandcastle%2Fissue-7&state=all&order_by=created_at&sort=desc&per_page=1"]);
    expect(fakeGlab("[]", "", "").forge.viewPr("sandcastle/issue-8")).toBeNull();
    expect(failingGlab("HTTP 404").viewPr("sandcastle/issue-9")).toBeNull();
  });

  it("prChecks 取 MR 头提交 pipeline（head_pipeline）的 job 并归一状态：success / skipped→pass，failed / canceled→fail，manual 看 allow_failure，其余 pending；requiredOnly 去掉 allow_failure 的；bridge（trigger）job 另读 bridges 合进来，没有 bridge 时结果不变", () => {
    const jobs = [
      { name: "build", status: "success", web_url: "https://x/build", allow_failure: false },
      { name: "lint", status: "skipped", allow_failure: false },
      { name: "test", status: "failed", web_url: "https://x/test", allow_failure: false },
      { name: "audit", status: "canceled", allow_failure: true },
      { name: "deploy", status: "manual", allow_failure: true },
      { name: "gate", status: "manual", allow_failure: false },
      { name: "wait", status: "waiting_for_resource", allow_failure: false },
      { name: "run", status: "running", allow_failure: false },
    ];
    const mr = JSON.stringify({ iid: 12, state: "opened", source_branch: "b", sha: "abc", head_pipeline: { id: 77, sha: "abc" } });
    const bridge = { name: "downstream", status: "failed", web_url: "https://x/downstream", allow_failure: false };
    const { forge, calls } = fakeGlab(
      mr,
      jobs.map((j) => JSON.stringify(j)).join("\n"),
      JSON.stringify(bridge),
      mr,
      [JSON.stringify(jobs[0]), JSON.stringify(jobs[4])].join("\n"),
      "",
    );
    expect(forge.prChecks!("12", false)).toEqual([
      { name: "build", state: "pass", link: "https://x/build" },
      { name: "lint", state: "pass" },
      { name: "test", state: "fail", link: "https://x/test" },
      { name: "audit", state: "fail" },
      { name: "deploy", state: "pass" },
      { name: "gate", state: "pending" },
      { name: "wait", state: "pending" },
      { name: "run", state: "pending" },
      { name: "downstream", state: "fail", link: "https://x/downstream" },
    ]);
    expect(forge.prChecks!("12", true)).toEqual([{ name: "build", state: "pass", link: "https://x/build" }]);
    expect(calls).toEqual([
      ["api", "projects/:id/merge_requests/12"],
      ["api", "projects/:id/pipelines/77/jobs", "--paginate", "--output", "ndjson"],
      ["api", "projects/:id/pipelines/77/bridges", "--paginate", "--output", "ndjson"],
      ["api", "projects/:id/merge_requests/12"],
      ["api", "projects/:id/pipelines/77/jobs", "--paginate", "--output", "ndjson"],
      ["api", "projects/:id/pipelines/77/bridges", "--paginate", "--output", "ndjson"],
    ]);
  });

  it("prChecks：MR 还没有 pipeline 时返回空数组（没有检查），不用再查 job", () => {
    const { forge, calls } = fakeGlab(JSON.stringify({ iid: 12, state: "opened", source_branch: "b", sha: "abc", head_pipeline: null }));
    expect(forge.prChecks!("12", false)).toEqual([]);
    expect(calls).toEqual([["api", "projects/:id/merge_requests/12"]]);
  });

  it("prChecks：MR 头提交（新 push）的 pipeline 还没建出来、head_pipeline 还是旧提交的时返回一个 pending 占位检查（项目有 CI、只是还没跑完，fail-closed），不去查旧 pipeline 的 job", () => {
    const { forge, calls } = fakeGlab(
      JSON.stringify({ iid: 12, state: "opened", source_branch: "b", sha: "new", head_pipeline: { id: 77, sha: "old" } }),
      JSON.stringify({ name: "build", status: "success", allow_failure: false }),
    );
    expect(forge.prChecks!("12", false)).toEqual([{ name: "pipeline", state: "pending" }]);
    expect(calls).toEqual([["api", "projects/:id/merge_requests/12"]]);
  });

  it("prChecks：MR 缺 sha 但有 head_pipeline 时也返回 pending 占位检查", () => {
    const { forge, calls } = fakeGlab(
      JSON.stringify({ iid: 12, state: "opened", source_branch: "b", head_pipeline: { id: 77, sha: "old" } }),
    );
    expect(forge.prChecks!("12", false)).toEqual([{ name: "pipeline", state: "pending" }]);
    expect(calls).toEqual([["api", "projects/:id/merge_requests/12"]]);
  });

  it("prChecks：pipeline 的 sha 对得上、但 jobs 和 bridges 合起来一个都没有（最典型：.gitlab-ci.yml 写错，GitLab 建出一条没有 job 的 pipeline）时按 pipeline 自己的状态返回占位检查，failed / canceled 算没过，success 算过，其余在跑——不能返回 []（会被当没有 CI 放行，fail-closed）", () => {
    const checks = (status: string) =>
      fakeGlab(
        JSON.stringify({ iid: 12, state: "opened", source_branch: "b", sha: "abc", head_pipeline: { id: 77, sha: "abc", status } }),
        "",
        "",
      );
    const failed = checks("failed");
    expect(failed.forge.prChecks!("12", false)).toEqual([{ name: "pipeline", state: "fail" }]);
    expect(checks("canceled").forge.prChecks!("12", false)).toEqual([{ name: "pipeline", state: "fail" }]);
    expect(checks("success").forge.prChecks!("12", false)).toEqual([{ name: "pipeline", state: "pass" }]);
    expect(checks("running").forge.prChecks!("12", false)).toEqual([{ name: "pipeline", state: "pending" }]);
    expect(failed.calls).toEqual([
      ["api", "projects/:id/merge_requests/12"],
      ["api", "projects/:id/pipelines/77/jobs", "--paginate", "--output", "ndjson"],
      ["api", "projects/:id/pipelines/77/bridges", "--paginate", "--output", "ndjson"],
    ]);
  });

  it.each([
    ["conflicting", { has_conflicts: true, detailed_merge_status: "ci_still_running" }],
    ["conflicting", { has_conflicts: false, detailed_merge_status: "conflict" }],
    ["unknown", { has_conflicts: false, detailed_merge_status: "unchecked" }],
    ["unknown", { has_conflicts: false, detailed_merge_status: "checking" }],
    ["unknown", { has_conflicts: false, detailed_merge_status: "preparing" }],
    ["unknown", { has_conflicts: false, detailed_merge_status: "approvals_syncing" }],
    ["clean", { has_conflicts: false, detailed_merge_status: "mergeable" }],
    ["clean", { has_conflicts: false, detailed_merge_status: undefined }],
  ])("prMergeable 按 has_conflicts / detailed_merge_status 归一：%s", (expected, fields) => {
    const { forge, calls } = fakeGlab(JSON.stringify({ iid: 9, state: "opened", ...fields }));
    expect(forge.prMergeable!("9")).toBe(expected);
    expect(calls).toEqual([["api", "projects/:id/merge_requests/9"]]);
  });

  it("prMergeable 查询出错照旧抛出（调用方按不冲突处理）", () => {
    let caught: unknown;
    try {
      failingGlab("HTTP 500: boom").prMergeable!("9");
    } catch (e) {
      caught = e;
    }
    expect(String((caught as { stderr?: unknown }).stderr)).toMatch(/HTTP 500/);
  });

  it("打回的时间比较：committed_date 带 +08:00 偏移也归一成 UTC ISO，晚于最新提交的 /sandcastle 评论仍满足 at > lastCommitAt（按字符串比较，#1 原验收第 2 条）", () => {
    const mr = { iid: 5, state: "opened", source_branch: "sandcastle/issue-5", source_project_id: 3, target_project_id: 3, created_at: "u" };
    const { forge } = fakeGlab(
      JSON.stringify(mr),
      // 提交是 2026-11-27T10:00:00+08:00 = 02:00Z；两条 /sandcastle 评论分别在 01:00Z（早于提交）和 03:00Z（晚于提交）
      [
        JSON.stringify({ body: "/sandcastle 旧的打回", system: false, created_at: "2026-11-27T01:00:00Z", author: { username: "alice" } }),
        JSON.stringify({ body: "/sandcastle 新的打回", system: false, created_at: "2026-11-27T03:00:00Z", author: { username: "alice" } }),
      ].join("\n"),
      JSON.stringify({ committed_date: "2026-11-27T10:00:00+08:00" }),
    );
    const pr = forge.viewPr("5")!;
    expect(pr.lastCommitAt).toBe("2026-11-27T02:00:00.000Z");
    // reopenRequestedRevisions（main.ts）的筛法：/sandcastle 开头且 at > lastCommitAt，按字符串比较
    // The reopenRequestedRevisions (main.ts) filter: starts with /sandcastle and at > lastCommitAt, compared as strings
    const fresh = pr.comments.filter((c) => c.body.trim().startsWith("/sandcastle")).filter((c) => c.at > pr.lastCommitAt);
    expect(fresh.map((c) => c.body)).toEqual(["/sandcastle 新的打回"]);
  });

  it("拆议题链路（closeFinishedParents 用的顺序）：listSplitParents → createIssue → editIssueBody 一串调用走通", () => {
    const { forge, calls } = fakeGlab(
      [JSON.stringify({ iid: 100, description: "父议题\n\n## Split into\n\n- #2" })].join("\n"),
      JSON.stringify({ iid: 201 }),
      "",
    );
    const parents = forge.listSplitParents("Sandcastle");
    expect(parents).toEqual([{ number: 100, body: "父议题\n\n## Split into\n\n- #2" }]);
    const created = forge.createIssue({ title: "子议题", body: "B", labels: ["Sandcastle", "ready-for-agent"] });
    expect(created).toBe("201");
    forge.editIssueBody(String(parents[0].number), `${parents[0].body}\n- #${created}`);
    expect(calls).toEqual([
      ["api", "projects/:id/issues?state=opened&search=Split%20into&in=description&not[labels]=Sandcastle&per_page=100", "--paginate", "--output", "ndjson"],
      ["api", "--method", "POST", "projects/:id/issues", "-f", "title=子议题", "-f", "description=B", "-f", "labels=Sandcastle,ready-for-agent"],
      ["api", "--method", "PUT", "projects/:id/issues/100", "-f", "description=父议题\n\n## Split into\n\n- #2\n- #201"],
    ]);
  });

  it("agentGuide 读评论只看可信作者：每条读 /notes 的命令都引用 members/all 的可信名单、带 --paginate --output ndjson、去掉 system note（照 #81）", () => {
    const guide = fakeGlab().forge.agentGuide();
    const cmds = (guide.match(/`[^`]+`/g) ?? []).map((span) => span.slice(1, -1));
    const noteCmds = cmds.filter((c) => c.startsWith("glab api") && /\/notes\?/.test(c));
    // 议题的评论、MR 的评论、MR 的行内审查意见
    expect(noteCmds).toHaveLength(3);
    for (const cmd of noteCmds) {
      expect(cmd).toContain("--paginate");
      expect(cmd).toContain("--output ndjson");
      expect(cmd).toContain(".system != true");
      expect(cmd).toContain('--argjson ok "$names"');
    }
    // 可信名单只取项目成员里 access level ≥ 30 的人（#1 决定 3）
    const members = cmds.find((c) => /members\/all/.test(c));
    expect(members).toContain("access_level >= 30");
    // 覆盖 GitHub 版的每一项：MR 编号写 !n、关闭 issue 写 Closes #n、链接用 API 返回的 web_url
    expect(guide).toContain("glab issue view <n>");
    expect(guide).toContain("!n");
    expect(guide).toContain("Closes #");
    expect(guide).toContain("web_url");
    // agent 用的是 GITLAB_TOKEN，guide 里不该出现 glab auth
    expect(guide).not.toContain("glab auth");
  });

  it("viewIssueCommand 返回 glab issue view；gitlabForge 的源码里不再有 not implemented（每个方法都实现了）", () => {
    const { forge } = fakeGlab();
    expect(forge.viewIssueCommand("7")).toBe("glab issue view 7");
    expect(() => forge.agentGuide()).not.toThrow();
    const src = readFileSync(new URL("../src/forges/gitlab.ts", import.meta.url), "utf8");
    expect(src).not.toContain("not implemented");
  });
});
