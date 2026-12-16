// 交接（#770、#777、#804，GLOSSARY「交接」）：实现会话做不完时留在 issue 上的四节结构化评论。
// parseHandoff 只认「标记（head 是 40 位小写十六进制，多个标记 head 必须全同）+ 四节标题齐全且各有
// 非空内容（``` 围栏里的行不参与判节）」的评论，缺节、无标记、坏 head、head 不一致、空节、标题只在
// 围栏里都返回 undefined（fail-closed，退回老办法自己读）；latestHandoff 从后往前取第一条有效的；
// clampHandoff 按码点截断（不劈开 emoji）、不超过 max 原样返回、不追加后缀。
import { describe, expect, it } from "vitest";
import { clampHandoff, latestHandoff, parseHandoff } from "../src/handoff.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const marker = (head: string) => `<!-- sandcastle:handoff head=${head} -->`;

/** 一条内容齐全的交接评论：首行是模型档案行，标记在其后，四节都在。 / A complete handoff comment: profile line first, marker after it, all four sections present. */
const handoff = (head = HEAD) =>
  [
    "模型档案：glm",
    marker(head),
    "### 已改",
    "- `src/handoff.ts`：parseHandoff、latestHandoff",
    "### 验收标准",
    "- 🟡 新模块 src/handoff.ts：还差 clampHandoff",
    "### 下一步",
    "1. `src/handoff.ts:20` 写 clampHandoff",
    "### 坑",
    "- 无",
  ].join("\n");

describe("parseHandoff", () => {
  it("标记加四节齐全的评论有效：head 取自标记，text 是整条正文（首行是档案行也算）", () => {
    const body = handoff();
    expect(parseHandoff(body)).toEqual({ head: HEAD, text: body });
  });

  it("缺任何一节都无效", () => {
    for (const section of ["### 已改", "### 验收标准", "### 下一步", "### 坑"]) {
      const body = handoff()
        .split("\n")
        .filter((line) => line !== section)
        .join("\n");
      expect(parseHandoff(body), section).toBeUndefined();
    }
  });

  it("没有标记的评论无效：空串、普通评论、只有四节没有标记", () => {
    expect(parseHandoff("")).toBeUndefined();
    expect(parseHandoff("普通进度评论\n### 已改\n### 验收标准\n### 下一步\n### 坑")).toBeUndefined();
  });

  it("head 不是 40 位小写十六进制无效：大写、短 sha、长 sha、非十六进制、全角冒号的近形标记", () => {
    const upper = HEAD.replace(/^0123/, "ABC");
    for (const bad of [upper, HEAD.slice(1), HEAD + "0", "abc", `zz${HEAD.slice(2)}`]) {
      expect(parseHandoff(handoff(bad)), bad).toBeUndefined();
    }
    // 近形字符：全角冒号不是半角，标记不匹配（\s 只兜空白，不兜标点）
    expect(parseHandoff(handoff().replace("sandcastle:handoff", "sandcastle：handoff"))).toBeUndefined();
  });

  it("正文里非行首出现的「### 坑」不算一节：行中引用、标题后带字都不行", () => {
    const quoted = handoff()
      .split("\n")
      .filter((line) => line !== "### 坑" && line !== "- 无")
      .concat(["剩下三节都在，`### 坑` 只在行中被引用"])
      .join("\n");
    expect(parseHandoff(quoted)).toBeUndefined();
    // 行首但同一行后面还有字：不是整行的节标题
    expect(parseHandoff(handoff().replace("### 坑\n- 无", "### 坑（引用）\n- 无"))).toBeUndefined();
  });

  it("同一评论里多个标记 head 不一致无效；重复标记 head 全同仍有效", () => {
    const other = "f".repeat(40);
    const mixed = handoff().replace(marker(HEAD), `${marker(HEAD)}\n${marker(other)}`);
    expect(parseHandoff(mixed)).toBeUndefined();
    const same = handoff().replace(marker(HEAD), `${marker(HEAD)}\n${marker(HEAD)}`);
    expect(parseHandoff(same)).toEqual({ head: HEAD, text: same });
  });

  it("某一节只有标题没有内容无效：空串、只剩空白行都算", () => {
    expect(parseHandoff(handoff().replace("### 坑\n- 无", "### 坑"))).toBeUndefined();
    expect(
      parseHandoff(handoff().replace("### 下一步\n1. `src/handoff.ts:20` 写 clampHandoff", "### 下一步")),
    ).toBeUndefined();
    expect(parseHandoff(handoff().replace("### 坑\n- 无", "### 坑\n   "))).toBeUndefined();
  });

  it("节标题只出现在 ``` 围栏里不算一节；节里夹围栏但围栏外有内容仍有效", () => {
    const allFenced = [
      "模型档案：glm",
      marker(HEAD),
      "```",
      "### 已改",
      "### 验收标准",
      "### 下一步",
      "### 坑",
      "```",
    ].join("\n");
    expect(parseHandoff(allFenced)).toBeUndefined();
    // 围栏里的标题顶替不了围栏外缺的那节
    const patched = handoff()
      .split("\n")
      .filter((line) => line !== "### 坑" && line !== "- 无")
      .concat(["```", "### 坑", "```"])
      .join("\n");
    expect(parseHandoff(patched)).toBeUndefined();
    // 围栏外还有内容：有效，text 仍是原文（不剥围栏）
    const withFence = handoff().replace(
      "### 下一步\n1. `src/handoff.ts:20` 写 clampHandoff",
      "### 下一步\n1. `src/handoff.ts:20` 写 clampHandoff\n```\nnpm test\n```",
    );
    expect(parseHandoff(withFence)).toEqual({ head: HEAD, text: withFence });
  });
});

describe("latestHandoff", () => {
  it("多条有效时取最新（最后一条），末尾无效的跳过", () => {
    const older = "a".repeat(40);
    const newer = "b".repeat(40);
    expect(latestHandoff([handoff(older), "普通评论", handoff(newer)])).toEqual({ head: newer, text: handoff(newer) });
    expect(latestHandoff([handoff(older), "缺节评论\n### 已改"])).toEqual({ head: older, text: handoff(older) });
  });

  it("没有有效交接返回 undefined：空数组、全是普通评论", () => {
    expect(latestHandoff([])).toBeUndefined();
    expect(latestHandoff(["普通评论", ""])).toBeUndefined();
  });
});

describe("clampHandoff", () => {
  it("超过 max 按码点截断：emoji 不被劈成半个，不追加任何后缀", () => {
    const out = clampHandoff("🟡⬜✅甲乙丙", 4);
    expect(out).toBe("🟡⬜✅甲");
    expect([...out].length).toBe(4);
    expect(out).not.toContain("…");
  });

  it("不超过 max 原样返回（默认 4000）：恰好等于、短文本、ASCII", () => {
    expect(clampHandoff("🟡短文本")).toBe("🟡短文本");
    expect(clampHandoff("a".repeat(4000))).toBe("a".repeat(4000));
    const cut = clampHandoff("a".repeat(4001));
    expect(cut.length).toBe(4000);
    expect(cut).toBe("a".repeat(4000));
  });
});
