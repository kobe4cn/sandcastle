import { describe, expect, it } from "vitest";
import { parseRunners } from "../src/gitlab-runners.ts";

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
