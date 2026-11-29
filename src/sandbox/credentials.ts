// 阶段凭据允许清单的纯逻辑（S05d1、#253，#239 维护者决定）：runPolicy.credentials.allow 列出每个阶段能拿到
// 哪些凭据键，这里只做计算——凭据全集（.sandcastle/.env 的键 ∪ Claude 的两个凭据键 ∪ forge token 键）由调用方
// 传入，本模块不读文件、也不 import src/models.ts，避免循环依赖。阶段集合在 models.ts 的 PHASES 上加 gate
//（门槛、rebase 后的 typecheck 和 main 兜底检查都算 gate），刻意不写回 PHASES——那会要求 models.json 配 phases.gate。
// 本片只解析和计算，不改运行行为；从容器 env 清掉、按会话 / 按 exec 注入在 S05d2，doctor 展示在 S05d3。
//
// Pure logic for the per-phase credential allow-list (S05d1, #253, decided in #239): runPolicy.credentials.allow names
// which credential keys each phase may receive, and this module only computes — the caller passes the full credential
// set (keys of .sandcastle/.env ∪ the two Claude credential keys ∪ the forge token key). It reads no files and doesn't
// import src/models.ts, avoiding an import cycle. The phase set extends PHASES from models.ts with gate (the gate run,
// the post-rebase typecheck and main's fallback checks all count as gate) and deliberately stays out of PHASES, which
// would require models.json to configure phases.gate. This slice only parses and computes, changing no runtime
// behavior; removing keys from the container env and injecting per session / per exec lands in S05d2, the doctor view
// in S05d3.
import type { ResolvedRunPolicy } from "./policy.ts";

/** 能拿到凭据的阶段：models.ts 的 PHASES 加 gate（门槛不是 agent 阶段）。 / Phases that can hold credentials: PHASES from models.ts plus gate (the gate run isn't an agent phase). */
export const CREDENTIAL_PHASES = ["prep", "implement", "review", "revise", "fix", "rebase", "re-review", "gate"] as const;

/** 一个凭据阶段。 / One credential phase. */
export type CredentialPhase = (typeof CREDENTIAL_PHASES)[number];

/** 每个阶段的允许键，加容器级 env 可留的键。 / The allowed keys per phase, plus the keys that may stay in the container-level env. */
export interface PhaseCredentials {
  byPhase: Record<CredentialPhase, string[]>;
  containerKeys: string[];
}

/**
 * 算每个阶段的允许键和容器级 env 可留的键（严格允许清单，#239 决定评论）：
 * allow 里写了的阶段只拿清单里列的、也在全集内的键；没写的阶段拿全集；不配清单时每个阶段都是全集。
 * 容器级 env 只能留所有阶段都允许的键——install 的 onSandboxReady 由库执行、没有 stdin 注入，只能拿到它们。
 * 清单里列了全集之外的键：忽略、不报错（doctor 在 S05d3 里列实际拿到的键）。所有键列表都排序、去重。
 * Compute the allowed keys per phase and the keys that may stay in the container-level env (the strict allow-list
 * from the #239 decision): a phase written in allow gets only the listed keys that exist in the full set; an
 * unwritten phase gets the full set; with no list configured every phase gets the full set. The container-level env
 * may keep only keys that every phase allows — install's onSandboxReady runs inside the library with no stdin
 * injection, so it can only get those. Keys listed but outside the full set are ignored without an error (doctor
 * lists the actually granted keys in S05d3). Every returned list is sorted and deduped.
 */
export function phaseCredentials(policy: ResolvedRunPolicy, allKeys: string[]): PhaseCredentials {
  const full = [...new Set(allKeys)].sort();
  const allow = policy.credentials?.allow;
  const byPhase = {} as Record<CredentialPhase, string[]>;
  for (const phase of CREDENTIAL_PHASES) {
    const listed = allow?.[phase];
    byPhase[phase] = listed === undefined ? [...full] : full.filter((key) => listed.includes(key));
  }
  return {
    byPhase,
    // 交集就够：没写的阶段是全集、不收窄，所以只需要过一遍写了的阶段（byPhase 全是 full 的子集）。
    // The intersection suffices: an unwritten phase is the full set and narrows nothing, so filtering through the
    // written phases alone is enough (every byPhase list is a subset of full).
    containerKeys: full.filter((key) => CREDENTIAL_PHASES.every((phase) => byPhase[phase].includes(key))),
  };
}
