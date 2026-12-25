// 静态报告（S11b，#287，父议题 #214 的决定 1A）：`sandpipe report [<议题号>]` 把 #286 的产物索引渲染成一份本地
// HTML 报告，写到 `.sandcastle/logs/reports/<议题号>.html`（不带议题号写 all.html），不起 HTTP 服务。报告按
// 「议题 → 交付 → 尝试」展示各次交付与尝试的阶段和结果、失败事件（类别、原因、证据、退出码）、截图（相对路径
// <img> 引用，不拷贝文件）、RESULT.md 等产物和会话 / 门槛日志链接。只读既有数据（ADR 0009：不写交付状态和
// 事件、不调 appendEvent；ADR 0005：清单校验结论只作证据展示），除报告文件本身和配了 `artifacts.s3` 时补下载
// 回来的产物目录外不写任何文件（尽力读项目配置，读不到就跳过，#338）。安全：来自数据
// 的文本先脱敏（#288 的已知凭据原值，text() 过 redactSecrets / redactKnown）再过 escapeHtml，href / src 只指向
// root 内的相对路径，越界的只出转义文本；渲染和写文件之间有凭据扫描（report-scan.ts）：HTML（原值和转义后的
// 值）与被链接的文本文件扫到原值就拒绝写报告（逐处报「文件:行:列 键名」、退出码 1），没扫到才写文件并在报告
// 末尾附「凭据扫描结果」一节。
// The static report (S11b, #287, parent #214's decision 1A): `sandpipe report [<issue>]` renders #286's delivery
// index into one local HTML report written to `.sandcastle/logs/reports/<issue>.html` (all.html without an issue),
// starting no HTTP server. By "issue → delivery → attempt" it shows each delivery's and attempt's phase and result,
// the failure events (class, reason, evidence, exit code), screenshots (referenced by a relative-path <img>, never
// copied), the other artifacts such as RESULT.md, and the session / gate log links. It reads existing data only
// (ADR 0009: no delivery state or events written, no appendEvent; ADR 0005: manifest verdicts show as evidence
// only) and writes nothing but the report file itself and the artifact directories backfilled when `artifacts.s3` is
// set (the project config is read best-effort and skipped when unreadable, #338). Safety: text coming from data is redacted first (#288's known
// credential values, text() through redactSecrets / redactKnown) and then goes through escapeHtml; an href / src only
// ever points at a relative path inside root — one escaping root degrades to escaped text. Between rendering and
// writing sits the credential scan (report-scan.ts): a raw value found in the HTML (raw and escaped forms) or in a
// linked text file refuses to write the report (each hit reported as "file:line:col key", exit code 1); only a clean
// scan writes the file and appends the "credential scan" section at the report's end.
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { s3Mirror } from "./artifact-mirror.ts";
import { buildDeliveryIndex, type AttemptEntry, type DeliveryEntry, type DeliveryIndex, type IssueEntry } from "./delivery-index.ts";
import { classText, type FailureEvent, reasonText } from "./events.ts";
import { notifyEnvKeys } from "./notify-targets.ts";
import { s3ConfigOf, loadProjectSoft, type InspectDeps } from "./ops.ts";
import { checkReasonText } from "./artifacts.ts";
import { redactKnown, redactSecrets } from "./redact.ts";
import { knownNotifySecrets, scanReport, type ScanSummary, type Secret } from "./report-scan.ts";
import { t, termLanguage } from "./term.ts";

/** 报告目录（在 .sandcastle/logs/ 下：同层文件一样不提交；pruneLogs 只清一层的 .log，不动这里的 .html）。 / The reports directory (under .sandcastle/logs/: uncommitted like the files beside it; pruneLogs removes only one level of .log and leaves the .html here). */
export const REPORTS_DIR = ".sandcastle/logs/reports";

/** 截图扩展名；其余文件（RESULT.md 等）渲染成链接。 / Screenshot extensions; the other files (RESULT.md etc.) render as links. */
const IMAGE = /\.(?:png|jpe?g|gif|webp)$/i;

/** 扫描会读的链接扩展名：文本文件；产物目录链接是目录、截图是二进制，都不扫。 / Linked extensions the scan reads: text files; artifact-directory links are directories and screenshots are binary, neither scanned. */
const SCANNABLE = /\.(?:log|md|json|jsonl|txt)$/i;

/** 转义 & < > " '，正文和属性值都过它。 / Escape & < > " ', for text and attribute values alike. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * 渲染上下文：root / outDir 之外还有两样贯穿所有层的东西——正文脱敏函数（#288：已知凭据原值替换成 ***）和
 * 渲染中收集的链接目标绝对路径（供写文件前扫描被链接的文本文件）。
 * The rendering context: beyond root / outDir, two things threaded through every layer — the body-text redaction
 * (#288: known credential values become ***) and the absolute link targets collected while rendering (for the
 * pre-write scan of the linked text files).
 */
type RenderCtx = { root: string; outDir: string; redact: (s: string) => string; links: string[] };

/**
 * 正文数据文本：先脱敏再转义。href / src 不脱敏——那是路径不是文案，交给扫描兜底。
 * Body text from data: redact first, then escape. An href / src skips redaction — it's a path, not prose; the scan
 * backstops it.
 */
const text = (ctx: RenderCtx, s: string): string => escapeHtml(ctx.redact(s));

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
 * 链接目标：root 内的绝对路径转成相对 outDir 的 href（分隔符统一 /，报告挪了目录仍能打开），并把绝对路径记进
 * ctx.links 供扫描；越出 root 的返回 null，调用方只出转义文本、不生成 href / src。
 * A link target: an absolute path inside root becomes an href relative to outDir (separators normalized to /, so
 * the report still opens after moving) and its absolute path is recorded into ctx.links for the scan; one escaping
 * root gives null and the caller prints escaped text with no href / src.
 */
function hrefFor(ctx: RenderCtx, abs: string): string | null {
  if (!insideRoot(ctx.root, abs)) return null;
  ctx.links.push(abs);
  return relative(resolve(ctx.outDir), abs).split(sep).join("/");
}

/** 一个链接；越界只出转义文本（label 本来就是给读者看的路径）。 / One link; outside root the label's escaped text alone (the label is the reader-facing path anyway). */
const anchor = (ctx: RenderCtx, abs: string, label: string): string => {
  const href = hrefFor(ctx, abs);
  return href === null ? `<code>${text(ctx, label)}</code>` : `<a href="${escapeHtml(href)}">${text(ctx, label)}</a>`;
};

/** 交付耗时：够一小时按小时、够一分按分，再短按秒。 / A delivery's age: hours once it reaches one, minutes past a minute, seconds below that. */
function ageText(ms: number): string {
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)} ${t("小时", "h")}`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} ${t("分钟", "min")}`;
  return `${Math.round(ms / 1000)} ${t("秒", "s")}`;
}

/**
 * 失败事件表（尝试上、议题级与 orphan 共用一张骨架）：时间、阶段、类别、原因、证据、退出码和事件引用的清单
 * 路径（绝对路径，越出 root 的只出文本）。
 * The failure-event table (one skeleton shared by attempts, ticket level and orphans): time, phase, class, reason,
 * evidence, exit code, and the manifest paths the event references (absolute; one escaping root stays text).
 */
function eventTable(ctx: RenderCtx, events: FailureEvent[]): string {
  const head = [t("时间", "time"), t("阶段", "phase"), t("类别", "class"), t("原因", "reason"), t("证据", "evidence"), t("退出码", "exit code"), t("清单", "manifest")]
    .map((h) => `<th>${escapeHtml(h)}</th>`)
    .join("");
  const rows = events.map((e) => {
    const manifests = (e.artifacts ?? []).map((a) => anchor(ctx, a.manifestPath, a.manifestPath)).join("<br>");
    // 类别和原因先按界面语言翻译（#394：存储值是英文码），翻译后的文本照旧过 text() 脱敏和转义。
    // The class and reason are translated for the interface language first (#394: stored values are English codes),
    // and the translated text still goes through text() for redaction and escaping.
    return `<tr><td>${text(ctx, e.at)}</td><td>${text(ctx, e.phase)}</td><td>${text(ctx, classText(e.class))}</td><td>${text(ctx, reasonText(e.reason))}</td><td>${text(ctx, e.evidence ?? "")}</td><td>${text(ctx, String(e.exitCode ?? "-"))}</td><td>${manifests}</td></tr>`;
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
function attemptHtml(ctx: RenderCtx, a: AttemptEntry): string {
  const dirAbs = resolve(ctx.root, a.dir);
  const phases = [...new Set(a.events.map((e) => e.phase))].join(", ");
  const check = a.check.ok ? `✓ ${t("校验通过", "verified")}` : `✗ ${text(ctx, checkReasonText(a.check.reason))}`;
  const parts = [
    `<h4>${t("尝试", "attempt")} #${a.attempt}${phases === "" ? "" : ` · ${text(ctx, phases)}`}</h4>`,
    `<p>${t("产物目录", "artifact directory")}: ${anchor(ctx, dirAbs, a.dir)} · ${t("清单校验", "manifest check")}: ${check}</p>`,
  ];
  if (a.events.length > 0) parts.push(eventTable(ctx, a.events));
  if (a.manifest !== null && a.manifest.files.length > 0) {
    const items = a.manifest.files.map((f) => {
      const href = hrefFor(ctx, resolve(dirAbs, f.path));
      const label = `${text(ctx, f.path)} <small>(${f.bytes} B)</small>`;
      // 截图不拷贝文件，用相对路径 <img> 引用；其余（RESULT.md 等）是链接。越界的都退成转义文本。
      // A screenshot is referenced by a relative-path <img>, never copied; the rest (RESULT.md etc.) are links.
      // Both degrade to escaped text once outside root.
      if (IMAGE.test(f.path) && href !== null) return `<li class="shot"><figure><img src="${escapeHtml(href)}" alt="${text(ctx, f.path)}" loading="lazy"><figcaption>${label}</figcaption></figure></li>`;
      return `<li>${href === null ? label : `<a href="${escapeHtml(href)}">${label}</a>`}</li>`;
    });
    parts.push(`<p>${t("产物文件", "artifact files")}:</p><ul class="files">${items.join("")}</ul>`);
  }
  return `<section class="attempt">${parts.join("\n")}</section>`;
}

/** 一次交付：ID、耗时（推不出就不带）和它的各次尝试。 / One delivery: its id, age (absent when it doesn't parse) and attempts. */
function deliveryHtml(ctx: RenderCtx, d: DeliveryEntry): string {
  const age = d.ageMs === undefined ? "" : ` <small>(${t("耗时", "age")} ${ageText(d.ageMs)})</small>`;
  return `<section class="delivery"><h3>${t("交付", "delivery")} ${text(ctx, d.delivery)}${age}</h3>${d.attempts.map((a) => attemptHtml(ctx, a)).join("\n")}</section>`;
}

/** 一个议题：最近一次交付的状态、议题级事件、日志链接和各次交付。 / One ticket: the latest delivery's state, ticket-level events, log links and the deliveries. */
function issueHtml(ctx: RenderCtx, i: IssueEntry): string {
  const parts = [`<h2>#${text(ctx, i.issue)}</h2>`];
  if (i.state === null) parts.push(`<p>${t("没有本地交付状态。", "No local delivery state.")}</p>`);
  else {
    // 状态每个议题一份、只描述最近一次交付；它记的清单路径是绝对路径，越出 root 的只出文本。
    // One state per ticket, describing only the latest delivery; its manifest paths are absolute, one escaping root stays text.
    const s = i.state;
    const manifests = (s.artifacts ?? []).map((a) => anchor(ctx, a.manifestPath, a.manifestPath)).join("<br>");
    parts.push(
      `<p class="state">${t("最近一次交付", "latest delivery")}: ${text(ctx, s.delivery)} · ${t("阶段", "phase")} ${text(ctx, s.phase)} · ${t("结果", "result")} ${text(ctx, s.phaseResult)} · ${t("尝试", "attempt")} ${s.attempt}/${s.attempts}${s.targetBranch === undefined ? "" : ` · ${t("目标分支", "target branch")} ${text(ctx, s.targetBranch)}`}${manifests === "" ? "" : `<br>${t("清单", "manifest")}: ${manifests}`}</p>`,
    );
  }
  if (i.events.length > 0) {
    parts.push(`<h3>${t("议题级失败事件（无交付归属）", "ticket-level failure events (no delivery)")}</h3>`);
    parts.push(eventTable(ctx, i.events));
  }
  if (i.logs.length > 0) {
    const logs = i.logs.map((l) => `<li>${anchor(ctx, resolve(ctx.root, l), l)}</li>`).join("");
    parts.push(`<h3>${t("会话与门槛日志", "session and gate logs")}</h3><ul>${logs}</ul>`);
  }
  parts.push(i.deliveries.map((d) => deliveryHtml(ctx, d)).join("\n"));
  return `<section class="issue">${parts.join("\n")}</section>`;
}

/**
 * 报告末尾的「凭据扫描结果」一节（父议题 #214 验收标准 5 里属于静态报告的那部分证据）：键名清单（不出值）、扫描
 * 的文件数、结论和两条固定说明——截图不做 OCR、agentApp 现签的临时 token 离线拿不到。
 * The "credential scan" section at the report's end (the share of parent #214's acceptance criterion 5 that belongs
 * to the static report): the key names (no values), the file count, the conclusion, and the two fixed notes —
 * screenshots get no OCR, and the agentApp's freshly minted tokens are unavailable offline.
 */
function scanSection(scan: ScanSummary): string {
  return `<section class="scan"><h2>${t("凭据扫描结果", "Credential scan")}</h2>
<p>${t("扫描的键", "Keys scanned")}: <code>${scan.keys.map(escapeHtml).join(t("、", ", "))}</code> (${scan.keys.length}) · ${t("扫描的文件", "Files scanned")}: ${scan.files}</p>
<p>${t("结论：未发现已知凭据的原值。", "Conclusion: no known credential values were found.")}</p>
<p class="note">${t("截图不做 OCR，未扫描图片内容；agentApp 现签的临时 token 离线拿不到，未纳入扫描。", "Screenshots get no OCR, so image content is not scanned; the agentApp's freshly minted tokens are unavailable offline and are not scanned.")}</p>
</section>`;
}

/**
 * 渲染整份报告（纯函数，不写文件）：<html lang> 按终端语言，布局按「议题 → 交付 → 尝试」，顶层 orphanEvents
 * 单独一节，带扫描结果时末尾附「凭据扫描结果」。完全没有数据（issues 与 orphanEvents 都空）由 report() 先拦下，
 * 不进这里。redact 默认恒等（直接渲染不脱敏，如测试）；links 收集渲染中出现的每个 root 内链接目标（去重——
 * 同一文件被链接多次只算一个），供写文件前的扫描。返回 html 和这份 links。
 * Render the whole report (a pure function writing nothing): <html lang> follows the terminal language, the layout
 * goes issue → delivery → attempt with the top-level orphanEvents in their own section, and a scan appends the
 * "credential scan" section at the end. The no-data-at-all case (issues and orphanEvents both empty) is caught by
 * report() first and never reaches here. redact defaults to the identity (rendering without redaction, as in tests);
 * links collects every in-root link target seen while rendering, deduped — one file linked several times counts
 * once — for the pre-write scan. Returns the html and those links.
 */
export function renderReport(index: DeliveryIndex, opts: { root: string; outDir: string; redact?: (s: string) => string; scan?: ScanSummary }): { html: string; links: string[] } {
  const ctx: RenderCtx = { root: opts.root, outDir: opts.outDir, redact: opts.redact ?? ((s: string) => s), links: [] };
  const body = [
    `<h1>${t("sandpipe 交付报告", "sandpipe delivery report")}</h1>`,
    `<p class="note">${t("本地视角：只读本地文件生成，业务进度以议题上的标记为准（ADR 0009）。", "Local view: generated read-only from local files; business progress is what the marks on the tickets say (ADR 0009).")}</p>`,
    ...index.issues.map((i) => issueHtml(ctx, i)),
  ];
  if (index.orphanEvents.length > 0) {
    body.push(`<h2>${t("无议题号的失败事件", "failure events without a ticket")}</h2>`);
    body.push(eventTable(ctx, index.orphanEvents));
  }
  if (opts.scan !== undefined) body.push(scanSection(opts.scan));
  return {
    html: `<!doctype html>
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
`,
    links: [...new Set(ctx.links)],
  };
}

/**
 * `sandpipe report [<议题号>]`：议题号可选、不是纯数字时提示并以退出码 1 结束；索引为空（没有任何议题和
 * orphan 事件）只提示、退出码 0、不写文件；否则渲染 → 凭据扫描（#288：内嵌文本先脱敏，再用已知原值扫
 * HTML——原值和转义后的值——以及报告链接到的文本文件）→ 扫到原值逐处报「文件:行:列 键名」（值不回显）、
 * 以退出码 1 结束、不建目录不写文件；没扫到才带扫描结果渲染、建目录写文件、打印报告路径。已知原值的来源
 * 见 report-scan.ts（通知键认全部目标的键，#1043）。照 inspect 用 process.exitCode，不
 * process.exit。项目配置尽力读一次、两处共用（#1043）：配了 `artifacts.s3` 时建索引前把 S3 上有、本地缺的交付
 * 先补下载回来再照常校验（照 inspect 的软依赖，读不到配置就跳过；不传议题号会列整个桶并全部拉回，下载失败只
 * 告警、该交付按缺失算），扫描的通知键也取自同一个 project（读不到退回默认变量名）。
 * `sandpipe report [<issue>]`: the issue is optional, and a non-numeric one prints a note and ends with exit code
 * 1; an empty index (no tickets and no orphan events) only prints a note with exit code 0 and writes nothing;
 * otherwise render → credential scan (#288: the embedded text is redacted first, then the known raw values scan
 * the HTML — both raw and escaped forms — and the text files the report links to) → a hit reports "file:line:col
 * key" per occurrence (values never echoed), ends with exit code 1, and creates no directory and no file; a clean
 * scan re-renders with the scan summary, mkdir + write, and prints the report path. Where the known values come
 * from is in report-scan.ts (the notify keys recognize every push target's key, #1043). As inspect does, it sets
 * process.exitCode rather than calling process.exit. The project config is read best-effort once and shared
 * (#1043): with `artifacts.s3` set, deliveries S3 holds but the tree lacks are backfilled before the index is built,
 * then verified as usual (inspect's soft dependency, skipped when the config is unreadable; without an issue number
 * the whole bucket is listed and everything comes back; a failed download only warns and the delivery counts as
 * missing), and the scan's notify keys come from the same project (falling back to the default variable name when
 * unreadable).
 */
export async function report(argv: string[], root = process.cwd(), deps?: InspectDeps & { secrets?: Secret[] }): Promise<void> {
  const issue = argv[0];
  if (issue !== undefined && !/^\d+$/.test(issue)) {
    console.error(t("议题号须是纯数字，如 sandpipe report 287", "The issue number must be digits only, e.g. sandpipe report 287"));
    process.exitCode = 1;
    return;
  }
  // 项目配置尽力读一次、两处共用（#1043）：S3 补下载（s3ConfigOf）和扫描的通知键（notifyEnvKeys）要的是同一个
  // project——loadProjectSoft 读不到不抛，读到再从 deps 塞回 s3ConfigOf，不加载第二次；读不到时 S3 跳过、扫描
  // 键退回默认变量名。放在空索引早退之前——本地全空、只在 S3 上有也要能报出来。
  // The project config is read best-effort once and shared (#1043): the S3 backfill (s3ConfigOf) and the scan's notify
  // keys (notifyEnvKeys) want the same project — loadProjectSoft never throws; when it reads one, it's fed back into
  // s3ConfigOf through deps so nothing loads a second time; when not, the backfill is skipped and the scan keys fall
  // back to the default variable name. This sits before the empty-index early return — a tree with nothing local but
  // deliveries on S3 must still be reportable.
  const project = await loadProjectSoft(root, deps ?? {});
  const s3 = project === undefined ? undefined : await s3ConfigOf(root, { ...(deps ?? {}), loadProject: async () => project });
  const mirror = s3 === undefined ? undefined : s3Mirror(root, s3, deps?.run);
  const index = buildDeliveryIndex(root, issue, mirror);
  if (index.issues.length === 0 && index.orphanEvents.length === 0) {
    console.log(t("没有可报告的本地数据（交付、尝试、失败事件都没有）。", "No local data to report (no deliveries, attempts or failure events)."));
    return;
  }
  const outDir = join(root, REPORTS_DIR);
  // 扫描的已知原值认全部通知目标的键（#1043）：keys 取 notifyEnvKeys(project.notify)，读不到配置（deps 注入的
  // 桩只给 artifacts.s3 等）退回默认变量名。
  // The scan's known values recognize every push target's key (#1043): keys come from notifyEnvKeys(project.notify),
  // falling back to the default variable name when the config is unreadable (a deps-injected stub carrying only
  // artifacts.s3 and the like).
  const secrets = deps?.secrets ?? knownNotifySecrets(root, project?.notify ? notifyEnvKeys(project.notify) : ["SANDPIPE_NOTIFY_WEBHOOK"]);
  const redact = (s: string): string => redactKnown(redactSecrets(s, secrets.map((x) => x.value)));
  const first = renderReport(index, { root, outDir, redact });
  const scan = scanReport(first.html, first.links.filter((p) => SCANNABLE.test(p)), secrets);
  if (scan.hits.length > 0) {
    console.error(t("凭据扫描在报告数据里发现已知凭据的原值，拒绝生成报告（位置与键名如下，值不回显）：", "The credential scan found a known credential's raw value in the report data; refusing to write the report (positions and key names below, values not echoed):"));
    for (const hit of scan.hits) console.error(`${hit.file}:${hit.line}:${hit.col} ${hit.key}`);
    process.exitCode = 1;
    return;
  }
  const { html } = renderReport(index, { root, outDir, redact, scan });
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${issue ?? "all"}.html`);
  writeFileSync(out, html);
  console.log(t(`报告已生成：${out}`, `Report generated: ${out}`));
}
