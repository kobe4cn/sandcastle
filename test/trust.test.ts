// 议题作者可不可信：机器人、白名单、仓库权限 admin / write（agent 身份例外）；trusted 标签查是谁打的。
import { describe, expect, it } from "vitest";
import { createTrust, isAgentLogin, labelActorOk, needsHold } from "../src/trust.ts";

const user = (login: string) => ({ login, bot: false });

/** 假 permission：按登录名回放，记录调用。 / Fake permission: replays by login and records calls. */
function fake(perms: Record<string, string | Error>) {
  const calls: string[] = [];
  const permission = (login: string) => {
    calls.push(login);
    const p = perms[login];
    if (p instanceof Error) throw p;
    return p ?? "none";
  };
  return { permission, calls };
}

const httpError = (stderr: string) => Object.assign(new Error("Command failed: gh api"), { stderr });

describe("createTrust", () => {
  it("机器人可信，不查权限", () => {
    const { permission, calls } = fake({});
    const trusted = createTrust({ permission, trustedAuthors: [] });
    expect(trusted({ login: "app/sandcastle", bot: true })).toBe(true);
    expect(calls).toEqual([]);
  });

  it("白名单里的可信，不查权限", () => {
    const { permission, calls } = fake({ alice: "read" });
    const trusted = createTrust({ permission, trustedAuthors: ["alice"] });
    expect(trusted(user("alice"))).toBe(true);
    expect(calls).toEqual([]);
  });

  it("admin / write 可信，read / none 不可信", () => {
    const { permission } = fake({ a: "admin", w: "write", r: "read", n: "none" });
    const trusted = createTrust({ permission, trustedAuthors: [] });
    expect([user("a"), user("w"), user("r"), user("n")].map(trusted)).toEqual([true, true, false, false]);
  });

  it("查权限 404 算 none", () => {
    const { permission } = fake({ ghost: httpError("gh: Not Found (HTTP 404)") });
    const trusted = createTrust({ permission, trustedAuthors: [] });
    expect(trusted(user("ghost"))).toBe(false);
  });

  it("其他错误照旧抛出，不缓存", () => {
    const { permission, calls } = fake({ bob: httpError("gh: Server Error (HTTP 502)") });
    const trusted = createTrust({ permission, trustedAuthors: [] });
    expect(() => trusted(user("bob"))).toThrow();
    expect(() => trusted(user("bob"))).toThrow();
    expect(calls).toEqual(["bob", "bob"]);
  });

  it("同一个登录名 1 小时内只查一次，过了再查", () => {
    const { permission, calls } = fake({ bob: "write", carol: "read" });
    let now = 0;
    const trusted = createTrust({ permission, trustedAuthors: [], now: () => now });
    trusted(user("bob"));
    trusted(user("carol"));
    now = 60 * 60 * 1000 - 1;
    trusted(user("bob"));
    trusted(user("carol"));
    expect(calls).toEqual(["bob", "carol"]);
    now = 60 * 60 * 1000;
    trusted(user("bob"));
    expect(calls).toEqual(["bob", "carol", "bob"]);
  });

  it("agent 身份开的议题不可信（X / X[bot] / app/X 三种写法都算），也不查权限、不看白名单", () => {
    const { permission, calls } = fake({ x: "admin" });
    const trusted = createTrust({ permission, trustedAuthors: ["x"], agentLogin: "x" });
    expect(trusted(user("X"))).toBe(false); // 配置里转小写后 / config lowercased
    expect(trusted(user("X[bot]"))).toBe(false); // REST 评论作者的写法 / how REST shows App authors
    expect(trusted({ login: "app/X", bot: true })).toBe(false); // gh issue list 的写法 / how gh issue list shows them
    expect(calls).toEqual([]);
  });

  it("agent 之外的 bot 照旧可信，不查权限", () => {
    const { permission, calls } = fake({});
    const trusted = createTrust({ permission, trustedAuthors: [], agentLogin: "x" });
    expect(trusted({ login: "renovate[bot]", bot: true })).toBe(true);
    expect(trusted({ login: "app/my-app", bot: true })).toBe(true);
    expect(calls).toEqual([]);
  });

  it("github-actions 三种写法默认不可信（#1242）：任何工作流都能借它的身份转发外部内容", () => {
    const { permission } = fake({});
    const trusted = createTrust({ permission, trustedAuthors: [] });
    // bot 放行不命中后落到权限查询，fake({}) 按 none 处理 / the bot pass-through misses, so the permission lookup runs and fake({}) returns none
    expect(trusted({ login: "github-actions", bot: true })).toBe(false);
    expect(trusted({ login: "github-actions[bot]", bot: true })).toBe(false);
    expect(trusted({ login: "app/github-actions", bot: true })).toBe(false);
  });

  it("trustedAuthors 列了 github-actions 时三种写法都可信，不查权限", () => {
    const { permission, calls } = fake({});
    const trusted = createTrust({ permission, trustedAuthors: ["github-actions"] });
    expect(trusted({ login: "github-actions", bot: true })).toBe(true);
    expect(trusted({ login: "github-actions[bot]", bot: true })).toBe(true);
    expect(trusted({ login: "app/github-actions", bot: true })).toBe(true);
    expect(trusted(user("GitHub-Actions"))).toBe(true); // 比较不分大小写 / comparison is case-insensitive
    expect(calls).toEqual([]);
  });
});

describe("isAgentLogin", () => {
  it("agentLogin 没配时恒为 false", () => {
    expect(isAgentLogin("x", undefined)).toBe(false);
    expect(isAgentLogin("x[bot]", undefined)).toBe(false);
  });
  it("两边转小写，去掉 app/ 前缀和 [bot] 后缀再比", () => {
    expect(["x", "X", "x[bot]", "X[bot]", "app/x", "app/X"].map((l) => isAgentLogin(l, "X"))).toEqual([
      true, true, true, true, true, true,
    ]);
  });
  it("不同的登录名不是 agent", () => {
    expect(isAgentLogin("github-actions[bot]", "x")).toBe(false);
    expect(isAgentLogin("xx", "x")).toBe(false);
  });
});

describe("labelActorOk", () => {
  /** 按登录名回放的假 deps。 / Fake deps replaying permissions by login. */
  const d = (perms: Record<string, string> = {}, viewer = "host", agentLogin?: string) => ({
    agentLogin,
    viewerLogin: () => viewer,
    permission: (login: string) => perms[login] ?? "none",
  });
  it("timeline 里没这个标签的 labeled 事件（undefined）→ 不算", () => {
    expect(labelActorOk(undefined, d())).toBe(false);
  });
  it("agent 身份打的（三种写法）→ 不算，不查权限", () => {
    const perms = { x: "admin" };
    expect(labelActorOk(user("x"), d(perms, "host", "X"))).toBe(false);
    expect(labelActorOk(user("x[bot]"), d(perms, "host", "x"))).toBe(false);
    expect(labelActorOk(user("app/x"), d(perms, "host", "x"))).toBe(false);
  });
  it("agentLogin 没配的边界：不按 agent 身份特判、走权限，没有写权限照样不算（#202 的缺口由此而来）", () => {
    // 没配 agentLogin 时 isAgentLogin 恒为 false：同一个登录名按权限判，有 admin / write 的会算——这正是 doctor 警告要配 agentLogin 的原因
    expect(labelActorOk(user("x"), d({ x: "admin" }, "host"))).toBe(true);
    expect(labelActorOk(user("x"), d({ x: "read" }, "host"))).toBe(false);
    expect(labelActorOk({ login: "x[bot]", bot: true }, d({}, "host"))).toBe(false);
  });
  it("宿主机身份打的 → 算（登录名大小写不敏感，不查权限）", () => {
    const boom = () => {
      throw new Error("不该查权限");
    };
    expect(labelActorOk(user("Host"), { agentLogin: undefined, viewerLogin: () => "host", permission: boom })).toBe(true);
  });
  it("admin / write 的人打的 → 算；read / none → 不算", () => {
    expect(labelActorOk(user("a"), d({ a: "admin" }))).toBe(true);
    expect(labelActorOk(user("w"), d({ w: "write" }))).toBe(true);
    expect(labelActorOk(user("r"), d({ r: "read" }))).toBe(false);
    expect(labelActorOk(user("n"), d())).toBe(false);
  });
  it("bot 和白名单都不另算数：bot 没有写权限就不算，白名单里的照查权限", () => {
    expect(labelActorOk({ login: "ci[bot]", bot: true }, d())).toBe(false);
    expect(labelActorOk(user("alice"), d({ alice: "read" }))).toBe(false);
  });
});

describe("needsHold", () => {
  const isTrusted = (a: { login: string }) => a.login === "ok";
  it("作者不可信、又没有 trusted 标签时挡住（不调 labelOk）", () => {
    const labelOk = () => {
      throw new Error("不该查");
    };
    expect(needsHold({ labels: ["Sandcastle"], author: user("x") }, "sandcastle:trusted", isTrusted, labelOk)).toBe(true);
  });
  it("作者可信不挡", () => {
    expect(needsHold({ labels: [], author: user("ok") }, "sandcastle:trusted", isTrusted, () => false)).toBe(false);
  });
  it("带 trusted 标签、labelOk 说有效时不挡", () => {
    expect(needsHold({ labels: ["sandcastle:trusted"], author: user("x") }, "sandcastle:trusted", isTrusted, () => true)).toBe(false);
  });
  it("作者可信时不挡、不调 labelOk（标签是谁打的都不看）", () => {
    const labelOk = () => {
      throw new Error("不该查");
    };
    expect(needsHold({ labels: ["sandcastle:trusted"], author: user("ok") }, "sandcastle:trusted", isTrusted, labelOk)).toBe(false);
  });
  it("作者不可信、标签是 agent 打的（labelOk 为 false）挡住", () => {
    expect(needsHold({ labels: ["sandcastle:trusted"], author: user("x") }, "sandcastle:trusted", isTrusted, () => false)).toBe(true);
  });
  it("labelOk 抛错时照旧向上传（调用方 fail-closed）", () => {
    expect(() =>
      needsHold({ labels: ["sandcastle:trusted"], author: user("x") }, "sandcastle:trusted", isTrusted, () => {
        throw new Error("timeline 查不到");
      }),
    ).toThrow("timeline 查不到");
  });
});
