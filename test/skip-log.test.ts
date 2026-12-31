// skip-log（#1393）：带 picked 标签、在范围内的议题被调度静默排除时的跳过原因去重，以及 heldUntrusted 的核对；
// 另按源码核对 main.ts 的接线（main.ts 有顶层副作用，不能直接 import）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { entersPrep, heldByLabel, pruneHeld, pruneSkips, skipOnce } from "../src/skip-log.ts";

const L = { prOpen: "sandcastle:pr-open", needsTriage: "needs-triage", stuck: "sandcastle:stuck" };
const HAN = /\p{Script=Han}/u;

describe("skipOnce：同一张票同一原因只返回一次 true", () => {
  it("第一次出现返回 true 并记下；原因没变返回 false；原因变了再返回 true 并换成新原因", () => {
    const seen = new Map<number, string>();
    expect(skipOnce(seen, 1387, "带 needs-triage")).toBe(true);
    expect(seen.get(1387)).toBe("带 needs-triage");
    expect(skipOnce(seen, 1387, "带 needs-triage")).toBe(false);
    expect(skipOnce(seen, 1387, "带 needs-triage")).toBe(false);
    expect(seen.size).toBe(1);
    expect(skipOnce(seen, 1387, "带 stuck")).toBe(true);
    expect(seen.get(1387)).toBe("带 stuck");
    expect(skipOnce(seen, 1387, "带 stuck")).toBe(false);
  });

  it("不同议题各记各的；原因变回去也算变了", () => {
    const seen = new Map<number, string>();
    expect(skipOnce(seen, 1, "a")).toBe(true);
    expect(skipOnce(seen, 2, "a")).toBe(true);
    expect(skipOnce(seen, 1, "a")).toBe(false);
    expect(skipOnce(seen, 1, "b")).toBe(true);
    expect(skipOnce(seen, 1, "a")).toBe(true);
  });
});

describe("pruneSkips：这一轮没出现的票从去重表里删掉", () => {
  it("删掉的票再出现时重新返回 true；还在的票原因没变仍是 false", () => {
    const seen = new Map<number, string>();
    skipOnce(seen, 7, "带 stuck");
    skipOnce(seen, 8, "本地已取消");
    pruneSkips(seen, new Set([7, 9]));
    expect([...seen.keys()]).toEqual([7]);
    expect(skipOnce(seen, 7, "带 stuck")).toBe(false);
    expect(skipOnce(seen, 8, "本地已取消")).toBe(true);
  });

  it("这一轮一张都没有时全删；空表、空集合都不抛", () => {
    const seen = new Map<number, string>();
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

describe("pruneHeld：本进程挡下过的票，改好了或不在列表里了才从 heldUntrusted 删掉", () => {
  const row = (number: number, labels: string[]) => ({ number, labels });

  it("列表里还带着 needs-triage 的留着（下一轮继续丢 ETag 缓存）", () => {
    const held = new Set([1387]);
    pruneHeld(held, [row(1387, ["Sandcastle", L.needsTriage])], L.needsTriage);
    expect([...held]).toEqual([1387]);
  });

  it("已经不带 needs-triage 的删掉", () => {
    const held = new Set([1387, 1390]);
    pruneHeld(held, [row(1387, ["Sandcastle", "sandcastle:trusted"]), row(1390, ["Sandcastle", L.needsTriage])], L.needsTriage);
    expect([...held]).toEqual([1390]);
  });

  it("不在列表里的（关了、去掉 picked）删掉；列表为空全删", () => {
    const held = new Set([1387, 1390]);
    pruneHeld(held, [row(1390, ["Sandcastle", L.needsTriage])], L.needsTriage);
    expect([...held]).toEqual([1390]);
    pruneHeld(held, [], L.needsTriage);
    expect(held.size).toBe(0);
  });

  it("不改入参列表；held 为空时不抛", () => {
    const picked = [row(1387, ["Sandcastle", L.needsTriage])];
    const held = new Set<number>();
    pruneHeld(held, picked, L.needsTriage);
    expect(held.size).toBe(0);
    expect(picked).toEqual([row(1387, ["Sandcastle", L.needsTriage])]);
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

  it("每轮调度开头：heldUntrusted 非空才丢 forge 的 ETag 缓存，紧跟在列议题缓存清空之后；全文件只调这一处（验收标准 1）", () => {
    const body = fn("async function schedule(): Promise<ScheduleResult> {");
    const clearAt = body.indexOf("issueListCache.clear();");
    const forgetAt = body.indexOf("forge.forgetListEtags?.();");
    expect(clearAt).toBeGreaterThan(0);
    expect(forgetAt).toBeGreaterThan(clearAt);
    // 两条语句之间只隔着注释，不夹别的动作。 / Nothing but comments may sit between the two statements.
    const between = body.slice(clearAt, forgetAt).split("\n").filter((line) => !/^\s*(\/\/|\*)/.test(line) && line.trim() !== "");
    expect(between[between.length - 1]).toContain("if (heldUntrusted.size > 0)");
    // 全文件只调这一处（不是每轮无条件调：#872 的 304 省 core 额度平时照旧）。 / The only call site in the file (never unconditional per pass: #872's 304 quota saving stays).
    expect(src.split("forge.forgetListEtags").length - 1).toBe(1);
  });

  it("holdUntrusted：打 needs-triage 成功后记进 heldUntrusted；安静模式不再直接 return，经去重打一行原因（验收标准 2）", () => {
    const body = fn("function holdUntrusted(issue: ListedIssue, quiet = false): boolean {");
    const labelledAt = body.indexOf("forge.addLabel(id, LABEL.needsTriage)");
    expect(labelledAt).toBeGreaterThan(0);
    expect(body).toContain("heldUntrusted.add(issue.number);");
    expect(body.indexOf("heldUntrusted.add(issue.number);")).toBeGreaterThan(labelledAt);
    const quietAt = body.indexOf("if (quiet) {");
    expect(quietAt).toBeGreaterThan(0);
    const quietBlock = body.slice(quietAt, body.indexOf("return true;", quietAt));
    expect(quietBlock).toContain("skipLog(issue.number, M.skipUntrustedPlan(issue.number, LABEL.trusted));");
    // 打标签失败的那一支提前 return true，不许记进 heldUntrusted（标签没打上，下一轮重打时再记）。
    const failedAt = body.indexOf("if (!labelled.ok) {");
    expect(failedAt).toBeGreaterThan(quietAt);
    expect(failedAt).toBeLessThan(body.indexOf("heldUntrusted.add(issue.number);"));
  });

  it("toPrep：同一份 picked 列表上核对 heldUntrusted、清去重表，范围内带 needs-triage / stuck 的票经去重打一行原因（验收标准 2）", () => {
    const note = fn("function noteLabelHolds(picked: ListedIssue[]): void {");
    expect(note).toContain("pruneHeld(heldUntrusted, picked, LABEL.needsTriage);");
    expect(note).toContain("pruneSkips(skipSeen, ");
    expect(note).toContain("heldByLabel(issue.labels, LABEL)");
    expect(note).toContain("allowed(issue.number)");
    expect(note).toContain("M.skipNeedsTriage(issue.number, LABEL.needsTriage)");
    expect(note).toContain("M.skipStuck(issue.number, LABEL.stuck)");
    // 调度里 toPrep 和它共用同一份列表（同一组 include 标签，一轮只查一次 forge）。 / toPrep and it share one listing (one forge query per include set per pass).
    const schedule = fn("async function schedule(): Promise<ScheduleResult> {");
    expect(schedule).toContain("const picked = prepBase.ok ? listIssues([LABEL.picked]) : [];");
    // 只在真查了列表的轮次核对：prep 暂停的轮次 picked 是空数组，拿它核对等于把 heldUntrusted 清空。 / Only passes that really listed recheck: in a prep-paused pass picked is empty, and rechecking against it would wipe heldUntrusted.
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
});
