// 静态报告（S11b，#287，父票 #214 的决定 1A）：`sandpipe report [<票号>]` 把 #286 的产物索引渲染成一份本地
// HTML 报告，写到 `.sandcastle/logs/reports/<票号>.html`（不带票号写 all.html），不起 HTTP 服务。报告按
// 「票 → 交付 → 尝试」展示各次交付与尝试的阶段和结果、失败事件（类别、原因、证据、退出码）、截图（相对路径
// <img> 引用，不拷贝文件）、RESULT.md 等产物和会话 / 门槛日志链接。只读既有数据（ADR 0009：不写交付状态和
// 事件、不调 appendEvent；ADR 0005：清单校验结论只作证据展示），除报告文件本身外不写任何文件。安全：来自数据
// 的文本一律过 escapeHtml，href / src 只指向 root 内的相对路径，越界的只出转义文本；渲染和写文件分两步，
// #288 要在中间插入凭据扫描。
// The static report (S11b, #287, parent #214's decision 1A): `sandpipe report [<issue>]` renders #286's delivery
// index into one local HTML report written to `.sandcastle/logs/reports/<issue>.html` (all.html without an issue),
// starting no HTTP server. By "issue → delivery → attempt" it shows each delivery's and attempt's phase and result,
// the failure events (class, reason, evidence, exit code), screenshots (referenced by a relative-path <img>, never
// copied), the other artifacts such as RESULT.md, and the session / gate log links. It reads existing data only
// (ADR 0009: no delivery state or events written, no appendEvent; ADR 0005: manifest verdicts show as evidence
// only) and writes nothing but the report file itself. Safety: text coming from data goes through escapeHtml, an
// href / src only ever points at a relative path inside root — one escaping root degrades to escaped text — and
// rendering and writing stay two steps apart so #288 can insert credential scanning between them.
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildDeliveryIndex, type AttemptEntry, type DeliveryEntry, type DeliveryIndex, type IssueEntry } from "./delivery-index.ts";
import type { FailureEvent } from "./events.ts";
import { t, termLanguage } from "./term.ts";

/** 报告目录（在 .sandcastle/logs/ 下：同层文件一样不提交；pruneLogs 只清一层的 .log，不动这里的 .html）。 / The reports directory (under .sandcastle/logs/: uncommitted like the files beside it; pruneLogs removes only one level of .log and leaves the .html here). */
export const REPORTS_DIR = ".sandcastle/logs/reports";

/** 截图扩展名；其余文件（RESULT.md 等）渲染成链接。 / Screenshot extensions; the other files (RESULT.md etc.) render as links. */
const IMAGE = /\.(?:png|jpe?g|gif|webp)$/i;

/** 转义 & < > " '，正文和属性值都过它。 / Escape & < > " ', for text and attribute values alike. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * 路径是否还在 root 里：resolve 后取 relative，等于 root 自身、.. 开头或落在别的盘都算越界
 * （写法同 delivery-index 对状态里 manifestPath 的校验）。
 * Whether a path stays inside root: resolve, then relative — equal to root itself, starting with .., or sitting on
 * another drive all count as escaping (same as delivery-index's check on the state's manifestPath).
 */
function insideRoot(root: string, p: string): boolean {
  const rel = relative(resolve(root), resolve(p));
  return !(rel === "" || rel.startsWith("..") || isAbsolute(rel));
}

/**
 * 链接目标：root 内的绝对路径转成相对 outDir 的 href（分隔符统一 /，报告挪了目录仍能打开）；
 * 越出 root 的返回 null，调用方只出转义文本、不生成 href / src。
 * A link target: an absolute path inside root becomes an href relative to outDir (separators normalized to /, so
 * the report still opens after moving); one escaping root gives null and the caller prints escaped text with no
 * href / src.
 */
function hrefFor(root: string, outDir: string, abs: string): string | null {
  if (!insideRoot(root, abs)) return null;
  return relative(resolve(outDir), abs).split(sep).join("/");
}

/** 一个链接；越界只出转义文本（label 本来就是给读者看的路径）。 / One link; outside root the label's escaped text alone (the label is the reader-facing path anyway). */
const anchor = (root: string, outDir: string, abs: string, label: string): string => {
  const href = hrefFor(root, outDir, abs);
  return href === null ? `<code>${escapeHtml(label)}</code>` : `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
};

/** 交付耗时：够一小时按小时、够一分按分，再短按秒。 / A delivery's age: hours once it reaches one, minutes past a minute, seconds below that. */
function ageText(ms: number): string {
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)} ${t("小时", "h")}`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} ${t("分钟", "min")}`;
  return `${Math.round(ms / 1000)} ${t("秒", "s")}`;
}

/**
 * 失败事件表（尝试上、票级与 orphan 共用一张骨架）：时间、阶段、类别、原因、证据、退出码和事件引用的清单
 * 路径（绝对路径，越出 root 的只出文本）。
 * The failure-event table (one skeleton shared by attempts, ticket level and orphans): time, phase, class, reason,
 * evidence, exit code, and the manifest paths the event references (absolute; one escaping root stays text).
 */
function eventTable(root: string, outDir: string, events: FailureEvent[]): string {
  const head = [t("时间", "time"), t("阶段", "phase"), t("类别", "class"), t("原因", "reason"), t("证据", "evidence"), t("退出码", "exit code"), t("清单", "manifest")]
    .map((h) => `<th>${escapeHtml(h)}</th>`)
    .join("");
  const rows = events.map((e) => {
    const manifests = (e.artifacts ?? []).map((a) => anchor(root, outDir, a.manifestPath, a.manifestPath)).join("<br>");
    return `<tr><td>${escapeHtml(e.at)}</td><td>${escapeHtml(e.phase)}</td><td>${escapeHtml(e.class)}</td><td>${escapeHtml(e.reason)}</td><td>${escapeHtml(e.evidence ?? "")}</td><td>${escapeHtml(String(e.exitCode ?? "-"))}</td><td>${manifests}</td></tr>`;
  });
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

/**
 * 一次尝试：标题带上它事件里的阶段（尝试条目自己没有 phase 字段），加清单校验结论、失败事件表、产物
 * （截图 <img>、其余链接）和产物目录链接。
 * One attempt: the heading carries the phases from its events (an attempt entry has no phase field of its own),
 * followed by the manifest verdict, the failure-event table, the artifacts (screenshots as <img>, the rest as
 * links) and a link to the artifact directory.
 */
function attemptHtml(root: string, outDir: string, a: AttemptEntry): string {
  const dirAbs = resolve(root, a.dir);
  const phases = [...new Set(a.events.map((e) => e.phase))].join(", ");
  const check = a.check.ok ? `✓ ${t("校验通过", "verified")}` : `✗ ${escapeHtml(a.check.reason)}`;
  const parts = [
    `<h4>${t("尝试", "attempt")} #${a.attempt}${phases === "" ? "" : ` · ${escapeHtml(phases)}`}</h4>`,
    `<p>${t("产物目录", "artifact directory")}: ${anchor(root, outDir, dirAbs, a.dir)} · ${t("清单校验", "manifest check")}: ${check}</p>`,
  ];
  if (a.events.length > 0) parts.push(eventTable(root, outDir, a.events));
  if (a.manifest !== null && a.manifest.files.length > 0) {
    const items = a.manifest.files.map((f) => {
      const href = hrefFor(root, outDir, resolve(dirAbs, f.path));
      const label = `${escapeHtml(f.path)} <small>(${f.bytes} B)</small>`;
      // 截图不拷贝文件，用相对路径 <img> 引用；其余（RESULT.md 等）是链接。越界的都退成转义文本。
      // A screenshot is referenced by a relative-path <img>, never copied; the rest (RESULT.md etc.) are links.
      // Both degrade to escaped text once outside root.
      if (IMAGE.test(f.path) && href !== null) return `<li class="shot"><figure><img src="${escapeHtml(href)}" alt="${escapeHtml(f.path)}" loading="lazy"><figcaption>${label}</figcaption></figure></li>`;
      return `<li>${href === null ? label : `<a href="${escapeHtml(href)}">${label}</a>`}</li>`;
    });
    parts.push(`<p>${t("产物文件", "artifact files")}:</p><ul class="files">${items.join("")}</ul>`);
  }
  return `<section class="attempt">${parts.join("\n")}</section>`;
}

/** 一次交付：ID、耗时（推不出就不带）和它的各次尝试。 / One delivery: its id, age (absent when it doesn't parse) and attempts. */
function deliveryHtml(root: string, outDir: string, d: DeliveryEntry): string {
  const age = d.ageMs === undefined ? "" : ` <small>(${t("耗时", "age")} ${ageText(d.ageMs)})</small>`;
  return `<section class="delivery"><h3>${t("交付", "delivery")} ${escapeHtml(d.delivery)}${age}</h3>${d.attempts.map((a) => attemptHtml(root, outDir, a)).join("\n")}</section>`;
}

/** 一张票：最近一次交付的状态、票级事件、日志链接和各次交付。 / One ticket: the latest delivery's state, ticket-level events, log links and the deliveries. */
function issueHtml(root: string, outDir: string, i: IssueEntry): string {
  const parts = [`<h2>#${escapeHtml(i.issue)}</h2>`];
  if (i.state === null) parts.push(`<p>${t("没有本地交付状态。", "No local delivery state.")}</p>`);
  else {
    // 状态每票一份、只描述最近一次交付；它记的清单路径是绝对路径，越出 root 的只出文本。
    // One state per ticket, describing only the latest delivery; its manifest paths are absolute, one escaping root stays text.
    const s = i.state;
    const manifests = (s.artifacts ?? []).map((a) => anchor(root, outDir, a.manifestPath, a.manifestPath)).join("<br>");
    parts.push(
      `<p class="state">${t("最近一次交付", "latest delivery")}: ${escapeHtml(s.delivery)} · ${t("阶段", "phase")} ${escapeHtml(s.phase)} · ${t("结果", "result")} ${escapeHtml(s.phaseResult)} · ${t("尝试", "attempt")} ${s.attempt}/${s.attempts}${manifests === "" ? "" : `<br>${t("清单", "manifest")}: ${manifests}`}</p>`,
    );
  }
  if (i.events.length > 0) {
    parts.push(`<h3>${t("票级失败事件（无交付归属）", "ticket-level failure events (no delivery)")}</h3>`);
    parts.push(eventTable(root, outDir, i.events));
  }
  if (i.logs.length > 0) {
    const logs = i.logs.map((l) => `<li>${anchor(root, outDir, resolve(root, l), l)}</li>`).join("");
    parts.push(`<h3>${t("会话与门槛日志", "session and gate logs")}</h3><ul>${logs}</ul>`);
  }
  parts.push(i.deliveries.map((d) => deliveryHtml(root, outDir, d)).join("\n"));
  return `<section class="issue">${parts.join("\n")}</section>`;
}

/**
 * 渲染整份报告（纯函数，不写文件）：<html lang> 按终端语言，布局按「票 → 交付 → 尝试」，顶层 orphanEvents
 * 单独一节；完全没有数据（issues 与 orphanEvents 都空）由 report() 先拦下，不进这里。
 * Render the whole report (a pure function writing nothing): <html lang> follows the terminal language, the layout
 * goes issue → delivery → attempt with the top-level orphanEvents in their own section; the no-data-at-all case
 * (issues and orphanEvents both empty) is caught by report() first and never reaches here.
 */
export function renderReport(index: DeliveryIndex, opts: { root: string; outDir: string }): string {
  const { root, outDir } = opts;
  const body = [
    `<h1>${t("sandpipe 交付报告", "sandpipe delivery report")}</h1>`,
    `<p class="note">${t("本地视角：只读本地文件生成，业务进度以票上的标记为准（ADR 0009）。", "Local view: generated read-only from local files; business progress is what the marks on the tickets say (ADR 0009).")}</p>`,
    ...index.issues.map((i) => issueHtml(root, outDir, i)),
  ];
  if (index.orphanEvents.length > 0) {
    body.push(`<h2>${t("无票号的失败事件", "failure events without a ticket")}</h2>`);
    body.push(eventTable(root, outDir, index.orphanEvents));
  }
  return `<!doctype html>
<html lang="${termLanguage()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t("sandpipe 交付报告", "sandpipe delivery report")}</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem}
table{border-collapse:collapse;width:100%;margin:.5em 0}
th,td{border:1px solid #ccc;padding:.25em .6em;text-align:left;vertical-align:top;font-size:.9em}
code,a,figcaption{word-break:break-all}
img{max-width:100%;height:auto}
figure{margin:.4em 0}
small,.note{color:#666}
</style>
</head>
<body>
${body.join("\n")}
</body>
</html>
`;
}

/**
 * `sandpipe report [<票号>]`：票号可选、不是纯数字时提示并以退出码 1 结束；索引为空（没有任何票和
 * orphan 事件）只提示、退出码 0、不写文件；否则渲染 → 建目录写文件 → 打印报告路径。渲染和写文件分开，
 * #288 要在中间插入凭据扫描。照 inspect 用 process.exitCode，不 process.exit。
 * `sandpipe report [<issue>]`: the issue is optional, and a non-numeric one prints a note and ends with exit code
 * 1; an empty index (no tickets and no orphan events) only prints a note with exit code 0 and writes nothing;
 * otherwise render → mkdir + write → print the report path. Rendering and writing stay separate so #288 can
 * insert credential scanning between them. As inspect does, it sets process.exitCode rather than calling
 * process.exit.
 */
export function report(argv: string[], root = process.cwd()): void {
  const issue = argv[0];
  if (issue !== undefined && !/^\d+$/.test(issue)) {
    console.error(t("票号须是纯数字，如 sandpipe report 287", "The issue number must be digits only, e.g. sandpipe report 287"));
    process.exitCode = 1;
    return;
  }
  const index = buildDeliveryIndex(root, issue);
  if (index.issues.length === 0 && index.orphanEvents.length === 0) {
    console.log(t("没有可报告的本地数据（交付、尝试、失败事件都没有）。", "No local data to report (no deliveries, attempts or failure events)."));
    return;
  }
  const outDir = join(root, REPORTS_DIR);
  const html = renderReport(index, { root, outDir });
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${issue ?? "all"}.html`);
  writeFileSync(out, html);
  console.log(t(`报告已生成：${out}`, `Report generated: ${out}`));
}
