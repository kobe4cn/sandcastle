// verify 阶段的触发判定（ADR 0019）：浏览器验收搬进 verify 会话后，哪些票算「页面票」要起 verify。
import { describe, expect, it } from "vitest";
import { isPageTicket } from "../src/verify.ts";

describe("isPageTicket：implement 之后要不要起 verify 会话", () => {
  const pages = [/\.tsx$/, /\.css$/];

  it("项目开了浏览器验收、票里有 Browser check：diff 没命中页面也算页面票", () => {
    expect(isPageTicket({ hasBrowser: true, browserCheck: true, changed: ["src/db.ts"], pagePaths: pages })).toBe(true);
  });

  it("diff 命中 browser.pagePaths：票里没写 Browser check 也算页面票", () => {
    expect(isPageTicket({ hasBrowser: true, changed: ["src/app/page.tsx", "src/db.ts"], pagePaths: pages })).toBe(true);
  });

  it("diff 没命中页面、票里也没写 Browser check：不起 verify", () => {
    expect(isPageTicket({ hasBrowser: true, changed: ["src/db.ts", "src/api.ts"], pagePaths: pages })).toBe(false);
  });

  it("diff 取不到（undefined）按页面票处理（fail-closed）", () => {
    expect(isPageTicket({ hasBrowser: true, changed: undefined, pagePaths: pages })).toBe(true);
  });

  it("项目没开浏览器验收：即使票里有 Browser check 或 diff 命中页面也不起 verify", () => {
    expect(isPageTicket({ hasBrowser: false, browserCheck: true, changed: ["src/app/page.tsx"], pagePaths: pages })).toBe(false);
  });

  it("diff 为空数组、没写 Browser check 时不算页面票；browserCheck 显式为 false 同理", () => {
    expect(isPageTicket({ hasBrowser: true, browserCheck: false, changed: [], pagePaths: pages })).toBe(false);
  });
});
