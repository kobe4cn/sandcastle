// split-milestones：prep 拆出的子议题继承父议题里程碑（#962）——挑子议题的纯函数与补里程碑的编排（假 forge，不调 gh）。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Forge, ForgeIssue } from "../src/forge.ts";
import { inOnlyScope } from "../src/only-scope.ts";
import { inheritSplitMilestones, milestoneHeirs } from "../src/split-milestones.ts";
import { setTermLanguage } from "../src/term.ts";

afterEach(() => {
  setTermLanguage("zh", {});
  vi.restoreAllMocks();
});

/** 列表行夹具：milestoneHeirs / inheritSplitMilestones 只看 number 和 body。 */
const issue = (number: number, body: string): ForgeIssue => ({
  number,
  title: "t",
  body,
  labels: [],
  updatedAt: "u",
  author: { login: "kobe", bot: false },
});

type MilestoneForge = Pick<Forge, "listOpenIssues" | "issueMilestone" | "setIssueMilestone">;

/**
 * 记录 setIssueMilestone 调用的假 forge：里程碑查 milestones（缺号 = 没设里程碑，返回 undefined），
 * fail.query / fail.set 对单个议题注入查询 / 写入失败，fail.list 让列 open 议题抛错。写入先记录再抛，断言能看出试过写。
 */
function fakeForge(
  issues: { number: number; body: string }[],
  milestones: Record<number, number | undefined>,
  fail: { list?: Error; query?: number[]; set?: number[] } = {},
) {
  const setCalls: string[] = [];
  let listCalls = 0;
  const forge: MilestoneForge = {
    listOpenIssues: () => {
      listCalls += 1;
      if (fail.list) throw fail.list;
      return issues.map((i) => issue(i.number, i.body));
    },
    issueMilestone: (id: string) => {
      const n = Number(id);
      if (fail.query?.includes(n)) throw new Error(`查询 #${n} 的里程碑失败`);
      return milestones[n];
    },
    setIssueMilestone: (id: string, milestone: number) => {
      setCalls.push(`${id}=${milestone}`);
      if (fail.set?.includes(Number(id))) throw new Error(`给 #${id} 设里程碑失败`);
    },
  };
  return { forge, setCalls, listCalls: () => listCalls };
}

describe("milestoneHeirs", () => {
  it("## Parent 指回父议题的子议题被选中：同一行和下一行两种写法", () => {
    const children = [
      issue(11, "## Parent\n\n#5"),
      issue(12, "## Parent: #5"),
      issue(13, "一些正文\n\n## Parent\n#5（说明）"),
    ];
    expect(milestoneHeirs(5, children)).toEqual([11, 12, 13]);
  });

  it("没有 ## Parent 段、或 Parent 指向别的议题的子议题不选", () => {
    const children = [issue(11, "普通正文，没有 Parent 一节"), issue(12, "## Parent\n\n#6"), issue(13, "")];
    expect(milestoneHeirs(5, children)).toEqual([]);
  });

  it("孙议题的 Parent 段「#祖父（由 #父议题 拆出）」含两个号，对祖父也算指回（与 childrenToEndorse 同口径，#548）", () => {
    const grandchild = issue(21, "## Parent\n\n#5（由 #6 拆出）");
    expect(milestoneHeirs(5, [grandchild])).toEqual([21]);
    expect(milestoneHeirs(6, [grandchild])).toEqual([21]);
  });

  it("父议题自己不选：正文 Parent 提到自己也不补", () => {
    const parent = issue(5, "## Parent\n\n#5");
    expect(milestoneHeirs(5, [parent, issue(11, "## Parent\n#5")])).toEqual([11]);
  });

  it("同一个子议题只出现一次（去重，保持输入顺序）", () => {
    const children = [issue(11, "## Parent\n#5 #6 #5"), issue(12, "## Parent\n#5")];
    expect(milestoneHeirs(5, children)).toEqual([11, 12]);
  });
});

describe("inheritSplitMilestones", () => {
  it("给 Parent 指回父议题、没有里程碑的 open 子议题补上父议题里程碑", () => {
    const { forge, setCalls } = fakeForge(
      [
        { number: 5, body: "## Split into\n- #11" },
        { number: 11, body: "## Parent\n\n#5" },
      ],
      { 5: 7, 11: undefined },
    );
    expect(() => inheritSplitMilestones(forge, 5)).not.toThrow();
    expect(setCalls).toEqual(["11=7"]);
  });

  it("已有里程碑的子议题不动：不写、别的没里程碑的子议题照补", () => {
    const { forge, setCalls } = fakeForge(
      [
        { number: 5, body: "## Parent\n#5" },
        { number: 11, body: "## Parent\n#5" },
        { number: 12, body: "## Parent\n#5" },
      ],
      { 5: 7, 11: 9, 12: undefined },
    );
    inheritSplitMilestones(forge, 5);
    expect(setCalls).toEqual(["12=7"]);
  });

  it("父议题没有里程碑时整段跳过：不列 open 议题、不写", () => {
    const { forge, setCalls, listCalls } = fakeForge([{ number: 11, body: "## Parent\n#5" }], { 5: undefined });
    inheritSplitMilestones(forge, 5);
    expect(setCalls).toEqual([]);
    expect(listCalls()).toBe(0);
  });

  it("forge 没实现两个可选方法（或缺一）时整段跳过", () => {
    const listOnly = { listOpenIssues: () => [issue(11, "## Parent\n#5")] };
    expect(() => inheritSplitMilestones(listOnly, 5)).not.toThrow();
    const noWrite = {
      listOpenIssues: () => [issue(11, "## Parent\n#5")],
      issueMilestone: () => 7,
    };
    expect(() => inheritSplitMilestones(noWrite, 5)).not.toThrow();
  });

  it("查父议题里程碑失败只警告：不列 open 议题、不写、不抛出", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { forge, setCalls, listCalls } = fakeForge([{ number: 11, body: "## Parent\n#5" }], {}, { query: [5] });
    expect(() => inheritSplitMilestones(forge, 5)).not.toThrow();
    expect(setCalls).toEqual([]);
    expect(listCalls()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("列 open 议题失败只警告、不写", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { forge, setCalls } = fakeForge([], { 5: 7 }, { list: new Error("gh 撞限流") });
    expect(() => inheritSplitMilestones(forge, 5)).not.toThrow();
    expect(setCalls).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("查子议题里程碑失败跳过这个、不当成「没有里程碑」去写，别的子议题照补", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { forge, setCalls } = fakeForge(
      [
        { number: 5, body: "## Parent\n#5" },
        { number: 11, body: "## Parent\n#5" },
        { number: 12, body: "## Parent\n#5" },
      ],
      { 5: 7, 11: undefined, 12: undefined },
      { query: [11] },
    );
    expect(() => inheritSplitMilestones(forge, 5)).not.toThrow();
    expect(setCalls).toEqual(["12=7"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("写入失败只警告、继续给下一张补、不抛出", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { forge, setCalls } = fakeForge(
      [
        { number: 5, body: "## Parent\n#5" },
        { number: 11, body: "## Parent\n#5" },
        { number: 12, body: "## Parent\n#5" },
      ],
      { 5: 7, 11: undefined, 12: undefined },
      { set: [11] },
    );
    expect(() => inheritSplitMilestones(forge, 5)).not.toThrow();
    expect(setCalls).toEqual(["11=7", "12=7"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("#958 场景：only.txt 名单里拆过议题的父议题，子议题继承里程碑且在指定范围里", () => {
  it("父议题 #A 有里程碑 M、拆出的子议题 #B Parent 指回 #A：补上里程碑，inOnlyScope(#B, body, [#A]) 为真", () => {
    const body = "## Parent\n\n#101";
    const { forge, setCalls } = fakeForge(
      [
        { number: 101, body: "## Split into\n- #102" },
        { number: 102, body },
      ],
      { 101: 3, 102: undefined },
    );
    inheritSplitMilestones(forge, 101);
    expect(setCalls).toEqual(["102=3"]);
    expect(inOnlyScope(102, body, [101])).toBe(true);
  });

  it("子议题已有自己的里程碑 M2 时不写", () => {
    const { forge, setCalls } = fakeForge(
      [
        { number: 101, body: "## Split into\n- #102" },
        { number: 102, body: "## Parent\n\n#101" },
      ],
      { 101: 3, 102: 9 },
    );
    inheritSplitMilestones(forge, 101);
    expect(setCalls).toEqual([]);
  });
});
