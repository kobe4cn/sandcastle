// 议题作者可不可信：作者没有写权限的议题，Sandcastle 不 prep、不开工，打 needs-triage 等有写权限的人确认（打 trusted）。
// 判定顺序：机器人 → 白名单（trustedAuthors）→ 仓库权限是 admin / write。查权限按登录名缓存 1 小时。
// 机器人可信：只有仓库管理员装过的 App 才能在本仓库新建议题；PAT 开的议题作者是 token 的主人，本来就有写权限。
// 例外：github-actions 默认不可信（#1242）——仓库里任何工作流都能借它的身份转发外部内容（测试报告、表单或崩溃上报转成的议题、响应外人评论的命令回帖、pull_request_target 等）；要信任就在白名单里加 github-actions，三种写法都命中（比较不分大小写、认 app/ 与 [bot] 写法）。
// 用权限接口而不是 authorAssociation：只读协作者也算 COLLABORATOR，没公开身份的组织成员会显示成 CONTRIBUTOR（#64）。
// agent 身份例外（#190）：agent 的 token 能新建议题、发评论，把它当 bot 放行就成了它给自己背书，所以配了 agentLogin 就恒不可信。
// sandcastle:trusted 只有作者不可信时才看是谁打的：作者可信直接放行；不可信时只认宿主机身份或有 admin / write 权限的人打的（labelActorOk 查 timeline 里最近打标签的人）。
// Whether a ticket's author is trusted: Sandcastle doesn't prep or start tickets whose author lacks write access; it labels them needs-triage and waits for a maintainer to confirm (label trusted).
// Order: bot → allow-list (trustedAuthors) → repo permission is admin / write. Permission lookups are cached per login for an hour.
// Bots are trusted: only an App installed by a repo admin can open issues here; a PAT's tickets are authored by the token's owner, who already has write access.
// Exception: github-actions is untrusted by default (#1242) — any workflow in the repo can forward external content under that identity (test reports, issues converted from forms or crash reports, command replies responding to outsider comments, pull_request_target, etc.); to trust it, add github-actions to the allow-list, where all three spellings match (case-insensitive, accepting the app/ and [bot] forms).
// The permission API rather than authorAssociation: read-only collaborators also show as COLLABORATOR, and org members with private membership show as CONTRIBUTOR (#64).
// The agent identity is the exception (#190): its token can open tickets and post comments, so trusting it as a bot would let it vouch for itself — with agentLogin configured it is never trusted.
// sandcastle:trusted matters only when the author isn't trusted: a trusted author passes outright, an untrusted one needs the label applied by the host identity or someone with admin / write (labelActorOk checks the last labeller in the timeline).

export type Author = { login: string; bot: boolean };

const TTL_MS = 60 * 60 * 1000;
/** bot 放行的例外：github-actions 不是固定的 agent，仓库里任何工作流都能借它的身份转发外部内容（#1242）。 / The exception to the bot pass-through: github-actions is not a fixed agent — any workflow in the repo can forward external content under its identity (#1242). */
const UNTRUSTED_BOT_LOGIN = "github-actions";
/** 标签算有效的人的仓库权限。 / Repo permissions that make a label actor count. */
export const TRUSTED_PERMISSIONS: readonly string[] = ["admin", "write"];

/** 查权限的错误是不是 404（用户不存在等），这种算 none。 / Whether a permission lookup error is a 404 (e.g. no such user); that counts as none. */
const isNotFound = (e: unknown) => /HTTP 404|Not Found/.test(String((e as { stderr?: unknown }).stderr || (e as Error).message || e));

/**
 * login 归一化：转小写、剥掉 `app/` 前缀和 `[bot]` 后缀——`gh issue list` 的作者是 `app/xxx`、REST 的评论作者是
 * `xxx[bot]`、配置里可能两者都没有，直接 `===` 会漏判（#190）。
 * Normalizes a login: lowercases it and strips the `app/` prefix and `[bot]` suffix — `gh issue list` shows authors
 * as `app/xxx`, REST shows App commenters as `xxx[bot]`, and configured logins may carry neither, so a plain `===`
 * would miss matches (#190).
 */
const bareLogin = (login: string): string => login.toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");

/**
 * login 是不是配置的 agent 身份：两边按 bareLogin 归一化后比较。
 * Whether login is the configured agent identity: both sides are normalized with bareLogin before comparing.
 */
export const isAgentLogin = (login: string, agentLogin: string | undefined): boolean => {
  if (agentLogin === undefined) return false;
  return bareLogin(login) === bareLogin(agentLogin);
};

/**
 * trusted 标签是不是有效的人打的：actor 为 undefined（timeline 里没这个标签的 labeled 事件）不算；agent 身份打的不算；
 * 宿主机身份（登录名两边转小写）打的算；否则要看仓库权限是不是 admin / write。bot 和 trustedAuthors 都不另算数——
 * 打标签的 App 未必有写权限，白名单是给新建议题的人用的，不是给确认议题的人用的。
 * Whether the trusted label was applied by someone who counts: undefined (no labelled event for it in the timeline) doesn't
 * count; the agent identity doesn't; the host identity does (logins lowercased on both sides); otherwise the repo permission
 * must be admin / write. Neither the bot flag nor trustedAuthors counts here — an App that can label needn't have write
 * access, and the allow-list is for ticket authors, not for confirmers.
 */
export const labelActorOk = (
  actor: Author | undefined,
  d: { agentLogin?: string; viewerLogin: () => string; permission: (login: string) => string },
): boolean => {
  if (actor === undefined) return false;
  if (isAgentLogin(actor.login, d.agentLogin)) return false;
  if (actor.login.toLowerCase() === d.viewerLogin().toLowerCase()) return true;
  return TRUSTED_PERMISSIONS.includes(d.permission(actor.login));
};

/**
 * 返回判定作者可不可信的函数。permission 返回 admin / write / read / none，404 时抛错；其他错误照旧抛出，不缓存。
 * Returns a function telling whether an author is trusted. permission returns admin / write / read / none and throws on 404; other errors are rethrown and not cached.
 */
export function createTrust(deps: {
  permission(login: string): string;
  trustedAuthors: readonly string[];
  agentLogin?: string;
  now?: () => number;
}): (a: Author) => boolean {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { at: number; permission: string }>();
  const permissionOf = (login: string) => {
    const hit = cache.get(login);
    if (hit && now() - hit.at < TTL_MS) return hit.permission;
    let permission: string;
    try {
      permission = deps.permission(login);
    } catch (e) {
      if (!isNotFound(e)) throw e;
      permission = "none";
    }
    cache.set(login, { at: now(), permission });
    return permission;
  };
  return (a) =>
    !isAgentLogin(a.login, deps.agentLogin) &&
    // github-actions 借工作流转发外部内容，不走 bot 放行，要靠白名单或权限（#1242）。 / github-actions forwards external content via workflows, so it skips the bot pass-through and needs the allow-list or permission (#1242).
    ((a.bot && bareLogin(a.login) !== UNTRUSTED_BOT_LOGIN) ||
      deps.trustedAuthors.some((t) => bareLogin(t) === bareLogin(a.login)) ||
      TRUSTED_PERMISSIONS.includes(permissionOf(a.login)));
}

/**
 * 这个议题要不要挡住：先判作者——可信就直接放行，不看 trusted 标签是谁打的（作者有写权限，议题不需要别人确认，也省一次 timeline 调用）；
 * 作者不可信时，带 trusted 标签才看 labelOk（谁打的标签），不带标签就挡。isTrusted、labelOk 出错照旧抛出，由调用方 fail-closed。
 * Whether to hold this ticket: the author comes first — a trusted one passes regardless of who applied the trusted label
 * (they have write access, so no one else needs to confirm, and a timeline call is saved); an untrusted author with the
 * label is judged by labelOk (who applied it), and one without it is held. Errors from isTrusted and labelOk propagate; callers fail closed.
 */
export const needsHold = (
  issue: { labels: readonly string[]; author: Author },
  trustedLabel: string,
  isTrusted: (a: Author) => boolean,
  labelOk: () => boolean,
) => {
  if (isTrusted(issue.author)) return false;
  return issue.labels.includes(trustedLabel) ? !labelOk() : true;
};
