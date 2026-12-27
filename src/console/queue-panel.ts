// 控制台「队列和阻塞原因」面板（控制台 6，#688）：读 #687 写的 .sandcastle/logs/queue.json，把每个候选议题的
// 状态和没开工的原因列出来。控制台是派生视图不是真相源（ADR 0009、ADR 0018）：只读快照文件、不连平台；
// issue 链接的仓库地址由 repoWebBase 解析本地 git remote 拼（不调 forge.issueUrl——那会调平台接口）。
// queue.json 是本机不可信输入：先 statSync，超过 1 MB 按「损坏」处理（不整读、不 parse——SSE 每 2 秒读一次）；
// 议题号去掉 # 后全是数字才拼 href；损坏、at 解析不出一律 fail-closed 显示「读不了」，绝不当成空队列。
// The console's queue-and-blockers panel (console 6, #688): reads the .sandcastle/logs/queue.json that #687
// writes, listing every candidate ticket's state and why it didn't start. The console is a derived view, not the
// source of truth (ADR 0009, ADR 0018): it reads only the snapshot file and never reaches the platform; the issue
// links' repo base is built by repoWebBase parsing the local git remote (never forge.issueUrl — that calls the
// platform). queue.json is untrusted local input: statSync first, over 1 MB counts as corrupt (never read or
// parsed whole — SSE pushes every 2 seconds); an href is built only when the issue number, minus its #, is all
// digits; corrupt or an unparseable at fail closed to "unreadable", never shown as an empty queue.
import { statSync } from "node:fs";
import { join } from "node:path";
import { parseRemoteUrl } from "../detect.ts";
import { QUEUE_JSON, readQueueSnapshot, type QueueReason, type QueueTicket } from "../queue-snapshot.ts";
import { trySh, type TryResult } from "../shell.ts";
import { t } from "../term.ts";
import { clipText, sanitizeText } from "./redact.ts";

/** 快照文件大小上限：超过按损坏处理（超大文件不能拖住每 2 秒一次的读取）。 / Size cap for the snapshot file: over it counts as corrupt (an oversized file must not slow down the read every 2 seconds). */
const MAX_BYTES = 1024 * 1024;
/** 兜底的调度周期（#1183）：项目配置读不到时，过期阈值按 2 个这样的周期算（40 分钟）；导出给 snapshot.ts 复用（#1184），不再各写一遍。 / The fallback poll interval (#1183): with the project config unreadable, the staleness threshold is two of these (40 minutes); exported for snapshot.ts to reuse (#1184) instead of each writing its own. */
export const FALLBACK_POLL_MS = 20 * 60_000;
/** 快照时刻领先判定时刻超过这个值（时钟不一致，#1184）就不判新鲜，按不可信的 stale 处理；边界用 >，恰好这个值仍算新鲜。 / A snapshot stamped more than this far ahead of the judgment instant (a clock mismatch, #1184) stops counting as fresh and is handled as untrusted stale; the boundary uses >, exactly this much stays fresh. */
const FUTURE_SKEW_MS = 5 * 60_000;

/** 队列面板的一行：议题号、它在平台上的链接（拼不出为 null）、状态（ended 是 #1182 交叉核对的派生态：快照还停在 running、交付记录已收尾或 PR 已合并）、没开工的原因（scheduled / running / ended 和没带 reason 的 skipped 行是空串）、原因里议题号的链接（只有 blockers / missingBlockers 有）、标题（快照带非空 title 才有：过 sanitizeText → redact → clipText 到 200，#1109；没有为 null——不可信文本，页面只按纯文本渲染）、原因的种类（给运行环境页按类筛「在等」的跳过行用，#1113；没带 reason 是 null）。 / One queue-panel row: the issue, its platform link (null when no base can be built), the state ("ended" is the cross-check's derived state from #1182: the snapshot still says running while the delivery record has wrapped up or the PR has merged), why it didn't start (an empty string for scheduled / running / ended and reason-less skipped rows), the links for the issue numbers inside that reason (blockers / missingBlockers only), the title (only for a non-empty title in the snapshot: through sanitizeText → redact → clipText at 200, #1109; null otherwise — untrusted text, rendered as plain text only) and the reason's kind (how the infra page filters waiting skipped rows by class, #1113; null without a reason). */
export type QueueRow = {
  issue: string;
  href: string | null;
  state: "scheduled" | "running" | "skipped" | "ended";
  reason: string;
  links: { text: string; href: string | null }[];
  title: string | null;
  kind: QueueReason["kind"] | null;
};

/** 一份队列面板：status 是快照的可用性（none 没有文件、corrupt 读不了、stale 不可信——过期或时刻在未来、fresh 新鲜），at 是快照时刻（none / corrupt 为 null，页面拿它画「快照 HH:MM」、完整 ISO 放 title），note 是给页面的说明行（fresh 没有，为 null；stale 写「队列快照已过期（N 分钟前）」，N 服务端算好、不带 ISO 原文，#1183，快照时刻晚于判定时刻 5 分钟以上时改写「队列快照时刻在未来（时钟不一致）」，#1184），running 是服务端算好的在跑数——只数 state 仍是 running 的行（#1182：ended 的不算；none / corrupt 没有可信快照，是 0）。 / One queue panel: status is the snapshot's usability (none: no file, corrupt: unreadable, stale: untrusted — expired or stamped in the future, fresh: current), at is the snapshot instant (null for none / corrupt; the page draws "Snapshot HH:MM" from it with the full ISO on the title), note is the line for the page (null when fresh; stale reads "Queue snapshot is stale (N min ago)" with N computed server-side and no raw ISO, #1183 — or, when the instant sits more than 5 minutes ahead of the judgment, "Queue snapshot is timestamped in the future (clock mismatch)", #1184) and running is the server-computed running count — only rows whose state is still "running" (#1182: ended ones don't count; none / corrupt has no trusted snapshot and reads 0). */
export type QueuePanel = {
  status: "none" | "corrupt" | "stale" | "fresh";
  at: string | null;
  note: string | null;
  rows: QueueRow[];
  running: number;
};

/**
 * 议题号（可带 #）去掉 # 后必须全是数字才拼进链接；webBase 没解析出来时不给链接、只显示文本。
 * An issue number (a leading # allowed) only joins a link when, minus the #, it is all digits; without a resolved
 * webBase there is no link, text only.
 */
function issueHref(webBase: string | undefined, issue: string): string | null {
  if (webBase === undefined) return null;
  const digits = issue.replace(/^#/, "");
  return /^\d+$/.test(digits) ? webBase + digits : null;
}

/** 组内排序键：议题号去掉 # 后按数字，认不出数字的排最后。 / The in-group sort key: the issue number, minus its #, numerically; unparseable ones last. */
function numOf(issue: string): number {
  const n = Number.parseInt(issue.replace(/^#/, ""), 10);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

/** 引用的议题号（可带 #）在已结束集合里吗：比对前剥掉 #——交付记录的 issue 不带（#1182）。 / Is a referenced issue number (a leading # allowed) in the ended set: the # is stripped before the lookup — a delivery record's issue has none (#1182). */
const refEnded = (issue: string, ended?: ReadonlySet<string>): boolean => ended !== undefined && ended.has(issue.replace(/^#/, ""));

/** 已结束的注语（#1182）：引用的议题实际已收尾，快照还停在旧状态；缀在原因句尾，中英各一份。 / The ended note (#1182): the referenced issue has actually wrapped up while the snapshot lags behind; appended after the reason line, one copy per language. */
const endedNote = (hit: boolean): string => (hit ? t("（该议题已结束）", " (that ticket has ended)") : "");

/** 一句没开工的原因：每种 kind 都有一句中英说明（文案照 plan() 的跳过日志的口径）。staleIssues 是快照里判成遗留的交付议题号（#1161）：fileConflict 的占用方在集合里时不再说「正在做的」——那份交付已不算在跑，等控制器收尾。endedIssues 是交付已收尾（或 PR 已合并）的议题号（#1182，调用方从交付记录算好传入）：四种引用议题号的 kind（blockers / missingBlockers 的 issues、fileConflict 的 owner、dependencyBranch 的 blocker）引用到集合里的议题时句尾加注语——那句「在等 / 冲突 / 依赖」说的局面已经翻篇；fileConflict 的占用方在集合里时（#1183，kobe4cn 决定）连「等人审的 / 正在做的 / 本轮刚排上的」修饰一起去掉，裸号前留一个空格；注语永远缀在最后，遗留改口（#1161）在前。 / One line for why a ticket didn't start: every kind has its zh / en line (worded after plan()'s skip logs). staleIssues carries the issue numbers the snapshot judged leftover (#1161): when a fileConflict's holder is in the set, "in progress" is no longer said — that delivery stopped counting as running, and the controller still has to wrap it up. endedIssues carries the issues whose delivery has wrapped up (or whose PR has merged) (#1182, computed by the caller from the delivery records): the four kinds referencing issue numbers (blockers / missingBlockers' issues, fileConflict's owner, dependencyBranch's blocker) append the note when a referenced issue is in the set — the "waiting / conflict / dependency" situation is already over; a fileConflict whose holder is in the set (#1183, kobe4cn's call) drops the "waiting for review / in progress / picked this pass" qualifier too, one space before the bare number; the note always comes last, after #1161's leftover rewording. */
function reasonText(r: QueueReason, staleIssues?: ReadonlySet<string>, endedIssues?: ReadonlySet<string>): string {
  switch (r.kind) {
    case "blockers":
      return t(`在等 ${r.issues.join("、")} 关闭`, `waiting on ${r.issues.join(", ")} to close`) + endedNote(r.issues.some((i) => refEnded(i, endedIssues)));
    case "missingBlockers":
      return t(`blocker ${r.issues.join("、")} 不存在或无权访问`, `blocker ${r.issues.join(", ")} doesn't exist or isn't accessible`) + endedNote(r.issues.some((i) => refEnded(i, endedIssues)));
    case "fileConflict": {
      if (r.ownerKind === "running" && staleIssues?.has(r.owner)) {
        return t("占用方是遗留交付（控制器已重启），等控制器收尾", "the holder is a leftover delivery (controller restarted), waiting for the controller to wrap it up") + endedNote(refEnded(r.owner, endedIssues));
      }
      // 占用方已结束（#1183）：三种修饰一起去掉——「和 #12 都改 …」不再说「正在做的 #12」；裸号前补一个空格
      // （共享模板的「和」后没空格，别拼出「和#12」或双空格）。 / A holder already ended (#1183): all three
      // qualifiers drop — "it and #12 both change …" no longer says "in progress #12"; one space before the bare
      // number (the shared template has none after 和 — never "和#12" nor a double space).
      if (refEnded(r.owner, endedIssues)) {
        return t(`和 #${r.owner} 都改 ${r.file}`, `it and #${r.owner} both change ${r.file}`) + endedNote(true);
      }
      let ownerZh: string;
      let ownerEn: string;
      if (r.ownerKind === "review") {
        ownerZh = `等人审的 #${r.owner}`;
        ownerEn = `#${r.owner}, waiting for review`;
      } else if (r.ownerKind === "running") {
        ownerZh = `正在做的 #${r.owner}`;
        ownerEn = `#${r.owner}, in progress`;
      } else {
        ownerZh = `本轮刚排上的 #${r.owner}`;
        ownerEn = `#${r.owner}, picked this pass`;
      }
      return t(`和${ownerZh} 都改 ${r.file}`, `it and ${ownerEn} both change ${r.file}`) + endedNote(refEnded(r.owner, endedIssues));
    }
    case "dependencyBranch": {
      const note = endedNote(refEnded(r.blocker, endedIssues));
      return r.mergedOn === undefined
        ? t(`查依赖 ${r.blocker} 的合并去向失败，这一轮不动`, `couldn't tell where dependency ${r.blocker} merged; leaving it this pass`) + note
        : t(`依赖 ${r.blocker} 合在 \`${r.mergedOn}\`，本议题目标是 \`${r.target}\``, `dependency ${r.blocker} merged into \`${r.mergedOn}\` while this ticket targets \`${r.target}\``) + note;
    }
    case "untrusted":
      return t("议题作者不可信，等人处理", "the ticket's author isn't trusted; left to a human");
    case "closed":
      return t("议题已关闭（列表滞后）", "the ticket is already closed (stale listing)");
    case "targetBranch":
      return t("解析目标分支失败", "resolving the target branch failed");
    case "cancelledLocally":
      return t("已本地取消", "cancelled locally");
    case "noSlot":
      return t("没有空位，等在跑的交付结束", "no slot; waiting for a running delivery to finish");
    case "limit":
      return t("撞了用量限额，等恢复", "hit a usage limit; waiting for the reset");
  }
}

/** 原因里要链接的议题号：只有 blockers / missingBlockers 把等的那几个列出来。 / The numbers to link inside a reason: only blockers / missingBlockers list the ones being waited on. */
function reasonLinks(r: QueueReason | undefined, webBase: string | undefined): { text: string; href: string | null }[] {
  if (!r || (r.kind !== "blockers" && r.kind !== "missingBlockers")) return [];
  return r.issues.map((issue) => ({ text: issue, href: issueHref(webBase, issue) }));
}

/** 快照的议题折成面板行：scheduled / running / ended 在前、skipped 在后，组内按议题号数字升序。标题按固定顺序清洗（照 todo-panel）：先剥控制字符再脱敏（秘密中间夹控制字符时 redact 才认得出来），最后按码点截到 200；没有非空 title 的行为 null。staleIssues 透传给 reasonText 改遗留占用方的文案（#1161）；endedIssues 交叉核对（#1182）：集合里的 running 行改成 ended——快照还停在 running、交付已收尾，只改状态、原因照旧（running 行本来就没有原因）。 / Folds the snapshot's tickets into panel rows: scheduled / running / ended first, skipped after, each group ascending numerically by issue. Titles go through the fixed order (todo-panel's): strip control characters first so redact can match a secret with controls inside, then clip by code point at 200; a row without a non-empty title is null. staleIssues rides through to reasonText to reword a leftover holder's copy (#1161); endedIssues is the cross-check (#1182): running rows in the set turn "ended" — the snapshot still says running while the delivery has wrapped up; only the state changes, the reason stays (a running row has none anyway). */
function panelRows(tickets: QueueTicket[], webBase: string | undefined, redact?: (s: string) => string, staleIssues?: ReadonlySet<string>, endedIssues?: ReadonlySet<string>): QueueRow[] {
  return tickets
    .map((tk): QueueRow => ({
      issue: tk.issue,
      href: issueHref(webBase, tk.issue),
      state: tk.state === "running" && refEnded(tk.issue, endedIssues) ? "ended" : tk.state,
      reason: tk.reason === undefined ? "" : reasonText(tk.reason, staleIssues, endedIssues),
      links: reasonLinks(tk.reason, webBase),
      kind: tk.reason === undefined ? null : tk.reason.kind,
      title:
        typeof tk.title === "string" && tk.title.length > 0
          ? clipText(redact ? redact(sanitizeText(tk.title)) : sanitizeText(tk.title), 200)
          : null,
    }))
    .sort((a, b) => (a.state === "skipped" ? 1 : 0) - (b.state === "skipped" ? 1 : 0) || numOf(a.issue) - numOf(b.issue));
}

/**
 * 读一份队列快照成面板：文件不存在 none；超过 1 MB、读不回或 at 解析不出 corrupt（fail-closed，绝不当成空
 * 队列）；at 比 now 晚 5 分钟以上（时钟不一致，#1184——快照时刻戳到了未来，不可信）判 stale——note 写
 * 「队列快照时刻在未来（时钟不一致）」、行照常列出；now 之前 staleMs（#1183：2 个调度周期，缺省按兜底周期
 * 20 分钟算即 40 分钟；相等算新鲜）没更新 stale——note 写「队列快照已过期（N 分钟前）」（N = now − 快照
 * 时刻向下取整的分钟数，不带 ISO 原文）、行照常列出；其余 fresh。文案按当前终端语言（控制台进程启动时已按项目配置定好）。redact
 * 是控制台的脱敏器（server 启动时建），行标题经它遮掉 .env 与运行期登记的秘密（不传时只剥控制字符，测试用）。
 * staleIssues 是快照判成遗留的交付议题号（#1161，调用方从 consoleSnapshot 传），fileConflict 的占用方在集合
 * 里时改口（见 reasonText）；endedIssues 是交付已收尾（或 PR 已合并）的议题号（#1182，同样由
 * consoleSnapshot 从交付记录算好传入）：集合里的 running 行改 ended（fresh 与 stale 都核对——
 * refreshRunning 每轮只刷 at、原样留上一轮的 running 行，fresh 快照里也有假在跑），running 计数只数核对后
 * 仍是 running 的行。只读：绝不写回 queue.json（ADR 0009，控制台是派生视图）。
 * Reads a queue snapshot into the panel: a missing file is none; over 1 MB, unreadable or an unparseable at is
 * corrupt (fail-closed, never an empty queue); an at more than 5 minutes after now (a clock mismatch, #1184 —
 * the snapshot is stamped in the future, untrusted) is stale — the note reads "Queue snapshot is timestamped in
 * the future (clock mismatch)" and the rows still list; not updated for staleMs (#1183: two poll intervals, off
 * the 20-minute fallback period by default — 40 minutes; equality counts as fresh) before now is stale — the
 * note reads "Queue snapshot is stale (N min ago)" (N = the minutes from the snapshot instant to now,
 * floored, no raw ISO) and the rows still list; anything else is fresh. Copy follows the current terminal language
 * (the console process pins it from the project config at startup). redact is the console's redactor (built at
 * server startup); row titles go through it to mask .env and runtime-registered secrets (when omitted only control
 * characters are stripped — tests only). staleIssues carries the issue numbers the snapshot judged leftover
 * (#1161, passed by the caller from consoleSnapshot); a fileConflict whose holder is in the set rewords itself
 * (see reasonText). endedIssues carries the issues whose delivery has wrapped up (or whose PR has merged)
 * (#1182, likewise computed by consoleSnapshot from the delivery records): running rows in the set turn "ended"
 * (the cross-check runs for fresh and stale alike — refreshRunning refreshes only at each pass and carries the
 * previous snapshot's running rows over, so even a fresh snapshot holds phantom running rows), and the running
 * count covers only the rows still running after it. Read-only: queue.json is never written back (ADR 0009, the
 * console is a derived view).
 */
export function queuePanel(root: string, now: Date, webBase: string | undefined, redact?: (s: string) => string, staleIssues?: ReadonlySet<string>, endedIssues?: ReadonlySet<string>, staleMs: number = 2 * FALLBACK_POLL_MS): QueuePanel {
  let size: number;
  try {
    size = statSync(join(root, QUEUE_JSON)).size;
  } catch {
    return { status: "none", at: null, note: t("还没有队列快照", "No queue snapshot yet"), rows: [], running: 0 };
  }
  const unreadable = (): QueuePanel => ({ status: "corrupt", at: null, note: t("队列快照读不了（损坏）", "The queue snapshot can't be read (corrupt)"), rows: [], running: 0 });
  // 超大文件先按大小挡住，再读内容：两步都 fail-closed。 / The oversized file is stopped by size before reading: both steps fail closed.
  if (size > MAX_BYTES) return unreadable();
  const snap = readQueueSnapshot(root);
  if (snap === undefined) return unreadable();
  const atMs = Date.parse(snap.at);
  if (Number.isNaN(atMs)) return unreadable();
  // 快照时刻戳到了未来（时钟不一致，#1184，kobe4cn 决定）：这份快照不可信，不判新鲜——按过期同一口径处理
  // （status stale、页面整块降灰、行照常列出），note 说时钟不一致；5 分钟以内的偏差不当回事（边界用 >，
  // 恰好 5 分钟仍算新鲜）。 / The snapshot is stamped in the future (a clock mismatch, #1184, kobe4cn's call):
  // untrusted, so it never counts as fresh — handled exactly like the stale branch (status stale, the page dims
  // the block, rows still list) with a note saying the clocks disagree; skew within 5 minutes is ignored (the
  // boundary uses >, exactly 5 minutes stays fresh).
  if (atMs - now.getTime() > FUTURE_SKEW_MS) {
    const futureRows = panelRows(snap.tickets, webBase, redact, staleIssues, endedIssues);
    return {
      status: "stale",
      at: snap.at,
      note: t("队列快照时刻在未来（时钟不一致）", "Queue snapshot is timestamped in the future (clock mismatch)"),
      rows: futureRows,
      running: futureRows.filter((r) => r.state === "running").length,
    };
  }
  if (now.getTime() - atMs > staleMs) {
    const staleRows = panelRows(snap.tickets, webBase, redact, staleIssues, endedIssues);
    // N 向下取整；过期分支里 now − at 必大于 staleMs（2 个调度周期），N 不会为负。 / N floors down; in the stale branch now − at always exceeds staleMs (two poll intervals), so N never goes negative.
    const mins = Math.floor((now.getTime() - atMs) / 60_000);
    return {
      status: "stale",
      at: snap.at,
      note: t(`队列快照已过期（${mins} 分钟前）`, `Queue snapshot is stale (${mins} min ago)`),
      // 数据照样列出：note 说的就是这些行旧了。 / The rows still list: the note says these rows are the old ones.
      rows: staleRows,
      running: staleRows.filter((r) => r.state === "running").length,
    };
  }
  const rows = panelRows(snap.tickets, webBase, redact, staleIssues, endedIssues);
  return { status: "fresh", at: snap.at, note: null, rows, running: rows.filter((r) => r.state === "running").length };
}

/**
 * 从本地 git remote 解析项目在平台上的 issue 地址前缀（github：https://host/path/issues/，gitlab：
 * https://host/path/-/issues/）。`git remote get-url origin` 经注入的 run 调（默认 trySh，参数数组、不拼
 * shell 字符串，控制台只在启动时跑一次）；remote 解析不出（unknown）、命令失败或 host / path 校验不过时返回
 * undefined，页面只显示议题号、不链接。
 * Resolves the platform's issue-URL prefix from the local git remote (github: https://host/path/issues/, gitlab:
 * https://host/path/-/issues/). `git remote get-url origin` goes through the injected run (trySh by default, an
 * args array, never a shell string — the console runs it once at startup); an unparseable remote (unknown), a
 * failed command or a host / path failing validation gives undefined, and the page shows bare numbers, no links.
 */
export function repoWebBase(root: string, run: (args: string[]) => TryResult = (args) => trySh("git", args)): string | undefined {
  const r = run(["-C", root, "remote", "get-url", "origin"]);
  if (!r.ok) return undefined;
  const remote = parseRemoteUrl(r.out);
  if (remote.kind === "unknown" || remote.host === undefined || remote.path === undefined) return undefined;
  // host 只认字母数字点连字符（防 URL 特殊字符），path 只认 \w 点连字符的层级（防空格、分号等）。 / The host only takes alphanumerics, dots and hyphens (URL metacharacters out); the path only \w, dots and hyphens per level (spaces, semicolons and the like out).
  if (!/^[A-Za-z0-9.-]+$/.test(remote.host) || !/^[\w.-]+(\/[\w.-]+)*$/.test(remote.path)) return undefined;
  return remote.kind === "github" ? `https://${remote.host}/${remote.path}/issues/` : `https://${remote.host}/${remote.path}/-/issues/`;
}
