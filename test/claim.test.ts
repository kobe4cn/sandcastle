// claim（#370、ADR 0014）：范围重叠时议题上的认领评论决定谁能开工——claimDecision 按评论顺序找最早一条有效认领，
// 同一认领者后发的认领替换自己的旧认领（kill -9 后过 TTL 重启不丢；旧认领已过期时按新评论的位置排）、release 之后可以再认领、认领者不带 pid
// （同一台机器同一个 clone 重启后还是同一个认领者）；agent 身份写的认领经 isTrustedAuthor 过滤后进不了 claimDecision。
// #404 的 takenOver：认领排在别人的过期认领后面时报告接手了谁，接手评论附对方的 release，后来的认领者不重复报。
// Claims (#370, ADR 0014): when scopes overlap, the claim comment on a ticket decides who starts — claimDecision finds the earliest
// live claim in comment order; a claimant's later claim replaces its own older one (a kill -9 restart past the TTL loses nothing),
// a released ticket can be claimed again, and the claimant carries no pid (the same machine, same clone is still the same claimant
// after a restart); a claim written by the agent identity never reaches claimDecision through the isTrustedAuthor filter.
// #404's takenOver: a claim landing behind someone's expired one reports whose claim is taken over, the takeover comment carries
// their release, and later claimers don't report it again.
// #456: an unassigned ticket sits inside every assignee: scope (inScope), so the claim is what dedupes concurrent starters.
import { describe, expect, it } from "vitest";
import { claimDecision, claimant, claimMarker, claimTtlMs, duplicatesToClose, releaseMarker, takenOver } from "../src/claim.ts";
import { messages } from "../src/i18n.ts";
import { inScope, parseScope } from "../src/scope.ts";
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

  it("没指派人的议题两个 assignee: 范围都能接（#456）：谁先认领谁做，后到的一方判 taken、日志写「已被认领」", () => {
    // 一个没指派任何人的议题，两个写了 assignee: 范围的控制进程都看到它在自己范围内（inScope），靠认领评论定胜负
    // An unassigned ticket lands inside two assignee:-scoped controllers' scopes (inScope); the claim comments decide the winner
    const unassigned = { labels: ["Sandcastle"] };
    expect(inScope(parseScope("assignee:alice"), unassigned)).toBe(true);
    expect(inScope(parseScope("assignee:bob"), unassigned)).toBe(true);
    const bodies = [claim("box-0123456789ab", 0), claim("box-1111111111cd", 0)];
    expect(claimDecision(bodies, "box-0123456789ab", T0, ttl)).toEqual({ kind: "mine" });
    expect(claimDecision(bodies, "box-1111111111cd", T0, ttl)).toEqual({ kind: "taken", by: "box-0123456789ab" });
    // 后到一方的终端日志（claimTaken）：认领者是主机名-哈希，不是登录名
    // The losing side's terminal log (claimTaken): the claimant is the hostname-hash id, not a login
    expect(messages("zh").claimTaken("7", "box-0123456789ab")).toContain("已被 box-0123456789ab 认领");
    expect(messages("en").claimTaken("7", "box-0123456789ab")).toContain("is claimed by box-0123456789ab");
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

  it("只剩过期的认领算 free，过期的不再挡人，别的机器认领即接手（#404）", () => {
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

describe("takenOver（接手，#404）", () => {
  it("a 过期后 b 认领：claimDecision 判 mine，takenOver 给出 a 和它的 at", () => {
    // a 被 kill -9、认领过了 TTL；b 认领排到后面，判 mine 的同时接手 a 的过期认领
    // a was killed with kill -9 and its claim aged past the TTL; b claims behind it, reads mine and takes over a's expired claim
    const bodies = [claim("a", 0), claim("b", ttl / 60_000 + 1)];
    const now = T0 + ttl + 2 * 60_000;
    expect(claimDecision(bodies, "b", now, ttl)).toEqual({ kind: "mine" });
    expect(takenOver(bodies, "b", now, ttl)).toEqual({ by: "a", at: at(0) });
  });

  it("a 过期后 b、c 先后认领：只有 b 判 mine，c 判 taken", () => {
    const bodies = [claim("a", 0), claim("b", ttl / 60_000 + 1), claim("c", ttl / 60_000 + 2)];
    const now = T0 + ttl + 3 * 60_000;
    expect(claimDecision(bodies, "b", now, ttl)).toEqual({ kind: "mine" });
    expect(takenOver(bodies, "b", now, ttl)).toEqual({ by: "a", at: at(0) });
    expect(claimDecision(bodies, "c", now, ttl)).toEqual({ kind: "taken", by: "b" });
  });

  it("自己重启再认领（旧认领已过期）：takenOver 是 undefined，不报接手自己", () => {
    const bodies = [claim("a", 0), claim("a", ttl / 60_000 + 1)];
    const later = T0 + ttl + 2 * 60_000;
    expect(claimDecision(bodies, "a", later, ttl)).toEqual({ kind: "mine" });
    expect(takenOver(bodies, "a", later, ttl)).toBeUndefined();
  });

  it("排在本机之前的过期认领不止一条时取最后一条", () => {
    // a、x 都没了释放、也都过了 TTL（x 的接手评论没发出去之类的边缘情况）；取离本机认领最近的一条
    // Both a and x left no release and aged past the TTL (an edge case like x's takeover comment failing to post); take the one nearest our claim
    const half = ttl / 60_000 + 1;
    const bodies = [claim("a", 0), claim("x", half), claim("b", 2 * half)];
    const now = T0 + (2 * half + 1) * 60_000;
    expect(claimDecision(bodies, "b", now, ttl)).toEqual({ kind: "mine" });
    expect(takenOver(bodies, "b", now, ttl)).toEqual({ by: "x", at: at(half) });
  });

  it("接手评论带了 a 的 release 之后，c 再认领不会再报接手 a", () => {
    // claimTicket 的接手评论：b 的认领 + 代 a 发的 release；b 做完正常释放，c 再认领时 a 已不在 open 里
    // claimTicket's takeover comment: b's claim plus a's release posted on their behalf; b finishes and releases normally,
    // and by the time c claims, a is no longer in the open map
    const t1 = ttl / 60_000 + 1;
    const bodies = [claim("a", 0), claim("b", t1), `已接手\n${releaseMarker("a")}`, release("b"), claim("c", t1 + 5)];
    const now = T0 + (t1 + 6) * 60_000;
    expect(claimDecision(bodies, "c", now, ttl)).toEqual({ kind: "mine" });
    expect(takenOver(bodies, "c", now, ttl)).toBeUndefined();
  });

  it("接手说明的文案写明接手了谁、何时认领、已过期（中英）", () => {
    expect(messages("zh").claimTakenOver("box-aaaaaaaa", at(0))).toContain("box-aaaaaaaa");
    expect(messages("zh").claimTakenOver("box-aaaaaaaa", at(0))).toContain(at(0));
    expect(messages("zh").claimTakenOver("box-aaaaaaaa", at(0))).toContain("过期");
    expect(messages("en").claimTakenOver("box-aaaaaaaa", at(0))).toContain("box-aaaaaaaa");
    expect(messages("en").claimTakenOver("box-aaaaaaaa", at(0))).toContain("expired");
  });
});

describe("duplicatesToClose（重复新建议题的去重，#405）", () => {
  it("空数组和只有一个时没有重复要关", () => {
    expect(duplicatesToClose([])).toEqual([]);
    expect(duplicatesToClose([41])).toEqual([]);
  });

  it("乱序多个：除号最小的那个都要关，两边进程算出同一组号码结论一致", () => {
    // 两个进程重新列议题拿到同一组号码（顺序可能不同），各自关掉除最小号以外的议题，号小的谁都不关
    // Both processes re-list the same set of numbers (possibly in a different order) and each closes all but the smallest; nobody closes the lowest one
    expect(duplicatesToClose([43, 41, 42])).toEqual([43, 42]);
    expect(duplicatesToClose([41, 42, 43])).toEqual([42, 43]);
  });

  it("有重复号时先去重再留最小", () => {
    expect(duplicatesToClose([42, 41, 42, 43])).toEqual([42, 43]);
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
