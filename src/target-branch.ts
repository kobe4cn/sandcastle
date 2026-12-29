// 议题的目标分支解析（#582、ADR 0016，epic #581）：一个议题做完后合进哪个分支。优先级从高到低——议题上的
// `branch:<分支名>` 标签、配置 branches 规则（按 assignee 或 label 匹配，按数组顺序第一条命中生效）、
// 最后回落 baseBranch。本模块只回答「目标分支是什么」，不改执行行为；接线（建分支、按目标分支合并）在后续子议题。
// 只做纯函数：不调 git（resolveProject 是同步函数、测试里也没有 git），分支名合法性用 isValidBranchName 纯 JS 实现。
// The target branch of a ticket (#582, ADR 0016, epic #581): which branch a finished ticket merges into. Priority from
// high to low — the ticket's `branch:<name>` label, the configured branches rules (matching on assignee or label, first
// hit in array order wins), then the baseBranch fallback. This module only answers "what is the target branch"; the
// wiring (creating branches, merging onto the target) lives in later tickets. Pure functions only: no git calls
// (resolveProject is synchronous and tests have no git either) — branch-name legality is a pure-JS isValidBranchName.
import type { ForgeIssue } from "./forge.ts";
import { t } from "./term.ts";

/**
 * 一条目标分支规则（#582、ADR 0016）：assignee 与 label 都写时两者都要满足（「且」，照 scope 的语义，
 * ADR 0014；要「或」就拆成两条规则），branch 是命中的议题要合进的分支。配置校验（resolveBranches）拦下
 * 既没写 assignee 也没写 label、branch 不合法或等于 baseBranch 的规则。
 * One target-branch rule (#582, ADR 0016): when both assignee and label are written, both must match (AND, following
 * the scope semantics, ADR 0014; write two rules for OR); branch is where a matching ticket merges. Config validation
 * (resolveBranches) rejects a rule with neither assignee nor label, an illegal branch, or a branch equal to baseBranch.
 */
export type BranchRule = { assignee?: string; label?: string; branch: string };

/**
 * 分支名是否合法：先过白名单（#1235），再套 `git check-ref-format --branch` 的规则（纯 JS 实现，不调 git）。
 * 白名单只放行 `[A-Za-z0-9._/-]`：分支名来自任何人都能打的 `branch:` 标签和配置，会被拼进宿主机 / 沙箱的
 * shell 命令（rebase、diff、merge-tree），shell 元字符（`; $ ( ) | & \` ' " < >` 空格等）与非 ASCII（中文等）
 * 一律拒绝——check-ref-format 本身拦不住它们。白名单之外再套 check-ref-format 的规则：空串、以 `-` 开头、
 * 等于 `@` 或 `HEAD`、含 `..` / `@{`、以 `.` 结尾、任一段（按 `/` 切）是空串（即以 `/` 开头或结尾、含 `//`）、
 * 以 `.` 开头或以 `.lock` 结尾都不合法。
 * Whether a branch name is legal: a whitelist first (#1235), then the rules of `git check-ref-format --branch`
 * (pure JS, no git). The whitelist allows only `[A-Za-z0-9._/-]`: a branch name comes from the `branch:` label
 * anyone can set and from config, and gets concatenated into host / sandbox shell commands (rebase, diff,
 * merge-tree), so shell metacharacters (`; $ ( ) | & \` ' " < >`, spaces and the like) and non-ASCII (Chinese
 * among it) are refused outright — check-ref-format alone doesn't stop them. On top of the whitelist the
 * check-ref-format rules apply: the empty string, a leading `-`, exactly `@` or `HEAD`, any of `..` / `@{`, a
 * trailing `.`, any segment (split on `/`) that is empty (a leading or trailing `/`, or `//`), a segment starting
 * with `.` or ending with `.lock` are all illegal.
 */
export function isValidBranchName(name: string): boolean {
  // 白名单先行（#1235）：不认识的字符一律拒绝，宁可挡住冷门的合法分支名，也不把 shell 元字符放给命令行。
  // Whitelist first (#1235): refuse every unrecognized character — blocking an exotic-but-legal branch name is
  // preferable to handing a shell metacharacter to the command line.
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return false;
  if (name === "" || name.startsWith("-") || name === "@" || name === "HEAD") return false;
  if (/(?:\.\.|@\{)/.test(name)) return false;
  if (/[\s\u0000-\u001f\u007f~^:?*[\\]/.test(name)) return false;
  if (name.endsWith(".")) return false;
  return name
    .split("/")
    .every((segment) => segment !== "" && !segment.startsWith(".") && !segment.endsWith(".lock"));
}

/**
 * 解析一个议题的目标分支（#582、ADR 0016）：先看 `branch:<分支名>` 标签——只按第一个冒号切（`branch:` 后面的
 * 整个都是值，照 parseScope 的语义），议题上有多个 `branch:` 标签就抛错、不猜，标签里的分支名不合法也抛错；
 * 值等于 baseBranch 时直接返回（显式写「合到 main」不是错误）。再按规则顺序匹配，第一条命中的生效：规则
 * 同时写了 assignee 和 label 时两者都要满足，assignee 比对不分大小写（照 inScope）。都没有时回落 baseBranch。
 * Resolve a ticket's target branch (#582, ADR 0016): the `branch:<name>` label first — split on the first colon only
 * (everything after `branch:` is the value, parseScope's semantics); several `branch:` labels on one ticket throw
 * instead of guessing, and an illegal branch name in the label throws too; a value equal to baseBranch returns as-is
 * (an explicit "merge to main" isn't an error). Then the rules in order, first hit wins: a rule with both assignee and
 * label requires both, assignees comparing case-insensitively (like inScope). Otherwise the baseBranch fallback.
 */
export function resolveTargetBranch(
  issue: Pick<ForgeIssue, "labels" | "assignees">,
  rules: readonly BranchRule[],
  baseBranch: string,
): string {
  const tagged = issue.labels.filter((label) => label.startsWith("branch:")).map((label) => label.slice("branch:".length).trim());
  if (tagged.length > 1) {
    throw new Error(
      t(
        `议题上有多个 branch: 标签（${tagged.join("、")}），目标分支没法确定；只留一个`,
        `the ticket carries several branch: labels (${tagged.join(", ")}); the target branch is undecided — keep exactly one`,
      ),
    );
  }
  if (tagged.length === 1) {
    const name = tagged[0];
    if (!isValidBranchName(name)) {
      throw new Error(
        t(
          `branch: 标签里的「${name}」不是合法的分支名（只允许 A-Z a-z 0-9 . _ / -，并符合 git check-ref-format 的规则）`,
          `"${name}" in a branch: label is not a legal branch name (only A-Z a-z 0-9 . _ / - are allowed, plus the git check-ref-format rules)`,
        ),
      );
    }
    return name;
  }
  const assignees = issue.assignees ?? [];
  for (const rule of rules) {
    const assigneeOk = rule.assignee === undefined || assignees.some((login) => login.toLowerCase() === rule.assignee!.toLowerCase());
    const labelOk = rule.label === undefined || issue.labels.includes(rule.label);
    if (assigneeOk && labelOk) return rule.branch;
  }
  return baseBranch;
}

/**
 * 合并守卫（#594、ADR 0016）：PR 的 base 分支与议题解析出的目标分支一致才放行（返回 undefined），
 * 不一致或读不到（undefined）都返回拒绝原因——fail-closed：人把 PR 的 base 改去了别的分支、或平台读不出
 * base 时交给人合并，自动合并绝不把议题合进没解析过的分支。
 * The merge guard (#594, ADR 0016): only a PR base equal to the ticket's resolved target branch passes (undefined
 * returned); a mismatch or an unreadable base (undefined) returns the refusal reason instead — fail-closed: a PR a
 * human retargeted, or a base the platform can't read, goes to a human, and auto-merge never lands a ticket onto a
 * branch that was never resolved.
 */
export function mergeBlock(prBase: string | undefined, target: string): string | undefined {
  if (prBase === target) return undefined;
  if (prBase === undefined) {
    return t(
      `读不到 PR 的 base 分支（目标分支应是「${target}」），拒绝自动合并`,
      `the PR's base branch is unreadable (the target branch should be "${target}"); auto-merge refused`,
    );
  }
  return t(
    `PR 的 base 分支「${prBase}」和目标分支「${target}」不一致，拒绝自动合并`,
    `the PR's base branch "${prBase}" disagrees with the target branch "${target}"; auto-merge refused`,
  );
}

/**
 * main-broken 议题坏的是哪个分支（#602、ADR 0016）：只认议题上的 `branch:` 标签（不套 branches 规则——否则
 * base 的 main-broken 议题可能被 assignee / label 规则错配到集成分支，变成不挡）；没有标签就是 baseBranch
 * 坏了、挡所有目标；标签解析出错（多个 branch: 标签、名字不合法）返回 undefined，按挡所有处理（fail-closed）。
 * Which branch a main-broken ticket breaks (#602, ADR 0016): the ticket's `branch:` label only (no branches rules —
 * a base main-broken ticket could otherwise be misrouted onto an integration branch by an assignee / label rule into
 * not holding); no label means the baseBranch is broken and every target is held; a resolution error (several
 * branch: labels, an illegal name) returns undefined, treated as holding all (fail-closed).
 */
export function mainBrokenTarget(issue: Pick<ForgeIssue, "labels">, base: string): string | undefined {
  try {
    return resolveTargetBranch(issue, [], base);
  } catch {
    return undefined;
  }
}

/**
 * 开着的 main-broken 议题里真正挡住这个目标分支的（#602、ADR 0016）：目标是 base（base 坏了会同步进集成分支，
 * 不放宽）或正好等于 target 的留下，解析到别的集成分支的不挡这个议题；解析出错（undefined）也留下——
 * fail-closed。合并前检查（mergeDeps 的 mainBrokenHold）与 waiting-main 恢复（resumeWaitingMain）共用。
 * Which of the open main-broken tickets actually hold this target branch (#602, ADR 0016): those targeting the base
 * (a broken base syncs into the integration branches, no relaxation) or exactly this target stay, those resolved onto
 * another integration branch don't hold this ticket; a resolution failure (undefined) stays too — fail-closed. Shared
 * by the pre-merge check (mainBrokenHold in mergeDeps) and the waiting-main resume (resumeWaitingMain).
 */
export function mainBrokenHolding<T extends Pick<ForgeIssue, "labels">>(open: T[], target: string, base: string): T[] {
  return open.filter((broken) => {
    const brokenTarget = mainBrokenTarget(broken, base);
    return brokenTarget === undefined || brokenTarget === base || brokenTarget === target;
  });
}
