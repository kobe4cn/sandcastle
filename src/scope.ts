// 多人分票的范围（#370 子票 1、ADR 0014）：每个控制进程只处理自己范围内的票。这张票只做 label:<名字>，
// assignee:<登录名> / assignee:@me 在下一张子票放开（#402）。范围来自本地、不提交的 .sandcastle/.env 或
// 命令行 --scope，不写进提交的 sandcastle.config.ts；没设范围时行为和单人使用完全一样。
// Per-person scope (sub-ticket 1 of #370, ADR 0014): each control process handles only the tickets inside its scope.
// This ticket does label:<name> only; assignee:<login> / assignee:@me open up in the follow-up (#402). The scope comes
// from the local, uncommitted .sandcastle/.env or the --scope flag, never from the committed sandcastle.config.ts;
// with no scope set, behavior is exactly single-user as before.
import type { ForgeIssue } from "./forge.ts";
import { t } from "./term.ts";

/** 解析后的范围：labels 是要同时带齐（「且」）的标签名，text 是去掉首尾空白的原文（日志用）。 / The parsed scope: labels are ANDed label names; text is the trimmed original (for logs). */
export type Scope = { labels: string[]; text: string };

/**
 * 解析范围文本。写法不合法时抛错并给出正确写法；`label:` 后面的全部内容都算标签名（`label:owner:alice`
 * 的标签是 `owner:alice`），所以只按第一个冒号切。逗号分隔的多项是「且」。`assignee:` 这张票先抛「暂不支持」。
 * Parse the scope text. A bad form throws naming the correct one; everything after the first `label:` colon is the
 * label name (`label:owner:alice` means the label `owner:alice`), so it splits on the first colon only.
 * Comma-separated entries are ANDed. `assignee:` throws "not supported yet" in this ticket.
 */
export function parseScope(raw: string): Scope {
  const labels = raw.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    if (part.startsWith("assignee:")) {
      throw new Error(
        t(
          `SANDCASTLE_SCOPE 里的「${part}」暂不支持（按指派人划分在下一张子票放开），现在只能写 label:<标签名>`,
          `SANDCASTLE_SCOPE "${part}" is not supported yet (assigning per assignee opens up in the follow-up ticket); for now only label:<name>`,
        ),
      );
    }
    const name = part.startsWith("label:") ? part.slice("label:".length).trim() : "";
    if (name === "") {
      throw new Error(
        t(
          `SANDCASTLE_SCOPE 里的「${part}」不认识，可写 label:<标签名>，多个用逗号分开表示「且」`,
          `SANDCASTLE_SCOPE "${part}" is not recognised; use label:<name>, comma-separating several to AND them`,
        ),
      );
    }
    return name;
  });
  if (labels.length === 0) {
    throw new Error(
      t(
        "SANDCASTLE_SCOPE 是空的；可写 label:<标签名>，多个用逗号分开表示「且」",
        "SANDCASTLE_SCOPE is empty; use label:<name>, comma-separating several to AND them",
      ),
    );
  }
  return { labels, text: raw.trim() };
}

/**
 * 解析设置的范围：空（没设、或只有空白）得 undefined（不限范围）。`me`（宿主机登录名）这张票用不上，
 * 留给下一张子票解析 `assignee:@me`，main.ts 到时只改这里的调用、不用再改签名。
 * Resolve the configured scope: empty (unset or whitespace) gives undefined (no scope). `me` (the host login) is
 * unused in this ticket, kept for the follow-up that resolves `assignee:@me`, so main.ts won't need a new signature then.
 */
export function resolveScope(raw: string | undefined, me: () => string): Scope | undefined {
  const text = (raw ?? "").trim();
  return text === "" ? undefined : parseScope(text);
}

/**
 * 票在不在范围内：没设范围时都在；设了时票上的标签要带齐范围里的每一个（「且」）。
 * Whether a ticket is in scope: everything is when no scope is set; otherwise the ticket carries every scope label (ANDed).
 */
export function inScope(scope: Scope | undefined, issue: Pick<ForgeIssue, "labels">): boolean {
  return scope === undefined || scope.labels.every((name) => issue.labels.includes(name));
}

/**
 * listIssues 的过滤（main.ts）：设了范围时只留范围内的票，两种豁免——带仓库级标签（main-broken、flaky）的票，
 * 和 include 里含这些标签的调用（专列这两类票时整次调用都不受范围限制）。
 * The listIssues filter (main.ts): with a scope set, only in-scope tickets stay, with two exemptions — tickets
 * carrying a repo-wide label (main-broken, flaky), and calls whose include lists one of those labels (a call set up
 * to list exactly those tickets isn't scope-limited at all).
 */
export function listedInScope(
  scope: Scope | undefined,
  issue: Pick<ForgeIssue, "labels">,
  include: readonly string[],
  repoWideLabels: readonly string[],
): boolean {
  if (scope === undefined) return true;
  if (include.some((label) => repoWideLabels.includes(label))) return true;
  if (issue.labels.some((label) => repoWideLabels.includes(label))) return true;
  return inScope(scope, issue);
}

/**
 * 从命令行参数里取 `--scope <值>` / `--scope=<值>`；没写时 undefined。cli.ts 取到后写进
 * process.env.SANDCASTLE_SCOPE 再加载 main.ts。明确写了 --scope 但值缺失（后面没参数、或紧跟另一个 `--` 开头的
 * 参数）、为空或只有空白时抛 parseScope("") 的错（给出正确写法）——不能当作没设，否则会回落到 .env 或干脆不限范围、
 * 把全仓库的票都扫走。
 * Take `--scope <value>` / `--scope=<value>` from the command-line arguments; undefined when absent.
 * cli.ts writes what it finds into process.env.SANDCASTLE_SCOPE before loading main.ts. An explicit --scope whose
 * value is missing (nothing follows, or another `--` argument follows), empty or whitespace throws parseScope("")'s
 * error (naming the correct form) — treating it as unset would fall back to .env or to no scope at all, sweeping up every ticket.
 */
export function scopeArg(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | undefined;
    if (arg === "--scope") {
      const next = args[i + 1];
      value = next === undefined || next.startsWith("--") ? "" : next;
    } else if (arg.startsWith("--scope=")) value = arg.slice("--scope=".length);
    else continue;
    if (value.trim() === "") parseScope("");
    return value;
  }
  return undefined;
}

/**
 * 两个来源合并成范围原文：进程环境变量 SANDCASTLE_SCOPE 在前（--scope 由 cli.ts 写进去，shell 里 export 的也是它），
 * .sandcastle/.env 的值在后——两处都设了以命令行为准。空白当没设。
 * Merge the two sources into the raw scope text: the process env SANDCASTLE_SCOPE first (--scope is written there by
 * cli.ts; a shell export lands there too), then .sandcastle/.env — when both are set the command line wins. Whitespace counts as unset.
 */
export function rawScope(processValue: string | undefined, envFileValue: string | undefined): string | undefined {
  const a = (processValue ?? "").trim();
  if (a !== "") return a;
  const b = (envFileValue ?? "").trim();
  return b !== "" ? b : undefined;
}

/**
 * 拒绝启动的判定（scope.required）：共享配置要求必须设范围而没设时返回提示（写明两种设置方法），否则
 * undefined。范围设了但写错不归这里管——解析时抛错。
 * The refuse-to-start decision (scope.required): when the shared config requires a scope and none is set, returns
 * the message (naming both ways to set one); otherwise undefined. A set-but-malformed scope isn't handled here — parsing throws.
 */
export function checkScope(raw: string | undefined, required: boolean): string | undefined {
  return required && resolveScope(raw, () => "") === undefined ? scopeMissing() : undefined;
}

/**
 * 启动日志的第一行：写明这次只处理哪些票（范围标签之外还要带 Sandcastle 标签，列票本来就按它筛）。
 * The startup log's first line: which tickets this run handles (besides the scope labels, the Sandcastle label too —
 * listing already filters on it).
 */
export function scopeLine(scope: Scope): string {
  const list = scope.labels.join(t("、", ", "));
  return t(
    `本次只处理：带 ${list} 标签且带 Sandcastle 标签的票`,
    `This run handles only tickets with both the ${list} and Sandcastle labels`,
  );
}

/**
 * scope.required 打开而没设范围时的提示：写明两种设置方法（.sandcastle/.env 的 SANDCASTLE_SCOPE、
 * 运行时的 --scope，命令行优先）。
 * The message when scope.required is on but no scope is set: naming both ways to set one (SANDCASTLE_SCOPE in
 * .sandcastle/.env, or --scope at run time; the command line wins).
 */
export function scopeMissing(): string {
  return t(
    "配置里 scope.required 打开了，但这次没设范围。两种设置方法（任选其一，命令行优先）：\n" +
      "- 在 .sandcastle/.env 里加一行（本地、不提交，每人一份）：SANDCASTLE_SCOPE=label:<标签名>\n" +
      "- 或运行时临时指定：sandpipe run --scope label:<标签名>",
    "scope.required is on in the config, but no scope is set. Two ways to set one (either works; the command line wins):\n" +
      "- add a line to .sandcastle/.env (local, uncommitted, one per person): SANDCASTLE_SCOPE=label:<name>\n" +
      "- or pass it per run: sandpipe run --scope label:<name>",
  );
}
