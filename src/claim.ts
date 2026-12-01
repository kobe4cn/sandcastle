// 认领（#370，ADR 0012）：几台机器的范围有重叠、或者都能做 main-broken / flaky 这类全仓库的票时，靠票上的认领评论保证只有一台在做。
// 认领者 = 主机名 + 仓库路径的哈希：一台机器一个仓库目录只跑一个控制进程（本地租约保证），重启后还是同一个认领者。
// 标记写在评论的隐藏注释里，时间也写在里面；评论按创建时间升序读（两个 forge 的 issueComments 都是升序），先发的有效认领胜出。
// Claims (#370, ADR 0012): when machines' scopes overlap, or all of them may take repo-wide tickets like main-broken / flaky, a claim comment
// on the ticket makes sure only one works on it. Claimant = hostname + a hash of the repo path: one controller per repo directory per machine
// (the local lease enforces it), and still the same claimant after a restart. Markers live in hidden comments carrying their time; comments are
// read oldest first (both forges' issueComments are ascending), and the earliest valid claim wins.

export type Claim = { by: string; at: string };
export type ClaimDecision = { kind: "mine" } | { kind: "free"; expired?: Claim } | { kind: "taken"; by: Claim };

const CLAIM_RE = /<!-- sandcastle:claim by=(\S+) at=(\S+)(?: [^>]*)? -->/;
const RELEASE_RE = /<!-- sandcastle:release by=(\S+) at=(\S+) -->/;

/** 认领标记。 / The claim marker. */
export const claimMarker = (by: string, at: string): string => `<!-- sandcastle:claim by=${by} at=${at} -->`;
/** 释放标记。 / The release marker. */
export const releaseMarker = (by: string, at: string): string => `<!-- sandcastle:release by=${by} at=${at} -->`;

/**
 * 按评论顺序算出当前有效的认领：认领之后同一认领者发了释放就失效；认领时间早于 now - ttlMs 的算过期。
 * 返回最早的有效认领，以及（没有有效认领时）最近一条过期的认领，供接手时在评论里写明接了谁的。
 * 只传可信作者（宿主机身份、有写权限的人，不含 agent）的评论正文，agent 写不出有效认领。
 * From the comments in order, work out the live claim: a claim stops counting once the same claimant releases after it; a claim older
 * than now - ttlMs has expired. Returns the earliest live claim and, when there is none, the latest expired one, so a takeover can say whose it took.
 * Pass only trusted authors' bodies (host identities, people with write access, never the agent), so the agent can't write a valid claim.
 */
export function liveClaim(bodies: readonly string[], now: number, ttlMs: number): { live?: Claim; expired?: Claim } {
  const open: Claim[] = [];
  for (const body of bodies) {
    const c = CLAIM_RE.exec(body);
    if (c) {
      const [, by, at] = c as unknown as [string, string, string];
      if (!open.some((claim) => claim.by === by)) open.push({ by, at });
      continue;
    }
    const r = RELEASE_RE.exec(body);
    if (r) {
      const by = r[1];
      const i = open.findIndex((claim) => claim.by === by);
      if (i >= 0) open.splice(i, 1);
    }
  }
  const fresh = (claim: Claim) => {
    const at = Date.parse(claim.at);
    return Number.isFinite(at) && now - at <= ttlMs;
  };
  const live = open.find(fresh);
  if (live) return { live };
  const expired = open.filter((claim) => !fresh(claim)).at(-1);
  return expired ? { expired } : {};
}

/**
 * 这台机器（me）对这张票能不能开工：有效认领是自己的 → mine；是别人的 → taken；没有 → free（附上过期的那条）。
 * Whether this machine (me) may start the ticket: the live claim is its own → mine; someone else's → taken; none → free (with the expired one, if any).
 */
export function claimDecision(bodies: readonly string[], me: string, now: number, ttlMs: number): ClaimDecision {
  const { live, expired } = liveClaim(bodies, now, ttlMs);
  if (live) return live.by === me ? { kind: "mine" } : { kind: "taken", by: live };
  return expired && expired.by !== me ? { kind: "free", expired } : { kind: "free" };
}

/**
 * 认领的过期时长：单张票的时长上限（ticketS，没配按 3 小时）再加 30 分钟。
 * How long a claim lasts: the per-ticket time limit (ticketS, 3 hours when unset) plus 30 minutes.
 */
export const claimTtlMs = (ticketS: number | undefined): number => ((ticketS ?? 3 * 3600) + 30 * 60) * 1000;
