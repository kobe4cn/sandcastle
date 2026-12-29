import { describe, expect, it } from "vitest";
import { listRunnerPages, parseRunnerItems, parseRunners } from "../src/gitlab-runners.ts";
import type { TryResult } from "../src/shell.ts";

describe("parseRunners：glab api projects/:id/runners 的解析与判可用（#1124）", () => {
  it("三种 runner_type 映射成 project / group / instance；缺失或认不出记 unknown，都不算失败", () => {
    expect(parseRunners('[{"id":1,"status":"online","runner_type":"project_type"}]')).toEqual({
      ok: true,
      runners: [{ id: 1, type: "project", online: true, paused: false, available: true }],
    });
    expect(parseRunners('[{"id":2,"status":"online","runner_type":"group_type"}]')).toMatchObject({ runners: [{ id: 2, type: "group" }] });
    expect(parseRunners('[{"id":3,"status":"online","runner_type":"instance_type"}]')).toMatchObject({ runners: [{ id: 3, type: "instance" }] });
    // doctor 现有 ok 用例没有 runner_type：照常 ok，类型记 unknown
    // doctor's existing ok case has no runner_type: still ok, with the type marked unknown
    expect(parseRunners('[{"id":9,"status":"online"}]')).toMatchObject({ runners: [{ type: "unknown" }] });
    expect(parseRunners('[{"id":4,"status":"online","runner_type":"mystery_type"}]')).toMatchObject({ runners: [{ type: "unknown" }] });
    expect(parseRunners('[{"id":5,"status":"online","runner_type":7}]')).toMatchObject({ runners: [{ type: "unknown" }] });
  });

  it("runner_type 取原型链键（constructor / toString / __proto__）也记 unknown，不透出函数或对象", () => {
    // 平台数据可伪造：普通对象按字符串查表会撞上原型链上的键，type 必须始终是声明的四个值之一
    // platform data can be forged: a plain-object table hits prototype-chain keys; type must stay one of the four declared values
    expect(parseRunners('[{"id":1,"status":"online","runner_type":"constructor"}]')).toMatchObject({ runners: [{ type: "unknown" }] });
    expect(parseRunners('[{"id":1,"status":"online","runner_type":"toString"}]')).toMatchObject({ runners: [{ type: "unknown" }] });
    expect(parseRunners('[{"id":1,"status":"online","runner_type":"__proto__"}]')).toMatchObject({ runners: [{ type: "unknown" }] });
  });

  it("id 缺失或不是有限数字记 null，不算失败", () => {
    expect(parseRunners('[{"status":"online"}]')).toMatchObject({ runners: [{ id: null }] });
    expect(parseRunners('[{"id":"x","status":"online"}]')).toMatchObject({ runners: [{ id: null }] });
    // NaN / Infinity 在 JSON 里写不出来，用字符串和布尔冒充的 id 也记 null
    // NaN / Infinity can't appear in JSON; ids disguised as strings or booleans are null too
    expect(parseRunners('[{"id":true,"status":"online"}]')).toMatchObject({ runners: [{ id: null }] });
    expect(parseRunners('[{"id":[1],"status":"online"}]')).toMatchObject({ runners: [{ id: null }] });
  });

  it("status online 且没暂停 → available；offline → 不可用", () => {
    expect(parseRunners('[{"id":1,"status":"online"}]')).toMatchObject({ runners: [{ online: true, paused: false, available: true }] });
    expect(parseRunners('[{"id":1,"status":"offline"}]')).toMatchObject({ runners: [{ online: false, paused: false, available: false }] });
    expect(parseRunners('[{"id":1,"status":"paused"}]')).toMatchObject({ runners: [{ online: false, available: false }] });
    expect(parseRunners("[]")).toEqual({ ok: true, runners: [] });
  });

  it("paused true 或 active false 算暂停且不可用（老版本 GitLab 只有 active）；字段缺失按没暂停", () => {
    expect(parseRunners('[{"id":1,"status":"online","paused":true}]')).toMatchObject({ runners: [{ paused: true, available: false }] });
    expect(parseRunners('[{"id":1,"status":"online","active":false}]')).toMatchObject({ runners: [{ paused: true, available: false }] });
    expect(parseRunners('[{"id":1,"status":"online","paused":false,"active":true}]')).toMatchObject({ runners: [{ paused: false, available: true }] });
    expect(parseRunners('[{"id":1,"status":"online","active":true}]')).toMatchObject({ runners: [{ paused: false, available: true }] });
  });

  it("畸形输入 fail-closed：不是 JSON、不是数组、元素不是对象、status / paused / active 类型不对，各回 ok:false 且 kind 对", () => {
    // 样本照抄 test/doctor.test.ts 的那组循环（doctor 按 kind 选三条 warn 文案）
    // samples mirror the loop in test/doctor.test.ts (doctor picks one of three warn texts by kind)
    expect(parseRunners("不是 JSON")).toEqual({ ok: false, kind: "json", reason: expect.any(String) });
    // 空串、控制字符也一样：走 json 失败，不当成放行
    // empty strings and control characters alike: the json failure, never a pass
    expect(parseRunners("")).toMatchObject({ ok: false, kind: "json" });
    expect(parseRunners("\t\n{}")).toMatchObject({ ok: false, kind: "array" });
    expect(parseRunners('{"a":1}')).toMatchObject({ ok: false, kind: "array" });
    expect(parseRunners("[null]")).toMatchObject({ ok: false, kind: "shape" });
    expect(parseRunners('[{"id":1}]')).toMatchObject({ ok: false, kind: "shape" });
    expect(parseRunners('[{"status":7}]')).toMatchObject({ ok: false, kind: "shape" });
    expect(parseRunners('[{"id":9,"status":"online","active":"yes"}]')).toMatchObject({ ok: false, kind: "shape" });
    expect(parseRunners('[{"id":9,"status":"online","paused":3}]')).toMatchObject({ ok: false, kind: "shape" });
    // 有一台坏就整体失败：不返回半份结果
    // one bad element fails the whole call: no partial result
    expect(parseRunners('[{"id":1,"status":"online"},{"id":2}]')).toMatchObject({ ok: false, kind: "shape" });
  });

  it("失败 reason 不带 stdout 原文，只带类型名", () => {
    const secret = 'token=GLCB-abcdef {"weird":';
    expect(JSON.stringify(parseRunners(secret))).not.toContain(secret);
    expect(parseRunners("[5]")).toMatchObject({ reason: expect.stringContaining("object") });
    // 数组的 typeof 也是 object：reason 只带 typeof 名，不细分
    // typeof of an array is "object" too: the reason carries only the typeof name
    expect(parseRunners('[{"status":7}]')).toMatchObject({ reason: expect.stringContaining("number") });
    expect(parseRunners('[{"status":"online","paused":7}]')).toMatchObject({ reason: expect.stringContaining("boolean") });
  });

  it("输出对象只含五个键，不带 description、token 等其他字段", () => {
    const raw = '[{"id":1,"status":"online","description":"hq runner","token":"GLCB-x","tag_list":["sandpipe"],"runner_type":"project_type","active":true,"paused":false}]';
    const r = parseRunners(raw);
    expect(r.ok).toBe(true);
    if (r.ok) for (const runner of r.runners) expect(Object.keys(runner).sort()).toEqual(["available", "id", "online", "paused", "type"]);
  });
});

/** n 台 Runner 的 JSON 页：id 从 startId 起、status 全 online。 / A JSON page of n runners: ids from startId, all status online. */
const pageOf = (n: number, startId = 0): string => JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: startId + i, status: "online" })));

/** 按页序出输出的假 run：第 i 项给 page=i+1，null 模拟命令失败；参数逐次记进 calls。 / A fake run answering by page order: entry i feeds page i+1, null simulates a failed command; args are recorded into calls each time. */
const runPages = (pages: (string | null)[], calls: string[][]): (cmd: string, args: string[]) => TryResult => (cmd, args) => {
  calls.push([...args]);
  if (cmd !== "glab" || args[0] !== "api") return { ok: false, out: "unexpected" };
  const page = Number(/page=(\d+)$/.exec(args[1] ?? "")?.[1] ?? 0);
  const out = pages[page - 1];
  return out === null || out === undefined ? { ok: false, out: "HTTP 403 Forbidden\n  at glab" } : { ok: true, out };
};

describe("listRunnerPages：按 per_page=100 翻页读完（#1252）", () => {
  it("120 台分两页读全：第一页 100、第二页 20；第二页参数带 page=2，两页都带 per_page=100", () => {
    const calls: string[][] = [];
    const r = listRunnerPages(runPages([pageOf(100), pageOf(20, 100)], calls), "projects/:id/runners");
    expect(r).toEqual({ ok: true, items: [...Array.from({ length: 100 }, (_, i) => ({ id: i, status: "online" })), ...Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, status: "online" }))] });
    expect(calls).toEqual([
      ["api", "projects/:id/runners?per_page=100&page=1"],
      ["api", "projects/:id/runners?per_page=100&page=2"],
    ]);
  });

  it("query 已带 ?（tag_list、type 过滤）时用 & 连接分页参数", () => {
    const calls: string[][] = [];
    listRunnerPages(runPages([pageOf(1)], calls), "projects/:id/runners?type=project_type&tag_list=sandpipe");
    expect(calls).toEqual([["api", "projects/:id/runners?type=project_type&tag_list=sandpipe&per_page=100&page=1"]]);
  });

  it("恰好 100 条时还会请求下一页，空数组才停", () => {
    const calls: string[][] = [];
    const r = listRunnerPages(runPages([pageOf(100), "[]"], calls), "projects/:id/runners");
    expect(r).toMatchObject({ ok: true });
    expect((r as { ok: true; items: unknown[] }).items).toHaveLength(100);
    expect(calls.map((a) => a[1])).toEqual(["projects/:id/runners?per_page=100&page=1", "projects/:id/runners?per_page=100&page=2"]);
  });

  it("第一页不足 100 条只请求一页", () => {
    const calls: string[][] = [];
    const r = listRunnerPages(runPages([pageOf(3)], calls), "projects/:id/runners");
    expect(r).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it("任一页命令失败整体失败：不返回半份结果，参数仍以数组传给 glab", () => {
    const calls: string[][] = [];
    const r = listRunnerPages(runPages([pageOf(100), null], calls), "projects/:id/runners");
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).not.toContain('"id":');
    // 数组传参，不拼 shell 字符串
    // args go in as an array, never a shell string
    expect(calls.every((a) => a.length === 2 && a[0] === "api")).toBe(true);
  });

  it("某页不是 JSON 或不是数组：整体失败", () => {
    for (const bad of ["<html>502</html>", "", '{"a":1}']) {
      const calls: string[][] = [];
      expect(listRunnerPages(runPages([pageOf(100), bad], calls), "projects/:id/runners")).toMatchObject({ ok: false });
    }
  });

  it("超过页数上限（50 页全满）整体失败：不当成读完", () => {
    const calls: string[][] = [];
    const r = listRunnerPages(runPages(Array.from({ length: 50 }, (_, i) => pageOf(100, i * 100)), calls), "projects/:id/runners");
    expect(r).toMatchObject({ ok: false });
    expect(calls).toHaveLength(50);
  });

  it("命令失败的 reason 带 glab 报错的第一行；解析失败的 reason 只带类别和页码，不带 stdout 原文", () => {
    const fail = listRunnerPages(runPages([null], []), "projects/:id/runners");
    expect(fail).toMatchObject({ ok: false, reason: expect.stringContaining("HTTP 403 Forbidden") });
    expect(fail).toMatchObject({ reason: expect.not.stringContaining("at glab") });
    const badJson = listRunnerPages(runPages(["secret <html>"], []), "projects/:id/runners");
    expect(badJson).toMatchObject({ ok: false, reason: expect.stringContaining("1") });
    expect(JSON.stringify(badJson)).not.toContain("secret");
  });
});

describe("parseRunnerItems：接收已解析数组的入口（#1252）", () => {
  it("数组逐台判定的口径与 parseRunners 一致：可用、类型、暂停", () => {
    expect(parseRunnerItems([{ id: 9, status: "online", runner_type: "project_type" }])).toEqual({
      ok: true,
      runners: [{ id: 9, type: "project", online: true, paused: false, available: true }],
    });
    expect(parseRunnerItems([{ id: 1, status: "online", paused: true }])).toMatchObject({ runners: [{ paused: true, available: false }] });
    expect(parseRunnerItems([])).toEqual({ ok: true, runners: [] });
  });

  it("不是数组或元素形状不对：照旧 fail-closed", () => {
    expect(parseRunnerItems({ a: 1 })).toMatchObject({ ok: false, kind: "array" });
    expect(parseRunnerItems([null])).toMatchObject({ ok: false, kind: "shape" });
    expect(parseRunnerItems([{ id: 1 }])).toMatchObject({ ok: false, kind: "shape" });
  });

  it("parseRunners 语义不变：JSON 解析后走同一个数组入口", () => {
    expect(parseRunners("不是 JSON")).toMatchObject({ ok: false, kind: "json" });
    expect(parseRunners('[{"id":1,"status":"online"}]')).toMatchObject({ ok: true, runners: [{ id: 1, online: true }] });
  });
});
