// 脚本自己写到托管平台上的文字（PR 正文、评论、自动开的议题）：按项目配置的 language 选中文或英文。
// agent 写的文字由提示词里的「输出语言」规则管（project-doc.ts 的 languageVars）。终端输出不在这里，见 term.ts。
// 新增一条：zh 和 en 都要加（en 的类型是 Messages，少了编译不过）。
// Text the script writes to the forge (PR bodies, comments, auto-opened tickets): Chinese or English per the project's language.
// What the agent writes is governed by the "output language" rule in the prompts (languageVars in project-doc.ts). Terminal output isn't here; see term.ts.
// To add an entry, add it to both zh and en (en is typed as Messages, so a missing one won't compile).

import type { NotifyEvent } from "./notify.ts";
import type { ProtectedHit } from "./protected-paths.ts";
import type { ParentHoldReason } from "./guide.ts";

export type Language = "zh" | "en";

/**
 * 受保护路径命中逐行「- `文件` — `规则`」，每行可带后缀（reasonProtected 与 protectedAllowed 共用）。
 * Protected-path hits as "- `file` — `rule`" lines, each with an optional suffix (shared by reasonProtected and protectedAllowed).
 */
const hitLines = (hits: ProtectedHit[], suffix = "") => hits.map((h) => `- \`${h.file}\` — \`${h.rule}\`${suffix}`).join("\n");

/**
 * 通知事件在消息里的说法，中英各一份（notifyText 用）。
 * How each notify event is worded in messages, one set per language (used by notifyText).
 */
const zhEventNames: Record<NotifyEvent, string> = {
  stuck: "议题卡住了",
  leftForHuman: "留了 PR 给人",
  mainBroken: "main 坏了",
  limited: "撞上用量限额",
  crashed: "运行中断了",
  test: "测试消息",
  budget: "当天预算到上限",
  scheduleFailing: "调度连续失败",
  diskLow: "磁盘剩余不足",
  exited: "控制进程退出了",
  digest: "每日待办汇总",
  prAwaitingMerge: "PR 在等合并",
  controllerIdle: "控制进程空转",
  transientRepeated: "临时错误反复出现",
  needsTriage: "议题要人分诊",
};
const enEventNames: Record<NotifyEvent, string> = {
  stuck: "ticket stuck",
  leftForHuman: "PR left for a human",
  mainBroken: "main is broken",
  limited: "usage limit hit",
  crashed: "the run crashed",
  test: "test message",
  budget: "day budget cap reached",
  scheduleFailing: "scheduling failing in a row",
  diskLow: "disk space low",
  exited: "the control process exited",
  digest: "daily to-do digest",
  prAwaitingMerge: "PR awaiting merge",
  controllerIdle: "the control process is idle",
  transientRepeated: "transient errors repeating",
  needsTriage: "ticket needs triage",
};

/**
 * 每个事件的固定下一步建议（四行正文第 3 行，ADR 0020）：带具体命令，有议题号时代入，没带时留占位符；
 * 调用方传了 action（自己算好的处理办法）时不用它。中文版，英文版见 en 对象里的同名字段。
 * Each event's fixed next-step suggestion (line 3 of the four-line body, ADR 0020): a concrete command, with the ticket
 * number filled in when present and a placeholder when not; unused when the caller passes an action (its own worked-out
 * next move). This is the zh set; the en set sits in the same-named field of the en object.
 */
const zhNextSteps: Record<NotifyEvent, (issue?: string) => string> = {
  stuck: (issue) => `看议题评论里的「## 选项」做个决定，处理后运行 \`gh issue edit ${issue ?? "<议题号>"} --remove-label sandcastle:stuck\``,
  leftForHuman: (issue) => `审查并处理这个 PR，然后运行 \`gh issue edit ${issue ?? "<议题号>"} --remove-label ready-for-human\``,
  mainBroken: () => `修好 main 后运行 \`sandpipe run\`，留成 PR 的议题会自动 rebase 重跑门槛`,
  limited: () => `运行 \`sandpipe doctor\` 查看各档案的限额和恢复时间`,
  crashed: () => `按终端里的报错处理后运行 \`sandpipe run\` 重新启动`,
  test: () => `无需处理；要再发一条测试消息就运行 \`sandpipe doctor --notify-test\``,
  budget: () => `运行 \`sandpipe doctor\` 查看当天用量和限额，过了本地零点自动恢复`,
  scheduleFailing: () => `运行 \`sandpipe doctor\` 检查环境；连续失败多半是外部服务波动，稍后再运行 \`sandpipe run\``,
  diskLow: () => `运行 \`podman system prune\` 清理后重跑 \`sandpipe run\``,
  exited: () => `运行 \`sandpipe run\` 重新启动`,
  digest: () => `按摘要逐条处理，也可以运行 \`sandpipe ui\` 在控制台里看`,
  prAwaitingMerge: (issue) => `运行 \`gh pr list --search "${issue ?? "<议题号>"}"\` 找到这个议题的 PR，看卡在哪里（CI、评审意见），能合并就运行 \`gh pr merge <PR 号>\``,
  controllerIdle: () => `范围内有可开工的议题却连续几轮没开工：运行 \`sandpipe doctor\` 检查环境和限额，看终端日志里跳过的原因，处理后运行 \`sandpipe run\``,
  transientRepeated: () => `多半是外部服务波动：运行 \`sandpipe doctor\` 检查环境，稍后运行 \`sandpipe run\` 重试`,
  needsTriage: (issue) => `确认 #${issue ?? "<议题号>"} 该不该做：不做就关闭，要做就补清说明后运行 \`sandpipe run\``,
};

/**
 * 拼通知四行正文的首行（ADR 0020）：议题号（有链接时跟在后面）和事件说法，用「 — 」隔开；为什么 / 下一步 / 链接三行由 notify.ts 另拼。
 * Assembles the first line of the notification's four-line body (ADR 0020): ticket number (link appended when present) and the event's wording,
 * joined by " — "; notify.ts assembles the why / next-step / link lines.
 */
const notifyLine = (event: string, issue: string | undefined, url: string | undefined, label: string): string => {
  const parts: string[] = [];
  if (issue && url) parts.push(`#${issue} ${url}`);
  else if (issue) parts.push(`#${issue}`);
  else if (url) parts.push(url);
  parts.push(event);
  return `${label}${parts.join(" — ")}`;
};

const zh = {
  list: (items: string[]) => items.join("、"),
  sep: "；",

  // —— PR 正文：验收说明 —— / PR body: acceptance notes
  notesTitle: "验收说明",
  /**
   * 验收说明必须有的三个小标题（implementer 按提示词写，pr-body.ts 检查）。
   * The three headings acceptance notes must have (the implementer writes them per the prompt; pr-body.ts checks them).
   */
  noteHeadings: ["### 做了什么", "### 怎么验证", "### 最终效果"] as readonly [string, string, string],
  /** implementer 进度评论第一行的前缀（后面跟档案名）。 / Prefix of the first line of the implementer's progress comment (followed by the profile name). */
  profileLine: "模型档案：",
  notesMissingFile: "文件不存在",
  notesMissingHeading: (h: string) => `缺 \`${h}\` 小标题`,
  notesNoSteps: "「怎么验证」下面没有编号步骤",
  notesHasH2: "文件里出现了 `## ` 二级标题（只能写 `###` 小标题，二级标题会让替换这一节时切错）",
  notesNotWritten: "⚠️ implementer 没有写验收说明",
  notesBadFormat: (problems: string) => `⚠️ 验收说明格式不对：${problems}`,
  prepPage: (branch: string) => `### 准备\n\n\`git checkout ${branch}\`。本议题改了页面，需要起 dev server（项目没配准备步骤）`,
  prepNoPage: (branch: string) => `### 准备\n\n\`git checkout ${branch}\`（本议题没改页面，不用起 dev server）`,

  // —— PR 正文：其余各节 —— / PR body: other sections
  usageNone: "（没有记录到用量）",
  usageHeader: "| 会话 | 档案 | 次数 | 输入 | 缓存写 | 缓存读 | 输出 | 上下文峰值 |",
  usageProfile: (profile: string, model: string) => `${profile}（${model}）`,
  usageLimited: "撞限额，换下一个档案",
  budgetNote: (peakK: number, budgetK: number, sessions: number) =>
    `上下文峰值约 ${peakK}k / ${budgetK}k，implement 用了 ${sessions} 次会话。`,
  overBudget: "\n\n⚠️ 超过上下文预算，考虑把同类议题切得更小。",
  tierFull: "完整测试",
  gateFailed: (out: string) => `❌ 门槛失败：\n\n\`\`\`\n${out}\n\`\`\``,
  gateFlaky: (tier: string, out: string) =>
    `typecheck 通过；⚠️ ${tier}有偶发失败，失败的文件单独重跑通过（沙箱内）。已自动新建议题来修（见 PR 评论）。\n\n\`\`\`\n${out}\n\`\`\``,
  gatePassed: (tier: string, out: string) => `typecheck 与${tier}通过（沙箱内）。\n\n\`\`\`\n${out}\n\`\`\``,
  browserNoResult: "（implementer 没有写 RESULT.md）",
  browserShots: (n: number) => `截图 ${n} 张，附在下面。`,
  // —— Browser check 一节的两个小标题（pr-body.ts 的 browserSection，#83） —— / The two sub-headings of the Browser check section (browserSection in pr-body.ts, #83)
  browserReviewerVerdict: "评审结论",
  browserSelfCheck: "implement 自评（RESULT.md）",
  browserNoReviewerVerdict: "评审没有给出逐条结论",
  revisions: (n: number) => `\n\n**reviewer 打回过 ${n} 次**（implementer 已按意见修改）：\n\n`,
  revisionN: (n: number) => `第 ${n} 次的意见`,
  noReviewSummary: "（reviewer 没有给出摘要）",

  // —— PR 评论 —— / PR comments
  prUpdated: "Sandcastle 更新了这个分支。",
  prUpdatedNotes: "Sandcastle 更新了这个分支（验收说明已更新）。",
  notMerged: (reason: string) => `没有自动合并：${reason}`,
  decisions: (n: number, issueId: string, label: string) =>
    `## 代拍板\n\nagent 按「必须停下 / 可以代拍板」的规则自己定了 ${n} 个设计决定，请事后确认（不同意就在 issue 上回复，确认后去掉 #${issueId} 的 \`${label}\`）：`,
  decisionN: (n: number) => `第 ${n} 个`,
  // 控制台人工决定评论的正文（#1003，ADR 0020；decision-options.ts 的 decisionCommentBody 拼）
  // Body of the console's decision comment (#1003, ADR 0020; built by decisionCommentBody in decision-options.ts)
  decideOption: (key: string) => `决定：${key}（经控制台）`,
  decideText: (text: string) => `决定：${text}（经控制台）`,
  reopened: "收到打回，这个议题重新进入 Sandcastle：implementer 会先处理这个 PR 上的意见。",
  flakyTicketsOpened: (tickets: string) => `门槛里的偶发失败已新建议题：${tickets}`,
  flakyDeferred: (files: string) =>
    `门槛里重跑才通过、报错只是超时或连接失败，7 天内第一次出现，只记进 .sandcastle/logs/flaky.json、不新建议题：${files}`,
  rebasedTypecheckOnly: (base: string, how: string, files: string) =>
    `Sandcastle 把分支 rebase 到最新的 ${base}（原来和它冲突，${how}；冲突文件：${files}）。rebase 后只跑了 typecheck（通过），**没有重跑测试**：PR 正文 Gate 里的测试结果是 rebase 之前的，合并前请判断是否要补跑。`,
  rebaseHowAgent: "冲突由 agent 处理",
  rebaseHowClean: "rebase 没有冲突",
  // rebase 补救 force-push 前在 PR 上发的 rebase-from 标记评论（#914，merge-flow.ts 的 pushAfterRebaseMark 发）：标记行不翻译
  // ——freshSendBacks（issue-lists.ts）按同一个 `<!-- sandcastle:rebase-from last=` 开头认，中英文都必须以它开头。
  // The rebase-from marker comment posted on the PR before a rebase rescue force-pushes (#914, via pushAfterRebaseMark in
  // merge-flow.ts): the marker line isn't translated — freshSendBacks (issue-lists.ts) matches the same
  // `<!-- sandcastle:rebase-from last=` prefix, so both languages must start with it.
  rebaseFromMarker: (last: string) =>
    `<!-- sandcastle:rebase-from last=${last} -->\nSandcastle 准备 rebase 并 force-push 这个分支；在这之前发的 \`/sandcastle\` 打回仍然有效。`,
  // 发不出标记就不 push（fail-closed）：没有标记，force-push 前发的打回会被当成旧信号漏掉（#914）。
  // No marker means no push (fail-closed): without one, send-backs posted before the force-push look stale and get missed (#914).
  reasonRebaseMarkFailed: (err: string) =>
    `rebase 补救前发不出 rebase-from 标记（${err}），为不漏掉 force-push 之前发的打回，这次没有 push，PR 留给你。`,
  parentClosed: (children: string) => `子议题 ${children} 都已关闭，Sandcastle 关闭父议题。`,
  // 父议题被拦下（子议题全关但场景/待办没核对过，#766）时留在 issue 上的评论：列出原因，说明补齐后下一轮自动关闭、或由人手动关闭。
  // The comment left on the issue when a parent is held (children all closed but the scenario/todos aren't checked yet, #766):
  // lists the reasons and says the parent auto-closes next pass once fixed, or a human can close it manually.
  parentHeld: (reasons: ParentHoldReason[]) =>
    [
      "子议题都已关闭，但关父议题前的核对没有全过，父议题先保持打开：",
      ...reasons.map((r) => {
        switch (r.kind) {
          case "noE2E":
            return "- `## Scenario` 一节里没有 `- **E2E**: #n` 行指向场景子议题；";
          case "e2eNotInSplit":
            return `- 场景子议题 #${r.n} 不在 \`## Split into\` 清单里；`;
          case "e2eNotClosed":
            return `- 场景子议题 #${r.n} 还没关闭；`;
          case "todo":
            return `- 还有未完成的待办：${r.line}；`;
        }
      }),
      "补齐后下一次调度会自动关闭这个父议题，也可以由人手动关闭。",
    ].join("\n"),
  // 合并成功后主动关议题的评论（#519）：`closes #n` 是 forge 异步关的，不再只依赖它。
  // The comment for closing a ticket proactively after its merge (#519): `closes #n` closes asynchronously on the forge, so don't rely on it alone.
  mergedClosed: (pr: string) => `PR ${pr} 已合并，Sandcastle 关闭本议题。`,
  // 合到集成分支（目标不是 baseBranch）时平台不按 `closes` 关议题：这条留言自己关，并指路上线要跑的 promote（#594、ADR 0016）。
  // Landing on an integration branch (a target other than baseBranch) means the forge won't close via `closes`: this comment closes the ticket itself and points at the promote needed to go live (#594, ADR 0016).
  mergedTo: (branch: string, pr: string) => `已合并到 \`${branch}\`（PR ${pr}），上线需 \`sandpipe promote ${branch}\`。`,
  // —— sandpipe promote 开的 PR（#586、ADR 0016）：标题与正文，正文由 promote.ts 的 promoteBody 组装。 ——
  // The PR sandpipe promote opens (#586, ADR 0016): title and body, the body assembled by promoteBody in promote.ts.
  promoteTitle: (branch: string, base: string) => `集成分支 ${branch} 合入 ${base}`,
  promoteTicketsHeading: "本分支合入的议题",
  promoteTicketLine: (id: string, title: string, pr: string) => `- #${id} ${title}（PR #${pr}）`,
  promoteNoTickets: "（没识别到合进这个分支的议题）",
  promoteCommits: (n: number, base: string) => `相对 \`${base}\` 共 ${n} 个提交。`,
  rebaseNoTextConflict: (integrity: string) => `（没有文本冲突，${integrity}分叉）`,
  rebasedMerged: (base: string) => `Sandcastle 把分支 rebase 到最新的 ${base}，门槛重跑通过后合并。`,

  // —— 留给人的原因（接在 notMerged 后面） —— / Reasons for leaving a PR to a human (appended after notMerged)
  reasonExternal: (verdict: string | undefined, gateOk: boolean) =>
    `这是外部 PR，Sandcastle 只负责修改，合并由人决定。reviewer 结论：${verdict}；门槛${gateOk ? "通过" : "没通过"}（见上面的评论）。`,
  reasonExternalConflict: (base: string, branch: string) => `\n\n⚠️ 分支和最新的 ${base} 有冲突，需要先把 ${branch} 合进来。`,
  reasonNotes: (problems: string) => `\n\n验收说明缺失或格式不对：${problems}（见 PR 正文的「验收说明」一节）。`,
  reasonReviseMax: (n: number) => `reviewer 打回 ${n} 次后仍有要改的问题（见最新的 Review）。`,
  reasonReviewerPr: "reviewer 认为需要人审（见 PR 正文的 Review）。",
  reasonGate: "typecheck 或完整测试没通过（见 PR 正文的 Gate）。",
  /**
   * 门槛失败后 fix（或 rebase 解冲突）改了代码，之后的复审没通过（re-review.ts）。
   * The re-review after a fix (or rebase conflict resolution) changed code didn't pass (re-review.ts).
   */
  reasonReReview: (kind: "fix" | "rebase", summary: string) =>
    `${kind === "fix" ? "fix 之后的复审没通过" : "rebase 解冲突之后的复审没通过"}：\n\n${summary}`,
  reReviewNoVerdict: "（复审没有输出结论，按不通过处理）",
  /** 复审前后 HEAD 不同或取不到：复审会话提交了改动，按不通过处理（#72）。 / HEAD differs or is unreadable before / after the re-review: the session committed changes, treated as not passing (#72). */
  reReviewCommitted: (before: string, after: string) =>
    `复审会话提交了改动（复审前 HEAD ${before || "取不到"}，复审后 ${after || "取不到"}）。复审只评不改，这些提交没经过门槛和评审，请人工检查或回退`,
  /** fix 前或 fix 后的 HEAD 取不到，没复审，留 PR（#73）。 / The HEAD before or after the fix was unreadable; not re-reviewed, PR left open (#73). */
  reasonHeadUnknown: "取不到 fix 前后的 HEAD，没法确定 fix 改了什么，未复审",
  /** 门槛「通过」只来自结果文件（podman 返回 125 / 255，#928）：文件可被门槛里的后台进程伪造，不自动合并。 / The gate's "pass" comes only from the result file (podman returned 125 / 255, #928): the file can be forged by a background process in the gate, so no auto-merge. */
  reasonGateUnverifiedPass: (podmanCode: number) =>
    `门槛命令的 podman exec 返回 ${podmanCode}（podman 自己的退出码），只有 worktree 下的门槛结果文件显示通过。结果文件可能被门槛里留下的后台进程伪造，这个「通过」没法确认，不自动合并。请人工确认门槛（比如本地重跑）后再合并`,
  /** rebase 前的分支范围取不到，复审没法对比，按不通过处理（#71）。 / The pre-rebase branch range is unreadable, so the re-review can't compare; treated as not passing (#71). */
  reReviewNoRange: "（取不到 rebase 前的分支范围，复审没法对比，按不通过处理）",
  /** 议题的 diff 改到了 protectedPaths 命中的文件（protected-paths.ts），逐条列出。 / The ticket's diff touches files matched by protectedPaths (protected-paths.ts), listed one by one. */
  reasonProtected: (hits: ProtectedHit[]) =>
    `改到了受保护路径（protectedPaths），需要人看过再合并：\n\n${hitLines(hits)}`,
  /** 议题的实现指引允许改的受保护路径，PR 正文 Protected paths 一节逐条列出（#76）。 / Protected paths the ticket's implementation guide allows, listed in the PR body's Protected paths section (#76). */
  protectedAllowed: (hits: ProtectedHit[]) => hitLines(hits, "（ticket allowed）"),
  /** 议题的放行项一个命中都没覆盖，附在留 PR 的原因后（#76）。 / The ticket's allowed entries that cover no hit, appended to the leave-for-human reason (#76). */
  protectedAllowedUnmatched: (entries: string[]) =>
    `\n\n议题的实现指引里这些 \`- **Protected**\` 放行项没匹配上任何命中的文件：${entries.map((e) => `\`${e}\``).join("、")}。路径要相对仓库根，目录以 \`/\` 结尾，文件要与 diff 里的完全相同。`,
  /** 指引列了 `- **Protected**` 但没人确认（没有有效的 allow-protected 标签），附在留 PR 的原因后（验收 H2）。 / The guide lists `- **Protected**` entries no human confirmed (no valid allow-protected label), appended to the leave-for-human reason (acceptance H2). */
  protectedNeedsLabel: (entries: string[], label: string) =>
    `\n\n议题的实现指引用 \`- **Protected**\` 列了 ${entries.map((e) => `\`${e}\``).join("、")}，但这只是声明，要有写权限的人确认才放行：看过后直接合并这个 PR；或者以后同类议题开工前由有写权限的人给议题打 \`${label}\`，就会自动合并。`,
  // 控制台放行受保护 PR 时留在 PR 上的评论（#1059，ADR 0018 / 0020）：写明打在哪个议题、只放行指引 Protected 列出的路径、不改合并条件。
  // The comment left on the PR when the console allows protected paths (#1059, ADR 0018 / 0020): it names the issue
  // that got the label, says only the guide's Protected paths are allowed, and that merge conditions are unchanged.
  allowProtectedPrComment: (issue: string, label: string) =>
    `经控制台放行：已给议题 #${issue} 打上 \`${label}\` 标签（有写权限的人在控制台确认）。只放行该议题实现指引 \`- **Protected**\` 列出的路径；合并条件不变：不会自动合并，也不会立刻重新过门槛。`,
  /** rebase 解冲突后新改到了议题放行的受保护路径，PR 补一条评论（#76）。 / Conflict resolution in the rebase touched new ticket-allowed protected paths; a PR comment reports them (#76). */
  protectedAllowedAfterRebase: (section: string) => `rebase 解冲突后新改到了议题放行的受保护路径：\n\n## Protected paths\n\n${section}`,
  /** 配了 protectedPaths 但取不到 diff，按命中处理（fail-closed）。 / protectedPaths is configured but the diff is unavailable; treated as a hit (fail-closed). */
  reasonProtectedUnknown: "取不到这个议题的 diff，无法判断是否改了受保护路径（protectedPaths），需要人看过再合并。",
  reasonAutoMergeOff: "项目配置 autoMerge: false（试跑期），reviewer 和门槛都通过，等人合并。",
  /**
   * 有开着的 main-broken 议题，其他议题留 PR（ADR 0007）。branch 给了写「集成分支 `A`」（#619、ADR 0016），不给时与原文案逐字相同。
   * An open main-broken ticket holds other tickets' PRs open (ADR 0007). With branch it says "integration branch `A`" (#619, ADR 0016); without it the wording stays byte-identical.
   */
  reasonMainBroken: (n: number, branch?: string) =>
    branch ? `集成分支 \`${branch}\` 上的兜底完整测试失败，等 #${n} 修好后再合并。` : `main 上的兜底完整测试失败，等 #${n} 修好后再合并。`,
  /** 列不出开着的 main-broken 议题时按有议题处理（fail-closed，ADR 0007）。 / When open main-broken tickets can't be listed, one is assumed (fail-closed, ADR 0007). */
  reasonMainBrokenUnknown: (err: string) => `查不到开着的 main-broken 议题（${err}），为安全起见不自动合并。`,
  /**
   * 议题带 human-merge 标签（labels.humanMerge，#641）：门槛、评审都过了也不自动合并，留给人合并。label 写实际标签名。
   * The ticket carries the human-merge label (labels.humanMerge, #641): even with the gate and review passed it isn't
   * auto-merged; a human merges it. label is the actual label name.
   */
  reasonHumanMerge: (label: string) => `议题带 \`${label}\` 标签，需要人合并；门槛、评审都已通过。`,
  /** 读不到议题的标签时按带标签处理（fail-closed，#641）。 / When the ticket's labels can't be read, the label is assumed (fail-closed, #641). */
  reasonHumanMergeUnknown: (err: string) => `读不到议题的标签（${err}），为安全起见不自动合并。`,
  /**
   * PR 带 human-merge 标签、议题上没有（#913）：人看 PR 时最自然是在 PR 上打标签，合并前重读 PR 的标签也生效。
   * label 写实际标签名。
   * The PR carries the human-merge label while the ticket doesn't (#913): the natural place for a human to put it is
   * the PR, and the labels re-read before merging honour that too. label is the actual label name.
   */
  reasonHumanMergePr: (label: string) => `PR 上有 \`${label}\` 标签，需要人合并；门槛、评审都已通过。`,
  /** 读不到 PR 的标签时按带标签处理（fail-closed，#913）。 / When the PR's labels can't be read, the label is assumed (fail-closed, #913). */
  reasonHumanMergePrUnknown: (err: string) => `读不到 PR 上的标签（${err}），为安全起见不自动合并。`,
  /**
   * PR 上有可信作者在分支最新提交之后发的 /sandcastle 打回（#913）：等 CI 期间发出的打回也挡住自动合并，交给
   * 下一轮调度开头的打回流程。login 是作者登录名。文案不能以 /sandcastle 开头——留 PR 的评论是宿主机身份发的，
   * 时间又晚于最新提交，会被下一轮当成打回、自己触发自己。
   * A trusted author sent the PR back with /sandcastle after the branch's latest commit (#913): one left while CI runs
   * blocks the auto-merge too, and the next pass's send-back flow takes over. login is the author's login. The copy
   * must not start with /sandcastle — the leave-PR comment is posted by the host identity after the latest commit, and
   * the next pass would read it back as a send-back, triggering itself.
   */
  reasonSendBack: (login: string) => `PR 上有可信作者 ${login} 在最新提交之后发的 \`/sandcastle\` 打回，不自动合并，下一轮按打回流程处理。`,
  /** 读不到 PR 上的打回信号时按有信号处理（fail-closed，#913）。 / When the send-back signals on the PR can't be read, a signal is assumed (fail-closed, #913). */
  reasonSendBackUnknown: (err: string) => `读不到 PR 上的打回信号（${err}），为安全起见不自动合并。`,
  // —— PR 验收通过后的自动合并（merge-checks.ts 的 prAutoMergeBlock / prHumanMergeHold，#662；发给 PR 的留人评论） —— / The auto-merge after a passing PR acceptance (merge-checks.ts's prAutoMergeBlock / prHumanMergeHold, #662; the hold comments posted to the PR)
  /** 项目没开自动合并（默认关，ADR 0017）。 / Auto-merge is off (default, ADR 0017). */
  reasonPrAutoMergeOff: "项目配置 autoMerge: false，PR 验收通过也不自动合并，等人合并。",
  /** 结论不是「合并」（留给人 / 打回的结论也会走到这里）。 / The verdict isn't merge (a human / send-back verdict lands here too). */
  reasonPrNotMerge: "PR 验收结论不是「合并」，不自动合并。",
  /** 没有合并依据：关联议题没有验收标准、正文也为空。 / No merge basis: no linked ticket's acceptance criteria and an empty body. */
  reasonPrNoBasis: "PR 没有关联议题的验收标准、正文也为空，合并依据只有 PR 自己的声称，留给人判断。",
  /** 依赖 / lockfile 检查没有记录（没检查过，fail-closed，#660 的约定）。 / The dependency / lockfile check has no record (never checked, fail-closed, #660's agreement). */
  reasonPrHumanMergeUnchecked: "这条验收结论没有依赖 / lockfile 检查的记录（检查没跑过或是旧记录），为安全起见不自动合并。",
  /** 依赖 / lockfile 有变化或 audit 未过（#718、#719，paths 逐个列出）。 / Dependency / lockfile changes or a failed audit (#718, #719; paths listed one by one). */
  reasonPrHumanMerge: (paths: string[]) => `PR 改了依赖 / lockfile 或 audit 没过（${paths.map((p) => `\`${p}\``).join("、")}），不自动合并，留给人。`,
  /** 合并前核对的头提交不是验收时的那个（钉 head SHA，#662 decided 第 2 条）。 / The head checked before merging isn't the accepted one (pinned head SHA, #662 decision 2). */
  reasonPrHeadMoved: "PR 的头提交不是验收时的那个（验收后可能又推了新提交），这次不合并，下一轮对新提交重新验收。",
  /** 关联议题已关闭、平台看不到已关闭议题的标签（fail-closed，#662 decided 第 3 条；外面由 reasonHumanMergeUnknown 包成完整原因）。 / A linked ticket is closed and the platform hides closed tickets' labels (fail-closed, #662 decision 3; reasonHumanMergeUnknown wraps it into the full reason outside). */
  reasonPrLinkedClosed: (n: number) => `关联议题 #${n} 已关闭，平台上看不到已关闭议题的标签，无法确认它没带 human-merge 标签`,
  /** 验收流程的 rebase 回调永远失败：外部 PR 的分支不 force-push（ADR 0017「验收对象」）。 / The acceptance flow's rebase callback always fails: an external PR's branch is never force-pushed (ADR 0017 "acceptance target"). */
  reasonPrNoRebase: "PR 验收流程不做 rebase 补救（外部 PR 的分支不 force-push），合并失败留给人处理。",
  /** forge 没实现 prLabels，PR 验收按需人合并处理（fail-closed，和 humanMergeGate 的跳过不同）。 / The forge doesn't implement prLabels; PR acceptance treats it as needing a human merge (fail-closed, unlike humanMergeGate's skip). */
  reasonPrLabelsMissing: "forge 没实现 prLabels（读不到 PR 的实时标签）",
  reasonBrowser: (problems: string) => `改了页面，浏览器验收不满足自动合并的条件：${problems}（见 PR 正文的 Browser check 一节）。`,
  reasonNoBrowserConfig:
    "改了页面、本项目没配浏览器验收，不能自动合并。补法：重跑 onboard 让它写「浏览器验收」一节，或者在 `.sandcastle/PROJECT.md` 里手动加 `## 浏览器验收`（怎么准备数据、在后台起 dev server、登录、查日志），再按需配 `browser.pagePaths`；改完重启 Sandcastle。",
  // —— 浏览器验收缺什么（browser-gate.ts，接在 reasonBrowser 里） —— / What the browser check is missing (browser-gate.ts, inside reasonBrowser)
  browserNotDone: "改了页面但没做浏览器验收（worktree 里没有 `.browser-check/`）",
  browserNoShots: "没有截图",
  browserNoResultFile: "没有 RESULT.md",
  browserFailedItems: (lines: string[]) => `RESULT.md 有没通过的项（❌ / ⚠ / 未验）：${lines.map((l) => `「${l}」`).join("、")}`,
  browserMissingShots: (names: string) => `RESULT.md 引用的截图不存在：${names}`,
  browserTagNotDone: (tag: string) => `review 的 browser-check 是 \`${tag}\`，不是 done`,
  browserNoTag: "review 没有给出 browser-check（要求是 done）",
  browserNoVerdict: "review 给了 browser-check done，但没有逐条的 browser-verdict",
  browserVerdictFailed: (lines: string[]) => `评审自己看截图有没通过的步骤：${lines.map((l) => `「${l}」`).join("、")}`,
  browserStale: (files: string) => `验收之后 revise / fix 改了页面，截图已过期：${files}`,
  browserStaleUnknown: "取不到浏览器验收时的提交或之后的 diff，无法判断截图是否过期",
  // —— PR 验收结论的浏览器判定（browser-gate.ts 的 withBrowser，报告「浏览器验收」节的结论句与条目；写给验收报告，
  // 不复用 reasonBrowser / reasonNoBrowserConfig——它们写给议题、指回 PR 正文） —— / The browser verdict of the
  // acceptance verdict (withBrowser in browser-gate.ts: the conclusion sentence and entries of the report's browser-check
  // section; written for the acceptance report, not reusing reasonBrowser / reasonNoBrowserConfig — those address the
  // ticket and point back to the PR description)
  acceptBrowserRevise: "浏览器验收没通过，打回。",
  acceptBrowserHuman: "浏览器验收没法判定（产物不全或环境起不来），留给人。",
  acceptBrowserShots: "截图（本地产物）：",
  acceptBrowserNoConfig:
    "本项目没配浏览器验收（PROJECT.md 没有「浏览器验收」一节），改页面的 PR 留给人。补法：重跑 onboard 让它写这一节，或在 `.sandcastle/PROJECT.md` 里手动加 `## 浏览器验收`。",
  acceptBrowserEnvError: (e: string) => `浏览器验收环境起不来：${e}`,
  /**
   * verify 没有得出通过结论（main.ts 的 land 并进浏览器验收的 block，#775）：用完轮数仍有未过项、会话没收尾
   * （RESULT.md 可能还是全 ✅，这个缺口 browser-gate 看不到），或恢复的评审标记里缺这个结论；需要人看截图和结论后合并。
   * verify ended without a passing verdict (merged into the browser-check block by land in main.ts, #775): rows still
   * failing after the rounds ran out, the session never finished (RESULT.md may still be all ✅ — a gap browser-gate
   * can't see), or the resumed review marker lacks this verdict; a human checks the screenshots and verdict, then merges.
   */
  reasonVerifyNotFinished: "verify（浏览器验收）没有得出通过结论（用完轮数仍有未过项、会话没收尾，或恢复的评审标记里缺这个结论），需要人看截图确认后合并",
  /** rebase 解冲突改到了页面，不 push、留 PR（#58）。 / Resolving rebase conflicts touched pages; not pushed, PR left open (#58). */
  reasonBrowserStaleAfterRebase: (files: string | undefined) =>
    files ? `rebase 解冲突改了页面，截图已过期，需要人重新验收：${files}` : "rebase 解冲突后取不到 diff，无法判断是否改了页面，按截图已过期处理，需要人重新验收。",
  // —— 议题里缺 Browser check 的提示（pr-body.ts 的 browserSection、land 的 PR 评论） —— / Notice for a ticket without a Browser check (browserSection in pr-body.ts, the PR comment in land)
  browserNoTicketCheck:
    "⚠️ 改了页面，但议题里没有 Browser check，建议补 prep 规则：prep 写实现指引时，改页面的议题要加 `- **Browser check**` 一项（以什么角色打开哪个页面、做什么、应该看到什么）。",
  reasonMergeFailed: (out: string, retry: string) => `合并失败：${out}\n\nrebase 后重试也没成：${retry}`,
  reasonBranchProtection: (out: string) =>
    `门槛已通过，但仓库的分支保护不让 Sandcastle 合并（要求审批、必需检查或合并队列等）。请人合并，或调整分支保护 / 配置里的 \`mergeRequires\`。gh 的报错：${out}`,
  reasonChecksFailed: (list: string) =>
    `门槛已通过，但 PR 上的检查没通过，没有合并。合并条件是门槛加 forge 检查都通过；CI 本身不可靠时，可以在配置里设 \`mergeRequires: { checks: "none" }\` 只看门槛。没通过的检查：\n\n${list}`,
  // 外部额度文案（#392）：写明不是代码失败并给下一步；必须带上检查 description 的原文，失败事件靠它命中
  // EXTERNAL_QUOTA 归 external quota，不能删（也别写进 SIGINT 一类会被更早规则截走的字样）。
  // forge 限流（#392 的合并分支）不再留 PR，没有文案了：merge-flow 抛出限流错误交给 untilForgeQuota 等待（#871）。
  // The external-quota copy (#392): it says it's not a code failure and gives the next step; the check description
  // must ride along verbatim — the failure event keys on it to hit EXTERNAL_QUOTA — so it can't be dropped (and must
  // not carry wording like SIGINT that an earlier rule would capture). A forge rate limit (#392's merge branch) no
  // longer leaves a PR, so it has no copy: merge-flow throws the quota error for untilForgeQuota to wait out (#871).
  reasonChecksQuota: (list: string) =>
    `门槛已通过，但 PR 上的检查因 GitHub Actions 额度或付款问题没跑成——这是外部额度问题，不是代码失败，没有合并。下一步：到仓库或组织的 Settings → Billing 提高 Actions 额度或等额度重置，之后用 sandpipe retry 重跑，或人工合并 PR。没跑成的检查（原始报错）：\n\n${list}`,
  // #1099：这里只拿得到检查列表和分钟数，区分「检查在排队」要改受保护的 merge-checks / gitlab forge，所以
  // 无条件补上「可能没有可用的 Runner」一句，措辞保持中性（排队超时最常见的成因就是没有在线 Runner）。
  // #1099: only the check list and the minutes reach this function; telling "queued" apart would touch the
  // protected merge-checks / gitlab forge, so the "no available runner" sentence rides along unconditionally,
  // worded neutrally (a missing online runner is the most common cause of a queued-to-timeout wait).
  reasonChecksTimeout: (list: string, minutes: number) =>
    `门槛已通过，但等了 ${minutes} 分钟 PR 上的检查还没跑完，没有合并。合并条件是门槛加 forge 检查都通过；CI 本身不可靠时，可以在配置里设 \`mergeRequires: { checks: "none" }\` 只看门槛；可能没有可用的 Runner（GitLab 项目可运行 \`sandpipe runner setup\`）。还在跑的检查：\n\n${list}`,
  rebasedForHuman: (base: string) => `\n\n分支和最新的 ${base} 冲突，已 rebase，只重跑了 typecheck（通过），没有重跑测试。`,
  rebaseForHumanFailed: (base: string, reason: string) => `\n\n⚠️ 分支和最新的 ${base} 冲突，自动 rebase 没成：${reason}`,

  // —— rebase 失败的原因 —— / Reasons a rebase failed
  rebaseExternal: (branch: string) => `外部 PR 的分支 ${branch} 不由 Sandcastle rebase 或合并。`,
  rebaseNotBehind: (base: string) => `分支已经包含最新的 ${base}，失败不是冲突造成的，需要人看。`,
  rebaseAgentFailed: "agent 没能解决 rebase 冲突（原因见 issue 评论）。",
  rebaseStillBehind: (base: string) => `处理后分支仍不在 ${base} 之上。`,
  rebaseStillBroken: (broken: string) => `处理后仍然${broken}。`,
  rebaseTypecheckFailed: (out: string) => `rebase 后 typecheck 失败：\n\n\`\`\`\n${out}\n\`\`\``,
  rebaseGateFailed: (out: string) => `rebase 后门槛失败：\n\n\`\`\`\n${out}\n\`\`\``,
  rebaseMergeFailed: (out: string) => `rebase 并通过门槛后仍合并失败：${out}`,

  // —— PR 验收冲突补救（#745，ADR 0017）的原因与评论 —— / Reasons and the comment for the PR-acceptance conflict remedy (#745, ADR 0017)
  remedyDiverged: (branch: string, remote: string) =>
    `本地分支 ${branch} 和 ${remote}/${branch} 分叉了（上一次补救的回退没成？），请人处理后再跑。`,
  remedyAhead: (branch: string, remote: string) =>
    `本地分支 ${branch} 领先 ${remote}/${branch}（有没推上去的提交），补救不会带着它们走——复审看不到普通提交，等于未经复审就推；请人处理后再试。`,
  remedyBadBranch: (branch: string) => `分支名以 - 开头（${branch}），拒绝补救。`,
  remedySyncFailed: (detail: string) => `补救前同步本地分支失败：${detail}`,
  remedyUnresolved: (detail: string) => `解冲突的会话没能完成合并：${detail}`,
  remedyMergeHeadLeft: "合并结束后 MERGE_HEAD 仍在（或查不到已清掉），合并没有干净完成。",
  remedyNotAncestor: (base: string) => `合并后 base（${base}）不是分支头的祖先，合并结果不对。`,
  remedyReReview: (summary: string) => `补救合并后的复审没通过：${summary}`,
  remedyPushRejected: (out: string) => `推送补救的合并结果被拒：${out}`,
  remedyUnexpected: (detail: string) => `补救流程意外失败：${detail}`,
  remedyComment: (reason: string) =>
    `这个 PR 和最新的 base 冲突，自动把 base 合进分支的补救没成：\n\n${reason}\n\n请把 base 合进分支、解决冲突后用普通 push 推上来（不要 force）；推上来后 Sandcastle 会重新验收这个 PR。`,
  integrityName: "一致性检查",
  integrityBroken: "一致性检查没通过",

  // —— issue 评论：停下 / 退回 —— / Issue comments: stop / send back
  stuck: (reason: string) => `Sandcastle 停下了：${reason}`,
  // #1220：出错停下的卡住在收件箱行内的短归类（「卡住 #n（沙箱出错）」），控制台按停下评论的开头认归类。 / #1220: the inbox row's short categories for tickets stuck on an error ("stuck #n (sandbox error)"); the console classifies by the stop comment's opening.
  stuckCategorySandbox: "沙箱出错",
  stuckCategoryPodman: "podman 连不上",
  stuckCategoryGate: "门槛服务连不上",
  stuckCategoryLand: "落地出错",
  stuckCategoryDecision: "要人拍板",
  stuckCategoryService: "服务容器停了",
  stuckCategoryUnreachable: "服务不可达",
  stuckCategoryAuth: "认证失效",
  stuckCategoryIdle: "agent 空闲超时",
  stuckCategoryBudget: "花费超限",
  stuckCategoryBlocker: "依赖没就绪",
  stuckCategoryIncomplete: "没跑完",
  stuckCategoryNoChange: "没有改动",
  missingBlocker: (blockers: string, stuckLabel: string) =>
    `\`## Blocked by\` 里的 ${blockers} 在本仓库查不到（议题号写错，或者是从别的仓库复制来的）。改正 Blocked by 或者删掉这一行，然后去掉 ${stuckLabel} 就能继续。`,
  blockerOnOtherBranch: (blocker: string, mergedOn: string, target: string, stuckLabel: string) =>
    `依赖 ${blocker} 合在 \`${mergedOn}\` 上，本议题目标是 \`${target}\`，本议题的分支上看不到它的改动。等它进了 \`${target}\` 或 baseBranch（比如用 \`sandpipe promote ${mergedOn}\` 合进 main）之后，去掉 ${stuckLabel} 就能继续。`,
  untrustedAuthor: (login: string, triage: string, trusted: string) =>
    `这个议题的作者 @${login} 对本仓库没有写权限，Sandcastle 不会 prep 或实现它。有写权限的人看过、确认可以交给 Sandcastle 后，打上 \`${trusted}\`、去掉 \`${triage}\` 就会照常调度。`,
  untrustedLabelActor: (num: number, triage: string, trusted: string) =>
    `  跳过 #${num}：\`${trusted}\` 标签不是宿主机身份或有 admin / write 权限的人打的，打 \`${triage}\` 等人确认`,
  skipNeedsTriage: (num: number, triage: string) =>
    `  ⏭ 跳过 #${num}：带 \`${triage}\` 标签（作者不可信，等人确认），不 prep、不调度`,
  skipStuck: (num: number, stuck: string) =>
    `  ⏭ 跳过 #${num}：带 \`${stuck}\` 标签（卡住了，等人处理），不 prep、不调度`,
  skipUntrustedPlan: (num: number, trusted: string) =>
    `  ⏭ 跳过 #${num}：plan 判作者不可信（没有 \`${trusted}\` 标签，或标签不是宿主机身份 / 有写权限的人打的），不开工`,
  skipCancelled: (num: number) =>
    `  ⏭ 跳过 #${num}：本地交付记录是已取消，不开工（重试或恢复后记录被换掉才再调度）`,
  untrustedLabelComment: (triage: string, trusted: string) =>
    `这个议题的 \`${trusted}\` 标签不是宿主机身份（运行流水线的登录名）或有 admin / write 权限的人打的，Sandcastle 不会 prep 或实现它。有写权限的人看过、确认可以交给 Sandcastle 后，去掉 \`${trusted}\` 再由本人重新打上、并去掉 \`${triage}\`，就会照常调度。`,
  needsTriageLabelDesc: "议题的作者没有写权限，等有写权限的人确认",
  allowProtectedLabelDesc: "有写权限的人确认指引里列的受保护路径可以自动合并",
  trustedLabelDesc: "有写权限的人确认过这个议题可以交给 Sandcastle",
  sandboxError: (err: string) => `沙箱出错：${err}`,
  serviceDown: (container: string, stuckLabel: string) =>
    `测试服务容器 \`${container}\` 没在运行（被外部停掉或删掉），这个议题用不了它的服务，不是代码问题。Sandcastle 已尝试重新启动它并重跑，仍不成功：停掉这次 run 再重新启动会重建服务，然后去掉 ${stuckLabel}。`,
  sandboxGone: (line: string, stuckLabel: string) =>
    `${line}。沙箱容器在运行中被外部停掉或删掉（podman kill / rm、Podman 虚拟机重启或资源回收），不是代码问题。Sandcastle 已新建沙箱自动重跑 3 次，仍然被停：确认没有别的东西在停容器后，去掉 ${stuckLabel} 再运行。`,
  worktreeRace: (line: string, stuckLabel: string) =>
    `沙箱创建时其他 worktree 被删除（竞态），已重试 3 次：${line}。不是代码问题：起沙箱时上游会把仓库里其他 worktree 的文件逐个挂进容器，某个 worktree 在 podman run 之前被删掉、挂载源不存在就失败；重跑会重新列 worktree。确认没有别的东西在删 worktree 后，去掉 ${stuckLabel} 再运行。`,
  runTimeout: (reason: string, stuckLabel: string) =>
    `${reason}，按卡住处理（RunTimeout）。时长限制在 \`.sandcastle/sandcastle.config.ts\` 的 \`runPolicy.timeouts\` 里；确实需要更久就调大对应一项，然后去掉 ${stuckLabel} 再运行。`,
  resourceLimit: (line: string, stuckLabel: string) =>
    `${line}，按卡住处理（资源超限，不进 fix）。超限的是哪一项见上面那一行；证据在 \`.sandcastle/logs/events.jsonl\` 和 \`.sandcastle/logs/errors.log\`。确实需要更多资源就调大 \`.sandcastle/sandcastle.config.ts\` 里 \`runPolicy.resources\`（或 \`runPolicy.timeouts\`）的对应一项，然后去掉 ${stuckLabel} 再运行。`,
  podmanDown: (err: string) => `podman 连不上（重试多次仍失败）：${err}`,
  gateEnvDown: (line: string, stuckLabel: string) => `门槛依赖的服务连不上（\`${line}\`），重试用完仍未恢复。先把服务起来，再去掉 ${stuckLabel}。`,
  // S07c（#316）：沙箱内可达检查的失败文案，ECONNREFUSED 是门槛环境类错误（GATE_ENV_DEFAULT）的既有标记，即使 stderr 为空也要带上——
  // 让这条错误走「服务连不上」的同一条重跑路径、不进 fix 会话；en 版是 Messages 的键、类型自动对齐。
  // S07c (#316): the in-sandbox reachability check's failure text; ECONNREFUSED is the existing marker for gate environment errors (GATE_ENV_DEFAULT) and is kept even when stderr is empty — the error then takes the same rerun path as any unreachable gate service and never opens a fix session; the en entry is a Messages key with its types aligned automatically.
  serviceUnreachable: (targets: string) => `服务不可达（在沙箱内连不上服务的 host:port，ECONNREFUSED）：${targets}`,
  authExhausted: (line: string, stuckLabel: string) =>
    `连续 3 次撞上认证失效、凭据一直没换（\`${line}\`）。这不是代码的问题：换好凭据（Claude 档案用 claude setup-token 生成新 token 填进 \`.sandcastle/.env\`，别家换 .env 里的 key）后去掉 ${stuckLabel}，议题会在原分支上重跑。`,
  agentIdleTimeout: (seconds: number, stuckLabel: string) =>
    `agent 连续 ${seconds} 秒没有输出，按卡住处理（AgentIdleTimeoutError）。如果测试或构建本来就要跑这么久，在 \`.sandcastle/sandcastle.config.ts\` 里调大 \`agentIdleTimeoutS\`（现在是 ${seconds}），然后去掉 ${stuckLabel} 再运行。`,
  ticketBudget: (used: string, limit: string, stuckLabel: string) =>
    `这个议题已经用掉 ${used} 个 token，达到 \`spendLimit.ticketTokens\` 的上限 ${limit}，不再开新的会话。先在 \`.sandcastle/sandcastle.config.ts\` 里调大 \`spendLimit.ticketTokens\` 再去掉 ${stuckLabel}；不调大的话，去掉标签后下一个会话会马上再次停下。`,
  pushedTo: (branch: string) => `已有的提交推到了分支 \`${branch}\`。`,
  pushedHere: "已有的提交推到了这个分支。",
  notPushed: "提交没能推上去，留在宿主机的本地分支上。",
  needsDecision: (budget: string, pushed: string, stuckLabel: string) =>
    `implementer 遇到必须由人拍板的设计决定（见上面 implementer 的评论）。${budget}${pushed}拍板后在议题上回复，去掉 ${stuckLabel} 即可接着跑。`,
  reprepFailed: (max: number, budget: string) =>
    `重新准备过一次，${max} 次会话内仍没有完成（见上面 implementer 的评论）。${budget} 请人看一下议题怎么拆。`,
  externalIncomplete: (branch: string, max: number, budget: string, pushed: string) =>
    `在外部 PR 的分支 \`${branch}\` 上 ${max} 次会话内没有改完（见上面 implementer 的评论）。${budget}${pushed}`,
  reprep: (max: number, budget: string, stuckLabel: string) =>
    `${max} 次会话内没有完成。${budget} 下次调度时 prep 会按上面 implementer 的进度评论重新准备：指引不对就重写，议题太大就把没完成的验收标准拆成子议题。再没做完就打 ${stuckLabel}。`,
  reprepCommits: (branch: string, log: string) => `\n\n分支 \`${branch}\` 上已有的提交：\n\n${log}`,
  /** prep 写坏正文后控制器的恢复评论（#883）：lost 列出丢掉的 `## ` 标题（正文变空时为空），恢复快照、去掉 prepped、下一轮重新 prep。 / The controller's restore comment after prep broke the body (#883): lost lists the dropped `## ` headings (empty for an emptied body); snapshot restored, prepped removed, prepped again next pass. */
  prepBodyRestored: (lost: readonly string[], preppedLabel: string) =>
    lost.length === 0
      ? `prep 把议题正文写成了空（gh 失败时重定向先建了空文件），已恢复成 prep 开始前的快照，并去掉了 ${preppedLabel}，下一轮调度会重新 prep。`
      : `prep 把议题正文写坏了：丢了 ${lost.map((h) => `\`## ${h}\``).join("、")}。已恢复成 prep 开始前的快照，并去掉了 ${preppedLabel}，下一轮调度会重新 prep。`,
  // 认领 / 释放（#370、ADR 0014）：随隐藏标记一起发的人能读懂的说明；claimTaken 是控制进程的终端日志。
  // Claim / release (#370, ADR 0014): the human-readable note posted with the hidden marker; claimTaken is the controller's terminal log.
  claimed: "本机认领了这个议题，马上开工；范围重叠的其他控制进程会跳过它（ADR 0014）。结束时再发一条释放评论。",
  claimTaken: (id: string, by: string) => `  ⏸ #${id} 已被 ${by} 认领，跳过`,
  released: "本机已释放这个议题的认领，其他控制进程可以接手。",
  // 接手（#404）：认领排在别人的过期认领后面时，随代发的 release 一起发的说明。
  // Takeover (#404): the note posted with the release-on-their-behalf when our claim lands behind someone's expired one.
  claimTakenOver: (by: string, at: string) =>
    `本机接手了这个议题：${by} 在 ${at} 发的认领已过期（ADR 0014），本机代为释放后开工，接着远端分支续跑、不重开 PR（#404）。`,
  // 重复新建议题去重（#405、ADR 0014 决定 3A）：关掉号大的同类议题时随评论发的说明。
  // Duplicate-ticket dedup (#405, ADR 0014 decision 3A): the note posted when closing a higher-numbered duplicate.
  duplicateOf: (n: string) => `与 #${n} 重复，保留号小的那个。`,
  noChange: (base: string, budget: string, stuckLabel: string) =>
    `implementer 认为这个议题已经做完，但分支相对 \`${base}\` 没有任何文件改动，所以没有开 PR（要求的改动可能已经在 \`${base}\` 上了，见上面 implementer 的评论）。${budget} 确认无需改动就关掉这个议题；要改的话在议题上写明，去掉 ${stuckLabel} 重跑。`,
  reprepNoCommits: "\n\n分支上还没有提交。",
  reprepNotPushed: "\n\n（分支没能推到远端，下一轮会在本地的同名分支上接着做。）",
  landError: (branch: string, reason: string, stuckLabel: string) =>
    `Sandcastle 停下了：落地（push / 开 PR / 合并）出错，本地分支 \`${branch}\` 保留。\n\n\`\`\`\n${reason}\n\`\`\`\n\n处理后去掉 ${stuckLabel} 再运行。`,
  limitedWaiting: (phase: string, profiles: readonly string[], until: string, mark: string) =>
    `⏸ 阶段 ${phase} 的档案（${profiles.map((p) => `\`${p}\``).join("、")}）都撞上了用量限额，预计 ${until}（运行 Sandcastle 那台机器的本地时间）恢复后接着跑，不用处理。\n\n${mark}`,

  // —— 偶发失败与 main 兜底 —— / Flaky failures and the fallback run on main
  flakyLabelDesc: "偶发失败的测试（Sandcastle 门槛自动新建议题）",
  mergingLabelDesc: "Sandcastle 已开 PR、门槛已过，在等检查 / 合并（中断重启后接着等，不重新实现）",
  waitingMainLabelDesc: "被 main-broken 挡住留 PR 的议题；main 修好后自动 rebase 重跑门槛再合并（脚本自动建标签）",
  reviewedLabelDesc: "Sandcastle 评审已通过、正在跑门槛（中断重启后分支没变就直接跑门槛，不重新实现）",
  reviewedNote: (sha: string) =>
    `✅ 评审已通过（分支 HEAD \`${sha.slice(0, 12)}\`），接下来跑门槛。进程中断重启后分支没变就直接跑门槛，不重新实现和评审。`,
  deliveryStartNote: (id: string) =>
    `🚚 交付 \`${id}\` 开始：实现 → 评审 → 门槛 → 落地。控制进程中断后重启会接着这条交付做（交付标记，ADR 0009）。`,
  deliveryEndNote: (id: string, outcome: "ok" | "failed") =>
    outcome === "ok"
      ? `🏁 交付 \`${id}\` 结束：已落地（合并或留给人审）。这个议题下次开工时从一条新交付开始。`
      : `⛔ 交付 \`${id}\` 结束：这次没有走完（失败或退回重新准备）。这个议题下次开工时从一条新交付开始。`,
  flakySeen: (issueId: string, pr: string) => `#${issueId} 的门槛（PR #${pr}）`,
  flakyEnv: (others: string[], load: string, cores: number) =>
    `新建议题时：同时在做的议题 ${others.length ? others.join("、") : "无"}；宿主机 1 / 5 / 15 分钟负载 ${load}（${cores} 核）。`,
  flakyPriorItem: (at: string, issue: string, file: string) => `${at}Z #${issue} 的门槛（\`${file}\`）`,
  flakyPrior: (items: string[]) => `7 天内之前的出现：${items.join("；")}。`,
  flakyAgain: (seen: string, files?: string) => (files ? `又出现一次：${seen}，这次失败的文件：${files}。` : `又出现一次：${seen}。`),
  flakyFirstFailure: "第一次的失败：",
  flakyTitle: (file: string, n: number) => `偶发失败：${file}${n > 1 ? ` 等 ${n} 个文件` : ""}`,
  mainBrokenLabelDesc: "main 上的兜底完整测试失败（Sandcastle 自动新建议题，调度时排最前）",
  // `branch:<分支名>` 标签的说明（集成分支自己的 main-broken 议题第一次开出来时顺带建标签，#603）。
  // The description of a `branch:<name>` label (created on demand when a branch's own main-broken ticket is first opened, #603).
  branchLabelDesc: (branch: string) => `议题的目标分支是集成分支 \`${branch}\`（branch:<分支名> 标签决定修复议题自动以它为目标）`,
  syncConflictLabelDesc: "集成分支同步 baseBranch 冲突，需人工合并解决（Sandcastle 自动新建议题）",
  // 同步冲突议题（#605）：正文第一行放去重标记（hasOpenSyncConflict 按它判断同分支是否已有议题），然后写分支、
  // base、冲突文件和人工解决步骤。
  // The sync-conflict ticket (#605): the body opens with the dedup marker (hasOpenSyncConflict uses it to tell
  // whether the branch already has an open ticket), then names the branch, the base, the conflicting files and
  // the manual resolution steps.
  syncConflictTitle: (branch: string, base: string) => `集成分支 \`${branch}\` 合并 \`${base}\` 有冲突，需人工解决`,
  syncConflictBody: (branch: string, base: string, files: string[], marker: string) =>
    [
      marker,
      `自动同步时集成分支 \`${branch}\` 合并 \`${base}\` 有冲突，未推送，需要人工解决。`,
      "", "## 冲突文件", "",
      ...(files.length > 0 ? files.map((f) => `- \`${f}\``) : ["- （未取到冲突文件列表）"]),
      "", "## 怎么解决", "",
      `1. 在集成分支 \`${branch}\` 上执行 \`git merge <remote>/${base}\`（remote 通常是 origin）`,
      "2. 解决上面的冲突文件，提交合并",
      "3. 推送集成分支后关闭本议题；下次调度发现同一冲突还在、本议题又关着时会重新开一个议题",
    ].join("\n"),
  /** 恢复后 rebase 失败时的 PR 评论：branch 给了写「集成分支 `A`」（#619），不给时与原文案逐字相同。 / The PR comment when the resume's rebase fails: with branch it says "integration branch `A`" (#619); without it the wording stays byte-identical. */
  mainFixedRebase: (branch?: string) =>
    branch
      ? `集成分支 \`${branch}\` 的兜底完整测试已修好，rebase 到最新的 ${branch} 后重跑门槛再合并`
      : "main 兜底测试已修好，rebase 到最新 main 后重跑门槛再合并",
  // 兜底相关文案的 branch 参数只在非 baseBranch 时给（ADR 0016）：给了把「main」写成「集成分支 `A`」，不给时与原来的文案逐字相同。
  // The branch argument of the fallback messages is given only for a non-base branch (ADR 0016): with it "main" becomes "integration branch `A`"; without it the wording stays byte-identical to before.
  mainBrokenAgain: (short: string, summary: string, branch?: string) =>
    branch ? `集成分支 \`${branch}\`（${short}）上的兜底完整测试又失败了：\n\n${summary}` : `main（${short}）上的兜底完整测试又失败了：\n\n${summary}`,
  mainBrokenTitle: (short: string, branch?: string) =>
    branch ? `集成分支 \`${branch}\` 上的兜底完整测试失败（${short}）` : `main 上的兜底完整测试失败（${short}）`,
  mainBrokenNoHistory: "（之前没有通过记录，下面是最近 20 个提交）",

  // —— 默认的自动新建议题正文（项目配置 texts 可以整份替换） ——
  // Default bodies for auto-opened tickets (the project config's texts can replace them wholesale)
  flakyIssueBody: (list: string, seen: string, env: string, prior: string, summary: string) =>
    [
      `${list} 在 ${seen}的测试里失败，单独重跑通过。`,
      "", env, ...(prior ? ["", prior] : []),
      "", "## 第一次的失败", "", summary, "",
      "## 怎么修", "",
      "先有一条能让它稳定变红的命令，再改。复现不了就照摘要从代码推断原因，并在提交信息里写明推断依据。",
      "",
      "## Acceptance criteria", "",
      "- [ ] 失败原因写进提交信息（复现命令，或推断的依据）",
      `- [ ] 修复后复现命令变绿、${list} 单跑通过；根因已被别的提交修掉时只核实、不改代码`,
      "- [ ] 不放宽全局超时，不删除或改弱断言",
    ].join("\n"),
  mainBrokenIssueBody: (sha: string, summary: string, commits: string, branch?: string) => {
    // base 就叫 main、集成分支带名字（ADR 0016）。 / Base is plain "main", an integration branch is named (ADR 0016).
    const at = branch ? `在集成分支 \`${branch}\` 的` : "在 main 的";
    const on = branch ? `在集成分支 \`${branch}\` 上` : "在 main 上";
    const into = branch ? `进集成分支 \`${branch}\` 的` : "进 main 的";
    return [
      `Sandcastle ${at} \`${sha}\` 上跑兜底完整测试（\`GATE_FULL=1\`），没通过。`,
      "按依赖选测试的议题只跑一部分测试；这里失败说明要么依赖图漏选了，要么两个各自通过的议题合在一起才出问题。",
      "", "## 失败摘要", "", summary, "",
      `## 上次兜底通过以来${into}提交`, "", "```", commits, "```", "",
      "## Acceptance criteria", "",
      `- [ ] 失败的测试文件${on}单跑通过；原因（哪个提交引入、为什么）写进提交信息`,
      "- [ ] 不放宽全局超时，不删除或改弱断言",
      "- [ ] 是不是依赖图漏选导致的，在 issue 评论里写明结论",
    ].join("\n");
  },

  // —— 主动通知（webhook，notify.ts） —— / Proactive notifications (webhook, notify.ts)
  /**
   * webhook 消息 text 的首行（四行正文第 1 行「发生了什么」，ADR 0020）：一行给人看，Slack incoming webhook 直接认
   * （飞书、企业微信、钉钉的群机器人要各自的格式，不兼容）；后面三行（为什么 / 下一步 / 链接）由 notify.ts 拼上。
   * The first line of the webhook message's text (line 1 "what happened" of the four-line body, ADR 0020): one
   * human-readable line, accepted as-is by a Slack incoming webhook (Lark, WeCom and DingTalk bots need their own
   * formats and are not compatible); notify.ts assembles the three lines after it (why / next step / link).
   */
  notifyText: (event: NotifyEvent, issue: string | undefined, url: string | undefined) =>
    notifyLine(zhEventNames[event], issue, url, "Sandcastle："),
  /** 四行正文第 2 行的「为什么」标签：后面接脱敏后的 reason，不做 mrkdwn 转义（ADR 0020）。 / The "why" label of body line 2: the redacted reason follows, without mrkdwn escaping (ADR 0020). */
  notifyWhy: "为什么：",
  /** 四行正文第 3 行的「下一步」标签：后面接调用方的 action 或按事件的固定建议（notifyNextSteps，ADR 0020）。 / The "next step" label of body line 3: the caller's action or the per-event fixed suggestion follows (notifyNextSteps, ADR 0020). */
  notifyNext: "下一步：",
  /** 四行正文第 4 行的「链接」标签：后面接议题 / PR 链接；没有链接时整段省略、只留 notifyUiHint（ADR 0020）。 / The "link" label of body line 4: the ticket / PR link follows; without a link the whole segment is dropped, leaving only notifyUiHint (ADR 0020). */
  notifyLink: "链接：",
  /** 四行正文第 4 行末尾的固定提示：控制台链接带 token、端口随机，不放推送里（ADR 0020）。 / The fixed hint at the end of body line 4: the console URL carries a token and a random port, so it stays out of pushes (ADR 0020). */
  notifyUiHint: "在本机运行 `sandpipe ui` 查看",
  /** 「下一步」段（调用方的 action）超过上限截断后的注明（#668）。 / The note appended when the "next step" section (the caller's action) is clipped (#668). */
  notifyActionTruncated: "…（已截断）",
  notifyNextSteps: zhNextSteps,
  /** 「需要你做」段里指路 PR 的一行（#669，leave-action.ts）。 / The line pointing at the PR inside the "what you need to do" section (#669, leave-action.ts). */
  notifyActionPr: (link: string) => `PR：${link}`,
  /** 「需要你做」段：受保护路径挡合并时列命中的文件（#669）。 / The "what you need to do" section: the hit files when protected paths hold the merge (#669). */
  notifyActionProtectedFiles: (files: string[]) => `受保护路径挡了自动合并，这次改到的文件：\n${files.map((f) => `- \`${f}\``).join("\n")}`,
  /** 「需要你做」段：取不到 diff、列不出受保护文件（#669）。 / The "what you need to do" section: the diff is unreadable, so no protected files can be listed (#669). */
  notifyActionNoDiff: "取不到这个议题的 diff，列不出改到的受保护文件。",
  /** 「需要你做」段：受保护路径的放行办法（#669）。 / The "what you need to do" section: how to allow protected paths (#669). */
  notifyActionAllowProtected: (label: string) => `有写权限的人看过后给议题打 \`${label}\`，或直接合并 PR。`,
  /** 「需要你做」段：门槛 / 复审 / 浏览器验收没过时逐行列失败项（#669）。 / The "what you need to do" section: the failed items listed one per line when the gate / re-review / browser check failed (#669). */
  notifyActionFailures: (items: string[]) => `没过的项：\n${items.map((i) => `- ${i}`).join("\n")}`,
  /** 「需要你做」段：门槛失败时具体没过的那一项（#692，gateFailedItems）：step 是 pnpm 打出来的门槛命令文本，line 是失败输出的首行、拿不到时不带。 / The "what you need to do" section: the concrete failed gate item (#692, gateFailedItems); step is the gate command pnpm echoed, line the first failure-output line, omitted when unavailable. */
  notifyActionGateItem: (step: string, line?: string) => (line === undefined ? `门槛 \`${step}\`` : `门槛 \`${step}\`：${line}`),
  /** 「需要你做」段：merge-flow 内出口的通用收尾（#669）。 / The "what you need to do" section: the generic closing line for merge-flow exits (#669). */
  notifyActionRerun: "需要人合并或处理后重跑。",
  /** 「需要你做」段的通用重来办法（#670，stuck-action.ts）：三种 stuck 出口最后都带这一行。 / The "what you need to do" section's generic rerun note (#670, stuck-action.ts): all three stuck kinds end with this line. */
  notifyActionUnstuck: (stuckLabel: string) => `去掉 \`${stuckLabel}\`，下一轮会重新调度。`,
  /** 「需要你做」段：要人拍板的 stuck 去议题上看决定问题并评论回复（#670）；去掉标签由通用重来办法那行带出。 / The "what you need to do" section for a needs-a-decision stuck: see the question and reply in a comment (#670); removing the label is carried by the generic rerun line. */
  notifyActionDecide: () => "去议题上看 implementer 留的决定问题并评论回复。",
  /** 「需要你做」段：会话上限的 stuck 指路分支的一行（#670），没有链接时只写分支名。 / The "what you need to do" section: the line pointing at the branch for a session-limit stuck (#670); without a link just the branch name. */
  notifyActionBranch: (branch: string, link: string | undefined) => (link === undefined ? `分支：\`${branch}\`` : `分支：${link}`),
  /** 「需要你做」段：会话上限的 stuck 列已有的提交（#670）；提交行是 `git log --format=\"- %h %s\"` 的行，前缀 `- ` 由调用方带。 / The "what you need to do" section: the commits already on the branch for a session-limit stuck (#670); each line is a `git log --format=\"- %h %s\"` line, the `- ` prefix included by the caller. */
  notifyActionCommits: (commits: readonly string[]) => `已有的提交：\n${commits.join("\n")}`,
  /** 「需要你做」段：提交超过列出的上限时注明一共几条（#670）。 / The "what you need to do" section: noting the total when commits exceed the listing cap (#670). */
  notifyActionCommitsMore: (total: number, max: number) => `（分支上一共 ${total} 条提交，只列前 ${max} 条。）`,
  /** 「需要你做」段：会话上限的 stuck 分支上还没有提交时的一句（#670）。 / The "what you need to do" section: the sentence for a session-limit stuck with no commits yet (#670). */
  notifyActionNoCommits: "分支上还没有提交。",
  /** 通知 limited 事件的原因：全部档案撞限额进入等待（#133）。 / The limited event's reason: every profile hit its limit and the run waits (#133). */
  notifyLimited: (phase: string, profiles: readonly string[], until: string) =>
    `阶段 ${phase} 的档案（${profiles.join("、")}）都撞上了用量限额，预计 ${until}（本地时间）恢复后接着跑。`,
  /** 通知 limited 事件的原因：同一第三方档案连续 3 次可疑限额、期间没有成功过，请人检查档案配置（#756）。 / The limited event's reason: the same third-party profile was a suspected limit 3 times in a row with no success in between; a human is asked to check its config (#756). */
  notifySuspectedLimit: (profile: string) =>
    `档案 ${profile} 连续 3 次被第三方端点报 unrecognized_model（疑似限额），期间没有成功过；多半是模型名或端点配错了，请检查该档案的 ANTHROPIC_DEFAULT_*_MODEL 和 ANTHROPIC_BASE_URL。`,
  /** 通知 limited 事件的原因：prep 撞限额，只写恢复时间（#133）。 / The limited event's reason: prep hit its limit, the reset time only (#133). */
  notifyPrepLimited: (until: string) => `prep 撞上了用量限额，预计 ${until}（本地时间）恢复后接着跑。`,
  /** 通知 stuck 事件的原因：prep 会话在沙箱里打的 stuck（#133）。 / The stuck event's reason: a stuck label the prep session added in the sandbox (#133). */
  notifyPrepStuck: "prep 要人拍板或缺信息，见议题上的评论。",
  /** 通知 stuck 事件的「需要你做」段：prep 留下的问题原文加回答办法（#671）。 / The stuck event's "what you need to do" section: the question prep left behind, plus how to answer it (#671). */
  notifyPrepStuckAction: (question: string, stuckLabel: string) => `${question}\n\n在议题上评论回答，然后去掉 \`${stuckLabel}\`。`,
  /** 通知 test 事件的原因：doctor --notify-test / notify --test 发的测试消息（#134、#1044）。 / The test event's reason: the test message sent by doctor --notify-test / notify --test (#134, #1044). */
  notifyTest: "这是 sandpipe 发的测试消息（doctor --notify-test / notify --test）。",
  /** 通知 budget 事件的原因（#397）：当天 token 合计到上限，固定文本不放会变的数字（去重靠状态变化）。 / The budget event's reason (#397): today's token total is over the day cap; fixed text without varying numbers (deduplication relies on the state transition). */
  notifyDayCap: "当天 token 合计已到上限（spendLimit.dayTokens），不再开新会话，本地 0 点后自动恢复；等不及就调大上限再重启。",
  /** 通知 digest 事件的原因（#700，每日待办汇总）：件数写在首行——action 里的清单超过 1500 码点会截断，那里数不出来。 / The digest event's reason (#700, the daily to-do digest): the counts live in this first line — the list in the action clips past 1500 code points, so it can't be counted there. */
  notifyDigest: (n: number, overdue: number) =>
    overdue > 0 ? `今天有 ${n} 件事等你处理，其中 ${overdue} 件已等超过 24 小时。` : `今天有 ${n} 件事等你处理。`,
  /** 通知 scheduleFailing 事件的原因（#397）：连续第 n 轮撞临时错误，上限 max，再失败一轮就结束运行。 / The scheduleFailing event's reason (#397): n failed passes in a row, the cap being max; one more failed pass ends the run. */
  notifyScheduleFailing: (n: number, max: number) =>
    `调度轮连续第 ${n} 轮撞上临时错误（连续 ${max} 轮结束运行）：再失败一轮 run 就退出了，需要人看看托管平台或网络是不是出了问题。`,
  /** 通知 controllerIdle 事件的原因（#1015）：范围内有可开工议题却连续 n 轮没开工；排查办法在固定「下一步」建议里（notifyNextSteps）。 / The controllerIdle event's reason (#1015): startable tickets in scope yet nothing started for n passes; the troubleshooting moves live in the fixed next-step suggestion (notifyNextSteps). */
  notifyControllerIdle: (ready: number, n: number) =>
    `范围内有 ${ready} 个可开工议题，但连续 ${n} 轮没有开工。`,
  /** 通知 transientRepeated 事件的原因（#1015）：调度轮连续 n 次撞上同一类临时错误（按 classifyFailure 的类别判断，不是错误原文）；原文片段由调用方接在后面（截断、脱敏）。 / The transientRepeated event's reason (#1015): the scheduling pass hit the same class of transient error n times in a row (classes from classifyFailure, never the raw error text); the caller appends the raw snippet (truncated, redacted). */
  notifyTransientRepeated: (kind: string, n: number) =>
    `调度轮连续 ${n} 次撞上同一类临时错误（类别 ${kind}）：每次重试都再撞上。`,
  /** 通知 needsTriage 事件的原因（#1015）：议题作者没有写权限，被打上 needs-triage 等人确认。 / The needsTriage event's reason (#1015): the ticket author lacks write access; the ticket is labelled needs-triage for someone to confirm. */
  notifyNeedsTriage: (login: string) =>
    `议题作者 @${login} 没有写权限，这条议题已打 needs-triage 等有写权限的人确认。`,
  /** 通知 exited 事件的原因（#398）：Ctrl-C / SIGTERM 中断，写明信号和退出时还在进行中的议题（空时写明没有）。异常退出另发 crashed，不重复。 / The exited event's reason (#398): interrupted by Ctrl-C / SIGTERM, naming the signal and the tickets still in progress ("none" when empty). An abnormal exit sends crashed instead, never both. */
  notifyExitedSignal: (signal: string, inProgress: string[]) =>
    inProgress.length === 0
      ? `控制进程收到 ${signal} 退出，退出时没有进行中的议题。`
      : `控制进程收到 ${signal} 退出，退出时还在进行中的议题：${inProgress.map((id) => `#${id}`).join("、")}。`,
  /** 通知 exited 事件的原因（#398）：正常结束的三种方式——全部完成、连续空转到上限、SANDCASTLE_ONLY 指定的议题都已交给人。 / The exited event's reason (#398): the three normal endings — all done, idle polls at the cap, every SANDCASTLE_ONLY ticket with a human. */
  notifyExitedEnd: (how: "done" | "idle" | "only"): string => {
    if (how === "done") return "控制进程正常结束：全部完成。";
    if (how === "idle") return "控制进程正常结束：连续空转到上限，结束运行。";
    return "控制进程正常结束：指定的议题都已交给人。";
  },

  // —— 给 agent 的输出语言规则（渲染进每个提示词开头，以及内联的 revise / fix 提示词） ——
  // Output language rule for the agent (rendered at the top of every prompt, and in the inline revise / fix prompts)
  outputLanguage:
    "输出语言：写到 issue、PR、评论里的一切文字（议题的标题和正文、进度评论、验收说明、review 摘要）都用中文。提交信息的语言按 PROJECT.md「提交」一节。",
};

export type Messages = typeof zh;

const en: Messages = {
  list: (items) => items.join(", "),
  sep: "; ",

  notesTitle: "Acceptance notes",
  noteHeadings: ["### What changed", "### How to verify", "### Result"],
  profileLine: "Model profile: ",
  notesMissingFile: "file not found",
  notesMissingHeading: (h) => `missing the \`${h}\` heading`,
  notesNoSteps: "no numbered steps under “How to verify”",
  notesHasH2: "the file contains a `## ` heading (use `###` only; a `## ` heading breaks replacing this section)",
  notesNotWritten: "⚠️ The implementer did not write acceptance notes",
  notesBadFormat: (problems) => `⚠️ Acceptance notes are malformed: ${problems}`,
  prepPage: (branch) => `### Setup\n\n\`git checkout ${branch}\`. This ticket changes pages, so start the dev server (the project has no setup steps configured)`,
  prepNoPage: (branch) => `### Setup\n\n\`git checkout ${branch}\` (no page changes, no dev server needed)`,

  usageNone: "(no usage recorded)",
  usageHeader: "| Session | Profile | Runs | Input | Cache write | Cache read | Output | Peak context |",
  usageProfile: (profile, model) => `${profile} (${model})`,
  usageLimited: "hit usage limit, switched to next profile",
  budgetNote: (peakK, budgetK, sessions) => `Peak context about ${peakK}k / ${budgetK}k; implement used ${sessions} session(s).`,
  overBudget: "\n\n⚠️ Over the context budget; consider splitting similar tickets smaller.",
  tierFull: "full tests",
  gateFailed: (out) => `❌ Gate failed:\n\n\`\`\`\n${out}\n\`\`\``,
  gateFlaky: (tier, out) =>
    `Typecheck passed; ⚠️ ${tier} had flaky failures that passed when the failing files were rerun (in the sandbox). Tickets were opened to fix them (see PR comments).\n\n\`\`\`\n${out}\n\`\`\``,
  gatePassed: (tier, out) => `Typecheck and ${tier} passed (in the sandbox).\n\n\`\`\`\n${out}\n\`\`\``,
  browserNoResult: "(the implementer did not write RESULT.md)",
  browserShots: (n) => `${n} screenshot(s) attached below.`,
  browserReviewerVerdict: "Reviewer's verdict",
  browserSelfCheck: "Implementer's self-check (RESULT.md)",
  browserNoReviewerVerdict: "The reviewer gave no per-step verdict",
  revisions: (n) => `\n\n**The reviewer sent it back ${n} time(s)** (the implementer addressed the feedback):\n\n`,
  revisionN: (n) => `Feedback round ${n}`,
  noReviewSummary: "(the reviewer gave no summary)",

  prUpdated: "Sandcastle updated this branch.",
  prUpdatedNotes: "Sandcastle updated this branch (acceptance notes updated).",
  notMerged: (reason) => `Not merged automatically: ${reason}`,
  decisions: (n, issueId, label) =>
    `## Decisions made by the agent\n\nThe agent made ${n} design decision(s) itself under the “must stop / may decide” rules. Please confirm them (reply on the issue if you disagree; once confirmed, remove \`${label}\` from #${issueId}):`,
  decisionN: (n) => `Decision ${n}`,
  decideOption: (key) => `Decision: ${key} (via console)`,
  decideText: (text) => `Decision: ${text} (via console)`,
  reopened: "Changes requested; this ticket is back in Sandcastle. The implementer will address the feedback on this PR first.",
  flakyTicketsOpened: (tickets) => `Opened tickets for flaky failures in the gate: ${tickets}`,
  flakyDeferred: (files) =>
    `Passed only on rerun with a timeout or connection error, first time in 7 days; recorded in .sandcastle/logs/flaky.json without a ticket: ${files}`,
  rebasedTypecheckOnly: (base, how, files) =>
    `Sandcastle rebased this branch onto the latest ${base} (it conflicted; ${how}; conflicting files: ${files}). After the rebase only typecheck was run (passed); **tests were not rerun**: the test results in the Gate section predate the rebase, so decide whether to rerun them before merging.`,
  rebaseHowAgent: "the agent resolved the conflicts",
  rebaseHowClean: "the rebase had no conflicts",
  // The rebase-from marker comment posted on the PR before a rebase rescue force-pushes (#914, via pushAfterRebaseMark in
  // merge-flow.ts): the marker line isn't translated — freshSendBacks (issue-lists.ts) matches the same
  // `<!-- sandcastle:rebase-from last=` prefix, so both languages must start with it.
  // rebase 补救 force-push 前在 PR 上发的 rebase-from 标记评论（#914，merge-flow.ts 的 pushAfterRebaseMark 发）：标记行不翻译
  // ——freshSendBacks（issue-lists.ts）按同一个 `<!-- sandcastle:rebase-from last=` 开头认，中英文都必须以它开头。
  rebaseFromMarker: (last) =>
    `<!-- sandcastle:rebase-from last=${last} -->\nSandcastle is about to rebase and force-push this branch; a \`/sandcastle\` send-back posted before this still counts.`,
  // 发不出标记就不 push（fail-closed）：没有标记，force-push 前发的打回会被当成旧信号漏掉（#914）。
  // No marker means no push (fail-closed): without one, send-backs posted before the force-push look stale and get missed (#914).
  reasonRebaseMarkFailed: (err) =>
    `Couldn't post the rebase-from marker before the rebase rescue (${err}); to not miss send-backs posted before the force-push, nothing was pushed this time and the PR is left for you.`,
  parentClosed: (children: string) => `Child tickets ${children} are all closed; Sandcastle closed this parent ticket.`,
  // 父议题被拦下（子议题全关但场景/待办没核对过，#766）时留在 issue 上的评论：列出原因，说明补齐后下一轮自动关闭、或由人手动关闭。
  // The comment left on the issue when a parent is held (children all closed but the scenario/todos aren't checked yet, #766):
  // lists the reasons and says the parent auto-closes next pass once fixed, or a human can close it manually.
  parentHeld: (reasons) =>
    [
      "The child tickets are all closed, but the checks before closing this parent didn't all pass; it stays open for now:",
      ...reasons.map((r) => {
        switch (r.kind) {
          case "noE2E":
            return "- The `## Scenario` section has no `- **E2E**: #n` line pointing at a scenario child;";
          case "e2eNotInSplit":
            return `- Scenario child #${r.n} is not in the \`## Split into\` list;`;
          case "e2eNotClosed":
            return `- Scenario child #${r.n} is not closed yet;`;
          case "todo":
            return `- An unfinished todo remains: ${r.line};`;
        }
      }),
      "Once these are done, the next scheduling pass closes this parent automatically; a human can also close it manually.",
    ].join("\n"),
  // The comment for closing a ticket proactively after its merge (#519): `closes #n` closes asynchronously on the forge, so don't rely on it alone.
  // 合并成功后主动关议题的评论（#519）：`closes #n` 是 forge 异步关的，不再只依赖它。
  mergedClosed: (pr: string) => `PR ${pr} is merged; Sandcastle closed this ticket.`,
  // Landing on an integration branch (a target other than baseBranch) means the forge won't close via `closes`: this comment closes the ticket itself and points at the promote needed to go live (#594, ADR 0016).
  // 合到集成分支（目标不是 baseBranch）时平台不按 `closes` 关议题：这条留言自己关，并指路上线要跑的 promote（#594、ADR 0016）。
  mergedTo: (branch: string, pr: string) => `Merged into \`${branch}\` (PR ${pr}); to go live, run \`sandpipe promote ${branch}\`.`,
  // The PR sandpipe promote opens (#586, ADR 0016): title and body, the body assembled by promoteBody in promote.ts.
  // —— sandpipe promote 开的 PR（#586、ADR 0016）：标题与正文，正文由 promote.ts 的 promoteBody 组装。 ——
  promoteTitle: (branch, base) => `Merge integration branch ${branch} into ${base}`,
  promoteTicketsHeading: "Tickets merged into this branch",
  promoteTicketLine: (id, title, pr) => `- #${id} ${title} (PR #${pr})`,
  promoteNoTickets: "(no tickets recognized as merged into this branch)",
  promoteCommits: (n, base) => `${n} commits ahead of \`${base}\`.`,
  rebaseNoTextConflict: (integrity) => `(no textual conflicts; ${integrity} diverged)`,
  rebasedMerged: (base) => `Sandcastle rebased this branch onto the latest ${base} and merged it after the gate passed again.`,

  reasonExternal: (verdict, gateOk) =>
    `This is an external PR: Sandcastle only makes changes, a human decides whether to merge. Reviewer verdict: ${verdict}; gate ${gateOk ? "passed" : "failed"} (see the comments above).`,
  reasonExternalConflict: (base, branch) => `\n\n⚠️ The branch conflicts with the latest ${base}; merge ${branch} into it first.`,
  reasonNotes: (problems) => `\n\nAcceptance notes are missing or malformed: ${problems} (see the “Acceptance notes” section of the PR description).`,
  reasonReviseMax: (n) => `The reviewer still found issues after sending it back ${n} time(s) (see the latest Review).`,
  reasonReviewerPr: "The reviewer thinks a human should review this (see the Review section of the PR description).",
  reasonGate: "Typecheck or the full test run failed (see the Gate section of the PR description).",
  reasonReReview: (kind, summary) =>
    `The ${kind === "fix" ? "re-review after the fix" : "re-review after resolving rebase conflicts"} did not pass:\n\n${summary}`,
  reReviewNoVerdict: "(the re-review gave no verdict; treated as not passing)",
  reReviewCommitted: (before, after) =>
    `The re-review session committed changes (HEAD before the re-review ${before || "unknown"}, after ${after || "unknown"}). The re-review only reviews and must not edit; these commits passed neither the gate nor review, so please check or revert them`,
  reasonHeadUnknown: "couldn't read HEAD before/after the fix, so what the fix changed is unknown; not re-reviewed",
  reasonGateUnverifiedPass: (podmanCode) =>
    `podman exec returned ${podmanCode} for the gate command (podman's own exit code), and only the gate result file under the worktree shows a pass. A background process left behind by the gate could have forged that file, so the pass can't be confirmed and the PR is not auto-merged. Please confirm the gate (e.g. rerun it locally) before merging`,
  reReviewNoRange: "(the branch range before the rebase could not be read, so the re-review can't compare; treated as not passing)",
  reasonProtected: (hits) =>
    `Protected paths (protectedPaths) were changed; a human needs to look before merging:\n\n${hitLines(hits)}`,
  protectedAllowed: (hits) => hitLines(hits, " (ticket allowed)"),
  protectedAllowedUnmatched: (entries) =>
    `\n\nThese \`- **Protected**\` entries in the ticket's implementation guide matched no hit: ${entries.map((e) => `\`${e}\``).join(", ")}. Paths are relative to the repo root, directories end with \`/\`, and files must equal the path in the diff exactly.`,
  protectedNeedsLabel: (entries, label) =>
    `\n\nThe ticket's implementation guide lists ${entries.map((e) => `\`${e}\``).join(", ")} under \`- **Protected**\`, but that's only a declaration and needs confirmation from someone with write access: review and merge this PR yourself, or for similar tickets have someone with write access add \`${label}\` before the work starts, and it will auto-merge.`,
  // 控制台放行受保护 PR 时留在 PR 上的评论（#1059，ADR 0018 / 0020）：写明打在哪个议题、只放行指引 Protected 列出的路径、不改合并条件。
  // The comment left on the PR when the console allows protected paths (#1059, ADR 0018 / 0020): it names the issue
  // that got the label, says only the guide's Protected paths are allowed, and that merge conditions are unchanged.
  allowProtectedPrComment: (issue, label) =>
    `Allowed via the console: issue #${issue} now carries \`${label}\` (confirmed in the console by someone with write access). Only the paths listed under \`- **Protected**\` in the ticket's implementation guide are allowed; merge conditions are unchanged — no auto-merge and no immediate re-run of the gates.`,
  protectedAllowedAfterRebase: (section) => `Resolving the rebase conflicts touched more protected paths the ticket allows:\n\n## Protected paths\n\n${section}`,
  reasonProtectedUnknown: "Couldn't read this ticket's diff, so whether it changes protected paths (protectedPaths) is unknown; a human needs to look before merging.",
  reasonAutoMergeOff: "The project config has autoMerge: false (trial period). Reviewer and gate both passed; waiting for a human to merge.",
  reasonMainBroken: (n, branch) =>
    branch
      ? `The fallback full test run on integration branch \`${branch}\` failed; waiting for #${n} to be fixed before merging.`
      : `The fallback full test run on main failed; waiting for #${n} to be fixed before merging.`,
  reasonMainBrokenUnknown: (err) => `Couldn't list the open main-broken tickets (${err}); not auto-merging to be safe.`,
  reasonHumanMerge: (label) => `The ticket carries the \`${label}\` label, so a human needs to merge it; the gate and review both passed.`,
  reasonHumanMergeUnknown: (err) => `Couldn't read the ticket's labels (${err}); not auto-merging to be safe.`,
  reasonHumanMergePr: (label) => `The PR carries the \`${label}\` label, so a human needs to merge it; the gate and review both passed.`,
  reasonHumanMergePrUnknown: (err) => `Couldn't read the PR's labels (${err}); not auto-merging to be safe.`,
  reasonSendBack: (login) => `A trusted author (${login}) sent it back with \`/sandcastle\` after the latest commit; not auto-merging — the next pass handles it as a send-back.`,
  reasonSendBackUnknown: (err) => `Couldn't read the send-back signals on the PR (${err}); not auto-merging to be safe.`,
  // —— PR 验收通过后的自动合并（merge-checks.ts 的 prAutoMergeBlock / prHumanMergeHold，#662；发给 PR 的留人评论） ——
  // The auto-merge after a passing PR acceptance (merge-checks.ts's prAutoMergeBlock / prHumanMergeHold, #662; the hold comments posted to the PR)
  reasonPrAutoMergeOff: "The project config has autoMerge: false, so a passing PR acceptance doesn't auto-merge; a human merges it.",
  reasonPrNotMerge: "The PR acceptance verdict isn't merge; not auto-merging.",
  reasonPrNoBasis: "The PR carries no linked ticket's acceptance criteria and its body is empty — the only merge basis is the PR's own claims; a human judges.",
  reasonPrHumanMergeUnchecked: "This acceptance verdict has no dependency / lockfile check on record (the check never ran, or it's an old record); not auto-merging to be safe.",
  reasonPrHumanMerge: (paths) => `The PR changes dependencies / lockfiles or the audit failed (${paths.map((p) => `\`${p}\``).join(", ")}); not auto-merging, left for a human.`,
  reasonPrHeadMoved: "The PR's head commit isn't the one that was accepted (new commits may have been pushed after acceptance); not merging this time — the next pass re-accepts the new head.",
  reasonPrLinkedClosed: (n) => `linked ticket #${n} is closed and the platform doesn't show closed tickets' labels, so we can't confirm it carries no human-merge label`,
  reasonPrNoRebase: "The PR acceptance flow does no rebase rescue (an external PR's branch is never force-pushed); a failed merge is left for a human.",
  reasonPrLabelsMissing: "the forge doesn't implement prLabels (the PR's live labels are unreadable)",
  reasonBrowser: (problems) => `Pages changed and the browser check doesn't meet the auto-merge conditions: ${problems} (see the Browser check section of the PR description).`,
  reasonNoBrowserConfig:
    "Pages changed but this project has no browser check configured, so it can't auto-merge. To fix: rerun onboard so it writes the “Browser check” section, or add `## Browser check` to `.sandcastle/PROJECT.md` yourself (how to prepare data, start the dev server in the background, log in, check the logs), and set `browser.pagePaths` if needed; restart Sandcastle afterwards.",
  browserNotDone: "pages changed but no browser check was done (no `.browser-check/` in the worktree)",
  browserNoShots: "no screenshots",
  browserNoResultFile: "no RESULT.md",
  browserFailedItems: (lines) => `RESULT.md has failing items (❌ / ⚠ / 未验): ${lines.map((l) => `“${l}”`).join(", ")}`,
  browserMissingShots: (names) => `screenshots referenced in RESULT.md don't exist: ${names}`,
  browserTagNotDone: (tag) => `the review's browser-check is \`${tag}\`, not done`,
  browserNoTag: "the review gave no browser-check (done is required)",
  browserNoVerdict: "the review said browser-check done but gave no per-step browser-verdict",
  browserVerdictFailed: (lines) => `the reviewer's own look at the screenshots found failing steps: ${lines.map((l) => `“${l}”`).join(", ")}`,
  browserStale: (files) => `pages changed by revise / fix after the browser check, so the screenshots are out of date: ${files}`,
  browserStaleUnknown: "couldn't read the commit at the browser check or the diff since, so can't tell whether the screenshots are out of date",
  // —— PR 验收结论的浏览器判定（browser-gate.ts 的 withBrowser，报告「浏览器验收」节的结论句与条目；写给验收报告，
  // 不复用 reasonBrowser / reasonNoBrowserConfig——它们写给议题、指回 PR 正文） —— / The browser verdict of the
  // acceptance verdict (withBrowser in browser-gate.ts: the conclusion sentence and entries of the report's browser-check
  // section; written for the acceptance report, not reusing reasonBrowser / reasonNoBrowserConfig — those address the
  // ticket and point back to the PR description)
  acceptBrowserRevise: "The browser check failed; sent back.",
  acceptBrowserHuman: "The browser check couldn't be judged (incomplete artifacts or the environment wouldn't start); left for a human.",
  acceptBrowserShots: "Screenshots (local artifacts):",
  acceptBrowserNoConfig:
    "No browser check configured (PROJECT.md has no “Browser check” section), so the page-touching PR is left for a human. To fix: rerun onboard so it writes the section, or add `## Browser check` to `.sandcastle/PROJECT.md` yourself.",
  acceptBrowserEnvError: (e) => `The browser check environment failed to start: ${e}`,
  reasonVerifyNotFinished:
    "verify (the browser check) ended without a passing verdict (rows still failing after the rounds ran out, the session never finished, or the resumed review marker lacks this verdict); check the screenshots yourself and merge",
  reasonBrowserStaleAfterRebase: (files) =>
    files
      ? `Resolving the rebase conflicts changed pages, so the screenshots are out of date; a human needs to recheck: ${files}`
      : "Resolving the rebase conflicts: couldn't read the diff, so whether pages changed is unknown; treating the screenshots as out of date, a human needs to recheck.",
  browserNoTicketCheck:
    "⚠️ Pages changed, but the ticket has no Browser check; consider adding a prep rule: when prep writes the implementation guide, tickets that change pages should get a `- **Browser check**` item (which role opens which page, what to do, what should be seen).",
  reasonMergeFailed: (out, retry) => `Merge failed: ${out}\n\nRetrying after a rebase also failed: ${retry}`,
  reasonBranchProtection: (out) =>
    `The gate passed, but the repository's branch protection won't let Sandcastle merge (required reviews, required checks, merge queue, etc.). Please merge it yourself, or adjust the branch protection / \`mergeRequires\` in the config. gh's error: ${out}`,
  reasonChecksFailed: (list) =>
    `The gate passed, but checks on the PR failed, so it was not merged. Merging requires both the gate and the forge checks to pass; if the CI itself is unreliable, set \`mergeRequires: { checks: "none" }\` in the config to rely on the gate alone. Failed checks:\n\n${list}`,
  reasonChecksQuota: (list) =>
    `The gate passed, but the checks on the PR couldn't run because of a GitHub Actions quota or payment problem — an external quota issue, not a code failure, so it was not merged. Next: raise the Actions spending limit under the repository or organization's Settings → Billing, or wait for the quota to reset; then rerun with sandpipe retry, or merge the PR by hand. Checks that couldn't run (their raw output):\n\n${list}`,
  reasonChecksTimeout: (list, minutes) =>
    `The gate passed, but checks on the PR were still running after ${minutes} minute${minutes === 1 ? "" : "s"}, so it was not merged. Merging requires both the gate and the forge checks to pass; if the CI itself is unreliable, set \`mergeRequires: { checks: "none" }\` in the config to rely on the gate alone; there may be no available runner (on GitLab, run \`sandpipe runner setup\`). Checks still running:\n\n${list}`,
  rebasedForHuman: (base) => `\n\nThe branch conflicted with the latest ${base} and was rebased; only typecheck was rerun (passed), tests were not.`,
  rebaseForHumanFailed: (base, reason) => `\n\n⚠️ The branch conflicts with the latest ${base} and the automatic rebase failed: ${reason}`,

  rebaseExternal: (branch) => `Sandcastle does not rebase or merge the external PR branch ${branch}.`,
  rebaseNotBehind: (base) => `The branch already contains the latest ${base}; the failure is not caused by a conflict and needs a human.`,
  rebaseAgentFailed: "The agent could not resolve the rebase conflicts (see the issue comments).",
  rebaseStillBehind: (base) => `After resolving, the branch is still not on top of ${base}.`,
  rebaseStillBroken: (broken) => `After resolving, still: ${broken}.`,
  rebaseTypecheckFailed: (out) => `Typecheck failed after the rebase:\n\n\`\`\`\n${out}\n\`\`\``,
  rebaseGateFailed: (out) => `The gate failed after the rebase:\n\n\`\`\`\n${out}\n\`\`\``,
  rebaseMergeFailed: (out) => `Merge still failed after rebasing and passing the gate: ${out}`,

  remedyDiverged: (branch, remote) =>
    `The local branch ${branch} has diverged from ${remote}/${branch} (did a previous remedy's rollback not land?); have someone sort it out and rerun.`,
  remedyAhead: (branch, remote) =>
    `The local branch ${branch} is ahead of ${remote}/${branch} (unpushed commits); the remedy won't carry them — the re-review can't see ordinary commits, so pushing them would push unreviewed. Have someone sort it out and retry.`,
  remedyBadBranch: (branch) => `The branch name starts with "-" (${branch}); the remedy is refused.`,
  remedySyncFailed: (detail) => `Syncing the local branch before the remedy failed: ${detail}`,
  remedyUnresolved: (detail) => `The conflict-resolving session couldn't finish the merge: ${detail}`,
  remedyMergeHeadLeft: "MERGE_HEAD is still there after the merge (or its removal can't be confirmed); the merge didn't finish cleanly.",
  remedyNotAncestor: (base) => `After the merge, the base (${base}) isn't an ancestor of the branch head; the merge result is wrong.`,
  remedyReReview: (summary) => `The re-review after the remedy merge didn't pass: ${summary}`,
  remedyPushRejected: (out) => `Pushing the remedy merge was rejected: ${out}`,
  remedyUnexpected: (detail) => `The remedy flow failed unexpectedly: ${detail}`,
  remedyComment: (reason) =>
    `This PR conflicts with the latest base, and the automatic remedy (merging base into the branch) failed:\n\n${reason}\n\nPlease merge base into the branch, resolve the conflicts, and push normally (no force); once pushed, Sandcastle will accept this PR again.`,
  integrityName: "the integrity check",
  integrityBroken: "the integrity check failed",

  stuck: (reason) => `Sandcastle stopped: ${reason}`,
  // #1220: the inbox row's short categories for tickets stuck on an error ("stuck #n (sandbox error)"); the console classifies by the stop comment's opening. / #1220：出错停下的卡住在收件箱行内的短归类（「卡住 #n（沙箱出错）」），控制台按停下评论的开头认归类。
  stuckCategorySandbox: "sandbox error",
  stuckCategoryPodman: "podman unreachable",
  stuckCategoryGate: "gate service down",
  stuckCategoryLand: "landing error",
  stuckCategoryDecision: "needs a decision",
  stuckCategoryService: "service container down",
  stuckCategoryUnreachable: "service unreachable",
  stuckCategoryAuth: "auth failure",
  stuckCategoryIdle: "agent idle timeout",
  stuckCategoryBudget: "spend cap reached",
  stuckCategoryBlocker: "dependency not ready",
  stuckCategoryIncomplete: "incomplete run",
  stuckCategoryNoChange: "no changes",
  missingBlocker: (blockers, stuckLabel) =>
    `${blockers} in \`## Blocked by\` can't be found in this repository (a mistyped number, or copied from another repository). Fix Blocked by or delete that line, then remove ${stuckLabel} to continue.`,
  blockerOnOtherBranch: (blocker, mergedOn, target, stuckLabel) =>
    `Dependency ${blocker} merged into \`${mergedOn}\`, while this ticket targets \`${target}\`, so its changes aren't visible on this ticket's branch. Once it reaches \`${target}\` or baseBranch (for example via \`sandpipe promote ${mergedOn}\` into main), remove ${stuckLabel} to continue.`,
  untrustedAuthor: (login, triage, trusted) =>
    `This ticket's author @${login} doesn't have write access to this repository, so Sandcastle won't prep or implement it. Once someone with write access has reviewed it and confirmed it can go to Sandcastle, add \`${trusted}\` and remove \`${triage}\`, and it will be scheduled as usual.`,
  untrustedLabelActor: (num, triage, trusted) =>
    `  Skipping #${num}: the \`${trusted}\` label wasn't applied by the host identity or someone with admin / write; labelling \`${triage}\` for a maintainer to confirm`,
  skipNeedsTriage: (num, triage) =>
    `  ⏭ Skipping #${num}: labelled \`${triage}\` (untrusted author, waiting for a maintainer); not prepped or scheduled`,
  skipStuck: (num, stuck) =>
    `  ⏭ Skipping #${num}: labelled \`${stuck}\` (stuck, waiting for a human); not prepped or scheduled`,
  skipUntrustedPlan: (num, trusted) =>
    `  ⏭ Skipping #${num}: plan judged the author untrusted (no \`${trusted}\` label, or it wasn't applied by the host identity / someone with write access); not started`,
  skipCancelled: (num) =>
    `  ⏭ Skipping #${num}: the local delivery record says cancelled; not started (scheduled again once retry / resume replaces the record)`,
  untrustedLabelComment: (triage, trusted) =>
    `This ticket's \`${trusted}\` label wasn't applied by the host identity (the login running the pipeline) or someone with admin / write, so Sandcastle won't prep or implement it. Once someone with write access has reviewed it and confirmed it can go to Sandcastle, remove \`${trusted}\`, re-apply it themselves and remove \`${triage}\`, and it will be scheduled as usual.`,
  needsTriageLabelDesc: "Ticket author lacks write access; waiting for a maintainer",
  allowProtectedLabelDesc: "A maintainer confirmed the protected paths listed in the guide may auto-merge",
  trustedLabelDesc: "A maintainer confirmed this ticket can go to Sandcastle",
  sandboxError: (err) => `sandbox error: ${err}`,
  serviceDown: (container, stuckLabel) =>
    `The test service container \`${container}\` isn't running (stopped or removed outside the run), so this ticket can't use its service; this isn't a code problem. Sandcastle tried restarting it and rerunning, without success: stop this run and start a new one to recreate them, then remove ${stuckLabel}.`,
  sandboxGone: (line, stuckLabel) =>
    `${line}. The sandbox container was stopped or removed outside the run (podman kill / rm, a Podman VM restart, or resource reclaiming); this isn't a code problem. Sandcastle reran it 3 times in a fresh sandbox and it was stopped each time: once nothing else is stopping containers, remove ${stuckLabel} and run again.`,
  worktreeRace: (line, stuckLabel) =>
    `sandbox creation raced with another worktree being removed; retried 3 times: ${line}. This isn't a code problem: sandbox setup mounts the repository's other worktrees' files into the container one by one, and when one is deleted before podman run the mount source is gone and the run fails; a rerun lists the worktrees again. Once nothing else is deleting worktrees, remove ${stuckLabel} and run again.`,
  runTimeout: (reason, stuckLabel) =>
    `${reason}; treated as stuck (RunTimeout). Time limits live in \`runPolicy.timeouts\` in \`.sandcastle/sandcastle.config.ts\`; if it really needs longer, raise that field, then remove ${stuckLabel} and run again.`,
  resourceLimit: (line, stuckLabel) =>
    `${line}; treated as stuck (resource limit; no fix session). The line above names which limit was hit; the evidence is in \`.sandcastle/logs/events.jsonl\` and \`.sandcastle/logs/errors.log\`. If it genuinely needs more, raise the matching field under \`runPolicy.resources\` (or \`runPolicy.timeouts\`) in \`.sandcastle/sandcastle.config.ts\`, then remove ${stuckLabel} and run again.`,
  podmanDown: (err) => `podman unreachable (still failing after several retries): ${err}`,
  gateEnvDown: (line, stuckLabel) => `A service the gate depends on is unreachable (\`${line}\`) and still wasn't back after the retries. Bring the service up, then remove ${stuckLabel}.`,
  serviceUnreachable: (targets) => `service unreachable (the sandbox can't reach a service's host:port, ECONNREFUSED): ${targets}`,
  authExhausted: (line, stuckLabel) =>
    `Hit an authentication failure 3 times in a row with the credentials never replaced (\`${line}\`). This isn't a code problem: once the credentials are fixed (for Claude profiles, generate a new token with claude setup-token and put it in \`.sandcastle/.env\`; for other vendors, swap the key in .env), remove ${stuckLabel} and the ticket reruns on its branch.`,
  agentIdleTimeout: (seconds, stuckLabel) =>
    `The agent produced no output for ${seconds} seconds and was treated as stuck (AgentIdleTimeoutError). If tests or builds legitimately take this long, raise \`agentIdleTimeoutS\` in \`.sandcastle/sandcastle.config.ts\` (currently ${seconds}), then remove ${stuckLabel} and run again.`,
  ticketBudget: (used, limit, stuckLabel) =>
    `This ticket has already spent ${used} tokens, reaching its \`spendLimit.ticketTokens\` cap of ${limit}; no further session will start. Raise \`spendLimit.ticketTokens\` in \`.sandcastle/sandcastle.config.ts\` before removing ${stuckLabel} — without raising it, the next session stops again right away.`,
  pushedTo: (branch) => `Existing commits were pushed to \`${branch}\`. `,
  pushedHere: "Existing commits were pushed to this branch.",
  notPushed: "The commits could not be pushed and remain on the local branch on the host. ",
  needsDecision: (budget, pushed, stuckLabel) =>
    `The implementer hit a design decision that a human must make (see the implementer's comment above). ${budget} ${pushed}Reply on the ticket with the decision and remove ${stuckLabel} to continue.`,
  reprepFailed: (max, budget) =>
    `Already re-prepped once and still not done within ${max} session(s) (see the implementer's comments above). ${budget} Please check how to split this ticket.`,
  externalIncomplete: (branch, max, budget, pushed) =>
    `Not finished on the external PR branch \`${branch}\` within ${max} session(s) (see the implementer's comments above). ${budget} ${pushed}`,
  reprep: (max, budget, stuckLabel) =>
    `Not done within ${max} session(s). ${budget} At the next schedule prep will re-prepare from the implementer's progress comments above: rewrite the guide if it is wrong, or split the unfinished acceptance criteria into sub-tickets if the ticket is too big. If it still is not done, it gets ${stuckLabel}.`,
  reprepCommits: (branch, log) => `\n\nCommits already on \`${branch}\`:\n\n${log}`,
  prepBodyRestored: (lost, preppedLabel) =>
    lost.length === 0
      ? `prep emptied the ticket body (a failed gh had already created an empty file via redirection); it has been restored from the snapshot taken before prep started, ${preppedLabel} removed, and prep runs again next pass.`
      : `prep broke the ticket body: ${lost.map((h) => `\`## ${h}\``).join(", ")} went missing. It has been restored from the snapshot taken before prep started, ${preppedLabel} removed, and prep runs again next pass.`,
  claimed: "This machine has claimed the ticket and is starting on it; controllers with overlapping scopes will skip it (ADR 0014). A release comment follows when it's done.",
  claimTaken: (id, by) => `  ⏸ #${id} is claimed by ${by}; skipping`,
  released: "This machine has released its claim on the ticket; other controllers may take it over.",
  claimTakenOver: (by, at) =>
    `This machine has taken over the ticket: the claim ${by} posted at ${at} has expired (ADR 0014) and is released on their behalf; work resumes from the remote branch with no new PR (#404).`,
  duplicateOf: (n) => `Duplicate of #${n}; the lower-numbered ticket is kept.`,
  noChange: (base, budget, stuckLabel) =>
    `The implementer considers this ticket done, but the branch has no file changes against \`${base}\`, so no PR was opened (the requested change may already be on \`${base}\`; see the implementer's comment above). ${budget} If no change is needed, close this ticket; otherwise say what to change on the ticket and remove ${stuckLabel} to rerun.`,
  reprepNoCommits: "\n\nNo commits on the branch yet.",
  reprepNotPushed: "\n\n(The branch could not be pushed; the next round continues on the local branch of the same name.)",
  landError: (branch, reason, stuckLabel) =>
    `Sandcastle stopped: landing (push / open PR / merge) failed; the local branch \`${branch}\` is kept.\n\n\`\`\`\n${reason}\n\`\`\`\n\nFix it, then remove ${stuckLabel} and run again.`,
  limitedWaiting: (phase, profiles, until, mark) =>
    `⏸ Every profile for phase ${phase} (${profiles.map((p) => `\`${p}\``).join(", ")}) hit its usage limit; resuming around ${until} (local time on the machine running Sandcastle). Nothing to do.\n\n${mark}`,

  flakyLabelDesc: "Flaky tests (opened automatically by the Sandcastle gate)",
  mergingLabelDesc: "Gate passed, PR open; Sandcastle is waiting for checks / merging (resumes after a restart)",
  waitingMainLabelDesc: "Held as a PR by main-broken; auto-rebased and re-gated once main is fixed (created by the pipeline)",
  reviewedLabelDesc: "Review passed; Sandcastle is running the gate (a restart goes straight to the gate)",
  reviewedNote: (sha) =>
    `✅ Review passed (branch HEAD \`${sha.slice(0, 12)}\`); the gate runs next. After an interrupt and restart, if the branch is unchanged, it goes straight to the gate without reimplementing or re-reviewing.`,
  deliveryStartNote: (id) =>
    `🚚 Delivery \`${id}\` started: implement → review → gate → landing. A restarted control process continues this delivery (delivery mark, ADR 0009).`,
  deliveryEndNote: (id, outcome) =>
    outcome === "ok"
      ? `🏁 Delivery \`${id}\` ended: landed (merged or left for a human). The ticket's next start opens a new delivery.`
      : `⛔ Delivery \`${id}\` ended without completing (failed or sent back to prep). The ticket's next start opens a new delivery.`,
  flakySeen: (issueId, pr) => `the gate of #${issueId} (PR #${pr})`,
  flakyEnv: (others, load, cores) =>
    `When opened: tickets in progress ${others.length ? others.join(", ") : "none"}; host load (1 / 5 / 15 min) ${load} (${cores} cores).`,
  flakyPriorItem: (at, issue, file) => `${at}Z gate of #${issue} (\`${file}\`)`,
  flakyPrior: (items) => `Earlier sightings in the last 7 days: ${items.join("; ")}.`,
  flakyAgain: (seen, files) => (files ? `Seen again: ${seen}; failing files this time: ${files}.` : `Seen again: ${seen}.`),
  flakyFirstFailure: "First failure:",
  flakyTitle: (file, n) => `Flaky test: ${file}${n > 1 ? ` and ${n - 1} more file(s)` : ""}`,
  mainBrokenLabelDesc: "Full test run on main failed (opened automatically by Sandcastle, scheduled first)",
  branchLabelDesc: (branch) => `This ticket targets the integration branch \`${branch}\` (a branch:<name> label makes fix tickets target it automatically)`,
  syncConflictLabelDesc: "Integration branch sync conflicts with the base; a human resolves it (opened automatically)",
  syncConflictTitle: (branch, base) => `Merging \`${base}\` into integration branch \`${branch}\` conflicts; needs a human`,
  syncConflictBody: (branch, base, files, marker) =>
    [
      marker,
      `The auto-sync tried to merge \`${base}\` into integration branch \`${branch}\` and hit a conflict; nothing was pushed, and a human needs to resolve it.`,
      "", "## Conflicting files", "",
      ...(files.length > 0 ? files.map((f) => `- \`${f}\``) : ["- (no conflicting-file list available)"]),
      "", "## How to resolve", "",
      `1. On integration branch \`${branch}\`, run \`git merge <remote>/${base}\` (the remote is usually origin)`,
      "2. Resolve the conflicting files above and commit the merge",
      "3. Push the integration branch and close this ticket; the next pass reopens one if the same conflict remains and this ticket is closed",
    ].join("\n"),
  mainFixedRebase: (branch) =>
    branch
      ? `The fallback full test on integration branch \`${branch}\` is fixed; rebasing onto the latest ${branch} and rerunning the gate before merging`
      : "The fallback full test on main is fixed; rebasing onto the latest main and rerunning the gate before merging",
  mainBrokenAgain: (short, summary, branch) =>
    branch ? `The full test run on integration branch \`${branch}\` (${short}) failed again:\n\n${summary}` : `The full test run on main (${short}) failed again:\n\n${summary}`,
  mainBrokenTitle: (short, branch) =>
    branch ? `Full test run failed on integration branch \`${branch}\` (${short})` : `Full test run failed on main (${short})`,
  mainBrokenNoHistory: "(no earlier passing run; the last 20 commits follow)",

  flakyIssueBody: (list, seen, env, prior, summary) =>
    [
      `${list} failed in the tests of ${seen} and passed when rerun alone.`,
      "", env, ...(prior ? ["", prior] : []),
      "", "## First failure", "", summary, "",
      "## How to fix", "",
      "First get a command that makes it fail reliably, then change the code. If you cannot reproduce it, infer the cause from the summary and the code, and explain the reasoning in the commit message.",
      "",
      "## Acceptance criteria", "",
      "- [ ] The cause is written in the commit message (the reproduction command, or the reasoning)",
      `- [ ] After the fix the reproduction command passes and ${list} pass alone; if another commit already fixed the root cause, only verify, don't change code`,
      "- [ ] Don't raise global timeouts, don't delete or weaken assertions",
    ].join("\n"),
  mainBrokenIssueBody: (sha, summary, commits, branch) => {
    // base 就叫 main、集成分支带名字（ADR 0016）。 / Base is plain "main", an integration branch is named (ADR 0016).
    const where = branch ? `integration branch \`${branch}\`` : "main";
    return [
      `Sandcastle ran the full test suite (\`GATE_FULL=1\`) on ${where} at \`${sha}\` and it failed.`,
      "Tickets that select tests by dependency only run part of the suite; a failure here means either the dependency graph missed something, or two tickets that passed on their own break together.",
      "", "## Failure summary", "", summary, "",
      `## Commits merged into ${where} since the last passing full run`, "", "```", commits, "```", "",
      "## Acceptance criteria", "",
      `- [ ] The failing test files pass alone on ${where}; the cause (which commit, and why) is in the commit message`,
      "- [ ] Don't raise global timeouts, don't delete or weaken assertions",
      "- [ ] State in an issue comment whether the dependency graph missed it",
    ].join("\n");
  },

  // —— 主动通知（webhook，notify.ts） —— / Proactive notifications (webhook, notify.ts)
  /**
   * webhook 消息 text 的首行（四行正文第 1 行「发生了什么」，ADR 0020）：一行给人看，Slack incoming webhook 直接认
   * （飞书、企业微信、钉钉的群机器人要各自的格式，不兼容）；后面三行（为什么 / 下一步 / 链接）由 notify.ts 拼上。
   * The first line of the webhook message's text (line 1 "what happened" of the four-line body, ADR 0020): one
   * human-readable line, accepted as-is by a Slack incoming webhook (Lark, WeCom and DingTalk bots need their own
   * formats and are not compatible); notify.ts assembles the three lines after it (why / next step / link).
   */
  notifyText: (event, issue, url) => notifyLine(enEventNames[event], issue, url, "Sandcastle: "),
  notifyWhy: "Why: ",
  notifyNext: "Next: ",
  notifyLink: "Link: ",
  notifyUiHint: "Run `sandpipe ui` locally to view",
  notifyActionTruncated: "… (truncated)",
  notifyNextSteps: {
    stuck: (issue) => `Decide per the "## Options" section on the ticket, then run \`gh issue edit ${issue ?? "<issue>"} --remove-label sandcastle:stuck\``,
    leftForHuman: (issue) => `Review and handle the PR, then run \`gh issue edit ${issue ?? "<issue>"} --remove-label ready-for-human\``,
    mainBroken: () => `Fix main and run \`sandpipe run\` — tickets held as PRs rebase and re-gate on their own`,
    limited: () => `Run \`sandpipe doctor\` for each profile's limits and resume times`,
    crashed: () => `Fix the error shown in the terminal, then run \`sandpipe run\` to restart`,
    test: () => `Nothing to do; run \`sandpipe doctor --notify-test\` to send another test message`,
    budget: () => `Run \`sandpipe doctor\` for today's usage and caps; it recovers after local midnight`,
    scheduleFailing: () => `Run \`sandpipe doctor\` to check the environment; repeated failures usually mean an external service is flaky — run \`sandpipe run\` again later`,
    diskLow: () => `Run \`podman system prune\` to clean up, then rerun \`sandpipe run\``,
    exited: () => `Run \`sandpipe run\` to restart`,
    digest: () => `Work through the digest items, or run \`sandpipe ui\` to see them in the console`,
    prAwaitingMerge: (issue) => `Run \`gh pr list --search "${issue ?? "<issue>"}"\` to find the ticket's PR and see what holds it (CI, review comments); when it is mergeable run \`gh pr merge <PR number>\``,
    controllerIdle: () => `Tickets in scope are ready to start but none started for several rounds: run \`sandpipe doctor\` to check the environment and limits, read the skip reasons in the terminal log, then run \`sandpipe run\``,
    transientRepeated: () => `Usually an external service being flaky: run \`sandpipe doctor\` to check the environment, then run \`sandpipe run\` again later`,
    needsTriage: (issue) => `Confirm #${issue ?? "<issue>"} is worth doing: close it if not, or clarify it and run \`sandpipe run\``,
  },
  notifyActionPr: (link) => `PR: ${link}`,
  notifyActionProtectedFiles: (files) => `Protected paths held the auto-merge; files touched:\n${files.map((f) => `- \`${f}\``).join("\n")}`,
  notifyActionNoDiff: "This ticket's diff is unreadable, so the touched protected files can't be listed.",
  notifyActionAllowProtected: (label) => `Someone with write access reviews, then adds \`${label}\` to the ticket — or just merges the PR.`,
  notifyActionFailures: (items) => `What failed:\n${items.map((i) => `- ${i}`).join("\n")}`,
  notifyActionGateItem: (step, line) => (line === undefined ? `Gate step \`${step}\`` : `Gate step \`${step}\`: ${line}`),
  notifyActionRerun: "A human needs to merge it, or fix it and rerun.",
  notifyActionUnstuck: (stuckLabel) => `Remove \`${stuckLabel}\`; the next scheduling pass picks it up again.`,
  notifyActionDecide: () => "See the decision question the implementer left on the ticket and reply in a comment.",
  notifyActionBranch: (branch, link) => (link === undefined ? `Branch: \`${branch}\`` : `Branch: ${link}`),
  notifyActionCommits: (commits) => `Commits already on the branch:\n${commits.join("\n")}`,
  notifyActionCommitsMore: (total, max) => `(${total} commits in total; only the first ${max} are listed.)`,
  notifyActionNoCommits: "No commits on the branch yet.",
  notifyLimited: (phase, profiles, until) =>
    `every profile for phase ${phase} (${profiles.join(", ")}) hit its usage limit; the run resumes around ${until} (local time).`,
  /** 通知 limited 事件的原因：同一第三方档案连续 3 次可疑限额、期间没有成功过，请人检查档案配置（#756）。 / The limited event's reason: the same third-party profile was a suspected limit 3 times in a row with no success in between; a human is asked to check its config (#756). */
  notifySuspectedLimit: (profile) =>
    `profile ${profile} was reported unrecognized_model (a suspected usage limit) by the third-party endpoint 3 times in a row with no success in between; the model name or the endpoint is probably misconfigured — check the profile's ANTHROPIC_DEFAULT_*_MODEL and ANTHROPIC_BASE_URL.`,
  notifyPrepLimited: (until) => `prep hit its usage limit; it resumes around ${until} (local time).`,
  notifyPrepStuck: "prep needs a human decision or more information; see the comments on the ticket.",
  notifyPrepStuckAction: (question, stuckLabel) => `${question}\n\nAnswer in a comment on the ticket, then remove \`${stuckLabel}\`.`,
  notifyTest: "this is a test message from sandpipe (doctor --notify-test / notify --test).",
  notifyDayCap:
    "Today's token total is over the day cap (spendLimit.dayTokens); no new sessions open and it recovers after local midnight — raise the cap and restart if that's too slow.",
  notifyDigest: (n, overdue) =>
    overdue > 0
      ? `${n} item${n === 1 ? "" : "s"} waiting on you; ${overdue} of them past 24 hours.`
      : `${n} item${n === 1 ? "" : "s"} waiting on you.`,
  notifyScheduleFailing: (n, max) =>
    `The scheduling pass hit a transient error ${n} passes in a row (the run ends at ${max}): one more failed pass stops it — check whether the forge or the network is having trouble.`,
  notifyControllerIdle: (ready, n) =>
    `${ready} startable tickets in scope, but nothing has started for ${n} passes in a row.`,
  notifyTransientRepeated: (kind, n) =>
    `The scheduling pass hit the same transient error (${kind}) ${n} times in a row; every retry hits it again.`,
  notifyNeedsTriage: (login) =>
    `ticket author @${login} lacks write access; the ticket is labelled needs-triage and waits for someone with write access to confirm.`,
  notifyExitedSignal: (signal, inProgress) =>
    inProgress.length === 0
      ? `The control process exited on ${signal}; no ticket was in progress.`
      : `The control process exited on ${signal}; still in progress: ${inProgress.map((id) => `#${id}`).join(", ")}.`,
  notifyExitedEnd: (how) => {
    if (how === "done") return "The control process finished normally: all done.";
    if (how === "idle") return "The control process finished normally: idle polls reached the cap.";
    return "The control process finished normally: the named tickets are all with a human.";
  },

  outputLanguage:
    "Output language: write everything that goes onto the issue tracker or a PR in English: ticket titles and bodies, progress comments, acceptance notes, the review summary (translate the fixed labels in the output templates below, but keep `<tags>`, HTML comments, `## Implementation guide`, `## Blocked by`, `## Acceptance criteria` and the other `##` section names exactly as written). Commit messages follow the “提交” section of PROJECT.md. The instructions below are in Chinese; read them, but answer in English.",
};

export const messages = (lang: Language = "zh"): Messages => (lang === "en" ? en : zh);
