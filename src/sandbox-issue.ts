// 要不要把议题号作为第二参数传给沙箱工厂（#1257，#545 的 ECS 先例推广到远端可回收工厂）：ECS 工厂把它进 RunTask 的
// sandpipe.issue 标签（`sandpipe preview` 按议题号反查任务用），带回收口（listOwned / reclaim）的远端工厂把它打进
// sandpipe.issue 标签（`sandpipe gc` 判回收用）；用户自定义的普通工厂不认识第二参数，不传——别的沙箱塞了也没人读。
// 判断抽成纯函数是因为 sandboxFor 定义在 main.ts（有顶层 await，没法直接单测）；本模块只从 ecs.ts / gc.ts import，
// 不能 import main.ts（main.ts 是顶层模块，反向依赖会成环）。
// Whether to hand the issue number to the sandbox factory as a second argument (#1257, generalizing #545's ECS
// precedent to remotely reclaimable factories): the ECS factory feeds it into RunTask's sandpipe.issue tag (for
// `sandpipe preview` to look a task up by issue), and a factory carrying the reclaim port (listOwned / reclaim)
// stamps it as the sandpipe.issue tag (`sandpipe gc` judges reclaiming by it); a user's plain custom factory doesn't
// know the second argument, so none is passed — nothing else would read it anyway. The judgment is a pure function
// because sandboxFor lives in main.ts (top-level await, not directly unit-testable); this module imports only from
// ecs.ts / gc.ts and must not import main.ts (a top-level module — depending back on it would cycle).
import { remoteReclaimerOf } from "./gc.ts";
import { ecsInfoOf } from "./sandbox/ecs.ts";

/**
 * issue 给了、且沙箱带 ECS 标记或工厂带远端回收口时返回真，并把 issue 收窄成 string（类型谓词让调用方直接传
 * `{ issue }`）。ECS 一侧照旧看项目配置里的沙箱（标记打在 project.sandbox 的包装层上）；远端一侧看实际被调用的
 * 工厂（比如补救路径传的 project.remedySandbox——默认沙箱项目的补救工厂不带回收口，照旧不传）。
 * True — narrowing issue to string — when one was given and the sandbox carries the ECS marker or the factory the
 * remote-reclaim port (the type predicate lets callers pass `{ issue }` directly). The ECS side still reads the
 * project-configured sandbox (the marker sits on the project.sandbox wrapper); the remote side reads the factory
 * actually being called (say the remedy path's project.remedySandbox — the default-sandbox remedy factory carries no
 * reclaim port, so nothing is passed there either).
 */
export function passesIssue(sandbox: unknown, factory: unknown, issue: string | undefined): issue is string {
  return issue !== undefined && (ecsInfoOf(sandbox) !== undefined || remoteReclaimerOf(factory) !== undefined);
}
