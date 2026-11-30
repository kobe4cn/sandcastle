// review 会话输出的代拍板块（#268 决定 1-a、2-a，#311）：取块和拼代发评论正文的纯函数。
// review / re-review 不再自己写 forge（#268），代拍板改成输出 <decided>…</decided> 块，由编排器代发成 issue 评论。
// Decided-decision blocks from review session output (#268 decisions 1-a / 2-a, #311): pure functions that
// extract the blocks and build the proxy-posted comment body. review / re-review no longer write to the forge
// themselves (#268); decisions become <decided>…</decided> blocks that the orchestrator posts as issue comments.
import { describe, expect, it } from "vitest";
import { decidedBlocks, decidedComment } from "../src/review-decided.ts";

// main.ts 加载即跑主循环，导不进来；标记字符串和它保持一致（src/main.ts 的 DECIDED_MARK 等）。
// main.ts runs its main loop on load, so it can't be imported; these mirror its marks (DECIDED_MARK & co. in src/main.ts).
const DECIDED_MARK = "<!-- sandcastle:decided -->";
const REPREP_MARK = "<!-- sandcastle:reprep -->";
const LIMITED_MARK = "<!-- sandcastle:limited -->";

describe("decidedBlocks", () => {
  it("多个块全取出（只取第一个的 tagged 不够用），trim、丢掉空块", () => {
    const out = "前言\n<decided>\n选了 A，因为稳。\n</decided>\n中间的话\n<decided>选了 B</decided>\n<decided>  \n</decided>\n结尾";
    expect(decidedBlocks(out)).toEqual(["选了 A，因为稳。", "选了 B"]);
  });

  it("没有块时返回空数组", () => {
    expect(decidedBlocks("没有任何块\n<verdict>merge</verdict>")).toEqual([]);
    expect(decidedBlocks("")).toEqual([]);
  });
});

describe("decidedComment", () => {
  it("拼上开头标记；正文自带开头标记时去掉，不重复", () => {
    expect(decidedComment("选了 A", DECIDED_MARK, false)).toBe(`${DECIDED_MARK}\n选了 A`);
    expect(decidedComment(`${DECIDED_MARK}\n选了 A`, DECIDED_MARK, false)).toBe(`${DECIDED_MARK}\n选了 A`);
  });

  it("escape=true：正文夹带的宿主机标记（reprep / limited）转义后 .includes 不再匹配，开头标记仍在", () => {
    const body = `选了 A。\n${REPREP_MARK}\n${LIMITED_MARK}`;
    const comment = decidedComment(body, DECIDED_MARK, true);
    // 宿主机身份发的评论会被当成宿主机标记的来源（#189）：正文里不能再有能被 .includes 命中的标记。
    // A comment posted as the host counts as a source of host markers (#189): its body must hold none that .includes can hit.
    expect(comment).not.toContain(REPREP_MARK);
    expect(comment).not.toContain(LIMITED_MARK);
    expect(comment.startsWith(DECIDED_MARK)).toBe(true);
    expect(comment).toContain("&lt;!-- sandcastle:reprep -->");
  });

  it("escape=true 转义所有 <!--（不只 sandcastle: 开头的），delivery / review 标记的首行匹配也挡住", () => {
    const comment = decidedComment("正文 <!-- sandcastle:delivery@x start --> 和 <!--别的注释-->", DECIDED_MARK, true);
    // 开头标记之后的正文里一个 <!-- 都不剩；第一行照旧是标记本身。
    // No <!-- remains in the body after the leading mark; the first line is still the mark itself.
    expect(comment.slice(DECIDED_MARK.length)).not.toContain("<!--");
    expect(comment).toContain("&lt;!-- sandcastle:delivery@x start -->");
    expect(comment).toContain("&lt;!--别的注释-->");
  });

  it("escape=false：正文原样（agent 身份发的评论不当宿主机标记读，不用转义）", () => {
    const body = `选了 A。\n${REPREP_MARK}`;
    expect(decidedComment(body, DECIDED_MARK, false)).toBe(`${DECIDED_MARK}\n${body}`);
  });
});
