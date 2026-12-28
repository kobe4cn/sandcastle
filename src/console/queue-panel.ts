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

/** 队列面板的一行：议题号、它在平台上的链接（拼不出为 null）、状态（ended 是 #1182 交叉核对的派生态：快照还停在 running、交付记录已收尾或 PR 已合并——收尾按 #1196 之一比时间，记录 mtime 晚于 runningSince / 快照时刻才算；gone 是 #1184 之二的派生态：快照还停在 running、依赖面板拉取成功且晚于快照的已开列表里没有它——只写「可能」，列表滞后或摘了标签会误报）、没开工的原因（scheduled / running / ended / gone 和没带 reason 的 skipped 行是空串）、原因里议题号的链接（只有 blockers / missingBlockers 有）、标题（快照带非空 title 才有：过 sanitizeText → redact → clipText 到 200，#1109；没有为 null——不可信文本，页面只按纯文本渲染）、原因的种类（给运行环境页按类筛「在等」的跳过行用，#1113；没带 reason 是 null）。 / One queue-panel row: the issue, its platform link (null when no base can be built), the state ("ended" is the cross-check's derived state from #1182: the snapshot still says running while the delivery record has wrapped up or the PR has merged — the wrap-up time-compared per #1196's part one, the record mtime only counting when later than runningSince / the snapshot instant; "gone" is #1184 part two's derived state: the snapshot still says running while the deps panel — pulled successfully and later than the snapshot — doesn't list it, worded "possibly" because a lagging list or a stripped label would misreport), why it didn't start (an empty string for scheduled / running / ended / gone and reason-less skipped rows), the links for the issue numbers inside that reason (blockers / missingBlockers only), the title (only for a non-empty title in the snapshot: through sanitizeText → redact → clipText at 200, #1109; null otherwise — untrusted text, rendered as plain text only) and the reason's kind (how the infra page filters waiting skipped rows by class, #1113; null without a reason). */
export type QueueRow = {
  issue: string;
  href: string | null;
  state: "scheduled" | "running" | "skipped" | "ended" | "gone";
  reason: string;
  links: { text: string; href: string | null }[];
  title: string | null;
  kind: QueueReason["kind"] | null;
};

/** queuePanel 反推「可能已关闭」要读的依赖面板状态子集（#1184 之二）：结构上兼容 deps-panel.ts 的 DepsState，snapshot.ts 原样传入；判定必需 error 为空（失败时 issues 被清空而 fetchedAt 保留上次成功时刻，不判 error 会拿旧列表冒充新数据）。 / The deps-panel state subset queuePanel reads to back-infer "possibly closed" (#1184's part two): structurally compatible with deps-panel.ts's DepsState, passed verbatim by snapshot.ts; the judgment requires an empty error (a failure empties issues while fetchedAt keeps the last success — skipping the error check would pass the old list off as new). */
export type QueueDepsState = { fetchedAt: string | null; error?: string; issues: { number: number }[] };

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

/** 引用的议题号（可带 #）在集合里吗：比对前剥掉 #——交付记录的 issue 不带 #（#1182），已开列表的号转成十进制串（#1184 之二）。 / Is a referenced issue number (a leading # allowed) in the set: the # is stripped before the lookup — a delivery record's issue has none (#1182), and the open list's numbers become bare decimal strings (#1184's part two). */
const refIn = (issue: string, set?: ReadonlySet<string>): boolean => set !== undefined && set.has(issue.replace(/^#/, ""));

/** 引用的议题号（可带 #）在已结束集合里吗（#1182）。 / Is a referenced issue number (a leading # allowed) in the ended set (#1182). */
const refEnded = (issue: string, ended?: ReadonlySet<string>): boolean => refIn(issue, ended);

/** 已结束的注语（#1182）：引用的议题实际已收尾，快照还停在旧状态；缀在原因句尾，中英各一份。 / The ended note (#1182): the referenced issue has actually wrapped up while the snapshot lags behind; appended after the reason line, one copy per language. */
const endedNote = (hit: boolean): string => (hit ? t("（该议题已结束）", " (that ticket has ended)") : "");

/** 可能已关闭的注语（#1184 之二）：引用的议题在依赖面板的已开列表里找不到了，只写「可能」——列表只含带 picked 标签、在 scope 内的议题，手动摘标签 / 暂停 / scope 不一致会误报；已结束注语优先，两者不同时缀。 / The possibly-closed note (#1184's part two): the referenced issue is missing from the deps panel's open list, worded "possibly" — the list only holds issues with the picked label in scope, so a stripped label, a pause or a scope mismatch would misreport; the ended note takes priority and the two never append together. */
const goneNote = (hit: boolean): string => (hit ? t("（该议题可能已关闭）", " (that issue may be closed)") : "");

/** 引用议题的句尾注语（#1182、#1184 之二）：任一引用已收尾缀已结束注语（已结束优先），否则任一引用可能已关闭缀可能已关闭注语，两者不同时缀。 / The trailing note for referenced issues (#1182, #1184's part two): any referenced issue wrapped up appends the ended note (ended first), otherwise any possibly-closed one appends the possibly-closed note; the two never append together. */
const refNote = (issues: string[], ended?: ReadonlySet<string>, gone?: ReadonlySet<string>): string =>
  endedNote(issues.some((i) => refEnded(i, ended))) || goneNote(issues.some((i) => refIn(i, gone)));

/** 一句没开工的原因：每种 kind 都有一句中英说明（文案照 plan() 的跳过日志的口径）。staleIssues 是快照里判成遗留的交付议题号（#1161）：fileConflict 的占用方在集合里时不再说「正在做的」——那份交付已不算在跑，等控制器收尾。endedIssues 是交付已收尾（或 PR 已合并）的议题号（#1182，调用方从交付记录算好传入）：四种引用议题号的 kind（blockers / missingBlockers 的 issues、fileConflict 的 owner、dependencyBranch 的 blocker）引用到集合里的议题时句尾加注语——那句「在等 / 冲突 / 依赖」说的局面已经翻篇；fileConflict 的占用方在集合里时（#1183，kobe4cn 决定）连「等人审的 / 正在做的 / 本轮刚排上的」修饰一起去掉，裸号前留一个空格；注语永远缀在最后，遗留改口（#1161）在前。goneIssues 是依赖面板已开列表反推出的「可能已关闭」议题号（#1184 之二，queuePanel 从快照 running 行算好传入）：同样的四种 kind 引用集合里的议题时句尾改缀「（该议题可能已关闭）」——已结束注语优先、两者不同时缀；占用方可能已关闭时修饰保留（只有确认已结束才去掉修饰，#1183 的口径）。 / One line for why a ticket didn't start: every kind has its zh / en line (worded after plan()'s skip logs). staleIssues carries the issue numbers the snapshot judged leftover (#1161): when a fileConflict's holder is in the set, "in progress" is no longer said — that delivery stopped counting as running, and the controller still has to wrap it up. endedIssues carries the issues whose delivery has wrapped up (or whose PR has merged) (#1182, computed by the caller from the delivery records): the four kinds referencing issue numbers (blockers / missingBlockers' issues, fileConflict's owner, dependencyBranch's blocker) append the note when a referenced issue is in the set — the "waiting / conflict / dependency" situation is already over; a fileConflict whose holder is in the set (#1183, kobe4cn's call) drops the "waiting for review / in progress / picked this pass" qualifier too, one space before the bare number; the note always comes last, after #1161's leftover rewording. goneIssues carries the "possibly closed" numbers back-inferred from the deps panel's open list (#1184's part two, computed by queuePanel from the snapshot's running rows): the same four kinds append " (that issue may be closed)" instead when a referenced issue is in the set — the ended note takes priority and the two never append together; a possibly-closed holder keeps its qualifier (only a confirmed end drops it, #1183's rule). */
function reasonText(r: QueueReason, staleIssues?: ReadonlySet<string>, endedIssues?: ReadonlySet<string>, goneIssues?: ReadonlySet<string>): string {
  switch (r.kind) {
    case "blockers":
      return t(`在等 ${r.issues.join("、")} 关闭`, `waiting on ${r.issues.join(", ")} to close`) + refNote(r.issues, endedIssues, goneIssues);
    case "missingBlockers":
      return t(`blocker ${r.issues.join("、")} 不存在或无权访问`, `blocker ${r.issues.join(", ")} doesn't exist or isn't accessible`) + refNote(r.issues, endedIssues, goneIssues);
    case "fileConflict": {
      if (r.ownerKind === "running" && staleIssues?.has(r.owner)) {
        return t("占用方是遗留交付（控制器已重启），等控制器收尾", "the holder is a leftover delivery (controller restarted), waiting for the controller to wrap it up") + refNote([r.owner], endedIssues, goneIssues);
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
      // 英文修饰读法（#1216）：running 修饰在前（in-progress #12），review / picked 用括号（#12 (awaiting
      // review)）——「号, 修饰」的插入语拼进句里读不通；中文修饰语序本来就通顺，不改。
      // / The English qualifier wording (#1216): running's qualifier goes first (in-progress #12), review /
      // picked take parens (#12 (awaiting review)) — the "#12, qualifier" aside reads badly inside the sentence;
      // the zh word order already reads fine and stays.
      if (r.ownerKind === "review") {
        ownerZh = `等人审的 #${r.owner}`;
        ownerEn = `#${r.owner} (awaiting review)`;
      } else if (r.ownerKind === "running") {
        ownerZh = `正在做的 #${r.owner}`;
        ownerEn = `in-progress #${r.owner}`;
      } else {
        ownerZh = `本轮刚排上的 #${r.owner}`;
        ownerEn = `#${r.owner} (picked this pass)`;
      }
      return t(`和${ownerZh} 都改 ${r.file}`, `it and ${ownerEn} both change ${r.file}`) + refNote([r.owner], endedIssues, goneIssues);
    }
    case "dependencyBranch": {
      const note = refNote([r.blocker], endedIssues, goneIssues);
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

/** 行态判定（#1182 加 #1184 之二，收尾判定按 #1196 之一比时间）：只改 running 行——交付已收尾（endedIssues，调用方按 mtime 比过基准换算好）判 ended（已结束优先），依赖面板已开列表反推不在列表里的判 gone，其余原样。 / The row state (#1182 plus #1184's part two, the wrapped-up judgment time-compared per #1196's part one): only running rows change — a wrapped-up delivery (endedIssues, converted by the caller after comparing mtime against the baseline) judges ended (ended first), a ticket missing from the deps panel's open list judges gone, anything else stays as it is. */
const rowState = (tk: QueueTicket, endedIssues?: ReadonlySet<string>, goneIssues?: ReadonlySet<string>): QueueRow["state"] => {
  if (tk.state !== "running") return tk.state;
  if (refEnded(tk.issue, endedIssues)) return "ended";
  if (refIn(tk.issue, goneIssues)) return "gone";
  return "running";
};

/** 快照的议题折成面板行：scheduled / running / ended 在前、skipped 在后，组内按议题号数字升序。标题按固定顺序清洗（照 todo-panel）：先剥控制字符再脱敏（秘密中间夹控制字符时 redact 才认得出来），最后按码点截到 200；没有非空 title 的行为 null。staleIssues 透传给 reasonText 改遗留占用方的文案（#1161）；endedIssues 交叉核对（#1182）：集合里的 running 行改成 ended——快照还停在 running、交付已收尾，只改状态、原因照旧（running 行本来就没有原因）；goneIssues 是「可能已关闭」的集合（#1184 之二）：不在已开列表里的 running 行同样只改状态为 gone。 / Folds the snapshot's tickets into panel rows: scheduled / running / ended first, skipped after, each group ascending numerically by issue. Titles go through the fixed order (todo-panel's): strip control characters first so redact can match a secret with controls inside, then clip by code point at 200; a row without a non-empty title is null. staleIssues rides through to reasonText to reword a leftover holder's copy (#1161); endedIssues is the cross-check (#1182): running rows in the set turn "ended" — the snapshot still says running while the delivery has wrapped up; only the state changes, the reason stays (a running row has none anyway). goneIssues is the "possibly closed" set (#1184's part two): a running row absent from the open list turns "gone", again state only. */
function panelRows(tickets: QueueTicket[], webBase: string | undefined, redact?: (s: string) => string, staleIssues?: ReadonlySet<string>, endedIssues?: ReadonlySet<string>, goneIssues?: ReadonlySet<string>): QueueRow[] {
  return tickets
    .map((tk): QueueRow => ({
      issue: tk.issue,
      href: issueHref(webBase, tk.issue),
      state: rowState(tk, endedIssues, goneIssues),
      reason: tk.reason === undefined ? "" : reasonText(tk.reason, staleIssues, endedIssues, goneIssues),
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
 * 里时改口（见 reasonText）；endedIssues 是交付已收尾（或 PR 已合并）的议题号到交付记录文件 mtime（毫秒）的
 * map（#1182 起由 consoleSnapshot 从交付记录算好传入，#1196 之一起带时间）：mtime 晚于比较基准——该议题
 * running 行的 runningSince（缺失或解析不出退回快照时刻，只在跳过原因里被引用的按快照时刻）——才算已结束，
 * 早于或等于、读不到都不算（议题收尾后又重新排上时旧收尾不冤枉新的在跑行），换算出的集合里的 running 行改
 * ended（fresh 与 stale 都核对——refreshRunning 每轮只刷 at、原样留上一轮的 running 行，fresh 快照里也有假在
 * 跑），running 计数只数核对后仍是 running 的行。deps 是依赖面板的缓存状态（#1184 之二，consoleSnapshot 传
 * 入）：拉取成功（error 为空）且 fetchedAt 晚于快照时刻时，在跑、不在已开列表也不在已结束集合（已结束优先）
 * 的行改 gone（文案「可能已关闭」：已开列表只收范围内带选中标签的议题，标签被摘、暂停或范围不符都会误报），
 * 在跑计数不含它；没接面板、没拉过、上一次拉取出错、fetchedAt 不晚于快照（相等算）或解析不出时不判，行照旧
 * 显示在跑（fail-closed）。liveIssues 是运行状态卡判在跑的议题号（#1196 之二，consoleSnapshot 从
 * runningDeliveries 里 isStaleRecord 返回 null 的那份算好传入；stale 的交付不算心跳）：心跳是更直接的证据，
 * 两个卡矛盾时以运行状态卡为准——ended 与 gone 两份集合都去掉 live 的议题，行照旧显示在跑、计入在跑数，
 * 跳过原因引用它时也不加注语；没传时行为不变。只读：绝不写回 queue.json（ADR 0009，控制台是派生视图）。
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
 * (see reasonText). endedIssues maps the issues whose delivery has wrapped up (or whose PR has merged) to the
 * delivery-record file's mtime in ms (computed by consoleSnapshot from the delivery records since #1182, carrying
 * a time since #1196's part one): the record counts as ended only when its mtime sits after the comparison
 * baseline — the issue's running row's runningSince (falling back to the snapshot instant when missing or
 * unparseable; a reference-only issue without a running row compares against the snapshot instant) — while an
 * earlier or equal mtime (or an unreadable one) does not (a re-scheduled ticket must not be condemned by its old
 * wrap-up), and running rows in the converted set turn "ended" (the cross-check runs for fresh and stale alike —
 * refreshRunning refreshes only at each pass and carries the previous snapshot's running rows over, so even a
 * fresh snapshot holds phantom running rows), the running count covering only the rows still running after it.
 * deps is the deps panel's cached state (#1184's part two, passed by consoleSnapshot): with a successful pull
 * (empty error) and a fetchedAt later than the snapshot instant, a running ticket missing from its open list (and
 * not in the ended set — ended first) turns "gone" (worded "possibly closed": the open list only holds issues with
 * the picked label in scope, so a stripped label, a pause or a scope mismatch would misreport) and drops out of
 * the running count; without a panel, never pulled, a failed pull, fetchedAt not after the snapshot (equality
 * included) or an unparseable fetchedAt nothing is judged and the rows keep showing as running (fail-closed).
 * liveIssues carries the issues the running panel judges in progress (#1196's part two, computed by consoleSnapshot
 * from the runningDeliveries that isStaleRecord passes with null; stale deliveries are no heartbeat): the
 * heartbeat is the more direct evidence and the running panel rules when the two cards disagree — the live issues
 * leave both the ended and the gone sets, the row keeps showing as running, counts in the running count, and skip
 * reasons referencing it gain no note; without the parameter nothing changes.
 * Read-only: queue.json is never written back (ADR 0009, the console is a derived view).
 */
/** 「可能已关闭」的议题号集合（#1184 之二）：依赖面板拉取成功（error 为空）、fetchedAt 解析得出且晚于快照时刻（近似议题的关闭时刻——拉取前的列表里还有它，边界用 >）时，快照里 running、不在已开列表也不在已结束集合（#1182 已结束优先）的议题进集合。任一条件不满足——没接面板、没拉过（fetchedAt null）、上一次拉取出错（error 非空：失败时 issues 被清空而 fetchedAt 保留，不判 error 会拿旧列表冒充新数据）、fetchedAt 不晚于快照或解析成 NaN——返回空集合，读不到不 fail-open，行照旧显示在跑。 / The "possibly closed" issue set (#1184's part two): with a successful pull (empty error) and a fetchedAt parseable and later than the snapshot instant (approximating the close instant — the pre-pull list still had the ticket, boundary at >), the snapshot's running tickets absent from the open list and the ended set (#1182, ended first) go into the set. Any condition unmet — no panel wired, never pulled (a null fetchedAt), a failed last pull (a non-empty error: failure empties issues while fetchedAt survives, so skipping the error check would pass the old list off as new), fetchedAt not after the snapshot or parsing to NaN — returns an empty set; unreadable never fails open and rows keep showing as running. */
const goneSet = (tickets: QueueTicket[], deps: QueueDepsState | undefined, endedIssues: ReadonlySet<string> | undefined, atMs: number): ReadonlySet<string> => {
  if (deps === undefined || deps.error || deps.fetchedAt === null) return new Set();
  const fetchedMs = Date.parse(deps.fetchedAt);
  if (Number.isNaN(fetchedMs) || fetchedMs <= atMs) return new Set();
  const open = new Set(deps.issues.map((i) => String(i.number)));
  const gone = new Set<string>();
  for (const tk of tickets) {
    if (tk.state !== "running") continue;
    const num = tk.issue.replace(/^#/, "");
    if (!open.has(num) && !endedIssues?.has(num)) gone.add(num);
  }
  return gone;
};

/** 已结束集合（#1196 之一）：调用方传入的 map（议题号 → 交付记录文件的 mtimeMs）按时间先后换算回 #1182 的 ended 集合——交付记录在议题「首次变成 running」（该行 runningSince）之后写出才算已结束，快照还停在 running、交付先收尾又重新排上时不能拿旧收尾冤枉新的在跑行；相等算没结束（mtime 精度因文件系统而异）。基准：快照里该议题有 running 行时取该行 runningSince 的解析值，缺失或解析不出退回快照时刻 atMs（旧快照没有这个字段）；只在跳过原因里被引用、没有 running 行的议题按 atMs 比（注语只看引用，快照没有它的行态）；基准 NaN 算没结束——atMs 已由 queuePanel 校验解析得出、runningSince 解析不出已退回 atMs，实际到不了这里，再挡一道。 / The ended set (#1196's part one): the caller's map (issue → delivery-record file mtimeMs) converts back into #1182's ended set by time order — the record counts as ended only when written after the issue "first turned running" (its row's runningSince); a snapshot still saying running while the delivery wrapped up and the ticket was re-scheduled must not have the old wrap-up condemn the new running row; equality counts as not ended (mtime precision varies by filesystem). The baseline: with a running row for the issue in the snapshot, its runningSince's parse; missing or unparseable falls back to the snapshot instant atMs (old snapshots lack the field); an issue only referenced in skip reasons — no running row — compares against atMs (the note reads references only, the snapshot holds no row state for it); a NaN baseline counts as not ended — atMs was validated parseable by queuePanel and an unparseable runningSince already fell back to atMs, so this is unreachable, kept as one more guard. */
const endedSet = (tickets: QueueTicket[], ended: ReadonlyMap<string, number> | undefined, atMs: number): ReadonlySet<string> => {
  const set = new Set<string>();
  if (ended === undefined) return set;
  const running = new Map<string, QueueTicket>();
  for (const tk of tickets) if (tk.state === "running") running.set(tk.issue.replace(/^#/, ""), tk);
  for (const [issue, mtimeMs] of ended) {
    const since = running.get(issue)?.runningSince;
    let base = atMs;
    if (since !== undefined) {
      const m = Date.parse(since);
      if (!Number.isNaN(m)) base = m;
    }
    if (Number.isNaN(base)) continue;
    if (mtimeMs > base) set.add(issue);
  }
  return set;
};

/** 集合去掉 live 议题（#1196 之二）：运行状态卡判在跑的议题是更直接的心跳证据，两个卡矛盾时以它为准——
 * ended / gone 集合里出现心跳议题时把它去掉（行照旧显示在跑、计入在跑数、注语不加）。没传 live 时原样返回。
 * / Dropping live issues from a set (#1196's part two): issues the running panel judges in progress are the more
 * direct heartbeat evidence and win when the two cards disagree — they leave the ended / gone sets (the row keeps
 * showing as running, counts in the running count, and no note appends). Without a live set the set comes back
 * unchanged. */
const dropLive = (set: ReadonlySet<string>, live?: ReadonlySet<string>): ReadonlySet<string> =>
  live === undefined ? set : new Set([...set].filter((i) => !live.has(i)));

export function queuePanel(root: string, now: Date, webBase: string | undefined, redact?: (s: string) => string, staleIssues?: ReadonlySet<string>, endedIssues?: ReadonlyMap<string, number>, staleMs: number = 2 * FALLBACK_POLL_MS, deps?: QueueDepsState, liveIssues?: ReadonlySet<string>): QueuePanel {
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
  // 已结束集合（#1196 之一）：endedIssues 是 mtime map，这里按每行 runningSince（缺失退回快照时刻）比出
  // #1182 的集合，往下传的签名不变。 / The ended set (#1196's part one): endedIssues is an mtime map, compared
  // here against each row's runningSince (falling back to the snapshot instant) into #1182's set; the signatures
  // downstream stay unchanged.
  const endedAll = endedSet(snap.tickets, endedIssues, atMs);
  // 有效心跳优先（#1196 之二）：liveIssues 是运行状态卡判在跑的议题号（consoleSnapshot 从 runningDeliveries 里
  // isStaleRecord 返回 null 的那份算好传入；stale 的交付不算心跳），两个卡矛盾时以运行状态卡为准——ended 与
  // gone 两份集合都去掉 live 的议题。gone 必须在 ended 去掉 live 之后再算一次（goneSet 吃过滤后的 ended），再
  // 减一次：否则刚从 ended 拿掉的心跳议题会被 goneSet 判成 gone。键照 goneSet 的口径剥 #。没传时行为不变。
  // / The live heartbeat wins (#1196's part two): liveIssues carries the issues the running panel judges in
  // progress (computed by consoleSnapshot from the runningDeliveries that isStaleRecord passes with null; stale
  // deliveries are no heartbeat), and when the two cards disagree the running panel rules — the live issues leave
  // both the ended and the gone sets. gone must be computed only after ended has dropped them (goneSet eats the
  // filtered ended) and dropped once more itself: otherwise a heartbeat issue just lifted out of ended would be
  // judged gone by goneSet. Keys strip the # per goneSet's rule. Without the parameter nothing changes.
  const live = liveIssues === undefined ? undefined : new Set([...liveIssues].map((i) => i.replace(/^#/, "")));
  const ended = dropLive(endedAll, live);
  // 「可能已关闭」集合（#1184 之二）：三个分支共用一次判定（fetchedAt 与快照时刻比，见 goneSet）。
  // / The "possibly closed" set (#1184's part two): one judgment shared by all three branches (fetchedAt against
  // the snapshot instant — see goneSet).
  const gone = dropLive(goneSet(snap.tickets, deps, ended, atMs), live);
  // 快照时刻戳到了未来（时钟不一致，#1184，kobe4cn 决定）：这份快照不可信，不判新鲜——按过期同一口径处理
  // （status stale、页面整块降灰、行照常列出），note 说时钟不一致；5 分钟以内的偏差不当回事（边界用 >，
  // 恰好 5 分钟仍算新鲜）。 / The snapshot is stamped in the future (a clock mismatch, #1184, kobe4cn's call):
  // untrusted, so it never counts as fresh — handled exactly like the stale branch (status stale, the page dims
  // the block, rows still list) with a note saying the clocks disagree; skew within 5 minutes is ignored (the
  // boundary uses >, exactly 5 minutes stays fresh).
  if (atMs - now.getTime() > FUTURE_SKEW_MS) {
    const futureRows = panelRows(snap.tickets, webBase, redact, staleIssues, ended, gone);
    return {
      status: "stale",
      at: snap.at,
      note: t("队列快照时刻在未来（时钟不一致）", "Queue snapshot is timestamped in the future (clock mismatch)"),
      rows: futureRows,
      running: futureRows.filter((r) => r.state === "running").length,
    };
  }
  if (now.getTime() - atMs > staleMs) {
    const staleRows = panelRows(snap.tickets, webBase, redact, staleIssues, ended, gone);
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
  const rows = panelRows(snap.tickets, webBase, redact, staleIssues, ended, gone);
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
