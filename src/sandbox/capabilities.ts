// 沙箱能力三态检查（S01b，#230、#204 决定评论第 4 条、ADR 0008）：runPolicy 里配了的每一项，按当前 provider
// 分三态——已实施（implemented）、不支持（unsupported）、未验证（unverified）。默认 Podman 上 idle 超时、
// 资源三项（S02，#205）、时长三项（S03，#206）、mounts.mode（S04a，#218）、network.mode（S04b，#219）和 credentials.allow / credentials.deny
//（S05d2，#254；deny 是 S05d5a、#308）已实施，其余配了的项算不支持；自定义 sandbox 一律算未验证
//（credentials.allow / deny 也不例外：自定义 provider 的 exec 不保证支持 stdin 注入）。
// ECS 沙箱（#510，ADR 0015「能力档位」）是自定义 sandbox 的一种，但带 ecs 标记（ecs.ts 的 EcsInfo）：cpus / memoryMb
// 先经 fargateSize 换算成期望的 Fargate 组合再比对（自动注册的任务定义存的就是取整后的组合，#498），任务定义的
// cpuUnits / memoryMiB 与组合都相等才双双 implemented（RunTask 不传覆盖，任务拿到的是任务定义里的值；只配一项时
// 另一项按 fargateSize 的默认值参与比对），否则双双 unsupported（fail-closed）；stageS / ticketS implemented
//（deadline 取消 → close → StopTask）、commandS implemented（#515：exec 超时中断 /exec、执行服务 SIGKILL 进程组、
// 返回 124）；network.mode internal implemented（#556，E3b-2：任务进私有子网和 internal 安全组、不配公网 IP，
// 出口经宿主机白名单代理）；pids（任务里没有 pids 限额）unsupported；mounts / credentials 照自定义 provider 的规则
// unverified。isolation.services 只在
// ECS 下产生一条（值是声明的服务名，逗号分隔），implemented——#544 起服务注册成同任务辅助容器（健康检查、主容器
// dependsOn HEALTHY，ADR 0011 经 #543 修订的 ECS 例外）。
// enforce 模式下出现非已实施项，run 在开任何会话之前拒绝启动
//（main.ts 调 checkCapabilities / blockingCapabilities，抛 formatBlocking 的结果）；compat 模式（默认、不配）不拦，
// 医生（#231）与 main 共用 formatBlocking 展示同一份文案。资源限额、挂载、网络真正施加后在这里改状态判定。
//
// Sandbox capability tri-state check (S01b, #230, #204 decided comment item 4, ADR 0008): every configured runPolicy
// field is classified per the current provider as implemented, unsupported or unverified. On the default Podman the idle
// timeout, the three resource fields (S02, #205), the three time limits (S03, #206), mounts.mode (S04a, #218), network.mode (S04b, #219) and
// credentials.allow / credentials.deny (S05d2, #254; deny is S05d5a, #308) are implemented and any other configured field is
// unsupported; with a custom sandbox everything is unverified (credentials.allow / deny included: a custom provider's
// exec isn't guaranteed to support stdin injection).
// The ECS sandbox (#510, ADR 0015 "capability tiers") is a custom sandbox that carries the ecs marker (EcsInfo in ecs.ts):
// cpus / memoryMb first convert through fargateSize into the expected Fargate combination before comparing (the
// auto-registered task definition stores exactly that rounded combination, #498); both count as implemented only when the
// definition's cpuUnits / memoryMiB equal the combination (RunTask passes no overrides, so the task gets the definition's
// values; with only one configured the other compares against fargateSize's default), otherwise both are unsupported
// (fail-closed); stageS / ticketS are implemented (the deadline cancels → close → StopTask) and so is commandS (#515:
// on timeout exec aborts /exec, the exec service SIGKILLs the process group and 124 comes back); network.mode internal
// is implemented (#556, E3b-2: the task goes into the private subnets and the internal security group with no public
// IP, egress via the host allow-list proxy); pids (no pid limit
// inside the task) is unsupported; mounts / credentials stay
// unverified under the custom-provider rule. isolation.services appears only under ECS (the value is the declared service
// names, comma-separated) as implemented — since #544 the services register as same-task sidecars (health checks, the main
// container's dependsOn HEALTHY — ADR 0011's ECS exception as revised by #543).
// Under enforce a non-implemented item makes run refuse to start before any session opens (main.ts calls
// checkCapabilities / blockingCapabilities and throws formatBlocking's result); compat mode (the default, and unset)
// doesn't block — doctor (#231) and main share formatBlocking for the same wording. Once resource limits, mounts and
// network are actually enforced, their status rules change here (network.mode since S04b, #219).
import type { ResolvedRunPolicy } from "./policy.ts";
import { fargateSize } from "./ecs-image.ts";
import { t } from "../term.ts";

/** 能力三态：已实施 / 不支持 / 未验证。 / Capability tri-state: implemented / unsupported / unverified. */
export type CapabilityStatus = "implemented" | "unsupported" | "unverified";

/** 一项运行策略的落实情况：key 是字段路径（如 resources.memoryMb），value 是配置里的值。 / How one run-policy field is honored: key is the field path (e.g. resources.memoryMb), value the configured one. */
export interface CapabilityReport {
  key: string;
  value: string;
  status: CapabilityStatus;
}

/**
 * 按当前 provider 给 runPolicy 每一项分三态：timeouts.idle 总是 implemented（值取 agentIdleTimeoutS），
 * 其余只列配了的项（值 !== undefined 才算配；mounts.mode / network.mode 为 "default" 等于没配）。
 * 默认 Podman 上资源三项（cpus / memoryMb / pids）、时长三项（commandS / stageS / ticketS）、mounts.mode、network.mode 和
 * credentials.allow / credentials.deny（S05d5a、#308）算 implemented、其余配了的项算 unsupported；ctx.customSandbox 为真（自带 sandbox provider）算 unverified——
 * 自定义 provider 有没有施加这些限制，沙箱库不知道，只能留给 #231 的 doctor 逐项核对（credentials.allow / deny 也是：
 * 它的 exec 不保证支持 stdin 注入）。ctx.ecs 存在（#510，ECS 标记）时先按 ECS 的规则判：cpus / memoryMb 先经 fargateSize
 * 换算成期望组合（只配一项时另一项用默认值），任务定义的 cpuUnits / memoryMiB 与组合都相等才双双 implemented、
 * 否则双双 unsupported，stageS / ticketS / commandS implemented（commandS：exec 超时中断 /exec、执行服务 SIGKILL 进程组、返回 124，#515），
 * pids unsupported，其余照自定义 provider 的规则 unverified；ctx.services 非空时追加一条 isolation.services
 * （值是服务名，逗号分隔）算 implemented（#544：同任务辅助容器，ADR 0011 经 #543 修订的 ECS 例外）。
 * Classify every runPolicy field per the current provider: timeouts.idle is always implemented (the value is
 * agentIdleTimeoutS); the rest are listed only when configured (value !== undefined; mounts.mode / network.mode
 * "default" counts as unset). On the default Podman the three resource fields (cpus / memoryMb / pids), the three time limits (commandS / stageS / ticketS), mounts.mode, network.mode and credentials.allow / credentials.deny (S05d5a, #308) are implemented and other configured fields unsupported; all are unverified when
 * ctx.customSandbox is set (a custom sandbox provider) — whether it enforces them is unknown to us and is left
 * for doctor (#231) to check item by item (credentials.allow / deny too: its exec isn't guaranteed to support stdin injection).
 * When ctx.ecs is present (the ECS marker, #510) the ECS rules go first: cpus / memoryMb first convert through
 * fargateSize into the expected combination (an unset one compares against its default) and both are implemented only
 * when the definition's cpuUnits / memoryMiB equal that combination, otherwise both unsupported; stageS / ticketS /
 * commandS are implemented (commandS: on timeout exec aborts /exec, the exec service SIGKILLs the process group and
 * 124 comes back, #515); pids is unsupported; the rest stay unverified per the custom-provider rule. A non-empty
 * ctx.services appends one isolation.services entry (the service names, comma-separated) as implemented (#544: same-task
 * sidecars, ADR 0011's ECS exception as revised by #543).
 */
export function checkCapabilities(
  policy: ResolvedRunPolicy,
  ctx: { customSandbox: boolean; agentIdleTimeoutS: number; ecs?: { cpuUnits?: number; memoryMiB?: number }; services?: string[] },
): CapabilityReport[] {
  const configured: [string, unknown][] = [
    ["resources.cpus", policy.resources?.cpus],
    ["resources.memoryMb", policy.resources?.memoryMb],
    ["resources.pids", policy.resources?.pids],
    ["timeouts.commandS", policy.timeouts?.commandS],
    ["timeouts.stageS", policy.timeouts?.stageS],
    ["timeouts.ticketS", policy.timeouts?.ticketS],
    ["mounts.mode", policy.mounts?.mode],
    ["network.mode", policy.network?.mode],
  ];
  // S02（#205）：默认 Podman 上 cpus / memoryMb / pids 已经施加（profile.ts 的 defaultSandbox，2026-11-29 podman inspect 和压力测试实测）。
  // S03（#206）：三项时长也已施加（commandS 在 sandbox/podman.ts 杀进程组，stageS / ticketS 在 sandbox/deadline.ts 取消并停容器，2026-11-29 真实容器实测）。
  // S02 (#205): on the default Podman cpus / memoryMb / pids are applied (defaultSandbox in profile.ts; verified 2026-11-29 with podman inspect and stress tests).
  // S03 (#206): the three time limits are applied too (commandS kills the process group in sandbox/podman.ts; stageS / ticketS cancel and stop the container in sandbox/deadline.ts; verified 2026-11-29 on real containers).
  // S04a（#218）：mounts.mode minimal 也已施加（sandbox/mounts.ts 的 planMounts，2026-11-29 真实容器实测）。
  // S04a (#218): mounts.mode minimal is applied too (planMounts in sandbox/mounts.ts; verified 2026-11-29 on real containers).
  // S05d2（#254）：credentials.allow 也已接线——main.ts 把被任一阶段排除的键在容器级 env 覆盖成空串，会话和门槛
  //（含 rebase 后的 typecheck、main 兜底）按阶段从 stdin 注入允许的键、env -u 其余（models.ts 的 agentFor、shell.ts 的 stdinEnv）。
  // S05d2 (#254): credentials.allow is wired too — main.ts overrides keys excluded by any phase with empty strings in the
  // container-level env, and sessions and gates (the post-rebase typecheck and main's fallback included) inject the
  // allowed keys per phase over stdin and env -u the rest (agentFor in models.ts, stdinEnv in shell.ts).
  const onPodman = new Set(["resources.cpus", "resources.memoryMb", "resources.pids", "timeouts.commandS", "timeouts.stageS", "timeouts.ticketS", "mounts.mode", "network.mode", "credentials.allow", "credentials.deny"]);
  // ECS 的规则（#510，decided 评论 1 / 2 / 4）：放在 customSandbox 分支前面——ECS 下 customSandbox 也是 true。
  // The ECS rules (#510, decided comments 1 / 2 / 4): they precede the customSandbox branch — customSandbox is true under
  // ECS too.
  // #510 打回：不能拿配置值与任务定义完全相等比对——自动注册的任务定义存的是 fargateSize 向上取整后的合法组合
  //（#498：memoryMb 3000 → 3072、cpus 1.5 → 2048 单位），取整过的配置会被误判 unsupported、enforce 下拒跑。先换算出
  // 期望组合，cpuUnits / memoryMiB 都与之相等，cpus / memoryMb 两项才双双 implemented——Fargate 的 CPU / 内存是一对
  // 耦合的组合，分不出谁单独被落实；只配一项时另一项传 undefined，由 fargateSize 补默认值。标记缺了或换算越界
  //（配置超 Fargate 上限会抛错）比不了，都按 unsupported（fail-closed）；自动注册路径照旧在 ensureTaskDefinition
  // 里抛出带原因的报错。
  // #510 re-review: the configured values must not compare for exact equality against the definition — the
  // auto-registered definition stores the combination fargateSize rounded up to (#498: memoryMb 3000 → 3072,
  // cpus 1.5 → 2048 units), so a rounded config would misjudge unsupported and block under enforce. Convert to the
  // expected combination first; cpus / memoryMb both turn implemented only when cpuUnits / memoryMiB equal it —
  // Fargate's cpu / memory are one coupled combination, so neither item is honored alone; with only one configured the
  // other passes undefined and fargateSize fills its default. A missing marker or an out-of-range conversion (a config
  // beyond Fargate's limits throws) can't compare and counts as unsupported (fail-closed); the auto-registration path
  // still throws its explained error from ensureTaskDefinition.
  // #556（E3b-2）：network.mode internal 也实施了——RunTask 改走私有子网和 internal 任务安全组、不配公网 IP，任务
  // 的出口经宿主机白名单代理（HTTP(S)_PROXY 指向控制进程）；mode 为 "default" 时 151 行的过滤本来就不产生条目。
  // #556 (E3b-2): network.mode internal is enforced too — RunTask switches to the private subnets and the internal
  // task security group with no public IP, and the task's egress goes through the host allow-list proxy (HTTP(S)_PROXY
  // pointing at the control process); with mode "default" the filter at line 151 yields no entry anyway.
  const onEcs = new Set(["timeouts.stageS", "timeouts.ticketS", "timeouts.commandS", "network.mode"]);
  let ecsResourcesOk: boolean | undefined;
  if (ctx.ecs) {
    try {
      const want = fargateSize(policy.resources?.cpus, policy.resources?.memoryMb);
      ecsResourcesOk = ctx.ecs.cpuUnits === want.cpu && ctx.ecs.memoryMiB === want.memory;
    } catch {
      ecsResourcesOk = false;
    }
  }
  const statusOf = (key: string): CapabilityStatus => {
    if (ctx.ecs) {
      if (key === "resources.cpus" || key === "resources.memoryMb") return ecsResourcesOk ? "implemented" : "unsupported";
      if (onEcs.has(key)) return "implemented";
      if (key === "resources.pids") return "unsupported";
    }
    return ctx.customSandbox ? "unverified" : onPodman.has(key) ? "implemented" : "unsupported";
  };
  // credentials.allow / credentials.deny 的值一栏列配了的阶段名（留空等于没配，不产生条目，照 mounts.mode "default" 的先例）；
  // 两份清单走同一条注入路径，deny 的状态判定与 allow 完全一样（S05d5a、#308）；自定义 sandbox 走 statusOf 的
  // unverified——注入靠 exec 的 stdin，自定义 provider 不保证支持。
  // credentials.allow / credentials.deny's value column lists the configured phases (an empty list equals unset and
  // yields no entry, following the mounts.mode "default" precedent); both lists ride the same injection path, so deny's
  // status rule is exactly allow's (S05d5a, #308); a custom sandbox goes through statusOf's unverified — the injection
  // relies on exec's stdin, which a custom provider isn't guaranteed to support.
  const allowPhases = policy.credentials?.allow ? Object.keys(policy.credentials.allow) : [];
  const denyPhases = policy.credentials?.deny ? Object.keys(policy.credentials.deny) : [];
  return [
    { key: "timeouts.idle", value: String(ctx.agentIdleTimeoutS), status: "implemented" },
    ...configured
      .filter(([key, value]) => value !== undefined && !(value === "default" && (key === "mounts.mode" || key === "network.mode")))
      .map(([key, value]) => ({ key, value: String(value), status: statusOf(key) })),
    ...(allowPhases.length > 0 ? [{ key: "credentials.allow", value: allowPhases.join(","), status: statusOf("credentials.allow") }] : []),
    ...(denyPhases.length > 0 ? [{ key: "credentials.deny", value: denyPhases.join(","), status: statusOf("credentials.deny") }] : []),
    // isolation.services 只在 ECS 下产生（#510，decided 评论 3）：#544 起服务注册成同任务的辅助容器（健康检查、主容器
    // dependsOn HEALTHY，ADR 0011 经 #543 修订的 ECS 例外），算 implemented；给了自己的 taskDefinition 又配服务在
    // resolveProject 报错（进不到这里）。
    // isolation.services appears only under ECS (#510, decided comment 3): since #544 the services register as same-task
    // sidecars (health checks, the main container's dependsOn HEALTHY — ADR 0011's ECS exception as revised by #543), so it
    // counts as implemented; a caller-supplied taskDefinition plus services errors out in resolveProject (never reaching here).
    ...(ctx.ecs && ctx.services?.length ? [{ key: "isolation.services", value: ctx.services.join(","), status: "implemented" as const }] : []),
  ];
}

/**
 * enforce 模式下返回非 implemented 的项（run 据此拒绝启动）；compat 模式返回空列表、不拦。
 * Under enforce, return the non-implemented items (run refuses to start on them); compat returns an empty list.
 */
export function blockingCapabilities(policy: ResolvedRunPolicy, reports: CapabilityReport[]): CapabilityReport[] {
  return policy.mode === "enforce" ? reports.filter((r) => r.status !== "implemented") : [];
}

/** 三态的文字，main 和 doctor 共用。 / The tri-state wording, shared by main and doctor. */
export const statusWord = (status: CapabilityStatus): string => {
  switch (status) {
    case "unsupported":
      return t("不支持", "unsupported");
    case "unverified":
      return t("未验证", "unverified");
    default:
      return t("已实施", "implemented");
  }
};

/**
 * 把阻断项排成多行文案：第一行总述（cli 的 crashed 通知只取它），后面每项一行写 key = value：状态，
 * 最后一行提示改成 compat 或删掉这些项。main（#230）和 doctor（#231）共用。
 * Render the blocking items as multiple lines: an opening line (all the cli's crashed notification takes), one
 * `key = value: status` line per item, and a closing hint to switch to compat or remove the fields.
 * Shared by main (#230) and doctor (#231).
 */
export function formatBlocking(reports: CapabilityReport[]): string {
  const n = reports.length;
  return [
    t(
      `runPolicy 为 enforce，但有 ${n} 项运行策略落实不了，拒绝启动`,
      `runPolicy is enforce, but ${n} run policy ${n === 1 ? "item" : "items"} can't be honored — refusing to start`,
    ),
    ...reports.map((r) => `${r.key} = ${r.value}${t("：", ": ")}${statusWord(r.status)}`),
    t('把 runPolicy.mode 改成 "compat"，或删掉上面这些配置项再启动', 'Set runPolicy.mode to "compat", or remove the fields above before starting'),
  ].join("\n");
}
