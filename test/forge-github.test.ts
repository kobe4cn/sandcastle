// GitHub Forge 的契约：每个方法发给 gh 的 argv 与 duckdb_crm 原 main.ts 里的调用逐字一致，
// 返回值按 forge.ts 的约定归一化。新加别的平台时照这个文件写它的契约测试。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubForge } from "../src/forges/github.ts";
import { isForgeQuota } from "../src/schedule-quota.ts";
import { listedInScope, parseScope } from "../src/scope.ts";
import { setTermLanguage } from "../src/term.ts";

/** 本机装了 jq 才跑真过滤用例（沙箱 Containerfile 和 CI 的 ubuntu-latest 都有）。 / Run the real-jq case only where jq is installed (the sandbox Containerfile and CI's ubuntu-latest both have it). */
const hasJq = (() => {
  try {
    execFileSync("jq", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

afterEach(() => {
  setTermLanguage("zh", {});
  vi.unstubAllEnvs();
});

/** 记录 argv、按顺序回放输出的假 gh。 */
function fakeGh(...outputs: string[]) {
  const calls: string[][] = [];
  const forge = githubForge((args) => {
    calls.push(args);
    return outputs.shift() ?? "";
  });
  return { forge, calls };
}

/** gh api -i 的 200 响应形状：状态行 + 响应头 + 空行 + 正文。头行大小写不固定（HTTP/2 全小写、gh 原样打印），夹具故意用混排大小写。 */
const rest200 = (headers: string[], body: string) => ["HTTP/2.0 200 OK", ...headers, "", body].join("\n");

/** 抛出 gh 撞 304 时的形状（宿主机实测，#890）：gh 对 304 以 1 退出，--jq 拿到空正文解析失败、stderr 只有
 * `unexpected end of JSON input`，304 要靠 stdout 里 -i 打出的状态行认出来。 */
const gh304 = () =>
  Object.assign(new Error("unexpected end of JSON input"), {
    stdout: ['HTTP/2.0 304 Not Modified', 'Etag: "abc2"', 'X-Ratelimit-Remaining: 4999', ''].join("\n"),
    stderr: "unexpected end of JSON input",
  });

describe("githubForge 发给 gh 的参数", () => {
  it("listOpenIssues 走 REST issues 列表（#866，实时、core 额度）：第一页带 -i 发条件请求（#872），标签 URL 编码后逗号连接，作者归一成 login / bot，指派人归一成 login 列表", () => {
    // --jq 每行一条 @json（fakeGh 不执行 jq，夹具直接给 jq 的输出形状；-i 时 --jq 只作用于正文）
    const { forge, calls } = fakeGh(
      rest200(
        ['Etag: W/"abc"'],
        [
          '{"number":7,"title":"t","body":"b","labels":["Sandcastle"],"updatedAt":"u","login":"alice","bot":false,"assignees":["alice","Bob"]}',
          '{"number":8,"title":"t","body":"b","labels":[],"updatedAt":"u","login":"sandcastle[bot]","bot":true,"assignees":[]}',
          '{"number":9,"title":"t","body":null,"labels":[],"updatedAt":"u","login":null,"bot":false,"assignees":[]}',
        ].join("\n"),
      ),
    );
    expect(forge.listOpenIssues(["Sandcastle", "sandcastle:prepped"])).toEqual([
      { number: 7, title: "t", body: "b", labels: ["Sandcastle"], updatedAt: "u", author: { login: "alice", bot: false }, assignees: ["alice", "Bob"] },
      { number: 8, title: "t", body: "b", labels: [], updatedAt: "u", author: { login: "sandcastle[bot]", bot: true }, assignees: [] },
      { number: 9, title: "t", body: "", labels: [], updatedAt: "u", author: { login: "ghost", bot: false }, assignees: [] },
    ]);
    expect(calls[0]).toEqual([
      "api", "repos/{owner}/{repo}/issues?labels=Sandcastle,sandcastle%3Aprepped&state=open&per_page=100",
      "-i",
      "--jq", '.[] | select(.pull_request == null) | {number, title, body: (.body // ""), labels: [.labels[].name], updatedAt: .updated_at, login: .user.login, bot: (.user.type == "Bot"), assignees: [.assignees[].login]} | @json',
    ]);
    // 不再是 gh issue list：argv 里没有 issue / list 元素（jq 字符串里的 select(.pull_request == null) 锁住 PR 过滤）
    expect(calls[0]).not.toContain("issue");
    expect(calls[0]).not.toContain("list");
  });

  it("listOpenIssues 第二次带 If-None-Match 条件请求，304 时复用上次结果、不再发第三次请求（#872，304 不扣 core 额度）", () => {
    let throw304 = false;
    const calls: string[][] = [];
    const forge = githubForge((args) => {
      calls.push(args);
      if (throw304) throw gh304();
      return rest200(['Etag: W/"abc"'], '{"number":7,"title":"t","body":"b","labels":["Sandcastle"],"updatedAt":"u","login":"alice","bot":false,"assignees":[]}');
    });
    const first = forge.listOpenIssues(["Sandcastle"]);
    throw304 = true;
    const second = forge.listOpenIssues(["Sandcastle"]);
    expect(second).toEqual(first);
    expect(calls[1]).toEqual([
      "api", "repos/{owner}/{repo}/issues?labels=Sandcastle&state=open&per_page=100",
      "-i", "-H", 'If-None-Match: W/"abc"',
      "--jq", expect.any(String),
    ]);
    expect(calls).toHaveLength(2);
  });

  it("回归（#1393）：bot 建的票先被挡下（带 needs-triage），有写权限的人改好标签后，同一个 forge、不重启，下一轮列表就拿到改好的行；之后再 304 复用的也是新行", () => {
    // 宿主机实测：列表接口在标签改了之后对条件请求回 200（新 ETag），不是 304——控制器不需要为 #1393 改调度。
    // Measured on the host: after labels change the listing answers a conditional request with 200 (a new ETag), not
    // 304 — the controller needed no scheduling change for #1393.
    let fixed = false;
    let throw304 = false;
    const calls: string[][] = [];
    const forge = githubForge((args) => {
      calls.push(args);
      if (throw304) throw gh304();
      const row = { number: 1387, title: "t", body: "", labels: fixed ? ["Sandcastle", "sandcastle:trusted"] : ["Sandcastle", "needs-triage"], updatedAt: "u", login: "sandcastle-agent[bot]", bot: true, assignees: [] };
      return rest200([`Etag: ${fixed ? 'W/"def"' : 'W/"abc"'}`], JSON.stringify(row));
    });
    // 第一轮：票带 needs-triage，被挡在调度外。
    // First pass: the ticket carries needs-triage and is held out of scheduling.
    expect(forge.listOpenIssues(["Sandcastle"])[0]?.labels).toEqual(["Sandcastle", "needs-triage"]);
    // 有写权限的人打上 sandcastle:trusted、去掉 needs-triage：第二轮是条件请求，平台回 200 和新行，同一个进程直接拿到。
    // Someone with write access adds sandcastle:trusted and removes needs-triage: the second pass is a conditional
    // request, the platform answers 200 with the new row, and the same process gets it right away.
    fixed = true;
    const next = forge.listOpenIssues(["Sandcastle"]);
    expect(calls[1]).toContain('If-None-Match: W/"abc"');
    expect(next[0]?.labels).toEqual(["Sandcastle", "sandcastle:trusted"]);
    // 之后的 304 复用的是改好后的行（200 已经换掉缓存的行和 ETag），不是第一轮的旧行。
    // A later 304 reuses the fixed rows (the 200 replaced both the cached rows and the ETag), not the first pass's old ones.
    throw304 = true;
    expect(forge.listOpenIssues(["Sandcastle"])).toEqual(next);
    expect(calls[2]).toContain('If-None-Match: W/"def"');
    expect(calls).toHaveLength(3);
  });

  it("listOpenIssues 从没带过 ETag 的标签组合不发 If-None-Match；304 且无上次结果时照原样抛错（#872）", () => {
    const calls: string[][] = [];
    const forge = githubForge((args) => {
      calls.push(args);
      throw gh304();
    });
    expect(() => forge.listOpenIssues(["Sandcastle", "flaky"])).toThrow();
    expect(calls[0]).not.toContain("If-None-Match");
  });

  it("listOpenIssues 条件请求失败但不是 304（stdout 状态行 200、stderr 不含 304）：不复用缓存、照原样抛错（#890）", () => {
    const calls: string[][] = [];
    const forge = githubForge((args) => {
      calls.push(args);
      // 有 If-None-Match 也可能失败在别处（网络、5xx）：stdout 带 -i 状态行但写着 200，stderr 不含 304。
      // Even with If-None-Match the call can fail elsewhere (network, 5xx): stdout carries a -i status line saying 200,
      // stderr without a 304.
      if (args.some((a) => a.startsWith("If-None-Match:")))
        throw Object.assign(new Error("gh: connection timed out"), {
          stdout: ["HTTP/2.0 200 OK", 'Etag: W/"abc"', ""].join("\n"),
          stderr: "gh: connection timed out",
        });
      return rest200(['Etag: W/"abc"'], '{"number":7,"title":"t","body":"b","labels":["Sandcastle"],"updatedAt":"u","login":"alice","bot":false,"assignees":[]}');
    });
    forge.listOpenIssues(["Sandcastle"]);
    expect(() => forge.listOpenIssues(["Sandcastle"])).toThrow(/connection timed out/);
    expect(calls).toHaveLength(2);
  });

  it("listOpenIssues 的 ETag 缓存按完整 URL 分键：不同标签组合互不串用（#872）", () => {
    const row = '{"number":7,"title":"t","body":"b","labels":["Sandcastle"],"updatedAt":"u","login":"alice","bot":false,"assignees":[]}';
    const calls: string[][] = [];
    // 只有真带 If-None-Match 的条件请求才可能 304；假 gh 照此回放。
    // Only a conditional request carrying If-None-Match can hit a 304; the fake gh replays accordingly.
    const forge = githubForge((args) => {
      calls.push(args);
      if (args.some((a) => a.startsWith("If-None-Match:"))) throw gh304();
      return rest200(['Etag: W/"abc"'], row);
    });
    forge.listOpenIssues(["Sandcastle"]);
    forge.listOpenIssues(["Sandcastle", "flaky"]); // 另一组标签：没有缓存，照常 200
    expect(calls[1]).not.toContain("If-None-Match");
    const third = forge.listOpenIssues(["Sandcastle"]); // 第一组再查：命中 ETag 缓存，304 复用
    expect(third.map((i) => i.number)).toEqual([7]);
    expect(calls[2]).toContain('If-None-Match: W/"abc"');
  });

  it("listOpenIssues 第一页带 Link: rel=\"next\" 时按 next 的绝对 URL 逐页翻（带 -i、不带 --paginate、不带 If-None-Match），翻页结果不写 ETag 缓存（#893）", () => {
    const row = (n: number) => JSON.stringify({ number: n, title: "t", body: "b", labels: ["Sandcastle"], updatedAt: "u", login: "alice", bot: false, assignees: [] });
    const { forge, calls } = fakeGh(
      // 第一次：-i 响应头里 Link 同时有 next 和 last，取的是 next 段
      rest200(
        ['Etag: W/"abc"', 'Link: <https://api.github.com/repositories/1/issues?state=open&per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/issues?state=open&per_page=100&page=5>; rel="last"'],
        row(7),
      ),
      // 第二页：照常 -i 响应、没有 Link next，翻页到此为止，结果接在首页后面
      rest200(['Etag: W/"def"'], [row(8), row(9)].join("\n")),
      // 第三次调用：上一轮翻过页没写缓存，仍是首次形状的 -i 请求
      rest200(['Etag: W/"ghi"'], row(7)),
    );
    expect(forge.listOpenIssues(["Sandcastle"]).map((i) => i.number)).toEqual([7, 8, 9]);
    expect(calls[1]).toEqual([
      "api", "https://api.github.com/repositories/1/issues?state=open&per_page=100&page=2",
      "-i", "--jq", expect.any(String),
    ]);
    expect(calls[1]).not.toContain("--paginate");
    expect(calls[1]).not.toContain("If-None-Match");
    expect(forge.listOpenIssues(["Sandcastle"]).map((i) => i.number)).toEqual([7]);
    expect(calls[2]).toEqual(calls[0]); // 没有 If-None-Match：翻页路径的结果没进 ETag 缓存
  });

  it("listOpenIssues 不在服务端按指派人过滤：assignee: 的范围判定在 inScope 里，没指派人的议题也在范围内（#456）", () => {
    const row = (n: number, assignees: string[]) =>
      JSON.stringify({ number: n, title: "t", body: "b", labels: ["Sandcastle"], updatedAt: "u", login: "alice", bot: false, assignees });
    const { forge, calls } = fakeGh(rest200(['Etag: W/"abc"'], [row(1, ["alice"]), row(2, []), row(3, ["bob"])].join("\n")));
    const scope = parseScope("assignee:alice");
    const listed = forge
      .listOpenIssues(["Sandcastle"])
      .filter((i) => listedInScope(scope, i, ["Sandcastle"], ["sandcastle:main-broken", "flaky"]));
    // 指派给 alice 的和没指派人（空数组）的留下，只指派给 bob 的被 inScope 挡掉
    expect(listed.map((i) => i.number)).toEqual([1, 2]);
    expect(calls[0]).not.toContain("--assignee");
  });

  it("listOpenIssues 最多取 200 个议题：三页各 100 条时满 200 停、第三页不请求，在 TS 侧截断（与原 --limit 200 一致，#866/#893）", () => {
    const row = (n: number) => JSON.stringify({ number: n, title: "t", body: "b", labels: [], updatedAt: "u", login: "alice", bot: false, assignees: [] });
    const page = (from: number, next?: string) =>
      rest200(next ? [`Link: <${next}>; rel="next"`] : [], Array.from({ length: 100 }, (_, i) => row(from + i)).join("\n"));
    const { forge, calls } = fakeGh(
      page(1, "https://api.github.com/repositories/1/issues?state=open&per_page=100&page=2"),
      page(101, "https://api.github.com/repositories/1/issues?state=open&per_page=100&page=3"),
    );
    expect(forge.listOpenIssues(["Sandcastle"]).map((i) => i.number)).toHaveLength(200);
    expect(calls).toHaveLength(2); // 满 200 就停：Link 还有 next 也不拉第三页
  });

  it("listOpenIssues 第一页 Link 头里 rel=\"prev\" 段排在 rel=\"next\" 前面：仍取 next 那段发第二次请求（#901）", () => {
    const row = (n: number) => JSON.stringify({ number: n, title: "t", body: "b", labels: ["Sandcastle"], updatedAt: "u", login: "alice", bot: false, assignees: [] });
    // GitHub 的 Link 段顺序没有保证，prev 可能排在 next 前面：两个 URL 必须不同，否则锁不住取的是哪段。
    // GitHub's Link segment order is not guaranteed; prev can come before next. The two URLs must differ, or the
    // assertion can't tell which segment was picked.
    const { forge, calls } = fakeGh(
      rest200(
        ['Link: <https://api.github.com/repositories/1/issues?state=open&per_page=100&page=1>; rel="prev", <https://api.github.com/repositories/1/issues?state=open&per_page=100&page=2>; rel="next"'],
        row(7),
      ),
      rest200([], row(8)),
    );
    expect(forge.listOpenIssues(["Sandcastle"]).map((i) => i.number)).toEqual([7, 8]);
    expect(calls[1]?.[1]).toBe("https://api.github.com/repositories/1/issues?state=open&per_page=100&page=2");
  });

  it("listOpenIssues 翻页遇到空页就停：第一页 Link next 指回自己、第二页空正文时只请求 2 次，不原地打转（#901）", () => {
    const row = (n: number) => JSON.stringify({ number: n, title: "t", body: "b", labels: [], updatedAt: "u", login: "alice", bot: false, assignees: [] });
    // 两页带同一条 Link next（Link 头异常时 next 指回自己）：空页的 break 终止循环；删掉它，第三次调用
    // fakeGh 已空、取不到 next，循环结束但请求数变 3 → 变红，不会卡死。
    // Both pages carry the same Link next (a broken header pointing at itself): the empty page's break ends the walk.
    // Without it the third fakeGh call returns "" and has no next, ending the loop with 3 calls — red, not hanging.
    const self = 'Link: <https://api.github.com/repositories/1/issues?state=open&per_page=100&page=2>; rel="next"';
    const { forge, calls } = fakeGh(
      rest200([self], row(7)),
      rest200([self], ""),
    );
    expect(forge.listOpenIssues(["Sandcastle"]).map((i) => i.number)).toEqual([7]);
    expect(calls).toHaveLength(2);
  });

  it("listOpenIssues 翻页中途某一页失败：整体抛出该错误、共请求 2 次，翻页结果不写 ETag 缓存（再调第一页不带 If-None-Match）（#901）", () => {
    const row = (n: number) => JSON.stringify({ number: n, title: "t", body: "b", labels: [], updatedAt: "u", login: "alice", bot: false, assignees: [] });
    const calls: string[][] = [];
    const forge = githubForge((args) => {
      calls.push(args);
      // 第二次（翻页那一步）失败：翻页的 gh 调用没有 try，错误要原样上抛。 / The walk's gh call has no try; the error
      // must propagate as-is.
      if (calls.length === 2) throw Object.assign(new Error("gh: API rate limit exceeded"), { stderr: "gh: API rate limit exceeded" });
      // 第一次带 Link next；重查那次没有 next、单页收场。
      // The first call carries Link next; the retry has none and ends as a single page.
      return calls.length === 1
        ? rest200(['Etag: W/"abc"', 'Link: <https://api.github.com/repositories/1/issues?state=open&per_page=100&page=2>; rel="next"'], row(7))
        : rest200(['Etag: W/"def"'], row(7));
    });
    expect(() => forge.listOpenIssues(["Sandcastle"])).toThrow(/API rate limit exceeded/);
    expect(calls).toHaveLength(2);
    forge.listOpenIssues(["Sandcastle"]);
    expect(calls[2]).toEqual(calls[0]); // 没有 If-None-Match：翻页路径的结果没进 ETag 缓存
  });

  it("repoPermission 查协作者权限接口", () => {
    const { forge, calls } = fakeGh("write");
    expect(forge.repoPermission("alice")).toBe("write");
    expect(calls).toEqual([["api", "repos/{owner}/{repo}/collaborators/alice/permission", "--jq", ".permission"]]);
  });

  it("rateLimit 读 rate_limit 接口的 core / graphql / search 三项（#869）：reset 原样 Unix 秒，多余的项不进结果", () => {
    // fakeGh 不跑 jq，夹具直接给 .resources 的 JSON。 / fakeGh doesn't run jq, so the fixture is the .resources JSON itself.
    const { forge, calls } = fakeGh(
      JSON.stringify({
        core: { limit: 5000, used: 10, remaining: 4990, reset: 1760000000 },
        graphql: { limit: 5000, used: 100, remaining: 4900, reset: 1760000300 },
        search: { limit: 30, used: 1, remaining: 29, reset: 1760000005 },
        integration_manifest: { limit: 5000, used: 0, remaining: 5000, reset: 1760000000 },
      }),
    );
    expect(forge.rateLimit!()).toEqual([
      { resource: "core", remaining: 4990, limit: 5000, reset: 1760000000 },
      { resource: "graphql", remaining: 4900, limit: 5000, reset: 1760000300 },
      { resource: "search", remaining: 29, limit: 30, reset: 1760000005 },
    ]);
    expect(calls).toEqual([["api", "rate_limit", "--jq", ".resources"]]);
  });

  it("rateLimit 缺某项（或字段不是数字）时跳过不抛（#869）", () => {
    const { forge } = fakeGh(
      JSON.stringify({
        core: { limit: 5000, used: 0, remaining: 5000, reset: 1760000000 },
        graphql: { limit: 5000, remaining: "4900", reset: 1760000300 },
        search: { limit: 30, used: 1, reset: 1760000005 },
      }),
    );
    expect(forge.rateLimit!()).toEqual([{ resource: "core", remaining: 5000, limit: 5000, reset: 1760000000 }]);
  });

  it("viewerLogin 调一次 gh api user、第二次走缓存；失败不缓存、下次重试（#189）", () => {
    const { forge, calls } = fakeGh("kobe4cn\n");
    expect(forge.viewerLogin()).toBe("kobe4cn");
    expect(forge.viewerLogin()).toBe("kobe4cn");
    expect(calls).toEqual([["api", "user", "-q", ".login"]]);
    let fails = true;
    const flaky = githubForge(() => {
      if (fails) throw Object.assign(new Error("gh"), { stderr: "HTTP 401" });
      return "other\n";
    });
    expect(() => flaky.viewerLogin()).toThrow();
    fails = false;
    expect(flaky.viewerLogin()).toBe("other");
  });

  it("viewerLogin 输出为空时抛错（#189）", () => {
    const { forge, calls } = fakeGh("  \n");
    expect(() => forge.viewerLogin()).toThrow();
    expect(calls).toEqual([["api", "user", "-q", ".login"]]);
  });

  it("tokenLogin 用给的 token 查登录名：env 只带 GH_TOKEN、不带 GITHUB_TOKEN，空输出抛错（#191）", () => {
    let seen: { args: string[]; env?: NodeJS.ProcessEnv } | undefined;
    const forge = githubForge((args, env) => {
      seen = { args, env };
      return "agent-bot\n";
    });
    expect(forge.tokenLogin!("tok")).toBe("agent-bot");
    expect(seen!.args).toEqual(["api", "user", "-q", ".login"]);
    expect(seen!.env!.GH_TOKEN).toBe("tok");
    expect("GITHUB_TOKEN" in seen!.env!).toBe(false);
    const { forge: empty, calls } = fakeGh("  \n");
    expect(() => empty.tokenLogin!("tok")).toThrow();
    expect(calls).toEqual([["api", "user", "-q", ".login"]]);
  });

  it("listClosedIssueNumbers 走 REST issues 列表（#865）：标签 URL 编码、jq 滤掉 PR，空结果返回空数组", () => {
    const { forge, calls } = fakeGh("3\n5\n", "");
    expect(forge.listClosedIssueNumbers("sandcastle:stuck")).toEqual([3, 5]);
    expect(forge.listClosedIssueNumbers("flaky")).toEqual([]);
    expect(calls).toEqual([
      ["api", "repos/{owner}/{repo}/issues?labels=sandcastle%3Astuck&state=closed&per_page=100", "--jq", '.[] | select(.pull_request == null) | .number'],
      ["api", "repos/{owner}/{repo}/issues?labels=flaky&state=closed&per_page=100", "--jq", '.[] | select(.pull_request == null) | .number'],
    ]);
  });

  it("listSplitParents 仍走 search（#865 不动它，#861 的节流子议题再处理）", () => {
    const { forge, calls } = fakeGh("[]");
    forge.listSplitParents("Sandcastle");
    expect(calls).toEqual([
      ["issue", "list", "--state", "open", "--limit", "100", "--search", `"Split into" in:body -label:"Sandcastle"`, "--json", "number,body"],
    ]);
  });

  it("issueState 归一成 open / closed", () => {
    const { forge, calls } = fakeGh("CLOSED", "OPEN");
    expect(forge.issueState("9")).toBe("closed");
    expect(forge.issueState("9")).toBe("open");
    expect(calls[0]).toEqual(["issue", "view", "9", "--json", "state", "--jq", ".state"]);
  });

  it("issueState 在 gh 报编号不存在时返回 missing，其他错误照旧抛出", () => {
    const failing = (stderr: string) =>
      githubForge(() => {
        throw Object.assign(new Error("gh"), { stderr });
      });
    expect(failing("GraphQL: Could not resolve to an issue or pull request with the number of 99. (repository.issue)").issueState("99")).toBe("missing");
    expect(() => failing("error connecting to api.github.com").issueState("99")).toThrow();
  });

  it("issueUrl 用 gh repo view --json url 探一次仓库链接并缓存，拼出议题的链接（#135）", () => {
    const { forge, calls } = fakeGh("https://github.com/o/r\n");
    expect(forge.issueUrl!("7")).toBe("https://github.com/o/r/issues/7");
    expect(forge.issueUrl!("8")).toBe("https://github.com/o/r/issues/8");
    expect(calls).toEqual([["repo", "view", "--json", "url", "-q", ".url"]]);
  });

  it("issueUrl 在 gh 报错时返回 undefined 不抛错，失败也缓存、不再重试", () => {
    let calls = 0;
    const forge = githubForge(() => {
      calls += 1;
      throw new Error("error connecting to api.github.com");
    });
    expect(forge.issueUrl!("7")).toBeUndefined();
    expect(forge.issueUrl!("8")).toBeUndefined();
    expect(calls).toBe(1);
  });

  it("issueUrl 输出为空时返回 undefined", () => {
    const { forge, calls } = fakeGh("  \n");
    expect(forge.issueUrl!("7")).toBeUndefined();
    expect(calls).toEqual([["repo", "view", "--json", "url", "-q", ".url"]]);
  });

  it("prChecks 发 gh pr checks --json，bucket 归一成 pass / fail / pending", () => {
    const rows = [
      { name: "a", bucket: "pass", link: "https://x/a" },
      { name: "b", bucket: "skipping", link: "" },
      { name: "c", bucket: "fail", link: "https://x/c" },
      { name: "d", bucket: "cancel" },
      { name: "e", bucket: "pending", link: "https://x/e" },
    ];
    const { forge, calls } = fakeGh(JSON.stringify(rows), "[]");
    expect(forge.prChecks!("13", false)).toEqual([
      { name: "a", state: "pass", link: "https://x/a" },
      { name: "b", state: "pass" },
      { name: "c", state: "fail", link: "https://x/c" },
      { name: "d", state: "fail" },
      { name: "e", state: "pending", link: "https://x/e" },
    ]);
    expect(forge.prChecks!("13", true)).toEqual([]);
    expect(calls).toEqual([
      ["pr", "checks", "13", "--json", "name,bucket,link,description"],
      ["pr", "checks", "13", "--json", "name,bucket,link,description", "--required"],
    ]);
  });

  it("prChecks：description 透传；fail 且没有 description 时用 check-run annotations 补，调用抛错或结果为空时忽略（#392）", () => {
    const row = { name: "ci", bucket: "fail", link: "https://github.com/o/r/actions/runs/11/job/22" };
    const note = "The job was not started because recent account payments have failed or your spending limit needs to be increased";
    // gh pr checks 已经带了 description：原样透传，不调 annotations
    const plain = fakeGh(JSON.stringify([{ ...row, description: note }]));
    expect(plain.forge.prChecks!("13", false)).toEqual([{ name: "ci", state: "fail", link: row.link, description: note }]);
    expect(plain.calls).toEqual([["pr", "checks", "13", "--json", "name,bucket,link,description"]]);
    // description 为空：用链接里的 job id（就是 check-run id）调 annotations 补原文
    const filled = fakeGh(JSON.stringify([row]), note);
    expect(filled.forge.prChecks!("13", false)).toEqual([{ name: "ci", state: "fail", link: row.link, description: note }]);
    expect(filled.calls[1]).toEqual(["api", "repos/{owner}/{repo}/check-runs/22/annotations", "--jq", '[.[].message] | join("\\n")']);
    // annotations 结果为空（--jq 的 join 输出空串）：不带 description 照常返回
    expect(fakeGh(JSON.stringify([row]), "\n").forge.prChecks!("13", false)).toEqual([{ name: "ci", state: "fail", link: row.link }]);
    // annotations 抛错：忽略、不抛、state 不变（每轮轮询都会调，抛出去会被 merge-checks 吞成 pending）
    let apiFails = false;
    const flaky = githubForge((args) => {
      if (apiFails && args[0] === "api") throw Object.assign(new Error("gh"), { stderr: "HTTP 500" });
      return args[0] === "pr" ? JSON.stringify([row]) : note;
    });
    expect(flaky.prChecks!("13", false)).toEqual([{ name: "ci", state: "fail", link: row.link, description: note }]);
    apiFails = true;
    expect(flaky.prChecks!("13", false)).toEqual([{ name: "ci", state: "fail", link: row.link }]);
  });

  it("prChecks：没有检查返回 []，退出码 8 带 stdout 照常解析，其他错误照旧抛出", () => {
    const failing = (stdout: string, stderr: string) =>
      githubForge(() => {
        throw Object.assign(new Error("gh"), { stdout, stderr });
      });
    expect(failing("", "no checks reported on the 'b' branch").prChecks!("13", false)).toEqual([]);
    // 仓库没配必需检查时 --required 下 gh 报 required：同样当作没有检查，不轮询到超时（#1251）
    expect(failing("", "no required checks reported on the 'b' branch").prChecks!("13", true)).toEqual([]);
    expect(failing(JSON.stringify([{ name: "ci", bucket: "pending", link: "l" }]), "").prChecks!("13", false)).toEqual([
      { name: "ci", state: "pending", link: "l" },
    ]);
    expect(() => failing("", "error connecting to api.github.com").prChecks!("13", false)).toThrow();
  });

  it("requiredCheckNames：发 gh api 读分支保护的必需检查，回 contexts 与 checks[].context 的并集（去重、保持出现顺序），分支名带 / 时 URL 编码", () => {
    // 响应形状照 REST 文档：contexts 是老字段（字符串），checks 带 app_id
    // The response shape follows the REST docs: contexts is the legacy field (strings), checks carries app_id
    const both = fakeGh(
      JSON.stringify({
        url: "https://api.github.com/repos/o/r/branches/main/protection/required_status_checks",
        strict: true,
        contexts: ["ci", "lint / typecheck"],
        checks: [
          { context: "lint / typecheck", app_id: 15368 },
          { context: "ci", app_id: 15368 },
          { context: "build", app_id: null },
        ],
      }),
    );
    expect(both.forge.requiredCheckNames!("main")).toEqual(["ci", "lint / typecheck", "build"]);
    expect(both.calls).toEqual([["api", "repos/{owner}/{repo}/branches/main/protection/required_status_checks"]]);
    // 只有 contexts 里有 / only contexts has entries
    expect(fakeGh(JSON.stringify({ contexts: ["ci"], checks: [] })).forge.requiredCheckNames!("main")).toEqual(["ci"]);
    // 只有 checks 里有 / only checks has entries
    expect(fakeGh(JSON.stringify({ contexts: [], checks: [{ context: "ci", app_id: 1 }] })).forge.requiredCheckNames!("main")).toEqual(["ci"]);
    // 受保护但没配必需检查：[]（读得到、只是没有），不是 null
    // Protected with nothing required: [] (read fine, there just isn't any), not null
    expect(fakeGh(JSON.stringify({ strict: false, contexts: [], checks: [] })).forge.requiredCheckNames!("main")).toEqual([]);
    // 名字原样返回：控制字符、反斜杠、近形字符、超长串都不归一，只有完全相同的才去重（清洗是写入端的事，同 PrCheck.name）
    // Names come back verbatim: control characters, backslashes, look-alikes and very long strings aren't normalized,
    // and only exact duplicates collapse (cleaning is the writer's job, as with PrCheck.name)
    const odd = ["ci\tbuild", "ci\\build", "сheck", "check", "x".repeat(5000)];
    expect(fakeGh(JSON.stringify({ contexts: [...odd, odd[0]], checks: [{ context: odd[1] }] })).forge.requiredCheckNames!("main")).toEqual(odd);
    // 分支名带 /：编码成 %2F / A branch name with a slash: encoded as %2F
    const slashed = fakeGh(JSON.stringify({ contexts: [], checks: [] }));
    expect(slashed.forge.requiredCheckNames!("release/1.x")).toEqual([]);
    expect(slashed.calls).toEqual([["api", "repos/{owner}/{repo}/branches/release%2F1.x/protection/required_status_checks"]]);
  });

  it("requiredCheckNames：gh 报 404（没开保护、经典 token 缺 admin）或 403（权限不足）回 null，其他 gh 错误原样抛出", () => {
    // 照宿主机 gh 2.103.3 实测：出错时退出码 1，stderr 一行「gh: <message> (HTTP <code>)」，stdout 还带着响应体
    // As measured with gh 2.103.3 on the host: on error it exits 1, stderr is one line "gh: <message> (HTTP <code>)" and stdout still carries the body
    const body = '{"message":"Resource not accessible by integration","status":"403"}';
    const failing = (stderr: string) => {
      const err = Object.assign(new Error(`Command failed: gh api\n${body}\n${stderr}`), { stdout: body, stderr });
      const forge = githubForge(() => {
        throw err;
      });
      return { forge, err };
    };
    // 没开保护 / no protection configured
    expect(failing("gh: Branch not protected (HTTP 404)").forge.requiredCheckNames!("main")).toBeNull();
    // 分支不存在，或经典 token 缺 admin（GitHub 对没权限看的分支一律回 Not Found）
    // No such branch, or a classic token without admin (GitHub answers Not Found for any branch the token can't see)
    expect(failing("gh: Not Found (HTTP 404)").forge.requiredCheckNames!("main")).toBeNull();
    // 权限不足 / not enough permission
    expect(failing("gh: Resource not accessible by integration (HTTP 403)").forge.requiredCheckNames!("main")).toBeNull();
    // stderr 为空、状态码只在 message 里时也认（照 issueState 的写法）
    // Empty stderr with the status only in the message also counts (as issueState does)
    const noStderr = githubForge(() => {
      throw new Error("Command failed: gh api\ngh: Branch not protected (HTTP 404)");
    });
    expect(noStderr.requiredCheckNames!("main")).toBeNull();
    // 其余错误原样抛出（同一个错误对象，不包装）：500、401、429、网络、超时，以及不是「(HTTP 404)」这个形状的 404
    // Every other error rethrows as-is (the same object, unwrapped): 500, 401, 429, network, timeout, and a 404 that
    // doesn't come in the "(HTTP 404)" shape
    for (const stderr of [
      "gh: Server Error (HTTP 500)",
      "gh: Bad credentials (HTTP 401)",
      "gh: You have exceeded a secondary rate limit. (HTTP 429)",
      "HTTP 404: Not Found",
      "error connecting to api.github.com",
      "command timed out (600s): gh api repos/{owner}/{repo}/branches/main/protection/required_status_checks",
    ]) {
      const { forge, err } = failing(stderr);
      let thrown: unknown;
      try {
        forge.requiredCheckNames!("main");
      } catch (e) {
        thrown = e;
      }
      expect(thrown, stderr).toBe(err);
    }
  });

  it.each([
    ["空串", ""],
    ["shell 元字符", "main; rm -rf /"],
    ["命令替换", "$(id)"],
    ["空格", "a b"],
    ["换行", "a\nb"],
    ["控制字符", "a\u0000b"],
    ["非 ASCII", "中文"],
    ["..", "a..b"],
    ["HEAD", "HEAD"],
    ["以 - 开头", "-x"],
    ["以 / 开头", "/main"],
    ["以 / 结尾", "main/"],
    ["//", "a//b"],
    ["以 . 开头的段", ".hidden"],
    [".lock 结尾的段", "a.lock"],
  ])("requiredCheckNames：分支名不合法（%s）时不调 gh、直接抛错", (_why, bad) => {
    const { forge, calls } = fakeGh(JSON.stringify({ contexts: [], checks: [] }));
    expect(() => forge.requiredCheckNames!(bad)).toThrow("分支名不合法：");
    expect(calls).toEqual([]);
  });

  it("requiredCheckNames：分支名不合法的报错带分支名（JSON 转义、按码点截到 50）", () => {
    const caught = (bad: string): string => {
      try {
        fakeGh("").forge.requiredCheckNames!(bad);
      } catch (e) {
        return (e as Error).message;
      }
      throw new Error("should have thrown");
    };
    expect(caught("main; rm -rf /")).toBe('分支名不合法："main; rm -rf /"');
    // 控制字符不原样进报错 / Control characters don't reach the message raw
    expect(caught("a\nb\u001b[31m")).toBe('分支名不合法："a\\nb\\u001b[31m"');
    // 超长的不合法分支名：只留前 49 个码点 / An over-long illegal name: only the first 49 code points survive
    expect(caught(`${"x".repeat(200)};`)).toBe(`分支名不合法："${"x".repeat(49)}…`);
    setTermLanguage("en", {});
    expect(caught("a b")).toBe('Invalid branch name: "a b"');
  });

  it("requiredCheckNames：返回畸形（不是 JSON、不是对象、contexts / checks 不是数组、元素不是非空字符串）时抛错，不当成读不到", () => {
    const caught = (out: string): string | undefined => {
      try {
        fakeGh(out).forge.requiredCheckNames!("main");
      } catch (e) {
        return (e as Error).message;
      }
      return undefined;
    };
    const shapes: [string, string][] = [
      ["空输出", ""],
      ["不是 JSON", "<html>sign in</html>"],
      ["null", "null"],
      ["数组", "[]"],
      ["字符串", '"ci"'],
      ["数字", "42"],
      ["两个字段都缺", "{}"],
      ["缺 checks", JSON.stringify({ contexts: ["ci"] })],
      ["缺 contexts", JSON.stringify({ checks: [{ context: "ci" }] })],
      ["contexts 是字符串", JSON.stringify({ contexts: "ci", checks: [] })],
      ["contexts 是 null", JSON.stringify({ contexts: null, checks: [] })],
      ["checks 是对象", JSON.stringify({ contexts: [], checks: { context: "ci" } })],
      ["contexts 的元素是空串", JSON.stringify({ contexts: [""], checks: [] })],
      ["contexts 的元素只有空白", JSON.stringify({ contexts: ["  "], checks: [] })],
      ["contexts 的元素是数字", JSON.stringify({ contexts: ["ci", 1], checks: [] })],
      ["contexts 的元素是 null", JSON.stringify({ contexts: [null], checks: [] })],
      ["contexts 的元素是数组", JSON.stringify({ contexts: [["ci"]], checks: [] })],
      ["checks 的元素是字符串", JSON.stringify({ contexts: [], checks: ["ci"] })],
      ["checks 的元素是 null", JSON.stringify({ contexts: [], checks: [null] })],
      ["checks 的元素缺 context", JSON.stringify({ contexts: [], checks: [{ app_id: 1 }] })],
      ["checks 元素的 context 是空串", JSON.stringify({ contexts: [], checks: [{ context: "" }] })],
      ["checks 元素的 context 是数字", JSON.stringify({ contexts: [], checks: [{ context: 1 }] })],
      ["合法项旁边的畸形项", JSON.stringify({ contexts: ["ci", ""], checks: [] })],
    ];
    for (const [why, out] of shapes) {
      expect(caught(out), why).toBeTypeOf("string");
    }
    // 报错写明出错的位置和原文：原文 JSON 转义（控制字符不原样进终端、评论）、按码点截到 200
    // The error names the spot and quotes the raw value: JSON-escaped (no raw control characters in the terminal or
    // comments) and clipped at 200 code points
    const tooLong = caught(JSON.stringify({ contexts: "y".repeat(5000), checks: [] })) ?? "";
    expect(tooLong).toContain('contexts 应为 数组，实际："' + "y".repeat(199) + "…");
    expect(tooLong).not.toContain("y".repeat(200));
    expect(caught(`<html>${"y".repeat(5000)}`)).toContain('stdout 应为 JSON，实际："<html>' + "y".repeat(193) + "…");
    expect(caught(JSON.stringify({ contexts: [], checks: [{ context: 1 }] }))).toContain("checks[0].context 应为 非空字符串，实际：1");
    expect(caught(JSON.stringify({ contexts: "ci", checks: [] }))).toContain('contexts 应为 数组，实际："ci"');
    expect(caught(JSON.stringify({ contexts: ["ci"] }))).toContain("checks 应为 数组，实际：undefined");
    expect(caught("<html>\u001b[31m</html>")).toContain('stdout 应为 JSON，实际："<html>\\u001b[31m</html>"');
    expect(caught("[]")).toContain("stdout 应为 对象，实际：[]");
    // 英文文案 / English wording
    setTermLanguage("en", {});
    expect(caught("[]")).toContain("malformed: stdout should be an object, got []");
    expect(caught(JSON.stringify({ contexts: [""], checks: [] }))).toContain("contexts[0] should be a non-empty string, got \"\"");
  });

  it.each([
    [{ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, "conflicting"],
    [{ mergeable: "MERGEABLE", mergeStateStatus: "DIRTY" }, "conflicting"],
    [{ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }, "unknown"],
    [{ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }, "clean"],
  ])("prMergeable 发 gh pr view --json mergeable,mergeStateStatus：%j → %s", (row, expected) => {
    const { forge, calls } = fakeGh(JSON.stringify(row));
    expect(forge.prMergeable!("13")).toBe(expected);
    expect(calls).toEqual([["pr", "view", "13", "--json", "mergeable,mergeStateStatus"]]);
  });

  it("prMergeable：gh 报错照旧抛出", () => {
    const forge = githubForge(() => {
      throw new Error("error connecting to api.github.com");
    });
    expect(() => forge.prMergeable!("13")).toThrow();
  });

  it("issueComments 走 REST 分页，每条评论一行 JSON，多行评论不被拆开，带作者（bot 按 user.type）", () => {
    const row = (body: string, login: string | null, bot: boolean) => JSON.stringify({ body, login, bot });
    // --paginate 配 --jq 时每页单独输出，拼起来就是逐行 / With --paginate and --jq each page prints separately; concatenated it's one per line
    const { forge, calls } = fakeGh(
      [row("第一行\n第二行", "alice", false), row("b", "github-actions[bot]", true), row("c", null, false)].join("\n"),
    );
    expect(forge.issueComments("4")).toEqual([
      { body: "第一行\n第二行", author: { login: "alice", bot: false } },
      { body: "b", author: { login: "github-actions[bot]", bot: true } },
      { body: "c", author: { login: "ghost", bot: false } },
    ]);
    expect(calls[0]).toEqual([
      "api", "repos/{owner}/{repo}/issues/4/comments", "--paginate",
      "--jq", ".[] | {body, login: .user.login, bot: (.user.type == \"Bot\")} | @json",
    ]);
  });

  it("issue 读一个议题的标题与正文（gh issue view --json），正文为 null 时是空串", () => {
    const { forge, calls } = fakeGh(JSON.stringify({ title: "T", body: "B\n\n多行" }), JSON.stringify({ title: "T2", body: null }));
    expect(forge.issue("7")).toEqual({ title: "T", body: "B\n\n多行" });
    expect(forge.issue("8")).toEqual({ title: "T2", body: "" });
    expect(calls).toEqual([
      ["issue", "view", "7", "--json", "title,body"],
      ["issue", "view", "8", "--json", "title,body"],
    ]);
  });

  it("issue 在 gh issue view（GraphQL）失败时回退 REST repos/{owner}/{repo}/issues/N（core 额度），REST 的 null body 归一成空串（#925）", () => {
    const calls: string[][] = [];
    const outputs: (string | Error)[] = [
      Object.assign(new Error("Command failed: gh issue view 7 --json title,body"), { stderr: "GraphQL: API rate limit already exceeded for user ID 12345" }),
      JSON.stringify({ title: "T", body: null }),
    ];
    const forge = githubForge((args) => {
      calls.push(args);
      const o = outputs.shift();
      if (o instanceof Error) throw o;
      return o ?? "";
    });
    expect(forge.issue("7")).toEqual({ title: "T", body: "" });
    expect(calls).toEqual([
      ["issue", "view", "7", "--json", "title,body"],
      ["api", "repos/{owner}/{repo}/issues/7"],
    ]);
  });

  it("issue 的 GraphQL 和 REST 都失败时抛错，错误文本保留 GraphQL 的原始报错（isForgeQuota 仍认得出限流）（#925）", () => {
    const gqlErr = Object.assign(new Error("Command failed: gh issue view 7 --json title,body"), { stderr: "GraphQL: API rate limit already exceeded for user ID 12345" });
    const restErr = Object.assign(new Error("Command failed: gh api repos/x/issues/7"), { stderr: "HTTP 404: Not Found" });
    const forge = githubForge((args) => {
      throw args[0] === "issue" ? gqlErr : restErr;
    });
    const err = (() => {
      try {
        forge.issue("7");
        return undefined;
      } catch (e) {
        return e;
      }
    })();
    expect(String(err)).toContain("GraphQL: API rate limit already exceeded");
    expect(String(err)).toContain("(REST fallback:");
    expect(isForgeQuota(err)).toBe(true);
  });

  it("prReviewComments 走 pulls/N/comments 分页，行号 line 优先 original_line，多行正文不被拆开，按时间先后带作者", () => {
    const row = (o: { body: string; login: string | null; bot: boolean; path: string; line: number | null; at: string }) => JSON.stringify(o);
    const { forge, calls } = fakeGh(
      [
        row({ body: "改成 const\n理由第二行", login: "alice", bot: false, path: "src/a.ts", line: 12, at: "2026-11-01T00:00:00Z" }),
        row({ body: "意见已过时", login: "kobe", bot: false, path: "src/b.ts", line: 8, at: "2026-11-02T00:00:00Z" }), // 意见过时（outdated）：原 .line 为 null、original_line 8，jq 已折算
        row({ body: "两边都没行号", login: "reviewer[bot]", bot: true, path: "src/c.ts", line: null, at: "2026-11-03T00:00:00Z" }),
      ].join("\n"),
    );
    expect(forge.prReviewComments("13")).toEqual([
      { body: "改成 const\n理由第二行", author: { login: "alice", bot: false }, path: "src/a.ts", line: 12, at: "2026-11-01T00:00:00Z" },
      { body: "意见已过时", author: { login: "kobe", bot: false }, path: "src/b.ts", line: 8, at: "2026-11-02T00:00:00Z" },
      { body: "两边都没行号", author: { login: "reviewer[bot]", bot: true }, path: "src/c.ts", at: "2026-11-03T00:00:00Z" },
    ]);
    expect(calls[0]).toEqual([
      "api", "repos/{owner}/{repo}/pulls/13/comments", "--paginate",
      "--jq", '.[] | {body, login: .user.login, bot: (.user.type == "Bot"), path, line: (.line // .original_line), at: .created_at} | @json',
    ]);
  });

  it("issue / prReviewComments 在 gh 出错时把错误抛出去（不像 viewPr 返回 null，由调用方捕获）", () => {
    const forge = githubForge(() => {
      throw Object.assign(new Error("gh"), { stderr: "HTTP 404" });
    });
    expect(() => forge.issue("99")).toThrow();
    expect(() => forge.prReviewComments("99")).toThrow();
  });

  it("commentIssueAs 用 agent token 发评论：GH_TOKEN 覆盖、GITHUB_TOKEN 删掉、正文走临时文件不出现在 argv、发完删掉", () => {
    vi.stubEnv("GITHUB_TOKEN", "host-secret");
    let seen: { args: string[]; env?: NodeJS.ProcessEnv; fileBody?: string; file: string } | undefined;
    const forge = githubForge((args, env) => {
      const file = args[args.indexOf("--body-file") + 1];
      seen = { args, env, file, fileBody: existsSync(file) ? readFileSync(file, "utf8") : undefined };
      return "";
    });
    forge.commentIssueAs!("7", "正文\n多行", "agent-token");
    expect(seen!.args).toEqual(["issue", "comment", "7", "--body-file", seen!.file]);
    expect(seen!.args.join(" ")).not.toContain("正文");
    expect(seen!.fileBody).toBe("正文\n多行");
    expect(seen!.env!.GH_TOKEN).toBe("agent-token");
    expect("GITHUB_TOKEN" in seen!.env!).toBe(false);
    // gh 跑完临时文件就删掉，正文不留在盘上 / the temp file is deleted once gh returns, leaving no body on disk
    expect(existsSync(seen!.file)).toBe(false);
  });

  it("commentIssueAs 在 gh 失败时把错误抛出去，临时文件照样删掉", () => {
    let file = "";
    const forge = githubForge((args) => {
      file = args[args.indexOf("--body-file") + 1];
      throw Object.assign(new Error("gh"), { stderr: "HTTP 401" });
    });
    expect(() => forge.commentIssueAs!("7", "B", "agent-token")).toThrow(); // 原样抛出 / rethrown as-is
    expect(existsSync(file)).toBe(false);
  });

  it("requestChangesAs 用 agent token 发 Request changes review：argv 含 pr review <id> --request-changes --body-file，GH_TOKEN 覆盖、GITHUB_TOKEN 删掉、正文不出现在 argv、发完删掉", () => {
    vi.stubEnv("GITHUB_TOKEN", "host-secret");
    let seen: { args: string[]; env?: NodeJS.ProcessEnv; fileBody?: string; file: string } | undefined;
    const forge = githubForge((args, env) => {
      const file = args[args.indexOf("--body-file") + 1];
      seen = { args, env, file, fileBody: existsSync(file) ? readFileSync(file, "utf8") : undefined };
      return "";
    });
    forge.requestChangesAs!("13", "验收报告\n多行", "agent-token");
    expect(seen!.args).toEqual(["pr", "review", "13", "--request-changes", "--body-file", seen!.file]);
    expect(seen!.args.join(" ")).not.toContain("验收报告");
    expect(seen!.fileBody).toBe("验收报告\n多行");
    expect(seen!.env!.GH_TOKEN).toBe("agent-token");
    expect("GITHUB_TOKEN" in seen!.env!).toBe(false);
    // gh 跑完临时文件就删掉，正文不留在盘上 / the temp file is deleted once gh returns, leaving no body on disk
    expect(existsSync(seen!.file)).toBe(false);
  });

  it("requestChangesAs 在 gh 失败时把错误抛出去（调用方退普通评论），临时文件照样删掉", () => {
    let file = "";
    const forge = githubForge((args) => {
      file = args[args.indexOf("--body-file") + 1];
      throw Object.assign(new Error("gh"), { stderr: "HTTP 422 Can not request changes on your own pull request" });
    });
    expect(() => forge.requestChangesAs!("13", "B", "agent-token")).toThrow(); // 原样抛出 / rethrown as-is
    expect(existsSync(file)).toBe(false);
  });

  it("labelActor 走 issue timeline 分页，标签名在 TS 里比，取跨页最后一个匹配的 labeled 事件", () => {
    const row = (label: string, login: string | null, bot: boolean) => JSON.stringify({ label, login, bot });
    // --paginate 配 --jq 时每页单独跑一次 jq，gh 把各页输出拼在一起；「取最后一条」必须在 TS 里做
    // With --paginate and --jq each page runs jq separately and gh concatenates them; "take the last" must happen in TS
    const { forge, calls } = fakeGh(
      [
        row("needs-triage", "alice", false), // 别的标签，不匹配 / a different label, no match
        row("sandcastle:trusted", "agent[bot]", true), // 第一页（前半段）里最后一个匹配 / last match of the first page
        row("sandcastle:trusted", "kobe", false), // 第二页（后半段）的匹配，取这个 / match in the second page; this one wins
      ].join("\n"),
    );
    expect(forge.labelActor!("7", "sandcastle:trusted")).toEqual({ login: "kobe", bot: false });
    expect(calls[0]).toEqual([
      "api", "repos/{owner}/{repo}/issues/7/timeline", "--paginate",
      "--jq", '.[] | select(.event == "labeled") | {label: .label.name, login: .actor.login, bot: (.actor.type == "Bot")} | @json',
    ]);
  });

  it("labelActor：timeline 里只有别的标签的 labeled 事件时返回 undefined", () => {
    const { forge } = fakeGh(JSON.stringify({ label: "needs-triage", login: "alice", bot: false }));
    expect(forge.labelActor!("7", "sandcastle:trusted")).toBeUndefined();
  });

  it("labelActor：打标签的账号没了（actor 为 null）时归一成 ghost", () => {
    const { forge } = fakeGh(JSON.stringify({ label: "sandcastle:trusted", login: null, bot: false }));
    expect(forge.labelActor!("7", "sandcastle:trusted")).toEqual({ login: "ghost", bot: false });
  });

  it("issueMilestone 走 issues REST 读 .milestone.number（#962）：有里程碑返回正安全整数", () => {
    const { forge, calls } = fakeGh("42\n");
    expect(forge.issueMilestone!("7")).toBe(42);
    expect(calls[0]).toEqual(["api", "repos/{owner}/{repo}/issues/7", "--jq", ".milestone.number"]);
  });

  it("issueMilestone：没设里程碑时返回 undefined——宿主机 gh 实测输出空行（#962），别的 gh 输出 null 也认", () => {
    // milestone 为 null 时宿主机实测（gh 2.x，--jq 输出空行加换行），mock 照实测写
    // Measured on the host (gh 2.x, --jq prints an empty line for a null milestone); the mock copies the measurement
    const { forge } = fakeGh("\n");
    expect(forge.issueMilestone!("7")).toBeUndefined();
    const nullish = fakeGh("null\n");
    expect(nullish.forge.issueMilestone!("7")).toBeUndefined();
    expect(nullish.calls).toHaveLength(1);
  });

  it("issueMilestone：输出不是正安全整数时抛错（fail-closed，forge 返回值不可信）", () => {
    for (const out of ["abc\n", "0\n", "-3\n", "9.5\n", "1 2\n"]) {
      const { forge, calls } = fakeGh(out);
      expect(() => forge.issueMilestone!("7")).toThrow();
      expect(calls).toHaveLength(1);
    }
  });

  it("issueMilestone / setIssueMilestone：畸形议题号不调 gh、抛错", () => {
    for (const id of ["abc", "7a", "", "1.5", "-7", "7\n"]) {
      const { forge, calls } = fakeGh("42\n");
      expect(() => forge.issueMilestone!(id)).toThrow();
      expect(() => forge.setIssueMilestone!(id, 42)).toThrow();
      expect(calls).toHaveLength(0);
    }
  });

  it("setIssueMilestone 走 PATCH，-F milestone=<n>", () => {
    const { forge, calls } = fakeGh("");
    forge.setIssueMilestone!("8", 42);
    expect(calls).toEqual([["api", "-X", "PATCH", "repos/{owner}/{repo}/issues/8", "-F", "milestone=42"]]);
  });

  it("setIssueMilestone：里程碑号不是正安全整数时不调 gh、抛错", () => {
    for (const n of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { forge, calls } = fakeGh("");
      expect(() => forge.setIssueMilestone!("8", n)).toThrow();
      expect(calls).toHaveLength(0);
    }
  });

  it("issue 的增改与标签", () => {
    const { forge, calls } = fakeGh("https://github.com/o/r/issues/88");
    expect(forge.createIssue({ title: "T", body: "B", labels: ["flaky", "Sandcastle", "ready-for-agent"] })).toBe("88");
    forge.editIssueBody("1", "B2");
    forge.commentIssue("1", "C");
    forge.closeIssue("1", "done");
    forge.addLabel("1", "sandcastle:stuck");
    forge.removeLabel("1", "sandcastle:prepped");
    forge.ensureLabel("flaky", "fbca04", "D");
    expect(calls).toEqual([
      ["issue", "create", "--title", "T", "--body", "B", "--label", "flaky", "--label", "Sandcastle", "--label", "ready-for-agent"],
      ["issue", "edit", "1", "--body", "B2"],
      ["issue", "comment", "1", "--body", "C"],
      ["issue", "close", "1", "--comment", "done"],
      ["issue", "edit", "1", "--add-label", "sandcastle:stuck"],
      ["issue", "edit", "1", "--remove-label", "sandcastle:prepped"],
      ["label", "create", "flaky", "--color", "fbca04", "--description", "D"],
    ]);
  });

  it("findPr 走 REST pulls 列表（#865）：分支名 URL 编码、open 直取第一个号，空结果返回 undefined", () => {
    const { forge, calls } = fakeGh("12", "");
    expect(forge.findPr("sandcastle/issue-1", "open")).toBe("12");
    expect(forge.findPr("sandcastle/issue-1", "open")).toBeUndefined();
    expect(calls).toEqual([
      ["api", "repos/{owner}/{repo}/pulls?head={owner}:sandcastle%2Fissue-1&state=open&per_page=100", "--jq", ".[0].number // empty"],
      ["api", "repos/{owner}/{repo}/pulls?head={owner}:sandcastle%2Fissue-1&state=open&per_page=100", "--jq", ".[0].number // empty"],
    ]);
  });

  it("findPr merged 借 state=closed 再按 merged_at 挑（REST 没有 merged 状态）", () => {
    const { forge, calls } = fakeGh("7", "");
    expect(forge.findPr("sandcastle/issue-1", "merged")).toBe("7");
    expect(forge.findPr("sandcastle/issue-1", "merged")).toBeUndefined();
    expect(calls).toEqual([
      ["api", "repos/{owner}/{repo}/pulls?head={owner}:sandcastle%2Fissue-1&state=closed&per_page=100", "--jq", "map(select(.merged_at != null))[0].number // empty"],
      ["api", "repos/{owner}/{repo}/pulls?head={owner}:sandcastle%2Fissue-1&state=closed&per_page=100", "--jq", "map(select(.merged_at != null))[0].number // empty"],
    ]);
  });

  it("PR：新建（带截图附件）、正文、评论、合并", () => {
    const { forge, calls } = fakeGh("https://github.com/o/r/pull/13", "BODY");
    expect(forge.createPr({ base: "main", head: "sandcastle/issue-1", title: "T (#1)", body: "B", attachments: ["/tmp/x/a.png"] })).toBe("13");
    expect(forge.prBody("13")).toBe("BODY");
    forge.editPrBody("13", "B2");
    forge.editPrBody("13", "B3", ["/tmp/x/c.png"]);
    forge.commentPr("13", "C", ["/tmp/x/b.png"]);
    forge.commentPr("13", "C2");
    forge.mergePr("13", "rebase");
    expect(calls).toEqual([
      ["pr", "create", "--base", "main", "--head", "sandcastle/issue-1", "--title", "T (#1)", "--body", "B", "--attach", "/tmp/x/a.png#a.png"],
      ["pr", "view", "13", "--json", "body", "--jq", ".body"],
      ["pr", "edit", "13", "--body", "B2"],
      ["pr", "edit", "13", "--body", "B3", "--attach", "/tmp/x/c.png#c.png"],
      ["pr", "comment", "13", "--body", "C", "--attach", "/tmp/x/b.png#b.png"],
      ["pr", "comment", "13", "--body", "C2"],
      ["pr", "merge", "13", "--rebase"],
    ]);
    expect(forge.closingRef("1")).toBe("Closes #1");
    expect(forge.viewIssueCommand("1")).toBe("gh issue view 1");
  });

  it("listOpenPrs 只留本仓库、分支带前缀的 PR，id 是字符串编号（#524：打回候选的补充路径）", () => {
    const { forge, calls } = fakeGh(
      JSON.stringify([
        { number: 522, headRefName: "sandcastle/issue-510", isCrossRepository: false },
        { number: 523, headRefName: "feature/other", isCrossRepository: false },
        { number: 524, headRefName: "sandcastle/issue-514", isCrossRepository: true },
      ]),
    );
    expect(forge.listOpenPrs!("sandcastle/issue-")).toEqual([{ id: "522", branch: "sandcastle/issue-510" }]);
    expect(calls[0]).toEqual([
      "pr", "list", "--state", "open", "--limit", "200", "--json", "number,headRefName,isCrossRepository",
    ]);
  });

  it("listAllOpenPrs 列出全部 open PR（含 fork、draft），labels 摊平、author 归一（null→ghost、is_bot、app/xxx、xxx[bot]），closingIssues 只留本仓库（#655）", () => {
    const { forge, calls } = fakeGh(
      JSON.stringify([
        {
          number: 601, headRefName: "sandcastle/issue-599", baseRefName: "main", isCrossRepository: false, isDraft: false,
          headRefOid: "abc123", author: { login: "kobe4cn", is_bot: false }, labels: [{ name: "Sandcastle" }, { name: "sandcastle:human-merge" }],
          body: "正文", closingIssuesReferences: [{ number: 599, repository: { name: "sandcastle", owner: { login: "kobe4cn" } } }],
        },
        {
          number: 602, headRefName: "patch-1", baseRefName: "main", isCrossRepository: true, isDraft: true,
          headRefOid: "def456", author: null, labels: [], body: null,
          closingIssuesReferences: [
            { number: 599, repository: { name: "other", owner: { login: "someone" } } },
            { number: 42, repository: { name: "sandcastle", owner: { login: "kobe4cn" } } },
          ],
        },
        { number: 603, headRefName: "x", baseRefName: "develop", isCrossRepository: false, isDraft: false, headRefOid: "789aaa", author: { login: "app/sandcastle" }, labels: [], body: "b", closingIssuesReferences: [] },
        { number: 604, headRefName: "y", baseRefName: "main", isCrossRepository: false, isDraft: false, headRefOid: "000fff", author: { login: "codex", is_bot: true }, labels: [], body: "b2", closingIssuesReferences: [] },
        { number: 605, headRefName: "z", baseRefName: "main", isCrossRepository: false, isDraft: false, headRefOid: "111eee", author: { login: "dependabot[bot]" }, labels: [], body: "b3", closingIssuesReferences: [] },
      ]),
      "kobe4cn/sandcastle",
    );
    expect(forge.listAllOpenPrs!()).toEqual([
      { id: "601", branch: "sandcastle/issue-599", base: "main", fromFork: false, author: { login: "kobe4cn", bot: false }, headSha: "abc123", isDraft: false, labels: ["Sandcastle", "sandcastle:human-merge"], body: "正文", closingIssues: ["599"] },
      { id: "602", branch: "patch-1", base: "main", fromFork: true, author: { login: "ghost", bot: false }, headSha: "def456", isDraft: true, labels: [], body: "", closingIssues: ["42"] },
      { id: "603", branch: "x", base: "develop", fromFork: false, author: { login: "app/sandcastle", bot: true }, headSha: "789aaa", isDraft: false, labels: [], body: "b", closingIssues: [] },
      { id: "604", branch: "y", base: "main", fromFork: false, author: { login: "codex", bot: true }, headSha: "000fff", isDraft: false, labels: [], body: "b2", closingIssues: [] },
      { id: "605", branch: "z", base: "main", fromFork: false, author: { login: "dependabot[bot]", bot: true }, headSha: "111eee", isDraft: false, labels: [], body: "b3", closingIssues: [] },
    ]);
    expect(calls[0]).toEqual([
      "pr", "list", "--state", "open", "--limit", "200",
      "--json", "number,headRefName,baseRefName,isCrossRepository,isDraft,headRefOid,author,labels,body,closingIssuesReferences",
    ]);
    expect(calls[1]).toEqual(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  });

  it("listAllOpenPrs 返回条数达到上限 200 时抛错、不再读仓库名，不静默截断（#655 代拍板：宁可不启动也不漏看）", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      number: i + 1, headRefName: `b${i}`, baseRefName: "main", isCrossRepository: false, isDraft: false,
      headRefOid: `s${i}`, author: null, labels: [], body: "", closingIssuesReferences: [],
    }));
    const { forge, calls } = fakeGh(JSON.stringify(rows));
    expect(() => forge.listAllOpenPrs!()).toThrow("open PR 达到上限 200，列表可能被截断");
    expect(calls).toHaveLength(1);
  });

  it("英文文案：listAllOpenPrs 达到上限的报错", () => {
    setTermLanguage("en", {});
    const rows = Array.from({ length: 200 }, (_, i) => ({ number: i + 1, headRefName: `b${i}` }));
    const { forge } = fakeGh(JSON.stringify(rows));
    expect(() => forge.listAllOpenPrs!()).toThrow("open PRs reached the limit of 200");
  });

  it("prLabels 实时读单个 PR 的标签：按行拆、去空行；gh 出错时原样往外抛、不吞成空列表（#655）", () => {
    const { forge, calls } = fakeGh("Sandcastle\n\nsandcastle:human-merge\n");
    expect(forge.prLabels!("13")).toEqual(["Sandcastle", "sandcastle:human-merge"]);
    expect(calls[0]).toEqual(["pr", "view", "13", "--json", "labels", "--jq", ".labels[].name"]);
    const failing = githubForge(() => {
      throw Object.assign(new Error("gh failed"), { stderr: "HTTP 404" });
    });
    expect(() => failing.prLabels!("13")).toThrow("gh failed");
  });

  it("viewPr 归一化审查信号、最新提交时间与 base 分支（baseRefName）、已合并 PR 的 mergeCommit（oid）；没合并时 mergeCommit 为 null → undefined；gh 出错时返回 null", () => {
    const { forge, calls } = fakeGh(
      JSON.stringify({
        number: 5, state: "OPEN", headRefName: "feat/x", isCrossRepository: false, baseRefName: "main",
        mergeCommit: { oid: "abc123" },
        reviews: [
          { state: "CHANGES_REQUESTED", body: "", submittedAt: "2026-01-02", author: { login: "alice" } },
          { state: "COMMENTED", body: "/sandcastle 改一下", submittedAt: "2026-01-03", author: { login: "app/sandcastle" } },
        ],
        comments: [
          { body: "hi", createdAt: "2026-01-01", author: { login: "dependabot[bot]" } },
          { body: "gone", createdAt: "2026-01-01", author: null },
        ],
        commits: [{ committedDate: "2026-01-02T10:00:00Z" }, { committedDate: "2026-01-01T00:00:00Z" }],
      }),
    );
    expect(forge.viewPr("5")).toEqual({
      id: "5", open: true, branch: "feat/x", fromFork: false, base: "main", mergeCommit: "abc123",
      reviews: [
        { changesRequested: true, body: "", at: "2026-01-02", author: { login: "alice", bot: false } },
        { changesRequested: false, body: "/sandcastle 改一下", at: "2026-01-03", author: { login: "app/sandcastle", bot: true } },
      ],
      comments: [
        { body: "hi", at: "2026-01-01", author: { login: "dependabot[bot]", bot: true } },
        { body: "gone", at: "2026-01-01", author: { login: "ghost", bot: false } },
      ],
      lastCommitAt: "2026-01-02T10:00:00Z",
    });
    expect(calls[0]).toEqual(["pr", "view", "5", "--json", "number,state,headRefName,isCrossRepository,reviews,comments,commits,baseRefName,mergeCommit"]);

    // 没合并的 PR：gh 的 mergeCommit 是 null，归一成 undefined
    // An unmerged PR: gh reports mergeCommit as null, normalized to undefined
    const unmerged = fakeGh(JSON.stringify({ number: 6, state: "OPEN", headRefName: "feat/y", isCrossRepository: false, mergeCommit: null, reviews: [], comments: [], commits: [] }));
    expect(unmerged.forge.viewPr("6")!.mergeCommit).toBeUndefined();

    const failing = githubForge(() => {
      throw new Error("no pull requests found");
    });
    expect(failing.viewPr("sandcastle/issue-9")).toBeNull();
  });

  it("linkedPrIds 走 closedByPullRequestsReferences", () => {
    const { forge, calls } = fakeGh("5\n6");
    expect(forge.linkedPrIds("3")).toEqual(["5", "6"]);
    expect(calls[0]).toEqual(["issue", "view", "3", "--json", "closedByPullRequestsReferences", "--jq", ".closedByPullRequestsReferences[].number"]);
  });

  it("agentGuide 读评论只看可信作者：不再用 --comments，每条 gh api 读评论的命令都按 author_association / Bot 过滤（#81）", () => {
    const guide = fakeGh().forge.agentGuide();
    expect(guide).not.toContain("--comments");
    const apiCmds = (guide.match(/`gh api [^`]+`/g) ?? []).filter((c) => /\/(comments|reviews)"/.test(c));
    // 议题的评论、PR 的评论、review、行内意见
    expect(apiCmds).toHaveLength(4);
    for (const cmd of apiCmds) {
      expect(cmd).toContain('select((.author_association == "OWNER" or .author_association == "MEMBER" or .author_association == "COLLABORATOR" or .user.type == "Bot") and ((.user.login // "") | ascii_downcase) != "github-actions[bot]")');
      expect(cmd).toContain("--paginate");
    }
    expect(guide).toContain("gh issue view <n>`");
  });

  it.skipIf(!hasJq)("TRUSTED_SELECT 真跑 jq：github-actions[bot]（含 MEMBER 与大小写变体）排除，其他 Bot 与有写权限的人放行（#1261）", () => {
    const guide = fakeGh().forge.agentGuide();
    // 从第一条读评论命令里按括号配对取出 select 片段：它内部也含 `|`，正则的懒惰匹配会截在 (// "") | ascii_downcase 处
    const cmd = guide.match(/`gh api [^`]+`/g)!.find((c) => /issues\/<n>\/comments/.test(c))!;
    const start = cmd.indexOf("select(");
    let depth = 0;
    let sel = "";
    for (let i = start; i < cmd.length; i++) {
      if (cmd[i] === "(") depth++;
      else if (cmd[i] === ")") {
        depth--;
        if (depth === 0) {
          sel = cmd.slice(start, i + 1);
          break;
        }
      }
    }
    expect(sel).toContain("github-actions[bot]");
    const samples = [
      { author_association: "OWNER", user: { login: "alice", type: "User" } },
      { author_association: "MEMBER", user: { login: "bob", type: "User" } },
      { author_association: "COLLABORATOR", user: { login: "carol", type: "User" } },
      // 其他 Bot（association NONE）放行
      { author_association: "NONE", user: { login: "renovate[bot]", type: "Bot" } },
      { author_association: "NONE", user: { login: "eve", type: "User" } },
      { author_association: "NONE", user: { login: "github-actions[bot]", type: "Bot" } },
      // MEMBER 也排除：过滤是「放行条件 and 不是 github-actions[bot]」
      { author_association: "MEMBER", user: { login: "github-actions[bot]", type: "Bot" } },
      { author_association: "NONE", user: { login: "GitHub-Actions[bot]", type: "Bot" } },
      // 已删账号 .user 为 null，// "" 兜底后照样排除
      { author_association: "NONE", user: null },
    ];
    const out = execFileSync("jq", ["-r", `.[] | ${sel} | .user.login // "none"`], { input: JSON.stringify(samples), encoding: "utf8" }).trim();
    expect(out.split("\n")).toEqual(["alice", "bob", "carol", "renovate[bot]"]);
  });

  it("doctor 用的 checkAccess / listLabels：没登录、权限不够都抛错并说明", () => {
    const ok = fakeGh("", "acme/shop WRITE", "a\nb\n");
    expect(ok.forge.checkAccess()).toBe("gh 已登录，仓库 acme/shop（WRITE）");
    expect(ok.forge.listLabels()).toEqual(["a", "b"]);
    expect(ok.calls).toEqual([
      ["auth", "status", "--active"],
      ["repo", "view", "--json", "nameWithOwner,viewerPermission", "-q", '.nameWithOwner + " " + .viewerPermission'],
      ["label", "list", "--limit", "1000", "--json", "name", "-q", ".[].name"],
    ]);
    expect(ok.forge.tokenEnv).toBe("GH_TOKEN");

    const loggedOut = githubForge(() => {
      throw new Error("You are not logged into any GitHub hosts");
    });
    expect(() => loggedOut.checkAccess()).toThrow(/gh 没登录.*gh auth login/);
    expect(() => fakeGh("", "acme/shop READ").forge.checkAccess()).toThrow("至少要 WRITE");
  });
});
