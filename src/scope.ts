// 多人分议题的范围（#370、ADR 0014）：每个控制进程只处理自己范围内的议题。写法两种：label:<标签名>（逗号分隔
// 多项是「且」）和 assignee:<登录名>（推荐 assignee:@me，指本机 gh / glab 登录的账号，宿主机身份、ADR 0010）。
// assignee: 的范围也接没指派任何人的议题，已指派给别人的不碰——没指派的议题谁先认领谁做（#456，认领防重见 ADR 0014）。
// 范围来自本地、不提交的 .sandcastle/.env 或命令行 --scope，不写进提交的 sandcastle.config.ts；没设范围时
// 行为和单人使用完全一样。
// Per-person scope (#370, ADR 0014): each control process handles only the tickets inside its scope. Two forms:
// label:<name> (comma-separate several to AND them) and assignee:<login> (assignee:@me — this machine's gh / glab
// login, the host identity, ADR 0010 — recommended). The assignee: scope also takes tickets assigned to nobody, while
// tickets assigned to someone else are left alone — an unassigned ticket goes to whoever claims it first (#456; claims
// dedupe concurrent starters, ADR 0014). The scope comes from the local, uncommitted .sandcastle/.env or
// the --scope flag, never from the committed sandcastle.config.ts; with no scope set, behavior is exactly single-user as before.
import type { ForgeIssue } from "./forge.ts";
import { t } from "./term.ts";

/**
 * 解析后的范围：labels 是要同时带齐（「且」）的标签名，assignee 是要指派给的登录名（议题没指派人也算在范围内，
 * #456；`@me` 在 resolveScope 里换成真实 login；没写时缺省），text 是去掉首尾空白的原文（日志用）。
 * The parsed scope: labels are ANDed label names; assignee is the login a ticket must be assigned to (unassigned
 * tickets count as in scope too, #456; `@me` is swapped for the real login in resolveScope; absent when unset);
 * text is the trimmed original (for logs).
 */
export type Scope = { labels: string[]; assignee?: string; text: string };

/**
 * 解析范围文本。写法不合法时抛错并给出正确写法；`label:` 后面的全部内容都算标签名（`label:owner:alice`
 * 的标签是 `owner:alice`），所以只按第一个冒号切。逗号分隔的多项是「且」，`assignee:` 和 `label:` 混写也是
 * 「且」；`assignee:` 的值是登录名，`@me` 原样保留（resolveScope 里换成本机登录账号），写了两个及以上时报错
 * ——一人跑一台控制进程，范围通常只有一个指派人（#402 代拍板）。
 * Parse the scope text. A bad form throws naming the correct one; everything after the first `label:` colon is the
 * label name (`label:owner:alice` means the label `owner:alice`), so it splits on the first colon only.
 * Comma-separated entries are ANDed, and so is mixing `assignee:` with `label:`; the `assignee:` value is a login,
 * `@me` stays literal (resolveScope swaps it for this machine's login), and two or more of them throw — one person
 * runs one control process, so a scope has a single assignee (decided in #402).
 */
export function parseScope(raw: string): Scope {
  const labels: string[] = [];
  let assignee: string | undefined;
  let assigneeCount = 0;
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    if (part.startsWith("assignee:")) {
      const login = part.slice("assignee:".length).trim();
      if (login === "") {
        throw new Error(
          t(
            `SANDCASTLE_SCOPE 里的「${part}」没写登录名；可写 assignee:<登录名> 或 assignee:@me（本机登录账号）`,
            `SANDCASTLE_SCOPE "${part}" has no login; write assignee:<login> or assignee:@me (this machine's login)`,
          ),
        );
      }
      assigneeCount++;
      if (assigneeCount > 1) {
        throw new Error(
          t(
            "SANDCASTLE_SCOPE 里 assignee: 只能写一个：一人跑一台控制进程，只认一个指派人；要和标签取「且」就另写 label:<标签名>",
            "SANDCASTLE_SCOPE can carry a single assignee: entry — one person runs one control process, one assignee; AND a separate label:<name> to combine with labels",
          ),
        );
      }
      assignee = login;
      continue;
    }
    const name = part.startsWith("label:") ? part.slice("label:".length).trim() : "";
    if (name === "") {
      throw new Error(
        t(
          `SANDCASTLE_SCOPE 里的「${part}」不认识，可写 label:<标签名> 或 assignee:<登录名>（assignee:@me 是本机登录账号），多个用逗号分开表示「且」`,
          `SANDCASTLE_SCOPE "${part}" is not recognised; use label:<name> or assignee:<login> (assignee:@me is this machine's login), comma-separating several to AND them`,
        ),
      );
    }
    labels.push(name);
  }
  if (labels.length === 0 && assignee === undefined) {
    throw new Error(
      t(
        "SANDCASTLE_SCOPE 是空的；可写 label:<标签名> 或 assignee:<登录名>（推荐 assignee:@me，本机登录账号），多个用逗号分开表示「且」",
        "SANDCASTLE_SCOPE is empty; use label:<name> or assignee:<login> (assignee:@me, this machine's login, recommended), comma-separating several to AND them",
      ),
    );
  }
  return { labels, assignee, text: raw.trim() };
}

/**
 * 解析设置的范围：空（没设、或只有空白）得 undefined（不限范围）。写了 `assignee:@me` 时调一次 `me()`，把
 * `@me` 换成真实登录名（宿主机身份，ADR 0010）；`me()` 返回空串不抛错也不换——checkScope 用空 `me` 探测
 * required，登录失败由 viewerLogin 自己抛。
 * Resolve the configured scope: empty (unset or whitespace) gives undefined (no scope). With `assignee:@me` written,
 * calls `me()` once to swap `@me` for the real login (the host identity, ADR 0010); an empty `me()` return neither
 * throws nor swaps — checkScope probes required with an empty `me`, and a failed login throws inside viewerLogin itself.
 */
export function resolveScope(raw: string | undefined, me: () => string): Scope | undefined {
  const text = (raw ?? "").trim();
  if (text === "") return undefined;
  const scope = parseScope(text);
  if (scope.assignee === "@me") {
    const login = me();
    if (login !== "") return { ...scope, assignee: login };
  }
  return scope;
}

/**
 * 议题在不在范围内：没设范围时都在；设了时议题上的标签要带齐范围里的每一个（「且」）、指派人里要有范围里的那
 * 一个、或议题没指派任何人（两边登录名都转小写再比；只指派给别人的议题不在范围内，#456）。「带 Sandcastle 标签」
 * 不归这里管：列议题本来就按它筛。
 * Whether a ticket is in scope: everything is when no scope is set; otherwise the ticket carries every scope label
 * (ANDed) and either lists the scope's login among its assignees or is assigned to nobody (logins compare lower-cased
 * on both sides; a ticket assigned only to someone else stays out of scope, #456). The "Sandcastle label" part isn't
 * checked here — listing already filters on it.
 */
export function inScope(scope: Scope | undefined, issue: Pick<ForgeIssue, "labels" | "assignees">): boolean {
  if (scope === undefined) return true;
  const labelsOk = scope.labels.every((name) => issue.labels.includes(name));
  const assignees = issue.assignees ?? [];
  const assignee = scope.assignee;
  // assignee: 也接没指派任何人的议题（#456）：缺字段（GitLab null / GitHub 没带）和空数组都算没指派，
  // 谁先认领谁做（认领防重，ADR 0014）；已指派给别人的不碰。
  // The assignee: scope also takes tickets assigned to nobody (#456): a missing field (GitLab's null / GitHub
  // returning none) and an empty array both count as unassigned, and whoever claims first does the ticket (claims
  // dedupe concurrent starters, ADR 0014); tickets assigned to someone else are left alone.
  const assigneeOk =
    assignee === undefined || assignees.length === 0 || assignees.some((login) => login.toLowerCase() === assignee.toLowerCase());
  return labelsOk && assigneeOk;
}

/**
 * listIssues 的过滤（main.ts）：设了范围时只留范围内的议题（标签带齐且指派人对或没指派人，见 inScope），两种
 * 豁免——带仓库级标签（main-broken、flaky）的议题，和 include 里含这些标签的调用（专列这两类议题时整次调用都
 * 不受范围限制）。
 * The listIssues filter (main.ts): with a scope set, only in-scope tickets stay (labels all carried and the assignee
 * matched or none assigned, see inScope), with two exemptions — tickets carrying a repo-wide label (main-broken,
 * flaky), and calls whose include lists one of those labels (a call set up to list exactly those tickets isn't
 * scope-limited at all).
 */
export function listedInScope(
  scope: Scope | undefined,
  issue: Pick<ForgeIssue, "labels" | "assignees">,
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
 * 把全仓库的议题都扫走。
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
 * 启动日志的第一行：写明这次只处理哪些议题。指派人和标签混写时两段都写出来（都是「且」）；指派段写「指派给
 * X 或没指派人」（#456）；范围标签、指派人之外还要带 Sandcastle 标签，列议题本来就按它筛。
 * The startup log's first line: which tickets this run handles. With both an assignee and labels written, both parts
 * show (ANDed); the assignee part reads "assigned to X or unassigned" (#456); besides the scope labels and the
 * assignee, the Sandcastle label too — listing already filters on it.
 */
export function scopeLine(scope: Scope): string {
  const list = scope.labels.join(t("、", ", "));
  if (scope.labels.length === 0 && scope.assignee !== undefined) {
    return t(
      `本次只处理：指派给 ${scope.assignee} 或没指派人、且带 Sandcastle 标签的议题`,
      `This run handles only tickets assigned to ${scope.assignee} or unassigned that carry the Sandcastle label`,
    );
  }
  if (scope.labels.length > 0 && scope.assignee !== undefined) {
    return t(
      `本次只处理：带 ${list} 标签、指派给 ${scope.assignee} 或没指派人，且带 Sandcastle 标签的议题`,
      `This run handles only tickets with the ${list} label, assigned to ${scope.assignee} or unassigned, and carrying the Sandcastle label`,
    );
  }
  return t(
    `本次只处理：带 ${list} 标签且带 Sandcastle 标签的议题`,
    `This run handles only tickets with both the ${list} and Sandcastle labels`,
  );
}

/**
 * scope.required 打开而没设范围时的提示：写明两种设置方法（.sandcastle/.env 的 SANDCASTLE_SCOPE、
 * 运行时的 --scope，命令行优先），示例用推荐的 assignee:@me（label:<标签名> 也保留）。
 * The message when scope.required is on but no scope is set: naming both ways to set one (SANDCASTLE_SCOPE in
 * .sandcastle/.env, or --scope at run time; the command line wins), with the recommended assignee:@me as the example
 * (label:<name> kept too).
 */
export function scopeMissing(): string {
  return t(
    "配置里 scope.required 打开了，但这次没设范围。两种设置方法（任选其一，命令行优先）：\n" +
      "- 在 .sandcastle/.env 里加一行（本地、不提交，每人一份）：SANDCASTLE_SCOPE=assignee:@me（推荐；也可写 label:<标签名>）\n" +
      "- 或运行时临时指定：sandpipe run --scope assignee:@me",
    "scope.required is on in the config, but no scope is set. Two ways to set one (either works; the command line wins):\n" +
      "- add a line to .sandcastle/.env (local, uncommitted, one per person): SANDCASTLE_SCOPE=assignee:@me (recommended; label:<name> works too)\n" +
      "- or pass it per run: sandpipe run --scope assignee:@me",
  );
}
