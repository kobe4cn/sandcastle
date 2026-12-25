// verify 阶段的触发判定（ADR 0019）：浏览器验收搬进 verify 会话后，哪些议题算「页面议题」要起 verify，
// 以及 verify 不通过时怎么从 RESULT.md 里挑出失败项、评审 revise 改没改到页面（#775）。
import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { parseReviewed, reviewedComment } from "../src/resume-state.ts";
import { isPageTicket, revisePagesHit, verifyBlocksMerge, verifyFailures } from "../src/verify.ts";

describe("isPageTicket：implement 之后要不要起 verify 会话", () => {
  const pages = [/\.tsx$/, /\.css$/];

  it("项目开了浏览器验收、议题里有 Browser check：diff 没命中页面也算页面议题", () => {
    expect(isPageTicket({ hasBrowser: true, browserCheck: true, changed: ["src/db.ts"], pagePaths: pages })).toBe(true);
  });

  it("diff 命中 browser.pagePaths：议题里没写 Browser check 也算页面议题", () => {
    expect(isPageTicket({ hasBrowser: true, changed: ["src/app/page.tsx", "src/db.ts"], pagePaths: pages })).toBe(true);
  });

  it("diff 没命中页面、议题里也没写 Browser check：不起 verify", () => {
    expect(isPageTicket({ hasBrowser: true, changed: ["src/db.ts", "src/api.ts"], pagePaths: pages })).toBe(false);
  });

  it("diff 取不到（undefined）按页面议题处理（fail-closed）", () => {
    expect(isPageTicket({ hasBrowser: true, changed: undefined, pagePaths: pages })).toBe(true);
  });

  it("项目没开浏览器验收：即使议题里有 Browser check 或 diff 命中页面也不起 verify", () => {
    expect(isPageTicket({ hasBrowser: false, browserCheck: true, changed: ["src/app/page.tsx"], pagePaths: pages })).toBe(false);
  });

  it("diff 为空数组、没写 Browser check 时不算页面议题；browserCheck 显式为 false 同理", () => {
    expect(isPageTicket({ hasBrowser: true, browserCheck: false, changed: [], pagePaths: pages })).toBe(false);
  });
});

// 样例照 test/browser-gate.test.ts 的 result：图例行含 ❌ 和 ⚠，但不是列表 / 表格行。
const result = ["# 浏览器验收", "", "图例：✅ 通过 ❌ 没过 ⚠ 有疑问", "", "- ✅ 登录后看到客户列表（list.png）", "- ✅ 新建客户成功（new.png）"].join("\n");
const NOT_COMPLETED = "verify 没有完成验收（没有 RESULT.md / 没输出 VERIFIED）";

describe("verifyFailures：RESULT.md 里没通过的项", () => {
  it("列表行全 ✅、会话也完成了：返回空数组（通过）", () => {
    expect(verifyFailures(result, true)).toEqual([]);
  });

  it("列表行有 ❌：返回该行（trim 后）", () => {
    expect(verifyFailures(`${result}\n- ❌ 删除客户报错`, true)).toEqual(["- ❌ 删除客户报错"]);
  });

  it("表格行有 ⚠️（带 U+FE0F 的也算）", () => {
    expect(verifyFailures(`${result}\n| 导出 | ⚠️ 文件名乱码 |`, true)).toEqual(["| 导出 | ⚠️ 文件名乱码 |"]);
  });

  it("列表行写「未验」也算没通过", () => {
    expect(verifyFailures(`${result}\n- 未验 导出功能`, true)).toEqual(["- 未验 导出功能"]);
  });

  it("图例行里的 ❌ / ⚠ 不算（不是列表 / 表格行）", () => {
    // 图例行本身就含 ❌ 和 ⚠，全 ✅ 用例覆盖它；这里再确认普通文字行写「未验」也不算。
    expect(verifyFailures(`${result}\n本项目没接浏览器 e2e，未沉淀测试`, true)).toEqual([]);
  });

  it("RESULT.md 缺失：补一条「没有完成验收」", () => {
    expect(verifyFailures(undefined, true)).toEqual([NOT_COMPLETED]);
  });

  it("会话没输出 VERIFIED：即使 RESULT.md 全 ✅ 也补一条；两条失败一起出现时去重成一条", () => {
    expect(verifyFailures(result, false)).toEqual([NOT_COMPLETED]);
    expect(verifyFailures(undefined, false)).toEqual([NOT_COMPLETED]);
  });
});

describe("revisePagesHit：评审打回的 revise 改没改到页面", () => {
  const pages = [/\.tsx$/, /\.css$/];

  it("revise 的 diff 命中 browser.pagePaths：要重跑 verify", () => {
    expect(revisePagesHit(["src/app/page.tsx", "src/db.ts"], pages)).toBe(true);
  });

  it("没命中页面：不重跑", () => {
    expect(revisePagesHit(["src/db.ts", "src/api.ts"], pages)).toBe(false);
  });

  it("diff 取不到（undefined）按改到了处理（fail-closed）", () => {
    expect(revisePagesHit(undefined, pages)).toBe(true);
  });
});

describe("verifyBlocksMerge：verify 的最终结论要不要挡自动合并（land）", () => {
  // land 判页面议题的口径同 isPageTicket（议题里有 Browser check，或最终 diff 命中 pagePaths，取不到 diff 也算）。
  // The page-ticket test at land follows isPageTicket (a Browser check in the ticket, or the final diff hits pagePaths; an unreadable diff counts too).
  const pageTicket = (changed: string[] | undefined, browserCheck = true) =>
    isPageTicket({ hasBrowser: true, browserCheck, changed, pagePaths: [/\.tsx$/] });

  it("贯通（正常路径）：VERIFIED 缺失但 RESULT.md 全 ✅ → verifyPassed 存成 false → 挡自动合并", () => {
    // 与 main.ts 同一条链：verifyLoop 把「失败项为空」存成 Reviewed.verifyPassed，land 对页面议题调 verifyBlocksMerge。
    // The same chain as main.ts: verifyLoop stores "no failing rows" as Reviewed.verifyPassed, and land calls verifyBlocksMerge for page tickets.
    const failures = verifyFailures(result, false);
    expect(failures).toEqual([NOT_COMPLETED]);
    expect(verifyBlocksMerge(pageTicket(["src/db.ts"]), failures.length === 0)).toBe(true);
  });

  it("贯通（恢复路径）：老评审标记缺 verifyPassed 字段 → undefined，页面议题也挡（fail-closed）", () => {
    // 只写了 Browser check、diff 没命中 pagePaths 的议题 browserStale 不成立：不挡的话恢复路径会被自动合并（#775 复验 must-fix）。
    // browserStale doesn't hold for a ticket whose Browser check is in the body but whose diff misses pagePaths: without this block the resume path would auto-merge (#775 re-review must-fix).
    const state = parseReviewed([
      '<!-- sandcastle:reviewed@abc -->\n说明\n\n<!-- sandcastle:reviewed-data {"summary":"s","revisions":[],"browserTag":null,"browserVerdict":null} -->',
    ]);
    expect(state?.verifyPassed).toBeUndefined();
    expect(verifyBlocksMerge(pageTicket(["src/db.ts"]), state?.verifyPassed)).toBe(true);
  });

  it("最后一轮通过（新标记往返出的 true）不挡", () => {
    // 新标记把 verifyPassed 存进 reviewed-data（resume-state），恢复时 parseReviewed 读得回 true。
    // New markers store verifyPassed in reviewed-data (resume-state); parseReviewed reads it back as true on resume.
    const state = parseReviewed([reviewedComment("abc", { summary: "s", revisions: [], browserTag: undefined, browserVerdict: undefined, verifyPassed: true }, messages("zh"))]);
    expect(state?.verifyPassed).toBe(true);
    expect(verifyBlocksMerge(pageTicket(["src/db.ts"]), state?.verifyPassed)).toBe(false);
  });

  it("非页面议题不挡：verify 没跑过、verifyPassed 为 undefined", () => {
    expect(verifyBlocksMerge(pageTicket(["src/db.ts"], false), undefined)).toBe(false);
  });
});
