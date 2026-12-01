// 多人分票的范围（#370，ADR 0012）：每个人的 Sandcastle 只处理范围内的票。
// 写法：`assignee:@me`、`assignee:<login>`、`label:<name>`，逗号分隔的多项是「且」。
// 来源优先级：`sandpipe run --scope`（cli 转成进程环境变量）> 进程环境变量 SANDCASTLE_SCOPE > .sandcastle/.env 的 SANDCASTLE_SCOPE。
// Per-person scope (#370, ADR 0012): each person's Sandcastle only handles tickets inside its scope.
// Forms: `assignee:@me`, `assignee:<login>`, `label:<name>`; comma-separated entries are ANDed.
// Precedence: `sandpipe run --scope` (cli turns it into the process env var) > process env SANDCASTLE_SCOPE > SANDCASTLE_SCOPE in .sandcastle/.env.

import type { ForgeIssue } from "./forge.ts";
import { t } from "./term.ts";

export type ScopeTerm = { kind: "assignee"; login: string } | { kind: "label"; name: string };
export type Scope = { terms: ScopeTerm[]; text: string };

/**
 * 解析范围文本；空文本得 undefined（不限范围）。写错时抛出，说明哪一项不认识。
 * Parse scope text; empty text gives undefined (no scope). Throws on a bad entry, naming it.
 */
export function parseScope(text: string | undefined): Scope | undefined {
  const raw = (text ?? "").trim();
  if (raw === "") return undefined;
  const terms = raw.split(",").map((part) => part.trim()).filter(Boolean).map((part): ScopeTerm => {
    const m = /^(assignee|label):(.+)$/.exec(part);
    const value = m?.[2]?.trim();
    if (!m || !value) {
      throw new Error(
        t(
          `SANDCASTLE_SCOPE 里的「${part}」不认识，可写 assignee:@me、assignee:<login>、label:<名字>`,
          `SANDCASTLE_SCOPE: "${part}" is not recognised; use assignee:@me, assignee:<login> or label:<name>`,
        ),
      );
    }
    return m[1] === "assignee" ? { kind: "assignee", login: value } : { kind: "label", name: value };
  });
  if (terms.length === 0) return undefined;
  return { terms, text: raw };
}

/**
 * 把 `@me` 换成宿主机登录名（viewerLogin）。只有用到 @me 时才调用 viewer。
 * Replace `@me` with the host login (viewerLogin). viewer is only called when @me is used.
 */
export function resolveScope(scope: Scope, viewer: () => string): Scope {
  if (!scope.terms.some((term) => term.kind === "assignee" && term.login === "@me")) return scope;
  const me = viewer();
  return {
    text: scope.text,
    terms: scope.terms.map((term) => (term.kind === "assignee" && term.login === "@me" ? { kind: "assignee", login: me } : term)),
  };
}

/**
 * 票在不在范围内。没设范围时都算在内；`exempt` 里任一标签在票上时也算在内（main-broken、flaky 这类全仓库的票）。
 * 登录名比较不分大小写（GitHub / GitLab 的用户名都不分）。
 * Whether a ticket is in scope. Everything is when there is no scope; so is any ticket carrying an `exempt` label (repo-wide tickets like main-broken and flaky).
 * Logins compare case-insensitively (GitHub / GitLab usernames are).
 */
export function inScope(issue: Pick<ForgeIssue, "labels" | "assignees">, scope: Scope | undefined, exempt: readonly string[] = []): boolean {
  if (!scope) return true;
  if (issue.labels.some((label) => exempt.includes(label))) return true;
  const assignees = (issue.assignees ?? []).map((login) => login.toLowerCase());
  return scope.terms.every((term) =>
    term.kind === "assignee" ? assignees.includes(term.login.toLowerCase()) : issue.labels.includes(term.name),
  );
}

/**
 * 从命令行参数里取 `--scope X` / `--scope=X`；没有时 undefined。
 * Take `--scope X` / `--scope=X` from the command-line arguments; undefined when absent.
 */
export function scopeArg(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--scope") return args[i + 1] ?? "";
    if (arg.startsWith("--scope=")) return arg.slice("--scope=".length);
  }
  return undefined;
}

/**
 * 启动时要不要拒绝：配置要求必须有范围（scope.required）而没设。
 * Whether to refuse at startup: the config requires a scope (scope.required) and none is set.
 */
export function scopeMissing(scope: Scope | undefined, required: boolean): boolean {
  return required && scope === undefined;
}

/**
 * 拆出的子票要补上的东西（#370）：范围里的指派人和标签。父票在范围内，子票补齐后也在范围内，不会没人做。
 * What split children need added (#370): the scope's assignees and labels. The parent is in scope; once filled in, so are the children, and none is orphaned.
 */
export function scopeMarks(scope: Scope | undefined): { assignees: string[]; labels: string[] } {
  const terms = scope?.terms ?? [];
  return {
    assignees: terms.flatMap((term) => (term.kind === "assignee" ? [term.login] : [])),
    labels: terms.flatMap((term) => (term.kind === "label" ? [term.name] : [])),
  };
}
