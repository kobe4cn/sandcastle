// 工厂总览（四）#1321 的数据层：按本机项目登记文件（#1318 的 readProjects）逐个项目读本地文件，算出每张
// 项目卡与顶部合计，经按需的 GET /api/factory 下发（ADR 0020「可视化不保存状态」，请求时现算；不进每 2 秒
// 的 SSE、不访问网络、不跑 git——「在做 / 今日合并」不调 boardForDir，它每次会跑 git remote get-url）。
// 本议题只给本地能可靠算出的字段：在做、今日合并、控制器 online / offline / otherHost、近 30 天回滚率；
// 待审、卡住两个数与卡住票列表固定 null（不传 forge 快照时这两列恒为空，给 0 会误导），数据来源待人拍板
// （#1323），字段名先占好。观测数据坏了按「没有」读（ADR 0009）：交付记录、merges、reverts 坏了读取层检测
// 不出，能真正检测出的损坏只有两种——run.lock 存在但解析不出租约、queue.json 存在但读不出快照，标 broken；
// 单个项目路径不存在 / 不是 sandpipe 项目也只把它那张卡标错，其他卡与合计照常。
// 正常卡再读该项目的控制台运行记录（#1381，console-record.ts）：记录有效且 pid 还活着才带 consoleUrl
// （http://127.0.0.1:<端口>/，不带 token），缺失、损坏、越界、pid 不在一律不带这个键，不算损坏、不动卡上其他字段。
// The factory overview's (part 4, #1321) data layer: per the local project registry (#1318's readProjects) each
// project's local files are read and folded into one card per project plus the top totals, served through the
// on-demand GET /api/factory (ADR 0020 "visualization stores no state", computed fresh per request; never inside
// the 2-second SSE, no network, no git — "running / merged today" does not call boardForDir, which runs git
// remote get-url every time). This ticket only carries the fields locally computable: running, merged today,
// the controller's online / offline / otherHost, and the 30-day revert rate; the review and stuck counts plus
// the stuck-card list stay null (without a forge snapshot those two columns are always empty, and 0 would
// mislead), their data source awaits a human decision (#1323), and the field names are reserved now. Broken
// observational data reads as "none" (ADR 0009): broken delivery records, merges and reverts are undetectable at
// the read layer, so the only detectable corruption is a run.lock that exists but parses no lease, or a queue.json
// that exists but reads no snapshot — marked broken; one project's missing path or non-project directory marks
// only its own card, the other cards and the totals carry on.
// A good card then reads the project's console run record (#1381, console-record.ts): only a valid record whose
// pid is still alive carries consoleUrl (http://127.0.0.1:<port>/, no token); missing, corrupt, out of range or a
// dead pid leaves the key out — never "broken", and no other field of the card moves.
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { LeaseDeps } from "../lease.ts";
import { readLease } from "../lease.ts";
import { pidAlive, runLockPath } from "../lifecycle.ts";
import { readMerges } from "../metrics.ts";
import { isSandpipeProject, type ProjectEntry } from "../projects.ts";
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

/** 一张项目卡：error 缺失是好卡；错卡数字全 0、revertRate null、controller offline，不计入合计。 / One project card: no error means a good card; an errored one carries all-zero numbers, a null revertRate and controller offline, and never enters the totals. */
export type FactoryCard = {
  name: string;
  path: string;
  error?: "missing" | "notProject" | "broken";
  controller: "online" | "offline" | "otherHost";
  counts: { running: number; mergedToday: number; review: null; stuck: null };
  stuckCards: null;
  revertRate: number | null;
  merged30: number;
  reverted30: number;
  /** 该项目的控制台在跑时的地址（#1381）：只有正常卡、且运行记录有效并 pid 存活时才带这个键；不带 token，登录仍要用那个控制台终端里打印的链接。 / That project's console address while it runs (#1381): present only on a good card whose run record is valid with a live pid; no token — signing in still takes the link printed in that console's terminal. */
  consoleUrl?: string;
};

/** 一份工厂总览快照：empty 是登记表为空（没有项目可看），error 是登记文件本身读不了（ok:false 的可打印错误）。 / One factory-overview snapshot: empty means an empty registry (nothing to look at), error a registry file that cannot be read (readProjects' ok:false, with its printable error). */
export type Factory = {
  at: string;
  empty: boolean;
  error?: string;
  totals: { running: number; mergedToday: number; revertRate: number | null };
  projects: FactoryCard[];
};

/** 空总览：接口侧兜底与空登记表共用（at 是现算时刻，合计 0 / 0 / null、没有卡）。 / The empty overview: shared by the route's fallback and an empty registry (at is the computed instant, totals 0 / 0 / null, no cards). */
export function emptyFactory(now: number): Factory {
  return { at: new Date(now).toISOString(), empty: true, totals: { running: 0, mergedToday: 0, revertRate: null }, projects: [] };
}

/**
 * 一个登记项目折成一张卡。判定顺序：路径非绝对或不存在 → missing；目录下没有 sandpipe 配置 → notProject；
 * run.lock 存在但解析不出租约、queue.json 存在但读不出快照、或读的过程中抛错 → broken——.sandcastle/.env 读
 * 不了不算（#1321 评审决定：当作没有额外秘密，卡照常出）。名字与路径是不可信文本：sanitizeText 剥控制字符 →
 * redactP（consoleProjectRedactor：该项目自己 .sandcastle/.env 里的通知密钥与凭据键；控制台进程自己的 .env 由
 * 服务端整串 redact 覆盖）→ clipText，固定顺序。
 * Folds one registered project into one card. Judgment order: a non-absolute or missing path → missing; no
 * sandpipe config under the directory → notProject; a run.lock that exists but parses no lease, a queue.json that
 * exists but reads no snapshot, or a throw while reading → broken — an unreadable .sandcastle/.env does not count
 * (the #1321 review decision: it holds no extra secrets and the card still folds). The name and path are untrusted
 * text: sanitizeText strips control characters, then redactP (consoleProjectRedactor: the notify and credential
 * secrets in the project's own .sandcastle/.env; the console process's own .env is covered by the server's whole-body
 * redact), then clipText — the fixed order.
 */
function cardFor(entry: ProjectEntry, o: { now: number; maxBytes?: number; deps?: LeaseDeps; localHost: string }): FactoryCard {
  const dir = entry.path;
  // redactor 读这个项目的 .sandcastle/.env（通知密钥与凭据键），建集合的任何一步读不了都把额外集合整个当空、
  // 绝不抛：卡照常出，文本的通用脱敏由服务端整串 redact 兜底，绝不冒出 factoryFor。
  // The redactor reads the project's own .sandcastle/.env (notify keys and credential keys); any step of the
  // assembly that can't be read drops the whole extra set and never throws: the card still folds, the text's
  // generic redaction is covered by the server's whole-body redact, and nothing escapes factoryFor.
  const redactP = consoleProjectRedactor(dir);
  const clean = (s: string): string => clipText(redactP(sanitizeText(s)), CLIP);
  const card: FactoryCard = {
    name: clean(entry.name ?? basename(dir)),
    path: clean(dir),
    controller: "offline",
    counts: { running: 0, mergedToday: 0, review: null, stuck: null },
    stuckCards: null,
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
    // 控制台运行记录（#1381）：存活探测照租约的注入口径（deps.alive，缺省 pidAlive）。readConsoleUrl 自己兜住全部
    // 失败并回 null——记录坏了不算这张卡坏；回 null 就不写这个键。
    // The console run record (#1381): the liveness probe follows the lease's injection rule (deps.alive, pidAlive
    // by default). readConsoleUrl absorbs every failure into null on its own — a bad record never breaks the card;
    // null leaves the key out.
    const consoleUrl = readConsoleUrl(dir, o.deps?.alive ?? pidAlive);
    return {
      ...card,
      controller,
      counts: { running, mergedToday, review: null, stuck: null },
      revertRate: counts.merged === 0 ? null : counts.reverted / counts.merged,
      merged30: counts.merged,
      reverted30: counts.reverted,
      ...(consoleUrl === null ? {} : { consoleUrl }),
    };
  } catch {
    return { ...card, error: "broken" };
  }
}

/**
 * 登记表折成工厂总览：每个登记项目一张卡、逐项目单独 try（一张卡坏了不影响别的卡与合计）；合计是各好卡
 * 之和，回滚率是各项目 30 天分子分母相加后再除（比率不能先除后加），零合并 null。登记文件读不了
 * （ok:false）回 error 带可打印错误、没有卡；登记表为空回 empty:true。
 * Folds the registry into the factory overview: one card per registered project, each folded in its own try (one
 * broken card never touches the others or the totals); the totals are the good cards' sums, and the revert rate
 * sums each project's 30-day numerator and denominator before dividing (a rate cannot be divided first and summed
 * after), null with zero merges. An unreadable registry file (ok:false) answers error with its printable message
 * and no cards; an empty registry answers empty:true.
 */
export function factoryFor(list: { ok: true; list: ProjectEntry[] } | { ok: false; error: string }, o: { now: number; maxBytes?: number; deps?: LeaseDeps }): Factory {
  const base = emptyFactory(o.now);
  if (!list.ok) return { ...base, empty: false, error: list.error };
  if (list.list.length === 0) return base;
  const localHost = o.deps?.hostname?.() ?? hostname();
  const projects = list.list.map((entry) => cardFor(entry, { now: o.now, maxBytes: o.maxBytes, deps: o.deps, localHost }));
  let running = 0;
  let mergedToday = 0;
  let merged30 = 0;
  let reverted30 = 0;
  for (const p of projects) {
    // 错卡不计入合计（它的数字本来就是 0，这里显式跳过，口径不靠巧合）。 / An errored card stays out of the
    // totals (its numbers are 0 anyway; the skip here is explicit so the rule never rests on coincidence).
    if (p.error !== undefined) continue;
    running += p.counts.running;
    mergedToday += p.counts.mergedToday;
    merged30 += p.merged30;
    reverted30 += p.reverted30;
  }
  return { ...base, empty: false, totals: { running, mergedToday, revertRate: merged30 === 0 ? null : reverted30 / merged30 }, projects };
}
