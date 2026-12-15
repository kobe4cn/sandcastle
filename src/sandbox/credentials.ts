// 阶段凭据清单的纯逻辑（S05d1、#253，#239 维护者决定；deny 是 S05d5a、#268 决定 3-a）：runPolicy.credentials.allow
// 列出每个阶段能拿到哪些凭据键，deny 反向收窄（从本该拿到的键里再去掉列出的键），这里只做计算——凭据全集
//（.sandcastle/.env 的键 ∪ Claude 的两个凭据键 ∪ forge token 键）由调用方
// 传入，本模块不读文件、也不 import src/models.ts，避免循环依赖。阶段集合在 models.ts 的 PHASES 上加 gate
//（门槛、rebase 后的 typecheck 和 main 兜底检查都算 gate），刻意不写回 PHASES——那会要求 models.json 配 phases.gate。
// 本片只解析和计算，不改运行行为；从容器 env 清掉、按会话 / 按 exec 注入在 S05d2，doctor 展示在 S05d3。
//
// Pure logic for the per-phase credential lists (S05d1, #253, decided in #239; deny is S05d5a, #268 decision 3-a):
// runPolicy.credentials.allow names which credential keys each phase may receive, deny narrows the other way (removing
// the listed keys from what a phase would otherwise get), and this module only computes — the caller passes the full credential
// set (keys of .sandcastle/.env ∪ the two Claude credential keys ∪ the forge token key). It reads no files and doesn't
// import src/models.ts, avoiding an import cycle. The phase set extends PHASES from models.ts with gate (the gate run,
// the post-rebase typecheck and main's fallback checks all count as gate) and deliberately stays out of PHASES, which
// would require models.json to configure phases.gate. This slice only parses and computes, changing no runtime
// behavior; removing keys from the container env and injecting per session / per exec lands in S05d2, the doctor view
// in S05d3.
import type { ResolvedRunPolicy } from "./policy.ts";

/** 能拿到凭据的阶段：models.ts 的 PHASES 加 gate（门槛不是 agent 阶段）。 / Phases that can hold credentials: PHASES from models.ts plus gate (the gate run isn't an agent phase). */
export const CREDENTIAL_PHASES = ["prep", "implement", "verify", "review", "revise", "fix", "rebase", "re-review", "accept", "gate"] as const;

/** 一个凭据阶段。 / One credential phase. */
export type CredentialPhase = (typeof CREDENTIAL_PHASES)[number];

/**
 * 已知平台的 token 键（#713、ADR 0017「验收会话不拿任何平台 token」）：accept 阶段无条件全部去掉——`.env` 里若同时
 * 放了别的平台 token（GitHub 项目里还有 `GITHUB_TOKEN`、`GITLAB_TOKEN`…），也不能进验收会话，allow 清单列了也加不
 * 回来。自定义 forge 的 tokenEnv 可能不在其中，由调用方另传（acceptCredentials 的第三个参数、main 的容器级清空）。
 * Token keys of known platforms (#713, ADR 0017 "an acceptance session gets no platform token"): the accept phase
 * unconditionally drops them all — a `.env` that also holds another platform's token (`GITHUB_TOKEN`, `GITLAB_TOKEN`…
 * in a GitHub project) must not reach an acceptance session either, and an allow list cannot add them back. A custom
 * forge's tokenEnv may be absent from this list and is passed separately by the caller (acceptCredentials's third
 * argument, the container-level blanking in main).
 */
export const PLATFORM_TOKEN_KEYS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITLAB_TOKEN", "GL_TOKEN", "CI_JOB_TOKEN"] as const;

/** 每个阶段的允许键，加容器级 env 可留的键。 / The allowed keys per phase, plus the keys that may stay in the container-level env. */
export interface PhaseCredentials {
  byPhase: Record<CredentialPhase, string[]>;
  containerKeys: string[];
}

/**
 * 算每个阶段的允许键和容器级 env 可留的键（严格允许清单，#239 决定评论；deny 是 S05d5a、#268 决定 3-a）：
 * allow 里写了的阶段只拿清单里列的、也在全集内的键；没写的阶段拿全集；不配清单时每个阶段都是全集。
 * deny 里写了的阶段再从本该拿到的键（allow 算出的集合，没写 allow 就是全集）里去掉列出的键，deny 优先于 allow；
 * 列了本阶段根本拿不到的键等于没去掉——天然无效，和 allow 一样忽略、不报错。
 * verify 没写时继承 implement 的 allow / deny（ADR 0019，与 models.json 档案列表的回退同口径；verify 自己写了——含空数组——就不继承）。
 * 容器级 env 只能留所有阶段都允许的键——install 的 onSandboxReady 由库执行、没有 stdin 注入，只能拿到它们。
 * 清单里列了全集之外的键：忽略、不报错（doctor 在 S05d3 里列实际拿到的键）。所有键列表都排序、去重。
 * Compute the allowed keys per phase and the keys that may stay in the container-level env (the strict allow-list
 * from the #239 decision; deny is S05d5a, #268 decision 3-a): a phase written in allow gets only the listed keys that
 * exist in the full set; an unwritten phase gets the full set; with no list configured every phase gets the full set.
 * A phase written in deny further loses the listed keys from what it would otherwise get (the allow-computed set, or
 * the full set without allow) — deny wins over allow; a key the phase wouldn't get anyway removes nothing and is
 * ignored without an error, just like allow. verify, when unwritten, inherits implement's allow / deny (ADR 0019, the
 * same fallback as models.json's profile lists; verify's own entry — an empty array included — overrides it). The
 * container-level env may keep only keys that every phase allows — install's onSandboxReady runs inside the library
 * with no stdin injection, so it can only get those. Keys listed but outside the full set are ignored without an
 * error (doctor lists the actually granted keys in S05d3). Every returned list is sorted and deduped.
 */
export function phaseCredentials(policy: ResolvedRunPolicy, allKeys: string[]): PhaseCredentials {
  const full = [...new Set(allKeys)].sort();
  const allow = policy.credentials?.allow;
  const deny = policy.credentials?.deny;
  const byPhase = {} as Record<CredentialPhase, string[]>;
  for (const phase of CREDENTIAL_PHASES) {
    // verify 没写自己的清单就沿用 implement 的（ADR 0019）：空数组是「写了」，?? 只在 undefined 时回退。
    // verify reuses implement's entry when its own is unwritten (ADR 0019): an empty array counts as written; ?? falls back only on undefined.
    const listed = phase === "verify" ? allow?.verify ?? allow?.implement : allow?.[phase];
    const banned = phase === "verify" ? deny?.verify ?? deny?.implement : deny?.[phase];
    byPhase[phase] = (listed === undefined ? [...full] : full.filter((key) => listed.includes(key)))
      // deny 在 allow 之后收窄（S05d5a、#268 决定 3-a）：从本阶段已算出的键里再去掉列出的键，没写 deny 就原样保留。
      // deny narrows after allow (S05d5a, #268 decision 3-a): the listed keys are removed from what the phase already
      // gets; without a deny entry the list stays as is.
      .filter((key) => banned === undefined || !banned.includes(key));
  }
  return {
    byPhase,
    // 交集就够：没写的阶段是全集、不收窄，所以只需要过一遍写了的阶段（byPhase 全是 full 的子集）。
    // The intersection suffices: an unwritten phase is the full set and narrows nothing, so filtering through the
    // written phases alone is enough (every byPhase list is a subset of full).
    containerKeys: full.filter((key) => CREDENTIAL_PHASES.every((phase) => byPhase[phase].includes(key))),
  };
}

/**
 * accept 阶段的凭据清单（PR 验收 4b，#706；ADR 0017：验收会话不拿任何平台 token）：键来自全集（没配
 * runPolicy.credentials）或 byPhase.accept（配了清单），无论如何再去掉 forge 的 token 键和所有已知平台 token 键
 * （PLATFORM_TOKEN_KEYS，#713——.env 里同时放别的平台 token 也进不来），值按 fresh 现读组装——没有值的键是 ""
 * （agentFor 只 env -u、不注入，与 allowedCredentials 的口径一致）。token 键被去掉后 agentFor 对它 env -u，
 * agentApp 现签的安装 token 在 runAgent 里也不会签（accept 恒 undefined）。这是收紧不是放宽：清单里列了
 * token 键也换不回来，任何读不到 / 出错的情况都偏向「不给 token」。
 * The accept phase's credential list (PR acceptance 4b, #706; ADR 0017: an acceptance session gets no platform token):
 * the keys come from the full set (without runPolicy.credentials) or byPhase.accept (with the list), and the forge's
 * token key plus every known platform token key (PLATFORM_TOKEN_KEYS, #713 — another platform's token in .env stays
 * out too) are removed either way, the values assembled from a fresh read — a key without a value maps to "" (agentFor
 * only env -u's it, never injects, matching allowedCredentials). With the token key gone agentFor env -u's it, and the
 * installation token agentApp would mint isn't minted in runAgent (always undefined for accept). This tightens, never
 * relaxes: listing the token key in the list doesn't bring it back, and anything unreadable or failing leans towards
 * "no token".
 */
export function acceptCredentials(keys: readonly string[], fresh: Readonly<Record<string, string>>, tokenEnv: string | undefined): Record<string, string> {
  return Object.fromEntries(keys.filter((k) => k !== tokenEnv && !(PLATFORM_TOKEN_KEYS as readonly string[]).includes(k)).map((k) => [k, fresh[k] ?? ""]));
}

/**
 * 容器级 env 清空平台 token 用的键值对（#726，门槛与验收会话同一口径）：forge 的 tokenEnv 与
 * PLATFORM_TOKEN_KEYS 去重后（tokenEnv 可能已在常量里；undefined 不进结果）各映射成空串——自定义 forge 的
 * tokenEnv 可能不在常量里，两处并集才齐。门槛（blankToken 时）和验收会话的沙箱 env 都由它拼。
 * The key→"" pairs for blanking platform tokens in the container-level env (#726, the gate shares the acceptance
 * session's convention): the forge's tokenEnv deduped against PLATFORM_TOKEN_KEYS (tokenEnv may already be in the
 * constant; undefined never lands in the result), each mapped to "" — a custom forge's tokenEnv may be missing from
 * the constant, so the union of both is the complete set. Both the gate's (with blankToken) and the acceptance
 * session's sandbox env are built from it.
 */
export function blankedTokenEnv(tokenEnv: string | undefined): Record<string, string> {
  // undefined 先去掉再映射：Object.fromEntries 会把 [undefined, ""] 当成键 "undefined" 写进结果。
  // undefined is dropped before mapping: Object.fromEntries would turn [undefined, ""] into a literal "undefined" key.
  return Object.fromEntries([...new Set([tokenEnv, ...PLATFORM_TOKEN_KEYS])].filter((k): k is string => k !== undefined).map((k) => [k, ""]));
}

/**
 * 门槛命令注入的凭据键（#658，PR 验收的门槛；#720 验收意见 1）：byPhase.gate 的键，blankToken（验收来源）时
 * 照 acceptCredentials 无条件再去掉全部已知平台 token 键（forge 的 tokenEnv 加 PLATFORM_TOKEN_KEYS，#726）——
 * 配了 runPolicy.credentials 且 gate 没写 allow 时 byPhase.gate 是全集、含这些键，只清容器级 env 挡不住
 * stdin 注入那层，PR 合进 base 的门槛代码会拿回平台 token（#653）。去掉后这些键在 gateCredentialCommand
 * （shell.ts）的 env -u 行里、不进 stdin。普通门槛（实现 / rebase / main 兜底）不传 blankToken，键逐字不变。
 * The credential keys a gate command injects (#658, the PR-acceptance gate; #720 acceptance review item 1):
 * byPhase.gate's keys, with every known platform token key (the forge's tokenEnv plus PLATFORM_TOKEN_KEYS, #726)
 * unconditionally removed again when blankToken (the acceptance source), like acceptCredentials — with
 * runPolicy.credentials configured and gate absent from allow, byPhase.gate is the full set including those keys,
 * and blanking only the container-level env doesn't stop the stdin-injection layer, which would hand the
 * PR-merged-into-base gate code the platform token back (#653). Dropped, they land in gateCredentialCommand's
 * (shell.ts) env -u line, never in stdin. Ordinary gates (implement / rebase / the main fallback) pass no
 * blankToken; their keys are byte-for-byte unchanged.
 */
export function gateCredentialKeys(policy: ResolvedRunPolicy, allKeys: readonly string[], tokenEnv: string | undefined, blankToken: boolean): string[] {
  const keys = phaseCredentials(policy, [...allKeys]).byPhase.gate;
  return blankToken ? keys.filter((k) => k !== tokenEnv && !(PLATFORM_TOKEN_KEYS as readonly string[]).includes(k)) : keys;
}
