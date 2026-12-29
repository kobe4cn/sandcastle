// passesIssue（#1257）：判断要不要把议题号作为第二参数传给沙箱工厂——ECS 标记看项目配置里的沙箱、远端回收口看实际
// 被调用的工厂，两者任一为真且 issue 给了就传；用户自定义的普通工厂不传。
// passesIssue (#1257): whether to hand the issue number to the sandbox factory as a second argument — the ECS marker
// reads the project-configured sandbox, the remote-reclaim port reads the factory actually called; either true with an
// issue given means pass, a user's plain custom factory never gets it.
import { describe, expect, it } from "vitest";
import { passesIssue } from "../src/sandbox-issue.ts";

describe("passesIssue（#1257）", () => {
  // 工厂造法照 test/console-infra-env.test.ts 的 backendOf 用例：ECS 标记是函数工厂上的 .ecs 对象，回收口是
  // listOwned / reclaim 两个方法（remoteReclaimerOf 的鸭子判断）。
  // Factories built like the backendOf cases in test/console-infra-env.test.ts: the ECS marker is a .ecs object on a
  // function factory, the reclaim port the two methods listOwned / reclaim (remoteReclaimerOf's duck test).
  const ecsFactory = Object.assign(() => { throw 0; }, { ecs: { region: "us-east-1" } });
  const reclaimerObject = { listOwned: async () => [], reclaim: async () => true };
  const plainFactory = () => { throw 0; };

  it("沙箱带 ECS 标记：issue 给了就传（类型谓词把 issue 收窄成 string）", () => {
    expect(passesIssue(ecsFactory, plainFactory, "7")).toBe(true);
    expect(passesIssue({ ecs: {} }, reclaimerObject, "7")).toBe(true);
  });

  it("工厂带 listOwned / reclaim 回收口（对象载体也算）：issue 给了就传，沙箱不用带 ECS 标记", () => {
    expect(passesIssue(plainFactory, reclaimerObject, "7")).toBe(true);
    expect(passesIssue(plainFactory, ecsFactory, "7")).toBe(false);
  });

  it("普通函数工厂、沙箱无 ECS 标记：不传（用户自定义工厂不认识第二参数）", () => {
    expect(passesIssue(plainFactory, plainFactory, "7")).toBe(false);
    expect(passesIssue(undefined, undefined, "7")).toBe(false);
  });

  it("issue 为 undefined：即便带 ECS 标记或回收口也不传", () => {
    expect(passesIssue(ecsFactory, reclaimerObject, undefined)).toBe(false);
    expect(passesIssue(ecsFactory, plainFactory, undefined)).toBe(false);
  });
});
