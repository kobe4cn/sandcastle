// bodiesBy（#189）：评论标记只认宿主机身份写的——按登录名过滤评论正文，登录名两边转小写再比。
// bodiesBy (#189): comment markers honour only the host identity — filter comment bodies by login, lowercasing both sides before comparing.
import { describe, expect, it } from "vitest";
import { bodiesBy } from "../src/forge.ts";

const by = (login: string, bot = false) => ({ login, bot });

describe("bodiesBy", () => {
  const comments = [
    { body: "第一条", author: by("alice") },
    { body: "第二条", author: by("Bob") },
    { body: "第三条", author: by("some-app", true) },
    { body: "第四条", author: by("alice") },
  ];

  it("只留 logins 里的登录名写的评论，保持原顺序", () => {
    expect(bodiesBy(comments, ["alice"])).toEqual(["第一条", "第四条"]);
  });

  it("大小写混用也算同一个人（两边都转小写）", () => {
    expect(bodiesBy(comments, ["ALICE", "bob"])).toEqual(["第一条", "第二条", "第四条"]);
    expect(bodiesBy(comments, ["Some-App"])).toEqual(["第三条"]);
  });

  it("logins 里有 undefined 时被忽略", () => {
    expect(bodiesBy(comments, [undefined, "alice", undefined])).toEqual(["第一条", "第四条"]);
    expect(bodiesBy(comments, [])).toEqual([]);
  });

  it("bot 账号不在 logins 里就不认（bot 字段不起作用）", () => {
    expect(bodiesBy(comments, ["alice", "bob"])).toEqual(["第一条", "第二条", "第四条"]);
    expect(bodiesBy(comments, ["another-app"])).toEqual([]);
  });

  it("空评论列表返回空数组", () => {
    expect(bodiesBy([], ["alice"])).toEqual([]);
  });
});
