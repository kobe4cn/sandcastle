// Forge：代码托管平台（GitHub、GitLab……）上 Sandcastle 用到的全部操作——issue、标签、PR / MR、评论、合并。
//
// 编排脚本（main.ts）只通过这个接口和平台打交道，不直接调 gh / glab。每个方法出错时抛错
// （错误对象带 stderr，和 execFileSync 一样），要「失败只警告」的调用方自己用 shell.ts 的 attempt 包。
// issue 与 PR 的编号一律是字符串（不带 #）；平台自己的写法（GitLab 的 MR 是 `!n`）由实现处理。
//
// 新加一个平台：实现这个接口，放进 forges/，从 src/index.ts 导出；契约测试见 test/forge-github.test.ts / test/forge-gitlab.test.ts。
// Forge: every operation Sandcastle needs on a code host (GitHub, GitLab…): issues, labels, PRs / MRs, comments, merging.
// The pipeline (main.ts) talks to the host only through this interface and never calls gh / glab directly. Every method throws on error
// (the error carries stderr, like execFileSync); callers that want "warn on failure" wrap it with attempt from shell.ts.
// Issue and PR numbers are always strings (no #); host-specific notation (GitLab's MR is `!n`) is handled by the implementation.
// To add a host: implement this interface, put it in forges/, export it from src/index.ts; the contract tests are in test/forge-github.test.ts / test/forge-gitlab.test.ts.

import type { Author } from "./trust.ts";

export type ForgeIssue = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  /** ISO 时间。prep 靠它判断「issue 自上次 prep 以来有没有变」。 / ISO time. prep uses it to tell whether the issue changed since the last prep. */
  updatedAt: string;
  /** 新建议题的人；bot 是机器人账号（GitHub App 等）。 / Who opened the ticket; bot marks a bot account (GitHub App etc.). */
  author: Author;
  /**
   * 指派人的登录名列表（#370、ADR 0014 的 assignee: 范围用）。没指派、或平台没带回时缺省；GitHub 取 `login`、
   * GitLab 取 `username`，由各实现归一成同样的字段。
   * The assignees' logins (for the assignee: scope of #370, ADR 0014). Absent when unassigned or not returned by the
   * host; GitHub's `login` and GitLab's `username` are normalised into this same field by each implementation.
   */
  assignees?: string[];
};

/** 一条评论：正文与作者。 / One comment: body and author. */
export type ForgeComment = { body: string; author: Author };

/**
 * 一个议题的标题与正文（#268 之二）：编排器以宿主机身份读单个议题的正文用，比 `ForgeIssue`（列表行）少要字段。
 * A ticket's title and body (#268 part 2): for the pipeline reading one ticket's body as the host identity,
 * with fewer fields than `ForgeIssue` (a list row).
 */
export type ForgeIssueBody = { title: string; body: string };

/**
 * 一条 PR / MR 的行内审查意见：落在某个文件的某一行上（#268 之二）。行号：GitHub 取 `line`，意见过时（outdated）时
 * line 为 null，退回 `original_line`（旧提交里的行号，不一定对得上当前代码）；GitLab 取 `new_line`。都给不出时没有；
 * 调用方按作者过滤（ADR 0006）。
 * An inline review comment on a PR / MR: anchored to a file's line (#268 part 2). Line number: GitHub uses `line`;
 * when the comment is outdated, line is null and it falls back to `original_line` (the line number in the old commit,
 * which may not match the current code); GitLab uses `new_line`. Absent when none is available. Callers filter by
 * author (ADR 0006).
 */
export type ForgeReviewComment = ForgeComment & {
  /** 文件路径 / File path */
  path: string;
  /** 行号；取不到时没有 / Line number; absent when unavailable */
  line?: number;
  /** 发表时间（ISO） / When it was posted (ISO) */
  at: string;
};

/**
 * 只留 logins 里那些登录名写的评论正文，保持原顺序（#189）：评论标记（评审已过、reprep、限额等待、代拍板）
 * 只认宿主机身份写的，代拍板另认 agent 身份，其他可信作者写的都不再采纳。登录名两边都转小写再比（GitHub
 * 登录名不区分大小写）；logins 里的 undefined（比如没配 agentLogin）被忽略，bot 字段不起作用。
 * Keep only the bodies of comments written by the logins, in order (#189): comment markers (review passed, reprep,
 * limit wait, agent decisions) honour only the host identity — decisions additionally the agent's — and no other
 * trusted author's. Both sides lowercase before comparing (GitHub logins are case-insensitive); undefined entries in
 * logins (e.g. no agentLogin configured) are ignored, and the bot flag plays no part.
 */
export const bodiesBy = (comments: readonly ForgeComment[], logins: readonly (string | undefined)[]): string[] => {
  const wanted = new Set(logins.filter((l): l is string => typeof l === "string" && l.length > 0).map((l) => l.toLowerCase()));
  return comments.filter((c) => wanted.has(c.author.login.toLowerCase())).map((c) => c.body);
};

/**
 * agent 身份要认的登录名（#189、#1004）：GitHub REST 返回的 App 评论作者是 `name[bot]`，而配置里的 botLogin 可能没写
 * 后缀，所以没带后缀时两种都认；没配 agentLogin 返回空数组。编排器（src/main.ts）与控制台共用这一处。
 * The logins the agent identity answers to (#189, #1004): GitHub REST reports an App comment's author as
 * `name[bot]`, while the configured botLogin may lack the suffix, so without it both count; no agentLogin gives an
 * empty array. Shared by the orchestrator (src/main.ts) and the console.
 */
export const agentLoginVariants = (agentLogin?: string): string[] => {
  if (agentLogin === undefined || agentLogin.length === 0) return [];
  return agentLogin.endsWith("[bot]") ? [agentLogin] : [agentLogin, `${agentLogin}[bot]`];
};

/** 一个 PR / MR 在 Sandcastle 里需要知道的东西。 / What Sandcastle needs to know about a PR / MR. */
export type ForgePr = {
  id: string;
  open: boolean;
  /** 源分支名 / Source branch name */
  branch: string;
  /**
   * PR 的目标分支（合并去向），合并守卫用来核对解析出来的目标分支；读不到时为 undefined。
   * The PR's target branch (merge destination), which the merge guard checks the resolved target branch against; undefined when unreadable.
   */
  base?: string;
  /**
   * 已合并 PR 落到 base 上的提交，依赖判断（#584）用它核对是不是目标分支的祖先；没合并或读不到时为 undefined。
   * The commit the merged PR landed on base as; dependency checks (#584) use it to verify ancestry of the target branch; undefined when unmerged or unreadable.
   */
  mergeCommit?: string;
  /** 从 fork 开过来的（Sandcastle 不接手） / Opened from a fork (Sandcastle won't take it over) */
  fromFork: boolean;
  /**
   * 审查：changesRequested 是平台上的「Request changes」（GitLab 没有时恒为 false，只认 /sandcastle 评论）
   * Review: changesRequested is the host's "Request changes" (always false on GitLab, which only honours /sandcastle comments)
   */
  reviews: { changesRequested: boolean; body: string; at: string; author: Author }[];
  /**
   * 评论与审查都带作者：编排器只认可信作者的 `/sandcastle` 和 Request changes（#80）。
   * Comments and reviews carry their author: the pipeline honours `/sandcastle` and Request changes only from trusted authors (#80).
   */
  comments: (ForgeComment & { at: string })[];
  /** 分支上最新提交的时间（ISO），没有提交时为空串 / Time of the branch's latest commit (ISO); empty when there are no commits */
  lastCommitAt: string;
};

/**
 * 全部 open PR 的一条元数据（PR 验收用，ADR 0017）：比 `ForgePr` 少 reviews / comments / lastCommitAt（一次列
 * 200 条不该连带这些重查询），但 base / author / headSha / isDraft / labels / body / 关联议题必填——验收要看的就是这些。
 * One metadata row for an open PR (PR acceptance, ADR 0017): fewer than `ForgePr`'s reviews / comments /
 * lastCommitAt (listing 200 at once shouldn't drag those heavy queries along), but base / author / headSha / isDraft /
 * labels / body / linked tickets are required — they are what acceptance looks at.
 */
export type ForgeOpenPr = Pick<ForgePr, "id" | "branch" | "fromFork"> & {
  /** PR 的目标分支（合并去向）。 / The PR's target branch (merge destination). */
  base: string;
  /** 开 PR 的人。 / Who opened the PR. */
  author: Author;
  /** 头提交的 SHA。 / The head commit's SHA. */
  headSha: string;
  /** 是不是草稿。 / Whether it's a draft. */
  isDraft: boolean;
  /** 标签名列表。 / Label names. */
  labels: string[];
  /** 正文。 / The body. */
  body: string;
  /**
   * 正文里 `Closes #n` 关联的**本仓库**议题号（字符串，不带 #）；别的仓库的议题在实现里就滤掉。
   * This **repo's** ticket numbers linked by the body's `Closes #n` (strings, no #); other repos' tickets are dropped by the implementation.
   */
  closingIssues: string[];
};

export type MergeMethod = "rebase" | "squash" | "merge";

/**
 * PR 上的一项检查（CI、状态检查）；state 已归一成通过 / 失败 / 还在跑。description 是失败的原始说明（Actions 的
 * 额度 / 付款问题只写在这里，#392），取不到时缺省。
 * One check on a PR (CI, status check); state is normalized to pass / fail / still running. description is the raw
 * failure text (an Actions quota / payment problem only shows up there, #392); absent when unavailable.
 */
export type PrCheck = { name: string; state: "pass" | "fail" | "pending"; link?: string; description?: string };

/**
 * 一项 API 额度：资源名（core / graphql / search 这类）、剩余、上限、重置时刻（Unix 秒）。
 * One API quota: the resource (core / graphql / search and the like), what's left, the limit, and the reset time (Unix seconds).
 */
export type ForgeQuota = { resource: string; remaining: number; limit: number; reset: number };

/** 议题的状态。 / A ticket's state. */
export type IssueState = "open" | "closed" | "missing";

export interface Forge {
  /** 平台名，打日志用 / Host name, for logs */
  readonly name: string;
  /**
   * 沙箱里 agent 操作平台要的 token 变量名（写在 .sandcastle/.env 里），比如 GH_TOKEN。
   * Name of the token variable the sandboxed agent uses for the host (in .sandcastle/.env), e.g. GH_TOKEN.
   */
  readonly tokenEnv: string;

  // ---- doctor ----
  /**
   * 宿主机的 CLI 已登录、能访问当前仓库；返回一行说明（账号、仓库），不行就抛错，错误里写怎么修。
   * The host CLI is logged in and can access the current repo; returns a one-line summary (account, repo), otherwise throws with how to fix it.
   */
  checkAccess(): string;
  /**
   * 宿主机 CLI 当前登录的身份（登录名）：评论标记只认这个身份写的评论（#189）。出错就抛，调用方自己接。
   * The identity (login) the host CLI is currently logged in as: comment markers honour only this identity's comments (#189). Throws on error; callers catch it.
   */
  viewerLogin(): string;
  /** 沙箱里 agent 用的 token 能访问当前仓库的 issue 和 PR；返回一行说明，不行就抛错，错误里写缺什么权限。 */
  checkAgentToken(token: string): string;
  /**
   * 用这个 token 查它属于哪个登录名（doctor 核对 agent 身份用，#191）：出错就抛。不缓存——token 不同结果就不同。
   * GitHub、GitLab 都实现了；自定义 forge 没实现时 doctor 按「无法核对」报 ok。
   * Looks up which login this token belongs to (doctor's agent identity check, #191): throws on error. Never cached — different tokens give different answers.
   * Both GitHub and GitLab implement it; without it (a custom forge) doctor reports ok as "not verified".
   */
  tokenLogin?(token: string): string;
  /** 仓库里已有的全部标签名。 / All label names in the repo. */
  listLabels(): string[];

  // ---- issue ----
  /** 带全部 labels 的 open issue。必须用实时接口，不能用有延迟的搜索索引（刚打上的标签要立刻查得到）。 */
  listOpenIssues(labels: string[]): ForgeIssue[];
  /**
   * 某个登录名在当前仓库的权限：admin / write / read / none（maintain 映射成 write，triage 映射成 read）。用户不存在等 404 时抛错。
   * A login's permission on the current repo: admin / write / read / none (maintain maps to write, triage to read). Throws on 404 (e.g. no such user).
   */
  repoPermission(login: string): string;
  /** 带 label 的已关闭 issue 的编号。 / Numbers of closed issues with the label. */
  listClosedIssueNumbers(label: string): number[];
  /** 正文含 `## Split into`、且不带 withoutLabel 的 open issue（拆过的父议题）。 */
  listSplitParents(withoutLabel: string): { number: number; body: string }[];
  /**
   * 议题的状态；`missing` 表示平台确认这个编号不存在，其他查询错误照旧抛出。
   * The ticket's state; `missing` means the forge confirmed this number doesn't exist; other lookup errors still throw.
   */
  issueState(id: string): IssueState;
  issueUpdatedAt(id: string): string;
  /**
   * 读一个议题的正文（标题与正文，#268 之二）。出错往外抛，由调用方捕获；和 agent 沙箱里的 viewIssueCommand 对应，
   * 但这是编排器以宿主机身份读的。
   * Reads a ticket's body (title and body, #268 part 2). Throws on error for callers to catch; it mirrors the
   * sandbox's viewIssueCommand, but the pipeline reads as the host identity.
   */
  issue(id: string): ForgeIssueBody;
  /**
   * 议题在平台上的链接；可选：没实现或拿不到仓库信息时返回 undefined（不抛错），通知消息（notify.ts）只带 `#N`。
   * The ticket's URL on the host; optional: unimplemented or missing repository info returns undefined (never throws), and a
   * notification message (notify.ts) carries only `#N`.
   */
  issueUrl?(id: string): string | undefined;
  /**
   * 全部评论（正文与作者），按时间先后。调用方按作者过滤，只认可信作者写的标记（#80）。
   * All comments (body and author), oldest first. Callers filter by author and honour markers only from trusted authors (#80).
   */
  issueComments(id: string): ForgeComment[];
  /**
   * 最近一次给这个议题打 label 的人（查 issue timeline）；一次都没打过时返回 undefined。可选：GitHub、GitLab 都实现了，
   * 自定义 forge 没实现时调用方视为标签有效。
   * Whoever last applied label to this ticket (from the issue timeline); undefined when it was never applied. Optional:
   * both GitHub and GitLab implement it; a custom forge without it has callers treat the label as valid.
   */
  labelActor?(id: string, label: string): Author | undefined;
  /**
   * 读一个议题的里程碑号；没设里程碑时返回 undefined。可选：只有 GitHub 实现，GitLab / 自定义 forge 没实现时
   * 调用方整段跳过（prep 拆出的子议题继承父议题里程碑，#962）。
   * Reads a ticket's milestone number; undefined when it has none. Optional: only GitHub implements it; callers
   * skip the whole step on GitLab / custom forges without it (split children inherit the parent's milestone, #962).
   */
  issueMilestone?(id: string): number | undefined;
  /**
   * 给一个议题设里程碑号。可选：只有 GitHub 实现，GitLab / 自定义 forge 没实现时调用方整段跳过（#962）。
   * Sets a ticket's milestone number. Optional: only GitHub implements it; callers skip the whole step on GitLab /
   * custom forges without it (#962).
   */
  setIssueMilestone?(id: string, milestone: number): void;
  createIssue(issue: { title: string; body: string; labels: string[] }): string;
  editIssueBody(id: string, body: string): void;
  commentIssue(id: string, body: string): void;
  /**
   * 用指定 token（agent App 的身份）发一条 issue 评论（ADR 0010：#268 决定 1-a 的 decided 评论代发）。
   * 可选：只有 GitHub 实现（token 经环境变量传给 gh、正文经临时文件，都不进命令行）；GitLab 和自定义 forge
   * 没有这个方法时调用方退回自己的 `commentIssue`。
   * Posts an issue comment as the given token's identity (the agent App, ADR 0010: proxy-posting #268 decision 1-a's
   * decided comments). Optional: only GitHub implements it (the token reaches gh through the environment and the body
   * through a temp file, neither on the command line); GitLab and custom forges without it have callers fall back to
   * their own `commentIssue`.
   */
  commentIssueAs?(id: string, body: string, token: string): void;
  /**
   * 用指定 token（agent App 的身份）给 PR 发 Request changes review（#722：验收打回的结论由控制进程在会话
   * 结束后发出去，ADR 0017）。可选：只有 GitHub 实现（token 经环境变量传给 gh、正文经临时文件，都不进命令行）；
   * GitLab 和自定义 forge 没有这个方法时调用方退回自己的 `commentPr`（比如宿主机就是 PR 作者、GitHub 不让给
   * 自己的 PR 点 Request changes）。失败抛错，由调用方决定退路。
   * Posts a Request changes review on the PR as the given token's identity (#722: a send-back verdict is published
   * by the control process once the session ended, ADR 0017). Optional: only GitHub implements it (the token reaches
   * gh through the environment and the body through a temp file, neither on the command line); GitLab and custom
   * forges without it have callers fall back to their own `commentPr` (e.g. the host being the PR author, whom GitHub
   * forbids from requesting changes on their own PR). Failures throw; the caller picks the fallback.
   */
  requestChangesAs?(id: string, body: string, token: string): void;
  closeIssue(id: string, comment: string): void;
  addLabel(id: string, label: string): void;
  removeLabel(id: string, label: string): void;
  /** 建标签；已存在时抛错（调用方忽略）。 / Create a label; throws when it exists (callers ignore that). */
  ensureLabel(name: string, color: string, description: string): void;

  // ---- PR / MR ----
  /** 正文里关闭 issue 的写法，比如 `Closes #12`。 / How a body closes an issue, e.g. `Closes #12`. */
  closingRef(issueId: string): string;
  /** 用「关闭这个 issue」关联起来的 PR 编号（含已关闭的）。 / PR numbers linked by "closes this issue" (including closed ones). */
  linkedPrIds(issueId: string): string[];
  /** 按编号或分支名查 PR；查不到返回 null。 / Look up a PR by number or branch; null when not found. */
  viewPr(ref: string): ForgePr | null;
  /**
   * PR 的行内审查意见（作者、路径、行号、正文），按时间先后（#268 之二）。ref 只认 PR 编号——要先用 viewPr /
   * findPr 把分支名换成编号。PR 不存在等错误照旧往外抛，由调用方捕获。
   * A PR's inline review comments (author, path, line, body), oldest first (#268 part 2). ref takes the PR number
   * only — resolve a branch name with viewPr / findPr first. Errors such as a missing PR still throw for callers to catch.
   */
  prReviewComments(ref: string): ForgeReviewComment[];
  /** 某个分支上指定状态的 PR 编号，没有时 undefined。 / Number of the PR in the given state on a branch; undefined when none. */
  findPr(branch: string, state: "open" | "merged"): string | undefined;
  /**
   * 只列本仓库开着的、分支以 headPrefix 开头的 PR，不含 fork（#524：PR 列表和 issue 的标签列表不是同一个
   * 索引，打回候选用它补一条路径）。可选：只有 GitHub 实现；GitLab 和自定义 forge 没有这个方法时调用方当作空列表。
   * List only this repo's open PRs whose branches start with headPrefix, excluding forks (#524: a PR listing and the
   * issue label listing are different indexes; send-back candidates use this as an extra path). Optional: only GitHub
   * implements it; GitLab and custom forges without the method are treated by callers as an empty list.
   */
  listOpenPrs?(headPrefix: string): { id: string; branch: string }[];
  /**
   * 全部 open PR 的元数据（PR 验收用，ADR 0017）：不按分支前缀筛、不滤 fork——外部贡献者的 PR 也要看。
   * 可选：只有 GitHub 实现；缺省时 PR 验收不启动。
   * Metadata for all open PRs (PR acceptance, ADR 0017): no branch-prefix filter and no fork filtering — external
   * contributors' PRs are watched too. Optional: only GitHub implements it; without it PR acceptance doesn't start.
   */
  listAllOpenPrs?(): ForgeOpenPr[];
  /**
   * 实时读单个 PR 的标签（human-merge 闸门合并前重读，#653）。读失败直接抛错、不返回空列表：调用方按
   * fail-closed 处理，空列表会被误读成「没有标签」放行。可选：只有 GitHub 实现；缺省时 PR 验收不启动。
   * Reads one PR's labels live (the human-merge gate rereads them before merging, #653). A read failure throws
   * instead of returning an empty list: callers fail closed, and an empty list would misread as "no labels" and let
   * the PR through. Optional: only GitHub implements it; without it PR acceptance doesn't start.
   */
  prLabels?(id: string): string[];
  createPr(pr: { base: string; head: string; title: string; body: string; attachments: string[] }): string;
  prBody(id: string): string;
  /**
   * attachments 是本地图片路径（同 commentPr）：正文里引用了附件路径的平台会把它改写成上传后的地址，
   * 没引用的由实现决定放哪（GitHub 的 gh 追加到正文末尾）。
   * attachments are local image paths (as with commentPr): when the body references an attachment's path, the host rewrites
   * the reference to the uploaded asset's address; unreferenced ones are placed by the implementation (GitHub's gh appends them to the end of the body).
   */
  editPrBody(id: string, body: string, attachments?: string[]): void;
  /**
   * attachments 是本地图片路径；平台不支持附件时实现可以上传后把链接拼进正文。
   * attachments are local image paths; hosts without attachments may upload them and put the links in the body.
   */
  commentPr(id: string, body: string, attachments?: string[]): void;
  mergePr(id: string, method: MergeMethod): void;
  /**
   * PR 上的检查；requiredOnly 时只要分支保护要求的。返回空数组 = PR 上没有检查。可选：不实现这个方法的 forge 按没有检查处理。
   * Checks on a PR; with requiredOnly, only those required by branch protection. An empty array means the PR has no checks. Optional: a forge without this method is treated as having no checks.
   */
  prChecks?(id: string, requiredOnly: boolean): PrCheck[];
  /**
   * 目标分支的分支保护要求的必需检查名单（去重、保持出现顺序），base 是裸分支名（不带 `origin/`）。回 null = 读不到保护规则
   * （没开保护、没权限：GitHub 的 404 / 403）；回空数组 = 分支受保护、但没要求任何检查。其他错误（网络、返回畸形）抛出，
   * 不当成「没有必需检查」。已知缺口：用 rulesets（`rules/branches/{b}`）配的必需检查不在名单里。
   * 可选：只有 GitHub 实现；不实现这个方法的 forge 读不到名单。
   * The required check names a target branch's protection asks for (deduplicated, first-seen order); base is the bare
   * branch name (no `origin/`). null means the protection rules can't be read (no protection, no permission: GitHub's
   * 404 / 403); an empty array means the branch is protected but requires no checks. Every other error (network, a
   * malformed response) throws — never "no required checks". Known gap: required checks configured through rulesets
   * (`rules/branches/{b}`) aren't in the list. Optional: only GitHub implements it; a forge without it can't read the list.
   */
  requiredCheckNames?(base: string): string[] | null;
  /**
   * PR 能否干净地合进目标分支：有冲突为 "conflicting"，平台还没算出来为 "unknown"，其余为 "clean"。出错就抛。
   * 可选：不实现这个方法的 forge 不做冲突判断，PR 上没有检查时照旧按宽限期等。
   * Whether the PR merges cleanly into its base: "conflicting" when it conflicts, "unknown" while the host is still computing, otherwise "clean". Throws on error.
   * Optional: a forge without this method skips the conflict check, and a PR without checks waits out the grace period as before.
   */
  prMergeable?(id: string): "conflicting" | "clean" | "unknown";
  /**
   * forge 的 API 额度，每项一个资源（core / graphql / search 这类）。出错就抛。
   * 可选：不实现这个方法的 forge，指标快照里没有 quota。
   * The forge's API quotas, one entry per resource (core / graphql / search and the like). Throws on error.
   * Optional: a forge without this method leaves no quota in the metrics snapshot.
   */
  rateLimit?(): ForgeQuota[];

  // ---- 给 agent 的提示词用 ---- / For the agent's prompts
  /** agent 在沙箱里看 issue 的命令，比如 `gh issue view 12`。 / Command the agent uses in the sandbox to view an issue, e.g. `gh issue view 12`. */
  viewIssueCommand(issueId: string): string;
  /**
   * 注入提示词 {{FORGE}} 的一段 Markdown：agent 在沙箱里操作这个平台的命令清单（看议题和评论、评论、改正文、
   * 标签、新建议题、搜议题、看 PR 与行内意见）。提示词模板只说「做什么」，具体命令都在这里。
   * Markdown injected as {{FORGE}} in prompts: the commands the agent uses on this host in the sandbox (view tickets and comments, comment, edit bodies,
   * labels, open and search tickets, view PRs and inline comments). Prompt templates only say what to do; the concrete commands live here.
   */
  agentGuide(): string;
}
