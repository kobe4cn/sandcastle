// 依赖面板（控制台二期 C4b，#1066，父票 #1032；ADR 0018 / 0020）：后台每 2 分钟（可注入）调一次 gather——
// 列范围内开着的议题、解析 Blocked by / Parent——经 depsLayout 折成整图加每个父议题的子图，缓存在进程里，
// state() 只读缓存：打开页面、刷新 SSE 都不会触发额外的平台调用。不新增存储、不进每 2 秒的 SSE 循环（2 分钟
// 一次的定时器自己拉自己）。与待办面板（todo-panel.ts）刻意相反的地方：拉取失败时把 issues / views 清成 []，
// 不拿旧图冒充新数据，error = 原因按 sanitizeText → redact → clipText 清洗后截 300（fetchedAt 仍是「最后一次
// 成功拉取的时刻」的语义，失败不清，页面按 error 显示「拉取失败」）；成功时清掉 error。标题在 refresh 成功
// 路径里按 sanitizeText(title) → redact → 按码点 clip 到 200 清洗（#1086）——先剥控制字符再脱敏，秘密中间
// 夹控制字符时按原值匹配认不出来（#1089 评审）；截断放在最后，截断点上的半段秘密认不出来，views 里的节点
// 标题和 issues 同源。gather 是同步的（execFileSync
// 列议题），只在定时器回调里跑，创建时不自动首拉（ui 在打印链接后用 setImmediate 触发，测试直接调
// refresh()）；抛错接住不外传——gather 同步调 forge，抛错会带崩控制台进程。返回值不是数组、议题号（含
// blockers / parent 里的）不是正整数时抛错走 error（fail-closed，forge 返回的畸形数据不进快照）。定时器
// unref()：面板不挡进程自然退出。
// The dependency panel (console phase 2 C4b, #1066, parent #1032; ADR 0018 / 0020): once every 2 minutes
// (injectable) a background pass calls gather — lists the in-range open issues and parses Blocked by / Parent — and
// folds them through depsLayout into the whole graph plus one subgraph per parent, cached in the process; state()
// only reads the cache, so opening the page or refreshing SSE never triggers an extra platform call. No new storage,
// never inside the 2-second SSE loop (the 2-minute timer pulls on its own). Deliberately opposite to the to-do panel
// (todo-panel.ts): a failed pull empties issues / views — the old graph never poses as fresh data — with error set to
// the reason cleaned through sanitizeText → redact → clipText at 300 (fetchedAt keeps its "last successful pull"
// meaning and survives a failure;
// the page shows "fetch failed" off error); a success clears the error. Titles are cleaned in the refresh success
// path as sanitizeText(title) → redact → code-point clip at 200 (#1086) — control characters go first, since a
// secret with controls inside never matches on the raw value (the #1089 review); truncation last, so a secret
// straddling the cut never survives as a half — and
// the node titles in views share that same source. gather is synchronous (execFileSync listing issues), so it only
// runs in the timer callback; construction never pulls (ui triggers the first pull with setImmediate after printing
// the link, tests call refresh() directly); a throw is caught, never rethrown — gather calls the forge synchronously,
// a rethrow would take the console process down. A non-array return or a non-positive-integer issue number (in
// blockers / parent too) throws into error (fail-closed, malformed forge data never reaches the snapshot). The timer
// is unref()ed: the panel never keeps the process alive on its own.
import { depsLayout, type DepsIssue, type DepsLayout, type DepsState4 } from "./deps-graph.ts";
import { blockersOf, parentOf } from "../guide.ts";
import type { Forge, ForgeIssue } from "../forge.ts";
import { loadProject, type Labels, type Project } from "../profile.ts";
import { redactingForge } from "../redact.ts";
import { inScope, rawScope, resolveScope, type Scope } from "../scope.ts";
import { sandcastleEnv } from "../models.ts";
import { clipText, consoleRedactor, sanitizeText } from "./redact.ts";
import { t } from "../term.ts";

/** 依赖面板的缓存状态：最后一次成功拉取的时刻（没拉过为 null）、上一次失败的原因（脱敏后）、议题行和布局视图（views[0] 是整图，之后每个父议题一项）。 / The panel's cached state: when the last successful pull happened (null before any), the last failure's reason (redacted), the issue rows and layout views (views[0] is the whole graph, then one entry per parent). */
export type DepsState = {
  fetchedAt: string | null;
  error?: string;
  issues: DepsIssue[];
  views: { parent: number | null; layout: DepsLayout }[];
};

/** 默认拉取间隔（ADR 0018：每 2 分钟）。 / The default pull interval (ADR 0018: every 2 minutes). */
const EVERY_MS = 120_000;
/** error 截断上限：失败原因可能带命令输出，进页面前截断。 / The error cap: a failure reason may carry command output, truncated before it reaches the page. */
const ERROR_LIMIT = 300;
/** 标题截断上限（#1066 验收标准）：先脱敏后截断。 / The title cap (#1066's acceptance criterion): redaction first, then truncation. */
const TITLE_LIMIT = 200;

/** 五态白名单：forge 返回的 state 不在里面的按畸形数据处理（fail-closed）。 / The five-state whitelist: a state outside it from the forge is malformed data (fail-closed). */
const STATES: readonly DepsState4[] = ["action", "review", "running", "blocked", "queued"];

/** 类型标签截断上限（#1302）：单个标签按码点截。 / The type-label cap (#1302): each label clipped by code point. */
const LABEL_LIMIT = 40;
/** 类型标签条数上限（#1302）：看板卡上最多 3 条。 / The type-label count cap (#1302): at most 3 on a board card. */
const TYPE_LABEL_MAX = 3;
/** 不算类型标签的固定词汇（#1302）：triage 五-role 词汇里不在项目配置里的几条（needs- 前缀另行筛）。 / Fixed vocabulary that never counts as a type label (#1302): the triage vocabulary entries outside the project config (a needs- prefix filters separately). */
const NON_TYPE_LABELS: readonly string[] = ["ready-for-agent", "ready-for-human", "wontfix"];
/** 不算类型标签的前缀（#1302）：triage 的 needs-、本系统的 sandcastle: 与沙箱分支的 branch:。 / Prefixes that never count as a type label (#1302): the triage needs-, this system's sandcastle: and the sandbox branch's branch:. */
const NON_TYPE_PREFIXES: readonly string[] = ["needs-", "sandcastle:", "branch:"];

/**
 * 一条标签清洗、去重、截条数（#1302）：按固定顺序 sanitizeText → redact → clipText（先剥控制字符、脱敏次之、
 * 截断最后），洗成空串或重复的丢掉，最多 TYPE_LABEL_MAX 条。
 * Cleans one label, dedups, caps the count (#1302): the fixed order sanitizeText → redact → clipText (control
 * characters first, redaction next, truncation last), empties and duplicates dropped, at most TYPE_LABEL_MAX kept.
 */
const capLabels = (labels: string[], redact: (s: string) => string): string[] => {
  const out: string[] = [];
  for (const l of labels) {
    const c = clipText(redact(sanitizeText(l)), LABEL_LIMIT);
    if (c === "" || out.includes(c)) continue;
    out.push(c);
    if (out.length >= TYPE_LABEL_MAX) break;
  }
  return out;
};

/**
 * forge 议题的标签筛出类型标签（#1302）：项目配置的 19 个标签值、triage 固定词汇、needs- / sandcastle: /
 * branch: 前缀都不算类型标签（它们是管线状态或分流标记），剩下按原顺序去重、最多 3 条——清洗交给 refresh
 * 的 capLabels（forge 返回先按原文筛，进 state 前统一清洗）。
 * Picks the type labels out of a forge issue's labels (#1302): the project config's 19 label values, the triage
 * vocabulary, and the needs- / sandcastle: / branch: prefixes never count (they are pipeline states or triage
 * markers); the rest dedup in order, at most 3 — cleaning goes to refresh's capLabels (the forge return filters
 * on the raw text, the state cleans uniformly before anything lands).
 */
const typeLabelsOf = (raw: string[], configured: Labels): string[] => {
  const banned = new Set<string>([...Object.values(configured), ...NON_TYPE_LABELS]);
  const out: string[] = [];
  for (const l of raw) {
    if (banned.has(l) || NON_TYPE_PREFIXES.some((p) => l.startsWith(p))) continue;
    if (!out.includes(l)) out.push(l);
    if (out.length >= TYPE_LABEL_MAX) break;
  }
  return out;
};

/**
 * 校验 gather 的返回（fail-closed）：必须是数组，议题号、blocker 和 parent 都得是正整数，否则抛错——forge
 * 返回的畸形数据不能当成「放行」进快照。
 * Validates gather's return (fail-closed): it must be an array and every issue number — in blockers / parent too —
 * a positive integer, throwing otherwise; malformed forge data must never slip into the snapshot as a pass.
 */
const validIssues = (raw: unknown): DepsIssue[] => {
  if (!Array.isArray(raw)) throw new Error(t("依赖面板：拉到的不是议题列表", "deps panel: the pull did not return an issue list"));
  const pos = (n: unknown): number => {
    if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) throw new Error(t("依赖面板：议题号不是正整数", "deps panel: an issue number is not a positive integer"));
    return n;
  };
  return raw.map((v) => {
    const i = v as Partial<DepsIssue>;
    if (!Array.isArray(i.blockers)) throw new Error(t("依赖面板：blockers 不是列表", "deps panel: blockers is not a list"));
    if (!STATES.includes(i.state as DepsState4)) throw new Error(t("依赖面板：议题状态不认得", "deps panel: unknown issue state"));
    const parent = i.parent;
    return {
      number: pos(i.number),
      title: typeof i.title === "string" ? i.title : "",
      state: i.state as DepsState4,
      blockers: i.blockers.map(pos),
      ...(parent === undefined ? {} : { parent: pos(parent) }),
      // labels 校验不过整键丢掉、不算畸形数据（#1302）：标签是看板卡的装饰信息，一条脏标签不该让整图报
      // 「拉取失败」；是字符串列表才带出去，由 refresh 清洗。
      // Invalid labels drop the whole key instead of counting as malformed data (#1302): labels decorate a board
      // card, one dirty label must not fail the whole graph's pull; only a string list rides out, cleaned by
      // refresh.
      ...(Array.isArray(i.labels) && i.labels.length > 0 && i.labels.every((l) => typeof l === "string") ? { labels: i.labels } : {}),
    };
  });
};

/**
 * 建依赖面板：refresh() 拉一次（成功整体替换、标题按 sanitizeText → redact → clipText 清洗截 200、清掉 error；
 * 失败 issues / views 清空、error 记清洗后的原因），state() 只读缓存，close() 清掉定时器。now / every 注入
 * （测试）；gather / redact 必给。构造函数不拉、不抛。
 * Builds the panel: refresh() pulls once (a success replaces wholesale with titles cleaned through sanitizeText →
 * redact → clipText at 200 and clears the error; a failure empties issues / views and records the cleaned
 * reason in error), state() only reads the cache, close() clears the timer. now / every are injected (for tests);
 * gather / redact are required. The constructor neither pulls nor throws.
 */
export function depsPanel(o: {
  gather: () => DepsIssue[];
  redact: (s: string) => string;
  now?: () => number;
  every?: number;
}): { state(): DepsState; refresh(): void; close(): void } {
  const now = o.now ?? Date.now;
  let state: DepsState = { fetchedAt: null, issues: [], views: [] };
  const refresh = (): void => {
    const at = now();
    try {
      // 标题按固定顺序清洗：先剥控制字符再脱敏，最后按码点截断（#1086；先剥控制字符，秘密中间夹控制字符时
      // redact 才认得出来，#1089 评审），布局吃同一份清洗后的行，节点标题不会绕过脱敏。
      // Titles are cleaned in the fixed order: strip control characters first so redact can match a secret with
      // controls inside, then clip by code point (#1086, #1089 review), and the layouts consume those same cleaned
      // rows, so node titles never bypass redaction.
      const issues = validIssues(o.gather()).map((i) => ({ ...i, title: clipText(o.redact(sanitizeText(i.title)), TITLE_LIMIT), ...(i.labels === undefined ? {} : { labels: capLabels(i.labels, o.redact) }) }));
      // views[0] 是整图；对整图 parents 里的每个父议题再排一份子图（页面下拉切换时直接取，不在浏览器里重算）。
      // views[0] is the whole graph; each parent in its parents gets one subgraph view (taken directly on the page's
      // dropdown switch, never recomputed in the browser).
      const whole = depsLayout(issues);
      const views: DepsState["views"] = [{ parent: null, layout: whole }];
      for (const p of whole.parents) views.push({ parent: p, layout: depsLayout(issues, p) });
      state = { fetchedAt: new Date(at).toISOString(), issues, views };
    } catch (e) {
      // 失败清掉旧图（不冒充新数据）；fetchedAt 仍是最后一次成功拉取的时刻；原因按 sanitizeText → redact →
      // clipText 清洗——截断放在最后，免得截断点上的秘密只剩认不出的半段。不往外抛：gather 同步调 forge，
      // 抛错会带崩控制台进程。
      // A failure empties the old graph (never posing as fresh data); fetchedAt still names the last successful pull;
      // the reason goes through sanitizeText → redact → clipText — truncation last, so a secret straddling the cut
      // never survives as a half. Never rethrown: gather calls the forge synchronously, a rethrow would take the
      // console process down.
      const message = e instanceof Error ? e.message : String(e);
      state = { ...state, issues: [], views: [], error: clipText(o.redact(sanitizeText(message)), ERROR_LIMIT) };
    }
  };
  const timer = setInterval(refresh, o.every ?? EVERY_MS);
  timer.unref();
  return { state: () => state, refresh, close: () => clearInterval(timer) };
}

/**
 * 一条议题折成依赖图的输入行：状态按 action（stuck / ready-for-human 标签）> review（pr-open 标签：PR 已开在
 * 等人审，#1157）> blocked（有 blocker 在本次列表里）> queued 取；blockers / parent 只解析正文（正文只拿来解析，
 * 不进快照）。blocker 指向列表外的也没关系——depsLayout 只认输入里出现的议题号。
 * Folds one ticket into a dependency-graph input row: the state takes action (stuck / ready-for-human label) over
 * review (the pr-open label: a PR is open awaiting human review, #1157) over blocked (a blocker present in this very
 * list) over queued; blockers / parent parse from the body only (the body is parsed, never snapshot). A blocker
 * pointing outside the list is fine — depsLayout only honors numbers present in the input.
 */
const toDepsIssue = (i: ForgeIssue, labels: Labels, numbers: Set<number>): DepsIssue => {
  const blockers = blockersOf(i.body);
  const parent = parentOf(i.body);
  let state: DepsState4 = "queued";
  if (i.labels.includes(labels.stuck) || i.labels.includes(labels.readyForHuman)) state = "action";
  else if (i.labels.includes(labels.prOpen)) state = "review";
  else if (blockers.some((b) => numbers.has(b))) state = "blocked";
  // 类型标签（#1302）：管线状态类筛掉后最多 3 条，进快照给看板卡当装饰；一条都不剩不带键。
  // Type labels (#1302): at most 3 after the pipeline-state ones are filtered, riding into the snapshot to
  // decorate a board card; the key is omitted when none survive.
  const typeLabels = typeLabelsOf(i.labels, labels);
  return { number: i.number, title: i.title, state, blockers, ...(parent === undefined ? {} : { parent }), ...(typeLabels.length === 0 ? {} : { labels: typeLabels }) };
};

/**
 * 建依赖面板的控制台接线（#1066）：读项目配置，forge 过控制台的脱敏（不用 redactKnown——控制台进程没登记
 * 运行期秘密，见 console/redact.ts 的注释），范围照 todo() 解析、在 gather 里懒解析（第一次成功后缓存，失败
 * 只算那一次）；列议题按项目的 picked 标签（不写死字符串），过 inScope 后逐条折成 DepsIssue。建面板本身不连
 * forge。deps.loadProject 供测试注入。loadProject 失败（配置读不到等）不退出：面板照建，gather 直接抛出原因，
 * 第一次 refresh 就把原因写进 error，页面显示「拉取失败」。返回值不是数组 / 议题号不是正整数的校验在
 * depsPanel 的 refresh 里（fail-closed）。
 * The console wiring for the deps panel (#1066): loads the project config, the forge goes through the console's
 * redaction (never redactKnown — the console process has no runtime secrets registered, see console/redact.ts's
 * comment), the scope resolves the way todo() does, lazily inside gather (cached after the first success, a failure
 * counting for that pull only); issues list on the project's picked label (never a hardcoded string), pass inScope,
 * and fold into DepsIssue rows one by one. Building the panel never reaches the forge. deps.loadProject is
 * injectable for tests. A loadProject failure (config missing and the like) doesn't exit: the panel is still built,
 * gather rethrows the reason, and the first refresh puts it into error for the page's "fetch failed" display. The
 * non-array / non-positive-integer checks live in depsPanel's refresh (fail-closed).
 */
export async function depsPanelFor(root: string, deps: { loadProject?: typeof loadProject } = {}): Promise<ReturnType<typeof depsPanel>> {
  const redact = consoleRedactor(root);
  let project: Project;
  let forge: Forge;
  try {
    project = await (deps.loadProject ?? loadProject)();
    forge = redactingForge(project.forge, redact);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return depsPanel({
      gather: () => {
        throw new Error(message);
      },
      redact,
    });
  }
  const { labels } = project;
  // 范围在 gather 里懒解析：`assignee:@me` 要同步连 forge（gh api user），不能卡在 listen 之前；第一次成功才
  // 缓存，解析抛错就让这次 gather 抛出、由 refresh 写进 error，下一次定时 refresh 再试。
  // The scope resolves lazily inside gather: `assignee:@me` reaches the forge synchronously (gh api user), which
  // must not block before listen; it's cached only after the first success, and a throw fails just this gather —
  // refresh puts it into error and the next timed refresh tries again.
  let scope: Scope | undefined;
  let resolved = false;
  return depsPanel({
    gather: () => {
      if (!resolved) {
        scope = resolveScope(rawScope(process.env.SANDCASTLE_SCOPE, sandcastleEnv().SANDCASTLE_SCOPE), () => forge.viewerLogin());
        resolved = true;
      }
      const list = forge.listOpenIssues([labels.picked]).filter((i) => inScope(scope, i));
      const numbers = new Set(list.map((i) => i.number));
      return list.map((i) => toDepsIssue(i, labels, numbers));
    },
    redact,
  });
}
