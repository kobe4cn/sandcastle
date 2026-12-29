// main.ts 的最小依赖注入接缝（集成测试用）：默认值就是生产的实现，测试经 setMainDeps 换成假件，生产行为不变。
// 只收 main.ts 直接调、而测试里必须替换的三样：读项目配置、建沙箱、prep 的顶层 agent 运行。
// 注意 main.ts 是带顶层 await 的脚本模块（src/cli.ts 动态 import），这里不加任何会随测试残留的状态之外的东西：
// setMainDeps 只整体替换对象的属性，resetMainDeps 恢复默认，两个都不返回新对象（main.ts 在启动时解构一次）。
// The minimal dependency-injection seam for main.ts (for the integration tests): the defaults are the production
// implementations; tests swap in fakes with setMainDeps and production behavior is unchanged. It only carries the
// three things main.ts calls directly that tests must replace: loading the project config, creating a sandbox, and
// prep's top-level agent run. main.ts is a script module with top-level await (dynamically imported by src/cli.ts),
// so nothing lives here beyond the swappable state: setMainDeps replaces properties on the one object and
// resetMainDeps restores the defaults — neither returns a new object (main.ts binds the object once at startup).

import * as sandcastle from "@ai-hero/sandcastle";
import { loadProject } from "./profile.ts";

/** main.ts 可替换的依赖：默认全是生产实现。 / main.ts's replaceable dependencies; every default is the production implementation. */
export const mainDeps: {
  loadProject: typeof loadProject;
  createSandbox: typeof sandcastle.createSandbox;
  run: typeof sandcastle.run;
} = {
  loadProject,
  createSandbox: sandcastle.createSandbox,
  run: sandcastle.run,
};

/**
 * 测试用：整体替换一部分依赖（只覆盖传了的键，其余保持原值）。 / For tests: replace part of the dependencies (only the given keys are overwritten).
 */
export function setMainDeps(partial: Partial<Pick<typeof mainDeps, "loadProject" | "createSandbox" | "run">>): void {
  Object.assign(mainDeps, partial);
}

/**
 * 测试用：恢复全部默认实现。 / For tests: restore every default implementation.
 */
export function resetMainDeps(): void {
  mainDeps.loadProject = loadProject;
  mainDeps.createSandbox = sandcastle.createSandbox;
  mainDeps.run = sandcastle.run;
}
