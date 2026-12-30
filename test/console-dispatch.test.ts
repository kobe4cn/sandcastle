import { describe, expect, it } from "vitest";
import { appendScope, DISPATCH_MAX, DISPATCH_NOTE, dispatchEnabled, draftIssue, isLoopback, TITLE_MAX } from "../src/console/dispatch.ts";

describe("draftIssue（#1325：一句话派活的草稿）", () => {
  const labels = { readyForAgent: "ready-for-agent", picked: "Sandcastle" };

  it("空串与全空白输入拒绝（reason: empty）", () => {
    expect(draftIssue("", labels)).toEqual({ ok: false, reason: "empty" });
    expect(draftIssue("   \n\t  ", labels)).toEqual({ ok: false, reason: "empty" });
  });

  it("超过 500 码点拒绝（reason: too-long），按码点数不按 UTF-16 单元", () => {
    expect(draftIssue("字".repeat(501), labels)).toEqual({ ok: false, reason: "too-long" });
    // 500 个 emoji + 1 个字 = 501 码点（1002 个 UTF-16 单元）：emoji 一个字形就是一个码点，数成单元会翻倍
    expect(draftIssue(`${"🎉".repeat(500)}字`, labels)).toEqual({ ok: false, reason: "too-long" });
  });

  it("恰好 500 码点放行；300 个 emoji（600 个 UTF-16 单元、只有 300 码点）也放行", () => {
    expect(draftIssue("字".repeat(500), labels)).toMatchObject({ ok: true });
    expect(draftIssue("🎉".repeat(300), labels)).toMatchObject({ ok: true });
    expect(DISPATCH_MAX).toBe(500);
  });

  it("标题把换行与连续空白压成一个空格、去掉其余控制字符", () => {
    expect(draftIssue("修一下\n登录页的\n\n空白   问题", labels)).toMatchObject({ ok: true, title: "修一下 登录页的 空白 问题" });
    // ESC 颜色序列与 BEL 都不算可显示内容，剥掉
    expect(draftIssue("坏\u001b[31m颜色\u0007输入", labels)).toMatchObject({ ok: true, title: "坏颜色输入" });
  });

  it("标题按码点截到 80 并加「…」（中英文各一条），恰好 80 不加", () => {
    expect(draftIssue("字".repeat(90), labels)).toMatchObject({ ok: true, title: `${"字".repeat(80)}…` });
    // 105 个码点的英文句子，前 80 个码点恰是 16 组 "word "
    expect(draftIssue(`${"word ".repeat(20)}end`, labels)).toMatchObject({ ok: true, title: `${"word ".repeat(16)}…` });
    expect(draftIssue("字".repeat(80), labels)).toMatchObject({ ok: true, title: "字".repeat(80) });
    expect(TITLE_MAX).toBe(80);
  });

  it("正文是原话原样加空行加固定说明", () => {
    expect(draftIssue("修一下\n登录页的空白", labels)).toMatchObject({ ok: true, body: `修一下\n登录页的空白\n\n${DISPATCH_NOTE}` });
    expect(DISPATCH_NOTE).toBe("由控制台派活创建，待 prep 补全验收标准");
  });

  it("标签取传入值并去重", () => {
    expect(draftIssue("做点事", { readyForAgent: "ready-for-agent", picked: "Sandcastle" })).toMatchObject({ ok: true, labels: ["ready-for-agent", "Sandcastle"] });
    expect(draftIssue("做点事", { readyForAgent: "同名", picked: "同名" })).toMatchObject({ ok: true, labels: ["同名"] });
  });

  it("只剩控制字符的输入标题洗完为空，按空输入拒绝（fail-closed）", () => {
    expect(draftIssue("\u0007\u001b[31m", labels)).toEqual({ ok: false, reason: "empty" });
  });
});

describe("appendScope（#1325：把新议题追加进指定范围）", () => {
  it("only.txt 有议题号：去重升序追加、整行注释原样保留在最前面", () => {
    expect(appendScope("# 只做这两张\n13\n12\n", undefined, 14)).toEqual({ kind: "write", text: "# 只做这两张\n12\n13\n14\n" });
    expect(appendScope("12\n13", undefined, 12)).toEqual({ kind: "write", text: "12\n13\n" });
  });

  it("only.txt 里有非议题号条目：拒绝（unparsable），调用方在创建议题之前停下", () => {
    expect(appendScope("12\nfoo", undefined, 14)).toEqual({ kind: "reject", reason: "unparsable" });
  });

  it("only.txt 不存在或为空（含只有注释）且没设环境变量范围：不写（不限范围）", () => {
    expect(appendScope(null, undefined, 14)).toEqual({ kind: "unrestricted" });
    expect(appendScope("", undefined, 14)).toEqual({ kind: "unrestricted" });
    expect(appendScope("# 只有注释\n\n", undefined, 14)).toEqual({ kind: "unrestricted" });
    expect(appendScope(null, "   ", 14)).toEqual({ kind: "unrestricted" });
  });

  it("范围只来自环境变量、或环境变量解析不出：拒绝（不把环境变量范围整体替换成文件，fail-closed）", () => {
    expect(appendScope(null, "12,#13", 14)).toEqual({ kind: "reject", reason: "env" });
    expect(appendScope(null, "foo", 14)).toEqual({ kind: "reject", reason: "envBroken" });
    // 文件存在但为空时，按 resolveOnlyRoots 的口径文件会整体取代环境变量——不确定运行中到底取哪份，一样拒绝
    expect(appendScope("", "12", 14)).toEqual({ kind: "reject", reason: "env" });
  });
});

describe("isLoopback 与 dispatchEnabled（#1325：按实际绑定的 host 判定启用）", () => {
  it.each([
    ["127.0.0.1", true],
    ["127.1.2.3", true],
    ["::1", true],
    ["::ffff:127.0.0.1", true],
    ["[::1]", true],
    ["localhost", true],
    ["LOCALHOST", true],
    ["0.0.0.0", false],
    ["::", false],
    ["192.168.1.10", false],
    ["example.com", false],
    ["127.999.0.1", false],
    ["", false],
  ])("isLoopback(%s) → %p（认不出的 host 一律当非本机）", (host, loopback) => {
    expect(isLoopback(host)).toBe(loopback);
  });

  it.each([
    ["127.0.0.1", true],
    ["127.1.2.3", true],
    ["::1", true],
    ["::ffff:127.0.0.1", true],
    ["localhost", true],
    ["LOCALHOST", true],
    ["0.0.0.0", false],
    ["::", false],
    ["192.168.1.10", false],
  ])("dispatchEnabled(%s, …)：开关显式开着总放行，没开只认本机地址", (host, loopback) => {
    expect(dispatchEnabled(host, true)).toBe(true);
    expect(dispatchEnabled(host, undefined)).toBe(loopback);
    expect(dispatchEnabled(host, false)).toBe(loopback);
  });
});
