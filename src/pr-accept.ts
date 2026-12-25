// PR 验收（#656，ADR 0017）的候选筛选与已验记录：开关（project.prAcceptance.enabled）打开时每轮调度从全部
// open PR 里挑要验收的候选——可信作者（ADR 0006）在本仓库分支上开的、非草稿、不带 no-accept 的 PR；fork、
// sandcastle/ 分支（自己的交付里已验过）跳过。结论绑定 head SHA：同一 SHA 验过的不再列，同一 PR 验满
// MAX_ACCEPT 次标为超限（超限 stuck 评论只发一次：PR_ACCEPT_OVER_LIMIT_MARK 标记发过没有，#723）。已验 SHA 记两处：PR 上宿主机身份的标记评论（依据——只认宿主机写的，别人伪造的不算，
// ADR 0010 / #189）和 .sandcastle/logs/pr-accept.json（宽松读，ADR 0013；发评论失败、写文件成功时只在文件里的
// 也算，只会更严），次数按两者并集的大小。冲突补救另有标记（#744）：宿主机第一行 pr-accept-remedy@<sha> 表示该
// head SHA 补救过一次（成功或失败都算，#663 决定第 1 条），之后不再补救同一 SHA、不计次；补救推出的新 head SHA
// 照常候选、照常计次，候选带 remedyTried 供 #663 的后续子议题判断。本议题只挑候选、在终端列出（schedule 在 plan
// 之前调），不起验收会话；
// recordAccepted 发标记评论并写文件，留给 #657 在验收会话结束后调——现在调等于把没验过的 SHA 记成已验。
// 每次验收的结论另记在每条记录的可选 results 里（recordVerdict，#707，只写文件不发评论）：纯记录、不参与
// 次数，冲突不进 shas（不占 MAX_ACCEPT 额度，base 动了还能再验）。
// Candidate selection and the accepted record for PR acceptance (#656, ADR 0017): once enabled
// (project.prAcceptance.enabled) each scheduling pass picks the PRs to accept out of all open ones — opened by a
// trusted author (ADR 0006) on this repo's own branches, not a draft, not labelled no-accept; forks and sandcastle/
// branches (already accepted inside our own delivery) are skipped. A verdict binds to the head SHA: an accepted SHA
// isn't listed again, and a PR accepted MAX_ACCEPT times is flagged over limit (the over-limit stuck comment goes out
// once: PR_ACCEPT_OVER_LIMIT_MARK tells whether it did, #723). Accepted SHAs are recorded twice:
// as a host-identity marker comment on the PR (the authority — host identity only, forged ones don't count, ADR
// 0010 / #189) and in .sandcastle/logs/pr-accept.json (leniently read, ADR 0013; SHAs only in the file — the comment
// failed to post but the write succeeded — still count, only ever stricter), the count being the union's size.
// Conflict remedies carry their own marker (#744): a host first-line pr-accept-remedy@<sha> means that head SHA has
// had its one remedy (success or failure alike, #663 decision 1) and is never remedied again, charging no count;
// the new head SHA a remedy pushes out still becomes a candidate and still charges the count, and a candidate
// carries remedyTried for #663's follow-up tickets to judge by. This ticket only selects candidates and lists
// them in the terminal (schedule calls it before plan); recordAccepted
// posts the marker and writes the file and is left for #657 to call once the acceptance session ended — calling it
// now would record unaccepted SHAs as accepted. Each acceptance's verdict is additionally kept in the record's
// optional results (recordVerdict, #707, file only, no comment): a pure record that never feeds the count, and a
// conflict stays out of shas (charging none of the MAX_ACCEPT cap, so a moved base allows another pass).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ForgeOpenPr } from "./forge.ts";
import { t } from "./term.ts";
import type { Author } from "./trust.ts";

/** 已验记录的落盘位置（root 下的相对路径；pruneLogDir 只清第一层 *.log，不会删它）。 / Where the accepted record is persisted (relative to root; pruneLogDir only removes first-level *.log and never touches it). */
export const PR_ACCEPT_FILE = ".sandcastle/logs/pr-accept.json";

/** 同一 PR 最多验几次（ADR 0017：作者推新提交算新一次）。 / How many times one PR is accepted at most (ADR 0017: each push by the author counts as one more). */
export const MAX_ACCEPT = 5;

/** 标记评论的前缀；完整正文 `<!-- sandcastle:pr-accept@<sha> -->`，标记在评论第一行（解析按这个约定，照 resume-state 的 reviewed@）。 / The marker comment's prefix; the full body is `<!-- sandcastle:pr-accept@<sha> -->` with the marker on the first line (parsed by that convention, as resume-state's reviewed@). */
export const PR_ACCEPT_MARK_PREFIX = "<!-- sandcastle:pr-accept@";

/**
 * 超限 PR 的「已评论」标记（#723，ADR 0017「触发与重验」）：验满 MAX_ACCEPT 次的 PR 打 stuck 时随评论一起发，
 * 之后各轮、重启后看到它就不再评论（每张超限 PR 只评论一次）。不能以 PR_ACCEPT_MARK_PREFIX 开头，否则
 * parsePrAcceptMarkers 会把这条评论计成一次验收；只认宿主机身份写的（和别的标记同口径，ADR 0010：调用方先用
 * hostBodies 过滤，PR 作者伪造的读不进来、不能让 PR 免打 stuck）。
 * The "already commented" marker for over-limit PRs (#723, ADR 0017 "trigger and re-acceptance"): posted with the
 * stuck comment when a PR reaches MAX_ACCEPT acceptances; later passes and restarts seeing it never comment again
 * (one comment per over-limit PR). It must not start with PR_ACCEPT_MARK_PREFIX, or parsePrAcceptMarkers would
 * count that comment as an acceptance; only host-identity copies count (as with the other markers, ADR 0010: the
 * caller filters through hostBodies first, so a copy forged by the PR author never reads in and can't spare the PR
 * its stuck label).
 */
export const PR_ACCEPT_OVER_LIMIT_MARK = "<!-- sandcastle:pr-accept-over-limit -->";

/**
 * 冲突补救标记的前缀（#744，ADR 0017「验收对象」；#663 决定第 2 条）：完整正文
 * `<!-- sandcastle:pr-accept-remedy@<sha> -->`，标记在评论第一行——一个 head SHA 补救过一次（成功或失败
 * 都算）就不再补救同一个 SHA；补救推出的新 head SHA 照常成为候选、照常计次。不能以 PR_ACCEPT_MARK_PREFIX
 * 开头，否则 parsePrAcceptMarkers 会把这条评论计成一次验收（补救不占次数额度，#663 决定第 1 条）；只认宿主机
 * 身份写的（和别的标记同口径，ADR 0010：调用方先用 hostBodies 过滤，PR 作者伪造的读不进来、不能白占一次补救）。
 * The conflict-remedy marker's prefix (#744, ADR 0017 "acceptance target"; #663 decision 2): the full body is
 * `<!-- sandcastle:pr-accept-remedy@<sha> -->` with the marker on the first line — once a head SHA has been
 * remedied (success or failure alike) it is never remedied again; the new head SHA a remedy pushes out still
 * becomes a candidate and still charges the count as usual. It must not start with PR_ACCEPT_MARK_PREFIX, or
 * parsePrAcceptMarkers would count that comment as an acceptance (a remedy charges none of the cap, #663 decision
 * 1); only host-identity copies count (as with the other markers, ADR 0010: the caller filters through hostBodies
 * first, so a copy forged by the PR author never reads in and can't waste a remedy).
 */
export const PR_ACCEPT_REMEDY_MARK_PREFIX = "<!-- sandcastle:pr-accept-remedy@";

/**
 * 验收认领在本进程 claimed 集合里的键（#723）：PR 号加前缀，与议题号的认领键区分开（PR 12 的议题键是 "12"，
 * 验收键是 "pr-12"）；PR 上的认领评论格式照旧（claimMarker），别的进程按评论判定、看不到这个键。
 * The acceptance claim's key in this process's claimed set (#723): the PR number with a prefix, distinct from
 * issue-number claim keys (PR 12's ticket key is "12", its acceptance key "pr-12"); the claim comment on the PR
 * keeps its usual shape (claimMarker) — other processes judge by the comment and never see this key.
 */
export function prClaimKey(id: string): string {
  return `pr-${id}`;
}

/**
 * 一次验收的结论（#707）：merge 验收通过、可直接合并；revise 打回重做；human 留给人；conflict 与最新
 * base 冲突（不占次数额度——base 动了还能再验，ADR 0017）。
 * One acceptance's verdict (#707): merge passed and mergeable; revise sent back for rework; human left for a
 * person; conflict against the up-to-date base (charges no acceptance from the cap — the base moving allows
 * another pass, ADR 0017).
 */
export type PrAcceptVerdict = "merge" | "revise" | "human" | "conflict";

/**
 * 一条验收结论记录：绑定的 head SHA、结论、时间（ISO）、可选的报告（#707；只是记录，不参与次数）和可选的
 * 「需人合并」原因 humanMerge（#718，变化的依赖文件路径；clean 会话总是写，缺字段 = 旧记录 / 没检查过，
 * 自动合并判定要当需人合并处理）。
 * One recorded verdict: the head SHA it binds to, the verdict, the time (ISO), an optional report (#707; a record
 * only, never part of the count) and the optional "needs a human merge" reasons humanMerge (#718, the changed
 * dependency file paths; a clean session always writes it, a missing field = an old record / no check, which the
 * auto-merge decision must treat as needing a human merge).
 */
export type PrAcceptResult = { sha: string; verdict: PrAcceptVerdict; at: string; report?: string; humanMerge?: string[] };

/** 已验记录：每个 PR 验过的 head SHA，以及每次验收的结论记录（可选）。 / The accepted record: each PR's accepted head SHAs, plus each acceptance's recorded verdict (optional). */
export type PrAcceptState = { prs: { [id: string]: { shas: string[]; results?: PrAcceptResult[] } } };

/** 结论值域的判断（宽松读用，替代数组 includes + 类型断言）。 / Tells the verdict's value domain (for the lenient read, instead of array includes plus a cast). */
const isVerdict = (v: unknown): v is PrAcceptVerdict => v === "merge" || v === "revise" || v === "human" || v === "conflict";

/**
 * 宽松读一条 PR 的可选 results（ADR 0013）：非数组当没有；verdict 不在四个值里、sha / at 非字符串、
 * report 存在但非字符串的条目只丢那一条；humanMerge 不是字符串数组时只丢这个字段、保留那条结论（#718）；
 * 条目里的未知字段忽略（读回的对象只带已知字段）。
 * Leniently reads one PR's optional results (ADR 0013): a non-array counts as none; an entry whose verdict is
 * outside the four values, whose sha / at isn't a string, or whose report is present but not a string drops
 * only itself; a humanMerge that isn't a string array drops only that field, keeping the verdict (#718); unknown
 * fields inside an entry are ignored (the read-back object carries known fields only).
 */
const parseResults = (raw: unknown): PrAcceptResult[] => {
  if (!Array.isArray(raw)) return [];
  const out: PrAcceptResult[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const { sha, verdict, at, report, humanMerge } = item as Record<string, unknown>;
    if (typeof sha !== "string" || typeof at !== "string" || !isVerdict(verdict)) continue;
    if (report !== undefined && typeof report !== "string") continue;
    const reasons = Array.isArray(humanMerge) && humanMerge.every((r) => typeof r === "string") ? { humanMerge: humanMerge.map(String) } : {};
    out.push({ sha, verdict, at, ...(report === undefined ? {} : { report }), ...reasons });
  }
  return out;
};

/**
 * 读回落盘状态：形状不对（非对象、prs 非对象）整体当空；单条坏的（shas 不是字符串数组）只丢那一条，不挡
 * 整份；每条里可选的 results 同样宽松（见 parseResults）；未知字段忽略（ADR 0013：旧版本写的、新版本多写的
 * 字段互不挡）。照 parseDigestState 的回落写法。
 * Reads the persisted state back: a wrong shape (not an object, or prs not an object) falls back to empty
 * wholesale; one bad entry (shas not a string array) drops only itself; an entry's optional results are read
 * just as leniently (see parseResults); unknown fields are ignored (ADR 0013: fields written by old and newer
 * versions never block each other). Follows parseDigestState's fallback style.
 */
export function parsePrAcceptState(raw: unknown): PrAcceptState {
  if (typeof raw !== "object" || raw === null) return { prs: {} };
  const prs = (raw as Record<string, unknown>).prs;
  if (typeof prs !== "object" || prs === null) return { prs: {} };
  const out: PrAcceptState["prs"] = {};
  for (const [id, entry] of Object.entries(prs)) {
    if (typeof entry !== "object" || entry === null) continue;
    const shas = (entry as Record<string, unknown>).shas;
    if (!Array.isArray(shas) || !shas.every((s) => typeof s === "string")) continue;
    const results = parseResults((entry as Record<string, unknown>).results);
    out[id] = results.length > 0 ? { shas, results } : { shas };
  }
  return { prs: out };
}

/** 读状态：文件不在、坏 JSON 或形状不对都当没有（try/catch，照 digest.ts 的 readDigestState）。 / Reads the state: a missing file, broken JSON or a wrong shape all count as none (try/catch, as digest.ts's readDigestState). */
export function readPrAcceptState(root: string): PrAcceptState {
  try {
    return parsePrAcceptState(JSON.parse(readFileSync(join(root, PR_ACCEPT_FILE), "utf8")));
  } catch {
    return { prs: {} };
  }
}

/** 写状态：先建目录（第一次运行还没有 logs/）再写文件，照 digest.ts 的 writeDigestState。 / Writes the state: mkdir first (a first run has no logs/ yet), then the file — as digest.ts's writeDigestState. */
export function writePrAcceptState(root: string, s: PrAcceptState): void {
  const path = join(root, PR_ACCEPT_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(s)}\n`);
}

/** 标记评论的正文。 / The marker comment's body. */
export function prAcceptMarker(sha: string): string {
  return `${PR_ACCEPT_MARK_PREFIX}${sha} -->`;
}

/**
 * 从一组评论正文里取出全部标记的 SHA（去重、保持出现顺序）：标记必须在评论第一行，别处出现的（引用、别的
 * 工具贴的）不算。调用方先把评论过滤到宿主机身份（bodiesBy），伪造的进不来。
 * Collects every marked SHA out of comment bodies (deduplicated, first-seen order): the marker must sit on a
 * comment's first line; ones elsewhere (quoted, pasted by other tools) don't count. The caller filters comments to
 * the host identity first (bodiesBy), so forged ones never get in.
 */
export function parsePrAcceptMarkers(bodies: readonly string[]): string[] {
  const shas = new Set<string>();
  for (const body of bodies) {
    const sha = /^<!-- sandcastle:pr-accept@(\S+) -->/.exec(body)?.[1];
    if (sha !== undefined) shas.add(sha);
  }
  return [...shas];
}

/** 补救标记评论的正文。 / The remedy marker comment's body. */
export function prAcceptRemedyMarker(sha: string): string {
  return `${PR_ACCEPT_REMEDY_MARK_PREFIX}${sha} -->`;
}

/**
 * 从一组评论正文里取出全部补救标记的 SHA（去重、保持出现顺序）：标记必须在评论第一行，别处出现的（引用、
 * 别的工具贴的）不算——正则锚 ^，照 parsePrAcceptMarkers 的写法。调用方先把评论过滤到宿主机身份（bodiesBy），
 * 伪造的进不来；本议题（#744）只解析，发评论留给 #663 的后续子议题。
 * Collects every remedy marker's SHA out of comment bodies (deduplicated, first-seen order): the marker must sit on
 * a comment's first line; ones elsewhere (quoted, pasted by other tools) don't count — the regex anchors at ^, as
 * parsePrAcceptMarkers does. The caller filters comments to the host identity first (bodiesBy), so forged ones never
 * get in; this ticket (#744) only parses — posting is left to #663's follow-up tickets.
 */
export function parseRemedyMarkers(bodies: readonly string[]): string[] {
  const shas = new Set<string>();
  for (const body of bodies) {
    const sha = /^<!-- sandcastle:pr-accept-remedy@(\S+) -->/.exec(body)?.[1];
    if (sha !== undefined) shas.add(sha);
  }
  return [...shas];
}

/**
 * selectCandidates 跳过一个 PR 的原因（终端文案在 formatPrAcceptance）。 / Why selectCandidates skipped a PR (the terminal wording lives in formatPrAcceptance).
 */
export type PrAcceptSkipReason =
  /** fork 开的（ADR 0017：暂不收，需要无凭据的隔离） / Opened from a fork (ADR 0017: not taken yet; needs a credential-free isolation) */
  | "fork"
  /** 草稿 / A draft */
  | "draft"
  /** sandcastle/ 分支：自己的交付里已验过 / A sandcastle/ branch: already accepted inside our own delivery */
  | "sandcastleBranch"
  /** 带配置的 no-accept 标签 / Labelled with the configured no-accept label */
  | "noAccept"
  /** 作者不可信且没有 trusted 标签 / An untrusted author without the trusted label */
  | "untrusted"
  /** 作者不可信，trusted 标签不是有效的人打的 / An untrusted author whose trusted label wasn't applied by someone who counts */
  | "untrustedLabel"
  /** head SHA 已验过 / The head SHA was accepted already */
  | "verified"
  /** 作者权限 / 标签 / 已验记录查不到（fail-closed，同 holdUntrusted 的口径） / The author's permission / label / accepted record couldn't be looked up (fail-closed, as holdUntrusted) */
  | "lookup";

/**
 * 一个候选：PR 号、分支和 head SHA（验收结论要绑定的），外加起会话要用的 base / 正文 / 关联议题——都从同一条
 * 列表行带过来（#708：候选和它的元数据来自同一次读取，main 不再查一次列表）；remedyTried（#744）表示这个
 * head SHA 冲突补救过一次没有（宿主机的 pr-accept-remedy@ 标记评论，成功或失败都算），供 #663 的后续子议题在
 * 冲突时判断要不要补救——本议题只把字段带出来，不做补救。
 * One candidate: the PR number, branch and the head SHA (what a verdict binds to), plus the base / body / linked
 * tickets the session needs — all carried over from the same listing row (#708: a candidate and its metadata come
 * from one read, so main never lists again); remedyTried (#744) tells whether this head SHA has had one conflict
 * remedy (the host's pr-accept-remedy@ marker comment, success or failure alike), for #663's follow-up tickets to
 * decide whether to remedy on conflict — this ticket only carries the field out, it doesn't remedy.
 */
export type PrAcceptCandidate = { id: string; branch: string; headSha: string; base: string; body: string; closingIssues: string[]; remedyTried: boolean };

/**
 * 筛选结果：候选、跳过（带原因）、验满次数的（既不是候选也不算跳过，单独列出）。超限项带 noticed：超限 stuck
 * 评论发过没有（宿主机评论里有没有 PR_ACCEPT_OVER_LIMIT_MARK，#723）——false 时调用方打 stuck 并评论一次。
 * The selection: candidates, skips (with reasons), and over-limit ones (neither candidates nor skips; listed
 * separately). An over-limit entry carries noticed: whether the over-limit stuck comment has been posted (a host
 * comment containing PR_ACCEPT_OVER_LIMIT_MARK, #723) — false has the caller label stuck and comment once.
 */
export type PrAcceptSelection = {
  candidates: PrAcceptCandidate[];
  skipped: { id: string; reason: PrAcceptSkipReason }[];
  overLimit: { id: string; count: number; noticed: boolean }[];
};

/**
 * 从 open PR 里挑候选（纯函数）。便宜的过滤在前——fork / draft / sandcastle/ 分支 / no-accept 只看列表行
 * 自带的数据，不调 API，被挡掉的不再查权限、timeline 和评论。贵的判定（isTrusted / trustedLabelOk /
 * verified）按 needsHold 的口径：作者可信直接过、不看标签；不可信的带 trusted 才看是谁打的。这四个依赖抛错
 * 都按挡住处理（reason "lookup"），不让整轮挂掉（同 holdUntrusted 的 fail-closed）。已验 SHA 含 headSha 的
 * 跳过；达到 MAX_ACCEPT 次的归 overLimit，noticed 来自 overLimitNoticed（#723）；候选带 remedyTried
 * （deps.remedyTried(id, sha)，#744：这个 head SHA 补救过一次没有）。
 * Picks candidates out of the open PRs (pure). The cheap filters come first — fork / draft / a sandcastle/ branch /
 * no-accept read only what the listing row carries, no API call, and what they block never reaches the permission,
 * timeline or comment lookups. The expensive checks (isTrusted / trustedLabelOk / verified) follow needsHold's
 * convention: a trusted author passes outright, label unseen; an untrusted one with trusted is judged by who
 * applied it. A throw from any of the four blocks that PR (reason "lookup") instead of taking down the pass
 * (fail-closed, as holdUntrusted). A verified set containing the headSha skips the PR; one at MAX_ACCEPT sends it
 * to overLimit, its noticed coming from overLimitNoticed (#723); a candidate carries remedyTried
 * (deps.remedyTried(id, sha), #744: whether this head SHA has had its one remedy).
 */
export function selectCandidates(
  prs: readonly ForgeOpenPr[],
  deps: {
    isTrusted: (a: Author) => boolean;
    trustedLabelOk: (id: string) => boolean;
    verified: (id: string) => string[];
    overLimitNoticed: (id: string) => boolean;
    remedyTried: (id: string, sha: string) => boolean;
    labels: { noAccept: string; trusted: string };
  },
): PrAcceptSelection {
  const selection: PrAcceptSelection = { candidates: [], skipped: [], overLimit: [] };
  for (const pr of prs) {
    if (pr.fromFork) {
      selection.skipped.push({ id: pr.id, reason: "fork" });
      continue;
    }
    if (pr.isDraft) {
      selection.skipped.push({ id: pr.id, reason: "draft" });
      continue;
    }
    if (pr.branch.startsWith("sandcastle/")) {
      selection.skipped.push({ id: pr.id, reason: "sandcastleBranch" });
      continue;
    }
    if (pr.labels.includes(deps.labels.noAccept)) {
      selection.skipped.push({ id: pr.id, reason: "noAccept" });
      continue;
    }
    try {
      if (!deps.isTrusted(pr.author)) {
        if (!pr.labels.includes(deps.labels.trusted)) {
          selection.skipped.push({ id: pr.id, reason: "untrusted" });
          continue;
        }
        if (!deps.trustedLabelOk(pr.id)) {
          selection.skipped.push({ id: pr.id, reason: "untrustedLabel" });
          continue;
        }
      }
      const shas = deps.verified(pr.id);
      if (shas.includes(pr.headSha)) {
        selection.skipped.push({ id: pr.id, reason: "verified" });
        continue;
      }
      if (shas.length >= MAX_ACCEPT) {
        selection.overLimit.push({ id: pr.id, count: shas.length, noticed: deps.overLimitNoticed(pr.id) });
        continue;
      }
      selection.candidates.push({ id: pr.id, branch: pr.branch, headSha: pr.headSha, base: pr.base, body: pr.body, closingIssues: pr.closingIssues, remedyTried: deps.remedyTried(pr.id, pr.headSha) });
    } catch {
      selection.skipped.push({ id: pr.id, reason: "lookup" });
    }
  }
  return selection;
}

/**
 * 记一次已验（#657 在验收会话结束后调，本议题只实现）：先发宿主机标记评论再写文件——评论是次数的依据，发不
 * 出去（抛错往外传，由 #657 决定重试）就不写文件，免得这条只剩文件记得、文件丢了次数就少算；写文件失败只
 * 警告，评论已发、次数不丢。SHA 已在文件里的不重复写。
 * Records one acceptance (#657 calls it once the acceptance session ended; this ticket only implements it): the
 * host marker comment goes up before the file is written — the comment is the count's authority, so a failed post
 * (the error propagates for #657 to retry) skips the write, or this acceptance would be remembered only by the file
 * and losing the file would undercount; a failed write only warns, the comment being already up and the count safe.
 * A SHA already in the file isn't written twice.
 */
export function recordAccepted(
  deps: {
    root: string;
    commentPr: (id: string, body: string) => void;
    readState?: (root: string) => PrAcceptState;
    writeState?: (root: string, s: PrAcceptState) => void;
    warn?: (s: string) => void;
  },
  id: string,
  sha: string,
): void {
  const readState = deps.readState ?? readPrAcceptState;
  const writeState = deps.writeState ?? writePrAcceptState;
  const warn = deps.warn ?? console.warn;
  deps.commentPr(id, prAcceptMarker(sha));
  const state = readState(deps.root);
  const entry = state.prs[id];
  const shas = entry?.shas ?? [];
  if (shas.includes(sha)) return;
  try {
    // 写回只追加 sha，已有 results 原样带上（recordVerdict 写的，不是这里的职责）。
    // The write-back only appends the sha; existing results ride along untouched (written by recordVerdict, not this one's job).
    writeState(deps.root, { prs: { ...state.prs, [id]: entry?.results !== undefined ? { shas: [...shas, sha], results: entry.results } : { shas: [...shas, sha] } } });
  } catch {
    warn(t("  ⚠ 写 .sandcastle/logs/pr-accept.json 失败，这条已验记录只剩 PR 上的标记评论", "  ⚠ Couldn't write .sandcastle/logs/pr-accept.json; this accepted SHA now rests only on the PR's marker comment"));
  }
}

/**
 * 记一次验收结论（#657 在验收会话结束后调，本议题只实现）：只写 .sandcastle/logs/pr-accept.json 的 results、
 * 不发评论——结论不是次数的依据（次数以标记评论和 shas 为准），所以冲突只进 results、不进 shas，不占
 * MAX_ACCEPT 额度，base 动了还能再验。写失败只警告不抛：结论丢了可惜，但不该挂掉调用方的收尾。
 * humanMerge（#718）传了就写进记录，空数组也写（「检查过、没变化」和缺字段的「没检查过」要分得开）。
 * Records one acceptance verdict (#657 calls it once the acceptance session ended; this ticket only implements
 * it): writes only .sandcastle/logs/pr-accept.json's results, no comment — a verdict isn't the count's
 * authority (that's the marker comments and shas), so a conflict goes into results alone, never into shas,
 * charging none of the MAX_ACCEPT cap and allowing another pass once the base moves. A failed write only
 * warns instead of throwing: a lost verdict is a pity, but it must not take down the caller's wrap-up.
 * humanMerge (#718) is written whenever passed, an empty array included ("checked, nothing changed" must stay
 * distinct from a missing field's "not checked").
 */
export function recordVerdict(
  deps: {
    root: string;
    readState?: (root: string) => PrAcceptState;
    writeState?: (root: string, s: PrAcceptState) => void;
    warn?: (s: string) => void;
    now?: () => string;
  },
  id: string,
  sha: string,
  verdict: PrAcceptVerdict,
  report?: string,
  humanMerge?: string[],
): void {
  const readState = deps.readState ?? readPrAcceptState;
  const writeState = deps.writeState ?? writePrAcceptState;
  const warn = deps.warn ?? console.warn;
  const state = readState(deps.root);
  const entry = state.prs[id];
  const result: PrAcceptResult = { sha, verdict, at: deps.now?.() ?? new Date().toISOString(), ...(report !== undefined ? { report } : {}), ...(humanMerge !== undefined ? { humanMerge } : {}) };
  try {
    writeState(deps.root, { prs: { ...state.prs, [id]: { shas: entry?.shas ?? [], results: [...(entry?.results ?? []), result] } } });
  } catch {
    warn(t("  ⚠ 写 .sandcastle/logs/pr-accept.json 失败，这条验收结论没记下", "  ⚠ Couldn't write .sandcastle/logs/pr-accept.json; this verdict wasn't recorded"));
  }
}

/**
 * 收集一轮 PR 验收的候选（schedule 在 plan 之前调，project.prAcceptance.enabled 为 true 时才有调用方）：
 * listAllOpenPrs 缺省（GitLab / 自定义 forge）返回空并 log 一行；列表抛错（GitHub 实现到 200 条会抛）告警、
 * 本轮返回空——宁可这轮不启动，也不看着一份可能被截断的列表挑。已验 SHA = 该 PR 宿主机标记评论里的 ∪ 状态
 * 文件里的，按 PR 记忆化（一次筛选里 verified(id) 会被调两回）；超限的 noticed（#723）和补救过的 SHA（#744）
 * 从同一份评论判断——有没有一条含 PR_ACCEPT_OVER_LIMIT_MARK、第一行是 pr-accept-remedy@ 标记，三样一起缓存、
 * 评论只读一次；评论只对过了便宜过滤的 PR 读。
 * Gathers one pass's PR-acceptance candidates (called by schedule before plan; only when
 * project.prAcceptance.enabled is true is there a caller): a missing listAllOpenPrs (GitLab / custom forges)
 * returns empty with one log line; a throwing listing (the GitHub impl throws at 200 rows) warns and returns empty
 * for the pass — rather not start than pick from a possibly truncated list. Accepted SHAs = that PR's host marker
 * comments ∪ the state file, memoized per PR (one selection calls verified(id) twice); an over-limit entry's
 * noticed (#723) and the remedied SHAs (#744) come from the same comments — whether any body contains
 * PR_ACCEPT_OVER_LIMIT_MARK, and which first lines are pr-accept-remedy@ markers — with all three cached together
 * so the comments are read once; comments are read only for PRs past the cheap filters.
 */
export function gatherPrAcceptance(
  deps: {
    listAllOpenPrs?: () => ForgeOpenPr[];
    isTrusted: (a: Author) => boolean;
    trustedLabelOk: (id: string) => boolean;
    hostComments: (id: string) => string[];
    root: string;
    labels: { noAccept: string; trusted: string };
    log?: (s: string) => void;
    warn?: (s: string) => void;
  },
): PrAcceptSelection {
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const empty: PrAcceptSelection = { candidates: [], skipped: [], overLimit: [] };
  if (deps.listAllOpenPrs === undefined) {
    log(t("  PR 验收：平台没有 open PR 列表（listAllOpenPrs），本轮跳过", "  PR acceptance: this host has no open-PR listing (listAllOpenPrs); skipped this pass"));
    return empty;
  }
  let prs: ForgeOpenPr[];
  try {
    prs = deps.listAllOpenPrs();
  } catch (e) {
    warn(t("  ⚠ 列 open PR 失败，本轮不做 PR 验收：", "  ⚠ Listing open PRs failed; no PR acceptance this pass: ") + String(e).slice(0, 200));
    return empty;
  }
  const state = readPrAcceptState(deps.root);
  // 一份评论读出三样（已验 SHA、超限评论发过没有、补救过的 SHA），按 PR 一起缓存：verified、overLimitNoticed
  // 和 remedyTried 都走这里，hostComments 每个 PR 只调一次。
  // One comment read yields all three (accepted SHAs, whether the over-limit comment went out, the remedied SHAs),
  // cached together per PR: verified, overLimitNoticed and remedyTried all go through here, so hostComments is
  // called once per PR.
  const memo = new Map<string, { shas: string[]; noticed: boolean; remedied: string[] }>();
  const readPr = (id: string): { shas: string[]; noticed: boolean; remedied: string[] } => {
    const hit = memo.get(id);
    if (hit !== undefined) return hit;
    const bodies = deps.hostComments(id);
    const entry = {
      shas: [...new Set([...parsePrAcceptMarkers(bodies), ...(state.prs[id]?.shas ?? [])])],
      noticed: bodies.some((b) => b.includes(PR_ACCEPT_OVER_LIMIT_MARK)),
      remedied: parseRemedyMarkers(bodies),
    };
    memo.set(id, entry);
    return entry;
  };
  const verified = (id: string): string[] => readPr(id).shas;
  return selectCandidates(prs, {
    isTrusted: deps.isTrusted,
    trustedLabelOk: deps.trustedLabelOk,
    verified,
    overLimitNoticed: (id) => readPr(id).noticed,
    remedyTried: (id, sha) => readPr(id).remedied.includes(sha),
    labels: deps.labels,
  });
}

/** 跳过原因的终端说法（中英成对，t() 按终端语言二选一）。 / The terminal wording per skip reason (Chinese/English pairs; t() picks by the terminal language). */
const skipReasonText = (reason: PrAcceptSkipReason): string => {
  switch (reason) {
    case "fork":
      return t("fork 开的 PR", "opened from a fork");
    case "draft":
      return t("草稿", "a draft");
    case "sandcastleBranch":
      return t("sandcastle/ 分支（自己的交付里已验过）", "a sandcastle/ branch (already accepted in our own delivery)");
    case "noAccept":
      return t("带 no-accept 标签", "labelled no-accept");
    case "untrusted":
      return t("作者不可信且没有 trusted 标签", "untrusted author without the trusted label");
    case "untrustedLabel":
      return t("trusted 标签不是有写权限的人打的", "the trusted label wasn't applied by someone with write access");
    case "verified":
      return t("head SHA 已验过", "the head SHA was already accepted");
    case "lookup":
      return t("作者权限 / 标签 / 已验记录查不到", "couldn't look up the author's permission / the label / the accepted record");
  }
};

/**
 * 筛选结果渲染成终端行：候选（PR 号、分支、head 前 7 位）、跳过原因、超限各一行；全空返回空（schedule 静默）。
 * 跳过原因里的 no-accept / trusted 是概念名，实际标签名可配（labels.noAccept / labels.trusted）。
 * Renders a selection into terminal lines: one each for candidates (PR number, branch, first 7 of the head SHA),
 * skip reasons, and over-limit ones; an all-empty selection returns no lines (schedule stays quiet). The no-accept /
 * trusted in the wordings are concept names; the actual labels are configurable (labels.noAccept / labels.trusted).
 */
export function formatPrAcceptance(r: PrAcceptSelection): string[] {
  const lines: string[] = [];
  for (const c of r.candidates) {
    lines.push(t(`  PR 验收候选 #${c.id}：${c.branch}（head ${c.headSha.slice(0, 7)}）`, `  PR acceptance candidate #${c.id}: ${c.branch} (head ${c.headSha.slice(0, 7)})`));
  }
  for (const s of r.skipped) {
    lines.push(t(`  PR 验收跳过 #${s.id}：${skipReasonText(s.reason)}`, `  PR acceptance skipped #${s.id}: ${skipReasonText(s.reason)}`));
  }
  for (const o of r.overLimit) {
    lines.push(t(`  PR 验收超限 #${o.id}：已验 ${o.count} 次（上限 ${MAX_ACCEPT}）`, `  PR acceptance over limit #${o.id}: accepted ${o.count} times (cap ${MAX_ACCEPT})`));
  }
  return lines;
}
