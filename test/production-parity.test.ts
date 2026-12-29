// 生产行为不变（#1244 验收标准 2）：mainDeps 不设时逐键等于生产实现，setMainDeps 只覆盖传入的键，resetMainDeps 全部还原。
// Production behavior unchanged (#1244 acceptance criterion 2): with nothing set, every key of mainDeps equals the
// production implementation; setMainDeps overwrites only the keys it's given; resetMainDeps restores everything.
import { expect, it } from "vitest";
import * as sandcastle from "@ai-hero/sandcastle";
import { loadProject } from "../src/profile.ts";
import { mainDeps, resetMainDeps, setMainDeps } from "../src/main-deps.ts";

it("默认值是生产实现，setMainDeps 只换传入的键，resetMainDeps 恢复全部", () => {
  // 先回到默认，保证下面两条断言与用例顺序无关。 / Back to defaults first, so the assertions below don't depend on test order.
  resetMainDeps();
  expect(mainDeps.loadProject).toBe(loadProject);
  expect(mainDeps.createSandbox).toBe(sandcastle.createSandbox);
  expect(mainDeps.run).toBe(sandcastle.run);

  const fakeRun = async () => ({}) as Awaited<ReturnType<typeof sandcastle.run>>;
  const fakeSandbox = (async () => ({}) as Awaited<ReturnType<typeof sandcastle.createSandbox>>) as unknown as typeof sandcastle.createSandbox;
  const fakeLoadProject = (async () => ({}) as Awaited<ReturnType<typeof loadProject>>) as unknown as typeof loadProject;
  // 只换两样：run 必须原样保留。 / Swap only two: run must survive untouched.
  setMainDeps({ loadProject: fakeLoadProject, createSandbox: fakeSandbox });
  expect(mainDeps.loadProject).toBe(fakeLoadProject);
  expect(mainDeps.createSandbox).toBe(fakeSandbox);
  expect(mainDeps.run).toBe(sandcastle.run);

  resetMainDeps();
  expect(mainDeps.loadProject).toBe(loadProject);
  expect(mainDeps.createSandbox).toBe(sandcastle.createSandbox);
  expect(mainDeps.run).toBe(sandcastle.run);
});
