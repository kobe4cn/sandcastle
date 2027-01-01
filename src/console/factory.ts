// 工厂总览（四）#1321 的数据层：按本机项目登记文件（#1318 的 readProjects）逐个项目读本地文件，算出每张
// 项目卡与顶部合计，经按需的 GET /api/factory 下发（ADR 0020「可视化不保存状态」，请求时现算；不进每 2 秒
// 的 SSE、不访问网络、不跑 git——「在做 / 今日合并」不调 boardForDir，它每次会跑 git remote get-url）。
// 在做、今日合并、控制器 online / offline / otherHost、近 30 天回滚率从交付记录、merges、reverts、租约算出；
// 待审、卡住两个数与卡住票前 5 张读工厂快照 board-forge.json（#1378 的 src/board-forge.ts，控制进程每轮写；
// #1323 人工定的方案 A，#1379 接上）：文件新鲜（isBoardForgeFresh）才出数，缺失 / 损坏 / 过期三项都是 null、
// 不是 0（「没有数据」和「真没有卡住」分得开），读得出 at 就带数据时间 forgeAt（过期也带，页面能说出这份数
// 有多旧）。观测数据坏了按「没有」读（ADR 0009）：交付记录、merges、reverts 坏了读取层检测不出，能真正检测出
// 的损坏只有两种——run.lock 存在但解析不出租约、queue.json 存在但读不出快照，标 broken；快照坏了不算损坏
// （只缺那三项）；单个项目路径不存在 / 不是 sandpipe 项目也只把它那张卡标错，其他卡与合计照常。
// 正常卡再读该项目的控制台运行记录（#1381，console-record.ts）：记录有效且 pid 还活着才带 consoleUrl
// （http://127.0.0.1:<端口>/，不带 token），缺失、损坏、越界、pid 不在一律不带这个键，不算损坏、不动卡上其他字段。
// The factory overview's (part 4, #1321) data layer: per the local project registry (#1318's readProjects) each
// project's local files are read and folded into one card per project plus the top totals, served through the
// on-demand GET /api/factory (ADR 0020 "visualization stores no state", computed fresh per request; never inside
// the 2-second SSE, no network, no git — "running / merged today" does not call boardForDir, which runs git
// remote get-url every time). Running, merged today, the controller's online / offline / otherHost, and the
// 30-day revert rate come from the delivery records, merges, reverts, and lease; the review and stuck counts plus
// the first 5 stuck tickets read the factory snapshot board-forge.json (#1378's src/board-forge.ts, written by
// the control process every pass; option A decided by a human in #1323, wired here by #1379): only a fresh file
// (isBoardForgeFresh) yields numbers — missing / corrupt / stale read null for all three, never 0 ("no data" stays
// apart from "nothing stuck") — and a readable `at` always rides as the data instant forgeAt (stale included, so
// the page can say how old it is). Broken observational data reads as "none" (ADR 0009): broken delivery records,
// merges and reverts are undetectable at the read layer, so the only detectable corruption is a run.lock that
// exists but parses no lease, or a queue.json that exists but reads no snapshot — marked broken; a broken snapshot
// is no corruption (only those three fields go missing); one project's missing path or non-project directory marks
// only its own card, the other cards and the totals carry on.
// A good card then reads the project's console run record (#1381, console-record.ts): only a valid record whose
// pid is still alive carries consoleUrl (http://127.0.0.1:<port>/, no token); missing, corrupt, out of range or a
// dead pid leaves the key out — never "broken", and no other field of the card moves.
// 当前项目卡（#1408）：调用方给了 root（控制台所在仓库）时，总览里始终有这个项目的一张卡——登记文件为空、不存在、
// 没登记它、或损坏都照出，数据和已登记项目的卡走同一个 cardFor；没登记时带 unregistered:true、排最前面、计入合计。
// 同一个目录按 #1397 的真实路径口径判断（复用 projects.ts 的 sameProject：符号链接、/var 与 /private/var 算同一条）：
// 已登记就只出登记里的那张、不带标志。判「未登记」在数据层（ADR 0018：控制台只画不判），页面只认这个字段。
// The current project's card (#1408): when the caller passes root (the console's own repository) the overview
// always carries one card for that project — an empty, missing, or corrupt registry, or one that never listed it,
// still folds it through the same cardFor as a registered project; unregistered rides as unregistered:true, first
// in the list, and inside the totals. "Same directory" follows #1397's real-path rule (reusing projects.ts's
// sameProject: a symlink, or /var against /private/var, is one row): once registered, only the registered card
// appears, without the flag. "Unregistered" is judged here in the data layer (ADR 0018: the console only draws)
// and the page reads nothing but the field.
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { isBoardForgeFresh, readBoardForge, type BoardForge, type BoardForgeCard } from "../board-forge.ts";
import type { LeaseDeps } from "../lease.ts";
import { readLease } from "../lease.ts";
import { pidAlive, runLockPath } from "../lifecycle.ts";
import { readMerges } from "../metrics.ts";
import { canonical, isSandpipeProject, sameProject, type ProjectEntry } from "../projects.ts";
import { QUEUE_JSON, readQueueSnapshot } from "../queue-snapshot.ts";
import { readReverts, revertCounts } from "../reverts.ts";
import { readConsoleUrl } from "./console-record.ts";
import { clipText, consoleProjectRedactor, sanitizeText } from "./redact.ts";
import { runningDeliveries } from "./run-panel.ts";
import { controllerState } from "./snapshot.ts";

/** 一天（毫秒）；「今日合并」与看板同一条滚动 24 小时口径（含恰好 24 小时）。 / One day in milliseconds; "merged today" shares the board's rolling-24-hour rule (exactly 24 hours included). */
const DAY_MS = 86_400_000;
/** 回滚率的时间窗：近 30 天。 / The revert rate's window: the last 30 days. */
const WINDOW_MS = 30 * DAY_MS;
/** 卡上的名字与路径按码点截断的上限：路径可能很长，但卡片不是日志。 / The code-point clip cap for a card's name and path: paths can be long, but a card is not a log. */
const CLIP = 200;
/** 卡住票原因 / 阶段的截断上限：与看板卡片同一组数（标题用上面的 CLIP）。 / The clip caps for a stuck ticket's reason / phase: the board card's same numbers (titles use CLIP above). */
const REASON_CLIP = 300;
const PHASE_CLIP = 60;
/** 卡上只放前 5 张卡住票，卡住数照出全量。 / Only the first 5 stuck tickets go on a card; the stuck count stays the full number. */
const STUCK_SHOWN = 5;

/**
 * 一张项目卡：error 缺失是好卡；错卡数字全 0、revertRate null、controller offline，不计入合计。review / stuck 与
 * stuckCards 来自工厂快照：新鲜才有，缺失 / 损坏 / 过期是 null（不是 0）；forgeAt 是快照的数据时间，过期也带。
 * One project card: no error means a good card; an errored one carries all-zero numbers, a null revertRate and
 * controller offline, and never enters the totals. review / stuck and stuckCards come from the factory snapshot:
 * present only when fresh, null (never 0) when missing / corrupt / stale; forgeAt is the snapshot's data instant
 * and rides even when stale.
 */
export type FactoryCard = {
  name: string;
  path: string;
  error?: "missing" | "notProject" | "broken";
  controller: "online" | "offline" | "otherHost";
  counts: { running: number; mergedToday: number; review: number | null; stuck: number | null };
  /** 卡住票前 5 张（照快照里的顺序）：没有数据是 null，有数据而真没有卡住是空列表。 / The first 5 stuck tickets (in snapshot order): null without data, an empty list with data and nothing stuck. */
  stuckCards: BoardForgeCard[] | null;
  /** 数据时间（快照的 at，归一成 ISO 时刻）：读得出 at 就带，过期也带；文件读不出是 null。 / The data instant (the snapshot's `at`, normalized to ISO): rides whenever `at` reads, stale included; null when the file doesn't read. */
  forgeAt: string | null;
  revertRate: number | null;
  merged30: number;
  reverted30: number;
  /** 该项目的控制台在跑时的地址（#1381）：只有正常卡、且运行记录有效并 pid 存活时才带这个键；不带 token，登录仍要用那个控制台终端里打印的链接。 / That project's console address while it runs (#1381): present only on a good card whose run record is valid with a live pid; no token — signing in still takes the link printed in that console's terminal. */
  consoleUrl?: string;
  /**
   * 当前项目（控制台所在仓库）不在登记文件里（#1408）：只有这一张卡带，已登记的卡没有这个键——「未登记」在数据层
   * 按 #1397 的真实路径口径判（ADR 0018：控制台只画不判），页面只认这个字段。
   * The current project (the console's own repository) is not in the registry (#1408): only that one card carries
   * it and a registered card has no such key — "unregistered" is judged here by #1397's real-path rule (ADR 0018:
   * the console only draws) and the page reads nothing but the field.
   */
  unregistered?: true;
};

/** 一份工厂总览快照：empty 是登记表为空（给了 root 时当前项目卡照出，见 factoryFor），error 是登记文件本身读不了（ok:false 的可打印错误）。 / One factory-overview snapshot: empty means an empty registry (the current project's card still rides when root is given, see factoryFor), error a registry file that cannot be read (readProjects' ok:false, with its printable error). */
export type Factory = {
  at: string;
  empty: boolean;
  error?: string;
  /**
   * 合计：前两项是各好卡之和；review / stuck 是各好卡快照里数之和，没有一张好卡有这两项数据（或没有好卡）时是
   * null、不是 0；forgeIncomplete 表示有好卡缺这两项数据（快照缺失 / 损坏 / 过期），此时数只是已有之和。
   * The totals: the first two are the good cards' sums; review / stuck sum the good cards' snapshot numbers and read
   * null (never 0) when no good card carries them (or there is no good card); forgeIncomplete means some good card
   * lacks the two (snapshot missing / corrupt / stale), in which case the numbers sum only what exists.
   */
  totals: { running: number; mergedToday: number; review: number | null; stuck: number | null; revertRate: number | null; forgeIncomplete: boolean };
  projects: FactoryCard[];
};

/** 空总览：接口侧兜底与空登记表共用（at 是现算时刻，合计 0 / 0 / null、待审 / 卡住 null 且不标不全、没有卡）。 / The empty overview: shared by the route's fallback and an empty registry (at is the computed instant, totals 0 / 0 / null with review / stuck null and not incomplete, no cards). */
export function emptyFactory(now: number): Factory {
  return {
    at: new Date(now).toISOString(),
    empty: true,
    totals: { running: 0, mergedToday: 0, review: null, stuck: null, revertRate: null, forgeIncomplete: false },
    projects: [],
  };
}

/**
 * 一个登记项目折成一张卡。判定顺序：路径非绝对或不存在 → missing；目录下没有 sandpipe 配置 → notProject；
 * run.lock 存在但解析不出租约、queue.json 存在但读不出快照、或读的过程中抛错 → broken——.sandcastle/.env 读
 * 不了不算（#1321 评审决定：当作没有额外秘密，卡照常出）。错卡只带默认值、不读工厂快照。名字与路径、以及
 * 快照里卡住票的标题 / 原因 / 阶段都是不可信文本：sanitizeText 剥控制字符 → redactP（consoleProjectRedactor：
 * 该项目自己 .sandcastle/.env 里的通知密钥与凭据键；控制台进程自己的 .env 由服务端整串 redact 覆盖）→
 * clipText，固定顺序。
 * Folds one registered project into one card. Judgment order: a non-absolute or missing path → missing; no
 * sandpipe config under the directory → notProject; a run.lock that exists but parses no lease, a queue.json that
 * exists but reads no snapshot, or a throw while reading → broken — an unreadable .sandcastle/.env does not count
 * (the #1321 review decision: it holds no extra secrets and the card still folds). An errored card keeps the defaults
 * and never reads the factory snapshot. The name and path, and the stuck tickets' title / reason / phase from the
 * snapshot, are all untrusted text: sanitizeText strips control characters, then redactP (consoleProjectRedactor:
 * the notify and credential secrets in the project's own .sandcastle/.env; the console process's own .env is covered
 * by the server's whole-body redact), then clipText — the fixed order.
 */
function cardFor(entry: ProjectEntry, o: { now: number; maxBytes?: number; deps?: LeaseDeps; localHost: string }): FactoryCard {
  const dir = entry.path;
  // redactor 读这个项目的 .sandcastle/.env（通知密钥与凭据键），建集合的任何一步读不了都把额外集合整个当空、
  // 绝不抛：卡照常出，文本的通用脱敏由服务端整串 redact 兜底，绝不冒出 factoryFor。
  // The redactor reads the project's own .sandcastle/.env (notify keys and credential keys); any step of the
  // assembly that can't be read drops the whole extra set and never throws: the card still folds, the text's
  // generic redaction is covered by the server's whole-body redact, and nothing escapes factoryFor.
  const redactP = consoleProjectRedactor(dir);
  const clean = (s: string, max: number): string => clipText(redactP(sanitizeText(s)), max);
  const card: FactoryCard = {
    name: clean(entry.name ?? basename(dir), CLIP),
    path: clean(dir, CLIP),
    controller: "offline",
    counts: { running: 0, mergedToday: 0, review: null, stuck: null },
    stuckCards: null,
    forgeAt: null,
    revertRate: null,
    merged30: 0,
    reverted30: 0,
  };
  try {
    if (!isAbsolute(dir) || !existsSync(dir)) return { ...card, error: "missing" };
    if (!isSandpipeProject(dir)) return { ...card, error: "notProject" };
    // run.lock：存在但解析不出（垃圾、pid 非正整数）是能检测出的损坏；解析得出的留给下面的控制器判定。
    // The run.lock: existing but unparseable (garbage, a non-positive-integer pid) is detectable corruption; a
    // parsed one is left for the controller judgment below.
    let lease: ReturnType<typeof readLease> = null;
    const lock = runLockPath(dir);
    if (existsSync(lock)) {
      lease = readLease(readFileSync(lock, "utf8"), o.localHost);
      if (lease === null) return { ...card, error: "broken" };
    }
    // queue.json：存在但读不出快照是另一种能检测出的损坏；缺失按没有快照（不是损坏）。 / The queue.json:
    // existing but unreadable is the other detectable corruption; missing counts as no snapshot (not corruption).
    if (existsSync(join(dir, QUEUE_JSON)) && readQueueSnapshot(dir) === undefined) return { ...card, error: "broken" };
    const merges = readMerges(dir, o.maxBytes);
    // 在做与看板同口径：runningDeliveries 全量（不剔遗留交付），只取个数。 / "Running" shares the board's rule:
    // all of runningDeliveries (leftover deliveries included), the length only.
    const running = runningDeliveries(dir, redactP).length;
    const mergedToday = merges.filter((m) => {
      const t = Date.parse(m.at);
      return Number.isFinite(t) && o.now - t <= DAY_MS;
    }).length;
    const counts = revertCounts(merges, readReverts(dir, o.maxBytes), o.now - WINDOW_MS, o.now);
    // 控制器照 snapshot.ts 的同一套判定：无租约或租约失效 offline，有效同机 online，有效不同机 otherHost。
    // The controller follows snapshot.ts's same judgment: no lease or an invalid one offline, valid on this
    // machine online, valid from another machine otherHost.
    const controller = controllerState(lease, o.deps);
    // 工厂快照是观测数据：坏文件、过期都只缺这三项，不把卡标错（ADR 0009）。
    // The factory snapshot is observational data: a broken or stale file only leaves these three fields out and
    // never marks the card errored (ADR 0009).
    const forge = forgeFor(readBoardForge(dir, o.maxBytes), o.now, clean);
    // 控制台运行记录（#1381）：存活探测照租约的注入口径（deps.alive，缺省 pidAlive）。readConsoleUrl 自己兜住全部
    // 失败并回 null——记录坏了不算这张卡坏；回 null 就不写这个键。
    // The console run record (#1381): the liveness probe follows the lease's injection rule (deps.alive, pidAlive
    // by default). readConsoleUrl absorbs every failure into null on its own — a bad record never breaks the card;
    // null leaves the key out.
    const consoleUrl = readConsoleUrl(dir, o.deps?.alive ?? pidAlive);
    return {
      ...card,
      controller,
      counts: { running, mergedToday, review: forge.review, stuck: forge.stuck },
      stuckCards: forge.stuckCards,
      forgeAt: forge.forgeAt,
      revertRate: counts.merged === 0 ? null : counts.reverted / counts.merged,
      merged30: counts.merged,
      reverted30: counts.reverted,
      ...(consoleUrl === null ? {} : { consoleUrl }),
    };
  } catch {
    return { ...card, error: "broken" };
  }
}

/** 工厂快照折出的卡上字段。 / The card fields folded out of the factory snapshot. */
type ForgeFields = { review: number | null; stuck: number | null; stuckCards: BoardForgeCard[] | null; forgeAt: string | null };

/**
 * 一张卡住票进卡：标题 / 原因 / 阶段是本机文件里的不可信文本，走卡片的同一条清洗链；原因 / 阶段没有、或清洗
 * 后是空串就不带键（页面按「原因未知」画）。
 * One stuck ticket onto the card: its title / reason / phase are untrusted text from a local file and go through the
 * card's same cleaning chain; a missing reason / phase, or one that cleans to an empty string, leaves the key out
 * (the page draws it as "reason unknown").
 */
function stuckCardFor(c: BoardForgeCard, clean: (s: string, max: number) => string): BoardForgeCard {
  const card: BoardForgeCard = { issue: c.issue, title: clean(c.title, CLIP) };
  const reason = c.reason === undefined ? "" : clean(c.reason, REASON_CLIP);
  const phase = c.phase === undefined ? "" : clean(c.phase, PHASE_CLIP);
  if (reason !== "") card.reason = reason;
  if (phase !== "") card.phase = phase;
  return card;
}

/**
 * 工厂快照折成卡上的待审 / 卡住数、卡住票前 5 张与数据时间：新鲜才有数，缺失 / 损坏 / 过期都是 null（不是 0，
 * 「没有数据」和「真没有卡住」分得开）。读得出 at 就带 forgeAt——过期也带，页面据此说出这份数有多旧；归一成
 * ISO 时刻，因为 Date.parse 认得夹着控制字符的旧写法，文件里的原串不能交给页面。
 * Folds the factory snapshot into the card's review / stuck counts, first 5 stuck tickets, and data instant: only a
 * fresh snapshot yields numbers, and a missing / corrupt / stale one reads null (never 0 — "no data" stays apart
 * from "nothing stuck"). A readable `at` always rides as forgeAt — stale included, so the page can say how old the
 * data is — normalized to an ISO instant, because Date.parse accepts legacy forms with control characters inside and
 * the file's raw string must not reach the page.
 */
function forgeFor(snap: BoardForge | undefined, now: number, clean: (s: string, max: number) => string): ForgeFields {
  const at = snap === undefined ? Number.NaN : Date.parse(snap.at);
  const forgeAt = Number.isFinite(at) ? new Date(at).toISOString() : null;
  if (snap === undefined || !isBoardForgeFresh(snap, now)) return { review: null, stuck: null, stuckCards: null, forgeAt };
  return {
    review: snap.review,
    stuck: snap.stuck,
    stuckCards: snap.stuckCards.slice(0, STUCK_SHOWN).map((c) => stuckCardFor(c, clean)),
    forgeAt,
  };
}

/** 顶部合计的类型（Factory 的 totals）。 / The top totals' type (Factory's totals). */
type Totals = Factory["totals"];

/**
 * 各张卡折成顶部合计（登记正常、空表、登记 ok:false 三个分支共用）：只加好卡，错卡跳过；在做与今日合并直接相加，
 * 回滚率是各项目 30 天分子分母相加后再除（比率不能先除后加），零合并 null。待审 / 卡住只加有数据的好卡：缺数据
 * （快照缺失 / 损坏 / 过期）的好卡不进和、只把 forgeIncomplete 标成 true；一张有数据的都没有时两项是 null、不是 0。
 * 错卡本来就不计入合计，缺不缺都不看。空数组回 emptyFactory 的那组合计（全 0、两项 null、不标不全）。
 * Folds the cards into the top totals (shared by the three branches: a normal registry, an empty one, and ok:false):
 * only good cards sum in and errored cards are skipped; running and merged today add up directly, and the revert
 * rate sums each project's 30-day numerator and denominator before dividing (a rate cannot be divided first and
 * summed after), null with zero merges. Review / stuck sum only the good cards that carry data: a good card without
 * it (snapshot missing / corrupt / stale) stays out of the sum and only turns forgeIncomplete true; when not one
 * card carries data both read null, never 0. Errored cards were never part of the totals, so their lack is never
 * consulted. An empty array answers emptyFactory's own set of totals (all zeros, both null, not incomplete).
 */
function totalsFor(projects: FactoryCard[]): Totals {
  let running = 0;
  let mergedToday = 0;
  let merged30 = 0;
  let reverted30 = 0;
  let review = 0;
  let stuck = 0;
  let forgeSeen = false;
  let forgeIncomplete = false;
  for (const p of projects) {
    // 错卡不计入合计（它的数字本来就是 0，这里显式跳过，口径不靠巧合）。 / An errored card stays out of the
    // totals (its numbers are 0 anyway; the skip here is explicit so the rule never rests on coincidence).
    if (p.error !== undefined) continue;
    running += p.counts.running;
    mergedToday += p.counts.mergedToday;
    merged30 += p.merged30;
    reverted30 += p.reverted30;
    // 待审 / 卡住出自同一份快照，要么都有要么都 null：缺数据的好卡不进和（null 加不得），只标出不全。
    // Review and stuck come from one snapshot, so both are present or both null: a good card without the data stays
    // out of the sum (null can't be added) and only flags the totals incomplete.
    if (p.counts.review !== null && p.counts.stuck !== null) {
      review += p.counts.review;
      stuck += p.counts.stuck;
      forgeSeen = true;
    } else {
      forgeIncomplete = true;
    }
  }
  // 一张有数据的好卡都没有：合计两项是 null，不冒充 0。 / Not one good card with data: both totals read null, never posing as 0.
  return { running, mergedToday, review: forgeSeen ? review : null, stuck: forgeSeen ? stuck : null, revertRate: merged30 === 0 ? null : reverted30 / merged30, forgeIncomplete };
}

/**
 * 登记表折成工厂总览：每个登记项目一张卡、逐项目单独 try（一张卡坏了不影响别的卡与合计）；合计见 totalsFor。
 * 登记文件读不了（ok:false）回 error 带可打印错误、没有卡；登记表为空回 empty:true。
 * 给了 root（#1408，控制台所在仓库）时，当前项目的卡始终在：三个分支里只要登记表没有它（按 sameProject 的真实路径
 * 口径找，#1397：符号链接、/var 与 /private/var 算同一个目录），就用它的真实路径另出一张卡、带 unregistered:true、
 * 排最前面，好卡照常计入合计；登记了就只出登记里的那一张、不带标志（只认绝对路径的登记项；旧登记文件里同一个
 * 目录存成两条的，也只出第一条，不重复计入合计——去重只管当前项目，别的项目的重复登记不动）。
 * ok:false 时 error 的口径不变，当前项目卡另外照出；空表时 empty 照旧是 true（说明块和当前项目卡同时出现）。
 * 当前项目卡和已登记的卡走同一个 cardFor，目录不存在 / 不是 sandpipe 项目时同样只把它自己标错。
 * 没给 root 时行为完全不变。
 * Folds the registry into the factory overview: one card per registered project, each folded in its own try (one
 * broken card never touches the others or the totals); the totals see totalsFor. An unreadable registry file
 * (ok:false) answers error with its printable message and no cards; an empty registry answers empty:true.
 * With root given (#1408, the console's own repository) the current project's card is always there: in all three
 * branches, whenever the registry lacks it (looked up by sameProject's real-path rule, #1397: a symlink, or /var
 * against /private/var, is one directory), one more card folds from its real path with unregistered:true, first in
 * the list, and a good card enters the totals as usual; once registered only the registered card appears, without
 * the flag (absolute rows only; a pre-#1397 registry holding the same directory twice also folds just its first row
 * and is not counted twice — the dedupe covers only the current project and leaves other projects' duplicate rows
 * alone). On ok:false error keeps its wording and the current project's card rides anyway; on an empty registry
 * empty stays true (the explanation block and the current project's card show together). The current project's card
 * takes the same cardFor as a registered one, so a missing directory or a non-sandpipe one likewise marks only its
 * own card. Without root nothing changes at all.
 */
export function factoryFor(list: { ok: true; list: ProjectEntry[] } | { ok: false; error: string }, o: { now: number; maxBytes?: number; deps?: LeaseDeps; root?: string }): Factory {
  const base = emptyFactory(o.now);
  // 主机名只在真要出卡时取（空表、ok:false 且没给 root 时不调注入的 hostname，和之前一样）。
  // The hostname is read only when a card really folds (an empty registry or ok:false without root never calls the injected hostname, as before).
  let localHost: string | undefined;
  const fold = (entry: ProjectEntry): FactoryCard => {
    localHost ??= o.deps?.hostname?.() ?? hostname();
    return cardFor(entry, { now: o.now, maxBytes: o.maxBytes, deps: o.deps, localHost });
  };
  // 当前项目没登记时的那张卡：用真实路径出（符号链接、/var 都回到真实写法），带标志。
  // The card for an unregistered current project: folded from the real path (symlinks and /var resolve back), with the flag.
  const unregisteredCard = (root: string): FactoryCard => ({ ...fold({ path: canonical(root) }), unregistered: true });
  if (!list.ok) {
    if (o.root === undefined) return { ...base, empty: false, error: list.error };
    const projects = [unregisteredCard(o.root)];
    return { ...base, empty: false, error: list.error, totals: totalsFor(projects), projects };
  }
  if (list.list.length === 0) {
    if (o.root === undefined) return base;
    const projects = [unregisteredCard(o.root)];
    // empty 照旧是 true：登记表确实为空，说明块和当前项目卡同时出现。 / empty stays true: the registry really is empty, and the explanation block and the current project's card show together.
    return { ...base, totals: totalsFor(projects), projects };
  }
  const projects: FactoryCard[] = [];
  let registered = false;
  for (const entry of list.list) {
    // 只认绝对路径的登记项：相对路径在 cardFor 里只会标 missing（出不了好卡），手工编辑的相对写法就算 resolve 后
    // 落在 root 上，也不能顶掉当前项目真正的那张卡。 / Only absolute rows count: a relative path can only fold
    // to missing in cardFor (never a good card), so a hand-edited relative spelling that resolves onto root must
    // not push the current project's real card out.
    if (o.root !== undefined && isAbsolute(entry.path) && sameProject(entry.path, o.root)) {
      // 登记里有当前项目：第一张照常出、不带标志；同一个目录的重复登记（#1397 之前的旧文件）不再出第二张。
      // The registry holds the current project: the first row folds as usual without the flag; a duplicate row for
      // the same directory (a pre-#1397 file) folds no second card.
      if (registered) continue;
      registered = true;
    }
    projects.push(fold(entry));
  }
  if (o.root !== undefined && !registered) projects.unshift(unregisteredCard(o.root));
  return { ...base, empty: false, totals: totalsFor(projects), projects };
}
