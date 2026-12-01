import { describe, expect, it } from "vitest";
import { claimDecision, claimMarker, claimTtlMs, liveClaim, releaseMarker } from "../src/claim.ts";

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const ttl = claimTtlMs(undefined);
const claim = (by: string, min: number) => `已认领\n${claimMarker(by, at(min))}`;
const release = (by: string, min: number) => `已释放\n${releaseMarker(by, at(min))}`;

describe("claimDecision", () => {
  it("没有认领时可以开工", () => {
    expect(claimDecision(["普通评论"], "a", T0, ttl)).toEqual({ kind: "free" });
  });
  it("自己的认领（重启后也是）算自己的", () => {
    expect(claimDecision([claim("a", 0)], "a", T0 + 60_000, ttl)).toEqual({ kind: "mine" });
  });
  it("两台同时认领，先发的胜出，两边结论一致", () => {
    const bodies = [claim("a", 0), claim("b", 0)];
    expect(claimDecision(bodies, "a", T0, ttl).kind).toBe("mine");
    expect(claimDecision(bodies, "b", T0, ttl)).toEqual({ kind: "taken", by: { by: "a", at: at(0) } });
  });
  it("释放之后别人可以认领", () => {
    expect(claimDecision([claim("a", 0), release("a", 5)], "b", T0 + 10 * 60_000, ttl)).toEqual({ kind: "free" });
    expect(claimDecision([claim("a", 0), release("a", 5), claim("b", 6)], "a", T0 + 10 * 60_000, ttl).kind).toBe("taken");
  });
  it("别人的释放不影响认领", () => {
    expect(claimDecision([claim("a", 0), release("b", 1)], "b", T0, ttl).kind).toBe("taken");
  });
  it("过期的认领可以接手，并说明接了谁的", () => {
    const later = T0 + ttl + 60_000;
    expect(claimDecision([claim("a", 0)], "b", later, ttl)).toEqual({ kind: "free", expired: { by: "a", at: at(0) } });
    expect(claimDecision([claim("b", 0)], "b", later, ttl)).toEqual({ kind: "free" });
  });
  it("过期的认领之后的有效认领仍然算数", () => {
    const later = T0 + ttl + 60_000;
    const bodies = [claim("a", 0), claim("b", ttl / 60_000)];
    expect(liveClaim(bodies, later, ttl).live).toEqual({ by: "b", at: at(ttl / 60_000) });
  });
});

describe("claimTtlMs", () => {
  it("ticketS 加 30 分钟，没配按 3 小时", () => {
    expect(claimTtlMs(undefined)).toBe(3.5 * 3600_000);
    expect(claimTtlMs(3600)).toBe(1.5 * 3600_000);
  });
});
