// 沙箱运行策略 runPolicy（S01a，#204）：用户在 sandcastle.config.ts 里配沙箱跑 agent 的资源、超时、挂载和网络，
// 这里做形状校验并填上默认值。不配 runPolicy 等于 { mode: "compat" }，行为与现在完全一致。
// 本片只解析和报告，不施加任何限制；之后的分片（资源限额、挂载、网络）在这里扩展并在 lifecycle 消费（ADR 0008）。
// 只校验 runPolicy 这一个对象（含子对象）的未知字段，不动 ProjectProfile 的其余部分——否则已有项目会报错。
//
// The sandbox run policy runPolicy (S01a, #204): the project configures resources, timeouts, mounts and network for sandboxed agents,
// and this module validates the shape and fills in defaults. An unset runPolicy equals { mode: "compat" } — exactly today's behavior.
// This slice only parses and reports; later slices (resource limits, mounts, network) extend it here and are consumed by lifecycle (ADR 0008).
// Unknown fields are checked only within runPolicy and its sub-objects, never across the rest of ProjectProfile — existing projects must keep loading.
import { CONFIG_FILE } from "../profile.ts";
import { t } from "../term.ts";

/** 运行模式：compat 照现在的行为跑（默认），enforce 按 ResolvedRunPolicy 施加限制（后续分片实现）。 / Run mode: compat keeps today's behavior (default); enforce applies the resolved policy (later slices). */
export type RunMode = "compat" | "enforce";

/**
 * 用户在配置里写的运行策略（#204）：全部可选，不配等于 { mode: "compat" }。
 * cpus 允许正小数，其余数值字段要是正整数。
 * The run policy as written in the config (#204): everything optional; unset equals { mode: "compat" }.
 * cpus accepts positive decimals; the other numeric fields must be positive integers.
 */
export interface RunPolicy {
  mode?: RunMode;
  resources?: { cpus?: number; memoryMb?: number; pids?: number };
  timeouts?: { commandS?: number; stageS?: number; ticketS?: number };
  mounts?: { mode?: "default" | "minimal" };
  network?: { mode?: "default" | "internal" };
}

/**
 * 解析后的运行策略：mode 已填默认值 "compat"，其余保持可选（没配的子字段是 undefined）。
 * main.ts 只消费这个（Project.runPolicy）。
 * The resolved run policy: mode defaults to "compat", everything else stays optional (unset sub-fields are undefined).
 * main.ts consumes only this (Project.runPolicy).
 */
export type ResolvedRunPolicy = Omit<RunPolicy, "mode"> & { mode: RunMode };

/**
 * 校验并解析 runPolicy：不合法时抛带 `sandcastle.config.ts：` 前缀和字段路径的配置错误
 * （写法照 profile.ts 的 resolveAgentApp），run / doctor 启动前就会报出来。
 * Validates and resolves runPolicy: an invalid value throws a config error prefixed `sandcastle.config.ts: `
 * naming the field path (mirroring resolveAgentApp in profile.ts), surfacing before run / doctor starts.
 */
export function resolveRunPolicy(raw: unknown): ResolvedRunPolicy {
  if (raw === undefined) return { mode: "compat" };
  const bad = (message: string): never => {
    throw new Error(`${CONFIG_FILE}${t("：", ": ")}${message}`);
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) bad(t("runPolicy 要是对象", "runPolicy must be an object"));

  // 只查 runPolicy 自己（含子对象）的未知键，键序无关。
  // Unknown keys are checked only within runPolicy and its sub-objects; key order doesn't matter.
  const onlyKeys = (at: string, value: unknown, allowed: readonly string[]): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return bad(t(`${at} 要是对象`, `${at} must be an object`));
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) bad(t(`${at}.${key} 是未知字段`, `${at}.${key} is an unknown field`));
    }
    return value as Record<string, unknown>;
  };
  const int = (at: string, value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return bad(t(`${at} 要是正整数`, `${at} must be a positive integer`));
    return value;
  };
  const num = (at: string, value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return bad(t(`${at} 要是正数（允许小数）`, `${at} must be a positive number (decimals allowed)`));
    return value;
  };
  const oneOf = <T extends string>(at: string, value: unknown, options: readonly T[]): T | undefined => {
    if (value === undefined) return undefined;
    const names = options.map((o) => `"${o}"`).join(t(" 或 ", " or "));
    if (typeof value !== "string" || !options.some((o) => o === value)) return bad(t(`${at} 只能是 ${names}`, `${at} must be ${names}`));
    return value as T;
  };

  const p = onlyKeys("runPolicy", raw, ["mode", "resources", "timeouts", "mounts", "network"]);
  const mode = oneOf("runPolicy.mode", p.mode, ["compat", "enforce"]);
  const resources = p.resources === undefined ? undefined : onlyKeys("runPolicy.resources", p.resources, ["cpus", "memoryMb", "pids"]);
  const timeouts = p.timeouts === undefined ? undefined : onlyKeys("runPolicy.timeouts", p.timeouts, ["commandS", "stageS", "ticketS"]);
  const mounts = p.mounts === undefined ? undefined : onlyKeys("runPolicy.mounts", p.mounts, ["mode"]);
  const network = p.network === undefined ? undefined : onlyKeys("runPolicy.network", p.network, ["mode"]);

  return {
    mode: mode ?? "compat",
    resources: resources && {
      cpus: num("runPolicy.resources.cpus", resources.cpus),
      memoryMb: int("runPolicy.resources.memoryMb", resources.memoryMb),
      pids: int("runPolicy.resources.pids", resources.pids),
    },
    timeouts: timeouts && {
      commandS: int("runPolicy.timeouts.commandS", timeouts.commandS),
      stageS: int("runPolicy.timeouts.stageS", timeouts.stageS),
      ticketS: int("runPolicy.timeouts.ticketS", timeouts.ticketS),
    },
    mounts: mounts && { mode: oneOf("runPolicy.mounts.mode", mounts.mode, ["default", "minimal"]) },
    network: network && { mode: oneOf("runPolicy.network.mode", network.mode, ["default", "internal"]) },
  };
}
