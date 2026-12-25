// test/leave-action.test.ts —— 留 PR 给人时通知的「需要你做」段（`src/leave-action.ts`，纯函数）：
// PR 链接从议题链接改写（GitHub / GitLab / 没有 url），受保护、失败项、通用重跑三种 action 的拼装。
import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { failuresAction, gateFailedItems, prLink, protectedAction, rerunAction } from "../src/leave-action.ts";

describe("prLink：从议题链接改写出 PR 链接", () => {
  it("GitHub：/issues/<议题号> 换成 /pull/<pr>", () => {
    expect(prLink("https://github.com/o/r/issues/132", "132", "45")).toBe("https://github.com/o/r/pull/45");
  });
  it("GitLab：/-/issues/<议题号> 换成 /-/merge_requests/<pr>", () => {
    expect(prLink("https://gitlab.com/o/r/-/issues/132", "132", "45")).toBe("https://gitlab.com/o/r/-/merge_requests/45");
  });
  it("没有 url、或结尾不是这个议题号：退回 PR #<pr>，不猜地址", () => {
    expect(prLink(undefined, "132", "45")).toBe("PR #45");
    expect(prLink("https://github.com/o/r/issues/999", "132", "45")).toBe("PR #45");
    expect(prLink("https://github.com/o/r/issues/132/files", "132", "45")).toBe("PR #45");
    expect(prLink("https://gitlab.com/o/r/-/issues", "132", "45")).toBe("PR #45");
  });
});

describe("protectedAction：受保护路径挡合并的「需要你做」段", () => {
  const zh = messages("zh");
  it("列命中的文件、PR 链接和打标签放行办法", () => {
    expect(protectedAction(["src/trust.ts", "src/main.ts"], "https://github.com/o/r/pull/45", "sandcastle:allow-protected", zh)).toBe(
      [
        "受保护路径挡了自动合并，这次改到的文件：\n- `src/trust.ts`\n- `src/main.ts`",
        "PR：https://github.com/o/r/pull/45",
        "有写权限的人看过后给议题打 `sandcastle:allow-protected`，或直接合并 PR。",
      ].join("\n"),
    );
  });
  it("取不到 diff（blocked 为 undefined）时写取不到 diff、不列文件", () => {
    const action = protectedAction(undefined, "PR #45", "sandcastle:allow-protected", zh);
    expect(action).toBe(
      ["取不到这个议题的 diff，列不出改到的受保护文件。", "PR：PR #45", "有写权限的人看过后给议题打 `sandcastle:allow-protected`，或直接合并 PR。"].join("\n"),
    );
    expect(action).not.toMatch(/^- `/m);
  });
});

describe("failuresAction：门槛 / 复审 / 浏览器验收没过的「需要你做」段", () => {
  it("逐行列失败项加 PR 链接（浏览器问题）", () => {
    const zh = messages("zh");
    expect(failuresAction([zh.browserNoShots, zh.browserNoTag], "https://github.com/o/r/pull/45", zh)).toBe(
      [`没过的项：\n- ${zh.browserNoShots}\n- ${zh.browserNoTag}`, "PR：https://github.com/o/r/pull/45"].join("\n"),
    );
  });
});

describe("gateFailedItems：从门槛 stdout 认出具体失败的门槛项", () => {
  it("最后一行 $ 命令是失败的那一步，其后第一行含 FAIL / error / Error 的行是失败输出首行（跳过空行）", () => {
    const zh = messages("zh");
    const stdout = "> x\n$ tsc --noEmit\n$ vitest run\n RUN v3\n\n FAIL  test/a.test.ts > 某用例\nAssertionError: expected 1 to be 2\n";
    const items = gateFailedItems(stdout, zh);
    expect(items).toEqual([zh.notifyActionGateItem("vitest run", "FAIL  test/a.test.ts > 某用例")]);
    // 拼进「需要你做」段的全文（门槛失败出口的形态）。 / Assembled into the "what you need to do" section (the gate-failure exit's shape).
    expect(failuresAction(items, "https://github.com/o/r/pull/45", zh)).toBe(
      ["没过的项：\n- 门槛 `vitest run`：FAIL  test/a.test.ts > 某用例", "PR：https://github.com/o/r/pull/45"].join("\n"),
    );
  });
  it("没有 $ 行（空输出、不是 pnpm 的输出）返回空数组；调用方退回通用文案后与现有输出逐字相同", () => {
    const zh = messages("zh");
    expect(gateFailedItems("", zh)).toEqual([]);
    expect(gateFailedItems("error TS2322: 类型不符\nfailed\n", zh)).toEqual([]);
    expect(failuresAction([zh.reasonGate], "https://github.com/o/r/pull/45", zh)).toBe(
      "没过的项：\n- typecheck 或完整测试没通过（见 PR 正文的 Gate）。\nPR：https://github.com/o/r/pull/45",
    );
  });
  it("只有 $ 行、其后没有含 FAIL / error / Error 的行时只带 step 不带 line（行尾 CR 由 trim 去掉）", () => {
    const zh = messages("zh");
    expect(gateFailedItems("$ tsc --noEmit\r\nplain line\r\n", zh)).toEqual([zh.notifyActionGateItem("tsc --noEmit")]);
  });
  it("$ 后面没有命令文本时认不出是哪一步，按拿不到明细返回空数组", () => {
    const zh = messages("zh");
    expect(gateFailedItems("$ \nerror here\n", zh)).toEqual([]);
  });
  it("step 和 line 各按码点截到 200 字（代理对不劈开）", () => {
    const zh = messages("zh");
    const clip = (s: string) => [...s].slice(0, 200).join("");
    const step = "v".repeat(199) + "🚚" + "x".repeat(50);
    const line = "FAIL " + "🚚".repeat(120);
    expect(gateFailedItems(`$ ${step}\n${line}\n`, zh)).toEqual([zh.notifyActionGateItem(clip(step), clip(line))]);
  });
});

describe("rerunAction：merge-flow 内出口的通用「需要你做」段", () => {
  it("reason 原文加 PR 链接加「需要人合并或处理后重跑」", () => {
    const zh = messages("zh");
    const reason = zh.reasonAutoMergeOff;
    expect(rerunAction(reason, "https://github.com/o/r/pull/45", zh)).toBe(
      [reason, "PR：https://github.com/o/r/pull/45", "需要人合并或处理后重跑。"].join("\n"),
    );
  });
});

describe("英文文案", () => {
  it("en 一版：gateFailedItems 带失败首行、只认出 step 时不带", () => {
    const en = messages("en");
    expect(gateFailedItems("$ tsc --noEmit\nsrc/a.ts:1:1 - error TS2322: x\n", en)).toEqual([
      "Gate step `tsc --noEmit`: src/a.ts:1:1 - error TS2322: x",
    ]);
    expect(gateFailedItems("$ vitest run\n", en)).toEqual(["Gate step `vitest run`"]);
  });
  it("en 一版：受保护列文件加放行办法、失败项逐行、重跑带 reason 原文", () => {
    const en = messages("en");
    expect(protectedAction(["src/trust.ts"], "PR #7", "sandcastle:allow-protected", en)).toBe(
      [
        "Protected paths held the auto-merge; files touched:\n- `src/trust.ts`",
        "PR: PR #7",
        "Someone with write access reviews, then adds `sandcastle:allow-protected` to the ticket — or just merges the PR.",
      ].join("\n"),
    );
    expect(failuresAction([en.reasonGate], "https://github.com/o/r/pull/8", en)).toBe(
      [`What failed:\n- ${en.reasonGate}`, "PR: https://github.com/o/r/pull/8"].join("\n"),
    );
    expect(rerunAction(en.reasonAutoMergeOff, "PR #9", en)).toBe(
      [en.reasonAutoMergeOff, "PR: PR #9", "A human needs to merge it, or fix it and rerun."].join("\n"),
    );
  });
});
