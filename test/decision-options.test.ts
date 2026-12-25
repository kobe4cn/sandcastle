// 卡住选项的固定格式与解析（#1003，ADR 0020）：parseDecisionOptions 只认 `- A：标题 —— 一句说明` 的连续小节、
// 任一行不合规整体返回空数组（控制台退回文本框），decisionCommentBody 出「决定：X（经控制台）」评论正文。
// Fixed format and parsing for a stuck agent's options (#1003, ADR 0020): parseDecisionOptions only accepts a
// contiguous `## 选项` section of `- A：title —— note` lines and returns [] as a whole when any line is malformed
// (the console falls back to a textbox); decisionCommentBody builds the "Decision: X (via console)" comment body.

import { describe, expect, it } from "vitest";
import { decisionCommentBody, parseDecisionOptions } from "../src/decision-options.ts";
import { messages } from "../src/i18n.ts";

describe("parseDecisionOptions", () => {
  it("解析正常格式：每个选项带标题和说明", () => {
    expect(
      parseDecisionOptions("要决定什么：怎么修\n\n## 选项\n- A：方案一 —— 改动小（推荐）\n- B：方案二 —— 更彻底"),
    ).toEqual([
      { key: "A", title: "方案一", note: "改动小（推荐）" },
      { key: "B", title: "方案二", note: "更彻底" },
    ]);
  });

  it("标题与说明之间的分隔认 —— / — / --，冒号认全角 / 半角，空格可省", () => {
    expect(parseDecisionOptions("## 选项\n- A：全角 —— d")).toEqual([{ key: "A", title: "全角", note: "d" }]);
    expect(parseDecisionOptions("## 选项\n- A: half -- d")).toEqual([{ key: "A", title: "half", note: "d" }]);
    expect(parseDecisionOptions("## 选项\n- A：单破折号 — d")).toEqual([{ key: "A", title: "单破折号", note: "d" }]);
    expect(parseDecisionOptions("## 选项\n- A：无空格——d")).toEqual([{ key: "A", title: "无空格", note: "d" }]);
  });

  it("说明可缺：没有分隔符时 note 为空串", () => {
    expect(parseDecisionOptions("## 选项\n- A：只有标题")).toEqual([{ key: "A", title: "只有标题", note: "" }]);
    expect(parseDecisionOptions("## 选项\n- A：标题 ——")).toEqual([{ key: "A", title: "标题", note: "" }]);
  });

  it("多个 `## 选项` 只取最后一个（小节内字母仍从 A 起）", () => {
    expect(
      parseDecisionOptions("## 选项\n- A：旧 —— x\n\n## 选项\n- A：新 —— y"),
    ).toEqual([{ key: "A", title: "新", note: "y" }]);
  });

  it("也认 `## Options` 英文标题", () => {
    expect(parseDecisionOptions("## Options\n- A：标题 —— 说明")).toEqual([
      { key: "A", title: "标题", note: "说明" },
    ]);
  });

  it("选项段后跟别的标题：只取标题之前的选项行", () => {
    expect(parseDecisionOptions("## 选项\n- A：x —— y\n## 其他\n- B：y —— z")).toEqual([
      { key: "A", title: "x", note: "y" },
    ]);
  });

  it("小节标题后的空行不算夹杂：正常 markdown 排版能解析", () => {
    expect(parseDecisionOptions("## 选项\n\n- A：x —— y\n- B：z —— w")).toEqual([
      { key: "A", title: "x", note: "y" },
      { key: "B", title: "z", note: "w" },
    ]);
  });

  it("正文末尾的空行不算夹杂", () => {
    expect(parseDecisionOptions("## 选项\n- A：x —— y\n\n\n")).toEqual([{ key: "A", title: "x", note: "y" }]);
  });

  it("选项之间夹杂空行：整体不合规返回空数组", () => {
    expect(parseDecisionOptions("## 选项\n- A：x —— y\n\n- B：z —— w")).toEqual([]);
  });

  it("没有 `## 选项` 小节返回空数组", () => {
    expect(parseDecisionOptions("就是一段普通评论，没有选项小节")).toEqual([]);
  });

  it("空串返回空数组", () => {
    expect(parseDecisionOptions("")).toEqual([]);
  });

  it("字母跳号返回空数组", () => {
    expect(parseDecisionOptions("## 选项\n- A：x —— y\n- C：z —— w")).toEqual([]);
  });

  it("字母重复返回空数组", () => {
    expect(parseDecisionOptions("## 选项\n- A：x —— y\n- A：z —— w")).toEqual([]);
  });

  it("不从 A 起返回空数组", () => {
    expect(parseDecisionOptions("## 选项\n- B：x —— y")).toEqual([]);
  });

  it("超过 9 项（J 起）不合规返回空数组", () => {
    const nine = Array.from({ length: 9 }, (_, i) => `- ${String.fromCharCode(65 + i)}：o${i} —— d${i}`).join("\n");
    expect(parseDecisionOptions(`## 选项\n${nine}\n- J：多出来的 —— no`)).toEqual([]);
  });

  it("超长行（超过行上限）返回空数组", () => {
    expect(parseDecisionOptions(`## 选项\n- A：${"标".repeat(1100)} —— 说明`)).toEqual([]);
  });

  it("标题或说明超 200 字：行合规，字段各截 200 字", () => {
    const [opt] = parseDecisionOptions(`## 选项\n- A：${"标".repeat(300)} —— ${"说".repeat(300)}`);
    expect(opt).toBeDefined();
    expect(opt?.title).toBe("标".repeat(200));
    expect(opt?.note).toBe("说".repeat(200));
  });

  it("非常长的正文：截到 20000 字符，选项小节被截掉返回空数组", () => {
    const body = `${"前".repeat(20050)}\n## 选项\n- A：x —— y`;
    expect(parseDecisionOptions(body)).toEqual([]);
  });

  it("非常长的正文：小节在截断范围内照常解析", () => {
    const body = `${"前".repeat(19000)}\n## 选项\n- A：x —— y`;
    expect(parseDecisionOptions(body)).toEqual([{ key: "A", title: "x", note: "y" }]);
  });

  it("不以 `- ` 开头的行、缺标题的行都不合规返回空数组", () => {
    expect(parseDecisionOptions("## 选项\n* A：x —— y")).toEqual([]);
    expect(parseDecisionOptions("## 选项\n- A：")).toEqual([]);
    expect(parseDecisionOptions("## 选项\n- AB：x —— y")).toEqual([]);
  });

  it("选项块结束后接正文（无标题）也不合规返回空数组", () => {
    expect(parseDecisionOptions("## 选项\n- A：x —— y\n\n请尽快拍板")).toEqual([]);
  });

  it("小节里一行选项都没有返回空数组", () => {
    expect(parseDecisionOptions("## 选项\n\n## 其他")).toEqual([]);
  });
});

describe("decisionCommentBody", () => {
  it("选选项时生成「决定：<字母>（经控制台）」", () => {
    expect(decisionCommentBody({ key: "B" })).toBe("决定：B（经控制台）");
  });

  it("自由文本时生成「决定：<文字>（经控制台）」", () => {
    expect(decisionCommentBody({ text: "先合并 #5 再说" })).toBe("决定：先合并 #5 再说（经控制台）");
  });

  it("文本两端空白裁掉、超 2000 字截断，字母也裁空白", () => {
    expect(decisionCommentBody({ key: " C " })).toBe("决定：C（经控制台）");
    const body = decisionCommentBody({ text: ` ${"字".repeat(2500)} ` });
    expect(body.startsWith("决定：")).toBe(true);
    expect(body.endsWith("（经控制台）")).toBe(true);
    expect(body.length).toBe(3 + 2000 + 6);
  });

  it("英文文案按传入的 messages（en）生成", () => {
    expect(decisionCommentBody({ key: "B" }, messages("en"))).toBe("Decision: B (via console)");
    expect(decisionCommentBody({ text: "merge #5 first" }, messages("en"))).toBe(
      "Decision: merge #5 first (via console)",
    );
  });
});
