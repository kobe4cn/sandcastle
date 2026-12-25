// prepTried 的记录结构与跳过判定（#934）：记录同时存 prep 后正文里的 open blockers，
// blocker 全关后重新 prep，而不是被「议题没变化」静默跳过、控制器空转。
// The prepTried entry and its skip decision (#934): an entry also stores the open blockers found in the body
// after prep, so once they all close prep runs again instead of being silently skipped as "the ticket didn't
// change" while the controller idles.
import { afterEach, describe, expect, it } from "vitest";
import { prepAlreadyTried, prepTriedSkipLine, type PrepTriedEntry } from "../src/prep-tried.ts";
import { setTermLanguage, termLanguage } from "../src/term.ts";

describe("prepAlreadyTried（#934）", () => {
  it("记录里有 open blocker、本轮一个都不开了：blocker 已关，重新 prep（false）", () => {
    const entry: PrepTriedEntry = { updatedAt: "2026-12-23T00:00:00Z", openBlockers: [928] };
    expect(prepAlreadyTried(entry, entry.updatedAt, [])).toBe(false);
  });

  it("updatedAt 变了：议题被更新过，重新 prep（false）", () => {
    const entry: PrepTriedEntry = { updatedAt: "2026-12-23T00:00:00Z", openBlockers: [] };
    expect(prepAlreadyTried(entry, "2026-12-23T06:00:00Z", [])).toBe(false);
  });

  it("没有记录：从没 prep 过，prep（false）", () => {
    expect(prepAlreadyTried(undefined, "2026-12-23T00:00:00Z", [])).toBe(false);
  });

  it("记录和本轮都没有 open blocker、updatedAt 相同：议题没变化，跳过（true）", () => {
    const entry: PrepTriedEntry = { updatedAt: "2026-12-23T00:00:00Z", openBlockers: [] };
    expect(prepAlreadyTried(entry, entry.updatedAt, [])).toBe(true);
  });

  it("记录和本轮都有 open blocker：还在等 blocker，跳过（true）", () => {
    const entry: PrepTriedEntry = { updatedAt: "2026-12-23T00:00:00Z", openBlockers: [928] };
    expect(prepAlreadyTried(entry, entry.updatedAt, [928])).toBe(true);
  });
});

describe("prepTriedSkipLine（#934）", () => {
  const original = termLanguage();
  afterEach(() => setTermLanguage(original, {}));

  it("中文：说明已 prep 过、议题没更新，写明更新议题可重新触发", () => {
    setTermLanguage("zh", {});
    expect(prepTriedSkipLine(929)).toBe("  跳过 prep #929：本次运行已 prep 过、议题没有更新；更新议题可重新触发");
  });

  it("英文：不出现中文文案", () => {
    setTermLanguage("en", {});
    const line = prepTriedSkipLine(929);
    expect(line).toBe("  Skipping prep #929: already prepped in this run and the ticket hasn't changed; update the ticket to retry");
    expect(line).not.toContain("跳过");
  });
});
