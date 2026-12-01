// 认领（#370、ADR 0014）：几台机器的范围有重叠、看上同一张票时，靠票上的认领评论保证只有一台开工。
// 认领者 = 主机名 + 仓库路径哈希，不带 pid：同一台机器同一个 clone 重启后还认得是自己的（本地租约保证一个目录只有一个控制进程）。
// 标记写在评论的隐藏注释里，时间也写在里面；评论按创建时间升序读（两个 forge 的 issueComments 都是升序），最早一条有效认领胜出，
// 判断顺序不依赖 `at=`（本机刚发的认领 commentIssue 后要过一会儿才查得到 created_at 之类的字段，这里压根没有）。
// 只把可信作者的评论正文交进来（ADR 0006）：agent 身份写的认领不算。
// Claims (#370, ADR 0014): when machines' scopes overlap and go for the same ticket, a claim comment on it makes sure only one starts.
// Claimant = hostname + a hash of the repo path, no pid: the same machine, same clone still recognises its own claim after a restart
// (the local lease guarantees one controller per repo directory). Markers live in hidden comments carrying their time; comments are read
// oldest first (both forges' issueComments are ascending) and the earliest live claim wins by comment order, never by `at=`.
// Pass only trusted authors' bodies (ADR 0006): a claim written by the agent identity never counts.

import { createHash } from "node:crypto";

const CLAIM_RE = /<!-- sandcastle:claim by=(\S+) at=(\S+)(?: [^>]*)? -->/;
// 解析时 `at=` 可选：新格式不带，旧格式（f9f96e5 一版）带，两种都要认得。
// When parsing, `at=` is optional: the new format carries none, the old one (the f9f96e5 version) does; both must parse.
const RELEASE_RE = /<!-- sandcastle:release by=(\S+)(?: at=\S+)? -->/;

/**
 * 认领者：主机名 + 仓库绝对路径 sha256 的前 8 位十六进制。一台机器一个仓库目录只有一个认领者，重启不变。
 * The claimant: hostname + the first 8 hex chars of the repo absolute path's sha256. One claimant per machine per repo directory, stable across restarts.
 */
export function claimant(host: string, repoDir: string): string {
  return `${host}-${createHash("sha256").update(repoDir).digest("hex").slice(0, 8)}`;
}

/** 认领标记。 / The claim marker. */
export const claimMarker = (by: string, at: string): string => `<!-- sandcastle:claim by=${by} at=${at} -->`;
/** 释放标记。 / The release marker. */
export const releaseMarker = (by: string): string => `<!-- sandcastle:release by=${by} -->`;

/**
 * 认领的过期时长：单张票的时长上限（ticketS，没配按 3 小时）再加 30 分钟。
 * How long a claim lasts: the per-ticket time limit (ticketS, 3 hours when unset) plus 30 minutes.
 */
export const claimTtlMs = (ticketS: number | undefined): number => ((ticketS ?? 3 * 3600) + 30 * 60) * 1000;

export type ClaimDecision = { kind: "mine" } | { kind: "taken"; by: string } | { kind: "free" };

/**
 * 这台机器（me）对这张票能不能开工。按评论顺序找最早一条有效认领：有效指同一认领者后面没有 release，
 * 并且 `now - at < ttlMs`。最早的有效认领是自己的 → mine；是别人的 → taken；没有（含只剩过期的，过期接手归 #404）→ free。
 * 同一认领者后发的认领替换它自己的旧认领：kill -9 后过了 TTL 再重启的机器重新认领，旧认领的时间不能把新的也拖成过期。
 * 旧认领已经过期时，新认领排到它自己这条评论的位置（不沿用旧位置），否则旧认领过期后别人先认领、已经开工，
 * 原认领者重启再认领会借旧位置抢回来，两台一起开工；旧认领还有效时保留原位置、只更新时间（重启后仍在 TTL 内的自己不被挤到后面）。
 * Whether this machine (me) may start the ticket. The earliest live claim in comment order wins: live means the same claimant
 * released nothing after it and `now - at < ttlMs`. That claim being its own → mine; someone else's → taken; none (only expired
 * ones left — takeover of those is #404) → free. A claimant's later claim replaces its own earlier one: a machine killed with
 * kill -9 and restarted past the TTL re-claims, and the stale timestamp must not drag the fresh claim down with it.
 * When the old claim has already expired, the new one takes its own comment's position (not the old one): otherwise someone who
 * claimed after the expiry and already started would be overtaken by the original claimant re-claiming after a restart, and both
 * would start. While the old claim is still live it keeps its position and only its time is updated (a restart within the TTL stays first).
 */
export function claimDecision(bodies: readonly string[], me: string, now: number, ttlMs: number): ClaimDecision {
  // 认领者 → 它最新一条认领的时间。同一个人再认领就覆盖时间（不丢掉）：旧认领还有效时保留原位置，旧认领已过期时先删再加、
  // 排到这条新认领的位置；release 删掉、之后再认领也重新排到后面。
  // Claimant → the time of its latest claim. Re-claiming by the same one overwrites the time (never drops it): a still-live old claim
  // keeps its position, an expired one is deleted first so the new claim lands at its own position; a release removes it, and
  // claiming again afterwards likewise lands at the later position.
  const open = new Map<string, string>();
  const live = (at: string) => {
    const t = Date.parse(at);
    return Number.isFinite(t) && now - t < ttlMs;
  };
  for (const body of bodies) {
    const c = CLAIM_RE.exec(body);
    if (c) {
      const prev = open.get(c[1]);
      if (prev !== undefined && !live(prev)) open.delete(c[1]);
      open.set(c[1], c[2]);
      continue;
    }
    const r = RELEASE_RE.exec(body);
    if (r) open.delete(r[1]);
  }
  // Map 的迭代顺序 = 首次认领的评论顺序；跳过过期的，第一条新鲜的定胜负。at 解析不出时间按过期（fail-closed）。
  // The Map iterates in first-claim comment order; skip expired ones and the first fresh one decides. An unparseable at counts as expired (fail-closed).
  for (const [by, at] of open) {
    if (live(at)) return by === me ? { kind: "mine" } : { kind: "taken", by };
  }
  return { kind: "free" };
}
