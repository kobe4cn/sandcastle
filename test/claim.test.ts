// claim（#370、ADR 0014）：范围重叠时票上的认领评论决定谁能开工——claimDecision 按评论顺序找最早一条有效认领，
// 同一认领者后发的认领替换自己的旧认领（kill -9 后过 TTL 重启不丢；旧认领已过期时按新评论的位置排）、release 之后可以再认领、认领者不带 pid
// （同一台机器同一个 clone 重启后还是同一个认领者）；agent 身份写的认领经 isTrustedAuthor 过滤后进不了 claimDecision。
// Claims (#370, ADR 0014): when scopes overlap, the claim comment on a ticket decides who starts — claimDecision finds the earliest
// live claim in comment order; a claimant's later claim replaces its own older one (a kill -9 restart past the TTL loses nothing),
// a released ticket can be claimed again, and the claimant carries no pid (the same machine, same clone is still the same claimant
// after a restart); a claim written by the agent identity never reaches claimDecision through the isTrustedAuthor filter.
import { describe, expect, it } from "vitest";
import { claimDecision, claimant, claimMarker, claimTtlMs, releaseMarker } from "../src/claim.ts";
import { createTrust } from "../src/trust.ts";

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const ttl = claimTtlMs(undefined);
const claim = (by: string, min: number) => `已认领\n${claimMarker(by, at(min))}`;
// 释放按新格式不带 at=；正文里带一句人能读懂的说明（正文含时间字样不影响解析）。
// Releases use the new format without at=; the body carries a human-readable note (mentioning a time in it must not affect parsing).
const release = (by: string) => `已释放\n${releaseMarker(by)}`;

/** 假 permission：按登录名回放（照 test/trust.test.ts）。 / Fake permission: replays by login (as in test/trust.test.ts). */
const fakePermission = (perms: Record<string, string>) => (login: string) => perms[login] ?? "none";

describe("claimDecision", () => {
  it("没有认领时可以开工", () => {
    expect(claimDecision(["普通评论"], "a", T0, ttl)).toEqual({ kind: "free" });
    expect(claimDecision([], "a", T0, ttl)).toEqual({ kind: "free" });
  });

  it("两台同时认领，先发的胜出，两边结论一致", () => {
    const bodies = [claim("a", 0), claim("b", 0)];
    expect(claimDecision(bodies, "a", T0, ttl)).toEqual({ kind: "mine" });
    expect(claimDecision(bodies, "b", T0, ttl)).toEqual({ kind: "taken", by: "a" });
  });

  it("释放之后别人可以认领", () => {
    expect(claimDecision([claim("a", 0), release("a")], "b", T0 + 10 * 60_000, ttl)).toEqual({ kind: "free" });
    expect(claimDecision([claim("a", 0), release("a"), claim("b", 5)], "a", T0 + 10 * 60_000, ttl)).toEqual({ kind: "taken", by: "b" });
  });

  it("自己的认领（重启后也是）算自己的", () => {
    // 认领者不含 pid：新进程算出同一个认领者字符串，上一次运行留下的认领就还是自己的
    // The claimant carries no pid: a new process computes the same claimant string, so the claim left by the previous run is still its own
    expect(claimDecision([claim("box-0123456789ab", 0)], "box-0123456789ab", T0 + 60_000, ttl)).toEqual({ kind: "mine" });
  });

  it("别人的释放不影响认领", () => {
    expect(claimDecision([claim("a", 0), release("b")], "b", T0, ttl)).toEqual({ kind: "taken", by: "a" });
  });

  it("同一认领者过期后重新认领算有效（替换自己的旧认领，不丢掉）", () => {
    const later = T0 + ttl + 60_000;
    const bodies = [claim("a", 0), claim("a", ttl / 60_000 + 1)];
    expect(claimDecision(bodies, "b", later, ttl)).toEqual({ kind: "taken", by: "a" });
    expect(claimDecision(bodies, "a", later, ttl)).toEqual({ kind: "mine" });
  });

  it("旧认领过期后别人先认领，原认领者重启再认领判 taken", () => {
    // a 的旧认领过期后 b 认领并已开工；a 重启再认领要排到 b 后面，不能借旧认领的位置抢回来
    // After a's old claim expires b claims and starts; a re-claiming after a restart must land behind b, not reuse its old position
    const bodies = [claim("a", 0), claim("b", ttl / 60_000 + 1), claim("a", ttl / 60_000 + 2)];
    const now = T0 + ttl + 3 * 60_000;
    expect(claimDecision(bodies, "a", now, ttl)).toEqual({ kind: "taken", by: "b" });
    expect(claimDecision(bodies, "b", now, ttl)).toEqual({ kind: "mine" });
  });

  it("只剩过期的认领算 free（过期接手归 #404）", () => {
    expect(claimDecision([claim("a", 0)], "b", T0 + ttl + 60_000, ttl)).toEqual({ kind: "free" });
    expect(claimDecision([claim("a", 0)], "a", T0 + ttl + 60_000, ttl)).toEqual({ kind: "free" });
  });

  it("release 不带 at 也认得，旧格式（f9f96e5 一版带 at=）也认得", () => {
    expect(claimDecision([claim("a", 0), release("a")], "b", T0, ttl)).toEqual({ kind: "free" });
    const oldFormat = `<!-- sandcastle:release by=a at=${at(1)} -->`;
    expect(claimDecision([claim("a", 0), oldFormat], "b", T0, ttl)).toEqual({ kind: "free" });
  });

  it("at 解析不出时间按过期（fail-closed）", () => {
    expect(claimDecision(["<!-- sandcastle:claim by=a at=not-a-time -->"], "b", T0, ttl)).toEqual({ kind: "free" });
  });
});

describe("claimTtlMs", () => {
  it("ticketS 加 30 分钟，没配按 3 小时", () => {
    expect(claimTtlMs(undefined)).toBe(3.5 * 3600_000);
    expect(claimTtlMs(3600)).toBe(1.5 * 3600_000);
  });
});

describe("claimant", () => {
  it("主机名加 8 位十六进制，不含 pid", () => {
    const c = claimant("box", "/repo");
    expect(c.startsWith("box-")).toBe(true);
    expect(c.slice("box-".length)).toMatch(/^[0-9a-f]{8}$/);
    expect(c.includes(String(process.pid))).toBe(false);
  });

  it("同机同路径是同一个认领者，换机器或换目录都不同", () => {
    expect(claimant("box", "/repo")).toBe(claimant("box", "/repo"));
    expect(claimant("box", "/repo")).not.toBe(claimant("box", "/repo-2"));
    expect(claimant("box", "/repo")).not.toBe(claimant("box-2", "/repo"));
  });
});

describe("agent 身份写的认领不算（ADR 0006）", () => {
  it("经 isTrustedAuthor 过滤后 agent 的认领进不了 claimDecision，宿主机写的认领照常生效", () => {
    const trusted = createTrust({ permission: fakePermission({ host: "write" }), trustedAuthors: [], agentLogin: "agent-bot" });
    const comments = [
      { body: "普通评论", author: { login: "host", bot: false } },
      { body: claim("host-aaaaaaaa", 0), author: { login: "host", bot: false } },
      { body: claim("agent-bbbbbbbb", 1), author: { login: "agent-bot", bot: true } },
    ];
    // main.ts 的 claimTicket：forge.issueComments(id).filter(c => isTrustedAuthor(c.author)) 取正文
    // main.ts's claimTicket: bodies come from forge.issueComments(id).filter(c => isTrustedAuthor(c.author))
    const bodies = comments.filter((c) => trusted(c.author)).map((c) => c.body);
    expect(bodies).toEqual(["普通评论", claim("host-aaaaaaaa", 0)]);
    expect(claimDecision(bodies, "agent-bbbbbbbb", T0, ttl)).toEqual({ kind: "taken", by: "host-aaaaaaaa" });
    // 对照：只有 agent 认领时过滤后什么都不剩，判 free，别的机器照常可以认领
    // Control: with only the agent's claim, nothing survives the filter and the ticket reads free for others to claim
    const onlyAgent = comments.slice(2).filter((c) => trusted(c.author)).map((c) => c.body);
    expect(claimDecision(onlyAgent, "host-aaaaaaaa", T0, ttl)).toEqual({ kind: "free" });
  });
});
