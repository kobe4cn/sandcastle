// PR 验收会话（ADR 0017、#705）的注入内容拼装与报告路径：控制进程以宿主机身份读好 PR 正文、关联的议题和评论，
// 这里的纯函数把读到的拼成一段 Markdown，经 {{ACCEPT_CONTEXT}} 注入 prompts/accept.md——会话没有平台 token，
// 自己不读。评论到这之前已由调用方按可信作者过滤（ADR 0006）；读不到的小节写「读取失败」而不是省略——省略
// 会让验收以为「没有」并照常给结论。#708 起这里还有一次验收的编排（runAcceptOnce）：临时合并、密钥扫描（#717，
// 读不出 diff 直接抛、不出结论）、门槛（#658）、起会话、写报告、记结论、把结论发到 PR（#722：打回发 review、
// 通过去标签、留给人评论原因，正文经 acceptPublishBody 转义截断；#733：发布正文首行带机器标识、@mention 中和，
// 带标识的评论不再回流进验收上下文）的顺序抽成可注入的流程，main.ts 只做接线（沙箱和 forge 的细节不进这，测试用假依赖盖住各分支）。
// 结论的解析、门槛并进与密钥扫描（acceptVerdict / withGate / withSecretScan）在 src/re-review.ts：判合并的逻辑要待在受保护文件里。
// 会话结论还要过浏览器验收判定（#752，withBrowser）：PR 碰到页面而产物不全或环境起不来就留给人，判定逻辑在 src/browser-gate.ts。
// 注入的是给 agent 看的提示词内容（不发到平台），小节文案和 prompts/ 一样只用中文；终端日志就地中英成对（t()）。
// The injected content and report path for the PR-acceptance session (ADR 0017, #705): the control process, as the
// host identity, reads the PR body, the related tickets and the comments; these pure functions assemble what was read
// into one Markdown block injected via {{ACCEPT_CONTEXT}} into prompts/accept.md — the session has no platform token
// and reads nothing itself. Comments arrive already filtered to trusted authors by the caller (ADR 0006); unreadable
// sections say "read failed" rather than being omitted — an omission would make the acceptance look like "there is
// none" and hand down a verdict anyway. Since #708 the flow of one acceptance also lives here (runAcceptOnce): the
// order of the temp merge, the secret scan (#717, an unreadable diff throws with no verdict), the gate (#658), the session, the report, the verdict and publishing it to the PR (#722: a send-back posts a review, a pass drops the label, a human verdict comments why; the body escaped and truncated by acceptPublishBody; #733: the published body heads with a machine mark and neutralized mentions, and marked comments never flow back into the acceptance context) is an injectable flow, with main.ts only wiring
// it (sandbox and forge details stay out; tests cover the branches with fake deps). Verdict parsing, the gate merge and the
// secret scan (acceptVerdict / withGate / withSecretScan) live in src/re-review.ts: merge decisions must stay in protected files. The session's verdict also goes through the browser-check verdict (#752, withBrowser): pages touched with incomplete artifacts or a broken environment leaves the PR to a human; the verdict logic lives in src/browser-gate.ts. What this injects is prompt
// content for the agent (never posted), so the section wording is Chinese-only, like prompts/; terminal logs are
// inline Chinese/English pairs (t()).

import { basename } from "node:path";
import { originalShotName } from "./browser-copy.ts";
import { fenced, quoted } from "./review-context.ts";
import { pageFiles, withBrowser, type AcceptBrowser } from "./browser-gate.ts";
import type { Messages } from "./i18n.ts";
import { acceptVerdict, dependencyChanges, scanDiffSecrets, withAudit, withDependencyChanges, withGate, withSecretScan } from "./re-review.ts";
import type { Secret } from "./report-scan.ts";
import type { PrAcceptCandidate, PrAcceptVerdict } from "./pr-accept.ts";
import type { TempMergeInput, TempMergeResult } from "./accept-merge.ts";
import { t } from "./term.ts";
import { asStage } from "./sandbox/deadline.ts";

/**
 * audit 的兜底时长上限（秒，#719）：runPolicy.timeouts.stageS 没配时用它，保证 audit 永远有上限。取 600 秒：
 * audit 通常只是一次 registry 请求、几秒到几十秒，大 lockfile 加慢网络也远在 10 分钟内；超过它基本是 registry 不通或
 * PR 改了 .npmrc 把源指到不响应的地址，再等也等不出结果，而这段时间一直占着一个 running 空位。
 * The audit's fallback time limit (seconds, #719): used when runPolicy.timeouts.stageS is unset, so the audit
 * always has a limit. 600 seconds: an audit is usually one registry request taking seconds to tens of seconds, and
 * even a big lockfile on a slow network finishes well within 10 minutes; past that the registry is almost certainly
 * unreachable or the PR's .npmrc points at an address that never answers, waiting longer yields nothing, and the
 * whole time it holds a running slot.
 */
export const AUDIT_FALLBACK_TIMEOUT_S = 600;

/**
 * 在验收沙箱里跑一次 audit 命令（#719），得到 `{ exitCode, output }`：exec 由调用方注入（接线传 sandbox.exec），
 * 整次当成一个阶段经 asStage 限时，上限 stageS、没配时 AUDIT_FALLBACK_TIMEOUT_S。超时（RunTimeout）和 exec 本身
 * 抛错都记成退出码 -1、output 为错误消息——未通过（fail-closed），由 withAudit 并进 humanMerge。超时后底下的命令
 * 不会被取消，调用方关沙箱时随容器一起停掉。
 * Run the audit command once in the acceptance sandbox (#719), yielding `{ exitCode, output }`: exec is injected by
 * the caller (the wiring passes sandbox.exec), and the whole run is one stage time-limited via asStage, capped at
 * stageS or AUDIT_FALLBACK_TIMEOUT_S when that's unset. A timeout (RunTimeout) and an exec that itself throws are
 * both recorded as exit code -1 with the error message as output — a failure (fail-closed) that withAudit merges
 * into humanMerge. A timed-out command isn't cancelled; it stops with the container when the caller closes the sandbox.
 */
export async function runAudit(
  exec: (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>,
  command: string,
  stage: string,
  stageS: number | undefined,
): Promise<{ exitCode: number; output: string }> {
  try {
    const r = await asStage(stage, stageS ?? AUDIT_FALLBACK_TIMEOUT_S, undefined, () => exec(command));
    return { exitCode: r.exitCode, output: `${r.stdout}${r.stderr}` };
  } catch (e) {
    return { exitCode: -1, output: e instanceof Error ? e.message : String(e) };
  }
}

/** acceptContext 的输入：读到的原文（评论已按可信作者过滤；带 ACCEPT_PUBLISH_MARK 的机器验收报告评论由 acceptContext 再排除）；读不到的地方由调用方标记。 / acceptContext's input: what was read (comments already filtered to trusted authors; machine acceptance-report comments carrying ACCEPT_PUBLISH_MARK are additionally excluded by acceptContext itself); the caller marks what couldn't be read. */
export type AcceptContextInput = {
  /** PR 正文；读失败时 undefined（渲染成「读取失败」）。 / The PR body; undefined when the read failed (rendered as "read failed"). */
  prBody: string | undefined;
  /** 正文里关联的议题（标题 + 正文）；failed 为 true 或缺正文表示那个议题读不到。 / Tickets related by the body (title + body); failed true or a missing body means that ticket couldn't be read. */
  issues: { id: string; title?: string; body?: string; failed?: boolean }[];
  /** 已按可信作者过滤的评论，原样逐条列出；正文以 ACCEPT_PUBLISH_MARK 开头的会在 acceptContext 里丢掉（#733）。 / Comments already filtered to trusted authors, listed verbatim; a body starting with ACCEPT_PUBLISH_MARK is dropped inside acceptContext (#733). */
  comments: { author: string; body: string }[];
};

/**
 * 把 PR 正文、关联的议题和评论拼成注入用的一段 Markdown（给 prompts/accept.md 的 {{ACCEPT_CONTEXT}}）。
 * 某项读不到时写「读取失败」，不省略；没有关联议题时明确写「按 PR 正文和从 diff 推出的声称核对，推出部分要
 * 标明」（ADR 0017 的验收依据回退）。正文进围栏代码块、评论进引用块：不可信的文本撞不出提示词的结构。
 * 正文以 ACCEPT_PUBLISH_MARK 开头的评论丢掉、不看作者（#733）：那是 acceptPublishBody 发布出去的验收报告，
 * 以宿主机 / agent 身份留在 PR 上，可信作者过滤挡不住它（作者就是可信的），再注入就是一条间接提示注入通道。
 * Assembles the PR body, related tickets and comments into one Markdown block (for {{ACCEPT_CONTEXT}} in
 * prompts/accept.md). An unreadable item says "read failed", never omitted; with no related tickets it says
 * explicitly to check the PR body plus claims derived from the diff, marking the derived ones (ADR 0017's fallback
 * acceptance basis). Bodies go into fenced blocks and comments into quote blocks: untrusted text can't break the
 * prompt's structure. A comment whose body starts with ACCEPT_PUBLISH_MARK is dropped regardless of author (#733):
 * that's an acceptance report published by acceptPublishBody, sitting on the PR under the host / agent identity —
 * the trusted-author filter can't stop it (the author is trusted), and re-injecting it would be an indirect
 * prompt-injection channel.
 */
export function acceptContext(input: AcceptContextInput): string {
  const parts: string[] = [];
  parts.push("### PR 正文\n");
  parts.push(input.prBody === undefined ? "读取失败" : fenced(input.prBody), "");

  parts.push("### 关联的议题\n");
  if (!input.issues.length) parts.push("无。按 PR 正文和从 diff 推出的声称核对：PR 正文没写、从改动本身推出来的声称，每条都要标明「从 diff 推出」。", "");
  for (const issue of input.issues) {
    if (issue.failed || issue.body === undefined) parts.push(`#### #${issue.id}\n`, "读取失败", "");
    else parts.push(`#### #${issue.id}${issue.title === undefined ? "" : `：${issue.title}`}\n`, fenced(issue.body), "");
  }

  parts.push("### 评论\n");
  const comments = input.comments
    .filter((c) => !c.body.trimStart().startsWith(ACCEPT_PUBLISH_MARK))
    .map((c) => `- **${c.author}**：\n${quoted(c.body)}`);
  parts.push(comments.length ? comments.join("\n") : "无", "");

  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** 验收报告的目录（root 下的相对路径；pruneLogDir 只清第一层 *.log，子目录不会被误删）。 / The acceptance-report directory (relative to root; pruneLogDir only removes first-level *.log and never touches subdirectories). */
export const ACCEPT_REPORT_DIR = ".sandcastle/logs/pr-accept";

/** 文件名里只留这些字符：PR 号和 sha 来自平台，仍按不可信处理，挡住路径分隔符和控制字符。 / Only these characters survive in file names: the PR id and sha come from the platform and are still treated as untrusted, keeping out path separators and control characters. */
const fileSafe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

/**
 * 验收报告的落盘路径：`.sandcastle/logs/pr-accept/<id>-<sha 前 8 位>.md`。结论绑定 head SHA（ADR 0017），文件名
 * 带 sha 前缀，同一 PR 每次验收各存一份。
 * The on-disk path for an acceptance report: `.sandcastle/logs/pr-accept/<id>-<first 8 of sha>.md`. Verdicts bind to
 * the head SHA (ADR 0017); the file name carries the sha prefix so each acceptance of one PR gets its own file.
 */
export function acceptReportPath(id: string, sha: string): string {
  return `${ACCEPT_REPORT_DIR}/${fileSafe(id)}-${fileSafe(sha.slice(0, 8))}.md`;
}

/** 发到 PR 的正文里报告部分的上限：平台 review / 评论上限约 65536 字，截断留出余量。 / The cap on the report part of a body posted to the PR: the platform's review / comment limit is ~65536 chars; truncation keeps headroom. */
export const ACCEPT_PUBLISH_MAX = 60000;

/**
 * 验收发布评论首行的固定机器标识（#733）：acceptPublishBody 把它拼在正文最前面（转义之后拼，报告自己写不出这个
 * 标识），acceptContext 收集评论时看到正文以它开头就丢掉（不看作者）——发布的报告以宿主机 / agent 身份留在 PR 上，
 * 同一 PR 下一个 SHA 验收时若再当可信评论注入，就成了一条间接提示注入通道（正文是看过不可信 PR 代码的 agent 写的）。
 * 不能以 `sandcastle:pr-accept@`、`claim`、`release`、`reviewed@` 等开头：PR_ACCEPT_MARK_PREFIX 的解析、CLAIM_RE
 * 和 delivery 标记的首行匹配会误认（PR_ACCEPT_OVER_LIMIT_MARK / REMEDY 前缀同理，都不以 pr-accept 系列开头）。
 * The fixed machine mark on the first line of an acceptance publish comment (#733): acceptPublishBody prepends it
 * (after escaping, so the report itself can't forge it), and acceptContext drops any comment whose body starts with
 * it (author irrelevant) — the published report sits on the PR under the host / agent identity, and re-injecting it
 * as a trusted comment at the next SHA's acceptance would be an indirect prompt-injection channel (the body was
 * written by an agent that had seen untrusted PR code). It must not start with `sandcastle:pr-accept@`, `claim`,
 * `release`, `reviewed@` and the like: PR_ACCEPT_MARK_PREFIX's parsing, CLAIM_RE and the delivery marker's
 * first-line match would misrecognize it (same reasoning as PR_ACCEPT_OVER_LIMIT_MARK / the remedy prefix, neither
 * of which starts with the pr-accept family).
 */
export const ACCEPT_PUBLISH_MARK = "<!-- sandcastle:accept-report -->";

/**
 * `@` 后面紧跟名字字符（字母、数字、下划线、连字符）时插一个零宽空格（#733，#952 抽成共用函数）：中和
 * @mention，宿主机身份发出的文本不再真的通知到人。acceptPublishBody 的报告和 acceptShotsBody 的截图 alt
 * 共用这一条规则。
 * Inserts a zero-width space after an `@` immediately followed by a name character (letters, digits, underscore,
 * hyphen; #733, extracted into this shared helper by #952): the mention is neutralized so text posted under the
 * host identity no longer actually pings anyone. Shared by acceptPublishBody's report and acceptShotsBody's shot alt.
 */
function neutralizeMentions(s: string): string {
  return s.replace(/@(?=[A-Za-z0-9_-])/g, "@\u200b");
}

/**
 * 把验收报告转成发到 PR 的正文（#722，纯函数）：`<!--` 全部换成 `&lt;!--`（照 review-decided.ts 的
 * decidedComment——报告来自看过不可信 PR 代码的 agent，正文里夹一个认领 / 已验标记就会被当成宿主机写的，
 * CLAIM_RE 不锚定行首；agent 身份发的 review 也转义，省得以后改过滤口径时出洞），`@` 后面跟名字字符的插一个
 * 零宽空格（#733：报告里的 @mention 不再真的通知被提到的人），超过 ACCEPT_PUBLISH_MAX 字截断并写明「已截断」
 * （转义、中和都在截断之前，保证总长有上界），首行拼上 ACCEPT_PUBLISH_MARK（#733：验收上下文按它排除本函数的
 * 产物，报告自己写不出标识），末尾附一行本地报告路径。lead（留给人时的前缀句）排在标识之后、报告之前——不进
 * 报告本体，首行就仍是标识，过滤不会漏。报告路径同样转义：函数不假设调用方一定传 acceptReportPath 的白名单产物。
 * Turns the acceptance report into the body posted to the PR (#722, pure): every `<!--` becomes `&lt;!--` (after
 * review-decided.ts's decidedComment — the report comes from an agent that has seen untrusted PR code, and a
 * smuggled claim / accepted marker would count as host-written, CLAIM_RE not being line-anchored; the agent-identity
 * review is escaped too, so a later change to the filtering never opens a hole), an `@` followed by a name character
 * gains a zero-width space (#733: mentions in the report no longer actually ping anyone), anything over
 * ACCEPT_PUBLISH_MAX chars is truncated with an explicit "truncated" note (escaping and neutralization both precede
 * the truncation, so the total length stays bounded), ACCEPT_PUBLISH_MARK heads the first line (#733: the acceptance
 * context excludes this function's product by it; the report can't forge the mark), and the local report path closes
 * the body on its own line. The lead (the prefix sentence when left for a human) sits between the mark and the
 * report — outside the report body, so the first line stays the mark and the filtering never misses. The path is
 * escaped as well: the function doesn't assume its caller always passes acceptReportPath's whitelisted product.
 */
export function acceptPublishBody(report: string, reportPath: string, lead?: string): string {
  const escaped = neutralizeMentions(report.replaceAll("<!--", "&lt;!--"));
  const kept = escaped.length > ACCEPT_PUBLISH_MAX
    ? `${escaped.slice(0, ACCEPT_PUBLISH_MAX)}\n\n${t("（验收报告超长，已截断）", "(acceptance report over the length limit, truncated)")}`
    : escaped;
  const opened = lead === undefined ? ACCEPT_PUBLISH_MARK : `${ACCEPT_PUBLISH_MARK}\n${lead}`;
  return `${opened}\n\n${kept}\n\n${t(`本地报告：${reportPath.replaceAll("<!--", "&lt;!--")}`, `Local report: ${reportPath.replaceAll("<!--", "&lt;!--")}`)}`;
}

/**
 * 打回的截图评论正文（#754，纯函数）：Request changes review 用 agent 身份发、带不了附件，验收打回的截图由
 * 宿主机身份另发一条评论，正文由这里生成——首行是 ACCEPT_PUBLISH_MARK（理由同 acceptPublishBody：带标识的评论
 * 被 acceptContext 排除，不回流进验收上下文；标记解析只认 pr-accept 系列前缀，不会误认），其后一句说明，每张
 * 截图一行 `![basename](path)`（与 src/pr-body.ts 的 browserSection 同写法）。basename 和路径都先剥控制字符
 * （截图文件名是看过 PR 代码的会话起的，换行会把一行图片拆成多行、给正文夹进私货排版）再照 acceptPublishBody
 * 转义 `<!--`（转义放在剥离之后，免得剥出新的 `<!--`）——否则夹带一个 `<!-- sandcastle:claim … -->` 就能在
 * 宿主机评论里伪造认领（CLAIM_RE 不锚定行首，PR 评论会被认领扫描）。alt 在这两步之后走共用的 neutralizeMentions
 * 中和 `@`（#952：文件名带 `@名字` 时宿主机评论会真的通知到人），再把 `\`、`[`、`]` 转义成 `\\`、`\[`、`\]`，
 * 免得文件名把 markdown 图片语法截断——先转 `\`，顺序反了文件名里已有的 `\]` 会重新露出裸 `]`。路径除剥控制
 * 字符和转义 `<!--` 外逐字保留：平台的附件改写按正文里出现的路径匹配，改写不上的截图就是死链。逐字保留如今是
 * 安全的（#953）：截图在 copyBrowserDir 落盘时文件名已规范化（`@ ( ) [ ]`、反引号、空白换成 `_`，同批重名加
 * `-2` 递增），真从产物目录来的路径里没有可通知的 `@`，也没有截断语法的括号；alt 的 basename 优先取
 * originalShotName 查出的原名（查不到再退回路径末段，兜住调用方手拼的路径），照旧走中和与转义。
 * The screenshot comment's body on a send-back (#754, pure): a Request changes review posts as the agent and can't
 * carry attachments, so the send-back's screenshots go out as a separate comment under the host identity, its body
 * assembled here — the first line is ACCEPT_PUBLISH_MARK (same reason as acceptPublishBody: acceptContext excludes
 * comments headed by the mark so they never flow back into the acceptance context; the marker parsers only match the
 * pr-accept family's prefixes and can't misread it), one sentence of explanation next, then one `![basename](path)`
 * per shot (written like the browserSection in src/pr-body.ts). Both the basename and the path first lose control
 * characters (shot filenames are named by a session that has seen the PR's code; a newline would split one image
 * line into several and smuggle extra lines into the body) and then escape `<!--` like acceptPublishBody (the
 * escape follows the strip so stripping can't surface a fresh `<!--`) — otherwise a smuggled
 * `<!-- sandcastle:claim … -->` would forge a claim inside a host comment (CLAIM_RE isn't line-anchored, and PR
 * comments are scanned for claims). After those two steps the alt goes through the shared neutralizeMentions to
 * neutralize `@` (#952: a filename carrying `@name` would have the host comment actually ping that person), then
 * escapes `\`, `[`, `]` into `\\`, `\[`, `\]` so a filename can't cut the markdown image syntax short — `\` first,
 * since the other order would let an existing `\]` in the filename surface a bare `]` again. Apart from stripping
 * control characters and escaping `<!--`, the path stays verbatim: the platform's attachment rewriting matches on
 * the path as it appears in the body, and an unmatched shot is a dead link. Verbatim is safe now (#953): shot file
 * names are normalized when copyBrowserDir lands them (`@ ( ) [ ]`, the backtick and whitespace become `_`, with
 * `-2`, `-3` appended on same-batch collisions), so a real artifact path carries no pinging `@` and nothing that
 * cuts the syntax short; the alt's basename prefers the original name from originalShotName (falling back to the
 * path's last segment for caller-assembled paths) and still goes through the neutralization and escaping.
 */
export function acceptShotsBody(shots: string[]): string {
  // 先剥控制字符、再转义 `<!--`：顺序反了会把剥出来的碎片拼成新标记。 / Strip control characters first, then
  // escape `<!--`: the other order could let stripped fragments assemble into a fresh marker.
  const shotText = (s: string) => s.replace(/[\0-\x1f\x7f]/g, "").replaceAll("<!--", "&lt;!--");
  // alt 再中和 `@`、转义方括号（先 `\`），路径不做这两步（附件改写按正文路径匹配）。 / The alt is then
  // mention-neutralized and bracket-escaped (`\` first); the path gets neither (rewriting matches the body path).
  const alt = (name: string) =>
    neutralizeMentions(shotText(name))
      .replaceAll("\\", "\\\\")
      .replaceAll("[", "\\[")
      .replaceAll("]", "\\]");
  // alt 优先显示复制前的原名（originalShotName 查不到再退回路径末段），路径是规范化后的落盘名。
  // The alt prefers the pre-copy original name (falling back to the path's last segment when originalShotName
  // misses); the path is the normalized on-disk name.
  const images = shots.map((p) => `![${alt(originalShotName(p) ?? basename(p))}](${shotText(p)})`);
  return [
    ACCEPT_PUBLISH_MARK,
    t(
      "PR 验收打回的截图（Request changes review 带不了附件，由宿主机身份另发）。",
      "Screenshots of the PR acceptance send-back (a Request changes review can't carry attachments, so the host identity posts them separately).",
    ),
    "",
    ...images,
  ].join("\n");
}

/**
 * review 正文末尾指向截图评论的那句提示（#754，纯函数）：只在截图评论发成功时追加，避免指向一条不存在的评论；
 * 固定文案走 t()，不引入新的未脱敏输入（requestChangesAs 不在 redactingForge 里是已有问题，本议题不扩大范围）。
 * The hint sentence appended to the review body pointing at the screenshot comment (#754, pure): appended only when
 * the screenshot comment posted, so it never points at a comment that doesn't exist; fixed copy through t(), which
 * introduces no new unredacted input (requestChangesAs not being wrapped by redactingForge is a pre-existing issue
 * this ticket doesn't widen).
 */
export function acceptShotsHint(): string {
  return t("截图见宿主机身份另发的截图评论。", "The screenshots are in the separate screenshot comment posted as the host identity.");
}

/**
 * 挑下一个要验收的候选（#708，纯函数）：返回第一个既不被 skip（`id@headSha` 精确键：进行中、已验标记发不
 * 上去、会话失败、连 3 轮拿不到 base（#716））也不被 triedCombos（`id@headSha@baseSha` 组合键：本次运行里冲突 / base 已解析后 stale 过的
 * 组合）挡住的候选，全被挡住或没有候选时 undefined。组合键按候选**当前的** base 精确比对：baseShaOf(c) 给出
 * 现在的 base 提交（main 里只读本地跟踪 ref、不 fetch，读不到为空串），`${id}@${headSha}@${baseShaOf(c)}` 在
 * triedCombos 里才挡——base 或 head 变了组合键不同、自然重试（review #708：不能按前缀挡，否则 base 前进了
 * 也不重试）。三层挡板合起来防两件事：排在前面的候选一直冲突 / 失败 / 拿不到 base 会饿死后面的，以及同一组合每轮重跑
 * （冲突结论反复追加、失败会话反复花钱）。已验过的 SHA 在候选筛选（shas）里就挡掉了。
 * Picks the next candidate to accept (#708, pure): the first blocked by neither skip (exact `id@headSha` keys:
 * in-flight, marker-unpostable, session-failed, stale-streak-capped (#716)) nor triedCombos (`id@headSha@baseSha` combo keys: combinations
 * that conflicted / went stale after the base resolved this run), or undefined when all are blocked or none
 * remain. Combo keys are compared exactly against the candidate's **current** base: baseShaOf(c) gives the base
 * commit now (main reads only the local tracking ref, no fetch, empty when unreadable), and only
 * `${id}@${headSha}@${baseShaOf(c)}` being in triedCombos blocks — a changed base or head gives a different key
 * and retries naturally (review #708: no prefix matching, or a moved base would never retry). The three layers
 * together prevent two things: a front candidate stuck in conflicts / failures / baseless passes starving the ones behind, and the
 * same combination re-running every pass (conflict verdicts piling up, failed sessions burning money).
 * Already-accepted SHAs are blocked by candidate selection (shas).
 */
export function nextAcceptCandidate(
  candidates: readonly PrAcceptCandidate[],
  skip: ReadonlySet<string>,
  triedCombos: ReadonlySet<string> = new Set(),
  baseShaOf: (c: PrAcceptCandidate) => string = () => "",
): PrAcceptCandidate | undefined {
  return candidates.find((c) => {
    if (skip.has(`${c.id}@${c.headSha}`)) return false;
    return triedCombos.size === 0 || !triedCombos.has(`${c.id}@${c.headSha}@${baseShaOf(c)}`);
  });
}

/**
 * 一次验收结果对应的组合挡板键（#708）：conflict、以及 base 已解析后才失败的 stale 给
 * `id@headSha@baseSha`；baseSha 为空串的 stale（fetch 失败、远端 head 对不上）和 done / record-failed 给
 * undefined、不进 triedCombos。理由：空串 base 的 stale 是「这次没看清」——fetch 失败是临时的，下一轮该再试
 * （议题代拍板第 3 条：stale 什么都不记、下一轮再试）；head 对不上则下一轮候选列表带的是新 head、自然是新候选。
 * 记进去反而会因为空串组合和当前 base 永远对不上（或本地 ref 也读不到时恰好对上）变成不可预期的挡板。
 * 一直空串 stale 也不无限重试：同一 `id@headSha` 连续 STALE_SKIP_AFTER 轮后由 staleStreak 挡下（#716，防饿死）。
 * The combo blocking key for one acceptance outcome (#708): a conflict, and a stale that failed after the base
 * resolved, give `id@headSha@baseSha`; a stale with an empty baseSha (fetch failed, remote head mismatched) and
 * done / record-failed give undefined and stay out of triedCombos. Why: an empty-base stale means "couldn't see
 * this time" — a fetch failure is transient and should retry next pass (the ticket's decision 3: a stale
 * records nothing and retries next pass); a head mismatch brings a new head in next pass's candidate list, a new
 * candidate anyway. Recording it would make an unpredictable block, matching the current base never (or
 * exactly when the local ref is unreadable too). An ever-empty stale doesn't retry forever either: after
 * STALE_SKIP_AFTER consecutive rounds on one `id@headSha`, staleStreak blocks it (#716, against starvation).
 */
export function triedComboKey(c: PrAcceptCandidate, outcome: RunAcceptOutcome): string | undefined {
  if (outcome.kind !== "conflict" && outcome.kind !== "stale") return undefined;
  if (outcome.baseSha === "") return undefined;
  return `${c.id}@${c.headSha}@${outcome.baseSha}`;
}

/**
 * runAcceptOnce 的结果：stale / conflict / done 各走各的分支；stale 和 conflict 带上 tempMerge 解析到的
 * baseSha（没解析到为空串），main 经 triedComboKey 用 `id@headSha@baseSha` 做本次运行的挡板键——同一组合只
 * 记一次结论、base 或 head 变了才重试；空串 baseSha 的 stale 不进组合挡板、下一轮再试，连满 STALE_SKIP_AFTER 轮后由 staleStreak 跳过本次运行（#716）。record-failed 表示已验标记发不上去，main 把这个 SHA 记进失败集合。
 * runAcceptOnce's outcome: stale / conflict / done each its own branch; stale and conflict carry the baseSha
 * tempMerge resolved (empty when none), with which main keys this run's blocking set as `id@headSha@baseSha` via
 * triedComboKey — one recorded verdict per combination, retried only when the base or head changed; a stale with
 * an empty baseSha stays out of the combo set and retries next pass, skipped for the rest of the run by staleStreak
 * after STALE_SKIP_AFTER consecutive rounds (#716). record-failed means the
 * accepted marker couldn't be posted, and main adds the SHA to the failed set.
 */
export type RunAcceptOutcome = { kind: "done" } | { kind: "stale"; baseSha: string } | { kind: "conflict"; baseSha: string } | { kind: "record-failed" };

/**
 * 空串 baseSha 的 stale 连到第几轮就跳过该候选（#716）：一直拿不到 base 的候选每轮只多一次 git fetch、不花
 * 会话钱，但会一直排在候选最前、饿死后面的 PR；连满这几轮后本次运行不再选它。
 * How many consecutive empty-baseSha stales before the candidate is skipped (#716): a candidate that never gets its
 * base only costs one extra git fetch per pass, no session money, but it would sit at the front of the candidate
 * list forever and starve the PRs behind; after this many rounds in a row it is no longer picked this run.
 */
export const STALE_SKIP_AFTER = 3;

/**
 * 记一次验收结果对「一直拿不到 base」连击的影响（#716，纯函数）：键 id@headSha，只有 fetch 失败 / head 对不上
 * 的 stale（baseSha 空串）连击 +1，其余结果（done、conflict、base 已解析的 stale、record-failed）都打断连击、
 * 删掉键——「连续」就是同一键中间没有其他结果。head 变了键就变、新键从 0 数起，旧键不必删。返回本次是否达到
 * STALE_SKIP_AFTER：达到时调用方把键加进 skip 集合、本次运行跳过该候选并打一行日志。计数只在一次运行内，
 * 不落盘（ADR 0009：挡板集合是进程内存）。
 * Records one outcome's effect on the "never got a base" streak (#716, pure): keyed by id@headSha, only a stale
 * with an empty baseSha (fetch failed / head mismatched) extends the streak by 1; every other outcome (done,
 * conflict, a stale after the base resolved, record-failed) breaks it and deletes the key — "consecutive" means no
 * other outcome in between for the same key. A changed head means a new key counting from 0; old keys need no
 * cleanup. Returns whether STALE_SKIP_AFTER was reached: the caller then adds the key to its skip set, skipping
 * the candidate for the rest of this run, and logs one line. The count lives within one run only, never persisted
 * (ADR 0009: the blocking sets are process memory).
 */
export function staleStreak(counts: Map<string, number>, c: PrAcceptCandidate, outcome: RunAcceptOutcome): boolean {
  const key = `${c.id}@${c.headSha}`;
  if (outcome.kind === "stale" && outcome.baseSha === "") {
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return n >= STALE_SKIP_AFTER;
  }
  counts.delete(key);
  return false;
}

/**
 * PR 认领的退避表（#739）：键是 PR 号（认领绑的是 PR，不是某个 SHA——head 变了占着认领的还是那张 PR 的），
 * fails 是连续失败次数（认领成功即清零），until 是退避截止轮次（含）。只在进程内存、不落盘（ADR 0009）。
 * The backoff table for PR claims (#739): keyed by PR number (a claim binds to the PR, not a SHA — a changed head
 * still finds the same PR held), fails being the consecutive failures (a successful claim resets it to zero) and
 * until the inclusive last pass of the backoff. Process memory only, never persisted (ADR 0009).
 */
export type ClaimBackoffState = Map<string, { fails: number; until: number }>;

/**
 * 连续认领失败到第几次开始退避（#739）：别的进程长期占着某个 PR 的验收认领时，本进程每轮 claim 都失败，
 * 不退避就会每轮刷一对认领 / 释放评论；连着失败这么多次后进入退避。
 * How many claim failures in a row before the backoff starts (#739): when another process holds a PR's acceptance
 * claim long-term, this process's claim fails every pass and would post a claim / release comment pair each time
 * without a backoff; this many consecutive failures starts one.
 */
export const CLAIM_BACKOFF_AFTER = 2;

/**
 * 退避持续多少轮（#739，从开始退避那轮的下一轮起）：这几轮内不再尝试该 PR 的认领，过后照常再试——
 * 占着认领的进程可能已经结束、TTL 也可能已过。
 * How many passes the backoff lasts (#739, counting from the pass after it starts): no claim attempt on the PR for
 * this many passes, then business as usual — the holding process may have ended, and the TTL may have passed.
 */
export const CLAIM_BACKOFF_PASSES = 5;

/**
 * 记一次认领结果（#739，纯函数）：成功删键清零；失败 fails+1，达到 CLAIM_BACKOFF_AFTER 时把 until 设成
 * pass + CLAIM_BACKOFF_PASSES（claimBackedOff 含端点：本轮之后恰好 CLAIM_BACKOFF_PASSES 轮不再尝试）。
 * 退避过期后的下一次失败（fails 已在阈值上）一次就再进退避——占着认领的还在占。轮次由调用方维护
 * （主循环的 pass 在调度里拿不到）。
 * Records one claim outcome (#739, pure): a success deletes the key (reset to zero); a failure increments fails, and
 * reaching CLAIM_BACKOFF_AFTER sets until to pass + CLAIM_BACKOFF_PASSES (claimBackedOff includes the endpoint:
 * exactly CLAIM_BACKOFF_PASSES passes after this one make no attempt). A failure after an expired backoff (fails
 * already at or past the threshold) re-enters backoff at once — the holder is still holding. The pass number is the
 * caller's to maintain (the main loop's pass is unreachable from scheduling).
 */
export function recordClaim(state: ClaimBackoffState, id: string, pass: number, ok: boolean): void {
  if (ok) {
    state.delete(id);
    return;
  }
  const prev = state.get(id) ?? { fails: 0, until: 0 };
  const fails = prev.fails + 1;
  state.set(id, { fails, until: fails >= CLAIM_BACKOFF_AFTER ? pass + CLAIM_BACKOFF_PASSES : prev.until });
}

/**
 * 该 PR 在这一轮是否处于认领退避期（#739，纯函数）：pass 不晚于记录的 until 轮（含）就在退避中。
 * Whether the PR is inside its claim backoff at this pass (#739, pure): in backoff while pass is at or before the
 * recorded until (inclusive).
 */
export function claimBackedOff(state: ClaimBackoffState, id: string, pass: number): boolean {
  const s = state.get(id);
  return s !== undefined && pass <= s.until;
}

/**
 * 挑下一个认领得手的候选（#739，纯函数）：循环拿 nextAcceptCandidate 的第一个没被挡住的候选去认领
 * （tryClaim 返回 false——别的进程占着、读不了评论——都算失败），失败的按 id@headSha 加进**本轮**的局部
 * skip 后接着挑下一个，全失败或没有候选返回 undefined。局部 skip 只活在这一次调用里：跨轮要不要跳过由
 * 调用方按轮数的退避（recordClaim / claimBackedOff）决定，不挡住下一轮。两层挡板（skip / triedCombos）
 * 挡住的候选不试认领——它们本来就不该被挑中。
 * Picks the next candidate whose claim succeeds (#739, pure): loop over the first unblocked candidate from
 * nextAcceptCandidate and claim it (tryClaim returning false — held by another process, comments unreadable — all
 * count as failures), adding each failure's id@headSha to a **this-pass-only** local skip before moving to the next,
 * returning undefined when all fail or none remain. The local skip lives inside this one call: whether to skip
 * across passes is the caller's per-pass backoff (recordClaim / claimBackedOff), never blocking the next pass.
 * Candidates blocked by the two layers (skip / triedCombos) get no claim attempt — they were never pickable.
 */
export function pickClaimedCandidate(
  candidates: readonly PrAcceptCandidate[],
  skip: ReadonlySet<string>,
  triedCombos: ReadonlySet<string>,
  baseShaOf: (c: PrAcceptCandidate) => string,
  tryClaim: (c: PrAcceptCandidate) => boolean,
): PrAcceptCandidate | undefined {
  const blocked = new Set(skip);
  for (;;) {
    const next = nextAcceptCandidate(candidates, blocked, triedCombos, baseShaOf);
    if (next === undefined) return undefined;
    if (tryClaim(next)) return next;
    blocked.add(`${next.id}@${next.headSha}`);
  }
}

/** runAcceptOnce 的注入依赖：main 里的接线把沙箱、forge 读写和落盘都换成闭包，测试换假依赖。 / runAcceptOnce's injected deps: the wiring in main turns sandbox, forge reads and persistence into closures; tests swap in fakes. */
export type RunAcceptDeps = {
  /** 本地临时合并（remote 由接线注入，这里只组 PR 自己的字段）。 / The local temp merge (remote is injected by the wiring; only the PR's own fields are assembled here). */
  tempMerge: (input: Omit<TempMergeInput, "remote">) => TempMergeResult;
  /** 删临时分支。 / Drops the temp branch. */
  dropTempMerge: (branch: string) => void;
  /**
   * 读临时合并提交相对第一父（base）的 `-U0` diff，供密钥扫描（#717）。读失败直接抛：不跑门槛、不出结论
   * （fail-closed）——读不出来的 diff 当成空 diff 放行等于没扫，这次交给 acceptOne 记失败事件。
   * Reads the temp merge commit's `-U0` diff against its first parent (the base) for the secret scan (#717). A read
   * failure throws straight out: no gate, no verdict (fail-closed) — passing an unreadable diff off as an empty one
   * would mean no scan at all; this round goes to acceptOne's failure event instead.
   */
  readDiff: (clean: { branch: string; sha: string }) => string;
  /**
   * 已知凭据原值（.env 有值的键、Claude 键、通知 webhook，照 report.ts 的口径）：密钥扫描的已知值一层，
   * 固定格式一层在 scanDiffSecrets 里。值只进扫描，不进任何输出。
   * The known credential values (the valued .env keys, the Claude keys, the notify webhook, report.ts's convention):
   * the known-value layer of the secret scan; the fixed-format layer lives inside scanDiffSecrets. The values go
   * into the scan only, never into any output.
   */
  knownSecrets: () => Secret[];
  /**
   * 对临时合并结果跑完整门槛（#658），跑完丢弃：「只重跑失败用例一次」复用现有门槛约定——项目门槛脚本按
   * rerunMax 单独重跑失败文件一次，重跑通过打印 GATE_FLAKY、仍失败退出非 0，sandpipe 不另写重跑逻辑（ADR 0017）。
   * 跑的是 PR 合进 base 的代码，和会话一样不带平台 token（接线传 blankToken——容器 env 和配了
   * runPolicy.credentials 时的 stdin 注入清单两层都去掉 token 键，#720 验收意见 1）。环境类错误（连不上）会抛出，
   * 上抛到 acceptOne 记失败事件、这次不出结论——不让一次环境故障变成打回。
   * Runs the full gate on the temp merge (#658), discarded after: the "rerun the failing cases once" reuses the
   * gate's own convention — the project's gate script reruns the failing files once per rerunMax, printing
   * GATE_FLAKY on a passing rerun and exiting non-zero when still failing; sandpipe adds no rerun logic of its
   * own (ADR 0017). What runs is the PR merged into base, tokenless like the session (the wiring passes
   * blankToken — container env and, with runPolicy.credentials configured, the stdin-injected credential list
   * both drop the platform token, #720 acceptance review item 1). Environmental errors (nothing reachable)
   * throw and propagate to acceptOne for the failure event — no verdict this time — so one environmental hiccup
   * never becomes a send-back.
   */
  runGate: (clean: { branch: string; sha: string }) => Promise<{ stdout: string; exitCode: number }>;
  /**
   * 门槛输出带 GATE_FLAKY（重跑才过）时取重跑才过的文件清单（进门槛节）。验收来源**不开**偶发失败议题
   * （#720 验收意见 2）：门槛输出来自不可信的 PR 代码，伪造的 GATE_FLAKY 行不能让宿主机拿自己的 token
   * 新建议题，文件名只写进验收报告。仍在会话**前**调用：门槛一跑完就取，会话随后抛错也不丢。
   * With GATE_FLAKY in the gate output (passed on rerun): the rerun-passed files (for the gate section). The
   * acceptance source opens **no** flaky tickets (#720 acceptance review item 2): the gate output is untrusted PR
   * code, and a forged GATE_FLAKY line must not make the host open tickets with its own token — the file names go
   * into the acceptance report only. Still called **before** the session: extracted the moment the gate finishes,
   * surviving a session that throws next.
   */
  flakyFiles: (gateOutput: string) => string[];
  /**
   * PR 相对第一父（base）的改动文件清单，浏览器判定拿来对 browser.pagePaths（#752）。读失败直接抛：
   * runAcceptOnce 把这轮当成碰到了页面处理（fail-closed）——清单读不出来就当改了页面，不让浏览器判定漏挡。
   * The PR's changed files against its first parent (the base), matched against browser.pagePaths by the browser
   * verdict (#752). A read failure throws: runAcceptOnce then treats this round as page-touching (fail-closed) —
   * an unreadable file list counts as pages changed, so the browser verdict can't miss a block.
   */
  changedFiles: (clean: { branch: string; sha: string }) => string[];
  /** 项目的 browser.pagePaths：命中才算「改了页面」，没配就整个浏览器判定不参与。 / The project's browser.pagePaths: a hit is what makes a change "touch pages"; unset takes the browser verdict out entirely. */
  pagePaths: RegExp[];
  /** PROJECT.md 有没有「浏览器验收」一节：没配而 PR 碰了页面就留给人（#752）。 / Whether PROJECT.md has a Browser check section: pages touched without one leaves the PR to a human (#752). */
  hasBrowser: boolean;
  /** 验收报告的语言（浏览器验收节的结论句与条目用）。 / The acceptance report's language (used by the browser-check section's conclusion and entries). */
  m: Messages;
  /**
   * 在临时合并结果上起只读验收会话，返回会话 stdout 和可选的 audit 结果（#719）：配置了 `prAcceptance.audit`
   * 时接线在会话前、同一个验收沙箱里先跑一次 audit 命令，`exitCode` 是退出码（执行本身出错或超时记 -1，见 runAudit）、`output` 是
   * stdout + stderr；没配时 `audit` 为 undefined。`browser`（#752）是会话交回的浏览器验收产物，下一个议题接；本片
   * 的会话交不出，接线始终不传，withBrowser 按没做浏览器验收留给人。
   * Starts the read-only acceptance session on the temp merge; returns the session's stdout plus the optional audit
   * result (#719): when `prAcceptance.audit` is configured the wiring runs the audit command first, in the same
   * acceptance sandbox before the session, with `exitCode` the exit code (-1 for an execution error or a timeout, see runAudit) and `output`
   * the stdout + stderr; unset means `audit` is undefined. `browser` (#752) holds the browser-check artifacts the
   * session hands back, wired by the next ticket; this slice's sessions can't produce any — the wiring never passes
   * it, and withBrowser leaves page-touching PRs to a human as no check done.
   */
  runSession: (clean: { branch: string; sha: string }, acceptContext: string) => Promise<{ stdout: string; audit?: { exitCode: number; output: string }; browser?: AcceptBrowser }>;
  /** 以宿主机身份读注入内容（PR 正文、关联议题、可信作者评论）。 / Reads the injected content as the host identity (PR body, related tickets, trusted-author comments). */
  gatherContext: (c: PrAcceptCandidate) => AcceptContextInput;
  /** 把报告写进路径（先建目录是接线的事）。 / Writes the report to a path (mkdir first is the wiring's job). */
  writeReport: (path: string, text: string) => void;
  /**
   * 记结论；humanMerge（#718）是「需人合并」原因，clean 会话总是传（没依赖变化是空数组），conflict 不传。
   * Records the verdict; humanMerge (#718) holds the "needs a human merge" reasons — a clean session always passes it
   * (an empty array without dependency changes), a conflict never does.
   */
  recordVerdict: (id: string, sha: string, verdict: PrAcceptVerdict, report?: string, humanMerge?: string[]) => void;
  recordAccepted: (id: string, sha: string) => void;
  /**
   * 把结论发到 PR 上（#722）：revise 发 Request changes review 并打 `sandcastle:accept-failed`、merge 去掉这个
   * 标签、human 评论写明留给人和原因，正文用 acceptPublishBody 的产物（转义、@mention 中和、截断、首行机器
   * 标识、附本地报告路径；human 的前缀句走 lead 参数、不拼在正文前面——首行必须是标识，否则上下文过滤会漏，
   * #733）。shots（#754）是验收会话交回的浏览器截图（browser.check.shots；没碰到前端或没产出时是空数组），
   * 打回时接线以宿主机身份另发一条截图评论、review 正文末尾指向它（Request changes review 带不了附件），
   * merge / human 不发截图、传了也忽略。在 recordAccepted 成功之后调用：发布失败只警告、不改变返回值也不影响
   * 已验标记（接线里每个平台操作还各自包 attempt）。stale / conflict / record-failed 不调。
   * Publishes the verdict to the PR (#722): a revise posts a Request changes review and applies
   * `sandcastle:accept-failed`, a merge removes that label, a human comments why it's left for one, the body being
   * acceptPublishBody's product (escaped, mentions neutralized, truncated, headed by the machine mark, with the local
   * report path attached; the human prefix sentence goes through the lead parameter instead of being prepended —
   * the first line must be the mark or the context filtering would miss it, #733). shots (#754) are the browser
   * screenshots the session handed back (browser.check.shots; an empty array when pages weren't touched or nothing
   * was produced) — on a send-back the wiring posts them as a separate comment under the host identity and points the
   * review body at it (a Request changes review can't carry attachments); merge and human never post shots and ignore
   * them when passed. Called after recordAccepted succeeds: a publishing failure only warns — the return value and
   * the accepted marker stand (each platform call is additionally wrapped in attempt by the wiring). Never called for
   * stale / conflict / record-failed.
   */
  publish: (c: PrAcceptCandidate, verdict: "merge" | "revise" | "human", report: string, reportPath: string, shots: string[]) => Promise<void>;
  log?: (s: string) => void;
  warn?: (s: string) => void;
};

/**
 * 跑一次 PR 验收（#708 的流程，main 只接线）：先 tempMerge——stale 只打一行日志什么都不记（PR 又推了或
 * fetch 失败，新 SHA 下一轮自然成为候选）；conflict 打一行日志（列冲突文件）、记一条 conflict 结论，不起
 * 会话也不发已验标记（ADR 0017：冲突不占 MAX_ACCEPT 额度）；clean 先读临时合并提交相对第一父的 diff 算
 * 密钥扫描的命中（#717：已知凭据值加固定密钥格式，命中只写文件和行），读不出来直接抛、不出结论（fail-closed，
 * 绝不当空 diff 放行），再对临时合并结果跑完整门槛（#658）：退出 0
 * 且输出带 GATE_FLAKY 就先取重跑才过的文件（验收来源不开偶发失败议题，#720 验收意见 2），重跑后仍失败（非 0）
 * 把结论盖成 revise；会话照起——门槛失败时作者一次拿到门槛摘要和验收意见，会话 stdout 用 acceptVerdict
 * 解析后经 withGate 并进门槛结果、再经 withSecretScan 叠加密钥扫描（命中强制 revise，报告追加「门槛」和
 * 「密钥扫描」节，写报告和记结论都用遮过命中值的版本）；中间还过浏览器验收判定（#752，withBrowser，夹在门槛和
 * 密钥扫描之间）：PR 的改动命中 browser.pagePaths 才参与——项目没配「浏览器验收」、环境起不来或会话没交产物
 * 就留给人，RESULT ❌ / 截图过期 / 评审逐条 ❌ 打回，报告追加「浏览器验收」节；改动清单读不出来当碰到了页面
 * （fail-closed）；runSession 一并带回的 audit 结果（#719，配置了
 * `prAcceptance.audit` 时接线在验收沙箱里、会话前跑的漏洞审计）经 withAudit 套在最外层——未通过只在
 * humanMerge 加 "audit"、不改结论（base 上已有的漏洞也算进去，打回不公平，但不能自动合并），报告末尾追加
 * 「audit」节（未配置也写一节）。先写报告、再记结论、发已验标记，最后把结论发到
 * PR 上（#722：revise 发 Request changes review、打 `sandcastle:accept-failed`，merge 去掉这个标签，human 评论
 * 写明留给人和原因；接线的事，这里只注入 publish）——recordAccepted 抛错时警告并返回 "record-failed"，让 main 把这个
 * SHA 记进本次运行的失败集合（标记评论是次数的依据，发不出去就不能当验过；publish 失败只警告，结果仍是
 * done、已验标记不受影响）。stale / conflict 的结果带
 * baseSha 回去：main 经 triedComboKey 组 `id@headSha@baseSha` 挡板键，同一组合本次运行不再重跑、base 或
 * head 变了才重试（防饿死和无限重跑）；空串 baseSha 的 stale 不进组合挡板、下一轮再试，连满 STALE_SKIP_AFTER
 * 轮后由 staleStreak 跳过本次运行（#716）。
 * dropTempMerge 在 finally 里：会话抛错也清掉临时分支，错误照抛给调用方记失败事件。
 * Runs one PR acceptance (#708's flow; main only wires it): tempMerge first — stale only logs one line and records
 * nothing (the PR was pushed to or the fetch failed; the new SHA naturally becomes a candidate next pass); a
 * conflict logs one line (listing the files), records a conflict verdict, starts no session and posts no accepted
 * marker (ADR 0017: a conflict charges none of the MAX_ACCEPT cap); a clean merge first reads the temp merge
 * commit's diff against its first parent and computes the secret scan's hits (#717: known credential values plus
 * fixed secret formats, hits reported as file and line only) — an unreadable diff throws straight out with no
 * verdict (fail-closed, never passed off as an empty one) — then runs the full gate on the temp merge (#658):
 * exit 0 with GATE_FLAKY in the output extracts the rerun-passed files before the session (the
 * acceptance source opens no flaky tickets, #720 acceptance review item 2), and a rerun
 * that still fails (non-zero) overrides the verdict to revise. The session starts regardless — on a send-back the
 * author gets the gate summary and the acceptance notes at once — and its stdout, parsed by acceptVerdict, goes
 * through withGate to merge in the gate's result, then through withSecretScan to layer the secret scan on top (a
 * hit forces revise; the report gains a "gate" and a "secret scan" section, and both the written report and the
 * recorded verdict use the version with hit values redacted); in between goes the browser-check verdict (#752,
 * withBrowser, after the gate and before the secret scan): it joins in only when the PR's changes hit
 * browser.pagePaths — no configured Browser check, a broken environment or no artifacts handed back leaves the PR
 * to a human, a failing RESULT.md, stale screenshots or failing verdict rows send it back, and the report gains a
 * browser-check section; an unreadable change list counts as pages touched (fail-closed); the audit result runSession brings back too (#719,
 * the vulnerability audit the wiring runs in the acceptance sandbox before the session when `prAcceptance.audit`
 * is configured) goes through withAudit as the outermost layer — a failure only adds "audit" to humanMerge without
 * altering the verdict (vulnerabilities already on the base count too, so a send-back wouldn't be fair, but it must
 * not auto-merge), and the report's end gains an "audit" section (written even when unconfigured). Then the report is
 * written, the verdict recorded, the accepted marker posted, and lastly the verdict published to the
 * PR (#722: a revise posts a Request changes review and applies `sandcastle:accept-failed`, a merge removes that
 * label, a human comments why it's left for one; the wiring's job, only injected here as publish) — a throwing
 * recordAccepted warns and returns "record-failed" for main to add the SHA to this run's failed
 * set (the marker comment is the count's authority; unposted means not accepted; a publish failure only warns, the
 * outcome stays done and the accepted marker stands). The stale / conflict outcomes
 * carry baseSha back: main composes the `id@headSha@baseSha` blocking key with it via triedComboKey, and the same
 * combination never re-runs in this run, retrying only when the base or head changed (preventing starvation and
 * endless re-runs); a stale with an empty baseSha stays out of the combo set and retries next pass, skipped for
 * the rest of the run by staleStreak after STALE_SKIP_AFTER consecutive rounds (#716). dropTempMerge sits in the finally:
 * a throwing session still cleans the temp branch, with the error propagating to the caller for the failure event.
 */
export async function runAcceptOnce(deps: RunAcceptDeps, c: PrAcceptCandidate): Promise<RunAcceptOutcome> {
  const log = deps.log ?? console.log;
  const warn = deps.warn ?? console.warn;
  const merged = deps.tempMerge({ base: c.base, branch: c.branch, headSha: c.headSha, id: c.id });
  if (merged.kind === "stale") {
    log(t(`  PR 验收 #${c.id}：远端 head 不再是 ${c.headSha.slice(0, 7)}（fetch 失败或 PR 又推了），本轮不验`, `  PR acceptance #${c.id}: the remote head is no longer ${c.headSha.slice(0, 7)} (fetch failed or the PR was pushed to); not accepted this pass`));
    return { kind: "stale", baseSha: merged.baseSha };
  }
  if (merged.kind === "conflict") {
    log(t(`  PR 验收 #${c.id}：head ${c.headSha.slice(0, 7)} 合不进最新 ${c.base}（冲突：${merged.files.join("、")}），记为 conflict、不起会话`, `  PR acceptance #${c.id}: head ${c.headSha.slice(0, 7)} doesn't merge into the latest ${c.base} (conflicts: ${merged.files.join(", ")}); recorded as a conflict, no session`));
    deps.recordVerdict(c.id, c.headSha, "conflict");
    return { kind: "conflict", baseSha: merged.baseSha };
  }
  try {
    // 密钥扫描的 diff 先读、命中先算好（#717）：读不出来直接抛——不跑门槛、不出结论（fail-closed），finally
    // 照样删临时分支。门槛在会话前：先跑完门槛、取完重跑才过的文件，会话随后抛错也不丢这次出现（#658）。
    // The secret scan's diff is read and its hits computed first (#717): an unreadable diff throws straight out —
    // no gate, no verdict (fail-closed) — with the finally still dropping the temp branch. The gate precedes the
    // session: once the gate has run and the rerun-passed files are extracted, a session that throws next doesn't
    // lose the sighting (#658).
    const patch = deps.readDiff(merged);
    const known = deps.knownSecrets();
    const hits = scanDiffSecrets(patch, known);
    const gate = await deps.runGate(merged);
    const flaky = gate.exitCode === 0 && gate.stdout.includes("GATE_FLAKY") ? deps.flakyFiles(gate.stdout) : undefined;
    const { stdout, audit, browser } = await deps.runSession(merged, acceptContext(deps.gatherContext(c)));
    // 碰没碰到页面（#752）：没配 pagePaths 就当没碰，浏览器判定不参与；配了就对 PR 的改动文件试，
    // 清单读不出来当碰到了（fail-closed）——不碰页面的 PR 绝不能被浏览器判定误挡，读不出来又绝不能漏挡。
    // Whether pages were touched (#752): no pagePaths configured means untouched and the browser verdict stays
    // out; with pagePaths, tried against the PR's changed files, and an unreadable list counts as touched
    // (fail-closed) — a non-page PR must never be blocked by mistake, yet an unreadable list must never miss a block.
    let pages: boolean;
    if (deps.pagePaths.length === 0) {
      pages = false;
    } else {
      try {
        pages = pageFiles(deps.changedFiles(merged), deps.pagePaths).length > 0;
      } catch {
        pages = true;
      }
    }
    // 门槛失败时会话也照起了（打回时作者一次拿到门槛摘要和验收意见），这里只把结论盖掉、报告加上门槛节；
    // 密钥扫描叠在门槛之后，两者都只往严里改（#717）。
    // The session started even on a failed gate (on a send-back the author gets the gate summary and the acceptance
    // notes at once); this only overrides the verdict and appends the gate section to the report, with the secret
    // scan layered on top — both only ever stricter (#717).
    // 密钥扫描命中值和已知凭据值是同一份遮盖清单：依赖变化的 - 行和 audit 输出都没被密钥扫描扫过。
    // The secret-scan hit values and known credential values form one redaction list: a manifest's - lines and the
    // audit output were never secret-scanned.
    const secrets = [...hits.map((h) => h.value), ...known.map((s) => s.value)];
    // 依赖变化套在其外（#718）：withGate / withSecretScan 都新建对象、会丢 humanMerge。清单的 - 行没被密钥扫描扫过，
    // 所以遮盖同时用命中值和已知凭据值。依赖一节放在报告最前面，`acceptPublishBody` 超长截的是尾部，所以它不会被
    // 截掉（#736）。
    // Dependency changes wrap them (#718): withGate / withSecretScan build fresh objects that drop humanMerge. A
    // manifest's - lines were never secret-scanned, so redaction uses both the hit values and the known credential
    // values. The dependency section goes at the very front of the report; `acceptPublishBody` truncates the tail on
    // overflow, so the section always survives (#736).
    // audit 再套最外层（#719）：保住 withDependencyChanges 写好的 humanMerge（audit 未通过只往里加 "audit"、不改
    // verdict），报告末尾追加 audit 节。
    // The audit wraps outermost (#719): it keeps the humanMerge withDependencyChanges wrote (a failed audit only adds
    // "audit" to it, never altering the verdict), appending the audit section at the report's end.
    const final = withAudit(
      withDependencyChanges(
        withSecretScan(
          withBrowser(
            withGate(acceptVerdict(stdout), { exitCode: gate.exitCode, output: gate.stdout, flaky }),
            { pages, hasBrowser: deps.hasBrowser, browser },
            deps.m,
          ),
          hits,
        ),
        dependencyChanges(patch),
        secrets,
      ),
      audit,
      secrets,
    );
    const path = acceptReportPath(c.id, c.headSha);
    deps.writeReport(path, final.report);
    deps.recordVerdict(c.id, c.headSha, final.verdict, final.report, final.humanMerge);
    try {
      deps.recordAccepted(c.id, c.headSha);
    } catch (e) {
      warn(t(`  ⚠ PR 验收 #${c.id}：结论 ${final.verdict} 已记，但已验标记发不出去（${e instanceof Error ? e.message : String(e)}），本次运行不再验这个 SHA`, `  ⚠ PR acceptance #${c.id}: the verdict ${final.verdict} was recorded, but the accepted marker couldn't be posted (${e instanceof Error ? e.message : String(e)}); this SHA isn't accepted again in this run`));
      return { kind: "record-failed" };
    }
    // 结论发布在已验标记之后（#722）：发布失败只警告一行，结果仍是 done、已验标记不受影响——报告和结论都已
    // 落盘，PR 上少一条 review / 标签不该让这次验收白跑或重复跑。
    // Publishing the verdict comes after the accepted marker (#722): a failure only warns one line and the outcome
    // stays done with the accepted marker intact — the report and the verdict are already on disk, and a missing
    // review / label on the PR must not make this acceptance wasted or re-run.
    try {
      // 截图（#754）随结论一起交给接线：会话没交产物 / 没碰到前端时 browser.check 是 undefined，传空数组。
      // Shots (#754) go to the wiring with the verdict: an undefined browser.check (no artifacts / untouched pages)
      // passes an empty array.
      await deps.publish(c, final.verdict, final.report, path, browser?.check?.shots ?? []);
    } catch (e) {
      warn(t(`  ⚠ PR 验收 #${c.id}：结论 ${final.verdict} 发布到 PR 失败（${e instanceof Error ? e.message : String(e)}），已验标记和记录不受影响`, `  ⚠ PR acceptance #${c.id}: publishing the verdict ${final.verdict} to the PR failed (${e instanceof Error ? e.message : String(e)}); the accepted marker and the records stand`));
    }
    log(t(`  PR 验收 #${c.id}：结论 ${final.verdict}，报告在 ${path}`, `  PR acceptance #${c.id}: verdict ${final.verdict}, report at ${path}`));
    return { kind: "done" };
  } finally {
    deps.dropTempMerge(merged.branch);
  }
}

/**
 * 开关打开且验收会话在跑时占的并行空位数（#664，ADR 0017：与交付抢资源时 PR 验收优先）：开着且在跑占 1 个，
 * 其余（开着没跑、关着）都是 0——关掉 prAcceptance.enabled 时空位算法和原来完全一样。
 * The number of parallel slots the acceptance session takes when the switch is on and a session is running (#664,
 * ADR 0017: PR acceptance wins the race for resources over delivery): 1 when on and running, 0 otherwise (on but
 * idle, or off) — with prAcceptance.enabled off, the slot math stays exactly as it was.
 */
export function acceptSlotsTaken(enabled: boolean, running: boolean): number {
  return enabled && running ? 1 : 0;
}
