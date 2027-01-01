// 看板假 DOM 共享件（#1316 拍板：e2e 用进程内假 DOM 调 renderBoard，真浏览器留给验收会话）。
// #1345 的动效沙箱从此抽到这里，#1347 的演示场景 e2e 复用同一套元素与沙箱。#1412 起警告横幅（renderBanners 抠出来跑）
// 用的最小假元素与 document 也在这里：控制台的单测和场景 e2e 共用。
// / Shared fake DOM for the board (#1316 decided: e2e drives renderBoard on an in-process fake DOM; real
// browser checks stay with the verify session). The #1345 motion sandbox is lifted here, and the #1347 demo
// scenario e2e reuses the same elements and sandbox. Since #1412 the minimal fake element and document for the
// warning banner (renderBanners lifted out and run) live here too, shared by the console's unit tests and scenario e2e.
import { consolePage } from "../src/console/page.ts";
import { stuckCategoryLabels } from "../src/console/stuck.ts";

// 一个看板动效世界：手动 rAF 队列（带时间戳）与计时器、摘除日志与排版探针都挂在世界对象上，
// 每个测试自建一份互不串台。 / One board-motion world: a manual rAF queue (with timestamps) and clock,
// plus the detach log and layout probe, all hung off the world object so each test builds its own.
export type BoardWorld = {
  ts: number;
  rafQ: ((ts: number) => void)[];
  clock: (() => void)[];
  detachLog: string[];
  layoutProbe: (() => void) | null;
  // 只冲一轮：把当前队列快照逐个跑掉，冲刷过程中新入队的留给下一轮——boardTick 的步进回调会反复
  // 重排自己，整队排空会让假 rAF 死循环。 / One round only: run the queued callbacks once from a
  // snapshot; anything queued during the flush waits for the next round — boardTick's step re-queues
  // itself, so draining to empty would loop the fake rAF forever.
  flushRaf(): void;
  setTimeoutFake(fn: () => void): number;
  clearTimeoutFake(id: number): void;
  // 计时器先全部出队再执行：fin 内部的 clearTimeout 按序号过滤的是「当前」数组，边执行边清会把还没跑的
  // 兜底 fin 误删（#1343 的同类坑：序号是入队时的位置，出队后错位）。 / The timers all dequeue first, then
  // run: a fin's inner clearTimeout filters the CURRENT array by id, so draining while running would drop a
  // fallback fin that hasn't fired yet (the same trap as #1343 — ids are enqueue-time positions and shift
  // once dequeueing starts).
  runClock(): void;
};

export function boardWorld(): BoardWorld {
  const w: BoardWorld = {
    ts: 1000,
    rafQ: [],
    clock: [],
    detachLog: [],
    layoutProbe: null,
    flushRaf(): void {
      const q = w.rafQ.splice(0, w.rafQ.length);
      for (let i = 0; i < q.length; i++) q[i](w.ts);
      w.ts += 100;
    },
    setTimeoutFake(fn: () => void): number {
      w.clock.push(fn);
      return w.clock.length;
    },
    clearTimeoutFake(id: number): void {
      w.clock = w.clock.filter((_, i) => i !== id - 1);
    },
    runClock(): void {
      const fns = w.clock;
      w.clock = [];
      for (let i = 0; i < fns.length; i++) fns[i]();
    },
  };
  return w;
}

// 动效版假元素：appendChild / insertBefore / removeChild 都是移动语义（真 DOM 语义，FLIP 的跨列移动靠它），
// 每次把已挂着的 li 摘下都记进世界的 detachLog（对应浏览器里 MutationObserver 看到的 removed）；
// getBoundingClientRect 按列序号与列内下标出确定性的假坐标——FLIP 的 dx / dy 因此可精确断言。
// / The motion fake element: appendChild / insertBefore / removeChild all move (real DOM semantics — the
// FLIP cross-column move rides on them), and every detach of a mounted li lands in the world's detachLog
// (what a browser MutationObserver would see as removed); getBoundingClientRect gives deterministic fake
// coordinates from the column index and the in-column position — so FLIP's dx / dy can be asserted exactly.
export class MotionEl {
  kids: MotionEl[] = [];
  id = "";
  tag = "";
  #text = "";
  className = "";
  hidden = false;
  href = "";
  title = "";
  target = "";
  rel = "";
  open = false;
  tabIndex = 0;
  listeners: Record<string, (() => void)[]> = {};
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  parentNode: MotionEl | null = null;
  w: BoardWorld;
  constructor(w: BoardWorld) {
    this.w = w;
  }
  get textContent(): string {
    return this.#text;
  }
  set textContent(v: string) {
    for (const k of this.kids) {
      if (k.attrs["data-issue"]) this.w.detachLog.push(k.attrs["data-issue"]);
      k.parentNode = null;
    }
    this.kids = [];
    this.#text = v;
  }
  appendChild(c: MotionEl): MotionEl {
    if (c.parentNode !== null) {
      if (c.attrs["data-issue"]) this.w.detachLog.push(c.attrs["data-issue"]);
      const i = c.parentNode.kids.indexOf(c);
      if (i >= 0) c.parentNode.kids.splice(i, 1);
    }
    this.kids.push(c);
    c.parentNode = this;
    return c;
  }
  removeChild(c: MotionEl): MotionEl {
    const i = this.kids.indexOf(c);
    if (i >= 0) this.kids.splice(i, 1);
    if (c.attrs["data-issue"]) this.w.detachLog.push(c.attrs["data-issue"]);
    c.parentNode = null;
    return c;
  }
  get children(): MotionEl[] {
    return this.kids;
  }
  insertBefore(c: MotionEl, ref: MotionEl | null): MotionEl {
    if (c.parentNode !== null) {
      if (c.attrs["data-issue"]) this.w.detachLog.push(c.attrs["data-issue"]);
      const i = c.parentNode.kids.indexOf(c);
      if (i >= 0) c.parentNode.kids.splice(i, 1);
    }
    const at = ref === null ? -1 : this.kids.indexOf(ref);
    if (at < 0) this.kids.push(c);
    else this.kids.splice(at, 0, c);
    c.parentNode = this;
    return c;
  }
  addEventListener(type: string, fn: () => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  setAttribute(n: string, v: string): void {
    this.attrs[n] = v;
  }
  getAttribute(n: string): string | null {
    return n in this.attrs ? this.attrs[n] : null;
  }
  classList = {
    contains: (c: string): boolean => this.className.split(" ").includes(c),
    add: (c: string): void => {
      if (!this.classList.contains(c)) this.className = (this.className + " " + c).trim();
    },
    remove: (c: string): void => {
      this.className = this.className.split(" ").filter((x) => x !== c).join(" ");
    },
  };
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    if (this.w.layoutProbe !== null) this.w.layoutProbe();
    const COLS = ["todo", "running", "stuck", "review", "merged"];
    const colOf = (e: MotionEl | null): number => (e !== null && e.id.indexOf("bd-list-") === 0 ? COLS.indexOf(e.id.slice(8)) : -1);
    const cu = colOf(this);
    // 列 ul 的高度 = 在流的卡数 × 50（#1372：renderBoard 改动 DOM 前量它，离场淡出期间写进 min-height）。
    // / A column ul's height = in-flow cards × 50 (#1372: renderBoard measures it before touching the DOM and
    // writes it into min-height for the leave fade).
    if (cu >= 0) return { left: 1000 + cu * 500, top: 10000, width: 200, height: this.kids.length * 50 };
    const p = this.parentNode;
    if (p === null) return { left: 0, top: 0, width: 120, height: 40 };
    const cp = colOf(p);
    if (cp < 0) return { left: 0, top: 0, width: 120, height: 40 };
    return { left: 1000 + cp * 500, top: 10010 + 50 * p.kids.indexOf(this), width: 120, height: 40 };
  }
  querySelectorAll(sel: string): MotionEl[] {
    const out: MotionEl[] = [];
    const walk = (e: MotionEl): void => {
      for (const k of e.kids) {
        if (k.tag === sel) out.push(k);
        walk(k);
      }
    };
    walk(this);
    return out;
  }
}

export function mkBoardDoc(els: Map<string, MotionEl>, w: BoardWorld) {
  return {
    getElementById: (id: string): MotionEl => {
      let e = els.get(id);
      if (!e) {
        e = new MotionEl(w);
        e.id = id;
        els.set(id, e);
      }
      return e;
    },
    createElement: (tag: string): MotionEl => {
      const e = new MotionEl(w);
      e.tag = tag;
      return e;
    },
    // 并发位置的圆环走 createElementNS 画 SVG（命名空间参数原样收下）。 / The concurrency slot's ring
    // draws its SVG through createElementNS (the namespace argument taken as is).
    createElementNS: (_ns: string, tag: string): MotionEl => {
      const e = new MotionEl(w);
      e.tag = tag;
      return e;
    },
  };
}

// BD 文案表：键形照真页面，值用测试固定串。 / The BD copy table: key shape mirrors the real page, values
// are fixed test strings.
export const BOARD_BD = {
  cols: { todo: "待开工", running: "在做", stuck: "卡住", review: "待审", merged: "已合并" },
  empty: { todo: "队列里没有等待开工的议题", running: "现在没有进行中的交付", stuck: "没有卡住等你处理的议题", review: "没有等你评审的 PR", merged: "最近 24 小时没有合并" },
  c: { merged: "今日合并", running: "在做", review: "待审", stuck: "卡住" },
  idle: "空闲",
  progress: "第 {n}/6 步",
  steps: ["准备", "实现", "验证", "评审", "门槛", "落地"],
  other: "其他阶段",
  pr: "PR #{n}",
  why: "卡在 {s}",
  question: "问题：",
  excerpt: "摘录：",
  // #1377：卡住归类的中英两列（真 BD 按行拆隐藏 span，这里直接给拆好的）。 / #1377: the zh and en columns of
  // the stuck categories (the real BD splits them out of hidden spans; the split result goes in here).
  stuckCats: { zh: stuckCategoryLabels("zh"), en: stuckCategoryLabels("en") },
  answer: "到议题上回答",
  decide: "等人拍板",
  blocker: "等 #{n}",
  sep: "、",
  ci: { fail: "CI 失败", run: "CI 运行中", pass: "CI 通过", none: "无检查", unknown: "CI 未知" },
  ciS: { fail: "✗ 失败", run: "◌ 进行中", pass: "✓ 检查通过" },
  openGithub: "在 GitHub 打开",
  openGitlab: "在 GitLab 打开",
  reviewSum: "评审：",
  left: "留 PR：",
  leftAutoMerge: "autoMerge 关着，留给人合并",
  noTitle: "（标题未取到）",
  slot: { expand: "展开日志", collapse: "收起", empty: "日志还没有输出", fail: "日志读取失败" },
};

// 看板动效沙箱：页面里 `var boardPool … function renderBoard(` 之间整块切片（自带模块级状态），再拼上
// renderBoard 依赖的切片函数；matchMedia 桩按 reduce 开关「减少动态效果」，rAF 与计时器走世界的假队列。
// / The board motion sandbox: the page's `var boardPool … function renderBoard(` range sliced as one block
// (carrying its own module state) plus the sliced functions renderBoard depends on; the matchMedia stub
// toggles "reduce motion" by `reduce`, and rAF / timers ride the world's fake queues.
export function boardSandbox(w: BoardWorld, route: string, reduce: boolean): {
  doc: ReturnType<typeof mkBoardDoc>;
  // columns 画五列，counts 缺省给一组占位值（#1347 起演示 e2e 传真统计让滚动计数有从到到）。
  // / columns draws the five columns; counts defaults to a placeholder set (since #1347 the demo e2e passes
  // real counts so the rolling counter has a from and a to).
  draw(columns: Record<string, unknown[]>, counts?: Record<string, number>): void;
} {
  const page = consolePage();
  const grab = (name: string) => {
    const s = page.indexOf("function " + name + "(");
    if (s < 0) throw new Error("sandbox grab miss: " + name);
    return page.slice(s, page.indexOf("\n}", s) + 3);
  };
  const bdKeys = page.slice(page.indexOf("var BD_COL_KEYS"), page.indexOf("];", page.indexOf("var BD_COL_KEYS")) + 2);
  const block = page.slice(page.indexOf("var boardPool"), page.indexOf("function renderBoard("));
  const els: Map<string, MotionEl> = new Map();
  const doc = mkBoardDoc(els, w);
  const isIssueNum = new Function("return " + grab("isIssueNum"))() as (n: unknown) => boolean;
  const tlLaneName = new Function("return " + grab("tlLaneName"))() as (L: { lanes: Record<string, string>; other: string }, lane: string) => string;
  const clipCp = new Function("return " + grab("clipCp"))() as (s: unknown, n: number) => string;
  const safeUrl = new Function("return " + grab("safeUrl"))() as (url: unknown) => string | null;
  const api = new Function(
    "document", "BD", "INFRA", "elapsed", "isIssueNum", "IB", "tlLabels", "tlLaneName", "clipCp",
    "safeUrl", "visibleRoute", "boardCiData", "LANG", "renderLessons", "fetch", "fmtShort",
    "window", "requestAnimationFrame", "setTimeout", "clearTimeout", "SVGNS",
    bdKeys +
      "\n" +
      block +
      "\n" +
      [
        grab("boardStep"), grab("boardCount"), grab("boardStepName"), grab("boardCiTier"),
        grab("boardType"), grab("boardTypeName"), grab("boardPrHost"), grab("boardLines"),
        grab("boardLeftText"), grab("boardCiRow"), grab("boardReviewKey"), grab("boardCard"),
        // #1377：卡住卡的摘录按归类的两种语言写法剥前缀，boardDetail 调它。 / #1377: the stuck card's excerpt
        // drops its prefix by either language spelling of the category — boardDetail calls it.
        grab("stuckExcerpt"),
        grab("boardDetail"), grab("slotLogFetch"), grab("slotPre"), grab("boardRingDash"),
        grab("slotRing"), grab("slotCell"), grab("renderBoard"),
      ].join("\n") +
      // boardSlot* 与 CI 缓存照 #1343 / #1305 的口径先声明（e2e 不点日志展开，给空壳即可）。
      // / The boardSlot* and CI cache declared up front like #1343 / #1305 (the e2e never opens a log
      // expansion, empty shells suffice).
      "\nvar boardSlotOpen = {}, boardSlotCache = {}, boardSlotBusy = {}, boardSlotSeq = {}, boardSlotAt = {};\nvar last = null;\n" +
      "\nvar boardCiKey = null;\nvar loadBoardCi = function () {};\nreturn { renderBoard: renderBoard };",
  )(
    doc,
    BOARD_BD,
    { elapsed: "已用" },
    (startedAt: string | null): string => (startedAt ? "1 小时" : "—"),
    isIssueNum,
    { stError: "出错停下" },
    (): { lanes: Record<string, string>; other: string } => ({ lanes: { prep: "准备", implement: "实现", verify: "验证", review: "评审", gate: "门槛", land: "落地", merge: "合并" }, other: "其他阶段" }),
    tlLaneName,
    clipCp,
    safeUrl,
    route,
    null,
    "zh",
    (): void => {},
    (): Promise<unknown> => Promise.reject(new Error("no fetch stub")),
    (t: unknown): string => (t ? "12/30 08:00" : "—"),
    // matchMedia 桩：reduce 为真时「减少动态效果」开着，boardMotion 必须自己关掉动画。
    // / The matchMedia stub: with reduce true the system's "reduce motion" is on and boardMotion must
    // switch the animation off itself.
    { matchMedia: (q: string) => ({ matches: reduce && q === "(prefers-reduced-motion: reduce)" }) },
    (fn: () => void): void => {
      w.rafQ.push(fn);
    },
    (fn: () => void): number => w.setTimeoutFake(fn),
    (id: number): void => w.clearTimeoutFake(id),
    "http://www.w3.org/2000/svg",
  ) as { renderBoard(s: Record<string, unknown>): void };
  return {
    doc: doc,
    draw(columns: Record<string, unknown[]>, counts?: Record<string, number>): void {
      api.renderBoard({
        at: "2026-12-30T07:00:00.000Z",
        infra: { max: 2 },
        running: [],
        board: { counts: counts ?? { mergedToday: 0, running: 1, review: 0, stuck: 0 }, columns: columns },
      });
    },
  };
}

// 造一张最简卡：议题号 + 标题 + 空标签。 / Build a minimal card: issue number + title + empty labels.
export function cd(issue: string): Record<string, unknown> {
  return { issue: issue, title: "卡" + issue, labels: [] };
}

/**
 * 文本类假元素（给抠出来跑的横幅渲染函数用）：textContent 赋值照真 DOM 先清空子节点，appendChild / children 可断言。
 * 看板的 MotionEl 要一个 BoardWorld，这里什么都不依赖。
 * / A plain text fake element (for lifted banner renderers): assigning textContent clears the children first,
 * as the real DOM does; appendChild / children are assertable. The board's MotionEl needs a BoardWorld — this one
 * depends on nothing.
 */
export class TextEl {
  kids: TextEl[] = [];
  tag = "";
  text = "";
  hidden = true;
  constructor(tag = "") {
    this.tag = tag;
  }
  get textContent(): string {
    return this.text;
  }
  set textContent(v: string) {
    this.kids = [];
    this.text = v;
  }
  appendChild(c: TextEl): void {
    this.kids.push(c);
  }
  get children(): TextEl[] {
    return this.kids;
  }
}

/**
 * 给抠出来的 renderBanners 配的最小 document：只认警告横幅与离线横幅三个 id，别的 id 一律抛（在线快照下只走到警告横幅）；
 * createElement 造出的元素都记进 created。box 是横幅本身，body 是逐段落进去的容器。
 * / The minimal document for the lifted renderBanners: only the warning banner's and the offline banner's three
 * ids are known and any other id throws (an online snapshot only reaches the warning banner); every createElement
 * result lands in created. box is the banner itself, body the container the paragraphs go into.
 */
export function bannerDoc(): { doc: { getElementById(id: string): TextEl; createElement(tag: string): TextEl }; box: TextEl; body: TextEl; created: TextEl[] } {
  const created: TextEl[] = [];
  const box = new TextEl();
  const body = new TextEl();
  // 在线快照下离线横幅只是被藏起来，给个空元素接住。 / On an online snapshot the offline banner is merely hidden; an empty element takes it.
  const offline = new TextEl();
  const ids: Record<string, TextEl> = { "banner-warnings": box, "banner-warnings-body": body, "banner-offline": offline };
  return {
    box,
    body,
    created,
    doc: {
      getElementById: (id: string): TextEl => {
        const el = ids[id];
        if (el === undefined) throw new Error(`意外的 id / unexpected id: ${id}`);
        return el;
      },
      createElement: (tag: string): TextEl => {
        const e = new TextEl(tag);
        created.push(e);
        return e;
      },
    },
  };
}
