// 看板数据聚合（#1302）：把五个状态源按固定优先级归成五列——卡住（待办 stuck 或依赖图 action）> 待审
// （待办 prOpen 或依赖图 review）> 在跑（交付记录）> 待开工（队列 scheduled / skipped 行）> 已合并
// （merges.jsonl 且 at 在最近 24 小时内，含恰好 24 小时）。同一议题在多个来源里只进优先级最高的那一列：
// 议题号剥掉 # 后判重（待办 / 交付记录 / 合并记录是不带 # 的裸号，队列行可能带 #）。顶部四个计数
// （今日合并 / 在做 / 待审 / 卡住）直接取各列长度。
// 卡片带议题号（剥 # 的裸号，页面自己拼「等 #n」）、标题与类型标签，再按来源带：在跑卡带 phase /
// startedAt / slotState（交付记录原样，phase 清洗）；待审卡带 pr / prHref（待办项校验过的原样）、留 PR 的
// 原因（events.jsonl 里该议题最后一条 notify 为 leftForHuman / prAwaitingMerge 的事件的原因与阶段，文件顺序
// 靠后者算新，没有就不带）、结构化原因码（#1349：那条事件是 prAwaitingMerge 时带 leftCode autoMergeOff，
// 页面按它把「中文 / 英文」双语句换成界面语言的映射文案）与评审摘要（#1305：待办项的 review.summary，
// 待办面板清洗截过 300，这里再走一遍同一顺序）；待开工卡带 blockers（kind blockers 的行从 links 里挑 #数字
// 形式的文本）与
// queueReason（QueueRow.reason 原文）；卡住卡带待办项的 stuck 分类标记（待办面板清洗过的对象原样带，不重建）；
// 已合并卡带 pr 与 mergedAt。
// 标题、原因、评审摘要、phase、合并 PR 号按固定顺序清洗：sanitizeText → redact → clipText（标题 200、原因与
// 摘要 300、
// phase / PR 号 60）——先剥控制字符，脱敏才认得被转义序列劈开的秘密（#1089 评审），截断放最后，截断点上的
// 秘密不会只剩半段。类型标签原样拷贝依赖图同号议题的 labels——deps-panel 生成时已经按同一顺序清洗并筛过
// 管线状态类标签（≤3 条，#1302），这里不再动。
// boardFor 是纯函数：输入全部是普通数据（在跑交付、队列面板、待办 / 依赖图快照、合并记录、事件、时刻、
// 脱敏函数），不读文件、不连 forge，服务端每 2 秒一帧直接吃已读好的数据（控制台接线见 server.ts）。
// boardForDir 是目录入口（可信作者的确定评论：输入是一个项目目录——状态文件、队列快照、配置——输出五列
// 卡片与顶部统计，不绑当前控制台进程的内存状态；后续跨项目的「工厂总览」会对多个项目目录复用这个函数）：
// 自己读交付记录（runningDeliveries 剥 owner）、队列快照（queuePanel，带依赖图快照做「可能已关闭」反推）、
// merges.jsonl、events.jsonl（均夹单文件字节上限），坏文件按没有处理、不往外抛；待办与依赖图快照仍由
// 调用方以普通数据传入（它们缓存自 forge，目录里没有对应文件）。两份都没传时卡住列改读工厂快照
// board-forge.json（#1378 的 src/board-forge.ts，控制进程每轮写；#1379），待审列读同一份快照的 reviewCards
// （#1387）：新鲜（isBoardForgeFresh）才把卡住票、待审票合成待办项，过期 / 缺失 / 损坏照旧为空；旧文件没有
// reviewCards 时待审列为空。
// Board data aggregation (#1302): fold the five state sources into five columns by a fixed priority — stuck (a
// stuck to-do or a deps action) > review (a prOpen to-do or a deps review) > running (delivery records) > to-do
// (queue rows scheduled / skipped) > merged (merges.jsonl with at inside the last 24 hours, exactly 24 included).
// An issue present in several sources lands only in the highest-priority column: deduped on the issue number minus
// # (to-dos / delivery records / merge records carry bare numbers, queue rows may carry a #). The four top counters
// (merged today / running / review / stuck) are the column lengths.
// A card carries the issue number (bare, the page writes "等 #n" itself), the title and the type labels, plus per
// source: running cards carry phase / startedAt / slotState (verbatim from the delivery record, phase cleaned);
// review cards carry pr / prHref (verbatim from the validated to-do item), the left-PR reason (the reason and
// phase of that issue's last event in events.jsonl whose notify is leftForHuman / prAwaitingMerge, later file
// order winning, absent when there is none), the structured reason code (#1349: leftCode autoMergeOff when that
// event is prAwaitingMerge — the page swaps the "Chinese / English" dual sentence for the mapped text in the
// interface language off it) and the review summary (#1305: the to-do item's review.summary, cleaned and clipped
// at 300 by the to-do panel, run through the same order again here); to-do cards carry
// blockers (#-number texts picked from a
// kind-blockers row's links) and queueReason (QueueRow.reason verbatim); stuck cards carry the to-do item's stuck
// classification mark (the panel-cleaned object verbatim, never rebuilt); merged cards carry pr and mergedAt.
// Titles, reasons, the review summary, phase and the merged PR number go through the fixed cleaning order:
// sanitizeText → redact → clipText (titles 200, reasons and summaries 300, phase / PR number 60) — control
// characters go first so redact recognizes a
// secret split by escape sequences (#1089 review), truncation last so a secret straddling the cut never survives
// as a half. Type labels are copied verbatim from the same-numbered deps issue's labels — deps-panel already
// cleans them in that same order and filters the pipeline-state ones (≤3, #1302) when it builds them; untouched
// here.
// boardFor is a pure function: the input is all plain data (running deliveries, the queue panel, the to-do / deps
// snapshots, merge records, events, the instant, the redactor) — no file reads, no forge; the server feeds it the
// data each 2-second frame has already read (console wiring in server.ts). boardForDir is the directory entry (the
// trusted author's decision comment: the input is a project directory — state files, the queue snapshot, the
// config — and the output is the five columns plus the top counters, never bound to the current console process's
// memory; the future cross-project "factory overview" will reuse this function over several project directories):
// it reads the delivery records itself (runningDeliveries with the owner stripped), the queue snapshot (queuePanel,
// with the deps snapshot for the "possibly closed" back-inference), merges.jsonl and events.jsonl (each capped by
// a per-file byte limit), treating a broken file as none and never rethrowing; the to-do and deps snapshots still
// arrive from the caller as plain data (they are forge caches, no file behind them in the directory). With neither
// passed the stuck column reads the factory snapshot board-forge.json instead (#1378's src/board-forge.ts, written
// by the control process every pass; #1379), and the review column reads the same snapshot's reviewCards (#1387):
// only a fresh one (isBoardForgeFresh) turns its stuck and in-review tickets into to-do items, a stale / missing /
// corrupt one leaves both columns empty as before; an old file without reviewCards leaves the review column empty.
import { clipText, consoleProjectRedactor, sanitizeText } from "./redact.ts";
import { isBoardForgeFresh, readBoardForge, type BoardForge } from "../board-forge.ts";
import { readEvents, type FailureEvent } from "../events.ts";
import { readMerges, type MergeRecord } from "../metrics.ts";
import { FALLBACK_POLL_MS, queuePanel, repoWebBase, type QueuePanel } from "./queue-panel.ts";
import { runningDeliveries, stripOwner, type RunningDelivery } from "./run-panel.ts";
import type { DepsState } from "./deps-panel.ts";
import type { TodoState } from "./todo-panel.ts";
import type { StuckMark, TodoItem } from "../todo.ts";

/** 看板的五列键：待开工（队列待开工行）、在跑、卡住、待审、已合并（列名按页面顺序排，键名照快照字段）。 / The board's five column keys: to-do (queue rows waiting to start), running, stuck, review, merged (names in page order, keys matching the snapshot fields). */
export type BoardColumn = "todo" | "running" | "stuck" | "review" | "merged";

/** 一张看板卡：字段按来源可选（见模块头注释）。 / One board card: fields optional per source (see the module header). */
export type BoardCard = {
  issue: string;
  title: string;
  labels: string[];
  /** 在跑：阶段、开始时间（ISO 或 null）、控制器写的槽位状态。 / Running: phase, start time (ISO or null), the controller-written slot state. */
  phase?: string;
  startedAt?: string | null;
  slotState?: string | null;
  /** 待审：PR 号与链接（待办项原样）、留 PR 的原因与阶段（事件清洗后）、结构化原因码（#1349，最后一条留 PR 事件是 prAwaitingMerge 时为 autoMergeOff，页面用它按界面语言只显示一种原因）、评审摘要（#1305，待办项的 review.summary 再走一遍本模块清洗）。 / Review: the PR id and link (verbatim from the to-do item), the left-PR reason and phase (cleaned from the event), the structured reason code (#1349, autoMergeOff when that issue's last left-PR event is prAwaitingMerge — the page uses it to show only one reason in the interface language), the review summary (#1305, the to-do item's review.summary re-cleaned by this module). */
  pr?: string;
  prHref?: string;
  leftReason?: string;
  leftPhase?: string;
  leftCode?: "autoMergeOff";
  reviewSummary?: string;
  /** 待开工：等着的议题号（#数字 文本原样）、没开工的原因原文。 / To-do: the issue numbers waited on (#-number texts verbatim), the no-start reason verbatim. */
  blockers?: string[];
  queueReason?: string;
  /** 卡住：待办项的分类标记（原样）。 / Stuck: the to-do item's classification mark (verbatim). */
  stuck?: StuckMark;
  /** 已合并：PR 号（清洗后）与合并时刻。 / Merged: the PR number (cleaned) and the merge instant. */
  mergedAt?: string;
};

/** 一份看板：五列卡片加顶部统计（今日合并 / 在做 / 待审 / 卡住，各等于对应列长）。 / One board: the five columns plus the top counters (merged today / running / review / stuck, each the matching column's length). */
export type Board = {
  columns: Record<BoardColumn, BoardCard[]>;
  counts: { mergedToday: number; running: number; review: number; stuck: number };
};

/** 标题截断上限（与待办 / 依赖 / 队列面板一致）。 / The title cap (same as the to-do, deps and queue panels). */
const TITLE_LIMIT = 200;
/** 原因截断上限（与失败原因 / error 一致）。 / The reason cap (same as failure reasons and errors). */
const REASON_LIMIT = 300;
/** phase 与 PR 号截断上限。 / The cap for phase and the PR number. */
const PHASE_LIMIT = 60;
/** 已合并的 24 小时窗口（含恰好 24 小时）。 / The merged column's 24-hour window (exactly 24 included). */
const DAY_MS = 24 * 60 * 60 * 1000;
/** boardForDir 读 merges.jsonl / events.jsonl 的单文件字节上限（与队列快照同量级：超大文件不能拖住目录入口）。 / boardForDir's per-file byte cap for merges.jsonl / events.jsonl (the queue snapshot's order of magnitude: an oversized file must not slow the directory entry). */
const MAX_BYTES = 1024 * 1024;

/** 议题号剥一个前导 #（待办 / 交付记录 / 合并记录本来就是裸号，队列行可能带）。 / Strips one leading # from an issue number (to-dos / delivery records / merge records are already bare; queue rows may carry one). */
const bare = (issue: string): string => (issue.startsWith("#") ? issue.slice(1) : issue);

/**
 * 看板数据聚合的纯函数核心（#1302 验收标准 1）：五源归五列、同议题只进优先级最高的一列、四个计数取列长。
 * 不读文件不连 forge；字段清洗规则见模块头注释。
 * The pure-function core of board data aggregation (#1302's acceptance criterion 1): five sources into five
 * columns, one column per issue with the highest priority winning, the four counters equal to the column lengths.
 * No file reads, no forge; field cleaning per the module header.
 */
export function boardFor(o: {
  running: RunningDelivery[];
  queue: QueuePanel;
  todo?: TodoState;
  deps?: DepsState;
  merges: MergeRecord[];
  events: FailureEvent[];
  now: number;
  redact?: (s: string) => string;
}): Board {
  const redact = o.redact ?? ((s: string) => s);
  // 固定顺序清洗：sanitizeText → redact → clipText（先剥控制字符、脱敏次之、截断最后，#1089 评审）。
  // The fixed cleaning order: sanitizeText → redact → clipText (control characters first, redaction next,
  // truncation last, #1089 review).
  const clean = (s: string, max: number): string => clipText(redact(sanitizeText(s)), max);
  const columns: Record<BoardColumn, BoardCard[]> = { todo: [], running: [], stuck: [], review: [], merged: [] };
  // 判重集合：议题号剥 # 后，先到的列（优先级高）占住，后面的来源直接跳过。空号不进看板（fail-closed）。
  // The dedup set: the issue number minus #; the earlier column (higher priority) claims it and later sources
  // skip. An empty number never reaches the board (fail-closed).
  const seen = new Set<string>();
  const claim = (issue: string): boolean => {
    const k = bare(issue);
    if (k === "" || seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  // 标题按来源优先级取第一份非空：待办 > 队列行 > 依赖图；都没有是空串。待办项不论类别都算一份来源（它
  // 描述的是同一议题）。 / The title takes the first non-empty by source priority: to-do > queue row > deps
  // graph; empty when none. A to-do item counts as a source regardless of kind (it describes the same issue).
  const titles = new Map<string, string>();
  const offer = (issue: string, title: string | null | undefined): void => {
    if (!title) return;
    const k = bare(issue);
    if (k !== "" && !titles.has(k)) titles.set(k, title);
  };
  const todoItems = o.todo?.items ?? [];
  const depsIssues = o.deps?.issues ?? [];
  for (const item of todoItems) offer(item.issue, item.title);
  for (const row of o.queue.rows) offer(row.issue, row.title);
  for (const d of depsIssues) offer(String(d.number), d.title);
  const titleOf = (issue: string): string => clean(titles.get(bare(issue)) ?? "", TITLE_LIMIT);
  // 类型标签：依赖图同号议题的 labels 原样拷贝（deps-panel 已清洗并筛过），没有依赖图或没这条议题时空数组。
  // Type labels: the same-numbered deps issue's labels copied verbatim (deps-panel cleaned and filtered them
  // already); an empty array without a deps graph or without that issue.
  const labelsOf = (issue: string): string[] => {
    const k = bare(issue);
    const d = depsIssues.find((x) => String(x.number) === k);
    return d?.labels ? [...d.labels] : [];
  };
  // 留 PR 的原因：events.jsonl 里该议题最后一条 notify 为 leftForHuman / prAwaitingMerge 的事件（文件顺序靠后
  // 的算新，后面的覆盖前面的）；其他 notify 与不带 notify 的事件不参与、也不抵消已记下的。
  // The left-PR reason: that issue's last event in events.jsonl whose notify is leftForHuman / prAwaitingMerge
  // (later file order wins, later entries overwrite earlier ones); other notify kinds and notify-less events
  // neither take part nor cancel one already recorded.
  const leftEvents = new Map<string, FailureEvent>();
  for (const e of o.events) {
    if (e.issue === undefined) continue;
    if (e.notify !== "leftForHuman" && e.notify !== "prAwaitingMerge") continue;
    leftEvents.set(bare(e.issue), e);
  }
  // 留 PR 事件的展开（待审卡两个来源共用）：原因与阶段照旧清洗；结构化原因码（#1349）按事件类型派生——
  // 控制器里 prAwaitingMerge 只在 autoMerge 关着的两个出口产生（main.ts 的 leaveForHuman），页面用它把
  // 「中文 / 英文」双语句换成界面语言的映射文案；leftForHuman 出口多样，不猜码。不改事件格式（ADR 0018）。
  // The left event's expansion (shared by the review card's two sources): the reason and phase cleaned as before;
  // the structured reason code (#1349) derives from the event kind — prAwaitingMerge is only produced by the two
  // autoMerge-off exits in the controller (main.ts's leaveForHuman), and the page uses the code to swap the
  // "Chinese / English" dual sentence for the mapped text in the interface language; the leftForHuman exits are
  // too varied to guess a code. The event format stays untouched (ADR 0018).
  const leftFields = (left: FailureEvent | undefined): Partial<Pick<BoardCard, "leftReason" | "leftPhase" | "leftCode">> =>
    left === undefined
      ? {}
      : {
          leftReason: clean(left.reason, REASON_LIMIT),
          leftPhase: clean(left.phase, PHASE_LIMIT),
          ...(left.notify === "prAwaitingMerge" ? { leftCode: "autoMergeOff" as const } : {}),
        };

  // —— 卡住（最高优先级）：待办 stuck 项在前、依赖图 action 在后。 / Stuck (highest priority): stuck to-do
  // items first, deps action issues after.
  for (const item of todoItems) {
    if (item.kind !== "stuck" || !claim(item.issue)) continue;
    columns.stuck.push({ issue: bare(item.issue), title: titleOf(item.issue), labels: labelsOf(item.issue), ...(item.stuck === undefined ? {} : { stuck: item.stuck }) });
  }
  for (const d of depsIssues) {
    if (d.state !== "action" || !claim(String(d.number))) continue;
    columns.stuck.push({ issue: String(d.number), title: titleOf(String(d.number)), labels: labelsOf(String(d.number)) });
  }
  // —— 待审：待办 prOpen 项在前（pr / prHref 原样）、依赖图 review 在后；两类都带留 PR 的原因（有才带）。
  // Review: prOpen to-do items first (pr / prHref verbatim), deps review issues after; both carry the left-PR
  // reason when there is one.
  for (const item of todoItems) {
    if (item.kind !== "prOpen" || !claim(item.issue)) continue;
    const left = leftEvents.get(bare(item.issue));
    columns.review.push({
      issue: bare(item.issue),
      title: titleOf(item.issue),
      labels: labelsOf(item.issue),
      ...(item.pr === undefined ? {} : { ...(item.pr.id === undefined ? {} : { pr: item.pr.id }), ...(item.pr.url === undefined ? {} : { prHref: item.pr.url }) }),
      // 评审摘要（#1305）：待办项的 review.summary 只在 prOpen 项上有，走与标题 / 原因同一套清洗再进卡。
      // The review summary (#1305): the to-do item's review.summary exists only on prOpen items, re-cleaned by
      // the same pipeline as titles and reasons before reaching the card.
      ...(item.review === undefined ? {} : { reviewSummary: clean(item.review.summary, REASON_LIMIT) }),
      ...leftFields(left),
    });
  }
  for (const d of depsIssues) {
    if (d.state !== "review" || !claim(String(d.number))) continue;
    const left = leftEvents.get(String(d.number));
    columns.review.push({
      issue: String(d.number),
      title: titleOf(String(d.number)),
      labels: labelsOf(String(d.number)),
      ...leftFields(left),
    });
  }
  // —— 在跑：交付记录（phase 清洗、startedAt / slotState 原样）。 / Running: delivery records (phase cleaned,
  // startedAt / slotState verbatim).
  for (const d of o.running) {
    if (!claim(d.issue)) continue;
    columns.running.push({ issue: bare(d.issue), title: titleOf(d.issue), labels: labelsOf(d.issue), phase: clean(d.phase, PHASE_LIMIT), startedAt: d.startedAt, slotState: d.slotState });
  }
  // —— 待开工：队列 scheduled / skipped 行（blockers 只认 kind blockers 的行里 #数字 形式的文本；
  // queueReason 原文清洗，空串不带）。running / ended / gone 行不进看板（在跑卡只认交付记录，派生态是
  // 队列面板自己的交叉核对结果）。
  // To-do: queue rows scheduled / skipped (blockers only #-number texts among a kind-blockers row's links;
  // queueReason cleaned verbatim, absent on an empty string). Rows running / ended / gone never reach the board
  // (the running card only trusts delivery records; the derived states are the queue panel's own cross-checks).
  for (const row of o.queue.rows) {
    if ((row.state !== "scheduled" && row.state !== "skipped") || !claim(row.issue)) continue;
    const card: BoardCard = { issue: bare(row.issue), title: titleOf(row.issue), labels: labelsOf(row.issue) };
    if (row.kind === "blockers") {
      const blockers = row.links.filter((l) => /^#\d+$/.test(l.text)).map((l) => l.text);
      if (blockers.length > 0) card.blockers = blockers;
    }
    if (row.reason !== "") card.queueReason = clean(row.reason, REASON_LIMIT);
    columns.todo.push(card);
  }
  // —— 已合并：merges.jsonl 里 at 在最近 24 小时内（含恰好 24 小时；解析不了的时刻不进），PR 号清洗。
  // Merged: merges.jsonl records with at inside the last 24 hours (exactly 24 included; an unparseable instant
  // stays out), the PR number cleaned.
  for (const m of o.merges) {
    const ms = Date.parse(m.at);
    if (!Number.isFinite(ms) || o.now - ms > DAY_MS) continue;
    if (!claim(m.issue)) continue;
    columns.merged.push({ issue: bare(m.issue), title: titleOf(m.issue), labels: labelsOf(m.issue), pr: clean(m.pr, PHASE_LIMIT), mergedAt: m.at });
  }
  // 四个计数与列长一致（今日合并 = 已合并列长）。 / The four counters equal the column lengths (merged today =
  // the merged column's length).
  return { columns, counts: { mergedToday: columns.merged.length, running: columns.running.length, review: columns.review.length, stuck: columns.stuck.length } };
}

/**
 * 工厂快照折成卡住列、待审列的待办（#1379 卡住、#1387 待审）：每张卡住票合成一条 kind stuck 的待办项，每张
 * 待审票合成一条 kind prOpen 的待办项。boardFor 对 stuck 标记原样带、不清洗，所以清洗在这里做完：标题走本模块的
 * 固定顺序（标题 200），原因 / 阶段清洗后放进标记的 excerpt / stage（原因 300、阶段 60；没有、或清洗后是空串就
 * 不带键，卡上只有「出错停下」一行、没有摘录正文）。mode 取 error——快照不记是等人拍板还是出错停下，页面对 error
 * 画出「出错停下」与原因摘录。待审项只有议题号和标题：快照不存 PR 号 / 链接 / 评审摘要，卡上就不带（留 PR 的原因
 * 照旧由 boardFor 从 events.jsonl 补）。同一张票在两份清单里都有时两条都合成，归哪一列由 boardFor 的优先级定
 * （卡住 > 待审）。waitedMs / overdue 快照里没有，置 0 / false（看板卡片不带它们）。redactFor 只在真有卡要清洗时才调
 * （没快照时不白建 redactor）。快照缺失或过期（isBoardForgeFresh）回 undefined——两列照旧为空，不拿旧文件充数。
 * The factory snapshot folded into the stuck and review columns' to-do (#1379 stuck, #1387 review): each stuck
 * ticket becomes one kind-stuck to-do item and each in-review ticket one kind-prOpen item. boardFor carries the stuck
 * mark verbatim without cleaning, so the cleaning finishes here: the title goes through this module's fixed order
 * (title 200), and the reason / phase, cleaned, land in the mark's excerpt / stage (reason 300, phase 60; absent, or
 * cleaning to an empty string, leaves the key out and the card shows only the "stopped on error" line, no excerpt
 * body). mode is error — the snapshot doesn't record whether a ticket awaits a decision or stopped on an error,
 * and the page draws an error mark as "stopped on error" with the reason excerpt. An in-review item carries only the
 * issue number and title: the snapshot keeps no PR number / link / review summary, so the card has none (the left-PR
 * reason still comes from events.jsonl in boardFor). A ticket on both lists becomes two items and boardFor's priority
 * picks its column (stuck > review). waitedMs / overdue aren't in the snapshot and sit at 0 / false (a board card
 * never carries them). redactFor is only called once there really is a card to clean (no redactor is built for
 * nothing when there's no snapshot). A missing or stale snapshot (isBoardForgeFresh) returns undefined — both columns
 * stay empty as before, old numbers never pose as current.
 */
function forgeTodo(snap: BoardForge | undefined, now: number, redactFor: () => (s: string) => string): TodoState | undefined {
  if (snap === undefined || !isBoardForgeFresh(snap, now)) return undefined;
  const redact = redactFor();
  // 与 boardFor 的 clean 同一条链。 / The same chain as boardFor's clean.
  const clean = (s: string, max: number): string => clipText(redact(sanitizeText(s)), max);
  const items: TodoItem[] = snap.stuckCards.map((c): TodoItem => {
    const excerpt = c.reason === undefined ? "" : clean(c.reason, REASON_LIMIT);
    const stage = c.phase === undefined ? "" : clean(c.phase, PHASE_LIMIT);
    return {
      kind: "stuck",
      issue: String(c.issue),
      title: clean(c.title, TITLE_LIMIT),
      waitedMs: 0,
      overdue: false,
      stuck: { mode: "error", ...(excerpt === "" ? {} : { excerpt }), ...(stage === "" ? {} : { stage }) },
    };
  });
  // 待审票（#1387）：快照里的标题是本机文件里的不可信输入，过同一条清洗链（标题 200）。
  // In-review tickets (#1387): the snapshot's title is untrusted input from a local file and goes through the same
  // cleaning chain (title 200).
  for (const c of snap.reviewCards) {
    items.push({ kind: "prOpen", issue: String(c.issue), title: clean(c.title, TITLE_LIMIT), waitedMs: 0, overdue: false });
  }
  // at 归一成 ISO 时刻：isBoardForgeFresh 刚验过它解析得出时刻；原串不往外带（Date.parse 认夹着控制字符的旧写法）。
  // `at` normalized to an ISO instant: isBoardForgeFresh just verified it parses; the raw string never leaves
  // (Date.parse accepts legacy forms with control characters inside).
  return { items, fetchedAt: new Date(Date.parse(snap.at)).toISOString() };
}

/**
 * 目录入口（可信作者的确定评论）：输入一个项目目录（状态文件、队列快照、配置），输出五列卡片与顶部统计。
 * 交付记录、队列快照、merges.jsonl、events.jsonl 自己读（坏文件按没有，不往外抛；merges / events 夹单文件
 * 字节上限）；待办与依赖图快照由调用方以普通数据传入（可选）。两份都没传时卡住列读工厂快照 board-forge.json
 * （#1378，夹同一个字节上限），待审列读同一份快照的 reviewCards（#1387）：新鲜才用，过期 / 缺失 / 损坏照旧为空；
 * 快照里的文本是本机文件里的不可信输入，过本模块的固定清洗，没传 `redact` 时用这个项目自己的 .sandcastle/.env 脱敏。
 * `now` 缺省取当前时刻（测试注入），`redact` 透传给交付记录的日志尾、队列面板与快照文本。给后续跨项目的
 * 「工厂总览」复用：一个项目目录一次调用。
 * The directory entry (the trusted author's decision comment): the input is a project directory (state files, the
 * queue snapshot, the config), the output the five columns plus the top counters. It reads the delivery records,
 * queue snapshot, merges.jsonl and events.jsonl itself (a broken file counts as none, never rethrown; merges /
 * events capped per file); the to-do and deps snapshots arrive from the caller as plain data (optional). With
 * neither passed the stuck column reads the factory snapshot board-forge.json (#1378, under the same byte cap) and
 * the review column reads the same snapshot's reviewCards (#1387): only a fresh one is used, a stale / missing /
 * corrupt one leaves both empty as before; the snapshot's text is untrusted input from a local file and goes
 * through this module's fixed cleaning, redacted by the project's own .sandcastle/.env when no `redact` is passed.
 * `now` defaults to the current instant (injected in tests) and `redact` rides through to the delivery records' log
 * tails, the queue panel and the snapshot text. Built for the future cross-project "factory overview" to reuse: one
 * call per project directory.
 */
export function boardForDir(root: string, o: { todo?: TodoState; deps?: DepsState; now?: number; redact?: (s: string) => string; maxBytes?: number; pollIntervalMs?: number } = {}): Board {
  const now = o.now ?? Date.now();
  // 每份输入各自兜底：交付记录读不了是在跑列为空，队列快照读不了是 queuePanel 自己的 none / corrupt，合并
  // 记录 / 事件读不了是对应列没有数据——目录入口永不外抛。
  // Each input falls back on its own: unreadable delivery records empty the running column, an unreadable queue
  // snapshot is queuePanel's own none / corrupt, unreadable merges / events leave the matching column without
  // data — the directory entry never rethrows.
  let running: RunningDelivery[] = [];
  try {
    running = runningDeliveries(root, o.redact).map(stripOwner);
  } catch {
    running = [];
  }
  let merges: MergeRecord[] = [];
  try {
    merges = readMerges(root, o.maxBytes ?? MAX_BYTES);
  } catch {
    merges = [];
  }
  let events: FailureEvent[] = [];
  try {
    events = readEvents(root, o.maxBytes ?? MAX_BYTES);
  } catch {
    events = [];
  }
  // 队列快照照队列面板自己的口径读（过期阈值 = 2 个调度周期，注入缺省兜底 20 分钟）；依赖图快照传入做
  // 「可能已关闭」反推。 / The queue snapshot reads by the queue panel's own rules (staleness threshold = two
  // poll intervals, the 20-minute fallback when injected default); the deps snapshot rides in for the "possibly
  // closed" back-inference.
  const queue = queuePanel(root, new Date(now), repoWebBase(root), o.redact, undefined, undefined, 2 * (o.pollIntervalMs ?? FALLBACK_POLL_MS), o.deps);
  // 待办、依赖图都没传才读工厂快照：传了任一份，调用方给的就是 forge 的现况，比落盘的快照新，不再混进快照里的
  // 卡住票、待审票。快照读不了、清洗时抛错都只当没有快照（目录入口永不外抛）。
  // The factory snapshot is read only when neither the to-do nor the deps snapshot was passed: with either one the
  // caller hands over the live forge state, newer than the snapshot on disk, and the snapshot's stuck and in-review
  // tickets never mix in. An unreadable snapshot or a throw while cleaning both count as no snapshot (the directory
  // entry never rethrows).
  let todo: TodoState | undefined = o.todo;
  if (o.todo === undefined && o.deps === undefined) {
    try {
      todo = forgeTodo(readBoardForge(root, o.maxBytes ?? MAX_BYTES), now, () => o.redact ?? consoleProjectRedactor(root));
    } catch {
      todo = undefined;
    }
  }
  return boardFor({
    running,
    queue,
    ...(todo === undefined ? {} : { todo }),
    ...(o.deps === undefined ? {} : { deps: o.deps }),
    merges,
    events,
    now,
    ...(o.redact === undefined ? {} : { redact: o.redact }),
  });
}
