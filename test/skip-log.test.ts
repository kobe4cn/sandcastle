// skip-log（#1393）：带 picked 标签、在范围内的议题被调度排除时的跳过原因去重（去重键是「议题号 + 原因」）；
// 另按源码核对 main.ts 的接线（main.ts 有顶层副作用，不能直接 import）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { entersPrep, heldByLabel, pruneSkips, skipOnce } from "../src/skip-log.ts";

const L = { prOpen: "sandcastle:pr-open", needsTriage: "needs-triage", stuck: "sandcastle:stuck" };
const HAN = /\p{Script=Han}/u;

describe("skipOnce：同一张票同一个原因只放行一次", () => {
  it("第一次出现返回 true 并记下；原因没变返回 false；换了原因再返回 true，两个原因都记着", () => {
    const seen = new Map<number, Set<string>>();
    expect(skipOnce(seen, 1387, "带 needs-triage")).toBe(true);
    expect(seen.get(1387)).toEqual(new Set(["带 needs-triage"]));
    expect(skipOnce(seen, 1387, "带 needs-triage")).toBe(false);
    expect(skipOnce(seen, 1387, "带 needs-triage")).toBe(false);
    expect(seen.size).toBe(1);
    expect(skipOnce(seen, 1387, "带 stuck")).toBe(true);
    expect(seen.get(1387)).toEqual(new Set(["带 needs-triage", "带 stuck"]));
    expect(skipOnce(seen, 1387, "带 stuck")).toBe(false);
  });

  it("原因来回切换不重复：切回已经打过的原因返回 false；不同议题各记各的", () => {
    const seen = new Map<number, Set<string>>();
    expect(skipOnce(seen, 1, "a")).toBe(true);
    expect(skipOnce(seen, 2, "a")).toBe(true);
    expect(skipOnce(seen, 1, "a")).toBe(false);
    expect(skipOnce(seen, 1, "b")).toBe(true);
    // 去重键带上原因：a 已经打过，切回去不再放行；b 也打过，同样不再放行。
    // The key carries the reason: a already printed and switching back doesn't go through again; b printed too.
    expect(skipOnce(seen, 1, "a")).toBe(false);
    expect(skipOnce(seen, 1, "b")).toBe(false);
    expect(skipOnce(seen, 2, "b")).toBe(true);
  });
});

describe("pruneSkips：这一轮没出现的票从去重表里删掉", () => {
  it("删掉的票再出现时重新返回 true；还在的票原因没变仍是 false", () => {
    const seen = new Map<number, Set<string>>();
    skipOnce(seen, 7, "带 stuck");
    skipOnce(seen, 8, "本地已取消");
    pruneSkips(seen, new Set([7, 9]));
    expect([...seen.keys()]).toEqual([7]);
    expect(skipOnce(seen, 7, "带 stuck")).toBe(false);
    expect(skipOnce(seen, 8, "本地已取消")).toBe(true);
  });

  it("这一轮一张都没有时全删；空表、空集合都不抛", () => {
    const seen = new Map<number, Set<string>>();
    skipOnce(seen, 7, "带 stuck");
    pruneSkips(seen, new Set());
    expect(seen.size).toBe(0);
    pruneSkips(new Map(), new Set([1]));
    pruneSkips(seen, new Set([1]));
    expect(seen.size).toBe(0);
  });
});

describe("heldByLabel：按标签进不了 prep 也进不了 plan 的 picked 议题，卡在哪个标签上", () => {
  it("带 needs-triage 是 needsTriage；同时带 stuck 时 needs-triage 优先（先解决信任）", () => {
    expect(heldByLabel(["Sandcastle", L.needsTriage], L)).toBe("needsTriage");
    expect(heldByLabel(["Sandcastle", L.stuck, L.needsTriage], L)).toBe("needsTriage");
  });

  it("只带 stuck 是 stuck", () => {
    expect(heldByLabel(["Sandcastle", "sandcastle:prepped", L.stuck], L)).toBe("stuck");
  });

  it("带 pr-open 的票在等人审、不算被挡；两个标签都不带、或者标签为空都是 undefined", () => {
    expect(heldByLabel(["Sandcastle", L.prOpen, L.stuck, L.needsTriage], L)).toBeUndefined();
    expect(heldByLabel(["Sandcastle", "sandcastle:prepped"], L)).toBeUndefined();
    expect(heldByLabel([], L)).toBeUndefined();
  });
});

describe("entersPrep：toPrep 的标签过滤和改之前一样，带 prepped / pr-open / stuck / needs-triage 的票都不进", () => {
  const P = { ...L, prepped: "sandcastle:prepped" };
  it("只带 picked 的票进 toPrep", () => {
    expect(entersPrep(["Sandcastle"], P)).toBe(true);
    expect(entersPrep(["Sandcastle", "sandcastle:trusted"], P)).toBe(true);
  });

  it("只带 pr-open（没带 prepped，比如 prep 写坏正文后恢复时去掉了 prepped）的票不进 toPrep：PR 还开着不重跑 prep", () => {
    expect(entersPrep(["Sandcastle", P.prOpen], P)).toBe(false);
  });

  it("带 pr-open 和 stuck、带 pr-open 和 needs-triage 的票都不进 toPrep", () => {
    expect(entersPrep(["Sandcastle", P.prOpen, P.stuck], P)).toBe(false);
    expect(entersPrep(["Sandcastle", P.prOpen, P.needsTriage], P)).toBe(false);
  });

  it("带 prepped、stuck、needs-triage 中任一个的票都不进 toPrep", () => {
    expect(entersPrep(["Sandcastle", P.prepped], P)).toBe(false);
    expect(entersPrep(["Sandcastle", P.stuck], P)).toBe(false);
    expect(entersPrep(["Sandcastle", P.needsTriage], P)).toBe(false);
  });
});

describe("跳过原因的文案（验收标准 2：中英文都有）", () => {
  /** 文案以「  ⏭ 跳过 / Skipping #n：」开头，并把标签名原样写出来。 / The line starts with "  ⏭ Skipping #n:" and names the label verbatim. */
  const startsWith = (line: string, head: string, label?: string): void => {
    expect(line.startsWith(head)).toBe(true);
    if (label !== undefined) expect(line.includes("`" + label + "`")).toBe(true);
  };

  it("中文：都以「  ⏭ 跳过 #n：」开头，写明标签名", () => {
    const zh = messages("zh");
    startsWith(zh.skipNeedsTriage(1387, L.needsTriage), "  ⏭ 跳过 #1387：", L.needsTriage);
    startsWith(zh.skipStuck(1387, L.stuck), "  ⏭ 跳过 #1387：", L.stuck);
    startsWith(zh.skipUntrustedPlan(1387, "sandcastle:trusted"), "  ⏭ 跳过 #1387：", "sandcastle:trusted");
    startsWith(zh.skipCancelled(1387), "  ⏭ 跳过 #1387：");
  });

  it("英文：都以「  ⏭ Skipping #n:」开头、不含中文，写明标签名", () => {
    const en = messages("en");
    startsWith(en.skipNeedsTriage(1387, L.needsTriage), "  ⏭ Skipping #1387:", L.needsTriage);
    startsWith(en.skipStuck(1387, L.stuck), "  ⏭ Skipping #1387:", L.stuck);
    startsWith(en.skipUntrustedPlan(1387, "sandcastle:trusted"), "  ⏭ Skipping #1387:", "sandcastle:trusted");
    startsWith(en.skipCancelled(1387), "  ⏭ Skipping #1387:");
    for (const line of [en.skipNeedsTriage(1387, L.needsTriage), en.skipStuck(1387, L.stuck), en.skipUntrustedPlan(1387, "sandcastle:trusted"), en.skipCancelled(1387)]) {
      expect(line).not.toMatch(HAN);
    }
  });
});

describe("main.ts 接线", () => {
  const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  /** 取一个顶层函数的源码：从签名那一行到列 0 的右花括号（函数体里的花括号都缩进）。 / One top-level function's source: from its signature line to the column-0 closing brace (braces in the body are indented). */
  const fn = (signature: string): string => {
    const start = src.indexOf(signature);
    if (start < 0) throw new Error(`main.ts 里找不到 ${signature} / not found in main.ts`);
    const end = src.indexOf("\n}\n", start);
    return src.slice(start, end);
  };

  it("holdUntrusted：安静模式不再直接 return，经去重打一行原因（验收标准 2）", () => {
    const body = fn("function holdUntrusted(issue: ListedIssue, quiet = false): boolean {");
    const quietAt = body.indexOf("if (quiet) {");
    expect(quietAt).toBeGreaterThan(0);
    const quietBlock = body.slice(quietAt, body.indexOf("return true;", quietAt));
    expect(quietBlock).toContain("skipLog(issue.number, M.skipUntrustedPlan(issue.number, LABEL.trusted));");
  });

  it("toPrep：同一份 picked 列表上清去重表，范围内带 needs-triage / stuck 的票经去重打一行原因（验收标准 2）", () => {
    const note = fn("function noteLabelHolds(picked: ListedIssue[]): void {");
    expect(note).toContain("pruneSkips(skipSeen, ");
    expect(note).toContain("heldByLabel(issue.labels, LABEL)");
    expect(note).toContain("allowed(issue.number)");
    expect(note).toContain("M.skipNeedsTriage(issue.number, LABEL.needsTriage)");
    expect(note).toContain("M.skipStuck(issue.number, LABEL.stuck)");
    // 调度里 toPrep 和它共用同一份列表（同一组 include 标签，一轮只查一次 forge）。 / toPrep and it share one listing (one forge query per include set per pass).
    const schedule = fn("async function schedule(): Promise<ScheduleResult> {");
    expect(schedule).toContain("const picked = prepBase.ok ? listIssues([LABEL.picked]) : [];");
    // 只在真查了列表的轮次打：prep 暂停的轮次 picked 是空数组，拿它清去重表会让每张被挡的票下一轮重打一遍。
    // Only passes that really listed report: in a prep-paused pass picked is empty, and pruning with it would make every held ticket print again next pass.
    expect(schedule).toContain("if (prepBase.ok) noteLabelHolds(picked);");
    // toPrep 的标签过滤走 entersPrep（四个标签都排除，含 pr-open）；heldByLabel 只给 noteLabelHolds 决定打哪一行日志。
    // toPrep's label filter goes through entersPrep (all four labels excluded, pr-open included); heldByLabel only picks noteLabelHolds's log line.
    expect(schedule).toContain(".filter((issue) => entersPrep(issue.labels, LABEL))");
    expect(schedule).not.toContain("heldByLabel(");
  });

  it("plan：本地已取消经去重打一行原因；不可信在安静模式由 holdUntrusted 打、满员照旧不打（验收标准 2）", () => {
    const plan = fn("function plan(running: ReadonlySet<string>, slots: number, quiet = false): Issue[] {");
    const cancelledAt = plan.indexOf('case "cancelledLocally":');
    expect(cancelledAt).toBeGreaterThan(0);
    const block = plan.slice(cancelledAt, plan.indexOf("break;", cancelledAt));
    expect(block).toContain("skipLog(v.issue.number, M.skipCancelled(v.issue.number));");
    expect(plan).not.toMatch(/case "noSlot":[\s\S]{0,200}skipLog\(/);
  });

  it("范围收窄（PR #1395 上人的决定）：调度不再丢 forge 的 ETag 条件请求缓存，#872 的 304 省额度照旧——main.ts 里没有 forgetListEtags / heldUntrusted", () => {
    expect(src).not.toContain("forgetListEtags");
    expect(src).not.toContain("heldUntrusted");
  });
});
