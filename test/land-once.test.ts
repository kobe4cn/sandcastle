// 落地重跑时的评论去重（#868 验收打回第 3 条）。 / Comment dedup when landing reruns (#868 review item 3).
import { describe, expect, it } from "vitest";
import { landOnceMark, landPosted, postLandOnce } from "../src/land-once.ts";
import { untilForgeQuota } from "../src/schedule-quota.ts";

const limit = () => new Error("GraphQL: API rate limit already exceeded for user ID 1.");

describe("落地重跑时评论按标记去重（#868）", () => {
  it("连续两轮撞限流（同一进程）：评论只发一次", async () => {
    const posted: string[] = [];
    const done = new Set<string>();
    let rounds = 0;
    const result = await untilForgeQuota("落地 #1", async () => {
      rounds += 1;
      // 读 PR 评论失败（viewPr 吞错返回 null）：只靠进程内集合。 / Reading the PR's comments fails: only the in-process set counts.
      postLandOnce({ bodies: undefined, done, post: (b) => (posted.push(b), true) }, "decisions", "d1", "代拍板");
      if (rounds <= 2) throw limit(); // 后面的 GraphQL 调用撞限流 / a later GraphQL call hits the rate limit
      return "merged";
    }, { sleep: async () => {}, baseMs: 1 });
    expect(result).toBe("merged");
    expect(rounds).toBe(3);
    expect(posted).toEqual([`代拍板\n\n${landOnceMark("decisions", "d1")}`]);
  });

  it("换了进程（集合是空的）：PR 上宿主机写的评论带着标记就不再发", async () => {
    const pr: string[] = []; // 假 forge 上 PR 的评论 / the fake forge's PR comments
    let rounds = 0;
    await untilForgeQuota("落地 #1", async () => {
      rounds += 1;
      const done = new Set<string>(); // 每轮新集合，模拟重启 / a fresh set each round, as after a restart
      for (const kind of ["decisions", "noTicketCheck", "flaky"] as const)
        postLandOnce({ bodies: [...pr], done, post: (b) => (pr.push(b), true) }, kind, "d1", `${kind} 正文`);
      if (rounds <= 2) throw limit();
    }, { sleep: async () => {}, baseMs: 1 });
    expect(rounds).toBe(3);
    expect(pr).toHaveLength(3);
  });

  it("发送失败不记，下一轮再试；交付号不同照常再发；标记没在评论里就不算发过", () => {
    const done = new Set<string>();
    const sent: string[] = [];
    expect(postLandOnce({ bodies: [], done, post: () => false }, "flaky", "d1", "x")).toBe(false);
    expect(done.size).toBe(0);
    expect(postLandOnce({ bodies: [], done, post: (b) => (sent.push(b), true) }, "flaky", "d1", "x")).toBe(true);
    expect(postLandOnce({ bodies: [], done, post: (b) => (sent.push(b), true) }, "flaky", "d1", "x")).toBe(false);
    expect(postLandOnce({ bodies: [], done, post: (b) => (sent.push(b), true) }, "flaky", "d2", "x")).toBe(true);
    expect(sent).toHaveLength(2);
    expect(landPosted(["别的评论", landOnceMark("decisions", "d1")], new Set(), "noTicketCheck", "d1")).toBe(false);
    expect(landPosted(undefined, new Set(), "decisions", undefined)).toBe(false);
    expect(landOnceMark("decisions", undefined)).toBe("<!-- sandcastle:land-once decisions - -->");
  });
});
