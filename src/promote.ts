// sandpipe promote（#586、ADR 0016）：为集成分支对 baseBranch 开 PR、交给人审核——只开不合，也不给 PR 打任何
// 放行标签；集成分支永远不自动合进 baseBranch。这是给人跑的 CLI 命令（cli.ts 动态 import，不加载 main.ts）。
// 议题列表来自提交信息里的 `#n` 候选，但默认合并方式是 rebase、`(#n)` 只是约定，所以每个候选都要经
// `findPr("sandcastle/issue-<n>", "merged")` + `viewPr(pr).base === 分支` 核实才写进正文；正文只写 `#n`、不写
// `Closes #n`（这些议题已由 Sandcastle 关掉）。议题分支名模式在这里自己定义，不从 main.ts 导入——main.ts 有顶层副作用。
// sandpipe promote (#586, ADR 0016): opens a PR from an integration branch to baseBranch for a human to review —
// opened only, never merged, and never given any go-ahead label; an integration branch is never auto-merged into
// baseBranch. This is a human-run CLI command (dynamically imported by cli.ts, never loading main.ts). The ticket list
// starts from `#n` candidates in commit messages, but the default merge method is rebase and `(#n)` is only a
// convention, so every candidate is verified through `findPr("sandcastle/issue-<n>", "merged")` plus
// `viewPr(pr).base === branch` before landing in the body; the body writes only `#n`, never `Closes #n` (Sandcastle
// already closed those tickets). The ticket branch pattern is defined here rather than imported from main.ts — main.ts
// has top-level side effects.
import type { Forge } from "./forge.ts";
import { messages, type Messages } from "./i18n.ts";
import type { Run } from "./lifecycle.ts";
import { loadProject } from "./profile.ts";
import { redactKnown, redactingForge } from "./redact.ts";
import { attempt, trySh } from "./shell.ts";
import { setTermLanguage, t } from "./term.ts";

/** 议题的工作分支名前缀（main.ts 有同样的式子，这里自己写、不导入）。 / The prefix of a ticket's work branch (main.ts has the same expression; defined here, not imported). */
const ISSUE_BRANCH_PREFIX = "sandcastle/issue-";

/** 读集成分支提交信息的输出上限 64 MiB（#1400）：shell.ts 默认只有 1 MiB，集成分支攒了几十条长提交正文就会超，promote 随之报「读不出提交列表」。 / The 64 MiB output cap for reading an integration branch's commit messages (#1400): shell.ts defaults to 1 MiB, which a few dozen long commit bodies on an integration branch can exceed, making promote report "couldn't read the commit list". */
const PROMOTE_LOG_MAX_BUFFER = 64 * 1024 * 1024;

/** 一个合进集成分支的议题：议题号（不带 #）、标题、它自己的 PR 编号。 / One ticket merged into the integration branch: number (no #), title, and its own PR number. */
export type PromoteTicket = { id: string; title: string; pr: string };

/** promote 的结果：ok 时 pr 是开出的 / 更新的 PR 编号，updated 区分「只更新了正文」；失败时 error 是给终端的报错。 / promote's outcome: on ok, pr is the opened / updated PR number and updated tells "body updated only"; on failure, error is the terminal message. */
export type PromoteResult = { ok: true; pr: string; updated: boolean } | { ok: false; error: string };

/**
 * 从提交信息（subject 与 body 拼在一起的文本）里抽 `#n` 候选议题号：去重、按首次出现排序、不带 #。
 * 只是候选——还要经 findPr + viewPr 核实（见模块头）。
 * Extract `#n` candidate ticket numbers from commit messages (subjects and bodies in one text): deduped,
 * in first-appearance order, without the #. These are candidates only — verified further via findPr + viewPr (see the module header).
 */
export function ticketRefs(log: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of log.matchAll(/#(\d+)/g)) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      out.push(m[1]);
    }
  }
  return out;
}

/**
 * 组装 promote 开出的 PR 正文：小节标题、「- #n 标题（PR #x）」的议题列表（没有时写明）和相对 baseBranch 的
 * 提交数。文案走 i18n.ts（发到平台的文字，按项目语言）。纯函数。
 * Assembles the body of the PR promote opens: a section heading, the ticket list as "- #n title (PR #x)" (stating
 * plainly when empty), and the commit count past baseBranch. The texts come from i18n.ts (platform-bound text, per
 * the project's language). A pure function.
 */
export function promoteBody(tickets: readonly PromoteTicket[], commits: number, base: string, m: Messages): string {
  const lines = tickets.length > 0 ? tickets.map((tk) => m.promoteTicketLine(tk.id, tk.title, tk.pr)) : [m.promoteNoTickets];
  return [`## ${m.promoteTicketsHeading}`, "", ...lines, "", m.promoteCommits(commits, base)].join("\n");
}

/**
 * `sandpipe promote <分支>`（#586、ADR 0016）：为集成分支对 baseBranch 开 PR（只开不合）。三种错误按顺序判——
 * 分支就是 baseBranch、分支在远端不存在、相对 baseBranch 没有新提交——都报错、退出码 1、不调 forge 的写方法；
 * git 查询失败（ls-remote / rev-list / log）也按不开处理（fail-closed）。已有同一分支的 open PR 且 base 是
 * baseBranch 时只更新正文；base 不一致或读不到时报错、不动它。返回结构化结果供测试，终端文案走 t()。
 * `sandpipe promote <branch>` (#586, ADR 0016): opens a PR from an integration branch to baseBranch (opened only,
 * never merged). Three errors are checked in order — the branch is baseBranch itself, the branch doesn't exist on the
 * remote, the branch has no commits past baseBranch — each erroring with exit code 1 and never touching a forge write
 * method; git query failures (ls-remote / rev-list / log) also count as "don't open" (fail-closed). An existing open
 * PR on the same branch whose base is baseBranch gets its body updated only; a mismatching or unreadable base errors
 * and leaves it untouched. Returns a structured result for tests; terminal texts go through t().
 */
export async function promote(
  args: string[],
  deps: { forge?: Forge; run?: Run; loadProject?: typeof loadProject } = {},
): Promise<PromoteResult> {
  const fail = (error: string): PromoteResult => {
    console.error(`✗ ${error}`);
    process.exitCode = 1;
    return { ok: false, error };
  };
  const branch = args[0];
  if (branch === undefined)
    return fail(t("用法：sandpipe promote <分支>（在目标项目根目录运行）。", "usage: sandpipe promote <branch> (run in the target project's root)."));
  const project = await (deps.loadProject ?? loadProject)();
  setTermLanguage(project.language);
  // 发到平台的正文 / 标题按项目语言；没有注入 forge 时（真实运行）照 main.ts 过一层脱敏。
  // The platform-bound body / title follow the project's language; without an injected forge (a real run), redact as main.ts does.
  const forge = deps.forge ?? redactingForge(project.forge, redactKnown);
  const run = deps.run ?? trySh;
  const M = messages(project.language);
  const { remote, baseBranch: base } = project;

  if (branch === base)
    return fail(t(`分支 ${branch} 就是 baseBranch；promote 是为集成分支对 baseBranch 开 PR 用的。`, `branch ${branch} is the baseBranch itself; promote opens a PR from an integration branch to baseBranch.`));
  const listed = run("git", ["ls-remote", "--heads", remote, branch]);
  if (!listed.ok || !listed.out.trim())
    return fail(t(`分支 ${branch} 在远端 ${remote} 上不存在（或 git ls-remote 查询失败）。`, `branch ${branch} doesn't exist on remote ${remote} (or the git ls-remote query failed).`));
  run("git", ["fetch", remote, base, branch]);
  const counted = run("git", ["rev-list", "--count", `${remote}/${base}..${remote}/${branch}`]);
  const commits = counted.ok ? Number.parseInt(counted.out, 10) : Number.NaN;
  if (!Number.isFinite(commits))
    return fail(t(`数不出 ${branch} 相对 ${remote}/${base} 的提交数（git rev-list 失败），不开 PR。`, `couldn't count ${branch}'s commits past ${remote}/${base} (git rev-list failed); no PR opened.`));
  if (commits === 0)
    return fail(t(`分支 ${branch} 相对 ${remote}/${base} 没有新提交，不用开 PR。`, `branch ${branch} has no commits past ${remote}/${base}; there is nothing to open a PR for.`));
  // 提交信息没有条数上限（集成分支会攒很多长提交正文），输出上限放宽到 64 MiB；超时留空、沿用 shell.ts 的默认值。
  // Commit messages have no count limit (an integration branch accumulates many long bodies), so the output cap rises to 64 MiB; the timeout stays unset, keeping shell.ts's default.
  const log = run("git", ["log", "--format=%s%n%b", `${remote}/${base}..${remote}/${branch}`], undefined, PROMOTE_LOG_MAX_BUFFER);
  if (!log.ok)
    return fail(t(`读不出 ${branch} 相对 ${remote}/${base} 的提交列表（git log 失败），不开 PR。`, `couldn't read ${branch}'s commits past ${remote}/${base} (git log failed); no PR opened.`));

  // 候选核实（见模块头）：merged PR + 它的 base 就是本分支才算；单张查失败跳过，不让整条命令挂掉。
  // Candidate verification (see the module header): a merged PR whose base is this branch counts; a single failing lookup is skipped so it never breaks the whole command.
  const tickets: PromoteTicket[] = [];
  for (const id of ticketRefs(log.out)) {
    const found = attempt(() => forge.findPr(`${ISSUE_BRANCH_PREFIX}${id}`, "merged"));
    if (!found.ok || found.value === undefined) continue;
    const pr = found.value;
    const view = attempt(() => forge.viewPr(pr));
    if (!view.ok || !view.value || view.value.base !== branch) continue;
    const issue = attempt(() => forge.issue(id));
    if (!issue.ok) continue;
    tickets.push({ id, title: issue.value.title, pr });
  }

  const body = promoteBody(tickets, commits, base, M);
  // 已有同一分支的 open PR：findPr 按 head 查、不按 base 过滤，必须再核 viewPr 的 base。
  // An existing open PR on the same branch: findPr matches by head and doesn't filter by base, so viewPr's base must be checked too.
  const existing = attempt(() => forge.findPr(branch, "open"));
  if (!existing.ok)
    return fail(t(`查不到 ${branch} 上的 open PR（${existing.out.split("\n")[0]}），既不开也不改。`, `couldn't look up an open PR on ${branch} (${existing.out.split("\n")[0]}); neither opened nor changed anything.`));
  if (existing.value !== undefined) {
    const open = existing.value;
    const view = attempt(() => forge.viewPr(open));
    const prBase = view.ok ? view.value?.base : undefined;
    if (prBase !== base)
      return fail(
        t(
          `分支 ${branch} 已有 open 的 PR #${open}，但它的 base 是 ${prBase ?? t("读不到", "unreadable")}、不是 baseBranch ${base}，不动它。`,
          `branch ${branch} already has open PR #${open}, but its base is ${prBase ?? "unreadable"} instead of the baseBranch ${base}; left untouched.`,
        ),
      );
    forge.editPrBody(open, body);
    console.log(t(`✓ 分支 ${branch} 已有 open 的 PR #${open}，正文已更新，合并由人决定。`, `✓ branch ${branch} already has open PR #${open}; its body is updated, merging stays with a human.`));
    return { ok: true, pr: open, updated: true };
  }
  const pr = forge.createPr({ base, head: branch, title: M.promoteTitle(branch, base), body, attachments: [] });
  console.log(t(`✓ 已为 ${branch} 开 PR #${pr}（base ${base}），只开不合并，等人审核。`, `✓ opened PR #${pr} for ${branch} (base ${base}) — opened only, never merged; awaiting human review.`));
  return { ok: true, pr, updated: false };
}
